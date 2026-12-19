/**
 * Regression tests for the session-discovery / gate-override / process-inspection findings of the third
 * independent review (lane A2-discovery). They drive a real RunHost over temp git repos against an
 * in-memory Rex stand-in and stubbed process inspection (no Rex server, no daemon, no real agents, no
 * `ps` / `lsof`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentDefinition } from '../../src/schema/agents.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { type HostOptions, RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { findCodexThreads } from '../../src/engine/providers/codex.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-r3disc-'));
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
  agentName = 'codex';
  private n = 0;
  private pid = 71000;

  addPane(label: string, fg: { pid: number; name: string } | null, records: ProgramRecord[] = []): string {
    const id = `blk-${++this.n}`;
    this.panes.set(id, { label, argv: [], fg, records });
    return id;
  }
  idle(pid: number, name = this.agentName): ProgramRecord[] {
    return [{ state: 'idle', updated_at: new Date().toISOString(), owner: { pid, name } }];
  }
  working(pid: number, name = this.agentName): ProgramRecord[] {
    return [{ state: 'working', updated_at: new Date().toISOString(), owner: { pid, name } }];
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
      // Working (not idle): no nudge interferes with what these tests look at.
      const id = this.addPane(leaf.label, { pid, name: this.agentName }, this.working(pid));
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
  codex: AgentDefinitionSchema.parse({ provider: 'codex' }),
  agy: AgentDefinitionSchema.parse({ provider: 'agy' }),
};

/** Process inspection that never runs `ps` / `lsof`. */
const NO_PROCS: NonNullable<HostOptions['procs']> = { snapshot: async () => new Map(), openFiles: async () => [] };

let seq = 0;
async function setup(raw: object, o: { rex?: FakeRex; procs?: HostOptions['procs'] } = {}) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const runId = `r-r3disc-${seq}`;
  const workflow = WorkflowSchema.parse(raw);
  const rex = o.rex ?? new FakeRex();
  await createRun({ repo, runId, workflow, agents: AGENTS, source: null, input: 'x', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0, blockedDebounceMs: 0 }, procs: o.procs ?? NO_PROCS });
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

async function settle(host: RunHost, passes = 4): Promise<void> {
  for (let i = 0; i < passes; i++) {
    await host.kick();
    await sleep(20);
  }
}

// -----------------------------------------------------------------------------------------------
// [P1] Codex session discovery must not swap concurrent threads
// -----------------------------------------------------------------------------------------------

function rolloutDir(): string {
  const d = new Date();
  const dir = path.join(process.env.CODEX_HOME!, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A rollout as codex writes it: `session_meta`, then the user turn. codex 0.179 records the argv prompt as a
 * `response_item` user message after the AGENTS.md / environment context; older versions also log an
 * `event_msg` `user_message`.
 */
function writeRollout(id: string, cwd: string, prompt: string | null, style: 'response_item' | 'event_msg' = 'response_item'): void {
  const at = new Date().toISOString();
  const lines: object[] = [{ type: 'session_meta', timestamp: at, payload: { id, cwd, timestamp: at, thread_source: 'user' } }];
  lines.push({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>…</INSTRUCTIONS>' }, { type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] } });
  if (prompt !== null) {
    if (style === 'response_item') lines.push({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } });
    else lines.push({ type: 'event_msg', timestamp: at, payload: { type: 'user_message', message: prompt, images: [] } });
  }
  fs.writeFileSync(path.join(rolloutDir(), `rollout-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function pair() {
  return {
    version: 1,
    name: 'pair',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'a', type: 'agent', agent: 'codex', workspace: 'shared', pack: false, prompt: 'part a' },
      { id: 'b', type: 'agent', agent: 'codex', workspace: 'shared', pack: false, prompt: 'part b' },
      { id: 'j', type: 'join', mode: 'all' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'a' },
      { from: 'start.out', to: 'b' },
      { from: 'a.done', to: 'j' },
      { from: 'b.done', to: 'j' },
      { from: 'j.out', to: 'done' },
    ],
  };
}

/** The pointer the engine put in a node's codex launch argv (codex's initial prompt). */
function launchPointer(rex: FakeRex, host: RunHost, node: string): string {
  const pane = rex.panes.get(host.core.node(node).blockId!)!;
  expect(pane.argv[0]).toBe('codex');
  const p = pane.argv[1]!;
  expect(p.startsWith(`[rex-wf ${host.ticketOf(node, 1)}] `)).toBe(true);
  return p;
}

describe('P1: codex discovery ties a rollout to this activation by its launch prompt', () => {
  it('two codex nodes in one checkout: each records its own thread, whichever rollout appears first', async () => {
    const { host, rex } = await setup(pair());
    await until(host, 'both spawned', () => host.core.node('a').spawn === 'done' && host.core.node('b').spawn === 'done');
    const cwd = host.checkoutOf(host.core.def('a') as never)!;
    expect(host.checkoutOf(host.core.def('b') as never)).toBe(cwd);
    // Only B's rollout exists: A must not take it (checkout + time alone are no evidence).
    writeRollout('thread-of-b', cwd, launchPointer(rex, host, 'b'));
    await until(host, 'b captured', () => host.core.node('b').sessionId === 'thread-of-b', 10_000);
    await sleep(3200); // past A's discovery debounce
    await settle(host);
    expect(host.core.node('a').sessionId).toBeNull();
    // A's rollout appears: it is A's.
    writeRollout('thread-of-a', cwd, launchPointer(rex, host, 'a'), 'event_msg');
    await until(host, 'a captured', () => host.core.node('a').sessionId === 'thread-of-a', 10_000);
    expect(host.core.node('b').sessionId).toBe('thread-of-b');
  });

  it('a rollout without a user turn yet (or with another prompt) is not claimed', () => {
    const cwd = path.join(tmp, 'x-checkout');
    fs.mkdirSync(cwd, { recursive: true });
    const since = Date.now() - 1000;
    const mine = '[rex-wf r9:w:1] Read /abs/r9/w/1/prompt.md and follow it.';
    writeRollout('t-empty', cwd, null);
    writeRollout('t-other', cwd, '[rex-wf r9:v:1] Read /abs/r9/v/1/prompt.md and follow it.');
    writeRollout('t-human', cwd, 'please fix the build');
    expect(findCodexThreads(cwd, since, mine)).toEqual([]);
    writeRollout('t-mine', cwd, mine);
    expect(findCodexThreads(cwd, since, mine)).toEqual(['t-mine']);
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] A test override is recorded only when the exhaustion route actually fires
// -----------------------------------------------------------------------------------------------

const COMMIT_F = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
const LAND = 'git merge --ff-only "$WF_APPROVED_SHA"';

function retestFlow() {
  return {
    version: 1,
    name: 'retest',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'false' },
      {
        id: 'test_gate',
        type: 'gate',
        choices: [
          { id: 'retest', label: 'Re-run the tests', note: 'optional' },
          { id: 'stop', label: 'Stop' },
        ],
      },
      { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'integrate' },
      { from: 'integrate.ok', to: 'test' },
      { from: 'test.ok', to: 'land_gate' },
      { from: 'test.fail', to: 'test_gate' },
      { from: 'test_gate.retest', to: 'test', loop: true, max_traversals: 1, on_exhausted: 'land_gate' },
      { from: 'test_gate.stop', to: 'dropped' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

describe('P2: a retry that re-runs the failed test is no test override', () => {
  it('the first retest (loop not exhausted) records nothing and is allowed after a fix moved HEAD; the exhausted one is the override', async () => {
    const { repo, host } = await setup(retestFlow());
    const integ = host.paths.integrationDir;
    const branch = host.paths.integrationBranch;
    await until(host, 'test gate', () => host.core.node('test_gate').phase === 'active', 20_000);
    const failedAt = sh(repo, 'rev-parse', branch);
    expect(host.core.state.tests.get(failedAt)).toBe('failed');
    // A manual fix moves HEAD, then "Re-run the tests": the loop still has a traversal left.
    sh(integ, 'commit', '-q', '--allow-empty', '-m', 'fix attempt');
    const fixed = sh(repo, 'rev-parse', branch);
    expect((await host.gateDecide('test_gate', 1, 'retest', null, null)).ok).toBe(true);
    expect(host.core.state.overrides).toEqual([]);
    // The test runs again (iteration 2) at the new HEAD, fails again, and the gate asks again.
    await until(host, 'test gate again', () => host.core.node('test_gate').phase === 'active' && host.core.node('test_gate').iter === 2, 20_000);
    expect(host.core.node('test').iter).toBe(2);
    expect(host.core.state.tests.get(fixed)).toBe('failed');
    // Now the loop is exhausted: the same choice routes on toward landing, which is the override.
    expect((await host.gateDecide('test_gate', 2, 'retest', 'flaky', null)).ok).toBe(true);
    expect(host.core.state.overrides.map((o) => [o.kind, o.sha])).toEqual([['test_override', fixed]]);
    await until(host, 'land gate', () => host.core.node('land_gate').phase === 'active', 20_000);
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] Agent polling does not depend on `ps` / `lsof`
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

describe('P2: process inspection is injectable and its failure is survivable', () => {
  it('a process snapshot that rejects (spawn EPERM) does not stop polling: the thread is still found and a blocked status still seen', async () => {
    const rex = new FakeRex();
    const procs = {
      snapshot: async () => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      },
      openFiles: async () => [],
    };
    const { host } = await setup(single('codex'), { rex, procs });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    const block = host.core.node('worker').blockId!;
    const pane = rex.panes.get(block)!;
    // The thread is still found (rollout evidence needs no process tools) ...
    writeRollout('thread-noprocs', host.checkoutOf(host.core.def('worker') as never)!, pane.argv[1]!);
    await until(host, 'session captured', () => host.core.node('worker').sessionId === 'thread-noprocs', 10_000);
    // ... and the poll goes on to read the pane's status.
    pane.records = [{ state: 'blocked', updated_at: new Date().toISOString(), owner: { pid: pane.fg!.pid, name: 'codex' }, msg: 'approve?' } as ProgramRecord];
    await until(host, 'blocked', () => host.liveWaiting().has('worker'), 10_000);
  });

  it('agy: the conversation is found from the open files the injected inspector reports (no lsof)', async () => {
    const convDir = path.join(process.env.ANTIGRAVITY_APP_DATA_DIR!, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const rex = new FakeRex();
    rex.agentName = 'agy';
    let agentPid = -1;
    const asked: number[][] = [];
    const procs = {
      snapshot: async () => new Map([[agentPid + 1, { pid: agentPid + 1, ppid: agentPid, cpu: 0, comm: 'node', args: 'node tool' }]]),
      openFiles: async (pids: readonly number[]) => {
        asked.push([...pids]);
        return pids.includes(agentPid) ? [path.join(fs.realpathSync(convDir), 'conv-r3.db-wal'), '/dev/null'] : [];
      },
    };
    const { host } = await setup(single('agy'), { rex, procs });
    await until(host, 'spawned', () => host.core.node('worker').spawn === 'done');
    fs.writeFileSync(path.join(convDir, 'conv-elsewhere.db'), '');
    fs.writeFileSync(path.join(convDir, 'conv-r3.db'), '');
    agentPid = rex.panes.get(host.core.node('worker').blockId!)!.fg!.pid;
    await until(host, 'session captured', () => host.core.node('worker').sessionId === 'conv-r3', 10_000);
    expect(asked.some((p) => p.includes(agentPid) && p.includes(agentPid + 1))).toBe(true);
  });
});
