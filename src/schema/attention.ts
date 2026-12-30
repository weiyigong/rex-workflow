import type { FocusTarget, NodeView, RunSnapshot } from './ipc.ts';

/** An agent that has gone quiet. The status of a finished step is its verdict, which may have that name too. */
export const isQuiet = (n: Pick<NodeView, 'status' | 'finished_at'>): boolean => n.status === 'quiet' && !n.finished_at;

export function needsAttention(n: NodeView): boolean {
  return n.status === 'waiting on you' || n.status === 'needs you' || isQuiet(n) || !!n.holds?.length;
}

/** Nothing in the run can go on, and no step of it says what it waits for: the user has to recover it. */
export const isStalled = (s: Pick<RunSnapshot, 'state' | 'detail'>): boolean => s.state === 'paused' && s.detail === 'stalled';

/** How an inbox names a run. The usual id begins with the workflow's name; one that the user chose needs it beside it. */
export const runName = (r: Pick<RunSnapshot, 'run_id' | 'workflow'>): string =>
  (!r.workflow || r.run_id.startsWith(`${r.workflow}-`) ? r.run_id : `${r.workflow} · ${r.run_id}`);

/** The node of a focus target, if it is still valid. Shared by the canvas, the daemon and the plugin, so that they agree. */
export function attentionNode(s: RunSnapshot | null, target: FocusTarget): NodeView | undefined {
  if (!s || s.state === 'ended') return;
  return s.nodes.find((n) => n.id === target.node_id && n.iter === target.iter &&
    (target.pending_gate ? n.type === 'gate' && n.status === 'waiting on you' : target.any_state || needsAttention(n)));
}

export function attentionReason(n: NodeView): string {
  const detail = (n.detail ?? '').split('\n')[0]!.trim();
  const holds = n.holds?.map((h) => {
    const reason = h.reason.replace(/_/g, ' ');
    const info = h.detail.split('\n')[0]!.trim();
    return info ? `${reason}: ${info}` : reason;
  }).join(' · ');
  if (holds) return [holds, detail].filter(Boolean).join(' · ');
  // What the decision is about comes first: a row is cut at its end, and the choices are on the card anyway.
  if (n.status === 'waiting on you') return [detail, n.choices?.map((c) => c.label).join(' / ')].filter(Boolean).join(' · ') || 'your decision';
  return detail || (needsAttention(n) ? n.status : '');
}
