import fs from 'node:fs';
import path from 'node:path';
import type { NewEvent, RunEvent } from '../schema/events.ts';
import { nowIso } from './fsutil.ts';

/**
 * Append-only `events.jsonl` (ARCHITECTURE §2.2). Each append is one `write` of a full line
 * followed by fsync, so a crash can leave at most one partial trailing line, which `readEvents`
 * tolerates (and `EventLog.open` truncates before appending again). An append that fails leaves
 * nothing behind: what it threw for did not happen, now or after a restart.
 */
export class EventLog {
  readonly file: string;
  private fd: number;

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
    const end = fs.fstatSync(this.fd).size;
    try {
      for (let at = 0; at < line.length; ) at += fs.writeSync(this.fd, line, at);
      fs.fsyncSync(this.fd);
    } catch (e) {
      this.undo(end);
      throw e;
    }
    return ev;
  }

  /** Back to `size`. If not even that can be done, nothing more is written after what may be half a line. */
  private undo(size: number): void {
    try {
      fs.ftruncateSync(this.fd, size);
    } catch {
      this.close();
    }
  }

  close(): void {
    if (this.fd < 0) return;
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

/** When the run of this log began, as its snapshots say it (`started_at`). Null: it has not. */
export function startedAtOf(file: string): string | null {
  return readEvents(file).find((e) => e.t === 'run_started')?.at ?? null;
}

/** Drop a partial trailing line left by a crash so new appends start on a clean line. */
function repairTrailingLine(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  if (!text.length || text.endsWith('\n')) return;
  const lastNl = text.lastIndexOf('\n');
  const tail = text.slice(lastNl + 1);
  try {
    JSON.parse(tail);
    fs.appendFileSync(file, '\n'); // complete JSON missing only its newline
  } catch {
    fs.truncateSync(file, Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8'));
  }
}
