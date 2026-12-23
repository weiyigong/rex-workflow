/** A workflow as the graph views see it: what the editor and a run that has not started would draw. */
import { type GraphViewModel, graphOfRun } from '../../../src/canvas/graphModel.ts';
import type { NodeView, RunSnapshot } from '../../../src/schema/ipc.ts';
import { WorkflowNodeSchema, edgeId, parseEdgeFrom, portPriority } from '../../../src/schema/workflow.ts';

export type RawEdge = { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string; label?: string };
export type RawNode = { id: string; type: string; label?: string; outcome?: string; ui?: { x?: number; y?: number; order?: number }; [k: string]: unknown };
export type Raw = { nodes: RawNode[]; edges: RawEdge[] };

/** The snapshot a daemon would send; `node` changes the view of each node. */
export function runOf(wf: Raw, traversals = 0, node: (n: RawNode) => Partial<NodeView> = () => ({})): RunSnapshot {
  const parsed = new Map(wf.nodes.map((n) => [n.id, WorkflowNodeSchema.safeParse(n).data]));
  return {
    nodes: wf.nodes.map((n) => ({
      id: n.id, type: n.type, label: n.label ?? n.id, status: 'not reached', iter: 0, ui: n.ui as NodeView['ui'],
      ...(n.type === 'end' ? { outcome: (n.outcome ?? 'completed') as NodeView['outcome'] } : {}), ...node(n),
    })),
    edges: wf.edges.map((e) => {
      const { node, port } = parseEdgeFrom(e.from);
      return {
        id: edgeId(e), from: node, port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, traversals, on_exhausted: e.on_exhausted ?? null,
        priority: portPriority(parsed.get(node), port), ...(e.label ? { label: e.label } : {}),
      };
    }),
  } as unknown as RunSnapshot;
}

/** The same graph with plain nodes: no state, their type under their name. */
export function graphOf(wf: Raw, traversals = 0): GraphViewModel {
  const g = graphOfRun(runOf(wf, traversals));
  return { ...g, nodes: g.nodes.map((n) => ({ ...n, badge: null, muted: false, subtitle: n.kind })) };
}
