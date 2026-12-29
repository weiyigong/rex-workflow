/** pause, resume, stop and recover are for the very run and iteration that somebody saw, from the canvas, a block of the plugin and the CLI alike. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Term } from '../../src/canvas/term.ts';
import { runControl as cliControl, runRecover } from '../../src/cli/controls.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { readEvents, startedAtOf } from '../../src/engine/eventLog.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { readRunsIndex, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import { runControl as blockControl } from '../../src/plugin/control.ts';
import { type RunSnapshot, targetOf } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { fakeRex, newRepo } from './helpers/engine.ts';

let tmp = '';
let repo = '';
let d: any;
const flow = () => WorkflowSchema.parse({
  version: 1, name: 'ctl',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'work', type: 'shell', cwd: 'repo', cmd: 'exit 3' },
    { id: 'slow', type: 'shell', cwd: 'repo', role: 'test', cmd: `while [ -d ${tmp} ]; do sleep 0.1; done` },
    { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] },
    { id: 'done', type: 'end' },
  ],
  edges: [{ from: 'start.out', to: 'work' }, { from: 'start.out', to: 'gate' }, { from: 'start.out', to: 'slow' }, { from: 'slow.ok', to: 'done' }, { from: 'work.ok', to: 'done' }, { from: 'gate.yes', to: 'done' }],
});
const snap = (): RunSnapshot => d.hosts.get('r1').snapshot();
const paused = (): boolean => d.hosts.get('r1').core.state.paused;
const log = (at = repo) => readEvents(path.join(at, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'));
const connect = async () => ({ call: (async (m: string, p: unknown) => d.handle(m, p, null)) as never, close: () => {} });

async function start(at = repo): Promise<void> {
  await createRun({ repo: at, runId: 'r1', workflow: flow(), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
  await d.handle('start_run', { repo: at, run_id: 'r1' }, null);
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
  await start();
});
afterEach(() => {
  for (const w of d.watchers.values()) w.close();
  for (const h of d.hosts.values()) h.dispose();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The three ways in, each with what it saw when this was called. */
function clients() {
  const seen = snap();
  const work = seen.nodes.find((n) => n.id === 'work')!;
  const app = new CanvasApp('r1') as any;
  app.term = new Term({ isTTY: false, off() {}, pause() {} } as never, { write() {}, off() {} } as never);
  app.ipc = { call: async (m: string, p: unknown) => d.handle(m, p, null), close() {} };
  app.scr.resize(100, 30);
  app.update(seen);
  const of = app.subject(work);
  const block = blockControl({ live: () => true, connect });
  const cli = { pickRun: async () => ({ runId: 'r1', repo }), connect, out: () => {} };
  const args = ['--started-at', seen.started_at!];
  return {
    canvas: { control: (m: string) => app.control(m, {}, of), recover: () => app.control('recover', { node: 'work', action: 'retry', expected_iter: 1 }, of) },
    plugin: { control: (m: any) => block(m, targetOf(seen) as never, () => {}), recover: () => block('recover', { ...targetOf(seen), node: 'work', action: 'retry', expected_iter: 1 } as never, () => {}) },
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
    const asked = d.handle('recover', { ...targetOf(snap()), node: 'slow', action: 'complete', port: 'ok', expected_iter: 1 }, null);
    const said = expect(asked).rejects.toThrow('nothing was done');
    const file = path.join(repo, '.rex-wf', 'runs', 'r1', 'engine', 'events.jsonl'); // of another run now, while Git is still being asked
    fs.renameSync(file, `${file}.old`);
    fs.copyFileSync(`${file}.old`, file);
    await said;
    expect(log().some((e) => e.t === 'node_completed' && e.node === 'slow')).toBe(false);
  });
});

describe('a control that does not say enough, or is for something that is over', () => {
  it('names no run: refused, and nothing is done', async () => {
    for (const p of [{ run_id: 'r1' }, { run_id: 'r1', expected_repo: repo }, { run_id: 'r1', expected_started_at: snap().started_at }, targetOf({ run_id: 'r1', repo, started_at: null })]) {
      for (const m of ['pause', 'resume', 'stop', 'recover']) await expect(d.handle(m, { ...p, node: 'work', action: 'retry' }, null)).rejects.toThrow('which run "r1" is meant was not said');
    }
    expect(paused()).toBe(false);
  });

  it.each(['rebind', 'retry', 'clear', 'complete'])('%s of an earlier iteration, or a hold that is gone', async (action) => {
    const before = log();
    const p = { ...targetOf(snap()), node: 'work', action, block_id: 'b9' };
    await expect(d.handle('recover', { ...p, expected_iter: 2 }, null)).rejects.toThrow('work is in iteration 1 now, not 2: nothing was done');
    await expect(d.handle('recover', { ...p, expected_iter: 1, expected_hold: 'gone' }, null)).rejects.toThrow('is not held by gone any more');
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
