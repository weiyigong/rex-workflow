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
import { type HookDeliveryState, type HookDeliverySummary, type HooksSummary, MAX_HOOK_PROBLEMS } from '../schema/ipc.ts';
import { DEFAULT_IDEMPOTENCY_HEADER, type NotificationHook, type Workflow } from '../schema/workflow.ts';
import type { Lifecycle, RunCore } from './core.ts';
import { nowIso, writeJsonAtomic } from './fsutil.ts';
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
/** How long after a failed write it is tried again. */
const WRITE_AGAIN_MS = 5000;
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

/** Null when it is missing or is not what this engine writes. */
function readFile(file: string): DeliveryFile | null {
  try {
    const f = JSON.parse(fs.readFileSync(file, 'utf8')) as DeliveryFile;
    const good = (d: HookDelivery) => typeof d?.delivery_id === 'string' && typeof d.hook_id === 'string' && typeof d.transition_id === 'string' && STATES.includes(d.state);
    return f?.version === 1 && Array.isArray(f.deliveries) && f.deliveries.every(good) ? f : null;
  } catch {
    return null;
  }
}

/** Whether an engine still has something to do for the hooks of an ended run. */
export function hooksUnsettled(file: string): boolean {
  return fs.existsSync(file) && readFile(file)?.settled !== true;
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
export function readDeliveries(file: string): HookDelivery[] | null {
  const f = readFile(file);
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

/** Runs the program itself, in a process group of its own. No shell reads any of it. */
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
      void groupGone(child.pid ?? -1, 6000).then(() => finish({ result: 'failed', exit_code: null, error: `timed out after ${t.timeout_sec}s${words()}` }));
    }, t.timeout_sec * 1000);
    child.on('error', (e) => child.pid === undefined && finish({ result: 'failed', error: `could not start: ${snippet(e.message)}` }));
    child.on('exit', (code, signal) => {
      if (late) return;
      clearTimeout(timer);
      if (code === 0) return finish({ result: 'delivered', exit_code: 0 });
      const end = () => finish({ result: 'failed', exit_code: code, error: `${signal ? `ended by ${signal}` : `exit ${code}`}${words()}` });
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

/** Errors of a connection that never came about: nothing was sent. */
const NOT_SENT = /^(ECONNREFUSED|ENOTFOUND|EAI_\w+|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|UND_ERR_INVALID_ARG|ERR_INVALID_\w+|ERR_TLS_\w+|ERR_SSL_\w+|CERT_\w+|DEPTH_ZERO_\w+|SELF_SIGNED_\w+|UNABLE_TO_\w+)$/;

export function sendWebhook(t: WebhookHook, payload: HookPayload, idempotent: boolean): Sending {
  const stop = new AbortController();
  const late = AbortSignal.timeout(t.timeout_sec * 1000);
  const send = async (): Promise<HookOutcome> => {
    try {
      const headers = new Headers({ 'Content-Type': 'application/json' });
      for (const [k, v] of Object.entries(t.headers ?? {})) headers.set(k, v);
      if (idempotent || t.idempotency_header) headers.set(t.idempotency_header ?? DEFAULT_IDEMPOTENCY_HEADER, payload.delivery_id);
      // A redirect would send it, headers and all, to an address that nobody confirmed (or turn it into a GET).
      const res = await fetch(t.url, { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal: AbortSignal.any([late, stop.signal]) });
      if (res.ok) {
        void res.body?.cancel().catch(() => {});
        return { result: 'delivered', status_code: res.status };
      }
      const why = res.status >= 300 && res.status < 400 ? 'redirects are not followed' : await firstWords(res);
      return { result: 'failed', status_code: res.status, error: `HTTP ${res.status}${why ? `: ${why}` : ''}` };
    } catch (e) {
      if (late.aborted) return { result: 'maybe', error: `no answer within ${t.timeout_sec}s` };
      const cause = (e as { cause?: { code?: string; message?: string; errors?: { code?: string }[] } }).cause;
      const codes = cause?.errors?.map((x) => x.code ?? '') ?? (cause?.code ? [cause.code] : []);
      const never = !cause || cause.message === 'bad port' || (codes.length > 0 && codes.every((c) => NOT_SENT.test(c)));
      return { result: never && !stop.signal.aborted ? 'failed' : 'maybe', error: snippet(`${codes[0] ? `${codes[0]}: ` : ''}${cause?.message || (e as Error).message}`) };
    }
  };
  return { done: send(), stop: async () => stop.abort() };
}

/** The beginning of what a server says about its refusal. */
async function firstWords(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  try {
    const first = await reader?.read();
    return first?.value ? snippet(Buffer.from(first.value).toString('utf8', 0, 2048)) : '';
  } catch {
    return '';
  } finally {
    void reader?.cancel().catch(() => {});
  }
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

export class HookRunner {
  private readonly o: HookRunnerOptions;
  private readonly instance = crypto.randomUUID();
  private readonly deliveries = new Map<string, HookDelivery>();
  private readonly intents = new Map<string, HookIntent>();
  /** Lifecycle entries looked at so far. */
  private seen = 0;
  /** Hook id → what it is sending. One thing at a time, so that a hook is told in order. */
  private readonly sending = new Map<string, Sending>();
  /** The file as it was last written or read. */
  private onDisk = '';
  /** Why the file cannot be written; nothing is sent meanwhile. */
  private blocked: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(o: HookRunnerOptions) {
    this.o = o;
    const f = readFile(o.file);
    if (f) this.onDisk = JSON.stringify(f);
    for (const d of f?.deliveries ?? []) this.deliveries.set(d.delivery_id, d);
    for (const d of this.deliveries.values()) if (d.state === 'attempting') this.over(d, { result: 'maybe', error: CUT_SHORT }, true);
    if (!f) {
      // Which of these were sent is not known any more. What happens from now on is told as always.
      if (fs.existsSync(o.file)) {
        try {
          fs.copyFileSync(o.file, `${o.file}.unreadable`);
        } catch {
          /* best effort */
        }
      }
      this.take((d) => Object.assign(d, { state: 'unknown', error: 'the record of what was sent was lost: this may have arrived' }));
      if (this.deliveries.size) o.log?.(`hooks: ${o.file} was lost: ${this.deliveries.size} earlier notification(s) are unknown`);
    }
    this.note();
  }

  private get wf(): Workflow {
    return this.o.core.wf;
  }

  private hook(id: string): NotificationHook | undefined {
    return this.wf.notifications.find((h) => h.id === id);
  }

  /** Takes in what happened since the last look; `as` says what becomes of a delivery that is new here. */
  private take(as?: (d: HookDelivery) => void): void {
    const { lifecycle } = this.o.core.state;
    for (const i of hookIntents(this.o.core, this.seen)) {
      const { delivery_id, transition_id, hook_id, event } = i.payload;
      this.intents.set(delivery_id, i);
      if (this.deliveries.has(delivery_id)) continue;
      const d: HookDelivery = { delivery_id, transition_id, hook_id, event, state: 'pending', attempts: 0, retries: 0, owner_instance: null, owner_pid: null, started_at: null, finished_at: null, status_code: null, exit_code: null, error: null, next_retry_at: null };
      as?.(d);
      this.deliveries.set(delivery_id, d);
    }
    this.seen = lifecycle.length;
  }

  /** The run went on: write down what is to be told now, and tell it once the caller is done. Never throws. */
  note(): void {
    if (this.closed) return;
    if (this.seen === this.o.core.state.lifecycle.length && this.onDisk) return;
    this.take();
    this.save();
    this.soon(0);
  }

  /** Something is being sent, or will be without anybody asking. */
  get busy(): boolean {
    return this.sending.size > 0 || [...this.deliveries.values()].some(unfinished);
  }

  summary(): HooksSummary {
    return { ...summarize(this.deliveries.values()), ...(this.blocked ? { blocked: this.blocked } : {}) };
  }

  /** Writes the file. False when that failed, or when there is no run any more to write it for. */
  private save(): boolean {
    if (!this.o.current()) return false;
    const deliveries = [...this.deliveries.values()];
    const f: DeliveryFile = { version: 1, run_id: this.o.core.state.meta!.run_id, settled: !!this.o.core.state.ended && !deliveries.some(unfinished), deliveries };
    const text = JSON.stringify(f);
    if (text === this.onDisk && !this.blocked) return true;
    try {
      writeJsonAtomic(this.o.file, f, 0o600);
      this.onDisk = text;
      if (this.blocked) this.o.log?.('hooks: deliveries can be written down again');
      this.blocked = null;
      return true;
    } catch (e) {
      const why = `hook-deliveries.json cannot be written (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
      if (this.blocked !== why) this.o.log?.(`hooks: ${why}; nothing is sent until it can be`);
      this.blocked = why;
      this.soon(WRITE_AGAIN_MS);
      return false;
    }
  }

  private soon(ms: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.pump(), ms).unref();
  }

  /** Begins all that is due, and sees to it that what is due later is begun then. */
  private pump(): void {
    if (this.closed || !this.o.current()) return;
    if (this.blocked && !this.save()) return this.o.onChange?.();
    const now = Date.now();
    let next = Infinity;
    for (const d of this.deliveries.values()) {
      if (!unfinished(d) || this.sending.has(d.hook_id)) continue;
      const at = d.next_retry_at ? Date.parse(d.next_retry_at) : 0;
      if (at > now) next = Math.min(next, at);
      else if (!this.begin(d)) return; // it could not be written down: `save` comes back to it
    }
    if (next < Infinity) this.soon(next - now);
  }

  /** Sends one delivery, if that it is about to can be written down first. */
  private begin(d: HookDelivery): boolean {
    const hook = this.hook(d.hook_id);
    const intent = this.intents.get(d.delivery_id);
    if (!hook || !intent) {
      // Not of this workflow or log (somebody edited the file): there is nothing to send.
      Object.assign(d, { state: 'failed', error: 'the run has no such hook or event', next_retry_at: null });
      return this.save();
    }
    const was = { ...d };
    Object.assign(d, {
      state: 'attempting', attempts: d.attempts + 1, retries: d.retries + (d.next_retry_at ? 1 : 0), owner_instance: this.instance, owner_pid: process.pid,
      started_at: nowIso(), finished_at: null, status_code: null, exit_code: null, error: null, next_retry_at: null,
    } satisfies Partial<HookDelivery>);
    if (!this.save()) {
      Object.assign(d, was);
      return false;
    }
    let s: Sending;
    try {
      if (hook.target.type === 'command') this.o.onCommand?.(hook);
      s = hook.target.type === 'command' ? sendCommand(hook.target, intent.payload, { cwd: this.o.cwd, env: this.o.env() }) : sendWebhook(hook.target, intent.payload, hook.idempotent);
    } catch (e) {
      s = { done: Promise.resolve({ result: 'failed', error: snippet((e as Error).message) }), stop: async () => {} };
    }
    this.sending.set(hook.id, s);
    void s.done.then((r) => {
      if (this.sending.get(hook.id) !== s) return; // it was given up on
      this.sending.delete(hook.id);
      this.over(d, r);
      this.save();
      this.o.onChange?.();
      if (!this.blocked) this.soon(0);
    });
    this.o.onChange?.();
    return true;
  }

  /** `d` ended as `r` says. `stopped`: the engine did, so not even an idempotent hook is known to have failed. */
  private over(d: HookDelivery, r: HookOutcome, stopped = false): void {
    const hook = this.hook(d.hook_id);
    const state = r.result === 'maybe' ? (hook?.idempotent && !stopped ? 'failed' : 'unknown') : r.result;
    const again = state !== 'delivered' && !!hook?.idempotent && d.retries < hook.max_retries;
    const pause = Math.min(MAX_RETRY_MS, (this.o.retryMs ?? RETRY_MS) * 2 ** d.retries);
    Object.assign(d, {
      state, finished_at: nowIso(), status_code: r.status_code ?? null, exit_code: r.exit_code ?? null, error: r.error ?? null,
      next_retry_at: again ? new Date(Date.now() + pause).toISOString() : null,
    } satisfies Partial<HookDelivery>);
    if (state !== 'delivered') this.o.log?.(`hooks: ${d.hook_id} (${d.transition_id}) ${state}: ${d.error ?? ''}${d.next_retry_at ? '; it is sent again' : ''}`);
  }

  /**
   * Somebody wants a notification sent again, under the id it had. Throws when there is nothing to send again,
   * or when it cannot be written down. Returns the ids that are sent now.
   */
  retry(which: { delivery_id?: string; all?: boolean }): string[] {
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
    for (const d of chosen) Object.assign(d, { state: 'pending', error: null, next_retry_at: null });
    if (!this.save()) {
      chosen.forEach((d, i) => Object.assign(d, was[i]));
      throw new Error(this.blocked ?? 'the folder of this run is gone');
    }
    this.o.onChange?.();
    this.soon(0);
    return chosen.map((d) => d.delivery_id);
  }

  /** Begin nothing more. What is under way goes on, and its end is still written down. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The engine is about to exit: close, wait up to `ms` for what is under way, and end the rest. */
  async drain(ms: number): Promise<void> {
    this.close();
    if (!this.sending.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all([...this.sending.values()].map((s) => s.done)), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
    const cut = new Map(this.sending);
    this.sending.clear();
    await Promise.all([...cut.values()].map((s) => s.stop()));
    for (const d of this.deliveries.values()) if (d.state === 'attempting' && cut.has(d.hook_id)) this.over(d, { result: 'maybe', error: CUT_SHORT }, true);
    this.save();
  }
}

/** Whether the engine still has something to do for it by itself. */
const unfinished = (d: HookDelivery): boolean => d.state === 'pending' || d.state === 'attempting' || d.next_retry_at !== null;
