import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Backend, Layout } from './model';

const path = join(import.meta.dir, 'math.toml');
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

export interface Config {
  enabled: boolean;
  backend: Backend;
  streaming: boolean;
  links: boolean;
  inline: boolean;
  display: boolean;
  center: boolean;
  memory: number;
  disk: number;
  layout(cell: Layout['cell'], width: number, color: string): Layout;
  calibrate(baseline: number, scale: number): void;
}

export function loadConfig(): Config {
  const { math: m } = Bun.TOML.parse(readFileSync(path, 'utf8')) as {
    math: { enabled: boolean; backend: Backend; streaming: boolean;
      inline: { enabled: boolean; scale: number; baseline: number; 'min-scale': number; 'max-columns': number };
      display: { enabled: boolean; scale: number; alignment: 'center' | 'left'; 'max-rows': number };
      atlas: { columns: number; rows: number };
      cache: { 'memory-mb': number; persist: boolean; 'disk-mb': number };
      interaction: { enabled: boolean } };
  };
  const columns = Math.floor(clamp(m.atlas.columns, 8, 160));
  const rows = Math.floor(clamp(m.atlas.rows, 2, 64));
  return {
    enabled: m.enabled, backend: m.backend, streaming: m.streaming, links: m.interaction.enabled,
    inline: m.inline.enabled, display: m.display.enabled, center: m.display.alignment === 'center',
    memory: clamp(m.cache['memory-mb'], 1, 256) * 1048576,
    disk: m.cache.persist ? clamp(m.cache['disk-mb'], 1, 1024) * 1048576 : 0,
    layout(cell: Layout['cell'], width: number, color: string): Layout {
      return {
        cell, color, baseline: clamp(m.inline.baseline, 0.5, 0.95),
        inlineScale: clamp(m.inline.scale, 0.4, 2), minScale: clamp(m.inline['min-scale'], 0.3, 1),
        inlineColumns: Math.min(columns, width, Math.floor(clamp(m.inline['max-columns'], 1, 160))),
        displayScale: clamp(m.display.scale, 0.5, 4), displayColumns: Math.min(width, columns),
        displayRows: Math.floor(clamp(m.display['max-rows'], 1, rows)), atlasColumns: columns, atlasRows: rows,
      };
    },
    calibrate(baseline: number, scale: number) {
      const source = readFileSync(path, 'utf8');
      const next = source.replace(/(\[math\.inline\][^[]*)/, block => block
        .replace(/^(baseline\s*=\s*)[\d.]+/m, (_, key) => key + baseline)
        .replace(/^(scale\s*=\s*)[\d.]+/m, (_, key) => key + scale));
      writeFileSync(path, next);
      m.inline.baseline = baseline;
      m.inline.scale = scale;
    },
  };
}
