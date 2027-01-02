/**
 * Following one shell iteration from the files of its run: the end of `shell.log` as plain text, and how
 * the command is doing. Read-only and without the daemon, so watching a command can never affect it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { RunEvent } from '../schema/events.ts';
import { readEvents } from './eventLog.ts';
import { pidAlive } from './fsutil.ts';
import { ITER_FILES, type RunPaths } from './paths.ts';
import { openChecked, realDir } from './runFiles.ts';
import { readShellExit } from './shellRunner.ts';

/** How much of a log is held: its end. */
export const LOG_TAIL_BYTES = 1024 * 1024;
export const LOG_TAIL_LINES = 5000;
/** A line longer than this (a progress bar without newlines, binary output) keeps only its end. */
const MAX_LINE = 16 * 1024;

const OSC_ETC = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)?/g;
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?/g;
const ESC = /\x1b[ -/]*[0-~]?/g;
/** What is left that must never reach a terminal: controls, and marks that reorder the text after them. */
const UNSAFE = /[\x00-\x1f\x7f-\x9f]|\p{Bidi_Control}/gu;

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** The characters of `s` as they are seen: an emoji of several parts is one, and so is a letter with its accents. */
export function* graphemes(s: string): Generator<string> {
  for (const { segment } of SEGMENTER.segment(s)) yield segment;
}

/** Each `\b` takes the character before it along. */
function backspaced(s: string): string {
  const kept: string[] = [];
  for (const c of graphemes(s)) {
    if (c === '\b') kept.pop();
    else kept.push(c);
  }
  return kept.join('');
}

/** One line of terminal output as plain text; a `\r` overwrites what was before it. */
export function plainLine(raw: string): string {
  let s = raw.replace(OSC_ETC, '').replace(CSI, '').replace(ESC, '').replace(/\r+$/, '');
  s = s.slice(s.lastIndexOf('\r') + 1);
  if (s.includes('\b')) s = backspaced(s);
  if (s.includes('\t')) s = s.split('\t').reduce((a, b) => a + ' '.repeat(8 - (a.length % 8)) + b);
  return s.replace(UNSAFE, '');
}

/** The end of a growing file, line by line. */
export class LogTail {
  readonly file: string;
  /** Plain text; the last one may still be growing. */
  lines: string[] = [];
  /** Absolute number of `lines[0]` among the lines read so far. */
  first = 0;
  /** The start of the log is not held. */
  cut = false;
  exists = false;
  /** Why the file is not read now, though there is something in its place. What was read of it before stays. */
  refused: string | null = null;
  private readonly root: (() => string | null) | null;
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private offset = 0;
  private ino = 0;
  private rest = '';
  /** UTF-8 size of each held line with its newline, and of all of them. */
  private sizes: number[] = [];
  private held = 0;
  private decoder = new StringDecoder('utf8');

  /** `root`: the real folder that the file has to be in, asked each time. */
  constructor(file: string, o: { root?: () => string | null; maxBytes?: number; maxLines?: number } = {}) {
    this.file = file;
    this.root = o.root ?? null;
    this.maxBytes = o.maxBytes ?? LOG_TAIL_BYTES;
    this.maxLines = o.maxLines ?? LOG_TAIL_LINES;
  }

  /** Read what was added since the last call; true when anything changed. */
  poll(): boolean {
    const at = openChecked(this.file, this.root?.());
    const was = this.refused;
    this.refused = at.status === 'denied' ? at.why : null;
    if (at.status !== 'ok') return was !== this.refused; // not created yet, gone, or not to be read: keep what was read
    const { fd } = at;
    try {
      const st = fs.fstatSync(fd);
      let changed = !this.exists || was !== null;
      this.exists = true;
      if (st.ino !== this.ino || st.size < this.offset) {
        if (this.offset) changed = true;
        this.restart(0);
        this.cut = false;
        this.ino = st.ino;
      }
      if (st.size === this.offset) return changed;
      const jump = st.size - this.offset > this.maxBytes;
      if (jump) {
        this.first += this.lines.length;
        this.restart(st.size - this.maxBytes);
        this.cut = true;
      }
      const buf = Buffer.alloc(st.size - this.offset);
      const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += n;
      let text = this.decoder.write(buf.subarray(0, n));
      // The first line after a jump is almost certainly half a line: dropped, unless it is all there is.
      if (jump) text = text.slice(text.indexOf('\n') + 1) || text;
      this.add(text);
      return true;
    } finally {
      fs.closeSync(fd);
    }
  }

  private restart(offset: number): void {
    this.offset = offset;
    this.lines = [];
    this.sizes = [];
    this.held = 0;
    this.rest = '';
    this.decoder = new StringDecoder('utf8');
  }

  private add(text: string): void {
    if (this.rest) {
      this.lines.pop(); // the unfinished line: added again below, longer
      this.held -= this.sizes.pop()!;
    }
    const parts = (this.rest + text).split('\n');
    this.rest = parts.pop()!.slice(-MAX_LINE);
    for (const l of this.rest ? [...parts, this.rest] : parts) {
      const line = plainLine(l.slice(-MAX_LINE));
      const size = Buffer.byteLength(line) + 1;
      this.lines.push(line);
      this.sizes.push(size);
      this.held += size;
    }
    let over = 0;
    while (this.lines.length - over > this.maxLines || (this.held > this.maxBytes && this.lines.length - over > 1)) this.held -= this.sizes[over++]!;
    if (over > 0) {
      this.lines.splice(0, over);
      this.sizes.splice(0, over);
      this.first += over;
      this.cut = true;
    }
  }
}

export interface ShellProgress {
  state: 'waiting' | 'running' | 'ok' | 'failed' | 'stopped';
  /** In words: "running", "exit 0", "timed out", … */
  text: string;
  started_at: string | null;
  finished_at: string | null;
}

/** How iteration `iter` of shell node `node` is doing. A later iteration (Retry, a loop) never changes which one this is about. */
export function shellProgress(events: readonly RunEvent[], iterDir: string, node: string, iter: number): ShellProgress {
  let started: { at: string; pid: number } | undefined;
  let done: { at: string; exit_code: number | null; timed_out: boolean } | undefined;
  /** Why the engine let go of this iteration, if it did. */
  let left: { at: string; why: string } | undefined;
  for (const e of events) {
    if (e.t === 'run_stopped' || e.t === 'run_ended') left ??= { at: e.at, why: e.t === 'run_stopped' ? 'the run was stopped' : 'the run ended' };
    else if (e.t === 'shell_started' && e.node === node && e.iter === iter) started = e;
    else if (e.t === 'shell_done' && e.node === node && e.iter === iter) done = e;
    else if (e.t === 'node_cancelled' && e.node === node && e.iter === iter) left ??= { at: e.at, why: 'cancelled' };
    else if (e.t === 'node_completed' && e.node === node && e.iter === iter && e.manual) left ??= { at: e.at, why: 'completed by hand' };
    else if (e.t === 'node_activated' && e.node === node && e.iter > iter) left ??= { at: e.at, why: `iter ${e.iter} replaced it` };
  }
  const started_at = started?.at ?? null;
  const exit = done ? { exitCode: done.exit_code, timedOut: done.timed_out } : started ? readShellExit(iterDir) : null;
  if (exit) {
    const when = { started_at, finished_at: done?.at ?? mtime(path.join(iterDir, ITER_FILES.shellExit)) };
    if (exit.timedOut) return { state: 'failed', text: 'timed out', ...when };
    if (exit.exitCode === null) return { state: 'failed', text: 'killed, no exit code', ...when };
    return { state: exit.exitCode === 0 ? 'ok' : 'failed', text: `exit ${exit.exitCode}`, ...when };
  }
  if (!started) return left ? { state: 'stopped', text: `never started: ${left.why}`, started_at, finished_at: left.at } : { state: 'waiting', text: 'starting', started_at, finished_at: null };
  // Stopping a run never kills its commands: a live process is running, whatever became of the run.
  if (pidAlive(started.pid)) return { state: 'running', text: left ? `running (${left.why})` : 'running', started_at, finished_at: null };
  if (left) return { state: 'stopped', text: `killed: ${left.why}`, started_at, finished_at: left.at };
  return { state: 'failed', text: 'ended, no exit code', started_at, finished_at: mtime(path.join(iterDir, ITER_FILES.shellLog)) };
}

function mtime(file: string): string | null {
  try {
    return fs.lstatSync(file).mtime.toISOString();
  } catch {
    return null;
  }
}

/** One shell iteration being watched: `poll()` reads what is new on disk. */
export class ShellWatch {
  readonly node: string;
  readonly iter: number;
  readonly tail: LogTail;
  progress: ShellProgress = { state: 'waiting', text: 'starting', started_at: null, finished_at: null };
  /** The engine's own: no step is given its folder, and only the daemon writes it. All that is below `iterDir` a step can replace (`readShellExit`, `LogTail`). */
  private readonly eventsFile: string;
  private readonly iterDir: string;
  private events: RunEvent[] = [];
  private eventsSize = -1;

  constructor(paths: RunPaths, node: string, iter: number) {
    this.node = node;
    this.iter = iter;
    this.eventsFile = paths.eventsFile;
    this.iterDir = paths.iterDir(node, iter);
    this.tail = new LogTail(path.join(this.iterDir, ITER_FILES.shellLog), { root: () => realDir(paths.runDir) });
  }

  /** True when the log or the state changed. */
  poll(): boolean {
    const was = JSON.stringify(this.progress);
    // State first: once it says finished, everything the command wrote is in the log read below.
    try {
      const { size } = fs.lstatSync(this.eventsFile);
      if (size !== this.eventsSize) {
        this.events = readEvents(this.eventsFile);
        this.eventsSize = size;
      }
      this.progress = shellProgress(this.events, this.iterDir, this.node, this.iter);
    } catch {
      // the run folder is being written, or was removed: keep the last answer
    }
    return this.tail.poll() || was !== JSON.stringify(this.progress);
  }
}
