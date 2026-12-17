import { MathJaxNewcmFont } from '@mathjax/mathjax-newcm-font/js/svg.js';
import { LiteElement } from '@mathjax/src/js/adaptors/lite/Element.js';
import { liteAdaptor } from '@mathjax/src/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from '@mathjax/src/js/handlers/html.js';
import { TeX } from '@mathjax/src/js/input/tex.js';
import '@mathjax/src/js/input/tex/ams/AmsConfiguration.js';
import '@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js';
import '@mathjax/src/js/input/tex/braket/BraketConfiguration.js';
import '@mathjax/src/js/input/tex/cancel/CancelConfiguration.js';
import BaseMethods from '@mathjax/src/js/input/tex/base/BaseMethods.js';
import TexError from '@mathjax/src/js/input/tex/TexError.js';
import { CommandMap, RegExpMap } from '@mathjax/src/js/input/tex/TokenMap.js';
import { mathjax } from '@mathjax/src/js/mathjax.js';
import { SVG } from '@mathjax/src/js/output/svg.js';
import type { Expression, Layout, VectorPage } from './model';

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
// MathJax 4 splits rare glyphs into local modules. Never resolve a URL or a TeX package.
mathjax.asyncLoad = async name => {
  if (!/^@mathjax\/mathjax-newcm-font\/js\/svg\/dynamic\/[\w-]+\.js$/.test(name)) {
    throw new Error('Unexpected MathJax module');
  }
  return import(name);
};

const maxLength = 4096;
const tex = new TeX({
  packages: ['base', 'ams', 'boldsymbol', 'braket', 'cancel'],
  maxBuffer: maxLength, maxMacros: 512, maxTemplateSubtitutions: 512,
  formatError: (_jax: unknown, error: TexError) => { throw error; },
});
function reject(): never {
  throw new TexError('Restricted', 'Unsupported in an isolated formula');
}

// Intercept expanded tokens, not just the source string. No declarations, cross-references,
// or arbitrary MathML attributes. MathJax itself uses simple mi/mo tokens for e.g. \pmod.
const policy = new CommandMap('omp-math-policy', {
  DeclareMathOperator: reject, newcolumntype: reject, label: reject, ref: reject, eqref: reject, tag: reject,
  mmlToken(parser, command) {
    if (!/^\{m[io]\}(?:\[lspace="[\w.]+" rspace="[\w.]+"\])?\{/.test(parser.string.slice(parser.i))) reject();
    return BaseMethods.MmlToken(parser, command);
  },
});
// AMS and array templates allocate by a user-supplied count outside the macro budget.
const columnLimit = 128;
const alignment = new RegExpMap('omp-math-alignment', (parser, token) => {
  const start = parser.i;
  if (token === 'alignedat') parser.GetBrackets(token);
  const count = Number(parser.GetArgument(String(token)));
  if (!(count > 0 && count <= columnLimit)) reject();
  parser.i = start;
  return false; // Let AMS handle the validated environment.
}, /^(?:x{0,2}align|aligned)at\*?$/);
tex.parseOptions.handlers.add({ macro: [policy.name], environment: [alignment.name] }, {}, -1);
const columns = tex.parseOptions.columnParser;
columns.MAXCOLUMNS = columnLimit;
columns.columnHandler['*'] = state => {
  const start = state.i;
  const count = Number(columns.getBraces(state));
  if (count > columnLimit || count * columns.getBraces(state).length > maxLength) reject();
  state.i = start;
  columns.repeat(state);
};
tex.preFilters.add(() => tex.reset());
const output = new SVG({ fontData: MathJaxNewcmFont, fontCache: 'none', linebreaks: { inline: false } });
const document = mathjax.document('', { InputJax: tex, OutputJax: output });

interface Tile {
  indices: number[];
  columns: number;
  rows: number;
  body: string;
}

async function render({ latex, display }: Expression, indices: number[], layout: Layout): Promise<Tile | undefined> {
  if (latex.length > maxLength || !latex.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(latex)) return;
  const { w, h } = layout.cell;
  const maxColumns = Math.min(layout.atlasColumns, display ? layout.displayColumns : layout.inlineColumns);
  const em = h * (display ? layout.displayScale : layout.inlineScale);
  let container: LiteElement;
  try {
    container = await document.convertPromise(latex, {
      display, em, ex: em * output.font.params.x_height, containerWidth: maxColumns * w,
    });
  } catch (error) {
    if (error instanceof TexError || error instanceof RangeError) return;
    throw error;
  }
  const svg = container.children[0];
  if (!(svg instanceof LiteElement) || svg.kind !== 'svg' || container.children.length !== 1) return;
  const group = svg.children[0];
  if (!(group instanceof LiteElement) || group.kind !== 'g') return;
  const viewBox = svg.attributes.viewBox ?? svg.attributes['data-mjx-viewBox'];
  if (!viewBox) return;
  // MathJax's root group is in thousandths of an em, with the baseline at y = 0.
  const [left, top, width, height] = viewBox.split(' ').map(Number);
  if (!(width > 0 && height > 0 && Number.isFinite(width + height + left + top))) return;
  if (!svg.attributes.viewBox) group.attributes.transform = 'scale(1,-1)';
  const target = em / 1000;
  let scale = target;
  let rows = 1;
  let baseline = layout.baseline * h;
  if (display) {
    const maxRows = Math.min(layout.displayRows, layout.atlasRows);
    scale = Math.min(target, maxColumns * w / width, maxRows * h / height);
    rows = Math.min(maxRows, Math.ceil(height * scale / h));
    baseline = (rows * h - height * scale) / 2 - top * scale;
  } else {
    if (top < 0) scale = Math.min(scale, baseline / -top);
    if (top + height > 0) scale = Math.min(scale, (h - baseline) / (top + height));
    if (scale < target * layout.minScale || width * scale > maxColumns * w) return;
  }
  if (!(scale > 0)) return;
  const columns = Math.min(maxColumns, Math.ceil(width * scale / w));
  const x = (columns * w - width * scale) / 2 - left * scale;
  const body = `<g transform="translate(${x} ${baseline}) scale(${scale})">${adaptor.serializeXML(group)}</g>`;
  if (!/<(?:path|rect|line|polygon|text)\b/.test(body)) return;
  return { indices, columns, rows, body };
}

export async function typeset(expressions: Expression[], layout: Layout): Promise<VectorPage[]> {
  const occurrences = new Map<string, number[]>();
  for (const [index, { display, latex }] of expressions.entries()) {
    const key = (display ? 'D' : 'I') + latex;
    const indices = occurrences.get(key);
    if (indices) indices.push(index);
    else occurrences.set(key, [index]);
  }
  const tiles: Tile[] = [];
  for (const indices of occurrences.values()) {
    const tile = await render(expressions[indices[0]], indices, layout);
    if (tile) tiles.push(tile);
  }

  // First-fit shelves, tallest first. Trim every page to the occupied cell rectangle.
  const pages: VectorPage[] = [];
  const shelves: { page: VectorPage; row: number; height: number; used: number }[] = [];
  const { w, h } = layout.cell;
  for (const tile of tiles.sort((a, b) => b.rows - a.rows || b.columns - a.columns)) {
    const { rows, columns } = tile;
    let shelf = shelves.find(s => s.height >= rows && s.used + columns <= layout.atlasColumns);
    if (!shelf) {
      let page = pages.find(p => p.rows + rows <= layout.atlasRows);
      if (!page) {
        page = { columns: 0, rows: 0, regions: [], svg: '' };
        pages.push(page);
      }
      shelf = { page, row: page.rows, height: rows, used: 0 };
      shelves.push(shelf);
      page.rows += rows;
    }
    const { page, row, used: column } = shelf;
    shelf.used += columns;
    page.columns = Math.max(page.columns, shelf.used);
    for (const index of tile.indices) page.regions.push({ index, column, row, columns, rows });
    // Clip even deliberate TeX overhangs (\llap, negative spacing) to their own tile.
    page.svg += `<svg x="${column * w}" y="${row * h}" width="${columns * w}" height="${rows * h}" overflow="hidden">${tile.body}</svg>`;
  }
  if (!/^(?:#[0-9a-f]{3,8}|[a-z]+)$/i.test(layout.color)) throw new Error('Invalid formula color');
  for (const page of pages) {
    const width = page.columns * w;
    const height = page.rows * h;
    page.regions.sort((a, b) => a.index - b.index);
    page.svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" color="${layout.color}">${page.svg}</svg>`;
  }
  return pages;
}
