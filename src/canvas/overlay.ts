/**
 * M6 graph overlays (DESIGN-M6 §2.3): output handles, the edge index used for drop-on-a-line, the
 * link rubber band, the toolbox ghost, the edge highlight and the target mark. Geometry is pure;
 * every drawing function is clipped to the graph rect `g` (screen cells) so nothing spills onto the
 * toolbar, toolbox, drawer or footer. `sv` is always the shifted view from `screenView`.
 */
import type { NodeType } from '../schema/workflow.ts';
import { type Screen, type Style, clusterWidth, graphemes, textWidth } from './buffer.ts';
import type { Handle, Rect, Slot } from './interaction.ts';
import { LineGrid, type Route, routeCells } from './layout.ts';
import { type Palette, type Scene, type ViewState, edgesOf, labelParts, labelledRoutes } from './renderer.ts';
import { ICON, boxSize, faceOf, midRow, portRows, shapeOf } from './shapes.ts';
import { inRect } from './viewport.ts';

// ---------------------------------------------------------------------------
// Clipped drawing primitives
// ---------------------------------------------------------------------------

function putIn(scr: Screen, g: Rect, x: number, y: number, ch: string, st: Style): void {
  if (inRect(g, x, y)) scr.put(x, y, ch, st);
}

/** Text clipped glyph by glyph to `g` (a glyph is drawn only when all of its cells are inside). */
function textIn(scr: Screen, g: Rect, x: number, y: number, s: string, st: Style): void {
  let cx = x;
  for (const ch of graphemes(s)) {
    const w = clusterWidth(ch);
    if (w === 0) continue;
    if (inRect(g, cx, y) && inRect(g, cx + w - 1, y)) scr.put(cx, y, ch, st);
    cx += w;
  }
}

/** Scene-cell predicate: inside any box. */
function inAnyBox(scene: Scene, x: number, y: number): boolean {
  for (const b of scene.boxes.values()) if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Handles
// ---------------------------------------------------------------------------

/**
 * Output handles in scene cells, without touching layout or routes. Connected ports sit on their
 * route's exit row (`points[0]`); `~exhausted` routes occupy their row but yield no handle. Each
 * unconnected port takes a free inner row: the first prefers the box's middle row (where its route
 * will exit once connected, so the handle does not jump), the rest go top-down; ports left over get
 * none (the legacy border press and port menu still reach them). `wired`: ports whose line leaves elsewhere, or
 * is not drawn: they have no handle either.
 */
export function handlesOf(scene: Scene, portsOf: (id: string) => string[], wired: (id: string, port: string) => boolean = () => false): Handle[] {
  const out: Handle[] = [];
  // Cells a line, an arrow head or a label holds: an unconnected handle's `─●` needs them clear.
  const held = new Set<string>();
  for (const r of scene.routes) {
    for (const [x, y] of routeCells(r.points)) held.add(`${x},${y}`);
    held.add(`${r.head.x},${r.head.y}`);
    for (const l of labelParts(r)) for (let i = 0; i < textWidth(l.text); i++) held.add(`${l.x + i},${l.y}`);
  }
  const clear = (x: number, y: number) => !held.has(`${x},${y}`) && !inAnyBox(scene, x, y);
  for (const b of scene.boxes.values()) {
    const ports = portsOf(b.id);
    if (!ports.length) continue;
    const x = b.x + b.w - 1;
    const used = new Set<number>();
    const connected = new Set<string>();
    for (const r of scene.routes) {
      const [sx, y] = r.points[0]!;
      if (r.edge.from !== b.id || r.edge.loop || (scene.calm && sx !== x + 1)) continue;
      used.add(y);
      if (r.edge.id.includes('~') || connected.has(r.edge.port)) continue;
      connected.add(r.edge.port);
      out.push({ node: b.id, port: r.edge.port, x, y, connected: true });
    }
    const free: number[] = [];
    for (const r of portRows(b)) if (!used.has(b.y + r)) free.push(b.y + r);
    const mid = b.y + midRow(b);
    let first = true;
    for (const port of ports) {
      if (connected.has(port) || wired(b.id, port)) continue;
      if (!free.length) break;
      const i = first && free.includes(mid) ? free.indexOf(mid) : 0;
      first = false;
      const y = free.splice(i, 1)[0]!;
      // A line, label or box right of the border: no room for `─●`. On the border, `●` would crowd a long title.
      const room = !clear(x + 1, y) ? { blocked: true } : !clear(x + 2, y) ? { near: true } : {};
      out.push({ node: b.id, port, x, y, connected: false, ...room });
    }
  }
  return out;
}

/**
 * The handle under a scene cell: a connected one spans x..x+1, an unconnected one x..x+2 (`├─●`) or
 * x..x+1 (`├●`, near), a blocked one only its border cell x.
 */
export function handleAt(hs: readonly Handle[], sceneX: number, sceneY: number): Handle | null {
  for (const h of hs) if (h.y === sceneY && sceneX >= h.x && sceneX <= h.x + (h.blocked ? 0 : h.connected || h.near ? 1 : 2)) return h;
  return null;
}

/**
 * Draw handles. Cells tier: `├` replaces the right border on the handle row (inner rows only, so
 * corners stay); an unconnected handle adds
 * `─●`, or just `●` where a line passes that close. Pixel tier: sprites own the border and lines, so a
 * connected handle draws nothing and an unconnected one only `●` at x+w. `─●` and the selected node's port name
 * are drawn only on blank cells outside every box, the name also off every line, and everything is clipped to `g`.
 */
export function drawHandles(scr: Screen, p: Palette, hs: readonly Handle[], sv: ViewState, g: Rect, o: { pixels: boolean; selected: string | null; scene: Scene }): void {
  let lines: EdgeIndex | null = null;
  // In pixels a line leaves its cells blank.
  const onLine = (x: number, y: number) => (lines ??= edgeIndex(o.scene)).has(`${x + sv.ox},${y}`);
  for (const h of hs) {
    const sel = o.selected === h.node;
    // A line that leaves a card says so itself. The selected one marks where lines can be dragged from.
    if (h.connected && (!sel || o.scene.calm)) continue;
    const sx = h.x - sv.ox;
    const sy = h.y - sv.oy;
    if (sy < g.y || sy >= g.y + g.h) continue;
    const st: Style = { fg: sel ? p.accent : p.dim, bold: sel };
    const free = (x: number) => inRect(g, x, sy) && scr.get(x, sy) === ' ' && !inAnyBox(o.scene, x + sv.ox, h.y);
    const lone = o.pixels || h.near; // no `─` before the `●`
    const dot = lone ? sx + 1 : sx + 2;
    // An unconnected port whose `─●` cells hold something else: `●` on the border itself, so it never
    // reads as a connected exit (`├`). Cells merely clipped off the graph rect are not "held".
    const held = (x: number) => inRect(g, x, sy) && !free(x);
    const onBorder = !h.connected && (h.blocked || (!lone && held(sx + 1)) || held(dot));
    if (onBorder) {
      // Against the last letter of a title it reads as part of it: shown there only while the node is selected.
      if (!sel && inRect(g, sx - 1, sy) && scr.get(sx - 1, sy) !== ' ') continue;
      const cur = inRect(g, sx, sy) ? scr.get(sx, sy) : '';
      if (inRect(g, sx, sy) && (o.pixels || /[│> ]/.test(cur))) scr.put(sx, sy, '●', { ...st, bg: sel ? p.raisedBg : null });
      continue;
    }
    if (!o.pixels && inRect(g, sx, sy)) {
      const cur = scr.get(sx, sy);
      if (cur === '│') scr.put(sx, sy, '├', { ...st, bg: sel ? p.raisedBg : null });
    }
    if (h.connected) continue;
    if ((!lone && !free(sx + 1)) || !free(dot)) continue; // clipped
    if (!lone) scr.put(sx + 1, sy, '─', st);
    scr.put(dot, sy, '●', st);
    if (!sel) continue;
    const w = textWidth(h.port);
    let room = true;
    for (let x = dot + 1; x <= dot + 1 + w && room; x++) room = free(x) && !onLine(x, h.y);
    if (room) scr.text(dot + 2, sy, h.port, { fg: p.dim });
  }
}

// ---------------------------------------------------------------------------
// Edge index (drop a node onto a line)
// ---------------------------------------------------------------------------

/** edgeIndex value of a cell held only by a line nothing is ever inserted into: a loop or its dotted `~exhausted` route. */
export const NO_INSERT = '';
/** edgeIndex value of a cell that stands for several lines: their label, or the one line they are drawn as. */
export const SHARED_LABEL = '*';

/** `labels`: cells of a label. `alone`: cells that never stand for a neighbour: of a label, which are what it names, and of a card, which are on no line. */
export type EdgeIndex = Map<string, string> & { labels?: ReadonlySet<string>; alone?: ReadonlySet<string> };

/**
 * "x,y" (scene cells) → doc edge id, over every line cell and arrow head. Forward edges are
 * indexed first, so a shared cell names the forward edge; loops and `~exhausted` routes (never
 * insert targets) then hold their remaining cells as NO_INSERT. The first route on a cell keeps it.
 * A label is drawn over the lines and names its own, whichever of them share the cells under it.
 */
export function edgeIndex(scene: Scene): EdgeIndex {
  const idx = new Map<string, string>();
  const ineligible = (r: Scene['routes'][number]) => r.edge.loop || r.edge.id.includes('~');
  const routes = [...scene.routes.filter((r) => !ineligible(r)), ...scene.routes.filter(ineligible)];
  for (const r of routes) {
    // What an output sends to a whole stage is one line, and a step on it would have to be on each.
    const id = ineligible(r) ? NO_INSERT : r.also ? SHARED_LABEL : r.edge.id;
    for (const [x, y] of routeCells(r.points)) if (!idx.has(`${x},${y}`)) idx.set(`${x},${y}`, id);
    if (!idx.has(`${r.head.x},${r.head.y}`)) idx.set(`${r.head.x},${r.head.y}`, id);
  }
  const labels = new Set<string>();
  for (const r of scene.routes) {
    if (!r.label) continue;
    const named = labelledRoutes(scene, r);
    const id = named.every(ineligible) ? NO_INSERT : named.length > 1 || r.also ? SHARED_LABEL : r.edge.id;
    for (const l of labelParts(r)) {
      const byName = id === SHARED_LABEL && named.length === 1 ? namesOn(scene, r, l.text) : null;
      for (let i = 0; i < textWidth(l.text); i++) {
        const cell = `${l.x + i},${l.y}`;
        if (labels.has(cell)) continue;
        labels.add(cell);
        idx.set(cell, byName?.[i] ?? id);
      }
    }
  }
  const alone = new Set(labels);
  for (const b of scene.boxes.values()) if (b.h > 1) for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) alone.add(`${x},${y}`);
  return Object.assign(idx, { labels, alone });
}

/** Column by column, the edge that the words `Alice · Bob` on one line of several edges name there: none between two names, or for a name that several have. */
function namesOn(scene: Scene, r: Route, text: string): (string | null)[] {
  const own = (scene.calm?.flow.edges ?? []).filter((e) => e.own && e.kind !== 'loop' && e.kind !== 'exhausted' && edgesOf(r).includes(e.id));
  return text.split(' · ').flatMap((name, i) => {
    const cut = name.endsWith('…') ? name.slice(0, -1) : null;
    const of = own.filter((e) => (cut === null ? e.name === name : e.name.startsWith(cut)));
    return [...(i ? [null, null, null] : []), ...Array.from({ length: textWidth(name) }, () => (of.length === 1 ? of[0]!.id : null))];
  });
}

const NEIGHBOURS: readonly [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];

/**
 * The edge on a scene cell, else on its 8 neighbours (N, E, S, W, NE, SE, SW, NW); `exclude` skips
 * ids. A cell on a line, or of a label, is that line's, also when that gives null, and never a
 * neighbour's; one of a card is nobody's.
 */
export function edgeAt(idx: EdgeIndex, x: number, y: number, exclude?: (edgeId: string) => boolean): string | null {
  if (idx.get(`${x},${y}`) === NO_INSERT) return null;
  const near = idx.has(`${x},${y}`) || idx.alone?.has(`${x},${y}`) ? [] : NEIGHBOURS;
  for (const [dx, dy] of [[0, 0] as [number, number], ...near]) {
    const id = idx.get(`${x + dx},${y + dy}`);
    if (id !== undefined && id !== NO_INSERT && id !== SHARED_LABEL && !exclude?.(id)) return id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Insert slots
// ---------------------------------------------------------------------------

/**
 * The `+` slots of a scene: one on each forward line, on a cell only that line uses (a straight stretch,
 * else a bend, else the first cell of its exit), and for each node in `branches` one in the free row
 * under it. On a line of the `selected` step it is right at its card. A line that shares every cell but its arrow head has its slot there, with no `+` drawn.
 */
export function slotsOf(scene: Scene, branches: readonly string[], selected: string | null = null): Slot[] {
  const uses = new Map<string, number>();
  const held = new Set<string>();
  const at = (x: number, y: number) => `${x},${y}`;
  for (const r of scene.routes) {
    for (const [x, y] of routeCells(r.points)) uses.set(at(x, y), (uses.get(at(x, y)) ?? 0) + 1);
    held.add(at(r.head.x, r.head.y));
    for (const l of labelParts(r)) for (let i = 0; i < textWidth(l.text); i++) held.add(at(l.x + i, l.y));
  }
  const out: Slot[] = [];
  for (const r of scene.routes) {
    if (r.edge.loop || r.edge.id.includes('~') || r.also) continue;
    const cells = routeCells(r.points);
    const own = cells.map((c, i) => ({ c, i })).filter(({ c: [x, y] }) => uses.get(at(x, y)) === 1 && !held.has(at(x, y)) && !inAnyBox(scene, x, y));
    const straight = own.filter(({ c, i }) => i > 0 && [cells[i - 1], cells[i + 1]].every((n) => !n || n[1] === c[1]));
    const free = straight.length ? straight : own.some((o) => o.i > 0) ? own.filter((o) => o.i > 0) : own;
    const pick = selected === r.edge.from ? 0 : selected === r.edge.to ? free.length - 1 : Math.floor(free.length / 2);
    const [x, y] = free[pick]?.c ?? [r.head.x, r.head.y];
    out.push({ kind: 'edge', edge: r.edge.id, x, y, ...(free.length ? {} : { onHead: true }) });
  }
  for (const id of branches) {
    const b = scene.boxes.get(id);
    if (!b) continue;
    const y = b.y + b.h;
    const mid = b.x + Math.floor(b.w / 2);
    const xs = Array.from({ length: b.w - 2 }, (_, i) => b.x + 1 + i).sort((p, q) => Math.abs(p - mid) - Math.abs(q - mid) || p - q);
    const x = xs.find((c) => [-1, 0, 1].every((d) => !uses.has(at(c + d, y)) && !held.has(at(c + d, y)) && !inAnyBox(scene, c + d, y)));
    if (x !== undefined) out.push({ kind: 'branch', beside: id, x, y });
  }
  return out;
}

/** The slot on a scene cell; `near` also takes the cells left and right of it. */
export function slotAt(slots: readonly Slot[], x: number, y: number, near = false): Slot | null {
  return slots.find((s) => s.x === x && s.y === y) ?? (near ? (slots.find((s) => s.y === y && Math.abs(s.x - x) === 1) ?? null) : null);
}

/** `+` on the slots that `shows` accepts. */
export function drawSlots(scr: Screen, p: Palette, slots: readonly Slot[], sv: ViewState, g: Rect, shows: (s: Slot) => boolean): void {
  for (const s of slots) if (!s.onHead && shows(s)) putIn(scr, g, s.x - sv.ox, s.y - sv.oy, '+', { fg: p.muted, bold: true });
}

/** Where a dragged sibling would land: a dashed bar above `before`, or below `after` when it goes last. */
export function drawDropBar(scr: Screen, p: Palette, scene: Scene, sv: ViewState, g: Rect, at: { before: string } | { after: string }): void {
  const b = scene.boxes.get('before' in at ? at.before : at.after);
  if (!b) return;
  const y = ('before' in at ? b.y - 1 : b.y + b.h) - sv.oy;
  for (let x = b.x; x < b.x + b.w; x++) putIn(scr, g, x - sv.ox, y, '┄', { fg: p.accent, bold: true });
}

// ---------------------------------------------------------------------------
// Rubber band (link drag)
// ---------------------------------------------------------------------------

type Dir = 'N' | 'E' | 'S' | 'W';
const OPP: Record<Dir, Dir> = { N: 'S', S: 'N', E: 'W', W: 'E' };
/** Corner glyph joining two sides of a cell (keys sorted S, N, E, W). */
const CORNER: Record<string, string> = { SW: '┐', NW: '┘', SE: '┌', NE: '└' };
const corner = (a: Dir, b: Dir): string => CORNER[[a, b].sort((p, q) => 'SNEW'.indexOf(p) - 'SNEW'.indexOf(q)).join('')] ?? '╌';

/**
 * Screen cells of the link band from `a` (exclusive) to `b`: right to mx = a.x + max(1, ⌊(b.x−a.x)/2⌋),
 * then vertical, then horizontal. `╌` / `╎` with `┐┘└┌` corners (never rounded ones); the last cell
 * is `◆` (drawRubberBand turns it into `✕` when the drop would fail).
 */
export function rubberBand(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number; ch: string }[] {
  if (a.x === b.x && a.y === b.y) return [{ x: b.x, y: b.y, ch: '◆' }];
  const mx = a.x + Math.max(1, Math.floor((b.x - a.x) / 2));
  // Straight back along its own row would retrace itself: drop a row and come back up instead.
  const via: [number, number][] = a.y === b.y && b.x < mx - 1 ? [[mx, a.y], [mx, a.y + 1], [b.x, a.y + 1], [b.x, b.y]] : [[mx, a.y], [mx, b.y], [b.x, b.y]];
  const pts: [number, number][] = [[a.x, a.y]];
  for (const q of via) {
    const last = pts[pts.length - 1]!;
    if (last[0] !== q[0] || last[1] !== q[1]) pts.push(q);
  }
  const cells: { x: number; y: number; ch: string; dir: Dir }[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[i + 1]!;
    const dir: Dir = x1 > x0 ? 'E' : x1 < x0 ? 'W' : y1 > y0 ? 'S' : 'N';
    const n = Math.abs(x1 - x0) + Math.abs(y1 - y0);
    // The vertex this segment leaves from turns here: its glyph joins where we came from and where we go.
    const prev = cells[cells.length - 1];
    if (prev && prev.dir !== dir) prev.ch = corner(OPP[prev.dir], dir);
    for (let s = 1; s <= n; s++) {
      const x = x0 + Math.sign(x1 - x0) * s;
      const y = y0 + Math.sign(y1 - y0) * s;
      cells.push({ x, y, ch: dir === 'E' || dir === 'W' ? '╌' : '╎', dir });
    }
  }
  cells[cells.length - 1]!.ch = '◆';
  return cells.map(({ x, y, ch }) => ({ x, y, ch }));
}

/**
 * Draw a band from `rubberBand` in `p.accent`; the end cell is `◆`, or `✕` in `p.error` when !ok.
 * With `o`, band cells inside a box or on a cell already drawn (a line, a label) are skipped; the
 * end cell is always drawn.
 */
export function drawRubberBand(scr: Screen, p: Palette, cells: readonly { x: number; y: number; ch: string }[], g: Rect, ok: boolean, o?: { scene: Scene; sv: ViewState }): void {
  cells.forEach((c, i) => {
    const end = i === cells.length - 1;
    if (end) return putIn(scr, g, c.x, c.y, ok ? '◆' : '✕', { fg: ok ? p.accent : p.error, bold: true });
    if (o && inAnyBox(o.scene, c.x + o.sv.ox, c.y + o.sv.oy)) return;
    // Crossing an existing line or label: leave it whole (the band shows a gap there).
    if (o && inRect(g, c.x, c.y) && scr.get(c.x, c.y) !== ' ') return;
    putIn(scr, g, c.x, c.y, c.ch, { fg: p.accent });
  });
}

// ---------------------------------------------------------------------------
// Ghost, edge highlight, target mark
// ---------------------------------------------------------------------------

/** Dashed outline of the box a toolbox drop would create (`at` = its screen top-left); interior untouched. */
export function drawGhost(scr: Screen, p: Palette, type: NodeType, label: string, at: { x: number; y: number }, g: Rect, ok: boolean): void {
  const { w, h } = boxSize({ id: '', type, label });
  const st: Style = { fg: ok ? p.accent : p.error, bold: true };
  const { x, y } = at;
  // One cell: too small for a name, which the bar shows.
  if (shapeOf(type) === 'marker') return putIn(scr, g, x, y, ICON[type] ?? '·', st);
  putIn(scr, g, x, y, '┌', st);
  putIn(scr, g, x + w - 1, y, '┐', st);
  putIn(scr, g, x, y + h - 1, '└', st);
  putIn(scr, g, x + w - 1, y + h - 1, '┘', st);
  for (let i = x + 1; i < x + w - 1; i++) {
    putIn(scr, g, i, y, '┄', st);
    putIn(scr, g, i, y + h - 1, '┄', st);
  }
  for (let j = y + 1; j < y + h - 1; j++) {
    putIn(scr, g, x, j, '┆', st);
    putIn(scr, g, x + w - 1, j, '┆', st);
  }
  textIn(scr, g, x + 2, y + 1, faceOf(type, label, w - 4), st);
}

/**
 * Redraw edge `edgeId`'s current route in `p.accent` bold (its own glyphs, so it also shows over a
 * pixel-tier sprite line mid-drag), with `✚` on the route cell nearest `cursor` (screen cells).
 */
export function drawEdgeHighlight(scr: Screen, p: Palette, scene: Scene, sv: ViewState, g: Rect, edgeId: string, cursor?: { x: number; y: number }): void {
  const r = scene.routes.find((q) => edgesOf(q).includes(edgeId));
  if (!r) return;
  const st: Style = { fg: p.accent, bold: true };
  const grid = new LineGrid();
  grid.add(r, edgeId);
  for (const c of grid.cells()) putIn(scr, g, c.x - sv.ox, c.y - sv.oy, c.ch, st);
  if (r.head.ch) putIn(scr, g, r.head.x - sv.ox, r.head.y - sv.oy, r.head.ch, st);
  if (!cursor) return;
  let best: [number, number] | null = null;
  let bd = Infinity;
  for (const [x, y] of routeCells(r.points)) {
    const d = Math.abs(x - sv.ox - cursor.x) + Math.abs(y - sv.oy - cursor.y);
    if (d < bd) {
      bd = d;
      best = [x, y];
    }
  }
  if (best) putIn(scr, g, best[0] - sv.ox, best[1] - sv.oy, '✚', st);
}

/** `✚` alone, for what is drawn over that line: on the icon of the step that goes into it. */
export function drawInsertMark(scr: Screen, p: Palette, g: Rect, at: { x: number; y: number }): void {
  putIn(scr, g, at.x, at.y, '✚', { fg: p.accent, bold: true });
}

/** `▸` just left of the target box's middle row (as the keyboard target outline), `✕` in p.error when !ok. */
export function drawTargetMark(scr: Screen, p: Palette, scene: Scene, sv: ViewState, g: Rect, id: string, ok: boolean): void {
  const b = scene.boxes.get(id);
  if (!b) return;
  putIn(scr, g, b.x - 1 - sv.ox, b.y + midRow(b) - sv.oy, ok ? '▸' : '✕', { fg: ok ? p.accent : p.error, bold: true });
}
