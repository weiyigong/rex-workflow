/**
 * Small widgets shared by the full-screen apps: a scrollable list with non-selectable header rows,
 * a centred modal box, and single-line text input. Pure state + drawing; the apps own the modes.
 */
import { type Screen, type Style, fit, graphemes, textWidth, wrap } from './buffer.ts';
import type { Palette } from './renderer.ts';
import { type Key, type Mouse, isPrintable } from './term.ts';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Rows are anything with a `selectable` flag (headers, blank lines and guidance text are not). */
export interface ListRow {
  selectable: boolean;
}

/** `cursor` indexes rows (always a selectable one when any exists); `scroll` is the first row shown. */
export interface ListState {
  cursor: number;
  scroll: number;
  /** The line of the screen that the cursor row was drawn in last. None: not since the user chose that row. */
  line?: number;
  /**
   * That line changed since, whatever moved it: the rows, the wheel or the size of the screen. A pointer that stood
   * still is on another row then, so the next click there only selects.
   */
  slid?: boolean;
}

export function newList(): ListState {
  return { cursor: 0, scroll: 0 };
}

/** The user chose the cursor row, where it is or will be drawn. */
export function chosen(st: ListState): void {
  st.line = undefined;
  st.slid = undefined;
}

function step(rows: readonly ListRow[], from: number, d: 1 | -1): number {
  for (let i = from + d; i >= 0 && i < rows.length; i += d) if (rows[i]!.selectable) return i;
  return -1;
}

/** The selectable row nearest to `i` (looking down first), or -1 when none is. */
function nearest(rows: readonly ListRow[], i: number): number {
  const at = Math.max(0, Math.min(rows.length - 1, i));
  if (rows[at]?.selectable) return at;
  const down = step(rows, at, 1);
  return down >= 0 ? down : step(rows, at, -1);
}

/**
 * Keep the cursor on a selectable row and on screen in a viewport `h` rows high. When the cursor is
 * the first item under a header, the header (and the blank rows over it) scroll into view with it, but for a row that
 * `stays`: one that is in view keeps its line, as a second click on it may follow.
 */
export function clampList(st: ListState, rows: readonly ListRow[], h: number, stays = false): void {
  const c = nearest(rows, st.cursor);
  st.cursor = c < 0 ? 0 : c;
  h = Math.max(1, h);
  const was = st.scroll;
  if (c >= 0) {
    if (st.cursor < st.scroll) st.scroll = st.cursor;
    if (st.cursor >= st.scroll + h) st.scroll = st.cursor - h + 1;
    if ((!stays || st.scroll !== was) && st.cursor === st.scroll) while (st.scroll > 0 && !rows[st.scroll - 1]!.selectable && st.cursor - (st.scroll - 1) < h) st.scroll--;
  }
  st.scroll = Math.max(0, Math.min(st.scroll, rows.length - h));
}

/**
 * Navigation keys: ↑↓ (and j/k with `vi`), PgUp/PgDn, Home/End. Returns 'enter' / 'esc' for the
 * caller to act on, 'moved' when the key was a navigation key, null for anything else.
 */
export function listKey(st: ListState, rows: readonly ListRow[], k: Key, h: number, o: { vi?: boolean } = {}): 'enter' | 'esc' | 'moved' | null {
  const vi = o.vi ?? true;
  const page = Math.max(1, h - 1);
  // A page jump that lands on a header goes on to the next item in the direction of travel.
  const land = (i: number, d: 1 | -1) => {
    const at = Math.max(0, Math.min(rows.length - 1, i));
    if (rows[at]?.selectable) return at;
    const s = step(rows, at, d);
    return s >= 0 ? s : nearest(rows, at);
  };
  let to: number;
  if (k.kind === 'key') {
    if (k.name === 'enter') return 'enter';
    if (k.name === 'esc') return 'esc';
    if (k.name === 'up') to = step(rows, st.cursor, -1);
    else if (k.name === 'down') to = step(rows, st.cursor, 1);
    else if (k.name === 'home') to = step(rows, -1, 1);
    else if (k.name === 'end') to = step(rows, rows.length, -1);
    else if (k.name === 'pgup') to = land(st.cursor - page, -1);
    else if (k.name === 'pgdn') to = land(st.cursor + page, 1);
    else return null;
  } else if (vi && !k.ctrl && !k.alt && (k.ch === 'j' || k.ch === 'k')) {
    to = step(rows, st.cursor, k.ch === 'j' ? 1 : -1);
  } else return null;
  if (to >= 0) st.cursor = to;
  clampList(st, rows, h);
  chosen(st);
  return 'moved';
}

/** Mouse wheel: scroll the viewport by 3 rows, dragging the cursor along if it would leave it. */
export function listWheel(st: ListState, rows: readonly ListRow[], h: number, wheel: -1 | 0 | 1): void {
  if (!wheel) return;
  st.scroll = Math.max(0, Math.min(Math.max(0, rows.length - h), st.scroll + wheel * 3));
  if (st.cursor < st.scroll || st.cursor >= st.scroll + h) {
    const inView = wheel > 0 ? step(rows, st.scroll - 1, 1) : step(rows, Math.min(rows.length, st.scroll + h), -1);
    if (inView >= st.scroll && inView < st.scroll + h) {
      st.cursor = inView;
      st.slid = true; // nobody chose that one
    }
  }
}

/** The row index under a mouse event inside `r`, or null (outside, or past the last row). */
export function listHit(st: ListState, rows: readonly ListRow[], r: Rect, m: Pick<Mouse, 'x' | 'y'>): number | null {
  if (m.x < r.x || m.x >= r.x + r.w || m.y < r.y || m.y >= r.y + r.h) return null;
  const i = st.scroll + (m.y - r.y);
  return i < rows.length ? i : null;
}

/**
 * A click on a list: selects a selectable row; a click on the row that is already selected
 * activates it ('activate'), unless it `slid` there. Returns null when the click hit nothing selectable.
 */
export function listClick(st: ListState, rows: readonly ListRow[], r: Rect, m: Mouse): 'select' | 'activate' | null {
  if (m.release || m.drag || m.wheel || m.button !== 0) return null;
  const i = listHit(st, rows, r, m);
  if (i === null || !rows[i]!.selectable) return null;
  if (i === st.cursor && !st.slid) return 'activate';
  st.cursor = i;
  chosen(st);
  return 'select';
}

/** Does `drawList` put a ↑ or ↓ over the last column of row `idx`? */
export const hasScrollMark = (st: ListState, rows: readonly ListRow[], h: number, idx: number): boolean =>
  (idx === st.scroll && idx > 0) || (idx === st.scroll + h - 1 && idx < rows.length - 1);

/**
 * Draw rows `scroll…` into `r`. The cursor row gets `selBg` across the full width before `draw`
 * paints it; ↑ / ↓ in the right column mark rows hidden above / below.
 */
export function drawList<T extends ListRow>(scr: Screen, p: Palette, r: Rect, st: ListState, rows: readonly T[], draw: (row: T, y: number, selected: boolean, index: number) => void, o: { focused?: boolean; bg?: string | ((row: T) => string | undefined) } = {}): void {
  const line = r.y + st.cursor - st.scroll;
  st.slid ||= st.line !== undefined && st.line !== line;
  st.line = line;
  for (let i = 0; i < r.h; i++) {
    const idx = st.scroll + i;
    const row = rows[idx];
    if (!row) break;
    const sel = idx === st.cursor && row.selectable && o.focused !== false;
    if (sel) scr.fill(r.x, r.y + i, r.w, 1, ' ', { bg: p.selBg });
    draw(row, r.y + i, sel, idx);
  }
  const mark = (i: number): Style => {
    const bg = typeof o.bg === 'function' ? o.bg(rows[st.scroll + i]!) : o.bg;
    return { fg: (bg === p.selBg ? p.sel : p).dim, ...(bg ? { bg } : {}) };
  };
  if (st.scroll > 0 && rows[st.scroll]) scr.put(r.x + r.w - 1, r.y, '↑', mark(0));
  if (st.scroll + r.h < rows.length) scr.put(r.x + r.w - 1, r.y + r.h - 1, '↓', mark(r.h - 1));
}

/**
 * Scroll state of a box whose middle lines overflow (see drawBox `scroll`): `top` is the first
 * middle line shown. drawBox clamps it and sets `page` (middle lines in view) and `max` (the
 * largest `top`), which the key and wheel helpers use.
 */
export interface BoxScroll {
  top: number;
  page: number;
  max: number;
}

export function newBoxScroll(): BoxScroll {
  return { top: 0, page: 1, max: 0 };
}

/** ↑↓ / PgUp PgDn / Home End scroll the box (true: the key was one of them); other keys are the caller's. */
export function boxScrollKey(st: BoxScroll, k: Key): boolean {
  if (k.kind !== 'key') return false;
  const page = Math.max(1, st.page - 1);
  const d = { up: -1, down: 1, pgup: -page, pgdn: page, home: -Infinity, end: Infinity }[k.name as string];
  if (d === undefined) return false;
  st.top = Math.max(0, Math.min(st.max, st.top + d));
  return true;
}

/** Mouse wheel: 3 lines per notch. */
export function boxScrollWheel(st: BoxScroll, wheel: -1 | 0 | 1): void {
  st.top = Math.max(0, Math.min(st.max, st.top + wheel * 3));
}

/** How wide the lines of a box may be. */
export const boxWidth = (scr: Screen): number => Math.max(1, scr.cols - 8);

/**
 * A centred rounded box on `barBg` with `lines` (the first is bold unless `plainTitle`). With
 * `wrap`, long lines wrap to the box instead of being cut; with `keepLast`, an overflowing box keeps
 * its last line (the key hints) and marks the cut with '…'. With `scroll`, an overflowing box keeps
 * its first line (the title) and its last one (the key hints, however many rows they wrap to) and
 * shows a scrollable window of the lines between, with '↑ more' on the top border and the line
 * range and '↓ more' on the bottom one. Returns the box, the inner text area and `foot`: the rows
 * that show the last line as drawn (all of its rows, only its final row when keepLast cut the box,
 * none when the box cut it off).
 */
export function drawBox(scr: Screen, p: Palette, lines: readonly string[], o: { wrap?: boolean; keepLast?: boolean; plainTitle?: boolean; minWidth?: number; scroll?: BoxScroll } = {}): { box: Rect; inner: Rect; foot: Rect } | null {
  const maxInner = boxWidth(scr);
  const wrapped = (l: string) => (o.wrap ? (l ? wrap(l, maxInner) : ['']) : [l]);
  const body = lines.flatMap(wrapped);
  const h = Math.min(scr.rows - 2, body.length + 2);
  // Scrolling: the title and the key hints stay; `page` lines of the middle show from `top`.
  // Where they leave no line for the rest, the title goes first, then the hints: everything can be scrolled to.
  const ends = o.scroll && lines.length > 2 ? [wrapped(lines[0]!).length, wrapped(lines.at(-1)!).length] as const : [0, 0] as const;
  const head = ends[0] + ends[1] < h - 2 ? ends[0] : 0;
  const foot = head + ends[1] < h - 2 ? ends[1] : 0;
  const page = h - 2 - head - foot;
  const sc = o.scroll && body.length > h - 2 && page >= 1 ? o.scroll : null;
  const mid = body.length - head - foot;
  let marks = { up: '', down: '' };
  if (o.scroll) Object.assign(o.scroll, sc ? { page, max: mid - page, top: Math.max(0, Math.min(mid - page, o.scroll.top)) } : { top: 0, page: mid, max: 0 });
  if (sc) marks = { up: sc.top > 0 ? ' ↑ more ' : '', down: ` lines ${sc.top + 1}–${sc.top + page} of ${mid}${sc.top < sc.max ? ' · ↓ more' : ''} ` };
  const markW = sc ? textWidth(` lines ${mid}–${mid} of ${mid} · ↓ more `) : 0;
  // One by one: a long file in a narrow pane has more rows than a call takes arguments.
  const widest = body.reduce((max, l) => Math.max(max, textWidth(l)), Math.max(o.minWidth ?? 0, markW + 2));
  const w = Math.min(scr.cols - 4, widest + 4);
  if (w < 4 || h < 3) return null;
  const x = Math.floor((scr.cols - w) / 2);
  const y = Math.floor((scr.rows - h) / 2);
  const st = { bg: p.barBg, fg: p.fg };
  drawFrame(scr, p, { x, y, w, h });
  for (const [mark, my] of [[marks.up, y], [marks.down, y + h - 1]] as const) {
    if (mark) scr.text(x + Math.max(1, w - 2 - textWidth(mark)), my, fit(mark, w - 2), { ...st, fg: p.dim });
  }
  let shown = body.slice(0, h - 2);
  let lastRows = body.length <= h - 2 ? wrapped(lines.at(-1) ?? '').length : 0;
  if (sc) {
    shown = [...body.slice(0, head), ...body.slice(head + sc.top, head + sc.top + page), ...body.slice(body.length - foot)];
    lastRows = foot;
  } else if (o.keepLast && body.length > h - 2 && h - 2 >= 2) {
    shown = [...body.slice(0, h - 4), '…', body.at(-1)!];
    lastRows = 1;
  }
  shown.forEach((l, i) => scr.text(x + 2, y + 1 + i, fit(l, w - 4), { ...st, bold: i === 0 && !o.plainTitle }));
  return { box: { x, y, w, h }, inner: { x: x + 2, y: y + 1, w: w - 4, h: h - 2 }, foot: { x: x + 2, y: y + 1 + shown.length - lastRows, w: w - 4, h: lastRows } };
}

/** Remove the last grapheme (one Backspace). */
export function dropLast(s: string): string {
  const gs = graphemes(s);
  gs.pop();
  return gs.join('');
}

/**
 * One key for a single-line text field: Backspace deletes a grapheme, printable characters are
 * appended, Enter submits and Esc cancels. `buf` is the new text either way.
 */
export function inputKey(buf: string, k: Key): { buf: string; action: 'submit' | 'cancel' | null } {
  if (k.kind === 'key') {
    if (k.name === 'enter') return { buf, action: 'submit' };
    if (k.name === 'esc') return { buf, action: 'cancel' };
    if (k.name === 'backspace') return { buf: dropLast(buf), action: null };
    return { buf, action: null };
  }
  if (!k.ctrl && isPrintable(k.ch)) return { buf: buf + k.ch, action: null };
  // Ctrl-U clears the field, as in a shell.
  if (k.ctrl && k.ch === 'u') return { buf: '', action: null };
  return { buf, action: null };
}

/** Clear `r` and put a thin border round it. */
export function drawFrame(scr: Screen, p: Palette, { x, y, w, h }: Rect): void {
  const st: Style = { bg: p.barBg, fg: p.rail };
  scr.fill(x, y, w, h, ' ', st);
  scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', st);
  scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', st);
  for (let i = 1; i < h - 1; i++) for (const bx of [x, x + w - 1]) scr.put(bx, y + i, '│', st);
}

/** A piece of a line of chrome, in one colour. */
export interface Seg {
  text: string;
  fg: string;
  bold?: boolean;
}

const segsWidth = (segs: readonly Seg[]) => segs.reduce((n, s) => n + textWidth(s.text), 0);

/** Below this many rows a screen has no hairline under its header: they are for what it shows. */
export const MIN_HAIRLINE_ROWS = 10;

/** One line over a hairline: what this is on the left, how it is doing on the right, which is never cut. Returns where the right part starts. */
export function drawHeader(scr: Screen, p: Palette, left: readonly Seg[], right: readonly Seg[], rule = true): number {
  scr.fill(0, 0, scr.cols, 1, ' ', {});
  if (rule) scr.fill(0, 1, scr.cols, 1, '─', { fg: p.hairline });
  const at = scr.cols - 1 - segsWidth(right);
  let x = 1;
  let room = Math.max(0, at - 3);
  for (const s of left) {
    if (room <= 0) break;
    const text = fit(s.text, room);
    x = scr.text(x, 0, text, { fg: s.fg, bold: s.bold });
    room -= textWidth(text);
  }
  x = Math.max(1, at);
  for (const s of right) x = scr.text(x, 0, s.text, { fg: s.fg, bold: s.bold });
  return Math.max(1, at);
}

/** Does the daemon answer? `connecting`: nobody knows yet. */
export type LinkState = 'live' | 'connecting' | 'offline';

/** `14:05` */
export const clockTime = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);

/**
 * How current a screen is, for the right end of its header. Offline it is as the daemon said it last, at `seenAt`: that
 * time goes where `room` has too few columns.
 */
export function linkSeg(p: Palette, link: LinkState, seenAt: number | null, room = Infinity): Seg {
  if (link !== 'offline') return { text: link === 'live' ? '● live' : '… connecting', fg: p.dim };
  const since = seenAt === null ? '' : ` · ${clockTime(seenAt)}`;
  const text = '○ offline';
  return { text: textWidth(text + since) <= room ? text + since : text, fg: p.needs };
}

/** What a key does now, and to what: a click on its hint does that, and only while it is still the same. */
export interface HintAction {
  action: string;
  key: Key;
  node?: string;
  iter?: number;
  pane?: string | null;
}

/** A key as the user sees it, and what it does now in words. `does`: null where a click cannot press it. */
export interface KeyHint {
  label: string;
  words: string;
  does: HintAction | null;
}

export const plainKey = (k: string): Key => (['enter', 'esc', 'tab'].includes(k) ? { kind: 'key', name: k as 'enter', shift: false } : { kind: 'char', ch: k, ctrl: false, alt: false });
export const ctrlKey = (ch: string): Key => ({ kind: 'char', ch, ctrl: true, alt: false });
const labelOf = (k: Key) => (k.kind === 'char' ? `${k.ctrl ? 'ctrl-' : ''}${k.alt ? 'alt-' : ''}${k.ch}` : k.name);

/** `key`: a letter, `enter`, `esc` or `tab`, or any key as the terminal reports it. */
export function hint(key: string | Key, words: string, action: string, at: Pick<HintAction, 'node' | 'iter' | 'pane'> = {}): KeyHint {
  const k = typeof key === 'string' ? plainKey(key) : key;
  return { label: labelOf(k), words, does: { action, key: k, ...at } };
}
/** A hint, or just words, that nothing can be clicked on. */
export const note = (label: string, words: string): KeyHint => ({ label, words, does: null });

/** One text for each different thing that a hint does. */
export const actionId = ({ action, key: k, node, iter, pane }: HintAction): string =>
  JSON.stringify([action, k.kind === 'char' ? [k.ch, k.ctrl, k.alt] : [k.name, k.shift], node ?? null, iter ?? null, pane ?? null]);

/** A hint on the screen. */
export interface HintSpot { x: number; w: number; does: HintAction | null }

const hintWidth = ({ label, words }: KeyHint) => textWidth(label) + (label && words ? 1 : 0) + textWidth(words);
/** Columns that all of `keys` take. */
export const keysWidth = (keys: readonly KeyHint[]): number => keys.reduce((n, k) => n + hintWidth(k) + 3, -3);

/**
 * What of `keys` has room in `w` columns. First the ones after the first `primary` give way, the last one of all (help) at
 * the end; then the keys of the primary ones, so that their words can still be clicked; and then the last of them.
 */
function fitKeys(keys: readonly KeyHint[], w: number, primary: number): readonly KeyHint[] {
  const shown = [...keys];
  while (shown.length > Math.max(1, primary) && keysWidth(shown) > w) shown.splice(shown.length > primary + 1 ? -2 : -1, 1);
  for (; ; shown.pop()) {
    const bare = shown.map((k, i) => (i < primary && k.words ? { ...k, label: '' } : k));
    // One key less may be enough, of the last one if it can be.
    const ways = [shown, ...shown.map((_, i) => shown.map((k, j) => (j === i ? bare[j]! : k))).reverse(), bare];
    const way = ways.find((ks) => keysWidth(ks) <= w);
    if (way || shown.length <= 1) return way ?? bare;
  }
}

/** Bold keys with quiet words on row `y` from `x` on, as many as fit whole (`fitKeys`). Returns the columns of each. */
export function drawKeys(scr: Screen, p: Palette, y: number, keys: readonly KeyHint[], x = 1, primary = 0): HintSpot[] {
  scr.fill(x, y, scr.cols - x, 1, ' ', {});
  const shown = fitKeys(keys, scr.cols - 1 - x, primary);
  const out: HintSpot[] = [];
  shown.forEach((k, i) => {
    if (i) x = scr.text(x, y, ' · ', { fg: p.hairline });
    out.push({ x, w: hintWidth(k), does: k.does });
    if (k.label) x = scr.text(x, y, k.label, { fg: p.fg, bold: true }) + (k.words ? 1 : 0);
    x = scr.text(x, y, k.words, { fg: p.dim });
  });
  return out;
}

/** A question or a message on row `y` with the keys that answer it, which always fit. */
export function drawPrompt(scr: Screen, p: Palette, y: number, text: string, fg: string, keys: readonly KeyHint[] = []): HintSpot[] {
  scr.fill(0, y, scr.cols, 1, ' ', {});
  const room = scr.cols - 2 - (keys.length ? keysWidth(keys) + 3 : 0);
  const x = scr.text(1, y, fit(text, Math.max(0, room)), { fg, bold: true });
  return keys.length ? drawKeys(scr, p, y, keys, x + 3) : [];
}
