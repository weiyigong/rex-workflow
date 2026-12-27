/**
 * Phase 4c: notification hooks. What a workflow may say of them, what a run has to tell (from its log alone),
 * and what becomes of each notification: written down before it is sent, sent once unless its receiver knows a
 * second one, never in the run's way.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Lifecycle, RunCore, replay } from '../../src/engine/core.ts';
import { type HookDelivery, HookRunner, createDeliveryFile, deliveryId, hookIntents, hooksUnsettled, readDeliveries, sendCommand, snippet } from '../../src/engine/hooks.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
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
    createDeliveryFile(file, 'r1');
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
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  cleanups.push(() => (srv.closeAllConnections(), new Promise((r) => srv.close(r))));
  return { got, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/hook` };
}
const status = (code: number, text = '') => (_n: number, res: http.ServerResponse) => void res.writeHead(code).end(text);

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
    await until('it failed', () => r.states()[0] === 'failed');
    const d = r.read().deliveries[0]!;
    expect(d).toMatchObject({ exit_code: 3, error: 'exit 3: no network', next_retry_at: null });
    expect(h.busy).toBe(false);
    expect(h.summary()).toMatchObject({ counts: { failed: 1 }, problems: [{ delivery_id: d.delivery_id, hook_id: 'ping', state: 'failed' }] });
    await new Promise((res) => setTimeout(res, 100));
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
    fs.writeFileSync(path.join(r.dir, 'fixed'), '');
    expect(h.retry({ delivery_id: d.delivery_id })).toEqual([d.delivery_id]);
    expect(h.busy).toBe(true);
    await until('it was delivered', () => r.states()[0] === 'delivered');
    expect(lines(path.join(r.dir, 'ran'))).toEqual([d.delivery_id, d.delivery_id]);
    expect(r.read().deliveries[0]).toMatchObject({ attempts: 2, retries: 0 });
    expect(() => h.retry({ delivery_id: d.delivery_id })).toThrow(/was delivered/);
    expect(() => h.retry({ delivery_id: 'dlv_x' })).toThrow(/no delivery dlv_x/);
    expect(() => h.retry({})).toThrow(/needs delivery_id or all/);
    expect(h.retry({ all: true })).toEqual([]);
  });

  it('that is not there, or takes too long, fails; all it started ends with it', async () => {
    const r = rig([command({}, { argv: ['/nonexistent/x'] }), command({ id: 'slow' }, { argv: ['sh', '-c', 'echo waiting; sleep 30 & echo $! > child; wait'], timeout_sec: 1 })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('both ended', () => !h.busy);
    expect(r.read().deliveries.map((d) => [d.state, d.error])).toEqual([['failed', expect.stringMatching(/^could not start: .*ENOENT/)], ['failed', 'timed out after 1s: waiting']]);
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

  it('that does not answer may have got it: unknown, and not sent again', async () => {
    const slow = await server(() => {});
    const cut = await server((_n, res) => void res.destroy());
    const r = rig([webhook(slow.url, {}, { timeout_sec: 1 }), webhook(cut.url, { id: 'cut' })]);
    const h = r.open();
    r.happen();
    h.note();
    await until('both ended', () => !h.busy);
    expect(r.read().deliveries.map((d) => [d.state, d.error])).toEqual([['unknown', 'no answer within 1s'], ['unknown', expect.any(String)]]);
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
    await until('it failed', () => r.states()[0] === 'failed');
    fs.chmodSync(r.dir, 0o500);
    cleanups.push(() => fs.chmodSync(r.dir, 0o700));
    expect(() => h.retry({ all: true })).toThrow(/cannot be written/);
    expect(h.summary().counts).toMatchObject({ failed: 1, pending: 0 });
  });

  /** The file as an engine leaves it that dies while it sends. */
  function died(r: ReturnType<typeof rig>) {
    r.happen();
    r.open().close();
    const f = r.read();
    Object.assign(f.deliveries[0]!, { state: 'attempting', attempts: 1, owner_instance: 'gone', owner_pid: spawnSync('true').pid, started_at: 'then' });
    fs.writeFileSync(r.file, JSON.stringify(f));
    return f.deliveries[0]!.delivery_id;
  }

  it('after a crash, what was being sent is unknown and not sent again, until somebody asks', async () => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    const id = died(r);
    expect(readDeliveries(r.file)).toMatchObject([{ state: 'unknown', error: expect.stringMatching(/may have arrived/) }]); // also before an engine is there again
    const h = r.open();
    expect(r.read().deliveries).toMatchObject([{ state: 'unknown', next_retry_at: null, attempts: 1 }]);
    await new Promise((res) => setTimeout(res, 150));
    expect(lines(path.join(r.dir, 'ran'))).toEqual([]);
    expect(h.busy).toBe(false);
    h.retry({ all: true });
    await until('it was delivered', () => r.states()[0] === 'delivered');
    expect(lines(path.join(r.dir, 'ran'))).toHaveLength(1);
    expect(r.read().deliveries).toMatchObject([{ delivery_id: id, attempts: 2 }]);
  });

  it('an idempotent one is sent again after a crash, under the same id, if it may be', async () => {
    const { got, url } = await server(status(200));
    const r = rig(webhook(url, { idempotent: true, max_retries: 1 }));
    const id = died(r);
    const h = r.open();
    expect(r.read().deliveries).toMatchObject([{ state: 'unknown', next_retry_at: expect.any(String) }]);
    await until('it was delivered', () => !h.busy);
    expect(got.map((g) => g.headers['idempotency-key'])).toEqual([id]);
    expect(r.read().deliveries).toMatchObject([{ state: 'delivered', attempts: 2, retries: 1 }]);

    const never = rig(webhook(url, { idempotent: true }));
    died(never);
    expect(never.open().busy).toBe(false);
    expect(got).toHaveLength(1);
  });

  it('what was never begun is sent by the next engine: once, however often the log is replayed', async () => {
    const r = rig(command({}, node('require("fs").appendFileSync("ran","x\\n")')));
    r.happen(); // logged, and the engine died before it wrote anything of it down
    const h = r.open();
    await until('it was delivered', () => r.states()[0] === 'delivered');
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
    expect(r.read()).toMatchObject({ settled: false, deliveries: [{ state: 'pending' }] });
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
    expect(() => h.retry({ all: true })).toThrow(/being closed/);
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
