import type { RunCore } from './core.ts';
import { flattenArrivals } from './render.ts';

export interface Discussion {
  /** Completed exchanges since the discussion was (re)opened: a message the peer answered, once per message. */
  exchanges: number;
  /** The same over the whole run (more than `exchanges` once a human asked for another round). */
  total: number;
  /** Null while the agents are still talking. */
  reason: 'agreed' | 'round limit reached' | 'stopped' | null;
  consensus: 'converged' | 'unresolved' | null;
}

/**
 * How the run's discussion stands, derived from the replayed node history (null: the workflow has none).
 * Only completed replies count, each message once however often its reply was retried, so neither the loop
 * counter (reset by an outer loop) nor the iteration number is a count of exchanges.
 */
export function discussionOf(core: RunCore): Discussion | null {
  const d = core.graph.discussion();
  if (!d) return null;
  // An opener activation that any other node than the replier triggered (start, a gate) opens the discussion anew.
  const opened = core.node(d.opener).history.filter((h) => flattenArrivals(h.arrivals).some((a) => a.from !== d.replier)).at(-1);
  if (!opened) return { exchanges: 0, total: 0, reason: null, consensus: null };
  const answered = new Map<string, number>();
  for (const h of core.node(d.replier).history) {
    if (h.status === 'ok') answered.set(flattenArrivals(h.arrivals).map((a) => `${a.edge}@${a.iter}`).join('+'), h.generation);
  }
  const conclusion = core.node(d.conclusion).history.at(-1);
  const arrivals = conclusion && conclusion.generation >= opened.generation ? flattenArrivals(conclusion.arrivals) : [];
  const ended = arrivals.some((a) => a.from === d.replier && a.exhausted) ? 'round limit reached' : arrivals.some((a) => a.port === 'agree') ? 'agreed' : null;
  const s = core.state;
  const reason = s.stopped || (s.ended ?? s.endReached)?.outcome === 'stopped' ? 'stopped' : ended;
  return {
    exchanges: [...answered.values()].filter((g) => g >= opened.generation).length,
    total: answered.size,
    reason,
    consensus: reason && (ended === 'agreed' ? 'converged' : 'unresolved'),
  };
}

export const exchangesText = (d: Discussion): string => `${d.exchanges}${d.total > d.exchanges ? ` (${d.total} in total)` : ''}`;

/** One line for the gate, the canvas and summary.md; null while the discussion runs. */
export function discussionText(core: RunCore): string | null {
  const d = discussionOf(core);
  return d?.reason ? `${d.reason}; consensus: ${d.consensus}; completed exchanges: ${exchangesText(d)}` : null;
}
