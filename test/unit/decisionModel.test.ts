/** UX.3a: what a person decides at a gate, and what is sent for it, without a terminal. */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DecisionCard } from '../../src/canvas/decisionCard.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { landingText } from '../../src/engine/render.ts';
import { cardDecider } from '../../src/plugin/decider.ts';
import type { ConfirmInfo, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { AUDIT, BASE, GATE, RUN, SHA, decision, delivery, edge, needs, node } from './helpers/decision.ts';

const at = (iter = 1) => ({ node_id: 'land_gate', iter });
const open = (snap = decision(), draft?: string) => new DecisionModel(snap, at(), draft);
const params = (over: object) => ({ run_id: 'r1', node: 'land_gate', iter: 1, choice: 'approved', note: null, confirm_sha: null, expected_repo: '/repo', expected_started_at: '', ...over });

describe('the choices of a gate', () => {
  it('name a key only where it picks that choice, for the first nine by place', () => {
    const c = (id: string, key?: string) => ({ id, label: id, note: 'none', landing: false, ...(key ? { key } : {}) });
    const of = (...choices: NonNullable<NodeView['choices']>) => open(decision({ gate: { choices } }));
    const m = of(c('one', '2'), c('two', '2'), c('later', 'l'), c('last', 'l'));
    expect(m.choices.map((x) => x.keys)).toEqual([['1'], ['2'], ['3', 'l'], ['4']]);
    const many = of(...'abcdefghij'.split('').map((id) => c(id)));
    expect(many.choices.at(-1)!.keys).toEqual([]);
    for (const model of [m, many]) for (const row of model.choices) for (const key of row.keys) expect(model.choiceFor(key)!.id).toBe(row.id);
    expect(m.choiceFor('9')).toBeUndefined();
    // Space uses the button in use.
    const space = of(c('blank', ' '));
    expect([space.choices[0]!.keys, space.choiceFor(' ')]).toEqual([['1'], undefined]);
  });

  it('say where each one leads, and what is left of a loop', () => {
    const leads = (over: Partial<RunSnapshot['edges'][number]>) =>
      open(decision({ edges: [edge('land_gate', 'approved', 'land'), edge('land_gate', 'rejected', 'coder', { loop: true, max: 3, ...over })] })).choices.map((c) => c.leads);
    expect(leads({ traversals: 1 })).toEqual(['→ Land on main', '↺ Coder · 1/3 used', null]);
    expect(leads({ traversals: 3, on_exhausted: 'end' })[1]).toBe('→ End (↺ Coder · 3/3 used)');
    expect(leads({ traversals: 3, on_exhausted: 'blocked' })[1]).toBe('↺ Coder · 3/3 used: the run stops here');
    // One loop of a choice that is used up takes the others with it.
    const both = [edge('land_gate', 'rejected', 'coder', { loop: true, max: 1, traversals: 1, on_exhausted: 'end' }), edge('land_gate', 'rejected', 'test', { loop: true, max: 2 })];
    expect(open(decision({ edges: both })).choices[1]!.leads).toBe('→ End (↺ Coder · 1/1 used)');
  });
});

describe('what there is to read', () => {
  it('is the review file, its files, and the steps right before the gate, each once', () => {
    const labels = (snap: RunSnapshot) => open(snap).evidence.map((e) => e.label);
    expect(labels(decision())).toEqual(['Review file', 'Integration diff', 'Coder output · iter 2', 'Test log']);
    // Through a join, never the gate itself.
    const joined = decision({
      nodes: [node('a', { artifact: `${RUN}/nodes/a/iter-1/output.md` }), node('b', { finished_at: null, artifact: '/x' }), node('j', { type: 'join' })],
      gate: { artifact: null, artifacts: [`${RUN}/nodes/land_gate/iter-1/prompt.md`] },
      edges: [edge('a', 'done', 'j'), edge('b', 'done', 'j'), edge('j', 'out', 'land_gate'), edge('land_gate', 'rejected', 'land_gate', { loop: true })],
    });
    expect(labels(joined)).toEqual(['a output']);
  });

  it('has the diff of an agent before a gate that shows nothing of its own', () => {
    const dir = `${RUN}/nodes/coder/iter-2`;
    const coder = node('coder', { label: 'Coder', iter: 2, artifact: `${dir}/output.md`, artifacts: [`${dir}/diff.patch`, `${dir}/prompt.md`] });
    const labels = (artifacts: string[]) => open(decision({ nodes: [coder], gate: { artifacts }, edges: [edge('coder', 'done', 'land_gate')] })).evidence.map((e) => e.label);
    expect(labels([GATE.artifact!])).toEqual(['Review file', 'Coder output · iter 2', 'Coder diff · iter 2']);
    expect(labels(GATE.artifacts!)).toEqual(['Review file', 'Integration diff', 'Coder output · iter 2']);
  });

  it('counts the step of a used-up loop that ends at the gate', () => {
    const loop = (traversals: number) => open(decision({ gate: { artifact: null, artifacts: [] }, edges: [edge('test', 'fail', 'coder', { loop: true, max: 2, traversals, on_exhausted: 'land_gate' })] })).evidence;
    expect(loop(1)).toEqual([]);
    expect(loop(2)).toHaveLength(1);
  });

  it('is of the steps that activated the gate, where the daemon says which', () => {
    const step = (id: string, iter = 1) => node(id, { iter, artifact: `${RUN}/nodes/${id}/iter-${iter}/output.md` });
    const read = (arrivals: NodeView['arrivals']) => {
      const m = open(decision({
        nodes: [node('start', { type: 'start' }), step('a', 2), step('b'), step('c'), node('j', { type: 'join' })],
        gate: { artifact: null, artifacts: [], arrivals },
        edges: [edge('start', 'out', 'land_gate'), edge('a', 'done', 'j'), edge('b', 'done', 'j'), edge('j', 'out', 'land_gate'), edge('c', 'done', 'land_gate'), edge('c', 'fail', 'a', { loop: true, on_exhausted: 'land_gate' })],
      }));
      expect(m.summary).toEqual(m.evidence.map((e) => `${e.label[0]}: done`));
      return m.evidence.map((e) => e.label);
    };
    const joined = (...via: ReturnType<typeof delivery>[]) => delivery('j.out->land_gate', 1, { via });
    expect(read(undefined)).toEqual(['a output · iter 2', 'b output', 'c output']);
    expect(read([joined(delivery('a.done->j', 2))])).toEqual(['a output · iter 2']);
    expect(read([joined(delivery('a.done->j', 2), delivery('b.done->j'))])).toEqual(['a output · iter 2', 'b output']);
    expect(read([joined(delivery('a.done->j', 1), delivery('b.done->j'))])).toEqual(['b output']); // a has run again since
    expect(read([delivery('c.done->land_gate'), delivery('c.fail->a', 1, { kind: 'exhausted' })])).toEqual(['c output']);
    expect(read([delivery('start.out->land_gate')])).toEqual([]);
  });

  it('sums up the review file without its lists of files, or the steps before it when there is none', () => {
    const m = open(decision({ gate: { detail: 'discussion: agreed; consensus: yes; completed exchanges: 2' } }));
    expect(m.summary).toEqual(['discussion: agreed; consensus: yes; completed exchanges: 2', 'Test: ok · passed on retry']);
    m.review = [
      '# Gate Land gate (iter 1)', '', `Integration: \`${SHA}\` (3 commits over main)`, 'Tests at this SHA: passed', '', 'Discussion: agreed; consensus: yes; completed exchanges: 2', '',
      '## Review', '', '- integration diff: /x/integration.diff', '', '## Arrivals', '', '- **coder** (iter 2) → done', '  - output: /x/output.md', '  - diff: /x/diff.patch',
      '    handoff:', '    Renamed the inbox.', '    ## Choices', '- **test** (iter 1) → ok', '  - log: /x/shell.log', '', '## Choices', '', '1. Approve (`approved`)', '',
    ].join('\n');
    expect(m.summary).toEqual([
      'Integration: 1a2b3c4d5e (3 commits over main)', 'Tests at this SHA: passed', 'Discussion: agreed; consensus: yes; completed exchanges: 2',
      '- coder (iter 2) → done', '  Renamed the inbox.', '  ## Choices', '- test (iter 1) → ok',
    ]);
    // As it is written now; the one above is of an older engine.
    m.review = [
      '# Gate Land gate (iter 2)', '', `Integration: ${SHA}`, '  3 commits over main', 'Tests at this SHA: passed', '', 'Discussion: agreed', '  consensus: yes', '  completed exchanges: 2', '',
      '## Arrivals', '- coder (iter 2) -> done', '  Renamed the inbox.', '  ## Choices', '', '## Previous decision at this gate', '- iter 1 · Reject (2026-12-31 01:42 UTC)', '  > Rename it', '',
      '## Choices', '1. Approve (`approved`)', '', '## Files', '- coder (iter 2) output:', '  /x/output.md', '',
    ].join('\n');
    expect(m.summary).toEqual([
      'Integration: 1a2b3c4d5e', '  3 commits over main', 'Tests at this SHA: passed', 'Discussion: agreed', '  consensus: yes', '  completed exchanges: 2',
      '- coder (iter 2) -> done', '  Renamed the inbox.', '  ## Choices',
    ]);
  });
});

describe('a decision', () => {
  it('is sent for the iteration shown, and never claims a commit in the first step', () => {
    const m = open();
    expect(m.pick('approved')).toEqual(params({}));
    expect(m.phase.kind).toBe('sending');
    expect(m.pick('approved')).toBeNull(); // one at a time
    m.answered({ ok: true });
    expect(m.phase).toMatchObject({ kind: 'decided', choice: { id: 'approved' } });
    expect(m.pick('approved')).toBeNull();
    expect(open().pick('nothing')).toBeNull();
  });

  it('takes feedback first where the choice has any, and insists where it is required', () => {
    const m = open();
    expect(m.pick('rejected')).toBeNull();
    m.write('  Fix the title\nand the test \n');
    expect(m.submit()).toEqual(params({ choice: 'rejected', note: 'Fix the title\nand the test' }));
    const empty = open();
    empty.pick('rejected');
    expect(empty.submit()).toEqual(params({ choice: 'rejected' }));
    const must = open(undefined, ' \n');
    must.pick('retry');
    expect(must.submit()).toBeNull();
    expect(must.notice).toMatchObject({ error: true, text: expect.stringContaining('needs feedback') });
    must.write('why');
    expect(must.submit()).toEqual(params({ choice: 'retry', note: 'why' }));
  });

  it('does not send feedback written for another choice', () => {
    const m = open();
    m.pick('rejected');
    m.write('no');
    expect(m.pick('approved')).toEqual(params({}));
    expect(m.draft).toBe('no');
  });

  it('confirms the commit that the daemon named', () => {
    const m = open();
    m.pick('approved');
    m.answered(needs({ commit_count: 3 }));
    expect(m.phase).toMatchObject({ kind: 'confirming', audit: { question: 'Land changes onto main?', sha: SHA, commits: '3 commits over main', tests: 'passed', ackRequired: false } });
    expect(m.submit()).toEqual(params({ confirm_sha: SHA, audit_version: AUDIT }));
  });

  it('confirms "none" where there is no commit', () => {
    const m = open();
    m.pick('approved');
    m.answered(needs({ integration_sha: null, commit_count: null, test_status: 'n/a', question: 'Publish the report?' }));
    expect(m.phase).toMatchObject({ audit: { question: 'Publish the report?', sha: null, commits: null, tests: 'n/a' } });
    expect(m.submit()).toEqual(params({ confirm_sha: 'none', audit_version: AUDIT }));
  });

  it('shows the facts that the daemon gives, and reads nothing out of its text', () => {
    const audit = (info: Parameters<typeof needs>[0]) => {
      const m = open();
      m.pick('approved');
      m.answered(needs(info));
      return m.phase.kind === 'confirming' ? m.phase.audit : null;
    };
    expect(audit({ question: 'Land: now?', commit_count: 1, text: 'other words: abc (9 commits over nowhere); tests: passed', overrides: ['test_override t'], test_status: 'failed' }))
      .toMatchObject({ question: 'Land: now?', commits: '1 commit over main', tests: 'failed', overrides: ['test_override t'] });
    expect(audit({ integration_sha: null, question: 'Approve' })).toMatchObject({ question: 'Approve', branch: null, commits: null, token: 'none' });
    expect(audit({ commit_count: null })).toMatchObject({ commits: '? commits over main' });
    const failed = { status: 'failed' as const, base_sha: BASE, head_sha: SHA, error: 'fatal: bad object' };
    expect(audit({ diff_status: failed })).toMatchObject({ diff: failed });
  });

  it('lands untested code only once that was acknowledged, for the same commit', () => {
    const m = open();
    m.pick('approved');
    m.answered(needs({ test_status: 'skipped', ack_required: true }));
    expect(m.submit()).toBeNull();
    expect(m.notice!.text).toContain('press A');
    m.acknowledge(true);
    expect(m.phase.kind).toBe('confirming'); // the acknowledgment alone lands nothing
    m.acknowledge(false);
    expect(m.submit()).toBeNull();
    m.acknowledge(true);
    expect(m.submit()).toEqual(params({ confirm_sha: SHA, audit_version: AUDIT, ack_untested: SHA }));
  });

  describe('while its answer is on the way', () => {
    /** Where "Approve" leads is another step now, or somebody accepted a failed one. */
    const rerouted = () => decision({ edges: [edge('land_gate', 'approved', 'test'), edge('land_gate', 'rejected', 'coder', { loop: true, max: 3, traversals: 1 })] });
    const overridden = () => ({ ...decision(), overrides: ['test_override test'] as never });
    const sent = (ack: boolean) => {
      const m = open();
      m.pick('approved');
      m.answered(needs(ack ? { test_status: 'skipped', ack_required: true } : {}));
      if (ack) m.acknowledge(true);
      expect(m.submit()).toMatchObject({ confirm_sha: SHA, ...(ack ? { ack_untested: SHA } : {}) });
      return m;
    };

    it.each([['another way on', rerouted, false], ['another way on, untested', rerouted, true], ['an override', overridden, false], ['an override, untested', overridden, true]] as const)('%s takes the consent back, for the same commit', (_n, now, ack) => {
      const m = sent(ack);
      m.observe(now());
      expect(m.phase).toMatchObject({ kind: 'sending', goneWhy: expect.stringContaining('review it again'), from: { acked: false } });
      m.observe(decision()); // it was as before again, before anybody could look
      expect(m.phase).toMatchObject({ goneWhy: expect.stringContaining('review it again') });
      m.failed('Nothing was decided');
      expect(m.phase).toMatchObject({ kind: 'choosing' });
      expect(m.submit()).toBeNull();
    });

    it('nothing of that sends it, however late the connection is', async () => {
      for (const now of [rerouted, overridden]) for (const ack of [false, true]) {
        const m = open();
        m.pick('approved');
        m.answered(needs(ack ? { test_status: 'skipped', ack_required: true } : {}));
        if (ack) m.acknowledge(true);
        const p = m.submit()!;
        let go!: () => void;
        const call = vi.fn(async () => ({ ok: true }));
        const close = vi.fn();
        const submit = cardDecider({ live: () => true, connect: () => new Promise((r) => (go = () => r({ call: call as never, close }))) });
        const answer = submit(p, { model: m } as DecisionCard);
        m.observe(now());
        go();
        await expect(answer).rejects.toThrow('What you confirm changed: review it again');
        expect(call).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalled();
      }
    });

    it('a snapshot that says the same changes nothing', () => {
      const m = sent(true);
      m.observe(decision());
      expect(m.phase).toMatchObject({ kind: 'sending', goneWhy: null, from: { acked: true } });
    });
  });

  it('asks again, unacknowledged, when what is confirmed has changed', () => {
    const m = open();
    m.pick('approved');
    m.answered(needs({ test_status: 'skipped', ack_required: true }));
    m.acknowledge(true);
    m.submit();
    const next = 'f'.repeat(40);
    m.answered(needs({ integration_sha: next, test_status: 'skipped', ack_required: true }));
    expect(m.phase).toMatchObject({ kind: 'confirming', acked: false, audit: { sha: next } });
    expect(m.notice!.text).toContain('has changed');
    expect(m.submit()).toBeNull();
  });

  it('steps back from the confirm to the feedback, and from there out of the card', () => {
    const m = open(decision({ gate: { choices: GATE.choices!.map((c) => ({ ...c, landing: true })) } }));
    m.pick('rejected');
    m.write('as it is');
    m.submit();
    m.answered(needs({ choice: 'rejected' }));
    expect(m.back()).toBe(true);
    expect(m.phase).toMatchObject({ kind: 'writing', choice: { id: 'rejected' } });
    expect(m.draft).toBe('as it is');
    expect(m.back()).toBe(false);
  });

  it.each(['pick', 'confirm'])('goes back to the first step with the reason when the %s fails', (step) => {
    const m = open(undefined, 'kept');
    m.pick('approved');
    if (step === 'confirm') {
      m.answered(needs());
      m.submit();
    }
    m.failed('the integration branch moved');
    expect(m.phase.kind).toBe('choosing');
    expect(m.notice).toEqual({ text: 'the integration branch moved', error: true });
    expect(m.draft).toBe('kept');
    expect(m.pick('approved')).toEqual(params({}));
  });
});

describe('a gate that no longer waits', () => {
  const gone: [string, RunSnapshot, RegExp][] = [
    ['a newer iteration', decision({ gate: { iter: 2 } }), /moved on to iter 2/],
    ['a decision made elsewhere', decision({ gate: { status: 'approved' } }), /no longer waits \(approved\)/],
    ['the end of the run', { ...decision(), state: 'ended', detail: 'stopped' }, /run has ended \(stopped\)/],
    ['a gate that is not there', { ...decision(), nodes: [] }, /no longer in the run/],
  ];
  it.each(gone)('makes the card stale for good: %s', (_what, snap, why) => {
    for (const step of ['choosing', 'writing', 'confirming'] as const) {
      const m = open(undefined, 'my words');
      if (step === 'writing') m.pick('rejected');
      if (step === 'confirming') {
        m.pick('approved');
        m.answered(needs());
      }
      m.observe(snap);
      expect(m.phase).toMatchObject({ kind: 'stale', why: expect.stringMatching(why) });
      m.observe(decision()); // a late snapshot brings nothing back
      expect([m.pick('approved'), m.submit(), m.back()]).toEqual([null, null, false]);
      expect(m.phase.kind).toBe('stale');
      expect(m.draft).toBe('my words');
      expect(m.iter).toBe(1);
    }
  });

  it('is stale from the start when it was opened too late', () => {
    expect(new DecisionModel(decision({ gate: { iter: 2 } }), at(1)).phase.kind).toBe('stale');
  });

  it('waits for the answer of a decision under way', () => {
    const settle = (answer: (m: DecisionModel) => void) => {
      const m = open();
      m.pick('approved');
      m.observe(decision({ gate: { status: 'approved' } }));
      expect(m.phase.kind).toBe('sending');
      answer(m);
      return m.phase.kind;
    };
    expect(settle((m) => m.answered({ ok: true }))).toBe('decided');
    expect(settle((m) => m.answered(needs()))).toBe('stale');
    expect(settle((m) => m.failed('request timed out'))).toBe('stale');
  });
});

it('the model reads nothing but the schema, so it runs in any host', () => {
  const checked = new Set<string>();
  const check = (file: string) => {
    if (checked.has(file)) return;
    checked.add(file);
    for (const [, type, from] of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export) (type )?[^;]*? from '([^']+)'/gm)) {
      expect(path.resolve(path.dirname(file), from!)).toMatch(/\/src\/schema\/\w+\.ts$/);
      if (!type) check(path.resolve(path.dirname(file), from!));
    }
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/\b(process|require|globalThis)\b\.?|import\(/);
  };
  check(path.resolve('src/canvas/decisionModel.ts'));
  expect(checked.size).toBe(6);
});
