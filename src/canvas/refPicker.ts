/**
 * A searchable list a form opens over itself: a variable to insert, a step to go to, a model. It shows
 * rows of text and detail under group headings and returns the one picked. Pure state + drawing.
 */
import type { Reference } from '../schema/references.ts';
import { type Screen, fit, textWidth } from './buffer.ts';
import type { Palette } from './renderer.ts';
import { type Key, type Mouse, isPrintable } from './term.ts';
import { type ListRow, type ListState, type Rect, clampList, drawBox, drawList, dropLast, listClick, listKey, listWheel, newList } from './widgets.ts';

export type RefPick<T extends Reference = Reference> = { kind: 'pick'; ref: T } | { kind: 'cancel' } | null;

type Row<T> = ListRow & ({ kind: 'group'; title: string } | { kind: 'ref'; ref: T });

export class RefPicker<T extends Reference = Reference> {
  readonly title: string;
  query = '';
  readonly list: ListState = newList();
  private readonly refs: readonly T[];
  /** What the rows are, for their count. */
  private readonly noun: string;
  private listRect: Rect | null = null;

  constructor(title: string, refs: readonly T[], o: { noun?: string; current?: (ref: T) => boolean } = {}) {
    this.title = title;
    this.refs = refs;
    this.noun = o.noun ?? 'variables';
    this.search('');
    const at = o.current ? this.rows().findIndex((r) => r.kind === 'ref' && o.current!(r.ref)) : -1;
    if (at >= 0) this.list.cursor = at;
  }

  /** Every word of the search is in the reference, its group or its description. */
  rows(): Row<T>[] {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    const out: Row<T>[] = [];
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

  private pick(): RefPick<T> {
    const r = this.rows()[this.list.cursor];
    return r?.kind === 'ref' ? { kind: 'pick', ref: r.ref } : null;
  }

  key(k: Key): RefPick<T> {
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

  mouse(m: Mouse): RefPick<T> {
    if (!this.listRect) return null;
    const rows = this.rows();
    if (m.wheel) {
      listWheel(this.list, rows, this.listRect.h, m.wheel);
      return null;
    }
    return listClick(this.list, rows, this.listRect, m) ? this.pick() : null;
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
    const count = found === this.refs.length ? `${found} ${this.noun}` : `${found} of ${this.refs.length}`;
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
        if (nameW + 3 < r.w - 1) scr.text(r.x + nameW + 3, ry, fit(row.ref.detail, r.w - nameW - 4), { ...st, fg: (sel ? p.sel : p).dim, bold: false });
      },
      { bg: p.barBg },
    );
  }
}
