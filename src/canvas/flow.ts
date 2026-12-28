/**
 * The plan of a workflow, read off its graph: the way it goes when all goes well (its spine), the stages on it
 * that run in parallel, and the steps beside it with the step each of them answers. The calm layout draws it.
 * A graph that is no such plan (branches of several steps, stages inside branches) gives null and is laid out
 * by ranks instead.
 */
import { type LEdge, type LNode, mainWay } from './autoLayout.ts';
import { type EndOutcome, type GraphEdge, type GraphViewModel, edgeText, humanize } from './graphModel.ts';
import type { NodeType } from '../schema/workflow.ts';
import { shapeOf } from './shapes.ts';

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  port: string;
  kind: GraphEdge['kind'];
  /** How it is called: its own label, else its port. */
  name: string;
  /** Is that a label somebody gave it? Such a name is said wherever the line is drawn. */
  own: boolean;
  count: number;
  /** Null: no limit. */
  max: number | null;
}

export interface Flow {
  node: Map<string, { kind: NodeType; title: string; outcome: EndOutcome | null }>;
  edges: FlowEdge[];
  /** Step by step, from the start. A list is a stage: its members run in parallel. */
  spine: (string | string[])[];
  /** Place of a stage on the spine -> its join. */
  joins: Map<number, string>;
  /** Places on the spine that no line leads to (yet). */
  apart: Set<number>;
  /** Steps beside the way: what a person decides below it, what repairs by itself above it. */
  beside: Map<string, { host: string; side: 'above' | 'below' }>;
  /** Steps that nothing connects to the rest. */
  loose: string[];
}

/** What the layouts need of a graph: nothing that changes while a run goes on, except the digits of a count. */
export function layoutInput(g: GraphViewModel): { nodes: LNode[]; edges: LEdge[] } {
  return {
    nodes: g.nodes.map((n) => ({ id: n.id, type: n.kind, label: n.title, ui: n.ui, outcome: n.outcome })),
    edges: g.edges.map((e) => ({ id: e.id, from: e.from, port: e.port, to: e.to, kind: e.kind, priority: e.priority, loop: e.kind === 'loop', text: edgeText(e), textOptional: e.labelOptional })),
  };
}

const flowEdge = (e: GraphEdge): FlowEdge => {
  const own = e.kind !== 'exhausted' && !!e.label && e.label !== humanize(e.port);
  return {
    id: e.id, from: e.from, to: e.to, port: e.port, kind: e.kind, own,
    name: e.kind === 'exhausted' ? e.port.slice(0, e.port.lastIndexOf('>')) : own ? e.label! : e.port,
    count: e.counter?.count ?? 0, max: e.counter?.max ?? null,
  };
};

export function flowOf(g: GraphViewModel): Flow | null {
  const { nodes, edges } = layoutInput(g);
  const node: Flow['node'] = new Map(g.nodes.map((n) => [n.id, { kind: n.kind, title: n.title, outcome: n.outcome }]));
  const kind = (id: string) => node.get(id)!.kind;
  const card = (id: string) => shapeOf(kind(id)) === 'card';
  const live = g.edges.filter((e) => node.has(e.from) && node.has(e.to));
  const way = mainWay(nodes, edges);
  const first = way.part.find((n) => n.type === 'start') ?? way.part.find((n) => !live.some((e) => e.to === n.id && e.kind !== 'loop'));
  if (!first) return null;

  const on = Map.groupBy(live.filter((e) => way.lines.has(e.id)), (e) => e.from);
  const next = (id: string) => [...new Set((on.get(id) ?? []).map((e) => e.to))];
  const spine: Flow['spine'] = [];
  const joins: Flow['joins'] = new Map();
  const placed = new Set<string>();
  for (let at: string | undefined = first.id; at !== undefined; ) {
    if (placed.has(at)) return null;
    placed.add(at);
    spine.push(at);
    const to = next(at);
    if (to.length < 2) at = to[0];
    else {
      // A stage: every member goes to the one join, and nowhere else on the way. One being drawn may not go there yet.
      const after = [...new Set(to.flatMap(next))];
      const join = after[0];
      if (!to.every(card) || after.length !== 1 || kind(join!) !== 'join' || to.some((id) => placed.has(id))) return null;
      if (live.some((e) => e.to === join && !to.includes(e.from))) return null;
      const members = [...to].sort((a, b) => (order(g, a) ?? 1e6) - (order(g, b) ?? 1e6));
      joins.set(spine.length, join!);
      spine.push(members);
      for (const id of [...members, join!]) placed.add(id);
      const out = next(join!);
      if (out.length > 1) return null;
      at = out[0];
    }
  }
  if ([...way.nodes].some((id) => !placed.has(id))) return null;

  // An end that nothing leads to yet waits where the way will reach it.
  const apart = new Set<number>();
  const wired = new Set(live.flatMap((e) => [e.from, e.to]));
  for (const n of way.part) if (n.type === 'end' && !wired.has(n.id) && !placed.has(n.id)) {
    apart.add(spine.length);
    spine.push(n.id);
    placed.add(n.id);
  }

  const beside: Flow['beside'] = new Map();
  const single = new Set(spine.filter((x) => typeof x === 'string'));
  for (const { id } of way.part) {
    if (placed.has(id) || kind(id) === 'end') continue;
    const host = live.find((e) => e.to === id && e.kind !== 'loop' && single.has(e.from) && card(e.from))?.from;
    const side = kind(id) === 'gate' ? 'below' : 'above';
    if (!card(id) || !host || [...beside.values()].some((b) => b.host === host && b.side === side)) return null;
    beside.set(id, { host, side });
  }
  const loose = way.loose.map((n) => n.id);
  if (live.some((e) => loose.includes(e.from))) return null;
  // A loop's way out goes with it, whatever else its step has.
  const ordered = live.filter((e) => e.kind !== 'exhausted').flatMap((e) => [e, ...live.filter((x) => x.kind === 'exhausted' && x.id.startsWith(`${e.id}~`))]);
  return { node, edges: ordered.map(flowEdge), spine, joins, apart, beside, loose };
}

const order = (g: GraphViewModel, id: string) => g.nodes.find((n) => n.id === id)?.ui?.order;
