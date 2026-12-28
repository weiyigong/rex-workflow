/**
 * A text edited in place inside a form: the text, the cursor and how it wraps. One line or several;
 * movement, insertion, deletion and paste, no more (a longer job is for $EDITOR). Pure state + drawing.
 */
import { parseTemplate } from '../schema/template.ts';
import { type Screen, clusterWidth, fit, graphemes } from './buffer.ts';
import type { Palette } from './renderer.ts';
import { type Key, cleanPaste, isPrintable } from './term.ts';
import type { Rect } from './widgets.ts';

/** `pos`: the cursor (an index into `text`, never inside a character); `top`: the first row shown. */
export interface TextEdit {
  text: string;
  pos: number;
  top: number;
}

export const newEdit = (text: string): TextEdit => ({ text, pos: text.length, top: 0 });

/** A row of the text as drawn: `cells` are its graphemes with their column; `end` excludes the newline. */
export interface TextRow {
  start: number;
  end: number;
  cells: { at: number; x: number; w: number; g: string }[];
}

/**
 * The rows of a text in `width` columns. A row breaks after its last space, which stays on it, so every character has
 * its cell; only a word that is wider than a row breaks inside.
 */
export function textRows(text: string, width: number): TextRow[] {
  const rows: TextRow[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    let row: TextRow = { start, end: start, cells: [] };
    let x = 0;
    for (const g of graphemes(line)) {
      const shown = clusterWidth(g) ? g : g === '\t' ? ' ' : '·'; // control characters take a cell, so the cursor can stand on them
      const w = clusterWidth(shown);
      while (x + w > width && row.cells.length) {
        const cells = row.cells.splice(row.cells.findLastIndex((c) => c.g === ' ') + 1 || row.cells.length);
        const from = cells[0]?.at ?? row.end;
        rows.push({ ...row, end: from });
        const x0 = cells[0]?.x ?? x;
        row = { start: from, end: row.end, cells: cells.map((c) => ({ ...c, x: c.x - x0 })) };
        x -= x0;
      }
      row.cells.push({ at: row.end, x, w, g: shown });
      row.end += g.length;
      x += w;
    }
    rows.push(row);
    start += line.length + 1;
  }
  return rows;
}

/** At a soft wrap the position is both rows': the cursor shows on the later one, before its character. */
const rowOf = (rows: readonly TextRow[], pos: number) => rows.findLastIndex((r) => r.start <= pos && pos <= r.end);
const endX = (r: TextRow) => (r.cells.length ? r.cells.at(-1)!.x + r.cells.at(-1)!.w : 0);
const xOf = (r: TextRow, pos: number) => r.cells.find((c) => c.at === pos)?.x ?? endX(r);
/** The position at column `x` of row `i`. Past the end of a wrapped row it is its last character: its end is on the next one. */
const at = (rows: readonly TextRow[], i: number, x: number) => {
  const r = rows[i]!;
  return (r.cells.find((c) => x < c.x + c.w) ?? (rows[i + 1]?.start === r.end ? r.cells.at(-1) : undefined))?.at ?? r.end;
};

const lineStart = (text: string, pos: number) => (pos ? text.lastIndexOf('\n', pos - 1) + 1 : 0);

/** The position one character before / after `pos` (a line break is one). */
function before(text: string, pos: number): number {
  const line = text.slice(lineStart(text, pos), pos);
  return line ? pos - graphemes(line).at(-1)!.length : Math.max(0, pos - 1);
}
function after(text: string, pos: number): number {
  if (pos >= text.length || text[pos] === '\n') return Math.min(text.length, pos + 1);
  const nl = text.indexOf('\n', pos);
  return pos + graphemes(text.slice(pos, nl < 0 ? undefined : nl))[0]!.length;
}

const splice = (e: TextEdit, from: number, to: number, s = ''): 'changed' => {
  e.text = e.text.slice(0, from) + s + e.text.slice(to);
  e.pos = from + s.length;
  return 'changed';
};

export const insertText = (e: TextEdit, s: string) => splice(e, e.pos, e.pos, s);
export const pasteText = (e: TextEdit, s: string, multiline: boolean) => insertText(e, cleanPaste(s, multiline));

/** `text` with `ref` put in at `pos`; `end` is the position after it. */
export function insertRef(text: string, pos: number, ref: string): { text: string; end: number } {
  // A cursor inside a {{…}} would break it in two: the new one goes beside it.
  const s = parseTemplate(text).find((v) => pos > v.start && pos < v.end);
  if (s) pos = pos - s.start < s.end - pos ? s.start : s.end;
  // `$WF_BASE` before a letter would read on into it and name another variable.
  const put = ref.startsWith('$') && /^[A-Za-z0-9_]/.test(text.slice(pos)) ? '${' + ref.slice(1) + '}' : ref;
  return { text: text.slice(0, pos) + put + text.slice(pos), end: pos + put.length };
}

export interface EditSize {
  multiline: boolean;
  /** Columns a row holds (several lines only; one line scrolls sideways). */
  width: number;
  /** Rows PgUp / PgDn go. */
  page?: number;
}

const rowsFor = (e: TextEdit, o: EditSize) => textRows(e.text, o.multiline ? o.width : Infinity);

/** One key. Null: not a key for the text, or it leads out of it (↑ on the first row), so the form can move on. */
export function editKey(e: TextEdit, k: Key, o: EditSize): 'changed' | 'moved' | null {
  if (k.kind === 'char') {
    if (k.ctrl) {
      if (k.ch === 'u') return splice(e, o.multiline ? lineStart(e.text, e.pos) : 0, o.multiline ? e.pos : e.text.length);
      if (k.ch === 'a') return editKey(e, { kind: 'key', name: 'home', shift: false }, o);
      if (k.ch === 'e') return editKey(e, { kind: 'key', name: 'end', shift: false }, o);
      return null;
    }
    return !k.alt && isPrintable(k.ch) ? insertText(e, k.ch) : null;
  }
  // A newline that arrived with other keys is a paste on a terminal without bracketed paste.
  if (k.name === 'enter') return o.multiline ? insertText(e, '\n') : k.burst ? insertText(e, ' ') : null;
  if (k.name === 'backspace') return e.pos ? splice(e, before(e.text, e.pos), e.pos) : 'moved';
  if (k.name === 'delete') return e.pos < e.text.length ? splice(e, e.pos, after(e.text, e.pos)) : 'moved';
  const rows = rowsFor(e, o);
  const i = rowOf(rows, e.pos);
  if (k.name === 'left') e.pos = before(e.text, e.pos);
  else if (k.name === 'right') e.pos = after(e.text, e.pos);
  else if (k.name === 'home') e.pos = rows[i]!.start;
  // Before the space that a row wraps at; inside a word that goes on, after its last character.
  else if (k.name === 'end') e.pos = rows[i]!.cells.at(-1)?.g === ' ' ? at(rows, i, Infinity) : rows[i]!.end;
  else {
    const d = ({ up: -1, down: 1, pgup: -(o.page ?? 8), pgdn: o.page ?? 8 } as Record<string, number>)[k.name];
    if (!d) return null;
    const to = Math.max(0, Math.min(rows.length - 1, i + d));
    if (to === i) return null;
    e.pos = at(rows, to, xOf(rows[i]!, e.pos));
  }
  return 'moved';
}

/** How far a one-line text is scrolled for its cursor to show in `w` columns. */
function shift(row: TextRow, pos: number, w: number): number {
  const on = row.cells.find((c) => c.at === pos);
  // All of the character that the cursor is on; at the end it takes one column.
  const end = on ? on.x + on.w : endX(row) + 1;
  return end <= w ? 0 : (row.cells.find((c) => c.x >= end - w)?.x ?? 0);
}

/** A click at column `x`, row `y` of the field as last drawn: one line that was not `focused` then showed its start. */
export function editClick(e: TextEdit, x: number, y: number, o: EditSize, focused = true): void {
  const rows = rowsFor(e, o);
  const i = o.multiline ? e.top + y : 0;
  const row = rows[i];
  e.pos = row ? at(rows, i, x + (o.multiline || !focused ? 0 : shift(row, e.pos, o.width))) : e.text.length;
}

/** The wheel over a long text: true when it moved. */
export function editWheel(e: TextEdit, d: number, h: number, o: EditSize): boolean {
  const top = Math.max(0, Math.min(rowsFor(e, o).length - h, e.top + d));
  const moved = top !== e.top;
  e.top = top;
  return moved;
}

/** The row of the text that the cursor is on. */
export const cursorRow = (e: TextEdit, o: EditSize): number => rowOf(rowsFor(e, o), e.pos);

/** Scroll so the cursor's row is one of the `h` shown. */
export function showCursor(e: TextEdit, h: number, o: EditSize): void {
  const rows = rowsFor(e, o);
  const i = rowOf(rows, e.pos);
  e.top = Math.max(0, Math.min(Math.max(i - h + 1, Math.min(e.top, i)), Math.max(0, rows.length - h)));
}

/**
 * Draw into `r` (rows outside `clip` are left alone). The last column of a wrapped text is the cursor's.
 * One line follows its cursor while `focused`; else it shows its start, and a `…` where it goes on.
 */
export function drawEdit(scr: Screen, p: Palette, r: Rect, e: TextEdit, o: { multiline: boolean; focused: boolean; bg: string; fg: string | null; clip?: Rect }): void {
  const size = { multiline: o.multiline, width: o.multiline ? r.w - 1 : r.w };
  const rows = rowsFor(e, size);
  const spans = o.multiline ? parseTemplate(e.text) : [];
  const cur = rowOf(rows, e.pos);
  const from = o.multiline ? 0 : shift(rows[0]!, e.pos, r.w);
  const shown = (y: number) => !o.clip || (y >= o.clip.y && y < o.clip.y + o.clip.h);
  for (let i = 0; i < r.h; i++) {
    const y = r.y + i;
    if (!shown(y)) continue;
    scr.fill(r.x, y, r.w, 1, ' ', { bg: o.bg });
    const row = rows[e.top + i];
    if (!row) continue;
    if (!o.multiline && !o.focused) {
      scr.text(r.x, y, fit(row.cells.map((c) => c.g).join(''), r.w), { bg: o.bg, fg: o.fg });
      continue;
    }
    for (const c of row.cells) {
      if (c.x < from || c.x - from + c.w > r.w) continue;
      scr.text(r.x + c.x - from, y, c.g, { bg: o.bg, fg: spans.some((s) => c.at >= s.start && c.at < s.end) ? p.accent : o.fg });
    }
    if (o.focused && e.top + i === cur) {
      const on = row.cells.find((c) => c.at === e.pos);
      scr.text(r.x + (on ? on.x : endX(row)) - from, y, on ? on.g : ' ', { bg: o.bg, fg: p.accent, inverse: true });
    }
  }
  if (!o.multiline) return;
  const mark = { bg: o.bg, fg: p.dim };
  if (e.top > 0 && shown(r.y)) scr.put(r.x + r.w - 1, r.y, '↑', mark);
  if (e.top + r.h < rows.length && shown(r.y + r.h - 1)) scr.put(r.x + r.w - 1, r.y + r.h - 1, '↓', mark);
}
