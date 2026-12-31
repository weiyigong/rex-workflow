/**
 * Double-buffered, diffed cell screen. Flushes only changed cells inside synchronized output
 * (CSI ? 2026). Never emits CSI 2J (M0-4: it deletes all Kitty images); a full repaint rewrites
 * every cell instead.
 */
export interface Style {
  fg?: string | null; // SGR color fragment, e.g. "38;2;r;g;b" or "33"
  bg?: string | null;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

interface Cell {
  ch: string;
  sgr: string;
}

const BLANK: Cell = { ch: ' ', sgr: '' };

export function sgrOf(s: Style): string {
  const parts: string[] = [];
  if (s.bold) parts.push('1');
  if (s.dim) parts.push('2');
  if (s.underline) parts.push('4');
  if (s.inverse) parts.push('7');
  if (s.fg) parts.push(s.fg);
  if (s.bg) parts.push(s.bg);
  return parts.join(';');
}

// Compact width tables (sorted inclusive [lo, hi] pairs), after Unicode 15 EastAsianWidth W/F plus
// Emoji_Presentation, and the common zero-width marks. Not a full wcwidth: rare scripts' combining
// marks count as width 1, and Screen.flush re-positions the cursor after any glyph it does not trust.
const WIDE = [
  0x1100, 0x115f, 0x231a, 0x231b, 0x2329, 0x232a, 0x23e9, 0x23ec, 0x23f0, 0x23f0, 0x23f3, 0x23f3, 0x25fd, 0x25fe,
  0x2614, 0x2615, 0x2648, 0x2653, 0x267f, 0x267f, 0x2693, 0x2693, 0x26a1, 0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be,
  0x26c4, 0x26c5, 0x26ce, 0x26ce, 0x26d4, 0x26d4, 0x26ea, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26f5, 0x26fa, 0x26fa,
  0x26fd, 0x26fd, 0x2705, 0x2705, 0x270a, 0x270b, 0x2728, 0x2728, 0x274c, 0x274c, 0x274e, 0x274e, 0x2753, 0x2755,
  0x2757, 0x2757, 0x2795, 0x2797, 0x27b0, 0x27b0, 0x27bf, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b50, 0x2b55, 0x2b55,
  0x2e80, 0x303e, 0x3041, 0x33ff, 0x3400, 0x4dbf, 0x4e00, 0x9fff, 0xa000, 0xa4cf, 0xa960, 0xa97f, 0xac00, 0xd7a3,
  0xf900, 0xfaff, 0xfe10, 0xfe19, 0xfe30, 0xfe6f, 0xff00, 0xff60, 0xffe0, 0xffe6, 0x16fe0, 0x16fe4, 0x17000, 0x18cff,
  0x1b000, 0x1b2ff, 0x1f004, 0x1f004, 0x1f0cf, 0x1f0cf, 0x1f18e, 0x1f18e, 0x1f191, 0x1f19a, 0x1f1e6, 0x1f1ff,
  0x1f200, 0x1f202, 0x1f210, 0x1f23b, 0x1f240, 0x1f248, 0x1f250, 0x1f251, 0x1f260, 0x1f265, 0x1f300, 0x1f320,
  0x1f32d, 0x1f335, 0x1f337, 0x1f37c, 0x1f37e, 0x1f393, 0x1f3a0, 0x1f3ca, 0x1f3cf, 0x1f3d3, 0x1f3e0, 0x1f3f0,
  0x1f3f4, 0x1f3f4, 0x1f3f8, 0x1f43e, 0x1f440, 0x1f440, 0x1f442, 0x1f4fc, 0x1f4ff, 0x1f53d, 0x1f54b, 0x1f54e,
  0x1f550, 0x1f567, 0x1f57a, 0x1f57a, 0x1f595, 0x1f596, 0x1f5a4, 0x1f5a4, 0x1f5fb, 0x1f64f, 0x1f680, 0x1f6c5,
  0x1f6cc, 0x1f6cc, 0x1f6d0, 0x1f6d2, 0x1f6d5, 0x1f6d7, 0x1f6dc, 0x1f6df, 0x1f6eb, 0x1f6ec, 0x1f6f4, 0x1f6fc,
  0x1f7e0, 0x1f7eb, 0x1f7f0, 0x1f7f0, 0x1f90c, 0x1f93a, 0x1f93c, 0x1f945, 0x1f947, 0x1f9ff, 0x1fa70, 0x1faff,
  0x20000, 0x2fffd, 0x30000, 0x3fffd,
];
const ZERO = [
  0x0300, 0x036f, 0x0483, 0x0489, 0x0591, 0x05bd, 0x05bf, 0x05bf, 0x05c1, 0x05c2, 0x05c4, 0x05c5, 0x05c7, 0x05c7,
  0x0610, 0x061a, 0x064b, 0x065f, 0x0670, 0x0670, 0x06d6, 0x06dc, 0x06df, 0x06e4, 0x06e7, 0x06e8, 0x06ea, 0x06ed,
  0x0e31, 0x0e31, 0x0e34, 0x0e3a, 0x0e47, 0x0e4e, 0x1160, 0x11ff, 0x1ab0, 0x1aff, 0x1dc0, 0x1dff, 0x200b, 0x200f,
  0x202a, 0x202e, 0x2060, 0x2064, 0x20d0, 0x20ff, 0xfe00, 0xfe0f, 0xfe20, 0xfe2f, 0xfeff, 0xfeff, 0xe0000, 0xe0fff,
];

function inTable(t: number[], cp: number): boolean {
  let lo = 0;
  let hi = t.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < t[mid * 2]!) hi = mid - 1;
    else if (cp > t[mid * 2 + 1]!) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Display width (0, 1 or 2) of the first code point of `ch`. Control characters are 0. */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x20 && cp < 0x300) return cp >= 0x7f && cp < 0xa0 ? 0 : 1;
  if (cp < 0x20) return 0;
  if (inTable(ZERO, cp)) return 0;
  return inTable(WIDE, cp) ? 2 : 1;
}

/** Width of one grapheme cluster: its base's width; VS16 makes a narrow base an emoji (2), VS15 text (1). */
export function clusterWidth(g: string): number {
  const w = charWidth(g);
  if (g.length === 1 || w === 0) return w;
  if (g.includes('\ufe0e')) return 1;
  if (g.includes('\ufe0f')) return 2;
  return w;
}

const SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ASCII = /^[\x20-\x7e]*$/;

/** Split into grapheme clusters (what one terminal cell, or two for wide ones, shows). */
export function graphemes(s: string): string[] {
  if (ASCII.test(s)) return s.split('');
  return Array.from(SEG.segment(s), (x) => x.segment);
}

const ESCAPES = /(?:\x1b[\]P^_X]|[\x9d\x90\x9e\x9f\x98])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g;

/** Text from a program without its colours and other escape sequences: what is left has the width it will be drawn with. */
export function plainText(s: string): string {
  return /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(s) ? s.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '') : s;
}

/** Replace C0/C1 control characters (incl. ESC, CR, LF, DEL) so they never reach the terminal raw. */
export function printable(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
}

/** What a screen shows of a name (`Screen.text`), without the spaces around it: names for which this is the same look the same. */
export function drawn(s: string): string {
  const shown = ASCII.test(s) ? s : graphemes(printable(s)).filter((g) => clusterWidth(g) > 0).join('').normalize('NFC').replace(/\s/g, ' ');
  return shown.trim();
}

export function textWidth(s: string): number {
  if (ASCII.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(s)) w += clusterWidth(g);
  return w;
}

/** Truncate to a display width, with an ellipsis when cut. */
export function fit(s: string, width: number): string {
  if (width <= 0) return '';
  if (textWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const g of graphemes(s)) {
    const cw = clusterWidth(g);
    if (w + cw > width - 1) break;
    out += g;
    w += cw;
  }
  return out + '…';
}

/** Keep the end of `s` within a display width, with a leading ellipsis when cut (text being typed). */
export function fitTail(s: string, width: number): string {
  if (width <= 0) return '';
  if (textWidth(s) <= width) return s;
  const gs = graphemes(s);
  let out = '';
  let w = 0;
  for (let i = gs.length - 1; i >= 0; i--) {
    const cw = clusterWidth(gs[i]!);
    if (w + cw > width - 1) break;
    out = gs[i]! + out;
    w += cw;
  }
  return '…' + out;
}

/** Whether `cut`, with an ellipsis wherever something was left out, can be read as `name`. */
function readsAs(cut: string, name: string): boolean {
  const parts = cut.split('…');
  if (parts.length === 1) return cut === name;
  const [head, tail] = [parts[0]!, parts.at(-1)!];
  if (name.length < head.length + tail.length || !name.startsWith(head) || !name.endsWith(tail)) return false;
  let at = head.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return at <= name.length - tail.length;
}

/** Whether `cut` stands for none of `others`, in whatever width they are written. */
export const isApart = (cut: string, others: Iterable<string>): boolean => [...others].every((o) => !readsAs(cut, o));

/** The few characters of `s` that together tell it from all of `rest`, with as much around them as has room. Null: they have none. */
function fragments(s: string, rest: readonly string[], width: number): string | null {
  const gs = graphemes(s);
  const kept = new Set<number>();
  const show = (at: ReadonlySet<number>) => gs.map((g, i) => (at.has(i) ? g : at.has(i - 1) || i === 0 ? '…' : '')).join('');
  for (let left = rest; left.length; ) {
    let best: { at: Set<number>; left: string[] } | null = null;
    for (let i = 0; i + 3 <= gs.length; i++) {
      const at = new Set([...kept, i, i + 1, i + 2]);
      const still = left.filter((o) => readsAs(show(at), o));
      if (still.length < (best?.left ?? left).length) best = { at, left: still };
    }
    if (!best || textWidth(show(best.at)) > width) return null;
    best.at.forEach((i) => kept.add(i));
    left = best.left;
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const i of gs.keys()) {
      if (kept.has(i) || !(kept.has(i - 1) || kept.has(i + 1)) || textWidth(show(new Set([...kept, i]))) > width) continue;
      kept.add(i);
      grew = true;
    }
  }
  return show(kept);
}

/** `s` within a display width, cut in the middle, or wherever else it cannot be read as one of `others`. Null: every cut can. */
export function cutApart(s: string, others: Iterable<string>, width: number): string | null {
  if (width <= 0) return null;
  if (textWidth(s) <= width) return s;
  const rest = [...new Set(others)].filter((o) => o !== s);
  const gs = graphemes(s);
  const middle = (head: number) => {
    const start = head ? fit(s, head + 1).slice(0, -1) : '';
    return start + fitTail(s, width - textWidth(start));
  };
  const usual = middle(Math.floor(width / 3));
  if (isApart(usual, rest)) return usual;
  const key = [width, s, ...rest].join('\0');
  const known = CUTS.get(key);
  if (known !== undefined) return known;
  const cut = apart(s, gs, rest, width, middle);
  if (CUTS.size >= MAX_CUTS) CUTS.clear();
  CUTS.set(key, cut);
  return cut;
}

/**
 * The same, and where every cut can be read as another one (`build_0001` and `build_00001`), its beginning and a mark made
 * from the whole of it: two names in a list never look like one.
 */
export function fitApart(s: string, others: Iterable<string>, width: number): string {
  const cut = cutApart(s, others, width);
  if (cut !== null) return cut;
  if (width < 1) return '';
  const rest = [...others].filter((o) => o !== s);
  let n = 3;
  while (n < 8 && rest.some((o) => markOf(o, n) === markOf(s, n))) n++;
  return `${fit(s, width - n - 1)}~${markOf(s, n)}`.slice(-width);
}

/** `n` letters and digits that stand for `s`. */
function markOf(s: string, n: number): string {
  let h = 0xcbf29ce484222325n; // FNV-1a
  for (const c of s) h = BigInt.asUintN(64, (h ^ BigInt(c.codePointAt(0)!)) * 0x100000001b3n);
  return h.toString(36).padStart(n, '0').slice(-n);
}

/** Cuts that took a search: a list is drawn again with each move of the pointer. */
const CUTS = new Map<string, string | null>();
const MAX_CUTS = 2000;

function apart(s: string, gs: string[], rest: readonly string[], width: number, middle: (head: number) => string): string | null {
  for (let i = 0; i < width; i++) if (isApart(middle(i), rest)) return middle(i);
  for (let i = 1; i < gs.length; i++) {
    const cut = fit(`…${gs.slice(i).join('')}`, width);
    if (isApart(cut, rest)) return cut;
  }
  return fragments(s, rest, width);
}

/** Less than this of a name says little, where there is a choice. */
const MIN_FIELD = 8;

/**
 * The names in one row of a list in `room` columns together. Each first gets what tells it from the others in its column
 * (`rows`: all rows, this one too), and then what is left goes to them in `order`. So no two rows that differ look the same.
 * Where that is too much, the longest give way first. An empty name takes no part, and none is emptied that could have a cell.
 */
export function fitFields(row: readonly string[], rows: readonly (readonly string[])[], room: number, order: readonly number[] = [...row.keys()]): string[] {
  const full = row.map(textWidth);
  const sum = (widths: readonly number[]) => widths.reduce((a, b) => a + b, 0);
  if (sum(full) <= room) return [...row];
  const peers = row.map((s, j) => [...new Set(rows.map((r) => r[j]!))].filter((o) => o !== s));
  const least = (from: number) => row.map((s, j) => {
    let w = Math.min(full[j]!, from);
    while (w < full[j]! && cutApart(s, peers[j]!, w) === null) w++;
    return w;
  });
  let widths = least(MIN_FIELD);
  if (sum(widths) > room) widths = least(1);
  while (sum(widths) > Math.max(0, room)) widths[widths.indexOf(Math.max(...widths))]!--;
  for (const j of order) widths[j] = Math.min(full[j]!, widths[j]! + Math.max(0, room - sum(widths)));
  return row.map((s, j) => fitApart(s, peers[j]!, widths[j]!));
}

/** Word-wrap to a display width; '\n' starts a new line, over-long words are broken. */
export function wrap(s: string, width: number): string[] {
  if (width <= 0) return [];
  const out: string[] = [];
  for (const para of s.split('\n')) {
    let line: string[] = [];
    let lw = 0;
    for (const g of graphemes(para)) {
      const w = clusterWidth(g);
      if (lw + w > width && line.length) {
        const sp = line.lastIndexOf(' ');
        if (g === ' ') {
          out.push(line.join(''));
          line = [];
          lw = 0;
          continue;
        }
        if (sp > 0) {
          out.push(line.slice(0, sp).join('').trimEnd());
          line = line.slice(sp + 1);
        } else {
          out.push(line.join(''));
          line = [];
        }
        lw = textWidth(line.join(''));
        if (lw + w > width) {
          out.push(line.join(''));
          line = [];
          lw = 0;
        }
      }
      line.push(g);
      lw += w;
    }
    out.push(line.join(''));
  }
  return out;
}

/** Glyphs every terminal draws one cell wide; after anything else flush() re-positions the cursor. */
function trustedNarrow(ch: string): boolean {
  if (ch.length !== 1) return false;
  const c = ch.charCodeAt(0);
  return c < 0x1100 || (c >= 0x2000 && c < 0x2600);
}

export class Screen {
  cols: number;
  rows: number;
  private front: Cell[];
  private back: Cell[];
  /** By cell index: what shows instead of the drawn glyph, its style, or both. */
  private over = new Map<number, Partial<Cell>>();
  private forceFull = true;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.front = new Array(cols * rows).fill(null).map(() => ({ ...BLANK, ch: '\0' }));
    this.back = new Array(cols * rows).fill(null).map(() => ({ ...BLANK }));
  }

  resize(cols: number, rows: number): void {
    // Both first: when one cannot be allocated, the old size and buffers still belong together.
    const front = new Array(cols * rows).fill(null).map(() => ({ ...BLANK, ch: '\0' }));
    const back = new Array(cols * rows).fill(null).map(() => ({ ...BLANK }));
    this.cols = cols;
    this.rows = rows;
    this.front = front;
    this.back = back;
    this.over.clear();
    this.forceFull = true;
  }

  clear(): void {
    for (let i = 0; i < this.back.length; i++) this.back[i] = BLANK;
  }

  /**
   * Show another glyph and/or style over a drawn cell until clearOverlay(); null and no style keep the drawn
   * ones. Ignored where it would split a wide glyph, and for a glyph that is not one cell wide.
   */
  overlay(x: number, y: number, ch: string | null, style?: Style): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = y * this.cols + x;
    if (this.back[i]!.ch === '' || (x + 1 < this.cols && this.back[i + 1]!.ch === '')) return;
    if (ch !== null && (graphemes(ch).length !== 1 || textWidth(ch) !== 1)) return;
    this.over.set(i, { ...(ch === null ? {} : { ch }), ...(style ? { sgr: sgrOf(style) } : {}) });
  }

  clearOverlay(): void {
    this.over.clear();
  }

  private shown(i: number): Cell {
    const o = this.over.get(i);
    return o ? { ...this.back[i]!, ...o } : this.back[i]!;
  }

  get(x: number, y: number): string {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return '';
    return this.shown(y * this.cols + x).ch;
  }

  /** One glyph (the first grapheme of `ch`); a wide glyph that does not fit at the right edge becomes a space. */
  put(x: number, y: number, ch: string, style: Style = {}): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const c = ch.length === 1 ? ch.charCodeAt(0) : 0;
    if ((c >= 0x20 && c < 0x7f) || (c >= 0x2500 && c < 0x25fd)) return this.set(x, y, ch, sgrOf(style), 1); // ASCII, box drawing
    let g = graphemes(printable(ch))[0] ?? ' ';
    let w = clusterWidth(g);
    if (w === 0 || (w === 2 && x + 1 >= this.cols)) {
      g = ' ';
      w = 1;
    }
    this.set(x, y, g, sgrOf(style), w);
  }

  /** Write a string; wide glyphs occupy two cells (the second holds ''). Returns the end column. */
  text(x: number, y: number, s: string, style: Style = {}, maxWidth = Infinity): number {
    const sgr = sgrOf(style);
    let cx = x;
    const limit = Math.min(this.cols, x + maxWidth);
    for (const g of graphemes(printable(s))) {
      const w = clusterWidth(g);
      if (w === 0) continue; // a stray combining mark / joiner with no base: nothing to draw
      if (cx + w > limit) break;
      if (y >= 0 && y < this.rows && cx >= 0) this.set(cx, y, g, sgr, w);
      cx += w;
    }
    return cx;
  }

  /** Store a glyph, keeping wide pairs consistent: never leave half of an overwritten wide glyph behind. */
  private set(x: number, y: number, ch: string, sgr: string, w: number): void {
    const i = y * this.cols + x;
    this.detach(x, y);
    if (w === 2) this.detach(x + 1, y);
    this.back[i] = { ch, sgr };
    if (w === 2) this.back[i + 1] = { ch: '', sgr };
  }

  private detach(x: number, y: number): void {
    if (x >= this.cols) return;
    const i = y * this.cols + x;
    if (this.back[i]!.ch === '' && x > 0) this.back[i - 1] = { ch: ' ', sgr: this.back[i - 1]!.sgr };
    else if (x + 1 < this.cols && this.back[i + 1]!.ch === '') this.back[i + 1] = { ch: ' ', sgr: this.back[i + 1]!.sgr };
  }

  fill(x: number, y: number, w: number, h: number, ch = ' ', style: Style = {}): void {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.put(i, j, ch, style);
  }

  /** Diff what is drawn, overlay included, against front; returns the escape string (empty if nothing changed). */
  flush(): string {
    let out = '';
    let curSgr: string | null = null;
    let cx = -1;
    let cy = -1;
    for (let y = 0; y < this.rows; y++) {
      for (let x = 0; x < this.cols; x++) {
        const i = y * this.cols + x;
        const b = this.shown(i);
        const f = this.front[i]!;
        if (!this.forceFull && b.ch === f.ch && b.sgr === f.sgr) continue;
        if (b.ch === '') {
          this.front[i] = b;
          continue; // second half of a wide char
        }
        if (cy !== y || cx !== x) out += `\x1b[${y + 1};${x + 1}H`;
        if (curSgr !== b.sgr) {
          out += `\x1b[0${b.sgr ? ';' + b.sgr : ''}m`;
          curSgr = b.sgr;
        }
        out += b.ch;
        // Terminals disagree on emoji / cluster widths: re-position before the next cell unless the
        // glyph is one every terminal draws one cell wide, so a misjudged width never shifts a row.
        cx = trustedNarrow(b.ch) ? x + 1 : -1;
        cy = y;
        this.front[i] = b;
      }
    }
    this.forceFull = false;
    if (!out) return '';
    return `\x1b[?2026h${out}\x1b[0m\x1b[?2026l`;
  }

  /** Plain-text dump (tests / debugging). */
  dump(): string {
    const lines: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      let l = '';
      for (let x = 0; x < this.cols; x++) l += this.shown(y * this.cols + x).ch;
      lines.push(l.replace(/\s+$/, ''));
    }
    return lines.join('\n');
  }
}
