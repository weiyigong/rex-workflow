/**
 * Level-triggered reconciler for one run (ARCHITECTURE §4).
 *
 * Every pass compares the derived run state (RunCore, rebuilt from events.jsonl) with the world
 * (files on disk, Rex panes, shell children) and performs the missing side effects. Every external
 * side effect is bracketed by intent / outcome events, so a crash at any point is repaired by the
 * next pass after replay. Passes are serialized per run.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type AgentDefinition, resolveAgent } from '../schema/agents.ts';
import { AGENT_REPORTED, heldByError } from '../schema/attention.ts';
import type { Arrival, HoldReason, NewEvent, OverrideRecord, RunEvent, TestStatus, Usage, WorkspaceKind } from '../schema/events.ts';
import { WITHHELD, shownBase } from '../schema/fileNames.ts';
import { nonGitRefusal } from '../schema/gitNeeds.ts';
import { type InputJson, ResultJsonSchema, checkSignalData, formatTicket } from '../schema/io.ts';
import { type ConfirmInfo, type DiffStatus, type GateAnswer, type IpcMethods, type NodeView, type RunSnapshot, WHOLE_DECISIONS } from '../schema/ipc.ts';
import { redactSecrets } from '../schema/redact.ts';
import { displayCommand, runsNothing, testCommand } from '../schema/shell.ts';
import { isoTime, signalCommand, signalFields, signalIdProblem, waitDeadline } from '../schema/signal.ts';
import { SHELL_RESULT_VAR, type ShellRunVar, parseTemplate } from '../schema/template.ts';
import { type AgentNode, type GateNode, type ShellNode, type WaitNode, type Workflow, type WorkflowNode, agentVerdicts, agentWorkspace, copiedPaths, gateChoices, isJsonShell, parseCwd, parseFrozenWorkflow, parseSession, portPriority } from '../schema/workflow.ts';
import { CONSUMED_MARKER } from '../cli/done.ts';
import { buildPack, loadSeen, saveSeen, selectWarm } from './contextPack.ts';
import { type Completion, type Hold, ROUTING_HOLDS, RunCore, deliveryOf, settleLog } from './core.ts';
import { discussionText } from './discussion.ts';
import { EventLog, readEvents, startedAtOf } from './eventLog.ts';
import { exists, nowIso, readJson, sha256, syncDir, writeFileAtomic, writeJsonAtomic } from './fsutil.ts';
import { type GateFile, diffRefusal, gateText } from './gateText.ts';
import { type GateReview, diffProblem, loadReview, makeRoom, saveDiff, saveReview } from './gateReview.ts';
import { HookRunner, createDeliveryFile } from './hooks.ts';
import { commitCount, currentBranch, diffRange, findCommit, git, gitOut, headSha, revParse, snapshot, workingTree } from './git.ts';
import { binPath, daemonEnv } from './ipcClient.ts';
import { ITER_FILES, RunPaths, nonGitRunDir } from './paths.ts';
import { type ProcRow, descendants, isShellName, psSnapshot, toolSubprocesses } from './procs.ts';
import { type PresentationHost, type PresentedRun, TerminalPresentationHost } from './presentationHost.ts';
import { buildPrompt, instructionsFilePath, nudgeText, pointer, roleHeader } from './prompt.ts';
import { findAgyConversations } from './providers/agy.ts';
import { findCodexThreads } from './providers/codex.ts';
import { absolutePath } from './providers/detect.ts';
import { adapterFor } from './providers/index.ts';
import { approvedTestStatus, landingText, feedbackText, flattenArrivals, formatArrivals, nodeInfo, render } from './render.ts';
import { type ProgramRecord, RexClient, equalSplit, shellBlock } from './rexClient.ts';
import { type FileCheck, GONE, checkFile, placeInside, readText, readTextChecked, realDir } from './runFiles.ts';
import { type RunInput, replySources, runInputText, sourcePaneRefusal, writeRunInputs } from './runInputs.ts';
import { type RunIndexEntry, entryPaths, readRunsIndex, reserveRunId, runPathsOf, sameDir, updateRunsIndex } from './runsIndex.ts';
import { type HostCheck, checkHost } from './sameHost.ts';
import { type ScriptDigest, hookKey, hookOfKey, hookScriptsAsync, scriptDigests, scriptDrift, stepScripts } from './scriptFiles.ts';
import { graphemes, plainLine } from './shellLog.ts';
import { readShellResult } from './shellResult.ts';
import { type ShellCommandSpec, groupAlive, groupGone, killGroup, readShellExit, readShellPid, recordTimeout, shellToken, startShell, voidShell } from './shellRunner.ts';
import { prepareIntegration, prepareScratch, prepareWorktree, refreshFromIntegration } from './workspace.ts';

export interface HostOptions {
  rex: RexClient;
  /** Where the run is shown (default: a canvas in a terminal pane). */
  presentation?: PresentationHost;
  /** Whether some canvas shows this run, or is about to, also one that the engine did not open. */
  hasCanvas?: (except?: string) => boolean;
  /** Called after every state change (canvas / status subscribers). */
  onUpdate?: (snap: RunSnapshot) => void;
  log?: (msg: string) => void;
  /** Liveness timings (tests shrink them). */
  timing?: Partial<Timing>;
  /** Send the workflow's notifications. Only the daemon does: whoever opens a run for a moment leaves them to it. */
  hooks?: { /** Pause before the first automatic retry. */ retryMs?: number };
  /** Process inspection (default: `ps` / `lsof`; unit tests inject stand-ins so they never need either). */
  procs?: ProcInspector;
}

export interface ProcInspector {
  /** All processes (quiet_after activity, tool subprocesses, agy discovery, canvas relaunch). */
  snapshot?: () => Promise<Map<number, ProcRow>>;
  /** Files the pids hold open (agy conversation discovery). */
  openFiles?: (pids: readonly number[]) => Promise<string[]>;
}

export interface Timing {
  /** No OSC 7501 record this long after spawn while the agent is foreground → "startup prompt?" */
  startupWatchdogMs: number;
  /** Debounce for `blocked` records (agy reports a transient blocked/auth at launch). */
  blockedDebounceMs: number;
  /** Status `done`/`idle` without a result this long → nudge once. */
  nudgeAfterMs: number;
  /** After a nudge, no result this long → hold `no_done_after_nudge`. */
  holdAfterNudgeMs: number;
  /** Grace after spawn before a missing/exited agent process counts as dead. */
  deadGraceMs: number;
}

const DEFAULT_TIMING: Timing = {
  startupWatchdogMs: 45_000,
  blockedDebounceMs: 3_000,
  nudgeAfterMs: 20_000,
  holdAfterNudgeMs: 180_000,
  deadGraceMs: 8_000,
};

/** Volatile per-node liveness (never logged; rebuilt by polling). */
interface Live {
  spawnedAt: number;
  lastActivity: number;
  lastStatusKey: string;
  lastCpu: number;
  status: 'starting' | 'working' | 'idle' | 'done' | 'blocked' | 'quiet' | 'dead' | 'unknown';
  blockedSince: number | null;
  idleSince: number | null;
  nudgedAt: number | null;
  sawRecord: boolean;
  detail: string | null;
  pid: number | null;
  transcriptSig: string;
}

/** What somebody who confirms a choice says they have read. */
export interface GateConsent {
  confirm_sha: string | null;
  audit_version: string | null;
  ack_untested?: string | null;
}

/** Why `consent` is not to `now`; null: it is, or nobody confirmed anything yet. */
function staleConsent(consent: GateConsent | null, now: ConfirmInfo): string | null {
  if (!consent || (consent.audit_version === null && consent.confirm_sha === null)) return null;
  if (consent.audit_version === null) return 'the confirm does not say which audit was read (audit_version)';
  if (consent.audit_version !== now.audit_version) return 'the commit, its tests, the overrides or the route of this choice changed since that was read';
  return consent.confirm_sha === (now.integration_sha ?? 'none') ? null : 'the confirm names another commit than the audit';
}
/** The longest that a timer is set for: past 2^31 ms Node would let it go off at once. */
const MAX_TIMER_MS = 2_000_000_000;
/**
 * Marks a delivery-safety hold id: `<node>:<iter>:<reason>:unconfirmed@<block>/<pid>`. Re-checked every
 * pass; "Clear" on it is the consent to deliver into exactly that process.
 */
const UNCONFIRMED = ':unconfirmed@';
/**
 * Marks a hold on a pane whose foreground is a shell (no agent): `<node>:<iter>:<reason>:noagent@<block>/<pid>`.
 * Re-checked every pass like UNCONFIRMED (the task goes in once an agent there reports ready), but
 * never a consent: nothing is ever typed into a shell prompt.
 */
const NO_AGENT = ':noagent@';
/**
 * Marks a hold on an attached pane of another host: `<node>:<iter>:missing_attach:otherhost@<block>`. Never
 * a consent, and Clear refuses it: only a Rebind helps.
 */
const OTHER_HOST = ':otherhost@';
/** The same for a pane whose host could not be told: re-checked until it is, never a consent. */
const UNKNOWN_HOST = ':unknownhost@';
const isHostHold = (id: string) => id.includes(OTHER_HOST) || id.includes(UNKNOWN_HOST);
/** Delivery-safety holds: re-checked by every delivery attempt, superseded by the next one. */
const isDeliveryHold = (id: string) => id.includes(UNCONFIRMED) || id.includes(NO_AGENT) || isHostHold(id);
/** The commit an agent's checkout was at when its iteration started (fork children start there). */
const START_SHA_FILE = 'start-sha';
/** The integration commit a `role: test` iteration runs against (written before the command starts). */
const TEST_SHA_FILE = 'test-sha';
/** Written (with the rendered command) when a `role: test` command is a no-op: tests are SKIPPED, not passed. */
const TEST_SKIPPED_FILE = 'test-skipped';
/** Author of the engine's own commits (Re-integrate merges). */
const ENGINE_GIT_IDENTITY = { GIT_AUTHOR_NAME: 'rex-wf', GIT_AUTHOR_EMAIL: 'rex-wf@localhost', GIT_COMMITTER_NAME: 'rex-wf', GIT_COMMITTER_EMAIL: 'rex-wf@localhost' };

export class RunHost {
  readonly paths: RunPaths;
  readonly wf: Workflow;
  readonly agents: Record<string, AgentDefinition>;
  core: RunCore;
  private log: EventLog;
  private readonly rex: RexClient;
  private readonly presentation: PresentationHost;
  private readonly opts: HostOptions;
  private readonly timing: Timing;
  private running = false;
  private again = false;
  private live = new Map<string, Live>();
  private spawnAttempts = new Map<string, number>();
  private shells = new Map<string, number>();
  private usageSeen = new Map<string, Usage>();
  private testShaOf = new Map<string, string | null>();
  /** `node:iter` activations that got a pane (spawn_done): Resume must not cold-start those. */
  private readonly launchedIters = new Set<string>();
  /** Hold ids a human cleared with "Clear" (consent to deliver anyway, see attachSafe). */
  private readonly consented = new Set<string>();
  /** node → iteration a pending Retry / Restart re-runs. */
  private readonly reactivated = new Map<string, number>();
  /** `node:iter` → the original iteration whose task this recovery activation repeats. */
  private readonly recoveryOf = new Map<string, number>();
  /** Nodes a Restart fresh re-queued: their next activation starts a new session. */
  private readonly restartPending = new Set<string>();
  /** `node:iter` activations a Restart fresh started (never the reused / continued session or pane). */
  private readonly freshIters = new Set<string>();
  private lastPoll = 0;
  readonly workflowChanged: boolean;

  private constructor(paths: RunPaths, wf: Workflow, agents: Record<string, AgentDefinition>, log: EventLog, events: RunEvent[], opts: HostOptions, workflowChanged: boolean) {
    this.paths = paths;
    this.wf = wf;
    this.agents = agents;
    this.log = log;
    this.rex = opts.rex;
    this.opts = opts;
    this.presentation = opts.presentation ?? new TerminalPresentationHost({ rex: opts.rex, processes: () => this.procSnapshot(), log: opts.log });
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.workflowChanged = workflowChanged;
    this.core = new RunCore(wf);
    this.firstEventAt = (events[0] as { at?: string } | undefined)?.at ?? null;
    for (const ev of settleLog(events)) this.applyLocal(ev);
  }

  private firstEventAt: string | null;
  private hooks: HookRunner | null = null;

  static open(repo: string, runId: string, opts: HostOptions): RunHost {
    const probe = runPathsOf(repo, runId);
    const frozen = readJson<FrozenWorkflow>(probe.frozenWorkflow);
    if (!frozen) throw new Error(`run ${runId}: missing ${probe.frozenWorkflow}`);
    const wf = parseFrozenWorkflow(frozen);
    const events = readEvents(probe.eventsFile);
    // createRun registers the id before it logs run_started: a run without it is still being created
    // (or its creation failed). A host opened now would have no metadata and never re-read the log.
    const started = events.find((e) => e.t === 'run_started');
    if (!started || started.t !== 'run_started') throw new Error(`run ${runId}: not started yet (no run_started in ${probe.eventsFile})`);
    const paths = new RunPaths(repo, runId, started.worktrees_root, started.workspace_kind === 'non-git' ? probe.runDir : null);
    let changed = false;
    if (frozen.source && frozen.source_sha256) {
      try {
        changed = sha256(fs.readFileSync(frozen.source)) !== frozen.source_sha256;
      } catch {
        changed = false;
      }
    }
    const log = EventLog.open(paths.eventsFile);
    const host = new RunHost(paths, wf, frozen.agents, log, events, opts, changed);
    host.logIdentity = fileIdentity(paths.eventsFile);
    host.frozenInstructions = frozen.instructions ?? null;
    host.frozenScripts = frozen.scripts ?? {};
    if (opts.hooks && wf.notifications.length) host.startHooks(opts.hooks.retryMs);
    // Before anybody can ask it something, and before any pass: see there.
    host.takeReceipts();
    host.finishDecisions();
    host.restoreFeedback();
    host.settleEnd();
    return host;
  }

  private startHooks(retryMs?: number): void {
    this.hooks = new HookRunner({
      file: this.paths.hookDeliveriesFile,
      core: this.core,
      cwd: this.paths.repo,
      env: () => {
        const PATH = this.runPath();
        return Object.fromEntries(Object.entries({ ...daemonEnv(process.env), ...(PATH ? { PATH } : {}) }).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));
      },
      current: () => this.isCurrent(),
      log: (m) => this.say(m),
      onChange: () => this.publish(),
      onCommand: (h) => {
        const was = this.frozenScripts[hookKey(h.id)];
        if (!was) return;
        // The hook does not wait for this, and neither does any run: a program can be large.
        void hookScriptsAsync(h, this.paths.repo).then((now) => {
          const drift = scriptDrift(was, now);
          if (drift && this.isCurrent()) this.warn([`hook ${h.id}: ${drift.path} changed since the run was started (was ${drift.was}, now ${drift.now})`]);
        }).catch(() => undefined);
      },
      ...(retryMs === undefined ? {} : { retryMs }),
    });
  }

  /** Notifications are being sent, or will be without anybody asking: the engine has to stay for them. */
  get hooksBusy(): boolean {
    return !!this.hooks?.busy;
  }

  /** Send notifications again that failed or are unknown. Works on an ended run too. */
  async retryHooks(which: { delivery_id?: string; all?: boolean }): Promise<string[]> {
    if (!this.hooks) throw new Error(`run ${this.runId} has no notification hooks`);
    return this.hooks.retry(which);
  }

  get hasHooks(): boolean {
    return !!this.hooks;
  }

  /** Before the engine exits: wait a moment for what is being sent, begin nothing more, write down the rest. */
  async drainHooks(ms: number): Promise<void> {
    await this.hooks?.drain(ms);
  }

  /** Identity (device, inode, birth time) of the event log this host replayed and appends to. */
  private logIdentity: string | null = null;

  /** node → instructions file content frozen at createRun (null: missing then); null for older runs (live file). */
  private frozenInstructions: Record<string, string | null> | null = null;

  /** Shell node → its script files as they were at createRun; {} for older runs. */
  private frozenScripts: Record<string, ScriptDigest[]> = {};

  /** roleHeader() of an agent node, from the instructions frozen into the run when it has them. */
  private roleOf(node: AgentNode, def: AgentDefinition): string | null {
    const f = this.frozenInstructions;
    return roleHeader(def, this.paths.repo, f && Object.hasOwn(f, node.id) ? f[node.id] : undefined);
  }

  /**
   * False once this host's run folder was deleted (or deleted and recreated for a new run with the same
   * id): the host would otherwise keep appending to an unlinked log and write into the new run's folder.
   */
  isCurrent(): boolean {
    return this.logIdentity !== null && fileIdentity(this.paths.eventsFile) === this.logIdentity;
  }

  get runId(): string {
    return this.paths.runId;
  }

  get ended(): boolean {
    return !!this.core.state.ended;
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  private applyLocal(ev: RunEvent): void {
    if (ev.t === 'spawn_intent') this.spawnAttempts.set(`${ev.node}:${ev.iter}`, (this.spawnAttempts.get(`${ev.node}:${ev.iter}`) ?? 0) + 1);
    if (ev.t === 'shell_intent') this.launched.add(`${ev.node}:${ev.iter}`);
    if (ev.t === 'shell_started') {
      this.launched.add(`${ev.node}:${ev.iter}`);
      this.shells.set(`${ev.node}:${ev.iter}`, ev.pid);
      this.shellStartedAt.set(`${ev.node}:${ev.iter}`, Date.parse(ev.at));
    }
    // Logged once nothing of it is left to wait for: what it left in the background is its own.
    if (ev.t === 'shell_done') this.over.add(`${ev.node}:${ev.iter}`);
    if (ev.t === 'spawn_done') {
      if (!this.spawnedBlocks.has(ev.node)) this.spawnedBlocks.set(ev.node, new Set());
      this.spawnedBlocks.get(ev.node)!.add(ev.block_id);
      this.launchedIters.add(`${ev.node}:${ev.iter}`);
    }
    // A human "Clear" of a delivery-safety hold is the consent to deliver into exactly that process.
    if (ev.t === 'hold_cleared' && ev.action === 'clear') this.consented.add(ev.id);
    // Retry / Restart re-run an iteration: its successor repeats that iteration's task (not a new round).
    if (ev.t === 'node_reactivate' && this.core.replayArrivals(ev.node).length) {
      this.reactivated.set(ev.node, this.core.node(ev.node).iter);
      if (ev.reason === 'restart') this.restartPending.add(ev.node);
    }
    if (ev.t === 'node_activated' && this.restartPending.delete(ev.node)) this.freshIters.add(`${ev.node}:${ev.iter}`);
    if (ev.t === 'node_activated') {
      const of = this.reactivated.get(ev.node);
      this.reactivated.delete(ev.node);
      const prev = of ? this.core.node(ev.node).history.find((h) => h.iter === of) : undefined;
      // Only a pure replay: an activation that also carries a new arrival is a genuine new round.
      if (of && prev && ev.arrivals.every((a) => prev.arrivals.some((p) => p.edge === a.edge && p.iter === a.iter && p.generation === a.generation))) {
        this.recoveryOf.set(`${ev.node}:${ev.iter}`, this.recoveryOf.get(`${ev.node}:${of}`) ?? of);
      }
    }
    if (ev.t === 'node_completed' && ev.session_id && ev.usage) this.usageSeen.set(ev.session_id, this.addUsage(this.usageSeen.get(ev.session_id), ev.usage));
    // The commit each test iteration's outcome was recorded for (null: none), so a failure's SHA
    // travels with its arrival (test overrides are pinned to it).
    if (ev.t === 'node_completed' && !this.testShaOf.has(`${ev.node}:${ev.iter}`)) {
      const d = this.wf.nodes.find((x) => x.id === ev.node);
      if (d?.type === 'shell' && d.role === 'test') this.testShaOf.set(`${ev.node}:${ev.iter}`, ev.test_sha ?? null);
    }
    this.core.apply(ev);
    for (const s of this.core.state.lastSuperseded) {
      const dir = this.paths.iterDir(s.node, s.iter);
      if (fs.existsSync(dir) && !exists(path.join(dir, ITER_FILES.superseded))) writeFileAtomic(path.join(dir, ITER_FILES.superseded), `${ev.at}\n`);
    }
  }

  emit(ev: NewEvent): RunEvent {
    const full = this.log.append(ev);
    this.applyLocal(full);
    this.hooks?.note();
    return full;
  }

  /** Setup warnings shown in status (and the daemon log), each once per run. */
  private readonly warnings = new Set<string>();
  private warn(ws: readonly string[]): void {
    for (const w of ws) {
      if (this.warnings.has(w)) continue;
      this.warnings.add(w);
      this.say(`warning: ${w}`);
      try {
        fs.appendFileSync(path.join(this.paths.engineDir, 'warnings.log'), `${nowIso()} ${w}\n`);
      } catch {
        /* best effort */
      }
    }
  }

  private say(msg: string): void {
    this.opts.log?.(`[${this.runId}] ${msg}`);
  }

  private hold(node: string, iter: number, reason: HoldReason, detail: string): void {
    const id = `${node}:${iter}:${reason}`;
    if (this.core.state.holds.has(id)) return;
    this.emit({ t: 'hold', id, node, iter, reason, detail });
  }

  // ---------------------------------------------------------------------------
  // Reconcile loop
  // ---------------------------------------------------------------------------

  /** Request a pass; passes never overlap (a request during a pass schedules one more). */
  async kick(): Promise<void> {
    if (this.disposed || !this.isCurrent()) return; // whatever woke it up, the run is no longer its own
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again && !this.disposed);
    } catch (e) {
      this.say(`reconcile error: ${(e as Error).stack ?? e}`);
    } finally {
      this.running = false;
      this.publish();
      if (this.disposed) this.log.close();
    }
  }

  private disposed = false;

  /** Release the event-log fd (daemon eviction/shutdown); deferred while a pass runs. */
  dispose(): void {
    this.disposed = true;
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.hooks?.close();
    if (!this.running) this.log.close();
  }

  private async pass(): Promise<void> {
    if (this.core.state.ended) return this.settleEnd();
    await this.ensureSession();
    await this.finishHalfway();
    for (let guard = 0; guard < 200; guard++) {
      if (!this.isCurrent()) return;
      const progressed = (await this.step()) || false;
      if (!progressed) break;
    }
    if (Date.now() - this.lastPoll > 1500) {
      this.lastPoll = Date.now();
      await this.pollAgents();
    }
    await this.ensureCanvas();
    if (!this.isCurrent()) return;
    if (this.core.readyToEnd()) await this.finish();
    this.wakeForWaits();
  }

  /** One round of side effects; returns true if any event was emitted. */
  private async step(): Promise<boolean> {
    const before = this.core.state.eventCount;
    this.settleWaits();
    // 1. Completions and in-flight side effects of active nodes.
    for (const n of [...this.core.state.nodes.values()]) {
      if (n.phase !== 'active') continue;
      const def = this.core.def(n.id);
      if (def.type === 'agent') await this.driveAgent(def, n.iter);
      else if (def.type === 'shell') await this.driveShell(def, n.iter);
      else if (def.type === 'report') this.driveReport(n.id, n.iter);
      else if (def.type === 'gate' && (this.reviewOf(n.id, n.iter)?.base_sha ?? null) === null) {
        // Crash between activation and gate.md: write it now (never show a previous round's review). So too for a gate
        // that an older engine opened: it did not write down what there is to review.
        await this.prepareGate(def, n.iter, n.arrivals).catch((e: Error) => this.say(`gate ${n.id}: ${e.message}`));
      }
      // gates wait for a decision (IPC), waits for a signal (IPC) or their deadline (settleWaits); joins/start/end complete synchronously in the core.
    }
    // 2. Activations.
    const { activate } = this.core.schedule();
    const toSpawn: { id: string; iter: number }[] = [];
    for (const id of activate) {
      // Activations await setup (worktrees, workspace_setup): a pause, stop or gate decision that
      // arrived meanwhile over IPC changes what may run, so re-check before each one.
      if (this.core.state.ended || !this.core.schedule().activate.includes(id)) continue;
      const ev = this.core.activationEvent(id);
      this.emit(ev);
      const def = this.core.def(id);
      if (def.type === 'agent') {
        try {
          await this.prepareAgent(def, ev.iter, ev.arrivals);
          if ((await this.deliver(def, ev.iter)) === 'spawn') toSpawn.push({ id, iter: ev.iter });
        } catch (e) {
          this.hold(id, ev.iter, 'workspace_failed', (e as Error).message);
        }
      } else if (def.type === 'gate') {
        await this.prepareGate(def, ev.iter, ev.arrivals).catch((e: Error) => this.say(`gate ${id}: ${e.message}`));
      }
    }
    const still = toSpawn.filter((x) => {
      const n = this.core.node(x.id);
      return !this.core.state.ended && n.phase === 'active' && n.iter === x.iter && !this.core.isHeld(x.id);
    });
    if (still.length) await this.spawnBatch(still.map((x) => x.id));
    return this.core.state.eventCount !== before;
  }

  // ---------------------------------------------------------------------------
  // Agents
  // ---------------------------------------------------------------------------

  agentDef(node: AgentNode): AgentDefinition {
    const def = resolveAgent(node.agent, this.agents);
    if (!def) throw new Error(`node ${node.id}: unknown agent`);
    return def;
  }

  ticketOf(node: string, iter: number): string {
    return formatTicket({ runId: this.runId, nodeId: node, iter });
  }

  /** Node whose session/pane/checkout this node uses (session: reuse:<x>, transitively). */
  private sessionRoot(node: AgentNode): AgentNode {
    return this.core.def(this.core.sessionRootId(node.id)) as AgentNode;
  }

  private isAttach(node: AgentNode): boolean {
    return node.target === 'attach';
  }

  private slotOf(node: AgentNode): string {
    return node.slot ?? node.id;
  }

  /**
   * Session id last reported by an agent in this attach slot while it was bound to its current pane
   * (a Rebind to another pane means another agent session: nothing it reported carries over).
   */
  private slotSession(node: AgentNode): string | null {
    let best: { at: string; id: string } | null = null;
    for (const x of this.slotWork(node)) if (x.sessionId && (!best || x.completed!.at > best.at)) best = { at: x.completed!.at, id: x.sessionId };
    return best?.id ?? null;
  }

  /** Completed work of this attach slot in the pane it is bound to now. */
  private slotWork(node: AgentNode) {
    const bound = this.core.state.bindings.get(this.slotOf(node)) ?? null;
    const out = [];
    for (const d of this.wf.nodes) {
      if (d.type !== 'agent' || !this.isAttach(d) || this.slotOf(d) !== this.slotOf(node)) continue;
      const x = this.core.node(d.id);
      if (x.completed && bound && x.blockId === bound) out.push(x);
    }
    return out;
  }

  /** Where a live session's pack seen-state lives: its session root, or its attach slot. */
  private seenFileOf(node: AgentNode): string {
    if (this.isAttach(node)) return path.join(this.paths.contextDir, `slot-${this.slotOf(node)}-pack-seen.json`);
    return path.join(this.paths.nodeDir(this.sessionRoot(node).id), 'pack-seen.json');
  }

  /**
   * The bound pane of an attach node, if the task may be typed into it right now (ARCH §3.4). An
   * attached pane is the user's own: text goes in only on a positive signal, namely the foreground
   * process is this provider's agent AND that very process reported `idle`/`done` (a record owned
   * by the foreground pid). Otherwise the node is held with what was seen, and "Clear" on that hold
   * means "deliver anyway" into exactly that process (the hold id names block and pid). `blocked` /
   * `working` are never overridden (`blocked` from any record of that process: codex reports its
   * startup gates as `blocked` records with an id). The foreground is read once more right before the send, so a
   * process change after the status check sends nothing. Returns null to wait (maybe held).
   */
  private async attachSafe(node: AgentNode, iter: number): Promise<string | null> {
    const slot = this.slotOf(node);
    const block = this.core.state.bindings.get(slot) ?? null;
    if (!block) {
      this.hold(node.id, iter, 'missing_attach', `slot "${slot}" is not bound to a pane (Rebind it)`);
      return null;
    }
    try {
      if (!(await this.rex.blockExists(block))) {
        if (this.deliveryTarget(node, iter, block)) this.hold(node.id, iter, 'missing_attach', `the pane bound to slot "${slot}" (${block}) is gone (Rebind the slot)`);
        return null;
      }
    } catch (e) {
      if (this.deliveryTarget(node, iter, block)) this.hold(node.id, iter, 'missing_attach', `cannot inspect the pane bound to slot "${slot}": ${(e as Error).message}`);
      return null;
    }
    // Before anything a human may have consented to: no consent covers a pane on another host.
    const host = await checkHost(this.rex, block);
    if (!this.deliveryTarget(node, iter, block)) return null;
    if (host.kind !== 'same') {
      this.holdHost(node, iter, block, host);
      return null;
    }
    for (const h of [...this.core.state.holds.values()]) if (h.node === node.id && isHostHold(h.id)) this.emit({ t: 'hold_cleared', id: h.id, action: 'superseded' });
    return this.paneReady(node, iter, block, { where: `the pane bound to slot "${slot}" (${block})`, alternative: 'Rebind the slot', attach: true });
  }

  /** Hold an attach node whose pane is on another host, or may be. */
  private holdHost(node: AgentNode, iter: number, block: string, host: Exclude<HostCheck, { kind: 'same' }>): void {
    // A failed look says nothing new about a pane that is held already: it is looked at again next pass.
    if (host.kind === 'unknown' && this.core.isHeld(node.id)) return;
    const holdId = `${node.id}:${iter}:missing_attach${host.kind === 'other' ? OTHER_HOST : UNKNOWN_HOST}${block}`;
    this.clearUnconfirmed(node.id, holdId, 'superseded');
    if (this.core.state.holds.has(holdId)) return;
    const next = host.kind === 'other' ? 'Rebind the slot to a pane on this host' : 'It is checked again by itself; or Rebind the slot';
    this.emit({ t: 'hold', id: holdId, node: node.id, iter, reason: 'missing_attach', detail: `the pane bound to slot "${this.slotOf(node)}" (${block}) ${host.why}. rex-wf types nothing into it. ${next}` });
  }

  /**
   * Whether the task may be typed into `block` right now (ARCH §3.4), for an attached pane and for a
   * live pane the engine spawned earlier (session reuse / continue) alike: the foreground process is this
   * provider's agent AND that very process reported `idle`/`done` (a record owned by the foreground pid).
   * Its agent may have handed the terminal to another program ($EDITOR, a pager), or still be at a
   * prompt. Otherwise the node is held with what was seen (re-checked every pass), and "Clear" on that
   * hold is the consent to deliver anyway into exactly that process (a shell never: nothing is typed at
   * a shell prompt). `blocked` / `working` only wait. The foreground is read once more right before the
   * send. Returns the block, or null to wait (maybe held).
   */
  private async paneReady(node: AgentNode, iter: number, block: string, o: { where: string; alternative: string; attach: boolean }): Promise<string | null> {
    const def = this.agentDef(node);
    let fg: { pid: number; name: string } | null;
    let records: ProgramRecord[];
    try {
      fg = (await this.rex.process(block)).foreground ?? null;
      if (!this.deliveryTarget(node, iter, block)) return null;
      if (!fg || isShellName(fg.name)) {
        // Re-checked every pass: the task goes in as soon as an agent started there reports ready.
        const holdId = `${node.id}:${iter}:${o.attach ? 'missing_attach' : 'pane_not_ready'}${NO_AGENT}${block}/${fg?.pid ?? 0}`;
        this.clearUnconfirmed(node.id, holdId, 'superseded');
        if (!this.core.state.holds.has(holdId)) {
          const detail = `${o.where} has no agent running (foreground: ${fg ? `\`${baseName(fg.name)}\`, pid ${fg.pid}` : 'none'}), so nothing was typed into it. Start your ${def.provider} agent there (the task is sent once it reports ready), or ${o.alternative}`;
          this.emit({ t: 'hold', id: holdId, node: node.id, iter, reason: o.attach ? 'missing_attach' : 'pane_not_ready', detail });
        }
        return null;
      }
      records = await this.rex.programStatus(block);
    } catch (e) {
      if (o.attach && this.deliveryTarget(node, iter, block)) this.hold(node.id, iter, 'missing_attach', `cannot inspect ${o.where}: ${(e as Error).message}`);
      return null;
    }
    if (!this.deliveryTarget(node, iter, block)) return null;
    const name = baseName(fg.name);
    const isAgent = adapterFor(def.provider).processNames.includes(name);
    const state = ownRecord(records, (r) => r.owner?.pid === fg.pid)?.state ?? null;
    const l = this.live.get(node.id) ?? this.freshLive();
    this.live.set(node.id, l);
    if (state === 'blocked' || state === 'working') {
      l.status = state;
      l.detail = state === 'blocked' ? 'pane is waiting for input; the task is sent once it is free' : 'waiting for the pane to finish its current turn';
      return null;
    }
    const ready = isAgent && (state === 'idle' || state === 'done');
    const reason: HoldReason = !o.attach ? 'pane_not_ready' : isAgent ? 'startup_timeout' : 'missing_attach';
    const holdId = `${node.id}:${iter}:${reason}${UNCONFIRMED}${block}/${fg.pid}`;
    if (!ready && !this.consented.has(holdId)) {
      this.clearUnconfirmed(node.id, holdId, 'superseded'); // a hold about an earlier process is moot
      const anyway = 'Clear this hold to deliver anyway into that process';
      const detail = isAgent
        ? `the ${def.provider} agent in ${o.where} (pid ${fg.pid}) has not reported that it is ready (no idle status from it): it may be at a startup, trust or login prompt, so nothing was typed into it. Answer it in the pane (the task is sent as soon as it reports idle), ${o.alternative}, or ${anyway}`
        : `${o.where} runs \`${name}\` (pid ${fg.pid}), not a ${def.provider} agent, so nothing was typed into it. ${o.attach ? 'Start your agent there' : `Return to the ${def.provider} agent there`} (the task is sent once it reports ready), ${o.alternative}, or ${anyway}`;
      if (!this.core.state.holds.has(holdId)) this.emit({ t: 'hold', id: holdId, node: node.id, iter, reason, detail });
      return null;
    }
    let again: { pid: number; name: string } | null;
    try {
      again = (await this.rex.process(block)).foreground ?? null;
    } catch {
      return null;
    }
    if (!again || isShellName(again.name) || again.pid !== fg.pid) return null; // the next pass inspects the new process
    // The caller sends with no await in between: this is the last word on where the task goes.
    if (!this.deliveryTarget(node, iter, block)) return null;
    this.clearUnconfirmed(node.id, null, 'ready');
    return block;
  }

  /**
   * Whether `block` is still where this activation's task goes: the node is still active in that
   * iteration with nothing sent yet, and its slot (attach) or its session root (reuse / continue) still
   * points at that pane. Inspecting a pane awaits Rex, and a Rebind, Retry, Restart or Stop may land
   * meanwhile; anything decided about the old pane is then dropped, with no side effect.
   */
  private deliveryTarget(node: AgentNode, iter: number, block: string): boolean {
    const n = this.core.node(node.id);
    if (this.core.state.ended || n.phase !== 'active' || n.iter !== iter || n.send === 'intent' || n.send === 'done') return false;
    if (this.isAttach(node)) return this.core.state.bindings.get(this.slotOf(node)) === block;
    return this.core.node(this.sessionRoot(node).id).blockId === block;
  }

  /** An activation Restart fresh started: a new session in a new pane, whatever its session / on_reentry say. */
  private freshStart(node: AgentNode, iter: number): boolean {
    return !this.isAttach(node) && this.freshIters.has(`${node.id}:${iter}`);
  }

  /** Clear the delivery-safety holds of a node (all, or all but `keep`). */
  private clearUnconfirmed(nodeId: string, keep: string | null, action: string): void {
    for (const h of [...this.core.state.holds.values()]) if (h.node === nodeId && h.id !== keep && isDeliveryHold(h.id)) this.emit({ t: 'hold_cleared', id: h.id, action });
  }

  /** Held only by delivery-safety holds (which the next delivery attempt re-checks by itself). */
  private onlyUnconfirmedHolds(nodeId: string): boolean {
    const hs = [...this.core.state.holds.values()].filter((h) => h.node === nodeId);
    return hs.length > 0 && hs.every((h) => isDeliveryHold(h.id));
  }

  /** Held only because the host of its pane could not be told, which every poll asks again. */
  private heldOnUnknownHost(nodeId: string): boolean {
    const hs = [...this.core.state.holds.values()].filter((h) => h.node === nodeId);
    return hs.length > 0 && hs.every((h) => h.id.includes(UNKNOWN_HOST));
  }

  /** Checkout directory an agent node works in (null for attach). */
  checkoutOf(node: AgentNode): string | null {
    const root = this.sessionRoot(node);
    const ws = agentWorkspace(root);
    switch (ws) {
      case 'worktree':
      case 'scratch':
        return this.paths.checkoutDir(root.id);
      case 'integration':
        return this.paths.integrationDir;
      case 'shared':
        return this.paths.repo;
      default:
        return null;
    }
  }

  private baseSha(): string {
    return this.core.state.baseSha ?? this.core.state.meta!.base_sha;
  }

  /** ARCH §5.3: the local base branch must still be where the run (last) based itself. */
  private async checkBase(nodeId: string, iter: number): Promise<boolean> {
    const base = this.meta().base_branch;
    const now = await revParse(this.paths.repo, `refs/heads/${base}`).catch(() => null);
    if (!now || now === this.baseSha()) return true;
    this.hold(nodeId, iter, 'base_moved', `base branch moved since run start: ${base} is at ${now.slice(0, 10)}, the run is based on ${this.baseSha().slice(0, 10)}. Re-integrate on the new base, or Stop`);
    return false;
  }

  private async resolveAt(node: AgentNode, iter: number, arrivals: Arrival[]): Promise<string> {
    const at = node.at ?? 'base';
    if (at === 'base') return this.baseSha();
    if (at === 'integration') return (await revParse(this.paths.repo, this.paths.integrationBranch)) ?? this.baseSha();
    const rendered = at.includes('{{') ? render(at, { core: this.core, paths: this.paths, node, iter, arrivals }) : at;
    const info = /^[a-z][a-z0-9_]*$/.test(rendered) && this.core.state.nodes.has(rendered) ? nodeInfo(this.core, this.paths, rendered) : null;
    if (info?.ref) return info.ref;
    const sha = await revParse(this.paths.repo, rendered);
    return sha ?? this.baseSha();
  }

  /**
   * Write input.json + prompt.md for an activation and decide delivery: `spawn` a pane or `send`
   * into the live one (continue / reuse). Sends are performed here (bracketed); spawns are batched.
   */
  private async prepareAgent(node: AgentNode, iter: number, arrivals: Arrival[]): Promise<'spawn' | 'send'> {
    const def = this.agentDef(node);
    const adapter = adapterFor(def.provider);
    const root = this.sessionRoot(node);
    const ws = agentWorkspace(root);
    const iterDir = this.paths.iterDir(node.id, iter);
    fs.mkdirSync(iterDir, { recursive: true });

    // Workspace. A fork child inherits its parent's conversation, so its checkout starts at the commit
    // that conversation explored (SPEC §2.5.3), never at the run's base behind the parent's edits.
    const session = parseSession(node.session);
    let cwd = this.checkoutOf(node);
    if (ws === 'worktree') await this.clearWorktree(root.id);
    if (root.id === node.id) {
      if (ws === 'worktree') {
        const newFork = session.kind === 'fork' && !(await revParse(this.paths.repo, `refs/heads/${this.paths.branch(node.id)}`).catch(() => null));
        const r = await prepareWorktree(this.wf, this.paths, node.id, newFork ? this.forkStart(node) : this.baseSha());
        this.warn(r.warnings);
        cwd = r.dir;
        if (iter > 1 && node.refresh === 'integration' && (await revParse(this.paths.repo, this.paths.integrationBranch))) {
          const m = await refreshFromIntegration(r.dir, this.paths.integrationBranch);
          if (!m.ok) throw new Error(`refresh from integration failed in ${r.dir}: ${m.detail}`);
        }
      } else if (ws === 'scratch') {
        const at = session.kind === 'fork' && !node.at ? this.forkStart(node) : await this.resolveAt(node, iter, arrivals);
        const r = await prepareScratch(this.wf, this.paths, node.id, at);
        this.warn(r.warnings);
        cwd = r.dir;
      } else if (ws === 'integration') {
        const r = await prepareIntegration(this.wf, this.paths, this.baseSha());
        this.warn(r.warnings);
        cwd = r.dir;
      }
    }
    // Attached panes keep their own working directory; the pack is built from the main checkout. Outside
    // Git there is no checkout: nothing lists or reads the launch folder (it may be all of ~/Projects).
    const attach = this.isAttach(node);
    const nonGit = this.meta().workspace_kind === 'non-git';
    if (!cwd && attach) cwd = this.paths.repo;
    if (!cwd) throw new Error(`node ${node.id}: no checkout`);
    if (!attach) {
      const head = await headSha(cwd).catch(() => null);
      if (head) writeFileAtomic(path.join(iterDir, START_SHA_FILE), head + '\n');
    }

    // Delivery mode.
    const n = this.core.node(node.id);
    // Restart fresh: a new session in a new pane, never the live (reused / continued) one.
    const fresh = this.freshStart(node, iter);
    const live = attach || fresh ? null : await this.livePane(root.id === node.id ? node.id : root.id);
    let delivery: 'spawn' | 'send' = 'spawn';
    if (attach) delivery = 'send';
    else if (session.kind === 'reuse' && live) delivery = 'send';
    else if (iter > 1 && node.on_reentry === 'continue' && live && root.id === node.id) delivery = 'send';
    const sessionId = attach ? this.slotSession(node) : fresh ? null : session.kind === 'reuse' ? (this.core.node(root.id).sessionId ?? null) : n.sessionId;

    // Prompt. A Retry / Restart repeats the task of the iteration it re-runs: only a genuine re-entry
    // (a new arrival) is a revision round. A session that never saw this node's task (a fresh or
    // failed-to-resume spawn, an attached pane that has done nothing for this run) is cold.
    const plan = delivery === 'spawn' ? this.sessionPlan(node, iter) : { resumeId: null, forkFrom: null };
    const forking = !!plan.forkFrom;
    const resuming = !!plan.resumeId;
    const revision = (this.recoveryOf.get(`${node.id}:${iter}`) ?? iter) > 1;
    const cold = attach ? this.slotWork(node).length === 0 : delivery === 'spawn' && !resuming;
    const firstIteration = !revision || node.on_reentry === 'fresh' || cold;
    // The template as written, never the rendered task: an input that happens to contain "{{arrivals}}" is
    // no reference. A task that already shows the arrivals does not get them a second time from the pack.
    const tpl = revision && node.reentry_prompt ? node.reentry_prompt : node.prompt;
    const showsArrivals = parseTemplate(tpl).some((r) => r.ok && r.ref.kind === 'arrivals');
    const packItems = this.packItems(node).filter((i) => (i !== 'arrivals' || !showsArrivals) && !(nonGit && (i === 'repo_map' || i === 'instruction_bridge')));
    const arrivalsText = formatArrivals(this.core, this.paths, arrivals);
    let packTexts: string[] = [];
    if (packItems.length) {
      const items = await buildPack({
        checkout: nonGit ? null : cwd,
        nativeFiles: adapter.nativeInstructionFiles,
        items: packItems,
        budgetKb: this.wf.context.pack.budget_kb,
        briefPath: path.join(this.paths.contextDir, 'brief.md'),
        arrivalsText,
        contextDir: this.paths.contextDir,
        excludePaths: copiedPaths(this.wf),
      });
      // Seen-state belongs to the live session, which `reuse:` nodes share with their root.
      const seenFile = this.seenFileOf(node);
      const warmSession = delivery === 'send' ? sessionId : null;
      const { send, next } = selectWarm(items, loadSeen(seenFile), warmSession);
      saveSeen(seenFile, { ...next, session_id: sessionId });
      packTexts = send.map((i) => i.text);
    }
    if (session.kind === 'fork') await this.recordForkParent(node, iter);
    const nativeRole = def.provider === 'claude' && adapter.nativeInstructions && delivery === 'spawn' && !forking && !resuming;
    const role = nativeRole && iter === 1 ? null : this.roleOf(node, def);
    const task = render(tpl, { core: this.core, paths: this.paths, node, iter, arrivals });
    // A revision round in a session that never saw the task: the original task (with its original
    // input) comes along, since the re-entry prompt alone only says what to change.
    const first = this.core.node(node.id).history.find((h) => h.iter === 1);
    const originalTask = revision && firstIteration && tpl !== node.prompt && first ? render(node.prompt, { core: this.core, paths: this.paths, node, iter: 1, arrivals: first.arrivals }) : null;
    const verdicts = agentVerdicts(node);
    const ticket = this.ticketOf(node.id, iter);
    const prompt = buildPrompt({
      ticket,
      bin: this.meta().bin,
      iterDir,
      attached: attach,
      cwd: attach && !ws ? null : cwd,
      workspaceKind: attach && !ws ? null : ws,
      pack: packTexts,
      role,
      task,
      verdicts,
      dataSchema: node.data_schema ?? {},
      requiresFiles: node.requires_files,
      writesBrief: node.writes_brief,
      firstIteration,
      notes: !!node.notes,
      notesPath: path.join(this.paths.nodeDir(node.id), 'notes.md'),
      originalPrompt: revision ? path.join(this.paths.iterDir(node.id, 1), ITER_FILES.prompt) : null,
      originalTask,
    });
    const nodesInfo: InputJson['nodes'] = {};
    for (const id of this.core.state.nodes.keys()) {
      const info = nodeInfo(this.core, this.paths, id);
      if (info) nodesInfo[id] = info;
    }
    const input: InputJson = {
      ticket,
      run_id: this.runId,
      node_id: node.id,
      iter,
      generation: this.core.node(node.id).activeGen ?? this.core.state.generation,
      provider: def.provider,
      verdicts,
      data_schema: node.data_schema ?? {},
      requires_files: node.requires_files,
      writes_brief: node.writes_brief,
      brief_publish_path: node.writes_brief ? path.join(this.paths.contextDir, 'brief.md') : null,
      workspace_dir: cwd,
      nodes: nodesInfo,
      created_at: nowIso(),
    };
    // input.json before prompt.md: `rex-wf done` must be able to validate as soon as the agent reads the prompt.
    writeJsonAtomic(path.join(iterDir, ITER_FILES.input), input);
    writeFileAtomic(path.join(iterDir, ITER_FILES.prompt), prompt);
    if (nativeRole) {
      const role0 = this.roleOf(node, def);
      const f = path.join(this.paths.nodeDir(node.id), 'instructions.md');
      if (role0) writeFileAtomic(f, role0 + '\n');
      else fs.rmSync(f, { force: true });
    }

    writeFileAtomic(path.join(iterDir, '.delivery'), delivery);
    return delivery;
  }

  /**
   * Deliver a prepared activation. `send` goes into the live pane only when it is free: never into a
   * `blocked` pane (it could answer a permission prompt) and not while it is `working` (ARCH §3.4).
   * Returns `spawn` when the caller must spawn a pane, `sent` or `wait`.
   */
  private async deliver(node: AgentNode, iter: number): Promise<'spawn' | 'sent' | 'wait'> {
    const iterDir = this.paths.iterDir(node.id, iter);
    const mode = this.notedWord(path.join(iterDir, '.delivery')) ?? (await this.prepareAgent(node, iter, this.core.node(node.id).arrivals));
    if (mode !== 'send') return 'spawn';
    const root = this.sessionRoot(node);
    let block: string | null;
    if (this.isAttach(node)) {
      block = await this.attachSafe(node, iter);
      if (!block) return 'wait';
    } else {
      // Our own spawned pane (its agent finished an earlier task in it): the same positive signal as an
      // attached pane, since its agent may have handed the terminal to another program meanwhile.
      const live = await this.livePane(root.id);
      if (!live) {
        // The pane went away since the prompt was prepared: rebuild the prompt for a (resumed) spawn.
        if ((await this.prepareAgent(node, iter, this.core.node(node.id).arrivals)) !== 'spawn') return 'wait';
        // Its delivery-safety holds were about the pane that is gone (a held node is never spawned).
        this.clearUnconfirmed(node.id, null, 'superseded');
        return 'spawn';
      }
      block = await this.paneReady(node, iter, live, { where: `the pane of ${root.id === node.id ? node.id : `${root.id} (session reuse)`} (${live})`, alternative: 'Restart fresh', attach: false });
      if (!block) return 'wait';
    }
    if (this.isAttach(node)) this.emit({ t: 'session_changed', node: node.id, session_id: this.slotSession(node), block_id: block });
    else if (root.id !== node.id) this.emit({ t: 'session_changed', node: node.id, session_id: this.core.node(root.id).sessionId, block_id: block });
    await this.sendPointer(node.id, iter, block);
    return 'sent';
  }

  private packItems(node: AgentNode): ('instruction_bridge' | 'repo_map' | 'brief' | 'arrivals')[] {
    if (node.pack === false) return [];
    const all = node.pack === true ? (['instruction_bridge', 'repo_map', 'brief', 'arrivals'] as const) : node.pack;
    return all.filter((i) => (i === 'instruction_bridge' ? this.wf.context.pack.instruction_bridge : i === 'repo_map' ? this.wf.context.pack.repo_map : true));
  }

  private meta() {
    return this.core.state.meta!;
  }

  private _keyBase: string | null = null;
  /**
   * Prefix of every Rex idempotency key: unique per run *instance* (repo + start time), so a run id
   * reused in another repo (or after `rm -rf .rex-wf/runs`) never replays an old, closed result.
   */
  private get keyBase(): string {
    if (!this._keyBase) {
      const at = this.firstEventAt ?? '';
      this._keyBase = `rexwf:${this.runId}:${sha256(`${this.paths.repo}\0${at}`).slice(0, 10)}`;
    }
    return this._keyBase;
  }

  /** The live pane of a node (block exists and its agent is still the foreground), or null. */
  private async livePane(nodeId: string): Promise<string | null> {
    // The pane that it has now: by the time Rex answers, the node may have another one.
    const block = this.core.node(nodeId).blockId;
    if (!block) return null;
    try {
      if (!(await this.rex.blockExists(block))) return null;
      const p = await this.rex.process(block);
      const fg = p.foreground;
      if (!fg || isShellName(fg.name)) return null;
      return block;
    } catch {
      return null;
    }
  }

  private async sendPointer(nodeId: string, iter: number, block: string): Promise<void> {
    this.emit({ t: 'send_intent', node: nodeId, iter, block_id: block });
    try {
      await this.rex.sendSubmit(block, pointer(this.ticketOf(nodeId, iter), this.paths.iterDir(nodeId, iter)));
      this.emit({ t: 'send_done', node: nodeId, iter, block_id: block });
      this.live.set(nodeId, this.freshLive());
    } catch (e) {
      this.emit({ t: 'send_failed', node: nodeId, iter, error: (e as Error).message });
      this.hold(nodeId, iter, 'send_unknown', `could not send the task to pane ${block}: ${(e as Error).message}`);
    }
  }

  private freshLive(): Live {
    const now = Date.now();
    return { spawnedAt: now, lastActivity: now, lastStatusKey: '', lastCpu: -1, status: 'starting', blockedSince: null, idleSince: null, nudgedAt: null, sawRecord: false, detail: null, pid: null, transcriptSig: '' };
  }

  /**
   * PATH for the run's panes and shells: the one `rex-wf run` recorded (what the launch preview
   * resolved providers on), not the long-lived daemon's, which some earlier client started with its
   * own PATH. Older runs recorded none: the daemon's.
   */
  private runPath(): string | undefined {
    return this.meta().path || process.env.PATH || undefined;
  }

  /**
   * runPath() as panes get it: absolute directories only, exactly the ones detectProviders (the launch
   * preview) searched, so a pane cannot resolve `codex` from an empty or relative entry (its cwd).
   */
  private panePath(): string | undefined {
    return absolutePath(this.runPath()) ?? undefined;
  }

  private paneEnv(nodeId: string, iter: number, sessionId: string | null = null): Record<string, string> {
    const env: Record<string, string> = {
      REX_WF_RUN: this.runId,
      REX_WF_NODE: nodeId,
      REX_WF_TICKET: this.ticketOf(nodeId, iter),
      REX_WF_RUN_REPO: this.paths.repo,
      REX_WF_BIN: this.meta().bin,
      // bin/rex-wf runs on this node, not on the first `node` of the run PATH (maybe an older one).
      REX_WF_NODE_BIN: process.execPath,
    };
    const server = this.rex.server ?? process.env.REX_SERVER;
    if (server) env.REX_SERVER = server;
    // Test/engine knobs a pane-side `rex-wf done` (and a daemon it autostarts) must inherit.
    for (const k of ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'REX_WF_TICK_MS', 'REX_WF_IDLE_EXIT_MS', 'REX_WF_TIMING', 'REX_WF_REX_SERVER']) if (process.env[k]) env[k] = process.env[k]!;
    if (process.env.REX_WF_FAKE_AGENT) {
      for (const [k, v] of Object.entries(process.env)) if (k.startsWith('FAKE_') && v !== undefined) env[k] = v;
      if (sessionId) env.FAKE_SESSION_ID = sessionId; // the fake reports it like a real provider would
    }
    const node = this.core.def(nodeId);
    if (node.type === 'agent') for (const k of this.agentDef(node).env) if (process.env[k] !== undefined) env[k] = process.env[k]!;
    // The run's PATH (the CLI's, which the launch preview resolved providers on): a Rex server
    // started with a bare PATH would otherwise launch another `codex` / `node`, or none at all.
    // Set after the agent's forwarded variables: `env: ["PATH"]` must not bring back the daemon's.
    const runPath = this.panePath();
    if (runPath) env.PATH = runPath;
    return env;
  }

  /** Spawn panes for freshly activated agents in one `new_window` per tab (stage-splits). */
  private async spawnBatch(ids: string[]): Promise<void> {
    const perTab = this.wf.layout === 'tabs' ? 1 : this.wf.max_panes_per_tab;
    for (let i = 0; i < ids.length; i += perTab) await this.spawnWindow(ids.slice(i, i + perTab));
  }

  /**
   * Which existing session a spawn of this activation continues (resume) or branches from (fork); both
   * null for a fresh session. prepareAgent (warm or cold prompt) and launchFor (argv) share it.
   */
  private sessionPlan(node: AgentNode, iter: number): { resumeId: string | null; forkFrom: string | null } {
    const def = this.agentDef(node);
    const n = this.core.node(node.id);
    const session = parseSession(node.session);
    let resumeId: string | null = null;
    let forkFrom: string | null = null;
    // Only a session known to exist is resumed or forked: a pre-assigned id whose pane never started is not.
    const confirmed = (id: string) => {
      const x = this.core.node(id);
      return x.sessionId && x.sessionIter !== null ? x.sessionId : null;
    };
    if (n.sessionId && n.sessionIter === iter) resumeId = n.sessionId; // this activation already ran: Resume continues it (fork/fresh apply to its first launch only)
    else if (this.freshStart(node, iter)) resumeId = null; // Restart fresh: neither the reused nor the continued session
    else if (session.kind === 'fork' && iter === 1) forkFrom = confirmed(session.target); // later iterations continue or start fresh
    else if (session.kind === 'reuse') resumeId = confirmed(this.sessionRoot(node).id);
    else if (node.on_reentry === 'continue') resumeId = confirmed(node.id);
    if (resumeId && !adapterFor(def.provider).supportsResume) resumeId = null;
    if (resumeId && def.provider === 'agy' && n.sessionId && this.agyWorkspace(node.id) !== this.checkoutOf(node)) resumeId = null; // M0-S5
    return { resumeId, forkFrom };
  }

  private launchFor(nodeId: string, iter: number): { argv: string[]; sessionId: string | null; cwd: string; mode: 'resume' | 'fork' | 'fresh' } {
    const node = this.core.def(nodeId) as AgentNode;
    const def = this.agentDef(node);
    const adapter = adapterFor(def.provider);
    const n = this.core.node(nodeId);
    const cwd = this.checkoutOf(node)!;
    const iterDir = this.paths.iterDir(nodeId, iter);
    const { resumeId, forkFrom } = this.sessionPlan(node, iter);
    // A crash between intent and outcome: the pane (if any) runs with the id the intent recorded.
    const pending = n.spawn === 'intent' && n.intentSessionId && n.intentSessionId === n.sessionId ? n.intentSessionId : null;
    const sessionId = adapter.preassignsSessionId && !resumeId ? (pending ?? crypto.randomUUID()) : resumeId;
    const instr = path.join(this.paths.nodeDir(nodeId), 'instructions.md');
    const argv = adapter.launchArgv({
      bin: this.meta().bin,
      pointer: pointer(this.ticketOf(nodeId, iter), iterDir),
      nodesDir: this.paths.nodesDir,
      cwd,
      sessionId,
      agent: def,
      instructionsFile: fs.existsSync(instr) ? instr : null,
      resumeSessionId: forkFrom ? null : resumeId,
      forkFromSessionId: forkFrom,
    });
    return { argv, sessionId, cwd, mode: forkFrom ? 'fork' : resumeId ? 'resume' : 'fresh' };
  }

  /** The real folder of the run, which nothing that is read for it may lead out of. */
  private root(): string | null {
    return (this.realRunDir ??= realDir(this.paths.runDir));
  }

  /** What the engine noted in the folder of a step (undefined: nothing that can be read as such). A step can put anything in its place. */
  private noted(file: string): Record<string, unknown> | undefined {
    try {
      const v: unknown = JSON.parse(readText(file, this.root()));
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The same of a file with one word in it; null: there is none. */
  private notedWord(file: string): string | null {
    try {
      return readText(file, this.root(), 200).trim();
    } catch {
      return null;
    }
  }

  private agyWorkspace(nodeId: string): string | null {
    const cwd = this.noted(path.join(this.paths.nodeDir(nodeId), 'session.json'))?.cwd;
    return typeof cwd === 'string' ? cwd : null;
  }

  private async spawnWindow(ids: string[]): Promise<void> {
    const session = this.core.state.rexSession;
    if (!session) return;
    const specs: { id: string; iter: number; argv: string[]; sessionId: string | null; cwd: string }[] = [];
    for (const id of ids) {
      const iter = this.core.node(id).iter;
      const l = this.launchFor(id, iter);
      specs.push({ id, iter, ...l });
    }
    const attempt = Math.max(...specs.map((s) => this.spawnAttempts.get(`${s.id}:${s.iter}`) ?? 0));
    const key = `${this.keyBase}:spawn:${specs.map((s) => `${s.id}.${s.iter}`).join('+')}:g${this.core.state.generation}:a${attempt}`;
    for (const s of specs) this.emit({ t: 'spawn_intent', node: s.id, iter: s.iter, key, session_id: s.sessionId });
    await this.doSpawn(session, key, specs);
  }

  /** Node ids with a spawn request in flight in this process (never "recover" those). */
  private spawning = new Set<string>();

  private async adoptReplayedPane(session: string, key: string, id: string, iter: number, l: { argv: string[]; sessionId: string | null; cwd: string }): Promise<boolean> {
    this.spawning.add(id);
    try {
      // A pane for this activation may exist although Rex no longer replays the key (TTL, server
      // restart): adopt a live agent pane labelled with the node that is not an earlier one of ours.
      const known = new Set(this.knownBlocks(id));
      for (const b of await this.rex.listBlocks(session)) {
        if (b.label !== id || known.has(b.block_id)) continue;
        const fg = (await this.rex.process(b.block_id).catch(() => null))?.foreground;
        if (fg && !isShellName(fg.name)) {
          this.spawned({ id, iter, ...l }, b.block_id);
          return true;
        }
      }
      const layout = shellBlock({ label: id, argv: l.argv, cwd: l.cwd, env: this.paneEnv(id, iter, l.sessionId), keepOpen: true, size: { columns: 160, rows: 48 } });
      const r = await this.rex.newWindow(session, { label: id, layout, focus: false, idempotencyKey: key });
      const blocks = await this.rex.listBlocks(session);
      const hit = r.block_ids.map((b) => blocks.find((x) => x.block_id === b)).find((b) => b?.label === id);
      if (!hit) return false;
      this.spawned({ id, iter, ...l }, hit.block_id);
      return true;
    } catch {
      return false;
    } finally {
      this.spawning.delete(id);
    }
  }

  /** Blocks earlier spawns of this node used. */
  private knownBlocks(nodeId: string): string[] {
    return [...(this.spawnedBlocks.get(nodeId) ?? [])];
  }
  private readonly spawnedBlocks = new Map<string, Set<string>>();
  private readonly shellStartedAt = new Map<string, number>();
  /** Shells started by this process (their timeout timer lives here). */
  private readonly ownShells = new Set<string>();

  /** Pack seen-state is written before a fresh session has an id; bind it once the id is known. */
  private bindSeen(nodeId: string, sessionId: string | null): void {
    if (!sessionId) return;
    const def = this.core.def(nodeId);
    if (def.type !== 'agent') return;
    const file = this.seenFileOf(def);
    if (!exists(file)) return;
    const seen = loadSeen(file);
    if (!seen.session_id) saveSeen(file, { ...seen, session_id: sessionId });
  }

  private spawned(s: { id: string; iter: number; argv: string[]; sessionId: string | null; cwd: string }, blockId: string): void {
    this.bindSeen(s.id, s.sessionId);
    this.emit({ t: 'spawn_done', node: s.id, iter: s.iter, block_id: blockId, session_id: s.sessionId, argv: s.argv.map((a) => (a.length > 300 ? a.slice(0, 300) + '…' : a)) });
    this.live.set(s.id, this.freshLive());
    const def = this.agentDef(this.core.def(s.id) as AgentNode);
    if (def.provider === 'agy' || def.provider === 'codex') writeJsonAtomic(path.join(this.paths.nodeDir(s.id), 'session.json'), { cwd: s.cwd, spawned_at: nowIso() });
  }

  private async doSpawn(session: string, key: string, specs: { id: string; iter: number; argv: string[]; sessionId: string | null; cwd: string }[]): Promise<void> {
    for (const s of specs) this.spawning.add(s.id);
    const layout = equalSplit(
      specs.map((s) =>
        shellBlock({ label: s.id, argv: s.argv, cwd: s.cwd, env: this.paneEnv(s.id, s.iter, s.sessionId), keepOpen: true, size: { columns: 160, rows: 48 } }),
      ),
    );
    try {
      const r = await this.rex.newWindow(session, { label: specs.map((s) => s.id).join(' · '), layout, focus: false, idempotencyKey: key });
      // An idempotency replay can return blocks that no longer exist (M0-8): verify.
      const blocks = await this.rex.listBlocks(session);
      const have = new Set(blocks.map((b) => b.block_id));
      const missing = r.block_ids.length !== specs.length || r.block_ids.some((b) => !have.has(b));
      if (missing) throw new Error(`spawned panes are missing (stale idempotency replay for ${key})`);
      specs.forEach((s, i) => this.spawned(s, r.block_ids[i]!));
    } catch (e) {
      for (const s of specs) {
        this.emit({ t: 'spawn_failed', node: s.id, iter: s.iter, error: (e as Error).message });
        this.hold(s.id, s.iter, 'spawn_failed', (e as Error).message);
      }
    } finally {
      for (const s of specs) this.spawning.delete(s.id);
    }
  }

  /**
   * The commit a fork child's checkout starts at: what its parent's session last saw, i.e. the
   * parent's snapshot (worktree / integration) or the commit its checkout was at (scratch / shared).
   * Throws (the node is held) when that cannot be established: a child on other files than its
   * inherited conversation describes would act on a wrong picture of the code.
   */
  private forkStart(node: AgentNode): string {
    const session = parseSession(node.session);
    const parentId = session.kind === 'fork' ? session.target : node.id;
    const fail = (why: string) =>
      new Error(`fork child ${node.id} cannot start where its parent "${parentId}" left off: ${why}. Complete ${node.id} by hand, or change its session to "new"`);
    const pdef = this.core.def(parentId);
    const c = this.core.node(parentId).completed;
    if (pdef.type !== 'agent' || !c) throw fail('the parent has not completed');
    if (c.snapshot?.sha) return c.snapshot.sha;
    const ws = agentWorkspace(this.sessionRoot(pdef));
    if (ws === 'worktree' || ws === 'integration') throw fail(`its iteration ${c.iter} ended without a snapshot (status ${c.status}${c.manual ? ', completed by hand' : ''})`);
    const sha = this.notedWord(path.join(this.paths.iterDir(parentId, c.iter), START_SHA_FILE)) ?? '';
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw fail(`the commit its ${ws ?? 'attached'} checkout was at is not recorded`);
    return sha;
  }

  /** Fork children share their parent's transcript (and old paths): note the parent's checkout state. */
  private async recordForkParent(node: AgentNode, iter: number): Promise<void> {
    const session = parseSession(node.session);
    if (session.kind !== 'fork') return;
    const dir = this.checkoutOf(this.core.def(session.target) as AgentNode);
    if (!dir || !fs.existsSync(dir)) return;
    const tree = await workingTree(dir, copiedPaths(this.wf)).catch(() => null);
    if (tree) writeJsonAtomic(path.join(this.paths.iterDir(node.id, iter), 'fork-parent.json'), { parent: session.target, dir, tree });
  }

  /** ARCH §5.2: after a forked child finishes, the parent's checkout must be as it left it. */
  private async forkParentClean(node: AgentNode, iter: number): Promise<boolean> {
    const holdId = `${node.id}:${iter}:fork_parent_edited`;
    if (this.core.state.clearedHolds.has(holdId)) return true;
    const rec = this.noted(path.join(this.paths.iterDir(node.id, iter), 'fork-parent.json')) as { parent: string; dir: string; tree: string } | undefined;
    if (!rec || !this.core.state.nodes.has(rec.parent) || typeof rec.tree !== 'string' || !fs.existsSync(rec.dir) || this.core.node(rec.parent).phase === 'active') return true;
    const now = await workingTree(rec.dir, copiedPaths(this.wf)).catch(() => rec.tree);
    if (now === rec.tree) return true;
    const changed = (await git(rec.dir, ['diff', '--name-only', rec.tree, now], { allowFail: true })).stdout.split('\n').filter(Boolean);
    this.hold(node.id, iter, 'fork_parent_edited', `the forked child changed ${rec.parent}'s checkout (${rec.dir}): ${changed.slice(0, 8).join(', ')}${changed.length > 8 ? ', …' : ''}. Check those files, then Clear the hold to continue`);
    return false;
  }

  /** Per-pass handling of an active agent: results, in-flight spawn/send recovery. */
  private async driveAgent(node: AgentNode, iter: number): Promise<void> {
    const n = this.core.node(node.id);
    const iterDir = this.paths.iterDir(node.id, iter);
    if (await this.consumeResult(node, iter)) return;
    // A delivery-safety hold is re-checked every pass: the task goes in once the pane reports ready.
    if (this.core.isHeld(node.id) && !this.onlyUnconfirmedHolds(node.id)) return;
    if (n.spawn === 'intent') {
      if (this.spawning.has(node.id)) return; // a spawn for this node is in flight in this process
      // Crash between spawn intent and outcome: replay the original key first; Rex returns the
      // original window if it was created, and we adopt the pane labelled with this node (M0-8).
      const session = this.core.state.rexSession;
      if (!session) return;
      const l = this.launchFor(node.id, iter);
      if (n.spawnKey && (await this.adoptReplayedPane(session, n.spawnKey, node.id, iter, l))) return;
      const attempt = this.spawnAttempts.get(`${node.id}:${iter}`) ?? 1;
      const key = `${this.keyBase}:spawn:${node.id}.${iter}:recover:e${this.core.state.eventCount}:a${attempt}`;
      this.emit({ t: 'spawn_intent', node: node.id, iter, key, session_id: l.sessionId });
      await this.doSpawn(session, key, [{ id: node.id, iter, ...l }]);
      return;
    }
    if (n.send === 'intent') {
      this.hold(node.id, iter, 'send_unknown', 'the engine crashed while sending the task; it may or may not have been delivered');
      return;
    }
    if ((n.spawn === 'none' || n.spawn === 'failed') && (n.send === 'none' || n.send === 'failed')) {
      // Not delivered yet (a deferred send, a crash right after activation) or a failed spawn/send
      // whose hold the human cleared: try again.
      // Not delivered yet: a deferred send, or a crash right after activation.
      try {
        if (!fs.existsSync(path.join(iterDir, ITER_FILES.prompt))) await this.prepareAgent(node, iter, n.arrivals);
        if ((await this.deliver(node, iter)) === 'spawn') await this.spawnBatch([node.id]);
      } catch (e) {
        this.hold(node.id, iter, 'workspace_failed', (e as Error).message);
      }
    }
  }

  /** Consume `result.json` if present and valid for this activation. */
  private async consumeResult(node: AgentNode, iter: number): Promise<boolean> {
    const iterDir = this.paths.iterDir(node.id, iter);
    const file = path.join(iterDir, ITER_FILES.result);
    // Parse the very text the amend check below compares against.
    const read = readTextChecked(file, this.root());
    // Not written yet, or being replaced just now: the next pass looks again, whatever is there by then.
    if (read.status === 'gone') return false;
    if (read.status === 'denied') {
      this.hold(node.id, iter, 'error', `invalid result.json: ${read.why}`);
      return true;
    }
    const raw = read.text;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      this.hold(node.id, iter, 'error', `invalid result.json: ${(e as Error).message.slice(0, 300)}`);
      return true;
    }
    const parsed = ResultJsonSchema.safeParse(json);
    const n = this.core.node(node.id);
    if (!parsed.success) {
      this.hold(node.id, iter, 'error', `invalid result.json: ${parsed.error.message.slice(0, 300)}`);
      return true;
    }
    const r = parsed.data;
    if (r.ticket !== this.ticketOf(node.id, iter)) return false;
    if (r.status === 'ok' && !(await this.forkParentClean(node, iter))) return true;
    const cwd = this.checkoutOf(node);
    let snap: { sha: string; ref: string } | null = null;
    if (r.status === 'ok') {
      try {
        snap = await this.snapshotNode(node, iter);
      } catch (e) {
        this.hold(node.id, iter, 'snapshot_failed', (e as Error).message);
        return true;
      }
    }
    const def = this.agentDef(node);
    const sessionId = r.session_id ?? n.sessionId ?? null;
    const usage = sessionId && cwd ? await this.usageFor(def, sessionId, cwd, n.history.find((h) => h.iter === iter)?.activatedAt ?? null) : null;
    if (def.provider === 'agy' && sessionId && cwd) writeJsonAtomic(path.join(this.paths.nodeDir(node.id), 'session.json'), { cwd, session_id: sessionId });
    // `rex-wf done --amend` may have rewritten the result while we snapshotted: consume the new one.
    try {
      if (readText(file, this.root()) !== raw) return false;
    } catch {
      return false; // it is looked at anew
    }
    writeFileAtomic(path.join(iterDir, CONSUMED_MARKER), nowIso() + '\n');
    if (r.brief_sha !== null && node.writes_brief) this.emit({ t: 'brief_published', node: node.id, iter, sha: r.brief_sha });
    this.emit({
      t: 'node_completed',
      node: node.id,
      iter,
      generation: n.activeGen ?? r.generation,
      status: r.status,
      verdicts: r.verdicts,
      data: r.data,
      summary: r.summary,
      error: r.error,
      session_id: sessionId,
      snapshot: snap,
      usage,
      manual: r.manual,
    });
    this.live.delete(node.id);
    this.bindSeen(node.id, sessionId);
    await this.checkBase(node.id, iter);
    return true;
  }

  /** Snapshot a worktree/integration agent's edits into its private ref and advance its branch (ARCH §3.4). `still` throws when that is not wanted any more: it is asked before each change. */
  private async snapshotNode(node: AgentNode, iter: number, still: () => void = () => undefined): Promise<{ sha: string; ref: string } | null> {
    const cwd = this.checkoutOf(node);
    const ws = agentWorkspace(this.sessionRoot(node));
    if (!cwd || (ws !== 'worktree' && ws !== 'integration')) return null;
    const ref = this.paths.snapRef(node.id, iter);
    const sha = await snapshot(cwd, ref, `rex-wf ${this.runId} ${node.id} iter ${iter}`, copiedPaths(this.wf), false, still);
    if (sha !== (await headSha(cwd))) {
      // The agent may still be running git in its pane (index.lock): retry briefly before giving up.
      for (let i = 0; ; i++) {
        still();
        try {
          await git(cwd, ['reset', '-q', sha]);
          break;
        } catch (e) {
          if (i >= 4 || !/index\.lock/.test((e as Error).message)) throw e;
          await new Promise((res) => setTimeout(res, 250 * (i + 1)));
        }
      }
    }
    const diff = ws === 'worktree' ? await diffRange(cwd, this.baseSha(), sha) : null;
    still();
    if (diff !== null) writeFileAtomic(path.join(this.paths.iterDir(node.id, iter), ITER_FILES.diff), diff);
    return { sha, ref };
  }

  private addUsage(a: Usage | undefined, b: Usage): Usage {
    if (!a) return { ...b };
    return { input: a.input + b.input, cache_read: a.cache_read + b.cache_read, cache_write: a.cache_write < 0 || b.cache_write < 0 ? -1 : a.cache_write + b.cache_write, output: a.output + b.output };
  }

  /** Usage of this iteration: claude filters by time; codex/agy report session totals → delta. */
  private async usageFor(def: AgentDefinition, sessionId: string, cwd: string, since: string | null): Promise<Usage | null> {
    try {
      const adapter = adapterFor(def.provider);
      const u = await adapter.usage(sessionId, cwd, since);
      if (!u) return null;
      if (def.provider === 'claude') return u;
      const prev = this.usageSeen.get(sessionId);
      if (!prev) return u;
      return {
        input: Math.max(0, u.input - prev.input),
        cache_read: Math.max(0, u.cache_read - prev.cache_read),
        cache_write: u.cache_write < 0 ? -1 : Math.max(0, u.cache_write - prev.cache_write),
        output: Math.max(0, u.output - prev.output),
      };
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Agent liveness (quiet_after, nudge, dead, startup watchdog)
  // ---------------------------------------------------------------------------

  private async pollAgents(): Promise<void> {
    const actives = [...this.core.state.nodes.values()].filter((n) => n.phase === 'active' && n.type === 'agent' && n.blockId && (n.spawn === 'done' || n.send === 'done'));
    if (!actives.length) return;
    const ps = (await this.procSnapshot()) ?? new Map<number, ProcRow>();
    for (const n of actives) {
      const node = this.core.def(n.id) as AgentNode;
      const hostUnknown = this.heldOnUnknownHost(n.id);
      if ((this.core.isHeld(n.id) && !hostUnknown) || this.spawning.has(n.id)) continue;
      const resultFile = path.join(this.paths.iterDir(n.id, n.iter), ITER_FILES.result);
      if (fs.existsSync(resultFile)) {
        this.again = true;
        continue;
      }
      let l = this.live.get(n.id);
      if (!l) {
        l = this.freshLive();
        l.spawnedAt -= this.timing.deadGraceMs; // recovered after a daemon restart: no grace needed
        this.live.set(n.id, l);
      }
      const now = Date.now();
      const block = n.blockId!;
      const iter = n.iter;
      // A recovery may replace the pane, or a stop end the run, while Rex is asked: what the pane shows no longer counts.
      const replaced = () => !!this.core.state.ended || n.phase !== 'active' || n.iter !== iter || n.blockId !== block || this.spawning.has(n.id);
      let exists = true;
      try {
        exists = await this.rex.blockExists(block);
      } catch {
        l.status = 'unknown';
        continue;
      }
      if (replaced()) continue;
      if (!exists && this.isAttach(node)) {
        l.status = 'dead';
        this.clearUnconfirmed(n.id, null, 'superseded');
        this.hold(n.id, n.iter, 'missing_attach', `the pane bound to slot "${this.slotOf(node)}" (${block}) is gone and no result was recorded (Rebind the slot)`);
        continue;
      }
      if (!exists) {
        l.status = 'dead';
        this.hold(n.id, n.iter, 'dead_agent', `pane ${block} is gone and no result was recorded (Resume or Restart fresh)`);
        continue;
      }
      if (hostUnknown) {
        const host = await checkHost(this.rex, block);
        if (replaced()) continue;
        if (host.kind !== 'same') {
          this.holdHost(node, iter, block, host);
          continue;
        }
        this.clearUnconfirmed(n.id, null, 'superseded');
        l.idleSince = null; // the agent was not watched while held: it may have only just stopped
      }
      let fg: { pid: number; name: string } | null = null;
      let records: ProgramRecord[] = [];
      try {
        const p = await this.rex.process(block);
        fg = p.foreground ? { pid: p.foreground.pid, name: p.foreground.name } : null;
        records = await this.rex.programStatus(block);
      } catch {
        l.status = 'unknown';
        continue;
      }
      if (replaced()) continue;
      const def = this.agentDef(node);
      const adapter = adapterFor(def.provider);
      const agentRunning = !!fg && !isShellName(fg.name);
      if (!agentRunning) {
        if (now - l.spawnedAt > this.timing.deadGraceMs && this.isAttach(node)) {
          l.status = 'dead';
          this.hold(n.id, n.iter, 'missing_attach', `the agent in the pane bound to slot "${this.slotOf(node)}" exited (or came back as a shell after a Rex restart) without \`rex-wf done\`: restart your agent there and Rebind the slot to it (the task is sent again), or Rebind the slot to another pane`);
        } else if (now - l.spawnedAt > this.timing.deadGraceMs) {
          l.status = 'dead';
          this.hold(n.id, n.iter, 'dead_agent', `the ${def.provider} process in pane ${block} exited without \`rex-wf done\` (Resume or Restart fresh)`);
        }
        continue;
      }
      l.pid = fg!.pid;
      if (!n.sessionId && n.spawn === 'done') await this.discoverSession(n.id, n.iter, def, fg!.pid, ps);
      const recordOf = (all: ProgramRecord[], front: { pid: number; name: string }) => this.statusRecord(node, all, front);
      const rec = recordOf(records, fg!);
      const key = rec ? `${rec.state}|${rec.updated_at}|${rec.msg ?? ''}` : '';
      if (rec) l.sawRecord = true;
      if (key && key !== l.lastStatusKey) {
        l.lastStatusKey = key;
        l.lastActivity = now;
      }
      // Process-tree CPU and live tool subprocesses (M0-6d).
      const tree = [ps.get(fg!.pid), ...toolSubprocesses(ps, fg!.pid)].filter(Boolean) as { cpu: number }[];
      const cpu = tree.reduce((s, r) => s + r.cpu, 0);
      if (l.lastCpu >= 0 && cpu > l.lastCpu + 0.05) l.lastActivity = now;
      l.lastCpu = cpu;
      if (toolSubprocesses(ps, fg!.pid).length) l.lastActivity = now;
      const sig = this.transcriptSig(def.provider, n.sessionId);
      if (sig && sig !== l.transcriptSig) {
        if (l.transcriptSig) l.lastActivity = now;
        l.transcriptSig = sig;
      }

      const state = rec?.state ?? null;
      if (state === 'blocked') {
        l.blockedSince ??= now;
        if (now - l.blockedSince >= this.timing.blockedDebounceMs) {
          l.status = 'blocked';
          l.detail = rec?.msg ?? rec?.kind ?? 'waiting for input';
        }
        continue;
      }
      l.blockedSince = null;
      if (!rec && !l.sawRecord && now - l.spawnedAt > this.timing.startupWatchdogMs) {
        l.status = 'blocked';
        l.detail = 'no status since launch: is it waiting at a startup prompt (folder trust)?';
        continue;
      }
      if (state === 'done' || state === 'idle') {
        l.idleSince ??= now;
        l.status = state;
        l.detail = rec?.msg ?? null;
        if (!n.nudged && now - l.idleSince > this.timing.nudgeAfterMs) {
          try {
            if (this.isAttach(node)) {
              const host = await checkHost(this.rex, block);
              if (replaced()) continue;
              if (host.kind !== 'same') {
                this.holdHost(node, iter, block, host);
                continue;
              }
            }
            // The process that reported idle must still be the foreground, and still idle, right before typing.
            const front = (await this.rex.process(block)).foreground;
            if (front?.pid !== fg!.pid) continue;
            const latest = recordOf(await this.rex.programStatus(block), front)?.state;
            if (latest !== 'done' && latest !== 'idle') continue;
            if (replaced() || this.core.state.paused || fs.existsSync(resultFile)) continue;
            await this.rex.sendSubmit(block, nudgeText(this.ticketOf(n.id, n.iter), this.meta().bin, this.isAttach(node)));
            this.emit({ t: 'nudge_sent', node: n.id, iter: n.iter });
            l.nudgedAt = now;
            l.idleSince = null;
          } catch (e) {
            this.say(`nudge ${n.id} failed: ${(e as Error).message}`);
          }
        } else if (n.nudged && (l.nudgedAt ?? 0) + this.timing.holdAfterNudgeMs < now && now - l.idleSince > this.timing.nudgeAfterMs) {
          this.hold(n.id, n.iter, 'no_done_after_nudge', 'the agent stopped without calling `rex-wf done`, even after a reminder');
        }
        continue;
      }
      l.idleSince = null;
      const quietMs = node.quiet_after_sec * 1000;
      if (quietMs > 0 && now - l.lastActivity > quietMs) {
        l.status = 'quiet';
        l.detail = `no activity for ${Math.round((now - l.lastActivity) / 60000)} min`;
      } else {
        l.status = rec || l.sawRecord ? 'working' : 'starting';
        l.detail = rec?.msg ?? null;
      }
    }
  }

  /**
   * What the agent of `node` last said of itself, with process `front` in its pane. Records owned by
   * another (dead) process are stale (M0-1, M0-7). An attached pane is the user's own (ARCH §3.4): only a
   * record of the foreground process itself, and only while that process is this provider's agent, counts
   * there (the agent may have handed the terminal to $EDITOR, say).
   */
  private statusRecord(node: AgentNode, all: ProgramRecord[], front: { pid: number; name: string }): ProgramRecord | null {
    const { processNames } = adapterFor(this.agentDef(node).provider);
    return ownRecord(all, (r) =>
      this.isAttach(node) ? r.owner?.pid === front.pid && processNames.includes(baseName(front.name)) : !r.owner || r.owner.pid === front.pid || processNames.includes(r.owner.name),
    );
  }

  /**
   * One process snapshot, or null when process inspection is unavailable (no `ps`, or spawning it is not
   * permitted): polling then goes on without CPU / tool-subprocess signals instead of stopping.
   */
  private async procSnapshot(): Promise<Map<number, ProcRow> | null> {
    const m = await (this.opts.procs?.snapshot ?? psSnapshot)().catch(() => null);
    return m?.size ? m : null;
  }

  /** Last discovery attempt per `node:iter` (ms). */
  private readonly discoverAt = new Map<string, number>();

  /**
   * codex and agy do not pre-assign session ids, and `rex-wf done` reports one only at the end: find
   * the live session of a freshly spawned agent while it runs (SPEC §2.5.2), so Resume can continue it
   * if the agent dies before finishing. codex: the user thread whose rollout records this checkout,
   * started after the spawn, and holds this activation's launch pointer as a user turn (M0-S4; checkout
   * and time alone would swap concurrent threads of a shared checkout); agy: the conversation the agent's
   * process tree holds open. Only an
   * unambiguous match that no other node of the run owns is recorded; otherwise nothing is (and Resume
   * refuses rather than cold-starting).
   */
  private async discoverSession(nodeId: string, iter: number, def: AgentDefinition, pid: number, ps: Map<number, ProcRow>): Promise<void> {
    if ((def.provider !== 'codex' && def.provider !== 'agy') || process.env.REX_WF_FAKE_AGENT) return;
    const key = `${nodeId}:${iter}`;
    if (Date.now() - (this.discoverAt.get(key) ?? 0) < 3000) return;
    this.discoverAt.set(key, Date.now());
    const file = path.join(this.paths.nodeDir(nodeId), 'session.json');
    const rec = this.noted(file) as { cwd?: string; spawned_at?: string; session_id?: string } | undefined;
    const since = rec?.spawned_at ? Date.parse(rec.spawned_at) : Number.NaN;
    if (!rec?.cwd || !Number.isFinite(since)) return;
    let found: string[] = [];
    try {
      found =
        def.provider === 'codex'
          ? findCodexThreads(rec.cwd, since - 2000, pointer(this.ticketOf(nodeId, iter), this.paths.iterDir(nodeId, iter)))
          : await findAgyConversations([pid, ...descendants(ps, pid).map((r) => r.pid)], since - 10_000, this.opts.procs?.openFiles);
    } catch {
      return;
    }
    // The world moved while we looked (completed, restarted, found by another pass): record nothing.
    const now = this.core.node(nodeId);
    if (now.phase !== 'active' || now.iter !== iter || now.sessionId) return;
    const owned = new Set([...this.core.state.nodes.values()].filter((x) => x.id !== nodeId && x.sessionId).map((x) => x.sessionId!));
    found = found.filter((id) => !owned.has(id));
    if (found.length !== 1) return;
    const id = found[0]!;
    this.emit({ t: 'session_changed', node: nodeId, session_id: id, block_id: null });
    writeJsonAtomic(file, { ...rec, session_id: id });
    this.bindSeen(nodeId, id);
    this.say(`${nodeId}: ${def.provider} session ${id} found while it runs`);
  }

  private transcriptSig(provider: string, sessionId: string | null): string {
    if (!sessionId) return '';
    try {
      let file: string | null = null;
      if (provider === 'agy') file = path.join(process.env.ANTIGRAVITY_APP_DATA_DIR ?? path.join(process.env.HOME ?? '', '.gemini', 'antigravity-cli'), 'conversations', `${sessionId}.db-wal`);
      if (!file) return '';
      const st = fs.statSync(file);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return '';
    }
  }

  /** Agents waiting on a human per Rex (blocked / quiet / startup prompt). */
  liveWaiting(): Set<string> {
    const out = new Set<string>();
    for (const [id, l] of this.live) {
      const n = this.core.state.nodes.get(id);
      if (n?.phase === 'active' && (l.status === 'blocked' || l.status === 'quiet')) out.add(id);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Shell nodes
  // ---------------------------------------------------------------------------

  /** `own`: the step's `env`, filled in. It may change what the run brings (PATH), never what the engine tells the command. */
  private shellEnv(node: ShellNode, iter: number, own: Record<string, string>): Record<string, string> {
    const meta = this.meta();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(daemonEnv(process.env))) if (v !== undefined) env[k] = v;
    const runPath = this.runPath();
    if (runPath) env.PATH = runPath; // the test command finds the tools the launch did
    Object.assign(env, own);
    const wfVars: Partial<Record<ShellRunVar, string>> = {
      WF_RUN_ID: this.runId,
      // Outside Git there is no base and no integration checkout: unset beats a value that names nothing.
      ...(meta.workspace_kind === 'non-git'
        ? {}
        : { WF_BASE: meta.base_branch, WF_BASE_SHA: this.baseSha(), WF_INTEGRATION_BRANCH: this.paths.integrationBranch, WF_INTEGRATION_DIR: this.paths.integrationDir }),
      WF_NODES_DIR: this.paths.nodesDir,
      WF_NODE_ITER_DIR: this.paths.iterDir(node.id, iter),
      ...(this.core.state.approvedSha ? { WF_APPROVED_SHA: this.core.state.approvedSha } : {}),
    };
    Object.assign(env, wfVars, isJsonShell(node) ? { [SHELL_RESULT_VAR]: path.join(this.paths.iterDir(node.id, iter), ITER_FILES.shellResult) } : {}, {
      REX_WF_BIN: meta.bin,
      REX_WF_NODE_BIN: process.execPath, // see paneEnv
      REX_WF_RUN: this.runId,
      REX_WF_RUN_REPO: this.paths.repo,
    });
    for (const id of this.core.state.nodes.keys()) {
      const info = nodeInfo(this.core, this.paths, id);
      if (!info) continue;
      const up = id.toUpperCase();
      if (info.ref) env[`WF_REF_${up}`] = info.ref;
      if (info.branch) env[`WF_BRANCH_${up}`] = info.branch;
      for (const [k, v] of Object.entries(info.data)) env[`WF_DATA_${up}_${k.toUpperCase()}`] = v;
    }
    return env;
  }

  /** Make sure that no command of an earlier iteration still runs in the worktree of `rootId`. */
  private async clearWorktree(rootId: string): Promise<void> {
    const group = `session:${rootId}`;
    await this.endEarlier(this.wf.nodes.filter((d) => d.type === 'shell' && this.core.workspaceGroup(d.id) === group).map((d) => d.id), `the worktree of ${rootId}`);
  }

  /**
   * End what earlier iterations of shell steps `ids` still run: a command that a loop or a Retry replaced is
   * only no longer waited for, and one that timed out may take a moment to die. Throws when one cannot be
   * ended, or cannot be told from another program. (What a command that finished left in the background is its own.)
   */
  private async endEarlier(ids: readonly string[], where: string): Promise<void> {
    for (const id of ids) {
      const n = this.core.node(id);
      for (const { iter } of [...n.history]) {
        if (n.phase === 'active' && n.iter === iter) continue; // the scheduler keeps the others away from it
        const c = await this.commandOf(id, iter);
        if (c.is === 'over') continue;
        if (c.is === 'unsure') throw new Error(`${this.unsure(id, iter, c.pid)}. Nothing else is started in ${where} until it is gone: end it if it is, then Retry`);
        this.say(`${id}:${iter}: ending its command (pid ${c.pid}) before ${where} is used again`);
        killGroup(c.pid);
        if (!(await groupGone(c.pid, 6000))) throw new Error(`an earlier command of ${id} (process group ${c.pid}) still runs in ${where} and could not be ended: end it, then Retry`);
        this.over.add(`${id}:${iter}`);
      }
    }
  }

  private unsure(id: string, iter: number, pid: number | null): string {
    return pid === null
      ? `cannot tell whether the command that ${id} was starting in iteration ${iter} is running: the list of processes is not available`
      : `cannot tell whether process group ${pid} is still the command that ${id} started in iteration ${iter} (its first process is gone, or the list of processes is not available)`;
  }

  /** `node:iter` of the commands whose start was logged, or was about to be. */
  private readonly launched = new Set<string>();
  /** Those that are known to be over: their number may be another program's by now. */
  private readonly over = new Set<string>();
  /** Those of an earlier daemon whose process group was seen to be theirs. */
  private readonly verified = new Set<string>();

  /**
   * What is known of the command of one iteration. A group number is only taken for it when this daemon
   * started it, or its first process still has the mark of that very command (`shellToken`); when that
   * process is gone and others of the group are not, or `ps` says nothing, it is `unsure`.
   */
  private async commandOf(id: string, iter: number): Promise<{ is: 'over' } | { is: 'running'; pid: number } | { is: 'unsure'; pid: number | null }> {
    const key = `${id}:${iter}`;
    if (this.over.has(key) || !this.launched.has(key)) return { is: 'over' };
    const over = () => (this.over.add(key), { is: 'over' as const });
    const dir = this.paths.iterDir(id, iter);
    const exit = readShellExit(dir);
    if (exit && !exit.timedOut) return over();
    let pid = this.shells.get(key) ?? readShellPid(dir);
    // The daemon died while it started it. It has not begun, and now never will, unless it was first.
    if (pid === null) {
      if (voidShell(dir)) return over();
      pid = readShellPid(dir);
    }
    if (pid !== null) {
      if (!groupAlive(pid)) return over();
      if (this.ownShells.has(key) || this.verified.has(key)) return { is: 'running', pid };
    }
    const ps = await this.procSnapshot();
    if (!ps) return { is: 'unsure', pid };
    const token = shellToken(dir);
    pid ??= [...ps.values()].find((r) => r.args.includes(token) && groupAlive(r.pid))?.pid ?? null;
    if (pid === null) return over();
    const args = ps.get(pid)?.args;
    if (args?.includes(token)) this.verified.add(key);
    if (!groupAlive(pid)) return over();
    if (this.verified.has(key)) return { is: 'running', pid }; // maybe by another look at it, which has begun to end it
    // A wrapper of an older version has no mark; one that just ended is shown as `(sh)` or `<defunct>`.
    const legacy = args?.includes('REX_WF_SHELL_EXIT') && !args.includes('rex-wf-shell:');
    if (args === undefined || legacy || /^\(.*\)$|<defunct>/.test(args)) return { is: 'unsure', pid };
    return over(); // the number is another program's
  }

  /** Commands that are being ended, and those that would not end. */
  private readonly ending = new Map<string, 'ending' | 'stuck'>();

  /** End a command without holding up the pass: its step goes on in the one after no process of it is left. */
  private endLater(key: string, pid: number, kill: boolean): void {
    if (this.ending.has(key)) return;
    this.ending.set(key, 'ending');
    if (kill) killGroup(pid);
    void groupGone(pid, 10_000).then((gone) => {
      if (!gone) this.ending.set(key, 'stuck');
      void this.kick();
    });
  }

  /**
   * Why a shell step cannot start in the worktree of `rootId` yet although its agent's step is over: the
   * agent may still be in the turn in which it said so, or in that of a round that a loop replaced.
   */
  private async turnUnderway(rootId: string): Promise<{ status: 'working' | 'blocked'; detail: string } | null> {
    const agent = this.core.def(rootId) as AgentNode;
    const block = this.core.node(rootId).blockId;
    if (!block) return null;
    try {
      if (!(await this.rex.blockExists(block))) return null;
      const fg = (await this.rex.process(block)).foreground ?? null;
      if (!fg || isShellName(fg.name)) return null;
      const state = this.statusRecord(agent, await this.rex.programStatus(block), fg)?.state;
      // One that has not said a word may not be able to: it gets the time it would take to start.
      const turns = [...this.core.state.nodes.values()].filter((x) => x.type === 'agent' && this.core.workspaceGroup(x.id) === `session:${rootId}`).flatMap((x) => x.history);
      const since = Math.max(0, ...turns.map((h) => Date.parse(h.completedAt ?? h.activatedAt)));
      if (state === 'idle' || state === 'done' || (state === undefined && Date.now() - since > this.timing.deadGraceMs)) return null;
      if (state !== 'blocked') return { status: 'working', detail: `waiting for the agent of ${rootId} to finish its turn: both use one worktree` };
      return { status: 'blocked', detail: `the agent of ${rootId} waits for an answer in its pane; this step uses its worktree and starts once that is given` };
    } catch (e) {
      return { status: 'working', detail: `cannot tell whether the agent of ${rootId} is still at work: ${(e as Error).message.split('\n')[0]}` };
    }
  }

  /** The folder a shell step's `cwd` names, ready to use. Throws with the reason when there is none. */
  private async shellBase(node: ShellNode, iter: number): Promise<string> {
    const cwd = parseCwd(node.cwd);
    switch (cwd.kind) {
      case 'repo':
        return this.paths.repo;
      case 'run':
        return this.paths.runDir;
      case 'iteration':
        return this.paths.iterDir(node.id, iter);
      case 'integration':
        this.warn((await prepareIntegration(this.wf, this.paths, this.baseSha())).warnings);
        return this.paths.integrationDir;
      case 'worktree': {
        const root = this.core.sessionRootId(cwd.node);
        // Its branch is made with it, when the agent first starts: nothing is made here in its place.
        if (!(await revParse(this.paths.repo, `refs/heads/${this.paths.branch(root)}`).catch(() => null))) {
          throw new Error(`${root} has no worktree yet (it has not started in this run): Retry once it has, or change cwd`);
        }
        await this.clearWorktree(root);
        const r = await prepareWorktree(this.wf, this.paths, root, this.baseSha());
        this.warn(r.warnings);
        return r.dir;
      }
    }
  }

  private async driveShell(node: ShellNode, iter: number): Promise<void> {
    const n = this.core.node(node.id);
    const iterDir = this.paths.iterDir(node.id, iter);
    const key = `${node.id}:${iter}`;
    if (this.core.isHeld(node.id)) return;
    // Its end was logged, and only its result is still to be used (after a hold, or by a new daemon): that
    // `shell.exit` may be gone by now does not make it another end.
    if (n.shell === 'done' && n.shellExit) return this.finishShell(node, iter, n.shellExit);
    if (n.shell === 'none') {
      const group = this.core.workspaceGroup(node.id);
      /** Whether somebody else is at work in the worktree it is to run in: every pass looks again. */
      const busy = async (): Promise<boolean> => {
        if (!group) return false;
        const user = this.core.worktreeUser(node.id);
        const why = user ? { status: 'working' as const, detail: `waiting for ${user}: both use one worktree` } : await this.turnUnderway(group.slice('session:'.length));
        if (why) this.live.set(node.id, { ...this.freshLive(), ...why });
        else this.live.delete(node.id);
        return !!why;
      };
      if (await busy()) return;
      fs.mkdirSync(iterDir, { recursive: true });
      let base: string;
      let cwd: string;
      try {
        if (!group) await this.endEarlier([node.id], node.cwd === 'repo' ? 'the repository' : 'its folder'); // never two copies of a command
        base = await this.shellBase(node, iter);
        // The step's own folder is new and empty: a subfolder can only be made.
        if (node.cwd === 'iteration' && node.subdir) makeSubfolder(base, node.subdir);
        cwd = node.subdir ? subfolder(base, node.subdir) : base;
      } catch (e) {
        this.hold(node.id, iter, 'workspace_failed', (e as Error).message);
        return;
      }
      if (node.role === 'land') {
        const branch = await currentBranch(this.paths.repo);
        if (branch !== this.meta().base_branch) {
          this.hold(node.id, iter, 'wrong_branch', `main checkout is on "${branch ?? '(detached)'}", not "${this.meta().base_branch}"; switch back and Retry`);
          return;
        }
        if (!this.core.state.approvedSha) {
          this.hold(node.id, iter, 'gate_stale_sha', 'no approved SHA: landing requires an approval at a landing gate');
          return;
        }
        const untested = this.untestedLanding(this.core.state.approvedSha);
        if (untested) {
          this.hold(node.id, iter, 'gate_stale_sha', untested);
          return;
        }
        if (!(await this.checkBase(node.id, iter))) return;
      }
      if (node.role === 'test' && node.cwd !== 'integration') {
        // Only a run in the integration checkout tests the integration commit; a run in the user's
        // checkout tests other code, so it never qualifies any SHA for landing (validation rejects it).
        this.warn([`${node.id}: role "test" runs in the "${node.cwd}" checkout, not "integration": its outcome is not recorded for any SHA and cannot qualify a landing`]);
      } else if (node.role === 'test') {
        // Test outcomes are keyed by integration HEAD (SPEC §2.3): uncommitted edits in the checkout
        // (e.g. a manual fix before "Re-run tests") are committed first, so the tested tree is a SHA.
        try {
          const tested = await this.commitDirty(base, node.id, iter);
          writeFileAtomic(path.join(iterDir, TEST_SHA_FILE), tested + '\n');
        } catch (e) {
          this.hold(node.id, iter, 'workspace_failed', `could not record the tested commit: ${(e as Error).message}`);
          return;
        }
      }
      // The agent may have been given a new turn, and a Retry, a Stop or a loop may have come, while the folder was made ready.
      if (await busy()) return;
      const now = this.core.node(node.id);
      if (this.core.state.ended || now.phase !== 'active' || now.iter !== iter || now.shell !== 'none' || (group && this.core.worktreeUser(node.id))) return;
      const fill = (t: string) => render(t, { core: this.core, paths: this.paths, node, iter, arrivals: n.arrivals });
      let command: ShellCommandSpec = node.argv ? { argv: node.argv.map(fill) } : { cmd: fill(node.cmd ?? '') };
      const env = this.shellEnv(node, iter, Object.fromEntries(Object.entries(node.env ?? {}).map(([k, v]) => [k, fill(v)])));
      // A no-op test command (`true`, unset/empty param) proves nothing: record SKIPPED, never "passed".
      // What only became one with a step's result or the task in it is told from the command as it is now.
      const isTest = node.role === 'test' && node.cwd === 'integration';
      const test = isTest ? testCommand(node, this.meta().params) : null;
      if (test?.noop || (isTest && runsNothing(command))) {
        const shown = (test?.noop ? displayCommand(node, this.meta().params) : displayCommand(command, {})).trim();
        writeFileAtomic(path.join(iterDir, TEST_SKIPPED_FILE), shown + '\n');
        command = { cmd: `printf 'rex-wf: no test command configured (test_cmd=%s): tests SKIPPED\\n' ${shellQuote(shown)}` };
      }
      if (Object.hasOwn(this.frozenScripts, node.id)) {
        // What the run was to put there has no earlier content to differ from.
        const was = this.frozenScripts[node.id]!.filter((d) => d.status !== 'later');
        const there = stepScripts(node, this.meta().params, { repo: this.paths.repo, checkout: base });
        const drift = scriptDrift(was, node.cwd === 'repo' ? there : there.filter((d) => was.some((w) => w.path === d.path)));
        if (drift) this.warn([`${node.id}: ${drift.path} changed since the run was started (was ${drift.was}, now ${drift.now})`]);
      }
      try {
        // What is there now is no result of this command.
        if (isJsonShell(node)) fs.rmSync(path.join(iterDir, ITER_FILES.shellResult), { recursive: true, force: true });
        // Links in it may lead elsewhere by now. No await from here to the start; the wrapper looks once more.
        if (node.subdir) cwd = subfolder(base, node.subdir);
      } catch (e) {
        this.hold(node.id, iter, 'workspace_failed', (e as Error).message);
        return;
      }
      this.emit({ t: 'shell_intent', node: node.id, iter });
      const h = startShell({ ...command, cwd, env, iterDir, timeoutSec: node.timeout_sec, ...(node.subdir ? { within: fs.realpathSync.native(base) } : {}) });
      this.ownShells.add(key);
      this.emit({ t: 'shell_started', node: node.id, iter, pid: h.pid });
      h.done.then(() => {
        if (!groupAlive(h.pid)) this.over.add(key); // its number is free for others from now on
        void this.kick();
      });
      return;
    }
    if (n.shell === 'intent') {
      // Crash between intent and start: we cannot know whether it ran. Ask.
      if (!readShellExit(iterDir)) {
        const pid = readShellPid(iterDir);
        this.hold(node.id, iter, 'shell_unknown', `the engine crashed while starting this command${pid === null ? '' : `, which did start (process group ${pid})`}; Retry to run it again${pid === null ? '' : ': that ends the first one if it still runs'}`);
        return;
      }
    }
    let exit = readShellExit(iterDir);
    if (!exit || exit.timedOut) {
      const pid = this.shells.get(key) ?? n.shellPid;
      const own = this.ownShells.has(key);
      if (!exit && (!pid || (pid < 0 && own))) return; // it could not be started: that is about to be recorded
      // Started by an earlier daemon, whose timer died with it. Its own watchdog ends it in time, but may be
      // gone too, or be missing (an older version started it).
      const since = this.shellStartedAt.get(key);
      const due = !exit && !own && node.timeout_sec > 0 && !!since && Date.now() - since > node.timeout_sec * 1000;
      const goesOn = !exit && !due && !!pid && pid > 0 && pidAliveSafe(pid);
      if (goesOn && (own || this.verified.has(key))) return;
      const c = await this.commandOf(node.id, iter);
      if (this.core.state.ended || n.phase !== 'active' || n.iter !== iter) return;
      if (c.is !== 'over') {
        if (goesOn) return;
        // Nobody else gets the folder, and the step does not go on, while something of the command may still write there.
        if (c.is === 'unsure') this.hold(node.id, iter, 'shell_unknown', `${exit || due ? `the command timed out after ${node.timeout_sec}s, but ` : ''}${this.unsure(node.id, iter, c.pid)}. End it if it is, then Retry`);
        else if (this.ending.get(key) === 'stuck') this.hold(node.id, iter, 'shell_unknown', `the command (process group ${c.pid}) could not be ended: end it, then Retry`);
        else {
          if (due && !recordTimeout(iterDir, node.timeout_sec)) return void this.kick(); // it ended just now
          this.endLater(key, c.pid, !(own && exit)); // its own timer has done that
        }
        return;
      }
      // Without a status its wrapper was killed: a failure.
      exit = readShellExit(iterDir) ?? { exitCode: null, timedOut: false };
    }
    if (exit.outside) {
      this.hold(node.id, iter, 'workspace_failed', `subdir "${node.subdir}" led out of the folder this step runs in by the time it was started: nothing was run`);
      return;
    }
    this.finishShell(node, iter, exit);
  }

  private finishShell(node: ShellNode, iter: number, exit: { exitCode: number | null; timedOut: boolean }): void {
    const n = this.core.node(node.id);
    if (n.shell !== 'done') this.emit({ t: 'shell_done', node: node.id, iter, exit_code: exit.exitCode, timed_out: exit.timedOut });
    const ok = exit.exitCode === 0;
    const key = `${node.id}:${iter}`;
    // Passes call this every round until the completion is logged: one verification at a time.
    if (this.finishing.has(key)) return;
    this.finishing.add(key);
    void (async () => {
      let testSha: string | null = null;
      let testStatus: TestStatus | undefined;
      let note = '';
      if (node.role === 'test' && node.cwd !== 'integration') {
        note = ' (not run in the integration checkout: outcome not recorded for any SHA)';
      } else if (node.role === 'test') {
        // Record the outcome only for the commit that was actually tested, unchanged since.
        const tested = this.notedWord(path.join(this.paths.iterDir(node.id, iter), TEST_SHA_FILE));
        const head = await headSha(this.paths.integrationDir).catch(() => null);
        // Tracked content only: files the test itself creates (reports, caches) do not make it "changed".
        const clean =
          !!head &&
          (await workingTree(this.paths.integrationDir, copiedPaths(this.wf), true).catch(() => null)) ===
            (await gitOut(this.paths.integrationDir, ['rev-parse', 'HEAD^{tree}']).catch(() => ''));
        if (tested && head === tested && clean) testSha = tested;
        else note = ' (checkout changed during the test run: outcome not recorded for any SHA)';
        // No marker: a run started by a pre-M5a daemon. Derive it from the frozen command as RunCore does
        // for legacy logs (driveShell writes the marker for exactly these commands).
        const legacyNoop = () => !!testCommand(node, this.meta().params)?.noop;
        testStatus = !ok ? 'failed' : exists(path.join(this.paths.iterDir(node.id, iter), TEST_SKIPPED_FILE)) || legacyNoop() ? 'skipped' : 'passed';
      }
      // Verified on role: land (ARCH §5.4): a zero exit is not enough, the base branch must now be
      // exactly the approved SHA (a no-op or wrong-ref command must never be recorded as landed).
      const landedAt = node.role === 'land' && ok ? await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`).catch(() => null) : null;
      // No await below: the checks and the events they justify are one atomic step.
      if (this.core.node(node.id).phase !== 'active' || this.core.node(node.id).iter !== iter) return;
      // Only now that `shell.exit` is there, and only after exit 0: a command that failed has no result, whatever it wrote.
      const report = ok && isJsonShell(node) ? this.shellReport(node, iter) : null;
      if (report === 'unusable') return;
      if (node.role === 'land' && ok) {
        const approved = this.core.state.approvedSha;
        if (!approved || landedAt !== approved) {
          const base = this.meta().base_branch;
          this.hold(
            node.id,
            iter,
            'error',
            `the land command exited 0 but ${base} is at ${landedAt?.slice(0, 10) ?? '?'}, not the approved ${approved?.slice(0, 10) ?? '(none)'}: nothing was landed. Fix the command and Retry, or land it yourself (git merge --ff-only ${approved ?? '<sha>'}) and Complete`,
          );
          return;
        }
        const refs = readJson<Record<string, unknown>>(this.paths.refsFile) ?? {};
        writeJsonAtomic(this.paths.refsFile, { ...refs, landed_sha: approved, landed_at: nowIso(), base_branch: this.meta().base_branch });
        // Our own fast-forward moved the base branch: re-base the run so it is not flagged as moved.
        this.emit({ t: 'base_rebased', sha: approved, reason: 'landed' });
      }
      this.emit({
        t: 'node_completed',
        node: node.id,
        iter,
        generation: n.activeGen ?? this.core.state.generation,
        status: 'ok',
        verdicts: [report?.verdict ?? (ok ? 'ok' : 'fail')],
        data: report?.data ?? {},
        summary: report ? (report.summary ?? `${report.verdict} (exit 0)`) : (testStatus === 'skipped' ? 'skipped: no test command' : exit.timedOut ? `timed out after ${node.timeout_sec}s` : `exit ${exit.exitCode ?? 'killed'}`) + note,
        test_sha: testSha,
        ...(testStatus ? { test_status: testStatus } : {}),
      });
      void this.kick();
    })()
      .catch((e: Error) => this.say(`finishing ${key}: ${e.message}`))
      .finally(() => this.finishing.delete(key));
  }

  /**
   * What a finished command reported in `$WF_RESULT_FILE`. One that cannot be used holds the step: it is no
   * failure of the command that a `fail` route could deal with. Clearing the hold reads the file again. That
   * file, the exit status and the workflow are all this goes by, so a new daemon comes to the same.
   */
  private shellReport(node: ShellNode, iter: number): { verdict: string; data: Record<string, string>; summary: string | null } | 'unusable' {
    const iterDir = this.paths.iterDir(node.id, iter);
    if (exists(path.join(iterDir, ITER_FILES.superseded))) return 'unusable';
    const r = readShellResult(node, iterDir, this.wf.nodes.map((n) => n.id));
    if (r.ok) return r;
    const why = [...r.problems.slice(0, 5), ...(r.problems.length > 5 ? [`and ${r.problems.length - 5} more`] : [])].join('; ');
    this.hold(
      node.id,
      iter,
      'shell_result_invalid',
      `the command exited 0, but $${SHELL_RESULT_VAR} ${why}. Look at its log, then fix the command and Retry, correct the file and Clear this hold, or Complete by hand (${path.join(iterDir, ITER_FILES.shellResult)})`,
    );
    return 'unusable';
  }

  private readonly finishing = new Set<string>();

  // ---------------------------------------------------------------------------
  // Report / gate
  // ---------------------------------------------------------------------------

  private driveReport(nodeId: string, iter: number): void {
    const node = this.core.def(nodeId);
    if (node.type !== 'report') return;
    const n = this.core.node(nodeId);
    const iterDir = this.paths.iterDir(nodeId, iter);
    fs.mkdirSync(iterDir, { recursive: true });
    const text = render(node.template, { core: this.core, paths: this.paths, node, iter, arrivals: n.arrivals });
    writeFileAtomic(path.join(iterDir, ITER_FILES.report), text);
    this.emit({ t: 'node_completed', node: nodeId, iter, generation: n.activeGen ?? this.core.state.generation, status: 'ok', verdicts: ['out'], data: {}, summary: path.join(iterDir, ITER_FILES.report) });
  }

  /** What a gate's `show` list points at (SPEC §2.3), resolved against the latest iterations: also what is not there. */
  private gateShowFiles(node: GateNode): GateFile[] {
    const integration: GateFile = { node: null, iter: 1, base: path.basename(this.paths.integrationDiff), file: this.paths.integrationDiff };
    const out = node.show.map((item): GateFile => {
      if (item === 'integration_diff') return integration;
      const info = nodeInfo(this.core, this.paths, item.node);
      const file = !info ? null : item.artifact === 'diff' ? info.diff : item.artifact === 'log' ? info.log : info.path;
      return { node: item.node, iter: file ? info!.iter : this.core.node(item.node).iter, base: shownBase(this.core.def(item.node).type, item.artifact), file };
    });
    // Whatever the workflow has it show: what somebody lands here, they can read here.
    if (this.core.graph.landingChoices(node).length && !out.includes(integration)) out.unshift(integration);
    return out;
  }

  private readonly reviews = new Map<string, GateReview>();

  /** What iteration `iter` of a gate was opened on; null: that is not written yet, or is not what was written. */
  private reviewOf(id: string, iter: number): GateReview | null {
    const key = `${id}:${iter}`;
    const known = this.reviews.get(key);
    if (known) return known;
    const review = loadReview(this.paths.iterDir(id, iter), this.root(), this.paths.integrationDiff);
    if (review) this.reviews.set(key, review);
    return review;
  }

  /** Why nobody can have reviewed what iteration `iter` of a gate would land; null: the diff that was made for it is there, as it was made. */
  private unreviewed(id: string, iter: number): string | null {
    const diff = this.reviewOf(id, iter)?.diff;
    if (!diff) return 'none was made';
    return diff.status === 'failed' ? diff.error : diffProblem(diff, this.root());
  }

  /** Make integration.diff. Whatever Git has to say instead of a diff never gets into it, and none of an earlier commit stays there. */
  private async makeDiff(base_sha: string, head_sha: string): Promise<DiffStatus> {
    try {
      return saveDiff(this.paths.integrationDiff, await diffRange(this.paths.repo, base_sha, head_sha), base_sha, head_sha);
    } catch (e) {
      this.dropDiff();
      return { status: 'failed', base_sha, head_sha, error: (e as Error).message.trim().split('\n').slice(0, 3).join(' ') };
    }
  }

  /** What is at its place goes: a report names whatever is there (`run.integration_diff`). */
  private dropDiff(): void {
    makeRoom(this.paths.integrationDiff);
    fs.rmSync(this.paths.integrationDiff, { force: true });
  }

  /** Is the integration diff among what this gate shows, asked for or not? */
  private showsDiff(node: GateNode): boolean {
    return this.gateShowFiles(node).some((f) => f.file === this.paths.integrationDiff);
  }

  /** The commit that is integrated so far. Null: there is none. Throws where Git cannot say. */
  private async integrated(): Promise<string | null> {
    return this.meta().workspace_kind === 'non-git' ? null : findCommit(this.paths.repo, this.paths.integrationBranch);
  }

  /** Write gate.md (and the pinned integration diff) for a pending gate. */
  private async prepareGate(node: GateNode, iter: number, arrivals: Arrival[]): Promise<void> {
    const iterDir = this.paths.iterDir(node.id, iter);
    fs.mkdirSync(iterDir, { recursive: true });
    let unknown = false;
    const sha = await this.integrated().catch(() => ((unknown = true), null));
    const base = this.baseSha();
    let diff: DiffStatus | null = null;
    let count: number | null = null;
    if (this.showsDiff(node)) {
      if (sha) {
        diff = await this.makeDiff(base, sha);
        count = await commitCount(this.paths.repo, base, sha).catch(() => null);
      } else if (!unknown) this.dropDiff(); // of a commit that is not there any more. Where Git cannot say, it may be there still.
    }
    const was = this.reviewOf(node.id, iter);
    // Where Git cannot say what the commit is, it is the one from before, now without a diff: nobody lands on a guess.
    const review: GateReview = { sha: unknown ? (was?.sha ?? null) : sha, base_sha: base, revision: (was?.revision ?? 0) + 1, diff };
    writeFileAtomic(path.join(iterDir, 'gate.md'), gateText(this.core, this.paths, { node, iter, arrivals, sha, unknown, diff, count, revision: review.revision, show: this.gateShowFiles(node) }));
    saveReview(iterDir, review);
    this.reviews.set(`${node.id}:${iter}`, review);
  }

  /**
   * A landing choice is refused (ARCH §5.4) when the integration moved since the gate opened (the
   * human reviewed another diff: it is regenerated), when it would land something whose diff could not be
   * made (it is tried again each time) or is not the one that was made any more or, when it routes to landing now (`landsNow`), when HEAD was never tested and nobody took an override path for it (only in workflows that have a
   * `role: test` step).
   */
  private async landingPrecheck(def: GateNode, iter: number, choice: string, sha: string | null, overrideSha: string | null, landsNow: boolean): Promise<void> {
    const was = this.reviewOf(def.id, iter);
    const again = () => this.prepareGate(def, iter, this.core.node(def.id).arrivals);
    if (!was || was.sha !== sha) {
      await again();
      throw new Error(`the integration branch moved since this gate opened (now ${sha?.slice(0, 10) ?? 'none'}): gate.md and the integration diff were regenerated; review them, then decide again`);
    }
    if (was.base_sha !== null && was.base_sha !== this.baseSha()) {
      await again();
      throw new Error(`the base moved since this gate opened (now ${this.baseSha().slice(0, 10)}): gate.md and the integration diff were regenerated; review them, then decide again`);
    }
    // Where the choice only repairs something, or somebody decides once more before the end, the diff can still be missing.
    const unseen = this.landsUnseen(def.id, choice);
    const lost = was.diff?.status === 'ok' ? this.unreviewed(def.id, iter) : null;
    if (was.base_sha === null || lost || (sha && unseen && was.diff?.status !== 'ok')) {
      await again();
      const now = this.reviewOf(def.id, iter)?.diff;
      if (now?.status === 'ok' && was.base_sha !== null) throw new Error(`the integration diff ${lost ? `was not the one that was made for review (${lost})` : 'could not be generated before'}, and is there now: review it, then decide again`);
    }
    const why = sha && unseen ? this.unreviewed(def.id, iter) : null;
    if (why) throw new Error(`the integration diff could not be generated (${why}). ${diffRefusal(this.reviewOf(def.id, iter)?.diff)}`);
    // The tested check is about what lands now: a landing-capable choice whose firing route re-runs the
    // tests (or meets another gate) first, e.g. a retest loop with traversals left, is not refused for it.
    if (!sha || !landsNow) return;
    const hasTests = this.wf.nodes.some((x) => x.type === 'shell' && x.role === 'test');
    const s = this.core.state;
    // Landing on through a failed test is itself the override path (recorded once confirmed), only for the SHA that failed.
    const overriding = overrideSha === sha;
    // Skipped tests are not refused here: decideGate asks for an explicit acknowledgment instead.
    const t = s.tests.get(sha);
    if (hasTests && t !== 'passed' && t !== 'skipped' && !overriding && !s.overrides.some((o) => o.sha === sha && o.kind !== 'untested_ack')) {
      throw new Error(`integration ${sha.slice(0, 10)} ${t === 'failed' ? 'failed its tests' : 'was never tested'} and no override path was taken for it: re-run the tests first`);
    }
  }

  /**
   * Backstop at the land step for what the gate could not check: a gate whose route re-runs the tests
   * before landing (gate → test → land) decides before the outcome exists. The approved SHA must have
   * passed, or carry the override the gate would have required (an `untested_ack` for skipped tests).
   * Returns the hold detail, or null when landing may go on.
   */
  private untestedLanding(sha: string): string | null {
    if (!this.wf.nodes.some((x) => x.type === 'shell' && x.role === 'test')) return null;
    const s = this.core.state;
    const t = s.tests.get(sha);
    const short = sha.slice(0, 10);
    const manual = `land it yourself (git merge --ff-only ${sha}) and Complete, or Stop the run`;
    if (t === 'passed') return null;
    if (t === 'skipped') {
      if (s.overrides.some((o) => o.kind === 'untested_ack' && o.sha === sha)) return null;
      return `tests were skipped at ${short} (no test command ran) and nobody acknowledged landing untested code (the landing gate decided before the tests ran): ${manual}`;
    }
    // Permission to land untested code is not permission to land a known failure (a later real test at
    // the same SHA may have failed after the ack): that needs its own override.
    if (s.overrides.some((o) => o.sha === sha && o.kind !== 'untested_ack')) return null;
    return `the approved ${short} ${t === 'failed' ? 'failed its tests' : 'was never tested'} and no override was recorded for it: ${manual}`;
  }

  /**
   * Whether deciding `choice` on gate `nodeId` NOW routes forward to a `role: land` shell without re-running
   * a test first (SPEC §2.3 override trace). Only the edges that fire for this decision count, as RunCore
   * routes a completion: the port's forward edges, plus the `on_exhausted` routes of its loop edges that
   * are exhausted now (an exhausted batch fires none of its loops). A loop with traversals left goes back
   * (e.g. to re-run the failed test): it does not land now. A `role: test` shell on the way re-runs the
   * tests: the route stops there. With `stopAtGates` it also stops at another gate (which decides again).
   * Downstream exhaustion routes are followed conservatively. Separate from landingChoices(), which
   * conservatively decides which choices need the landing confirm.
   */
  private routesToLandNow(nodeId: string, choice: string, stopAtGates: boolean): boolean {
    const seeds = this.core.routesOf(nodeId, choice).flatMap((r) => (r.kind !== 'loop' && r.to ? [r.to] : []));
    return this.reachesLand(seeds, (x) => (x.type === 'shell' && x.role === 'test') || (stopAtGates && x.type === 'gate'));
  }

  /** Whether what the gate shows now may land by this choice without another gate, also after a new test run or a way back. */
  private landsUnseen(nodeId: string, choice: string): boolean {
    return this.reachesLand(this.core.routesOf(nodeId, choice).flatMap((r) => r.to ?? []), (x) => x.type === 'gate');
  }

  private reachesLand(seeds: string[], stops: (n: WorkflowNode) => boolean): boolean {
    const g = this.core.graph;
    const stop = new Set([...g.nodes.values()].filter(stops).map((x) => x.id));
    return [...g.forwardReach(seeds, stop)].some((id) => {
      const x = g.nodes.get(id);
      return x?.type === 'shell' && x.role === 'land';
    });
  }

  /** Serializes gate decisions of this run: each validates and commits against the state the previous one left. */
  private decisions: Promise<unknown> = Promise.resolve();

  /** Landing choices need a 2-step confirm pinned to the audit that was read (SPEC §2.3 gate rule). */
  gateDecide(nodeId: string, iter: number, choice: string, note: string | null, consent: GateConsent | null = null): Promise<GateAnswer> {
    const run = this.decisions.then(() => this.decideGate(nodeId, iter, choice, note?.trim() || null, consent));
    this.decisions = run.catch(() => undefined);
    return run;
  }

  /** `note`: null or with something in it, in the one form in which it is confirmed, logged and passed on. */
  private async decideGate(nodeId: string, iter: number, choice: string, note: string | null, consent: GateConsent | null): Promise<GateAnswer> {
    const def = this.core.def(nodeId);
    if (def.type !== 'gate') throw new Error(`${nodeId} is not a gate`);
    const assertPending = () => {
      if (!this.isCurrent()) throw new Error(`run ${this.runId} is gone: nothing was decided`);
      if (this.core.state.ended) throw new Error(`the run has ended (${this.core.state.ended.outcome})`);
      const x = this.core.node(nodeId);
      if (x.phase !== 'active' || x.iter !== iter) throw new Error(`gate ${nodeId} iter ${iter} is not pending`);
    };
    assertPending();
    const n = this.core.node(nodeId);
    const c = gateChoices(def).find((x) => x.id === choice);
    if (!c) throw new Error(`unknown choice "${choice}" (choices: ${gateChoices(def).map((x) => x.id).join(', ')})`);
    if (c.note === 'required' && !note) throw new Error(`choice "${choice}" requires a note`);
    const landing = this.core.graph.landingChoices(def).includes(choice);
    // Override trace (SPEC §2.3): sending a failed-test integration on toward landing is recorded for
    // the SHA that failed, and only while the integration is still at that SHA.
    const failed = flattenArrivals(n.arrivals).filter((a) => {
      const src = this.core.def(a.from);
      return src.type === 'shell' && src.role === 'test' && a.verdicts.includes('fail');
    });
    const hasTests = this.wf.nodes.some((x) => x.type === 'shell' && x.role === 'test');
    /** What the choice does now, by the run's own log. `head` comes from Git and is asked for apart. */
    const terms = (head: string | null) => {
      // Does this decision send the failed integration forward toward a `role: land` shell (not back to re-test)?
      const overriding = failed.length > 0 && this.routesToLandNow(nodeId, choice, false);
      // Does it reach a land shell now (no test re-run or other gate first)? Only then is HEAD's test status checked.
      const landsNow = landing && this.routesToLandNow(nodeId, choice, true);
      // Landing a commit whose tests were skipped needs an explicit acknowledgment pinned to that SHA
      // (a new commit has no test outcome at all, so the hard refusal applies to it).
      const untested = landsNow && hasTests && !!head && this.core.state.tests.get(head) === 'skipped' && !overriding;
      return { overriding, landsNow, untested };
    };
    const first = terms(null);
    const confirms = landing || !!c.confirm;
    const pinsHead = confirms || first.overriding;
    /** What the gate shows of the integration is not of the commit that is there now, if any: it is made again, or withheld. */
    const refresh = async () => {
      assertPending();
      if (this.showsDiff(def)) await this.prepareGate(def, iter, n.arrivals);
    };
    /** Every look at the commit that this choice is about. Where Git cannot say, that is not the same as no commit: nobody can tell whether what was reviewed is there still. */
    const lookUp = async (): Promise<string | null> => {
      if (!pinsHead) return null;
      try {
        return await this.integrated();
      } catch (e) {
        await refresh();
        throw new Error(`Git could not say what the integration commit is, so nothing was decided: try again (${(e as Error).message.trim().split('\n')[0]})`);
      }
    };
    const head = await lookUp();
    let overrideSha: string | null = null;
    if (first.overriding) {
      const shas = new Set(failed.map((a) => this.testShaOf.get(`${a.from}:${a.iter}`) ?? null));
      const pinned = shas.size === 1 ? [...shas][0]! : null;
      if (!pinned) throw new Error('the failed test outcome is not recorded for a single integration commit (the checkout changed during the run, or it was completed by hand): re-run the tests before overriding them');
      if (head !== pinned) throw new Error(`the integration branch moved since the tests failed at ${pinned.slice(0, 10)} (now ${head?.slice(0, 10) ?? 'none'}): re-run the tests on the new commit before overriding them`);
      overrideSha = pinned;
    }
    if (landing) await this.landingPrecheck(def, iter, choice, head, overrideSha, first.landsNow);
    else if (confirms) {
      // It lands nothing, so it is not refused for this. But what it is confirmed with is what is there now.
      const was = this.reviewOf(nodeId, iter);
      if (was && (was.sha !== head || (head && !was.diff))) await refresh();
    }
    const count = confirms && head ? await commitCount(this.paths.repo, this.baseSha(), head).catch(() => null) : null;
    /** The page to confirm, as everything is at this moment: nothing in it is waited for. It is about one commit, that of the diff which the gate shows: each of the two was looked up by itself. */
    const page = () => {
      const seen = this.showsDiff(def) ? this.reviewOf(nodeId, iter) : null;
      // A commit without even a failed diff is one from before, which Git could not look up when the gate was written again.
      if (seen?.sha && !seen.diff && !landing) throw new Error('Git could not say what the integration commit is, so nothing was decided: try again');
      if (seen && seen.sha !== head) throw new Error(`the integration branch moved while deciding (now ${seen.sha?.slice(0, 10) ?? 'none'}): review it, then decide again`);
      return this.auditOf(def, iter, c, note, { head, count, landing, hasTests, untested: terms(head).untested });
    };
    if (confirms) {
      const needs_confirm = page();
      const why = staleConsent(consent, needs_confirm);
      if (why) return { ok: false, needs_confirm, stale_audit: { sent: consent?.audit_version ?? null, why } };
      if (!consent?.audit_version || (needs_confirm.requires_ack && consent.ack_untested !== head)) return { ok: false, needs_confirm };
    }
    // Commit point: re-validate against the state as it is now (the gate may have been cancelled or the
    // run stopped, and the integration may have moved while git ran), then log without awaiting.
    const now = await lookUp();
    assertPending();
    if (now !== head) await refresh();
    if (now !== head) throw new Error(`the integration branch moved while deciding (now ${now?.slice(0, 10) ?? 'none'}): review it, then decide again`);
    if (confirms) {
      const needs_confirm = page();
      const why = staleConsent(consent, needs_confirm);
      if (why) return { ok: false, needs_confirm, stale_audit: { sent: consent?.audit_version ?? null, why } };
    }
    const { overriding, landsNow, untested } = terms(head);
    if (overriding !== first.overriding || landsNow !== first.landsNow) throw new Error('the routing of this choice changed while deciding (a loop was reset or exhausted): decide again');
    // Read once more, from beginning to end, after all that was waited for: what lands is what was reviewed.
    const unread = landing && head ? this.unreviewed(nodeId, iter) : null;
    if (unread && this.landsUnseen(nodeId, choice)) {
      await this.prepareGate(def, iter, n.arrivals);
      throw new Error(`the integration diff was not the one that was made for review (${unread}): nothing was decided. It was generated again: review it, then decide again`);
    }
    const overrides: OverrideRecord[] = [];
    if (overriding) overrides.push({ kind: 'test_override', node: nodeId, sha: overrideSha, note: note ?? `tests failed; "${c.label}" chosen anyway` });
    if (untested && !this.core.state.overrides.some((o) => o.kind === 'untested_ack' && o.sha === head)) {
      overrides.push({ kind: 'untested_ack', node: nodeId, sha: head, note: note ?? 'landed without tests: no test command ran' });
    }
    this.fence();
    // One record for all of it: there is no moment at which a part of the decision holds and the rest does not.
    this.emit({
      t: 'gate_decided', node: nodeId, iter, choice, note, confirmed: confirms,
      // A diff that nobody could see is no review: what repairs the run from here on approves nothing.
      approved_sha: landing && !unread ? head : null,
      audit_version: consent?.audit_version ?? null,
      overrides,
      feedback: { source: `${def.id}: ${c.label}`, note },
      completion: { generation: n.activeGen ?? this.core.state.generation, verdicts: [choice] },
    });
    this.restoreFeedback();
    void this.kick();
    return { ok: true };
  }

  private fenced = false;

  /** Before the first record that an older engine would misread, the run says that it is not for one (`WHOLE_DECISIONS`). */
  private fence(): void {
    if (this.fenced) return;
    const file = this.paths.frozenWorkflow;
    const frozen = readJson<FrozenWorkflow & { workflow: { min_protocol?: number } }>(file);
    if (!frozen) throw new Error(`run ${this.runId}: missing ${file}: nothing was decided`);
    if ((frozen.workflow.min_protocol ?? 0) < WHOLE_DECISIONS) {
      writeJsonAtomic(file, { ...frozen, workflow: { ...frozen.workflow, min_protocol: WHOLE_DECISIONS } }, fs.statSync(file).mode & 0o777);
      syncDir(path.dirname(file)); // the log must not be the first of the two to survive a power cut
    }
    this.fenced = true;
  }

  private auditOf(def: GateNode, iter: number, c: { id: string; label: string }, note: string | null, f: { head: string | null; count: number | null; landing: boolean; hasTests: boolean; untested: boolean }): ConfirmInfo {
    const { head, count, untested } = f;
    const s = this.core.state;
    const label = def.confirm_label ? render(def.confirm_label, { core: this.core, paths: this.paths, node: def, iter, arrivals: this.core.node(def.id).arrivals }) : c.label;
    const about = f.landing || !!head;
    const base = this.meta().base_branch;
    const overrides = s.overrides.filter((o) => !o.sha || o.sha === head).map((o) => `${o.kind} ${o.node}${o.sha ? ` @ ${o.sha.slice(0, 10)}` : ''}${o.note ? `: ${o.note}` : ''}`);
    const ran = head ? s.tests.get(head) : undefined;
    const review = this.reviewOf(def.id, iter);
    const question = about ? label : `${label.replace(/\?$/, '')}?`;
    const page: Omit<ConfirmInfo, 'audit_version' | 'text'> = {
      choice: c.id,
      label: c.label,
      question,
      branch: about ? base || null : null,
      base_sha: about ? this.baseSha() || null : null,
      integration_sha: head,
      commit_count: count,
      diff_status: review?.diff ?? null,
      routes: this.core.routesOf(def.id, c.id),
      tests: { status: !head || !f.hasTests ? 'n/a' : (ran ?? 'not run'), outcomes: head ? [...(s.testsByNode.get(head) ?? [])].map(([node, status]) => ({ node, status })) : [] },
      overrides,
      requires_ack: untested,
    };
    const tests = head ? (ran === 'skipped' ? 'SKIPPED' : (ran ?? 'not run')) : 'n/a';
    return {
      ...page,
      // `revision` and the generation count what changed and was changed back: that was read by nobody either.
      audit_version: sha256(JSON.stringify([this.paths.repo, this.runId, s.startedAt, def.id, iter, note, page, review?.revision ?? 0, this.core.consentGeneration(def.id, head)])),
      text: about ? landingText(question, head, count, base, tests, overrides, untested) : `${question}${overrides.length ? ` overrides: ${overrides.join('; ')}` : ''}`,
    };
  }

  /**
   * Go on with a gate whose decision was logged by an engine from before 0.3.2, which died before it logged the
   * completion. Such a gate would wait for a second decision although the first one counts.
   */
  private finishDecisions(): void {
    if (this.core.state.ended) return;
    for (const n of this.core.pendingGates()) {
      const d = this.core.state.gateDecisions.findLast((x) => x.node === n.id && x.iter === n.iter);
      if (!d || !this.core.gateChoiceIds(n.id).includes(d.choice)) continue;
      this.say(`finishing the decision of ${n.id} (${d.choice}) that was cut short`);
      this.emit({ t: 'node_completed', node: n.id, iter: n.iter, generation: n.activeGen ?? this.core.state.generation, status: 'ok', verdicts: [d.choice], data: {}, summary: d.note });
    }
  }

  /**
   * The feedback.md of every decision, where it does not say what was decided: it may be missing, or be of a decision
   * that an engine died over. What counts is the log. Where it cannot be written, `render` passes on what the log says.
   */
  private restoreFeedback(): void {
    const last = new Map(this.core.state.gateDecisions.map((d) => [`${d.node}:${d.iter}`, d]));
    for (const d of last.values()) {
      const file = path.join(this.paths.iterDir(d.node, d.iter), ITER_FILES.feedback);
      const def = this.core.def(d.node);
      if (def.type !== 'gate') continue;
      const text = feedbackText(def, d);
      try {
        if (readText(file, this.root()) === text) continue;
      } catch {
        // missing, or nothing that is to be read: it is replaced, not followed
      }
      try {
        placeInside(path.dirname(file), this.root());
        makeRoom(file);
        writeFileAtomic(file, text);
      } catch (e) {
        this.say(`feedback of ${d.node}: ${(e as Error).message}`); // decided it is all the same
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Waiting for a signal
  // ---------------------------------------------------------------------------

  /** Set for the next deadline of a wait step. Only a wake-up: whether one has passed is always told from the log and the clock. */
  private waitTimer: NodeJS.Timeout | null = null;

  /** When the current iteration of wait step `def` gives up (ms); null: never. */
  private deadlineOf(def: WaitNode): number | null {
    const at = this.core.node(def.id).history.at(-1)?.activatedAt;
    return at ? waitDeadline(def, at) : null;
  }

  /** Whether iteration `iter` of wait step `id` waits now. */
  private waits(id: string, iter: number): boolean {
    const n = this.core.node(id);
    return n.phase === 'active' && n.iter === iter && !this.core.state.ended;
  }

  /**
   * Go on with every signal that was taken, but whose step an engine that died did not complete. The signal
   * counts, however late it is now: so this comes before anything else is done to the run, above all before
   * another wait times out. That could end the run, and the signal, though accepted, would be lost.
   */
  private takeReceipts(): void {
    for (const { node, iter, data, summary } of [...this.core.state.signals.values()]) {
      const def = this.core.graph.nodes.get(node);
      if (def?.type === 'wait' && this.waits(node, iter)) this.completeWait(def, 'received', data, summary);
    }
  }

  /** End the waits whose time is up, in the order in which it was up: the first may end the run, and the others with it. */
  private settleWaits(): void {
    if (this.core.state.ended || !this.isCurrent()) return;
    this.takeReceipts();
    const now = Date.now();
    const due = this.wf.nodes.flatMap((def) => {
      if (def.type !== 'wait' || this.core.node(def.id).phase !== 'active') return [];
      const deadline = this.deadlineOf(def);
      return deadline !== null && now >= deadline ? [{ def, deadline, iter: this.core.node(def.id).iter }] : [];
    });
    due.sort((a, b) => a.deadline - b.deadline || (a.def.id < b.def.id ? -1 : 1));
    for (const { def, iter } of due) if (this.waits(def.id, iter)) this.completeWait(def, 'timeout', {}, `timed out after ${def.timeout_sec}s`);
  }

  private completeWait(def: WaitNode, port: 'received' | 'timeout', data: Record<string, string>, summary: string | null): void {
    const n = this.core.node(def.id);
    this.emit({ t: 'node_completed', node: def.id, iter: n.iter, generation: n.activeGen ?? this.core.state.generation, status: 'ok', verdicts: [port], data, summary });
  }

  private wakeForWaits(): void {
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = null;
    if (this.disposed || this.core.state.ended) return;
    const next = this.wf.nodes.flatMap((d) => (d.type === 'wait' && this.core.node(d.id).phase === 'active' ? (this.deadlineOf(d) ?? []) : []));
    if (!next.length) return;
    // A timer cannot be set for more than 2^31 ms: one for a later time wakes up early, and is set again.
    this.waitTimer = setTimeout(() => void this.kick(), Math.min(Math.max(0, Math.min(...next) - Date.now()), MAX_TIMER_MS));
    this.waitTimer.unref();
  }

  /**
   * Something outside has happened that iteration `iter` of wait step `nodeId` waits for. Told again by the
   * same id it changes nothing. Refused for any other iteration than the one that waits now: a late signal
   * must never pass for the next one, and an early one is not kept. Nothing in here is waited for, so what is
   * checked is still so when it is logged.
   */
  signal(nodeId: string, iter: number, signalId: string, data: unknown = {}, summary: string | null = null): IpcMethods['signal']['result'] {
    const badId = signalIdProblem(signalId);
    if (badId) throw new Error(badId);
    if (!Number.isSafeInteger(iter) || iter < 1) throw new Error('the iteration of a signal must be a positive integer');
    if (summary !== null && (typeof summary !== 'string' || summary.includes('\0'))) throw new Error('the summary of a signal must be a text without NUL');
    const def = this.core.graph.nodes.get(nodeId);
    if (!def) throw new Error(`run ${this.runId} has no step "${nodeId}"`);
    if (def.type !== 'wait') throw new Error(`${nodeId} is a ${def.type} step: only a wait step takes a signal`);
    // Before anything else is asked of it: some time may be up, and no pass has seen that yet.
    const before = this.core.state.eventCount;
    this.settleWaits();
    if (this.core.state.eventCount !== before) void this.kick();
    const answer = { node: nodeId, iter, signal: def.signal };
    const used = this.core.state.signals.get(signalId);
    if (used?.node === nodeId && used.iter === iter) return { status: 'duplicate', ...answer };
    if (used) throw new Error(`signal id "${signalId}" was already used for ${used.node} iteration ${used.iter}: it cannot count for ${nodeId} iteration ${iter} too. Give each signal an id of its own`);
    const over = this.notWaiting(nodeId, iter);
    if (over) throw new Error(`${over}: signal "${signalId}" was refused`);
    const problems = checkSignalData(def.data_schema, data, this.wf.nodes.map((n) => n.id));
    if (problems.length) throw new Error(`signal "${signalId}" was refused, and ${nodeId} still waits: ${problems.join('; ')}`);
    const given = { ...(data as Record<string, string>) };
    const said = summary?.trim() || null;
    this.emit({ t: 'signal_received', node: nodeId, iter, signal_id: signalId, data: given, summary: said });
    this.completeWait(def, 'received', given, said);
    void this.kick();
    return { status: 'delivered', ...answer };
  }

  /** Why iteration `iter` of wait step `id` does not wait for a signal now; null: it does. */
  private notWaiting(id: string, iter: number): string | null {
    const { ended } = this.core.state;
    if (ended) return `run ${this.runId} has ended (${ended.outcome})`;
    const n = this.core.node(id);
    const rec = n.history.find((h) => h.iter === iter);
    const now = n.phase === 'active' ? `; it waits in iteration ${n.iter} now` : '';
    if (!rec) return n.iter ? `${id} has not reached iteration ${iter} (its latest is ${n.iter})` : `${id} has not been reached yet`;
    if (n.phase === 'active' && n.iter === iter) return null;
    const was = `iteration ${iter} of ${id}`;
    if (rec.status === 'superseded') return `${was} was given up when a loop went back before it${now}`;
    if (rec.status === 'cancelled') return `${was} was cancelled${now}`;
    if (rec.manual) return `${was} was completed by hand${now}`;
    if (rec.verdicts?.includes('timeout')) return `${was} timed out at ${rec.completedAt}${now}`;
    return `${was} already received its signal${now}`;
  }

  // ---------------------------------------------------------------------------
  // Control & recovery
  // ---------------------------------------------------------------------------

  pause(): void {
    if (!this.core.state.paused && !this.core.state.ended) this.emit({ t: 'run_paused' });
    this.publish();
  }

  resume(): void {
    if (this.core.state.paused && !this.core.state.stopped) this.emit({ t: 'run_resumed' });
    void this.kick();
  }

  async stop(): Promise<void> {
    if (!this.isCurrent()) throw new Error(`a different run now has the id ${this.runId}, or it is gone: nothing was done`);
    if (!this.core.state.ended) {
      // Running agents and shells are never killed (SPEC §3); the run just stops tracking them.
      this.emit({ t: 'run_stopped' });
      try {
        await this.finish();
      } finally {
        // The daemon evicts ended hosts on its next tick, possibly before any pass runs: subscribers get
        // the final state now (no node of an ended run is shown as waiting on you).
        this.publish();
      }
    }
    // A recovery that this overtook does nothing more, but the step it was at has to end before the run is left alone.
    await this.controls;
  }

  /** Recoveries of this run, one after another: each is checked against what the one before it left. */
  private controls: Promise<unknown> = Promise.resolve();
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.controls.then(work);
    this.controls = run.catch(() => undefined);
    return run;
  }

  /**
   * Every action is validated here, not only in the canvas menu: the CLI and IPC reach this directly. What was chosen for
   * one iteration, pane and hold must not be done to the next one, so all of that is noted at once, and compared again
   * after everything that takes time, before anything is changed.
   */
  async recover(nodeId: string, action: RecoverAction, o: RecoverOptions): Promise<string> {
    const n = this.core.node(nodeId);
    const def = this.core.def(nodeId);
    const nothing = 'nothing was done';
    if (!Number.isSafeInteger(o.expected_iter) || o.expected_iter < 0) throw new Error(`which iteration of ${nodeId} is meant was not said (expected_iter): ${nothing}`);
    if (!Array.isArray(o.expected_holds) || !o.expected_holds.every((h) => typeof h?.id === 'string' && Number.isSafeInteger(h.seq))) throw new Error(`which holds were seen was not said (expected_holds, each with its id and seq): ${nothing}`);
    const slot = def.type === 'agent' && this.isAttach(def) ? this.slotOf(def) : null;
    const now = () => ({ iter: n.iter, gen: n.activeGen, phase: n.phase, block: n.blockId, bound: slot === null ? undefined : this.core.state.bindings.get(slot) });
    const was = now();
    /** The holds that this gets rid of, all of which somebody must have seen. */
    const about = (h: Hold): boolean => {
      if (action === 'reintegrate') return h.reason === 'base_moved';
      // Only holds about the pane (delivery, liveness): a routing hold of a completed node and base_moved are about
      // the graph and the repo, which a new pane does not change.
      if (action === 'rebind') return this.inSlot(h.node, slot) && !ROUTING_HOLDS.has(h.reason) && h.reason !== 'base_moved';
      return h.node === nodeId && (!o.hold || h.id === o.hold);
    };
    const held = () => [...this.core.state.holds.values()].filter(about);
    const meant = held().map((h) => h.id);
    const seen = new Map(o.expected_holds.map((h) => [h.id, h.seq]));
    if (o.hold && seen.has(o.hold)) meant.push(o.hold);
    /** Is it still the run, the iteration and the state of the step that this was chosen for? */
    const same = () => {
      if (!this.isCurrent()) throw new Error(`a different run now has the id ${this.runId}, or it is gone: ${nothing}`);
      if (this.core.state.ended) throw new Error(`the run has ended (${this.core.state.ended.outcome}): ${nothing}`);
      const x = now();
      if (x.iter !== was.iter || x.gen !== was.gen || x.phase !== was.phase) throw new Error(`${nodeId} went on by itself meanwhile: iteration ${was.iter} is no longer ${was.phase === 'active' ? 'running' : 'as it was'}`);
      if (action === 'rebind' && x.bound !== was.bound) throw new Error(`slot "${slot}" was bound to pane ${x.bound} meanwhile: ${nothing}`);
      if ((action === 'resume' || action === 'restart') && x.block !== was.block) throw new Error(`${nodeId} has another pane by now: ${nothing}`);
    };
    /** And does it still wait for just that? */
    const pinned = () => {
      same();
      const there = held();
      const fresh = there.find((h) => seen.get(h.id) !== h.seq);
      if (fresh) throw new Error(`${fresh.node} is held by something that was not there when this was chosen (${fresh.id}: ${fresh.detail}): ${nothing}. Look at it again`);
      const gone = [...new Set([...meant, ...seen.keys()])].find((id) => !this.core.state.holds.has(id) && (meant.includes(id) || (action !== 'rebind' && action !== 'reintegrate' && !o.hold && id.startsWith(`${nodeId}:`))));
      if (gone) throw new Error(`${nodeId} is not held by ${gone} any more: ${nothing}. Look at it again`);
    };
    return this.exclusive(async () => {
      if (this.core.state.ended) throw new Error(`the run has ended (${this.core.state.ended.outcome}): nothing to recover`);
      if (o.expected_iter !== was.iter) throw new Error(`${nodeId} is in iteration ${was.iter} now, not ${o.expected_iter}: ${nothing}`);
      pinned();
      return this.recoverNow(nodeId, action, o, { same, pinned, held, slot });
    });
  }

  /** Whether an attach node of slot `slot` is `nodeId`. */
  private inSlot(nodeId: string, slot: string | null): boolean {
    const d = this.core.def(nodeId);
    return d.type === 'agent' && this.isAttach(d) && this.slotOf(d) === slot;
  }

  /** `same` and `pinned` throw when the step, or also what holds it, is not what it was when this was chosen. `held`: the holds that go with it. */
  private async recoverNow(nodeId: string, action: RecoverAction, opts: RecoverOptions, { same, pinned, held, slot }: { same: () => void; pinned: () => void; held: () => Hold[]; slot: string | null }): Promise<string> {
    const n = this.core.node(nodeId);
    const def = this.core.def(nodeId);
    const clearHolds = (why: string) => {
      for (const h of held()) this.emit({ t: 'hold_cleared', id: h.id, action: why });
    };
    const notSpawning = () => {
      if (def.type === 'agent' && this.spawning.has(nodeId)) throw new Error(`${nodeId} is being spawned right now; try again in a moment`);
    };
    switch (action) {
      case 'clear': {
        // Clearing a delivery-safety hold on a process is the consent to type the task into it, so it
        // takes that hold's id (the hold the human saw): a plain Clear never doubles as that consent,
        // even when such a hold replaced the one shown meanwhile.
        const mine = [...this.core.state.holds.values()].filter((h) => h.node === nodeId);
        const hs = mine.filter((h) => !h.id.includes(OTHER_HOST) && (opts.hold ? h.id === opts.hold : !h.id.includes(UNCONFIRMED)));
        if (!hs.length) {
          const remote = mine.find((h) => h.id.includes(OTHER_HOST) && (!opts.hold || h.id === opts.hold));
          if (remote) throw new Error(`${nodeId} cannot be cleared: ${remote.detail}`);
          const consent = opts.hold ? undefined : mine.find((h) => h.id.includes(UNCONFIRMED));
          if (consent) throw new Error(`${nodeId} is held until its pane is ready (${consent.detail}). To deliver anyway into that process, clear exactly that hold: --hold ${consent.id}`);
          throw new Error(opts.hold ? `${nodeId} has no hold ${opts.hold}` : `${nodeId} has no hold to clear`);
        }
        for (const h of hs) this.emit({ t: 'hold_cleared', id: h.id, action: 'clear' });
        break;
      }
      case 'retry':
      case 'restart':
        this.assertRerunnable(nodeId, action);
        notSpawning();
        if (action === 'restart') {
          await this.closeOld(nodeId, () => {
            pinned();
            notSpawning();
          });
          same(); // what may hold it by now is that its pane is gone
          this.assertRerunnable(nodeId, action);
          notSpawning();
        }
        // From here on nothing is waited for: a log that ends in between is one of an engine that died (see `finishHalfway`).
        clearHolds(action);
        this.killShell(nodeId); // never two copies of a command in one checkout
        this.emit({ t: 'node_reactivate', node: nodeId, reason: action });
        break;
      case 'resume': {
        if (def.type !== 'agent') throw new Error('resume applies to agent nodes');
        if (this.isAttach(def)) throw new Error('resume does not apply to attached panes; restart your agent there and Rebind the slot to it (the task is sent again)');
        if (n.phase !== 'active') throw new Error(`${nodeId} is not running`);
        notSpawning();
        // A Restart fresh activation has its own pane: the reused session's pane is not its agent.
        const alive = (await this.livePane(nodeId)) ?? (this.freshStart(def, n.iter) ? null : await this.livePane(this.sessionRoot(def).id));
        pinned();
        if (alive) throw new Error(`the agent in pane ${alive} is still running: answer it there, or use Restart fresh`);
        notSpawning();
        const session = this.core.state.rexSession;
        if (!session) throw new Error('run has no Rex session');
        const l = this.launchFor(nodeId, n.iter);
        // Resume continues a known session (SPEC §2.5.2: never a silent cold start). Only an activation
        // whose agent never got a pane may launch without one: there is nothing to lose.
        if (l.mode !== 'resume' && this.launchedIters.has(`${nodeId}:${n.iter}`)) {
          const provider = this.agentDef(def).provider;
          throw new Error(`no resumable ${provider} session is known for ${nodeId} (none was reported or found for this activation${provider === 'agy' ? ', or it belongs to another folder' : ''}): use Restart fresh, which rebuilds the task from disk`);
        }
        clearHolds('resume');
        const attempt = (this.spawnAttempts.get(`${nodeId}:${n.iter}`) ?? 0) + 1;
        const key = `${this.keyBase}:spawn:${nodeId}.${n.iter}:resume:e${this.core.state.eventCount}:a${attempt}`;
        this.emit({ t: 'spawn_intent', node: nodeId, iter: n.iter, key, session_id: l.sessionId });
        await this.doSpawn(session, key, [{ id: nodeId, iter: n.iter, ...l }]);
        break;
      }
      case 'complete': {
        if (def.type === 'gate') throw new Error('gates cannot be completed manually; decide them');
        if (n.phase !== 'active') throw new Error(`${nodeId} is not running`);
        const ports = this.core.manualPorts(nodeId);
        if (!ports.length) throw new Error(`${nodeId} (${def.type}) has no port to complete manually`);
        const port = opts.port ?? (ports.length === 1 ? ports[0] : undefined);
        if (!port || !ports.includes(port)) throw new Error(`choose a port: ${ports.join(', ')}`);
        const isTest = def.type === 'shell' && def.role === 'test';
        const landing = def.type === 'shell' && def.role === 'land' && port === 'ok';
        // All that takes time comes first: with the holds gone, any pass could complete the step by itself.
        const base = landing ? await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`).catch(() => null) : null;
        const snap = def.type === 'agent' && port !== 'error' ? await this.snapshotNode(def, n.iter, pinned) : null; // its work must reach the integration
        const sha = isTest ? await revParse(this.paths.repo, this.paths.integrationBranch) : null;
        // No await below: what was checked is still so when it is logged.
        pinned();
        if (landing) {
          // Verified on role: land (ARCH §5.4): the base branch must already be at the approved SHA.
          const approved = this.core.state.approvedSha;
          if (!approved || base !== approved) throw new Error(`${this.meta().base_branch} is at ${base?.slice(0, 10) ?? '?'}, not the approved ${approved?.slice(0, 10) ?? '(none)'}: land it first (git merge --ff-only ${approved ?? '<sha>'}), then Complete`);
          const refs = readJson<Record<string, unknown>>(this.paths.refsFile) ?? {};
          writeJsonAtomic(this.paths.refsFile, { ...refs, landed_sha: approved, landed_at: nowIso(), base_branch: this.meta().base_branch, manual: true });
          this.emit({ t: 'base_rebased', sha: base, reason: 'landed' });
        }
        clearHolds('complete');
        this.emit({ t: 'override', kind: 'manual_complete', node: nodeId, sha, note: `completed manually via port ${port}` });
        this.killShell(nodeId);
        this.emit({
          t: 'node_completed',
          node: nodeId,
          iter: n.iter,
          generation: n.activeGen ?? this.core.state.generation,
          // A command may have a verdict of that name.
          status: def.type === 'agent' && port === 'error' ? 'error' : 'ok',
          verdicts: def.type === 'agent' && port === 'error' ? [] : [port],
          data: {},
          summary: 'completed manually',
          manual: true,
          snapshot: snap,
          test_sha: null, // a manual completion is an override (recorded above), never "tests passed"
        });
        break;
      }
      case 'reintegrate': {
        // "Base branch moved since run start" → Re-integrate on the new base (ARCH §5.3).
        const moved = held().map((h) => ({ ...h }));
        if (!moved.length) throw new Error('the base branch has not moved');
        const sha = await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`);
        if (!sha) throw new Error(`cannot resolve ${this.meta().base_branch}`);
        // The integration branch takes in the new base, keeping every round already integrated on it
        // (a conflict throws and leaves the run held on base_moved, nothing changed).
        pinned();
        await this.mergeBaseIntoIntegration(sha, pinned);
        // It is merged: that counts, whatever the steps did meanwhile, unless the run itself is over.
        if (!this.isCurrent() || this.core.state.ended) throw new Error(`the run ended while ${this.meta().base_branch} was merged into its integration branch: nothing else was done`);
        this.emit({ t: 'base_rebased', sha, reason: 'reintegrate' });
        // One that came up meanwhile is about a base that moved once more.
        for (const h of moved) if (this.core.state.holds.get(h.id)?.seq === h.seq) this.emit({ t: 'hold_cleared', id: h.id, action: 'reintegrate' });
        this.redoIntegration();
        break;
      }
      case 'rebind': {
        if (def.type !== 'agent' || !this.isAttach(def)) throw new Error('rebind applies to attach nodes');
        if (!opts.block_id) throw new Error('rebind needs a block id');
        if (slot === null) throw new Error('rebind applies to attach nodes');
        // Each slot needs its own pane: two slots typing into one agent would interleave their tasks.
        const assertFree = () => {
          for (const [other, b] of this.core.state.bindings) {
            if (other !== slot && b === opts.block_id) throw new Error(`pane ${opts.block_id} is already bound to slot "${other}"; pick another pane`);
          }
        };
        assertFree();
        const source = sourcePaneRefusal(this.paths, this.meta(), opts.block_id);
        if (source) throw new Error(source);
        if (!(await this.rex.blockExists(opts.block_id).catch(() => false))) throw new Error(`pane ${opts.block_id} does not exist`);
        const host = await checkHost(this.rex, opts.block_id);
        if (host.kind !== 'same') throw new Error(`pane ${opts.block_id} ${host.why}${host.kind === 'other' ? '; pick a pane on this host' : '; try again'}`);
        const fg = (await this.rex.process(opts.block_id)).foreground;
        if (!fg || isShellName(fg.name)) throw new Error(`pane ${opts.block_id} has no agent running (foreground: ${fg?.name ?? 'none'})`);
        // Again with no await before the event: a concurrent rebind of another slot may have taken it meanwhile.
        assertFree();
        pinned();
        this.emit({ t: 'slot_bound', slot, block_id: opts.block_id });
        clearHolds('rebind');
        // Every node of this slot follows the new pane; undelivered work is re-sent there.
        for (const d of this.wf.nodes) {
          if (!this.inSlot(d.id, slot)) continue;
          const x = this.core.node(d.id);
          if (x.phase !== 'active') continue;
          if (x.send !== 'done') {
            fs.rmSync(path.join(this.paths.iterDir(d.id, x.iter), '.delivery'), { force: true });
            if (x.send === 'intent') this.emit({ t: 'send_failed', node: d.id, iter: x.iter, error: 'rebound before delivery was confirmed' });
          } else if (!fs.existsSync(path.join(this.paths.iterDir(d.id, x.iter), ITER_FILES.result))) {
            // Delivered to the previous pane and unfinished: the agent that had it is gone (or the human
            // moved the slot away from it). Re-run it in the new pane as a fresh activation: a new ticket,
            // so a late `done` from the old pane is refused (SUPERSEDED), and a cold prompt with the full task.
            this.emit({ t: 'node_reactivate', node: d.id, reason: 'restart' });
          }
        }
        break;
      }
    }
    void this.kick();
    return `${action} ${nodeId}`;
  }

  /**
   * Cancel anything running on the old integration (test / land), then re-run the earliest integration step
   * that already ran (the integration branch now contains the new base). `begun`: some of it is cancelled.
   */
  private redoIntegration(begun = false): void {
    const order = this.core.graph.forwardTopo().order;
    const integ = order.filter((id) => {
      const d = this.core.def(id);
      return d.type === 'shell' && d.cwd === 'integration';
    });
    const first = integ.find((id) => this.core.node(id).completed || this.core.node(id).phase === 'active');
    if (!first) return;
    // Only what runs on the old integration (forward of it, on_exhausted routes included) is redone;
    // parallel branches go on. With nothing of it in progress (e.g. a loop body's integrate from an
    // earlier round), the next integration builds on the updated branch anyway: re-running it would
    // fire its back-edge and supersede the current round.
    const downstream = new Set([...this.core.graph.forwardReach(first)].filter((id) => id !== first));
    if (!begun && this.core.node(first).phase !== 'active' && ![...downstream].some((id) => this.core.node(id).phase === 'active')) return;
    for (const id of order) {
      if (!downstream.has(id)) continue;
      const x = this.core.node(id);
      if (x.phase !== 'active') continue;
      this.killShell(id);
      this.emit({ t: 'node_cancelled', node: id, iter: x.iter, reason: 'reintegrate' });
    }
    this.killShell(first);
    this.emit({ t: 'node_reactivate', node: first, reason: 'retry' });
  }

  /** Restart fresh replaces the agent: close the pane it has now, so two agents never share the checkout. `still` throws when that is not wanted any more. */
  private async closeOld(nodeId: string, still: () => void): Promise<void> {
    const def = this.core.def(nodeId);
    if (def.type !== 'agent' || this.isAttach(def) || this.core.node(nodeId).phase !== 'active') return;
    const old = await this.livePane(nodeId);
    still();
    if (old) await this.rex.closeBlock(old).catch(() => undefined);
  }

  /**
   * An engine died in the middle of a Retry, Restart or Re-integrate: the hold is gone and nothing runs, so
   * nobody would see that anything is wrong. Do the rest of what was asked for.
   */
  private async finishHalfway(): Promise<void> {
    if (this.core.state.halfway) await this.exclusive(() => this.finishHalf());
  }

  private async finishHalf(): Promise<void> {
    const h = this.core.state.halfway;
    if (!h) return;
    const still = () => {
      if (this.core.state.halfway !== h || this.core.state.ended || !this.isCurrent()) throw new Error(`the ${h.action} of ${h.node} is not wanted any more`);
    };
    if (h.action === 'restart') await this.closeOld(h.node, still);
    still();
    this.say(`finishing the ${h.action} of ${h.node} that was cut short`);
    if (h.action === 'reintegrate') return this.redoIntegration(true);
    this.killShell(h.node);
    this.emit({ t: 'node_reactivate', node: h.node, reason: h.action });
  }

  /**
   * Retry / Restart re-run a node's current iteration (or a completed one whose every output routing
   * stopped, so nothing of it went downstream, while its round is still current) with that iteration's
   * own input. Anything else would start work the graph has not reached (a
   * step before its inputs exist, a command behind an undecided gate) or repeat finished work.
   */
  private assertRerunnable(nodeId: string, action: 'retry' | 'restart'): void {
    const def = this.core.def(nodeId);
    const n = this.core.node(nodeId);
    if (def.type === 'gate') throw new Error(`gates are decided, not ${action === 'retry' ? 'retried' : 'restarted'}: decide ${nodeId} instead`);
    // Waiting has nothing to be done again, unless it is over and led nowhere: then it can begin once more.
    if (def.type === 'wait' && action === 'retry' && n.phase === 'active') throw new Error(`${nodeId} is waiting for signal "${def.signal}": there is nothing to retry. Send the signal (rex-wf signal), or complete it by hand`);
    if (def.type !== 'agent' && def.type !== 'shell' && !(def.type === 'wait' && action === 'retry')) throw new Error(`${action} does not apply to ${def.type} nodes (${nodeId})`);
    if (action === 'restart' && def.type !== 'agent') throw new Error(`restart applies to agent nodes; use retry to run the command of ${nodeId} again`);
    if (!n.iter || !n.history.length || !n.arrivals.length) throw new Error(`${nodeId} has never run: nothing to ${action} (it starts when its inputs arrive)`);
    if (n.phase === 'active') return;
    if (n.phase === 'done') {
      // Only a completion that routing stopped entirely (an exhausted loop, an unconnected port) may run
      // again: once any of its outputs went downstream, re-running it would send a second token there.
      // That is a fact of the completion, not of its hold: a human may Clear (or Rebind away) the hold
      // first. But once a back-edge superseded its round, its inputs are stale (the step before it, say
      // a gate, is pending again or already decided anew): it runs again only when the graph reaches it.
      if (n.completed?.delivered === false && n.completed.invalidated) {
        throw new Error(`${nodeId} stopped in a round that a loop has since restarted: nothing to ${action} (it runs again when its inputs arrive in the new round)`);
      }
      if (n.completed?.delivered === false) return;
      const holds = [...this.core.state.holds.values()].filter((h) => h.node === nodeId && h.iter === n.iter);
      const what = n.completed?.status === 'error' ? 'error' : (n.completed?.verdicts.join(', ') ?? 'done');
      const moved = holds.some((h) => h.reason === 'base_moved') ? ' (the base branch moved: Re-integrate on the new base, or Stop)' : '';
      const sent = n.completed?.delivered ? ' and its output went downstream' : '';
      throw new Error(`${nodeId} already completed (${what})${sent}: nothing to ${action}${moved}`);
    }
    throw new Error(`${nodeId} is not running (${n.phase === 'cancelled' ? 'cancelled' : 'superseded by a newer round'}): nothing to ${action}`);
  }

  /** Commit uncommitted edits of a checkout onto its branch (copy_untracked excluded); returns HEAD. */
  private async commitDirty(dir: string, nodeId: string, iter: number): Promise<string> {
    const head = await headSha(dir);
    const exclude = copiedPaths(this.wf);
    // Tracked edits only: untracked files (test reports, caches) must not ride into the branch that lands.
    const untracked = (await gitOut(dir, ['ls-files', '-z', '--others', '--exclude-standard']).catch(() => '')).split('\0').filter((f) => f && !exclude.includes(f));
    if (untracked.length) this.warn([`${nodeId}: untracked files in the integration checkout are not part of the tested commit: ${untracked.slice(0, 5).join(', ')}${untracked.length > 5 ? ', …' : ''}`]);
    if ((await workingTree(dir, exclude, true)) === (await gitOut(dir, ['rev-parse', 'HEAD^{tree}']))) return head;
    const sha = await snapshot(dir, `${this.paths.snapRef(nodeId, iter)}-pre`, `rex-wf ${this.runId}: uncommitted changes before ${nodeId} (iter ${iter})`, exclude, true);
    await git(dir, ['reset', '-q', sha]);
    return sha;
  }

  /**
   * Re-integrate (ARCH §5.3): merge the new base commit into the integration branch, in its checkout,
   * so the integration contains it while every snapshot/round integrated so far is preserved (`lead`
   * accumulates rounds on that branch and never rebuilds it). Throws, leaving everything as it was, when
   * the checkout has uncommitted work or the merge conflicts. `still` throws when it is not wanted any more: it is
   * asked before each change.
   */
  private async mergeBaseIntoIntegration(baseSha: string, still: () => void): Promise<void> {
    const integ = await revParse(this.paths.repo, this.paths.integrationBranch).catch(() => null);
    // Nothing integrated yet: the branch will be created on the new base.
    const contained = !integ || (await git(this.paths.repo, ['merge-base', '--is-ancestor', baseSha, integ], { allowFail: true })).code === 0;
    still();
    if (contained) return;
    const base = this.meta().base_branch;
    // Never race a command that is itself rewriting the integration branch (a test only reads it).
    for (const d of this.wf.nodes) {
      if (d.type !== 'shell' || d.cwd !== 'integration' || d.role === 'test') continue;
      const x = this.core.node(d.id);
      const pid = x.phase === 'active' && x.shell === 'started' ? (this.shells.get(`${d.id}:${x.iter}`) ?? x.shellPid) : null;
      if (pid && pidAliveSafe(pid)) throw new Error(`${d.id} is updating the integration branch right now: wait for it to finish, then Re-integrate`);
    }
    still();
    this.warn((await prepareIntegration(this.wf, this.paths, this.baseSha())).warnings);
    const dir = this.paths.integrationDir;
    if ((await headSha(dir)) !== integ) throw new Error(`the integration checkout ${dir} is not on ${this.paths.integrationBranch}: check it out there, then Re-integrate`);
    const exclude = copiedPaths(this.wf);
    if ((await workingTree(dir, exclude, true)) !== (await gitOut(dir, ['rev-parse', 'HEAD^{tree}']))) {
      throw new Error(`the integration checkout ${dir} has uncommitted changes: commit or discard them, then Re-integrate`);
    }
    still();
    const r = await git(dir, ['merge', '--no-ff', '--no-edit', '-m', `rex-wf ${this.runId}: merge ${base} (${baseSha.slice(0, 10)}) into the integration`, baseSha], { allowFail: true, env: ENGINE_GIT_IDENTITY });
    if (r.code === 0) return;
    // Undo only our own merge (a failure before it started, e.g. a locked index, left nothing to undo).
    if ((await revParse(dir, 'MERGE_HEAD').catch(() => null)) === baseSha) await git(dir, ['merge', '--abort'], { allowFail: true });
    throw new Error(
      `merging the new ${base} (${baseSha.slice(0, 10)}) into ${this.paths.integrationBranch} conflicts; nothing was changed and the run stays held. Merge it yourself in ${dir} (git merge ${baseSha}), commit, then Re-integrate again, or Stop.\n${(r.stderr || r.stdout).trim()}`,
    );
  }

  /**
   * Kill the running command of a shell node's current iteration, if any. One of an earlier daemon first has
   * to be told from a program that has its number now; whoever needs its folder next waits for that
   * (`endEarlier`).
   */
  private killShell(nodeId: string): void {
    const n = this.core.node(nodeId);
    if (n.phase !== 'active' || (n.shell !== 'started' && n.shell !== 'intent')) return;
    const key = `${nodeId}:${n.iter}`;
    const pid = this.shells.get(key);
    if (this.ownShells.has(key)) {
      if (pid && !this.over.has(key)) killGroup(pid);
    } else void this.commandOf(nodeId, n.iter).then((c) => c.is === 'running' && killGroup(c.pid));
  }

  // ---------------------------------------------------------------------------
  // Rex session & end of run
  // ---------------------------------------------------------------------------

  private sessionInit: Promise<void> | null = null;

  /** Single-flight: a pass and a daemon `start_run` waiting on ready() share one createSession call. */
  private ensureSession(): Promise<void> {
    if (this.core.state.rexSession) return Promise.resolve();
    this.sessionInit ??= this.createRexSession().finally(() => {
      this.sessionInit = null;
    });
    return this.sessionInit;
  }

  /** Daemon start_run: resolves once the Rex session exists (or the run ended); rejects with Rex's error. */
  async ready(): Promise<void> {
    if (!this.core.state.ended) await this.ensureSession();
    void this.kick();
  }

  private async createRexSession(): Promise<void> {
    const p = await this.presentation.open(this.presented(), { title: `${this.wf.name} ${this.runId}`, key: `${this.keyBase}:session` });
    this.canvasOpenedAt = Date.now();
    this.emit({ t: 'rex_session', session_id: p.session, canvas_block: p.canvas });
    this.updateEntry((e) => (e.rex_session = p.session));
  }

  private presented(): PresentedRun {
    const { rexSession, canvasBlock } = this.core.state;
    const runPath = this.panePath(); // what the canvas's own children resolve (see paneEnv)
    return { run_id: this.runId, repo: this.paths.repo, session: rexSession, canvas: canvasBlock, bin: this.meta().bin, ...(runPath ? { path: runPath } : {}) };
  }

  private lastCanvasCheck = 0;
  private canvasBusy = false;
  private canvasOpenedAt = -Infinity;

  /** The engine is opening a canvas, or has just done so: it may not have connected yet. */
  canvasComing(): boolean {
    return this.canvasBusy || Date.now() - this.canvasOpenedAt < 5000;
  }

  /**
   * Bring the canvas back when a gate or finished report needs it (ARCH §8), however it went. While the run works, is held
   * or is paused, only when it is a block that lost its plugin: that is an empty pane, which nobody asked for. A canvas
   * that the user quit or closed stays away until then.
   */
  private async ensureCanvas(): Promise<void> {
    const s = this.core.state;
    if (!s.rexSession || s.ended || this.canvasBusy || Date.now() - this.lastCanvasCheck < 3000) return;
    const reportDone = this.wf.nodes.some((n) => n.type === 'report' && this.core.node(n.id).phase === 'done');
    this.lastCanvasCheck = Date.now();
    const run = this.presented();
    if (!this.core.pendingGates().length && !reportDone && !(await this.presentation.lost(run).catch(() => false))) return;
    if (this.canvasBusy) return;
    this.canvasBusy = true;
    try {
      // The recorded canvas is gone, but the user has another one. It is not recorded in its place: it may
      // run in a shell of the user's, which the engine must never type into.
      if (this.opts.hasCanvas?.() && !(await this.presentation.find(run))) return;
      const active = () => !this.disposed && this.isCurrent() && !this.core.state.ended && this.core.state.canvasBlock === run.canvas;
      const wanted = (made?: string) => active() && !this.opts.hasCanvas?.(made);
      if (!active()) return;
      const p = await this.presentation.restore(run, { key: `${this.keyBase}:canvas:${run.canvas ?? 'none'}:${this.takenBack}`, active, wanted });
      if (!p) return;
      // Rex would answer the same key with the window that is closed again.
      if (!p.canvas) this.takenBack++;
      if (!p.canvas || !wanted(p.canvas)) return;
      this.canvasOpenedAt = Date.now();
      this.emit({ t: 'rex_session', session_id: p.session, canvas_block: p.canvas });
    } catch (e) {
      this.say(`reopening canvas failed: ${(e as Error).message}`);
    } finally {
      this.canvasBusy = false;
    }
  }

  /** Canvases that were opened in vain. A failure is none of them: Rex may have opened the window all the same. */
  private takenBack = 0;

  private async finish(): Promise<void> {
    const s = this.core.state;
    if (!s.ended) {
      const outcome = s.endReached?.outcome ?? 'stopped';
      this.emit({ t: 'run_ended', outcome, end_node: s.endReached?.node ?? null });
    }
    this.closeBooks();
    this.say(`ended: ${s.ended?.outcome}`);
  }

  /** What is told of a run that is over, apart from its log. All of it comes from there, so it can be done again. */
  private closeBooks(): void {
    writeFileAtomic(this.paths.summaryFile, this.summary());
    this.updateEntry((e) => (e.status = 'ended'));
  }

  /** An engine died between the end of the run and its summary, or before runs.json said so: then the run would stay active for good. */
  private settleEnd(): void {
    if (!this.core.state.ended || !this.isCurrent()) return;
    const e = readRunsIndex()[this.runId];
    if (exists(this.paths.summaryFile) && !(e && this.owns(e) && e.status !== 'ended')) return;
    try {
      this.closeBooks();
      this.say('the run had ended without its summary, or without being marked as ended: done now');
    } catch (err) {
      this.say(`closing the run: ${(err as Error).message}`);
    }
  }

  private owns(e: RunIndexEntry): boolean {
    return sameDir(entryPaths(e).runDir, this.paths.runDir);
  }

  /** Change this run's entry in runs.json: never that of another run which has the id by now. */
  private updateEntry(change: (e: RunIndexEntry) => void): void {
    if (!this.isCurrent()) return;
    updateRunsIndex((runs) => {
      const e = runs[this.runId];
      if (e && this.owns(e)) change(e);
    });
  }

  summary(): string {
    const s = this.core.state;
    const meta = s.meta!;
    const discussion = discussionText(this.core);
    const fmt = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);
    const tok = (n: number) => (n < 0 ? 'n/a' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const lines = [
      `# rex-wf run ${this.runId}`,
      '',
      `- workflow: ${meta.workflow_name}`,
      `- outcome: ${s.ended?.outcome ?? 'running'}${s.ended?.node ? ` (${s.ended.node})` : ''}`,
      meta.workspace_kind === 'non-git' ? `- directory: ${meta.repo} (not in a Git repository)` : `- base: ${meta.base_branch} @ ${meta.base_sha.slice(0, 10)}`,
      `- started: ${s.startedAt}`,
      `- ended: ${s.ended?.at ?? '-'}`,
      ...(s.startedAt && s.ended ? [`- duration: ${fmt(Date.parse(s.ended.at) - Date.parse(s.startedAt))}`] : []),
      ...(s.approvedSha ? [`- approved SHA: ${s.approvedSha}`, `- tests at approved SHA: ${approvedTestStatus(this.core)}`] : []),
      ...(discussion ? [`- discussion: ${discussion}`] : []),
      `- input: ${meta.input.split('\n')[0]?.slice(0, 200)}`,
      '',
      '| node | type | iter | status | time | input | cache read | cache write | output |',
      '|---|---|---|---|---|---|---|---|---|',
    ];
    const total: Usage = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
    let cwUnknown = false;
    for (const n of s.nodes.values()) {
      if (n.type === 'start' || n.type === 'end') continue;
      for (const h of n.history) {
        const ms = h.completedAt ? Date.parse(h.completedAt) - Date.parse(h.activatedAt) : 0;
        const u = h.usage;
        if (u) {
          total.input += u.input;
          total.cache_read += u.cache_read;
          total.output += u.output;
          if (u.cache_write < 0) cwUnknown = true;
          else total.cache_write += u.cache_write;
        }
        const status = h.status === 'ok' ? (h.verdicts?.join(', ') || 'ok') : h.status;
        lines.push(`| ${n.id} | ${n.type} | ${h.iter} | ${status} | ${h.completedAt ? fmt(ms) : '-'} | ${u ? tok(u.input) : '-'} | ${u ? tok(u.cache_read) : '-'} | ${u ? tok(u.cache_write) : '-'} | ${u ? tok(u.output) : '-'} |`);
      }
    }
    lines.push(`| **total** | | | | | ${tok(total.input)} | ${tok(total.cache_read)} | ${cwUnknown ? `${tok(total.cache_write)}+n/a` : tok(total.cache_write)} | ${tok(total.output)} |`, '');
    if (s.overrides.length) {
      lines.push('## Overrides', '');
      for (const o of s.overrides) lines.push(`- ${o.at} ${o.kind} ${o.node}${o.sha ? ` @ ${o.sha}` : ''}${o.note ? `: ${o.note}` : ''}`);
      lines.push('');
    }
    if (s.gateDecisions.length) {
      lines.push('## Gate decisions', '');
      for (const g of s.gateDecisions) lines.push(`- ${g.at} ${g.node} (iter ${g.iter}): ${g.choice}${g.note ? ` — ${g.note}` : ''}`);
      lines.push('');
    }
    if (s.holds.size) {
      lines.push('## Open holds', '');
      for (const h of s.holds.values()) lines.push(`- ${h.node}: ${h.reason} — ${h.detail}`);
      lines.push('');
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Snapshot for clients
  // ---------------------------------------------------------------------------

  snapshot(): RunSnapshot {
    const s = this.core.state;
    const waiting = this.liveWaiting();
    const d = this.core.derived(waiting);
    const { queued } = this.core.schedule();
    const nodes: NodeView[] = this.wf.nodes.map((def) => {
      const n = this.core.node(def.id);
      const l = this.live.get(def.id);
      // An ended run waits on nobody: its open gates and holds are no longer actionable (or notified),
      // and what was still running is no longer tracked (agents are never killed: SPEC §3).
      const holds = s.ended ? [] : [...s.holds.values()].filter((h) => h.node === def.id).map((h) => ({ id: h.id, seq: h.seq, reason: h.reason, detail: h.detail, at: h.at }));
      let status: string = n.phase;
      let detail: string | null = null;
      if (n.phase === 'active' && s.ended) status = 'cancelled';
      else if (n.phase === 'active') {
        if (holds.length) status = 'needs you';
        else if (def.type === 'gate') {
          status = 'waiting on you';
          const discussion = discussionText(this.core);
          const diff = this.reviewOf(def.id, n.iter)?.diff;
          const failed = diff?.status === 'failed' ? `the integration diff could not be generated (${diff.error})` : null;
          detail = [failed, discussion && `discussion: ${discussion}`].filter(Boolean).join('; ') || null;
        }
        else if (def.type === 'agent') {
          status = l?.status === 'blocked' ? 'needs you' : l?.status === 'quiet' ? 'quiet' : l?.status === 'done' || l?.status === 'idle' ? 'idle' : 'working';
          detail = l?.detail ?? null;
        } else if (def.type === 'shell' && n.shell === 'none' && l) {
          // Its worktree is in use: the wait ends by itself, unless the agent there waits for you.
          status = l.status === 'blocked' ? 'needs you' : 'queued';
          detail = l.detail;
        } else if (def.type === 'wait') {
          status = 'waiting';
          detail = `for signal ${def.signal}`;
        } else status = 'working';
      } else if (queued.includes(def.id)) status = 'queued';
      else if (n.phase === 'done') status = n.completed?.status === 'error' ? 'error' : (n.completed?.verdicts.join(', ') ?? 'done');
      else if (n.phase === 'idle') status = n.history.length ? 'idle' : 'not reached';
      let summary = n.phase === 'done' ? (n.completed?.summary ?? null) : null;
      // Only as long as it holds the run: a connected error, or one that was cleared, needs nobody.
      if (def.type === 'agent' && n.phase === 'done' && n.completed && heldByError(def.id, n.iter, holds)) {
        if (n.completed.status === 'error' && !n.completed.manual) detail = reportOf(n.completed);
        // A summary is shown as it is written, so one that begins like a report must not be taken for one.
        if (summary?.trimStart().startsWith(AGENT_REPORTED)) summary = `summary: ${summary.trimStart()}`;
      }
      const record = n.history.at(-1);
      const lastUsage = record?.usage ?? null;
      return {
        id: def.id,
        type: def.type,
        status,
        iter: n.iter,
        arrivals: n.arrivals.map(deliveryOf),
        started_at: record?.activatedAt ?? null,
        finished_at: record ? (record.completedAt ?? s.ended?.at ?? null) : null,
        label: def.label ?? def.id,
        provider: def.type === 'agent' ? (resolveAgent(def.agent, this.agents)?.provider ?? null) : null,
        // An attached agent that still waits for its task (busy, or asking for permission) is already in its slot's pane.
        block_id: (n.phase === 'active' && def.type === 'agent' && this.isAttach(def) ? this.core.state.bindings.get(this.slotOf(def)) : null) ?? n.blockId,
        session_id: n.sessionId,
        detail: detail ?? summary,
        holds,
        manual_ports: n.phase === 'active' && !s.ended ? this.core.manualPorts(def.id) : [],
        rerunnable: !s.ended && n.phase === 'done' && (def.type === 'agent' || def.type === 'shell' || def.type === 'wait') && n.completed?.delivered === false && !n.completed.invalidated,
        slot: def.type === 'agent' && this.isAttach(def) ? this.slotOf(def) : null,
        ...(def.type === 'gate'
          ? { choices: gateChoices(def).map((c) => ({ id: c.id, label: c.label, key: c.key, note: c.note, landing: this.core.graph.landingChoices(def).includes(c.id) })) }
          : {}),
        usage: lastUsage,
        ui: (def.ui as { x?: number; y?: number } | undefined) ?? null,
        ...(def.type === 'wait' && n.phase === 'active' && !s.ended ? { wait: { signal: def.signal, deadline: isoTime(this.deadlineOf(def)), command: signalCommand(this.runId, s.startedAt, def, n.iter), data: signalFields(def) } } : {}),
        ...(def.type === 'end' ? { outcome: def.outcome } : {}),
        ...(def.type === 'gate' && n.iter ? diffOf(this.reviewOf(def.id, n.iter)) : {}),
        ...this.artifactsOf(def.id),
      };
    });
    return {
      run_id: this.runId,
      repo: this.paths.repo,
      workflow: this.wf.name,
      state: d.state,
      detail: d.state === 'ended' ? d.outcome : d.state === 'paused' ? d.reason : d.waitingOnYou ? `${d.waitingOnYou} waiting on you` : '',
      rex_session: s.rexSession,
      canvas_block: s.canvasBlock,
      started_at: s.startedAt,
      workflow_changed: this.workflowChanged,
      nodes,
      edges: this.core.graph.edges.map((e) => ({
        id: e.id,
        from: e.from,
        port: e.port,
        to: e.to,
        loop: e.loop,
        max: e.maxTraversals ?? null,
        traversals: s.traversals.get(e.id) ?? 0,
        on_exhausted: e.onExhausted ?? null,
        priority: portPriority(this.core.graph.nodes.get(e.from), e.port),
        ...(e.raw.label ? { label: e.raw.label } : {}),
      })),
      holds: [...s.holds.values()].map((h) => ({ id: h.id, seq: h.seq, node: h.node, reason: h.reason, detail: h.detail, at: h.at })),
      transitions: [...s.transitions],
      warnings: [...this.warnings],
      paused: s.paused,
      ...(this.hooks ? { hooks: this.hooks.summary() } : {}),
      ...(s.bindings.size ? { bindings: Object.fromEntries(s.bindings) } : {}),
      overrides: s.overrides.map((o) => `${o.kind} ${o.node}${o.note ? `: ${o.note}` : ''}`),
      generation: s.generation,
    };
  }

  private realRunDir: string | null = null;

  /** Viewer paths for a node's latest (or current) iteration. */
  private artifactsOf(id: string): Pick<NodeView, 'artifact' | 'artifacts' | 'refused_artifacts'> {
    const n = this.core.node(id);
    const def = this.core.def(id);
    if (!n.iter) return { artifact: null, artifacts: [] };
    const dir = this.paths.iterDir(id, n.iter);
    const main =
      def.type === 'shell' ? ITER_FILES.shellLog : def.type === 'report' ? ITER_FILES.report : def.type === 'gate' ? (n.phase === 'active' ? 'gate.md' : ITER_FILES.feedback) : def.type === 'agent' ? ITER_FILES.output : null;
    const root = this.root();
    const artifact = main ? path.join(dir, main) : null;
    const shown = def.type === 'gate' ? this.gateShowFiles(def).flatMap((x) => x.file ?? []) : [];
    const extra = [
      ...(isJsonShell(def) ? [ITER_FILES.shellResult] : []), ITER_FILES.diff, ITER_FILES.prompt, 'gate.md',
    ].map((f) => path.join(dir, f)).concat(shown);
    const review = def.type === 'gate' ? this.reviewOf(id, n.iter) : null;
    /** The diff on the disk may be of an earlier commit, or of another gate. Not known of a gate from before protocol 5. */
    const withheld = review && review.base_sha !== null && review.diff?.status !== 'ok' ? this.paths.integrationDiff : null;
    const check = (file: string): FileCheck => (file === withheld ? { status: 'denied', why: WITHHELD } : checkFile(file, root));
    // Whatever a step left there: only a file of the run is named as one to open. What is refused keeps its place,
    // and so does what a gate is to show that is not there, once it was prepared: it is still about that.
    const all = [...new Set(artifact ? [artifact, ...extra] : extra)].map((file) => ({ file, is: check(file) })).filter((x) => x.is.status !== 'gone' || (review && shown.includes(x.file)));
    const ok = new Set(all.filter((x) => x.is.status === 'ok').map((x) => x.file));
    const refused = all.flatMap(({ file, is }, at) => (is.status === 'ok' ? [] : [{ file, why: is.status === 'gone' ? GONE : is.why, at }]));
    return {
      artifact: artifact && ok.has(artifact) ? artifact : null,
      artifacts: [...new Set(extra)].filter((f) => ok.has(f)),
      ...(refused.length ? { refused_artifacts: refused } : {}),
    };
  }

  private publish(): void {
    try {
      this.opts.onUpdate?.(this.snapshot());
    } catch {
      /* subscriber errors never break the engine */
    }
  }

  /** Blocks this run owns (for event filtering). */
  blockIds(): Set<string> {
    const out = new Set<string>();
    for (const n of this.core.state.nodes.values()) if (n.blockId) out.add(n.blockId);
    return out;
  }

  /** Arrivals flattened (for tests). */
  arrivalsOf(nodeId: string): Arrival[] {
    return flattenArrivals(this.core.node(nodeId).arrivals);
  }
}

/**
 * The OSC 7501 record a process reported about itself (ARCH §3.4): its main (id-less) record, except
 * that any of its records being `blocked` wins, because codex reports its startup gates (trust, hooks,
 * update) as `blocked` records WITH an id (M0 §2.3). `owns` picks the records that count as its own
 * (records of another, exited process are stale). Null when it reported nothing.
 */
function ownRecord(records: ProgramRecord[], owns: (r: ProgramRecord) => boolean): ProgramRecord | null {
  const mine = records.filter(owns);
  return mine.find((r) => r.state === 'blocked') ?? mine.find((r) => !r.id) ?? null;
}

function fileIdentity(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`; // birth time too: a recreated file may get the old inode number
  } catch {
    return null;
  }
}

function baseName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

/** Make `sub` in `base`, one folder after the other: nothing is made behind a link that leads out. */
function makeSubfolder(base: string, sub: string): void {
  let at = '';
  for (const name of sub.split('/').filter((x) => x && x !== '.')) {
    at = path.join(at, name);
    try {
      fs.mkdirSync(path.join(base, at));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    subfolder(base, at); // throws when it is no folder inside
  }
}

/** `sub` of `base`: an existing folder that is really inside it, wherever symbolic links lead. The path has none left, so one that is changed later leads nowhere else. */
function subfolder(base: string, sub: string): string {
  const dir = path.join(base, sub);
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    throw new Error(`subdir "${sub}" does not exist in ${base}`);
  }
  const root = fs.realpathSync(base);
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`subdir "${sub}" leads out of ${base} (to ${real}, through a symbolic link): nothing was run`);
  if (!fs.statSync(real).isDirectory()) throw new Error(`subdir "${sub}" of ${base} is not a folder`);
  return real;
}

/** How much of what an agent reported is shown, with the words before it. */
const MAX_REPORT = 200;
/** How much of it is looked through for secrets. The time for that grows with the third power of a word, and the daemon does nothing else meanwhile. */
const MAX_REPORT_SCAN = 2048;

/** Why an agent gave up, as one line that is safe to show. Null: it did not say. */
function reported(error: string | null): string | null {
  // All of it first becomes one line: `plainLine` takes what a `\r` leads to for the whole line, and a `\n` for nothing.
  // Other space stays until then, as a `\b` takes one of it along.
  const line = plainLine((error ?? '').replace(/\r\n|[\n\v\f\r\u2028\u2029]/g, ' ')).replace(/\s+/g, ' ').trim();
  if (!line) return null;
  // Not the start of it: a secret that is cut may no longer look like one.
  if (line.length > MAX_REPORT_SCAN) return `${AGENT_REPORTED}error too long to show here; inspect the step's output or result`;
  const text = redactSecrets(line).toWellFormed();
  const room = MAX_REPORT - AGENT_REPORTED.length;
  if (text.length <= room) return `${AGENT_REPORTED}${text}`;
  let start = '';
  for (const c of graphemes(text)) {
    if (start.length + c.length > room - 1) break;
    start += c;
  }
  return `${AGENT_REPORTED}${start.trimEnd()}…`;
}

/** What `reported` made of the error of each completion: a long one takes a while, and a snapshot is taken every few seconds. */
const reports = new WeakMap<Completion, string | null>();
function reportOf(c: Completion): string | null {
  let r = reports.get(c);
  if (r === undefined) reports.set(c, (r = reported(c.error)));
  return r;
}

const diffOf = (r: GateReview | null): { diff_status?: DiffStatus } => (r?.diff ? { diff_status: r.diff } : {});

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function pidAliveSafe(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `wf` without the defaults that a daemon older than `shell_result_json` or `notify_hooks` would refuse as unknown fields. */
function frozenForm({ notifications, ...wf }: Workflow): unknown {
  const plain = ({ result_mode, ...n }: ShellNode) => (result_mode === 'json' ? { ...n, result_mode } : n);
  return { ...wf, nodes: wf.nodes.map((n) => (n.type === 'shell' ? plain(n) : n)), ...(notifications.length ? { notifications } : {}) };
}

type RecoverAction = IpcMethods['recover']['params']['action'];
/** Of a recovery: what is meant, and what its user saw (see `IpcMethods`). */
export type RecoverOptions = Pick<IpcMethods['recover']['params'], 'port' | 'hold' | 'block_id' | 'expected_iter' | 'expected_holds'>;

/** What createRun freezes into the run (`engine/workflow.json`). */
interface FrozenWorkflow {
  workflow: unknown;
  agents: Record<string, AgentDefinition>;
  source?: string | null;
  source_sha256?: string | null;
  /** Agent node → its instructions file's content at createRun (null: missing). Absent in older runs. */
  instructions?: Record<string, string | null>;
  /** Shell node (or `hook:<id>`) → the script files it names, as they were at createRun. Absent in older runs. */
  scripts?: Record<string, ScriptDigest[]>;
}

/** createRun refused: the base, an instructions file or a script is not what the launch confirmation showed. */
export class PlanDriftError extends Error {
  constructor(what: string, was: string, now: string) {
    super(`the launch plan changed since it was confirmed: ${what} (was ${was}, now ${now}); nothing was started`);
    this.name = 'PlanDriftError';
  }
}

/** What a launch confirmation showed, for createRun to hold the run to (see createRun's `expect`). */
export interface ExpectedPlan {
  /** The base the preview read (branch null: detached HEAD). */
  base?: { branch: string | null; sha: string | null };
  /** Agent node → sha256 (hex) of its instructions file's bytes; a node left out had none (or an unreadable one). */
  instructions?: Record<string, string>;
  /** Shell node (or `hook:<id>`) → the script files it names. */
  scripts?: Record<string, ScriptDigest[]>;
}

/** `started_at`: by its own log, and the same in runs.json. With the id and the repository it tells the run from any other one, also from a later one with the same id. */
export interface CreatedRun {
  paths: RunPaths;
  started_at: string;
}

/** Helpers for `rex-wf run`: freeze the workflow and log `run_started` (no daemon needed). */
export async function createRun(o: {
  /** The working directory: the repo root, or any folder when `workspaceKind` is `non-git`. */
  repo: string;
  /** Default `git`. Outside Git the workflow must need no repository, and nothing is written to `repo`. */
  workspaceKind?: WorkspaceKind;
  runId: string;
  workflow: Workflow;
  agents: Record<string, AgentDefinition>;
  source: string | null;
  input: string;
  /** What the preview read for the run besides the task: written to `<run>/inputs/` as it is here. */
  inputs?: readonly RunInput[];
  params: Record<string, string>;
  bindings: Record<string, string>;
  worktreesRoot: string;
  /** The PATH the run's panes get (default: this process's, i.e. `rex-wf run`'s). */
  path?: string | null;
  /**
   * What the confirmed launch preview showed: a base, instructions file or script that changed since then
   * throws PlanDriftError before anything is written, and the claimed id is released (the run never
   * adopts an unconfirmed base or role text, and nothing is left registered or on disk).
   */
  expect?: ExpectedPlan;
}): Promise<CreatedRun> {
  const nonGit = o.workspaceKind === 'non-git';
  const refusal = nonGit ? nonGitRefusal(o.workflow, o.repo) : null;
  if (refusal) throw new Error(refusal);
  const place = nonGit ? { workspace_kind: 'non-git' as const, artifacts_dir: nonGitRunDir(o.runId) } : {};
  const paths = new RunPaths(o.repo, o.runId, o.worktreesRoot, place.artifacts_dir);
  // Claims the id atomically across repos and creates paths.runDir, which is private; throws if the id is taken.
  // (Synchronous, first: nothing else may write into a just-deleted folder of the same id before it is claimed.)
  const startedAt = nowIso(); // one time for runs.json and the log: either may be used to say which run is meant
  reserveRunId({ run_id: o.runId, repo: o.repo, workflow: o.workflow.name, status: 'active', started_at: startedAt, rex_session: null, worktrees_root: o.worktreesRoot, ...place });
  try {
    // Read (and check) everything the run is pinned to before anything is written; drift throws,
    // and the catch below unregisters the id and removes the folder: nothing is left behind.
    const branch = nonGit ? null : await currentBranch(o.repo);
    const baseSha = nonGit ? '' : await headSha(o.repo);
    const base = o.expect?.base;
    if (base && base.branch !== branch) throw new PlanDriftError('base branch', base.branch ?? 'a detached HEAD', branch ?? 'a detached HEAD');
    if (base && base.sha !== baseSha) throw new PlanDriftError('base commit', base.sha ?? 'no commits', baseSha);
    // Instructions files are frozen with the workflow: the agent gets the role text that was confirmed.
    const instructions: Record<string, string | null> = {};
    for (const n of o.workflow.nodes) {
      if (n.type !== 'agent') continue;
      const def = resolveAgent(n.agent, o.agents);
      const f = def ? instructionsFilePath(def, o.repo) : null;
      if (!f) continue;
      let bytes: Buffer | null = null;
      try {
        bytes = fs.readFileSync(f);
      } catch {
        /* missing: the agent is told so, as before */
      }
      instructions[n.id] = bytes ? bytes.toString('utf8') : null;
      const want = o.expect?.instructions ? (o.expect.instructions[n.id] ?? null) : undefined;
      const got = bytes ? sha256(bytes) : null;
      if (want !== undefined && want !== got) throw new PlanDriftError(`instructions file of node "${n.id}" (${f})`, want ? `sha256 ${want.slice(0, 12)}` : 'missing', got ? `sha256 ${got.slice(0, 12)}` : 'missing');
    }
    const scripts = scriptDigests(o.workflow, { ...o.workflow.params, ...o.params }, o.repo, baseSha || null);
    if (o.expect?.scripts) {
      for (const id of new Set([...Object.keys(o.expect.scripts), ...Object.keys(scripts)])) {
        const d = scriptDrift(o.expect.scripts[id] ?? [], scripts[id] ?? []);
        const hook = hookOfKey(id);
        if (d) throw new PlanDriftError(`script ${d.path} of ${hook === null ? `node "${id}"` : `hook "${hook}"`}`, d.was, d.now);
      }
    }
    fs.mkdirSync(paths.engineDir, { recursive: true });
    fs.mkdirSync(paths.contextDir, { recursive: true });
    const baseBranch = nonGit ? '' : (branch ?? 'HEAD');
    const frozen: FrozenWorkflow = { workflow: frozenForm(o.workflow), agents: o.agents, source: o.source, source_sha256: o.source ? sha256(fs.readFileSync(o.source)) : null, instructions, scripts };
    // Hooks may hold what gives access to a service: nobody else reads that, whatever the umask is.
    writeJsonAtomic(paths.frozenWorkflow, frozen, o.workflow.notifications.length ? 0o600 : undefined);
    writeJsonAtomic(paths.bindingsFile, o.bindings);
    writeRunInputs(paths, o.inputs ?? []);
    if (o.workflow.notifications.length) createDeliveryFile(paths.hookDeliveriesFile, o.runId);
    const log = EventLog.open(paths.eventsFile);
    try {
      log.append({
        t: 'run_started',
        run_id: o.runId,
        workflow_name: o.workflow.name,
        repo: o.repo,
        ...(nonGit ? { workspace_kind: 'non-git' as const } : {}),
        base_branch: baseBranch,
        base_sha: baseSha,
        input: runInputText(o.input, o.inputs ?? [], paths),
        reply_sources: replySources(o.inputs ?? []),
        params: { ...o.workflow.params, ...o.params },
        bindings: o.bindings,
        rex_session: null,
        worktrees_root: o.worktreesRoot,
        workflow_sha256: sha256(JSON.stringify(o.workflow)),
        bin: binPath(),
        path: o.path !== undefined ? o.path : (process.env.PATH ?? null),
      }, startedAt);
      return { paths, started_at: startedAt };
    } finally {
      log.close();
    }
  } catch (e) {
    // A half-created run would hold the id forever (and the daemon would fail to replay it).
    fs.rmSync(paths.runDir, { recursive: true, force: true });
    updateRunsIndex((runs) => {
      if (runs[o.runId] && sameDir(runs[o.runId]!.repo, o.repo)) delete runs[o.runId];
    });
    throw e;
  }
}

/**
 * Stop a run without a daemon (`rex-wf run` when the daemon cannot be reached to start or stop it):
 * logs run_stopped and marks the runs.json entry ended, exactly as RunHost.stop() does,
 * so no daemon replays it later. Never touches Rex. A no-op for a run that already ended. Throws, and leaves the run
 * alone, when it is not the one that began at `startedAt`. The caller holds the daemon's lock.
 */
export async function stopRunOffline(repo: string, runId: string, startedAt: string): Promise<void> {
  const other = () => new Error(`a different run now has the id ${runId}: it was left alone`);
  if (startedAtOf(runPathsOf(repo, runId).eventsFile) !== startedAt) throw other(); // opening it could already change it
  const host = RunHost.open(repo, runId, { rex: new RexClient() });
  try {
    if (host.core.state.startedAt !== startedAt) throw other();
    await host.stop();
  } finally {
    host.dispose();
  }
}

/** Make sure `.rex-wf/runs/` never lands in commits (info/exclude of the main repo). */
export async function ensureRunsExcluded(repo: string): Promise<void> {
  const gitDir = await gitOut(repo, ['rev-parse', '--git-common-dir']);
  const exclude = path.join(path.isAbsolute(gitDir) ? gitDir : path.join(repo, gitDir), 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(exclude, 'utf8');
  } catch {
    /* none */
  }
  if (!/^\/?\.rex-wf\/runs\/?$/m.test(text)) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}# rex-wf run artifacts\n.rex-wf/runs/\n`);
  }
}
