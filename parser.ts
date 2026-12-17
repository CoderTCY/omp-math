import { lexMarkdown, type Token, type Tokens } from '@oh-my-pi/pi-tui/text/markdown/lexer';
import type { Formula } from './model';

// omp's wire references and keyed secret placeholders share TeX's display delimiters.
const placeholder = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$/g;
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u{10eeee}]/u;
// The lexer's optional "lhs =\n\\begin{...}" can capture a Markdown marker too.
const blockPrefix = /^(?: {4}| {0,3}(?:>|#{1,6} |(?:[-*+]|\d{1,9}[.)]) |`{3}|~{3}))/;

function ownLine(source: string, start: number, end: number): boolean {
  while (source[start - 1] === ' ') start--;
  while (source[end] === ' ') end++;
  return (!start || source[start - 1] === '\n') && (end === source.length || source[end] === '\n');
}

/** Exclusive UTF-16 offsets in the original message, not in marked's normalized input. */
export function parseFormulas(text: string): Formula[] {
  if (!/\$|\\(?:[([]|begin\{)/.test(text)) return [];
  // Mask references before lexing so even a span that overlaps one cannot reach the renderer.
  const masked = text.includes('$$') ? text.replace(placeholder, id => '\0'.repeat(id.length)) : text;
  const source = masked.replace(/\r\n?|\t/g, s => s === '\t' ? '    ' : '\n');
  const formulas: Formula[] = [];

  // Consume *all* sibling raws, including opaque code, URLs and escapes. A child is a
  // subsequence of its parent: list/quote prefixes disappear on continuation lines,
  // and table cells lose the backslash before a pipe. Never search beyond the parent.
  function consume(raw: string, at: number, limit: number): number {
    if (at + raw.length > limit) return -1;
    if (source.startsWith(raw, at)) return at + raw.length;
    for (let i = 0; i < raw.length; i++) {
      while (at < limit && source[at] !== raw[i]) at++;
      if (at === limit) return -1;
      at++;
    }
    return at;
  }

  function table(token: Tokens.Table, at: number, end: number) {
    for (let i = -1; i < token.rows.length; i++) {
      const nl = source.indexOf('\n', at);
      const stop = nl < 0 ? end : Math.min(nl, end);
      for (const cell of i < 0 ? token.header : token.rows[i]) {
        at = walk(cell.tokens, at, stop, false);
      }
      // Extra cells are discarded by marked. Don't let them match the next row.
      at = stop + 1;
      if (i === -1) at = source.indexOf('\n', at) + 1;
    }
  }

  function walk(tokens: Token[], at: number, limit: number, root: boolean): number {
    let pendingDollar = false;
    for (const token of tokens) {
      if (token.type === 'space') continue;
      const end = consume(token.raw, at, limit);
      if (end < 0) return limit;
      if (token.type === 'math') {
        const trimmed = token.raw.trimEnd();
        const raw = trimmed.trimStart();
        const latex = token.text.trim();
        const start = source.indexOf(raw[0], at);
        const stop = end - (token.raw.length - trimmed.length);
        // An unfinished $$x$ can lex as literal $ followed by $x$. Also leave
        // discontinuous spans alone: replacing one would eat Markdown prefixes.
        if (latex && !unsafe.test(token.raw) && !blockPrefix.test(token.raw) &&
            !(pendingDollar && raw.startsWith('$')) &&
            (stop - start === raw.length || source.slice(start, stop).replace(/\\\|/g, '|') === raw)) {
          formulas.push({ latex, start, end: stop, display: root && token.display && ownLine(source, start, stop) });
        }
      } else if (token.type === 'table') {
        table(token as Tokens.Table, at, end);
      } else if (token.type === 'list') {
        walk(token.items, at, end, false);
      } else if (token.type === 'directive') {
        // A details/summary tag can itself have attributes resembling its title.
        const tags = /^\s*<details(?:\s[^>]*)?>(?:\s*<summary(?:\s[^>]*)?>)?/i.exec(token.raw);
        const title = tags ? consume(tags[0], at, end) : at;
        const body = token.titleTokens ? walk(token.titleTokens, title, end, false) : title;
        if (token.tokens) walk(token.tokens, body, end, false);
      } else if ('tokens' in token && token.tokens && token.type !== 'image') {
        walk(token.tokens, at, end, root && token.type === 'paragraph');
      }
      pendingDollar = token.type === 'text' && token.raw.endsWith('$');
      at = end;
    }
    return at;
  }

  // The block lexer advances whole lines, even if a bare environment's raw ends
  // before the line does. Its unlexed suffix must not satisfy a later match.
  let offset = 0;
  for (const block of lexMarkdown(source)) {
    if (block.type === 'space') continue;
    const start = source.indexOf(block.raw, offset);
    if (start < 0) break;
    const end = start + block.raw.length;
    walk([block], start, end, true);
    if (block.raw.endsWith('\n')) offset = end;
    else {
      const nl = source.indexOf('\n', end);
      offset = nl < 0 ? source.length : nl + 1;
    }
  }
  if (source !== masked && formulas.length) {
    // Both boundaries and normalization edits are in order; no per-character map.
    const edits = /\r\n|\t/g;
    let next = edits.exec(text), delta = 0;
    function original(position: number) {
      while (next && next.index < position + delta) {
        delta += next[0] === '\t' ? -3 : 1;
        next = edits.exec(text);
      }
      return position + delta;
    }
    for (const formula of formulas) {
      formula.start = original(formula.start);
      formula.end = original(formula.end);
    }
  }
  return formulas;
}
