import { extensionLinkMarker } from '@oh-my-pi/pi-tui/text/markdown/links';
import type { Expression, Formula, ImagePage, Layout } from './model';
import { renderKey, Renderer } from './render';
import type { Graphics } from './terminal';

export interface Block {
  id: string;
  timestamp: number;
  index: number;
  formulas: Formula[];
  target?: string;
  ready?: string;
  previous?: Expression[];
  geometry?: string;
  timer?: Timer;
}

export function renderBlock(block: Block, layout: Layout, streaming: boolean, renderer: Renderer, refresh: () => void) {
  const expressions = block.formulas.map(({ latex, display }) => ({ latex, display }));
  const key = renderKey(expressions, layout);
  const geometry = JSON.stringify(layout);
  if (block.geometry !== geometry || block.previous?.some((old, i) =>
    old.latex !== expressions[i]?.latex || old.display !== expressions[i]?.display)) {
    block.ready = undefined;
  }
  if (block.target !== key || (!streaming && block.timer)) {
    clearTimeout(block.timer);
    block.geometry = geometry;
    block.target = key;
    const start = () => {
      block.timer = undefined;
      const current = () => block.target === key;
      void renderer.request(key, expressions, layout, current).then(() => {
        if (!current()) return;
        block.ready = key;
        block.previous = expressions;
        refresh();
      });
    };
    if (renderer.get(key)) {
      block.timer = undefined;
      block.ready = key;
      block.previous = expressions;
    } else if (streaming) block.timer = setTimeout(start, 75);
    else start();
  }
  return block.ready ? renderer.get(block.ready) : undefined;
}

export function compose(text: string, block: Block, pages: ImagePage[], graphics: Graphics,
  width: number, center: boolean, links: boolean) {
  const replacements: (string | undefined)[] = [];
  for (const page of pages) {
    const slice = graphics.draw(page);
    if (!slice) continue;
    for (const region of page.regions) {
      if (region.columns > width) continue;
      const formula = block.formulas[region.index];
      const url = `omp-math:formula/${block.id}/${region.index}`;
      // Start with an ANSI token, not four spaces (an indented code block).
      const pad = formula.display && center ? '\x1b[39m' + ' '.repeat(Math.floor((width - region.columns) / 2)) : '';
      const lines = slice(region).map(row => pad + (links ? extensionLinkMarker(url, row) : row));
      // omp preserves soft newlines, but a hard break trims the next row's padding.
      if (lines.length) replacements[region.index] = lines.join('\n');
    }
  }
  return replaceFormulas(text, block, replacements);
}

export function replaceFormulas(text: string, block: Block, replacements: (string | undefined)[]) {
  if (!replacements.some(Boolean)) return;
  let offset = 0;
  let output = '';
  for (const [i, formula] of block.formulas.entries()) {
    const next = replacements[i];
    if (!next) continue;
    output += text.slice(offset, formula.start) + next;
    offset = formula.end;
  }
  return output + text.slice(offset);
}
