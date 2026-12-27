/**
 * Cells-tier flowchart renderer. A node's outline and icon say what it is (its shape, and the colour of
 * its type or provider); its badge says how it is doing (an icon and words, then colour).
 * Solid / dashed (loop) / dotted (on_exhausted) edges, scrollable viewport.
 */
import { type Screen, type Style, fit, textWidth } from './buffer.ts';
import { type BadgeTone, type GraphNode, type GraphViewModel, type RunState, badgeText, edgeText, runBadge } from './graphModel.ts';
import { type Box, type LEdge, type LNode, LineGrid, type Placement, type Route, exitRun, extent, placeNodes, routeEdges } from './layout.ts';
import { figureSpan, fillSpan, hits, outlineGlyphs, textSpots } from './shapes.ts';

export interface Palette {
  fg: string | null;
  dim: string;
  /** Lines of the expected way, and of loops and exhausted loops; the others are `dim`. */
  wire: string;
  softWire: string;
  /** An edge's label. */
  pillFg: string;
  pillBg: string;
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
  selBg: string;
  /** Identity colours, by node type and by agent provider. */
  type: Record<string, string>;
  provider: Record<string, string>;
}

const rgb = (hex: string) => `38;2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(';')}`;
const PROVIDER = { claude: rgb('#D97757'), codex: rgb('#568BD8'), agy: rgb('#9873D8') };

export function palette(dark: boolean): Palette {
  return dark
    ? {
        fg: null,
        dim: '38;5;244',
        wire: '38;5;251',
        softWire: '38;5;240',
        pillFg: '38;5;252',
        pillBg: '48;5;237',
        accent: '38;5;75',
        working: '38;5;81',
        needs: '38;5;203',
        quiet: '38;5;221',
        gate: '38;5;213',
        ok: '38;5;114',
        error: '38;5;203',
        queued: '38;5;246',
        onTone: '38;5;16',
        barBg: '48;5;236',
        selBg: '48;5;238',
        type: { start: rgb('#6FCF9F'), end: rgb('#94A3B8'), agent: rgb('#A3ACBA'), shell: rgb('#7F9DBC'), gate: rgb('#E0A83A'), join: rgb('#A98BE8'), report: rgb('#4FB8AC'), wait: rgb('#4CC3F0') },
        provider: PROVIDER,
      }
    : {
        fg: null,
        dim: '38;5;245',
        wire: '38;5;238',
        softWire: '38;5;250',
        pillFg: '38;5;237',
        pillBg: '48;5;254',
        accent: '38;5;25',
        working: '38;5;31',
        needs: '38;5;160',
        quiet: '38;5;136',
        gate: '38;5;127',
        ok: '38;5;28',
        error: '38;5;160',
        queued: '38;5;243',
        onTone: '38;5;231',
        barBg: '48;5;254',
        selBg: '48;5;252',
        type: { start: rgb('#2C9468'), end: rgb('#64748B'), agent: rgb('#6B7685'), shell: rgb('#55718F'), gate: rgb('#A9720C'), join: rgb('#7A5AC8'), report: rgb('#1B857A'), wait: rgb('#0B7FAE') },
        provider: PROVIDER,
      };
}

export interface Scene {
  boxes: Map<string, Box>;
  routes: Route[];
  width: number;
  height: number;
  mode?: Placement['mode'];
  /** Structured layouts: each main-graph node's rank, and which nodes lie beside the expected way. */
  rank?: Map<string, number>;
  side?: ReadonlySet<string>;
  /** Ids of the edges of the expected way. */
  main?: ReadonlySet<string>;
}

/** What the layout needs of a graph: nothing that changes while a run goes on, except the digits of a count. */
export function layoutInput(g: GraphViewModel): { nodes: LNode[]; edges: LEdge[] } {
  return {
    nodes: g.nodes.map((n) => ({ id: n.id, type: n.kind, label: n.title, ui: n.ui, outcome: n.outcome })),
    edges: g.edges.map((e) => ({ id: e.id, from: e.from, port: e.port, to: e.to, kind: e.kind, priority: e.priority, loop: e.kind === 'loop', text: edgeText(e), textOptional: e.labelOptional })),
  };
}

/** `cols`: the graph's columns on screen, for the density of a structured layout. */
export function buildScene(g: GraphViewModel, opts: { cols?: number } = {}): Scene {
  const { nodes, edges } = layoutInput(g);
  const placed = placeNodes(nodes, edges, opts.cols);
  const { boxes, mode, rank, side, main } = placed;
  const routes = routeEdges(edges, boxes, placed.mode === 'manual' ? undefined : placed);
  const { w, h } = extent(boxes, routes);
  return { boxes, routes, width: w, height: h, mode, rank, side, main };
}

/**
 * How each route is drawn. The routes of the selected node stand out over their whole way, shared stretches
 * included; else the expected way is the clearest and loops the softest. Where routes share cells the heavier wins.
 */
export function routeTone(g: Pick<GraphViewModel, 'selection'>, scene: Pick<Scene, 'main'>, r: Route, p: Palette): { color: string; weight: number; selected: boolean } {
  if (g.selection !== null && (r.edge.from === g.selection || r.edge.to === g.selection)) return { color: p.accent, weight: 3, selected: true };
  if (r.style !== 'solid') return { color: p.softWire, weight: 0, selected: false };
  return scene.main?.has(r.edge.id) ? { color: p.wire, weight: 2, selected: false } : { color: p.dim, weight: 1, selected: false };
}

/** The routes the label of `r` names, as the router grouped them. */
export function labelledRoutes(scene: Pick<Scene, 'routes'>, r: Route): Route[] {
  return scene.routes.filter((o) => r.label?.edges.includes(o.edge.id));
}

/** The route whose label is on scene cell (x, y). */
export function labelAt(scene: Scene, x: number, y: number): Route | null {
  return scene.routes.find(({ label: l }) => l && y === l.y && x >= l.x && x < l.x + textWidth(l.text)) ?? null;
}

/** `scene`, or a new one when `cols` columns call for another density (a view change; nothing is written). */
export function fitScene(g: GraphViewModel, scene: Scene, cols: number): Scene {
  if (scene.mode === 'manual') return scene;
  const { nodes, edges } = layoutInput(g);
  return placeNodes(nodes, edges, cols).mode === scene.mode ? scene : buildScene(g, { cols });
}

/**
 * The scene of a run that goes on. A status, a badge or a selection is not part of it, and a loop's count only
 * changes the words of a label, so all of these keep the boxes and routes; only another graph, or a pane width
 * that calls for another density, is laid out anew.
 */
export class SceneCache {
  private scene: Scene | null = null;
  private key = '';
  private cols = 0;

  /** What buildScene would give, the same object while nothing in it changed. */
  get(g: GraphViewModel, cols: number): Scene {
    const { nodes, edges } = layoutInput(g);
    // Loops that say the same share a label, and a label needs its width: that is all the layout reads of a count.
    const shape = edges.map((e) => (e.loop && e.text ? { ...e, text: [textWidth(e.text), edges.findIndex((o) => o.text === e.text)] } : e));
    const key = JSON.stringify([nodes, shape]);
    if (!this.scene || key !== this.key) this.scene = buildScene(g, { cols });
    else {
      this.scene = retext(this.scene, edges);
      if (cols !== this.cols) this.scene = fitScene(g, this.scene, cols);
    }
    this.key = key;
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

/**
 * Words on a plate, both colours named: what swaps the terminal's own colours (SGR 7) depends on what those are.
 * A foreground fragment is a background one but for its first number.
 */
export function plateStyle(ink: string, plate: string): Style {
  return { fg: ink, bg: plate.replace(/^38;/, '48;'), bold: true };
}

/** How a state is written. One that calls for you is a plate in its colour; `soft`, the other half of its pulse, is the same pair the other way round. */
export function badgeStyle(b: { tone: BadgeTone; calls?: boolean }, p: Palette, bg: string | null, soft = false): Style {
  const tone = toneColor(b.tone, p);
  if (!b.calls) return { fg: tone, bg };
  return soft ? plateStyle(tone, p.onTone) : plateStyle(p.onTone, tone);
}

/** A run node's badge as one string, for the views that list nodes. */
export function statusStyle(n: RunState, p: Palette): { color: string; badge: string } {
  const b = runBadge(n);
  return { color: toneColor(b.tone, p), badge: `${b.icon} ${b.text}` };
}

/** A node's identity colour: its provider's for an agent, else its type's. Never says how it is doing. */
export function accentOf(n: Pick<GraphNode, 'kind' | 'provider'>, p: Palette): string {
  return (n.kind === 'agent' && n.provider && p.provider[n.provider]) || (p.type[n.kind] ?? p.accent);
}

/** The tag on an agent's top border: its provider, and ↗ when its pane is open (a click goes there). */
export function agentTag(n: GraphNode, b: Box, openPanes?: ReadonlySet<string>): string | null {
  const open = n.block && openPanes?.has(n.block) ? '↗' : '';
  return n.kind === 'agent' && (n.provider || open) && b.h >= 4 ? ` ${[n.provider, open].filter(Boolean).join(' ')} ` : null;
}

/** The cells that say how a node is doing, its state icon first; null when nothing does. */
export function stateBadge(g: Pick<GraphViewModel, 'selection'>, n: GraphNode, b: Box, p: Palette, pixels: boolean, soft = false): { x: number; y: number; text: string; style: Style } | null {
  if (!n.badge) return null;
  const { badge, icon, title } = textSpots(b);
  // A shape too small for the badge's words shows its icon, once there is something to say.
  if (!badge && (n.muted || (icon && n.kind === 'start' && !n.diagnostics.length))) return null;
  const at = badge ?? title;
  const style = badgeStyle(n.badge, p, g.selection === n.id && !pixels ? p.selBg : null, soft);
  return { x: b.x + at.x, y: b.y + at.y, text: badge ? badgeText(n.badge, badge.w) : n.badge.icon, style };
}

export const ICON: Record<string, string> = {
  agent: '◉',
  shell: '>_',
  gate: '◇',
  report: '≡',
  join: '⊕',
  wait: '◷',
  start: '▶',
  end: '■',
};

/** The scene cell at the top left of the screen. */
export interface Pan {
  ox: number;
  oy: number;
}

export interface ViewState extends Pan {
  selected: string | null;
}

/**
 * Draw the graph into rows [0, maxRow) of the screen. `pixels`: sprites draw borders, edge lines and
 * arrow heads; `glyphEdges` are edges the sprites cannot draw (too large), kept as cell glyphs.
 * `openPanes`: agents whose pane is one of these get a ↗ (a click goes there).
 */
export function drawGraph(scr: Screen, g: GraphViewModel, scene: Scene, view: Pan, p: Palette, maxRow: number, opts: { pixels?: boolean; glyphEdges?: ReadonlySet<string>; openPanes?: ReadonlySet<string> } = {}): void {
  // Pixel tier (M3b): sprites draw borders, edge lines and arrow heads; cells keep every text.
  const px = !!opts.pixels;
  const glyph = (id: string) => !px || !!opts.glyphEdges?.has(id);
  const tones = new Map(scene.routes.map((r) => [r, routeTone(g, scene, r, p)]));
  const grid = new LineGrid();
  for (const [r, t] of tones) {
    if (!glyph(r.edge.id)) continue;
    grid.add(r, t.color, t.weight);
    const points = exitRun(r, scene.boxes);
    if (points.length) grid.add({ points, style: r.style }, t.color, t.weight);
  }
  const put = (x: number, y: number, ch: string, st: Style) => {
    const sx = x - view.ox;
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.put(sx, sy, ch, st);
  };
  const text = (x: number, y: number, s: string, st: Style, max = Infinity) => {
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.text(x - view.ox, sy, s, st, max);
  };
  for (const c of grid.cells()) put(c.x, c.y, c.ch, { fg: c.key });
  for (const [r, t] of [...tones].sort((a, b) => a[1].weight - b[1].weight)) if (glyph(r.edge.id)) put(r.head.x, r.head.y, r.head.ch, { fg: t.color });
  // Labels go over the boxes: a gate's exits are named inside its box. A sprite draws its own pill.
  const labels = () => {
    for (const r of scene.routes) {
      if (!r.label) continue;
      const sel = labelledRoutes(scene, r).some((o) => tones.get(o)!.selected);
      text(r.label.x, r.label.y, r.label.text, { fg: sel ? p.accent : p.pillFg, bold: sel, bg: glyph(r.edge.id) ? p.pillBg : null });
    }
  };
  for (const n of g.nodes) {
    const b = scene.boxes.get(n.id);
    if (!b) continue;
    const accent = accentOf(n, p);
    const sel = g.selection === n.id;
    const bg = sel && !px ? p.selBg : null;
    const outline: Style = { fg: accent, bold: sel, dim: n.muted && !sel, bg };
    if (!px) {
      const filled = (x: number, y: number) => {
        const fill = fillSpan(b, y);
        return fill && x >= fill[0] && x <= fill[1] ? bg : null;
      };
      for (let y = 0; y < b.h; y++) {
        const span = figureSpan(b, y);
        if (span) for (let x = span[0]; x <= span[1]; x++) put(b.x + x, b.y + y, ' ', { bg: filled(x, y) });
      }
      for (const o of outlineGlyphs(b)) put(b.x + o.x, b.y + o.y, o.ch, { ...outline, bg: filled(o.x, o.y) });
    }
    const at = textSpots(b);
    const icon = ICON[n.kind] ?? '·';
    const state = stateBadge(g, n, b, p, px);
    const title: Style = { bg, bold: true, fg: n.muted ? p.dim : p.fg };
    if (at.icon) {
      // A circle: its icon inside, then its state and name underneath.
      text(b.x + at.icon.x, b.y + at.icon.y, icon, outline);
      text(b.x + at.title.x, b.y + at.title.y, fit((state ? `${state.text} ` : '') + n.title, at.title.w), title);
    } else if (at.badge) {
      const lead = n.kind === 'gate' ? '' : `${icon} `;
      text(b.x + at.title.x, b.y + at.title.y, fit(lead + n.title, at.title.w), title);
      if (lead) text(b.x + at.title.x, b.y + at.title.y, icon, outline, at.title.w);
      if (!state && n.subtitle) text(b.x + at.badge.x, b.y + at.badge.y, fit(n.subtitle, at.badge.w), { bg, fg: p.accent });
    } else {
      // One row of text: the state icon takes the type icon's place (the shape still says the type).
      text(b.x + at.title.x, b.y + at.title.y, fit(`${state?.text ?? icon} ${n.title}`, at.title.w), title);
      if (!state) text(b.x + at.title.x, b.y + at.title.y, icon, outline, at.title.w);
    }
    if (state) text(state.x, state.y, state.text, state.style);
    const tag = agentTag(n, b, opts.openPanes);
    if (tag) text(b.x + b.w - 1 - textWidth(tag), b.y, tag, { ...outline, bold: sel || tag.includes('↗') });
  }
  labels();
}

export function clampView(view: ViewState, scene: Scene, cols: number, rows: number): void {
  const b = view.selected ? scene.boxes.get(view.selected) : null;
  if (b) {
    if (b.x - view.ox < 1) view.ox = Math.max(0, b.x - 2);
    if (b.x + b.w - view.ox > cols - 1) view.ox = b.x + b.w - cols + 2;
    if (b.y - view.oy < 0) view.oy = Math.max(0, b.y - 1);
    if (b.y + b.h - view.oy > rows) view.oy = b.y + b.h - rows + 1;
  }
  view.ox = Math.max(0, Math.min(view.ox, Math.max(0, scene.width - cols)));
  view.oy = Math.max(0, Math.min(view.oy, Math.max(0, scene.height - rows)));
}

/** Spatial navigation: nearest box in a direction from the selected one. */
export function neighbour(scene: Scene, from: string | null, dir: 'up' | 'down' | 'left' | 'right'): string | null {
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

export function hitTest(scene: Scene, view: ViewState, x: number, y: number): string | null {
  for (const b of scene.boxes.values()) {
    if (hits(b, x + view.ox - b.x, y + view.oy - b.y)) return b.id;
  }
  return null;
}
