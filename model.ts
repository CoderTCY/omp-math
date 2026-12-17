export interface Formula {
  latex: string;
  display: boolean;
  start: number;
  end: number;
}

export type Expression = Pick<Formula, 'latex' | 'display'>;
export interface Layout {
  cell: { w: number; h: number };
  color: string;
  baseline: number;
  inlineScale: number;
  minScale: number;
  inlineColumns: number;
  displayScale: number;
  displayColumns: number;
  displayRows: number;
  atlasColumns: number;
  atlasRows: number;
}
export interface Region {
  index: number; // index in the input expressions
  row: number;
  column: number;
  columns: number;
  rows: number;
}
export interface Page {
  columns: number;
  rows: number;
  regions: Region[];
}
export interface VectorPage extends Page { svg: string }
export interface ImagePage extends Page {
  key: string;
  data: string; // base64 PNG
  widthPx: number;
  heightPx: number;
}
export type Backend = 'auto' | 'host' | 'direct';
