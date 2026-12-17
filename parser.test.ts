import { expect, test } from 'bun:test';
import { parseFormulas } from './parser';

function replace(text: string) {
  for (const f of parseFormulas(text).reverse()) {
    text = text.slice(0, f.start) + (f.display ? 'BLOCK' : 'INLINE') + text.slice(f.end);
  }
  return text;
}

test('identical literals in code, destinations and nested Markdown have distinct ranges', () => {
  const prefix = '\n```tex\r\n$x$\r\n```\r\n\r\n    $x$\r\n\r\n';
  const text = prefix + '中文𝑥\t`$x$` **[$x$](https://example.org/$x$)** $x$ ` $x$ `';
  expect(replace(text)).toBe(prefix + '中文𝑥\t`$x$` **[INLINE](https://example.org/$x$)** INLINE ` $x$ `');
});

test('list, quote, task and directive prefixes survive inline replacement', () => {
  const text = '> - [x] `$x$` $x$\n>   **$x$**\n> - $$x$$\n\n:::note[$x$]\n`$x$` $x$\n:::';
  expect(replace(text)).toBe('> - [x] `$x$` INLINE\n>   **INLINE**\n> - INLINE\n\n:::note[INLINE]\n`$x$` INLINE\n:::');
});

test('escaped table separators and discarded cells do not shift later matches', () => {
  const text = '| $x$ | y |\n|---|---|\n| `$x$` | $a\\|b$ | $x$ |\n| $x$ | $$y$$ |';
  expect(replace(text)).toBe('| INLINE | y |\n|---|---|\n| `$x$` | INLINE | $x$ |\n| INLINE | INLINE |');
});

test('only isolated displays expand and outer whitespace stays byte-for-byte intact', () => {
  const text = '  $$ \r\nx^2\r\n  $$\t\r\n\r\n  \\[y\\]  \r\nA $$z$$ B\r\n\r\n$$w$$';
  expect(replace(text)).toBe('  BLOCK\t\r\n\r\n  BLOCK  \r\nA INLINE B\r\n\r\nBLOCK');
  expect(parseFormulas(text).map(f => f.latex)).toEqual(['x^2', 'y', 'z', 'w']);
});

test('a bare math environment includes its left-hand side, not the next line', () => {
  const env = 'A =\n\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}';
  const text = `${env}  \n\n$x$`;
  expect(parseFormulas(text)[0]).toEqual({ latex: env, display: true, start: 0, end: env.length });
  expect(replace(text)).toBe('BLOCK  \n\nINLINE');
});

test('a bare environment cannot consume a list marker or shift matches into its line suffix', () => {
  const env = '\\begin{equation}x\\end{equation}';
  const list = `- A =\n  ${env}`;
  expect(replace(list)).toBe(list);
  expect(replace(`${env} \`$x$\`\n$x$`)).toBe('INLINE `$x$`\nINLINE');
});

test('multiline displays with quote markers stay native without hiding the next formula', () => {
  const quote = '> $$\n> x\n> $$\n> ';
  expect(replace(quote + '$x$')).toBe(quote + 'INLINE');
});

test('escape parity, literal dollars and currency follow the host lexer', () => {
  const text = String.raw`\$x$ $5 and $10
\\(x\) \\$y$ \(a \\) b\) $a+\$b$`;
  expect(parseFormulas(text).map(f => f.latex)).toEqual(['y', String.raw`a \\) b`, String.raw`a+\$b`]);
});

test('streaming partial closers do not turn display math into inline math', () => {
  for (const tail of ['$x', '$$x', '$$x$', '\\(x', '\\[x', '\\begin{align}x', '```tex\n$x$']) {
    expect(replace('$a$\n\n' + tail)).toBe('INLINE\n\n' + tail);
  }
  expect(replace('$a$\n\n$$x$$')).toBe('INLINE\n\nBLOCK');
});

test('wire references, keyed placeholders and terminal control bytes never become formulas', () => {
  const ids = ['SEC1', 'IMG3', 'TOKEN_A1B2C3D4E5F6:U'].map(id => '$$' + id + '$$');
  const text = `${ids.join(' ')} \\(x+${ids[0]}\\) $a\x1b[31mb$ $c\x07d$ $e\x9bf$ $x$`;
  expect(parseFormulas(text).map(f => f.latex)).toEqual(['x']);
});
