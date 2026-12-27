/**
 * Phase 4c: notification hooks. What a workflow may say of them, what a run has to tell (from its log alone),
 * and what becomes of each notification: written down before it is sent, sent once unless its receiver knows a
 * second one, never in the run's way.
 */
import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Lifecycle, RunCore, replay } from '../../src/engine/core.ts';
import { type HookDelivery, type HookPayload, HookRunner, createDeliveryFile, deliveryId, hookIntents, hooksUnsettled, readDeliveries, sendCommand, sendWebhook, snippet } from '../../src/engine/hooks.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { writeFileAtomic, writeFileAtomicAsync } from '../../src/engine/fsutil.ts';
import { type NotificationHook, NotificationHookSchema, WorkflowSchema } from '../../src/schema/workflow.ts';
import { happy, simulate } from '../helpers.ts';

let tmp = '';
beforeAll(() => void (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-hooks-')))));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const command = (o: object = {}, t: object = {}) => ({ id: 'ping', events: ['gate', 'hold', 'finish'], target: { type: 'command', argv: ['true'], ...t }, ...o });
const webhook = (url: string, o: object = {}, t: object = {}) => ({ id: 'web', events: ['gate', 'hold', 'finish'], target: { type: 'webhook', url, ...t }, ...o });
const flow = (nodes: object[], edges: [string, string, object?][], notifications: unknown[] = []) => ({
  version: 1, name: 'ship', nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges: edges.map(([from, to, o]) => ({ from, to, ...o })), ...(notifications.length ? { notifications } : {}),
});
const sh = (id: string, o: object = {}) => ({ id, type: 'shell', cmd: 'true', ...o });
const gate = { id: 'review', type: 'gate', label: 'Review it', choices: [{ id: 'ok', label: 'OK' }, { id: 'again', label: 'Again' }] };
const LINE = flow([sh('a')], [['start.out', 'a'], ['a.ok', 'done'], ['a.fail', 'done']]);

describe('what a workflow says of its hooks', () => {
  const problems = (hook: unknown) => validateWorkflow({ ...LINE, notifications: [hook] }).diagnostics.map((d) => `${d.at}: ${d.message}`);

  it('fills in what is left out, and nothing that was not there before when there is none', () => {
    expect(NotificationHookSchema.parse(command())).toEqual({ id: 'ping', enabled: true, events: ['gate', 'hold', 'finish'], target: { type: 'command', argv: ['true'], timeout_sec: 30 }, idempotent: false, max_retries: 0 });
    expect(NotificationHookSchema.parse(webhook('https://x.test/y')).target).toEqual({ type: 'webhook', url: 'https://x.test/y', timeout_sec: 15 });
    expect(WorkflowSchema.parse(LINE).notifications).toEqual([]);
    expect(problems(command({ id: 'a-b_9', label: 'Tell me', enabled: false, idempotent: true, max_retries: 5 }, { env: { TOKEN: 'x' }, timeout_sec: 300 }))).toEqual([]);
    expect(problems(webhook('HTTP://localhost:8080/x', {}, { headers: { Authorization: 'Bearer x' }, idempotency_header: 'X-Delivery' }))).toEqual([]);
  });

  it.each<[string, unknown, RegExp]>([
    ['an id', command({ id: 'Ping' }), /notifications\.0\.id: hook id must match/],
    ['no event', command({ events: [] }), /events: choose at least one/],
    ['an unknown event', command({ events: ['start'] }), /notifications\.0\.events\.0/],
    ['an unknown key', command({ retries: 1 }), /[Uu]nrecognized key.*retries/],
    ['no program', command({}, { argv: [] }), /argv: argv needs at least/],
    ['an empty program', command({}, { argv: [' '] }), /argv\.0: .*cannot be empty/],
    ['an option for a program', command({}, { argv: ['-c', 'x'] }), /argv\.0: .*cannot start with "-"/],
    ['a NUL', command({}, { argv: ['x', 'a\0b'] }), /argv\.1: must not contain NUL/],
    ['a header of the hook itself', webhook('https://x.test', {}, { headers: { 'content-TYPE': 'text/plain' } }), /headers\.content-TYPE: .*always JSON/],
    ['its default key', webhook('https://x.test', {}, { headers: { 'idempotency-KEY': 'x' }, idempotency_header: 'X-Id' }), /headers\.idempotency-KEY: .*delivery id/],
    ['its own key', webhook('https://x.test', {}, { headers: { 'x-ID': 'x' }, idempotency_header: 'X-Id' }), /headers\.x-ID: .*delivery id/],
    ['a key in the place of the content type', webhook('https://x.test', {}, { idempotency_header: 'content-Type' }), /idempotency_header: .*always JSON/],
    ['a command line', command({}, { cmd: 'echo hi' }), /[Uu]nrecognized key.*cmd/],
    ['a name of the engine', command({}, { env: { WF_HOOK_ID: 'x' } }), /env\.WF_HOOK_ID: .*reserved/],
    ['__proto__', command({}, { env: JSON.parse('{"__proto__":"x"}') }), /__proto__/],
    ['no time', command({}, { timeout_sec: 0 }), /timeout_sec/],
    ['too much time', command({}, { timeout_sec: 301 }), /timeout_sec/],
    ['a file address', webhook('file:///etc/passwd'), /url: url must start with http/],
    ['no address', webhook('https://'), /url: url is not a valid address/],
    ['a password in the address', webhook('https://u:p@x.test/'), /user name or password/],
    ['a header with a line end', webhook('https://x.test', {}, { headers: { A: 'x\r\nB: y' } }), /headers\.A: a header value is one line/],
    ['a header name', webhook('https://x.test', {}, { headers: { 'A B': 'x' } }), /not an HTTP header name/],
    ['a header of the client', webhook('https://x.test', {}, { headers: { 'content-length': '3' } }), /set by the HTTP client/],
    ['a header twice', webhook('https://x.test', {}, { headers: { a: '1', A: '2' } }), /there twice/],
    ['the id header as an own one', webhook('https://x.test', {}, { headers: { 'idempotency-key': '3' } }), /holds the delivery id/],
    ['retries of what may not be repeated', command({ max_retries: 1 }), /notifications\.0\.max_retries: max_retries needs idempotent: true/],
    ['too many retries', command({ idempotent: true, max_retries: 6 }), /max_retries/],
  ])('refuses %s', (_what, hook, why) => {
    expect(problems(hook).join('\n')).toMatch(why);
  });

  it('refuses two hooks of one id, and warns of a template, which nothing fills in', () => {
    const v = validateWorkflow({ ...LINE, notifications: [command(), webhook('https://x.test', { id: 'ping' }), command({ id: 'c' }, { argv: ['say', '{{run.id}}'] })] });
    expect(v.diagnostics.filter((d) => /hook/.test(d.code)).map((d) => [d.level, d.code, d.at])).toEqual([['error', 'duplicate_hook', 'notifications.1.id'], ['warning', 'hook_template', 'notifications.2.target']]);
  });
});

describe('what a run has to tell', () => {
  const told = (c: RunCore) => c.state.lifecycle.map((l) => l.id);
  const parsed = (w: object) => WorkflowSchema.parse(w);
  /** The same, from the log alone, and at every point of it. */
  const replays = (c: RunCore, wf: object, log: RunEvent[]) => {
    expect(replay(parsed(wf), log).state.lifecycle).toEqual(c.state.lifecycle);
    for (let i = 1; i < log.length; i++) expect(c.state.lifecycle.slice(0, replay(parsed(wf), log.slice(0, i)).state.lifecycle.length)).toEqual(replay(parsed(wf), log.slice(0, i)).state.lifecycle);
  };
  const seqOf = (log: RunEvent[], pred: (e: RunEvent) => boolean) => log.findIndex(pred) + 1;

  it('a gate each time it waits, and the end', () => {
    const wf = flow([sh('a'), gate], [['start.out', 'a'], ['a.ok', 'review'], ['a.fail', 'done'], ['review.ok', 'done'], ['review.again', 'a', { loop: true, max_traversals: 2 }]]);
    const { core, log } = simulate(parsed(wf), happy({ review: (iter) => ({ verdicts: [iter < 2 ? 'again' : 'ok'] }) }));
    const at = (iter: number) => seqOf(log, (e) => e.t === 'node_activated' && e.node === 'review' && e.iter === iter);
    expect(told(core)).toEqual([`gate/review/1#${at(1)}`, `gate/review/2#${at(2)}`, `ended#${log.length}`]);
    expect(core.state.lifecycle.at(-1)).toMatchObject({ event: 'finish', outcome: 'completed', end_node: 'done' });
    replays(core, wf, log);
  });

  it('holds that routing raises itself, for which the log has no event', () => {
    const open = flow([sh('a')], [['start.out', 'a'], ['a.ok', 'done']]);
    const r = simulate(parsed(open), happy({ a: () => ({ verdicts: ['fail'] }) }));
    expect(r.log.some((e) => e.t === 'hold')).toBe(false);
    expect(r.core.state.lifecycle).toEqual([{ id: `hold/a:1:unconnected:fail#${r.log.length}`, seq: r.log.length, event: 'hold', at: r.log.at(-1)!.at, node: 'a', iter: 1, reason: 'unconnected_port', detail: 'port "fail" fired but is not connected' }]);
    replays(r.core, open, r.log);

    const loop = flow([sh('a'), sh('b')], [['start.out', 'a'], ['a.ok', 'b'], ['a.fail', 'done'], ['b.ok', 'done'], ['b.fail', 'a', { loop: true, max_traversals: 1 }]]);
    const l = simulate(parsed(loop), happy({ b: () => ({ verdicts: ['fail'] }) }));
    expect(told(l.core)).toEqual([`hold/b:2:exhausted:b.fail->a#${l.log.length}`]);
    expect(l.core.state.lifecycle[0]).toMatchObject({ reason: 'loop_exhausted', edge: 'b.fail->a' });
    replays(l.core, loop, l.log);
  });

  it('a hold once while it lasts, and again when it is raised again', () => {
    const { core, emit } = simulate(parsed(LINE), happy({ a: () => 'hang' }));
    const hold = { t: 'hold', id: 'a:1:dead_agent', node: 'a', iter: 1, reason: 'dead_agent', detail: 'gone' } as const;
    emit(hold);
    const first = core.state.eventCount;
    emit({ ...hold, detail: 'still gone' });
    emit({ t: 'hold_cleared', id: hold.id, action: 'clear' });
    emit(hold);
    expect(told(core)).toEqual([`hold/a:1:dead_agent#${first}`, `hold/a:1:dead_agent#${first + 3}`]);
  });

  it('a stall when nothing is left to do, once, and another one after it went on in between', () => {
    const open = flow([sh('a')], [['start.out', 'a'], ['a.ok', 'done']]);
    const { core, emit, log } = simulate(parsed(open), happy({ a: () => ({ verdicts: ['fail'] }) }));
    const stalls = () => told(core).filter((x) => x.startsWith('stalled'));
    emit({ t: 'hold_cleared', id: 'a:1:unconnected:fail', action: 'clear' });
    const first = `stalled#${core.state.eventCount}`;
    expect(stalls()).toEqual([first]);
    expect(core.state.lifecycle.at(-1)).toMatchObject({ event: 'hold', reason: 'stalled' });
    emit({ t: 'run_paused' });
    emit({ t: 'run_resumed' }); // the same stall
    expect(stalls()).toEqual([first]);
    emit({ t: 'node_reactivate', node: 'a', reason: 'retry' });
    emit(core.activationEvent('a'));
    emit({ t: 'node_completed', node: 'a', iter: 2, generation: core.node('a').activeGen!, status: 'ok', verdicts: ['fail'], data: {} });
    emit({ t: 'hold_cleared', id: 'a:2:unconnected:fail', action: 'clear' });
    expect(stalls()).toEqual([first, `stalled#${core.state.eventCount}`]);
    replays(core, open, log);
  });

  it('no stall between the two events of a Retry, nor while the end is being written', () => {
    const open = flow([sh('a')], [['start.out', 'a'], ['a.ok', 'done']]);
    const { core, emit } = simulate(parsed(open), happy({ a: () => ({ verdicts: ['fail'] }) }));
    emit({ t: 'hold_cleared', id: 'a:1:unconnected:fail', action: 'retry' });
    emit({ t: 'node_reactivate', node: 'a', reason: 'retry' });
    emit(core.activationEvent('a'));
    emit({ t: 'node_completed', node: 'a', iter: 2, generation: core.node('a').activeGen!, status: 'ok', verdicts: ['ok'], data: {} });
    expect(core.readyToEnd()).toBe(true);
    emit({ t: 'run_ended', outcome: 'completed', end_node: 'done' });
    expect(told(core).slice(1)).toEqual([`ended#${core.state.eventCount}`]);
  });

  it('nothing that comes after the end', () => {
    const { core, emit, log } = simulate(parsed(LINE), happy({ a: () => 'hang' }));
    emit({ t: 'run_stopped' });
    const end = `ended#${core.state.eventCount}`;
    emit({ t: 'hold', id: 'a:1:spawn_failed', node: 'a', iter: 1, reason: 'spawn_failed', detail: 'too late' });
    emit({ t: 'node_completed', node: 'a', iter: 1, generation: core.node('a').activeGen!, status: 'ok', verdicts: ['ok'], data: {} });
    expect(told(core)).toEqual([end]);
    replays(core, LINE, log);
  });

  it('a Retry that was cut short is known as one until it is finished', () => {
    const open = flow([sh('a')], [['start.out', 'a'], ['a.ok', 'done']]);
    const { core, emit } = simulate(parsed(open), happy({ a: () => ({ verdicts: ['fail'] }) }));
    expect(core.state.halfway).toBeNull();
    emit({ t: 'hold_cleared', id: 'a:1:unconnected:fail', action: 'retry' });
    expect(core.state.halfway).toEqual({ action: 'retry', node: 'a' });
    emit({ t: 'node_reactivate', node: 'a', reason: 'retry' });
    expect(core.state.halfway).toBeNull();
    emit(core.activationEvent('a'));
    emit({ t: 'node_completed', node: 'a', iter: 2, generation: core.node('a').activeGen!, status: 'ok', verdicts: ['fail'], data: {} });
    emit({ t: 'hold_cleared', id: 'a:2:unconnected:fail', action: 'clear' });
    expect(core.state.halfway).toBeNull();
    expect(told(core).at(-1)).toBe(`stalled#${core.state.eventCount}`);
  });

  it('the end of a run that was stopped, whether or not the log says that it ended', () => {
    const { core, emit } = simulate(parsed(LINE), happy({ a: () => 'hang' }));
    emit({ t: 'run_stopped' });
    emit({ t: 'run_ended', outcome: 'stopped', end_node: null });
    expect(core.state.lifecycle).toMatchObject([{ id: `ended#${core.state.eventCount - 1}`, outcome: 'stopped', end_node: null }]);
  });

  it('goes to the hooks that want it, each under an id of its own that stays the same', () => {
    const wf = parsed(flow([gate], [['start.out', 'review'], ['review.ok', 'done'], ['review.again', 'done']], [command({ events: ['gate'] }), command({ id: 'all' }), command({ id: 'off', enabled: false })]));
    const { core, log } = simulate(wf, happy());
    const intents = hookIntents(core);
    expect(intents.map((i) => `${i.hook.id} ${i.payload.event}`)).toEqual(['ping gate', 'all gate', 'all finish']);
    const { meta, startedAt, lifecycle } = core.state;
    expect(intents[0]!.payload).toEqual({
      version: 1, delivery_id: deliveryId({ run_id: meta!.run_id, started_at: startedAt }, lifecycle[0]!.id, 'ping'), transition_id: lifecycle[0]!.id, hook_id: 'ping', event: 'gate',
      run_id: meta!.run_id, workflow: 'ship', repo: meta!.repo, at: lifecycle[0]!.at, node: 'review', iter: 1, label: 'Review it',
    });
    expect(new Set(intents.map((i) => i.payload.delivery_id)).size).toBe(3);
    expect(hookIntents(replay(wf, log))).toEqual(intents);
    expect(deliveryId({ run_id: 'r', started_at: '1' }, 'x', 'h')).not.toBe(deliveryId({ run_id: 'r', started_at: '2' }, 'x', 'h')); // another run of that name
  });
});

// ---------------------------------------------------------------------------

/** A run that a test moves on by hand, and its deliveries. */
function rig(hook: object | object[], o: { dir?: string; core?: RunCore } = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(tmp, 'run-'));
  const file = path.join(dir, 'hook-deliveries.json');
  let core = o.core;
  if (!core) {
    core = simulate(WorkflowSchema.parse(flow([gate], [['start.out', 'review'], ['review.ok', 'done'], ['review.again', 'done']], [hook].flat())), () => 'hang').core;
    core.state.lifecycle.length = 0; // each test says what happens
    createDeliveryFile(file, core.state.meta!.run_id);
  }
  const log: string[] = [];
  const s = { current: true, changed: 0 };
  const open = () => {
    const h = new HookRunner({ file, core: core!, cwd: dir, env: () => ({ PATH: process.env.PATH!, WF_DATA_OLD: 'x', WF_RESULT_FILE: 'x' }), current: () => s.current, log: (m) => log.push(m), onChange: () => s.changed++, retryMs: 20 });
    cleanups.push(() => h.drain(0));
    return h;
  };
  let n = 100 + core.state.lifecycle.length;
  const happen = (l: Partial<Lifecycle> = {}) => void core!.state.lifecycle.push({ id: `gate/review/${++n}#${n}`, seq: n, event: 'gate', at: 't', node: 'review', iter: n, ...l });
  const read = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { settled: boolean; deliveries: HookDelivery[] });
  const states = () => read().deliveries.map((d) => d.state);
  return { dir, file, core, log, s, open, happen, read, states };
}
async function until<T>(what: string, f: () => T, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const node = (js: string, ...args: string[]) => ({ argv: [process.execPath, '-e', js, ...args] });
type Got = { headers: http.IncomingHttpHeaders; body: string; method?: string; url?: string };
async function server(answer: (n: number, res: http.ServerResponse) => void) {
  const got: Got[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push({ headers: req.headers, body, method: req.method, url: req.url });
      answer(got.length, res);
    });
  });
  await new Promise<void>((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  cleanups.push(() => (srv.closeAllConnections(), new Promise((r) => srv.close(r))));
  return { got, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/hook` };
}
const status = (code: number, text = '') => (_n: number, res: http.ServerResponse) => void res.writeHead(code).end(text);

const PAYLOAD: HookPayload = { version: 1, delivery_id: 'dlv_1', transition_id: 't', hook_id: 'h', run_id: 'r', workflow: 'w', repo: '/', event: 'gate', at: '' };
const WebhookOf = (url: string) => ({ type: 'webhook' as const, url, timeout_sec: 5 });

describe('a command hook', () => {
  it('is run as it is written, in the run\'s folder, with the notification on stdin and its ids in the environment', async () => {
    const evil = '$(touch pwned); `id` "x" && {{run.id}}';
    const js = 'const fs=require("fs");fs.writeFileSync("got.json",JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),stdin:JSON.parse(fs.readFileSync(0,"utf8")),env:Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(WF_|OWN)/.test(k)))}))';
    const r = rig(command({}, { ...node(js, evil), env: { OWN: '$HOME' } }));
    const h = r.open();
    r.happen({ event: 'hold', reason: 'dead_agent', detail: evil });
    h.note();
    await until('it ran', () => r.states()[0] === 'delivered');
    const got = JSON.parse(fs.readFileSync(path.join(r.dir, 'got.json'), 'utf8'));
    const d = r.read().deliveries[0]!;
    expect(got).toMatchObject({ argv: [evil], cwd: r.dir, stdin: { version: 1, delivery_id: d.delivery_id, detail: evil, label: 'Review it' } });
    expect(got.env).toEqual({ OWN: '$HOME', WF_HOOK_DELIVERY_ID: d.delivery_id, WF_HOOK_EVENT: 'hold', WF_HOOK_ID: 'ping', WF_RUN_ID: r.core.state.meta!.run_id, WF_WORKFLOW: 'ship' });
    expect(fs.existsSync(path.join(r.dir, 'pwned'))).toBe(false);
    expect(d).toMatchObject({ attempts: 1, exit_code: 0, error: null, owner_pid: process.pid });
    expect(fs.statSync(r.file).mode & 0o777).toBe(0o600);
  });

  it('that fails is not run again by itself; asked to, it is, under the same id', async () => {
    const r = rig(command({}, node('const fs=require("fs");fs.appendFileSync("ran",process.env.WF_HOOK_DELIVERY_ID+"\\n");if(!fs.existsSync("fixed")){console.error("\\x1b]0;evil\\x07no \\x1b[31mnetwork\\n");process.exit(3)}')));
    const h = r.open();
    r.happen();
    h.note();
    await until('it failed', () => !h.busy);
    const d = r.read().deliveries[0]!;
    expect(d).toMatchObject({ exit_code: 3, error: 'exit 3: no network', next_retry_at: null });
    expect(h.busy).toBe(false);
    expect(h.summary()).toMatchObject({ counts: { failed: 1 }, problems: [{ delivery_id: d.delivery_id, hook_id: 'ping', state: 'failed' }] });
    await new Promise((res) => setTimeout(res, 100));
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
    fs.writeFileSync(path.join(r.dir, 'fixed'), '');
    expect(await h.retry({ delivery_id: d.delivery_id })).toEqual([d.delivery_id]);
    expect(h.busy).toBe(true);
    await until('it was delivered', () => r.states()[0] === 'delivered');
    expect(lines(path.join(r.dir, 'ran'))).toEqual([d.delivery_id, d.delivery_id]);
    expect(r.read().deliveries[0]).toMatchObject({ attempts: 2, retries: 0 });
    await expect(h.retry({ delivery_id: d.delivery_id })).rejects.toThrow(/was delivered/);
    await expect(h.retry({ delivery_id: 'dlv_x' })).rejects.toThrow(/no delivery dlv_x/);
    await expect(h.retry({})).rejects.toThrow(/needs delivery_id or all/);
    expect(await h.retry({ all: true })).toEqual([]);
  });

  it('that is not there has failed; one that takes too long, or that something ended, may have done its work; all it started ends with it', async () => {
    const r = rig([command({}, { argv: ['/nonexistent/x'] }), command({ id: 'slow' }, { argv: ['sh', '-c', 'echo waiting; sleep 30 & echo $! > child; wait'], timeout_sec: 1 }), command({ id: 'shot' }, { argv: ['sh', '-c', 'touch shot; kill -9 $$'] }), command({ id: 'safe', idempotent: true, max_retries: 1 }, { argv: ['sh', '-c', 'echo x >> safe; sleep 30'], timeout_sec: 1 })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('all ended', () => !h.busy);
    expect(r.read().deliveries.map((d) => [d.state, d.attempts, d.error])).toEqual([['failed', 1, expect.stringMatching(/^could not start: .*ENOENT/)], ['unknown', 1, 'timed out after 1s: waiting'], ['unknown', 1, 'ended by SIGKILL'], ['failed', 2, 'timed out after 1s']]);
    expect(lines(path.join(r.dir, 'safe'))).toHaveLength(2); // its receiver knows a second one
    const pid = Number(lines(path.join(r.dir, 'child'))[0]);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('does not wait for what it leaves running, and need not read what it is told', async () => {
    const t0 = Date.now();
    const p = { version: 1, delivery_id: 'd', transition_id: 't', hook_id: 'h', run_id: 'r', workflow: 'w', repo: '/', event: 'gate', at: '', detail: 'x'.repeat(500_000) } as const;
    const s = sendCommand({ type: 'command', argv: ['sh', '-c', 'sleep 5 & exit 0'], timeout_sec: 30 }, p, { cwd: tmp, env: { PATH: process.env.PATH! } });
    expect(await s.done).toEqual({ result: 'delivered', exit_code: 0 });
    expect(Date.now() - t0).toBeLessThan(3000);
    await s.stop();
  });

  it('is told one thing at a time and in order; another hook does not wait for it', async () => {
    const js = 'const fs=require("fs");const n=JSON.parse(fs.readFileSync(0,"utf8")).iter;fs.appendFileSync("order","+"+n+"\\n");setTimeout(()=>fs.appendFileSync("order","-"+n+"\\n"),150)';
    const r = rig([command({}, node(js)), command({ id: 'quick' }, { argv: ['touch', 'quick'] })]);
    const h = r.open();
    for (const iter of [1, 2, 3]) r.happen({ iter });
    h.note();
    await until('the quick one ran', () => fs.existsSync(path.join(r.dir, 'quick')));
    expect(lines(path.join(r.dir, 'order')).length).toBeLessThan(6);
    await until('all are told', () => !h.busy);
    expect(lines(path.join(r.dir, 'order'))).toEqual(['+1', '-1', '+2', '-2', '+3', '-3']);
  });

  it('what it said is cut to a short line without anything a terminal would obey', () => {
    expect(snippet(`a\n\n\x1b[2Jb\x07\nc\n${'d'.repeat(900)}`)).toMatch(/^…d{300}$/);
    expect(snippet('one\r\ntwo\r\n')).toBe('one / two');
  });
});

describe('a webhook', () => {
  it('gets the notification as JSON, with the headers it wants and the delivery id only when asked for', async () => {
    const { got, url } = await server(status(204));
    const r = rig([webhook(url, {}, { headers: { Authorization: 'Bearer s3cret' } }), webhook(`${url}2`, { id: 'named' }, { idempotency_header: 'X-Id' }), webhook(`${url}3`, { id: 'safe', idempotent: true })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('all are told', () => !h.busy);
    got.sort((a, b) => a.url!.localeCompare(b.url!));
    const ds = r.read().deliveries;
    expect(ds.map((d) => [d.state, d.status_code])).toEqual(Array(3).fill(['delivered', 204]));
    expect(got.map((g) => JSON.parse(g.body).delivery_id)).toEqual(ds.map((d) => d.delivery_id));
    expect(got[0]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer s3cret' } });
    expect([got[0]!.headers['idempotency-key'], got[1]!.headers['idempotency-key'], got[1]!.headers['x-id'], got[2]!.headers['idempotency-key']]).toEqual([undefined, undefined, ds[1]!.delivery_id, ds[2]!.delivery_id]);
    expect(fs.readFileSync(r.file, 'utf8')).not.toContain('s3cret');
  });

  it('that refuses has failed; a redirect is not followed; what was never sent has failed too', async () => {
    const { got, url } = await server((_n, res) => void res.writeHead(302, { Location: '/elsewhere' }).end());
    const no = await server(status(500, 'no \x1b[31mroom\n'));
    const gone = await server(status(200));
    await cleanups.pop()!();
    const r = rig([webhook(url), webhook(no.url, { id: 'no' }), webhook(gone.url, { id: 'gone' })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('all ended', () => !h.busy);
    expect(r.read().deliveries.map((d) => [d.state, d.status_code, d.error])).toEqual([['failed', 302, 'HTTP 302: redirects are not followed'], ['failed', 500, 'HTTP 500: no room'], ['failed', null, expect.stringMatching(/^ECONNREFUSED/)]]);
    expect(got).toHaveLength(1);
  });

  it('gets one request for one attempt, whatever it answers', async () => {
    const { got, url } = await server((n, res) => void res.writeHead(n === 1 ? 421 : 204).end()); // `fetch` sends a second one by itself
    const r = rig(webhook(url));
    const h = r.open();
    r.happen();
    h.note();
    await until('it ended', () => !h.busy);
    await new Promise((res) => setTimeout(res, 100));
    expect(got).toHaveLength(1);
    expect(r.read().deliveries).toMatchObject([{ state: 'failed', attempts: 1, status_code: 421, error: 'HTTP 421', next_retry_at: null }]);
  });

  it.each([[302, 'HTTP 302: redirects are not followed'], [200, null], [500, /^HTTP 500: …?x+$/]])('that never ends its answer %d is hung up on', async (code, error) => {
    let closed = 0;
    const more = await server((_n, res) => {
      res.on('close', () => closed++);
      res.writeHead(code, { Location: '/elsewhere' });
      const t = setInterval(() => res.write('x'.repeat(5000)), 5);
      res.on('close', () => clearInterval(t));
    });
    const r = rig(webhook(more.url, {}, { timeout_sec: 20 }));
    const h = r.open();
    const t0 = Date.now();
    r.happen();
    h.note();
    await until('it ended', () => !h.busy && closed);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(more.got.map((g) => g.url)).toEqual(['/hook']);
    const d = r.read().deliveries[0]!;
    expect([d.state, d.status_code]).toEqual([code === 200 ? 'delivered' : 'failed', code]);
    if (error instanceof RegExp) expect(d.error).toMatch(error);
    else expect(d.error).toBe(error);
  });

  it('at an https address gets one request too', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key', '-out', 'cert'], { cwd: dir, stdio: 'ignore' });
    const [key, cert] = ['key', 'cert'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    const got: string[] = [];
    const srv = https.createServer({ key, cert }, (req, res) => {
      let text = '';
      req.on('data', (d) => (text += d)).on('end', () => (got.push(text), res.writeHead(204).end()));
    });
    await new Promise<void>((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((done) => (srv.closeAllConnections(), srv.close(done))));
    const t = WebhookOf(`https://127.0.0.1:${(srv.address() as net.AddressInfo).port}/`);
    // Nobody vouches for this certificate: nothing is sent.
    expect(await sendWebhook(t, PAYLOAD, false).done).toMatchObject({ result: 'failed', error: expect.stringMatching(/self.signed/i) });
    expect(got).toEqual([]);
    const known = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...known, cert!]);
    try {
      expect(await sendWebhook(t, PAYLOAD, false).done).toEqual({ result: 'delivered', status_code: 204 });
    } finally {
      tls.setDefaultCACertificates(known);
    }
    expect(got.map((g) => JSON.parse(g))).toEqual([PAYLOAD]);
  });

  it('that refuses and then says no more has refused all the same', async () => {
    const { url } = await server((_n, res) => void res.writeHead(503).write('busy'));
    const s = sendWebhook(WebhookOf(url), PAYLOAD, false);
    expect(await s.done).toEqual({ result: 'failed', status_code: 503, error: 'HTTP 503: busy' });
  });

  it('that a connection never reached got nothing: failed, whatever the reason', async () => {
    const plain = net.createServer((c) => void c.on('error', () => {}).resume().end('not tls\n'));
    await new Promise<void>((resolve, reject) => plain.once('error', reject).listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((r) => plain.close(r)));
    const at = (plain.address() as net.AddressInfo).port;
    expect(await sendWebhook(WebhookOf(`https://127.0.0.1:${at}/`), PAYLOAD, false).done).toMatchObject({ result: 'failed' });
    expect(await sendWebhook(WebhookOf('http://no-such-host.invalid/'), PAYLOAD, false).done).toMatchObject({ result: 'failed', error: expect.stringMatching(/ENOTFOUND|EAI_AGAIN/) });
  });

  it('has no header twice, and says itself what it sends, also for a workflow that was never checked', async () => {
    const { got, url } = await server(status(204));
    const headers = { 'content-type': 'text/plain', 'IDEMPOTENCY-key': 'mine', 'x-id': 'mine', 'X-Team': 'core' };
    await sendWebhook({ ...WebhookOf(url), headers, idempotency_header: 'X-Id' }, PAYLOAD, true).done;
    await sendWebhook({ ...WebhookOf(url), headers }, PAYLOAD, true).done;
    await sendWebhook({ ...WebhookOf(url), headers, idempotency_header: 'content-TYPE' }, PAYLOAD, true).done;
    expect(got.map((g) => [g.headers['content-type'], g.headers['x-team'], g.headers['x-id'], g.headers['idempotency-key']])).toEqual([['application/json', 'core', 'dlv_1', undefined], ['application/json', 'core', 'mine', 'dlv_1'], ['application/json', 'core', 'mine', 'dlv_1']]);
    expect(got[0]!.headers['content-length']).toBe(String(Buffer.byteLength(got[0]!.body)));
  });

  it('that does not answer may have got it: unknown, and not sent again', async () => {
    const slow = await server(() => {});
    const cut = await server((_n, res) => void res.destroy());
    const r = rig([webhook(slow.url, {}, { timeout_sec: 1 }), webhook(cut.url, { id: 'cut' })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('both ended', () => !h.busy);
    expect(r.read().deliveries.map((d) => [d.state, d.error])).toEqual([['unknown', 'no answer within 1s'], ['unknown', expect.stringMatching(/ECONNRESET/)]]);
    expect([slow.got.length, cut.got.length]).toEqual([1, 1]);
  });

  it('that takes a second one for the same is sent it again by itself, so often and no more', async () => {
    const third = await server((n, res) => (n === 1 ? res.destroy() : void res.writeHead(n < 3 ? 503 : 200).end()));
    const never = await server(status(503));
    const r = rig([webhook(third.url, { idempotent: true, max_retries: 3 }), webhook(never.url, { id: 'never', idempotent: true, max_retries: 2 })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('both ended', () => !h.busy);
    const [a, b] = r.read().deliveries as [HookDelivery, HookDelivery];
    expect([a.state, a.attempts, a.retries, b.state, b.attempts, b.retries]).toEqual(['delivered', 3, 2, 'failed', 3, 2]);
    expect(third.got.map((g) => g.headers['idempotency-key'])).toEqual(Array(3).fill(a.delivery_id));
    expect(new Set(third.got.map((g) => g.body)).size).toBe(1);
    expect(never.got).toHaveLength(3);
  });
});

describe('what is written down', () => {
  it('comes first: nothing is sent that could not be, and it is sent once it can', async () => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    const h = r.open();
    fs.chmodSync(r.dir, 0o500);
    cleanups.push(() => fs.chmodSync(r.dir, 0o700));
    r.happen();
    h.note();
    await new Promise((res) => setTimeout(res, 200));
    expect(h.summary()).toMatchObject({ counts: { pending: 1 }, blocked: expect.stringMatching(/hook-deliveries\.json cannot be written/) });
    expect(r.log.filter((l) => /nothing is sent/.test(l))).toHaveLength(1);
    expect(h.busy).toBe(true);
    fs.chmodSync(r.dir, 0o700);
    expect(fs.existsSync(path.join(r.dir, 'ran'))).toBe(false);
    r.happen();
    h.note();
    await until('both are told', () => !h.busy);
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(2);
    expect(h.summary().blocked).toBeUndefined();
  });

  it('says `attempting` while it is being sent', async () => {
    const r = rig(command({}, node('const fs=require("fs");fs.copyFileSync("hook-deliveries.json","then.json")')));
    const h = r.open();
    r.happen();
    h.note();
    await until('it ran', () => !h.busy);
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'then.json'), 'utf8')).deliveries).toMatchObject([{ state: 'attempting', attempts: 1, owner_pid: process.pid, finished_at: null }]);
  });

  it('a retry that cannot be written down is refused, and nothing changes', async () => {
    const r = rig(command({}, { argv: ['false'] }));
    const h = r.open();
    r.happen();
    h.note();
    await until('it failed', () => !h.busy);
    fs.chmodSync(r.dir, 0o500);
    cleanups.push(() => fs.chmodSync(r.dir, 0o700));
    await expect(h.retry({ all: true })).rejects.toThrow(/cannot be written/);
    expect(h.summary().counts).toMatchObject({ failed: 1, pending: 0 });
  });

  /** The file as an engine leaves it that dies while it sends. */
  async function died(r: ReturnType<typeof rig>) {
    r.happen();
    await r.open().drain(0);
    const f = r.read();
    Object.assign(f.deliveries[0]!, { state: 'attempting', attempts: 1, owner_instance: 'gone', owner_pid: spawnSync('true').pid, started_at: '2026-01-01T00:00:00Z' });
    fs.writeFileSync(r.file, JSON.stringify(f));
    return f.deliveries[0]!.delivery_id;
  }

  it('after a crash, what was being sent is unknown and not sent again, until somebody asks', async () => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    const id = await died(r);
    expect(readDeliveries(r.file)).toMatchObject([{ state: 'unknown', error: expect.stringMatching(/may have arrived/) }]); // also before an engine is there again
    const h = r.open();
    await until('it is written down', () => !h.busy);
    expect(r.read().deliveries).toMatchObject([{ state: 'unknown', next_retry_at: null, attempts: 1 }]);
    await new Promise((res) => setTimeout(res, 150));
    expect(lines(path.join(r.dir, 'ran'))).toEqual([]);
    expect(h.busy).toBe(false);
    await h.retry({ all: true });
    await until('it was delivered', () => r.states()[0] === 'delivered');
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
    expect(r.read().deliveries).toMatchObject([{ delivery_id: id, attempts: 2 }]);
  });

  it('an idempotent one is sent again after a crash, under the same id, if it may be', async () => {
    const { got, url } = await server(status(200));
    const r = rig(webhook(url, { idempotent: true, max_retries: 1 }));
    const id = await died(r);
    const h = r.open();
    expect(h.summary().problems).toMatchObject([{ state: 'unknown', next_retry_at: expect.any(String) }]);
    await until('it was delivered', () => !h.busy);
    expect(got.map((g) => g.headers['idempotency-key'])).toEqual([id]);
    expect(r.read().deliveries).toMatchObject([{ state: 'delivered', attempts: 2, retries: 1 }]);

    const never = rig(webhook(url, { idempotent: true }));
    await died(never);
    const n = never.open();
    await until('it is written down', () => !n.busy);
    expect(never.states()).toEqual(['unknown']);
    expect(got).toHaveLength(1);
  });

  it('what was never begun is sent by the next engine: once, however often the log is replayed', async () => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    r.happen(); // logged, and the engine died before it wrote anything of it down
    const h = r.open();
    await until('it was delivered', () => !h.busy);
    h.close();
    for (let i = 0; i < 3; i++) expect(r.open().busy).toBe(false);
    await new Promise((res) => setTimeout(res, 100));
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
  });

  it.each([['is gone', (f: string) => fs.rmSync(f)], ['is broken', (f: string) => fs.writeFileSync(f, '{"version":1,"deliv')]])('when the file %s, what happened before is unknown and what happens next is told', async (_what, harm) => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    r.happen();
    harm(r.file);
    const h = r.open();
    await until('it is written down', () => !h.busy);
    expect(r.read().deliveries).toMatchObject([{ state: 'unknown', attempts: 0 }]);
    r.happen();
    h.note();
    await until('the new one is told', () => !h.busy);
    expect(r.states()).toEqual(['unknown', 'delivered']);
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
  });

  it('says when nothing is left to do for an ended run', async () => {
    const r = rig(command({ events: ['finish'] }, { argv: ['sleep', '0.2'] }));
    const h = r.open();
    expect(hooksUnsettled(r.file)).toBe(true); // it has not ended
    r.core.state.ended = { outcome: 'completed', node: 'done', at: 't' };
    r.happen({ id: 'ended#200', event: 'finish' });
    h.note();
    await until('it is being told', () => r.states().length);
    expect(r.read()).toMatchObject({ settled: false, deliveries: [{ state: 'attempting' }] });
    await until('it is told', () => !h.busy);
    expect(hooksUnsettled(r.file)).toBe(false);
    expect(hooksUnsettled(path.join(tmp, 'none.json'))).toBe(false);
  });

  it('an engine that exits waits a moment for what it is sending; what it has to cut short is unknown', async () => {
    const r = rig([command({}, { argv: ['sleep', '0.2'] }), command({ id: 'long' }, { argv: ['sh', '-c', 'echo $$ > pid; trap "" TERM; sleep 30 & wait; sleep 30'] })]);
    const h = r.open();
    r.happen();
    h.note();
    const pid = Number(await until('it runs', () => lines(path.join(r.dir, 'pid'))[0]));
    r.happen();
    h.note();
    await h.drain(500);
    expect(r.read().deliveries.map((d) => [d.hook_id, d.state])).toEqual([['ping', 'delivered'], ['long', 'unknown'], ['ping', 'pending'], ['long', 'pending']]);
    expect(() => process.kill(-pid, 0)).toThrow();
    await expect(h.retry({ all: true })).rejects.toThrow(/being closed/);
  });

  it('a hook is told in order also while something waits to be sent again; another hook goes on', async () => {
    const flaky = await server((n, res) => void res.writeHead(n < 3 ? 503 : 200).end());
    const other = await server(status(200));
    const r = rig([webhook(flaky.url, { idempotent: true, max_retries: 3 }), webhook(other.url, { id: 'other' })]);
    const h = r.open();
    r.happen({ id: 'stalled#1', event: 'hold', reason: 'stalled' });
    h.note();
    await until('it waits', () => h.summary().problems[0]?.next_retry_at);
    r.happen({ id: 'ended#2', event: 'finish', outcome: 'completed' });
    h.note();
    await until('the other one is told of both', () => other.got.length === 2);
    await until('all are told', () => !h.busy);
    const order = (g: Got[]) => g.map((x) => JSON.parse(x.body).transition_id);
    expect(order(flaky.got)).toEqual(['stalled#1', 'stalled#1', 'stalled#1', 'ended#2']);
    expect(order(other.got)).toEqual(['stalled#1', 'ended#2']);
  });

  describe('a file that is not as an engine leaves it', () => {
    /** One notification, delivered; then `harm` is done to its record. */
    const delivered = async (hook: object, harm: (f: { run_id: string; deliveries: Record<string, unknown>[] }) => void) => {
      const r = rig(hook);
      const h = r.open();
      r.happen();
      h.note();
      await until('it was delivered', () => !h.busy);
      await h.drain(0);
      const f = JSON.parse(fs.readFileSync(r.file, 'utf8'));
      harm(f);
      fs.writeFileSync(r.file, JSON.stringify(f));
      return r;
    };
    it.each<[string, (f: { run_id: string; deliveries: Record<string, unknown>[] }) => void]>([
      ['a field is missing', (f) => delete f.deliveries[0]!.next_retry_at],
      ['a delivered one is due', (f) => (f.deliveries[0]!.next_retry_at = '2020-01-01T00:00:00Z')],
      ['a count is none', (f) => (f.deliveries[0]!.attempts = '1')],
      ['it was delivered without an attempt', (f) => (f.deliveries[0]!.attempts = 0)],
      ['an event is unknown', (f) => (f.deliveries[0]!.event = 'later')],
      ['a time is none', (f) => (f.deliveries[0]!.started_at = 'then')],
      ['a row is there twice', (f) => f.deliveries.push(f.deliveries[0]!)],
      ['a row says it is about something else', (f) => (f.deliveries[0]!.transition_id = 'gate/review/7#7')],
      ['it is of another run', (f) => (f.run_id = 'other')],
    ])('%s: what happened before is unknown, and none of it is sent again', async (_what, harm) => {
      const { got, url } = await server(status(200));
      const r = await delivered(webhook(url, { idempotent: true, max_retries: 5 }), harm);
      const h = r.open();
      await new Promise((res) => setTimeout(res, 150));
      expect(got).toHaveLength(1);
      expect(h.busy).toBe(false);
      expect(r.states()).toEqual(['unknown']);
      expect(fs.existsSync(`${r.file}.unreadable`)).toBe(true);
    });

    it('a time to send again means nothing for a hook that may not, or that has used it up', async () => {
      const { got, url } = await server(status(500));
      for (const o of [{}, { idempotent: true, max_retries: 0 }]) {
        const r = await delivered(webhook(url, o), (f) => (f.deliveries[0]!.next_retry_at = '2020-01-01T00:00:00Z'));
        const sent = got.length;
        const h = r.open();
        await new Promise((res) => setTimeout(res, 100));
        expect(got).toHaveLength(sent);
        expect(h.busy).toBe(false);
        expect(r.read().deliveries).toMatchObject([{ state: 'failed', next_retry_at: null }]);
      }
    });
  });

  describe('a disk that does not do as it should', () => {
    afterEach(() => void vi.restoreAllMocks());
    type Handle = Awaited<ReturnType<typeof fs.promises.open>>;
    /** Every write of the file goes through `on`, which may change how `write` behaves. Counts the writes begun. */
    const disk = (r: { file: string }, on: (n: number, h: Handle) => unknown) => {
      const real = fs.promises.open.bind(fs.promises);
      const s = { n: 0 };
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...a) => {
        const h = await real(...a);
        if (String(a[0]).includes(`.${path.basename(r.file)}.`)) await on(++s.n, h);
        return h;
      });
      return s;
    };
    const bytewise = (h: Handle) => {
      const write = h.write.bind(h) as (b: Uint8Array, at: number, n: number) => ReturnType<Handle['write']>;
      h.write = ((b: Uint8Array, at: number, n: number) => write(b, at, Math.min(n, 7))) as never;
    };
    const kinds: [string, () => Promise<{ hook: object; sent: (dir: string) => number }>][] = [
      ['a command', async () => ({ hook: command({}, node('const fs=require("fs");fs.appendFileSync("ran",fs.readFileSync("hook-deliveries.json","utf8").replaceAll("\\n","")+"\\n")')), sent: (dir) => lines(path.join(dir, 'ran')).length })],
      ['a webhook', async () => {
        const { got, url } = await server(status(200));
        return { hook: webhook(url), sent: () => got.length };
      }],
    ];

    it.each(kinds)('%s is sent only with a whole record on disk, though each write takes a part', async (_what, make) => {
      const { hook, sent } = await make();
      const r = rig(hook);
      const seen: string[] = [];
      disk(r, (_n, h) => (bytewise(h), seen.push(fs.readFileSync(r.file, 'utf8'))));
      const h = r.open();
      r.happen();
      h.note();
      await until('it was delivered', () => !h.busy);
      expect(sent(r.dir)).toBe(1);
      expect(JSON.parse(seen[1]!).deliveries).toMatchObject([{ state: 'attempting' }]); // what the second write replaced
      expect(r.states()).toEqual(['delivered']);
      if (fs.existsSync(path.join(r.dir, 'ran'))) expect(JSON.parse(lines(path.join(r.dir, 'ran'))[0]!).deliveries).toMatchObject([{ state: 'attempting' }]);
    });

    it.each(kinds.flatMap(([what, make]) => ([
      ['throws', (h: Handle) => (h.write = (async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }) as never)],
      ['takes nothing', (h: Handle) => (h.write = (async () => ({ bytesWritten: 0, buffer: Buffer.alloc(0) })) as never)],
      ['fails to flush', (h: Handle) => (h.sync = (async () => { throw Object.assign(new Error('io'), { code: 'EIO' }); }) as never)],
    ] as [string, (h: Handle) => unknown][]).map(([how, harm]) => [what, how, make, harm] as const)))('%s is not sent when the write before it %s; the record stays whole, and it is sent once later', async (_what, _how, make, harm) => {
      const { hook, sent } = await make();
      const r = rig(hook);
      const before = fs.readFileSync(r.file, 'utf8');
      let broken = true;
      const w = disk(r, (_n, h) => broken && harm(h));
      const h = r.open();
      r.happen();
      h.note();
      await until('a write failed', () => h.summary().blocked);
      expect([sent(r.dir), fs.readFileSync(r.file, 'utf8')]).toEqual([0, before]);
      await until('it was tried again', () => w.n > 1);
      expect(sent(r.dir)).toBe(0);
      broken = false;
      await until('it was delivered', () => !h.busy);
      expect([sent(r.dir), r.states()]).toEqual([1, ['delivered']]);
      expect(fs.readdirSync(r.dir).filter((x) => x.endsWith('.tmp'))).toEqual([]); // of none of the tries
    });

    it('how it ended is not forgotten when that cannot be written at once', async () => {
      const { got, url } = await server(status(200));
      const r = rig(webhook(url));
      let broken = true;
      disk(r, (n, h) => n > 1 && broken && (h.write = (async () => { throw Object.assign(new Error('io'), { code: 'EIO' }); }) as never));
      const h = r.open();
      r.happen();
      h.note();
      await until('it could not be written', () => h.summary().blocked);
      expect(h.summary().counts.delivered).toBe(1);
      expect([r.states(), h.busy]).toEqual([['attempting'], true]);
      broken = false;
      await until('it is written', () => !h.busy);
      expect([r.states(), got.length]).toEqual([['delivered'], 1]);
    });

    it('an engine that exits tries again to write how it ended', async () => {
      const { got, url } = await server(status(200));
      const r = rig(webhook(url));
      let broken = true;
      disk(r, (n, h) => n > 1 && broken && (h.write = (async () => { throw new Error('io'); }) as never));
      const h = r.open();
      r.happen();
      h.note();
      await until('it could not be written', () => h.summary().blocked);
      setTimeout(() => (broken = false), 60);
      await h.drain(0);
      expect([r.states(), got.length]).toEqual([['delivered'], 1]);
    });

    it('a slow one keeps nobody waiting, and nothing is sent before it is done', async () => {
      const { got, url } = await server(status(200));
      const r = rig(webhook(url));
      let go = () => {};
      const slow = new Promise<void>((res) => (go = res));
      disk(r, () => slow);
      const h = r.open();
      const sync = vi.spyOn(fs, 'fsyncSync');
      r.happen();
      const t0 = performance.now();
      h.note();
      expect(performance.now() - t0).toBeLessThan(50);
      await new Promise((res) => setTimeout(res, 100));
      expect([got.length, h.busy, sync.mock.calls.length]).toEqual([0, true, 0]);
      go();
      await until('it was delivered', () => !h.busy);
      expect(got).toHaveLength(1);
    });

    it('one that never answers does not keep an engine from exiting; what was not sent stays to be sent', async () => {
      const { got, url } = await server(status(200));
      const r = rig(webhook(url));
      let go = () => {};
      const never = new Promise<void>((res) => (go = res));
      cleanups.push(() => (go(), new Promise((res) => setTimeout(res, 50))));
      disk(r, () => never);
      const h = r.open();
      r.happen();
      h.note();
      await new Promise((res) => setTimeout(res, 20));
      const t0 = Date.now();
      await h.drain(50);
      expect(Date.now() - t0).toBeLessThan(2500);
      expect([got.length, r.states()]).toEqual([0, []]);
    });
  });

  it('a file is replaced as a whole or not at all, in one piece or in parts', async () => {
    const file = path.join(fs.mkdtempSync(path.join(tmp, 'atomic-')), 'f');
    const text = 'é'.repeat(1000);
    const real = fs.writeSync;
    const part = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, b: Uint8Array, at: number, n: number) => real(fd, b, at, Math.min(n, 9))) as never);
    try {
      writeFileAtomic(file, text);
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      part.mockImplementation((() => 0) as never);
      expect(() => writeFileAtomic(file, 'new')).toThrow(/nothing more could be written/);
      part.mockImplementation((() => { throw new Error('full'); }) as never);
      expect(() => writeFileAtomic(file, 'new')).toThrow('full');
    } finally {
      part.mockRestore();
    }
    expect(await writeFileAtomicAsync(file, 'new', 0o600, () => false)).toBe(false);
    expect([fs.readFileSync(file, 'utf8'), fs.readdirSync(path.dirname(file))]).toEqual([text, ['f']]);
    expect(await writeFileAtomicAsync(file, 'new', 0o600)).toBe(true);
    expect([fs.readFileSync(file, 'utf8'), fs.readdirSync(path.dirname(file))]).toEqual(['new', ['f']]);
  });

  it.each([['that is cut short', 0], ['that is waited for', 1]])('a run that ends while its engine exits, during something %s: the next engine tells the end', async (_what, slow) => {
    const { got, url } = await server(status(200));
    const r = rig([command({ events: ['gate'] }, { argv: ['sleep', '0.3'] }), webhook(url, { events: ['finish'] })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('it is being told', () => r.states()[0] === 'attempting');
    const drained = h.drain(slow ? 2000 : 0);
    r.core.state.ended = { outcome: 'stopped', node: null, at: 't' };
    r.happen({ id: 'ended#200', event: 'finish', outcome: 'stopped' });
    h.note();
    await drained;
    await h.drain(0);
    expect(got).toHaveLength(0);
    expect(r.read()).toMatchObject({ settled: false, deliveries: [{ state: slow ? 'delivered' : 'unknown' }, { transition_id: 'ended#200', state: 'pending' }] });
    expect(hooksUnsettled(r.file)).toBe(true);
    const next = r.open();
    await until('the end is told', () => !next.busy);
    expect(got).toHaveLength(1);
    expect(hooksUnsettled(r.file)).toBe(false);
  });

  it('nothing is sent, or written, for a run whose folder is gone', async () => {
    const r = rig(command({}, { argv: ['touch', 'ran'] }));
    const h = r.open();
    r.s.current = false;
    fs.rmSync(r.file);
    r.happen();
    h.note();
    await new Promise((res) => setTimeout(res, 100));
    expect(fs.readdirSync(r.dir)).toEqual([]);
  });
});
