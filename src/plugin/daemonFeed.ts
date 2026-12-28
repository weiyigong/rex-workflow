/**
 * What the plugin knows of the rex-wf daemon: one connection for the whole process, however many blocks
 * are open, and none while there is no block. The daemon pushes every change (`subscribe`); a full
 * `status` is read once per connection, and when someone asks for a refresh.
 *
 * It can only look and navigate. The connection is wrapped so that nothing but READ_ONLY_METHODS can be
 * sent, and it never starts a daemon: when there is none it says so and keeps trying, slowly.
 */
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { type CanvasFocus, type CanvasFocusResult, type IpcEvent, type IpcMethod, type IpcMethods, PROTOCOL_VERSION, type RunSnapshot } from '../schema/ipc.ts';

export const READ_ONLY_METHODS = ['hello', 'status', 'subscribe', 'canvas_focus'] as const;
export type ReadOnlyMethod = (typeof READ_ONLY_METHODS)[number];

/** A daemon connection on which nothing but the methods `A` can be called. */
export interface LimitedDaemon<A extends IpcMethod> {
  call<M extends A>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number): Promise<IpcMethods[M]['result']>;
  onEvent(fn: (e: IpcEvent) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

/** One that cannot change a run. */
export type ReadOnlyDaemon = LimitedDaemon<ReadOnlyMethod>;

type Client = Pick<IpcClient, 'call' | 'onEvent' | 'onClose' | 'close'>;
export const readOnly = (c: Client): ReadOnlyDaemon => only(c, READ_ONLY_METHODS);

/** The client itself stays in this closure: no one who holds the result can reach it. */
export function only<A extends IpcMethod>(c: Client, methods: readonly A[]): LimitedDaemon<A> {
  return Object.freeze({
    call: <M extends A>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number) =>
      methods.includes(method) ? c.call(method, params, timeoutMs) : Promise.reject(new Error(`the plugin is read-only: ${String(method)} is not allowed`)),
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
/** The daemon may first wait for a canvas that it is opening. */
const FOCUS_MS = 8000;

/** Whether a pushed snapshot was made before one that was read. */
const isOlder = (push: RunSnapshot, read: RunSnapshot): boolean =>
  push.started_at === read.started_at && (push.generation < read.generation || (read.state === 'ended' && push.state !== 'ended'));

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
  /** How many blocks show a run also after it ended. The others are forgotten then. */
  private readonly pins = new Map<string, number>();
  /** What was pushed during each `status` call under way (null: removed). */
  private readonly inFlight = new Set<Map<string, RunSnapshot | null>>();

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

  /** Keep `runId` when it ends, until the returned function is called. */
  pin(runId: string): () => void {
    this.pins.set(runId, (this.pins.get(runId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const n = this.pins.get(runId)! - 1;
      if (n) return void this.pins.set(runId, n);
      this.pins.delete(runId);
      this.asked.delete(runId);
      if (this.runs.get(runId)?.state === 'ended') this.runs.delete(runId);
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
    const d = this.daemon;
    const read = await this.readStatus(d, { run_id: runId }).catch(() => null);
    const run = read?.runs[0];
    if (!run || d !== this.daemon || read.pushed.has(runId) || this.runs.has(runId)) return;
    this.put(run);
    this.changed();
  }

  async focus(p: CanvasFocus): Promise<CanvasFocusResult> {
    if (!this.daemon || this.link !== 'live') throw new Error('the rex-wf daemon is not running');
    return this.daemon.call('canvas_focus', p, FOCUS_MS);
  }

  private changed(): void {
    for (const fn of [...this.watchers]) fn();
  }

  /** `end` ends this pause, and never another one. */
  private pause(ms: number): { over: Promise<void>; end: () => void } {
    let end = () => {};
    const over = new Promise<void>((resolve) => {
      const t = setTimeout(() => end(), ms);
      end = () => {
        clearTimeout(t);
        if (this.wake === end) this.wake = null;
        resolve();
      };
    });
    this.wake = end;
    return { over, end };
  }

  private put(run: RunSnapshot): void {
    if (run.state === 'ended' && !this.pins.has(run.run_id)) this.runs.delete(run.run_id);
    else this.runs.set(run.run_id, run);
  }

  /**
   * The answer to `status`, and what was pushed since it was asked. A push can come in the same chunk as
   * the answer, and is then handled before whoever awaits the answer goes on.
   */
  private async readStatus(d: ReadOnlyDaemon, params: IpcMethods['status']['params']): Promise<{ runs: RunSnapshot[]; pushed: Map<string, RunSnapshot | null> }> {
    const pushed = new Map<string, RunSnapshot | null>();
    this.inFlight.add(pushed);
    try {
      return { runs: (await d.call('status', params, CALL_MS)).runs, pushed };
    } finally {
      this.inFlight.delete(pushed);
    }
  }

  private async readAll(d: ReadOnlyDaemon): Promise<void> {
    const { runs, pushed } = await this.readStatus(d, {});
    if (d !== this.daemon) return;
    // The daemon forgets a run soon after it ended. A block that shows it does not.
    const kept = [...this.runs.values()].filter((r) => r.state === 'ended');
    this.runs.clear();
    this.asked.clear();
    for (const r of [...kept, ...runs]) this.put(r);
    for (const [id, push] of pushed) {
      const read = runs.find((r) => r.run_id === id);
      if (!push) this.runs.delete(id);
      else if (!read || !isOlder(push, read)) this.put(push);
    }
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
      await this.pause(wait).over;
      wait = Math.min(this.o.retryMaxMs, wait * 2);
    }
  }

  /** Until the feed stops. Throws when the connection is lost. */
  private async follow(d: ReadOnlyDaemon, session: object, connected: () => void): Promise<void> {
    let lost = false;
    let beat = () => {};
    d.onClose(() => {
      lost = true;
      beat(); // only this connection's own wait: by now the feed may be waiting to retry
    });
    this.daemon = d;
    d.onEvent((e) => {
      if (d !== this.daemon) return;
      this.heard = this.seenAt = Date.now();
      if (e.event === 'run_update') this.put(e.snapshot);
      else if (e.event === 'run_removed') this.runs.delete(e.run_id);
      else return;
      for (const pushed of this.inFlight) pushed.set(e.run_id, e.event === 'run_update' ? e.snapshot : null);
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
      const rest = this.pause(Math.max(1, this.heard + this.o.heartbeatMs - Date.now()));
      beat = rest.end;
      await rest.over;
      if (lost || session !== this.session) break;
      if (Date.now() - this.heard < this.o.heartbeatMs) continue;
      await d.call('hello', { protocol: PROTOCOL_VERSION, client: 'plugin' }, CALL_MS);
      this.heard = this.seenAt = Date.now();
    }
    if (lost) throw new Error('daemon stopped');
  }
}
