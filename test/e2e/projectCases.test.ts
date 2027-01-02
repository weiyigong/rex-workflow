/**
 * End-to-end behavioral regression suite covering all eight templates plus a three-pane
 * attached panel (examples/attached-panel.json). Only disposable repos, the isolated
 * Rex server and scripted agents. File markers model work, not application correctness.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { ROOT, attachedPanes, cli, events, git, ipc, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function trial(id: string, workflow: object, plan: object) {
  const e = makeEnv(id, workflow, plan);
  const base = git(e, 'rev-parse', 'main');
  let before = '';
  const log = () => events(e, id);
  const count = (node: string) => log().filter(x => x.t === 'node_activated' && x.node === node).length;
  const artifact = (node: string, iter = 1, file = 'prompt.md') =>
    fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', id, 'nodes', node, 'iter-' + iter, file), 'utf8');
  async function start(input: string | { file: string }, test?: string, args: string[] = []) {
    cleanups.push(() => teardown(e, id));
    before = git(e, 'status', '--porcelain');
    const task = typeof input === 'string' ? ['--input', input] : ['--input-file', input.file];
    const flags = test ? ['--param', 'test_cmd=' + test] : [];
    const r = await cli(e, ['run', 'wf', '--run-id', id, ...task, ...flags, ...args]);
    expect(r.code, r.stderr).toBe(0);
  }
  async function gate(node: string, iter = 1) {
    await waitFor(id + ' at ' + node + '/' + iter, async () =>
      (await status(e, id)).nodes.some(n => n.id === node && n.iter === iter && n.status === 'waiting on you'), 60_000, 500);
  }
  function choose(node: string, choice: string, note: string | null = null) {
    const r = ipc(e, 'gate_decide', { run_id: id, node, iter: count(node), choice, note, confirm_sha: null });
    expect(r.ok).toBe(true);
  }
  async function ended(outcome: string) {
    expect(await waitFor(id + ' ended', () => log().find(x => x.t === 'run_ended'), 60_000)).toMatchObject({ outcome });
  }
  const checks = () => log().flatMap(x => x.t === 'node_completed' && x.node === 'test' ? [x.test_status] : []);
  const unchanged = () => {
    expect(git(e, 'rev-parse', 'main')).toBe(base);
    expect(git(e, 'status', '--porcelain')).toBe(before);
  };
  return { e, id, log, count, artifact, start, gate, choose, ended, checks, unchanged };
}

describe.skipIf(!isolatedServerOk())('Workflow behavioral cases', { timeout: 150_000 }, () => {
  const question = 'Which engineering tools are worth a short trial?';
  const packet = { file: path.join(ROOT, 'examples/attached-panel.md') };
  const picks = ['decision-eval-rubric', 'deterministic-data-layer', 'e2e-verification-kit'];
  const handoff = (pick: string) => 'My trial pick is ' + pick;
  const panelPlan = Object.fromEntries(picks.map((pick, i) => ['panel_' + (i + 1), {
    delay: i === 1 ? 1 : 0.1, output: 'Long notes omitted from handoff\n\n## Handoff\n' + handoff(pick),
  }]));

  it('P1a · a fresh panel includes all three handoffs and opens an independent synthesis pane', async () => {
    const t = trial('fresh', generateWorkflow('panel', { roles: { synthesize: 'codex' } }), panelPlan);
    await t.start(packet);
    await t.ended('completed');
    const blocks = t.log().flatMap(x => x.t === 'spawn_done' ? [x.block_id] : []);
    expect(new Set(blocks).size).toBe(4);
    for (const pick of picks) expect(t.artifact('synthesize').split(handoff(pick)), pick).toHaveLength(2); // exactly one copy
    t.unchanged();
  });

  it('P1b · collects three independent reviews from open tabs and reuses the third pane only after the join', async () => {
    const wf = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/attached-panel.json'), 'utf8'));
    const slots = ['claude', 'agy', 'codex'];
    const t = trial('attached-panel', wf, panelPlan);
    const panes = attachedPanes(t.e, slots, 'tabs');
    cleanups.push(panes.close);
    const live = async () => {
      const r = await cli(t.e, ['panes', '--session', panes.session, '--json']);
      expect(r.code, r.stderr).toBe(0);
      return JSON.parse(r.stdout).map((p: { block_id: string }) => p.block_id).sort();
    };
    await waitFor('three fake panes', async () => (await live()).length === 3);
    const bindings = (blocks: Record<string, string>) => slots.flatMap(s => ['--bind', s + '=' + blocks[s]]);
    const duplicate = { ...panes.blocks, agy: panes.blocks.claude! };
    const preview = await cli(t.e, ['preview', 'wf', '--json', ...bindings(duplicate)]);
    expect(preview.code).not.toBe(0);
    expect(JSON.parse(preview.stdout).diagnostics).toContainEqual(expect.objectContaining({ code: 'attach_duplicate' }));
    await t.start(packet, undefined, bindings(panes.blocks));
    await t.ended('completed');
    const history = t.log();
    expect(history.some(x => x.t === 'spawn_intent')).toBe(false);
    const sent = history.flatMap(x => x.t === 'send_done' ? [[x.node, x.block_id]] : []);
    expect(sent).toHaveLength(4);
    expect(sent.at(-1)).toEqual(['synthesize', panes.blocks.codex]);
    const synth = t.artifact('synthesize');
    const report = t.artifact('report', 1, 'report.md');
    const join = history.findIndex(x => x.t === 'node_activated' && x.node === 'synthesize');
    expect(join).toBeGreaterThan(0);
    for (const [i, pick] of picks.entries()) {
      const node = 'panel_' + (i + 1);
      expect(sent).toContainEqual([node, panes.blocks[slots[i]!]]);
      expect(t.artifact(node)).toContain(question);
      expect(t.artifact(node)).not.toContain('My trial pick is');
      expect(history.slice(0, join).some(x => x.t === 'node_completed' && x.node === node)).toBe(true);
      expect(synth.split(handoff(pick))).toHaveLength(2); // one handoff, even on a warm pane
      expect(report).toContain('nodes/' + node + '/iter-1/output.md');
    }
    expect(synth).not.toContain('Long notes omitted');
    expect(report).toContain('nodes/synthesize/iter-1/output.md');
    expect((await cli(t.e, ['clean', '--run', t.id, '--yes'])).code).toBe(0);
    expect(await live()).toEqual(Object.values(panes.blocks).sort());
    t.unchanged();
  });

  it('S1 · a failed cursor regression reaches the same worker and is retested at a new SHA', async () => {
    const t = trial('cursor', generateWorkflow('solo'), { worker: { edit: 'cursor.txt' } });
    await t.start('Keep the last bottom cursor after a tombstone.', 'grep -qx "edit by cursor:worker:2" cursor.txt');
    await t.gate('land_gate');
    expect(t.checks()).toEqual(['failed', 'passed']);
    const shas = t.log().flatMap(x => x.t === 'node_completed' && x.test_sha ? [x.test_sha] : []);
    expect(new Set(shas).size).toBe(2);
    expect(shas.at(-1)).toBe(git(t.e, 'rev-parse', 'wf/cursor/integration'));
    expect(t.artifact('worker', 2)).toContain('nodes/test/iter-1/shell.log');
    expect(t.log().filter(x => x.t === 'spawn_done' && x.node === 'worker')).toHaveLength(1);
    t.unchanged();
  });

  it('B1 · a failed tape check after review requires another independent review', async () => {
    const t = trial('tape', generateWorkflow('pair', { coders: ['codex', 'claude'] }), {
      coder: { edit: 'label.txt' }, reviewer: { verdict: 'pass', edit: 'review-only.txt' },
    });
    await t.start('Refuse a label for the wrong tape. Use only a fake printer.',
      'test ! -e review-only.txt && grep -qx "edit by tape:coder:2" label.txt');
    await t.gate('land_gate');
    expect(t.checks()).toEqual(['failed', 'passed']);
    expect(t.count('reviewer')).toBe(2);
    expect(t.artifact('reviewer', 2)).toContain('nodes/coder/iter-2/output.md');
    expect(t.count('land_gate')).toBe(1);
    t.unchanged();
  });

  it('D1 · discusses an untracked draft, requests one more exchange and stops without publishing', async () => {
    const t = trial('draft-discuss', generateWorkflow('discuss'), {
      agent_a: { verdict: 'reply' }, agent_b: { verdict: 'agree' },
    });
    const draft = path.join(t.e.repo, 'draft.md');
    const text = 'Which calibration claim survives baseline drift? Compare blank and synthetic controls.';
    fs.writeFileSync(draft, text);
    await t.start({ file: draft });
    await t.gate('gate');
    for (const debater of ['agent_a', 'agent_b']) expect(t.artifact(debater)).toContain(text);
    t.choose('gate', 'another_round', 'Check the +0.5 offset control.');
    await t.gate('gate', 2);
    expect(t.artifact('gate', 1, 'gate.md')).toContain('\nDiscussion: agreed\n  consensus: converged\n  completed exchanges: 1\n');
    expect(t.artifact('gate', 2, 'gate.md')).toContain('\n  completed exchanges: 1 (2 in total)\n');
    expect(t.artifact('agent_a', 2)).toContain('nodes/gate/iter-1/feedback.md');
    expect(t.artifact('gate', 1, 'feedback.md')).toContain('Check the +0.5 offset control.');
    expect(t.count('agent_b')).toBe(2);
    expect(t.count('synthesize')).toBe(2);
    t.choose('gate', 'stop');
    await t.ended('stopped');
    expect(t.count('report')).toBe(0);
    expect(fs.readFileSync(draft, 'utf8')).toBe(text);
    t.unchanged();
  });

  it('T1 · revises two sides of a replay contract, keeping the third contribution', async () => {
    const t = trial('replay', generateWorkflow('team', { coders: ['claude', 'agy', 'codex'] }), {
      planner: { files: { 'brief.md': 'One portable launch record', 'subtasks/coder_1.md': 'schema',
        'subtasks/coder_2.md': 'example', 'subtasks/coder_3.md': 'reader' } },
      coder_1: { edit: 'schema.txt' }, coder_2: { edit: 'example.txt' }, coder_3: { edit: 'reader.txt' },
      'reviewer@1': { verdict: ['revise_1', 'revise_3'] }, 'reviewer@2': { verdict: 'pass' },
    });
    await t.start('Keep replay provenance portable.',
      'grep -q "coder_1:2" schema.txt && grep -q "coder_2:1" example.txt && grep -q "coder_3:2" reader.txt');
    await t.gate('land_gate');
    expect(['coder_1', 'coder_2', 'coder_3'].map(t.count)).toEqual([2, 1, 2]);
    expect(t.count('reviewer')).toBe(2);
    expect(t.checks()).toEqual(['passed']);
    t.unchanged();
  });

  it('R1 · both candidates violate a paired comparison and the judge declines to pick', async () => {
    const t = trial('paired', generateWorkflow('race', { plan: true, coders: ['codex', 'agy'] }), {
      planner: { files: { 'brief.md': 'Match the opponent and initial state before scoring.' } },
      coder_1: { edit: 'left.txt' }, coder_2: { edit: 'right.txt' }, judge: { verdict: 'none' },
    });
    await t.start('Reject unpaired trials before aggregation.', 'exit 1');
    await t.ended('stopped');
    for (const [id, file] of [['coder_1', 'left.txt'], ['coder_2', 'right.txt']] as const) {
      expect(t.artifact(id)).toContain('nodes/planner/iter-1/output.md');
      expect(git(t.e, 'show', 'wf/paired/' + id + ':' + file)).toContain(id);
    }
    expect(['integrate_winner', 'test', 'land_gate', 'land'].map(t.count)).toEqual([0, 0, 0, 0]);
    t.unchanged();
  });

  it('L1 · research alone, then a helper, then a failed resume check back to the lead', async () => {
    const t = trial('resume', generateWorkflow('lead'), {
      'lead@1': { verdict: 'to_research', files: { 'brief.md': 'Checkpoint integrity', 'tasks/researcher.md': 'Trace resume' } },
      'lead@2': { verdict: 'to_helper_1', files: { 'tasks/helper_1.md': 'Persist run ID' } },
      'lead@4': { verdict: 'to_helper_2', files: { 'tasks/helper_2.md': 'Reject stale protocol' } },
      lead: { verdict: 'finish' }, researcher: { edit: 'scratch.txt' },
      helper_1: { edit: 'checkpoint.txt' }, helper_2: { edit: 'protocol.txt' },
    });
    await t.start('Do not rerun a completed research step.',
      'test -f checkpoint.txt && test -f protocol.txt && test ! -e scratch.txt');
    await t.gate('land_gate');
    expect(['researcher', 'helper_1', 'helper_2', 'round_integrate'].map(t.count)).toEqual([1, 1, 1, 3]);
    expect(t.artifact('lead', 4)).toContain('nodes/test/iter-1/shell.log');
    expect(t.checks()).toEqual(['failed', 'passed']);
    t.unchanged();
  });

  it('G1 · retests a transient relay failure without redispatch, then stops a replan', async () => {
    const t = trial('relay', generateWorkflow('gated'), {
      planner: { files: { 'brief.md': 'Mock relay only', 'subtasks/coder_1.md': 'API', 'subtasks/coder_2.md': 'UI' } },
      coder_1: { edit: 'api.txt' }, coder_2: { edit: 'ui.txt' }, reviewer: { verdict: 'pass' },
    });
    const ready = path.join(t.e.dir, 'mock-ready');
    await t.start('Keep a rejected hosted tool request out of the success state.',
      'test -s api.txt && test -s ui.txt && test -f "$REX_WF_RUN_REPO/../mock-ready"');
    await t.gate('plan_gate');
    expect(t.count('coder_1') + t.count('coder_2')).toBe(0);
    t.choose('plan_gate', 'approve');
    await t.gate('test_gate');
    expect(t.count('land_gate')).toBe(0);
    fs.writeFileSync(ready, 'ready');
    t.choose('test_gate', 'retest');
    await t.gate('land_gate');
    expect(t.checks()).toEqual(['failed', 'passed']);
    const tested = t.log().flatMap(x => x.t === 'node_completed' && x.node === 'test' ? [x.test_sha] : []);
    const integration = git(t.e, 'rev-parse', 'wf/relay/integration');
    expect(tested).toEqual([integration, integration]);
    expect(t.log().flatMap(x => x.t === 'gate_decided' ? (x.overrides ?? []) : x.t === 'override' ? [x] : [])).toEqual([]);
    t.choose('land_gate', 'replan', 'Cover an expired session too.');
    await t.gate('plan_gate', 2);
    expect(t.artifact('planner', 2)).toContain('nodes/land_gate/iter-1/feedback.md');
    t.choose('plan_gate', 'stop');
    await t.ended('stopped');
    expect(['coder_1', 'coder_2', 'land'].map(t.count)).toEqual([1, 1, 0]);
    t.unchanged();
  });

  it('G2 · an approved plan 2 is what both coders are told to do: in their open panes, on a retry and in a fresh session', async () => {
    const coders = ['coder_1', 'coder_2'] as const;
    const gaveUp = 'Blocked: fixture two.json is not in this checkout.\r\nSupply it, or drop the check.';
    const plan = (which: string) => ({
      output: `# Plan\n\n${which}\n\n## Handoff\n\nRead the plan.\n`,
      files: { 'brief.md': `brief of ${which}`, ...Object.fromEntries(coders.map((c) => [`subtasks/${c}.md`, `${c} does ${which}`])) },
    });
    const [ONE, TWO] = ['CONTRACT-ONE returns a status', 'CONTRACT-TWO raises with the index, from 0'];
    const t = trial('contract', generateWorkflow('gated'), {
      'planner@1': plan(ONE), 'planner@2': plan(TWO),
      coder_1: { edit: 'api.txt' }, coder_2: { edit: 'ui.txt' }, 'coder_1@2': { error: gaveUp }, 'coder_2@2': { error: gaveUp },
      reviewer: { verdict: 'pass' },
    });
    /** What a step is asked to do now, without its original task, its context and the protocol. */
    const taskOf = (node: string, iter: number) => t.artifact(node, iter).split('\n## Task\n')[1]!.split('\n## Finish protocol')[0]!;
    /** The files that the task names, as an agent would read them. */
    const told = (node: string, iter: number) => ['Plan', 'Subtask'].map((what) => fs.readFileSync(new RegExp(`^${what}: (.+)$`, 'm').exec(taskOf(node, iter))![1]!, 'utf8')).join('\n');
    const spawns = (node: string) => t.log().filter((x) => x.t === 'spawn_done' && x.node === node).length;
    const over = (node: string, iter: number) => waitFor(`${node}/${iter} over`, () => t.log().some((x) => x.t === 'node_completed' && x.node === node && x.iter === iter), 60_000);

    await t.start('Report a duplicate by its index.', 'test -s api.txt && test -s ui.txt');
    await t.gate('plan_gate');
    t.choose('plan_gate', 'approve');
    await t.gate('land_gate');
    for (const c of coders) expect(told(c, 1)).toContain(`${c} does ${ONE}`);
    t.choose('land_gate', 'replan', 'Name the offending index.');
    await t.gate('plan_gate', 2);
    t.choose('plan_gate', 'approve');

    // Both go on in the pane that they have, and only then give up.
    for (const c of coders) {
      await over(c, 2);
      expect(spawns(c)).toBe(1);
      expect(taskOf(c, 2)).not.toContain('nodes/planner/iter-1/');
      expect(told(c, 2)).toContain(TWO);
      expect(told(c, 2)).toContain(`${c} does ${TWO}`);
      expect(told(c, 2)).not.toContain(ONE);
    }
    const stuck = (await status(t.e, t.id)).nodes.filter((n) => n.holds?.length);
    expect(stuck.map((n) => [n.id, n.detail, n.holds!.map((h) => h.reason)])).toEqual(coders.map((c) => [c, 'agent reported: Blocked: fixture two.json is not in this checkout. Supply it, or drop the check.', ['unconnected_port']]));

    for (const [c, action] of [['coder_1', 'retry'], ['coder_2', 'restart']] as const) {
      const r = await cli(t.e, ['recover', '--run', t.id, c, action]);
      expect(r.code, r.stderr).toBe(0);
    }
    await t.gate('land_gate', 2);
    for (const c of coders) {
      expect(taskOf(c, 3)).not.toContain('nodes/planner/iter-1/');
      expect(told(c, 3)).toContain(TWO);
      expect(told(c, 3)).toContain(`${c} does ${TWO}`);
      expect(told(c, 3)).not.toContain(ONE);
    }
    expect(coders.map(spawns)).toEqual([1, 2]);
    expect(t.artifact('coder_2', 3)).toContain('## Original task');
    expect(t.artifact('reviewer', 2)).toContain('nodes/planner/iter-2/output.md');
    // The checkout of the reviewer has nothing of the coders. The snapshots that it is given have: each that of its coder.
    const base = git(t.e, 'rev-parse', 'main');
    for (const iter of [1, 2]) {
      const files = coders.map((c) => git(t.e, 'diff', '--name-only', base, new RegExp(`^- ${c}: ([0-9a-f]{40})$`, 'm').exec(taskOf('reviewer', iter))![1]!));
      expect(files).toEqual(['api.txt', 'ui.txt']);
    }
    expect((await status(t.e, t.id)).nodes.filter((n) => n.detail?.startsWith('agent reported'))).toEqual([]);
    t.choose('land_gate', 'stop');
    await t.ended('stopped');
    t.unchanged();
  });
});
