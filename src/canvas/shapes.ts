/**
 * Node shapes, defined once for the cells renderer, the Kitty SDF renderer, the router and hit testing.
 *
 * A node owns a rectangle of cells (its box, which lines never enter) and draws a figure in it: start and
 * end are circles over their label, a gate is a diamond left of its label, every other type fills its box: a
 * wait is a pill, its sides round as the others' are not.
 * All coordinates here are local to the box: cells for the first half of the file, device pixels for the
 * second, both read off the same figure.
 */
import { textWidth } from './buffer.ts';

export type ShapeKind = 'circle' | 'double-circle' | 'card' | 'chamfer' | 'diamond' | 'hexagon' | 'document' | 'pill';

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Node type (its shape); without one, a card. */
  type?: string;
}

/** A shape's box: what everything below needs to know of a node. */
export type ShapeBox = Pick<Box, 'w' | 'h' | 'type'>;

export function shapeOf(type?: string): ShapeKind {
  switch (type) {
    case 'start':
      return 'circle';
    case 'end':
      return 'double-circle';
    case 'shell':
      return 'chamfer';
    case 'gate':
      return 'diamond';
    case 'join':
      return 'hexagon';
    case 'report':
      return 'document';
    case 'wait':
      return 'pill';
    default:
      return 'card';
  }
}

const CIRCLE = { w: 5, h: 3 };
const DIAMOND_W = 4;
/** Text beside a diamond starts here: its first and last row are only two cells wide. */
const DIAMOND_TEXT = DIAMOND_W + 1;

/** Free cells the router pays extra to use around a box (its borders stay readable). */
export const CLEARANCE = 1;

/** Exits on a node's right side besides the one on its middle row. */
export interface SideExits {
  above: number;
  below: number;
}

/**
 * A node's box, high enough for a row of its own for each exit. `min`: the narrowest a box with a badge may be.
 */
export function boxSize(n: { id?: string; type: string; label: string }, exits: SideExits = { above: 0, below: 0 }, maxW = 22, min = 14): { w: number; h: number } {
  const len = textWidth(n.label);
  const w = (min: number, extra: number) => Math.max(min, Math.min(maxW, len + extra));
  let h = 4;
  while (Math.floor(h / 2) - 1 < exits.above || h - 2 - Math.floor(h / 2) < exits.below) h++;
  switch (shapeOf(n.type)) {
    case 'circle':
      return { w: w(CIRCLE.w, 0), h: CIRCLE.h + 1 };
    case 'double-circle':
      return { w: w(CIRCLE.w, 2), h: CIRCLE.h + 1 }; // room for its state icon
    case 'hexagon':
      return { w: w(9, 6), h: 3 };
    case 'diamond':
      return { w: w(DIAMOND_TEXT + min - 3, DIAMOND_TEXT), h };
    case 'chamfer':
    case 'document':
    case 'pill':
      return { w: w(min, 6), h };
    case 'card':
      return { w: w(min, 5), h };
  }
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

const isCircle = (k: ShapeKind) => k === 'circle' || k === 'double-circle';

/** First column of a circle: start's touches the box's right side (its exit), end's the left (its entry). */
const circleX = (b: ShapeBox) => (shapeOf(b.type) === 'circle' ? b.w - CIRCLE.w : 0);

/** The row lines enter a box on, and leave it on when it has one port. */
export function midRow(b: ShapeBox): number {
  return isCircle(shapeOf(b.type)) ? 1 : Math.floor(b.h / 2);
}

/** The rows a port can leave on. */
export function portRows(b: ShapeBox): number[] {
  const k = shapeOf(b.type);
  return isCircle(k) || k === 'hexagon' ? [1] : Array.from({ length: Math.max(0, b.h - 2) }, (_, i) => i + 1);
}

/** Columns [first, last] of the figure on a row; null where only text (or nothing) is. */
export function figureSpan(b: ShapeBox, row: number): [number, number] | null {
  if (row < 0 || row >= b.h) return null;
  switch (shapeOf(b.type)) {
    case 'circle':
    case 'double-circle':
      return row < CIRCLE.h ? [circleX(b), circleX(b) + CIRCLE.w - 1] : null;
    case 'diamond':
      return row === 0 || row === b.h - 1 ? [1, DIAMOND_W - 2] : [0, DIAMOND_W - 1];
    case 'hexagon':
      return row === 1 ? [0, b.w - 1] : [1, b.w - 2];
    case 'pill':
      return row > 0 && row < b.h - 1 ? [0, b.w - 1] : [1, b.w - 2];
    default:
      return [0, b.w - 1];
  }
}

/** The part of `figureSpan` that a selected node fills: all of it, but only the inside of a pill, whose round sides a full cell would stick out of. */
export function fillSpan(b: ShapeBox, row: number): [number, number] | null {
  if (shapeOf(b.type) !== 'pill') return figureSpan(b, row);
  return row > 0 && row < b.h - 1 ? [1, b.w - 2] : null;
}

/** Is this cell the node's to click: its figure or its text, not the empty corners of its box? */
export function hits(b: ShapeBox, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= b.w || y >= b.h) return false;
  const span = figureSpan(b, y);
  if (!span) return true;
  return x >= span[0] && (x <= span[1] || shapeOf(b.type) === 'diamond');
}

/** Cells between the figure and the box's right side on a port row: its line runs on through them. */
export function exitLead(b: ShapeBox, row: number): [number, number] | null {
  const span = figureSpan(b, row);
  return span && span[1] + 1 < b.w && portRows(b).includes(row) ? [span[1] + 1, b.w - 1] : null;
}

/** Columns [first, last] where `n` loop lines attach to the bottom. */
export function bottomSpan(b: ShapeBox, n = 1): [number, number] {
  switch (shapeOf(b.type)) {
    case 'circle':
    case 'double-circle':
      return [circleX(b) + 1, circleX(b) + CIRCLE.w - 2];
    case 'diamond':
      return n > 2 ? [0, DIAMOND_W - 1] : [1, DIAMOND_W - 2];
    case 'hexagon':
    case 'pill':
      return [2, b.w - 3];
    default:
      return [1, b.w - 2];
  }
}

export interface TextSpot {
  x: number;
  y: number;
  w: number;
}

/** Where a node's text fits without touching its outline. No `icon`: the icon leads the title. */
export function textSpots(b: ShapeBox): { title: TextSpot; badge?: TextSpot; icon?: TextSpot } {
  switch (shapeOf(b.type)) {
    case 'circle':
    case 'double-circle':
      return { icon: { x: circleX(b) + 2, y: 1, w: 1 }, title: { x: 0, y: CIRCLE.h, w: b.w } };
    case 'diamond':
      return { title: { x: DIAMOND_TEXT, y: 0, w: b.w - DIAMOND_TEXT }, badge: { x: DIAMOND_TEXT, y: b.h - 1, w: b.w - DIAMOND_TEXT } };
    case 'hexagon':
      return { title: { x: 2, y: 1, w: b.w - 4 } };
    default: {
      // Text starts two cells in and may use the last cell before the right border (or the fold).
      const title = { x: 2, y: 1, w: b.w - 3 - (shapeOf(b.type) === 'document' ? 1 : 0) };
      return b.h >= 4 ? { title, badge: { x: 2, y: 2, w: b.w - 3 } } : { title };
    }
  }
}

export interface Glyph {
  x: number;
  y: number;
  ch: string;
}

/** The figure's outline in cell glyphs. */
export function outlineGlyphs(b: ShapeBox): Glyph[] {
  const out: Glyph[] = [];
  const row = (y: number, x: number, s: string) => [...s].forEach((ch, i) => ch !== ' ' && out.push({ x: x + i, y, ch }));
  const { w, h } = b;
  const box = (x: number, bw: number, bh: number, [tl, tr, bl, br, hz, v]: string[]) => {
    row(0, x, tl! + hz!.repeat(bw - 2) + tr!);
    for (let y = 1; y < bh - 1; y++) row(y, x, v! + ' '.repeat(bw - 2) + v!);
    row(bh - 1, x, bl! + hz!.repeat(bw - 2) + br!);
  };
  switch (shapeOf(b.type)) {
    case 'circle':
      box(circleX(b), CIRCLE.w, CIRCLE.h, ['╭', '╮', '╰', '╯', '─', '│']);
      break;
    case 'double-circle':
      box(circleX(b), CIRCLE.w, CIRCLE.h, ['╭', '╮', '╰', '╯', '═', '║']);
      break;
    case 'diamond':
      row(0, 1, '╱╲');
      for (let y = 1; y < h - 1; y++) row(y, 0, y === 1 ? '╱  ╲' : y === h - 2 ? '╲  ╱' : '│  │');
      row(h - 1, 1, '╲╱');
      break;
    case 'hexagon':
      row(0, 1, `╭${'─'.repeat(w - 4)}╮`);
      row(1, 0, `<${' '.repeat(w - 2)}>`);
      row(2, 1, `╰${'─'.repeat(w - 4)}╯`);
      break;
    case 'pill':
      row(0, 1, `╭${'─'.repeat(w - 4)}╮`);
      for (let y = 1; y < h - 1; y++) row(y, 0, `(${' '.repeat(w - 2)})`);
      row(h - 1, 1, `╰${'─'.repeat(w - 4)}╯`);
      break;
    case 'chamfer':
      box(0, w, h, ['╱', '╲', '╲', '╱', '─', '│']);
      break;
    case 'document':
      box(0, w, h, ['┌', '╲', '└', '┘', '─', '│']);
      for (const g of out) {
        if (g.y === 0 && g.x === w - 2) g.ch = '┬';
        if (g.y === 1 && g.x === w - 1) g.ch = '┤';
      }
      out.push({ x: w - 2, y: 1, ch: '└' });
      break;
    case 'card':
      box(0, w, h, ['╭', '╮', '╰', '╯', '─', '│']);
      break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Device pixels
// ---------------------------------------------------------------------------

export interface Pt {
  x: number;
  y: number;
}

/** A figure's outline (the centre line of its stroke) in device pixels from the box's top-left corner. */
export type Outline =
  | { kind: 'round'; x: number; y: number; w: number; h: number; r: number }
  /** `inner`: radius of a double circle's inner ring. */
  | { kind: 'circle'; cx: number; cy: number; r: number; inner: number | null }
  /** `fold`: the crease of a document's folded corner. */
  | { kind: 'poly'; pts: Pt[]; fold: Pt[] | null };

/**
 * The outline for a cell of `cell` device pixels at line scale `s`. Outlines with text on or against
 * them run through the middle of the border cells; circles are round whatever the cell's aspect.
 */
export function outlinePx(b: ShapeBox, cell: { w: number; h: number }, s: number): Outline {
  const { w: cw, h: ch } = cell;
  const x0 = cw / 2;
  const y0 = ch / 2;
  const x1 = b.w * cw - x0;
  const y1 = b.h * ch - y0;
  switch (shapeOf(b.type)) {
    case 'circle':
    case 'double-circle': {
      const r = Math.min(CIRCLE.w * cw, CIRCLE.h * ch) / 2 - s;
      return { kind: 'circle', cx: (circleX(b) + CIRCLE.w / 2) * cw, cy: (CIRCLE.h * ch) / 2, r, inner: shapeOf(b.type) === 'double-circle' ? r - 3 * s : null };
    }
    case 'diamond': {
      const hw = (DIAMOND_W * cw) / 2 - s;
      // As compact as its port rows allow: each must still meet a side, not pass above or below it.
      const hh = Math.min((b.h * ch) / 2 - s, Math.max(1.5 * hw, ((b.h - 3) / 2) * ch * 1.6));
      const cx = (DIAMOND_W * cw) / 2;
      const cy = (b.h * ch) / 2;
      return { kind: 'poly', pts: [{ x: cx, y: cy - hh }, { x: cx + hw, y: cy }, { x: cx, y: cy + hh }, { x: cx - hw, y: cy }], fold: null };
    }
    case 'hexagon': {
      const cy = (y0 + y1) / 2;
      const c = Math.min(cw, 0.6 * (cy - y0));
      return { kind: 'poly', pts: [{ x: x0 + c, y: y0 }, { x: x1 - c, y: y0 }, { x: x1, y: cy }, { x: x1 - c, y: y1 }, { x: x0 + c, y: y1 }, { x: x0, y: cy }], fold: null };
    }
    case 'chamfer': {
      const c = Math.min(cw, ch / 2);
      return {
        kind: 'poly',
        pts: [{ x: x0 + c, y: y0 }, { x: x1 - c, y: y0 }, { x: x1, y: y0 + c }, { x: x1, y: y1 - c }, { x: x1 - c, y: y1 }, { x: x0 + c, y: y1 }, { x: x0, y: y1 - c }, { x: x0, y: y0 + c }],
        fold: null,
      };
    }
    case 'document': {
      const c = Math.min(1.25 * cw, 0.7 * ch);
      return { kind: 'poly', pts: [{ x: x0, y: y0 }, { x: x1 - c, y: y0 }, { x: x1, y: y0 + c }, { x: x1, y: y1 }, { x: x0, y: y1 }], fold: [{ x: x1 - c, y: y0 }, { x: x1 - c, y: y0 + c }, { x: x1, y: y0 + c }] };
    }
    case 'pill':
      // Half circles at the height that a pill usually has; a higher one keeps these corners, clear of its text.
      return { kind: 'round', x: x0, y: y0, w: x1 - x0, h: y1 - y0, r: Math.min(1.5 * ch, (y1 - y0) / 2, (x1 - x0) / 2) };
    case 'card':
      return { kind: 'round', x: x0, y: y0, w: x1 - x0, h: y1 - y0, r: Math.min(ch / 2, (y1 - y0) / 2) };
  }
}

export function sdRoundRect(px: number, py: number, cx: number, cy: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  return Math.min(Math.max(qx, qy), 0) + Math.sqrt(ox * ox + oy * oy) - r;
}

/** Signed distance to a polygon (negative inside), after Inigo Quilez. */
export function sdPolygon(px: number, py: number, pts: readonly Pt[]): number {
  let d = Infinity;
  let s = 1;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const wx = px - a.x;
    const wy = py - a.y;
    const t = Math.max(0, Math.min(1, (wx * ex + wy * ey) / (ex * ex + ey * ey || 1)));
    const dx = wx - ex * t;
    const dy = wy - ey * t;
    d = Math.min(d, dx * dx + dy * dy);
    const c1 = py >= a.y;
    const c2 = py < b.y;
    const c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
  }
  return s * Math.sqrt(d);
}

/** Signed distance to an outline: negative inside, in device pixels. */
export function sdOutline(o: Outline, x: number, y: number): number {
  if (o.kind === 'round') return sdRoundRect(x, y, o.x + o.w / 2, o.y + o.h / 2, o.w / 2, o.h / 2, o.r);
  if (o.kind === 'circle') return Math.hypot(x - o.cx, y - o.cy) - o.r;
  return sdPolygon(x, y, o.pts);
}

/**
 * Where a line meets the outline, in device pixels from the box's top-left corner: `left` / `right` on
 * the middle of cell row `at` (an x), `bottom` in the middle of cell column `at` (a y). Where the figure
 * does not reach (a circle's label is under it), the box's own side.
 */
export function anchorPx(b: ShapeBox, cell: { w: number; h: number }, s: number, side: 'left' | 'right' | 'bottom', at: number): number {
  const W = b.w * cell.w;
  const H = b.h * cell.h;
  const o = outlinePx(b, cell, s);
  const len = side === 'bottom' ? H : W;
  const edge = side === 'left' ? 0 : len;
  if (side === 'bottom' && isCircle(shapeOf(b.type))) return edge;
  const inwards = side === 'left' ? 1 : -1;
  const d = (k: number) => (side === 'bottom' ? sdOutline(o, (at + 0.5) * cell.w, H - k) : sdOutline(o, edge + inwards * k, (at + 0.5) * cell.h));
  let out = 0; // outside the figure
  if (d(0) <= 0) return edge;
  for (let k = 1; k <= len; k++) {
    if (d(k) > 0) {
      out = k;
      continue;
    }
    let inside = k;
    for (let i = 0; i < 12; i++) {
      const m = (out + inside) / 2;
      if (d(m) > 0) out = m;
      else inside = m;
    }
    return edge + inwards * inside;
  }
  return edge;
}
