/** examples/zero-token-smoke.json, which the README tells a new user to run first: no agent, no merge, no change to the repository. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunHost, createRun, ensureRunsExcluded } from '../../src/engine/reconciler.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { gitNeeds } from '../../src/schema/gitNeeds.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { type ShellNode, type Workflow, WorkflowSchema } from '../../src/schema/workflow.ts';
import { withoutGit } from '../../src/version.ts';
import { happy, simulate } from '../helpers.ts';

const FILE = path.resolve(import.meta.dirname, '..', '..', 'examples', 'zero-token-smoke.json');
const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const wf: Workflow = WorkflowSchema.parse(raw);
const node = (id: string) => wf.nodes.find((n) => n.id === id)!;

describe('the workflow', () => {
  it('is valid, without a word of warning', () => {
    expect(validateWorkflow(raw).diagnostics).toEqual([]);
  });

  it('has nothing in it that costs a token, lands, or works in the repository', () => {
    expect(new Set(wf.nodes.map((n) => n.type))).toEqual(new Set(['start', 'shell', 'gate', 'report', 'end']));
    expect([wf.agents, wf.notifications, wf.workspace_setup]).toEqual([{}, [], { commands: [], copy_untracked: [] }]);
    expect(wf.nodes.filter((n) => n.type === 'shell')).toEqual([expect.objectContaining({ id: 'smoke', role: 'normal', cwd: 'iteration', result_mode: 'json', argv: expect.any(Array) })]);
    expect((node('smoke') as ShellNode).argv!.join(' ')).not.toMatch(/\bgit\b|curl|https?:/);
    expect(gitNeeds(wf)).toEqual([]);
    expect(node('review')).toMatchObject({ show: [{ node: 'smoke', artifact: 'output' }, { node: 'smoke', artifact: 'log' }], choices: [{ id: 'finish' }, { id: 'stop' }] });
  });

  it.each([['finish', 'done', 'completed'], ['stop', 'stopped', 'stopped']])('%s at the gate ends it as %s', (choice, end, outcome) => {
    const answers = { smoke: () => ({ verdicts: ['pass'], data: { artifact: 'output.md', lines: '8' } }), review: () => ({ verdicts: [choice] }) };
    const { core, log } = simulate(wf, happy(answers));
    expect(core.state.ended).toMatchObject({ outcome });
    expect(log.at(-1)).toMatchObject({ t: 'run_ended', end_node: end });
    expect(log.some((e) => e.t === 'node_activated' && e.node === 'report')).toBe(choice === 'finish');
    // Until somebody decides, it waits there.
    const waiting = simulate(wf, happy({ ...answers, review: () => 'hang' })).core;
    expect([waiting.state.ended, waiting.pendingGates().map((g) => g.id)]).toEqual([null, ['review']]);
  });

  it('ends as failed when the command fails', () => {
    expect(simulate(wf, happy({ smoke: () => ({ verdicts: ['fail'] }) })).core.state.ended).toMatchObject({ outcome: 'failed' });
  });
});

describe('a run of it, by the engine', () => {
  let tmp: string;
  let host: RunHost | null = null;
  const saved = process.env.REX_WF_STATE_DIR;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-smoke-')));
    process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  });
  const busy = (h: RunHost) => (h as unknown as { running: boolean }).running;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  afterEach(async () => {
    host?.dispose();
    while (host && busy(host)) await sleep(5);
    host = null;
    if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
    else process.env.REX_WF_STATE_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  async function until(h: RunHost, what: string, pred: () => boolean) {
    for (const end = Date.now() + 15_000; !pred() || busy(h); await sleep(10)) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(h.snapshot().nodes)}`);
      if (!busy(h)) void h.kick();
    }
  }
  const rex = new Proxy(
    { server: null, createSession: async () => ({ session_id: 's', block_ids: ['c'], window_id: 'w' }), sessionExists: async () => true, blockExists: async () => true, process: async () => ({ foreground: null }), programStatus: async () => [] } as Record<string | symbol, unknown>,
    { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) },
  ) as unknown as RexClient;

  it('writes its result, shows it at the gate, and ends with a report; the repository is as it was', async () => {
    const repo = path.join(tmp, 'a repo');
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, env: withoutGit(), encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    git('add', '-A');
    git('commit', '-qm', 'one');
    const facts = () => [git('status', '--porcelain'), git('for-each-ref'), git('worktree', 'list'), git('rev-parse', 'HEAD')];
    const before = facts();

    await ensureRunsExcluded(repo);
    await createRun({ repo, workspaceKind: 'git', runId: 'smoke-1', workflow: wf, agents: {}, source: FILE, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
    const h = (host = RunHost.open(repo, 'smoke-1', { rex }));
    await until(h, 'the gate', () => h.core.pendingGates().length === 1);

    const dir = h.paths.iterDir('smoke', 1);
    const output = fs.readFileSync(path.join(dir, 'output.md'), 'utf8');
    expect(output).toMatch(/^# Zero-token smoke\n/);
    const lines = output.trimEnd().split('\n').length;
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'shell-result.json'), 'utf8'))).toEqual({ verdict: 'pass', data: { artifact: 'output.md', lines }, summary: `wrote output.md, ${lines} lines` });
    const gate = h.snapshot().nodes.find((n) => n.id === 'review')!;
    expect(gate).toMatchObject({ status: 'waiting on you', artifacts: expect.arrayContaining([path.join(dir, 'output.md'), path.join(dir, 'shell.log')]) });
    expect(fs.readFileSync(gate.artifact!, 'utf8')).toContain(`\n- Write a result (iter 1) output:\n  ${path.join(dir, 'output.md')}\n`);

    expect(await h.gateDecide('review', 1, 'finish', null)).toEqual({ ok: true }); // nothing to land, so nothing to confirm
    await until(h, 'the end', () => !!h.core.state.ended);
    expect(h.core.state.ended).toMatchObject({ outcome: 'completed' });
    expect(fs.readFileSync(path.join(h.paths.iterDir('report', 1), 'report.md'), 'utf8')).toContain(`Result: output.md beside it (${lines} lines)`);
    expect(readEvents(h.paths.eventsFile).map((e) => e.t).filter((t) => /spawn|snapshot|integrat|override|hold/.test(t))).toEqual([]);
    expect(facts()).toEqual(before);
    expect(fs.existsSync(path.join(tmp, 'wt'))).toBe(false);
  });
});
