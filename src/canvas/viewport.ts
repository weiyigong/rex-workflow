/**
 * M6 graph viewport geometry (DESIGN-M6 §2.3), pure. The editor draws the graph inside a screen
 * rect `g` by shifting the view (`screenView`) instead of changing the renderer's signatures; these
 * helpers convert between screen and scene cells, bound a pan, fit the view and place dropped boxes.
 */
import { PX_PER_COL, PX_PER_ROW } from './autoLayout.ts';
import { textWidth } from './buffer.ts';
import { DOUBLE_CLICK_MS, PAN_KEEP_COLS, PAN_KEEP_ROWS, type Rect } from './interaction.ts';
import { rowOffset, routeCells } from './layout.ts';
import { TITLE_ROW } from './shapes.ts';
import { type Scene, type ViewState, labelParts } from './renderer.ts';

/** The view `drawGraph`/`hitTest` need to draw scene cells into the screen rect `g`. */
export function screenView(v: ViewState, g: Rect): ViewState {
  return { ...v, ox: v.ox - g.x, oy: v.oy - g.y };
}

/** Screen cell → scene cell. */
export function toScene(v: ViewState, g: Rect, sx: number, sy: number): { x: number; y: number } {
  return { x: sx - g.x + v.ox, y: sy - g.y + v.oy };
}

/** Scene cell → screen cell. */
export function toScreen(v: ViewState, g: Rect, x: number, y: number): { x: number; y: number } {
  return { x: x - v.ox + g.x, y: y - v.oy + g.y };
}

export function inRect(r: Rect | null, x: number, y: number): boolean {
  return !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

/** Bounding rect of boxes ∪ route cells ∪ arrow heads ∪ labels, in scene cells; null when there are no boxes. */
export function contentBounds(scene: Scene): Rect | null {
  if (!scene.boxes.size) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity; // exclusive
  let y1 = -Infinity;
  const add = (x: number, y: number, w = 1, h = 1) => {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + w);
    y1 = Math.max(y1, y + h);
  };
  for (const b of scene.boxes.values()) add(b.x, b.y, b.w, b.h);
  for (const r of scene.routes) {
    for (const [x, y] of routeCells(r.points)) add(x, y);
    add(r.head.x, r.head.y);
    for (const l of labelParts(r)) add(l.x, l.y, Math.max(1, textWidth(l.text)));
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const clamp = (v: number, lo: number, hi: number) => (lo > hi ? Math.round((lo + hi) / 2) : Math.max(lo, Math.min(hi, v)));

/**
 * Bound a free pan: at least PAN_KEEP_COLS columns and PAN_KEEP_ROWS rows of content stay inside
 * `g`. Offsets may go negative (content right of / below the pane's origin). No content: unchanged.
 */
export function clampPan(v: ViewState, scene: Scene, g: Rect): void {
  const b = contentBounds(scene);
  if (!b) return;
  v.ox = clamp(v.ox, b.x + PAN_KEEP_COLS - g.w, b.x + b.w - PAN_KEEP_COLS);
  v.oy = clamp(v.oy, b.y + PAN_KEEP_ROWS - g.h, b.y + b.h - PAN_KEEP_ROWS);
}

/**
 * Fit the content into `g` without zoom. Per axis: when it fits with a 1-cell margin each side it is
 * centred; otherwise its top-left goes 1 cell in from the pane's top-left and that axis reports false.
 */
export function fitView(v: ViewState, scene: Scene, g: Rect): { fitsX: boolean; fitsY: boolean } {
  const b = contentBounds(scene);
  if (!b) return { fitsX: true, fitsY: true };
  const fitsX = b.w + 2 <= g.w;
  const fitsY = b.h + 2 <= g.h;
  v.ox = fitsX ? b.x - Math.floor((g.w - b.w) / 2) : b.x - 1;
  v.oy = fitsY ? b.y - Math.floor((g.h - b.h) / 2) : b.y - 1;
  return { fitsX, fitsY };
}

/** Scene cell → `ui` pixels (the inverse of layoutBoxes' rounding), never left of / above cell 1. */
export function cellToPx(c: { x: number; y: number }, type?: string): { x: number; y: number } {
  return { x: Math.max(1, c.x) * PX_PER_COL, y: (Math.max(1, c.y) - rowOffset(type)) * PX_PER_ROW };
}

/**
 * Top-left scene cell for a box dropped with the cursor at `cursor`: its icon lands under the cursor, on the row
 * where its lines attach, so onto a line it lies on that line. May be left of / above scene cell 1 (the margin Fit leaves): the editor then shifts the layout.
 */
export function dropOrigin(cursor: { x: number; y: number }, size: { w: number; h: number }): { x: number; y: number } {
  return size.w === 1 ? { ...cursor } : { x: cursor.x - 2, y: cursor.y - TITLE_ROW };
}

/** dropOrigin, never left of / above scene cell 1. */
export function dropCell(cursor: { x: number; y: number }, size: { w: number; h: number }): { x: number; y: number } {
  const c = dropOrigin(cursor, size);
  return { x: Math.max(1, c.x), y: Math.max(1, c.y) };
}

/**
 * Where a `size` box wanted at top-left `at` (scene cells) goes so that it covers no box of
 * `boxes`: `at` itself unless it overlaps one, else the nearest top-left that keeps a blank cell
 * between it and every box (nearest by |dx| + 2|dy|, a row being about two columns tall; ties go
 * sideways before down before up, right before left), never further left / up than min(at, 1).
 */
export function freeCell(boxes: Iterable<Rect>, at: { x: number; y: number }, size: { w: number; h: number }): { x: number; y: number } {
  const bs = [...boxes];
  const clear = (x: number, y: number, gap: number) => bs.every((b) => x + size.w + gap <= b.x || b.x + b.w + gap <= x || y + size.h + gap <= b.y || b.y + b.h + gap <= y);
  if (clear(at.x, at.y, 0)) return at;
  const lo = { x: Math.min(at.x, 1), y: Math.min(at.y, 1) };
  for (let k = 1; k < 4000; k++) {
    for (let j = 0; 2 * j <= k; j++) {
      for (const dy of j ? [j, -j] : [0]) {
        const rem = k - 2 * j;
        for (const dx of rem ? [rem, -rem] : [0]) {
          const x = at.x + dx;
          const y = at.y + dy;
          if (x >= lo.x && y >= lo.y && clear(x, y, 1)) return { x, y };
        }
      }
    }
  }
  return at;
}

/** Columns makeRoom leaves between an inserted box and its neighbours (room for a `────▶` line). */
export const INSERT_GAP = 6;

/**
 * Where boxes go so that `id`, just inserted into a line from `from`, covers no box and touches
 * none on its rows (scene cells; only boxes that move are returned). Forward lines run left to
 * right, so room is made sideways: the new box first steps right of every box reaching into it from
 * the left on its rows (the line's source among them), then every box at or right of the first one
 * it would still cover shifts right as a block, so their own layout and lines stay as they were.
 */
export function makeRoom(boxes: ReadonlyMap<string, Rect>, id: string, gap = INSERT_GAP): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const n0 = boxes.get(id);
  if (!n0) return out;
  const n = { ...n0 };
  const rowsMeet = (b: Rect) => b.y < n.y + n.h && n.y < b.y + b.h;
  const others = [...boxes].filter(([k]) => k !== id).map(([k, b]) => ({ id: k, x: b.x, y: b.y, w: b.w, h: b.h })).sort((a, b) => a.x - b.x);
  // Only boxes that start left of the drop push it right: the line's target, right of it, never does.
  for (const b of others) if (rowsMeet(b) && b.x < n0.x && b.x + b.w + gap > n.x) n.x = b.x + b.w + gap;
  if (n.x !== n0.x) out.set(id, { x: n.x, y: n.y });
  const blockers = others.filter((b) => rowsMeet(b) && b.x >= n0.x && b.x < n.x + n.w + gap);
  if (!blockers.length) return out;
  const t = Math.min(...blockers.map((b) => b.x));
  const dx = n.x + n.w + gap - t;
  for (const b of others) if (b.x >= t) out.set(b.id, { x: b.x + dx, y: b.y });
  return out;
}

/** Double-click window: REX_WF_DOUBLE_CLICK_MS clamped to 100..3000, else DOUBLE_CLICK_MS. */
export function doubleClickMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REX_WF_DOUBLE_CLICK_MS?.trim();
  const n = raw ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return DOUBLE_CLICK_MS;
  return Math.max(100, Math.min(3000, Math.round(n)));
}
