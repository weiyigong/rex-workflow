/**
 * Read-only queries behind `rex-wf refs` and `rex-wf clean`, kept out of the CLI entry point
 * (which runs `main` on import) so they can be unit-tested.
 */
import type { RunEvent } from '../schema/events.ts';
import { agentWorkspace } from '../schema/workflow.ts';
import type { RunCore } from '../engine/core.ts';
import { readWhole } from '../engine/eventLog.ts';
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

const over = (events: readonly RunEvent[]) => events.some((e) => e.t === 'run_ended' || e.t === 'run_stopped');

/** Which panes the other active runs use, and why each is not to be closed. `unknown`: a run whose log does not tell all of it, so any pane could be one of its. */
export function paneClaims(except: string): { claims: Map<string, string>; unknown: string | null } {
  const claims = new Map<string, string>();
  let unknown: string | null = null;
  for (const e of Object.values(readRunsIndex())) {
    if (e.status !== 'active' || e.run_id === except) continue;
    const events = readWhole(entryPaths(e).eventsFile);
    if (!events) unknown = `the log of the active run ${e.run_id} is missing or not whole, so it may use this pane`;
    else if (!over(events)) for (const [b, why] of panesOf(events)) claims.set(b, `run ${e.run_id} uses it: ${why}`); // else the index does not know yet
  }
  return { claims, unknown };
}

export interface CleanReport {
  /** Closed, or to be closed: a dry run closes nothing. */
  closed: string[];
  /** Closed before, by the user or with its tab. */
  gone: string[];
  protected: { block_id: string; why: string }[];
  failed: { block_id: string; why: string }[];
}

type CleanRex = Pick<RexClient, 'blockExists' | 'closeBlock' | 'sessionOf'>;
const MOVED = 'it was moved to another session';

/** The events of a run that is over, and whose panes can therefore be closed. Throws why not. */
export function endedRun(runId: string, eventsFile: string): RunEvent[] {
  const events = readWhole(eventsFile);
  if (!events) throw new Error(`the log of run ${runId} is missing or not whole, so what it opened is not known: nothing was closed`);
  if (!over(events)) throw new Error(`run ${runId} has not ended: its panes are still in use, and nothing was closed. Stop it first: rex-wf stop --run ${runId}`);
  return events;
}

/**
 * Closes the panes that run `runId` opened, one after the other; with `dry` it only says which. Right before each it is
 * looked up again whether another active run uses it by now, and whether it still is where this run opened it: Rex itself
 * closes it only there. `self`: the pane this runs in.
 */
export async function cleanPanes(rex: CleanRex, runId: string, events: readonly RunEvent[], self: string | null = process.env.REX_BLOCK ?? null, dry = false): Promise<CleanReport> {
  if (!over(events)) throw new Error(`run ${runId} has not ended: nothing was closed`);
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
      if (session === null) {
        keep('the run did not write down in which session it opened it, so it may be somewhere else by now');
        continue;
      }
      const at = await rex.sessionOf(block_id);
      if (at === null) throw new Error('Rex does not say which session it is in');
      if (at !== session) {
        keep(MOVED);
        continue;
      }
      // Nothing is waited for between this and the request.
      const { claims, unknown } = paneClaims(runId);
      const why = claims.get(block_id) ?? unknown;
      if (why) {
        keep(why);
        continue;
      }
      if (!dry) await rex.closeBlock(block_id, session);
      out.closed.push(block_id);
    } catch (e) {
      if (!(e instanceof RexError && isBlockClosedError(e.stderr))) out.failed.push({ block_id, why: reasonOf(e) });
      // It is not in that session any more: closed, or moved just now.
      else if (await rex.blockExists(block_id).catch(() => true)) keep(MOVED);
      else out.gone.push(block_id);
    }
  }
  return out;
}

export function cleanText(runId: string, r: CleanReport, dry = false): string {
  const each = (what: string, xs: { block_id: string; why?: string }[]) => xs.map((x) => `  ${what} ${x.block_id}${x.why ? `: ${x.why}` : ''}\n`).join('');
  const [does, kept] = dry ? ['would close', '; re-run with --yes to confirm (branches and worktrees are kept)'] : ['closed', ' (branches and worktrees are kept)'];
  return `${runId}: ${does} ${r.closed.length} pane(s), ${r.gone.length} gone, ${r.protected.length} protected, ${r.failed.length} failed${kept}\n${each(does, r.closed.map((block_id) => ({ block_id })))}${each('gone', r.gone.map((block_id) => ({ block_id })))}${each('protected', r.protected)}${each('failed', r.failed)}`;
}
