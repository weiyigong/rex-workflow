/** Milestone 3b.1: the structured layout engine shared by the live monitor and the editor. */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LAYOUT_MODES, layoutIn } from '../../src/canvas/autoLayout.ts';
import { type Box, routeCells } from '../../src/canvas/layout.ts';
import { midRow } from '../../src/canvas/shapes.ts';
import { type Scene, buildScene, fitScene } from '../../src/canvas/renderer.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { edgeId, parseEdgeFrom } from '../../src/schema/workflow.ts';

type RawEdge = { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string };
type Raw = { nodes: { id: string; type: string; label?: string; ui?: Record<string, unknown> }[]; edges: RawEdge[] };

const COLS = [80, 90, 100, 110, 120, 130, 140, 150, 160];
const manual = (name: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/templates-manual', `${name}.json`), 'utf8')) as Raw;
const template = (name: string, o = {}) => generateWorkflow(name, o) as unknown as Raw;

function snapOf(wf: Raw, traversals = 0): RunSnapshot {
  return {
    nodes: wf.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label ?? n.id, status: `@${n.type}`, ui: n.ui })),
    edges: wf.edges.map((e) => {
      const { node, port } = parseEdgeFrom(e.from);
      return { id: edgeId(e), from: node, port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, traversals, on_exhausted: e.on_exhausted ?? null };
    }),
  } as unknown as RunSnapshot;
}

const width = (s: Scene) => s.width - Math.min(...[...s.boxes.values()].map((b) => b.x));
const hits = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const row = (b: Box) => b.y + midRow(b);
/** Widths of the hand-placed templates before Phase 3b (commit 0f3b8e7), with that release's boxes. */
const BEFORE: Record<string, number> = { solo: 155, pair: 177, discuss: 147, panel: 122, team: 232, race: 207, lead: 226, gated: 301 };

/** Everything the milestone forbids: overlapping boxes, lines through boxes, covered or colliding labels. */
function problems(s: Scene): string[] {
  const out: string[] = [];
  const boxes = [...s.boxes.values()];
  for (const a of boxes) for (const b of boxes) if (a.id < b.id && hits(a, b)) out.push(`${a.id} overlaps ${b.id}`);
  for (const r of s.routes) {
    const cells = routeCells(r.points);
    for (const b of boxes) if (cells.some(([x, y]) => hits({ id: '', x, y, w: 1, h: 1 }, b))) out.push(`${r.edge.id} runs through ${b.id}`);
    const l = r.label;
    if (l) for (const b of boxes) if (hits({ id: '', x: l.x, y: l.y, w: l.text.length, h: 1 }, b)) out.push(`label ${l.text} is under ${b.id}`);
    for (const o of s.routes) {
      if (o === r || !o.label) continue;
      const m = o.label;
      if (l && l.y === m.y && l.x < m.x + m.text.length && m.x < l.x + l.text.length) out.push(`labels ${l.text} and ${m.text} collide`);
      const bundled = o.edge.to === r.edge.to || (o.edge.from === r.edge.from && o.edge.port === r.edge.port);
      if (!bundled && cells.some(([x, y]) => y === m.y && x >= m.x && x < m.x + m.text.length)) out.push(`${r.edge.id} covers label ${m.text}`);
    }
  }
  return out;
}

const geometry = (s: Scene) => ({ boxes: [...s.boxes.values()], routes: s.routes.map((r) => [r.edge.id, r.points, r.label && [r.label.x, r.label.y, r.label.text.length]]) });

describe('structured layout: built-in templates', () => {
  for (const name of TEMPLATE_NAMES) {
    it(`${name}: clean, deterministic and no wider than its hand-placed version at 80-160 columns`, () => {
      expect(buildScene(snapOf(manual(name))).mode).toBe('manual'); // those files still open as they were
      for (const cols of [...COLS, undefined]) {
        const s = buildScene(snapOf(template(name)), { cols });
        expect(s.mode).not.toBe('manual');
        expect(problems(s), `${name} @${cols}`).toEqual([]);
        expect(width(s), `${name} @${cols}`).toBeLessThanOrEqual(BEFORE[name]!);
        expect(geometry(buildScene(snapOf(template(name)), { cols }))).toEqual(geometry(s));
      }
    });

    it(`${name}: every density mode is clean`, () => {
      const wf = template(name);
      for (const cols of [1, 101, 1000]) expect(problems(buildScene(snapOf(wf), { cols })), `${name} @${cols}`).toEqual([]);
    });
  }

  it('stays clean with 1, 3 and 8 coders', () => {
    for (const name of ['panel', 'team', 'race', 'lead', 'gated'])
      for (const n of [1, 3, 8]) for (const cols of [80, 160]) {
        const s = buildScene(snapOf(template(name, { coders: Array(n).fill('claude') })), { cols });
        expect(problems(s), `${name} x${n} @${cols}`).toEqual([]);
      }
  });
});

describe('structured layout: rules', () => {
  const scene = (name: string, cols?: number) => buildScene(snapOf(template(name)), { cols });

  it('centres a fan-out on what feeds it and what it feeds', () => {
    const b = scene('panel').boxes;
    const panel = ['panel_1', 'panel_2', 'panel_3'].map((id) => row(b.get(id)!));
    expect(row(b.get('start')!)).toBe(panel[1]);
    expect(row(b.get('join_panel')!)).toBe(panel[1]);
    expect(panel[1]! - panel[0]!).toBe(panel[2]! - panel[1]!);
  });

  it('a straight chain has no jogs', () => {
    const s = buildScene(snapOf(template('panel')));
    for (const id of ['join_panel.out->synthesize', 'synthesize.done->report', 'report.out->done']) expect(s.routes.find((r) => r.edge.id === id)!.points).toHaveLength(2);
  });

  it('start, end and join take less room than a working node', () => {
    const b = scene('panel').boxes;
    for (const id of ['start', 'done']) expect(b.get(id)!.w * b.get(id)!.h).toBeLessThan(b.get('panel_1')!.w * b.get('panel_1')!.h);
  });

  it('a node with several outputs gives each its own row, in the order of their targets', () => {
    const s = scene('lead');
    const out = s.routes.filter((r) => r.edge.from === 'lead' && !r.edge.loop);
    const byPort = new Map(out.map((r) => [r.edge.port, r]));
    const rows = [...byPort.values()].map((r) => r.points[0]![1]);
    expect(new Set(rows).size).toBe(byPort.size);
    const box = s.boxes.get('lead')!;
    for (const y of rows) expect(y > box.y && y < box.y + box.h - 1).toBe(true);
    const order = ['to_research', 'to_helper_1', 'to_helper_2'].map((p) => byPort.get(p)!);
    for (let i = 1; i < order.length; i++) {
      expect(order[i]!.points[0]![1]).toBeGreaterThan(order[i - 1]!.points[0]![1]);
      expect(row(s.boxes.get(order[i]!.edge.to)!)).toBeGreaterThan(row(s.boxes.get(order[i - 1]!.edge.to)!));
    }
  });

  it('loops run in lanes of their own: no two that overlap sideways share a row', () => {
    for (const name of ['pair', 'team', 'lead', 'gated']) {
      const lanes = new Map<string, { y: number; x0: number; x1: number }>();
      for (const r of scene(name).routes.filter((x) => x.edge.loop)) {
        let best = { y: 0, x0: 0, x1: -1 };
        for (let i = 0; i + 1 < r.points.length; i++) {
          const [a, y] = r.points[i]!;
          const [b, y1] = r.points[i + 1]!;
          if (y === y1 && Math.abs(b - a) > best.x1 - best.x0) best = { y, x0: Math.min(a, b), x1: Math.max(a, b) };
        }
        const key = `${r.edge.from}.${r.edge.port}`;
        const had = lanes.get(key);
        if (!had || best.x1 - best.x0 > had.x1 - had.x0) lanes.set(key, best);
      }
      const all = [...lanes];
      for (const [k, a] of all) for (const [m, b] of all) if (k < m && a.y === b.y) expect(a.x1 < b.x0 || b.x1 < a.x0, `${name}: ${k} and ${m}`).toBe(true);
    }
  });

  it('a run counting up moves nothing, also past 9', () => {
    const wf = template('pair');
    for (const e of wf.edges) if (e.loop) e.max_traversals = 12;
    const at = (n: number) => geometry(buildScene(snapOf(wf, n), { cols: 160 }));
    expect(at(9)).toEqual(at(0));
    expect(at(12)).toEqual(at(0));
    expect(buildScene(snapOf(wf, 3)).routes.some((r) => r.label?.text.includes('↺  3/12'))).toBe(true);
  });

  it('picks the roomiest density that fits, and changes it only when another one is due', () => {
    const snap = snapOf(template('panel'));
    const widths = LAYOUT_MODES.map((m) => Math.max(...[...layoutIn(m, snap.nodes, snap.edges).boxes.values()].map((b) => b.x + b.w)));
    expect(widths[0]).toBeGreaterThan(widths[1]!);
    expect(widths[1]).toBeGreaterThanOrEqual(widths[2]!);
    expect(buildScene(snap, { cols: widths[0]! + 1 }).mode).toBe('wide');
    expect(buildScene(snap, { cols: widths[1]! + 1 }).mode).toBe('compact');
    expect(buildScene(snap, { cols: 80 }).mode).toBe('narrow');
    expect(buildScene(snapOf(template('gated')), { cols: 160 }).mode).toBe('compact'); // it scrolls anyway
    const s = buildScene(snap, { cols: 160 });
    expect(fitScene(snap, s, 158)).toBe(s);
    expect(fitScene(snap, s, 80).mode).toBe('narrow');
  });

  it('editing one branch leaves the order of its siblings alone', () => {
    const wf = template('panel', { coders: ['claude', 'agy', 'codex', 'claude'] });
    const order = (w: Raw) => [...buildScene(snapOf(w)).boxes.values()].filter((b) => b.id.startsWith('panel_')).sort((a, b) => a.y - b.y).map((b) => b.id);
    const before = order(wf);
    expect(before).toEqual(['panel_1', 'panel_2', 'panel_3', 'panel_4']);
    const longer = structuredClone(wf);
    longer.nodes.push({ id: 'check', type: 'shell' });
    longer.edges = longer.edges.map((e) => (e.from === 'panel_2.done' ? { from: 'panel_2.done', to: 'check' } : e));
    longer.edges.push({ from: 'check.ok', to: 'join_panel' });
    expect(order(longer)).toEqual(before);
  });

  it('ui.order puts siblings in the order the user chose', () => {
    const wf = template('panel');
    const want = ['panel_3', 'panel_1', 'panel_2'];
    for (const n of wf.nodes) if (want.includes(n.id)) n.ui = { order: want.indexOf(n.id) };
    const b = buildScene(snapOf(wf)).boxes;
    expect([...want].sort((x, y) => b.get(x)!.y - b.get(y)!.y)).toEqual(want);
  });

  it('nodes not wired up yet sit below the graph, clear of it', () => {
    const wf = template('panel');
    wf.nodes.push({ id: 'loose', type: 'agent' });
    const s = buildScene(snapOf(wf));
    expect(problems(s)).toEqual([]);
    expect(s.boxes.get('loose')!.y).toBeGreaterThan(s.boxes.get('panel_3')!.y);
  });

  it('coordinates count only when every node has them', () => {
    const wf = manual('panel');
    expect(buildScene(snapOf(wf)).mode).toBe('manual');
    expect(buildScene(snapOf(wf)).boxes.get('panel_1')).toMatchObject({ x: 28, y: 2 });
    delete wf.nodes[0]!.ui;
    expect(buildScene(snapOf(wf)).mode).not.toBe('manual');
  });
});
