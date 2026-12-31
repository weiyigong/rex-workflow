/**
 * Node shapes, defined once for the cells renderer, the Kitty SDF renderer, the router and hit testing.
 *
 * A step that works or decides (agent, script, gate, wait) is one rounded card, whatever its type: its glyph
 * says what it is. What only structures the graph (start, join, report, end) is a marker of one cell.
 * All coordinates here are local to the box: cells for the first half of the file, device pixels for the second.
 */
import { cutApart, drawn, fit, fitApart, isApart, textWidth } from './buffer.ts';

export type ShapeKind = 'card' | 'marker';

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Node type (its shape); without one, a card. */
  type?: string;
  /** The row lines enter it on, from its top. Without one, a card's title row. */
  mid?: number;
}

/** A shape's box: what everything below needs to know of a node. */
export type ShapeBox = Pick<Box, 'w' | 'h' | 'type' | 'mid'>;

const MARKERS: ReadonlySet<string> = new Set(['start', 'end', 'join', 'report']);
export const shapeOf = (type?: string): ShapeKind => (type && MARKERS.has(type) ? 'marker' : 'card');

/** What a node is, in one or two cells. */
export const ICON: Record<string, string> = { start: '○', end: '◎', agent: '◉', shell: '>_', gate: '◇', wait: '◷', join: '⊕', report: '≡' };
/** An end that stops the run short. */
export const STOPPED = '⊘';

/** Card rows, from the top: border, title (the row lines meet), state, border. */
export const CARD_H = 4;
export const TITLE_ROW = 1;
export const CARD_MIN_W = 11;
export const CARD_MAX_W = 24;

/** Free cells the router pays extra to use around a box (its borders stay readable). */
export const CLEARANCE = 1;

/** Exits on a node's right side besides the one on its title row. */
export interface SideExits {
  above: number;
  below: number;
}

/** From the name and the glyph alone, so that no status ever moves a card. */
export const cardWidth = (type: string, title: string, maxW = CARD_MAX_W): number =>
  Math.max(CARD_MIN_W, Math.min(maxW, textWidth(ICON[type] ?? '·') + 1 + textWidth(title) + 4));

/** A node's box. Only one with more exits than a card has rows gets higher, with a row of its own for each. */
export function boxSize(n: { id?: string; type: string; label: string }, exits: SideExits = { above: 0, below: 0 }, maxW = CARD_MAX_W): { w: number; h: number; mid: number } {
  if (shapeOf(n.type) === 'marker') return { w: 1, h: 1, mid: 0 };
  const mid = TITLE_ROW + exits.above;
  return { w: cardWidth(n.type, n.label, maxW), h: Math.max(CARD_H, mid + exits.below + 2), mid };
}

/** A step's name cut in the middle: `…_1` and `…_2` stay two names. */
export function fitName(s: string, w: number): string {
  if (textWidth(s) <= w) return s;
  const tail = /[_-][^_-]{1,5}$/.exec(s)?.[0] ?? [...s].slice(-3).join('');
  let out = '';
  for (const ch of s) {
    if (textWidth(out + ch) + 1 + textWidth(tail) > w) break;
    out += ch;
  }
  return out ? `${out}…${tail}` : fit(s, w);
}

/** What to call each step of a run: its label as it is drawn, or its id where that reads as the label or the id of another step. */
export function stepNames(nodes: readonly { id: string; label: string }[]): Map<string, string> {
  const labels = nodes.map((n) => drawn(n.label));
  return new Map(nodes.map(({ id }, i) => [id, labels[i] && !nodes.some((o, j) => j !== i && (labels[j] === labels[i] || o.id === labels[i])) ? labels[i]! : id]));
}

/**
 * The name of step `id` in `w` columns, among the `names` of a run (`stepNames`): the same, or cut elsewhere where that
 * could be read as another step. Where every cut could, it is called by its id.
 */
export function fitStep(names: ReadonlyMap<string, string>, id: string, w: number): string {
  const s = names.get(id) ?? id;
  const rest = [...names.values()].filter((o) => o !== s);
  const cut = fitName(s, w);
  if (isApart(cut, rest)) return cut;
  return cutApart(s, rest, w) ?? fitApart(id, [...rest, ...names.keys()], w);
}

/** A card's first line: what the step is, and its name. */
export const faceOf = (type: string, title: string, w = Infinity): string => {
  const icon = ICON[type] ?? '·';
  return `${icon} ${fitName(title, w - textWidth(icon) - 1)}`;
};

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

const isMarker = (b: ShapeBox) => shapeOf(b.type) === 'marker';

/** The row lines enter a box on, and leave it on when it has one port. */
export const midRow = (b: ShapeBox): number => (isMarker(b) ? 0 : (b.mid ?? TITLE_ROW));

/** The rows a port can leave on. */
export const portRows = (b: ShapeBox): number[] => (isMarker(b) ? [0] : Array.from({ length: Math.max(0, b.h - 2) }, (_, i) => i + 1));

/** The part of a row that a selected card fills: what its border encloses, never the border. */
export const fillSpan = (b: ShapeBox, row: number): [number, number] | null => (!isMarker(b) && row > 0 && row < b.h - 1 ? [1, b.w - 2] : null);

export const hits = (b: ShapeBox, x: number, y: number): boolean => x >= 0 && y >= 0 && x < b.w && y < b.h;

/** Columns [first, last] where loop lines attach to the bottom. */
export const bottomSpan = (b: ShapeBox): [number, number] => (isMarker(b) ? [0, 0] : [1, b.w - 2]);

export interface TextSpot {
  x: number;
  y: number;
  w: number;
}

/** Where a card's two lines go. A marker is its glyph alone. */
export function textSpots(b: ShapeBox): { title: TextSpot; state?: TextSpot } {
  return isMarker(b) ? { title: { x: 0, y: 0, w: 1 } } : { title: { x: 2, y: 1, w: b.w - 4 }, state: { x: 2, y: 2, w: b.w - 4 } };
}

export interface Glyph {
  x: number;
  y: number;
  ch: string;
}

/** A card's border in cell glyphs; a marker has none. */
export function outlineGlyphs(b: ShapeBox): Glyph[] {
  if (isMarker(b)) return [];
  const { w, h } = b;
  const out: Glyph[] = [{ x: 0, y: 0, ch: '╭' }, { x: w - 1, y: 0, ch: '╮' }, { x: 0, y: h - 1, ch: '╰' }, { x: w - 1, y: h - 1, ch: '╯' }];
  for (let x = 1; x < w - 1; x++) for (const y of [0, h - 1]) out.push({ x, y, ch: '─' });
  for (let y = 1; y < h - 1; y++) for (const x of [0, w - 1]) out.push({ x, y, ch: '│' });
  return out;
}

// ---------------------------------------------------------------------------
// Device pixels
// ---------------------------------------------------------------------------

export interface Pt {
  x: number;
  y: number;
}

/** A card's outline (the centre line of its stroke) in device pixels from the box's top-left corner. */
export interface Outline {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
}

/** The outline for a cell of `cell` device pixels: through the middle of the border cells. */
export function outlinePx(b: ShapeBox, cell: { w: number; h: number }): Outline {
  const w = (b.w - 1) * cell.w;
  const h = (b.h - 1) * cell.h;
  return { x: cell.w / 2, y: cell.h / 2, w, h, r: Math.min(cell.h / 2, h / 2) };
}

export function sdRoundRect(px: number, py: number, cx: number, cy: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  return Math.min(Math.max(qx, qy), 0) + Math.sqrt(ox * ox + oy * oy) - r;
}

/** Signed distance to an outline: negative inside, in device pixels. */
export const sdOutline = (o: Outline, x: number, y: number): number => sdRoundRect(x, y, o.x + o.w / 2, o.y + o.h / 2, o.w / 2, o.h / 2, o.r);

/** Where a line meets the outline, in device pixels from the box's top-left corner: an x at a side, a y at the top or bottom. A marker is met at its cell's own side. */
export function anchorPx(b: ShapeBox, cell: { w: number; h: number }, side: 'left' | 'right' | 'top' | 'bottom'): number {
  const [len, half] = side === 'left' || side === 'right' ? [b.w * cell.w, cell.w / 2] : [b.h * cell.h, cell.h / 2];
  const inset = isMarker(b) ? 0 : half;
  return side === 'left' || side === 'top' ? inset : len - inset;
}
