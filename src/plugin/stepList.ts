/**
 * What all blocks are: a list with a selection, a header that says whether the data is current, a footer
 * and a help box with the keys that work now, and the mouse. The list itself only shows and navigates.
 * A decision is made on the card that can be opened over it (cardPanel.ts), and nowhere else.
 */
import { PassThrough } from 'node:stream';
import { Screen, type Style, fit, textWidth, wrap } from '../canvas/buffer.ts';
import { type Palette, palette } from '../canvas/renderer.ts';
import { type Key, type Mouse, Term } from '../canvas/term.ts';
import { ThemeProbe } from '../canvas/theme.ts';
import type { Submit } from '../canvas/decisionDesk.ts';
import { type BoxScroll, type Rect, boxScrollKey, boxScrollWheel, clampList, drawBox, drawList, hasScrollMark, listHit, listKey, listWheel, newBoxScroll, newList } from '../canvas/widgets.ts';
import { attentionReason } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { CardPanel } from './cardPanel.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import { ACTIONS, type ActionName, Keymap, isAction } from './keymap.ts';
import { type Navigator, type Outcome, type Step, isPendingGate, paneOf, stepToShow } from './navigator.ts';
import { type BlockContext, type BoundAction, type KeyBinding, MethodError, type PluginBlock, type Size } from './rexProtocol.ts';

/** Goes somewhere. */
export type Go = () => Promise<Outcome>;

/** What a person can select. */
export interface Entry {
  /** Names it across updates and restarts. */
  key: string;
  name: string;
  /** Not for a run or a workflow. */
  step?: Step;
  /** Where one without a step leads. A text says why it leads nowhere. */
  ways?: Partial<Record<Where, Go | string>>;
  /** What its button says. */
  button: string;
  /** What `list` tells about it besides the key. */
  data: object;
}

export const stepEntry = (step: Step): Entry => {
  const { key, run, node: n } = step;
  const name = n.label || n.id;
  return {
    key, name, step,
    button: paneOf(n) ? ' go to pane ' : isPendingGate(n) ? ' decide ' : ' go to canvas ',
    data: {
      kind: 'step', run_id: run.run_id, workflow: run.workflow, node_id: n.id, iter: n.iter, label: name, type: n.type, status: n.status,
      provider: n.provider ?? null, reason: attentionReason(n), pending_gate: isPendingGate(n), block_id: n.block_id ?? null, started_at: n.started_at ?? null,
      ...(n.wait ? { wait: n.wait } : {}),
    },
  };
};

/** Below this many columns a button says only where it goes, so that the row keeps its words. */
const NARROW_W = 60;
const buttonIn = (e: Entry, w: number): string => (w < NARROW_W ? e.button.replace(/^ (?:go to|open) (?=\S)/, ' ') : e.button);

/** A line of the list. The lines of one entry share it; the first of them is the selectable one. */
export interface Line {
  selectable: boolean;
  entry: Entry | null;
  draw(r: Rect, y: number, look: { selected: boolean; hover: boolean }): void;
}

/** All that is saved: how the block looks, nothing about what the runs do. */
export interface Preferences {
  selected: string | null;
  filter: boolean;
}

export interface BlockDeps {
  feed: DaemonFeed;
  navigator: Pick<Navigator, 'open' | 'canvas' | 'start' | 'view'>;
  /** Takes the decisions that a person makes on a card (decider.ts). */
  submit: Submit;
  now?: () => number;
}

/** Who asked: a person at the block, or someone else (a script, the Command Palette). */
type Asker = 'person' | 'call';
type Hover = { kind: 'entry' | 'button'; key: string } | { kind: 'hint'; action: ActionName } | null;

const MESSAGE_MS = 8000;
const MESSAGE_LINES = 3;
/** What a caller can still do while a card or a file covers the list. */
const BESIDE_CARD = new Set<ActionName>(['list', 'refresh', 'decide_selected']);
/** Where to go from the selected entry: what it is itself, its place in the canvas, or its editor. */
export type Where = 'open' | 'canvas' | 'edit';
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

/** Rex passes on whatever a caller gives, whatever `input_schema` says. */
function checkArgs(action: ActionName, args: unknown): void {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new MethodError('bad_request', `${action} takes its arguments as an object`);
  const unknown = Object.keys(args).filter((k) => action !== 'select' || k !== 'key');
  if (unknown.length) throw new MethodError('bad_request', `${action} does not take ${unknown.join(', ')}`);
  if (action === 'select' && typeof (args as { key?: unknown }).key !== 'string') throw new MethodError('bad_request', 'select needs a key, as list returns it');
}

export abstract class StepListBlock implements PluginBlock {
  protected readonly ctx: BlockContext;
  protected readonly feed: DaemonFeed;
  protected readonly now: () => number;
  protected readonly scr = new Screen(80, 24);
  protected p: Palette = palette(true);
  /** On: decisions only (Needs You), all steps (Monitor), runs only (Home). */
  protected filter: boolean;

  protected readonly navigator: BlockDeps['navigator'];
  private readonly panel: CardPanel;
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
  /** What Rex says that the key now coming in is bound to: for that one key, also when it comes in parts. */
  private bound: { actions: BoundAction[]; used: boolean } | null = null;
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
    this.panel = new CardPanel({
      feed: deps.feed, submit: deps.submit, now: this.now,
      view: (label, files) => this.navigator.view(ctx.id, label, files),
      changed: () => this.draw(),
      say: (text, ok) => this.say(text, ok),
    });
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
  /** The actions named at the bottom, the most useful first: a narrow block leaves out the last ones. */
  protected readonly footer: ActionName[] = ['open_selected', 'decide_selected', 'focus_selected', 'toggle_filter', 'refresh', 'toggle_help'];
  /** Whether opening a decision opens its card here. Otherwise it goes to the canvas. */
  protected readonly decidesOnOpen: boolean = false;
  /** Whether there is something to select also when there never was a daemon. */
  protected readonly worksOffline: boolean = false;

  /** How to go where the entry leads, or why that is not possible. */
  private way(e: Entry, where: Where): Go | string {
    const { step } = e;
    const own = e.ways?.[where];
    if (own) return own;
    if (where === 'edit' || !step) return `${e.name} cannot be ${where === 'edit' ? 'edited: only a saved workflow in Home can' : 'shown in a canvas'}`;
    return () => this.navigator[where](this.ctx.id, step);
  }

  /** To the canvas of a whole run. */
  protected toRun(run: RunSnapshot): Go | string {
    const step = stepToShow(run);
    return step ? () => this.navigator.canvas(this.ctx.id, step) : 'The run has only just begun: try again in a moment';
  }

  /** In a pager, or in the block itself where no pane can be opened. */
  protected async showFiles(label: string, files: string[]): Promise<Outcome> {
    try {
      await this.navigator.view(this.ctx.id, label, files);
      return { status: 'focused', message: `opened ${label}` };
    } catch (e) {
      this.panel.showFile(label, files);
      return { status: 'focused', message: `no pane for ${label}: ${(e as Error).message.split('\n')[0]}` };
    }
  }

  // --- from Rex -------------------------------------------------------------------------------------

  open(size: Size): void {
    this.closeTerm();
    const output = new PassThrough({ encoding: 'utf8' });
    output.on('data', (s: string) => this.ctx.write(s));
    // Releases, so that a key that is held down is not taken for two (DecisionCard).
    const term = new Term(new PassThrough() as never, output as never, { releases: true });
    this.term = term;
    const themes = new ThemeProbe();
    const theme = async (reported: boolean | null) => {
      const t = await themes.read(term, reported);
      if (!t || term !== this.term) return;
      this.p = palette(t.dark, t);
      this.update();
    };
    term.on('key', (k) => this.onKey(k));
    // A key that has no name here still does what it is bound to.
    term.on('unknown_key', () => {
      const [b] = this.take() ?? [];
      if (b && !this.panel.active) this.run(b.method, 'call', b.args);
    });
    term.on('mouse', (m) => this.onMouse(m));
    term.on('paste', (text) => {
      this.panel.onPaste(text);
      this.draw();
    });
    term.on('theme', (dark) => void theme(dark));
    term.on('focus', (inFocus) => {
      if (inFocus) return void theme(null);
      this.hover = null;
      this.panel.blur();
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
    this.hover = null; // what is under the pointer now is not known before it moves
    this.panel.blur();
    this.arrange(); // what is written over several lines fits another number of them now
    this.draw();
  }

  input(data: string, actions?: BoundAction[]): void {
    if (actions) this.bound = { actions, used: false };
    else if (!this.term?.pending) this.bound = null;
    this.term?.feed(data);
    if (!this.term?.pending) this.bound = null; // it was no key, or it is done
  }

  /** For the key that is complete now. Undefined: Rex does not say. More keys that came with it are bound to nothing. */
  private take(): BoundAction[] | undefined {
    const b = this.bound;
    if (!b) return undefined;
    const { used } = b;
    b.used = true;
    return used ? [] : b.actions;
  }

  keysChanged(keys: KeyBinding[]): void {
    this.keymap.set(keys);
    this.update();
  }

  /** Never the card: what is written or half confirmed on it ends with this process. */
  save(): Preferences {
    return { selected: this.chosen ? this.selected : null, filter: this.filter };
  }

  close(): void {
    this.unwatch();
    this.panel.close();
    this.closeTerm();
  }

  private closeTerm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.bound = null;
    this.panel.blur();
    this.term?.write(HOVER.off);
    this.term?.leave();
    this.term = null;
  }

  call(method: string, args: Record<string, unknown>): unknown {
    if (!isAction(method)) throw new MethodError('not_found', `no method ${method}`);
    checkArgs(method, args);
    if (this.panel.active && !BESIDE_CARD.has(method)) throw new MethodError('conflict', 'a decision card or a file is open in this block: close it there first');
    return this.act(method, 'call', args);
  }

  // --- what it can do -------------------------------------------------------------------------------

  private act(action: ActionName, by: Asker, args: Record<string, unknown> = {}): unknown {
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
        return this.go('open', by);
      case 'focus_selected':
        return this.go('canvas', by);
      case 'edit_selected':
        return this.go('edit', by);
      case 'decide_selected':
        return this.decide(by);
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

  private entries(): Entry[] {
    return this.lines.flatMap((l) => (l.selectable && l.entry ? [l.entry] : []));
  }

  /** The selected entry, if it is still listed. Never another one in its place. */
  private current(): Entry | null {
    return this.entries().find((s) => s.key === this.selected) ?? null;
  }

  private data(): object {
    return {
      link: this.feed.link,
      seen_at: this.feed.seenAt === null ? null : new Date(this.feed.seenAt).toISOString(),
      filter: this.filterName(),
      selected: this.current()?.key ?? null,
      opening: this.busy,
      /** That a card is open, and nothing of what is on it. */
      deciding: this.panel.deciding,
      last: this.last,
      items: this.entries().map((e) => ({ key: e.key, ...e.data })),
    };
  }

  private selectKey(key: unknown): object {
    if (!this.entries().some((e) => e.key === key)) throw new MethodError('not_found', `${String(key)} is not in the list`);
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

  /** Put the cursor of the list on the selected entry. */
  private follow(): void {
    const at = this.lines.findIndex((l) => l.selectable && l.entry?.key === this.selected);
    if (at < 0 || at === this.list.cursor) return;
    this.list.cursor = at;
    this.list.scroll = Math.min(this.list.scroll, at); // of more lines than fit, the first ones show first
  }

  /** The last line of the selected entry, which may have more of them than its own. */
  private lastLine(): number {
    let i = this.list.cursor;
    const key = this.lines[i]?.entry?.key;
    while (key && this.lines[i + 1] && !this.lines[i + 1]!.selectable && this.lines[i + 1]!.entry?.key === key) i++;
    return i;
  }

  /** Scroll so that all lines of the selected entry show. Of more than fit, those that were scrolled to. */
  private keepInView(h: number): void {
    const want = this.list.scroll;
    clampList(this.list, this.lines, h);
    const end = this.lastLine() - h + 1;
    if (end <= this.list.cursor) this.list.scroll = Math.max(this.list.scroll, end);
    else if (want > this.list.scroll) this.list.scroll = Math.min(want, end);
  }

  /** Scroll by `by` lines within the selected entry, if it has more lines than fit and there are some that way. */
  private within(by: number): boolean {
    const { h } = this.listRect();
    const { cursor, scroll } = this.list;
    const end = this.lastLine() - h + 1;
    if (h < 1 || !this.current() || end <= cursor || (by > 0 ? scroll >= end : scroll <= cursor)) return false;
    this.list.scroll = Math.max(cursor, Math.min(end, scroll + by));
    this.draw();
    return true;
  }

  private move(by: 1 | -1): object {
    const all = this.entries();
    const at = all.findIndex((e) => e.key === this.selected);
    // With nothing selected, what is nearest to where the selection was.
    const to = at < 0 ? this.nearest() : all[Math.max(0, Math.min(all.length - 1, at + by))];
    // At either end there is no other entry to go to, but there may be more of this one to read.
    if (to && (to !== all[at] || !this.within(by))) this.select(to.key);
    return { selected: this.current()?.key ?? null };
  }

  private nearest(): Entry | null {
    return this.lines[this.list.cursor]?.entry ?? this.entries()[0] ?? null;
  }

  protected async refresh(): Promise<object> {
    await this.feed.refresh().catch((e: Error) => this.say(e.message, false));
    this.draw();
    return { link: this.feed.link, items: this.entries().length };
  }

  /**
   * Starts on the way and answers at once. A method must never wait for Rex: Rex saves a block only
   * between two of its calls, and everything it is asked about the session waits for the save, so a call
   * that asks Rex something can hang until all of them time out.
   */
  private go(where: Where, by: Asker): unknown {
    if (this.busy) return { status: 'busy', message: `still opening ${this.busy}` };
    const e = this.current();
    if (!e) return this.arrived(this.nothing());
    if (where === 'open' && this.decidesOnOpen && e.step && isPendingGate(e.step.node)) return this.decide(by);
    const way = this.way(e, where);
    if (typeof way === 'string') return this.arrived({ status: 'failed', message: way });
    this.busy = e.key;
    this.last = null;
    this.say(`opening ${e.name}…`, true);
    void way()
      .catch((e: Error): Outcome => ({ status: 'failed', message: `could not open it: ${e.message.split('\n')[0]}` }))
      .then((r) => this.arrived(r));
    return { status: 'opening', key: e.key };
  }

  private nothing(): Outcome {
    return { status: 'stale', message: this.selected && this.entries().length ? `${this.selected} is no longer in the list; choose another` : 'nothing is selected' };
  }

  /** Opens the card of exactly the selected gate and iteration. Deciding takes a person at the card. */
  private decide(by: Asker): unknown {
    if (this.panel.deciding) return { status: 'shown', key: this.panel.deciding };
    const e = this.current();
    if (!e) return this.arrived(this.nothing());
    const refuse = (message: string) => (this.say(message, false), { status: 'refused', message });
    if (!e.step || !isPendingGate(e.step.node)) return refuse(`${e.name} is not a decision that waits for you`);
    if (this.feed.link !== 'live') return refuse('The rex-wf daemon is not running, so nothing can be decided now');
    this.message = null;
    this.hover = null;
    this.panel.show(e.step, by === 'call');
    this.draw();
    return { status: 'shown', key: e.key };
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
  private mark(e: Entry | null): void {
    this.selected = e?.key ?? null;
    this.chosen = false;
    this.follow();
  }

  private say(text: string, ok: boolean): void {
    this.message = { text, ok, until: this.now() + MESSAGE_MS };
    this.draw();
  }

  // --- input ----------------------------------------------------------------------------------------

  private onKey(k: Key): void {
    const says = this.take();
    if (this.panel.onKey(k)) return this.draw();
    if (this.help && k.kind === 'key' && k.name === 'esc') {
      this.help = null;
      return this.draw();
    }
    const bound = says ? says[0] && { action: says[0].method, args: says[0].args } : this.keymap.find(k);
    if (this.help && !bound) {
      boxScrollKey(this.help, k);
      return this.draw();
    }
    // Without a word from Rex it may be a script that writes, so it is taken for a caller.
    if (bound) return this.run(bound.action, says ? 'person' : 'call', bound.args);
    // The keys no action has: up, down, j and k only work as they are bound.
    if (k.kind !== 'key' || !['pgup', 'pgdn', 'home', 'end'].includes(k.name)) return;
    const page = Math.max(1, this.listRect().h - 1);
    if ((k.name === 'pgdn' && this.within(page)) || (k.name === 'pgup' && this.within(-page))) return;
    if (listKey(this.list, this.lines, k, this.listRect().h) === 'moved') this.selectCursor();
    if (k.name === 'end') this.within(Infinity);
    if (k.name === 'home') this.within(-Infinity);
  }

  /** For a key or a click: there is no caller to tell about a failure. */
  private run(action: string, by: Asker, args?: Record<string, unknown>): void {
    try {
      if (!isAction(action)) return;
      checkArgs(action, args ?? {});
      void Promise.resolve(this.act(action, by, args)).catch((e: Error) => this.say(e.message, false));
    } catch (e) {
      this.say((e as Error).message, false);
    }
  }

  private selectCursor(): void {
    const e = this.lines[this.list.cursor]?.entry;
    if (e) this.select(e.key);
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
    if (!line?.entry) return null;
    const { key } = line.entry;
    const button = moving || key === this.selected || (!!this.hover && 'key' in this.hover && this.hover.key === key);
    return { kind: button && line.selectable && m.x >= r.x + r.w - buttonIn(line.entry, r.w).length ? 'button' : 'entry', key };
  }

  private onMouse(m: Mouse): void {
    if (this.panel.onMouse(m)) return this.draw();
    if (this.help) {
      if (m.wheel) boxScrollWheel(this.help, m.wheel);
      else if (!m.release && !m.drag) this.help = null;
      return this.draw();
    }
    if (m.wheel) {
      if (this.within(m.wheel * Math.min(3, this.listRect().h))) return;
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
    if (at.kind === 'hint') return this.run(at.action, 'person');
    const again = this.chosen && at.key === this.selected;
    this.select(at.key);
    const e = this.current();
    if (at.kind === 'button') this.run(e?.step && isPendingGate(e.step.node) ? 'decide_selected' : 'open_selected', 'person');
    else if (again) this.run('open_selected', 'person');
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
    this.panel.observe();
    this.observe();
    this.lines = this.build();
    const all = this.entries();
    // A selection that is gone stays gone until the user acts, so that a key pressed at that moment
    // never opens what moved into its place. Only an empty list, or a first look, starts afresh.
    if (!all.length && !this.chosen) this.selected = null;
    if (this.selected === null && all.length && (this.feed.link === 'live' || (this.worksOffline && this.feed.link === 'offline'))) this.mark(all[0]!);
    this.follow();
    this.draw();
  }

  /** The same list in lines for the size it has now. */
  private arrange(): void {
    this.lines = this.build();
    this.follow();
  }

  protected draw(): void {
    if (!this.term) return;
    if (this.message && this.now() >= this.message.until) this.message = null;
    const { scr, p } = this;
    scr.clear();
    this.drawHeader();
    const r = this.listRect();
    if (r.h > 0) {
      this.keepInView(r.h);
      const selected = this.current()?.key;
      const hover = this.hover && 'key' in this.hover ? this.hover : null;
      drawList(scr, p, r, this.list, this.lines, (line, y, _sel, i) => {
        const look = { selected: !!line.entry && line.entry.key === selected, hover: !!line.entry && line.entry.key === hover?.key };
        if (look.selected) scr.fill(r.x, y, r.w, 1, ' ', { bg: p.selBg });
        const button = line.selectable && line.entry && (look.selected || look.hover) ? buttonIn(line.entry, r.w) : '';
        // A scroll mark goes over the space that ends a button; without one it needs a column.
        const taken = button ? button.length + 1 : hasScrollMark(this.list, this.lines, r.h, i) ? 1 : 0;
        line.draw({ ...r, w: r.w - taken }, y, look);
        if (button) scr.text(r.x + r.w - button.length, y, button, hover?.kind === 'button' && look.hover ? { fg: p.onTone, bg: p.accent.replace(/^38;/, '48;') } : { fg: p.accent, bg: p.pillBg });
      }, { focused: selected !== undefined, bg: (line) => (line.entry && line.entry.key === selected ? p.selBg : undefined) });
      if (!this.lines.length) wrap(this.blank(), Math.max(10, r.w - 4)).slice(0, r.h).forEach((l, i) => scr.text(2, r.y + i, l, { fg: p.dim }));
    }
    this.messageLines().forEach((l, i) => scr.text(1, r.y + r.h + i, l, { fg: this.message!.ok ? p.accent : p.quiet }));
    this.drawFooter();
    if (this.panel.active) this.panel.draw(scr, p);
    else if (this.help) drawBox(scr, p, this.helpLines(), { wrap: true, scroll: this.help });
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
    for (const action of this.footer) {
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
    const rows = (Object.keys(ACTIONS) as ActionName[]).filter((a) => ACTIONS[a].hint && (a !== 'edit_selected' || this.footer.includes(a))).map((a) => [keymap.of(a).join(' ') || '(no key)', ACTIONS[a].title.replace(/^rex-wf: /, '')] as const);
    const w = Math.max(...rows.map(([keys]) => textWidth(keys)), 'pgup pgdn home end'.length);
    const pad = (s: string) => s + ' '.repeat(w - textWidth(s));
    return [
      `${this.name}: keys`,
      '',
      ...rows.map(([keys, title]) => `${pad(keys)}  ${title}`),
      `${pad('pgup pgdn home end')}  Move further`,
      `${pad('mouse')}  Click to select; click again, or on the button, to open`,
      '',
      'Decisions are made on their card only. Nothing in the list decides.',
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
