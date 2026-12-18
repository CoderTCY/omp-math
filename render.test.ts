import { expect, test } from 'bun:test';
import { loadConfig } from './config';
import { Renderer, renderKey } from './render';
import type { Expression } from './model';

const layout = loadConfig().layout({ w: 14, h: 30 }, 110, '#cad3f5');
const inline = (latex: string): Expression => ({ latex, display: false });

test('Worker renders NewCM paths through native PNG, sharing repeated inline regions alongside a matrix', async () => {
  const renderer = new Renderer({ memory: 10_000_000, disk: 0 });
  try {
    const input = [inline('x^2'), inline('x^2'), inline('E=mc^2'), inline('\\alpha+\\beta'),
      { latex: String.raw`\begin{pmatrix}1&2\\3&4\end{pmatrix}`, display: true }];
    const key = renderKey(input, layout);
    const stale = renderer.request(key, input, layout, () => false);
    const current = renderer.request(key, input, layout, () => true);
    const pages = await current;
    expect(renderer.error).toBe('');
    expect(await stale).toBe(pages);
    expect(pages).toHaveLength(1);
    const [page] = pages;
    expect(page.regions.map(r => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(page.regions[1]).toEqual({ ...page.regions[0], index: 1 });
    expect(page.regions[4].rows).toBeGreaterThan(1);
    expect(page.data).toStartWith('iVBORw0KGgo');
    expect(renderer.get(key)).toBe(pages);
    expect(renderer.get(renderKey(input, { ...layout, color: '#000000' }))).toBeUndefined();
  } finally { renderer.dispose(); }
});

test('later worker batches keep original formula indices across repeated and invalid expressions', async () => {
  const renderer = new Renderer({ memory: 2_000_000, disk: 0 });
  const input = [...Array(256).fill(inline('x')), inline('\\badcommand{'), inline('y'), inline('y')];
  try {
    const pages = await renderer.request(renderKey(input, layout), input, layout, () => true);
    expect(pages.flatMap(p => p.regions.map(r => r.index))).toEqual([...Array(256).keys(), 257, 258]);
    expect(pages.at(-1)!.data).not.toBe(pages[0].data);
  } finally { renderer.dispose(); }
});

test('invalid or unsafe TeX stays native without blocking later expressions; atlas paginates', async () => {
  const renderer = new Renderer({ memory: 2_000_000, disk: 0 });
  const small = { ...layout, atlasColumns: 5, atlasRows: 1 };
  const input = [inline('\\badcommand{'), inline('\\require{html}'), inline('\\href{file:///x}{a}'),
    inline('\\def\\x{\\x}\\x'), inline('x'.repeat(5000)), ...Array.from({ length: 12 }, (_, i) => inline(`x_${i}`))];
  try {
    const pages = await renderer.request(renderKey(input, small), input, small, () => true);
    expect(renderer.error).toBe('');
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(p => p.regions.map(r => r.index)).sort((a, b) => a - b)).toEqual(input.slice(5).map((_, i) => i + 5));
  } finally { renderer.dispose(); }
});
