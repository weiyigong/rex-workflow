import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type Workflow, checkoutPathProblem } from '../schema/workflow.ts';
import { ensureBranchWorktree, ensureScratch, git, isIgnored } from './git.ts';
import type { RunPaths } from './paths.ts';

const inside = (root: string, real: string): boolean => {
  const at = path.relative(root, real);
  return at !== '' && at !== '..' && !at.startsWith(`..${path.sep}`) && !path.isAbsolute(at);
};

/** Where `file` leads, every link on the way followed; null: nowhere. */
function realOf(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/** The folder that `to` goes in, made where it is missing. Throws if a link on the way leads out of the checkout `root`. */
function parentIn(root: string, to: string, rel: string): void {
  const dir = path.dirname(to);
  const check = (at: string) => {
    const real = realOf(at);
    if (real === null || (real !== root && !inside(root, real))) throw new Error(`copy_untracked: ${rel} is not copied: its folder in the new checkout is a link that leads out of it`);
  };
  let there = dir;
  while (!fs.lstatSync(there, { throwIfNoEntry: false })) there = path.dirname(there);
  check(there);
  fs.mkdirSync(dir, { recursive: true });
  check(dir);
}

/**
 * Copies `from`, a real path in the checkout `repo`, to `to`. Links stay links, and one that leads out of `repo` is left
 * out, as is what is neither a file nor a folder: `left` has them. Nothing is ever written through a link that is at `to`.
 */
function copyInto(repo: string, from: string, to: string, left: string[]): void {
  const is = fs.lstatSync(from);
  const at = fs.lstatSync(to, { throwIfNoEntry: false });
  if (is.isDirectory()) {
    if (at && !at.isDirectory()) fs.rmSync(to);
    fs.mkdirSync(to, { recursive: true, mode: is.mode & 0o777 });
    for (const name of fs.readdirSync(from)) copyInto(repo, path.join(from, name), path.join(to, name), left);
    return;
  }
  const real = is.isSymbolicLink() ? realOf(from) : from;
  if (!real || !inside(repo, real) || !(is.isFile() || is.isSymbolicLink())) return void left.push(path.relative(repo, from));
  if (at) fs.rmSync(to, { recursive: true });
  if (is.isFile()) return fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  const link = fs.readlinkSync(from);
  fs.symlinkSync(path.isAbsolute(link) ? path.relative(path.dirname(from), real) : link, to); // to its place in the copy
}

/** Copies `rel` of the checkout `repo` into the checkout `dir`; returns what of it was left out. Throws if either end is not in its checkout. */
function copyUntracked(repo: string, dir: string, rel: string): string[] {
  const root = fs.realpathSync(repo);
  const from = realOf(path.join(repo, rel));
  if (!from || !inside(root, from)) throw new Error(`copy_untracked: ${rel} is not copied: it is a link that leads out of the main checkout`);
  const to = path.join(fs.realpathSync(dir), rel);
  parentIn(fs.realpathSync(dir), to, rel);
  const left: string[] = [];
  copyInto(root, from, to, left);
  return left;
}

/**
 * Prepare a checkout for use: run `workspace_setup.commands` and copy `copy_untracked` files from the
 * main checkout (SPEC §2.3). Runs once per checkout (marker file), never for the user's main checkout.
 */
export async function setupCheckout(wf: Workflow, paths: RunPaths, dir: string): Promise<string[]> {
  const warnings: string[] = [];
  const marker = path.join(dir, '.git-rexwf-setup');
  const gitDirFile = path.join(dir, '.git');
  // Keep our marker out of the checkout's tree: store it inside the worktree's private git dir.
  let markerPath = marker;
  try {
    const gd = fs.readFileSync(gitDirFile, 'utf8').trim().replace(/^gitdir:\s*/, '');
    markerPath = path.join(path.isAbsolute(gd) ? gd : path.join(dir, gd), 'rexwf-setup-done');
  } catch {
    /* not a linked worktree */
  }
  const done = fs.existsSync(markerPath);
  for (const rel of wf.workspace_setup.copy_untracked) {
    const bad = checkoutPathProblem(rel);
    if (bad) throw new Error(`copy_untracked: ${JSON.stringify(rel)} is not copied: it ${bad}`);
    // Re-copied when missing (a scratch re-point runs `git clean`, which removes non-ignored copies).
    if (done && fs.existsSync(path.join(dir, rel))) continue;
    if (!fs.existsSync(path.join(paths.repo, rel))) {
      warnings.push(`copy_untracked: ${rel} does not exist in the main checkout`);
      continue;
    }
    if (!done && !(await isIgnored(paths.repo, rel))) warnings.push(`copy_untracked: ${rel} is not gitignored in the main repo`);
    const left = copyUntracked(paths.repo, dir, rel);
    if (left.length) warnings.push(`copy_untracked: ${rel} was copied without ${left.slice(0, 3).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''}: a link that leads out of the main checkout, or no file`);
  }
  if (done) return warnings;
  for (const cmd of wf.workspace_setup.commands) {
    await new Promise<void>((resolve, reject) => {
      execFile('/bin/sh', ['-c', cmd], { cwd: dir, timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 }, (err, _o, stderr) => {
        if (err) reject(new Error(`workspace_setup command failed in ${dir}: ${cmd}\n${stderr}`));
        else resolve();
      });
    });
  }
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, new Date().toISOString() + '\n');
  return warnings;
}

export async function prepareWorktree(wf: Workflow, paths: RunPaths, node: string, baseSha: string): Promise<{ dir: string; warnings: string[] }> {
  const dir = paths.checkoutDir(node);
  await ensureBranchWorktree(paths.repo, dir, paths.branch(node), baseSha);
  return { dir, warnings: await setupCheckout(wf, paths, dir) };
}

export async function prepareIntegration(wf: Workflow, paths: RunPaths, baseSha: string): Promise<{ dir: string; warnings: string[] }> {
  const dir = paths.integrationDir;
  await ensureBranchWorktree(paths.repo, dir, paths.integrationBranch, baseSha);
  return { dir, warnings: await setupCheckout(wf, paths, dir) };
}

/** Scratch: detached linked worktree (inherits the repo's folder trust — M0-6c), re-pointed every activation. */
export async function prepareScratch(wf: Workflow, paths: RunPaths, node: string, sha: string): Promise<{ dir: string; warnings: string[] }> {
  const dir = paths.checkoutDir(node);
  await ensureScratch(paths.repo, dir, sha);
  return { dir, warnings: await setupCheckout(wf, paths, dir) };
}

/** Merge the integration branch into a worktree before re-entry (`refresh: "integration"`). */
export async function refreshFromIntegration(dir: string, integrationBranch: string): Promise<{ ok: boolean; detail: string }> {
  const r = await git(dir, ['merge', '--no-edit', integrationBranch], {
    allowFail: true,
    env: { GIT_AUTHOR_NAME: 'rex-wf', GIT_AUTHOR_EMAIL: 'rex-wf@localhost', GIT_COMMITTER_NAME: 'rex-wf', GIT_COMMITTER_EMAIL: 'rex-wf@localhost' },
  });
  if (r.code === 0) return { ok: true, detail: r.stdout };
  await git(dir, ['merge', '--abort'], { allowFail: true });
  return { ok: false, detail: r.stderr || r.stdout };
}
