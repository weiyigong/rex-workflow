/** UX.1: the one graph model the monitor and the editor draw, and how lines get their names. */
import { afterEach, describe, expect, it } from 'vitest';
import { type EdgeSource, badgeText, edgeText, graphEdges, graphOfRun, runBadge, workflowEdgeId } from '../../src/canvas/graphModel.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { buildScene, drawGraph, palette } from '../../src/canvas/renderer.ts';
import { type Harness, editorHarness, savedFile } from './helpers/editorHarness.ts';
import { type Raw, runOf } from './helpers/graph.ts';

const edge = (from: string, port: string, to: string, o: Partial<EdgeSource> = {}): EdgeSource => ({ id: `${from}.${port}->${to}`, from, port, to, loop: false, max: null, count: 0, on_exhausted: null, ...o });
const loop = (from: string, port: string, to: string, o: Partial<EdgeSource> = {}) => edge(from, port, to, { loop: true, max: 3, ...o });
const names = (edges: EdgeSource[]) => graphEdges(edges, () => 'agent').map((e) => [e.id, edgeText(e)]);

describe('edge labels', () => {
  it('an only way on needs no name; ways that differ are named, once per output', () => {
    expect(names([edge('a', 'done', 'b')])).toEqual([['a.done->b', null]]);
    expect(names([edge('a', 'pass', 'b'), edge('a', 'needs_work', 'c'), edge('a', 'needs_work', 'd')])).toEqual([['a.pass->b', ' Pass '], ['a.needs_work->c', ' Needs work '], ['a.needs_work->d', null]]);
  });

  it('a configured label wins over the port name, also on an only way on', () => {
    expect(names([edge('a', 'done', 'b', { label: 'ship  it' }), edge('b', 'pass', 'c', { label: 'fine' }), edge('b', 'fail', 'd')])).toEqual([['a.done->b', ' ship it '], ['b.pass->c', ' fine '], ['b.fail->d', ' Fail ']]);
  });

  it('a loop always has its name and its count, as wide as its bound', () => {
    expect(names([loop('a', 'try_again', 'a', { max: 12, count: 3 })])).toEqual([['a.try_again->a', ' ↺ Try again ·  3/12 ']]);
    expect(names([loop('a', 'x', 'a', { label: 'once more' })])).toEqual([['a.x->a', ' ↺ once more · 0/3 ']]);
  });

  it('a loop that runs out goes on along a line of its own; loops that run out alike share it', () => {
    const e = graphEdges([loop('a', 'x', 'b', { on_exhausted: 'c' }), loop('a', 'y', 'b', { on_exhausted: 'c' }), loop('a', 'z', 'b', { on_exhausted: 'blocked' })], () => 'agent').filter((q) => q.kind === 'exhausted');
    expect(e.map((q) => [workflowEdgeId(q.id), q.to, q.label])).toEqual([['a.x->b', 'c', 'After 3'], ['a.y->b', 'c', null]]);
    expect(new Set(e.map((q) => q.port)).size).toBe(1);
  });

  it('knows a failure by its node type, not by its name', () => {
    const kinds = (type: string) => graphEdges([edge('a', 'fail', 'b'), edge('a', 'error', 'c')], () => type).map((e) => e.kind);
    expect(kinds('shell')).toEqual(['failure', 'forward']);
    expect(kinds('agent')).toEqual(['forward', 'failure']);
    expect(kinds('gate')).toEqual(['forward', 'forward']);
  });
});

describe('badges', () => {
  it('say as much as there is room for', () => {
    const b = runBadge({ status: 'needs you', iter: 3 });
    expect(badgeText(b, 20)).toBe('⚠ needs you ×3');
    expect(badgeText(b, 11)).toBe('⚠ you ×3');
    expect(badgeText(b, 5)).toBe('⚠ you');
  });
});

/** gate → done, both of its exits labelled, and a named loop. */
const NAMED = {
  version: 1,
  name: 'mine',
  agents: { a: { provider: 'claude' } },
  nodes: [{ id: 'start', type: 'start' }, { id: 'work', type: 'agent', agent: 'a', prompt: 'p' }, { id: 'ask', type: 'gate' }, { id: 'done', type: 'end' }],
  edges: [
    { from: 'start.out', to: 'work', label: 'kick off' },
    { from: 'work.done', to: 'ask' },
    { from: 'ask.approved', to: 'done', label: 'looks good' },
    { from: 'ask.rejected', to: 'work', loop: true, max_traversals: 2, label: 'redo' },
  ],
};

describe('labels end to end', () => {
  let h: Harness | null = null;
  afterEach(() => h?.close());
  const open = (wf: object, cols = 150) => (h = editorHarness(savedFile(wf), { cols, rows: 45 }));

  it('the monitor and the editor draw the same graph with the same labels', () => {
    const run = graphOfRun(runOf(NAMED as unknown as Raw));
    const scene = buildScene(run, { cols: 150 });
    const scr = new Screen(150, 30);
    drawGraph(scr, run, scene, { ox: 0, oy: 0 }, palette(true), 30);
    const t = open(NAMED);
    for (const text of ['kick off', 'looks good', '↺ redo · 0/2']) {
      expect(scr.dump()).toContain(text);
      expect(t.dump()).toContain(text);
    }
    expect(t.a.graph.edges).toEqual(run.edges);
    expect(t.a.graph.nodes.map((n: { id: string; badge: unknown }) => [n.id, n.badge])).toEqual(NAMED.nodes.map((n) => [n.id, null]));
  });

  it('a daemon that sends neither label nor priority still draws', () => {
    const run = runOf(NAMED as unknown as Raw);
    const old = { ...run, edges: run.edges.map(({ label: _l, priority: _p, ...e }) => e) };
    expect(graphOfRun(old).edges.map((e) => e.label)).toEqual([null, null, 'Approved', 'Rejected']);
    expect(buildScene(graphOfRun(old)).boxes.size).toBe(4);
  });
});
