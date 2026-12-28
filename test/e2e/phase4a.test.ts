/** Phase 4a against real Rex panes and a real daemon, on the isolated server only. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/schema/events.ts';
import { groupAlive } from '../../src/engine/shellRunner.ts';
import { BIN, type Env, SERVER, cli, daemonPid, events, isolatedServerOk, makeEnv, outsideGit, status, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    cleanups.length = 0;
  }
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 10_000 });
const flow = (nodes: object[], edges: [string, string][], more: object = {}) => ({
  version: 1, name: 'wf', agents: { worker: { provider: 'claude' } }, ...more,
  nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end', outcome: 'completed' }],
  edges: edges.map(([from, to]) => ({ from, to })),
});
const agent = (id: string, o: object = {}) => ({ id, type: 'agent', agent: 'worker', prompt: 'Do it', ...o });
const sh = (id: string, o: object) => ({ id, type: 'shell', ...o });
const nodeDir = (e: Env, run: string, id: string, iter = 1) => path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', id, `iter-${iter}`);
const log = (e: Env, run: string, id: string) => fs.readFileSync(path.join(nodeDir(e, run, id), 'shell.log'), 'utf8');
const completed = (e: Env, run: string, id: string) => events(e, run).find((x) => x.t === 'node_completed' && x.node === id) as Extract<RunEvent, { t: 'node_completed' }> | undefined;
async function start(e: Env, run: string, ...more: string[]) {
  cleanups.push(() => teardown(e, run));
  const r = await cli(e, ['run', 'wf', '--input', 'the task', '--run-id', run, ...more]);
  expect(r.code, r.stderr).toBe(0);
}
/** The run ends, and as completed. */
async function ended(e: Env, run: string, ms = 60_000): Promise<void> {
  const over = await waitFor('the run ended', () => events(e, run).find((x) => x.t === 'run_ended'), ms).catch(async (err: Error) => {
    throw new Error(`${err.message}\n${JSON.stringify((await status(e, run)).nodes, null, 1)}`);
  });
  expect(over).toMatchObject({ outcome: 'completed' });
}

describe.skipIf(!ok)('Phase 4a acceptance (isolated Rex)', () => {
  it('4a.1 · argv arrives as it is, with its environment, in each folder of a run', async () => {
    const args = ['a b', "it's", '"q"', '$(touch pwned)', '; touch pwned', '&&', '*', '', 'l1\nl2', 'FOO=bar', '$HOME', '{{run.input}}', '{{params.p}}'];
    // Only what is looked at: the rest of the environment is the caller's, and may hold secrets.
    const dump = 'const { MSG, EMPTY, REX_WF_RUN } = process.env; console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: { MSG, EMPTY, REX_WF_RUN } }))';
    const argv = ['node', '{{run.repo}}/tools/dump.mjs', ...args];
    const env = { MSG: 'for {{run.input}}; $X', EMPTY: '' };
    const e = makeEnv('argv', flow(
      [sh('repo', { argv, env, subdir: 'tools' }), sh('run', { argv, env, cwd: 'run' }), sh('iter', { argv, env, cwd: 'iteration', subdir: 'out' })],
      [['start.out', 'repo'], ['repo.ok', 'run'], ['run.ok', 'iter'], ['iter.ok', 'done']],
      { params: { p: '`touch pwned` "x"' } },
    ), {}, {}, (repo) => {
      fs.mkdirSync(path.join(repo, 'tools'));
      fs.writeFileSync(path.join(repo, 'tools', 'dump.mjs'), dump);
    });
    await start(e, 'argv');
    await ended(e, 'argv');
    const real = fs.realpathSync(e.repo);
    const where = { repo: path.join(real, 'tools'), run: path.join(real, '.rex-wf', 'runs', 'argv'), iter: path.join(fs.realpathSync(nodeDir(e, 'argv', 'iter')), 'out') };
    for (const [id, cwd] of Object.entries(where)) {
      const got = JSON.parse(log(e, 'argv', id)) as { args: string[]; cwd: string; env: Record<string, string> };
      expect(got.args, id).toEqual([...args.slice(0, -2), 'the task', '`touch pwned` "x"']);
      expect(got.cwd).toBe(cwd);
      expect(got.env).toMatchObject({ MSG: 'for the task; $X', EMPTY: '', REX_WF_RUN: 'argv' });
      expect(fs.existsSync(path.join(cwd, 'pwned'))).toBe(false);
    }
  }, 90_000);

  it('4a.2 · in an agent’s worktree a command sees its edits, and has it to itself', async () => {
    const slow = (name: string) => ({ argv: ['sh', '-c', `test ! -e busy || exit 9; touch busy; sleep 1; rm busy; echo by ${name} >> made.txt; pwd -P; cat work.txt`], cwd: 'worktree:code' });
    const e = makeEnv('tree', flow(
      [agent('code'), agent('more', { session: 'reuse:code' }), sh('one', slow('one')), sh('two', { ...slow('two'), cwd: 'worktree:more' }), { id: 'all', type: 'join' }],
      [['start.out', 'code'], ['code.done', 'one'], ['code.done', 'more'], ['code.done', 'two'], ['one.ok', 'all'], ['more.done', 'all'], ['two.ok', 'all'], ['all.out', 'done']],
    ), { code: { edit: 'work.txt', delay: 0.5 }, more: { edit: 'more.txt', delay: 1 } });
    await start(e, 'tree');
    await ended(e, 'tree', 80_000);
    const evs = events(e, 'tree');
    // From when each took the worktree to when it was over: one after the other.
    const span = ['one', 'two', 'more'].map((id) => {
      const at = (t: string) => evs.findIndex((x) => x.t === t && 'node' in x && x.node === id);
      return { id, from: at(id === 'more' ? 'node_activated' : 'shell_started'), to: at('node_completed') };
    }).sort((a, b) => a.from - b.from);
    for (const s of span) {
      expect(s.from, s.id).toBeGreaterThan(-1);
      expect(s.to, s.id).toBeGreaterThan(s.from);
    }
    for (let i = 1; i < span.length; i++) expect(span[i]!.from, JSON.stringify(span)).toBeGreaterThan(span[i - 1]!.to);
    expect(log(e, 'tree', 'one')).toMatch(/edit by tree:code:1/);
    const wt = log(e, 'tree', 'one').split('\n')[0]!;
    expect(log(e, 'tree', 'two').split('\n')[0]).toBe(wt);
    expect(fs.readFileSync(path.join(wt, 'made.txt'), 'utf8').trim().split('\n').sort()).toEqual(['by one', 'by two']);
    expect(fs.existsSync(path.join(wt, 'more.txt'))).toBe(true);
    for (const f of ['made.txt', 'work.txt', 'busy']) expect(fs.existsSync(path.join(e.repo, f)), f).toBe(false);
  }, 120_000);

  it('4a.3 · a script edited after it was confirmed is not run', async () => {
    const e = makeEnv('plan', flow([sh('bench', { argv: ['bash', 'scripts/bench.sh', '--n', '1 2'] })], [['start.out', 'bench'], ['bench.ok', 'done']]), {}, {}, (repo) => {
      fs.mkdirSync(path.join(repo, 'scripts'));
      fs.writeFileSync(path.join(repo, 'scripts', 'bench.sh'), 'echo "ran $2"\n');
    });
    const script = path.join(e.repo, 'scripts', 'bench.sh');
    const preview = async () => JSON.parse((await cli(e, ['preview', 'wf', '--input', 'the task', '--json'])).stdout) as { plan_sha: string; script_digests: object };
    const seen = await preview();
    expect(seen.script_digests).toMatchObject({ bench: [{ path: 'scripts/bench.sh', status: 'file' }] });
    expect((await cli(e, ['preview', 'wf', '--input', 'the task'])).stdout).toContain('bench: scripts/bench.sh · ');
    fs.appendFileSync(script, 'touch pwned\n');
    const refused = await cli(e, ['run', 'wf', '--input', 'the task', '--run-id', 'no', '--expect-plan', seen.plan_sha]);
    expect(refused.code, refused.stderr).toBe(3);
    expect(events(e, 'no')).toEqual([]);
    const now = await preview();
    await start(e, 'plan', '--expect-plan', now.plan_sha);
    await ended(e, 'plan');
    expect(log(e, 'plan', 'bench')).toBe('ran 1 2\n');
    const frozen = JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', 'plan', 'engine', 'workflow.json'), 'utf8')) as { scripts: object };
    expect(frozen.scripts).toEqual(now.script_digests);
  }, 90_000);

  it('4a.4 · a command outlives a killed daemon, and its status is what the next one goes on with', async () => {
    const e = makeEnv('crash', flow(
      [sh('slow', { argv: ['sh', '-c', 'echo "$1" >> ../count; until [ -e ../go ]; do sleep 0.1; done; echo "end $1"; exit 7', '_', 'a  b'] }), sh('after', { cmd: 'echo after' })],
      [['start.out', 'slow'], ['slow.ok', 'done'], ['slow.fail', 'after'], ['after.ok', 'done']],
    ));
    await start(e, 'crash');
    await waitFor('it runs', () => fs.existsSync(path.join(e.dir, 'count')));
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGKILL');
    await waitFor('the daemon is gone', () => daemonPid(e) !== pid);
    fs.writeFileSync(path.join(e.dir, 'go'), '');
    await waitFor('its status on disk', () => fs.existsSync(path.join(nodeDir(e, 'crash', 'slow'), 'shell.exit')));
    await status(e, 'crash'); // starts a new daemon
    await ended(e, 'crash');
    expect(completed(e, 'crash', 'slow')).toMatchObject({ verdicts: ['fail'], summary: 'exit 7' });
    expect(fs.readFileSync(path.join(e.dir, 'count'), 'utf8')).toBe('a  b\n'); // once
    expect(log(e, 'crash', 'slow')).toBe('end a  b\n');
  }, 90_000);

  // Its first process ends when it is told to; what that started goes on writing for as long as it can.
  const STUBBORN = "echo $$ >> pids; test ! -e once || exit 0; touch once; trap '' TERM; while :; do echo x >> beat; sleep 0.05; done";
  const started = (e: Env, run: string, id: string) => (events(e, run).find((x) => x.t === 'shell_started' && x.node === id) as { pid: number } | undefined)?.pid;
  const killDaemon = async (e: Env) => {
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGKILL');
    await waitFor('the daemon is gone', () => daemonPid(e) !== pid);
  };

  it('4a.5 · a command whose daemon was killed times out under the next one, and the worktree is only then used again', async () => {
    const e = makeEnv('late', flow(
      [agent('code'), sh('slow', { cmd: STUBBORN, cwd: 'worktree:code', timeout_sec: 4 }), sh('after', { cmd: 'a=$(wc -c < beat); sleep 1; test "$a" = "$(wc -c < beat)"', cwd: 'worktree:code' })],
      [['start.out', 'code'], ['code.done', 'slow'], ['slow.ok', 'done'], ['slow.fail', 'after'], ['after.ok', 'done']],
    ), { code: { delay: 0.2 } });
    await start(e, 'late');
    const pid = await waitFor('it runs', () => started(e, 'late', 'slow'));
    await killDaemon(e);
    expect(groupAlive(pid)).toBe(true);
    await status(e, 'late'); // starts a new daemon
    await ended(e, 'late');
    expect(groupAlive(pid)).toBe(false);
    expect(completed(e, 'late', 'slow')).toMatchObject({ verdicts: ['fail'], summary: 'timed out after 4s' });
    expect(completed(e, 'late', 'after')).toMatchObject({ verdicts: ['ok'] });
  }, 90_000);

  it('4a.6 · a Retry after the daemon was killed ends the first command before it starts the second', async () => {
    const e = makeEnv('again', flow([agent('code'), sh('s', { cmd: STUBBORN, cwd: 'worktree:code' })], [['start.out', 'code'], ['code.done', 's'], ['s.ok', 'done']]), { code: { delay: 0.2 } });
    await start(e, 'again');
    const pid = await waitFor('it runs', () => started(e, 'again', 's'));
    await killDaemon(e);
    const r = await cli(e, ['recover', '--run', 'again', 's', 'retry']);
    expect(r.code, r.stderr).toBe(0);
    await ended(e, 'again');
    expect(groupAlive(pid)).toBe(false);
    expect(completed(e, 'again', 's')).toMatchObject({ iter: 2, verdicts: ['ok'] });
  }, 90_000);

  it('4a.7 · a subfolder that leads out is held before anything runs, and a Retry goes on once it is put right', async () => {
    const e = makeEnv('sub', flow([sh('s', { cmd: 'touch ran; pwd -P', subdir: 'pkg' })], [['start.out', 's'], ['s.ok', 'done']]), {}, {}, (repo) => {
      fs.mkdirSync(path.join(repo, '..', 'outside'));
      fs.symlinkSync('../outside', path.join(repo, 'pkg'));
    });
    await start(e, 'sub');
    const held = await waitFor('the hold', async () => (await status(e, 'sub')).holds.find((h) => h.node === 's'));
    expect(held).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/leads out of/) });
    expect(fs.readdirSync(path.join(e.dir, 'outside'))).toEqual([]);
    fs.unlinkSync(path.join(e.repo, 'pkg'));
    fs.mkdirSync(path.join(e.repo, 'pkg'));
    expect((await cli(e, ['recover', '--run', 'sub', 's', 'retry'])).code).toBe(0);
    await ended(e, 'sub');
    expect(fs.existsSync(path.join(e.repo, 'pkg', 'ran'))).toBe(true);
  }, 90_000);

  it('4a.8 · without Git a workflow of commands runs in the folder, the run folder and its own', async () => {
    const wf = flow([sh('a', { argv: ['pwd', '-P'] }), sh('b', { argv: ['pwd', '-P'], cwd: 'run' }), sh('c', { argv: ['pwd', '-P'], cwd: 'iteration' })], [['start.out', 'a'], ['a.ok', 'b'], ['b.ok', 'c'], ['c.ok', 'done']]);
    const e = outsideGit(makeEnv('plain', wf));
    cleanups.push(() => fs.rmSync(path.dirname(e.repo), { recursive: true, force: true }));
    fs.mkdirSync(path.join(e.repo, '.rex-wf', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(e.repo, '.rex-wf', 'workflows', 'wf.json'), JSON.stringify(wf));
    await start(e, 'plain');
    await waitFor('the run ended', async () => (await status(e, 'plain')).state === 'ended');
    const dir = path.join(fs.realpathSync(e.env.REX_WF_STATE_DIR!), 'runs', 'plain'); // nothing is written into the folder itself
    const iter = (id: string) => path.join(dir, 'nodes', id, 'iter-1');
    expect(['a', 'b', 'c'].map((id) => fs.readFileSync(path.join(iter(id), 'shell.log'), 'utf8').trim())).toEqual([e.repo, dir, iter('c')]);
  }, 90_000);

  it('4a.9 · a script chosen in the form, with an argument that has a space, is saved as argv and runs', async () => {
    const e = makeEnv('form', flow([sh('say', { cmd: 'true' })], [['start.out', 'say'], ['say.ok', 'done']]), {}, {}, (repo) => {
      fs.mkdirSync(path.join(repo, 'scripts'));
      fs.writeFileSync(path.join(repo, 'scripts', 'say.sh'), 'printf "<%s>" "$@"\n');
      fs.writeFileSync(path.join(repo, 'scripts', 'other.py'), '');
    });
    const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT! };
    const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [{ window_label: 'desk', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'desk', options: { command: [BIN, 'canvas', '--edit', 'wf'], cwd: e.repo, env, size: { columns: 140, rows: 44 } } } } }] }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    cleanups.push(() => { try { rex(['kill', made.session_id]); } catch { /* gone */ } });
    const block = made.initial_windows[0]!.block_ids[0]!;
    const screen = () => rex(['capture', '-s', block, '-b', block]);
    const key = (k: string) => rex(['send-key', '-s', block, '-b', block, k]);
    const type = (t: string) => rex(['send', '-s', block, '-b', block, t]);
    const shows = (what: string | RegExp) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? screen().includes(what) : what.test(screen())), 20_000).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); });
    await shows('· editing');
    // From step to step until the form of this one opens; each key is given once the last one shows.
    const changes = (from: string) => waitFor('the screen to change', () => (screen() === from ? undefined : screen()), 10_000);
    for (let i = 0; i < 6 && !screen().includes('say · command'); i++) {
      let was = screen();
      key('tab');
      was = await changes(was);
      key('enter');
      was = await changes(was);
      if (was.includes('say · command')) break;
      key('escape');
      await changes(was);
    }
    await shows('● Inline script');
    key('shift+tab'); // from the command to how it is written
    key('right');
    await shows('● Script file');
    key('tab'); // the path
    key('tab'); // the list beside it
    key('enter');
    await shows('Script for say');
    type('say.sh');
    await shows('1 of 2');
    key('enter');
    await shows('scripts/say.sh');
    await shows('runs with bash');
    key('tab'); // Run with
    key('tab'); // Arguments
    type('a b');
    key('enter');
    type('$HOME');
    type('\x13');
    await shows('updated say (u undoes)');
    const saved = () => (JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'workflows', 'wf.json'), 'utf8')) as { nodes: Record<string, unknown>[] }).nodes.find((n) => n.id === 'say')!;
    const want = { id: 'say', type: 'shell', argv: ['bash', 'scripts/say.sh', 'a b', '$HOME'] };
    await waitFor('the edit saved', () => 'argv' in saved()).catch((err: Error) => { throw new Error(`${err.message}\n${JSON.stringify(saved())}\n${screen()}`); });
    expect(saved()).toEqual(want);
    await start(e, 'form');
    await ended(e, 'form');
    expect(log(e, 'form', 'say')).toBe('<a b><$HOME>');
  }, 120_000);
});
