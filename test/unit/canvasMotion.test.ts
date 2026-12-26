/** The run monitor in motion: what an animation frame changes on screen, and what it must not touch. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { exitRun, placeNodes, routeCells, routeEdges } from '../../src/canvas/layout.ts';
import { FRAME_MS } from '../../src/canvas/motion.ts';
import { edgeTracks } from '../../src/canvas/motionView.ts';
import { SceneCache, buildScene, palette, stateBadge } from '../../src/canvas/renderer.ts';
import { rasterEdge } from '../../src/canvas/sdf.ts';
import { SpriteLayer, contrast, sceneToSprites, sgrToRgb } from '../../src/canvas/sprites.ts';
import { Term } from '../../src/canvas/term.ts';
import { connectDaemon } from '../../src/engine/ipcClient.ts';
import type { DeliveryKind, EdgeDelivery, EdgeTransition, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { type Raw, runOf } from './helpers/graph.ts';

vi.mock('../../src/canvas/layout.ts', async (original) => {
  const real = await original<typeof import('../../src/canvas/layout.ts')>();
  return { ...real, placeNodes: vi.fn(real.placeNodes), routeEdges: vi.fn(real.routeEdges) };
});
vi.mock('../../src/engine/ipcClient.ts', async (original) => ({ ...(await original<object>()), connectDaemon: vi.fn() }));

const T0 = Date.parse('2026-12-21T12:00:00Z');
const SPIN = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
let tmp: string;
beforeEach(() => {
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
    { id: 'start', type: 'start' }, { id: 'code', type: 'agent', agent: 'a', prompt: 'p' }, { id: 'lint', type: 'shell', command: 'x' },
    { id: 'both', type: 'join' }, { id: 'ask', type: 'gate' }, { id: 'done', type: 'end' }, { id: 'help', type: 'agent', agent: 'a', prompt: 'p' },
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
function monitor(first: RunSnapshot | null, o: { pixels?: boolean; reduced?: boolean; cols?: number; rows?: number; light?: boolean; list?: boolean } = {}) {
  vi.stubEnv('REX_WF_REDUCE_MOTION', o.reduced ? '1' : '');
  const a = new CanvasApp('r1') as any;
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
    box: (id: string) => { const b = a.scene.boxes.get(id); return { ...b, x: b.x - a.view.ox, y: b.y - a.view.oy }; },
    /** The screen cells of a drawn edge, in the order of its line. */
    way: (id: string): [number, number][] => {
      const r = a.scene.routes.find((e: any) => e.edge.id === id);
      return routeCells([...exitRun(r, a.scene.boxes), ...r.points]).map(([x, y]) => [x - a.view.ox, y - a.view.oy]);
    },
  };
}
type Monitor = ReturnType<typeof monitor>;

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
    vi.mocked(placeNodes).mockClear();
    vi.mocked(routeEdges).mockClear();
    const [boxes, view] = [structuredClone(m.a.scene.boxes), { ...m.a.view }];
    const spin = m.box('code');
    const icons = m.frames(5000, () => m.a.scr.get(spin.x + 2, spin.y + 2));
    expect(new Set(icons).size).toBeGreaterThan(5);
    for (const i of icons) expect(i).toMatch(SPIN);
    const bytes = m.written();
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes).not.toContain('\x1b_G');
    expect(bytes.length / 40).toBeLessThan(200); // a few cells each, never the screen
    expect(placeNodes).not.toHaveBeenCalled();
    expect(routeEdges).not.toHaveBeenCalled();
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

  it('exists in the list only while a row in motion is on screen', () => {
    const m = monitor(null, { rows: 7 });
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
    const m = monitor(CODING, { cols: 12 });
    m.a.view.selected = null; // which the view would follow
    const [code, line] = [m.a.scene.boxes.get('code'), edgeTracks(m.a.scene).get('start.out->code')!];
    const at = (ox: number) => {
      m.a.view.ox = ox;
      m.a.render();
      expect(m.a.view.ox).toBe(ox);
      return vi.getTimerCount();
    };
    expect(at(0)).toBe(1);
    expect(at(line.at(-1)![0])).toBe(1);
    expect(at(code.x + 2)).toBe(1); // its icon is in the first column
    expect(at(code.x + 3)).toBe(0);
    m.written();
    vi.advanceTimersByTime(3000);
    expect(m.written()).toBe('');
    expect(at(0)).toBe(1);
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

  it.each([80, 120])('leave a gate where its line does, at its diamond (%i columns)', (cols) => {
    const solo = JSON.parse(fs.readFileSync('test/fixtures/templates/solo.json', 'utf8')) as Raw;
    const scene = buildScene(graphOfRun(runOf(solo)), { cols });
    const gate = scene.boxes.get('land_gate')!;
    const track = edgeTracks(scene).get('land_gate.approved->land')!;
    expect(track.length).toBeGreaterThan(1); // it moves
    expect(track[0]).toEqual([gate.x + 4, track.at(-1)![1]]); // right of the diamond
    const { label } = scene.routes.find((r) => r.edge.id === 'land_gate.approved->land')!;
    for (const [x, y] of track) expect(y === label!.y && x >= label!.x && x < label!.x + label!.text.length).toBe(false);
  });

  it('go back along the lane of a loop, and by the line of a used-up one', () => {
    const redo = snap({ ...waiting, ask: { status: 'rejected' } }, { sent: [...past, [LOOP, 'loop']], loops: 1 });
    const back = follow(snap(waiting, { sent: past }), redo, LOOP);
    const xs = back.at.map((i) => back.way[i]![0]);
    expect(xs).toEqual([...xs].sort((x, y) => y - x));
    expect(xs[0]! - xs.at(-1)!).toBeGreaterThan(20);
    const out = follow(snap(waiting, { sent: past, loops: 3 }), snap({ ...waiting, ask: { status: 'rejected' } }, { sent: [...past, [LOOP, 'exhausted']], loops: 3 }), `${LOOP}~exhausted`);
    expect(out.at.length).toBeGreaterThan(3);
  });

  it('feed a node behind a join only from the input that made it fire', () => {
    const s = snap({ ...waiting, ask: { status: 'done' }, help: { status: 'working', arrivals: [came('both.out->ask', { via: [came('lint.ok->both')] })] } });
    const [m, still] = [monitor(s), monitor(s, { reduced: true })];
    const cells = new Set(m.frames(2400, () => moved(m, still)).flat().filter((c) => c.ch === '•').map((c) => `${c.x},${c.y}`));
    const on = (id: string) => m.way(id).map(String).filter((c) => cells.has(c)).length;
    const fresh = new Set([...m.way('both.out->ask'), ...m.way('lint.ok->both')].map(String));
    expect(on('both.out->ask')).toBeGreaterThan(0);
    expect(on('lint.ok->both')).toBeGreaterThan(0);
    expect([...cells].filter((c) => !fresh.has(c))).toEqual([]);
  });

  it('stay out of the header, the footer and every label', () => {
    const s = snap({ code: { status: 'working', iter: 2, arrivals: [came(LOOP, { kind: 'loop' })] } }, { loops: 1 });
    const [m, still] = [monitor(s, { rows: 12, cols: 80 }), monitor(s, { rows: 12, cols: 80, reduced: true })];
    for (const v of [m, still]) v.a.view.selected = null;
    let dots = 0;
    for (let oy = 0; oy < 8; oy++) {
      for (const v of [m, still]) (v.a.view.oy = oy, v.a.render());
      const label = still.shown().split('\n').map((l) => l.indexOf('↺ Rejected'));
      for (const { x, y, ch } of m.frames(2400, () => moved(m, still)).flat()) {
        if (ch === '•') dots++;
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(9);
        if (label[y]! >= 0) expect(x < label[y]! || x > label[y]! + 14).toBe(true);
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
    vi.mocked(placeNodes).mockClear();
    vi.mocked(routeEdges).mockClear();
    m.a.update(snap({ start: { status: 'done' }, code: { status: 'working', iter: 2 }, ask: { status: 'rejected' } }, { loops: 2 }));
    expect(m.shown()).toContain('↺ Rejected · 2/3');
    expect(m.shown()).toMatch(/0s ×2/);
    expect(m.a.scene.boxes).toBe(boxes);
    m.a.scene.routes.forEach((r: any, i: number) => expect(r.points).toBe(lines[i]));
    expect(placeNodes).not.toHaveBeenCalled();
    expect(routeEdges).not.toHaveBeenCalled();
    m.a.scr.resize(60, 30);
    m.a.render();
    expect(placeNodes).toHaveBeenCalled(); // another width may need another density
  });

  it('a call stands out from the start and stays so', () => {
    for (const list of [false, true]) expect(monitor(snap({ code: { status: 'needs you' } }), { list }).written()).toMatch(/\x1b\[0;1;38;5;16;48;5;203m⚠/);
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
    const [layer, view] = [m.a.pixels.layer, m.a.view];
    const image = (x: number, y: number, i: { width: number; height: number; payload: string }): Image => {
      if (!decoded.has(i.payload)) decoded.set(i.payload, inflateSync(Buffer.from(i.payload, 'base64')));
      return { x: (x - view.ox) * 8, y: (y - view.oy) * 16, w: i.width, h: i.height, rgba: decoded.get(i.payload)! };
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
    const y = a.listView ? lines.findIndex((l) => l.includes(words)) : m.box(id).y + (m.box(id).type === 'gate' ? m.box(id).h - 1 : 2);
    const x = lines[y]!.indexOf(words, a.listView ? 0 : m.box(id).x);
    expect(x, `${words} in ${lines[y]}`).toBeGreaterThanOrEqual(0);
    const covers = !a.listView && a.pixels.on ? images(m).filter((i) => i.y <= y * 16 && i.y + i.h >= (y + 1) * 16) : [];
    return Array.from({ length: words.length }, (_, i) => {
      const { sgr } = a.scr.shown(y * a.scr.cols + x + i) as { sgr: string };
      const m2 = /^(1;)?(38;[25];[\d;]+?)(?:;(48;[25];[\d;]+))?$/.exec(sgr);
      expect(m2, `style ${sgr}`).not.toBeNull(); // both colours by name, nothing inverse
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

  it.each(cases)('what calls for you is a plate that can be read in every phase of its pulse, selected or not (%s, %s)', (theme, tier) => {
    const look = LOOKS[theme];
    const p = palette(look.dark);
    for (const [id, status, words, tone, wf] of [
      ['code', 'needs you', '⚠ needs you', p.needs, WF], ['ask', 'waiting on you', '◆ your call', p.gate, WF],
      ['plan_gate', 'waiting on you', '◆ your call', p.gate, GATED], ['coder_1', 'needs you', '⚠ needs you', p.needs, GATED],
    ] as const) for (const selected of [id, 'start']) {
      const m = monitor(snap({ start: { status: 'done' } }, { wf }), { light: theme === 'light', pixels: tier === 'pixels', list: tier === 'list', ...(wf === GATED ? { cols: 213, rows: 45 } : {}) });
      m.a.update(snap({ start: { status: 'done' }, [id]: { status } }, { wf }));
      m.a.view.selected = selected;
      m.a.render();
      const plates = new Set<string>();
      for (const cells of [badge(m, id, words, look), ...m.frames(2000, () => badge(m, id, words, look))]) {
        for (const c of cells) expect(c.contrast, `${words} ${c.fg} on ${c.bg}`).toBeGreaterThanOrEqual(4.5);
        for (const c of cells) expect(c).toMatchObject({ bold: true, bg: expect.any(String) });
        expect(new Set(cells.map((c) => c.bg)).size).toBe(1);
        plates.add(cells[0]!.bg!);
      }
      expect([...plates].sort()).toEqual([p.onTone, tone].map((c) => c.replace('38;', '48;')).sort()); // it does pulse
      expect(badge(m, id, words, look)[0]!.bg).toBe(tone.replace('38;', '48;')); // and rests lit
    }
  });

  it.each(cases)('what just finished well can be read while it says so (%s, %s)', (theme, tier) => {
    const look = LOOKS[theme];
    const p = palette(look.dark);
    const m = monitor(snap({ code: { status: 'working' } }), { light: theme === 'light', pixels: tier === 'pixels', list: tier === 'list' });
    m.a.update(snap({ code: { status: 'done' } }));
    const now = badge(m, 'code', '✓ done', look);
    // Over a sprite no background shows, so there the words are bold; else the icon is on a plate.
    if (tier === 'pixels') for (const c of now) expect(c).toMatchObject({ bold: true, fg: p.ok, bg: null });
    else expect(now[0]).toMatchObject({ bold: true, fg: p.onTone, bg: p.ok.replace('38;', '48;') });
    vi.advanceTimersByTime(2000);
    const still = badge(m, 'code', '✓ done', look);
    for (const c of still) expect(c).toMatchObject({ bold: false, fg: p.ok });
    for (const [i, c] of now.entries()) expect(c.contrast).toBeGreaterThanOrEqual(Math.min(4.5, still[i]!.contrast));
  });

  it('a sprite leaves room for the plate of a call, and only while there is one', () => {
    const window = (status: string, id = 'code') => {
      const m = monitor(snap({ [id]: { status } }), { pixels: true });
      return sceneToSprites(m.a.graph, m.a.scene, m.a.view, m.a.p, LOOKS.dark, { cols: 150, rows: 27 }).nodes.find((n) => n.id === id)!.window;
    };
    expect(window('needs you')).toEqual({ x: 2, y: 2, w: '⚠ needs you'.length });
    for (const status of ['working', 'done', 'quiet', 'error']) expect(window(status)).toBeNull();
    expect(window('waiting on you', 'ask')).toBeNull(); // beside its diamond
  });

  it.each([['code', 'needs you'], ['ask', 'waiting on you']])('a line that crosses the plate of %s, or ends on it, is cut there, its arrow too', (id, status) => {
    const m = monitor(snap({ [id]: { status } }), { pixels: true });
    const b = m.a.scene.boxes.get(id);
    const at = stateBadge(m.a.graph, m.a.graph.nodes.find((n: any) => n.id === id), b, m.a.p, true)!;
    const row = (y: number, to: number) => ({ edge: { id: `${to},${y}`, from: 'x', port: 'out', to: 'y', loop: false }, style: 'solid', points: [[b.x - 5, y], [to, y]], head: { x: to, y, ch: '▶' }, label: null });
    const scene = { ...m.a.scene, routes: [row(at.y, b.x + b.w + 5), row(at.y, at.x + 3), row(at.y - 1, b.x + b.w + 5)] };
    const [through, ends, above] = sceneToSprites(m.a.graph, scene as never, m.a.view, m.a.p, LOOKS.dark, { cols: 150, rows: 27 }).edges;
    const plate = { x: at.x, y: at.y, w: at.text.length };
    expect([through!.clear, ends!.clear, above!.clear]).toEqual([[plate], [plate], []]);
    for (const e of [through!, ends!]) {
      const l = m.a.pixels.layer.edgeLayout(e);
      const img = rasterEdge(l.spec());
      const inked = (x: number) => x < l.x + l.cols && Array.from({ length: 8 * 16 }, (_, i) => img.rgba[(((at.y - l.y) * 16 + (i >> 3)) * img.width + (x - l.x) * 8 + (i & 7)) * 4 + 3]!).some((a) => a > 0);
      expect(inked(b.x - 3)).toBe(true);
      for (let i = 0; i < plate.w; i++) expect(inked(at.x + i), `cell ${i}`).toBe(false);
    }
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
    expect(px.shown()).toContain('▶'); // arrow heads too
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
      expect(r[0]).toMatch(/^› . working \d+s help/);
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
    const pulses = () => m.shown().split('●').length - 1;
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
