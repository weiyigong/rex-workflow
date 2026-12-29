/**
 * Regression tests for the landing / test / gate / Re-integrate / stop findings of the independent
 * review. They drive a real RunHost over temp git repos with shell and
 * gate nodes only, against a stub Rex client (no Rex server, no daemon, no agents).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { agree } from './helpers/decision.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

let tmp = '';
const savedState = process.env.REX_WF_STATE_DIR;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-landing-'));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
});

afterAll(() => {
  if (savedState === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = savedState;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Rex stand-in: one session with one (canvas) pane, nothing else. */
const fakeRex = {
  server: undefined,
  createSession: async () => ({ session_id: 'sess-1', block_ids: ['blk-canvas'] }),
  blockExists: async () => true,
  sessionExists: async () => true,
  process: async () => ({ foreground: null }),
} as unknown as RexClient;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

let seq = 0;
async function setup(raw: object, onUpdate?: (s: RunSnapshot) => void) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const runId = `r-land-${seq}`;
  const workflow = WorkflowSchema.parse(raw);
  await createRun({ repo, runId, workflow, agents: {}, source: null, input: 'x', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: fakeRex, onUpdate });
  return { repo, host, integ: host.paths.integrationDir, branch: host.paths.integrationBranch };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Drive passes until `pred`, then let the pass in flight finish (as a canvas sees it: after publish). */
async function until(host: RunHost, what: string, pred: () => boolean, ms = 20_000): Promise<void> {
  const t0 = Date.now();
  const busy = () => (host as unknown as { running: boolean }).running;
  while (!pred() || busy()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify([...host.core.state.holds.values()])}`);
    if (!busy()) await host.kick();
    await sleep(40);
  }
}

const pending = (host: RunHost, id: string) => host.core.node(id).phase === 'active';

/** Approve a landing choice through its 2-step confirm. */
async function approve(host: RunHost, gate: string, choice = 'approved') {
  const iter = host.core.node(gate).iter;
  return agree(host, gate, iter, choice);
}

const COMMIT_F = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
const LAND = 'git merge --ff-only "$WF_APPROVED_SHA"';

function pipeline(testCwd: 'repo' | 'integration', landCmd = LAND) {
  return {
    version: 1,
    name: 'landing',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      // A real check (`true` would record the tests as SKIPPED, see testStatus.test.ts).
      { id: 'test', type: 'shell', cwd: testCwd, role: 'test', cmd: 'test -f a.txt' },
      { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: landCmd },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'integrate' },
      { from: 'integrate.ok', to: 'test' },
      { from: 'test.ok', to: 'land_gate' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

describe('P1: role "test" outside the integration checkout never qualifies a SHA', () => {
  it('a repo-cwd test records no outcome, warns, and cannot open landing', async () => {
    const { host } = await setup(pipeline('repo'));
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    expect(host.core.state.tests.size).toBe(0);
    expect(fs.existsSync(path.join(host.paths.iterDir('test', 1), 'test-sha'))).toBe(false);
    expect((host.snapshot().warnings ?? []).some((w) => w.includes('role "test" runs in the "repo" checkout'))).toBe(true);
    expect(host.core.node('test').completed?.summary).toMatch(/not run in the integration checkout/);
    await expect(host.gateDecide('land_gate', 1, 'approved', null, null)).rejects.toThrow(/was never tested/);
  });

  it('an integration-cwd test qualifies exactly the tested HEAD and lands it', async () => {
    const { repo, host, branch } = await setup(pipeline('integration'));
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    const head = sh(repo, 'rev-parse', branch);
    expect(host.core.state.tests.get(head)).toBe('passed');
    expect((await approve(host, 'land_gate')).ok).toBe(true);
    await until(host, 'end', () => host.ended);
    expect(host.core.state.ended?.outcome).toBe('completed');
    expect(sh(repo, 'rev-parse', 'main')).toBe(head);
    expect(JSON.parse(fs.readFileSync(host.paths.refsFile, 'utf8')).landed_sha).toBe(head);
  });
});

describe('P1: a land command is verified against the approved SHA', () => {
  it('exit 0 without landing holds instead of recording landed_sha; completes once the base is there', async () => {
    const { repo, host, branch } = await setup(pipeline('integration', 'true'));
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    const approved = sh(repo, 'rev-parse', branch);
    expect((await approve(host, 'land_gate')).ok).toBe(true);
    await until(host, 'land hold', () => host.core.isHeld('land'));
    const hold = [...host.core.state.holds.values()].find((h) => h.node === 'land')!;
    expect(hold.detail).toMatch(/exited 0 but main is at .* not the approved/);
    expect(host.core.node('land').phase).toBe('active');
    const refs = fs.existsSync(host.paths.refsFile) ? JSON.parse(fs.readFileSync(host.paths.refsFile, 'utf8')) : {};
    expect(refs.landed_sha).toBeUndefined();
    // Clearing the hold without landing re-verifies and holds again.
    await recover(host, 'land', 'clear', {});
    await until(host, 'land hold again', () => host.core.isHeld('land'));
    expect(host.core.node('land').phase).toBe('active');
    // Land it by hand, then clear: the engine verifies and completes.
    sh(repo, 'merge', '-q', '--ff-only', approved);
    await recover(host, 'land', 'clear', {});
    await until(host, 'end', () => host.ended);
    expect(host.core.state.ended?.outcome).toBe('completed');
    expect(JSON.parse(fs.readFileSync(host.paths.refsFile, 'utf8')).landed_sha).toBe(approved);
  });
});

function overrideFlow() {
  return {
    version: 1,
    name: 'override',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'false' },
      {
        id: 'test_gate',
        type: 'gate',
        choices: [
          { id: 'override', label: 'Override', note: 'optional' },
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
      { from: 'test_gate.override', to: 'land_gate' },
      { from: 'test_gate.stop', to: 'dropped' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

describe('P1: test overrides are pinned to the failed SHA', () => {
  it('refuses an override once the integration moved past the failed commit', async () => {
    const { repo, host, integ, branch } = await setup(overrideFlow());
    await until(host, 'test gate', () => pending(host, 'test_gate'));
    const failedAt = sh(repo, 'rev-parse', branch);
    expect(host.core.state.tests.get(failedAt)).toBe('failed');
    sh(integ, 'commit', '-q', '--allow-empty', '-m', 'untested change');
    const moved = sh(repo, 'rev-parse', branch);
    await expect(host.gateDecide('test_gate', 1, 'override', null, null)).rejects.toThrow(/moved since the tests failed/);
    expect(host.core.state.overrides).toEqual([]);
    expect(host.core.node('test_gate').phase).toBe('active');
    // Back at the failed commit, the override is recorded for exactly that SHA ...
    sh(integ, 'reset', '-q', '--hard', failedAt);
    expect((await host.gateDecide('test_gate', 1, 'override', 'known flaky', null)).ok).toBe(true);
    expect(host.core.state.overrides.map((o) => [o.kind, o.sha])).toEqual([['test_override', failedAt]]);
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    // ... and does not cover a commit that appears after it.
    sh(integ, 'reset', '-q', '--hard', moved);
    await expect(host.gateDecide('land_gate', 1, 'approved', null, null)).rejects.toThrow(/moved since this gate opened/);
    await expect(host.gateDecide('land_gate', 1, 'approved', null, null)).rejects.toThrow(/was never tested/);
    sh(integ, 'reset', '-q', '--hard', failedAt);
    await expect(host.gateDecide('land_gate', 1, 'approved', null, null)).rejects.toThrow(/moved since this gate opened/);
    expect((await approve(host, 'land_gate')).ok).toBe(true);
    await until(host, 'end', () => host.ended);
    expect(sh(repo, 'rev-parse', 'main')).toBe(failedAt);
  });
});

function simpleGate() {
  return {
    version: 1,
    name: 'gate',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'integrate' },
      { from: 'integrate.ok', to: 'land_gate' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

describe('P2: gate decisions are serialized', () => {
  it('of two concurrent decisions exactly one is committed', async () => {
    const { host } = await setup(simpleGate());
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    const ask = await host.gateDecide('land_gate', 1, 'approved', null, null);
    expect(ask.ok).toBe(false);
    const sha = ask.ok ? null : ask.needs_confirm.integration_sha;
    const consent = ask.ok ? null : { confirm_sha: sha, audit_version: ask.needs_confirm.audit_version };
    const results = await Promise.allSettled([host.gateDecide('land_gate', 1, 'approved', null, consent), host.gateDecide('land_gate', 1, 'rejected', 'no')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results[1] as PromiseRejectedResult).reason.message).toMatch(/not pending/);
    expect(host.core.state.gateDecisions.map((g) => g.choice)).toEqual(['approved']);
    expect(host.core.state.approvedSha).toBe(sha);
  });

  it('refuses a decision once the run is stopped', async () => {
    const { host } = await setup(simpleGate());
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    await host.stop();
    await expect(host.gateDecide('land_gate', 1, 'rejected', null, null)).rejects.toThrow(/run has ended/);
    expect(host.core.state.gateDecisions).toEqual([]);
  });
});

/** `lead`-style integration: rounds accumulate on the branch (never reset to the base). */
function accumulating() {
  return {
    version: 1,
    name: 'lead_like',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'round_integrate', type: 'shell', cwd: 'integration', cmd: '[ -f f1.txt ] || { echo round1 > f1.txt && git add f1.txt && git commit -qm round1; }' },
      { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'round_integrate' },
      { from: 'round_integrate.ok', to: 'land_gate' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

async function toBaseMoved(file: string, content: string) {
  const ctx = await setup(accumulating());
  const { repo, host } = ctx;
  await until(host, 'land gate', () => pending(host, 'land_gate'));
  fs.writeFileSync(path.join(repo, file), content);
  sh(repo, 'add', file);
  sh(repo, 'commit', '-qm', `base moved: ${file}`);
  const newBase = sh(repo, 'rev-parse', 'main');
  expect((await approve(host, 'land_gate')).ok).toBe(true);
  await until(host, 'base_moved hold', () => [...host.core.state.holds.values()].some((h) => h.reason === 'base_moved'));
  return { ...ctx, newBase };
}

describe('P2: Re-integrate incorporates the new base', () => {
  it('merges the new base into the integration branch, keeping integrated rounds, and lands', async () => {
    const { repo, host, branch, newBase } = await toBaseMoved('b.txt', 'unrelated\n');
    const before = sh(repo, 'rev-parse', branch);
    await recover(host, 'land', 'reintegrate', {});
    // The integration now contains both the new base and the round integrated before.
    sh(repo, 'merge-base', '--is-ancestor', newBase, branch);
    sh(repo, 'merge-base', '--is-ancestor', before, branch);
    expect(sh(repo, 'show', `${branch}:f1.txt`)).toBe('round1');
    expect(host.core.state.approvedSha).toBeNull();
    await until(host, 'land gate again', () => pending(host, 'land_gate') && host.core.node('land_gate').iter === 2);
    expect((await approve(host, 'land_gate')).ok).toBe(true);
    await until(host, 'end', () => host.ended);
    expect(host.core.state.ended?.outcome).toBe('completed');
    expect(sh(repo, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', branch));
  });

  it('on a conflict leaves the integration untouched and the run held', async () => {
    const { repo, host, integ, branch } = await toBaseMoved('f1.txt', 'base version\n');
    const before = sh(repo, 'rev-parse', branch);
    await expect(recover(host, 'land', 'reintegrate', {})).rejects.toThrow(/conflicts; nothing was changed/);
    expect(sh(repo, 'rev-parse', branch)).toBe(before);
    expect(sh(integ, 'status', '--porcelain')).toBe('');
    expect([...host.core.state.holds.values()].some((h) => h.reason === 'base_moved')).toBe(true);
  });

  it('refuses while a command is rewriting the integration branch', async () => {
    const wf = accumulating();
    (wf.nodes[1] as { cmd: string }).cmd = 'sleep 15'; // still at it when a busy computer gets to the question
    const { repo, host, branch } = await setup(wf);
    await until(host, 'integrate running', () => host.core.node('round_integrate').shell === 'started');
    sh(repo, 'commit', '-q', '--allow-empty', '-m', 'base moved');
    host.emit({ t: 'hold', id: 'round_integrate:1:base_moved', node: 'round_integrate', iter: 1, reason: 'base_moved', detail: 'test' });
    const before = sh(repo, 'rev-parse', branch);
    await expect(recover(host, 'round_integrate', 'reintegrate', {})).rejects.toThrow(/updating the integration branch right now/);
    expect(sh(repo, 'rev-parse', branch)).toBe(before);
  });
});

describe('P2: stop publishes the final state', () => {
  it('an idle host broadcasts the stopped snapshot with no gate waiting', async () => {
    const snaps: RunSnapshot[] = [];
    const { host } = await setup(simpleGate(), (s) => snaps.push(s));
    await until(host, 'land gate', () => pending(host, 'land_gate'));
    expect(snaps.at(-1)?.nodes.find((n) => n.id === 'land_gate')?.status).toBe('waiting on you');
    const count = snaps.length;
    await host.stop();
    expect(snaps.length).toBeGreaterThan(count);
    const last = snaps.at(-1)!;
    expect(last.state).toBe('ended');
    const gate = last.nodes.find((n) => n.id === 'land_gate')!;
    expect(gate.status).toBe('cancelled');
    expect(gate.holds).toEqual([]);
    expect(gate.manual_ports).toEqual([]);
  });
});
