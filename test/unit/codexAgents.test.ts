/**
 * Regression tests for the agent spawn / delivery / recovery findings of the independent review
 * (lane A2). They drive a real RunHost over temp git repos against an
 * in-memory Rex stand-in (no Rex server, no daemon, no real agents).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentDefinition } from '../../src/schema/agents.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { type HostOptions, PlanDriftError, RunHost, createRun } from '../../src/engine/reconciler.ts';
import { readRunsIndex } from '../../src/engine/runsIndex.ts';
import { sha256 } from '../../src/engine/fsutil.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-agents-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_FAKE_AGENT;
  process.env.CODEX_HOME = path.join(tmp, 'codex-home');
  process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(tmp, 'agy-data');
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

/** Process inspection stand-in: these tests never need `ps` / `lsof` (a test may set `openFiles`). */
const procs: NonNullable<HostOptions['procs']> & { openFiles: (pids: readonly number[]) => Promise<string[]> } = { snapshot: async () => new Map(), openFiles: async () => [] };
afterEach(() => {
  procs.openFiles = async () => [];
});

const AGENTS: Record<string, AgentDefinition> = {
  claude: AgentDefinitionSchema.parse({ provider: 'claude' }),
  codex: AgentDefinitionSchema.parse({ provider: 'codex' }),
  agy: AgentDefinitionSchema.parse({ provider: 'agy' }),
};

let seq = 0;
function makeRepo(files: Record<string, string> = {}) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), text);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  return { dir, repo, runId: `r-agents-${seq}` };
}

async function setup(raw: object, o: { bindings?: Record<string, string>; rex?: FakeRex; timing?: object; agents?: Record<string, AgentDefinition>; files?: Record<string, string> } = {}) {
  const { dir, repo, runId } = makeRepo(o.files);
  const workflow = WorkflowSchema.parse(raw);
  const rex = o.rex ?? new FakeRex();
  await createRun({ repo, runId, workflow, agents: o.agents ?? AGENTS, source: null, input: 'build the widget', params: {}, bindings: o.bindings ?? {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0, ...o.timing }, procs });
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

// -----------------------------------------------------------------------------------------------
// [P1] Require a safe foreground agent before submitting a pointer
// -----------------------------------------------------------------------------------------------

describe('P1: attach delivery needs a positively safe foreground agent', () => {
  it('never types into a pane whose foreground is not the provider agent; Clear delivers anyway into that exact process', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4242, name: 'vim' }, [{ state: 'idle', updated_at: 'x', owner: { pid: 4242, name: 'vim' } }]);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'hold', () => holdsOf(host, 'helper').length > 0);
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
    const h = holdsOf(host, 'helper')[0]!;
    expect(h.reason).toBe('missing_attach');
    expect(h.detail).toMatch(/runs `vim`.*not a claude agent/);
    expect(h.detail).toMatch(/Clear this hold to deliver anyway/);
    // The human chooses "deliver anyway" (naming the hold they saw): exactly that process receives the task.
    await recover(host, 'helper', 'clear', { hold: h.id });
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
    expect(host.core.node('helper').send).toBe('done');
  });

  it('holds an agent that never reported ready, and delivers by itself once it reports idle', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4243, name: 'claude' }, []);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'hold', () => holdsOf(host, 'helper').length > 0);
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
    expect(holdsOf(host, 'helper')[0]!.reason).toBe('startup_timeout');
    expect(holdsOf(host, 'helper')[0]!.detail).toMatch(/not reported that it is ready/);
    // A stale record of an earlier process is not a positive signal either.
    rex.panes.get(block)!.records = rex.idle(999, 'claude');
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
    // The agent itself reports idle: the task goes in and the hold clears without a human.
    rex.panes.get(block)!.records = rex.idle(4243);
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
    expect(holdsOf(host, 'helper')).toHaveLength(0);
  });

  it('re-checks the foreground right before sending: a process change after the status check sends nothing', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4244, name: 'claude' }, rex.idle(4244));
    // The status check sees claude idle, but right after it an editor takes the pane over.
    rex.onStatus = (b) => {
      rex.panes.get(b)!.fg = { pid: 5555, name: 'vim' };
      rex.onStatus = null;
    };
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await host.kick();
    expect(pointers(rex, block)).toHaveLength(0);
    // The next pass sees the editor and holds instead of sending.
    await until(host, 'hold', () => holdsOf(host, 'helper').length > 0);
    expect(pointers(rex, block)).toHaveLength(0);
  });

  it('a consent is bound to the process the human saw: another process gets a new hold', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4245, name: 'claude' }, []);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'hold', () => holdsOf(host, 'helper').length > 0);
    const shown = holdsOf(host, 'helper')[0]!.id;
    // The agent restarts (new pid, still silent) before the human clears the old hold.
    rex.panes.get(block)!.fg = { pid: 4246, name: 'claude' };
    await recover(host, 'helper', 'clear', { hold: shown });
    await until(host, 'new hold', () => holdsOf(host, 'helper').some((h) => h.id.includes('/4246')));
    expect(pointers(rex, block)).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------------------------
// [P1] Restrict recovery to nodes eligible for the requested action
// -----------------------------------------------------------------------------------------------

function soloFlow() {
  return {
    version: 1,
    name: 'solo',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: 'claude', pack: false, prompt: 'ORIGINAL TASK: {{run.input}}', reentry_prompt: 'Previous check did not pass. Feedback: {{feedback}}' },
      { id: 'test', type: 'shell', cmd: 'true' },
      { id: 'gate', type: 'gate' },
      { id: 'after', type: 'shell', cmd: 'true' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.done', to: 'test' },
      { from: 'test.ok', to: 'gate' },
      { from: 'gate.approved', to: 'after' },
      { from: 'gate.rejected', to: 'done' },
      { from: 'after.ok', to: 'done' },
    ],
  };
}

describe('P1: recovery actions are validated in the daemon', () => {
  it('refuses to retry or restart nodes that are not eligible, and never manufactures a token', async () => {
    const { host } = await setup(soloFlow());
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    // `test` never ran: its worker has not finished.
    await expect(recover(host, 'test', 'retry', {})).rejects.toThrow(/test has never run/);
    // A command behind an undecided gate.
    await expect(recover(host, 'after', 'retry', {})).rejects.toThrow(/after has never run/);
    await expect(recover(host, 'gate', 'retry', {})).rejects.toThrow(/gates are decided/);
    await expect(recover(host, 'test', 'restart', {})).rejects.toThrow(/restart applies to agent nodes/);
    await expect(recover(host, 'start', 'retry', {})).rejects.toThrow(/start/);
    await expect(recover(host, 'test', 'clear', {})).rejects.toThrow(/no hold/);
    await expect(recover(host, 'test', 'complete', { port: 'ok' })).rejects.toThrow(/not running/);
    await settle(host);
    for (const id of ['test', 'after', 'gate']) {
      expect(host.core.node(id).pending).toHaveLength(0);
      expect(host.core.node(id).history).toHaveLength(0);
    }
  });

  it('refuses to retry a node that already completed cleanly, and retries a running one', async () => {
    const wf = soloFlow();
    (wf.nodes[2] as { cmd: string }).cmd = 'sleep 30';
    const { host } = await setup(wf);
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    finish(host, 'worker', 1);
    await until(host, 'test running', () => host.core.node('test').shell === 'started');
    await expect(recover(host, 'worker', 'retry', {})).rejects.toThrow(/already completed/);
    await recover(host, 'test', 'retry', {});
    await until(host, 'test iter 2', () => host.core.node('test').iter === 2 && host.core.node('test').shell === 'started');
    await recover(host, 'test', 'complete', { port: 'ok' });
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] Restore the original task on a fresh restart
// -----------------------------------------------------------------------------------------------

describe('P2: a fresh restart gets the original task', () => {
  it('restarting a first-round worker repeats the original prompt, not the re-entry prompt', async () => {
    const { host } = await setup(soloFlow());
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    await recover(host, 'worker', 'restart', {});
    await until(host, 'worker iter 2 spawned', () => host.core.node('worker').iter === 2 && host.core.node('worker').spawn === 'done');
    const prompt = fs.readFileSync(path.join(host.paths.iterDir('worker', 2), 'prompt.md'), 'utf8');
    expect(prompt).toContain('ORIGINAL TASK: build the widget');
    expect(prompt).not.toContain('Previous check did not pass');
  });

  it('a cold restart of a revision round carries the original task along with the revision request', async () => {
    const wf = {
      version: 1,
      name: 'loop',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'worker', type: 'agent', agent: 'claude', pack: false, prompt: 'ORIGINAL TASK: {{run.input}}', reentry_prompt: 'Previous check did not pass. Feedback: {{feedback}}' },
        { id: 'check', type: 'shell', cmd: 'test -f "$WF_NODE_ITER_DIR/../../worker/iter-2/result.json"' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'worker' },
        { from: 'worker.done', to: 'check' },
        { from: 'check.fail', to: 'worker', loop: true, max_traversals: 3 },
        { from: 'check.ok', to: 'done' },
      ],
    };
    const { host, rex } = await setup(wf);
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    finish(host, 'worker', 1);
    await until(host, 'revision round', () => host.core.node('worker').iter === 2 && host.core.node('worker').send === 'done');
    const warm = fs.readFileSync(path.join(host.paths.iterDir('worker', 2), 'prompt.md'), 'utf8');
    expect(warm).toContain('Previous check did not pass');
    expect(warm).not.toContain('## Original task');
    // The pane dies; Restart fresh starts a new session that has never seen the task.
    rex.panes.clear();
    await recover(host, 'worker', 'restart', {});
    await until(host, 'worker iter 3 spawned', () => host.core.node('worker').iter === 3 && host.core.node('worker').spawn === 'done');
    const cold = fs.readFileSync(path.join(host.paths.iterDir('worker', 3), 'prompt.md'), 'utf8');
    expect(cold).toContain('Previous check did not pass');
    expect(cold).toContain(path.join(host.paths.iterDir('check', 1), 'shell.log'));
    expect(cold).toContain('## Original task');
    expect(cold).toContain('ORIGINAL TASK: build the widget');
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] Recover delivered tasks when an attached pane dies
// -----------------------------------------------------------------------------------------------

describe('P2: Rebind re-delivers an unfinished task to the new pane', () => {
  it('a delivered task whose pane died goes to the replacement as a new ticket; the old ticket is refused', async () => {
    const rex = new FakeRex();
    const old = rex.addPane('mine', { pid: 4301, name: 'claude' }, rex.idle(4301));
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: old } });
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    rex.panes.delete(old);
    await until(host, 'missing_attach', () => holdsOf(host, 'helper').some((h) => h.reason === 'missing_attach'));
    const spare = rex.addPane('spare', { pid: 4302, name: 'claude' }, rex.idle(4302));
    await recover(host, 'helper', 'rebind', { block_id: spare });
    await until(host, 'delivered to the spare', () => pointers(rex, spare).length === 1);
    expect(host.core.node('helper').iter).toBe(2);
    expect(pointers(rex, spare)[0]!.text).toContain(':helper:2]');
    expect(host.core.node('helper').blockId).toBe(spare);
    // The old pane's late result is superseded and never routed.
    expect(fs.existsSync(path.join(host.paths.iterDir('helper', 1), 'SUPERSEDED'))).toBe(true);
    finish(host, 'helper', 1);
    await settle(host);
    expect(active(host, 'helper')).toBe(true);
    finish(host, 'helper', 2);
    await until(host, 'ended', () => host.ended);
  });

  it('a pane bound to another slot of the run is refused, even before that slot\'s node is reached; the snapshot lists the bindings', async () => {
    const rex = new FakeRex();
    const mine = rex.addPane('mine', { pid: 4310, name: 'claude' }, rex.idle(4310));
    const theirs = rex.addPane('theirs', { pid: 4311, name: 'claude' }, rex.idle(4311));
    const wf = {
      version: 1,
      name: 'two-slots',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'helper', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
        { id: 'checker', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Check it' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'helper' },
        { from: 'helper.done', to: 'checker' },
        { from: 'checker.done', to: 'done' },
      ],
    };
    const { host } = await setup(wf, { rex, bindings: { helper: mine, checker: theirs } });
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    expect(host.snapshot().bindings).toEqual({ helper: mine, checker: theirs });
    expect(host.snapshot().nodes.find((n) => n.id === 'checker')!.block_id).toBeNull(); // not reached: no delivery pane yet
    await expect(recover(host, 'helper', 'rebind', { block_id: theirs })).rejects.toThrow(`pane ${theirs} is already bound to slot "checker"; pick another pane`);
    expect(host.snapshot().bindings).toEqual({ helper: mine, checker: theirs });
    // Its own pane again is fine (an agent restarted in it).
    await recover(host, 'helper', 'rebind', { block_id: mine });
  });

  // Review finding: the ownership check ran before the pane inspection awaits, so two concurrent
  // rebinds of different slots to one pane both passed it and both bound.
  it('concurrent rebinds of two slots to one pane: exactly one wins', async () => {
    const rex = new FakeRex();
    const mine = rex.addPane('mine', { pid: 4320, name: 'claude' }, rex.idle(4320));
    const theirs = rex.addPane('theirs', { pid: 4321, name: 'claude' }, rex.idle(4321));
    const spare = rex.addPane('spare', { pid: 4322, name: 'claude' }, rex.idle(4322));
    const wf = {
      version: 1,
      name: 'two-slots',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'helper', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
        { id: 'checker', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Check it' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'helper' },
        { from: 'helper.done', to: 'checker' },
        { from: 'checker.done', to: 'done' },
      ],
    };
    const { host } = await setup(wf, { rex, bindings: { helper: mine, checker: theirs } });
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    const results = await Promise.allSettled([recover(host, 'helper', 'rebind', { block_id: spare }), recover(host, 'checker', 'rebind', { block_id: spare })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toMatch(`pane ${spare} is already bound to slot`);
    const b = host.snapshot().bindings!;
    expect(new Set(Object.values(b)).size).toBe(2);
    expect(Object.values(b)).toContain(spare);
  });

  it('a result already written before the rebind is consumed, not re-delivered', async () => {
    const rex = new FakeRex();
    const old = rex.addPane('mine', { pid: 4303, name: 'claude' }, rex.idle(4303));
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: old } });
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    const spare = rex.addPane('spare', { pid: 4304, name: 'claude' }, rex.idle(4304));
    finish(host, 'helper', 1);
    await recover(host, 'helper', 'rebind', { block_id: spare });
    await until(host, 'ended', () => host.ended);
    expect(pointers(rex, spare)).toHaveLength(0);
    expect(host.core.node('helper').iter).toBe(1);
  });
});

// -----------------------------------------------------------------------------------------------
// [P1] Engine-created panes resolve tools on the daemon's PATH (as the launch preview did)
// -----------------------------------------------------------------------------------------------

describe('P1: agent and canvas panes get the daemon PATH', () => {
  it('passes process.env.PATH in the agent pane env and the canvas pane env', async () => {
    class EnvRex extends FakeRex {
      envs: Record<string, Record<string, string> | undefined> = {};
      private collect(l: LayoutNode): void {
        if ('block' in l) {
          const b = l.block as { label: string; options: { env?: Record<string, string> } };
          this.envs[b.label] = b.options.env;
        } else (this.collect(l.split.before), this.collect(l.split.after));
      }
      override async createSession(_name?: string, o?: { layout: LayoutNode }) {
        if (o) this.collect(o.layout);
        return super.createSession();
      }
      override async newWindow(session: string, o: { layout: LayoutNode }) {
        this.collect(o.layout);
        return super.newWindow(session, o);
      }
    }
    const rex = new EnvRex();
    const { host } = await setup(soloFlow(), { rex });
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    expect(process.env.PATH).toBeTruthy();
    expect(rex.envs['rex-wf canvas']?.PATH).toBe(process.env.PATH);
    expect(rex.envs.worker?.PATH).toBe(process.env.PATH);
  });

  // Verifier finding: a long-lived daemon started from another shell handed the panes its own PATH,
  // not the one `rex-wf run` (and its preview) resolved the agent CLIs on.
  it('uses the PATH recorded when the run was created, not the daemon PATH', async () => {
    const rex = new EnvRexForPath();
    const daemonPath = process.env.PATH!;
    const runPath = `/opt/launcher-only/bin${path.delimiter}${daemonPath}`;
    process.env.PATH = runPath;
    let host: RunHost;
    try {
      ({ host } = await setup(soloFlow(), { rex }));
    } finally {
      process.env.PATH = daemonPath;
    }
    expect(host.core.state.meta!.path).toBe(runPath);
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    expect(rex.envs['rex-wf canvas']?.PATH).toBe(runPath);
    expect(rex.envs.worker?.PATH).toBe(runPath);
  });
});

class EnvRexForPath extends FakeRex {
  envs: Record<string, Record<string, string> | undefined> = {};
  private collect(l: LayoutNode): void {
    if ('block' in l) {
      const b = l.block as { label: string; options: { env?: Record<string, string> } };
      this.envs[b.label] = b.options.env;
    } else (this.collect(l.split.before), this.collect(l.split.after));
  }
  override async createSession(_name?: string, o?: { layout: LayoutNode }) {
    if (o) this.collect(o.layout);
    return super.createSession();
  }
  override async newWindow(session: string, o: { layout: LayoutNode }) {
    this.collect(o.layout);
    return super.newWindow(session, o);
  }
}

// -----------------------------------------------------------------------------------------------
// [P2] Start forked worktrees at the parent's explored commit
// -----------------------------------------------------------------------------------------------

function forkFlow() {
  return {
    version: 1,
    name: 'fork',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'parent', type: 'agent', agent: 'claude', pack: false, prompt: 'explore' },
      { id: 'child', type: 'agent', agent: 'claude', pack: false, session: 'fork:parent', prompt: 'continue' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'parent' },
      { from: 'parent.done', to: 'child' },
      { from: 'parent.error', to: 'child' },
      { from: 'child.done', to: 'done' },
    ],
  };
}

describe("P2: a forked worktree starts at the parent's explored commit", () => {
  it("the child's checkout contains what the parent's session saw", async () => {
    const { host } = await setup(forkFlow());
    await until(host, 'parent spawned', () => host.core.node('parent').spawn === 'done');
    fs.writeFileSync(path.join(host.checkoutOf(host.core.def('parent') as never)!, 'explored.txt'), 'parent edit\n');
    finish(host, 'parent', 1);
    await until(host, 'child spawned', () => host.core.node('child').spawn === 'done');
    const parentSnap = host.core.node('parent').completed!.snapshot!.sha;
    const childDir = host.checkoutOf(host.core.def('child') as never)!;
    expect(sh(childDir, 'rev-parse', 'HEAD')).toBe(parentSnap);
    expect(fs.readFileSync(path.join(childDir, 'explored.txt'), 'utf8')).toBe('parent edit\n');
  });

  it('a scratch fork child without `at` starts there too', async () => {
    const wf = forkFlow();
    (wf.nodes[2] as { workspace?: string }).workspace = 'scratch';
    const { host } = await setup(wf);
    await until(host, 'parent spawned', () => host.core.node('parent').spawn === 'done');
    fs.writeFileSync(path.join(host.checkoutOf(host.core.def('parent') as never)!, 'explored.txt'), 'parent edit\n');
    finish(host, 'parent', 1);
    await until(host, 'child spawned', () => host.core.node('child').spawn === 'done');
    const childDir = host.checkoutOf(host.core.def('child') as never)!;
    expect(sh(childDir, 'rev-parse', 'HEAD')).toBe(host.core.node('parent').completed!.snapshot!.sha);
  });

  it('refuses (held) when the explored commit cannot be established', async () => {
    const { host } = await setup(forkFlow());
    await until(host, 'parent spawned', () => host.core.node('parent').spawn === 'done');
    finish(host, 'parent', 1, { status: 'error' });
    await until(host, 'child held', () => holdsOf(host, 'child').length > 0);
    const h = holdsOf(host, 'child')[0]!;
    expect(h.reason).toBe('workspace_failed');
    expect(h.detail).toMatch(/cannot start where its parent "parent" left off/);
    expect(fs.existsSync(host.checkoutOf(host.core.def('child') as never)!)).toBe(false);
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] Capture provider sessions before the first completion
// -----------------------------------------------------------------------------------------------

function single(provider: string) {
  return {
    version: 1,
    name: 'single',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: provider, pack: false, prompt: 'do it' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.done', to: 'done' },
    ],
  };
}

/** A codex rollout: `session_meta`, then the launch prompt (`prompt`, the pointer from the argv) as the user turn. */
function writeRollout(id: string, cwd: string, prompt: string): void {
  const d = new Date();
  const dir = path.join(process.env.CODEX_HOME!, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const meta = { type: 'session_meta', timestamp: d.toISOString(), payload: { id, cwd, timestamp: d.toISOString(), thread_source: 'user' } };
  const turn = { type: 'response_item', timestamp: d.toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } };
  fs.writeFileSync(path.join(dir, `rollout-${id}.jsonl`), JSON.stringify(meta) + '\n' + JSON.stringify(turn) + '\n');
}

/** The pointer in a node's launch argv (codex records it as the thread's first user turn). */
const launchPrompt = (rex: FakeRex, host: RunHost, node: string) => rex.panes.get(host.core.node(node).blockId!)!.argv[1]!;

describe('P2: codex / agy session ids are captured while the agent runs', () => {
  it('codex: the live thread is recorded before done, and Resume resumes it', async () => {
    const rex = new FakeRex();
    rex.agentName = 'codex';
    const { host } = await setup(single('codex'), { rex });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    expect(host.core.node('worker').sessionId).toBeNull();
    writeRollout('thread-live-1', host.checkoutOf(host.core.def('worker') as never)!, launchPrompt(rex, host, 'worker'));
    await until(host, 'session captured', () => host.core.node('worker').sessionId === 'thread-live-1', 10_000);
    expect(host.core.node('worker').sessionIter).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(host.paths.nodeDir('worker'), 'session.json'), 'utf8')).session_id).toBe('thread-live-1');
    // The agent dies before `done`: Resume relaunches the same thread.
    rex.panes.clear();
    await until(host, 'dead', () => holdsOf(host, 'worker').some((h) => h.reason === 'dead_agent'), 10_000);
    await recover(host, 'worker', 'resume', {});
    const pane = [...rex.panes.values()].at(-1)!;
    expect(pane.argv.slice(0, 3)).toEqual(['codex', 'resume', 'thread-live-1']);
  });

  it('codex: an ambiguous match is not guessed, and Resume without a known session is refused', async () => {
    const rex = new FakeRex();
    rex.agentName = 'codex';
    const { host } = await setup(single('codex'), { rex });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    const cwd = host.checkoutOf(host.core.def('worker') as never)!;
    writeRollout('thread-a', cwd, launchPrompt(rex, host, 'worker'));
    writeRollout('thread-b', cwd, launchPrompt(rex, host, 'worker'));
    await sleep(1700);
    await settle(host);
    expect(host.core.node('worker').sessionId).toBeNull();
    rex.panes.clear();
    await until(host, 'dead', () => holdsOf(host, 'worker').some((h) => h.reason === 'dead_agent'), 10_000);
    const before = rex.panes.size;
    await expect(recover(host, 'worker', 'resume', {})).rejects.toThrow(/no resumable codex session/);
    expect(rex.panes.size).toBe(before);
    expect(holdsOf(host, 'worker').some((h) => h.reason === 'dead_agent')).toBe(true);
  });

  it('agy: the conversation the agent process holds open is recorded', async () => {
    const convDir = path.join(process.env.ANTIGRAVITY_APP_DATA_DIR!, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const rex = new FakeRex();
    rex.agentName = 'agy';
    const { host } = await setup(single('agy'), { rex });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    // Another conversation created meanwhile (not ours) and the one our agent process has open.
    fs.writeFileSync(path.join(convDir, 'conv-other.db'), '');
    const mine = path.join(convDir, 'conv-mine.db');
    fs.writeFileSync(mine, '');
    const pid = rex.panes.get(host.core.node('worker').blockId!)!.fg!.pid;
    procs.openFiles = async (pids) => (pids.includes(pid) ? [fs.realpathSync(mine)] : []);
    await until(host, 'session captured', () => host.core.node('worker').sessionId === 'conv-mine', 10_000);
  });
});

// -----------------------------------------------------------------------------------------------
// [Re-review P1/P2] createRun holds the run to the confirmed plan: base and instructions files
// -----------------------------------------------------------------------------------------------

describe('re-review: createRun holds the run to the confirmed plan', () => {
  const ROLED: Record<string, AgentDefinition> = { ...AGENTS, roled: AgentDefinitionSchema.parse({ provider: 'codex', instructions_file: 'role.md' }) };

  async function tryCreate(expect: Parameters<typeof createRun>[0]['expect'], edit?: (repo: string) => void) {
    const { dir, repo, runId } = makeRepo({ 'role.md': 'CONFIRMED ROLE\n' });
    const base = { branch: 'main', sha: sh(repo, 'rev-parse', 'HEAD') };
    edit?.(repo);
    const run = createRun({ repo, runId, workflow: WorkflowSchema.parse(single('roled')), agents: ROLED, source: null, input: 'x', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt'), expect: expect ?? { base, instructions: { worker: sha256('CONFIRMED ROLE\n') } } });
    return { repo, runId, run, base };
  }

  const leftNothing = (repo: string, runId: string) => {
    expect(readRunsIndex()[runId]).toBeUndefined();
    expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs', runId))).toBe(false);
  };

  it('refuses a branch switched after the preview: nothing registered, nothing on disk', async () => {
    const { repo, runId, run } = await tryCreate(undefined, (r) => sh(r, 'checkout', '-qb', 'other'));
    await expect(run).rejects.toThrow(PlanDriftError);
    await expect(run).rejects.toThrow('the launch plan changed since it was confirmed: base branch (was main, now other); nothing was started');
    leftNothing(repo, runId);
  });

  it('refuses a commit made after the preview', async () => {
    const { repo, runId, run } = await tryCreate(undefined, (r) => {
      fs.writeFileSync(path.join(r, 'b.txt'), 'b\n');
      sh(r, 'add', '-A');
      sh(r, 'commit', '-qm', 'later');
    });
    await expect(run).rejects.toThrow(/^the launch plan changed since it was confirmed: base commit \(was [0-9a-f]{40}, now [0-9a-f]{40}\); nothing was started$/);
    leftNothing(repo, runId);
  });

  it('refuses an instructions file edited (or removed) after the preview', async () => {
    const edited = await tryCreate(undefined, (r) => fs.writeFileSync(path.join(r, 'role.md'), 'EDITED ROLE\n'));
    await expect(edited.run).rejects.toThrow(/plan changed since it was confirmed: instructions file of node "worker" \(.*role\.md\) \(was sha256 [0-9a-f]{12}, now sha256 [0-9a-f]{12}\)/);
    leftNothing(edited.repo, edited.runId);
    const removed = await tryCreate(undefined, (r) => fs.rmSync(path.join(r, 'role.md')));
    await expect(removed.run).rejects.toThrow(/now missing\); nothing was started/);
    leftNothing(removed.repo, removed.runId);
  });

  it('freezes the confirmed instructions: an edit after the run started never reaches the agent', async () => {
    const rex = new FakeRex();
    rex.agentName = 'codex';
    const { repo, runId, run } = await tryCreate(undefined);
    await run;
    fs.writeFileSync(path.join(repo, 'role.md'), 'EDITED LATER\n');
    const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 }, procs });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    const prompt = fs.readFileSync(path.join(host.paths.iterDir('worker', 1), 'prompt.md'), 'utf8');
    expect(prompt).toContain('CONFIRMED ROLE');
    expect(prompt).not.toContain('EDITED LATER');
  });

  it('a run created before instructions were frozen still reads the live file', async () => {
    const rex = new FakeRex();
    rex.agentName = 'codex';
    const { repo, runId, run } = await tryCreate(undefined);
    const { paths } = await run;
    const frozen = JSON.parse(fs.readFileSync(paths.frozenWorkflow, 'utf8'));
    delete frozen.instructions;
    fs.writeFileSync(paths.frozenWorkflow, JSON.stringify(frozen));
    fs.writeFileSync(path.join(repo, 'role.md'), 'LIVE ROLE\n');
    const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 }, procs });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    expect(fs.readFileSync(path.join(host.paths.iterDir('worker', 1), 'prompt.md'), 'utf8')).toContain('LIVE ROLE');
  });
});

// -----------------------------------------------------------------------------------------------
// [Re-review P2] Pane PATH: forwarded PATH and the preview's absolute-directory filtering
// -----------------------------------------------------------------------------------------------

describe('re-review: agent panes get the run PATH exactly as the preview searched it', () => {
  it('an agent that forwards PATH (env: ["PATH"]) keeps the recorded run PATH', async () => {
    const rex = new EnvRexForPath();
    const daemonPath = process.env.PATH!;
    const runPath = `/opt/launcher-only/bin${path.delimiter}${daemonPath}`;
    const agents = { ...AGENTS, fwd: AgentDefinitionSchema.parse({ provider: 'claude', env: ['PATH'] }) };
    process.env.PATH = runPath;
    let host: RunHost;
    try {
      ({ host } = await setup(single('fwd'), { rex, agents }));
    } finally {
      process.env.PATH = daemonPath;
    }
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    expect(rex.envs.worker?.PATH).toBe(runPath);
  });

  it('drops empty and relative PATH entries (detectProviders ignores them) from agent and canvas panes', async () => {
    const rex = new EnvRexForPath();
    const daemonPath = process.env.PATH!;
    const d = path.delimiter;
    process.env.PATH = `${d}relative/dir${d}/opt/abs/bin${d}.${d}${daemonPath}`;
    let host: RunHost;
    try {
      ({ host } = await setup(soloFlow(), { rex }));
    } finally {
      process.env.PATH = daemonPath;
    }
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    const want = `/opt/abs/bin${d}${daemonPath.split(d).filter((x) => x && path.isAbsolute(x)).join(d)}`;
    expect(rex.envs.worker?.PATH).toBe(want);
    expect(rex.envs['rex-wf canvas']?.PATH).toBe(want);
  });

  // Codex re-review [P2]: with `init-lua --node /b/node` and recorded tool folders `/a:/b`, the run
  // PATH finds an older /a/node first; the rex-wf an agent (`rex-wf done`) or the run's canvas pane
  // starts must run on the node the daemon runs on instead.
  it('agent and canvas panes run rex-wf on the daemon\'s own node (REX_WF_NODE_BIN), not the first node on PATH', async () => {
    const rex = new EnvRexForPath();
    const { host } = await setup(soloFlow(), { rex });
    await until(host, 'worker spawned', () => host.core.node('worker').spawn === 'done');
    expect(rex.envs.worker?.REX_WF_NODE_BIN).toBe(process.execPath);
    expect(rex.envs['rex-wf canvas']?.REX_WF_NODE_BIN).toBe(process.execPath);
  });

  it('bin/rex-wf runs on REX_WF_NODE_BIN when it is executable, else on the node found on PATH', () => {
    const shim = fs.mkdtempSync(path.join(tmp, 'oldnode-'));
    fs.writeFileSync(path.join(shim, 'node'), '#!/bin/sh\necho "old node" >&2\nexit 42\n', { mode: 0o755 });
    const bin = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
    const run = (extra: Record<string, string>) => {
      try {
        execFileSync(bin, ['help'], { env: { PATH: `${shim}${path.delimiter}/usr/bin:/bin`, HOME: tmp, ...extra }, stdio: 'pipe' });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    expect(run({})).toBe(42); // the stale node first on PATH
    expect(run({ REX_WF_NODE_BIN: process.execPath })).toBe(0);
    expect(run({ REX_WF_NODE_BIN: path.join(shim, 'gone') })).toBe(42); // a vanished binary: PATH as before
  });
});
