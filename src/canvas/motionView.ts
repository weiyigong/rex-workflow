/** Paints a motion frame over a drawn run: single cells of the screen's overlay, nothing else. */
import { type Screen, type Style, textWidth } from './buffer.ts';
import { type GraphViewModel, drawnEdgeId } from './graphModel.ts';
import { exitRun, routeCells } from './layout.ts';
import { rowBadge } from './listView.ts';
import type { MotionFrame, Moving } from './motion.ts';
import { type Palette, type Pan, type Scene, plateStyle, stateBadge } from './renderer.ts';
import type { NodeView } from '../schema/ipc.ts';
import type { ListState, Rect } from './widgets.ts';

type Paint = (x: number, y: number, ch: string | null, style?: Style) => void;

/** Cells of the trail behind a pulse, which shows where it is going. */
const TRAIL = 2;

const tracks = new WeakMap<Scene, Map<string, [number, number][]>>();

/**
 * The cells a marker passes on each drawn edge, in the direction of delivery: its line as it is drawn, from a
 * gate's diamond on, without labels and boxes.
 */
export function edgeTracks(scene: Scene): Map<string, [number, number][]> {
  let out = tracks.get(scene);
  if (!out) {
    const boxes = [...scene.boxes.values()];
    const labels = scene.routes.flatMap(({ label: l }) => (l ? [{ x: l.x, y: l.y, w: textWidth(l.text), h: 1 }] : []));
    const clear = (of: Rect[]) => ([x, y]: [number, number]) => !of.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);
    // The run out of a diamond lies in the gate's box, and ends where the route starts.
    out = new Map(scene.routes.map((r) => [r.edge.id, [...routeCells(exitRun(r, scene.boxes)).slice(0, -1), ...routeCells(r.points).filter(clear(boxes))].filter(clear(labels))]));
    tracks.set(scene, out);
  }
  return out;
}

/**
 * How many cells of a badge its motion changes. Just finished: its icon is on a plate for a moment. A sprite
 * covers the background of its cells, so there all its words are bold instead.
 */
const motionCells = (as: 'spin' | 'soft' | 'check', text: string, pixels: boolean) => (as === 'soft' || (as === 'check' && pixels) ? textWidth(text) : 1);

/** `at(soft)`: the badge as drawn, or in the soft half of its pulse. */
function paintBadge(f: MotionFrame, id: string, at: (soft: boolean) => { x: number; y: number; text: string; style: Style } | null, p: Palette, pixels: boolean, paint: Paint): void {
  const as = f.badges.get(id);
  const b = at(as === 'soft');
  if (!b) return;
  if (f.spinner.nodes.includes(id)) return paint(b.x, b.y, f.spinner.glyph);
  if (!as) return;
  const style = as === 'soft' ? b.style : pixels ? { ...b.style, bold: true } : plateStyle(p.onTone, b.style.fg!);
  for (let i = 0; i < motionCells(as, b.text, pixels); i++) paint(b.x + i, b.y, null, style);
}

/** Rows of the graph that can be seen: the header covers row 0. */
const rowShows = (sy: number, maxRow: number) => sy >= 1 && sy < maxRow;

/** Would paintGraphMotion, with the same arguments, ever change a cell for what is in motion? */
export function graphMotionShows(scr: Screen, m: Moving, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, maxRow: number, pixels: boolean): boolean {
  const shows = (x: number, y: number) => x >= view.ox && x < view.ox + scr.cols && rowShows(y - view.oy, maxRow);
  if (m.ways.some((w) => edgeTracks(scene).get(drawnEdgeId(w.edgeId, w.kind))?.some(([x, y]) => shows(x, y)))) return true;
  return g.nodes.some((n) => {
    const as = m.badges.get(n.id);
    const b = as && scene.boxes.get(n.id);
    const badge = b && stateBadge(g, n, b, p, pixels);
    return !!badge && Array.from({ length: motionCells(as, badge.text, pixels) }, (_, i) => badge.x + i).some((x) => shows(x, badge.y));
  });
}

/** Over what drawGraph drew with the same arguments. */
export function paintGraphMotion(scr: Screen, f: MotionFrame, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, maxRow: number, pixels: boolean): void {
  const paint: Paint = (x, y, ch, style) => {
    const sy = y - view.oy;
    if (rowShows(sy, maxRow)) scr.overlay(x - view.ox, sy, ch, style);
  };
  for (const m of f.markers) {
    const track = edgeTracks(scene).get(drawnEdgeId(m.edgeId, m.kind)) ?? [];
    const i = Math.round(m.at * (track.length - 1));
    const dot = (at: number, ch: string, style: Style) => track[at] && paint(...track[at], ch, style);
    if (m.tone === 'flow') dot(i, '•', { fg: p.wire });
    else {
      for (let t = TRAIL; t; t--) dot(i - t, '•', { fg: p.working, dim: true });
      dot(i, '●', { fg: p.working, bold: true });
    }
  }
  for (const n of g.nodes) {
    const b = scene.boxes.get(n.id);
    if (b) paintBadge(f, n.id, (soft) => stateBadge(g, n, b, p, pixels, soft), p, pixels, paint);
  }
}

/** Is a row on screen whose node is in motion? The list draws no edges. */
export function listMotionShows(m: Moving, r: Rect, st: ListState, nodes: readonly NodeView[]): boolean {
  return nodes.slice(st.scroll, st.scroll + r.h).some((n) => m.badges.has(n.id));
}

/** Over what drawRunList drew with the same arguments. */
export function paintListMotion(scr: Screen, f: MotionFrame, p: Palette, r: Rect, st: ListState, nodes: readonly NodeView[]): void {
  nodes.slice(st.scroll, st.scroll + r.h).forEach((n, i) =>
    paintBadge(f, n.id, (soft) => ({ y: r.y + i, ...rowBadge(n, r, p, st.scroll + i === st.cursor, soft) }), p, false, (x, y, ch, style) => scr.overlay(x, y, ch, style)),
  );
}
