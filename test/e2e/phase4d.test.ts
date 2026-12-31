/** Phase 4d against a real Rex and a real daemon, on the isolated server only: what waits, and what tells it to go on. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/schema/events.ts';
import { BIN, type Env, SERVER, cli, daemonPid, events, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flow = (nodes: object[], edges: [string, string, object?][]) => ({
  version: 1, name: 'wf',
  nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end', outcome: 'completed' }],
  edges: edges.map(([from, to, o]) => ({ from, to, ...o })),
});
const sh = (id: string, cmd: string) => ({ id, type: 'shell', cmd });
const wait = (o: object = {}) => ({ id: 'ci', type: 'wait', signal: 'ci.finished', ...o });
const DATA = { build: { type: 'string' }, ms: { type: 'number' }, green: { type: 'boolean' }, by: { type: 'node_ref', of: ['push'] } };
const GOOD = ['--data', 'build=b 7', '--data', 'ms=12.5', '--data', 'green=true', '--data', 'by=push'];
const SAYS = 'ci: {{nodes.ci.data.build}}, {{nodes.ci.data.ms}} ms';
/** push → ci → use → say → done; ci.timeout → late → done. */
const line = (o: object = {}) => flow(
  [sh('push', 'echo pushed'), wait({ data_schema: DATA, ...o }), sh('use', 'echo "$WF_DATA_CI_BUILD|$WF_DATA_CI_MS|$WF_DATA_CI_GREEN|{{nodes.ci.data.by}}"'), sh('late', 'echo late'), { id: 'say', type: 'report', template: `${SAYS}\n\n{{arrivals}}` }],
  [['start.out', 'push'], ['push.ok', 'ci'], ['ci.received', 'use'], ['ci.timeout', 'late'], ['use.ok', 'say'], ['say.out', 'done'], ['late.ok', 'done']],
);

const read = (e: Env, run: string, id: string, file: string, iter = 1) => fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', id, `iter-${iter}`, file), 'utf8');
const completed = (e: Env, run: string, id = 'ci') => events(e, run).filter((x) => x.t === 'node_completed' && x.node === id) as Extract<RunEvent, { t: 'node_completed' }>[];
const begun = (e: Env, run: string, id: string) => events(e, run).filter((x) => x.t === 'node_activated' && x.node === id).length;
const signals = (e: Env, run: string) => events(e, run).flatMap((x) => (x.t === 'signal_received' ? [`${x.signal_id}@${x.iter}`] : []));
const signal = (e: Env, run: string, iter: number, id: string, ...more: string[]) => cli(e, ['signal', '--run', run, '--node', 'ci', '--iter', String(iter), '--signal-id', id, ...more]);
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
const waits = (e: Env, run: string, iter = 1) => waitFor(`ci to wait in iteration ${iter}`, () => events(e, run).some((x) => x.t === 'node_activated' && x.node === 'ci' && x.iter === iter), 60_000);
async function refused(r: ReturnType<typeof cli>, says: string | RegExp) {
  const { code, stdout, stderr } = await r;
  expect(code, stdout).not.toBe(0);
  expect(stdout).toBe('');
  expect(stderr).toMatch(says);
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * The daemon stops where it is, and the run's canvas closes, which would start another one as soon as it is
 * gone. The canvas goes second: a daemon that still acts would open it again.
 */
async function freeze(e: Env, run: string): Promise<number> {
  const { canvas_block, rex_session } = await status(e, run);
  const pid = daemonPid(e)!;
  process.kill(pid, 'SIGSTOP');
  cleanups.push(() => void (daemonPid(e) === pid && process.kill(pid, 'SIGKILL'))); // where the test ends before it does so: stopped, it takes no other signal
  const at = ['-s', rex_session!];
  const blocks = () => (JSON.parse(rex(['api', 'call', 'session.list_blocks', '-', ...at], JSON.stringify({ session_id: rex_session }))) as { blocks: { block_id: string }[] }).blocks.map((b) => b.block_id);
  if (canvas_block && blocks().includes(canvas_block)) {
    rex(['split', ...at, '-b', canvas_block, '--focus=false', '--shell=none', '--', '/bin/sleep', '600']); // the session outlives its canvas
    rex(['api', 'call', 'block.close', '-', ...at], JSON.stringify({ session_id: rex_session, block_id: canvas_block }));
    await waitFor('the canvas is closed', () => !blocks().includes(canvas_block), 10_000, 50);
  }
  return pid;
}
/** Kill the daemon without a word, as a crash would. Nobody is left to start another one: whoever calls next does. */
async function kill(e: Env, pid: number): Promise<void> {
  process.kill(pid, 'SIGKILL');
  await waitFor('the daemon is gone', () => !alive(pid), 10_000, 20);
  await sleep(1500);
  expect(daemonPid(e)).toBeNull();
}

describe.skipIf(!ok)('Phase 4d acceptance (isolated Rex)', () => {
  it('4d.1 · it waits without a pane until it is told; its data reaches a command and the report; told twice it goes on once', async () => {
    const e = makeEnv('tell', line());
    await start(e, 'tell');
    await waits(e, 'tell');
    await sleep(1500); // some ticks of the daemon: nothing stalls, and nothing goes on
    const snap = await status(e, 'tell');
    const ci = snap.nodes.find((n) => n.id === 'ci')!;
    expect([snap.state, ci.status, ci.block_id ?? null, ci.holds]).toEqual(['running', 'waiting', null, []]);
    const { blocks } = JSON.parse(rex(['api', 'call', 'session.list_blocks', '-', '-s', snap.rex_session!], JSON.stringify({ session_id: snap.rex_session }))) as { blocks: { block_id: string }[] };
    expect(blocks.map((b) => b.block_id)).toEqual([snap.canvas_block]); // the run's canvas, and nothing for the wait
    const said = (await cli(e, ['status', '--run', 'tell'])).stdout;
    expect(said).toContain('for signal ci.finished · no time limit');
    expect(said).toContain(`rex-wf signal --run tell --started-at ${snap.started_at} --node ci --iter 1 --signal-id ci-1 --data build --data ms --data green --data by\n      fill each --data with =VALUE (build: string, ms: number, green: boolean, by: step)\n`);

    await refused(signal(e, 'tell', 2, 'sig-1', ...GOOD), 'has not reached iteration 2');
    await refused(signal(e, 'tell', 1, 'sig-1', '--data', 'ms=fast'), /ci still waits: .*ms/);
    await refused(signal(e, 'tell', 1, 'sig-1', '--data', 'more=1'), 'more');
    expect(completed(e, 'tell')).toEqual([]);
    await refused(signal(e, 'tell', 1, 'sig-1', ...GOOD, '--started-at', '2020-01-01T00:00:00.000Z'), 'a different run now has the id tell');
    const { started_at } = JSON.parse(fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'runs.json'), 'utf8')).runs.tell as { started_at: string };
    expect(started_at).toBe(snap.started_at);
    const first = await signal(e, 'tell', 1, 'sig-1', '--started-at', started_at, ...GOOD, '--summary', 'all green');
    expect(first, first.stderr).toMatchObject({ code: 0, stdout: 'delivered: ci.finished to ci iteration 1 of tell\n' });
    const again = await signal(e, 'tell', 1, 'sig-1', ...GOOD, '--json');
    expect([again.code, JSON.parse(again.stdout)]).toMatchObject([0, { status: 'duplicate', node: 'ci', iter: 1, signal: 'ci.finished', signal_id: 'sig-1' }]);
    await ended(e, 'tell');
    expect((await signal(e, 'tell', 1, 'sig-1')).stdout).toContain('duplicate');
    await refused(signal(e, 'tell', 1, 'sig-2'), 'has ended');
    expect(completed(e, 'tell')).toMatchObject([{ iter: 1, verdicts: ['received'], data: { build: 'b 7', ms: '12.5', green: 'true', by: 'push' }, summary: 'all green' }]);
    expect([signals(e, 'tell'), begun(e, 'tell', 'use'), begun(e, 'tell', 'late')]).toEqual([['sig-1@1'], 1, 0]);
    expect(read(e, 'tell', 'use', 'shell.log')).toBe('b 7|12.5|true|push\n');
    expect(read(e, 'tell', 'say', 'report.md')).toContain('ci: b 7, 12.5 ms');
  }, 90_000);

  it('4d.1 · the command that status shows, pasted into a shell, tells nothing until its data is filled in', async () => {
    const e = makeEnv('paste', line());
    await start(e, 'paste');
    await waits(e, 'paste');
    const shown = /send it: (rex-wf signal .*)/.exec((await cli(e, ['status', '--run', 'paste'])).stdout)![1]!;
    const paste = (shell: string, command: string) => {
      const r = spawnSync(shell, ['-c', command.replace(/^rex-wf/, `'${BIN}'`)], { cwd: e.repo, env: e.env, encoding: 'utf8', timeout: 30_000 });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const fill = (values: Record<string, string>) => Object.entries(values).reduce((c, [k, v]) => c.replace(`--data ${k}`, `--data ${k}=${v}`), shown);
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s))) {
      for (const [command, key] of [[shown, 'build'], [fill({ ms: '1', green: 'true', by: 'push' }), 'build'], [fill({ build: 'x', ms: '1', green: 'true' }), 'by']] as const) {
        expect(paste(shell, command), `${shell} ${command}`).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining(`--data expects KEY=VALUE (got "${key}")`) });
      }
    }
    expect([signals(e, 'paste'), completed(e, 'paste')]).toEqual([[], []]);
    // A text may well look like what stood there once.
    const sent = paste('/bin/sh', fill({ build: "'<string>'", ms: '1.5', green: 'true', by: 'push' }));
    expect(sent, sent.stderr).toMatchObject({ code: 0, stdout: 'delivered: ci.finished to ci iteration 1 of paste\n' });
    await ended(e, 'paste');
    expect(completed(e, 'paste')).toMatchObject([{ verdicts: ['received'], data: { build: '<string>', ms: '1.5', green: 'true', by: 'push' } }]);
    expect(signals(e, 'paste')).toEqual(['ci-1@1']);
  }, 90_000);

  it('4d.2 · a loop comes back to it: neither the signal of the last round nor its iteration counts for this one', async () => {
    const e = makeEnv('loop', flow([wait(), sh('check', 'test -e ../once || { touch ../once; exit 1; }')], [['start.out', 'ci'], ['ci.received', 'check'], ['check.fail', 'ci', { loop: true, max_traversals: 3 }], ['check.ok', 'done']]));
    await start(e, 'loop');
    await waits(e, 'loop');
    expect((await signal(e, 'loop', 1, 'sig-1')).code).toBe(0);
    await waits(e, 'loop', 2);
    await refused(signal(e, 'loop', 2, 'sig-1'), 'signal id "sig-1" was already used for ci iteration 1');
    await refused(signal(e, 'loop', 1, 'sig-2'), 'iteration 1 of ci already received its signal; it waits in iteration 2 now');
    expect((await signal(e, 'loop', 1, 'sig-1')).stdout).toContain('duplicate'); // the first one, sent again
    expect([completed(e, 'loop').length, (await status(e, 'loop')).nodes.find((n) => n.id === 'ci')!.status]).toEqual([1, 'waiting']);
    expect((await signal(e, 'loop', 2, 'sig-2')).stdout).toContain('delivered');
    await ended(e, 'loop');
    expect([signals(e, 'loop'), completed(e, 'loop').map((x) => x.iter)]).toEqual([['sig-1@1', 'sig-2@2'], [1, 2]]);
  }, 90_000);

  it('4d.3 · its time is up: the run goes the other way, and what comes later is refused', async () => {
    const wf = line({ timeout_sec: 2 }) as { nodes: { id: string; cmd?: string }[] };
    wf.nodes.find((n) => n.id === 'late')!.cmd = 'until [ -e ../go ]; do sleep 0.1; done';
    const e = makeEnv('late', wf);
    await start(e, 'late');
    await waitFor('it to time out', () => completed(e, 'late')[0], 30_000);
    await refused(signal(e, 'late', 1, 'sig-1', ...GOOD), /iteration 1 of ci timed out at/);
    fs.writeFileSync(path.join(e.dir, 'go'), '');
    await ended(e, 'late');
    await refused(signal(e, 'late', 1, 'sig-1', ...GOOD), 'has ended');
    expect(completed(e, 'late')).toMatchObject([{ iter: 1, verdicts: ['timeout'], data: {}, summary: 'timed out after 2s' }]);
    expect([signals(e, 'late'), begun(e, 'late', 'late'), begun(e, 'late', 'use')]).toEqual([[], 1, 0]);
    const [began, over] = events(e, 'late').filter((x) => (x.t === 'node_activated' || x.t === 'node_completed') && x.node === 'ci').map((x) => Date.parse(x.at));
    expect(over! - began!).toBeGreaterThanOrEqual(2000);
    expect(over! - began!).toBeLessThan(10_000);
  }, 90_000);

  it('4d.4 · the daemon dies while it waits: the signal starts another one, and the run goes on', async () => {
    const e = makeEnv('crash', line());
    await start(e, 'crash');
    await waits(e, 'crash');
    const pid = await freeze(e, 'crash');
    await kill(e, pid);
    const r = await signal(e, 'crash', 1, 'sig-1', ...GOOD);
    expect(r, r.stderr).toMatchObject({ code: 0, stdout: expect.stringContaining('delivered') });
    const second = daemonPid(e);
    expect(second).not.toBeNull();
    expect(second).not.toBe(pid);
    await ended(e, 'crash');
    await kill(e, await freeze(e, 'crash'));
    expect((await signal(e, 'crash', 1, 'sig-1', ...GOOD)).stdout).toContain('duplicate');
    expect([begun(e, 'crash', 'ci'), completed(e, 'crash').length, begun(e, 'crash', 'use')]).toEqual([1, 1, 1]);
    expect(read(e, 'crash', 'use', 'shell.log')).toBe('b 7|12.5|true|push\n');
  }, 90_000);

  it('4d.5 · its time runs out while no daemon lives: the late signal ends the wait, and is refused', async () => {
    const e = makeEnv('down', line({ timeout_sec: 8 }));
    await start(e, 'down');
    await waits(e, 'down');
    await kill(e, await freeze(e, 'down'));
    const from = Date.parse(events(e, 'down').find((x) => x.t === 'node_activated' && x.node === 'ci')!.at);
    await sleep(Math.max(0, from + 8500 - Date.now()));
    expect([completed(e, 'down'), daemonPid(e)]).toEqual([[], null]);
    await refused(signal(e, 'down', 1, 'sig-1', ...GOOD), /iteration 1 of ci timed out at|has ended/);
    await ended(e, 'down');
    expect(completed(e, 'down')).toMatchObject([{ verdicts: ['timeout'], data: {}, summary: 'timed out after 8s' }]);
    expect([signals(e, 'down'), begun(e, 'down', 'late'), begun(e, 'down', 'use')]).toEqual([[], 1, 0]);
  }, 90_000);

  it('4d.6 · added and set up in the editor in one step each, saved, and run', async () => {
    const e = makeEnv('form', flow([sh('push', 'true'), sh('use', 'echo "got $WF_DATA_WAIT_1_MS"'), sh('late', 'echo late')], [['start.out', 'push'], ['push.ok', 'use'], ['use.ok', 'done'], ['late.ok', 'done']]));
    const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT! };
    const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [{ window_label: 'desk', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'desk', options: { command: [BIN, 'canvas', '--edit', 'wf'], cwd: e.repo, env, size: { columns: 150, rows: 50 } } } } }] }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    cleanups.push(() => { try { rex(['kill', made.session_id]); } catch { /* gone */ } });
    const block = made.initial_windows[0]!.block_ids[0]!;
    const screen = () => rex(['capture', '-s', block, '-b', block]);
    const key = (k: string) => rex(['send-key', '-s', block, '-b', block, k]);
    const type = (t: string) => rex(['send', '-s', block, '-b', block, t]);
    const onScreen = (err: Error) => { throw new Error(`${err.message}\n${screen()}`); };
    const shows = (what: string | RegExp) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? screen().includes(what) : what.test(screen())), 20_000).catch(onScreen);
    /** Click the middle of `what`, on the line that has `on`. */
    const click = (what: string, on = what) => {
      const lines = screen().split('\n');
      const y = lines.findIndex((l) => l.includes(on) && l.includes(what));
      if (y < 0) throw new Error(`no "${what}" on screen\n${lines.join('\n')}`);
      const at = `${lines[y]!.indexOf(what) + 1 + Math.floor(what.length / 2)};${y + 1}`;
      type(`\x1b[<0;${at}M\x1b[<0;${at}m`);
    };
    const retype = (old: string, text: string) => {
      key('end');
      for (let i = 0; i < old.length; i++) key('backspace');
      type(text);
    };
    const saved = () => JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'workflows', 'wf.json'), 'utf8')) as { nodes: Record<string, unknown>[]; edges: { from: string; to: string }[] };
    const waitNode = () => saved().nodes.find((n) => n.type === 'wait');
    await shows('· editing');
    // Onto the line push → use: with `push` selected, the list offers that line.
    click('push', '>_ push');
    await shows('push · command');
    key('escape');
    await waitFor('the form closed', () => !screen().includes('push · command')).catch(onScreen);
    type('+');
    await shows('[w] ◷  Wait / Signal');
    await shows('● after: into push.ok → use');
    type('w');
    await waitFor('the step saved', () => waitNode()).catch(onScreen);
    expect(waitNode()).toEqual({ id: 'wait_1', type: 'wait', signal: 'wait_1' });
    expect(saved().edges).toEqual(expect.arrayContaining([{ from: 'push.ok', to: 'wait_1' }, { from: 'wait_1.received', to: 'use' }]));
    const before = saved();
    if (!screen().includes('wait_1 · wait for a signal')) key('enter');
    await shows('wait_1 · wait for a signal');
    await shows('Waits for');
    retype('wait_1', 'deploy.finished');
    await shows('deploy.finished');
    key('tab');
    type('45');
    await shows(/Time limit.*45/);
    click('+ Add data field');
    await shows('value_1');
    click('value_1');
    retype('value_1', 'ms');
    await shows(/ms .*● Text/);
    click('Number', '● Text');
    await shows('● Number');
    click('(nothing: it waits for you)', 'If timed out');
    await shows('Where timeout goes');
    type('late');
    await shows(/1 of \d/);
    key('enter');
    await shows(/If timed out.*late/);
    type('\x13');
    await shows('updated wait_1 (u undoes)');
    await waitFor('the edit saved', () => waitNode()?.signal === 'deploy.finished').catch(onScreen);
    const after = saved();
    expect(waitNode()).toEqual({ id: 'wait_1', type: 'wait', signal: 'deploy.finished', timeout_sec: 45, data_schema: { ms: { type: 'number' } } });
    expect(after.edges).toEqual(expect.arrayContaining([{ from: 'wait_1.received', to: 'use' }, { from: 'wait_1.timeout', to: 'late' }]));
    key('u');
    await waitFor('one undo', () => waitNode()?.signal === 'wait_1').catch(onScreen);
    expect(saved()).toEqual(before);
    type('U');
    await waitFor('one redo', () => waitNode()?.signal === 'deploy.finished').catch(onScreen);
    expect(saved()).toEqual(after);
    await start(e, 'form');
    await waitFor('it waits', () => begun(e, 'form', 'wait_1'));
    const r = await cli(e, ['signal', '--run', 'form', '--node', 'wait_1', '--iter', '1', '--signal-id', 's', '--data', 'ms=7.25']);
    expect(r.code, r.stderr).toBe(0);
    await ended(e, 'form');
    expect(read(e, 'form', 'use', 'shell.log')).toBe('got 7.25\n');
  }, 150_000);
});
