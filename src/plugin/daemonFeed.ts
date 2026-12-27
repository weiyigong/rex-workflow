/**
 * What the plugin knows of the rex-wf daemon: one connection for the whole process, however many blocks
 * are open, and none while there is no block. The daemon pushes every change (`subscribe`); a full
 * `status` is read once per connection, and when someone asks for a refresh.
 *
 * It can only look and navigate. The connection is wrapped so that nothing but READ_ONLY_METHODS can be
 * sent, and it never starts a daemon: when there is none it says so and keeps trying, slowly.
 */
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { type CanvasFocus, type CanvasFocusResult, type IpcEvent, type IpcMethods, PROTOCOL_VERSION, type RunSnapshot } from '../schema/ipc.ts';

export const READ_ONLY_METHODS = ['hello', 'status', 'subscribe', 'canvas_focus'] as const;
export type ReadOnlyMethod = (typeof READ_ONLY_METHODS)[number];

/** A daemon connection that cannot change a run. */
export interface ReadOnlyDaemon {
  call<M extends ReadOnlyMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number): Promise<IpcMethods[M]['result']>;
  onEvent(fn: (e: IpcEvent) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

/** The client itself stays in this closure: no one who holds the result can reach it. */
export function readOnly(c: Pick<IpcClient, 'call' | 'onEvent' | 'onClose' | 'close'>): ReadOnlyDaemon {
  return Object.freeze({
    call: <M extends ReadOnlyMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number) =>
      READ_ONLY_METHODS.includes(method) ? c.call(method, params, timeoutMs) : Promise.reject(new Error(`the plugin is read-only: ${String(method)} is not allowed`)),
    onEvent: (fn: (e: IpcEvent) => void) => c.onEvent(fn),
    onClose: (fn: () => void) => c.onClose(fn),
    close: () => c.close(),
  });
}

export type Link = 'connecting' | 'live' | 'offline';

export interface FeedOptions {
  connect?: () => Promise<ReadOnlyDaemon>;
  /** Wait before the first retry; it doubles up to `retryMaxMs`. */
  retryMs?: number;
  retryMaxMs?: number;
  /** A daemon that said nothing for this long is asked whether it is still there. */
  heartbeatMs?: number;
}

const CALL_MS = 5000;

export class DaemonFeed {
  link: Link = 'connecting';
  /** Why there is no connection, in a few words. */
  why = '';
  /** When the data was last known to be current (ms). */
  seenAt: number | null = null;
  readonly runs = new Map<string, RunSnapshot>();

  private readonly o: Required<FeedOptions>;
  private readonly watchers = new Set<() => void>();
  private daemon: ReadOnlyDaemon | null = null;
  /** Replaced whenever the feed starts or stops: a loop that finds another one ends. */
  private session: object | null = null;
  private wake: (() => void) | null = null;
  private heard = 0;
  /** Runs that this connection was already asked for by name. */
  private readonly asked = new Set<string>();

  constructor(o: FeedOptions = {}) {
    this.o = { connect: async () => readOnly(await connectDaemon({ autostart: false })), retryMs: 1000, retryMaxMs: 15_000, heartbeatMs: 20_000, ...o };
  }

  /** `fn` runs after every change. The first watcher connects and the last one to leave disconnects. */
  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    if (!this.session) void this.run((this.session = {}));
    return () => {
      if (!this.watchers.delete(fn) || this.watchers.size) return;
      this.session = null;
      this.daemon?.close();
      this.daemon = null;
      this.wake?.();
      this.runs.clear();
      this.link = 'connecting';
      this.seenAt = null;
    };
  }

  /** Read everything again. While offline: try to connect now instead of after the wait. */
  async refresh(): Promise<void> {
    if (!this.daemon || this.link !== 'live') return void this.wake?.();
    await this.readAll(this.daemon);
    this.changed();
  }

  /** A run that the daemon does not list, because it ended: read it once per connection. */
  async lookup(runId: string): Promise<void> {
    if (!this.daemon || this.link !== 'live' || this.runs.has(runId) || this.asked.has(runId)) return;
    this.asked.add(runId);
    const r = await this.daemon.call('status', { run_id: runId }, CALL_MS).catch(() => null);
    if (r?.runs[0] && !this.runs.has(runId)) {
      this.runs.set(runId, r.runs[0]);
      this.changed();
    }
  }

  async focus(p: CanvasFocus): Promise<CanvasFocusResult> {
    if (!this.daemon || this.link !== 'live') throw new Error('the rex-wf daemon is not running');
    return this.daemon.call('canvas_focus', p, CALL_MS);
  }

  private changed(): void {
    for (const fn of [...this.watchers]) fn();
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private async readAll(d: ReadOnlyDaemon): Promise<void> {
    const { runs } = await d.call('status', {}, CALL_MS);
    if (d !== this.daemon) return;
    this.runs.clear();
    this.asked.clear();
    for (const r of runs) this.runs.set(r.run_id, r);
    this.seenAt = Date.now();
  }

  private async run(session: object): Promise<void> {
    let wait = this.o.retryMs;
    while (session === this.session) {
      let d: ReadOnlyDaemon | null = null;
      try {
        d = await this.o.connect();
        if (session !== this.session) return d.close();
        await this.follow(d, session, () => (wait = this.o.retryMs));
      } catch (e) {
        if (session !== this.session) return;
        const err = e as NodeJS.ErrnoException;
        this.why = err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? 'daemon not running' : err.message.split('\n')[0]!;
      } finally {
        d?.close();
      }
      if (session !== this.session) return;
      this.daemon = null;
      this.link = 'offline';
      this.changed();
      await this.pause(wait);
      wait = Math.min(this.o.retryMaxMs, wait * 2);
    }
  }

  /** Until the feed stops. Throws when the connection is lost. */
  private async follow(d: ReadOnlyDaemon, session: object, connected: () => void): Promise<void> {
    let lost = false;
    d.onClose(() => {
      lost = true;
      this.wake?.();
    });
    this.daemon = d;
    d.onEvent((e) => {
      if (d !== this.daemon) return;
      this.heard = this.seenAt = Date.now();
      if (e.event !== 'run_update') return;
      this.runs.set(e.run_id, e.snapshot);
      if (this.link === 'live') this.changed();
    });
    await d.call('subscribe', {}, CALL_MS); // before `status`, so that no change falls between them
    await this.readAll(d);
    if (session !== this.session) return;
    this.link = 'live';
    this.why = '';
    connected();
    this.changed();
    this.heard = Date.now();
    while (!lost && session === this.session) {
      await this.pause(Math.max(1, this.heard + this.o.heartbeatMs - Date.now()));
      if (lost || session !== this.session) break;
      if (Date.now() - this.heard < this.o.heartbeatMs) continue;
      await d.call('hello', { protocol: PROTOCOL_VERSION, client: 'plugin' }, CALL_MS);
      this.heard = this.seenAt = Date.now();
    }
    if (lost) throw new Error('daemon stopped');
  }
}
