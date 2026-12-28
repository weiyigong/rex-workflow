import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Per-user daemon state (SPEC §2.1). Overridable for tests via REX_WF_STATE_DIR. */
export function stateDir(): string {
  return process.env.REX_WF_STATE_DIR ?? defaultStateDir();
}

export const defaultStateDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(env.HOME || os.homedir(), '.local', 'state', 'rex-wf');

/**
 * Which state folder this process uses, without saying where it is: two processes with the same one talk to the same
 * daemon, whenever that was started. A folder that is not there yet has the id that it will have.
 */
export function stateId(dir = stateDir()): string {
  let at = path.resolve(dir);
  for (let rest: string[] = [], up = at; ; ) {
    try {
      at = path.join(fs.realpathSync(up), ...rest);
      break;
    } catch {
      if (path.dirname(up) === up) break;
      rest = [path.basename(up), ...rest];
      up = path.dirname(up);
    }
  }
  return createHash('sha256').update(at).digest('hex').slice(0, 32);
}

export const daemonSocket = () => path.join(stateDir(), 'daemon.sock');
export const daemonPidFile = () => path.join(stateDir(), 'daemon.pid');
export const daemonLogFile = () => path.join(stateDir(), 'daemon.log');
export const runsIndexFile = () => path.join(stateDir(), 'runs.json');

/** Artifact folder of a run launched outside Git: under the state dir, never in the launch folder. */
export const nonGitRunDir = (runId: string): string => path.resolve(stateDir(), 'runs', runId);

/** All filesystem locations of one run. */
export class RunPaths {
  /** The working directory: the repo root, or (outside Git) the folder the run was launched in. */
  readonly repo: string;
  readonly runId: string;
  readonly worktreesRoot: string;
  /** Set for a run outside Git, whose artifacts live apart from its working directory. */
  private readonly artifactsDir: string | null;

  constructor(repo: string, runId: string, worktreesRoot?: string, artifactsDir?: string | null) {
    this.repo = repo;
    this.runId = runId;
    this.worktreesRoot = worktreesRoot ?? defaultWorktreesRoot(repo);
    this.artifactsDir = artifactsDir ?? null;
  }

  get wfDir() {
    return path.join(this.repo, '.rex-wf');
  }
  get runDir() {
    return this.artifactsDir ?? path.join(this.wfDir, 'runs', this.runId);
  }
  get nodesDir() {
    return path.join(this.runDir, 'nodes');
  }
  get contextDir() {
    return path.join(this.nodesDir, '_context');
  }
  get engineDir() {
    return path.join(this.runDir, 'engine');
  }
  get frozenWorkflow() {
    return path.join(this.engineDir, 'workflow.json');
  }
  get eventsFile() {
    return path.join(this.engineDir, 'events.jsonl');
  }
  get bindingsFile() {
    return path.join(this.engineDir, 'bindings.json');
  }
  /** What became of the run's notification hooks. Apart from the event log, which only says what the run did. */
  get hookDeliveriesFile() {
    return path.join(this.engineDir, 'hook-deliveries.json');
  }
  get refsFile() {
    return path.join(this.engineDir, 'refs.json');
  }
  get integrationDiff() {
    return path.join(this.engineDir, 'integration.diff');
  }
  get summaryFile() {
    return path.join(this.engineDir, 'summary.md');
  }
  nodeDir(node: string) {
    return path.join(this.nodesDir, node);
  }
  iterDir(node: string, iter: number) {
    return path.join(this.nodesDir, node, `iter-${iter}`);
  }
  /** Checkout directory for a node (worktree or scratch) or `integration`. */
  checkoutDir(name: string) {
    return path.join(this.worktreesRoot, path.basename(this.repo), this.runId, name);
  }
  get integrationDir() {
    return this.checkoutDir('integration');
  }
  branch(node: string) {
    return `wf/${this.runId}/${node}`;
  }
  get integrationBranch() {
    return `wf/${this.runId}/integration`;
  }
  snapRef(node: string, iter: number) {
    return `refs/rex-wf/snap/${this.runId}/${node}/iter-${iter}`;
  }
}

/** Sibling folder outside the repo so watchers/indexers never scan agent checkouts (SPEC §2.1). */
export function defaultWorktreesRoot(repo: string): string {
  return process.env.REX_WF_WORKTREES ?? path.join(path.dirname(repo), '.rex-wf-worktrees');
}

export const ITER_FILES = {
  input: 'input.json',
  prompt: 'prompt.md',
  output: 'output.md',
  brief: 'brief.md',
  result: 'result.json',
  diff: 'diff.patch',
  shellLog: 'shell.log',
  shellExit: 'shell.exit',
  shellPid: 'shell.pid',
  /** `$WF_RESULT_FILE`. Not `result.json`, which is what `rex-wf done` writes and the daemon looks out for. */
  shellResult: 'shell-result.json',
  feedback: 'feedback.md',
  report: 'report.md',
  superseded: 'SUPERSEDED',
} as const;
