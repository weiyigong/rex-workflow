import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class GitError extends Error {
  readonly args: string[];
  readonly code: number | null;
  readonly stderr: string;
  constructor(args: string[], code: number | null, stderr: string) {
    super(`git ${args.join(' ')} failed (${code}): ${stderr.trim()}`);
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface GitOpts {
  env?: NodeJS.ProcessEnv;
  input?: string;
  allowFail?: boolean;
}

/** Run git in `cwd`, returning trimmed stdout. Never invokes a shell. */
export function git(cwd: string, args: string[], opts: GitOpts = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...opts.env },
        maxBuffer: 256 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        const code = err ? ((err as NodeJS.ErrnoException & { code?: unknown }).code as unknown as number) ?? 1 : 0;
        const numeric = typeof code === 'number' ? code : 1;
        if (err && !opts.allowFail) return reject(new GitError(args, numeric, stderr));
        resolve({ stdout: stdout.replace(/\n$/, ''), stderr, code: err ? numeric : 0 });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

export async function gitOut(cwd: string, args: string[], opts?: GitOpts): Promise<string> {
  return (await git(cwd, args, opts)).stdout;
}

export async function repoRoot(cwd: string): Promise<string> {
  return gitOut(cwd, ['rev-parse', '--show-toplevel']);
}

export async function currentBranch(repo: string): Promise<string | null> {
  const r = await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

export async function revParse(repo: string, rev: string): Promise<string | null> {
  const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

export async function headSha(dir: string): Promise<string> {
  return gitOut(dir, ['rev-parse', 'HEAD']);
}

/** True if `rel` paths are ignored by the main repo's ignore rules. */
export async function isIgnored(repo: string, rel: string): Promise<boolean> {
  const r = await git(repo, ['check-ignore', '-q', '--', rel], { allowFail: true });
  return r.code === 0;
}

async function worktreeRegistered(repo: string, dir: string): Promise<boolean> {
  // A registered worktree whose folder was deleted is "prunable": prune it so it can be re-created.
  if (!fs.existsSync(dir)) await git(repo, ['worktree', 'prune'], { allowFail: true });
  const list = await gitOut(repo, ['worktree', 'list', '--porcelain']);
  const real = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
  return list.split('\n').some((l) => l.startsWith('worktree ') && (l.slice(9) === dir || l.slice(9) === real));
}

/** Create (or reuse) a worktree on `branch` starting at `startSha`. Idempotent for crash replay. */
export async function ensureBranchWorktree(repo: string, dir: string, branch: string, startSha: string): Promise<void> {
  if (await worktreeRegistered(repo, dir)) return;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const exists = (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true })).code === 0;
  if (exists) await git(repo, ['worktree', 'add', dir, branch]);
  else await git(repo, ['worktree', 'add', '-b', branch, dir, startSha]);
}

/** Create (or re-point) a detached scratch checkout at `sha`, discarding uncommitted edits. */
export async function ensureScratch(repo: string, dir: string, sha: string): Promise<void> {
  if (!(await worktreeRegistered(repo, dir))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    await git(repo, ['worktree', 'add', '--detach', dir, sha]);
    return;
  }
  await git(dir, ['checkout', '--detach', '--force', sha]);
  await git(dir, ['reset', '--hard', sha]);
  await git(dir, ['clean', '-fdq']);
}

/**
 * Private-ref snapshot of a live worktree without touching its index or branch (ARCHITECTURE §5.2):
 * temp GIT_INDEX_FILE ← read-tree HEAD; add -A (excluding copy_untracked pathspecs); write-tree;
 * commit-tree -p HEAD (only if the tree changed, else HEAD itself); update-ref <ref>.
 */
/** Tree id of a checkout's working state (tracked + untracked, minus `exclude`), via a temp index. */
export async function workingTree(dir: string, exclude: readonly string[] = [], trackedOnly = false): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-idx-'));
  const env = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
  try {
    await stageWorking(dir, env, exclude, trackedOnly);
    return await gitOut(dir, ['write-tree'], { env });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Stage a checkout's working state into the temp index `env`, minus `exclude` (copy_untracked).
 * Excluded paths keep their HEAD version (or stay absent): a pathspec exclude would miss a file
 * that is tracked *and* gitignored (e.g. a committed placeholder `.env`), leaking the copied secret.
 */
async function stageWorking(dir: string, env: Record<string, string>, exclude: readonly string[], trackedOnly = false): Promise<void> {
  await git(dir, ['read-tree', 'HEAD'], { env });
  await git(dir, ['add', trackedOnly ? '-u' : '-A', '--', '.'], { env });
  // literal: copy_untracked entries are copied as exact paths, so exclude exactly those (no globbing).
  if (exclude.length) await git(dir, ['reset', '-q', 'HEAD', '--', ...exclude.map((p) => `:(top,literal)${p}`)], { env });
}

export async function snapshot(dir: string, ref: string, message: string, exclude: readonly string[] = [], trackedOnly = false): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-idx-'));
  const index = path.join(tmpDir, 'index');
  const env = { GIT_INDEX_FILE: index };
  try {
    const head = await headSha(dir);
    await stageWorking(dir, env, exclude, trackedOnly);
    const tree = await gitOut(dir, ['write-tree'], { env });
    const headTree = await gitOut(dir, ['rev-parse', 'HEAD^{tree}']);
    const sha =
      tree === headTree
        ? head
        : await gitOut(dir, ['commit-tree', tree, '-p', head, '-m', message], {
            env: { GIT_AUTHOR_NAME: 'rex-wf', GIT_AUTHOR_EMAIL: 'rex-wf@localhost', GIT_COMMITTER_NAME: 'rex-wf', GIT_COMMITTER_EMAIL: 'rex-wf@localhost' },
          });
    await git(dir, ['update-ref', ref, sha]);
    return sha;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function diffRange(repo: string, base: string, head: string): Promise<string> {
  return (await git(repo, ['diff', '--no-color', '--no-ext-diff', `${base}...${head}`])).stdout;
}

export async function commitCount(repo: string, base: string, head: string): Promise<number> {
  return Number(await gitOut(repo, ['rev-list', '--count', `${base}..${head}`]));
}

/** Changed paths (tracked modifications + untracked) in a checkout — used for fork parent-tree checks. */
export async function dirtyPaths(dir: string): Promise<string[]> {
  const out = await gitOut(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  return out
    .split('\0')
    .filter(Boolean)
    .map((l) => l.slice(3));
}

export async function removeWorktree(repo: string, dir: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
}
