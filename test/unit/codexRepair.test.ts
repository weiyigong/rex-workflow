/**
 * Regression tests for the problems independent verifiers found in the fixes of the review findings
 * (repair lane): the idle nudge into an attached pane, codex startup gates
 * reported with an id, and Retry / Restart of a completed node whose output already went downstream.
 * They drive a real RunHost over temp git repos against an in-memory Rex stand-in (no Rex server, no
 * daemon, no real agents).
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentDefinition } from '../../src/schema/agents.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { type HostOptions, RunHost, createRun } from '../../src/engine/reconciler.ts';

/** Process inspection stand-in: these tests never need `ps` / `lsof`. */
const NO_PROCS: NonNullable<HostOptions['procs']> = { snapshot: async () => new Map(), openFiles: async () => [] };
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-repair-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_FAKE_AGENT;
  process.env.CODEX_HOME = path.join(tmp, 'codex-home');
  process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(tmp, 'agy-data');
});

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Pane {
  label: string;
  argv: string[];
  fg: { pid: number; name: string } | null;
  records: ProgramRecord[];
}

/** In-memory Rex: panes with a scripted foreground process and OSC 7501 records. */
class FakeRex {
  server = undefined;
  panes = new Map<string, Pane>();
  sent: { block: string; text: string }[] = [];
  /** Called on every status query (a test changes the pane under the engine's feet). */
  onStatus: ((block: string) => void) | null = null;
  agentName = 'claude';
  private n = 0;
  private pid = 70000;

  addPane(label: string, fg: { pid: number; name: string } | null, records: ProgramRecord[] = []): string {
    const id = `blk-${++this.n}`;
    this.panes.set(id, { label, argv: [], fg, records });
    return id;
  }
  idle(pid: number, name = this.agentName): ProgramRecord[] {
    return [{ state: 'idle', updated_at: new Date().toISOString(), owner: { pid, name } }];
  }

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
    return { foreground: this.panes.get(b)?.fg ?? null };
  }
  async programStatus(b: string) {
    this.onStatus?.(b);
    return this.panes.get(b)?.records ?? [];
  }
  async sendSubmit(block: string, text: string) {
    this.sent.push({ block, text });
  }
  async newWindow(_session: string, o: { layout: LayoutNode }) {
    const leaves: { label: string; options: { command: string[] } }[] = [];
    const walk = (l: LayoutNode): void => {
      if ('block' in l) leaves.push(l.block as never);
      else (walk(l.split.before), walk(l.split.after));
    };
    walk(o.layout);
    const ids = leaves.map((leaf) => {
      const pid = ++this.pid;
      const id = this.addPane(leaf.label, { pid, name: this.agentName }, this.idle(pid));
      this.panes.get(id)!.argv = leaf.options.command;
      return id;
    });
    return { block_ids: ids, window_id: 'w1' };
  }
  async listBlocks() {
    return [...this.panes.entries()].map(([block_id, p]) => ({ block_id, label: p.label }));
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

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const AGENTS: Record<string, AgentDefinition> = {
  claude: AgentDefinitionSchema.parse({ provider: 'claude' }),
  codex: AgentDefinitionSchema.parse({ provider: 'codex' }),
  agy: AgentDefinitionSchema.parse({ provider: 'agy' }),
};

let seq = 0;
async function setup(raw: object, o: { bindings?: Record<string, string>; rex?: FakeRex; timing?: object } = {}) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const runId = `r-repair-${seq}`;
  const workflow = WorkflowSchema.parse(raw);
  const rex = o.rex ?? new FakeRex();
  await createRun({ repo, runId, workflow, agents: AGENTS, source: null, input: 'build the widget', params: {}, bindings: o.bindings ?? {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0, ...o.timing }, procs: NO_PROCS });
  return { repo, host, rex };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(host: RunHost, what: string, pred: () => boolean, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  const busy = () => (host as unknown as { running: boolean }).running;
  while (!pred() || busy()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify([...host.core.state.holds.values()])}`);
    if (!busy()) await host.kick();
    await sleep(30);
  }
}

/** A few passes with nothing expected to change. */
async function settle(host: RunHost, passes = 4): Promise<void> {
  for (let i = 0; i < passes; i++) {
    await host.kick();
    await sleep(20);
  }
}

/** What `rex-wf done` writes (result.json against this iteration's input.json). */
function finish(host: RunHost, node: string, iter: number, o: { verdicts?: string[]; status?: 'ok' | 'error'; session?: string | null } = {}): void {
  const dir = host.paths.iterDir(node, iter);
  const input = JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8')) as { ticket: string; generation: number };
  const result = {
    ticket: input.ticket,
    generation: input.generation,
    status: o.status ?? 'ok',
    verdicts: o.status === 'error' ? [] : (o.verdicts ?? ['done']),
    data: {},
    summary: 'finished',
    error: o.status === 'error' ? 'gave up' : null,
    session_id: o.session ?? null,
    brief_sha: null,
    output_path: null,
    artifacts: [],
    completed_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
}

const holdsOf = (host: RunHost, node: string) => [...host.core.state.holds.values()].filter((h) => h.node === node);
const active = (host: RunHost, id: string) => host.core.node(id).phase === 'active';
const pointers = (rex: FakeRex, block: string) => rex.sent.filter((s) => s.block === block && s.text.startsWith('[rex-wf '));

function attachFlow(provider = 'claude') {
  return {
    version: 1,
    name: 'attach',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'helper', type: 'agent', agent: provider, target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'helper' },
      { from: 'helper.done', to: 'done' },
    ],
  };
}


const nudges = (rex: FakeRex, block: string) => rex.sent.filter((s) => s.block === block && s.text.includes('rex-wf done'));

/** Delivered into an attached claude pane (pid 4501, idle), with a short nudge delay. */
async function deliveredAttach(nudgeAfterMs = 50) {
  const rex = new FakeRex();
  const block = rex.addPane('mine', { pid: 4501, name: 'claude' }, rex.idle(4501));
  const { host } = await setup(attachFlow(), { rex, bindings: { helper: block }, timing: { nudgeAfterMs } });
  await until(host, 'delivered', () => host.core.node('helper').send === 'done');
  return { rex, block, host, sentBefore: rex.sent.length };
}

/** `n` passes, each one polling the agents (normally at most every 1.5 s). */
async function passes(host: RunHost, n: number, ms: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    (host as unknown as { lastPoll: number }).lastPoll = 0;
    await host.kick();
    await sleep(ms);
  }
}

describe('repair: the idle nudge into an attached pane needs the same positive signal as the task', () => {
  it('control: the agent itself reporting idle is nudged once', async () => {
    const { rex, block, host, sentBefore } = await deliveredAttach();
    await until(host, 'nudged', () => host.core.node('helper').nudged);
    expect(nudges(rex, block)).toHaveLength(1);
    expect(rex.sent.length).toBe(sentBefore + 1);
  });

  it('never types the nudge into a non-agent foreground (the agent opened $EDITOR), even with its idle record still there', async () => {
    const { rex, block, host, sentBefore } = await deliveredAttach();
    rex.panes.get(block)!.fg = { pid: 4502, name: 'vim' }; // claude's old idle record stays
    await passes(host, 12, 40);
    expect(rex.sent.slice(sentBefore)).toEqual([]);
    expect(host.core.node('helper').nudged).toBeFalsy();
    expect(holdsOf(host, 'helper')).toHaveLength(0);
    // The agent is back in the foreground and idle: now it is nudged.
    rex.panes.get(block)!.fg = { pid: 4501, name: 'claude' };
    await until(host, 'nudged', () => nudges(rex, block).length === 1);
  });

  it('an idle record of another agent process is not a signal from the foreground one', async () => {
    const { rex, block, host, sentBefore } = await deliveredAttach();
    rex.panes.get(block)!.fg = { pid: 4503, name: 'claude' }; // a new claude, still silent; the old record stays
    await passes(host, 12, 40);
    expect(rex.sent.slice(sentBefore)).toEqual([]);
  });

  it('re-reads the foreground right before typing the nudge', async () => {
    const { rex, block, host, sentBefore } = await deliveredAttach(150);
    const live = () => (host as unknown as { live: Map<string, { idleSince: number | null }> }).live.get('helper');
    for (let i = 0; i < 50 && live()?.idleSince == null; i++) await passes(host, 1, 20); // the agent is seen idle
    expect(live()?.idleSince).not.toBeNull();
    await sleep(300); // long enough for a nudge on the next poll
    // That poll's status check still sees claude idle, but right after it an editor takes the pane over.
    rex.onStatus = (b) => {
      rex.panes.get(b)!.fg = { pid: 4504, name: 'vim' };
      rex.onStatus = null;
    };
    for (let i = 0; i < 50 && rex.onStatus; i++) await passes(host, 1, 20);
    expect(rex.onStatus).toBeNull();
    await passes(host, 6, 40);
    expect(rex.sent.slice(sentBefore)).toEqual([]);
  });
});

describe('repair: a codex startup gate reported as a blocked record with an id is never typed into', () => {
  const gated = (pid: number) => [
    { state: 'idle', updated_at: 'x', owner: { pid, name: 'codex' } },
    { id: 'startup/trust', state: 'blocked', kind: 'trust', msg: 'Trust this folder?', updated_at: 'x', owner: { pid, name: 'codex' } },
  ];

  it('the task waits (no hold a human could Clear into the prompt) and goes in once the gate is gone', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4601, name: 'codex' }, gated(4601));
    const { host } = await setup(attachFlow('codex'), { rex, bindings: { helper: block } });
    await settle(host, 6);
    expect(pointers(rex, block)).toHaveLength(0);
    expect(holdsOf(host, 'helper')).toHaveLength(0);
    rex.panes.get(block)!.records = gated(4601).slice(0, 1);
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
  });

  it('a gate raised after delivery stops the nudge', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4602, name: 'codex' }, rex.idle(4602, 'codex'));
    const { host } = await setup(attachFlow('codex'), { rex, bindings: { helper: block }, timing: { nudgeAfterMs: 50 } });
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    const before = rex.sent.length;
    rex.panes.get(block)!.records = gated(4602);
    await passes(host, 12, 40);
    expect(rex.sent.slice(before)).toEqual([]);
  });
});

describe('repair: Retry / Restart refuse a completed node whose output already went downstream', () => {
  const flow = (verdicts: string[]) => ({
    version: 1,
    name: 'down',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: 'claude', pack: false, prompt: 'T', verdicts },
      { id: 'review', type: 'gate' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.a', to: 'review' },
      { from: 'review.approve', to: 'done' },
    ],
  });

  it('a clean completion held only by base_moved points to Re-integrate', async () => {
    const { host, repo } = await setup(flow(['a']));
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'moved\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-qm', 'moved');
    finish(host, 'worker', 1, { verdicts: ['a'] });
    await until(host, 'base_moved on worker', () => holdsOf(host, 'worker').some((h) => h.reason === 'base_moved'));
    expect(host.core.node('worker').phase).toBe('done');
    await expect(recover(host, 'worker', 'retry', {})).rejects.toThrow(/already completed.*went downstream.*Re-integrate/);
    await expect(recover(host, 'worker', 'restart', {})).rejects.toThrow(/already completed.*Re-integrate/);
    await settle(host);
    expect(host.core.node('worker').iter).toBe(1);
  });

  it('an unconnected port does not make a completion re-runnable when another of its ports fired', async () => {
    const { host } = await setup(flow(['a', 'b']));
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    finish(host, 'worker', 1, { verdicts: ['a', 'b'] });
    await until(host, 'unconnected hold', () => holdsOf(host, 'worker').some((h) => h.reason === 'unconnected_port'));
    await expect(recover(host, 'worker', 'retry', {})).rejects.toThrow(/already completed.*went downstream/);
    await settle(host);
    expect(host.core.node('worker').iter).toBe(1);
  });

  it('control: a completion routing stopped entirely (only an unconnected port fired) is retried', async () => {
    const { host } = await setup(flow(['a', 'b']));
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    finish(host, 'worker', 1, { verdicts: ['b'] });
    await until(host, 'unconnected hold', () => holdsOf(host, 'worker').some((h) => h.reason === 'unconnected_port'));
    await recover(host, 'worker', 'retry', {});
    await until(host, 'round 2', () => host.core.node('worker').iter === 2);
    expect(host.core.node('review').arrivals).toHaveLength(0);
  });
});

describe('Resume while the agents are being polled', () => {
  it('never judges the closed pane again while its replacement is starting', async () => {
    const { host, rex } = await setup({
      version: 1, name: 'resume-poll', agents: {},
      nodes: [{ id: 'start', type: 'start' }, { id: 'worker', type: 'agent', agent: 'claude', workspace: 'scratch', prompt: 'work' }, { id: 'done', type: 'end', outcome: 'completed' }],
      edges: [{ from: 'start.out', to: 'worker' }, { from: 'worker.done', to: 'done' }],
    });
    const poll = async () => {
      (host as unknown as { lastPoll: number }).lastPoll = 0;
      await host.kick();
    };
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    rex.panes.clear();
    await poll();
    expect([...host.core.state.holds.values()].map((h) => h.reason)).toEqual(['dead_agent']);

    let open!: () => void;
    const starting = new Promise<void>((r) => (open = r));
    const newWindow = rex.newWindow.bind(rex);
    rex.newWindow = async (s, o) => (await starting, newWindow(s, o));
    const resumed = recover(host, 'worker', 'resume', {});
    for (let i = 0; i < 100 && host.core.node('worker').spawn !== 'intent'; i++) await sleep(5);
    await poll();
    open();
    await resumed;
    await poll();
    expect([...host.core.state.holds.values()]).toEqual([]);
    expect(host.snapshot().nodes.find((n) => n.id === 'worker')!.status).not.toBe('needs you');
    host.dispose();
  });
});
