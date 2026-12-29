/**
 * Per-user rex-wf daemon (ARCHITECTURE §4.1): one process, one 0600 Unix socket, many runs.
 * Holds `daemon.pid` with an exclusive lock for its lifetime, replays every active run from
 * `runs.json` on start, and reconciles each run on events (Rex event stream, nodes-dir watch,
 * shell exits, IPC) plus a periodic tick. All state lives on disk; the daemon can be killed at any time.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { attentionNode } from '../schema/attention.ts';
import { type CanvasFocus, type CanvasFocusEvent, type CanvasFocusResult, DAEMON_FEATURES, type IpcEvent, type IpcMethod, type IpcMethods, PROTOCOL_VERSION, type RunSnapshot, type RunTarget } from '../schema/ipc.ts';
import { tryLock } from './fsutil.ts';
import { hooksUnsettled } from './hooks.ts';
import { Notifier, type NotifySender } from './notify.ts';
import { ITER_FILES, daemonLogFile, daemonPidFile, daemonSocket, stateDir } from './paths.ts';
import { BlockPresentationHost } from './presentationHost.ts';
import { RunHost, type Timing } from './reconciler.ts';
import { RexClient, RexEventStream } from './rexClient.ts';
import { entryPaths, indexedRunRepo, readRunsIndex, sameDir } from './runsIndex.ts';
import { APP_VERSION, buildId } from '../version.ts';

export interface DaemonOptions {
  tickMs?: number;
  idleExitMs?: number;
  timing?: Partial<Timing>;
  /** How long `start_run` waits for the Rex session when RunHost has no `ready()` (default 60 s). */
  startTimeoutMs?: number;
  /** Sends macOS notifications and sounds (tests pass their own; the default runs osascript / afplay). */
  notify?: NotifySender;
  /** Pause before the first automatic retry of a notification hook (each later one is twice as long). */
  hookRetryMs?: number;
}

/** How long the notifications of ended runs may keep an otherwise idle daemon. What is left then waits on disk. */
const HOOKS_KEEP_MS = 10 * 60_000;
/** How long an exit waits for notifications that are being sent. */
const HOOKS_DRAIN_MS = 3000;

/** After a restart of the daemon, open canvases come back by themselves within this time (their heartbeat is 5 s). */
const RECONNECT_MS = 8000;
/** How long a client that found no canvas may take to open one. Each time it asks again starts this anew. */
const OPENING_MS = 5000;
/** How long `canvas_focus` waits for a canvas that the engine itself is opening. */
const COMING_MS = 3000;

type Sub = {
  sock: net.Socket;
  runId: string | null;
  canvasId?: string;
  pending: Map<number, (selected: boolean) => void>;
};

/**
 * Optional RunHost lifecycle hooks, called only when present so this file does not depend on the
 * exact RunHost version: `ready()` resolves once the run's Rex session exists (rejecting with Rex's
 * error), `dispose()` releases the host's event-log descriptor.
 */
type HostLifecycle = { ready?: () => Promise<void>; dispose?: () => void; isCurrent?: () => boolean };

function disposeHost(h: RunHost): void {
  const dispose = (h as RunHost & HostLifecycle).dispose;
  if (typeof dispose === 'function') dispose.call(h);
}

/** The host's run folder was deleted (and maybe recreated for a new run with the same id). */
function isStale(h: RunHost): boolean {
  const current = (h as RunHost & HostLifecycle).isCurrent;
  return typeof current === 'function' && !current.call(h);
}

/** Whether `h` is another run than the one that a client saw. When a run began is what its log says first, not when runs.json reserved its id. */
function isOther(h: RunHost, seen: { expected_repo?: string | null; expected_started_at?: string | null }): boolean {
  return (!!seen.expected_repo && !sameDir(seen.expected_repo, h.paths.repo)) || (!!seen.expected_started_at && seen.expected_started_at !== h.core.state.startedAt);
}

/** What changes a run, or this process. Whoever sends it first has to say `hello` with this very protocol: one that speaks another may mean something else by it. */
const CHANGES: ReadonlySet<IpcMethod> = new Set<IpcMethod>(['start_run', 'pause', 'resume', 'stop', 'gate_decide', 'recover', 'signal', 'hook_retry', 'shutdown']);

export class Daemon {
  private hosts = new Map<string, RunHost>();
  private server: net.Server | null = null;
  private rex = new RexClient();
  private events: RexEventStream;
  private watchers = new Map<string, fs.FSWatcher>();
  private subs = new Map<net.Socket, Sub>();
  private nextFocus = 1;
  private startedAt = -Infinity;
  /** Runs for which a client is opening a canvas, and until when that counts (ms). */
  private readonly opening = new Map<string, number>();
  private tick: NodeJS.Timeout | null = null;
  private lastBusy = Date.now();
  /** Ended runs that are kept until their notifications are sent, and since when (ms). */
  private readonly telling = new Map<RunHost, number>();
  private stopping = false;
  private readonly opts: DaemonOptions;
  private readonly notifier: Notifier;
  /** Of the code that this process runs, which the checkout may be past by the time somebody asks. */
  private readonly build = buildId();

  constructor(opts: DaemonOptions = {}) {
    this.opts = opts;
    this.notifier = new Notifier({ ...(opts.notify ? { send: opts.notify } : {}), log: (m) => this.log(m) });
    this.events = new RexEventStream(this.rex, (e) => {
      for (const h of this.hosts.values()) {
        if (isStale(h)) continue; // its run folder is gone: the next tick evicts it, never reconcile into it
        if (e.session_id && e.session_id === h.core.state.rexSession) void h.kick();
        else if (e.block_id && h.blockIds().has(e.block_id)) void h.kick();
      }
    });
  }

  log(msg: string): void {
    process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
  }

  async start(): Promise<boolean> {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const lock = tryLock(daemonPidFile());
    if (lock === null) {
      this.log('another daemon holds the lock; exiting');
      return false;
    }
    const sock = daemonSocket();
    fs.rmSync(sock, { force: true });
    this.server = net.createServer((s) => this.onConnection(s));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(sock, () => resolve());
    });
    fs.chmodSync(sock, 0o600);
    this.log(`daemon ${process.pid} listening on ${sock}`);
    this.startedAt = Date.now();
    for (const [id, e] of Object.entries(readRunsIndex())) {
      try {
        // One that ended is taken up again only for what its hooks were not told yet.
        if (e.status !== 'active' && !hooksUnsettled(entryPaths(e).hookDeliveriesFile, id)) continue;
        this.attach(e.repo, id);
      } catch (err) {
        this.log(`cannot replay run ${id}: ${(err as Error).message}`);
      }
    }
    this.events.start();
    this.tick = setInterval(() => this.onTick(), this.opts.tickMs ?? 2000);
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => this.shutdown());
    return true;
  }

  /**
   * The host of `runId`, opened if needed. Run ids are unique per user (runs.json is the registry),
   * so a request naming another repo than the one that owns the id is refused, never served by the
   * other repo's host.
   */
  private attach(repo: string, runId: string): RunHost | null {
    let existing = this.hosts.get(runId);
    if (existing && isStale(existing)) {
      // Its run folder is gone: never serve (or keep reconciling) a host whose log is unlinked.
      this.evict(runId, existing);
      existing = undefined;
    }
    if (existing && sameDir(existing.paths.repo, repo)) return existing;
    if (existing) {
      // The id moved to another repo only if this host's run folder was deleted (runsIndex.reserveRunId).
      if (fs.existsSync(existing.paths.runDir)) throw new Error(`run id "${runId}" belongs to ${existing.paths.repo}, not ${repo}`);
      this.evict(runId, existing);
    }
    const owner = indexedRunRepo(runId);
    if (owner && !sameDir(owner, repo)) throw new Error(`run id "${runId}" belongs to ${owner}, not ${repo}`);
    let host: RunHost;
    try {
      host = RunHost.open(repo, runId, {
        rex: this.rex,
        presentation: new BlockPresentationHost({ rex: this.rex, navigate: (p) => this.focusCanvas(p), log: (m) => this.log(m) }),
        log: (m) => this.log(m),
        timing: this.opts.timing,
        hasCanvas: (except) => this.hasCanvas(runId, except),
        hooks: { ...(this.opts.hookRetryMs === undefined ? {} : { retryMs: this.opts.hookRetryMs }) },
        onUpdate: (snap) => {
          if (isStale(host)) return; // clients were told, or will be, that it is gone
          this.broadcast(snap);
          this.notifier.update(host.paths.engineDir, snap);
        },
      });
    } catch (e) {
      this.log(`cannot open run ${runId}: ${(e as Error).message}`);
      return null;
    }
    this.hosts.set(runId, host);
    if (!host.ended) this.notifier.follow(host.paths.engineDir);
    this.events.sessions.clear();
    for (const h of this.hosts.values()) if (h.core.state.rexSession) this.events.sessions.add(h.core.state.rexSession);
    try {
      fs.mkdirSync(host.paths.nodesDir, { recursive: true });
      const w = fs.watch(host.paths.nodesDir, { recursive: true }, (_ev, file) => {
        if (file && path.basename(String(file)) === ITER_FILES.result) void host.kick();
      });
      w.on('error', () => this.watchers.delete(runId));
      this.watchers.set(runId, w);
    } catch {
      /* polling tick covers it */
    }
    this.log(`attached run ${runId} (${repo})`);
    void host.kick();
    return host;
  }

  private onTick(): void {
    for (const [id, h] of this.hosts) {
      if (isStale(h) || (h.ended && !h.hooksBusy)) {
        this.evict(id, h);
        continue;
      }
      if (h.ended) {
        if (!this.telling.has(h)) this.telling.set(h, Date.now());
        continue;
      }
      void h.kick();
      if (h.core.state.rexSession) this.events.sessions.add(h.core.state.rexSession);
    }
    const wanted = (h: RunHost) => !h.ended || Date.now() - (this.telling.get(h) ?? Date.now()) < HOOKS_KEEP_MS;
    if ([...this.hosts.values()].some(wanted) || this.subs.size) this.lastBusy = Date.now();
    const idle = this.opts.idleExitMs ?? 10 * 60_000;
    if (idle > 0 && Date.now() - this.lastBusy > idle) {
      this.log('idle; exiting');
      this.shutdown();
    }
  }

  /** Stop a run that failed to start and drop its host. */
  private async abandon(id: string, h: RunHost): Promise<void> {
    try {
      await h.stop();
    } catch (err) {
      this.log(`stopping run ${id} after a failed start: ${(err as Error).message}`);
    }
    if (this.hosts.get(id) === h) this.evict(id, h);
  }

  private evict(id: string, h: RunHost): void {
    this.opening.delete(id);
    if (isStale(h)) this.publish({ event: 'run_removed', run_id: id });
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    this.hosts.delete(id);
    this.telling.delete(h);
    if (h.paths) this.notifier.forget(h.paths.engineDir);
    disposeHost(h);
  }

  /**
   * Resolve once the run is really started: its Rex session exists (or the run already ended).
   * `kick()` cannot tell us: it returns at once while another pass (attach's) is running, and it
   * logs reconcile errors instead of throwing them.
   */
  private async awaitStarted(h: RunHost): Promise<void> {
    const ready = (h as RunHost & HostLifecycle).ready;
    if (typeof ready === 'function') {
      await ready.call(h);
      return;
    }
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 60_000);
    for (;;) {
      await h.kick();
      if (h.ended || h.core.state.rexSession) return;
      if (Date.now() > deadline) throw new Error(`run ${h.runId}: the Rex session could not be created (see ${daemonLogFile()})`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  private broadcast(snap: RunSnapshot): void {
    this.publish({ event: 'run_update', run_id: snap.run_id, snapshot: snap });
  }

  private publish(e: Extract<IpcEvent, { event: 'run_update' | 'run_removed' }>): void {
    const line = JSON.stringify(e) + '\n';
    for (const s of this.subs.values()) if (!s.runId || s.runId === e.run_id) s.sock.write(line);
  }

  private canvases(runId: string | undefined, canvasId?: string): Sub[] {
    return [...this.subs.values()].filter((s) => s.runId && s.canvasId && s.sock.writable && (!canvasId || s.canvasId === canvasId) && (!runId || s.runId === runId));
  }

  /** Some canvas shows the run, or is about to: the engine need not open another one. */
  private hasCanvas(runId: string, except?: string): boolean {
    const now = Date.now();
    return now - this.startedAt < RECONNECT_MS || (this.opening.get(runId) ?? 0) > now || this.canvases(runId).some((s) => s.canvasId !== except);
  }

  private onConnection(sock: net.Socket): void {
    sock.setEncoding('utf8');
    let buf = '';
    /** What it said it speaks, in its latest hello. */
    let speaks: unknown;
    const ask = async (method: IpcMethod, params: never): Promise<unknown> => {
      if (method === 'hello') speaks = (params as IpcMethods['hello']['params'] | undefined)?.protocol;
      else if (CHANGES.has(method) && speaks !== PROTOCOL_VERSION) {
        throw new Error(`${method} was refused, and nothing was done: ${speaks === undefined ? 'this connection did not say hello first' : `this connection speaks protocol ${String(speaks)}`}, and this rex-wf daemon needs protocol ${PROTOCOL_VERSION}`);
      }
      return this.handle(method, params, sock);
    };
    sock.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req: { id: number; method: IpcMethod; params: unknown };
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        ask(req.method, req.params as never)
          .then((result) => sock.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n'))
          .catch((e: Error) => sock.write(JSON.stringify({ id: req.id, ok: false, error: e.message }) + '\n'));
      }
    });
    sock.on('close', () => {
      this.unsubscribe(sock);
    });
    sock.on('error', () => {
      /* closed */
    });
  }

  private host(runId: string): RunHost {
    let h = this.hosts.get(runId);
    if (h && isStale(h)) {
      this.evict(runId, h);
      h = undefined;
    }
    if (!h) {
      const repo = indexedRunRepo(runId);
      if (repo) h = this.attach(repo, runId) ?? undefined;
    }
    if (!h) throw new Error(`unknown run "${runId}"`);
    return h;
  }

  /**
   * The run that a control is meant for, and no other one that has its id by now. What a client leaves out is not taken
   * for "whatever run that is": it has to say.
   */
  private target(p: RunTarget): RunHost {
    if (!p.expected_repo || !p.expected_started_at) throw new Error(`which run "${p.run_id}" is meant was not said (expected_repo and expected_started_at): nothing was done`);
    const h = this.host(p.run_id);
    if (isOther(h, p)) throw new Error(`a different run now has the id ${p.run_id} (in ${h.paths.repo}, started at ${h.core.state.startedAt}): nothing was done`);
    return h;
  }

  private async handle<M extends IpcMethod>(method: M, params: IpcMethods[M]['params'], sock: net.Socket): Promise<unknown> {
    // A look at it is no work: who asks again and again whether it has gone would keep it from going.
    if (!(method === 'hello' && (params as IpcMethods['hello']['params'] | undefined)?.client === 'doctor')) this.lastBusy = Date.now();
    switch (method) {
      case 'hello':
        return { protocol: PROTOCOL_VERSION, pid: process.pid, version: APP_VERSION, build: this.build, features: [...DAEMON_FEATURES] };
      case 'wake': {
        const p = params as IpcMethods['wake']['params'];
        if (p.run_id) {
          const e = readRunsIndex()[p.run_id];
          const repo = indexedRunRepo(p.run_id);
          if (e && repo && e.status === 'active') void this.attach(repo, p.run_id)?.kick();
        } else for (const h of this.hosts.values()) void h.kick();
        return { ok: true };
      }
      case 'start_run': {
        const p = params as IpcMethods['start_run']['params'];
        const owner = indexedRunRepo(p.run_id);
        if (!owner) throw new Error(`run ${p.run_id} is not registered in runs.json`);
        if (!sameDir(owner, p.repo)) throw new Error(`run id "${p.run_id}" belongs to ${owner}, not ${p.repo}`);
        const h = this.attach(p.repo, p.run_id);
        if (!h) throw new Error(`cannot start run ${p.run_id} (see ${daemonLogFile()})`);
        if (isOther(h, p)) throw new Error(`a different run now has the id ${p.run_id} (it started at ${h.core.state.startedAt}): it was left alone`);
        try {
          await this.awaitStarted(h);
        } catch (e) {
          // The caller is told the start failed: the run must not linger as active and start on its own
          // later (every tick would retry the session). Stop it, so it is ended for every client.
          await this.abandon(p.run_id, h);
          throw new Error(`${(e as Error).message}; run ${p.run_id} was stopped`);
        }
        return { ok: true };
      }
      case 'status': {
        const p = params as IpcMethods['status']['params'];
        const runs: RunSnapshot[] = [];
        if (p.run_id) runs.push(this.host(p.run_id).snapshot());
        else {
          for (const h of this.hosts.values()) if (!isStale(h) && (!p.repo || h.paths.repo === p.repo)) runs.push(h.snapshot());
        }
        return { runs };
      }
      // From `target` to the first event nothing is waited for: it is that very run which is paused or stopped.
      case 'pause':
        this.target(params as RunTarget).pause();
        return { ok: true };
      case 'resume':
        this.target(params as RunTarget).resume();
        return { ok: true };
      case 'stop':
        await this.target(params as RunTarget).stop();
        return { ok: true };
      case 'gate_decide': {
        const p = params as IpcMethods['gate_decide']['params'];
        return this.target(p).gateDecide(p.node, p.iter, p.choice, p.note ?? null, { confirm_sha: p.confirm_sha ?? null, audit_version: p.audit_version ?? null, ack_untested: p.ack_untested ?? null });
      }
      case 'recover': {
        const p = params as IpcMethods['recover']['params'];
        // It asks again after everything that takes time (`pinned`).
        const detail = await this.target(p).recover(p.node, p.action, { port: p.port, hold: p.hold, block_id: p.block_id, expected_iter: p.expected_iter, expected_holds: p.expected_holds });
        return { ok: true, detail };
      }
      case 'signal': {
        const p = params as IpcMethods['signal']['params'];
        const h = this.host(p.run_id);
        const want = p.expected_started_at ?? null;
        if (want !== null && want !== h.core.state.startedAt) throw new Error(`a different run now has the id ${p.run_id} (it started at ${h.core.state.startedAt}, not ${want}): signal "${p.signal_id}" was refused`);
        return h.signal(p.node, p.iter, p.signal_id, p.data, p.summary ?? null); // `data: null` is no data left out: it is refused
      }
      case 'hook_retry': {
        const p = params as IpcMethods['hook_retry']['params'];
        return { ok: true, queued: await this.host(p.run_id).retryHooks({ delivery_id: p.delivery_id, all: p.all === true }) };
      }
      case 'canvas_focus':
        return this.focusCanvas(params as CanvasFocus);
      case 'canvas_focus_ack': {
        const { request_id, selected } = params as IpcMethods['canvas_focus_ack']['params'];
        this.subs.get(sock)?.pending.get(request_id)?.(selected === true);
        return { ok: true };
      }
      case 'subscribe': {
        const p = params as IpcMethods['subscribe']['params'];
        if (p.canvas_id !== undefined && (!p.run_id || typeof p.canvas_id !== 'string' || !p.canvas_id)) {
          throw new Error('a canvas subscription needs canvas_id and run_id');
        }
        const h = p.run_id ? this.host(p.run_id) : null;
        this.unsubscribe(sock);
        if (p.canvas_id) {
          for (const s of this.subs.values()) if (s.canvasId === p.canvas_id) this.unsubscribe(s.sock);
        }
        this.subs.set(sock, { sock, runId: p.run_id ?? null, canvasId: p.canvas_id, pending: new Map() });
        if (h) sock.write(JSON.stringify({ event: 'run_update', run_id: p.run_id, snapshot: h.snapshot() }) + '\n');
        return { ok: true };
      }
      case 'shutdown':
        setImmediate(() => this.shutdown());
        return { ok: true };
    }
    throw new Error(`unknown method ${String(method)}`);
  }

  private unsubscribe(sock: net.Socket): void {
    const sub = this.subs.get(sock);
    if (!sub) return;
    this.subs.delete(sock);
    for (const finish of sub.pending.values()) finish(false);
  }

  private async focusCanvas(p: CanvasFocus): Promise<CanvasFocusResult> {
    if ((!p.run_id && !p.canvas_id) || typeof p.node_id !== 'string' || !p.node_id || !Number.isSafeInteger(p.iter) || p.iter < 1) {
      throw new Error('canvas_focus needs a run or canvas, a node, and a positive iteration');
    }
    let targets = this.canvases(p.run_id, p.canvas_id);
    // The engine is opening a canvas: it is the one to show this in, so do not let the client open another.
    const opener = p.run_id && !p.canvas_id ? this.hosts.get(p.run_id) : undefined;
    for (const end = Date.now() + COMING_MS; opener && !targets.length && Date.now() < end && opener.canvasComing?.() && !isStale(opener) && attentionNode(opener.snapshot(), p); ) {
      await new Promise((r) => setTimeout(r, 100));
      targets = this.canvases(p.run_id);
    }
    const runId = p.run_id ?? targets[0]?.runId;
    if (!runId) return { status: 'stale', handled: [] };
    // A missing run is a stale picker choice, distinct from an unreadable run.
    const host = this.hosts.get(runId);
    const h = host && !isStale(host) ? host : indexedRunRepo(runId) ? this.host(runId) : null;
    const snap = h?.snapshot() ?? null;
    const current = !!attentionNode(snap, p);
    // No canvas shows it, so whoever asked opens one, and asks again until that one answers.
    if (current && !targets.length) this.opening.set(runId, Date.now() + OPENING_MS);
    const request_id = this.nextFocus++;
    const handled = await Promise.all(targets.filter((s) => s.runId === runId).map(async (s) => {
      const canvas_id = s.canvasId!;
      const event: CanvasFocusEvent = {
        event: 'canvas_focus', request_id, canvas_id, run_id: runId,
        node_id: p.node_id, iter: p.iter, pending_gate: p.pending_gate, ...(p.any_state ? { any_state: true } : {}), snapshot: snap,
      };
      const selected = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          s.pending.delete(request_id);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 1200);
        s.pending.set(request_id, finish);
        s.sock.write(JSON.stringify(event) + '\n');
      });
      return selected ? canvas_id : null;
    }));
    return {
      status: current && h && !isStale(h) && attentionNode(h.snapshot(), p) ? 'current' : 'stale',
      handled: [...new Set(handled.filter((id) => id !== null))],
    };
  }

  shutdown(): void {
    if (this.stopping) return;
    this.stopping = true;
    if (this.tick) clearInterval(this.tick);
    const hooked = [...this.hosts.values()].filter((h) => h.hasHooks);
    if (!hooked.some((h) => h.hooksBusy)) return this.exit();
    const drain = (ms: number) => Promise.all(hooked.map((h) => h.drainHooks(ms).catch((e: Error) => this.log(`hooks of ${h.runId}: ${e.message}`))));
    // Until then it still answers: a client would find no other daemon while this one holds the lock. So any of
    // these runs may go on or end meanwhile; the second round writes down what those that were done first missed.
    void drain(HOOKS_DRAIN_MS).then(() => drain(0)).finally(() => this.exit());
  }

  private exit(): void {
    this.events.stop();
    for (const w of this.watchers.values()) w.close();
    for (const h of this.hosts.values()) disposeHost(h);
    this.server?.close();
    try {
      fs.rmSync(daemonSocket(), { force: true });
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(0), 50).unref();
  }
}

export async function runDaemon(opts: DaemonOptions = {}): Promise<void> {
  const env = process.env;
  const d = new Daemon({
    ...opts,
    tickMs: opts.tickMs ?? (env.REX_WF_TICK_MS ? Number(env.REX_WF_TICK_MS) : undefined),
    idleExitMs: opts.idleExitMs ?? (env.REX_WF_IDLE_EXIT_MS ? Number(env.REX_WF_IDLE_EXIT_MS) : undefined),
    timing: opts.timing ?? (env.REX_WF_TIMING ? (JSON.parse(env.REX_WF_TIMING) as Partial<Timing>) : undefined),
  });
  const ok = await d.start();
  if (!ok) process.exit(0);
}
