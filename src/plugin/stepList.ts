/**
 * What both blocks are: a list of steps with a selection, a header that says whether the data is
 * current, a footer and a help box with the keys that work now, and the mouse. Read-only: the only
 * things it can start are a jump to a pane and a refresh.
 */
import { PassThrough } from 'node:stream';
import { Screen, type Style, fit, textWidth, wrap } from '../canvas/buffer.ts';
import { type Palette, palette } from '../canvas/renderer.ts';
import { type Key, type Mouse, Term } from '../canvas/term.ts';
import { ThemeProbe } from '../canvas/theme.ts';
import { type BoxScroll, type Rect, boxScrollKey, boxScrollWheel, clampList, drawBox, drawList, listHit, listKey, listWheel, newBoxScroll, newList } from '../canvas/widgets.ts';
import { attentionReason } from '../schema/attention.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import { ACTIONS, type ActionName, Keymap, isAction } from './keymap.ts';
import { type Navigator, type Outcome, type Step, isPendingGate, paneOf } from './navigator.ts';
import { type BlockContext, type KeyBinding, MethodError, type PluginBlock, type Size } from './rexProtocol.ts';

/** A line of the list. The lines of one step share it; the first of them is the selectable one. */
export interface Line {
  selectable: boolean;
  step: Step | null;
  draw(r: Rect, y: number, look: { selected: boolean; hover: boolean }): void;
}

/** All that is saved: how the block looks, nothing about what the runs do. */
export interface Preferences {
  selected: string | null;
  filter: boolean;
}

export interface BlockDeps {
  feed: DaemonFeed;
  navigator: Pick<Navigator, 'open' | 'canvas'>;
  now?: () => number;
}

type Hover = { kind: 'step' | 'button'; key: string } | { kind: 'hint'; action: ActionName } | null;

const MESSAGE_MS = 8000;
const MESSAGE_LINES = 3;
const FOOTER: ActionName[] = ['open_selected', 'focus_selected', 'toggle_filter', 'refresh', 'toggle_help'];
/** Pointer moves without a button (hover), which Term does not ask for. */
const HOVER = { on: '\x1b[?1003h', off: '\x1b[?1003l' };

/** All blocks share one process, so no terminal may ask for more than this. A larger one is drawn in part. */
const MAX_COLS = 512;
const MAX_ROWS = 256;
const MAX_CELLS = 65_536;

export function boundedSize(cols: number, rows: number): { cols: number; rows: number } {
  const within = (n: number, max: number) => (Number.isNaN(n) ? 1 : Math.max(1, Math.min(max, Math.floor(n))));
  const c = within(cols, MAX_COLS);
  return { cols: c, rows: Math.min(within(rows, MAX_ROWS), Math.floor(MAX_CELLS / c)) };
}

export function readPreferences(saved: unknown): Preferences {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Partial<Record<keyof Preferences, unknown>>;
  return { selected: typeof s.selected === 'string' && s.selected.length <= 512 ? s.selected : null, filter: s.filter === true };
}

export abstract class StepListBlock implements PluginBlock {
  protected readonly ctx: BlockContext;
  protected readonly feed: DaemonFeed;
  protected readonly now: () => number;
  protected readonly scr = new Screen(80, 24);
  protected p: Palette = palette(true);
  /** On: decisions only (Needs You), all steps (Monitor). */
  protected filter: boolean;

  private readonly navigator: BlockDeps['navigator'];
  private readonly keymap = new Keymap();
  private readonly unwatch: () => void;
  private term: Term | null = null;
  private lines: Line[] = [];
  private selected: string | null;
  /** The user selected it: only then is it saved, and only then does a second click open it. */
  private chosen: boolean;
  private readonly list = newList();
  private hover: Hover = null;
  private help: BoxScroll | null = null;
  private message: { text: string; ok: boolean; until: number } | null = null;
  /** What is being opened. */
  private busy: string | null = null;
  /** How the last opening ended. */
  private last: Outcome | null = null;
  private hints: { action: ActionName; x: number; w: number }[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(ctx: BlockContext, deps: BlockDeps, saved: unknown) {
    const prefs = readPreferences(saved);
    this.ctx = ctx;
    this.feed = deps.feed;
    this.navigator = deps.navigator;
    this.now = deps.now ?? Date.now;
    this.selected = prefs.selected;
    this.chosen = prefs.selected !== null;
    this.filter = prefs.filter;
    this.unwatch = deps.feed.watch(() => this.update());
  }

  protected abstract readonly name: string;
  /** Beside the name in the header. */
  protected abstract summary(): string;
  protected abstract build(): Line[];
  /** Shown instead of an empty list. */
  protected abstract empty(): string;
  /** Whether a time on the screen is running. */
  protected abstract ticking(): boolean;
  protected abstract filterName(): string;
  /** After each change of the runs, before the list is built. */
  protected observe(): void {}

  // --- from Rex -------------------------------------------------------------------------------------

  open(size: Size): void {
    this.closeTerm();
    const output = new PassThrough({ encoding: 'utf8' });
    output.on('data', (s: string) => this.ctx.write(s));
    const term = new Term(new PassThrough() as never, output as never);
    this.term = term;
    const themes = new ThemeProbe();
    const theme = async (reported: boolean | null) => {
      const t = await themes.read(term, reported);
      if (!t || term !== this.term) return;
      this.p = palette(t.dark);
      this.update();
    };
    term.on('key', (k) => this.onKey(k));
    term.on('mouse', (m) => this.onMouse(m));
    term.on('theme', (dark) => void theme(dark));
    term.on('focus', (inFocus) => {
      if (inFocus) return void theme(null);
      this.hover = null;
      this.draw();
    });
    term.on('resize', ({ cols, rows }) => this.setSize(cols, rows));
    term.enter();
    term.write(HOVER.on);
    const { cols, rows } = boundedSize(size.cols, size.rows);
    this.scr.resize(cols, rows);
    this.update();
    void theme(null);
  }

  resize(size: Size): void {
    this.setSize(size.cols, size.rows);
  }

  private setSize(w: number, h: number): void {
    const { cols, rows } = boundedSize(w, h);
    if (cols === this.scr.cols && rows === this.scr.rows) return;
    this.scr.resize(cols, rows);
    this.draw();
  }

  input(data: string): void {
    this.term?.feed(data);
  }

  keysChanged(keys: KeyBinding[]): void {
    this.keymap.set(keys);
    this.update();
  }

  save(): Preferences {
    return { selected: this.chosen ? this.selected : null, filter: this.filter };
  }

  close(): void {
    this.unwatch();
    this.closeTerm();
  }

  private closeTerm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.term?.write(HOVER.off);
    this.term?.leave();
    this.term = null;
  }

  call(method: string, args: Record<string, unknown>): unknown {
    if (!isAction(method)) throw new MethodError('not_found', `no method ${method}`);
    return this.act(method, args);
  }

  // --- what it can do -------------------------------------------------------------------------------

  private act(action: ActionName, args: Record<string, unknown> = {}): unknown {
    if (action !== 'toggle_help' && action !== 'list') this.help = null;
    switch (action) {
      case 'list':
        return this.data();
      case 'select':
        return this.selectKey(args.key);
      case 'select_next':
        return this.move(1);
      case 'select_previous':
        return this.move(-1);
      case 'open_selected':
        return this.go('open');
      case 'focus_selected':
        return this.go('canvas');
      case 'toggle_filter':
        this.filter = !this.filter;
        this.ctx.checkpoint();
        this.update();
        return { filter: this.filterName() };
      case 'refresh':
        return this.refresh();
      case 'toggle_help':
        this.help = this.help ? null : newBoxScroll();
        this.draw();
        return { shown: !!this.help };
    }
  }

  private steps(): Step[] {
    return this.lines.flatMap((l) => (l.selectable && l.step ? [l.step] : []));
  }

  /** The selected step, if it is still listed. Never another one in its place. */
  private current(): Step | null {
    return this.steps().find((s) => s.key === this.selected) ?? null;
  }

  private data(): object {
    return {
      link: this.feed.link,
      seen_at: this.feed.seenAt === null ? null : new Date(this.feed.seenAt).toISOString(),
      filter: this.filterName(),
      selected: this.current()?.key ?? null,
      opening: this.busy,
      last: this.last,
      items: this.steps().map(({ key, run, node: n }) => ({
        key, run_id: run.run_id, workflow: run.workflow, node_id: n.id, iter: n.iter, label: n.label || n.id, type: n.type, status: n.status,
        provider: n.provider ?? null, reason: attentionReason(n), pending_gate: isPendingGate(n), block_id: n.block_id ?? null, started_at: n.started_at ?? null,
      })),
    };
  }

  private selectKey(key: unknown): object {
    if (!this.steps().some((s) => s.key === key)) throw new MethodError('not_found', `${String(key)} is not in the list`);
    this.select(key as string);
    return { selected: this.selected };
  }

  private select(key: string): void {
    this.message = null;
    if (key !== this.selected || !this.chosen) {
      this.selected = key;
      this.chosen = true;
      this.ctx.emit('selection_changed', { key });
      this.ctx.checkpoint();
    }
    this.follow();
    this.draw();
  }

  /** Put the cursor of the list on the selected step. */
  private follow(): void {
    const at = this.lines.findIndex((l) => l.selectable && l.step?.key === this.selected);
    if (at >= 0) this.list.cursor = at;
  }

  private move(by: 1 | -1): object {
    const steps = this.steps();
    const at = steps.findIndex((s) => s.key === this.selected);
    // With nothing selected, what is nearest to where the selection was.
    const to = at < 0 ? this.nearest() : steps[Math.max(0, Math.min(steps.length - 1, at + by))];
    if (to) this.select(to.key);
    return { selected: this.current()?.key ?? null };
  }

  private nearest(): Step | null {
    return this.lines[this.list.cursor]?.step ?? this.steps()[0] ?? null;
  }

  private async refresh(): Promise<object> {
    await this.feed.refresh().catch((e: Error) => this.say(e.message, false));
    this.draw();
    return { link: this.feed.link, items: this.steps().length };
  }

  /**
   * Starts on the way and answers at once. A method must never wait for Rex: Rex saves a block only
   * between two of its calls, and everything it is asked about the session waits for the save, so a call
   * that asks Rex something can hang until all of them time out.
   */
  private go(where: 'open' | 'canvas'): Promise<Outcome> | Outcome | { status: 'opening'; key: string } {
    if (this.busy) return { status: 'busy', message: `still opening ${this.busy}` };
    const step = this.current();
    if (!step) return this.arrived({ status: 'stale', message: this.selected && this.steps().length ? `${this.selected} is no longer in the list; choose another step` : 'nothing is selected' });
    this.busy = step.key;
    this.last = null;
    this.say(`opening ${step.node.label || step.node.id}…`, true);
    void this.navigator[where](this.ctx.id, step)
      .catch((e: Error): Outcome => ({ status: 'failed', message: `could not open it: ${e.message.split('\n')[0]}` }))
      .then((r) => this.arrived(r));
    return { status: 'opening', key: step.key };
  }

  private async arrived(r: Outcome): Promise<Outcome> {
    if (r.status === 'stale') {
      // Show what is true now. The next step is only marked: opening it takes another key.
      await this.feed.refresh().catch(() => undefined);
      if (!this.current()) {
        const saved = this.chosen;
        this.mark(this.nearest());
        if (saved) this.ctx.checkpoint(); // or a restart would bring the old choice back
      }
    }
    this.busy = null;
    this.last = r;
    this.ctx.emit('opened', { status: r.status, message: r.message });
    this.say(r.message, r.status === 'focused');
    return r;
  }

  /** Select for the user, who did not choose it. */
  private mark(step: Step | null): void {
    this.selected = step?.key ?? null;
    this.chosen = false;
    this.follow();
  }

  private say(text: string, ok: boolean): void {
    this.message = { text, ok, until: this.now() + MESSAGE_MS };
    this.draw();
  }

  // --- input ----------------------------------------------------------------------------------------

  private onKey(k: Key): void {
    const bound = this.keymap.find(k);
    if (this.help && !bound) {
      if (k.kind === 'key' && k.name === 'esc') this.help = null;
      else boxScrollKey(this.help, k);
      return this.draw();
    }
    if (bound) return this.run(bound.action, bound.args);
    // The keys no action has: up, down, j and k only work as they are bound.
    if (k.kind === 'key' && ['pgup', 'pgdn', 'home', 'end'].includes(k.name) && listKey(this.list, this.lines, k, this.listRect().h) === 'moved') this.selectCursor();
  }

  /** For a key or a click: there is no caller to tell about a failure. */
  private run(action: string, args?: Record<string, unknown>): void {
    try {
      if (isAction(action)) void Promise.resolve(this.act(action, args)).catch((e: Error) => this.say(e.message, false));
    } catch (e) {
      this.say((e as Error).message, false);
    }
  }

  private selectCursor(): void {
    const step = this.lines[this.list.cursor]?.step;
    if (step) this.select(step.key);
  }

  /** What is under the pointer. A row has its button while it is selected or the pointer is on it (`moving`). */
  private at(m: Pick<Mouse, 'x' | 'y'>, moving: boolean): Hover {
    if (m.y === this.scr.rows - 1) {
      const hint = this.hints.find((h) => m.x >= h.x && m.x < h.x + h.w);
      return hint ? { kind: 'hint', action: hint.action } : null;
    }
    const r = this.listRect();
    const i = listHit(this.list, this.lines, r, m);
    const line = i === null ? null : this.lines[i];
    if (!line?.step) return null;
    const { key } = line.step;
    const button = moving || key === this.selected || (!!this.hover && 'key' in this.hover && this.hover.key === key);
    return { kind: button && line.selectable && m.x >= r.x + r.w - buttonText(line.step).length ? 'button' : 'step', key };
  }

  private onMouse(m: Mouse): void {
    if (this.help) {
      if (m.wheel) boxScrollWheel(this.help, m.wheel);
      else if (!m.release && !m.drag) this.help = null;
      return this.draw();
    }
    if (m.wheel) {
      const { cursor } = this.list;
      listWheel(this.list, this.lines, this.listRect().h, m.wheel);
      if (this.list.cursor !== cursor) return this.selectCursor();
      return this.draw();
    }
    const at = this.at(m, m.drag);
    if (m.drag) {
      if (JSON.stringify(at) === JSON.stringify(this.hover)) return;
      this.hover = at;
      return this.draw();
    }
    if (m.release || m.button !== 0 || !at) return;
    if (at.kind === 'hint') return this.run(at.action);
    const again = this.chosen && at.key === this.selected;
    this.select(at.key);
    if (at.kind === 'button' || again) this.run('open_selected');
  }

  // --- drawing --------------------------------------------------------------------------------------

  private listRect(): Rect {
    const below = 1 + this.messageLines().length;
    return { x: 0, y: 1, w: this.scr.cols, h: Math.max(0, this.scr.rows - 1 - below) };
  }

  private messageLines(): string[] {
    return this.message ? wrap(this.message.text, Math.max(10, this.scr.cols - 2)).slice(0, Math.min(MESSAGE_LINES, Math.max(1, this.scr.rows - 4))) : [];
  }

  /** The runs, the filter or the colours changed. */
  protected update(): void {
    this.observe();
    this.lines = this.build();
    const steps = this.steps();
    // A selection that is gone stays gone until the user acts, so that a key pressed at that moment
    // never opens what moved into its place. Only an empty list, or a first look, starts afresh.
    if (!steps.length && !this.chosen) this.selected = null;
    if (this.selected === null && steps.length && this.feed.link === 'live') this.mark(steps[0]!);
    this.follow();
    this.draw();
  }

  protected draw(): void {
    if (!this.term) return;
    if (this.message && this.now() >= this.message.until) this.message = null;
    const { scr, p } = this;
    scr.clear();
    this.drawHeader();
    const r = this.listRect();
    if (r.h > 0) {
      clampList(this.list, this.lines, r.h);
      // The second line of the selected step shows with the first.
      const next = this.lines[this.list.cursor + 1];
      if (next && !next.selectable && next.step && r.h > 1 && this.list.cursor + 1 >= this.list.scroll + r.h) this.list.scroll++;
      const selected = this.current()?.key;
      const hover = this.hover && 'key' in this.hover ? this.hover : null;
      drawList(scr, p, r, this.list, this.lines, (line, y) => {
        const look = { selected: !!line.step && line.step.key === selected, hover: !!line.step && line.step.key === hover?.key };
        if (look.selected) scr.fill(r.x, y, r.w, 1, ' ', { bg: p.selBg });
        const button = line.selectable && line.step && (look.selected || look.hover) ? buttonText(line.step) : '';
        line.draw({ ...r, w: r.w - (button ? button.length + 1 : 0) }, y, look);
        if (button) scr.text(r.x + r.w - button.length, y, button, hover?.kind === 'button' && look.hover ? { fg: p.onTone, bg: p.accent.replace(/^38;/, '48;') } : { fg: p.accent, bg: p.pillBg });
      }, { focused: selected !== undefined });
      if (!this.lines.length) wrap(this.blank(), Math.max(10, r.w - 4)).slice(0, r.h).forEach((l, i) => scr.text(2, r.y + i, l, { fg: p.dim }));
    }
    this.messageLines().forEach((l, i) => scr.text(1, r.y + r.h + i, l, { fg: this.message!.ok ? p.accent : p.quiet }));
    this.drawFooter();
    if (this.help) drawBox(scr, p, this.helpLines(), { wrap: true, scroll: this.help });
    this.term.write(scr.flush());
    this.schedule();
  }

  private blank(): string {
    if (this.feed.link === 'connecting') return 'Connecting to the rex-wf daemon…';
    if (this.feed.link === 'offline' && this.feed.seenAt === null) return 'The rex-wf daemon is not running. It starts with the next run or rex-wf command, and this block then connects by itself.';
    return this.empty();
  }

  private drawHeader(): void {
    const { scr, p, feed } = this;
    const w = scr.cols;
    const bar: Style = { bg: p.barBg };
    scr.fill(0, 0, w, 1, ' ', bar);
    const link = feed.link === 'live' ? '● live' : feed.link === 'connecting' ? '… connecting' : `○ ${feed.why || 'offline'}${feed.seenAt === null ? '' : `, as of ${new Date(feed.seenAt).toTimeString().slice(0, 5)}`}`;
    const right = fit(link, Math.max(6, w - this.name.length - 4));
    scr.text(w - textWidth(right) - 1, 0, right, { ...bar, fg: feed.link === 'live' ? p.ok : p.needs });
    const x = scr.text(1, 0, this.name, { ...bar, bold: true }, w - textWidth(right) - 3);
    scr.text(x + 2, 0, fit(this.summary(), w - textWidth(right) - x - 4), { ...bar, fg: p.dim });
  }

  private drawFooter(): void {
    const { scr, p, keymap } = this;
    const y = scr.rows - 1;
    this.hints = [];
    let x = 1;
    const [up, down] = [keymap.of('select_previous')[0], keymap.of('select_next')[0]];
    const move = [up, down].filter(Boolean).join(up?.length === 1 && down?.length === 1 ? '' : '/');
    if (move) x = scr.text(scr.text(x, y, move, { fg: p.accent }) + 1, y, 'select', { fg: p.dim }) + 3;
    for (const action of FOOTER) {
      const key = keymap.of(action)[0];
      if (!key) continue; // unbound: the Command Palette still has it
      const w = textWidth(key) + 1 + ACTIONS[action].hint.length;
      if (x + w > scr.cols - 1) break;
      const on = this.hover?.kind === 'hint' && this.hover.action === action;
      scr.text(scr.text(x, y, key, { fg: p.accent, underline: on }) + 1, y, ACTIONS[action].hint, { fg: p.dim, underline: on });
      this.hints.push({ action, x, w });
      x += w + 3;
    }
  }

  private helpLines(): string[] {
    const { keymap } = this;
    const rows = (Object.keys(ACTIONS) as ActionName[]).filter((a) => ACTIONS[a].hint).map((a) => [keymap.of(a).join(' ') || '(no key)', ACTIONS[a].title.replace(/^rex-wf: /, '')] as const);
    const w = Math.max(...rows.map(([keys]) => textWidth(keys)), 'pgup pgdn home end'.length);
    const pad = (s: string) => s + ' '.repeat(w - textWidth(s));
    return [
      `${this.name}: keys`,
      '',
      ...rows.map(([keys, title]) => `${pad(keys)}  ${title}`),
      `${pad('pgup pgdn home end')}  Move further`,
      `${pad('mouse')}  Click to select, click again or on the button to open`,
      '',
      'This block only shows and navigates. Decide in the canvas.',
      'Change keys with rex.bind and rex.unbind in init.lua, e.g. rex.bind("x", "com.rexwf.open_selected").',
      'esc close',
    ];
  }

  /** Draw again when a time on the screen, or the message, runs out. No timer while nothing does. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const waits = [...(this.ticking() && this.feed.link === 'live' ? [1000] : []), ...(this.message ? [Math.max(1, this.message.until - this.now())] : [])];
    if (waits.length) this.timer = setTimeout(() => this.draw(), Math.min(...waits));
  }
}

const buttonText = (s: Step): string => (paneOf(s.node) ? ' go to pane ' : isPendingGate(s.node) ? ' go to decision ' : ' go to canvas ');
