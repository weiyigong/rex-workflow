import { describe, expect, it } from 'vitest';
import { deliveryOf, replay, RunCore } from '../src/engine/core.ts';
import { type EdgeTransition, MAX_TRANSITIONS } from '../src/schema/ipc.ts';
import { parseWorkflowOrThrow } from '../src/schema/validate.ts';
import { happy, iterations, loadTemplate, simulate } from './helpers.ts';

describe('RunCore — linear', () => {
  it('runs linear-m1a start → worker → check → report → done', () => {
    const { core, log } = simulate(loadTemplate('linear-m1a'), happy());
    expect(core.state.ended?.outcome).toBe('completed');
    expect(['worker', 'check', 'report'].map((n) => iterations(core, n))).toEqual([1, 1, 1]);
    expect(log.at(-1)).toMatchObject({ t: 'run_ended', outcome: 'completed', end_node: 'done' });
  });

  it('linear-m1b reject path ends stopped', () => {
    const { core } = simulate(loadTemplate('linear-m1b'), happy({ gate: () => ({ verdicts: ['rejected'] }) }));
    expect(core.state.ended).toMatchObject({ outcome: 'stopped', node: 'aborted' });
    expect(iterations(core, 'report')).toBe(0);
  });

  it('replays deterministically to identical state', () => {
    const { core, log } = simulate(loadTemplate('solo'), happy({ test: (i) => ({ verdicts: [i < 3 ? 'fail' : 'ok'] }) }));
    const again = replay(loadTemplate('solo'), log);
    const snap = (c: RunCore) =>
      JSON.stringify({
        gen: c.state.generation,
        nodes: [...c.state.nodes.values()].map((n) => [n.id, n.iter, n.phase, n.history.map((h) => h.status)]),
        trav: [...c.state.traversals],
        ended: c.state.ended,
      });
    expect(snap(again)).toBe(snap(core));
  });
});

describe('RunCore — loops', () => {
  it('solo: test fails twice, worker re-enters, then lands', () => {
    const { core } = simulate(loadTemplate('solo'), happy({ test: (i) => ({ verdicts: [i <= 2 ? 'fail' : 'ok'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'worker')).toBe(3);
    expect(core.state.traversals.get('test.fail->worker')).toBe(2);
  });

  it('solo: loop exhaustion with on_exhausted=blocked creates a hold and pauses', () => {
    const { core } = simulate(loadTemplate('solo'), happy({ test: () => ({ verdicts: ['fail'] }) }));
    expect(core.state.ended).toBeNull();
    expect(iterations(core, 'worker')).toBe(4); // first + 3 traversals
    const holds = [...core.state.holds.values()];
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ node: 'test', reason: 'loop_exhausted', edge: 'test.fail->worker' });
    expect(core.derived()).toEqual({ state: 'paused', reason: 'needs you' });
  });

  it('discuss: reply loop exhausts into synthesize via on_exhausted route', () => {
    const { core } = simulate(loadTemplate('discuss'), happy({ agent_a: () => ({ verdicts: ['reply'] }), agent_b: () => ({ verdicts: ['reply'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'agent_a')).toBe(4);
    expect(iterations(core, 'agent_b')).toBe(4);
    expect(iterations(core, 'synthesize')).toBe(1);
    const synth = core.node('synthesize').history[0]!;
    expect(synth.arrivals[0]).toMatchObject({ from: 'agent_b', exhausted: true });
  });

  it('team: revise_1 alone re-runs coder_1 only; join fires with only the fresh arrival', () => {
    const { core } = simulate(loadTemplate('team'), happy({ reviewer: (i) => ({ verdicts: [i === 1 ? 'revise_1' : 'pass'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'coder_1')).toBe(2);
    expect(iterations(core, 'coder_2')).toBe(1);
    const rev2 = core.node('reviewer').history[1]!;
    expect(rev2.arrivals).toHaveLength(1);
    expect(rev2.arrivals[0]!.via!.map((a) => a.from)).toEqual(['coder_1']);
  });

  it('team: revise_1 + revise_2 together re-run both coders under one completion', () => {
    const { core } = simulate(loadTemplate('team'), happy({ reviewer: (i) => ({ verdicts: i === 1 ? ['revise_1', 'revise_2'] : ['pass'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'coder_1')).toBe(2);
    expect(iterations(core, 'coder_2')).toBe(2);
    expect(core.node('reviewer').history[1]!.arrivals[0]!.via!.map((a) => a.from).sort()).toEqual(['coder_1', 'coder_2']);
  });

  it('team: integrate.fail routes to resolve_conflicts then test', () => {
    const { core } = simulate(loadTemplate('team'), happy({ integrate: () => ({ verdicts: ['fail'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'resolve_conflicts')).toBe(1);
  });
});

describe('RunCore — dispatched join (lead)', () => {
  it('dispatches a subset, waits only for it, and loops rounds', () => {
    const { core } = simulate(
      loadTemplate('lead'),
      happy({ lead: (i) => ({ verdicts: i === 1 ? ['to_helper_1', 'to_research'] : i === 2 ? ['to_helper_2'] : ['finish'] }) }),
    );
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'helper_1')).toBe(1);
    expect(iterations(core, 'researcher')).toBe(1);
    expect(iterations(core, 'helper_2')).toBe(1);
    expect(iterations(core, 'round_integrate')).toBe(2);
    const join = core.node('join_round').history;
    expect(join[0]!.arrivals.map((a) => a.from).sort()).toEqual(['helper_1', 'researcher']);
    expect(join[1]!.arrivals.map((a) => a.from)).toEqual(['helper_2']);
  });

  it('8-round cap routes to round_gate; continue resets the inner loop counter', () => {
    let gateSeen = 0;
    const { core } = simulate(
      loadTemplate('lead'),
      happy({
        lead: (i) => ({ verdicts: i <= 12 ? ['to_helper_1'] : ['finish'] }),
        round_gate: () => {
          gateSeen++;
          return { verdicts: ['continue'] };
        },
      }),
    );
    expect(gateSeen).toBe(1);
    expect(core.state.ended?.outcome).toBe('completed');
    // 9 round_integrate completions before the gate (8 traversals + the exhausted one), then 4 more rounds.
    expect(iterations(core, 'round_integrate')).toBe(12);
    expect(core.state.traversals.get('round_integrate.ok->lead')).toBe(3);
  });

  it('finish only: dispatched join is not armed', () => {
    const { core } = simulate(loadTemplate('lead'), happy({ lead: () => ({ verdicts: ['finish'] }) }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'join_round')).toBe(0);
  });
});

describe('RunCore — deliveries', () => {
  const said = (d: { kind: string; edgeId: string; fromIteration: number }) => `${d.kind} ${d.edgeId} #${d.fromIteration}`;
  const once = (first: string[], then: string[]) => (i: number) => ({ verdicts: i === 1 ? first : then });
  /** What activated each iteration of a node; a join's token with what made it fire. */
  const activatedBy = (core: RunCore, id: string) =>
    core.node(id).history.map((h) => h.arrivals.map(deliveryOf).map((d) => [said(d), ...(d.via ?? []).map((v) => `  ${said(v)}`)]).flat());

  it.each([
    ['linear-m1a', happy(), ['forward start.out->worker #1', 'forward worker.done->check #1', 'forward check.ok->report #1', 'forward report.out->done #1']],
    // The revision comes back through the join without the coder who had nothing to revise.
    ['team', happy({ reviewer: once(['revise_1'], ['pass']), integrate: () => 'hang' }), [
      'forward start.out->planner #1', 'forward planner.done->coder_1 #1', 'forward planner.done->coder_2 #1',
      'forward coder_1.done->join_coders #1', 'forward coder_2.done->join_coders #1', 'forward join_coders.out->reviewer #1',
      'loop reviewer.revise_1->coder_1 #1', 'forward coder_1.done->join_coders #2', 'forward join_coders.out->reviewer #2', 'forward reviewer.pass->integrate #2',
    ]],
    // Three loops, then a stop: the used-up loop delivers nothing when nobody takes its token.
    ['solo', happy({ test: () => ({ verdicts: ['fail'] }) }), [
      'forward start.out->worker #1',
      ...[1, 2, 3].flatMap((i) => [`forward worker.done->integrate #${i}`, `forward integrate.ok->test #${i}`, `loop test.fail->worker #${i}`]),
      'forward worker.done->integrate #4', 'forward integrate.ok->test #4',
    ]],
  ])('%s: lists each one once, in order, numbered from 1', (name, respond, expected) => {
    const { transitions } = simulate(loadTemplate(name), respond).core.state;
    expect(transitions.map(said)).toEqual(expected);
    expect(transitions.map((t) => t.sequence)).toEqual(expected.map((_, i) => i + 1));
    expect(transitions.some((t) => 'via' in t)).toBe(false);
  });

  it('a join passes on only what is new since it last fired', () => {
    const { core } = simulate(loadTemplate('team'), happy({ reviewer: once(['revise_1'], ['pass']) }));
    expect(activatedBy(core, 'join_coders')).toEqual([['forward coder_1.done->join_coders #1', 'forward coder_2.done->join_coders #1'], ['forward coder_1.done->join_coders #2']]);
    expect(activatedBy(core, 'reviewer')).toEqual([
      ['forward join_coders.out->reviewer #1', '  forward coder_1.done->join_coders #1', '  forward coder_2.done->join_coders #1'],
      ['forward join_coders.out->reviewer #2', '  forward coder_1.done->join_coders #2'],
    ]);
    expect(activatedBy(core, 'coder_1')).toEqual([['forward planner.done->coder_1 #1'], ['loop reviewer.revise_1->coder_1 #1']]);
  });

  it('a dispatched join passes on the branches of its round, also one that has run before', () => {
    const rounds = [['to_helper_1', 'to_research'], ['to_helper_2'], ['to_helper_1'], ['finish']];
    const { core } = simulate(loadTemplate('lead'), happy({ lead: (i) => ({ verdicts: rounds[i - 1]! }) }));
    expect(activatedBy(core, 'join_round').map((r) => r.sort())).toEqual([
      ['forward helper_1.done->join_round #1', 'forward researcher.done->join_round #1'],
      ['forward helper_2.done->join_round #1'],
      ['forward helper_1.done->join_round #2'],
    ]);
  });

  it('a used-up loop names itself on the way to its other target, and the loops not taken with it deliver nothing', () => {
    const { core } = simulate(loadTemplate('gated'), happy({ reviewer: (i) => ({ verdicts: i <= 3 ? ['revise_1'] : ['revise_1', 'revise_2'] }), review_gate: () => 'hang' }));
    expect(activatedBy(core, 'review_gate')).toEqual([['exhausted reviewer.revise_1->coder_1 #4']]);
    expect(core.state.transitions.filter((t) => t.kind !== 'forward').map(said)).toEqual([
      ...[1, 2, 3].map((i) => `loop reviewer.revise_1->coder_1 #${i}`), 'exhausted reviewer.revise_1->coder_1 #4',
    ]);
  });

  it('a retry delivers nothing, and runs on what activated the node before', () => {
    const { core, emit } = simulate(loadTemplate('linear-m1a'), happy({ worker: () => 'hang' }));
    emit({ t: 'node_reactivate', node: 'worker', reason: 'retry' });
    emit(core.activationEvent('worker'));
    expect(core.node('worker').iter).toBe(2);
    expect(activatedBy(core, 'worker')).toEqual([['forward start.out->worker #1'], ['forward start.out->worker #1']]);
    expect(core.state.transitions.map(said)).toEqual(['forward start.out->worker #1']);
    emit({ t: 'node_completed', node: 'worker', iter: 2, generation: core.node('worker').activeGen!, status: 'ok', verdicts: ['done'], data: {} });
    expect(core.state.transitions.map(said)).toEqual(['forward start.out->worker #1', 'forward worker.done->check #2']);
  });

  it('a long run keeps the latest ones, and a replay numbers them the same', () => {
    const wf = loadTemplate('lead');
    const { log } = simulate(wf, happy({ lead: (i) => ({ verdicts: [i <= 20 ? 'to_helper_1' : 'finish'] }), round_gate: () => ({ verdicts: ['continue'] }) }));
    const core = new RunCore(wf);
    const all: EdgeTransition[] = [];
    for (const ev of log) {
      core.apply(ev);
      all.push(...core.state.transitions.filter((t) => t.sequence > (all.at(-1)?.sequence ?? 0)));
    }
    expect(all.length).toBeGreaterThan(MAX_TRANSITIONS);
    expect(all.map((t) => t.sequence)).toEqual(all.map((_, i) => i + 1));
    expect(core.state.transitions).toEqual(all.slice(-MAX_TRANSITIONS));
    expect(replay(wf, log).state.transitions).toEqual(core.state.transitions);
  });
});

describe('RunCore — scheduling', () => {
  it('max_parallel queues extra agents', () => {
    const wf = { ...loadTemplate('panel'), max_parallel: 2 };
    const core = new RunCore(wf);
    core.apply({ t: 'run_started', at: 't0', run_id: 'r-x-1', workflow_name: 'panel', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/w', workflow_sha256: '', bin: '' });
    const s = core.schedule();
    expect(s.activate).toEqual(['panel_1', 'panel_2']);
    expect(s.queued).toEqual(['panel_3']);
  });

  it('pause blocks activation; derived state reports you paused', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    core.apply({ t: 'run_started', at: 't0', run_id: 'r-x-1', workflow_name: 'l', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/w', workflow_sha256: '', bin: '' });
    core.apply({ t: 'run_paused', at: 't1' });
    expect(core.schedule().activate).toEqual([]);
    expect(core.derived()).toEqual({ state: 'paused', reason: 'you paused' });
    core.apply({ t: 'run_resumed', at: 't2' });
    expect(core.schedule().activate).toEqual(['worker']);
  });

  it('unconnected error port creates a hold', () => {
    const { core } = simulate(loadTemplate('linear-m1a'), happy({ worker: () => ({ verdicts: [], status: 'error' }) }));
    expect([...core.state.holds.values()][0]).toMatchObject({ node: 'worker', reason: 'unconnected_port' });
    expect(core.state.ended).toBeNull();
  });

  it('reaching end with a pending gate cancels it and ends when idle', () => {
    const wf = parseWorkflowOrThrow({
      version: 1,
      name: 'race-end',
      agents: { a: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'quick', type: 'shell', cmd: 'true' },
        { id: 'g', type: 'gate' },
        { id: 'done', type: 'end' },
        { id: 'stopped', type: 'end', outcome: 'stopped' },
      ],
      edges: [
        { from: 'start.out', to: 'quick' },
        { from: 'start.out', to: 'g' },
        { from: 'quick.ok', to: 'done' },
        { from: 'g.approved', to: 'done' },
        { from: 'g.rejected', to: 'stopped' },
      ],
    }).workflow;
    const { core } = simulate(wf, happy({ g: () => 'hang' }));
    expect(core.state.ended?.outcome).toBe('completed');
    expect(core.node('g').phase).toBe('cancelled');
  });

  it('supersedes in-flight nodes in R(v) when a back-edge fires', () => {
    const wf = parseWorkflowOrThrow({
      version: 1,
      name: 'super',
      agents: { a: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'x', type: 'agent', agent: 'a', prompt: 'x' },
        { id: 'y', type: 'agent', agent: 'a', prompt: 'y' },
        { id: 'judge', type: 'agent', agent: 'a', prompt: 'j', verdicts: { again: { exclusive: true }, ok: { exclusive: true } } },
        { id: 'j', type: 'join' },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'x' },
        { from: 'x.done', to: 'y' },
        { from: 'x.done', to: 'judge' },
        { from: 'y.done', to: 'j' },
        { from: 'judge.ok', to: 'j' },
        { from: 'judge.again', to: 'x', loop: true, max_traversals: 1 },
        { from: 'j.out', to: 'done' },
      ],
    }).workflow;
    const { core } = simulate(
      wf,
      happy({ y: (i) => (i === 1 ? 'hang' : { verdicts: ['done'] }), judge: (i) => ({ verdicts: [i === 1 ? 'again' : 'ok'] }) }),
    );
    expect(core.node('y').history[0]!.status).toBe('superseded');
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'x')).toBe(2);
  });

  it('a late completion for a superseded iteration is ignored', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    core.apply({ t: 'run_started', at: 't0', run_id: 'r-x-1', workflow_name: 'l', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/w', workflow_sha256: '', bin: '' });
    core.apply({ ...core.activationEvent('worker'), at: 't1' });
    const gen = core.node('worker').activeGen!;
    core.apply({ t: 'node_completed', at: 't2', node: 'worker', iter: 1, generation: gen + 99, status: 'ok', verdicts: ['done'], data: {} });
    expect(core.node('worker').phase).toBe('active');
  });
});

describe('RunCore — gated template', () => {
  it('test failure → test_gate override → land_gate land', () => {
    const { core } = simulate(
      loadTemplate('gated'),
      happy({
        test: () => ({ verdicts: ['fail'] }),
        test_gate: () => ({ verdicts: ['override'] }),
      }),
    );
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'land')).toBe(1);
  });

  it('review exhaustion routes to review_gate; accept integrates', () => {
    const { core } = simulate(
      loadTemplate('gated'),
      happy({
        reviewer: () => ({ verdicts: ['revise_1'] }),
        review_gate: () => ({ verdicts: ['accept'] }),
      }),
    );
    expect(core.state.ended?.outcome).toBe('completed');
    expect(iterations(core, 'coder_1')).toBe(4);
    expect(iterations(core, 'coder_2')).toBe(1);
    expect(iterations(core, 'review_gate')).toBe(1);
  });

  it('landing choices are computed per gate', () => {
    const core = new RunCore(loadTemplate('gated'));
    const g = (id: string) => core.def(id) as Parameters<typeof core.graph.landingChoices>[0];
    expect(core.graph.landingChoices(g('land_gate'))).toEqual(['land']);
    expect(core.graph.landingChoices(g('test_gate'))).toEqual([]);
    expect(core.graph.landingChoices(g('review_gate'))).toEqual([]);
  });
});

describe('RunCore — review fixes (holds, sessions, reactivation)', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const start = (core: RunCore) =>
    core.apply({ t: 'run_started', run_id: 'r1', workflow_name: 'x', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/wt', workflow_sha256: 'x', bin: '/b', at } as never);
  const ev = (e: object) => ({ ...e, at }) as never;

  it('a hold is dropped when its node completes (resolved in the pane) and on re-activation', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'hold', id: 'worker:1:no_done_after_nudge', node: 'worker', iter: 1, reason: 'no_done_after_nudge', detail: '' }));
    expect(core.isHeld('worker')).toBe(true);
    core.apply(ev({ t: 'node_completed', node: 'worker', iter: 1, generation: core.node('worker').activeGen, status: 'ok', verdicts: ['done'], data: {} }));
    expect(core.node('worker').completed).not.toBeNull();
    expect(core.isHeld('worker')).toBe(false);
    expect(core.state.holds.size).toBe(0);
  });

  it('a pre-assigned session id is not confirmed until the pane starts or the agent reports it', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'spawn_intent', node: 'worker', iter: 1, key: 'k', session_id: 'U' }));
    expect(core.node('worker')).toMatchObject({ sessionId: 'U', sessionIter: null });
    core.apply(ev({ t: 'spawn_done', node: 'worker', iter: 1, block_id: 'b1', session_id: 'U', argv: [] }));
    expect(core.node('worker')).toMatchObject({ sessionId: 'U', sessionIter: 1 });
  });

  it('node_reactivate keeps tokens that queued while the node was active', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    const n = core.node('worker');
    const queued = { edge: 'x', from: 'other', port: 'out', iter: 1, generation: 0, verdicts: [], loop: false };
    n.pending.push(queued as never);
    core.apply(ev({ t: 'node_reactivate', node: 'worker', reason: 'restart' }));
    expect(core.node('worker').pending.map((p) => p.from)).toContain('other');
    expect(core.node('worker').pending.length).toBeGreaterThanOrEqual(2);
  });

  it('a cancelled iteration is reported for a SUPERSEDED sentinel', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'node_cancelled', node: 'worker', iter: 1, reason: 'reintegrate' }));
    expect(core.state.lastSuperseded).toEqual([{ node: 'worker', iter: 1 }]);
  });

  it('routing holds (exhausted loop, unconnected port) survive the node finishing or re-activating', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'hold', id: 'worker:1:exhausted', node: 'worker', iter: 1, reason: 'loop_exhausted', detail: '' }));
    core.apply(ev({ t: 'hold', id: 'worker:1:dead', node: 'worker', iter: 1, reason: 'dead_agent', detail: '' }));
    core.apply(ev({ t: 'node_completed', node: 'worker', iter: 1, generation: core.node('worker').activeGen, status: 'ok', verdicts: ['done'], data: {} }));
    expect([...core.state.holds.keys()]).toEqual(['worker:1:exhausted']);
  });

  it('an id-less fresh launch does not confirm the previous session for the new iteration', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'spawn_intent', node: 'worker', iter: 1, key: 'k1', session_id: null }));
    core.apply(ev({ t: 'spawn_done', node: 'worker', iter: 1, block_id: 'b1', session_id: null, argv: [] }));
    core.apply(ev({ t: 'node_completed', node: 'worker', iter: 1, generation: core.node('worker').activeGen, status: 'ok', verdicts: ['done'], data: {}, session_id: 'S1' }));
    expect(core.node('worker')).toMatchObject({ sessionId: 'S1', sessionIter: 1 });
    core.apply(ev({ t: 'node_reactivate', node: 'worker', reason: 'retry' }));
    core.apply(ev(core.activationEvent('worker')));
    const iter = core.node('worker').iter;
    core.apply(ev({ t: 'spawn_intent', node: 'worker', iter, key: 'k2', session_id: null }));
    core.apply(ev({ t: 'spawn_done', node: 'worker', iter, block_id: 'b2', session_id: null, argv: [] }));
    expect(core.node('worker').sessionIter).toBeNull();
    expect(core.node('worker').sessionId).toBeNull();
  });

  it('a resumed launch confirms its session for the current iteration on spawn_done', () => {
    const core = new RunCore(loadTemplate('linear-m1a'));
    start(core);
    core.apply(ev(core.activationEvent('worker')));
    core.apply(ev({ t: 'spawn_intent', node: 'worker', iter: 1, key: 'k1', session_id: 'S' }));
    core.apply(ev({ t: 'spawn_done', node: 'worker', iter: 1, block_id: 'b1', session_id: null, argv: [] }));
    expect(core.node('worker')).toMatchObject({ sessionId: 'S', sessionIter: 1, intentSessionId: 'S' });
  });
});

describe('RunCore — what a run says between its steps', () => {
  /** What the run says after each event of the log, and whether something could start by itself then. */
  const told = (name: string, respond: Parameters<typeof simulate>[1]) => {
    const wf = loadTemplate(name);
    const { log } = simulate(wf, respond);
    const core = new RunCore(wf);
    return log.map((e) => {
      core.apply(e);
      const d = core.derived();
      const quiet = !core.activeNodes().length;
      return { t: e.t, node: (e as { node?: string }).node, iter: (e as { iter?: number }).iter, quiet, next: core.state.ended || core.state.endReached ? [] : core.schedule().activate, says: d.state === 'paused' ? `paused (${d.reason})` : d.state };
    });
  };

  it('is running from its start to its gate, also where one step has ended and the next has not begun', () => {
    const all = told('discuss', happy({ agent_a: () => ({ verdicts: ['reply'] }), agent_b: (i) => ({ verdicts: [i < 2 ? 'reply' : 'agree'] }), gate: () => 'hang' }));
    const upTo = all.findIndex((x) => x.t === 'node_activated' && x.node === 'gate');
    expect(all.slice(0, upTo).map((x) => x.says)).toEqual(Array(upTo).fill('running'));
    // At its start, and from A to B and back to A for the second round: nothing is at work there, and the next step is ready.
    const between = all.slice(0, upTo).filter((x) => x.quiet).map((x) => [x.t, x.node, x.next]);
    expect(between).toEqual(expect.arrayContaining([
      ['node_completed', 'agent_a', ['agent_b']], ['node_completed', 'agent_b', ['agent_a']], ['node_completed', 'agent_b', ['synthesize']], ['node_completed', 'synthesize', ['gate']],
    ]));
    expect(between[0]![0]).toBe('run_started');
    expect(all.at(-1)!.says).toBe('paused (gate)');
  });

  it('is running again from the decision to the last step', () => {
    const all = told('discuss', happy({ agent_a: () => ({ verdicts: ['agree'] }) }));
    const from = all.findIndex((x) => x.t === 'node_completed' && x.node === 'gate');
    expect(from).toBeGreaterThan(0);
    const last = all.findIndex((x) => x.t === 'node_completed' && x.node === 'report');
    expect(last).toBeGreaterThan(from);
    // Nothing is at work once the report is done, but it is no stall: what is left is to write down the end.
    expect(all[last]).toMatchObject({ quiet: true, next: [] });
    expect(all.slice(last + 1).map((x) => x.t)).toEqual(['run_ended']);
    expect(all.slice(from).map((x) => x.says)).toEqual([...Array(last + 1 - from).fill('running'), 'ended']);
  });

  const at = '2026-01-01T00:00:00.000Z';
  const apply = (core: RunCore, e: object) => core.apply({ ...e, at } as never);
  const begun = (over: object = {}) => {
    const core = new RunCore({ ...loadTemplate('discuss'), ...over });
    apply(core, { t: 'run_started', run_id: 'r1', workflow_name: 'x', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/wt', workflow_sha256: 'x', bin: '/b' });
    return core;
  };
  const end = (core: RunCore, node: string, verdict: string) => {
    apply(core, core.activationEvent(node));
    apply(core, { t: 'node_completed', node, iter: core.node(node).iter, generation: core.node(node).activeGen, status: 'ok', verdicts: [verdict], data: {} });
  };

  it('that the user paused says so, whatever is ready', () => {
    const core = begun();
    end(core, 'agent_a', 'reply');
    expect(core.derived()).toEqual({ state: 'running', waitingOnYou: 0 });
    apply(core, { t: 'run_paused' });
    expect(core.derived()).toEqual({ state: 'paused', reason: 'you paused' });
    apply(core, { t: 'run_resumed' });
    expect(core.derived()).toEqual({ state: 'running', waitingOnYou: 0 });
  });

  it('at its end is running until that is written down, unless something needs the user', () => {
    const core = begun();
    end(core, 'agent_a', 'agree');
    end(core, 'synthesize', 'done');
    apply(core, core.activationEvent('gate'));
    apply(core, { t: 'gate_decided', node: 'gate', iter: 1, choice: 'approve', note: null, approved_sha: null, confirmed: false });
    apply(core, { t: 'node_completed', node: 'gate', iter: 1, generation: core.node('gate').activeGen, status: 'ok', verdicts: ['approve'], data: {} });
    end(core, 'report', 'out');
    expect([core.readyToEnd(), core.derived()]).toEqual([true, { state: 'running', waitingOnYou: 0 }]);
    const hold = { id: 'report:1:error', node: 'report', iter: 1, reason: 'error', detail: '' };
    apply(core, { t: 'hold', ...hold });
    expect(core.derived()).toEqual({ state: 'paused', reason: 'needs you' });
    apply(core, { t: 'hold_cleared', id: hold.id, action: 'clear' });
    apply(core, { t: 'run_paused' });
    expect(core.derived()).toEqual({ state: 'paused', reason: 'you paused' });
    apply(core, { t: 'run_resumed' });
    apply(core, { t: 'run_ended', outcome: 'completed', end_node: 'done' });
    expect(core.derived()).toEqual({ state: 'ended', outcome: 'completed' });
  });

  it('that has not reached its end, and has nothing left to start, is stalled', () => {
    const core = new RunCore(parseWorkflowOrThrow({
      version: 1, name: 'open', nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'shell', cmd: 'x' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'done' }],
    }).workflow);
    apply(core, { t: 'run_started', run_id: 'r1', workflow_name: 'x', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/wt', workflow_sha256: 'x', bin: '/b' });
    end(core, 'a', 'fail');
    apply(core, { t: 'hold_cleared', id: 'a:1:unconnected:fail', action: 'clear' });
    expect([core.readyToEnd(), core.derived()]).toEqual([false, { state: 'paused', reason: 'stalled' }]);
  });

  it('with a hold needs the user, whatever is ready', () => {
    const core = begun();
    end(core, 'agent_a', 'reply');
    apply(core, { t: 'hold', id: 'agent_b:1:base_moved', node: 'agent_b', iter: 1, reason: 'base_moved', detail: '' });
    expect(core.readyNodes()).toEqual(['agent_b']);
    expect(core.schedule().activate).toEqual([]);
    expect(core.derived()).toEqual({ state: 'paused', reason: 'needs you' });
  });

  it('whose only place is taken by an agent that waits for the user needs them, while others queue', () => {
    const wf = parseWorkflowOrThrow({ ...JSON.parse(JSON.stringify(loadTemplate('panel'))), max_parallel: 1 }, { forkProviders: ['claude'] }).workflow;
    const core = new RunCore(wf);
    apply(core, { t: 'run_started', run_id: 'r1', workflow_name: 'x', repo: '/r', base_branch: 'main', base_sha: 'b', input: '', params: {}, bindings: {}, rex_session: null, worktrees_root: '/wt', workflow_sha256: 'x', bin: '/b' });
    const [first] = core.schedule().activate;
    apply(core, core.activationEvent(first!));
    expect(core.schedule()).toMatchObject({ activate: [], queued: [expect.any(String), expect.any(String)] });
    expect(core.derived()).toEqual({ state: 'running', waitingOnYou: 0 });
    expect(core.derived(new Set([first!]))).toEqual({ state: 'paused', reason: 'needs you' });
  });
});
