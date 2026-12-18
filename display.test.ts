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

test('streamed additions keep recent image identities through compaction and preserve every occurrence', async () => {
  const renderer = new Renderer({ memory: 2_000_000, disk: 0 });
  const block: Block = { id: 'stream', index: 0, timestamp: 2, formulas: [] };
  let text = '';
  try {
    for (let i = 0; i < 18; i++) {
      text += i % 2 ? ' $y$' : ' $x$';
      block.formulas = parseFormulas(text);
      const ready = Promise.withResolvers<void>();
      const old = renderBlock(block, layout, true, renderer, ready.resolve);
      await ready.promise;
      const pages = renderer.get(block.ready!)!;
      const regions = pages.flatMap(p => p.regions.map(r => r.index)).sort((a, b) => a - b);
      expect(regions).toEqual([...Array(i + 1).keys()]);
      for (const page of old?.slice(-6) ?? []) expect(pages).toContain(page);
      if (i === 17) expect(pages.length).toBeLessThan(16);
    }
    const done = Promise.withResolvers<void>();
    const previous = renderer.get(block.ready!);
    expect(renderBlock(block, layout, false, renderer, done.resolve)).toBe(previous);
    await done.promise;
    const final = renderer.get(block.ready!)!;
    expect(final).toHaveLength(1);
    expect(final[0].regions.map(r => r.index)).toEqual([...Array(18).keys()]);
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
