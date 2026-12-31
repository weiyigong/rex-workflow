/**
 * What Home shows besides the daemon's live runs, read from files only: the registry of runs, and the saved
 * workflows of one repository, or of those that had a run lately. It writes nothing and starts nothing, so
 * looking at Home never starts a daemon or an agent program.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable, type WorkflowCheck, type WorkflowEntry, WorkflowScan, checkWorkflow, firstLine, recentRuns } from '../canvas/homeData.ts';
import { type RunIndexEntry, readRunsIndex } from '../engine/runsIndex.ts';

export interface DiscoveryOptions {
  readIndex?: () => Record<string, RunIndexEntry>;
  check?: (repo: string, file: string) => WorkflowCheck;
  pollMs?: number;
}

export interface RepoWorkflows {
  repo: string;
  workflows: WorkflowEntry[];
}

/** Without a repository of its own, Home lists the workflows of this many. */
const MAX_REPOS = 4;
const POLL_MS = 3000;

const isFolder = (dir: string): boolean => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** Whether a workflow can run in `dir`: it, or a folder above it, is a Git work tree. */
function inGit(dir: string): boolean {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return true;
    if (at === path.dirname(at)) return false;
  }
}

/** Only the entries that have what is shown of them, and whose files can be looked up. */
function sound(index: Record<string, RunIndexEntry>): Record<string, RunIndexEntry> {
  const out: Record<string, RunIndexEntry> = Object.create(null);
  for (const [id, e] of Object.entries(index)) {
    if (e && [e.run_id, e.repo, e.workflow, e.started_at].every((v) => typeof v === 'string') && [e.artifacts_dir, e.worktrees_root].every((v) => v == null || typeof v === 'string')) out[id] = e;
  }
  return out;
}

export class Discovery {
  index: Record<string, RunIndexEntry> = Object.create(null);
  repos: RepoWorkflows[] = [];
  /** Which of the runs that ended left something to read, as of the last `read`. */
  readonly readable = new Readable();
  /** The folder of the option is not there. */
  missing = false;
  /** The first of `repos`, if it is a Git work tree: where a new workflow can begin. */
  startIn: string | null = null;
  /** Why what is shown may be old. */
  warning: string | null = null;

  private readonly fixed: string | null;
  private readonly o: Required<DiscoveryOptions>;
  private readonly scans = new Map<string, WorkflowScan>();
  private readonly timer: NodeJS.Timeout;
  private seen = '';

  /** `changed` runs when the files say something new. */
  constructor(fixed: string | null, changed: () => void, o: DiscoveryOptions = {}) {
    this.fixed = fixed;
    this.o = { readIndex: readRunsIndex, check: (repo, file) => checkWorkflow(repo, file, { native: false }), pollMs: POLL_MS, ...o };
    this.read();
    this.timer = setInterval(() => this.read() && changed(), this.o.pollMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Whether anything changed. Never throws: all blocks share this process. What cannot be read stays as it was. */
  read(): boolean {
    this.missing = !!this.fixed && !isFolder(this.fixed);
    this.warning = null;
    try {
      this.index = sound(this.o.readIndex());
    } catch (e) {
      this.warning = `The registry of runs cannot be read, so runs may be missing or old: ${firstLine((e as Error).message)}`;
    }
    try {
      this.repos = this.repoList().map((repo) => ({ repo, workflows: this.scan(repo).read() }));
    } catch (e) {
      this.warning ??= `The saved workflows cannot be read: ${firstLine((e as Error).message)}`;
    }
    const first = this.repos[0]?.repo;
    this.startIn = first && inGit(first) ? first : null;
    const now = JSON.stringify([this.index, this.repos, this.missing, this.startIn, this.warning]);
    const changed = this.readable.again(recentRuns(this.index, this.fixed)) || now !== this.seen;
    this.seen = now;
    return changed;
  }

  private repoList(): string[] {
    if (this.fixed) return this.missing ? [] : [this.fixed];
    const runs = Object.values(this.index).filter((e) => e.workspace_kind !== 'non-git').sort((a, b) => b.started_at.localeCompare(a.started_at));
    const out: string[] = [];
    for (const repo of new Set(runs.map((e) => e.repo))) {
      if (fs.existsSync(path.join(repo, '.rex-wf', 'workflows'))) out.push(repo);
      if (out.length === MAX_REPOS) break;
    }
    return out;
  }

  private scan(repo: string): WorkflowScan {
    let s = this.scans.get(repo);
    if (!s) this.scans.set(repo, (s = new WorkflowScan(repo, (file) => this.o.check(repo, file))));
    return s;
  }
}
