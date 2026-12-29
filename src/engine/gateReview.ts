/**
 * What a gate shows for review, and whether that is still what is there. Everything in the folder of a run can be changed
 * by its steps, so what somebody approves is told by its digest: only the very diff that was made for a gate counts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DiffStatus } from '../schema/ipc.ts';
import { exists, writeFileAtomic, writeJsonAtomic } from './fsutil.ts';
import { openChecked, readText, refusalOf } from './runFiles.ts';

/** The commit whose diff the gate shows. Not there when there is no such diff. */
export const GATE_SHA_FILE = '.gate-sha';
/** All of what the gate shows (`GateReview`). Runs from before protocol 5 have only the file above. */
export const GATE_REVIEW_FILE = '.gate-review.json';

const Sha = z.string().regex(/^[0-9a-f]{40,64}$/);
const Diff = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), base_sha: Sha, head_sha: Sha, file: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().nonnegative(), empty: z.boolean() }),
  z.strictObject({ status: z.literal('failed'), base_sha: z.string(), head_sha: Sha, error: z.string() }),
]);
const Review = z.strictObject({
  sha: Sha.nullable(),
  /** Null: not known, and neither is whether there is a diff (from before protocol 5). */
  base_sha: z.string().nullable(),
  /** How often it was made: what was read of an earlier one is not consent to this one, even where both say the same. */
  revision: z.number().int().nonnegative(),
  diff: Diff.nullable(),
});

/** What a gate was opened on. */
export type GateReview = z.infer<typeof Review>;

/** The review in the folder of an iteration of a gate, whose diff is in `diffFile`. Null: there is none, or nothing that this engine wrote: then it is to be made. */
export function loadReview(iterDir: string, root: string | null, diffFile: string): GateReview | null {
  try {
    if (!exists(path.join(iterDir, GATE_REVIEW_FILE))) {
      const sha = readText(path.join(iterDir, GATE_SHA_FILE), root, 200).trim();
      return { sha: sha === 'none' ? null : Sha.parse(sha), base_sha: null, revision: 0, diff: null };
    }
    const r = Review.parse(JSON.parse(readText(path.join(iterDir, GATE_REVIEW_FILE), root, 64 * 1024)));
    const d = r.diff;
    const fits = !d || (d.head_sha === r.sha && d.base_sha === r.base_sha && (d.status === 'failed' || (d.file === diffFile && d.empty === (d.size === 0))));
    return fits ? r : null;
  } catch {
    return null;
  }
}

export function saveReview(iterDir: string, review: GateReview): void {
  writeJsonAtomic(path.join(iterDir, GATE_REVIEW_FILE), review); // first: alone, the other one stands for a gate that an older engine opened
  if (review.diff?.status === 'failed') fs.rmSync(path.join(iterDir, GATE_SHA_FILE), { force: true });
  else writeFileAtomic(path.join(iterDir, GATE_SHA_FILE), `${review.sha ?? 'none'}\n`);
}

/** Puts the diff in its file, and says what it is told by from now on. */
export function saveDiff(file: string, diff: string, base_sha: string, head_sha: string): Extract<DiffStatus, { status: 'ok' }> {
  makeRoom(file);
  const bytes = Buffer.from(diff);
  writeFileAtomic(file, bytes);
  return { status: 'ok', base_sha, head_sha, file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length, empty: bytes.length === 0 };
}

/** A folder in the place of a file cannot be written over: it is kept beside it. */
export function makeRoom(file: string): void {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) fs.renameSync(file, `${file}.replaced-${Date.now()}`);
}

/** Why the file of a diff is not, byte for byte, the one that was made; null: it is. Nothing in here is waited for. */
export function diffProblem(d: Extract<DiffStatus, { status: 'ok' }>, root: string | null): string | null {
  const open = openChecked(d.file, root);
  if (open.status !== 'ok') return refusalOf(open);
  try {
    if (fs.fstatSync(open.fd).size !== d.size) return 'its file was changed';
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(1024 * 1024);
    let at = 0;
    for (let n; at <= d.size && (n = fs.readSync(open.fd, buf, 0, buf.length, at)) > 0; at += n) hash.update(buf.subarray(0, n));
    return at === d.size && hash.digest('hex') === d.sha256 ? null : 'its file was changed';
  } catch (e) {
    return `its file cannot be read: ${(e as Error).message}`;
  } finally {
    fs.closeSync(open.fd);
  }
}
