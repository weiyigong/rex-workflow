/**
 * Cells-tier flowchart renderer. A node's outline and icon say what it is (its shape, and the colour of
 * its type or provider); its badge says how it is doing (an icon and words, then colour).
 * Solid / dashed (loop) / dotted (on_exhausted) edges, scrollable viewport.
 */
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type Screen, type Style, fit } from './buffer.ts';
import { type Box, LineGrid, type Placement, type Route, extent, placeNodes, routeEdges } from './layout.ts';
import { exitLead, figureSpan, hits, outlineGlyphs, textSpots } from './shapes.ts';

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
  /** Structured layouts: each main-graph node's rank. */
  rank?: Map<string, number>;
}

/** The nodes and drawn edges of a snapshot, `on_exhausted` routes included. */
function graphOf(snap: RunSnapshot) {
  const nodes = snap.nodes.map((n) => ({
    id: n.id,
    type: n.type,
    label: n.label,
    ui: n.ui ?? null,
  }));
  const edges = snap.edges.map((e) => ({
    ...e,
    on_exhausted: null as string | null,
    // Padded to the widest count, so the layout and lanes never move while a run counts up.
    text: e.loop ? ` ${e.port} ↺ ${String(e.traversals).padStart(String(e.max ?? '').length)}/${e.max ?? '∞'} ` : undefined,
  }));
  // on_exhausted routes are drawn as dotted edges from the loop source.
  for (const e of snap.edges)
    if (e.loop && e.on_exhausted && e.on_exhausted !== 'blocked')
      edges.push({
        id: `${e.id}~exhausted`,
        from: e.from,
        port: `after ${e.max ?? '?'}`,
        to: e.on_exhausted,
        loop: false,
        traversals: 0,
        max: null,
        on_exhausted: e.on_exhausted,
        text: undefined,
      });
  return { nodes, edges };
}

/** `cols`: the graph's columns on screen, for the density of a structured layout. */
export function buildScene(snap: RunSnapshot, opts: { cols?: number } = {}): Scene {
  const { nodes, edges } = graphOf(snap);
  const placed = placeNodes(nodes, edges, opts.cols);
  const { boxes, mode, rank } = placed;
  const ports = new Map<string, Set<string>>();
  for (const e of edges) ports.set(e.from, (ports.get(e.from) ?? new Set()).add(e.port));
  const multi = new Set([...ports.entries()].filter(([, p]) => p.size > 1).map(([id]) => id));
  const routes = routeEdges(edges, boxes, multi, placed.mode === 'manual' ? undefined : placed);
  const { w, h } = extent(boxes, routes);
  return { boxes, routes, width: w, height: h, mode, rank };
}

/** `scene`, or a new one when `cols` columns call for another density (a view change; nothing is written). */
export function fitScene(snap: RunSnapshot, scene: Scene, cols: number): Scene {
  if (scene.mode === 'manual') return scene;
  const { nodes, edges } = graphOf(snap);
  return placeNodes(nodes, edges, cols).mode === scene.mode ? scene : buildScene(snap, { cols });
}

export function statusStyle(n: NodeView, p: Palette): { color: string; badge: string } {
  const s = n.status;
  // Editor view: `@text` is a neutral badge, `!text` a validation error (no run status).
  if (s.startsWith('@')) return { color: p.accent, badge: s.slice(1) };
  if (s.startsWith('!')) return { color: p.error, badge: `✗ ${s.slice(1)}` };
  if (s === 'needs you') return { color: p.needs, badge: '⚠ needs you' };
  if (s === 'waiting on you') return { color: p.gate, badge: '◆ your call' };
  if (s === 'quiet') return { color: p.quiet, badge: '◌ quiet' };
  if (s === 'working') return { color: p.working, badge: '● working' };
  if (s === 'idle' && n.iter) return { color: p.working, badge: '○ idle' };
  if (s === 'queued') return { color: p.queued, badge: '… queued' };
  if (s === 'not reached') return { color: p.dim, badge: '· not reached' };
  if (s === 'error') return { color: p.error, badge: '✗ error' };
  if (s === 'cancelled') return { color: p.dim, badge: '⊘ cancelled' };
  if (s === 'fail') return { color: p.error, badge: '✗ fail' };
  if (s === 'superseded') return { color: p.dim, badge: '↷ superseded' };
  // done with verdicts
  return { color: p.ok, badge: `✓ ${s}` };
}

/** A node's identity colour: its provider's for an agent, else its type's. Never says how it is doing. */
export function accentOf(n: Pick<NodeView, 'type' | 'provider'>, p: Palette): string {
  return (n.type === 'agent' && n.provider && p.provider[n.provider]) || (p.type[n.type] ?? p.accent);
}

/** The icon of a badge, for shapes too small for its words; null when there is nothing to say yet. */
export function stateIcon(n: NodeView, badge: string): string | null {
  return n.status.startsWith('@') || n.status === 'not reached' ? null : (badge.split(' ')[0] ?? null);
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

export interface ViewState {
  ox: number;
  oy: number;
  selected: string | null;
}

/**
 * Draw the graph into rows [0, maxRow) of the screen. `pixels`: sprites draw borders, edge lines and
 * arrow heads; `glyphEdges` are edges the sprites cannot draw (too large), kept as cell glyphs.
 * `openPanes`: agents whose pane is one of these get a ↗ (a click goes there).
 */
export function drawGraph(scr: Screen, snap: RunSnapshot, scene: Scene, view: ViewState, p: Palette, maxRow: number, opts: { pixels?: boolean; glyphEdges?: ReadonlySet<string>; openPanes?: ReadonlySet<string> } = {}): void {
  // Pixel tier (M3b): sprites draw borders, edge lines and arrow heads; cells keep every text.
  const px = !!opts.pixels;
  const glyph = (id: string) => !px || !!opts.glyphEdges?.has(id);
  const grid = new LineGrid();
  scene.routes.forEach((r) => {
    if (!glyph(r.edge.id)) return;
    grid.add(r, r.edge.from);
    const b = scene.boxes.get(r.edge.from);
    const [x, y] = r.points[0] ?? [NaN, NaN];
    const lead = b && !r.edge.loop && x === b.x + b.w ? exitLead(b, y - b.y) : null;
    if (b && lead) grid.add({ ...r, points: [[b.x + lead[0], y], [x, y]] }, r.edge.from);
  });
  const selectedEdges = new Set(scene.routes.filter((r) => r.edge.from === view.selected || r.edge.to === view.selected).map((r) => r.edge.id));
  const put = (x: number, y: number, ch: string, st: Style) => {
    const sx = x - view.ox;
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.put(sx, sy, ch, st);
  };
  const text = (x: number, y: number, s: string, st: Style, max = Infinity) => {
    const sy = y - view.oy;
    if (sy >= 0 && sy < maxRow) scr.text(x - view.ox, sy, s, st, max);
  };
  for (const c of grid.cells()) put(c.x, c.y, c.ch, { fg: c.key === view.selected ? p.accent : p.dim });
  for (const r of scene.routes) {
    const sel = selectedEdges.has(r.edge.id);
    if (glyph(r.edge.id)) put(r.head.x, r.head.y, r.head.ch, { fg: sel ? p.accent : p.dim });
    if (r.label)
      text(r.label.x, r.label.y, r.label.text, {
        fg: sel ? p.accent : p.dim,
        dim: !sel,
      });
  }
  for (const n of snap.nodes) {
    const b = scene.boxes.get(n.id);
    if (!b) continue;
    const { color, badge } = statusStyle(n, p);
    const accent = accentOf(n, p);
    const sel = view.selected === n.id;
    const idle = n.status === 'not reached';
    const bg = sel && !px ? p.selBg : null;
    const outline: Style = { fg: accent, bold: sel, dim: idle && !sel, bg };
    if (!px) {
      for (let y = 0; y < b.h; y++) {
        const span = figureSpan(b, y);
        if (span) for (let x = span[0]; x <= span[1]; x++) put(b.x + x, b.y + y, ' ', { bg });
      }
      for (const g of outlineGlyphs(b)) put(b.x + g.x, b.y + g.y, g.ch, outline);
    }
    const at = textSpots(b);
    const icon = ICON[n.type] ?? '·';
    const state = stateIcon(n, badge);
    const title: Style = { bg, bold: true, fg: idle ? p.dim : p.fg };
    if (at.icon) {
      // A circle: its icon inside, then its state and name underneath.
      text(b.x + at.icon.x, b.y + at.icon.y, icon, outline);
      const lead = state && (n.type !== 'start' || n.status.startsWith('!')) ? `${state} ` : '';
      text(b.x + at.title.x, b.y + at.title.y, fit(lead + n.label, at.title.w), title);
      if (lead) text(b.x + at.title.x, b.y + at.title.y, state!, { bg, fg: color }, at.title.w);
    } else if (at.badge) {
      const lead = b.type === 'gate' ? '' : `${icon} `;
      text(b.x + at.title.x, b.y + at.title.y, fit(lead + n.label, at.title.w), title);
      if (lead) text(b.x + at.title.x, b.y + at.title.y, icon, outline, at.title.w);
      const calls = n.status === 'needs you' || n.status === 'waiting on you';
      text(b.x + at.badge.x, b.y + at.badge.y, fit(badge + (n.iter > 1 ? ` ×${n.iter}` : ''), at.badge.w), { bg, fg: color, bold: calls });
    } else {
      // One row of text: the state icon takes the type icon's place (the shape still says the type).
      text(b.x + at.title.x, b.y + at.title.y, fit(`${state ?? icon} ${n.label}`, at.title.w), title);
      text(b.x + at.title.x, b.y + at.title.y, state ?? icon, state ? { bg, fg: color } : outline, at.title.w);
    }
    const open = n.block_id && opts.openPanes?.has(n.block_id) ? '↗' : '';
    if (n.type === 'agent' && (n.provider || open) && b.h >= 4) {
      const tag = ` ${[n.provider, open].filter(Boolean).join(' ')} `;
      text(b.x + b.w - 1 - tag.length, b.y, tag, { ...outline, bold: sel || !!open });
    }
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
