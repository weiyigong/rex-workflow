/** The run monitor in motion: what an animation frame changes on screen, and what it must not touch. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { planOf } from '../../src/canvas/calm.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { placeNodes, routeCells, routeEdges } from '../../src/canvas/layout.ts';
import { FRAME_MS } from '../../src/canvas/motion.ts';
import { edgeTracks } from '../../src/canvas/motionView.ts';
import { SceneCache, buildScene, edgesOf, labelParts, palette } from '../../src/canvas/renderer.ts';
import { SpriteLayer, sceneToSprites, sgrToRgb } from '../../src/canvas/sprites.ts';
import { Term } from '../../src/canvas/term.ts';
import { contrast } from '../../src/canvas/theme.ts';
import { connectDaemon } from '../../src/engine/ipcClient.ts';
import type { DeliveryKind, EdgeDelivery, EdgeTransition, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { handoffs } from '../handoffs.ts';
import { type Raw, runOf } from './helpers/graph.ts';

vi.mock('../../src/canvas/layout.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/layout.ts')>();
  return { ...real, placeNodes: vi.fn(real.placeNodes), routeEdges: vi.fn(real.routeEdges) };
});
vi.mock('../../src/canvas/calm.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/calm.ts')>();
  return { ...real, planOf: vi.fn(real.planOf) };
});
/** Off: the layout by ranks, which draws the lines in and out of a join. */
const calm = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/canvas/flow.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/flow.ts')>();
  return { ...real, flowOf: (g: Parameters<typeof real.flowOf>[0]) => (calm.on ? real.flowOf(g) : null) };
});
vi.mock('../../src/engine/ipcClient.ts', async (original) => ({ ...(await original<object>()), connectDaemon: vi.fn() }));

const T0 = Date.parse('2026-12-21T12:00:00Z');
const SPIN = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
let tmp: string;
beforeEach(() => {
  calm.on = true;
  vi.useFakeTimers({ now: T0 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-motion-'));
  vi.stubEnv('REX_WF_STATE_DIR', tmp);
  vi.stubEnv('REX_BLOCK', '');
  vi.stubEnv('REX_WF_REDUCE_MOTION', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** start → code and lint → both (join) → ask → done; ask sends back to code, at most three times, then to help. */
const WF: Raw = {
  nodes: [
    { id: 'start', type: 'start' }, { id: 'code', type: 'agent', label: 'Write code', agent: 'a', prompt: 'p' }, { id: 'lint', type: 'shell', command: 'x' },
    { id: 'both', type: 'join' }, { id: 'ask', type: 'gate', label: 'Good enough' }, { id: 'done', type: 'end' }, { id: 'help', type: 'agent', agent: 'a', prompt: 'p' },
  ],
  edges: [
    { from: 'start.out', to: 'code' }, { from: 'start.out', to: 'lint' }, { from: 'code.done', to: 'both' }, { from: 'lint.ok', to: 'both' },
    { from: 'both.out', to: 'ask' }, { from: 'ask.approved', to: 'done' }, { from: 'ask.rejected', to: 'code', loop: true, max_traversals: 3, on_exhausted: 'help' },
  ],
};
const LOOP = 'ask.rejected->code';
const came = (edgeId: string, o: Partial<EdgeDelivery> = {}): EdgeDelivery => ({ edgeId, fromIteration: 1, generation: 1, kind: 'forward', ...o });
type O = { sent?: [string, DeliveryKind?][]; loops?: number; state?: string; wf?: Raw };
function snap(nodes: Record<string, Partial<NodeView>>, { sent = [], loops = 0, state = 'running', wf = WF }: O = {}): RunSnapshot {
  const r = runOf(wf, 0, (n) => (nodes[n.id] ? { iter: 1, started_at: new Date(T0).toISOString(), ...nodes[n.id] } : {}));
  return {
    ...r, run_id: 'r1', workflow: 'wf', state, detail: '', holds: [], overrides: [],
    edges: r.edges.map((e) => (e.loop ? { ...e, traversals: loops } : e)),
    transitions: sent.map(([edgeId, kind = 'forward'], i): EdgeTransition => ({ edgeId, kind, sequence: i + 1, fromIteration: 1, generation: 1 })),
  };
}
const CODING = snap({ start: { status: 'done' }, code: { status: 'working', arrivals: [came('start.out->code')] } }, { sent: [['start.out->code']] });

/** Rex.app's own colours, as seen in its windows. */
const LOOKS = {
  dark: { dark: true, fg: { r: 235, g: 235, b: 229 }, bg: { r: 37, g: 38, b: 37 } },
  light: { dark: false, fg: { r: 20, g: 20, b: 19 }, bg: { r: 250, g: 249, b: 245 } },
};

/** A monitor on a terminal that remembers what was written. */
function monitor(first: RunSnapshot | null, o: { pixels?: boolean; reduced?: boolean; cols?: number; rows?: number; light?: boolean; list?: boolean; inspector?: boolean } = {}) {
  vi.stubEnv('REX_WF_REDUCE_MOTION', o.reduced ? '1' : '');
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = !!o.inspector; // without it, the motion of the graph and the list, at their full width, and under a card
  let bytes = '';
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => void (bytes += s), off() {} } as unknown as NodeJS.WriteStream);
  a.ipc = { call: vi.fn(async () => ({ ok: true })), close() {} };
  if (o.pixels) a.pixels.layer = new SpriteLayer({ enabled: true, cell: { w: 8, h: 16 } });
  a.setTheme(LOOKS[o.light ? 'light' : 'dark']);
  a.listView = !!o.list;
  a.scr.resize(o.cols ?? 150, o.rows ?? 30);
  if (first) a.update(first);
  return {
    a,
    /** What was written since the last call. */
    written: () => { const s = bytes; bytes = ''; return s; },
    shown: (): string => a.scr.dump(),
    /** One entry per frame of `ms`: what `look` sees after it. */
    frames: <T>(ms: number, look: () => T): T[] => Array.from({ length: Math.ceil(ms / FRAME_MS) }, () => (vi.advanceTimersByTime(FRAME_MS), look())),
    box: (id: string) => { const [b, at] = [a.scene.boxes.get(id), a.graphRect()]; return { ...b, x: b.x - a.view.ox + at.x, y: b.y - a.view.oy + at.y }; },
    /** The screen cells of a drawn edge, in the order of its line. */
    way: (id: string): [number, number][] => {
      const at = a.graphRect();
      return routeCells(a.seen.routes.find((r: any) => edgesOf(r).includes(id)).points).map(([x, y]) => [x - a.view.ox + at.x, y - a.view.oy + at.y]);
    },
  };
}
type Monitor = ReturnType<typeof monitor>;

/** Everything that lays a graph out. */
const LAYOUTS = [planOf, placeNodes, routeEdges];
const forgetLayouts = () => LAYOUTS.forEach((f) => vi.mocked(f as typeof planOf).mockClear());
const laidOut = () => LAYOUTS.reduce((n, f) => n + vi.mocked(f as typeof planOf).mock.calls.length, 0);

/** Cells where a moving monitor differs from the still picture of the same run. */
function moved(m: Monitor, still: Monitor): { x: number; y: number; ch: string }[] {
  const out = [];
  for (let y = 0; y < m.a.scr.rows; y++) for (let x = 0; x < m.a.scr.cols; x++) if (m.a.scr.get(x, y) !== still.a.scr.get(x, y)) out.push({ x, y, ch: m.a.scr.get(x, y) });
  return out;
}

describe('an animation frame', () => {
  it.each([false, true])('changes cells and nothing else (pixels: %s)', (pixels) => {
    const m = monitor(CODING, { pixels });
    expect(m.written().includes('\x1b_G')).toBe(pixels);
    forgetLayouts();
    const [boxes, view] = [structuredClone(m.a.scene.boxes), { ...m.a.view }];
    const spin = m.box('code');
    const icons = m.frames(5000, () => m.a.scr.get(spin.x + 2, spin.y + 2));
    expect(new Set(icons).size).toBeGreaterThan(5);
    for (const i of icons) expect(i).toMatch(SPIN);
    const bytes = m.written();
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).not.toContain('\x1b_G');
    expect(bytes.length / 40).toBeLessThan(200); // a few cells each, never the screen
    expect(laidOut()).toBe(0);
    expect(m.a.ipc.call).not.toHaveBeenCalled();
    expect(m.a.scene.boxes).toEqual(boxes);
    expect(m.a.view).toEqual(view);
  });

  it('touches no border and no text of a box but its badge', () => {
    const [m, still] = [monitor(CODING), monitor(CODING, { reduced: true })];
    const b = m.box('code');
    const inBoxes = m.frames(3000, () => moved(m, still)).flat().filter(({ x, y }) => [...m.a.scene.boxes.keys()].some((id: string) => {
      const q = m.box(id);
      return x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h;
    }));
    expect(new Set(inBoxes.map(({ x, y }) => `${x - b.x},${y - b.y}`))).toEqual(new Set(['2,2']));
  });
});

describe('the frame timer', () => {
  const only = (status: string) => snap({ start: { status: 'done' }, ask: { status } });

  it('exists while something moves, once', () => {
    const m = monitor(CODING);
    expect(vi.getTimerCount()).toBe(1);
    m.a.render();
    m.a.update(CODING);
    expect(vi.getTimerCount()).toBe(1);
    // Nor does drawing put the next frame off.
    vi.advanceTimersByTime(FRAME_MS - 1);
    m.a.render();
    m.written();
    vi.advanceTimersByTime(1);
    expect(m.written()).not.toBe('');
  });

  it.each(['quiet', 'idle', 'waiting on you', 'needs you', 'queued'])('does not exist for a run that is %s', (status) => {
    monitor(only(status));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends with the run, after its last pulse', () => {
    const m = monitor(CODING);
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'done' }, done: { status: 'done' } }, { sent: [['start.out->code'], ['ask.approved->done']], state: 'ended' }));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not exist with reduced motion, which still shows states and times', () => {
    const m = monitor(CODING, { reduced: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(m.shown()).toContain('● 0s');
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'done' }, ask: { status: 'waiting on you' } }, { sent: [['start.out->code'], ['both.out->ask']] }));
    expect(vi.getTimerCount()).toBe(0);
    expect(m.shown()).toContain('◆ your call');
  });

  it('stops without the focus, leaving the still picture, and starts again with it', async () => {
    const [m, still] = [monitor(CODING), monitor(CODING, { reduced: true })];
    vi.advanceTimersByTime(FRAME_MS);
    expect(moved(m, still)).not.toEqual([]);
    await m.a.onFocus(false);
    expect(moved(m, still)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    m.a.term.probeTheme = async () => ({ fg: null, bg: null });
    await m.a.onFocus(true);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stops while a card or the help covers the graph', async () => {
    const m = monitor(snap({ code: { status: 'working' }, ask: { status: 'waiting on you' } }));
    m.a.view.selected = 'ask';
    const key = (k: object) => m.a.onKey({ ctrl: false, alt: false, shift: false, ...k });
    for (const open of [{ kind: 'key', name: 'enter' }, { kind: 'char', ch: '?' }]) {
      await key(open);
      expect(m.shown()).not.toMatch(SPIN);
      expect(vi.getTimerCount()).toBe(0);
      await key({ kind: 'key', name: 'esc' });
      expect(m.shown()).toMatch(SPIN);
      expect(vi.getTimerCount()).toBe(1);
    }
  });

  it('goes on beside the Inspector, also while a decision is made in it, and never writes there', async () => {
    const run = snap({ code: { status: 'working' }, ask: { status: 'waiting on you' } });
    const m = monitor(run, { inspector: true });
    const still = monitor(run, { inspector: true, reduced: true });
    const side = m.a.graphRect().x + m.a.graphRect().w;
    const key = (k: object) => Promise.all([m, still].map((x) => x.a.onKey({ ctrl: false, alt: false, shift: false, ...k })));
    for (const open of [null, { kind: 'char', ch: 'd' }]) {
      if (open) await key(open);
      expect([m.a.mode.kind, m.a.dock() !== null, vi.getTimerCount()]).toEqual([open ? 'card' : 'normal', true, 1]);
      const cells = m.frames(3000, () => moved(m, still)).flat();
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.filter((c) => c.x >= side)).toEqual([]);
      still.a.render();
    }
  });

  it('exists in the list only while a row in motion is on screen', () => {
    const m = monitor(null, { rows: 9 });
    m.a.listView = true;
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'working', arrivals: [came('start.out->code')] } }));
    m.a.view.selected = 'help'; // the last row
    m.a.render();
    expect(m.shown()).not.toMatch(SPIN);
    expect(vi.getTimerCount()).toBe(0);
    m.a.view.selected = 'code';
    m.a.render();
    expect(m.shown()).toMatch(SPIN);
    expect(vi.getTimerCount()).toBe(1);
    // A hand-off runs along a line, which a list does not have.
    m.a.update(snap({ ask: { status: 'quiet' } }));
    m.a.update(snap({ ask: { status: 'quiet' } }, { sent: [['both.out->ask']] }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('exists in the graph only while the node or a line that feeds it is in view', () => {
    const m = monitor(CODING, { cols: 34 });
    const at = (id: string) => {
      m.a.select(id);
      m.a.render();
      return vi.getTimerCount();
    };
    expect(at('code')).toBe(1);
    expect(at('ask')).toBe(0);
    expect(m.a.seen.boxes.has('code')).toBe(false);
    m.written();
    vi.advanceTimersByTime(3000);
    expect(m.written()).toBe('');
    expect(at('code')).toBe(1);
  });

  it('does not exist for a gate that is over, though its choice is called "working"', () => {
    const at = new Date(T0).toISOString();
    const m = monitor(snap({ ask: { status: 'working', finished_at: at, arrivals: [came('both.out->ask')] }, help: { status: 'quiet' } }));
    expect(vi.getTimerCount()).toBe(0);
    expect(m.a.ticking()).toBe(false);
    expect(m.shown()).not.toMatch(/● (working )?\d+s/);
  });

  it('is gone after quitting', () => {
    const m = monitor(CODING);
    m.a.quit();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('markers', () => {
  /** Where the head of a pulse (●) was, frame by frame, as places on the line of `edge`. */
  const follow = (before: RunSnapshot, after: RunSnapshot, edge: string) => {
    const [m, still] = [monitor(before), monitor(before, { reduced: true })];
    m.a.update(after);
    still.a.update(after);
    const way = m.way(edge).map(String);
    const at: number[] = [];
    for (const cells of [moved(m, still), ...m.frames(600, () => moved(m, still))]) {
      const dots = cells.filter((c) => /[●•]/.test(c.ch));
      for (const c of dots) expect(way, `${c.ch} at ${c.x},${c.y}`).toContain(`${c.x},${c.y}`);
      for (const c of dots) if (c.ch === '●') at.push(way.indexOf(`${c.x},${c.y}`));
    }
    return { m, still, way: m.way(edge), at };
  };
  const waiting = { start: { status: 'done' }, code: { status: 'done' }, lint: { status: 'ok' }, both: { status: 'done' }, ask: { status: 'waiting on you' } };
  const past: [string][] = [['start.out->code']];

  it('cross a line from its source to its target, and leave what they passed as it was', () => {
    const { m, still, way, at } = follow(snap({ ...waiting, ask: { status: 'not reached', iter: 0 } }, { sent: past }), snap(waiting, { sent: [...past, ['both.out->ask']] }), 'both.out->ask');
    expect(at.length).toBeGreaterThan(3);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect([at[0], at.at(-1)]).toEqual([0, way.length - 1]);
    vi.advanceTimersByTime(3000);
    expect(m.shown()).toBe(still.shown());
  });

  it.each([80, 120])('leave a gate where its line does, at its border (%i columns)', (cols) => {
    const solo = JSON.parse(fs.readFileSync('test/fixtures/templates/solo.json', 'utf8')) as Raw;
    const scene = buildScene(graphOfRun(runOf(solo)), { cols });
    const gate = scene.boxes.get('land_gate')!;
    const track = edgeTracks(scene).get('land_gate.approved->land')!;
    expect(track.length).toBeGreaterThan(1); // it moves
    expect(track[0]).toEqual([gate.x + gate.w, track.at(-1)![1]]);
    for (const l of scene.routes.flatMap(labelParts)) for (const [x, y] of track) expect(y === l.y && x >= l.x && x < l.x + l.text.length).toBe(false);
  });

  it('go back along the lane of a loop, and by the line of a used-up one', () => {
    const redo = snap({ ...waiting, ask: { status: 'rejected' } }, { sent: [...past, [LOOP, 'loop']], loops: 1 });
    const back = follow(snap(waiting, { sent: past }), redo, LOOP);
    const xs = back.at.map((i) => back.way[i]![0]);
    expect(xs).toEqual([...xs].sort((x, y) => y - x));
    expect(xs[0]! - xs.at(-1)!).toBeGreaterThan(8);
    expect(back.way.at(-1)![0]).toBeLessThan(back.m.box('ask').x);
    const out = follow(snap(waiting, { sent: past, loops: 3 }), snap({ ...waiting, ask: { status: 'rejected' } }, { sent: [...past, [LOOP, 'exhausted']], loops: 3 }), `${LOOP}~exhausted`);
    expect(out.at.length).toBeGreaterThan(3);
  });

  it('feed a node behind a join only from the input that made it fire', () => {
    calm.on = false;
    const s = snap({ ...waiting, ask: { status: 'done' }, help: { status: 'working', arrivals: [came('both.out->ask', { via: [came('lint.ok->both')] })] } });
    const [m, still] = [monitor(s), monitor(s, { reduced: true })];
    const cells = new Set(m.frames(2400, () => moved(m, still)).flat().filter((c) => c.ch === '•').map((c) => `${c.x},${c.y}`));
    const on = (id: string) => m.way(id).map(String).filter((c) => cells.has(c)).length;
    const fresh = new Set([...m.way('both.out->ask'), ...m.way('lint.ok->both')].map(String));
    expect(on('both.out->ask')).toBeGreaterThan(0);
    expect(on('lint.ok->both')).toBeGreaterThan(0);
    expect([...cells].filter((c) => !fresh.has(c))).toEqual([]);
  });

  it.each([true, false])('stay out of the header, the footer and every label (calm: %s)', (on) => {
    calm.on = on;
    const s = snap({ code: { status: 'working', iter: 2, arrivals: [came(LOOP, { kind: 'loop' })] } }, { loops: 1, sent: [[LOOP, 'loop']] });
    const [m, still] = [monitor(s, { rows: 12, cols: 80 }), monitor(s, { rows: 12, cols: 80, reduced: true })];
    let dots = 0;
    const v0 = m.a.graphRect();
    for (let oy = 0; oy < 8; oy++) {
      for (const v of [m, still]) (v.a.view.oy = oy, v.a.render());
      const label = still.shown().split('\n').map((l) => /↺ (Rejected · )?1\/3/.exec(l)).map((q) => (q ? [q.index, q.index + q[0].length] : null));
      for (const { x, y, ch } of m.frames(2400, () => moved(m, still)).flat()) {
        if (ch === '•') dots++;
        expect(y).toBeGreaterThan(1);
        expect(y).toBeLessThan(v0.y + v0.h);
        if (label[y]) expect(x < label[y]![0]! || x >= label[y]![1]!).toBe(true);
      }
    }
    expect(dots).toBeGreaterThan(0);
  });
});

describe('what is state, not motion', () => {
  it('a status or a count moves no box and lays nothing out', () => {
    const m = monitor(CODING);
    const { boxes, routes } = m.a.scene;
    const lines = routes.map((r: any) => r.points);
    forgetLayouts();
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'working', iter: 2 }, ask: { status: 'rejected' } }, { loops: 2, sent: [[LOOP, 'loop']] }));
    expect(m.shown()).toContain('↺ 2/3');
    expect(m.shown()).toContain('0s · try 2');
    expect(m.a.scene.boxes).toEqual(boxes);
    expect(m.a.scene.routes.map((r: any) => r.points)).toEqual(lines);
    // Without a new count nothing is even laid out, and by ranks not with one either.
    const { scene } = m.a;
    forgetLayouts();
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'done', iter: 2 }, ask: { status: 'working' } }, { loops: 2 }));
    expect(m.a.scene).toBe(scene);
    expect(laidOut()).toBe(0);
    calm.on = false;
    const old = monitor(CODING);
    const was = old.a.scene.boxes;
    forgetLayouts();
    old.a.update(snap({ code: { status: 'working', iter: 2 } }, { loops: 2 }));
    old.a.select('ask');
    old.a.render();
    expect(old.shown()).toContain('↺ Rejected · 2/3');
    expect(old.a.scene.boxes).toBe(was);
    expect(laidOut()).toBe(0);
    old.a.scr.resize(60, 30);
    old.a.render();
    expect(placeNodes).toHaveBeenCalled(); // another width may need another density
  });

  it('a call stands out from the start and stays so', () => {
    // Bold and in the colour for it, in the list with the mark of its kind.
    const p = palette(true, LOOKS.dark);
    for (const [list, words, ink] of [[false, 'needs', p.needs], [true, '◉', p.sel.needs]] as const) expect(monitor(snap({ code: { status: 'needs you' } }), { list }).written()).toMatch(new RegExp(`\\x1b\\[0;1;${ink}(;48;[\\d;]+)?m${words}`));
  });
});

describe('badges in the colours of the terminal', () => {
  type Rgb = { r: number; g: number; b: number };
  const over = (top: Rgb, a: number, under: Rgb): Rgb => ({ r: top.r * a + under.r * (1 - a), g: top.g * a + under.g * (1 - a), b: top.b * a + under.b * (1 - a) });

  const GATED = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/templates/gated.json'), 'utf8')) as Raw;
  type Image = { x: number; y: number; w: number; h: number; rgba: Uint8Array };
  const decoded = new Map<string, Uint8Array>();
  /** Every image as it was sent, lines first, in screen pixels. */
  function images(m: Monitor): Image[] {
    const [layer, view, area] = [m.a.pixels.layer, m.a.view, m.a.graphRect()];
    const image = (x: number, y: number, i: { width: number; height: number; payload: string }): Image => {
      if (!decoded.has(i.payload)) decoded.set(i.payload, inflateSync(Buffer.from(i.payload, 'base64')));
      return { x: (x - view.ox + area.x) * 8, y: (y - view.oy + area.y) * 16, w: i.width, h: i.height, rgba: decoded.get(i.payload)! };
    };
    const [edges, nodes] = [[...layer.edgeStates.values()], [...layer.nodeStates]] as [any[], [string, any][]];
    return [...edges.map((e) => image(e.x, e.y, e)), ...nodes.map(([id, n]) => image(m.a.scene.boxes.get(id).x, m.a.scene.boxes.get(id).y, layer.nodeImages.get(n.key)))];
  }

  /**
   * The cells of a badge as Rex.app shows them: every sprite at z=-1, of a step or of a line, is over the
   * background of a cell and under its text. `contrast` is the worst that the text has to any pixel behind it.
   */
  function badge(m: Monitor, id: string, words: string, look: (typeof LOOKS)['dark']) {
    const { a } = m;
    const lines = m.shown().split('\n');
    const y = a.listView ? lines.findIndex((l, i) => i > 1 && i < lines.length - 2 && l.includes(words)) : m.box(id).y + 2;
    const x = lines[y]!.indexOf(words, a.listView ? 0 : m.box(id).x);
    expect(x, `${words} in ${lines[y]}`).toBeGreaterThanOrEqual(0);
    const covers = !a.listView && a.pixels.on ? images(m).filter((i) => i.y <= y * 16 && i.y + i.h >= (y + 1) * 16) : [];
    return Array.from({ length: words.length }, (_, i) => {
      const { sgr } = a.scr.shown(y * a.scr.cols + x + i) as { sgr: string };
      const m2 = /^(1;)?(38;2;[\d;]+?)(?:;(48;2;[\d;]+))?$/.exec(sgr);
      expect(m2, `style ${sgr}`).not.toBeNull(); // the colours by name, nothing inverse, nothing faint
      const [fg, bg] = [sgrToRgb(m2![2]!, look.fg), sgrToRgb(m2![3], look.bg)];
      let worst = contrast(fg, bg);
      const seen = covers.filter((s) => s.x < (x + i + 1) * 8 && s.x + s.w > (x + i) * 8);
      if (seen.length) for (let py = y * 16; py < (y + 1) * 16; py++) for (let px = (x + i) * 8; px < (x + i + 1) * 8; px++) {
        let c = bg;
        for (const s of seen) {
          const at = ((py - s.y) * s.w + px - s.x) * 4;
          if (px >= s.x && px < s.x + s.w && s.rgba[at + 3]) c = over({ r: s.rgba[at]!, g: s.rgba[at + 1]!, b: s.rgba[at + 2]! }, s.rgba[at + 3]! / 255, c);
        }
        if (c !== bg) worst = Math.min(worst, contrast(fg, c));
      }
      return { bold: !!m2![1], fg: m2![2]!, bg: m2![3] ?? null, contrast: worst };
    });
  }

  const cases = (['dark', 'light'] as const).flatMap((theme) => [[theme, 'cells'], [theme, 'pixels'], [theme, 'list']] as const);

  it.each(cases)('what calls for you can be read in every phase of its pulse, selected or not (%s, %s)', (theme, tier) => {
    const look = LOOKS[theme];
    const p = palette(look.dark, look);
    const list = tier === 'list';
    for (const [id, status, icon, wf] of [
      ['code', 'needs you', '◉ blocked', WF], ['ask', 'waiting on you', '◇ decision', WF], ['plan_gate', 'waiting on you', '◇ decision', GATED], ['coder_1', 'needs you', '◉ blocked', GATED],
    ] as const) for (const selected of [id, 'start']) {
      const words = list ? icon : 'needs you';
      const q = list && selected === id ? p.sel : p;
      const m = monitor(snap({ start: { status: 'done' } }, { wf }), { light: theme === 'light', pixels: tier === 'pixels', list, ...(wf === GATED ? { cols: 213, rows: 45 } : {}) });
      m.a.update(snap({ start: { status: 'done' }, [id]: { status } }, { wf }));
      m.a.view.selected = selected;
      m.a.render();
      const inks = new Set<string>();
      for (const cells of [badge(m, id, words, look), ...m.frames(2000, () => badge(m, id, words, look))]) {
        for (const c of cells) expect(c.contrast, `${words} ${c.fg} on ${c.bg}`).toBeGreaterThanOrEqual(4.5);
        for (const c of cells) expect(c.bold).toBe(true);
        // Color says a state only: the words have no plate of their own, just the fill of what is selected.
        for (const c of cells) expect(c.bg).toBe(selected === id && tier !== 'pixels' ? (list ? p.selBg : p.raisedBg) : null);
        expect(new Set(cells.map((c) => c.fg)).size).toBe(1);
        inks.add(cells[0]!.fg);
      }
      expect([...inks].sort()).toEqual([q.muted, q.needs].sort()); // it does pulse
      expect(badge(m, id, words, look)[0]!.fg).toBe(q.needs); // and rests lit
    }
  });

  it.each(cases)('what just finished well can be read while it says so (%s, %s)', (theme, tier) => {
    const look = LOOKS[theme];
    const all = palette(look.dark, look);
    const p = tier === 'list' ? all.sel : all; // its row is the one in use
    const words = tier === 'list' ? '✓ done' : '✓ 0s';
    const m = monitor(snap({ code: { status: 'working' } }), { light: theme === 'light', pixels: tier === 'pixels', list: tier === 'list' });
    m.a.update(snap({ code: { status: 'done' } }));
    // The check alone is green: a theme's own green is too weak for words on a light background.
    badge(m, 'code', words, look).forEach((c, i) => {
      if (i !== 1) expect(c).toMatchObject({ bold: true, fg: i ? p.muted : p.ok });
      expect(c.contrast).toBeGreaterThanOrEqual(4.5);
    });
    vi.advanceTimersByTime(2000);
    const still = badge(m, 'code', words, look);
    expect(still[0]).toMatchObject({ bold: false, fg: p.ok });
    for (const c of still) expect(c.contrast).toBeGreaterThanOrEqual(4.5);
    if (tier !== 'list') for (const c of still.slice(2)) expect(c).toMatchObject({ bold: false, fg: p.muted }); // the check alone is green
  });

  it('sprites cover no word of a card: only its border and its fill are drawn', () => {
    const m = monitor(snap({ code: { status: 'needs you' } }), { pixels: true });
    const { nodes } = sceneToSprites(m.a.graph, m.a.seen, m.a.view, m.a.p, LOOKS.dark, { cols: 150, rows: 27 });
    expect(nodes.map((n) => n.id).sort()).toEqual(['ask', 'code', 'help', 'lint']); // a marker is a glyph
    for (const n of nodes) expect(!!n.fill).toBe(n.id === m.a.graph.selection);
  });
});

describe('a box over the graph', () => {
  const RUN = snap({ start: { status: 'done' }, code: { status: 'needs you', holds: [{ id: 'h', reason: 'timeout', detail: 'x' }] as never }, ask: { status: 'waiting on you' } });
  const key = (k: object) => ({ ctrl: false, alt: false, shift: false, ...k });

  it.each([
    ['the help', 'code', { kind: 'char', ch: '?' }],
    ['the recovery menu', 'code', { kind: 'char', ch: 'r' }],
    ['a decision card', 'ask', { kind: 'key', name: 'enter' }],
  ])('%s hides every sprite, and the cells draw all shapes and lines around it', async (_name, node, open) => {
    const [px, cells] = [monitor(RUN, { pixels: true }), monitor(RUN)];
    for (const m of [px, cells]) {
      m.a.view.selected = node;
      m.a.render();
    }
    const [before, layer] = [px.shown(), px.a.pixels.layer as SpriteLayer];
    const b = px.box('code');
    expect(px.a.scr.get(b.x, b.y)).toBe(' '); // the sprite has it
    for (const m of [px, cells]) await m.a.onKey(key(open));
    expect(px.a.overlayOpen()).toBe(true);
    expect(px.shown()).toBe(cells.shown());
    expect(px.a.scr.get(b.x, b.y)).toBe('╭');
    expect(px.shown()).toMatch(/○─|─◎/); // the lines too
    expect([...(layer as any).nodeStates.values(), ...(layer as any).edgeStates.values()].every((s) => s.placed === null)).toBe(true);
    await px.a.onKey(key({ kind: 'key', name: 'esc' }));
    expect(px.shown()).toBe(before);
    expect(layer.stats.placed.length).toBeGreaterThan(0);
  });
});

describe('the list', () => {
  it.each([[30, false], [7, true]])('turns the spinner in the row of its node (%i rows)', (rows, scrolled) => {
    const m = monitor(null, { rows });
    m.a.listView = true;
    m.a.update(snap({ help: { status: 'working' } }));
    expect(m.a.list.scroll > 0).toBe(scrolled);
    const rowsOf = m.frames(1000, () => m.shown().split('\n').filter((l) => SPIN.test(l)));
    for (const r of rowsOf) {
      expect(r).toHaveLength(1);
      expect(r[0]).toMatch(/^❯ . working +help .* \d+s$/);
    }
    expect(new Set(rowsOf.map(String)).size).toBeGreaterThan(5);
  });
});

/** A terminal and a Rex that answer at once, for a canvas that really runs. */
function running(first: RunSnapshot) {
  const m = monitor(null);
  Object.assign(m.a.term, { enter() {}, leave() {}, probeTheme: async () => ({ fg: null, bg: null }), probeGraphics: async () => ({ kitty: false, cell: null }) });
  Object.defineProperties(m.a.term, { cols: { get: () => 150 }, rows: { get: () => 30 } });
  m.a.rex = { openBlocks: async () => new Set(), blockExists: async () => true };
  let current = first;
  const subs: ((s: RunSnapshot) => void)[] = [];
  const ipc = () => ({ call: vi.fn(async (): Promise<unknown> => ({ ok: true })), close() {}, subscribeCanvas: async (_r: string, _c: string, on: (s: RunSnapshot) => void) => (subs.push(on), on(current)) });
  return { ...m, ipc, subs, push: (s: RunSnapshot) => (current = s, subs.at(-1)!(s)), set: (s: RunSnapshot) => (current = s) };
}

describe('a canvas that runs', () => {
  it.each(['probeTheme', 'probeGraphics'])('stands still if it lost the focus while it started (%s)', async (probe) => {
    const m = running(CODING);
    const answer = m.a.term[probe];
    m.a.term[probe] = async () => (m.a.term.feed('\x1b[O'), answer());
    const done = m.a.run(m.ipc());
    await vi.advanceTimersByTimeAsync(3000);
    expect(m.shown()).toContain('● 3s');
    expect(m.written()).not.toMatch(SPIN);
    m.a.term[probe] = answer;
    m.a.term.feed('\x1b[I');
    await vi.advanceTimersByTimeAsync(FRAME_MS);
    expect(m.written()).toMatch(SPIN);
    m.a.quit();
    await done;
  });

  it('counts the seconds of a node at work, and is silent once the run has ended', async () => {
    const m = running(CODING);
    const done = m.a.run(m.ipc());
    await vi.advanceTimersByTimeAsync(0);
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      seen.push(/ (\d+s) /.exec(m.shown())?.[1]);
    }
    expect(seen).toEqual(['1s', '2s', '3s']);
    m.a.listView = true; // which also times what has not finished
    m.push(snap({ code: { status: 'cancelled' } }, { state: 'ended', sent: [['start.out->code']] }));
    await vi.advanceTimersByTimeAsync(3000);
    m.written();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(m.written()).toBe('');
    m.a.quit();
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stands still while the daemon does not answer: no time goes on, no spinner turns and nothing is written for them', async () => {
    const m = running(CODING);
    const [one, two] = [m.ipc(), m.ipc()];
    vi.mocked(connectDaemon).mockResolvedValueOnce(one as never);
    const done = m.a.run();
    await vi.advanceTimersByTimeAsync(5500);
    expect(m.shown()).toContain(' 5s ');
    one.call.mockRejectedValue(new Error('gone'));
    vi.mocked(connectDaemon).mockRejectedValue(new Error('none'));
    await vi.advanceTimersByTimeAsync(5000);
    // It was heard last five seconds after the start, and that is what is on the screen.
    const heard = new Date(T0 + 5000).toTimeString().slice(0, 5);
    expect(m.shown().split('\n')[0]).toContain(`○ offline · ${heard}`);
    for (const listView of [false, true]) {
      m.a.listView = listView;
      m.a.render();
      const seen = m.shown();
      expect(seen).toContain(' 5s');
      expect(seen).not.toMatch(SPIN);
      m.written();
      await vi.advanceTimersByTimeAsync(4000); // until it tries again
      expect(m.shown()).toBe(seen);
      expect(m.written()).toBe('');
      await vi.advanceTimersByTimeAsync(1000);
      expect(m.shown().split('\n').slice(1, -1)).toEqual(seen.split('\n').slice(1, -1));
    }
    vi.mocked(connectDaemon).mockResolvedValueOnce(two as never);
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.shown().split('\n')[0]).toContain('● live');
    const [, now] = / (\d+)s/.exec(m.shown().split('\n').slice(1).join('\n'))!;
    expect(Number(now)).toBe(Math.floor((Date.now() - T0) / 1000));
    await vi.advanceTimersByTimeAsync(1000);
    expect(m.shown()).toContain(` ${Number(now) + 1}s`);
    expect(m.written()).toMatch(SPIN);
    m.a.quit();
    await done;
  });

  it('is not live again before the daemon shows it the run: a connection that only answers is given up', async () => {
    const m = running(CODING);
    const one = m.ipc();
    const refusing = () => ({ ...m.ipc(), close: vi.fn(), subscribeCanvas: vi.fn(async () => { throw new Error('unknown run'); }) });
    const refused = [refusing(), refusing(), refusing()];
    vi.mocked(connectDaemon).mockReset().mockResolvedValueOnce(one as never);
    for (const c of refused) vi.mocked(connectDaemon).mockResolvedValueOnce(c as never);
    const done = m.a.run();
    await vi.advanceTimersByTimeAsync(5500);
    one.call.mockRejectedValue(new Error('gone'));
    for (const [i, c] of refused.entries()) {
      await vi.advanceTimersByTimeAsync(5000);
      expect(m.shown().split('\n')[0], `try ${i}`).toContain('○ offline');
      expect(m.shown(), `try ${i}`).toContain(' 5s');
      expect(m.shown()).not.toMatch(SPIN);
      expect(c.subscribeCanvas).toHaveBeenCalledTimes(1);
      expect(c.close).toHaveBeenCalledTimes(1);
    }
    // Nothing is sent meanwhile, and it says so.
    await expect(m.a.desk.submit({} as never)).rejects.toThrow('daemon is not reachable');
    vi.mocked(connectDaemon).mockResolvedValueOnce(m.ipc() as never);
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.shown().split('\n')[0]).toContain('● live');
    m.a.quit();
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows a card at work with its dot at rest while it is cut off, and what it wrote then and after has no hand-off in it', async () => {
    const m = running(CODING);
    const [one, two] = [m.ipc(), m.ipc()];
    vi.mocked(connectDaemon).mockReset().mockResolvedValueOnce(one as never).mockRejectedValueOnce(new Error('none')).mockResolvedValueOnce(two as never);
    const done = m.a.run();
    await vi.advanceTimersByTimeAsync(5500);
    m.written();
    one.call.mockRejectedValue(new Error('gone'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.shown()).toContain('● 5s');
    await vi.advanceTimersByTimeAsync(5000);
    const again = m.written();
    expect(again).toMatch(/○ offline[^]*● live[^]*[⠁-⣿]/);
    expect(again.replaceAll('● live', '')).toContain('●');
    expect(handoffs(again)).toEqual([]);
    // One that is on its way is told from that dot.
    m.push(snap({ start: { status: 'done' }, code: { status: 'working', arrivals: [came('start.out->code')] }, lint: { status: 'working' } }, { sent: [['start.out->code'], ['start.out->lint']] }));
    await vi.advanceTimersByTimeAsync(FRAME_MS * 3);
    expect(handoffs(m.written(), again)).not.toEqual([]);
    m.a.quit();
    await done;
  });

  it('replays nothing after a lost connection', async () => {
    const waiting = (sent: O['sent']) => snap({ code: { status: 'quiet' } }, { sent });
    const m = running(waiting([['start.out->code']]));
    const [one, two] = [m.ipc(), m.ipc()];
    vi.mocked(connectDaemon).mockResolvedValueOnce(one as never).mockResolvedValueOnce(two as never);
    const done = m.a.run();
    await vi.advanceTimersByTimeAsync(0);
    one.call.mockRejectedValue(new Error('gone'));
    m.set(waiting([['start.out->code'], ['code.done->both']]));
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.subs).toHaveLength(2);
    const pulses = () => m.shown().split('\n').slice(2, -2).join('').split('●').length - 1;
    expect(pulses()).toBe(0);
    m.push(waiting([['start.out->code'], ['code.done->both'], ['both.out->ask']]));
    expect(pulses()).toBe(1);
    m.a.quit();
    await done;
  });
});

describe('the scene cache', () => {
  const FIXTURES = ['templates', 'templates-manual'].flatMap((dir) => fs.readdirSync(path.resolve('test/fixtures', dir)).map((f) => path.join('test/fixtures', dir, f)));

  it.each(FIXTURES)('gives what a new layout would, for any counts and widths: %s', (file) => {
    const wf = JSON.parse(fs.readFileSync(file, 'utf8')) as Raw;
    const cache = new SceneCache();
    for (const cols of [160, 80, 160, 300]) {
      for (const count of [() => 0, () => 1, (i: number) => i % 3, () => 2, () => 11]) {
        const s = runOf(wf);
        const g = graphOfRun({ ...s, edges: s.edges.map((e, i) => (e.loop ? { ...e, traversals: count(i) } : e)) });
        expect(cache.get(g, cols)).toEqual(buildScene(g, { cols }));
      }
    }
    const g = graphOfRun(runOf(wf, 1));
    const scene = cache.get(g, 300);
    expect(cache.get({ ...g, selection: 'x', nodes: g.nodes.map((n) => ({ ...n, badge: null, muted: false })) }, 300)).toBe(scene);
    vi.mocked(routeEdges).mockClear();
    cache.get(graphOfRun(runOf(wf, 2)), 300);
    expect(routeEdges).not.toHaveBeenCalled();
  });
});

describe('the screen overlay', () => {
  const lineOf = (s: Screen) => s.flush().replace(/\x1b\[\?2026[hl]/g, '');

  it('shows over the drawn cells and gives them back', () => {
    const s = new Screen(6, 1);
    s.text(0, 0, 'abcdef', { fg: '31' });
    s.flush();
    s.overlay(1, 0, '•', { bold: true });
    s.overlay(2, 0, 'X');
    s.overlay(3, 0, null, { inverse: true });
    expect(s.dump()).toBe('a•Xdef');
    expect(s.get(1, 0)).toBe('•');
    expect(lineOf(s)).toBe('\x1b[1;2H\x1b[0;1m•\x1b[0;31mX\x1b[0;7md\x1b[0m');
    s.clearOverlay();
    expect(s.dump()).toBe('abcdef');
    expect(lineOf(s)).toBe('\x1b[1;2H\x1b[0;31mbcd\x1b[0m');
    expect(s.flush()).toBe('');
  });

  it('splits no wide glyph, takes none, and does not outlive a resize', () => {
    const s = new Screen(5, 1);
    s.text(0, 0, '中ab');
    s.overlay(0, 0, 'x');
    s.overlay(1, 0, 'x');
    s.overlay(2, 0, '中');
    s.overlay(9, 0, 'x');
    expect(s.dump()).toBe('中ab');
    s.overlay(2, 0, 'x');
    expect(s.dump()).toBe('中xb');
    s.resize(5, 1);
    s.text(0, 0, 'hello');
    expect(s.dump()).toBe('hello');
  });
});
