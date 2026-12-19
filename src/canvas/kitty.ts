/**
 * Kitty graphics protocol encoder (M3b). Plain strings only, no I/O. Facts from M0-4/M0-10:
 * `a=q` probe works, `f=32,o=z` zlib RGBA, `z=-1` places under text, `C=1` keeps the cursor still,
 * direct `t=d` transmission in base64 chunks of at most 4096 bytes (`m=1` on all but the last).
 */
import { deflateSync } from 'node:zlib';

export const CHUNK_SIZE = 4096;
const APC = '\x1b_G';
const ST = '\x1b\\';

export type KittyKeys = Record<string, string | number>;

/** One graphics command: `ESC _G <k=v,...> [;payload] ESC \`. */
export function apc(keys: KittyKeys, payload = ''): string {
  const k = Object.entries(keys).map(([key, v]) => `${key}=${v}`).join(',');
  return `${APC}${k}${payload ? `;${payload}` : ''}${ST}`;
}

/** zlib-deflated (or raw) pixel data as base64. */
export function encodePayload(rgba: Uint8Array, compress = true): string {
  return Buffer.from(compress ? deflateSync(rgba) : rgba).toString('base64');
}

/** Split base64 into chunks of at most `size` bytes (a multiple of 4, as the protocol requires). */
export function chunkBase64(b64: string, size = CHUNK_SIZE): string[] {
  if (size % 4 !== 0 || size <= 0) throw new Error(`chunk size ${size} must be a positive multiple of 4`);
  if (!b64) return [''];
  const out: string[] = [];
  for (let i = 0; i < b64.length; i += size) out.push(b64.slice(i, i + size));
  return out;
}

export interface Placement {
  placementId?: number;
  /** Cells to scale the displayed area over (always pass these, so a wrong pixel-size guess still fits the grid). */
  cols?: number;
  rows?: number;
  /** Source rectangle in image pixels (crop for clipping at the viewport edge). */
  srcX?: number;
  srcY?: number;
  srcW?: number;
  srcH?: number;
  /** Pixel offset inside the first cell. */
  offsetX?: number;
  offsetY?: number;
  /** Default -1: under text. */
  z?: number;
  /** Default false (`C=1`): the cursor does not move. */
  moveCursor?: boolean;
}

function placementKeys(p: Placement): KittyKeys {
  const k: KittyKeys = {};
  if (p.placementId != null) k.p = p.placementId;
  if (p.cols != null) k.c = p.cols;
  if (p.rows != null) k.r = p.rows;
  if (p.srcX) k.x = p.srcX;
  if (p.srcY) k.y = p.srcY;
  if (p.srcW != null) k.w = p.srcW;
  if (p.srcH != null) k.h = p.srcH;
  if (p.offsetX) k.X = p.offsetX;
  if (p.offsetY) k.Y = p.offsetY;
  k.z = p.z ?? -1;
  if (!p.moveCursor) k.C = 1;
  return k;
}

export interface TransmitOptions {
  id: number;
  /** Image size in pixels. */
  width: number;
  height: number;
  /** With a placement: `a=T` (transmit and place at the cursor); without: `a=t` (store only). */
  place?: Placement | null;
  /** 2 (default) suppresses all replies, so nothing lands in the input stream. */
  quiet?: 0 | 1 | 2;
  /** Payload is zlib-compressed (`o=z`); default true. */
  compressed?: boolean;
  chunkSize?: number;
}

/** Transmit an already-encoded base64 payload (see encodePayload), chunked with m=1 / m=0. */
export function transmitPayload(b64: string, opts: TransmitOptions): string {
  const q = opts.quiet ?? 2;
  const keys: KittyKeys = { a: opts.place ? 'T' : 't', f: 32, t: 'd' };
  if (opts.compressed ?? true) keys.o = 'z';
  keys.s = opts.width;
  keys.v = opts.height;
  keys.i = opts.id;
  if (opts.place) Object.assign(keys, placementKeys(opts.place));
  if (q) keys.q = q;
  const chunks = chunkBase64(b64, opts.chunkSize ?? CHUNK_SIZE);
  if (chunks.length === 1) return apc(keys, chunks[0]);
  let out = apc({ ...keys, m: 1 }, chunks[0]);
  for (let i = 1; i < chunks.length; i++) {
    const more: KittyKeys = { m: i < chunks.length - 1 ? 1 : 0 };
    if (q) more.q = q;
    out += apc(more, chunks[i]);
  }
  return out;
}

/** Encode (deflate + base64) and transmit straight RGBA pixels. */
export function transmit(rgba: Uint8Array, opts: TransmitOptions): string {
  return transmitPayload(encodePayload(rgba, opts.compressed ?? true), opts);
}

/** Place (or move, when the image id and placement id already exist) an image at the cursor. */
export function place(id: number, p: Placement, quiet: 0 | 1 | 2 = 2): string {
  const keys: KittyKeys = { a: 'p', i: id, ...placementKeys(p) };
  if (quiet) keys.q = quiet;
  return apc(keys);
}

/** Delete an image; `free` (d=I) also releases its data, otherwise (d=i) only its placements go. */
export function deleteImage(id: number, free = true, quiet: 0 | 1 | 2 = 2): string {
  const keys: KittyKeys = { a: 'd', d: free ? 'I' : 'i', i: id };
  if (quiet) keys.q = quiet;
  return apc(keys);
}

/** Delete one placement of an image, keeping the image data for later placements. */
export function deletePlacement(id: number, placementId: number, quiet: 0 | 1 | 2 = 2): string {
  const keys: KittyKeys = { a: 'd', d: 'i', i: id, p: placementId };
  if (quiet) keys.q = quiet;
  return apc(keys);
}

/** Delete every visible placement (d=A also frees the data). */
export function deleteAll(free = true, quiet: 0 | 1 | 2 = 2): string {
  const keys: KittyKeys = { a: 'd', d: free ? 'A' : 'a' };
  if (quiet) keys.q = quiet;
  return apc(keys);
}

export const PROBE_ID = 31;

/**
 * Support probe: a 1x1 RGB query image. A supporting terminal answers `ESC _Gi=<id>;OK ESC \`.
 * With `sentinel`, a DA1 request follows: every terminal answers it, so its reply arriving with
 * no graphics reply before it means "not supported".
 */
export function probe(id = PROBE_ID, sentinel = true): string {
  return apc({ i: id, s: 1, v: 1, a: 'q', t: 'd', f: 24 }, 'AAAA') + (sentinel ? '\x1b[c' : '');
}

export interface KittyReply {
  id: number | null;
  placementId: number | null;
  ok: boolean;
  /** "OK" or the error, e.g. "ENOENT:No such image". */
  message: string;
}

const REPLY_RE = /\x1b_G([^;\x1b]*);([^\x1b]*)\x1b\\/g;

/** Pull every graphics reply out of an input chunk; `rest` is the input with them removed. */
export function parseKittyReplies(input: string): { replies: KittyReply[]; rest: string } {
  const replies: KittyReply[] = [];
  const rest = input.replace(REPLY_RE, (_m, keys: string, message: string) => {
    const kv = new Map(keys.split(',').map((p) => p.split('=') as [string, string]));
    const num = (k: string): number | null => (kv.has(k) && /^\d+$/.test(kv.get(k)!) ? Number(kv.get(k)) : null);
    replies.push({ id: num('i'), placementId: num('p'), ok: message === 'OK', message });
    return '';
  });
  return { replies, rest };
}

/** The probe outcome in an input chunk: true (OK), false (error reply), or null (no reply for `id`). */
export function probeResult(input: string, id = PROBE_ID): boolean | null {
  const r = parseKittyReplies(input).replies.find((x) => x.id === id);
  return r ? r.ok : null;
}
