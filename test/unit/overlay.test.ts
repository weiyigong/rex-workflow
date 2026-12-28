/**
 * M6 graph overlays (DESIGN-M6 §2.3, §8 tests 17–25): output handles in both tiers, the edge index
 * for drop-on-a-line, the link rubber band, and ghost / highlight / target drawing clipped to the
 * graph rect.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import type { Handle, Rect } from '../../src/canvas/interaction.ts';
import { type Box, type Route, boxSize, routeCells } from '../../src/canvas/layout.ts';
import { midRow } from '../../src/canvas/shapes.ts';
import { NO_INSERT, drawEdgeHighlight, drawGhost, drawHandles, drawRubberBand, drawTargetMark, edgeAt, edgeIndex, handleAt, handlesOf, rubberBand } from '../../src/canvas/overlay.ts';
import { type Scene, type ViewState, buildScene, drawGraph, palette } from '../../src/canvas/renderer.ts';
import { screenView, toScreen } from '../../src/canvas/viewport.ts';
import { GATE_NAMES, TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import { WorkflowNodeSchema, edgeId, nodePorts } from '../../src/schema/workflow.ts';
import { type Raw, graphOf } from './helpers/graph.ts';

/** Off: the layout by ranks, for graphs without a way to read them along. */
const calm = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/canvas/flow.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/flow.ts')>();
  return { ...real, flowOf: (g: Parameters<typeof real.flowOf>[0]) => (calm.on ? real.flowOf(g) : null) };
});
afterEach(() => void (calm.on = true));

const p = palette(true);

/** WorkflowDoc.ports, from the schema: main + optional ports; [] for end; ['out'] when a node does not parse. */
function portsOf(wf: Raw): (id: string) => string[] {
  return (id) => {
    const n = wf.nodes.find((x) => x.id === id);
    if (!n) return [];
    const r = WorkflowNodeSchema.safeParse(n);
    if (!r.success) return n.type === 'end' ? [] : ['out'];
    const { main, optional } = nodePorts(r.data);
    return [...main, ...optional];
  };
}

/** WorkflowDoc.create's start → done, plus unconnected agent/shell/gate nodes with default templates. */
const BASIC: Raw = {
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'done', type: 'end', ui: { x: 240, y: 40 } },
    { id: 'agent_1', type: 'agent', agent: 'claude', prompt: 'p', ui: { x: 16, y: 200 } },
    { id: 'shell_1', type: 'shell', cmd: 'true', ui: { x: 200, y: 200 } },
    { id: 'gate_1', type: 'gate', ui: { x: 400, y: 200 } },
  ],
  edges: [{ from: 'start.out', to: 'done' }],
};

/** m3b's `pix` workflow: hub has verdicts a, b (both connected) plus the optional error port. */
const HUB: Raw = {
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'hub', type: 'agent', agent: 'claude', prompt: 'p', verdicts: ['a', 'b'], ui: { x: 200, y: 40 } },
    { id: 'left', type: 'end', ui: { x: 420, y: 20 } },
    { id: 'right', type: 'end', ui: { x: 420, y: 160 } },
  ],
  edges: [
    { from: 'start.out', to: 'hub' },
    { from: 'hub.a', to: 'left' },
    { from: 'hub.b', to: 'right' },
  ],
};

/** A review loop whose exhaustion goes on to `esc`: `rev` has a loop and a `~exhausted` route. */
const LOOPED: Raw = {
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'coder', type: 'agent', agent: 'claude', prompt: 'p', ui: { x: 160, y: 40 } },
    { id: 'rev', type: 'agent', agent: 'claude', prompt: 'p', verdicts: ['ok', 'revise'], ui: { x: 360, y: 40 } },
    { id: 'esc', type: 'gate', ui: { x: 560, y: 160 } },
    { id: 'done', type: 'end', ui: { x: 560, y: 40 } },
  ],
  edges: [
    { from: 'start.out', to: 'coder' },
    { from: 'coder.done', to: 'rev' },
    { from: 'rev.ok', to: 'done' },
    { from: 'rev.revise', to: 'coder', loop: true, max_traversals: 2, on_exhausted: 'esc' },
    { from: 'esc.approved', to: 'done' },
  ],
};

const by = (hs: Handle[], node: string) => hs.filter((h) => h.node === node).map((h) => ({ port: h.port, y: h.y, connected: h.connected }));
const box = (s: Scene, id: string) => s.boxes.get(id)!;
const mid = (b: Box) => b.y + midRow(b);

function variants(): [string, Raw][] {
  const out: [string, Raw][] = [];
  for (const t of TEMPLATE_NAMES) out.push([t, generateWorkflow(t, {}) as unknown as Raw]);
  for (let m = 1; m < 1 << GATE_NAMES.length; m++) {
    const gates = GATE_NAMES.filter((_, i) => m & (1 << i));
    out.push([`team --gates ${gates.join(',')}`, generateWorkflow('team', { gates: [...gates] }) as unknown as Raw]);
  }
  for (const coders of [['claude'], ['claude', 'agy', 'codex']]) out.push([`gated ${coders.length} coders`, generateWorkflow('gated', { coders }) as unknown as Raw]);
  for (const n of [3, 5]) out.push([`lead ${n} helpers`, generateWorkflow('lead', { coders: Array.from({ length: n }, (_, i) => ['claude', 'agy', 'codex'][i % 3]!) }) as unknown as Raw]);
  out.push(['gated.json', JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/templates/gated.json'), 'utf8')) as Raw]);
  out.push(['hub', HUB], ['looped', LOOPED], ['basic', BASIC]);
  return out;
}

/** Draw the graph into a screen the way the editor does: shifted view, graph rect g. */
function paint(wf: Raw, g: Rect, v: ViewState, pixels: boolean, cols = 120, rows = 30): { scr: Screen; scene: Scene; sv: ViewState; hs: Handle[] } {
  const graph = graphOf(wf);
  const scene = buildScene(graph);
  const scr = new Screen(cols, rows);
  const sv = screenView(v, g);
  drawGraph(scr, graph, scene, sv, p, g.y + g.h, { pixels, glyphEdges: new Set() });
  return { scr, scene, sv, hs: handlesOf(scene, portsOf(wf)) };
}

const row = (scr: Screen, y: number) => scr.dump().split('\n')[y] ?? '';
const at = (scr: Screen, x: number, y: number) => scr.get(x, y);

describe('handlesOf', () => {
  it('handlesOf: start→done gives start.out connected on midY; agent/shell/gate unconnected main port on midY, optional port on the other inner row; end has none', () => {
    const scene = buildScene(graphOf(BASIC));
    const hs = handlesOf(scene, portsOf(BASIC));
    const s = box(scene, 'start');
    expect(hs.find((h) => h.node === 'start')).toEqual({ node: 'start', port: 'out', x: s.x + s.w - 1, y: mid(s), connected: true });
    for (const [id, main, opt] of [['agent_1', 'done', 'error'], ['shell_1', 'ok', 'fail'], ['gate_1', 'approved', 'rejected']] as const) {
      const b = box(scene, id);
      expect(b.h).toBe(4);
      expect(by(hs, id)).toEqual([
        { port: main, y: mid(b), connected: false },
        { port: opt, y: b.y + 2, connected: false },
      ]);
      for (const h of hs.filter((x) => x.node === id)) expect(h.x).toBe(b.x + b.w - 1);
    }
    expect(by(hs, 'done')).toEqual([]);
    // Once the main port is connected, its route exits on the same row: the handle does not jump.
    const wired: Raw = { ...BASIC, edges: [...BASIC.edges, { from: 'agent_1.done', to: 'done' }, { from: 'shell_1.ok', to: 'done' }, { from: 'gate_1.approved', to: 'done' }] };
    const s2 = buildScene(graphOf(wired));
    const hs2 = handlesOf(s2, portsOf(wired));
    for (const [id, main] of [['agent_1', 'done'], ['shell_1', 'ok'], ['gate_1', 'approved']] as const) {
      const h = hs2.find((x) => x.node === id && x.port === main)!;
      expect(h.connected).toBe(true);
      expect(h.y).toBe(hs.find((x) => x.node === id && x.port === main)!.y);
    }
  });

  it("handlesOf: connected rows equal routes' first point for every route in the layoutRouting fixtures (routes unchanged)", () => {
    calm.on = false;
    let checked = 0;
    for (const [name, wf] of variants()) {
      const scene = buildScene(graphOf(wf));
      const before = JSON.stringify(scene.routes);
      const hs = handlesOf(scene, portsOf(wf));
      expect(JSON.stringify(scene.routes), name).toBe(before);
      for (const r of scene.routes) {
        if (r.edge.loop || r.edge.id.includes('~')) continue;
        const b = box(scene, r.edge.from);
        const h = hs.find((x) => x.node === r.edge.from && x.port === r.edge.port);
        expect(h, `${name}: ${r.edge.id}`).toEqual({ node: r.edge.from, port: r.edge.port, x: b.x + b.w - 1, y: r.points[0]![1], connected: true });
        checked++;
      }
      // One handle per (node, port); unconnected ones only on free inner rows.
      const keys = hs.map((h) => `${h.node}.${h.port}`);
      expect(new Set(keys).size, name).toBe(keys.length);
      for (const h of hs.filter((x) => !x.connected)) {
        const b = box(scene, h.node);
        expect(h.y, `${name}: ${h.node}.${h.port}`).toBeGreaterThan(b.y);
        expect(h.y).toBeLessThan(b.y + b.h - 1);
        const exits = scene.routes.filter((r) => r.edge.from === h.node && !r.edge.loop).map((r) => r.points[0]![1]);
        expect(exits, `${name}: ${h.node}.${h.port}`).not.toContain(h.y);
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it('calm: every port without a line has one handle, on a free row of its card; one with a line says so itself', () => {
    let [free, wired] = [0, 0];
    for (const [name, wf] of variants()) {
      const scene = buildScene(graphOf(wf), { cols: 200, rows: 60 });
      if (!scene.calm) continue;
      const from = new Set(wf.edges.map((e) => e.from));
      const hs = handlesOf(scene, portsOf(wf), (id, port) => from.has(`${id}.${port}`));
      expect(new Set(hs.map((h) => `${h.node}.${h.port}`)).size, name).toBe(hs.length);
      for (const h of hs) {
        const b = box(scene, h.node);
        expect(h.connected, `${name}: ${h.node}.${h.port}`).toBe(from.has(`${h.node}.${h.port}`));
        expect(h.x).toBe(b.x + b.w - 1);
        if (b.h > 1) expect(h.y > b.y && h.y < b.y + b.h - 1, `${name}: ${h.node}.${h.port}`).toBe(true);
        if (h.connected) wired++;
        else free++;
      }
      for (const n of wf.nodes) if ((scene.boxes.get(n.id)?.h ?? 0) > 1 && !portsOf(wf)(n.id).some((port) => from.has(`${n.id}.${port}`))) expect(hs.some((h) => h.node === n.id), `${name}: ${n.id}`).toBe(true);
    }
    expect(Math.min(free, wired)).toBeGreaterThan(20);
  });

  it('handlesOf: m3b hub (verdicts a,b + error, both connected) → error gets no handle; ~exhausted rows are occupied, never handles', () => {
    const scene = buildScene(graphOf(HUB));
    expect(portsOf(HUB)('hub')).toEqual(['a', 'b', 'error']);
    const hs = handlesOf(scene, portsOf(HUB));
    const hub = box(scene, 'hub');
    expect(by(hs, 'hub')).toEqual([
      { port: 'a', y: hub.y + 1, connected: true },
      { port: 'b', y: hub.y + 2, connected: true },
    ]);
    expect(by(hs, 'left')).toEqual([]);
    expect(by(hs, 'right')).toEqual([]);

    const ls = buildScene(graphOf(LOOPED));
    const lh = handlesOf(ls, portsOf(LOOPED));
    const ex = ls.routes.find((r) => r.edge.id.includes('~exhausted'))!;
    expect(ex.edge.from).toBe('rev');
    const rev = box(ls, 'rev');
    const exRow = ex.points[0]![1];
    // rev: ok connected; the exhaustion route takes a row; revise (loop only) and error share what is left.
    expect(lh.filter((h) => h.node === 'rev').every((h) => !h.port.startsWith('after') && !h.port.includes('~'))).toBe(true);
    expect(lh.filter((h) => h.node === 'rev' && h.y === exRow)).toEqual([]);
    const ok = lh.find((h) => h.node === 'rev' && h.port === 'ok')!;
    expect(ok.connected).toBe(true);
    const inner = [rev.y + 1, rev.y + 2];
    const free = inner.filter((y) => y !== exRow && y !== ok.y);
    expect(lh.filter((h) => h.node === 'rev' && !h.connected).map((h) => h.y)).toEqual(free);
  });
});

describe('handleAt', () => {
  it('handleAt: connected hit cells x..x+1, unconnected x..x+2', () => {
    const scene = buildScene(graphOf(BASIC));
    const hs = handlesOf(scene, portsOf(BASIC));
    const c = hs.find((h) => h.node === 'start')!;
    expect(handleAt(hs, c.x - 1, c.y)).toBeNull();
    expect(handleAt(hs, c.x, c.y)).toBe(c);
    expect(handleAt(hs, c.x + 1, c.y)).toBe(c);
    expect(handleAt(hs, c.x + 2, c.y)).toBeNull();
    expect(handleAt(hs, c.x, c.y - 1)).toBeNull();
    const u = hs.find((h) => h.node === 'agent_1' && h.port === 'done')!;
    expect(handleAt(hs, u.x - 1, u.y)).toBeNull();
    for (const dx of [0, 1, 2]) expect(handleAt(hs, u.x + dx, u.y)).toBe(u);
    expect(handleAt(hs, u.x + 3, u.y)).toBeNull();
    const e = hs.find((h) => h.node === 'agent_1' && h.port === 'error')!;
    expect(handleAt(hs, e.x + 2, e.y)).toBe(e);
  });

  it('handlesOf/handleAt: a free port whose ─● cells hold a box or a line is blocked and hit on its border only', () => {
    // b sits flush right of a's title row: a.ok (which leaves there) has no room for ─●.
    const tight: Raw = { nodes: [{ id: 'a', type: 'shell', cmd: 'true', ui: { x: 80, y: 80 } }, { id: 'b', type: 'end', ui: { x: 168, y: 80 } }], edges: [] };
    const scene = buildScene(graphOf(tight));
    const hs = handlesOf(scene, portsOf(tight));
    const ok = hs.find((h) => h.port === 'ok')!;
    const fail = hs.find((h) => h.port === 'fail')!;
    expect(ok.blocked).toBe(true);
    expect(fail.blocked).toBeUndefined();
    expect(handleAt(hs, ok.x, ok.y)).toBe(ok);
    expect(handleAt(hs, ok.x + 1, ok.y)).toBeNull(); // b's border: pressing it is b, not a hidden port
    for (const dx of [0, 1, 2]) expect(handleAt(hs, fail.x + dx, fail.y)).toBe(fail);
    // Rows stay as the contract places them: the first free port on the title row.
    expect(ok.y).toBe(mid(box(scene, 'a')));
  });
});

describe('drawHandles', () => {
  const g: Rect = { x: 13, y: 1, w: 100, h: 25 };
  const v: ViewState = { ox: 0, oy: 0, selected: null };

  it('drawHandles cells: ├─● for unconnected, nothing on a connected one, whose line says it; never overwrites a non-blank cell (a blocked one is ● on the border)', () => {
    const { scr, scene, sv, hs } = paint(BASIC, g, v, false);
    const scrOf = (h: Handle) => toScreen(v, g, h.x, h.y);
    const agentErr = hs.find((h) => h.node === 'agent_1' && h.port === 'error')!;
    const blocked = scrOf(agentErr);
    scr.put(blocked.x + 2, blocked.y, 'X');
    drawHandles(scr, p, hs, sv, g, { pixels: false, selected: null, scene });

    const start = scrOf(hs.find((h) => h.node === 'start')!);
    expect(at(scr, start.x, start.y)).toBe('○');
    expect(at(scr, start.x + 1, start.y)).toBe('─'); // the route itself, untouched
    for (const [id, port] of [['agent_1', 'done'], ['shell_1', 'ok'], ['shell_1', 'fail'], ['gate_1', 'approved'], ['gate_1', 'rejected']] as const) {
      const s = scrOf(hs.find((h) => h.node === id && h.port === port)!);
      expect(row(scr, s.y).slice(s.x, s.x + 3), `${id}.${port}`).toBe('├─●');
    }
    // The blocked handle draws no ─● over the X (nor a dangling ─): its ● goes on the border, so it
    // never reads as a connected exit (├).
    expect(at(scr, blocked.x, blocked.y)).toBe('●');
    expect(at(scr, blocked.x + 1, blocked.y)).toBe(' ');
    expect(at(scr, blocked.x + 2, blocked.y)).toBe('X');
    // Unselected: no port names.
    expect(scr.dump()).not.toMatch(/● (done|ok|fail|approved|rejected)/);
    // Corners are never replaced and nothing rounded or tee-like appears outside handle rows.
    const sb = box(scene, 'shell_1');
    const tr = toScreen(v, g, sb.x + sb.w - 1, sb.y);
    expect(at(scr, tr.x, tr.y)).toBe('╮');
  });

  it('drawHandles cells: the selected node shows port names on blank cells; ─● never lands inside another box; clipped to g', () => {
    const { scr, scene, sv, hs } = paint(BASIC, g, v, false);
    drawHandles(scr, p, hs, sv, g, { pixels: false, selected: 'agent_1', scene });
    const d = toScreen(v, g, hs.find((h) => h.node === 'agent_1' && h.port === 'done')!.x, hs.find((h) => h.node === 'agent_1' && h.port === 'done')!.y);
    expect(row(scr, d.y).slice(d.x, d.x + 8)).toBe('├─● done');
    expect(row(scr, d.y + 1).slice(d.x, d.x + 9)).toBe('├─● error');

    // A box flush against the handle's right: in the pixel tier its border cells are blank, but
    // they are inside a box, so no ● lands there; in cells its border is simply not blank.
    const tight: Raw = { nodes: [{ id: 'a', type: 'shell', cmd: 'true', ui: { x: 80, y: 80 } }, { id: 'b', type: 'end', ui: { x: 168, y: 80 } }], edges: [] };
    for (const pixels of [true, false]) {
      const t = paint(tight, g, v, pixels);
      const a = box(t.scene, 'a');
      const b = box(t.scene, 'b');
      expect(b.x).toBe(a.x + a.w);
      expect(mid(a)).toBe(b.y);
      drawHandles(t.scr, p, t.hs, t.sv, g, { pixels, selected: 'a', scene: t.scene });
      const ok = toScreen(v, g, a.x + a.w - 1, mid(a));
      expect(t.hs.find((h) => h.node === 'a' && h.port === 'ok')!.blocked).toBe(true);
      expect(at(t.scr, ok.x, ok.y)).toBe('●'); // on the border: no room right of it
      expect(at(t.scr, ok.x + 1, ok.y)).toBe('◎');
      expect([...row(t.scr, ok.y)].filter((c) => c === '●')).toHaveLength(1);
      expect(row(t.scr, ok.y)).not.toContain('ok');
      // fail (row below, clear of b) still gets its handle.
      expect(row(t.scr, ok.y + 1)).toContain('● fail');
    }

    // Clipped: a graph rect that ends before the handle rows draws nothing there.
    const small: Rect = { x: 13, y: 1, w: 100, h: 5 };
    const c = paint(BASIC, small, v, false);
    const before = c.scr.dump();
    drawHandles(c.scr, p, c.hs.filter((h) => h.node !== 'start'), c.sv, small, { pixels: false, selected: null, scene: c.scene });
    expect(c.scr.dump()).toBe(before);
    // Clipped on x: a rect that stops at the border column draws the tee but no ─●.
    const narrow: Rect = { x: 13, y: 1, w: box(c.scene, 'agent_1').x + box(c.scene, 'agent_1').w, h: 25 };
    const n = paint(BASIC, narrow, v, false);
    drawHandles(n.scr, p, n.hs, n.sv, narrow, { pixels: false, selected: null, scene: n.scene });
    const ab = box(n.scene, 'agent_1');
    const tee = toScreen(v, narrow, ab.x + ab.w - 1, mid(ab));
    expect(tee.x).toBe(narrow.x + narrow.w - 1);
    expect(n.scr.get(tee.x, tee.y)).toBe('├');
    expect(n.scr.get(tee.x + 1, tee.y)).toBe(' ');
    expect(n.scr.dump()).not.toContain('●');
  });

  it.each(['cells', 'pixels'])('a handle keeps clear of the title it stands beside, in every template and at every width (%s)', (tier) => {
    const pixels = tier === 'pixels';
    let near = 0;
    for (const [name, wf] of variants()) for (const cols of [80, 120, 213, 400]) {
      const graph = graphOf(wf);
      const scene = buildScene(graph, { cols });
      const all: Rect = { x: 0, y: 0, w: scene.width + 5, h: scene.height + 5 };
      const scr = new Screen(all.w, all.h);
      drawGraph(scr, graph, scene, v, p, all.h, { pixels });
      const hs = handlesOf(scene, portsOf(wf));
      drawHandles(scr, p, hs, v, all, { pixels, selected: null, scene });
      for (const h of hs) {
        const b = box(scene, h.node);
        if (h.connected || b.type === 'gate') continue;
        if (scr.get(h.x, h.y) === '●') expect(scr.get(h.x - 1, h.y), `${name} at ${cols}: ${h.node}.${h.port}`).toBe(' ');
        if (!h.near) continue;
        near++;
        expect(scr.get(h.x + 1, h.y), `${name} at ${cols}: ${h.node}.${h.port}`).toBe('●');
        expect(handleAt(hs, h.x + 1, h.y)).toBe(h);
        expect(handleAt(hs, h.x + 2, h.y)).not.toBe(h); // the line that passes there
      }
    }
    expect(near).toBeGreaterThan(0);
  });

  it('the handle of resolve_conflicts in gated is a cell away from its title (17-gated)', () => {
    const wf = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/templates/gated.json'), 'utf8')) as Raw;
    const graph = graphOf(wf);
    const scene = buildScene(graph, { cols: 213 });
    expect(scene.mode).toBe('calm');
    const all: Rect = { x: 0, y: 0, w: scene.width + 5, h: scene.height + 5 };
    const line = (pixels: boolean) => {
      const scr = new Screen(all.w, all.h);
      drawGraph(scr, graph, scene, v, p, all.h, { pixels });
      drawHandles(scr, p, handlesOf(scene, portsOf(wf)), v, all, { pixels, selected: null, scene });
      return row(scr, box(scene, 'resolve_conflicts').y + 1);
    };
    expect(line(false)).toContain('◉ resolve_conflicts ├─●');
    expect(line(true)).toContain('◉ resolve_conflicts  ●');
  });

  it.each(['cells', 'pixels'])('the names of its ports keep off every line, whichever step is selected (%s)', (tier) => {
    const pixels = tier === 'pixels';
    const gated = variants().find(([name]) => name === 'gated.json')!;
    let names = 0;
    for (const [name, wf] of [gated, ...variants().filter(([n]) => TEMPLATE_NAMES.includes(n as never))]) for (const cols of [80, 213]) {
      const graph = graphOf(wf);
      const scene = buildScene(graph, { cols });
      const all: Rect = { x: 0, y: 0, w: scene.width + 20, h: scene.height + 5 };
      const lines = new Set(scene.routes.flatMap((r) => [...routeCells(r.points), [r.head.x, r.head.y]]).map(String));
      const hs = handlesOf(scene, portsOf(wf));
      for (const selected of scene.boxes.keys()) {
        const scr = new Screen(all.w, all.h);
        drawGraph(scr, { ...graph, selection: selected }, scene, v, p, all.h, { pixels });
        const before = scr.dump().split('\n').map((l) => [...l]);
        drawHandles(scr, p, hs, v, all, { pixels, selected, scene });
        scr.dump().split('\n').forEach((l, y) => [...l].forEach((ch, x) => {
          if (ch === (before[y]?.[x] ?? ' ') || !/\w/.test(ch)) return;
          names++;
          expect(lines.has(`${x},${y}`), `${name} at ${cols}, ${selected}: ${ch} at ${x},${y}`).toBe(false);
        }));
      }
    }
    expect(names).toBeGreaterThan(0);
  });

  it('drawHandles pixels: only ● at x+w, no ─ │', () => {
    for (const wf of [BASIC, HUB, LOOPED]) {
      const { scr, scene, sv, hs } = paint(wf, g, v, true);
      const before = scr.dump();
      drawHandles(scr, p, hs, sv, g, { pixels: true, selected: null, scene });
      const after = scr.dump();
      expect(after).not.toMatch(/[─│╭╮╰╯├╟]/);
      // Every change is a ● at x+w of an unconnected handle, and
      // connected handles draw nothing.
      const changed: string[] = [];
      const b = before.split('\n');
      after.split('\n').forEach((l, y) => [...l].forEach((ch, x) => ch !== ([...(b[y] ?? '')][x] ?? ' ') && changed.push(`${x},${y},${ch}`)));
      const want = hs.filter((h) => !h.connected).map((h) => toScreen(v, g, h.x + (h.blocked ? 0 : 1), h.y)).map((s) => `${s.x},${s.y},●`);
      expect(changed.sort()).toEqual(want.sort());
    }
    // Selected: the port name follows the dot, still no line glyphs.
    const { scr, scene, sv, hs } = paint(BASIC, g, v, true);
    drawHandles(scr, p, hs, sv, g, { pixels: true, selected: 'shell_1', scene });
    const h = hs.find((x) => x.node === 'shell_1' && x.port === 'fail')!;
    const s = toScreen(v, g, h.x, h.y);
    expect(row(scr, s.y).slice(s.x + 1, s.x + 7)).toBe('● fail');
    expect(scr.dump()).not.toMatch(/[─│]/);
  });
});

describe('edge index', () => {
  it('edgeIndex/edgeAt: exact route cell, head cell, neighbour tolerance, ~exhausted skipped, exclude honoured', () => {
    const scene = buildScene(graphOf(BASIC));
    const idx = edgeIndex(scene);
    const r = scene.routes.find((x) => x.edge.id === 'start.out->done')!;
    for (const [x, y] of routeCells(r.points)) expect(idx.get(`${x},${y}`)).toBe('start.out->done');
    expect(idx.get(`${r.head.x},${r.head.y}`)).toBe('start.out->done');
    const [mx, my] = routeCells(r.points)[3]!;
    expect(edgeAt(idx, mx, my)).toBe('start.out->done');
    expect(edgeAt(idx, mx, my + 1)).toBe('start.out->done'); // one row below: tolerated
    expect(edgeAt(idx, mx, my - 1)).toBe('start.out->done');
    expect(edgeAt(idx, mx, my + 2)).toBeNull();
    expect(edgeAt(idx, mx, my, (e) => e === 'start.out->done')).toBeNull();

    // Loop and ~exhausted routes hold their cells as NO_INSERT; a shared cell names the forward edge.
    const ls = buildScene(graphOf(LOOPED));
    const li = edgeIndex(ls);
    expect([...li.values()].some((id) => id.includes('~'))).toBe(false);
    expect(new Set(li.values())).toEqual(new Set([...LOOPED.edges.filter((e) => !e.loop).map((e) => edgeId(e)), NO_INSERT]));

    // Neighbour order N, E, S, W, NE, SE, SW, NW; the exact cell first.
    const m = new Map([['5,4', 'n'], ['6,5', 'e'], ['5,6', 's'], ['4,5', 'w'], ['6,4', 'ne'], ['6,6', 'se'], ['4,6', 'sw'], ['4,4', 'nw']]);
    const order: string[] = [];
    const skip = new Set<string>();
    for (;;) {
      const id = edgeAt(m, 5, 5, (e) => skip.has(e));
      if (!id) break;
      order.push(id);
      skip.add(id);
    }
    expect(order).toEqual(['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']);
    m.set('5,5', 'here');
    expect(edgeAt(m, 5, 5)).toBe('here');

    // A forward edge and a loop sharing a cell: the forward edge keeps it.
    const fwd: Route = { edge: { id: 'a.x->b', from: 'a', port: 'x', to: 'b', loop: false }, style: 'solid', points: [[10, 5], [20, 5]], head: { x: 20, y: 5, ch: '▶' }, label: null };
    const loop: Route = { edge: { id: 'b.y->a', from: 'b', port: 'y', to: 'a', loop: true }, style: 'dashed', points: [[15, 9], [15, 5], [15, 2]], head: { x: 15, y: 2, ch: '▲' }, label: null };
    const shared = edgeIndex({ boxes: new Map(), routes: [loop, fwd], width: 30, height: 10 });
    expect(shared.get('15,5')).toBe('a.x->b');
    expect(shared.get('15,8')).toBe(NO_INSERT);
    // Right on the loop: null, never the forward edge a row away; next to it, the forward edge.
    expect(edgeAt(shared, 15, 6)).toBeNull();
    expect(edgeAt(shared, 14, 6)).toBe('a.x->b');
  });
});

describe('rubber band', () => {
  const ALLOWED = /^[╌╎┐┘└┌◆✕]$/;
  const check = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const cells = rubberBand(a, b);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.at(-1)).toEqual({ x: b.x, y: b.y, ch: '◆' });
    for (const c of cells) expect(c.ch).toMatch(ALLOWED);
    expect(cells.some((c) => c.x === a.x && c.y === a.y)).toBe(a.x === b.x && a.y === b.y);
    // A connected 4-neighbour path starting next to a, no cell twice.
    let prev = a;
    for (const c of cells) {
      if (!(a.x === b.x && a.y === b.y)) expect(Math.abs(c.x - prev.x) + Math.abs(c.y - prev.y)).toBe(1);
      prev = c;
    }
    expect(new Set(cells.map((c) => `${c.x},${c.y}`)).size).toBe(cells.length);
    return cells;
  };
  const str = (cells: { x: number; y: number; ch: string }[]) => cells.map((c) => `${c.x},${c.y}${c.ch}`).join(' ');

  it('rubberBand: 4 quadrants, straight, zero-length; glyphs only ╌╎┐┘└┌◆✕, never ╭╮╰╯', () => {
    const a = { x: 10, y: 10 };
    // SE: right to mx = 15, down, right.
    expect(str(check(a, { x: 20, y: 13 }))).toBe('11,10╌ 12,10╌ 13,10╌ 14,10╌ 15,10┐ 15,11╎ 15,12╎ 15,13└ 16,13╌ 17,13╌ 18,13╌ 19,13╌ 20,13◆');
    // NE.
    expect(str(check(a, { x: 20, y: 8 }))).toBe('11,10╌ 12,10╌ 13,10╌ 14,10╌ 15,10┘ 15,9╎ 15,8┌ 16,8╌ 17,8╌ 18,8╌ 19,8╌ 20,8◆');
    // SW: one cell out to the right first (mx = a.x + 1), then down, then left.
    expect(str(check(a, { x: 7, y: 12 }))).toBe('11,10┐ 11,11╎ 11,12┘ 10,12╌ 9,12╌ 8,12╌ 7,12◆');
    // NW.
    expect(str(check(a, { x: 7, y: 8 }))).toBe('11,10┘ 11,9╎ 11,8┐ 10,8╌ 9,8╌ 8,8╌ 7,8◆');
    // Straight right, straight down / up (out one cell and back).
    expect(str(check(a, { x: 14, y: 10 }))).toBe('11,10╌ 12,10╌ 13,10╌ 14,10◆');
    expect(str(check(a, { x: 11, y: 10 }))).toBe('11,10◆');
    expect(str(check(a, { x: 10, y: 12 }))).toBe('11,10┐ 11,11╎ 11,12┘ 10,12◆');
    expect(str(check(a, { x: 10, y: 8 }))).toBe('11,10┘ 11,9╎ 11,8┐ 10,8◆');
    expect(str(check(a, { x: 11, y: 13 }))).toBe('11,10┐ 11,11╎ 11,12╎ 11,13◆');
    // Straight left on its own row: drops a row rather than retracing itself.
    expect(str(check(a, { x: 7, y: 10 }))).toBe('11,10┐ 11,11┘ 10,11╌ 9,11╌ 8,11╌ 7,11└ 7,10◆');
    // Zero length.
    expect(check(a, a)).toEqual([{ x: 10, y: 10, ch: '◆' }]);
    // Fuzz: every direction and distance stays in the glyph set.
    for (let dx = -6; dx <= 6; dx++) for (let dy = -4; dy <= 4; dy++) check(a, { x: a.x + dx, y: a.y + dy });
  });

  it('drawRubberBand: ◆ when ok, ✕ when not; clipped to g; box cells skipped (not the end cell)', () => {
    const scr = new Screen(40, 20);
    const g: Rect = { x: 5, y: 2, w: 20, h: 10 };
    const cells = rubberBand({ x: 6, y: 3 }, { x: 30, y: 8 }); // runs past g's right edge
    drawRubberBand(scr, p, cells, g, true);
    expect(scr.dump()).not.toContain('◆'); // the end cell is outside g
    for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) if (scr.get(x, y) !== ' ') expect(x >= 5 && x < 25 && y >= 2 && y < 12).toBe(true);
    expect(scr.get(7, 3)).toBe('╌');

    const s2 = new Screen(40, 20);
    const ok = rubberBand({ x: 6, y: 3 }, { x: 16, y: 8 });
    drawRubberBand(s2, p, ok, g, true);
    expect(s2.get(16, 8)).toBe('◆');
    drawRubberBand(s2, p, ok, g, false);
    expect(s2.get(16, 8)).toBe('✕');

    // A box over part of the band (scene = screen with a zero view): its cells are skipped, the end is not.
    const s3 = new Screen(40, 20);
    const scene: Scene = { boxes: new Map([['t', { id: 't', x: 14, y: 6, w: 6, h: 4 }], ['m', { id: 'm', x: 8, y: 2, w: 2, h: 2 }]]), routes: [], width: 40, height: 20 };
    drawRubberBand(s3, p, ok, g, true, { scene, sv: { ox: 0, oy: 0, selected: null } });
    expect(s3.get(8, 3)).toBe(' ');
    expect(s3.get(9, 3)).toBe(' ');
    expect(s3.get(7, 3)).toBe('╌');
    expect(s3.get(16, 8)).toBe('◆');
    expect(s3.get(15, 8)).toBe(' ');
  });
});

describe('ghost / highlight / target mark', () => {
  const filled = () => {
    const scr = new Screen(60, 20);
    scr.fill(0, 0, 60, 20, '.');
    return scr;
  };
  const outsideUnchanged = (scr: Screen, g: Rect) => {
    for (let y = 0; y < 20; y++) for (let x = 0; x < 60; x++) if (!(x >= g.x && x < g.x + g.w && y >= g.y && y < g.y + g.h)) expect(scr.get(x, y), `${x},${y}`).toBe('.');
  };

  it('drawGhost / drawEdgeHighlight / drawTargetMark clip to the graph rect', () => {
    const g: Rect = { x: 10, y: 3, w: 30, h: 10 };

    // Ghost fully inside: dashed outline of boxSize, title, interior untouched.
    const s1 = filled();
    const size = boxSize({ id: '', type: 'agent', label: 'agent' });
    drawGhost(s1, p, 'agent', 'agent', { x: 12, y: 4 }, g, true);
    expect(row(s1, 4).slice(12, 12 + size.w)).toBe(`┌${'┄'.repeat(size.w - 2)}┐`);
    expect(row(s1, 4 + size.h - 1).slice(12, 12 + size.w)).toBe(`└${'┄'.repeat(size.w - 2)}┘`);
    expect(row(s1, 5).slice(12, 12 + size.w)).toBe(`┆.◉ agent${'.'.repeat(size.w - 10)}┆`);
    expect(row(s1, 6).slice(12, 12 + size.w)).toBe(`┆${'.'.repeat(size.w - 2)}┆`);
    expect(s1.dump()).not.toMatch(/[╭╮╰╯]/);
    outsideUnchanged(s1, g);
    // Ghost straddling every edge of g: nothing outside it.
    for (const pos of [{ x: 3, y: 1 }, { x: 33, y: 10 }, { x: 25, y: 0 }, { x: 0, y: 11 }]) {
      const s = filled();
      drawGhost(s, p, 'shell', 'shell', pos, g, false);
      outsideUnchanged(s, g);
    }

    // Edge highlight: the route redrawn by id with ✚ nearest the cursor; clipped.
    const r: Route = { edge: { id: 'a.out->b', from: 'a', port: 'out', to: 'b', loop: false }, style: 'solid', points: [[2, 5], [20, 5], [20, 15], [50, 15]], head: { x: 50, y: 15, ch: '▶' }, label: null };
    const scene: Scene = { boxes: new Map([['b', { id: 'b', x: 51, y: 13, w: 14, h: 4 }]]), routes: [r], width: 70, height: 20 };
    const v: ViewState = { ox: 0, oy: 0, selected: null };
    const sv = screenView(v, g);
    const s2 = filled();
    drawEdgeHighlight(s2, p, scene, sv, g, 'a.out->b', toScreen(v, g, 12, 6));
    outsideUnchanged(s2, g);
    const h = toScreen(v, g, 12, 5);
    expect(s2.get(h.x, h.y)).toBe('✚');
    const c = toScreen(v, g, 20, 5);
    expect(s2.get(c.x, c.y)).toBe('╮');
    const l = toScreen(v, g, 5, 5);
    expect(s2.get(l.x, l.y)).toBe('─');
    // An unknown id draws nothing.
    const s3 = filled();
    drawEdgeHighlight(s3, p, scene, sv, g, 'nope', { x: 12, y: 5 });
    expect(s3.dump()).toBe(filled().dump());

    // Target mark: ▸ / ✕ left of the title row; nothing when that cell is outside g.
    const tscene: Scene = { boxes: new Map([['t', { id: 't', x: 8, y: 2, w: 14, h: 4 }], ['far', { id: 'far', x: 40, y: 2, w: 14, h: 4 }]]), routes: [], width: 60, height: 20 };
    const s4 = filled();
    drawTargetMark(s4, p, tscene, sv, g, 't', true);
    const m = toScreen(v, g, 7, 3);
    expect(s4.get(m.x, m.y)).toBe('▸');
    drawTargetMark(s4, p, tscene, sv, g, 't', false);
    expect(s4.get(m.x, m.y)).toBe('✕');
    drawTargetMark(s4, p, tscene, sv, g, 'far', true);
    drawTargetMark(s4, p, tscene, sv, g, 'missing', true);
    outsideUnchanged(s4, g);
    expect(s4.dump().match(/[▸✕]/g)).toEqual(['✕']);
  });
});
