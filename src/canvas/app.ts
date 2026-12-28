/**
 * `rex-wf canvas`: live, interactive run monitor in a Rex pane (M1b cells tier).
 * Talks to the daemon over its socket; never decides anything itself (gate decisions and recovery
 * are daemon calls; the landing confirm is the daemon's 2-step protocol, shown on the decision card).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type FocusTarget, type IpcMethods, type NodeView, PROTOCOL_VERSION, type RunSnapshot } from '../schema/ipc.ts';
import { attentionNode, isQuiet } from '../schema/attention.ts';
import { DaemonVersionError, type IpcClient, binPath, connectDaemon } from '../engine/ipcClient.ts';
import { runEnv } from '../cli/launch.ts';
import { forgetReturns, rememberReturn } from '../engine/canvasReturn.ts';
import { RexClient } from '../engine/rexClient.ts';
import { readNotifyPrefs } from '../engine/notify.ts';
import { runInputInfos } from '../engine/runInputs.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import { Screen, fit, fitTail, graphemes, textWidth, wrap } from './buffer.ts';
import type { CardEvent, DecisionCard } from './decisionCard.ts';
import { DecisionDesk } from './decisionDesk.ts';
import { choiceFor } from './decisionModel.ts';
import { openFloatingPane } from './filePane.ts';
import { FileView } from './fileView.ts';
import { type GraphViewModel, atWork, awaitsSignal, commandLines, duration, followOf, graphOfRun, waitText } from './graphModel.ts';
import { type Palette, type Scene, SceneCache, type ViewState, clampView, drawGraph, hitTest, neighbour, offscreenAt, palette, progressOf, statusStyle, wheelView } from './renderer.ts';
import { GestureTracker } from './gesture.ts';
import { drawRunList } from './listView.ts';
import { LogView } from './logView.ts';
import { FRAME_MS, MotionModel } from './motion.ts';
import { graphMotionShows, listMotionShows, paintGraphMotion, paintListMotion } from './motionView.ts';
import { type BoxScroll, type KeyHint, type Rect, type Seg, boxScrollKey, boxScrollWheel, clampList, drawBox, drawHeader, drawKeys, drawPrompt, keysWidth, listHit, listKey, listWheel, newBoxScroll, newList } from './widgets.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';
import { type Theme, ThemeProbe } from './theme.ts';
import { inRect, screenView } from './viewport.ts';

/** What a mouse press landed on: a release only activates it if this is still what is there. */
/** What a click is on: a step in one iteration, or a key on the last row. */
type Pressed = { id: string; iter: number; block: string | null; key?: Key } | null;
type MenuItem = { label: string; run: () => Promise<void> | void };
export type CanvasMethod = 'hello' | 'pause' | 'resume' | 'stop' | 'recover' | 'gate_decide';
export interface CanvasIpc extends Pick<IpcClient, 'subscribeCanvas' | 'close'> {
  call<M extends CanvasMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number): Promise<IpcMethods[M]['result']>;
}

type Mode =
  | { kind: 'normal' }
  | { kind: 'help'; lines?: string[] }
  /** How to signal iteration `iter` of a waiting step. */
  | { kind: 'signal'; node: string; iter: number; scroll: BoxScroll }
  | { kind: 'card'; card: DecisionCard }
  | { kind: 'file'; view: FileView; back: Mode }
  /** What can be done about iteration `iter` of `node`. */
  | { kind: 'menu'; node: string; iter: number; title: string; items: MenuItem[] }
  /** A running command's log, shown here because no Rex pane could be opened for it. */
  | { kind: 'log'; view: LogView }
  | { kind: 'stop' }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> }
  | { kind: 'panes'; node: string; slot: string; picker: PanePicker };

const b64 = (s: string) => Buffer.from(s).toString('base64');
const URGENT = new Set(['waiting on you', 'needs you']);
/** The view goes on to another step only after this long without a key press or click. */
const AUTO_SELECT_IDLE_MS = 4000;
/** Holds that mean the agent process is gone or never started: the only cases Resume is for. */
const RESUMABLE_HOLDS = new Set(['dead_agent', 'spawn_failed', 'startup_timeout']);
/** A second click this soon after the first is the same click (never two actions). */
const DOUBLE_CLICK_MS = 400;
const CLOSED = Symbol('canvas closed');

/** What is wrong with the run's notifications, in one line; null when nothing is. */
export function hookTrouble({ hooks: h, run_id }: Pick<RunSnapshot, 'hooks' | 'run_id'>): string | null {
  if (!h) return null;
  const n = (['failed', 'unknown'] as const).filter((k) => h.counts[k]).map((k) => `${h.counts[k]} ${k}`);
  if (!n.length) return h.blocked ? `notifications: ${h.blocked}` : null;
  const last = h.problems.at(-1);
  return `notifications: ${n.join(', ')} · rex-wf hooks --run ${run_id}${last ? ` · ${last.hook_id}: ${last.error ?? last.state}` : ''}`;
}

export class CanvasApp {
  private term: Term;
  private scr: Screen;
  private ipc!: CanvasIpc;
  private simulated = false;
  /** Attached to a daemon: Rex may be asked about panes. */
  private live = false;
  private rex = new RexClient();
  private readonly pixels = new PixelTier();
  private snap: RunSnapshot | null = null;
  /** As drawn last. */
  private graph: GraphViewModel | null = null;
  private scene: Scene | null = null;
  /** What of it is on screen: hits, motion and sprites are about that alone. */
  private seen: Scene | null = null;
  private readonly scenes = new SceneCache();
  private readonly motion = new MotionModel({ reduced: process.env.REX_WF_REDUCE_MOTION?.trim() === '1' });
  /** The next animation frame, while something moves in view. */
  private nextFrame: NodeJS.Timeout | null = null;
  /** Without a selection the view follows the run. */
  private view: ViewState = { ox: 0, oy: 0, selected: null };
  /** The step it then shows. */
  private follow: string | null = null;
  private allRoutes = false;
  /** Does the daemon answer? */
  private online = true;
  private mode: Mode = { kind: 'normal' };
  private message: { text: string; error: boolean; at: number } | null = null;
  private p: Palette = palette(true);
  private readonly themes = new ThemeProbe();
  private records = new Map<string, string>();
  private readonly runId: string;
  private readonly canvasId = process.env.REX_BLOCK || randomUUID();
  private initialFocus?: FocusTarget;
  private listView = false;
  private readonly list = newList();
  private listRows: (NodeView & { selectable: true })[] = [];
  private dirty = true;
  private closed = false;
  private fatal: unknown = null;
  private resolveClosed!: () => void;
  private readonly closedP = new Promise<void>((r) => (this.resolveClosed = r));
  /** Last key press / click / paste (ms). 0 = never, so the first urgent node is selected at once. */
  private lastInputAt = 0;
  /** A node that became urgent while the user was busy; followed once they are idle. */
  private pendingUrgent: string | null = null;
  /** Pause state when the snapshot cannot tell (it has no paused flag while nodes are active). */
  private pauseRequested = false;
  /** The keys on the last row, where a click presses them. */
  private spots: { x: number; w: number; key: Key }[] = [];
  private readonly gesture = new GestureTracker<Pressed>({ now: Date.now, doubleMs: DOUBLE_CLICK_MS, key: (t) => t?.id ?? '' });
  /** Agent panes that still exist (drawn with ↗). */
  private openPanes: ReadonlySet<string> = new Set();
  /** The user went from here to an agent pane: keep the selection for their return. */
  private away = false;
  private readonly desk = new DecisionDesk((params) => this.ipc.call('gate_decide', params));
  /** When a card closed (ms): the second click of a double click must not reach the graph under it. */
  private cardClosedAt = 0;

  constructor(runId: string, initialFocus?: FocusTarget) {
    this.runId = runId;
    this.initialFocus = initialFocus;
    this.term = new Term(process.stdin, process.stdout, { releases: true });
    this.scr = new Screen(80, 24);
  }

  /**
   * Runs until quit. Whatever ends it (q, a signal, a daemon error during setup, a throw in an event
   * handler, process exit) leaves the terminal restored and this canvas's OSC 7501 records cleared;
   * errors are rethrown after the restore so the CLI prints them on the normal screen.
   */
  async run(local?: CanvasIpc): Promise<void> {
    this.simulated = !!local;
    this.live = !local;
    if (local) this.rex = new RexClient({ autostart: false });
    this.ipc = local ?? await connectDaemon();
    const onExit = () => this.quit();
    const onFatal = (e: unknown) => this.crash(e);
    const onSignal = () => this.quit();
    const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
    process.on('exit', onExit);
    process.on('uncaughtException', onFatal);
    process.on('unhandledRejection', onFatal);
    for (const sig of signals) process.on(sig, onSignal);
    const timers: NodeJS.Timeout[] = [];
    try {
      // enter() asks for focus reports, and one that comes while the probes below still wait is not repeated.
      const early = (inFocus: boolean) => this.motion.setFocused(inFocus);
      this.term.on('focus', early);
      this.term.on('theme', (dark) => void this.onTheme(dark).catch((e: unknown) => this.crash(e)));
      this.term.enter();
      const theme = await this.untilClosed(this.term.probeTheme());
      this.p = palette(isDark(theme.bg), theme);
      await this.untilClosed(
        this.pixels.init(this.term, { ...theme, dark: isDark(theme.bg) }, () =>
          this.guard(() => {
            this.dirty = true;
            this.render();
          }),
        ),
      );
      this.scr.resize(this.term.cols, this.term.rows);
      this.term.on('key', (k) => void this.onKey(k).catch((e: Error) => this.flash(e.message, true)));
      this.term.on('paste', (t) => this.guard(() => this.onPaste(t)));
      this.term.on('mouse', (m) => this.guard(() => this.onMouse(m)));
      this.term.on('hangup', () => this.quit());
      this.term.on('resize', ({ cols, rows }) =>
        this.guard(() => {
          this.gesture.cancel();
          this.scr.resize(cols, rows);
          this.pixels.invalidate();
          this.dirty = true;
          this.render();
        }),
      );
      this.term.off('focus', early);
      this.term.on('focus', (inFocus) => void this.onFocus(inFocus).catch((e: unknown) => this.crash(e)));
      const subscribe = (ipc: CanvasIpc) => ipc.subscribeCanvas(
        this.runId, this.canvasId,
        (s) => this.guard(() => this.update(s)),
        (e) => {
          let selected = false;
          this.guard(() => { selected = this.focusTarget(e, e.snapshot); });
          return selected;
        },
      );
      await this.untilClosed(subscribe(this.ipc));
      // A local simulation has no daemon or pane heartbeat, even after a disconnect.
      if (!local) timers.push(
        setInterval(async () => {
          if (this.closed) return;
          // Our pane (or its session) was closed while the process lingered: never outlive it.
          const self = process.env.REX_BLOCK;
          if (self && !(await this.rex.blockExists(self).catch(() => true))) return this.quit();
          await this.refreshPanes();
          try {
            await this.ipc.call('hello', { protocol: PROTOCOL_VERSION, client: 'canvas' }, 3000);
            this.setOnline(true);
          } catch {
            this.setOnline(false);
            try {
              const c = await connectDaemon();
              if (this.closed) return c.close();
              this.ipc.close();
              this.ipc = c;
              this.motion.rebase();
              await subscribe(c);
              this.setOnline(true);
            } catch (e) {
              this.flash(e instanceof DaemonVersionError ? e.message : 'daemon not reachable; retrying…', true);
            }
          }
        }, 5000),
      );
      timers.push(
        setInterval(() =>
          this.guard(() => {
            let changed = this.maybeFollow();
            if (this.message && Date.now() - this.message.at > 6000) {
              this.message = null;
              changed = true;
            }
            if (this.mode.kind === 'log' && this.mode.view.poll()) changed = true;
            if (changed || this.ticking()) this.render();
          }),
        1000),
      );
      await this.closedP;
    } catch (e) {
      if (e !== CLOSED) this.fatal ??= e;
    } finally {
      for (const t of timers) clearInterval(t);
      this.quit();
      this.ipc.close();
      process.off('exit', onExit);
      process.off('uncaughtException', onFatal);
      process.off('unhandledRejection', onFatal);
      for (const sig of signals) process.off(sig, onSignal);
    }
    if (this.fatal) throw this.fatal;
  }

  /** Await `p`, or throw CLOSED as soon as the canvas quits (so run() never hangs on a dead setup step). */
  private async untilClosed<T>(p: Promise<T>): Promise<T> {
    const r = await Promise.race([p, this.closedP.then(() => CLOSED)]);
    if (r === CLOSED) throw CLOSED;
    return r as T;
  }

  /** Synchronous event-handler bodies: an unexpected throw ends the canvas cleanly instead of leaking. */
  private guard(fn: () => unknown): void {
    try {
      fn();
    } catch (e) {
      this.crash(e);
    }
  }

  private crash(e: unknown): void {
    this.fatal ??= e;
    this.quit();
  }

  /** Clear our OSC 7501 records and restore the terminal. Synchronous and idempotent. */
  private quit(): void {
    if (this.closed) return;
    this.closed = true; // first: no update / emitRecords may write after this
    this.animate(0);
    try {
      if (!this.simulated) forgetReturns(this.canvasId);
    } catch {
      // the state dir is not writable: the entry is ignored once this pane is gone
    }
    try {
      for (const id of this.records.keys()) this.term.write(`\x1b]7501;state=clear:id=${id}\x07`);
      this.records.clear();
    } finally {
      if (this.pixels.on) this.term.write(this.pixels.clear());
      this.term.leave();
      this.resolveClosed();
    }
  }

  private async onFocus(inFocus: boolean): Promise<void> {
    this.motion.setFocused(inFocus);
    if (!inFocus) {
      this.gesture.abort();
      this.card()?.blur();
      this.render(); // the still picture
    }
    if (!inFocus || this.closed) return;
    if (this.away) this.touch(); // back from an agent pane: same selection, and a fresh idle timer
    this.setTheme(await this.themes.read(this.term));
    this.pixels.invalidate(); // a tab switch may have dropped the images (M0-10)
    this.scr.resize(this.term.cols, this.term.rows);
    this.render();
  }

  /** The terminal changed its colours, with or without the focus: draw everything in the new ones. */
  private async onTheme(dark: boolean): Promise<void> {
    const t = await this.themes.read(this.term, dark);
    if (!t || this.closed) return;
    this.setTheme(t);
    this.pixels.invalidate();
    this.render();
  }

  private setOnline(on: boolean): void {
    if (this.online === on || this.closed) return;
    this.online = on;
    this.guard(() => this.render());
  }

  private setTheme(t: Theme | null): void {
    if (!t) return;
    this.p = palette(t.dark, t);
    this.pixels.setTheme(t);
  }

  private update(s: RunSnapshot, focus?: FocusTarget): void {
    if (this.closed) return;
    const first = !this.snap;
    const prev = new Map((this.snap?.nodes ?? []).map((n) => [n.id, n.status]));
    this.snap = s;
    this.motion.observe(s, Date.now());
    if (this.live && s.nodes.some((n) => n.block_id && !this.openPanes.has(n.block_id) && prev.get(n.id) !== n.status)) void this.refreshPanes();
    this.listRows = s.nodes.map((n) => ({ ...n, selectable: true }));
    // A node that newly needs a human is queued; maybeFollow decides when the view goes there.
    const urgent = s.nodes.find((n) => URGENT.has(n.status) && prev.get(n.id) !== n.status);
    if (urgent && !first) this.pendingUrgent = urgent.id;
    if (!s.nodes.some((n) => n.id === this.view.selected)) this.view.selected = null;
    if (first || !s.nodes.some((n) => n.id === this.follow)) this.follow = followOf(s);
    // What it offers is about the iteration it was opened for, and must not be done to another one.
    if (this.mode.kind === 'menu' || this.mode.kind === 'signal') {
      const { kind, node, iter } = this.mode;
      const now = this.node(node);
      if (now?.iter !== iter || (kind === 'signal' && !now.wait)) {
        this.mode = { kind: 'normal' };
        this.flash(`${now?.label ?? node} ${now && now.iter !== iter ? `is in iteration ${now.iter} now` : 'waits no longer'}`, true);
      }
    }
    if (!focus && !this.initialFocus) this.maybeFollow();
    // Without a paused flag: 'paused' with any reason but 'you paused' means scheduling is not paused
    // (core.derived checks the pause flag first); while nodes run the state says 'running' either way.
    if (s.state === 'paused') this.pauseRequested = s.detail === 'you paused';
    else if (s.state === 'ended') this.pauseRequested = false;
    this.desk.observe(s.run_id, s, this.card());
    this.emitRecords();
    if (this.initialFocus) {
      const target = this.initialFocus;
      this.initialFocus = undefined;
      this.view.selected = null;
      this.focusTarget(target, s);
    } else if (!focus) this.render();
  }

  private focusTarget(target: FocusTarget, snapshot: RunSnapshot | null): boolean {
    if (this.closed) return false;
    if (snapshot && snapshot !== this.snap) this.update(snapshot, target);
    const n = attentionNode(snapshot, target);
    if (!n) {
      this.flash(`Stale target: ${target.node_id} · iter ${target.iter} no longer needs you`, true);
      return false;
    }
    const gate = n.type === 'gate' && n.status === 'waiting on you';
    const open = this.card()?.model;
    if (!gate || open?.node !== n.id || open.iter !== n.iter || open.phase.kind === 'stale') {
      this.message = null;
      this.mode = { kind: 'normal' };
      if (gate) this.openCard(n, { guarded: true });
    }
    this.select(n.id);
    this.away = false;
    this.pendingUrgent = null;
    this.lastInputAt = Date.now();
    this.render();
    return true;
  }

  /** Ask Rex which agent panes still exist. Keeps the last answer when Rex cannot be asked. */
  private async refreshPanes(): Promise<void> {
    if (!this.snap) return;
    const ids = [...new Set(this.snap.nodes.flatMap((n) => (n.type === 'agent' && n.block_id ? [n.block_id] : [])))];
    const open = await this.rex.openBlocks(ids).catch(() => null);
    if (!open || this.closed || (open.size === this.openPanes.size && [...open].every((b) => this.openPanes.has(b)))) return;
    this.openPanes = open;
    this.guard(() => this.render());
  }

  /** Over it are the header and its hairline, under it the line about one step and the keys. */
  private listRect(): Rect {
    return { x: 0, y: 2, w: this.scr.cols, h: Math.max(0, this.scr.rows - 4) };
  }

  private graphRect(): Rect {
    return { x: 1, y: 3, w: Math.max(1, this.scr.cols - 2), h: Math.max(1, this.scr.rows - 5) };
  }

  /** The user picked a step; null goes back to following the run. */
  private select(id: string | null): void {
    this.view.selected = id;
    this.view.free = false;
  }

  /** The step in use: the one that was picked, else the one that is followed. */
  private current(): string | null {
    return this.view.selected ?? this.follow;
  }

  private setListView(list: boolean): void {
    this.touch();
    this.listView = list;
    this.render();
  }

  /**
   * Go on with the run, to the step it is at now, only when the user is idle (no key or click for
   * AUTO_SELECT_IDLE_MS) and in normal mode: a key must never act on another step than the one it was pressed for.
   * A step that newly needs you also ends a selection, unless that is about another such step. Until then the
   * footer names it. It only follows: a decision needs its card, which the user opens. Returns true if it moved.
   */
  private maybeFollow(): boolean {
    if (!this.snap || this.away) return false;
    const urgent = this.pendingUrgent === null ? undefined : this.node(this.pendingUrgent);
    if (!urgent || !URGENT.has(urgent.status) || this.current() === urgent.id) this.pendingUrgent = null;
    // The demo has one scripted prompt at a time, which its Enter hint is about.
    if (this.mode.kind !== 'normal' || (!this.simulated && Date.now() - this.lastInputAt < AUTO_SELECT_IDLE_MS)) return false;
    const was = this.current();
    const cur = this.selected();
    const held = this.follow === null ? undefined : this.node(this.follow);
    // It stays with a step that needs you until that is done with.
    if (!held || !URGENT.has(held.status)) this.follow = this.pendingUrgent ?? followOf(this.snap);
    if (this.pendingUrgent !== null && (this.view.selected === null || !cur || !URGENT.has(cur.status))) {
      this.select(null);
      if (this.simulated) this.message = null;
      if (this.follow === this.pendingUrgent) this.pendingUrgent = null;
    }
    return this.current() !== was;
  }

  /** OSC 7501 records only for what no agent pane reports itself (ARCHITECTURE §7). */
  private emitRecords(): void {
    if (this.closed) return;
    const s = this.snap!;
    const want = new Map<string, string>();
    const prefs = readNotifyPrefs();
    const [gate, hold, finish] = [prefs.gate.includes('rex'), prefs.hold.includes('rex'), prefs.finish.includes('rex')];
    for (const n of s.nodes) {
      if (gate && n.type === 'gate' && n.status === 'waiting on you') want.set(`gate/${n.id}`, `state=blocked:kind=permission:msg=${b64(`Gate ${n.label}: your decision`)}`);
      for (const h of hold ? (n.holds ?? []) : []) want.set(`hold/${n.id}`, `state=blocked:kind=question:msg=${b64(`${n.label}: ${h.reason.replace(/_/g, ' ')}`)}`);
      if (hold && n.type === 'agent' && isQuiet(n) && !(n.holds ?? []).length) want.set(`hold/${n.id}`, `state=blocked:kind=question:msg=${b64(`${n.label}: quiet`)}`);
      if (finish && n.type === 'report' && n.status.startsWith('out')) want.set(`report/${n.id}`, `state=done:msg=${b64(`Report ${n.label} ready`)}`);
    }
    if (finish && s.state === 'ended') want.set(`run/${s.run_id}`, `state=done:msg=${b64(`Run ${s.detail}`)}`);
    if (hold && s.state === 'paused' && s.detail === 'stalled') want.set(`run/${s.run_id}`, `state=blocked:kind=question:msg=${b64('Run stalled')}`);
    for (const [id, v] of want) {
      if (this.records.get(id) !== v) this.term.write(`\x1b]7501;id=${id}:${v}\x07`);
    }
    for (const id of this.records.keys()) if (!want.has(id)) this.term.write(`\x1b]7501;state=clear:id=${id}\x07`);
    this.records = want;
  }

  /** Scheduling paused? Uses the snapshot's `paused` flag when the daemon sends one. */
  private isPaused(): boolean {
    const s = this.snap;
    if (!s) return false;
    const flag = (s as RunSnapshot & { paused?: unknown }).paused;
    return typeof flag === 'boolean' ? flag : this.pauseRequested;
  }

  private flash(text: string, error = false): void {
    this.message = { text, error, at: Date.now() };
    this.render();
  }

  /** The step that keys act on. */
  private selected(): NodeView | null {
    const id = this.current();
    return this.snap?.nodes.find((n) => n.id === id) ?? null;
  }

  private node(id: string): NodeView | undefined {
    return this.snap?.nodes.find((x) => x.id === id);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  private render(): void {
    if (this.closed) return;
    const scr = this.scr;
    const p = this.p;
    const now = Date.now();
    scr.clear();
    const s = this.snap;
    if (!s) {
      scr.text(2, 1, `rex-wf canvas — connecting to run ${this.runId}…`, { fg: p.dim });
    } else {
      const area = this.graphRect();
      this.graph = graphOfRun(s, this.view.selected, now, this.follow);
      this.scene = this.scenes.get(this.graph, area.w, area.h);
      if (this.listView) {
        const r = this.listRect();
        this.list.cursor = this.listRows.findIndex((n) => n.id === this.current());
        clampList(this.list, this.listRows, r.h);
        if (this.current() === null) this.list.cursor = -1;
        if (r.h) drawRunList(scr, p, r, this.list, this.listRows, now, this.openPanes);
      } else {
        clampView(this.view, this.scene, area.w, area.h, this.graph);
        // Under a box the sprites are hidden: the cells draw the borders and lines meanwhile.
        this.seen = drawGraph(scr, this.graph, this.scene, screenView(this.view, area), p, area.y + area.h, { pixels: this.pixels.on && !this.overlayOpen(), glyphEdges: this.pixels.glyphEdges(this.scene), allRoutes: this.allRoutes, area });
      }
      this.drawHead(s);
      this.drawInfo();
    }
    this.drawBar();
    if (this.mode.kind === 'help') {
      if (this.mode.lines) this.box(this.mode.lines, true);
      else this.drawHelp();
    }
    if (this.mode.kind === 'signal') this.drawSignal(this.mode);
    if (this.mode.kind === 'menu') this.drawMenu(this.mode);
    if (this.mode.kind === 'card') this.mode.card.draw(scr, p);
    if (this.mode.kind === 'file') this.mode.view.draw(scr, p);
    if (this.mode.kind === 'panes') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'log') this.mode.view.draw(scr, p, { x: 0, y: 2, w: scr.cols, h: scr.rows - 3 });
    this.paintMotion(now);
    const area = this.graphRect();
    const spr = this.pixels.frame(this.listView ? null : this.graph, this.seen, this.view, p, { cols: area.w, rows: area.h, left: area.x, top: area.y }, this.overlayOpen());
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
    this.animate(now);
  }

  private drawHead(s: RunSnapshot): void {
    const p = this.p;
    const held = s.state === 'running' && this.isPaused();
    const failed = s.nodes.find((n) => n.type === 'report' && this.graph?.nodes.find((g) => g.id === n.id)?.state?.alert === 'error');
    const tone = s.state === 'ended' ? (s.detail === 'failed' ? p.error : p.muted) : s.state === 'paused' ? (s.detail === 'you paused' ? p.muted : p.needs) : held ? p.muted : p.working;
    const dot: Seg = { text: ' · ', fg: p.dim };
    const left: Seg[] = [
      { text: s.workflow, fg: p.fg, bold: true }, dot, { text: s.run_id, fg: p.muted }, dot,
      { text: `${s.state}${s.detail ? ` (${s.detail})` : ''}`, fg: tone, bold: tone !== p.muted },
      ...(held ? [dot, { text: 'scheduling paused', fg: p.muted }] : []),
      ...(failed ? [dot, { text: `✗ ${failed.label} failed`, fg: p.error, bold: true }] : []),
      ...(s.workflow_changed ? [dot, { text: 'workflow changed', fg: p.muted }] : []),
    ];
    const [done, all] = progressOf(this.graph!, this.scene!);
    const right: Seg[] = [
      this.online ? { text: '● live', fg: p.dim } : { text: '○ offline', fg: p.needs, bold: true },
      { text: `   ${done}/${all}`, fg: p.fg }, { text: ' main path', fg: p.muted },
    ];
    drawHeader(this.scr, p, left, right);
  }

  /** Put what moves at `now` over the drawn picture. */
  private paintMotion(now: number): void {
    this.scr.clearOverlay();
    if (this.overlayOpen()) return;
    const f = this.motion.frame(now);
    if (this.listView) paintListMotion(this.scr, f, this.p, this.listRect(), this.list, this.listRows);
    else if (this.graph && this.seen) paintGraphMotion(this.scr, f, this.graph, this.seen, screenView(this.view, this.graphRect()), this.p, this.graphRect(), this.pixels.on);
  }

  /** Is something in motion at `now` where it can be seen? */
  private motionShows(now: number): boolean {
    if (this.overlayOpen()) return false;
    const m = this.motion.inMotion(now);
    if (this.listView) return listMotionShows(m, this.listRect(), this.list, this.listRows);
    return !!this.graph && !!this.seen && graphMotionShows(m, this.graph, this.seen, screenView(this.view, this.graphRect()), this.p, this.graphRect(), this.pixels.on);
  }

  /** Keep one frame timer while there is motion to be seen, else none; the next render() looks again. */
  private animate(now: number): void {
    if (this.closed || !this.motionShows(now)) {
      if (this.nextFrame) clearTimeout(this.nextFrame);
      this.nextFrame = null;
      return;
    }
    this.nextFrame ??= setTimeout(() => this.guard(() => {
      this.nextFrame = null;
      const at = Date.now();
      this.paintMotion(at);
      const out = this.scr.flush();
      if (out) this.term.write(out);
      this.animate(at);
    }), FRAME_MS).unref();
  }

  /** Does the view show a time that goes on? The list also times what waits. */
  private ticking(): boolean {
    return !!this.snap && this.snap.state !== 'ended' && this.snap.nodes.some((n) => atWork(n) || awaitsSignal(n) || (this.listView && n.started_at && !n.finished_at));
  }

  /** A filled box is drawn over the graph: hide the sprites (they would show through). */
  private overlayOpen(): boolean {
    return ['help', 'signal', 'menu', 'panes', 'log', 'card', 'file'].includes(this.mode.kind);
  }

  /** What the cards have no room for, about the step in use. */
  private drawInfo(): void {
    const scr = this.scr;
    const p = this.p;
    const n = this.selected();
    const y = scr.rows - 2;
    scr.fill(0, y, scr.cols, 1, ' ', {});
    // They change nothing about the run, so no step and not the run's own state can show them.
    const told = this.snap && hookTrouble(this.snap);
    if (told) return void scr.text(1, y, fit(`! ${told}`, scr.cols - 2), { fg: p.needs });
    if (!n) return;
    const { color, badge } = statusStyle(n, p);
    let x = scr.text(1, y, n.label, { fg: p.fg, bold: true }) + 1;
    x = scr.text(x, y, badge, { fg: color });
    if (n.iter) x = scr.text(x, y, `  iter ${n.iter}`, { fg: p.dim });
    if (n.provider) x = scr.text(x, y, `  ${n.provider}`, { fg: p.dim });
    if (n.block_id && this.openPanes.has(n.block_id)) x = scr.text(x, y, ' ↗', { fg: p.muted });
    if (n.usage) x = scr.text(x, y, `  in ${k(n.usage.input)} · cache ${k(n.usage.cache_read)} · out ${k(n.usage.output)}`, { fg: p.dim });
    const detail = n.holds?.[0] ? `${n.holds[0].reason.replace(/_/g, ' ')}: ${n.holds[0].detail}` : (this.waitLine(n) ?? n.detail ?? '');
    if (detail) scr.text(x + 2, y, fit(detail.split('\n')[0]!, scr.cols - x - 3), { fg: n.holds?.length ? p.error : p.dim });
  }

  /** What a waiting step waits for, since when and for how much longer; null for any other step. */
  private waitLine(n: NodeView): string | null {
    const text = waitText(n, Date.now());
    return text && `${text} · waiting ${duration(n, Date.now())}`;
  }

  /** What the keys do now. A message, or a question, takes their place. */
  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const m = this.mode;
    this.spots = [];
    const ask = (text: string, fg: string, keys: KeyHint[] = []) => void drawPrompt(scr, p, y, text, fg, keys);
    if (this.message && ['normal', 'help', 'signal', 'menu', 'log', 'card', 'file'].includes(m.kind)) return ask(this.message.text, this.message.error ? p.error : p.fg);
    if (m.kind === 'input') {
      const keys: KeyHint[] = [['enter', 'ok'], ['esc', 'cancel']];
      const head = `${m.title}: `;
      return ask(`${head}${fitTail(m.buf, scr.cols - 6 - textWidth(head) - keysWidth(keys))}█`, p.fg, keys);
    }
    if (m.kind === 'panes') return ask(`Rebind slot "${m.slot}" to the pane you pick`, p.fg);
    if (m.kind === 'stop') return ask('Stop this run? Running agents keep running; the run is marked ended (stopped).', p.needs, [['y', 'stop'], ['n', 'cancel']]);
    const spots = drawKeys(scr, p, y, this.keys());
    if (m.kind === 'normal') this.spots = spots.map(({ x, w, key }) => ({ x, w, key: key.length === 1 ? { kind: 'char', ch: key, ctrl: false, alt: false } : { kind: 'key', name: key as 'enter' | 'esc', shift: false } }));
  }

  private keys(): KeyHint[] {
    const back: KeyHint = ['esc', 'back'];
    switch (this.mode.kind) {
      case 'card':
        return [back, ['', 'only the card decides']];
      case 'file':
        return [back, ['', 'reading files']];
      case 'signal':
        return [['↑↓', 'scroll'], back];
      case 'log':
        return [back, ['', 'closing the log does not stop the command']];
      case 'normal':
        break;
      default:
        return [back];
    }
    const n = this.selected();
    const pending = this.pendingUrgent ? this.node(this.pendingUrgent) : undefined;
    const gates = this.gates();
    const out: KeyHint[] = [];
    if (this.isPaused()) out.push(['p', 'resume']);
    if (pending && !gates.includes(pending)) out.push(['esc', `${pending.label} ${pending.status}`]);
    if (gates.length) out.push(['d', gates.length === 1 ? `decide ${gates[0]!.label}` : `decide (${gates.length})`]);
    if (n && n.status !== 'waiting on you') out.push(['enter', n.wait ? 'how to signal' : 'open']);
    if (n && recoverable(n)) out.push(['r', 'recover']);
    out.push(['v', 'view']);
    if (!this.listView) out.push(['a', this.allRoutes ? 'fewer routes' : 'routes']);
    out.push(['L', this.listView ? 'graph' : 'list']);
    return [...out.slice(0, 6), ['?', 'help']];
  }

  /** The gates that wait for a decision. */
  private gates(): NodeView[] {
    return this.snap?.nodes.filter((n) => n.type === 'gate' && n.status === 'waiting on you') ?? [];
  }

  private drawHelp(): void {
    const lines = [
      'rex-wf canvas',
      '',
      '←↑↓→ / hjkl          select a step (Tab / Shift-Tab cycle) · Esc follows the run again',
      'a                    show every route, or only those that matter now',
      'd                    open the decision that waits (opening it never decides)',
      'L                    switch between graph and list',
      'g                    pixels or characters for the lines of the graph',
      'Enter / click        agent: go to its pane (↗ = open) · report: open',
      '                     ‹ 1 or 2 › : the next step on that side',
      '                     shell: its log, live while it runs',
      '                     gate: open its card (opening it never decides)',
      '                     wait: the command that sends its signal',
      'on the card          1-9 or a letter picks a choice; landing asks to confirm the commit',
      '                     y confirms · n / Esc go back · Ctrl-S sends feedback · v reads',
      'A                    on the card: accept untested code (tests SKIPPED at that commit)',
      'v                    view output / log / report / diff (a floating pager in Rex)',
      'r                    recovery: resume · restart fresh · retry · complete manually · clear',
      'p / S                pause-resume scheduling / stop the run',
      this.simulated ? 'q                    leave the demo and discard its sample files' : 'q                    quit the canvas (the run keeps going)',
      '',
      this.simulated ? 'The demo selects the failed test and review gate when they need you.' : 'The view goes to a step that newly needs you once you have not typed for a few seconds.',
      '',
      'Esc to close',
    ];
    this.box(lines);
  }

  private drawMenu(m: { title: string; items: { label: string }[] }): void {
    this.box([m.title, '', ...m.items.map((it, i) => `[${i + 1}] ${it.label}`), '', 'Esc to cancel']);
  }

  private box(lines: string[], keepLast = false): void {
    drawBox(this.scr, this.p, lines, { keepLast });
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------

  /** Any deliberate input: resets the idle clock. */
  private touch(): void {
    this.away = false;
    this.lastInputAt = Date.now();
  }

  private onMouse(m: Mouse): void {
    if (this.mode.kind === 'panes') {
      const mode = this.mode;
      this.touch();
      void mode.picker
        .mouse(m)
        .then((r) => this.onPicked(mode, r))
        .catch((e: Error) => this.flash(e.message, true));
      return;
    }
    if ((this.mode.kind === 'log' || this.mode.kind === 'file') && m.wheel) {
      this.mode.view.wheel(m.wheel);
      return this.render();
    }
    if (this.mode.kind === 'signal' && m.wheel) {
      this.touch();
      boxScrollWheel(this.mode.scroll, m.wheel);
      return this.render();
    }
    if (this.mode.kind === 'card') {
      this.gesture.abort();
      this.touch();
      return void this.onCard(this.mode.card, this.mode.card.mouse(m));
    }
    if (!this.scene || this.mode.kind !== 'normal' || Date.now() - this.cardClosedAt < DOUBLE_CLICK_MS) return void this.gesture.abort();
    if (m.wheel) {
      this.gesture.cancel();
      this.touch();
      if (this.listView) {
        listWheel(this.list, this.listRows, this.listRect().h, m.wheel);
        this.select(this.listRows[this.list.cursor]?.id ?? null);
      } else this.pan(m.wheel);
      return this.render();
    }
    const area = this.graphRect();
    const hidden = !this.listView && !m.release && !m.drag && m.button === 0 && inRect(area, m.x, m.y) ? offscreenAt(this.scene, screenView(this.view, area), m.x, m.y) : null;
    if (hidden) {
      this.gesture.cancel();
      this.touch();
      this.select(hidden);
      return this.render();
    }
    // Nothing changes on the press: selecting could scroll the graph and move the box off the pointer.
    for (const e of this.gesture.feed(m, (x, y) => this.nodeAt(x, y))) {
      if (e.kind !== 'click' || e.button !== 0 || e.count !== 1 || !e.t) continue;
      const now = this.nodeAt(e.x, e.y);
      if (now?.id !== e.t.id) continue;
      this.touch();
      if (e.t.key) {
        void this.onKey(e.t.key).catch((err: Error) => this.flash(err.message, true));
        continue;
      }
      this.select(now.id);
      if (now.iter !== e.t.iter || now.block !== e.t.block) {
        this.flash(`${this.node(now.id)?.label ?? now.id} changed while you clicked; click again`, true);
        continue;
      }
      this.render();
      void this.open().catch((err: Error) => this.flash(err.message, true));
    }
  }

  private pan(d: number): void {
    const { w, h } = this.graphRect();
    wheelView(this.view, this.scene!, w, h, d, this.graph!);
  }

  /** The node drawn at a cell, never one hidden behind the header or the footer; or the key there. */
  private nodeAt(x: number, y: number): Pressed {
    const i = y === this.scr.rows - 1 ? this.spots.findIndex((s) => x >= s.x && x < s.x + s.w) : -1;
    if (i >= 0) return { id: `key ${i}`, iter: 0, block: null, key: this.spots[i]!.key };
    const r = this.listView ? this.listRect() : this.graphRect();
    if (!this.seen || !inRect(r, x, y)) return null;
    const hit = this.listView ? listHit(this.list, this.listRows, r, { x, y }) : null;
    const n = this.node((this.listView ? this.listRows[hit ?? -1]?.id : hitTest(this.seen, screenView(this.view, r), x, y)) ?? '');
    return n ? { id: n.id, iter: n.iter, block: n.block_id ?? null } : null;
  }

  private onPaste(text: string): void {
    const m = this.mode;
    if (m.kind === 'card') {
      m.card.paste(text);
      this.desk.keepDraft(m.card);
    } else if (m.kind === 'input') m.buf += cleanPaste(text, false);
    else return this.flash('paste ignored: only a text prompt takes pasted text', true);
    this.touch();
    this.render();
  }

  private async onKey(k: Key): Promise<void> {
    this.lastInputAt = Date.now();
    this.gesture.cancel();
    const m = this.mode;
    if (m.kind !== 'card') this.desk.saw(k); // it may still be down when a card opens
    if (k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
    if (m.kind === 'help') {
      this.touch();
      this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'signal') {
      this.touch();
      if (!boxScrollKey(m.scroll, k)) this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'menu') {
      if (k.kind === 'key' && k.name === 'esc') {
        this.touch();
        this.mode = { kind: 'normal' };
      } else if (k.kind === 'char' && /^[1-9]$/.test(k.ch)) {
        this.touch();
        const it = m.items[Number(k.ch) - 1];
        this.mode = { kind: 'normal' };
        if (it) await it.run();
      }
      return this.render();
    }
    if (m.kind === 'panes') return this.onPicked(m, await m.picker.key(k));
    if (m.kind === 'card') {
      this.touch();
      return this.onCard(m.card, m.card.key(k));
    }
    if (m.kind === 'file') {
      this.touch();
      if (m.view.key(k) === 'close') this.mode = m.back;
      return this.render();
    }
    if (m.kind === 'log') {
      this.touch();
      if (m.view.key(k) === 'close') this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'stop') {
      this.touch();
      this.mode = { kind: 'normal' };
      if (k.kind === 'char' && k.ch === 'y') {
        await this.ipc.call('stop', { run_id: this.runId });
        this.flash('run stopped');
      }
      return this.render();
    }
    if (m.kind === 'input') {
      if (k.kind === 'key' && k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.kind === 'key' && k.name === 'backspace') m.buf = dropLast(m.buf);
      else if (k.kind === 'key' && k.name === 'enter') {
        this.mode = { kind: 'normal' };
        this.touch();
        if (m.buf.trim()) await m.submit(m.buf.trim());
        return this.render();
      } else if (k.kind === 'char' && !k.ctrl && isPrintable(k.ch)) m.buf += k.ch;
      else return;
      this.touch();
      return this.render();
    }
    // normal
    if (k.kind === 'key') {
      if (k.name === 'esc') {
        this.select(null);
        this.lastInputAt = 0; // to where the run is now
        this.maybeFollow();
        return this.render();
      }
      if (k.name === 'enter') return this.open();
      if (k.name === 'up' || k.name === 'down' || k.name === 'left' || k.name === 'right') return this.move(k.name);
      if (k.name === 'tab' || k.name === 'backtab') return this.cycle(k.name === 'tab' ? 1 : -1);
      return;
    }
    if (k.ctrl || k.alt) return;
    const ch = k.ch;
    if (ch === 'q') return this.quit();
    if (ch === '?') {
      this.touch();
      this.mode = { kind: 'help' };
      return this.render();
    }
    if (ch === 'h') return this.move('left');
    if (ch === 'l') return this.move('right');
    if (ch === 'k') return this.move('up');
    if (ch === 'j') return this.move('down');
    if (ch === 'v') return this.view_(this.selected());
    if (ch === 'a' && !this.listView) {
      this.allRoutes = !this.allRoutes;
      return this.render();
    }
    if (ch === 'd') return this.decideMenu();
    if (ch === 'r') return this.recoverMenu();
    if (ch === 'L') return this.setListView(!this.listView);
    if (ch === 'g') return this.flash(this.pixels.toggle());
    if (ch === 'p') {
      const paused = this.isPaused();
      await this.ipc.call(paused ? 'resume' : 'pause', { run_id: this.runId });
      this.pauseRequested = !paused;
      return this.flash(paused ? 'resumed' : 'paused: running agents continue, nothing new starts');
    }
    if (ch === 'S') {
      this.touch();
      this.mode = { kind: 'stop' };
      return this.render();
    }
    const n = this.selected();
    if (n?.status !== 'waiting on you' || !choiceFor(n.choices ?? [], ch)) return;
    this.touch();
    this.message = null;
    this.openCard(n, { key: ch });
    this.render();
  }

  private move(dir: 'up' | 'down' | 'left' | 'right'): void {
    if (!this.scene) return;
    this.touch();
    if (this.listView) {
      if (dir === 'up' || dir === 'down') {
        listKey(this.list, this.listRows, { kind: 'key', name: dir, shift: false }, this.listRect().h);
        this.select(this.listRows[this.list.cursor]?.id ?? null);
      }
      return this.render();
    }
    const id = neighbour(this.scene, this.current(), dir);
    if (id) this.select(id);
    this.render();
  }

  /** The decision that waits; which one, if several do. */
  private decideMenu(): void {
    const open = (n: NodeView) => {
      this.touch();
      this.message = null;
      this.select(n.id);
      this.openCard(n);
      this.render();
    };
    const gates = this.gates();
    const n = this.selected();
    if (!gates.length) return this.flash('no decision waits for you', true);
    if (gates.length === 1) return open(gates[0]!);
    if (n && gates.includes(n)) return open(n);
    this.touch();
    this.mode = { kind: 'menu', node: gates[0]!.id, iter: gates[0]!.iter, title: 'Which decision?', items: gates.slice(0, 9).map((g) => ({ label: g.label, run: () => { const now = this.node(g.id); if (now && this.gates().includes(now)) open(now); } })) };
    this.render();
  }

  private cycle(d: number): void {
    const nodes = this.snap?.nodes ?? [];
    if (!nodes.length) return;
    this.touch();
    const i = nodes.findIndex((n) => n.id === this.current());
    this.select(nodes[(i + d + nodes.length) % nodes.length]!.id);
    this.render();
  }

  private async open(): Promise<void> {
    const n = this.selected();
    if (!n) return;
    this.touch();
    if (n.status === 'waiting on you') {
      this.message = null;
      this.openCard(n);
      return this.render();
    }
    if (n.type === 'agent' && n.block_id) return this.enterPane(n, n.block_id);
    if (n.wait) {
      this.mode = { kind: 'signal', node: n.id, iter: n.iter, scroll: newBoxScroll() };
      return this.render();
    }
    if (n.type === 'shell' && n.status === 'working' && !this.simulated) return this.openLog(n);
    return this.view_(n);
  }

  /** What a waiting step waits for, and the command that tells it so, to be copied. Showing it sends nothing. */
  private drawSignal(m: Extract<Mode, { kind: 'signal' }>): void {
    const n = this.node(m.node);
    const wait = n?.wait;
    if (!n || !wait) return; // `update` closes it
    const w = Math.max(1, this.scr.cols - 8); // of drawBox
    const until = wait.deadline ? `It gives up at ${new Date(wait.deadline).toLocaleString()} and goes on over "timeout".` : 'It has no time limit.';
    const lines = [
      `${n.label} waits for signal ${wait.signal}`,
      '',
      'Whatever it waits for sends it with:',
      '',
      ...commandLines(wait.command, w),
      '',
      `Iteration ${n.iter}, waiting ${duration(n, Date.now())}. ${until}`,
      '',
      'Sent again with the same --signal-id it changes nothing.',
      'Esc to close',
    ];
    drawBox(this.scr, this.p, lines, { wrap: true, scroll: m.scroll });
  }

  /**
   * Follow a running command's log in a floating pane of its own (`rex-wf log`), which reads the run's
   * files and so outlives this canvas. Outside Rex, or when no pane can be opened, it shows here.
   */
  private async openLog(n: NodeView): Promise<void> {
    const self = process.env.REX_BLOCK;
    let why = '';
    if (self) {
      try {
        await openFloatingPane(this.rex, self, { label: `log ${n.label}`, argv: [binPath(), 'log', n.id, '--run', this.runId, '--iter', String(n.iter)], cwd: this.snap!.repo, env: runEnv() });
        return;
      } catch (e) {
        why = (e as Error).message.split('\n')[0]!;
      }
    }
    if (this.closed || this.mode.kind !== 'normal') return;
    this.mode = { kind: 'log', view: new LogView(runPathsOf(this.snap!.repo, this.runId), n.id, n.iter, n.label) };
    if (why) this.flash(`no pane for the log: ${why}`, true);
    else this.render();
  }

  /** Go to an agent's pane, wherever it is now (its session comes from the pane id, never from the node). */
  private async enterPane(n: NodeView, block: string): Promise<void> {
    const self = process.env.REX_BLOCK || null;
    let r;
    try {
      r = await this.rex.jump(self, block);
    } catch (e) {
      return this.flash(`could not focus the pane: ${(e as Error).message.split('\n')[0]}`, true);
    }
    if (this.closed) return;
    if (r.status === 'closed') return this.flash(`${n.label}: its pane is closed · v view output · r recover`, true);
    if (r.status === 'manual') {
      if (this.mode.kind !== 'normal') return;
      const inner = Math.max(10, this.scr.cols - 8);
      this.mode = { kind: 'help', lines: [`${n.label} is in another Rex session. Go to:`, '', `session  ${r.place.session}`, `tab      ${r.place.tab}`, `pane     ${r.place.pane}`, '', ...wrap(r.reason, inner), 'Esc to close'] };
      return this.render();
    }
    this.away = true;
    this.flash(`focused ${n.label}`);
    try {
      rememberReturn({ target: block, block_id: self!, ...r.origin, run_id: this.runId, selected_node: n.id, at: new Date().toISOString() });
    } catch (e) {
      this.flash(`focused ${n.label}, but Return to canvas is not available: ${(e as Error).message}`, true);
    }
  }

  // ---------------------------------------------------------------------------
  // The decision card
  // ---------------------------------------------------------------------------

  private card(): DecisionCard | null {
    const m = this.mode.kind === 'file' ? this.mode.back : this.mode;
    return m.kind === 'card' ? m.card : null;
  }

  private openCard(n: NodeView, o: { guarded?: boolean; key?: string } = {}): void {
    this.mode = { kind: 'card', card: this.desk.card(this.snap!, n, o) };
  }

  private async onCard(card: DecisionCard, e: CardEvent): Promise<void> {
    this.desk.keepDraft(card);
    if (e?.kind === 'send') return this.decide(card, e.params);
    if (e?.kind === 'close') this.closeCard();
    this.render();
    if (e?.kind === 'view') await this.openFiles(e.evidence.label, [e.evidence.file]);
  }

  private closeCard(): void {
    this.mode = { kind: 'normal' };
    this.cardClosedAt = Date.now();
  }

  private async decide(card: DecisionCard, params: IpcMethods['gate_decide']['params']): Promise<void> {
    const sent = this.desk.send(card, params);
    this.render();
    const { decided, failed } = await sent;
    if (this.closed) return;
    const shown = this.card() === card;
    if (decided) {
      if (shown) this.closeCard();
      return this.flash(decided);
    }
    if (failed && !shown) this.flash(`${card.model.label}: ${failed}`, true);
    else this.render();
  }

  // ---------------------------------------------------------------------------
  // Reading files
  // ---------------------------------------------------------------------------

  private async view_(n: NodeView | null): Promise<void> {
    if (n && this.snap) await this.openFiles(n.label, [n.artifact, ...(n.artifacts ?? [])].filter((f): f is string => !!f));
  }

  private async openFiles(label: string, wanted: string[]): Promise<void> {
    const files = wanted.filter((f) => fs.existsSync(f));
    if (!files.length) return this.flash('nothing to view yet', true);
    const from = this.mode;
    const self = process.env.REX_BLOCK;
    let why = '';
    if (self) {
      try {
        await openFloatingPane(this.rex, self, {
          label: `view ${label}`,
          // The sample never runs a user-supplied command or writes a pager history file.
          argv: this.simulated ? ['/usr/bin/less', '-R', ...files] : ['/bin/sh', '-c', `${process.env.PAGER || 'less -R'} "$@"`, 'sh', ...files],
          ...(this.simulated ? { env: { LESSHISTFILE: '-', LESSSECURE: '1' } } : {}),
          cwd: path.dirname(files[0]!),
        });
        return;
      } catch (e) {
        why = (e as Error).message.split('\n')[0]!;
      }
    }
    if (this.closed || this.mode !== from) return;
    this.mode = { kind: 'file', view: new FileView(label, files), back: from };
    if (why) this.flash(`no pane for the files: ${why}`, true);
    else this.render();
  }

  /**
   * A pane picked for Rebind (already re-checked by the picker): the daemon validates it again and
   * binds. Refused → the picker stays open with the reason. Results for a picker no longer shown are dropped.
   */
  private async onPicked(m: Extract<Mode, { kind: 'panes' }>, r: PickResult): Promise<void> {
    if (this.mode !== m || !r) return this.render();
    if (r.kind !== 'pick') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    let res;
    try {
      res = await this.ipc.call('recover', { run_id: this.runId, node: m.node, action: 'rebind', block_id: r.pane.block_id });
    } catch (e) {
      if (e instanceof DaemonVersionError) {
        if (this.mode === m) this.mode = { kind: 'normal' };
        return this.flash(e.message, true); // no other pane would do
      }
      if (this.mode === m) await m.picker.fail(`${(e as Error).message.split('\n')[0]} — pick another`);
      return;
    }
    if (this.mode === m) this.mode = { kind: 'normal' };
    this.flash(res.detail ?? `slot "${m.slot}" rebound to ${r.pane.label}`);
  }

  private recoverMenu(): void {
    const n = this.selected();
    if (!n) return;
    const items: MenuItem[] = [];
    const call = (action: 'resume' | 'restart' | 'retry' | 'complete' | 'clear' | 'reintegrate' | 'rebind', port?: string, hold?: string) => async () => {
      const r = await this.ipc.call('recover', { run_id: this.runId, node: n.id, action, port, expected_iter: n.iter, ...(hold ? { hold } : {}) });
      this.flash(r.detail ?? action);
    };
    const running = ['working', 'needs you', 'idle'].includes(n.status) || isQuiet(n) || !!n.holds?.length;
    // Finished, but routing stopped (nothing went downstream): it may run again, even after its hold was cleared.
    const stopped = !!n.rerunnable;
    if (n.type === 'agent' && n.slot) {
      const slot = n.slot;
      items.push({
        label: `Rebind slot "${slot}" to another pane…`,
        run: () => {
          // Panes bound to the run's other slots are not offered; the current one is (an agent restarted in it).
          // The run's bindings, not the nodes' last delivery pane (unset before a node is reached, stale after
          // a rebind); a daemon too old to report them falls back to the nodes.
          const bound = this.snap?.bindings;
          const taken = bound
            ? Object.entries(bound).flatMap(([s, b]) => (s === slot ? [] : [b]))
            : (this.snap?.nodes ?? []).filter((x) => x.slot && x.slot !== slot && x.block_id).map((x) => x.block_id!);
          // Nor the tabs whose replies this run combines: nothing is ever typed into those.
          const sources = runInputInfos(runPathsOf(this.snap!.repo, this.runId)).flatMap((x) => (x.kind === 'reply' ? [x.source] : []));
          const picker = new PanePicker({ rex: this.rex, title: `Rebind slot "${slot}" (${n.label}) to a pane`, exclude: [...taken, ...sources], onChange: () => this.render() });
          this.mode = { kind: 'panes', node: n.id, slot, picker };
          void picker.refresh();
        },
      });
      if (stopped) items.push({ label: 'Retry (run the same task again in the bound pane)', run: call('retry') });
    } else if (n.type === 'agent' && stopped && !running) {
      items.push({ label: 'Retry (same task)', run: call('retry') });
      items.push({ label: 'Restart fresh from disk (new session)', run: call('restart') });
    } else if (n.type === 'agent' && running) {
      // Resume only when the agent process is gone (its pane died or it never started) and there is a
      // session to resume: resuming a live agent runs two processes on one session; resuming without
      // a session id silently cold-starts (SPEC §2.5). The item keeps its place so numbers stay stable.
      const gone = !!n.holds?.some((h) => RESUMABLE_HOLDS.has(h.reason));
      const why = !n.session_id
        ? 'no session id was captured for this node; use Restart fresh'
        : !gone
          ? 'the agent is still running; Resume is for a pane that died or never started (use Restart fresh)'
          : null;
      if (why) items.push({ label: 'Resume session — not available', run: () => this.flash(`cannot resume: ${why}`, true) });
      else items.push({ label: 'Resume session (same session, full launch flags)', run: call('resume') });
      items.push({ label: 'Restart fresh from disk (new session)', run: call('restart') });
    }
    if (n.type === 'shell' && (running || stopped)) items.push({ label: 'Retry the command', run: call('retry') });
    if (n.type === 'wait' && stopped) items.push({ label: 'Wait again (for a new signal)', run: call('retry') });
    if (n.type !== 'gate') for (const port of n.manual_ports ?? []) items.push({ label: `Complete manually → fire "${port}" (logged as an override)`, run: call('complete', port) });
    if (n.holds?.some((h) => h.reason === 'base_moved')) {
      items.push({ label: 'Re-integrate on the new base', run: call('reintegrate') });
      items.push({ label: 'Stop the run', run: async () => void (this.mode = { kind: 'stop' }) });
    }
    // Clearing an attach delivery-safety hold is consent to type the task into exactly that process.
    const holds = n.holds ?? [];
    for (const h of holds) {
      const pid = unconfirmedPid(h.id);
      if (pid !== null) items.push({ label: `Deliver anyway into this process (pid ${pid})`, run: call('clear', undefined, h.id) });
    }
    const other = holds.filter((h) => unconfirmedPid(h.id) === null);
    // Next to such a hold, a plain Clear names its hold so it never doubles as that consent. A plain
    // Clear never clears a delivery-safety hold that replaced the one shown meanwhile (the daemon skips
    // those without their id), so consent is only ever given by the item naming its pid.
    if (other.length === holds.length && other.length) items.push({ label: 'Clear the hold (I fixed it)', run: call('clear') });
    else for (const h of other) items.push({ label: `Clear the ${h.reason} hold (I fixed it)`, run: call('clear', undefined, h.id) });
    if (!items.length) return this.flash(n.type === 'gate' ? 'gates are decided, not recovered (Enter)' : 'nothing to recover here', true);
    this.touch();
    this.mode = { kind: 'menu', node: n.id, iter: n.iter, title: `Recover ${n.label}`, items };
    this.render();
  }
}

/** Is there anything that `r` could do about it? */
const recoverable = (n: NodeView): boolean => !!n.holds?.length || ['needs you', 'working', 'idle'].includes(n.status) || isQuiet(n) || !!n.wait || (n.type === 'wait' && !!n.rerunnable);

/** The pid an attach delivery-safety hold is about (`<node>:<iter>:<reason>:unconfirmed@<block>/<pid>`), else null. */
export function unconfirmedPid(holdId: string): number | null {
  const m = /:unconfirmed@[^/]*\/(\d+)$/.exec(holdId);
  return m ? Number(m[1]) : null;
}

/** Remove the last grapheme (one Backspace). */
function dropLast(s: string): string {
  const gs = graphemes(s);
  gs.pop();
  return gs.join('');
}

function k(n: number): string {
  return n < 0 ? 'n/a' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
