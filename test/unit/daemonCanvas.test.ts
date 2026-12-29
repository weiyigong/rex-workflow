/** One canvas per run, whoever opens it, and what the daemon tells clients of a run whose folder is gone. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Daemon } from '../../src/engine/daemon.ts';
import { type RunHost, createRun } from '../../src/engine/reconciler.ts';
import { type CanvasFocusResult, type IpcEvent, targetOf } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { Screen } from '../../src/canvas/buffer.ts';

let tmp: string;
let repo: string;
let d: any;
const blocks = new Set<string>();
let opened: string[] = [];

/** Rex with the canvas panes only. */
const rex = {
  server: null,
  createSession: async () => (blocks.add('engine:0'), { session_id: 'sess', block_ids: ['engine:0'], window_id: 'w' }),
  sessionExists: async () => true,
  blockExists: async (b: string) => blocks.has(b),
  process: async () => ({ foreground: { pid: 1, name: 'node' } }),
  serverStatus: async () => null,
  view: async () => ({ windows: [] }),
  moveWindowFirst: async () => {},
  newWindow: async () => {
    const id = `engine:${opened.push('x')}`;
    blocks.add(id);
    return { window_id: 'w2', block_ids: [id] };
  },
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rwf-dc-'));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
  vi.stubEnv('REX_WF_REX_BIN', '/nonexistent/rex');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const workflow = WorkflowSchema.parse({
    version: 1, name: 'g', agents: {},
    nodes: [{ id: 'start', type: 'start' }, { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'gate' }, { from: 'gate.yes', to: 'done' }],
  });
  await createRun({ repo, runId: 'r1', workflow, agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
  blocks.clear();
  opened = [];
  d = new Daemon({ idleExitMs: 0 });
  d.rex = rex;
  await d.handle('start_run', { repo, run_id: 'r1' }, null);
  await vi.waitFor(() => expect(host().snapshot().nodes.find((n) => n.id === 'gate')!.status).toBe('waiting on you'), { timeout: 10_000 });
  await settle();
});
afterEach(() => {
  for (const w of d.watchers.values()) w.close();
  for (const h of d.hosts.values()) h.dispose();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const host = (): RunHost => d.hosts.get('r1');
/** No pass of the engine is under way, however slow the computer is. */
const settle = () => vi.waitFor(() => expect((host() as any)?.running ?? false).toBe(false), { timeout: 10_000, interval: 10 });
/** The check of the canvas that a later tick makes. */
async function check(): Promise<void> {
  await settle();
  (host() as any).lastCanvasCheck = 0;
  await host().kick();
  await settle();
}
it('looks again when an agent reported, not when a command wrote its own result: that one has to exit first', async () => {
  const dir = host().paths.iterDir('bench', 1);
  fs.mkdirSync(dir, { recursive: true });
  await new Promise((r) => setTimeout(r, 300)); // what the folder itself causes
  const kick = vi.spyOn(host(), 'kick');
  const write = (name: string) => {
    fs.writeFileSync(path.join(dir, `${name}.tmp`), '{}');
    fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
  };
  write('shell-result.json');
  await new Promise((r) => setTimeout(r, 700));
  expect(kick).not.toHaveBeenCalled();
  write('result.json');
  await vi.waitFor(() => expect(kick).toHaveBeenCalled(), { timeout: 5000 });
});

/** Connects a client; a canvas also says that it selected what it is asked to. */
async function connect(canvas_id?: string) {
  const got: IpcEvent[] = [];
  const sock = {
    writable: true,
    write: (line: string) => {
      const e = JSON.parse(line) as IpcEvent;
      got.push(e);
      if (e.event === 'canvas_focus') setImmediate(() => void d.handle('canvas_focus_ack', { request_id: e.request_id, selected: true }, sock));
      return true;
    },
  };
  await d.handle('subscribe', canvas_id ? { run_id: 'r1', canvas_id } : {}, sock);
  return { got, leave: () => d.unsubscribe(sock) };
}
const focus = (canvas_id?: string): Promise<CanvasFocusResult> => d.handle('canvas_focus', { run_id: 'r1', node_id: 'gate', iter: 1, pending_gate: true, ...(canvas_id ? { canvas_id } : {}) }, null);
/** The engine opened its canvas long ago. */
const later = () => ((host() as any).canvasOpenedAt = 0);

describe('a decision for another run that had the same id', () => {
  const decide = (over: object) => d.handle('gate_decide', { run_id: 'r1', node: 'gate', iter: 1, choice: 'yes', note: null, confirm_sha: null, ...over }, null);

  it('is refused, and the one for this run is recorded', async () => {
    const { repo: where, started_at } = host().snapshot();
    const gate = () => host().snapshot().nodes.find((n) => n.id === 'gate')!.status;
    for (const other of [{ expected_repo: '/other', expected_started_at: started_at }, { expected_repo: where, expected_started_at: '2020-01-01T00:00:00.000Z' }]) {
      await expect(decide(other)).rejects.toThrow('a different run now has the id');
      expect(gate()).toBe('waiting on you');
    }
    expect(started_at).toBeTruthy();
    expect(await decide({ expected_repo: where, expected_started_at: started_at })).toMatchObject({ ok: true });
    expect(gate()).not.toBe('waiting on you');
  });

  it('of a client that does not say which run it saw is refused', async () => {
    const { repo: where, started_at } = host().snapshot();
    for (const half of [{}, { expected_repo: where }, { expected_started_at: started_at }]) await expect(decide(half)).rejects.toThrow('which run "r1" is meant was not said');
    expect(host().snapshot().nodes.find((n) => n.id === 'gate')!.status).toBe('waiting on you');
  });
});

describe('a run whose recorded canvas is gone', () => {
  it('gets a new one from the engine when nobody shows it', async () => {
    blocks.clear();
    await check();
    expect(opened).toHaveLength(1);
    expect(host().snapshot().canvas_block).toBe('engine:1');
  });

  it('gets none while the canvas that a client opened is connected, and one after that closed', async () => {
    blocks.clear();
    const mine = await connect('client:1');
    await check();
    await check();
    expect(opened).toEqual([]);
    expect(host().snapshot().canvas_block).toBe('engine:0'); // not taken over
    mine.leave();
    await check();
    expect(opened).toHaveLength(1);
  });

  it('gets none while a client is about to open one', async () => {
    later();
    blocks.clear();
    expect(await focus()).toEqual({ status: 'current', handled: [] });
    await check();
    expect(await focus('client:1')).toEqual({ status: 'current', handled: [] }); // not connected yet
    await check();
    expect(opened).toEqual([]);
    d.opening.set('r1', Date.now() - 1); // it never came
    await check();
    expect(opened).toHaveLength(1);
  });

  it('gets none right after the daemon restarted, when its canvas may only have to reconnect', async () => {
    blocks.clear();
    d.startedAt = Date.now();
    await check();
    expect(opened).toEqual([]);
    d.startedAt = Date.now() - 60_000;
    await check();
    expect(opened).toHaveLength(1);
  });
});

it('a client that asks while the engine opens a canvas is shown the step in that one', async () => {
  const answer = focus(); // the canvas of the new run has not connected yet
  setTimeout(() => void connect('engine:0'), 150);
  expect(await answer).toEqual({ status: 'current', handled: ['engine:0'] });
});

it('tells clients that a run is gone when its folder is deleted, and nothing after that', async () => {
  const all = await connect();
  const h = host();
  fs.rmSync(path.join(repo, '.rex-wf', 'runs', 'r1'), { recursive: true });
  d.onTick();
  expect(all.got.at(-1)).toEqual({ event: 'run_removed', run_id: 'r1' });
  (h as any).publish(); // a pass that was still under way
  expect(all.got.at(-1)!.event).toBe('run_removed');
});

it('a run that ended is not reported as removed', async () => {
  const all = await connect();
  await d.handle('stop', targetOf(host().snapshot()), null);
  d.onTick();
  expect(d.hosts.size).toBe(0);
  expect(all.got.some((e) => e.event === 'run_removed')).toBe(false);
  expect(all.got.at(-1)).toMatchObject({ event: 'run_update', snapshot: { state: 'ended' } });
});

it('a screen keeps its size when a new one cannot be allocated', () => {
  const s = new Screen(10, 4);
  s.text(0, 0, 'hello');
  for (const [cols, rows] of [[2 ** 31, 4], [-1, 4], [1.5, 1]] as const) expect(() => s.resize(cols, rows)).toThrow(RangeError);
  expect([s.cols, s.rows]).toEqual([10, 4]);
  expect(s.dump()).toContain('hello');
});
