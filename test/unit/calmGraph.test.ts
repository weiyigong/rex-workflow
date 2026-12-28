/**
 * Check the graph layout in the final screen cells of the real templates `demo`,
 * `team` and `gated` with two, three and four coders, in panes of 96 to 180 columns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bends, cellsOf, isStep, stageName, unitOf } from '../../src/canvas/calm.ts';
import { type Scene, SceneCache, type ViewState, edgesOf, labelParts, palette } from '../../src/canvas/renderer.ts';
import { ICON, cardWidth, shapeOf } from '../../src/canvas/shapes.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import type { Key } from '../../src/canvas/term.ts';
import { type Harness, ch as char, editorHarness, savedFile } from './helpers/editorHarness.ts';
import { NOW, Run, type Shot, type ShotOptions, type Template, coderIds, demoRun, gatedRun, openRun, shoot, teamRun, templateOf } from './helpers/calm.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

const WIDTHS = Array.from({ length: 85 }, (_, i) => 96 + i);
const HEIGHTS = [30, 40];

/** Every state that the sweeps draw. */
const RUNS: Record<string, () => Run> = {
  demo: demoRun,
  ...Object.fromEntries([2, 3, 4].map((n) => [`team x${n}`, () => teamRun(n)])),
  ...Object.fromEntries([2, 3, 4].map((n) => [`gated x${n}`, () => gatedRun(n)])),
  // One on hold, one through, the others at work.
  ...Object.fromEntries([3, 4].map((n) => [`gated x${n}, at work`, () => {
    const r = new Run(gatedRun(n).snap);
    for (const id of ['join_coders', 'reviewer', 'review_gate']) Object.assign(r.node(id), { status: 'not reached', iter: 0, started_at: null, finished_at: null });
    for (const e of r.snap.edges) e.traversals = 0;
    coderIds(n).forEach((id, i) => (i ? i === 1 ? r.done(id) : r.now(id) : r.now(id, 'error', { holds: [{ reason: 'crashed', detail: 'gone' }] as never })));
    r.snap.state = 'running';
    return r.went('plan_gate.approve>coder_1');
  }])),
  'gated, the report failed': () => {
    const r = gatedRun();
    for (const id of ['integrate', 'test', 'land_gate', 'land']) r.done(id, id === 'land_gate' ? 'approve' : 'pass');
    r.done('review_gate', 'accept').done('report', 'error');
    return r;
  },
};

// ---------------------------------------------------------------------------
// The cells as they are in the end, after everything is drawn over everything
// ---------------------------------------------------------------------------

const [N, E, S, W] = [1, 2, 4, 8] as const;
const JOINTS: Record<number, string> = { [N]: '│╎', [S]: '│╎', [N | S]: '│╎', [S | E]: '╭', [S | W]: '╮', [N | E]: '╰', [N | W]: '╯', [N | S | E]: '├', [N | S | W]: '┤', [E | W | S]: '┬', [E | W | N]: '┴', [N | E | S | W]: '┼' };
/** What a lane that leaves the pane says of its other end. */
const LANE = /‹(?: to (?:(?:both|all \d+) \w+|\w+))?|(?:from \w+(?: · \w+| gates| steps)*)? ?›|(?:to (?:(?:both|all \d+) \w+|\w+)|from \w+(?: · \w+| gates| steps)*)/g;

/** Every corner and junction is there, lines are unbroken but for their own words, words are whole, nothing is outside. */
function faults(s: Shot): string[] {
  const out: string[] = [];
  const { area, seen, scene } = s;
  const get = (x: number, y: number) => s.scr.get(...s.at(x, y));
  const inside = (x: number, y: number) => { const [a, b] = s.at(x, y); return a >= area.x && a < area.x + area.w && b >= area.y && b < area.y + area.h; };
  const key = (x: number, y: number) => `${x},${y}`;
  const cards = [...seen.boxes.values()].filter((b) => b.w > 1);
  const cardAt = (x: number, y: number) => cards.find((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);

  // Lines that share a lane share the words on it: that is one text, not two on top of each other.
  const said = new Map<string, string>();
  const texts = new Map<string, string>();
  for (const r of seen.routes) for (const w of labelParts(r)) [...w.text].forEach((c, i) => {
    const [x, y] = [w.x + i, w.y];
    const whole = `${w.text}@${w.x},${w.y}`;
    if (texts.get(key(x, y)) === whole && get(x, y) === c) return;
    texts.set(key(x, y), whole);
    if (said.has(key(x, y)) || get(x, y) !== c) out.push(`“${w.text}” of ${r.edge.id} has ${get(x, y)} for ${c}`);
    if (cardAt(x, y)) out.push(`“${w.text}” is on ${cardAt(x, y)!.id}`);
    said.set(key(x, y), r.edge.id);
  });

  const bits = new Map<string, { b: number; of: Set<string>; head: string; lane: boolean }>();
  for (const r of seen.routes) {
    const spine = edgesOf(r).some((id) => scene.main!.has(id));
    for (let i = 1; i < r.points.length; i++) {
      const [a, b] = [r.points[i - 1]!, r.points[i]!];
      const pts = cellsOf([a, b]);
      const n = pts.length - 1;
      const fwd = b[0] > a[0] ? E : b[0] < a[0] ? W : b[1] > a[1] ? S : N;
      const rev = fwd === E ? W : fwd === W ? E : fwd === N ? S : N;
      pts.forEach(([x, y], k) => {
        const c = bits.get(key(x, y)) ?? { b: 0, of: new Set<string>(), head: '', lane: false };
        c.b |= n ? (k < n ? fwd : 0) | (k ? rev : 0) : spine ? E | W : r.points.length === 2 ? N | S : scene.boxes.get(r.edge.from)!.y > y ? S : N; // its first cell is a corner
        c.of.add(r.edge.id);
        c.lane ||= !spine;
        if (r.head.ch && k === n && i === r.points.length - 1) c.head = r.head.ch;
        bits.set(key(x, y), c);
      });
    }
  }
  const lanes = new Set<string>();
  s.rows.forEach((row, y) => { for (const m of row.matchAll(LANE)) for (let i = -1; i <= m[0].length; i++) lanes.add(`${m.index + i},${y}`); });
  for (const [k, c] of bits) {
    const [x, y] = k.split(',').map(Number) as [number, number];
    const glyph = get(x, y);
    if (!inside(x, y)) { out.push(`a line leaves the pane at ${k}`); continue; }
    if (cardAt(x, y)) { out.push(`${[...c.of]} runs through ${cardAt(x, y)!.id}`); continue; }
    if (c.head) { if (glyph !== c.head) out.push(`${glyph} for the head ${c.head} at ${k}`); continue; }
    if (c.b & (N | S)) { if (!JOINTS[c.b]?.includes(glyph)) out.push(`${glyph} for ${JOINTS[c.b]} at ${k} of ${[...c.of]}`); continue; }
    const own = [said.get(k), said.get(key(x - 1, y)), said.get(key(x + 1, y))].some((o) => o !== undefined && (c.of.has(o) || c.lane)) || lanes.has(String(s.at(x, y)));
    if (!/[─╌]/.test(glyph) && !own) out.push(`${glyph} for ─ at ${k} of ${[...c.of]}`);
  }
  // Cards are whole, too.
  for (const b of cards) {
    const [r, d] = [b.x + b.w - 1, b.y + b.h - 1];
    if ([get(b.x, b.y), get(r, b.y), get(b.x, d), get(r, d)].join('') !== '╭╮╰╯' || !inside(b.x, b.y) || !inside(r, d)) out.push(`${b.id} is not whole`);
    if (!get(b.x + 2, b.y + 1).trim()) out.push(`${b.id} has no glyph`);
  }
  return out;
}

/** The frame of a stage on screen has its four corners, and its name between the upper two. */
function frames(s: Shot): string[] {
  const { layout: l } = s.scene.calm!.plan;
  const { dx, dy } = s.scene.calm!;
  const win = s.view.window!;
  return l.frames.flatMap((f) => {
    if (f.unit < win.from || f.unit > win.to) return [];
    const at = (x: number, y: number) => s.scr.get(...s.at(x + dx, y + dy));
    const [r, b] = [f.x + f.w - 1, f.y + f.h - 1];
    const corners = [at(f.x, f.y), at(r, f.y), at(f.x, b), at(r, b)].join('');
    const top = Array.from({ length: f.w }, (_, i) => at(f.x + i, f.y)).join('');
    return [...(corners === '╭╮╰╯' ? [] : [`the frame has ${corners} for its corners`]), ...(top.includes(` ${f.label} `) ? [] : [`the frame says ${top}`])];
  });
}

/** What the row of the way says is off to each side, and whether the end is on it or named. */
function cuesIn(s: Shot): { left: number; right: number; end: boolean } {
  const y = s.area.y + (s.scene.calm!.dy + 1 - 1) - s.view.oy;
  const row = s.rows[y]!;
  const near = s.rows.slice(y, y + 3).join('\n');
  return { left: Number(/^ *‹ (\d+)/.exec(row)?.[1] ?? 0), right: Number(/─ (\d+)(?: \S| ✗ report)? › *$/.exec(row)?.[1] ?? 0), end: row.includes('◎') || /(?:─|✗) (?:end|✗ report) ›/.test(near) };
}

/** Nothing is missing without a word: how many steps of the way are off to each side is said, and where the end is. */
function missing(s: Shot): string[] {
  const out: string[] = [];
  const { flow, plan: { layout: l } } = s.scene.calm!;
  const win = s.view.window!;
  const there = (id: string) => { const u = unitOf(l, id); return u >= win.from && u <= win.to; };
  const way = flow.spine.flat().filter((id) => isStep(l, id));
  const seen = way.map(there);
  const [a, b] = [seen.indexOf(true), seen.lastIndexOf(true)];
  const said = cuesIn(s);
  if (a < 0 || !seen.slice(a, b + 1).every(Boolean)) out.push('a hole in the way');
  if (said.left !== a) out.push(`says ${said.left} to the left of ${a}`);
  if (said.right !== way.length - 1 - b) out.push(`says ${said.right} to the right of ${way.length - 1 - b}`);
  if (!said.right && !said.end) out.push('the end is neither there nor named');
  for (const id of l.cards.keys()) if (flow.node.has(id) && there(id) !== s.seen.boxes.has(id)) out.push(`${id} is not where the cues say`);
  for (const [id, { host }] of flow.beside) if (s.seen.boxes.has(id) !== there(host)) out.push(`${id} is not with ${host}`);
  for (const b of s.seen.boxes.values()) if (b.w > 1 && !s.rows[s.at(b.x, b.y)[1] + 1]!.includes(ICON[b.type ?? '']!)) out.push(`${b.id} is not drawn`);
  return out;
}

const places = (s: Shot) => Object.fromEntries([...s.seen.boxes.values()].map((b) => [b.id, s.at(b.x, b.y).join()]));
const sweep = (each: (o: { cols: number; rows: number }) => string[]) => {
  const bad: string[] = [];
  for (const rows of HEIGHTS) for (const cols of WIDTHS) for (const f of each({ cols, rows })) bad.push(`${cols}x${rows}: ${f}`);
  expect(bad.length, bad.slice(0, 6).join('\n')).toBe(0);
};

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

type Hex = string;
const isHue = (hex: Hex) => { const { r, g, b } = hexRgb(hex); return Math.max(r, g, b) - Math.min(r, g, b) >= 32; };
const inks = (sgr: string, layer: 3 | 4): Hex | null => {
  const m = new RegExp(`(?:^|;)${layer}8;2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
  return m && `#${m.slice(1).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
};
/** Rex.app with `terminalUseThemePalette = 1` draws letters in the nearest (OKLab) colour of its theme: 16, and the text's. */
const REX = {
  dark: ['#888681', '#D47563', '#9ACA86', '#E8C96B', '#6A9BCC', '#9B87F5', '#3CBE8C', '#E2E1DA', '#A6A59B', '#F4A9A9', '#A8D166', '#FAB319', '#9FC5F4', '#F3AAC5', '#79D7B3', '#EFEEEB', '#E5E4E1'],
  light: ['#0A0A0A', '#A84B3A', '#2E7C4C', '#8A6220', '#184E95', '#882B4D', '#066049', '#B6B5AA', '#51504D', '#E34A4A', '#639900', '#B87700', '#3886E5', '#D55382', '#199F70', '#E2E1DA', '#141413'],
} as const;
function oklab(hex: Hex): number[] {
  const { r, g, b } = hexRgb(hex);
  const [x, y, z] = [r, g, b].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  const [l, m, s] = [0.4122214708 * x + 0.5363325363 * y + 0.0514459929 * z, 0.2119034982 * x + 0.6806995451 * y + 0.1073969566 * z, 0.0883024619 * x + 0.2817188376 * y + 0.6299787005 * z].map(Math.cbrt) as [number, number, number];
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
const snapped = (theme: 'dark' | 'light', hex: Hex): Hex => {
  const at = oklab(hex);
  const far = (c: Hex) => Math.hypot(...oklab(c).map((v, i) => v - at[i]!));
  return REX[theme].reduce<Hex>((a, b) => (far(b) < far(a) ? b : a), REX[theme][0]);
};
const against = (a: Hex, b: Hex) => contrast(hexRgb(a), hexRgb(b));

/** Screen cells of the borders of cards and stages, and of the line under the header. */
const bordersOf = (s: Shot): Set<string> => {
  const { frames, cards } = s.scene.calm!.plan.layout;
  const { dx, dy } = s.scene.calm!;
  const out = new Set(s.rows[0]!.split('').map((_, x) => `${x},1`));
  for (const b of [...frames, ...[...cards.values()].map((c) => ({ ...c, h: 4 }))]) for (let i = 0; i < b.w; i++) for (let j = 0; j < b.h; j++)
    if (!i || !j || i === b.w - 1 || j === b.h - 1) out.add(s.at(b.x + dx + i, b.y + dy + j).join());
  return out;
};

/** The hues of everything that is drawn. */
const huesOf = (s: Shot): Set<Hex> => {
  const out = new Set<Hex>();
  s.rows.forEach((row, y) => [...row].forEach((c, x) => { const fg = c !== ' ' && inks(s.sgr(x, y), 3); if (fg && isHue(fg)) out.add(fg); }));
  return out;
};

// ---------------------------------------------------------------------------

describe('the measures of the redesign', () => {
  const spineBends = (s: Scene) => s.routes.filter((r) => edgesOf(r).some((id) => s.main!.has(id))).reduce((n, r) => n + bends(r.points), 0);
  const measure = (run: Run, o: Partial<ShotOptions> = {}) => {
    const s = shoot(run, { cols: 180, rows: 40, ...o });
    return { cols: s.scene.calm!.plan.layout.width, lines: s.seen.routes.length, bent: s.seen.routes.filter((r) => bends(r.points) > 0).length, spine: spineBends(s.seen), hues: huesOf(s).size };
  };

  it('demo, team and gated are as wide, as straight and as quiet as the spec says', () => {
    expect(measure(demoRun())).toEqual({ cols: 84, lines: 5, bent: 0, spine: 0, hues: 2 });
    expect(measure(teamRun())).toEqual({ cols: 115, lines: 10, bent: 0, spine: 0, hues: 2 });
    expect(measure(gatedRun())).toEqual({ cols: 132, lines: 14, bent: 1, spine: 0, hues: 2 });
  });

  it('every route of gated can be drawn on the same 132 columns, and the way stays straight', () => {
    expect(measure(gatedRun(), { all: true })).toMatchObject({ cols: 132, lines: 28, bent: 9, spine: 0 });
    expect(measure(teamRun(), { all: true })).toMatchObject({ cols: 115, spine: 0 });
  });

  it.each([2, 3, 4])('more coders take no more columns (%i)', (n) => {
    expect(measure(teamRun(n))).toMatchObject({ cols: 115, spine: 0 });
    expect(measure(gatedRun(n))).toMatchObject({ cols: 132, spine: 0 });
  });

  it('the way is one row, for every template and number of coders', () => {
    for (const run of Object.values(RUNS)) {
      const { scene } = shoot(run(), { cols: 180, rows: 40, all: true });
      const row = scene.calm!.dy + 0;
      const way = scene.routes.filter((r) => edgesOf(r).some((id) => scene.main!.has(id)));
      expect(way.length).toBeGreaterThan(3);
      for (const r of way) expect(r.points.every(([, y]) => y === way[0]!.points[0]![1])).toBe(true);
      expect(Math.abs(way[0]!.points[0]![1] - row)).toBeLessThanOrEqual(1);
    }
  });

  it('the strong colours belong to states alone', () => {
    const { ok, working, attention, failed } = TOKENS.dark;
    expect(huesOf(shoot(demoRun(), { cols: 140, rows: 40 }))).toEqual(new Set([ok, working]));
    expect(huesOf(shoot(gatedRun(), { cols: 140, rows: 40, all: true }))).toEqual(new Set([ok, attention]));
    expect(huesOf(shoot(RUNS['gated, the report failed']!(), { cols: 140, rows: 40 }))).toEqual(new Set([ok, failed]));
    // Nothing has happened: nothing has a colour, whatever the types and providers are.
    for (const t of ['team', 'gated'] as const) expect(huesOf(shoot(fresh(t), { cols: 140, rows: 40, all: true }))).toEqual(new Set());
  });
});

/** A run that has not started. */
function fresh(t: Template, coders = 2): Run {
  const r = t === 'team' ? teamRun(coders) : gatedRun(coders);
  for (const n of r.snap.nodes) Object.assign(n, { status: 'not reached', iter: 0, started_at: null, finished_at: null });
  for (const e of r.snap.edges) e.traversals = 0;
  r.snap.transitions = [];
  r.snap.state = 'running';
  return r;
}

describe('the final cells, from 96 to 180 columns, with 30 and 40 rows', () => {
  describe.each(Object.keys(RUNS))('%s', (name) => {
    const run = RUNS[name]!();
    const cache = new SceneCache();

    it('no junction is erased, no line or word is over another or over a card, and what is off screen is named', () => {
      sweep((o) => [false, true].flatMap((all) => {
        const s = shoot(run, { ...o, all, cache });
        return [...faults(s), ...missing(s)].map((f) => `${all ? 'all routes' : 'calm'}: ${f}`);
      }));
    });

    it('`a` moves no card', () => {
      sweep((o) => {
        const [calm, all] = [false, true].map((x) => shoot(run, { ...o, all: x, cache }));
        return JSON.stringify(places(calm!)) === JSON.stringify(places(all!)) ? [] : ['a card moved'];
      });
    });
  });

  it.each([2, 3, 4])('with a coder or the reviewer selected (gated, %i coders)', (n) => {
    const run = gatedRun(n);
    for (const selected of ['coder_1', `coder_${n}`, 'reviewer', 'test_gate']) {
      const cache = new SceneCache();
      sweep((o) => [false, true].flatMap((all) => {
        const s = shoot(run, { ...o, selected, all, cache });
        return [...faults(s), ...missing(s), ...(s.seen.boxes.has(selected) ? [] : [`${selected} is not in sight`])];
      }));
    }
  });

  describe.each([2, 3, 4])('the editor itself (gated, %i coders)', (n) => {
    const wf = templateOf('gated', n);
    /** The screen of the editor as it is in the end: the graph, then what is laid over it. */
    const editor = () => {
      const h = editorHarness(savedFile({ version: 1, name: 'calm', ...wf }), { cols: 180, rows: 40 });
      return (o: { cols: number; rows: number; selected?: string | null; all?: boolean }): Shot => {
        h.a.scr.resize(o.cols, o.rows);
        h.a.view.selected = o.selected ?? null;
        h.a.allRoutes = !!o.all;
        h.a.render();
        const { a } = h;
        const area = a.layout().graph;
        return {
          g: a.graph, scene: a.scene, seen: a.seen, scr: a.scr, area, view: a.view,
          rows: Array.from({ length: o.rows }, (_, y) => Array.from({ length: o.cols }, (_, x) => a.scr.get(x, y)).join('')),
          at: (x, y) => [x - a.view.ox + area.x, y - a.view.oy + area.y],
          sgr: (x, y) => a.scr.back[y * o.cols + x].sgr,
        };
      };
    };

    it('has every line of the file, before anything is cut off', () => {
      const s = editor()({ cols: 180, rows: 40, all: true });
      expect(s.g.run).toBeFalsy();
      const drawn = new Set(s.scene.routes.flatMap(edgesOf));
      const members = new Set(coderIds(n));
      for (const e of s.g.edges) expect(drawn.has(e.id) || (members.has(e.from) && e.to === 'join_coders'), e.id).toBe(true);
      expect(s.g.edges.length).toBeGreaterThanOrEqual(wf.edges.length);
    });

    it('shows every route whole, with the frame around the stage, at every width', () => {
      const shot = editor();
      sweep((o) => {
        const s = shot({ ...o, all: true });
        return [...faults(s), ...missing(s), ...frames(s)];
      });
    });

    it('lays its handles and `+` over no corner, border or word', () => {
      const shot = editor();
      const bad: string[] = [];
      let plus = 0;
      for (const rows of HEIGHTS) for (let cols = 96; cols <= 180; cols += 7) for (const selected of ['planner', 'coder_1', 'reviewer', 'test_gate']) for (const all of [false, true]) {
        const s = shot({ cols, rows, selected, all });
        const text = s.rows.join('\n');
        plus += text.split('+').length - 2;
        // A `+` may stand on a straight piece of its line, and on nothing else.
        const left = faults(s).filter((f) => !/^\+ for (─|│╎) at /.test(f));
        for (const f of [...left, ...frames(s)]) bad.push(`${cols}x${rows} ${selected}: ${f}`);
      }
      expect(bad.slice(0, 6).join('\n')).toBe('');
      expect(plus).toBeGreaterThan(20);
    });
  });
});

describe('a parallel stage', () => {
  it.each([['team', 2], ['team', 3], ['team', 4], ['gated', 2], ['gated', 3], ['gated', 4]] as const)('%s with %i coders: one column in a dashed frame, with its join on the right border', (t, n) => {
    const s = shoot(fresh(t, n), { cols: 180, rows: 40 });
    const f = s.scene.calm!.plan.layout.frames[0]!;
    expect(f.label).toBe(`Parallel · ${n}`);
    expect(s.rows.join('\n')).toContain(`╭┄ Parallel · ${n} `);
    const cards = coderIds(n).map((id) => s.scene.boxes.get(id)!);
    expect(new Set(cards.map((b) => b.x)).size).toBe(1);
    const { dx } = s.scene.calm!;
    const join = s.scene.boxes.get('join_coders')!;
    expect([join.x, join.w]).toEqual([f.x + f.w - 1 + dx, 1]);
    expect(s.scr.get(...s.at(join.x, join.y))).toBe('⊕');
    // No line runs inside it: the members have none of their own to or from the join.
    const [x0, x1] = [f.x + dx + 1, f.x + dx + f.w - 2];
    for (const r of s.seen.routes) for (const [x, y] of cellsOf(r.points)) expect(x >= x0 && x <= x1 && y > f.y + s.scene.calm!.dy && y < f.y + s.scene.calm!.dy + f.h - 1).toBe(false);
  });

  it.each([2, 3, 4])('each of %i coders has a way back of its own, and the stage has one', (n) => {
    const { scene } = shoot(gatedRun(n), { cols: 180, rows: 40, all: true });
    const back = scene.calm!.plan.lines.filter((r) => coderIds(n).includes(r.to) && r.from === 'reviewer');
    expect(back.map((r) => r.to).sort()).toEqual(coderIds(n));
    // Different ends, each at its own card, and no two share a cell.
    expect(new Set(back.map((r) => r.points.at(-1)!.join())).size).toBe(n);
    const cells = back.flatMap((r) => cellsOf(r.points).map(String));
    expect(new Set(cells).size).toBe(cells.length);
    for (const r of back) {
      const c = scene.calm!.plan.layout.cards.get(r.to)!;
      const [x, y] = r.points.at(-1)!;
      expect((x === c.x + c.w && y > c.y && y < c.y + 3) || (y === c.y - 1 && x > c.x && x < c.x + c.w - 1)).toBe(true);
    }
    const whole = scene.calm!.plan.lines.filter((r) => r.whole);
    expect(whole.length).toBeGreaterThan(0);
    const frame = scene.calm!.plan.layout.frames[0]!;
    expect(new Set(whole.map((r) => r.points.at(-1)!.join())).size).toBe(1);
    for (const r of whole) expect(r.points.at(-1)![1]).toBe(frame.y + frame.h);
  });

  it('four coders in 30 rows share one card with counts, and the lanes are still there; in 40 each has a card', () => {
    for (const [rows, compact] of [[30, true], [40, false]] as const) {
      const s = shoot(gatedRun(4), { cols: 140, rows, all: true });
      expect(!!s.scene.calm!.plan.layout.frames[0]!.summary).toBe(compact);
      expect(s.rows.some((r) => r.includes('4 coders'))).toBe(compact);
      expect(s.scene.calm!.plan.height).toBeLessThanOrEqual(rows - 5);
      expect(s.scene.calm!.plan.layout.width).toBeLessThanOrEqual(132);
      expect(s.rows.join('\n')).toContain('replan ↺ 0/2');
      if (compact) expect(s.rows.join('\n')).toContain('4 done');
    }
    // The one that is selected gets its card, and the cards of the other steps stay.
    const [a, b] = [null, 'coder_3'].map((selected) => shoot(gatedRun(4), { cols: 140, rows: 30, selected }));
    expect(b!.seen.boxes.has('coder_3')).toBe(true);
    for (const id of ['planner', 'reviewer', 'review_gate']) expect(places(b!)[id]).toBe(places(a!)[id]);
  });

  it('four coders in 30 rows take the 132 columns that they take in 40, and fit whole at 134', () => {
    for (const run of [gatedRun(4), fresh('gated', 4)]) for (const all of [false, true]) {
      const [low, high] = [30, 40].map((rows) => shoot(run, { cols: 134, rows, all }));
      expect([low, high].map((s) => !!s!.scene.calm!.plan.layout.frames[0]!.summary)).toEqual([true, false]);
      for (const s of [low!, high!]) {
        expect(s.scene.calm!.plan.layout.width).toBeLessThanOrEqual(132);
        expect(s.rows.join('\n')).not.toContain('end ›');
        expect(s.seen.boxes.has('done')).toBe(true);
      }
      const x = (s: Shot, id: string) => s.at(s.seen.boxes.get(id)!.x, 0)[0];
      for (const id of ['planner', 'plan_gate', 'reviewer', 'land', 'done']) expect(x(low!, id), id).toBe(x(high!, id));
    }
  });

  it.each([2, 3, 4])('a lane that leaves on the left says that it goes to the whole stage (%i coders)', (n) => {
    const name = stageName(coderIds(n));
    let onLane = 0;
    for (const cols of [72, 80, 88, ...WIDTHS]) for (const rows of HEIGHTS) {
      const s = shoot(gatedRun(n), { cols, rows, selected: 'land', all: true });
      if (s.view.window!.from <= unitOf(s.scene.calm!.plan.layout, 'coder_1')) continue;
      // On its lane, or where a word of the lane itself is in the way, right under the arrow.
      const lane = s.rows.findIndex((row) => row.startsWith(` ‹ to ${name} `));
      const under = s.rows.findIndex((row, y) => row.startsWith(` to ${name} `) && s.rows[y - 1]!.startsWith(' ‹ ╌'));
      expect(Math.max(lane, under), `${cols}x${rows}`).toBeGreaterThan(0);
      if (s.rows.some((row) => row.startsWith(' ‹ to planner '))) onLane++;
    }
    expect(onLane).toBeGreaterThan(0);
    expect(name).toBe(n === 2 ? 'both coders' : `all ${n} coders`);
  });
});

describe('which routes are drawn', () => {
  const drawn = (o: Partial<ShotOptions>, run = gatedRun()) => new Set(shoot(run, { cols: 180, rows: 40, ...o }).seen.routes.flatMap(edgesOf));

  it('calm: the way, the ties beside it and the last transition, not the older ones', () => {
    const run = gatedRun();
    run.snap.transitions = [];
    run.went('reviewer.revise_1>coder_1', 'loop', 1).went('reviewer.pass>integrate', 'forward', 2);
    run.done('reviewer', 'pass', { iter: 2 }).now('integrate').done('review_gate', 'not reached', { iter: 0, started_at: null, finished_at: null });
    const ids = drawn({}, run);
    expect([...ids].some((id) => id.startsWith('reviewer.revise_1') && !id.includes('exhausted'))).toBe(false);
    const s = shoot(run, { cols: 180, rows: 40 });
    const p = palette(true);
    const latest = s.seen.routes.find((r) => edgesOf(r).some((id) => id.startsWith('reviewer.pass')))!;
    expect(s.sgr(...s.at(latest.points[0]![0], latest.points[0]![1]))).toContain(p.muted);
  });

  it('a selected step adds its own routes and takes them away again; `a` adds all others, as rails that can be seen', () => {
    const [calm, coder, all] = [drawn({}), drawn({ selected: 'coder_1' }), drawn({ all: true })];
    const more = [...coder].filter((id) => !calm.has(id));
    expect(more.length).toBeGreaterThan(0);
    const lines = shoot(gatedRun(), { cols: 180, rows: 40 }).scene.calm!.plan.lines;
    for (const id of more) expect(lines.find((r) => r.edges.includes(id))!.nodes).toContain('coder_1');
    const g = gatedRun().graph();
    expect([...all].sort()).toEqual(expect.arrayContaining(g.edges.filter((e) => !e.from.startsWith('coder_') && e.from !== 'join_coders').map((e) => e.id).sort()));

    const s = shoot(gatedRun(), { cols: 180, rows: 40, all: true });
    const extra = s.seen.routes.filter((r) => !edgesOf(r).some((id) => calm.has(id)));
    expect(extra.length).toBeGreaterThan(8);
    for (const r of extra) expect(r.look?.tone).toBe('rail');
    expect(extra.some((r) => r.style === 'dashed')).toBe(true);
  });
});

describe('panning', () => {
  const cards = (s: Shot) => s.scene.calm!.flow.spine.flat().concat([...s.scene.calm!.flow.beside.keys()]).filter((id) => isStep(s.scene.calm!.plan.layout, id));

  it.each([['gated', 2], ['gated', 4], ['team', 2]] as const)('%s with %i coders: one selection after another moves nothing while the step is in sight, and else brings it in', (t, n) => {
    const run = t === 'gated' ? gatedRun(n) : teamRun(n);
    const bad: string[] = [];
    let moved = 0;
    for (const rows of HEIGHTS) for (const cols of WIDTHS) {
      const cache = new SceneCache();
      const view: ViewState = { ox: 0, oy: 0, selected: null };
      let before = shoot(run, { cols, rows, view, cache });
      const way = cards(before);
      for (const to of [...way, ...way.toReversed(), 'land', 'planner', 'reviewer']) {
        const was = places(before);
        const s = shoot(run, { cols, rows, view, cache, selected: to });
        const now = places(s);
        if (!now[to]) bad.push(`${cols}x${rows}: ${to} is not in sight`);
        if (was[to] && way.some((id) => !id.startsWith('coder_') && was[id] !== now[id])) bad.push(`${cols}x${rows}: ${to} was in sight, but the graph moved`);
        if (!was[to]) moved++;
        before = s;
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(moved).toBeGreaterThan(50);
  });

  it('140x40: land_gate, then test, leaves test where it is', () => {
    const view: ViewState = { ox: 0, oy: 0, selected: null };
    const cache = new SceneCache();
    const column = (selected: string) => places(shoot(gatedRun(), { cols: 120, rows: 40, view, cache, selected })).test;
    expect(column('land_gate')).toBe(column('test'));
  });

  it('gated from 128 to 134 columns: `end ›` where only the end does not fit, a number where steps do not, never nothing', () => {
    const seen = Object.fromEntries([128, 129, 130, 131, 132, 133, 134].map((cols) => {
      const s = shoot(gatedRun(), { cols, rows: 40 });
      const bad = [...faults(s), ...missing(s)];
      expect(bad.length, bad.join('\n')).toBe(0);
      const c = cuesIn(s);
      const cut = s.rows.some((r) => /end ›/.test(r));
      return [cols, c.left || c.right ? `‹ ${c.left} ${c.right} ›` : cut ? 'end ›' : 'whole'];
    }));
    expect(seen[134]).toBe('whole');
    expect(seen).toMatchObject({ 130: 'end ›', 131: 'end ›', 132: 'end ›', 133: 'end ›' });
    expect(seen[128]).toMatch(/^‹ /);
  });

  it('a report that failed is named in red on the canvas, or where it is off it', () => {
    const run = RUNS['gated, the report failed']!();
    for (const cols of WIDTHS) for (const selected of [null, 'planner']) {
      const s = shoot(run, { cols, rows: 40, selected });
      const y = s.rows.findIndex((r) => /✗ report( failed| ›)/.test(r));
      expect(y, `${cols}, ${selected}`).toBeGreaterThan(0);
      expect(inks(s.sgr(s.rows[y]!.indexOf('✗ report'), y), 3)).toBe(TOKENS.dark.failed);
    }
  });
});

describe('contrast, as sent and with `terminalUseThemePalette = 1`', () => {
  const WORDS = ['text', 'muted', 'faint', 'working', 'attention', 'failed'] as const;
  it.each(['dark', 'light'] as const)('%s: words reach 4.5 on canvas, card and raised; rails, lines and links 3', (theme) => {
    const t = TOKENS[theme];
    for (const w of WORDS) for (const bg of ['canvas', 'card', 'raised'] as const) {
      expect(against(t[w], t[bg]), `${w} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(against(snapped(theme, t[w]), t[bg]), `${w} on ${bg}, forced`).toBeGreaterThanOrEqual(4.5);
    }
    for (const bg of ['canvas', 'card', 'raised'] as const) expect(against(t.ok, t[bg])).toBeGreaterThanOrEqual(4.5);
    for (const l of ['rail', 'line', 'muted'] as const) expect(against(t[l], t.canvas), l).toBeGreaterThanOrEqual(3);
    // Forced, greys stay grey and three states stay three colours.
    for (const w of ['text', 'muted', 'faint'] as const) expect(isHue(snapped(theme, t[w]))).toBe(false);
    expect(new Set((['working', 'attention', 'failed'] as const).map((w) => snapped(theme, t[w]))).size).toBe(3);
  });

  it.each([true, false])('and so does everything that is on screen (dark: %s)', (dark) => {
    const theme = dark ? 'dark' : 'light';
    const t = TOKENS[theme];
    const low = new Set<string>();
    let letters = 0;
    for (const run of Object.values(RUNS)) for (const o of [{}, { all: true }, { selected: 'coder_1' }, { selected: 'review_gate', all: true }]) {
      if ('selected' in o && !run().snap.nodes.some((n) => n.id === o.selected)) continue;
      const s = shoot(run(), { cols: 140, rows: 40, dark, ...o });
      const borders = bordersOf(s);
      s.rows.forEach((row, y) => [...row].forEach((c, x) => {
        if (c === ' ') return;
        const sgr = s.sgr(x, y);
        const fg = inks(sgr, 3);
        const bg = inks(sgr, 4) ?? t.canvas;
        if (!fg) return void low.add(`no colour for ${c}`);
        expect(Object.values(t)).toContain(fg);
        if (/[─│╭╮╰╯├┤┬┴┼╌╎┄┆▴▾▸◂]/.test(c)) {
          // The borders of idle cards may be hairlines; no route and nothing else is that weak.
          if (!(fg === t.hairline && borders.has(`${x},${y}`)) && against(fg, bg) < 3) low.add(`${c} ${fg} on ${bg}`);
          return;
        }
        letters++;
        if (against(fg, bg) < 4.5) low.add(`${c} ${fg} on ${bg}`);
        if (/[\x21-\x7e]/.test(c) && against(snapped(theme, fg), bg) < 4.5) low.add(`${c} ${fg} on ${bg}, forced`);
      }));
    }
    expect([...low]).toEqual([]);
    expect(letters).toBeGreaterThan(5000);
  });

  it('the pane keeps its own background: only the selected card is filled, inside its border', () => {
    expect(new Set(shoot(gatedRun(), { cols: 140, rows: 40, all: true }).rows.flatMap((r, y) => [...r].map((_, x) => inks(shoot0.sgr(x, y), 4))))).toEqual(new Set([null]));
    for (const id of ['coder_1', 'review_gate', 'integrate']) {
      const s = shoot(gatedRun(), { cols: 140, rows: 40, selected: id });
      const b = s.seen.boxes.get(id)!;
      const [x0, y0] = s.at(b.x, b.y);
      const filled = s.rows.flatMap((r, y) => [...r].flatMap((_, x) => (inks(s.sgr(x, y), 4) === TOKENS.dark.raised ? [`${x},${y}`] : [])));
      expect(filled).toEqual([1, 2].flatMap((dy) => Array.from({ length: b.w - 2 }, (_, i) => `${x0 + 1 + i},${y0 + dy}`)));
    }
  });
});
const shoot0 = shoot(gatedRun(), { cols: 140, rows: 40, all: true });

describe('a card', () => {
  const borderOf = (s: Shot, id: string) => { const b = s.seen.boxes.get(id)!; return inks(s.sgr(...s.at(b.x, b.y)), 3); };
  const lineOf = (s: Shot, id: string) => { const b = s.seen.boxes.get(id)!; const [x, y] = s.at(b.x, b.y); return [...s.rows[y + 2]!].slice(x + 1, x + b.w - 1).join('').trim(); };
  const inkOfState = (s: Shot, id: string) => { const b = s.seen.boxes.get(id)!; return inks(s.sgr(...s.at(b.x + 2, b.y + 2)), 3); };
  const wide = { cols: 180, rows: 40 };

  it('has one form for every kind of step, and a marker is one cell', () => {
    for (const run of [demoRun(), teamRun(), gatedRun()]) {
      const s = shoot(run, wide);
      for (const n of s.g.nodes) {
        const b = s.scene.boxes.get(n.id);
        if (!b) continue;
        if (shapeOf(n.kind) === 'marker') expect([b.w, b.h]).toEqual([1, 1]);
        else {
          expect(b.h).toBe(4);
          expect(b.w).toBe(cardWidth(n.kind, n.title));
          expect(b.w).toBeGreaterThanOrEqual(11);
          expect(b.w).toBeLessThanOrEqual(24);
        }
      }
    }
  });

  it('is as wide as its name makes it: no state, time or count moves a thing', () => {
    const states: ((r: Run, id: string) => void)[] = [
      (r, id) => r.now(id), (r, id) => r.now(id, 'working', { iter: 12, started_at: new Date(NOW - 36e6).toISOString() }), (r, id) => r.done(id), (r, id) => r.done(id, 'error'),
      (r, id) => r.now(id, 'needs you'), (r, id) => r.now(id, 'quiet'), (r, id) => r.now(id, 'working', { holds: [{ reason: 'crashed', detail: 'x' }] as never }),
    ];
    const was = shoot(gatedRun(), wide);
    for (const id of ['coder_1', 'integrate', 'test', 'land']) for (const set of states) {
      const run = gatedRun();
      set(run, id);
      expect(Object.fromEntries([...shoot(run, wide).scene.boxes].map(([k, b]) => [k, [b.x, b.y, b.w]]))).toEqual(Object.fromEntries([...was.scene.boxes].map(([k, b]) => [k, [b.x, b.y, b.w]])));
    }
  });

  it('says what is true: escalated, the try, the time left, what comes next', () => {
    const s = shoot(gatedRun(), wide);
    expect(lineOf(s, 'reviewer')).toBe('escalated');
    expect(inkOfState(s, 'reviewer')).toBe(TOKENS.dark.muted);
    expect(lineOf(s, 'planner')).toBe('✓ 3m20s');
    expect(inkOfState(s, 'planner')).toBe(TOKENS.dark.ok);
    const team = teamRun();
    team.now('coder_2', 'working', { iter: 2, started_at: new Date(NOW - 21_000).toISOString() });
    expect(lineOf(shoot(team, wide), 'coder_2')).toBe('● 21s'); // eleven columns of name have no room for more
    const demo = demoRun();
    demo.now('test', 'working', { iter: 2, started_at: new Date(NOW - 21_000).toISOString() });
    const d = shoot(demo, wide);
    expect(lineOf(d, 'test')).toBe('● 21s · try 2');
    expect(inkOfState(d, 'test')).toBe(TOKENS.dark.working);
    expect(lineOf(d, 'gate')).toBe('next');
    expect(inkOfState(d, 'gate')).toBe(TOKENS.dark.faint);
  });

  it('waits for a signal in a quiet colour, and says for how long still', () => {
    const wf = { nodes: [{ id: 'start', type: 'start' }, { id: 'approval', type: 'wait', signal: 'ok', timeout_minutes: 60 }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'approval' }, { from: 'approval.received', to: 'done' }] };
    const run = new Run(runOf(wf as Raw)).done('start', 'out').now('approval', 'waiting', { wait: { signal: 'ok', deadline: new Date(NOW + 36 * 60_000).toISOString() } as never });
    const s = shoot(run, wide);
    expect(s.rows.join('\n')).toContain('│ ◷ approval');
    expect(lineOf(s, 'approval')).toBe('◷ 36m left');
    expect(inkOfState(s, 'approval')).toBe(TOKENS.dark.muted);
    expect(borderOf(s, 'approval')).toBe(TOKENS.dark.hairline);
  });

  it('has a quiet border unless its state is a strong one, also when it is selected', () => {
    const { hairline, muted, attention, working, failed } = TOKENS.dark;
    const s = shoot(gatedRun(), wide);
    expect(['planner', 'reviewer', 'integrate', 'review_gate'].map((id) => borderOf(s, id))).toEqual([hairline, hairline, hairline, attention]);
    const at = (id: string, run = gatedRun()) => borderOf(shoot(run, { ...wide, selected: id }), id);
    expect([at('planner'), at('integrate'), at('review_gate')]).toEqual([muted, muted, attention]);
    expect(at('coder_2', teamRun())).toBe(working);
    const broken = gatedRun().now('coder_1', 'error', { holds: [{ reason: 'crashed', detail: 'x' }] as never });
    expect(at('coder_1', broken)).toBe(failed);
  });

  it('a long state takes its short word on a narrow card, never half a word', () => {
    const wf = { nodes: [{ id: 'start', type: 'start' }, { id: 'ask', type: 'gate', choices: ['yes', 'no'] }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'ask' }, { from: 'ask.yes', to: 'done' }, { from: 'ask.no', to: 'done' }] };
    const s = shoot(new Run(runOf(wf as Raw)).done('start', 'out').now('ask', 'waiting on you'), wide);
    expect(s.scene.boxes.get('ask')!.w).toBe(11);
    expect(lineOf(s, 'ask')).toBe('⚠ you');
  });

  it('a way to stop shows where it is taken or asked for; an end that nobody reached does not float about', () => {
    expect(shoot(gatedRun(), wide).rows.join('\n')).not.toContain('⊘');
    expect(shoot(gatedRun(), { ...wide, selected: 'review_gate' }).rows.join('\n')).toContain('⊘ stop');
    const run = gatedRun().done('review_gate', 'stop', { iter: 1 });
    run.snap.transitions = [];
    run.went('review_gate.stop>aborted');
    expect(shoot(run, wide).rows.join('\n')).toMatch(/⊘/);
  });
});

describe('files with places of their own', () => {
  it('keep them, with the same cards and markers', () => {
    const wf = templateOf('team');
    wf.nodes.forEach((n, i) => (n.ui = { x: 16 + i * 240, y: 40 + (i % 3) * 120 }));
    const s = shoot(graphOf(wf), { cols: 180, rows: 60 });
    expect(s.scene.mode).toBe('manual');
    for (const n of wf.nodes) expect([1, 4]).toContain(s.scene.boxes.get(n.id)!.h);
    expect(s.rows.join('\n')).toContain('│ ◉ planner');
  });
});

// ---------------------------------------------------------------------------
// The apps
// ---------------------------------------------------------------------------

describe('the run canvas', () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  const open = (run = gatedRun(), cols = 140, rows = 40) => openRun(run, cols, rows);
  const esc: Key = { kind: 'key', name: 'esc', shift: false };

  it('follows until a step is picked; Esc follows again; `a` moves neither a card nor the selection', async () => {
    const t = open();
    expect(t.a.view.selected).toBeNull();
    expect(t.a.current()).toBe('review_gate');
    const n = () => t.a.seen.routes.length;
    const calm = n();
    // Following draws none of the routes of the step it is at.
    expect(calm).toBe(14);
    expect(t.a.scr.dump()).not.toContain('⊘ stop');

    t.a.select('review_gate');
    t.a.render();
    expect(t.a.view.selected).toBe('review_gate');
    expect(n()).toBeGreaterThan(calm);
    const picked = [n(), t.where()];

    await t.press('a');
    expect(t.a.view.selected).toBe('review_gate');
    expect(t.where()).toEqual(picked[1]);
    expect(n()).toBe(28);
    await t.press('a');
    expect([n(), t.where()]).toEqual(picked);

    await t.press(esc);
    expect(t.a.view.selected).toBeNull();
    expect(n()).toBe(calm);
    expect(t.where()).toEqual(picked[1]);
  });

  it('has one quiet line at the top and one at the bottom, without a bracket', async () => {
    const t = open();
    const [head, rule] = t.screen();
    expect(head).toMatch(/^ wf · r1 · paused +● live {3}4\/9 main path *$/);
    expect(rule).toMatch(/^─{140}$/);
    const foot = () => t.screen().at(-1)!.trim();
    expect(foot()).toBe('d decide review_gate · v view · a routes · i inspector · L list · ? help');
    t.a.select('coder_1');
    t.a.render();
    expect(foot()).toBe('d decide review_gate · enter open · v view · a routes · i inspector · L list · ? help');
    for (const line of [head!, foot()]) expect(line).not.toMatch(/[[\]]/);
    expect(open(teamRun()).screen().at(-1)).not.toContain('decide');
    t.a.online = false;
    t.a.render();
    expect(t.screen()[0]).toContain('○ offline');
    await t.press('L');
    expect(t.screen()[0]).toMatch(/^ wf · r1 · paused/);
    expect(foot()).toContain('L graph');
    expect(t.calls).toEqual([]);
  });

  it('its keys at the bottom can be clicked, on a clean click only, and that decides nothing', async () => {
    const t = open();
    const at = (text: string) => ({ x: t.screen().at(-1)!.indexOf(text), y: 39 });
    const mouse = (c: { x: number; y: number }, release = false) => t.a.onMouse({ ...c, button: 0, release, drag: false, wheel: 0 });
    const list = at('L list');
    mouse(list);
    mouse(at('v view'), true); // let go somewhere else
    expect(t.a.listView).toBe(false);
    mouse(list);
    mouse(list, true);
    expect(t.a.listView).toBe(true);
    const graph = at('L graph');
    mouse(graph);
    mouse(graph, true);
    expect(t.a.listView).toBe(false);
    const decide = at('d decide');
    mouse(decide);
    mouse(decide, true);
    expect(t.a.mode.kind).toBe('card');
    expect(t.calls).toEqual([]);
  });

  it('counts a step that escalated as not done, and one that passed as done', () => {
    expect(open().screen()[0]).toContain('4/9 main path');
    const run = gatedRun().done('reviewer', 'pass');
    run.snap.transitions = [];
    expect(open(run.went('reviewer.pass>integrate')).screen()[0]).toContain('5/9 main path');
  });

  it('keeps every card on the canvas in place while states change', () => {
    const t = open(teamRun());
    const was = t.where();
    const run = teamRun().done('coder_2').now('reviewer');
    t.a.update({ ...t.a.snap, nodes: run.snap.nodes });
    t.a.render();
    expect(t.where()).toEqual(was);
  });

  it('the largest pane and the smallest one draw without a fault', () => {
    for (const [cols, rows] of [[300, 90], [96, 30], [60, 20], [24, 8], [8, 4]] as const) expect(() => open(gatedRun(4), cols, rows)).not.toThrow();
  });
});

describe('the editor', () => {
  const open = (): Harness => editorHarness(savedFile({ version: 1, name: 'calm', ...templateOf('gated') }), { cols: 180, rows: 45 });
  const screen = (h: Harness): string[] => h.a.scr.dump().split('\n');

  it('has the same line at the top, and its keys at the bottom', async () => {
    const h = open();
    expect(screen(h)[0]).toMatch(/^ \S+ · editing +\d+ steps · (✓ saved|\d+ issues?) *$/);
    expect(screen(h)[1]).toMatch(/^─{180}$/);
    expect(screen(h).at(-1)).not.toMatch(/[[\]]/);
    expect(screen(h).at(-1)).toMatch(/\+ add/);
    expect(screen(h).at(-1)).toContain('? help');
    expect(screen(h).at(-1)).not.toContain('s save');
  });

  it('a message gives way to the step that the next key selects', async () => {
    const h = open();
    await h.key(char('V'));
    await h.key({ kind: 'key', name: 'esc', shift: false });
    h.a.flash('something was said');
    expect(screen(h).at(-2)).toContain('something was said');
    await h.key({ kind: 'key', name: 'tab', shift: false });
    expect(screen(h).at(-2)).toContain('ports:');
  });

  it('`a` draws every route and hides them again, and moves no card', async () => {
    const h = open();
    const at = () => [...h.a.scene.boxes.values()].map((b: { id: string; x: number; y: number }) => [b.id, b.x - h.a.view.ox, b.y - h.a.view.oy]);
    const [was, n] = [at(), h.a.seen.routes.length];
    await h.key(char('a'));
    expect(h.a.seen.routes.length).not.toBe(n);
    expect(at()).toEqual(was);
    await h.key(char('a'));
    expect([at(), h.a.seen.routes.length]).toEqual([was, n]);
  });
});
