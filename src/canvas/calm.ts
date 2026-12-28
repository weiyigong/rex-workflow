/**
 * The main path runs straight along row 0. A parallel stage occupies one
 * column in a frame, a step beside the way stands at the step it answers, and lines that go back run in lanes
 * under the graph. Rows and columns here are the layout's own: row 0 is the way, and rows above it are negative.
 * Nothing here knows of a terminal or a colour.
 */
import { fit, textWidth } from './buffer.ts';
import type { Flow, FlowEdge } from './flow.ts';
import { CARD_H, ICON, STOPPED, TITLE_ROW as TITLE, cardWidth, fitName, shapeOf } from './shapes.ts';

/** `unit`: its place on the way, or that of the step it stands at. */
export interface Card { id: string; x: number; y: number; w: number; unit: number }
export interface Unit { x: number; w: number; ids: string[] }
export interface Marker { x: number; y: number; unit: number }
/** The members on the rows that a stage too tall for the pane keeps under its counts. */
export type Slots = readonly (string | null)[];
/** `summary`: the id of the card that counts the members of a stage too tall for the pane. `slots`: who stands under it. */
export interface Frame { x: number; y: number; w: number; h: number; label: string; unit: number; members: string[]; join: string; summary?: string; slots?: Slots }
export interface Layout {
  cards: Map<string, Card>;
  markers: Map<string, Marker>;
  units: Unit[];
  frames: Frame[];
  width: number;
  /** First and last row that a card or a frame takes. */
  top: number;
  bottom: number;
  gap: number;
}

/** A workflow this narrow keeps an open rhythm. */
export const ROOMY = 90;
/** The most members that a stage shows in full. */
export const MEMBERS = 4;
/** Loose steps stand in rows no wider than this, so that a small pane shows them whole. */
const LOOSE_W = 60;
/** The most columns that words over the way take. */
const WAY_W = 24;

const allOf = (n: number) => (n === 2 ? 'both' : `all ${n}`);
function kindOfStage(members: string[]): string {
  const stems = new Set(members.map((id) => id.replace(/_\d+$/, '')));
  const one = [...stems][0]!;
  return stems.size === 1 && one !== members[0] && one.length <= 10 ? `${one}s` : 'steps';
}
/** How a stage and its members are called in words: `both coders`, `all 4 steps`. */
export const stageName = (members: string[]): string => `${allOf(members.length)} ${kindOfStage(members)}`;
/** What the card says that counts them: `4 coders`. With no glyph before it, that is never wider than their own cards. */
export const stageTitle = (members: string[]): string => `${members.length} ${kindOfStage(members)}`;

/** The edges that the way takes from its place `i` to the next. */
const wayEdges = (flow: Flow, i: number): FlowEdge[] => {
  const [from, to] = [[flow.spine[i] ?? []].flat(), [flow.spine[i + 1] ?? []].flat()];
  const join = flow.joins.get(i);
  const on = flow.edges.filter((e) => (from.includes(e.from) || e.from === join) && to.includes(e.to) && e.kind !== 'loop');
  const usual = on.filter((e) => e.kind !== 'exhausted');
  // A step may have no way on but the one it takes when its loop has run out.
  return usual.length ? usual : on;
};
/** What somebody called that piece of the way. It has no other words. */
const wayWords = (flow: Flow, i: number): string => fit([...new Set(wayEdges(flow, i).flatMap((e) => (e.own ? [e.name] : e.kind === 'exhausted' ? [retries(e)] : [])))].join(' · '), WAY_W);

function layout(flow: Flow, gap: number, plan: boolean, compact?: ReadonlyMap<number, Slots>): Layout {
  const isMarker = (x: string | string[] | undefined) => typeof x === 'string' && shapeOf(flow.node.get(x)!.kind) === 'marker';
  const widthOf = (id: string) => cardWidth(flow.node.get(id)!.kind, flow.node.get(id)!.title);
  const cards: Layout['cards'] = new Map();
  const markers: Layout['markers'] = new Map();
  const units: Unit[] = [];
  const frames: Frame[] = [];
  let kept = 0;
  let x = 0;
  flow.spine.forEach((step, unit) => {
    const words = textWidth(wayWords(flow, unit));
    const room = words ? words + 2 : 0;
    if (typeof step === 'string') {
      const marker = isMarker(step);
      const w = marker ? 1 : widthOf(step);
      if (marker) markers.set(step, { x, y: 0, unit });
      else cards.set(step, { id: step, x, y: -TITLE, w, unit });
      units.push({ x, w, ids: [step] });
      x += w + (marker || isMarker(flow.spine[unit + 1]) ? Math.max(1, gap - 1, room) : Math.max(gap, room));
      return;
    }
    // One blank row between two members. The way meets the middle: that row, or the title of the middle member.
    const small = compact?.get(unit);
    const label = `Parallel · ${step.length}`;
    // The card with the counts is no wider than those that it stands for: nothing on the way moves when the pane gets lower.
    // Its name stands in the border, between the corners: a column before it, and a blank on both sides.
    const inner = Math.max(...step.map(widthOf), textWidth(label) + 1);
    const frame = { x, w: inner + 4, label, unit, members: step, join: flow.joins.get(unit)! };
    if (small) {
      // The counts stand on the way. Members come and go under them, in rows that are kept, so nothing else moves.
      const summary = `(stage ${unit})`;
      cards.set(summary, { id: summary, x: x + 2, y: -TITLE, w: inner, unit });
      small.forEach((id, i) => id !== null && cards.set(id, { id, x: x + 2, y: -TITLE + (i + 1) * CARD_H, w: inner, unit }));
      frames.push({ ...frame, y: -TITLE - 2, h: 3 + (small.findLastIndex((id) => id !== null) + 2) * CARD_H, summary, slots: small });
      kept = Math.max(kept, small.length * CARD_H);
    } else {
      const y = -1 - Math.floor(step.length / 2) * (CARD_H + 1) + (step.length % 2 ? -TITLE : 1);
      step.forEach((id, i) => cards.set(id, { id, x: x + 2, y: y + 1 + i * (CARD_H + 1), w: inner, unit }));
      frames.push({ ...frame, y, h: step.length * (CARD_H + 1) + 1 });
    }
    markers.set(frame.join, { x: x + inner + 3, y: 0, unit });
    units.push({ x, w: inner + 4, ids: [...step, frame.join] });
    x += inner + 4 + Math.max(gap, room);
  });
  const last = units.at(-1)!;
  let width = last.x + last.w;
  // Below the last line that comes back to a member of a stage, with two rows for the words of its own line.
  const full = frames.filter((f) => !f.summary);
  const below = Math.max(6, ...full.map((f) => cards.get(f.members.at(-1)!)!.y + TITLE + 3), kept ? kept + 2 : 0);
  for (const [id, b] of flow.beside) {
    const host = cards.get(b.host)!;
    // A row more where a line back into the stage before passes: it crosses the line up, not its head.
    const back = full.some((f) => f.unit === host.unit - 1 && f.members.length % 2 === 0) ? 1 : 0;
    cards.set(id, { id, x: host.x + (b.side === 'above' ? 4 : 0), y: b.side === 'above' ? -TITLE - CARD_H - 2 - back : below, w: widthOf(id), unit: host.unit });
  }
  // Drawn while a workflow is edited, to be picked and connected; a run says it where it stops.
  if (plan) {
    const ends = [...flow.node].filter(([id, n]) => n.kind === 'end' && !markers.has(id)).map(([id]) => id);
    const at = isMarker(flow.spine.at(-1)) ? last.x : width + 1;
    ends.forEach((id, i) => markers.set(id, { x: at, y: 2 + 2 * i, unit: units.length - 1 }));
    if (ends.length) width = Math.max(width, at + 1);
  }
  const all = [...cards.values()];
  return {
    cards, markers, units, frames, gap, width,
    top: Math.min(0, ...all.map((c) => c.y), ...frames.map((f) => f.y)),
    bottom: Math.max(0, ...all.map((c) => c.y + CARD_H - 1), ...frames.map((f) => f.y + f.h - 1), ...[...markers.values()].map((m) => m.y), kept ? kept + CARD_H - TITLE : 0),
  };
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

export type Point = [number, number];
export interface Word { x: number; y: number; text: string }
/**
 * One drawn line. It may stand for several edges: an output that goes to a whole stage enters its frame once.
 */
export interface Line {
  id: string;
  /** Card, marker or stage (`from`: its unit's first member) at its ends. */
  from: string;
  to: string;
  edges: string[];
  /** Every step it concerns: picking one of them shows it. */
  nodes: string[];
  /** A piece of the way: from this unit to the next. */
  spine?: number;
  /** It ties a card beside the way to its step. */
  link?: boolean;
  /** The row of its lane under the graph. */
  lane?: number;
  /** It goes back to a whole stage. */
  whole?: boolean;
  /** It ends the run, which is said where it happens. */
  stop?: boolean;
  points: Point[];
  head: '▴' | '▾' | '◂' | '▸' | null;
  label: Word | null;
}

export const cellsOf = (points: readonly Point[]): Point[] => {
  const out: Point[] = [];
  points.slice(1).forEach(([bx, by], i) => {
    const [ax, ay] = points[i]!;
    const n = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
    for (let k = i ? 1 : 0; k <= n; k++) out.push([ax + Math.sign(bx - ax) * k, ay + Math.sign(by - ay) * k]);
  });
  return out;
};

type Draft = Omit<Line, 'id' | 'from' | 'to' | 'edges' | 'nodes'>;
/** A card, or a marker, as lines meet it: `bottom` is the first free row under it. */
interface Spot { id: string; x: number; w: number; top: number; bottom: number; row: number; unit: number; frame?: Frame }

/** Columns under or over a box where a line may start or end, the usual one first. */
const columns = (s: Pick<Spot, 'x' | 'w'>, first: number): number[] =>
  s.w === 1 ? [s.x] : [first, ...Array.from({ length: s.w - 2 }, (_, i) => s.x + 1 + i)].filter((x) => x > s.x && x < s.x + s.w - 1);

const loopText = (e: FlowEdge, plan: boolean) => (plan ? `↺ ${e.max ?? '∞'}` : `↺ ${e.count}/${e.max ?? '∞'}`);
const retries = (e: FlowEdge) => (/^after \d+$/.test(e.name) ? `${e.name} ${e.name === 'after 1' ? 'retry' : 'retries'}` : e.name);

/** Every line of the graph, drawn or not; null when one has no clear way. `plan`: no run, so a loop says how often it may be used. */
export function linesOf(flow: Flow, l: Layout, plan: boolean): Line[] | null {
  const out: Line[] = [];
  const frameOf = (id: string) => l.frames.find((f) => f.members.includes(id));
  const spot = (id: string): Spot | null => {
    const f = frameOf(id);
    const c = l.cards.get(id) ?? (f?.summary ? l.cards.get(f.summary) : undefined);
    if (c) return { id: c.id, x: c.x, w: c.w, top: c.y, bottom: c.y + CARD_H, row: c.y + TITLE, unit: c.unit, ...(f ? { frame: f } : {}) };
    const m = l.markers.get(id);
    return m ? { id, x: m.x, w: 1, top: m.y, bottom: m.y + 1, row: m.y, unit: m.unit } : null;
  };
  const isEnd = (id: string) => flow.node.get(id)!.kind === 'end' && !flow.spine.includes(id);
  const glyphOf = (id: string) => (flow.node.get(id)!.outcome === 'completed' ? ICON.end! : STOPPED);

  // What is taken: lines may cross at right angles, and only those of one group may share cells.
  const taken = new Map<string, { group: string; how: 'h' | 'v' | 'turn' }[]>();
  const steps = (points: readonly Point[]) => {
    const cells = cellsOf(points);
    return cells.map(([x, y], i) => {
      const [a, b] = [cells[i - 1] ?? cells[i]!, cells[i + 1] ?? cells[i]!];
      return { x, y, how: a[0] === b[0] && a[1] === b[1] ? 'turn' as const : a[1] === b[1] ? 'h' as const : a[0] === b[0] ? 'v' as const : 'turn' as const };
    });
  };
  /** With a head, nothing crosses its last cell. */
  const claim = (points: readonly Point[], group: string, head: Line['head'] = null) => { steps(points).forEach((s, i, all) => taken.set(`${s.x},${s.y}`, [...(taken.get(`${s.x},${s.y}`) ?? []), { group, how: head && i === all.length - 1 ? 'turn' : s.how }])); };
  const boxes = [...l.cards.values()].map((c) => ({ x: c.x, y: c.y, w: c.w, h: CARD_H }));
  const joins = new Set(l.frames.map((f) => f.join));
  const dots = [...l.markers].filter(([id]) => !joins.has(id)).map(([, m]) => m);
  const clear = (points: readonly Point[], group: string, into?: Frame) =>
    steps(points).every(({ x, y, how }) => {
      if (boxes.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) || dots.some((m) => m.x === x && m.y === y)) return false;
      for (const f of l.frames) {
        if (x < f.x || x >= f.x + f.w || y < f.y || y >= f.y + f.h) continue;
        // Only a line to a member goes in, straight through the side.
        if (f !== into || ((x === f.x || x === f.x + f.w - 1) && (how !== 'h' || y === f.y + f.h - 1))) return false;
      }
      return (taken.get(`${x},${y}`) ?? []).every((t) => t.group === group || (how !== 'turn' && t.how !== 'turn' && how !== t.how));
    });

  // The way itself: straight, on row 0. What happens inside a stage is said by its frame.
  let gone = false;
  l.units.slice(1).forEach((u, i) => {
    if (flow.apart.has(i + 1)) return;
    const p = l.units[i]!;
    const over = wayEdges(flow, i);
    if (!over.length) return void (gone = true); // not a line that this layout knows how to draw
    const words = wayWords(flow, i);
    out.push({ id: `way ${i}`, from: p.ids[0]!, to: u.ids[0]!, edges: over.map((e) => e.id), nodes: over.flatMap((e) => [e.from, e.to]), spine: i, points: [[p.x + p.w, 0], [u.x - 1, 0]], head: null, label: words ? { x: p.x + p.w + 1, y: -1, text: words } : null });
    claim([[p.x + p.w, 0], [u.x - 1, 0]], 'way');
  });
  if (gone) return null;
  const done = new Set(out.flatMap((r) => r.edges));
  for (const e of flow.edges) if (isJoin(flow, e.to) && frameOf(e.from)) done.add(e.id);

  // Rows of the return lanes, under everything: one for each step or stage they lead to.
  const lanes = new Map<string, number>();
  const turns = flow.edges.some((e) => {
    const [a, b] = [spot(e.from), spot(e.to)];
    return !done.has(e.id) && a && b && !a.frame && !b.frame && a.top === -TITLE && b.top === -TITLE && Math.abs(a.unit - b.unit) <= 1;
  });
  const base = Math.max(l.bottom, turns ? CARD_H - TITLE + 1 : 0) + 2;
  const laneRow = (key: string) => lanes.get(key) ?? base + 2 * lanes.size;

  /** The first of `drafts` whose cells are free. */
  const add = (e: FlowEdge, all: FlowEdge[], to: string, drafts: Iterable<Draft & { group?: string; into?: Frame }>): boolean => {
    for (const { group = e.id, into, ...d } of drafts) {
      if (!clear(d.points, group, into)) continue;
      claim(d.points, group, d.head);
      if (d.lane !== undefined) lanes.set(group, d.lane);
      out.push({ id: e.id, from: spot(e.from)!.id, to, edges: all.map((x) => x.id), nodes: [...new Set(all.flatMap((x) => [x.from, x.to]))], ...d });
      for (const x of all) done.add(x.id);
      return true;
    }
    return false;
  };

  for (const e of flow.edges) {
    if (done.has(e.id)) continue;
    const a = spot(e.from);
    if (!a) return null;
    const loop = e.kind === 'loop';
    const long = loop ? `${e.name} ${loopText(e, plan)}` : retries(e);
    const said = loop && !e.own ? loopText(e, plan) : long;
    const [ab, under, over] = [a.bottom, a.top > 0 && !a.frame, a.top < -TITLE && !a.frame];
    const same = e.kind === 'exhausted' ? flow.edges.filter((o) => o.kind === 'exhausted' && o.from === e.from && o.port === e.port) : [e];

    if (isEnd(e.to)) {
      // Ending the run is said where it happens: no line across the canvas.
      const word = `${glyphOf(e.to)} ${said}`;
      const w = textWidth(word);
      const drafts: Draft[] = under
        ? [2, 1].map((dy) => ({ stop: true, points: [[a.x - 1, a.top + dy], [a.x - 2, a.top + dy]], head: null, label: { x: a.x - 3 - w, y: a.top + dy, text: word } }))
        : columns(a, a.x + 2).map((x) => ({ stop: true, points: [[x, a.top - 1], [x, a.top - 1]], head: null, label: { x: x + 2, y: a.top - 1, text: word } }));
      if (a.w === 1) drafts.splice(0, Infinity, { stop: true, points: [[a.x, a.top - 1], [a.x, a.top - 1]], head: null, label: { x: a.x + 2, y: a.top - 1, text: word } });
      if (!add(e, same, e.to, drafts)) return null;
      continue;
    }
    const b = spot(e.to);
    if (!b || isJoin(flow, e.to)) return null;

    const f = b.frame;
    const all = f ? flow.edges.filter((x) => x.from === e.from && x.port === e.port && x.kind === e.kind && f.members.includes(x.to)) : same;
    if (f && !a.frame && all.length === f.members.length) {
      // Back to the whole stage: into its frame from below, over a lane that all such outputs share.
      const group = `stage ${f.unit}`;
      const y = laneRow(group);
      const into = f.x + Math.floor(f.w / 2);
      if (!add(e, all, e.to, columns(a, a.x + (under ? 4 : Math.floor(a.w / 2))).map((x) => ({ group, whole: true, lane: y, points: [[x, ab], [x, y], [into, y], [into, f.y + f.h]], head: '▴', label: { x: x - textWidth(long) - 2, y, text: long } })))) return null;
      continue;
    }
    if (f && a.unit === f.unit + 1 && !under && !over) {
      // Back to one member, from the next step: one turn, on the member's own row. Every member has a line and an
      // end of its own, and the nearer it is, the further inside its line runs. In a stage with counts, those
      // without a card share the line to the counts, which says the most used of them.
      const hidden = b.id === f.summary ? flow.edges.filter((o) => o.from === e.from && o.kind === e.kind && f.members.includes(o.to) && !l.cards.has(o.to)) : [e];
      const most = hidden.reduce((p, o) => (o.count > p.count ? o : p));
      const n = f.summary ? 1 : f.members.length;
      const off = f.summary ? f.slots!.indexOf(e.to) + 1 : f.members.indexOf(e.to) - (n - 1) / 2;
      const first = a.x + (f.summary ? 5 : n % 2 ? 6 : 5) + 2 * Math.ceil(Math.abs(off));
      const y = off < 0 ? b.row : off > 0 ? Math.max(ab, b.row) : a.top - 1;
      const label = { x: f.x + f.w + 1, y, text: loop ? `${most.own ? `${most.name} ` : ''}${loopText(most, plan)}` : said };
      const drafts = columns(a, first).map((x): Draft & { into: Frame } => (off
        ? { into: f, points: [[x, off < 0 ? a.top - 1 : ab], [x, y], [b.x + b.w, y]], head: '◂', label }
        // The middle one is behind the way itself: over it, and down into the card.
        : { into: f, points: [[x, y], [x, y], [b.x + b.w - 3, y]], head: '▾', label }));
      if (!add(e, hidden, b.id, drafts)) return null;
      continue;
    }

    const drafts: (Draft & { group?: string; into?: Frame })[] = [];
    const tie = flow.beside.get(e.to)?.host === e.from || flow.beside.get(e.from)?.host === e.to;
    const link = flow.beside.get(e.to)?.host === e.from;
    if (!f && !a.frame && (over || b.top < -TITLE)) {
      // To and from a repair above: straight up, straight down.
      const down = a.top < b.top;
      const [hi, lo] = down ? [a, b] : [b, a];
      const first = down ? Math.min(hi.x + hi.w - 4, lo.x + 4) : lo.x + Math.floor(lo.w / 2) + 1;
      if (hi.bottom < lo.top) for (const x of columns(lo, first)) {
        if (x <= hi.x || x >= hi.x + hi.w - 1) continue;
        drafts.push(down
          ? { points: [[x, hi.bottom], [x, lo.top - 1]], head: '▾', label: loop ? { x: x + 2, y: lo.top - 1, text: long } : null }
          : { link, points: [[x, lo.top - 1], [x, hi.bottom]], head: '▴', label: { x: x - textWidth(said) - 1, y: lo.top - 1, text: said } });
      }
      // Further on or back: along its title, then down.
      if (down) for (const x of columns(b, b.x + 4)) if (x > a.x + a.w || x < a.x - 1) {
        const from = x > a.x ? a.x + a.w : a.x - 1;
        drafts.push({ points: [[from, a.row], [x, a.row], [x, b.top - 1]], head: '▾', label: { x: x > a.x ? from + 1 : from - textWidth(long), y: a.row - 1, text: long } });
      }
    } else if (!f && b.top > 0 && !under) {
      // Down to what a person decides. An exhausted loop's line stands further in than a failure's.
      const first = e.kind === 'exhausted' && l.frames.some((x) => x.unit === a.unit - 1) ? a.x + 11 : b.x + 3;
      for (const x of columns(a, first)) if (x > b.x && x < b.x + b.w - 1) drafts.push({ link, points: [[x, ab], [x, b.top - 1]], head: '▾', label: { x: first === b.x + 3 ? x - 1 - textWidth(said) : x + 2, y: ab + 1, text: said } });
      const side = a.x < b.x ? { x: b.x - 1, head: '▸' as const } : { x: b.x + b.w, head: '◂' as const };
      for (const x of columns(a, a.x + 3)) drafts.push({ link, points: [[x, ab], [x, b.row], [side.x, b.row]], head: side.head, label: { x: x + 2, y: ab + 1, text: said } });
    } else if (!f && under && a.unit === b.unit && b.top === -TITLE) {
      for (const x of columns(b, a.x + 7)) if (x > a.x && x < a.x + a.w - 1) drafts.push({ points: [[x, a.top - 1], [x, b.bottom]], head: '▴', label: { x: x + 2, y: b.bottom, text: said } });
    } else if (!f && under && b.x > a.x && b.top <= 0) {
      // Clear of the words beside the line that comes down into `a`.
      for (const x of columns(b, b.x + (a.x + a.w >= b.x + 2 ? 5 : b.w - 3))) if (x > a.x + a.w) drafts.push({ points: [[a.x + a.w, a.row], [x, a.row], [x, b.bottom]], head: '▴', label: { x: x - textWidth(said) - 1, y: a.top - 1, text: said } });
    } else if (!f && !a.frame && !under && b.top <= 0 && Math.abs(a.unit - b.unit) <= 1) {
      // Back to the step before, or to itself, or on when a loop has run out: a short turn under both.
      const y = ab + 1;
      const [x0, x1] = a.unit > b.unit ? [a.x + 8, b.x + b.w - 4] : a.unit === b.unit ? [a.x + a.w - 3, a.x + 2] : [a.x + a.w - 4, b.x + 3];
      for (const from of columns(a, x0)) for (const to of columns(b, x1)) if (from !== to && a.bottom === b.bottom) {
        drafts.push({ points: [[from, ab], [from, y], [to, y], [to, b.bottom]], head: '▴', label: { x: Math.min(from, to) + 2, y, text: said } });
      }
    } else if (!f && !a.frame && !under && !loop && b.unit > a.unit + 1 && a.top === -TITLE) {
      // A shortcut goes over what it leaves out.
      for (const y of [-4, -6, -8]) for (const from of columns(a, a.x + a.w - 4)) for (const to of columns(b, b.x + 4)) {
        drafts.push({ points: [[from, a.top - 1], [from, y], [to, y], [to, b.top - 1]], head: '▾', label: { x: from + 2, y, text: said } });
      }
    }
    if (!tie || !drafts.length) {
      // Anything else: a lane under the graph.
      const group = f ? `stage ${f.unit}` : e.to;
      const y = laneRow(group);
      const start = a.frame ? { x: a.frame.x, w: a.frame.w, bottom: a.frame.y + a.frame.h } : a;
      const end = f ? { x: f.x, w: f.w, bottom: f.y + f.h } : b;
      const words = `${a.frame ? `${e.from}.` : ''}${long}${f ? ` → ${e.to}` : ''}`;
      const ends = f ? [f.x + Math.floor(f.w / 2)] : columns(end, end.x + 4);
      for (const to of ends) for (const x of columns(start, start.x + start.w - 4)) {
        if (x !== to) drafts.push({ group, lane: y, points: [[x, start.bottom], [x, y], [to, y], [to, end.bottom]], head: '▴', label: { x: x > to ? x - textWidth(words) - 2 : x + 2, y, text: words } });
      }
    }
    if (!add(e, same, b.id, drafts)) return null;
  }
  return out;
}

const isJoin = (flow: Flow, id: string) => flow.node.get(id)?.kind === 'join';

/** Corners of a line, the one where it leaves its card included. */
export const bends = (points: readonly Point[]): number =>
  points.slice(1, -1).filter(([x, y], i) => {
    const [p, n] = [points[i]!, points[i + 2]!];
    return (p[0] === x && p[1] === y) || !((p[0] === x && x === n[0]) || (p[1] === y && y === n[1]));
  }).length;

/** A layout with every line it may ever show, and the rows it needs for them: `a` and a selection never move it. */
export interface Plan { layout: Layout; lines: Line[]; height: number }

/**
 * From the workflow and the pane's height (`rows`): no status and no selection ever moves a card. A stage of more
 * than four, or one that leaves no rows for its lanes, is one card with counts, and under it at most two members
 * of `wanted` (the first ones): more lines back would not fit under the next step. One that was there before keeps
 * its rows (`were`, by the place of its stage). Null: some line has no clear way.
 */
export function planOf(flow: Flow, rows: number, plan: boolean, wanted: readonly string[] = [], were: ReadonlyMap<number, Slots> = new Map()): Plan | null {
  const gap = layout(flow, 4, plan).width <= ROOMY ? 4 : 2;
  const at = (compact?: ReadonlyMap<number, Slots>): Plan | null => {
    const l = layout(flow, gap, plan, compact);
    if (overlaps(l)) return null;
    const lines = linesOf(flow, l, plan);
    if (!lines) return null;
    const ys = lines.flatMap((r) => r.points.map(([, y]) => y));
    const low = Math.max(l.bottom, ...ys);
    l.top = Math.min(l.top, ...ys);
    return { layout: l, lines, height: placeLoose(flow, l, low) - l.top + 1 };
  };
  const stages = flow.spine.flatMap((x, unit) => (typeof x === 'string' ? [] : [{ unit, members: x }]));
  const slotsOf = (n: number, unit: number, members: string[]): Slots => {
    const shown = wanted.filter((id) => members.includes(id)).slice(0, n);
    const kept = Array.from({ length: n }, (_, i) => shown.find((id) => id === were.get(unit)?.[i]) ?? null);
    const rest = members.filter((id) => shown.includes(id) && !kept.includes(id));
    return kept.map((id) => id ?? rest.shift() ?? null);
  };
  const small = (n: number, which: typeof stages) => at(new Map(which.map(({ unit, members }) => [unit, slotsOf(n, unit, members)])));
  const large = stages.filter((s) => s.members.length > MEMBERS);
  const full = large.length ? null : at();
  if (!stages.length || (full && full.height <= rows)) return full;
  const some = large.length ? small(2, large) : null;
  if (some && some.height <= rows) return some;
  const two = small(2, stages);
  return (two && two.height <= rows ? two : small(1, stages)) ?? two ?? some ?? full;
}

/** Would two cards, or a card and a frame that is not its own, share cells (or touch)? */
function overlaps(l: Layout): boolean {
  const beside = [...l.cards.values()].filter((c) => !l.units[c.unit]!.ids.includes(c.id) && !l.frames.some((f) => f.summary === c.id));
  const rects = [...[...l.cards.values()].map((c) => ({ ...c, h: CARD_H })), ...l.frames.map((f) => ({ ...f, id: '' }))];
  return beside.some((c) => rects.some((r) => r.id !== c.id && c.x < r.x + r.w + 1 && r.x < c.x + c.w + 1 && c.y < r.y + r.h && r.y < c.y + CARD_H));
}

/** Steps without a line stand under the graph, in rows. Returns the last row in use. */
function placeLoose(flow: Flow, l: Layout, low: number): number {
  let [x, y, last] = [0, low + 2, low];
  for (const id of flow.loose) {
    const { kind, title } = flow.node.get(id)!;
    const marker = shapeOf(kind) === 'marker';
    const w = marker ? 1 : cardWidth(kind, title);
    if (x && x + w > LOOSE_W) [x, y] = [0, y + CARD_H + 1];
    // It comes and goes with the unit over it.
    const unit = Math.max(0, l.units.findLastIndex((u) => u.x <= x));
    if (marker) l.markers.set(id, { x, y: y + TITLE, unit });
    else l.cards.set(id, { id, x, y, w, unit });
    last = y + CARD_H - 1;
    x += w + 2;
  }
  return last;
}

// ---------------------------------------------------------------------------
// The part of the graph on screen
// ---------------------------------------------------------------------------

export type Alert = 'working' | 'needs' | 'error';
const ALERTS: Record<Alert, { rank: number; glyph: string }> = { working: { rank: 1, glyph: '●' }, needs: { rank: 2, glyph: '◇' }, error: { rank: 3, glyph: '✗' } };
export const alertRank = (a: Alert | null): number => (a ? ALERTS[a].rank : 0);
/** What of a step has to be said even where it is not on screen. */
export type AlertOf = (id: string) => Alert | null;

/** What is off one side of the screen, in words. `border`: no column is left for it, so the last card's border says it. */
export interface Off { text: string; steps: number; alert: Alert | null; border: boolean }
/** The part of the graph on screen: whole units, with everything that stands at them. `ox`: the layout's column at the left edge. */
export interface Window { from: number; to: number; ox: number; left: Off | null; right: Off | null }

/** Is it one of the steps that the header counts: neither a marker nor a card beside the way? */
export const isStep = (l: Layout, id: string): boolean => l.cards.has(id) || l.frames.some((f) => f.members.includes(id));
const cardsAt = (l: Layout, unit: number) => [...l.cards.values()].filter((c) => c.unit === unit);
export const unitOf = (l: Layout, id: string): number => {
  const on = l.units.findIndex((u) => u.ids.includes(id));
  return on >= 0 ? on : (l.cards.get(id)?.unit ?? l.markers.get(id)?.unit ?? -1);
};

/** Columns beside a count that are kept for the sign of what wants something there: it comes and goes, and no card moves. */
const GUTTER = 2;

/**
 * Every way to show whole units in `cols` columns, with what it has to say about the rest, all of it paid for. Where
 * a card stands never depends on what is wrong off screen: that only changes the words in the columns kept for them.
 */
export function windows(l: Layout, alertOf: AlertOf, cols: number): Window[] {
  const last = l.units.length - 1;
  const out: Window[] = [];
  const off = (i: number, j: number, dir: 'left' | 'right') => {
    if (j < i) return null;
    const ids = l.units.slice(i, j + 1).flatMap((u) => u.ids);
    // Steps of the way, as the header counts them. A card beside it goes with its step, and is named if it wants something.
    const steps = ids.filter((id) => isStep(l, id)).length;
    const beside = Array.from({ length: j - i + 1 }, (_, k) => cardsAt(l, i + k)).flat().map((c) => c.id);
    const worst = [...new Set([...ids, ...beside])].flatMap((id) => { const alert = alertOf(id); return alert ? [{ id, alert }] : []; }).sort((a, b) => alertRank(b.alert) - alertRank(a.alert))[0];
    const count = steps ? `${steps}` : dir === 'left' ? 'start' : 'end';
    const glyph = worst ? ALERTS[worst.alert].glyph : '';
    // A report has no card, so a failed one is named.
    const named = worst && l.markers.has(worst.id) ? [`${steps ? `${steps} ` : ''}${glyph} ${worst.id}`] : [];
    const signed = steps ? `${count} ${glyph}` : `${glyph} ${count}`;
    /** What fits in `w` columns, the most telling first. The last one always does: its sign stands in place of the line. */
    const said = (w: number): string => {
      const forms = (worst ? [...named, signed] : [count]).map((s) => (dir === 'left' ? `‹ ${s} ─` : `─ ${s} ›`));
      const short = dir === 'left' ? `‹ ${signed}` : `${signed} ›`;
      const text = forms.find((s) => textWidth(s) <= w) ?? short;
      // What the sign would take is a piece of the line meanwhile.
      const rest = dir === 'left' ? '─'.repeat(Math.max(0, w - textWidth(text))) : '';
      return text + rest;
    };
    return { steps, alert: worst?.alert ?? null, w: textWidth(`‹ ${count} ─`), said, onBorder: [...named, ...(worst ? [signed] : []), count].map((s) => `${s} ›`) };
  };
  const right = (i: number) => Math.max(l.units[i]!.x + l.units[i]!.w, ...cardsAt(l, i).map((c) => c.x + c.w));
  for (let from = 0; from <= last; from++) for (let to = from, cards = 0; to <= last; to++) {
    cards = Math.max(cards, right(to), to === last ? l.width : 0);
    const [a, b] = [l.units[from]!, l.units[to]!];
    if (cards - a.x > cols) break;
    const [lo, hi] = [off(0, from - 1, 'left'), off(to + 1, last, 'right')];
    // The start costs less than saying that it is missing. The end is shown whole, or said.
    if ((lo && !lo.steps) || (hi && !hi.steps && !isStep(l, b.ids[0]!))) continue;
    const end = b.x + b.w;
    const short = hi && !hi.steps ? hi.onBorder.filter((t) => textWidth(t) + 4 <= b.w) : [];
    const ways = [false, ...(short.length ? [true] : [])].flatMap((border) => (lo ? [lo.w + GUTTER, lo.w] : [0]).map((w) => ({ border, w })));
    const way = ways.find(({ border, w }) => cards - (a.x - w) <= cols && (!hi || border || end + hi.w - (a.x - w) <= cols));
    if (!way) continue;
    const ox = a.x - way.w;
    out.push({
      from, to, ox,
      left: lo && { text: lo.said(way.w), steps: lo.steps, alert: lo.alert, border: false },
      right: hi && { text: way.border ? short[0]! : hi.said(cols - (end - ox)), steps: hi.steps, alert: hi.alert, border: way.border },
    });
  }
  return out;
}

/** Where the words for what is off a side of the screen stand. */
export function offAt(l: Layout, p: Window, side: 'left' | 'right'): Word | null {
  const o = p[side];
  if (!o) return null;
  if (side === 'left') return { x: p.ox, y: 0, text: o.text };
  const u = l.units[p.to]!;
  return o.border ? { x: Math.max(u.x + 1, u.x + u.w - 4 - textWidth(o.text)), y: CARD_H - TITLE - 1, text: ` ${o.text} ` } : { x: u.x + u.w, y: 0, text: o.text };
}

/**
 * The view keeps its first unit (`was`) while `focus` is whole on it, and else moves as little as it can. Without
 * one, it shows the most it can around `host`, the step the run is at. `free`: the user moved it, wherever `focus` is.
 */
export function pan(l: Layout, alertOf: AlertOf, cols: number, at: { focus: string | null; host: string | null; was?: number; free?: boolean }): Window {
  const all = windows(l, alertOf, cols);
  const unit = (id: string | null) => (id === null ? -1 : unitOf(l, id));
  const shows = (p: Window) => l.units.slice(p.from, p.to + 1).flatMap((u) => u.ids).filter((id) => isStep(l, id)).length;
  const best = (list: Window[], score: (p: Window) => number) => list.reduce<Window | null>((a, b) => (!a || score(b) > score(a) ? b : a), null);
  const around = (u: number) => (u < 0 ? all : all.filter((p) => p.from <= u && u <= p.to));
  const host = unit(at.host);
  const focus = unit(at.focus) < 0 ? host : unit(at.focus);
  const home = best(around(host), (p) => shows(p) * 100 + (p.right ? 0 : 5) - (host < 0 ? p.from : Math.abs(host - p.from - (p.to - host))));
  const near = (from: number, list = around(focus)) => best(list, (p) => -Math.abs(p.from - from) * 100 + p.to);
  const holds = (p: Window) => focus < 0 || (p.from <= focus && focus <= p.to);
  const view = at.was !== undefined ? near(at.was, at.free ? all : around(focus)) : !home || holds(home) ? home : near(home.from);
  if (view) return view;
  // Not even one step fits: it is cut at the edge of the pane, and the rest is said nowhere.
  const only = Math.max(0, focus);
  return { from: only, to: only, ox: l.units[only]?.x ?? 0, left: null, right: null };
}

// ---------------------------------------------------------------------------
// What is drawn of it
// ---------------------------------------------------------------------------

/** `latest`: the last thing that happened. `history`: how it got there. `possible`: not travelled, or not in this round. */
export type Tense = 'latest' | 'history' | 'possible';
export type Tone = 'hairline' | 'rail' | 'line' | 'faint' | 'muted' | 'text';
export interface Look {
  selected: string | null;
  /** The members of the stage that is selected, if it is one. */
  stage?: readonly string[];
  latest: ReadonlySet<string>;
  history: ReadonlySet<string>;
  /** Every route, not only what matters now. */
  all: boolean;
  /** No run: nothing has a tense, and possible lines are as solid as any. */
  plan: boolean;
  /** Was this piece of the way gone? */
  taken: (unit: number) => boolean;
  /** An edge of the graph that was ever travelled. */
  travelled: (edge: string) => boolean;
  /** Is it an end that the run got to, and failed with? */
  broke: (id: string) => boolean;
  /** The marker that failed, if one did: its words take the row under it. */
  failed: string | null;
  titleOf: (id: string) => string;
}

export interface Drawn { line: Line; words: Word[]; tone: Tone; wordTone: Tone; dashed: boolean; strong: boolean }
export interface Picture {
  /** Lines on screen, clipped to it. */
  drawn: Drawn[];
  glyphs: { x: number; y: number; ch: string; tone: Tone }[];
  /** `failed`: it says that the run failed. */
  words: (Word & { tone: Tone; failed?: boolean })[];
  /** `✗ report failed`, where it fits. */
  failed: Word | null;
}

const tenseOf = (r: Line, k: Pick<Look, 'latest' | 'history'>): Tense => (r.edges.some((e) => k.latest.has(e)) ? 'latest' : r.edges.some((e) => k.history.has(e)) ? 'history' : 'possible');

const [N, E, S, W] = [1, 2, 4, 8] as const;
const GLYPH: Record<number, string> = { [N]: '│', [S]: '│', [E]: '─', [W]: '─', [N | S]: '│', [E | W]: '─', [S | E]: '╭', [S | W]: '╮', [N | E]: '╰', [N | W]: '╯', [N | S | E]: '├', [N | S | W]: '┤', [E | W | S]: '┬', [E | W | N]: '┴', [N | E | S | W]: '┼' };
/** Not travelled: dashed. The corners stay. */
const DASH: Record<string, string> = { '─': '╌', '│': '╎' };
const WEIGHT: readonly Tone[] = ['hairline', 'rail', 'line', 'muted'];

/** Does it concern what is selected? */
const concerns = (r: Line, k: Pick<Look, 'selected' | 'stage'>): boolean => k.selected !== null && [k.selected, ...(k.stage ?? [])].some((id) => r.nodes.includes(id));

/** The way, the ties of the cards beside it, the last transition, and what touches the selected step; or everything. */
export const chosen = (r: Line, k: Pick<Look, 'selected' | 'stage' | 'latest' | 'history' | 'all'>): boolean =>
  r.spine !== undefined || !!r.link || k.all || concerns(r, k) || tenseOf(r, k) !== 'possible';

/** The part of a line from its start as far as column `edge`, which cuts off what is right (or left) of it. */
function upTo(points: readonly Point[], edge: number, right: boolean): Point[] {
  const over = (x: number) => (right ? x > edge : x < edge);
  if (!points.length || over(points[0]![0])) return [];
  const at = points.findIndex(([x]) => over(x));
  const part: Point[] = at < 0 ? [...points] : [...points.slice(0, at), [edge, points[at]![1]]];
  return part.some(([x, y]) => x !== part[0]![0] || y !== part[0]![1]) ? part : [];
}

/** `rows`: first and last row on screen; no word is cut at an edge. `inCells`: is this line drawn in glyphs (not by a sprite)? */
export function picture(flow: Flow, plan: Plan, p: Window, cols: number, rows: readonly [number, number], k: Look, inCells: (r: Line) => boolean = () => true): Picture {
  const { layout: l, lines } = plan;
  const onScreen = (unit: number) => unit >= p.from && unit <= p.to;
  const cardSeen = (id: string) => onScreen(unitOf(l, id));
  const [edgeL, edgeR] = [p.ox, p.ox + cols - 1];
  /** Lines without a lane that leave the screen: what stands at the end that is off it, and at which side that is. */
  const cuts = new Map<Line, { out: Line; right: boolean }>();
  /** The part of a line on screen. If one end is off it, it runs to that edge. */
  const clip = (r: Line): Line | null => {
    if (r.spine !== undefined) return onScreen(r.spine) && onScreen(r.spine + 1) ? r : null;
    const [a, b] = [cardSeen(r.from), r.stop ? cardSeen(r.from) : cardSeen(r.to)];
    if (a && b) return r;
    if (a === b) return null;
    if (r.lane === undefined) {
      const right = unitOf(l, a ? r.to : r.from) > p.to;
      const part = upTo(a ? r.points : r.points.toReversed(), right ? edgeR : edgeL, right);
      const cut = { ...r, points: a ? part : part.toReversed(), head: a ? null : r.head, label: null };
      cuts.set(cut, { out: r, right });
      return cut;
    }
    const right = (b ? r.points[0]![0] : r.points.at(-1)![0]) > (b ? r.points.at(-1)![0] : r.points[0]![0]);
    const edge: Point = [right ? edgeR : edgeL, r.lane];
    return { ...r, points: b ? [edge, ...r.points.slice(2)] : [...r.points.slice(0, 2), edge], head: b ? r.head : null, label: b ? null : r.label };
  };
  const all = lines.flatMap((r) => clip(r) ?? []);
  // One whose card stands at the very edge has only words.
  const seen = all.filter((r) => r.points.length > 1);
  const show = (r: Line) => chosen(r, k);
  const drawn = seen.filter(show);
  const inside = (x: number, y: number) => x >= edgeL && x <= edgeR && y >= rows[0] && y <= rows[1];

  const inkOf = (r: Line): { tone: Tone; wordTone: Tone; dashed: boolean; strong: boolean } => {
    const tense = tenseOf(r, k);
    const mine = r.spine === undefined && concerns(r, k);
    if (tense === 'latest') return { tone: 'muted', wordTone: 'text', dashed: false, strong: true };
    if (tense === 'history') return { tone: 'rail', wordTone: 'faint', dashed: false, strong: false };
    if (r.spine !== undefined) return { tone: k.taken(r.spine) ? 'line' : 'rail', wordTone: 'faint', dashed: false, strong: false };
    const dashed = !k.plan && !r.edges.some(k.travelled);
    return { tone: mine ? 'line' : 'rail', wordTone: mine ? 'muted' : 'faint', dashed, strong: mine };
  };

  // Lines meet in one grid of directions, so lanes that join become ┴ and not a pile of corners. The stronger one shows.
  const mask = new Map<string, { bits: number; tone: Tone; dashed: boolean }>();
  const key = (x: number, y: number) => `${x},${y}`;
  for (const r of drawn.filter(inCells)) {
    const ink = inkOf(r);
    const mark = (x: number, y: number, bit: number) => {
      const m = mask.get(key(x, y));
      mask.set(key(x, y), { bits: (m?.bits ?? 0) | bit, tone: m && WEIGHT.indexOf(m.tone) > WEIGHT.indexOf(ink.tone) ? m.tone : ink.tone, dashed: ink.dashed && (m?.dashed ?? true) });
    };
    r.points.slice(1).forEach(([bx, by], i) => {
      const [ax, ay] = r.points[i]!;
      const [dx, dy] = [Math.sign(bx - ax), Math.sign(by - ay)];
      // A point of its own: a stub on its card, or the turn of a line that starts at its card's top.
      if (!dx && !dy) return mark(ax, ay, r.spine !== undefined ? E | W : r.points.length === 2 ? N | S : (l.cards.get(r.from)?.y ?? 0) > ay ? S : N);
      const [out, back] = dx > 0 ? [E, W] : dx < 0 ? [W, E] : dy > 0 ? [S, N] : [N, S];
      const n = Math.max(Math.abs(bx - ax), Math.abs(by - ay));
      for (let s = 0; s <= n; s++) {
        if (s < n) mark(ax + dx * s, ay + dy * s, out);
        if (s) mark(ax + dx * s, ay + dy * s, back);
      }
    });
  }
  const glyphs: Picture['glyphs'] = [];
  for (const [at, m] of mask) {
    const [x, y] = at.split(',').map(Number) as [number, number];
    const ch = GLYPH[m.bits] ?? '┼';
    glyphs.push({ x, y, ch: m.dashed ? (DASH[ch] ?? ch) : ch, tone: m.tone });
  }
  for (const r of drawn) if (r.head && inCells(r)) glyphs.push({ x: r.points.at(-1)![0], y: r.points.at(-1)![1], ch: r.head, tone: inkOf(r).tone });

  // Words go where nothing else is, on the cells as they will be. Every line on screen has its place, drawn or not,
  // so `a` moves no words. They may only interrupt a straight piece of their own line: a corner or a junction stays.
  const owner = new Map<string, { straight: boolean; of: Set<string> }>();
  const lineOf = (r: Line) => (r.lane === undefined ? r.id : `lane ${r.lane}`);
  for (const r of seen) r.points.slice(1).forEach(([bx, by], i) => {
    const [ax, ay] = r.points[i]!;
    for (let s = 0, n = Math.max(Math.abs(bx - ax), Math.abs(by - ay)); s <= n; s++) {
      const at = key(ax + Math.sign(bx - ax) * s, ay + Math.sign(by - ay) * s);
      const was = owner.get(at);
      const edge = (s === n && i === r.points.length - 2 && !r.head && r.lane !== undefined) || (!s && !i && r.lane !== undefined && (ax === edgeR || ax === edgeL));
      owner.set(at, { straight: ay === by && ax !== bx && ((s > 0 && s < n) || edge) && (was?.straight ?? true), of: (was?.of ?? new Set()).add(lineOf(r)) });
    }
  });
  const held = new Set<string>();
  const rects = [
    ...[...l.cards.values()].filter((c) => onScreen(c.unit)).map((c) => ({ x: c.x, y: c.y, w: c.w, h: CARD_H })),
    ...[...l.markers.values()].filter((m) => onScreen(m.unit)).map((m) => ({ x: m.x, y: m.y, w: 1, h: 1 })),
  ];
  const isBox = (x: number, y: number) => rects.some((c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h);
  const isFrame = (x: number, y: number) => l.frames.some((f) => onScreen(f.unit) && x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h && (x === f.x || x === f.x + f.w - 1 || y === f.y || y === f.y + f.h - 1));
  for (const o of [offAt(l, p, 'left'), offAt(l, p, 'right')]) if (o) for (let i = 0; i < textWidth(o.text); i++) held.add(key(o.x + i, o.y));
  // Under the marker that failed, or as near to that as nothing else is: it covers no line and no arrow head, drawn or not.
  // One that is off the screen is named at its edge, if the words for what is there had no room to do that.
  const failedAt = ((): Word | null => {
    if (!k.failed) return null;
    const clean = (x: number, y: number, w: number) => Array.from({ length: w + 2 }, (_, i) => x - 1 + i).every((c, i) =>
      !owner.has(key(c, y)) && !held.has(key(c, y)) && (i === 0 || i > w || (inside(c, y) && !isBox(c, y) && !isFrame(c, y))));
    const under = CARD_H - TITLE;
    if (!cardSeen(k.failed)) {
      const text = `✗ ${k.failed} ›`;
      const x = edgeR - textWidth(text) + 1;
      const y = !p.right || p.right.text.includes(k.failed) ? undefined : [1, 2, 3, 4, 5, 6, 7, 8, 9, -2, -3, -4, -5].find((y) => clean(x, y, textWidth(text)));
      return y === undefined ? null : { text, x, y };
    }
    const title = k.titleOf(k.failed);
    const ys = [0, 1, 2, 3, 4, 5].map((d) => under + d).concat([-2, -3, -4, -5]);
    for (const text of [...new Set([title, fitName(title, 16), fitName(title, 10)].map((t) => `✗ ${t} failed`)), '✗ failed']) {
      const w = textWidth(text);
      for (const y of ys) for (let x = Math.min(l.width, edgeR + 1) - w; x >= Math.max(edgeL, l.width - w - 12); x--) if (clean(x, y, w)) return { text, x, y };
    }
    return null;
  })();
  const free = (x: number, y: number, text: string, line: string): boolean => {
    const w = textWidth(text);
    for (let i = -1; i <= w; i++) {
      const at = key(x + i, y);
      const own = owner.get(at);
      const end = i < 0 || i === w;
      if (held.has(at) || (own && !(own.straight && own.of.size === 1 && own.of.has(line)))) return false;
      if (!end && (!inside(x + i, y) || isBox(x + i, y) || isFrame(x + i, y) || (failedAt && y === failedAt.y && x + i >= failedAt.x - 1 && x + i <= failedAt.x + textWidth(failedAt.text)))) return false;
    }
    return true;
  };
  const words: Picture['words'] = [];
  const write = (list: Word[], tone: Tone, failed = false) => {
    for (const w of list) {
      // A blank on both sides of what interrupts a line.
      for (const x of [w.x - 1, w.x + textWidth(w.text)]) if (owner.get(key(x, w.y))?.straight && mask.has(key(x, w.y)) && x >= edgeL && x <= edgeR) words.push({ x, y: w.y, text: ' ', tone });
      words.push({ ...w, tone, failed });
    }
  };
  /** The first of the places where all of it is free. */
  const settle = (places: Iterable<Word[]>, line: string): Word[] => {
    let at: Word[] = [];
    for (const ws of places) if (ws.every((w) => free(w.x, w.y, w.text, line))) { at = ws; break; }
    for (const w of at) for (let i = 0; i < textWidth(w.text); i++) held.add(key(w.x + i, w.y));
    return at;
  };
  const placed = new Map<Line, Word[]>();

  for (const r of seen) {
    if (!r.label) continue;
    const tense = tenseOf(r, k);
    const broke = !!r.stop && tense !== 'possible' && k.broke(r.to);
    const say = r.stop && tense !== 'possible' ? `${broke ? '✗' : r.label.text.slice(0, 1)} ${k.titleOf(r.to)}` : r.label.text;
    const [cut, loop] = [say.lastIndexOf(' '), say.indexOf(' ↺')];
    const aside = !!r.stop && r.points[1]![0] < r.points[0]![0];
    const home = { x: aside ? r.label.x + textWidth(r.label.text) - textWidth(say) : r.label.x, y: r.label.y, text: say };
    // Beside a piece of its line that goes down, right or left of it, in one row or in two.
    const [[x0, y0], [, y1]] = [r.points[0]!, r.points[1]!];
    const near = Array.from({ length: Math.abs(y1 - y0) + 1 }, (_, i) => Math.min(y0, y1) + i).filter((y) => y !== r.lane).sort((a, b) => Math.abs(a - home.y) - Math.abs(b - home.y) || a - b);
    const beside = (texts: string[]): Word[][] => [1, -1].flatMap((side) => near.map((y) => texts.map((t, i) => ({ x: side > 0 ? x0 + 2 : x0 - 1 - Math.max(...texts.map(textWidth)), y: y + i, text: t }))));
    const halves = [say.slice(0, cut), say.slice(cut + 1)];
    const places = [
      [home],
      ...(r.link ? [beside([say])[0]!, ...beside(halves).slice(0, near.length)] : []),
      ...(aside ? [] : beside([say])),
      ...(cut > 0 && loop < 0 && !r.stop ? beside(halves) : []),
      ...(r.lane === undefined ? [] : [[{ ...home, y: r.lane + 1 }], [{ ...home, x: x0, y: r.lane + 1 }]]),
      ...(loop > 0 ? beside([say.slice(0, loop), say.slice(loop + 1)]) : []),
      ...(r.link && say.startsWith('after ') ? beside([say.slice(6)]) : []),
      // A stop at the edge: the sign on its line, the word under it.
      ...(aside ? [say.slice(2), r.label.text.slice(2)].map((t) => [{ x: x0 - 3, y: y0, text: say.slice(0, 1) }, { x: x0 - textWidth(t), y: y0 + 1, text: t }]) : []),
    ];
    const at = settle(places, lineOf(r));
    // A card beside the way says itself when the run comes to it.
    const silent = r.link && !k.all && tense === 'possible' && !(k.selected !== null && r.nodes.includes(k.selected));
    if (!show(r) || silent) continue;
    placed.set(r, at);
    write(at, inkOf(r).wordTone, broke);
  }

  // Where a line goes on that leaves the screen, or comes from: on it, else as near to it as there is room. Lanes have
  // rows of their own under the graph, and so have the words for them.
  const lanes = new Set(lines.flatMap((r) => (r.lane === undefined ? [] : [r.lane])));
  for (const [r, { out, right }] of cuts) {
    const leaves = cardSeen(out.from);
    const far = leaves ? out.to : out.from;
    const f = l.frames.find((x) => x.summary === far || (!!out.whole && x.members.includes(far)));
    const name = f ? stageName(f.members) : far;
    const names = [...new Set([name, fitName(name, 14), fitName(name, 9)])];
    const texts = leaves ? [...(out.label ? names.slice(0, 2).map((n) => `${out.label!.text} → ${n}`) : []), ...names.map((n) => `to ${n}`)] : names.map((n) => `from ${n}`);
    const end = (leaves ? r.points.at(-1) : r.points[0]) ?? (leaves ? out.points[0]! : out.points.at(-1)!);
    const ys = Array.from({ length: rows[1] - rows[0] + 1 }, (_, i) => rows[0] + i).filter((y) => Math.abs(y - end[1]) <= 12).sort((a, b) => Math.abs(a - end[1]) - Math.abs(b - end[1]) || b - a);
    const places = function* (): Generator<Word[]> {
      for (const onLanes of [false, true]) for (const inward of [0, 1, 2, 4, 8, 16]) for (const t of texts) for (const y of ys) {
        if (lanes.has(y) && !onLanes) continue;
        const text = right ? `${t} ›` : `‹ ${t}`;
        yield [{ x: right ? edgeR - textWidth(text) + 1 - inward : edgeL + inward, y, text }];
      }
    };
    const at = settle(places(), lineOf(r));
    if (!show(r)) continue;
    if (r.points.length > 1) placed.set(r, at);
    write(at, inkOf(r).wordTone);
  }

  // What the lanes that leave the screen come from, or go to: on the lane, or if that has no room, under its arrow.
  for (const y of new Set(drawn.flatMap((r) => r.lane ?? []))) for (const right of [false, true]) {
    const leaves = drawn.filter((r) => r.lane === y && cardSeen(r.from) !== cardSeen(r.to) && [r.points[0]!, r.points.at(-1)!].some((q) => q[1] === y && q[0] === (right ? edgeR : edgeL)));
    if (!leaves.length) continue;
    const line = `lane ${y}`;
    // One lane comes from many steps, and goes to one step or stage.
    const incoming = leaves.filter((r) => !cardSeen(r.from));
    const list = incoming.length ? incoming : leaves;
    const nameOf = (r: Line) => {
      const f = l.frames.find((x) => x.members.includes(incoming.length ? r.from : r.to) || x.summary === (incoming.length ? r.from : r.to));
      return incoming.length ? (f?.summary === r.from ? stageName(f.members) : r.from) : f && r.whole ? stageName(f.members) : r.to;
    };
    const ids = [...new Set(list.map(nameOf))];
    const kind = ids.every((id) => flow.node.get(id)?.kind === 'gate') ? 'gate' : 'step';
    const texts = incoming.length ? [`from ${ids.join(' · ')}`, ...(ids.length > 1 ? [`from ${ids.length} ${kind}s`] : [])] : [`to ${ids[0]}`];
    const on = (t: string): Word[] => [right ? { x: edgeR - textWidth(t) - 1, y, text: `${t} ›` } : { x: edgeL, y, text: `‹ ${t}` }];
    const under = (t: string, dy: number): Word[] => [{ x: right ? edgeR : edgeL, y, text: right ? '›' : '‹' }, { x: right ? edgeR - textWidth(t) + 1 : edgeL, y: y + dy, text: t }];
    const at = settle([...texts.map(on), ...texts.map((t) => under(t, 1)), ...texts.map((t) => under(t, -1))], line);
    write(at, 'faint');
    // They stand on the lines themselves, which have a gap there.
    for (const r of leaves) placed.set(r, [...(placed.get(r) ?? []), ...at]);
  }
  return { drawn: drawn.map((line) => ({ line, words: placed.get(line) ?? [], ...inkOf(line) })), glyphs, words, failed: failedAt };
}
