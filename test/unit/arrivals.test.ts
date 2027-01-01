/**
 * 3a.1: a prompt whose template shows {{arrivals}} never gets them again from the Context Pack, and a
 * discussion reports how it really ended (agreed, round limit reached, stopped). And what a canvas is told
 * of the arrivals: what activated a gate is what its card offers to read.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { discussionOf } from '../../src/engine/discussion.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { LayoutNode, RexClient } from '../../src/engine/rexClient.ts';
import { parseWorkflowOrThrow, validateWorkflow } from '../../src/schema/validate.ts';
import { type Raw as RawGraph, graphOf } from './helpers/graph.ts';
import { type Responder, happy, loadTemplate, simulate } from '../helpers.ts';

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR'];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-arrivals-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.REX_WF_FAKE_AGENT;
  Object.assign(process.env, {
    REX_WF_STATE_DIR: path.join(tmp, 'state'),
    REX_WF_REX_BIN: '/nonexistent/rex',
    REX_WF_REX_SERVER: '/nonexistent/rex.sock',
    CODEX_HOME: path.join(tmp, 'codex-home'),
    ANTIGRAVITY_APP_DATA_DIR: path.join(tmp, 'agy-data'),
  });
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** In-memory Rex whose panes always run an idle claude. */
function fakeRex(): RexClient {
  const panes = new Map<string, string>();
  const fg = (b: string) => ({ pid: 1000 + Number(b.split('-')[1]), name: 'claude' });
  return {
    server: null,
    createSession: async () => ({ session_id: 'sess-1', block_ids: ['canvas'], window_id: 'w0' }),
    sessionExists: async () => true,
    blockExists: async (b: string) => b === 'canvas' || panes.has(b),
    process: async (b: string) => ({ foreground: panes.has(b) ? fg(b) : null }),
    programStatus: async (b: string) => (panes.has(b) ? [{ state: 'idle', updated_at: '2026-01-01T00:00:00Z', owner: fg(b) }] : []),
    sendSubmit: async () => {},
    listBlocks: async () => [...panes].map(([block_id, label]) => ({ block_id, label })),
    view: async () => ({ windows: [] }),
    newWindow: async (_s: string, o: { layout: LayoutNode }) => {
      const ids: string[] = [];
      const walk = (l: LayoutNode): void => {
        if ('split' in l) return walk(l.split.before), walk(l.split.after);
        ids.push(`blk-${panes.size + 1}`);
        panes.set(ids.at(-1)!, l.block.label as string);
      };
      walk(o.layout);
      return { window_id: 'w1', block_ids: ids };
    },
  } as unknown as RexClient;
}

let seq = 0;
async function run(raw: unknown, input = 'review the parser') {
  const dir = path.join(tmp, `case-${++seq}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const { workflow, agents } = parseWorkflowOrThrow(raw, { forkProviders: ['claude'] });
  const runId = `r-arr-${seq}`;
  await createRun({ repo, runId, workflow, agents, source: null, input, params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const rex = fakeRex();
  const host = RunHost.open(repo, runId, { rex, procs: { snapshot: async () => new Map(), openFiles: async () => [] } });
  const file = (node: string, iter: number, name: string) => path.join(host.paths.iterDir(node, iter), name);
  /** Kick until `node` has a prompt for `iter`, and return it. */
  const promptOf = async (node: string, iter = 1): Promise<string> => {
    for (let i = 0; i < 200; i++) {
      await host.kick();
      if (host.core.node(node).iter === iter && fs.existsSync(file(node, iter, 'prompt.md'))) return fs.readFileSync(file(node, iter, 'prompt.md'), 'utf8');
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no prompt for ${node} ${iter}; holds: ${JSON.stringify([...host.core.state.holds.values()])}`);
  };
  /** Finish an activation the way `rex-wf done` does, with a recognizable handoff. */
  const finish = async (node: string, iter = 1, verdict = 'done'): Promise<void> => {
    await promptOf(node, iter);
    const { ticket, generation } = JSON.parse(fs.readFileSync(file(node, iter, 'input.json'), 'utf8')) as { ticket: string; generation: number };
    fs.writeFileSync(file(node, iter, 'output.md'), `# out\n\n## Handoff\n\n${mark(node, iter)}\n`);
    if (node === 'planner') fs.writeFileSync(file(node, iter, 'brief.md'), 'brief\n');
    fs.writeFileSync(file(node, iter, 'result.json'), JSON.stringify({ ticket, generation, status: 'ok', verdicts: [verdict], data: {}, summary: 's', error: null, session_id: `sess-${node}`, brief_sha: null, output_path: null, artifacts: [], completed_at: '2026-01-01T00:00:00Z' }));
  };
  return { host, rex, promptOf, finish, file };
}

const mark = (node: string, iter = 1) => `HANDOFF-${node}-${iter}`;
const count = (s: string, what: string) => s.split(what).length - 1;
type Raw = Record<string, any>;

/** start → a → b → done, with b's prompt fields under test. */
const chain = (b: Raw): Raw => ({
  version: 1,
  name: 'chain',
  agents: { c: { provider: 'claude' } },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'a', type: 'agent', agent: 'c', workspace: 'scratch', prompt: 'Begin.' },
    { id: 'b', type: 'agent', agent: 'c', workspace: 'scratch', ...b },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'b' }, { from: 'b.done', to: 'done' }],
});

describe('each handoff reaches a prompt once', () => {
  it('stock panel synthesis, even when the input itself contains {{arrivals}}', async () => {
    const r = await run(generateWorkflow('panel', {}), 'explain what {{arrivals}} does');
    // The panelists' templates name no arrivals: the literal text in their input is no reference.
    expect(await r.promptOf('panel_1')).toContain('explain what {{arrivals}} does');
    for (const p of ['panel_1', 'panel_2', 'panel_3']) await r.finish(p);
    const text = await r.promptOf('synthesize');
    for (const p of ['panel_1', 'panel_2', 'panel_3']) {
      expect(count(text, mark(p)), p).toBe(1);
      expect(text).toContain(r.file(p, 1, 'output.md')); // the full-output pointer stays
    }
    expect(text).not.toContain('## Arrivals');
    expect(text).toContain('## Repo map'); // the rest of the pack is untouched
    r.host.dispose();
  });

  it('stock team reviewer', async () => {
    const r = await run(generateWorkflow('team', {}));
    await r.promptOf('planner');
    for (const f of ['coder_1', 'coder_2']) {
      fs.mkdirSync(r.file('planner', 1, 'subtasks'), { recursive: true });
      fs.writeFileSync(r.file('planner', 1, `subtasks/${f}.md`), 'x\n');
    }
    await r.finish('planner');
    await r.finish('coder_1');
    await r.finish('coder_2');
    const text = await r.promptOf('reviewer');
    expect([count(text, mark('coder_1')), count(text, mark('coder_2'))]).toEqual([1, 1]);
    r.host.dispose();
  });

  it('a prompt without {{arrivals}} keeps the automatic item, also when the input contains the literal text', async () => {
    const r = await run(chain({ prompt: 'Topic: {{run.input}}. Continue.' }), 'about {{arrivals}}');
    await r.finish('a');
    const text = await r.promptOf('b');
    expect(text).toContain('## Arrivals');
    expect(count(text, mark('a'))).toBe(1);
    r.host.dispose();
  });

  it('pack: false stays without a pack, and an explicit arrivals pack is not a second copy', async () => {
    for (const [pack, prompt, copies] of [[false, 'Continue.', 0], [false, 'Continue:\n{{ arrivals }}', 1], [['arrivals'], 'Continue:\n{{arrivals}}', 1], [['arrivals'], 'Continue.', 1]] as const) {
      const r = await run(chain({ prompt, pack }));
      await r.finish('a');
      expect(count(await r.promptOf('b'), mark('a')), JSON.stringify([pack, prompt])).toBe(copies);
      r.host.dispose();
    }
  });

  it('warm re-entry follows the re-entry template, not the first prompt', async () => {
    for (const reentry of ['Peer replied:\n{{arrivals}}', 'Peer replied. Go on.']) {
      const wf = generateWorkflow('discuss', { coders: ['claude'] }) as Raw;
      wf.nodes.find((n: Raw) => n.id === 'agent_a').reentry_prompt = reentry;
      const r = await run(wf);
      await r.finish('agent_a', 1, 'reply');
      await r.finish('agent_b', 1, 'reply');
      const text = await r.promptOf('agent_a', 2);
      expect(count(text, mark('agent_b')), reentry).toBe(1);
      expect(text.includes('## Arrivals')).toBe(!reentry.includes('{{arrivals}}'));
      r.host.dispose();
    }
  });
});

describe('discussion termination', () => {
  const discuss = () => loadTemplate('discuss');
  const reply = () => ({ verdicts: ['reply'] });

  it('early agreement converges; an agreeing opener adds no exchange', () => {
    const byPeer = simulate(discuss(), happy({ agent_a: reply, agent_b: (i) => ({ verdicts: [i === 2 ? 'agree' : 'reply'] }) }));
    expect(discussionOf(byPeer.core)).toEqual({ exchanges: 2, total: 2, reason: 'agreed', consensus: 'converged' });
    const byOpener = simulate(discuss(), happy({ agent_a: (i) => ({ verdicts: [i === 2 ? 'agree' : 'reply'] }), agent_b: reply }));
    expect(discussionOf(byOpener.core)).toEqual({ exchanges: 1, total: 1, reason: 'agreed', consensus: 'converged' });
  });

  it('exhaustion is a round limit, never convergence', () => {
    const { core } = simulate(discuss(), happy({ agent_a: reply, agent_b: reply }));
    expect(discussionOf(core)).toEqual({ exchanges: 4, total: 4, reason: 'round limit reached', consensus: 'unresolved' });
  });

  it('another round starts a new count, and its outcome replaces the first one', () => {
    let open: unknown;
    const { core } = simulate(discuss(), happy({
      agent_a: (i, c) => {
        if (i === 5) open = discussionOf(c);
        return reply();
      },
      agent_b: (i) => ({ verdicts: [i === 6 ? 'agree' : 'reply'] }),
      gate: (i) => ({ verdicts: [i === 1 ? 'another_round' : 'approve'] }),
    }));
    expect(open).toEqual({ exchanges: 0, total: 4, reason: null, consensus: null });
    expect(discussionOf(core)).toEqual({ exchanges: 2, total: 6, reason: 'agreed', consensus: 'converged' });
  });

  it('Stop at the gate is reported as stopped; what the agents reached is kept', () => {
    const stop = { gate: () => ({ verdicts: ['stop'] }), agent_a: reply };
    expect(discussionOf(simulate(discuss(), happy({ ...stop, agent_b: reply })).core)).toMatchObject({ reason: 'stopped', consensus: 'unresolved' });
    expect(discussionOf(simulate(discuss(), happy({ ...stop, agent_b: () => ({ verdicts: ['agree'] }) })).core)).toMatchObject({ reason: 'stopped', consensus: 'converged' });
  });

  it('retried and failed activations are not exchanges', () => {
    const { core, emit } = simulate(discuss(), happy({ agent_a: reply, agent_b: (i) => (i === 2 ? 'hang' : { verdicts: ['reply'] }) }));
    expect(discussionOf(core)).toMatchObject({ exchanges: 1, reason: null });
    emit({ t: 'node_reactivate', node: 'agent_b', reason: 'retry' } as never);
    emit(core.activationEvent('agent_b'));
    const n = core.node('agent_b');
    expect(n.iter).toBe(3);
    emit({ t: 'node_completed', node: 'agent_b', iter: 3, generation: n.activeGen!, status: 'ok', verdicts: ['agree'], data: {} });
    expect(discussionOf(core)).toMatchObject({ exchanges: 2, total: 2 });
  });

  it('gate, report and summary say the round limit was reached', async () => {
    const r = await run(generateWorkflow('discuss', { coders: ['claude'] }));
    for (let i = 1; i <= 4; i++) {
      await r.finish('agent_a', i, 'reply');
      await r.finish('agent_b', i, 'reply');
    }
    expect(await r.promptOf('synthesize')).toContain('The discussion has ended: round limit reached (consensus: unresolved; completed exchanges: 4)');
    await r.finish('synthesize');
    for (let i = 0; i < 50 && r.host.core.node('gate').phase !== 'active'; i++) await r.host.kick();
    const line = 'round limit reached; consensus: unresolved; completed exchanges: 4';
    const review = fs.readFileSync(r.file('gate', 1, 'gate.md'), 'utf8');
    expect(review).toContain('\n\nDiscussion: round limit reached\n  consensus: unresolved\n  completed exchanges: 4\n\n');
    const snap = r.host.snapshot();
    expect(snap.nodes.find((n) => n.id === 'gate')!.detail).toBe(`discussion: ${line}`);
    // The card has both, and says it once.
    const card = new DecisionModel(snap, { node_id: 'gate', iter: 1 });
    card.review = review;
    expect(card.summary.slice(0, 3)).toEqual(['Discussion: round limit reached', '  consensus: unresolved', '  completed exchanges: 4']);
    expect(card.summary.join('\n')).not.toMatch(/discussion: |## |output\.md/);
    await r.host.gateDecide('gate', 1, 'approve', null);
    for (let i = 0; i < 50 && !r.host.ended; i++) await r.host.kick();
    const report = fs.readFileSync(r.file('report', 1, 'report.md'), 'utf8');
    expect(report).toContain('- **Ended:** round limit reached\n- **Consensus:** unresolved\n- **Completed exchanges:** 4\n');
    expect(report).not.toMatch(/converged/i);
    expect(fs.readFileSync(r.host.paths.summaryFile, 'utf8')).toContain(`- discussion: ${line}`);
    r.host.dispose();
  });

  it('{{discussion.*}} needs a discussion loop and a known field', () => {
    const codes = (raw: unknown) => validateWorkflow(raw).diagnostics.map((d) => d.code);
    expect(codes(chain({ prompt: '{{discussion.reason}}' }))).toContain('template_discussion');
    const wf = structuredClone(generateWorkflow('discuss', {})) as Raw;
    expect(codes(wf)).not.toContain('template_discussion');
    wf.nodes.find((n: Raw) => n.id === 'report').template = '{{discussion.winner}}';
    expect(codes(wf)).toContain('template_unknown');
  });
});

describe('the graph a canvas gets', () => {
  it('names and orders its lines as the editor does: labels, declared order and outcomes are in the snapshot', async () => {
    const wf = generateWorkflow('discuss', {}) as unknown as RawGraph;
    const from = (port: string) => wf.edges.find((e) => e.from === port)!;
    from('synthesize.done').label = 'ready';
    from('agent_b.reply').label = 'not yet';
    const { host } = await run(wf);
    const live = graphOfRun(host.snapshot());
    expect(live.edges).toEqual(graphOf(wf).edges);
    expect(live.edges.map((e) => e.label)).toEqual(expect.arrayContaining(['ready', 'not yet']));
    expect(live.nodes.filter((n) => n.kind === 'end').map((n) => [n.id, n.outcome])).toEqual([['done', 'completed'], ['aborted', 'stopped']]);
  });

  it('gets REX_WF_REDUCE_MOTION from the daemon, as its pane inherits nothing', async () => {
    const envOf = async (value?: string) => {
      vi.stubEnv('REX_WF_REDUCE_MOTION', value);
      const { host, rex } = await run(chain({ prompt: 'Continue.' }));
      const created = vi.spyOn(rex, 'createSession');
      await host.kick();
      vi.unstubAllEnvs();
      host.dispose();
      return JSON.stringify(created.mock.calls[0]);
    };
    expect(await envOf('1')).toContain('"REX_WF_REDUCE_MOTION":"1"');
    expect(await envOf()).not.toContain('REX_WF_REDUCE_MOTION');
  });
});

describe('what the card of a gate offers to read', () => {
  /** The gated template at its land gate, after its first test failed and a person answered `choice`. */
  async function atLandGate(choice: 'retest' | 'override') {
    const { host, file } = await run(generateWorkflow('gated', {}));
    const respond: Responder = happy({
      test: (i) => ({ verdicts: [i === 1 ? 'fail' : 'ok'] }),
      test_gate: () => ({ verdicts: [choice] }),
      land_gate: () => 'hang',
    });
    for (const ev of simulate(host.core.wf, respond).log.slice(1)) host.core.apply(ev); // the run has its own start
    for (const [node, iter, name] of [['reviewer', 1, 'output.md'], ['test', 1, 'shell.log'], ['test', 2, 'shell.log'], ['test_gate', 1, 'feedback.md'], ['land_gate', 1, 'gate.md']] as const) {
      fs.mkdirSync(path.dirname(file(node, iter, name)), { recursive: true });
      fs.writeFileSync(file(node, iter, name), 'x\n');
    }
    const snap = host.snapshot();
    const read = (s = snap) => {
      const m = new DecisionModel(s, { node_id: 'land_gate', iter: 1 });
      expect(m.phase.kind).toBe('choosing');
      return { files: m.evidence.map((e) => path.relative(path.dirname(path.dirname(path.dirname(file('test', 1, 'x')))), e.file)), summary: m.summary };
    };
    host.dispose();
    return { snap, read };
  }
  const shown = ['land_gate/iter-1/gate.md', 'reviewer/iter-1/output.md']; // the workflow says so

  it('is the test that passed, not the gate that had it run again', async () => {
    const { snap, read } = await atLandGate('retest');
    expect(read().files).toEqual([...shown, 'test/iter-2/shell.log']);
    expect(read().summary).toEqual([expect.stringMatching(/: ok$/)]);
    // An older daemon does not say what led here, so all that could have is offered.
    const older = { ...snap, nodes: snap.nodes.map(({ arrivals: _a, ...n }) => n) };
    expect(read(older).files).toEqual([...shown, 'test/iter-2/shell.log', 'test_gate/iter-1/feedback.md']);
    expect(read(older).summary).toHaveLength(2);
  });

  it('is the gate that overrode the test when that is what led here', async () => {
    const { read } = await atLandGate('override');
    expect(read().files).toEqual([...shown, 'test/iter-1/shell.log', 'test_gate/iter-1/feedback.md']);
    expect(read().summary).toEqual([expect.stringMatching(/: override$/)]);
  });

  it('gets the deliveries of the run with it', async () => {
    const { snap } = await atLandGate('retest');
    expect(snap.nodes.find((n) => n.id === 'test')!.arrivals).toMatchObject([{ edgeId: 'test_gate.retest->test', fromIteration: 1, kind: 'loop' }]);
    expect(snap.nodes.find((n) => n.id === 'land')!.arrivals).toEqual([]);
    expect(snap.transitions!.slice(-3).map((t) => [t.kind, t.edgeId, t.fromIteration])).toEqual([
      ['forward', 'test.fail->test_gate', 1], ['loop', 'test_gate.retest->test', 1], ['forward', 'test.ok->land_gate', 2],
    ]);
  });
});
