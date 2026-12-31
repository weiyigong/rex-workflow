/**
 * Phases 4a and 4b in the engine, with an in-memory Rex: where a shell step runs, that it has an agent's
 * worktree to itself, what its environment holds, which script files a run was confirmed with, and where the
 * run goes on after a command that reports its own verdict.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readEvents } from '../../src/engine/eventLog.ts';
import { groupAlive, killGroup, readShellPid } from '../../src/engine/shellRunner.ts';
import { type ExpectedPlan, type HostOptions, PlanDriftError, RunHost, createRun } from '../../src/engine/reconciler.ts';
import { formatArrivals } from '../../src/engine/render.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { type AgentDefinition, AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { needsAttention } from '../../src/schema/attention.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV = { REX_WF_STATE_DIR: '', REX_WF_FAKE_AGENT: undefined, REX_WF_REX_BIN: '/nonexistent/rex', REX_WF_REX_SERVER: '/nonexistent/rex.sock' } as Record<string, string | undefined>;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-shellhost-')));
  ENV.REX_WF_STATE_DIR = path.join(tmp, 'state');
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const pids: number[] = [];
afterEach(() => pids.splice(0).forEach((p) => killGroup(p)));
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Panes whose agent is in the state a test gives it. */
class FakeRex {
  server = undefined;
  panes = new Map<string, { label: string; pid: number; name: string; state: ProgramRecord['state']; records?: Partial<ProgramRecord>[] }>();
  /** Called whenever the engine asks what a pane's agent says of itself. */
  asked: () => void = () => {};
  private pid = 70000;
  broken = false;
  async createSession() {
    return { session_id: 'sess-1', block_ids: ['blk-canvas'], window_id: 'w0' };
  }
  async sessionExists() {
    return true;
  }
  async blockExists(b: string) {
    return b === 'blk-canvas' || this.panes.has(b);
  }
  async process(b: string) {
    if (this.broken) throw new Error('rex does not answer');
    const p = this.panes.get(b);
    return { foreground: p ? { pid: p.pid, name: p.name } : null };
  }
  async programStatus(b: string) {
    const p = this.panes.get(b);
    this.asked();
    if (p?.records) return p.records.map((r) => ({ updated_at: new Date().toISOString(), ...r }));
    return p ? [{ state: p.state, updated_at: new Date().toISOString(), owner: { pid: p.pid, name: p.name } }] : [];
  }
  async sendSubmit() {}
  async newWindow(_s: string, o: { layout: LayoutNode }) {
    const ids: string[] = [];
    const walk = (l: LayoutNode): void => {
      if (!('block' in l)) return walk(l.split.before), walk(l.split.after);
      const id = `blk-${++this.pid}`;
      this.panes.set(id, { label: String((l.block as { label?: string }).label), pid: this.pid, name: 'claude', state: 'idle' });
      ids.push(id);
    };
    walk(o.layout);
    return { block_ids: ids, window_id: 'w1' };
  }
  async listBlocks() {
    return [...this.panes].map(([block_id, p]) => ({ block_id, label: p.label }));
  }
  async closeBlock(b: string) {
    this.panes.delete(b);
  }
  async view() {
    return { windows: [] };
  }
  async moveWindowFirst() {}
  async focus() {}
}

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const AGENTS: Record<string, AgentDefinition> = { claude: AgentDefinitionSchema.parse({ provider: 'claude' }) };

let seq = 0;
async function setup(nodes: object[], edges: [string, string, object?][], o: { files?: Record<string, string>; prep?: (repo: string) => void; expect?: ExpectedPlan; params?: Record<string, string> } = {}) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  for (const [f, text] of Object.entries({ 'a.txt': 'hello\n', ...o.files })) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), text);
  }
  o.prep?.(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  const workflow = WorkflowSchema.parse({ version: 1, name: 'w', params: o.params ?? {}, nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges: edges.map(([from, to, e]) => ({ from, to, ...e })) });
  const runId = `r-sh-${seq}`;
  const rex = new FakeRex();
  const start = () => createRun({ repo, runId, workflow, agents: AGENTS, source: null, input: 'do it', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt'), ...(o.expect ? { expect: o.expect } : {}) });
  await start();
  const open = (more: Partial<HostOptions> = {}) => RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 }, ...more });
  return { repo, rex, runId, host: open(), open };
}
type Host = RunHost;
const agent = (id: string, o: object = {}) => ({ id, type: 'agent', agent: 'claude', pack: false, prompt: 'P', ...o });
const sh = (id: string, o: object) => ({ id, type: 'shell', ...o });
const running = (h: Host) => (h as unknown as { running: boolean }).running;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(h: Host, what: string, pred: () => boolean, ms = 12_000): Promise<void> {
  const t0 = Date.now();
  while (!pred() || running(h)) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}: ${JSON.stringify([...h.core.state.holds.values()])}`);
    if (!running(h)) await h.kick();
    await sleep(25);
  }
}
async function passes(h: Host, n = 5) {
  for (let i = 0; i < n; i++) {
    await h.kick();
    await sleep(25);
  }
}
function finish(h: Host, node: string, iter = 1, verdict = 'done'): void {
  const dir = h.paths.iterDir(node, iter);
  const { ticket, generation } = JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ticket, generation, status: 'ok', verdicts: [verdict], data: {}, summary: 'ok', error: null, session_id: null, brief_sha: null, output_path: null, artifacts: [], completed_at: new Date().toISOString() }));
}
const spawned = (h: Host, id: string, iter = 1) => until(h, `${id} spawned`, () => h.core.node(id).spawn === 'done' && h.core.node(id).iter === iter);
const view = (h: Host, id: string) => h.snapshot().nodes.find((n) => n.id === id)!;
const holds = (h: Host, id: string) => [...h.core.state.holds.values()].filter((x) => x.node === id);
const over = (h: Host, id: string, iter = 1) => until(h, `${id} over`, () => h.core.node(id).history.some((x) => x.iter === iter && !!x.completedAt));
const log = (h: Host, id: string, iter = 1) => fs.readFileSync(path.join(h.paths.iterDir(id, iter), 'shell.log'), 'utf8');
const shellPid = (h: Host, id: string, iter = 1) => {
  const e = readEvents(h.paths.eventsFile).find((x) => x.t === 'shell_started' && x.node === id && x.iter === iter) as { pid: number };
  pids.push(e.pid);
  return e.pid;
};
const line = (id: string): [string, string][] => [['start.out', id], [`${id}.ok`, 'done']];

describe('where a shell step runs', () => {
  it('in the repository, the run folder, its own folder, or a folder in one of them', async () => {
    const at = async (o: object, files = {}) => {
      const { host, repo } = await setup([sh('s', { argv: ['pwd', '-P'], ...o })], line('s'), { files });
      await over(host, 's');
      return { got: log(host, 's').trim(), repo, host };
    };
    const r = await at({});
    expect(r.got).toBe(r.repo);
    const sub = await at({ subdir: 'pkg/x' }, { 'pkg/x/f': '' });
    expect(sub.got).toBe(path.join(sub.repo, 'pkg/x'));
    const run = await at({ cwd: 'run' });
    expect(run.got).toBe(run.host.paths.runDir);
    const it = await at({ cwd: 'iteration' });
    expect(it.got).toBe(it.host.paths.iterDir('s', 1));
    const made = await at({ cwd: 'iteration', subdir: 'out/x' });
    expect(made.got).toBe(path.join(made.host.paths.iterDir('s', 1), 'out/x'));
  });

  it('a subfolder that is not there, is a file, or leads out is refused before anything runs', async () => {
    const held = async (subdir: string) => {
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const { host } = await setup([sh('s', { cmd: 'touch ran', subdir })], line('s'), {
        files: { 'in/f': '' },
        prep: (repo) => {
          fs.symlinkSync(outside, path.join(repo, 'out'));
          fs.symlinkSync('in', path.join(repo, 'alias'));
          fs.symlinkSync('..', path.join(repo, 'in', 'up'));
          fs.symlinkSync('../..', path.join(repo, 'in', 'upper'));
        },
      });
      await until(host, 'held or over', () => holds(host, 's').length > 0 || host.core.node('s').phase !== 'active' && !!host.core.node('s').iter);
      expect(fs.readdirSync(outside)).toEqual([]);
      const [h] = holds(host, 's');
      if (h) expect(host.core.node('s').shell).toBe('none');
      return h ? `${h.reason}: ${h.detail}` : null;
    };
    expect(await held('nope')).toMatch(/^workspace_failed: subdir "nope" does not exist/);
    expect(await held('a.txt')).toMatch(/^workspace_failed: .*not a folder/);
    expect(await held('out')).toMatch(/^workspace_failed: .*leads out of .*nothing was run/);
    expect(await held('in/upper')).toMatch(/leads out of/);
    expect(await held('alias')).toBeNull(); // a link that stays inside
    expect(await held('in/up')).toBeNull(); // to the root of it
  });

  it('its own folder is never left while the subfolder is made, wherever a link in it leads', async () => {
    const outside = path.join(tmp, 'outside-iter');
    fs.mkdirSync(outside);
    const { host } = await setup([sh('s', { cmd: 'touch ran', cwd: 'iteration', subdir: 'in/out/new/deep' })], line('s'));
    const dir = host.paths.iterDir('s', 1);
    fs.mkdirSync(path.join(dir, 'in'), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, 'in', 'out'));
    await until(host, 'held', () => holds(host, 's').length > 0);
    expect(holds(host, 's')[0]).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/leads out of/) });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('a folder that is swapped for a link while the tested commit is recorded runs nothing', async () => {
    const outside = path.join(tmp, 'outside-swap');
    fs.mkdirSync(outside);
    const { host } = await setup([sh('t', { cmd: 'touch ran', role: 'test', cwd: 'integration', subdir: 'pkg' })], line('t'), { files: { 'pkg/f': '' } });
    const h = host as unknown as { commitDirty(...a: unknown[]): Promise<string> };
    const commitDirty = h.commitDirty.bind(host);
    h.commitDirty = async (...a) => {
      const sha = await commitDirty(...a);
      fs.renameSync(path.join(host.paths.integrationDir, 'pkg'), path.join(host.paths.integrationDir, 'was'));
      fs.symlinkSync(outside, path.join(host.paths.integrationDir, 'pkg'));
      return sha;
    };
    await until(host, 'held', () => holds(host, 't').length > 0);
    expect(holds(host, 't')[0]).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/leads out of/) });
    expect(host.core.node('t').shell).toBe('none');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('a test step in a subfolder still tests the whole merged tree, edits outside the subfolder too', async () => {
    const { host } = await setup([sh('edit', { cmd: 'echo edited >> a.txt', cwd: 'integration' }), sh('t', { argv: ['pwd', '-P'], role: 'test', cwd: 'integration', subdir: 'pkg' })], [['start.out', 'edit'], ['edit.ok', 't'], ['t.ok', 'done']], { files: { 'pkg/f': '' } });
    await over(host, 't');
    expect(log(host, 't').trim()).toBe(path.join(host.paths.integrationDir, 'pkg'));
    const e = readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 't') as { test_sha: string; test_status: string };
    expect(e.test_status).toBe('passed');
    expect(e.test_sha).toBe(git(host.paths.integrationDir, 'rev-parse', 'HEAD'));
    expect(git(host.paths.integrationDir, 'show', `${e.test_sha}:a.txt`)).toBe('hello\nedited');
  });

  it('a no-op test in argv form is skipped, not passed', async () => {
    const { host } = await setup([sh('t', { argv: ['sh', '-c', '{{params.t}}'], role: 'test', cwd: 'integration' })], line('t'), { params: { t: 'true' } });
    await over(host, 't');
    expect(readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 't')).toMatchObject({ test_status: 'skipped' });
    expect(log(host, 't')).toMatch(/SKIPPED/);
  });
});

describe('what it is given', () => {
  it('argv and env are filled in, element by element, and the engine’s own names stand', async () => {
    // Only what is looked at: the rest of the environment is the caller's, and may hold secrets.
    const dump = 'const { MSG, EMPTY, P, REX_WF_RUN } = process.env; console.log(JSON.stringify({ a: process.argv.slice(1), e: { MSG, EMPTY, P, REX_WF_RUN }, cmd: "REX_WF_SHELL_CMD" in process.env }))';
    const { host, runId, repo } = await setup([sh('s', { argv: ['node', '-e', dump, '--', '{{run.input}} $HOME; x', '{{params.p}}', '{{run.repo}}/a'], env: { MSG: 'in: {{run.input}}', EMPTY: '', P: '{{params.p}}' } })], line('s'), { params: { p: 'a "b"\n$(touch pwned)' } });
    await over(host, 's');
    const out = JSON.parse(log(host, 's')) as { a: string[]; e: Record<string, string>; cmd: boolean };
    expect(out.a).toEqual(['do it $HOME; x', 'a "b"\n$(touch pwned)', `${repo}/a`]);
    expect(out.e).toMatchObject({ MSG: 'in: do it', EMPTY: '', P: 'a "b"\n$(touch pwned)', REX_WF_RUN: runId });
    expect(out.cmd).toBe(false);
    expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(false);
  });
});

const TREE: [string, string, object?][] = [['start.out', 'a'], ['a.done', 's'], ['s.ok', 'done']];

describe('in the worktree of an agent', () => {
  it('it waits for the end of the turn, and its edits are the agent’s next', async () => {
    const { host, rex, repo } = await setup([agent('a'), sh('s', { cmd: 'pwd -P; echo x > made.txt', cwd: 'worktree:a' })], TREE);
    await spawned(host, 'a');
    const pane = rex.panes.get(host.core.node('a').blockId!)!;
    pane.state = 'working';
    finish(host, 'a');
    await until(host, 's active', () => host.core.node('s').phase === 'active');
    await passes(host);
    expect(host.core.node('s').shell).toBe('none');
    expect(view(host, 's')).toMatchObject({ status: 'queued', detail: expect.stringMatching(/agent of a to finish its turn/) });
    pane.state = 'blocked';
    await passes(host, 2);
    expect(view(host, 's').status).toBe('needs you');
    rex.broken = true;
    pane.state = 'idle';
    await passes(host, 2);
    expect(host.core.node('s').shell).toBe('none');
    rex.broken = false;
    await over(host, 's');
    const wt = host.paths.checkoutDir('a');
    expect(log(host, 's').trim()).toBe(fs.realpathSync(wt));
    expect(fs.existsSync(path.join(wt, 'made.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'made.txt'))).toBe(false);
  });

  it('what the agent says of itself counts as it does while its step runs: also without an owner, or in a word not known here', async () => {
    const { host, rex } = await setup([agent('a'), sh('s', { cmd: 'true', cwd: 'worktree:a' })], TREE);
    await spawned(host, 'a');
    const pane = rex.panes.get(host.core.node('a').blockId!)!;
    pane.records = [{ state: 'working' }];
    finish(host, 'a');
    await until(host, 's active', () => host.core.node('s').phase === 'active');
    const seen = async (records: Partial<ProgramRecord>[]) => {
      pane.records = records;
      await passes(host, 2);
      expect(host.core.node('s').shell, JSON.stringify(records)).toBe('none');
      return view(host, 's').status;
    };
    expect(await seen([{ state: 'working' }])).toBe('queued');
    expect(await seen([{ state: 'blocked' }])).toBe('needs you');
    expect(await seen([{ state: 'idle', owner: { pid: 1, name: 'gone' } }, { state: 'working', owner: { pid: 2, name: 'claude' } }])).toBe('queued'); // its own, by name
    expect(await seen([{ state: 'compacting', owner: { pid: pane.pid, name: 'claude' } }])).toBe('queued');
    pane.records = [{ state: 'idle' }];
    await over(host, 's');
  });

  it('a new turn that starts while the folder is made ready is waited for, also one of a round that a loop replaced', async () => {
    const { host, rex } = await setup([agent('a'), sh('s', { cmd: 'true', cwd: 'worktree:a' })], TREE);
    await spawned(host, 'a');
    const pane = rex.panes.get(host.core.node('a').blockId!)!;
    pane.state = 'working';
    finish(host, 'a');
    await until(host, 's active', () => host.core.node('s').phase === 'active');
    let asked = 0;
    rex.asked = () => void (pane.state = ++asked === 1 ? 'idle' : 'working');
    await until(host, 'asked again', () => asked >= 2);
    expect(host.core.node('s').shell).toBe('none');
    // The step that turn belongs to is not the one that runs now.
    rex.asked = () => {};
    (host as unknown as { emit(e: object): void }).emit({ t: 'node_reactivate', node: 's', reason: 'retry' });
    await passes(host, 2);
    expect(host.core.node('s')).toMatchObject({ iter: 2, shell: 'none' });
    pane.state = 'idle';
    await over(host, 's', 2);
  });

  it('nobody else of that worktree runs meanwhile: a reuse of the agent and a second command queue', async () => {
    const { host } = await setup(
      [agent('a'), agent('b', { session: 'reuse:a' }), agent('c'), sh('s', { cmd: 'touch s; while [ ! -e go ]; do sleep 0.05; done; rm s', cwd: 'worktree:b' }), sh('t', { cmd: 'test ! -e s', cwd: 'worktree:a' }), { id: 'all', type: 'join' }],
      [['start.out', 'a'], ['a.done', 's'], ['a.done', 't'], ['a.done', 'b'], ['a.done', 'c'], ['s.ok', 'all'], ['t.ok', 'all'], ['b.done', 'all'], ['c.done', 'all'], ['all.out', 'done']],
    );
    await spawned(host, 'a');
    finish(host, 'a');
    await spawned(host, 'c'); // another worktree: not in the way
    const mine = ['b', 's', 't'];
    const wt = host.paths.checkoutDir('a');
    const seen = new Set<string>();
    let released = false;
    const isOver = (id: string) => host.core.node(id).history.some((x) => !!x.completedAt);
    for (let i = 0; i < 400 && !mine.every(isOver); i++) {
      await host.kick();
      const on = mine.filter((id) => host.core.node(id).phase === 'active');
      expect(on.length).toBeLessThanOrEqual(1);
      for (const id of mine) if (!on.includes(id) && host.core.node(id).iter === 0) expect(view(host, id).status).toBe('queued');
      // A command may start and end between two looks.
      for (const id of mine) if (on.includes(id) || host.core.node(id).iter > 0) seen.add(id);
      if (on[0] === 'b' && host.core.node('b').send === 'done') finish(host, 'b');
      if (on[0] === 's' && fs.existsSync(path.join(wt, 's')) && !fs.existsSync(path.join(wt, 'go'))) {
        await passes(host, 3);
        expect(mine.filter((id) => host.core.node(id).phase === 'active')).toEqual(['s']);
        expect(fs.existsSync(path.join(wt, 's'))).toBe(true); // it still runs, and holds the others up
        fs.writeFileSync(path.join(wt, 'go'), '');
        released = true;
      }
      await sleep(20);
    }
    expect([...seen].sort()).toEqual(mine);
    expect(mine.filter(isOver)).toEqual(mine);
    expect(released).toBe(true);
    expect(fs.existsSync(path.join(wt, 's'))).toBe(false);
    // What no look saw is in the log: each begins only after the one before it has ended.
    const events = readEvents(host.paths.eventsFile);
    const turns = events.flatMap((e) => ((e.t === 'node_activated' || e.t === 'node_completed') && mine.includes(e.node) ? [{ node: e.node, t: e.t }] : []));
    const order = turns.filter(({ t }) => t === 'node_activated').map(({ node }) => node);
    expect([...order].sort()).toEqual(mine);
    expect(turns).toEqual(order.flatMap((node) => [{ node, t: 'node_activated' }, { node, t: 'node_completed' }]));
    // A command that fails is over, too, and would have held nobody up.
    for (const node of ['s', 't']) expect(events.find((x) => x.t === 'node_completed' && x.node === node), node).toMatchObject({ verdicts: ['ok'] });
  });

  it('without a worktree yet it is held, with the reason, and the agent can still start', async () => {
    const { host } = await setup([sh('s', { cmd: 'true', cwd: 'worktree:a' }), agent('a')], [['start.out', 's'], ['s.ok', 'a'], ['s.fail', 'a'], ['a.done', 'done']]);
    await until(host, 'held', () => holds(host, 's').length > 0);
    const [hold] = holds(host, 's');
    expect(hold).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/^a has no worktree yet/), at: expect.stringMatching(/^\d{4}-/) });
    // A client is told since when.
    expect(view(host, 's').holds).toMatchObject([{ id: hold!.id, at: hold!.at }]);
    expect(host.snapshot().holds).toMatchObject([{ id: hold!.id, node: 's', at: hold!.at }]);
    expect(fs.existsSync(host.paths.checkoutDir('a'))).toBe(false);
  });

  it('where both are ready the agent goes first', async () => {
    const { host } = await setup([sh('s', { cmd: 'pwd', cwd: 'worktree:a' }), agent('a'), { id: 'all', type: 'join' }], [['start.out', 's'], ['start.out', 'a'], ['s.ok', 'all'], ['a.done', 'all'], ['all.out', 'done']]);
    await spawned(host, 'a');
    expect(view(host, 's').status).toBe('queued');
    finish(host, 'a');
    await over(host, 's');
    expect(holds(host, 's')).toEqual([]);
  });

  it('a removed worktree is made again', async () => {
    const { host, repo, rex } = await setup([agent('a'), sh('s', { cmd: 'ls', cwd: 'worktree:a' })], TREE);
    await spawned(host, 'a');
    const pane = rex.panes.get(host.core.node('a').blockId!)!;
    pane.state = 'working'; // keeps the command waiting
    finish(host, 'a');
    await until(host, 's active', () => host.core.node('s').phase === 'active');
    git(repo, 'worktree', 'remove', '--force', host.paths.checkoutDir('a'));
    pane.state = 'done';
    await over(host, 's');
    expect(log(host, 's')).toMatch(/a\.txt/);
  });

  const LOOP: [string, string, object?][] = [['start.out', 'a'], ['a.done', 's'], ['a.again', 's'], ['s.ok', 'done']];
  it('a replaced command is ended before the worktree is used again, also after a restart of the engine', async () => {
    for (const restart of [false, true]) {
      const c = await setup([agent('a', { verdicts: ['done', 'again'] }), sh('s', { cmd: 'if [ ! -e once ]; then touch once; sleep 60 & wait; fi', cwd: 'worktree:a' })], LOOP);
      let host = c.host;
      await spawned(host, 'a');
      finish(host, 'a');
      await until(host, 's started', () => host.core.node('s').shell === 'started' && fs.existsSync(path.join(host.paths.checkoutDir('a'), 'once')));
      const pid = shellPid(host, 's');
      expect(groupAlive(pid)).toBe(true);
      if (restart) host = c.open();
      // As a new round does: the step is started afresh, and nobody waits for the old command.
      (host as unknown as { emit(e: object): void }).emit({ t: 'node_reactivate', node: 's', reason: 'restart' });
      await over(host, 's', 2);
      expect(groupAlive(pid), `restart: ${restart}`).toBe(false);
    }
  });

  // The engine that started these is gone: another process starts them, and only the log knows of them.
  const orphan = (h: Host, cmd: string, o: { logged: boolean; dir?: string }): number => {
    const f = path.join(tmp, `orphan-${++seq}.ts`);
    fs.writeFileSync(f, `import { startShell } from ${JSON.stringify(path.resolve('src/engine/shellRunner.ts'))};
const h = startShell({ cmd: ${JSON.stringify(cmd)}, cwd: ${JSON.stringify(h.paths.checkoutDir('a'))}, iterDir: ${JSON.stringify(o.dir ?? h.paths.iterDir('s', 1))}, env: { PATH: process.env.PATH }, timeoutSec: 0 });
console.log(h.pid);
process.exit(0);`);
    const pid = Number(spawnSync(process.execPath, [f], { encoding: 'utf8' }).stdout);
    pids.push(pid);
    const log = h as unknown as { emit(e: object): void };
    log.emit({ t: 'shell_intent', node: 's', iter: 1 });
    if (o.logged) log.emit({ t: 'shell_started', node: 's', iter: 1, pid });
    return pid;
  };
  /** `s` is about to run in the worktree of `a`; `b`, which reuses that agent, is next when it fails. */
  const crashed = async (s: object) => {
    const c = await setup([agent('a'), sh('s', { cwd: 'worktree:a', ...s }), agent('b', { session: 'reuse:a' })], [['start.out', 'a'], ['a.done', 's'], ['s.ok', 'done'], ['s.fail', 'b'], ['b.done', 'done']]);
    await spawned(c.host, 'a');
    const pane = c.rex.panes.get(c.host.core.node('a').blockId!)!;
    pane.state = 'working';
    finish(c.host, 'a');
    await until(c.host, 's active', () => c.host.core.node('s').phase === 'active');
    const wt = c.host.paths.checkoutDir('a');
    return { ...c, wt, reopen: (more?: Partial<HostOptions>) => ((pane.state = 'idle'), c.host.dispose(), c.open(more)), exists: (f: string) => fs.existsSync(path.join(wt, f)) };
  };
  const STUBBORN = "echo first >> who; trap '' TERM; while :; do echo x >> beat; sleep 0.05; done";
  const noPs = { procs: { snapshot: async () => new Map() } };

  it('one that times out after a restart holds the worktree until the last of it is gone', async () => {
    const c = await crashed({ cmd: 'true', timeout_sec: 1 });
    const pid = orphan(c.host, STUBBORN, { logged: true });
    /** Whether something of it was still there when its step was over. */
    let left: boolean | null = null;
    const host = c.reopen();
    const log = host as unknown as { emit(e: { t: string; node?: string }): void };
    const emit = log.emit.bind(host);
    log.emit = (e) => {
      if (e.t === 'node_completed' && e.node === 's') left = groupAlive(pid);
      emit(e);
    };
    await expect.poll(() => c.exists('beat')).toBe(true);
    const seen: boolean[] = [];
    for (const t0 = Date.now(); host.core.node('b').iter === 0 && Date.now() - t0 < 12_000; await sleep(20)) {
      const alive = groupAlive(pid);
      await host.kick();
      if (host.core.node('s').phase !== 'active' || host.core.node('b').iter > 0) expect(groupAlive(pid)).toBe(false);
      else seen.push(alive && fs.existsSync(path.join(host.paths.iterDir('s', 1), 'shell.exit')));
    }
    expect(seen).toContain(true); // timed out, and still waited for
    expect(left).toBe(false);
    expect(readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 's')).toMatchObject({ verdicts: ['fail'], summary: 'timed out after 1s' });
    expect(host.core.node('b').iter).toBe(1);
    const beats = fs.statSync(path.join(c.wt, 'beat')).size;
    await sleep(200);
    expect(fs.statSync(path.join(c.wt, 'beat')).size).toBe(beats);
  }, 30_000);

  it('one that cannot be told from another program is neither ended nor passed over: it is held, a Retry too', async () => {
    for (const how of ['no ps', 'its first process gone']) {
      const c = await crashed({ cmd: 'echo second >> who', timeout_sec: 1 });
      const pid = orphan(c.host, STUBBORN, { logged: true });
      await expect.poll(() => c.exists('beat')).toBe(true);
      if (how !== 'no ps') process.kill(pid, 'SIGKILL'); // the wrapper alone
      const host = c.reopen(how === 'no ps' ? noPs : {});
      await until(host, 'held', () => holds(host, 's').length > 0);
      expect(holds(host, 's')[0], how).toMatchObject({ reason: 'shell_unknown', detail: expect.stringContaining(`process group ${pid} is still the command that s started in iteration 1`) });
      expect([groupAlive(pid), host.core.node('b').iter, host.core.node('s').phase]).toEqual([true, 0, 'active']);
      await recover(host, 's', 'retry', {});
      await until(host, 'held again', () => host.core.node('s').iter === 2 && holds(host, 's').length > 0);
      expect(holds(host, 's')[0], how).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/Nothing else is started in the worktree of a until it is gone/) });
      expect(groupAlive(pid)).toBe(true);
      process.kill(-pid, 'SIGKILL');
      await expect.poll(() => groupAlive(pid)).toBe(false);
      await recover(host, 's', 'retry', {});
      await over(host, 's', 3);
      expect(fs.readFileSync(path.join(c.wt, 'who'), 'utf8')).toBe('first\nsecond\n');
    }
  }, 40_000);

  it('the wrapper of another command that has its number by now is left alone', async () => {
    const c = await crashed({ cmd: 'true', timeout_sec: 1 });
    const pid = orphan(c.host, 'sleep 30', { logged: true, dir: path.join(tmp, 'other-run', 's', 'iter-1') });
    const host = c.reopen();
    await over(host, 's');
    expect(readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 's')).toMatchObject({ verdicts: ['fail'], summary: 'exit killed' });
    await until(host, 'the next goes on', () => host.core.node('b').send === 'done');
    expect(groupAlive(pid)).toBe(true);
  });

  it('one that was started when the engine died, before that was logged, is ended by a Retry before the next one starts', async () => {
    const c = await crashed({ cmd: 'echo second >> who' });
    const pid = orphan(c.host, STUBBORN, { logged: false });
    await expect.poll(() => c.exists('beat')).toBe(true);
    const host = c.reopen();
    await until(host, 'held', () => holds(host, 's').length > 0);
    expect(holds(host, 's')[0]).toMatchObject({ reason: 'shell_unknown', detail: expect.stringContaining(`process group ${pid}`) });
    await recover(host, 's', 'retry', {});
    await until(host, 'the second started', () => host.core.node('s').iter === 2 && host.core.node('s').shell !== 'none');
    expect(groupAlive(pid)).toBe(false);
    await over(host, 's', 2);
    expect(fs.readFileSync(path.join(c.wt, 'who'), 'utf8')).toBe('first\nsecond\n');
  }, 30_000);

  it('one that had not begun when the engine died can no longer begin once a Retry goes on, with or without ps', async () => {
    const c = await crashed({ cmd: 'echo second >> who' });
    fs.mkdirSync(c.host.paths.iterDir('s', 1), { recursive: true });
    (c.host as unknown as { emit(e: object): void }).emit({ t: 'shell_intent', node: 's', iter: 1 });
    const host = c.reopen(noPs);
    await until(host, 'held', () => holds(host, 's').length > 0);
    await recover(host, 's', 'retry', {});
    await over(host, 's', 2);
    expect(readShellPid(host.paths.iterDir('s', 1))).toBeNull();
    expect(fs.readFileSync(path.join(host.paths.iterDir('s', 1), 'shell.pid'), 'utf8')).toBe('void\n');
  });

  it('a Retry of a running command, in any folder, ends it first', async () => {
    const { host, repo, open } = await setup([sh('s', { cmd: `echo "$$" >> who; test ! -e once || exit 0; touch once; trap '' TERM; while :; do sleep 0.05; done` })], line('s'));
    await until(host, 'it runs', () => fs.existsSync(path.join(repo, 'once')));
    const pid = shellPid(host, 's');
    host.dispose();
    const again = open();
    await recover(again, 's', 'retry', {});
    await until(again, 'the second started', () => again.core.node('s').iter === 2 && again.core.node('s').shell !== 'none');
    expect(groupAlive(pid)).toBe(false);
    await over(again, 's', 2);
    expect(fs.readFileSync(path.join(repo, 'who'), 'utf8').trim().split('\n')).toHaveLength(2);
  }, 20_000);

  it('a process that only has the number of an old command is left alone', async () => {
    const { host } = await setup([agent('a'), sh('s', { cmd: 'true', cwd: 'worktree:a' })], TREE);
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    pids.push(other.pid!);
    await spawned(host, 'a');
    finish(host, 'a');
    const h = host as unknown as { emit(e: object): void; clearWorktree(id: string): Promise<void>; core: RunHost['core'] };
    h.emit({ t: 'shell_started', node: 's', iter: 1, pid: other.pid });
    h.core.node('s').history.push({ iter: 1 } as never);
    await h.clearWorktree('a');
    expect(groupAlive(other.pid!)).toBe(true);
  });
});

describe('script files', () => {
  const nodes = [sh('s', { argv: ['bash', 'scripts/x.sh'] })];
  const files = { 'scripts/x.sh': 'echo one\n' };
  it('a run keeps their digests, and says when one changed before its step', async () => {
    const { host, repo, open } = await setup([sh('wait', { cmd: 'while [ ! -e go ]; do sleep 0.05; done' }), ...nodes], [['start.out', 'wait'], ['wait.ok', 's'], ['s.ok', 'done']], { files });
    const frozen = JSON.parse(fs.readFileSync(path.join(host.paths.engineDir, 'workflow.json'), 'utf8'));
    expect(frozen.scripts).toEqual({ s: [{ path: 'scripts/x.sh', status: 'file', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }] });
    fs.writeFileSync(path.join(repo, 'scripts/x.sh'), 'echo two\n');
    const again = open();
    fs.writeFileSync(path.join(repo, 'go'), '');
    await over(again, 's');
    expect(log(again, 's')).toBe('two\n');
    expect((again.snapshot().warnings ?? []).join('\n')).toMatch(/s: scripts\/x\.sh changed since the run was started/);
  });

  it('the repository’s own are looked at again wherever the step runs; those of a checkout as they are there', async () => {
    for (const cwd of ['run', 'iteration']) {
      const { host, repo, open } = await setup([sh('s', { argv: ['bash', '{{run.repo}}/scripts/x.sh'], cwd })], line('s'), { files });
      fs.writeFileSync(path.join(repo, 'scripts/x.sh'), 'echo two\n');
      host.dispose();
      const again = open();
      await over(again, 's');
      expect(log(again, 's')).toBe('two\n');
      expect((again.snapshot().warnings ?? []).join('\n'), cwd).toMatch(/s: scripts\/x\.sh changed since the run was started/);
    }
    const inTree = async (cmd: string) => {
      const { host, repo } = await setup([sh('w', { cmd, cwd: 'integration' }), sh('s', { argv: ['bash', 'scripts/x.sh'], cwd: 'integration' })], [['start.out', 'w'], ['w.ok', 's'], ['s.ok', 'done']], { files });
      fs.writeFileSync(path.join(repo, 'scripts/x.sh'), 'echo beside\n'); // does not get into the checkout
      await over(host, 's');
      return [log(host, 's'), (host.snapshot().warnings ?? []).join('\n')];
    };
    expect(await inTree('true')).toEqual(['one\n', expect.not.stringContaining('changed since')]);
    expect(await inTree('echo "echo three" > scripts/x.sh')).toEqual(['three\n', expect.stringMatching(/s: scripts\/x\.sh changed since/)]);
  });

  it('a run is refused when they are not what was confirmed', async () => {
    const plan = (scripts: ExpectedPlan['scripts']) => setup(nodes, line('s'), { files, expect: { base: null, scripts } as unknown as ExpectedPlan });
    const err = await plan({ s: [{ path: 'scripts/x.sh', status: 'file', sha256: 'f'.repeat(64) }] }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(PlanDriftError);
    expect((err as Error).message).toMatch(/script scripts\/x\.sh of node "s"/);
    await expect(plan({})).rejects.toBeInstanceOf(PlanDriftError);
  });
});

describe('a command that reports its verdict in $WF_RESULT_FILE', () => {
  const DATA = { ms: { type: 'number' }, passed: { type: 'boolean' } };
  const bench = (cmd: string, o: object = {}) => sh('bench', { cmd, result_mode: 'json', verdicts: ['pass', 'regress'], data_schema: DATA, ...o });
  const say = (v: unknown) => `printf '%s' '${typeof v === 'string' ? v : JSON.stringify(v)}' > "$WF_RESULT_FILE"`;
  const PASS = { verdict: 'pass', data: { ms: 12.4, passed: true }, summary: ' fast ' };
  const ROUTES: [string, string][] = [['start.out', 'bench'], ['bench.pass', 'good'], ['bench.regress', 'bad'], ['bench.fail', 'broken'], ['good.ok', 'done'], ['bad.ok', 'done'], ['broken.ok', 'done']];
  const run = (b: object, o: Parameters<typeof setup>[2] = {}) =>
    setup([b, sh('good', { cmd: 'echo "{{nodes.bench.data.ms}} $WF_DATA_BENCH_PASSED ${WF_RESULT_FILE-unset}"' }), sh('bad', { cmd: 'true' }), sh('broken', { cmd: 'true' })], ROUTES, o);
  const completions = (h: Host, id = 'bench') => readEvents(h.paths.eventsFile).filter((x) => x.t === 'node_completed' && x.node === id);
  const resultOf = (h: Host, iter = 1) => path.join(h.paths.iterDir('bench', iter), 'shell-result.json');
  const held = (h: Host, iter = 1) => until(h, 'held', () => h.core.node('bench').iter === iter && holds(h, 'bench').length > 0);

  it('goes on where that says, and later steps read its data', async () => {
    const { host } = await run(bench(say(PASS)));
    await over(host, 'good');
    expect(completions(host)).toEqual([expect.objectContaining({ status: 'ok', verdicts: ['pass'], data: { ms: '12.4', passed: 'true' }, summary: 'fast' })]);
    expect(log(host, 'good')).toBe('12.4 true unset\n');
    expect(host.core.node('bad').iter + host.core.node('broken').iter).toBe(0);
    const b = await run(bench(say({ verdict: 'regress' })));
    await over(b.host, 'bad');
    expect(completions(b.host)).toMatchObject([{ verdicts: ['regress'], data: {}, summary: 'regress (exit 0)' }]);
  });

  it('a nonzero exit or a timeout is `fail`, whatever the file says', async () => {
    for (const [end, more, summary] of [['exit 3', {}, 'exit 3'], ['sleep 30', { timeout_sec: 1 }, 'timed out after 1s'], ['kill -9 $$', {}, /exit/]] as const) {
      const { host } = await run(bench(`${say(PASS)}; ${end}`, more));
      await over(host, 'broken');
      expect(completions(host), end).toMatchObject([{ verdicts: ['fail'], data: {}, summary: typeof summary === 'string' ? summary : expect.stringMatching(summary) }]);
      expect(fs.existsSync(resultOf(host))).toBe(true);
      expect(host.core.node('good').iter).toBe(0);
    }
  }, 30_000);

  it('the file alone ends nothing: the command has to', async () => {
    const { host, repo } = await run(bench(`${say(PASS)}; while [ ! -e go ]; do sleep 0.05; done; ${say({ verdict: 'regress' })}`));
    await until(host, 'the file', () => fs.existsSync(resultOf(host)));
    await passes(host, 6);
    expect([host.core.node('bench').phase, completions(host).length]).toEqual(['active', 0]);
    fs.writeFileSync(path.join(repo, 'go'), '');
    await over(host, 'bad');
    expect(completions(host)).toMatchObject([{ verdicts: ['regress'] }]);
  });

  it('a result that cannot be used holds the step, once; it is neither a verdict nor a failure', async () => {
    const cases: [string, RegExp][] = [
      ['true', /\$WF_RESULT_FILE was not written/],
      [say('{"verdict":'), /not valid JSON/],
      [say({ verdict: 'fail' }), /unknown verdict "fail" \(declared: pass, regress\)/],
      [say({ verdict: 'pass', data: { ms: 'fast' } }), /data.ms must be a finite number/],
      ['mkfifo "$WF_RESULT_FILE"', /not a regular file/],
      ['ln -s /etc/hosts "$WF_RESULT_FILE"', /leads out of the folder/],
      ['head -c 300000 /dev/zero > "$WF_RESULT_FILE"', /larger than 256 KiB/],
    ];
    for (const [cmd, why] of cases) {
      const { host } = await run(bench(cmd));
      await held(host);
      await passes(host, 3);
      expect(holds(host, 'bench'), cmd).toMatchObject([{ reason: 'shell_result_invalid', detail: expect.stringMatching(why) }]);
      expect(holds(host, 'bench')[0]!.detail).toMatch(/exited 0.*Retry.*shell-result\.json/);
      expect(completions(host)).toEqual([]);
      expect(['good', 'bad', 'broken'].map((id) => host.core.node(id).iter)).toEqual([0, 0, 0]);
      expect(readEvents(host.paths.eventsFile).filter((x) => x.t === 'hold')).toHaveLength(1);
    }
  }, 30_000);

  it('a Retry runs it again, without what the last one left', async () => {
    const { host, repo } = await run(bench(`test ! -e good.json || cp good.json "$WF_RESULT_FILE"`));
    await held(host);
    await recover(host, 'bench', 'retry', {});
    await held(host, 2);
    expect(holds(host, 'bench')).toMatchObject([{ iter: 2, detail: expect.stringMatching(/was not written/) }]);
    fs.writeFileSync(path.join(repo, 'good.json'), JSON.stringify(PASS));
    await recover(host, 'bench', 'retry', {});
    await over(host, 'good');
    expect(completions(host)).toMatchObject([{ iter: 3, verdicts: ['pass'] }]);
  });

  it('a corrected file is read again when the hold is cleared; by hand it takes any of its verdicts', async () => {
    const a = await run(bench('true'));
    await held(a.host);
    await recover(a.host, 'bench', 'clear', {});
    await held(a.host); // still not there
    fs.writeFileSync(resultOf(a.host), JSON.stringify(PASS));
    await recover(a.host, 'bench', 'clear', {});
    await over(a.host, 'good');
    expect(completions(a.host)).toMatchObject([{ iter: 1, verdicts: ['pass'], data: { ms: '12.4' } }]);

    const b = await run(bench('true'));
    await held(b.host);
    expect(view(b.host, 'bench').manual_ports).toEqual(['pass', 'regress', 'fail']);
    await expect(recover(b.host, 'bench', 'complete', { port: 'ok' })).rejects.toThrow(/pass/);
    await recover(b.host, 'bench', 'complete', { port: 'regress' });
    await over(b.host, 'bad');
    expect(completions(b.host)).toMatchObject([{ verdicts: ['regress'], manual: true, data: {} }]);
    expect(holds(b.host, 'bench')).toEqual([]);
  });

  it('a file from before the command started is not its result', async () => {
    const { host } = await setup([sh('wait', { cmd: 'while [ ! -e go ]; do sleep 0.05; done' }), bench('true', { verdicts: ['ok'] })], [['start.out', 'wait'], ['wait.ok', 'bench'], ['bench.ok', 'done']]);
    fs.mkdirSync(resultOf(host), { recursive: true });
    fs.writeFileSync(path.join(resultOf(host), 'x'), '');
    fs.writeFileSync(path.join(host.paths.repo, 'go'), '');
    await held(host);
    expect(holds(host, 'bench')).toMatchObject([{ detail: expect.stringMatching(/was not written/) }]);
  });

  it('an engine that takes over after the exit comes to the same, and reads nothing twice', async () => {
    for (const [text, end] of [[JSON.stringify(PASS), 'good'], ['{', null]] as const) {
      const c = await run(bench(`while [ ! -e go ]; do sleep 0.05; done; ${say(text)}`));
      await until(c.host, 'started', () => c.host.core.node('bench').shell === 'started');
      c.host.dispose();
      fs.writeFileSync(path.join(c.repo, 'go'), '');
      await expect.poll(() => fs.existsSync(path.join(c.host.paths.iterDir('bench', 1), 'shell.exit'))).toBe(true);
      expect(completions(c.host)).toEqual([]);
      const host = c.open();
      if (!end) {
        await held(host);
        host.dispose();
        const again = c.open();
        await passes(again, 3);
        expect(readEvents(host.paths.eventsFile).filter((x) => x.t === 'hold')).toHaveLength(1);
        continue;
      }
      await over(host, end);
      expect(completions(host)).toMatchObject([{ verdicts: ['pass'], data: { ms: '12.4', passed: 'true' }, summary: 'fast' }]);
      host.dispose();
      fs.writeFileSync(resultOf(host), JSON.stringify({ verdict: 'regress' }));
      const again = c.open();
      await passes(again, 3);
      expect(completions(again)).toHaveLength(1);
      expect(again.core.node('bench').history[0]).toMatchObject({ verdicts: ['pass'] });
      expect(again.core.node('bad').iter).toBe(0);
    }
  });

  it('what a replaced round reports is never taken', async () => {
    const { host, repo } = await run(bench(`if [ ! -e once ]; then touch once; ${say({ verdict: 'regress', data: { ms: 1 } })}; while [ ! -e go ]; do sleep 0.05; done; else ${say(PASS)}; fi`));
    await until(host, 'the first reported', () => fs.existsSync(resultOf(host)));
    (host as unknown as { emit(e: object): void }).emit({ t: 'node_reactivate', node: 'bench', reason: 'restart' });
    fs.writeFileSync(path.join(repo, 'go'), '');
    await over(host, 'good');
    expect(completions(host)).toMatchObject([{ iter: 2, verdicts: ['pass'] }]);
    expect(host.core.node('bad').iter).toBe(0);
  });

  it('a verdict named `error` is a verdict', async () => {
    const { host } = await setup([bench('true', { verdicts: ['error'], data_schema: undefined })], [['start.out', 'bench'], ['bench.error', 'done']]);
    await held(host);
    await recover(host, 'bench', 'complete', { port: 'error' });
    expect(completions(host)).toMatchObject([{ status: 'ok', verdicts: ['error'] }]);
  });

  it('its result is shown with its log, and the run keeps the mode of no other command', async () => {
    const { host } = await run(bench(say(PASS)));
    await over(host, 'good');
    expect(view(host, 'bench').artifacts?.[0]).toBe(resultOf(host));
    const nodes = JSON.parse(fs.readFileSync(path.join(host.paths.engineDir, 'workflow.json'), 'utf8')).workflow.nodes as { id: string; result_mode?: string }[];
    expect(nodes.filter((n) => 'result_mode' in n).map((n) => n.id)).toEqual(['bench']);
  });

  /** `bench` runs, started by an engine that is gone at once: none of its timers is left. */
  const orphaned = async (cmd: string, o: object = {}) => {
    const c = await run(bench(cmd, o));
    const h = c.host as unknown as { emit(e: object): void; driveShell(): Promise<void> };
    h.driveShell = async () => {};
    await until(c.host, 'active', () => c.host.core.node('bench').phase === 'active');
    const f = path.join(tmp, `gone-${++seq}.ts`);
    const spec = { cmd, cwd: c.repo, iterDir: c.host.paths.iterDir('bench', 1), env: { PATH: process.env.PATH, WF_RESULT_FILE: resultOf(c.host) }, timeoutSec: (o as { timeout_sec?: number }).timeout_sec ?? 600 };
    fs.writeFileSync(f, `import { startShell } from ${JSON.stringify(path.resolve('src/engine/shellRunner.ts'))};
console.log(startShell(${JSON.stringify(spec)}).pid);
process.exit(0);`);
    const pid = Number(spawnSync(process.execPath, [f], { encoding: 'utf8' }).stdout);
    pids.push(pid);
    h.emit({ t: 'shell_intent', node: 'bench', iter: 1 });
    h.emit({ t: 'shell_started', node: 'bench', iter: 1, pid });
    c.host.dispose();
    return { ...c, pid };
  };
  const ended = (h: Host) => readEvents(h.paths.eventsFile).filter((x) => x.t === 'shell_done' && x.node === 'bench');

  it('its time limit holds while no engine runs: one that says `pass` too late has failed', async () => {
    await Promise.all(
      [`sleep 2; ${say(PASS)}; exit 0`, `trap '' TERM; sleep 2; ${say(PASS)}; exit 0`].map(async (cmd) => {
        const c = await orphaned(cmd, { timeout_sec: 1 });
        await expect.poll(() => groupAlive(c.pid), { timeout: 12_000 }).toBe(false);
        expect(fs.existsSync(resultOf(c.host)), cmd).toBe(cmd.startsWith('trap')); // that one went on, and it did not help
        const host = c.open();
        await over(host, 'broken');
        expect(ended(host)).toMatchObject([{ exit_code: null, timed_out: true }]);
        expect(completions(host), cmd).toMatchObject([{ verdicts: ['fail'], data: {}, summary: 'timed out after 1s' }]);
        expect(log(host, 'bench').match(/timed out after 1s/g)).toHaveLength(1);
        expect(host.core.node('good').iter).toBe(0);
      }),
    );
  }, 30_000);

  it('one that ended in time has not timed out, however long no engine ran after it', async () => {
    const c = await orphaned(say(PASS), { timeout_sec: 1 });
    await expect.poll(() => fs.existsSync(path.join(c.host.paths.iterDir('bench', 1), 'shell.exit'))).toBe(true);
    await expect.poll(() => groupAlive(c.pid)).toBe(false); // nothing waits for the limit any more
    await sleep(1600);
    const host = c.open();
    await over(host, 'good');
    expect(ended(host)).toMatchObject([{ exit_code: 0, timed_out: false }]);
    expect(completions(host)).toMatchObject([{ verdicts: ['pass'], data: { ms: '12.4', passed: 'true' } }]);
    expect(log(host, 'bench')).toBe('');
  }, 20_000);

  it('completed by hand it is what was chosen, though its corrected file says something else', async () => {
    const { host } = await run(bench('true'));
    await held(host);
    fs.writeFileSync(resultOf(host), JSON.stringify(PASS));
    const byHand = recover(host, 'bench', 'complete', { port: 'regress' });
    await Promise.all([byHand, host.kick(), passes(host, 3)]);
    await over(host, 'bad');
    expect(completions(host)).toMatchObject([{ verdicts: ['regress'], data: {}, manual: true }]);
    expect(host.core.node('good').iter).toBe(0);
  });

  it('a step that goes on by itself while it is completed by hand is not completed twice', async () => {
    const { host } = await setup([agent('a', { verdicts: ['done', 'again'] }), sh('next', { cmd: 'while [ ! -e go ]; do sleep 0.05; done' })], [['start.out', 'a'], ['a.done', 'next'], ['a.again', 'next'], ['next.ok', 'done']]);
    await spawned(host, 'a');
    const h = host as unknown as { snapshotNode(...a: unknown[]): Promise<unknown> };
    const real = h.snapshotNode;
    h.snapshotNode = async () => {
      h.snapshotNode = real;
      finish(host, 'a');
      await over(host, 'a');
      return null;
    };
    await expect(recover(host, 'a', 'complete', { port: 'again' })).rejects.toThrow(/a went on by itself meanwhile: iteration 1 is no longer running/);
    expect(completions(host, 'a')).toMatchObject([{ verdicts: ['done'] }]);
    expect(readEvents(host.paths.eventsFile).filter((x) => x.t === 'override')).toEqual([]);
    fs.writeFileSync(path.join(host.paths.repo, 'go'), '');
    await over(host, 'next');
  });

  it('how it ended is kept once it was logged: a lost or damaged shell.exit does not make it another end', async () => {
    for (const exit of [null, 'junk\n', '']) {
      for (const restart of [false, true]) {
        const at = `${JSON.stringify(exit)}, restart ${restart}`;
        const c = await run(bench('true'));
        await held(c.host);
        const file = path.join(c.host.paths.iterDir('bench', 1), 'shell.exit');
        if (exit === null) fs.renameSync(file, `${file}.aside`);
        else fs.writeFileSync(file, exit);
        fs.writeFileSync(resultOf(c.host), JSON.stringify(PASS));
        if (restart) c.host.dispose();
        const host = restart ? c.open() : c.host;
        expect(host.core.node('bench').shellExit, at).toEqual({ exitCode: 0, timedOut: false });
        await recover(host, 'bench', 'clear', {});
        await over(host, 'good');
        expect(completions(host), at).toMatchObject([{ verdicts: ['pass'], data: { ms: '12.4' } }]);
        expect(ended(host), at).toHaveLength(1);
      }
    }
  }, 30_000);

  it('without a status, or with one that says nothing, it was killed', async () => {
    const a = await run(bench(`${say(PASS)}; kill -9 $PPID; sleep 30`)); // the one who would have recorded it
    const b = await run(bench(`${say(PASS)}; echo junk > "$WF_NODE_ITER_DIR/shell.exit"`));
    for (const { host } of [a, b]) {
      await over(host, 'broken');
      expect(ended(host)).toMatchObject([{ timed_out: false }]);
      expect(completions(host)).toMatchObject([{ verdicts: ['fail'], data: {}, summary: 'exit killed' }]);
    }
    expect(groupAlive(shellPid(a.host, 'bench'))).toBe(false);
  }, 20_000);

  it('what the engine itself was started with is no data of the run', async () => {
    const stale = { WF_DATA_BENCH_MS: 'stale', WF_DATA_OTHER_X: 'stale', WF_RESULT_FILE: '/stale' };
    const show = 'echo "${WF_DATA_BENCH_MS-unset} ${WF_DATA_OTHER_X-unset} ${WF_RESULT_FILE-unset}"';
    Object.assign(process.env, stale);
    try {
      for (const [cmd, o, next, first] of [
        ['exit 3', {}, 'broken', 'unset'],
        ['sleep 30', { timeout_sec: 1 }, 'broken', 'unset'],
        [say({ verdict: 'pass' }), {}, 'good', 'unset'], // `ms` may be left out
        [say(PASS), {}, 'good', '12.4'],
      ] as const) {
        const { host } = await setup([bench(`${show}; ${cmd}`, o), sh('good', { cmd: show }), sh('bad', { cmd: 'true' }), sh('broken', { cmd: show })], ROUTES);
        await over(host, next);
        expect(log(host, next), cmd).toBe(`${first} unset unset\n`);
        expect(log(host, 'bench').split('\n')[0], cmd).toBe(`unset unset ${resultOf(host)}`);
      }
    } finally {
      for (const k of Object.keys(stale)) delete process.env[k];
    }
  }, 20_000);

  it('a loop that starts it anew takes the hold of its last round away at once', async () => {
    const c = await setup(
      [
        sh('prep', { cmd: 'while [ -e go ] && [ ! -e on ]; do sleep 0.05; done' }),
        bench(`test ! -e on || ${say(PASS)}`, { verdicts: ['pass'] }),
        sh('check', { cmd: 'while [ ! -e go ]; do sleep 0.05; done; test -e on' }),
      ],
      [['start.out', 'prep'], ['prep.ok', 'bench'], ['prep.ok', 'check'], ['bench.pass', 'done'], ['check.ok', 'done'], ['check.fail', 'prep', { loop: true, max_traversals: 3 }]],
    );
    await held(c.host);
    expect(c.host.core.derived()).toMatchObject({ waitingOnYou: 1 });
    fs.writeFileSync(path.join(c.repo, 'go'), '');
    await until(c.host, 'the next round', () => c.host.core.node('prep').iter === 2 && c.host.core.node('prep').shell === 'started');
    for (const h of [c.host, c.open()]) {
      expect(holds(h, 'bench')).toEqual([]);
      expect(h.core.derived()).toEqual({ state: 'running', waitingOnYou: 0 });
      expect(needsAttention(view(h, 'bench'))).toBe(false);
    }
    fs.writeFileSync(path.join(c.repo, 'on'), '');
    await over(c.host, 'bench', 2);
    expect(completions(c.host)).toMatchObject([{ iter: 2, verdicts: ['pass'] }]);
  }, 20_000);

  it('a finished command whose verdict is `quiet` waits for nobody', async () => {
    const { host } = await setup([bench(say({ verdict: 'quiet' }), { verdicts: ['quiet'] }), sh('next', { cmd: 'while [ ! -e go ]; do sleep 0.05; done' })], [['start.out', 'bench'], ['bench.quiet', 'next'], ['next.ok', 'done']]);
    await over(host, 'bench');
    const n = view(host, 'bench');
    expect(n).toMatchObject({ status: 'quiet', finished_at: expect.any(String) });
    expect(needsAttention(n)).toBe(false);
    expect(needsAttention({ ...n, holds: [{ id: 'x', seq: 1, reason: 'unconnected_port', detail: '' }] })).toBe(true);
    expect(needsAttention({ ...n, type: 'agent', finished_at: null })).toBe(true); // an agent that has gone quiet
    fs.writeFileSync(path.join(host.paths.repo, 'go'), '');
    await over(host, 'next');
  });

  it('the next step is told its summary with the results that started it, but never one of a command that failed', async () => {
    const reports = (b: object) =>
      setup([b, ...['good', 'bad', 'broken'].map((id) => ({ id, type: 'report', template: '{{arrivals}}' }))], [['start.out', 'bench'], ['bench.pass', 'good'], ['bench.regress', 'bad'], ['bench.fail', 'broken'], ['good.out', 'done'], ['bad.out', 'done'], ['broken.out', 'done']]);
    const told = async (h: Host, id: string) => (await over(h, id), fs.readFileSync(path.join(h.paths.iterDir(id, 1), 'report.md'), 'utf8'));
    const head = (h: Host, port: string) => `- **bench** (iter 1) → ${port}\n  - log: ${path.join(h.paths.iterDir('bench', 1), 'shell.log')}`;

    const a = await reports(bench(say(PASS)));
    expect(await told(a.host, 'good')).toBe(`${head(a.host, 'pass')}\n    summary:\n    fast`);
    // From the log: the same for another engine, and whatever becomes of the file.
    fs.writeFileSync(resultOf(a.host), JSON.stringify({ ...PASS, summary: 'LEAK' }));
    const again = a.open();
    expect(formatArrivals(again.core, again.paths, again.core.node('good').arrivals)).toBe(`${head(again, 'pass')}\n    summary:\n    fast`);

    const long = await reports(bench(say({ verdict: 'regress', summary: `one\ntwo ${'é'.repeat(3000)}` })));
    const text = await told(long.host, 'bad');
    expect(text).toMatch(/\n {4}summary:\n {4}one\n {4}two é+\n {4}… \(truncated; full text: .*shell-result\.json\)$/);
    expect(Buffer.byteLength(/one[^]*é/.exec(text)![0].replace('\n    ', '\n'))).toBeLessThanOrEqual(2000);

    const LEAK = say({ ...PASS, summary: 'LEAK' });
    for (const b of [bench(`${LEAK}; exit 3`), bench(`${LEAK}; sleep 30`, { timeout_sec: 1 }), bench(LEAK, { result_mode: 'exit_code' })]) {
      const { host } = await reports(b);
      const port = (b as { result_mode?: string }).result_mode === 'exit_code' ? 'ok' : 'fail';
      if (port === 'ok') {
        await over(host, 'bench');
        expect(formatArrivals(host.core, host.paths, [{ from: 'bench', iter: 1, verdicts: ['ok'], port: 'ok' } as never])).toBe(head(host, 'ok'));
      } else expect(await told(host, 'broken')).toBe(head(host, port));
    }

    for (const [port, id] of [['regress', 'bad'], ['fail', 'broken']] as const) {
      const { host } = await reports(bench('true')); // completed by hand: what the file says by then was not used
      await held(host);
      fs.writeFileSync(resultOf(host), JSON.stringify({ ...PASS, summary: 'LEAK' }));
      await recover(host, 'bench', 'complete', { port });
      expect(await told(host, id)).toBe(head(host, port));
    }
  }, 30_000);

  it('data that was not reported is `(none)`, also under a name that every object has', async () => {
    const { host } = await setup([bench(say(PASS)), sh('good', { cmd: 'echo "{{nodes.bench.data.constructor}} {{nodes.bench.data.ms}}"' }), sh('bad', { cmd: 'true' }), sh('broken', { cmd: 'true' })], ROUTES);
    await over(host, 'good');
    expect(log(host, 'good')).toBe('(none) 12.4\n');
  });
});
