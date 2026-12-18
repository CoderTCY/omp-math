import { PLACEHOLDER_DIACRITICS } from '@oh-my-pi/pi-tui/driver/images/diacritics';
import { DEFAULT_CELL, layoutCell } from '@oh-my-pi/pi-tui/driver/images/fit';
import {
  KITTY_PLACEHOLDER, kittyDelete, kittyPlaceholdersFit, kittyPlaceholdersSupported,
  kittyTransmit, kittyVirtualPlace,
} from '@oh-my-pi/pi-tui/driver/images/kitty';
import type { ProcessTerminalDriver as Driver } from '@oh-my-pi/pi-tui/driver/index';
import { activeTerminalDriver } from '@oh-my-pi/pi-tui/driver/session';
import { getOwner, onCleanup } from '@oh-my-pi/pi-tui/reactive';
import type { Backend, ImagePage, Region } from './model';

type Draw = (region: Region) => string[];
const marks = PLACEHOLDER_DIACRITICS.map(code => String.fromCodePoint(code));

// Preserve both SGR colors. Regenerate only the requested cells, with absolute
// atlas coordinates on every cell (including after a wrap or a viewport cut).
function regionDrawer(style: string, high = ''): Draw {
  return ({ row, column, columns, rows }) => {
    const lines: string[] = [];
    for (let y = row; y < row + rows; y++) {
      const start = KITTY_PLACEHOLDER + marks[y]!;
      let line = style;
      for (let x = column; x < column + columns; x++) line += start + marks[x]! + high;
      lines.push(line + '\x1b[39;59m');
    }
    return lines;
  };
}

const DIRECT_LIMIT = 16;
// The host owns 24-bit ids. The third combining mark carries our nonzero
// high byte; randomize the starting point for processes sharing a terminal.
let nextId = 0x0100_0000 + Math.floor(Math.random() * 0x7e00_0000);

interface Resident {
  id: number;
  page: ImagePage;
  draw: Draw;
  refs: number;
}

class DirectPages {
  readonly #pages = new Map<string, Resident>();
  readonly #unsubscribe: (() => void)[];
  #timer?: NodeJS.Timeout;

  constructor(readonly driver: Driver) {
    // A replay also emits resize. The writer fuses the erase with its next
    // frame, so don't re-upload synchronously into the screen being erased.
    const replay = () => {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        if (driver !== activeTerminalDriver() || driver.capabilities.images !== 'kitty') return;
        for (const entry of this.#pages.values()) this.#upload(entry);
      }, 40);
    };
    this.#unsubscribe = [driver.onReplay(replay), driver.onResize(replay)];
  }

  get size() { return this.#pages.size; }

  #upload({ page, id }: Resident) {
    const mux = this.driver.capabilities.multiplexer;
    const placement = { id, placement: 1, columns: page.columns, rows: page.rows };
    this.driver.writeRaw(kittyTransmit(page.data, id, mux) + kittyVirtualPlace(placement, mux));
  }

  #evict(): boolean {
    // Keep released pages for scrollback until space is needed. Never steal
    // an id from another live painter, even when every slot is occupied.
    for (const [key, entry] of this.#pages) {
      if (entry.refs) continue;
      this.driver.writeRaw(kittyDelete(entry.id, this.driver.capabilities.multiplexer));
      this.#pages.delete(key);
      return true;
    }
    return false;
  }

  acquire(page: ImagePage): Draw | undefined {
    let entry = this.#pages.get(page.key);
    if (entry) {
      this.#pages.delete(page.key);
    } else {
      if (this.#pages.size >= DIRECT_LIMIT && !this.#evict()) return undefined;
      const id = nextId++;
      const style = `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m\x1b[58:2::0:0:1m`;
      entry = { page, id, draw: regionDrawer(style, marks[id >>> 24]!), refs: 0 };
      this.#upload(entry);
    }
    this.#pages.set(page.key, entry);
    entry.refs++;
    onCleanup(() => { entry.refs--; });
    return entry.draw;
  }

  dispose() {
    clearTimeout(this.#timer);
    for (const off of this.#unsubscribe) off();
    let deletes = '';
    for (const { id } of this.#pages.values()) deletes += kittyDelete(id, this.driver.capabilities.multiplexer);
    if (deletes) this.driver.writeRaw(deletes);
    this.#pages.clear();
  }
}

export class Graphics {
  #direct: DirectPages | undefined;
  #last = 'idle';

  constructor(private readonly backend: Backend) {}

  #select(driver: Driver) {
    if (driver.capabilities.images !== 'kitty' || !kittyPlaceholdersSupported(driver.identity.id, process.env)) return;
    // The host replays uploads in the same frame as its Kitty delete-all.
    if (this.backend !== 'direct' && typeof driver.images?.rows === 'function') return 'host';
    if (this.backend !== 'host' && typeof driver.writeRaw === 'function') return 'direct';
  }

  cell(): { w: number; h: number } | undefined {
    const driver = activeTerminalDriver();
    if (!driver || !this.#select(driver)) return;
    const { cell, cellAspect } = driver.capabilities;
    return layoutCell(cell ?? DEFAULT_CELL, cellAspect);
  }

  width(): number {
    return activeTerminalDriver()?.columns ?? 80;
  }

  draw(page: ImagePage): Draw | undefined {
    const driver = activeTerminalDriver();
    if (!driver) return;
    const backend = this.#select(driver);
    if (!backend) return;
    if (!getOwner()) {
      this.#last = 'no reactive owner';
      return;
    }
    const { columns, rows, key, data, widthPx, heightPx } = page;
    if (!kittyPlaceholdersFit(columns, rows)) {
      this.#last = 'atlas exceeds placeholder grid';
      return;
    }
    if (backend === 'direct') {
      if (this.#direct?.driver !== driver) {
        this.#direct?.dispose();
        this.#direct = new DirectPages(driver);
      }
      const draw = this.#direct.acquire(page);
      this.#last = draw ? 'image' : 'direct budget full';
      return draw;
    }

    // The host tracks pending uploads and budget changes on this very owner.
    // Neither state means the API is missing: never bypass it with writeRaw.
    const result = driver.images.rows(
      { key, data, widthPx, heightPx, mime: 'image/png' },
      { cells: true, fallback: '', maxColumns: columns, maxRows: rows },
    );
    this.#last = result.state;
    if (result.state !== 'image') return;
    const first = result.rows[0]!;
    const start = first.indexOf(KITTY_PLACEHOLDER);
    if (start < 0 || result.columns !== columns || result.rows.length !== rows) {
      this.#last = 'incompatible atlas geometry';
      return;
    }
    return regionDrawer(first.slice(0, start));
  }

  get pending() { return this.#last === 'pending'; }

  status(): string {
    const driver = activeTerminalDriver();
    if (!driver) return `${this.backend}: no active terminal driver`;
    const cell = this.cell();
    const selected = this.#select(driver);
    const budget = selected === 'direct' ? `${this.#direct?.size ?? 0}/${DIRECT_LIMIT}` : driver.images?.budget;
    return [
      `${this.backend} → ${selected ?? 'unavailable'}`, `${driver.identity.id} (${driver.capabilities.images ?? 'no images'})`,
      `${driver.columns}×${driver.rows}`, cell ? `cell ${cell.w}×${cell.h}${driver.capabilities.cell ? '' : ' estimated'}` : 'no placeholders',
      `budget ${budget ?? 'n/a'}`, `last: ${this.#last}`,
    ].join(' · ');
  }

  dispose(): void {
    this.#direct?.dispose();
    this.#direct = undefined;
  }
}
