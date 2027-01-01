/**
 * M2b acceptance tests (IMPLEMENTATION_PLAN §M2b) against an isolated Rex server, fake agents.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, SERVER, attachedPanes, cli, decideLanding, events, git, ipc, isolatedServerOk, makeEnv, status, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(e: Env, runId: string, extra: string[] = []): Promise<void> {
  const r = await cli(e, ['run', 'wf', '--input', 'add a greeting', '--run-id', runId, ...extra]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, runId));
}
const runDir = (e: Env, runId: string) => path.join(e.repo, '.rex-wf', 'runs', runId);
const prompt = (e: Env, runId: string, node: string, iter = 1) => fs.readFileSync(path.join(runDir(e, runId), 'nodes', node, `iter-${iter}`, 'prompt.md'), 'utf8');
const node = async (e: Env, runId: string, id: string) => (await status(e, runId)).nodes.find((n) => n.id === id)!;
const ended = (e: Env, runId: string, ms = 60_000) => waitFor('run ended', () => events(e, runId).find((x) => x.t === 'run_ended'), ms);
const pending = (e: Env, runId: string, gate: string, ms = 60_000) => waitFor(`${gate} pending`, async () => (await node(e, runId, gate)).status === 'waiting on you', ms, 400);
const decide = (e: Env, runId: string, gate: string, choice: string, note: string | null = null) => {
  const iter = events(e, runId).filter((x) => x.t === 'node_activated' && x.node === gate).length;
  return ipc<{ ok: boolean }>(e, 'gate_decide', { run_id: runId, node: gate, iter, choice, note, confirm_sha: null });
};
const blockAlive = (b: string) => {
  try {
    execFileSync('rex', ['-S', SERVER, '--autostart=false', 'block', 'call', '-s', b, '-b', b, 'size', '-'], { input: '{}', stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
};

/** discuss --attach: agent_a / agent_b bound to the user's panes; synthesize reuses slot agent_a. */
function discussAttach(): Record<string, unknown> {
  const wf = template('discuss') as { nodes: Record<string, unknown>[]; agents: Record<string, Record<string, unknown>> };
  for (const n of wf.nodes) {
    if (n.id === 'agent_a' || n.id === 'agent_b') {
      n.target = 'attach';
      n.slot = n.id;
      delete n.workspace;
    }
    if (n.id === 'synthesize') {
      n.target = 'attach';
      n.slot = 'agent_a';
      delete n.workspace;
      delete n.session;
    }
  }
  return wf;
}

describe.skipIf(!ok)('M2b acceptance (isolated Rex server)', () => {
  it('1. pair: revise loop with warm re-entry in the same pane; a changed session id resends the full pack; land', async () => {
    const plan = {
      'coder@1': { delay: 1, edit: 'a.txt' },
      'coder@2': { delay: 1, edit: 'a.txt' },
      'reviewer@1': { delay: 1, verdict: 'revise' },
      'reviewer@2': { delay: 1, verdict: 'revise', session_id: 'after-clear' },
      'reviewer@3': { delay: 1, verdict: 'pass' },
      'coder@3': { delay: 1, edit: 'a.txt' },
    };
    const e = makeEnv('pair', template('pair'), plan, {}, (repo) => fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\nMARKER-CLAUDE-RULES\n'));
    const runId = 'pair-run';
    await start(e, runId);
    await pending(e, runId, 'land_gate');
    const ev = events(e, runId);
    // One pane per agent for the whole loop: iterations 2+ are sent into the live pane.
    expect(ev.filter((x) => x.t === 'spawn_done').map((x) => (x as { node: string }).node).sort()).toEqual(['coder', 'reviewer']);
    expect(ev.filter((x) => x.t === 'send_done' && x.node === 'coder').length).toBe(2);
    // reviewer is agy: CLAUDE.md is bridged on iter 1, omitted on iter 2 (same session, unchanged).
    expect(prompt(e, runId, 'reviewer', 1)).toContain('MARKER-CLAUDE-RULES');
    expect(prompt(e, runId, 'reviewer', 2)).not.toContain('MARKER-CLAUDE-RULES');
    expect(prompt(e, runId, 'reviewer', 2)).not.toContain('## Repo map');
    // reviewer@2 reported a new session id (e.g. after /clear): iter 3 gets the full pack again.
    expect(prompt(e, runId, 'reviewer', 3)).toContain('MARKER-CLAUDE-RULES');
    expect(prompt(e, runId, 'reviewer', 3)).toContain('## Repo map');
    // Re-entry prompts point back at the original prompt and the feedback.
    expect(prompt(e, runId, 'coder', 2)).toContain('nodes/reviewer/iter-1/output.md');
    const c = decideLanding(e, runId, 'land_gate', 'approved');
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.sha);
    expect(fs.readFileSync(path.join(e.repo, 'a.txt'), 'utf8')).toBe('hello\nedit by pair-run:coder:1\nedit by pair-run:coder:2\nedit by pair-run:coder:3\n');
  }, 120_000);

  it('2a. discuss --attach: two bound panes, agree ends the rounds, synthesize reuses slot agent_a; panes never closed', async () => {
    const plan = { 'agent_a@1': { delay: 0.5, verdict: 'reply' }, 'agent_b@1': { delay: 0.5, verdict: 'agree' }, synthesize: { delay: 0.5 } };
    const e = makeEnv('discuss', discussAttach(), plan);
    const panes = attachedPanes(e, ['agent_a', 'agent_b']);
    cleanups.push(panes.close);
    await waitFor('fake agents up', () => Object.values(panes.blocks).every((b) => {
      try {
        return JSON.parse(execFileSync('rex', ['-S', SERVER, '--autostart=false', 'block', 'call', '-s', b, '-b', b, 'process', '-'], { input: '{}', encoding: 'utf8' })).foreground?.name === 'node';
      } catch {
        return false;
      }
    }), 10_000);
    // Every slot must be bound.
    const bad = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', 'nobind', '--bind', `agent_a=${panes.blocks.agent_a}`]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/--bind agent_b=<block_id>/);
    const runId = 'discuss-run';
    await start(e, runId, ['--bind', `agent_a=${panes.blocks.agent_a}`, '--bind', `agent_b=${panes.blocks.agent_b}`]);
    await pending(e, runId, 'gate');
    const st = await status(e, runId);
    const by = Object.fromEntries(st.nodes.map((n) => [n.id, n]));
    expect(by.agent_a!.block_id).toBe(panes.blocks.agent_a);
    expect(by.agent_b!.block_id).toBe(panes.blocks.agent_b);
    expect(by.synthesize!.block_id).toBe(panes.blocks.agent_a);
    expect(events(e, runId).some((x) => x.t === 'spawn_intent' || x.t === 'spawn_done')).toBe(false);
    expect(prompt(e, runId, 'synthesize')).not.toContain('Your working checkout');
    expect(decide(e, runId, 'gate', 'approve').ok).toBe(true);
    await ended(e, runId);
    expect(events(e, runId).find((x) => x.t === 'run_ended')).toMatchObject({ outcome: 'completed' });
    // Attached panes stay; `clean` never closes them.
    expect((await cli(e, ['clean', '--run', runId, '--yes'])).code).toBe(0);
    expect(blockAlive(panes.blocks.agent_a!) && blockAlive(panes.blocks.agent_b!)).toBe(true);
  }, 120_000);

  it('2b. discuss --attach ends via on_exhausted → synthesize after 3 reply rounds; closing a bound pane holds the node until Rebind', async () => {
    const plan = { agent_a: { delay: 0.3, verdict: 'reply' }, agent_b: { delay: 0.3, verdict: 'reply' }, synthesize: { delay: 0.3 } };
    const e = makeEnv('discussx', discussAttach(), plan);
    const panes = attachedPanes(e, ['agent_a', 'agent_b', 'spare']);
    cleanups.push(panes.close);
    await new Promise((r) => setTimeout(r, 1500));
    const runId = 'discussx-run';
    await start(e, runId, ['--bind', `agent_a=${panes.blocks.agent_a}`, '--bind', `agent_b=${panes.blocks.agent_b}`]);
    await pending(e, runId, 'gate');
    const acts = events(e, runId).filter((x) => x.t === 'node_activated');
    expect(acts.filter((x) => x.node === 'agent_b')).toHaveLength(4); // 1 + 3 back-edge traversals
    const exhausted = events(e, runId).filter((x) => x.t === 'node_activated' && x.node === 'synthesize')[0] as { arrivals: { exhausted?: boolean; from: string }[] };
    expect(exhausted.arrivals[0]).toMatchObject({ from: 'agent_b', exhausted: true });
    // "Run another round": agent_a again; its pane is gone → held; Rebind to the spare pane.
    execFileSync('rex', ['-S', SERVER, '--autostart=false', 'api', 'call', '-s', panes.session, 'block.close', '-'], { input: JSON.stringify({ session_id: panes.session, block_id: panes.blocks.agent_a }) });
    expect(decide(e, runId, 'gate', 'another_round', 'dig into option B').ok).toBe(true);
    const h = await waitFor('missing_attach hold', async () => (await node(e, runId, 'agent_a')).holds?.find((x) => x.reason === 'missing_attach'), 20_000, 400);
    expect(h.detail).toMatch(/slot "agent_a"/);
    const r = await cli(e, ['recover', 'agent_a', 'rebind', '--block', panes.blocks.spare!, '--run', runId]);
    expect(r.code, r.stderr).toBe(0);
    await waitFor('agent_a working in the spare pane', async () => (await node(e, runId, 'agent_a')).block_id === panes.blocks.spare, 20_000, 400);
    await pending(e, runId, 'gate', 60_000);
    expect((await node(e, runId, 'synthesize')).block_id).toBe(panes.blocks.spare);
    expect(decide(e, runId, 'gate', 'stop').ok).toBe(true);
    await ended(e, runId);
    expect(events(e, runId).find((x) => x.t === 'run_ended')).toMatchObject({ outcome: 'stopped' });
  }, 150_000);
  it('3a. team: single-coder revise_1 keeps coder_2 cached; both coders reach the integration; conflict → resolve_conflicts', async () => {
    const plan = {
      planner: { delay: 0.3, files: { 'brief.md': '# Brief\nplan', 'subtasks/coder_1.md': 'x', 'subtasks/coder_2.md': 'y' } },
      coder_1: { delay: 0.3, edit: 'a.txt' },
      coder_2: { delay: 0.3, edit: ['a.txt', 'two.txt'] },
      'reviewer@1': { delay: 0.3, verdict: 'revise_1' },
      'reviewer@2': { delay: 0.3, verdict: 'pass' },
      resolve_conflicts: { delay: 0.3 },
    };
    const e = makeEnv('team', template('team'), plan);
    const runId = 'team-run';
    await start(e, runId);
    await pending(e, runId, 'land_gate');
    const acts = (id: string) => events(e, runId).filter((x) => x.t === 'node_activated' && x.node === id).length;
    expect(acts('coder_1')).toBe(2);
    expect(acts('coder_2')).toBe(1);
    // The reviewer's second look lists only the revised coder as new; refs still give both.
    const r2 = events(e, runId).filter((x) => x.t === 'node_activated' && x.node === 'reviewer')[1] as { arrivals: { via?: { from: string }[] }[] };
    expect(r2.arrivals[0]!.via!.map((a) => a.from)).toEqual(['coder_1']);
    const refs = (await cli(e, ['refs', 'join_coders', '--run', runId])).stdout.trim().split('\n');
    expect(refs).toHaveLength(2);
    expect(acts('resolve_conflicts')).toBe(1);
    expect(fs.readFileSync(path.join(runDir(e, runId), 'nodes', 'integrate', 'iter-1', 'shell.log'), 'utf8')).toMatch(/CONFLICT/);
    // coder_2's own file made it into the integration branch.
    expect(git(e, 'ls-tree', '-r', '--name-only', `wf/${runId}/integration`).split('\n')).toContain('two.txt');
  }, 120_000);

  it('3b. gated: plan gate → exhausted review loop → review_gate accept (confirm) → failed tests → test_gate override → land_gate shows the override', async () => {
    const plan = {
      planner: { delay: 0.3, files: { 'brief.md': '# Brief\nplan', 'subtasks/coder_1.md': 'x', 'subtasks/coder_2.md': 'y' } },
      coder_1: { delay: 0.3, edit: 'one.txt' },
      coder_2: { delay: 0.3, edit: 'two.txt' },
      reviewer: { delay: 0.3, verdict: 'revise_1' },
    };
    const e = makeEnv('gated', template('gated'), plan);
    const runId = 'gated-run';
    await start(e, runId, ['--param', 'test_cmd=false']);
    await pending(e, runId, 'plan_gate');
    expect(decide(e, runId, 'plan_gate', 'approve').ok).toBe(true);
    await pending(e, runId, 'review_gate', 90_000);
    const acts = (id: string) => events(e, runId).filter((x) => x.t === 'node_activated' && x.node === id);
    expect(acts('reviewer')).toHaveLength(4); // 1 + max_traversals 3, then on_exhausted → review_gate
    expect(acts('coder_2')).toHaveLength(1);
    expect((acts('review_gate')[0] as { arrivals: { exhausted?: boolean }[] }).arrivals[0]!.exhausted).toBe(true);
    // accept has confirm: true → engine asks first.
    expect(decide(e, runId, 'review_gate', 'accept').ok).toBe(false);
    const gateMd = (gate: string) => fs.readFileSync(path.join(runDir(e, runId), 'nodes', gate, 'iter-1', 'gate.md'), 'utf8').replace(/\s+/g, ' ');
    expect(gateMd('review_gate')).toContain(' 2. Accept diffs & integrate anyway (`accept`) — requires confirmation, note optional 3. ');
    decideLanding(e, runId, 'review_gate', 'accept');
    await pending(e, runId, 'test_gate');
    expect(gateMd('test_gate')).toContain(' 3. Override & proceed to land gate (`override`) — requires confirmation, note required 4. ');
    const ov1 = decideLanding(e, runId, 'test_gate', 'override', 'flaky CI, verified by hand');
    await pending(e, runId, 'land_gate');
    expect(events(e, runId).find((x) => x.t === 'gate_decided' && x.node === 'test_gate')).toMatchObject({ overrides: [{ kind: 'test_override', node: 'test_gate', sha: ov1.sha, note: 'flaky CI, verified by hand' }] });
    const c = decideLanding(e, runId, 'land_gate', 'land');
    expect(c.text).toContain('tests: failed');
    expect(c.text).toContain(`overrides: test_override test_gate @ ${ov1.sha.slice(0, 10)}: flaky CI, verified by hand`);
    expect(fs.readFileSync(path.join(runDir(e, runId), 'nodes', 'land_gate', 'iter-1', 'gate.md'), 'utf8')).toContain(`\nOverride: test_override test_gate @ ${ov1.sha.slice(0, 10)}\n  flaky CI, verified by hand\n`);
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.sha);
    expect(fs.readFileSync(path.join(runDir(e, runId), 'engine', 'summary.md'), 'utf8')).toMatch(/test_override test_gate/);
  }, 150_000);

  it('4. lead: dispatches a parallel subset, integrates rounds, refreshes helper worktrees, hits round_gate after 8 rounds; continue resets the inner loop', async () => {
    const helpers = (...h: string[]) => ({
      delay: 0.1,
      verdict: h.map((x) => `to_${x}`),
      files: Object.fromEntries(h.map((x) => [`tasks/${x}.md`, `do ${x}`])),
    });
    const plan: Record<string, unknown> = {
      'lead@1': { ...helpers('helper_1', 'helper_2'), files: { 'brief.md': '# Brief', 'tasks/helper_1.md': 'a', 'tasks/helper_2.md': 'b' } },
      'lead@2': helpers('helper_1'),
      'lead@10': { delay: 0.1, verdict: 'finish' },
      lead: helpers('research'),
      'helper_1@1': { delay: 0.1, edit: 'h1.txt' },
      'helper_1@2': { delay: 0.1, edit: 'h1b.txt' },
      helper_2: { delay: 0.1, edit: 'h2.txt' },
      researcher: { delay: 0.1 },
    };
    plan.lead = { delay: 0.1, verdict: 'to_research', files: { 'tasks/researcher.md': 'look' } };
    const e = makeEnv('lead', template('lead'), plan);
    const runId = 'lead-run';
    await start(e, runId);
    await pending(e, runId, 'round_gate', 150_000);
    const ev = events(e, runId);
    const acts = (id: string) => ev.filter((x) => x.t === 'node_activated' && x.node === id) as { arrivals: { from: string; via?: { from: string }[] }[] }[];
    expect(acts('lead')).toHaveLength(9); // round 1 + 8 loop traversals
    expect(acts('helper_1')).toHaveLength(2);
    expect(acts('helper_2')).toHaveLength(1);
    expect(acts('researcher')).toHaveLength(7);
    // Round 2 dispatched only helper_1: the dispatched join waited for it alone.
    const rounds = ev.filter((x) => x.t === 'node_activated' && x.node === 'round_integrate') as { arrivals: { via?: { from: string }[] }[] }[];
    expect(rounds[0]!.arrivals[0]!.via!.map((a) => a.from).sort()).toEqual(['helper_1', 'helper_2']);
    expect(rounds[1]!.arrivals[0]!.via!.map((a) => a.from)).toEqual(['helper_1']);
    // helper_1's round-2 worktree was refreshed from the integration (it sees helper_2's round-1 file).
    const tree = git(e, 'ls-tree', '-r', '--name-only', `refs/rex-wf/snap/${runId}/helper_1/iter-2`).split('\n');
    expect(tree).toEqual(expect.arrayContaining(['h1.txt', 'h1b.txt', 'h2.txt']));
    const inner = (await status(e, runId)).edges.find((x) => x.from === 'round_integrate' && x.to === 'lead')!;
    expect(inner.traversals).toBe(8);
    expect(decide(e, runId, 'round_gate', 'continue').ok).toBe(true);
    await waitFor('lead round 10', () => events(e, runId).filter((x) => x.t === 'node_activated' && x.node === 'lead').length === 10, 20_000);
    expect((await status(e, runId)).edges.find((x) => x.from === 'round_integrate' && x.to === 'lead')!.traversals).toBe(0);
    await pending(e, runId, 'land_gate', 60_000);
    const c = decideLanding(e, runId, 'land_gate', 'land');
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.sha);
    for (const f of ['h1.txt', 'h1b.txt', 'h2.txt']) expect(fs.existsSync(path.join(e.repo, f)), f).toBe(true);
  }, 240_000);
});
