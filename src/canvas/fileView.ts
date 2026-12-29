/**
 * Files read inside the canvas, for when no Rex pane can show them: plain text, the start of each file
 * only, in a box that scrolls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ITER_FILES } from '../engine/paths.ts';
import { readChecked } from '../engine/runFiles.ts';
import { plainLine } from '../engine/shellLog.ts';
import type { Screen } from './buffer.ts';
import type { Palette } from './renderer.ts';
import type { Key } from './term.ts';
import { boxScrollKey, boxScrollWheel, drawBox, newBoxScroll } from './widgets.ts';

const MAX_BYTES = 256 * 1024;
const MAX_LINES = 2000;
/** A line longer than this keeps only its start: cleaning up one full of backspaces takes ever longer. */
const MAX_LINE = 16 * 1024;

const CONTROL = /[\x00-\x1f\x7f-\x9f]|\p{Bidi_Control}/gu;

/** A line of a text that people judge: nothing in it is lost, and what cannot be printed shows as `^M` or `<U+202E>`. */
function exactLine(raw: string): string {
  const s = raw.split('\t').reduce((a, b) => a + ' '.repeat(8 - (a.length % 8)) + b);
  return s.replace(CONTROL, (c) => {
    const code = c.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? `^${String.fromCharCode(code ^ 0x40)}` : `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

interface HeadOptions {
  maxBytes?: number;
  maxLines?: number;
  /** The output of a command, where a \r or a backspace overwrites what was before it, as on a terminal. */
  log?: boolean;
}

/** The start of a file of a run. `root`: the folder of that run (`runRoot`); a file that is not in it is not read. */
export const readHead = (file: string, root: string | null, o: HeadOptions = {}) => readChecked(file, root, (fd) => headOf(fd, o));

export function headOf(fd: number, { maxBytes = MAX_BYTES, maxLines = MAX_LINES, log = false }: HeadOptions = {}): { lines: string[]; cut: boolean } {
  const buf = Buffer.alloc(maxBytes + 1);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  // A character cut in two at the end reads as U+FFFD.
  const text = buf.toString('utf8', 0, Math.min(n, maxBytes)).replace(/\u{FFFD}$/u, '');
  const lines = text.split('\n');
  while (lines.length > 1 && !lines.at(-1)) lines.pop();
  return {
    lines: lines.slice(0, maxLines).map((l) => (log ? plainLine : exactLine)(l.slice(0, MAX_LINE))),
    cut: n > maxBytes || lines.length > maxLines || lines.some((l) => l.length > MAX_LINE),
  };
}

export class FileView {
  private readonly lines: string[];
  private readonly scroll = newBoxScroll();

  /** `root`: the folder of the run that they are files of. In the place of one that is not to be read is why. */
  constructor(label: string, files: readonly string[], root: string | null) {
    this.lines = [label, '', ...files.flatMap((file) => [`▸ ${path.basename(file)}`, ...contents(file, root), '']), '↑↓ PgUp PgDn scroll · Esc closes'];
  }

  key(k: Key): 'close' | null {
    if (k.kind === 'key' ? k.name === 'esc' : k.ch === 'q' && !k.ctrl && !k.alt) return 'close';
    boxScrollKey(this.scroll, k);
    return null;
  }

  wheel(d: -1 | 0 | 1): void {
    boxScrollWheel(this.scroll, d);
  }

  draw(scr: Screen, p: Palette): void {
    drawBox(scr, p, this.lines, { wrap: true, scroll: this.scroll });
  }
}

function contents(file: string, root: string | null): string[] {
  try {
    const { lines, cut } = readHead(file, root, { log: path.basename(file) === ITER_FILES.shellLog });
    return cut ? [...lines, `… cut here. The whole file: ${plainLine(file)}`] : lines;
  } catch (e) {
    return [`cannot be read: ${plainLine((e as Error).message)}`];
  }
}
