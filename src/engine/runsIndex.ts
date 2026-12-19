import fs from 'node:fs';
import path from 'node:path';
import { readJson, withFileLock, writeJsonAtomic } from './fsutil.ts';
import { runsIndexFile } from './paths.ts';

export interface RunIndexEntry {
  run_id: string;
  repo: string;
  workflow: string;
  status: 'active' | 'ended';
  started_at: string;
  rex_session?: string | null;
  worktrees_root?: string;
}

type IndexFile = { version: 1; runs: Record<string, RunIndexEntry> };

/**
 * The registry of runs by id, as a null-prototype object: run ids such as `constructor` or
 * `__proto__` are valid, so a lookup must never find an inherited property.
 */
export function readRunsIndex(): Record<string, RunIndexEntry> {
  const runs = readJson<IndexFile>(runsIndexFile())?.runs;
  const out: Record<string, RunIndexEntry> = Object.create(null);
  if (runs && typeof runs === 'object') for (const [id, e] of Object.entries(runs)) out[id] = e;
  return out;
}

const lockFile = () => `${runsIndexFile()}.lock`;

/**
 * Read-modify-write of runs.json under an interprocess lock: the CLI (`run`) and the daemon
 * (session created, run ended) update it concurrently, and a lost update would drop a run from
 * daemon replay. `fn` must be short and synchronous.
 */
export function updateRunsIndex<T = void>(fn: (runs: Record<string, RunIndexEntry>) => T): T {
  const file = runsIndexFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withFileLock(lockFile(), () => {
    const runs = readRunsIndex();
    const out = fn(runs);
    writeJsonAtomic(file, { version: 1, runs } satisfies IndexFile, 0o600);
    return out;
  });
}

const runDirOf = (repo: string, runId: string) => path.join(repo, '.rex-wf', 'runs', runId);

/** Same repo folder (symlinks resolved). */
export function sameDir(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * The repo a run id belongs to according to runs.json, if that run still exists on disk. Run ids are
 * unique per user (one daemon serves every repo), so this is the authoritative lookup for the CLI and
 * the daemon alike; an entry whose run folder was deleted no longer owns the id.
 */
export function indexedRunRepo(runId: string): string | null {
  const entry = readRunsIndex()[runId];
  return entry && fs.existsSync(runDirOf(entry.repo, runId)) ? entry.repo : null;
}

/**
 * Atomically claim `entry.run_id` for `entry.repo`: under the index lock, refuse an id whose run
 * still exists in any repo (this one or another), then create the run folder and register the entry.
 * Throws when the id is taken; on success the caller owns `<repo>/.rex-wf/runs/<id>/` (already created).
 */
export function reserveRunId(entry: RunIndexEntry): void {
  updateRunsIndex((runs) => {
    const prev = runs[entry.run_id];
    if (prev && !sameDir(prev.repo, entry.repo) && fs.existsSync(runDirOf(prev.repo, entry.run_id))) {
      throw new Error(`run id "${entry.run_id}" is already used by ${prev.repo}; pick another --run-id`);
    }
    const dir = runDirOf(entry.repo, entry.run_id);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    try {
      fs.mkdirSync(dir); // non-recursive: EEXIST is the same-repo claim check
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`run ${entry.run_id} already exists`);
      throw e;
    }
    runs[entry.run_id] = { ...entry };
  });
}

/**
 * Locate a run's repo: runs.json first, then walk up from `cwd` looking for `.rex-wf/runs/<id>`.
 * (An agent calls `rex-wf done` from inside a sibling worktree, so the walk is only a fallback.)
 * The fallbacks are used only when the index does not own the id: a live index entry always wins,
 * so the CLI never addresses a different run than the daemon (which resolves ids through the index).
 */
export function findRunRepo(runId: string, cwd = process.cwd()): string | null {
  const indexed = indexedRunRepo(runId);
  if (indexed) return indexed;
  const envDir = process.env.REX_WF_RUN_REPO;
  if (envDir && fs.existsSync(runDirOf(envDir, runId))) return envDir;
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(runDirOf(dir, runId))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
