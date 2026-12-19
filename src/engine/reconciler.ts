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
import type { Arrival, HoldReason, NewEvent, RunEvent, Usage } from '../schema/events.ts';
import { type InputJson, ResultJsonSchema, formatTicket } from '../schema/io.ts';
import type { ConfirmInfo, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type AgentNode, type GateNode, type ShellNode, type Workflow, WorkflowSchema, agentVerdicts, agentWorkspace, gateChoices, parseSession } from '../schema/workflow.ts';
import { CONSUMED_MARKER } from '../cli/done.ts';
import { buildPack, loadSeen, saveSeen, selectWarm } from './contextPack.ts';
import { RunCore } from './core.ts';
import { EventLog, readEvents } from './eventLog.ts';
import { exists, nowIso, readJson, sha256, writeFileAtomic, writeJsonAtomic } from './fsutil.ts';
import { commitCount, currentBranch, diffRange, git, gitOut, headSha, revParse, snapshot, workingTree } from './git.ts';
import { binPath, daemonEnv } from './ipcClient.ts';
import { ITER_FILES, RunPaths } from './paths.ts';
import { descendants, isShellName, psSnapshot, toolSubprocesses } from './procs.ts';
import { buildPrompt, nudgeText, pointer, roleHeader } from './prompt.ts';
import { adapterFor } from './providers/index.ts';
import { flattenArrivals, formatArrivals, nodeInfo, render } from './render.ts';
import { type ProgramRecord, RexClient, equalSplit, shellBlock } from './rexClient.ts';
import { updateRunsIndex } from './runsIndex.ts';
import { killGroup, readShellExit, startShell } from './shellRunner.ts';
import { prepareIntegration, prepareScratch, prepareWorktree, refreshFromIntegration } from './workspace.ts';

export interface HostOptions {
  rex: RexClient;
  /** Called after every state change (canvas / status subscribers). */
  onUpdate?: (snap: RunSnapshot) => void;
  log?: (msg: string) => void;
  /** Liveness timings (tests shrink them). */
  timing?: Partial<Timing>;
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

const GATE_SHA_FILE = '.gate-sha';

export class RunHost {
  readonly paths: RunPaths;
  readonly wf: Workflow;
  readonly agents: Record<string, AgentDefinition>;
  core: RunCore;
  private log: EventLog;
  private readonly rex: RexClient;
  private readonly opts: HostOptions;
  private readonly timing: Timing;
  private running = false;
  private again = false;
  private live = new Map<string, Live>();
  private spawnAttempts = new Map<string, number>();
  private shells = new Map<string, number>();
  private usageSeen = new Map<string, Usage>();
  private lastPoll = 0;
  readonly workflowChanged: boolean;

  private constructor(paths: RunPaths, wf: Workflow, agents: Record<string, AgentDefinition>, log: EventLog, events: RunEvent[], opts: HostOptions, workflowChanged: boolean) {
    this.paths = paths;
    this.wf = wf;
    this.agents = agents;
    this.log = log;
    this.rex = opts.rex;
    this.opts = opts;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.workflowChanged = workflowChanged;
    this.core = new RunCore(wf);
    this.firstEventAt = (events[0] as { at?: string } | undefined)?.at ?? null;
    for (const ev of events) this.applyLocal(ev);
  }

  private firstEventAt: string | null;

  static open(repo: string, runId: string, opts: HostOptions): RunHost {
    const probe = new RunPaths(repo, runId);
    const frozen = readJson<{ workflow: unknown; agents: Record<string, AgentDefinition>; source?: string | null; source_sha256?: string }>(probe.frozenWorkflow);
    if (!frozen) throw new Error(`run ${runId}: missing ${probe.frozenWorkflow}`);
    const wf = WorkflowSchema.parse(frozen.workflow);
    const events = readEvents(probe.eventsFile);
    const started = events.find((e) => e.t === 'run_started');
    const paths = new RunPaths(repo, runId, started && started.t === 'run_started' ? started.worktrees_root : undefined);
    let changed = false;
    if (frozen.source && frozen.source_sha256) {
      try {
        changed = sha256(fs.readFileSync(frozen.source)) !== frozen.source_sha256;
      } catch {
        changed = false;
      }
    }
    const log = EventLog.open(paths.eventsFile);
    return new RunHost(paths, wf, frozen.agents, log, events, opts, changed);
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
    if (ev.t === 'shell_started') {
      this.shells.set(`${ev.node}:${ev.iter}`, ev.pid);
      this.shellStartedAt.set(`${ev.node}:${ev.iter}`, Date.parse(ev.at));
    }
    if (ev.t === 'spawn_done') {
      if (!this.spawnedBlocks.has(ev.node)) this.spawnedBlocks.set(ev.node, new Set());
      this.spawnedBlocks.get(ev.node)!.add(ev.block_id);
    }
    if (ev.t === 'node_completed' && ev.session_id && ev.usage) this.usageSeen.set(ev.session_id, this.addUsage(this.usageSeen.get(ev.session_id), ev.usage));
    this.core.apply(ev);
    for (const s of this.core.state.lastSuperseded) {
      const dir = this.paths.iterDir(s.node, s.iter);
      if (fs.existsSync(dir) && !exists(path.join(dir, ITER_FILES.superseded))) writeFileAtomic(path.join(dir, ITER_FILES.superseded), `${ev.at}\n`);
    }
  }

  emit(ev: NewEvent): RunEvent {
    const full = this.log.append(ev);
    this.applyLocal(full);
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
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again);
    } catch (e) {
      this.say(`reconcile error: ${(e as Error).stack ?? e}`);
    } finally {
      this.running = false;
      this.publish();
    }
  }

  private async pass(): Promise<void> {
    if (this.core.state.ended) return;
    await this.ensureSession();
    for (let guard = 0; guard < 200; guard++) {
      const progressed = (await this.step()) || false;
      if (!progressed) break;
    }
    if (Date.now() - this.lastPoll > 1500) {
      this.lastPoll = Date.now();
      await this.pollAgents();
    }
    await this.ensureCanvas();
    if (this.core.readyToEnd()) await this.finish();
  }

  /** One round of side effects; returns true if any event was emitted. */
  private async step(): Promise<boolean> {
    const before = this.core.state.eventCount;
    // 1. Completions and in-flight side effects of active nodes.
    for (const n of [...this.core.state.nodes.values()]) {
      if (n.phase !== 'active') continue;
      const def = this.core.def(n.id);
      if (def.type === 'agent') await this.driveAgent(def, n.iter);
      else if (def.type === 'shell') await this.driveShell(def, n.iter);
      else if (def.type === 'report') this.driveReport(n.id, n.iter);
      else if (def.type === 'gate' && !exists(path.join(this.paths.iterDir(n.id, n.iter), GATE_SHA_FILE))) {
        // Crash between activation and gate.md: write it now (never show a previous round's review).
        await this.prepareGate(def, n.iter, n.arrivals).catch((e: Error) => this.say(`gate ${n.id}: ${e.message}`));
      }
      // gates wait for a decision (IPC); joins/start/end complete synchronously in the core.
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
    let cur = node;
    for (let i = 0; i < 32; i++) {
      const s = parseSession(cur.session);
      if (s.kind !== 'reuse') return cur;
      const t = this.core.def(s.target);
      if (t.type !== 'agent') return cur;
      cur = t;
    }
    return cur;
  }

  private isAttach(node: AgentNode): boolean {
    return node.target === 'attach';
  }

  private slotOf(node: AgentNode): string {
    return node.slot ?? node.id;
  }

  /** Session id last reported by an agent in this attach slot (the attached pane's own session). */
  private slotSession(node: AgentNode): string | null {
    let best: { at: string; id: string } | null = null;
    for (const d of this.wf.nodes) {
      if (d.type !== 'agent' || !this.isAttach(d) || this.slotOf(d) !== this.slotOf(node)) continue;
      const x = this.core.node(d.id);
      if (x.sessionId && x.completed && (!best || x.completed.at > best.at)) best = { at: x.completed.at, id: x.sessionId };
    }
    return best?.id ?? null;
  }

  /** Where a live session's pack seen-state lives: its session root, or its attach slot. */
  private seenFileOf(node: AgentNode): string {
    if (this.isAttach(node)) return path.join(this.paths.contextDir, `slot-${this.slotOf(node)}-pack-seen.json`);
    return path.join(this.paths.nodeDir(this.sessionRoot(node).id), 'pack-seen.json');
  }

  /** The bound pane of an attach node if it still exists and runs an agent (not a bare shell). */
  private async attachedPane(node: AgentNode): Promise<{ block: string | null; problem: string | null }> {
    const slot = this.slotOf(node);
    const block = this.core.state.bindings.get(slot) ?? null;
    if (!block) return { block: null, problem: `slot "${slot}" is not bound to a pane (Rebind it)` };
    try {
      if (!(await this.rex.blockExists(block))) return { block: null, problem: `the pane bound to slot "${slot}" (${block}) is gone (Rebind the slot)` };
      const fg = (await this.rex.process(block)).foreground;
      if (!fg || isShellName(fg.name)) return { block: null, problem: `the pane bound to slot "${slot}" (${block}) has no agent running: start your agent there, or Rebind the slot` };
      return { block, problem: null };
    } catch (e) {
      return { block: null, problem: `cannot inspect the pane bound to slot "${slot}": ${(e as Error).message}` };
    }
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

    // Workspace.
    let cwd = this.checkoutOf(node);
    if (root.id === node.id) {
      if (ws === 'worktree') {
        const r = await prepareWorktree(this.wf, this.paths, node.id, this.baseSha());
        this.warn(r.warnings);
        cwd = r.dir;
        if (iter > 1 && node.refresh === 'integration' && (await revParse(this.paths.repo, this.paths.integrationBranch))) {
          const m = await refreshFromIntegration(r.dir, this.paths.integrationBranch);
          if (!m.ok) throw new Error(`refresh from integration failed in ${r.dir}: ${m.detail}`);
        }
      } else if (ws === 'scratch') {
        const r = await prepareScratch(this.wf, this.paths, node.id, await this.resolveAt(node, iter, arrivals));
        this.warn(r.warnings);
        cwd = r.dir;
      } else if (ws === 'integration') {
        const r = await prepareIntegration(this.wf, this.paths, this.baseSha());
        this.warn(r.warnings);
        cwd = r.dir;
      }
    }
    // Attached panes keep their own working directory; the pack is built from the main checkout.
    const attach = this.isAttach(node);
    if (!cwd && attach) cwd = this.paths.repo;
    if (!cwd) throw new Error(`node ${node.id}: no checkout`);

    // Delivery mode.
    const n = this.core.node(node.id);
    const session = parseSession(node.session);
    const live = attach ? null : await this.livePane(root.id === node.id ? node.id : root.id);
    let delivery: 'spawn' | 'send' = 'spawn';
    if (attach) delivery = 'send';
    else if (session.kind === 'reuse' && live) delivery = 'send';
    else if (iter > 1 && node.on_reentry === 'continue' && live && root.id === node.id) delivery = 'send';
    const sessionId = attach ? this.slotSession(node) : session.kind === 'reuse' ? (this.core.node(root.id).sessionId ?? null) : n.sessionId;

    // Prompt.
    const firstIteration = iter === 1 || node.on_reentry === 'fresh' || (delivery === 'spawn' && !sessionId);
    const packItems = this.packItems(node);
    const arrivalsText = formatArrivals(this.core, this.paths, arrivals);
    let packTexts: string[] = [];
    if (packItems.length) {
      const items = await buildPack({
        checkout: cwd,
        nativeFiles: adapter.nativeInstructionFiles,
        items: packItems,
        budgetKb: this.wf.context.pack.budget_kb,
        briefPath: path.join(this.paths.contextDir, 'brief.md'),
        arrivalsText,
        contextDir: this.paths.contextDir,
      });
      // Seen-state belongs to the live session, which `reuse:` nodes share with their root.
      const seenFile = this.seenFileOf(node);
      const warmSession = delivery === 'send' ? sessionId : null;
      const { send, next } = selectWarm(items, loadSeen(seenFile), warmSession);
      saveSeen(seenFile, { ...next, session_id: sessionId });
      packTexts = send.map((i) => i.text);
    }
    const forking = session.kind === 'fork' && delivery === 'spawn' && iter === 1;
    if (session.kind === 'fork') await this.recordForkParent(node, iter);
    const resuming = delivery === 'spawn' && !!sessionId && adapter.supportsResume && !forking;
    const nativeRole = def.provider === 'claude' && adapter.nativeInstructions && delivery === 'spawn' && !forking && !resuming;
    const role = nativeRole && iter === 1 ? null : roleHeader(def, this.paths.repo);
    const tpl = iter > 1 && node.reentry_prompt ? node.reentry_prompt : node.prompt;
    const task = render(tpl, { core: this.core, paths: this.paths, node, iter, arrivals });
    const verdicts = agentVerdicts(node);
    const ticket = this.ticketOf(node.id, iter);
    const prompt = buildPrompt({
      ticket,
      bin: this.meta().bin,
      iterDir,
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
      originalPrompt: iter > 1 ? path.join(this.paths.iterDir(node.id, 1), ITER_FILES.prompt) : null,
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
      const role0 = roleHeader(def, this.paths.repo);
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
    let mode: string;
    try {
      mode = fs.readFileSync(path.join(iterDir, '.delivery'), 'utf8').trim();
    } catch {
      mode = await this.prepareAgent(node, iter, this.core.node(node.id).arrivals);
    }
    if (mode !== 'send') return 'spawn';
    const root = this.sessionRoot(node);
    let block: string | null;
    if (this.isAttach(node)) {
      const a = await this.attachedPane(node);
      if (!a.block) {
        this.hold(node.id, iter, 'missing_attach', a.problem!);
        return 'wait';
      }
      block = a.block;
    } else block = await this.livePane(root.id);
    if (!block) {
      // The pane went away since the prompt was prepared: rebuild the prompt for a (resumed) spawn.
      return (await this.prepareAgent(node, iter, this.core.node(node.id).arrivals)) === 'spawn' ? 'spawn' : 'wait';
    }
    let state: string | null = null;
    try {
      const fg = (await this.rex.process(block)).foreground;
      const rec = (await this.rex.programStatus(block)).find((r) => !r.id && (!r.owner || r.owner.pid === fg?.pid));
      state = rec?.state ?? null;
    } catch {
      return 'wait';
    }
    const l = this.live.get(node.id) ?? this.freshLive();
    this.live.set(node.id, l);
    if (state === 'blocked' || state === 'working') {
      l.status = state === 'blocked' ? 'blocked' : 'working';
      l.detail = state === 'blocked' ? 'pane is waiting for input; the task is sent once it is free' : 'waiting for the pane to finish its current turn';
      return 'wait';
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
    const n = this.core.node(nodeId);
    if (!n.blockId) return null;
    try {
      if (!(await this.rex.blockExists(n.blockId))) return null;
      const p = await this.rex.process(n.blockId);
      const fg = p.foreground;
      if (!fg || isShellName(fg.name)) return null;
      return n.blockId;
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

  private paneEnv(nodeId: string, iter: number, sessionId: string | null = null): Record<string, string> {
    const env: Record<string, string> = {
      REX_WF_RUN: this.runId,
      REX_WF_NODE: nodeId,
      REX_WF_TICKET: this.ticketOf(nodeId, iter),
      REX_WF_RUN_REPO: this.paths.repo,
      REX_WF_BIN: this.meta().bin,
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
    return env;
  }

  /** Spawn panes for freshly activated agents in one `new_window` per tab (stage-splits). */
  private async spawnBatch(ids: string[]): Promise<void> {
    const perTab = this.wf.layout === 'tabs' ? 1 : this.wf.max_panes_per_tab;
    for (let i = 0; i < ids.length; i += perTab) await this.spawnWindow(ids.slice(i, i + perTab));
  }

  private launchFor(nodeId: string, iter: number): { argv: string[]; sessionId: string | null; cwd: string } {
    const node = this.core.def(nodeId) as AgentNode;
    const def = this.agentDef(node);
    const adapter = adapterFor(def.provider);
    const n = this.core.node(nodeId);
    const session = parseSession(node.session);
    const root = this.sessionRoot(node);
    const cwd = this.checkoutOf(node)!;
    const iterDir = this.paths.iterDir(nodeId, iter);
    let resumeId: string | null = null;
    let forkFrom: string | null = null;
    // Only a session known to exist is resumed or forked: a pre-assigned id whose pane never started is not.
    const confirmed = (id: string) => {
      const x = this.core.node(id);
      return x.sessionId && x.sessionIter !== null ? x.sessionId : null;
    };
    if (n.sessionId && n.sessionIter === iter) resumeId = n.sessionId; // this activation already ran: Resume continues it (fork/fresh apply to its first launch only)
    else if (session.kind === 'fork' && iter === 1) forkFrom = confirmed(session.target); // as prepareAgent: later iterations continue or start fresh
    else if (session.kind === 'reuse') resumeId = confirmed(root.id);
    else if (node.on_reentry === 'continue') resumeId = confirmed(nodeId);
    if (resumeId && !adapter.supportsResume) resumeId = null;
    if (resumeId && def.provider === 'agy' && n.sessionId && this.agyWorkspace(nodeId) !== cwd) resumeId = null; // M0-S5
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
    return { argv, sessionId, cwd };
  }

  private agyWorkspace(nodeId: string): string | null {
    return readJson<{ cwd?: string }>(path.join(this.paths.nodeDir(nodeId), 'session.json'))?.cwd ?? null;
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
    const seen = readJson<{ session_id: string | null; seen: Record<string, string> }>(file);
    if (seen && !seen.session_id) writeJsonAtomic(file, { ...seen, session_id: sessionId });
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

  /** Fork children share their parent's transcript (and old paths): note the parent's checkout state. */
  private async recordForkParent(node: AgentNode, iter: number): Promise<void> {
    const session = parseSession(node.session);
    if (session.kind !== 'fork') return;
    const dir = this.checkoutOf(this.core.def(session.target) as AgentNode);
    if (!dir || !fs.existsSync(dir)) return;
    const tree = await workingTree(dir, this.wf.workspace_setup.copy_untracked).catch(() => null);
    if (tree) writeJsonAtomic(path.join(this.paths.iterDir(node.id, iter), 'fork-parent.json'), { parent: session.target, dir, tree });
  }

  /** ARCH §5.2: after a forked child finishes, the parent's checkout must be as it left it. */
  private async forkParentClean(node: AgentNode, iter: number): Promise<boolean> {
    const holdId = `${node.id}:${iter}:fork_parent_edited`;
    if (this.core.state.clearedHolds.has(holdId)) return true;
    const rec = readJson<{ parent: string; dir: string; tree: string }>(path.join(this.paths.iterDir(node.id, iter), 'fork-parent.json'));
    if (!rec || !fs.existsSync(rec.dir) || this.core.node(rec.parent).phase === 'active') return true;
    const now = await workingTree(rec.dir, this.wf.workspace_setup.copy_untracked).catch(() => rec.tree);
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
    if (this.core.isHeld(node.id)) return;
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
    if (!fs.existsSync(file)) return false;
    // Parse the very text the amend check below compares against.
    let raw: string;
    let json: unknown;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return false; // vanished since the existence check
    }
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
    if (fs.readFileSync(file, 'utf8') !== raw) return false;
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

  /** Snapshot a worktree/integration agent's edits into its private ref and advance its branch (ARCH §3.4). */
  private async snapshotNode(node: AgentNode, iter: number): Promise<{ sha: string; ref: string } | null> {
    const cwd = this.checkoutOf(node);
    const ws = agentWorkspace(this.sessionRoot(node));
    if (!cwd || (ws !== 'worktree' && ws !== 'integration')) return null;
    const ref = this.paths.snapRef(node.id, iter);
    const sha = await snapshot(cwd, ref, `rex-wf ${this.runId} ${node.id} iter ${iter}`, this.wf.workspace_setup.copy_untracked);
    if (sha !== (await headSha(cwd))) {
      // The agent may still be running git in its pane (index.lock): retry briefly before giving up.
      for (let i = 0; ; i++) {
        try {
          await git(cwd, ['reset', '-q', sha]);
          break;
        } catch (e) {
          if (i >= 4 || !/index\.lock/.test((e as Error).message)) throw e;
          await new Promise((res) => setTimeout(res, 250 * (i + 1)));
        }
      }
    }
    if (ws === 'worktree') fs.writeFileSync(path.join(this.paths.iterDir(node.id, iter), ITER_FILES.diff), await diffRange(cwd, this.baseSha(), sha));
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
    const ps = await psSnapshot();
    for (const n of actives) {
      const node = this.core.def(n.id) as AgentNode;
      if (this.core.isHeld(n.id)) continue;
      if (fs.existsSync(path.join(this.paths.iterDir(n.id, n.iter), ITER_FILES.result))) {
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
      let exists = true;
      try {
        exists = await this.rex.blockExists(block);
      } catch {
        l.status = 'unknown';
        continue;
      }
      if (!exists && this.isAttach(node)) {
        l.status = 'dead';
        this.hold(n.id, n.iter, 'missing_attach', `the pane bound to slot "${this.slotOf(node)}" (${block}) is gone and no result was recorded (Rebind the slot)`);
        continue;
      }
      if (!exists) {
        l.status = 'dead';
        this.hold(n.id, n.iter, 'dead_agent', `pane ${block} is gone and no result was recorded (Resume or Restart fresh)`);
        continue;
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
      const def = this.agentDef(node);
      const adapter = adapterFor(def.provider);
      const agentRunning = !!fg && !isShellName(fg.name);
      if (!agentRunning) {
        if (now - l.spawnedAt > this.timing.deadGraceMs && this.isAttach(node)) {
          l.status = 'dead';
          this.hold(n.id, n.iter, 'missing_attach', `the agent in the pane bound to slot "${this.slotOf(node)}" exited (or came back as a shell after a Rex restart) without \`rex-wf done\`: restart your agent there and Clear, or Rebind the slot`);
        } else if (now - l.spawnedAt > this.timing.deadGraceMs) {
          l.status = 'dead';
          this.hold(n.id, n.iter, 'dead_agent', `the ${def.provider} process in pane ${block} exited without \`rex-wf done\` (Resume or Restart fresh)`);
        }
        continue;
      }
      l.pid = fg!.pid;
      // Records owned by another (dead) process are stale (M0-1, M0-7).
      const rec = records.find((r) => !r.id && (!r.owner || r.owner.pid === fg!.pid || adapter.processNames.includes(r.owner.name)));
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
            await this.rex.sendSubmit(block, nudgeText(this.ticketOf(n.id, n.iter), this.meta().bin));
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

  private shellEnv(node: ShellNode, iter: number): Record<string, string> {
    const meta = this.meta();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(daemonEnv(process.env))) if (v !== undefined) env[k] = v;
    Object.assign(env, {
      WF_RUN_ID: this.runId,
      WF_BASE: meta.base_branch,
      WF_BASE_SHA: this.baseSha(),
      WF_INTEGRATION_BRANCH: this.paths.integrationBranch,
      WF_INTEGRATION_DIR: this.paths.integrationDir,
      WF_NODES_DIR: this.paths.nodesDir,
      WF_NODE_ITER_DIR: this.paths.iterDir(node.id, iter),
      REX_WF_BIN: meta.bin,
      REX_WF_RUN: this.runId,
      REX_WF_RUN_REPO: this.paths.repo,
    });
    if (this.core.state.approvedSha) env.WF_APPROVED_SHA = this.core.state.approvedSha;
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

  private async driveShell(node: ShellNode, iter: number): Promise<void> {
    const n = this.core.node(node.id);
    const iterDir = this.paths.iterDir(node.id, iter);
    const key = `${node.id}:${iter}`;
    if (this.core.isHeld(node.id)) return;
    if (n.shell === 'none') {
      const cwd = node.cwd === 'integration' ? this.paths.integrationDir : this.paths.repo;
      if (node.cwd === 'integration') {
        try {
          this.warn((await prepareIntegration(this.wf, this.paths, this.baseSha())).warnings);
        } catch (e) {
          this.hold(node.id, iter, 'workspace_failed', (e as Error).message);
          return;
        }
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
        if (!(await this.checkBase(node.id, iter))) return;
      }
      fs.mkdirSync(iterDir, { recursive: true });
      if (node.role === 'test') {
        // Test outcomes are keyed by integration HEAD (SPEC §2.3): uncommitted edits in the checkout
        // (e.g. a manual fix before "Re-run tests") are committed first, so the tested tree is a SHA.
        try {
          // Never commit in the user's checkout; a test run elsewhere is still keyed to integration HEAD.
          const tested = node.cwd === 'integration' ? await this.commitDirty(cwd, node.id, iter) : await revParse(this.paths.repo, this.paths.integrationBranch);
          if (!tested) throw new Error(`no integration branch ${this.paths.integrationBranch}`);
          writeFileAtomic(path.join(iterDir, 'test-sha'), tested + '\n');
        } catch (e) {
          this.hold(node.id, iter, 'workspace_failed', `could not record the tested commit: ${(e as Error).message}`);
          return;
        }
      }
      const cmd = render(node.cmd, { core: this.core, paths: this.paths, node, iter, arrivals: n.arrivals });
      this.emit({ t: 'shell_intent', node: node.id, iter });
      const h = startShell({ cmd, cwd, env: this.shellEnv(node, iter), iterDir, timeoutSec: node.timeout_sec });
      this.ownShells.add(key);
      this.emit({ t: 'shell_started', node: node.id, iter, pid: h.pid });
      h.done.then(() => void this.kick());
      return;
    }
    if (n.shell === 'intent') {
      // Crash between intent and start: we cannot know whether it ran. Ask.
      if (!readShellExit(iterDir)) {
        this.hold(node.id, iter, 'shell_unknown', 'the engine crashed while starting this command; Retry to run it again');
        return;
      }
    }
    const exit = readShellExit(iterDir);
    if (!exit) {
      const pid = this.shells.get(key) ?? n.shellPid;
      if (pid && !pidAliveSafe(pid)) {
        // Wrapper died without writing shell.exit (killed): treat as failure.
        this.finishShell(node, iter, { exitCode: null, timedOut: false });
        return;
      }
      // Started by an earlier daemon: its timeout timer died with it, so enforce timeout_sec here.
      const since = this.shellStartedAt.get(key);
      if (pid && !this.ownShells.has(key) && node.timeout_sec > 0 && since && Date.now() - since > node.timeout_sec * 1000) {
        killGroup(pid);
        fs.appendFileSync(path.join(iterDir, ITER_FILES.shellLog), `\n[rex-wf] timed out after ${node.timeout_sec}s; process group killed\n`);
        writeFileAtomic(path.join(iterDir, ITER_FILES.shellExit), 'timeout\n');
        this.finishShell(node, iter, { exitCode: null, timedOut: true });
      }
      return;
    }
    this.finishShell(node, iter, exit);
  }

  private finishShell(node: ShellNode, iter: number, exit: { exitCode: number | null; timedOut: boolean }): void {
    const n = this.core.node(node.id);
    if (n.shell !== 'done') this.emit({ t: 'shell_done', node: node.id, iter, exit_code: exit.exitCode, timed_out: exit.timedOut });
    const ok = exit.exitCode === 0;
    void (async () => {
      let testSha: string | null = null;
      let note = '';
      if (node.role === 'test') {
        // Record the outcome only for the commit that was actually tested, unchanged since.
        const integ = node.cwd === 'integration';
        const tested = (() => {
          try {
            return fs.readFileSync(path.join(this.paths.iterDir(node.id, iter), 'test-sha'), 'utf8').trim();
          } catch {
            return null;
          }
        })();
        const head = integ ? await headSha(this.paths.integrationDir).catch(() => null) : await revParse(this.paths.repo, this.paths.integrationBranch).catch(() => null);
        // Tracked content only: files the test itself creates (reports, caches) do not make it "changed".
        const clean =
          !!head &&
          (!integ ||
            (await workingTree(this.paths.integrationDir, this.wf.workspace_setup.copy_untracked, true).catch(() => null)) ===
              (await gitOut(this.paths.integrationDir, ['rev-parse', 'HEAD^{tree}']).catch(() => '')));
        if (tested && head === tested && clean) testSha = tested;
        else note = ' (checkout changed during the test run: outcome not recorded for any SHA)';
      }
      if (this.core.node(node.id).phase !== 'active' || this.core.node(node.id).iter !== iter) return;
      if (node.role === 'land' && ok) {
        const refs = readJson<Record<string, unknown>>(this.paths.refsFile) ?? {};
        writeJsonAtomic(this.paths.refsFile, { ...refs, landed_sha: this.core.state.approvedSha, landed_at: nowIso(), base_branch: this.meta().base_branch });
        // Our own fast-forward moved the base branch: re-base the run so it is not flagged as moved.
        const now = await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`).catch(() => null);
        if (now) this.emit({ t: 'base_rebased', sha: now, reason: 'landed' });
      }
      this.emit({
        t: 'node_completed',
        node: node.id,
        iter,
        generation: n.activeGen ?? this.core.state.generation,
        status: 'ok',
        verdicts: [ok ? 'ok' : 'fail'],
        data: {},
        summary: (exit.timedOut ? `timed out after ${node.timeout_sec}s` : `exit ${exit.exitCode ?? 'killed'}`) + note,
        test_sha: testSha,
      });
      void this.kick();
    })();
  }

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

  /** Can choice `port` of `gateId` lead (through anything, gates included) to a `role: land` shell? */
  private reachesLand(gateId: string, port: string): boolean {
    const g = this.core.graph;
    const reach = g.forwardReach(g.outEdges(gateId, port).filter((e) => !e.loop).map((e) => e.to));
    for (const id of reach) {
      const d = this.core.def(id);
      if (d.type === 'shell' && d.role === 'land') return true;
    }
    return false;
  }

  /** Files a gate's `show` list points at (SPEC §2.3), resolved against the latest iterations. */
  private gateShowFiles(node: GateNode): { label: string; file: string }[] {
    const out: { label: string; file: string }[] = [];
    for (const item of node.show) {
      if (item === 'integration_diff') {
        out.push({ label: 'integration diff', file: this.paths.integrationDiff });
        continue;
      }
      const info = nodeInfo(this.core, this.paths, item.node);
      const file = !info ? null : item.artifact === 'diff' ? info.diff : item.artifact === 'log' ? info.log : info.path;
      if (file) out.push({ label: `${item.node} ${item.artifact}`, file });
    }
    return out;
  }

  /** Write gate.md (and the pinned integration diff) for a pending gate. */
  private async prepareGate(node: GateNode, iter: number, arrivals: Arrival[]): Promise<void> {
    const iterDir = this.paths.iterDir(node.id, iter);
    fs.mkdirSync(iterDir, { recursive: true });
    const lines = [`# Gate ${node.label ?? node.id} (iter ${iter})`, ''];
    const sha = await revParse(this.paths.repo, this.paths.integrationBranch).catch(() => null);
    const landing = this.core.graph.landingChoices(node).length > 0;
    if (sha && (landing || node.show.includes('integration_diff'))) {
      const diff = await diffRange(this.paths.repo, this.baseSha(), sha).catch((e: Error) => `(diff failed: ${e.message})\n`);
      writeFileAtomic(this.paths.integrationDiff, diff);
      const count = await commitCount(this.paths.repo, this.baseSha(), sha).catch(() => null);
      lines.push(`Integration: \`${sha}\` (${count ?? '?'} commits over ${this.meta().base_branch})`);
      lines.push(`Tests at this SHA: ${this.core.state.tests.get(sha) ?? 'not run'}`);
      for (const o of this.core.state.overrides) lines.push(`Override: ${o.kind} ${o.node}${o.sha ? ` @ ${o.sha.slice(0, 10)}` : ''}${o.note ? ` (${o.note})` : ''}`);
      lines.push('');
    }
    const show = this.gateShowFiles(node);
    if (show.length) lines.push('## Review', '', ...show.map((x) => `- ${x.label}: ${x.file}`), '');
    lines.push('## Arrivals', '', formatArrivals(this.core, this.paths, arrivals), '');
    lines.push('## Choices', '', ...gateChoices(node).map((c, i) => `${i + 1}. ${c.label} (\`${c.id}\`)${c.note !== 'none' ? `, note ${c.note}` : ''}`), '');
    writeFileAtomic(path.join(iterDir, 'gate.md'), lines.join('\n'));
    writeFileAtomic(path.join(iterDir, GATE_SHA_FILE), `${sha ?? 'none'}\n`);
  }

  /**
   * A landing choice is refused (ARCH §5.4) when the integration moved since the gate opened (the
   * human reviewed another diff: it is regenerated) or when HEAD was never tested and nobody took an
   * override path for it (only in workflows that have a `role: test` step).
   */
  private async landingPrecheck(def: GateNode, iter: number, sha: string | null, overridingFailure: boolean): Promise<void> {
    const iterDir = this.paths.iterDir(def.id, iter);
    let opened: string | null = null;
    try {
      opened = fs.readFileSync(path.join(iterDir, GATE_SHA_FILE), 'utf8').trim();
    } catch {
      opened = null;
    }
    if (opened !== (sha ?? 'none')) {
      await this.prepareGate(def, iter, this.core.node(def.id).arrivals);
      throw new Error(`the integration branch moved since this gate opened (now ${sha?.slice(0, 10) ?? 'none'}): gate.md and the integration diff were regenerated; review them, then decide again`);
    }
    if (!sha) return;
    const hasTests = this.wf.nodes.some((x) => x.type === 'shell' && x.role === 'test');
    const s = this.core.state;
    // Landing on through a failed test is itself the override path (recorded once confirmed), for the SHA that failed.
    const overriding = overridingFailure && s.tests.get(sha) === 'failed';
    if (hasTests && s.tests.get(sha) !== 'passed' && !overriding && !s.overrides.some((o) => o.sha === sha)) {
      const t = s.tests.get(sha);
      throw new Error(`integration ${sha.slice(0, 10)} ${t === 'failed' ? 'failed its tests' : 'was never tested'} and no override path was taken for it: re-run the tests first`);
    }
  }

  /** Landing choices need a 2-step confirm pinned to the integration HEAD (SPEC §2.3 gate rule). */
  async gateDecide(nodeId: string, iter: number, choice: string, note: string | null, confirmSha: string | null): Promise<{ ok: true } | { ok: false; needs_confirm: ConfirmInfo }> {
    const def = this.core.def(nodeId);
    if (def.type !== 'gate') throw new Error(`${nodeId} is not a gate`);
    const n = this.core.node(nodeId);
    if (n.phase !== 'active' || n.iter !== iter) throw new Error(`gate ${nodeId} iter ${iter} is not pending`);
    const c = gateChoices(def).find((x) => x.id === choice);
    if (!c) throw new Error(`unknown choice "${choice}" (choices: ${gateChoices(def).map((x) => x.id).join(', ')})`);
    if (c.note === 'required' && !note?.trim()) throw new Error(`choice "${choice}" requires a note`);
    const landing = this.core.graph.landingChoices(def).includes(choice);
    // Override trace (SPEC §2.3): sending a failed-test integration on toward landing is recorded per SHA.
    const failedTest = flattenArrivals(n.arrivals).some((a) => {
      const src = this.core.def(a.from);
      return src.type === 'shell' && src.role === 'test' && a.verdicts.includes('fail');
    });
    const overriding = failedTest && this.reachesLand(nodeId, choice);
    let approved: string | null = null;
    if (landing || c.confirm) {
      const sha = (await revParse(this.paths.repo, this.paths.integrationBranch)) ?? null;
      if (landing) await this.landingPrecheck(def, iter, sha, overriding);
      if (!confirmSha || confirmSha !== (sha ?? 'none')) {
        const count = sha ? await commitCount(this.paths.repo, this.baseSha(), sha).catch(() => null) : null;
        const tests = sha ? (this.core.state.tests.get(sha) ?? 'not run') : 'n/a';
        const confirmLabel = def.confirm_label ? render(def.confirm_label, { core: this.core, paths: this.paths, node: def, iter, arrivals: n.arrivals }) : c.label;
        const overrides = this.core.state.overrides.filter((o) => !o.sha || o.sha === sha).map((o) => `${o.kind} ${o.node}${o.sha ? ` @ ${o.sha.slice(0, 10)}` : ''}${o.note ? `: ${o.note}` : ''}`);
        return {
          ok: false,
          needs_confirm: {
            choice,
            label: c.label,
            approved_sha: sha,
            commit_count: count,
            tests,
            overrides,
            text: landing || sha
              ? `${confirmLabel}: ${sha ? `${sha.slice(0, 10)} (${count ?? '?'} commits over ${this.meta().base_branch})` : 'no integration branch'}; tests: ${tests}${overrides.length ? `; overrides: ${overrides.join('; ')}` : ''}`
              : `${confirmLabel.replace(/\?$/, '')}?${overrides.length ? ` overrides: ${overrides.join('; ')}` : ''}`,
          },
        };
      }
      if (landing) approved = sha;
    }
    if (overriding) {
      const sha = await revParse(this.paths.repo, this.paths.integrationBranch).catch(() => null);
      this.emit({ t: 'override', kind: 'test_override', node: nodeId, sha, note: note?.trim() || `tests failed; "${c.label}" chosen anyway` });
    }
    const iterDir = this.paths.iterDir(nodeId, iter);
    fs.mkdirSync(iterDir, { recursive: true });
    writeFileAtomic(path.join(iterDir, ITER_FILES.feedback), `# ${def.id}: ${c.label}\n\n${note?.trim() || '(no note)'}\n`);
    this.emit({ t: 'gate_decided', node: nodeId, iter, choice, note, approved_sha: approved, confirmed: !!(landing || c.confirm) });
    this.emit({ t: 'node_completed', node: nodeId, iter, generation: n.activeGen ?? this.core.state.generation, status: 'ok', verdicts: [choice], data: {}, summary: note });
    void this.kick();
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Control & recovery
  // ---------------------------------------------------------------------------

  pause(): void {
    if (!this.core.state.paused && !this.core.state.ended) this.emit({ t: 'run_paused' });
  }

  resume(): void {
    if (this.core.state.paused && !this.core.state.stopped) this.emit({ t: 'run_resumed' });
    void this.kick();
  }

  async stop(): Promise<void> {
    if (this.core.state.ended) return;
    // Running agents and shells are never killed (SPEC §3); the run just stops tracking them.
    this.emit({ t: 'run_stopped' });
    await this.finish();
  }

  async recover(nodeId: string, action: 'resume' | 'restart' | 'retry' | 'complete' | 'rebind' | 'clear' | 'reintegrate', opts: { port?: string; hold?: string; block_id?: string }): Promise<string> {
    const n = this.core.node(nodeId);
    const def = this.core.def(nodeId);
    const clearHolds = (why: string) => {
      for (const h of [...this.core.state.holds.values()]) if (h.node === nodeId && (!opts.hold || h.id === opts.hold)) this.emit({ t: 'hold_cleared', id: h.id, action: why });
    };
    switch (action) {
      case 'clear':
        clearHolds('clear');
        break;
      case 'retry':
      case 'restart':
        if (def.type === 'agent' && this.spawning.has(nodeId)) throw new Error(`${nodeId} is being spawned right now; try again in a moment`);
        clearHolds(action);
        this.killShell(nodeId); // never two copies of a command in one checkout
        if (action === 'restart' && def.type === 'agent' && !this.isAttach(def) && n.phase === 'active') {
          // Restart fresh replaces the agent: close its old pane so two agents never share the checkout.
          const old = await this.livePane(nodeId);
          if (old) await this.rex.closeBlock(old).catch(() => undefined);
        }
        this.emit({ t: 'node_reactivate', node: nodeId, reason: action });
        break;
      case 'resume': {
        if (def.type !== 'agent') throw new Error('resume applies to agent nodes');
        if (this.isAttach(def)) throw new Error('resume does not apply to attached panes; restart your agent there and Clear, or Rebind the slot');
        if (n.phase !== 'active') throw new Error(`${nodeId} is not running`);
        if (this.spawning.has(nodeId)) throw new Error(`${nodeId} is being spawned right now`);
        const alive = (await this.livePane(nodeId)) ?? (await this.livePane(this.sessionRoot(def).id));
        if (alive) throw new Error(`the agent in pane ${alive} is still running: answer it there, or use Restart fresh`);
        clearHolds('resume');
        const session = this.core.state.rexSession;
        if (!session) throw new Error('run has no Rex session');
        const l = this.launchFor(nodeId, n.iter);
        const attempt = (this.spawnAttempts.get(`${nodeId}:${n.iter}`) ?? 0) + 1;
        const key = `${this.keyBase}:spawn:${nodeId}.${n.iter}:resume:e${this.core.state.eventCount}:a${attempt}`;
        this.emit({ t: 'spawn_intent', node: nodeId, iter: n.iter, key, session_id: l.sessionId });
        await this.doSpawn(session, key, [{ id: nodeId, iter: n.iter, ...l }]);
        break;
      }
      case 'complete': {
        if (def.type === 'gate') throw new Error('gates cannot be completed manually; decide them');
        const ports = this.core.manualPorts(nodeId);
        const port = opts.port ?? (ports.length === 1 ? ports[0] : undefined);
        if (!port || !ports.includes(port)) throw new Error(`choose a port: ${ports.join(', ')}`);
        if (n.phase !== 'active') throw new Error(`${nodeId} is not running`);
        const isTest = def.type === 'shell' && def.role === 'test';
        let snap: { sha: string; ref: string } | null = null;
        if (def.type === 'shell' && def.role === 'land' && port === 'ok') {
          // Verified on role: land (ARCH §5.4): the base branch must already be at the approved SHA.
          const approved = this.core.state.approvedSha;
          const base = await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`).catch(() => null);
          if (!approved || base !== approved) throw new Error(`${this.meta().base_branch} is at ${base?.slice(0, 10) ?? '?'}, not the approved ${approved?.slice(0, 10) ?? '(none)'}: land it first (git merge --ff-only ${approved ?? '<sha>'}), then Complete`);
          this.killShell(nodeId);
          const refs = readJson<Record<string, unknown>>(this.paths.refsFile) ?? {};
          writeJsonAtomic(this.paths.refsFile, { ...refs, landed_sha: approved, landed_at: nowIso(), base_branch: this.meta().base_branch, manual: true });
          this.emit({ t: 'base_rebased', sha: base, reason: 'landed' });
        }
        if (def.type === 'agent' && port !== 'error') snap = await this.snapshotNode(def, n.iter); // its work must reach the integration
        clearHolds('complete');
        const sha = await revParse(this.paths.repo, this.paths.integrationBranch);
        this.emit({ t: 'override', kind: 'manual_complete', node: nodeId, sha: isTest ? sha : null, note: `completed manually via port ${port}` });
        this.killShell(nodeId);
        this.emit({
          t: 'node_completed',
          node: nodeId,
          iter: n.iter,
          generation: n.activeGen ?? this.core.state.generation,
          status: port === 'error' ? 'error' : 'ok',
          verdicts: port === 'error' ? [] : [port],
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
        if (![...this.core.state.holds.values()].some((h) => h.reason === 'base_moved')) throw new Error('the base branch has not moved');
        const sha = await revParse(this.paths.repo, `refs/heads/${this.meta().base_branch}`);
        if (!sha) throw new Error(`cannot resolve ${this.meta().base_branch}`);
        this.emit({ t: 'base_rebased', sha, reason: 'reintegrate' });
        for (const h of [...this.core.state.holds.values()]) if (h.reason === 'base_moved') this.emit({ t: 'hold_cleared', id: h.id, action: 'reintegrate' });
        // Cancel anything running on the old integration (test / land), then re-run the earliest
        // integration step that already ran; nodes before it will merge onto the new base anyway.
        const order = this.core.graph.forwardTopo().order;
        const integ = order.filter((id) => {
          const d = this.core.def(id);
          return d.type === 'shell' && d.cwd === 'integration';
        });
        const first = integ.find((id) => this.core.node(id).completed || this.core.node(id).phase === 'active');
        // Only what runs on the old integration (forward of it, on_exhausted routes included) is redone;
        // parallel branches go on. With nothing of it in progress (e.g. a loop body's integrate from an
        // earlier round), the next integration merges onto the new base anyway: re-running it would fire
        // its back-edge and supersede the current round.
        const downstream = first ? new Set([...this.core.graph.forwardReach(first)].filter((id) => id !== first)) : new Set<string>();
        const inProgress = !!first && (this.core.node(first).phase === 'active' || [...downstream].some((id) => this.core.node(id).phase === 'active'));
        if (first && inProgress) {
          for (const id of order) {
            if (!downstream.has(id) || id === first) continue;
            const x = this.core.node(id);
            if (x.phase !== 'active') continue;
            this.killShell(id);
            this.emit({ t: 'node_cancelled', node: id, iter: x.iter, reason: 'reintegrate' });
          }
          this.killShell(first);
          this.emit({ t: 'node_reactivate', node: first, reason: 'retry' });
        }
        break;
      }
      case 'rebind': {
        if (def.type !== 'agent' || !this.isAttach(def)) throw new Error('rebind applies to attach nodes');
        if (!opts.block_id) throw new Error('rebind needs a block id');
        const slot = this.slotOf(def);
        if (!(await this.rex.blockExists(opts.block_id).catch(() => false))) throw new Error(`pane ${opts.block_id} does not exist`);
        const fg = (await this.rex.process(opts.block_id)).foreground;
        if (!fg || isShellName(fg.name)) throw new Error(`pane ${opts.block_id} has no agent running (foreground: ${fg?.name ?? 'none'})`);
        this.emit({ t: 'slot_bound', slot, block_id: opts.block_id });
        // Every node of this slot follows the new pane; undelivered work is re-sent there.
        for (const d of this.wf.nodes) {
          if (d.type !== 'agent' || !this.isAttach(d) || this.slotOf(d) !== slot) continue;
          for (const h of [...this.core.state.holds.values()]) if (h.node === d.id) this.emit({ t: 'hold_cleared', id: h.id, action: 'rebind' });
          const x = this.core.node(d.id);
          if (x.phase === 'active' && x.send !== 'done') {
            fs.rmSync(path.join(this.paths.iterDir(d.id, x.iter), '.delivery'), { force: true });
            if (x.send === 'intent') this.emit({ t: 'send_failed', node: d.id, iter: x.iter, error: 'rebound before delivery was confirmed' });
          }
        }
        break;
      }
    }
    void this.kick();
    return `${action} ${nodeId}`;
  }

  /** Commit uncommitted edits of a checkout onto its branch (copy_untracked excluded); returns HEAD. */
  private async commitDirty(dir: string, nodeId: string, iter: number): Promise<string> {
    const head = await headSha(dir);
    const exclude = this.wf.workspace_setup.copy_untracked;
    // Tracked edits only: untracked files (test reports, caches) must not ride into the branch that lands.
    const untracked = (await gitOut(dir, ['ls-files', '-z', '--others', '--exclude-standard']).catch(() => '')).split('\0').filter((f) => f && !exclude.includes(f));
    if (untracked.length) this.warn([`${nodeId}: untracked files in the integration checkout are not part of the tested commit: ${untracked.slice(0, 5).join(', ')}${untracked.length > 5 ? ', …' : ''}`]);
    if ((await workingTree(dir, exclude, true)) === (await gitOut(dir, ['rev-parse', 'HEAD^{tree}']))) return head;
    const sha = await snapshot(dir, `${this.paths.snapRef(nodeId, iter)}-pre`, `rex-wf ${this.runId}: uncommitted changes before ${nodeId} (iter ${iter})`, exclude, true);
    await git(dir, ['reset', '-q', sha]);
    return sha;
  }

  /** Kill the running command of a shell node's current iteration, if any. */
  private killShell(nodeId: string): void {
    const n = this.core.node(nodeId);
    if (n.phase !== 'active' || n.shell !== 'started') return;
    const pid = this.shells.get(`${nodeId}:${n.iter}`) ?? n.shellPid;
    if (pid) killGroup(pid);
  }

  // ---------------------------------------------------------------------------
  // Rex session & end of run
  // ---------------------------------------------------------------------------

  private async ensureSession(): Promise<void> {
    const s = this.core.state;
    if (s.rexSession) return;
    const meta = this.meta();
    const r = await this.rex.createSession(`${this.wf.name} ${this.runId}`, { label: 'workflow', layout: this.canvasLayout() }, `${this.keyBase}:session`);
    this.emit({ t: 'rex_session', session_id: r.session_id, canvas_block: r.block_ids[0] ?? null });
    updateRunsIndex((runs) => {
      const e = runs[this.runId];
      if (e) e.rex_session = r.session_id;
    });
  }

  private canvasLayout() {
    const env: Record<string, string> = { REX_WF_RUN: this.runId, REX_WF_RUN_REPO: this.paths.repo };
    const server = this.rex.server ?? process.env.REX_SERVER;
    if (server) env.REX_SERVER = server;
    for (const k of ['REX_WF_STATE_DIR', 'REX_WF_REX_SERVER']) if (process.env[k]) env[k] = process.env[k]!;
    // After `q` the pane drops to a login shell, so the engine can relaunch the canvas in place.
    const argv = ['/bin/sh', '-c', '"$0" canvas --run "$1"; exec "${SHELL:-/bin/zsh}" -l', this.meta().bin, this.runId];
    return shellBlock({ label: 'rex-wf canvas', argv, cwd: this.paths.repo, env, keepOpen: true });
  }

  private lastCanvasCheck = 0;

  /** Reopen the canvas (focus=false, first tab) when a gate or finished report needs it (ARCH §8). */
  private async ensureCanvas(): Promise<void> {
    const s = this.core.state;
    if (!s.rexSession || Date.now() - this.lastCanvasCheck < 3000) return;
    const reportDone = this.wf.nodes.some((n) => n.type === 'report' && this.core.node(n.id).phase === 'done');
    if (!this.core.pendingGates().length && !reportDone) return;
    this.lastCanvasCheck = Date.now();
    if (s.canvasBlock && (await this.rex.blockExists(s.canvasBlock).catch(() => true))) {
      // Pane still there: relaunch the canvas if the user quit it back to the shell prompt.
      try {
        const fg = (await this.rex.process(s.canvasBlock)).foreground;
        // Only an idle shell prompt (no children) may receive the command; never type into a live canvas.
        if (fg && isShellName(fg.name) && !descendants(await psSnapshot(), fg.pid).length) {
          await this.rex.sendSubmit(s.canvasBlock, `'${this.meta().bin}' canvas --run ${this.runId}`);
        }
      } catch {
        /* best effort */
      }
      return;
    }
    if (!(await this.rex.sessionExists(s.rexSession))) return;
    const n = this.reopenCount++;
    try {
      const w = await this.rex.newWindow(s.rexSession, { label: 'workflow', layout: this.canvasLayout(), focus: false, idempotencyKey: `${this.keyBase}:canvas:${s.eventCount}:${n}` });
      const view = await this.rex.view(s.rexSession).catch(() => null);
      const first = view?.windows?.[0]?.window_id ?? null;
      if (first && first !== w.window_id) await this.rex.moveWindowFirst(s.rexSession, w.window_id, first).catch(() => undefined);
      this.emit({ t: 'rex_session', session_id: s.rexSession, canvas_block: w.block_ids[0] ?? null });
    } catch (e) {
      this.say(`reopening canvas failed: ${(e as Error).message}`);
    }
  }

  private reopenCount = 0;

  private async finish(): Promise<void> {
    const s = this.core.state;
    if (!s.ended) {
      const outcome = s.endReached?.outcome ?? 'stopped';
      this.emit({ t: 'run_ended', outcome, end_node: s.endReached?.node ?? null });
    }
    writeFileAtomic(this.paths.summaryFile, this.summary());
    updateRunsIndex((runs) => {
      const e = runs[this.runId];
      if (e) e.status = 'ended';
    });
    this.say(`ended: ${s.ended?.outcome}`);
  }

  summary(): string {
    const s = this.core.state;
    const meta = s.meta!;
    const fmt = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);
    const tok = (n: number) => (n < 0 ? 'n/a' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const lines = [
      `# rex-wf run ${this.runId}`,
      '',
      `- workflow: ${meta.workflow_name}`,
      `- outcome: ${s.ended?.outcome ?? 'running'}${s.ended?.node ? ` (${s.ended.node})` : ''}`,
      `- base: ${meta.base_branch} @ ${meta.base_sha.slice(0, 10)}`,
      `- started: ${s.startedAt}`,
      `- ended: ${s.ended?.at ?? '-'}`,
      ...(s.startedAt && s.ended ? [`- duration: ${fmt(Date.parse(s.ended.at) - Date.parse(s.startedAt))}`] : []),
      ...(s.approvedSha ? [`- approved SHA: ${s.approvedSha}`] : []),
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
      const holds = [...s.holds.values()].filter((h) => h.node === def.id).map((h) => ({ id: h.id, reason: h.reason, detail: h.detail }));
      let status: string = n.phase;
      let detail: string | null = null;
      if (n.phase === 'active') {
        if (holds.length) status = 'needs you';
        else if (def.type === 'gate') status = 'waiting on you';
        else if (def.type === 'agent') {
          status = l?.status === 'blocked' ? 'needs you' : l?.status === 'quiet' ? 'quiet' : l?.status === 'done' || l?.status === 'idle' ? 'idle' : 'working';
          detail = l?.detail ?? null;
        } else status = 'working';
      } else if (queued.includes(def.id)) status = 'queued';
      else if (n.phase === 'done') status = n.completed?.status === 'error' ? 'error' : (n.completed?.verdicts.join(', ') ?? 'done');
      else if (n.phase === 'idle') status = n.history.length ? 'idle' : 'not reached';
      const lastUsage = n.history.at(-1)?.usage ?? null;
      return {
        id: def.id,
        type: def.type,
        status,
        iter: n.iter,
        label: def.label ?? def.id,
        provider: def.type === 'agent' ? (resolveAgent(def.agent, this.agents)?.provider ?? null) : null,
        block_id: n.blockId,
        session_id: n.sessionId,
        detail: detail ?? n.completed?.summary ?? null,
        holds,
        manual_ports: n.phase === 'active' ? this.core.manualPorts(def.id) : [],
        slot: def.type === 'agent' && this.isAttach(def) ? this.slotOf(def) : null,
        ...(def.type === 'gate'
          ? { choices: gateChoices(def).map((c) => ({ id: c.id, label: c.label, key: c.key, note: c.note, landing: this.core.graph.landingChoices(def).includes(c.id) })) }
          : {}),
        usage: lastUsage,
        ui: (def.ui as { x?: number; y?: number } | undefined) ?? null,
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
      edges: this.core.graph.edges.map((e) => ({ id: e.id, from: e.from, port: e.port, to: e.to, loop: e.loop, max: e.maxTraversals ?? null, traversals: s.traversals.get(e.id) ?? 0, on_exhausted: e.onExhausted ?? null })),
      holds: [...s.holds.values()].map((h) => ({ id: h.id, node: h.node, reason: h.reason, detail: h.detail })),
      warnings: [...this.warnings],
      paused: s.paused,
      overrides: s.overrides.map((o) => `${o.kind} ${o.node}${o.note ? `: ${o.note}` : ''}`),
      generation: s.generation,
    };
  }

  /** Viewer paths for a node's latest (or current) iteration. */
  private artifactsOf(id: string): { artifact: string | null; artifacts: string[] } {
    const n = this.core.node(id);
    const def = this.core.def(id);
    if (!n.iter) return { artifact: null, artifacts: [] };
    const dir = this.paths.iterDir(id, n.iter);
    const main =
      def.type === 'shell' ? ITER_FILES.shellLog : def.type === 'report' ? ITER_FILES.report : def.type === 'gate' ? (n.phase === 'active' ? 'gate.md' : ITER_FILES.feedback) : def.type === 'agent' ? ITER_FILES.output : null;
    const extra = [ITER_FILES.diff, ITER_FILES.prompt, 'gate.md'].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
    if (def.type === 'gate') for (const x of this.gateShowFiles(def)) if (fs.existsSync(x.file) && !extra.includes(x.file)) extra.push(x.file);
    const artifact = main ? path.join(dir, main) : null;
    return { artifact: artifact && fs.existsSync(artifact) ? artifact : null, artifacts: extra };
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

function pidAliveSafe(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Helpers for `rex-wf run`: freeze the workflow and log `run_started` (no daemon needed). */
export async function createRun(o: {
  repo: string;
  runId: string;
  workflow: Workflow;
  agents: Record<string, AgentDefinition>;
  source: string | null;
  input: string;
  params: Record<string, string>;
  bindings: Record<string, string>;
  worktreesRoot: string;
}): Promise<RunPaths> {
  const paths = new RunPaths(o.repo, o.runId, o.worktreesRoot);
  if (fs.existsSync(paths.runDir)) throw new Error(`run ${o.runId} already exists`);
  fs.mkdirSync(paths.engineDir, { recursive: true });
  fs.mkdirSync(paths.contextDir, { recursive: true });
  const baseBranch = (await currentBranch(o.repo)) ?? 'HEAD';
  const baseSha = await headSha(o.repo);
  const frozen = { workflow: o.workflow, agents: o.agents, source: o.source, source_sha256: o.source ? sha256(fs.readFileSync(o.source)) : null };
  writeJsonAtomic(paths.frozenWorkflow, frozen);
  writeJsonAtomic(paths.bindingsFile, o.bindings);
  const log = EventLog.open(paths.eventsFile);
  log.append({
    t: 'run_started',
    run_id: o.runId,
    workflow_name: o.workflow.name,
    repo: o.repo,
    base_branch: baseBranch,
    base_sha: baseSha,
    input: o.input,
    params: { ...o.workflow.params, ...o.params },
    bindings: o.bindings,
    rex_session: null,
    worktrees_root: o.worktreesRoot,
    workflow_sha256: sha256(JSON.stringify(o.workflow)),
    bin: binPath(),
  });
  log.close();
  updateRunsIndex((runs) => {
    runs[o.runId] = { run_id: o.runId, repo: o.repo, workflow: o.workflow.name, status: 'active', started_at: nowIso(), rex_session: null, worktrees_root: o.worktreesRoot };
  });
  return paths;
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
