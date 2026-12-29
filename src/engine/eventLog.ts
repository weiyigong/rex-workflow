import fs from 'node:fs';
import path from 'node:path';
import type { NewEvent, RunEvent } from '../schema/events.ts';
import { nowIso } from './fsutil.ts';

/**
 * Append-only `events.jsonl` (ARCHITECTURE §2.2). Each append is one `write` of a full line
 * followed by fsync, so a crash can leave at most one partial trailing line, which `readEvents`
 * tolerates (and `EventLog.open` truncates before appending again). An append that fails leaves
 * nothing behind: what it threw for did not happen, now or after a restart. Where the disk does not
 * let that be made sure of, it throws `LogUncertain`, and nothing is appended until the file is as
 * it was before.
 */
export class LogUncertain extends Error {
  constructor(file: string, cause: unknown) {
    super(`${file}: it is not known whether this was recorded, and nothing more is until the log can be put right: ${(cause as Error).message}`, { cause });
    this.name = 'LogUncertain';
  }
}

export class EventLog {
  readonly file: string;
  private fd: number;
  /** The size it has to have again: what follows is of an append that failed, and could not be taken back for certain. */
  private uncertain: number | null = null;

  private constructor(file: string, fd: number) {
    this.file = file;
    this.fd = fd;
  }

  static open(file: string): EventLog {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    repairTrailingLine(file);
    // It has the task, the parameters and the PATH in it: nobody else's business, whatever the umask is.
    const fd = fs.openSync(file, 'a', 0o600);
    return new EventLog(file, fd);
  }

  append(e: NewEvent, at: string = nowIso()): RunEvent {
    // After close the fd number may already belong to another file: never write through it.
    if (this.fd < 0) throw new Error(`${this.file}: event log is closed`);
    const ev = { ...e, at } as RunEvent;
    const line = Buffer.from(JSON.stringify(ev) + '\n');
    if (this.uncertain !== null) this.undo(this.uncertain);
    const end = fs.fstatSync(this.fd).size;
    try {
      for (let at = 0; at < line.length; ) {
        const n = fs.writeSync(this.fd, line, at);
        if (n <= 0) throw new Error(`${this.file}: the disk took nothing of an event`);
        at += n;
      }
      fs.fsyncSync(this.fd);
    } catch (e) {
      this.undo(end);
      throw e;
    }
    return ev;
  }

  /** Back to `size`, on the disk too. */
  private undo(size: number): void {
    this.uncertain = size;
    try {
      fs.ftruncateSync(this.fd, size);
      fs.fsyncSync(this.fd);
    } catch (e) {
      throw new LogUncertain(this.file, e);
    }
    this.uncertain = null;
  }

  close(): void {
    if (this.fd < 0) return;
    try {
      if (this.uncertain !== null) this.undo(this.uncertain);
    } catch {
      /* the next one to open it reads what is there */
    }
    const fd = this.fd;
    this.fd = -1;
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

/** Read all complete events; a truncated or corrupt LAST line is ignored, corruption elsewhere throws. */
export function readEvents(file: string): RunEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const lines = text.split('\n');
  const out: RunEvent[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as RunEvent);
    } catch (e) {
      const isLast = lines.slice(i + 1).every((l) => !l.trim());
      if (isLast) break;
      throw new Error(`${file}:${i + 1}: corrupt event line: ${(e as Error).message}`);
    }
  }
  return out;
}

/** All of a log, also its last line. Null where not everything of it is known: it is missing or empty, cannot be read, or its end is torn. */
export function readWhole(file: string): RunEvent[] | null {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const events = readEvents(file);
    return text.endsWith('\n') && events.length === text.split('\n').filter((l) => l.trim()).length && events[0]?.t === 'run_started' ? events : null;
  } catch {
    return null;
  }
}

/** When the run of this log began, as its snapshots say it (`started_at`). Null: it has not. */
export function startedAtOf(file: string): string | null {
  return readEvents(file).find((e) => e.t === 'run_started')?.at ?? null;
}

const BLANK: ReadonlySet<number> = new Set(Buffer.from(' \t\r\n'));

/**
 * Drops a last line that `readEvents` ignores, with its newline or without, so that it does not end up between others,
 * where it would make the whole log unreadable. The next append starts on a line of its own.
 */
function repairTrailingLine(file: string): void {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  try {
    const all = fs.readFileSync(fd);
    let end = all.length;
    while (end > 0 && BLANK.has(all[end - 1]!)) end--;
    if (!end) return;
    const start = all.lastIndexOf(10, end - 1) + 1;
    try {
      JSON.parse(all.toString('utf8', start, end));
      if (all.includes(10, end)) return;
      fs.writeSync(fd, '\n', all.length); // whole, but for its newline
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      fs.ftruncateSync(fd, start);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
