import { typeset } from './engine';
import type { Expression, Layout } from './model';

declare const self: Worker;
self.onmessage = async ({ data }: MessageEvent<{ expressions: Expression[]; layout: Layout }>) => {
  try {
    self.postMessage({ pages: await typeset(data.expressions, data.layout) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'MathJax error' });
  }
};
