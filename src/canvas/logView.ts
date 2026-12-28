/**
 * The live shell log: the end of one iteration's `shell.log` with its status and elapsed time. `LogView`
 * is the state and drawing, shared by `rex-wf log` (its own floating Rex pane) and the canvas, which
 * shows it inline when there is no Rex to open a pane. All text goes through `plainLine` and Screen.
 */
import { type ShellProgress, ShellWatch } from '../engine/shellLog.ts';
import type { RunPaths } from '../engine/paths.ts';
import { Screen, clusterWidth, fit, fitTail, graphemes, textWidth } from './buffer.ts';
import { duration } from './listView.ts';
import { type Palette, palette } from './renderer.ts';
import { type Key, Term, isDark } from './term.ts';
import type { Rect } from './widgets.ts';

const POLL_MS = 300;

export class LogView {
  readonly watch: ShellWatch;
  readonly label: string;
  /** Top row of the text while the user reads back: a line and a wrapped row in it. null: follow the end. */
  private at: { line: number; row: number } | null = null;
  /** Wrapped rows of the text for one width. */
  private rows: { line: number; row: number; text: string }[] = [];
  private rowsFor = '';
  private page = 1;
  private version = 0;

  constructor(paths: RunPaths, node: string, iter: number, label: string) {
    this.watch = new ShellWatch(paths, node, iter);
    this.label = label;
    this.poll();
  }

  /** True when there is something new to draw. A finished step stays as it ended. */
  poll(): boolean {
    const changed = this.watch.poll();
    if (changed) this.version++;
    return changed || this.watch.progress.state === 'running';
  }

  get following(): boolean {
    return this.at === null;
  }

  private wrapTo(width: number): void {
    const key = `${this.version}:${width}`;
    if (key === this.rowsFor) return;
    this.rowsFor = key;
    const { lines, first } = this.watch.tail;
    this.rows = lines.flatMap((l, i) => cutRows(l, width).map((text, row) => ({ line: first + i, row, text })));
  }

  /** Index of the first row shown. */
  private top(): number {
    const max = Math.max(0, this.rows.length - this.page);
    const at = this.at;
    if (!at) return max;
    const i = this.rows.findIndex((r) => r.line > at.line || (r.line === at.line && r.row >= at.row));
    return i < 0 ? max : Math.min(i, max);
  }

  private scrollTo(i: number): void {
    const max = Math.max(0, this.rows.length - this.page);
    const r = i >= max ? undefined : this.rows[Math.max(0, i)];
    this.at = r ? { line: r.line, row: r.row } : null; // scrolled back to the end: follow again
  }

  wheel(d: -1 | 0 | 1): void {
    if (d) this.scrollTo(this.top() + d * 3);
  }

  key(k: Key): 'close' | null {
    if (k.kind === 'key') {
      if (k.name === 'esc') return 'close';
      const d = { up: -1, down: 1, pgup: 1 - this.page, pgdn: this.page - 1, home: -Infinity, end: Infinity }[k.name as string];
      if (d !== undefined) this.scrollTo(this.top() + d);
    } else if (!k.alt && (k.ctrl ? k.ch === 'c' : k.ch === 'q')) return 'close';
    else if (!k.ctrl && !k.alt) {
      if (k.ch === 'k' || k.ch === 'j') this.scrollTo(this.top() + (k.ch === 'j' ? 1 : -1));
      else if (k.ch === 'g') this.scrollTo(0);
      else if (k.ch === 'G') this.scrollTo(Infinity);
    }
    return null;
  }

  draw(scr: Screen, p: Palette, r: Rect, now = Date.now()): void {
    const { progress, tail, iter } = this.watch;
    scr.fill(r.x, r.y, r.w, r.h, ' ');
    if (r.h < 3 || r.w < 8) return;
    const bar = { bg: p.barBg };
    scr.fill(r.x, r.y, r.w, 1, ' ', bar);
    const end = r.x + r.w;
    let x = scr.text(r.x + 1, r.y, fit(this.label, Math.max(4, r.w - 34)), { ...bar, bold: true }, r.w - 1);
    x = scr.text(x + 1, r.y, `iter ${iter}`, { ...bar, fg: p.dim }, end - x - 1);
    const s = badge(progress, p);
    x = scr.text(x + 2, r.y, s.text, { ...bar, fg: s.color, bold: true }, end - x - 2);
    if (progress.started_at) scr.text(x + 2, r.y, duration(progress, now), { ...bar, fg: p.dim }, end - x - 2);

    const y = r.y + 1;
    this.page = r.h - 2;
    this.wrapTo(r.w - 1);
    const top = this.top();
    if (!this.rows.length) scr.text(r.x + 1, y, tail.refused ? `the log is ${tail.refused}` : tail.exists || progress.finished_at ? '(no output)' : 'waiting for output…', { fg: tail.refused ? p.error : p.dim }, r.w - 1);
    for (let i = 0; i < this.page && top + i < this.rows.length; i++) scr.text(r.x, y + i, this.rows[top + i]!.text);
    if (top > 0) scr.put(end - 1, y, '↑', { fg: p.dim });
    if (top + this.page < this.rows.length) scr.put(end - 1, y + this.page - 1, '↓', { fg: p.dim });

    const foot = r.y + r.h - 1;
    scr.fill(r.x, foot, r.w, 1, ' ', bar);
    const keys = `${this.at ? '[G] follow' : progress.finished_at ? 'finished' : 'following'}  ↑↓ scroll  [q] close`;
    x = scr.text(r.x + 1, foot, keys, { ...bar, fg: this.at ? p.accent : p.dim }, r.w - 1);
    if (tail.refused) return void scr.text(x + 3, foot, `the log is ${tail.refused}`, { ...bar, fg: p.error }, end - x - 3);
    if (tail.cut) x = scr.text(x + 3, foot, 'only the end is shown · all of it:', { ...bar, fg: p.quiet }, end - x - 3) - 2;
    if (end - x > 16) scr.text(x + 3, foot, fitTail(tail.file, end - x - 4), { ...bar, fg: p.dim });
  }
}

function badge(s: ShellProgress, p: Palette): { text: string; color: string } {
  if (s.state === 'running') return { text: `● ${s.text}`, color: p.working };
  if (s.state === 'ok') return { text: `✓ ${s.text}`, color: p.ok };
  if (s.state === 'failed') return { text: `✗ ${s.text}`, color: p.error };
  return { text: `${s.state === 'waiting' ? '…' : '⊘'} ${s.text}`, color: p.dim };
}

/** A line cut into rows of `width` cells (not at words: a log is read as it was printed). */
export function cutRows(s: string, width: number): string[] {
  if (textWidth(s) <= width) return [s];
  const out: string[] = [];
  let row = '';
  let w = 0;
  for (const g of graphemes(s)) {
    const cw = clusterWidth(g);
    if (w + cw > width && row) {
      out.push(row);
      row = '';
      w = 0;
    }
    row += g;
    w += cw;
  }
  return [...out, row];
}

/** `rex-wf log`: the view alone in this terminal, until q / Esc or the pane goes away. */
export async function runLogView(view: LogView, term = new Term()): Promise<void> {
  const scr = new Screen(80, 24);
  let p = palette(true);
  const render = () => {
    view.draw(scr, p, { x: 0, y: 0, w: scr.cols, h: scr.rows });
    const out = scr.flush();
    if (out) term.write(out);
  };
  let close!: () => void;
  const closed = new Promise<void>((resolve) => (close = resolve));
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
  const restore = () => term.leave();
  let timer: NodeJS.Timeout | undefined;
  process.on('exit', restore);
  for (const s of signals) process.on(s, close);
  try {
    term.enter();
    term.on('hangup', close);
    term.on('key', (k) => (view.key(k) === 'close' ? close() : render()));
    term.on('mouse', (m) => m.wheel && (view.wheel(m.wheel), render()));
    term.on('resize', ({ cols, rows }) => (scr.resize(cols, rows), render()));
    const theme = await term.probeTheme();
    p = palette(isDark(theme.bg), theme);
    scr.resize(term.cols, term.rows);
    render();
    timer = setInterval(() => view.poll() && render(), POLL_MS);
    await closed;
  } finally {
    clearInterval(timer);
    term.leave();
    process.off('exit', restore);
    for (const s of signals) process.off(s, close);
  }
}
