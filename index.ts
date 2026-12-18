import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { activeTerminalDriver } from '@oh-my-pi/pi-tui/driver/session';
import { getOwner, signal, type Signal } from '@oh-my-pi/pi-tui/reactive';
import { cfgTerminalShowImages, cfgTuiRenderSvg } from '@oh-my-pi/pi-coding-agent/modes/settings';
import { cfgExtensionAssistantTextRenderers } from '@oh-my-pi/pi-coding-agent/extensibility/settings';
import { loadConfig } from './config';
import { type Block, compose, renderBlock, replaceFormulas } from './display';
import { parseFormulas } from './parser';
import { preview } from './preview';
import { Renderer } from './render';
import { Graphics } from './terminal';

const actions = [
  { value: 'toggle', description: '切换公式图片渲染' },
  { value: 'source', description: '查看最近回复的 LaTeX 源码' },
  { value: 'calibrate', description: '校准行内公式基线和缩放' },
  { value: 'doctor', description: '查看终端和渲染器状态' },
  { value: 'cache clear', description: '清理公式缓存' },
].map(action => ({ ...action, label: action.value }));
const usage = actions.map(action => action.value).join(' | ');

export default function math(pi: ExtensionAPI) {
  const config = loadConfig();
  let graphics = new Graphics(config.backend);
  let renderer = new Renderer(config);
  let context: ExtensionContext | undefined;
  const blocks = new Map<string, Block & { repaint: Signal<void> }>();
  const dirty = new Set<number>();
  let timer: Timer | undefined;
  let unwatch: (() => void) | undefined;

  function refresh(timestamp: number) {
    dirty.add(timestamp);
    timer ??= setTimeout(() => {
      timer = undefined;
      const pending = [...dirty];
      dirty.clear();
      for (const time of pending) context?.ui.rerenderMessage(time);
    }, 32);
  }

  function forget(block: Block) {
    clearTimeout(block.timer);
    block.target = undefined;
    blocks.delete(`${block.timestamp}:${block.index}`);
  }

  function stop() {
    context = undefined;
    unwatch?.();
    unwatch = undefined;
    clearTimeout(timer);
    timer = undefined;
    dirty.clear();
    for (const block of blocks.values()) forget(block);
    graphics.dispose();
    renderer.dispose();
  }

  function reset(_event: unknown, ctx: ExtensionContext) {
    stop();
    graphics = new Graphics(config.backend);
    renderer = new Renderer(config);
    if (ctx.hasUI) context = ctx;
  }

  pi.on('session_start', reset);
  pi.on('session_switch', reset);
  pi.on('session_branch', reset);
  pi.on('session_clear', reset);
  pi.on('session_tree', reset);
  pi.on('session_shutdown', stop);

  pi.registerAssistantTextRenderer(({ message, contentIndex, text, streaming }) => {
    if (!context) return;
    const timestamp = message.timestamp;
    const id = `${timestamp}:${contentIndex}`;
    let block = blocks.get(id);
    const formulas = parseFormulas(text).filter(f => f.display ? config.display : config.inline);
    if (!formulas.length) {
      if (block) forget(block);
      return;
    }
    if (!block) {
      block = { id: crypto.randomUUID(), timestamp, index: contentIndex, formulas, repaint: signal<void>(undefined, { equals: false }) };
      blocks.set(id, block);
    } else block.formulas = formulas;
    if (!config.enabled || (streaming && !config.streaming) || !cfgTerminalShowImages.get(settings)) return;
    const links = config.links && context.ui.getLinkClicksAvailable();
    if (!getOwner()) {
      // Alt+O re-lexes Markdown outside a painter. It can't retain an atlas or see OSC 8 hits.
      if (!links) return;
      const target = block.id;
      const labels = formulas.map(({ latex }, i) =>
        '[`' + latex.replace(/[`\r\n]/g, ' ') + '`](omp-math:formula/' + target + '/' + i + ')');
      return replaceFormulas(text, block, labels);
    }
    const driver = activeTerminalDriver();
    if (driver && !unwatch) {
      // The assistant renderer is computed upstream of the width-aware Markdown painter.
      let columns = driver.columns;
      let cell = graphics.cell();
      const resize = () => {
        const next = graphics.cell();
        if (columns === driver.columns && cell?.w === next?.w && cell?.h === next?.h) return;
        columns = driver.columns;
        cell = next;
        for (const item of blocks.values()) refresh(item.timestamp);
      };
      const offResize = driver.onResize(resize);
      const offCaps = driver.onCapabilities(resize);
      unwatch = () => { offResize(); offCaps(); };
    }
    const cell = graphics.cell();
    const width = Math.max(1, graphics.width() - 6);
    const theme = context.ui.theme;
    const color = theme.hex(theme.has('assistantMessageText') ? 'assistantMessageText' : 'accent');
    if (!cell) {
      if (streaming || !driver?.capabilities.images || !cfgTuiRenderSvg.get(settings)) return;
      const layout = config.layout({ w: 8, h: 16 }, width, color);
      const fences = formulas.map(formula => {
        if (!formula.display) return;
        const svg = renderer.figure(formula.latex, layout, () => refresh(timestamp));
        return svg ? '```svg\n' + svg + '\n```' : undefined;
      });
      return replaceFormulas(text, block, fences);
    }
    const layout = config.layout(cell, width, color);
    // rerenderMessage replays the entire terminal history once any rows of
    // this reply have scrolled out. That replay deletes all Kitty images.
    // Invalidate only the live Markdown computation until the reply is sealed.
    const repaint = block.repaint;
    if (streaming) repaint();
    const pages = renderBlock(block, layout, streaming, renderer, streaming ? () => repaint.set() : () => refresh(timestamp));
    if (pages) return compose(text, block, pages, graphics, width, config.center, links, renderer);
  });

  async function browse(ctx: ExtensionContext, source: boolean, selected?: Block, index = 0) {
    const timestamp = selected?.timestamp ?? Math.max(...Array.from(blocks.values(), block => block.timestamp));
    const reply = [...blocks.values()].filter(block => block.timestamp === timestamp).sort((a, b) => a.index - b.index);
    const formulas = reply.flatMap(block => block.formulas);
    if (!formulas.length) return ctx.ui.notify('当前会话尚无可预览的数学公式。');
    if (selected) for (const block of reply) {
      if (block === selected) break;
      index += block.formulas.length;
    }
    await preview(ctx, config, graphics, renderer, formulas, index, source ? 'source' : 'preview');
  }

  pi.registerLinkScheme('omp-math');
  pi.on('link_activate', async (event, ctx) => {
    if (!config.links) return;
    const match = /^omp-math:formula\/([0-9a-f-]{36})\/(\d+)$/.exec(event.url);
    if (!match) return;
    const block = [...blocks.values()].find(item => item.id === match[1]);
    const index = Number(match[2]);
    if (block?.formulas[index]) await browse(ctx, false, block, index);
  });

  pi.registerCommand('math', {
    description: `公式预览、源码和排版设置 · ${usage}`,
    getArgumentCompletions(prefix) {
      const query = prefix.trimStart().toLowerCase().replace(/\s+/g, ' ');
      const matches = actions.filter(action => action.value.startsWith(query));
      return matches.length ? matches : null;
    },
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      switch (args.trim()) {
        case '': return browse(ctx, false);
        case 'source': return browse(ctx, true);
        case 'doctor':
          return ctx.ui.notify(`omp-math ${config.enabled ? 'on' : 'off'} · assistantText=${cfgExtensionAssistantTextRenderers.get(settings)} · images=${cfgTerminalShowImages.get(settings)}\n${graphics.status()}\n${renderer.status()}`);
        case 'toggle':
          config.enabled = !config.enabled;
          ctx.ui.notify(`数学图片渲染已${config.enabled ? '开启' : '关闭'}`);
          break;
        case 'calibrate':
          if (!await preview(ctx, config, graphics, renderer, [{ latex: 'x^2 + y_i = \\alpha', display: false }], 0, 'calibrate')) return;
          break;
        case 'cache clear': {
          const old = renderer;
          old.dispose();
          renderer = new Renderer(config);
          await old.clearDisk();
          ctx.ui.notify('公式缓存已清理');
          break;
        }
        default: return ctx.ui.notify(`/math [${usage}]`, 'warning');
      }
      for (const block of blocks.values()) {
        clearTimeout(block.timer);
        block.target = block.ready = block.painted = undefined;
        refresh(block.timestamp);
      }
    },
  });
}
