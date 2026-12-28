/**
 * Scene geometry: node boxes (the structured layout, or a legacy file's own coordinates) and
 * orthogonal edge routes on a line-bit grid.
 */
import { type Box, type Corridor, type LEdge, type LNode, PX_PER_COL, PX_PER_ROW, type StructuredLayout, isManualLayout, structuredLayout } from './autoLayout.ts';
import { textWidth } from './buffer.ts';
import type { Tone } from './calm.ts';
import { CLEARANCE, TITLE_ROW, bottomSpan, boxSize, midRow, shapeOf } from './shapes.ts';

export { type Box, type LEdge, type LNode, boxSize, ranks } from './autoLayout.ts';

export type LineStyle = 'solid' | 'dashed' | 'dotted';

export interface Route {
  edge: LEdge;
  /** Ids of the other edges it stands for: an output that goes to a whole stage is one line. */
  also?: string[];
  /** How strongly it is drawn, where the calm layout says so. */
  look?: { tone: Tone; label: Tone; strong: boolean };
  style: LineStyle;
  /** Cells as [x, y] polyline vertices (orthogonal). */
  points: [number, number][];
  /** Arrow head position and glyph. */
  head: { x: number; y: number; ch: string };
  /** `rest`: more pieces of it, on rows of their own. `edges`: the ids of all it names, its own route's and those that go without a label because of it. */
  label: { x: number; y: number; text: string; edges: string[]; rest?: { x: number; y: number; text: string }[] } | null;
}

/** What a scene is placed with: a legacy file's own coordinates (`manual`), or a structured layout. */
export type Placement = StructuredLayout | { mode: 'manual'; boxes: Map<string, Box>; rank: Map<string, number>; main: Set<string>; side: Set<string> };

/** The width that a step had where somebody placed the steps by hand: a wider card could touch the next one. */
const manualWidth = (title: string) => Math.max(14, Math.min(22, textWidth(title) + 5));

/** A marker placed by hand stands on the title row of the cards at its `ui.y`, so that their lines run straight. */
export const rowOffset = (type?: string): number => (shapeOf(type) === 'marker' ? TITLE_ROW : 0);

/** Boxes for the monitor and the editor alike. `cols`: graph columns on screen (picks the density). */
export function placeNodes(nodes: LNode[], edges: LEdge[], cols?: number): Placement {
  if (!isManualLayout(nodes)) return structuredLayout(nodes, edges, cols);
  const boxes = new Map<string, Box>();
  for (const n of nodes) {
    boxes.set(n.id, { id: n.id, x: Math.max(1, Math.round(n.ui!.x! / PX_PER_COL)), y: Math.max(1, Math.round(n.ui!.y! / PX_PER_ROW) + rowOffset(n.type)), ...boxSize(n, undefined, manualWidth(n.label)), type: n.type });
  }
  return { mode: 'manual', boxes, rank: new Map(), main: new Set(), side: new Set() };
}

export function layoutBoxes(nodes: LNode[], edges: LEdge[], cols?: number): Map<string, Box> {
  return placeNodes(nodes, edges, cols).boxes;
}

function midY(b: Box): number {
  return b.y + midRow(b);
}

function midX(b: Box): number {
  return b.x + Math.floor(b.w / 2);
}

/** Orthogonal routes for placed boxes: designed ones for a structured layout, searched ones for a manual one. */
export function routeEdges(edges: LEdge[], boxes: Map<string, Box>, placed?: StructuredLayout): Route[] {
  return placed ? designedRoutes(edges, boxes, placed) : searchRoutes(edges, boxes);
}

const exitOf = (e: LEdge) => `${e.from}.${e.port}`;

/** The edges the label of `e` names, out of the forward ones of its output: all of them when it is the only one there. */
const namedBy = (e: LEdge, output: LEdge[]) => (output.filter((o) => o.text).length > 1 ? [e.id] : output.map((o) => o.id));

interface LoopEnds {
  sx: number;
  tx: number;
}

/**
 * Where loops meet box bottoms: one exit per output, one entry per loop. Loops that go off to the left lie left
 * of those that come in from the right; on either side a longer loop attaches where the shorter ones fit inside
 * it, so nested loops do not cross.
 */
function attachLoops(loops: LEdge[], boxes: Map<string, Box>): Map<LEdge, LoopEnds> {
  const at = new Map<string, Map<string, { left: boolean; self: boolean; far: number }>>();
  const add = (id: string, key: string, other: string, out: boolean) => {
    const far = midX(boxes.get(other)!) - midX(boxes.get(id)!);
    const list = at.get(id) ?? new Map();
    const cur = list.get(key);
    // A loop to its own box leaves right of where it comes back, between the loops of both sides.
    const p = far === 0 ? { left: !out, self: true, far: 0 } : { left: far < 0, self: false, far: Math.abs(far) };
    if (!cur || p.far > cur.far) list.set(key, p);
    at.set(id, list);
  };
  for (const e of loops) {
    add(e.from, `s ${exitOf(e)}`, e.to, true);
    add(e.to, `t ${e.id}`, e.from, false);
  }
  const x = new Map<string, number>();
  const slack = new Map<string, { left: number; right: number; keys: string[] }>();
  for (const [id, list] of at) {
    const b = boxes.get(id)!;
    // Left to right: going left (near, far), itself (in, out), coming from the right (far, near).
    const place = (p: { left: boolean; self: boolean; far: number }) => (p.self ? (p.left ? 1e6 : 1e6 + 1) : p.left ? p.far : 1e7 - p.far);
    const keys = [...list].sort((p, q) => place(p[1]) - place(q[1]) || (p[0] < q[0] ? -1 : 1)).map(([k]) => k);
    const [lo, hi] = bottomSpan(b);
    const inner = Math.max(1, hi - lo + 1);
    const step = keys.length > 1 ? Math.max(1, Math.min(3, Math.floor((inner - 1) / (keys.length - 1)))) : 0;
    const x0 = b.x + lo + Math.max(0, Math.floor((inner - step * (keys.length - 1)) / 2));
    keys.forEach((k, i) => x.set(`${id} ${k}`, Math.min(b.x + hi, x0 + i * step)));
    const last = Math.min(b.x + hi, x0 + (keys.length - 1) * step);
    slack.set(id, { left: x0 - b.x - lo, right: b.x + hi - last, keys: keys.map((k) => `${id} ${k}`) });
  }
  // A short loop's ends move apart until its label fits between them.
  const shift = (id: string, by: number): number => {
    const s = slack.get(id)!;
    const d = Math.max(-s.left, Math.min(s.right, by));
    for (const k of s.keys) x.set(k, x.get(k)! + d);
    s.left += d;
    s.right -= d;
    return Math.abs(d);
  };
  for (const e of loops) {
    if (!e.text || e.from === e.to) continue;
    const [sx, tx] = [x.get(`${e.from} s ${exitOf(e)}`)!, x.get(`${e.to} t ${e.id}`)!];
    const lack = textWidth(e.text) + 2 - Math.abs(sx - tx);
    const away = sx < tx ? -1 : 1;
    if (lack > 0) shift(e.to, -away * (lack - shift(e.from, away * lack)));
  }
  return new Map(loops.map((e) => [e, { sx: x.get(`${e.from} s ${exitOf(e)}`)!, tx: x.get(`${e.to} t ${e.id}`)! }]));
}

/** Every loop gets its own label, unless its line already runs under the same text (a bundle of one port). */
function labelLoops(loops: LEdge[], out: Map<LEdge, Route>, place: (r: Route, text: string, group: string) => { x: number; y: number; text: string }, grid: RouteGrid): void {
  const placed: NonNullable<Route['label']>[] = [];
  for (const e of loops) {
    if (!e.text) continue;
    const r = out.get(e)!;
    const cells = routeCells(r.points);
    const same = placed.find((l) => l.text === e.text && cells.some(([x, y]) => y === l.y && x >= l.x && x < l.x + textWidth(l.text)));
    if (same) {
      same.edges.push(e.id);
      continue;
    }
    r.label = { ...place(r, e.text, exitOf(e)), edges: [e.id] };
    grid.reserveLabel(r.label, exitOf(e));
    placed.push(r.label);
  }
}

/** A path's corners: no repeated points, none in the middle of a straight run. */
function corners(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pts) {
    const a = out.at(-1);
    const b = out.at(-2);
    if (a && a[0] === p[0] && a[1] === p[1]) continue;
    if (a && b && ((b[0] === a[0] && a[0] === p[0]) || (b[1] === a[1] && a[1] === p[1]))) out.pop();
    out.push(p);
  }
  return out;
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

/**
 * Routes with a shape of their own for each kind of line, on the rows the layout kept free for them:
 * the expected way runs straight; branches share a trunk where they split and where they meet; shortcuts
 * bridge what they skip; other lines take one turn, or a corridor under what they pass; loops run in lanes
 * below, shorter ones inside longer ones. Where several columns would do, the clearest is taken. A line no
 * shape fits (an unusual graph) is searched for on the grid.
 */
function designedRoutes(edges: LEdge[], boxes: Map<string, Box>, placed: StructuredLayout): Route[] {
  const grid = new RouteGrid(boxes, 2);
  const live = edges.filter((e) => boxes.has(e.from) && boxes.has(e.to));
  const out = new Map<LEdge, Route>();
  const forward = live.filter((e) => !e.loop);
  const loops = live.filter((e) => e.loop);
  const ends = new Map(forward.map((e) => {
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    return [e, { x0: a.x + a.w, y0: placed.exits.get(exitOf(e)) ?? midY(a), x1: b.x - 1, y1: midY(b) }] as const;
  }));
  const loopEnds = attachLoops(loops, boxes);
  // Arrow heads: other lines keep off them (a line through a head reads as entering that box).
  for (const e of forward) grid.reserveHead(ends.get(e)!.x1, ends.get(e)!.y1, e.to, false);
  for (const e of loops) grid.reserveHead(loopEnds.get(e)!.tx, boxes.get(e.to)!.y + boxes.get(e.to)!.h, e.to, true);

  const best = (e: LEdge, options: { pts: [number, number][]; extra: number }[]): [number, number][] | null => {
    let pick: { pts: [number, number][]; cost: number } | null = null;
    for (const o of options) {
      const pts = corners(o.pts);
      const cost = grid.cost(pts, exitOf(e), e.to, e.loop) + o.extra;
      if (cost < (pick?.cost ?? Infinity)) pick = { pts, cost };
    }
    return pick?.pts ?? null;
  };
  const exits = Map.groupBy(forward, exitOf);
  const entries = Map.groupBy(forward, (e) => e.to);
  /** Columns the label of `e` takes outside its box, before its line may turn. */
  const labelRoom = (e: LEdge) => {
    const text = placed.unlabelled.has(e.id) ? null : exits.get(exitOf(e))!.find((o) => o.text)?.text;
    return text ? textWidth(text) + 1 : 0;
  };

  const shapes = (e: LEdge): { pts: [number, number][]; extra: number }[] => {
    const { x0, y0, x1, y1 } = ends.get(e)!;
    const bridge = placed.bridges.get(e.id);
    if (bridge !== undefined) {
      const near = range(x0, Math.min(x1 - 1, x0 + 8));
      return near.flatMap((m0) => range(Math.max(m0, x1 - 8), x1 - 1).map((m1) => ({ pts: [[x0, y0], [m0, y0], [m0, bridge], [m1, bridge], [m1, y1], [x1, y1]] as [number, number][], extra: m0 - x0 + 2 * (x1 - 1 - m1) + (m0 === x0 ? 8 : 0) })));
    }
    if (y0 === y1) return [{ pts: [[x0, y0], [x1, y1]], extra: 0 }];
    const need = x0 + labelRoom(e);
    // A line turns as soon as its label allows, but one that meets others just before the box.
    const early = exits.get(exitOf(e))!.length > 1;
    const late = !early && entries.get(e.to)!.length > 1;
    const turn = (m: number) => (m < need ? 20 : 0) + (m === x0 ? 8 : 0);
    const mine = placed.corridors.filter((c) => c.to === e.to && c.x0 > x0 && c.x1 < x1);
    if (!mine.length) return range(x0, x1 - 1).map((m) => ({ pts: [[x0, y0], [m, y0], [m, y1], [x1, y1]], extra: turn(m) + (late ? 2 * (x1 - 1 - m) : m - x0) }));
    const c0 = Math.min(...mine.map((c) => c.x0));
    const c1 = Math.max(...mine.map((c) => c.x1));
    return [...new Set(mine.map((c) => c.y))].flatMap((y) =>
      range(x0, c0 - 1).flatMap((m0) => range(c1 + 1, x1 - 1).map((m1) => ({ pts: [[x0, y0], [m0, y0], [m0, y], [m1, y], [m1, y1], [x1, y1]] as [number, number][], extra: turn(m0) + m0 - x0 + 2 * (x1 - 1 - m1) }))),
    );
  };
  const style = (e: LEdge): LineStyle => (e.loop ? 'dashed' : e.kind === 'exhausted' ? 'dotted' : 'solid');

  // Straight lines first, then shortcuts (longest first, it leaves highest), then short lines before long ones.
  const klass = (e: LEdge) => (placed.bridges.has(e.id) ? 1 : ends.get(e)!.y0 === ends.get(e)!.y1 ? 0 : 2);
  const length = (e: LEdge) => Math.abs(ends.get(e)!.x1 - ends.get(e)!.x0) + Math.abs(ends.get(e)!.y1 - ends.get(e)!.y0);
  for (const e of [...forward].sort((p, q) => klass(p) - klass(q) || (klass(p) === 1 ? length(q) - length(p) : length(p) - length(q)))) {
    const { x0, y0, x1, y1 } = ends.get(e)!;
    const pts = best(e, shapes(e)) ?? grid.route({ x: x0, y: y0, dir: R_, stub: 1 }, { x: x1, y: y1, dir: R_ }, exitOf(e), e.to, false, corridorFor(e, boxes, placed.corridors), exits.get(exitOf(e))!.length > 1) ?? fallbackForward(x0, y0, boxes.get(e.from)!, boxes.get(e.to)!);
    grid.claim(pts, exitOf(e), e.to, false);
    out.set(e, { edge: e, style: style(e), points: pts, head: { x: x1, y: y1, ch: '▸' }, label: null });
  }

  const lanes = loopLanes(loops, loopEnds, boxes, placed.corridors);
  const span = (e: LEdge) => Math.abs(loopEnds.get(e)!.sx - loopEnds.get(e)!.tx);
  for (const e of [...loops].sort((p, q) => span(p) - span(q))) {
    const { sx, tx } = loopEnds.get(e)!;
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    const [ay, by] = [a.y + a.h, b.y + b.h];
    const lane = lanes.get(exitOf(e))!;
    // A box under one end: go down beside it.
    const beside = (box: Box, x: number, y: number, bottom: number): [number, number][][] =>
      grid.clear(x, y, bottom) ? [[]] : [...range(box.x - 6, box.x - 1), ...range(box.x + box.w, box.x + box.w + 6)].filter((v) => v >= 0).map((v) => [[x, y + 1], [v, y + 1]]);
    const options = range(lane, lane + 6).flatMap((y) =>
      beside(a, sx, ay, y).flatMap((down) => beside(b, tx, by, y).map((up) => ({
        pts: [[sx, ay], ...down, [down.at(-1)?.[0] ?? sx, y], [up.at(-1)?.[0] ?? tx, y], ...[...up].reverse(), [tx, by]] as [number, number][],
        extra: 2 * (y - lane),
      }))),
    );
    const pts = best(e, options) ?? grid.route({ x: sx, y: ay, dir: D_, stub: 1 }, { x: tx, y: by, dir: U_ }, exitOf(e), e.to, true, { lowest: lane, at: () => lane }) ?? fallbackLoop(sx, tx, a, b, boxes);
    grid.claim(pts, exitOf(e), e.to, true);
    out.set(e, { edge: e, style: style(e), points: pts, head: { x: tx, y: by, ch: '▴' }, label: null });
  }

  // Labels last, once every line is known.
  for (const e of forward) {
    if (!e.text || placed.unlabelled.has(e.id)) continue;
    const r = out.get(e)!;
    const group = exits.get(exitOf(e))!;
    // The name of a split goes before the split; on a shortcut the bridge carries it.
    const where = group.length > 1 && group.filter((o) => o.text).length === 1 ? 'exit' : placed.bridges.has(e.id) ? 'longest' : 'first';
    const at = grid.centreLabel(r, e.text, exitOf(e), where) ?? grid.placeLabel(r.points, e.text, exitOf(e), e.to, false);
    r.label = { ...at, edges: namedBy(e, group) };
    grid.reserveLabel(r.label, exitOf(e));
  }
  labelLoops([...loops].sort((p, q) => span(p) - span(q)), out, (r, text, group) => grid.centreLabel(r, text, group, 'longest') ?? grid.placeLabel(r.points, text, group, r.edge.to, true), grid);
  return live.map((e) => out.get(e)!);
}

/**
 * Orthogonal routes for a legacy manual layout, found by a cost search on the cell grid: forward edges leave
 * a box's right side (one row per port, the label on a stub just outside) and enter the target's left side;
 * loops leave the source's bottom and enter the target's bottom (dashed). Routes never pass through a box;
 * crossing a label, running along another edge, and bends all cost extra, so the search picks the clearest
 * path. Edges that share a source port or a target may share cells (drawn as one bundle).
 */
function searchRoutes(edges: LEdge[], boxes: Map<string, Box>): Route[] {
  const grid = new RouteGrid(boxes, 3);
  const live = edges.filter((e) => boxes.has(e.from) && boxes.has(e.to));
  const out = new Map<LEdge, Route>();

  // Forward exits: one row per (source, port), spread down the right side; the label sits on a stub.
  const ports = new Map<string, string[]>();
  for (const e of live) if (!e.loop) {
    const list = ports.get(e.from) ?? [];
    if (!list.includes(e.port)) list.push(e.port);
    ports.set(e.from, list);
  }
  const exitRow = (e: LEdge): number => {
    const a = boxes.get(e.from)!;
    const list = ports.get(e.from)!;
    const k = list.indexOf(e.port);
    if (list.length === 1) return midY(a);
    // Inner rows first; with more ports than inner rows, use the border rows too.
    return list.length <= a.h - 2 ? a.y + 1 + k : a.y + Math.min(a.h - 1, k);
  };
  // Edges that share a source port share one exit stub.
  const stubs = new Map<string, number>();
  // The nearest arrow head to the right of each group's exit (and of the box's): a stub ends at least one cell before it.
  const nearestTx = new Map<string, number>();
  for (const e of live) if (!e.loop) {
    const a = boxes.get(e.from)!;
    const tx = boxes.get(e.to)!.x - 1;
    const group = `${e.from}.${e.port}`;
    if (tx > a.x + a.w) for (const k of [group, e.from]) nearestTx.set(k, Math.min(nearestTx.get(k) ?? Infinity, tx));
  }
  const forward = live.filter((e) => !e.loop).map((e) => {
    const a = boxes.get(e.from)!;
    const group = `${e.from}.${e.port}`;
    const sx = a.x + a.w;
    // A gap too narrow for a label with its padding may still hold its words (and leave the box's other lines room).
    const text = e.text && textWidth(e.text) + 2 > (nearestTx.get(e.from) ?? Infinity) - sx ? e.text.trim() : (e.text ?? null);
    const sy = exitRow(e);
    // The label sits on the exit row, right of the box, when that row is clear (no box, label or arrow
    // approach under it); otherwise beside the route. The line runs straight under it, but stops a cell
    // short of the nearest arrow head so it can turn there without overshooting: when the gap is
    // narrower than the label, the line turns away from under the label's tail.
    const onStub = !!text && grid.clearRun(sx, sy, textWidth(text) + 1);
    if (text && onStub) stubs.set(group, Math.max(1, Math.min(textWidth(text), (nearestTx.get(group) ?? Infinity) - 1 - sx)));
    const edges = namedBy(e, live.filter((o) => !o.loop && exitOf(o) === group));
    const label = text && onStub ? { x: sx + 1, y: sy, text, edges } : null;
    // Reserved at once (so a second port on the same row cannot stack its label on this one) and
    // before routing (so no route is drawn through it).
    grid.reserveLabel(label, group);
    return { e, group, sx, sy, text, edges, label };
  });

  const loops = live.filter((e) => e.loop);
  const ends = attachLoops(loops, boxes);

  // Arrow heads: other lines keep off them (a line through a head reads as entering that box).
  for (const e of live) {
    const b = boxes.get(e.to)!;
    if (!e.loop) grid.reserveHead(b.x - 1, midY(b), e.to, false);
  }
  for (const e of loops) grid.reserveHead(ends.get(e)!.tx, boxes.get(e.to)!.y + boxes.get(e.to)!.h, e.to, true);

  // Shorter forward edges first (they have the fewest good alternatives), then loops.
  const order = [...forward].sort((p, q) => {
    const d = (f: typeof p) => Math.abs(boxes.get(f.e.to)!.x - f.sx) + Math.abs(midY(boxes.get(f.e.to)!) - f.sy);
    return d(p) - d(q);
  });
  for (const f of order) {
    const b = boxes.get(f.e.to)!;
    const tx = b.x - 1;
    const ty = midY(b);
    // No stub when another port's label starts right at this exit (more ports than rows): turn at once.
    const stub = stubs.get(f.group) ?? (grid.labelOf(f.sx + 1, f.sy) !== undefined ? 0 : 1);
    const pts = grid.route({ x: f.sx, y: f.sy, dir: R_, stub }, { x: tx, y: ty, dir: R_ }, f.group, f.e.to, false) ?? fallbackForward(f.sx, f.sy, boxes.get(f.e.from)!, b);
    grid.claim(pts, f.group, f.e.to, false);
    out.set(f.e, { edge: f.e, style: f.e.kind === 'exhausted' ? 'dotted' : 'solid', points: pts, head: { x: tx, y: ty, ch: '▸' }, label: f.label });
  }
  // Port labels with no room on their stub go beside their line now, before loops are routed round them.
  for (const f of forward) if (f.text && !f.label) {
    const r = out.get(f.e)!;
    r.label = { ...grid.placeLabel(r.points, f.text, f.group, f.e.to, false), edges: f.edges };
    grid.reserveLabel(r.label, f.group);
  }
  for (const e of loops) {
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    const { sx, tx } = ends.get(e)!;
    const group = `${e.from}.${e.port}`;
    const pts = grid.route({ x: sx, y: a.y + a.h, dir: D_, stub: 1 }, { x: tx, y: b.y + b.h, dir: U_ }, group, e.to, true) ?? fallbackLoop(sx, tx, a, b, boxes);
    grid.claim(pts, group, e.to, true);
    out.set(e, { edge: e, style: 'dashed', points: pts, head: { x: tx, y: b.y + b.h, ch: '▴' }, label: null });
  }
  labelLoops(loops, out, (r, text, group) => grid.placeLabel(r.points, text, group, r.edge.to, true), grid);
  return live.map((e) => out.get(e)!);
}

/** Where a route should run sideways: the row for a column, if that column has one. */
interface Guide {
  lowest: number;
  at(x: number): number | undefined;
}

function corridorFor(e: LEdge, boxes: Map<string, Box>, corridors: Corridor[]): Guide | undefined {
  const a = boxes.get(e.from)!;
  const mine = corridors.filter((c) => c.to === e.to && c.x0 >= a.x + a.w);
  if (!mine.length) return undefined;
  return { lowest: Math.max(...mine.map((c) => c.y)), at: (x) => mine.find((c) => x >= c.x0 && x <= c.x1)?.y };
}

/**
 * One row per loop bundle (loops of one source port), under every box between its ends. Short loops
 * take the nearest free row, so longer ones nest below them and no two that overlap share a row.
 */
function loopLanes(loops: LEdge[], ends: Map<LEdge, LoopEnds>, boxes: Map<string, Box>, corridors: Corridor[] = []): Map<string, number> {
  const spans = new Map<string, { x0: number; x1: number }>();
  for (const e of loops) {
    const xs = [ends.get(e)!.sx, ends.get(e)!.tx];
    const s = spans.get(`${e.from}.${e.port}`);
    if (s) xs.push(s.x0, s.x1);
    spans.set(`${e.from}.${e.port}`, { x0: Math.min(...xs), x1: Math.max(...xs) });
  }
  const taken: { x0: number; x1: number; y: number }[] = [];
  const out = new Map<string, number>();
  for (const [group, s] of [...spans].sort((a, b) => a[1].x1 - a[1].x0 - (b[1].x1 - b[1].x0))) {
    let y = 2;
    for (const b of boxes.values()) if (b.x <= s.x1 && b.x + b.w > s.x0) y = Math.max(y, b.y + b.h + 1);
    for (const c of corridors) if (c.x0 <= s.x1 && c.x1 >= s.x0) y = Math.max(y, c.y + 1);
    while (taken.some((t) => t.y === y && t.x0 <= s.x1 + 1 && s.x0 <= t.x1 + 1)) y++;
    taken.push({ ...s, y });
    out.set(group, y);
  }
  return out;
}

function fallbackForward(sx: number, sy: number, a: Box, b: Box): [number, number][] {
  const tx = b.x - 1;
  const ty = midY(b);
  if (tx > sx + 1) {
    if (sy === ty) return [[sx, sy], [tx, ty]];
    const mx = sx + Math.max(1, Math.floor((tx - sx) / 2));
    return [[sx, sy], [mx, sy], [mx, ty], [tx, ty]];
  }
  const top = Math.max(0, Math.min(a.y, b.y) - 1);
  return [[sx, sy], [sx + 1, sy], [sx + 1, top], [b.x - 2, top], [b.x - 2, ty], [tx, ty]];
}

function fallbackLoop(sx: number, tx: number, a: Box, b: Box, boxes: Map<string, Box>): [number, number][] {
  const lane = Math.max(0, ...[...boxes.values()].map((x) => x.y + x.h)) + 1;
  return [[sx, a.y + a.h], [sx, lane], [tx, lane], [tx, b.y + b.h]];
}

// Search costs (a plain step costs STEP).
const STEP = 2;
const BEND = 6;
const NEAR_BOX = 1; // running right next to a box border
const TOUCH = 3; // a designed line running against a box border
const CROSS = 4; // crossing another edge at right angles
const ALONG = 24; // sharing cells with an unrelated edge in the same direction
const OVER_LABEL = 400; // drawing through a label (all but forbidden)
const OFF_LANE = 12; // running sideways outside the lane or corridor reserved for this line
const MARGIN = 16; // search window around the two endpoints, in cells
const H_WEIGHT = 1.5; // greedier than admissible A*: near-best routes, far fewer cells explored
const MAX_POPS = 200_000; // search budget per edge; past it the edge takes the fixed-shape fallback

const DX = [1, -1, 0, 0];
const DY = [0, 0, 1, -1];
const R_ = 0;
const D_ = 2;
const U_ = 3;

/** Occupancy of the scene grid: boxes (walls), labels, and the cells earlier routes claimed. */
class RouteGrid {
  private readonly walls = new Set<number>();
  private readonly near = new Set<number>();
  /** The cells just left of each box, its arrow head included (every line into the box passes there): never under a label. */
  private readonly approach = new Set<number>();
  /** Arrow-head cells -> the box (and kind) they point into. */
  private readonly heads = new Map<number, { to: string; loop: boolean }[]>();
  /** label cell -> the source group whose label it is (that group's own lines may run under it). */
  private readonly labels = new Map<number, string>();
  /** cell -> claims: axis (0 horizontal, 1 vertical), source group, target, loop or forward. */
  private readonly used = new Map<number, { axis: number; group: string; to: string; loop: boolean }[]>();

  constructor(boxes: Map<string, Box>, approach: number) {
    for (const b of boxes.values()) {
      for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) this.walls.add(this.k(x, y));
      for (let y = b.y - CLEARANCE; y < b.y + b.h + CLEARANCE; y++) for (let x = b.x - CLEARANCE; x < b.x + b.w + CLEARANCE; x++) this.near.add(this.k(x, y));
      for (let x = b.x - approach; x < b.x; x++) this.approach.add(this.k(x, midY(b)));
    }
  }

  private k(x: number, y: number): number {
    return y * 100_000 + x;
  }

  labelOf(x: number, y: number): string | undefined {
    return this.labels.get(this.k(x, y));
  }

  reserveHead(x: number, y: number, to: string, loop: boolean): void {
    const key = this.k(x, y);
    this.heads.set(key, [...(this.heads.get(key) ?? []), { to, loop }]);
  }

  /** True when the `len` cells from (x, y) rightwards are free of boxes and labels. */
  clearRun(x: number, y: number, len: number): boolean {
    for (let i = 0; i < len; i++) {
      const key = this.k(x + i, y);
      if (this.walls.has(key) || this.labels.has(key) || this.approach.has(key)) return false;
    }
    return true;
  }

  reserveLabel(l: { x: number; y: number; text: string } | null, group: string): void {
    if (!l) return;
    for (let i = 0; i < textWidth(l.text); i++) this.labels.set(this.k(l.x + i, l.y), group);
  }

  claim(pts: [number, number][], group: string, to: string, loop: boolean): void {
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      const axis = y0 === y1 ? 0 : 1;
      const n = Math.abs(x1 - x0) + Math.abs(y1 - y0);
      for (let s = 0; s <= n; s++) {
        const x = x0 + Math.sign(x1 - x0) * s;
        const y = y0 + Math.sign(y1 - y0) * s;
        const key = this.k(x, y);
        this.used.set(key, [...(this.used.get(key) ?? []), { axis, group, to, loop }]);
      }
    }
  }

  /** No box on column `x` from row `y0` to `y1`. */
  clear(x: number, y0: number, y1: number): boolean {
    for (let y = y0; y <= y1; y++) if (this.walls.has(this.k(x, y))) return false;
    return true;
  }

  /** What a designed path costs: its length off its own bundle, its bends and what it crosses. Infinity where it may not run. */
  cost(pts: [number, number][], group: string, to: string, loop: boolean): number {
    let c = BEND * (pts.length - 2);
    for (let i = 0; i + 1 < pts.length; i++) {
      const axis = pts[i]![1] === pts[i + 1]![1] ? 0 : 1;
      for (const [x, y] of routeCells([pts[i]!, pts[i + 1]!])) {
        const key = this.k(x, y);
        if (x < 0 || y < 0 || this.walls.has(key)) return Infinity;
        const heads = this.heads.get(key);
        if (heads && !heads.some((h) => h.to === to && h.loop === loop)) return Infinity;
        const used = this.used.get(key) ?? [];
        const own = (u: { group: string; to: string; loop: boolean }) => u.group === group || (u.to === to && u.loop === loop);
        if (used.some((u) => u.axis === axis && !own(u))) return Infinity;
        if (used.some((u) => !own(u))) c += 2 * CROSS;
        if (!used.some(own)) c += 1;
        if (axis === 1 && (this.walls.has(this.k(x - 1, y)) || this.walls.has(this.k(x + 1, y)))) c += TOUCH;
      }
    }
    return c;
  }

  /**
   * The middle of a stretch of `r` that only its own output uses, with line showing on both sides of the
   * label: the first horizontal run, the only place for an `exit` label, or the longest. Null when there is
   * none long enough.
   */
  centreLabel(r: Route, text: string, group: string, where: 'exit' | 'first' | 'longest'): { x: number; y: number; text: string } | null {
    const w = textWidth(text);
    const free = (x: number, y: number) => {
      const key = this.k(x, y);
      if (this.labels.has(key) || this.heads.has(key) || this.walls.has(key)) return false;
      return (this.used.get(key) ?? []).every((u) => u.axis === 0 && u.group === group);
    };
    const runs: { x: number; y: number; len: number; first: boolean }[] = [];
    const pts = corners(r.points);
    for (let i = 0; i + 1 < pts.length; i++) {
      const [a, y] = pts[i]!;
      const [b, y1] = pts[i + 1]!;
      if (y !== y1) continue;
      let len = 0;
      for (let x = Math.min(a, b); x <= Math.max(a, b) + 1; x++) {
        if (x <= Math.max(a, b) && free(x, y)) len++;
        else {
          if (len) runs.push({ x: x - len, y, len, first: i === 0 });
          len = 0;
        }
      }
    }
    const fits = runs.filter((s) => s.len >= w + 1 && (where !== 'exit' || s.first)).sort((a, b) => b.len - a.len);
    const s = (where === 'longest' ? null : fits.find((q) => q.first)) ?? fits[0];
    return s ? { x: s.x + Math.floor((s.len - w + 1) / 2), y: s.y, text } : null;
  }

  /** Cost of stepping into (x, y) along `axis`; Infinity for walls. */
  private step(x: number, y: number, axis: number, group: string, to: string, loop: boolean): number {
    const key = this.k(x, y);
    if (this.walls.has(key)) return Infinity;
    let c = STEP;
    if (this.near.has(key)) c += NEAR_BOX;
    const lg = this.labels.get(key);
    if (lg !== undefined && lg !== group) c += OVER_LABEL;
    const hd = this.heads.get(key);
    if (hd && !hd.some((h) => h.to === to && h.loop === loop)) c += OVER_LABEL;
    for (const u of this.used.get(key) ?? []) {
      // One bundle: lines of one source port, or lines of one kind (forward or loop) converging on one target.
      if (u.group === group || (u.to === to && u.loop === loop)) continue;
      c += u.axis === axis ? ALONG : CROSS;
    }
    return c;
  }

  /**
   * Cheapest orthogonal path from `from` (leaving in from.dir, going straight for from.stub cells)
   * to `to` (arriving moving in to.dir). Null when no path exists inside the search window.
   */
  route(from: { x: number; y: number; dir: number; stub: number }, to: { x: number; y: number; dir: number }, group: string, target: string, loop: boolean, guide?: Guide, turnEarly = false): [number, number][] | null {
    if (this.walls.has(this.k(from.x, from.y)) || this.walls.has(this.k(to.x, to.y))) return null;
    // The stub: straight out of the box (it carries the port label), as long as it is clear.
    const path: [number, number][] = [[from.x, from.y]];
    let sx = from.x;
    let sy = from.y;
    for (let i = 0; i < from.stub; i++) {
      const nx = sx + DX[from.dir]!;
      const ny = sy + DY[from.dir]!;
      if (this.walls.has(this.k(nx, ny)) || (nx === to.x && ny === to.y)) break;
      sx = nx;
      sy = ny;
    }
    if (sx === to.x && sy === to.y && from.dir === to.dir) return [[from.x, from.y], [to.x, to.y]];
    const x0 = Math.max(0, Math.min(sx, to.x) - MARGIN);
    const x1 = Math.max(sx, to.x) + MARGIN;
    const y0 = 0;
    const y1 = Math.max(sy, to.y, guide?.lowest ?? 0) + MARGIN;
    const W = x1 - x0 + 1;
    const H = y1 - y0 + 1;
    const n = W * H * 4;
    const g = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const idx = (x: number, y: number, d: number) => ((y - y0) * W + (x - x0)) * 4 + d;
    const heap = new MinHeap();
    const hEst = (x: number, y: number) => (Math.abs(x - to.x) + Math.abs(y - to.y)) * STEP * H_WEIGHT;
    const s0 = idx(sx, sy, from.dir);
    g[s0] = 0;
    heap.push(hEst(sx, sy), s0);
    let goal = -1;
    let pops = 0;
    while (heap.size && pops++ < MAX_POPS) {
      const [f, cur] = heap.pop();
      const d = cur % 4;
      const cell = (cur - d) / 4;
      const x = (cell % W) + x0;
      const y = Math.floor(cell / W) + y0;
      if (f - hEst(x, y) > g[cur]!) continue; // stale entry
      if (x === to.x && y === to.y && d === to.dir) {
        goal = cur;
        break;
      }
      for (let nd = 0; nd < 4; nd++) {
        if ((d ^ 1) === nd) continue; // no reversing
        const nx = x + DX[nd]!;
        const ny = y + DY[nd]!;
        if (nx < x0 || nx > x1 || ny < y0 || ny > y1) continue;
        if (nx === to.x && ny === to.y && nd !== to.dir) continue; // the head is entered from behind only
        const c = this.step(nx, ny, nd >> 1, group, target, loop);
        if (c === Infinity) continue;
        const ng = g[cur]! + c + (nd === d ? 0 : BEND) + (turnEarly && nd >= 2 && nx === to.x - 1 ? 1 : 0) + (guide && nd < 2 && ny !== (guide.at(nx) ?? ny) ? OFF_LANE : 0);
        const ni = idx(nx, ny, nd);
        if (ng < g[ni]!) {
          g[ni] = ng;
          prev[ni] = cur;
          heap.push(ng + hEst(nx, ny), ni);
        }
      }
    }
    if (goal < 0) return null;
    const cells: [number, number][] = [];
    for (let c = goal; c >= 0; c = prev[c]!) {
      const cell = (c - (c % 4)) / 4;
      cells.push([(cell % W) + x0, Math.floor(cell / W) + y0]);
    }
    cells.reverse();
    // Keep the corners only.
    const all = sx === from.x && sy === from.y ? cells : [...path, ...cells];
    const pts: [number, number][] = [all[0]!];
    for (let i = 1; i + 1 < all.length; i++) {
      const [ax, ay] = all[i - 1]!;
      const [bx, by] = all[i]!;
      const [cx, cy] = all[i + 1]!;
      if ((ax === bx) !== (bx === cx) || (ay === by) !== (by === cy)) pts.push([bx, by]);
    }
    pts.push(all[all.length - 1]!);
    return pts;
  }

  /**
   * Where a route's label goes, always touching its own line: first on a stretch of one of its
   * horizontal runs that no other line shares or crosses (longest runs first); else on a free row
   * just above or below a run, overlapping it; else just beside a vertical run.
   */
  placeLabel(pts: [number, number][], text: string, group: string, to: string, loop: boolean): { x: number; y: number; text: string } {
    const w = textWidth(text);
    const runs: { x: number; y: number; len: number }[] = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      if (y0 === y1) runs.push({ x: Math.min(x0, x1), y: y0, len: Math.abs(x1 - x0) + 1 });
    }
    runs.sort((a, b) => b.len - a.len);
    const blocked = (key: number) => this.walls.has(key) || this.labels.has(key) || this.approach.has(key);
    const onLine = (x: number, y: number) => {
      for (let i = 0; i < w; i++) {
        const key = this.k(x + i, y);
        // Only this line's own bundle may share the stretch, and nothing may cross it.
        if (blocked(key) || (this.used.get(key) ?? []).some((u) => u.axis === 1 || (u.group !== group && !(u.to === to && u.loop === loop)))) return false;
      }
      return true;
    };
    for (const r of runs) for (let x = r.x + 1; x + w <= r.x + r.len - 1; x++) if (onLine(x, r.y)) return { x, y: r.y, text };
    const free = (x: number, y: number) => {
      if (y < 0 || x < 0) return false;
      for (let i = 0; i < w; i++) {
        const key = this.k(x + i, y);
        if (blocked(key) || this.used.has(key)) return false;
      }
      return true;
    };
    // Beside a run: overlapping it by at least two cells (or all of a shorter run), nearest its start first.
    const beside = (dy: number) => {
      for (const r of runs) {
        const need = Math.min(2, r.len, w);
        for (let x = r.x; x >= r.x - w + need; x--) if (free(x, r.y + dy)) return { x, y: r.y + dy, text };
        for (let x = r.x + 1; x <= r.x + r.len - need; x++) if (free(x, r.y + dy)) return { x, y: r.y + dy, text };
      }
      return null;
    };
    const near = beside(-1) ?? beside(1);
    if (near) return near;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      if (x0 !== x1) continue;
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) for (const x of [x0 + 2, x0 - w - 1]) if (free(x, y)) return { x, y, text };
    }
    for (const dy of [-2, 2]) {
      const far = beside(dy);
      if (far) return far;
    }
    // On its own line over other lines (never over a box or label), then further out.
    const over = (x: number, y: number) => {
      for (let i = 0; i < w; i++) if (blocked(this.k(x + i, y))) return false;
      return true;
    };
    for (const r of runs) for (let x = r.x + 1; x + w <= r.x + r.len; x++) if (over(x, r.y)) return { x, y: r.y, text };
    for (const dy of [-3, 3, -4, 4]) {
      const far = beside(dy);
      if (far) return far;
    }
    const r = runs[0];
    if (r) return { x: r.x + Math.min(2, Math.max(0, r.len - w)), y: r.y, text };
    const [px, py] = pts[0]!;
    return { x: px + 1, y: py + 1, text };
  }
}

/** Every cell an orthogonal polyline passes through. */
export function routeCells(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const n = Math.abs(x1 - x0) + Math.abs(y1 - y0);
    for (let s = i === 0 ? 0 : 1; s <= n; s++) out.push([x0 + Math.sign(x1 - x0) * s, y0 + Math.sign(y1 - y0) * s]);
  }
  return out;
}

/** Binary min-heap of (priority, value) pairs. */
class MinHeap {
  private readonly p: number[] = [];
  private readonly v: number[] = [];

  get size(): number {
    return this.p.length;
  }

  push(pri: number, val: number): void {
    const p = this.p;
    const v = this.v;
    let i = p.length;
    p.push(pri);
    v.push(val);
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (p[j]! <= pri) break;
      p[i] = p[j]!;
      v[i] = v[j]!;
      i = j;
    }
    p[i] = pri;
    v[i] = val;
  }

  pop(): [number, number] {
    const p = this.p;
    const v = this.v;
    const top: [number, number] = [p[0]!, v[0]!];
    const lp = p.pop()!;
    const lv = v.pop()!;
    if (p.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= p.length) break;
        const r = l + 1;
        const c = r < p.length && p[r]! < p[l]! ? r : l;
        if (p[c]! >= lp) break;
        p[i] = p[c]!;
        v[i] = v[c]!;
        i = c;
      }
      p[i] = lp;
      v[i] = lv;
    }
    return top;
  }
}

const U = 1;
const D = 2;
const L = 4;
const R = 8;

const GLYPHS: Record<LineStyle, Record<number, string>> = {
  solid: { [L | R]: '─', [U | D]: '│', [D | R]: '╭', [D | L]: '╮', [U | R]: '╰', [U | L]: '╯', [U | D | R]: '├', [U | D | L]: '┤', [L | R | D]: '┬', [L | R | U]: '┴', [U | D | L | R]: '┼', [U]: '│', [D]: '│', [L]: '─', [R]: '─' },
  dashed: { [L | R]: '╌', [U | D]: '╎', [D | R]: '╭', [D | L]: '╮', [U | R]: '╰', [U | L]: '╯', [U | D | R]: '├', [U | D | L]: '┤', [L | R | D]: '┬', [L | R | U]: '┴', [U | D | L | R]: '┼', [U]: '╎', [D]: '╎', [L]: '╌', [R]: '╌' },
  dotted: { [L | R]: '┄', [U | D]: '┆', [D | R]: '╭', [D | L]: '╮', [U | R]: '╰', [U | L]: '╯', [U | D | R]: '├', [U | D | L]: '┤', [L | R | D]: '┬', [L | R | U]: '┴', [U | D | L | R]: '┼', [U]: '┆', [D]: '┆', [L]: '┄', [R]: '┄' },
};

/** Accumulates line bits per cell, then yields box-drawing glyphs. A cell several lines share has the key of the heaviest. */
export class LineGrid {
  private bits = new Map<string, { b: number; style: LineStyle; key: string; weight: number }>();
  private static rank: Record<LineStyle, number> = { solid: 3, dashed: 2, dotted: 1 };

  add(route: Pick<Route, 'points' | 'style'>, key: string, weight = 0): void {
    const pts = route.points;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      if (y0 === y1) {
        const [a, b] = x0 < x1 ? [x0, x1] : [x1, x0];
        for (let x = a; x <= b; x++) this.mark(x, y0, (x > a ? L : 0) | (x < b ? R : 0), route.style, key, weight);
      } else {
        const [a, b] = y0 < y1 ? [y0, y1] : [y1, y0];
        for (let y = a; y <= b; y++) this.mark(x0, y, (y > a ? U : 0) | (y < b ? D : 0), route.style, key, weight);
      }
    }
  }

  private mark(x: number, y: number, b: number, style: LineStyle, key: string, weight: number): void {
    const k = `${x},${y}`;
    const cur = this.bits.get(k);
    if (!cur) this.bits.set(k, { b, style, key, weight });
    else this.bits.set(k, { b: cur.b | b, style: LineGrid.rank[style] > LineGrid.rank[cur.style] ? style : cur.style, ...(weight > cur.weight ? { key, weight } : { key: cur.key, weight: cur.weight }) });
  }

  *cells(): Generator<{ x: number; y: number; ch: string; key: string }> {
    for (const [k, v] of this.bits) {
      const [x, y] = k.split(',').map(Number) as [number, number];
      const ch = GLYPHS[v.style][v.b] ?? (v.b & (U | D) ? GLYPHS[v.style][U | D]! : GLYPHS[v.style][L | R]!);
      yield { x, y, ch, key: v.key };
    }
  }
}

export function extent(boxes: Map<string, Box>, routes: Route[]): { w: number; h: number } {
  let w = 0;
  let h = 0;
  for (const b of boxes.values()) {
    w = Math.max(w, b.x + b.w + 2);
    h = Math.max(h, b.y + b.h + 1);
  }
  for (const r of routes) {
    for (const [x, y] of r.points) {
      w = Math.max(w, x + 2);
      h = Math.max(h, y + 2);
    }
    // A label may be longer than its line (a loop of one box to itself).
    if (r.label) {
      w = Math.max(w, r.label.x + textWidth(r.label.text) + 1);
      h = Math.max(h, r.label.y + 2);
    }
  }
  return { w, h };
}
