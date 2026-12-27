/**
 * Phase 4a in the engine, with an in-memory Rex: where a shell step runs, that it has an agent's worktree to
 * itself, what its environment holds, and which script files a run was confirmed with.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readEvents } from '../../src/engine/eventLog.ts';
import { groupAlive, killGroup } from '../../src/engine/shellRunner.ts';
import { type ExpectedPlan, PlanDriftError, RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { type AgentDefinition, AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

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
  panes = new Map<string, { label: string; pid: number; name: string; state: ProgramRecord['state'] }>();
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
  const open = () => RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 } });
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

  it('a test step in a subfolder still tests the whole merged tree', async () => {
    const { host } = await setup([sh('t', { argv: ['pwd', '-P'], role: 'test', cwd: 'integration', subdir: 'pkg' })], line('t'), { files: { 'pkg/f': '' } });
    await over(host, 't');
    expect(log(host, 't').trim()).toBe(path.join(host.paths.integrationDir, 'pkg'));
    const e = readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 't') as { test_sha: string; test_status: string };
    expect(e.test_status).toBe('passed');
    expect(e.test_sha).toBe(git(host.paths.integrationDir, 'rev-parse', 'HEAD'));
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
    const dump = 'console.log(JSON.stringify({ a: process.argv.slice(1), e: process.env }))';
    const { host, runId, repo } = await setup([sh('s', { argv: ['node', '-e', dump, '--', '{{run.input}} $HOME; x', '{{params.p}}', '{{run.repo}}/a'], env: { MSG: 'in: {{run.input}}', EMPTY: '', P: '{{params.p}}' } })], line('s'), { params: { p: 'a "b"\n$(touch pwned)' } });
    await over(host, 's');
    const out = JSON.parse(log(host, 's')) as { a: string[]; e: Record<string, string> };
    expect(out.a).toEqual(['do it $HOME; x', 'a "b"\n$(touch pwned)', `${repo}/a`]);
    expect(out.e).toMatchObject({ MSG: 'in: do it', EMPTY: '', P: 'a "b"\n$(touch pwned)', REX_WF_RUN: runId });
    expect(out.e).not.toHaveProperty('REX_WF_SHELL_CMD');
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
    for (let i = 0; i < 400 && seen.size < 3; i++) {
      await host.kick();
      const on = mine.filter((id) => host.core.node(id).phase === 'active');
      expect(on.length).toBeLessThanOrEqual(1);
      for (const id of mine) if (!on.includes(id) && host.core.node(id).iter === 0) expect(view(host, id).status).toBe('queued');
      for (const id of on) seen.add(id);
      if (on[0] === 'b' && host.core.node('b').send === 'done') finish(host, 'b');
      if (on[0] === 's' && fs.existsSync(path.join(wt, 's')) && !fs.existsSync(path.join(wt, 'go'))) {
        await passes(host, 3);
        expect(mine.filter((id) => host.core.node(id).phase === 'active')).toEqual(['s']);
        fs.writeFileSync(path.join(wt, 'go'), '');
      }
      await sleep(20);
    }
    expect([...seen].sort()).toEqual(mine);
    await over(host, 't');
    await over(host, 's');
    expect(readEvents(host.paths.eventsFile).find((x) => x.t === 'node_completed' && x.node === 't')).toMatchObject({ verdicts: ['ok'] });
  });

  it('without a worktree yet it is held, with the reason, and the agent can still start', async () => {
    const { host } = await setup([sh('s', { cmd: 'true', cwd: 'worktree:a' }), agent('a')], [['start.out', 's'], ['s.ok', 'a'], ['s.fail', 'a'], ['a.done', 'done']]);
    await until(host, 'held', () => holds(host, 's').length > 0);
    expect(holds(host, 's')[0]).toMatchObject({ reason: 'workspace_failed', detail: expect.stringMatching(/^a has no worktree yet/) });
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

  it('a run is refused when they are not what was confirmed', async () => {
    const plan = (scripts: ExpectedPlan['scripts']) => setup(nodes, line('s'), { files, expect: { base: null, scripts } as unknown as ExpectedPlan });
    const err = await plan({ s: [{ path: 'scripts/x.sh', status: 'file', sha256: 'f'.repeat(64) }] }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(PlanDriftError);
    expect((err as Error).message).toMatch(/script scripts\/x\.sh of node "s"/);
    await expect(plan({})).rejects.toBeInstanceOf(PlanDriftError);
  });
});
