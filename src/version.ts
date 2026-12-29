/**
 * Which rex-wf this is. The CLI prints it, the daemon says it in `hello`, and `doctor` compares the two: a daemon goes on
 * with the code that it was started from, however often the checkout is updated meanwhile.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
/** What rex-wf runs. A change anywhere else (README, tests) makes no other build. */
export const CODE = ['package.json', 'bin', 'rex', 'src'] as const;
/** No file of rex-wf is near this. A larger one is not read, and then the build is not verified. */
const MAX_FILE = 16 * 1024 * 1024;

/** The bytes of a regular file. A link is not followed, and a FIFO or a device is not waited for. */
function readRegular(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > MAX_FILE) throw new Error('too large');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The version in `package.json`. */
export function readVersion(root = ROOT): string {
  try {
    const { version } = JSON.parse(readRegular(path.join(root, 'package.json')).toString('utf8')) as { version?: unknown };
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const APP_VERSION = readVersion();

/** Whether `file` is `dir`, or in it. Both are absolute. */
export const isInside = (dir: string, file: string): boolean => file === dir || file.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

export interface Fingerprint {
  hash: string;
  /** False: something is not in the hash, so two equal ones may be of different files. */
  verified: boolean;
}

/**
 * A hash of what is at `entries` in `root`: names, kinds and contents. No link is followed: of one the hash has where it
 * points to. What it leads to is not in the hash unless that is one of `entries` itself, and that is said.
 */
export function fingerprint(root: string, entries: readonly string[]): Fingerprint {
  const found: [rel: string, kind: string, data: Buffer][] = [];
  let verified = true;
  const add = (rel: string, kind: string, data: string | Buffer = ''): void => void found.push([rel, kind, Buffer.from(data)]);
  const covered = (rel: string): boolean => {
    try {
      const [top, to] = [fs.realpathSync(root), fs.realpathSync(path.join(root, rel))];
      return entries.some((e) => isInside(path.join(top, e), to));
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT'; // it leads nowhere
    }
  };
  const walk = (rel: string): void => {
    const file = path.join(root, rel);
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) return;
      if (st.isSymbolicLink()) {
        add(rel, 'link', fs.readlinkSync(file));
        if (!covered(rel)) verified = false;
      } else if (st.isDirectory()) for (const name of fs.readdirSync(file)) walk(`${rel}/${name}`);
      else if (!st.isFile()) add(rel, st.isFIFO() ? 'fifo' : st.isSocket() ? 'socket' : 'device');
      else if (path.basename(rel) !== '.DS_Store') add(rel, 'file', readRegular(file));
    } catch (e) {
      add(rel, 'unread', (e as NodeJS.ErrnoException).code ?? 'error');
      verified = false;
    }
  };
  entries.forEach(walk);
  const hash = createHash('sha256');
  for (const [rel, kind, data] of found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(`${kind}\0${rel}\0${data.length}\0`).update(data);
  return { hash: hash.digest('hex').slice(0, 12), verified: verified && found.length > 0 };
}

/** `env` without what would send Git to another repository, index or configuration than those of its folder. */
export const withoutGit = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));

/**
 * What Git says of the checkout at `root`, and of no repository around it: an export may well be in a folder of one.
 * Null: it is no checkout, or Git failed or took too long. Changes nothing in it.
 */
export function checkoutGit(root: string, args: string[], timeout = 5000): string | null {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args], {
      env: { ...withoutGit(), GIT_CEILING_DIRECTORIES: path.dirname(root) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 1 << 26,
    });
  } catch {
    return null;
  }
}

/** HEAD, and whether the code differs from it. */
function gitHead(root: string): { sha: string; dirty: boolean } | null {
  const out = checkoutGit(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', ...CODE]);
  const sha = out && /^# branch\.oid ([0-9a-f]{40,})$/m.exec(out)?.[1];
  return sha ? { sha: sha.slice(0, 12), dirty: /^[^#\n]/m.test(out) } : null;
}

/**
 * As the code is on disk now: `5b2652f0a1b2`, `5b2652f0a1b2-dirty.<hash>` with changes, `src-<hash>` without Git. One that
 * ends in `-unverified` does not have all of the code in its hash: it says nothing that it equals another one.
 */
export function readBuildId(root = ROOT): string {
  const head = gitHead(root);
  if (head && !head.dirty) return head.sha;
  const { hash, verified } = fingerprint(root, CODE);
  return `${head ? `${head.sha}-dirty.` : 'src-'}${hash}${verified ? '' : '-unverified'}`;
}

/** Whether two builds with this id have the same code. Not so of `unknown`, or of `<sha>-dirty` without a hash. */
export const isVerifiedBuild = (id: string | null | undefined): id is string => !!id && /^(?:[0-9a-f]{12}(?:-dirty\.[0-9a-f]{12})?|src-[0-9a-f]{12})$/.test(id);

let build: string | undefined;
/** The build of this process. Looked up once: a daemon asks when it starts, and has that code until it ends. */
export const buildId = (): string => (build ??= readBuildId());

export const versionLine = (): string => `rex-wf ${APP_VERSION} (build ${buildId()})`;
