/**
 * Read-only queries behind `rex-wf refs` and `rex-wf clean`, kept out of the CLI entry point
 * (which runs `main` on import) so they can be unit-tested.
 */
import type { RunEvent } from '../schema/events.ts';
import { agentWorkspace } from '../schema/workflow.ts';
import type { RunCore } from '../engine/core.ts';
import { revParse } from '../engine/git.ts';
import type { RunPaths } from '../engine/paths.ts';
import { flattenArrivals } from '../engine/render.ts';

/** True if `nid` works in a private worktree (reuse nodes work in their chain root's checkout). */
export function worksInWorktree(core: RunCore, nid: string): boolean {
  const d = core.def(core.sessionRootId(nid));
  return core.def(nid).type === 'agent' && d.type === 'agent' && agentWorkspace(d) === 'worktree';
}

/**
 * Snapshot SHAs of a join's worktree inputs (SPEC §5 `rex-wf refs`). Non-worktree inputs (scratch,
 * shells, gates) and error completions carry no snapshot and are skipped on purpose; a worktree input
 * that completed ok but whose snapshot ref cannot be resolved is reported in `missing`, so the caller
 * can fail instead of integrating an incomplete set.
 */
export async function joinSnapshotRefs(core: RunCore, paths: RunPaths, joinId: string): Promise<{ shas: string[]; missing: string[] }> {
  const jdef = core.def(joinId);
  if (jdef.type !== 'join') throw new Error(`${joinId} is not a join`);
  // mode "all": every current input, including siblings cached from an earlier round (a
  // single-coder revise must not drop the other coder's work). "dispatched": this round's inputs.
  const held = core.state.joins.get(joinId);
  const inputs = jdef.mode === 'all' ? core.graph.inEdges(joinId).flatMap((e) => (held?.get(e.id) ? [held.get(e.id)!.arrival] : [])) : core.node(joinId).arrivals;
  const shas: string[] = [];
  const missing: string[] = [];
  for (const a of flattenArrivals(inputs)) {
    if (!worksInWorktree(core, a.from) || a.port === 'error') continue;
    // The snapshot of the very iteration the join holds, not the input's latest completion.
    const ref = paths.snapRef(a.from, a.iter);
    const sha = await revParse(paths.repo, ref).catch(() => null);
    if (sha) shas.push(sha);
    else missing.push(`${a.from} iter ${a.iter} (${ref})`);
  }
  return { shas, missing };
}

/**
 * Panes `rex-wf clean` may close: exactly the panes the engine itself spawned (every `spawn_done`,
 * including ones later replaced by a respawn), never a pane bound to an attach slot, whether bound
 * at run start or later by Rebind (`slot_bound`). Attach nodes never spawn, so the exclusion only
 * guards against a spawned pane that the user later rebound a slot to.
 */
export function cleanTargets(events: readonly RunEvent[]): string[] {
  const bound = new Set<string>();
  const spawned: string[] = [];
  for (const e of events) {
    if (e.t === 'run_started') for (const b of Object.values(e.bindings ?? {})) bound.add(b);
    else if (e.t === 'slot_bound') bound.add(e.block_id);
    else if (e.t === 'spawn_done' && !spawned.includes(e.block_id)) spawned.push(e.block_id);
  }
  return spawned.filter((b) => !bound.has(b));
}
