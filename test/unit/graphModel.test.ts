/** UX.1: the one graph model the monitor and the editor draw, and how lines get their names. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type EdgeSource, edgeText, graphEdges, graphOfRun, runBadge, workflowEdgeId } from '../../src/canvas/graphModel.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import type { Route } from '../../src/canvas/layout.ts';
import { buildScene, drawGraph, edgesOf, labelAt, palette, stateBadge } from '../../src/canvas/renderer.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Harness, editorHarness, savedFile } from './helpers/editorHarness.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

/** Off: the layout by ranks, for graphs without a way to read them along. */
const calm = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/canvas/flow.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/flow.ts')>();
  return { ...real, flowOf: (g: Parameters<typeof real.flowOf>[0]) => (calm.on ? real.flowOf(g) : null) };
});
afterEach(() => void (calm.on = true));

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

describe('what a card says', () => {
  const at = '2026-12-21T12:00:00Z';
  const node = (status: string, iter: number) => graphOfRun({ nodes: [{ id: 'a', type: 'agent', label: 'a', iter, status, started_at: at }], edges: [] } as never, null, Date.parse(at) + 65_000).nodes[0]!;
  /** On cards with room for this many columns. */
  const say = (n: ReturnType<typeof node>, ...widths: number[]) => widths.map((w) => stateBadge({ selection: null }, n, { id: 'a', x: 0, y: 0, w: w + 4, h: 4, type: 'agent' }, palette(true), false)!.text);

  it('is as much as there is room for, never half a word', () => {
    expect(say(node('needs you', 3), 20, 9, 8, 7, 5)).toEqual(['needs you', 'needs you', '⚠ you', '⚠ you', '⚠ you']);
    expect(say(node('quiet', 2), 10, 9, 7)).toEqual(['gone quiet', 'quiet', 'quiet']);
  });

  it('is for how long a node has been at work, also on a narrow card, and which try it is', () => {
    expect(say(node('working', 2), 20, 15, 14, 7, 6)).toEqual(['● 1m05s · try 2', '● 1m05s · try 2', '● 1m05s', '● 1m05s', '● 1m']);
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
  /** With every line shown: a label counts where it is drawn. */
  const cellOf = (t: Harness, id: string) => {
    t.a.allRoutes = true;
    t.a.render();
    const l = t.a.seen.routes.find((r: Route) => edgesOf(r).includes(id)).label;
    return toScreen(t.a.view, t.a.layout().graph, l.x + 2, l.y);
  };

  it('the monitor and the editor draw the same graph with the same labels', () => {
    const run = graphOfRun(runOf(NAMED as unknown as Raw));
    const scene = buildScene(run, { cols: 150 });
    const scr = new Screen(150, 30);
    drawGraph(scr, run, scene, { ox: 0, oy: 0 }, palette(true), 30, { allRoutes: true });
    const t = open(NAMED);
    t.a.allRoutes = true;
    // Only a run has a count to tell.
    for (const [text, inEditor] of [['kick off'], ['looks good'], ['redo ↺ 0/2', 'redo ↺ 2']] as const) {
      expect(scr.dump()).toContain(text);
      expect(t.dump()).toContain(inEditor ?? text);
    }
    expect([...t.a.scene.boxes.values()].map((b: { w: number }) => b.w)).toEqual([...scene.boxes.values()].map((b) => b.w));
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
    expect(t.dump()).toContain('try harder ↺ 2');
  });

  it('a label that names several lines asks which one; that of an exhausted loop opens the loop', () => {
    const wf = generateWorkflow('gated', {}) as unknown as Raw;
    const t = open(wf, 300);
    const fan = t.a.scene.routes.find((r: Route) => r.label && edgesOf(r).length === 2 && edgesOf(r).every((id) => /->coder_\d$/.test(id)));
    t.click(cellOf(t, fan.edge.id));
    expect(t.a.mode.items).toHaveLength(2);
    t.a.mode.items[1].run();
    expect(t.a.form.id).toBe(edgesOf(fan)[1]);
    const d = open(generateWorkflow('discuss', {}), 200);
    const gone = d.a.scene.routes.find((r: any) => r.edge.id.endsWith('~exhausted') && r.label);
    d.click(cellOf(d, gone.edge.id));
    expect(d.a.form.id).toBe(gone.edge.id.replace('~exhausted', ''));
  });

  it('dragging from a label pans, and changes nothing in the file', () => {
    // Placed by hand: a calm graph that fits stays where it is.
    const t = open({ ...NAMED, nodes: NAMED.nodes.map((n, i) => ({ ...n, ui: { x: 40 + 240 * i, y: 100 } })) });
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
    calm.on = false;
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
          if (on) expect(fg, `${selection}: ${r.edge.id} at ${k}`).toContain(p.line);
          else if (!lit.has(k)) expect(fg, `${selection}: ${r.edge.id} at ${k}`).not.toContain(p.line);
        }
      }
    }
  });

  it.each([true, false])('the expected way is drawn clearer than what leaves it, until that is selected (calm: %s)', (on) => {
    calm.on = on;
    const p = palette(true);
    const g = graphOfRun({ ...runOf(generateWorkflow('discuss', {}) as unknown as Raw) });
    const toneOf = (id: string, selection: string | null) => {
      const scene = buildScene(g, { cols: 120 });
      const scr = new Screen(scene.width + 2, scene.height + 2);
      const seen = drawGraph(scr, { ...g, selection }, scene, { ox: 0, oy: 0 }, p, scene.height + 2, { allRoutes: true });
      const [x, y] = seen.routes.find((r) => edgesOf(r).includes(id))!.points[0]!;
      return colourAt(scr, x, y);
    };
    expect(toneOf('synthesize.done->gate', null)).toBe(p.rail);
    for (const id of ['gate.stop->aborted', 'agent_b.reply->agent_a']) {
      expect(toneOf(id, null), id).toBe(p.rail); // dashed, as nothing went there: weaker would be too weak to see
      expect(toneOf(id, id.split('.')[0]!), id).toBe(p.line);
    }
  });
});
