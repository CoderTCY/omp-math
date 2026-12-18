import { expect, jest, test } from 'bun:test';
import { rasterizeSvg } from '@oh-my-pi/pi-natives';
import { PLACEHOLDER_DIACRITICS } from '@oh-my-pi/pi-tui/driver/images/diacritics';
import {
  KITTY_PLACEHOLDER, kittyDelete, kittyReferences, kittyTransmit, kittyVirtualPlace,
} from '@oh-my-pi/pi-tui/driver/images/kitty';
import { createRoot, effect } from '@oh-my-pi/pi-tui/reactive';
import { type ProcessDriverTest, startProcessDriver } from '@oh-my-pi/pi-tui/testing/process-driver';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import type { Backend, ImagePage } from './model';
import { Graphics } from './terminal';

const region = { index: 0, row: 1, column: 2, columns: 2, rows: 2 };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="66"><rect x="20" y="22" width="20" height="44"/></svg>';
const png = await rasterizeSvg(new TextEncoder().encode(svg), 40, 66);
const page: ImagePage = {
  key: 'test:atlas', data: Buffer.from(png).toString('base64'), widthPx: 40, heightPx: 66,
  columns: 4, rows: 3, regions: [region],
};

async function withTerminal(
  backend: Backend,
  run: (graphics: Graphics, terminal: ProcessDriverTest) => void,
  program = 'rio',
  conpty = false,
) {
  const terminal = await startProcessDriver({ env: { TERM_PROGRAM: program }, imageBudget: 1, conpty }, '\x1b[6;22;10t');
  terminal.output.length = 0;
  const graphics = new Graphics(backend);
  try {
    run(graphics, terminal);
  } finally {
    graphics.dispose();
    await terminal.driver.stop();
  }
}

function cell(row: number, column: number, high?: number) {
  const mark = (n: number) => String.fromCodePoint(PLACEHOLDER_DIACRITICS[n]!);
  return KITTY_PLACEHOLDER + mark(row) + mark(column) + (high === undefined ? '' : mark(high));
}

test('auto draws an offset sub-grid with the host image and placement colors', () =>
  withTerminal('auto', (graphics, { driver, output }) => {
    expect(graphics.cell()).toEqual({ w: 10, h: 22 });
    expect(graphics.draw(page)).toBeUndefined(); // No owner to hold the image yet.
    createRoot(dispose => {
      try {
        const lines = graphics.draw(page)!(region);
        expect(lines.map(visibleWidth)).toEqual([2, 2]);
        expect(lines[0]).toContain(cell(1, 2) + cell(1, 3));
        expect(lines[1]).toContain(cell(2, 2) + cell(2, 3));
        const [[id, placements]] = kittyReferences(lines);
        const [placement] = placements;
        expect(placement).toBeGreaterThan(0);
        expect(output.join('')).not.toContain('\x1b_G');
        const sequences = driver.images.takeSequences('main', lines);
        expect(sequences.uploads).toBe(kittyTransmit(page.data, id));
        expect(sequences.commands).toBe(kittyVirtualPlace({ id, placement, columns: 4, rows: 3 }));
      } finally { dispose(); }
    });
  }));

test('Rio on ConPTY restores images in the first frame after a transcript replay', () =>
  withTerminal('auto', (graphics, { driver, output }) => {
    createRoot(dispose => {
      try {
        const lines = graphics.draw(page)!(region);
        const [[id, placements]] = kittyReferences(lines);
        const [placement] = placements;
        driver.present({ viewport: lines, cursor: null });
        output.length = 0;
        driver.resetDisplay();
        driver.present({ viewport: lines, cursor: null, history: { id: 1, kind: 'replay', rows: [] } });
        const frame = output.join('');
        const clear = frame.indexOf('a=d,d=A');
        const upload = frame.indexOf(kittyTransmit(page.data, id));
        const place = frame.indexOf(kittyVirtualPlace({ id, placement, columns: 4, rows: 3 }));
        expect(clear).toBeGreaterThanOrEqual(0);
        expect(upload).toBeGreaterThan(clear);
        expect(place).toBeGreaterThan(upload);
        expect(frame.indexOf(KITTY_PLACEHOLDER)).toBeGreaterThan(place);
      } finally { dispose(); }
    });
  }, 'rio', true));

test('auto respects host demotion and restores the image after the other owner leaves', () =>
  withTerminal('auto', (graphics, { driver, output }) => {
    let line: string | undefined;
    const release = createRoot(dispose => {
      effect(() => { line = graphics.draw(page)?.(region)[0]; });
      return dispose;
    });
    const releaseNew = createRoot(dispose => {
      graphics.draw({ ...page, key: 'newer' });
      return dispose;
    });
    try {
      driver.images.settle();
      expect(line).toBeUndefined();
      expect(output.join('')).not.toContain('\x1b_G');
      releaseNew();
      driver.images.settle();
      expect(line).toContain(cell(1, 2));
    } finally { releaseNew(); release(); }
  }));

test('direct encodes the high byte in each cell, replays once and deletes only its id', () =>
  withTerminal('direct', (graphics, { driver, output }) => {
    const { release, lines } = createRoot(release => ({ release, lines: graphics.draw(page)!(region) }));
    try {
      const id = Number(/a=t,[^;]+,i=(\d+)/.exec(output.join(''))![1]);
      const high = id >>> 24;
      expect(high).toBeGreaterThan(0);
      expect(lines[1]).toContain(cell(2, 2, high) + cell(2, 3, high));
      expect(kittyReferences(lines)).toEqual(new Map([[id & 0xff_ffff, new Set([1])]]));
      const upload = kittyTransmit(page.data, id) + kittyVirtualPlace({ id, placement: 1, columns: 4, rows: 3 });
      expect(output.join('')).toBe(upload);
      output.length = 0;
      jest.useFakeTimers();
      try {
        driver.resetDisplay();
        jest.runOnlyPendingTimers();
        expect(output.join('')).toBe(upload);
        output.length = 0;
        driver.resetDisplay();
        graphics.dispose();
        jest.runOnlyPendingTimers();
        expect(output.join('')).toBe(kittyDelete(id));
      } finally { jest.useRealTimers(); }
    } finally { release(); }
  }));

test('a live shared direct image cannot be evicted until its last owner leaves', () =>
  withTerminal('direct', (graphics, { output }) => {
    const acquire = () => createRoot(dispose => { graphics.draw(page); return dispose; });
    const first = acquire();
    const second = acquire();
    first();
    createRoot(dispose => {
      try {
        const id = Number(/a=t,[^;]+,i=(\d+)/.exec(output.join(''))![1]);
        expect(output.join('').match(/a=t,/g)).toHaveLength(1);
        let refused: ImagePage | undefined;
        for (let i = 0; i < 128; i++) {
          const next = { ...page, key: `other:${i}` };
          if (!graphics.draw(next)) { refused = next; break; }
        }
        expect(refused).toBeDefined();
        expect(output.join('')).not.toContain(kittyDelete(id));
        second();
        expect(graphics.draw(refused!)!(region)[0]).toContain(KITTY_PLACEHOLDER);
        expect(output.join('')).toContain(kittyDelete(id));
      } finally { second(); dispose(); }
    });
  }));

test('explicit direct mode does not issue Kitty commands on iTerm2', () =>
  withTerminal('direct', (graphics, { output }) => {
    expect(graphics.cell()).toBeUndefined();
    createRoot(dispose => {
      try { expect(graphics.draw(page)).toBeUndefined(); } finally { dispose(); }
    });
    expect(output.join('')).not.toContain('\x1b_G');
  }, 'iTerm.app'));
