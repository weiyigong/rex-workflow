/**
 * Which files of a run may be read for its user. A step can leave a symlink where a file is expected, and reading that
 * would show whatever it leads to: only what really is in the folder of the run is read, counted or handed to a viewer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPathsOf } from './runsIndex.ts';

/** `gone`: there is nothing at all. `denied`: there is something, which is not to be opened (`why`), also a link that leads nowhere. */
export type FileCheck = { status: 'ok'; real: string } | { status: 'gone' } | { status: 'denied'; why: string };

export const OUTSIDE = 'outside the run: not opened';
export const NO_FILE = 'not a file: not opened';
export const GONE = 'not there any more';
export const NOT_READABLE = 'not readable: permission denied';
export const LINK = 'a link: not opened';
export const CIRCLE = 'a link that leads in circles: not opened';
export const NOWHERE = 'a link that leads nowhere: not opened';

/** What it says of `file` that the system could not go there. Only where nothing is there it is gone: anything else is a reason not to look at an older one in its place. */
function failed(file: string, e: unknown): Exclude<FileCheck, { status: 'ok' }> {
  const { code } = e as NodeJS.ErrnoException;
  if (code === 'ELOOP') return { status: 'denied', why: CIRCLE };
  if (code === 'EACCES' || code === 'EPERM') return { status: 'denied', why: NOT_READABLE };
  if (code !== 'ENOENT' && code !== 'ENOTDIR') return { status: 'denied', why: `not readable: ${code ?? 'it cannot be looked at'}` };
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? { status: 'denied', why: NOWHERE } : { status: 'gone' };
  } catch {
    return { status: 'gone' };
  }
}

/** Null: there is no such folder. */
export function realDir(dir: string): string | null {
  try {
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

/** The real folder that all files of a run are in. Null: there is none. `sample`: a run without a daemon, whose files are in its `repo`. */
export function runRoot(run: { repo: string; run_id: string }, sample = false): string | null {
  try {
    return realDir(sample ? run.repo : runPathsOf(run.repo, run.run_id).runDir);
  } catch {
    return null; // that cannot be the id of a run
  }
}

/** Follows every symlink, and only then looks. `root`: of `runRoot`. */
export function checkFile(file: string, root: string | null): FileCheck {
  let real: string;
  let isFile: boolean;
  try {
    real = fs.realpathSync(file);
    isFile = fs.statSync(real).isFile();
  } catch (e) {
    return failed(file, e);
  }
  const at = root === null ? '..' : path.relative(root, real);
  if (at === '' || at === '..' || at.startsWith(`..${path.sep}`) || path.isAbsolute(at)) return { status: 'denied', why: OUTSIDE };
  return isFile ? { status: 'ok', real } : { status: 'denied', why: NO_FILE };
}

/**
 * Opens a file that a program of the run may still be writing, or may have put something else in place of. No link is
 * followed, none is waited for that nobody writes to (a FIFO), and what was opened is looked at once more: a folder on
 * the way may have become a link meanwhile. `root`: of `runRoot`; left out, only the file itself is looked at.
 */
export function openChecked(file: string, root?: string | null): { status: 'ok'; fd: number } | Exclude<FileCheck, { status: 'ok' }> {
  const check = (): FileCheck => (root === undefined ? { status: 'ok', real: file } : checkFile(file, root));
  const before = check();
  if (before.status !== 'ok') return before;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    // With O_NOFOLLOW any link at the end is a loop to the system. ENXIO is a socket.
    return code === 'ELOOP' ? { status: 'denied', why: LINK } : code === 'ENXIO' || code === 'EOPNOTSUPP' ? { status: 'denied', why: NO_FILE } : failed(file, e);
  }
  const no = (at: Exclude<FileCheck, { status: 'ok' }>) => (fs.closeSync(fd), at);
  try {
    const is = fs.fstatSync(fd);
    if (!is.isFile()) return no({ status: 'denied', why: NO_FILE });
    const after = check();
    if (after.status !== 'ok') return no(after);
    const there = fs.statSync(after.real);
    return there.ino === is.ino && there.dev === is.dev ? { status: 'ok', fd } : no({ status: 'gone' });
  } catch {
    return no({ status: 'gone' });
  }
}

/** Makes the folder `dir`, unless some link on the way to it leads out of `root`. Throws why it did not. */
export function placeInside(dir: string, root: string | null): void {
  let at = dir;
  while (!fs.lstatSync(at, { throwIfNoEntry: false }) && at !== path.dirname(at)) at = path.dirname(at);
  const real = realDir(at);
  if (!root || !real || (real !== root && !real.startsWith(root + path.sep))) throw new Error(OUTSIDE);
  fs.mkdirSync(dir, { recursive: true });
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

/** Why a file is not to be read, in words. */
export const refusalOf = (at: Exclude<FileCheck, { status: 'ok' }>): string => (at.status === 'gone' ? GONE : at.why);

/**
 * Reads a file of a run through `use`, which is given the very file that was checked, open: nothing that takes its place
 * meanwhile is read. A link to another file of the run is followed. `root`: of `runRoot`. Throws why it is not to be read.
 */
export function readChecked<T>(file: string, root: string | null, use: (fd: number, real: string) => T): T {
  const at = checkFile(file, root);
  if (at.status !== 'ok') throw new Error(refusalOf(at));
  const open = openChecked(at.real, root);
  if (open.status !== 'ok') throw new Error(refusalOf(open));
  try {
    return use(open.fd, at.real);
  } finally {
    fs.closeSync(open.fd);
  }
}

/** As much as fits in `buf` of the open file `fd`, from `at` on; how much that was. */
function fill(fd: number, buf: Buffer, at: number): number {
  let n = 0;
  for (let got; n < buf.length && (got = fs.readSync(fd, buf, n, buf.length - n, at + n)) > 0; ) n += got;
  return n;
}

/** No result, review or list of a run is larger. */
export const MAX_TEXT = 8 * 1024 * 1024;

/**
 * The text of a file that rex-wf itself writes into the folder of a run, where a step can have put anything in its place.
 * It is read as `openChecked` does it: never through a link, never waiting, and not more than `max` bytes. `gone` is what
 * this very read found, also where the file was being replaced: another look may find it there a moment later.
 */
export function readTextChecked(file: string, root?: string | null, max = MAX_TEXT): { status: 'ok'; text: string } | Exclude<FileCheck, { status: 'ok' }> {
  const open = openChecked(file, root);
  if (open.status !== 'ok') return open;
  try {
    const buf = Buffer.alloc(Math.min(fs.fstatSync(open.fd).size, max) + 1);
    const n = fill(open.fd, buf, 0);
    return n > max ? { status: 'denied', why: `larger than ${max} bytes: not read` } : { status: 'ok', text: buf.toString('utf8', 0, n) };
  } catch (e) {
    return { status: 'denied', why: (e as Error).message };
  } finally {
    fs.closeSync(open.fd);
  }
}

/** The same text. Throws why it is not to be read. */
export function readText(file: string, root?: string | null, max = MAX_TEXT): string {
  const read = readTextChecked(file, root, max);
  if (read.status !== 'ok') throw new Error(refusalOf(read));
  return read.text;
}

/** Of a file that is copied for a pager. */
export const MAX_COPY = 32 * 1024 * 1024;

/** Files for a pager: private copies, in `dir`, which whoever opens the pager removes after it. `names`: their paths there, each with `./` before it, so that none is an option to the pager. */
export interface PagerCopy {
  dir: string;
  names: string[];
}

/** All of `buf`: one call may write less. */
export function writeAll(fd: number, buf: Uint8Array): void {
  for (let at = 0; at < buf.length; ) {
    const n = fs.writeSync(fd, buf, at);
    if (n <= 0) throw new Error('nothing more can be written');
    at += n;
  }
}

const COPY_PREFIX = 'rexwf-view-';
const STALE_COPY_MS = 7 * 86_400_000;

/** Removes a few copies that nobody removed, as their pane never started or was killed. Whatever is not surely such a copy stays. */
function sweepCopies(tmp: string, now = Date.now()): void {
  try {
    const old = fs.readdirSync(tmp).filter((n) => n.startsWith(COPY_PREFIX) && /^[A-Za-z0-9]{6}$/.test(n.slice(COPY_PREFIX.length)));
    for (const name of old.slice(0, 50)) {
      const dir = path.join(tmp, name);
      const is = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (is?.isDirectory() && is.uid === process.getuid?.() && (is.mode & 0o777) === 0o700 && now - is.mtimeMs > STALE_COPY_MS) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // the next one tries again
  }
}

/**
 * Copies files of a run for a pager. A pager opens a path some time after it was checked, and follows whatever is there
 * by then; a copy cannot change. In the place of a file that is not to be read is one that says so and why, never another
 * file of the run. Throws if there is nothing but such.
 */
export function copyForPager(files: readonly string[], root: string | null): PagerCopy {
  const tmp = realDir(os.tmpdir()) ?? os.tmpdir();
  sweepCopies(tmp);
  const dir = fs.mkdtempSync(path.join(tmp, COPY_PREFIX));
  const names: string[] = [];
  const refused: string[] = [];
  const put = (rel: string, write: (fd: number) => void) => {
    const name = `./${rel}`;
    if (names.includes(name)) return;
    const to = path.join(dir, name);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(to, 'wx', 0o600);
    try {
      write(fd);
    } finally {
      fs.closeSync(fd);
    }
    names.push(name);
  };
  try {
    files.forEach((file, i) => {
      try {
        readChecked(file, root, (from, real) => put(path.relative(root!, real), (to) => {
          const buf = Buffer.alloc(256 * 1024);
          let at = 0;
          for (let n; at < MAX_COPY && (n = fs.readSync(from, buf, 0, Math.min(buf.length, MAX_COPY - at), at)); at += n) writeAll(to, buf.subarray(0, n));
          if (at >= MAX_COPY && fs.readSync(from, buf, 0, 1, at)) writeAll(to, Buffer.from(`\n… cut here by rex-wf. The whole file: ${real}\n`));
        }));
      } catch (e) {
        const why = `${path.basename(file)}: ${(e as Error).message}`;
        refused.push(why);
        put(path.join('not-opened', String(i + 1), path.basename(file)), (to) => writeAll(to, Buffer.from(`rex-wf did not open this file. ${why}\n${file}\n`)));
      }
    });
    if (refused.length === files.length) throw new Error(refused[0] ?? 'there is no file to open');
    return { dir, names };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * For `sh -c`, with the folder of a `PagerCopy` and then its names: the user's pager, after which the copies are removed.
 * PAGER is a command line of the user's own, which the shell reads as Git and man do it; the names are only ever arguments.
 */
export const PAGER_COPY_SH = 'd=$1; shift; trap \'rm -rf -- "$d"\' EXIT; trap "exit 129" HUP TERM; trap : INT; eval "${PAGER:-less -R} \\"\\$@\\""';
