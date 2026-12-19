import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.ts';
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

export function readRunsIndex(): Record<string, RunIndexEntry> {
  return readJson<IndexFile>(runsIndexFile())?.runs ?? {};
}

/** Read-modify-write of runs.json. Callers are the CLI (`run`) and the daemon; both are short and rare. */
export function updateRunsIndex(fn: (runs: Record<string, RunIndexEntry>) => void): void {
  const file = runsIndexFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const runs = readRunsIndex();
  fn(runs);
  writeJsonAtomic(file, { version: 1, runs } satisfies IndexFile, 0o600);
}

/**
 * Locate a run's repo: runs.json first, then walk up from `cwd` looking for `.rex-wf/runs/<id>`.
 * (An agent calls `rex-wf done` from inside a sibling worktree, so the walk is only a fallback.)
 */
export function findRunRepo(runId: string, cwd = process.cwd()): string | null {
  const entry = readRunsIndex()[runId];
  if (entry && fs.existsSync(path.join(entry.repo, '.rex-wf', 'runs', runId))) return entry.repo;
  const envDir = process.env.REX_WF_RUN_REPO;
  if (envDir && fs.existsSync(path.join(envDir, '.rex-wf', 'runs', runId))) return envDir;
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.rex-wf', 'runs', runId))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
