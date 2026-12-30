/**
 * One copied reply over the whole screen: read it, choose the lines to keep, keep it or leave it out.
 * Only the copy is shown and trimmed; the tab it came from is not involved any more.
 */
import { paneAgent } from '../engine/panes.ts';
import { type Capture, NOT_FOUND, NO_ANSWER, captureSize } from '../engine/replies.ts';
import { plainName } from '../engine/runInputs.ts';
import { type Screen, fit, wrap } from './buffer.ts';
import { cutRows } from './logView.ts';
import type { Palette } from './renderer.ts';
import type { Key, Mouse } from './term.ts';

export class ReplyReview {
  readonly capture: Capture;
  /** The lines to keep, both included: the latest answer until the user changes it. */
  from: number;
  to: number;
  private rows: { line: number; text: string }[] = [];
  private width = 0;
  /** Row of the cursor: it starts where the latest answer does, else at the end. */
  private at = Infinity;
  private top = 0;
  private started = false;
  private page = 10;
  private bodyY = 0;

  constructor(capture: Capture) {
    this.capture = capture;
    ({ from: this.from, to: this.to } = capture.answer);
  }

  text(): string {
    return this.kept().join('\n');
  }

  private kept(): string[] {
    return this.capture.lines.slice(this.from, this.to + 1);
  }

  private wrapTo(width: number): void {
    if (width === this.width) return;
    const line = this.rows[this.at]?.line;
    this.width = width;
    this.rows = this.capture.lines.flatMap((l, line) => cutRows(l, width).map((text) => ({ line, text })));
    const first = !this.started && this.capture.answer.found;
    this.started = true;
    const to = first ? this.from : line;
    this.move(to === undefined ? this.at : this.rows.findIndex((r) => r.line === to));
    if (first) this.top = Math.max(0, this.at - 2); // enough above it to see that it starts there
  }

  private move(to: number): void {
    this.at = Math.max(0, Math.min(this.rows.length - 1, to));
  }

  key(k: Key): 'keep' | 'drop' | null {
    if (k.kind === 'key') {
      if (k.name === 'esc') return 'drop';
      if (k.name === 'enter') return this.text().trim() ? 'keep' : null;
      const d = { up: -1, down: 1, pgup: 1 - this.page, pgdn: this.page - 1, home: -Infinity, end: Infinity }[k.name as string];
      if (d !== undefined) this.move(this.at + d);
      return null;
    }
    if (k.ctrl || k.alt) return null;
    const line = this.rows[this.at]?.line ?? 0;
    if (k.ch === 'x' || k.ch === 'q') return 'drop';
    if (k.ch === 'k' || k.ch === 'j') this.move(this.at + (k.ch === 'j' ? 1 : -1));
    else if (k.ch === 'g') this.move(0);
    else if (k.ch === 'G') this.move(Infinity);
    else if (k.ch === 's') [this.from, this.to] = [line, Math.max(line, this.to)];
    else if (k.ch === 'e') [this.from, this.to] = [Math.min(line, this.from), line];
    else if (k.ch === 'a') [this.from, this.to] = [0, this.capture.lines.length - 1];
    return null;
  }

  mouse(m: Mouse): void {
    if (m.wheel) this.move(this.at + m.wheel * 3);
    else if (!m.release && m.y >= this.bodyY && m.y < this.bodyY + this.page) this.move(this.top + m.y - this.bodyY);
  }

  draw(scr: Screen, p: Palette): void {
    const w = scr.cols;
    scr.fill(0, 0, w, scr.rows, ' ');
    const bar = { bg: p.barBg };
    scr.fill(0, 0, w, 1, ' ', bar);
    const { pane, lines, cut } = this.capture;
    const kept = this.kept();
    const all = kept.length === lines.length;
    scr.text(1, 0, fit(`Reply from "${plainName(pane.label)}" (${paneAgent(pane)}) · keeping ${all ? 'all' : `${kept.length} of`} ${captureSize(all ? lines : kept).replace(/^\d+ lines?/, `${lines.length} line${lines.length === 1 ? '' : 's'}`)}`, w - 2), { ...bar, bold: true });
    const { found, from, to } = this.capture.answer;
    const none = to < from; // no answer on it: nothing is kept until the user picks lines
    const said = none ? (kept.length ? null : `! This tab ${NO_ANSWER}. [x] leaves it out, [a] takes all.`) : found ? (this.from === from && this.to === to ? 'The last answer is selected; the rest, dimmed, is left out. [a] takes all.' : null) : `! ${NOT_FOUND[0]!.toUpperCase()}${NOT_FOUND.slice(1)}.`;
    const warn = [...(cut ? wrap(`! May be cut off: ${cut}`, w - 2).slice(0, 2) : []), ...(said ? wrap(said, w - 2).slice(0, 2) : [])];
    warn.forEach((l, i) => scr.text(1, 1 + i, l, { fg: p.needs, bold: true }));
    this.bodyY = 1 + warn.length;
    this.page = Math.max(1, scr.rows - this.bodyY - 1);
    this.wrapTo(Math.max(1, w - 3));
    this.move(this.at);
    this.top = Math.max(0, Math.min(this.top, this.at, this.rows.length - this.page));
    if (this.at >= this.top + this.page) this.top = this.at - this.page + 1;
    for (let i = 0; i < this.page; i++) {
      const r = this.rows[this.top + i];
      if (!r) break;
      const y = this.bodyY + i;
      const keep = r.line >= this.from && r.line <= this.to;
      const bg = this.top + i === this.at ? { bg: p.selBg } : {};
      if (this.top + i === this.at) scr.fill(0, y, w, 1, ' ', bg);
      if (keep) scr.put(0, y, '▌', { ...bg, fg: p.accent });
      scr.text(2, y, r.text, { ...bg, fg: keep ? p.fg : this.top + i === this.at ? p.sel.dim : p.dim });
    }
    const foot = scr.rows - 1;
    scr.fill(0, foot, w, 1, ' ', bar);
    scr.text(1, foot, fit('[Enter] keep it · [x] leave it out · ↑↓ move · [s] start here · [e] end here · [a] all', w - 2), { ...bar, fg: p.accent, bold: true });
  }
}
