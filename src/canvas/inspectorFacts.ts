/**
 * What the Step Inspector needs from the files of a run. A frame asks for it and touches no disk: a file is read when it
 * is first asked for, and looked at again only in `refresh`, which the host calls between frames.
 */
import fs from 'node:fs';
import type { RunPaths } from '../engine/paths.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { frozenWorkflowOf } from '../schema/workflow.ts';
import { headOf } from './fileView.ts';
import { type FileFact, NO_FACTS, type RunFacts, type StepDef } from './inspectorModel.ts';
import { checkFile, readChecked, runRoot } from '../engine/runFiles.ts';

/** A diff larger than this is not counted: only its size shows. */
const MAX_DIFF = 2 * 1024 * 1024;
/** The input of the run is in its first event, before the parameters. One that is larger still is not searched. */
export const MAX_FIRST_LINE = 8 * 1024 * 1024;
const CHUNK = 64 * 1024;

const stampOf = (s: fs.Stats) => `${s.ino} ${s.size} ${s.mtimeMs}`;

interface Entry<T> {
  stamp: string | null;
  value: T | null;
  /** The frame that asked for it last. */
  used: number;
}

/** What `read` makes of a file that is in the run, kept until `refresh` finds another one there. */
class Kept<T> {
  private readonly read: (fd: number, s: fs.Stats, file: string) => T;
  private readonly denied: ((why: string) => T) | null;
  private readonly kept = new Map<string, Entry<T>>();

  constructor(read: (fd: number, s: fs.Stats, file: string) => T, denied: ((why: string) => T) | null = null) {
    this.read = read;
    this.denied = denied;
  }

  get size(): number {
    return this.kept.size;
  }

  get(file: string, root: string | null, frame: number): T | null {
    let k = this.kept.get(file);
    if (!k) this.kept.set(file, (k = { ...this.look(file, root, null)!, used: frame }));
    k.used = frame;
    return k.value;
  }

  /** Looks at every file again, and forgets those that the last frame did not ask for. True: something is different. */
  refresh(root: string | null, frame: number): boolean {
    let changed = false;
    for (const [file, k] of this.kept) {
      if (k.used < frame) {
        this.kept.delete(file);
        continue;
      }
      const now = this.look(file, root, k.stamp);
      if (!now) continue;
      Object.assign(k, now);
      changed = true;
    }
    return changed;
  }

  clear(): void {
    this.kept.clear();
  }

  /** Null: it is as `was` says. */
  private look(file: string, root: string | null, was: string | null): Omit<Entry<T>, 'used'> | null {
    const at = checkFile(file, root);
    if (at.status !== 'ok') {
      const stamp = at.status === 'gone' ? 'gone' : at.why;
      return stamp === was ? null : { stamp, value: at.status === 'denied' ? (this.denied?.(at.why) ?? null) : null };
    }
    let stamp: string | null = null;
    try {
      stamp = stampOf(fs.statSync(at.real));
      if (stamp === was) return null;
      return readChecked(at.real, root, (fd, real) => {
        const s = fs.fstatSync(fd);
        return { stamp: (stamp = stampOf(s)), value: this.read(fd, s, real) };
      });
    } catch {
      return { stamp, value: null }; // being replaced, or not ours to read: as if it were not there
    }
  }
}

function countLines(text: string): NonNullable<FileFact['lines']> {
  let [added, removed, inHunk] = [0, 0, false];
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) inHunk = false;
    else if (l.startsWith('@@')) inHunk = true;
    // Outside a hunk `---` and `+++` name the files.
    else if (inHunk && l.startsWith('+')) added++;
    else if (inHunk && l.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** The first line of a file; null while it has no end yet. */
function firstLine(fd: number): string | 'too long' | null {
  const parts: Buffer[] = [];
  for (let at = 0; at < MAX_FIRST_LINE; ) {
    const buf = Buffer.alloc(CHUNK);
    const n = fs.readSync(fd, buf, 0, CHUNK, at);
    if (!n) return null;
    const end = buf.subarray(0, n).indexOf(10);
    parts.push(buf.subarray(0, end < 0 ? n : end));
    if (end >= 0) return Buffer.concat(parts).toString('utf8');
    at += n;
  }
  return 'too long';
}

/** The first event of a run holds what it was started with. Null: it is not written yet. */
function paramsOf(fd: number): Record<string, string> | null {
  const line = firstLine(fd);
  if (line === null) return null;
  try {
    const { params } = JSON.parse(line) as { params?: unknown };
    return params && typeof params === 'object' ? (params as Record<string, string>) : {};
  } catch {
    return {}; // too long, or not an event: it stays so
  }
}

/** The steps of the workflow as `createRun` froze it, beside its agents and the scripts that it names. */
function stepsOf(fd: number): Map<string, StepDef> {
  const { nodes = [] } = frozenWorkflowOf(JSON.parse(fs.readFileSync(fd, 'utf8'))) as { nodes?: ({ id: string } & StepDef)[] };
  return new Map(nodes.map((n) => [n.id, n]));
}

export class FactReader {
  private readonly files = new Kept<FileFact>(
    (fd, s, file) => ({ size: s.size, lines: /\.(patch|diff)$/.test(file) && s.size <= MAX_DIFF ? countLines(fs.readFileSync(fd, 'utf8')) : null }),
    (denied) => ({ size: 0, lines: null, denied }),
  );
  private readonly steps = new Kept(stepsOf);
  private readonly texts = new Kept((fd) => headOf(fd, { maxBytes: 64 * 1024 }).lines.join('\n'));
  /** `params`: undefined until the first event is written. `stamp`: of the event log when it was looked at for them. */
  private run: { id: string; root: string | null; paths: RunPaths | null; find: () => string | null; params?: Record<string, string>; stamp: string | null } | null = null;
  private frame = 0;

  /** How many files it knows. */
  get size(): number {
    return this.files.size + this.steps.size + this.texts.size;
  }

  /** A frame begins: what it does not ask for is forgotten by the next `refresh`. */
  begin(): void {
    this.frame++;
  }

  /** What is known of `run`. `bare`: a sample, which has only the files that its steps name. */
  of(run: RunSnapshot, bare = false): RunFacts {
    this.open(run, bare);
    const { root, paths, params } = this.run!;
    const file = (f: string) => this.files.get(f, root, this.frame);
    if (!paths) return { ...NO_FACTS, file };
    const summary = file(paths.summaryFile);
    return {
      step: (step) => this.steps.get(paths.frozenWorkflow, root, this.frame)?.get(step),
      params: params ?? {},
      file,
      summary: summary && !summary.denied ? paths.summaryFile : null,
    };
  }

  /** The start of a file of the run that `of` was last asked about. */
  text(file: string): string | null {
    return this.texts.get(file, this.run?.root ?? null, this.frame);
  }

  /** Look at the files again. True: what they say is different now. */
  refresh(): boolean {
    const { run } = this;
    if (!run) return false;
    run.root ??= run.find();
    return [this.files.refresh(run.root, this.frame), this.steps.refresh(run.root, this.frame), this.texts.refresh(run.root, this.frame), this.readParams()].includes(true);
  }

  private open(run: RunSnapshot, bare: boolean): void {
    const id = JSON.stringify([run.repo, run.run_id, run.started_at, bare]);
    if (this.run?.id === id) return;
    for (const k of [this.files, this.steps, this.texts]) k.clear();
    // Without both of them a path is that of no run, or of something else.
    const named = [run.repo, run.run_id].every((x: unknown) => typeof x === 'string' && x !== '');
    let paths: RunPaths | null = null;
    try {
      if (!bare && named) paths = runPathsOf(run.repo, run.run_id);
    } catch {
      // Where its files are cannot be told.
    }
    const find = () => (bare || named ? runRoot(run, bare) : null);
    this.run = { id, root: find(), paths, find, stamp: null };
    this.readParams();
  }

  /** They never change once they are written; until then the log is only read when it is another one. */
  private readParams(): boolean {
    const { run } = this;
    if (!run?.paths || run.params) return false;
    try {
      const { eventsFile } = run.paths;
      if (stampOf(fs.statSync(eventsFile)) === run.stamp) return false;
      readChecked(eventsFile, run.root, (fd) => {
        run.stamp = stampOf(fs.fstatSync(fd));
        run.params = paramsOf(fd) ?? undefined;
      });
    } catch {
      return false; // not begun yet, or not a file of the run
    }
    return !!run.params;
  }
}
