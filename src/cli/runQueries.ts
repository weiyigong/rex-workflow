/**
 * Read-only queries behind `rex-wf refs` and `rex-wf clean`, kept out of the CLI entry point
 * (which runs `main` on import) so they can be unit-tested.
 */
import type { RunEvent } from '../schema/events.ts';
import { agentWorkspace } from '../schema/workflow.ts';
import type { RunCore } from '../engine/core.ts';
import { readEvents } from '../engine/eventLog.ts';
import { revParse } from '../engine/git.ts';
import type { RunPaths } from '../engine/paths.ts';
import { flattenArrivals } from '../engine/render.ts';
import { type RexClient, RexError, isBlockClosedError, reasonOf } from '../engine/rexClient.ts';
import { entryPaths, readRunsIndex } from '../engine/runsIndex.ts';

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

/** The panes that a run uses, as its log tells: those bound to its slots now, those it opened, its canvas, and the tabs whose replies it was given. */
function panesOf(events: readonly RunEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  const slots = new Map<string, string>();
  for (const e of events) {
    if (e.t === 'run_started') {
      for (const [slot, b] of Object.entries(e.bindings ?? {})) slots.set(slot, b);
      for (const r of e.reply_sources ?? []) out.set(r.source, `its reply "${r.name}" was copied from there`);
    } else if (e.t === 'slot_bound') slots.set(e.slot, e.block_id);
    else if (e.t === 'spawn_done') out.set(e.block_id, `${e.node} runs there`);
    else if (e.t === 'rex_session' && e.canvas_block) out.set(e.canvas_block, 'it is its canvas');
  }
  for (const [slot, b] of slots) out.set(b, `it is bound to its slot ${slot}`);
  return out;
}

/** Which panes the other active runs use, and why each is not to be closed. `unknown`: a run whose log cannot be read, so any pane could be one of its. */
export function paneClaims(except: string): { claims: Map<string, string>; unknown: string | null } {
  const claims = new Map<string, string>();
  let unknown: string | null = null;
  for (const e of Object.values(readRunsIndex())) {
    if (e.status !== 'active' || e.run_id === except) continue;
    try {
      const events = readEvents(entryPaths(e).eventsFile);
      if (events.some((x) => x.t === 'run_ended' || x.t === 'run_stopped')) continue; // the index does not know yet
      for (const [b, why] of panesOf(events)) claims.set(b, `run ${e.run_id} uses it: ${why}`);
    } catch {
      unknown = `the log of the active run ${e.run_id} cannot be read, so it may use this pane`;
    }
  }
  return { claims, unknown };
}

export interface CleanReport {
  closed: string[];
  /** Closed before, by the user or with its tab. */
  gone: string[];
  protected: { block_id: string; why: string }[];
  failed: { block_id: string; why: string }[];
}

type CleanRex = Pick<RexClient, 'blockExists' | 'closeBlock' | 'sessionOf'>;

/**
 * Closes the panes that run `runId` opened, one after the other. Right before each it is looked up again whether another
 * active run uses it by now, and whether it still is where this run opened it. `self`: the pane this runs in.
 */
export async function cleanPanes(rex: CleanRex, runId: string, events: readonly RunEvent[], self: string | null = process.env.REX_BLOCK ?? null): Promise<CleanReport> {
  const out: CleanReport = { closed: [], gone: [], protected: [], failed: [] };
  const session = events.findLast((e) => e.t === 'rex_session')?.session_id ?? null;
  for (const block_id of cleanTargets(events)) {
    const keep = (why: string) => void out.protected.push({ block_id, why });
    try {
      if (block_id === self) {
        keep('this command runs in it');
        continue;
      }
      if (!(await rex.blockExists(block_id))) {
        out.gone.push(block_id);
        continue;
      }
      const at = await rex.sessionOf(block_id);
      if (at === null) throw new Error('Rex does not say which session it is in');
      if (session !== null && at !== session) {
        keep('it was moved to another session');
        continue;
      }
      const { claims, unknown } = paneClaims(runId);
      const why = claims.get(block_id) ?? unknown;
      if (why) {
        keep(why);
        continue;
      }
      await rex.closeBlock(block_id);
      out.closed.push(block_id);
    } catch (e) {
      if (e instanceof RexError && isBlockClosedError(e.stderr)) out.gone.push(block_id);
      else out.failed.push({ block_id, why: reasonOf(e) });
    }
  }
  return out;
}

export function cleanText(runId: string, r: CleanReport): string {
  const each = (what: string, xs: CleanReport['failed']) => xs.map((x) => `  ${what} ${x.block_id}: ${x.why}\n`).join('');
  return `${runId}: closed ${r.closed.length} pane(s), ${r.gone.length} gone, ${r.protected.length} protected, ${r.failed.length} failed (branches and worktrees are kept)\n${each('protected', r.protected)}${each('failed', r.failed)}`;
}
