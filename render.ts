import { rasterizeSvg } from '@oh-my-pi/pi-natives';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config';
import type { Expression, ImagePage, Layout, VectorPage } from './model';

const cacheDir = join(import.meta.dir, '.cache');
const encoder = new TextEncoder();
const version = 'newcm-4.1.3-v2';
const batchSize = 256;

interface Prefix {
  pages: ImagePage[] | undefined;
  count: number;
}

// The direct backend has 16 slots. Leave headroom for the next batch and
// keep recent pages stable while packing older formulas back into atlases.
function compactPrefix(pages: ImagePage[]): number {
  if (pages.length < 12) return 0;
  // Pages are ordered by their first index, but regions on different pages
  // can interleave. Never split through a repeated or multi-page expression.
  let last = -1;
  let cut = 0;
  for (let i = 0; i < pages.length - 6; i++) {
    last = Math.max(last, pages[i].regions.at(-1)!.index);
    if (last < pages[i + 1].regions[0].index) cut = i + 1;
  }
  if (cut < 2) return 0;
  pages.splice(0, cut);
  return pages[0].regions[0].index;
}

export function renderKey(expressions: Expression[], layout: Layout) {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify([version, layout, expressions])).digest('hex');
}

async function pruneDisk(limit: number) {
  const names = await readdir(cacheDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const files = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const path = join(cacheDir, name);
    const meta = await stat(path).catch(() => undefined);
    if (meta) files.push({ path, time: meta.mtimeMs, size: meta.size });
  }
  let size = 0;
  for (const file of files.sort((a, b) => b.time - a.time)) {
    if ((size += file.size) > limit) await unlink(file.path);
  }
}

// One outstanding Worker request: a pathological TeX expansion can be stopped
// without losing unrelated jobs. Native rasterization runs on its own pool.
export class Renderer {
  private worker?: Worker;
  private abort?: () => void;
  private queue = Promise.resolve();
  private pending = new Map<string, { job: Promise<ImagePage[]>; callers: (() => boolean)[] }>();
  private cache = new Map<string, { pages: ImagePage[]; size: number; svg?: string }>();
  private figures = new Map<string, Set<() => void>>();
  private bytes = 0;
  private stopped = false;
  error = '';

  constructor(private config: Pick<Config, 'memory' | 'disk'>) {}

  private typeset(expressions: Expression[], layout: Layout) {
    const worker = this.worker ??= new Worker(new URL('./worker.ts', import.meta.url), { smol: true });
    const { promise, resolve, reject } = Promise.withResolvers<VectorPage[]>();
    const fail = (message: string) => {
      clearTimeout(timeout);
      this.abort = undefined;
      this.worker = undefined;
      worker.terminate();
      reject(new Error(message));
    };
    const timeout = setTimeout(() => fail('MathJax timeout'), 5000);
    this.abort = () => fail('cancelled');
    worker.onerror = event => { event.preventDefault(); fail(event.message || 'Worker failed'); };
    worker.onmessage = ({ data }) => {
      clearTimeout(timeout);
      this.abort = undefined;
      if (data.error) reject(new Error(data.error));
      else resolve(data.pages);
    };
    worker.postMessage({ expressions, layout });
    return promise;
  }

  private async build(key: string, expressions: Expression[], layout: Layout, prefix?: Prefix) {
    const streaming = key.startsWith('stream:');
    const persist = this.config.disk && !streaming;
    const path = join(cacheDir, `${key}.json`);
    if (persist) {
      const file = Bun.file(path);
      if (await file.exists() && file.size <= this.config.memory) {
        const pages: ImagePage[] | undefined = await file.json().catch(() => undefined);
        if (Array.isArray(pages) && pages.every((p, i) => p?.key === `math:${key}:${i}` &&
          typeof p.data === 'string' && /^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(p.data))) return pages;
      }
    }
    // Keep the original page keys and coordinates for the unchanged prefix.
    const pages = prefix?.pages?.slice() ?? [];
    const offset = prefix?.pages ? prefix.count : 0;
    const compact = compactPrefix(pages);
    let remaining = this.config.memory - 256;
    for (const page of pages) remaining -= page.data.length + page.regions.length * 64;
    // Skip the immutable middle range between the compacted prefix and suffix.
    for (let start = compact ? 0 : offset; start < expressions.length;) {
      const to = start < compact ? compact : expressions.length;
      if (this.stopped) return [];
      const batch = !start && to === expressions.length && to <= batchSize
        ? expressions : expressions.slice(start, Math.min(start + batchSize, to));
      const vectors = await this.typeset(batch, layout);
      // A stream can reach the same text via different batch boundaries.
      // Identify the pixels by their batch, not by the whole reply.
      const atlas = streaming ? renderKey(batch, layout) : key;
      for (const [index, { svg, ...page }] of vectors.entries()) {
        if (this.stopped) return [];
        const widthPx = page.columns * layout.cell.w;
        const heightPx = page.rows * layout.cell.h;
        if (widthPx * heightPx > 12_000_000) continue;
        const png = await rasterizeSvg(encoder.encode(svg), widthPx, heightPx, 1);
        const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
        if (view.getUint32(16) !== widthPx || view.getUint32(20) !== heightPx) throw new Error('Atlas grid mismatch');
        remaining -= Math.ceil(png.byteLength / 3) * 4 + page.regions.length * 64;
        if (remaining < 0) throw new Error('Formula images exceed memory budget');
        if (start) for (const region of page.regions) region.index += start;
        const pageKey = streaming ? `math:stream:${atlas}:${index}` : `math:${key}:${pages.length}`;
        pages.push({ ...page, key: pageKey, data: Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString('base64'), widthPx, heightPx });
      }
      start += batch.length;
      if (start === compact) start = offset;
    }
    if (streaming && pages.length > 1) pages.sort((a, b) => a.regions[0].index - b.regions[0].index);
    if (persist && !this.stopped && pages.length) {
      const tmp = `${path}.${crypto.randomUUID()}.tmp`;
      try {
        await mkdir(cacheDir, { recursive: true });
        await Bun.write(tmp, JSON.stringify(pages));
        await rename(tmp, path);
        await pruneDisk(this.config.disk);
      } catch (error) {
        await unlink(tmp).catch(() => undefined);
        this.error = `Disk cache: ${String(error)}`;
      }
    }
    return pages;
  }

  // Non-placeholder terminals use omp's native standalone SVG fences. One
  // formula per fence, in the host's CSS coordinates (16px per text row).
  figure(latex: string, layout: Layout, refresh: () => void) {
    const expressions = [{ latex, display: true }];
    const key = 'svg:' + renderKey(expressions, layout);
    if (this.get(key)) return this.cache.get(key)?.svg;
    const waiting = this.figures.get(key);
    if (waiting) {
      waiting.add(refresh);
      return;
    }
    const listeners = new Set([refresh]);
    this.figures.set(key, listeners);
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      const pages = await this.typeset(expressions, layout).catch(error => {
        this.error = String(error).slice(0, 250);
        return [];
      });
      if (this.stopped) return;
      this.figures.delete(key);
      const svg = pages[0]?.svg;
      const size = svg ? svg.length * 2 : 256;
      this.remember(key, [], size > this.config.memory ? 256 : size, size > this.config.memory ? undefined : svg);
      for (const listener of listeners) listener();
    });
  }

  private remember(key: string, pages: ImagePage[], size: number, svg?: string) {
    for (const [id, entry] of this.cache) {
      if (this.bytes + size <= this.config.memory) break;
      this.bytes -= entry.size;
      this.cache.delete(id);
    }
    this.cache.set(key, { pages, size, svg });
    this.bytes += size;
  }

  get(key: string) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.pages;
  }

  request(key: string, expressions: Expression[], layout: Layout, current: () => boolean, prefix?: Prefix) {
    const cached = this.get(key);
    if (cached) return Promise.resolve(cached);
    const existing = this.pending.get(key);
    if (existing) {
      existing.callers.push(current);
      return existing.job;
    }
    const callers = [current];
    const job = this.queue.then(async () => {
      if (this.stopped || !callers.some(active => active())) return [];
      const pages = await this.build(key, expressions, layout, prefix).catch(error => {
        this.error = String(error).slice(0, 250);
        return [] as ImagePage[];
      });
      if (this.stopped) return [];
      const size = pages.reduce((sum, p) => sum + p.data.length + p.regions.length * 64, 256);
      if (size > this.config.memory) return [];
      this.remember(key, pages, size);
      return pages;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, { job, callers });
    this.queue = job.then(() => undefined);
    return job;
  }

  status() {
    return `${this.cache.size} batches, ${Math.ceil(this.bytes / 1024)} KiB, ${this.pending.size} pending${this.error ? `; ${this.error}` : ''}`;
  }

  dispose() {
    this.stopped = true;
    this.abort?.();
    this.worker?.terminate();
    this.cache.clear();
    this.bytes = 0;
  }

  async clearDisk() {
    await this.queue;
    await pruneDisk(0);
  }
}
