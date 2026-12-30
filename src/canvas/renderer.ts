/**
 * Cells-tier flowchart renderer. A step is one quiet card: its glyph says what it is, and its second line how it
 * is doing. Colour is for states alone. A workflow whose plan the calm layout knows (flow.ts, calm.ts) shows whole
 * cards and the routes that matter now; any other is a scrollable scene of ranks, and a legacy file keeps its places.
 */
import { mainWay } from './autoLayout.ts';
import { type Screen, type Style, fit, textWidth } from './buffer.ts';
import { type AlertOf, type Drawn, type Frame, type Line, type Look, type Plan, type Tone, type Window, alertRank, isStep, offAt, pan, picture, planOf, stageTitle, unitOf, windows } from './calm.ts';
import { type Flow, flowOf, layoutInput } from './flow.ts';
import { type BadgeTone, type CardState, type GraphNode, type GraphViewModel, type RunState, runBadge } from './graphModel.ts';
import { type Box, type LEdge, LineGrid, type Placement, type Route, extent, placeNodes, routeEdges } from './layout.ts';
import { CARD_H, ICON, STOPPED, TITLE_ROW, faceOf, fillSpan, hits, outlineGlyphs, shapeOf, textSpots } from './shapes.ts';
import { type Rgb } from './term.ts';
import { type Colours, coloursFor, inksOnSelected } from './theme.ts';

export { ICON } from './shapes.ts';

/** SGR fragments of the tokens in theme.ts, by what they are for. */
export interface Palette {
  /** Names, values, keys. */
  fg: string;
  /** Labels and hints. */
  dim: string;
  /** Facts. */
  muted: string;
  hairline: string;
  rail: string;
  line: string;
  /** Text on a small plate, and the plate. */
  pillFg: string;
  pillBg: string;
  /** What the keyboard is on. No hue: those are for states. */
  accent: string;
  working: string;
  needs: string;
  quiet: string;
  gate: string;
  ok: string;
  error: string;
  queued: string;
  /** Text on a plate of one of the tones above. */
  onTone: string;
  barBg: string;
  /** The fill of the card in use, and of a field to write in. */
  raisedBg: string;
  /** The fill of the row in use. */
  selBg: string;
  /** What to draw with on `selBg`: the others may be too weak there. */
  sel: Palette;
}

const sgr = (c: Rgb, layer: 38 | 48 = 38) => `${layer};2;${c.r};${c.g};${c.b}`;

/** `term`: the terminal's own colours, when it told them. */
export function palette(dark: boolean, term?: { fg: Rgb | null; bg: Rgb | null }): Palette {
  const c = coloursFor(dark, term);
  const p = inksOf(c);
  p.sel = inksOf(inksOnSelected(c));
  // Of itself, but not to whoever walks through its colours.
  Object.defineProperty(p.sel, 'sel', { value: p.sel, enumerable: false });
  return p;
}

/** `ink`, one of the colours of `p`, as it is on the row in use. */
export function inkOnSelected(p: Palette, ink: string): string {
  const k = (['fg', 'dim', 'muted', 'working', 'needs', 'ok', 'error'] as const).find((x) => p[x] === ink);
  return k ? p.sel[k] : ink;
}

function inksOf(c: Colours): Palette {
  return {
    fg: sgr(c.text), dim: sgr(c.faint), muted: sgr(c.muted), hairline: sgr(c.hairline), rail: sgr(c.rail), line: sgr(c.line),
    pillFg: sgr(c.text), pillBg: sgr(c.card, 48), accent: sgr(c.text),
    working: sgr(c.working), needs: sgr(c.attention), quiet: sgr(c.attention), gate: sgr(c.attention), ok: sgr(c.ok), error: sgr(c.failed), queued: sgr(c.muted),
    onTone: sgr(c.canvas), barBg: sgr(c.card, 48), raisedBg: sgr(c.raised, 48), selBg: sgr(c.selected, 48),
  } as Palette;
}

/** A graph in the calm layout: its plan, and where the plan's row and column 0 are in the scene. */
export interface Calm {
  flow: Flow;
  plan: Plan;
  dx: number;
  dy: number;
}

export interface Scene {
  boxes: Map<string, Box>;
  routes: Route[];
  width: number;
  height: number;
  mode?: Placement['mode'] | 'calm';
  calm?: Calm;
  /** Structured layouts: each main-graph node's rank, and which nodes lie beside the expected way. */
  rank?: Map<string, number>;
  side?: ReadonlySet<string>;
  /** Ids of the edges of the expected way. */
  main?: ReadonlySet<string>;
  /** Its nodes, and for each card beside it the edge that leads there: a calm layout has them in its flow. */
  way?: ReadonlySet<string>;
  ties?: ReadonlySet<string>;
}

/** The graph's columns and rows on screen: a structured layout takes its density from them, a calm one the form of its stages. */
export interface SceneSize {
  cols?: number;
  rows?: number;
}

const alertsOf = (g: GraphViewModel): AlertOf => {
  const at = new Map(g.nodes.map((n) => [n.id, n.state?.alert ?? null]));
  return (id) => at.get(id) ?? null;
};

/** The members that a stage too tall for the pane shows, the first ones before the others. `here`: those it shows now, which stay among equals. */
function wantedOf(g: GraphViewModel, here: ReadonlySet<string> = new Set()): string[] {
  const rank = (n: GraphNode) => (n.id === g.selection ? 9 : n.id === g.follow ? 8 : alertRank(n.state?.alert ?? null));
  return g.nodes.filter(rank).sort((a, b) => rank(b) - rank(a) || Number(here.has(b.id)) - Number(here.has(a.id))).map((n) => n.id);
}

function calmScene(g: GraphViewModel, edges: LEdge[], rows: number, before: Scene | null): Scene | null {
  const flow = flowOf(g);
  const were = new Map((before?.calm?.plan.layout.frames ?? []).flatMap((f) => (f.slots ? [[f.unit, f.slots] as const] : [])));
  const plan = flow && planOf(flow, rows, !g.run, wantedOf(g, new Set([...were.values()].flat().filter((id) => id !== null))), were);
  if (!flow || !plan) return null;
  const { layout: l, lines, height } = plan;
  const calm = { flow, plan, dx: 1, dy: 1 - l.top };
  const kind = (id: string) => flow.node.get(id)!.kind;
  const boxes = new Map<string, Box>();
  for (const c of l.cards.values()) if (flow.node.has(c.id)) boxes.set(c.id, { id: c.id, x: c.x + calm.dx, y: c.y + calm.dy, w: c.w, h: CARD_H, type: kind(c.id), mid: TITLE_ROW });
  for (const [id, m] of l.markers) boxes.set(id, { id, x: m.x + calm.dx, y: m.y + calm.dy, w: 1, h: 1, type: kind(id), mid: 0 });
  const byId = new Map(edges.map((e) => [e.id, e]));
  const routes = lines.map((r) => routeOf(r, calm, byId, r.label ? [r.label] : []));
  return { boxes, routes, width: l.width + 2, height: height + 2, mode: 'calm', calm, main: new Set(lines.flatMap((r) => (r.spine === undefined ? [] : r.edges))) };
}

function routeOf(r: Line, { dx, dy }: Calm, byId: ReadonlyMap<string, LEdge>, words: { x: number; y: number; text: string }[], ink?: Drawn): Route {
  const [first, ...rest] = words.map((w) => ({ ...w, x: w.x + dx, y: w.y + dy }));
  const end = r.points.at(-1)!;
  return {
    edge: byId.get(r.edges[0]!)!,
    ...(r.edges.length > 1 ? { also: r.edges.slice(1) } : {}),
    style: ink?.dashed ? 'dashed' : 'solid',
    points: r.points.map(([x, y]) => [x + dx, y + dy]),
    head: { x: end[0] + dx, y: end[1] + dy, ch: r.head ?? '' },
    label: first ? { ...first, edges: r.edges, ...(rest.length ? { rest } : {}) } : null,
    ...(ink ? { look: { tone: ink.tone, label: ink.wordTone, strong: ink.strong } } : {}),
  };
}

/** `before`: what was on screen, so that a card which is still wanted stays where it is. */
export function buildScene(g: GraphViewModel, size: SceneSize = {}, before: Scene | null = null): Scene {
  const { nodes, edges } = layoutInput(g);
  const placed = placeNodes(nodes, edges, size.cols);
  if (placed.mode !== 'manual') {
    const calm = calmScene(g, edges, size.rows ?? Infinity, before);
    if (calm) return calm;
  }
  const { boxes, mode, rank, side } = placed;
  const routes = routeEdges(edges, boxes, placed.mode === 'manual' ? undefined : placed);
  const { w, h } = extent(boxes, routes);
  // What the way is does not depend on who placed the steps.
  const way = mainWay(nodes, edges);
  const ties = nodes.filter((n) => shapeOf(n.type) === 'card' && !way.nodes.has(n.id)).flatMap((n) => {
    const into = edges.filter((e) => e.to === n.id && !e.loop);
    return (into.find((e) => way.nodes.has(e.from)) ?? into[0])?.id ?? [];
  });
  return { boxes, routes, width: w, height: h, mode, rank, side, main: way.lines, way: way.nodes, ties: new Set(ties) };
}

/** Every id a route stands for. */
export const edgesOf = (r: Route): string[] => [r.edge.id, ...(r.also ?? [])];

/** Does `r` concern the step `id`? */
export const touches = (scene: Pick<Scene, 'calm'>, r: Route, id: string): boolean =>
  r.edge.from === id || r.edge.to === id || (!!r.also && !!scene.calm?.flow.edges.some((e) => r.also!.includes(e.id) && (e.from === id || e.to === id)));

/** The words on a route, piece by piece. */
export const labelParts = (r: Pick<Route, 'label'>): { x: number; y: number; text: string }[] => (r.label ? [r.label, ...(r.label.rest ?? [])] : []);

/**
 * How a route is drawn: as drawGraph chose, else as one of a scene at rest, all rails. The routes of the selected
 * node stand out over their whole way, shared stretches included. The heavier wins.
 */
export function routeTone(g: Pick<GraphViewModel, 'selection' | 'run'>, scene: Pick<Scene, 'main' | 'calm'>, r: Route): { tone: Tone; label: Tone; weight: number; selected: boolean } {
  if (r.look) return { tone: r.look.tone, label: r.look.label, weight: r.look.strong ? 3 : r.look.tone === 'line' ? 2 : r.look.tone === 'rail' ? 1 : 0, selected: r.look.strong };
  if (edgesOf(r).some((id) => g.run?.latest.has(id))) return { tone: 'muted', label: 'text', weight: 4, selected: true };
  if (g.selection !== null && touches(scene, r, g.selection)) return { tone: 'line', label: 'muted', weight: 3, selected: true };
  return { tone: 'rail', label: 'faint', weight: scene.main?.has(r.edge.id) ? 2 : r.style === 'solid' ? 1 : 0, selected: false };
}

/** The routes the label of `r` names, as the router grouped them. */
export function labelledRoutes(scene: Pick<Scene, 'routes'>, r: Route): Route[] {
  return scene.routes.filter((o) => edgesOf(o).some((id) => r.label?.edges.includes(id)));
}

/** The route whose label is on scene cell (x, y). */
export function labelAt(scene: Scene, x: number, y: number): Route | null {
  return scene.routes.find((r) => labelParts(r).some((l) => y === l.y && x >= l.x && x < l.x + textWidth(l.text))) ?? null;
}

/**
 * The scene of a graph that is drawn again and again. A status, a badge or a selection is not part of it, so all
 * of these keep it, the same object; only another graph, or a pane that calls for another density or for another
 * form of a tall stage, is laid out anew. In a layout by ranks a loop's count only changes the words of a label.
 */
export class SceneCache {
  private scene: Scene | null = null;
  private key = '';
  private cols = 0;

  /** What buildScene would give, the same object while nothing in it changed. */
  get(g: GraphViewModel, cols: number, rows = Infinity): Scene {
    const input = layoutInput(g);
    // Loops that say the same share a label, and a label needs its width: that is all the ranks read of a count.
    const shape = input.edges.map((e) => (e.loop && e.text ? { ...e, text: [textWidth(e.text), input.edges.findIndex((o) => o.text === e.text)] } : e));
    const keyOf = (s: Scene) => JSON.stringify(s.calm
      ? [input, g.edges.map((e) => e.counter?.count ?? 0), !g.run, rows, s.calm.plan.layout.frames.some((f) => f.summary) && wantedOf(g)]
      : [input.nodes, shape, !g.run]);
    const other = (s: Scene) => cols !== this.cols && !s.calm && s.mode !== 'manual' && placeNodes(input.nodes, input.edges, cols).mode !== s.mode;
    if (!this.scene || keyOf(this.scene) !== this.key || other(this.scene)) {
      this.scene = buildScene(g, { cols, rows }, this.scene);
      this.key = keyOf(this.scene);
    } else if (!this.scene.calm) this.scene = retext(this.scene, input.edges);
    this.cols = cols;
    return this.scene;
  }
}

/** The scene with the current words of its loops, as wide as the old ones. */
function retext(scene: Scene, edges: LEdge[]): Scene {
  const now = new Map(edges.map((e) => [e.id, e]));
  if (scene.routes.every((r) => r.edge.text === now.get(r.edge.id)!.text)) return scene;
  const routes = scene.routes.map((r) => {
    const edge = now.get(r.edge.id)!;
    return { ...r, edge, label: r.label && r.edge.loop ? { ...r.label, text: edge.text! } : r.label };
  });
  return { ...scene, routes };
}

export function toneColor(t: BadgeTone, p: Palette): string {
  return p[t];
}

/** How a state is written, bold when it calls for you. `soft`: the other half of its pulse. */
export function badgeStyle(b: { tone: BadgeTone; calls?: boolean }, p: Palette, bg: string | null, soft = false): Style {
  return { fg: soft ? p.muted : toneColor(b.tone, p), bg, ...(b.calls ? { bold: true } : {}) };
}

/** A run node's badge as one string, for the views that list nodes. */
export function statusStyle(n: RunState, p: Palette): { color: string; badge: string } {
  const b = runBadge(n);
  return { color: toneColor(b.tone, p), badge: `${b.icon} ${b.text}` };
}

export const inkOf = (t: Tone, p: Palette): string => (t === 'text' ? p.fg : t === 'faint' ? p.dim : p[t]);

/** What a card says of its step: in a run its state; in the editor, what is wrong with it. */
function stateOf(n: GraphNode): CardState | null {
  if (n.state !== undefined) return n.state;
  if (!n.badge) return null;
  const tone = n.badge.tone === 'error' ? 'error' : n.badge.tone === 'needs' || n.badge.tone === 'quiet' || n.badge.tone === 'gate' ? 'needs' : 'muted';
  return { text: `${n.badge.icon} ${n.badge.text}`, tone, alert: tone === 'muted' ? null : tone, phase: 'active' };
}

const stateInk = (s: CardState, p: Palette): string => (s.alert ? p[s.alert] : p.muted);

/** The colour of a card's border: its state's, when that is a strong one. */
export function strokeOf(g: Pick<GraphViewModel, 'selection'>, n: GraphNode, p: Palette): string {
  const alert = stateOf(n)?.alert;
  return alert ? p[alert] : g.selection === n.id ? p.muted : p.hairline;
}

/** The words that fit: ` · try 2` goes first, then the seconds; and a state has a short word for the smallest card. */
function stateText(s: CardState, w: number): string {
  const first = s.text.split(' · ')[0]!;
  return [s.text, first, first.replace(/(\d+m)\d+s$/, '$1'), SHORT[first] ?? first].find((t) => textWidth(t) <= w) ?? fit(first, w);
}
const SHORT: Record<string, string> = { 'needs you': '⚠ you', 'gone quiet': 'quiet', escalated: 'raised', 'sent back': 'back', cancelled: 'stopped', 'timed out': 'timeout' };

/** Is `id` where the keyboard is? */
export const isRaised = (g: Pick<GraphViewModel, 'selection' | 'aside'>, id: string): boolean => g.selection === id && !g.aside;

/** The cells that say how a node is doing; null when nothing does. */
export function stateBadge(g: Pick<GraphViewModel, 'selection' | 'aside'>, n: GraphNode, b: Box, p: Palette, pixels: boolean, soft = false): { x: number; y: number; text: string; style: Style } | null {
  const state = stateOf(n);
  const { state: at } = textSpots(b);
  if (!state || !at) return null;
  return { x: b.x + at.x, y: b.y + at.y, text: stateText(state, at.w), style: { fg: soft ? p.muted : stateInk(state, p), bg: isRaised(g, n.id) && !pixels ? p.raisedBg : null, bold: state.alert === 'needs' || state.alert === 'error' } };
}

/**
 * What the cards of steps that are not reached say, the longest wording first: which one is next, and what has to
 * happen for the run to come to one beside the way. A condition is never cut: it goes, or a shorter one stands.
 */
export function cuesOf(g: GraphViewModel, scene: Pick<Scene, 'calm'>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!g.run || g.run.ended) return out;
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const waits = (id: string) => nodes.has(id) && !nodes.get(id)!.state && shapeOf(nodes.get(id)!.kind) === 'card';
  for (const n of g.nodes) {
    if (!waits(n.id)) continue;
    const used = g.edges.filter((e) => e.from === n.id && e.counter?.count).map((e) => e.counter!).sort((a, b) => b.count - a.count)[0];
    if (used) out.set(n.id, [`↺ ${used.count}/${used.max ?? '∞'}`]);
    else if (n.kind === 'gate') out.set(n.id, ['you decide']);
  }
  const flow = scene.calm?.flow;
  if (!flow) return out;
  for (const [id, b] of flow.beside) {
    if (!waits(id)) continue;
    const e = flow.edges.find((x) => x.to === id && x.from === b.host && x.kind !== 'loop');
    if (e) out.set(id, e.kind === 'exhausted' ? ['if unresolved'] : e.kind === 'failure' ? [`if ${nodes.get(b.host)!.title} fails`, 'if it fails'] : [`if ${e.name}`]);
  }
  flow.spine.forEach((step, i) => {
    if (![step].flat().some((id) => nodes.get(id)?.state?.phase === 'active')) return;
    for (const id of [flow.spine[i + 1] ?? []].flat()) if (waits(id)) out.set(id, ['next']);
  });
  return out;
}

/** Steps of the way that the run has done, and all of them. One that sent the run another way is not done. */
export function progressOf(g: GraphViewModel, scene: Scene): [done: number, all: number] {
  const on = scene.calm ? new Set(scene.calm.flow.spine.flat()) : (scene.way ?? new Set());
  const steps = g.nodes.filter((n) => shapeOf(n.kind) === 'card' && (on.has(n.id) || !on.size));
  return [steps.filter((n) => n.state?.phase === 'done').length, steps.length];
}

/** The scene cell at the top left of the screen. `window`: the whole units of a calm graph that are on it. */
export interface Pan {
  ox: number;
  oy: number;
  window?: Window;
}

export interface ViewState extends Pan {
  selected: string | null;
  /** The first unit on screen, for each width: hiding a panel and showing it again moves nothing. */
  homes?: Map<number, number>;
  /** The user moved the graph themselves: it stays there until they pick a step. */
  free?: boolean;
}

export interface DrawOptions {
  pixels?: boolean;
  /** Edges the sprites cannot draw (too large), kept as cell glyphs. */
  glyphEdges?: ReadonlySet<string>;
  /** Every route, also those that do not matter now (`a`). */
  allRoutes?: boolean;
  /** The graph's part of the screen; without one, all of it down to `maxRow`. */
  area?: Area;
}

export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Draw the graph into rows [0, maxRow) of the screen, or into `area`. `pixels`: sprites draw borders, edge lines
 * and arrow heads. Returns what is on screen of the scene: the cards, and the routes with their words where they are.
 */
export function drawGraph(scr: Screen, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, maxRow: number, opts: DrawOptions = {}): Scene {
  const area = opts.area ?? { x: 0, y: 0, w: scr.cols, h: maxRow };
  const pen = new Pen(scr, view, area);
  return scene.calm ? drawCalm(pen, g, scene, scene.calm, view, p, area, opts) : drawRanks(pen, g, scene, p, opts);
}

/** Writes scene cells to the screen, never outside the area. */
class Pen {
  private readonly scr: Screen;
  private readonly view: Pan;
  private readonly area: Area;

  constructor(scr: Screen, view: Pan, area: Area) {
    this.scr = scr;
    this.view = view;
    this.area = area;
  }

  put(x: number, y: number, ch: string, st: Style): void {
    const [sx, sy, a] = [x - this.view.ox, y - this.view.oy, this.area];
    if (sx >= a.x && sx < a.x + a.w && sy >= a.y && sy < a.y + a.h) this.scr.put(sx, sy, ch, st);
  }

  /** Clipped on the right, and on the left as the screen clips: a cell at a time. */
  text(x: number, y: number, s: string, st: Style): void {
    const [sx, sy, a] = [x - this.view.ox, y - this.view.oy, this.area];
    if (sy < a.y || sy >= a.y + a.h || sx >= a.x + a.w) return;
    if (sx >= a.x) return void this.scr.text(sx, sy, s, st, a.x + a.w - sx);
    let at = sx;
    for (const ch of s) {
      const w = textWidth(ch);
      if (at >= a.x && at + w <= a.x + a.w) this.scr.put(at, sy, ch, st);
      at += w;
    }
  }
}

/** One card, or marker: everything but the lines of a scene. */
function drawNode(pen: Pen, g: GraphViewModel, n: GraphNode, b: Box, p: Palette, px: boolean, cues: string[]): void {
  const state = stateOf(n);
  const sel = g.selection === n.id;
  const ink = state?.alert ? p[state.alert] : null;
  const reached = !g.run || !!state;
  const spots = textSpots(b);
  if (!spots.state) {
    const failed = !!g.run && state?.alert === 'error';
    pen.put(b.x, b.y, failed && n.kind === 'end' ? '✗' : n.outcome && n.outcome !== 'completed' ? STOPPED : (ICON[n.kind] ?? '·'), { fg: failed ? p.error : sel ? p.fg : reached || n.kind === 'start' ? p.muted : p.dim, bold: failed || sel, bg: isRaised(g, n.id) && !px ? p.raisedBg : null });
    return;
  }
  const bg = isRaised(g, n.id) && !px ? p.raisedBg : null;
  if (!px) {
    // The fill stays inside the border.
    for (let y = 0; y < b.h; y++) {
      const fill = fillSpan(b, y);
      if (fill) for (let x = fill[0]; x <= fill[1]; x++) pen.put(b.x + x, b.y + y, ' ', { bg });
    }
    const border: Style = { fg: strokeOf(g, n, p) };
    for (const o of outlineGlyphs(b)) pen.put(b.x + o.x, b.y + o.y, o.ch, border);
  }
  pen.text(b.x + spots.title.x, b.y + spots.title.y, faceOf(n.kind, n.title, spots.title.w), { bg, bold: sel || !!ink || (g.selection === null && g.follow === n.id), fg: reached ? p.fg : p.muted });
  pen.text(b.x + spots.title.x, b.y + spots.title.y, ICON[n.kind] ?? '·', { bg, fg: ink ?? (reached ? p.muted : p.dim) });
  const line = stateBadge(g, n, b, p, px);
  if (line) {
    pen.text(line.x, line.y, line.text, line.style);
    if (state!.tone === 'ok') pen.put(line.x, line.y, '✓', { bg, fg: p.ok });
    return;
  }
  const quiet = g.run ? cues.find((c) => textWidth(c) <= spots.state!.w) : n.subtitle && fit(n.subtitle, spots.state.w);
  if (quiet) pen.text(b.x + spots.state.x, b.y + spots.state.y, quiet, { bg, fg: sel ? p.muted : p.dim });
}

/**
 * What a scene of ranks, or of a file's own coordinates, shows of its routes, and how: as a calm one does (`chosen`
 * and `inkOf` there), except that the way itself stands out with the step that is selected.
 */
function rankRoutes(g: GraphViewModel, scene: Scene, all: boolean): Route[] {
  const { run } = g;
  return scene.routes.flatMap((r) => {
    const any = (set: ReadonlySet<string> | undefined) => !!set && edgesOf(r).some((id) => set.has(id));
    const mine = g.selection !== null && touches(scene, r, g.selection);
    const [latest, history, way] = [any(run?.latest), any(run?.history), any(scene.main)];
    if (!all && !mine && !latest && !history && !way && !any(scene.ties)) return [];
    const gone = any(run?.travelled) || latest || history;
    const look = latest
      ? { tone: 'muted', label: 'text', strong: true } as const
      : mine ? { tone: 'line', label: 'muted', strong: true } as const : { tone: way && gone ? 'line' : 'rail', label: 'faint', strong: false } as const;
    return [{ ...r, style: !run ? r.style : gone || way ? 'solid' : 'dashed', look }];
  });
}

/** A scene of ranks, or of a file's own coordinates. */
function drawRanks(pen: Pen, g: GraphViewModel, scene: Scene, p: Palette, opts: DrawOptions): Scene {
  const px = !!opts.pixels;
  const glyph = (id: string) => !px || !!opts.glyphEdges?.has(id);
  const routes = rankRoutes(g, scene, !!opts.allRoutes);
  const tones = new Map(routes.map((r) => [r, routeTone(g, scene, r)]));
  const grid = new LineGrid();
  for (const [r, t] of tones) if (glyph(r.edge.id)) grid.add(r, inkOf(t.tone, p), t.weight);
  for (const c of grid.cells()) pen.put(c.x, c.y, c.ch, { fg: c.key });
  for (const [r, t] of [...tones].sort((a, b) => a[1].weight - b[1].weight)) if (glyph(r.edge.id)) pen.put(r.head.x, r.head.y, r.head.ch, { fg: inkOf(t.tone, p) });
  const cues = cuesOf(g, scene);
  for (const n of g.nodes) {
    const b = scene.boxes.get(n.id);
    if (b) drawNode(pen, g, n, b, p, px, cues.get(n.id) ?? []);
  }
  for (const r of scene.routes) {
    // The label of lines that say the same is on one of them: it shows with any.
    const top = r.label && labelledRoutes({ routes }, r).map((o) => tones.get(o)!).sort((a, b) => b.weight - a.weight)[0];
    if (!r.label || !top) continue;
    pen.text(r.label.x, r.label.y, r.label.text, { fg: inkOf(top.label, p), bold: top.selected });
  }
  return { ...scene, routes };
}

/** Did the run go on from this unit of the way to the next? */
function takenOf(g: GraphViewModel, { flow, plan }: Calm): (unit: number) => boolean {
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const { layout: l } = plan;
  return (i) => {
    const [a, b] = [l.units[i]!, l.units[i + 1]!];
    const through = a.ids.every((id) => !isStep(l, id) || nodes.get(id)?.state?.phase === 'done');
    return through && b.ids.some((id) => !!nodes.get(id)?.state || (flow.node.get(id)!.kind === 'end' && !!g.run?.ended));
  };
}

function lookOf(g: GraphViewModel, calm: Calm, all: boolean): Look {
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const travelled = new Set([...(g.run?.travelled ?? []), ...(g.run?.latest ?? []), ...(g.run?.history ?? []), ...g.edges.filter((e) => e.counter?.count).map((e) => e.id)]);
  return {
    selected: g.selection, stage: calm.plan.layout.frames.find((f) => f.summary !== undefined && f.summary === g.selection)?.members, latest: g.run?.latest ?? new Set(), history: g.run?.history ?? new Set(), all, plan: !g.run,
    taken: takenOf(g, calm), travelled: (id) => travelled.has(id),
    failed: g.run ? (g.nodes.find((n) => shapeOf(n.kind) === 'marker' && n.kind !== 'end' && n.state?.alert === 'error')?.id ?? null) : null,
    broke: (id) => nodes.get(id)?.kind === 'end' && nodes.get(id)?.state?.alert === 'error',
    titleOf: (id) => nodes.get(id)?.title || id,
  };
}

const FRAME_CORNERS = ['╭', '╮', '╰', '╯'] as const;

function drawCalm(pen: Pen, g: GraphViewModel, scene: Scene, calm: Calm, view: Pan, p: Palette, area: Area, opts: DrawOptions): Scene {
  const { plan, flow, dx, dy } = calm;
  const l = plan.layout;
  const px = !!opts.pixels;
  const win = view.window ?? { from: 0, to: l.units.length - 1, ox: view.ox + area.x - dx, left: null, right: null };
  const row0 = view.oy + area.y - dy;
  const look = lookOf(g, calm, !!opts.allRoutes);
  const pic = picture(flow, plan, win, area.w, [row0, row0 + area.h - 1], look, (r) => !px || !!opts.glyphEdges?.has(r.edges[0]!));
  const onScreen = (unit: number) => unit >= win.from && unit <= win.to;
  const put = (x: number, y: number, ch: string, st: Style) => pen.put(x + dx, y + dy, ch, st);
  const text = (x: number, y: number, s: string, st: Style) => pen.text(x + dx, y + dy, s, st);

  for (const f of l.frames) {
    if (!onScreen(f.unit)) continue;
    const ink: Style = { fg: p.rail };
    const [r, b] = [f.x + f.w - 1, f.y + f.h - 1];
    for (let x = f.x + 1; x < r; x++) for (const y of [f.y, b]) put(x, y, '┄', ink);
    for (let y = f.y + 1; y < b; y++) for (const x of [f.x, r]) put(x, y, '┆', ink);
    ([[f.x, f.y], [r, f.y], [f.x, b], [r, b]] as const).forEach(([x, y], i) => put(x, y, FRAME_CORNERS[i]!, ink));
    text(f.x + 2, f.y, ` ${f.label} `, { fg: p.dim });
  }
  for (const c of pic.glyphs) put(c.x, c.y, c.ch, { fg: inkOf(c.tone, p) });
  for (const w of pic.words) text(w.x, w.y, w.text, { fg: w.failed ? p.error : inkOf(w.tone, p) });

  const cues = cuesOf(g, scene);
  const boxes = new Map([...scene.boxes].filter(([id]) => onScreen(unitOf(l, id))));
  for (const n of g.nodes) {
    const b = boxes.get(n.id);
    if (b) drawNode(pen, g, n, b, p, px, cues.get(n.id) ?? []);
  }
  for (const f of l.frames) if (f.summary && onScreen(f.unit)) drawSummary(pen, g, calm, f, l.cards.get(f.summary)!, p);
  if (pic.failed) text(pic.failed.x, pic.failed.y, pic.failed.text, { fg: p.error, bold: true });

  // What is off screen, on the row that is read along. What wants something there keeps its colour.
  const cue = (o: NonNullable<Window['left']>): Style => ({ fg: o.alert ? p[o.alert] : p.dim });
  for (const side of ['left', 'right'] as const) {
    const at = offAt(l, win, side);
    if (at) text(at.x, at.y, at.text, cue(win[side]!));
  }
  const byId = new Map(layoutInput(g).edges.map((e) => [e.id, e]));
  return { ...scene, boxes, routes: pic.drawn.map((d) => routeOf(d.line, calm, byId, d.words, d)) };
}

/** What the counts of a stage tell apart, what wants something first. */
const COUNTED = [
  { key: 'error', word: 'on hold', glyph: '✗' }, { key: 'needs', word: 'waiting', glyph: '◇' }, { key: 'working', word: 'working', glyph: '●' },
  { key: 'signal', word: 'for a signal', glyph: '◷' }, { key: 'queued', word: 'queued', glyph: '…' }, { key: 'done', word: 'done', glyph: '✓' },
  { key: 'turned', word: 'went back', glyph: '↺' }, { key: 'skipped', word: 'skipped', glyph: '↷' }, { key: 'cancelled', word: 'cancelled', glyph: '⊘' },
] as const;
function countedAs(s: CardState | null | undefined): (typeof COUNTED)[number]['key'] | null {
  if (!s) return null;
  if (s.alert) return s.alert;
  if (s.text === 'queued' || s.text === 'skipped' || s.text === 'cancelled') return s.text;
  return s.phase === 'active' ? 'signal' : s.phase;
}

/** The card that stands for a stage: how many of its members are in each state. */
function drawSummary(pen: Pen, g: GraphViewModel, { dx, dy }: Calm, f: Frame, c: { x: number; y: number; w: number }, p: Palette): void {
  const { members } = f;
  const nodes = members.map((id) => g.nodes.find((n) => n.id === id)!);
  const by = COUNTED.flatMap((k) => {
    const n = nodes.filter((x) => countedAs(x.state) === k.key).length;
    return n ? [{ ...k, n, fg: k.key === 'error' || k.key === 'needs' || k.key === 'working' ? p[k.key] : p.muted }] : [];
  });
  const forms = [
    ...(by.length === 1 ? [[{ text: `${by[0]!.n} ${by[0]!.word}`, fg: by[0]!.fg }]] : []),
    by.map((b) => ({ text: `${b.glyph} ${b.n}`, fg: b.fg })), by.map((b) => ({ text: `${b.glyph}${b.n}`, fg: b.fg })), ...[3, 2].map((n) => [...by.slice(0, n).map((b) => ({ text: `${b.glyph}${b.n}`, fg: b.fg })), { text: '+', fg: p.muted }]),
  ];
  const [x, y, room] = [c.x + dx, c.y + dy, c.w - 4];
  const accent = by[0] && by[0].fg !== p.muted ? by[0].fg : null;
  const sel = g.selection === f.summary;
  const bg = sel && !g.aside ? p.raisedBg : null;
  // Its lines are always glyphs, so its fill is too.
  if (sel) for (let row = 1; row < CARD_H - 1; row++) for (let i = 1; i < c.w - 1; i++) pen.put(x + i, y + row, ' ', { bg });
  for (const o of outlineGlyphs({ w: c.w, h: CARD_H })) pen.put(x + o.x, y + o.y, o.ch, { fg: accent ?? (sel ? p.muted : p.hairline) });
  pen.text(x + 2, y + 1, stageTitle(members), { bg, fg: by.length || !g.run ? p.fg : p.muted, bold: sel || !!accent });
  let at = x + 2;
  for (const seg of forms.find((f) => f.reduce((n, s) => n + textWidth(s.text) + 1, -1) <= room) ?? []) {
    pen.text(at, y + 2, seg.text, { bg, fg: seg.fg });
    at += textWidth(seg.text) + 1;
  }
}

const WHEEL_ROWS = 2;
const WHEEL_COLS = 4;
/** Rows over the graph, when it leaves some. */
const TOP_ROWS = 5;
/** Columns before a graph that is on screen as a whole. */
const INDENT = 2;

/** Bring the view to where it shows the selected step, or the one the run is at, and moves as little as it can. */
export function clampView(view: ViewState, scene: Scene, cols: number, rows: number, g?: GraphViewModel): void {
  if (scene.calm) return clampCalm(view, scene, scene.calm, cols, rows, g);
  delete view.window;
  const b = scene.boxes.get(view.selected ?? g?.follow ?? '');
  if (b && !view.free) {
    if (b.x - view.ox < 1) view.ox = Math.max(0, b.x - 2);
    if (b.x + b.w - view.ox > cols - 1) view.ox = b.x + b.w - cols + 2;
    if (b.y - view.oy < 0) view.oy = Math.max(0, b.y - 1);
    if (b.y + b.h - view.oy > rows) view.oy = b.y + b.h - rows + 1;
  }
  view.ox = Math.max(0, Math.min(view.ox, Math.max(0, scene.width - cols)));
  view.oy = Math.max(0, Math.min(view.oy, Math.max(0, scene.height - rows)));
}

function clampCalm(view: ViewState, scene: Scene, { plan, dx, dy }: Calm, cols: number, rows: number, g?: GraphViewModel): void {
  const l = plan.layout;
  view.homes ??= new Map();
  const host = g?.follow ?? null;
  const was = view.homes.get(cols);
  const win = pan(l, g ? alertsOf(g) : () => null, cols, { focus: view.selected ?? host, host, ...(was === undefined ? {} : { was }), free: !!view.free });
  view.homes.set(cols, win.from);
  // Whole: a little in from the edge. Its room there is the graph's too.
  const indent = win.left || win.right ? 0 : Math.max(0, Math.min(INDENT, cols - l.width));
  view.window = { ...win, ox: win.ox - indent };
  view.ox = dx + view.window.ox;
  const top = l.top + dy;
  const spare = rows - plan.height;
  if (spare >= 0) {
    view.oy = top - Math.min(TOP_ROWS, Math.floor(spare / 3));
    return;
  }
  const b = scene.boxes.get(view.selected ?? host ?? '');
  if (b && !view.free) view.oy = Math.max(Math.min(view.oy, b.y), b.y + b.h - rows);
  view.oy = Math.max(top, Math.min(view.oy, top + plan.height - rows));
}

/** The wheel: by rows where the graph has more of them than the pane, else along the way, a whole step at a time. */
export function wheelView(view: ViewState, scene: Scene, cols: number, rows: number, d: number, g?: GraphViewModel): void {
  view.free = true;
  if (!scene.calm) {
    if (scene.height > rows) view.oy += d * WHEEL_ROWS;
    else view.ox += d * WHEEL_COLS;
    return;
  }
  const oy = view.oy;
  if (scene.calm.plan.height > rows) view.oy += d * WHEEL_ROWS;
  clampView(view, scene, cols, rows, g);
  if (view.oy !== oy || !view.window) return;
  // Not every unit can stand at the left edge: on to the next one that can.
  const { from } = view.window;
  const ways = windows(scene.calm.plan.layout, g ? alertsOf(g) : () => null, cols).map((w) => w.from).filter((i) => (d > 0 ? i > from : i < from));
  if (!ways.length) return;
  startAt(view, scene.calm, cols, d > 0 ? Math.min(...ways) : Math.max(...ways));
  clampView(view, scene, cols, rows, g);
}

const startAt = (view: ViewState, { plan }: Calm, cols: number, unit: number) => {
  view.homes = new Map(view.homes).set(cols, Math.max(0, Math.min(plan.layout.units.length - 1, unit)));
};

/** Drag a calm view to scene cell (ox, oy): it takes the nearest whole step. */
export function dragView(view: ViewState, calm: Calm, cols: number, ox: number, oy: number): void {
  const { units } = calm.plan.layout;
  const far = (i: number) => Math.abs(units[i]!.x + calm.dx - ox);
  view.free = true;
  view.oy = oy;
  startAt(view, calm, cols, units.reduce((a, _, i) => (far(i) < far(a) ? i : a), 0));
}

/** The step that a click on `‹ 1 ─` or `─ 2 ›` goes to; null anywhere else. */
export function offscreenAt(scene: Scene, view: Pan, x: number, y: number): string | null {
  const [c, w] = [scene.calm, view.window];
  if (!c || !w) return null;
  const l = c.plan.layout;
  const at = { x: x + view.ox - c.dx, y: y + view.oy - c.dy };
  const over = (o: { x: number; y: number; text: string } | null) => !!o && at.y === o.y && at.x >= o.x && at.x < o.x + textWidth(o.text);
  const first = (units: number[]) => units.map((i) => l.units[i]?.ids.find((id) => isStep(l, id)) ?? l.units[i]?.ids[0]).find((id) => id !== undefined && c.flow.node.has(id)) ?? null;
  const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
  if (over(offAt(l, w, 'left'))) return first(range(0, w.from - 1).reverse());
  if (over(offAt(l, w, 'right'))) return first(range(w.to + 1, l.units.length - 1));
  return null;
}

/** A stage that is one card with counts, by the id of that card. */
export const stageOf = (scene: Scene | null, id: string | null): Frame | null => scene?.calm?.plan.layout.frames.find((f) => f.summary !== undefined && f.summary === id) ?? null;

/** The stage whose counts are on a screen cell. */
export function stageAt(scene: Scene, view: Pan, x: number, y: number): Frame | null {
  const [c, w] = [scene.calm, view.window];
  if (!c || !w) return null;
  return c.plan.layout.frames.find((f) => {
    const s = f.summary && f.unit >= w.from && f.unit <= w.to ? c.plan.layout.cards.get(f.summary) : null;
    return !!s && hits({ w: s.w, h: CARD_H }, x + view.ox - c.dx - s.x, y + view.oy - c.dy - s.y);
  }) ?? null;
}

/** The step where the graph shows `id`: itself, or, for an end that a run draws nowhere, the one that leads there (did, in a run). */
export function placeOf(g: GraphViewModel | null, scene: Scene | null, id: string): string {
  const calm = scene?.calm;
  if (!calm || !calm.flow.node.has(id) || unitOf(calm.plan.layout, id) >= 0) return id;
  const into = calm.flow.edges.filter((e) => e.to === id);
  return (into.find((e) => g?.run?.latest.has(e.id)) ?? into.find((e) => g?.run?.travelled?.has(e.id)) ?? into[0])?.from ?? calm.flow.spine.flat()[0]!;
}

/** On a calm graph: along the way to the next unit, and up and down in one, from what stands above it to what stands below. */
function calmNeighbour({ plan, flow }: Calm, from: string | null, dir: 'up' | 'down' | 'left' | 'right', stages: boolean): string | null {
  const l = plan.layout;
  const counts = (i: number) => (stages ? l.frames.find((f) => f.unit === i)?.summary : undefined);
  const loose = new Set(flow.loose);
  const row = (id: string) => l.cards.get(id)?.y ?? (l.markers.has(id) ? l.markers.get(id)!.y - TITLE_ROW : -TITLE_ROW);
  /** Everything at a unit, top to bottom. A stage's join comes after its members, and those without a card in their order. */
  const column = (i: number): string[] => {
    const ids = [...l.units[i]!.ids, ...[...flow.beside].filter(([id]) => l.cards.get(id)?.unit === i).map(([id]) => id), ...[...l.markers].filter(([id, m]) => m.unit === i && !l.units[i]!.ids.includes(id) && !loose.has(id)).map(([id]) => id)];
    const frame = l.frames.find((f) => f.unit === i);
    if (!frame) return ids.sort((a, b) => row(a) - row(b));
    return [counts(i) ?? [], ids].flat();
  };
  if (from === null || unitOf(l, from) < 0) return column(0)[0] ?? null;
  if (loose.has(from)) {
    const i = flow.loose.indexOf(from);
    if (dir === 'left' || dir === 'right') return flow.loose[i + (dir === 'left' ? -1 : 1)] ?? null;
    return dir === 'up' ? l.units[Math.max(0, unitOf(l, from))]!.ids[0]! : null;
  }
  const unit = unitOf(l, from);
  if (dir === 'up' || dir === 'down') {
    const col = column(unit);
    return col[col.indexOf(from) + (dir === 'up' ? -1 : 1)] ?? (dir === 'down' ? (flow.loose[0] ?? null) : null);
  }
  const to = l.units[unit + (dir === 'left' ? -1 : 1)];
  if (!to) return null;
  const stage = counts(l.units.indexOf(to));
  if (stage) return stage;
  // Onto the way, or onto the member nearest to the row it left.
  const near = to.ids.filter((id) => !l.frames.some((f) => f.join === id));
  return near.reduce((a, b) => (Math.abs(row(b) - row(from)) < Math.abs(row(a) - row(from)) ? b : a));
}

/** Spatial navigation: nearest box in a direction from the selected one. `stages`: the counts of a stage are a stop too. */
export function neighbour(scene: Scene, from: string | null, dir: 'up' | 'down' | 'left' | 'right', stages = false): string | null {
  if (scene.calm) return calmNeighbour(scene.calm, from === null ? null : placeOf(null, scene, from), dir, stages);
  const boxes = [...scene.boxes.values()];
  if (!boxes.length) return null;
  const cur = from ? scene.boxes.get(from) : null;
  if (!cur) return boxes.sort((a, b) => a.x - b.x || a.y - b.y)[0]!.id;
  const cx = cur.x + cur.w / 2;
  const cy = cur.y + cur.h / 2;
  let best: { id: string; d: number } | null = null;
  for (const b of boxes) {
    if (b.id === cur.id) continue;
    const bx = b.x + b.w / 2;
    const by = b.y + b.h / 2;
    const dx = bx - cx;
    const dy = (by - cy) * 2; // rows are taller than columns
    const ok = dir === 'left' ? dx < -1 : dir === 'right' ? dx > 1 : dir === 'up' ? dy < -1 : dy > 1;
    if (!ok) continue;
    const along = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy);
    const across = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
    const d = along + across * 2;
    if (!best || d < best.d) best = { id: b.id, d };
  }
  return best?.id ?? null;
}

export function hitTest(scene: Scene, view: Pan, x: number, y: number): string | null {
  const { calm } = scene;
  for (const b of scene.boxes.values()) {
    const unit = calm && view.window ? unitOf(calm.plan.layout, b.id) : -1;
    if (unit >= 0 && (unit < view.window!.from || unit > view.window!.to)) continue;
    if (hits(b, x + view.ox - b.x, y + view.oy - b.y)) return b.id;
  }
  return null;
}
