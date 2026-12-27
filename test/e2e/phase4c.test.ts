/** Phase 4c against real Rex panes, a real daemon, real commands and a real local HTTP server, on the isolated Rex server only. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HookDelivery } from '../../src/engine/hooks.ts';
import { BIN, type Env, SERVER, cli, daemonPid, events, ipc, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    cleanups.length = 0;
  }
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 10_000 });
const flow = (nodes: object[], edges: [string, string, object?][], notifications: object[] = []) => ({
  version: 1, name: 'wf',
  nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end', outcome: 'completed' }],
  edges: edges.map(([from, to, o]) => ({ from, to, ...o })), ...(notifications.length ? { notifications } : {}),
});
const sh = (id: string, cmd: string) => ({ id, type: 'shell', cmd });
const ONE = (hooks: object[]) => flow([sh('a', 'true')], [['start.out', 'a'], ['a.ok', 'done'], ['a.fail', 'done']], hooks);
const ALL = ['gate', 'hold', 'finish'];
const command = (id: string, argv: string[], o: object = {}, t: object = {}) => ({ id, events: ALL, target: { type: 'command', argv, ...t }, ...o });
const webhook = (id: string, url: string, o: object = {}, t: object = {}) => ({ id, events: ALL, target: { type: 'webhook', url, ...t }, ...o });
/** A script that writes the id in its environment and what it is told to `out`, a line each time. */
const tell = (out: string) => `#!/bin/sh\nprintf '%s %s\\n' "$WF_HOOK_DELIVERY_ID" "$(cat)" >> "${out}"\n`;

interface Told { version: number; delivery_id: string; transition_id: string; hook_id: string; event: string; run_id: string; workflow: string; repo: string; node?: string; reason?: string; outcome?: string }
interface Post { method: string; headers: http.IncomingHttpHeaders; body: Told }
/** A server that keeps what it is sent; `answer` gives the status, or null to never answer. */
async function receiver(answer: (n: number) => number | null = () => 204): Promise<{ url: string; posts: Post[] }> {
  const posts: Post[] = [];
  const srv = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => {
      posts.push({ method: req.method!, headers: req.headers, body: JSON.parse(text) as Told });
      const code = answer(posts.length);
      if (code !== null) res.writeHead(code).end();
    });
  });
  await new Promise<void>((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((done) => (srv.closeAllConnections(), srv.close(done))));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`, posts };
}

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const told = (file: string) => lines(file).map((l) => ({ id: l.slice(0, l.indexOf(' ')), body: JSON.parse(l.slice(l.indexOf(' ') + 1)) as Told }));
async function start(e: Env, run: string) {
  cleanups.push(() => teardown(e, run));
  const r = await cli(e, ['run', 'wf', '--input', 'the task', '--run-id', run]);
  expect(r.code, r.stderr).toBe(0);
}
async function ended(e: Env, run: string, ms = 60_000): Promise<void> {
  const over = await waitFor('the run ended', () => events(e, run).find((x) => x.t === 'run_ended'), ms).catch(async (err: Error) => {
    throw new Error(`${err.message}\n${JSON.stringify((await status(e, run)).nodes, null, 1)}`);
  });
  expect(over).toMatchObject({ outcome: 'completed' });
}
const held = (e: Env, run: string, node: string, reason: string) => waitFor(`${node} held: ${reason}`, async () => (await status(e, run)).nodes.find((n) => n.id === node)?.holds?.find((h) => h.reason === reason));
const act = async (e: Env, ...args: string[]) => {
  const r = await cli(e, args);
  expect(r.code, `${args.join(' ')}\n${r.stderr}`).toBe(0);
  return r.stdout;
};
/** Kills the daemon and starts the next one, which is told of no run: what it takes up it found by itself. */
async function another(e: Env): Promise<void> {
  const pid = daemonPid(e)!;
  process.kill(pid, 'SIGKILL');
  await waitFor('the daemon is gone', () => daemonPid(e) !== pid);
  ipc(e, 'hello', {});
}
/** The file as it is, not as the CLI reads it. */
const onDisk = (e: Env, run: string) => (JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'engine', 'hook-deliveries.json'), 'utf8')) as { deliveries: HookDelivery[] }).deliveries;
const hooksJson = async (e: Env, run: string) => JSON.parse(await act(e, 'hooks', '--run', run, '--json')) as HookDelivery[];
const settled = (e: Env, run: string, n: number) => waitFor(`${n} notifications settled`, () => {
  const ds = onDisk(e, run);
  return ds.length === n && ds.every((d) => !['pending', 'attempting'].includes(d.state) && !d.next_retry_at) ? ds : null;
});

describe.skipIf(!ok)('Phase 4c acceptance (isolated Rex)', () => {
  it('4c.1 · a command and a webhook are told of a dead end, a loop that ran out, a gate and the end, each once and under one id', async () => {
    const { url, posts } = await receiver();
    const e = makeEnv('tell', flow(
      [sh('a', 'test -e ../a-ok'), sh('b', 'test -e ../b-ok'), { id: 'ask', type: 'gate', label: 'Go on; $(touch ../pwned)?' }],
      [['start.out', 'a'], ['a.ok', 'b'], ['b.ok', 'ask'], ['b.fail', 'b', { loop: true, max_traversals: 1 }], ['ask.approved', 'done'], ['ask.rejected', 'done']],
      [command('ping', ['./tell.sh']), webhook('web', url, { idempotent: true }, { headers: { 'X-Team': 'core' } })],
    ), {}, {}, (repo) => fs.writeFileSync(path.join(repo, 'tell.sh'), tell(path.join(repo, '..', 'told')), { mode: 0o755 }));
    const out = path.join(e.dir, 'told');
    await start(e, 'tell');
    await held(e, 'tell', 'a', 'unconnected_port');
    fs.writeFileSync(path.join(e.dir, 'a-ok'), '');
    await act(e, 'recover', 'a', 'retry', '--run', 'tell');
    await held(e, 'tell', 'b', 'loop_exhausted');
    fs.writeFileSync(path.join(e.dir, 'b-ok'), '');
    await act(e, 'recover', 'b', 'retry', '--run', 'tell');
    await waitFor('the gate', async () => (await status(e, 'tell')).nodes.find((n) => n.id === 'ask')?.status === 'waiting on you');
    expect(ipc(e, 'gate_decide', { run_id: 'tell', node: 'ask', iter: 1, choice: 'approved', note: null, confirm_sha: null })).toMatchObject({ ok: true });
    await ended(e, 'tell');
    const ds = await settled(e, 'tell', 8);
    expect(ds.map((d) => [d.state, d.attempts])).toEqual(Array(8).fill(['delivered', 1]));
    const want = [['hold', 'a', 'unconnected_port'], ['hold', 'b', 'loop_exhausted'], ['gate', 'ask', undefined], ['finish', undefined, undefined]];
    const got = told(out);
    expect(got.map((t) => [t.body.event, t.body.node, t.body.reason])).toEqual(want);
    expect(posts.map((p) => [p.body.event, p.body.node, p.body.reason])).toEqual(want);
    for (const t of got) expect(t.id).toBe(t.body.delivery_id);
    for (const p of posts) expect([p.method, p.headers['content-type'], p.headers['idempotency-key'], p.headers['x-team']]).toEqual(['POST', 'application/json', p.body.delivery_id, 'core']);
    expect(got[0]!.body).toMatchObject({ version: 1, hook_id: 'ping', run_id: 'tell', workflow: 'wf' });
    expect(got[0]!.body.transition_id).toMatch(/^hold\/a:1:unconnected:fail#\d+$/);
    expect(got[1]!.body.transition_id).toMatch(/^hold\/b:2:exhausted:b\.fail->b#\d+$/);
    expect(got[2]!.body.transition_id).toMatch(/^gate\/ask\/1#\d+$/);
    expect(got[3]!.body).toMatchObject({ transition_id: expect.stringMatching(/^ended#\d+$/), outcome: 'completed' });
    // Both are told of the same things, under ids of their own, which are those on disk.
    expect(posts.map((p) => p.body.transition_id)).toEqual(got.map((t) => t.body.transition_id));
    expect(new Set([...got.map((t) => t.id), ...posts.map((p) => p.body.delivery_id)])).toEqual(new Set(ds.map((d) => d.delivery_id)));
    expect(fs.existsSync(path.join(e.dir, 'pwned'))).toBe(false);
    expect(JSON.stringify(events(e, 'tell'))).not.toContain('dlv_');
    // Another daemon that replays the log has nothing to add.
    await another(e);
    await new Promise((r) => setTimeout(r, 1500));
    expect([told(out).length, posts.length, onDisk(e, 'tell').length]).toEqual([4, 4, 8]);
  }, 120_000);

  it('4c.2 · a hook that fails and a slow one stay in view and out of the way; once put right, a retry gets through', async () => {
    const e = makeEnv('slow', ONE([command('bad', ['./bad.sh']), command('slow', ['./slow.sh'])]), {}, {}, (repo) => {
      fs.writeFileSync(path.join(repo, 'bad.sh'), '#!/bin/sh\necho "no route to pager" >&2\nexit 3\n', { mode: 0o755 });
      fs.writeFileSync(path.join(repo, 'slow.sh'), `#!/bin/sh\nuntil [ -e "${path.join(repo, '..', 'go')}" ]; do sleep 0.1; done\n`, { mode: 0o755 });
    });
    await start(e, 'slow');
    await ended(e, 'slow');
    const bad = await waitFor('the failure', () => onDisk(e, 'slow').find((d) => d.state === 'failed'));
    expect(onDisk(e, 'slow').find((d) => d.hook_id === 'slow')!.state).toBe('attempting'); // the run ended all the same
    const s = await status(e, 'slow');
    expect([s.state, s.detail]).toEqual(['ended', 'completed']);
    expect(s.hooks).toMatchObject({ counts: { failed: 1, attempting: 1 }, problems: [{ hook_id: 'bad', state: 'failed', error: expect.stringContaining('no route to pager') }] });
    const plain = await act(e, 'status', '--run', 'slow');
    expect(plain).toContain('notifications: 1 attempting, 1 failed');
    expect(plain).toContain('rex-wf hooks retry --run slow --all');
    const block = (events(e, 'slow').find((x) => x.t === 'rex_session') as { canvas_block: string }).canvas_block;
    await waitFor('the canvas says so', () => rex(['capture', '-s', block, '-b', block]).includes('notifications: 1 failed'), 15_000);
    fs.writeFileSync(path.join(e.dir, 'go'), '');
    await settled(e, 'slow', 2);
    expect(await act(e, 'hooks', '--run', 'slow')).toMatch(/failed +bad +ended#\d+ +1x +dlv_\w+\n +.*no route to pager/);
    const still = await cli(e, ['hooks', 'retry', '--run', 'slow', bad.delivery_id]);
    expect([still.code, /failed +bad .* 2x/.test(still.stdout)], still.stdout + still.stderr).toEqual([1, true]);
    fs.writeFileSync(path.join(e.repo, 'bad.sh'), '#!/bin/sh\nexit 0\n');
    expect(await act(e, 'hooks', 'retry', '--run', 'slow', '--all')).toMatch(/delivered +bad .* 3x/);
    expect((await hooksJson(e, 'slow')).map((d) => [d.hook_id, d.state, d.attempts]).sort()).toEqual([['bad', 'delivered', 3], ['slow', 'delivered', 1]]);
    expect(await act(e, 'status', '--run', 'slow')).toContain('notifications: 2 delivered');
  }, 120_000);

  it('4c.3 · a daemon that dies while it sends: unknown and not sent again until asked, unless the receiver knows a second one', async () => {
    const { url, posts } = await receiver((n) => (n === 1 ? null : 200));
    const e = makeEnv('crash', ONE([command('once', ['./once.sh']), webhook('web', url, { idempotent: true, max_retries: 2 }, { timeout_sec: 60 })]), {}, {}, (repo) => {
      const at = (f: string) => path.join(repo, '..', f);
      fs.writeFileSync(path.join(repo, 'once.sh'), `#!/bin/sh\necho "$WF_HOOK_DELIVERY_ID" >> "${at('sent')}"\nuntil [ -e "${at('go')}" ]; do sleep 0.1; done\n`, { mode: 0o755 });
    });
    const sent = path.join(e.dir, 'sent');
    cleanups.push(() => fs.writeFileSync(path.join(e.dir, 'go'), ''));
    await start(e, 'crash');
    await ended(e, 'crash');
    await waitFor('both are being sent', () => lines(sent).length === 1 && posts.length === 1);
    expect(onDisk(e, 'crash').map((d) => d.state)).toEqual(['attempting', 'attempting']);
    await another(e); // it takes up a run that ended for its hooks
    await waitFor('the webhook is sent again', () => posts.length === 2);
    const ds = await settled(e, 'crash', 2);
    const of = (id: string) => ds.find((d) => d.hook_id === id)!;
    expect(of('web')).toMatchObject({ state: 'delivered', attempts: 2, status_code: 200 });
    expect(posts.map((p) => p.headers['idempotency-key'])).toEqual([of('web').delivery_id, of('web').delivery_id]);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(of('once')).toMatchObject({ state: 'unknown', attempts: 1 });
    // However many daemons come after it.
    await another(e);
    await new Promise((r) => setTimeout(r, 3000));
    expect([lines(sent), posts.length]).toEqual([[of('once').delivery_id], 2]);
    expect(await act(e, 'hooks', '--run', 'crash')).toMatch(/unknown +once /);
    fs.writeFileSync(path.join(e.dir, 'go'), '');
    expect(await act(e, 'hooks', 'retry', '--run', 'crash', of('once').delivery_id)).toMatch(/delivered +once .* 2x/);
    expect(lines(sent)).toEqual([of('once').delivery_id, of('once').delivery_id]);
  }, 120_000);

  it('4c.4 · a hook made in Workflow settings is one undo step and no step of the graph, and the run obeys it', async () => {
    const e = makeEnv('form', ONE([]), {}, {}, (repo) => fs.writeFileSync(path.join(repo, 'tell.sh'), tell(path.join(repo, '..', 'told')), { mode: 0o755 }));
    const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT! };
    const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [{ window_label: 'desk', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'desk', options: { command: [BIN, 'canvas', '--edit', 'wf'], cwd: e.repo, env, size: { columns: 150, rows: 50 } } } } }] }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    cleanups.push(() => { try { rex(['kill', made.session_id]); } catch { /* gone */ } });
    const block = made.initial_windows[0]!.block_ids[0]!;
    const screen = () => rex(['capture', '-s', block, '-b', block]);
    const key = (k: string) => rex(['send-key', '-s', block, '-b', block, k]);
    const type = (t: string) => rex(['send', '-s', block, '-b', block, t]);
    const shows = (what: string | RegExp) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? screen().includes(what) : what.test(screen())), 20_000).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); });
    const click = (what: string) => {
      const rows = screen().split('\n');
      const y = rows.findIndex((l) => l.includes(what));
      if (y < 0) throw new Error(`no "${what}" on screen\n${rows.join('\n')}`);
      const at = `${rows[y]!.indexOf(what) + 1 + Math.floor(what.length / 2)};${y + 1}`;
      type(`\x1b[<0;${at}M\x1b[<0;${at}m`);
    };
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'wf.json');
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: object[]; edges: object[]; notifications?: object[] };
    const before = saved();
    await shows('[ Settings ]');
    click('[ Settings ]');
    await shows('Workflow settings');
    click('+ Command hook');
    await shows('./notify.sh');
    click('./notify.sh');
    type('./tell.sh');
    await shows('./tell.sh');
    click('gate waits');
    await shows(/☐ gate waits|\[ \] gate waits/);
    type('\x13');
    await shows('updated the workflow settings (u undoes)');
    const hook = { id: 'notify', events: ['hold', 'finish'], target: { type: 'command', argv: ['./tell.sh'] } };
    await waitFor('the hook saved', () => saved().notifications);
    expect(saved()).toEqual({ ...before, notifications: [hook] });
    key('u');
    await waitFor('one undo', () => !saved().notifications);
    expect(saved()).toEqual(before);
    type('U');
    await waitFor('redo', () => saved().notifications);
    expect(saved()).toEqual({ ...before, notifications: [hook] });
    // Opened again by its key, it shows the hook on one line.
    type(',');
    await shows(/notify.*hold, finish · \.\/tell\.sh/);
    key('escape');
    await start(e, 'form');
    await ended(e, 'form');
    await settled(e, 'form', 1);
    expect(told(path.join(e.dir, 'told'))).toMatchObject([{ body: { hook_id: 'notify', event: 'finish', outcome: 'completed' } }]);
  }, 150_000);
});
