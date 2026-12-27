/**
 * The local script files that shell steps name: what they hold when a launch is previewed, which is part
 * of the plan that a confirmation agrees to and is kept with the run. Read-only.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ScriptRef, literalScriptRefs, scriptRefs } from '../schema/shell.ts';
import { type NotificationHook, type ShellNode, type Workflow, parseCwd } from '../schema/workflow.ts';

/** Where the files that a step names are looked for. */
export interface ScriptPlaces {
  repo: string;
  /** The commit a checkout of the run starts from; without one its files are taken from `repo`. */
  base?: string | null;
  /** Files the run copies from `repo` into every checkout. */
  copied?: readonly string[];
  /** The checkout the step is about to run in, as it is now. */
  checkout?: string;
}

/**
 * `file`: its content is in `sha256`. `missing`: not in the repository, where the step expects it.
 * `later`: not there yet, in a folder that the run fills. `not_a_file`: a folder, a pipe, a device.
 */
export type ScriptStatus = 'file' | 'missing' | 'later' | 'not_a_file' | 'unreadable';

export interface ScriptDigest {
  /** Relative to the repository when it is in there, else absolute (or, for `later`, as the step has it). */
  path: string;
  status: ScriptStatus;
  /** sha256 (hex) of its bytes, for a `file`. */
  sha256: string | null;
  /** Where a symbolic link leads. */
  target?: string;
  /** Run as a program, without the permission for it. */
  not_executable?: true;
}

/** sha256 of a regular file's bytes, whatever they are; never waits on a pipe or a device. */
function digest(file: string, read = true): Pick<ScriptDigest, 'status' | 'sha256'> & { mode: number; head: string } {
  const none = { sha256: null, mode: 0, head: '' };
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ...none, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : code === 'EACCES' || code === 'EPERM' ? 'unreadable' : 'not_a_file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ...none, status: 'not_a_file' };
    if (!read) return { ...none, status: 'file', mode: st.mode };
    const h = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let head = '';
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) {
      head ||= buf.toString('latin1', 0, Math.min(n, 2));
      h.update(buf.subarray(0, n));
    }
    return { status: 'file', sha256: h.digest('hex'), mode: st.mode, head };
  } catch {
    return { ...none, status: 'unreadable' };
  } finally {
    fs.closeSync(fd);
  }
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * `rel` from folder `base` as the system finds it: `..` leads out of the folder that a symbolic link before
 * it leads to, not back to where the link is. The last name is not followed; what is not there stays as written.
 */
function physical(base: string, rel: string): string {
  let at = path.isAbsolute(rel) ? '/' : real(base);
  const names = rel.split('/').filter((x) => x && x !== '.');
  names.forEach((name, i) => {
    at = name === '..' ? path.dirname(at) : path.join(at, name);
    if (name !== '..' && i < names.length - 1) at = real(at);
  });
  return at;
}

type Entry = { kind: 'file'; oid: string; exec: boolean } | { kind: 'link'; target: string } | { kind: 'dir' | 'other' };

/** The files of one commit, by path. */
class Tree {
  private readonly dirs = new Map<string, Map<string, Entry>>();
  private readonly repo: string;
  private readonly commit: string;

  constructor(repo: string, commit: string) {
    this.repo = repo;
    this.commit = commit;
  }

  private git(...args: string[]): Buffer {
    return execFileSync('git', args, { cwd: this.repo, timeout: 20_000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  }

  private dir(dir: string): Map<string, Entry> {
    let d = this.dirs.get(dir);
    if (d) return d;
    d = new Map();
    this.dirs.set(dir, d);
    for (const l of this.git('ls-tree', '-z', '--full-tree', this.commit, ...(dir ? ['--', `${dir}/`] : [])).toString('utf8').split('\0')) {
      const m = /^(\d+) (\w+) (\w+)\t([^]*)$/.exec(l);
      if (!m) continue;
      const [, mode, type, oid, name] = m as unknown as string[];
      d.set(name!, type === 'tree' ? { kind: 'dir' } : type !== 'blob' ? { kind: 'other' } : mode === '120000' ? { kind: 'link', target: this.git('cat-file', 'blob', oid!).toString('utf8') } : { kind: 'file', oid: oid!, exec: mode === '100755' });
    }
    return d;
  }

  look(p: string): Entry | null {
    return this.dir(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '').get(p) ?? null;
  }

  /** The bytes a checkout has for it (line ends and filters are the repository's settings). */
  read(p: string, oid: string): Buffer {
    try {
      return this.git('cat-file', '--filters', `--path=${p}`, oid);
    } catch {
      return this.git('cat-file', 'blob', oid);
    }
  }
}

/**
 * The same as `inspect` finds in a folder, of a file in a checkout that is yet to be made from the commit:
 * edits and new files of the repository's folder that are not committed do not get there.
 */
function fromCommit(tree: Tree, ref: ScriptRef, start: string, at: ScriptPlaces): ScriptDigest | null {
  const none = (p: string, target?: string): ScriptDigest | null => (ref.maybe ? null : { path: p, status: 'later', sha256: null, ...(target === undefined ? {} : { target }) });
  const copied = (p: string) => (at.copied ?? []).some((c) => {
    const f = path.normalize(c).replace(/\/+$/, '');
    return (p === f || p.startsWith(`${f}/`)) && fs.existsSync(path.join(at.repo, p));
  });
  const names = `${start}/${ref.path}`.split('/').filter((x) => x && x !== '.');
  const dir: string[] = [];
  /** The name the file was asked for by, when that is a link. */
  let link: { path: string; target: string } | null = null;
  for (let links = 0; names.length; ) {
    const name = names.shift()!;
    if (name === '..') {
      if (!dir.length) return none(path.normalize(ref.path)); // beside the checkout
      dir.pop();
      continue;
    }
    const p = [...dir, name].join('/');
    if (copied(p)) return inspectFile(physical(at.repo, [p, ...names].join('/')), at.repo, ref, true);
    const e = tree.look(p);
    if (e?.kind === 'link') {
      if (!names.length) link ??= { path: p, target: e.target };
      if (path.isAbsolute(e.target)) {
        const d = inspectFile(physical('/', [e.target, ...names].join('/')), at.repo, ref, true);
        return d && link ? { ...d, ...link } : d;
      }
      if (++links > 40) return none(link?.path ?? p, link?.target);
      names.unshift(...e.target.split('/').filter((x) => x && x !== '.'));
      continue;
    }
    if (!e && at.copied?.some((c) => path.normalize(c).startsWith(`${p}/`)) && names.length) {
      dir.push(name); // a folder that only holds copied files
      continue;
    }
    if (!e || (names.length && e.kind !== 'dir')) return none(link?.path ?? path.join(p, ...names), link?.target);
    if (names.length || e.kind === 'dir') {
      dir.push(name);
      continue;
    }
    if (e.kind !== 'file') return { path: p, status: 'not_a_file', sha256: null };
    const sha256 = crypto.createHash('sha256').update(tree.read(p, e.oid)).digest('hex');
    return { path: link?.path ?? p, status: 'file', sha256, ...(link ? { target: link.target } : {}), ...(ref.direct && !e.exec ? { not_executable: true as const } : {}) };
  }
  return { path: link?.path ?? (dir.join('/') || '.'), status: 'not_a_file', sha256: null };
}

/** What says where a command runs and what it is. */
type Step = Pick<ShellNode, 'cwd' | 'subdir' | 'cmd' | 'argv'>;

function inspect(n: Step, ref: ScriptRef, at: ScriptPlaces, tree: Tree | null): ScriptDigest | null {
  const cwd = parseCwd(n.cwd).kind;
  const fixed = path.isAbsolute(ref.path) || !!ref.in;
  // The run's own folders are empty now: only the run can put a file there.
  if (!fixed && (cwd === 'run' || cwd === 'iteration')) return ref.maybe ? null : { path: path.normalize(ref.path), status: 'later', sha256: null };
  const own = !fixed && cwd !== 'repo'; // in a checkout of the run
  if (own && !at.checkout && tree) return fromCommit(tree, ref, n.subdir ?? '', at);
  const root = own && at.checkout ? at.checkout : at.repo;
  const file = ref.in === 'home' ? physical(os.homedir(), ref.path) : physical(root, ref.in ? ref.path : path.isAbsolute(ref.path) ? ref.path : `./${n.subdir ?? ''}/${ref.path}`);
  return inspectFile(file, root, ref, own);
}

/** What is at `file`, named from `root` when it is in there. `own`: in a checkout, which the run may still fill. */
function inspectFile(file: string, root: string, ref: ScriptRef, own: boolean, read = true): ScriptDigest | null {
  const rel = path.relative(real(root), file);
  const inside = rel !== '' && !/^\.\.(\/|$)/.test(rel) && !path.isAbsolute(rel);
  // A program elsewhere on this machine (`/usr/bin/make`) is no script of the workflow.
  if (!inside && ref.direct && (path.isAbsolute(ref.path) || ref.in) && !isScript(file)) return null;
  const d = digest(file, read);
  if (d.status === 'missing' && ref.maybe) return null;
  const status = d.status === 'missing' && own ? 'later' : d.status;
  let target: string | undefined;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.readlinkSync(file);
  } catch {
    /* not there */
  }
  return {
    path: inside ? rel : file,
    status,
    sha256: d.sha256,
    ...(target === undefined ? {} : { target }),
    ...(ref.direct && status === 'file' && !(d.mode & 0o111) ? { not_executable: true as const } : {}),
  };
}

function isScript(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const b = Buffer.alloc(2);
    return fs.fstatSync(fd).isFile() && fs.readSync(fd, b) === 2 && b.toString('latin1') === '#!';
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The script files of one shell step, as they are now. */
export function stepScripts(n: ShellNode, params: Record<string, string>, at: ScriptPlaces): ScriptDigest[] {
  return stepFiles(n, params, at, at.base ? new Tree(at.repo, at.base) : null);
}
const stepFiles = (n: Step, params: Record<string, string>, at: ScriptPlaces, tree: Tree | null) => scriptRefs({ ...n }, params).flatMap((r) => inspect(n, r, at, tree) ?? []);

/** Where the scripts of a notification hook are kept among those of the steps: no step's id has a colon. */
export const hookKey = (id: string): string => `hook:${id}`;
export const hookOfKey = (key: string): string | null => (key.startsWith('hook:') ? key.slice('hook:'.length) : null);

/** The script files that a hook's command names. It runs in the repository, and nothing is filled into it. */
export function hookScripts(h: NotificationHook, repo: string): ScriptDigest[] {
  return hookFiles(h, repo, true);
}

/** `read`: with the sha256 of each, which takes as long as the file is large. */
function hookFiles(h: NotificationHook, repo: string, read: boolean): ScriptDigest[] {
  if (!h.enabled || h.target.type !== 'command') return [];
  return literalScriptRefs(h.target.argv).flatMap((r) => inspectFile(r.in === 'home' ? physical(os.homedir(), r.path) : physical(repo, r.path), repo, r, false, read) ?? []);
}

/** The same without keeping the process waiting while the files are read. */
export async function hookScriptsAsync(h: NotificationHook, repo: string): Promise<ScriptDigest[]> {
  return Promise.all(hookFiles(h, repo, false).map(async (d): Promise<ScriptDigest> => {
    if (d.status !== 'file') return d;
    try {
      const sum = crypto.createHash('sha256');
      for await (const part of fs.createReadStream(path.resolve(real(repo), d.path))) sum.update(part as Buffer);
      return { ...d, sha256: sum.digest('hex') };
    } catch {
      return { path: d.path, status: 'unreadable', sha256: null };
    }
  }));
}

/**
 * The script files of every shell step that names any, by node id, and of every hook, by `hookKey`. `base`: the commit the run starts from,
 * whose files are the ones in its checkouts; those of a step in the repository are read there.
 */
export function scriptDigests(wf: Pick<Workflow, 'nodes' | 'workspace_setup'> & Partial<Pick<Workflow, 'notifications'>>, params: Record<string, string>, repo: string, base: string | null = null): Record<string, ScriptDigest[]> {
  const at = { repo, base, copied: wf.workspace_setup.copy_untracked };
  const tree = base ? new Tree(repo, base) : null;
  const out: Record<string, ScriptDigest[]> = {};
  for (const n of wf.nodes) {
    if (n.type !== 'shell') continue;
    const found = stepFiles(n, params, at, tree);
    if (found.length) out[n.id] = found;
  }
  for (const h of wf.notifications ?? []) {
    const found = hookScripts(h, repo);
    if (found.length) out[hookKey(h.id)] = found;
  }
  return out;
}

/** Scripts of steps in a checkout that are otherwise in the repository's folder, whose edits do not get there. */
export function uncommittedScripts(wf: Pick<Workflow, 'nodes' | 'workspace_setup'>, params: Record<string, string>, repo: string, digests: Record<string, ScriptDigest[]>): { node: string; path: string; committed: boolean }[] {
  const mine = scriptDigests({ workspace_setup: wf.workspace_setup, nodes: wf.nodes.filter((n) => n.type === 'shell' && Object.hasOwn(digests, n.id) && ['integration', 'worktree'].includes(parseCwd(n.cwd).kind)) }, params, repo);
  return Object.entries(mine).flatMap(([node, ds]) =>
    ds.flatMap((d) => {
      const base = digests[node]!.find((x) => x.path === d.path);
      return base && d.status === 'file' && scriptDrift([base], [d]) ? [{ node, path: d.path, committed: base.status === 'file' }] : [];
    }),
  );
}

/** What `now` has otherwise than `was`, in words: `scripts/a.sh (sha256 1234…, was 5678…)`; null when nothing. */
export function scriptDrift(was: readonly ScriptDigest[], now: readonly ScriptDigest[]): { path: string; was: string; now: string } | null {
  const word = (d: ScriptDigest | undefined) => (!d ? 'not named' : d.sha256 ? `sha256 ${d.sha256.slice(0, 12)}${d.target ? ` through ${d.target}` : ''}${d.not_executable ? ', not executable' : ''}` : d.status);
  for (const p of new Set([...was, ...now].map((d) => d.path))) {
    const [a, b] = [was.find((d) => d.path === p), now.find((d) => d.path === p)];
    if (a?.status !== b?.status || a?.sha256 !== b?.sha256 || a?.target !== b?.target || a?.not_executable !== b?.not_executable) return { path: p, was: word(a), now: word(b) };
  }
  return null;
}

/** One script file for a preview: `bench: scripts/bench.py · 1234567890ab`. */
export function scriptLine(node: string, d: ScriptDigest): string {
  const what = { file: d.sha256?.slice(0, 12) ?? '', missing: 'does not exist', later: 'not there yet: the run creates it', not_a_file: 'not a file', unreadable: 'cannot be read' }[d.status];
  const hook = hookOfKey(node);
  return `${hook === null ? node : `hook ${hook}`}: ${d.path}${d.target ? ` → ${d.target}` : ''} · ${what}`;
}

const SCRIPT_NAME = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|mts|rb|pl|R|r|jl|lua)$/;

/** Whether `file` says itself how it is run: it is executable and starts with `#!`. */
export function runsItself(file: string): boolean {
  try {
    return (fs.statSync(file).mode & 0o111) !== 0 && isScript(file);
  } catch {
    return false;
  }
}

/** Files of the repository that a step could run: executable ones, and those named like a script. */
export function listScripts(repo: string, max = 2000): string[] {
  const git = (...args: string[]): string[] => {
    try {
      return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 3000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
    } catch {
      return [];
    }
  };
  const tracked = git('ls-files', '-sz').flatMap((l) => {
    const [mode, name] = [l.slice(0, 6), l.slice(l.indexOf('\t') + 1)];
    return mode === '100755' || (mode === '100644' && SCRIPT_NAME.test(name)) ? [name] : [];
  });
  const fresh = git('ls-files', '-z', '--others', '--exclude-standard').filter((f) => SCRIPT_NAME.test(f));
  return [...new Set([...tracked, ...fresh])].sort().slice(0, max);
}
