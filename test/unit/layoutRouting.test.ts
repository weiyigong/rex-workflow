/**
 * Codex live test of 232324e (gated.json in the editor):
 * 1. review_gate showed "not reached" and `L` placed it next to start: the editor's reachability
 *    and auto-layout ignored `on_exhausted` routes (schema/graph.ts follows them).
 * 2. resolve_conflicts overlapped test_gate in the template layout, and edges ran through boxes and
 *    across labels.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { type Box, type LEdge, boxSize, routeEdges } from '../../src/canvas/layout.ts';
import { buildScene, palette } from '../../src/canvas/renderer.ts';
import { sceneToSprites } from '../../src/canvas/sprites.ts';
import { GATE_NAMES, TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { edgeId, parseEdgeFrom } from '../../src/schema/workflow.ts';

/** The templates as they were saved with hand-placed coordinates: legacy files must keep drawing well. */
const MANUAL = path.join(import.meta.dirname, '../fixtures/templates-manual');
const FIXTURE = path.join(MANUAL, 'gated.json');
const opts = { forkProviders: ['claude'] as const };

type Raw = { nodes: { id: string; type: string; label?: string; ui?: { x: number; y: number } }[]; edges: { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string }[] };

function docOf(wf: unknown): WorkflowDoc {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-lr-')), '.rex-wf', 'workflows', 'gated.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(wf, null, 2));
  return WorkflowDoc.load(file, opts);
}

/** The snapshot the canvas would draw for a workflow (statuses are irrelevant to geometry). */
function snapOf(wf: Raw): RunSnapshot {
  return {
    nodes: wf.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label ?? n.id, status: `@${n.type}`, ui: n.ui })),
    edges: wf.edges.map((e) => {
      const { node, port } = parseEdgeFrom(e.from);
      return { id: edgeId(e), from: node, port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, traversals: 0, on_exhausted: e.on_exhausted ?? null };
    }),
  } as unknown as RunSnapshot;
}

function overlaps(boxes: Box[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${a.id} ∩ ${b.id}`);
    }
  return out;
}

const cellsOf = (pts: [number, number][]): [number, number][] => {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const n = Math.abs(x1 - x0) + Math.abs(y1 - y0);
    for (let s = 0; s <= n; s++) out.push([x0 + Math.sign(x1 - x0) * s, y0 + Math.sign(y1 - y0) * s]);
  }
  return out;
};

/** Every template, every gate subset, and the coder counts at both ends. */
function variants(): [string, Raw][] {
  const out: [string, Raw][] = [];
  for (const t of TEMPLATE_NAMES) out.push([t, generateWorkflow(t, {}) as unknown as Raw]);
  for (let m = 1; m < 1 << GATE_NAMES.length; m++) {
    const gates = GATE_NAMES.filter((_, i) => m & (1 << i));
    out.push([`team --gates ${gates.join(',')}`, generateWorkflow('team', { gates: [...gates] }) as unknown as Raw]);
  }
  for (const coders of [['claude'], ['claude', 'agy', 'codex']]) out.push([`gated ${coders.length} coders`, generateWorkflow('gated', { coders }) as unknown as Raw]);
  // lead with 3 and 5 helpers: more ports than its box has rows, long port labels.
  for (const n of [3, 5]) out.push([`lead ${n} helpers`, generateWorkflow('lead', { coders: Array.from({ length: n }, (_, i) => ['claude', 'agy', 'codex'][i % 3]!) }) as unknown as Raw]);
  for (const t of TEMPLATE_NAMES) out.push([`manual ${t}.json`, JSON.parse(fs.readFileSync(path.join(MANUAL, `${t}.json`), 'utf8')) as Raw]);
  return out;
}

describe('editor follows on_exhausted routes', () => {
  const gated = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Raw;

  it('review_gate (reached only when the review loops run out) is not an orphan', () => {
    expect(docOf(gated).orphans()).toEqual(new Set());
  });

  it('a node reached only through on_exhausted is reachable; blocked is not a route', () => {
    const wf = {
      version: 1,
      name: 'x',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', type: 'agent', agent: 'a', prompt: 'p' },
        { id: 'esc', type: 'gate', choices: [{ id: 'ok', label: 'ok' }] },
        { id: 'done', type: 'end', outcome: 'completed' },
      ],
      agents: { a: { provider: 'claude' } },
      edges: [
        { from: 'start.out', to: 'a' },
        { from: 'a.revise', to: 'a', loop: true, max_traversals: 2, on_exhausted: 'esc' },
        { from: 'esc.ok', to: 'done' },
      ],
    };
    expect(docOf(wf).orphans()).toEqual(new Set());
    const blocked = { ...wf, edges: wf.edges.map((e) => (e.on_exhausted ? { ...e, on_exhausted: 'blocked' } : e)) };
    expect(docOf(blocked).orphans()).toEqual(new Set(['esc', 'done']));
  });

  it('L leaves out an exhaustion route that closes a forward cycle (invalid document), so ranks stay bounded', () => {
    const wide = (d: WorkflowDoc) => buildScene(snapOf(d.json as unknown as Raw)).width;
    const valid = docOf(gated);
    valid.autoLayout();
    const cyclic = docOf(gated);
    cyclic.setEdgeField('reviewer.revise_1->coder_1', 'on_exhausted', 'planner');
    expect(cyclic.validate().diagnostics.some((d) => d.code === 'forward_cycle')).toBe(true);
    cyclic.autoLayout();
    expect(wide(cyclic)).toBeLessThanOrEqual(wide(valid));
  });

  it('L ranks review_gate after reviewer (not beside start) and lays gated.json out without overlaps', () => {
    const doc = docOf(gated);
    doc.autoLayout();
    const { boxes, mode } = buildScene(snapOf(doc.json as unknown as Raw));
    expect(mode).not.toBe('manual');
    expect(boxes.get('review_gate')!.x).toBeGreaterThan(boxes.get('reviewer')!.x);
    expect(overlaps([...boxes.values()])).toEqual([]);
  });
});

describe('template layouts and edge routes', () => {
  for (const [name, wf] of variants()) {
    it(`${name}: no two boxes overlap, and no route runs through a box or across another bundle's label`, () => {
      const scene = buildScene(snapOf(wf));
      const boxes = [...scene.boxes.values()];
      expect(overlaps(boxes), name).toEqual([]);
      const problems: string[] = [];
      for (const r of scene.routes) {
        const cells = cellsOf(r.points);
        for (const b of boxes) if (cells.some(([x, y]) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)) problems.push(`${r.edge.id} through ${b.id}`);
        for (const o of scene.routes) {
          // Lines of one bundle (same source port, or same target) share their label by design.
          if (o === r || !o.label || o.edge.to === r.edge.to || `${o.edge.from}.${o.edge.port}` === `${r.edge.from}.${r.edge.port}`) continue;
          const l = o.label;
          if (cells.some(([x, y]) => y === l.y && x >= l.x && x < l.x + l.text.length)) problems.push(`${r.edge.id} across label "${l.text.trim()}" of ${o.edge.id}`);
        }
      }
      expect(problems, name).toEqual([]);
    });

    it(`${name}: arrows are not knotted, every loop is labelled, every label touches its own line`, () => {
      const scene = buildScene(snapOf(wf));
      const problems: string[] = [];
      const labels = scene.routes.flatMap((r) => (r.label ? [{ r, l: r.label }] : []));
      for (const r of scene.routes) {
        const cells = cellsOf(r.points);
        const b = scene.boxes.get(r.edge.to)!;
        // A forward line never runs past its target's arrow column and passes its head cell once.
        if (!r.edge.loop && cells.some(([x]) => x > r.head.x) && r.points[0]![0] < b.x) problems.push(`${r.edge.id} overshoots its arrow`);
        if (cells.filter(([x, y]) => x === r.head.x && y === r.head.y).length !== 1) problems.push(`${r.edge.id} knots at its arrow`);
        // No line runs over another box's arrow head (it would read as entering that box).
        for (const o of scene.routes)
          if (o.edge.to !== r.edge.to && cells.some(([x, y]) => x === o.head.x && y === o.head.y)) problems.push(`${r.edge.id} over the head of ${o.edge.id}`);
        if (r.edge.loop && !r.label) {
          const text = r.edge.text ?? ` ${r.edge.port} ↺ `;
          const under = labels.some(({ l }) => l.text === text && cells.some(([x, y]) => y === l.y && x >= l.x && x < l.x + l.text.length));
          if (!under) problems.push(`${r.edge.id} has no label`);
        }
        if (r.label) {
          const l = r.label;
          for (const o of labels) if (o.l !== l && o.l.y === l.y && o.l.x < l.x + l.text.length && l.x < o.l.x + o.l.text.length) problems.push(`label "${l.text.trim()}" overlaps "${o.l.text.trim()}"`);
          const d = Math.min(...cells.map(([x, y]) => Math.abs(y - l.y) + Math.max(0, l.x - x, x - (l.x + l.text.length - 1))));
          if (d > 2) problems.push(`label "${l.text.trim()}" is ${d} cells from ${r.edge.id}`);
        }
      }
      expect(problems, name).toEqual([]);
    });

    it(`${name}: in pixel mode every line is cut under every label it passes (bundled siblings too)`, () => {
      const snap = snapOf(wf);
      const scene = buildScene(snap);
      const frame = sceneToSprites(snap, scene, { ox: 0, oy: 0, selected: null }, palette(true), { dark: true }, { cols: 400, rows: 80 });
      const labels = scene.routes.flatMap((r) => (r.label ? [r.label] : []));
      for (const e of frame.edges) {
        const cells = cellsOf(e.points);
        for (const l of labels) {
          if (!cells.some(([x, y]) => y === l.y && x >= l.x && x < l.x + l.text.length)) continue;
          expect(e.gaps.some((g) => g.x === l.x && g.y === l.y), `${e.id} under "${l.text.trim()}"`).toBe(true);
        }
      }
    });
  }
});

describe('router', () => {
  const box = (id: string, x: number, y: number, label = id): Box => ({ id, x, y, ...boxSize({ id, type: 'agent', label }) });
  const edge = (from: string, to: string, port = 'done', loop = false): LEdge => ({ id: `${from}.${port}->${to}`, from, port, to, loop });

  it('detours around a box that sits on the straight line (it used to draw through it)', () => {
    const boxes = new Map([box('A', 2, 2), box('B', 28, 2), box('C', 56, 2)].map((b) => [b.id, b]));
    const [r] = routeEdges([edge('A', 'C')], boxes, new Set());
    const b = boxes.get('B')!;
    expect(cellsOf(r!.points).some(([x, y]) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)).toBe(false);
    expect(r!.points[0]).toEqual([16, 4]);
    expect(r!.points.at(-1)).toEqual([55, 4]);
    expect(r!.head).toEqual({ x: 55, y: 4, ch: '▶' });
  });

  it('keeps the old shapes when nothing is in the way: straight, one dog-leg, loop under both boxes', () => {
    const boxes = new Map([box('A', 2, 2), box('B', 28, 2), box('C', 28, 10)].map((b) => [b.id, b]));
    const [ab, bc, back] = routeEdges([edge('A', 'B'), edge('B', 'C'), edge('B', 'A', 'again', true)], boxes, new Set());
    expect(ab!.points).toEqual([[16, 4], [27, 4]]);
    expect(routeEdges([edge('A', 'C')], boxes, new Set())[0]!.points).toHaveLength(4); // right, down, right
    expect(bc!.points[0]).toEqual([42, 4]); // B's right side, below to C (its left is behind B's right edge)
    expect(back!.style).toBe('dashed');
    expect(back!.points[0]![1]).toBe(6); // leaves B's bottom
    expect(back!.points.at(-1)![1]).toBe(6); // enters A's bottom
    expect(back!.head.ch).toBe('▲');
    expect(back!.label?.text).toBe(' again ↺ ');
  });

  it('a port label that has no room before the next box moves onto the route, clear of boxes', () => {
    const boxes = new Map([box('A', 2, 2), box('B', 20, 2), box('C', 20, 12)].map((b) => [b.id, b]));
    const routes = routeEdges([edge('A', 'B', 'ok'), edge('A', 'C', 'something_long')], boxes, new Set(['A']));
    for (const r of routes) {
      const l = r.label!;
      for (const b of boxes.values()) expect(l.y >= b.y && l.y < b.y + b.h && l.x + l.text.length > b.x && l.x < b.x + b.w, `${l.text} in ${b.id}`).toBe(false);
    }
  });

  it('edges sharing a source port share one label', () => {
    const boxes = new Map([box('A', 2, 8), box('B', 28, 2), box('C', 28, 14)].map((b) => [b.id, b]));
    const routes = routeEdges([edge('A', 'B', 'go'), edge('A', 'C', 'go'), edge('A', 'B', 'stop')], boxes, new Set(['A']));
    expect(routes.filter((r) => r.label?.text === 'go')).toHaveLength(1);
  });

  it('a port label of 32+ characters still rides its stub (the search window grows with it)', () => {
    const boxes = new Map([box('a', 60, 5), box('b', 5, 5), box('c', 5, 30)].map((b) => [b.id, b]));
    const long = 'x'.repeat(40);
    const [r] = routeEdges([edge('a', 'b', long), edge('a', 'c', 'no')], boxes, new Set(['a']));
    expect(r!.label).toEqual({ x: 75, y: 6, text: long });
    expect(r!.points.slice(0, 2)).toEqual([[74, 6], [114, 6]]); // the line runs under the whole label (75..114)
  });

  it('stays fast when a node is dragged far away or the layout is spread out', () => {
    const gated = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Raw;
    const time = (wf: Raw) => {
      const snap = snapOf(wf);
      buildScene(snap);
      const t0 = performance.now();
      buildScene(snap);
      return performance.now() - t0;
    };
    const far = structuredClone(gated);
    far.nodes.find((n) => n.id === 'reviewer')!.ui = { x: 3608, y: 1600 };
    const spread = structuredClone(gated);
    for (const n of spread.nodes) n.ui = { x: n.ui!.x * 10, y: n.ui!.y * 10 };
    expect(time(far)).toBeLessThan(150);
    expect(time(spread)).toBeLessThan(300);
  });

  it('routes the gated template quickly enough for interactive dragging', () => {
    const snap = snapOf(generateWorkflow('gated', { coders: ['claude', 'agy', 'codex'] }) as unknown as Raw);
    buildScene(snap);
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) buildScene(snap);
    expect((performance.now() - t0) / 5).toBeLessThan(150);
  });
});
