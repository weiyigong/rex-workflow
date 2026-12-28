/**
 * The structured layout engine: one adaptive rank layout for the live monitor and the editor.
 *
 * Boxes are derived from the graph every time a scene is built and are never written to the workflow
 * file, so opening a canvas or resizing its terminal cannot change it. A file whose nodes all carry
 * `ui.x`/`ui.y` is a legacy manual layout and keeps its coordinates (see `layoutBoxes` in layout.ts).
 */
import { textWidth } from './buffer.ts';
import { type Box, boxSize, shapeOf } from './shapes.ts';

export { type Box, boxSize } from './shapes.ts';

export interface LNode {
  id: string;
  type: string;
  label: string;
  /** `x`/`y`: legacy manual position. `order`: this node's place among the reordered nodes of its rank. */
  ui?: { x?: number; y?: number; order?: number } | null;
  /** End nodes: how the run ends there. */
  outcome?: 'completed' | 'stopped' | 'failed' | null;
}

export interface LEdge {
  id: string;
  from: string;
  port: string;
  to: string;
  loop: boolean;
  /** What kind of way on it is (default: a plain forward one). `failure` and `exhausted` are never the expected way. */
  kind?: 'forward' | 'failure' | 'exhausted' | 'loop';
  /** Place of its port among its node's ports: the lowest is the expected way on. */
  priority?: number;
  /** Its label, spaces included. */
  text?: string | null;
  /** A dense layout may leave the label out. */
  textOptional?: boolean;
}

/** Legacy manual coordinates: 8 px per column, 20 px per row. */
export const PX_PER_COL = 8;
export const PX_PER_ROW = 20;

/** Density of a structured layout; `structuredLayout` picks the roomiest one that fits the terminal. */
export type LayoutMode = 'wide' | 'compact' | 'narrow' | 'tight';
export const LAYOUT_MODES: readonly LayoutMode[] = ['wide', 'compact', 'narrow', 'tight'];

interface Density {
  /** Cells between two ranks when no label or turn needs more. */
  gap: number;
  /** Free rows between two stacked boxes. */
  rowGap: number;
  /** The widest card. */
  maxBox: number;
  /** Optional labels only where they cost no column. */
  dense: boolean;
}

const DENSITY: Record<LayoutMode, Density> = {
  wide: { gap: 4, rowGap: 2, maxBox: 24, dense: false },
  compact: { gap: 3, rowGap: 1, maxBox: 24, dense: false },
  narrow: { gap: 3, rowGap: 1, maxBox: 18, dense: true },
  tight: { gap: 2, rowGap: 1, maxBox: 16, dense: true },
};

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
  type?: string;
  /** The row lines enter it on, from its top. */
  mid: number;
  /** Free rows to keep below it. */
  below: number;
  order: number | null;
  corridor: boolean;
  /** Corridors: the node their lines go to. */
  target?: string;
  /** On the expected way through the graph (else beside it, below). */
  main: boolean;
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
  main: boolean;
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
  /** Rank of each node of the main graph (loose nodes are not in it). */
  rank: Map<string, number>;
  /** Ids of the lines of the expected way. */
  main: Set<string>;
  /** Nodes beside the expected way: they are ordered among themselves, always under it. */
  side: Set<string>;
  /** `<node>.<port>` → the row its lines leave the node's box on. The expected way on leaves on the middle row. */
  exits: Map<string, number>;
  corridors: Corridor[];
  /** Edge id → the free row above the boxes it passes over: shortcuts between nodes of the expected way. */
  bridges: Map<string, number>;
  /** Edges whose optional label has no room. */
  unlabelled: Set<string>;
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
  const out: StructuredLayout = { mode, boxes: new Map(), rank: new Map(), main: new Set(), side: new Set(), exits: new Map(), corridors: [], bridges: new Map(), unlabelled: new Set() };
  let top = 1;
  components(nodes, live).forEach((part, i) => {
    const ids = new Set(part.map((n) => n.id));
    const r = layoutComponent(DENSITY[mode], part, live.filter((e) => ids.has(e.from)));
    if (i === 0) {
      out.rank = r.rank;
      out.main = r.main;
      out.side = r.side;
    }
    const dy = top - Math.min(...[...r.boxes.values()].map((b) => b.y), ...r.bridges.values());
    for (const b of r.boxes.values()) out.boxes.set(b.id, { ...b, y: b.y + dy });
    for (const [k, y] of r.exits) out.exits.set(k, y + dy);
    for (const c of r.corridors) out.corridors.push({ ...c, y: c.y + dy });
    for (const [k, y] of r.bridges) out.bridges.set(k, y + dy);
    for (const id of r.unlabelled) out.unlabelled.add(id);
    top = Math.max(...[...out.boxes.values()].map((b) => b.y + b.h)) + r.loopRows + 2;
  });
  return out;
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

function layoutComponent(d: Density, nodes: LNode[], edges: LEdge[]): Omit<StructuredLayout, 'mode'> & { loopRows: number } {
  const fwd = acyclic(edges.filter((e) => !e.loop));
  const loops = edges.filter((e) => e.loop);
  const rank = ranks(nodes, fwd);
  settleSources(nodes, fwd, rank);
  const way = expectedWay(nodes, fwd, rank);
  const byExit = Map.groupBy(fwd, exitOf);

  // A column the expected way crosses in one place is on the axis: a row the spine never leaves.
  const crossing = new Map<number, number>();
  for (const id of way.nodes) crossing.set(rank.get(id)!, (crossing.get(rank.get(id)!) ?? 0) + 1);
  for (const e of way.lines) for (let r = rank.get(e.from)! + 1; r < rank.get(e.to)!; r++) crossing.set(r, (crossing.get(r) ?? 0) + 1);
  const firstEnd = Math.min(...[...way.nodes].filter((id) => !fwd.some((e) => e.from === id && way.lines.has(e))).map((id) => rank.get(id)!));
  const onAxis = (r: number) => crossing.get(r) === 1 && r <= firstEnd;
  const spine = (id: string) => way.nodes.has(id) && onAxis(rank.get(id)!);
  // A shortcut between two nodes of the spine passes over what it skips.
  const isBridge = (e: LEdge) => !way.lines.has(e) && spine(e.from) && spine(e.to) && rank.get(e.to)! - rank.get(e.from)! > 1;
  const over = new Set([...byExit.values()].filter((g) => g.every(isBridge)).flat());

  // Exits, by side: shortcuts above the expected way on, everything else below it.
  const sides = new Map<string, { above: string[]; below: string[] }>();
  for (const [exit, group] of byExit) {
    const from = group[0]!.from;
    const s = sides.get(from) ?? { above: [], below: [] };
    if (way.exit.get(from) !== exit) (over.has(group[0]!) ? s.above : s.below).push(exit);
    sides.set(from, s);
  }

  // Rows a box keeps free below it: its loop lines and arrow heads attach to its bottom.
  const loopRows = (id: string) => {
    const out = new Set(loops.filter((e) => e.from === id).map((e) => e.port)).size;
    const into = loops.some((e) => e.to === id) ? 1 : 0;
    return out + into ? 1 + Math.min(3, out + into) : 0;
  };
  const items = new Map<string, Item>();
  for (const n of nodes) {
    const s = sides.get(n.id);
    const { w, h, mid } = boxSize(n, { above: s?.above.length ?? 0, below: s?.below.length ?? 0 }, d.maxBox);
    const order = typeof n.ui?.order === 'number' ? n.ui.order : null;
    items.set(n.id, { id: n.id, rank: rank.get(n.id)!, w, h, type: n.type, mid, below: d.rowGap + loopRows(n.id), order, corridor: false, main: way.nodes.has(n.id), y: 0 });
  }

  // Lines that skip ranks get a corridor in each: branches of the expected way one each, the others one per target.
  const links: Link[] = [];
  const linked = new Set<string>();
  for (const e of fwd) {
    if (over.has(e)) continue;
    const a = items.get(e.from)!;
    const b = items.get(e.to)!;
    const main = way.lines.has(e);
    const exit = exitOf(e);
    const s = sides.get(e.from)!;
    const at = way.exit.get(e.from) === exit ? 0 : s.below.indexOf(exit) + 1;
    let from = a;
    for (let r = a.rank + 1; r <= b.rank; r++) {
      const id = r === b.rank ? b.id : `→${b.id}@${r}${main ? `<${exit}` : ''}`;
      const to: Item = items.get(id) ?? { id, target: b.id, rank: r, w: 0, h: 1, mid: 0, below: 1, order: null, corridor: true, main, y: 0 };
      items.set(id, to);
      const key = `${from.id}|${from === a ? e.port : ''}|${id}`;
      if (!linked.has(key)) links.push({ from, to, at: from === a ? (at + 1) / (s.below.length + 2) : 0.5, port: from === a ? e.port : '', row: 0, main });
      linked.add(key);
      from = to;
    }
  }

  const cols: Item[][] = [];
  for (const it of items.values()) (cols[it.rank] ??= []).push(it);
  for (let r = 0; r < cols.length; r++) cols[r] ??= [];
  orderRanks(cols, links);
  // Exit rows follow their targets' order, so lines leaving one box do not cross; the longest shortcut leaves highest.
  const pos = new Map(cols.flatMap((c) => c.map((it, i) => [it, i] as const)));
  const rows = new Map<string, number>();
  for (const [id, s] of sides) {
    const { mid, type } = items.get(id)!;
    const row = (y: number) => (shapeOf(type) === 'marker' ? 0 : y); // a marker has the one
    const reach = (exit: string) => Math.max(...byExit.get(exit)!.map((e) => rank.get(e.to)!));
    const place = (exit: string) => {
      const to = links.filter((l) => l.from.id === id && exit === `${id}.${l.port}`).map((l) => pos.get(l.to)!);
      return to.length ? to.reduce((p, q) => p + q, 0) / to.length : 0;
    };
    const by = (list: string[], key: (exit: string) => number) => {
      const at = new Map(list.map((x, i) => [x, [key(x), i] as const]));
      return list.sort((p, q) => at.get(p)![0] - at.get(q)![0] || at.get(p)![1] - at.get(q)![1]);
    };
    const main = way.exit.get(id);
    if (main) rows.set(main, mid);
    by(s.above, (x) => -reach(x)).forEach((x, i) => rows.set(x, row(mid - s.above.length + i)));
    by(s.below, place).forEach((x, i) => rows.set(x, row(mid + 1 + i)));
  }
  for (const l of links) l.row = l.from.corridor ? 0 : rows.get(`${l.from.id}.${l.port}`)!;

  // The spine first, on row 0; then its parallel branches, balanced around it; what hangs off it last.
  const mainCols = cols.map((c) => c.filter((it) => it.main));
  mainCols.forEach((c, r) => {
    if (onAxis(r)) c[0]!.y = -c[0]!.mid;
  });
  const mainLinks = links.filter((l) => l.main);
  for (let r = 0; r < mainCols.length; r++) {
    if (onAxis(r) || !mainCols[r]!.length) continue;
    let end = r;
    while (end + 1 < mainCols.length && mainCols[end + 1]!.length && !onAxis(end + 1)) end++;
    const region = mainCols.map((c, i) => (i >= r && i <= end ? c : []));
    if (!balance(region.flat(), mainLinks)) placeRows(region, mainLinks);
    r = end;
  }
  const floors = mainCols.map((c) => Math.max(-Infinity, ...c.map((it) => it.y + it.h + it.below)));
  placeRows(cols.map((c) => c.filter((it) => !it.main)), links, floors);

  const boxes = new Map<string, Box>();
  const corridors: Corridor[] = [];
  const unlabelled = new Set<string>();
  let x = Math.min(2, d.gap - 1);
  cols.forEach((col, r) => {
    // A column of markers alone still takes the words of the loops that pass under it.
    const past = col.every((it) => it.corridor || shapeOf(it.type) === 'marker') ? loops.filter((e) => rank.get(e.to)! < r && rank.get(e.from)! > r).map((e) => textWidth(e.text ?? '') + 2 - 2 * d.gap) : [];
    const w = Math.max(0, ...past, ...col.map((it) => it.w));
    let gap = Math.max(d.gap, turnColumns(links.filter((l) => l.from.rank === r)) + 2);
    const optional: { id: string; need: number }[] = [];
    for (const it of col) {
      if (it.corridor) {
        corridors.push({ to: it.target!, x0: x, x1: x + w - 1, y: it.y });
        continue;
      }
      const b: Box = { id: it.id, x: x + Math.floor((w - it.w) / 2), y: it.y, w: it.w, h: it.h, type: it.type, mid: it.mid };
      boxes.set(it.id, b);
      // A label rides its line between the figure and the next rank, a bit of line on both sides of it.
      // The lines under it turn before it. The expected way on has room further along when it goes further.
      for (const e of fwd) {
        if (e.from !== it.id || !e.text || over.has(e) || (rank.get(e.to)! > r + 1 && way.exit.get(it.id) === exitOf(e))) continue;
        const fan = byExit.get(exitOf(e))!.length > 1 ? 1 : 0;
        const under = [...rows].filter(([exit, y]) => y > rows.get(exitOf(e))! && y > it.mid && byExit.get(exit)![0]!.from === it.id).length;
        const need = textWidth(e.text) + 3 + fan + (way.exit.get(it.id) === exitOf(e) ? 0 : under) - (x + w - b.x - b.w);
        if (e.textOptional && d.dense) optional.push({ id: e.id, need: need - 1 });
        else gap = Math.max(gap, need);
      }
    }
    for (const o of optional) if (o.need > gap) unlabelled.add(o.id);
    x += w + gap;
  });

  const exits = new Map([...rows].map(([exit, row]) => [exit, boxes.get(byExit.get(exit)![0]!.from)!.y + row]));
  return { boxes, rank, main: new Set([...way.lines].map((e) => e.id)), side: new Set(nodes.map((n) => n.id).filter((id) => !way.nodes.has(id))), exits, corridors, bridges: bridgeRows([...over], boxes, corridors), unlabelled, loopRows: new Set(loops.map(exitOf)).size };
}

/** The part of a graph with its start, and the way through it when all goes well. */
export interface MainWay {
  part: LNode[];
  /** Nodes that nothing connects to it. */
  loose: LNode[];
  nodes: Set<string>;
  /** Ids of its lines. */
  lines: Set<string>;
  /** Every node's expected output (`<node>.<port>`), also off the way. */
  exit: Map<string, string>;
}

export function mainWay(nodes: LNode[], edges: LEdge[]): MainWay {
  const known = new Set(nodes.map((n) => n.id));
  const live = edges.filter((e) => known.has(e.from) && known.has(e.to));
  const [part = [], ...rest] = components(nodes, live);
  const ids = new Set(part.map((n) => n.id));
  const fwd = acyclic(live.filter((e) => !e.loop && ids.has(e.from)));
  const rank = ranks(part, fwd);
  settleSources(part, fwd, rank);
  const way = expectedWay(part, fwd, rank);
  return { part, loose: rest.flat(), nodes: way.nodes, lines: new Set([...way.lines].map((e) => e.id)), exit: way.exit };
}

/** Lines of one output leave together. */
const exitOf = (e: Pick<LEdge, 'from' | 'port'>) => `${e.from}.${e.port}`;

interface Way {
  nodes: Set<string>;
  lines: Set<LEdge>;
  /** Every node's expected output (`<node>.<port>`), also off the way. */
  exit: Map<string, string>;
}

/**
 * The way through the graph when all goes well: from the start, each node's expected output, with all the
 * lines of that output (they run in parallel). An output is expected before another when it leads to a
 * better end; then with fewer failures and exhausted loops on the way; then by the order its node declares
 * them; then when it skips less.
 */
function expectedWay(nodes: LNode[], fwd: LEdge[], rank: Map<string, number>): Way {
  interface Cost {
    end: number;
    bad: number;
    len: number;
  }
  const END = { completed: 0, stopped: 2, failed: 3 };
  const cost = new Map<string, Cost>();
  const exit = new Map<string, string>();
  const byExit = Map.groupBy(fwd, exitOf);
  for (const n of [...nodes].sort((a, b) => rank.get(b.id)! - rank.get(a.id)!)) {
    let best: (Cost & { priority: number }) | null = null;
    for (const x of new Set(fwd.filter((e) => e.from === n.id).map(exitOf))) {
      const lines = byExit.get(x)!;
      const after = lines.map((e) => cost.get(e.to)!);
      const c = {
        end: Math.max(...after.map((a) => a.end)),
        bad: Math.max(...lines.map((e, i) => after[i]!.bad + (e.kind === 'failure' || e.kind === 'exhausted' ? 1 : 0))),
        len: Math.max(...after.map((a) => a.len)) + 1,
        priority: Math.min(...lines.map((e) => e.priority ?? 0)),
      };
      if (!best || (c.end - best.end || c.bad - best.bad || c.priority - best.priority || best.len - c.len) < 0) {
        best = c;
        exit.set(n.id, x);
      }
    }
    // A graph that stops short (one being drawn) is better than one that ends badly.
    cost.set(n.id, best ?? { end: n.type === 'end' ? END[n.outcome ?? 'completed'] : 1, bad: 0, len: 0 });
  }
  const way: Way = { nodes: new Set(), lines: new Set(), exit };
  const start = nodes.find((n) => n.type === 'start') ?? nodes.find((n) => !fwd.some((e) => e.to === n.id)) ?? nodes[0];
  const stack = start ? [start.id] : [];
  while (stack.length) {
    const id = stack.pop()!;
    if (way.nodes.has(id)) continue;
    way.nodes.add(id);
    for (const e of byExit.get(exit.get(id) ?? '') ?? []) {
      way.lines.add(e);
      stack.push(e.to);
    }
  }
  return way;
}

/**
 * Parallel branches that neither split nor join on the way: evenly spaced rows around the spine's. False when they
 * do, or when a rank's order (one the user gave it, say) differs from that of the branches: straight rows would undo it.
 */
function balance(region: Item[], links: Link[]): boolean {
  const inside = new Set(region);
  const next = new Map<Item, Item>();
  const fed = new Set<Item>();
  for (const l of links) {
    if (!inside.has(l.from) || !inside.has(l.to)) continue;
    if (next.has(l.from) || fed.has(l.to)) return false;
    next.set(l.from, l.to);
    fed.add(l.to);
  }
  const tracks = region.filter((it) => !fed.has(it)).map((first) => {
    const track = [first];
    for (let it = next.get(first); it; it = next.get(it)) track.push(it);
    return track;
  });
  if (tracks.some((t) => t[0]!.rank !== tracks[0]![0]!.rank)) return false;
  const trackOf = new Map(tracks.flatMap((t, i) => t.map((it) => [it, i] as const)));
  for (const col of Map.groupBy(region, (it) => it.rank).values()) if (col.some((it, i) => i > 0 && trackOf.get(it)! < trackOf.get(col[i - 1]!)!)) return false;
  let pitch = Math.max(...region.map((it) => it.h - it.mid + it.below)) + Math.max(...region.map((it) => it.mid));
  if (tracks.length % 2 === 0 && pitch % 2) pitch++; // the spine's row is a whole one
  tracks.forEach((t, i) => t.forEach((it) => (it.y = (pitch * (2 * i - tracks.length + 1)) / 2 - it.mid)));
  return true;
}

/** A row per shortcut, two above whatever it passes over; longer ones above shorter ones. */
function bridgeRows(over: LEdge[], boxes: Map<string, Box>, corridors: Corridor[]): Map<string, number> {
  const out = new Map<string, number>();
  const taken: { x0: number; x1: number; y: number }[] = [];
  const spans = over.map((e) => ({ e, x0: boxes.get(e.from)!.x + boxes.get(e.from)!.w, x1: boxes.get(e.to)!.x - 1 }));
  for (const { e, x0, x1 } of spans.sort((a, b) => a.x1 - a.x0 - (b.x1 - b.x0))) {
    let y = Math.min(...[...boxes.values()].filter((b) => b.x <= x1 && b.x + b.w > x0).map((b) => b.y - 2), ...corridors.filter((c) => c.x0 <= x1 && c.x1 >= x0).map((c) => c.y - 1));
    while (taken.some((t) => t.y === y && t.x0 <= x1 && x0 <= t.x1)) y--;
    taken.push({ x0, x1, y });
    out.set(e.id, y);
  }
  return out;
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
  for (const e of [...fwd.filter((x) => x.kind !== 'exhausted'), ...fwd.filter((x) => x.kind === 'exhausted')]) {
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

/** Vertical tracks a gap needs: lines that turn there share one only when they leave or arrive together. */
function turnColumns(links: Link[]): number {
  const turning = links.filter((l) => l.from.y + l.row !== entryRow(l.to));
  return Math.min(4, new Set(turning.map((l) => `${l.from.id}.${l.port}`)).size, new Set(turning.map((l) => l.to)).size);
}

/** The row lines enter a box on. */
const entryRow = (it: Item) => it.y + it.mid;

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
 * order among themselves. What is beside the expected way stays under it.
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
    out = refill(out, (it) => it.order !== null, (it) => it.order!);
    return [...out.filter((it) => it.main), ...out.filter((it) => !it.main)];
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

/**
 * Rows: each item of `cols` as near the middle of what it connects to as its rank's order and gaps allow, and
 * not above its rank's `floor`. Items that are linked but not in `cols` stay where they are.
 */
function placeRows(cols: Item[][], links: Link[], floors: number[] = []): void {
  const floorOf = (r: number) => floors[r] ?? -Infinity;
  for (const [r, col] of cols.entries()) {
    let y = Math.max(0, floorOf(r));
    for (const it of col) {
      it.y = y;
      y += it.h + it.below;
    }
  }
  const settle = (col: Item[], side: 'from' | 'to' | 'both') => {
    const want = col.map((it) => {
      const near: number[] = [];
      for (const l of links) {
        if (side !== 'to' && l.to === it) near.push(l.from.y + l.row - it.mid);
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
    let floor = col[0] ? floorOf(col[0].rank) : 0;
    for (const it of col) {
      it.y = Math.max(it.y, floor);
      floor = it.y + it.h + it.below;
    }
  };
  for (let i = 0; i < 4; i++) {
    for (let r = 1; r < cols.length; r++) settle(cols[r]!, 'from');
    for (let r = cols.length - 2; r >= 0; r--) settle(cols[r]!, 'to');
  }
  for (const col of cols) settle(col, 'both');
  // Whole rows, pushing down whatever rounding made touch.
  for (const [r, col] of cols.entries()) {
    let floor = floorOf(r);
    for (const it of col) {
      it.y = Math.max(floor, Math.round(it.y));
      floor = it.y + it.h + it.below;
    }
  }
  straighten(cols, links, floorOf);
}

/** Take out one- and two-row jogs: move a box when that leaves its lines straighter and room allows. */
function straighten(cols: Item[][], links: Link[], floorOf: (rank: number) => number): void {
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
    return y >= floorOf(it.rank) && !(above && above.y + above.h + above.below > y) && !(below && y + it.h + it.below > below.y);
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
