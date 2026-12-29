import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type Workflow, checkoutPath, checkoutPathProblem } from '../schema/workflow.ts';
import { ensureBranchWorktree, ensureScratch, git, isIgnored } from './git.ts';
import type { RunPaths } from './paths.ts';

const inside = (root: string, real: string): boolean => {
  const at = path.relative(root, real);
  return at !== '' && at !== '..' && !at.startsWith(`..${path.sep}`) && !path.isAbsolute(at);
};

const lstat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

/** Where `file` leads, every link on the way followed; null: nowhere. */
function realOf(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/** Where `text`, the content of a link in the folder `from`, leads, also if there is nothing there (yet). Null: in circles. */
function leadsTo(from: string, text: string): string | null {
  let at = from;
  const left = [text];
  for (let links = 0; left.length; ) {
    const [head, ...rest] = left.pop()!.split('/');
    if (rest.length) left.push(rest.join('/'));
    if (!head || head === '.') continue;
    if (head === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, head);
    if (!lstat(next)?.isSymbolicLink()) {
      at = next;
      continue;
    }
    if (++links > 40) return null;
    const to = fs.readlinkSync(next);
    if (path.isAbsolute(to)) at = path.parse(to).root;
    left.push(to);
  }
  return at;
}

/** One thing to make in the new checkout. `to`: its real path there. */
type CopyStep = { is: 'folder'; to: string; mode: number } | { is: 'file'; from: string; to: string } | { is: 'link'; from: string; to: string; text: string };

interface Copied {
  /** Left out, and why. */
  left: { name: string; why: string }[];
  /** The links that were made. */
  links: { name: string; at: string }[];
}

const NOT_OURS = 'a link that leads out of the main checkout, or no file';
const NOT_THERE = 'a link that would lead out of the new checkout';

/** Where `rel` goes in the checkout `root`, by its real path: each folder on the way is looked at itself, and what it leads to if it is a link. */
function placeIn(root: string, rel: string): string {
  const names = rel.split('/');
  const last = names.pop()!;
  let at = root;
  for (const name of names) {
    const next = path.join(at, name);
    const is = lstat(next);
    if (is?.isSymbolicLink()) {
      const real = realOf(next);
      if (!real || !inside(root, real) || inside(path.join(root, '.git'), real)) throw new Error(`copy_untracked: ${rel} is not copied: its folder in the new checkout is a link that leads out of it`);
      at = real;
    } else at = next;
    if (lstat(at) && !lstat(at)!.isDirectory()) throw new Error(`copy_untracked: ${rel} is not copied: ${path.relative(root, at)} in the new checkout is not a folder`);
  }
  return path.join(at, last);
}

/** What copying `from` to `to` takes. Everything is looked at before anything is changed: where a folder and something else meet, nothing is removed for the other. */
function planCopy(repo: string, from: string, to: string, name: string, plan: CopyStep[], left: Copied['left']): void {
  const is = fs.lstatSync(from);
  const at = lstat(to);
  if (is.isDirectory()) {
    if (at && !at.isDirectory()) throw new Error(`copy_untracked: ${name} is not copied: it is a folder, and ${at.isSymbolicLink() ? 'a link' : 'something else'} in the new checkout`);
    plan.push({ is: 'folder', to, mode: (is.mode & 0o777) | 0o700 });
    for (const x of fs.readdirSync(from)) planCopy(repo, path.join(from, x), path.join(to, x), `${name}/${x}`, plan, left);
    return;
  }
  const real = is.isSymbolicLink() ? realOf(from) : from;
  if (!real || !inside(repo, real) || !(is.isFile() || is.isSymbolicLink())) return void left.push({ name, why: NOT_OURS });
  if (at?.isDirectory()) throw new Error(`copy_untracked: ${name} is not copied: it is a folder in the new checkout`);
  if (is.isFile()) return void plan.push({ is: 'file', from, to });
  const link = fs.readlinkSync(from);
  plan.push({ is: 'link', from, to, text: path.isAbsolute(link) ? path.relative(path.dirname(from), real) : link }); // to its place in the copy
}

/** Copies `rel` (a `checkoutPath`) of the checkout `repo` into the checkout `dir`. Throws, with nothing changed, if either end is not in its checkout. */
function copyUntracked(repo: string, dir: string, rel: string): Copied {
  const [ours, root] = [fs.realpathSync(repo), fs.realpathSync(dir)];
  const from = realOf(path.join(ours, rel));
  if (!from || !inside(ours, from)) throw new Error(`copy_untracked: ${rel} is not copied: it is a link that leads out of the main checkout`);
  const plan: CopyStep[] = [];
  const out: Copied = { left: [], links: [] };
  const to = placeIn(root, rel);
  planCopy(ours, from, to, rel, plan, out.left);
  /** Is what the plan has looked at still the folder that `file` goes in? */
  const sure = (file: string) => {
    const folder = path.dirname(file);
    if (realOf(folder) !== folder || (folder !== root && !inside(root, folder))) throw new Error(`copy_untracked: ${rel} is not copied: its folder in the new checkout changed meanwhile`);
  };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (const x of plan) {
    sure(x.to);
    if (x.is === 'folder') {
      if (!lstat(x.to)) fs.mkdirSync(x.to, { mode: x.mode });
      continue;
    }
    if (lstat(x.to)) fs.unlinkSync(x.to); // what is there itself, never what it leads to; a folder is not unlinked
    if (x.is === 'file') fs.copyFileSync(x.from, x.to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    else {
      fs.symlinkSync(x.text, x.to);
      out.links.push({ name: `${rel}${x.to.slice(to.length)}`, at: x.to });
    }
  }
  return out;
}

/**
 * Removes the copied links that lead out of the checkout `dir`, and returns them. That is told only once all is copied:
 * what is on their way there may be other than in the main checkout, and may be what was copied last.
 */
function dropEscaping(dir: string, links: Copied['links']): Copied['links'] {
  const root = fs.realpathSync(dir);
  const out: Copied['links'] = [];
  for (let again = true; again; ) {
    again = false;
    for (const l of links) {
      if (out.includes(l) || !lstat(l.at)?.isSymbolicLink()) continue;
      const to = leadsTo(path.dirname(l.at), fs.readlinkSync(l.at));
      if (to !== null && inside(root, to)) continue;
      fs.unlinkSync(l.at);
      out.push(l);
      again = true; // another one may have led through it
    }
  }
  return out;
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
  const copied = new Map<string, Copied>();
  try {
    for (const given of wf.workspace_setup.copy_untracked) {
      const bad = checkoutPathProblem(given);
      if (bad) throw new Error(`copy_untracked: ${JSON.stringify(given)} is not copied: it ${bad}`);
      const rel = checkoutPath(given);
      // Re-copied when missing (a scratch re-point runs `git clean`, which removes non-ignored copies).
      if (done && fs.existsSync(path.join(dir, rel))) continue;
      if (!fs.existsSync(path.join(paths.repo, rel))) {
        warnings.push(`copy_untracked: ${rel} does not exist in the main checkout`);
        continue;
      }
      if (!done && !(await isIgnored(paths.repo, rel))) warnings.push(`copy_untracked: ${rel} is not gitignored in the main repo`);
      copied.set(rel, copyUntracked(paths.repo, dir, rel));
    }
  } finally {
    // Also when one of them is refused: what was copied before it stays.
    const escaping = dropEscaping(dir, [...copied.values()].flatMap((c) => c.links));
    for (const [rel, c] of copied) {
      const left = [...c.left, ...c.links.filter((l) => escaping.includes(l)).map((l) => ({ name: l.name, why: NOT_THERE }))];
      for (const why of [NOT_OURS, NOT_THERE]) {
        const names = left.filter((l) => l.why === why).map((l) => l.name);
        if (names.length) warnings.push(`copy_untracked: ${rel} was copied without ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}: ${why}`);
      }
    }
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
