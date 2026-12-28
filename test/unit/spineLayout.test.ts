/**
 * UX.1: does a drawn graph read well? The expected way is one straight row, whatever leaves it lies beside it,
 * loops nest without crossing, labels sit in the middle of their own line, and nothing moves while a run goes on.
 */
import { describe, expect, it, vi } from 'vitest';
import { textWidth } from '../../src/canvas/buffer.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { type Box, type Route, routeCells } from '../../src/canvas/layout.ts';
import { type Scene, buildScene } from '../../src/canvas/renderer.ts';
import { midRow } from '../../src/canvas/shapes.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

/** The layout by ranks, which takes every graph that is no calm plan. The calm one has its tests in calmGraph.test.ts. */
vi.mock('../../src/canvas/flow.ts', async (real) => ({ ...(await real<typeof import('../../src/canvas/flow.ts')>()), flowOf: () => null }));

const template = (name: string, o = {}) => generateWorkflow(name, o) as unknown as Raw;
const sceneOf = (wf: Raw, cols?: number) => buildScene(graphOf(wf), { cols });
/** One terminal per density, and the sizes people have. */
const WIDTHS = [1, 80, 100, 120, 160, 1000];
const row = (s: Scene, id: string) => s.boxes.get(id)!.y + midRow(s.boxes.get(id)!);
const route = (s: Scene, id: string): Route => s.routes.find((r) => r.edge.id === id)!;
const cellsOf = (r: Route) => routeCells(r.points).map(([x, y]) => `${x},${y}`);
const geometry = (s: Scene) => JSON.stringify([s.mode, s.width, s.height, [...s.boxes.values()], s.routes.map((r) => [r.edge.id, r.points, r.head, r.label && [r.label.x, r.label.y, textWidth(r.label.text)]])]);

/** Every node of `ids` on one row, each joined to the next by one straight line. */
function expectSpine(s: Scene, ids: string[], name: string): void {
  expect(new Set(ids.map((id) => row(s, id))).size, `${name}: ${ids.map((id) => `${id} ${row(s, id)}`)}`).toBe(1);
  for (let i = 0; i + 1 < ids.length; i++) {
    const on = s.routes.filter((r) => !r.edge.loop && r.edge.from === ids[i] && r.edge.to === ids[i + 1] && r.points.length === 2);
    expect(on.length, `${name}: ${ids[i]} → ${ids[i + 1]}`).toBeGreaterThan(0);
  }
}

/** Cells where two loops of different outputs, to different boxes, meet. */
function loopCrossings(s: Scene): string[] {
  const loops = s.routes.filter((r) => r.edge.loop);
  return loops.flatMap((a, i) => loops.slice(i + 1).flatMap((b) => {
    const cells = new Set(cellsOf(a));
    return cellsOf(b).filter((c) => cells.has(c)).map((c) => `${a.edge.id} × ${b.edge.id} at ${c}`);
  }));
}

/** How far a label's middle is from the middle of the stretch of line it lies on (a gate's lead included), in cells. */
function offCentre(s: Scene, r: Route): number {
  const l = r.label!;
  const others = new Set(s.routes.filter((o) => o !== r).flatMap((o) => (o.edge.from === r.edge.from && o.edge.port === r.edge.port ? [] : cellsOf(o))));
  const cells = routeCells(r.points);
  const mine = new Set(cells.filter(([x, y]) => y === l.y && !others.has(`${x},${y}`)).map(([x]) => x));
  let [a, b] = [l.x, l.x + textWidth(l.text) - 1];
  expect(mine.has(a) && mine.has(b), `${l.text} is on its own line`).toBe(true);
  while (mine.has(a - 1)) a--;
  while (mine.has(b + 1)) b++;
  return Math.abs(l.x + (textWidth(l.text) - 1) / 2 - (a + b) / 2);
}

describe('discuss', () => {
  const s = sceneOf(template('discuss'), 120);
  const spine = ['start', 'agent_a', 'agent_b', 'synthesize', 'gate', 'report', 'done'];

  it('is one straight seven-node way from start to done, at every width', () => {
    expect(s.boxes.size).toBe(8);
    for (const cols of WIDTHS) expectSpine(sceneOf(template('discuss'), cols), spine, `discuss @${cols}`);
  });

  it('has aborted below the way, and early agreement as a bridge above it', () => {
    const end = s.boxes.get('aborted')!;
    expect(end.y).toBeGreaterThan(row(s, 'gate'));
    const bridge = route(s, 'agent_a.agree->synthesize');
    const top = Math.min(...bridge.points.map(([, y]) => y));
    expect(top).toBeLessThan(s.boxes.get('agent_b')!.y);
    expect(Math.max(...bridge.points.map(([, y]) => y))).toBeLessThanOrEqual(row(s, 'agent_a'));
    expect(bridge.label).toMatchObject({ y: top, text: ' Agree ' });
    // Over, across, down and in: no detours, and it crosses nothing.
    expect(bridge.points).toHaveLength(6);
    const other = new Set(s.routes.filter((r) => r !== bridge && r.edge.to !== 'synthesize').flatMap(cellsOf));
    expect(cellsOf(bridge).filter((c) => other.has(c))).toEqual([]);
  });

  it('nests its loops without a crossing, each with its label in the middle of its own arc', () => {
    expect(loopCrossings(s)).toEqual([]);
    const loops = s.routes.filter((r) => r.edge.loop);
    expect(loops.map((r) => r.label?.text).sort()).toEqual([' ↺ Another round · 0/2 ', ' ↺ Reply · 0/3 ']);
    for (const r of loops) expect(offCentre(s, r), r.edge.id).toBeLessThanOrEqual(1);
  });

  it('an exhausted debate joins the way just before synthesize', () => {
    const r = s.routes.find((q) => q.edge.id.endsWith('~exhausted') && q.edge.from === 'agent_b')!;
    expect(r.style).toBe('dotted');
    expect(r.points[0]![1]).toBeGreaterThan(row(s, 'agent_b'));
    expect(r.points).toHaveLength(4);
  });
});

describe('every template', () => {
  it('discuss, solo, pair and panel fit 120 columns', () => {
    for (const name of ['discuss', 'solo', 'pair', 'panel']) expect(sceneOf(template(name), 120).width, name).toBeLessThanOrEqual(118);
  });

  it('keeps the way to a successful end on one row, and every other end off it', () => {
    const SPINES: Record<string, string[]> = {
      solo: ['start', 'worker', 'integrate', 'test', 'land_gate', 'land', 'report', 'done'],
      pair: ['start', 'coder', 'reviewer', 'integrate', 'test', 'land_gate', 'land', 'report', 'done'],
      panel: ['join_panel', 'synthesize', 'report', 'done'],
      team: ['start', 'planner'],
      race: ['join_coders', 'judge', 'integrate_winner', 'test', 'land_gate', 'land', 'report', 'done'],
      gated: ['join_coders', 'reviewer', 'integrate', 'test', 'land_gate', 'land', 'report', 'done'],
      lead: ['start', 'lead', 'test', 'land_gate', 'land', 'report', 'done'],
    };
    for (const [name, ids] of Object.entries(SPINES)) for (const cols of WIDTHS) {
      const s = sceneOf(template(name), cols);
      expectSpine(s, ids, `${name} @${cols}`);
      expect(row(s, 'start'), name).toBe(row(s, 'done'));
      if (s.boxes.has('aborted')) expect(s.boxes.get('aborted')!.y, name).toBeGreaterThan(row(s, 'done'));
    }
  });

  it('lays parallel branches out evenly around the way', () => {
    for (const [name, key] of [['panel', 'panel_'], ['team', 'coder_'], ['race', 'coder_'], ['gated', 'coder_']] as const)
      for (const n of [2, 3, 4, 5]) for (const cols of [1, 120, 1000]) {
        const s = sceneOf(template(name, { coders: Array(n).fill('claude') }), cols);
        const rows = [...s.boxes.keys()].filter((id) => id.startsWith(key)).map((id) => row(s, id)).sort((a, b) => a - b);
        expect(rows, name).toHaveLength(n);
        const at = row(s, 'start');
        rows.forEach((y, i) => expect(y - at, `${name} x${n} @${cols}: ${rows} around ${at}`).toBe(at - rows[n - 1 - i]!));
        expect(new Set(rows.slice(1).map((y, i) => y - rows[i]!)).size).toBeLessThanOrEqual(1);
      }
  });

  it('puts the conflict resolver of gated and team beside the way, not on it', () => {
    for (const name of ['gated', 'team']) for (const cols of WIDTHS) {
      const s = sceneOf(template(name), cols);
      expect(s.boxes.get('resolve_conflicts')!.y, name).toBeGreaterThan(row(s, 'integrate'));
      expect(row(s, 'integrate')).toBe(row(s, 'test'));
      expect(s.side!.has('resolve_conflicts')).toBe(true);
    }
  });

  it('loops never cross where they nest', () => {
    for (const name of ['solo', 'pair', 'discuss', 'panel', 'race', 'lead']) for (const cols of WIDTHS) expect(loopCrossings(sceneOf(template(name), cols)), `${name} @${cols}`).toEqual([]);
  });

  it('nothing moves while a run goes on: status, counts, details, selection', () => {
    const states = ['queued', 'working', 'quiet', 'needs you', 'waiting on you', 'done', 'fail', 'cancelled'];
    for (const name of TEMPLATE_NAMES) for (const cols of [80, 120, 160]) {
      const wf = template(name);
      const before = geometry(buildScene(graphOfRun(runOf(wf)), { cols }));
      states.forEach((status, i) => {
        const g = graphOfRun(runOf(wf, i % 3, () => ({ status, iter: i, detail: `blocked: ${'x'.repeat(i * 9)}`, block_id: 'block:1', provider: 'claude' })), wf.nodes[i % wf.nodes.length]!.id);
        expect(geometry(buildScene(g, { cols })), `${name} @${cols} ${status}`).toBe(before);
      });
    }
  });

  it('the way is read from the graph, never from names', () => {
    const back = (s: string) => [...s].reverse().join('');
    for (const name of TEMPLATE_NAMES) {
      const g = graphOf(template(name));
      const other = {
        ...g,
        nodes: g.nodes.map((n) => ({ ...n, id: back(n.id) })),
        edges: g.edges.map((e) => ({ ...e, id: back(e.id), from: back(e.from), to: back(e.to), port: back(e.port) })),
      };
      const place = (b: Box) => [b.x, b.y, b.w, b.h];
      const [a, b] = [buildScene(g, { cols: 120 }), buildScene(other, { cols: 120 })];
      expect(g.nodes.map((n) => place(b.boxes.get(back(n.id))!)), name).toEqual(g.nodes.map((n) => place(a.boxes.get(n.id)!)));
    }
  });
});

describe('what counts as the expected way', () => {
  const agent = (id: string, ...verdicts: string[]) => ({ id, type: 'agent', agent: 'a', prompt: 'p', ...(verdicts.length ? { verdicts } : {}) });
  const flow = (outcomes: Record<string, string>, first = agent('work', 'bad', 'good')): Raw => ({
    nodes: [{ id: 'start', type: 'start' }, first, ...Object.entries(outcomes).map(([id, outcome]) => ({ id, type: 'end', outcome }))],
    edges: [{ from: 'start.out', to: 'work' }, { from: 'work.bad', to: 'one' }, { from: 'work.good', to: 'two' }],
  });

  it('a successful end beats a stop, a stop a failure, whatever is declared first', () => {
    for (const [one, two, on] of [['stopped', 'completed', 'two'], ['completed', 'stopped', 'one'], ['failed', 'stopped', 'two'], ['completed', 'completed', 'one']] as const) {
      const s = sceneOf(flow({ one, two }));
      expect(row(s, on), `${one} / ${two}`).toBe(row(s, 'work'));
      expect(row(s, on === 'one' ? 'two' : 'one')).toBeGreaterThan(row(s, 'work'));
    }
  });

  it('a failure port is not the way on, even to the same kind of end', () => {
    const wf = flow({ one: 'completed', two: 'completed' }, { id: 'work', type: 'shell', cmd: 'true' } as never);
    wf.edges = [{ from: 'start.out', to: 'work' }, { from: 'work.fail', to: 'one' }, { from: 'work.ok', to: 'two' }];
    const s = sceneOf(wf);
    expect(row(s, 'two')).toBe(row(s, 'work'));
    expect(row(s, 'one')).toBeGreaterThan(row(s, 'work'));
  });

  it('the expected output leaves on the middle row, those below it in the order of their targets', () => {
    const wf: Raw = {
      nodes: [{ id: 'start', type: 'start' }, agent('work', 'a', 'b', 'c', 'd'), ...['p', 'q', 'r'].map((id) => ({ id, type: 'end', outcome: 'stopped' })), { id: 'z', type: 'end' }],
      edges: [{ from: 'start.out', to: 'work' }, { from: 'work.a', to: 'p' }, { from: 'work.b', to: 'q' }, { from: 'work.c', to: 'z' }, { from: 'work.d', to: 'r' }],
    };
    const s = sceneOf(wf);
    expect(route(s, 'work.c->z').points).toHaveLength(2);
    const rows = ['work.a->p', 'work.b->q', 'work.d->r'].map((id) => route(s, id).points[0]![1]);
    expect(rows).toEqual([1, 2, 3].map((i) => row(s, 'work') + i));
  });
});
