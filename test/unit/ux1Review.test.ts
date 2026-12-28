/** Regressions from the review of UX.1: label drops, sibling order, label groups, scene size, malformed labels. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Screen, textWidth } from '../../src/canvas/buffer.ts';
import { type Route, routeCells } from '../../src/canvas/layout.ts';
import { type Scene, type ViewState, buildScene, clampView, drawGraph, edgesOf, labelAt, labelledRoutes, palette } from '../../src/canvas/renderer.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Cell, type Harness, ch, editorHarness, savedFile, toolCell } from './helpers/editorHarness.ts';
import { type Raw, graphOf } from './helpers/graph.ts';

/** Off: the layout by ranks, for graphs without a way to read them along. */
const calm = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/canvas/flow.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/flow.ts')>();
  return { ...real, flowOf: (g: Parameters<typeof real.flowOf>[0]) => (calm.on ? real.flowOf(g) : null) };
});

let apps: Harness[] = [];
afterEach(() => {
  calm.on = true;
  for (const h of apps) h.close();
  apps = [];
});
const open = (wf: object, cols = 150, toolbox = false): Harness => {
  const h = editorHarness(savedFile(wf), { cols, rows: 45, toolbox });
  apps.push(h);
  return h;
};
const routeOf = (s: Scene, id: string): Route => s.routes.find((r) => r.edge.id === id)!;
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const shell = (id: string, ui?: object) => ({ id, type: 'shell', cmd: 'true', ...(ui ? { ui } : {}) });

describe('a drop on a label', () => {
  beforeEach(() => void (calm.on = false));

  /** start.out → alice, bob: two named lines that share a trunk; `spare` is not wired in. */
  const NAMES = {
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, shell('alice'), shell('bob'), { id: 'all', type: 'join' }, { id: 'done', type: 'end' }, shell('spare')],
    edges: [
      { from: 'start.out', to: 'alice', label: 'Alice' },
      { from: 'start.out', to: 'bob', label: 'Bob' },
      { from: 'alice.ok', to: 'all' },
      { from: 'bob.ok', to: 'all' },
      { from: 'all.out', to: 'done' },
    ],
  };
  const AT: Record<string, [number, number]> = { start: [16, 200], alice: [320, 80], bob: [320, 320], all: [560, 200], done: [800, 200], spare: [320, 560] };
  const PLACED = { ...NAMES, nodes: NAMES.nodes.map((n) => ({ ...n, ui: { x: AT[n.id]![0], y: AT[n.id]![1] } })) };
  /** Every cell of the label of edge `id`, on screen. */
  const cellsOf = (h: Harness, id: string): Cell[] => {
    const l = routeOf(h.a.seen, id).label!;
    return Array.from({ length: textWidth(l.text) }, (_, i) => toScreen(h.a.view, h.a.layout().graph, l.x + i, l.y));
  };

  for (const [layout, wf] of [['structured', NAMES], ['hand-placed', PLACED]] as const) {
    for (const [name, to, other] of [['Alice', 'alice', 'bob'], ['Bob', 'bob', 'alice']] as const) {
      it(`${layout}: a new node dropped on "${name}" goes into the line of that name`, () => {
        const n = cellsOf(open(wf, 150, true), `start.out->${to}`).length;
        for (let i = 0; i < n; i++) {
          const h = open(wf, 150, true);
          h.drag(toolCell(h, 'command'), cellsOf(h, `start.out->${to}`)[i]!);
          expect(edges(h), `cell ${i}`).toContain(`command_1.ok->${to}`);
          expect(edges(h), `cell ${i}`).toContain(`start.out->${other}`);
        }
      });

      it(`${layout}: so does an unconnected node dragged there`, () => {
        const h = open(wf);
        h.drag(h.cellOf('spare'), cellsOf(h, `start.out->${to}`)[2]!);
        expect(edges(h)).toContain(`spare.ok->${to}`);
        expect(edges(h)).toContain(`start.out->${other}`);
      });
    }

    it(`${layout}: a name that several lines share takes nothing in, and says so`, () => {
      const one = { ...wf, edges: wf.edges.map(({ label: _, ...e }: { from: string; to: string; label?: string }) => (e.to === 'alice' ? { ...e, label: 'Both' } : e)) };
      const h = open(one, 150, true);
      expect(routeOf(h.a.scene, 'start.out->alice').label!.edges).toEqual(['start.out->alice', 'start.out->bob']);
      const before = edges(h);
      h.drag(toolCell(h, 'command'), cellsOf(h, 'start.out->alice')[2]!);
      expect(edges(h)).toEqual(before);
      expect(h.a.message.text).toMatch(/not inserted: several lines share it/);
      h.a.doc.undo();
      h.a.rebuild();
      h.drag(h.cellOf('spare'), cellsOf(h, 'start.out->alice')[2]!);
      expect(edges(h)).toEqual(before);
      expect(h.a.message).toMatchObject({ error: true, text: expect.stringMatching(/spare not inserted: several lines share it/) });
    });
  }

  it('calm: a stage is entered once, but each name on that line is its own branch, and takes a drop in', () => {
    calm.on = true;
    const h = open(NAMES, 150, true);
    const way = h.a.seen.routes.find((r: Route) => edgesOf(r).includes('start.out->bob'));
    expect(edgesOf(way)).toEqual(['start.out->alice', 'start.out->bob']);
    expect(way.label.text).toBe('Alice · Bob');
    const before = edges(h);
    const drop = (x: number, y: number) => {
      h.drag(toolCell(h, 'command'), toScreen(h.a.view, h.a.layout().graph, x, y));
      const [after, text] = [edges(h), h.a.message?.text];
      h.a.doc.undo();
      h.a.rebuild();
      h.a.render();
      expect(edges(h)).toEqual(before);
      return { after, text };
    };
    const { x, y } = way.label;
    for (const [name, at] of [['alice', 0], ['alice', 4], ['bob', 8], ['bob', 10]] as const) {
      const { after } = drop(x + at, y);
      expect(after, `${name} at ${at}`).toContain('start.out->command_1');
      expect(after).toContain(`command_1.ok->${name}`);
      expect(after).not.toContain(`start.out->${name}`);
      expect(after).toContain(`start.out->${name === 'bob' ? 'alice' : 'bob'}`);
    }
    // Between the names, and on the line itself, it could be either.
    for (const [cx, cy] of [[x + 6, y], routeCells(way.points)[2]!] as const) {
      const { after, text } = drop(cx, cy);
      expect(after).toEqual(before);
      expect(text).toMatch(/not inserted: several lines share it/);
    }
  });

  it.each([true, false])('the name of a loop takes nothing in either (calm: %s)', (on) => {
    calm.on = on;
    const h = open(generateWorkflow('discuss', {}), 200, true);
    h.a.allRoutes = true;
    h.a.render();
    const before = edges(h);
    h.drag(toolCell(h, 'command'), cellsOf(h, 'agent_b.reply->agent_a')[1]!);
    expect(edges(h)).toEqual(before);
    expect(h.a.message.text).toMatch(/not inserted: can't insert into a loop edge/);
  });
});

describe('reordering inside parallel branches', () => {
  /** start → a1 → a2 → a3, b1 → b2 → b3, c1 → c2 → c3 → join → done */
  const wfOf = (order: Record<string, number> = {}) => ({
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, ...['a', 'b', 'c'].flatMap((t) => [1, 2, 3].map((i) => shell(t + i, t + i in order ? { order: order[t + i] } : undefined))), { id: 'all', type: 'join' }, { id: 'done', type: 'end' }],
    edges: [
      ...['a', 'b', 'c'].flatMap((t) => [{ from: 'start.out', to: `${t}1` }, { from: `${t}1.ok`, to: `${t}2` }, { from: `${t}2.ok`, to: `${t}3` }, { from: `${t}3.ok`, to: 'all' }]),
      { from: 'all.out', to: 'done' },
    ],
  });
  const column = (s: Scene, i: number) => ['a', 'b', 'c'].map((t) => t + i).sort((p, q) => s.boxes.get(p)!.y - s.boxes.get(q)!.y);

  it('J moves a node of a later column down, K puts it and every box back', async () => {
    const h = open(wfOf(), 200);
    const boxes = () => JSON.stringify([...h.a.scene.boxes.values()]);
    const before = boxes();
    h.a.view.selected = 'a2';
    await h.key(ch('J'));
    expect(column(h.a.scene, 2)).toEqual(['b2', 'a2', 'c2']);
    // The columns before it stay; those after it go along with their lines.
    expect([column(h.a.scene, 1), column(h.a.scene, 3)]).toEqual([['a1', 'b1', 'c1'], ['b3', 'a3', 'c3']]);
    await h.key(ch('J'));
    expect(column(h.a.scene, 2)).toEqual(['b2', 'c2', 'a2']);
    await h.key(ch('K'));
    await h.key(ch('K'));
    expect(boxes()).toBe(before);
  });

  it('the order asked for holds in any column and density, with nothing overlapping', () => {
    for (const i of [1, 2, 3]) for (const cols of [80, 120, 200]) {
      const s = buildScene(graphOf(wfOf({ [`c${i}`]: 0, [`a${i}`]: 1, [`b${i}`]: 2 }) as unknown as Raw), { cols });
      expect(column(s, i), `column ${i} @${cols}`).toEqual([`c${i}`, `a${i}`, `b${i}`]);
      const boxes = [...s.boxes.values()];
      for (const a of boxes) {
        for (const b of boxes) if (a.id < b.id) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${a.id} / ${b.id}`).toBe(false);
        for (const r of s.routes) expect(routeCells(r.points).some(([x, y]) => x >= a.x && x < a.x + a.w && y >= a.y && y < a.y + a.h), `${r.edge.id} / ${a.id}`).toBe(false);
      }
    }
  });
});

describe('what a label names', () => {
  /** start → a → b → c → ask → done, and ask.retry → a, b, c: three loops of one output, with bounds 2, 1, 2. */
  const wf = {
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, shell('a'), shell('b'), shell('c'), { id: 'ask', type: 'gate', choices: [{ id: 'ok', label: 'Ok' }, { id: 'retry', label: 'Retry' }] }, { id: 'done', type: 'end' }],
    edges: [
      ...[['start.out', 'a'], ['a.ok', 'b'], ['b.ok', 'c'], ['c.ok', 'ask'], ['ask.ok', 'done']].map(([from, to]) => ({ from: from!, to: to! })),
      ...['a', 'b', 'c'].map((to) => ({ from: 'ask.retry', to, loop: true, max_traversals: to === 'b' ? 1 : 2 })),
    ],
  };
  beforeEach(() => void (calm.on = false));
  const loops = (s: Scene) => s.routes.filter((r) => r.edge.loop);

  it('a loop without a label belongs only to the one its line runs under', () => {
    for (const cols of [80, 120, 160, 200]) {
      const s = buildScene(graphOf(wf as unknown as Raw), { cols });
      const named = loops(s).filter((r) => r.label);
      expect(loops(s).some((r) => !r.label), `@${cols}`).toBe(true); // two of them share a line and a text
      for (const r of loops(s)) expect(named.filter((l) => labelledRoutes(s, l).includes(r)), r.edge.id).toHaveLength(1);
      for (const l of named) for (const r of labelledRoutes(s, l)) expect(r.edge.text).toBe(l.edge.text);
    }
  });

  it('the menu lists, and a selection lights, only what the label names', async () => {
    const h = open(wf, 200);
    h.a.allRoutes = true;
    h.a.render();
    const s: Scene = h.a.scene;
    const [one, two] = ['0/1', '0/2'].map((t) => loops(s).find((r) => r.label?.text.includes(t))!);
    const at = (r: Route) => toScreen(h.a.view, h.a.layout().graph, r.label!.x + 2, r.label!.y);
    h.click(at(one!));
    expect(h.a.form.id).toBe('ask.retry->b');
    await h.esc();
    h.click(at(two!));
    expect(h.a.mode.items.map((i: { label: string }) => i.label.split('  ')[0])).toEqual(['ask.retry->a', 'ask.retry->c']);

    const p = palette(true);
    const scr = new Screen(s.width + 2, s.height + 2);
    const colour = (r: Route) => (scr as unknown as { back: { sgr: string }[] }).back[r.label!.y * scr.cols + r.label!.x + 2]!.sgr;
    const lit = (selection: string) => {
      scr.clear();
      drawGraph(scr, { ...graphOf(wf as unknown as Raw), selection }, s, { ox: 0, oy: 0 }, p, s.height + 2, { allRoutes: true });
      return [one!, two!].map((r) => colour(r).includes(p.muted));
    };
    expect(lit('a')).toEqual([false, true]);
    expect(lit('b')).toEqual([true, false]);
    expect(lit('c')).toEqual([false, true]);
    expect(lit('ask')).toEqual([true, true]);
  });

  it('lines with names of their own leave an unnamed one of the same output out', () => {
    const three = {
      nodes: [...wf.nodes, { id: 'all', type: 'join' }],
      edges: ['a', 'b', 'c'].flatMap((n) => [{ from: 'start.out', to: n, ...(n === 'c' ? {} : { label: n.toUpperCase() }) }, { from: `${n}.ok`, to: 'all' }]),
    };
    const s = buildScene(graphOf(three as unknown as Raw), { cols: 160 });
    for (const to of ['a', 'b']) expect(labelledRoutes(s, routeOf(s, `start.out->${to}`)).map((r) => r.edge.to)).toEqual([to]);
  });
});

describe('scene size', () => {
  const LONG = {
    nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'shell', cmd: 'true' }],
    edges: [{ from: 'start.out', to: 'w' }, { from: 'w.fail', to: 'w', loop: true, max_traversals: 12, label: 'again until it is right' }],
  };

  it('calm: a loop label longer than its line is whole on screen where the pane has room for it', () => {
    const g = { ...graphOf(LONG as Raw), selection: 'w' };
    for (const cols of [60, 80, 150]) {
      const scr = new Screen(cols, 12);
      const s = buildScene(g, { cols, rows: 12 });
      drawGraph(scr, g, s, { ox: 0, oy: 0 }, palette(true), 12);
      expect(scr.dump()).toContain('again until it is right ↺ 0/12');
    }
  });

  it('a loop label longer than its line can be scrolled into view, whole', () => {
    calm.on = false;
    const wf = LONG;
    for (const g of [graphOf(wf as Raw), graphOf({ ...wf, nodes: wf.nodes.map((n, i) => ({ ...n, ui: { x: 16 + 200 * i, y: 40 } })) } as Raw)]) {
      const s = buildScene(g, { cols: 40 });
      const l = s.routes.find((r) => r.label)!.label!;
      expect(l.x + textWidth(l.text)).toBeLessThanOrEqual(s.width);
      expect(l.y).toBeLessThan(s.height);
      const view: ViewState = { ox: 999, oy: 999, selected: null };
      clampView(view, s, 40, 5);
      const scr = new Screen(40, 5);
      drawGraph(scr, g, s, view, palette(true), 5, { allRoutes: true });
      expect(scr.dump()).toContain('again until it is right');
      expect(scr.dump()).toContain('0/12');
      expect(labelAt(s, l.x + textWidth(l.text) - 1, l.y)?.edge.id).toBe('w.fail->w');
    }
  });
});

describe('a label that is not text', () => {
  it('opens with a diagnostic, and can be put right in the editor', async () => {
    for (const label of [3, true, null, { a: 1 }, ['x']]) {
      const wf = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done', label }] };
      const h = open(wf);
      expect(h.a.scene.routes).toHaveLength(1);
      expect(h.a.scene.routes[0].label).toBeNull();
      const v = h.a.doc.validate();
      expect(v.ok, JSON.stringify(label)).toBe(false);
      expect(v.diagnostics.some((d: { message: string; at?: string }) => /label|string/i.test(`${d.at} ${d.message}`)), JSON.stringify(v.diagnostics)).toBe(true);
      h.a.openEdge('start.out->done');
      const row = h.a.form.view.model.rows().find((r: any) => r.label === 'Label');
      expect([row.items[0].value, row.problem?.level]).toEqual(['', 'error']);
      await h.fill('label', 'go');
      await h.use('apply');
      expect(h.a.scene.routes[0].label.text.trim()).toBe('go');
      expect(h.a.doc.validate().ok).toBe(true);
    }
  });
});
