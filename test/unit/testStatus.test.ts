/**
 * M5a test_status: a no-op test command records SKIPPED (never "passed"), and landing such a commit
 * needs an explicit acknowledgment pinned to that SHA. Drives a real RunHost over temp git repos with
 * shell / gate / report nodes only, against a stub Rex client (no Rex server, no daemon, no agents).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Term, type Key } from '../../src/canvas/term.ts';
import { RunCore, mergeTestStatus } from '../../src/engine/core.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { approvedTestStatus, render } from '../../src/engine/render.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import type { ConfirmInfo, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { isNoopTestCmd, renderParamsOnly } from '../../src/schema/template.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { AUDIT, agree, later, needs } from './helpers/decision.ts';

let tmp = '';
const savedState = process.env.REX_WF_STATE_DIR;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-teststatus-'));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
});

afterAll(() => {
  if (savedState === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = savedState;
  fs.rmSync(tmp, { recursive: true, force: true });
});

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
async function setup(raw: object, params: Record<string, string> = {}, input = 'x') {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  const runId = `r-ts-${seq}`;
  const workflow = WorkflowSchema.parse(raw);
  await createRun({ repo, runId, workflow, agents: {}, source: null, input, params, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const host = RunHost.open(repo, runId, { rex: fakeRex });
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

const pending = (host: RunHost, id: string) => host.core.node(id).phase === 'active';
const events = (host: RunHost) => readEvents(host.paths.eventsFile);

const COMMIT_F = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
const LAND = 'git merge --ff-only "$WF_APPROVED_SHA"';
const REPORT = '# Done\n\n- **Landed:** `{{run.approved_sha}}`\n- **Tests:** {{run.test_status}}\n';

function pipeline(testCmd: string | null, defaults: Record<string, string> = { test_cmd: 'true' }) {
  const test = testCmd === null ? [] : [{ id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: testCmd }];
  return {
    version: 1,
    name: 'ts',
    params: defaults,
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
      ...test,
      { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
      { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
      { id: 'report', type: 'report', template: REPORT },
      { id: 'done', type: 'end' },
      { id: 'dropped', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'integrate' },
      ...(testCmd === null ? [{ from: 'integrate.ok', to: 'land_gate' }] : [{ from: 'integrate.ok', to: 'test' }, { from: 'test.ok', to: 'land_gate' }, { from: 'test.fail', to: 'dropped' }]),
      { from: 'land_gate.approved', to: 'land' },
      { from: 'land_gate.rejected', to: 'dropped' },
      { from: 'land.ok', to: 'report' },
      { from: 'report.out', to: 'done' },
    ],
  };
}

async function atGate(raw: object, params: Record<string, string> = {}, input?: string) {
  const ctx = await setup(raw, params, input);
  await until(ctx.host, 'land gate', () => pending(ctx.host, 'land_gate'));
  return { ...ctx, head: sh(ctx.repo, 'rev-parse', ctx.branch) };
}

function needsConfirm(r: { ok: true } | { ok: false; needs_confirm: ConfirmInfo }): ConfirmInfo {
  if (r.ok) throw new Error('expected needs_confirm');
  return r.needs_confirm;
}

describe('isNoopTestCmd / renderParamsOnly', () => {
  it.each([
    ['', true],
    ['   ', true],
    ['(none)', true],
    [' true\n', true],
    [':', true],
    ['false', false],
    ['npm test', false],
    ['true && npm test', false],
    ['test -f a.txt', false],
    // Review finding: comment-only and trivially no-op commands run nothing either.
    ['# TODO', true],
    ['  # TODO: add tests\n\n# later\n', true],
    ['true;', true],
    [':;', true],
    ['true # nothing yet', true],
    ['exit 0', true],
    ['# x\ntrue\n', true],
    ['# x\nnpm test', false],
    ['pnpm test', false],
    ['true;npm test', false],
    ['true; npm test', false],
    ['true\nnpm test', false],
    ['true \\\nnpm test', false],
    ['true#x', false],
    ['exit 1', false],
    ['exit 0; npm test', false],
    ['npm test # unit', false],
    ['echo "#"', false],
    // Re-review: `;` also starts a new shell word, so a comment may follow it directly, and a
    // `;`-separated run of no-ops is still a no-op. (Same table as the Lua harness.)
    ['true;# TODO', true],
    ['true ; # TODO', true],
    ['true; :', true],
    [': ; true # x', true],
    ['exit 0 ; true;', true],
    [';', false],
    ['true;;', false],
    ['; true', false],
    ['true;#x\nnpm test', false],
    ['true; npm test # x', false],
    ['echo a;#b', false],
    // CRLF text: a comment holding the `\r` is still a comment (JS `.` stops at `\r`).
    ['# TODO\r\n', true],
    ['true # unit\r\n', true],
    ['true\r\n# placeholder\r\n', true],
    ['true;# TODO\r\n', true],
    ['true\r\nnpm test\r\n', false],
    ['npm test # unit\r\n', false],
  ])('%j → %s', (cmd, noop) => expect(isNoopTestCmd(cmd)).toBe(noop));

  it('a comment-only test command records SKIPPED end to end', async () => {
    const { host, head } = await atGate(pipeline('{{params.test_cmd}}'), { test_cmd: '# TODO' });
    expect(host.core.state.tests.get(head)).toBe('skipped');
    expect(needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null)).requires_ack).toBe(true);
  });

  it('renders params-only commands, and refuses anything else (an unresolved ref is not "unset")', () => {
    expect(renderParamsOnly('{{params.test_cmd}}', { test_cmd: '' })).toBe('(none)');
    expect(renderParamsOnly('{{ params.test_cmd }}', { test_cmd: 'true' })).toBe('true');
    expect(renderParamsOnly('true', {})).toBe('true');
    expect(renderParamsOnly('{{nodes.x.log}}', {})).toBeNull();
    expect(renderParamsOnly('{{params.a}} {{run.id}}', { a: 'x' })).toBeNull();
  });
});

describe('a no-op test command records SKIPPED', () => {
  it.each([
    ['cmd "true"', 'true', {}],
    ['param test_cmd "true" (template default)', '{{params.test_cmd}}', {}],
    ['param test_cmd ""', '{{params.test_cmd}}', { test_cmd: '' }],
    ['param test_cmd "(none)"', '{{params.test_cmd}}', { test_cmd: '(none)' }],
  ])('%s', async (_label, cmd, params) => {
    const { host, head } = await atGate(pipeline(cmd), params);
    expect(host.core.state.tests.get(head)).toBe('skipped');
    const iterDir = host.paths.iterDir('test', 1);
    expect(fs.existsSync(path.join(iterDir, 'test-skipped'))).toBe(true);
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toMatch(/rex-wf: no test command configured \(test_cmd=.*\): tests SKIPPED/);
    const done = events(host).find((e) => e.t === 'node_completed' && e.node === 'test');
    expect(done).toMatchObject({ verdicts: ['ok'], test_status: 'skipped', test_sha: head, summary: 'skipped: no test command' });
    const gateMd = fs.readFileSync(path.join(host.paths.iterDir('land_gate', 1), 'gate.md'), 'utf8');
    expect(gateMd).toContain('\nTests at this SHA: skipped\n  no test command ran at this commit\n');
  });

  it('a real command records passed / failed with test_status on the event', async () => {
    const ok = await atGate(pipeline('test -f f.txt'));
    expect(ok.host.core.state.tests.get(ok.head)).toBe('passed');
    expect(events(ok.host).find((e) => e.t === 'node_completed' && e.node === 'test')).toMatchObject({ test_status: 'passed' });
    expect(fs.readFileSync(path.join(ok.host.paths.iterDir('land_gate', 1), 'gate.md'), 'utf8')).toContain('Tests at this SHA: passed');
    const bad = await setup(pipeline('{{params.test_cmd}}'), { test_cmd: 'false' });
    await until(bad.host, 'end', () => bad.host.ended);
    const head = sh(bad.repo, 'rev-parse', bad.branch);
    expect(bad.host.core.state.tests.get(head)).toBe('failed');
    expect(events(bad.host).find((e) => e.t === 'node_completed' && e.node === 'test')).toMatchObject({ verdicts: ['fail'], test_status: 'failed' });
  });
});

describe('landing untested code needs a commit-pinned acknowledgment', () => {
  it('asks for the ack, refuses a plain confirm and a wrong-SHA ack, lands with the right ack', async () => {
    const { repo, host, head } = await atGate(pipeline('{{params.test_cmd}}'));
    const first = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect(first).toMatchObject({ integration_sha: head, requires_ack: true, tests: { status: 'skipped', outcomes: [{ node: 'test', status: 'skipped' }] } });
    expect(first.text).toMatch(/^Approve: [0-9a-f]{10} \(1 commit over main\); tests: SKIPPED \(no test command ran\); press A to land untested code$/);
    // Plain confirm (the old `y`): refused again with the same question.
    const plain = needsConfirm(await agree(host, 'land_gate', 1, 'approved', null, head));
    expect(plain).toEqual(first);
    // An ack for another SHA does not count.
    const wrong = needsConfirm(await agree(host, 'land_gate', 1, 'approved', null, head, 'deadbeef'));
    expect(wrong.requires_ack).toBe(true);
    // An ack without the confirm is not enough either.
    expect(needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null, { confirm_sha: null, audit_version: first.audit_version, ack_untested: head })).requires_ack).toBe(true);
    expect(host.core.state.overrides).toEqual([]);
    expect(pending(host, 'land_gate')).toBe(true);

    expect((await agree(host, 'land_gate', 1, 'approved', null, head, head)).ok).toBe(true);
    expect(host.core.state.overrides).toMatchObject([{ kind: 'untested_ack', node: 'land_gate', sha: head, note: 'landed without tests: no test command ran' }]);
    await until(host, 'end', () => host.ended);
    expect(host.core.state.ended?.outcome).toBe('completed');
    expect(sh(repo, 'rev-parse', 'main')).toBe(head);
    const summary = fs.readFileSync(host.paths.summaryFile, 'utf8');
    expect(summary).toContain(`- approved SHA: ${head}\n- tests at approved SHA: SKIPPED (acknowledged untested)\n`);
    expect(summary).toContain(`untested_ack land_gate @ ${head}: landed without tests: no test command ran`);
    const report = fs.readFileSync(path.join(host.paths.iterDir('report', 1), 'report.md'), 'utf8');
    expect(report).toContain('- **Tests:** SKIPPED (acknowledged untested)');
    expect(snapshotOverrides(host)).toEqual([expect.stringContaining('untested_ack land_gate')]);
  });

  // Phase 4a review, 1: a trailing argument, or a launcher in front, hid that nothing is run.
  const withArgv = (test: object) => {
    const wf = pipeline('x');
    return { ...wf, nodes: wf.nodes.map((n) => (n.id === 'test' ? { id: 'test', type: 'shell', cwd: 'integration', role: 'test', ...test } : n)) };
  };
  it.each<[object, string]>([
    [{ argv: ['sh', '-c', '{{params.test_cmd}}', '_', '{{run.input}}'] }, 'x'],
    [{ argv: ['true', '{{run.input}}'] }, 'x'],
    [{ argv: ['env', 'true'] }, 'x'],
    // Only the run can tell of these.
    [{ argv: ['sh', '-c', '{{run.input}}'] }, 'true'],
    [{ argv: ['env', '{{run.input}}', 'a'] }, 'true'],
    [{ cmd: 'true {{run.input}}' }, 'x'],
  ])('%j with the task %j tests nothing: skipped, and landing it takes the ack, also after a restart', async (test, input) => {
    const { host, repo, head } = await atGate(withArgv(test), {}, input);
    const done = events(host).find((e) => e.t === 'node_completed' && e.node === 'test');
    expect(done).toMatchObject({ test_status: 'skipped', test_sha: head });
    const again = RunHost.open(repo, host.paths.runId, { rex: fakeRex });
    for (const h of [host, again]) expect(needsConfirm(await h.gateDecide('land_gate', 1, 'approved', null))).toMatchObject({ integration_sha: head, requires_ack: true, tests: { status: 'skipped' } });
    expect(needsConfirm(await agree(host, 'land_gate', 1, 'approved', null, head)).requires_ack).toBe(true);
  });
  it('the same forms with a real test need no ack', async () => {
    for (const argv of [['sh', '-c', 'test -f "$1"', '_', '{{run.input}}'], ['env', 'A={{run.input}}', 'test', '-f', 'f.txt']]) {
      const { host } = await atGate(withArgv({ argv }), {}, 'f.txt');
      const c = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
      expect([c.tests.status, c.requires_ack]).toEqual(['passed', false]);
    }
  });

  it('a user note on the ack is recorded as the override note', async () => {
    const { host, head } = await atGate(pipeline('true'));
    expect((await agree(host, 'land_gate', 1, 'approved', 'docs only', head, head)).ok).toBe(true);
    expect(host.core.state.overrides).toMatchObject([{ kind: 'untested_ack', sha: head, note: 'docs only' }]);
  });

  it('the ack is pinned: a new commit afterwards hits the hard refusal', async () => {
    const { host, head, integ } = await atGate(pipeline('true'));
    const { audit_version } = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    sh(integ, 'commit', '--allow-empty', '-qm', 'later');
    await expect(host.gateDecide('land_gate', 1, 'approved', null, { confirm_sha: head, audit_version, ack_untested: head })).rejects.toThrow(/moved since this gate opened/);
    await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow(/was never tested/);
    const now = sh(integ, 'rev-parse', 'HEAD');
    await expect(host.gateDecide('land_gate', 1, 'approved', null, { confirm_sha: now, audit_version, ack_untested: now })).rejects.toThrow(/was never tested/);
    expect(host.core.state.overrides).toEqual([]);
    expect(fs.readFileSync(path.join(host.paths.iterDir('land_gate', 1), 'gate.md'), 'utf8')).toContain('Tests at this SHA: not run');
  });

  it('workflows without a test node are unchanged: plain confirm, no ack, no override', async () => {
    const { repo, host, head } = await atGate(pipeline(null));
    const c = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect(c.requires_ack).toBe(false);
    expect(c.tests.status).toBe('n/a');
    expect(c.text).toMatch(/; tests: not run$/);
    expect((await agree(host, 'land_gate', 1, 'approved', null, head)).ok).toBe(true);
    await until(host, 'end', () => host.ended);
    expect(sh(repo, 'rev-parse', 'main')).toBe(head);
    expect(host.core.state.overrides).toEqual([]);
    expect(fs.readFileSync(host.paths.summaryFile, 'utf8')).toContain('- tests at approved SHA: not run');
  });

  it('a passed test needs no ack', async () => {
    const { host, head } = await atGate(pipeline('test -f f.txt'));
    const c = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect(c).toMatchObject({ tests: { status: 'passed' } });
    expect(c.requires_ack).toBe(false);
    expect((await agree(host, 'land_gate', 1, 'approved', null, head)).ok).toBe(true);
  });

  // Review finding: gate → test → land decides before the tests ran, so the gate cannot ask for the ack;
  // the land step must not land the skipped commit anyway (and nothing may claim an acknowledgment).
  function testAfterGate(testCmd: string) {
    const wf = pipeline(null);
    return {
      ...wf,
      nodes: [...wf.nodes, { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: testCmd }],
      edges: [
        ...wf.edges.filter((e) => e.from !== 'land_gate.approved'),
        { from: 'land_gate.approved', to: 'test' },
        { from: 'test.ok', to: 'land' },
        { from: 'test.fail', to: 'dropped' },
      ],
    };
  }

  it('a skipped test after the landing gate holds the land step instead of landing unacknowledged', async () => {
    const { repo, host, head } = await atGate(testAfterGate('{{params.test_cmd}}'));
    const base = sh(repo, 'rev-parse', 'main');
    const c = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect(c.tests.status).toBe('not run');
    expect(c.requires_ack).toBe(false);
    expect((await agree(host, 'land_gate', 1, 'approved', null, head)).ok).toBe(true);
    await until(host, 'land hold', () => [...host.core.state.holds.values()].some((h) => h.node === 'land'));
    expect(host.core.state.tests.get(head)).toBe('skipped');
    const hold = [...host.core.state.holds.values()].find((h) => h.node === 'land')!;
    expect(hold.detail).toMatch(/tests were skipped at [0-9a-f]{10} \(no test command ran\) and nobody acknowledged landing untested code/);
    expect(sh(repo, 'rev-parse', 'main')).toBe(base);
    expect(host.ended).toBeFalsy();
    expect(host.core.state.overrides).toEqual([]);
    expect(approvedTestStatus(host.core)).toBe('SKIPPED'); // no ack exists, so the report must not claim one
  });

  // Review finding: the ack collected for a skipped smoke test must not cover a later real test that
  // failed at the same SHA. gate → decide (exit 1 → run the real test; exit 0 → land directly) means the
  // gate lands now (ack asked), then the real test fails and routes on toward landing.
  function ackThenFail(after: 'land' | 'gate') {
    return {
      version: 1,
      name: 'ts',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'integrate', type: 'shell', cwd: 'integration', cmd: COMMIT_F },
        { id: 'smoke', type: 'shell', cwd: 'integration', role: 'test', cmd: 'true' },
        { id: 'land_gate', type: 'gate', show: ['integration_diff'] },
        { id: 'decide', type: 'shell', cwd: 'integration', cmd: 'exit 1' },
        { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'false' },
        ...(after === 'gate'
          ? [
              { id: 'notify', type: 'shell', cwd: 'integration', cmd: 'true' },
              { id: 'final_gate', type: 'gate', show: ['integration_diff'] },
            ]
          : []),
        { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: LAND },
        { id: 'report', type: 'report', template: REPORT },
        { id: 'done', type: 'end' },
        { id: 'dropped', type: 'end', outcome: 'stopped' },
      ],
      edges: [
        { from: 'start.out', to: 'integrate' },
        { from: 'integrate.ok', to: 'smoke' },
        { from: 'smoke.ok', to: 'land_gate' },
        { from: 'smoke.fail', to: 'dropped' },
        { from: 'land_gate.approved', to: 'decide' },
        { from: 'land_gate.rejected', to: 'dropped' },
        { from: 'decide.ok', to: 'land' },
        { from: 'decide.fail', to: 'test' },
        ...(after === 'gate'
          ? [
              { from: 'test.ok', to: 'final_gate' },
              { from: 'test.fail', to: 'notify' },
              { from: 'notify.ok', to: 'final_gate' },
              { from: 'final_gate.approved', to: 'land' },
              { from: 'final_gate.rejected', to: 'dropped' },
            ]
          : [
              { from: 'test.ok', to: 'land' },
              { from: 'test.fail', to: 'land' },
            ]),
        { from: 'land.ok', to: 'report' },
        { from: 'report.out', to: 'done' },
      ],
    };
  }

  async function ackedThenFailed(after: 'land' | 'gate') {
    const ctx = await atGate(ackThenFail(after));
    expect(needsConfirm(await ctx.host.gateDecide('land_gate', 1, 'approved', null)).requires_ack).toBe(true);
    expect((await agree(ctx.host, 'land_gate', 1, 'approved', null, ctx.head, ctx.head)).ok).toBe(true);
    expect(ctx.host.core.state.overrides).toMatchObject([{ kind: 'untested_ack', sha: ctx.head }]);
    await until(ctx.host, 'real test failed', () => ctx.host.core.state.tests.get(ctx.head) === 'failed');
    return { ...ctx, base: sh(ctx.repo, 'rev-parse', 'main') };
  }

  it('a skipped-test ack does not let the land step land a commit whose real test failed', async () => {
    const { repo, host, head, base } = await ackedThenFailed('land');
    await until(host, 'land hold', () => [...host.core.state.holds.values()].some((h) => h.node === 'land'));
    const hold = [...host.core.state.holds.values()].find((h) => h.node === 'land')!;
    expect(hold.detail).toMatch(new RegExp(`the approved ${head.slice(0, 10)} failed its tests and no override was recorded`));
    expect(sh(repo, 'rev-parse', 'main')).toBe(base);
    expect(host.ended).toBeFalsy();
  });

  it('nor lets a later landing gate approve it (landingPrecheck)', async () => {
    const { repo, host, head, base } = await ackedThenFailed('gate');
    await until(host, 'final gate', () => pending(host, 'final_gate'));
    await expect(host.gateDecide('final_gate', 1, 'approved', null)).rejects.toThrow(new RegExp(`integration ${head.slice(0, 10)} failed its tests and no override path was taken`));
    await expect(agree(host, 'final_gate', 1, 'approved', null, head, head)).rejects.toThrow(/failed its tests/);
    expect(pending(host, 'final_gate')).toBe(true);
    expect(sh(repo, 'rev-parse', 'main')).toBe(base);
  });

  it('a real test after the landing gate still lands', async () => {
    const { repo, host, head } = await atGate(testAfterGate('test -f f.txt'));
    needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect((await agree(host, 'land_gate', 1, 'approved', null, head)).ok).toBe(true);
    await until(host, 'end', () => host.ended);
    expect(host.core.state.ended?.outcome).toBe('completed');
    expect(sh(repo, 'rev-parse', 'main')).toBe(head);
  });
});

describe('several test nodes at one SHA', () => {
  function twoTests(first: string, second: string) {
    const wf = pipeline(second);
    return {
      ...wf,
      nodes: [...wf.nodes, { id: 'unit', type: 'shell', cwd: 'integration', role: 'test', cmd: first }],
      edges: [
        ...wf.edges.filter((e) => e.from !== 'integrate.ok'),
        { from: 'integrate.ok', to: 'unit' },
        { from: 'unit.ok', to: 'test' },
        { from: 'unit.fail', to: 'test' },
      ],
    };
  }

  it('a no-op test finishing last does not turn a real pass into SKIPPED', async () => {
    const { host, head } = await atGate(twoTests('test -f f.txt', '{{params.test_cmd}}'));
    expect(host.core.state.tests.get(head)).toBe('passed');
    const c = needsConfirm(await host.gateDecide('land_gate', 1, 'approved', null));
    expect(c).toMatchObject({ tests: { status: 'passed' } });
    expect(c.requires_ack).toBe(false);
  });

  it('nor hides a failure', async () => {
    const { host, head } = await atGate(twoTests('false', '{{params.test_cmd}}'));
    expect(host.core.state.tests.get(head)).toBe('failed');
  });

  it.each([
    [['skipped'], 'skipped'],
    [['skipped', 'passed'], 'passed'],
    [['passed', 'skipped'], 'passed'],
    [['passed', 'failed', 'skipped'], 'failed'],
  ] as const)('mergeTestStatus(%j) → %s', (statuses, want) => expect(mergeTestStatus(statuses)).toBe(want));
});

function snapshotOverrides(host: RunHost): string[] {
  return host.snapshot().overrides;
}

describe('legacy event logs (no test_status)', () => {
  const strip = (evs: RunEvent[]) =>
    evs.map((e) => {
      if (e.t !== 'node_completed') return e;
      const { test_status: _drop, ...rest } = e;
      return rest as RunEvent;
    });
  const replay = (wf: RunCore['wf'], evs: RunEvent[]) => {
    const core = new RunCore(wf);
    for (const e of evs) core.apply(e);
    return core;
  };

  it('derive skipped for a no-op command from the frozen params, deterministically', async () => {
    const { host, head } = await atGate(pipeline('{{params.test_cmd}}'));
    const evs = strip(events(host));
    expect(evs.some((e) => e.t === 'node_completed' && 'test_status' in e)).toBe(false);
    const a = replay(host.core.wf, evs);
    const b = replay(host.core.wf, evs);
    expect(a.state.tests.get(head)).toBe('skipped');
    expect([...a.state.tests]).toEqual([...b.state.tests]);
  });

  // Review finding: a pre-M5a daemon finished the `true` test (shell.exit, test-sha) but died before
  // logging node_completed. There is no test-skipped marker; the recovering daemon must still record SKIPPED.
  it('a recovered in-flight legacy no-op test (no marker) completes as skipped', async () => {
    const { repo, host, head } = await atGate(pipeline('{{params.test_cmd}}'));
    const evs = events(host);
    const cut = evs.findIndex((e) => e.t === 'node_completed' && e.node === 'test');
    expect(cut).toBeGreaterThan(0);
    expect(evs.slice(0, cut).some((e) => e.t === 'shell_done' && e.node === 'test')).toBe(true);
    host.dispose();
    fs.writeFileSync(host.paths.eventsFile, evs.slice(0, cut).map((e) => JSON.stringify(e) + '\n').join(''));
    fs.rmSync(path.join(host.paths.iterDir('test', 1), 'test-skipped'));
    const again = RunHost.open(repo, host.runId, { rex: fakeRex });
    await until(again, 'land gate', () => pending(again, 'land_gate'));
    expect(events(again).find((e) => e.t === 'node_completed' && e.node === 'test')).toMatchObject({ test_status: 'skipped', test_sha: head, summary: 'skipped: no test command' });
    expect(again.core.state.tests.get(head)).toBe('skipped');
    expect(needsConfirm(await again.gateDecide('land_gate', 1, 'approved', null)).requires_ack).toBe(true);
  });

  it('derive passed / failed from the verdict for a real command', async () => {
    const { host, head } = await atGate(pipeline('{{params.test_cmd}}'), { test_cmd: 'test -f f.txt' });
    expect(replay(host.core.wf, strip(events(host))).state.tests.get(head)).toBe('passed');
  });

  it('a no-op command that failed (killed, timed out) replays as failed, as the live path records it', async () => {
    const { host, head } = await atGate(pipeline('{{params.test_cmd}}'));
    const evs = strip(events(host)).map((e) => (e.t === 'node_completed' && e.node === 'test' ? ({ ...e, verdicts: ['fail'] } as RunEvent) : e));
    expect(replay(host.core.wf, evs).state.tests.get(head)).toBe('failed');
  });
});

describe('{{run.test_status}}', () => {
  const show = (approvedSha: string | null, status?: 'passed' | 'failed' | 'skipped', override?: { kind: string; sha: string }) => {
    const core = {
      state: { meta: null, approvedSha, tests: new Map(status && approvedSha ? [[approvedSha, status]] : []), overrides: override ? [{ node: 'g', note: null, ...override }] : [] },
    } as unknown as RunCore;
    return render('{{run.test_status}}', { core, paths: {} as never, node: { id: 'r', type: 'report' } as never, iter: 1, arrivals: [] });
  };
  it.each([
    [null, undefined, undefined, '(none)'],
    ['abc', 'passed', undefined, 'passed'],
    ['abc', 'failed', { kind: 'test_override', sha: 'abc' }, 'failed (overridden)'],
    ['abc', 'skipped', { kind: 'untested_ack', sha: 'abc' }, 'SKIPPED (acknowledged untested)'],
    ['abc', undefined, undefined, 'not run'],
    // Only a recorded override for this very SHA justifies "overridden" / "acknowledged".
    ['abc', 'failed', undefined, 'failed'],
    ['abc', 'skipped', undefined, 'SKIPPED'],
    ['abc', 'skipped', { kind: 'untested_ack', sha: 'other' }, 'SKIPPED'],
    ['abc', 'skipped', { kind: 'test_override', sha: 'abc' }, 'SKIPPED'],
  ] as const)('approved %s, tests %s, override %j → %s', (sha, status, override, want) => expect(show(sha, status, override)).toBe(want));
});

// ---------------------------------------------------------------------------
// Canvas confirm bar
// ---------------------------------------------------------------------------

type Call = { method: string; params: Record<string, unknown> };

function canvas() {
  const calls: Call[] = [];
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = false; // the decision card; the same decision in the Inspector is in inspector.test.ts
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: () => {}, off() {} } as unknown as NodeJS.WriteStream);
  a.term.active = true;
  a.ipc = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { ok: true };
    },
    close() {},
  };
  a.scr.resize(180, 30);
  const snap: RunSnapshot = {
    run_id: 'r1',
    repo: '/repo',
    workflow: 'wf',
    state: 'running',
    detail: '',
    rex_session: null,
    canvas_block: null,
    started_at: null,
    workflow_changed: false,
    nodes: [{ id: 'g', type: 'gate', status: 'waiting on you', iter: 1, label: 'g', choices: [{ id: 'approved', label: 'Approve', note: 'none', landing: true }] } as NodeView],
    edges: [],
    holds: [],
    overrides: [],
    generation: 1,
  };
  a.update(snap);
  return { a, calls };
}

const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
const SHA = '1a2b3c4d5e6f';

/** Opens the card and picks Approve; the daemon answers that it needs this confirm. */
async function confirm(a: any, info: Parameters<typeof needs>[0]): Promise<void> {
  const call = a.ipc.call;
  a.ipc.call = async () => ({ ok: false, needs_confirm: needs({ question: 'Approve', integration_sha: SHA, commit_count: 1, ...info }).needs_confirm });
  await a.onKey(ch('1'));
  later();
  await a.onKey({ kind: 'key', name: 'enter', shift: false });
  a.ipc.call = call;
}

describe('canvas confirm with skipped tests', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] })); // for later()
  afterEach(() => vi.useRealTimers());

  it('requires_ack: shows the tests SKIPPED, refuses y until A, and sends ack_untested for the shown SHA', async () => {
    const { a, calls } = canvas();
    const text = 'Approve: 1a2b3c4d5e (1 commit over main); tests: SKIPPED (no test command ran); press A to land untested code';
    await confirm(a, { test_status: 'skipped', ack_required: true, text });
    for (const s of ['Confirm 1a2b3c4d5e · tests SKIPPED', 'SKIPPED · no test command ran at this commit', '1 commit over main', '[ ] Land untested code at 1a2b3c4d5e']) expect(a.scr.dump()).toContain(s);
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    expect(a.scr.dump()).toContain('No tests ran at this commit: press A to accept that, then y');
    await a.onKey(ch('a')); // lowercase is not the acknowledgment
    later();
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    await a.onKey(ch('A'));
    expect(calls).toEqual([]);
    later();
    await a.onKey(ch('y'));
    expect(calls).toEqual([{ method: 'gate_decide', params: { run_id: 'r1', node: 'g', iter: 1, choice: 'approved', note: null, confirm_sha: SHA, audit_version: AUDIT, ack_untested: SHA, expected_repo: '/repo', expected_started_at: '' } }]);
    expect(a.mode.kind).toBe('normal');
  });

  it('asks for no acknowledgment where none is needed, and A does nothing there', async () => {
    const { a, calls } = canvas();
    await confirm(a, {});
    expect(a.scr.dump()).toContain('Confirm 1a2b3c4d5e · tests passed');
    expect(a.scr.dump()).not.toContain('untested');
    await a.onKey(ch('A'));
    expect(calls).toEqual([]);
    await a.onKey(ch('y'));
    expect(calls).toEqual([{ method: 'gate_decide', params: { run_id: 'r1', node: 'g', iter: 1, choice: 'approved', note: null, confirm_sha: SHA, audit_version: AUDIT, expected_repo: '/repo', expected_started_at: '' } }]);
  });

  it('the help mentions A', () => {
    const { a } = canvas();
    a.mode = { kind: 'help' };
    a.render();
    const dump: string = a.scr.dump();
    expect(dump).toContain('accept untested code (tests SKIPPED at that commit)');
  });
});
