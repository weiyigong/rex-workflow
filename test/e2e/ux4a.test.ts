/**
 * UX.4a on real servers: the read-only rex-wf blocks as a `rex.plugin{ command }`, installed by
 * `init-lua --plugin`. Rex is restarted here, and the plugin killed, so the blocks get a server of their own
 * (with `--restore=true`); the last test uses the shared one, which has no plugin.
 *   sh test/e2e/run-project-cases.sh test/e2e/ux4a.test.ts
 */
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import { BIN, type Env, SERVER, cli, daemonPid, ipc, isolatedServerOk, linear, makeEnv, status, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const COLS = 100;
const ROWS = 20;

interface Item { key: string; run_id: string; node_id: string; iter: number; type: string; status: string; reason: string; block_id: string | null; pending_gate: boolean }
interface Listed { link: string; selected: string | null; filter: string; items: Item[] }

const base = ok ? fs.realpathSync(fs.mkdtempSync('/tmp/rexwf-ux4a-')) : '';
const at = (...p: string[]) => path.join(base, ...p);
const address = `unix://${at('rex.sock')}`;
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, SHELL: '/bin/sh', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', USER: process.env.USER,
  XDG_RUNTIME_DIR: base, REX_SERVER: address, REX_WF_REX_SERVER: address, REX_CONFIG: at('init.lua'), REX_WF_STATE_DIR: at('wf'),
};

/**
 * Rex gets none of what makes this setup isolated, as when launchd starts it: the plugin has to learn the
 * server and the state folder from its command line. With them wrong it would find no run in this empty home.
 */
const serverEnv: NodeJS.ProcessEnv = { ...env, HOME: at('home'), GITHUB_PAT: 'not-for-the-plugin' };
for (const k of ['REX_SERVER', 'REX_WF_REX_SERVER', 'REX_WF_STATE_DIR']) delete serverEnv[k];

const rex = (...args: string[]): Promise<string> => new Promise((resolve, reject) =>
  execFile('rex', ['-S', address, '--autostart=false', ...args], { env, cwd: base, encoding: 'utf8', timeout: 20_000, maxBuffer: 1 << 26 }, (e, out, err) => (e ? reject(new Error(err.trim() || e.message)) : resolve(out))));
const api = async (method: string, params: object) => JSON.parse((await rex('api', 'call', method, JSON.stringify(params))) || 'null');
const call = async (block: string, method: string, args: object = {}) => JSON.parse((await rex('block', 'call', '-s', block, '-b', block, method, JSON.stringify(args))) || 'null');
const list = (block: string): Promise<Listed> => call(block, 'list');
const text = async (block: string): Promise<string> => (await call(block, 'format', { trim: true })).content;
const type = (block: string, data: string) => call(block, 'write', { data });
const click = (block: string, x: number, y: number) => type(block, `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`);

let server: ChildProcess | null = null;
async function startServer(): Promise<void> {
  const log = fs.openSync(at('server.log'), 'a');
  server = spawn('rex', ['server', 'run', '--config', at('init.lua'), '--restore=true', '--no-fs', '--listen', address, '--state-dir', at('server')], { env: serverEnv, cwd: base, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  await waitFor('the isolated server', () => rex('ls').then(() => true), 15_000, 100);
}
async function stopServer(): Promise<void> {
  const s = server;
  server = null;
  if (!s || s.exitCode !== null) return;
  const gone = new Promise((r) => s.once('exit', r));
  s.kill('SIGTERM');
  await gone;
}

/** The real init.lua of `init-lua --plugin`, with `more` after it. */
let installed = '';
async function configure(more = ''): Promise<void> {
  fs.writeFileSync(at('init.lua'), installed + more);
  await rex('config', 'reload');
}

const plugin = async () => (await api('server.status', {})).plugins.find((p: { name: string }) => p.name === PLUGIN_NAME);
const sessionOf = async (run: string): Promise<string> => (await status(e, run)).rex_session!;
async function focusedBlock(session: string): Promise<string> {
  const v = await api('session.view', { session_id: session });
  return (v.windows.find((w: { window_id: string }) => w.window_id === v.active_window_id) ?? v.windows[0]).focused_block_id;
}
async function newBlock(session: string, flavor: string, options: object = {}): Promise<string> {
  const id = JSON.parse(await rex('block', 'new', '-s', session, `com.rexwf.${flavor}`, JSON.stringify(options), '--json')).block_ids[0] as string;
  await call(id, 'resize', { columns: COLS, rows: ROWS });
  return id;
}
const logOf = (run: string) => createHash('sha256').update(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'engine', 'events.jsonl'))).digest('hex');
const keyOf = (l: Listed, run: string) => l.items.find((i) => i.run_id === run)!.key;
/** Starts an action that goes somewhere, and says how it ended. It has to answer long before that. */
async function go(block: string, method: 'open_selected' | 'focus_selected'): Promise<{ status: string; block_id: string }> {
  const first = await call(block, method);
  if (first.status !== 'opening') return first;
  return waitFor(`${method} to end`, async () => (await call(block, 'list')).last, 20_000, 100);
}
const canvases = async (session: string): Promise<string[]> =>
  (await api('session.list_blocks', { session_id: session })).blocks.filter((b: { label: string }) => b.label === 'rex-wf canvas').map((b: { block_id: string }) => b.block_id);
const live = (block: string, n: number) => waitFor(`${n} live items`, async () => {
  const l = await list(block);
  return l.link === 'live' && l.items.length === n ? l : null;
}, 30_000, 100);
/** The line of the screen (from 1) that shows `what`. */
const lineOf = async (block: string, what: string) => (await text(block)).split('\n').findIndex((l) => l.includes(what)) + 1;

let e: Env;
let needs: string;

describe.skipIf(!ok)('UX.4a: the read-only blocks in Rex 1.1', { timeout: 90_000 }, () => {
  beforeAll(async () => {
    fs.mkdirSync(at('home'));
    installed = execFileSync(BIN, ['init-lua', '--print', '--plugin', '--server', address, '--state-dir', at('wf')], { env: serverEnv, encoding: 'utf8' });
    fs.writeFileSync(at('init.lua'), installed);
    await startServer();
    const agent = (id: string) => JSON.stringify(JSON.parse(JSON.stringify(linear()).replaceAll('worker', id)));
    e = makeEnv('ux4a', template('gated'), {
      planner: { files: { 'brief.md': 'brief\n', 'subtasks/coder_1.md': 'one\n', 'subtasks/coder_2.md': 'two\n' } },
      installer: { hang: true, blocked: 'Run npm install?' },
      migrator: { hang: true, blocked: 'Drop the old table?' },
    }, { REX_WF_STATE_DIR: at('wf'), REX_WF_REX_SERVER: address, REX_SERVER: address, REX_CONFIG: at('init.lua'), REX_WF_WORKTREES: at('wt'), REX_WF_IDLE_EXIT_MS: '600000' }, (repo) => {
      for (const id of ['installer', 'migrator']) fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', `${id}.json`), agent(id));
    });
    for (const [wf, id] of [['wf', 'plan'], ['installer', 'setup']] as const) {
      const r = await cli(e, ['run', wf, '--input', 'sample', '--run-id', id]);
      if (r.code) throw new Error(`rex-wf run ${wf}: ${r.stderr}`);
    }
    needs = await newBlock(await sessionOf('setup'), 'needs_you');
    await live(needs, 2);
  }, 90_000);

  afterAll(async () => {
    const pid = daemonPid(e);
    if (pid) process.kill(pid, 'SIGTERM');
    await stopServer();
    console.log(`UX.4a evidence in ${base}`);
  }, 30_000);

  it('registers with the methods that Rex, the Command Palette and doctor look for', async () => {
    expect(await plugin()).toMatchObject({ version: PLUGIN_VERSION, creators: ['com.rexwf'] });
    const actions = await rex('actions');
    for (const m of ['open_selected', 'focus_selected', 'select_next', 'toggle_filter', 'refresh', 'toggle_help', 'list', 'select']) expect(actions).toContain(`com.rexwf.${m}`);
    const doctor = JSON.parse((await cli({ ...e, env: { ...e.env, REX_CONFIG: at('init.lua') } }, ['doctor', '--json'])).stdout);
    expect(doctor.checks.find((c: { name: string }) => c.name === 'plugin')).toMatchObject({ status: 'pass' });
  });

  it('shows what waits in all runs, and a new run without being asked', async () => {
    const l = await list(needs);
    expect(l.items.map((i) => [i.run_id, i.node_id, i.pending_gate])).toEqual([['plan', 'plan_gate', true], ['setup', 'installer', false]]);
    const screen = await text(needs);
    expect(screen).toContain('● live');
    expect(screen).toContain('DECISION');
    expect(screen).toContain('Run npm install?');
    expect((await cli(e, ['run', 'migrator', '--input', 'sample', '--run-id', 'migrate'])).code).toBe(0);
    await waitFor('the pushed update on the screen', async () => (await text(needs)).includes('Drop the old table?'), 30_000, 100);
  });

  it('puts a Monitor of the run below its canvas', async () => {
    const session = await sessionOf('setup');
    const monitor = (await api('session.list_blocks', { session_id: session })).blocks.find((b: { flavor: string }) => b.flavor === 'com.rexwf.monitor');
    expect(monitor).toBeTruthy();
    const l = await waitFor('the live step', async () => {
      const v = await list(monitor.block_id);
      return v.items.length ? v : null;
    });
    expect(l.items.map((i) => i.key)).toEqual(['setup/installer']);
    expect((await status(e, 'setup')).canvas_block).not.toBe(monitor.block_id);
    await call(monitor.block_id, 'toggle_filter');
    expect((await list(monitor.block_id)).items.map((i) => i.node_id)).toContain('report');
  });

  it('selects with a click, highlights under the pointer, and scrolls with the wheel', async () => {
    const l = await live(needs, 3);
    await click(needs, 6, await lineOf(needs, 'Drop the old table?'));
    await waitFor('the clicked step', async () => (await list(needs)).selected === keyOf(l, 'migrate'));
    const vt = async () => (await call(needs, 'format', { format: 'vt' })).content as string;
    const calm = await vt();
    await type(needs, `\x1b[<35;6;${await lineOf(needs, 'Run npm install?')}M`);
    await waitFor('the hovered row', async () => (await vt()) !== calm);
    await call(needs, 'resize', { columns: COLS, rows: 4 }); // too short for the list
    await type(needs, '\x1b[<64;6;2M'.repeat(5));
    await waitFor('the first step', async () => (await list(needs)).selected === keyOf(l, 'plan'));
    await call(needs, 'resize', { columns: COLS, rows: ROWS });
  });

  it('follows rex.bind and rex.unbind in the footer and the help', async () => {
    const owner = at('own.lua');
    fs.writeFileSync(owner, `local a = rex.args
assert(rex.call("session.attach", { session_id = a.s }))
assert(rex.call("session.own_block", { session_id = a.s, block_ids = { a.b }, mode = "take" }))
rex.sleep(tonumber(a.t) * 1000)
`);
    const session = await sessionOf('setup');
    const owned = spawn('rex', ['-S', address, '--autostart=false', 'do', owner, `s=${session}`, `b=${needs}`, 't=40'], { env, cwd: base, stdio: 'ignore' });
    try {
      const footer = async () => (await text(needs)).split('\n').at(-1)!;
      expect(await footer()).toMatch(/enter open.*c canvas.*f filter.*r refresh.*\? help/);
      await sleep(800);
      await configure('rex.bind("x", "com.rexwf.focus_selected")\nrex.unbind("c", "com.rexwf.focus_selected")\nrex.unbind("r", "com.rexwf.refresh")\n');
      await waitFor('the new keys', async () => /x canvas/.test(await footer()));
      expect(await footer()).not.toMatch(/c canvas|refresh/);
      await call(needs, 'toggle_help');
      const help = await text(needs);
      expect(help).toMatch(/x +Show the Selected Step in Its Canvas/);
      expect(help).toMatch(/\(no key\) +Refresh/);
      await call(needs, 'toggle_help');
      await configure();
      await waitFor('the default keys', async () => /c canvas.*r refresh/.test(await footer()));
    } finally {
      owned.kill();
    }
  });

  it('goes to the pane of an agent', async () => {
    const l = await live(needs, 3);
    const session = await sessionOf('setup');
    await call(needs, 'select', { key: keyOf(l, 'setup') });
    const r = await go(needs, 'open_selected');
    expect(r).toMatchObject({ status: 'focused', block_id: l.items.find((i) => i.run_id === 'setup')!.block_id });
    expect(await focusedBlock(session)).toBe(r.block_id);
  });

  it('says where a pane is when no app can be sent there', async () => {
    const l = await live(needs, 3);
    await call(needs, 'select', { key: keyOf(l, 'migrate') });
    expect(await go(needs, 'open_selected')).toMatchObject({ status: 'manual', place: { session: expect.stringContaining('migrate') } });
    expect(await text(needs)).toContain('is in session');
  });

  it('shows the exact decision in the canvas, and decides nothing whatever is typed or clicked', async () => {
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    const l = await live(inPlan, 3);
    const before = logOf('plan');
    const { canvas_block } = await status(e, 'plan');
    await click(inPlan, 6, await lineOf(inPlan, 'DECISION'));
    await click(inPlan, COLS - 4, await lineOf(inPlan, 'DECISION'));
    await waitFor('the canvas in focus', async () => (await focusedBlock(plan)) === canvas_block);
    expect(await go(inPlan, 'focus_selected')).toMatchObject({ status: 'focused', block_id: canvas_block });
    expect(ipc(e, 'canvas_focus', { canvas_id: canvas_block, run_id: 'plan', node_id: 'plan_gate', iter: 1, pending_gate: true })).toMatchObject({ status: 'current', handled: [canvas_block] });
    await call(inPlan, 'select', { key: keyOf(l, 'plan') });
    for (const k of ['1', '2', '3', 'y', 'n', 'a', 'A', 'd', 'l', 'p', 's', 'x', ' ', '\t', '\x03', '\x1b']) await type(inPlan, k);
    for (let y = 1; y <= ROWS; y += 2) await click(inPlan, 30, y);
    await sleep(1500);
    expect(logOf('plan')).toBe(before);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('opens a canvas on the decision when the run has none', async () => {
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    await call(inPlan, 'select', { key: keyOf(await live(inPlan, 3), 'plan') });
    // A run whose canvas shows nothing: the engine would bring its own back, so ask at once.
    const { canvas_block } = await status(e, 'plan');
    await api('block.close', { session_id: plan, block_id: canvas_block });
    const r = await go(inPlan, 'open_selected');
    expect(r.status).toBe('focused');
    expect(r.block_id).not.toBe(canvas_block);
    expect(await focusedBlock(plan)).toBe(r.block_id);
    await waitFor('the decision', async () => /approve/i.test(await rex('capture', '-s', plan, '-b', r.block_id)));
    // The engine looks for the canvas that it recorded every 3 s. This one is enough for it.
    for (const end = Date.now() + 9000; Date.now() < end; await sleep(500)) expect(await canvases(plan)).toEqual([r.block_id]);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('opens many times in a row, each right after a change that Rex saves', async () => {
    // Rex holds a session while it saves a block, and saves it only between two calls of its methods.
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    const key = keyOf(await live(inPlan, 3), 'plan');
    for (let i = 0; i < 6; i++) {
      const other = (await list(inPlan)).items.find((x) => x.key !== key)!.key;
      await call(inPlan, 'select', { key: other });
      await call(inPlan, 'select', { key });
      const at = Date.now();
      expect((await go(inPlan, 'open_selected')).status).toBe('focused');
      expect(Date.now() - at).toBeLessThan(8000);
    }
    expect(await canvases(plan)).toHaveLength(1);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('comes back from SIGKILL with the same blocks and selection', async () => {
    const l = await live(needs, 3);
    await call(needs, 'select', { key: keyOf(l, 'migrate') });
    await sleep(1500); // Rex saves the block after a checkpoint
    const { pid } = await plugin();
    process.kill(pid, 'SIGKILL');
    await waitFor('a new plugin process', async () => {
      const p = await plugin();
      return p.pid && p.pid !== pid && p.creators?.length;
    });
    expect((await live(needs, 3)).selected).toBe(keyOf(l, 'migrate'));
  });

  it('says that the daemon is gone, never starts it, and reconnects by itself', async () => {
    // An open canvas starts the daemon again, as it should. Close them all while the daemon cannot
    // reopen them, so that only the plugin could be what starts one here.
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGSTOP');
    for (const { session_id } of (await api('session.list', {})).sessions)
      for (const b of (await api('session.list_blocks', { session_id })).blocks)
        if (b.label === 'rex-wf canvas') await api('block.close', { session_id, block_id: b.block_id });
    process.kill(pid, 'SIGKILL');
    await waitFor('the offline list', async () => (await list(needs)).link === 'offline');
    expect(await text(needs)).toMatch(/○ .*as of/);
    await call(needs, 'refresh');
    await sleep(3000);
    expect(daemonPid(e)).toBeNull();
    expect((await list(needs)).items).toHaveLength(3);
    await status(e, 'plan'); // starts it
    expect(daemonPid(e)).not.toBe(pid);
    await live(needs, 3);
  });

  it('refuses a decision that was made meanwhile, and shows what is true now', async () => {
    const l = await live(needs, 3);
    const key = keyOf(l, 'plan');
    await call(needs, 'select', { key });
    ipc(e, 'gate_decide', { run_id: 'plan', node: 'plan_gate', iter: 1, choice: 'approve', note: null, confirm_sha: null });
    await waitFor('the decision to leave the list', async () => !(await list(needs)).items.some((i) => i.key === key), 20_000, 50);
    const r = await go(needs, 'open_selected');
    expect(r.status).toBe('stale');
    const after = await list(needs);
    expect(after.selected).not.toBe(key);
    expect(after.items.map((i) => i.key)).not.toContain(key);
  });

  it('keeps blocks and selection over a restart of Rex', async () => {
    // The agents end with Rex, so what needs you changes. The steps of a run are there before and after.
    const monitor = await newBlock(await sessionOf('setup'), 'monitor', { run: 'setup' });
    await waitFor('the live step', async () => (await list(monitor)).items.length > 0);
    await call(monitor, 'toggle_filter');
    await call(monitor, 'select', { key: 'setup/report' });
    const { items } = await list(monitor);
    await stopServer();
    await startServer();
    const back = await waitFor('the restored block', async () => {
      const v = await list(monitor);
      return v.link === 'live' && v.items.length ? v : null;
    });
    expect(back).toMatchObject({ selected: 'setup/report', filter: 'all' });
    expect(back.items.map((i) => i.key)).toEqual(items.map((i) => i.key));
    expect((await list(needs)).filter).toBe('all'); // the same id, too
  });
});

describe.skipIf(!ok)('UX.4a without the plugin', { timeout: 60_000 }, () => {
  it('runs keep their canvas in a terminal pane, and nothing else', async () => {
    const t = makeEnv('ux4a-plain', linear(), { worker: { hang: true } });
    try {
      expect((await cli(t, ['run', 'wf', '--input', 'x', '--run-id', 'plain'])).code).toBe(0);
      const s = await waitFor('the canvas', async () => {
        const v = await status(t, 'plain');
        return v.canvas_block ? v : null;
      });
      const { blocks } = JSON.parse(execFileSync('rex', ['-S', SERVER, '--autostart=false', 'api', 'call', 'session.list_blocks', JSON.stringify({ session_id: s.rex_session })], { encoding: 'utf8' }));
      expect(blocks.map((b: { flavor: string }) => b.flavor)).not.toContain('com.rexwf.monitor');
      expect(blocks.map((b: { block_id: string }) => b.block_id)).toContain(s.canvas_block);
    } finally {
      await teardown(t, 'plain');
    }
  });
});
