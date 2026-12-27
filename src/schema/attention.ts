import type { FocusTarget, NodeView, RunSnapshot } from './ipc.ts';

export function needsAttention(n: NodeView): boolean {
  return n.status === 'waiting on you' || n.status === 'needs you' || n.status === 'quiet' || !!n.holds?.length;
}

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
  if (n.status === 'waiting on you') return n.choices?.map((c) => c.label).join(' / ') || 'your decision';
  return detail || (needsAttention(n) ? n.status : '');
}
