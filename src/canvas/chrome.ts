/**
 * M6 editor chrome (DESIGN-M6 §2.2): the screen partition, the toolbar, the toolbox, chrome
 * hit-testing and "[k]" hotspot scanning. Pure layout and drawing; the editor app owns the state.
 *
 * Pixel-tier rule (m3b): nothing drawn here uses `─ │ ╭ ╮ ╰ ╯`, and no two of `─│┌┐└┘▶▲` touch, so
 * the idle editor above the info rule stays free of line glyphs once sprites own the borders.
 */
import type { NodeType } from '../schema/workflow.ts';
import { type Screen, type Style, textWidth } from './buffer.ts';
import {
  type Button,
  type EditorLayout,
  FOOTER_ROWS,
  type Hotspot,
  INSPECTOR_W,
  MIN_GRAPH_W,
  type Rect,
  TOOLBAR_ROWS,
  TOOLBOX_AUTO_OPEN_COLS,
  TOOLBOX_CLOSED_W,
  TOOLBOX_HIDE_COLS,
  TOOLBOX_OPEN_W,
  TOOLBOX_TYPES,
  type Target,
  type ToolAction,
  type ToolboxState,
} from './interaction.ts';
import type { Key } from './term.ts';
import { ICON, type Palette } from './renderer.ts';

/** Below this many screen rows there is no toolbar (the graph starts on row 0). */
const MIN_TOOLBAR_SCREEN_ROWS = 10;
/**
 * Full button labels only when all seven fit (66 cols); compact ones below, so a wider toolbar never
 * shows fewer buttons than a narrower one.
 */
const FULL_LABELS_W = 66;
/** Minimum gap between the last button and the header. */
const HEADER_GAP = 2;

const ACTIONS: readonly ToolAction[] = ['undo', 'redo', 'layout', 'fit', 'validate', 'run', 'help'];
const FULL: Record<ToolAction, string> = {
  undo: '[ Undo ]',
  redo: '[ Redo ]',
  layout: '[ Layout ]',
  fit: '[ Fit ]',
  validate: '[ Validate ]',
  run: '[ Run ▶ ]',
  help: '[ ? ]',
};
const COMPACT: Record<ToolAction, string> = {
  undo: '[u]',
  redo: '[U]',
  layout: '[L]',
  fit: '[0]',
  validate: '[V]',
  run: '[R▶]',
  help: '[?]',
};
/** Buttons that go first when the toolbar is too narrow (their keys still work); Run goes last. */
const DROP_ORDER: readonly ToolAction[] = ['help', 'fit', 'layout', 'redo', 'validate', 'undo'];

const TOOL_NAME: Record<string, string> = { agent: 'Agent', shell: 'Shell', gate: 'Gate', join: 'Join', report: 'Report', end: 'End' };

function toolboxState(cols: number, pref: 'auto' | 'open' | 'collapsed', inspector: boolean): ToolboxState {
  if (cols < TOOLBOX_HIDE_COLS) return 'hidden';
  let s: ToolboxState = pref === 'auto' ? (cols >= TOOLBOX_AUTO_OPEN_COLS ? 'open' : 'collapsed') : pref;
  if (s === 'open' && inspector && cols - INSPECTOR_W - TOOLBOX_OPEN_W < MIN_GRAPH_W) s = 'collapsed';
  return s;
}

/** Toolbox rows above the items: the « / » toggle row, unless the pane is too short for it and all six items. */
export function toolboxHeadRows(h: number): number {
  return h >= TOOLBOX_TYPES.length + 1 ? 1 : 0;
}

/** The document's save state, as the header shows it. */
export type SaveStatus = 'saved' | 'saving' | 'conflict';

/** The short header for a toolbar too narrow for the full one. */
export function shortHead(status: SaveStatus): string {
  if (status === 'conflict') return ' CONFLICT (s) ';
  if (status === 'saving') return ' saving… ';
  return ' saved ';
}

/**
 * `head` is the full header text; `status` (default saved) is the document's save state, which picks
 * the short form and whether the header is the clickable CONFLICT one. Never read from `head`: the
 * workflow and file names in it are the user's.
 */
export function editorLayout(cols: number, rows: number, o: { toolbox: 'auto' | 'open' | 'collapsed'; inspector: boolean; head: string; status?: SaveStatus }): EditorLayout {
  const conflict = o.status === 'conflict';
  const insW = o.inspector ? INSPECTOR_W : 0;
  const toolbar: Rect | null = rows >= MIN_TOOLBAR_SCREEN_ROWS ? { x: 0, y: 0, w: Math.max(0, cols - insW), h: TOOLBAR_ROWS } : null;
  const state = toolboxState(cols, o.toolbox, o.inspector);
  const tbW = state === 'open' ? TOOLBOX_OPEN_W : state === 'collapsed' ? TOOLBOX_CLOSED_W : 0;
  const gy = toolbar ? toolbar.h : 0;
  const graph: Rect = { x: tbW, y: gy, w: Math.max(10, cols - tbW - insW), h: Math.max(1, rows - FOOTER_ROWS - gy) };
  let buttons = toolbar ? toolbarButtons(toolbar.w) : [];
  let header: EditorLayout['header'] = null;
  if (toolbar && o.head) {
    const w = toolbar.w;
    const place = (bs: Button[], text: string): EditorLayout['header'] => {
      const x = w - textWidth(text) - 1;
      return x >= (bs.length ? bs.at(-1)!.x + bs.at(-1)!.w : 0) + HEADER_GAP ? { x, text, conflict } : null;
    };
    const short = shortHead(o.status ?? 'saved');
    header = place(buttons, o.head) ?? place(buttons, short);
    // A conflict pauses autosave: it must stay in view, so compact labels, then fewer buttons
    // (their keys still work), before giving the header up (the editor then shows it on the rule).
    if (!header && conflict) {
      for (const bs of [toolbarButtons(w, { compact: true }), toolbarButtons(w - textWidth(short) - 1 - HEADER_GAP, { compact: true })]) {
        const hd = place(bs, short);
        if (hd) {
          buttons = bs;
          header = hd;
          break;
        }
      }
    }
  }
  return {
    cols,
    rows,
    toolbar,
    buttons,
    header,
    toolbox: { x: 0, y: graph.y, w: tbW, h: graph.h, state },
    graph,
    inspector: o.inspector ? { x: Math.max(0, cols - INSPECTOR_W), y: 0, w: Math.min(INSPECTOR_W, cols), h: Math.max(0, rows - FOOTER_ROWS) } : null,
    ruleRow: rows - 3,
    infoRow: rows - 2,
    barRow: rows - 1,
  };
}

/**
 * Buttons from x = 1, one space apart; full labels when all seven fit (≥ 66 cols), compact ones
 * below. Too narrow even for those: drops `?`, Fit, Layout, Redo, Validate, Undo in that order.
 */
export function toolbarButtons(width: number, o: { compact?: boolean } = {}): Button[] {
  const labels = width >= FULL_LABELS_W && !o.compact ? FULL : COMPACT;
  const place = (actions: readonly ToolAction[]): Button[] => {
    const out: Button[] = [];
    let x = 1;
    for (const action of actions) {
      const label = labels[action];
      const w = textWidth(label);
      out.push({ action, label, x, w });
      x += w + 1;
    }
    return out;
  };
  const fits = (bs: Button[]) => !bs.length || bs.at(-1)!.x + bs.at(-1)!.w <= width;
  let actions = [...ACTIONS];
  let bs = place(actions);
  for (const drop of DROP_ORDER) {
    if (fits(bs)) return bs;
    actions = actions.filter((a) => a !== drop);
    bs = place(actions);
  }
  return fits(bs) ? bs : [];
}

export function drawChrome(scr: Screen, p: Palette, L: EditorLayout, st: {
  enabled: boolean;             // mode normal | inspect
  canUndo: boolean; canRedo: boolean;
  valid: 'ok' | 'warn' | 'error';
  pressed: ToolAction | null;   // drawn reversed while the mouse is held on it
  activeTool: NodeType | null;  // the toolbox item being dragged (selBg)
  headColor: string;
}): void {
  const bar: Style = { bg: p.barBg };
  if (L.toolbar) {
    const t = L.toolbar;
    scr.fill(t.x, t.y, t.w, t.h, ' ', bar);
    for (const b of L.buttons) {
      let style: Style = { ...bar, fg: p.fg };
      if (!st.enabled || (b.action === 'undo' && !st.canUndo) || (b.action === 'redo' && !st.canRedo)) style = { ...bar, fg: p.dim };
      else if (b.action === 'run') style = { ...bar, fg: p.accent, bold: true };
      else if (b.action === 'validate') style = { ...bar, fg: st.valid === 'ok' ? p.ok : st.valid === 'warn' ? p.quiet : p.error };
      if (st.pressed === b.action) style = { ...style, bg: p.selBg, bold: true };
      scr.text(b.x, t.y, b.label, style, Math.max(0, t.w - b.x));
    }
    if (L.header) scr.text(L.header.x, t.y, L.header.text, { ...bar, fg: st.headColor, bold: true }, Math.max(0, t.w - L.header.x));
  }
  const tb = L.toolbox;
  if (tb.state === 'hidden' || tb.w <= 0 || tb.h <= 0) return;
  scr.fill(tb.x, tb.y, tb.w, tb.h, ' ', bar);
  const open = tb.state === 'open';
  const inner = tb.w - 1; // the last column is a blank gutter
  const row = (i: number, s: string, style: Style) => {
    if (i < tb.h) scr.text(tb.x, tb.y + i, s, style, inner);
  };
  const head = toolboxHeadRows(tb.h);
  if (head) row(0, open ? ' Add nodes «' : ' »', { ...bar, fg: p.accent, bold: true });
  TOOLBOX_TYPES.forEach((type, k) => {
    const i = k + head;
    if (i >= tb.h) return;
    const bg = st.activeTool === type ? p.selBg : p.barBg;
    if (bg !== p.barBg) scr.fill(tb.x, tb.y + i, inner, 1, ' ', { bg });
    const x = scr.text(tb.x + 1, tb.y + i, ICON[type] ?? '?', { bg, fg: p.accent, bold: true }, inner - 1);
    if (open) scr.text(x + 1, tb.y + i, TOOL_NAME[type] ?? type, { bg, fg: p.fg, bold: st.activeTool === type }, Math.max(0, tb.x + inner - x - 1));
  });
  if (open && tb.h >= 11) {
    row(8, ' drag onto', { ...bar, fg: p.dim });
    row(9, ' the canvas', { ...bar, fg: p.dim });
  }
}

const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/**
 * Toolbar and toolbox targets. null = not chrome (the graph, the inspector, the footer rows): the
 * caller resolves those. The header is a target only while it shows a CONFLICT (click = `s`).
 */
export function hitChrome(L: EditorLayout, x: number, y: number): Target | null {
  if (L.toolbar && inside(L.toolbar, x, y)) {
    const b = L.buttons.find((b) => x >= b.x && x < b.x + b.w);
    if (b) return { kind: 'button', action: b.action };
    const h = L.header;
    if (h?.conflict && x >= h.x && x < h.x + textWidth(h.text)) return { kind: 'header' };
    return { kind: 'inert' };
  }
  const tb = L.toolbox;
  if (tb.state !== 'hidden' && tb.w > 0 && inside(tb, x, y)) {
    const head = toolboxHeadRows(tb.h);
    const i = y - tb.y;
    if (head && i === 0) return { kind: 'toolboxToggle' };
    const type = TOOLBOX_TYPES[i - head];
    if (type) return { kind: 'tool', type };
    return { kind: 'inert' };
  }
  return null;
}

const TOKEN = /\[([^\]\s]{1,12})\]/g;
/** Box side borders: not text when finding where a row's text starts and ends. */
const EDGE = /[\s│║┃]/;

function keyOf(token: string): Key | null {
  const alt = token.split('/')[0]!;
  if (alt === 'Enter') return { kind: 'key', name: 'enter', shift: false };
  if (alt === 'Esc') return { kind: 'key', name: 'esc', shift: false };
  if ([...alt].length === 1) return { kind: 'char', ch: alt, ctrl: false, alt: false };
  return null;
}

/**
 * Clickable "[k] …" tokens inside `r` (a box, the bar or the launch box). A token spans from its `[`
 * to the next `[`, a 3-space gap or the end of the row's text; a menu row (`[digit]` first) spans
 * the whole row of `r`. With `menuRows`, only menu rows count: the rest of a menu (its title, a
 * wrapped label) may hold text the user wrote, which must never turn into a key.
 */
export function scanHotspots(scr: Screen, r: Rect, o: { menuRows?: boolean } = {}): Hotspot[] {
  const out: Hotspot[] = [];
  const x0 = Math.max(0, r.x);
  const x1 = Math.min(scr.cols, r.x + r.w);
  for (let y = Math.max(0, r.y); y < Math.min(scr.rows, r.y + r.h); y++) {
    // One UTF-16 unit per cell, so string indexes are columns; wide/astral cells become a placeholder.
    let row = '';
    for (let x = x0; x < x1; x++) {
      const ch = scr.get(x, y);
      row += ch.length === 1 ? ch : ch === '' ? '\u0001' : '\u0002';
    }
    let start = 0;
    while (start < row.length && EDGE.test(row[start]!)) start++;
    let end = row.length;
    while (end > start && EDGE.test(row[end - 1]!)) end--;
    if (start >= end) continue;
    const tokens = [...row.slice(0, end).matchAll(TOKEN)];
    if (!tokens.length) continue;
    const first = tokens[0]!;
    if (first.index === start && /^\d$/.test(first[1]!)) {
      out.push({ x: x0, y, w: x1 - x0, key: { kind: 'char', ch: first[1]!, ctrl: false, alt: false } });
      continue;
    }
    if (o.menuRows) continue;
    for (const m of tokens) {
      const key = keyOf(m[1]!);
      if (!key) continue;
      const s = m.index;
      let e = end;
      const nextBracket = row.indexOf('[', s + 1);
      if (nextBracket >= 0 && nextBracket < e) e = nextBracket;
      const gap = row.indexOf('   ', s + m[0].length);
      if (gap >= 0 && gap < e) e = gap;
      while (e > s + m[0].length && row[e - 1] === ' ') e--;
      out.push({ x: x0 + s, y, w: e - s, key });
    }
  }
  return out;
}

export function hotspotAt(hs: readonly Hotspot[], x: number, y: number): Hotspot | null {
  return hs.find((h) => h.y === y && x >= h.x && x < h.x + h.w) ?? null;
}
