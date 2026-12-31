/**
 * `com.rexwf.canvas`: the canvas of a run in a Rex block. The canvas itself is the terminal's (src/canvas/app.ts): the
 * graph, the list, the Inspector, decisions and files are all in there. This gives it a terminal, the run as the feed
 * has it, the keys as the user bound them, and a place in the daemon's list of open canvases; and it lets others look
 * at it and point it to a step. Nobody but a person at the canvas decides, or changes a run.
 */
import path from 'node:path';
import { sameRun } from '../canvas/decisionModel.ts';
import { CanvasApp, type CanvasLook, type Opened } from '../canvas/app.ts';
import type { Submit } from '../canvas/decisionDesk.ts';
import type { Key, Term } from '../canvas/term.ts';
import { plainKey } from '../canvas/widgets.ts';
import type { IpcClient } from '../engine/ipcClient.ts';
import { stateId } from '../engine/paths.ts';
import type { RexClient } from '../engine/rexClient.ts';
import { attentionNode } from '../schema/attention.ts';
import type { FocusTarget, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { BoundInput, blockTerm, boundedSize } from './blockTerm.ts';
import { type CanvasDaemon, CanvasLink } from './canvasLink.ts';
import { OTHER_STATE } from './contract.ts';
import { runControl } from './control.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import { type ActionName, DEFAULT_KEYS, Keymap, MAX_PATH, MAX_TEXT, TARGET_FIELDS, canvasCan, isAction, isKey } from './keymap.ts';
import { type BlockContext, type BoundAction, type KeyBinding, MethodError, type PluginBlock, type Size } from './rexProtocol.ts';
import { stepEntry } from './stepList.ts';

export interface CanvasDeps {
  feed: DaemonFeed;
  /** Takes the decisions that a person makes on a card (decider.ts). */
  submit: Submit;
  canvas: {
    rex: RexClient;
    /** For one request of a person: pause, stop, recover. */
    connect?: () => Promise<Pick<IpcClient, 'call' | 'close'>>;
    /** To be found by whatever takes the user to a step. */
    join?: () => Promise<CanvasDaemon>;
    log?: (msg: string) => void;
  };
}

/** All that is saved. Never what was written or decided in it, what the run does, or where its agents are. */
export interface CanvasPreferences extends CanvasLook {
  run: string | null;
  /** The repository of that run: another one may have a run with the same id. */
  repo: string | null;
}

interface CanvasOptions {
  run: string | null;
  repo: string | null;
  target: Partial<FocusTarget> & Pick<FocusTarget, 'node_id'> | null;
}

export const CANVAS_OPTIONS = {
  type: 'object',
  properties: {
    run: { type: 'string', maxLength: MAX_TEXT, description: 'The run to show. Left out: the one that is active.' },
    repo: { type: 'string', maxLength: MAX_TEXT, description: 'The repository of that run, to show no other run with this id.' },
    state_id: { type: 'string', maxLength: MAX_TEXT, description: 'The state folder that the run is in, as list names it. There is no canvas if the plugin uses another one.' },
    ...TARGET_FIELDS,
  },
  additionalProperties: false,
};

const bad = (message: string) => new MethodError('bad_request', message);
type Args = Record<string, unknown>;

/** Rex passes on whatever a caller gives, whatever the schema says. */
function checked(what: string, args: unknown, types: Record<string, 'string' | 'boolean' | 'integer'>): Args {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw bad(`${what} takes its arguments as an object`);
  for (const [k, v] of Object.entries(args)) {
    const type = Object.hasOwn(types, k) ? types[k] : null;
    if (!type) throw bad(`${what} does not take ${k}`);
    if (type === 'integer' ? !Number.isSafeInteger(v) || (v as number) < 0 : typeof v !== type || v === '') throw bad(`${what}: ${k} is no ${type}`);
    if (typeof v === 'string' && v.length > (k === 'file' ? MAX_PATH : MAX_TEXT)) throw bad(`${what}: ${k} is too long`);
  }
  return args as Args;
}

const TARGET = Object.fromEntries(Object.entries(TARGET_FIELDS).map(([k, { type }]) => [k, type])) as Record<keyof typeof TARGET_FIELDS, 'string' | 'boolean' | 'integer'>;
/** What a method takes. */
const TAKES: Partial<Record<ActionName, Parameters<typeof checked>[2]>> = { select: { key: 'string' }, focus_node: TARGET, open_file: { file: 'string', index: 'integer' } };

function targetOf(what: string, a: Args): CanvasOptions['target'] {
  if (a.iter === 0) throw bad(`${what}: iter counts from 1`);
  if (a.node === undefined) {
    if (Object.keys(TARGET).some((k) => a[k] !== undefined)) throw bad(`${what} needs a node`);
    return null;
  }
  return { node_id: a.node as string, ...(a.iter === undefined ? {} : { iter: a.iter as number }), ...(a.pending_gate ? { pending_gate: true } : {}), ...(a.any_state ? { any_state: true } : {}) };
}

export function readOptions(options: unknown): CanvasOptions {
  const a = checked('com.rexwf.canvas', options, { run: 'string', repo: 'string', state_id: 'string', ...TARGET });
  if (a.repo !== undefined && a.run === undefined) throw bad('com.rexwf.canvas: repo needs a run');
  if (a.state_id !== undefined && a.state_id !== stateId()) throw bad(`com.rexwf.canvas: ${OTHER_STATE}`);
  return { run: (a.run as string | undefined) ?? null, repo: (a.repo as string | undefined) ?? null, target: targetOf('com.rexwf.canvas', a) };
}

export function readCanvasPreferences(saved: unknown): Partial<CanvasPreferences> {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v && v.length <= MAX_TEXT ? v : null);
  const flags = (['listView', 'allRoutes', 'inspectorOn'] as const).filter((k) => typeof s[k] === 'boolean').map((k) => [k, s[k]]);
  const viewer = text(s.viewerBlockId);
  return { ...Object.fromEntries(flags), run: text(s.run), repo: text(s.repo), selected: text(s.selected), viewerBlockId: viewer?.startsWith('block:') ? viewer : null };
}

/** The canvas's own key for what an action does. The user's key is taken for this one. */
const OWN: Partial<Record<ActionName, Key>> = {
  open_selected: plainKey('enter'), decide_selected: plainKey('d'), view_files: plainKey('v'), toggle_view: plainKey('L'), toggle_routes: plainKey('a'),
  toggle_inspector: plainKey('i'), toggle_help: plainKey('?'), select_next: { kind: 'key', name: 'down', shift: false }, select_previous: { kind: 'key', name: 'up', shift: false },
};
/** What the hints of the canvas do, by the names of the actions. */
const ACTION_OF: Record<string, ActionName> = {
  open: 'open_selected', signal: 'open_selected', 'open-stage': 'open_selected', 'use-item': 'open_selected', decide: 'decide_selected', 'which-decision': 'decide_selected',
  view: 'view_files', 'all-routes': 'toggle_routes', 'fewer-routes': 'toggle_routes', inspector: 'toggle_inspector', graph: 'toggle_view', list: 'toggle_view', help: 'toggle_help', refresh: 'refresh',
};
/** Keys that only the canvas has. In here `r` is for recovery: a run is always as the daemon pushed it last. */
const RECOVER = 'r';
const ONLY_OWN: Record<string, string> = { resume: 'p', stop: 'S', recover: RECOVER, pixels: 'g' };
const SIDEWAYS: [string, Key][] = [['←', { kind: 'key', name: 'left', shift: false }], ['→', { kind: 'key', name: 'right', shift: false }], ['h', plainKey('h')], ['l', plainKey('l')]];

/** What a caller can do also while a decision, a menu or a file has the keyboard. */
const BESIDE = new Set<ActionName>(['list', 'refresh', 'focus_node']);
const BESIDE_CARD = new Set<ActionName>(['decide_selected', 'view_files', 'open_file']);

const keyOf = (run: RunSnapshot, n: Pick<NodeView, 'id' | 'iter'>) => `${run.run_id}/${n.id}@${n.iter}`;

const lastSent = (s: RunSnapshot) => s.transitions?.at(-1)?.sequence ?? null;
/** Was `a` surely made before `b`? By what only ever goes up in a run. */
function isOlder(a: RunSnapshot, b: RunSnapshot): boolean {
  if (!sameRun(a, b)) return (a.started_at ?? '') < (b.started_at ?? '');
  const [was, is] = [lastSent(a), lastSent(b)];
  return a.generation < b.generation || (was !== null && is !== null && was < is) || (b.state === 'ended' && a.state !== 'ended')
    || a.nodes.some((n) => n.iter < (b.nodes.find((x) => x.id === n.id)?.iter ?? 0));
}

export class CanvasBlock implements PluginBlock {
  readonly app: CanvasApp;
  private readonly ctx: BlockContext;
  private readonly feed: DaemonFeed;
  private readonly deps: CanvasDeps['canvas'];
  private readonly asked: string | null;
  private readonly keymap = new Keymap();
  private readonly bound = new BoundInput();
  private readonly unwatch: () => void;
  private run: string | null;
  /** Of `run`, as asked for or as shown first: no other run with that id is shown. */
  private repo: string | null;
  private unpin = () => {};
  /** The step to begin with, until the run is there. */
  private target: CanvasOptions['target'];
  /** The newest that is known of the run, from the feed or with a step to go to. */
  private fed: RunSnapshot | null = null;
  private link: CanvasLink | null = null;
  /** The run that was asked for by name and does not exist (any more). */
  private missing = false;
  private seeking = false;
  private refreshing: Promise<void> | null = null;
  private term: Term | null = null;
  private kept: string;
  private picked: string | null;
  /** What a caller asked for is under way, and how the last such thing ended. */
  private opening: string | null = null;
  private last: Opened | null = null;
  private turns = 0;
  private closed = false;

  constructor(ctx: BlockContext, deps: CanvasDeps, options: unknown, saved: unknown) {
    const { run, repo, target } = readOptions(options);
    const look = readCanvasPreferences(saved);
    const { feed } = deps;
    this.ctx = ctx;
    this.feed = feed;
    this.deps = deps.canvas;
    this.asked = run;
    this.run = run ?? look.run ?? null;
    this.repo = run ? (repo ?? (look.run === run ? (look.repo ?? null) : null)) : (look.repo ?? null);
    // Of a block that Rex brings back, that was where it began: by now the user is somewhere else.
    this.target = saved ? null : target;
    this.app = new CanvasApp(this.run ?? '', undefined, {
      block: ctx.id,
      rex: this.deps.rex,
      control: runControl({ live: () => feed.link === 'live', connect: this.deps.connect }),
      submit: deps.submit,
      look,
      keysOf: (action) => this.keysOf(action),
      fit: boundedSize,
      waiting: () => ({ run: this.run, why: this.waiting() }),
      changed: () => this.changed(),
      fault: (e) => this.fault(e),
    });
    this.picked = this.app.look.selected;
    this.kept = JSON.stringify(this.save());
    if (this.run) this.unpin = feed.pin(this.run);
    this.unwatch = feed.watch(() => this.update());
    this.update();
  }

  // --- the run ---------------------------------------------------------------------------------------

  private update(): void {
    if (this.closed) return;
    const { feed, app } = this;
    const live = feed.link === 'live';
    if (live && !this.run) this.attachTo(this.activeRun());
    const found = this.run ? feed.runs.get(this.run) : undefined;
    const s = found && this.isMine(found) ? found : undefined;
    if (s) {
      this.missing = false;
      // What came with a step to go to may be ahead of the feed.
      if (s !== this.fed && !(this.fed && sameRun(s, this.fed) && isOlder(s, this.fed))) this.show(s);
    } else if (live && found) this.lose();
    else if (live && this.run) void this.seek(this.run);
    app.setLink(feed.link, feed.seenAt); // after the run, which is as it is now only then
    const run = app.snapshot;
    if (run) {
      this.link ??= new CanvasLink({ run_id: run.run_id, canvas_id: this.ctx.id, connect: this.deps.join, focus: (e) => this.focus(e, e.snapshot), fault: (e) => this.fault(e) });
      this.link.follow(live && !this.missing && run.state !== 'ended');
    } else app.render();
  }

  private isMine(s: RunSnapshot): boolean {
    return s.run_id === this.run && (this.repo === null || s.repo === this.repo);
  }

  private show(s: RunSnapshot): void {
    this.fed = s;
    this.repo ??= s.repo;
    this.app.show(s);
    const { target } = this;
    this.target = null;
    if (target) this.focusOn(target);
  }

  /** The one that is active: of this session, if one is, else the one that began last. */
  private activeRun(): string | null {
    const here = (r: RunSnapshot) => Number(!!r.rex_session && r.rex_session === this.ctx.session);
    const [run] = [...this.feed.runs.values()].filter((r) => r.state !== 'ended').sort((a, b) => here(b) - here(a) || (b.started_at ?? '').localeCompare(a.started_at ?? ''));
    return run?.run_id ?? null;
  }

  private attachTo(run: string | null): void {
    if (run === this.run) return;
    this.unpin();
    this.unpin = run ? this.feed.pin(run) : () => {};
    this.run = run;
    this.repo = null;
    this.fed = null;
    this.missing = false;
  }

  /** The daemon lists no such run: it ended, or was deleted, or never was. */
  private async seek(run: string): Promise<void> {
    if (this.seeking || this.missing) return;
    this.seeking = true;
    await this.feed.lookup(run); // `update` comes before this ends, if there is one
    this.seeking = false;
    if (this.closed || this.run !== run || this.feed.link !== 'live' || this.feed.runs.has(run)) return;
    this.lose();
  }

  /** The run is not there, or only another one that has its id. */
  private lose(): void {
    if (this.missing) return;
    this.missing = true;
    if (this.app.snapshot) {
      this.app.lost();
      this.link?.follow(false);
    } else if (!this.asked) {
      this.attachTo(null); // it was the active one before a restart
      this.update();
    } else this.app.render();
  }

  private waiting(): string {
    const { link, seenAt } = this.feed;
    if (link === 'connecting') return 'Connecting to the rex-wf daemon…';
    if (link === 'offline') return seenAt === null ? 'The rex-wf daemon is not running. It starts with the next run or rex-wf command, and this canvas then connects by itself.' : 'The rex-wf daemon stopped. This canvas connects again by itself when it is back.';
    if (!this.run) return 'No run is active. This canvas shows the next one that starts.';
    return this.missing ? `There is no run ${this.run}${this.repo === null ? '' : ` of ${this.repo}`}.` : `Looking for run ${this.run}…`;
  }

  /** Exactly this step, in the iteration it is in where none is named. */
  private focusOn(t: NonNullable<CanvasOptions['target']>): boolean {
    const s = this.app.snapshot;
    return this.focus({ ...t, iter: t.iter ?? s?.nodes.find((n) => n.id === t.node_id)?.iter ?? 0 }, s);
  }

  /** `s`: the run as it was when somebody asked for this. The feed may have more, or less, by now: the newest of the two counts. */
  private focus(t: FocusTarget, s: RunSnapshot | null): boolean {
    this.target = null;
    if (this.closed) return false;
    const { feed, fed, run } = this;
    const there = !this.missing && !(run && feed.link === 'live' && !feed.runs.has(run)) && (!s || this.isMine(s));
    if (!there) return this.app.focusTarget(t, null);
    if (s && fed && s !== fed) {
      const asked = attentionNode(s, t);
      const over = asked && fed.nodes.some((n) => n.id === t.node_id && n.iter === t.iter && n.finished_at);
      if (over || isOlder(s, fed) || (asked && attentionNode(fed, t))) s = fed;
    }
    if (s) this.fed = s;
    return this.app.focusTarget(t, s);
  }

  private fault(e: unknown): void {
    this.deps.log?.(`canvas ${this.ctx.id}: ${(e as Error)?.stack ?? String(e)}`);
  }

  // --- from Rex -------------------------------------------------------------------------------------

  open(size: Size): void {
    const term = blockTerm(this.ctx);
    this.term = term;
    this.bound.clear();
    term.on('key', (k) => this.onKey(k));
    // A key that has no name here still does what it is bound to.
    term.on('unknown_key', () => {
      const { actions, seen } = this.bound.take();
      const [b] = actions ?? [];
      if (b && this.app.free) this.perform(plainKey(''), b.method, b.args ?? {}, seen);
    });
    this.app.attach(term, size);
  }

  resize(size: Size): void {
    this.app.resize(size.cols, size.rows);
  }

  detach(): void {
    this.term = null;
    this.bound.clear();
    this.app.detach();
  }

  input(data: string, actions?: BoundAction[]): void {
    this.bound.feed(this.term, data, actions);
  }

  keysChanged(keys: KeyBinding[]): void {
    this.keymap.set(keys);
    this.app.render();
  }

  save(): CanvasPreferences {
    const { listView, allRoutes, inspectorOn, selected, viewerBlockId } = this.app.look;
    return { run: this.run, repo: this.repo, listView, allRoutes, inspectorOn, selected, viewerBlockId };
  }

  /** After each thing that may have changed what is saved. */
  private changed(): void {
    if (this.closed || !this.kept) return; // or it is only being made
    const now = JSON.stringify(this.save());
    if (now === this.kept) return;
    this.kept = now;
    const { selected } = this.app.look;
    const { snapshot } = this.app;
    const n = selected !== this.picked ? snapshot?.nodes.find((x) => x.id === selected) : undefined;
    this.picked = selected;
    if (n) this.ctx.emit('selection_changed', { key: keyOf(snapshot!, n) });
    this.ctx.checkpoint();
  }

  close({ permanent }: { permanent: boolean } = { permanent: true }): Promise<void> {
    this.closed = true;
    this.unwatch();
    this.unpin();
    this.link?.close();
    this.term = null;
    return this.app.close(permanent);
  }

  // --- keys -----------------------------------------------------------------------------------------

  private onKey(k: Key): void {
    const { actions: says, seen } = this.bound.take();
    // Text, a card, a menu: a key is itself there, whatever it is bound to.
    if (!this.app.free) return this.app.press(k, k, seen);
    const [b] = says ?? [this.keymap.find(k)].flatMap((x) => (x ? [{ method: x.action, args: x.args }] : []));
    if (b && !this.isOwn(k, b.method) && this.perform(k, b.method, b.args ?? {}, seen)) return;
    // One that did something by default, and was unbound, does nothing.
    const unbound = !b && DEFAULT_KEYS.some((d) => isKey(d.key, k) && !this.isOwn(k, d.action));
    this.app.press(k, unbound ? null : k, seen);
  }

  /** Bound only by default to what a canvas has no use for: `r`, and the keys of what the lists alone can do. */
  private isOwn(k: Key, action: string): boolean {
    if (action === 'refresh') return isKey(RECOVER, k);
    return isAction(action) && !canvasCan(action) && DEFAULT_KEYS.some((d) => d.action === action && isKey(d.key, k));
  }

  /** Is this key of the canvas bound to something else, whether or not the canvas can do that? */
  private masked(k: Key): boolean {
    const now = this.keymap.find(k)?.action;
    return !!now && isAction(now) && !this.isOwn(k, now);
  }

  /** What a key is bound to. False: that is no action of ours, so the key is just a key. */
  private perform(k: Key, action: string, args: Args, seen: boolean): boolean {
    if (!isAction(action)) return false;
    try {
      if (!canvasCan(action)) return this.app.press(k, null), true; // the user has it for the lists: it is no key of the canvas then
      checked(action, args, TAKES[action] ?? {});
      const own = OWN[action];
      if (own) {
        this.app.press(k, { ...own, ...(k.burst ? { burst: true } : {}), ...(k.repeat ? { repeat: true } : {}), ...(k.fresh ? { fresh: true } : {}) }, seen);
        return true;
      }
      this.app.press(k, null);
      this.call(action, args);
    } catch (e) {
      this.app.flash((e as Error).message, true); // there is no caller to tell
    }
    return true;
  }

  /** The keys that do what a hint of the canvas names, or `move`. */
  private keysOf(hint: string): string[] | null {
    if (ONLY_OWN[hint]) return this.masked(plainKey(ONLY_OWN[hint])) ? [] : null;
    if (hint === 'move') return [...this.keymap.of('select_previous'), ...this.keymap.of('select_next'), ...SIDEWAYS.flatMap(([label, k]) => (this.masked(k) ? [] : [label]))];
    const action = ACTION_OF[hint];
    if (!action) return null;
    return this.keymap.of(action).filter((key) => action !== 'refresh' || key !== RECOVER);
  }

  // --- for scripts and the Command Palette ------------------------------------------------------------

  /**
   * Nothing in here decides, or changes a run. What asks Rex for something is only begun: Rex saves a block between two
   * of its calls, and what it is asked meanwhile waits for that, so a call that waits for Rex can hang.
   */
  call(method: string, args: Args): unknown {
    if (!isAction(method)) throw new MethodError('not_found', `no method ${method}`);
    if (!canvasCan(method)) throw bad(`a canvas has no ${method}`);
    const a = checked(method, args, TAKES[method] ?? {});
    const { app } = this;
    const { over } = app;
    if (!app.free && over !== 'help' && !BESIDE.has(method) && !(over === 'card' && BESIDE_CARD.has(method))) throw new MethodError('conflict', 'a decision, a menu or a file is open in this canvas: close it there first');
    if (over === 'help' && method !== 'toggle_help' && !BESIDE.has(method)) app.toggleHelp();
    switch (method) {
      case 'list':
        return this.data();
      case 'refresh':
        return this.refresh();
      case 'toggle_help':
        return { shown: app.toggleHelp() };
      case 'toggle_view':
        app.toggleView();
        return { view: app.showing.view };
      case 'toggle_routes':
        app.toggleRoutes();
        return { all_routes: app.look.allRoutes };
      case 'toggle_inspector':
        app.toggleInspector();
        return { inspector: app.look.inspectorOn, shown: app.showing.inspector };
      case 'select':
        return this.select(a);
      case 'select_next':
      case 'select_previous':
        app.cycle(method === 'select_next' ? 1 : -1);
        return { selected: this.stepKey() };
      case 'focus_node':
        return this.focusNode(a);
      case 'decide_selected':
        return this.decide();
      case 'open_selected':
        return this.begin(() => app.open(false, true));
      case 'view_files':
      case 'open_file':
        return this.openFile(method === 'open_file' ? a : { index: 0 });
    }
    throw bad(`a canvas has no ${method}`);
  }

  private stepKey(): string | null {
    const { step } = this.app.showing;
    return step && this.app.snapshot ? keyOf(this.app.snapshot, step) : null;
  }

  private data(): object {
    const { app, feed } = this;
    const { snapshot: run, look } = app;
    const now = app.showing;
    return {
      link: feed.link,
      seen_at: feed.seenAt === null ? null : new Date(feed.seenAt).toISOString(),
      state_id: stateId(),
      refreshing: !!this.refreshing,
      run: run && { run_id: run.run_id, workflow: run.workflow, repo: run.repo, state: run.state, detail: run.detail, paused: now.paused },
      view: now.view,
      /** The one whose steps alone the list has. */
      stage: now.stage,
      all_routes: look.allRoutes,
      selected: this.stepKey(),
      inspector: { on: look.inspectorOn, shown: now.inspector },
      files: now.files.map((f, index) => ({ index, name: f.name, file: f.path })),
      viewer: look.viewerBlockId || now.viewer ? { block_id: look.viewerBlockId, ...(now.viewer ?? { file: null, behind: false, refused: null }) } : null,
      /** That a decision is open, and nothing of what is on it. */
      deciding: run && now.deciding ? keyOf(run, { id: now.deciding.node, iter: now.deciding.iter }) : null,
      opening: this.opening,
      last: this.last,
      steps: (run?.nodes ?? []).map((node) => {
        const key = keyOf(run!, node);
        return { key, ...stepEntry({ key, run: run!, node }).data };
      }),
    };
  }

  /** Begun, not waited for: the daemon may take seconds, and what else Rex wants of this block would wait as well. */
  private refresh(): object {
    this.refreshing ??= this.feed.refresh()
      .catch((e: Error) => { if (!this.closed) this.app.flash(`the runs could not be read again: ${e.message.split('\n')[0]}`, true); })
      .finally(() => {
        this.refreshing = null;
        this.missing = false; // look for it once more
        this.update();
      });
    return { link: this.feed.link, items: this.app.snapshot?.nodes.length ?? 0, refreshing: true };
  }

  private select({ key }: Args): object {
    if (key === undefined) throw bad('select needs a key, as list returns it');
    const run = this.app.snapshot;
    const n = run?.nodes.find((x) => x.id === key || keyOf(run, x) === key);
    if (!n || !this.app.pickStep(n.id)) throw new MethodError('not_found', `${String(key)} is not in the canvas`);
    return { selected: this.stepKey() };
  }

  private focusNode(a: Args): object {
    const target = targetOf('focus_node', a);
    if (!target) throw bad('focus_node needs a node');
    if (this.feed.link !== 'live') return { status: 'stale', message: 'the rex-wf daemon is not running, so what waits now is not known' };
    return this.focusOn(target) ? { status: 'focused', key: this.stepKey() } : { status: 'stale', message: `${target.node_id} does not wait there any more` };
  }

  /** Opens the decision, guarded. Making it takes a person at the canvas. */
  private decide(): object {
    const { app } = this;
    const run = app.snapshot;
    const refuse = (message: string) => (app.flash(message, true), { status: 'refused', message });
    if (!run || this.feed.link !== 'live') return refuse('The rex-wf daemon is not running, so nothing can be decided now');
    const { deciding, step } = app.showing;
    if (deciding) {
      app.rearm();
      return { status: 'shown', key: keyOf(run, { id: deciding.node, iter: deciding.iter }) };
    }
    const gates = app.gates();
    const gate = gates.find((g) => g.id === step?.id) ?? (gates.length === 1 ? gates[0] : undefined);
    if (!gate) return refuse(gates.length ? `${gates.length} decisions wait for you: select one of them first` : 'no decision waits for you');
    this.focus({ node_id: gate.id, iter: gate.iter, pending_gate: true }, run);
    return { status: 'shown', key: keyOf(run, gate) };
  }

  private openFile({ file, index }: Args): object {
    if ((file === undefined) === (index === undefined)) throw bad('open_file needs a file or an index, as list returns them');
    const { step, files } = this.app.showing;
    const asked = String(file ?? `file ${String(index)}`);
    const no = (what: string, why: string) => {
      this.turns++; // what was asked for before this has nothing more to say
      const { status, message } = this.app.refuseFile(what, why);
      this.ended({ status, message });
      return { status, message };
    };
    const named = files.filter((x) => x.name === file || path.basename(x.path ?? '') === file);
    const f = index !== undefined ? files[index as number] : (files.find((x) => x.path === file) ?? named[0]);
    if (named.length > 1 && f?.path !== file) return no(asked, `the name of ${named.length} files: give the path or the index`);
    if (!step || !f?.path) return no(asked, files.length ? 'no file of this step' : 'not there: this step has no file to view yet');
    const why = this.app.refusal(f.path);
    return why ? no(f.path, why) : this.begin(() => this.app.openFile(f.path!));
  }

  /** Answers at once. How it ended is in `last`. */
  private begin(what: () => Promise<Opened>): object {
    const key = this.stepKey();
    const turn = ++this.turns;
    this.opening = key ?? 'stage';
    this.last = null;
    void what()
      .catch((e: Error): Opened => ({ status: 'failed', message: e.message.split('\n')[0]! }))
      .then((r) => turn === this.turns && this.ended(r));
    return { status: 'opening', key };
  }

  private ended(r: Opened): void {
    if (this.closed) return;
    this.opening = null;
    this.last = r;
    this.ctx.emit('opened', { status: r.status, message: r.message });
  }
}
