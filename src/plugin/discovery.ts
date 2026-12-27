/**
 * What Home shows besides the daemon's live runs, read from files only: the registry of runs, and the saved
 * workflows of one repository, or of those that had a run lately. It writes nothing and starts nothing, so
 * looking at Home never starts a daemon or an agent program.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type WorkflowCheck, type WorkflowEntry, WorkflowScan, checkWorkflow } from '../canvas/homeData.ts';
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

export class Discovery {
  index: Record<string, RunIndexEntry> = Object.create(null);
  repos: RepoWorkflows[] = [];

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

  /** Whether anything changed. */
  read(): boolean {
    this.index = this.o.readIndex();
    this.repos = this.repoList().map((repo) => ({ repo, workflows: this.scan(repo).read() }));
    const now = JSON.stringify([this.index, this.repos]);
    const changed = now !== this.seen;
    this.seen = now;
    return changed;
  }

  private repoList(): string[] {
    if (this.fixed) return [this.fixed];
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
