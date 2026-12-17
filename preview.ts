import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { copyToClipboard } from '@oh-my-pi/pi-natives';
import { decodeKey } from '@oh-my-pi/pi-tui/driver/input/keys';
import { wrapChars } from '@oh-my-pi/pi-tui/text/width';
import type { Config } from './config';
import type { Expression } from './model';
import { Renderer, renderKey } from './render';
import type { Graphics } from './terminal';

export async function preview(ctx: ExtensionContext, config: Config, graphics: Graphics, renderer: Renderer,
  formulas: Expression[], position: number, mode: 'preview' | 'source' | 'calibrate') {
  const calibrating = mode === 'calibrate';
  let source = mode === 'source';
  let requested = '';
  let note = '';
  const base = config.layout(graphics.cell() ?? { w: 9, h: 18 }, 60, '#ffffff');
  let baseline = base.baseline;
  let scale = calibrating ? base.inlineScale : 2;
  const saved = await ctx.ui.custom<boolean>((ui, theme, _keys, done) => ({
    render(width: number) {
      const available = Math.max(1, width - 4);
      const current = formulas[position];
      const title = calibrating ? `Baseline ${baseline.toFixed(2)} · Scale ${scale.toFixed(2)}` :
        `Math ${position + 1}/${formulas.length} · ${Math.round(100 * scale)}%`;
      const rows = [theme.bold(theme.fg('accent', title)), ''];
      const cell = graphics.cell();
      if (cell && !source) {
        const layout = config.layout(cell, available, theme.hex('accent'));
        layout.baseline = baseline;
        layout.inlineScale = layout.displayScale = scale;
        layout.displayRows = Math.max(1, Math.min(layout.atlasRows, ui.size().rows - 10));
        layout.displayColumns = layout.atlasColumns = Math.min(160, available);
        const expressions = [{ latex: current.latex, display: !calibrating }];
        const key = renderKey(expressions, layout);
        const pages = renderer.get(key);
        if (!pages && requested !== key) {
          requested = key;
          void renderer.request(key, expressions, layout, () => requested === key).then(() => {
            if (requested === key) ui.requestRender();
          });
        }
        const page = pages?.[0];
        const region = page?.regions[0];
        const image = region && graphics.draw(page)?.(region);
        if (region && image?.length) {
          if (calibrating) rows.push(`中文 Abg  ${image[0]}  xyz 基线`);
          else {
            const padding = ' '.repeat(Math.max(0, Math.floor((available - region.columns) / 2)));
            rows.push(...image.map(line => padding + line));
          }
        } else rows.push(theme.fg('muted', pages ? 'Image unavailable' : 'Typesetting…'));
        rows.push('');
      }
      const lines = wrapChars(current.latex, available);
      const limit = Math.max(1, ui.size().rows - rows.length - 5);
      rows.push(...lines.slice(0, limit));
      if (lines.length > limit) rows.push('…');
      rows.push('', theme.fg('muted', note || (calibrating ? '↑/↓ baseline   +/− scale   Enter save   Esc cancel' :
        '←/→ formula   +/− zoom   S source   Y copy   Esc close')));
      return rows;
    },
    handleInput(data: string) {
      const key = decodeKey(data, { kitty: true, backspaceIsCtrl: false });
      if (!key || key.kind === 'release') return;
      note = '';
      const id = key.id.replace(/^shift\+/, '');
      if (id === 'escape' || id === 'q') return done(false);
      if (calibrating && id === 'enter') return done(true);
      if (calibrating && (id === 'up' || id === 'down')) {
        baseline = Math.min(0.95, Math.max(0.5, Math.round(100 * baseline + (id === 'up' ? -1 : 1)) / 100));
      } else if (id === '+' || id === '=' || id === '-') {
        scale = Math.min(calibrating ? 2 : 5, Math.max(0.5, Math.round(scale * 10 + (id === '-' ? -1 : 1)) / 10));
        source = false;
      } else if (!calibrating && (id === 'left' || id === 'right')) {
        position = (position + (id === 'left' ? -1 : 1) + formulas.length) % formulas.length;
      } else if (!calibrating && id === 's') source = !source;
      else if (id === 'y') {
        try { copyToClipboard(formulas[position].latex); note = 'LaTeX copied'; }
        catch { note = 'Clipboard unavailable'; }
      } else return;
      ui.requestRender();
    },
    dispose() { requested = ''; },
  }), { overlay: true });
  if (saved) config.calibrate(baseline, scale);
  return saved;
}
