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

/** Orthogonal routes: forward edges leave right and enter left; loops go under both boxes. */
export function routeEdges(edges: LEdge[], boxes: Map<string, Box>, multiPort: Set<string>): Route[] {
  const routes: Route[] = [];
  let loopLane = 0;
  const bottom = Math.max(0, ...[...boxes.values()].map((b) => b.y + b.h));
  // Spread several edges leaving the same box across its right side.
  const outCount = new Map<string, number>();
  const outIdx = new Map<string, number>();
  for (const e of edges) if (!e.loop) outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1);
  for (const e of edges) {
    const a = boxes.get(e.from);
    const b = boxes.get(e.to);
    if (!a || !b) continue;
    const label = multiPort.has(e.from) ? e.port : null;
    if (e.loop) {
      const lane = bottom + 1 + loopLane++;
      const sx = midX(a);
      const tx = midX(b) + (sx === midX(b) ? 1 : 0);
      const pts: [number, number][] = [
        [sx, a.y + a.h],
        [sx, lane],
        [tx, lane],
        [tx, b.y + b.h],
      ];
      routes.push({ edge: e, style: 'dashed', points: pts, head: { x: tx, y: b.y + b.h, ch: '▲' }, label: { x: Math.min(sx, tx) + 2, y: lane, text: ` ${label ?? e.port} ↺ ` } });
      continue;
    }
    const k = outIdx.get(e.from) ?? 0;
    outIdx.set(e.from, k + 1);
    const n = outCount.get(e.from) ?? 1;
    const sy = n > 1 ? Math.min(a.y + a.h - 1, a.y + 1 + k) : midY(a);
    const sx = a.x + a.w;
    const tx = b.x - 1;
    const ty = midY(b);
    const style: LineStyle = e.on_exhausted ? 'dotted' : 'solid';
    let pts: [number, number][];
    if (tx > sx + 1) {
      if (sy === ty) pts = [[sx, sy], [tx, ty]];
      else {
        const mx = sx + Math.max(1, Math.floor((tx - sx) / 2));
        pts = [[sx, sy], [mx, sy], [mx, ty], [tx, ty]];
      }
    } else {
      // Target is left of (or overlapping) the source: go around above both boxes.
      const top = Math.max(0, Math.min(a.y, b.y) - 1);
      pts = [[sx, sy], [sx + 1, sy], [sx + 1, top], [b.x - 2, top], [b.x - 2, ty], [tx, ty]];
    }
    routes.push({ edge: e, style, points: pts, head: { x: tx, y: ty, ch: '▶' }, label: label ? { x: sx + 1, y: sy, text: label } : null });
  }
  return routes;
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
