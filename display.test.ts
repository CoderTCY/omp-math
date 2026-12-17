import { expect, test } from 'bun:test';
import { loadConfig } from './config';
import { type Block, renderBlock } from './display';
import { parseFormulas } from './parser';
import { Renderer } from './render';

const layout = loadConfig().layout({ w: 14, h: 28 }, 114, '#cad3f5');

test('streaming preserves the closed prefix but never paints stale math after a rewrite', async () => {
  const renderer = new Renderer({ memory: 2_000_000, disk: 0 });
  const block: Block = { id: 'preview', index: 0, timestamp: 1, formulas: parseFormulas('中文 $x^2$ 和 $y') };
  try {
    const first = Promise.withResolvers<void>();
    renderBlock(block, layout, true, renderer, first.resolve);
    await first.promise;
    const initial = renderer.get(block.ready!)!;
    expect(initial[0].regions.map(r => r.index)).toEqual([0]);
    block.formulas = parseFormulas('中文 $x^2$ 和 $y^2$');
    let stale = false;
    expect(renderBlock(block, layout, true, renderer, () => { stale = true; })).toBe(initial);
    block.formulas = parseFormulas('中文 $a+b$');
    const final = Promise.withResolvers<void>();
    expect(renderBlock(block, layout, false, renderer, final.resolve)).toBeUndefined();
    await final.promise;
    expect(stale).toBe(false);
    expect(renderer.get(block.ready!)![0].data).not.toBe(initial[0].data);
  } finally { renderer.dispose(); }
});

test('standalone fallback emits a self-contained vector rather than Kitty markers', async () => {
  const renderer = new Renderer({ memory: 2_000_000, disk: 0 });
  try {
    const painted = Promise.withResolvers<void>();
    const latex = String.raw`\frac{1}{1+x^2}`;
    renderer.figure(latex, layout, painted.resolve);
    await painted.promise;
    const svg = renderer.figure(latex, layout, painted.resolve)!;
    expect(svg).toStartWith('<svg ');
    expect(svg).toContain('<path');
    expect(svg).not.toContain('href=');
  } finally { renderer.dispose(); }
});
