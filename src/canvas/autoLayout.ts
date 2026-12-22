/**
 * The structured layout engine: one adaptive rank layout for the live monitor and the editor.
 *
 * Boxes are derived from the graph every time a scene is built and are never written to the workflow
 * file, so opening a canvas or resizing its terminal cannot change it. A file whose nodes all carry
 * `ui.x`/`ui.y` is a legacy manual layout and keeps its coordinates (see `layoutBoxes` in layout.ts).
 */
import { textWidth } from './buffer.ts';

export interface LNode {
  id: string;
  type: string;
  label: string;
  /** `x`/`y`: legacy manual position. `order`: this node's place among the reordered nodes of its rank. */
  ui?: { x?: number; y?: number; order?: number } | null;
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

/** Legacy manual coordinates: 8 px per column, 20 px per row. */
export const PX_PER_COL = 8;
export const PX_PER_ROW = 20;

/** Density of a structured layout; `layoutMode` picks the roomiest one that fits the terminal. */
export type LayoutMode = 'wide' | 'compact' | 'narrow';
export const LAYOUT_MODES: readonly LayoutMode[] = ['wide', 'compact', 'narrow'];

interface Density {
  /** Cells between two ranks when no port label needs more. */
  gap: number;
  /** Free rows between two stacked boxes. */
  rowGap: number;
  maxLabelBox: number;
}

const DENSITY: Record<LayoutMode, Density> = {
  wide: { gap: 4, rowGap: 2, maxLabelBox: 22 },
  compact: { gap: 3, rowGap: 1, maxLabelBox: 22 },
  narrow: { gap: 3, rowGap: 1, maxLabelBox: 16 },
};

const isTerminalType = (type: string) => type === 'start' || type === 'end' || type === 'join';

/** A node's box. `ports`: how many labelled exits its right side carries (each needs its own row). */
export function boxSize(n: LNode, ports = 1, maxW = 22): { w: number; h: number } {
  const len = textWidth(n.label);
  if (isTerminalType(n.type)) return { w: Math.max(9, Math.min(maxW, len + 5)), h: 3 };
  return { w: Math.max(14, Math.min(maxW, len + 5)), h: Math.max(4, ports + 2) };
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

/** True when every node carries legacy coordinates. */
export function isManualLayout(nodes: readonly { ui?: unknown }[]): boolean {
  return (
    nodes.length > 0 &&
    nodes.every((n) => {
      const ui = n.ui as { x?: unknown; y?: unknown } | null | undefined;
      return typeof ui?.x === 'number' && typeof ui?.y === 'number';
    })
  );
}

/** An item of a rank: a node, or the corridor a line to `to` needs through a rank it skips. */
interface Item {
  id: string;
  rank: number;
  w: number;
  h: number;
  /** Free rows to keep below it. */
  below: number;
  order: number | null;
  corridor: boolean;
  /** Corridors: the node their lines go to. */
  target?: string;
  y: number;
}

interface Link {
  from: Item;
  to: Item;
  /** Place of the source port among the source's ports, 0..1 (parallel ports leave top to bottom). */
  at: number;
  port: string;
  /** Row its line leaves the source on, from the source's top. */
  row: number;
}

/** Free row a line to `to` runs along while it passes a rank it skips (columns x0..x1). */
export interface Corridor {
  to: string;
  x0: number;
  x1: number;
  y: number;
}

export interface StructuredLayout {
  mode: LayoutMode;
  boxes: Map<string, Box>;
  /** Rank of each node of the main graph (loose nodes are not in it): what sibling reordering works on. */
  rank: Map<string, number>;
  /** Each node's forward ports, top to bottom (the order of their exit rows). */
  ports: Map<string, string[]>;
  corridors: Corridor[];
}

/**
 * Lay the graph out in the roomiest mode that fits `cols`. When none fits (long workflows scroll), a
 * terminal under 100 columns gets `narrow` and any other `compact`. Without `cols`: `compact`.
 */
export function structuredLayout(nodes: LNode[], edges: LEdge[], cols?: number): StructuredLayout {
  if (cols === undefined) return layoutIn('compact', nodes, edges);
  let last: StructuredLayout | null = null;
  for (const mode of LAYOUT_MODES) {
    last = layoutIn(mode, nodes, edges);
    if (Math.max(0, ...[...last.boxes.values()].map((b) => b.x + b.w)) + 1 <= cols) return last;
  }
  return cols < 100 && last ? last : layoutIn('compact', nodes, edges);
}

export function layoutIn(mode: LayoutMode, nodes: LNode[], edges: LEdge[]): StructuredLayout {
  const live = edges.filter((e) => nodes.some((n) => n.id === e.from) && nodes.some((n) => n.id === e.to));
  const parts = components(nodes, live);
  const boxes = new Map<string, Box>();
  let rank = new Map<string, number>();
  const ports = new Map<string, string[]>();
  const corridors: Corridor[] = [];
  let top = 1;
  parts.forEach((part, i) => {
    const ids = new Set(part.map((n) => n.id));
    const r = layoutComponent(mode, part, live.filter((e) => ids.has(e.from)));
    if (i === 0) rank = r.rank;
    for (const [id, list] of r.ports) ports.set(id, list);
    for (const c of r.corridors) corridors.push({ ...c, y: c.y - Math.min(...[...r.boxes.values()].map((b) => b.y)) + top });
    const y0 = Math.min(...[...r.boxes.values()].map((b) => b.y));
    for (const b of r.boxes.values()) boxes.set(b.id, { ...b, y: b.y - y0 + top });
    top = Math.max(...[...boxes.values()].map((b) => b.y + b.h)) + r.loopRows + 2;
  });
  return { mode, boxes, rank, ports, corridors };
}

/**
 * Connected parts, the one with `start` first; nodes not wired to it yet go in rows below. An end with
 * no edges at all stays with the main part, so a new workflow reads start … done.
 */
function components(nodes: LNode[], edges: LEdge[]): LNode[][] {
  const root = new Map(nodes.map((n) => [n.id, n.id]));
  const find = (x: string): string => {
    let r = x;
    while (root.get(r) !== r) r = root.get(r)!;
    return r;
  };
  for (const e of edges) root.set(find(e.to), find(e.from));
  const start = nodes.find((n) => n.type === 'start') ?? nodes[0];
  if (!start) return [];
  const wired = new Set(edges.flatMap((e) => [e.from, e.to]));
  for (const n of nodes) if (n.type === 'end' && !wired.has(n.id)) root.set(find(n.id), find(start.id));
  const parts = new Map<string, LNode[]>([[find(start.id), []]]);
  for (const n of nodes) {
    const r = find(n.id);
    parts.set(r, [...(parts.get(r) ?? []), n]);
  }
  return [...parts.values()];
}

function layoutComponent(mode: LayoutMode, nodes: LNode[], edges: LEdge[]): Omit<StructuredLayout, 'mode'> & { loopRows: number } {
  const d = DENSITY[mode];
  const fwd = acyclic(edges.filter((e) => !e.loop));
  const loops = edges.filter((e) => e.loop);
  const rank = ranks(nodes, fwd);
  settleSources(nodes, fwd, rank);

  const ports = new Map<string, string[]>();
  for (const e of fwd) {
    const list = ports.get(e.from) ?? [];
    if (!list.includes(e.port)) list.push(e.port);
    ports.set(e.from, list);
  }
  const labelled = new Set([...new Set(edges.map((e) => e.from))].filter((id) => new Set(edges.filter((e) => e.from === id).map((e) => e.port)).size > 1));

  // Rows a box keeps free below it: its loop lines and arrow heads attach to its bottom.
  const loopRows = (id: string) => {
    const out = new Set(loops.filter((e) => e.from === id).map((e) => e.port)).size;
    const into = loops.some((e) => e.to === id) ? 1 : 0;
    return out + into ? 1 + Math.min(3, out + into) : 0;
  };
  const items = new Map<string, Item>();
  for (const n of nodes) {
    const { w, h } = boxSize(n, ports.get(n.id)?.length ?? 1, d.maxLabelBox);
    const order = typeof n.ui?.order === 'number' ? n.ui.order : null;
    items.set(n.id, { id: n.id, rank: rank.get(n.id)!, w, h, below: d.rowGap + loopRows(n.id), order, corridor: false, y: 0 });
  }

  // Lines that skip ranks get a corridor in each (lines to one target share it).
  const links: Link[] = [];
  const linked = new Set<string>();
  for (const e of fwd) {
    const a = items.get(e.from)!;
    const b = items.get(e.to)!;
    const list = ports.get(e.from)!;
    let from = a;
    let at = (list.indexOf(e.port) + 1) / (list.length + 1);
    for (let r = a.rank + 1; r <= b.rank; r++) {
      const id = r === b.rank ? b.id : `→${b.id}@${r}`;
      const to: Item = items.get(id) ?? { id, target: b.id, rank: r, w: 0, h: 1, below: 1, order: null, corridor: true, y: 0 };
      items.set(id, to);
      const key = `${from.id}|${from === a ? e.port : ''}|${id}`;
      if (!linked.has(key)) links.push({ from, to, at, port: from === a ? e.port : '', row: 0 });
      linked.add(key);
      from = to;
      at = 0.5;
    }
  }

  const cols: Item[][] = [];
  for (const it of items.values()) (cols[it.rank] ??= []).push(it);
  for (let r = 0; r < cols.length; r++) cols[r] ??= [];
  orderRanks(cols, links);
  // Exit rows follow the targets' order, so lines leaving one box do not cross.
  const pos = new Map(cols.flatMap((c) => c.map((it, i) => [it, i] as const)));
  for (const [id, list] of ports) {
    const at = (p: string) => {
      const to = links.filter((l) => l.from.id === id && l.port === p).map((l) => pos.get(l.to)!);
      return to.length ? to.reduce((a, b) => a + b, 0) / to.length : 0;
    };
    const key = new Map(list.map((p, i) => [p, [at(p), i] as const]));
    list.sort((a, b) => key.get(a)![0] - key.get(b)![0] || key.get(a)![1] - key.get(b)![1]);
  }
  for (const l of links) {
    const list = ports.get(l.from.id) ?? [];
    l.row = l.from.corridor || list.length < 2 ? Math.floor(l.from.h / 2) : 1 + list.indexOf(l.port);
  }
  placeRows(cols, links);

  const boxes = new Map<string, Box>();
  const corridors: Corridor[] = [];
  let x = 2;
  cols.forEach((col, r) => {
    const w = Math.max(0, ...col.map((it) => it.w));
    let gap = d.gap;
    for (const it of col) {
      if (it.corridor) {
        corridors.push({ to: it.target!, x0: x, x1: x + w - 1, y: it.y });
        continue;
      }
      const bx = x + Math.floor((w - it.w) / 2);
      boxes.set(it.id, { id: it.id, x: bx, y: it.y, w: it.w, h: it.h });
      // A port label rides its line just outside the box: the label, a turn, and the arrow approach.
      if (labelled.has(it.id)) for (const p of ports.get(it.id) ?? []) gap = Math.max(gap, bx + it.w + textWidth(p) + 3 - (x + w));
    }
    gap = Math.max(gap, turnColumns(links.filter((l) => l.from.rank === r)) + 2);
    x += w + gap;
  });
  return { boxes, rank, ports, corridors, loopRows: new Set(loops.map((e) => `${e.from}.${e.port}`)).size };
}

/**
 * The forward edges without those that would close a cycle (only an invalid document has them; ranks
 * over a cycle would grow without bound). Exhaustion routes are the first to go.
 */
function acyclic(fwd: LEdge[]): LEdge[] {
  const succ = new Map<string, string[]>();
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(succ.get(id) ?? []));
    }
    return false;
  };
  const kept = new Set<LEdge>();
  for (const e of [...fwd.filter((x) => !x.on_exhausted), ...fwd.filter((x) => x.on_exhausted)]) {
    if (reaches(e.to, e.from)) continue;
    kept.add(e);
    succ.set(e.from, [...(succ.get(e.from) ?? []), e.to]);
  }
  return fwd.filter((e) => kept.has(e));
}

/** A node nothing leads to (except start) sits just before what it leads to; an unwired end goes last. */
function settleSources(nodes: LNode[], fwd: LEdge[], rank: Map<string, number>): void {
  const last = Math.max(0, ...rank.values());
  for (const n of nodes) {
    if (n.type === 'start' || fwd.some((e) => e.to === n.id)) continue;
    const next = fwd.filter((e) => e.from === n.id).map((e) => rank.get(e.to)!);
    if (next.length) rank.set(n.id, Math.max(0, Math.min(...next) - 1));
    else if (n.type === 'end') rank.set(n.id, Math.max(1, last));
  }
}

/** Vertical tracks a gap needs: lines from different exits that turn there must not share a column. */
function turnColumns(links: Link[]): number {
  const turning = new Set<string>();
  for (const l of links) {
    if (l.from.y + l.row !== entryRow(l.to)) turning.add(`${l.from.id}.${l.port}`);
  }
  return Math.min(4, turning.size);
}

/** The row lines enter a box on. */
const entryRow = (it: Item) => it.y + Math.floor(it.h / 2);

function crossings(cols: Item[][], links: Link[]): number {
  const pos = new Map(cols.flatMap((c) => c.map((it, i) => [it, i] as const)));
  let n = 0;
  for (let i = 0; i < links.length; i++)
    for (let j = i + 1; j < links.length; j++) {
      const a = links[i]!;
      const b = links[j]!;
      if (a.from.rank !== b.from.rank) continue;
      const s = pos.get(a.from)! + a.at - (pos.get(b.from)! + b.at);
      const t = pos.get(a.to)! - pos.get(b.to)!;
      if (s * t < 0) n++;
    }
  return n;
}

/**
 * Order each rank: by document order, then under its parents, then by barycentre sweeps that are kept
 * only when they remove a crossing. Siblings (nodes fed by the same outputs) always stay in document
 * order, so an edit elsewhere never shuffles them; nodes the user reordered (`ui.order`) keep that
 * order among themselves.
 */
function orderRanks(cols: Item[][], links: Link[]): void {
  const doc = new Map(cols.flatMap((c) => c.map((it, i) => [it, i] as const)));
  const feeds = new Map<Item, string>();
  for (const it of cols.flat())
    if (!it.corridor) feeds.set(it, links.filter((l) => l.to === it).map((l) => `${l.from.id}.${l.port}`).sort().join('|'));
  /** `col` with the members of a group back in `by` order, on the places the group holds. */
  const refill = (col: Item[], member: (it: Item) => boolean, by: (it: Item) => number) => {
    const group = col.filter(member).sort((a, b) => by(a) - by(b));
    return col.map((it) => (member(it) ? group.shift()! : it));
  };
  const pin = (col: Item[]) => {
    let out = col;
    for (const f of new Set(col.flatMap((it) => feeds.get(it) || []))) out = refill(out, (it) => feeds.get(it) === f, (it) => doc.get(it)!);
    return refill(out, (it) => it.order !== null, (it) => it.order!);
  };
  const sweep = (from: Item[][], down: boolean): Item[][] => {
    const next = from.map((c) => [...c]);
    const pos = new Map(next.flatMap((c) => c.map((it, i) => [it, i] as const)));
    for (let k = 1; k < next.length; k++) {
      const r = down ? k : next.length - 1 - k;
      const key = new Map(
        next[r]!.map((it) => {
          const near = links.filter((l) => (down ? l.to : l.from) === it).map((l) => (down ? pos.get(l.from)! + l.at : pos.get(l.to)!));
          return [it, near.length ? near.reduce((a, b) => a + b, 0) / near.length : pos.get(it)!];
        }),
      );
      next[r] = pin([...next[r]!].sort((a, b) => key.get(a)! - key.get(b)! || pos.get(a)! - pos.get(b)!));
      next[r]!.forEach((it, i) => pos.set(it, i));
    }
    return next;
  };
  let best = sweep(cols.map(pin), true);
  let least = crossings(best, links);
  let cur = best;
  for (let i = 0; i < 6 && least > 0; i++) {
    cur = sweep(cur, i % 2 === 1);
    const n = crossings(cur, links);
    if (n < least) {
      best = cur;
      least = n;
    }
  }
  best.forEach((c, r) => (cols[r] = c));
}

/** Rows: each item as near the middle of what it connects to as its rank's order and gaps allow. */
function placeRows(cols: Item[][], links: Link[]): void {
  for (const col of cols) {
    let y = 0;
    for (const it of col) {
      it.y = y;
      y += it.h + it.below;
    }
  }
  const settle = (col: Item[], side: 'from' | 'to' | 'both') => {
    const want = col.map((it) => {
      const near: number[] = [];
      for (const l of links) {
        if (side !== 'to' && l.to === it) near.push(l.from.y + l.row - Math.floor(it.h / 2));
        if (side !== 'from' && l.from === it) near.push(entryRow(l.to) - l.row);
      }
      return near.length ? (Math.min(...near) + Math.max(...near)) / 2 : null;
    });
    // Pool adjacent items that would overlap and move each pool to its members' mean wish.
    const pools: { items: { it: Item; off: number }[]; sum: number; n: number; size: number }[] = [];
    col.forEach((it, i) => {
      const w = want[i];
      let pool = { items: [{ it, off: 0 }], sum: w ?? 0, n: w === null || w === undefined ? 0 : 1, size: it.h + it.below };
      for (let prev = pools.at(-1); prev; prev = pools.at(-1)) {
        const at = (p: typeof pool) => (p.n ? p.sum / p.n : null);
        const a = at(prev);
        const b = at(pool);
        if (a !== null && b !== null && a + prev.size <= b) break;
        const shift = prev.size;
        pool = {
          items: [...prev.items, ...pool.items.map((m) => ({ it: m.it, off: m.off + shift }))],
          sum: prev.sum + pool.sum - pool.n * shift,
          n: prev.n + pool.n,
          size: prev.size + pool.size,
        };
        pools.pop();
      }
      pools.push(pool);
    });
    for (const p of pools) {
      const y = p.n ? p.sum / p.n : p.items[0]!.it.y;
      for (const m of p.items) m.it.y = y + m.off;
    }
  };
  for (let i = 0; i < 4; i++) {
    for (let r = 1; r < cols.length; r++) settle(cols[r]!, 'from');
    for (let r = cols.length - 2; r >= 0; r--) settle(cols[r]!, 'to');
  }
  for (const col of cols) settle(col, 'both');
  // Whole rows, pushing down whatever rounding made touch.
  for (const col of cols) {
    let floor = -Infinity;
    for (const it of col) {
      it.y = Math.max(floor, Math.round(it.y));
      floor = it.y + it.h + it.below;
    }
  }
  straighten(cols, links);
}

/** Take out one- and two-row jogs: move a box when that leaves its lines straighter and room allows. */
function straighten(cols: Item[][], links: Link[]): void {
  // A fan (several lines from one exit, or into one box) counts once, by its middle: straightening one
  // branch of it would pull the fan off centre.
  const fans = new Map<Link[], (l: Link) => number>();
  const outs = new Map<string, Link[]>();
  const ins = new Map<Item, Link[]>();
  for (const l of links) {
    const k = `${l.from.id}.${l.port}`;
    outs.set(k, [...(outs.get(k) ?? []), l]);
    ins.set(l.to, [...(ins.get(l.to) ?? []), l]);
  }
  for (const g of outs.values()) if (g.length > 1) fans.set(g, (l) => entryRow(l.to));
  for (const g of ins.values()) if (g.length > 1) fans.set(g, (l) => l.from.y + l.row);
  const fanned = new Set([...fans.keys()].flat());
  const bend = (dy: number) => (dy < 1 ? 0 : 3 + dy);
  const jog = (it: Item) => {
    let c = 0;
    for (const l of links) if (!fanned.has(l) && (l.from === it || l.to === it)) c += bend(Math.abs(l.from.y + l.row - entryRow(l.to)));
    for (const [g, far] of fans) {
      if (!g.some((l) => l.from === it || l.to === it)) continue;
      const rows = g.map(far);
      const hub = g[0]!.to === g[1]!.to ? entryRow(g[0]!.to) : g[0]!.from.y + g[0]!.row;
      c += bend(Math.abs((Math.min(...rows) + Math.max(...rows)) / 2 - hub));
    }
    return c;
  };
  const room = (it: Item, y: number) => {
    const col = cols[it.rank]!;
    const i = col.indexOf(it);
    const above = col[i - 1];
    const below = col[i + 1];
    return !(above && above.y + above.h + above.below > y) && !(below && y + it.h + it.below > below.y);
  };
  // A line that skips several ranks runs on one row through all of them when the rows allow.
  const chains = new Map<string, Item[]>();
  for (const it of cols.flat()) if (it.corridor) chains.set(it.target!, [...(chains.get(it.target!) ?? []), it]);
  const alignChains = () => {
    for (const chain of chains.values()) {
      const rows = new Set(chain.map((it) => it.y));
      for (const l of links) {
        if (chain.includes(l.to)) rows.add(l.from.y + l.row);
        if (chain.includes(l.from)) rows.add(entryRow(l.to));
      }
      const was = chain.map((it) => it.y);
      const total = () => chain.reduce((a, it) => a + jog(it), 0);
      let best = { ys: was, cost: total() };
      for (const y of [...rows].sort((a, b) => a - b)) {
        if (!chain.every((it) => room(it, y))) continue;
        for (const it of chain) it.y = y;
        const cost = total();
        if (cost < best.cost) best = { ys: chain.map(() => y), cost };
        chain.forEach((it, i) => (it.y = was[i]!));
      }
      chain.forEach((it, i) => (it.y = best.ys[i]!));
    }
  };
  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    alignChains();
    for (const col of cols)
      for (const it of col) {
        const y = it.y;
        let best = { y, cost: jog(it) };
        for (const dy of it.corridor ? [-1, 1, -2, 2, -3, 3, -4, 4] : [-1, 1, -2, 2]) {
          if (!room(it, y + dy)) continue;
          it.y = y + dy;
          const cost = jog(it);
          if (cost < best.cost) best = { y: it.y, cost };
        }
        it.y = best.y;
        if (best.y !== y) moved = true;
      }
    if (!moved) break;
  }
}
