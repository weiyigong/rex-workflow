/**
 * Phase 5.1 acceptance on a real Rex: what is landed is what was read, a decision survives the death of the daemon, a
 * control reaches only the run that it is for, `clean` leaves the panes of others, and a run whose plugin is gone gets a
 * canvas in a terminal.
 *   sh test/e2e/run-project-cases.sh test/e2e/phase51.test.ts
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RexClient, TERMINAL, shellBlock } from '../../src/engine/rexClient.ts';
import type { GateAnswer } from '../../src/schema/ipc.ts';
import { blockServer } from './blockServer.ts';
import { BIN, type Env, SERVER, attachedPanes, cli, consentTo, daemonPid, events, git, ipc, isolatedServerOk, makeEnv, status, stopDaemon, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

const runDir = (e: Env, run: string) => path.join(e.repo, '.rex-wf', 'runs', run);
const nodeOf = async (e: Env, run: string, id: string) => (await status(e, run)).nodes.find((n) => n.id === id)!;
const waits = (e: Env, run: string, gate: string) => waitFor(`${gate} of ${run}`, async () => (await nodeOf(e, run, gate)).status === 'waiting on you', 60_000, 300);
const ended = (e: Env, run: string) => waitFor(`${run} to end`, () => events(e, run).find((x) => x.t === 'run_ended'), 60_000);
const decisions = (e: Env, run: string) => events(e, run).filter((x) => x.t === 'gate_decided');
async function start(e: Env, run: string, ...args: string[]): Promise<void> {
  const r = await cli(e, ['run', 'wf', '--input', 'add a greeting', '--run-id', run, ...args]);
  expect(r.code, r.stderr).toBe(0);
  // Once for each id: a second one would start a daemon only to stop it.
  if (!started.has(`${e.dir}:${run}`)) cleanups.push(() => teardown(e, run));
  started.add(`${e.dir}:${run}`);
}
const started = new Set<string>();
/** Ends the session of a run and the canvas in it, which would start the daemon again as soon as it is gone. */
async function closeCanvas({ rex_session, canvas_block }: { rex_session: string | null; canvas_block: string | null }): Promise<void> {
  if (rex_session && canvas_block && (await alive(canvas_block))) execFileSync('rex', ['-S', SERVER, '--autostart=false', 'kill', rex_session], { stdio: 'ignore', timeout: 10_000 });
  await waitFor('the canvas to close', async () => !canvas_block || !(await alive(canvas_block)), 10_000);
}
/** Whether Rex has the pane. A Rex that does not answer is no pane that is gone: that throws. */
const alive = (b: string): Promise<boolean> => new RexClient({ server: SERVER, autostart: false }).blockExists(b);

/** solo, with a second test of the same commit that ends when the file `late` is next to the repository. */
function solo(): object {
  const wf = template('solo') as { nodes: object[]; edges: object[] };
  wf.nodes.push({ id: 'late', type: 'shell', cwd: 'integration', role: 'test', cmd: 'while [ ! -f "$REX_WF_RUN_REPO/../late" ]; do [ -d "$REX_WF_RUN_REPO" ] || exit 9; sleep 0.1; done' });
  wf.nodes.push({ id: 'idle', type: 'wait', signal: 'never' }); // it goes on to nothing
  wf.edges.push({ from: 'integrate.ok', to: 'late' }, { from: 'late.ok', to: 'idle' }, { from: 'idle.received', to: 'done' });
  return wf;
}
const WORKER = { worker: { delay: 0.5, edit: 'greet.txt' } };
const TEST = ['--param', 'test_cmd=while [ ! -f "$REX_WF_RUN_REPO/../go" ]; do [ -d "$REX_WF_RUN_REPO" ] || exit 9; sleep 0.1; done; test -f greet.txt'];
/** The work is committed and integrated. From then on Git makes no diff any more, and the tests go on. */
async function withoutDiff(e: Env, run: string): Promise<void> {
  await waitFor('the tests to run', async () => (await nodeOf(e, run, 'test')).status === 'working', 60_000);
  breakDiff(e.repo);
  fs.writeFileSync(path.join(e.dir, 'go'), '');
  await waits(e, run, 'land_gate');
}
/** Git fails at every diff of a text file, and at nothing else. Returns how to put that right. */
function breakDiff(repo: string): void {
  fs.appendFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.txt diff=broken\n');
  execFileSync('git', ['config', 'diff.broken.textconv', 'false'], { cwd: repo });
}
const mend = (repo: string) => fs.rmSync(path.join(repo, '.git', 'info', 'attributes'));

describe.skipIf(!ok)('Phase 5.1 acceptance (isolated Rex)', { timeout: 150_000 }, () => {
  it('5.1.1 · solo with real tests: no landing without a diff, none on an audit that is stale, and then exactly what was read', async () => {
    const e = makeEnv('p51-solo', solo(), WORKER);
    await start(e, 'solo', ...TEST);
    await withoutDiff(e, 'solo');
    const main = git(e, 'rev-parse', 'main');
    const ask = { run_id: 'solo', node: 'land_gate', iter: 1, choice: 'approved', note: null };
    const decide = (more: object = { confirm_sha: null }) => ipc<GateAnswer>(e, 'gate_decide', { ...ask, ...more });

    expect((await nodeOf(e, 'solo', 'land_gate')).diff_status).toMatchObject({ status: 'failed' });
    expect(() => decide()).toThrow(/integration diff could not be generated/);
    expect(() => decide({ confirm_sha: git(e, 'rev-parse', 'wf/solo/integration') })).toThrow(/could not be generated/);
    expect([decisions(e, 'solo'), git(e, 'rev-parse', 'main')]).toEqual([[], main]);

    mend(e.repo);
    expect(() => decide()).toThrow(/is there now: review it/);
    const page = decide();
    if (page.ok) throw new Error('it did not ask');
    expect(page.needs_confirm).toMatchObject({ branch: 'main', base_sha: main, commit_count: 2, requires_ack: false, diff_status: { status: 'ok', empty: false }, tests: { status: 'passed', outcomes: [{ node: 'test', status: 'passed' }] } });

    fs.writeFileSync(path.join(e.dir, 'late'), '');
    await waitFor('the late test', () => events(e, 'solo').some((x) => x.t === 'node_completed' && x.node === 'late'));
    const stale = decide(consentTo(page.needs_confirm));
    if (stale.ok) throw new Error('it landed on a stale audit');
    expect(stale.stale_audit).toMatchObject({ sent: page.needs_confirm.audit_version, why: expect.stringContaining('changed since') });
    expect(stale.needs_confirm.integration_sha).toBe(page.needs_confirm.integration_sha);
    expect(stale.needs_confirm.tests.outcomes).toHaveLength(2);
    expect([decisions(e, 'solo'), git(e, 'rev-parse', 'main')]).toEqual([[], main]);

    expect(decide(consentTo(stale.needs_confirm))).toEqual({ ok: true });
    expect(await ended(e, 'solo')).toMatchObject({ outcome: 'completed' });
    const sha = stale.needs_confirm.integration_sha;
    expect(decisions(e, 'solo')).toMatchObject([{ approved_sha: sha, audit_version: stale.needs_confirm.audit_version, overrides: [], completion: { verdicts: ['approved'] } }]);
    expect([git(e, 'rev-parse', 'main'), fs.existsSync(path.join(e.repo, 'greet.txt'))]).toEqual([sha, true]);
    const mode = (f: string) => fs.statSync(path.join(runDir(e, 'solo'), f)).mode & 0o777;
    expect([mode('.'), mode('engine/events.jsonl')]).toEqual([0o700, 0o600]);
  });

  it('5.1.2 · without a diff the landing can still be rejected on purpose, and the work goes on', async () => {
    const e = makeEnv('p51-reject', template('solo'), WORKER);
    await start(e, 'reject', ...TEST);
    await withoutDiff(e, 'reject');
    const main = git(e, 'rev-parse', 'main');
    const ask = { run_id: 'reject', node: 'land_gate', iter: 1, choice: 'rejected', note: 'say hello, too', confirm_sha: null };
    expect(ipc(e, 'gate_decide', ask)).toEqual({ ok: true });
    await waitFor('the worker to start again', async () => (await nodeOf(e, 'reject', 'worker')).iter === 2);
    expect(decisions(e, 'reject')).toMatchObject([{ choice: 'rejected', approved_sha: null, feedback: { note: 'say hello, too' } }]);
    expect(git(e, 'rev-parse', 'main')).toBe(main);
  });

  const gated = {
    version: 1, name: 'gated',
    nodes: [
      { id: 'start', type: 'start' }, { id: 'sign', type: 'gate', choices: [{ id: 'yes', label: 'Yes', note: 'optional' }, { id: 'no', label: 'No' }] },
      { id: 'after', type: 'shell', cwd: 'repo', cmd: 'echo ran >> "$REX_WF_RUN_REPO/../ran"' }, { id: 'done', type: 'end', outcome: 'completed' }, { id: 'off', type: 'end', outcome: 'stopped' },
    ],
    edges: [{ from: 'start.out', to: 'sign' }, { from: 'sign.yes', to: 'after' }, { from: 'sign.no', to: 'off' }, { from: 'after.ok', to: 'done' }],
  };

  it('5.1.3 · a control reaches only the run that it names, and not the next one with its id', async () => {
    const e = makeEnv('p51-pin', gated);
    await start(e, 'pin');
    await waits(e, 'pin', 'sign');
    const first = (await status(e, 'pin')).started_at!;
    const pin = (started: string) => ({ run_id: 'pin', expected_repo: e.repo, expected_started_at: started });
    expect(() => ipc(e, 'pause', { run_id: 'pin' })).toThrow(/was not said/);
    const at = ['--started-at', first];
    expect((await cli(e, ['pause', '--run', 'pin', ...at])).code).toBe(0);
    expect((await status(e, 'pin')).detail).toBe('you paused');
    expect((await cli(e, ['resume', '--run', 'pin', ...at])).code).toBe(0);
    expect((await cli(e, ['stop', '--run', 'pin', ...at])).code).toBe(0);

    await closeCanvas(await status(e, 'pin'));
    fs.rmSync(runDir(e, 'pin'), { recursive: true });
    await stopDaemon(e);
    await start(e, 'pin');
    await waits(e, 'pin', 'sign');
    const before = events(e, 'pin');
    for (const args of [['pause'], ['resume'], ['stop'], ['recover', 'after', 'retry']]) {
      const r = await cli(e, [...args, '--run', 'pin', ...at]);
      expect([r.code === 0, r.stderr], args[0]).toEqual([false, expect.stringContaining('a different run now has the id pin')]);
    }
    expect(() => ipc(e, 'stop', pin(first))).toThrow(/a different run/);
    expect(events(e, 'pin')).toEqual(before);
    expect((await cli(e, ['stop', '--run', 'pin'])).code).toBe(0);
    expect(events(e, 'pin').some((x) => x.t === 'run_stopped')).toBe(true);
  });

  it('5.1.4 · a daemon that dies around a decision: a log of an older version is completed, and what follows happens once', async () => {
    const e = makeEnv('p51-cut', gated);
    const ran = () => (fs.existsSync(path.join(e.dir, 'ran')) ? fs.readFileSync(path.join(e.dir, 'ran'), 'utf8').split('\n').length - 1 : 0);
    await start(e, 'cut');
    await waits(e, 'cut', 'sign');
    const seen = await status(e, 'cut');
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGSTOP'); // or it would open the canvas anew
    try {
      await closeCanvas(seen);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
    await waitFor('the daemon to be gone', () => !daemonPid(e));
    // What 5.0 wrote first. It died before the second record.
    fs.appendFileSync(path.join(runDir(e, 'cut'), 'engine', 'events.jsonl'), `${JSON.stringify({ t: 'gate_decided', at: new Date().toISOString(), node: 'sign', iter: 1, choice: 'yes', note: 'go', approved_sha: null, confirmed: false })}\n`);
    expect((await status(e, 'cut')).nodes.find((n) => n.id === 'sign')!.status).not.toBe('waiting on you');
    await ended(e, 'cut');
    const { length } = events(e, 'cut');
    expect([ran(), decisions(e, 'cut').length, events(e, 'cut').filter((x) => x.t === 'node_completed' && x.node === 'sign').length]).toEqual([1, 1, 1]);

    // And one that died right after the end, before the summary and runs.json.
    await closeCanvas(await status(e, 'cut'));
    await stopDaemon(e);
    const [summary, index] = [path.join(runDir(e, 'cut'), 'engine', 'summary.md'), path.join(e.env.REX_WF_STATE_DIR!, 'runs.json')];
    fs.rmSync(summary);
    const entry = () => { const j = JSON.parse(fs.readFileSync(index, 'utf8')); return (j.runs ?? j).cut as { status: string }; };
    expect(entry().status).toBe('ended');
    fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('"status": "ended"', '"status": "active"').replace('"status":"ended"', '"status":"active"'));
    expect(entry().status).toBe('active');
    expect((await status(e, 'cut')).state).toBe('ended');
    await waitFor('the summary', () => fs.existsSync(summary));
    expect([entry().status, events(e, 'cut').length, ran()]).toEqual(['ended', length, 1]);
  });

  it('5.1.8 · what was confirmed is what starts, with the task from a file as that is then; another plan starts nothing', async () => {
    const e = makeEnv('p51-plan', { ...gated, params: { word: 'ran' } });
    const [task, file] = [path.join(e.dir, 'task.md'), path.join(e.repo, '.rex-wf', 'workflows', 'wf.json')];
    fs.writeFileSync(task, 'as it was at the preview');
    const plan = async () => (JSON.parse((await cli(e, ['preview', 'wf', '--param', 'word=x', '--json'])).stdout) as { plan_sha: string }).plan_sha;
    const run = (id: string, sha: string) => cli(e, ['run', 'wf', '--param', 'word=x', '--input-file', task, `--expect-plan=${sha}`, '--run-id', id]);
    const seen = await plan();
    // The plan does not hold the text of the task: PLAN_NOTE says so to whoever confirms.
    const text = 'line one\n\n"quoted" $HOME `x` {{run.id}} é\n';
    fs.writeFileSync(task, text);
    expect(await plan()).toBe(seen);
    const ok = await run('planned', seen);
    expect(ok.code, ok.stderr).toBe(0);
    cleanups.push(() => teardown(e, 'planned'));
    await waits(e, 'planned', 'sign');
    expect(events(e, 'planned')[0]).toMatchObject({ t: 'run_started', input: text });

    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('echo ran', 'echo other'));
    const no = await run('drifted', seen);
    expect([no.code, no.stderr]).toEqual([3, expect.stringMatching(/the launch plan changed since it was confirmed; nothing was started[\s\S]*echo other/)]);
    expect(fs.existsSync(runDir(e, 'drifted'))).toBe(false);
  });

  it('5.1.5 · clean --yes leaves the pane that another active run has borrowed, and closes it once that is over', async () => {
    const one = (over: object) => ({
      version: 1, name: 'one', agents: { worker: { provider: 'claude', mode: 'auto' } },
      nodes: [{ id: 'start', type: 'start' }, { id: 'ask', type: 'agent', agent: 'worker', prompt: 'x', ...over }, { id: 'sign', type: 'gate' }, { id: 'done', type: 'end' }],
      edges: [{ from: 'start.out', to: 'ask' }, { from: 'ask.done', to: 'sign' }, { from: 'sign.approved', to: 'done' }, { from: 'sign.rejected', to: 'done' }],
    });
    const e = makeEnv('p51-clean', one({ workspace: 'scratch' }), {}, {}, (repo) =>
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'borrow.json'), JSON.stringify(one({ target: 'attach', slot: 'me' }))));
    await start(e, 'owner');
    await waits(e, 'owner', 'sign');
    const pane = (await nodeOf(e, 'owner', 'ask')).block_id!;
    expect(ipc(e, 'gate_decide', { run_id: 'owner', node: 'sign', iter: 1, choice: 'approved', note: null, confirm_sha: null })).toEqual({ ok: true });
    await ended(e, 'owner');
    const borrowed = await cli(e, ['run', 'borrow', '--input', 'x', '--run-id', 'guest', '--bind', `me=${pane}`]);
    expect(borrowed.code, borrowed.stderr).toBe(0);
    cleanups.push(() => teardown(e, 'guest'));
    await waits(e, 'guest', 'sign');

    const clean = (...args: string[]) => cli(e, ['clean', '--run', 'owner', ...args]);
    const dry = await clean();
    expect([dry.code, dry.stdout.includes('guest'), await alive(pane)]).toEqual([0, true, true]);
    const kept = await clean('--yes');
    expect([kept.code, await alive(pane)]).toEqual([0, true]);
    expect(kept.stdout).toMatch(/closed 0 pane\(s\), 0 gone, 1 protected, 0 failed[\s\S]*protected \S+: run guest uses it: it is bound to its slot me/);
    expect((await nodeOf(e, 'guest', 'sign')).status).toBe('waiting on you');

    expect(ipc(e, 'gate_decide', { run_id: 'guest', node: 'sign', iter: 1, choice: 'approved', note: null, confirm_sha: null })).toEqual({ ok: true });
    await ended(e, 'guest');
    expect((await clean('--yes')).stdout).toContain('closed 1 pane(s), 0 gone, 0 protected, 0 failed');
    await waitFor('the pane to close', async () => !(await alive(pane)));
    expect((await clean('--yes')).stdout).toContain('closed 0 pane(s), 1 gone, 0 protected, 0 failed');
  });
});

const r = blockServer('p51', ok, 40);
describe.skipIf(!ok)('Phase 5.1, when the plugin goes away (isolated Rex 1.1)', { timeout: 150_000 }, () => {
  let e: Env;
  const CANVAS = 'com.rexwf.canvas';
  const flow = (cmd: string) => ({
    version: 1, name: 'long',
    nodes: [{ id: 'start', type: 'start' }, { id: 'step', type: 'shell', cwd: 'repo', cmd }, { id: 'done', type: 'end', outcome: 'completed' }],
    edges: [{ from: 'start.out', to: 'step' }, { from: 'step.ok', to: 'done' }],
  });
  const until = (file: string) => `while [ ! -f ${r.at(file)} ]; do [ -d ${r.base} ] || exit 9; sleep 0.1; done`;
  const asks = {
    version: 1, name: 'asks', nodes: [{ id: 'start', type: 'start' }, { id: 'step', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'step' }, { from: 'step.yes', to: 'done' }],
  };
  /** Its report comes while the plugin is gone, and then it goes on. */
  const reports = {
    version: 1, name: 'reports',
    nodes: [{ id: 'start', type: 'start' }, { id: 'step', type: 'shell', cwd: 'repo', cmd: until('report') }, { id: 'told', type: 'report', template: 'half of it' }, { id: 'rest', type: 'shell', cwd: 'repo', cmd: until('go') }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'step' }, { from: 'step.ok', to: 'told' }, { from: 'told.out', to: 'rest' }, { from: 'rest.ok', to: 'done' }],
  };
  beforeAll(async () => {
    // The plugin of `init-lua --plugin`, by a script that does not start it while there is a file `down`.
    fs.mkdirSync(r.at('home'));
    const lua = execFileSync(BIN, ['init-lua', '--print', '--plugin', '--server', r.address, '--state-dir', r.at('wf')], { env: r.serverEnv, encoding: 'utf8' });
    const wrapped = lua.replace('command = { ', `command = { "/bin/sh", ${JSON.stringify(r.at('plugin.sh'))}, `);
    expect(wrapped).not.toBe(lua);
    fs.writeFileSync(r.at('plugin.sh'), `[ ! -e ${r.at('down')} ] || exit 1\nexec "$@"\n`);
    fs.writeFileSync(r.at('init.lua'), wrapped);
    await r.start();
    e = makeEnv('p51-dead', flow(until('go')), {}, r.runEnv, (repo) =>
      Object.entries({ fails: flow('exit 3'), asks, reports }).forEach(([name, wf]) => fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', `${name}.json`), JSON.stringify(wf))));
  }, 60_000);
  afterAll(async () => {
    try {
      await r.stop();
    } finally {
      if (e) await stopDaemon(e);
    }
  }, 40_000);

  const check = async () => {
    const { stdout } = await cli(e, ['doctor', '--json']);
    return (JSON.parse(stdout) as { checks: { name: string; status: string; hint?: string }[] }).checks.find((c) => c.name === 'notifications')!;
  };
  it('5.1.6 · doctor says that nothing alerts from a native canvas, and where to look', async () => {
    expect(await check()).toMatchObject({ status: 'warn', hint: expect.stringContaining('Needs You'), details: { canvas: 'native', silent: ['gate', 'hold', 'finish'], off: [] } });
  });

  it('5.1.6 · with the alerts of macOS turned on, something does', async ({ task }) => {
    if (process.platform !== 'darwin') {
      task.meta.unexercised = 'the alerts of macOS: this is another system';
      return;
    }
    expect((await cli(e, ['notify', '--gate', 'rex,macos', '--hold', 'rex,macos', '--finish', 'rex,macos'])).code).toBe(0);
    expect(await check()).toMatchObject({ status: 'pass' });
    expect((await cli(e, ['notify', '--gate', 'rex', '--hold', 'rex', '--finish', 'rex'])).code).toBe(0); // no test alerts anybody
  });

  it('5.1.7 · a run that works, one that is held, one that asks and one that reports meanwhile each get one terminal canvas, and the empty block stays; one that is open in another canvas gets none', async () => {
    const begin = async (run: string, wf: string) => {
      const done = await cli(e, ['run', wf, '--input', 'x', '--run-id', run]);
      expect(done.code, done.stderr).toBe(0);
      const v = await waitFor('the canvas', async () => { const x = await status(e, run); return x.canvas_block ? x : null; });
      expect((await r.blocksOf(v.rex_session!)).map((x) => x.flavor)).toEqual([CANVAS]);
      expect(done.stdout).toContain(`nothing alerts you of: ${wf === 'asks' ? 'gate, ' : ''}hold, finish (it opened as a Canvas block). What waits is in Needs You: rex -S ${r.address} --autostart=false block new com.rexwf.needs_you\n`);
      return { run, s: v.rex_session!, b: v.canvas_block! };
    };
    const runs = [await begin('works', 'wf'), await begin('held', 'fails'), await begin('asks', 'asks'), await begin('reports', 'reports')];
    const mine = await begin('mine', 'wf');
    // Somebody has this one open in a terminal of their own, all along.
    const own = (await new RexClient({ server: r.address, autostart: false }).newWindow(mine.s, { label: 'mine', focus: false, layout: shellBlock({ label: 'mine', argv: [BIN, 'canvas', '--run', 'mine'], cwd: e.repo, env: e.env as Record<string, string> }) })).block_ids[0]!;
    await waitFor('the canvas of the user', async () => (await r.text(own)).includes('mine'), 20_000);
    await waitFor('the hold', async () => (await status(e, 'held')).holds.length === 1);
    expect((await nodeOf(e, 'works', 'step')).status).toBe('working');

    fs.writeFileSync(r.at('down'), '');
    process.kill((await r.plugin()).pid, 'SIGKILL');
    fs.writeFileSync(r.at('report'), '');
    await waitFor('the report', async () => (await nodeOf(e, 'reports', 'rest')).status === 'working');
    for (const { run, s, b } of runs) {
      const other = await waitFor(`a terminal canvas of ${run}`, async () => (await r.blocksOf(s)).find((x) => x.block_id !== b), 60_000);
      expect(other.flavor).toBe(TERMINAL);
      await waitFor('the canvas in it', async () => (await r.text(other.block_id)).includes(run), 20_000).catch(async (err: Error) => { throw new Error(`${err.message}\n${await r.text(other.block_id)}`); });
      expect((await status(e, run)).canvas_block).toBe(other.block_id);
    }
    await new Promise((done) => setTimeout(done, 7000)); // twice as long as between two looks
    for (const { s, b } of runs) expect([(await r.blocksOf(s)).length, (await r.blocksOf(s)).some((x) => x.block_id === b)]).toEqual([2, true]);
    expect((await r.blocksOf(mine.s)).map((x) => x.block_id).sort()).toEqual([mine.b, own].sort());
    expect((await status(e, 'mine')).canvas_block).toBe(mine.b);
    // Nothing of it changed a run. By hand it opens anywhere, too.
    expect((await nodeOf(e, 'works', 'step')).status).toBe('working');
    expect((await cli(e, ['canvas', '--run', 'works', '--once'])).stdout).toContain('works');
    // One that starts now opens in a terminal, and says why.
    const late = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', 'late']);
    expect(late.code, late.stderr).toBe(0);
    expect(late.stdout).toMatch(/\n {2}opened in a terminal, not as a Canvas block: [^\n]+\. Once that is repaired, start the plugin again: /);
    expect(late.stdout).toContain(`: rex -S ${r.address} --autostart=false api call server.plugin_restart '{"name":"rex-wf"}'\n`);
    expect(late.stdout).not.toContain('nothing alerts you');
    fs.writeFileSync(r.at('go'), '');
    await ended(e, 'works');
    await ended(e, 'late');
  });
});
