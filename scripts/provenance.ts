/** What a release verification is a record of: the commit, what differs from it, and all that decides what is checked. */
import { CODE, checkoutGit, fingerprint, readBuildId } from '../src/version.ts';

/** The commit of a folder that is no Git checkout. */
export const UNKNOWN = 'unknown';

/** Beside the code: the tests, what runs them, and what they read. */
const INPUTS = [...CODE, 'test', 'scripts', 'examples', 'README.md', 'tsconfig.json', 'vitest.config.ts', 'pnpm-lock.yaml'];

export interface Snapshot {
  commit: string;
  build: string;
  /** Files that differ from the commit, wherever they are. Null: Git did not say, which is not the same as none. */
  dirty: string[] | null;
  /** A hash of the code, the tests and what runs them. Null: some of it could not be read. */
  inputs: string | null;
}

/** The names in `git status --porcelain=v1 -z`. Of a file that was renamed, the new one. */
export function changedFiles(status: string): string[] {
  const parts = status.split('\0');
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (!entry) continue;
    files.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++; // the name that it had
  }
  return files;
}

export function snapshot(root: string): Snapshot {
  const status = checkoutGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 30_000);
  const { hash, verified } = fingerprint(root, INPUTS);
  return {
    commit: checkoutGit(root, ['rev-parse', '--verify', 'HEAD'])?.trim() || UNKNOWN,
    build: readBuildId(root),
    dirty: status === null ? null : changedFiles(status),
    inputs: verified ? hash : null,
  };
}
