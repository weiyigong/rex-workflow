/**
 * Files read inside the canvas, for when no Rex pane can show them: plain text, the start of each file
 * only, in a box that scrolls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { plainLine } from '../engine/shellLog.ts';
import type { Screen } from './buffer.ts';
import type { Palette } from './renderer.ts';
import type { Key } from './term.ts';
import { boxScrollKey, boxScrollWheel, drawBox, newBoxScroll } from './widgets.ts';

const MAX_BYTES = 256 * 1024;
const MAX_LINES = 2000;
/** A line longer than this keeps only its start: cleaning up one full of backspaces takes ever longer. */
const MAX_LINE = 16 * 1024;

/** `overwrite`: a \r or a backspace takes back what was before it, as in a log. Without, nothing in a line can. */
export function readHead(file: string, { maxBytes = MAX_BYTES, maxLines = MAX_LINES, overwrite = true } = {}): { lines: string[]; cut: boolean } {
  if (!fs.statSync(file).isFile()) throw new Error('not a file');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    // A character cut in two at the end reads as U+FFFD.
    const text = buf.toString('utf8', 0, Math.min(n, maxBytes)).replace(/\u{FFFD}$/u, '');
    const lines = text.trimEnd().split('\n');
    return {
      lines: lines.slice(0, maxLines).map((l) => plainLine(overwrite ? l.slice(0, MAX_LINE) : l.slice(0, MAX_LINE).replace(/[\r\x08]/g, ' '))),
      cut: n > maxBytes || lines.length > maxLines || lines.some((l) => l.length > MAX_LINE),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export class FileView {
  private readonly lines: string[];
  private readonly scroll = newBoxScroll();

  constructor(label: string, files: readonly string[]) {
    this.lines = [label, '', ...files.flatMap((file) => [`▸ ${path.basename(file)}`, ...contents(file), '']), '↑↓ PgUp PgDn scroll · Esc closes'];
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

function contents(file: string): string[] {
  try {
    const { lines, cut } = readHead(file);
    return cut ? [...lines, `… cut here. The whole file: ${plainLine(file)}`] : lines;
  } catch (e) {
    return [`cannot be read: ${plainLine((e as Error).message)}`];
  }
}
