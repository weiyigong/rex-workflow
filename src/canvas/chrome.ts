/**
 * What is round the editor's graph (DESIGN-M6 §2.2): the screen partition, the toolbox, the list of steps to
 * add, chrome hit-testing and "[k]" hotspot scanning. Pure layout and drawing; the editor app owns the state.
 */
import { type Screen, type Style, textWidth } from './buffer.ts';
import { DRAWER_MIN_COLS, type EditorLayout, FOOTER_ROWS, HEAD_ROWS, type Hotspot, type Rect, TOOLBOX_MIN_COLS, TOOLBOX_OPEN_W, type Target, type ToolboxState } from './interaction.ts';
import type { Key } from './term.ts';
import { type Preset, type PresetId, toolboxRows } from './presets.ts';
import type { Palette } from './renderer.ts';
import { drawFrame } from './widgets.ts';

/** Below this many screen rows the header has no hairline, and the graph no blank row over it. */
const MIN_HAIRLINE_ROWS = 10;

/** A data field's name, its types and its `✕` take one line of a form this wide. */
const DRAWER_MAX_W = 90;
/** Columns of the drawer a step's form opens in; 0 in a pane too narrow for one. */
function drawerW(cols: number): number {
  if (cols < DRAWER_MIN_COLS) return 0;
  const w = Math.max(66, Math.floor(cols * 0.42));
  // From 84 to 89 all of that line but the `✕` would fit, which then takes one of its own.
  return w < 84 ? w : DRAWER_MAX_W;
}

export function editorLayout(cols: number, rows: number, o: { toolbox: ToolboxState; drawer?: boolean }): EditorLayout {
  const dw = o.drawer ? drawerW(cols) : 0;
  const state = cols < TOOLBOX_MIN_COLS ? 'closed' : o.toolbox;
  const tbW = state === 'open' ? TOOLBOX_OPEN_W : 0;
  const small = rows < MIN_HAIRLINE_ROWS;
  const top = small ? 1 : HEAD_ROWS;
  const h = Math.max(1, rows - FOOTER_ROWS - top);
  const gy = small ? top : top + 1;
  return {
    cols,
    rows,
    head: { x: 0, y: 0, w: cols, h: top },
    toolbox: { x: 0, y: top, w: tbW, h, state },
    graph: { x: tbW + 1, y: gy, w: Math.max(10, cols - tbW - dw - 2), h: Math.max(1, rows - FOOTER_ROWS - gy) },
    drawer: dw ? { x: cols - dw, y: top, w: dw, h } : null,
    infoRow: rows - 2,
    barRow: rows - 1,
  };
}

/** `active`: the item being dragged. */
export function drawToolbox(scr: Screen, p: Palette, L: EditorLayout, active: PresetId | null): void {
  const tb = L.toolbox;
  if (tb.state === 'closed' || tb.h <= 0) return;
  const bar: Style = { bg: p.barBg };
  scr.fill(tb.x, tb.y, tb.w, tb.h, ' ', bar);
  const inner = tb.w - 1; // the last column is a blank gutter
  toolboxRows(tb.h).forEach((r, i) => {
    const y = tb.y + i;
    if (r.kind === 'toggle') return void scr.text(tb.x, y, ' Add nodes «', { ...bar, fg: p.accent, bold: true }, inner);
    if (r.kind === 'group') return void scr.text(tb.x, y, ` ${r.name}`, { ...bar, fg: p.dim, bold: true }, inner);
    if (r.kind === 'hint') return void scr.text(tb.x, y, ` ${r.text}`, { ...bar, fg: p.dim }, inner);
    const on = active === r.preset.id;
    const bg = on ? p.selBg : p.barBg;
    if (on) scr.fill(tb.x, y, inner, 1, ' ', { bg });
    scr.text(tb.x + 1, y, r.preset.icon, { bg, fg: (on ? p.sel : p).muted, bold: true }, inner - 1);
    scr.text(tb.x + 4, y, r.preset.label, { bg, fg: p.fg, bold: on }, Math.max(0, inner - 4));
  });
}

const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/**
 * Header and toolbox targets. null = not chrome (the graph, a form, the footer rows): the caller resolves
 * those. `state`: the column where the document's state starts in the header, when a click there does something.
 */
export function hitChrome(L: EditorLayout, x: number, y: number, state: number | null = null): Target | null {
  if (inside(L.head, x, y)) return { kind: y === 0 && state !== null && x >= state ? 'header' : 'inert' };
  const tb = L.toolbox;
  if (tb.w > 0 && inside(tb, x, y)) {
    const r = toolboxRows(tb.h)[y - tb.y];
    if (r?.kind === 'toggle') return { kind: 'toolboxToggle' };
    return r?.kind === 'item' ? { kind: 'tool', preset: r.preset.id } : { kind: 'inert' };
  }
  return null;
}

/** The open Add step list: where the step goes (when there is a choice), then every preset, each with its key. */
export type AddRow = { kind: 'place'; place: number; text: string } | { kind: 'group'; name: string } | { kind: 'item'; preset: Preset } | { kind: 'text'; text: string };
export interface AddList {
  /** The box, its frame included. */
  rect: Rect;
  rows: AddRow[];
}

/** The list opens next to the cell `near`. `places`: where the step can go, in words; one alone is no choice. */
export function addList(L: EditorLayout, choices: readonly string[], near?: { x: number; y: number } | null): AddList {
  const top = L.head.h;
  const room = L.infoRow - top - 2;
  const places: AddRow[] = choices.length > 1 ? choices.map((text, place) => ({ kind: 'place', place, text })) : [];
  // As the toolbox: headings and the hint go first where rows are short.
  const items = toolboxRows(room - places.length + 1)
    .filter((r) => r.kind !== 'toggle' && r.kind !== 'hint')
    .slice(0, Math.max(0, room - places.length)) as AddRow[]; // its key adds what has no room
  const rows = [...places, ...items];
  if (rows.length + 2 <= room) rows.push({ kind: 'text', text: '' }, { kind: 'text', text: places.length ? 'click or drag one · Tab where · Esc' : 'click one, or drag it onto a line' });
  const w = Math.min(L.cols, 2 + Math.max(...rows.map((r) => (r.kind === 'place' ? textWidth(r.text) + 4 : 0)), 37));
  const h = rows.length + 2;
  const at = near ?? { x: L.graph.x, y: top - 1 };
  return { rect: { x: Math.max(0, Math.min(at.x, L.cols - w)), y: Math.max(top, Math.min(at.y + 1, L.infoRow - h)), w, h }, rows };
}

export function drawAddList(scr: Screen, p: Palette, a: AddList, place: number, active: PresetId | null): void {
  const { x, y, w } = a.rect;
  const bg: Style = { bg: p.barBg };
  drawFrame(scr, p, a.rect);
  a.rows.forEach((r, i) => {
    const ry = y + 1 + i;
    if (r.kind === 'place') return void scr.text(x + 1, ry, ` ${r.place === place ? '●' : '○'} ${r.text}`, { ...bg, fg: r.place === place ? p.accent : p.fg, bold: r.place === place }, w - 2);
    if (r.kind !== 'item') return void scr.text(x + 2, ry, r.kind === 'group' ? r.name : r.text, { ...bg, fg: p.dim, bold: r.kind === 'group' }, w - 4);
    const st: Style = { bg: r.preset.id === active ? p.selBg : p.barBg, fg: p.fg };
    scr.fill(x + 1, ry, w - 2, 1, ' ', st);
    const q = r.preset.id === active ? p.sel : p;
    scr.text(x + 2, ry, `[${r.preset.key}]`, { ...st, fg: q.dim }, w - 3);
    scr.text(x + 6, ry, r.preset.icon, { ...st, fg: q.muted, bold: true }, w - 7);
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
 * Clickable "[k] …" tokens inside `r` (a box or the launch box). A token spans from its `[`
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
