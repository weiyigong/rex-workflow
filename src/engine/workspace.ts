import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Workflow } from '../schema/workflow.ts';
import { ensureBranchWorktree, ensureScratch, git, isIgnored } from './git.ts';
import type { RunPaths } from './paths.ts';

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
    // Re-copied when missing (a scratch re-point runs `git clean`, which removes non-ignored copies).
    if (done && fs.existsSync(path.join(dir, rel))) continue;
    const src = path.join(paths.repo, rel);
    if (!fs.existsSync(src)) {
      warnings.push(`copy_untracked: ${rel} does not exist in the main checkout`);
      continue;
    }
    if (!done && !(await isIgnored(paths.repo, rel))) warnings.push(`copy_untracked: ${rel} is not gitignored in the main repo`);
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, force: true });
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
