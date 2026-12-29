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

/**
 * Where `file` (absolute) leads, every link on the way followed; null: nowhere. The system says whether it leads anywhere.
 * `realpathSync` itself takes the `..` in a link as text, also after a link, where the system does not.
 */
function realOf(file: string): string | null {
  try {
    fs.realpathSync.native(file);
  } catch {
    return null;
  }
  return leadsTo(path.parse(file).root, file);
}

/** The content of the link `file`; null: it is none. */
const linkOf = (file: string): string | null => (lstat(file)?.isSymbolicLink() ? fs.readlinkSync(file) : null);

/**
 * Where `text`, the content of a link in the folder `from`, leads, also if there is nothing there (yet). `link`: what each
 * link on the way says, null for what is none, and undefined for one that is not to be used. Null: in circles, or over such a one.
 */
function leadsTo(from: string, text: string, link: (file: string) => string | null | undefined = linkOf): string | null {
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
    const to = link(next);
    if (to === null) {
      at = next;
      continue;
    }
    if (to === undefined || ++links > 40) return null;
    if (path.isAbsolute(to)) at = path.parse(to).root;
    left.push(to);
  }
  return at;
}

/** One thing to make in the new checkout. `to`: its real path there. */
type CopyStep = { is: 'folder'; to: string; mode: number } | { is: 'file'; from: string; to: string } | { is: 'link'; to: string; text: string };

/** Left out, and why. */
interface Left { name: string; why: string }

const NOT_OURS = 'a link that leads out of the main checkout, or no file';
const NOT_THERE = 'a link that would lead out of the new checkout';

/**
 * The new checkout as it will be: what is there, and over it what is planned for all of `copy_untracked`. Nothing is made
 * before all of it is known, so that no link is there for a moment that leads out: what is on its way may be planned last.
 */
class Planned {
  readonly root: string;
  private readonly steps = new Map<string, { step: CopyStep; rel: string; name: string }>();
  /** The places of the links that are not made. */
  private readonly out = new Set<string>();
  private readonly foldsCase: boolean;

  constructor(dir: string) {
    this.root = fs.realpathSync(dir);
    const [git, same] = ['.git', '.GIT'].map((n) => lstat(path.join(this.root, n)));
    this.foldsCase = !!git && git.ino === same?.ino;
  }

  /** One name for all that the disk takes for the same. */
  private key(file: string): string {
    const name = process.platform === 'darwin' ? file.normalize('NFD') : file;
    return this.foldsCase ? name.toUpperCase().toLowerCase().normalize('NFD') : name;
  }

  is(file: string): 'folder' | 'link' | 'file' | null {
    const planned = this.steps.get(this.key(file));
    if (planned) return planned.step.is;
    const at = lstat(file);
    return !at ? null : at.isDirectory() ? 'folder' : at.isSymbolicLink() ? 'link' : 'file';
  }

  /** Where `text` leads from the folder `from`; null: nowhere, or over a link that is not made. */
  leadsTo(from: string, text: string): string | null {
    return leadsTo(from, text, (file) => {
      const key = this.key(file);
      if (this.out.has(key)) return undefined;
      const step = this.steps.get(key)?.step;
      return !step ? linkOf(file) : step.is === 'link' ? step.text : null;
    });
  }

  has(rel: string): boolean {
    const at = this.leadsTo(this.root, rel);
    return at !== null && this.is(at) !== null;
  }

  /** `rel`: the entry of `copy_untracked` that it is for, which goes to `base`. */
  add(rel: string, base: string, plan: CopyStep[]): void {
    for (const step of plan) {
      const key = this.key(step.to);
      if (step.is === 'folder' && this.steps.get(key)?.step.is === 'folder') continue;
      this.steps.set(key, { step, rel, name: `${rel}${step.to.slice(base.length)}` });
    }
  }

  /** Takes out each link that would lead out, in circles or over one that is taken out, until none is left. Returns them. */
  dropEscaping(): { rel: string; name: string }[] {
    const dropped: { rel: string; name: string }[] = [];
    for (let again = true; again; ) {
      again = false;
      for (const [key, { step, rel, name }] of this.steps) {
        if (step.is !== 'link' || this.out.has(key)) continue;
        const to = this.leadsTo(path.dirname(step.to), step.text);
        if (to !== null && inside(this.root, to)) continue;
        this.out.add(key);
        dropped.push({ rel, name });
        again = true; // another one may lead over it
      }
    }
    return dropped;
  }

  /** Makes it all, the links last. What is at the place of a link that is left out stays. Returns the links. */
  make(): { rel: string; name: string; at: string }[] {
    const all = [...this.steps].filter(([key]) => !this.out.has(key)).map(([, x]) => x);
    /** Is what the plan has looked at still the folder that it goes in? */
    const sure = ({ step, rel }: (typeof all)[number]) => {
      const folder = path.dirname(step.to);
      if (realOf(folder) !== folder || (folder !== this.root && !inside(this.root, folder))) throw new Error(`copy_untracked: ${rel} is not copied: its folder in the new checkout changed meanwhile`);
    };
    // What is there itself, never what it leads to; a folder is not unlinked.
    const clear = (file: string) => void (lstat(file) && fs.unlinkSync(file));
    for (const x of all) {
      if (x.step.is === 'link') continue;
      sure(x);
      if (x.step.is === 'folder') {
        if (!lstat(x.step.to)) fs.mkdirSync(x.step.to, { mode: x.step.mode });
        continue;
      }
      clear(x.step.to);
      fs.copyFileSync(x.step.from, x.step.to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    }
    const links = all.flatMap((x) => (x.step.is === 'link' ? [{ ...x, step: x.step }] : []));
    // First all that they replace: over an old link, a new one could lead out until the next is made.
    for (const x of links) {
      sure(x);
      clear(x.step.to);
    }
    return links.map((x) => {
      sure(x);
      fs.symlinkSync(x.step.text, x.step.to);
      return { rel: x.rel, name: x.name, at: x.step.to };
    });
  }
}

/** Where `rel` goes in the new checkout, by its real path: each folder on the way is looked at itself, and what it leads to if it is a link. Those that are missing go in the plan. */
function placeIn(target: Planned, rel: string, plan: CopyStep[]): string {
  const { root } = target;
  const names = rel.split('/');
  const last = names.pop()!;
  let at = root;
  for (const name of names) {
    const next = path.join(at, name);
    if (target.is(next) === 'link') {
      const real = target.leadsTo(at, name);
      if (!real || !target.is(real) || !inside(root, real) || inside(path.join(root, '.git'), real)) throw new Error(`copy_untracked: ${rel} is not copied: its folder in the new checkout is a link that leads out of it`);
      at = real;
    } else at = next;
    const is = target.is(at);
    if (is && is !== 'folder') throw new Error(`copy_untracked: ${rel} is not copied: ${path.relative(root, at)} in the new checkout is not a folder`);
    if (!is) plan.push({ is: 'folder', to: at, mode: 0o777 });
  }
  return path.join(at, last);
}

/** What copying `from` to `to` takes. Everything is looked at before anything is changed: where a folder and something else meet, nothing is removed for the other. */
function planCopy(repo: string, from: string, target: Planned, to: string, name: string, plan: CopyStep[], left: Left[]): void {
  const is = fs.lstatSync(from);
  const at = target.is(to);
  if (is.isDirectory()) {
    if (at && at !== 'folder') throw new Error(`copy_untracked: ${name} is not copied: it is a folder, and ${at === 'link' ? 'a link' : 'something else'} in the new checkout`);
    plan.push({ is: 'folder', to, mode: (is.mode & 0o777) | 0o700 });
    for (const x of fs.readdirSync(from)) planCopy(repo, path.join(from, x), target, path.join(to, x), `${name}/${x}`, plan, left);
    return;
  }
  const real = is.isSymbolicLink() ? realOf(from) : from;
  if (!real || !inside(repo, real) || !(is.isFile() || is.isSymbolicLink())) return void left.push({ name, why: NOT_OURS });
  if (at === 'folder') throw new Error(`copy_untracked: ${name} is not copied: it is a folder in the new checkout`);
  if (is.isFile()) return void plan.push({ is: 'file', from, to });
  const link = fs.readlinkSync(from);
  plan.push({ is: 'link', to, text: path.isAbsolute(link) ? path.relative(path.dirname(from), real) : link }); // to its place in the copy
}

/** Plans the copy of `rel` (a `checkoutPath`) of the checkout `repo`. Returns what is left out. Throws, with nothing planned, if either end is not in its checkout. */
function planEntry(repo: string, target: Planned, rel: string): Left[] {
  const ours = fs.realpathSync(repo);
  const from = realOf(path.join(ours, rel));
  if (!from || !inside(ours, from)) throw new Error(`copy_untracked: ${rel} is not copied: it is a link that leads out of the main checkout`);
  const plan: CopyStep[] = [];
  const left: Left[] = [];
  const to = placeIn(target, rel, plan);
  planCopy(ours, from, target, to, rel, plan, left);
  target.add(rel, to, plan);
  return left;
}

/** Removes those of the links just made that lead out of the checkout `root` all the same, because something else changed it meanwhile. Returns them. */
function removeEscaping<T extends { at: string }>(root: string, links: T[]): T[] {
  return links.filter((l) => {
    const text = linkOf(l.at);
    const to = text === null ? l.at : leadsTo(path.dirname(l.at), text);
    if (to !== null && inside(root, to)) return false;
    fs.unlinkSync(l.at);
    return true;
  });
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
  const target = new Planned(dir);
  const copied = new Map<string, Left[]>();
  try {
    for (const given of wf.workspace_setup.copy_untracked) {
      const bad = checkoutPathProblem(given);
      if (bad) throw new Error(`copy_untracked: ${JSON.stringify(given)} is not copied: it ${bad}`);
      const rel = checkoutPath(given);
      // Re-copied when missing (a scratch re-point runs `git clean`, which removes non-ignored copies).
      if (done && target.has(rel)) continue;
      if (!fs.existsSync(path.join(paths.repo, rel))) {
        warnings.push(`copy_untracked: ${rel} does not exist in the main checkout`);
        continue;
      }
      if (!done && !(await isIgnored(paths.repo, rel))) warnings.push(`copy_untracked: ${rel} is not gitignored in the main repo`);
      copied.set(rel, planEntry(paths.repo, target, rel));
    }
  } finally {
    // Also when one of them is refused: those before it are copied.
    const escaping = [...target.dropEscaping(), ...removeEscaping(target.root, target.make())];
    for (const [rel, ours] of copied) {
      const left = [...ours, ...escaping.filter((l) => l.rel === rel).map((l) => ({ name: l.name, why: NOT_THERE }))];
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
