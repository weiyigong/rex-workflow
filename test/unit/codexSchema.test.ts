/**
 * Regression tests for the Codex review findings in lane C-schema (core batch exhaustion, context bridge
 * containment, reuse launch restrictions, shared-session concurrency, exhaustion routes into joins,
 * landing through an exhausted loop, done-capable tool restrictions, test shells on the integration).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunCore } from '../../src/engine/core.ts';
import { instructionBridge, repoMap } from '../../src/engine/contextPack.ts';
import { type AgentDefinition, AgentDefinitionSchema, launchSignature } from '../../src/schema/agents.ts';
import type { NewEvent, RunEvent } from '../../src/schema/events.ts';
import { Graph } from '../../src/schema/graph.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import type { GateNode } from '../../src/schema/workflow.ts';
import { iterations, loadTemplate, simulate, happy } from '../helpers.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;

const errors = (wf: Raw) => validateWorkflow(wf, { forkProviders: ['claude'] }).diagnostics.filter((d) => d.level === 'error');
const codes = (wf: Raw) => errors(wf).map((d) => d.code);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

// ---------------------------------------------------------------------------------------------------------
// [P1] core.ts: a completion's loop edges are one batch
// ---------------------------------------------------------------------------------------------------------

describe('[P1] loop batch exhaustion (core.ts)', () => {
  it('gated: one exhausted revise loop routes the whole batch to review_gate; coder_2 is not revised and integration sees both inputs', () => {
    let integrateChecked = false;
    const { core } = simulate(
      loadTemplate('gated'),
      happy({
        // Three single revisions exhaust revise_1; the fourth review asks for both coders.
        reviewer: (i) => ({ verdicts: i <= 3 ? ['revise_1'] : ['revise_1', 'revise_2'] }),
        review_gate: () => ({ verdicts: ['accept'] }),
        integrate: (_i, c) => {
          // Integration must never run while a sibling revision is outstanding.
          expect(c.node('coder_2').phase).not.toBe('active');
          expect(c.node('coder_2').pending).toEqual([]);
          expect([...c.state.joins.get('join_coders')!.keys()].sort()).toEqual(['coder_1.done->join_coders', 'coder_2.done->join_coders']);
          integrateChecked = true;
          return { verdicts: ['ok'] };
        },
      }),
    );
    expect(integrateChecked).toBe(true);
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'coder_1')).toBe(4);
    expect(iterations(core, 'coder_2')).toBe(1); // the non-exhausted sibling back-edge did not fire
    expect(core.state.traversals.get('reviewer.revise_2->coder_2')).toBe(0);
    expect(iterations(core, 'review_gate')).toBe(1);
    const gateArrivals = core.node('review_gate').history[0]!.arrivals;
    expect(gateArrivals.map((a) => a.edge)).toEqual(['reviewer.revise_1->coder_1']);
    expect(gateArrivals[0]).toMatchObject({ exhausted: true });
  });

  it('team: an exhausted blocked loop holds the batch instead of revising the sibling alone', () => {
    const { core } = simulate(
      loadTemplate('team'),
      happy({ reviewer: (i) => ({ verdicts: i <= 3 ? ['revise_1'] : ['revise_1', 'revise_2'] }) }),
    );
    expect(core.state.ended).toBeNull();
    expect(iterations(core, 'coder_2')).toBe(1);
    expect(core.state.traversals.get('reviewer.revise_2->coder_2')).toBe(0);
    expect(core.node('coder_2').pending).toEqual([]);
    const holds = [...core.state.holds.values()];
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ node: 'reviewer', reason: 'loop_exhausted', edge: 'reviewer.revise_1->coder_1' });
    expect(holds[0]!.detail).toContain('reviewer.revise_2->coder_2');
  });

  it('both loops of a batch exhausting into the same target still route there (one activation)', () => {
    const { core } = simulate(
      loadTemplate('gated'),
      happy({
        reviewer: (i) => ({ verdicts: ['revise_1', 'revise_2'] }),
        review_gate: () => ({ verdicts: ['accept'] }),
      }),
    );
    void core;
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'review_gate')).toBe(1);
    expect(core.node('review_gate').history[0]!.arrivals.map((a) => a.edge).sort()).toEqual(['reviewer.revise_1->coder_1', 'reviewer.revise_2->coder_2']);
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P2] core.ts runtime guard + validate.ts: nodes sharing a session / attach slot never run concurrently
// ---------------------------------------------------------------------------------------------------------

const AG = { a: { provider: 'claude' } };
function shortcutWf(attach: boolean): Raw {
  const agent = (id: string, session?: string) =>
    attach ? { id, type: 'agent', agent: 'a', target: 'attach', slot: 'pane', prompt: 'p' } : { id, type: 'agent', agent: 'a', prompt: 'p', ...(session ? { session } : {}) };
  return {
    version: 1,
    name: 'shortcut',
    agents: AG,
    nodes: [
      { id: 'start', type: 'start' },
      agent('root'),
      agent('b', 'reuse:root'),
      agent('c', 'reuse:root'),
      { id: 'j', type: 'join' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'root' },
      { from: 'root.done', to: 'b' },
      { from: 'root.done', to: 'c' },
      { from: 'b.done', to: 'c' },
      { from: 'c.done', to: 'j' },
      { from: 'j.out', to: 'done' },
    ],
  };
}

describe('[P2] shared session / slot concurrency', () => {
  it('rejects a reuse chain whose members can run concurrently through a shortcut edge', () => {
    expect(codes(shortcutWf(false))).toContain('shared_session_concurrent');
  });

  it('rejects the same shape for attach nodes sharing one slot', () => {
    expect(codes(shortcutWf(true))).toContain('shared_session_concurrent');
  });

  it('accepts a proper chain (discuss reuses agent_a for synthesize)', () => {
    expect(codes(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'templates', 'discuss.json'), 'utf8')))).toEqual([]);
  });

  it('the scheduler never activates two members of one session group at once', () => {
    // a dominates b, but a can be re-entered (from q) while b runs: XOR merge of parallel branches.
    const wf = validateWorkflow({
      version: 1,
      name: 'guard',
      agents: AG,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'p', type: 'shell', cmd: 'true' },
        { id: 'q', type: 'shell', cmd: 'true' },
        { id: 'a', type: 'agent', agent: 'a', prompt: 'x' },
        { id: 'b', type: 'agent', agent: 'a', session: 'reuse:a', prompt: 'y' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'p' },
        { from: 'start.out', to: 'q' },
        { from: 'p.ok', to: 'a' },
        { from: 'q.ok', to: 'a' },
        { from: 'a.done', to: 'b' },
        { from: 'b.done', to: 'done' },
      ],
    });
    expect(wf.ok).toBe(true);
    const core = new RunCore(wf.workflow!);
    let clock = 0;
    const emit = (e: NewEvent) => core.apply({ ...e, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString() } as RunEvent);
    emit({ t: 'run_started', run_id: 'r', workflow_name: 'guard', repo: '/r', base_branch: 'main', base_sha: 'b', input: 'i', params: {}, bindings: {}, rex_session: null, worktrees_root: '/w', workflow_sha256: 'x', bin: '/b' });
    const complete = (id: string, verdicts: string[]) => {
      const n = core.node(id);
      emit({ t: 'node_completed', node: id, iter: n.iter, generation: n.activeGen!, status: 'ok', verdicts, data: {} });
    };
    for (const id of core.schedule().activate) emit(core.activationEvent(id));
    complete('p', ['ok']);
    expect(core.schedule().activate).toEqual(['a']);
    emit(core.activationEvent('a'));
    complete('a', ['done']);
    emit(core.activationEvent('b'));
    complete('q', ['ok']); // a is ready again while b (same session) is active
    const s = core.schedule();
    expect(s.activate).not.toContain('a');
    expect(s.queued).toContain('a');
    expect(core.node('a').pending).toHaveLength(1); // kept, not dropped
    // Once b is no longer running (cancelled here), a may go.
    emit({ t: 'node_cancelled', node: 'b', iter: core.node('b').iter, reason: 'test' });
    expect(core.schedule().activate).toEqual(['a']);
  });

  it('does not activate two ready members of one group in the same pass', () => {
    const wf = validateWorkflow(shortcutWf(false)).workflow!; // invalid, but the core must still serialize
    const core = new RunCore(wf);
    let clock = 0;
    const emit = (e: NewEvent) => core.apply({ ...e, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString() } as RunEvent);
    emit({ t: 'run_started', run_id: 'r', workflow_name: 'x', repo: '/r', base_branch: 'main', base_sha: 'b', input: 'i', params: {}, bindings: {}, rex_session: null, worktrees_root: '/w', workflow_sha256: 'x', bin: '/b' });
    emit(core.activationEvent('root'));
    const n = core.node('root');
    emit({ t: 'node_completed', node: 'root', iter: n.iter, generation: n.activeGen!, status: 'ok', verdicts: ['done'], data: {} });
    const s = core.schedule();
    expect(s.activate).toEqual(['b']);
    expect(s.queued).toEqual(['c']);
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P2] graph.ts / validate.ts: exhaustion routes into joins
// ---------------------------------------------------------------------------------------------------------

describe('[P2] on_exhausted into a join', () => {
  const wf = (mode: 'all' | 'other-input'): Raw => ({
    version: 1,
    name: 'exj',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 's', type: 'shell', cmd: 'false' },
      ...(mode === 'other-input' ? [{ id: 't', type: 'shell', cmd: 'true' }] : []),
      { id: 'j', type: 'join' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 's' },
      ...(mode === 'other-input' ? [{ from: 'start.out', to: 't' }, { from: 't.ok', to: 'j' }] : []),
      { from: 's.fail', to: 's', loop: true, max_traversals: 1, on_exhausted: 'j' },
      { from: 's.ok', to: mode === 'other-input' ? 'j' : 'done' },
      { from: 'j.out', to: 'done' },
    ],
  });

  it('is rejected at validation (a join cannot account for an exhaustion route)', () => {
    expect(codes(wf('all'))).toContain('on_exhausted_join');
    expect(codes(wf('other-input'))).toContain('on_exhausted_join');
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P2] graph.ts: landing reachability through a gate choice's own exhausted loop
// ---------------------------------------------------------------------------------------------------------

describe('[P2] landing through an exhausted gate loop', () => {
  const raw: Raw = {
    version: 1,
    name: 'exland',
    agents: AG,
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: 'a', prompt: 'p' },
      { id: 'g', type: 'gate', choices: [{ id: 'ship', label: 'Ship' }, { id: 'again', label: 'Again' }] },
      { id: 'land', type: 'shell', cmd: 'git merge --ff-only "$WF_APPROVED_SHA"', role: 'land' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.done', to: 'g' },
      { from: 'g.ship', to: 'land' },
      { from: 'g.again', to: 'worker', loop: true, max_traversals: 1, on_exhausted: 'land' },
      { from: 'land.ok', to: 'done' },
    ],
  };

  it('landingChoices includes a choice whose loop exhausts into land', () => {
    const v = validateWorkflow(raw);
    expect(v.ok).toBe(true);
    const g = new Graph(v.workflow!);
    expect(g.landingChoices(g.node('g') as GateNode).sort()).toEqual(['again', 'ship']);
  });

  it('portReachesLand: exhaustion routes count, loop targets only when asked', () => {
    const g = new Graph(validateWorkflow(raw).workflow!);
    expect(g.portReachesLand('g', 'again', { loops: false, stopAtGates: false })).toBe(true);
    expect(g.portReachesLand('g', 'ship', { loops: false, stopAtGates: false })).toBe(true);
    const gated = new Graph(loadTemplate('gated'));
    // retry loops back to the coders (not an override); override proceeds toward land through land_gate.
    expect(gated.portReachesLand('test_gate', 'retry', { loops: false, stopAtGates: false })).toBe(false);
    expect(gated.portReachesLand('test_gate', 'override', { loops: false, stopAtGates: false })).toBe(true);
    expect(gated.portReachesLand('test_gate', 'override', { loops: true, stopAtGates: true })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P1] agents.ts / validate.ts: reuse keeps enforceable launch restrictions
// ---------------------------------------------------------------------------------------------------------

describe('[P1] reuse launch restrictions', () => {
  const def = (x: Raw): AgentDefinition => AgentDefinitionSchema.parse({ provider: 'claude', ...x });

  it('launchSignature covers every enforceable launch restriction', () => {
    const base = def({});
    for (const extra of [
      { tools: ['Read'] },
      { disallowed_tools: ['Edit'] },
      { mcp_config: ['mcp.json'] },
      { extra_args: ['--permission-mode', 'plan'] },
      { setting_sources: 'project' },
      { env: ['SECRET_TOKEN'] },
    ]) {
      expect(launchSignature(def(extra)), JSON.stringify(extra)).not.toBe(launchSignature(base));
    }
    // Spelling differences that launch identically do not matter.
    expect(launchSignature(def({ tools: [] }))).toBe(launchSignature(base));
    expect(launchSignature(def({ tools: ['Read', 'Bash'] }))).toBe(launchSignature(def({ tools: ['Bash', 'Read', 'Bash'] })));
    expect(launchSignature(def({ instructions: 'role text' }))).toBe(launchSignature(base));
  });

  it('rejects a restricted reviewer reusing an unrestricted coder session', () => {
    const wf: Raw = {
      version: 1,
      name: 'reuse',
      agents: { coder: { provider: 'claude' }, reviewer: { provider: 'claude', disallowed_tools: ['Edit', 'Write'] } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'coder', type: 'agent', agent: 'coder', prompt: 'p' },
        { id: 'reviewer', type: 'agent', agent: 'reviewer', session: 'reuse:coder', prompt: 'r' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'coder' },
        { from: 'coder.done', to: 'reviewer' },
        { from: 'reviewer.done', to: 'done' },
      ],
    };
    expect(codes(wf)).toContain('reuse_launch_mismatch');
    wf.agents.reviewer = { provider: 'claude' };
    expect(codes(wf)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P2] validate.ts: restricted claude agents must keep a way to run `rex-wf done`
// ---------------------------------------------------------------------------------------------------------

describe('[P2] restricted agents can call done', () => {
  const wf = (agent: Raw): Raw => ({
    version: 1,
    name: 'done',
    agents: { a: agent },
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'w', type: 'agent', agent: 'a', prompt: 'p' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'w' },
      { from: 'w.done', to: 'done' },
    ],
  });

  it('rejects a tool set without Bash and a Bash denial', () => {
    expect(codes(wf({ provider: 'claude', tools: ['Read'] }))).toContain('done_unreachable');
    expect(codes(wf({ provider: 'claude', tools: ['Read'], disallowed_tools: ['Bash'] }))).toContain('done_unreachable');
    expect(codes(wf({ provider: 'claude', disallowed_tools: ['Bash'] }))).toContain('done_unreachable');
    expect(codes(wf({ provider: 'claude', disallowed_tools: ['Bash(*)'] }))).toContain('done_unreachable');
  });

  it('accepts restrictions that keep Bash available', () => {
    expect(codes(wf({ provider: 'claude', tools: ['Read', 'Bash'] }))).toEqual([]);
    expect(codes(wf({ provider: 'claude', tools: ['default'] }))).toEqual([]);
    expect(codes(wf({ provider: 'claude', disallowed_tools: ['Edit', 'Bash(rm:*)'] }))).toEqual([]);
    expect(codes(wf({ provider: 'claude' }))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Decided rule: role: "test" shells qualify the integration SHA, so they run on the integration
// ---------------------------------------------------------------------------------------------------------

describe('role: "test" requires cwd: "integration"', () => {
  const wf = (cwd?: string): Raw => ({
    version: 1,
    name: 't',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'test', type: 'shell', cmd: 'npm test', role: 'test', ...(cwd ? { cwd } : {}) },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 'test' },
      { from: 'test.ok', to: 'done' },
    ],
  });

  it('rejects the default repo cwd and accepts integration', () => {
    expect(codes(wf())).toContain('test_cwd');
    expect(codes(wf('repo'))).toContain('test_cwd');
    expect(codes(wf('integration'))).toEqual([]);
  });

  it('every fixture template complies', () => {
    const dir = path.join(import.meta.dirname, '..', 'fixtures', 'templates');
    for (const f of fs.readdirSync(dir)) {
      expect(codes(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))), f).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// [P1] contextPack.ts: bridged content stays inside tracked repository content
// ---------------------------------------------------------------------------------------------------------

function git(dir: string, ...args: string[]) {
  execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
}
function gitRepo(files: Record<string, string>, symlinks: Record<string, string> = {}): string {
  const dir = mkTmp('rexwf-cs-');
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  for (const [rel, target] of Object.entries(symlinks)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, rel));
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
const CODEX_NATIVE = ['AGENTS.md'];

describe('[P1] instruction bridge containment', () => {
  it('never embeds a file outside the checkout through a tracked symlink', async () => {
    const outside = path.join(mkTmp('rexwf-outside-'), 'private.md');
    fs.writeFileSync(outside, 'PRIVATE OUTSIDE SECRET');
    const repo = gitRepo({ 'GEMINI.md': 'gemini rules' }, { 'CLAUDE.md': outside });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b?.text ?? '').not.toContain('PRIVATE OUTSIDE SECRET');
    expect(b!.files).toEqual(['GEMINI.md']);
  });

  it('never embeds an untracked in-repo file through a tracked symlink', async () => {
    const repo = gitRepo({ 'README.md': 'r' }, { 'CLAUDE.md': 'notes/local.md' });
    fs.mkdirSync(path.join(repo, 'notes'));
    fs.writeFileSync(path.join(repo, 'notes', 'local.md'), 'UNTRACKED LOCAL NOTES');
    expect(await instructionBridge(repo, CODEX_NATIVE)).toBeNull();
  });

  it('still bridges a tracked symlink to a tracked in-repo file', async () => {
    const repo = gitRepo({ 'docs/rules.md': 'shared rules' }, { 'CLAUDE.md': 'docs/rules.md' });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b!.files).toEqual(['CLAUDE.md']);
    expect(b!.text).toContain('shared rules');
  });

  it('skips copy_untracked paths (and symlinks resolving into them)', async () => {
    const repo = gitRepo({ 'CLAUDE.md': 'copied local rules', 'GEMINI.md': 'g' }, { '.claude/CLAUDE.md': '../CLAUDE.md' });
    const b = await instructionBridge(repo, CODEX_NATIVE, ['CLAUDE.md']);
    expect(b!.files).toEqual(['GEMINI.md']);
    expect(b!.text).not.toContain('copied local rules');
  });

  it('repoMap does not read a package.json that resolves outside the checkout', async () => {
    const outside = path.join(mkTmp('rexwf-outside-'), 'package.json');
    fs.writeFileSync(outside, JSON.stringify({ scripts: { test: 'echo OUTSIDE-SCRIPT' } }));
    const repo = gitRepo({ 'README.md': 'r' }, { 'package.json': outside });
    expect(await repoMap(repo)).not.toContain('OUTSIDE-SCRIPT');
    const ok = gitRepo({ 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }) });
    expect(await repoMap(ok)).toContain('`test`: `vitest`');
  });
});
