/** Phase 3b.3: one shape geometry for cells, pixels, the router and the mouse; identity apart from state. */
import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { ICON, STOPPED, anchorPx, bottomSpan, boxSize, fillSpan, hits, midRow, outlineGlyphs, outlinePx, portRows, sdOutline, shapeOf, textSpots } from '../../src/canvas/shapes.ts';
import { type Scene, buildScene, drawGraph, hitTest, palette, statusStyle, strokeOf } from '../../src/canvas/renderer.ts';
import type { Box, ShapeBox } from '../../src/canvas/shapes.ts';
import { type GraphViewModel, graphOfRun } from '../../src/canvas/graphModel.ts';
import type { NodeView } from '../../src/schema/ipc.ts';

const STEPS = ['agent', 'shell', 'gate', 'wait'];
const MARKERS = ['start', 'end', 'join', 'report'];
const TYPES = [...STEPS, ...MARKERS];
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
  it('a step is one card, whatever its type; what only structures the graph is a marker of one cell', () => {
    expect(STEPS.map(shapeOf)).toEqual(['card', 'card', 'card', 'card']);
    expect(MARKERS.map(shapeOf)).toEqual(['marker', 'marker', 'marker', 'marker']);
    expect(shapeOf(undefined)).toBe('card');
    expect(new Set([...TYPES.map((t) => ICON[t]), STOPPED]).size).toBe(TYPES.length + 1); // the glyph tells them apart
    for (const t of MARKERS) expect(boxSize({ type: t, label: 'a rather long label here' })).toEqual({ w: 1, h: 1, mid: 0 });
    for (const t of STEPS) expect(boxSize({ type: t, label: 'x' })).toEqual({ w: 11, h: 4, mid: 1 });
    expect(boxSize({ type: 'agent', label: 'a rather long label that never ends' }).w).toBe(24);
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

  it('a selected card is filled inside its border, corners excluded', () => {
    for (const b of all) {
      const border = new Set(outlineGlyphs(b).map((g) => `${g.x},${g.y}`));
      let filled = 0;
      for (let y = -1; y <= b.h; y++) {
        const span = fillSpan(b, y);
        if (span) for (let x = span[0]; x <= span[1]; x++, filled++) expect(border.has(`${x},${y}`), name(b)).toBe(false);
      }
      expect(filled + border.size).toBe(MARKERS.includes(b.type!) ? 0 : b.w * b.h);
    }
  });

  it('in pixels too: the outline keeps clear of the text', () => {
    for (const cell of CELLS) for (const b of all.filter((q) => STEPS.includes(q.type!))) {
      const o = outlinePx(b, cell);
      for (const [role, s] of Object.entries(textSpots(b))) {
        // The middle half of the row, where glyphs have their ink.
        for (let x = s.x * cell.w + 1; x < (s.x + s.w) * cell.w - cell.w; x += 2)
          for (const y of [s.y + 0.3, s.y + 0.5, s.y + 0.7]) expect(Math.abs(sdOutline(o, x, y * cell.h)), `${name(b)} ${role} at ${x}`).toBeGreaterThan(0.6);
      }
    }
  });

  it('cells and pixels agree: each anchor is on the pixel outline, in the cell of the glyph that shows it', () => {
    for (const cell of CELLS) for (const b of all.filter((q) => STEPS.includes(q.type!))) {
      const o = outlinePx(b, cell);
      const [l, r] = [anchorPx(b, cell, 'left'), anchorPx(b, cell, 'right')];
      for (const row of [midRow(b), ...portRows(b)]) for (const x of [l, r]) expect(Math.abs(sdOutline(o, x, (row + 0.5) * cell.h)), `${name(b)} row ${row}`).toBeLessThan(0.1);
      expect([Math.floor(l / cell.w), Math.floor(r / cell.w)]).toEqual([0, b.w - 1]);
      for (const x of bottomSpan(b)) expect(Math.abs(sdOutline(o, (x + 0.5) * cell.w, anchorPx(b, cell, 'bottom'))), `${name(b)} col ${x}`).toBeLessThan(0.15);
    }
    // A line runs up to the cell of a marker.
    for (const cell of CELLS) expect(['left', 'top', 'right', 'bottom'].map((s) => anchorPx(box('join'), cell, s as 'left'))).toEqual([0, 0, cell.w, cell.h]);
  });

  it('the mouse hits the whole box and its text, and nothing beside it', () => {
    for (const b of all) {
      for (const [x, y] of [[0, 0], [b.w - 1, 0], [0, b.h - 1], [b.w - 1, b.h - 1]] as const) expect(hits(b, x, y), name(b)).toBe(true);
      for (const s of Object.values(textSpots(b))) expect(hits(b, s.x, s.y), name(b)).toBe(true);
      expect(hits(b, b.w, 0) || hits(b, -1, 0) || hits(b, 0, b.h) || hits(b, 0, -1), name(b)).toBe(false);
    }
  });
});

describe('cells renderer', () => {
  const graph = graphFrom();
  const scene = buildScene(graph, { cols: 200 });
  const boxOf = (id: string): Box => scene.boxes.get(id)!;
  const cut = (text: string, id: string) => {
    const b = boxOf(id);
    return text.split('\n').slice(b.y, b.y + b.h).map((l) => [...l.padEnd(200)].slice(b.x, b.x + b.w).join(''));
  };

  it('draws a card for each step and a glyph for the rest', () => {
    const text = draw(graph, scene).dump();
    expect(cut(text, 'start')).toEqual(['○']);
    expect(cut(text, 'meet')).toEqual(['⊕']);
    expect(cut(text, 'write')).toEqual(['≡']);
    expect(cut(text, 'done')).toEqual(['◎']);
    expect(cut(text, 'plan')).toEqual(['╭─────────╮', '│ ◉ plan  │', expect.stringMatching(/^│ ● .* │$/), '╰─────────╯']);
    expect(cut(text, 'check')).toEqual(['╭──────────╮', '│ >_ check │', '│ failed   │', '╰──────────╯']);
    expect(cut(text, 'sign')).toEqual(['╭─────────╮', '│ ◇ sign  │', '│ ⚠ you   │', '╰─────────╯']);
  });

  it('colour is for what works, needs someone or failed; a badge names every state in words or an icon', () => {
    for (const dark of [true, false]) {
      const p = palette(dark);
      const strokes = (status: string) => new Set(STEPS.map((type) => strokeOf({ selection: null }, graphFrom([node('n', type, status)]).nodes[0]!, p)));
      for (const status of ['not reached', 'queued', 'done', 'cancelled', 'superseded']) expect([...strokes(status)], status).toEqual([p.hairline]);
      expect([...strokes('working')]).toEqual([p.working]); // the same for every type
      expect([...strokes('needs you')]).toEqual([p.needs]);
      for (const provider of ['claude', 'codex', 'agy']) expect(strokeOf({ selection: null }, graphFrom([node('n', 'agent', 'done', { provider } as never)]).nodes[0]!, p)).toBe(p.hairline);
      expect(strokeOf({ selection: 'n' }, graphFrom([node('n', 'agent', 'done')]).nodes[0]!, p)).toBe(p.muted);
      expect(strokeOf({ selection: 'n' }, graphFrom([node('n', 'agent', 'needs you')]).nodes[0]!, p)).toBe(p.needs); // a selection hides no state
      const statuses = ['not reached', 'queued', 'working', 'needs you', 'waiting on you', 'quiet', 'done', 'fail', 'error', 'cancelled'];
      const badges = statuses.map((status) => statusStyle({ ...NODES[1]!, status }, p).badge);
      expect(new Set(badges).size).toBe(statuses.length);
      expect(new Set(badges.map((b) => b.split(' ')[0])).size).toBeGreaterThanOrEqual(8);
    }
  });

  it('pixel mode leaves no outline, and all the text', () => {
    const text = draw(graph, scene, true, true).dump();
    expect(text).not.toMatch(/[─│╭╮╰╯┌┐└┘╱╲═║┬┤]/);
    for (const s of ['○', '◎', '⊕', '≡', '>_ check', '◇ sign', '⚠ you', '◉ plan', 'failed']) expect(text).toContain(s);
  });

  it('a click on a gate, on its border, its name or its state, is the gate', () => {
    const b = boxOf('sign');
    const v = { ox: 0, oy: 0, selected: null };
    for (const [x, y] of [[0, 0], [2, 1], [4, 1], [2, 2], [b.w - 1, 3]] as const) expect(hitTest(scene, v, b.x + x, b.y + y)).toBe('sign');
    for (const [x, y] of [[-1, 1], [1, -1], [1, b.h]] as const) expect(hitTest(scene, v, b.x + x, b.y + y)).toBeNull();
  });
});
