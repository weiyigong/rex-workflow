/** UX.1: the one graph model the monitor and the editor draw, and how lines get their names. */
import { afterEach, describe, expect, it } from 'vitest';
import { type EdgeSource, badgeText, edgeText, graphEdges, graphOfRun, runBadge, workflowEdgeId } from '../../src/canvas/graphModel.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { buildScene, drawGraph, labelAt, palette } from '../../src/canvas/renderer.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Harness, editorHarness, savedFile } from './helpers/editorHarness.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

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
    const b = runBadge({ type: 'agent', status: 'needs you', iter: 3 });
    expect(badgeText(b, 20)).toBe('⚠ needs you ×3');
    expect(badgeText(b, 11)).toBe('⚠ you ×3');
    expect(badgeText(b, 5)).toBe('⚠ you');
  });

  it('a node at work says for how long, also in a narrow box', () => {
    const at = '2026-12-21T12:00:00Z';
    const node = (status: string) => graphOfRun({ nodes: [{ id: 'a', type: 'agent', label: 'a', iter: 2, status, started_at: at }], edges: [] }, null, Date.parse(at) + 65_000).nodes[0]!.badge!;
    const say = [20, 18, 11, 7].map((w) => badgeText(node('working'), w));
    expect(say).toEqual(['● working 1m05s ×2', '● working 1m05s ×2', '● 1m05s ×2', '● 1m05s']);
    expect(badgeText(node('quiet'), 20)).toBe('◌ quiet ×2');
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
  const cellOf = (t: Harness, id: string) => {
    const l = t.a.scene.routes.find((r: { edge: { id: string } }) => r.edge.id === id).label;
    return toScreen(t.a.view, t.a.layout().graph, l.x + 2, l.y);
  };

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

  it('a click on a label opens that line; its new label shows at once', async () => {
    const t = open(NAMED);
    t.click(cellOf(t, 'ask.approved->done'));
    expect(t.a.form.view.model.title).toBe('Line ask.approved → done');
    await t.esc();
    t.click(cellOf(t, 'ask.rejected->work'));
    expect(t.dump()).toContain('↺ at most 2');
    await t.fill('label', 'try harder');
    await t.use('apply');
    expect(t.dump()).toContain(' ↺ try harder · 0/2');
  });

  it('a label that names several lines asks which one; that of an exhausted loop opens the loop', () => {
    const wf = generateWorkflow('gated', {}) as unknown as Raw;
    const t = open(wf, 300);
    const fan = t.a.scene.routes.find((r: any) => r.edge.from === 'plan_gate' && r.label && !r.edge.loop && r.edge.port === 'approve');
    t.click(cellOf(t, fan.edge.id));
    expect(t.a.mode.items).toHaveLength(2);
    t.a.mode.items[1].run();
    expect(t.a.form.id).toMatch(/^plan_gate\.approve->coder_/);
    const d = open(generateWorkflow('discuss', {}), 200);
    const gone = d.a.scene.routes.find((r: any) => r.edge.id.endsWith('~exhausted') && r.label);
    d.click(cellOf(d, gone.edge.id));
    expect(d.a.form.id).toBe(gone.edge.id.replace('~exhausted', ''));
  });

  it('dragging from a label pans, and changes nothing in the file', () => {
    const t = open(NAMED);
    const before = t.a.doc.text();
    const c = cellOf(t, 'start.out->work');
    const { ox, oy } = t.a.view;
    t.drag(c, { x: c.x + 6, y: c.y + 4 });
    expect([t.a.view.ox, t.a.view.oy]).toEqual([ox - 6, oy - 4]);
    expect(t.a.doc.text()).toBe(before);
    expect(t.a.mode.kind).toBe('normal');
  });
});

/** The colour codes of a cell. */
const colourAt = (scr: Screen, x: number, y: number): string => (scr as unknown as { back: { sgr: string }[] }).back[y * scr.cols + x]!.sgr;

describe('selection', () => {
  it('lights the whole way in and out of the selected node, and only that', () => {
    const p = palette(true);
    const base = graphOf(generateWorkflow('discuss', {}) as unknown as Raw);
    for (const selection of ['agent_a', 'agent_b', 'synthesize', 'gate']) {
      const g = { ...base, selection };
      const scene = buildScene(g, { cols: 120 });
      const scr = new Screen(scene.width + 2, scene.height + 2);
      drawGraph(scr, g, scene, { ox: 0, oy: 0 }, p, scene.height + 2);
      const lit = new Set<string>();
      for (const on of [true, false]) for (const r of scene.routes) {
        if ((r.edge.from === selection || r.edge.to === selection) !== on) continue;
        for (let i = 0; i + 1 < r.points.length; i++) for (const [x, y] of [r.points[i]!, r.points[i + 1]!]) {
          const k = `${x},${y}`;
          if (on) lit.add(k);
          if (labelAt(scene, x, y)) continue;
          const fg = colourAt(scr, x, y);
          if (on) expect(fg, `${selection}: ${r.edge.id} at ${k}`).toContain(p.accent);
          else if (!lit.has(k)) expect(fg, `${selection}: ${r.edge.id} at ${k}`).not.toContain(p.accent);
        }
      }
    }
  });

  it('the expected way is drawn clearer than a branch, and a loop softer', () => {
    const p = palette(true);
    const g = graphOf(generateWorkflow('discuss', {}) as unknown as Raw);
    const scene = buildScene(g, { cols: 120 });
    const scr = new Screen(scene.width + 2, scene.height + 2);
    drawGraph(scr, g, scene, { ox: 0, oy: 0 }, p, scene.height + 2);
    const headOf = (id: string) => {
      const { x, y } = scene.routes.find((r) => r.edge.id === id)!.head;
      return colourAt(scr, x, y);
    };
    expect(headOf('synthesize.done->gate')).toContain(p.wire);
    expect(headOf('gate.stop->aborted')).toContain(p.dim);
    expect(headOf('agent_b.reply->agent_a')).toContain(p.softWire);
  });
});
