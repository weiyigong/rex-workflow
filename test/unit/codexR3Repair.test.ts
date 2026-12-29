/**
 * Regression tests for the verifier findings on the third review's fixes (lane A2-discovery repair).
 * They drive a real RunHost over temp git repos with shell and gate nodes only, against a stub Rex
 * client (no Rex server, no daemon, no agents).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

let tmp = '';
const savedState = process.env.REX_WF_STATE_DIR;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-r3repair-'));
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
async function setup(raw: object) {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const workflow = WorkflowSchema.parse(raw);
  expect(validateWorkflow(raw).diagnostics.filter((d) => d.level === 'error')).toEqual([]);
  await createRun({ repo, runId: `r-r3repair-${seq}`, workflow, agents: {}, source: null, input: 'x', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, `r-r3repair-${seq}`, { rex: fakeRex });
  return { repo, host, integ: host.paths.integrationDir, branch: host.paths.integrationBranch };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(host: RunHost, what: string, pred: () => boolean, ms = 20_000): Promise<void> {
  const t0 = Date.now();
  const busy = () => (host as unknown as { running: boolean }).running;
  while (!pred() || busy()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify([...host.core.state.holds.values()])}`);
    if (!busy()) await host.kick();
    await sleep(40);
  }
}

const pendingAt = (host: RunHost, id: string, iter: number) => host.core.node(id).phase === 'active' && host.core.node(id).iter === iter;

/** Decide a landing-capable choice through its 2-step confirm; returns the SHA the confirm bar showed. */
async function decideConfirmed(host: RunHost, gate: string, iter: number, choice: string, note: string | null): Promise<string | null> {
  const first = await host.gateDecide(gate, iter, choice, note, null);
  expect(first.ok).toBe(false);
  if (first.ok) throw new Error('unreachable');
  const sha = first.needs_confirm.integration_sha;
  expect((await host.gateDecide(gate, iter, choice, note, { confirm_sha: sha ?? 'none', audit_version: first.needs_confirm.audit_version })).ok).toBe(true);
  return sha;
}

const COMMIT_F = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
const LAND = 'git merge --ff-only "$WF_APPROVED_SHA"';

// -----------------------------------------------------------------------------------------------
// [P2 repair] A retest whose loop exhausts straight into the land shell is not refused as untested
// -----------------------------------------------------------------------------------------------

/** test.fail -> test_gate; its retest loop has one traversal, then exhausts straight into `land`. */
function exhaustToLand() {
  return {
    version: 1,
    name: 'exhaust-to-land',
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
      { from: 'test_gate.retest', to: 'test', loop: true, max_traversals: 1, on_exhausted: 'land' },
      { from: 'test_gate.stop', to: 'dropped' },
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

/** A retest loop to a test whose `ok` lands directly (an earlier gate already approved the work). */
function testThenLand() {
  return {
    version: 1,
    name: 'test-then-land',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      { id: 'review', type: 'gate' },
      { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'test -f fixed.txt' },
      {
        id: 'test_gate',
        type: 'gate',
        choices: [
          { id: 'retest', label: 'Re-run the tests' },
          { id: 'stop', label: 'Stop' },
        ],
      },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'integrate' },
      { from: 'integrate.ok', to: 'review' },
      { from: 'review.approved', to: 'test' },
      { from: 'review.rejected', to: 'dropped' },
      { from: 'test.ok', to: 'land' },
      { from: 'test.fail', to: 'test_gate' },
      { from: 'test_gate.retest', to: 'test', loop: true, max_traversals: 2, on_exhausted: 'dropped' },
      { from: 'test_gate.stop', to: 'dropped' },
      { from: 'land.ok', to: 'done' },
    ],
  };
}

describe('P2 repair: the untested-HEAD refusal applies only to a choice that lands now', () => {
  it('on_exhausted -> land, HEAD unchanged: the first retest re-runs the test (no override); the exhausted one is the override and lands', async () => {
    const { repo, host, branch } = await setup(exhaustToLand());
    await until(host, 'test gate', () => pendingAt(host, 'test_gate', 1));
    const failedAt = sh(repo, 'rev-parse', branch);
    expect(host.core.state.tests.get(failedAt)).toBe('failed');
    // Landing-capable (conservatively): it still asks for the confirm, but is not refused as untested.
    expect(await decideConfirmed(host, 'test_gate', 1, 'retest', null)).toBe(failedAt);
    expect(host.core.state.overrides).toEqual([]);
    await until(host, 'test gate again', () => pendingAt(host, 'test_gate', 2));
    expect(host.core.node('test').iter).toBe(2);
    // Exhausted now: the retest routes straight to land, which is the override for the failed SHA.
    expect(await decideConfirmed(host, 'test_gate', 2, 'retest', 'flaky')).toBe(failedAt);
    expect(host.core.state.overrides.map((o) => [o.kind, o.sha])).toEqual([['test_override', failedAt]]);
    await until(host, 'landed', () => host.core.state.ended !== null);
    expect(host.core.state.ended?.outcome).not.toBe('stopped');
    expect(sh(repo, 'rev-parse', 'main')).toBe(failedAt);
  });

  it('on_exhausted -> land, HEAD moved by a manual fix: the retest is regenerated once, then accepted and re-tests the new HEAD', async () => {
    const { repo, host, integ, branch } = await setup(exhaustToLand());
    await until(host, 'test gate', () => pendingAt(host, 'test_gate', 1));
    sh(integ, 'commit', '-q', '--allow-empty', '-m', 'fix attempt');
    const fixed = sh(repo, 'rev-parse', branch);
    await expect(host.gateDecide('test_gate', 1, 'retest', null, null)).rejects.toThrow(/moved since this gate opened/);
    // gate.md was regenerated for the new HEAD: deciding again is not refused as "never tested".
    expect(await decideConfirmed(host, 'test_gate', 1, 'retest', null)).toBe(fixed);
    expect(host.core.state.overrides).toEqual([]);
    await until(host, 'test gate again', () => pendingAt(host, 'test_gate', 2));
    expect(host.core.state.tests.get(fixed)).toBe('failed');
  });

  it('a retest loop into a test whose ok lands directly is not refused for the failed HEAD (the test re-runs first)', async () => {
    const { repo, host, integ, branch } = await setup(testThenLand());
    await until(host, 'review gate', () => pendingAt(host, 'review', 1));
    await decideConfirmed(host, 'review', 1, 'approved', null);
    await until(host, 'test gate', () => pendingAt(host, 'test_gate', 1));
    const failedAt = sh(repo, 'rev-parse', branch);
    expect(host.core.state.tests.get(failedAt)).toBe('failed');
    // Fix the tests on the integration branch, then re-run them.
    fs.writeFileSync(path.join(integ, 'fixed.txt'), 'ok\n');
    sh(integ, 'add', 'fixed.txt');
    sh(integ, 'commit', '-qm', 'fix');
    const fixed = sh(repo, 'rev-parse', branch);
    await expect(host.gateDecide('test_gate', 1, 'retest', null, null)).rejects.toThrow(/moved since this gate opened/);
    expect(await decideConfirmed(host, 'test_gate', 1, 'retest', null)).toBe(fixed);
    expect(host.core.state.overrides).toEqual([]);
    await until(host, 'landed', () => host.core.state.ended !== null);
    expect(host.core.state.tests.get(fixed)).toBe('passed');
    expect(sh(repo, 'rev-parse', 'main')).toBe(fixed);
  });
});
