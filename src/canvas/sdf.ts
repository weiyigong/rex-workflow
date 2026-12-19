/**
 * Pure-TS signed-distance rasterizer for the Kitty sprite tier (M3b). Shapes are evaluated per pixel
 * centre as signed distances (negative inside), turned into coverage with a one-pixel linear ramp
 * (box-filter anti-aliasing) and composited source-over in premultiplied alpha. Output is straight
 * (non-premultiplied) RGBA, which is what Kitty's `f=32` expects.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** Straight-alpha colour: r/g/b in 0..255, a in 0..1. */
export interface Rgba extends Rgb {
  a: number;
}

export interface Pt {
  x: number;
  y: number;
}

export interface RectPx {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Raster {
  width: number;
  height: number;
  /** Straight RGBA, row-major, 4 bytes per pixel. */
  rgba: Uint8Array;
}

/** Device-pixel scale (1 on a standard display, 2 on Retina) inferred from the cell height in pixels. */
export function pixelScale(cellH: number): number {
  return Math.min(4, Math.max(1, Math.round(cellH / 16)));
}

/** Pixel coverage of a shape whose signed distance at the pixel centre is `d`. */
export function coverage(d: number): number {
  return d <= -0.5 ? 1 : d >= 0.5 ? 0 : 0.5 - d;
}

export function sdRoundRect(px: number, py: number, cx: number, cy: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  return Math.min(Math.max(qx, qy), 0) + Math.sqrt(ox * ox + oy * oy) - r;
}

/** Distance from p to segment ab, plus the clamped projection parameter t in 0..1. */
export function sdSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): { d: number; t: number } {
  const ex = bx - ax;
  const ey = by - ay;
  const len2 = ex * ex + ey * ey;
  let t = len2 > 0 ? ((px - ax) * ex + (py - ay) * ey) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - ax - ex * t;
  const dy = py - ay - ey * t;
  return { d: Math.sqrt(dx * dx + dy * dy), t };
}

/** Signed distance to triangle abc (negative inside), after Inigo Quilez. */
export function sdTriangle(px: number, py: number, a: Pt, b: Pt, c: Pt): number {
  const e0x = b.x - a.x, e0y = b.y - a.y;
  const e1x = c.x - b.x, e1y = c.y - b.y;
  const e2x = a.x - c.x, e2y = a.y - c.y;
  const v0x = px - a.x, v0y = py - a.y;
  const v1x = px - b.x, v1y = py - b.y;
  const v2x = px - c.x, v2y = py - c.y;
  const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const t0 = clamp01((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y));
  const t1 = clamp01((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y));
  const t2 = clamp01((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y));
  const q0x = v0x - e0x * t0, q0y = v0y - e0y * t0;
  const q1x = v1x - e1x * t1, q1y = v1y - e1y * t1;
  const q2x = v2x - e2x * t2, q2y = v2y - e2y * t2;
  const s = Math.sign(e0x * e2y - e0y * e2x);
  const d = Math.min(q0x * q0x + q0y * q0y, q1x * q1x + q1y * q1y, q2x * q2x + q2y * q2y);
  const inside = s * (v0x * e0y - v0y * e0x) > 0 && s * (v1x * e1y - v1y * e1x) > 0 && s * (v2x * e2y - v2y * e2x) > 0;
  return inside ? -Math.sqrt(d) : Math.sqrt(d);
}

/** Float premultiplied RGBA canvas (0..1 per channel). */
export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.data = new Float32Array(this.width * this.height * 4);
  }

  /** Source-over a straight-alpha colour scaled by `cov`, in premultiplied space. */
  blend(x: number, y: number, c: Rgba, cov: number): void {
    const a = c.a * cov;
    if (a <= 0) return;
    const d = this.data;
    const i = (y * this.width + x) * 4;
    const k = 1 - a;
    d[i] = (c.r / 255) * a + d[i]! * k;
    d[i + 1] = (c.g / 255) * a + d[i + 1]! * k;
    d[i + 2] = (c.b / 255) * a + d[i + 2]! * k;
    d[i + 3] = a + d[i + 3]! * k;
  }

  /** Straight (un-premultiplied) RGBA bytes. */
  toRGBA(): Uint8Array {
    const n = this.width * this.height;
    const out = new Uint8Array(n * 4);
    const d = this.data;
    for (let i = 0; i < n * 4; i += 4) {
      const a = d[i + 3]!;
      if (a <= 0) continue;
      const inv = 255 / a;
      out[i] = Math.min(255, Math.round(d[i]! * inv));
      out[i + 1] = Math.min(255, Math.round(d[i + 1]! * inv));
      out[i + 2] = Math.min(255, Math.round(d[i + 2]! * inv));
      out[i + 3] = Math.min(255, Math.round(a * 255));
    }
    return out;
  }
}

export interface ShapeStyle {
  fill?: Rgba | null;
  stroke?: Rgba | null;
  /** Stroke width in pixels, centred on the outline. */
  width?: number;
  /** Pixels where the stroke is not drawn (the fill still is). */
  strokeHole?: RectPx | null;
}

const inRect = (r: RectPx | null | undefined, x: number, y: number): boolean => !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/** Fill and/or stroke a rounded rectangle in one pass (fill first, stroke over it). */
export function drawRoundRect(c: Canvas, rect: RectPx, radius: number, style: ShapeStyle): void {
  const hw = rect.w / 2;
  const hh = rect.h / 2;
  const cx = rect.x + hw;
  const cy = rect.y + hh;
  const r = Math.max(0, Math.min(radius, hw, hh));
  const fill = style.fill && style.fill.a > 0 ? style.fill : null;
  const stroke = style.stroke && style.stroke.a > 0 ? style.stroke : null;
  const half = stroke ? (style.width ?? 1) / 2 : 0;
  const pad = half + 1;
  const x0 = Math.max(0, Math.floor(rect.x - pad));
  const y0 = Math.max(0, Math.floor(rect.y - pad));
  const x1 = Math.min(c.width, Math.ceil(rect.x + rect.w + pad));
  const y1 = Math.min(c.height, Math.ceil(rect.y + rect.h + pad));
  const hole = style.strokeHole;
  for (let y = y0; y < y1; y++) {
    const py = y + 0.5;
    for (let x = x0; x < x1; x++) {
      const d = sdRoundRect(x + 0.5, py, cx, cy, hw, hh, r);
      if (fill && d < 0.5) c.blend(x, y, fill, coverage(d));
      if (stroke) {
        const ds = Math.abs(d) - half;
        if (ds < 0.5 && !inRect(hole, x, y)) c.blend(x, y, stroke, coverage(ds));
      }
    }
  }
}

/** Round-capped line segment. */
export function strokeSegment(c: Canvas, a: Pt, b: Pt, width: number, color: Rgba): void {
  const half = width / 2;
  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - half - 1));
  const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - half - 1));
  const x1 = Math.min(c.width, Math.ceil(Math.max(a.x, b.x) + half + 1));
  const y1 = Math.min(c.height, Math.ceil(Math.max(a.y, b.y) + half + 1));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const d = sdSegment(x + 0.5, y + 0.5, a.x, a.y, b.x, b.y).d - half;
    if (d < 0.5) c.blend(x, y, color, coverage(d));
  }
}

// ---------------------------------------------------------------------------
// Node shapes
// ---------------------------------------------------------------------------

export type ShapeKind = 'rounded' | 'square' | 'report' | 'gate' | 'pill';

/** Matches the cells renderer's border sets: agent rounded, shell square, report double-top, gate double, start/end/join pills. */
export function shapeOf(type: string): ShapeKind {
  if (type === 'shell') return 'square';
  if (type === 'report') return 'report';
  if (type === 'gate') return 'gate';
  if (type === 'start' || type === 'end' || type === 'join') return 'pill';
  return 'rounded';
}

export interface NodeSpriteSpec {
  type: string;
  /** Size in cells. */
  cols: number;
  rows: number;
  /** Cell size in device pixels. */
  cellW: number;
  cellH: number;
  /** Device-pixel scale (line widths and small radii are multiplied by it). */
  scale: number;
  stroke: Rgba;
  fill: Rgba | null;
  /** Selected: heavier stroke. */
  bold?: boolean;
  /** Cell columns [from, to) on the top border to leave open for text drawn over it (agent provider tag). */
  notch?: [number, number] | null;
}

export interface NodeGeometry {
  kind: ShapeKind;
  /** The outline (stroke centre line): from the centre of the first border cell to the centre of the last. */
  outline: RectPx;
  radius: number;
  strokeWidth: number;
  /** Gap between the two lines of a double border (gate, report top). */
  gap: number;
}

export function nodeGeometry(spec: NodeSpriteSpec): NodeGeometry {
  const kind = shapeOf(spec.type);
  const W = spec.cols * spec.cellW;
  const H = spec.rows * spec.cellH;
  const outline = { x: spec.cellW / 2, y: spec.cellH / 2, w: W - spec.cellW, h: H - spec.cellH };
  const s = spec.scale;
  const strokeWidth = (spec.bold ? 2 : 1.25) * s;
  const gap = strokeWidth + 2 * s;
  const radius =
    kind === 'pill' ? Math.min(outline.w, outline.h) / 2
    : kind === 'rounded' ? Math.min(0.5 * spec.cellH, outline.h / 2)
    : kind === 'gate' ? 3 * s
    : 1.5 * s;
  return { kind, outline, radius, strokeWidth, gap };
}

/** Rasterize one node box: `cols*cellW` x `rows*cellH` pixels, outline through the border cells' centres. */
export function rasterNode(spec: NodeSpriteSpec): Raster {
  const W = spec.cols * spec.cellW;
  const H = spec.rows * spec.cellH;
  const c = new Canvas(W, H);
  const g = nodeGeometry(spec);
  const { outline: o, radius, strokeWidth: sw, gap } = g;
  const hole = spec.notch ? { x: spec.notch[0] * spec.cellW, y: 0, w: (spec.notch[1] - spec.notch[0]) * spec.cellW, h: o.y + sw / 2 + 1 } : null;
  drawRoundRect(c, o, radius, { fill: spec.fill, stroke: spec.stroke, width: sw, strokeHole: hole });
  if (g.kind === 'gate') {
    const inner = { x: o.x + gap, y: o.y + gap, w: o.w - 2 * gap, h: o.h - 2 * gap };
    if (inner.w > 0 && inner.h > 0) drawRoundRect(c, inner, Math.max(0, radius - gap / 2), { stroke: spec.stroke, width: sw });
  } else if (g.kind === 'report') {
    const y = o.y + gap;
    strokeSegment(c, { x: o.x, y }, { x: o.x + o.w, y }, sw, spec.stroke);
  }
  return { width: W, height: H, rgba: c.toRGBA() };
}

// ---------------------------------------------------------------------------
// Edge paths
// ---------------------------------------------------------------------------

/** Flatten a cubic Bézier into `n` segments (n+1 points, endpoints exact). */
export function flattenCubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt, n: number): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, cc = 3 * u * t * t, d = t * t * t;
    pts.push({ x: a * p0.x + b * p1.x + cc * p2.x + d * p3.x, y: a * p0.y + b * p1.y + cc * p2.y + d * p3.y });
  }
  return pts;
}

function flattenQuad(p0: Pt, p1: Pt, p2: Pt, n: number): Pt[] {
  const pts: Pt[] = [];
  for (let i = 1; i < n; i++) {
    const t = i / n;
    const u = 1 - t;
    pts.push({ x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y });
  }
  return pts;
}

const dist = (a: Pt, b: Pt): number => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * Turn an orthogonal route into a smooth path. A horizontal-vertical-horizontal "Z" becomes one
 * cubic S-curve whose control points are the two corners; any other route gets its corners
 * rounded with quadratic fillets of up to `radius` px. `step` is the target flattening length in px.
 */
export function smoothRoute(pts: Pt[], radius: number, step = 3): Pt[] {
  if (pts.length < 3) return pts.map((p) => ({ ...p }));
  const [a, b, c, d] = pts as [Pt, Pt, Pt, Pt];
  if (pts.length === 4 && a.y === b.y && b.x === c.x && c.y === d.y && a.x !== d.x) {
    const n = Math.max(8, Math.min(96, Math.ceil((dist(a, b) + dist(b, c) + dist(c, d)) / step)));
    return flattenCubic(a, b, c, d, n);
  }
  const out: Pt[] = [{ ...pts[0]! }];
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const prev = pts[i - 1]!;
    const next = pts[i + 1]!;
    const l0 = dist(prev, p);
    const l1 = dist(p, next);
    const r = Math.min(radius, l0 / 2, l1 / 2);
    if (r <= 0.5 || l0 === 0 || l1 === 0) {
      out.push({ ...p });
      continue;
    }
    const s = { x: p.x + ((prev.x - p.x) / l0) * r, y: p.y + ((prev.y - p.y) / l0) * r };
    const e = { x: p.x + ((next.x - p.x) / l1) * r, y: p.y + ((next.y - p.y) / l1) * r };
    out.push(s, ...flattenQuad(s, p, e, Math.max(4, Math.min(32, Math.ceil((1.6 * r) / step)))), e);
  }
  out.push({ ...pts[pts.length - 1]! });
  return out;
}

export function pathLength(pts: Pt[]): number {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += dist(pts[i - 1]!, pts[i]!);
  return l;
}

/** The path with its last `cut` px of arc length removed (at least the first point survives). */
export function trimEnd(pts: Pt[], cut: number): Pt[] {
  let remain = pathLength(pts) - cut;
  if (remain <= 0) return [{ ...pts[0]! }];
  const out: Pt[] = [{ ...pts[0]! }];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const l = dist(a, b);
    if (l >= remain) {
      const t = l > 0 ? remain / l : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      return out;
    }
    remain -= l;
    out.push({ ...b });
  }
  return out;
}

/**
 * Stroke coverage of a polyline as an alpha mask (union by max, so joints never double up).
 * `dash` = [on, off] in px along the arc length, with anti-aliased dash ends.
 */
export function strokeMask(width: number, height: number, pts: Pt[], strokeWidth: number, dash: [number, number] | null = null, into?: Float32Array): Float32Array {
  const mask = into ?? new Float32Array(width * height);
  const half = strokeWidth / 2;
  const period = dash ? dash[0] + dash[1] : 0;
  let s0 = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const len = dist(a, b);
    const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - half - 1));
    const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - half - 1));
    const x1 = Math.min(width, Math.ceil(Math.max(a.x, b.x) + half + 1));
    const y1 = Math.min(height, Math.ceil(Math.max(a.y, b.y) + half + 1));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const { d, t } = sdSegment(x + 0.5, y + 0.5, a.x, a.y, b.x, b.y);
        let cov = coverage(d - half);
        if (cov <= 0) continue;
        if (dash && period > 0) {
          const phase = (s0 + t * len) % period;
          const along = phase < dash[0] ? -Math.min(phase, dash[0] - phase) : Math.min(phase - dash[0], period - phase);
          cov *= coverage(along);
          if (cov <= 0) continue;
        }
        const k = y * width + x;
        if (cov > mask[k]!) mask[k] = cov;
      }
    }
    s0 += len;
  }
  return mask;
}

export interface EdgeSpriteSpec {
  width: number;
  height: number;
  /** Smoothed path in sprite pixels; the arrow tip (if any) is the last point. */
  path: Pt[];
  strokeWidth: number;
  color: Rgba;
  dash?: [number, number] | null;
  arrow?: { length: number; halfWidth: number } | null;
  /** Rectangles cut out of the stroke (cells where a label is drawn over the line). */
  gaps?: RectPx[];
}

/** Rasterize an edge: one colour, so line and arrow union by max coverage and need no blending. */
export function rasterEdge(spec: EdgeSpriteSpec): Raster {
  const { width: W, height: H, color } = spec;
  const mask = new Float32Array(W * H);
  let line = spec.path;
  let tri: [Pt, Pt, Pt] | null = null;
  if (spec.arrow && line.length >= 2) {
    const { length, halfWidth } = spec.arrow;
    const tip = line[line.length - 1]!;
    const base = trimEnd(line, length);
    const bp = base[base.length - 1]!;
    let ux = tip.x - bp.x;
    let uy = tip.y - bp.y;
    const ul = Math.hypot(ux, uy) || 1;
    ux /= ul;
    uy /= ul;
    const bx = tip.x - ux * length;
    const by = tip.y - uy * length;
    tri = [tip, { x: bx - uy * halfWidth, y: by + ux * halfWidth }, { x: bx + uy * halfWidth, y: by - ux * halfWidth }];
    line = trimEnd(line, length * 0.6);
  }
  strokeMask(W, H, line, spec.strokeWidth, spec.dash ?? null, mask);
  for (const g of spec.gaps ?? []) {
    const x0 = Math.max(0, Math.floor(g.x)), x1 = Math.min(W, Math.ceil(g.x + g.w));
    const y0 = Math.max(0, Math.floor(g.y)), y1 = Math.min(H, Math.ceil(g.y + g.h));
    for (let y = y0; y < y1; y++) mask.fill(0, y * W + x0, y * W + Math.max(x0, x1));
  }
  if (tri) {
    const [a, b, c] = tri;
    const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x) - 1)), x1 = Math.min(W, Math.ceil(Math.max(a.x, b.x, c.x) + 1));
    const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y) - 1)), y1 = Math.min(H, Math.ceil(Math.max(a.y, b.y, c.y) + 1));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const cov = coverage(sdTriangle(x + 0.5, y + 0.5, a, b, c));
      const k = y * W + x;
      if (cov > mask[k]!) mask[k] = cov;
    }
  }
  const rgba = new Uint8Array(W * H * 4);
  for (let k = 0; k < W * H; k++) {
    const m = mask[k]!;
    if (m <= 0) continue;
    const i = k * 4;
    rgba[i] = color.r;
    rgba[i + 1] = color.g;
    rgba[i + 2] = color.b;
    rgba[i + 3] = Math.round(m * color.a * 255);
  }
  return { width: W, height: H, rgba };
}
