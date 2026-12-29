/**
 * Third Codex review, delivery lane: consent is bound to the hold the human saw, the slot binding is
 * re-checked right before a send, a spawn replacing a gone pane drops the holds about that pane, and
 * Restart fresh of a reusing node starts a new session in a new pane.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentDefinition } from '../../src/schema/agents.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { unconfirmedPid } from '../../src/canvas/app.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../src/engine/rexClient.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-r3-delivery-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_FAKE_AGENT;
  process.env.CODEX_HOME = path.join(tmp, 'codex-home');
  process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(tmp, 'agy-data');
  // Any accidental real Rex call fails instead of reaching a server.
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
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
  /** Awaited inside every status query: a test changes the run under the engine's feet. */
  onStatus: ((block: string) => Promise<void> | void) | null = null;
  private n = 0;
  private pid = 70000;

  addPane(label: string, fg: { pid: number; name: string } | null, records: ProgramRecord[] = []): string {
    const id = `blk-${++this.n}`;
    this.panes.set(id, { label, argv: [], fg, records });
    return id;
  }
  idle(pid: number, name = 'claude'): ProgramRecord[] {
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
    await this.onStatus?.(b);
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
      const id = this.addPane(leaf.label, { pid, name: 'claude' }, this.idle(pid));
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

const AGENTS: Record<string, AgentDefinition> = { claude: AgentDefinitionSchema.parse({ provider: 'claude' }) };

let seq = 0;
async function setup(raw: object, o: { bindings?: Record<string, string>; rex?: FakeRex } = {}) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const runId = `r-r3d-${seq}`;
  const rex = o.rex ?? new FakeRex();
  await createRun({ repo, runId, workflow: WorkflowSchema.parse(raw), agents: AGENTS, source: null, input: 'build the widget', params: {}, bindings: o.bindings ?? {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 } });
  return { host, rex };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const busy = (host: RunHost) => (host as unknown as { running: boolean }).running;

async function until(host: RunHost, what: string, pred: () => boolean, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!pred() || busy(host)) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify([...host.core.state.holds.values()])}`);
    if (!busy(host)) await host.kick();
    await sleep(30);
  }
}

async function settle(host: RunHost, passes = 4): Promise<void> {
  for (let i = 0; i < passes; i++) {
    await host.kick();
    await sleep(20);
  }
}

function finish(host: RunHost, node: string, iter: number): void {
  const dir = host.paths.iterDir(node, iter);
  const input = JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8')) as { ticket: string; generation: number };
  const result = { ticket: input.ticket, generation: input.generation, status: 'ok', verdicts: ['done'], data: {}, summary: 'finished', error: null, session_id: null, brief_sha: null, output_path: null, artifacts: [], completed_at: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
}

const holdsOf = (host: RunHost, node: string) => [...host.core.state.holds.values()].filter((h) => h.node === node);
const active = (host: RunHost, id: string) => host.core.node(id).phase === 'active';
const pointers = (rex: FakeRex, block: string) => rex.sent.filter((s) => s.block === block && s.text.startsWith('[rex-wf '));

const attachFlow = () => ({
  version: 1,
  name: 'attach',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'helper', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'helper' },
    { from: 'helper.done', to: 'done' },
  ],
});

const reuseFlow = () => ({
  version: 1,
  name: 'reuse',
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
});

/** reuseFlow with a's pane taken over by an editor once a finished: b is held pane_not_ready. */
async function reuseHeldByEditor() {
  const { host, rex } = await setup(reuseFlow());
  await until(host, 'a spawned', () => host.core.node('a').spawn === 'done');
  const blk = host.core.node('a').blockId!;
  const aSession = host.core.node('a').sessionId!;
  rex.panes.get(blk)!.fg = { pid: 99123, name: 'vim' };
  rex.panes.get(blk)!.records = [];
  finish(host, 'a', 1);
  await until(host, 'b held', () => active(host, 'b') && holdsOf(host, 'b').length > 0);
  expect(holdsOf(host, 'b')[0]!.reason).toBe('pane_not_ready');
  return { host, rex, blk, aSession };
}

// -----------------------------------------------------------------------------------------------
// [P1] Delivery consent is bound to the hold the human actually saw
// -----------------------------------------------------------------------------------------------

describe('P1: delivery consent needs the explicit hold id', () => {
  it('a plain Clear sent for a no-agent hold never consents to the editor that replaced it', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4400, name: 'zsh' }, []);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'no-agent hold', () => holdsOf(host, 'helper').length > 0);
    expect(unconfirmedPid(holdsOf(host, 'helper')[0]!.id)).toBeNull(); // what the canvas menu showed
    // Before the human picks "Clear", an editor takes the foreground and the hold is replaced.
    rex.panes.get(block)!.fg = { pid: 5150, name: 'vim' };
    await until(host, 'unconfirmed hold', () => holdsOf(host, 'helper').some((h) => unconfirmedPid(h.id) === 5150));
    const unconfirmed = holdsOf(host, 'helper')[0]!;
    // The plain Clear (canvas without a hold id, or `rex-wf recover … clear` without --hold) is refused.
    await expect(recover(host, 'helper', 'clear', {})).rejects.toThrow(`--hold ${unconfirmed.id}`);
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
    expect(holdsOf(host, 'helper').map((h) => h.id)).toEqual([unconfirmed.id]);
    const events = readEvents(host.paths.eventsFile);
    expect(events.some((e) => e.t === 'hold_cleared' && e.id === unconfirmed.id)).toBe(false);
    // "Deliver anyway (pid 5150)" names exactly that hold: that is the consent.
    await recover(host, 'helper', 'clear', { hold: unconfirmed.id });
    await until(host, 'delivered into the editor', () => pointers(rex, block).length === 1);
  });

  it('a plain Clear clears the ordinary holds next to a delivery-safety hold, never that one', async () => {
    const rex = new FakeRex();
    const block = rex.addPane('mine', { pid: 4401, name: 'vim' }, []);
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: block } });
    await until(host, 'unconfirmed hold', () => holdsOf(host, 'helper').some((h) => unconfirmedPid(h.id) === 4401));
    const unconfirmed = holdsOf(host, 'helper')[0]!;
    host.emit({ t: 'hold', id: 'helper:1:no_done_after_nudge', node: 'helper', iter: 1, reason: 'no_done_after_nudge', detail: 'x' });
    await recover(host, 'helper', 'clear', {});
    expect(holdsOf(host, 'helper').map((h) => h.id)).toEqual([unconfirmed.id]);
    await settle(host);
    expect(pointers(rex, block)).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------------------------
// [P1] The slot binding is re-checked right before the send
// -----------------------------------------------------------------------------------------------

describe('P1: a Rebind during pane inspection', () => {
  it('sends nothing to the old pane; the task goes to the newly bound one', async () => {
    const rex = new FakeRex();
    const oldBlock = rex.addPane('old', { pid: 4500, name: 'claude' }, rex.idle(4500));
    const newBlock = rex.addPane('new', { pid: 4501, name: 'claude' }, rex.idle(4501));
    const { host } = await setup(attachFlow(), { rex, bindings: { helper: oldBlock } });
    // While the engine awaits the old pane's status, the human rebinds the slot (and it completes).
    rex.onStatus = async (b) => {
      if (b !== oldBlock) return;
      rex.onStatus = null;
      await recover(host, 'helper', 'rebind', { block_id: newBlock });
    };
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    expect(pointers(rex, oldBlock)).toHaveLength(0);
    expect(pointers(rex, newBlock)).toHaveLength(1);
    expect(host.core.state.bindings.get('helper')).toBe(newBlock);
    const sends = readEvents(host.paths.eventsFile).filter((e) => e.t === 'send_intent' || e.t === 'send_done');
    expect(sends.every((e) => (e as { block_id: string }).block_id === newBlock)).toBe(true);
    expect(holdsOf(host, 'helper')).toHaveLength(0);
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] A spawn that replaces a gone pane drops the holds about that pane
// -----------------------------------------------------------------------------------------------

describe('P2: switching from a gone reuse pane to a spawn', () => {
  it('clears the superseded pane_not_ready hold, so the replacement pane is not shown as needing you', async () => {
    const { host, rex, blk } = await reuseHeldByEditor();
    rex.panes.delete(blk); // the pane (and its editor) goes away
    await until(host, 'b spawned', () => host.core.node('b').spawn === 'done');
    expect(holdsOf(host, 'b')).toHaveLength(0);
    expect(host.core.node('b').blockId).not.toBe(blk);
    expect(rex.panes.has(host.core.node('b').blockId!)).toBe(true);
  });
});

// -----------------------------------------------------------------------------------------------
// [P2] Restart fresh of a reusing node starts a new session in a new pane
// -----------------------------------------------------------------------------------------------

describe('P2: Restart fresh bypasses the reused session for that activation', () => {
  it('spawns a new pane with a new session instead of waiting on (or resuming) the root pane', async () => {
    const { host, rex, blk, aSession } = await reuseHeldByEditor();
    await recover(host, 'b', 'restart', {});
    await until(host, 'b iteration 2 spawned', () => host.core.node('b').iter === 2 && host.core.node('b').spawn === 'done');
    expect(holdsOf(host, 'b')).toHaveLength(0);
    const fresh = host.core.node('b').blockId!;
    expect(fresh).not.toBe(blk);
    expect(rex.panes.get(blk)!.fg!.name).toBe('vim'); // the root's pane (the human's editor) is left alone
    const argv = rex.panes.get(fresh)!.argv.join(' ');
    expect(argv).not.toContain('--resume');
    expect(argv).not.toContain(aSession);
    expect(pointers(rex, blk)).toHaveLength(0);
    // The chain follows the new session: the root now points at the fresh pane and session.
    expect(host.core.node('a').blockId).toBe(fresh);
    expect(host.core.node('a').sessionId).toBe(host.core.node('b').sessionId);
    expect(host.core.node('b').sessionId).not.toBe(aSession);
  });

  it('with the root pane gone, still starts fresh rather than resuming the root session', async () => {
    const { host, rex, blk, aSession } = await reuseHeldByEditor();
    rex.panes.delete(blk);
    // Restart before any pass sees the pane gone.
    await recover(host, 'b', 'restart', {});
    await until(host, 'b iteration 2 spawned', () => host.core.node('b').iter === 2 && host.core.node('b').spawn === 'done');
    const argv = rex.panes.get(host.core.node('b').blockId!)!.argv.join(' ');
    expect(argv).not.toContain('--resume');
    expect(argv).not.toContain(aSession);
  });

  it('the fresh intent survives a daemon restart (replayed from the event log)', async () => {
    const { host, rex } = await reuseHeldByEditor();
    // Log the restart and the activation, then reopen the host as a restarted daemon would.
    host.emit({ t: 'node_reactivate', node: 'b', reason: 'restart' });
    host.dispose();
    const again = RunHost.open(host.paths.repo, host.runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 } });
    const plan = (n: number) => (again as unknown as { sessionPlan(node: unknown, iter: number): { resumeId: string | null } }).sessionPlan(again.core.def('b'), n);
    await until(again, 'b iteration 2 spawned', () => again.core.node('b').iter === 2 && again.core.node('b').spawn === 'done');
    expect(rex.panes.get(again.core.node('b').blockId!)!.argv.join(' ')).not.toContain('--resume');
    const reopened = RunHost.open(again.paths.repo, again.runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 } });
    // Its own session (this activation already ran) is what a Resume continues: never the root's old one.
    expect(plan(2).resumeId).toBe(again.core.node('b').sessionId);
    expect((reopened as unknown as { freshIters: Set<string> }).freshIters.has('b:2')).toBe(true);
    again.dispose();
    reopened.dispose();
  });
});
