import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Write a file atomically: temp file in the same folder, fsync, rename. */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file: string, value: unknown, mode?: number): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', mode);
}

export function readJson<T = unknown>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export function exists(p: string): boolean {
  return fs.existsSync(p);
}

export function sha256(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Exclusive non-blocking lock held for the life of the process (or until `releaseLock`).
 * macOS: open(2) with O_EXLOCK (a real flock, released by the kernel when the process dies).
 * Elsewhere: an atomically created pid file with guarded stale-holder takeover (`acquirePidLock`).
 * On every platform the file holds just the holder's pid (`<pid>\n`), which other tools read.
 * Returns an fd on the lock file, or null if another live process holds it.
 */
export function tryLock(file: string): number | null {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (process.platform === 'darwin') {
    const O_EXLOCK = 0x20;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | O_EXLOCK | fs.constants.O_NONBLOCK, 0o600);
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, `${process.pid}\n`, 0);
      return fd;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EAGAIN' || (e as NodeJS.ErrnoException).code === 'EWOULDBLOCK') return null;
      throw e;
    }
  }
  if (acquirePidLock(file, { bare: true }) === null) return null;
  return fs.openSync(file, 'r');
}

/** Release a `tryLock` lock early (it is otherwise held until the process exits). */
export function releaseLock(file: string, fd: number): void {
  try {
    if (process.platform !== 'darwin') {
      // The pid file is ours only if it is still the very file we opened and names us.
      const h = readLockHolder(file);
      if (h && h.pid === process.pid && h.ino === fs.fstatSync(fd).ino) fs.rmSync(file, { force: true });
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ─────────────────────────────────────────────────────────── pid-file locks

/**
 * Contents of a pid lock file: `<pid>\n<token>\n`, or a bare `<pid>\n` (the daemon's `daemon.pid`,
 * which other tools parse as a number; its holder is told apart by pid and inode alone).
 */
interface LockHolder {
  pid: number;
  token: string;
  ino: number;
  ageMs: number;
}

/** A lock file without a readable pid younger than this is still being written; older, it is debris. */
const UNWRITTEN_GRACE_MS = 5_000;
/** A takeover guard is held for a few syscalls; one older than this was left by a crashed contender. */
const GUARD_STALE_MS = 10_000;

function readLockHolder(file: string): LockHolder | null {
  try {
    const st = fs.statSync(file);
    const [pid, token] = fs.readFileSync(file, 'utf8').split('\n');
    return { pid: Number(pid) || 0, token: token ?? '', ino: st.ino, ageMs: Date.now() - st.mtimeMs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Create `file` only if it does not exist, with its full contents in place from the first instant:
 * the content is written to a private temp file which is then hard-linked to `file` (link(2) fails
 * with EEXIST rather than replacing). Nobody can observe a half-written lock.
 */
function createLockFile(file: string, token: string, bare = false): boolean {
  const body = bare ? `${process.pid}\n` : `${process.pid}\n${token}\n`;
  const tmp = `${file}.${process.pid}.${token}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw e;
    // No hard links on this filesystem: O_EXCL create (a reader may briefly see it empty, which
    // `isStale` treats as held for UNWRITTEN_GRACE_MS).
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeSync(fd, body);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e2;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function isStale(h: LockHolder, staleAfterMs: number | undefined): boolean {
  if (!h.pid) return h.ageMs > UNWRITTEN_GRACE_MS;
  if (!pidAlive(h.pid)) return true;
  // Short-lived locks only: a live pid this old is a recycled pid or a wedged holder.
  return staleAfterMs !== undefined && h.ageMs > staleAfterMs;
}

function sameHolder(a: LockHolder | null, b: LockHolder): boolean {
  return !!a && a.ino === b.ino && a.pid === b.pid && a.token === b.token;
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Try once to take the pid lock `file`. Returns the holder token (pass it to `releasePidLock`), or
 * null when a live process holds it. A stale lock (dead holder; or older than `staleAfterMs`) is
 * taken over under a separate guard file, so two contenders can never both remove it: the guard
 * holder re-checks that the lock is still the very file it judged stale (inode + pid + token) before
 * unlinking it, and a fresh lock can only be created after that unlink.
 * `bare` writes only the pid (no token): `tryLock`'s lock, released by `releaseLock`, not `releasePidLock`.
 */
export function acquirePidLock(file: string, opts: { staleAfterMs?: number; bare?: boolean } = {}): string | null {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const guard = `${file}.takeover`;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (createLockFile(file, token, opts.bare)) return token;
    const cur = readLockHolder(file);
    if (!cur) continue; // released meanwhile
    if (!isStale(cur, opts.staleAfterMs)) return null;
    if (!createLockFile(guard, token)) {
      const g = readLockHolder(guard);
      // A guard left by a contender that crashed inside its few-syscall critical section.
      if (g && (g.ageMs > GUARD_STALE_MS || (g.pid && !pidAlive(g.pid)))) {
        if (sameHolder(readLockHolder(guard), g)) fs.rmSync(guard, { force: true });
      }
      sleepSync(5 + Math.floor(Math.random() * 20));
      continue;
    }
    try {
      if (sameHolder(readLockHolder(file), cur)) fs.rmSync(file, { force: true });
      if (createLockFile(file, token, opts.bare)) return token;
    } finally {
      if (readLockHolder(guard)?.token === token) fs.rmSync(guard, { force: true });
    }
  }
  return null;
}

/** Remove the pid lock if (and only if) `token` still holds it. */
export function releasePidLock(file: string, token: string): void {
  const h = readLockHolder(file);
  if (h && h.pid === process.pid && h.token === token) fs.rmSync(file, { force: true });
}

/**
 * Run `fn` while holding the short-lived interprocess lock `file` (waits up to `timeoutMs`).
 * For brief read-modify-write sections; a holder that dies is taken over immediately, one that
 * keeps it past `staleAfterMs` is presumed wedged.
 */
export function withFileLock<T>(file: string, fn: () => T, opts: { timeoutMs?: number; staleAfterMs?: number } = {}): T {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  let token: string | null;
  while ((token = acquirePidLock(file, { staleAfterMs: opts.staleAfterMs ?? 30_000 })) === null) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for lock ${file}`);
    sleepSync(5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    releasePidLock(file, token);
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
