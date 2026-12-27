/**
 * M6 editor chrome (DESIGN-M6 §2.2): the screen partition, the toolbar, the toolbox, chrome
 * hit-testing and "[k]" hotspot scanning. Pure layout and drawing; the editor app owns the state.
 *
 * Pixel-tier rule (m3b): nothing drawn here uses `─ │ ╭ ╮ ╰ ╯`, and no two of `─│┌┐└┘▶▲` touch, so
 * the idle editor above the info rule stays free of line glyphs once sprites own the borders.
 */
import { type Screen, type Style, textWidth } from './buffer.ts';
import {
  type Button,
  DRAWER_MIN_COLS,
  type EditorLayout,
  FOOTER_ROWS,
  type Hotspot,
  type Rect,
  TOOLBAR_ROWS,
  TOOLBOX_MIN_COLS,
  TOOLBOX_OPEN_W,
  type Target,
  type ToolAction,
  type ToolboxState,
} from './interaction.ts';
import type { Key } from './term.ts';
import { type Preset, type PresetId, toolboxRows } from './presets.ts';
import type { Palette } from './renderer.ts';

/** Below this many screen rows there is no toolbar (the graph starts on row 0). */
const MIN_TOOLBAR_SCREEN_ROWS = 10;
/**
 * Full button labels only when all nine fit beside the short header (105 cols). From 79 on, the two that are
 * needed least go by their key; below, all but `+ Add step` do, which keeps its name as long as the others fit
 * beside it. So a wider toolbar never shows fewer buttons than a narrower one.
 */
const FULL_LABELS_W = 105;
const MOST_LABELS_W = 79;
const NAMED_ADD_W = 46;
/** Minimum gap between the last button and the header. */
const HEADER_GAP = 2;

const ACTIONS: readonly ToolAction[] = ['add', 'undo', 'redo', 'layout', 'fit', 'settings', 'validate', 'run', 'help'];
const FULL: Record<ToolAction, string> = {
  add: '[+ Add step]',
  undo: '[ Undo ]',
  redo: '[ Redo ]',
  layout: '[ Layout ]',
  fit: '[ Fit ]',
  settings: '[ Settings ]',
  validate: '[ Validate ]',
  run: '[ Run ▶ ]',
  help: '[ ? ]',
};
const COMPACT: Record<ToolAction, string> = {
  add: '[+]',
  undo: '[u]',
  redo: '[U]',
  layout: '[L]',
  fit: '[0]',
  settings: '[,]',
  validate: '[V]',
  run: '[R▶]',
  help: '[?]',
};
/** Buttons that go first when the toolbar is too narrow (their keys still work); Run goes last. */
const DROP_ORDER: readonly ToolAction[] = ['help', 'fit', 'layout', 'settings', 'redo', 'validate', 'undo', 'add'];

/** A data field's name, its types and its `✕` take one line of a form this wide. */
const DRAWER_MAX_W = 90;
/** Columns of the drawer a step's form opens in; 0 in a pane too narrow for one. */
function drawerW(cols: number): number {
  if (cols < DRAWER_MIN_COLS) return 0;
  const w = Math.max(66, Math.floor(cols * 0.42));
  // From 84 to 89 all of that line but the `✕` would fit, which then takes one of its own.
  return w < 84 ? w : DRAWER_MAX_W;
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
export function editorLayout(cols: number, rows: number, o: { toolbox: ToolboxState; drawer?: boolean; head: string; status?: SaveStatus }): EditorLayout {
  const conflict = o.status === 'conflict';
  const dw = o.drawer ? drawerW(cols) : 0;
  const toolbar: Rect | null = rows >= MIN_TOOLBAR_SCREEN_ROWS ? { x: 0, y: 0, w: cols, h: TOOLBAR_ROWS } : null;
  const state = cols < TOOLBOX_MIN_COLS ? 'closed' : o.toolbox;
  const tbW = state === 'open' ? TOOLBOX_OPEN_W : 0;
  const gy = toolbar ? toolbar.h : 0;
  const graph: Rect = { x: tbW, y: gy, w: Math.max(10, cols - tbW - dw), h: Math.max(1, rows - FOOTER_ROWS - gy) };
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
    drawer: dw ? { x: cols - dw, y: gy, w: dw, h: graph.h } : null,
    ruleRow: rows - 3,
    infoRow: rows - 2,
    barRow: rows - 1,
  };
}

/**
 * Buttons from x = 1, one space apart; full labels from 105 cols, most of them from 79, compact ones
 * below. Too narrow even for those: drops `?`, Fit, Layout, Settings, Redo, Validate, Undo, Add in that order.
 */
export function toolbarButtons(width: number, o: { compact?: boolean } = {}): Button[] {
  const named = o.compact ? 0 : width;
  const labels = named >= FULL_LABELS_W ? FULL : named >= MOST_LABELS_W ? { ...FULL, fit: COMPACT.fit, settings: COMPACT.settings } : { ...COMPACT, ...(width >= NAMED_ADD_W ? { add: FULL.add } : {}) };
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
  enabled: boolean;             // mode normal, or a form beside the graph
  canUndo: boolean; canRedo: boolean;
  valid: 'ok' | 'warn' | 'error';
  pressed: ToolAction | null;   // drawn reversed while the mouse is held on it
  activeTool: PresetId | null;  // the toolbox item being dragged (selBg)
  headColor: string;
}): void {
  const bar: Style = { bg: p.barBg };
  if (L.toolbar) {
    const t = L.toolbar;
    scr.fill(t.x, t.y, t.w, t.h, ' ', bar);
    for (const b of L.buttons) {
      let style: Style = { ...bar, fg: p.fg };
      if (!st.enabled || (b.action === 'undo' && !st.canUndo) || (b.action === 'redo' && !st.canRedo)) style = { ...bar, fg: p.dim };
      else if (b.action === 'run' || b.action === 'add') style = { ...bar, fg: p.accent, bold: true };
      else if (b.action === 'validate') style = { ...bar, fg: st.valid === 'ok' ? p.ok : st.valid === 'warn' ? p.quiet : p.error };
      if (st.pressed === b.action) style = { ...style, bg: p.selBg, bold: true };
      scr.text(b.x, t.y, b.label, style, Math.max(0, t.w - b.x));
    }
    if (L.header) scr.text(L.header.x, t.y, L.header.text, { ...bar, fg: st.headColor, bold: true }, Math.max(0, t.w - L.header.x));
  }
  const tb = L.toolbox;
  if (tb.state === 'closed' || tb.h <= 0) return;
  scr.fill(tb.x, tb.y, tb.w, tb.h, ' ', bar);
  const inner = tb.w - 1; // the last column is a blank gutter
  toolboxRows(tb.h).forEach((r, i) => {
    const y = tb.y + i;
    if (r.kind === 'toggle') return void scr.text(tb.x, y, ' Add nodes «', { ...bar, fg: p.accent, bold: true }, inner);
    if (r.kind === 'group') return void scr.text(tb.x, y, ` ${r.name}`, { ...bar, fg: p.dim, bold: true }, inner);
    if (r.kind === 'hint') return void scr.text(tb.x, y, ` ${r.text}`, { ...bar, fg: p.dim }, inner);
    const active = st.activeTool === r.preset.id;
    const bg = active ? p.selBg : p.barBg;
    if (active) scr.fill(tb.x, y, inner, 1, ' ', { bg });
    scr.text(tb.x + 1, y, r.preset.icon, { bg, fg: p.accent, bold: true }, inner - 1);
    scr.text(tb.x + 4, y, r.preset.label, { bg, fg: p.fg, bold: active }, Math.max(0, inner - 4));
  });
}

const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/**
 * Toolbar and toolbox targets. null = not chrome (the graph, a form, the footer rows): the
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
  if (tb.w > 0 && inside(tb, x, y)) {
    const r = toolboxRows(tb.h)[y - tb.y];
    if (r?.kind === 'toggle') return { kind: 'toolboxToggle' };
    return r?.kind === 'item' ? { kind: 'tool', preset: r.preset.id } : { kind: 'inert' };
  }
  return null;
}

/** The open Add step list: where the step goes (when there is a choice), then every preset, each with its key. */
export type AddRow = { kind: 'place'; place: 'line' | 'canvas'; text: string } | { kind: 'group'; name: string } | { kind: 'item'; preset: Preset } | { kind: 'text'; text: string };
export interface AddList {
  /** The box, its frame included. */
  rect: Rect;
  rows: AddRow[];
}

/**
 * The list hangs from the `+ Add step` button, or opens next to the cell `near`. `line`: the line the
 * step can go into (null: only onto the canvas).
 */
export function addList(L: EditorLayout, line: string | null, near?: { x: number; y: number } | null): AddList {
  const top = L.toolbar ? L.toolbar.h : 0;
  const room = L.ruleRow - top - 2;
  const places: AddRow[] = line ? [{ kind: 'place', place: 'line', text: `into ${line}` }, { kind: 'place', place: 'canvas', text: 'on the canvas, to connect' }] : [];
  // As the toolbox: headings and the hint go first where rows are short.
  const items = toolboxRows(room - places.length + 1)
    .filter((r) => r.kind !== 'toggle' && r.kind !== 'hint')
    .slice(0, Math.max(0, room - places.length)) as AddRow[]; // its key adds what has no room
  const rows = [...places, ...items];
  if (rows.length + 2 <= room) rows.push({ kind: 'text', text: '' }, { kind: 'text', text: line ? 'click or drag one · Tab where · Esc' : 'click one, or drag it onto a line' });
  const w = Math.min(L.cols, 2 + Math.max(...rows.map((r) => (r.kind === 'place' ? textWidth(r.text) + 4 : 0)), 37));
  const h = rows.length + 2;
  const at = near ?? { x: L.buttons.find((b) => b.action === 'add')?.x ?? 0, y: top - 1 };
  return { rect: { x: Math.max(0, Math.min(at.x, L.cols - w)), y: Math.max(top, Math.min(at.y + 1, L.ruleRow - h)), w, h }, rows };
}

export function drawAddList(scr: Screen, p: Palette, a: AddList, place: 'line' | 'canvas', active: PresetId | null): void {
  const { x, y, w, h } = a.rect;
  const bg: Style = { bg: p.barBg };
  scr.fill(x, y, w, h, ' ', bg);
  scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', { ...bg, fg: p.accent });
  scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', { ...bg, fg: p.accent });
  a.rows.forEach((r, i) => {
    const ry = y + 1 + i;
    scr.put(x, ry, '│', { ...bg, fg: p.accent });
    scr.put(x + w - 1, ry, '│', { ...bg, fg: p.accent });
    if (r.kind === 'place') return void scr.text(x + 1, ry, ` ${r.place === place ? '●' : '○'} ${r.text}`, { ...bg, fg: r.place === place ? p.accent : p.fg, bold: r.place === place }, w - 2);
    if (r.kind !== 'item') return void scr.text(x + 2, ry, r.kind === 'group' ? r.name : r.text, { ...bg, fg: p.dim, bold: r.kind === 'group' }, w - 4);
    const st: Style = { bg: r.preset.id === active ? p.selBg : p.barBg, fg: p.fg };
    scr.fill(x + 1, ry, w - 2, 1, ' ', st);
    scr.text(x + 2, ry, `[${r.preset.key}]`, { ...st, fg: p.dim }, w - 3);
    scr.text(x + 6, ry, r.preset.icon, { ...st, fg: p.accent, bold: true }, w - 7);
    scr.text(x + 9, ry, r.preset.label, st, w - 10);
  });
}

export function hitAddList(a: AddList, x: number, y: number): Target {
  if (!inside(a.rect, x, y)) return { kind: 'outside' };
  const r = a.rows[y - a.rect.y - 1];
  if (r?.kind === 'item') return { kind: 'tool', preset: r.preset.id };
  return r?.kind === 'place' ? { kind: 'addPlace', place: r.place } : { kind: 'inert' };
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
