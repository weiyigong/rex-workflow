/**
 * `com.rexwf.canvas`: the canvas of a run in a Rex block. The canvas itself is the terminal's (src/canvas/app.ts): the
 * graph, the list, the Inspector, decisions and files are all in there. This gives it a terminal, the run as the feed
 * has it, the keys as the user bound them, and a place in the daemon's list of open canvases; and it lets others look
 * at it and point it to a step. Nobody but a person at the canvas decides, or changes a run.
 */
import path from 'node:path';
import { CanvasApp, type CanvasLook, type Opened } from '../canvas/app.ts';
import type { Submit } from '../canvas/decisionDesk.ts';
import type { Key, Term } from '../canvas/term.ts';
import { plainKey } from '../canvas/widgets.ts';
import type { IpcClient } from '../engine/ipcClient.ts';
import type { RexClient } from '../engine/rexClient.ts';
import type { FocusTarget, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { BoundInput, blockTerm, boundedSize } from './blockTerm.ts';
import { type CanvasDaemon, CanvasLink } from './canvasLink.ts';
import { runControl } from './control.ts';
import type { DaemonFeed } from './daemonFeed.ts';
import { type ActionName, DEFAULT_KEYS, Keymap, canvasCan, isAction, isKey } from './keymap.ts';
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
}

interface CanvasOptions {
  run: string | null;
  target: Partial<FocusTarget> & Pick<FocusTarget, 'node_id'> | null;
}

export const CANVAS_OPTIONS = {
  type: 'object',
  properties: {
    run: { type: 'string', description: 'The run to show. Left out: the one that is active.' },
    node: { type: 'string', description: 'The id of the step to begin with.' },
    iter: { type: 'integer', minimum: 1, description: 'Its iteration. Left out: the one it is in.' },
    pending_gate: { type: 'boolean', description: 'Only while it is a decision that waits: its card opens, and nothing is decided.' },
    any_state: { type: 'boolean', description: 'Also while the step needs nobody.' },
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
  }
  return args as Args;
}

const TARGET = { node: 'string', iter: 'integer', pending_gate: 'boolean', any_state: 'boolean' } as const;

function targetOf(what: string, a: Args): CanvasOptions['target'] {
  if (a.iter === 0) throw bad(`${what}: iter counts from 1`);
  if (a.node === undefined) {
    if (Object.keys(TARGET).some((k) => a[k] !== undefined)) throw bad(`${what} needs a node`);
    return null;
  }
  return { node_id: a.node as string, ...(a.iter === undefined ? {} : { iter: a.iter as number }), ...(a.pending_gate ? { pending_gate: true } : {}), ...(a.any_state ? { any_state: true } : {}) };
}

export function readOptions(options: unknown): CanvasOptions {
  const a = checked('com.rexwf.canvas', options, { run: 'string', ...TARGET });
  return { run: (a.run as string | undefined) ?? null, target: targetOf('com.rexwf.canvas', a) };
}

export function readCanvasPreferences(saved: unknown): Partial<CanvasPreferences> {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v && v.length <= 512 ? v : null);
  const flags = (['listView', 'allRoutes', 'inspectorOn'] as const).filter((k) => typeof s[k] === 'boolean').map((k) => [k, s[k]]);
  const viewer = text(s.viewerBlockId);
  return { ...Object.fromEntries(flags), run: text(s.run), selected: text(s.selected), viewerBlockId: viewer?.startsWith('block:') ? viewer : null };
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
const ONLY_OWN: Record<string, string> = { resume: 'p', recover: RECOVER };

/** What a caller can do also while a decision, a menu or a file has the keyboard. */
const BESIDE = new Set<ActionName>(['list', 'refresh', 'focus_node']);
const BESIDE_CARD = new Set<ActionName>(['decide_selected', 'view_files', 'open_file']);

const keyOf = (run: RunSnapshot, n: Pick<NodeView, 'id' | 'iter'>) => `${run.run_id}/${n.id}@${n.iter}`;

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
  private unpin = () => {};
  /** The step to begin with, until the run is there. */
  private target: CanvasOptions['target'];
  /** The run as it came last from the feed. */
  private fed: RunSnapshot | null = null;
  private link: CanvasLink | null = null;
  /** The run that was asked for by name and does not exist (any more). */
  private missing = false;
  private seeking = false;
  private term: Term | null = null;
  private kept: string;
  private picked: string | null;
  /** What a caller asked for is under way, and how the last such thing ended. */
  private opening: string | null = null;
  private last: Opened | null = null;
  private turns = 0;
  private closed = false;

  constructor(ctx: BlockContext, deps: CanvasDeps, options: unknown, saved: unknown) {
    const { run, target } = readOptions(options);
    const look = readCanvasPreferences(saved);
    const { feed } = deps;
    this.ctx = ctx;
    this.feed = feed;
    this.deps = deps.canvas;
    this.asked = run;
    this.run = run ?? look.run ?? null;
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
      waiting: () => this.waiting(),
      changed: () => this.changed(),
      fault: (e) => this.deps.log?.(`canvas ${ctx.id}: ${(e as Error)?.stack ?? String(e)}`),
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
    app.setOnline(live);
    if (live && !this.run) this.attachTo(this.activeRun());
    const s = this.run ? feed.runs.get(this.run) : undefined;
    if (s) {
      this.missing = false;
      if (s !== this.fed) this.show(s);
    } else if (live && this.run) void this.seek(this.run);
    const run = app.snapshot;
    if (run) {
      this.link ??= new CanvasLink({ run_id: run.run_id, canvas_id: this.ctx.id, connect: this.deps.join, focus: (e) => this.focus(e, e.snapshot) });
      this.link.follow(live && !this.missing && run.state !== 'ended');
    } else app.render();
  }

  private show(s: RunSnapshot): void {
    this.fed = s;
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
    this.missing = false;
  }

  /** The daemon lists no such run: it ended, or was deleted, or never was. */
  private async seek(run: string): Promise<void> {
    if (this.seeking || this.missing) return;
    this.seeking = true;
    await this.feed.lookup(run); // `update` comes before this ends, if there is one
    this.seeking = false;
    if (this.closed || this.run !== run || this.feed.link !== 'live' || this.feed.runs.has(run)) return;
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
    return this.missing ? `There is no run ${this.run}.` : `Looking for run ${this.run}…`;
  }

  /** Exactly this step, in the iteration it is in where none is named. */
  private focusOn(t: NonNullable<CanvasOptions['target']>): boolean {
    const s = this.app.snapshot;
    return this.focus({ ...t, iter: t.iter ?? s?.nodes.find((n) => n.id === t.node_id)?.iter ?? 0 }, s);
  }

  private focus(t: FocusTarget, s: RunSnapshot | null): boolean {
    this.target = null;
    return !this.closed && this.app.focusTarget(t, s);
  }

  // --- from Rex -------------------------------------------------------------------------------------

  open(size: Size): void {
    const term = blockTerm(this.ctx);
    this.term = term;
    this.bound.clear();
    term.on('key', (k) => this.onKey(k));
    // A key that has no name here still does what it is bound to.
    term.on('unknown_key', () => {
      const [b] = this.bound.take() ?? [];
      if (b && this.app.free) this.perform(plainKey(''), b.method, b.args ?? {}, true);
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
    return { run: this.run, listView, allRoutes, inspectorOn, selected, viewerBlockId };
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

  close(): Promise<void> {
    this.closed = true;
    this.unwatch();
    this.unpin();
    this.link?.close();
    this.term = null;
    return this.app.close();
  }

  // --- keys -----------------------------------------------------------------------------------------

  private onKey(k: Key): void {
    const says = this.bound.take();
    const seen = says !== undefined;
    // Text, a card, a menu: a key is itself there, whatever it is bound to.
    if (!this.app.free) return this.app.press(k, k, seen);
    const [b] = says ?? [this.keymap.find(k)].flatMap((x) => (x ? [{ method: x.action, args: x.args }] : []));
    if (b && !this.isOwn(k, b.method) && this.perform(k, b.method, b.args ?? {}, seen)) return;
    // One that did something by default, and was unbound, does nothing.
    const unbound = !b && DEFAULT_KEYS.some((d) => isKey(d.key, k) && canvasCan(d.action) && !this.isOwn(k, d.action));
    this.app.press(k, unbound ? null : k, seen);
  }

  private isOwn(k: Key, action: string): boolean {
    return action === 'refresh' && isKey(RECOVER, k);
  }

  /** What a key is bound to. False: the canvas cannot do that, so the key is just a key. */
  private perform(k: Key, action: string, args: Args, seen: boolean): boolean {
    if (!isAction(action) || !canvasCan(action)) return false;
    const own = OWN[action];
    if (own) {
      this.app.press(k, { ...own, ...(k.burst ? { burst: true } : {}), ...(k.repeat ? { repeat: true } : {}), ...(k.fresh ? { fresh: true } : {}) }, seen);
      return true;
    }
    this.app.press(k, null);
    try {
      void Promise.resolve(this.call(action, args)).catch((e: Error) => this.app.flash(e.message, true));
    } catch (e) {
      this.app.flash((e as Error).message, true); // there is no caller to tell
    }
    return true;
  }

  /** The keys that do what a hint of the canvas names. */
  private keysOf(hint: string): string[] | null {
    if (ONLY_OWN[hint]) {
      // Bound to something that the canvas can do, a key of its own is that.
      const k = plainKey(ONLY_OWN[hint]);
      const now = this.keymap.find(k)?.action;
      return now && isAction(now) && canvasCan(now) && !this.isOwn(k, now) ? [] : null;
    }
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
    const a = checked(method, args, method === 'select' ? { key: 'string' } : method === 'focus_node' ? TARGET : method === 'open_file' ? { file: 'string', index: 'integer' } : {});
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
        return { view: app.look.listView ? 'list' : 'graph' };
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
      run: run && { run_id: run.run_id, workflow: run.workflow, repo: run.repo, state: run.state, detail: run.detail, paused: now.paused },
      view: look.listView ? 'list' : 'graph',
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

  private async refresh(): Promise<object> {
    if (this.missing) this.missing = false; // look for it once more
    await this.feed.refresh();
    this.update();
    return { link: this.feed.link, items: this.app.snapshot?.nodes.length ?? 0 };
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
    if (deciding) return { status: 'shown', key: keyOf(run, { id: deciding.node, iter: deciding.iter }) };
    const gates = app.gates();
    const gate = gates.find((g) => g.id === step?.id) ?? (gates.length === 1 ? gates[0] : undefined);
    if (!gate) return refuse(gates.length ? `${gates.length} decisions wait for you: select one of them first` : 'no decision waits for you');
    this.focus({ node_id: gate.id, iter: gate.iter, pending_gate: true }, run);
    return { status: 'shown', key: keyOf(run, gate) };
  }

  private openFile({ file, index }: Args): object {
    if ((file === undefined) === (index === undefined)) throw bad('open_file needs a file or an index, as list returns them');
    const { step, files } = this.app.showing;
    const no = (message: string) => (this.ended({ status: 'refused', message }), { status: 'refused', message });
    if (!step) return no('no step is selected');
    const f = index !== undefined ? files[index as number] : (files.find((x) => x.path === file) ?? files.find((x) => x.name === file) ?? files.find((x) => path.basename(x.path ?? '') === file));
    if (!f?.path) return no(files.length ? `${String(file ?? index)} is no file of ${step.label || step.id}` : `${step.label || step.id} has no file to view yet`);
    const why = this.app.refusal(f.path);
    if (why) return no(`${f.name} is ${why}`);
    return this.begin(() => this.app.openFile(f.path!));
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
