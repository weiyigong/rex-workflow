/**
 * Notification hooks of a run: a command or a web address that is told when a gate waits, a hold is raised or
 * the run ends.
 *
 * What is told comes from the event log alone (`RunCore.state.lifecycle`), so a replay finds the same again,
 * under the same ids. What became of it is kept apart, in `engine/hook-deliveries.json`: the log says what
 * the run did, and no replay may depend on how a chat server answered.
 *
 * A delivery is written down as `attempting` before anything is sent, and nothing is sent when that fails. So
 * after a crash each one either was never begun, and is sent, or may have arrived, and is `unknown`: sent
 * again only when somebody asks, or when its receiver knows a delivery id it has seen (`idempotent`). The
 * run never waits for any of this.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import { type HookDeliveryState, type HookDeliverySummary, type HooksSummary, MAX_HOOK_PROBLEMS } from '../schema/ipc.ts';
import { DEFAULT_IDEMPOTENCY_HEADER, HOOK_EVENTS, type NotificationHook, type Workflow, hookHeaderProblem, idempotencyHeaderProblem } from '../schema/workflow.ts';
import type { Lifecycle, RunCore } from './core.ts';
import { nowIso, writeFileAtomicAsync, writeJsonAtomic } from './fsutil.ts';
import { plainLine } from './shellLog.ts';
import { groupGone, killGroup } from './shellRunner.ts';

/** What a hook is given, as JSON: on stdin of a command, as the body of a request. */
export interface HookPayload extends Omit<Lifecycle, 'id' | 'seq'> {
  version: 1;
  /** The same whenever this notification is sent, however often. */
  delivery_id: string;
  transition_id: string;
  hook_id: string;
  run_id: string;
  workflow: string;
  repo: string;
  /** The name of `node` for people. */
  label?: string;
}

export interface HookIntent {
  hook: NotificationHook;
  payload: HookPayload;
}

/** One notification of one hook, as `hook-deliveries.json` has it. */
export interface HookDelivery {
  delivery_id: string;
  transition_id: string;
  hook_id: string;
  event: Lifecycle['event'];
  state: HookDeliveryState;
  /** How often it was begun, by itself or because somebody asked. */
  attempts: number;
  /** How many of those the engine made by itself after the first. */
  retries: number;
  /** The engine that began the last attempt. */
  owner_instance: string | null;
  owner_pid: number | null;
  started_at: string | null;
  finished_at: string | null;
  /** What a web address answered, or how a command ended. */
  status_code: number | null;
  exit_code: number | null;
  error: string | null;
  next_retry_at: string | null;
}

interface DeliveryFile {
  version: 1;
  run_id: string;
  /** The run has ended and nothing is left to send: no engine need look at it again. */
  settled: boolean;
  deliveries: HookDelivery[];
}

const RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
/** How long after a failed write it is tried again, in first pauses. */
const WRITE_AGAIN = 2.5;
const MAX_DETAIL = 300;
const STATES: readonly HookDeliveryState[] = ['pending', 'attempting', 'delivered', 'failed', 'unknown'];

/** Which delivery this is, whoever asks and whenever. A run started anew under the same id is another run. */
export function deliveryId(run: { run_id: string; started_at: string | null }, transitionId: string, hookId: string): string {
  return `dlv_${crypto.createHash('sha256').update(JSON.stringify([run.run_id, run.started_at, transitionId, hookId])).digest('hex').slice(0, 32)}`;
}

/** What the hooks of `core`'s workflow are to be told from lifecycle entry `from` on, in order. */
export function hookIntents(core: RunCore, from = 0): HookIntent[] {
  const { meta, startedAt, lifecycle } = core.state;
  if (!meta) return [];
  return lifecycle.slice(from).flatMap(({ id, seq: _, ...l }) =>
    core.wf.notifications.filter((h) => h.enabled && h.events.includes(l.event)).map((hook) => ({
      hook,
      payload: {
        version: 1,
        delivery_id: deliveryId({ run_id: meta.run_id, started_at: startedAt }, id, hook.id),
        transition_id: id,
        hook_id: hook.id,
        run_id: meta.run_id,
        workflow: core.wf.name,
        repo: meta.repo,
        ...l,
        ...(l.node ? { label: core.def(l.node).label ?? l.node } : {}),
      },
    })),
  );
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

/** For a new run: from now on a missing file means that it was lost. */
export function createDeliveryFile(file: string, runId: string): void {
  writeJsonAtomic(file, { version: 1, run_id: runId, settled: false, deliveries: [] } satisfies DeliveryFile, 0o600);
}

const isCount = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 0;
const orNull = (type: 'string' | 'number') => (v: unknown): boolean => v === null || typeof v === type;
const isTime = (v: unknown): boolean => v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)));
const isText = (v: unknown): boolean => typeof v === 'string' && v !== '';
const FIELDS: Record<keyof HookDelivery, (v: unknown) => boolean> = {
  delivery_id: isText, transition_id: isText, hook_id: isText,
  event: (v) => (HOOK_EVENTS as readonly unknown[]).includes(v),
  state: (v) => (STATES as readonly unknown[]).includes(v),
  attempts: isCount, retries: isCount,
  owner_instance: orNull('string'), owner_pid: orNull('number'), started_at: isTime, finished_at: isTime,
  status_code: orNull('number'), exit_code: orNull('number'), error: orNull('string'), next_retry_at: isTime,
};

/** Whether `d` is a row as an engine leaves it. Half of one says nothing for certain of what was sent. */
function isDelivery(d: unknown): d is HookDelivery {
  if (typeof d !== 'object' || d === null) return false;
  const x = d as HookDelivery;
  if (!Object.entries(FIELDS).every(([k, good]) => Object.hasOwn(x, k) && good(x[k as keyof HookDelivery]))) return false;
  if (x.next_retry_at !== null && x.state !== 'failed' && x.state !== 'unknown') return false;
  return x.retries <= x.attempts && (x.attempts > 0 || (x.state !== 'attempting' && x.state !== 'delivered'));
}

/** Null when it is missing, is not what an engine writes, or is of another run than `runId`. */
function readFile(file: string, runId?: string): DeliveryFile | null {
  try {
    const f = JSON.parse(fs.readFileSync(file, 'utf8')) as DeliveryFile;
    if (f?.version !== 1 || typeof f.settled !== 'boolean' || (runId !== undefined && f.run_id !== runId)) return null;
    if (!Array.isArray(f.deliveries) || !f.deliveries.every(isDelivery)) return null;
    return new Set(f.deliveries.map((d) => d.delivery_id)).size === f.deliveries.length ? f : null;
  } catch {
    return null;
  }
}

/** Whether an engine still has something to do for the hooks of an ended run. */
export function hooksUnsettled(file: string, runId?: string): boolean {
  return fs.existsSync(file) && readFile(file, runId)?.settled !== true;
}

const CUT_SHORT = 'rex-wf stopped while this was being sent: it may have arrived';

function processAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What the file says now, for somebody who does not run the engine. Null: it cannot be read. */
export function readDeliveries(file: string, runId?: string): HookDelivery[] | null {
  const f = readFile(file, runId);
  // What an engine that is gone had begun is no longer being sent; the next one will write that down.
  return f && f.deliveries.map((d) => (d.state === 'attempting' && !processAlive(d.owner_pid) ? { ...d, state: 'unknown', error: CUT_SHORT } : d));
}

const summaryOf = ({ delivery_id, hook_id, event, transition_id, state, attempts, error, next_retry_at }: HookDelivery): HookDeliverySummary => ({ delivery_id, hook_id, event, transition_id, state, attempts, error, next_retry_at });

export function summarize(ds: Iterable<HookDelivery>): HooksSummary {
  const counts: HooksSummary['counts'] = { pending: 0, attempting: 0, delivered: 0, failed: 0, unknown: 0 };
  const problems: HookDeliverySummary[] = [];
  for (const d of ds) {
    counts[d.state]++;
    if (d.state === 'failed' || d.state === 'unknown') problems.push(summaryOf(d));
  }
  return { counts, problems: problems.slice(-MAX_HOOK_PROBLEMS) };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface HookOutcome {
  /** `maybe`: it was sent, and whether it arrived cannot be told. */
  result: 'delivered' | 'failed' | 'maybe';
  status_code?: number;
  exit_code?: number | null;
  error?: string;
}

/** The end of some output as one short line that is safe on a terminal. */
export function snippet(text: string): string {
  const lines = text.split('\n').map((l) => plainLine(l).trim()).filter(Boolean);
  const s = lines.slice(-3).join(' / ');
  return s.length > MAX_DETAIL ? `…${s.slice(-MAX_DETAIL)}` : s;
}

/** Variables that say to a command which notification this is. All of it is on its stdin. */
const hookVars = (p: HookPayload): Record<string, string> => ({ WF_HOOK_DELIVERY_ID: p.delivery_id, WF_HOOK_EVENT: p.event, WF_HOOK_ID: p.hook_id, WF_RUN_ID: p.run_id, WF_WORKFLOW: p.workflow });

export interface Sending {
  done: Promise<HookOutcome>;
  /** Give up on it now: a command and all it started are ended when this resolves. */
  stop: () => Promise<void>;
}

type CommandHook = Extract<NotificationHook['target'], { type: 'command' }>;
type WebhookHook = Extract<NotificationHook['target'], { type: 'webhook' }>;

/**
 * Runs the program itself, in a process group of its own. No shell reads any of it. One that could not be
 * started, or that says itself that it failed, has failed; what a time limit or a signal ended is a `maybe`.
 */
export function sendCommand(t: CommandHook, payload: HookPayload, o: { cwd: string; env: Record<string, string> }): Sending {
  // What another run's step had in its environment when it started this engine says nothing of this run.
  const env = Object.fromEntries(Object.entries(o.env).filter(([k]) => !/^WF_/.test(k)));
  let child: ChildProcess;
  try {
    child = spawn(t.argv[0]!, t.argv.slice(1), { cwd: o.cwd, env: { ...env, ...t.env, ...hookVars(payload) }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    return { done: Promise.resolve({ result: 'failed', error: `could not start: ${snippet((e as Error).message)}` }), stop: async () => {} };
  }
  const said = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const) {
    child[name]!.setEncoding('utf8').on('data', (d: string) => void (said[name] = (said[name] + d).slice(-4096))).on('error', () => {});
  }
  // It need not read what it is told.
  child.stdin!.on('error', () => {}).end(JSON.stringify(payload) + '\n');
  let late = false;
  const done = new Promise<HookOutcome>((resolve) => {
    const finish = (r: HookOutcome) => {
      clearTimeout(timer);
      for (const s of [child.stdin, child.stdout, child.stderr]) s!.destroy(); // something it left running may still hold them
      resolve(r);
    };
    const words = () => {
      const s = snippet(said.stderr) || snippet(said.stdout);
      return s ? `: ${s}` : '';
    };
    const timer = setTimeout(() => {
      late = true;
      killGroup(child.pid ?? -1);
      void groupGone(child.pid ?? -1, 6000).then(() => finish({ result: 'maybe', exit_code: null, error: `timed out after ${t.timeout_sec}s${words()}` }));
    }, t.timeout_sec * 1000);
    child.on('error', (e) => child.pid === undefined && finish({ result: 'failed', error: `could not start: ${snippet(e.message)}` }));
    child.on('exit', (code, signal) => {
      if (late) return;
      clearTimeout(timer);
      if (code === 0) return finish({ result: 'delivered', exit_code: 0 });
      // One that was ended from outside may have done its work before.
      const end = () => finish({ result: signal ? 'maybe' : 'failed', exit_code: code, error: `${signal ? `ended by ${signal}` : `exit ${code}`}${words()}` });
      const last = setTimeout(end, 300); // for its last words
      child.once('close', () => {
        clearTimeout(last);
        end();
      });
    });
  });
  const stop = async (): Promise<void> => {
    const pid = child.pid ?? -1;
    killGroup(pid);
    if (await groupGone(pid, 1000)) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  };
  return { done, stop };
}

const MAX_BODY = 2048;
/** How long a server that refused may take to say why. */
const BODY_MS = 500;

/** The headers of a request: those of the workflow, never in place of the hook's own. */
function webhookHeaders(t: WebhookHook, id: string, length: number, idempotent: boolean): Record<string, string | number> {
  const own = Object.entries(t.headers ?? {}).filter(([k]) => !hookHeaderProblem(k, t.idempotency_header));
  const name = t.idempotency_header !== undefined && !idempotencyHeaderProblem(t.idempotency_header) ? t.idempotency_header : DEFAULT_IDEMPOTENCY_HEADER;
  const key = idempotent || t.idempotency_header ? { [name]: id } : {};
  return { ...Object.fromEntries(own), 'Content-Type': 'application/json', 'Content-Length': length, ...key };
}

/**
 * One request on a connection of its own. Not `fetch`: that sends a POST again by itself (on a 421), which
 * nobody would know of. Nothing is sent before the connection stands, so a failure up to then is certain;
 * after that, without an answer, it may have arrived. A redirect is not followed: it would send everything,
 * headers and all, to an address that nobody confirmed.
 */
export function sendWebhook(t: WebhookHook, payload: HookPayload, idempotent: boolean): Sending {
  const body = Buffer.from(JSON.stringify(payload));
  let stop = () => {};
  const done = new Promise<HookOutcome>((resolve) => {
    let req: http.ClientRequest | undefined;
    let sent = false;
    let over = false;
    /** The answer of a server that refused, as far as it is there. */
    let no: { code: number; said: string } | null = null;
    let rest: NodeJS.Timeout | undefined;
    const finish = (r: HookOutcome) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      clearTimeout(rest);
      resolve(r);
      req?.destroy(); // whatever else the server would say
    };
    /** Nothing more comes. A refusal that is there already stands. */
    const end = (error: string) => {
      if (!no) return finish({ result: sent ? 'maybe' : 'failed', error });
      const why = snippet(no.said);
      finish({ result: 'failed', status_code: no.code, error: `HTTP ${no.code}${why ? `: ${why}` : ''}` });
    };
    const timer = setTimeout(() => end(`no ${sent ? 'answer' : 'connection'} within ${t.timeout_sec}s`), t.timeout_sec * 1000);
    stop = () => end('given up on');
    try {
      const url = new URL(t.url);
      const tls = url.protocol === 'https:';
      req = (tls ? https : http).request(url, { method: 'POST', agent: false, headers: webhookHeaders(t, payload.delivery_id, body.length, idempotent) });
      const send = () => {
        if (over) return;
        sent = true;
        req!.end(body);
      };
      req.on('socket', (s) => {
        const waits = tls ? (s as TLSSocket & { secureConnecting?: boolean }).secureConnecting !== false : s.connecting;
        if (waits) s.once(tls ? 'secureConnect' : 'connect', send);
        else send();
      });
      req.on('response', (res) => {
        const code = res.statusCode ?? 0;
        res.on('error', () => {});
        if (code >= 200 && code < 300) return finish({ result: 'delivered', status_code: code });
        if (code >= 300 && code < 400) return finish({ result: 'failed', status_code: code, error: `HTTP ${code}: redirects are not followed` });
        const said: Buffer[] = [];
        let room = MAX_BODY;
        no = { code, said: '' };
        rest = setTimeout(() => end(''), BODY_MS);
        res.on('data', (d: Buffer) => {
          said.push(d.subarray(0, room));
          room -= said.at(-1)!.length;
          no!.said = Buffer.concat(said).toString('utf8');
          if (!room) end('');
        });
        res.on('close', () => end(''));
      });
      req.on('error', (e: NodeJS.ErrnoException & { errors?: Error[] }) => {
        const why = e.message || e.errors?.[0]?.message || 'the connection failed';
        end(snippet(e.code && !why.startsWith(e.code) ? `${e.code}: ${why}` : why));
      });
      req.on('close', () => end('the connection was closed without an answer'));
    } catch (e) {
      end(snippet((e as Error).message));
    }
  });
  return { done, stop: async () => stop() };
}

// ---------------------------------------------------------------------------
// The deliveries of one run
// ---------------------------------------------------------------------------

export interface HookRunnerOptions {
  file: string;
  core: RunCore;
  /** The folder that commands run in. */
  cwd: string;
  /** The environment that commands get, besides their own. */
  env: () => Record<string, string>;
  /** False once the run's folder is gone: nothing may be written there, or sent, any more. */
  current: () => boolean;
  log?: (msg: string) => void;
  /** The state of some delivery changed. */
  onChange?: () => void;
  /** A command is about to run (the engine looks whether its script is still the one that was confirmed). */
  onCommand?: (hook: NotificationHook) => void;
  /** The first pause before the engine sends something again by itself; each later one is twice as long. */
  retryMs?: number;
}

/** What a hook is busy with. `sending` is null while it is being written down that it is about to be sent. */
interface Active {
  d: HookDelivery;
  sending: Sending | null;
  /** All of it is over, the record of how it ended included. */
  over: Promise<void>;
}

export class HookRunner {
  private readonly o: HookRunnerOptions;
  private readonly instance = crypto.randomUUID();
  private readonly deliveries = new Map<string, HookDelivery>();
  private readonly intents = new Map<string, HookIntent>();
  /** Lifecycle entries looked at so far. */
  private seen = 0;
  /** Hook id → what it is told right now. One thing at a time, so that a hook is told in order. */
  private readonly active = new Map<string, Active>();
  /** Deliveries that somebody wants sent again, until that is written down. */
  private readonly asked = new Set<string>();
  /** Counts the changes of `deliveries`; `saved` is the one that the file has. */
  private changes = 0;
  private saved = 0;
  /** The file as it was last written or read. */
  private onDisk = '';
  /** Writes happen one after the other. Each has all that changed until it begins. */
  private writing: Promise<unknown> = Promise.resolve();
  /** Why the file cannot be written; nothing is sent meanwhile. */
  private blocked: string | null = null;
  private timer: { at: number; id: NodeJS.Timeout } | null = null;
  private closed = false;

  constructor(o: HookRunnerOptions) {
    this.o = o;
    const { meta, startedAt } = o.core.state;
    const f = readFile(o.file, meta!.run_id);
    // A row whose id is not that of what it says it is about is as good as none.
    const good = f?.deliveries.every((d) => d.delivery_id === deliveryId({ run_id: meta!.run_id, started_at: startedAt }, d.transition_id, d.hook_id));
    if (f && good) {
      this.onDisk = JSON.stringify(f);
      for (const d of f.deliveries) this.deliveries.set(d.delivery_id, d);
      for (const d of f.deliveries) {
        if (d.state === 'attempting') this.over(d, { result: 'maybe', error: CUT_SHORT }, true);
        else if (d.next_retry_at !== null && !this.mayRepeat(d)) this.change(d, { next_retry_at: null });
      }
    } else {
      // Which of these were sent is not known any more. What happens from now on is told as always.
      if (fs.existsSync(o.file)) {
        try {
          fs.copyFileSync(o.file, `${o.file}.unreadable`);
        } catch {
          /* best effort */
        }
      }
      this.changes++;
      this.take({ state: 'unknown', error: 'the record of what was sent was lost: this may have arrived' });
      if (this.deliveries.size) o.log?.(`hooks: ${o.file} was lost: ${this.deliveries.size} earlier notification(s) are unknown`);
    }
    this.take();
    if (this.busy) this.soon(0);
  }

  private get wf(): Workflow {
    return this.o.core.wf;
  }

  private hook(id: string): NotificationHook | undefined {
    return this.wf.notifications.find((h) => h.id === id);
  }

  private change(d: HookDelivery, to: Partial<HookDelivery>): void {
    Object.assign(d, to);
    this.changes++;
  }

  /** Takes in what happened since the last look; `as` is what a delivery that is new here starts with. */
  private take(as: Partial<HookDelivery> = {}): void {
    const { lifecycle } = this.o.core.state;
    if (this.seen === lifecycle.length) return;
    for (const i of hookIntents(this.o.core, this.seen)) {
      const { delivery_id, transition_id, hook_id, event } = i.payload;
      this.intents.set(delivery_id, i);
      if (this.deliveries.has(delivery_id)) continue;
      const d: HookDelivery = { delivery_id, transition_id, hook_id, event, state: 'pending', attempts: 0, retries: 0, owner_instance: null, owner_pid: null, started_at: null, finished_at: null, status_code: null, exit_code: null, error: null, next_retry_at: null };
      this.deliveries.set(delivery_id, d);
      this.change(d, as);
    }
    this.seen = lifecycle.length;
    if (this.o.core.state.ended) this.changes++; // the file says whether that is all
  }

  /**
   * The run went on. Called in the middle of what the engine does, so this only takes it in: it is written down
   * and told later. An engine that exits still writes it down.
   */
  note(): void {
    if (this.seen === this.o.core.state.lifecycle.length) return;
    this.take();
    if (this.closed) void this.persist();
    else this.soon(0);
  }

  /** Whether the engine may send `d`, which did not get there for certain, once more by itself. */
  private mayRepeat(d: HookDelivery): boolean {
    const hook = this.hook(d.hook_id);
    return (d.state === 'failed' || d.state === 'unknown') && !!hook?.idempotent && d.retries < hook.max_retries;
  }

  /** Whether something is left to do for `d` without anybody asking. Never for one that was delivered. */
  private unfinished(d: HookDelivery): boolean {
    return d.state === 'pending' || d.state === 'attempting' || (d.next_retry_at !== null && this.mayRepeat(d));
  }

  /** Something is being sent or written down, or will be without anybody asking. */
  get busy(): boolean {
    return this.active.size > 0 || this.saved !== this.changes || [...this.deliveries.values()].some((d) => this.unfinished(d));
  }

  summary(): HooksSummary {
    return { ...summarize(this.deliveries.values()), ...(this.blocked ? { blocked: this.blocked } : {}) };
  }

  /**
   * Brings the file up to date. False when that failed, or when there is no run any more to write it for. What
   * the caller does right after it is told so comes before the next write.
   */
  private persist(): Promise<boolean> {
    const p = this.writing.then(() => this.write());
    this.writing = p;
    return p;
  }

  private async write(): Promise<boolean> {
    if (!this.o.current()) return false;
    if (this.saved === this.changes && !this.blocked) return true;
    const { ended, lifecycle, meta } = this.o.core.state;
    const { changes } = this;
    const deliveries = [...this.deliveries.values()];
    // Settled is for good: only when all that ever happened is in here, and over.
    const settled = !!ended && this.seen === lifecycle.length && !deliveries.some((d) => this.unfinished(d));
    const f: DeliveryFile = { version: 1, run_id: meta!.run_id, settled, deliveries };
    const text = JSON.stringify(f);
    try {
      if (text !== this.onDisk || this.blocked) {
        if (!(await writeFileAtomicAsync(this.o.file, JSON.stringify(f, null, 2) + '\n', 0o600, this.o.current))) return false;
      }
      this.onDisk = text;
      this.saved = changes;
      if (this.blocked) this.o.log?.('hooks: deliveries can be written down again');
      this.blocked = null;
      return true;
    } catch (e) {
      if (!this.o.current()) return false;
      const why = `hook-deliveries.json cannot be written (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
      if (this.blocked !== why) this.o.log?.(`hooks: ${why}; nothing is sent until it can be`);
      this.blocked = why;
      this.soon((this.o.retryMs ?? RETRY_MS) * WRITE_AGAIN);
      return false;
    }
  }

  /** Look again in `ms`, or before, when that was already the plan. */
  private soon(ms: number): void {
    if (this.closed) return;
    const at = Date.now() + ms;
    if (this.timer && this.timer.at <= at) return;
    if (this.timer) clearTimeout(this.timer.id);
    this.timer = { at, id: setTimeout(() => ((this.timer = null), this.pump()), ms).unref() };
  }

  /** Begins all that is due, and sees to it that what is due later is begun then. */
  private pump(): void {
    if (this.closed || !this.o.current()) return;
    const now = Date.now();
    let next = Infinity;
    /** Hooks that are taken: the oldest thing a hook is still to be told goes first, also while it waits to be repeated. */
    const taken = new Set(this.active.keys());
    for (const d of this.deliveries.values()) {
      if (!this.unfinished(d) || taken.has(d.hook_id)) continue;
      taken.add(d.hook_id);
      if (this.asked.has(d.delivery_id)) continue; // `retry` comes back to it
      const at = d.next_retry_at ? Date.parse(d.next_retry_at) : 0;
      if (at > now) next = Math.min(next, at);
      else this.begin(d);
    }
    if (this.saved !== this.changes || this.blocked) void this.persist().then((ok) => ok && this.o.onChange?.());
    if (next < Infinity) this.soon(next - now);
  }

  private begin(d: HookDelivery): void {
    const hook = this.hook(d.hook_id);
    const intent = this.intents.get(d.delivery_id);
    if (!hook || !intent) {
      // Not of this workflow or log (somebody edited the file): there is nothing to send.
      this.change(d, { state: 'failed', error: 'the run has no such hook or event', next_retry_at: null });
      return this.soon(0);
    }
    const a: Active = { d, sending: null, over: Promise.resolve() };
    this.active.set(hook.id, a);
    a.over = this.send(a, hook, intent).catch((e: Error) => {
      this.o.log?.(`hooks: ${d.hook_id} (${d.transition_id}): ${e.message}`);
    });
  }

  /** Sends one delivery, once it is written down in full that it is about to. */
  private async send(a: Active, hook: NotificationHook, intent: HookIntent): Promise<void> {
    const { d } = a;
    const was = { ...d };
    this.change(d, {
      state: 'attempting', attempts: d.attempts + 1, retries: d.retries + (d.next_retry_at ? 1 : 0), owner_instance: this.instance, owner_pid: process.pid,
      started_at: nowIso(), finished_at: null, status_code: null, exit_code: null, error: null, next_retry_at: null,
    });
    const ok = await this.persist();
    if (!ok || this.closed || !this.o.current()) {
      // Nothing was sent, so it is what it was before.
      this.change(d, was);
      this.active.delete(hook.id);
      this.o.onChange?.();
      return;
    }
    try {
      if (hook.target.type === 'command') this.o.onCommand?.(hook);
      a.sending = hook.target.type === 'command' ? sendCommand(hook.target, intent.payload, { cwd: this.o.cwd, env: this.o.env() }) : sendWebhook(hook.target, intent.payload, hook.idempotent);
    } catch (e) {
      a.sending = { done: Promise.resolve({ result: 'failed', error: snippet((e as Error).message) }), stop: async () => {} };
    }
    this.o.onChange?.();
    const r = await a.sending.done;
    if (this.active.get(hook.id) !== a) return; // it was given up on
    this.active.delete(hook.id);
    this.over(d, r);
    this.soon(0); // the hook is free for the next, which need not wait for this to be written down
    await this.persist();
    this.o.onChange?.();
  }

  /** `d` ended as `r` says. `stopped`: the engine did, so not even an idempotent hook is known to have failed. */
  private over(d: HookDelivery, r: HookOutcome, stopped = false): void {
    const state = r.result === 'maybe' ? (this.hook(d.hook_id)?.idempotent && !stopped ? 'failed' : 'unknown') : r.result;
    const pause = Math.min(MAX_RETRY_MS, (this.o.retryMs ?? RETRY_MS) * 2 ** d.retries);
    this.change(d, { state, finished_at: nowIso(), status_code: r.status_code ?? null, exit_code: r.exit_code ?? null, error: r.error ?? null, next_retry_at: null });
    if (this.mayRepeat(d)) d.next_retry_at = new Date(Date.now() + pause).toISOString();
    if (state !== 'delivered') this.o.log?.(`hooks: ${d.hook_id} (${d.transition_id}) ${state}: ${d.error ?? ''}${d.next_retry_at ? '; it is sent again' : ''}`);
  }

  /**
   * Somebody wants a notification sent again, under the id it had. Rejects when there is nothing to send again,
   * or when it cannot be written down. Gives the ids that are sent now.
   */
  async retry(which: { delivery_id?: string; all?: boolean }): Promise<string[]> {
    if (this.closed) throw new Error('this run is being closed: try again');
    const failed = [...this.deliveries.values()].filter((d) => d.state === 'failed' || d.state === 'unknown');
    let chosen = failed;
    if (!which.all) {
      const d = which.delivery_id ? this.deliveries.get(which.delivery_id) : undefined;
      if (!d) throw new Error(which.delivery_id ? `no delivery ${which.delivery_id} in this run` : 'hook_retry needs delivery_id or all');
      const why = { pending: 'waits for its turn', attempting: 'is being sent right now', delivered: 'was delivered: it is not sent twice', failed: null, unknown: null }[d.state];
      if (why) throw new Error(`${d.delivery_id} ${why}`);
      chosen = [d];
    }
    if (!chosen.length) return [];
    const was = chosen.map((d) => ({ ...d }));
    for (const d of chosen) {
      this.asked.add(d.delivery_id);
      this.change(d, { state: 'pending', error: null, next_retry_at: null });
    }
    const ok = await this.persist();
    for (const d of chosen) this.asked.delete(d.delivery_id);
    if (!ok) {
      chosen.forEach((d, i) => this.change(d, was[i]!));
      this.soon(0);
      throw new Error(this.blocked ?? 'the folder of this run is gone');
    }
    this.o.onChange?.();
    this.soon(0);
    return chosen.map((d) => d.delivery_id);
  }

  /** Begin nothing more. What is under way goes on, and its end is still written down, as is all that happens to the run. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer.id);
    this.timer = null;
  }

  /**
   * The engine is about to exit: close, wait up to `ms` for what is under way, end the rest, and write down how
   * all of it stands. A disk that does not answer is not waited for longer than that and a second.
   */
  async drain(ms: number): Promise<void> {
    this.close();
    await within(ms, Promise.all([...this.active.values()].map((a) => a.over)));
    const cut = [...this.active.entries()].filter(([, a]) => a.sending);
    for (const [id] of cut) this.active.delete(id);
    await Promise.all(cut.map(([, a]) => a.sending!.stop()));
    for (const [, a] of cut) this.over(a.d, { result: 'maybe', error: CUT_SHORT }, true);
    const written = async (): Promise<void> => {
      for (let i = 0; i < 5 && this.o.current(); i++) {
        if ((await this.persist()) && this.saved === this.changes) return;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await within(ms + 1000, written());
  }
}

/** Waits for `p`, but no longer than `ms`. */
async function within(ms: number, p: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}
