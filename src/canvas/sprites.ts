/**
 * Kitty sprite layer (M3b): anti-aliased node boxes and smooth edges drawn as images under the
 * cells renderer's text. Each frame produces the minimal command string: node images are shared
 * by appearance (type + size + colours + cell size) and only re-placed when a node moves; an edge
 * is re-rasterized only when its own route changed, which for a dragged node is exactly its
 * incident edges. Terminal-side state is forgotten by invalidateAll() (call it after anything that
 * wipes images: CSI 2J, alt-screen re-entry, reconnect, resize); the next frame re-transmits
 * from cached payloads without re-rasterizing.
 */
import type { RunSnapshot } from '../schema/ipc.ts';
import { textWidth } from './buffer.ts';
import { deleteImage, deletePlacement, encodePayload, place, transmitPayload } from './kitty.ts';
import { type LineStyle, routeCells } from './layout.ts';
import { type Palette, type Scene, type ViewState, statusStyle } from './renderer.ts';
import { type EdgeSpriteSpec, type Pt, type RectPx, type Rgb, type Rgba, pixelScale, rasterEdge, rasterNode, smoothRoute } from './sdf.ts';

// ---------------------------------------------------------------------------
// Cell pixel size reports
// ---------------------------------------------------------------------------

export interface CellSize {
  w: number;
  h: number;
}

/** Ask for the cell size in pixels; the reply is `CSI 6 ; <h> ; <w> t`. */
export const QUERY_CELL_SIZE = '\x1b[16t';

export type CellReport =
  | { kind: 'cell'; cell: CellSize }
  | { kind: 'resize'; rows: number; cols: number; heightPx: number; widthPx: number; cell: CellSize | null };

/**
 * Parse the parameters of a `CSI … t` report: `6;h;w` (reply to CSI 16 t) or
 * `48;rows;cols;hpx;wpx` (mode 2048 in-band resize). Null for anything else.
 */
export function parseCsiT(params: string): CellReport | null {
  if (!/^\d+(;\d+)*$/.test(params)) return null;
  const n = params.split(';').map(Number);
  if (n[0] === 6 && n.length >= 3) {
    const h = n[1]!;
    const w = n[2]!;
    return w > 0 && h > 0 ? { kind: 'cell', cell: { w, h } } : null;
  }
  if (n[0] === 48 && n.length >= 3) {
    const rows = n[1]!;
    const cols = n[2]!;
    const heightPx = n[3] ?? 0;
    const widthPx = n[4] ?? 0;
    if (!rows || !cols) return null;
    const cell = heightPx > 0 && widthPx > 0 ? { w: widthPx / cols, h: heightPx / rows } : null;
    return { kind: 'resize', rows, cols, heightPx, widthPx, cell };
  }
  return null;
}

/** Parse a whole sequence, e.g. `\x1b[6;32;16t` or `\x1b[48;40;120;1280;1920t`. */
export function parseCellSizeReport(seq: string): CellReport | null {
  const m = /^\x1b\[([\d;]+)t$/.exec(seq);
  return m ? parseCsiT(m[1]!) : null;
}

/** Every cell-size / 2048 report in an input chunk, in order. */
export function findCellSizeReports(input: string): CellReport[] {
  const out: CellReport[] = [];
  for (const m of input.matchAll(/\x1b\[([\d;]+)t/g)) {
    const r = parseCsiT(m[1]!);
    if (r) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

const BASE16: Rgb[] = [
  [0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0], [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229],
  [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0], [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
].map(([r, g, b]) => ({ r: r!, g: g!, b: b! }));

/** RGB of an xterm 256-colour index. */
export function xterm256(i: number): Rgb {
  if (i < 16) return { ...BASE16[Math.max(0, i)]! };
  if (i < 232) {
    const L = [0, 95, 135, 175, 215, 255];
    const k = i - 16;
    return { r: L[Math.floor(k / 36)]!, g: L[Math.floor(k / 6) % 6]!, b: L[k % 6]! };
  }
  const v = 8 + 10 * (i - 232);
  return { r: v, g: v, b: v };
}

/** RGB of an SGR colour fragment as the palette writes them (`38;5;n`, `38;2;r;g;b`, `3x`, `9x`, bg forms too). */
export function sgrToRgb(sgr: string | null | undefined, fallback: Rgb): Rgb {
  if (!sgr) return { ...fallback };
  const n = sgr.split(';').map(Number);
  if ((n[0] === 38 || n[0] === 48) && n[1] === 5 && n[2] != null) return xterm256(n[2]);
  if ((n[0] === 38 || n[0] === 48) && n[1] === 2 && n.length >= 5) return { r: n[2]!, g: n[3]!, b: n[4]! };
  const c = n[0]!;
  if (c >= 30 && c <= 37) return xterm256(c - 30);
  if (c >= 40 && c <= 47) return xterm256(c - 40);
  if (c >= 90 && c <= 97) return xterm256(c - 90 + 8);
  if (c >= 100 && c <= 107) return xterm256(c - 100 + 8);
  return { ...fallback };
}

const rgba = (c: Rgb, a: number): Rgba => ({ r: c.r, g: c.g, b: c.b, a });
const colourKey = (c: Rgba | null): string => (c ? `${c.r},${c.g},${c.b},${Math.round(c.a * 1000)}` : '-');

// ---------------------------------------------------------------------------
// Frame model
// ---------------------------------------------------------------------------

/** A node box in scene cells. */
export interface SpriteNode {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  stroke: Rgba;
  fill: Rgba | null;
  bold: boolean;
  /** Columns [from, to) of the top border left open for text (relative to the box). */
  notch: [number, number] | null;
}

/** An edge route in scene cells (orthogonal polyline as from layout.routeEdges). */
export interface SpriteEdge {
  id: string;
  from: string;
  to: string;
  points: [number, number][];
  style: LineStyle;
  color: Rgba;
  bold: boolean;
  /** Cells where a label is drawn over the line (scene coords, one row high). */
  gaps: { x: number; y: number; w: number }[];
}

/** Scene-to-screen mapping: scene cell (x, y) shows at screen (x - ox + left, y - oy + top), clipped to cols x rows. */
export interface SpriteViewport {
  ox: number;
  oy: number;
  cols: number;
  rows: number;
  top?: number;
  left?: number;
}

export interface SpriteFrame {
  nodes: SpriteNode[];
  edges: SpriteEdge[];
  view: SpriteViewport;
}

export interface SpriteTheme {
  dark: boolean;
  /** Terminal default foreground (OSC 10), used where the palette says "default". */
  fg?: Rgb | null;
}

/** Build a sprite frame from the same inputs the cells renderer's drawGraph uses. */
export function sceneToSprites(snap: RunSnapshot, scene: Scene, view: ViewState, p: Palette, theme: SpriteTheme, area: { cols: number; rows: number; top?: number; left?: number }): SpriteFrame {
  const fg = theme.fg ?? (theme.dark ? { r: 220, g: 220, b: 220 } : { r: 40, g: 40, b: 40 });
  const nodes: SpriteNode[] = [];
  for (const n of snap.nodes) {
    const b = scene.boxes.get(n.id);
    if (!b) continue;
    const sel = view.selected === n.id;
    const col = sgrToRgb(statusStyle(n, p).color, fg);
    const fillA = n.status === 'not reached' ? (sel ? 0.12 : 0) : sel ? 0.22 : theme.dark ? 0.1 : 0.08;
    let notch: [number, number] | null = null;
    if (n.type === 'agent' && n.provider && b.h >= 4) {
      const len = textWidth(` ${n.provider} `);
      notch = [Math.max(1, b.w - 1 - len), b.w - 1];
    }
    nodes.push({ id: n.id, type: n.type, x: b.x, y: b.y, w: b.w, h: b.h, stroke: rgba(col, 1), fill: fillA > 0 ? rgba(col, fillA) : null, bold: sel, notch });
  }
  const accent = sgrToRgb(p.accent, fg);
  const dim = sgrToRgb(p.dim, fg);
  // A line is cut wherever any label sits on it (bundled lines run under their sibling's label too).
  const labels = scene.routes.flatMap((r) => (r.label ? [{ x: r.label.x, y: r.label.y, w: textWidth(r.label.text) }] : []));
  const gapsOf = (pts: [number, number][]) => {
    const cells = routeCells(pts);
    return labels.filter((g) => cells.some(([x, y]) => y === g.y && x >= g.x && x < g.x + g.w));
  };
  const edges: SpriteEdge[] = scene.routes.map((r) => {
    const sel = view.selected != null && (r.edge.from === view.selected || r.edge.to === view.selected);
    return {
      id: r.edge.id,
      from: r.edge.from,
      to: r.edge.to,
      points: r.points,
      style: r.style,
      color: rgba(sel ? accent : dim, 1),
      bold: sel,
      gaps: gapsOf(r.points),
    };
  });
  return { nodes, edges, view: { ox: view.ox, oy: view.oy, cols: area.cols, rows: area.rows, top: area.top ?? 0, left: area.left ?? 0 } };
}

/**
 * Largest side of a sprite we send, in device pixels. Kitty refuses images over 10000 px per side
 * (silently, with q=2), and huge rasters stall render(); a longer edge keeps its cell glyphs.
 */
export const MAX_SPRITE_PX = 4096;

/** Cell box of an edge sprite: its route's bounding box plus one cell of margin all round. */
function edgeBox(points: [number, number][]): { x: number; y: number; cols: number; rows: number } {
  if (!points.length) return { x: -1, y: -1, cols: 3, rows: 3 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { x: minX - 1, y: minY - 1, cols: maxX - minX + 3, rows: maxY - minY + 3 };
}

/** Would this route's sprite exceed MAX_SPRITE_PX at this cell size? */
export function edgeTooLarge(points: [number, number][], cell: CellSize): boolean {
  const b = edgeBox(points);
  return b.cols * cell.w > MAX_SPRITE_PX || b.rows * cell.h > MAX_SPRITE_PX;
}

/** Ids of the scene's edges too large for a sprite: the cells renderer keeps drawing their glyphs. */
export function oversizedEdges(scene: Scene, cell: CellSize): Set<string> {
  return new Set(scene.routes.filter((r) => edgeTooLarge(r.points, cell)).map((r) => r.edge.id));
}

/**
 * Scene cells whose box-drawing glyphs the sprites replace (keys `"x,y"`): every node border cell,
 * every edge line cell and every arrow head. In pixel mode the cells renderer skips its `put` for
 * these and keeps all text (titles, badges, provider tags, edge labels). Edges in `glyphEdges`
 * (too large for a sprite) are not covered: they stay cell glyphs.
 */
export function coveredCells(scene: Scene, glyphEdges: ReadonlySet<string> = new Set()): Set<string> {
  const s = new Set<string>();
  for (const b of scene.boxes.values()) {
    for (let x = b.x; x < b.x + b.w; x++) {
      s.add(`${x},${b.y}`);
      s.add(`${x},${b.y + b.h - 1}`);
    }
    for (let y = b.y; y < b.y + b.h; y++) {
      s.add(`${b.x},${y}`);
      s.add(`${b.x + b.w - 1},${y}`);
    }
  }
  for (const r of scene.routes) {
    if (glyphEdges.has(r.edge.id)) continue;
    for (let i = 0; i + 1 < r.points.length; i++) {
      const [x0, y0] = r.points[i]!;
      const [x1, y1] = r.points[i + 1]!;
      const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let k = 0; k <= n; k++) s.add(`${x0 + Math.sign(x1 - x0) * k},${y0 + Math.sign(y1 - y0) * k}`);
    }
    s.add(`${r.head.x},${r.head.y}`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Sprite layer
// ---------------------------------------------------------------------------

interface Placed {
  col: number;
  row: number;
  c: number;
  r: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  full: boolean;
}

interface NodeImage {
  id: number;
  key: string;
  width: number;
  height: number;
  payload: string;
  loaded: boolean;
  refs: number;
}

interface NodeState {
  pid: number;
  key: string | null;
  placed: Placed | null;
}

interface EdgeState {
  id: number;
  key: string;
  x: number;
  y: number;
  cols: number;
  rows: number;
  width: number;
  height: number;
  payload: string;
  loaded: boolean;
  placed: Placed | null;
}

/** What the last frame() did, by sprite (`node:<id>` / `edge:<id>`). */
export interface FrameStats {
  rasterNodes: string[];
  rasterEdges: string[];
  transmitted: string[];
  placed: string[];
  hidden: string[];
  deleted: string[];
  bytes: number;
}

const emptyStats = (): FrameStats => ({ rasterNodes: [], rasterEdges: [], transmitted: [], placed: [], hidden: [], deleted: [], bytes: 0 });

const samePlaced = (a: Placed | null, b: Placed | null): boolean =>
  a === b || (!!a && !!b && a.col === b.col && a.row === b.row && a.c === b.c && a.r === b.r && a.sx === b.sx && a.sy === b.sy && a.sw === b.sw && a.sh === b.sh);

export interface SpriteLayerOptions {
  /** Cell size in device pixels (CSI 16 t / mode 2048); default 16x32 (a Retina guess). */
  cell?: CellSize;
  /** Device-pixel scale; default derived from the cell height. */
  scale?: number | null;
  /** First Kitty image id used (ids are allocated upward from here). */
  idBase?: number;
  enabled?: boolean;
  /** Node raster payloads kept for reuse (LRU). */
  cacheSize?: number;
  /**
   * Draw below cells with a non-default background too (Kitty z < -1073741824), so menus and other
   * filled overlays hide the sprites. Default false: z=-1 / -2, the values verified in M0-4.
   */
  belowBackgrounds?: boolean;
}

const BELOW_BG = -1073741824;
const EDGE_PID = 1;

export class SpriteLayer {
  /** Stats of the most recent frame()/clear(). */
  stats: FrameStats = emptyStats();
  private cell: CellSize;
  private scaleOverride: number | null;
  private on: boolean;
  private stale = false;
  private nextId: number;
  private nextPid = 1;
  private cacheSize: number;
  private nodeZ: number;
  private edgeZ: number;
  private payloads = new Map<string, { width: number; height: number; payload: string }>();
  private nodeImages = new Map<string, NodeImage>();
  private nodeStates = new Map<string, NodeState>();
  private edgeStates = new Map<string, EdgeState>();

  constructor(opts: SpriteLayerOptions = {}) {
    // A mode-2048 report gives a fractional cell (widthPx / cols); Kitty needs whole pixel sizes.
    this.cell = opts.cell && opts.cell.w > 0 && opts.cell.h > 0 ? { w: Math.max(1, Math.round(opts.cell.w)), h: Math.max(1, Math.round(opts.cell.h)) } : { w: 16, h: 32 };
    this.scaleOverride = opts.scale ?? null;
    this.on = opts.enabled ?? true;
    this.nextId = opts.idBase ?? 0x52570001;
    this.cacheSize = opts.cacheSize ?? 96;
    this.nodeZ = opts.belowBackgrounds ? BELOW_BG - 1 : -1;
    this.edgeZ = this.nodeZ - 1;
  }

  get enabled(): boolean {
    return this.on;
  }

  get cellSize(): CellSize {
    return { ...this.cell };
  }

  get scale(): number {
    return this.scaleOverride ?? pixelScale(this.cell.h);
  }

  /** Flip cells <-> pixels; returns the new state. Turning off makes the next frame() delete every image. */
  toggle(): boolean {
    this.on = !this.on;
    return this.on;
  }

  setEnabled(on: boolean): void {
    this.on = on;
  }

  /** New cell pixel size (from a CSI 6 / mode 2048 report). Returns true if it changed (everything re-renders). */
  setCellSize(cell: CellSize): boolean {
    if (!(cell.w > 0) || !(cell.h > 0)) return false;
    const w = Math.max(1, Math.round(cell.w));
    const h = Math.max(1, Math.round(cell.h));
    if (w === this.cell.w && h === this.cell.h) return false;
    this.cell = { w, h };
    this.stale = true;
    return true;
  }

  /** The terminal lost (or may have lost) our images: the next frame re-transmits everything it shows. */
  invalidateAll(): void {
    this.stale = true;
  }

  /** Delete every image now and forget all state (on exit, or when switching to cells). */
  clear(): string {
    this.stats = emptyStats();
    const out: string[] = [];
    for (const img of this.nodeImages.values()) if (img.loaded) out.push(deleteImage(img.id));
    for (const [id, e] of this.edgeStates) {
      if (e.loaded) out.push(deleteImage(e.id));
      this.stats.deleted.push(`edge:${id}`);
    }
    for (const id of this.nodeStates.keys()) this.stats.deleted.push(`node:${id}`);
    this.nodeImages.clear();
    this.nodeStates.clear();
    this.edgeStates.clear();
    this.stale = false;
    const s = out.join('');
    this.stats.bytes = s.length;
    return s;
  }

  /** Commands that bring the terminal from the previous frame to this one ('' when nothing changed). */
  frame(f: SpriteFrame): string {
    if (!this.on) {
      if (this.nodeStates.size || this.edgeStates.size || this.nodeImages.size) return this.clear();
      this.stats = emptyStats();
      return '';
    }
    const st = (this.stats = emptyStats());
    const out: string[] = [];
    if (this.stale) out.push(this.forgetTerminal());
    const byId = new Map(f.nodes.map((n) => [n.id, n]));

    // Nodes: one shared image per appearance, one placement per node.
    const dropped: { img: NodeImage; pid: number }[] = [];
    for (const n of f.nodes) {
      const key = this.nodeKey(n);
      let img = this.nodeImages.get(key);
      if (!img) {
        const r = this.nodePayload(key, n, st);
        img = { id: this.nextId++, key, width: r.width, height: r.height, payload: r.payload, loaded: false, refs: 0 };
        this.nodeImages.set(key, img);
      }
      let ns = this.nodeStates.get(n.id);
      if (!ns) {
        ns = { pid: this.nextPid++, key: null, placed: null };
        this.nodeStates.set(n.id, ns);
      }
      if (ns.key !== key) {
        const old = ns.key ? this.nodeImages.get(ns.key) : undefined;
        if (old) {
          old.refs--;
          if (ns.placed && old.loaded) dropped.push({ img: old, pid: ns.pid });
        }
        ns.key = key;
        ns.placed = null;
        img.refs++;
      }
      const want = this.placement(n.x, n.y, n.w, n.h, img.width, img.height, f.view);
      if (want && !img.loaded) {
        out.push(transmitPayload(img.payload, { id: img.id, width: img.width, height: img.height }));
        img.loaded = true;
        st.transmitted.push(`node:${n.id}`);
        for (const other of this.nodeStates.values()) if (other.key === key && other !== ns) other.placed = null;
      }
      if (!samePlaced(want, ns.placed)) {
        if (want) {
          out.push(this.placeCmd(img.id, ns.pid, want, this.nodeZ));
          st.placed.push(`node:${n.id}`);
        } else if (ns.placed && img.loaded) {
          out.push(deletePlacement(img.id, ns.pid));
          st.hidden.push(`node:${n.id}`);
        }
        ns.placed = want;
      }
    }
    for (const [id, ns] of this.nodeStates) {
      if (byId.has(id)) continue;
      const img = ns.key ? this.nodeImages.get(ns.key) : undefined;
      if (img) {
        img.refs--;
        if (ns.placed && img.loaded) dropped.push({ img, pid: ns.pid });
      }
      this.nodeStates.delete(id);
      st.deleted.push(`node:${id}`);
    }
    for (const [key, img] of this.nodeImages) {
      if (img.refs > 0) continue;
      if (img.loaded) out.push(deleteImage(img.id)); // frees its placements too
      this.nodeImages.delete(key);
    }
    for (const d of dropped) if (this.nodeImages.get(d.img.key) === d.img) out.push(deletePlacement(d.img.id, d.pid));

    // Edges: one image each, re-rasterized only when its own route (relative to its box) changed.
    const seen = new Set<string>();
    for (const e of f.edges) {
      if (edgeTooLarge(e.points, this.cell)) continue; // drawn as cell glyphs instead (see oversizedEdges)
      seen.add(e.id);
      const g = this.edgeLayout(e, byId.get(e.from), byId.get(e.to));
      let es = this.edgeStates.get(e.id);
      if (!es || es.key !== g.key) {
        const spec = g.spec();
        const payload = encodePayload(rasterEdge(spec).rgba);
        st.rasterEdges.push(e.id);
        if (es?.loaded) out.push(deleteImage(es.id));
        es = { id: es?.id ?? this.nextId++, key: g.key, x: g.x, y: g.y, cols: g.cols, rows: g.rows, width: spec.width, height: spec.height, payload, loaded: false, placed: null };
        this.edgeStates.set(e.id, es);
      } else {
        es.x = g.x;
        es.y = g.y;
      }
      const want = this.placement(es.x, es.y, es.cols, es.rows, es.width, es.height, f.view);
      if (!es.loaded) {
        if (!want) continue; // transmit lazily, once it is on screen
        out.push(this.cup(want) + transmitPayload(es.payload, { id: es.id, width: es.width, height: es.height, place: this.placementOf(EDGE_PID, want, this.edgeZ) }));
        es.loaded = true;
        es.placed = want;
        st.transmitted.push(`edge:${e.id}`);
        st.placed.push(`edge:${e.id}`);
      } else if (!samePlaced(want, es.placed)) {
        if (want) {
          out.push(this.placeCmd(es.id, EDGE_PID, want, this.edgeZ));
          st.placed.push(`edge:${e.id}`);
        } else if (es.placed) {
          out.push(deletePlacement(es.id, EDGE_PID));
          st.hidden.push(`edge:${e.id}`);
        }
        es.placed = want;
      }
    }
    for (const [id, es] of this.edgeStates) {
      if (seen.has(id)) continue;
      if (es.loaded) out.push(deleteImage(es.id));
      this.edgeStates.delete(id);
      st.deleted.push(`edge:${id}`);
    }

    const body = out.join('');
    const s = body ? `\x1b7${body}\x1b8` : '';
    st.bytes = s.length;
    return s;
  }

  /** Mark every image as gone from the terminal; returns deletes for any that might linger (e.g. after a resize). */
  private forgetTerminal(): string {
    this.stale = false;
    let out = '';
    for (const img of this.nodeImages.values()) {
      if (img.loaded) out += deleteImage(img.id);
      img.loaded = false;
    }
    for (const ns of this.nodeStates.values()) ns.placed = null;
    for (const es of this.edgeStates.values()) {
      if (es.loaded) out += deleteImage(es.id);
      es.loaded = false;
      es.placed = null;
    }
    return out;
  }

  private nodeKey(n: SpriteNode): string {
    return `${n.type}|${n.w}x${n.h}|${this.cell.w}x${this.cell.h}@${this.scale}|${colourKey(n.stroke)}|${colourKey(n.fill)}|${n.bold ? 1 : 0}|${n.notch ? n.notch.join('-') : ''}`;
  }

  private nodePayload(key: string, n: SpriteNode, st: FrameStats): { width: number; height: number; payload: string } {
    const hit = this.payloads.get(key);
    if (hit) {
      this.payloads.delete(key);
      this.payloads.set(key, hit);
      return hit;
    }
    const r = rasterNode({ type: n.type, cols: n.w, rows: n.h, cellW: this.cell.w, cellH: this.cell.h, scale: this.scale, stroke: n.stroke, fill: n.fill, bold: n.bold, notch: n.notch });
    const entry = { width: r.width, height: r.height, payload: encodePayload(r.rgba) };
    st.rasterNodes.push(n.id);
    this.payloads.set(key, entry);
    while (this.payloads.size > this.cacheSize) this.payloads.delete(this.payloads.keys().next().value!);
    return entry;
  }

  /** Edge image box (cells) and a key of everything the raster depends on, relative to that box. */
  private edgeLayout(e: SpriteEdge, a: SpriteNode | undefined, b: SpriteNode | undefined): { x: number; y: number; cols: number; rows: number; key: string; spec: () => EdgeSpriteSpec } {
    const pts = e.points;
    const { x: ox, y: oy, cols, rows } = edgeBox(pts);
    const p0 = pts[0];
    const pn = pts[pts.length - 1];
    const start = !a || !p0 ? '' : p0[0] === a.x + a.w && p0[1] >= a.y && p0[1] < a.y + a.h ? 'r' : p0[1] === a.y + a.h && p0[0] >= a.x && p0[0] < a.x + a.w ? 'b' : '';
    const end = !b || !pn ? '' : pn[0] === b.x - 1 && pn[1] >= b.y && pn[1] < b.y + b.h ? 'l' : pn[1] === b.y + b.h && pn[0] >= b.x && pn[0] < b.x + b.w ? 'b' : '';
    // Snapped endpoints depend on the attached box edge, which sits a fixed distance from p0 / pn for each snap kind.
    const rel = pts.map(([x, y]) => `${x - ox},${y - oy}`).join(' ');
    const gaps = e.gaps.map((g) => `${g.x - ox},${g.y - oy},${g.w}`).join(' ');
    const key = `${rel}|${start}${end}|${e.style}|${colourKey(e.color)}|${e.bold ? 1 : 0}|${gaps}|${this.cell.w}x${this.cell.h}@${this.scale}`;
    const spec = (): EdgeSpriteSpec => {
      const { w: cw, h: ch } = this.cell;
      const s = this.scale;
      const px: Pt[] = pts.map(([x, y]) => ({ x: (x - ox + 0.5) * cw, y: (y - oy + 0.5) * ch }));
      const nodeHalf = (1.25 * s) / 2;
      const first = px[0];
      const last = px[px.length - 1];
      if (first && start === 'r') first.x -= cw; // centre of the box's right border cell
      if (first && start === 'b') first.y -= ch;
      if (last && end === 'l') last.x += cw - nodeHalf; // tip touches the outer edge of the left border stroke
      if (last && end === 'b') last.y -= ch - nodeHalf;
      const path = smoothRoute(px, 0.6 * ch, 1.5 * s);
      const dash: [number, number] | null = e.style === 'dashed' ? [5 * s, 3 * s] : e.style === 'dotted' ? [1.5 * s, 2.5 * s] : null;
      const gapRects: RectPx[] = e.gaps.map((g) => ({ x: (g.x - ox - 0.25) * cw, y: (g.y - oy) * ch, w: (g.w + 0.5) * cw, h: ch }));
      return {
        width: cols * cw,
        height: rows * ch,
        path,
        strokeWidth: (e.bold ? 2 : 1.25) * s,
        color: e.color,
        dash,
        arrow: { length: 5 * s, halfWidth: 3 * s },
        gaps: gapRects,
      };
    };
    return { x: ox, y: oy, cols, rows, key, spec };
  }

  /** Where a sprite covering scene cells (x, y, cols x rows) shows on screen, cropped to the viewport; null if hidden. */
  private placement(x: number, y: number, cols: number, rows: number, width: number, height: number, v: SpriteViewport): Placed | null {
    const sx0 = x - v.ox;
    const sy0 = y - v.oy;
    const l = Math.max(0, -sx0);
    const t = Math.max(0, -sy0);
    const rr = Math.min(cols, v.cols - sx0);
    const bb = Math.min(rows, v.rows - sy0);
    const c = rr - l;
    const r = bb - t;
    if (c <= 0 || r <= 0) return null;
    const pw = width / cols;
    const ph = height / rows;
    return { col: sx0 + l + (v.left ?? 0), row: sy0 + t + (v.top ?? 0), c, r, sx: l * pw, sy: t * ph, sw: c * pw, sh: r * ph, full: c === cols && r === rows };
  }

  private placementOf(pid: number, p: Placed, z: number) {
    return p.full ? { placementId: pid, cols: p.c, rows: p.r, z } : { placementId: pid, cols: p.c, rows: p.r, srcX: p.sx, srcY: p.sy, srcW: p.sw, srcH: p.sh, z };
  }

  private cup(p: Placed): string {
    return `\x1b[${p.row + 1};${p.col + 1}H`;
  }

  private placeCmd(id: number, pid: number, p: Placed, z: number): string {
    return this.cup(p) + place(id, this.placementOf(pid, p, z));
  }
}
