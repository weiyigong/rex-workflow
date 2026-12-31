/**
 * Regression tests for the cross-lane glue of the codex review fixes: run-id reservation in createRun,
 * single-flight Rex session creation (RunHost.ready), host disposal, node_reactivate without inputs,
 * copy_untracked kept out of context packs, attach delivery-safety holds in the recover menu, the
 * editor's role → cwd default, and shell env references checked by the workflow validator.
 *
 * Everything runs against temp repos, a temp REX_WF_STATE_DIR and in-memory Rex doubles: no Rex
 * server, no daemon process, no real agents.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp, unconfirmedPid } from '../../src/canvas/app.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { palette, statusStyle } from '../../src/canvas/renderer.ts';
import { Term } from '../../src/canvas/term.ts';
import { RunCore } from '../../src/engine/core.ts';
import { startedAtOf } from '../../src/engine/eventLog.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { findRunRepo, readRunsIndex } from '../../src/engine/runsIndex.ts';
import { type AgentDefinition, AgentDefinitionSchema } from '../../src/schema/agents.ts';
import type { NewEvent, RunEvent } from '../../src/schema/events.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { loadTemplate } from '../helpers.ts';

vi.mock('../../src/engine/ipcClient.ts', async (orig) => ({ ...(await orig<typeof import('../../src/engine/ipcClient.ts')>()), connectDaemon: vi.fn() }));

const saved = { ...process.env };
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // Any accidental Rex call fails instead of reaching a real server.
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
  delete process.env.REX_WF_FAKE_AGENT;
  delete process.env.REX_WF_RUN_REPO;
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  delete process.env.GIT_WORK_TREE;
});
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

const tmpDirs: string[] = [];
function tmp(prefix = 'rexwf-glue-'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
beforeEach(() => {
  process.env.REX_WF_STATE_DIR = tmp('rexwf-glue-state-');
});
afterEach(() => {
  delete process.env.REX_WF_STATE_DIR;
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(files: Record<string, string> = { 'a.txt': 'a\n' }): string {
  const repo = path.join(tmp('rexwf-glue-repo-'), 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), body);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

const base = { agents: {}, source: null, input: '', params: {}, bindings: {} };

// ─────────────────────────────────────────────────────── [B-infra P1] createRun reserves the run id

describe('createRun reserves the run id atomically (reserveRunId)', () => {
  it('refuses an id already used by another repo and leaves that repo untouched', async () => {
    const a = makeRepo();
    const b = makeRepo();
    await createRun({ ...base, workflow: loadTemplate('solo'), repo: a, runId: 'demo', worktreesRoot: tmp() });
    await expect(createRun({ ...base, workflow: loadTemplate('solo'), repo: b, runId: 'demo', worktreesRoot: tmp() })).rejects.toThrow(/already used by/);
    expect(fs.existsSync(path.join(b, '.rex-wf', 'runs', 'demo'))).toBe(false);
    expect(readRunsIndex().demo!.repo).toBe(a);
    expect(findRunRepo('demo', b)).toBe(a);
  }, 20_000);

  it('refuses a second run with the same id in the same repo', async () => {
    const a = makeRepo();
    await createRun({ ...base, workflow: loadTemplate('solo'), repo: a, runId: 'demo', worktreesRoot: tmp() });
    await expect(createRun({ ...base, workflow: loadTemplate('solo'), repo: a, runId: 'demo', worktreesRoot: tmp() })).rejects.toThrow(/already exists/);
  }, 20_000);

  it('a createRun that fails half-way releases the id (no orphan folder, no index entry)', async () => {
    const notGit = tmp('rexwf-glue-nogit-'); // headSha fails: not a git repository
    await expect(createRun({ ...base, workflow: loadTemplate('solo'), repo: notGit, runId: 'half', worktreesRoot: tmp() })).rejects.toThrow();
    expect(fs.existsSync(path.join(notGit, '.rex-wf', 'runs', 'half'))).toBe(false);
    expect(readRunsIndex().half).toBeUndefined();
    // The id is free again.
    const repo = makeRepo();
    await createRun({ ...base, workflow: loadTemplate('solo'), repo, runId: 'half', worktreesRoot: tmp() });
    expect(readRunsIndex().half!.repo).toBe(repo);
  }, 20_000);

  it('runs.json, the log, the snapshot and the caller are told one and the same start, however long the creation takes', async () => {
    const repo = makeRepo();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-01-01T00:00:00.000Z') });
    try {
      // Read once the id is reserved, before run_started is logged.
      const slow = { get base() { return void vi.setSystemTime(Date.now() + 54); } };
      const made = await createRun({ ...base, workflow: loadTemplate('solo'), repo, runId: 'demo', worktreesRoot: tmp(), expect: slow });
      expect(Date.now()).toBeGreaterThan(Date.parse(made.started_at));
      const host = RunHost.open(repo, 'demo', { rex: sessionRex(() => Promise.reject(new Error('unused'))).rex });
      const seen = host.snapshot().started_at;
      host.dispose();
      expect([readRunsIndex().demo!.started_at, startedAtOf(made.paths.eventsFile), seen]).toEqual([made.started_at, made.started_at, made.started_at]);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});

// ─────────────────────────────────────────── [B-infra P2/P3] RunHost.ready() single-flight, dispose()

/** A Rex double whose createSession is controlled by the test; every other call is harmless. */
function sessionRex(create: () => Promise<{ session_id: string; block_ids: string[]; window_id: string }>) {
  let calls = 0;
  const rex = {
    server: undefined,
    createSession: async () => {
      calls++;
      return create();
    },
    sessionExists: async () => true,
    blockExists: async () => true,
    process: async () => ({ foreground: null }),
    programStatus: async () => [],
  };
  return { rex: rex as unknown as RexClient, calls: () => calls };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

let hostSeq = 0;
async function pausedHost(rex: RexClient): Promise<RunHost> {
  const repo = makeRepo();
  const runId = `r-host-${++hostSeq}`;
  await createRun({ ...base, workflow: loadTemplate('solo'), repo, runId, worktreesRoot: tmp() });
  const host = RunHost.open(repo, runId, { rex });
  host.pause(); // nothing gets scheduled: a pass only creates the session
  return host;
}

describe('RunHost session creation and disposal', () => {
  it('ready() and concurrent passes share one createSession call', async () => {
    const d = deferred<{ session_id: string; block_ids: string[]; window_id: string }>();
    const { rex, calls } = sessionRex(() => d.promise);
    const host = await pausedHost(rex);
    const kicked = host.kick();
    const r1 = host.ready();
    const r2 = host.ready();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls()).toBe(1);
    d.resolve({ session_id: 'sess-1', block_ids: ['canvas'], window_id: 'w' });
    await Promise.all([r1, r2, kicked]);
    expect(calls()).toBe(1);
    expect(host.core.state.rexSession).toBe('sess-1');
    expect(readRunsIndex()[host.runId]!.rex_session).toBe('sess-1');
    host.dispose();
  }, 20_000);

  it('ready() rejects with the Rex error, and a later call tries again', async () => {
    let fail = true;
    const { rex, calls } = sessionRex(async () => {
      if (fail) throw new Error('rex refused: no server');
      return { session_id: 'sess-2', block_ids: ['canvas'], window_id: 'w' };
    });
    const host = await pausedHost(rex);
    await expect(host.ready()).rejects.toThrow(/rex refused/);
    fail = false;
    await host.ready();
    expect(calls()).toBe(2);
    expect(host.core.state.rexSession).toBe('sess-2');
    host.dispose();
  }, 20_000);

  it('dispose() closes the event log (deferred while a pass runs); later kicks and emits do nothing / refuse', async () => {
    const d = deferred<{ session_id: string; block_ids: string[]; window_id: string }>();
    const { rex } = sessionRex(() => d.promise);
    const host = await pausedHost(rex);
    const kicked = host.kick();
    await new Promise((r) => setTimeout(r, 20));
    host.dispose(); // a pass is waiting on createSession: the log must stay open for its events
    d.resolve({ session_id: 'sess-3', block_ids: ['canvas'], window_id: 'w' });
    await kicked;
    const events = fs.readFileSync(host.paths.eventsFile, 'utf8');
    expect(events).toContain('"rex_session"');
    // Closed now: an append never writes through a stale (possibly reused) descriptor.
    expect(() => host.emit({ t: 'run_resumed' })).toThrow(/closed/);
    const before = fs.readFileSync(host.paths.eventsFile, 'utf8');
    await host.kick();
    expect(fs.readFileSync(host.paths.eventsFile, 'utf8')).toBe(before);
  }, 20_000);
});

// ───────────────────────────────────────────── [A2] node_reactivate never activates out of nothing

describe('core: node_reactivate without inputs', () => {
  function core() {
    const wf = loadTemplate('solo');
    const c = new RunCore(wf);
    let clock = 0;
    const emit = (e: NewEvent) => c.apply({ ...e, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString() } as RunEvent);
    emit({
      t: 'run_started',
      run_id: 'r1',
      workflow_name: wf.name,
      repo: '/repo',
      base_branch: 'main',
      base_sha: 'base000',
      input: 'x',
      params: {},
      bindings: {},
      rex_session: null,
      worktrees_root: '/wt',
      workflow_sha256: 'x',
      bin: '/bin/rex-wf',
    });
    return { c, emit, wf };
  }

  it('ignores a reactivate of a node that never ran (no arrivals, no history)', () => {
    const { c, emit, wf } = core();
    const never = wf.nodes.find((n) => n.type === 'shell')!.id; // 'integrate'
    expect(c.node(never).history.length).toBe(0);
    emit({ t: 'node_reactivate', node: never, reason: 'retry' });
    expect(c.node(never).pending).toEqual([]);
    expect(c.node(never).phase).toBe('idle');
    expect(c.readyNodes()).not.toContain(never);
  });

  it('still re-queues a node that ran, with its own arrivals', () => {
    const { c, emit } = core();
    const first = 'worker';
    for (let i = 0; i < 5 && c.node(first).phase !== 'active'; i++) for (const id of c.schedule().activate) emit(c.activationEvent(id));
    expect(c.node(first).phase).toBe('active');
    const arrivals = c.node(first).arrivals;
    expect(arrivals.length).toBeGreaterThan(0);
    emit({ t: 'node_reactivate', node: first, reason: 'retry' });
    expect(c.node(first).phase).toBe('idle');
    expect(c.node(first).pending).toEqual(arrivals);
    expect(c.readyNodes()).toContain(first);
  });
});

// ─────────────────────────────────────────── [C-schema] copy_untracked never reaches a context pack

describe('agent context pack excludes copy_untracked paths', () => {
  it('a tracked instruction file overwritten by copy_untracked is not bridged into the prompt', async () => {
    const repo = makeRepo({ 'a.txt': 'a\n', 'GEMINI.md': 'TRACKED-RULE\n' });
    fs.writeFileSync(path.join(repo, 'GEMINI.md'), 'LOCAL-SECRET\n'); // local copy, copied into the worktree
    const workflow = WorkflowSchema.parse({
      version: 1,
      name: 'pack',
      workspace_setup: { copy_untracked: ['GEMINI.md'] },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'worker', type: 'agent', agent: 'claude', prompt: 'Do {{run.input}}' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'worker' },
        { from: 'worker.done', to: 'done' },
      ],
    });
    const agents: Record<string, AgentDefinition> = { claude: AgentDefinitionSchema.parse({ provider: 'claude' }) };
    await createRun({ ...base, agents, workflow, repo, runId: 'r-pack', worktreesRoot: tmp(), input: 'the thing' });
    let pid = 80000;
    const rex = {
      server: undefined,
      createSession: async () => ({ session_id: 's', block_ids: ['canvas'], window_id: 'w0' }),
      sessionExists: async () => true,
      blockExists: async () => true,
      process: async () => ({ foreground: { pid, name: 'claude' } }),
      programStatus: async () => [],
      newWindow: async () => ({ block_ids: [`blk-${++pid}`], window_id: 'w1' }),
      sendSubmit: async () => undefined,
      listBlocks: async () => [],
      view: async () => ({ windows: [] }),
      moveWindowFirst: async () => undefined,
      closeBlock: async () => undefined,
    };
    const host = RunHost.open(repo, 'r-pack', { rex: rex as unknown as RexClient });
    const prompt = path.join(host.paths.iterDir('worker', 1), 'prompt.md');
    const t0 = Date.now();
    while (!fs.existsSync(prompt) && Date.now() - t0 < 15_000) {
      await host.kick();
      await new Promise((r) => setTimeout(r, 30));
    }
    host.dispose();
    const text = fs.readFileSync(prompt, 'utf8');
    expect(fs.readFileSync(path.join(host.checkoutOf(host.core.def('worker') as never)!, 'GEMINI.md'), 'utf8')).toBe('LOCAL-SECRET\n');
    expect(text).toContain('the thing');
    expect(text).not.toContain('LOCAL-SECRET');
  }, 30_000);
});

// ─────────────────────────────────── [A2] recover menu: Clear on a delivery-safety hold delivers

function snap(nodes: Partial<NodeView>[]): RunSnapshot {
  return {
    run_id: 'r1',
    repo: '/repo',
    workflow: 'wf',
    state: 'running',
    detail: '',
    rex_session: null,
    canvas_block: null,
    started_at: null,
    workflow_changed: false,
    nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'needs you', iter: 1, label: n.id ?? 'x', ...n }) as NodeView),
    edges: [],
    holds: [],
    overrides: [],
    generation: 1,
  } as RunSnapshot;
}

function canvas() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const a = new CanvasApp('r1') as any;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: () => true, off() {} } as unknown as NodeJS.WriteStream);
  a.ipc = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { ok: true };
    },
    close() {},
  };
  a.scr.resize(100, 30);
  const menu = (n: Partial<NodeView>) => {
    a.mode = { kind: 'normal' };
    a.update(snap([{ id: 'helper', ...n }]));
    a.view.selected = 'helper';
    a.recoverMenu();
    return a.mode.items as { label: string; run: () => Promise<void> }[];
  };
  return { calls, menu };
}

describe('recover menu on attach delivery-safety holds', () => {
  const unconfirmed = { id: 'helper:1:startup_timeout:unconfirmed@blk-7/4242', reason: 'startup_timeout', detail: '' };

  it('parses the pid out of the hold id only for delivery-safety holds', () => {
    expect(unconfirmedPid(unconfirmed.id)).toBe(4242);
    expect(unconfirmedPid('helper:1:missing_attach:unconfirmed@blk-7/17')).toBe(17);
    expect(unconfirmedPid('helper:1:startup_timeout')).toBeNull();
  });

  it('labels Clear as delivering into that pid, and clears exactly that hold', async () => {
    const { calls, menu } = canvas();
    const items = menu({ slot: 'main', holds: [unconfirmed] });
    expect(items.map((i) => i.label)).toEqual(['Rebind slot "main" to another pane…', 'Deliver anyway into this process (pid 4242)']);
    await items[1]!.run();
    expect(calls).toEqual([{ method: 'recover', params: { run_id: 'r1', expected_repo: '/repo', expected_started_at: '', node: 'helper', action: 'clear', port: undefined, expected_iter: 1, expected_holds: [], hold: unconfirmed.id } }]);
  });

  it('next to such a hold, a plain Clear names its own hold and never doubles as consent', async () => {
    const { calls, menu } = canvas();
    const other = { id: 'helper:1:no_done_after_nudge', reason: 'no_done_after_nudge', detail: '' };
    const items = menu({ slot: 'main', holds: [unconfirmed, other] });
    expect(items.map((i) => i.label)).toEqual(['Rebind slot "main" to another pane…', 'Deliver anyway into this process (pid 4242)', 'Clear the no_done_after_nudge hold (I fixed it)']);
    await items[2]!.run();
    expect(calls[0]!.params.hold).toBe(other.id);
  });

  it('ordinary holds keep the plain "Clear the hold" item (clears all of the node\'s holds)', async () => {
    const { calls, menu } = canvas();
    const items = menu({ type: 'shell', holds: [{ id: 'x:1:shell_unknown', reason: 'shell_unknown', detail: '' }] });
    const clear = items.find((i) => i.label === 'Clear the hold (I fixed it)')!;
    await clear.run();
    expect(calls[0]!.params).not.toHaveProperty('hold');
  });
});

// ─────────────────────────────────────────── [A1] nodes still active when a run ends render dimmed

describe('renderer: cancelled nodes of an ended run', () => {
  it("renders 'cancelled' as a dim badge, never as a green verdict", () => {
    const p = palette(true);
    expect(statusStyle({ id: 'x', status: 'cancelled', iter: 1 } as NodeView, p)).toEqual({ color: p.dim, badge: '⊘ cancelled' });
  });
});

// ───────────────────────────────────────────── [C-schema] editor: a test/land role brings its cwd

describe('editor: setting a shell role sets the cwd it requires', () => {
  it('role test → cwd integration, role land → cwd repo, in one undo step', () => {
    const file = path.join(tmp(), '.rex-wf', 'workflows', 'mine.json');
    const doc = WorkflowDoc.create(file, 'mine', { forkProviders: ['claude'] });
    doc.deleteEdge('start.out->done');
    doc.addNode('shell', { x: 100, y: 0 }, 'check');
    doc.connect('start', 'out', 'check');
    doc.connect('check', 'ok', 'done');
    doc.setNodeField('check', 'role', 'test');
    expect(doc.node('check')!.cwd).toBe('integration');
    expect(doc.validate().diagnostics.filter((d) => d.code === 'test_cwd')).toEqual([]);
    doc.undo();
    expect(doc.node('check')!.role).toBeUndefined();
    expect(doc.node('check')!.cwd).toBeUndefined();
    doc.setNodeField('check', 'cwd', 'integration');
    doc.setNodeField('check', 'role', 'land');
    expect(doc.node('check')!.cwd).toBe('repo');
  });
});

// ───────────────────────────────────── [D-editor] validator: shell env references and collisions

describe('validateWorkflow: shell env references (rex-wf validate / run)', () => {
  const wf = (cmd: string, extra: { nodes?: object[]; edges?: object[] } = {}) => ({
    version: 1,
    name: 'refs',
    agents: { claude: { provider: 'claude' } },
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'coder', type: 'agent', agent: 'claude', prompt: 'p', data_schema: { winner: { type: 'string' } } },
      { id: 'free', type: 'agent', agent: 'claude', prompt: 'p' },
      { id: 'merge', type: 'shell', cmd },
      { id: 'done', type: 'end' },
      ...(extra.nodes ?? []),
    ],
    edges: [
      { from: 'start.out', to: 'coder' },
      { from: 'coder.done', to: 'free' },
      { from: 'free.done', to: 'merge' },
      { from: 'merge.ok', to: 'done' },
      ...(extra.edges ?? []),
    ],
  });
  const codes = (r: ReturnType<typeof validateWorkflow>, code: string) => r.diagnostics.filter((d) => d.code === code);

  it('rejects a dangling $WF_REF_ / rex-wf ref / undeclared $WF_DATA_ (a hand-edited file no longer passes)', () => {
    const r = validateWorkflow(wf('git merge "$WF_REF_GONE" && rex-wf branch gone && echo $WF_DATA_CODER_LOSER'));
    expect(r.ok).toBe(false);
    expect(codes(r, 'shell_ref_unknown').map((d) => d.message)).toEqual([
      expect.stringContaining('$WF_REF_GONE'),
      expect.stringContaining('$WF_DATA_CODER_LOSER'),
      expect.stringContaining('rex-wf branch gone'),
    ]);
  });

  it('accepts existing nodes, declared data, and any data key of an agent without data_schema', () => {
    const r = validateWorkflow(wf('git merge "$WF_REF_CODER" "$(rex-wf ref coder)" && echo $WF_DATA_CODER_WINNER $WF_DATA_FREE_ANYTHING'));
    expect(codes(r, 'shell_ref_unknown')).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('flags data fields whose env names collide: a warning, an error once a command uses the name', () => {
    const extra = {
      nodes: [
        { id: 'a', type: 'agent', agent: 'claude', prompt: 'p', data_schema: { b_c: { type: 'string' } } },
        { id: 'a_b', type: 'agent', agent: 'claude', prompt: 'p', data_schema: { c: { type: 'string' } } },
      ],
      edges: [
        { from: 'coder.done', to: 'a' },
        { from: 'a.done', to: 'a_b' },
        { from: 'a_b.done', to: 'free' },
      ],
    };
    const quiet = validateWorkflow(wf('true', extra));
    expect(codes(quiet, 'data_env_collision').map((d) => [d.level, d.at])).toEqual([['warning', 'a_b']]);
    const used = validateWorkflow(wf('echo $WF_DATA_A_B_C', extra));
    expect(codes(used, 'data_env_collision').map((d) => d.level)).toEqual(['error']);
    expect(used.ok).toBe(false);
  });

  it('the canvas editor reports each dangling reference once (no duplicate merge)', () => {
    const file = path.join(tmp(), '.rex-wf', 'workflows', 'mine.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(wf('echo $WF_REF_GONE')));
    const doc = WorkflowDoc.load(file, { forkProviders: ['claude'] });
    expect(doc.validate().diagnostics.filter((d) => d.code === 'shell_ref_unknown')).toHaveLength(1);
  });
});
