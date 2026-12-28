/**
 * The Step Inspector on a screen: docked on the right of the graph or the list, with at most one item that has the
 * keyboard. A decision that is made in it is the DecisionCard's to handle: that draws itself into the same rows.
 */
import type { Screen } from './buffer.ts';
import type { ItemId, StepInspectorModel } from './inspectorModel.ts';
import { type Row, drawRows, piece, squeeze } from './inspectorRows.ts';
import type { Palette } from './renderer.ts';
import type { Key } from './term.ts';
import type { Rect } from './widgets.ts';

/** A narrower pane belongs to the graph alone. */
export const INSPECTOR_MIN_COLS = 96;
/** The least pane in which a decision is made in the Inspector: any smaller one has the card. */
export const INLINE_MIN = { cols: 100, rows: 30 };

/** The columns that the Inspector takes of a pane, its line included. */
export const inspectorWidth = (cols: number): number => (cols >= 130 ? 40 : cols >= INSPECTOR_MIN_COLS ? 34 : 0);

/** Where its text goes: over it are the header and its line, under it the line about the run and the keys. */
export function inspectorRect(cols: number, rows: number): Rect | null {
  const w = inspectorWidth(cols);
  return w ? { x: cols - w + 2, y: 2, w: w - 4, h: Math.max(0, rows - 4) } : null;
}

export type InspectorEvent = { kind: 'leave' } | { kind: 'use'; item: ItemId } | null;

export class StepInspectorView {
  /** The item that has the keyboard, while the Inspector has it. */
  private at: ItemId | null = null;
  private scroll = 0;
  private max = 0;
  /** Bring the item into view: the wheel must be able to leave it. */
  private reveal = false;
  private of = '';
  private rect: Rect | null = null;
  private shown: Row<ItemId>[] = [];
  /** The last row says how much more there is. */
  private cut = false;

  get item(): ItemId | null {
    return this.at;
  }

  /** Is there anything to do in it for the keyboard: an item to use, or more to read than there is room for? */
  get usable(): boolean {
    return this.max > 0 || this.shown.some((r) => r.id !== undefined);
  }

  /** What can be used in it, in order. */
  private items(): ItemId[] {
    return [...new Set(this.shown.flatMap((r) => (r.id === undefined ? [] : [r.id])))];
  }

  /** Give it the keyboard, on `item` or the first there is. False: it has nothing to use, nor to scroll. */
  enter(item: ItemId | null = null): boolean {
    const all = this.items();
    this.at = item !== null && all.includes(item) ? item : (all[0] ?? null);
    this.reveal = true;
    return this.usable;
  }

  /** Have the keyboard on `item` again with the next frame, if it is still there. */
  keep(item: ItemId | null): void {
    this.at = item;
    this.reveal = true;
  }

  /** Is the first row of the item that has the keyboard on the screen? */
  private get inSight(): boolean {
    const y = this.shown.findIndex((r) => r.id === this.at) - this.scroll;
    return y >= 0 && y < (this.rect?.h ?? 0) - (this.cut ? 1 : 0);
  }

  key(k: Key): InspectorEvent | undefined {
    if (k.kind === 'char') {
      if (k.ctrl || k.alt || (k.ch !== 'j' && k.ch !== 'k')) return undefined;
      return this.move(k.ch === 'j' ? 1 : -1);
    }
    switch (k.name) {
      case 'esc': return { kind: 'leave' };
      case 'enter':
        if (this.at === null || k.alt || k.burst) return null;
        // Nobody uses what they cannot see: the first Enter brings it into view.
        if (!this.inSight) return (this.reveal = true), null;
        return { kind: 'use', item: this.at };
      case 'down': case 'tab': return this.move(1);
      case 'up': case 'backtab': return this.move(-1);
      case 'pgup': case 'pgdn': return this.wheel((k.name === 'pgdn' ? 1 : -1) * Math.max(1, (this.rect?.h ?? 2) - 2)), null;
      case 'home': case 'end': return this.wheel(k.name === 'end' ? Infinity : -Infinity), null;
      default: return null;
    }
  }

  private move(d: 1 | -1): null {
    const all = this.items();
    if (!all.length) return this.wheel(d), null;
    const i = this.at === null ? -1 : all.indexOf(this.at);
    this.at = all[(i + d + all.length) % all.length] ?? null;
    this.reveal = true;
    return null;
  }

  wheel(d: number): void {
    this.reveal = false;
    this.scroll = Math.max(0, Math.min(this.max, this.scroll + d));
  }

  /** What is drawn at a cell: an item, `''` for anything else in here, null outside. */
  hit(x: number, y: number): ItemId | '' | null {
    const r = this.rect;
    if (!r || x < r.x - 1 || x > r.x + r.w || y < r.y || y >= r.y + r.h) return null;
    return this.cut && y === r.y + r.h - 1 ? '' : (this.shown[this.scroll + y - r.y]?.id ?? '');
  }

  hide(): void {
    this.rect = null;
    this.at = null;
    this.shown = [];
    this.max = 0;
  }

  /** `of`: names the step; another one starts at its top. Null: `rows` are not of one step. */
  draw(scr: Screen, p: Palette, r: Rect, what: StepInspectorModel | Row<never>[], o: { of: string; focused: boolean }): void {
    if (o.of !== this.of) {
      this.of = o.of;
      this.scroll = 0;
    }
    this.rect = r;
    this.shown = squeeze(Array.isArray(what) ? what : what.rows(r.w), r.h);
    this.cut = this.shown.length > r.h;
    const h = this.cut ? r.h - 1 : r.h;
    this.max = Math.max(0, this.shown.length - h);
    const all = this.items();
    if (!o.focused) this.at = null;
    // What it was on is gone: the first of what there is now.
    else if (this.at === null || !all.includes(this.at)) this.at = all[0] ?? null;
    if (this.at !== null && this.reveal) {
      const first = this.shown.findIndex((x) => x.id === this.at);
      const last = this.shown.findLastIndex((x) => x.id === this.at);
      this.scroll = Math.max(last + 1 - h, Math.min(this.scroll, first));
      if (first === this.shown.findIndex((x) => x.id !== undefined)) this.scroll = Math.max(0, last + 1 - h);
    }
    this.reveal = false;
    this.scroll = Math.max(0, Math.min(this.max, this.scroll));
    drawRows(scr, p, { ...r, h }, this.shown, { scroll: this.scroll, on: (id) => id === this.at });
    if (!this.cut) return;
    const below = this.max - this.scroll;
    drawRows(scr, p, { ...r, y: r.y + h, h: 1 }, [{ l: [piece(below ? `  ${below} more ↓` : '  ↑ more above', 'dim')], ...(below && this.scroll ? { r: [piece('↑', 'dim')] } : {}) }]);
  }
}

/** The line between the graph and the Inspector, under the header's. */
export function drawDock(scr: Screen, p: Palette): void {
  const x = scr.cols - inspectorWidth(scr.cols);
  scr.put(x, 1, '┬', { fg: p.hairline });
  for (let y = 2; y < scr.rows - 2; y++) scr.put(x, y, '│', { fg: p.hairline });
}
