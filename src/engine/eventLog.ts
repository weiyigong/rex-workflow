import fs from 'node:fs';
import path from 'node:path';
import type { NewEvent, RunEvent } from '../schema/events.ts';
import { nowIso } from './fsutil.ts';

/**
 * Append-only `events.jsonl` (ARCHITECTURE §2.2). Each append is one `write` of a full line
 * followed by fsync, so a crash can leave at most one partial trailing line, which `readEvents`
 * tolerates (and `EventLog.open` truncates before appending again).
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
    const fd = fs.openSync(file, 'a', 0o644);
    return new EventLog(file, fd);
  }

  append(e: NewEvent, at: string = nowIso()): RunEvent {
    // After close the fd number may already belong to another file: never write through it.
    if (this.fd < 0) throw new Error(`${this.file}: event log is closed`);
    const ev = { ...e, at } as RunEvent;
    fs.writeSync(this.fd, JSON.stringify(ev) + '\n');
    fs.fsyncSync(this.fd);
    return ev;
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
