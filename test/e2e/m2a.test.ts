/**
 * M2a acceptance tests (IMPLEMENTATION_PLAN §M2a) against an isolated Rex server, fake agents.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, cli, decideLanding, events, git, ipc, isolatedServerOk, makeEnv, status, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(e: Env, runId: string, wf = 'wf'): Promise<void> {
  const r = await cli(e, ['run', wf, '--input', 'add a greeting', '--run-id', runId]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, runId));
}
const runDir = (e: Env, runId: string) => path.join(e.repo, '.rex-wf', 'runs', runId);
const prompt = (e: Env, runId: string, node: string, iter = 1) => fs.readFileSync(path.join(runDir(e, runId), 'nodes', node, `iter-${iter}`, 'prompt.md'), 'utf8');
const nodeStatus = async (e: Env, runId: string, id: string) => (await status(e, runId)).nodes.find((n) => n.id === id)?.status;
const ended = (e: Env, runId: string) => waitFor('run ended', () => events(e, runId).find((x) => x.t === 'run_ended'), 40_000);
const gatePending = (e: Env, runId: string, gate: string) => waitFor(`${gate} pending`, async () => (await nodeStatus(e, runId, gate)) === 'waiting on you', 40_000, 400);

describe.skipIf(!ok)('M2a acceptance (isolated Rex server)', () => {
  it('1a. solo: worktree → integrate → test → pinned-SHA 2-step landing (ff-only) → report', async () => {
    const e = makeEnv('solo', template('solo'), { worker: { delay: 1, edit: 'greet.txt' } });
    const runId = 'solo-run';
    await start(e, runId);
    await gatePending(e, runId, 'land_gate');
    const baseSha = (events(e, runId)[0] as { base_sha: string }).base_sha;
    expect(git(e, 'rev-parse', 'main')).toBe(baseSha); // nothing touches the base branch before landing
    // A stale SHA is refused: the engine asks again.
    const stale = ipc<{ ok: boolean }>(e, 'gate_decide', { run_id: runId, node: 'land_gate', iter: 1, choice: 'approved', note: null, confirm_sha: 'deadbeef' });
    expect(stale.ok).toBe(false);
    const gateMd = fs.readFileSync(path.join(runDir(e, runId), 'nodes', 'land_gate', 'iter-1', 'gate.md'), 'utf8');
    expect(gateMd).toMatch(/Integration: `[0-9a-f]{40}` \(2 commits over main\)/);
    // The solo default test_cmd "true" runs no tests: SKIPPED, and landing needs the untested acknowledgment.
    expect(gateMd).toContain('Tests at this SHA: SKIPPED (no test command ran at this commit)');
    const c = decideLanding(e, runId, 'land_gate', 'approved');
    expect(c.ack_required).toBe(true);
    expect(c.text).toMatch(/^Land changes onto main\?: [0-9a-f]{10} \(2 commits over main\); tests: SKIPPED \(no test command ran\); press A to land untested code$/);
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.approved_sha);
    expect(fs.readFileSync(path.join(e.repo, 'greet.txt'), 'utf8')).toBe('edit by solo-run:worker:1\n');
    const refs = JSON.parse(fs.readFileSync(path.join(runDir(e, runId), 'engine', 'refs.json'), 'utf8'));
    expect(refs.landed_sha).toBe(c.approved_sha);
    const report = fs.readFileSync(path.join(runDir(e, runId), 'nodes', 'report', 'iter-1', 'report.md'), 'utf8');
    expect(report).toContain(`\`${c.approved_sha}\` on \`main\``);
    expect(report).toMatch(/\*\*Diff:\*\* \S+integration\.diff/);
    expect(report).toContain('- **Tests:** SKIPPED (acknowledged untested)');
    expect(events(e, runId).find((x) => x.t === 'override')).toMatchObject({ kind: 'untested_ack', sha: c.approved_sha });
    expect(fs.readFileSync(path.join(runDir(e, runId), 'engine', 'integration.diff'), 'utf8')).toContain('+edit by solo-run:worker:1');
    expect(events(e, runId).find((x) => x.t === 'gate_decided')).toMatchObject({ approved_sha: c.approved_sha, confirmed: true });
  }, 90_000);

  it('1b. panel: three providers in parallel → join → synthesize sees all arrivals', async () => {
    const e = makeEnv('panel', template('panel'), { panel_1: { delay: 1 }, panel_2: { delay: 2 }, panel_3: { delay: 1 } });
    const runId = 'panel-run';
    await start(e, runId);
    await ended(e, runId);
    const acts = events(e, runId).filter((x) => x.t === 'node_activated').map((x) => (x as { node: string }).node);
    expect(acts.slice(0, 3).sort()).toEqual(['panel_1', 'panel_2', 'panel_3']);
    const spawns = events(e, runId).filter((x) => x.t === 'spawn_done');
    // The three panel agents start together in one tab (one spawn batch).
    expect(new Set(spawns.slice(0, 3).map((x) => (x as { block_id: string }).block_id)).size).toBe(3);
    const p = prompt(e, runId, 'synthesize');
    for (const n of ['panel_1', 'panel_2', 'panel_3']) expect(p).toContain(`nodes/${n}/iter-1/output.md`);
    expect(events(e, runId).find((x) => x.t === 'run_ended')).toMatchObject({ outcome: 'completed' });
  }, 90_000);

  it('1c. race: three worktrees → judge picks coder_2 → lands only the winner; losing branches preserved', async () => {
    const plan = {
      coder_1: { delay: 1, edit: 'c1.txt' },
      coder_2: { delay: 1, edit: 'c2.txt' },
      coder_3: { delay: 1, edit: 'c3.txt' },
      judge: { delay: 1, verdict: 'pick', data: { winner: 'coder_2' } },
    };
    const e = makeEnv('race', template('race'), plan);
    const runId = 'race-run';
    await start(e, runId);
    await gatePending(e, runId, 'land_gate');
    const c = decideLanding(e, runId, 'land_gate', 'land');
    expect(c.text).toMatch(/^Land winner \(coder_2\) onto main\?/);
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.approved_sha);
    expect(fs.existsSync(path.join(e.repo, 'c2.txt'))).toBe(true);
    expect(fs.existsSync(path.join(e.repo, 'c1.txt'))).toBe(false);
    expect(fs.existsSync(path.join(e.repo, 'c3.txt'))).toBe(false);
    const branches = git(e, 'branch', '--format=%(refname:short)').split('\n');
    for (const b of ['coder_1', 'coder_2', 'coder_3']) expect(branches).toContain(`wf/${runId}/${b}`);
    // Losers keep their work on their own snapshot refs.
    expect(git(e, 'show', `refs/rex-wf/snap/${runId}/coder_1/iter-1:c1.txt`)).toBe(`edit by ${runId}:coder_1:1`);
    const report = fs.readFileSync(path.join(runDir(e, runId), 'nodes', 'report', 'iter-1', 'report.md'), 'utf8');
    expect(report).toContain('**Winner:** `coder_2`');
  }, 90_000);

  it('2. max_parallel: 2 queues the 3rd panel agent until a slot opens', async () => {
    const wf = { ...template('panel'), max_parallel: 2 };
    const e = makeEnv('maxpar', wf, { panel_1: { delay: 3 }, panel_2: { delay: 3 }, panel_3: { delay: 1 } });
    const runId = 'maxpar-run';
    await start(e, runId);
    const s = await waitFor('two running, one queued', async () => {
      const st = await status(e, runId);
      const by = Object.fromEntries(st.nodes.map((n) => [n.id, n.status]));
      return by.panel_1 === 'working' && by.panel_2 === 'working' && by.panel_3 === 'queued' ? st : null;
    }, 20_000, 300);
    expect(s.nodes.find((n) => n.id === 'panel_3')?.iter).toBe(0);
    await ended(e, runId);
    const ev = events(e, runId);
    const firstDone = ev.findIndex((x) => x.t === 'node_completed' && ['panel_1', 'panel_2'].includes((x as { node: string }).node));
    const p3 = ev.findIndex((x) => x.t === 'node_activated' && x.node === 'panel_3');
    expect(p3).toBeGreaterThan(firstDone);
  }, 90_000);

  it('3a. workspace_setup copies a gitignored .env into worktrees; it never reaches a snapshot or the base branch', async () => {
    const wf = { ...template('solo'), workspace_setup: { copy_untracked: ['.env'], commands: ['echo setup >> .setup-ran'] } };
    const e = makeEnv('envcopy', wf, { worker: { delay: 1, edit: 'greet.txt' } }, {}, (repo) => {
      fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.setup-ran\n');
      fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
    });
    const runId = 'env-run';
    await start(e, runId);
    await gatePending(e, runId, 'land_gate');
    const wt = (await status(e, runId)).nodes.find((n) => n.id === 'worker');
    expect(wt).toBeTruthy();
    const worktree = path.join(e.env.REX_WF_WORKTREES!, runId, 'worker');
    const wtDir = fs.existsSync(worktree) ? worktree : git(e, 'worktree', 'list', '--porcelain').split('\n').find((l) => l.endsWith('/worker'))!.slice(9);
    expect(fs.readFileSync(path.join(wtDir, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(fs.readFileSync(path.join(wtDir, '.setup-ran'), 'utf8')).toBe('setup\n');
    const tree = git(e, 'ls-tree', '-r', '--name-only', `refs/rex-wf/snap/${runId}/worker/iter-1`).split('\n');
    expect(tree).toContain('greet.txt');
    expect(tree).not.toContain('.env');
    expect(tree).not.toContain('.setup-ran');
    decideLanding(e, runId, 'land_gate', 'approved');
    await ended(e, runId);
    expect(git(e, 'ls-tree', '-r', '--name-only', 'main').split('\n')).not.toContain('.env');
  }, 90_000);

  it('3b. CLAUDE.md is bridged to agy and codex (not claude), and not duplicated when AGENTS.md symlinks to it', async () => {
    const plan = { panel_1: { delay: 0.5 }, panel_2: { delay: 0.5 }, panel_3: { delay: 0.5 }, synthesize: { delay: 0.5 } };
    const count = (s: string) => s.split('MARKER-CLAUDE-RULES').length - 1;
    const plain = makeEnv('bridge', template('panel'), plan, {}, (repo) => fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\nMARKER-CLAUDE-RULES\n'));
    await start(plain, 'bridge-run');
    await ended(plain, 'bridge-run');
    expect(count(prompt(plain, 'bridge-run', 'panel_1'))).toBe(0); // claude loads CLAUDE.md natively
    expect(count(prompt(plain, 'bridge-run', 'panel_2'))).toBe(1); // agy
    expect(count(prompt(plain, 'bridge-run', 'panel_3'))).toBe(1); // codex
    expect(prompt(plain, 'bridge-run', 'panel_2')).toContain('## Project instructions (bridged)');

    const linked = makeEnv('bridgelink', template('panel'), plan, {}, (repo) => {
      fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Rules\nMARKER-CLAUDE-RULES\n');
      fs.symlinkSync('CLAUDE.md', path.join(repo, 'AGENTS.md'));
    });
    await start(linked, 'bridgelink-run');
    await ended(linked, 'bridgelink-run');
    for (const n of ['panel_1', 'panel_2', 'panel_3']) expect(count(prompt(linked, 'bridgelink-run', n)), n).toBe(0);
  }, 120_000);

  it('4. session reuse keeps one live pane and sends only changed pack items', async () => {
    const wf = {
      version: 1,
      name: 'reuse',
      agents: { c: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', type: 'agent', agent: 'c', workspace: 'scratch', prompt: 'First: {{run.input}}' },
        { id: 'b', type: 'agent', agent: 'c', workspace: 'scratch', session: 'reuse:a', prompt: 'Second, given {{nodes.a.path}}' },
        { id: 'done', type: 'end', outcome: 'completed' },
      ],
      edges: [
        { from: 'start.out', to: 'a' },
        { from: 'a.done', to: 'b' },
        { from: 'b.done', to: 'done' },
      ],
    };
    const e = makeEnv('reuse', wf, { a: { delay: 1 }, b: { delay: 1 } });
    const runId = 'reuse-run';
    await start(e, runId);
    await ended(e, runId);
    const spawns = events(e, runId).filter((x) => x.t === 'spawn_done');
    expect(spawns.map((x) => (x as { node: string }).node)).toEqual(['a']);
    const st = await status(e, runId);
    expect(st.nodes.find((n) => n.id === 'b')?.block_id).toBe(st.nodes.find((n) => n.id === 'a')?.block_id);
    const pa = prompt(e, runId, 'a');
    const pb = prompt(e, runId, 'b');
    expect(pa).toContain('## Repo map');
    expect(pb).not.toContain('## Repo map'); // unchanged, already seen by this live session
    expect(pb).toContain('## Task');
    expect(pb).toContain('nodes/a/iter-1/output.md');
  }, 90_000);

  it('5. base branch moved since run start blocks the run; Re-integrate on the new base, then land', async () => {
    const e = makeEnv('basemoved', template('solo'), { worker: { delay: 4, edit: 'greet.txt' } });
    const runId = 'base-run';
    await start(e, runId);
    await waitFor('worker spawned', () => events(e, runId).some((x) => x.t === 'spawn_done' && x.node === 'worker'));
    fs.writeFileSync(path.join(e.repo, 'upstream.txt'), 'someone else\n');
    git(e, 'add', 'upstream.txt');
    git(e, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'upstream change');
    const moved = git(e, 'rev-parse', 'main');
    const held = await waitFor('base_moved hold', async () => (await status(e, runId)).nodes.find((n) => n.id === 'worker')?.holds?.find((h) => h.reason === 'base_moved'), 30_000, 400);
    expect(held.detail).toMatch(/base branch moved since run start/);
    await new Promise((r) => setTimeout(r, 1500));
    expect(events(e, runId).some((x) => x.t === 'node_activated' && x.node === 'integrate')).toBe(false);
    expect((await status(e, runId)).detail).toBe('needs you');
    const r = await cli(e, ['recover', 'worker', 'reintegrate', '--run', runId]);
    expect(r.code, r.stderr).toBe(0);
    await gatePending(e, runId, 'land_gate');
    const c = decideLanding(e, runId, 'land_gate', 'approved');
    await ended(e, runId);
    expect(git(e, 'rev-parse', 'main')).toBe(c.approved_sha);
    expect(git(e, 'merge-base', '--is-ancestor', moved, 'main') === '').toBe(true);
    expect(fs.existsSync(path.join(e.repo, 'upstream.txt'))).toBe(true);
    expect(fs.existsSync(path.join(e.repo, 'greet.txt'))).toBe(true);
    expect(events(e, runId).find((x) => x.t === 'base_rebased')).toMatchObject({ sha: moved, reason: 'reintegrate' });
  }, 90_000);
  it('6. a forked child that edits its parent\'s checkout is held before anything downstream runs', async () => {
    const wf = {
      version: 1,
      name: 'fork',
      agents: { c: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', type: 'agent', agent: 'c', workspace: 'scratch', prompt: 'Explore: {{run.input}}' },
        { id: 'b', type: 'agent', agent: 'c', workspace: 'scratch', session: 'fork:a', prompt: 'Continue from the exploration' },
        { id: 'after', type: 'shell', cwd: 'repo', cmd: 'true' },
        { id: 'done', type: 'end', outcome: 'completed' },
      ],
      edges: [
        { from: 'start.out', to: 'a' },
        { from: 'a.done', to: 'b' },
        { from: 'b.done', to: 'after' },
        { from: 'after.ok', to: 'done' },
      ],
    };
    const e = makeEnv('fork', wf, { a: { delay: 0.5 }, b: { delay: 0.5, edit: '../a/oops.txt' } });
    const runId = 'fork-run';
    await start(e, runId);
    const h = await waitFor('fork_parent_edited hold', async () => (await status(e, runId)).nodes.find((n) => n.id === 'b')?.holds?.find((x) => x.reason === 'fork_parent_edited'), 30_000, 400);
    expect(h.detail).toContain('oops.txt');
    expect(events(e, runId).some((x) => x.t === 'node_completed' && x.node === 'b')).toBe(false);
    expect(events(e, runId).some((x) => x.t === 'node_activated' && x.node === 'after')).toBe(false);
    const r = await cli(e, ['recover', 'b', 'clear', '--run', runId]);
    expect(r.code, r.stderr).toBe(0);
    await ended(e, runId);
    expect(events(e, runId).find((x) => x.t === 'run_ended')).toMatchObject({ outcome: 'completed' });
  }, 90_000);
});
