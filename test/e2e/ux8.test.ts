/**
 * UX.8 acceptance on a real Rex 1.1 with its file viewer: the canvas as a block of the plugin. A person works in it with
 * the keys of an attached app, others find it, and it comes back with its viewer when the plugin is restarted. What
 * counts is what the daemon recorded (events.jsonl, Git), what Rex shows, and what Rex wrote to disk.
 *   sh test/e2e/run-project-cases.sh test/e2e/ux8.test.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stateId } from '../../src/engine/paths.ts';
import { shellBlock } from '../../src/engine/rexClient.ts';
import { OTHER_STATE, PLUGIN_NAME } from '../../src/plugin/contract.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { blockServer } from './blockServer.ts';
import { BIN, type Env, SERVER, cli, events, git, ipc, isolatedServerOk, linear, makeEnv, status, stopDaemon, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [COLS, ROWS] = [140, 40];
const r = blockServer('ux8', ok, ROWS, true);
const { base, at, address, env, rex, api, call, text, type, configure, plugin, blocksOf, focusedBlock, newBlock, go } = r;
const CANVAS = 'com.rexwf.canvas';
const VIEWER = 'com.superlogical.viewer.file';
const TERMINAL = 'com.superlogical.terminal.shell';

/** A gate that goes round, or ends the run. */
const review = {
  version: 1, name: 'review',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'check', type: 'shell', cwd: 'repo', cmd: 'echo EVIDENCE of the check' },
    { id: 'sign', type: 'gate', show: [{ node: 'check', artifact: 'log' }], choices: [{ id: 'approved', label: 'Approve', key: 'y' }, { id: 'rejected', label: 'Reject', key: 'n', note: 'optional' }] },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [
    { from: 'start.out', to: 'check' }, { from: 'check.ok', to: 'sign' }, { from: 'sign.approved', to: 'done' },
    { from: 'sign.rejected', to: 'check', loop: true, max_traversals: 9 },
  ],
};

interface Shown {
  link: string; state_id: string; run: { run_id: string; repo: string; state: string } | null; view: 'graph' | 'list'; all_routes: boolean; selected: string | null; inspector: { on: boolean; shown: boolean };
  files: { index: number; name: string; file: string }[]; viewer: { block_id: string | null; file: string | null; refused: string | null } | null; deciding: string | null;
  opening: string | null; last: { status: string; message: string } | null; steps: { key: string; node_id: string; status: string }[];
}
const list = (block: string): Promise<Shown> => call(block, 'list') as Promise<Shown>;

/** A key of an app that is attached and has the block. */
type Press = { key: string; text?: string; shift?: boolean; action?: 'press' | 'repeat' | 'release' } | { wait: number };
const letter = (c: string): Press => ({ key: /\d/.test(c) ? `digit_${c}` : `key_${c.toLowerCase()}`, text: c, ...(c !== c.toLowerCase() ? { shift: true } : {}) });
const ESC: Press = { key: 'escape' };
const ENTER: Press = { key: 'enter' };
const OWN = `local a = rex.args
assert(rex.call("session.attach", { session_id = a.s }))
assert(rex.call("session.own_block", { session_id = a.s, block_ids = { a.b }, mode = "take" }))
`;
const KEYS_LUA = `${OWN}rex.sleep(0.4)
local function send(key, text, action, shift)
  assert(rex.call("client.key", { session_id = a.s, block_id = a.b, key = {
    action = action, key = key, text = text, mods = shift and "shift" or nil, consumed_mods = shift and "shift" or nil,
    unshifted_codepoint = (#key == 5) and string.byte(key:sub(5)) or 0 } }))
end
for word in a.keys:gmatch("%S+") do
  local key, text, shift, action = word:match("^([^,]*),([^,]*),([^,]*),([^,]*)$")
  if key == "wait" then rex.sleep(tonumber(text) / 1000)
  else
    send(key, text, action == "" and "press" or action, shift == "1")
    if action == "" then send(key, "", "release", shift == "1") end
    rex.sleep(0.12)
  end
end
`;
async function press(block: string, session: string, ...keys: Press[]): Promise<void> {
  const words = keys.map((k) => ('wait' in k ? `wait,${k.wait},,` : `${k.key},${k.text ?? ''},${k.shift ? 1 : ''},${k.action ?? ''}`));
  await rex('do', at('keys.lua'), `s=${session}`, `b=${block}`, `keys=${words.join(' ')}`);
}

let e: Env;
const until = async (block: string, what: string, fn: (l: Shown) => unknown): Promise<Shown> => {
  let last: Shown | null = null;
  return waitFor(what, async () => {
    last = await list(block);
    return last.link === 'live' && fn(last) ? last : null;
  }, 30_000, 100).catch(async (err: Error) => { throw new Error(`${err.message}\n${JSON.stringify(last)}\n${await text(block)}`); });
};
const shows = (block: string, what: string | RegExp) => waitFor(`${what} in the block`, async () => {
  const t = await text(block);
  return typeof what === 'string' ? t.includes(what) : what.test(t);
}, 20_000, 100).catch(async (err: Error) => { throw new Error(`${err.message}\n${await text(block)}`); });
const size = (block: string, columns = COLS, rows = ROWS) => call(block, 'resize', { columns, rows });
const closeBlock = (s: string, b: string) => api('block.close', { session_id: s, block_id: b });
type Decided = Extract<RunEvent, { t: 'gate_decided' }>;
const decided = (run: string) => events(e, run).filter((x): x is Decided => x.t === 'gate_decided');
const recordOf = (run: string) => fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'engine', 'events.jsonl'), 'utf8');
const waiting = async (run: string, gate: string, iter = 1) =>
  waitFor(`${gate} iter ${iter} of ${run}`, async () => (await status(e, run)).nodes.some((n) => n.id === gate && n.iter === iter && n.status === 'waiting on you'), 60_000);
const turn = async (): Promise<number> => (await waitFor('sign to wait', async () => (await status(e, 'signing')).nodes.find((n) => n.id === 'sign' && n.status === 'waiting on you'), 15_000)).iter;

/** Starts a run. Its canvas, with a size as an app gives it. */
async function startRun(wf: string, run: string, extra: string[] = []): Promise<{ s: string; b: string }> {
  const done = await cli(e, ['run', wf, '--input', 'x', '--run-id', run, ...extra]);
  if (done.code) throw new Error(`rex-wf run ${wf}: ${done.stderr}`);
  const v = await waitFor('the canvas', async () => {
    const x = await status(e, run);
    return x.canvas_block ? x : null;
  });
  return { s: v.rex_session!, b: v.canvas_block! };
}
const flavorOf = async (s: string, b: string) => (await blocksOf(s)).find((x) => x.block_id === b)?.flavor;
const viewers = async (s: string) => (await blocksOf(s)).filter((x) => x.flavor === VIEWER).map((x) => x.block_id);
/** The one canvas of `signing`, whichever that is by now. */
const signing = async (): Promise<{ s: string; b: string }> => {
  const n = await turn();
  return waitFor('the canvas of signing', async () => {
    // Not `canvas_block`: the daemon records the one that it opened, and another may have taken its place.
    const [b] = ipc<{ handled?: string[] }>(e, 'canvas_focus', { run_id: 'signing', node_id: 'check', iter: n, any_state: true }).handled ?? [];
    return b ? { s: (await status(e, 'signing')).rex_session!, b } : null;
  });
};
const idle = (b: string) => waitFor('no card', async () => {
  if (!(await list(b)).deciding) return true;
  await type(b, '\x1b');
  return false;
}, 15_000, 150);
/** The canvas `b` shows this run of this repository, and the daemon knows it as an open canvas of it. */
async function isCanvasOf(x: Env, run: string, b: string): Promise<void> {
  const l = await until(b, `${run} in its canvas`, (y) => y.run);
  expect(l).toMatchObject({ run: { run_id: run, repo: x.repo } });
  expect(await text(b)).toContain(`· ${run} ·`);
  const [step] = (await status(x, run)).nodes.filter((n) => n.iter > 0);
  await waitFor(`the daemon to know the canvas of ${run}`, () =>
    ipc<{ handled?: string[] }>(x, 'canvas_focus', { run_id: run, canvas_id: b, node_id: step!.id, iter: step!.iter, any_state: true }).handled?.includes(b), 15_000, 200);
}
async function restartPlugin(): Promise<void> {
  const { pid } = await plugin();
  await api('server.plugin_restart', { name: PLUGIN_NAME });
  await waitFor('a new plugin process', async () => {
    const p = await plugin();
    return p.pid && p.pid !== pid;
  });
  await r.pluginReady();
}
/** What Rex keeps of the block `b`: in a folder that has the id of the block in its path. Each is of that block alone, and there is one at least. */
const states = (b: string): Record<string, unknown>[] => {
  const id = b.replace(/^block:/, '');
  const all = fs.readdirSync(at('server'), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name === 'state.json' && f.parentPath.includes(id)).map((f) => JSON.parse(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')) as Record<string, unknown>);
  if (!all.length) throw new Error(`Rex keeps nothing of ${b}`);
  return all;
};

describe.skipIf(!ok)('UX.8: the canvas block in Rex 1.1', { timeout: 150_000 }, () => {
  beforeAll(async () => {
    await r.install();
    fs.writeFileSync(at('keys.lua'), KEYS_LUA);
    fs.writeFileSync(at('own.lua'), `${OWN}rex.sleep(40)\n`);
    e = makeEnv('ux8', template('solo'), { worker: { delay: 0.2, edit: 'greet.txt', output: '# Done\n\nWhat the worker says\n\n## Handoff\n\nNothing.\n' } }, r.runEnv, (repo) =>
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'review.json'), JSON.stringify(review)));
    await startRun('review', 'signing');
    await waiting('signing', 'sign');
  }, 90_000);

  afterAll(async () => {
    // Rex first: a canvas that is still open there would start another daemon in place of the one that stops.
    try {
      await r.stop();
    } finally {
      if (e) await stopDaemon(e);
      console.log(`UX.8 evidence in ${base}`);
    }
  }, 40_000);

  it('ux8.1 · a run opens in a canvas block of its own, goes on by itself there, and is landed in its Inspector in two steps', async () => {
    const { s, b } = await startRun('wf', 'landing', ['--param', 'test_cmd=for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo "line $i"; sleep 0.5; done; test -f greet.txt']);
    const made = await blocksOf(s);
    expect(made.filter((x) => x.flavor.startsWith('com.rexwf')).map((x) => [x.block_id, x.flavor])).toEqual([[b, CANVAS]]);
    await size(b);
    // Each state comes to the screen without anyone asking.
    await until(b, 'the tests at work', (l) => l.steps.some((x) => x.node_id === 'test' && x.status === 'working'));
    await shows(b, /landing · running.*● live/);
    await shows(b, /test +working/);

    await press(b, s, letter('L'));
    expect((await list(b)).view).toBe('list');
    await press(b, s, letter('L'), letter('a'));
    expect(await list(b)).toMatchObject({ view: 'graph', all_routes: true });
    await press(b, s, letter('a'), letter('i'));
    expect(await list(b)).toMatchObject({ all_routes: false, inspector: { on: false, shown: false } });
    await press(b, s, letter('i'));
    expect(await list(b)).toMatchObject({ inspector: { on: true, shown: true } });

    await waiting('landing', 'land_gate');
    const head = git(e, 'rev-parse', 'wf/landing/integration');
    const main = git(e, 'rev-parse', 'main');
    await shows(b, 'd decide');
    await press(b, s, letter('d'));
    await shows(b, '◇ your decision');
    // Held down, y selects only, and Enter takes the first step only.
    const held = (k: Press): Press[] => [{ ...k, action: 'press' } as Press, { wait: 800 }, ...Array.from({ length: 12 }, () => ({ ...k, action: 'repeat' }) as Press)];
    await press(b, s, ...held(letter('y')));
    await shows(b, /Enter · \S/);
    expect(await text(b)).not.toContain('step 2 of 2');
    await press(b, s, { ...letter('y'), text: '', action: 'release' } as Press, ...held(ENTER));
    await shows(b, 'step 2 of 2');
    expect((await text(b)).split('\n').map((l) => l.slice(l.lastIndexOf('│') + 1).trim()).join('')).toContain(head);
    await sleep(1000);
    expect([decided('landing'), git(e, 'rev-parse', 'main')]).toEqual([[], main]);
    await press(b, s, { ...ENTER, action: 'release' } as Press, { wait: 2100 }, letter('y'));
    await waitFor('the end', () => events(e, 'landing').some((x) => x.t === 'run_ended'), 60_000);
    expect(decided('landing')).toMatchObject([{ node: 'land_gate', iter: 1, choice: 'approved', approved_sha: head, confirmed: true }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
    await until(b, 'the end of the run', (l) => l.run?.state === 'ended' && l.deciding === null);
  });

  it('ux8.2 · its file viewer is the same one after the plugin was restarted, and stays closed once the user closed it', async () => {
    const { s, b } = await startRun('wf', 'files', ['--param', 'test_cmd=echo TESTED']);
    await size(b);
    await isCanvasOf(e, 'files', b);
    await waiting('files', 'land_gate');
    await until(b, 'the gate', (l) => l.steps.some((x) => x.node_id === 'land_gate' && x.status === 'waiting on you'));
    await call(b, 'select', { key: 'worker' });
    await press(b, s, letter('v'));
    const first = await until(b, 'the first file', (l) => l.viewer?.file);
    const v = first.viewer!.block_id!;
    expect(await viewers(s)).toEqual([v]);
    expect(await focusedBlock(s)).toBe(b); // the keyboard stays
    const shown = async (what: string) => {
      await call(v, 'resize', { columns: 100, rows: 60 });
      await waitFor(`${what} in the viewer`, async () => (await text(v)).includes(what), 15_000, 150);
    };
    await shown('What the worker says');

    // A draft on the card, which is nobody's business after a restart.
    await press(b, s, letter('d'));
    await until(b, 'the card', (l) => l.deciding === 'files/land_gate@1');
    await press(b, s, letter('n'), ENTER, ...[...'xyzzy'].map(letter));
    await shows(b, 'xyzzy');
    await waitFor('Rex to save the block', () => states(b).some((x) => x.viewerBlockId === v), 20_000, 200);
    await restartPlugin();
    const back = await until(b, 'the canvas to be back', (l) => l.run);
    expect(back).toMatchObject({ run: { run_id: 'files' }, viewer: { block_id: v, file: null }, deciding: null });
    for (const x of states(b)) {
      expect(x).toMatchObject({ run: 'files', repo: e.repo });
      expect(Object.keys(x).sort()).toEqual(['allRoutes', 'inspectorOn', 'listView', 'repo', 'run', 'selected', 'viewerBlockId']);
      expect(JSON.stringify(x)).not.toMatch(/xyzzy|approved|waiting/);
    }
    await size(b);
    await call(b, 'select', { key: 'test' });
    expect(await call(b, 'open_file', { file: 'shell.log' })).toEqual({ status: 'opening', key: 'files/test@1' });
    await shown('TESTED');
    expect(await viewers(s)).toEqual([v]);

    await closeBlock(s, v);
    await until(b, 'that it is gone', (l) => !l.viewer?.block_id);
    await waitFor('Rex to save that', () => states(b).every((x) => x.viewerBlockId === null), 20_000, 200);
    await restartPlugin();
    await until(b, 'the canvas to be back again', (l) => l.run);
    await call(b, 'select', { key: 'worker' });
    await sleep(2000);
    expect(await viewers(s)).toEqual([]);
    await call(b, 'view_files');
    const again = await until(b, 'a new viewer', (l) => l.viewer?.file);
    expect(again.viewer!.block_id).not.toBe(v);
    expect(await viewers(s)).toEqual([again.viewer!.block_id]);
    expect(decided('files')).toEqual([]);
  });

  it('ux8.3 · Needs You and Home take the user to exactly the step, in the canvas that is open or in a new one, and a first key decides nothing', async () => {
    const { s, b } = await signing();
    await size(b);
    const n = await turn();
    const key = `signing/sign@${n}`;
    const before = recordOf('signing');
    const needs = await newBlock(s, 'needs_you');
    const listed = (block: string, k: string) => waitFor(k, async () => (await r.list(block)).items.some((i) => i.key === k), 30_000, 100);
    await listed(needs, key);
    await call(needs, 'select', { key });
    expect(await go(needs, 'open_selected')).toMatchObject({ status: 'focused', block_id: b });
    expect(await focusedBlock(s)).toBe(b);
    expect((await list(b)).deciding).toBe(key);
    await press(b, s, letter('y'), letter('y'), ENTER);
    await shows(b, 'Press Enter again to continue');
    await press(b, s, ESC);
    await until(b, 'no card', (l) => l.deciding === null);

    const home = await newBlock(s, 'home', { repo: e.repo });
    await listed(home, 'run:signing');
    await call(home, 'select', { key: 'run:signing' });
    expect(await go(home, 'open_selected')).toMatchObject({ status: 'focused', block_id: b });

    // Without a canvas: a new one, on the very step. The daemon would bring its own back, so ask at once.
    await closeBlock(s, b);
    const made = await go(needs, 'open_selected');
    expect(made.status).toBe('focused');
    expect(made.block_id).not.toBe(b);
    expect(await flavorOf(s, made.block_id)).toBe(CANVAS);
    expect(await focusedBlock(s)).toBe(made.block_id);
    expect((await list(made.block_id)).deciding).toBe(key);
    await size(made.block_id);
    await press(made.block_id, s, letter('y'), letter('y'), ENTER);
    await shows(made.block_id, 'Press Enter again to continue');
    await sleep(6000); // the daemon looks for the canvas every 3 s, and this one is enough for it
    expect((await blocksOf(s)).filter((x) => x.flavor === CANVAS).map((x) => x.block_id)).toEqual([made.block_id]);
    expect(recordOf('signing')).toBe(before);

    // A turn that is over is not taken for the next one.
    ipc(e, 'gate_decide', { run_id: 'signing', node: 'sign', iter: n, choice: 'rejected', note: 'again', confirm_sha: null });
    await waiting('signing', 'sign', n + 1);
    await shows(made.block_id, /STALE/);
    await idle(made.block_id);
    expect(ipc(e, 'canvas_focus', { run_id: 'signing', node_id: 'sign', iter: n, pending_gate: true })).toMatchObject({ status: 'stale' });
    expect(await call(made.block_id, 'focus_node', { node: 'sign', iter: n, pending_gate: true })).toMatchObject({ status: 'stale' });
    const late = await newBlock(s, 'canvas', { run: 'signing', node: 'sign', iter: n, pending_gate: true });
    await until(late, 'the run', (l) => l.run);
    expect(await list(late)).toMatchObject({ deciding: null, selected: null });
    expect((await list(made.block_id)).deciding).toBeNull();
    // One that names no run takes the active one, and Rex keeps that at once.
    const any = await newBlock(s, 'canvas', {});
    const taken = await until(any, 'some run', (l) => l.run);
    await waitFor('Rex to save which one', () => states(any).some((x) => x.run === taken.run!.run_id && x.repo === taken.run!.repo), 20_000, 200);

    // Where a terminal has the run, they go there: the kind of the canvas is nothing to them.
    for (const x of [any, late]) await closeBlock(s, x);
    const layout = shellBlock({ label: 'terminal', argv: [BIN, 'canvas', '--run', 'signing'], cwd: e.repo, env: { ...r.runEnv, REX_WF_NODE_BIN: process.execPath, PATH: process.env.PATH! } });
    const { block_ids: [term] } = await api('session.new_window', { session_id: s, window_label: 'terminal', focus: false, layout });
    await waitFor('the canvas in the terminal', () => ipc<{ handled?: string[] }>(e, 'canvas_focus', { run_id: 'signing', canvas_id: term, node_id: 'check', iter: n + 1, any_state: true }).handled?.includes(term), 20_000, 200);
    await closeBlock(s, made.block_id);
    await listed(needs, `signing/sign@${n + 1}`);
    await call(needs, 'select', { key: `signing/sign@${n + 1}` });
    expect(await go(needs, 'open_selected')).toMatchObject({ status: 'focused', block_id: term });
    expect(await focusedBlock(s)).toBe(term);
    await waitFor('the decision in the terminal', async () => /your decision/i.test(await rex('capture', '-s', term, '-b', term)), 15_000, 200);
    expect((await blocksOf(s)).filter((x) => x.flavor === CANVAS)).toEqual([]);
    await closeBlock(s, term);
    const next = await go(needs, 'open_selected');
    expect(next).toMatchObject({ status: 'focused' });
    expect(await flavorOf(s, next.block_id)).toBe(CANVAS);
    for (const x of [needs, home]) await closeBlock(s, x); // only now: a session without blocks is gone
  });

  it('ux8.4 · its keys are those that the user bound, text stays text, and a call decides nothing', async () => {
    const { s, b } = await signing();
    await size(b);
    await idle(b);
    const before = recordOf('signing');
    const n = await turn();
    const owned = spawn('rex', ['-S', address, '--autostart=false', 'do', at('own.lua'), `s=${s}`, `b=${b}`], { env, cwd: base, stdio: 'ignore' });
    const reaped = new Promise((done) => owned.once('exit', done));
    try {
      const footer = async () => (await text(b)).split('\n').at(-1)!;
      await waitFor('the default keys', async () => /L list.*\? help/.test(await footer()));
      await sleep(800); // nothing says that the app has the block
      await configure('rex.bind("x", "com.rexwf.toggle_view")\nrex.unbind("L", "com.rexwf.toggle_view")\nrex.unbind("a", "com.rexwf.toggle_routes")\n');
      await waitFor('the new keys', async () => /x list/.test(await footer()));
      expect(await footer()).not.toMatch(/a routes/);
      await call(b, 'toggle_help');
      const help = await text(b);
      expect(help).toMatch(/x +switch between graph and list/);
      expect(help).toMatch(/\(no key\) +show every route/);
      await call(b, 'toggle_help');
      owned.kill();
      await reaped;
      await press(b, s, letter('x'));
      expect((await list(b)).view).toBe('list');
      await press(b, s, letter('L'), letter('a'));
      expect(await list(b)).toMatchObject({ view: 'list', all_routes: false });
      await press(b, s, letter('x'));
      await press(b, s, letter('d'), letter('n'), ENTER, ...[...'xLaivdq'].map(letter));
      await shows(b, 'xLaivdq');
      expect(await list(b)).toMatchObject({ view: 'graph', all_routes: false, inspector: { on: true }, deciding: `signing/sign@${n}` });
      await expect(call(b, 'toggle_view')).rejects.toThrow(/close it there first/);
      await idle(b);
    } finally {
      try {
        owned.kill();
        await reaped;
      } finally {
        await configure(); // the next case has the keys of every user
      }
    }

    // Over `rex block call`, as another program would.
    expect(await call(b, 'toggle_view')).toEqual({ view: 'list' });
    expect(await call(b, 'toggle_view')).toEqual({ view: 'graph' });
    expect(await call(b, 'toggle_routes')).toEqual({ all_routes: true });
    expect(await call(b, 'toggle_routes')).toEqual({ all_routes: false });
    expect(await call(b, 'toggle_inspector')).toMatchObject({ inspector: false });
    expect(await call(b, 'toggle_inspector')).toMatchObject({ inspector: true });
    expect(await call(b, 'focus_node', { node: 'check', any_state: true })).toEqual({ status: 'focused', key: `signing/check@${n}` });
    expect(await call(b, 'open_file', { file: '/etc/passwd' })).toMatchObject({ status: 'refused' });
    const from = Date.now();
    expect(await call(b, 'open_file', { index: 0 })).toMatchObject({ status: 'opening' });
    expect(Date.now() - from).toBeLessThan(2000);
    expect((await until(b, 'the file', (l) => l.last)).last).toMatchObject({ status: 'shown' });
    expect(await call(b, 'decide_selected')).toEqual({ status: 'shown', key: `signing/sign@${n}` });
    for (const m of ['decide_selected', 'open_file', 'focus_node']) await expect(call(b, m, { ...(m === 'focus_node' ? { node: 'sign' } : {}), choice: 'approved' }), m).rejects.toThrow(/does not take choice/);
    for (const m of ['decide', 'gate_decide', 'pause', 'resume', 'stop', 'recover']) await expect(call(b, m, { choice: 'approved' }), m).rejects.toThrow();
    await type(b, 'y'); // a program that types: this only selects
    await shows(b, 'Enter · ');
    await sleep(2100); // pressed again, not held down
    await type(b, '\r'); // this is the guarded first key, and no other comes
    await shows(b, 'Press Enter again to continue');
    await idle(b);
    await type(b, 'p');
    await shows(b, 'only a key press changes the run');
    await sleep(1000);
    expect(recordOf('signing')).toBe(before);
    expect((await list(b)).run!.state).not.toBe('ended');
  });

  it('ux8.5 · a run opens in a terminal where the plugin is of a Rex that was not tested, has the runs of another state folder, or is not there, and in a block where it is right', async () => {
    // The daemon asks Rex through this one, which says that it is a newer one.
    const real = execFileSync('/bin/sh', ['-c', 'command -v rex'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(at('newer'));
    fs.writeFileSync(at('newer', 'rex'), `#!/bin/sh\ncase "$*" in\n  *server.status*) '${real}' "$@" | sed -E 's/("api_revision": *)69/\\170/' ;;\n  *) exec '${real}' "$@" ;;\nesac\n`, { mode: 0o755 });
    const sessions = async (): Promise<string[]> => (await api('session.list', {})).sessions.map((x: { session_id: string }) => x.session_id).sort();
    /** Runs of a daemon with a state folder of its own. The plugin has that of `e`. Says in what each one opened. */
    const plain = async (name: string, more: Record<string, string> = {}, runs = [name]): Promise<{ flavors: string[]; log: string }> => {
      const t = makeEnv(`ux8-${name}`, linear(), { worker: { hang: true } }, { ...r.runEnv, REX_WF_STATE_DIR: at(`wf-${name}`), ...more });
      const flavors: string[] = [];
      const mine: string[] = [];
      try {
        for (const run of runs) {
          const before = await sessions();
          const done = await cli(t, ['run', 'wf', '--input', 'x', '--run-id', run]);
          expect(done.code, done.stderr).toBe(0);
          const v = await waitFor('the canvas', async () => {
            const x = await status(t, run);
            return x.canvas_block ? x : null;
          });
          mine.push(v.rex_session!);
          // One session and one canvas, whatever was tried before.
          expect((await sessions()).filter((x) => !before.includes(x))).toEqual([v.rex_session]);
          const blocks = await blocksOf(v.rex_session!);
          expect(blocks.filter((x) => x.label === 'rex-wf canvas')).toHaveLength(1);
          expect(blocks.filter((x) => x.flavor.startsWith('com.rexwf') && x.block_id !== v.canvas_block)).toEqual([]);
          flavors.push(blocks.find((x) => x.block_id === v.canvas_block)!.flavor);
          await waitFor('the run in it', async () => (await rex('capture', '-s', v.canvas_block!, '-b', v.canvas_block!)).includes(run), 20_000, 200);
        }
        return { flavors, log: fs.readFileSync(path.join(at(`wf-${name}`), 'daemon.log'), 'utf8') };
      } finally {
        try {
          await stopDaemon(t); // first, or it would bring the canvases back
        } finally {
          for (const s of mine) await rex('kill', s).catch(() => undefined);
          await stopDaemon(t); // a terminal canvas may have started another one meanwhile
        }
      }
    };
    expect((await plain('untested', { PATH: `${at('newer')}:${process.env.PATH}` })).flavors).toEqual([TERMINAL]);
    // The plugin would show nothing, or a run of the other folder. It says so itself, once for all runs of that daemon.
    const other = await plain('mismatch', {}, ['mismatch', 'mismatch2']);
    expect(other.flavors).toEqual([TERMINAL, TERMINAL]);
    expect(other.log.split('\n').filter((l) => l.includes(OTHER_STATE))).toHaveLength(1);
    const { s, b } = await startRun('review', 'tested');
    expect(await flavorOf(s, b)).toBe(CANVAS);
    await size(b);
    await isCanvasOf(e, 'tested', b);
    expect(await list(b)).toMatchObject({ state_id: stateId(at('wf')) });
    const lua = fs.readFileSync(at('init.lua'), 'utf8');
    fs.writeFileSync(at('init.lua'), '');
    try {
      await rex('config', 'reload');
      await waitFor('no plugin', async () => !(await api('server.status', {})).plugins?.some((p: { name: string; availability?: { state: string } }) => p.name === PLUGIN_NAME && p.availability?.state === 'available'));
      expect((await plain('without')).flavors).toEqual([TERMINAL]);
    } finally {
      fs.writeFileSync(at('init.lua'), lua);
      try {
        await rex('config', 'reload');
      } finally {
        await r.pluginReady();
      }
    }
  });
});

describe.skipIf(!ok)('UX.8 on a Rex that never had the plugin', { timeout: 60_000 }, () => {
  it('ux8.6 · a run has its canvas in a terminal, which decides as before', async () => {
    const t = makeEnv('ux8-plain', review);
    const plain = (...args: string[]) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', timeout: 20_000 });
    try {
      expect((await cli(t, ['run', 'wf', '--input', 'x', '--run-id', 'plain'])).code).toBe(0);
      const v = await waitFor('the gate in a canvas', async () => {
        const x = await status(t, 'plain');
        return x.canvas_block && x.nodes.some((n) => n.id === 'sign' && n.status === 'waiting on you') ? x : null;
      });
      const c = v.canvas_block!;
      const { blocks } = JSON.parse(plain('api', 'call', 'session.list_blocks', JSON.stringify({ session_id: v.rex_session })));
      expect(blocks.find((x: { block_id: string }) => x.block_id === c).flavor).toBe(TERMINAL);
      const on = (what: string) => waitFor(`${what} on the screen`, () => plain('capture', '-s', c, '-b', c).includes(what), 20_000, 200);
      await on('d decide');
      plain('send-key', '-s', c, '-b', c, 'd');
      await on('Approve');
      await sleep(700);
      plain('send-key', '-s', c, '-b', c, 'y');
      await on('Enter · ');
      expect(events(t, 'plain').filter((x) => x.t === 'gate_decided')).toEqual([]);
      plain('send-key', '-s', c, '-b', c, 'enter');
      await waitFor('the end', () => events(t, 'plain').some((x) => x.t === 'run_ended'), 20_000);
      expect(events(t, 'plain').filter((x) => x.t === 'gate_decided')).toMatchObject([{ node: 'sign', iter: 1, choice: 'approved' }]);
    } finally {
      await teardown(t, 'plain');
    }
  });
});
