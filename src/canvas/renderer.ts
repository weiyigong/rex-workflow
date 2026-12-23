/**
 * Cells-tier flowchart renderer. A node's outline and icon say what it is (its shape, and the colour of
 * its type or provider); its badge says how it is doing (an icon and words, then colour).
 * Solid / dashed (loop) / dotted (on_exhausted) edges, scrollable viewport.
 */
import type { NodeView } from '../schema/ipc.ts';
import { type Screen, type Style, fit, textWidth } from './buffer.ts';
import { type BadgeTone, type GraphNode, type GraphViewModel, badgeText, edgeText, runBadge } from './graphModel.ts';
import { type Box, type LEdge, type LNode, LineGrid, type Placement, type Route, exitRun, extent, placeNodes, routeEdges } from './layout.ts';
import { figureSpan, hits, outlineGlyphs, textSpots } from './shapes.ts';

export interface Palette {
  fg: string | null;
  dim: string;
  accent: string;
  working: string;
  needs: string;
  quiet: string;
  gate: string;
  ok: string;
  error: string;
  queued: string;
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
        accent: '38;5;75',
        working: '38;5;81',
        needs: '38;5;203',
        quiet: '38;5;221',
        gate: '38;5;213',
        ok: '38;5;114',
        error: '38;5;203',
        queued: '38;5;246',
        barBg: '48;5;236',
        selBg: '48;5;238',
        type: { start: rgb('#6FCF9F'), end: rgb('#94A3B8'), agent: rgb('#A3ACBA'), shell: rgb('#7F9DBC'), gate: rgb('#E0A83A'), join: rgb('#A98BE8'), report: rgb('#4FB8AC') },
        provider: PROVIDER,
      }
    : {
        fg: null,
        dim: '38;5;245',
        accent: '38;5;25',
        working: '38;5;31',
        needs: '38;5;160',
        quiet: '38;5;136',
        gate: '38;5;127',
        ok: '38;5;28',
        error: '38;5;160',
        queued: '38;5;243',
        barBg: '48;5;254',
        selBg: '48;5;252',
        type: { start: rgb('#2C9468'), end: rgb('#64748B'), agent: rgb('#6B7685'), shell: rgb('#55718F'), gate: rgb('#A9720C'), join: rgb('#7A5AC8'), report: rgb('#1B857A') },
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
  const { boxes, mode, rank, side } = placed;
  const routes = routeEdges(edges, boxes, placed.mode === 'manual' ? undefined : placed);
  const { w, h } = extent(boxes, routes);
  return { boxes, routes, width: w, height: h, mode, rank, side };
}

/** `scene`, or a new one when `cols` columns call for another density (a view change; nothing is written). */
export function fitScene(g: GraphViewModel, scene: Scene, cols: number): Scene {
  if (scene.mode === 'manual') return scene;
  const { nodes, edges } = layoutInput(g);
  return placeNodes(nodes, edges, cols).mode === scene.mode ? scene : buildScene(g, { cols });
}

export function toneColor(t: BadgeTone, p: Palette): string {
  return p[t];
}

/** A run node's badge as one string, for the views that list nodes. */
export function statusStyle(n: Pick<NodeView, 'status' | 'iter'>, p: Palette): { color: string; badge: string } {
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

export const ICON: Record<string, string> = {
  agent: '◉',
  shell: '>_',
  gate: '◇',
  report: '≡',
  join: '⊕',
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
  const selected = (r: Route) => g.selection !== null && (r.edge.from === g.selection || r.edge.to === g.selection);
  const grid = new LineGrid();
  scene.routes.forEach((r) => {
    if (!glyph(r.edge.id)) return;
    grid.add(r, r.edge.from);
    const points = exitRun(r, scene.boxes);
    if (points.length) grid.add({ ...r, points }, r.edge.from);
  });
  const put = (x: number, y: number, ch: string, st: Style) => {
    const sx = x - view.ox;
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.put(sx, sy, ch, st);
  };
  const text = (x: number, y: number, s: string, st: Style, max = Infinity) => {
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.text(x - view.ox, sy, s, st, max);
  };
  for (const c of grid.cells()) put(c.x, c.y, c.ch, { fg: c.key === g.selection ? p.accent : p.dim });
  for (const r of scene.routes) {
    const sel = selected(r);
    if (glyph(r.edge.id)) put(r.head.x, r.head.y, r.head.ch, { fg: sel ? p.accent : p.dim });
    if (r.label) text(r.label.x, r.label.y, r.label.text, { fg: sel ? p.accent : p.dim, dim: !sel });
  }
  for (const n of g.nodes) {
    const b = scene.boxes.get(n.id);
    if (!b) continue;
    const accent = accentOf(n, p);
    const sel = g.selection === n.id;
    const bg = sel && !px ? p.selBg : null;
    const outline: Style = { fg: accent, bold: sel, dim: n.muted && !sel, bg };
    if (!px) {
      for (let y = 0; y < b.h; y++) {
        const span = figureSpan(b, y);
        if (span) for (let x = span[0]; x <= span[1]; x++) put(b.x + x, b.y + y, ' ', { bg });
      }
      for (const o of outlineGlyphs(b)) put(b.x + o.x, b.y + o.y, o.ch, outline);
    }
    const at = textSpots(b);
    const icon = ICON[n.kind] ?? '·';
    const color = n.badge ? toneColor(n.badge.tone, p) : p.dim;
    // A shape too small for the badge's words shows its icon, once there is something to say.
    const state = n.badge && !n.muted ? n.badge.icon : null;
    const title: Style = { bg, bold: true, fg: n.muted ? p.dim : p.fg };
    if (at.icon) {
      // A circle: its icon inside, then its state and name underneath.
      text(b.x + at.icon.x, b.y + at.icon.y, icon, outline);
      const lead = state && (n.kind !== 'start' || n.diagnostics.length) ? `${state} ` : '';
      text(b.x + at.title.x, b.y + at.title.y, fit(lead + n.title, at.title.w), title);
      if (lead) text(b.x + at.title.x, b.y + at.title.y, state!, { bg, fg: color }, at.title.w);
    } else if (at.badge) {
      const lead = n.kind === 'gate' ? '' : `${icon} `;
      text(b.x + at.title.x, b.y + at.title.y, fit(lead + n.title, at.title.w), title);
      if (lead) text(b.x + at.title.x, b.y + at.title.y, icon, outline, at.title.w);
      if (n.badge) text(b.x + at.badge.x, b.y + at.badge.y, badgeText(n.badge, at.badge.w), { bg, fg: color, bold: n.badge.calls });
      else if (n.subtitle) text(b.x + at.badge.x, b.y + at.badge.y, fit(n.subtitle, at.badge.w), { bg, fg: p.accent });
    } else {
      // One row of text: the state icon takes the type icon's place (the shape still says the type).
      text(b.x + at.title.x, b.y + at.title.y, fit(`${state ?? icon} ${n.title}`, at.title.w), title);
      text(b.x + at.title.x, b.y + at.title.y, state ?? icon, state ? { bg, fg: color } : outline, at.title.w);
    }
    const tag = agentTag(n, b, opts.openPanes);
    if (tag) text(b.x + b.w - 1 - textWidth(tag), b.y, tag, { ...outline, bold: sel || tag.includes('↗') });
  }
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
