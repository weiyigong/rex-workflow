import { EventEmitter } from 'node:events';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Screen, textWidth } from '../../src/canvas/buffer.ts';
import { PIXELS_SIGNED_OFF, PixelTier, pixelMode, startsInPixels } from '../../src/canvas/pixels.ts';
import type { Term } from '../../src/canvas/term.ts';
import { CHUNK_SIZE, apc, chunkBase64, deleteImage, deletePlacement, encodePayload, parseKittyReplies, place, probe, probeResult, transmit } from '../../src/canvas/kitty.ts';
import { type Box, type LEdge, routeCells, routeEdges } from '../../src/canvas/layout.ts';
import { buildScene, clampView, drawGraph, edgesOf, labelParts, palette } from '../../src/canvas/renderer.ts';
import { Canvas, type Raster, type RectPx, type ShapeStyle, drawShape, pixelScale, rasterEdge, rasterNode, smoothRoute } from '../../src/canvas/sdf.ts';
import { boxSize, outlinePx, sdOutline, sdRoundRect } from '../../src/canvas/shapes.ts';
import { MAX_SPRITE_PX, type SpriteEdge, type SpriteFrame, type SpriteNode, SpriteLayer, coveredCells, findCellSizeReports, oversizedEdges, parseCellSizeReport, parseCsiT, sceneToSprites, sgrToRgb, xterm256 } from '../../src/canvas/sprites.ts';
import { contrast } from '../../src/canvas/theme.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const alphaAt = (r: Raster | { width: number; rgba: Uint8Array }, x: number, y: number): number => r.rgba[(y * r.width + x) * 4 + 3]!;
const drawRoundRect = (c: Canvas, r: RectPx, radius: number, style: ShapeStyle) => drawShape(c, r, (x, y) => sdRoundRect(x, y, r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, radius), style);
const canvasRaster = (c: Canvas): Raster => ({ width: c.width, height: c.height, rgba: c.toRGBA() });

/** Every graphics command in an output string: its keys and payload. */
function commands(out: string): { keys: Map<string, string>; payload: string }[] {
  return [...out.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)].map((m) => ({
    keys: new Map(m[1]!.split(',').map((kv) => kv.split('=') as [string, string])),
    payload: m[2] ?? '',
  }));
}
const actions = (out: string, a: string) => commands(out).filter((c) => c.keys.get('a') === a);

describe('sdf rasterizer', () => {
  it('fill coverage: inside opaque, far outside clear, half on the edge', () => {
    const c = new Canvas(40, 40);
    drawRoundRect(c, { x: 10.5, y: 10.5, w: 20, h: 20 }, 0, { fill: WHITE });
    const r = canvasRaster(c);
    expect(alphaAt(r, 20, 20)).toBe(255);
    expect(alphaAt(r, 0, 0)).toBe(0);
    expect(alphaAt(r, 39, 20)).toBe(0);
    expect(alphaAt(r, 10, 20)).toBe(128); // pixel centre 10.5 lies on the edge
    expect(alphaAt(r, 30, 20)).toBe(128);
  });

  it('anti-aliasing is monotonic across an edge', () => {
    const c = new Canvas(60, 20);
    drawRoundRect(c, { x: 10.3, y: 2, w: 40.4, h: 16 }, 0, { fill: WHITE });
    const r = canvasRaster(c);
    const row = Array.from({ length: 31 }, (_, i) => alphaAt(r, 30 - i, 10)); // centre outwards to x=0
    for (let i = 1; i < row.length; i++) expect(row[i]!).toBeLessThanOrEqual(row[i - 1]!);
    expect(row[0]).toBe(255);
    expect(row[row.length - 1]).toBe(0);
    expect(row.some((a) => a > 0 && a < 255)).toBe(true);
  });

  it('respects the corner radius', () => {
    const round = new Canvas(100, 100);
    drawRoundRect(round, { x: 0, y: 0, w: 100, h: 100 }, 20, { fill: WHITE });
    const r = canvasRaster(round);
    expect(alphaAt(r, 2, 2)).toBe(0); // in the bounding box, outside the arc
    expect(alphaAt(r, 97, 97)).toBe(0);
    expect(alphaAt(r, 8, 8)).toBe(255); // inside the arc (distance 17 from the corner centre)
    expect(alphaAt(r, 50, 1)).toBe(255); // straight edge unaffected
    const square = new Canvas(100, 100);
    drawRoundRect(square, { x: 0, y: 0, w: 100, h: 100 }, 0, { fill: WHITE });
    expect(alphaAt(canvasRaster(square), 2, 2)).toBe(255);
  });

  it('strokes are centred on the outline and leave the interior empty', () => {
    const c = new Canvas(40, 40);
    drawRoundRect(c, { x: 10, y: 10, w: 20, h: 20 }, 0, { stroke: WHITE, width: 2 });
    const r = canvasRaster(c);
    expect(alphaAt(r, 9, 20)).toBe(255);
    expect(alphaAt(r, 10, 20)).toBe(255);
    expect(alphaAt(r, 20, 20)).toBe(0);
    expect(alphaAt(r, 5, 20)).toBe(0);
  });

  it('composites in premultiplied alpha and outputs straight RGBA', () => {
    const c = new Canvas(4, 4);
    drawRoundRect(c, { x: 0, y: 0, w: 4, h: 4 }, 0, { fill: { r: 255, g: 0, b: 0, a: 0.5 } });
    drawRoundRect(c, { x: 0, y: 0, w: 4, h: 4 }, 0, { fill: { r: 0, g: 0, b: 255, a: 0.5 } });
    const px = c.toRGBA().slice(0, 4);
    expect([...px]).toEqual([85, 0, 170, 191]);
  });

  it('a card draws its border, and what it is filled with inside of it, whatever the cell aspect', () => {
    const fill = { r: 10, g: 20, b: 30, a: 1 };
    for (const cell of [{ w: 8, h: 16 }, { w: 9, h: 21 }, { w: 16, h: 32 }]) for (const label of ['a', 'a rather long name']) {
      const size = boxSize({ type: 'agent', label });
      const s = pixelScale(cell.h);
      const spec = { cols: size.w, rows: size.h, cellW: cell.w, cellH: cell.h, scale: s, stroke: WHITE };
      const [r, full] = [rasterNode({ ...spec, fill: null }), rasterNode({ ...spec, fill })];
      expect([r.width, r.height]).toEqual([size.w * cell.w, size.h * cell.h]);
      const o = outlinePx(size, cell);
      let on = 0;
      for (let y = 0; y < r.height; y++) for (let x = 0; x < r.width; x++) {
        const d = sdOutline(o, x + 0.5, y + 0.5);
        if (Math.abs(d) < 0.3 * s) {
          on++;
          expect(alphaAt(r, x, y), `${x},${y}`).toBeGreaterThan(120);
        }
        if (Math.abs(d) > 1.7 * s) expect(alphaAt(r, x, y), `${x},${y}`).toBe(0);
        // Nothing of the fill is outside of the border, its corners included.
        if (d > 1.7 * s) expect(alphaAt(full, x, y), `${x},${y}`).toBe(0);
        if (d < -1.7 * s) expect(alphaAt(full, x, y), `${x},${y}`).toBe(255);
      }
      expect(on).toBeGreaterThan(5);
    }
  });

  it('a selected card has a heavier border', () => {
    const spec = { cols: 20, rows: 4, cellW: 8, cellH: 16, scale: 1, stroke: WHITE, fill: null };
    const ink = (r: Raster) => r.rgba.reduce((n, v, i) => (i % 4 === 3 ? n + v : n), 0);
    expect(ink(rasterNode({ ...spec, bold: true }))).toBeGreaterThan(1.3 * ink(rasterNode(spec)));
  });

  it('edges: dashed strokes alternate, arrow head is filled, gaps cut the line', () => {
    const path = [{ x: 4, y: 10 }, { x: 196, y: 10 }];
    const solid = rasterEdge({ width: 200, height: 20, path, strokeWidth: 2, color: WHITE, arrow: { length: 10, halfWidth: 6 } });
    expect(alphaAt(solid, 50, 9)).toBe(255);
    expect(alphaAt(solid, 188, 13)).toBe(255); // arrow body is wider than the line
    expect(alphaAt(solid, 50, 13)).toBe(0);
    const dashed = rasterEdge({ width: 200, height: 20, path, strokeWidth: 2, color: WHITE, dash: [6, 4] });
    const row = Array.from({ length: 150 }, (_, i) => alphaAt(dashed, 20 + i, 9));
    expect(row.filter((a) => a === 255).length).toBeGreaterThan(50);
    expect(row.filter((a) => a === 0).length).toBeGreaterThan(30);
    const gapped = rasterEdge({ width: 200, height: 20, path, strokeWidth: 2, color: WHITE, gaps: [{ x: 80, y: 0, w: 40, h: 20 }] });
    expect(alphaAt(gapped, 100, 9)).toBe(0);
    expect(alphaAt(gapped, 60, 9)).toBe(255);
  });

  it('smoothRoute rounds corners and never strays from the route', () => {
    const routes = [
      [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 40 }, { x: 100, y: 40 }],
      [{ x: 0, y: 0 }, { x: 900, y: 0 }, { x: 900, y: 400 }, { x: 1800, y: 400 }], // a line past other ranks
      [{ x: 0, y: 0 }, { x: 0, y: 40 }, { x: 80, y: 40 }, { x: 80, y: 0 }],
    ];
    for (const pts of routes) {
      const s = smoothRoute(pts, 10);
      expect(s.length).toBeGreaterThan(8);
      expect(s[0]).toEqual(pts[0]);
      expect(s.at(-1)).toEqual(pts.at(-1));
      for (const p of s) {
        const off = Math.min(...pts.slice(1).map((b, i) => {
          const a = pts[i]!;
          return Math.hypot(Math.max(Math.min(a.x, b.x) - p.x, 0, p.x - Math.max(a.x, b.x)), Math.max(Math.min(a.y, b.y) - p.y, 0, p.y - Math.max(a.y, b.y)));
        }));
        expect(off).toBeLessThanOrEqual(4);
      }
      expect(s.some((p) => pts.slice(1, -1).some((c) => c.x === p.x && c.y === p.y))).toBe(false);
    }
  });

  it('derives the device scale from the cell height', () => {
    expect(pixelScale(16)).toBe(1);
    expect(pixelScale(17)).toBe(1);
    expect(pixelScale(32)).toBe(2);
    expect(pixelScale(34)).toBe(2);
  });

  it('rasterizes a 24x5-cell node at 2x quickly', () => {
    const spec = { cols: 24, rows: 5, cellW: 16, cellH: 32, scale: 2, stroke: WHITE, fill: { r: 80, g: 200, b: 255, a: 0.1 } };
    rasterNode(spec); // warm-up (JIT)
    const t0 = performance.now();
    const r = rasterNode(spec);
    const ms = performance.now() - t0;
    expect(r.width * r.height).toBe(384 * 160);
    expect(ms).toBeLessThan(50);
  });
});

describe('kitty encoder', () => {
  const W = 64;
  const H = 64;
  let seed = 0x2545f491;
  const noisy = new Uint8Array(W * H * 4).map(() => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 0xff;
  }); // xorshift noise: incompressible, so it needs several chunks

  it('chunks at <=4096 base64 bytes with m=1 ... m=0 and round-trips the pixels', () => {
    const out = transmit(noisy, { id: 7, width: W, height: H, place: { placementId: 3, cols: 8, rows: 4 } });
    const cmds = commands(out);
    expect(cmds.length).toBeGreaterThan(2);
    for (const c of cmds) expect(c.payload.length).toBeLessThanOrEqual(CHUNK_SIZE);
    for (const c of cmds.slice(0, -1)) expect(c.payload.length % 4).toBe(0);
    const first = cmds[0]!.keys;
    expect(Object.fromEntries(first)).toMatchObject({ a: 'T', f: '32', o: 'z', t: 'd', s: '64', v: '64', i: '7', p: '3', c: '8', r: '4', z: '-1', C: '1', q: '2', m: '1' });
    for (const c of cmds.slice(1, -1)) expect(Object.fromEntries(c.keys)).toEqual({ m: '1', q: '2' });
    expect(Object.fromEntries(cmds[cmds.length - 1]!.keys)).toEqual({ m: '0', q: '2' });
    const inflated = inflateSync(Buffer.from(cmds.map((c) => c.payload).join(''), 'base64'));
    expect(new Uint8Array(inflated)).toEqual(noisy);
  });

  it('small images go in one command without m, and a=t when not placed', () => {
    const tiny = new Uint8Array(16);
    const out = transmit(tiny, { id: 9, width: 2, height: 2 });
    const cmds = commands(out);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.keys.get('a')).toBe('t');
    expect(cmds[0]!.keys.has('m')).toBe(false);
    expect(new Uint8Array(inflateSync(Buffer.from(cmds[0]!.payload, 'base64')))).toEqual(tiny);
  });

  it('chunkBase64 splits on multiples of 4', () => {
    const b64 = encodePayload(noisy, false);
    const chunks = chunkBase64(b64);
    expect(chunks.join('')).toBe(b64);
    expect(chunks.every((c) => c.length <= 4096)).toBe(true);
    expect(() => chunkBase64(b64, 4095)).toThrow();
  });

  it('placement, move and delete commands', () => {
    expect(place(5, { placementId: 2, cols: 3, rows: 1 })).toBe('\x1b_Ga=p,i=5,p=2,c=3,r=1,z=-1,C=1,q=2\x1b\\');
    expect(place(5, { placementId: 2, srcX: 8, srcW: 16, srcH: 32, cols: 1, rows: 1, z: -2 })).toBe('\x1b_Ga=p,i=5,p=2,c=1,r=1,x=8,w=16,h=32,z=-2,C=1,q=2\x1b\\');
    expect(deleteImage(5)).toBe('\x1b_Ga=d,d=I,i=5,q=2\x1b\\');
    expect(deleteImage(5, false)).toBe('\x1b_Ga=d,d=i,i=5,q=2\x1b\\');
    expect(deletePlacement(5, 2)).toBe('\x1b_Ga=d,d=i,i=5,p=2,q=2\x1b\\');
    expect(apc({ a: 'p', i: 1 })).toBe('\x1b_Ga=p,i=1\x1b\\');
  });

  it('probe and reply parsing', () => {
    expect(probe(31)).toBe('\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c');
    const { replies, rest } = parseKittyReplies('x\x1b_Gi=31;OK\x1b\\y\x1b_Gi=4,p=2;ENOENT:no such image\x1b\\z');
    expect(rest).toBe('xyz');
    expect(replies).toEqual([
      { id: 31, placementId: null, ok: true, message: 'OK' },
      { id: 4, placementId: 2, ok: false, message: 'ENOENT:no such image' },
    ]);
    expect(probeResult('\x1b_Gi=31;OK\x1b\\\x1b[?62;22c')).toBe(true);
    expect(probeResult('\x1b_Gi=31;EINVAL:bad\x1b\\')).toBe(false);
    expect(probeResult('\x1b[?62;22c')).toBe(null);
  });
});

describe('cell size reports', () => {
  it('parses CSI 6;h;w t (reply to CSI 16 t)', () => {
    expect(parseCellSizeReport('\x1b[6;32;16t')).toEqual({ kind: 'cell', cell: { w: 16, h: 32 } });
    expect(parseCsiT('6;0;0')).toBe(null);
  });

  it('parses the mode 2048 in-band resize report', () => {
    expect(parseCellSizeReport('\x1b[48;40;120;1280;1920t')).toEqual({ kind: 'resize', rows: 40, cols: 120, heightPx: 1280, widthPx: 1920, cell: { w: 16, h: 32 } });
    expect(parseCsiT('48;40;120;0;0')).toEqual({ kind: 'resize', rows: 40, cols: 120, heightPx: 0, widthPx: 0, cell: null });
    expect(parseCsiT('48;40;120')).toMatchObject({ kind: 'resize', cell: null });
  });

  it('ignores other CSI t replies and finds reports inside mixed input', () => {
    expect(parseCellSizeReport('\x1b[4;800;1200t')).toBe(null);
    expect(parseCellSizeReport('\x1b[6;a;bt')).toBe(null);
    expect(findCellSizeReports('k\x1b[6;34;17t\x1b[A\x1b[48;10;20;340;170t')).toEqual([
      { kind: 'cell', cell: { w: 17, h: 34 } },
      { kind: 'resize', rows: 10, cols: 20, heightPx: 340, widthPx: 170, cell: { w: 8.5, h: 34 } },
    ]);
  });
});

describe('colours', () => {
  it('maps palette SGR fragments to RGB', () => {
    const fb = { r: 1, g: 2, b: 3 };
    expect(sgrToRgb('38;5;81', fb)).toEqual({ r: 95, g: 215, b: 255 });
    expect(sgrToRgb('38;5;244', fb)).toEqual({ r: 128, g: 128, b: 128 });
    expect(sgrToRgb('38;2;10;20;30', fb)).toEqual({ r: 10, g: 20, b: 30 });
    expect(sgrToRgb('31', fb)).toEqual(xterm256(1));
    expect(sgrToRgb(null, fb)).toEqual(fb);
  });
});

// ---------------------------------------------------------------------------
// SpriteLayer diffing
// ---------------------------------------------------------------------------

const STROKES: Record<string, SpriteNode['stroke']> = { A: { r: 255, g: 0, b: 0, a: 1 }, B: { r: 0, g: 255, b: 0, a: 1 }, C: { r: 0, g: 0, b: 255, a: 1 }, D: { r: 255, g: 255, b: 0, a: 1 } };

function graph(boxes: Box[], edgeList: [string, string][], ox = 0, oy = 0): SpriteFrame {
  const map = new Map(boxes.map((b) => [b.id, b]));
  const edges: LEdge[] = edgeList.map(([from, to]) => ({ id: `${from}>${to}`, from, to, port: 'next', loop: false }));
  const routes = routeEdges(edges, map);
  const nodes: SpriteNode[] = boxes.map((b) => ({ id: b.id, type: 'agent', x: b.x, y: b.y, w: b.w, h: b.h, stroke: STROKES[b.id] ?? STROKES.A!, fill: null, bold: false }));
  const sEdges: SpriteEdge[] = routes.map((r) => ({ id: r.edge.id, from: r.edge.from, to: r.edge.to, points: r.points, style: r.style, color: { r: 128, g: 128, b: 128, a: 1 }, bold: false, gaps: [] }));
  return { nodes, edges: sEdges, view: { ox, oy, cols: 200, rows: 60 } };
}

const BOXES: Box[] = [
  { id: 'A', x: 2, y: 2, w: 14, h: 4 },
  { id: 'B', x: 28, y: 2, w: 14, h: 4 },
  { id: 'C', x: 56, y: 2, w: 14, h: 4 },
  { id: 'D', x: 56, y: 12, w: 14, h: 4 },
];
const EDGES4: [string, string][] = [['A', 'B'], ['B', 'C'], ['B', 'D'], ['A', 'C']];
const moved = (id: string, dx: number, dy: number) => BOXES.map((b) => (b.id === id ? { ...b, x: b.x + dx, y: b.y + dy } : b));
const sorted = (xs: string[]) => [...xs].sort();

describe('SpriteLayer', () => {
  const cell = { w: 8, h: 16 };

  it('first frame transmits every sprite; an unchanged frame emits nothing', () => {
    const L = new SpriteLayer({ cell });
    const out = L.frame(graph(BOXES, EDGES4));
    expect(sorted(L.stats.rasterNodes)).toEqual(['A', 'B', 'C', 'D']);
    expect(sorted(L.stats.rasterEdges)).toEqual(['A>B', 'A>C', 'B>C', 'B>D']);
    expect(actions(out, 't')).toHaveLength(4); // node images (a=t) then a=p each
    expect(actions(out, 'p')).toHaveLength(4);
    expect(actions(out, 'T')).toHaveLength(4); // edges transmit+place
    expect(out.startsWith('\x1b7')).toBe(true);
    expect(out.endsWith('\x1b8')).toBe(true);
    expect(L.frame(graph(BOXES, EDGES4))).toBe('');
  });

  it('moving one node re-rasterizes exactly the edges whose route changed and only re-places that node', () => {
    const L = new SpriteLayer({ cell });
    const before = graph(BOXES, EDGES4);
    const after = graph(moved('B', 0, 3), EDGES4);
    L.frame(before);
    const out = L.frame(after);
    // B's 3 incident edges move with it; A>C detours around B, so its route changes too.
    const shape = (f: SpriteFrame) => new Map(f.edges.map((e) => [e.id, JSON.stringify(e.points)]));
    const changed = [...shape(after)].filter(([id, pts]) => shape(before).get(id) !== pts).map(([id]) => id);
    expect(sorted(changed)).toEqual(['A>B', 'A>C', 'B>C', 'B>D']);
    expect(sorted(L.stats.rasterEdges)).toEqual(sorted(changed));
    expect(L.stats.rasterNodes).toEqual([]);
    expect(L.stats.placed.filter((p) => p.startsWith('node:'))).toEqual(['node:B']);
    expect(actions(out, 'p')).toHaveLength(1);
    expect(actions(out, 't')).toHaveLength(0);
    expect(actions(out, 'T')).toHaveLength(changed.length);
    expect(actions(out, 'd')).toHaveLength(changed.length); // the old edge images
  });

  it('an edge that does not touch the moved node keeps its sprite', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, [['A', 'B'], ['C', 'D']]));
    L.frame(graph(moved('A', 0, 3), [['A', 'B'], ['C', 'D']]));
    expect(L.stats.rasterEdges).toEqual(['A>B']);
  });

  it('scrolling is placement-only', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    const out = L.frame(graph(BOXES, EDGES4, 1, 1));
    expect(L.stats.rasterEdges).toEqual([]);
    expect(L.stats.rasterNodes).toEqual([]);
    expect(L.stats.transmitted).toEqual([]);
    expect(actions(out, 'p')).toHaveLength(8);
  });

  it('clips sprites at the viewport with a source rectangle and hides fully off-screen ones', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    const out = L.frame(graph(BOXES, EDGES4, 5, 0));
    const a = actions(out, 'p').find((c) => c.keys.get('c') === '11');
    expect(a).toBeDefined();
    expect(a!.keys.get('x')).toBe(String(3 * 8)); // A (x=2) scrolled by 5: 3 columns cut off
    expect(a!.keys.get('w')).toBe(String(11 * 8));
    const out2 = L.frame(graph(BOXES, EDGES4, 20, 0));
    expect(L.stats.hidden).toContain('node:A');
    expect(actions(out2, 'd').length).toBeGreaterThan(0);
  });

  it('invalidateAll re-transmits everything from cache without re-rasterizing', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    L.invalidateAll();
    const out = L.frame(graph(BOXES, EDGES4));
    expect(L.stats.rasterNodes).toEqual([]);
    expect(L.stats.rasterEdges).toEqual([]);
    expect(sorted(L.stats.transmitted)).toEqual(['edge:A>B', 'edge:A>C', 'edge:B>C', 'edge:B>D', 'node:A', 'node:B', 'node:C', 'node:D']);
    expect(actions(out, 'p')).toHaveLength(4);
    expect(actions(out, 'T')).toHaveLength(4);
  });

  it('a cell size change re-rasterizes at the new size', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    expect(L.setCellSize({ w: 8, h: 16 })).toBe(false);
    expect(L.setCellSize({ w: 16, h: 32 })).toBe(true);
    expect(L.scale).toBe(2);
    const out = L.frame(graph(BOXES, EDGES4));
    expect(sorted(L.stats.rasterNodes)).toEqual(['A', 'B', 'C', 'D']);
    expect(L.stats.rasterEdges).toHaveLength(4);
    expect(actions(out, 't').every((c) => Number(c.keys.get('s')) === 14 * 16)).toBe(true);
  });

  it('emits deletes for removed nodes and edges', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    const f = graph(BOXES, EDGES4); // same routes for the survivors (re-routing would move B's other out-port)
    f.nodes = f.nodes.filter((n) => n.id !== 'D');
    f.edges = f.edges.filter((e) => e.to !== 'D');
    const out = L.frame(f);
    expect(sorted(L.stats.deleted)).toEqual(['edge:B>D', 'node:D']);
    expect(actions(out, 'd')).toHaveLength(2); // D's image (unshared) and the B>D edge image
    expect(L.stats.rasterEdges).toEqual([]);
  });

  it('shares node images by appearance: a status colour seen before is placed, not rasterized', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    const f = graph(BOXES, EDGES4);
    f.nodes[3] = { ...f.nodes[3]!, stroke: STROKES.A! }; // D now looks exactly like A
    const out = L.frame(f);
    expect(L.stats.rasterNodes).toEqual([]);
    expect(L.stats.transmitted).toEqual([]);
    expect(L.stats.placed).toEqual(['node:D']);
    expect(actions(out, 'd')).toHaveLength(1); // D's old image freed
  });

  it('toggle off deletes every image; toggle on transmits again', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    expect(L.toggle()).toBe(false);
    const off = L.frame(graph(BOXES, EDGES4));
    expect(actions(off, 'd')).toHaveLength(8);
    expect(L.frame(graph(BOXES, EDGES4))).toBe('');
    expect(L.toggle()).toBe(true);
    const on = L.frame(graph(BOXES, EDGES4));
    expect(L.stats.rasterNodes).toEqual([]); // payload cache survives
    expect(actions(on, 'T')).toHaveLength(4);
    expect(actions(on, 'p')).toHaveLength(4);
  });

  it('places nodes at z=-1 over edges at z=-2, lighter edges under heavier ones, or below cell backgrounds on request', () => {
    const z = (out: string) => [...new Set(commands(out).filter((c) => c.keys.has('z')).map((c) => c.keys.get('z')))].sort();
    expect(z(new SpriteLayer({ cell }).frame(graph(BOXES, EDGES4)))).toEqual(['-1', '-2']);
    const f = graph(BOXES, EDGES4);
    f.edges.forEach((e, i) => (e.weight = i));
    expect(z(new SpriteLayer({ cell }).frame(f))).toEqual(['-1', '-3', '-4', '-5', '-6']);
    expect(z(new SpriteLayer({ cell, belowBackgrounds: true }).frame(graph(BOXES, EDGES4)))).toEqual(['-1073741825', '-1073741826']);
  });

  it('a zero-row viewport hides every placement but keeps the images', () => {
    const L = new SpriteLayer({ cell });
    L.frame(graph(BOXES, EDGES4));
    const f = graph(BOXES, EDGES4);
    const hide = L.frame({ ...f, view: { ...f.view, rows: 0 } });
    expect(L.stats.hidden).toHaveLength(8);
    expect(commands(hide).every((c) => c.keys.get('d') === 'i' && c.keys.has('p'))).toBe(true);
    const back = L.frame(f);
    expect(L.stats.transmitted).toEqual([]);
    expect(actions(back, 'p')).toHaveLength(8);
  });

  it('an edge whose node is not in the frame still draws (unsnapped)', () => {
    const L = new SpriteLayer({ cell });
    const f = graph(BOXES, EDGES4);
    f.nodes = f.nodes.filter((n) => n.id !== 'D');
    const out = L.frame(f);
    expect(L.stats.rasterEdges).toContain('B>D');
    expect(actions(out, 'T')).toHaveLength(4);
  });
});

const SCENE_GRAPH = graphOfRun({
  run_id: 'r1', repo: '/x', workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
  nodes: [
    { id: 'start', type: 'start', status: 'done', iter: 1, label: 'start' },
    { id: 'impl', type: 'agent', status: 'working', iter: 1, label: 'implement the change', provider: 'claude' },
    { id: 'review', type: 'gate', status: 'not reached', iter: 0, label: 'review' },
  ],
  edges: [
    { id: 'e1', from: 'start', port: 'next', to: 'impl', loop: false, max: null, traversals: 0, on_exhausted: null },
    { id: 'e2', from: 'impl', port: 'done', to: 'review', loop: false, max: null, traversals: 0, on_exhausted: null },
    { id: 'e3', from: 'review', port: 'redo', to: 'impl', loop: true, max: 3, traversals: 1, on_exhausted: 'review' },
  ],
} as Pick<RunSnapshot, 'nodes' | 'edges'>);

describe('scene integration helpers', () => {
  const graph = SCENE_GRAPH;

  const all = { allRoutes: true };
  const spritesOf = (g: typeof graph, view = { ox: 0, oy: 0 }) => {
    const scene = buildScene(g, { cols: 120, rows: 30 });
    const p = palette(true);
    const seen = drawGraph(new Screen(120, 30), g, scene, view, p, 30, { ...all, pixels: true });
    return { p, seen, f: sceneToSprites(g, seen, view, p, { dark: true }, { cols: 120, rows: 30 }) };
  };

  it('sceneToSprites mirrors drawGraph colours, selection and labels', () => {
    const { p, seen, f } = spritesOf({ ...graph, selection: 'review' });
    const rgb = (c: string) => ({ ...sgrToRgb(c, { r: 0, g: 0, b: 0 }), a: 1 });
    expect(f.nodes.map((n) => n.id)).toEqual(['impl', 'review']); // start is a glyph
    const [impl, review] = f.nodes;
    expect(impl).toMatchObject({ stroke: rgb(p.working), fill: null, bold: false }); // at work: the one colour there is
    expect(review).toMatchObject({ stroke: rgb(p.muted), fill: rgb(p.raisedBg), bold: true });
    const edge = (id: string) => f.edges.find((e) => e.id === id)!;
    expect(edge('e1')).toMatchObject({ arrow: false, style: 'solid' }); // the way has no arrow heads
    expect(edge('e3')).toMatchObject({ arrow: true, style: 'solid', bold: true, color: rgb(p.line) }); // travelled, and of the selected step
    const L = new SpriteLayer({ cell: { w: 8, h: 16 } });
    const out = L.frame(f);
    expect(L.stats.rasterEdges).toHaveLength(seen.routes.length);
    expect(out.length).toBeGreaterThan(0);
  });

  it('a line leaves a gap for every label on it', () => {
    let gaps = 0;
    for (const name of TEMPLATE_NAMES) {
      const g = graphOfRun(runOf(generateWorkflow(name, {}) as unknown as Raw));
      const { seen, f } = spritesOf(g);
      for (const l of seen.routes.flatMap(labelParts)) for (const e of f.edges) {
        const on = routeCells(e.points).filter(([x, y]) => y === l.y && x >= l.x && x < l.x + textWidth(l.text));
        if (on.length) expect(e.gaps, `${name}: ${e.id}`).toContainEqual({ x: l.x, y: l.y, w: textWidth(l.text) });
        gaps += on.length ? 1 : 0;
      }
    }
    expect(gaps).toBeGreaterThan(0);
  });

  it('coveredCells lists outline, line and arrow-head cells but not node interiors', () => {
    const scene = buildScene(graph);
    const cov = coveredCells(scene);
    const b = scene.boxes.get('impl')!;
    expect(cov.has(`${b.x},${b.y}`)).toBe(true);
    expect(cov.has(`${b.x + b.w - 1},${b.y + 1}`)).toBe(true);
    expect(cov.has(`${b.x + 2},${b.y + 1}`)).toBe(false);
    for (const r of scene.routes) {
      if (r.head.ch) expect(cov.has(`${r.head.x},${r.head.y}`)).toBe(true);
      for (const [x, y] of r.points) expect(cov.has(`${x},${y}`)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Review fixes: fractional cells, oversized edges, cell-size re-render
// ---------------------------------------------------------------------------

describe('shapes and lines in pixels (3b.4)', () => {
  it('lines end on the outline: no arrow floats before a card or runs into it', () => {
    for (const cell of [{ w: 8, h: 16 }, { w: 16, h: 32 }, { w: 9, h: 21 }]) for (const to of ['agent', 'shell', 'gate', 'wait'])
      for (const loop of [false, true]) {
        const s = pixelScale(cell.h);
        const size = boxSize({ type: to, label: to });
        const a: SpriteNode = { id: 'a', type: loop ? 'agent' : 'gate', x: 2, y: 2, w: 16, h: 4, stroke: WHITE, fill: null, bold: false };
        const b: SpriteNode = { ...a, id: 'b', type: to, ...size, x: 30, y: 2 };
        const row = 1;
        const points: [number, number][] = loop ? [[8, 6], [8, 9], [32, 9], [32, 2 + size.h]] : [[18, 4], [24, 4], [24, 2 + row], [29, 2 + row]];
        const L = new SpriteLayer({ cell });
        const specs: { x: number; y: number; spec: () => { path: { x: number; y: number }[] } }[] = [];
        const orig = (L as unknown as { edgeLayout: (...x: unknown[]) => (typeof specs)[0] }).edgeLayout.bind(L);
        (L as unknown as { edgeLayout: unknown }).edgeLayout = (...x: unknown[]) => { const g = orig(...x); specs.push(g); return g; };
        const out = L.frame({ nodes: [a, b], edges: [{ id: 'e', from: 'a', to: 'b', points, style: 'solid', color: WHITE, bold: false, gaps: [] }], view: { ox: 0, oy: 0, cols: 80, rows: 30 } });
        expect(out).not.toBe('');
        const g = specs[0]!;
        const path = g.spec().path.map((p) => ({ x: p.x + g.x * cell.w, y: p.y + g.y * cell.h }));
        const dist = (n: SpriteNode, p: { x: number; y: number }) => sdOutline(outlinePx(n, cell), p.x - n.x * cell.w, p.y - n.y * cell.h);
        const what = `${to}${loop ? ' loop' : ''} ${cell.w}x${cell.h}`;
        expect(Math.abs(dist(a, path[0]!)), `${what}: starts on its source`).toBeLessThan(0.1);
        const tip = dist(b, path.at(-1)!);
        expect(tip, `${what}: floats`).toBeLessThanOrEqual(0.7 * s);
        expect(tip, `${what}: penetrates`).toBeGreaterThan(0.2 * s);
      }
  });

  it('the one fill is that of the selected card, and its text stays readable on it in any theme', () => {
    const themes = [
      { dark: true, fg: { r: 220, g: 220, b: 220 }, bg: { r: 20, g: 20, b: 24 } },
      { dark: true, fg: { r: 131, g: 148, b: 150 }, bg: { r: 0, g: 43, b: 54 } }, // Solarized dark: little contrast to spare
      { dark: false, fg: { r: 40, g: 40, b: 40 }, bg: { r: 255, g: 255, b: 255 } },
      { dark: false, fg: { r: 101, g: 123, b: 131 }, bg: { r: 253, g: 246, b: 227 } },
    ];
    const g = { ...SCENE_GRAPH, selection: 'impl' };
    for (const t of themes) {
      const p = palette(t.dark, t);
      const f = sceneToSprites(g, buildScene(g), { ox: 0, oy: 0 }, p, t, { cols: 120, rows: 30 });
      expect(f.nodes.filter((n) => n.fill).map((n) => n.id)).toEqual(['impl']);
      const fill = f.nodes.find((n) => n.fill)!.fill!;
      for (const ink of [p.fg, p.muted, p.dim, p.working, p.needs, p.error, p.ok]) expect(contrast(sgrToRgb(ink, WHITE), fill), `${ink} in ${JSON.stringify(t)}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fill, t.bg)).toBeLessThan(2.5); // a shade, not a block of colour
    }
  });

  it('REX_WF_PIXELS: 1 and 0 decide; auto stays in cells until a person has signed the picture off', () => {
    expect(['1', '0', 'auto', '', 'yes', undefined].map((v) => pixelMode({ REX_WF_PIXELS: v }))).toEqual(['1', '0', 'auto', 'auto', 'auto', 'auto']);
    const rexApp = { kitty: true, cell: { w: 16, h: 32 }, bg: { r: 0, g: 0, b: 0 } };
    expect(startsInPixels('1', rexApp)).toBe(true);
    expect(startsInPixels('1', { ...rexApp, kitty: false })).toBe(false);
    expect(startsInPixels('0', rexApp, true)).toBe(false);
    expect(PIXELS_SIGNED_OFF).toBe(false);
    expect(startsInPixels('auto', rexApp)).toBe(false);
    // Once signed off, only a terminal that answered everything we asked.
    expect(startsInPixels('auto', rexApp, true)).toBe(true);
    for (const miss of [{ kitty: false }, { cell: null }, { bg: null }]) expect(startsInPixels('auto', { ...rexApp, ...miss }, true)).toBe(false);
  });

  it('another theme redraws the cards', () => {
    const g = { ...SCENE_GRAPH, selection: 'impl' };
    const f = (dark: boolean) => sceneToSprites(g, buildScene(g), { ox: 0, oy: 0 }, palette(dark), { dark }, { cols: 80, rows: 20 });
    const L = new SpriteLayer({ cell: { w: 8, h: 16 } });
    L.frame(f(true));
    L.frame(f(false));
    expect([...L.stats.rasterNodes].sort()).toEqual(['impl', 'review']);
  });
});

describe('pixel tier review fixes', () => {
  it('a line runs straight to the outline, also where it turns in its first or last cell', () => {
    let turns = 0;
    for (const name of TEMPLATE_NAMES) for (const cols of [80, 213]) for (const cell of [{ w: 8, h: 16 }, { w: 10, h: 21 }]) {
      const g = graphOf(generateWorkflow(name, {}) as unknown as Raw);
      const f = sceneToSprites(g, buildScene(g, { cols }), { ox: 0, oy: 0 }, palette(true), { dark: true }, { cols: 400, rows: 100 });
      const L = new SpriteLayer({ enabled: true, cell }) as any;
      const by = new Map(f.nodes.map((n) => [n.id, n]));
      for (const e of f.edges) {
        if (e.points[0]![0] === e.points[1]?.[0]) turns++; // down at once, right of its step
        const path = L.edgeLayout(e, by.get(e.from), by.get(e.to)).spec().path as { x: number; y: number }[];
        path.slice(1).forEach((q, i) => {
          const [dx, dy] = [Math.abs(q.x - path[i]!.x), Math.abs(q.y - path[i]!.y)];
          if (Math.hypot(dx, dy) > 6) expect(Math.min(dx, dy), `${name} at ${cols}: ${e.id}`).toBeLessThan(0.01); // else part of a round corner
        });
      }
    }
    expect(turns).toBeGreaterThan(0);
  });

  it('the SpriteLayer constructor rounds a fractional cell size (Kitty needs whole pixels)', () => {
    const L = new SpriteLayer({ cell: { w: 16.125, h: 32.4 } });
    expect(L.cellSize).toEqual({ w: 16, h: 32 });
    const out = L.frame(graph(BOXES, EDGES4));
    for (const c of [...actions(out, 't'), ...actions(out, 'T')]) {
      expect(c.keys.get('s')).toMatch(/^\d+$/);
      expect(c.keys.get('v')).toMatch(/^\d+$/);
    }
    expect(new SpriteLayer({ cell: { w: 0, h: 0 } }).cellSize).toEqual({ w: 16, h: 32 });
  });

  /** start → far: the forward edge spans ~600 scene columns. */
  const far = graphOfRun({
    run_id: 'r1', repo: '/x', workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
    nodes: [
      { id: 'a', type: 'agent', status: 'working', iter: 1, label: 'a', ui: { x: 16, y: 40 } },
      { id: 'b', type: 'agent', status: 'working', iter: 1, label: 'b', ui: { x: 8 * 620, y: 40 } },
      { id: 'c', type: 'agent', status: 'working', iter: 1, label: 'c', ui: { x: 8 * 640, y: 40 } },
    ],
    edges: [
      { id: 'long', from: 'a', port: 'done', to: 'b', loop: false, max: null, traversals: 0, on_exhausted: null },
      { id: 'short', from: 'b', port: 'done', to: 'c', loop: false, max: null, traversals: 0, on_exhausted: null },
    ],
    holds: [], overrides: [], paused: false, generation: 1,
  } as RunSnapshot);

  it('an edge wider than MAX_SPRITE_PX is never sent as a sprite; it stays cell glyphs', () => {
    const cell = { w: 20, h: 40 };
    const scene = buildScene(far);
    const p = palette(true);
    expect(oversizedEdges(scene, cell)).toEqual(new Set(['long']));
    expect(oversizedEdges(scene, { w: 4, h: 8 })).toEqual(new Set()); // small enough at a small cell
    const L = new SpriteLayer({ cell });
    const f = sceneToSprites(far, scene, { ox: 0, oy: 0 }, p, { dark: true }, { cols: 1000, rows: 40 });
    const out = L.frame(f);
    expect(L.stats.rasterEdges).toEqual(['short']);
    for (const c of [...actions(out, 't'), ...actions(out, 'T')]) expect(Number(c.keys.get('s'))).toBeLessThanOrEqual(MAX_SPRITE_PX);
    // coveredCells leaves the long edge's line to the cells renderer...
    const route = scene.routes.find((r) => r.edge.id === 'long')!;
    const [x0, y0] = route.points[0]!;
    expect(coveredCells(scene).has(`${x0 + 3},${y0}`)).toBe(true);
    expect(coveredCells(scene, new Set(['long'])).has(`${x0 + 3},${y0}`)).toBe(false);
    // ...and drawGraph draws its glyphs (and arrow head) in pixel mode, but not the sprite-drawn ones.
    const draw = (glyphEdges?: Set<string>) => {
      const scr = new Screen(700, 20);
      drawGraph(scr, far, scene, { ox: 0, oy: 0 }, p, 20, { pixels: true, glyphEdges });
      return scr.dump().split('\n');
    };
    const row = (lines: string[]) => lines[y0]!;
    expect(row(draw())[x0 + 3]).toBe(' ');
    expect(row(draw(new Set(['long'])))[x0 + 3]).toBe('─');
    expect(row(draw(new Set(['long'])))[route.head.x]).toBe(route.head.ch);
    const short = scene.routes.find((r) => r.edge.id === 'short')!;
    expect(row(draw(new Set(['long'])))[short.points[0]![0] + 1]).toBe(' ');
  });

  it('PixelTier takes nothing from a terminal that is gone by the time it answers', async () => {
    const theme = { fg: null, bg: null, dark: true };
    const terminal = () => {
      let answer!: (g: object) => void;
      const term = Object.assign(new EventEmitter(), { probeGraphics: () => new Promise((r) => (answer = r)) }) as unknown as Term;
      return { term, answer: (kitty: boolean) => answer({ kitty, cell: { w: 10, h: 20 } }) };
    };
    const px = new PixelTier();
    const [first, second] = [terminal(), terminal()];
    const early = px.init(first.term, theme);
    px.close();
    first.answer(true);
    await early;
    expect(px.toggle()).toContain('unavailable'); // no terminal, no pixels
    const [a, b] = [px.init(first.term, theme), px.init(second.term, theme)];
    second.answer(false);
    await b;
    first.answer(true);
    await a;
    expect(px.toggle()).toContain('unavailable'); // the one that is there has none
    expect(px.on).toBe(false);
  });

  it('PixelTier re-renders after a cell-size change, once, and not when a resize render already drew it', async () => {
    const prev = process.env.REX_WF_PIXELS;
    process.env.REX_WF_PIXELS = '1';
    try {
      const term = Object.assign(new EventEmitter(), { probeGraphics: async () => ({ kitty: true, cell: { w: 16.125, h: 32 } }) }) as unknown as Term;
      const px = new PixelTier();
      let renders = 0;
      await px.init(term, { fg: null, bg: null, dark: true }, () => renders++);
      const settle = () => new Promise((r) => setImmediate(r));
      term.emit('cellsize', { w: 16, h: 32 }); // same size (rounded): nothing to do
      await settle();
      expect(renders).toBe(0);
      term.emit('cellsize', { w: 20, h: 40 }); // CSI 6 reply after a font-size change
      await settle();
      expect(renders).toBe(1);
      term.emit('cellsize', { w: 24, h: 48 }); // mode 2048: the resize handler renders right away
      px.frame(null, null, { ox: 0, oy: 0 }, palette(true), { cols: 80, rows: 24 }, false);
      await settle();
      expect(renders).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.REX_WF_PIXELS;
      else process.env.REX_WF_PIXELS = prev;
    }
  });
});

describe('the calm graph in pixels', () => {
  const frameOf = (wf: Raw, cols: number, rows = 60) => {
    const g = graphOf(wf);
    const scene = buildScene(g, { cols, rows });
    const view = { ox: 0, oy: 0, selected: null };
    clampView(view, scene, cols, rows, g);
    const seen = drawGraph(new Screen(cols + 2, rows + 2), g, scene, view, palette(true), rows, { allRoutes: true, area: { x: 0, y: 0, w: cols, h: rows } });
    return { seen, f: sceneToSprites(g, seen, view, palette(true), { dark: true }, { cols, rows }) };
  };
  const pathOf = (f: SpriteFrame, e: SpriteEdge, cell: { w: number; h: number }) => {
    const by = new Map(f.nodes.map((n) => [n.id, n]));
    const l = (new SpriteLayer({ enabled: true, cell }) as any).edgeLayout(e, by.get(e.from), by.get(e.to));
    return (l.spec().path as { x: number; y: number }[]).map((p) => ({ x: p.x + l.x * cell.w, y: p.y + l.y * cell.h }));
  };

  it.each([2, 3, 4])('every arrow points the way that its glyph does, onto the side of the card where it ends (%i coders)', (n) => {
    const { f, seen } = frameOf(generateWorkflow('gated', { coders: Array.from({ length: n }, () => 'claude') } as never) as unknown as Raw, 180);
    const heads = new Set<string>();
    for (const cell of [{ w: 8, h: 16 }, { w: 10, h: 21 }]) for (const e of f.edges.filter((x) => x.head)) {
      const path = pathOf(f, e, cell);
      const tip = path.at(-1)!;
      // The last straight piece: a corner before it is a few short ones.
      const from = path.findLast((p) => Math.hypot(p.x - tip.x, p.y - tip.y) > 1.5)!;
      const [dx, dy] = [tip.x - from.x, tip.y - from.y];
      const way = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? '▸' : '◂') : dy > 0 ? '▾' : '▴';
      expect(way, `${e.id} at ${cell.w}x${cell.h}`).toBe(e.head);
      heads.add(e.head!);
      const b = f.nodes.find((x) => x.id === e.to);
      // A lane to a whole stage ends at its frame, which is drawn in cells.
      if (!b || edgesOf(seen.routes.find((r) => r.edge.id === e.id)!).length > 1) continue;
      const [x, y] = [tip.x / cell.w, tip.y / cell.h];
      const near = { '▸': x - b.x, '◂': b.x + b.w - x, '▾': y - b.y, '▴': b.y + b.h - y }[e.head!]!;
      expect(Math.abs(near), `${e.id} ends at its card`).toBeLessThan(1);
    }
    expect([...heads].sort()).toEqual(expect.arrayContaining(n === 3 ? ['▴', '▾', '◂'] : ['▴', '▾']));
  });

  it('a rail of one cell goes all the way across it', () => {
    const { f } = frameOf(generateWorkflow('gated', {}) as unknown as Raw, 180);
    const e = f.edges.find((x) => x.id.startsWith('report.out'))!;
    expect(new Set(e.points.map(String)).size).toBe(1);
    const cell = { w: 10, h: 20 };
    const path = pathOf(f, e, cell);
    expect([path[0]!.x, path.at(-1)!.x]).toEqual([e.points[0]![0] * cell.w, (e.points[0]![0] + 1) * cell.w]);
    expect(path[0]!.y).toBe(path.at(-1)!.y);
    const L = new SpriteLayer({ cell });
    L.frame(f);
    expect(L.stats.placed.some((id) => id.includes('report.out'))).toBe(true);
  });
});
