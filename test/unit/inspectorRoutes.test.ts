/** What the Inspector says of joins, loops and steps that start together: only what has happened, or what has to. */
import { describe, expect, it } from 'vitest';
import { statesOf } from '../../src/canvas/graphModel.ts';
import { NO_FACTS, StepInspectorModel } from '../../src/canvas/inspectorModel.ts';
import type { Row } from '../../src/canvas/inspectorRows.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import type { EdgeDelivery, NodeView } from '../../src/schema/ipc.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { NOW, Run, gatedRun, teamRun } from './helpers/calm.ts';
import { type Raw, runOf } from './helpers/graph.ts';

const text = (rows: readonly Row[]) => rows.map((r) => [...r.l, ...(r.r ?? [])].map((p) => p.text).join(' ')).join('\n');
function said(run: Run, id: string, modes: Record<string, string> = {}): { next: string; routes: string; all: string } {
  const snap = Object.assign({ holds: [], overrides: [], generation: 1 }, run.snap);
  const facts = { ...NO_FACTS, step: (s: string) => (modes[s] ? { mode: modes[s] } : undefined) };
  const all = text(new StepInspectorModel({ snap, node: run.node(id), state: statesOf(snap, NOW).get(id), now: NOW, facts }).rows(60));
  const flat = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  return { next: flat(/Next\n([\s\S]*?)(\n\n|$)/.exec(all)?.[1]), routes: all.split('Routes\n')[1] ?? '', all };
}
const sent = (edgeId: string, fromIteration = 1, over: Partial<EdgeDelivery> = {}): EdgeDelivery => ({ edgeId, fromIteration, generation: 1, kind: 'forward', ...over });
const idOf = (run: Run, edge: string) => run.snap.edges.find((e) => `${e.from}.${e.port}>${e.to}` === edge)!.id;
const shell = (id: string) => ({ id, type: 'shell', cmd: 'true' });

/** The daemon's own check: these are workflows that it runs. */
function valid(raw: object): Run {
  const wf = WorkflowSchema.parse({ version: 1, name: 'wf', ...raw });
  expect(validateWorkflow(wf).diagnostics.filter((d) => d.level === 'error')).toEqual([]);
  return new Run(runOf(raw as Raw));
}

describe('joins in a loop', () => {
  it('one that a loop leads back to is told, and does not go round for ever', () => {
    const run = valid({
      nodes: [{ id: 'start', type: 'start' }, { id: 'j', type: 'join', mode: 'all' }, { id: 'end', type: 'end' }],
      edges: [{ from: 'start.out', to: 'j' }, { from: 'j.out', to: 'j', loop: true, max_traversals: 1 }, { from: 'j.out', to: 'end' }],
    });
    for (const n of run.snap.nodes) expect(() => said(run, n.id), n.id).not.toThrow();
    expect(said(run, 'end').routes).toContain('start');
  });

  it('two joins in one loop', () => {
    const run = valid({
      nodes: [{ id: 'start', type: 'start' }, { id: 'j1', type: 'join', mode: 'all' }, shell('a'), shell('b'), { id: 'j2', type: 'join', mode: 'all' }, shell('c'), { id: 'end', type: 'end' }],
      edges: [
        { from: 'start.out', to: 'j1' }, { from: 'j1.out', to: 'a' }, { from: 'j1.out', to: 'b' }, { from: 'a.ok', to: 'j2' }, { from: 'b.ok', to: 'j2' },
        { from: 'j2.out', to: 'c' }, { from: 'c.fail', to: 'j1', loop: true, max_traversals: 2 }, { from: 'c.ok', to: 'end' },
      ],
    });
    for (const n of run.snap.nodes) expect(() => said(run, n.id), n.id).not.toThrow();
    expect(said(run, 'c').next).toBe('Starts after a and b finish.');
    expect(said(run, 'a').routes).toMatch(/← +c +if sent back · ↺ 0\/2/); // the way back is still told
    expect(said(run, 'c').routes).toMatch(/→ +a +if sent back · ↺ 0\/2[\s\S]*→ +b +if sent back · ↺ 0\/2/);
  });

  it('a step that two joins wait for is told once, and quickly', () => {
    // Each layer waits for both joins of the one before: 2^40 ways to the first step.
    const layers = 40;
    const names = Array.from({ length: layers }, (_, i) => [`l${i}`, `r${i}`] as const);
    const nodes: NodeView[] = [{ id: 'a', type: 'shell', label: 'a', status: 'ok', iter: 1 }, ...names.flat().map((id) => ({ id, type: 'join', label: id, status: 'not reached', iter: 0 })), { id: 'z', type: 'shell', label: 'z', status: 'not reached', iter: 0 }];
    const e = (from: string, to: string) => ({ id: `${from}>${to}`, from, port: 'out', to, loop: false, max: null, traversals: 0, on_exhausted: null });
    const run = new Run({ ...gatedRun().snap, nodes, edges: [e('a', 'l0'), e('a', 'r0'), ...names.slice(1).flatMap(([l, r], i) => names[i]!.flatMap((p) => [e(p, l), e(p, r)])), e(`l${layers - 1}`, 'z')] });
    const t0 = performance.now();
    const { routes } = said(run, 'z');
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(routes.match(/← +a\b/g)).toHaveLength(1);
  });
});

describe('a lead that picks its helpers', () => {
  const lead = () => {
    const run = new Run(runOf(generateWorkflow('lead', { coders: ['claude', 'agy'] }) as unknown as Raw));
    const helpers = run.snap.edges.filter((e) => e.to === 'join_round').map((e) => e.from);
    return { run: run.done('start', 'out').done('lead'), helpers, modes: { join_round: 'dispatched' } };
  };

  it('has the steps that it started told as started, and only those', () => {
    const { run, helpers, modes } = lead();
    const [did, ...others] = helpers as [string, ...string[]];
    expect(others.length).toBeGreaterThan(0);
    run.done(did).now('round_integrate');
    const into = run.snap.edges.find((e) => e.from === did && e.to === 'join_round')!;
    Object.assign(run.node('round_integrate'), { arrivals: [sent(idOf(run, 'join_round.out>round_integrate'), 1, { via: [sent(into.id)] })] });
    for (const m of [modes, {}]) {
      const { routes } = said(run, 'round_integrate', m);
      expect(routes).toMatch(new RegExp(`← +${did} +started it`));
      for (const o of others) expect(routes).toMatch(new RegExp(`← +${o} +not this time`));
    }
  });

  it('is waited for with the steps that it started this time; before that, nobody can tell which', () => {
    const { run, helpers, modes } = lead();
    const [did, next, ...others] = helpers as [string, string, ...string[]];
    expect(said(run, 'round_integrate', modes).next).toBe(`Starts after those of ${[did, next, ...others].join(', ').replace(/, ([^,]*)$/, ' and $1')} that are started finish.`);
    expect(said(run, 'round_integrate', modes).routes).toMatch(new RegExp(`← +${did} +if it is started`));
    const by = (id: string) => run.snap.edges.find((e) => e.from === 'lead' && e.to === id)!.id;
    run.now(did);
    Object.assign(run.node(did), { arrivals: [sent(by(did))] });
    expect(said(run, 'round_integrate', modes).next).toBe(`Starts after ${did} finishes.`);
    expect(said(run, did, modes).next).toBe(`round_integrate starts after ${did} finishes.`);

    // The second round: what one of them did in the first counts for nothing in it.
    run.node('lead').iter = 2;
    run.done(did);
    run.now(next);
    Object.assign(run.node(next), { arrivals: [sent(by(next), 2)] });
    expect(said(run, 'round_integrate', modes).next).toBe(`Starts after ${next} finishes.`);
  });

  it('says each way on that it may take', () => {
    const { run, helpers } = lead();
    run.now('lead');
    const { next } = said(run, 'lead');
    for (const h of helpers) expect(next).toContain(`${h} starts if "`);
    expect(next).toMatch(/test starts if "/i);
  });
});

describe('what comes next', () => {
  it('names all the steps that start together', () => {
    const run = teamRun(3);
    run.now('planner');
    for (const id of ['coder_1', 'coder_2', 'coder_3']) run.done(id, 'not reached', { iter: 0, started_at: null, finished_at: null });
    expect(said(run, 'planner').next).toMatch(/all 3 coders start|coder_1, coder_2 and coder_3 start/);
    const two = valid({
      nodes: [{ id: 'start', type: 'start' }, shell('build'), shell('lint'), shell('docs'), { id: 'end', type: 'end' }],
      edges: [{ from: 'start.out', to: 'build' }, { from: 'build.ok', to: 'lint' }, { from: 'build.ok', to: 'docs' }, { from: 'build.fail', to: 'end' }, { from: 'lint.ok', to: 'end' }, { from: 'docs.ok', to: 'end' }],
    }).now('build');
    expect(said(two, 'build').next).toBe('lint and docs start if it passes.');
  });
});

describe('what started a step', () => {
  const REVISE = 'reviewer.revise_1>coder_1';

  it('is said by its arrival, not by how often a loop was used', () => {
    const run = gatedRun();
    run.count(REVISE, 2);
    run.snap.transitions = [];
    const planned = run.snap.edges.find((e) => e.to === 'coder_1' && !e.loop)!;
    Object.assign(run.node('coder_1'), { arrivals: [sent(planned.id)] });
    expect(said(run, 'coder_1').routes).toMatch(/if sent back · ↺ 2\/3/);
    expect(said(run, 'coder_1').routes).not.toContain('returned');
    expect(said(run, 'coder_1').routes).toMatch(/started it/);
    Object.assign(run.node('coder_1'), { arrivals: [sent(idOf(run, REVISE), 2, { kind: 'loop' })] });
    expect(said(run, 'coder_1').routes).toMatch(/← +reviewer +returned ↺ 2\/3/);
    expect(said(run, 'coder_1').routes).not.toContain('started it');
  });

  it('a loop that stops on a hold stops the run only where nothing else is taken with it', () => {
    const run = (also: object[]) => valid({
      nodes: [{ id: 'start', type: 'start' }, shell('a'), { id: 'g', type: 'gate', choices: [{ id: 'again', label: 'Again' }, { id: 'ok', label: 'Fine' }] }, shell('audit'), { id: 'end', type: 'end' }],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'g' }, ...also, { from: 'g.again', to: 'a', loop: true, max_traversals: 2, on_exhausted: 'blocked' }, { from: 'g.ok', to: 'audit' }, { from: 'audit.ok', to: 'end' }],
    });
    const alone = said(run([]), 'g').routes; // the other choice goes on, but not this one
    expect(alone).toMatch(/⊘ +the run stops +after ↺ 2\/2/);
    const mixed = said(run([{ from: 'g.again', to: 'audit' }]), 'g').routes;
    expect(mixed).toMatch(/⊘ +loop stops on a hold +after ↺ 2\/2/);
    expect(mixed).toMatch(/→ +audit +if you choose Again/);
    expect(mixed).not.toContain('the run stops');
  });

  it('a loop that ran out did not lead back', () => {
    const run = gatedRun();
    const review = Object.assign(run.node('review_gate'), { arrivals: [sent(idOf(run, REVISE), 4, { kind: 'exhausted' })] });
    Object.assign(review, { status: 'accept', finished_at: new Date(NOW).toISOString() });
    const { routes } = said(run, 'review_gate');
    expect(routes).toMatch(/← +reviewer +after 3 retries/);
    expect(routes).not.toMatch(/← .*(started it|returned)/);
  });

  it('an input that a join kept from before is told apart from what made it go on', () => {
    const run = gatedRun();
    const into = (c: string) => run.snap.edges.find((e) => e.from === c && e.to === 'join_coders')!.id;
    Object.assign(run.node('reviewer'), { arrivals: [sent(run.snap.edges.find((e) => e.from === 'join_coders')!.id, 4, { via: [sent(into('coder_1'), 4)] })] });
    const { routes } = said(run, 'reviewer');
    expect(routes).toMatch(/← +coder_1 +started it/);
    expect(routes).toMatch(/← +coder_2 +done before/);
  });
});
