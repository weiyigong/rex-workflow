/** Phase 3b.3: one shape geometry for cells, pixels, the router and the mouse; identity apart from state. */
import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { type Scene, accentOf, buildScene, drawGraph, hitTest, palette, statusStyle } from '../../src/canvas/renderer.ts';
import { type Box, type ShapeBox, anchorPx, bottomSpan, boxSize, exitLead, figureSpan, hits, midRow, outlineGlyphs, outlinePx, portRows, sdOutline, shapeOf, textSpots } from '../../src/canvas/shapes.ts';
import { type GraphViewModel, graphOfRun } from '../../src/canvas/graphModel.ts';
import type { NodeView } from '../../src/schema/ipc.ts';

const TYPES = ['start', 'end', 'agent', 'shell', 'gate', 'join', 'report', 'wait'];
const CELLS = [{ w: 8, h: 16 }, { w: 16, h: 32 }, { w: 9, h: 21 }, { w: 14, h: 28 }];
const box = (type: string, label = type, ports = 1): ShapeBox => ({ type, ...boxSize({ type, label }, { above: 0, below: ports - 1 }) });
const all = TYPES.flatMap((t) => [box(t), box(t, 'a rather long label here'), ...(t === 'gate' || t === 'agent' ? [box(t, t, 3), box(t, t, 5)] : [])]);
const name = (b: ShapeBox) => `${b.type} ${b.w}x${b.h}`;

const node = (id: string, type: string, status: string, o: Partial<NodeView> = {}): NodeView => ({ id, type, status, iter: 1, label: id, ...o }) as NodeView;
const edge = (from: string, port: string, to: string, loop = false) => ({ id: `${from}.${port}->${to}`, from, port, to, loop, max: loop ? 3 : null, traversals: 0, on_exhausted: null });
const NODES = [
  node('start', 'start', 'done'), node('plan', 'agent', 'working', { provider: 'claude' }), node('check', 'shell', 'fail'), node('sign', 'gate', 'waiting on you'),
  node('meet', 'join', 'queued'), node('write', 'report', 'not reached'), node('done', 'end', 'not reached'),
];
const EDGES = [edge('start', 'out', 'plan'), edge('plan', 'done', 'check'), edge('check', 'ok', 'sign'), edge('sign', 'approved', 'meet'), edge('sign', 'rejected', 'plan', true), edge('meet', 'out', 'write'), edge('write', 'out', 'done')];
const graphFrom = (nodes = NODES) => graphOfRun({ nodes, edges: EDGES });
const draw = (graph: GraphViewModel, scene: Scene, dark = true, pixels = false) => {
  const scr = new Screen(200, 16);
  drawGraph(scr, graph, scene, { ox: 0, oy: 0 }, palette(dark), 16, { pixels });
  return scr;
};

describe('shape geometry', () => {
  it('each type has its shape', () => {
    expect(TYPES.map(shapeOf)).toEqual(['circle', 'double-circle', 'card', 'chamfer', 'diamond', 'hexagon', 'document', 'pill']);
    expect(shapeOf(undefined)).toBe('card');
  });

  it('text never touches the outline: every text cell is inside the box and off the glyphs of its row', () => {
    for (const b of all) {
      const glyphs = outlineGlyphs(b);
      for (const [role, s] of Object.entries(textSpots(b))) {
        expect(s.w, `${name(b)} ${role}`).toBeGreaterThan(0);
        expect(s.x >= 0 && s.x + s.w <= b.w && s.y >= 0 && s.y < b.h, `${name(b)} ${role}`).toBe(true);
        for (const g of glyphs) expect(g.y === s.y && g.x >= s.x && g.x < s.x + s.w, `${name(b)} ${role} on ${g.ch}`).toBe(false);
      }
    }
  });

  it('in pixels too: the outline keeps clear of the text', () => {
    for (const cell of CELLS) for (const b of all) {
      const o = outlinePx(b, cell, cell.h / 16);
      for (const [role, s] of Object.entries(textSpots(b))) {
        // The middle half of the row, where glyphs have their ink.
        for (let x = s.x * cell.w + 1; x < (s.x + s.w) * cell.w - cell.w; x += 2)
          for (const y of [s.y + 0.3, s.y + 0.5, s.y + 0.7]) expect(Math.abs(sdOutline(o, x, y * cell.h)), `${name(b)} ${role} at ${x}`).toBeGreaterThan(0.6);
      }
    }
  });

  it('cells and pixels agree: each anchor is on the pixel outline, within a cell of the glyph that shows it', () => {
    for (const cell of CELLS) for (const b of all) {
      const s = cell.h / 16;
      const o = outlinePx(b, cell, s);
      const slack = b.h > 8 ? 1.7 : 1.4; // the steeper sides of a gate with many exits step a little further
      for (const row of [midRow(b), ...portRows(b)]) {
        const span = figureSpan(b, row)!;
        const l = anchorPx(b, cell, s, 'left', row);
        const r = anchorPx(b, cell, s, 'right', row);
        for (const x of [l, r]) expect(Math.abs(sdOutline(o, x, (row + 0.5) * cell.h)), `${name(b)} row ${row}`).toBeLessThan(0.1);
        expect(l / cell.w - span[0]).toBeGreaterThanOrEqual(0);
        expect(l / cell.w - span[0]).toBeLessThan(slack);
        expect(span[1] + 1 - r / cell.w).toBeGreaterThanOrEqual(0);
        expect(span[1] + 1 - r / cell.w).toBeLessThan(slack);
      }
      if (['start', 'end'].includes(b.type!)) continue; // no loop line ever attaches there
      for (const n of [1, 2]) for (const x of bottomSpan(b, n)) expect(Math.abs(sdOutline(o, (x + 0.5) * cell.w, anchorPx(b, cell, s, 'bottom', x))), `${name(b)} col ${x}`).toBeLessThan(0.1);
    }
  });

  it('circles are round and diamonds symmetric at any cell aspect', () => {
    for (const cell of CELLS) {
      const c = outlinePx(box('start'), cell, 1);
      expect(c.kind).toBe('circle');
      const g = box('gate');
      const d = outlinePx(g, cell, 1);
      for (const [dx, dy] of [[5, 3], [2, 7]] as const) {
        const at = (x: number, y: number) => sdOutline(d, 2 * cell.w + x, (g.h * cell.h) / 2 + y);
        expect(at(dx, dy)).toBeCloseTo(at(-dx, dy));
        expect(at(dx, dy)).toBeCloseTo(at(dx, -dy));
      }
    }
  });

  it('the mouse hits the figure and its text, not the empty corners', () => {
    const start = box('start', 'a longer start');
    expect(hits(start, 0, 0)).toBe(false); // left of the circle
    expect(hits(start, 0, 3)).toBe(true); // its label
    expect(hits(start, start.w - 1, 1)).toBe(true);
    const gate = box('gate');
    expect(hits(gate, 0, 0)).toBe(false);
    expect(hits(gate, 1, 0)).toBe(true);
    expect(hits(gate, 0, 1)).toBe(true);
    expect(hits(gate, gate.w - 1, 0)).toBe(true);
    for (const b of all) for (const s of Object.values(textSpots(b))) expect(hits(b, s.x, s.y), name(b)).toBe(true);
    for (const b of all) expect(hits(b, b.w, 1) || hits(b, -1, 1) || hits(b, 1, b.h), name(b)).toBe(false);
  });

  it('only a gate has room between its figure and its exit', () => {
    for (const b of all) if (b.type !== 'end') for (const row of portRows(b)) expect(exitLead(b, row), name(b)).toEqual(b.type === 'gate' ? [4, b.w - 1] : null);
  });
});

describe('cells renderer', () => {
  const graph = graphFrom();
  const scene = buildScene(graph, { cols: 200 });
  const boxOf = (id: string): Box => scene.boxes.get(id)!;

  it('draws each shape, with lines meeting it', () => {
    const lines = draw(graph, scene).dump().split('\n').map((l) => l.trimEnd());
    const at = (id: string) => {
      const b = boxOf(id);
      return lines.slice(b.y, b.y + b.h).map((l) => [...l.padEnd(200)].slice(b.x, b.x + b.w).join('').trimEnd());
    };
    expect(at('start')).toEqual(['╭───╮', '│ ▶ │', '╰───╯', 'start']);
    expect(at('done')).toEqual(['╭═══╮', '║ ■ ║', '╰═══╯', 'done']);
    expect(at('check')).toEqual(['╱────────────╲', '│ >_ check   │', '│ ✗ fail     │', '╲────────────╱']);
    expect(at('sign')).toEqual([' ╱╲  sign', '╱  ╲', '╲  ╱─── Approved', ' ╲╱  ◆ your call']);
    expect(at('meet')).toEqual([' ╭──────╮', '< … meet >', ' ╰──────╯']);
    expect(at('write')).toEqual(['┌───────────┬╲', '│ ≡ write   └┤', '│ · not yet  │', '└────────────┘']);
  });

  it('a node keeps its colour whatever it is doing; its badge names the state in words or an icon', () => {
    for (const dark of [true, false]) {
      const p = palette(dark);
      const statuses = ['not reached', 'queued', 'working', 'needs you', 'waiting on you', 'quiet', 'done', 'fail', 'error', 'cancelled'];
      for (const n of NODES) expect(new Set(statuses.map((status) => accentOf(graphFrom([{ ...n, status }]).nodes[0]!, p))).size).toBe(1);
      const badges = statuses.map((status) => statusStyle({ ...NODES[1]!, status }, p).badge);
      expect(new Set(badges).size).toBe(statuses.length);
      expect(new Set(badges.map((b) => b.split(' ')[0])).size).toBeGreaterThanOrEqual(8);
      // Every type and provider is told apart by colour as well as by shape.
      expect(new Set([...Object.values(p.type), ...Object.values(p.provider)]).size).toBe(Object.keys(p.type).length + 3);
    }
    expect(accentOf({ kind: 'agent', provider: 'claude' }, palette(true))).toBe('38;2;217;119;87');
    expect(accentOf({ kind: 'agent', provider: 'codex' }, palette(true))).toBe('38;2;86;139;216');
    expect(accentOf({ kind: 'agent', provider: 'agy' }, palette(true))).toBe('38;2;152;115;216');
  });

  it('circles and joins show their state as an icon beside their name', () => {
    const done = graphFrom(NODES.map((n) => ({ ...n, status: 'done' })));
    const text = draw(done, scene).dump();
    expect(text).toContain('✓ done');
    expect(text).toContain('< ✓ meet >');
    expect(draw({ ...graph, nodes: graph.nodes.map((n) => ({ ...n, badge: null })) }, scene).dump()).toContain('< ⊕ meet >');
    const bad = { diagnostics: [{ level: 'error' as const, message: 'bad' }], badge: { icon: '✗', text: 'bad', tone: 'error' as const } };
    expect(draw({ ...graph, nodes: graph.nodes.map((n) => (n.id === 'start' ? { ...n, ...bad } : n)) }, scene).dump()).toContain('✗ st');
  });

  it('pixel mode leaves no outline or lead glyph, and all the text', () => {
    const text = draw(graph, scene, true, true).dump();
    expect(text).not.toMatch(/[─│╭╮╰╯┌┐└┘╱╲═║┬┤]/);
    for (const s of ['▶', '■', '>_ check', 'sign', '◆ your call', 'meet', '≡ write', 'claude']) expect(text).toContain(s);
  });

  it('a click on a gate, on its diamond, its name or its exits, is the gate', () => {
    const b = boxOf('sign');
    const v = { ox: 0, oy: 0, selected: null };
    for (const [x, y] of [[1, 0], [0, 2], [6, 0], [6, 3], [9, 2]] as const) expect(hitTest(scene, v, b.x + x, b.y + y)).toBe('sign');
    expect(hitTest(scene, v, b.x, b.y)).toBeNull();
  });
});
