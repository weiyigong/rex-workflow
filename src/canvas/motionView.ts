/** Paints a motion frame over a drawn run: single cells of the screen's overlay, nothing else. */
import { type Screen, type Style, textWidth } from './buffer.ts';
import { type GraphViewModel, drawnEdgeId } from './graphModel.ts';
import { routeCells } from './layout.ts';
import { type RunRow, rowBadge, runColumns } from './listView.ts';
import type { MotionFrame, Moving } from './motion.ts';
import { type Area, type Palette, type Pan, type Scene, edgesOf, inkOnSelected, labelParts, stateBadge } from './renderer.ts';
import type { NodeView } from '../schema/ipc.ts';
import type { ListState, Rect } from './widgets.ts';

type Paint = (x: number, y: number, ch: string | null, style?: Style) => void;

/** Cells of the trail behind a pulse, which shows where it is going. */
const TRAIL = 2;

const tracks = new WeakMap<Scene, Map<string, [number, number][]>>();

/** The cells a marker passes on each drawn edge, in the direction of delivery: its line without labels and boxes. */
export function edgeTracks(scene: Scene): Map<string, [number, number][]> {
  let out = tracks.get(scene);
  if (!out) {
    const boxes = [...scene.boxes.values()];
    const labels = scene.routes.flatMap((r) => labelParts(r).map((l) => ({ x: l.x, y: l.y, w: textWidth(l.text), h: 1 })));
    const clear = (of: Rect[]) => ([x, y]: [number, number]) => !of.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);
    out = new Map(scene.routes.flatMap((r) => {
      const cells = routeCells(r.points).filter(clear(boxes)).filter(clear(labels));
      return edgesOf(r).map((id): [string, [number, number][]] => [id, cells]);
    }));
    tracks.set(scene, out);
  }
  return out;
}

/** How many cells of a badge its motion changes: a spinner turns in place of the icon, anything else is said by all the words. */
const motionCells = (as: 'spin' | 'soft' | 'check', text: string) => (as === 'spin' ? 1 : textWidth(text));

/** `at(soft)`: the badge as drawn, or in the soft half of its pulse. */
function paintBadge(f: MotionFrame, id: string, at: (soft: boolean) => { x: number; y: number; text: string; style: Style } | null, p: Palette, paint: Paint): void {
  const as = f.badges.get(id);
  const b = at(as === 'soft');
  if (!b) return;
  if (f.spinner.nodes.includes(id)) return paint(b.x, b.y, f.spinner.glyph);
  if (!as) return;
  // Just finished: it is bold for a moment. Its words keep their colour, as only the `✓` is ever green.
  const cells = motionCells(as, b.text);
  const check = b.style.bg === p.selBg ? inkOnSelected(p, p.ok) : p.ok;
  for (let i = 0; i < cells; i++) paint(b.x + i, b.y, null, as === 'soft' ? b.style : { ...b.style, bold: true, ...(i ? {} : { fg: check }) });
}

const inArea = (a: Area, x: number, y: number) => x >= a.x && x < a.x + a.w && y >= a.y && y < a.y + a.h;

/** Would paintGraphMotion, with the same arguments, ever change a cell for what is in motion? */
export function graphMotionShows(m: Moving, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, area: Area, pixels: boolean): boolean {
  const shows = (x: number, y: number) => inArea(area, x - view.ox, y - view.oy);
  if (m.ways.some((w) => edgeTracks(scene).get(drawnEdgeId(w.edgeId, w.kind))?.some(([x, y]) => shows(x, y)))) return true;
  return g.nodes.some((n) => {
    const as = m.badges.get(n.id);
    const b = as && scene.boxes.get(n.id);
    const badge = b && stateBadge(g, n, b, p, pixels);
    return !!badge && Array.from({ length: motionCells(as, badge.text) }, (_, i) => badge.x + i).some((x) => shows(x, badge.y));
  });
}

/** Over what drawGraph drew in `area`; `scene` is what it returned, so that a pulse only runs along lines that show. */
export function paintGraphMotion(scr: Screen, f: MotionFrame, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, area: Area, pixels: boolean): void {
  const paint: Paint = (x, y, ch, style) => {
    const [sx, sy] = [x - view.ox, y - view.oy];
    if (inArea(area, sx, sy)) scr.overlay(sx, sy, ch, style);
  };
  for (const m of f.markers) {
    const track = edgeTracks(scene).get(drawnEdgeId(m.edgeId, m.kind)) ?? [];
    const i = Math.round(m.at * (track.length - 1));
    const dot = (at: number, ch: string, style: Style) => track[at] && paint(...track[at], ch, style);
    if (m.tone === 'flow') dot(i, '•', { fg: p.muted });
    else {
      for (let t = TRAIL; t; t--) dot(i - t, '•', { fg: p.working, dim: true });
      dot(i, '●', { fg: p.working, bold: true });
    }
  }
  for (const n of g.nodes) {
    const b = scene.boxes.get(n.id);
    if (b) paintBadge(f, n.id, (soft) => stateBadge(g, n, b, p, pixels, soft), p, paint);
  }
}

/** Is a row on screen whose node is in motion? The list draws no edges. */
export function listMotionShows(m: Moving, r: Rect, st: ListState, nodes: readonly NodeView[]): boolean {
  return nodes.slice(st.scroll, st.scroll + r.h).some((n) => m.badges.has(n.id));
}

/** Over what drawRunList drew with the same arguments. */
export function paintListMotion(scr: Screen, f: MotionFrame, p: Palette, r: Rect, st: ListState, nodes: readonly RunRow[], aside = false): void {
  const cols = runColumns(nodes, r.w);
  nodes.slice(st.scroll, st.scroll + r.h).forEach((n, i) =>
    paintBadge(f, n.id, (soft) => ({ y: r.y + i, ...rowBadge(n, r, cols, p, !aside && st.scroll + i === st.cursor, soft) }), p, (x, y, ch, style) => scr.overlay(x, y, ch, style)),
  );
}
