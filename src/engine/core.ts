/**
 * Pure, replay-deterministic run core (ARCHITECTURE §2–3).
 *
 * `apply(event)` is the ONLY way state changes. Facts come in as events; token routing, joins,
 * loop traversal accounting, partial invalidation and superseding are derived here, so replaying
 * `events.jsonl` always reproduces identical state. No I/O happens in this module.
 */
import type { Arrival, EventOf, HoldReason, OverrideRecord, RunEvent, RunMeta, TestStatus, Usage } from '../schema/events.ts';
import { type AuditRoute, type EdgeDelivery, type EdgeTransition, MAX_TRANSITIONS } from '../schema/ipc.ts';
import { testCommand } from '../schema/shell.ts';
import { Graph, type GraphEdge } from '../schema/graph.ts';
import { type Workflow, type WorkflowNode, gateChoices, nodePorts, parseCwd, parseSession } from '../schema/workflow.ts';

/** Holds that progress of the node itself does not resolve. */
const KEEP_HOLDS = new Set<HoldReason>(['base_moved', 'loop_exhausted', 'unconnected_port']);

export type Phase = 'idle' | 'active' | 'done' | 'cancelled';

export interface Completion {
  iter: number;
  generation: number;
  status: 'ok' | 'error';
  verdicts: string[];
  data: Record<string, string>;
  summary: string | null;
  /** Why an agent gave up, in its own words. Null in a log that does not say it. */
  error: string | null;
  at: string;
  manual: boolean;
  snapshot: { sha: string; ref: string } | null;
  /** Set by routing: whether this completion delivered anything downstream (false when routing holds,
   * an exhausted loop or an unconnected port, stopped all of its outputs). */
  delivered?: boolean;
  /** Set when a back-edge later superseded the round this completion belongs to (the node is in the
   * invalidation set R): its inputs are stale, so it is never re-run with them (Retry / Restart). */
  invalidated?: boolean;
}

/** Holds raised by routing a completion (not by the node's own progress). */
export const ROUTING_HOLDS: ReadonlySet<HoldReason> = new Set<HoldReason>(['loop_exhausted', 'unconnected_port']);

export interface IterRecord {
  iter: number;
  generation: number;
  activatedAt: string;
  completedAt: string | null;
  verdicts: string[] | null;
  /** What its completion was logged with; `manual`: by hand, so that `summary` is not the step's own. */
  summary?: string | null;
  manual?: boolean;
  status: 'active' | 'ok' | 'error' | 'superseded' | 'cancelled';
  arrivals: Arrival[];
  usage: Usage | null;
}

export interface NodeRun {
  id: string;
  type: WorkflowNode['type'];
  iter: number;
  phase: Phase;
  activeGen: number | null;
  arrivals: Arrival[];
  pending: Arrival[];
  completed: Completion | null;
  history: IterRecord[];
  /** Live pane bookkeeping (agent nodes). */
  blockId: string | null;
  sessionId: string | null;
  /** Iteration at which `sessionId` was confirmed to exist (a pane started with it, or the agent reported it);
   * null while it is only pre-assigned by a spawn intent that may never have run. */
  sessionIter: number | null;
  /** Session id the current activation's spawn intent launched with (pre-assigned or resumed), or null for a fresh id-less launch. */
  intentSessionId: string | null;
  spawn: 'none' | 'intent' | 'done' | 'failed';
  /** Idempotency key of the latest spawn intent (crash replay). */
  spawnKey: string | null;
  send: 'none' | 'intent' | 'done' | 'failed';
  shell: 'none' | 'intent' | 'started' | 'done';
  shellPid: number | null;
  /** How the command of this activation ended, once that was logged: `shell.exit` is not asked again. */
  shellExit: { exitCode: number | null; timedOut: boolean } | null;
  nudged: boolean;
  /** Gate decision for the current iteration, if any. */
  gateNote: string | null;
}

export interface Hold {
  id: string;
  /** Number of the event that raised it: another one when the same hold is raised again, the same on replay. */
  seq: number;
  node: string;
  iter: number;
  reason: HoldReason;
  detail: string;
  edge?: string;
  at: string;
}

export interface JoinInput {
  arrival: Arrival;
  fresh: boolean;
}

export interface Override extends OverrideRecord {
  at: string;
}

export interface RunState {
  meta: RunMeta | null;
  rexSession: string | null;
  canvasBlock: string | null;
  generation: number;
  nodes: Map<string, NodeRun>;
  traversals: Map<string, number>;
  joins: Map<string, Map<string, JoinInput>>;
  /** Armed dispatched joins: join id → { generation, expected edge ids }. */
  dispatch: Map<string, { generation: number; expected: string[] }>;
  holds: Map<string, Hold>;
  overrides: Override[];
  /** Test outcome keyed by integration HEAD SHA, merged over every test node (see mergeTestStatus). */
  tests: Map<string, TestStatus>;
  /** Per-SHA outcome of each test node (its latest run there), the input of `tests`. */
  testsByNode: Map<string, Map<string, TestStatus>>;
  approvedSha: string | null;
  /** Attach slot → bound block (run start `--bind`, then Rebind). */
  bindings: Map<string, string>;
  /** Ids of holds a human cleared (one-shot checks are not raised again). */
  clearedHolds: Set<string>;
  /** Current base SHA (run start, moved by base_rebased). */
  baseSha: string | null;
  /** The latest deliveries (at most MAX_TRANSITIONS), oldest first. */
  transitions: EdgeTransition[];
  /** Every signal a wait step took, by its id: which iteration it was for, and what it brought. */
  signals: Map<string, { node: string; iter: number; data: Record<string, string>; summary: string | null }>;
  gateDecisions: { node: string; iter: number; choice: string; note: string | null; at: string; approvedSha: string | null; feedback?: { source: string; note: string | null } }[];
  paused: boolean;
  stopped: boolean;
  endReached: { node: string; outcome: 'completed' | 'stopped' | 'failed' } | null;
  ended: { outcome: 'completed' | 'stopped' | 'failed'; node: string | null; at: string } | null;
  /** Iterations superseded by the most recent apply() (executor writes SUPERSEDED sentinels). */
  lastSuperseded: { node: string; iter: number }[];
  startedAt: string | null;
  eventCount: number;
  /** What a notification hook may tell of, in the order it happened. */
  lifecycle: Lifecycle[];
  /**
   * A Retry, Restart or Re-integrate whose first events are there and whose `node_reactivate` is not. An engine
   * writes them right after each other, so in the log of one that is gone it was cut short.
   */
  halfway: { action: 'retry' | 'restart' | 'reintegrate'; node: string } | null;
}

/** One thing that happened to the run and is worth telling. Derived from the log alone: the same on every replay. */
export interface Lifecycle {
  /** `gate/<node>/<iter>#<seq>`, `hold/<hold id>#<seq>`, `stalled#<seq>` or `ended#<seq>`; `seq` is the event's number. */
  id: string;
  seq: number;
  event: 'gate' | 'hold' | 'finish';
  at: string;
  node?: string;
  iter?: number;
  /** Of a hold; `stalled` when nothing is left that could go on by itself. */
  reason?: HoldReason | 'stalled';
  detail?: string;
  edge?: string;
  /** Of the end, and the end node that was reached (null: it was stopped). */
  outcome?: 'completed' | 'stopped' | 'failed';
  end_node?: string | null;
}

export type DerivedRunState =
  | { state: 'ended'; outcome: 'completed' | 'stopped' | 'failed' }
  | { state: 'running'; waitingOnYou: number }
  | { state: 'paused'; reason: 'gate' | 'needs you' | 'you paused' | 'stalled' };

/** One SHA's status over several test nodes: any failure fails it, else any real pass passes it, else SKIPPED. */
export function mergeTestStatus(statuses: readonly TestStatus[]): TestStatus {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('passed')) return 'passed';
  return 'skipped';
}

function newNodeRun(n: WorkflowNode): NodeRun {
  return {
    id: n.id,
    type: n.type,
    iter: 0,
    phase: 'idle',
    activeGen: null,
    arrivals: [],
    pending: [],
    completed: null,
    history: [],
    blockId: null,
    sessionId: null,
    sessionIter: null,
    intentSessionId: null,
    spawn: 'none',
    spawnKey: null,
    send: 'none',
    shell: 'none',
    shellPid: null,
    shellExit: null,
    nudged: false,
    gateNote: null,
  };
}

export class RunCore {
  readonly graph: Graph;
  readonly wf: Workflow;
  readonly state: RunState;
  private readonly rank: Map<string, number>;
  /** Nothing can go on by itself any more, and that has been told. */
  private stalled = false;
  /** Timestamp of the event being applied (for derived records). */
  private now = '';
  /** How often each thing changed so far that a decision may rely on (`countChanges`): `run`, `gate:<id>`, `sha:<commit>`. */
  private readonly changes = new Map<string, { basis: string; count: number }>();

  constructor(wf: Workflow) {
    this.wf = wf;
    this.graph = new Graph(wf);
    this.rank = this.graph.ranks();
    this.state = {
      meta: null,
      rexSession: null,
      canvasBlock: null,
      generation: 0,
      nodes: new Map(wf.nodes.map((n) => [n.id, newNodeRun(n)])),
      traversals: new Map(this.graph.edges.filter((e) => e.loop).map((e) => [e.id, 0])),
      joins: new Map(wf.nodes.filter((n) => n.type === 'join').map((n) => [n.id, new Map()])),
      dispatch: new Map(),
      holds: new Map(),
      overrides: [],
      tests: new Map(),
      testsByNode: new Map(),
      approvedSha: null,
      bindings: new Map(),
      clearedHolds: new Set(),
      baseSha: null,
      transitions: [],
      signals: new Map(),
      gateDecisions: [],
      paused: false,
      stopped: false,
      endReached: null,
      ended: null,
      lastSuperseded: [],
      startedAt: null,
      eventCount: 0,
      lifecycle: [],
      halfway: null,
    };
  }

  node(id: string): NodeRun {
    const n = this.state.nodes.get(id);
    if (!n) throw new Error(`unknown node "${id}"`);
    return n;
  }

  def(id: string): WorkflowNode {
    return this.graph.node(id);
  }

  /** Arrivals a Retry / Restart would replay (the current or last activation's); empty: nothing to re-run. */
  replayArrivals(id: string): Arrival[] {
    const n = this.node(id);
    return n.arrivals.length ? n.arrivals : (n.history.at(-1)?.arrivals ?? []);
  }

  // ---------------------------------------------------------------------------
  // Event application
  // ---------------------------------------------------------------------------

  apply(ev: RunEvent): void {
    const { holds, ended } = this.state;
    const held = new Set(holds.keys());
    this.advance(ev);
    this.countChanges();
    this.tell(ev, held, !!ended);
  }

  /**
   * How often what a decision at gate `id` about commit `head` relies on has changed: the tests and overrides of that very
   * commit, the overrides that are about none, the base, and how far the gate's own loops are used up. It only grows, so a
   * change that is undone later still tells itself from none, and it comes from the log alone, so an engine that is started
   * anew counts the same. What other steps do meanwhile does not count, nor what becomes known of another commit.
   */
  consentGeneration(id: string, head: string | null): number {
    return ['run', `gate:${id}`, ...(head ? [`sha:${head}`] : [])].reduce((sum, k) => sum + (this.changes.get(k)?.count ?? 0), 0);
  }

  private countChanges(): void {
    const gates = this.pendingGates();
    if (!gates.length) return;
    const s = this.state;
    const note = (key: string, of: unknown) => {
      const basis = JSON.stringify(of);
      const was = this.changes.get(key);
      if (was?.basis !== basis) this.changes.set(key, { basis, count: (was?.count ?? 0) + 1 });
    };
    note('run', [s.overrides.filter((o) => !o.sha), s.baseSha]);
    for (const { id } of gates) note(`gate:${id}`, this.graph.outEdges(id).flatMap((e) => (e.loop ? [[e.id, s.traversals.get(e.id) ?? 0]] : [])));
    for (const sha of new Set([...s.testsByNode.keys(), ...s.overrides.flatMap((o) => o.sha ?? [])])) note(`sha:${sha}`, [s.overrides.filter((o) => o.sha === sha), ...(s.testsByNode.get(sha) ?? [])]);
  }

  /** Notes what this event brought about that is worth telling, holds that routing raised included. */
  private tell(ev: RunEvent, held: ReadonlySet<string>, wasOver: boolean): void {
    const s = this.state;
    // Nothing that comes after the end is news of the run.
    if (wasOver) return;
    const seq = s.eventCount;
    const add = (id: string, event: Lifecycle['event'], o: Partial<Lifecycle> = {}) => void s.lifecycle.push({ id: `${id}#${seq}`, seq, event, at: ev.at, ...o });
    if (ev.t === 'node_activated' && this.node(ev.node).type === 'gate') add(`gate/${ev.node}/${ev.iter}`, 'gate', { node: ev.node, iter: ev.iter });
    for (const h of s.holds.values()) {
      if (!held.has(h.id)) add(`hold/${h.id}`, 'hold', { node: h.node, iter: h.iter, reason: h.reason, detail: h.detail, ...(h.edge ? { edge: h.edge } : {}) });
    }
    if (s.ended) {
      add('ended', 'finish', { outcome: s.ended.outcome, end_node: s.ended.node });
      return;
    }
    // In the middle of a Retry nothing is under way, but something is about to be: the next engine finishes one that was cut short.
    if (s.halfway || s.endReached || !s.meta) return;
    const d = this.derived();
    // A pause hides a stall; it neither ends one nor makes one.
    if (d.state === 'paused' && d.reason === 'you paused') {
      if (this.readyNodes().length || s.holds.size || this.pendingGates().length) this.stalled = false;
      return;
    }
    const now = d.state === 'paused' && d.reason === 'stalled';
    if (now && !this.stalled) add('stalled', 'hold', { reason: 'stalled', detail: 'nothing is running and nothing can start' });
    this.stalled = now;
  }

  private advance(ev: RunEvent): void {
    const s = this.state;
    s.eventCount++;
    s.lastSuperseded = [];
    this.now = ev.at;
    switch (ev.t) {
      case 'run_started': {
        const { t: _t, at: _at, ...meta } = ev;
        s.meta = meta;
        s.baseSha = meta.base_sha;
        s.bindings = new Map(Object.entries(meta.bindings ?? {}));
        s.startedAt = ev.at;
        const start = this.graph.start;
        if (start) {
          // The start node "completes" immediately with port `out`.
          const n = this.node(start.id);
          s.generation++;
          n.iter = 1;
          n.history.push({ iter: 1, generation: s.generation, activatedAt: ev.at, completedAt: ev.at, verdicts: ['out'], status: 'ok', arrivals: [], usage: null });
          this.complete(start.id, { iter: 1, generation: s.generation, status: 'ok', verdicts: ['out'], data: {}, summary: null, error: null, at: ev.at, manual: false, snapshot: null });
        }
        return;
      }
      case 'rex_session':
        s.rexSession = ev.session_id;
        s.canvasBlock = ev.canvas_block;
        return;
      case 'node_activated': {
        const n = this.node(ev.node);
        if (s.halfway?.node === ev.node) s.halfway = null;
        n.iter = ev.iter;
        n.phase = 'active';
        n.activeGen = ev.generation;
        n.arrivals = ev.arrivals;
        n.pending = n.pending.filter((p) => !ev.arrivals.some((a) => sameArrival(a, p)));
        n.send = 'none';
        n.shell = 'none';
        n.shellPid = null;
        n.shellExit = null;
        n.nudged = false;
        n.gateNote = null;
        n.history.push({ iter: ev.iter, generation: ev.generation, activatedAt: ev.at, completedAt: null, verdicts: null, status: 'active', arrivals: ev.arrivals, usage: null });
        this.dropHolds(n.id); // holds are about an earlier iteration
        n.spawn = 'none'; // delivery state is per activation; blockId/sessionId persist for continue/reuse
        n.intentSessionId = null;
        return;
      }
      case 'spawn_intent':
        this.node(ev.node).spawn = 'intent';
        this.node(ev.node).spawnKey = ev.key;
        this.node(ev.node).intentSessionId = ev.session_id ?? null;
        if (ev.session_id && ev.session_id !== this.node(ev.node).sessionId) {
          this.node(ev.node).sessionId = ev.session_id; // pre-assigned: not confirmed until the pane starts
          this.node(ev.node).sessionIter = null;
        } else if (!ev.session_id && this.node(ev.node).sessionIter !== this.node(ev.node).iter) {
          // A fresh launch whose provider reports its id later: the earlier session is not this one.
          this.node(ev.node).sessionId = null;
          this.node(ev.node).sessionIter = null;
        }
        return;
      case 'spawn_done': {
        const n = this.node(ev.node);
        n.spawn = 'done';
        n.blockId = ev.block_id;
        if (ev.session_id) n.sessionId = ev.session_id;
        // Confirmed only if this launch carried it (reported, pre-assigned or resumed by this activation).
        if (ev.session_id || (n.sessionId && n.intentSessionId === n.sessionId)) n.sessionIter = n.iter;
        n.send = 'done';
        this.syncChainRoot(n); // argv delivery: the pointer travels with the spawn
        return;
      }
      case 'spawn_failed':
        this.node(ev.node).spawn = 'failed';
        return;
      case 'send_intent':
        this.node(ev.node).send = 'intent';
        return;
      case 'send_done':
        this.node(ev.node).send = 'done';
        return;
      case 'send_failed':
        this.node(ev.node).send = 'failed';
        return;
      case 'nudge_sent':
        this.node(ev.node).nudged = true;
        return;
      case 'shell_intent':
        if (this.node(ev.node).iter === ev.iter) this.node(ev.node).shell = 'intent';
        return;
      case 'shell_started': {
        const n = this.node(ev.node);
        if (n.iter !== ev.iter) return; // a superseded iteration's command
        n.shell = 'started';
        n.shellPid = ev.pid;
        return;
      }
      case 'shell_done': {
        const n = this.node(ev.node);
        if (n.iter !== ev.iter) return;
        n.shell = 'done';
        n.shellExit = { exitCode: ev.exit_code, timedOut: ev.timed_out };
        return;
      }
      case 'node_completed':
        return this.completed(ev);
      case 'signal_received':
        s.signals.set(ev.signal_id, { node: ev.node, iter: ev.iter, data: ev.data, summary: ev.summary ?? null });
        return;
      case 'gate_decided': {
        const n = this.node(ev.node);
        const { completion } = ev;
        // The gate went on without it, or this is the same decision once more: it counts for nothing, not in part either.
        if (completion && (n.phase !== 'active' || n.iter !== ev.iter || n.activeGen !== completion.generation)) return;
        for (const o of ev.overrides ?? []) s.overrides.push({ ...o, at: ev.at });
        s.gateDecisions.push({ node: ev.node, iter: ev.iter, choice: ev.choice, note: ev.note, at: ev.at, approvedSha: ev.approved_sha, ...(ev.feedback ? { feedback: ev.feedback } : {}) });
        if (ev.approved_sha) s.approvedSha = ev.approved_sha;
        n.gateNote = ev.note;
        // In a log from before 0.3.2 a `node_completed` of its own follows.
        if (completion) this.completed({ t: 'node_completed', at: ev.at, node: ev.node, iter: ev.iter, generation: completion.generation, status: 'ok', verdicts: completion.verdicts, data: {}, summary: ev.note });
        return;
      }
      case 'hold':
        s.holds.set(ev.id, { id: ev.id, seq: s.eventCount, node: ev.node, iter: ev.iter, reason: ev.reason, detail: ev.detail, edge: ev.edge, at: ev.at });
        return;
      case 'slot_bound':
        s.bindings.set(ev.slot, ev.block_id);
        return;
      case 'base_rebased':
        s.baseSha = ev.sha;
        if (ev.reason === 'reintegrate') s.approvedSha = null; // a new integration needs a new approval
        return;
      case 'hold_cleared':
        if (ev.action === 'retry' || ev.action === 'restart') {
          const node = s.holds.get(ev.id)?.node;
          if (node) s.halfway = { action: ev.action, node };
        }
        s.holds.delete(ev.id);
        s.clearedHolds.add(ev.id);
        return;
      case 'loop_reset':
        s.traversals.set(ev.edge, 0);
        return;
      case 'node_reactivate': {
        s.halfway = null;
        // Re-queue the node with the arrivals of its last activation (Retry / Restart fresh).
        const n = this.node(ev.node);
        const replay = this.replayArrivals(ev.node);
        // Never activate a node out of nothing: one that never received inputs has nothing to re-run.
        if (!replay.length) return;
        if (n.phase === 'active') {
          this.supersede(n);
        }
        n.phase = n.completed ? 'done' : 'idle';
        // Keep tokens that queued while the node was active (they are newer than the replay).
        n.pending = [...replay, ...n.pending.filter((p) => !replay.some((r) => sameArrival(r, p)))];
        if (ev.reason === 'restart') {
          n.sessionId = null;
          n.sessionIter = null;
          n.blockId = null;
          n.spawn = 'none';
        }
        return;
      }
      case 'node_cancelled': {
        const n = this.node(ev.node);
        if (ev.reason === 'reintegrate') s.halfway = { action: 'reintegrate', node: ev.node };
        if (n.phase === 'active' && n.iter === ev.iter) {
          n.phase = 'cancelled';
          n.activeGen = null;
          s.lastSuperseded.push({ node: n.id, iter: n.iter }); // a late `done` is refused
          const rec = n.history.find((h) => h.iter === ev.iter);
          if (rec) {
            rec.status = 'cancelled';
            rec.completedAt = ev.at;
          }
        }
        return;
      }
      case 'override':
        if (ev.orphan) return;
        s.overrides.push({ kind: ev.kind, node: ev.node, sha: ev.sha, note: ev.note, at: ev.at });
        return;
      case 'session_changed': {
        const n = this.node(ev.node);
        n.sessionId = ev.session_id;
        n.sessionIter = ev.session_id ? n.iter : null;
        if (ev.block_id !== null) n.blockId = ev.block_id;
        this.syncChainRoot(n);
        return;
      }
      case 'brief_published':
        return;
      case 'run_paused':
        s.paused = true;
        return;
      case 'run_resumed':
        s.paused = false;
        return;
      case 'run_stopped':
        s.stopped = true;
        s.paused = true;
        s.ended = { outcome: 'stopped', node: null, at: ev.at };
        return;
      case 'run_ended':
        s.ended = { outcome: ev.outcome, node: ev.end_node, at: ev.at };
        return;
    }
  }

  private completed(ev: EventOf<'node_completed'>): void {
    const s = this.state;
    const n = this.node(ev.node);
    if (n.phase !== 'active' || n.iter !== ev.iter || n.activeGen !== ev.generation) return; // stale (superseded)
    if (s.halfway?.node === ev.node) s.halfway = null;
    const rec = n.history.find((h) => h.iter === ev.iter);
    if (rec) {
      rec.completedAt = ev.at;
      rec.verdicts = ev.verdicts;
      rec.summary = ev.summary ?? null;
      rec.manual = !!ev.manual;
      rec.status = ev.status;
      rec.usage = ev.usage ?? null;
    }
    if (ev.session_id) {
      n.sessionId = ev.session_id;
      n.sessionIter = n.iter;
      this.syncChainRoot(n);
    }
    this.dropHolds(n.id); // resolved in the pane: the agent finished after all
    const def = this.def(ev.node);
    if (def.type === 'shell' && def.role === 'test' && ev.test_sha) {
      // Logs from before test_status existed: derive it from the frozen params (deterministic), and
      // by outcome as the live path does (a no-op that was killed or timed out failed).
      const ok = ev.verdicts.includes('ok');
      const derived: TestStatus = !ok ? 'failed' : testCommand(def, s.meta?.params ?? {})?.noop ? 'skipped' : 'passed';
      // A SHA's status merges every test node's latest run there: a no-op test finishing last must not
      // turn another node's pass into SKIPPED, nor hide its failure. A node's re-run replaces its own result.
      const byNode = s.testsByNode.get(ev.test_sha) ?? new Map<string, TestStatus>();
      byNode.set(ev.node, ev.test_status ?? derived);
      s.testsByNode.set(ev.test_sha, byNode);
      s.tests.set(ev.test_sha, mergeTestStatus([...byNode.values()]));
    }
    this.complete(ev.node, {
      iter: ev.iter,
      generation: ev.generation,
      status: ev.status,
      verdicts: ev.verdicts,
      data: ev.data,
      summary: ev.summary ?? null,
      error: ev.error ?? null,
      at: ev.at,
      manual: !!ev.manual,
      snapshot: ev.snapshot ?? null,
    });
  }

  /** Route a completion: loops (with invalidation) first, then all forward deliveries. */
  private complete(nodeId: string, c: Completion): void {
    const s = this.state;
    const n = this.node(nodeId);
    n.phase = 'done';
    n.activeGen = null;
    n.completed = c;
    s.generation++;
    const ports = c.status === 'error' ? ['error'] : c.verdicts;
    const def = this.def(nodeId);
    const optional = new Set(nodePorts(def).optional);

    // Arm dispatched joins whose dispatcher just completed (before any delivery).
    for (const j of this.wf.nodes) {
      if (j.type !== 'join' || j.mode !== 'dispatched' || j.dispatcher !== nodeId) continue;
      const branches = this.graph.dispatchBranches(j.id, nodeId);
      const fired = new Set(ports);
      const members = new Set<string>();
      for (const [p, b] of branches) if (fired.has(p)) for (const x of b) members.add(x);
      const expected = this.graph.inEdges(j.id).filter((e) => members.has(e.from)).map((e) => e.id);
      if (expected.length) s.dispatch.set(j.id, { generation: s.generation, expected });
      else s.dispatch.delete(j.id);
    }

    const routes = this.resolve(nodeId, ports);
    const suppressed = ports.flatMap((p) => this.graph.outEdges(nodeId, p)).filter((e) => !routes.some((r) => r.edge === e)).map((e) => e.id);

    const deliveries: { edge: GraphEdge; to: string; loop: boolean; exhausted: boolean }[] = [];
    for (const port of ports) {
      if (!this.graph.outEdges(nodeId, port).length) {
        if (def.type !== 'end') {
          const id = `${nodeId}:${c.iter}:unconnected:${port}`;
          s.holds.set(id, {
            id,
            seq: s.eventCount,
            node: nodeId,
            iter: c.iter,
            reason: 'unconnected_port',
            detail: optional.has(port) ? `port "${port}" fired but is not connected` : `port "${port}" has no outgoing edge`,
            at: c.at,
          });
        }
        continue;
      }
      for (const { edge: e, to, kind, traversals = 0, max } of routes.filter((r) => r.edge.port === port)) {
        if (to === null) {
          const id = `${nodeId}:${c.iter}:exhausted:${e.id}`;
          const also = suppressed.length ? `; not taken with it: ${suppressed.join(', ')}` : '';
          s.holds.set(id, { id, seq: s.eventCount, node: nodeId, iter: c.iter, reason: 'loop_exhausted', detail: `loop ${e.id} reached max_traversals ${max}${also}`, edge: e.id, at: c.at });
          continue;
        }
        if (kind === 'loop') {
          s.traversals.set(e.id, traversals + 1);
          this.fireBackEdge(e);
        }
        deliveries.push({ edge: e, to, loop: kind === 'loop', exhausted: kind === 'exhausted' });
      }
    }
    c.delivered = deliveries.length > 0;
    for (const d of deliveries) {
      const arrival: Arrival = {
        edge: d.edge.id,
        from: nodeId,
        port: d.edge.port,
        iter: c.iter,
        generation: c.generation,
        verdicts: c.verdicts,
        loop: d.loop,
        ...(d.exhausted ? { exhausted: true } : {}),
        ...(this.def(nodeId).type === 'join' && n.arrivals.length ? { via: n.arrivals } : {}),
      };
      // First, because a join that this makes fire delivers in turn.
      const { via: _via, ...sent } = deliveryOf(arrival);
      s.transitions.push({ ...sent, sequence: (s.transitions.at(-1)?.sequence ?? 0) + 1 });
      if (s.transitions.length > MAX_TRANSITIONS) s.transitions.shift();
      this.deliver(d.to, arrival);
    }
  }

  /**
   * Which edges a completion on `ports` takes now, those of a port together and its loops first; `complete` goes by it, and
   * so does what a decision is said to do. The loop edges are ONE batch (e.g. a reviewer's revise_1 + revise_2). If any of
   * them is used up, none of them fires: the batch goes to the used-up edges' on_exhausted routes (or holds: `to` null)
   * instead. Firing the rest would let the exhaustion target (say a review gate → integration) run while a sibling
   * revision is outstanding, against a join whose input the back-edge just invalidated.
   */
  private resolve(nodeId: string, ports: readonly string[]): (Omit<AuditRoute, 'edge'> & { edge: GraphEdge })[] {
    const used = (e: GraphEdge) => this.state.traversals.get(e.id) ?? 0;
    const max = (e: GraphEdge) => e.maxTraversals ?? 1;
    const edges = ports.flatMap((p) => {
      const of = this.graph.outEdges(nodeId, p);
      return [...of.filter((e) => e.loop), ...of.filter((e) => !e.loop)];
    });
    const spent = edges.some((e) => e.loop && used(e) >= max(e));
    return edges.flatMap((edge): (Omit<AuditRoute, 'edge'> & { edge: GraphEdge })[] => {
      if (!edge.loop) return [{ edge, to: edge.to, kind: 'forward' }];
      const loop = { edge, traversals: used(edge), max: max(edge) };
      if (!spent) return [{ ...loop, to: edge.to, kind: 'loop' }];
      if (used(edge) < max(edge)) return [];
      return [{ ...loop, to: edge.onExhausted && edge.onExhausted !== 'blocked' ? edge.onExhausted : null, kind: 'exhausted' }];
    });
  }

  /** Where the run goes on if the node completes with `port` now. */
  routesOf(nodeId: string, port: string): AuditRoute[] {
    return this.resolve(nodeId, [port]).map((r) => ({ ...r, edge: r.edge.id }));
  }

  /** Back-edge u → v fired: new generation, supersede R(v), reset inner loops, invalidate joins. */
  private fireBackEdge(e: GraphEdge): void {
    const s = this.state;
    const v = e.to;
    const u = e.from;
    s.generation++;
    const R = this.graph.invalidationSet(v);
    for (const x of R) {
      const xn = this.node(x);
      if (xn.phase === 'active') this.supersede(xn);
      xn.pending = xn.pending.filter((p) => !R.has(p.from));
      // Completions of the superseded round (all but the one firing this back-edge right now) are stale:
      // a completion whose outputs routing stopped may no longer be re-run with that round's inputs, and
      // the routing holds it raised are about a round that no longer exists (left in place, they would
      // also hold the node's next activation).
      const firing = x === u ? xn.completed : null;
      if (xn.completed && xn.completed !== firing) xn.completed.invalidated = true;
      for (const [id, h] of s.holds) {
        if (h.node === x && ROUTING_HOLDS.has(h.reason) && !(x === u && h.iter === xn.iter)) s.holds.delete(id);
      }
    }
    // Reset counters of inner loops u2 → v2 (ARCHITECTURE §3.2 step 4).
    for (const e2 of this.graph.edges) {
      if (!e2.loop || e2.id === e.id) continue;
      if (!R.has(e2.from)) continue;
      if (!(R.has(e2.to) || e2.to === v)) continue;
      if (e2.from === u) continue;
      if (this.graph.forwardReach(e2.from).has(u)) s.traversals.set(e2.id, 0);
    }
    // Partial join invalidation.
    for (const [jid, inputs] of s.joins) {
      if (!R.has(jid)) continue;
      for (const [eid, inp] of inputs) if (R.has(inp.arrival.from)) inputs.delete(eid);
      const d = s.dispatch.get(jid);
      const jdef = this.def(jid);
      if (d && jdef.type === 'join' && jdef.dispatcher && R.has(jdef.dispatcher)) s.dispatch.delete(jid);
    }
    if (s.endReached && R.has(s.endReached.node)) s.endReached = null;
  }

  private supersede(n: NodeRun): void {
    const rec = n.history.find((h) => h.iter === n.iter);
    if (rec && rec.status === 'active') {
      rec.status = 'superseded';
      rec.completedAt = this.now;
    }
    this.state.lastSuperseded.push({ node: n.id, iter: n.iter });
    n.phase = n.completed ? 'done' : 'idle';
    n.activeGen = null;
    this.dropHolds(n.id); // nothing of that iteration is waited for any more
  }

  private deliver(to: string, a: Arrival): void {
    const s = this.state;
    const def = this.def(to);
    const n = this.node(to);
    if (def.type === 'join') {
      s.joins.get(to)!.set(a.edge, { arrival: a, fresh: true });
      this.tryFireJoin(to);
      return;
    }
    if (def.type === 'end') {
      n.iter++;
      n.phase = 'done';
      n.arrivals = [a];
      n.history.push({ iter: n.iter, generation: s.generation, activatedAt: this.now, completedAt: this.now, verdicts: [], status: 'ok', arrivals: [a], usage: null });
      if (!s.endReached) {
        s.endReached = { node: to, outcome: def.outcome };
        // Cancel pending gates and waits: nobody needs to decide them, or to tell them anything, any more.
        for (const g of this.wf.nodes) {
          const gn = this.node(g.id);
          if ((g.type === 'gate' || g.type === 'wait') && gn.phase === 'active') {
            gn.phase = 'cancelled';
            gn.activeGen = null;
            const rec = gn.history.find((h) => h.iter === gn.iter);
            if (rec) {
              rec.status = 'cancelled';
              rec.completedAt = this.now;
            }
          }
        }
      }
      return;
    }
    n.pending.push(a);
  }

  private tryFireJoin(jid: string): void {
    const s = this.state;
    const def = this.def(jid);
    if (def.type !== 'join') return;
    const inputs = s.joins.get(jid)!;
    let fire: Arrival[] | null = null;
    if (def.mode === 'all') {
      const expected = this.graph.inEdges(jid).map((e) => e.id);
      const all = expected.every((e) => inputs.has(e));
      const anyFresh = expected.some((e) => inputs.get(e)?.fresh);
      if (all && anyFresh) {
        fire = expected.map((e) => inputs.get(e)!).filter((i) => i.fresh).map((i) => i.arrival);
        for (const e of expected) inputs.get(e)!.fresh = false;
      }
    } else {
      const d = s.dispatch.get(jid);
      if (!d) return;
      const ok = d.expected.every((e) => {
        const i = inputs.get(e);
        return i && i.arrival.generation >= d.generation;
      });
      if (ok) {
        fire = d.expected.map((e) => inputs.get(e)!.arrival);
        for (const e of d.expected) inputs.get(e)!.fresh = false;
        s.dispatch.delete(jid);
      }
    }
    if (!fire) return;
    const n = this.node(jid);
    n.iter++;
    n.arrivals = fire;
    s.generation++;
    n.history.push({ iter: n.iter, generation: s.generation, activatedAt: this.now, completedAt: this.now, verdicts: ['out'], status: 'ok', arrivals: fire, usage: null });
    n.phase = 'active';
    n.activeGen = s.generation;
    this.complete(jid, { iter: n.iter, generation: s.generation, status: 'ok', verdicts: ['out'], data: {}, summary: null, error: null, at: this.now, manual: false, snapshot: null });
  }

  // ---------------------------------------------------------------------------
  // Queries used by the scheduler / reconciler / canvas
  // ---------------------------------------------------------------------------

  /** Nodes with pending tokens that are not currently active, in deterministic (rank, id) order. */
  readyNodes(): string[] {
    const out: string[] = [];
    for (const n of this.state.nodes.values()) {
      if (n.pending.length && n.phase !== 'active') out.push(n.id);
    }
    return out.sort((a, b) => (this.rank.get(a) ?? 0) - (this.rank.get(b) ?? 0) || a.localeCompare(b));
  }

  activeAgentCount(): number {
    let c = 0;
    for (const n of this.state.nodes.values()) if (n.type === 'agent' && n.phase === 'active') c++;
    return c;
  }

  /** Nodes that are actively running (not waiting on a human): a wait step too, for it goes on without one. */
  activeNodes(): NodeRun[] {
    return [...this.state.nodes.values()].filter((n) => n.phase === 'active' && n.type !== 'gate');
  }

  pendingGates(): NodeRun[] {
    return [...this.state.nodes.values()].filter((n) => n.type === 'gate' && n.phase === 'active');
  }

  /**
   * Which ready nodes may activate now (pause / stop / end / max_parallel).
   * Returns `{ activate, queued }`.
   */
  schedule(): { activate: string[]; queued: string[] } {
    const s = this.state;
    const ready = this.readyNodes();
    if (s.ended || s.stopped || s.paused || s.endReached) return { activate: [], queued: s.endReached || s.ended ? [] : ready };
    // "base branch moved since run start" blocks the whole run until Re-integrate or Stop.
    for (const h of s.holds.values()) if (h.reason === 'base_moved') return { activate: [], queued: ready };
    let slots = this.wf.max_parallel - this.activeAgentCount();
    const activate: string[] = [];
    const queued: string[] = [];
    // One pane per session group: a node waits while another member of its reuse chain / attach slot runs.
    // A shell step in an agent's worktree is a member too: nobody else may write there meanwhile.
    const busy = new Set<string>();
    for (const n of this.state.nodes.values()) {
      const group = this.workspaceGroup(n.id);
      if (group && this.occupies(n)) busy.add(group);
    }
    for (const id of ready) {
      const shell = this.def(id).type === 'shell' ? this.workspaceGroup(id) : null;
      if (shell) {
        // The worktree is made when its agent first starts: that goes first where both are ready.
        const owner = this.node(shell.slice('session:'.length));
        if (busy.has(shell) || (!owner.iter && owner.pending.length)) {
          queued.push(id);
          continue;
        }
        busy.add(shell);
      } else if (this.def(id).type === 'agent') {
        const group = this.paneGroup(id);
        if (slots <= 0 || busy.has(group)) {
          queued.push(id);
          continue;
        }
        busy.add(group);
        slots--;
      }
      activate.push(id);
    }
    return { activate, queued };
  }

  /** The pane an agent node runs in: its attach slot, or the root of its `session: reuse:` chain. */
  paneGroup(nodeId: string): string {
    const d = this.def(nodeId);
    if (d.type === 'agent' && d.target === 'attach') return `slot:${d.slot ?? d.id}`;
    return `session:${this.sessionRootId(nodeId)}`;
  }

  /**
   * The checkout and pane a node must have to itself while it runs: that of an agent's session, or, for a
   * shell step with `cwd: "worktree:<node>"`, of the agent it works for. Null for every other node.
   */
  workspaceGroup(nodeId: string): string | null {
    const d = this.def(nodeId);
    if (d.type === 'agent') return this.paneGroup(nodeId);
    const cwd = d.type === 'shell' ? parseCwd(d.cwd) : null;
    return cwd?.kind === 'worktree' ? `session:${this.sessionRootId(cwd.node)}` : null;
  }

  /**
   * Whether `n` has its workspace group now. A shell step that was held before its command started has
   * not: what it waits for may be the agent's own next pass.
   */
  private occupies(n: NodeRun): boolean {
    return n.phase === 'active' && (n.type !== 'shell' || n.shell !== 'none' || !this.isHeld(n.id));
  }

  /** The node that is at work in the worktree which shell step `nodeId` is about to start in, or null. */
  worktreeUser(nodeId: string): string | null {
    const group = this.workspaceGroup(nodeId);
    for (const n of this.state.nodes.values()) {
      if (n.id === nodeId || n.phase !== 'active' || this.workspaceGroup(n.id) !== group) continue;
      if (n.type === 'agent' || n.shell !== 'none') return n.id;
    }
    return null;
  }

  /** Event to activate `id` now (consumes its pending arrivals). */
  activationEvent(id: string): Omit<EventOf<'node_activated'>, 'at'> {
    const n = this.node(id);
    return { t: 'node_activated', node: id, iter: n.iter + 1, generation: this.state.generation, arrivals: [...n.pending] };
  }

  /** `ended` precedence → `running` → `paused` (ARCHITECTURE §3.1). `liveWaiting` = agents blocked/quiet per Rex. */
  derived(liveWaiting: ReadonlySet<string> = new Set()): DerivedRunState {
    const s = this.state;
    if (s.ended) return { state: 'ended', outcome: s.ended.outcome };
    const active = this.activeNodes().filter((n) => !liveWaiting.has(n.id) && !this.isHeld(n.id));
    const gates = this.pendingGates().length;
    const needsYou = s.holds.size + [...liveWaiting].length;
    if (active.length) return { state: 'running', waitingOnYou: gates + needsYou };
    if (s.paused) return { state: 'paused', reason: 'you paused' };
    if (gates) return { state: 'paused', reason: 'gate' };
    if (needsYou) return { state: 'paused', reason: 'needs you' };
    // Between one step and the next, what is ready starts by itself: that waits for nobody.
    if (this.readyNodes().length && !s.endReached) return this.schedule().activate.length ? { state: 'running', waitingOnYou: 0 } : { state: 'paused', reason: 'needs you' };
    // Its end was reached, and only has to be written down.
    if (this.readyToEnd()) return { state: 'running', waitingOnYou: 0 };
    return { state: 'paused', reason: 'stalled' };
  }

  isHeld(nodeId: string): boolean {
    for (const h of this.state.holds.values()) if (h.node === nodeId) return true;
    return false;
  }

  /** Root of a `session: reuse:` chain (the node itself when it owns its session). */
  sessionRootId(nodeId: string): string {
    return this.graph.sessionRoot(nodeId);
  }

  /** A reuse-chain member's pane/session is the chain's: keep the root (which later members consult) current. */
  private syncChainRoot(n: NodeRun): void {
    const rootId = this.sessionRootId(n.id);
    if (rootId === n.id) return;
    const r = this.node(rootId);
    if (n.blockId) r.blockId = n.blockId;
    if (n.sessionId && n.sessionId !== r.sessionId) {
      r.sessionId = n.sessionId;
      r.sessionIter = r.iter;
    } else if (n.sessionId && r.sessionIter === null) r.sessionIter = r.iter;
  }

  /**
   * Liveness/delivery holds a node's later progress makes moot. Routing holds (an exhausted loop, an
   * unconnected port) and base_moved stay until a human acts on them.
   */
  private dropHolds(nodeId: string): void {
    for (const [id, h] of this.state.holds) if (h.node === nodeId && !KEEP_HOLDS.has(h.reason)) this.state.holds.delete(id);
  }

  /** True once an end was reached and nothing is still running: the run may be closed. */
  readyToEnd(): boolean {
    const s = this.state;
    return !!s.endReached && !s.ended && this.activeNodes().length === 0;
  }

  /** Allowed ports a human may fire via "Complete manually" (never on gates). */
  manualPorts(nodeId: string): string[] {
    const def = this.def(nodeId);
    if (def.type === 'gate' || def.type === 'start' || def.type === 'end' || def.type === 'join') return [];
    const p = nodePorts(def);
    return [...p.main, ...p.optional].filter((port) => this.graph.outEdges(nodeId, port).length > 0);
  }

  gateChoiceIds(nodeId: string): string[] {
    const def = this.def(nodeId);
    return def.type === 'gate' ? gateChoices(def).map((c) => c.id) : [];
  }
}

function sameArrival(a: Arrival, b: Arrival): boolean {
  return a.edge === b.edge && a.iter === b.iter && a.generation === b.generation;
}

/** An arrival as the canvas is told of it. */
export function deliveryOf(a: Arrival): EdgeDelivery {
  return {
    edgeId: a.edge,
    fromIteration: a.iter,
    generation: a.generation,
    kind: a.exhausted ? 'exhausted' : a.loop ? 'loop' : 'forward',
    ...(a.via ? { via: a.via.map(deliveryOf) } : {}),
  };
}

/**
 * A log as it counts. An engine from before protocol 5 wrote what a decision overrides right before the decision; if it
 * died in between, nobody decided anything, and the override must not vouch for whatever is decided later. So it only
 * counts with the decision of that same kind of engine that comes next, for the same gate, in the iteration that waits,
 * and about the same commit. A decision that says itself what it overrides has nothing to do with it. The event stays in
 * its place (the numbers of all later ones are in the ids of holds and notifications), but does nothing.
 */
export function settleLog(events: readonly RunEvent[]): RunEvent[] {
  const iter = new Map<string, number>();
  return events.map((e, i) => {
    if (e.t === 'node_activated') iter.set(e.node, e.iter);
    if (e.t !== 'override' || (e.kind !== 'test_override' && e.kind !== 'untested_ack')) return e;
    const next = events[i + 1];
    const mine = next?.t === 'gate_decided' && !next.completion && !next.overrides && next.node === e.node && next.iter === iter.get(e.node)
      && (!next.approved_sha || !e.sha || next.approved_sha === e.sha);
    return mine ? e : { ...e, orphan: true };
  });
}

/** Build a core and replay a log. */
export function replay(wf: Workflow, events: Iterable<RunEvent>): RunCore {
  const core = new RunCore(wf);
  for (const ev of settleLog([...events])) core.apply(ev);
  return core;
}
