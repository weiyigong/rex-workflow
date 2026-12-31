/**
 * What all blocks are: a list with a selection, a header that says whether the data is current, a footer
 * and a help box with the keys that work now, and the mouse. The list itself only shows and navigates.
 * A decision is made on the card that can be opened over it (cardPanel.ts), and nowhere else.
 */
import { Screen, textWidth, wrap } from '../canvas/buffer.ts';
import { type Palette, palette } from '../canvas/renderer.ts';
import type { Key, Mouse, Term } from '../canvas/term.ts';
import { ThemeProbe } from '../canvas/theme.ts';
import type { Submit } from '../canvas/decisionDesk.ts';
import { type BoxScroll, type HintSpot, type KeyHint, MIN_HAIRLINE_ROWS, type Rect, type Seg, boxScrollKey, boxScrollWheel, clampList, clockTime, drawBox, drawHeader, drawKeys, drawList, hint, linkSeg, listHit, listKey, listWheel, newBoxScroll, newList } from '../canvas/widgets.ts';
import { type RunStart, attentionReason, sameRun } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { BoundInput, blockTerm, boundedSize } from './blockTerm.ts';
import { CardPanel } from './cardPanel.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import { ACTIONS, type ActionName, Keymap, MAX_PATH, MAX_TEXT, isAction, listCan } from './keymap.ts';
import { type Navigator, type Outcome, type Step, isPendingGate, openPaneOf, stepToShow } from './navigator.ts';
import { type BlockContext, type BoundAction, type KeyBinding, MethodError, type PluginBlock, type Size } from './rexProtocol.ts';

/** Goes somewhere. */
export type Go = () => Promise<Outcome>;

/** What a person can select. */
export interface Entry {
  /** Names it across updates and restarts. */
  key: string;
  /** The run that it is, or is of. The key has only its id, which a later run may have again. */
  run?: RunStart;
  name: string;
  /** Not for a run or a workflow. */
  step?: Step;
  /** Where one without a step leads. A text says why it leads nowhere. */
  ways?: Partial<Record<Where, Go | string>>;
  /** What opening it does, in a word. */
  verb: string;
  /** Whether there is anything to open, where only a look at files tells. Asked while it is drawn, so it must know. */
  ready?: () => boolean;
  /** What `list` tells about it besides the key. */
  data: object;
}

export type Identity = Pick<Entry, 'key' | 'run'>;
/**
 * A workflow has nothing but its path. Saving it in the editor replaces the file, so neither its time nor its inode
 * tells a new one from one that was edited: only when it was seen gone is the next one another.
 */
const sameEntry = (a: Identity, b: Identity): boolean => a.key === b.key && (!a.run || !b.run || sameRun(a.run, b.run));

interface Selection extends Identity {
  /** The user selected it: only then is it saved, and only then does a second click open it. */
  chosen: boolean;
  /**
   * `awaited`: it was saved, and no list was there yet that could have it. `gone`: a list did not have it. Then nothing
   * is selected until somebody selects, whatever comes back: a key pressed at that moment must open nothing else.
   */
  state: 'awaited' | 'listed' | 'gone';
}

export const stepEntry = (step: Step): Entry => {
  const { key, run, node: n } = step;
  const name = n.label || n.id;
  return {
    key, run, name, step,
    verb: openPaneOf(n) ? 'pane' : 'canvas',
    data: {
      kind: 'step', run_id: run.run_id, workflow: run.workflow, node_id: n.id, iter: n.iter, label: name, type: n.type, status: n.status,
      provider: n.provider ?? null, reason: attentionReason(n), pending_gate: isPendingGate(n), block_id: n.block_id ?? null, started_at: n.started_at ?? null,
      ...(n.wait ? { wait: n.wait } : {}),
    },
  };
};

/** A line of the list. The lines of one entry share it; the first of them is the selectable one. */
export interface Line {
  selectable: boolean;
  entry: Entry | null;
  draw(r: Rect, y: number, look: { selected: boolean; hover: boolean }): void;
  /** Milliseconds until a time on this line says something else. Null, as without it: there is none. */
  refreshIn?: (() => number | null) | undefined;
}

/** All that is saved: how the block looks, nothing about what the runs do. */
export interface Preferences {
  selected: string | null;
  filter: boolean;
  /** Which run `selected` is, or is of. Not in what an earlier version saved. */
  run?: RunStart;
  /** What was selected is gone, and nobody has selected since. Without it and without `selected`, nobody ever did. */
  lost?: true;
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
type Hover = { kind: 'row' | 'button'; key: string } | null;

/**
 * What a press at one place is for: a row, the button that it has while it is lit, or a hint in the footer. Two of them
 * are the same if they do the same with the same entry, as `sameTarget` says, wherever they are.
 */
interface Target {
  kind: 'row' | 'button' | 'hint';
  action: ActionName;
  /** Null for a hint that is for no entry. */
  entry: Entry | null;
  /** Where that leads now: the word for it, and the very pane or step. It can change while the entry stays, and while the word does. */
  leads: string | null;
}
type Seen = Omit<Target, 'entry'> & { entry: Identity | null };
const sameTarget = (a: Seen, b: Seen): boolean =>
  a.kind === b.kind && a.action === b.action && a.leads === b.leads && (a.entry && b.entry ? sameEntry(a.entry, b.entry) : a.entry === b.entry);

/** What a click on the button of a row runs, and the word for it there. */
interface Pill {
  action: ActionName;
  text: string;
}

/** Of a connection that is gone: these say no more than that there is no daemon. */
const NO_DAEMON = new Set(['', 'daemon not running', 'daemon stopped', 'daemon connection closed']);

/** The same colours without those of the states: for what may not be true any more. */
function faded(p: Palette): Palette {
  const { dim } = p;
  const quiet = { working: dim, needs: dim, quiet: dim, gate: dim, ok: dim, error: dim, queued: dim };
  return { ...p, ...quiet, sel: { ...p.sel, working: p.sel.dim, needs: p.sel.dim, quiet: p.sel.dim, gate: p.sel.dim, ok: p.sel.dim, error: p.sel.dim, queued: p.sel.dim } };
}

const MESSAGE_MS = 8000;
const MESSAGE_LINES = 3;
/** What a caller can still do while a card or a file covers the list. */
const BESIDE_CARD = new Set<ActionName>(['list', 'refresh', 'decide_selected']);
/** The ways to go on with the selected entry, which `keysNow` has first. */
const PRIMARY: ReadonlySet<string> = new Set<ActionName>(['open_selected', 'decide_selected', 'focus_selected']);
/** What a key does with the selected entry, and with no other one. */
const OF_ENTRY: ReadonlySet<string> = new Set<ActionName>(['open_selected', 'decide_selected', 'focus_selected', 'edit_selected']);
/** Where to go from the selected entry: what it is itself, its place in the canvas, or its editor. */
export type Where = 'open' | 'canvas' | 'edit';
/** Pointer moves without a button (hover), which Term does not ask for. */
const HOVER = { on: '\x1b[?1003h', off: '\x1b[?1003l' };

export function readPreferences(saved: unknown): Preferences {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Partial<Record<keyof Preferences, unknown>>;
  const text = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.length <= max;
  const r = (s.run && typeof s.run === 'object' ? s.run : {}) as Partial<Record<keyof RunStart, unknown>>;
  return {
    selected: text(s.selected) ? s.selected : null, filter: s.filter === true,
    ...(text(s.selected) && text(r.run_id) && text(r.repo, MAX_PATH) ? { run: { run_id: r.run_id, repo: r.repo, started_at: text(r.started_at) ? r.started_at : null } } : {}),
    ...(s.lost === true ? { lost: true } : {}),
  };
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
  /** Null: there was never anything to select. */
  private selection: Selection | null;
  /** What Rex was last told to save. */
  private kept: string;
  private readonly list = newList();
  /** What is lit. */
  private hover: Hover = null;
  /**
   * Where the pointer is, as far as anything was heard of it, and what was there when it came or was last pressed. Rows
   * and hints change under a pointer that stands still, and then something else is there than what the user pointed at.
   */
  private pointer: { x: number; y: number; on: Seen | null } | null = null;
  private help: BoxScroll | null = null;
  private message: { text: string; ok: boolean; until: number } | null = null;
  /** What is being opened. */
  private busy: string | null = null;
  /** How the last opening ended. */
  private last: Outcome | null = null;
  private readonly bound = new BoundInput();
  private hints: HintSpot[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(ctx: BlockContext, deps: BlockDeps, saved: unknown) {
    const prefs = readPreferences(saved);
    this.ctx = ctx;
    this.feed = deps.feed;
    this.navigator = deps.navigator;
    this.now = deps.now ?? Date.now;
    if (prefs.lost) this.selection = { key: '', chosen: false, state: 'gone' }; // of what, is not saved: nobody can be told
    else this.selection = prefs.selected === null ? null : { key: prefs.selected, run: prefs.run, chosen: true, state: 'awaited' };
    this.filter = prefs.filter;
    this.kept = JSON.stringify(this.save());
    this.panel = new CardPanel({
      feed: deps.feed, submit: deps.submit, now: this.now,
      view: (label, files, root) => this.navigator.view(ctx.id, label, files, root),
      changed: () => this.draw(),
      say: (text, ok) => this.say(text, ok),
    });
    this.unwatch = deps.feed.watch(() => this.update());
  }

  protected abstract readonly name: string;
  /** Beside the name in the header. Only what is known now. */
  protected abstract summary(): string[];
  protected abstract build(): Line[];
  /** Shown instead of an empty list while the daemon is there. */
  protected abstract empty(): string;
  /** Milliseconds until a time on the screen says something else, wherever the list is scrolled to. A single line has its own. */
  protected refreshIn(): number | null {
    return null;
  }
  /** What the list shows without and with the filter. */
  protected abstract readonly views: readonly [string, string];
  /** After each change of the runs, before the list is built. */
  protected observe(): void {}
  /** Whether there is something to edit. */
  protected readonly edits: boolean = false;
  /** Whether opening a decision opens its card here. Otherwise it goes to the canvas. */
  protected readonly decidesOnOpen: boolean = false;
  /** Whether anything listed is what the daemon said. */
  protected showsRuns(): boolean {
    return true;
  }
  /** Whether there is something to select also when there never was a daemon. */
  protected readonly worksOffline: boolean = false;
  /** Whether the list would have this if it were still there. */
  protected tells(_: Identity): boolean {
    return this.feed.link === 'live';
  }

  /** How to go where the entry leads, or why that is not possible. */
  private way(e: Entry, where: Where): Go | string {
    const { step } = e;
    const own = e.ways?.[where];
    if (own) return own;
    if (where === 'edit' || !step) return `${e.name} cannot be ${where === 'edit' ? 'edited: only a saved workflow in Home can' : 'shown in a canvas'}`;
    return () => this.navigator[where](this.ctx.id, step);
  }

  /** Whether going there can work now. Trying it all the same says why not. */
  private reaches(e: Entry, where: Where): boolean {
    if (typeof this.way(e, where) === 'string') return false;
    const { step } = e;
    if (!step || e.ways?.[where] || (where === 'open' && openPaneOf(step.node))) return true;
    return this.feed.link === 'live' && step.run.state !== 'ended' && step.node.iter > 0; // the daemon finds the canvas
  }

  private canDecide(e: Entry): boolean {
    return this.feed.link === 'live' && !!e.step && isPendingGate(e.step.node);
  }

  /** The word for what `open_selected` does with it. Null where that leads nowhere. */
  private opening(e: Entry): string | null {
    if (this.decidesOnOpen && e.step && isPendingGate(e.step.node)) return this.canDecide(e) ? 'review' : null;
    return this.reaches(e, 'open') && (e.ready?.() ?? true) ? e.verb : null;
  }

  private leads(action: ActionName, e: Entry | null): string | null {
    const word = e && action === 'open_selected' ? this.opening(e) : action;
    if (!e || word === null) return null;
    // The canvas of a whole run shows one of its steps.
    const run = !e.step && e.run && e.verb === 'canvas' ? this.feed.runs.get(e.run.run_id) : null;
    const node = (e.step ?? (run && stepToShow(run)))?.node;
    const pane = node && word === 'pane' ? openPaneOf(node) : null;
    return JSON.stringify([word, pane ?? (node && [node.id, node.iter])]);
  }

  private pill(e: Entry): Pill | null {
    if (this.canDecide(e)) return { action: 'decide_selected', text: ' review ' };
    const verb = this.opening(e);
    return verb === null ? null : { action: 'open_selected', text: ` ${verb} ` };
  }

  /** To the canvas of a whole run. */
  protected toRun(run: RunSnapshot): Go | string {
    if (this.feed.link !== 'live') return 'The rex-wf daemon is not running, so the canvas cannot be shown';
    const step = stepToShow(run);
    return step ? () => this.navigator.canvas(this.ctx.id, step) : 'The run has only just begun: try again in a moment';
  }

  /** In a pager, or in the block itself where no pane can be opened. `root`: the folder of the run that they are files of. */
  protected async showFiles(label: string, files: string[], root: string | null): Promise<Outcome> {
    try {
      await this.navigator.view(this.ctx.id, label, files, root);
      return { status: 'focused', message: `opened ${label}` };
    } catch (e) {
      this.panel.showFile(label, files, root);
      return { status: 'focused', message: `no pane for ${label}: ${(e as Error).message.split('\n')[0]}` };
    }
  }

  // --- from Rex -------------------------------------------------------------------------------------

  open(size: Size): void {
    this.closeTerm();
    const term = blockTerm(this.ctx);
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
      const [b] = this.bound.take().actions ?? [];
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

  /** Nothing is drawn, and no timer runs, until there is another one. */
  detach(): void {
    this.closeTerm();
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
    this.bound.feed(this.term, data, actions);
  }

  keysChanged(keys: KeyBinding[]): void {
    this.keymap.set(keys);
    this.update();
  }

  /** Never the card: what is written or half confirmed on it ends with this process. */
  save(): Preferences {
    const s = this.selection;
    if (s?.state === 'gone') return { selected: null, filter: this.filter, lost: true };
    if (!s?.chosen) return { selected: null, filter: this.filter };
    return { selected: s.key, filter: this.filter, ...(s.run ? { run: { run_id: s.run.run_id, repo: s.run.repo, started_at: s.run.started_at ?? null } } : {}) };
  }

  private keep(): void {
    const now = JSON.stringify(this.save());
    if (now === this.kept) return;
    this.kept = now;
    this.ctx.checkpoint();
  }

  close(): void {
    this.unwatch();
    this.panel.close();
    this.closeTerm();
  }

  private closeTerm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.bound.clear();
    this.panel.blur();
    this.term?.write(HOVER.off);
    this.term?.leave();
    this.term = null;
  }

  call(method: string, args: Record<string, unknown>): unknown {
    if (!isAction(method)) throw new MethodError('not_found', `no method ${method}`);
    if (!listCan(method)) throw new MethodError('bad_request', `only a canvas has ${method}`);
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
        this.update();
        return { filter: this.views[Number(this.filter) as 0 | 1] };
      case 'refresh':
        return this.refresh();
      case 'toggle_help':
        this.help = this.help ? null : newBoxScroll();
        this.draw();
        return { shown: !!this.help };
      default:
        return; // of a canvas: `call` and `run` let none of them through
    }
  }

  private entries(): Entry[] {
    return this.lines.flatMap((l) => (l.selectable && l.entry ? [l.entry] : []));
  }

  private isSelected(e: Entry | null): boolean {
    return !!e && this.selection?.state === 'listed' && sameEntry(e, this.selection);
  }

  /** The selected entry, if it is still listed. Never another one in its place. */
  private current(): Entry | null {
    return this.entries().find((e) => this.isSelected(e)) ?? null;
  }

  private data(): object {
    return {
      link: this.feed.link,
      seen_at: this.feed.seenAt === null ? null : new Date(this.feed.seenAt).toISOString(),
      filter: this.views[Number(this.filter) as 0 | 1],
      selected: this.current()?.key ?? null,
      opening: this.busy,
      /** That a card is open, and nothing of what is on it. */
      deciding: this.panel.deciding,
      last: this.last,
      items: this.entries().map((e) => ({ key: e.key, ...e.data })),
    };
  }

  private selectKey(key: unknown): object {
    const e = this.entries().find((x) => x.key === key);
    if (!e) throw new MethodError('not_found', `${String(key)} is not in the list`);
    this.select(e);
    return { selected: e.key };
  }

  private select(e: Entry): void {
    this.message = null;
    if (!this.isSelected(e) || !this.selection?.chosen) {
      this.selection = { key: e.key, run: e.run, chosen: true, state: 'listed' };
      this.ctx.emit('selection_changed', { key: e.key });
      this.keep();
    }
    this.follow();
    this.draw();
  }

  /** Put the cursor of the list on the selected entry. */
  private follow(): void {
    const at = this.lines.findIndex((l) => l.selectable && this.isSelected(l.entry));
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
    const at = all.findIndex((e) => this.isSelected(e));
    // With nothing selected, what is nearest to where the selection was.
    const to = at < 0 ? this.nearest() : all[Math.max(0, Math.min(all.length - 1, at + by))];
    // At either end there is no other entry to go to, but there may be more of this one to read.
    if (to && (to !== all[at] || !this.within(by))) this.select(to);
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
    const { selection: s } = this;
    const all = this.entries();
    if (!s?.key || !all.length) return { status: 'stale', message: 'nothing is selected' };
    const again = all.some((e) => e.key === s.key); // or another one by that name
    return { status: 'stale', message: again ? `${s.key} is not the one that was selected any more; select it again` : `${s.key} is no longer in the list; choose another` };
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
    if (r.status === 'stale') await this.feed.refresh().catch(() => undefined); // to show what is true now
    this.busy = null;
    this.last = r;
    this.ctx.emit('opened', { status: r.status, message: r.message });
    this.say(r.message, r.status === 'focused');
    return r;
  }

  private say(text: string, ok: boolean): void {
    this.message = { text, ok, until: this.now() + MESSAGE_MS };
    this.draw();
  }

  // --- input ----------------------------------------------------------------------------------------

  private onKey(k: Key): void {
    const says = this.bound.take().actions;
    if (this.panel.onKey(k)) return this.draw();
    if (this.help && k.kind === 'key' && k.name === 'esc') {
      this.help = null;
      return this.draw();
    }
    const now = says ? says[0] && { action: says[0].method, args: says[0].args } : this.keymap.find(k);
    const bound = now && isAction(now.action) && !listCan(now.action) ? undefined : now;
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
      if (!isAction(action) || !listCan(action)) return;
      checkArgs(action, args ?? {});
      void Promise.resolve(this.act(action, by, args)).catch((e: Error) => this.say(e.message, false));
    } catch (e) {
      this.say((e as Error).message, false);
    }
  }

  private selectCursor(): void {
    const e = this.lines[this.list.cursor]?.entry;
    if (e) this.select(e);
  }

  private lineAt(m: Mouse): Line | null {
    const i = listHit(this.list, this.lines, this.listRect(), m);
    return i === null ? null : this.lines[i]!;
  }

  /** `on`: what is at the place of `m`. A pointer that was there before keeps what it came to. */
  private pointsAt(m: Mouse, on: Target | null): void {
    const { pointer } = this;
    if (m.drag || pointer?.x !== m.x || pointer.y !== m.y) this.pointer = { x: m.x, y: m.y, on };
  }

  /** What a press there would be for. A row counts as lit: it is as soon as the pointer moves. */
  private target(m: Mouse): Target | null {
    if (m.y === this.scr.rows - 1) {
      const action = this.hints.find((h) => m.x >= h.x && m.x < h.x + h.w)?.does?.action;
      if (!action || !isAction(action)) return null;
      const entry = OF_ENTRY.has(action) ? this.current() : null;
      return { kind: 'hint', action, entry, leads: this.leads(action, entry) };
    }
    const r = this.listRect();
    const line = this.lineAt(m);
    if (!line?.entry) return null;
    const { entry } = line;
    const pill = line.selectable ? this.pill(entry) : null;
    const button = pill && m.x >= r.x + r.w - pill.text.length;
    const action = button ? pill.action : 'open_selected';
    return { kind: button ? 'button' : 'row', action, entry, leads: this.leads(action, entry) };
  }

  private onMouse(m: Mouse): void {
    const covered = this.panel.active || !!this.help;
    const forPanel = this.panel.onMouse(m);
    const on = covered || forPanel ? null : this.target(m);
    this.pointsAt(m, on);
    if (covered && !m.release && !m.wheel) this.pointer!.on = null; // it was pressed on the box, and not on what is under it
    if (forPanel) return this.draw();
    if (this.help) {
      if (m.wheel) boxScrollWheel(this.help, m.wheel);
      else if (!m.release && !m.drag) this.help = null;
      return this.draw();
    }
    if (m.wheel) {
      if (this.within(m.wheel * Math.min(3, this.listRect().h))) return;
      const { cursor } = this.list;
      listWheel(this.list, this.lines, this.listRect().h, m.wheel);
      if (this.list.cursor !== cursor && this.current()) return this.selectCursor(); // it takes the selection along
      return this.draw();
    }
    if (m.drag) {
      const hover: Hover = on?.entry && on.kind !== 'hint' ? { kind: on.kind, key: on.entry.key } : null;
      if (JSON.stringify(hover) === JSON.stringify(this.hover)) return;
      this.hover = hover;
      return this.draw();
    }
    if (m.release || m.button !== 0) return;
    // A press on something else than what the pointer came to only takes note of it, and selects a row.
    const seen = this.pointer!.on;
    this.pointer!.on = on;
    if (!on) return;
    const known = !!seen && sameTarget(seen, on);
    if (on.kind === 'hint') return void (known && this.run(on.action, 'person'));
    const again = this.isSelected(on.entry) && !!this.selection?.chosen;
    const lit = this.isSelected(on.entry) || this.hover?.key === on.entry!.key;
    this.select(on.entry!);
    if (known && (on.kind === 'button' ? lit : again)) this.run(on.action, 'person');
  }

  // --- drawing --------------------------------------------------------------------------------------

  private listRect(): Rect {
    const y = this.scr.rows < MIN_HAIRLINE_ROWS ? 1 : 2;
    return { x: 0, y, w: this.scr.cols, h: Math.max(0, this.scr.rows - y - 1 - this.messageLines().length) };
  }

  private messageLines(): string[] {
    return this.message ? wrap(this.message.text, Math.max(10, this.scr.cols - 2)).slice(0, Math.min(MESSAGE_LINES, Math.max(1, this.scr.rows - 4))) : [];
  }

  /** The runs, the filter or the colours changed. */
  protected update(): void {
    this.panel.observe();
    this.observe();
    this.arrange();
    this.draw();
  }

  /** Lay the list out for the size it has now, and see whether what was selected is still there. */
  private arrange(): void {
    this.lines = this.listed();
    const all = this.entries();
    const s = this.selection;
    const [first] = all;
    // At a first look the first entry is marked for the user, who did not choose it.
    if (!s) {
      if (first && (this.feed.link === 'live' || (this.worksOffline && this.feed.link === 'offline'))) this.selection = { key: first.key, run: first.run, chosen: false, state: 'listed' };
    } else if (s.state !== 'gone') {
      const e = all.find((x) => sameEntry(x, s));
      // A run that does not say when it began can be any one of its id: what is known of the selected one stays.
      if (e) this.selection = { ...s, run: s.run?.started_at ? s.run : e.run, state: 'listed' };
      else if (s.state === 'listed' || this.tells(s)) this.selection = { ...s, state: 'gone' };
    }
    this.keep();
    this.follow();
  }

  /** With a line over what a daemon that is gone said last. */
  private listed(): Line[] {
    const lines = this.build();
    if (this.feed.link !== 'offline' || !lines.length) return lines;
    const why = this.whyOffline();
    if (this.feed.seenAt !== null && this.showsRuns()) return [...this.prose([`Last known, ${clockTime(this.feed.seenAt)}. The daemon is offline.`, why].filter(Boolean).join(' '), this.p.muted), ...lines];
    return why ? [...this.prose(this.offline(), this.p.muted), ...lines] : lines;
  }

  /** `text` over as many lines as it takes, which nothing can be done with. */
  protected prose(text: string, fg: string): Line[] {
    return wrap(text, Math.max(10, this.scr.cols - 3)).map((l) => ({ selectable: false, entry: null, draw: (r, y) => void this.scr.text(r.x + 2, y, l, { fg }) }));
  }

  /** The time that runs are told at. It stands still once nobody says any more how they go on. */
  protected readonly clock = (): number => (this.feed.link === 'live' ? this.now() : (this.feed.seenAt ?? this.now()));

  /** The colours for what the daemon tells: once it is gone, none of it is under way or urgent for certain. */
  protected inks(): Palette {
    return this.feed.link === 'offline' ? faded(this.p) : this.p;
  }

  private whyOffline(): string {
    return NO_DAEMON.has(this.feed.why) ? '' : this.feed.why;
  }

  protected offline(): string {
    const why = this.whyOffline();
    return why ? `Daemon offline — live state unavailable: ${why}` : 'Daemon offline — live state unavailable. It connects automatically when the next run starts.';
  }

  protected draw(): void {
    if (!this.term) return;
    if (this.message && this.now() >= this.message.until) this.message = null;
    const { scr, p } = this;
    scr.clear();
    this.drawHead();
    const r = this.listRect();
    if (r.h > 0) {
      this.keepInView(r.h);
      const selected = this.current()?.key;
      const { hover } = this;
      drawList(scr, p, r, this.list, this.lines, (line, y, _sel, i) => {
        const look = { selected: !!line.entry && line.entry.key === selected, hover: !!line.entry && line.entry.key === hover?.key };
        if (look.selected) scr.fill(r.x, y, r.w, 1, ' ', { bg: p.selBg });
        const pill = line.selectable && line.entry && (look.selected || look.hover) ? this.pill(line.entry) : null;
        // The last column is for the marks of what is above and below, which may go over the space that ends a button.
        line.draw({ ...r, w: r.w - 1 - (pill?.text.length ?? 0) }, y, look);
        if (pill) scr.text(r.x + r.w - pill.text.length, y, pill.text, { fg: p.accent, bg: p.pillBg, ...(hover?.kind === 'button' && look.hover ? { bold: true, underline: true } : {}) });
      }, { focused: selected !== undefined, bg: (line) => (line.entry && line.entry.key === selected ? p.selBg : undefined) });
      if (!this.lines.length) wrap(this.blank(), Math.max(10, r.w - 4)).slice(0, r.h).forEach((l, i) => scr.text(2, r.y + i, l, { fg: p.dim }));
    }
    this.messageLines().forEach((l, i) => scr.text(1, r.y + r.h + i, l, { fg: this.message!.ok ? p.accent : p.quiet }));
    const keys = this.keysNow();
    this.hints = drawKeys(scr, p, scr.rows - 1, keys, 1, keys.filter((k) => k.does && PRIMARY.has(k.does.action)).length);
    if (this.panel.active) this.panel.draw(scr, p);
    else if (this.help) drawBox(scr, p, this.helpLines(), { wrap: true, scroll: this.help });
    this.term.write(scr.flush());
    this.schedule();
  }

  /** What to say where nothing is listed. That nothing waits or runs is only known while the daemon is there. */
  protected blank(): string {
    if (this.feed.link === 'connecting') return 'Connecting to the rex-wf daemon…';
    return this.feed.link === 'offline' ? this.offline() : this.empty();
  }

  private drawHead(): void {
    const { scr, p, feed } = this;
    const facts = this.summary().map((text): Seg => ({ text: ` · ${text}`, fg: p.muted }));
    drawHeader(scr, p, [{ text: this.name, fg: p.fg, bold: true }, ...facts], [linkSeg(p, feed.link, feed.seenAt, scr.cols - 4 - textWidth(this.name))], scr.rows >= MIN_HAIRLINE_ROWS);
  }

  /** What the keys do now, the most useful first: only what works for the selected entry, and nothing twice. */
  private keysNow(): KeyHint[] {
    const e = this.current();
    const does: [ActionName, string | null | false][] = [
      ['select_next', !e && this.entries().length > 0 && 'select'],
      ['open_selected', e && this.opening(e)],
      ['decide_selected', !!e && this.canDecide(e) && 'review'],
      ['focus_selected', !!e && this.reaches(e, 'canvas') && 'canvas'],
      ['edit_selected', !!e && this.reaches(e, 'edit') && 'edit'],
      ['toggle_filter', this.views[this.filter ? 0 : 1]],
      ['refresh', 'refresh'],
      ['toggle_help', 'help'],
    ];
    const out: KeyHint[] = [];
    for (const [action, words] of does) {
      const key = this.keymap.of(action)[0]; // unbound: the Command Palette still has it
      if (key && words && !out.some((h) => h.words === words)) out.push(hint(key, words, action));
    }
    return out;
  }

  private helpLines(): string[] {
    const { keymap } = this;
    const rows = (Object.keys(ACTIONS) as ActionName[]).filter((a) => ACTIONS[a].hint && listCan(a) && (a !== 'edit_selected' || this.edits)).map((a) => [keymap.of(a).join(' ') || '(no key)', ACTIONS[a].title.replace(/^rex-wf: /, '')] as const);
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

  /** Milliseconds until something on the screen changes by itself: a time that shows, or the end of the message. */
  private changesIn(): number | null {
    const { scroll } = this.list;
    const shown = this.lines.slice(scroll, scroll + this.listRect().h);
    const waits = [
      ...(this.feed.link === 'live' ? [this.refreshIn(), ...shown.map((l) => l.refreshIn?.() ?? null)] : []),
      this.message && Math.max(1, this.message.until - this.now()),
    ].filter((ms) => ms !== null);
    return waits.length ? Math.min(...waits) : null;
  }

  /** Draw again when that is. No timer while nothing does. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const ms = this.changesIn();
    if (ms !== null) this.timer = setTimeout(() => this.draw(), ms);
  }
}
