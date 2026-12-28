/** Render real templates in different run states using the run canvas. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanvasApp } from '../../../src/canvas/app.ts';
import { Screen } from '../../../src/canvas/buffer.ts';
import { type GraphViewModel, followOf, graphOfRun } from '../../../src/canvas/graphModel.ts';
import { type Area, type Scene, SceneCache, type ViewState, clampView, drawGraph, palette } from '../../../src/canvas/renderer.ts';
import { type Key, Term } from '../../../src/canvas/term.ts';
import { screenView } from '../../../src/canvas/viewport.ts';
import { DemoDriver } from '../../../src/cli/demo.ts';
import { generateWorkflow } from '../../../src/cli/new.ts';
import type { DeliveryKind, NodeView, RunSnapshot } from '../../../src/schema/ipc.ts';
import { type Raw, runOf } from './graph.ts';

export const NOW = Date.parse('2026-12-27T12:00:00Z');
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

/** A run of a workflow, to be brought to where a test wants it. */
export class Run {
  readonly snap: RunSnapshot;
  constructor(snap: RunSnapshot) {
    this.snap = Object.assign(structuredClone(snap), { transitions: [], state: 'running', run_id: 'r1', workflow: 'wf' });
  }

  node(id: string): NodeView {
    const n = this.snap.nodes.find((x) => x.id === id);
    if (!n) throw new Error(`no step ${id}`);
    return n;
  }

  /** `id` is over with `status`, or in it now. */
  done(id: string, status = 'done', o: Partial<NodeView> = {}): this {
    Object.assign(this.node(id), { status, iter: 1, started_at: ago(900), finished_at: ago(700), ...o });
    return this;
  }
  now(id: string, status = 'working', o: Partial<NodeView> = {}): this {
    return this.done(id, status, { started_at: ago(65), finished_at: null, ...o });
  }

  /** `from.port>to` was the last transition (together with those of the same step). */
  went(edge: string, kind: DeliveryKind = 'forward', it = 1): this {
    this.snap.transitions!.push({ edgeId: this.edge(edge).id, fromIteration: it, generation: 0, kind, sequence: this.snap.transitions!.length } as never);
    return this;
  }
  count(edge: string, n: number): this {
    this.edge(edge).traversals = n;
    return this;
  }
  private edge(edge: string) {
    const e = this.snap.edges.find((x) => `${x.from}.${x.port}>${x.to}` === edge);
    if (!e) throw new Error(`no edge ${edge} among ${this.snap.edges.map((x) => `${x.from}.${x.port}>${x.to}`).join(' ')}`);
    return e;
  }

  graph(selected: string | null = null): GraphViewModel {
    return graphOfRun(this.snap, selected, NOW, followOf(this.snap));
  }
}

export type Template = 'team' | 'gated';
export const templateOf = (name: Template, coders = 2): Raw =>
  generateWorkflow(name, { coders: Array.from({ length: coders }, (_, i) => (i % 2 ? 'agy' : 'claude')) }) as unknown as Raw;
export const coderIds = (n: number): string[] => Array.from({ length: n }, (_, i) => `coder_${i + 1}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-calm-demo-'));
const driver = new DemoDriver(dir, 2 ** 30);
let demoSnap!: RunSnapshot;
await driver.subscribeCanvas('demo', 'x', (s) => (demoSnap = s));
driver.close();
fs.rmSync(dir, { recursive: true });

/** `rex-wf demo` at its tests. */
export function demoRun(): Run {
  const r = new Run(demoSnap);
  for (const n of r.snap.nodes) if (n.type !== 'start') Object.assign(n, { status: 'not reached', iter: 0, started_at: null, finished_at: null });
  for (const e of r.snap.edges) e.traversals = 0;
  return r.done('coder').now('test').went('coder.done>test');
}

/** `team` with its last coder still at work. */
export function teamRun(coders = 2): Run {
  const r = new Run(runOf(templateOf('team', coders))).done('start', 'out').done('planner');
  coderIds(coders).forEach((id, i) => (i < coders - 1 ? r.done(id) : r.now(id)));
  for (const e of r.snap.edges) if (e.from === 'planner' && e.to.startsWith('coder_')) r.went(`planner.${e.port}>${e.to}`);
  return r;
}

/** `gated` where the first coder used all its rounds, and the review waits for the user. */
export function gatedRun(coders = 2): Run {
  const r = new Run(runOf(templateOf('gated', coders))).done('start', 'out').done('planner', 'ready').done('plan_gate', 'approve');
  const last = { iter: 4 };
  for (const id of coderIds(coders)) r.done(id, 'done', last);
  r.done('join_coders', 'out', last).done('reviewer', 'revise_1', last).now('review_gate', 'waiting on you');
  r.count('reviewer.revise_1>coder_1', 3).went('reviewer.revise_1>coder_1', 'exhausted', 4);
  r.snap.state = 'paused';
  return r;
}

export interface Shot {
  g: GraphViewModel;
  scene: Scene;
  /** What of the scene is on screen, in scene cells. */
  seen: Scene;
  scr: Screen;
  area: Area;
  view: ViewState;
  rows: string[];
  /** Screen cell of a scene cell. */
  at(x: number, y: number): [number, number];
  sgr(x: number, y: number): string;
}

export interface ShotOptions { cols: number; rows: number; selected?: string | null; all?: boolean; view?: ViewState; cache?: SceneCache; dark?: boolean }

export function shoot(run: Run | GraphViewModel, o: ShotOptions): Shot {
  const g = run instanceof Run ? run.graph(o.selected ?? null) : run;
  const area = { x: 1, y: 3, w: o.cols - 2, h: o.rows - 5 };
  const scene = (o.cache ?? new SceneCache()).get(g, area.w, area.h);
  const view: ViewState = o.view ?? { ox: 0, oy: 0, selected: null };
  view.selected = o.selected ?? null;
  clampView(view, scene, area.w, area.h, g);
  const scr = new Screen(o.cols, o.rows);
  const sv = screenView(view, area);
  const seen = drawGraph(scr, g, scene, sv, palette(o.dark ?? true), area.y + area.h, { area, allRoutes: !!o.all });
  const back = (scr as unknown as { back: { sgr: string }[] }).back;
  return {
    g, scene, seen, scr, area, view,
    rows: Array.from({ length: o.rows }, (_, y) => Array.from({ length: o.cols }, (_, x) => scr.get(x, y)).join('')),
    at: (x, y) => [x - sv.ox, y - sv.oy],
    sgr: (x, y) => back[y * o.cols + x]!.sgr,
  };
}

export interface OpenRun {
  a: any;
  /** The IPC methods that were called, and their parameters. */
  calls: string[];
  sent: { method: string; params: any }[];
  screen(): string[];
  press(...keys: (Key | string)[]): Promise<void>;
  /** Where each card is on screen. */
  where(): Record<string, string>;
  mouse(x: number, y: number, o?: { release?: boolean; wheel?: number }): void;
  click(x: number, y: number): void;
  /** The run is there now. */
  update(run: Run): void;
}
export const key = (name: 'enter' | 'esc' | 'tab' | 'up' | 'down' | 'left' | 'right'): Key => ({ kind: 'key', name, shift: false });

/**
 * The run canvas on `run`, with no terminal, daemon or Rex. The clock is the test's (`vi.useFakeTimers`, at NOW).
 * `inspector`: as it starts. Without it (as after `i`) the graph has all the columns, which most tests of it are about.
 */
export function openRun(run: Run, cols = 140, rows = 40, { inspector = false } = {}): OpenRun {
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = inspector;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write() {}, off() {} } as unknown as NodeJS.WriteStream);
  a.term.probeTheme = async () => ({});
  const calls: string[] = [];
  const sent: OpenRun['sent'] = [];
  a.ipc = { call: async (method: string, params: unknown) => (calls.push(method), sent.push({ method, params }), { ok: true }), close() {} };
  a.rex = { openBlocks: async () => new Set() };
  a.online = true;
  a.scr.resize(cols, rows);
  const update = (r: Run) => a.update(Object.assign({ repo: '/r', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false, holds: [], overrides: [], generation: 1 }, structuredClone(r.snap)));
  update(run);
  const mouse: OpenRun['mouse'] = (x, y, o = {}) => a.onMouse({ x, y, button: 0, release: !!o.release, drag: false, wheel: o.wheel ?? 0 });
  return {
    a, calls, sent, update, mouse,
    screen: () => a.scr.dump().split('\n'),
    press: async (...keys) => { for (const k of keys) { await a.onKey(typeof k === 'string' ? { kind: 'char', ch: k, ctrl: false, alt: false } : k); a.render(); } },
    where: () => Object.fromEntries([...a.seen.boxes.values()].map((b: { id: string; x: number; y: number }) => [b.id, `${b.x - a.view.ox},${b.y - a.view.oy}`])),
    click: (x, y) => { mouse(x, y); mouse(x, y, { release: true }); },
  };
}
