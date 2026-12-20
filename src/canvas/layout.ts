/**
 * Cells-tier geometry: node boxes from `ui.x/ui.y` (8 px per column, 20 px per row) or, when a
 * workflow has no positions, a topological-rank auto layout; orthogonal edge routes on a line-bit grid.
 */
import { textWidth } from './buffer.ts';

export interface LNode {
  id: string;
  type: string;
  label: string;
  ui?: { x?: number; y?: number } | null;
}

export interface LEdge {
  id: string;
  from: string;
  port: string;
  to: string;
  loop: boolean;
  on_exhausted?: string | null;
  /** A loop's label text when it differs from ` port ↺ ` (the router keeps that much room clear). */
  text?: string;
}

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type LineStyle = 'solid' | 'dashed' | 'dotted';

export interface Route {
  edge: LEdge;
  style: LineStyle;
  /** Cells as [x, y] polyline vertices (orthogonal). */
  points: [number, number][];
  /** Arrow head position and glyph. */
  head: { x: number; y: number; ch: string };
  label: { x: number; y: number; text: string } | null;
}

const PX_PER_COL = 8;
const PX_PER_ROW = 20;

export function boxSize(n: LNode): { w: number; h: number } {
  const len = textWidth(n.label);
  if (n.type === 'start' || n.type === 'end' || n.type === 'join') return { w: Math.max(9, Math.min(20, len + 6)), h: 3 };
  return { w: Math.max(14, Math.min(22, len + 5)), h: 4 };
}

/** Longest-path ranks over non-loop edges (stable for cycles by ignoring loop edges). */
export function ranks(nodes: LNode[], edges: LEdge[]): Map<string, number> {
  const fwd = edges.filter((e) => !e.loop);
  const rank = new Map(nodes.map((n) => [n.id, 0]));
  for (let i = 0; i < nodes.length; i++) {
    let changed = false;
    for (const e of fwd) {
      const r = (rank.get(e.from) ?? 0) + 1;
      if (r > (rank.get(e.to) ?? 0)) {
        rank.set(e.to, r);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return rank;
}

export function layoutBoxes(nodes: LNode[], edges: LEdge[]): Map<string, Box> {
  const boxes = new Map<string, Box>();
  const positioned = nodes.every((n) => typeof n.ui?.x === 'number' && typeof n.ui?.y === 'number');
  if (positioned) {
    for (const n of nodes) {
      const { w, h } = boxSize(n);
      boxes.set(n.id, { id: n.id, x: Math.max(1, Math.round(n.ui!.x! / PX_PER_COL)), y: Math.max(1, Math.round(n.ui!.y! / PX_PER_ROW)), w, h });
    }
    return boxes;
  }
  const rank = ranks(nodes, edges);
  const byRank = new Map<number, LNode[]>();
  for (const n of nodes) byRank.set(rank.get(n.id)!, [...(byRank.get(rank.get(n.id)!) ?? []), n]);
  const colW = 26;
  for (const [r, list] of [...byRank.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((n, i) => {
      const { w, h } = boxSize(n);
      boxes.set(n.id, { id: n.id, x: 2 + r * colW + Math.floor((colW - 4 - w) / 2), y: 2 + i * 7 + (h === 3 ? 0 : 0), w, h });
    });
  }
  return boxes;
}

function midY(b: Box): number {
  return b.y + Math.floor(b.h / 2);
}

function midX(b: Box): number {
  return b.x + Math.floor(b.w / 2);
}

/**
 * Orthogonal routes, found by a cost search on the cell grid: forward edges leave a box's right side
 * (one row per port, the port label on a stub just outside) and enter the target's left side; loops
 * leave the source's bottom and enter the target's bottom (dashed). Routes never pass through a box;
 * crossing a label, running along another edge, and bends all cost extra, so the search picks the
 * clearest path. Edges that share a source port or a target may share cells (drawn as one bundle).
 */
export function routeEdges(edges: LEdge[], boxes: Map<string, Box>, multiPort: Set<string>): Route[] {
  const grid = new RouteGrid(boxes);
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
  // Edges that share a source port share one label (on the first of them) and one exit stub.
  const labelled = new Set<string>();
  const stubs = new Map<string, number>();
  // The nearest arrow head to the right of each group's exit: a stub ends at least one cell before it.
  const nearestTx = new Map<string, number>();
  for (const e of live) if (!e.loop) {
    const a = boxes.get(e.from)!;
    const tx = boxes.get(e.to)!.x - 1;
    const group = `${e.from}.${e.port}`;
    if (tx > a.x + a.w) nearestTx.set(group, Math.min(nearestTx.get(group) ?? Infinity, tx));
  }
  const forward = live.filter((e) => !e.loop).map((e) => {
    const a = boxes.get(e.from)!;
    const group = `${e.from}.${e.port}`;
    const text = multiPort.has(e.from) && !labelled.has(group) ? e.port : null;
    if (text) labelled.add(group);
    const sx = a.x + a.w;
    const sy = exitRow(e);
    // The label sits on the exit row, right of the box, when that row is clear (no box, label or arrow
    // approach under it); otherwise beside the route. The line runs straight under it, but stops a cell
    // short of the nearest arrow head so it can turn there without overshooting: when the gap is
    // narrower than the label, the line turns away from under the label's tail.
    const onStub = !!text && grid.clearRun(sx, sy, textWidth(text) + 1);
    if (text && onStub) stubs.set(group, Math.max(1, Math.min(textWidth(text), (nearestTx.get(group) ?? Infinity) - 1 - sx)));
    const label = text && onStub ? { x: sx + 1, y: sy, text } : null;
    // Reserved at once (so a second port on the same row cannot stack its label on this one) and
    // before routing (so no route is drawn through it).
    grid.reserveLabel(label, group);
    return { e, group, sx, sy, text, label };
  });

  // Loop attachments along box bottoms: exits and entries spread out, ordered by the far end's x.
  const loops = live.filter((e) => e.loop);
  const bottomX = new Map<string, number>(); // `${edge index}:s|t` -> x
  const attach = new Map<string, { key: string; far: number }[]>();
  loops.forEach((e, i) => {
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    attach.set(e.from, [...(attach.get(e.from) ?? []), { key: `${i}:s`, far: midX(b) }]);
    attach.set(e.to, [...(attach.get(e.to) ?? []), { key: `${i}:t`, far: midX(a) }]);
  });
  for (const [id, list] of attach) {
    const b = boxes.get(id)!;
    list.sort((p, q) => p.far - q.far || (p.key < q.key ? -1 : 1));
    const inner = Math.max(1, b.w - 2);
    const step = list.length > 1 ? Math.max(1, Math.min(3, Math.floor((inner - 1) / (list.length - 1)))) : 0;
    const x0 = b.x + 1 + Math.max(0, Math.floor((inner - step * (list.length - 1)) / 2));
    list.forEach((p, k) => bottomX.set(p.key, Math.min(b.x + b.w - 2, x0 + k * step)));
  }

  // Arrow heads: other lines keep off them (a line through a head reads as entering that box).
  for (const e of live) {
    const b = boxes.get(e.to)!;
    if (!e.loop) grid.reserveHead(b.x - 1, midY(b), e.to, false);
  }
  loops.forEach((e, i) => grid.reserveHead(bottomX.get(`${i}:t`)!, boxes.get(e.to)!.y + boxes.get(e.to)!.h, e.to, true));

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
    out.set(f.e, { edge: f.e, style: f.e.on_exhausted ? 'dotted' : 'solid', points: pts, head: { x: tx, y: ty, ch: '▶' }, label: f.label });
  }
  // Port labels with no room on their stub go beside their line now, before loops are routed round them.
  for (const f of forward) if (f.text && !f.label) {
    const r = out.get(f.e)!;
    r.label = grid.placeLabel(r.points, f.text, f.group, f.e.to, false);
    grid.reserveLabel(r.label, f.group);
  }
  loops.forEach((e, i) => {
    const a = boxes.get(e.from)!;
    const b = boxes.get(e.to)!;
    const sx = bottomX.get(`${i}:s`)!;
    const tx = bottomX.get(`${i}:t`)!;
    const group = `${e.from}.${e.port}`;
    const pts = grid.route({ x: sx, y: a.y + a.h, dir: D_, stub: 1 }, { x: tx, y: b.y + b.h, dir: U_ }, group, e.to, true) ?? fallbackLoop(sx, tx, a, b, boxes);
    grid.claim(pts, group, e.to, true);
    out.set(e, { edge: e, style: 'dashed', points: pts, head: { x: tx, y: b.y + b.h, ch: '▲' }, label: null });
  });
  // Loop labels last, once every line is known.
  // Every loop gets its own label, unless its line already runs under the same text (a bundle of one port).
  const placed: { x: number; y: number; text: string }[] = [];
  for (const e of loops) {
    const r = out.get(e)!;
    const group = `${e.from}.${e.port}`;
    const text = e.text ?? ` ${e.port} ↺ `;
    const cells = routeCells(r.points);
    if (placed.some((l) => l.text === text && cells.some(([x, y]) => y === l.y && x >= l.x && x < l.x + textWidth(l.text)))) continue;
    r.label = grid.placeLabel(r.points, text, group, e.to, true);
    grid.reserveLabel(r.label, group);
    placed.push(r.label);
  }
  return live.map((e) => out.get(e)!);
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
const CROSS = 4; // crossing another edge at right angles
const ALONG = 24; // sharing cells with an unrelated edge in the same direction
const OVER_LABEL = 400; // drawing through a label (all but forbidden)
const MARGIN = 16; // search window around the two endpoints, in cells
const H_WEIGHT = 1.5; // greedier than admissible A*: near-best routes, far fewer cells explored
const MAX_POPS = 60_000; // search budget per edge; past it the edge takes the fixed-shape fallback

const DX = [1, -1, 0, 0];
const DY = [0, 0, 1, -1];
const R_ = 0;
const D_ = 2;
const U_ = 3;

/** Occupancy of the scene grid: boxes (walls), labels, and the cells earlier routes claimed. */
class RouteGrid {
  private readonly walls = new Set<number>();
  private readonly near = new Set<number>();
  /** The three cells left of each box's arrow head (every line into the box passes there): never under a label. */
  private readonly approach = new Set<number>();
  /** Arrow-head cells -> the box (and kind) they point into. */
  private readonly heads = new Map<number, { to: string; loop: boolean }[]>();
  /** label cell -> the source group whose label it is (that group's own lines may run under it). */
  private readonly labels = new Map<number, string>();
  /** cell -> claims: axis (0 horizontal, 1 vertical), source group, target, loop or forward. */
  private readonly used = new Map<number, { axis: number; group: string; to: string; loop: boolean }[]>();

  constructor(boxes: Map<string, Box>) {
    for (const b of boxes.values()) {
      for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) this.walls.add(this.k(x, y));
      for (let y = b.y - 1; y <= b.y + b.h; y++) for (let x = b.x - 1; x <= b.x + b.w; x++) this.near.add(this.k(x, y));
      for (let x = b.x - 3; x < b.x; x++) this.approach.add(this.k(x, midY(b)));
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

  /** Cost of stepping into (x, y) along `axis`; Infinity for walls. */
  private cost(x: number, y: number, axis: number, group: string, to: string, loop: boolean): number {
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
  route(from: { x: number; y: number; dir: number; stub: number }, to: { x: number; y: number; dir: number }, group: string, target: string, loop: boolean): [number, number][] | null {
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
    const y1 = Math.max(sy, to.y) + MARGIN;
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
        const c = this.cost(nx, ny, nd >> 1, group, target, loop);
        if (c === Infinity) continue;
        const ng = g[cur]! + c + (nd === d ? 0 : BEND);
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

/** Accumulates line bits per cell, then yields box-drawing glyphs. */
export class LineGrid {
  private bits = new Map<string, { b: number; style: LineStyle; key: string }>();
  private static rank: Record<LineStyle, number> = { solid: 3, dashed: 2, dotted: 1 };

  add(route: Route, key: string): void {
    const pts = route.points;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      if (y0 === y1) {
        const [a, b] = x0 < x1 ? [x0, x1] : [x1, x0];
        for (let x = a; x <= b; x++) this.mark(x, y0, (x > a ? L : 0) | (x < b ? R : 0), route.style, key);
      } else {
        const [a, b] = y0 < y1 ? [y0, y1] : [y1, y0];
        for (let y = a; y <= b; y++) this.mark(x0, y, (y > a ? U : 0) | (y < b ? D : 0), route.style, key);
      }
    }
  }

  private mark(x: number, y: number, b: number, style: LineStyle, key: string): void {
    const k = `${x},${y}`;
    const cur = this.bits.get(k);
    if (!cur) this.bits.set(k, { b, style, key });
    else this.bits.set(k, { b: cur.b | b, style: LineGrid.rank[style] > LineGrid.rank[cur.style] ? style : cur.style, key: cur.key });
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
  for (const r of routes) for (const [x, y] of r.points) {
    w = Math.max(w, x + 2);
    h = Math.max(h, y + 2);
  }
  return { w, h };
}
