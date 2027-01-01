/** The rows of the Step Inspector: a left and a right part, and the item they belong to. The decision that is made in it has the same ones. */
import { type Screen, type Style, fit, plainText, textWidth, wrap } from './buffer.ts';
import type { Palette } from './renderer.ts';
import type { Rect } from './widgets.ts';

export type Ink = 'fg' | 'muted' | 'dim' | 'working' | 'needs' | 'quiet' | 'error' | 'ok';
/** `mark`: how it stands out while its item has the keyboard: in bold, or as a plate in reverse. */
export interface Piece { text: string; ink: Ink; bold?: boolean; mark?: 'bold' | 'plate' }
/** `id`: the item it is part of, which the keyboard can be on. Its first row starts with two free columns, for the `❯`. */
export interface Row<Id extends string = string> { l: Piece[]; r?: Piece[]; id?: Id }

export const piece = (text: string, ink: Ink = 'fg', bold = false): Piece => ({ text: plainText(text), ink, bold });
/** `text` in lines of `w` columns, and in one line. Both measure what will be drawn: colours that a program left in it go first. */
export const linesOf = (text: string, w: number): string[] => wrap(plainText(text), w);
export const clip = (text: string, w: number): string => fit(plainText(text), w);
export const GAP: Row<never> = { l: [] };
export const heading = (text: string, r?: Piece[]): Row<never> => ({ l: [piece(text, 'dim')], ...(r ? { r } : {}) });
/** `text` in rows of `w` columns. */
export const prose = (text: string, w: number, ink: Ink = 'muted', bold = false): Row<never>[] => linesOf(text, w).map((t) => ({ l: [piece(t, ink, bold)] }));

const widthOf = (ps: readonly Piece[]) => ps.reduce((n, p) => n + textWidth(p.text), 0);

/** `l` with `r` at the right end; where both do not fit in one row, `r` has rows of its own. */
export function pair<Id extends string = never>(l: Piece[], r: Piece[], w: number, id?: Id): Row<Id>[] {
  const of = id === undefined ? {} : { id };
  if (!widthOf(r) || widthOf(l) + 1 + widthOf(r) <= w) return [{ l, r, ...of }];
  const [one] = r;
  const under = one && widthOf(r) > w ? wrap(r.map((p) => p.text).join(''), w - 4).map((t) => [{ ...one, text: t }]) : [r];
  return [{ l, ...of }, ...under.map((x) => ({ l: [], r: x, ...of }))];
}

/** The whole name of a step, on as many rows as it takes, with its state after it. */
export function title(name: string, state: Piece[], w: number): Row<never>[] {
  const all = linesOf(name.replace(/\s+/g, ' '), w).map((t) => piece(t, 'fg', true));
  return [...all.slice(0, -1).map((p): Row<never> => ({ l: [p] })), ...pair([all.at(-1) ?? piece('')], state, w)];
}

/** `path`: null for a file that is not there, which nothing can open. */
export interface StepFile {
  name: string;
  note: string;
  path: string | null;
}

/** The whole name, on as many rows as it takes: cut, two files of steps with long names would look the same. */
export function fileRow<Id extends string>(f: StepFile, w: number, id: Id): Row<Id>[] {
  const of = f.path === null ? undefined : id;
  const all = linesOf(f.name, w - 2).map((t) => piece(`  ${t}`, f.path === null ? 'dim' : 'fg'));
  return [...all.slice(0, -1).map((p): Row<Id> => ({ l: [p], ...(of === undefined ? {} : { id: of }) })), ...pair([all.at(-1) ?? piece('')], f.note ? [piece(clip(f.note, w - 2), 'dim')] : [], w, of)];
}

/** Blank rows only where there is room for all of them. */
export function squeeze<R extends Row>(rows: readonly R[], h: number): R[] {
  return rows.length <= h ? [...rows] : rows.filter((r) => r.l.length || r.r?.length || r.id !== undefined);
}

/**
 * Draw `rows` from `scroll` on into `r`, the text area. Those of an item that is `on` have the keyboard: they are
 * raised over the whole width, a column further on both sides, and the first has a `❯`.
 */
export function drawRows(scr: Screen, p: Palette, r: Rect, rows: readonly Row[], o: { scroll?: number; on?: (id: string) => boolean } = {}): void {
  const scroll = o.scroll ?? 0;
  const isOn = (row: Row | undefined) => row?.id !== undefined && !!o.on?.(row.id);
  for (let i = 0; i < r.h; i++) {
    const row = rows[scroll + i];
    if (!row) break;
    const y = r.y + i;
    const on = isOn(row);
    const bg = on ? p.selBg : undefined;
    if (on) scr.fill(r.x - 1, y, r.w + 2, 1, ' ', { bg });
    const style = ({ ink, bold, mark }: Piece): Style => (on ? { fg: p.sel[ink], bg, bold: bold || !!mark, inverse: mark === 'plate' } : { fg: p[ink], bg, bold });
    const right = row.r ?? [];
    const rw = widthOf(right);
    const end = r.x + r.w - (rw ? rw + 1 : 0);
    let x = r.x;
    for (const s of row.l) if (x < end) x = scr.text(x, y, s.text, style(s), end - x);
    x = r.x + Math.max(0, r.w - rw);
    for (const s of right) if (x < r.x + r.w) x = scr.text(x, y, s.text, style(s), r.x + r.w - x);
    if (on && !isOn(rows[scroll + i - 1])) scr.put(r.x, y, '❯', { fg: p.sel.fg, bg, bold: true });
  }
}
