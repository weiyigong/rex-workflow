/**
 * Copying the answers open agents already gave (`rex-wf replies`, Home's "Combine replies…"). Read-only:
 * the Rex calls it may make are the ones in `ReplyRex`, and none of them writes to a pane.
 *
 * The copies wait in a folder until the launch: one text file each, to trim or delete, and
 * `replies.json`, which says where each came from. `run template:synthesize --replies <folder>` takes them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, readJson, sha256, writeJsonAtomic } from './fsutil.ts';
import { stateDir } from './paths.ts';
import { type Excerpt, lastAnswer } from './lastAnswer.ts';
import { type PaneInfo, type PaneRex, paneAgent, recheckPane } from './panes.ts';
import type { RexClient } from './rexClient.ts';
import { MAX_REPLIES, MAX_REPLY_BYTES, type ReplyInput, inputFile, plainName, size } from './runInputs.ts';
import { LOG_TAIL_BYTES, LOG_TAIL_LINES, plainLine } from './shellLog.ts';

export type ReplyRex = PaneRex & Pick<RexClient, 'capture' | 'screen'>;

/** What one tab holds right now, as plain lines. */
export interface Capture {
  pane: PaneInfo;
  lines: string[];
  captured_at: string;
  cut: string | null;
  /** The part proposed to be kept: the latest answer when it was found; nothing when there is none (`NO_ANSWER`). */
  answer: Excerpt;
}

/** Why a tab's reply cannot be copied now; null when it has answered (or does not say). */
export function notAnswered(p: Pick<PaneInfo, 'state'>): string | null {
  if (p.state === 'working') return 'still working';
  if (p.state === 'blocked') return 'waiting for you: answer it first';
  return null;
}

/** Throws with the reason when the tab is gone, runs no agent, is busy or shows nothing. */
export async function captureReply(rex: ReplyRex, block: string, label?: string): Promise<Capture> {
  const check = async () => {
    const r = await recheckPane(rex, block, { anyHost: true, ...(label ? { label } : {}) });
    if (!r.ok || !r.pane) throw new Error(r.reason ?? `pane ${block} cannot be read`);
    const busy = notAnswered(r.pane);
    if (busy) throw new Error(`"${r.pane.label}" is ${busy}`);
    return r.pane;
  };
  const pane = await check();
  const [screen, text] = await Promise.all([rex.screen(block).catch(() => null), rex.capture(block)]);
  // It may have started on something else meanwhile (that is not a reply), or be another agent by now.
  const now = await check();
  if (now.pid !== pane.pid || now.foreground !== pane.foreground || paneAgent(now) !== paneAgent(pane)) throw new Error(`"${pane.label}" changed while it was copied (another agent, or the same one started again): pick it again`);
  let cut: string | null = null;
  // A full-screen program draws its own scrolling: Rex has only what is on the screen now.
  if (screen === 'alternate') cut = 'this agent is full-screen, so only its visible screen could be copied';
  else if (screen === null) cut = 'Rex did not say whether this is all the tab has';
  const tail = lastBytes(text, LOG_TAIL_BYTES);
  let lines = tail.split('\n').map((l) => plainLine(l).trimEnd());
  if (lines.length > LOG_TAIL_LINES || tail.length < text.length) {
    lines = lines.slice(-LOG_TAIL_LINES);
    cut ??= `only the last ${lines.length.toLocaleString('en-US')} lines were copied`;
  }
  while (lines.length && !lines.at(-1)) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  if (!lines.length) throw new Error(`"${pane.label}" shows nothing to copy`);
  return { pane, lines, captured_at: nowIso(), cut, answer: lastAnswer(lines, pane.provider) };
}

/** At most the last `max` bytes of `s` in UTF-8, starting at a whole character. */
function lastBytes(s: string, max: number): string {
  const bytes = Buffer.from(s);
  if (bytes.length <= max) return s;
  let at = bytes.length - max;
  while ((bytes[at]! & 0xc0) === 0x80) at++;
  return bytes.subarray(at).toString();
}

interface Saved {
  file: string;
  name: string;
  agent: string;
  source: string;
  captured_at: string;
  cut: string | null;
  /** Lines of the whole copy (absent in a folder made before this was kept). */
  lines?: number;
  /** Of the whole copy: another text in the file means it was trimmed. */
  sha256: string;
}

/** Write copies to `dir` (made here; an existing one must be empty). `text`: the part of the copy to keep. */
export function saveReplies(dir: string, replies: readonly { capture: Capture; text?: string }[]): string[] {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const names = new Set<string>();
  const saved = replies.map(({ capture: c, text }, i): Saved => {
    const whole = c.lines.join('\n');
    const own = plainName(c.pane.label) || `tab ${i + 1}`;
    let name = own;
    for (let n = 2; names.has(name); n++) name = `${own} (${n})`;
    names.add(name);
    const file = inputFile(i, name, '.txt');
    fs.writeFileSync(path.join(dir, file), (text ?? whole) + '\n', { mode: 0o600 });
    return { file, name, agent: plainName(paneAgent(c.pane)), source: c.pane.block_id, captured_at: c.captured_at, cut: c.cut, lines: c.lines.length, sha256: sha256(whole) };
  });
  writeJsonAtomic(path.join(dir, 'replies.json'), { version: 1, replies: saved }, 0o600);
  return saved.map((s) => s.file);
}

/** The replies of a folder as run inputs; a deleted text file leaves that reply out. Throws with a reason to fix. */
export function readReplies(dir: string): ReplyInput[] {
  const raw = readSaved(dir);
  const out: ReplyInput[] = [];
  for (const s of raw) {
    const f = path.join(dir, s.file);
    if (!fs.lstatSync(f, { throwIfNoEntry: false })?.isFile()) continue;
    const text = fs.readFileSync(f, 'utf8').split(/\r?\n/).map((l) => plainLine(l).trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
    if (!text) throw new Error(`${s.file} is empty: delete the file to leave that reply out`);
    const digest = sha256(text);
    out.push({ kind: 'reply', name: s.name, file: inputFile(out.length, s.name, '.txt'), bytes: Buffer.byteLength(text), sha256: digest, agent: s.agent, source: s.source, captured_at: s.captured_at, cut: s.cut, trimmed: digest !== s.sha256, ...(typeof s.lines === 'number' ? { lines: { kept: text.split('\n').length, copied: s.lines } } : {}), text });
  }
  if (!out.length) throw new Error(`no replies are left in ${dir}`);
  if (out.length > MAX_REPLIES) throw new Error(`${out.length} replies: at most ${MAX_REPLIES} fit one synthesis`);
  const total = out.reduce((n, x) => n + x.bytes, 0);
  if (total > MAX_REPLY_BYTES) throw new Error(`the replies are ${size(total)} together, and at most ${size(MAX_REPLY_BYTES)} fit one prompt: trim them (${out.map((x) => `${x.name} ${size(x.bytes)}`).join(', ')})`);
  return out;
}

function readSaved(dir: string): Saved[] {
  const file = path.join(dir, 'replies.json');
  let j: { version?: unknown; replies?: unknown } | undefined;
  try {
    j = readJson(file);
  } catch {
    /* said below */
  }
  const str = (s: Record<string, unknown>, k: string) => typeof s[k] === 'string';
  const ok = (s: unknown): s is Saved => !!s && typeof s === 'object' && ['file', 'name', 'agent', 'source', 'captured_at', 'sha256'].every((k) => str(s as Record<string, unknown>, k)) && path.basename((s as Saved).file) === (s as Saved).file;
  if (j?.version !== 1 || !Array.isArray(j.replies) || !j.replies.every(ok)) throw new Error(`${dir} holds no copied replies (make one with rex-wf replies --out <folder> <block>…)`);
  // The names are quoted in the prompt too: plain again, whatever was edited in.
  return j.replies.map((s) => ({ ...s, name: plainName(s.name) || 'tab', agent: plainName(s.agent) || 'agent', captured_at: plainName(s.captured_at), cut: typeof s.cut === 'string' ? plainLine(s.cut.replace(/\s+/g, ' ')).slice(0, 200) : null }));
}

const draftsDir = () => path.join(stateDir(), 'drafts');
const DRAFT_MAX_AGE_MS = 24 * 3600_000;

/** A folder for copies on their way to a launch. Older ones that never got there are removed. */
export function newDraftDir(now = Date.now()): string {
  fs.mkdirSync(draftsDir(), { recursive: true, mode: 0o700 });
  for (const d of fs.readdirSync(draftsDir())) {
    const f = path.join(draftsDir(), d);
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (st && now - st.mtimeMs > DRAFT_MAX_AGE_MS) dropDraft(f); // one that cannot go must not stop this one
  }
  return fs.mkdtempSync(path.join(draftsDir(), 'replies-'));
}

/**
 * Remove a draft once a run holds its copy. A folder the user made is theirs, and stays. Never throws:
 * returns what to warn of when the draft is still there (`newDraftDir` tries again when it is old).
 */
export function dropDraft(dir: string): string | null {
  if (path.dirname(path.resolve(dir)) !== path.resolve(draftsDir())) return null;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return null;
  } catch (e) {
    return `the copied replies in ${dir} could not be removed (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  }
}

/** `84 lines, 3.1 KB` */
export const captureSize = (lines: readonly string[]): string => `${lines.length} line${lines.length === 1 ? '' : 's'}, ${size(Buffer.byteLength(lines.join('\n')))}`;
/** The proposed part of a copy. */
export const answerLines = (c: Pick<Capture, 'lines' | 'answer'>): string[] => c.lines.slice(c.answer.from, c.answer.to + 1);
/** The tab shows an input box and no answer: nothing is proposed. */
export const NO_ANSWER = 'shows no answer above its input box';
/** Said wherever a proposal is shown that could not be cut down to the latest answer. */
export const NOT_FOUND = 'where the last answer starts was not recognised, so everything before it is kept too';
