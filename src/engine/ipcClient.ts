import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { type CanvasFocusEvent, type DaemonFeature, type IpcEvent, type IpcMethod, type IpcMethods, PROTOCOL_VERSION } from '../schema/ipc.ts';
import { daemonLogFile, daemonPidFile, daemonSocket, stateDir } from './paths.ts';

/** Absolute path of the `rex-wf` launcher (no spaces, so `Bash(<abs>/rex-wf done:*)` matches literally). */
export function binPath(): string {
  if (process.env.REX_WF_BIN) return process.env.REX_WF_BIN;
  return path.resolve(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
}

export class IpcClient {
  private sock: net.Socket;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners: ((e: IpcEvent) => void)[] = [];
  private closers: (() => void)[] = [];
  private closed = false;
  /** Who answered `hello`, and what it can do. */
  daemon: { pid: number; features: readonly string[] } = { pid: 0, features: [] };

  private constructor(sock: net.Socket) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => this.onData(d));
    sock.on('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('daemon connection closed'));
      this.pending.clear();
      for (const fn of this.closers) fn();
    });
    sock.on('error', () => {
      /* surfaced via close */
    });
  }

  static connect(socketPath = daemonSocket(), timeoutMs = 2000): Promise<IpcClient> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(socketPath);
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error('daemon connect timeout'));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(t);
        resolve(new IpcClient(sock));
      });
      sock.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; event?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event) {
        for (const l of this.listeners) l(msg as IpcEvent);
        continue;
      }
      const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!p) continue;
      this.pending.delete(msg.id!);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error ?? 'daemon error'));
    }
  }

  call<M extends IpcMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs = 30_000): Promise<IpcMethods[M]['result']> {
    if (this.closed) return Promise.reject(new Error('daemon connection closed'));
    const refusal = 'action' in params && params.action === 'rebind' ? attachRefusal(this.daemon) : null;
    if (refusal) return Promise.reject(refusal);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`daemon call ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v as IpcMethods[M]['result']);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.sock.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  onEvent(fn: (e: IpcEvent) => void): void {
    this.listeners.push(fn);
  }

  /** Called once the connection is gone, whoever ended it. */
  onClose(fn: () => void): void {
    if (this.closed) fn();
    else this.closers.push(fn);
  }

  subscribeCanvas(run_id: string, canvas_id: string, onUpdate: (snapshot: Extract<IpcEvent, { event: 'run_update' }>['snapshot']) => void, onFocus: (event: CanvasFocusEvent) => boolean): Promise<{ ok: true }> {
    this.onEvent((e) => {
      if (e.run_id !== run_id) return;
      if (e.event === 'run_update') onUpdate(e.snapshot);
      else if (e.event === 'canvas_focus' && e.canvas_id === canvas_id) {
        const selected = onFocus(e);
        void this.call('canvas_focus_ack', { request_id: e.request_id, selected }, 2000).catch(() => {});
      }
    });
    return this.call('subscribe', { run_id, canvas_id });
  }

  close(): void {
    this.sock.end();
  }
}

/** The running daemon speaks another protocol or lacks a feature (e.g. it predates an update of this checkout). */
export class DaemonVersionError extends Error {}

/**
 * What stops the daemon that says it has this `pid`. Null: that is none, or the daemon wrote down another one,
 * and so `hello` names a process that is not this daemon.
 */
export function stopCommand(pid: unknown): string | null {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  try {
    if (fs.readFileSync(daemonPidFile(), 'utf8').trim() !== String(pid)) return null;
  } catch {
    /* it is not written down */
  }
  return `kill ${pid}`;
}

/** How to replace a daemon without losing a run, as `doctor` says it. Goes after what is wrong with it. */
export function replaceDaemon(pid: unknown): string {
  const stop = stopCommand(pid);
  return `finish or stop its active runs with the rex-wf that started it first; only once no run is active: ${stop ? `${stop} (it restarts on demand)` : 'stop it as rex-wf doctor says (which process it is could not be verified)'}`;
}

/** Why no pane may be attached (launch, rebind) through this daemon: an older one types into a pane on any host. */
export function attachRefusal(daemon: IpcClient['daemon']): DaemonVersionError | null {
  const needs: DaemonFeature = 'same_host';
  if (daemon.features.includes(needs)) return null;
  return new DaemonVersionError(`rex-wf daemon is an older version that does not check a pane's host; ${replaceDaemon(daemon.pid)}`);
}

/** Connect and say hello; a daemon of another protocol is closed and refused (it holds the lock: no restart). */
async function helloDaemon(): Promise<IpcClient> {
  const c = await IpcClient.connect();
  let h: IpcMethods['hello']['result'];
  try {
    h = await c.call('hello', { protocol: PROTOCOL_VERSION, client: 'cli' });
  } catch (e) {
    c.close();
    throw e;
  }
  if (h.protocol !== PROTOCOL_VERSION) {
    c.close();
    const age = h.protocol < PROTOCOL_VERSION ? 'an older' : 'a newer';
    throw new DaemonVersionError(`rex-wf daemon is ${age} version (protocol ${h.protocol}, this rex-wf needs ${PROTOCOL_VERSION}); ${replaceDaemon(h.pid)}`);
  }
  c.daemon = { pid: h.pid, features: h.features ?? [] };
  return c;
}

/** Connect to the daemon, starting it in the background if needed (SPEC: every CLI command autostarts it). */
export async function connectDaemon(opts: { autostart?: boolean } = {}): Promise<IpcClient> {
  try {
    return await helloDaemon();
  } catch (e) {
    if (opts.autostart === false || e instanceof DaemonVersionError) throw e;
  }
  startDaemonProcess();
  let lastErr: unknown;
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      return await helloDaemon();
    } catch (e) {
      if (e instanceof DaemonVersionError) throw e;
      lastErr = e;
    }
  }
  throw new Error(`could not start rex-wf daemon (see ${daemonLogFile()}): ${(lastErr as Error)?.message}`);
}

/**
 * Daemon env: drop per-agent/per-pane variables so they never leak into shell nodes (M0-S8 env hygiene). Also
 * the results of steps (`WF_DATA_…`), which a daemon started from a step's command would hand on to other runs.
 */
export function daemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|ANTIGRAVITY_|CODEX_(THREAD|SESSION|SANDBOX|TOOL|CI)|REX_BLOCK$|REX_WF_(NODE|TICKET|RUN)$|WF_RESULT_FILE$|WF_DATA_)/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function startDaemonProcess(): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const log = fs.openSync(daemonLogFile(), 'a', 0o600);
  const entry = path.resolve(import.meta.dirname, '..', 'cli', 'index.ts');
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', entry, 'daemon'], {
    detached: true,
    stdio: ['ignore', log, log],
    env: daemonEnv(process.env),
    cwd: stateDir(),
  });
  child.unref();
  fs.closeSync(log);
}
