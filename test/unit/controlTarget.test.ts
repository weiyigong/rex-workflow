/** pause, resume, stop and recover are for the very run and iteration that somebody saw, from the canvas, a block of the plugin and the CLI alike. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Term } from '../../src/canvas/term.ts';
import { runControl as cliControl, runRecover } from '../../src/cli/controls.ts';
import { abandonRun } from '../../src/cli/runStart.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { readEvents, startedAtOf } from '../../src/engine/eventLog.ts';
import { type RunHost, createRun } from '../../src/engine/reconciler.ts';
import { readRunsIndex, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import { groupGone } from '../../src/engine/shellRunner.ts';
import { runControl as blockControl } from '../../src/plugin/control.ts';
import { type RunSnapshot, seenHolds, targetOf } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { FakePanes, agentRun, finish, heldBack } from './helpers/agents.ts';
import { asked, events, fakeRex, git, newRepo, newRun, pending, recover, until, yes } from './helpers/engine.ts';

let tmp = '';
let repo = '';
let d: any;
/** Every host of a test, also one that something else has replaced. */
const hosts = new Set<any>();
const flow = () => WorkflowSchema.parse({
  version: 1, name: 'ctl',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'work', type: 'shell', cwd: 'repo', cmd: 'exit 3' },
    { id: 'slow', type: 'shell', cwd: 'repo', role: 'test', cmd: `while [ -d ${tmp} ] && [ ! -f ${tmp}/over ]; do sleep 0.1; done` },
    { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] },
    { id: 'done', type: 'end' },
  ],
  edges: [{ from: 'start.out', to: 'work' }, { from: 'start.out', to: 'gate' }, { from: 'start.out', to: 'slow' }, { from: 'slow.ok', to: 'done' }, { from: 'work.ok', to: 'done' }, { from: 'gate.yes', to: 'done' }],
});
const snap = (): RunSnapshot => d.hosts.get('r1').snapshot();
const paused = (): boolean => d.hosts.get('r1').core.state.paused;
const log = (at = repo) => readEvents(path.join(at, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'));
/** Done right before a recovery arrives: what somebody saw is a moment old by then. */
let meanwhile: (() => void) | null = null;
const send = async (m: string, p: unknown) => {
  if (m === 'recover') meanwhile?.();
  return d.handle(m, p, null);
};
const connect = async () => ({ call: send as never, close: () => {} });
const raise = (id: string, detail = 'something else') => d.hosts.get('r1').emit({ t: 'hold', id, node: 'work', iter: 1, reason: 'error', detail });

async function start(at = repo): Promise<void> {
  await createRun({ repo: at, runId: 'r1', workflow: flow(), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
  await d.handle('start_run', { repo: at, run_id: 'r1' }, null);
  hosts.add(d.hosts.get('r1'));
  await vi.waitFor(() => expect(snap().nodes.find((n) => n.id === 'work')!.holds?.length).toBe(1), { timeout: 10_000 });
}
/** Another run takes the id, in the same repository or in another one. */
async function replaced(at = repo): Promise<void> {
  d.hosts.get('r1').dispose();
  d.hosts.delete('r1');
  fs.rmSync(path.join(repo, '.rex-wf', 'runs', 'r1'), { recursive: true });
  updateRunsIndex((all) => void delete all.r1);
  await new Promise((r) => setTimeout(r, 5));
  await start(at);
}

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-target-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
  vi.stubEnv('REX_WF_REX_BIN', '/nonexistent/rex');
  vi.stubEnv('REX_BLOCK', '');
  repo = newRepo(path.join(tmp, 'repo'));
  d = new Daemon({ idleExitMs: 0 });
  d.rex = fakeRex;
  meanwhile = null;
  await start();
});
/** A command outlives its run (SPEC §3), and writes its exit code in the run's folder: it is over before that is removed. */
async function commandsOver(): Promise<void> {
  fs.writeFileSync(path.join(tmp, 'over'), '');
  await vi.waitFor(() => expect([...hosts].filter((h) => h.running)).toEqual([]), { timeout: 10_000 });
  const pids: number[] = [...hosts].flatMap((h) => [...h.shells.values()]);
  expect(await Promise.all(pids.map((pid) => groupGone(pid, 10_000)))).toEqual(pids.map(() => true));
}
afterEach(async () => {
  for (const w of d.watchers.values()) w.close();
  for (const h of [...hosts, ...d.hosts.values()]) h.dispose();
  await commandsOver();
  hosts.clear();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The three ways in, each with what it saw when this was called. */
function clients() {
  const seen = snap();
  const work = seen.nodes.find((n) => n.id === 'work')!;
  const app = new CanvasApp('r1') as any;
  app.term = new Term({ isTTY: false, off() {}, pause() {} } as never, { write() {}, off() {} } as never);
  app.ipc = { call: send, close() {} };
  app.scr.resize(100, 30);
  app.update(seen);
  const of = app.subject(work);
  const recovery = { node: 'work', action: 'retry', expected_iter: 1, expected_holds: of.holds };
  const block = blockControl({ live: () => true, connect });
  const cli = { pickRun: async () => ({ runId: 'r1', repo }), connect, out: () => {} };
  const args = ['--started-at', seen.started_at!];
  return {
    canvas: { control: (m: string) => app.control(m, {}, of), recover: () => app.control('recover', recovery, of) },
    plugin: { control: (m: any) => block(m, targetOf(seen) as never, () => {}), recover: () => block('recover', { ...targetOf(seen), ...recovery } as never, () => {}) },
    cli: { control: (m: any) => cliControl(m, args, cli), recover: () => runRecover(['work', 'retry', '--iter', '1', ...args], cli) },
  };
}
const NAMES = ['canvas', 'plugin', 'cli'] as const;

describe('a control for the run that is there', () => {
  it.each(NAMES)('works from the %s', async (name) => {
    const c = clients()[name];
    await c.control('pause');
    expect(paused()).toBe(true);
    await c.control('resume');
    expect(paused()).toBe(false);
    await c.recover();
    expect(log().filter((e) => e.t === 'node_reactivate')).toHaveLength(1);
    await vi.waitFor(() => expect(d.hosts.get('r1').running).toBe(false), { timeout: 5000 });
    await c.control('stop');
    expect(log().filter((e) => e.t === 'run_stopped')).toHaveLength(1);
  });

  it('is told by when the run began, not by when its id was taken', async () => {
    const began = startedAtOf(path.join(repo, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'))!;
    expect(snap().started_at).toBe(began);
    updateRunsIndex((all) => void (all.r1!.started_at = '2026-01-01T00:00:00.000Z'));
    await cliControl('pause', [], { pickRun: async () => ({ runId: 'r1', repo }), connect, out: () => {} });
    expect(paused()).toBe(true);
    await expect(d.handle('resume', { run_id: 'r1', expected_repo: repo, expected_started_at: readRunsIndex().r1!.started_at }, null)).rejects.toThrow('a different run');
  });
});

describe('when another run has the id', () => {
  describe.each(['the same repository', 'another repository'])('in %s', (where) => {
    it.each(NAMES)('nothing that the %s sends for the old one reaches it', async (name) => {
      const c = clients()[name];
      const at = where === 'another repository' ? newRepo(path.join(tmp, 'repo2')) : repo;
      await replaced(at);
      const before = log(at);
      for (const m of ['pause', 'resume', 'stop']) await expect(c.control(m), m).rejects.toThrow('a different run now has the id');
      await expect(c.recover()).rejects.toThrow('a different run now has the id');
      expect(log(at)).toEqual(before);
    });
  });

  it('while a control waits for something: that is looked at once more', async () => {
    const asked = d.handle('recover', { ...targetOf(snap()), node: 'slow', action: 'complete', port: 'ok', expected_iter: 1, expected_holds: [] }, null);
    const said = expect(asked).rejects.toThrow('nothing was done');
    const file = path.join(repo, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'); // of another run now, while Git is still being asked
    fs.renameSync(file, `${file}.old`);
    fs.copyFileSync(`${file}.old`, file);
    await said;
    expect(log().some((e) => e.t === 'node_completed' && e.node === 'slow')).toBe(false);
  });
});

describe('a launch that is given up, when another run has its id by now', () => {
  /** The run that `rex-wf run` made, and then another one in its place. */
  const other = async () => {
    const first = snap().started_at!;
    await replaced();
    expect(snap().started_at).not.toBe(first);
    return { first, before: JSON.stringify(log()) };
  };
  const untouched = (before: string) => {
    expect(JSON.stringify(log())).toBe(before);
    expect(readRunsIndex().r1).toMatchObject({ repo, status: 'active' });
  };

  it('is not started in its place', async () => {
    const { first, before } = await other();
    await expect(d.handle('start_run', { repo, run_id: 'r1', expected_started_at: first }, null)).rejects.toThrow(/different run|began at|another run/);
    untouched(before);
    expect(d.hosts.get('r1').ended).toBe(false);
  });

  it('is not stopped in its place, through the daemon', async () => {
    const { first, before } = await other();
    expect(await abandonRun(repo, 'r1', first, connect as never)).toMatch(/^run r1 could not be stopped \(.*different run/);
    untouched(before);
  });

  it('nor on disk, where there is no daemon', async () => {
    const { first, before } = await other();
    d.hosts.get('r1').dispose();
    d.hosts.delete('r1');
    const none = async () => { throw new Error('no daemon'); };
    expect(await abandonRun(repo, 'r1', first, none)).toMatch(/could not be stopped \(.*different run.*left alone/);
    untouched(before);
    // The one that is meant is stopped.
    expect(await abandonRun(repo, 'r1', startedAtOf(path.join(repo, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'))!, none)).toMatch(/^run r1 was stopped/);
    expect(log().at(-1)?.t).toBe('run_stopped');
  });
});

describe('a control that does not say enough, or is for something that is over', () => {
  it('names no run: refused, and nothing is done', async () => {
    for (const p of [{ run_id: 'r1' }, { run_id: 'r1', expected_repo: repo }, { run_id: 'r1', expected_started_at: snap().started_at }, targetOf({ run_id: 'r1', repo, started_at: null })]) {
      for (const m of ['pause', 'resume', 'stop', 'recover']) await expect(d.handle(m, { ...p, node: 'work', action: 'retry' }, null)).rejects.toThrow('which run "r1" is meant was not said');
    }
    expect(paused()).toBe(false);
  });

  it.each(['rebind', 'retry', 'restart', 'resume', 'clear', 'complete', 'reintegrate'])('%s of an earlier iteration, or without saying which, or which holds were seen', async (action) => {
    const before = log();
    const holds = seenHolds(snap());
    const p = { ...targetOf(snap()), node: 'work', action, block_id: 'b9', expected_holds: holds };
    await expect(d.handle('recover', { ...p, expected_iter: 2 }, null)).rejects.toThrow('work is in iteration 1 now, not 2: nothing was done');
    for (const expected_iter of [undefined, null, -1, 1.5, '1', Number.NaN]) await expect(d.handle('recover', { ...p, expected_iter }, null)).rejects.toThrow('which iteration of work is meant was not said');
    for (const expected_holds of [undefined, null, 'x', [holds[0]!.id], [{ id: holds[0]!.id }]]) await expect(d.handle('recover', { ...p, expected_iter: 1, expected_holds }, null)).rejects.toThrow('which holds were seen was not said');
    expect(log()).toEqual(before);
  });

  it.each(['retry', 'clear', 'complete'])('%s, when it is not held any more by what was seen', async (action) => {
    const [hold] = seenHolds(snap());
    const p = { ...targetOf(snap()), node: 'work', action, port: 'ok', expected_iter: 1, expected_holds: [hold] };
    d.hosts.get('r1').emit({ t: 'hold_cleared', id: hold!.id, action: 'clear' });
    const before = log();
    await expect(d.handle('recover', p, null)).rejects.toThrow(`work is not held by ${hold!.id} any more: nothing was done`);
    expect(log()).toEqual(before);
  });

  it('--started-at and --iter have to make sense', async () => {
    const cli = { pickRun: async () => ({ runId: 'r1', repo }), connect, out: () => {} };
    await expect(cliControl('stop', ['--started-at', 'yesterday'], cli)).rejects.toThrow('--started-at must be');
    await expect(runRecover(['work', 'retry', '--iter', '0'], cli)).rejects.toThrow('--iter must be');
    await expect(runRecover(['nobody', 'retry'], cli)).rejects.toThrow('unknown node');
    await expect(cliControl('stop', ['--started-at', '2020-01-01T00:00:00.000Z'], cli)).rejects.toThrow('a different run');
  });
});

describe('a hold that nobody saw', () => {
  it.each(NAMES)('came while somebody at the %s decided: nothing is done, and both are there', async (name) => {
    const c = clients()[name];
    const old = snap().holds[0]!.id;
    meanwhile = () => raise('work:1:new');
    await expect(c.recover()).rejects.toThrow('is held by something that was not there when this was chosen (work:1:new: something else): nothing was done');
    expect(snap().holds.map((h) => h.id)).toEqual([old, 'work:1:new']);
    expect(log().some((e) => e.t === 'node_reactivate')).toBe(false);
  });

  it.each(NAMES)('has the name of the one that somebody at the %s saw', async (name) => {
    const c = clients()[name];
    const old = snap().holds[0]!;
    meanwhile = () => {
      d.hosts.get('r1').emit({ t: 'hold_cleared', id: old.id, action: 'clear' });
      raise(old.id);
    };
    await expect(c.recover()).rejects.toThrow('was not there when this was chosen');
    expect(snap().holds).toMatchObject([{ id: old.id, detail: 'something else' }]);
  });

  it('is no matter where one is named that was seen: only that one is cleared', async () => {
    raise('work:1:a');
    const p = { ...targetOf(snap()), node: 'work', action: 'clear', expected_iter: 1, expected_holds: seenHolds(snap()) };
    raise('work:1:b');
    await expect(d.handle('recover', p, null)).rejects.toThrow('was not there when this was chosen');
    await expect(d.handle('recover', { ...p, hold: 'work:1:b' }, null)).rejects.toThrow('was not there when this was chosen');
    await d.handle('recover', { ...p, hold: 'work:1:a' }, null);
    expect(snap().holds.map((h) => h.id)).toEqual([p.expected_holds[0]!.id, 'work:1:b']);
  });
});

/** `work` once more for each `again`. */
const AGENT = (over: object = {}) => ({
  version: 1, name: 'agents',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'first', type: 'gate', choices: [{ id: 'go', label: 'Go' }] },
    { id: 'work', type: 'agent', agent: 'claude', pack: false, prompt: 'Do {{run.input}}', ...over },
    { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }, { id: 'again', label: 'Again' }] },
    { id: 'done', type: 'end' }, { id: 'dropped', type: 'end', outcome: 'stopped' },
  ],
  edges: [{ from: 'start.out', to: 'first' }, { from: 'first.go', to: 'work' }, { from: 'work.done', to: 'gate' }, { from: 'gate.yes', to: 'done' }, { from: 'gate.again', to: 'work', loop: true, max_traversals: 3, on_exhausted: 'dropped' }],
});

describe('what goes on while a recovery waits', () => {
  let host: RunHost;
  let rex: FakePanes;
  let at = '';
  afterEach(() => {
    host?.dispose();
    if (host) hosts.add(host);
  });
  const work = () => host.core.node('work');
  const begin = async (over: object = {}, bindings: Record<string, string> = {}) => {
    ({ repo: at, host } = await agentRun(path.join(tmp, 'agents'), 'r-ctl', AGENT(over), rex, bindings));
    await until(host, 'the first gate', () => pending(host, 'first'));
  };
  const working = async (over: object = {}, bindings: Record<string, string> = {}) => {
    await begin(over, bindings);
    await host.gateDecide('first', 1, 'go', null);
    await until(host, 'the agent', () => (work().spawn === 'done' || work().send === 'done') && !!work().blockId);
  };
  /** The step ends by itself, and is in its second iteration, in a pane of its own. */
  const goOn = async () => {
    finish(host, 'work', 1);
    await until(host, 'the gate', () => pending(host, 'gate'));
    await host.gateDecide('gate', 1, 'again', null);
    await until(host, 'the next iteration', () => work().iter === 2 && (work().spawn === 'done' || work().send === 'done'));
  };
  /** All that a recovery could have done. */
  const state = () => ({ closed: [...rex.closed], panes: [...rex.panes.keys()], sent: rex.sent.length, refs: git(at, 'for-each-ref'), log: events(host).length, trees: fs.existsSync(host.paths.checkoutDir('work')) ? git(host.paths.checkoutDir('work'), 'status', '--porcelain', '--branch') : null });
  beforeEach(() => void (rex = new FakePanes()));

  /** `begun` is a recovery that is held back; then `then` happens. Nothing of the recovery may come of it. */
  async function overtaken(asked: Promise<string>, held: { asked: Promise<void>; go: () => void }, then: 'the next iteration' | 'a stop') {
    const outcome = asked.then(() => 'done', (e: Error) => e.message);
    await held.asked;
    let stopping: Promise<void> | null = null;
    if (then === 'a stop') {
      stopping = host.stop();
      await vi.waitFor(() => expect(host.core.state.ended).toBeTruthy());
    } else await goOn();
    const before = state();
    held.go();
    expect(await outcome).toMatch(then === 'a stop' ? /the run has ended \(.+\): nothing was done/ : /went on by itself meanwhile: iteration 1 is no longer/);
    await stopping;
    expect(state()).toEqual(before);
  }
  const THEN = ['the next iteration', 'a stop'] as const;

  it.each(THEN)('restart, and then %s: the pane that is there now stays', async (then) => {
    await working();
    const held = rex.hold('process', work().blockId!);
    await overtaken(recover(host, 'work', 'restart'), held, then);
  });

  it('restart, and then its pane is gone: that is no reason not to do it', async () => {
    await working();
    const old = work().blockId!;
    const held = rex.hold('process', old);
    const asked = recover(host, 'work', 'restart');
    await held.asked;
    rex.panes.delete(old);
    held.go();
    expect(await asked).toBe('restart work');
    await until(host, 'another pane', () => work().iter === 2 && work().spawn === 'done');
    expect(rex.closed).toEqual([]);
    expect(work().blockId).not.toBe(old);
  });

  it('two restarts: the second does not close the pane that the first one made', async () => {
    await working();
    const old = work().blockId!;
    const [a, b] = await Promise.allSettled([recover(host, 'work', 'restart'), recover(host, 'work', 'restart')]);
    expect([a.status, b.status]).toEqual(['fulfilled', 'rejected']);
    await until(host, 'another pane', () => work().iter === 2 && work().spawn === 'done');
    expect(rex.closed).toEqual([old]);
    expect(events(host).filter((e) => e.t === 'node_reactivate')).toHaveLength(1);
  });

  it.each(THEN)('resume, and then %s: no other agent is started', async (then) => {
    await working();
    const held = rex.hold('process', work().blockId!);
    await overtaken(recover(host, 'work', 'resume'), held, then);
  });

  it.each(THEN)('complete, and then %s: no commit of it is made, and no branch moves', async (then) => {
    await working({ workspace: 'worktree' });
    fs.writeFileSync(path.join(host.paths.checkoutDir('work'), 'made.txt'), 'x');
    const held = heldBack();
    const h = host as unknown as { snapshotNode(...a: unknown[]): Promise<unknown> };
    const real = h.snapshotNode.bind(h);
    h.snapshotNode = async (...a) => {
      h.snapshotNode = real;
      await held.wait();
      return real(...a);
    };
    await overtaken(recover(host, 'work', 'complete', { port: 'done' }), held, then);
  });

  it.each<[string, boolean]>([['the hold is cleared', true], ['the hold is cleared', false], ['a stop', true], ['a stop', false]])('reintegrate, and then %s (with something to merge: %s): nothing is merged', async (then, merges) => {
    const commit = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
    ({ repo: at, host } = await newRun(path.join(tmp, 'moved'), 'r-moved', {
      version: 1, name: 'moved',
      nodes: [
        { id: 'start', type: 'start' }, { id: 'integrate', type: 'shell', cwd: 'integration', cmd: commit },
        { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] }, { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: 'true' }, { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'integrate' }, { from: 'integrate.ok', to: 'gate' }, { from: 'gate.yes', to: 'land' }, { from: 'land.ok', to: 'done' }],
    }));
    await until(host, 'the gate', () => pending(host, 'gate'));
    const page = asked(await host.gateDecide('gate', 1, 'yes', null));
    git(at, 'commit', '-q', '--allow-empty', '-m', 'moved');
    await host.gateDecide('gate', 1, 'yes', null, yes(page));
    await until(host, 'the hold', () => [...host.core.state.holds.values()].some((x) => x.reason === 'base_moved'));
    if (!merges) git(host.paths.integrationDir, 'merge', '-q', '--no-edit', 'main');
    const h = host as unknown as { mergeBaseIntoIntegration(...a: unknown[]): Promise<void>; emit(e: object): void };
    const real = h.mergeBaseIntoIntegration.bind(h);
    const held = heldBack();
    h.mergeBaseIntoIntegration = async (...a) => (await held.wait(), real(...a));
    const outcome = recover(host, 'land', 'reintegrate').then(() => 'done', (e: Error) => e.message);
    await held.asked;
    let stopping: Promise<void> | null = null;
    if (then === 'a stop') {
      stopping = host.stop();
      await vi.waitFor(() => expect(host.core.state.ended).toBeTruthy());
    } else h.emit({ t: 'hold_cleared', id: [...host.core.state.holds.keys()][0]!, action: 'clear' });
    const before = state();
    held.go();
    expect(await outcome).toContain('nothing was done');
    await stopping;
    expect(state()).toEqual(before);
    expect(events(host).some((e) => e.t === 'base_rebased')).toBe(false);
  });

  describe('rebind of an attached pane', () => {
    const bound = () => events(host).filter((e) => e.t === 'slot_bound').length;
    const attached = async (start = working) => {
      const [mine, other, third] = [rex.add(), rex.add(), rex.add()];
      await start({ target: 'attach' }, { work: mine });
      return { mine, other, third };
    };

    it('while its agent is looked at, the step goes on: the slot stays with its pane', async () => {
      const { mine, other } = await attached();
      const held = rex.hold('process', other);
      await overtaken(recover(host, 'work', 'rebind', { block_id: other }), held, 'the next iteration');
      expect([host.core.state.bindings.get('work'), rex.sent.some((s) => s.block === other)]).toEqual([mine, false]);
    });

    it('while its agent is looked at, the run is stopped', async () => {
      const { mine, other } = await attached();
      const held = rex.hold('process', other);
      await overtaken(recover(host, 'work', 'rebind', { block_id: other }), held, 'a stop');
      expect(host.core.state.bindings.get('work')).toBe(mine);
    });

    it('while its agent is looked at, something else holds the step', async () => {
      const { mine, other } = await attached();
      const held = rex.hold('process', other);
      const asked = expect(recover(host, 'work', 'rebind', { block_id: other })).rejects.toThrow('was not there when this was chosen');
      await held.asked;
      (host as unknown as { emit(e: object): void }).emit({ t: 'hold', id: 'work:1:new', node: 'work', iter: 1, reason: 'agent_dead', detail: 'x' });
      const before = bound();
      held.go();
      await asked;
      expect([host.core.state.bindings.get('work'), bound(), host.core.state.holds.has('work:1:new')]).toEqual([mine, before, true]);
    });

    it('by two at once: the first one counts, and the second is told', async () => {
      const { other, third } = await attached();
      const before = bound();
      const [a, b] = await Promise.allSettled([recover(host, 'work', 'rebind', { block_id: other }), recover(host, 'work', 'rebind', { block_id: third })]);
      expect(a.status).toBe('fulfilled');
      expect(b).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/went on by itself meanwhile|was bound to pane/) } });
      expect([host.core.state.bindings.get('work'), bound() - before]).toEqual([other, 1]);
      await until(host, 'the task in the new pane', () => rex.sent.some((s) => s.block === other));
      expect(rex.sent.some((s) => s.block === third)).toBe(false);
    });

    it('before the step has begun is iteration 0, and nothing else can be done with that', async () => {
      const { other } = await attached(begin);
      for (const action of ['retry', 'restart', 'complete', 'resume', 'clear'] as const) await expect(recover(host, 'work', action, { expected_iter: 0, port: 'done' })).rejects.toThrow(/never run|not running|no hold|does not apply/);
      await expect(recover(host, 'work', 'rebind', { block_id: other, expected_iter: 1 })).rejects.toThrow('is in iteration 0 now, not 1');
      expect(await recover(host, 'work', 'rebind', { block_id: other, expected_iter: 0 })).toBe('rebind work');
      expect(host.core.state.bindings.get('work')).toBe(other);
    });
  });
});
