/**
 * Per-user rex-wf daemon (ARCHITECTURE §4.1): one process, one 0600 Unix socket, many runs.
 * Holds `daemon.pid` with an exclusive lock for its lifetime, replays every active run from
 * `runs.json` on start, and reconciles each run on events (Rex event stream, nodes-dir watch,
 * shell exits, IPC) plus a periodic tick. All state lives on disk; the daemon can be killed at any time.
 */
import fs from 'node:fs';
import net from 'node:net';
import { type IpcMethod, type IpcMethods, PROTOCOL_VERSION, type RunSnapshot } from '../schema/ipc.ts';
import { tryLock } from './fsutil.ts';
import { daemonPidFile, daemonSocket, stateDir } from './paths.ts';
import { RunHost, type Timing } from './reconciler.ts';
import { RexClient, RexEventStream } from './rexClient.ts';
import { readRunsIndex } from './runsIndex.ts';

const VERSION = '0.1.0';

export interface DaemonOptions {
  tickMs?: number;
  idleExitMs?: number;
  timing?: Partial<Timing>;
}

type Sub = { sock: net.Socket; runId: string | null };

export class Daemon {
  private hosts = new Map<string, RunHost>();
  private server: net.Server | null = null;
  private rex = new RexClient();
  private events: RexEventStream;
  private watchers = new Map<string, fs.FSWatcher>();
  private subs = new Set<Sub>();
  private tick: NodeJS.Timeout | null = null;
  private lastBusy = Date.now();
  private readonly opts: DaemonOptions;

  constructor(opts: DaemonOptions = {}) {
    this.opts = opts;
    this.events = new RexEventStream(this.rex, (e) => {
      for (const h of this.hosts.values()) {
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
    for (const [id, e] of Object.entries(readRunsIndex())) {
      if (e.status === 'active') this.attach(e.repo, id);
    }
    this.events.start();
    this.tick = setInterval(() => this.onTick(), this.opts.tickMs ?? 2000);
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => this.shutdown());
    return true;
  }

  private attach(repo: string, runId: string): RunHost | null {
    const existing = this.hosts.get(runId);
    if (existing) return existing;
    let host: RunHost;
    try {
      host = RunHost.open(repo, runId, {
        rex: this.rex,
        log: (m) => this.log(m),
        timing: this.opts.timing,
        onUpdate: (snap) => this.broadcast(snap),
      });
    } catch (e) {
      this.log(`cannot open run ${runId}: ${(e as Error).message}`);
      return null;
    }
    this.hosts.set(runId, host);
    this.events.sessions.clear();
    for (const h of this.hosts.values()) if (h.core.state.rexSession) this.events.sessions.add(h.core.state.rexSession);
    try {
      fs.mkdirSync(host.paths.nodesDir, { recursive: true });
      const w = fs.watch(host.paths.nodesDir, { recursive: true }, (_ev, file) => {
        if (file && /result\.json$/.test(String(file))) void host.kick();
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
      if (h.ended) {
        this.watchers.get(id)?.close();
        this.watchers.delete(id);
        this.hosts.delete(id);
        continue;
      }
      void h.kick();
      if (h.core.state.rexSession) this.events.sessions.add(h.core.state.rexSession);
    }
    if (this.hosts.size || this.subs.size) this.lastBusy = Date.now();
    const idle = this.opts.idleExitMs ?? 10 * 60_000;
    if (idle > 0 && Date.now() - this.lastBusy > idle) {
      this.log('idle; exiting');
      this.shutdown();
    }
  }

  private broadcast(snap: RunSnapshot): void {
    const line = JSON.stringify({ event: 'run_update', run_id: snap.run_id, snapshot: snap }) + '\n';
    for (const s of this.subs) if (!s.runId || s.runId === snap.run_id) s.sock.write(line);
  }

  private onConnection(sock: net.Socket): void {
    sock.setEncoding('utf8');
    let buf = '';
    let sub: Sub | null = null;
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
        this.handle(req.method, req.params as never, sock, (s) => (sub = s))
          .then((result) => sock.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n'))
          .catch((e: Error) => sock.write(JSON.stringify({ id: req.id, ok: false, error: e.message }) + '\n'));
      }
    });
    sock.on('close', () => {
      if (sub) this.subs.delete(sub);
    });
    sock.on('error', () => {
      /* closed */
    });
  }

  private host(runId: string): RunHost {
    let h = this.hosts.get(runId);
    if (!h) {
      const e = readRunsIndex()[runId];
      if (e) h = this.attach(e.repo, runId) ?? undefined;
    }
    if (!h) throw new Error(`unknown run "${runId}"`);
    return h;
  }

  private async handle<M extends IpcMethod>(method: M, params: IpcMethods[M]['params'], sock: net.Socket, setSub: (s: Sub) => void): Promise<unknown> {
    this.lastBusy = Date.now();
    switch (method) {
      case 'hello':
        return { protocol: PROTOCOL_VERSION, pid: process.pid, version: VERSION };
      case 'wake': {
        const p = params as IpcMethods['wake']['params'];
        if (p.run_id) {
          const e = readRunsIndex()[p.run_id];
          if (e && e.status === 'active') void this.attach(e.repo, p.run_id)?.kick();
        } else for (const h of this.hosts.values()) void h.kick();
        return { ok: true };
      }
      case 'start_run': {
        const p = params as IpcMethods['start_run']['params'];
        const h = this.attach(p.repo, p.run_id);
        if (!h) throw new Error(`cannot start run ${p.run_id}`);
        await h.kick();
        return { ok: true };
      }
      case 'status': {
        const p = params as IpcMethods['status']['params'];
        const runs: RunSnapshot[] = [];
        if (p.run_id) runs.push(this.host(p.run_id).snapshot());
        else {
          for (const h of this.hosts.values()) if (!p.repo || h.paths.repo === p.repo) runs.push(h.snapshot());
        }
        return { runs };
      }
      case 'pause':
        this.host((params as { run_id: string }).run_id).pause();
        return { ok: true };
      case 'resume':
        this.host((params as { run_id: string }).run_id).resume();
        return { ok: true };
      case 'stop':
        await this.host((params as { run_id: string }).run_id).stop();
        return { ok: true };
      case 'gate_decide': {
        const p = params as IpcMethods['gate_decide']['params'];
        return this.host(p.run_id).gateDecide(p.node, p.iter, p.choice, p.note ?? null, p.confirm_sha ?? null);
      }
      case 'recover': {
        const p = params as IpcMethods['recover']['params'];
        const detail = await this.host(p.run_id).recover(p.node, p.action, { port: p.port, hold: p.hold, block_id: p.block_id });
        return { ok: true, detail };
      }
      case 'subscribe': {
        const p = params as IpcMethods['subscribe']['params'];
        const s: Sub = { sock, runId: p.run_id ?? null };
        this.subs.add(s);
        setSub(s);
        if (p.run_id) {
          const h = this.host(p.run_id);
          setImmediate(() => this.broadcast(h.snapshot()));
        }
        return { ok: true };
      }
      case 'shutdown':
        setImmediate(() => this.shutdown());
        return { ok: true };
    }
    throw new Error(`unknown method ${String(method)}`);
  }

  shutdown(): void {
    this.events.stop();
    if (this.tick) clearInterval(this.tick);
    for (const w of this.watchers.values()) w.close();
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
