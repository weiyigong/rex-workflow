/**
 * M6 viewport geometry (DESIGN-M6 §2.3, §8 tests 11–16): the shifted view, content bounds, the
 * pan clamp, fit, drop placement and the double-click window.
 */
import { describe, expect, it } from 'vitest';
import { PAN_KEEP_COLS, PAN_KEEP_ROWS, type Rect } from '../../src/canvas/interaction.ts';
import { type Box, type Route, boxSize, layoutBoxes, routeCells } from '../../src/canvas/layout.ts';
import { type Scene, type ViewState, buildScene, hitTest } from '../../src/canvas/renderer.ts';
import { INSERT_GAP, cellToPx, clampPan, contentBounds, doubleClickMs, dropCell, fitView, inRect, makeRoom, screenView, toScene, toScreen } from '../../src/canvas/viewport.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';

type RawNode = { id: string; type: string; ui?: { x: number; y: number } };
type RawEdge = { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string };

function sceneOf(nodes: RawNode[], edges: RawEdge[]): Scene {
  const snap = {
    nodes: nodes.map((n) => ({ id: n.id, type: n.type, label: n.id, status: `@${n.type}`, iter: 0, ui: n.ui ?? null })),
    edges: edges.map((e) => {
      const [node, port] = e.from.split('.') as [string, string];
      return { id: `${e.from}->${e.to}`, from: node, port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, traversals: 0, on_exhausted: e.on_exhausted ?? null };
    }),
  } as unknown as RunSnapshot;
  return buildScene(snap);
}

const box = (id: string, x: number, y: number, w: number, h: number): Box => ({ id, x, y, w, h });

/** A hand-made scene: two boxes, one route with a label that pokes out past everything. */
function handScene(): Scene {
  const route: Route = {
    edge: { id: 'a.out->b', from: 'a', port: 'out', to: 'b', loop: false },
    style: 'solid',
    points: [[15, 6], [18, 6], [18, 12], [29, 12]],
    head: { x: 29, y: 12, ch: '▶' },
    label: { x: 16, y: 13, text: 'a-long-label-that-pokes-out' },
  };
  return { boxes: new Map([['a', box('a', 5, 4, 10, 4)], ['b', box('b', 30, 10, 12, 4)]]), routes: [route], width: 60, height: 20 };
}

describe('viewport transform', () => {
  it('screenView/toScene/toScreen round-trip with graph offset (13,1) and negative ox', () => {
    const g: Rect = { x: 13, y: 1, w: 100, h: 30 };
    for (const v of [{ ox: 0, oy: 0, selected: null }, { ox: -7, oy: -3, selected: 'x' }, { ox: 25, oy: 9, selected: null }] as ViewState[]) {
      const sv = screenView(v, g);
      expect(sv).toEqual({ ox: v.ox - 13, oy: v.oy - 1, selected: v.selected });
      expect(v.ox).not.toBe(sv.ox); // a copy, the real view is untouched
      for (const [sx, sy] of [[13, 1], [20, 5], [112, 30], [0, 0]] as [number, number][]) {
        const c = toScene(v, g, sx, sy);
        expect(c).toEqual({ x: sx - 13 + v.ox, y: sy - 1 + v.oy });
        expect(toScreen(v, g, c.x, c.y)).toEqual({ x: sx, y: sy });
      }
      // The renderer's own mapping (x − sv.ox) agrees with toScreen: hitTest through the shifted view.
      const scene = handScene();
      const a = scene.boxes.get('a')!;
      const s = toScreen(v, g, a.x + 1, a.y + 1);
      expect(hitTest(scene, sv, s.x, s.y)).toBe('a');
    }
  });

  it('inRect: half-open on both axes; null never contains', () => {
    const r = { x: 2, y: 3, w: 4, h: 2 };
    expect(inRect(r, 2, 3)).toBe(true);
    expect(inRect(r, 5, 4)).toBe(true);
    expect(inRect(r, 6, 4)).toBe(false);
    expect(inRect(r, 5, 5)).toBe(false);
    expect(inRect(r, 1, 3)).toBe(false);
    expect(inRect(null, 2, 3)).toBe(false);
  });
});

describe('contentBounds', () => {
  it('contentBounds covers boxes, routes, heads and labels; null for an empty scene', () => {
    const s = handScene();
    // label: x 16..42 (27 cells) on row 13; box b: x 30..41, y 10..13; box a starts at (5,4).
    expect(contentBounds(s)).toEqual({ x: 5, y: 4, w: 43 - 5, h: 14 - 4 });
    // Without the label the right edge is box b's (41) and the bottom is b's (13).
    s.routes[0]!.label = null;
    expect(contentBounds(s)).toEqual({ x: 5, y: 4, w: 42 - 5, h: 14 - 4 });
    // A route cell below / a head left of every box widens the bounds.
    s.routes[0]!.points = [[15, 6], [15, 20], [3, 20]];
    s.routes[0]!.head = { x: 2, y: 20, ch: '▶' };
    expect(contentBounds(s)).toEqual({ x: 2, y: 4, w: 42 - 2, h: 21 - 4 });

    expect(contentBounds({ boxes: new Map(), routes: [], width: 0, height: 0 })).toBeNull();

    // A real scene: every box, route cell, head and label cell lies inside.
    const real = sceneOf(
      [{ id: 'start', type: 'start' }, { id: 'hub', type: 'agent' }, { id: 'x', type: 'end' }, { id: 'y', type: 'end' }],
      [{ from: 'start.out', to: 'hub' }, { from: 'hub.a', to: 'x' }, { from: 'hub.b', to: 'y' }, { from: 'hub.a', to: 'start', loop: true }],
    );
    const b = contentBounds(real)!;
    const inside = (x: number, y: number) => inRect(b, x, y);
    for (const bx of real.boxes.values()) expect(inside(bx.x, bx.y) && inside(bx.x + bx.w - 1, bx.y + bx.h - 1)).toBe(true);
    for (const r of real.routes) {
      for (const [x, y] of routeCells(r.points)) expect(inside(x, y)).toBe(true);
      expect(inside(r.head.x, r.head.y)).toBe(true);
      if (r.label) expect(inside(r.label.x + r.label.text.length - 1, r.label.y)).toBe(true);
    }
  });
});

describe('clampPan', () => {
  it('clampPan keeps 6 cols / 3 rows of content visible, allows negative offsets', () => {
    const s = handScene();
    const b = contentBounds(s)!; // {5,4,38,10}
    const g: Rect = { x: 13, y: 1, w: 50, h: 20 };
    const visibleCols = (v: ViewState) => Math.min(b.x + b.w, v.ox + g.w) - Math.max(b.x, v.ox);
    const visibleRows = (v: ViewState) => Math.min(b.y + b.h, v.oy + g.h) - Math.max(b.y, v.oy);

    // Far left/up: content dragged to the right/bottom edge, 6 cols / 3 rows still visible; negative offsets kept.
    const v1: ViewState = { ox: -500, oy: -500, selected: null };
    clampPan(v1, s, g);
    expect(v1).toEqual({ ox: b.x + PAN_KEEP_COLS - g.w, oy: b.y + PAN_KEEP_ROWS - g.h, selected: null });
    expect(v1.ox).toBeLessThan(0);
    expect(v1.oy).toBeLessThan(0);
    expect(visibleCols(v1)).toBe(PAN_KEEP_COLS);
    expect(visibleRows(v1)).toBe(PAN_KEEP_ROWS);

    // Far right/down: content dragged off to the left/top.
    const v2: ViewState = { ox: 500, oy: 500, selected: 'a' };
    clampPan(v2, s, g);
    expect(v2).toEqual({ ox: b.x + b.w - PAN_KEEP_COLS, oy: b.y + b.h - PAN_KEEP_ROWS, selected: 'a' });
    expect(visibleCols(v2)).toBe(PAN_KEEP_COLS);
    expect(visibleRows(v2)).toBe(PAN_KEEP_ROWS);

    // In range: untouched, negative included.
    const v3: ViewState = { ox: -10, oy: -2, selected: null };
    clampPan(v3, s, g);
    expect(v3).toEqual({ ox: -10, oy: -2, selected: null });

    // No content: unchanged.
    const v4: ViewState = { ox: 99, oy: -99, selected: null };
    clampPan(v4, { boxes: new Map(), routes: [], width: 0, height: 0 }, g);
    expect(v4).toEqual({ ox: 99, oy: -99, selected: null });
  });
});

describe('fitView', () => {
  it('fitView centres a small graph; top-left + margin and fits=false on an oversize axis', () => {
    const s = handScene();
    const b = contentBounds(s)!; // {5,4,38,10}
    const v: ViewState = { ox: 77, oy: 77, selected: 'a' };
    expect(fitView(v, s, { x: 13, y: 1, w: 60, h: 30 })).toEqual({ fitsX: true, fitsY: true });
    expect(v).toEqual({ ox: b.x - Math.floor((60 - b.w) / 2), oy: b.y - Math.floor((30 - b.h) / 2), selected: 'a' });
    // Centred: the margins either side differ by at most one cell.
    const left = b.x - v.ox;
    const right = v.ox + 60 - (b.x + b.w);
    expect(Math.abs(left - right)).toBeLessThanOrEqual(1);

    // Exactly b.w + 2 still fits; b.w + 1 does not.
    expect(fitView(v, s, { x: 0, y: 0, w: b.w + 2, h: b.h + 1 })).toEqual({ fitsX: true, fitsY: false });
    expect(v.ox).toBe(b.x - 1);
    expect(v.oy).toBe(b.y - 1);
    expect(fitView(v, s, { x: 0, y: 0, w: 20, h: 5 })).toEqual({ fitsX: false, fitsY: false });
    expect(v).toEqual({ ox: b.x - 1, oy: b.y - 1, selected: 'a' });
  });
});

describe('drop placement and pixels', () => {
  it('dropCell: title under cursor; on-edge centres the middle row; clamps to ≥ 1', () => {
    const agent = boxSize({ id: 'agent', type: 'agent', label: 'agent' });
    const end = boxSize({ id: 'end', type: 'end', label: 'end' });
    // Off an edge: the title row (y+1) and the icon column (x+2) land on the cursor.
    expect(dropCell({ x: 40, y: 10 }, agent, false)).toEqual({ x: 38, y: 9 });
    // Onto an edge: the box's middle row (its in/out attach row) lands on the cursor row.
    const at = dropCell({ x: 40, y: 10 }, agent, true);
    expect(at).toEqual({ x: 38, y: 10 - Math.floor(agent.h / 2) });
    expect(at.y + Math.floor(agent.h / 2)).toBe(10);
    expect(dropCell({ x: 40, y: 10 }, end, true)).toEqual({ x: 38, y: 9 });
    // Clamped to ≥ 1 on both axes.
    expect(dropCell({ x: 0, y: 0 }, agent, false)).toEqual({ x: 1, y: 1 });
    expect(dropCell({ x: -20, y: 1 }, agent, true)).toEqual({ x: 1, y: 1 });

    // cellToPx is the inverse of layoutBoxes' rounding, never left of / above cell 1.
    expect(cellToPx({ x: 38, y: 9 })).toEqual({ x: 304, y: 180 });
    expect(cellToPx({ x: -4, y: 0 })).toEqual({ x: 8, y: 20 });
    const ui = cellToPx(at);
    const placed = layoutBoxes([{ id: 'n', type: 'agent', label: 'agent', ui }], []).get('n')!;
    expect({ x: placed.x, y: placed.y }).toEqual(at);
  });

  it('doubleClickMs: default 400, env override, clamp 100..3000', () => {
    expect(doubleClickMs({})).toBe(400);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '' })).toBe(400);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: 'soon' })).toBe(400);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '1500' })).toBe(1500);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: ' 250 ' })).toBe(250);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '5' })).toBe(100);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '-1' })).toBe(100);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '99999' })).toBe(3000);
    expect(doubleClickMs({ REX_WF_DOUBLE_CLICK_MS: '3000' })).toBe(3000);
    // Default argument reads process.env.
    const saved = process.env.REX_WF_DOUBLE_CLICK_MS;
    try {
      process.env.REX_WF_DOUBLE_CLICK_MS = '700';
      expect(doubleClickMs()).toBe(700);
      delete process.env.REX_WF_DOUBLE_CLICK_MS;
      expect(doubleClickMs()).toBe(400);
    } finally {
      if (saved === undefined) delete process.env.REX_WF_DOUBLE_CLICK_MS;
      else process.env.REX_WF_DOUBLE_CLICK_MS = saved;
    }
  });
});

describe('makeRoom', () => {
  const R = (x: number, y: number, w = 14, h = 4): Rect => ({ x, y, w, h });
  const apply = (boxes: Map<string, Rect>, id: string) => {
    const out = new Map(boxes);
    for (const [k, c] of makeRoom(boxes, id)) out.set(k, { ...boxes.get(k)!, ...c });
    return out;
  };
  const overlaps = (bs: Map<string, Rect>) => {
    const l = [...bs];
    return l.flatMap(([a, p], i) => l.slice(i + 1).filter(([, q]) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h).map(([b]) => `${a}/${b}`));
  };

  it('steps the new box right of its source and shifts the boxes it covers (and all right of them) as a block', () => {
    // start (2..10) → done (30..38); N dropped at 8 covers start's right edge.
    const boxes = new Map([['start', R(2, 2, 9, 3)], ['done', R(30, 2, 9, 3)], ['other', R(40, 12)], ['left', R(1, 12)], ['n', R(8, 1)]]);
    const got = apply(boxes, 'n');
    expect(got.get('n')!.x).toBe(2 + 9 + INSERT_GAP);
    expect(got.get('done')!.x).toBe(got.get('n')!.x + 14 + INSERT_GAP);
    expect(got.get('other')!.x - got.get('done')!.x).toBe(40 - 30); // the block keeps its layout
    expect(got.get('left')).toEqual(boxes.get('left')); // left of the insert: untouched
    expect(overlaps(got)).toEqual([]);
  });

  it('never pushes the new box past a box that starts right of the drop (the line\'s target): that box moves instead', () => {
    // agent (31..44) → done (50..58); the new box dropped at 45, between them but too close to both.
    const boxes = new Map([['agent', R(31, 2)], ['done', R(50, 2, 9, 3)], ['n', R(45, 2)]]);
    const got = apply(boxes, 'n');
    expect(got.get('n')!.x).toBe(31 + 14 + INSERT_GAP);
    expect(got.get('done')!.x).toBe(got.get('n')!.x + 14 + INSERT_GAP);
    expect(overlaps(got)).toEqual([]);
    // Dropped exactly on the target's spot: the target still moves, never the new box past it.
    const same = apply(new Map([['agent', R(19, 1)], ['done', R(39, 2, 10, 3)], ['n', R(39, 2)]]), 'n');
    expect(same.get('n')!.x).toBe(39);
    expect(same.get('done')!.x).toBe(39 + 14 + INSERT_GAP);
  });

  it('moves nothing when the new box already has room; boxes on other rows never block', () => {
    const boxes = new Map([['a', R(2, 2)], ['b', R(60, 2)], ['n', R(25, 2)], ['below', R(26, 10)]]);
    expect(makeRoom(boxes, 'n')).toEqual(new Map());
    expect(makeRoom(boxes, 'missing')).toEqual(new Map());
  });
});
