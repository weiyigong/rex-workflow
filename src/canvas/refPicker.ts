/**
 * Inserting a variable into a templated field of the inspector, in two modals the editor keeps in one of
 * its modes (as AgentPicker): RefPicker chooses what, RefPlacer where. Pure state + drawing.
 */
import type { Reference } from '../schema/references.ts';
import { parseTemplate } from '../schema/template.ts';
import { type Screen, clusterWidth, fit, graphemes, textWidth } from './buffer.ts';
import type { Palette } from './renderer.ts';
import { type Key, type Mouse, isPrintable } from './term.ts';
import { type ListRow, type ListState, type Rect, clampList, drawBox, drawList, dropLast, listClick, listKey, listWheel, newList } from './widgets.ts';

export type RefPick = { kind: 'pick'; ref: Reference } | { kind: 'cancel' } | null;

type Row = ListRow & ({ kind: 'group'; title: string } | { kind: 'ref'; ref: Reference });

export class RefPicker {
  readonly title: string;
  query = '';
  readonly list: ListState = newList();
  private readonly refs: readonly Reference[];
  private listRect: Rect | null = null;

  constructor(title: string, refs: readonly Reference[]) {
    this.title = title;
    this.refs = refs;
    this.search('');
  }

  /** Every word of the search is in the reference, its group or its description. */
  rows(): Row[] {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    const out: Row[] = [];
    let last = '';
    for (const ref of this.refs) {
      const hay = `${ref.text} ${ref.group} ${ref.detail}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      if (ref.group !== last) out.push({ kind: 'group', title: ref.group, selectable: false });
      last = ref.group;
      out.push({ kind: 'ref', ref, selectable: true });
    }
    return out;
  }

  private search(q: string): null {
    this.query = q;
    this.list.scroll = 0;
    this.list.cursor = Math.max(0, this.rows().findIndex((r) => r.selectable));
    return null;
  }

  private pick(): RefPick {
    const r = this.rows()[this.list.cursor];
    return r?.kind === 'ref' ? { kind: 'pick', ref: r.ref } : null;
  }

  key(k: Key): RefPick {
    if (k.kind === 'key') {
      // Esc first takes back the search, then closes.
      if (k.name === 'esc') return this.query ? this.search('') : { kind: 'cancel' };
      if (k.name === 'backspace') return this.search(dropLast(this.query));
    } else {
      return !k.ctrl && !k.alt && isPrintable(k.ch) ? this.search(this.query + k.ch) : null;
    }
    return listKey(this.list, this.rows(), k, this.listRect?.h ?? 10, { vi: false }) === 'enter' ? this.pick() : null;
  }

  paste(text: string): void {
    this.search(this.query + text.replace(/\s+/g, ' '));
  }

  mouse(m: Mouse): RefPick {
    if (!this.listRect) return null;
    const rows = this.rows();
    if (m.wheel) {
      listWheel(this.list, rows, this.listRect.h, m.wheel);
      return null;
    }
    return listClick(this.list, rows, this.listRect, m) === 'activate' ? this.pick() : null;
  }

  draw(scr: Screen, p: Palette): void {
    const rows = this.rows();
    const nameW = Math.min(40, Math.max(12, ...this.refs.map((r) => textWidth(r.text))));
    const inner = Math.min(scr.cols - 8, Math.max(textWidth(this.title), nameW + 40));
    // As tall as the whole list: the box does not jump while the search narrows it.
    const all = this.refs.length + new Set(this.refs.map((r) => r.group)).size;
    const h = Math.max(1, Math.min(scr.rows - 9, all));
    const box = drawBox(scr, p, [this.title, '', ...Array<string>(h).fill(''), '', 'type to search · ↑↓ select · Enter pick · Esc cancel'], { minWidth: inner });
    if (!box) {
      this.listRect = null;
      return;
    }
    const bg = { bg: p.barBg };
    const { x, y, w } = box.inner;
    const found = rows.filter((r) => r.kind === 'ref').length;
    const count = found === this.refs.length ? `${found} variables` : `${found} of ${this.refs.length}`;
    scr.text(x, y + 1, fit(`Search: ${this.query}█`, w - textWidth(count) - 1), { ...bg, fg: p.accent, bold: true });
    scr.text(x + w - textWidth(count), y + 1, count, { ...bg, fg: p.dim });
    const r: Rect = { x, y: y + 2, w, h: Math.max(1, Math.min(h, box.inner.h - 4)) };
    this.listRect = r;
    clampList(this.list, rows, r.h);
    drawList(
      scr,
      p,
      r,
      this.list,
      rows,
      (row, ry, sel) => {
        if (row.kind === 'group') return void scr.text(r.x, ry, fit(row.title, r.w - 1), { ...bg, fg: p.dim, bold: true });
        const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg, bold: sel };
        scr.text(r.x + 1, ry, fit(row.ref.text, Math.min(nameW, r.w - 2)), st);
        if (nameW + 3 < r.w - 1) scr.text(r.x + nameW + 3, ry, fit(row.ref.detail, r.w - nameW - 4), { ...st, fg: p.dim, bold: false });
      },
      { bg: p.barBg },
    );
  }
}

/** `text` with `ref` put in at `pos`; `end` is the position after it. */
export function insertRef(text: string, pos: number, ref: string): { text: string; end: number } {
  // `$WF_BASE` before a letter would read on into it and name another variable.
  const put = ref.startsWith('$') && /^[A-Za-z0-9_]/.test(text.slice(pos)) ? '${' + ref.slice(1) + '}' : ref;
  return { text: text.slice(0, pos) + put + text.slice(pos), end: pos + put.length };
}

/** A row of the text as drawn: `cells` are its graphemes with their column; `end` excludes the newline. */
interface TextRow {
  start: number;
  end: number;
  cells: { at: number; x: number; w: number; g: string }[];
}

function textRows(text: string, width: number): TextRow[] {
  const rows: TextRow[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    let row: TextRow = { start, end: start, cells: [] };
    let x = 0;
    for (const g of graphemes(line)) {
      const shown = clusterWidth(g) ? g : g === '\t' ? ' ' : '·'; // control characters take a cell, so the cursor can stand on them
      const w = clusterWidth(shown);
      if (x + w > width && row.cells.length) {
        rows.push(row);
        row = { start: row.end, end: row.end, cells: [] };
        x = 0;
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

export class RefPlacer {
  readonly text: string;
  readonly ref: string;
  pos: number;
  private readonly field: string;
  /** The `{{…}}` already there: the cursor never stands inside one. */
  private readonly spans: { start: number; end: number }[];
  private width = 72;
  private top = 0;
  private rect: Rect | null = null;

  constructor(o: { field: string; text: string; ref: string; pos: number }) {
    this.field = o.field;
    this.text = o.text;
    this.ref = o.ref;
    this.spans = parseTemplate(o.text);
    this.pos = this.outside(Math.min(o.pos, o.text.length));
  }

  private outside(pos: number, d: -1 | 0 | 1 = 0): number {
    const s = this.spans.find((v) => pos > v.start && pos < v.end);
    if (!s) return pos;
    return d ? (d < 0 ? s.start : s.end) : pos - s.start < s.end - pos ? s.start : s.end;
  }

  private rowOf(rows: readonly TextRow[]): number {
    // At a soft wrap the position is both rows': the cursor shows on the later one, before its character.
    return rows.findLastIndex((r) => r.start <= this.pos && this.pos <= r.end);
  }

  /** The position at column `x` of a row. */
  private at(r: TextRow, x: number): number {
    return r.cells.find((c) => x < c.x + c.w)?.at ?? r.end;
  }

  key(k: Key): 'insert' | 'cancel' | null {
    if (k.kind !== 'key') return null;
    if (k.name === 'enter') return 'insert';
    if (k.name === 'esc') return 'cancel';
    const rows = textRows(this.text, this.width);
    const i = this.rowOf(rows);
    const r = rows[i]!;
    const page = Math.max(1, (this.rect?.h ?? 10) - 1);
    if (k.name === 'left') {
      const prev = r.cells.findLast((c) => c.at < this.pos)?.at ?? (i > 0 ? (rows[i - 1]!.end < r.start ? rows[i - 1]!.end : rows[i - 1]!.cells.at(-1)!.at) : 0);
      this.pos = this.outside(prev, -1);
    } else if (k.name === 'right') {
      const next = r.cells.find((c) => c.at > this.pos)?.at ?? (this.pos < r.end ? r.end : (rows[i + 1]?.start ?? r.end));
      this.pos = this.outside(next, 1);
    } else if (k.name === 'home') this.pos = this.outside(r.start);
    else if (k.name === 'end') this.pos = this.outside(r.end);
    else {
      const d = ({ up: -1, down: 1, pgup: -page, pgdn: page } as Record<string, number>)[k.name];
      if (d) this.rowsBy(rows, i, d);
    }
    return null;
  }

  private rowsBy(rows: readonly TextRow[], i: number, d: number): void {
    const x = rows[i]!.cells.find((c) => c.at === this.pos)?.x ?? (rows[i]!.cells.at(-1) ? rows[i]!.cells.at(-1)!.x + rows[i]!.cells.at(-1)!.w : 0);
    this.pos = this.outside(this.at(rows[Math.max(0, Math.min(rows.length - 1, i + d))]!, x));
  }

  mouse(m: Mouse): void {
    const r = this.rect;
    if (!r) return;
    const rows = textRows(this.text, this.width);
    if (m.wheel) return this.rowsBy(rows, this.rowOf(rows), m.wheel * 3);
    if (m.release || m.drag || m.button !== 0 || m.x < r.x || m.x >= r.x + r.w || m.y < r.y || m.y >= r.y + r.h) return;
    const row = rows[this.top + m.y - r.y];
    this.pos = row ? this.outside(this.at(row, m.x - r.x)) : this.text.length;
  }

  draw(scr: Screen, p: Palette): void {
    const inner = Math.max(10, Math.min(scr.cols - 8, 76));
    this.width = inner - 1; // the last column is the cursor's, at the end of a full row
    const rows = textRows(this.text, this.width);
    const h = Math.max(1, Math.min(scr.rows - 8, rows.length));
    const box = drawBox(scr, p, [fit(`Where in ${this.field}?  ${this.ref}`, inner), '', ...Array<string>(h).fill(''), '', fit('←→ ↑↓ or a click: move · Enter insert · Esc cancel', inner)], { minWidth: inner });
    if (!box) {
      this.rect = null;
      return;
    }
    const r: Rect = { x: box.inner.x, y: box.inner.y + 2, w: box.inner.w, h: Math.max(1, Math.min(h, box.inner.h - 4)) };
    this.rect = r;
    const cur = this.rowOf(rows);
    if (cur < this.top) this.top = cur;
    if (cur >= this.top + r.h) this.top = cur - r.h + 1;
    this.top = Math.max(0, Math.min(this.top, rows.length - r.h));
    for (let i = 0; i < r.h; i++) {
      const row = rows[this.top + i];
      if (!row) break;
      for (const c of row.cells) scr.text(r.x + c.x, r.y + i, c.g, { bg: p.barBg, fg: this.spans.some((s) => c.at >= s.start && c.at < s.end) ? p.accent : p.fg });
      if (this.top + i !== cur) continue;
      const on = row.cells.find((c) => c.at === this.pos);
      const last = row.cells.at(-1);
      scr.text(r.x + (on ? on.x : last ? last.x + last.w : 0), r.y + i, on ? on.g : ' ', { bg: p.accent, fg: p.barBg, bold: true });
    }
    const dim = { bg: p.barBg, fg: p.dim };
    if (this.top > 0) scr.put(r.x + r.w, r.y, '↑', dim);
    if (this.top + r.h < rows.length) scr.put(r.x + r.w, r.y + r.h - 1, '↓', dim);
  }
}
