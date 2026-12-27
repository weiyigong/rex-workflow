/** Takes the user from a block to an agent's pane or to an exact step in a run's canvas. It decides nothing. */
import { needsAttention } from '../schema/attention.ts';
import type { FocusTarget, NodeView, RunSnapshot } from '../schema/ipc.ts';
import type { PresentationHost } from '../engine/presentationHost.ts';
import type { PanePlace, RexClient } from '../engine/rexClient.ts';

/** A step of a run, as a list shows it. */
export interface Step {
  /** Names it across updates and restarts. */
  key: string;
  run: RunSnapshot;
  node: NodeView;
}

export interface Outcome {
  /** `manual`: the user has to go there themselves. */
  status: 'focused' | 'manual' | 'stale' | 'busy' | 'failed';
  message: string;
  block_id?: string;
  place?: PanePlace;
}

export const isPendingGate = (n: NodeView): boolean => n.type === 'gate' && n.status === 'waiting on you';
export const stepName = (s: Step): string => `${s.node.label || s.node.id} · iter ${s.node.iter} of ${s.run.run_id}`;

/** The agent pane that `open` goes to, if the step has one. */
export const paneOf = (n: NodeView): string | null => (n.type === 'agent' ? (n.block_id ?? null) : null);

export function focusTargetOf(n: NodeView): FocusTarget {
  const at = { node_id: n.id, iter: n.iter };
  if (isPendingGate(n)) return { ...at, pending_gate: true };
  return needsAttention(n) ? at : { ...at, any_state: true };
}

const manual = (what: string, place: PanePlace, reason: string): string => `${what} is in session "${place.session}", tab ${place.tab}, pane "${place.pane}" (${reason})`;

export class Navigator {
  private readonly rex: Pick<RexClient, 'jump'>;
  private readonly host: Pick<PresentationHost, 'focus'>;
  private readonly launch: { bin: string; path?: string };

  constructor(rex: Pick<RexClient, 'jump'>, host: Pick<PresentationHost, 'focus'>, launch: { bin: string; path?: string }) {
    this.rex = rex;
    this.host = host;
    this.launch = launch;
  }

  /** An agent's pane while there is one; else the step in the canvas. */
  async open(from: string, s: Step): Promise<Outcome> {
    const pane = paneOf(s.node);
    if (pane) {
      const r = await this.rex.jump(from, pane);
      if (r.status === 'focused') return { status: 'focused', message: `opened ${stepName(s)}`, block_id: pane };
      if (r.status === 'manual') return { status: 'manual', message: manual(s.node.label || s.node.id, r.place, r.reason), block_id: pane, place: r.place };
    }
    return this.canvas(from, s);
  }

  async canvas(from: string, s: Step): Promise<Outcome> {
    if (s.run.state === 'ended') return { status: 'stale', message: `${s.run.run_id} has ended; rex-wf canvas --run ${s.run.run_id} shows it` };
    if (!s.node.iter) return { status: 'stale', message: `${s.node.label || s.node.id} has not started yet` };
    const { run } = s;
    const r = await this.host.focus(from, { run_id: run.run_id, repo: run.repo, session: run.rex_session, canvas: run.canvas_block, ...this.launch }, focusTargetOf(s.node));
    if (r.status === 'stale') return { status: 'stale', message: `${stepName(s)} ${needsAttention(s.node) ? 'no longer needs you' : 'has moved on'}` };
    if (r.status === 'manual') return { status: 'manual', message: manual('the canvas', r.place, r.reason), block_id: r.block_id, place: r.place };
    return { status: 'focused', message: `showing ${stepName(s)} in ${r.opened ? 'a new' : 'its'} canvas`, block_id: r.block_id };
  }
}
