/**
 * The local script files that shell steps name: what they hold when a launch is previewed, which is part
 * of the plan that a confirmation agrees to and is kept with the run. Read-only.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ScriptRef, scriptRefs } from '../schema/shell.ts';
import { type ShellNode, type Workflow, parseCwd } from '../schema/workflow.ts';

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
function digest(file: string): Pick<ScriptDigest, 'status' | 'sha256'> & { mode: number; head: string } {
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

function inspect(n: ShellNode, ref: ScriptRef, repo: string): ScriptDigest | null {
  const cwd = parseCwd(n.cwd).kind;
  const fixed = path.isAbsolute(ref.path) || !!ref.in;
  // The run's own folders are empty now: only the run can put a file there.
  if (!fixed && (cwd === 'run' || cwd === 'iteration')) return ref.maybe ? null : { path: path.normalize(ref.path), status: 'later', sha256: null };
  // A worktree and the merged results start as the repository's files, so those are what is confirmed.
  const base = ref.in === 'repo' ? repo : ref.in === 'home' ? os.homedir() : path.join(repo, n.subdir ?? '');
  const file = path.resolve(base, ref.path);
  const rel = path.relative(repo, file);
  const inRepo = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  // A program elsewhere on this machine (`/usr/bin/make`) is no script of the workflow.
  if (fixed && ref.direct && !inRepo && !isScript(file)) return null;
  const d = digest(file);
  if (d.status === 'missing' && ref.maybe) return null;
  const status = d.status === 'missing' && cwd !== 'repo' && !fixed ? 'later' : d.status;
  let target: string | undefined;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.readlinkSync(file);
  } catch {
    /* not there */
  }
  return {
    path: inRepo ? rel : file,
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
export function stepScripts(n: ShellNode, params: Record<string, string>, repo: string): ScriptDigest[] {
  return scriptRefs(n, params).flatMap((r) => inspect(n, r, repo) ?? []);
}

/** The script files of every shell step that names any, by node id. */
export function scriptDigests(wf: Pick<Workflow, 'nodes'>, params: Record<string, string>, repo: string): Record<string, ScriptDigest[]> {
  const out: Record<string, ScriptDigest[]> = {};
  for (const n of wf.nodes) {
    if (n.type !== 'shell') continue;
    const found = stepScripts(n, params, repo);
    if (found.length) out[n.id] = found;
  }
  return out;
}

/** What `now` has otherwise than `was`, in words: `scripts/a.sh (sha256 1234…, was 5678…)`; null when nothing. */
export function scriptDrift(was: readonly ScriptDigest[], now: readonly ScriptDigest[]): { path: string; was: string; now: string } | null {
  const word = (d: ScriptDigest | undefined) => (!d ? 'not named' : d.sha256 ? `sha256 ${d.sha256.slice(0, 12)}${d.target ? ` through ${d.target}` : ''}` : d.status);
  for (const p of new Set([...was, ...now].map((d) => d.path))) {
    const [a, b] = [was.find((d) => d.path === p), now.find((d) => d.path === p)];
    if (a?.status !== b?.status || a?.sha256 !== b?.sha256 || a?.target !== b?.target) return { path: p, was: word(a), now: word(b) };
  }
  return null;
}

/** One script file for a preview: `bench: scripts/bench.py · 1234567890ab`. */
export function scriptLine(node: string, d: ScriptDigest): string {
  const what = { file: d.sha256?.slice(0, 12) ?? '', missing: 'does not exist', later: 'not there yet: the run creates it', not_a_file: 'not a file', unreadable: 'cannot be read' }[d.status];
  return `${node}: ${d.path}${d.target ? ` → ${d.target}` : ''} · ${what}`;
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
