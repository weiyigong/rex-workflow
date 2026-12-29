/**
 * Regression tests for the second review round of the codex-review fixes: Retry of a stopped completion
 * after a loop restarted its round, Rebind / Clear keeping Retry possible, re-checked no-agent holds,
 * the positive-ready rule for engine-spawned panes, `rex-wf run` failing to start, the session-chain
 * validator on exclusive branches, and the daemon's handling of half-created and recreated runs. They
 * drive a real RunHost over temp git repos against an in-memory Rex stand-in (no Rex server, no daemon
 * process, no real agents).
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentDefinition } from '../../src/schema/agents.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { unconfirmedPid } from '../../src/canvas/app.ts';
import { abandonRun } from '../../src/cli/runStart.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import type { IpcClient } from '../../src/engine/ipcClient.ts';
import { adapterFor } from '../../src/engine/providers/index.ts';
import { type HostOptions, RunHost, createRun, stopRunOffline } from '../../src/engine/reconciler.ts';
import { readRunsIndex, reserveRunId } from '../../src/engine/runsIndex.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-round2-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_FAKE_AGENT;
  process.env.CODEX_HOME = path.join(tmp, 'codex-home');
  process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(tmp, 'agy-data');
  // Any accidental real Rex call fails instead of reaching a server.
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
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
  const runId = `r-round2-${seq}`;
  const workflow = WorkflowSchema.parse(raw);
  const rex = o.rex ?? new FakeRex();
  await createRun({ repo, runId, workflow, agents: AGENTS, source: null, input: 'build the widget', params: {}, bindings: o.bindings ?? {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0, ...o.timing }, procs: NO_PROCS });
  return { repo, host, rex };
}

it('run snapshots keep completion summaries on done nodes only', async () => {
  const { host } = await setup({
    version: 1, name: 'summary-rounds',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: 'claude', workspace: 'scratch', prompt: 'Review changes' },
      { id: 'review', type: 'gate' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.done', to: 'review' },
      { from: 'review.approved', to: 'done' },
      { from: 'review.rejected', to: 'worker', loop: true, max_traversals: 2, on_exhausted: 'blocked' },
    ],
  });
  try {
    const at = new Date().toISOString();
    const activate = (node: string, iter: number) => host.core.apply({
      t: 'node_activated', node, iter, at, generation: host.core.state.generation, arrivals: host.core.node(node).pending,
    });
    const complete = (node: string, verdict: string, summary: string) => host.core.apply({
      t: 'node_completed', node, iter: 1, at, generation: host.core.node(node).activeGen!, status: 'ok', verdicts: [verdict], data: {}, summary,
    });
    activate('worker', 1);
    complete('worker', 'done', 'Round one finished');
    activate('review', 1);
    complete('review', 'rejected', 'Round one needs changes');
    const view = (id: string) => host.snapshot().nodes.find((n) => n.id === id);
    expect(view('review')?.detail).toBe('Round one needs changes');
    activate('worker', 2);
    activate('review', 2);
    expect(view('worker')).toMatchObject({ iter: 2, status: 'working', detail: null });
    expect(view('review')).toMatchObject({ iter: 2, status: 'waiting on you', detail: null });
  } finally {
    host.dispose();
  }
});

/** Process inspection stand-in: these tests never need `ps` / `lsof`. */
const NO_PROCS: NonNullable<HostOptions['procs']> = { snapshot: async () => new Map(), openFiles: async () => [] };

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
// Retry of a stopped completion: allowed while its round is current, refused once a loop restarted it
// -----------------------------------------------------------------------------------------------

/** s fails into its unconnected `fail` port while r's back-edge restarts the round behind gate g. */
function loopBehindGate() {
  return {
    version: 1,
    name: 'r2',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'a', type: 'shell', cmd: 'true' },
      { id: 'g', type: 'gate' },
      { id: 's', type: 'shell', cmd: 'exit 1' },
      { id: 'r', type: 'shell', cmd: 'sleep 1' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'a' },
      { from: 'a.ok', to: 'g' },
      { from: 'g.approved', to: 's' },
      { from: 'g.approved', to: 'r' },
      { from: 'r.ok', to: 'a', loop: true, max_traversals: 2 },
      { from: 'g.rejected', to: 'done' },
      { from: 's.ok', to: 'done' },
    ],
  };
}

describe('Retry of a stopped completion after a back-edge restarted its round', () => {
  it('is refused while the gate before it is pending again; the stale routing hold is dropped and the next round runs normally', async () => {
    const { host, repo } = await setup(loopBehindGate());
    await until(host, 'gate pending', () => active(host, 'g'));
    await host.gateDecide('g', 1, 'approved', null, null);
    await until(host, 's failed', () => host.core.node('s').phase === 'done' && holdsOf(host, 's').length > 0);
    expect(holdsOf(host, 's').map((h) => h.reason)).toEqual(['unconnected_port']);
    await until(host, 'gate pending in round 2', () => active(host, 'g') && host.core.node('g').iter === 2);
    // The round s stopped in no longer exists: its hold is gone, and Retry would run s behind an undecided gate.
    expect(holdsOf(host, 's')).toHaveLength(0);
    expect(host.core.node('s').completed?.invalidated).toBe(true);
    await expect(recover(host, 's', 'retry', {})).rejects.toThrow(/a loop has since restarted/);
    await settle(host);
    expect(host.core.node('s').iter).toBe(1);
    expect(host.core.node('s').phase).toBe('done');
    // Replay from disk derives the same (the decision is not in-memory state).
    const again = RunHost.open(repo, host.runId, { rex: new FakeRex() as unknown as RexClient });
    try {
      expect(again.core.node('s').completed?.invalidated).toBe(true);
      await expect(recover(again, 's', 'retry', {})).rejects.toThrow(/a loop has since restarted/);
    } finally {
      again.dispose();
    }
    // Deciding the new round runs s again, not held by the old round's hold.
    await host.gateDecide('g', 2, 'approved', null, null);
    await until(host, 's ran in round 2', () => host.core.node('s').iter === 2 && host.core.node('s').phase === 'done');
    expect(holdsOf(host, 's').map((h) => h.id)).toEqual(['s:2:unconnected:fail']);
  }, 30_000);

  it('a stopped completion of the current round may still be retried', async () => {
    const wf = {
      version: 1,
      name: 'r1b',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 's', type: 'shell', cmd: 'exit 1' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 's' },
        { from: 's.ok', to: 'done' },
      ],
    };
    const { host } = await setup(wf);
    await until(host, 's failed', () => host.core.node('s').phase === 'done' && holdsOf(host, 's').length > 0);
    await recover(host, 's', 'retry', {});
    await until(host, 's ran again', () => host.core.node('s').iter === 2 && host.core.node('s').phase === 'done');
  });
});

// -----------------------------------------------------------------------------------------------
// Rebind / Clear never take Retry away
// -----------------------------------------------------------------------------------------------

describe('Rebind and Clear keep a stopped node retryable', () => {
  it('an attach node that errored into its unconnected error port: Rebind keeps the routing hold, Retry runs it in the new pane', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4300, name: 'claude' }, rex.idle(4300));
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
    finish(host, 'helper', 1, { status: 'error' });
    await until(host, 'helper done', () => host.core.node('helper').phase === 'done');
    expect(holdsOf(host, 'helper').map((h) => h.reason)).toEqual(['unconnected_port']);
    const block2 = rex.addPane('other', { pid: 4301, name: 'claude' }, rex.idle(4301));
    await recover(host, 'helper', 'rebind', { block_id: block2 });
    await settle(host);
    // Rebind is about the pane: the routing hold (and with it what the human must decide) stays.
    expect(holdsOf(host, 'helper').map((h) => h.reason)).toEqual(['unconnected_port']);
    await recover(host, 'helper', 'retry', {});
    await until(host, 'delivered to the new pane', () => pointers(rex, block2).length === 1);
    expect(pointers(rex, block2)[0]!.text).toContain(':helper:2]');
    expect(host.core.state.ended).toBeNull();
  });

  it('Rebind leaves a base_moved hold alone', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4310, name: 'claude' }, rex.idle(4310));
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
    host.emit({ t: 'hold', id: 'helper:1:base_moved', node: 'helper', iter: 1, reason: 'base_moved', detail: 'moved' });
    const block2 = rex.addPane('other', { pid: 4311, name: 'claude' }, rex.idle(4311));
    await recover(host, 'helper', 'rebind', { block_id: block2 });
    expect(holdsOf(host, 'helper').map((h) => h.reason)).toContain('base_moved');
  });

  it('a shell that failed into an unconnected port: "Clear the hold (I fixed it)", then Retry still runs it', async () => {
    const wf = {
      version: 1,
      name: 'r1b',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 's', type: 'shell', cmd: 'exit 1' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 's' },
        { from: 's.ok', to: 'done' },
      ],
    };
    const { host } = await setup(wf);
    await until(host, 's failed', () => host.core.node('s').phase === 'done' && holdsOf(host, 's').length > 0);
    await recover(host, 's', 'clear', {});
    await settle(host);
    await recover(host, 's', 'retry', {});
    await until(host, 's ran again', () => host.core.node('s').iter === 2 && host.core.node('s').phase === 'done');
  });

  it('a completion whose output went downstream is still refused', async () => {
    const wf = {
      version: 1,
      name: 'ok',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 's', type: 'shell', cmd: 'true' },
        { id: 'g', type: 'gate' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 's' },
        { from: 's.ok', to: 'g' },
        { from: 'g.approved', to: 'done' },
        { from: 'g.rejected', to: 'done' },
      ],
    };
    const { host } = await setup(wf);
    await until(host, 'gate pending', () => active(host, 'g'));
    await expect(recover(host, 's', 'retry', {})).rejects.toThrow(/output went downstream/);
  });
});

// -----------------------------------------------------------------------------------------------
// A pane with no agent (shell foreground) is re-checked every pass
// -----------------------------------------------------------------------------------------------

describe('attach pane with a shell in the foreground', () => {
  it('delivers by itself once an agent started there reports idle; never offered as "deliver anyway"', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4400, name: 'zsh' }, []);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'hold', () => holdsOf(host, 'helper').length > 0);
    const h = holdsOf(host, 'helper')[0]!;
    expect(h.reason).toBe('missing_attach');
    expect(h.detail).toMatch(/no agent running.*the task is sent once it reports ready/);
    // Not a consent hold: the canvas offers no "Deliver anyway into this process" for a shell.
    expect(unconfirmedPid(h.id)).toBeNull();
    // Clearing it never types into the shell: the hold comes back while the shell is foreground.
    await recover(host, 'helper', 'clear', {});
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
    expect(holdsOf(host, 'helper')).toHaveLength(1);
    // The user starts the agent there; it reports idle.
    rex.panes.get(block)!.fg = { pid: 4401, name: 'claude' };
    rex.panes.get(block)!.records = rex.idle(4401);
    await until(host, 'delivered', () => pointers(rex, block).length === 1);
    expect(holdsOf(host, 'helper')).toHaveLength(0);
    expect(host.core.node('helper').send).toBe('done');
  });
});

// -----------------------------------------------------------------------------------------------
// Reuse / continue delivery into an engine-spawned pane needs the same positive ready signal
// -----------------------------------------------------------------------------------------------

function reuseFlow() {
  return {
    version: 1,
    name: 'r4',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'a', type: 'agent', agent: 'claude', pack: false, prompt: 'A' },
      { id: 'b', type: 'agent', agent: 'claude', pack: false, session: 'reuse:a', prompt: 'B' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'a' },
      { from: 'a.done', to: 'b' },
      { from: 'b.done', to: 'done' },
    ],
  };
}

describe('session reuse into an engine-spawned pane', () => {
  it('never types into another program that took over the pane; delivers once the agent is back and idle', async () => {
    const rex = new FakeRex();
    const { host } = await setup(reuseFlow(), { rex });
    await until(host, 'a spawned', () => host.core.node('a').spawn === 'done');
    const blk = host.core.node('a').blockId!;
    const agentPid = rex.panes.get(blk)!.fg!.pid;
    rex.panes.get(blk)!.fg = { pid: 99123, name: 'vim' }; // e.g. Ctrl-G external editor
    rex.panes.get(blk)!.records = [];
    finish(host, 'a', 1);
    await until(host, 'b held', () => active(host, 'b') && holdsOf(host, 'b').length > 0);
    await settle(host);
    expect(pointers(rex, blk)).toHaveLength(0);
    const h = holdsOf(host, 'b')[0]!;
    expect(h.reason).toBe('pane_not_ready');
    expect(h.detail).toMatch(/runs `vim` \(pid 99123\), not a claude agent/);
    expect(unconfirmedPid(h.id)).toBe(99123);
    // The editor closes; the agent reports idle again: the task goes in without a human.
    rex.panes.get(blk)!.fg = { pid: agentPid, name: 'claude' };
    rex.panes.get(blk)!.records = rex.idle(agentPid);
    await until(host, 'b delivered', () => pointers(rex, blk).length === 1);
    expect(pointers(rex, blk)[0]!.text).toContain(':b:1]');
    expect(holdsOf(host, 'b')).toHaveLength(0);
  });

  it('an agent with no status of its own is held (a stale record of another process does not count); Clear delivers anyway', async () => {
    const rex = new FakeRex();
    const { host } = await setup(reuseFlow(), { rex });
    await until(host, 'a spawned', () => host.core.node('a').spawn === 'done');
    const blk = host.core.node('a').blockId!;
    const pid = rex.panes.get(blk)!.fg!.pid;
    rex.panes.get(blk)!.records = [{ state: 'idle', updated_at: 'x' }, ...rex.idle(pid + 1)]; // owner-less and foreign
    finish(host, 'a', 1);
    await until(host, 'b held', () => active(host, 'b') && holdsOf(host, 'b').length > 0);
    await settle(host);
    expect(pointers(rex, blk)).toHaveLength(0);
    expect(holdsOf(host, 'b')[0]!.detail).toMatch(/has not reported that it is ready/);
    await recover(host, 'b', 'clear', { hold: holdsOf(host, 'b')[0]!.id });
    await until(host, 'b delivered', () => pointers(rex, blk).length === 1);
  });

  it('a working agent only waits (no hold)', async () => {
    const rex = new FakeRex();
    const { host } = await setup(reuseFlow(), { rex });
    await until(host, 'a spawned', () => host.core.node('a').spawn === 'done');
    const blk = host.core.node('a').blockId!;
    const pid = rex.panes.get(blk)!.fg!.pid;
    rex.panes.get(blk)!.records = [{ state: 'working', updated_at: 'x', owner: { pid, name: 'claude' } }];
    finish(host, 'a', 1);
    await until(host, 'b active', () => active(host, 'b'));
    await settle(host);
    expect(pointers(rex, blk)).toHaveLength(0);
    expect(holdsOf(host, 'b')).toHaveLength(0);
    rex.panes.get(blk)!.records = [{ state: 'done', updated_at: 'y', owner: { pid, name: 'claude' } }];
    await until(host, 'b delivered', () => pointers(rex, blk).length === 1);
  });

  it('the e2e fake agent (a node process) qualifies: it reports its own idle/done status like a real agent', async () => {
    process.env.REX_WF_FAKE_AGENT = path.resolve(import.meta.dirname, '../fixtures/fake-agent.mjs');
    try {
      expect(adapterFor('claude').processNames).toContain('node');
      const rex = new FakeRex();
      rex.agentName = 'node';
      const { host } = await setup(reuseFlow(), { rex });
      await until(host, 'a spawned', () => host.core.node('a').spawn === 'done');
      const blk = host.core.node('a').blockId!;
      const pid = rex.panes.get(blk)!.fg!.pid;
      rex.panes.get(blk)!.records = [{ state: 'done', updated_at: 'x', owner: { pid, name: 'node' } }];
      finish(host, 'a', 1);
      await until(host, 'b delivered', () => pointers(rex, blk).length === 1);
    } finally {
      delete process.env.REX_WF_FAKE_AGENT;
    }
  });

  it('fake-agent.mjs emits an OSC 7501 idle record at startup', async () => {
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../fixtures/fake-agent.mjs')], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(child);
    const out = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error(`no OSC record: ${JSON.stringify(buf)}`)), 10_000);
      child.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
        if (buf.includes('\x07')) {
          clearTimeout(t);
          resolve(buf);
        }
      });
    });
    expect(out).toContain('\x1b]7501;state=idle');
  });
});

// -----------------------------------------------------------------------------------------------
// `rex-wf run` whose start fails: the run is stopped, never left active
// -----------------------------------------------------------------------------------------------

const simpleFlow = () =>
  WorkflowSchema.parse({
    version: 1,
    name: 'simple',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 's', type: 'shell', cmd: 'true' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 's' },
      { from: 's.ok', to: 'done' },
    ],
  });

function makeRepo(): string {
  const repo = path.join(tmp, `repo-${++seq}`);
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  return repo;
}

async function newRun(repo: string, runId: string) {
  return createRun({ repo, runId, workflow: simpleFlow(), agents: AGENTS, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, `wt-${runId}-${++seq}`) });
}

type DaemonInternals = {
  rex: unknown;
  hosts: Map<string, RunHost>;
  watchers: Map<string, fs.FSWatcher>;
  handle(method: string, params: unknown, sock: unknown, setSub: unknown): Promise<unknown>;
  attach(repo: string, runId: string): RunHost | null;
  onTick(): void;
};
const internals = (d: Daemon) => d as unknown as DaemonInternals;
const closeAll = (d: Daemon) => {
  const i = internals(d);
  for (const w of i.watchers.values()) w.close();
  for (const h of i.hosts.values()) h.dispose();
};

/** A Rex double whose session creation is scripted; every other call stalls (no pane is touched). */
function stallingRex(createSession: () => Promise<unknown>) {
  return new Proxy({ server: null, createSession } as Record<string | symbol, unknown>, {
    get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : () => new Promise(() => {})),
  });
}

describe('rex-wf run when the start fails', () => {
  it('start_run stops the run it could not start: ended in runs.json, stopped in its log, host dropped, no later retries', async () => {
    const repo = makeRepo();
    await newRun(repo, 'r-fail');
    const d = new Daemon({ idleExitMs: 0 });
    let calls = 0;
    internals(d).rex = stallingRex(async () => {
      calls++;
      throw new Error('rex refused: no server');
    });
    try {
      await expect(internals(d).handle('start_run', { repo, run_id: 'r-fail' }, null, () => undefined)).rejects.toThrow(/rex refused.*run r-fail was stopped/);
      expect(readRunsIndex()['r-fail']!.status).toBe('ended');
      const evs = readEvents(new RunPaths(repo, 'r-fail').eventsFile);
      expect(evs.map((e) => e.t)).toContain('run_stopped');
      expect(internals(d).hosts.has('r-fail')).toBe(false);
      const before = calls;
      internals(d).onTick();
      await sleep(50);
      expect(calls).toBe(before);
    } finally {
      closeAll(d);
    }
  });

  it('abandonRun stops through the daemon when one answers', async () => {
    const calls: { method: string; params: unknown }[] = [];
    const client = { call: async (method: string, params: unknown) => (calls.push({ method, params }), { ok: true }), close() {} } as unknown as IpcClient;
    const msg = await abandonRun('/nowhere', 'r-x', 't-first', async () => client);
    expect(calls).toEqual([{ method: 'stop', params: { run_id: 'r-x', expected_repo: '/nowhere', expected_started_at: 't-first' } }]);
    expect(msg).toMatch(/run r-x was stopped/);
  });

  it('abandonRun stops the run on disk when no daemon is running', async () => {
    const repo = makeRepo();
    const { started_at } = await newRun(repo, 'r-offline');
    const msg = await abandonRun(repo, 'r-offline', started_at, async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(msg).toMatch(/run r-offline was stopped/);
    expect(readRunsIndex()['r-offline']!.status).toBe('ended');
    expect(readEvents(new RunPaths(repo, 'r-offline').eventsFile).some((e) => e.t === 'run_stopped')).toBe(true);
    // Idempotent.
    await stopRunOffline(repo, 'r-offline', started_at);
  });

  it('abandonRun tells the user how to cancel when stopping fails', async () => {
    const client = { call: async () => Promise.reject(new Error('timeout')), close() {} } as unknown as IpcClient;
    expect(await abandonRun('/nowhere', 'r-y', 't-y', async () => client)).toMatch(/rex-wf stop --run r-y --started-at t-y/);
  });
});

// -----------------------------------------------------------------------------------------------
// Daemon: half-created runs are not cached; a recreated run folder is never served by the old host
// -----------------------------------------------------------------------------------------------

describe('daemon host cache', () => {
  it('a registered run without run_started is not opened (nor cached); it starts once created', async () => {
    const repo = makeRepo();
    // What createRun has done up to the git calls: the id is claimed, the folder and frozen workflow exist.
    reserveRunId({ run_id: 'r-half', repo, workflow: 'simple', status: 'active', started_at: new Date().toISOString() });
    const dir = path.join(repo, '.rex-wf', 'runs', 'r-half');
    const paths = new RunPaths(repo, 'r-half');
    fs.mkdirSync(paths.engineDir, { recursive: true });
    fs.writeFileSync(paths.frozenWorkflow, JSON.stringify({ workflow: simpleFlow(), agents: {} }));
    expect(() => RunHost.open(repo, 'r-half', { rex: new FakeRex() as unknown as RexClient })).toThrow(/not started yet/);
    const d = new Daemon({ idleExitMs: 0 });
    internals(d).rex = stallingRex(async () => ({ session_id: 'sess-h', block_ids: ['c'], window_id: 'w' }));
    try {
      expect(internals(d).attach(repo, 'r-half')).toBeNull();
      expect(internals(d).hosts.has('r-half')).toBe(false);
      // createRun finishing would append run_started; emulate the rest by re-creating the run properly.
      fs.rmSync(dir, { recursive: true });
      await newRun(repo, 'r-half');
      await internals(d).handle('start_run', { repo, run_id: 'r-half' }, null, () => undefined);
      expect(internals(d).hosts.get('r-half')!.core.state.rexSession).toBe('sess-h');
    } finally {
      closeAll(d);
    }
  });

  it('a run folder deleted and recreated with the same id is served by a new host, and the old one is dropped', async () => {
    const repo = makeRepo();
    await newRun(repo, 'r-again');
    const d = new Daemon({ idleExitMs: 0 });
    internals(d).rex = stallingRex(async () => ({ session_id: 'sess-1', block_ids: ['c'], window_id: 'w' }));
    try {
      const first = internals(d).attach(repo, 'r-again')!;
      expect(first).not.toBeNull();
      expect(first.isCurrent()).toBe(true);
      fs.rmSync(path.join(repo, '.rex-wf', 'runs', 'r-again'), { recursive: true });
      expect(first.isCurrent()).toBe(false);
      // A tick drops a host whose folder is gone (it would write into whatever replaces it).
      internals(d).onTick();
      expect(internals(d).hosts.has('r-again')).toBe(false);
      await newRun(repo, 'r-again');
      const second = internals(d).attach(repo, 'r-again')!;
      expect(second).not.toBe(first);
      expect(second.isCurrent()).toBe(true);
      // Recreated while the old host is still cached (no tick in between): attach replaces it too.
      fs.rmSync(path.join(repo, '.rex-wf', 'runs', 'r-again'), { recursive: true });
      await newRun(repo, 'r-again');
      const third = internals(d).attach(repo, 'r-again')!;
      expect(third).not.toBe(second);
      expect(third.core.state.startedAt).not.toBe(second.core.state.startedAt);
    } finally {
      closeAll(d);
    }
  });
});

// -----------------------------------------------------------------------------------------------
// Session-chain validation: exclusive placement and serialized chains pass, the fan-out shortcut fails
// -----------------------------------------------------------------------------------------------

describe('shared session / slot chains', () => {
  const agents = { c: { provider: 'claude', effort: 'high', mode: 'auto' } };
  const agent = (id: string, extra: object = {}) => ({ id, type: 'agent', agent: 'c', workspace: 'worktree', prompt: id, ...extra });
  const check = (nodes: object[], edges: object[]) => {
    const r = validateWorkflow({ version: 1, name: 'chain', agents, nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges });
    return r.diagnostics.filter((x) => x.code === 'shared_session_concurrent').map((x) => x.message);
  };

  it('accepts reuse nodes on exclusive gate branches that meet later', () => {
    const diags = check(
      [agent('a'), { id: 'g', type: 'gate', choices: [{ id: 'fix', label: 'Fix' }, { id: 'skip', label: 'Skip' }] }, agent('b', { session: 'reuse:a' }), agent('c', { session: 'reuse:a' })],
      [
        { from: 'start.out', to: 'a' },
        { from: 'a.done', to: 'g' },
        { from: 'g.fix', to: 'b' },
        { from: 'g.skip', to: 'c' },
        { from: 'b.done', to: 'c' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([]);
  });

  it('accepts a chain serialized by a dispatched join (its dispatcher co-fires both branches)', () => {
    const diags = check(
      [
        agent('a'),
        agent('d', { verdicts: { v1: {}, v2: {} } }),
        agent('b', { session: 'reuse:a' }),
        agent('q'),
        { id: 'jn', type: 'join', mode: 'dispatched', dispatcher: 'd' },
        agent('c', { session: 'reuse:a' }),
      ],
      [
        { from: 'start.out', to: 'a' },
        { from: 'a.done', to: 'd' },
        { from: 'd.v1', to: 'b' },
        { from: 'd.v2', to: 'q' },
        { from: 'b.done', to: 'jn' },
        { from: 'q.done', to: 'jn' },
        { from: 'jn.out', to: 'c' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([]);
  });

  it('accepts reuse nodes on exclusive verdict branches that never meet', () => {
    const diags = check(
      [agent('a', { verdicts: { pass: { exclusive: true }, revise: { exclusive: true } } }), agent('b', { session: 'reuse:a' }), agent('c', { session: 'reuse:a' })],
      [
        { from: 'start.out', to: 'a' },
        { from: 'a.pass', to: 'b' },
        { from: 'a.revise', to: 'c' },
        { from: 'b.done', to: 'done' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([]);
  });

  it('accepts an attach slot shared by exclusive gate branches', () => {
    const diags = check(
      [
        { id: 'g', type: 'gate', choices: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] },
        { id: 'h1', type: 'agent', agent: 'c', target: 'attach', slot: 'me', prompt: 'one' },
        { id: 'h2', type: 'agent', agent: 'c', target: 'attach', slot: 'me', prompt: 'two' },
      ],
      [
        { from: 'start.out', to: 'g' },
        { from: 'g.x', to: 'h1' },
        { from: 'g.y', to: 'h2' },
        { from: 'h1.done', to: 'done' },
        { from: 'h2.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([]);
  });

  it('accepts a chain whose other path into the later node waits at a join for the earlier one', () => {
    const diags = check(
      [agent('a'), agent('b', { session: 'reuse:a' }), { id: 's', type: 'shell', cmd: 'true' }, { id: 'j', type: 'join' }, agent('c', { session: 'reuse:a' })],
      [
        { from: 'start.out', to: 'a' },
        { from: 'a.done', to: 'b' },
        { from: 'a.done', to: 's' },
        { from: 'b.done', to: 'j' },
        { from: 's.ok', to: 'j' },
        { from: 'j.out', to: 'c' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([]);
  });

  it('still rejects the fan-out shortcut: root → {b, c} plus b → c', () => {
    const diags = check(
      [agent('root'), agent('b', { session: 'reuse:root' }), agent('c', { session: 'reuse:root' })],
      [
        { from: 'start.out', to: 'root' },
        { from: 'root.done', to: 'b' },
        { from: 'root.done', to: 'c' },
        { from: 'b.done', to: 'c' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(diags).toEqual([expect.stringMatching(/"b" and "c" share session:root but can run concurrently/)]);
  });

  it('rejects the shortcut through co-firing (non-exclusive) verdicts, and plain parallel branches', () => {
    const shortcut = check(
      [agent('root', { verdicts: ['x', 'y'] }), agent('b', { session: 'reuse:root' }), agent('c', { session: 'reuse:root' })],
      [
        { from: 'start.out', to: 'root' },
        { from: 'root.x', to: 'b' },
        { from: 'root.y', to: 'c' },
        { from: 'b.done', to: 'c' },
        { from: 'c.done', to: 'done' },
      ],
    );
    expect(shortcut).toHaveLength(1);
    const parallel = check(
      [agent('root'), agent('b', { session: 'reuse:root' }), agent('c', { session: 'reuse:root' }), { id: 'j', type: 'join' }],
      [
        { from: 'start.out', to: 'root' },
        { from: 'root.done', to: 'b' },
        { from: 'root.done', to: 'c' },
        { from: 'b.done', to: 'j' },
        { from: 'c.done', to: 'j' },
        { from: 'j.out', to: 'done' },
      ],
    );
    expect(parallel).toHaveLength(1);
  });
});
