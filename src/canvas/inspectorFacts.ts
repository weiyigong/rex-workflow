/** What the Step Inspector needs from the files of a run. Read again only when they change: it is asked at every frame. */
import fs from 'node:fs';
import type { RunPaths } from '../engine/paths.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { readHead } from './fileView.ts';
import { type FileFact, NO_FACTS, type RunFacts, type StepDef } from './inspectorModel.ts';

/** A diff larger than this is not counted: only its size shows. */
const MAX_DIFF = 2 * 1024 * 1024;
const MAX_FIRST_LINE = 256 * 1024;

const stampOf = (s: fs.Stats) => `${s.ino} ${s.size} ${s.mtimeMs}`;

/** What `read` makes of a file, kept while the file is the same; null when it cannot be read. */
class Kept<T> {
  private readonly read: (file: string, s: fs.Stats) => T;
  private readonly kept = new Map<string, { stamp: string; value: T | null }>();

  constructor(read: (file: string, s: fs.Stats) => T) {
    this.read = read;
  }

  get(file: string): T | null {
    let s: fs.Stats;
    try {
      s = fs.statSync(file);
    } catch {
      return null;
    }
    if (!s.isFile()) return null;
    const stamp = stampOf(s);
    let k = this.kept.get(file);
    if (k?.stamp !== stamp) {
      let value: T | null = null;
      try {
        value = this.read(file, s);
      } catch {
        // Being replaced, or not ours to read: as if it were not there.
      }
      this.kept.set(file, (k = { stamp, value }));
    }
    return k.value;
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

/** The first event of a run holds what it was started with. */
function paramsOf(file: string): Record<string, string> {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_FIRST_LINE);
    const line = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)).split('\n')[0]!;
    return (JSON.parse(line) as { params?: Record<string, string> }).params ?? {};
  } finally {
    fs.closeSync(fd);
  }
}

export class FactReader {
  private readonly files = new Kept<FileFact>((file, s) => ({ size: s.size, lines: /\.(patch|diff)$/.test(file) && s.size <= MAX_DIFF ? countLines(fs.readFileSync(file, 'utf8')) : null }));
  private readonly steps = new Kept((file) => new Map((JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: ({ id: string } & StepDef)[] }).nodes.map((n) => [n.id, n])));
  private readonly texts = new Kept((file) => readHead(file, { maxBytes: 64 * 1024 }).lines.join('\n'));
  private run: { id: string; paths: RunPaths; params: Record<string, string> | null } | null = null;

  /** What is known of `run`. `bare`: a sample, which has no files of a run. */
  of(run: RunSnapshot, bare = false): RunFacts {
    const file = (f: string) => this.files.get(f);
    if (bare) return { ...NO_FACTS, file };
    const id = JSON.stringify([run.repo, run.run_id, run.started_at]);
    try {
      if (this.run?.id !== id) this.run = { id, paths: runPathsOf(run.repo, run.run_id), params: null };
    } catch {
      return { ...NO_FACTS, file }; // where its files are cannot be told
    }
    const { paths } = this.run;
    try {
      this.run.params ??= paramsOf(paths.eventsFile);
    } catch {
      // Not begun yet.
    }
    return {
      step: (step) => this.steps.get(paths.frozenWorkflow)?.get(step),
      params: this.run.params ?? {},
      file,
      summary: this.files.get(paths.summaryFile) ? paths.summaryFile : null,
    };
  }

  text(file: string): string | null {
    return this.texts.get(file);
  }
}
