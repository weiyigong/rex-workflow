/**
 * Which files of a run may be read for its user. A step can leave a symlink where a file is expected, and reading that
 * would show whatever it leads to: only what really is in the folder of the run is read, counted or handed to a viewer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runPathsOf } from '../engine/runsIndex.ts';

/** `gone`: there is no such file. `denied`: there is something, which is not to be opened (`why`). */
export type FileCheck = { status: 'ok'; real: string } | { status: 'gone' } | { status: 'denied'; why: string };

export const OUTSIDE = 'outside the run: not opened';
export const NO_FILE = 'not a file: not opened';
export const GONE = 'not there any more';
export const NOT_READABLE = 'not readable: permission denied';

/** The real folder that all files of a run are in. Null: there is none. `sample`: a run without a daemon, whose files are in its `repo`. */
export function runRoot(run: { repo: string; run_id: string }, sample = false): string | null {
  try {
    return fs.realpathSync(sample ? run.repo : runPathsOf(run.repo, run.run_id).runDir);
  } catch {
    return null;
  }
}

/** Follows every symlink, and only then looks. `root`: of `runRoot`. */
export function checkFile(file: string, root: string | null): FileCheck {
  let real: string;
  let isFile: boolean;
  try {
    real = fs.realpathSync(file);
    isFile = fs.statSync(real).isFile();
  } catch {
    return { status: 'gone' };
  }
  const at = root === null ? '..' : path.relative(root, real);
  if (at === '' || at === '..' || at.startsWith(`..${path.sep}`) || path.isAbsolute(at)) return { status: 'denied', why: OUTSIDE };
  return isFile ? { status: 'ok', real } : { status: 'denied', why: NO_FILE };
}

/** May this user read the file at `real` (of `checkFile`)? Rex says so itself of what its viewer is given; a pager would only open to say it. */
export function canRead(real: string): boolean {
  try {
    fs.accessSync(real, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
