/**
 * Cells-tier flowchart renderer: distinct glyphs per node type, status colours and badges,
 * solid / dashed (loop) / dotted (on_exhausted) edges, scrollable viewport.
 */
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type Screen, type Style, fit } from './buffer.ts';
import { type Box, LineGrid, type Placement, type Route, extent, placeNodes, routeEdges } from './layout.ts';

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
}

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

export const ICON: Record<string, string> = {
  agent: '◉',
  shell: '$',
  gate: '◇',
  report: '≡',
  join: '⊕',
  start: '▶',
  end: '■',
};

interface BorderSet {
  tl: string;
  tr: string;
  bl: string;
  br: string;
  h: string;
  v: string;
}

const BORDERS: Record<string, BorderSet> = {
  agent: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' },
  shell: { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│' },
  report: { tl: '╒', tr: '╕', bl: '└', br: '┘', h: '═', v: '│' },
  gate: { tl: '╔', tr: '╗', bl: '╚', br: '╝', h: '═', v: '║' },
  pill: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' },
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
  scene.routes.forEach((r) => glyph(r.edge.id) && grid.add(r, r.edge.from));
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
    const sel = view.selected === n.id;
    const kind = n.type === 'start' || n.type === 'end' || n.type === 'join' ? 'pill' : n.type;
    const bs = BORDERS[kind] ?? BORDERS.agent!;
    const active = ['working', 'needs you', 'waiting on you', 'quiet', 'idle'].includes(n.status);
    const border: Style = {
      fg: active || sel ? color : n.status === 'not reached' ? p.dim : color,
      bold: sel,
      bg: sel && !px ? p.selBg : null,
    };
    const inner: Style = { bg: sel && !px ? p.selBg : null };
    if (!px) {
      put(b.x, b.y, bs.tl, border);
      put(b.x + b.w - 1, b.y, bs.tr, border);
      put(b.x, b.y + b.h - 1, bs.bl, border);
      put(b.x + b.w - 1, b.y + b.h - 1, bs.br, border);
      for (let x = b.x + 1; x < b.x + b.w - 1; x++) {
        put(x, b.y, bs.h, border);
        put(x, b.y + b.h - 1, bs.h, border);
      }
      for (let y = b.y + 1; y < b.y + b.h - 1; y++) {
        put(b.x, y, bs.v, border);
        put(b.x + b.w - 1, y, bs.v, border);
        for (let x = b.x + 1; x < b.x + b.w - 1; x++) put(x, y, ' ', inner);
      }
    }
    // Text starts two cells in. Use the last cell before the right border
    // so a box sized for its label plus the icon shows the whole label.
    const iw = b.w - 3;
    const title = `${ICON[n.type] ?? '·'} ${n.label}`;
    text(b.x + 2, b.y + 1, fit(title, iw), {
      ...inner,
      bold: true,
      fg: n.status === 'not reached' ? p.dim : p.fg,
    });
    if (b.h >= 4) {
      const iter = n.iter > 1 ? ` ×${n.iter}` : '';
      text(b.x + 2, b.y + 2, fit(badge + iter, iw), { ...inner, fg: color });
    } else if (kind === 'pill' && n.status !== 'not reached' && n.type !== 'start') {
      // pills show state via border colour only
    }
    const open = n.block_id && opts.openPanes?.has(n.block_id) ? '↗' : '';
    if (n.type === 'agent' && (n.provider || open) && b.h >= 4) {
      const tag = ` ${[n.provider, open].filter(Boolean).join(' ')} `;
      text(b.x + b.w - 1 - tag.length, b.y, tag, {
        fg: p.dim,
        bg: sel && !px ? p.selBg : null,
      });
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
    const bx = b.x - view.ox;
    const by = b.y - view.oy;
    if (x >= bx && x < bx + b.w && y >= by && y < by + b.h) return b.id;
  }
  return null;
}
