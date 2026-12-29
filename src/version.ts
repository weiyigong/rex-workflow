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
const CODE = ['package.json', 'bin', 'rex', 'src'];

/** The version in `package.json`. */
export function readVersion(root = ROOT): string {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const APP_VERSION = readVersion();

/** A hash of the names and contents of the code. */
function fingerprint(root: string): string {
  const files: string[] = [];
  const walk = (rel: string): void => {
    const st = fs.statSync(path.join(root, rel), { throwIfNoEntry: false });
    if (st?.isDirectory()) for (const name of fs.readdirSync(path.join(root, rel))) walk(`${rel}/${name}`);
    else if (st?.isFile() && path.basename(rel) !== '.DS_Store') files.push(rel);
  };
  CODE.forEach(walk);
  const hash = createHash('sha256');
  for (const rel of files.sort()) {
    const text = fs.readFileSync(path.join(root, rel));
    hash.update(`${rel}\0${text.length}\0`).update(text);
  }
  return hash.digest('hex').slice(0, 12);
}

/** HEAD, and whether the code differs from it. Null: `root` is no checkout of its own, or Git cannot say. Changes nothing in it. */
function gitHead(root: string): { sha: string; dirty: boolean } | null {
  if (!fs.existsSync(path.join(root, '.git'))) return null; // an export may well be in a folder of another repository
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  try {
    const out = execFileSync(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', ...CODE],
      { env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(root) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 1 << 26 },
    );
    const sha = /^# branch\.oid ([0-9a-f]{40,})$/m.exec(out)?.[1];
    return sha ? { sha: sha.slice(0, 12), dirty: /^[^#\n]/m.test(out) } : null;
  } catch {
    return null;
  }
}

/** As the code is on disk now: `5b2652f0a1b2`, `5b2652f0a1b2-dirty.<hash>` with changes, `src-<hash>` without Git. */
export function readBuildId(root = ROOT): string {
  const head = gitHead(root);
  try {
    if (!head) return `src-${fingerprint(root)}`;
    return head.dirty ? `${head.sha}-dirty.${fingerprint(root)}` : head.sha;
  } catch {
    return head ? `${head.sha}-dirty` : 'unknown';
  }
}

let build: string | undefined;
/** The build of this process. Looked up once: a daemon asks when it starts, and has that code until it ends. */
export const buildId = (): string => (build ??= readBuildId());

export const versionLine = (): string => `rex-wf ${APP_VERSION} (build ${buildId()})`;
