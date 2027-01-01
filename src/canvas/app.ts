/**
 * The canvas of a run: live and interactive, in a terminal of its own (`rex-wf canvas`: `run`), or in a Rex block
 * (src/plugin/canvasBlock.ts: a `CanvasHost`, which attaches a terminal and feeds it the run).
 * Talks to the daemon over its socket; never decides anything itself (gate decisions and recovery
 * are daemon calls; the landing confirm is the daemon's 2-step protocol, shown on the decision card).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type FocusTarget, type IpcMethods, type NodeView, PROTOCOL_VERSION, type RunSnapshot, type SeenHold, type RunTarget, seenHolds, targetOf } from '../schema/ipc.ts';
import { WITHHELD, isWithheld } from '../schema/fileNames.ts';
import { signalHelp } from '../schema/signal.ts';
import { attentionNode, isQuiet } from '../schema/attention.ts';
import { DaemonVersionError, type IpcClient, binPath, connectDaemon } from '../engine/ipcClient.ts';
import { runEnv } from '../cli/launch.ts';
import { forgetReturns, rememberReturn } from '../engine/canvasReturn.ts';
import { ITER_FILES } from '../engine/paths.ts';
import { FILE_VIEWER, RexClient, reasonOf } from '../engine/rexClient.ts';
import { canvasAlertNotes, hasGates, readNotifyPrefs, silentEvents } from '../engine/notify.ts';
import { runInputInfos } from '../engine/runInputs.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import { Screen, fit, fitTail, graphemes, plainText, textWidth, wrap } from './buffer.ts';
import type { CardEvent, DecisionCard } from './decisionCard.ts';
import { DecisionDesk, type Submit } from './decisionDesk.ts';
import { type DecisionModel, OTHER_RUN, choiceFor, sameRun } from './decisionModel.ts';
import { openFloatingPane } from './filePane.ts';
import { FileView } from './fileView.ts';
import { FileViewerCoordinator, refusalLine, refusalText } from './fileViewer.ts';
import { FactReader } from './inspectorFacts.ts';
import { actionOf } from './inspectorDecision.ts';
import { type ItemId, StepInspectorModel, isWritten, stageRows } from './inspectorModel.ts';
import { type StepFile, prose } from './inspectorRows.ts';
import { INLINE_MIN, INSPECTOR_MIN_COLS, StepInspectorView, drawDock, inspectorRect, inspectorWidth } from './inspectorView.ts';
import type { Frame } from './calm.ts';
import { type GraphViewModel, atWork, awaitsSignal, commandLines, duration, followOf, graphOfRun, runBadge, statesOf, waitText } from './graphModel.ts';
import { type Palette, type Scene, SceneCache, type ViewState, clampView, drawGraph, hitTest, neighbour, offscreenAt, palette, placeOf, progressOf, stageAt, stageOf, wheelView } from './renderer.ts';
import { GestureTracker } from './gesture.ts';
import { type RunRow, drawRunList } from './listView.ts';
import { LogView } from './logView.ts';
import { FRAME_MS, MotionModel } from './motion.ts';
import { graphMotionShows, listMotionShows, paintGraphMotion, paintListMotion } from './motionView.ts';
import { type BoxScroll, type HintAction, type HintSpot, type KeyHint, type LinkState, MIN_HAIRLINE_ROWS, type Rect, type Seg, actionId, boxScrollKey, boxScrollWheel, clampList, ctrlKey, drawBox, drawHeader, drawKeys, drawPrompt, hint, keysWidth, linkSeg, listHit, listKey, listWheel, newBoxScroll, newList, note } from './widgets.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';
import { type Theme, ThemeProbe } from './theme.ts';
import { GONE, type FileCheck, NOT_READABLE, PAGER_COPY_SH, type PagerCopy, canRead, checkFile, copyForPager, runRoot } from '../engine/runFiles.ts';
import { inRect, screenView } from './viewport.ts';

/**
 * What a mouse press landed on: a step in one iteration, a stage, a key on the last row, the words for what is
 * off screen, or a row of the Inspector. A release only activates it if this is still what is there.
 */
type Pressed =
  | { kind: 'step'; id: string; iter: number; block: string | null }
  | { kind: 'stage'; id: string }
  | { kind: 'key'; id: string; does: HintAction }
  | { kind: 'off'; id: string }
  /** A row of the Inspector, about one iteration of a step; `item`: what of it can be used, if anything. */
  | { kind: 'row'; id: string; item: ItemId | null }
  | null;
type MenuItem = { label: string; run: () => Promise<void> | void };
/** What was on the screen when a person asked for something: it must not be done to anything else. */
type Subject = Pick<RunSnapshot, 'run_id' | 'repo' | 'started_at'> & { node: string | null; iter: number; /** What the run was held by then. */ holds: SeenHold[] };
export type CanvasMethod = 'hello' | 'pause' | 'resume' | 'stop' | 'recover' | 'gate_decide';
export interface CanvasIpc extends Pick<IpcClient, 'subscribeCanvas' | 'close'> {
  call<M extends CanvasMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number): Promise<IpcMethods[M]['result']>;
}

/** What a person at a canvas does to its run, but for decisions. */
export type ControlMethod = 'pause' | 'resume' | 'stop' | 'recover';
/** `check` throws when the canvas does not show any more what the person did this to: to be asked right before it goes out. */
export type Control = <M extends ControlMethod>(method: M, params: IpcMethods[M]['params'], check: () => void) => Promise<IpcMethods[M]['result']>;

/** How a canvas looks, for its host to keep. Nothing about what the run does, nor what was written in it. */
export interface CanvasLook {
  listView: boolean;
  allRoutes: boolean;
  inspectorOn: boolean;
  /** The step that the user picked. */
  selected: string | null;
  /** The file viewer beside it. */
  viewerBlockId: string | null;
}

/** What a canvas needs of whoever shows it, where that is not a terminal and a process of its own. */
export interface CanvasHost {
  /** The Rex block that it is in. */
  readonly block: string;
  readonly rex: RexClient;
  readonly control: Control;
  /** The way of a decision that was made on a card. */
  readonly submit: Submit;
  /** As it was kept. */
  readonly look: Partial<CanvasLook>;
  /** The keys that do what a hint of the canvas names now. Null: that has no other key than the canvas's own. */
  keysOf(action: string): string[] | null;
  /** No terminal gets more than this. */
  fit(cols: number, rows: number): { cols: number; rows: number };
  /** While there is no run to show: the one that it is to be, if that is known, and why it is not there. */
  waiting(): { run: string | null; why: string };
  /** To be looked at after everything that happens. */
  changed(): void;
  /** Something in here went wrong, which must not take down whatever else the host has. */
  fault(e: unknown): void;
}

/** What came of opening something. */
export interface Opened {
  /** `shown`: in the canvas or beside it. `focused`: the user is there now. `manual`: the user has to go there themselves. `merged`: something else was asked for meanwhile. */
  status: 'shown' | 'focused' | 'manual' | 'refused' | 'merged' | 'failed';
  message: string;
}

type Mode =
  | { kind: 'normal' }
  /** The Inspector has the keyboard. */
  | { kind: 'inspect' }
  | { kind: 'help'; lines?: string[] }
  /** How to signal iteration `iter` of a waiting step. */
  | { kind: 'signal'; node: string; iter: number; scroll: BoxScroll }
  | { kind: 'card'; card: DecisionCard }
  | { kind: 'file'; view: FileView; back: Mode }
  /** What can be done about iteration `iter` of `node`. */
  | { kind: 'menu'; node: string; iter: number; title: string; items: MenuItem[] }
  /** Which decision to open. An entry stays in its place, also when somebody else decides it meanwhile. */
  | { kind: 'gates'; gates: { id: string; iter: number; label: string }[]; cursor: number }
  /** A running command's log, shown here because no Rex pane could be opened for it. */
  | { kind: 'log'; view: LogView }
  | { kind: 'stop'; of: Subject }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> }
  | { kind: 'panes'; node: string; iter: number; slot: string; picker: PanePicker; of: Subject };
/** What is asked about this very run, or a step of it: over as soon as that is another one. */
const PROMPTS: readonly Mode['kind'][] = ['stop', 'menu', 'panes', 'input', 'signal', 'gates'];

const b64 = (s: string) => Buffer.from(s).toString('base64');
const URGENT = new Set(['waiting on you', 'needs you']);
/** The view goes on to another step only after this long without a key press or click. */
const AUTO_SELECT_IDLE_MS = 4000;
/** Holds that mean the agent process is gone or never started: the only cases Resume is for. */
const RESUMABLE_HOLDS = new Set(['dead_agent', 'spawn_failed', 'startup_timeout']);
const WROTE = 'You were writing: that is kept. Press Esc first, then the keys do what they do here';
/** A second click this soon after the first is the same click (never two actions). */
const DOUBLE_CLICK_MS = 400;
/** How often the file viewer is asked whether what it shows has grown. It reads it again once a second at most. */
const VIEWER_TICK_MS = 250;
/** How often a canvas in a block asks Rex which panes are still there. */
const PANES_MS = 5000;
/** How often the files of the step in use are looked at while nothing of the run is at work. */
const IDLE_LOOK_MS = 5000;
/** How long a canvas that is closing waits for Rex to take an empty pane away. */
const LAST_WORD_MS = 3000;
const CLOSED = Symbol('canvas closed');

/**
 * The clock of whoever is at the canvas: for what they press, what they are told, and how often something is looked at.
 * How long anything of the run takes goes by another one, which can stand still (`runNow`).
 */
const userNow = (): number => Date.now();

/** What is wrong with the run's notifications, in one line; null when nothing is. `brief`: only that something is. */
export function hookTrouble({ hooks: h, run_id }: Pick<RunSnapshot, 'hooks' | 'run_id'>, brief = false): string | null {
  if (!h) return null;
  const n = (['failed', 'unknown'] as const).filter((k) => h.counts[k]).map((k) => `${h.counts[k]} ${k}`);
  if (brief) return n.length ? `notifications: ${n.join(', ')}` : h.blocked ? 'notifications blocked' : null;
  if (!n.length) return h.blocked ? `notifications: ${h.blocked}` : null;
  const last = h.problems.at(-1);
  return `notifications: ${n.join(', ')} · rex-wf hooks --run ${run_id}${last ? ` · ${last.hook_id}: ${last.error ?? last.state}` : ''}`;
}

export class CanvasApp {
  private term!: Term;
  private scr: Screen;
  /** The connection that tells of the run. Null while there is none, and in a host, which has ways of its own for all that goes out. */
  private ipc: CanvasIpc | null = null;
  private joining = false;
  private simulated = false;
  /** Attached to a daemon: Rex may be asked about panes. */
  private live = false;
  private rex: RexClient;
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
  /** Does the daemon answer? In a host that says so. */
  private link: LinkState = 'live';
  /** When it was last heard, by its `hello` or a run that it pushed. A host says that, too. */
  private seenAt: number | null = null;
  private mode: Mode = { kind: 'normal' };
  private message: { text: string; error: boolean; at: number } | null = null;
  private p: Palette = palette(true);
  private readonly themes = new ThemeProbe();
  private records = new Map<string, string>();
  private runId: string;
  private readonly host: CanvasHost | null;
  private readonly canvasId: string;
  /** There is a terminal to draw on. One of a host comes and goes. */
  private shown: boolean;
  /** Of a host's terminal. */
  private beats: NodeJS.Timeout[] = [];
  private theme: Theme = { fg: null, bg: null, dark: true };
  /** The run on the screen does not exist any more: nothing in it can be decided, and nothing be done to it. */
  private gone = false;
  /** Somebody else took the user away from what they were writing: until they press Esc or click, what they type is still that. */
  private wrote = false;
  private initialFocus?: FocusTarget;
  private listView = false;
  private readonly list = newList();
  private listRows: (RunRow & { selectable: true })[] = [];
  /** The stage whose members alone the list shows, opened from its counts on the graph. */
  private stage: { id: string; name: string; members: string[] } | null = null;
  /** `i`: the user wants the Inspector, wherever there is room for it. */
  private inspectorOn = true;
  private readonly inspector = new StepInspectorView();
  private readonly facts = new FactReader();
  private lookedAt = 0;
  /** The minute that the Inspector shows of a gate that waits. */
  private minute: number | null = null;
  /** The Inspector had the keyboard, there, when something came over it (`under`) or it had to go for want of room (`resting`). */
  private under: { of: string | null; item: ItemId | null } | null = null;
  private resting: { of: string | null; item: ItemId | null } | null = null;
  /** Counts the files that were asked for: only the last one may still open anything. */
  private picks = 0;
  /** The open decision was last drawn in the Inspector, not on the card. */
  private inline = false;
  private viewer: FileViewerCoordinator | null = null;
  private dirty = true;
  private closed = false;
  private fatal: unknown = null;
  private resolveClosed!: () => void;
  private readonly closedP = new Promise<void>((r) => (this.resolveClosed = r));
  /** Last key press / click / paste (ms). 0 = never, so the first urgent node is selected at once. */
  private lastInputAt = 0;
  /** A node that became urgent while the user was busy; followed once they are idle. */
  private pendingUrgent: string | null = null;
  /** The user picked a step while the footer named that node: it waits for Esc, and takes no selection away any more. */
  private urgentSeen = false;
  /** Sent to a step that needs nobody any more: no other one is in use until the user picks it. */
  private unbound = false;
  /** Pause state when the snapshot cannot tell (it has no paused flag while nodes are active). */
  private pauseRequested = false;
  /** The keys on the last row, where a click presses them. */
  private spots: HintSpot[] = [];
  private readonly gesture = new GestureTracker<Pressed>({ now: userNow, doubleMs: DOUBLE_CLICK_MS, key: (t) => (t ? `${t.kind} ${t.id}` : '') });
  /** Agent panes that still exist (drawn with ↗). */
  private openPanes: ReadonlySet<string> = new Set();
  /** The user went from here to an agent pane: keep the selection for their return. */
  private away = false;
  private readonly desk: DecisionDesk;
  /** When a card closed (ms): the second click of a double click must not reach the graph under it. */
  private cardClosedAt = 0;

  constructor(runId: string, initialFocus?: FocusTarget, host: CanvasHost | null = null) {
    this.runId = runId;
    this.initialFocus = initialFocus;
    this.host = host;
    this.scr = new Screen(80, 24);
    this.shown = !host;
    this.rex = host?.rex ?? new RexClient();
    this.canvasId = host?.block ?? (process.env.REX_BLOCK || randomUUID());
    this.desk = new DecisionDesk(host?.submit ?? (async (params) => this.daemon().call('gate_decide', params)), userNow, () => this.simulated);
    if (!host) {
      this.term = new Term(process.stdin, process.stdout, { releases: true });
      return;
    }
    this.live = true;
    this.link = 'connecting';
    const { look } = host;
    this.listView = look.listView ?? this.listView;
    this.allRoutes = look.allRoutes ?? this.allRoutes;
    this.inspectorOn = look.inspectorOn ?? this.inspectorOn;
    this.view.selected = look.selected ?? null;
    if (look.viewerBlockId) this.fileViewer(look.viewerBlockId);
  }

  /** Its own block in Rex; null outside Rex. */
  private get self(): string | null {
    return this.host?.block ?? (process.env.REX_BLOCK || null);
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
    const ipc = (this.ipc = local ?? await connectDaemon());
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
      this.term.on('hangup', () => this.quit());
      this.term.off('focus', early);
      this.listen(this.term);
      const subscribe = (ipc: CanvasIpc) => ipc.subscribeCanvas(
        this.runId, this.canvasId,
        (s) => this.guard(() => this.update(s)),
        (e) => {
          let selected = false;
          this.guard(() => { selected = this.focusTarget(e, e.snapshot); });
          return selected;
        },
      );
      await this.untilClosed(subscribe(ipc));
      // A local simulation has no daemon or pane heartbeat, even after a disconnect.
      if (!local) timers.push(
        setInterval(async () => {
          if (this.closed) return;
          // Our pane (or its session) was closed while the process lingered: never outlive it.
          const { self } = this;
          if (self && !(await this.rex.blockExists(self).catch(() => true))) return this.quit();
          await this.lookAtPanes();
          const { ipc } = this;
          try {
            if (ipc) {
              await ipc.call('hello', { protocol: PROTOCOL_VERSION, client: 'canvas' }, 3000);
              return this.setLink('live', userNow());
            }
          } catch {
            ipc!.close();
            if (this.ipc === ipc) {
              this.ipc = null;
              this.setLink('offline', this.seenAt);
            }
          }
          // Only one that shows the run is taken: another one would answer, and what is on the screen would pass for live.
          if (this.closed || this.ipc || this.joining) return;
          this.joining = true;
          let c: CanvasIpc | null = null;
          try {
            c = await connectDaemon();
            await this.untilClosed(subscribe(c));
            if (this.closed) throw CLOSED;
            this.ipc = c;
            this.setLink('live', userNow());
          } catch (e) {
            c?.close();
            if (e === CLOSED) return;
            this.flash(e instanceof DaemonVersionError ? e.message : c ? `the daemon does not show this run: ${(e as Error).message}; retrying…` : 'daemon not reachable; retrying…', true);
          } finally {
            this.joining = false;
          }
        }, 5000),
      );
      timers.push(...this.beat());
      await this.closedP;
    } catch (e) {
      if (e !== CLOSED) this.fatal ??= e;
    } finally {
      for (const t of timers) clearInterval(t);
      this.quit();
      this.ipc?.close();
      await this.lastWord();
      process.off('exit', onExit);
      process.off('uncaughtException', onFatal);
      process.off('unhandledRejection', onFatal);
      for (const sig of signals) process.off(sig, onSignal);
    }
    if (this.fatal) throw this.fatal;
  }

  private daemon(): CanvasIpc {
    if (!this.ipc) throw new Error('nothing was done: the daemon is not reachable');
    return this.ipc;
  }

  /** What a terminal tells, but for its keys: a host looks those up first. */
  private listen(term: Term): void {
    term.on('paste', (t) => this.guard(() => this.onPaste(t)));
    term.on('mouse', (m) => this.guard(() => this.onMouse(m)));
    term.on('resize', ({ cols, rows }) => this.resize(cols, rows));
    term.on('focus', (inFocus) => void this.onFocus(inFocus).catch((e: unknown) => this.crash(e)));
  }

  /** What goes on by itself while there is a terminal. */
  private beat(): NodeJS.Timeout[] {
    return [
      setInterval(() =>
        this.guard(() => {
          let changed = this.maybeFollow();
          if (this.message && userNow() - this.message.at > 6000) {
            this.message = null;
            changed = true;
          }
          if (this.mode.kind === 'log' && this.mode.view.poll()) changed = true;
          if (this.lookAgain()) changed = true;
          if (changed || this.ticking() || this.minuteOf(this.runNow()) !== this.minute) this.render();
        }),
      1000),
      setInterval(() => void this.viewer?.tick(), VIEWER_TICK_MS),
    ];
  }

  /** Which of the panes that it knows of are still there: those of the agents, and the viewer. */
  private async lookAtPanes(): Promise<void> {
    await this.refreshPanes();
    const viewer = this.viewer?.block;
    if (viewer && !(await this.rex.blockExists(viewer).catch(() => true)) && this.viewer?.block === viewer) this.viewer.closed();
  }

  // ---------------------------------------------------------------------------
  // For a host
  // ---------------------------------------------------------------------------

  /** The host opened a terminal, maybe in place of an earlier one: nothing is on it yet. The host sends its keys (`press`). */
  attach(term: Term, size: { cols: number; rows: number }): void {
    this.detach();
    this.term = term;
    this.shown = true;
    this.motion.setFocused(true);
    term.on('theme', (dark) => void this.onTheme(dark).catch((e: unknown) => this.crash(e)));
    this.listen(term);
    term.enter();
    this.resize(size.cols, size.rows);
    this.beats = [...this.beat(), setInterval(() => void this.lookAtPanes().catch((e: unknown) => this.crash(e)), PANES_MS)];
    if (this.viewer?.block) void this.lookAtPanes().catch((e: unknown) => this.crash(e));
    void this.dress(term).catch((e: unknown) => this.crash(e));
  }

  /** The colours of a new terminal, and whether it can show pixels. */
  private async dress(term: Term): Promise<void> {
    const t = await this.themes.read(term);
    if (term !== this.term || !this.shown) return;
    this.setTheme(t);
    this.render();
    await this.pixels.init(term, this.theme, () => this.guard(() => term === this.term && this.render()));
    if (term === this.term && this.shown && this.pixels.on) this.render();
  }

  /** The terminal is gone, or is to go: nothing is drawn, and nothing runs, until the next one. */
  detach(): void {
    if (!this.host || !this.shown) return;
    this.shown = false;
    this.animate(0);
    for (const t of this.beats) clearInterval(t);
    this.beats = [];
    this.gesture.abort();
    this.card()?.blur();
    this.term.write(this.pixels.close());
    this.term.leave();
  }

  /** The terminal has another size now. */
  resize(cols: number, rows: number): void {
    if (!this.shown) return;
    this.guard(() => {
      const size = this.host?.fit(cols, rows) ?? { cols, rows };
      this.gesture.cancel();
      this.card()?.blur();
      this.scr.resize(size.cols, size.rows);
      this.pixels.invalidate();
      this.dirty = true;
      this.render();
    });
  }

  /** The run as it is now. */
  show(s: RunSnapshot): void {
    this.runId = s.run_id;
    this.guard(() => this.update(s));
  }

  /** Its folder was deleted. What is on the screen is how it was last, and nothing can be decided in it. */
  lost(): void {
    this.guard(() => {
      this.gone = true;
      this.dropPrompt();
      this.desk.observe(this.runId, null, this.card());
      this.flash(`run ${this.runId} is gone`, true);
    });
  }

  /**
   * A key from the terminal of a host. `as`: the canvas's own key for what `k` is bound to, null for one that does nothing.
   * `seen`: Rex says that a person pressed it.
   */
  press(k: Key, as: Key | null = k, seen = true): void {
    if (!as) return void this.desk.saw(k); // it may still be down when a card opens
    void this.onKey(k, as, seen).catch((e: Error) => this.flash(e.message, true));
  }

  /** Somebody asks for the decision that is open already: what the user presses next may be meant for something else. */
  rearm(): void {
    this.card()?.armGuard();
  }

  /** May a key be what it is bound to? Else it is text, or for what is open over the canvas. */
  get free(): boolean {
    return this.mode.kind === 'normal' || this.mode.kind === 'inspect';
  }

  /** What has the keyboard. */
  get over(): Mode['kind'] {
    return this.mode.kind;
  }

  get look(): CanvasLook {
    return { listView: this.listView && !this.stage, allRoutes: this.allRoutes, inspectorOn: this.inspectorOn, selected: this.view.selected, viewerBlockId: this.viewer?.block ?? null };
  }

  get snapshot(): RunSnapshot | null {
    return this.snap;
  }

  /** What there is to say about it as data, besides the run and `look`. Of a decision only that it is open. */
  get showing(): { step: NodeView | null; view: 'graph' | 'list'; stage: string | null; paused: boolean; deciding: { node: string; iter: number } | null; inspector: boolean; files: StepFile[]; viewer: { file: string | null; behind: boolean; refused: string | null } | null } {
    const step = this.selected();
    const open = this.card()?.model;
    const { viewer } = this;
    return {
      step, view: this.listView ? 'list' : 'graph', stage: this.stage?.name ?? null, paused: this.isPaused(), deciding: open ? { node: open.node, iter: open.iter } : null, inspector: !!this.dock(),
      files: step ? this.inspect(step).pickOf(null).files : [],
      viewer: viewer?.active ? { file: viewer.file, behind: viewer.behind, refused: viewer.refused && refusalText(viewer.refused).asked } : null,
    };
  }

  /** Why a file that the Inspector names is not to be opened; null if it can be. */
  refusal(file: string): string | null {
    return this.denied(file);
  }

  /** The user, or somebody for them, picked one of the files of the step in use. */
  openFile(file: string): Promise<Opened> {
    const n = this.selected();
    return n ? this.pickFile(n, this.inspect(n).pickOf(null).files, file) : Promise.resolve(this.fail('pick a step first'));
  }

  /** Somebody asked for a file that is not to be opened. Said where any other refusal is, and no earlier pick may say something else later. */
  refuseFile(file: string, why: string): Opened {
    this.picks++;
    const n = this.selected();
    return n ? this.refuse(n.label, file, why) : this.fail('pick a step first', 'refused');
  }

  toggleHelp(): boolean {
    const shown = this.mode.kind !== 'help';
    if (shown) this.cover({ kind: 'help' });
    else this.uncover();
    this.render();
    return shown;
  }

  toggleRoutes(): void {
    this.allRoutes = !this.allRoutes;
    this.render();
  }

  toggleView(): void {
    this.setListView(!this.listView);
  }

  /** Select a step by its id. False: there is none. */
  pickStep(id: string): boolean {
    if (!this.node(id)) return false;
    this.touch();
    if (this.stage && !this.stage.members.includes(id)) this.leaveStage();
    this.select(id);
    this.render();
    return true;
  }

  /**
   * The block is closing, or (not `permanent`) only the process ends, and the same block is back with the next one. Resolves
   * when Rex has taken back a pane that nothing came into.
   */
  close(permanent = true): Promise<void> {
    this.detach();
    this.quit(permanent);
    return this.lastWord();
  }

  /** Let Rex take back a pane for files that nothing came into. */
  private async lastWord(): Promise<void> {
    if (!this.viewer) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.viewer.dispose().catch(() => undefined), new Promise((r) => (timer = setTimeout(r, LAST_WORD_MS)))]);
    clearTimeout(timer);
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
    if (this.host) return this.host.fault(e);
    this.fatal ??= e;
    this.quit();
  }

  /** Clear our OSC 7501 records and restore the terminal. Synchronous and idempotent. `permanent`: nobody can come back to this canvas. */
  private quit(permanent = true): void {
    if (this.closed) return;
    this.closed = true; // first: no update / emitRecords may write after this
    void this.viewer?.dispose().catch(() => undefined);
    this.animate(0);
    try {
      if (!this.simulated && permanent) forgetReturns(this.canvasId);
    } catch {
      // the state dir is not writable: the entry is ignored once this pane is gone
    }
    try {
      for (const id of this.records.keys()) this.term.write(`\x1b]7501;state=clear:id=${id}\x07`);
      this.records.clear();
    } finally {
      if (this.shown) {
        if (this.pixels.on) this.term.write(this.pixels.clear());
        this.term.leave();
      }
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
    if (!this.shown) return;
    this.pixels.invalidate(); // a tab switch may have dropped the images (M0-10)
    const { cols, rows } = this.host ? this.scr : this.term;
    this.scr.resize(cols, rows);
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

  /**
   * The clock of the run: for how long anything in it takes, waits or moves. Nobody knows how that goes on while the daemon
   * does not answer, so it stands still at when that was last heard. What the user does goes by `userNow`.
   */
  private runNow(): number {
    return this.link === 'live' ? userNow() : (this.seenAt ?? userNow());
  }

  /** Whether the daemon answers, and when it was last heard. */
  setLink(link: LinkState, seenAt: number | null): void {
    if (this.closed) return;
    const same = this.link === link && (link === 'live' || this.seenAt === seenAt);
    // What happened while nobody told of it is no news when it is told, which is before this says `live` again.
    if (this.link === 'live' && link !== 'live') this.motion.rebase();
    else if (this.link !== 'live' && link === 'live' && this.snap) this.motion.observe(this.snap, userNow());
    this.link = link;
    this.seenAt = seenAt;
    if (!same) this.guard(() => this.render());
  }

  private setTheme(t: Theme | null): void {
    if (!t) return;
    this.theme = t;
    this.p = palette(t.dark, t);
    this.pixels.setTheme(t);
  }

  private update(s: RunSnapshot, focus?: FocusTarget): void {
    if (this.closed) return;
    if (!this.host) this.seenAt = userNow(); // the daemon says it
    const first = !this.snap;
    const replaced = !!this.snap && !sameRun(this.snap, s);
    const prev = new Map((this.snap?.nodes ?? []).map((n) => [n.id, n.status]));
    this.snap = s;
    this.gone = false;
    if (replaced) {
      this.dropPrompt();
      this.leaveStage();
      this.select(null);
      this.follow = this.pendingUrgent = null;
      this.pauseRequested = false;
      this.message = { text: OTHER_RUN, error: true, at: userNow() };
    }
    this.motion.observe(s, this.runNow());
    this.facts.refresh();
    if (this.live && s.nodes.some((n) => n.block_id && !this.openPanes.has(n.block_id) && prev.get(n.id) !== n.status)) void this.refreshPanes();
    this.setRows();
    // A node that newly needs a human is queued; maybeFollow decides when the view goes there.
    const urgent = s.nodes.find((n) => URGENT.has(n.status) && prev.get(n.id) !== n.status);
    if (urgent && !first && this.pendingUrgent !== urgent.id) {
      this.pendingUrgent = urgent.id;
      this.urgentSeen = false;
    }
    if (!s.nodes.some((n) => n.id === this.view.selected) && !stageOf(this.scene, this.view.selected)) this.view.selected = null;
    if (first || !s.nodes.some((n) => n.id === this.follow)) this.follow = followOf(s);
    // What it offers is about the iteration it was opened for, and must not be done to another one.
    if (this.mode.kind === 'menu' || this.mode.kind === 'signal' || this.mode.kind === 'panes') {
      const { kind, node, iter } = this.mode;
      const now = this.node(node);
      if (now?.iter !== iter || (kind === 'signal' && !now.wait)) {
        this.uncover();
        this.flash(`${now?.label ?? node} ${now && now.iter !== iter ? `is in iteration ${now.iter} now` : 'waits no longer'}`, true);
      }
    }
    if (this.mode.kind === 'gates' && !this.gates().length) this.uncover();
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

  /** Select exactly this step and iteration, and open its decision, guarded. False: it does not wait there any more. */
  focusTarget(target: FocusTarget, snapshot: RunSnapshot | null): boolean {
    if (this.closed) return false;
    if (snapshot && snapshot !== this.snap) this.update(snapshot, target);
    const n = attentionNode(snapshot, target);
    if (!n) {
      // Nor does any other step take its place: a key must not reach one that was not asked for.
      // An open decision is about a step that it names itself.
      if (!this.card()) {
        this.select(null);
        this.unbound = true;
      }
      this.flash(`Stale target: ${target.node_id} · iter ${target.iter} no longer needs you`, true);
      return false;
    }
    const gate = n.type === 'gate' && n.status === 'waiting on you';
    const card = this.card();
    const open = card?.model;
    if (!gate || open?.node !== n.id || open.iter !== n.iter || open.phase.kind === 'stale') {
      this.message = null;
      this.mode = { kind: 'normal' };
      if (open?.phase.kind === 'writing') {
        this.wrote = true;
        if (!gate) this.message = { text: WROTE, error: false, at: userNow() };
      }
      if (gate) this.openCard(n, { guarded: true });
    } else card!.armGuard();
    if (this.stage && !this.stage.members.includes(n.id)) this.leaveStage();
    this.select(n.id);
    this.away = false;
    this.pendingUrgent = null;
    this.lastInputAt = userNow();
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

  /** With a file viewer beside the canvas, a pane this narrow is for the graph alone: the viewer is what is read there. */
  private crowded(): boolean {
    return !!this.viewer?.block && this.scr.cols < INLINE_MIN.cols;
  }

  /** The text area of the Inspector; null while it is not shown. */
  private dock(): Rect | null {
    const r = this.inspectorOn && !this.crowded() ? inspectorRect(this.scr.cols, this.scr.rows) : null;
    return r && r.h >= 4 ? r : null;
  }

  /** The columns beside the Inspector. */
  private mainCols(): number {
    return this.scr.cols - (this.dock() ? inspectorWidth(this.scr.cols) : 0);
  }

  /** Over it are the header and its hairline, under it the line about one step and the keys. */
  private listRect(): Rect {
    return { x: 0, y: 2, w: this.mainCols(), h: Math.max(0, this.scr.rows - 4) };
  }

  private graphRect(): Rect {
    return { x: 1, y: 3, w: Math.max(1, this.mainCols() - 2), h: Math.max(1, this.scr.rows - 5) };
  }

  /** The keyboard is not on the graph or the list: nothing there is raised. */
  private aside(): boolean {
    return this.mode.kind !== 'normal';
  }

  /** The keyboard is in the Inspector, and the graph beside it can be clicked. */
  private docked(): boolean {
    return this.mode.kind === 'inspect' || (this.mode.kind === 'card' && this.inline);
  }

  /** Something over the canvas takes the keys now. `uncover` gives them back to where they were. */
  private cover(mode: Mode): void {
    if (mode.kind === 'stop' || mode.kind === 'panes') this.message = null; // it asks on the last row
    if (this.mode.kind === 'inspect') this.under = { of: this.current(), item: this.inspector.item };
    else if (this.mode.kind === 'normal') this.under = null;
    this.mode = mode;
  }

  /** What was asked about the run, or a step of it, is not to be answered any more. */
  private dropPrompt(): void {
    if (!PROMPTS.includes(this.mode.kind)) return;
    this.under = null;
    this.mode = { kind: 'normal' };
  }

  private uncover(): void {
    const { under } = this;
    this.under = null;
    this.mode = { kind: 'normal' };
    if (under) this.backInside(under);
  }

  /** The keyboard was in the Inspector: it is again, if that is still there, about the same step. */
  private backInside({ of, item }: NonNullable<CanvasApp['under']>): void {
    if (!this.dock() || of !== this.current()) return;
    this.inspector.keep(item);
    this.mode = { kind: 'inspect' };
  }

  /** The user picked a step; null goes back to following the run. */
  private select(id: string | null): void {
    this.view.selected = id;
    this.view.free = false;
    this.unbound = false;
    if (id !== null && this.pendingUrgent !== null) this.urgentSeen = true;
  }

  /** The step in use (or stage): the one that was picked, else the one that is followed. */
  private current(): string | null {
    return this.view.selected ?? (this.unbound ? null : this.follow);
  }

  private setListView(list: boolean): void {
    this.touch();
    this.leaveStage();
    this.listView = list;
    this.render();
  }

  /** The rows of the list: every step, or the members of the stage that was opened. */
  private setRows(): void {
    if (!this.snap) return;
    const states = statesOf(this.snap);
    this.listRows = this.snap.nodes.filter((n) => !this.stage || this.stage.members.includes(n.id)).map((n) => ({ ...n, state: states.get(n.id) ?? null, selectable: true }));
  }

  /** The list of a stage's members, over the graph: Esc goes back to its card. */
  private openStage({ summary, label, members }: Frame): void {
    this.touch();
    this.stage = { id: summary!, name: label, members };
    this.listView = true;
    this.setRows();
    const needs = this.listRows.find((n) => URGENT.has(n.status)) ?? this.listRows.find(atWork) ?? this.listRows[0];
    this.select(needs?.id ?? null);
    this.render();
  }

  private leaveStage(): void {
    if (!this.stage) return;
    this.stage = null;
    this.listView = false;
    this.setRows();
  }

  /**
   * Go on with the run, to the step it is at now, only when the user is idle (no key or click for
   * AUTO_SELECT_IDLE_MS) and in normal mode: a key must never act on another step than the one it was pressed for.
   * A step that newly needs you also ends a selection, unless that is about another such step, or was made with the
   * new one already named in the footer: then that waits there for Esc. It only follows: a decision needs its card,
   * which the user opens. Returns true if it moved.
   */
  private maybeFollow(): boolean {
    if (!this.snap || this.away) return false;
    const urgent = this.pendingUrgent === null ? undefined : this.node(this.pendingUrgent);
    if (!urgent || !URGENT.has(urgent.status) || this.current() === urgent.id) this.pendingUrgent = null;
    if (this.unbound) return false;
    // The demo has one scripted prompt at a time, which its Enter hint is about.
    if (this.mode.kind !== 'normal' || (!this.simulated && userNow() - this.lastInputAt < AUTO_SELECT_IDLE_MS)) return false;
    const was = this.current();
    const cur = this.selected();
    const held = this.follow === null ? undefined : this.node(this.follow);
    // It stays with a step that needs you until that is done with.
    if (!held || !URGENT.has(held.status)) this.follow = this.pendingUrgent ?? followOf(this.snap);
    if (this.pendingUrgent !== null && this.view.selected !== null && !this.urgentSeen && !(cur && URGENT.has(cur.status))) this.follow = this.pendingUrgent;
    else if (this.view.selected !== null || this.follow !== this.pendingUrgent) return this.current() !== was;
    if (this.pendingUrgent !== null) {
      this.leaveStage();
      this.select(null);
      if (this.simulated) this.message = null;
      this.pendingUrgent = null;
    }
    return this.current() !== was;
  }

  /** Esc: to the step that the footer names for it, else back to following the run. */
  private followRun(): void {
    const urgent = this.pendingUrgent === null ? undefined : this.node(this.pendingUrgent);
    this.pendingUrgent = null;
    this.select(null);
    if (urgent && URGENT.has(urgent.status)) this.follow = urgent.id;
    this.lastInputAt = 0; // to where the run is now
    this.maybeFollow();
  }

  /** OSC 7501 records only for what no agent pane reports itself (ARCHITECTURE §7). */
  private emitRecords(): void {
    if (this.closed || this.host) return; // Rex takes none from a block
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

  flash(text: string, error = false): void {
    this.message = { text, error, at: userNow() };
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

  render(): void {
    if (this.closed) return;
    if (this.shown) this.draw();
    this.host?.changed();
  }

  private draw(): void {
    const scr = this.scr;
    const p = this.p;
    const now = this.runNow();
    scr.clear();
    this.facts.begin();
    this.minute = this.minuteOf(now);
    const s = this.snap;
    if (!s && this.host) {
      const { run, why } = this.host.waiting();
      const rule = scr.rows >= MIN_HAIRLINE_ROWS;
      drawHeader(scr, p, [{ text: 'Canvas', fg: p.fg, bold: true }, ...(run ? [{ text: ` · ${run}`, fg: p.muted }] : [])], [this.linkNow('Canvas')], rule);
      wrap(why, Math.max(10, scr.cols - 4)).forEach((l, i) => scr.text(2, (rule ? 2 : 1) + i, l, { fg: p.dim }));
    } else if (!s) {
      scr.text(2, 1, `rex-wf canvas — connecting to run ${this.runId}…`, { fg: p.dim });
    } else {
      const dock = this.dock();
      if (this.mode.kind === 'inspect' && !dock) {
        this.resting = { of: this.current(), item: this.inspector.item };
        this.mode = { kind: 'normal' };
      } else if (dock && this.resting && this.mode.kind === 'normal') {
        this.backInside(this.resting);
        this.resting = null;
      }
      this.inline = false;
      const area = this.graphRect();
      const look = () => {
        this.graph = { ...graphOfRun(s, this.view.selected, now, this.unbound ? null : this.follow), aside: this.aside() };
        this.scene = this.scenes.get(this.graph, area.w, area.h);
      };
      const stood = stageOf(this.scene, this.view.selected);
      look();
      // What the graph shows nowhere (any more) cannot be selected on it: an end is at the step that leads there, and
      // the counts of a stage that has room for all its cards now are at the first of them.
      const picked = this.view.selected;
      if (!this.listView && picked !== null && !stageOf(this.scene, picked)) {
        const at = this.node(picked) ? placeOf(this.graph, this.scene, picked) : (stood?.members[0] ?? null);
        if (at !== picked) {
          this.view.selected = at;
          look();
        }
      }
      // Before the graph, which raises its card only if nothing in here has the keyboard.
      if (dock) this.drawInspector(dock, now);
      else this.inspector.hide();
      this.graph = { ...this.graph!, aside: this.aside() };
      if (this.listView) {
        const r = this.listRect();
        this.list.cursor = this.listRows.findIndex((n) => n.id === this.current());
        clampList(this.list, this.listRows, r.h);
        if (this.current() === null) this.list.cursor = -1;
        if (r.h) drawRunList(scr, p, r, this.list, this.listRows, now, this.openPanes, this.aside());
      } else {
        clampView(this.view, this.scene!, area.w, area.h, this.graph!);
        // Under a box the sprites are hidden: the cells draw the borders and lines meanwhile.
        this.seen = drawGraph(scr, this.graph!, this.scene!, screenView(this.view, area), p, area.y + area.h, { pixels: this.pixels.on && !this.overlayOpen(), glyphEdges: this.pixels.glyphEdges(this.scene!), allRoutes: this.allRoutes, area });
      }
      this.drawHead(s);
      if (dock) drawDock(scr, p);
      this.drawInfo();
    }
    this.drawBar();
    if (this.mode.kind === 'help') {
      if (this.mode.lines) this.box(this.mode.lines, true);
      else this.drawHelp();
    }
    if (this.mode.kind === 'signal') this.drawSignal(this.mode);
    if (this.mode.kind === 'menu') this.drawMenu(this.mode);
    if (this.mode.kind === 'gates') this.drawGates(this.mode);
    if (this.mode.kind === 'card' && !this.inline) this.mode.card.draw(scr, p);
    if (this.mode.kind === 'file') this.mode.view.draw(scr, p);
    if (this.mode.kind === 'panes') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'log') this.mode.view.draw(scr, p, { x: 0, y: 2, w: scr.cols, h: scr.rows - 3 }, now);
    this.paintMotion(now);
    const area = this.graphRect();
    const spr = this.pixels.frame(this.listView ? null : this.graph, this.seen, this.view, p, { cols: area.w, rows: area.h, left: area.x, top: area.y }, this.overlayOpen());
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
    this.animate(now);
  }

  /** What the Inspector says about step `n`. `decision`: one that is being made in it. */
  private inspect(n: NodeView, now = this.runNow(), decision?: DecisionModel): StepInspectorModel {
    const snap = this.snap!;
    let open = decision ?? null;
    if (!open && n.type === 'gate' && n.status === 'waiting on you') {
      open = this.desk.model(snap, n);
      const review = open.evidence.find((e) => path.basename(e.file) === 'gate.md');
      open.review = review ? this.facts.text(review.file) : null;
    }
    const v = this.viewer;
    const refused = v?.refused ? refusalText(v.refused) : null;
    return new StepInspectorModel({
      snap, node: n, state: statesOf(snap, now).get(n.id), now, decision: open, facts: this.facts.of(snap, this.simulated),
      viewer: v && { refused, file: v.file, behind: v.behind },
      keys: this.chooseKeys(),
    });
  }

  /** The keys that open the decision of the step in use, as they are bound now. */
  private chooseKeys(): string[] {
    const { host } = this;
    const of = (own: string, action: string) => (host ? (host.keysOf(action) ?? [own]).slice(0, 1) : [own]);
    return [...new Set([...of('Enter', 'open'), ...of('d', 'decide')])].map((k) => (k === 'enter' ? 'Enter' : k));
  }

  /** The step in use, or the decision that is open: made in here where there is room for all of it. */
  private drawInspector(r: Rect, now: number): void {
    const { scr, p } = this;
    const card = this.card();
    if (card) {
      const { node, iter, label } = card.model;
      const n = this.node(node) ?? { id: node, type: 'gate', status: 'cancelled', iter, label };
      const page = this.inspect(n, now, card.model);
      if (this.mode.kind === 'card' && scr.cols >= INLINE_MIN.cols && scr.rows >= INLINE_MIN.rows && card.drawInline(scr, p, r, (o) => page.rows(r.w, { active: true, ...o }))) {
        this.inline = true;
        this.inspector.hide();
        return;
      }
    }
    const focused = this.mode.kind === 'inspect';
    const n = card ? this.node(card.model.node) : this.selected();
    const stage = card ? null : stageOf(this.scene, this.current());
    if (n) this.inspector.draw(scr, p, r, this.inspect(n, now), { of: `${n.id} ${n.iter}`, focused });
    else if (stage) {
      const states = statesOf(this.snap!, now);
      this.inspector.draw(scr, p, r, stageRows(stage.members.flatMap((id) => this.node(id) ?? []).map((node) => ({ node, state: states.get(node.id) })), r.w), { of: stage.summary!, focused });
    } else this.inspector.draw(scr, p, r, prose('No step is in use. The arrow keys pick one, and Esc follows the run.', r.w), { of: '', focused });
    if (focused && !this.inspector.usable) this.mode = { kind: 'normal' };
  }

  /** Its time gives way to `beside`, which the header has to say too. */
  private linkNow(beside: string): Seg {
    return linkSeg(this.p, this.link, this.seenAt, this.scr.cols - 4 - textWidth(beside));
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
    const path: Seg[] = [{ text: `   ${done}/${all}`, fg: p.fg }, { text: ' main path', fg: p.muted }];
    const right: Seg[] = [this.linkNow([s.workflow, s.run_id, ...path.map((x) => x.text)].join(' · ')), ...path];
    drawHeader(this.scr, p, left, right);
  }

  /** Put what moves at `now` over the drawn picture. */
  private paintMotion(now: number): void {
    this.scr.clearOverlay();
    if (this.overlayOpen() || this.link !== 'live') return;
    const f = this.motion.frame(now);
    if (this.listView) paintListMotion(this.scr, f, this.p, this.listRect(), this.list, this.listRows, this.aside());
    else if (this.graph && this.seen) paintGraphMotion(this.scr, f, this.graph, this.seen, screenView(this.view, this.graphRect()), this.p, this.graphRect(), this.pixels.on);
  }

  /** Is something in motion at `now` where it can be seen? */
  private motionShows(now: number): boolean {
    if (this.overlayOpen() || this.link !== 'live') return false;
    const m = this.motion.inMotion(now);
    if (this.listView) return listMotionShows(m, this.listRect(), this.list, this.listRows);
    return !!this.graph && !!this.seen && graphMotionShows(m, this.graph, this.seen, screenView(this.view, this.graphRect()), this.p, this.graphRect(), this.pixels.on);
  }

  /** Keep one frame timer while there is motion to be seen, else none; the next render() looks again. */
  private animate(now: number): void {
    if (this.closed || !this.shown || !this.motionShows(now)) {
      if (this.nextFrame) clearTimeout(this.nextFrame);
      this.nextFrame = null;
      return;
    }
    this.nextFrame ??= setTimeout(() => this.guard(() => {
      this.nextFrame = null;
      const at = this.runNow();
      this.paintMotion(at);
      const out = this.scr.flush();
      if (out) this.term.write(out);
      this.animate(at);
    }), FRAME_MS).unref();
  }

  /** Look at the files that the view tells about: with every beat while the run is at work, else less often. True: they are different. */
  private lookAgain(): boolean {
    const now = userNow();
    if (!this.dock() || (!this.ticking() && now - this.lookedAt < IDLE_LOOK_MS)) return false;
    this.lookedAt = now;
    return this.facts.refresh();
  }

  /** How many minutes the gate has waited that the Inspector is about; null for anything else. Nothing else about it goes on. */
  private minuteOf(now: number): number | null {
    const n = this.dock() ? this.selected() : null;
    return n?.status === 'waiting on you' && n.started_at ? Math.floor((now - Date.parse(n.started_at)) / 60_000) : null;
  }

  /** Does the view show a time that goes on by the second? The list also times what waits. */
  private ticking(): boolean {
    const shown = this.dock() && this.current();
    return this.link === 'live' && !!this.snap && this.snap.state !== 'ended' && this.snap.nodes.some((n) => atWork(n) || awaitsSignal(n) || ((this.listView || (n.id === shown && n.status !== 'waiting on you')) && n.started_at && !n.finished_at));
  }

  /** A filled box is drawn over the graph: hide the sprites (they would show through). */
  private overlayOpen(): boolean {
    return ['help', 'signal', 'menu', 'gates', 'panes', 'log', 'file'].includes(this.mode.kind) || (this.mode.kind === 'card' && !this.inline);
  }

  /** What the cards have no room for, about the step in use. */
  private drawInfo(): void {
    const scr = this.scr;
    const p = this.p;
    const n = this.selected();
    const y = scr.rows - 2;
    scr.fill(0, y, scr.cols, 1, ' ', {});
    const refused = this.viewer?.refused;
    // They change nothing about the run, so no step and not the run's own state can show them: beside a step, in short.
    const stage = stageOf(this.scene, this.current());
    const told = this.snap && hookTrouble(this.snap, !!n || !!stage || !!refused);
    const warning = told ? fit(`! ${told}`, scr.cols - 2) : '';
    const end = scr.cols - 1 - (warning ? textWidth(warning) + 2 : 0);
    if (warning) scr.text(n || stage || refused ? end + 2 : 1, y, warning, { fg: p.needs });
    const say = (x: number, text: string, fg: string, bold = false) => (x < end ? scr.text(x, y, fit(text, end - x), { fg, bold }) : x);
    if (refused) return void say(1, refusalLine(refused, end - 1), p.needs, true);
    if (stage) return void say(say(1, stage.label, p.fg, true) + 2, stage.members.map((id) => this.node(id)?.label ?? id).join(' · '), p.dim);
    if (!n) return;
    const detail = n.holds?.[0] ? `${n.holds[0].reason.replace(/_/g, ' ')}: ${n.holds[0].detail}` : (this.waitLine(n) ?? n.detail ?? '');
    const badge = runBadge(n, this.graph?.nodes.find((g) => g.id === n.id)?.state);
    let x = say(1, n.label, p.fg, true) + 1;
    x = say(x, badge.icon, p[badge.tone]) + 1;
    x = say(x, badge.text, badge.tone === 'ok' ? p.muted : p[badge.tone]);
    if (n.iter) x = say(x, `  iter ${n.iter}`, p.dim);
    // With the warning on it the line has no room for everything: the reason is what counts.
    if (!warning || !detail) {
      if (n.provider) x = say(x, `  ${n.provider}`, p.dim);
      if (n.block_id && this.openPanes.has(n.block_id)) x = say(x, ' ↗', p.muted);
      if (n.usage) x = say(x, `  in ${k(n.usage.input)} · cache ${k(n.usage.cache_read)} · out ${k(n.usage.output)}`, p.dim);
    }
    if (detail) say(x + 2, plainText(detail).split('\n')[0]!, n.holds?.length ? p.error : p.dim);
  }

  /** What a waiting step waits for, since when and for how much longer; null for any other step. */
  private waitLine(n: NodeView): string | null {
    const text = waitText(n, this.runNow());
    return text && `${text} · waiting ${duration(n, this.runNow())}`;
  }

  /** What the keys do now. A message, or a question, takes their place. */
  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const m = this.mode;
    this.spots = [];
    const ask = (text: string, fg: string, keys: KeyHint[] = []) => void drawPrompt(scr, p, y, text, fg, keys);
    if (this.message && m.kind !== 'input') return ask(this.message.text, this.message.error ? p.error : p.fg);
    if (m.kind === 'input') {
      const keys = [hint('enter', 'ok', 'ok'), hint('esc', 'cancel', 'cancel')];
      const head = `${m.title}: `;
      return ask(`${head}${fitTail(m.buf, scr.cols - 6 - textWidth(head) - keysWidth(keys))}█`, p.fg, keys);
    }
    if (m.kind === 'panes') return ask(`Rebind slot "${m.slot}" to the pane you pick`, p.fg);
    if (m.kind === 'stop') return ask('Stop this run? Running agents keep running; the run is marked ended (stopped).', p.needs, [hint('y', 'stop', 'stop'), hint('n', 'cancel', 'cancel')]);
    const spots = this.drawKeysAndAlerts(y);
    if (m.kind === 'normal' || this.docked()) this.spots = spots;
  }

  /** The user has done something here. */
  private greeted = false;

  /** A Canvas block that was just opened says that it alerts nobody, until the user does something in it. After that it is in the help. */
  private drawKeysAndAlerts(y: number): HintSpot[] {
    const { scr, p } = this;
    let keys = this.keys();
    const notes = this.host && this.mode.kind === 'normal' && !this.greeted ? canvasAlertNotes(readNotifyPrefs(), hasGates(this.snap)) : [];
    const room = (text: string, of = keys) => scr.cols - 5 - keysWidth(of) >= textWidth(text);
    // The shortest one goes before the keys that are only for looking around, but not before the first one, or the help.
    const few = [...keys];
    while (notes.length && !room(notes.at(-1)!, few) && few.length > 2) few.splice(-2, 1);
    if (notes.length && room(notes.at(-1)!, few)) keys = few;
    const says = notes.find((t) => room(t));
    const spots = drawKeys(scr, p, y, keys);
    if (says) scr.text(scr.cols - 1 - textWidth(says), y, says, { fg: p.fg, bold: true });
    return spots;
  }

  private keys(): KeyHint[] {
    const { host } = this;
    if (!host || !this.free) return this.ownKeys();
    // By the names that they have now. What was unbound is still in the Command Palette.
    return (this.snap ? this.ownKeys() : [hint('?', 'help', 'help')]).flatMap((h) => {
      const now = h.does && host.keysOf(h.does.action);
      return !now ? [h] : now.length ? [{ ...h, label: now[0]! }] : [];
    });
  }

  private ownKeys(): KeyHint[] {
    const back = hint('esc', 'back', 'back');
    switch (this.mode.kind) {
      case 'inspect': {
        const n = this.selected();
        const at = n ? { node: n.id, iter: n.iter } : {};
        const { item } = this.inspector;
        return [...(item === null ? [note('↑↓', 'scroll')] : [hint('enter', item === 'signal' ? 'how to signal' : 'open', 'use-item', at), note('↑↓', 'pick')]), ...(this.gates().length ? [hint('d', 'decide', 'which-decision')] : []), back, hint('i', 'hide', 'inspector'), hint('?', 'help', 'help')];
      }
      case 'card':
        return this.inline ? this.decisionKeys(this.mode.card) : [back, note('', 'only the card decides')];
      case 'file':
        return [back, note('', 'reading files')];
      case 'signal':
        return [note('↑↓', 'scroll'), back];
      case 'gates':
        return [note('↑↓', 'pick'), hint('enter', 'open', 'open'), back];
      case 'log':
        return [back, note('', 'closing the log does not stop the command')];
      case 'normal':
        break;
      default:
        return [back];
    }
    const n = this.selected();
    const pending = this.pendingUrgent ? this.node(this.pendingUrgent) : undefined;
    const gates = this.gates();
    const of = (x: NodeView) => ({ node: x.id, iter: x.iter, pane: x.block_id ?? null });
    const stage = stageOf(this.scene, this.current());
    const out: KeyHint[] = [];
    if (this.isPaused()) out.push(hint('p', 'resume', 'resume'));
    if (this.stage) out.push(hint('esc', 'graph', 'leave-stage', { node: this.stage.id }));
    else if (this.viewer?.refused) out.push(hint('esc', 'dismiss', 'dismiss'));
    else if (pending && !gates.includes(pending)) out.push(hint('esc', `${pending.label} ${pending.status}`, 'follow', of(pending)));
    if (gates.length === 1) out.push(hint('d', `decide ${gates[0]!.label}`, 'decide', of(gates[0]!)));
    else if (gates.length) out.push(hint('d', `decide (${gates.length})`, 'which-decision'));
    if (stage && !this.listView) out.push(hint('enter', 'members', 'open-stage', { node: stage.summary! }));
    const reads = !!n && this.inspect(n).files.some((f) => f.path !== null);
    if (n && n.status !== 'waiting on you' && (this.elsewhere(n) || (this.hasDetails(n) ? this.inspector.usable : reads))) out.push(hint('enter', n.wait ? 'how to signal' : this.hasDetails(n) ? 'details' : 'open', n.wait ? 'signal' : 'open', of(n)));
    if (n && recoverable(n)) out.push(hint('r', 'recover', 'recover', of(n)));
    if (n && reads) out.push(hint('v', 'view', 'view', of(n)));
    if (!this.listView) out.push(this.allRoutes ? hint('a', 'fewer routes', 'fewer-routes') : hint('a', 'routes', 'all-routes'));
    if (this.scr.cols >= INSPECTOR_MIN_COLS && !this.crowded()) out.push(hint('i', this.inspectorOn ? 'hide inspector' : 'inspector', 'inspector'));
    out.push(this.listView ? hint('L', 'graph', 'graph') : hint('L', 'list', 'list'));
    return [...out.slice(0, 7), hint('?', 'help', 'help')];
  }

  /** What the keys do in a decision that is made in the Inspector. */
  private decisionKeys({ model, using }: DecisionCard): KeyHint[] {
    const { phase, choices } = model;
    const esc = (words: string) => hint('esc', words, 'back');
    const out = esc(this.listView ? 'back to the list' : 'back to the graph');
    switch (phase.kind) {
      case 'choosing':
      {
        const act = actionOf(model, using);
        return [
          ...(act ? [hint('enter', fit(act, 40), 'use', { node: using! }), note('↑↓', 'other choices')] : [note('↑↓', 'select a choice')]),
          note(choices.length > 1 ? `1-${Math.min(9, choices.length)}` : '1', 'select'), hint('v', 'read', 'read'), out,
        ];
      }
      case 'writing':
        return [hint(ctrlKey('s'), 'send', 'send'), note('enter', 'new line'), esc('back to the choices')];
      case 'confirming': {
        const { audit, acked, choice } = phase;
        const does = choice.landing && audit.sha ? 'land' : 'confirm';
        return [...(audit.ackRequired && !acked ? [hint('A', 'accept untested', 'ack'), note('y', `${does}, once accepted`)] : [hint('y', does, 'confirm', { node: audit.token })]), { ...esc('back to the choices'), label: 'n / esc' }];
      }
      default:
        return [out];
    }
  }

  /** The gates that wait for a decision. */
  gates(): NodeView[] {
    return this.snap?.nodes.filter((n) => n.type === 'gate' && n.status === 'waiting on you') ?? [];
  }

  /** A block can put nothing in Rex's Activity. Said here, where it covers nothing, for as long as nothing else tells the user either. */
  private alertNote(): string[] {
    const silent = silentEvents(readNotifyPrefs(), { native: true, gates: hasGates(this.snap) });
    return silent.length ? [`alerts               none from a Canvas block (${silent.join(', ')}): see Needs You${process.platform === 'darwin' ? ', or turn on macOS ones: rex-wf doctor says how' : ''}`] : [];
  }

  private drawHelp(): void {
    const { host } = this;
    /** The keys that do it now. */
    const row = (own: string, action: string, text = '') => {
      const now = host?.keysOf(action);
      return `${(now ? now.join(' ') || '(no key)' : own).padEnd(20)} ${text}`;
    };
    const lines = [
      'rex-wf canvas',
      '',
      row('←↑↓→ / hjkl', 'move', 'select a step · Esc follows the run again'),
      row('i', 'inspector', `show or hide the Inspector (from ${INSPECTOR_MIN_COLS} columns on; ${INLINE_MIN.cols} beside a file viewer)`),
      'Tab                  into the Inspector: ↑↓ pick or scroll, Enter opens, Esc goes back',
      '                     (without the Inspector, Tab / Shift-Tab go from step to step)',
      row('a', 'all-routes', 'show every route, or only those that matter now'),
      row('d', 'decide', 'open the decision that waits (opening it never decides)'),
      row('L', 'list', 'switch between graph and list'),
      row('g', 'pixels', 'pixels or characters for the lines of the graph'),
      row('Enter / click', 'open', 'agent: go to its pane (↗ = open)'),
      '                     ‹ 1 or 2 › : the next step on that side',
      '                     shell that runs: its log, live',
      '                     gate: open its card (opening it never decides)',
      '                     wait: the command that sends its signal',
      '                     the counts of a stage: its members, in a list',
      '                     any other step: a click selects it, Enter opens what it left',
      'on the card          ↑↓, 1-9, a letter or a click selects a choice; Enter goes on with it',
      '                     landing asks to confirm the commit',
      '                     y confirms · n / Esc go back a step · Ctrl-S sends feedback · v reads',
      'A                    on the card: accept untested code (tests SKIPPED at that commit)',
      row('v', 'view', 'read the files of the step in use (beside the canvas in Rex)'),
      row('r', 'recover', 'recovery: resume · restart fresh · retry · complete manually · clear'),
      ...(host ? [row('p', 'resume', 'pause or resume scheduling'), row('S', 'stop', 'stop the run')] : ['p / S                pause-resume scheduling / stop the run']),
      ...(host ? [row('', 'refresh', 'read the run again'), 'close the pane       the run keeps going', 'keys                 change them with rex.bind and rex.unbind in init.lua', ...this.alertNote()] : [this.simulated ? 'q                    leave the demo and discard its sample files' : 'q                    quit the canvas (the run keeps going)']),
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

  /** The first nine have a digit; the arrows reach every one. */
  private drawGates({ gates, cursor }: Extract<Mode, { kind: 'gates' }>): void {
    const rows = Math.max(1, Math.min(gates.length, this.scr.rows - 10));
    const from = Math.max(0, Math.min(cursor - Math.floor(rows / 2), gates.length - rows));
    const line = (g: { label: string }, i: number) => `${i === cursor ? '❯' : ' '} ${i < 9 ? `[${i + 1}]` : '   '} ${g.label}`;
    const more = gates.length > rows ? [`${from + 1}–${from + rows} of ${gates.length}`] : [];
    this.box(['Which decision?', '', ...gates.slice(from, from + rows).map((g, i) => line(g, from + i)), '', ...more, '↑↓ Enter or a digit opens it · Esc to cancel']);
  }

  private box(lines: string[], keepLast = false): void {
    drawBox(this.scr, this.p, lines, { keepLast });
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------

  /** Any deliberate input: resets the idle clock. */
  private touch(): void {
    this.greeted = true;
    this.resting = null;
    this.away = false;
    this.lastInputAt = userNow();
  }

  /** In a host nobody says who moved the pointer: there it finds and proposes, and a key press changes the run. */
  private onMouse(m: Mouse, seen = !this.host): void {
    if (!m.wheel && !m.drag) this.wrote = false;
    if (this.mode.kind === 'panes') {
      const mode = this.mode;
      this.touch();
      void mode.picker
        .mouse(m)
        .then((r) => this.onPicked(mode, r, seen))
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
      this.touch();
      const dock = this.dock();
      const { inline } = this;
      const { card } = this.mode;
      // Its keys on the last row give consent as its own rows do, so the card takes these clicks too.
      if (inline && !m.wheel && m.y === this.scr.rows - 1) {
        this.gesture.abort();
        return void this.onCard(card, card.hintMouse(m, this.spotAt(m.x, m.y)));
      }
      const inside = !inline || (!!dock && m.x >= dock.x - 2 && m.y >= dock.y && m.y < dock.y + dock.h);
      if (inside || (m.wheel && this.listView)) {
        this.gesture.abort();
        return void this.onCard(card, card.mouse(m));
      }
      // The graph beside it is in sight: a whole click on a step there goes to it (below). What was written is kept.
      card.blur();
    }
    if (!this.scene || (this.mode.kind !== 'normal' && !this.docked()) || userNow() - this.cardClosedAt < DOUBLE_CLICK_MS) return void this.gesture.abort();
    if (m.wheel) {
      this.gesture.cancel();
      this.touch();
      if (this.inspector.hit(m.x, m.y) !== null) this.inspector.wheel(m.wheel * 3);
      else if (this.listView) {
        listWheel(this.list, this.listRows, this.listRect().h, m.wheel);
        this.select(this.listRows[this.list.cursor]?.id ?? null);
      } else this.pan(m.wheel);
      return this.render();
    }
    // Nothing changes on the press: selecting could scroll the graph and move the box off the pointer.
    for (const e of this.gesture.feed(m, (x, y) => this.targetAt(x, y))) {
      if (e.kind !== 'click' || e.button !== 0 || e.count !== 1 || !e.t) continue;
      const now = this.targetAt(e.x, e.y);
      if (now?.kind !== e.t.kind || now.id !== e.t.id) {
        if (e.t.kind === 'key' && now?.kind === 'key') this.flash('that key does something else now; click again', true);
        continue;
      }
      this.touch();
      if (now.kind === 'key') {
        const { key, action } = now.does;
        if (!seen && this.steers(key)) this.flash(`Press ${(key as { ch: string }).ch} to ${action}`);
        // A click is on what the user sees there, so that needs no guard.
        else void this.onKey(key, key, seen, false).catch((err: Error) => this.flash(err.message, true));
        continue;
      }
      if (now.kind === 'row') {
        this.useRow(now.item);
        continue;
      }
      const open = this.card();
      if (open && now.kind === 'step' && now.id === open.model.node) continue; // it is open already
      this.mode = { kind: 'normal' };
      this.select(now.id);
      if (now.kind === 'step' && e.t.kind === 'step' && (now.iter !== e.t.iter || now.block !== e.t.block)) {
        this.flash(`${this.node(now.id)?.label ?? now.id} changed while you clicked; click again`, true);
        continue;
      }
      this.render();
      if (now.kind !== 'off') void this.open(true).catch((err: Error) => this.flash(err.message, true));
    }
  }

  private pan(d: number): void {
    const { w, h } = this.graphRect();
    wheelView(this.view, this.scene!, w, h, d, this.graph!);
  }

  /** What a key on the last row does. */
  private spotAt(x: number, y: number): HintAction | null {
    return y === this.scr.rows - 1 ? (this.spots.find((s) => x >= s.x && x < s.x + s.w)?.does ?? null) : null;
  }

  /** What is drawn at a cell: a key, the words for what is off screen, a stage, or a step that no header or footer hides. */
  private targetAt(x: number, y: number): Pressed {
    const does = this.spotAt(x, y);
    if (does) return { kind: 'key', id: actionId(does), does };
    const row = this.inspector.hit(x, y);
    if (row !== null) return { kind: 'row', id: JSON.stringify([this.current(), this.selected()?.iter, row]), item: row || null };
    const r = this.listView ? this.listRect() : this.graphRect();
    if (!inRect(r, x, y)) return null;
    let id = this.listView ? this.listRows[listHit(this.list, this.listRows, r, { x, y }) ?? -1]?.id : undefined;
    if (!this.listView) {
      if (!this.seen || !this.scene) return null;
      const sv = screenView(this.view, r);
      const off = offscreenAt(this.scene, sv, x, y);
      if (off) return { kind: 'off', id: off };
      const stage = stageAt(this.scene, sv, x, y);
      if (stage) return { kind: 'stage', id: stage.summary! };
      id = hitTest(this.seen, sv, x, y) ?? undefined;
    }
    const n = this.node(id ?? '');
    return n ? { kind: 'step', id: n.id, iter: n.iter, block: n.block_id ?? null } : null;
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

  /** `as`: another key that it stands for. `seen`: a person pressed it, as far as can be told. `guarded`: a decision that it opens is. */
  private async onKey(k: Key, as: Key = k, seen = true, guarded = !seen): Promise<void> {
    this.lastInputAt = userNow();
    this.resting = null;
    this.gesture.cancel();
    const m = this.mode;
    const held = m.kind !== 'card' && this.desk.saw(k); // it may still be down when a card opens
    k = as;
    if (!this.host && k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
    if (this.wrote) {
      const esc = k.kind === 'key' && k.name === 'esc';
      if (esc) this.wrote = false;
      if (esc && this.free) {
        this.message = null;
        return this.render();
      }
      if (this.free && (k.kind === 'char' || k.name === 'enter' || k.name === 'backspace')) return this.flash(WROTE, true);
    }
    if (m.kind === 'help') {
      this.touch();
      this.uncover();
      return this.render();
    }
    if (m.kind === 'signal') {
      this.touch();
      if (!boxScrollKey(m.scroll, k)) this.uncover();
      return this.render();
    }
    if (m.kind === 'menu') {
      if (k.kind === 'key' && k.name === 'esc') {
        this.touch();
        this.uncover();
      } else if (k.kind === 'char' && /^[1-9]$/.test(k.ch)) {
        this.touch();
        const it = m.items[Number(k.ch) - 1];
        if (it && !this.consents(k, seen, held)) return;
        this.uncover();
        if (it) await it.run();
      }
      return this.render();
    }
    if (m.kind === 'gates') {
      this.touch();
      const by = k.kind === 'key' ? ({ up: -1, backtab: -1, down: 1, tab: 1 } as Record<string, number>)[k.name] : ({ k: -1, j: 1 } as Record<string, number>)[k.ch];
      const at = k.kind === 'char' && !k.ctrl && !k.alt && /^[1-9]$/.test(k.ch) ? Number(k.ch) - 1 : k.kind === 'key' && k.name === 'enter' ? m.cursor : null;
      if (k.kind === 'key' && k.name === 'esc') this.uncover();
      else if (by) this.mode = { ...m, cursor: (m.cursor + by + m.gates.length) % m.gates.length };
      else if (at !== null && m.gates[at]) return this.openGate(m.gates[at], guarded);
      return this.render();
    }
    if (m.kind === 'panes') {
      if (k.kind === 'key' && k.name === 'enter' && !this.consents(k, seen, false)) return;
      return this.onPicked(m, await m.picker.key(k), seen);
    }
    if (m.kind === 'card') {
      this.touch();
      return this.onCard(m.card, m.card.key(k));
    }
    if (m.kind === 'file') {
      this.touch();
      if (m.view.key(k) === 'close') m.back.kind === 'inspect' ? this.uncover() : (this.mode = m.back);
      return this.render();
    }
    if (m.kind === 'log') {
      this.touch();
      if (m.view.key(k) === 'close') this.uncover();
      return this.render();
    }
    if (m.kind === 'stop') {
      this.touch();
      const yes = k.kind === 'char' && k.ch === 'y';
      if (yes && !this.consents(k, seen, held)) return;
      this.uncover();
      if (yes) {
        await this.control('stop', {}, m.of);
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
    if (m.kind === 'inspect') {
      this.touch();
      const e = this.inspector.key(k);
      if (e?.kind === 'leave') this.mode = { kind: 'normal' };
      if (e?.kind === 'use') return this.useItem(e.item);
      if (e !== undefined) return this.render();
      if (k.kind === 'char' && (k.ch === 'h' || k.ch === 'l')) return; // they move on the graph
    }
    if (this.host && !this.snap && !(k.kind === 'char' && k.ch === '?')) return;
    // normal
    if (k.kind === 'key') {
      if (k.name === 'esc') {
        if (this.viewer?.dismiss()) {
          this.touch();
          return this.render();
        }
        const { stage } = this;
        if (stage) {
          this.touch();
          this.leaveStage();
          this.select(stage.id);
        } else this.followRun();
        return this.render();
      }
      if (k.name === 'enter') return void (await this.open());
      if (k.name === 'up' || k.name === 'down' || k.name === 'left' || k.name === 'right') return this.move(k.name);
      if (k.name === 'tab' || k.name === 'backtab') {
        if (this.dock()) return this.enterInspector();
        return this.cycle(k.name === 'tab' ? 1 : -1);
      }
      return;
    }
    if (k.ctrl || k.alt) return;
    const ch = k.ch;
    if (ch === 'q' && !this.host) return this.quit();
    if (ch === '?') {
      this.touch();
      this.cover({ kind: 'help' });
      return this.render();
    }
    if (ch === 'h') return this.move('left');
    if (ch === 'l') return this.move('right');
    if (ch === 'k') return this.move('up');
    if (ch === 'j') return this.move('down');
    if (ch === 'v') return void (await this.read(this.selected(), null));
    if (ch === 'a' && !this.listView) return this.toggleRoutes();
    if (ch === 'd') return this.decideMenu(guarded);
    if (ch === 'i') return this.toggleInspector();
    if ((ch === 'p' || ch === 'S' || ch === 'r') && !this.snap) return;
    if (ch === 'r') return this.consents(k, seen, false) ? this.recoverMenu() : undefined;
    if (ch === 'L') return this.setListView(!this.listView);
    if (ch === 'g') return this.flash(this.pixels.toggle());
    if (ch === 'p') {
      if (!this.consents(k, seen, held)) return;
      const paused = this.isPaused();
      const of = this.subject();
      await this.control(paused ? 'resume' : 'pause', {}, of);
      this.pauseRequested = !paused;
      return this.flash(paused ? 'resumed' : 'paused: running agents continue, nothing new starts');
    }
    if (ch === 'S') return this.consents(k, seen, false) ? this.askStop(this.subject()) : undefined;
    const n = this.selected();
    if (n?.status !== 'waiting on you' || !choiceFor(n.choices ?? [], ch)) return;
    this.touch();
    this.message = null;
    this.openCard(n, { key: ch, guarded });
    this.render();
  }

  /** Does `k` change the run, or lead to what does? A decision has the guard of its card. */
  private steers(k: Key): boolean {
    return this.free && k.kind === 'char' && !k.ctrl && !k.alt && ['p', 'S', 'r'].includes(k.ch);
  }

  /** May this key change the run? One that nobody was seen to press may not, nor one of several at once, nor one that may still be down. */
  private consents(k: Key, seen: boolean, held: boolean): boolean {
    const why = !seen ? 'only a key press changes the run'
      : k.burst ? 'several keys came at once, so press one at a time'
      : k.repeat || held ? `let go of ${k.kind === 'char' ? k.ch : k.name}, wait 2 s, then press it again`
      : null;
    if (why) this.flash(`nothing was done: ${why}`, true);
    return !why;
  }

  private subject(n: NodeView | null = null): Subject {
    const { run_id, repo, started_at } = this.snap!;
    return { run_id, repo, started_at, node: n?.id ?? null, iter: n?.iter ?? 0, holds: seenHolds(this.snap!) };
  }

  /** Why what was asked for is not on the screen any more; null if it still is. */
  private movedOn(of: Subject): string | null {
    if (!this.snap || this.gone) return `run ${of.run_id} is gone`;
    if (!sameRun(of, this.snap)) return OTHER_RUN;
    const now = of.node === null ? null : this.node(of.node);
    if (now === undefined) return `${of.node} is not in the run any more`;
    return now && now.iter !== of.iter ? `${now.label} is in iteration ${now.iter} now` : null;
  }

  /** The only way from here to a change of the run, but for decisions. It names the very run that was on the screen, for the daemon to check once more. */
  private async control<M extends ControlMethod>(method: M, what: Omit<IpcMethods[M]['params'], keyof RunTarget>, of: Subject): Promise<IpcMethods[M]['result']> {
    const params = { ...targetOf(of), ...what } as IpcMethods[M]['params'];
    const check = () => {
      const why = this.movedOn(of);
      if (why) throw new Error(`nothing was done: ${why}`);
    };
    check();
    return this.host ? this.host.control(method, params, check) : this.daemon().call(method, params);
  }

  private askStop(of: Subject): void {
    this.touch();
    const why = this.movedOn(of);
    if (why) return this.flash(`nothing was done: ${why}`, true);
    this.cover({ kind: 'stop', of });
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
    const id = neighbour(this.scene, this.current(), dir, true);
    if (id) this.select(id);
    this.render();
  }

  /** The decision that waits; which one, if several do, wherever the graph is. */
  private decideMenu(guarded: boolean): void {
    const gates = this.gates().map(({ id, iter, label }) => ({ id, iter, label }));
    if (!gates.length) return this.flash('no decision waits for you', true);
    if (gates.length === 1) return this.openGate(gates[0]!, guarded);
    this.touch();
    this.message = null;
    this.cover({ kind: 'gates', gates, cursor: Math.max(0, gates.findIndex((g) => g.id === this.current())) });
    this.render();
  }

  /** The card of a gate, if it still waits in that iteration. */
  private openGate(g: { id: string; iter: number; label: string }, guarded: boolean): void {
    const now = this.gates().find((n) => n.id === g.id && n.iter === g.iter);
    this.touch();
    if (!now) this.uncover();
    if (!now) return this.flash(`${g.label} · iter ${g.iter} waits for you no longer`, true);
    this.message = null;
    this.leaveStage();
    this.select(now.id);
    this.openCard(now, { guarded });
    this.render();
  }

  /** The next step in the order of the workflow that the view shows somewhere. */
  cycle(d: number): void {
    const nodes = this.listView ? this.listRows : (this.snap?.nodes ?? []).filter((n) => placeOf(this.graph, this.scene, n.id) === n.id);
    if (!nodes.length) return;
    this.touch();
    const at = stageOf(this.scene, this.current())?.members[0] ?? this.current();
    const i = nodes.findIndex((n) => n.id === at);
    this.select(nodes[(i + d + nodes.length) % nodes.length]!.id);
    this.render();
  }

  toggleInspector(): void {
    this.touch();
    if (this.scr.cols < INSPECTOR_MIN_COLS) return this.flash(`the Inspector needs a pane of ${INSPECTOR_MIN_COLS} columns; this one has ${this.scr.cols}`, true);
    if (this.crowded()) return this.flash(`the Inspector is back when the file viewer is closed, or in a pane of ${INLINE_MIN.cols} columns; this one has ${this.scr.cols}`, true);
    this.inspectorOn = !this.inspectorOn;
    if (!this.inspectorOn && this.mode.kind === 'inspect') this.mode = { kind: 'normal' };
    this.render();
  }

  /** The keyboard goes into the Inspector, onto `item` of it. A decision that waits there opens, which decides nothing. */
  private enterInspector(item: ItemId | null = null): void {
    this.touch();
    this.message = null;
    const n = this.selected();
    if (n?.type === 'gate' && n.status === 'waiting on you') {
      this.openCard(n, item === null ? {} : { on: item });
      return this.render();
    }
    if (this.inspector.enter(item)) this.mode = { kind: 'inspect' };
    else return this.flash(n ? `${n.label} has nothing to open yet` : 'pick a step first', true);
    this.render();
  }

  /** A click on a row of the Inspector: the keyboard goes there, and a file opens. */
  private useRow(item: ItemId | null): void {
    const file = !!item && /^(file|see):/.test(item);
    // Where the decision has its own card, that must not come up over a file that was asked for.
    if (!file || (this.scr.cols >= INLINE_MIN.cols && this.scr.rows >= INLINE_MIN.rows) || this.selected()?.status !== 'waiting on you') this.enterInspector(item);
    if (file) void this.useItem(item).catch((err: Error) => this.flash(err.message, true));
  }

  private async useItem(item: ItemId): Promise<void> {
    const n = this.selected();
    if (!n) return;
    if (item === 'signal') return this.showSignal(n);
    if (item.startsWith('pick:')) return this.enterInspector(item);
    await this.read(n, item);
  }

  /** Is it at work somewhere else, where Enter and a click go: in its pane, at its log, or waiting for a signal? */
  private elsewhere(n: NodeView): boolean {
    return (n.type === 'agent' && !!n.block_id) || !!n.wait || (n.type === 'shell' && n.status === 'working' && !this.simulated);
  }

  /** Does Enter on it go into the Inspector? Everywhere else it goes where the step is at work. */
  private hasDetails(n: NodeView): boolean {
    return !!this.dock() && !this.elsewhere(n);
  }

  /** Go to what the step in use is about. `guarded`: nobody at the canvas asked for it. */
  async open(byClick = false, guarded = false): Promise<Opened> {
    const stage = this.listView ? null : stageOf(this.scene, this.current());
    const shown = (message: string): Opened => ({ status: 'shown', message });
    if (stage) {
      this.openStage(stage);
      return shown(`the steps of ${stage.label}`);
    }
    const n = this.selected();
    if (!n) return { status: 'failed', message: 'no step is selected' };
    this.touch();
    if (n.status === 'waiting on you') {
      this.message = null;
      this.openCard(n, { guarded });
      this.render();
      return shown(`the decision ${n.label}`);
    }
    // The pane of an agent that is done may be gone: then a click is about the step, as on any other.
    if (n.type === 'agent' && n.block_id && !(byClick && n.finished_at && !this.openPanes.has(n.block_id))) return this.enterPane(n, n.block_id);
    if (n.wait) {
      this.showSignal(n);
      return shown(`how to signal ${n.label}`);
    }
    if (n.type === 'shell' && n.status === 'working' && !this.simulated) return this.openLog(n);
    // A click selects it, and what the viewer shows stays: only picking a file changes that.
    if (byClick) return shown(n.label);
    if (this.hasDetails(n)) {
      this.enterInspector();
      return shown(`the details of ${n.label}`);
    }
    return this.read(n, null);
  }

  private showSignal(n: NodeView): void {
    this.cover({ kind: 'signal', node: n.id, iter: n.iter, scroll: newBoxScroll() });
    this.render();
  }

  /** What a waiting step waits for, and the command that tells it so, to be copied. Showing it sends nothing. */
  private drawSignal(m: Extract<Mode, { kind: 'signal' }>): void {
    const n = this.node(m.node);
    const wait = n?.wait;
    if (!n || !wait) return; // `update` closes it
    const w = Math.max(1, this.scr.cols - 8); // of drawBox
    const until = wait.deadline ? `It gives up at ${new Date(wait.deadline).toLocaleString()} and goes on over "timeout".` : 'It has no time limit.';
    const { command, fill } = signalHelp(wait);
    const lines = [
      `${n.label} waits for signal ${wait.signal}`,
      '',
      'Whatever it waits for sends it with:',
      '',
      ...commandLines(command, w),
      '',
      ...(fill ? [`${fill[0]!.toUpperCase()}${fill.slice(1)}.`, ''] : []),
      `Iteration ${n.iter}, waiting ${duration(n, this.runNow())}. ${until}`,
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
  private async openLog(n: NodeView): Promise<Opened> {
    const { self } = this;
    const { repo } = this.snap!;
    const run = this.runId;
    const paths = runPathsOf(repo, run);
    const log = path.join(paths.iterDir(n.id, n.iter), ITER_FILES.shellLog);
    /** One that is not there yet is waited for. What else reads it looks for itself each time (LogTail). */
    const denied = () => {
      const at = checkFile(log, runRoot({ repo, run_id: run }));
      return at.status === 'denied' ? at.why : null;
    };
    const shown: Opened = { status: 'shown', message: `the log of ${n.label}` };
    let no = denied();
    if (no) return this.refuse(n.label, log, no);
    let why = '';
    if (self) {
      try {
        await openFloatingPane(this.rex, self, () => {
          no = denied();
          if (no) throw new Error(no);
          return { label: `log ${n.label}`, argv: [binPath(), 'log', n.id, '--run', run, '--iter', String(n.iter)], cwd: repo, env: runEnv() };
        });
        return shown;
      } catch (e) {
        why = reasonOf(e);
      }
      no ??= denied();
      if (no && !this.closed) return this.refuse(n.label, log, no);
    }
    if (this.closed || !this.free) return { status: 'merged', message: `the log of ${n.label}: something else was opened meanwhile` };
    this.cover({ kind: 'log', view: new LogView(paths, n.id, n.iter, n.label) });
    if (why) this.flash(`no pane for the log: ${why}`, true);
    else this.render();
    return shown;
  }

  /** Go to an agent's pane, wherever it is now (its session comes from the pane id, never from the node). */
  private async enterPane(n: NodeView, block: string): Promise<Opened> {
    const { self } = this;
    let r;
    try {
      r = await this.rex.jump(self, block);
    } catch (e) {
      return this.fail(`could not focus the pane: ${(e as Error).message.split('\n')[0]}`);
    }
    if (this.closed) return { status: 'merged', message: 'the canvas was closed' };
    if (r.status === 'closed') return this.fail(`${n.label}: its pane is closed · v view output · r recover`);
    if (r.status === 'manual') {
      const there: Opened = { status: 'manual', message: `${n.label} is in session "${r.place.session}", tab ${r.place.tab}, pane "${r.place.pane}" (${r.reason})` };
      if (this.mode.kind !== 'normal') return there;
      const inner = Math.max(10, this.scr.cols - 8);
      this.cover({ kind: 'help', lines: [`${n.label} is in another Rex session. Go to:`, '', `session  ${r.place.session}`, `tab      ${r.place.tab}`, `pane     ${r.place.pane}`, '', ...wrap(r.reason, inner), 'Esc to close'] });
      this.render();
      return there;
    }
    this.away = true;
    this.flash(`focused ${n.label}`);
    try {
      rememberReturn({ target: block, block_id: self!, ...r.origin, run_id: this.runId, selected_node: n.id, at: new Date().toISOString() });
    } catch (e) {
      this.flash(`focused ${n.label}, but Return to canvas is not available: ${(e as Error).message}`, true);
    }
    return { status: 'focused', message: `focused ${n.label}` };
  }

  private fail(message: string, status: Opened['status'] = 'failed'): Opened {
    this.flash(message, true);
    return { status, message };
  }

  // ---------------------------------------------------------------------------
  // The decision card
  // ---------------------------------------------------------------------------

  private card(): DecisionCard | null {
    const m = this.mode.kind === 'file' ? this.mode.back : this.mode;
    return m.kind === 'card' ? m.card : null;
  }

  private openCard(n: NodeView, o: { guarded?: boolean; key?: string; on?: string } = {}): void {
    this.under = null;
    if (this.gone) return this.flash(`run ${this.runId} is gone, so nothing in it can be decided`, true);
    this.mode = { kind: 'card', card: this.desk.card(this.snap!, n, o) };
  }

  private async onCard(card: DecisionCard, e: CardEvent): Promise<void> {
    this.desk.keepDraft(card);
    if (e?.kind === 'send') return this.decide(card, e.params);
    if (e?.kind === 'close') this.closeCard();
    this.render();
    if (e?.kind !== 'view') return;
    const { node, iter, label } = card.model;
    // Where there is no viewer, a pager shows that file alone: the card has the others at hand.
    await this.read(this.node(node) ?? { id: node, type: 'gate', status: 'cancelled', iter, label }, `see:${e.evidence.file}`, card.model, e.evidence.label);
  }

  private closeCard(): void {
    this.mode = { kind: 'normal' };
    this.cardClosedAt = userNow();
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

  /**
   * The user wants to read `item` of a step, or without one the first file there is. It shows among all that the Inspector
   * lists of the step, whether that is on screen or not. `alone`: a pager shows no other file, under this name.
   */
  async read(n: NodeView | null, item: ItemId | null, decision?: DecisionModel, alone?: string): Promise<Opened> {
    if (!n || !this.snap) return { status: 'failed', message: 'no step is selected' };
    this.facts.refresh(); // what is there now, not at the last frame
    const { files, wanted } = this.inspect(n, this.runNow(), decision).pickOf(item);
    return this.pickFile(n, files, wanted, alone);
  }

  /** Rex's own file viewer, beside this canvas. The sample has none: what it shows is gone with it. */
  private fileViewer(kept: string | null = null): FileViewerCoordinator | null {
    const { self } = this;
    if (!self || !this.live) return null;
    return (this.viewer ??= new FileViewerCoordinator({
      rex: this.rex,
      beside: self,
      block: kept,
      isViewer: (id) => this.isViewer(id),
      onBlock: () => this.host?.changed(),
      live: (f) => isWritten(this.snap, f),
      check: (f) => this.check(f),
      onChange: () => this.guard(() => this.render()),
      // It is told on two lines of its own; an older message must not stand beside it.
      onRefuse: () => void (this.message = null),
    }));
  }

  /** Is that block, which was only written down somewhere, a file viewer? Never this canvas, nor the pane of an agent. */
  private async isViewer(id: string): Promise<boolean> {
    if (id === this.self || this.snap?.nodes.some((n) => n.block_id === id)) return false;
    const session = await this.rex.sessionOf(id);
    return !!session && (await this.rex.listBlocks(session)).find((b) => b.block_id === id)?.flavor === FILE_VIEWER;
  }

  /** The user picked the file at `wanted`, to read it among `files`. If that is gone, or not to be read, no other one takes its place. */
  private async pickFile(n: NodeView, files: readonly StepFile[], wanted: string | null, alone?: string): Promise<Opened> {
    const step = n.label;
    const check = this.checkOf(n);
    const turn = ++this.picks;
    const from = this.mode;
    if (wanted === null) return this.fail('nothing to view yet');
    const name = `${path.basename(wanted)} of ${step}`;
    const merged: Opened = { status: 'merged', message: `${name}: something else was opened meanwhile` };
    const no = this.denied(wanted, false, check);
    if (no) return this.refuse(step, wanted, no);
    const items = files.flatMap((f) => (f.path !== null && !this.denied(f.path, false, check) ? [{ name: f.name, path: f.path }] : []));
    const at = items.findIndex((f) => f.path === wanted);
    if (at < 0) return this.refuse(step, wanted, GONE);
    const viewer = this.fileViewer();
    let why = '';
    if (viewer) {
      const r = await viewer.pick({ step, items, index: at, check });
      if (this.closed) return merged;
      if (r.status === 'shown' && turn === this.picks) this.message = null;
      if (r.status !== 'unavailable') {
        this.render();
        const { refused } = viewer;
        return r.status === 'shown' ? { status: 'shown', message: name } : r.status === 'refused' ? { status: 'refused', message: refused ? refusalText(refused).asked : name } : merged;
      }
      if (turn !== this.picks) return merged; // another file was asked for meanwhile
      why = r.why;
    }
    const opened = await this.openFiles(step, alone ?? step, alone === undefined ? [...items.slice(at), ...items.slice(0, at)].map((f) => f.path) : [wanted], from, turn, check);
    if (why && !this.closed && !this.message && turn === this.picks) this.flash(`no file viewer: ${why}`, true);
    return opened ?? merged;
  }

  /** The picked file is not opened: said beside the one that stays, if there is a viewer, else in the last row. */
  private refuse(step: string, file: string, why: string): Opened {
    const name = path.basename(file);
    const message = `${name} is ${why}`;
    if (this.viewer?.active) this.viewer.refuse({ step, file: name }, why);
    else this.flash(message, true);
    return { status: 'refused', message };
  }

  private check(file: string): FileCheck {
    return checkFile(file, runRoot(this.snap!, this.simulated));
  }

  /** The same for a file that is opened as one of `n`, which the daemon may withhold there. As of the moment of each look: Rex takes its time to open one. */
  private checkOf(n: NodeView): (file: string) => FileCheck {
    return (file) => (isWithheld(this.node(n.id) ?? n, file) ? { status: 'denied', why: WITHHELD } : this.check(file));
  }

  /** Why a file is not to be opened; null if it can be. `self`: by a program of this user, not by Rex, which says itself what it cannot read. */
  private denied(file: string, self = false, check = (f: string) => this.check(f)): string | null {
    const at = check(file);
    if (at.status === 'ok') return self && !canRead(at.real) ? NOT_READABLE : null;
    return at.status === 'gone' ? GONE : at.why;
  }

  /** Without a file viewer: `wanted`, the picked one first, in a pager or in the canvas. Null: that is not wanted any more. */
  private async openFiles(step: string, label: string, wanted: string[], from: Mode, turn: number, check: (file: string) => FileCheck): Promise<Opened | null> {
    const picked = wanted[0]!;
    /** Of the others, what is not to be read says so in its place. Only what is withheld has nothing to say. */
    const given = () => wanted.filter((f) => {
      const at = check(f);
      return at.status !== 'denied' || at.why !== WITHHELD;
    });
    const no = this.denied(picked, true, check);
    if (no) return this.refuse(step, picked, no);
    const { self } = this;
    const shown: Opened = { status: 'shown', message: `${path.basename(picked)} of ${step}` };
    // The sample never runs a command of the user's or writes a pager history file. Else the pager is the one that the
    // environment of the new pane names, where this process has none of the user's.
    const env: Record<string, string> | null = this.simulated ? { PAGER: '/usr/bin/less -R', LESSHISTFILE: '-', LESSSECURE: '1' } : !this.host && process.env.PAGER ? { PAGER: process.env.PAGER } : null;
    const over = () => this.closed || turn !== this.picks;
    let why = '';
    if (self) {
      let copy: PagerCopy | null = null;
      try {
        await openFloatingPane(this.rex, self, () => {
          // Rex took its time, and the files may be others by now.
          if (over()) throw new Error('something else was opened meanwhile');
          const late = this.denied(picked, true, check);
          if (late) throw new Error(late);
          // Copies: the pager opens them later, and follows whatever is there by then. Each is in its place, or why it is not.
          copy = copyForPager(given(), runRoot(this.snap!, this.simulated));
          return { label: `view ${label}`, argv: ['/bin/sh', '-c', PAGER_COPY_SH, 'sh', copy.dir, ...copy.names], ...(env ? { env } : {}), cwd: copy.dir };
        });
        return shown;
      } catch (e) {
        if (copy) fs.rmSync((copy as PagerCopy).dir, { recursive: true, force: true }); // no pane does it
        why = reasonOf(e);
      }
    }
    if (over()) return null;
    const late = this.denied(picked, true, check);
    if (late) return this.refuse(step, picked, late);
    if (this.mode !== from) return null;
    this.cover({ kind: 'file', view: new FileView(label, given(), runRoot(this.snap!, this.simulated)), back: from });
    if (why) this.flash(`no pane for the files: ${why}`, true);
    else this.render();
    return shown;
  }

  /**
   * A pane picked for Rebind (already re-checked by the picker): the daemon validates it again and
   * binds. Refused → the picker stays open with the reason. Results for a picker no longer shown are dropped.
   */
  private async onPicked(m: Extract<Mode, { kind: 'panes' }>, r: PickResult, seen: boolean): Promise<void> {
    if (this.mode !== m || !r) return this.render();
    if (r.kind !== 'pick') {
      this.uncover();
      return this.render();
    }
    if (!seen) return m.picker.fail('Press Enter to pick this pane');
    let res;
    try {
      res = await this.control('recover', { node: m.node, action: 'rebind', block_id: r.pane.block_id, expected_iter: m.iter, expected_holds: m.of.holds }, m.of);
    } catch (e) {
      if (e instanceof DaemonVersionError) {
        if (this.mode === m) this.uncover();
        return this.flash(e.message, true); // no other pane would do
      }
      if (this.mode === m) await m.picker.fail(`${(e as Error).message.split('\n')[0]} — pick another`);
      return;
    }
    if (this.mode === m) this.uncover();
    this.flash(res.detail ?? `slot "${m.slot}" rebound to ${r.pane.label}`);
  }

  private recoverMenu(): void {
    const n = this.selected();
    if (!n) return;
    const of = this.subject(n);
    const moved = this.movedOn(of);
    if (moved) return this.flash(`nothing was done: ${moved}`, true);
    const items: MenuItem[] = [];
    const call = (action: 'resume' | 'restart' | 'retry' | 'complete' | 'clear' | 'reintegrate' | 'rebind', port?: string, hold?: string) => async () => {
      const r = await this.control('recover', { node: n.id, action, port, expected_iter: n.iter, expected_holds: of.holds, ...(hold ? { hold } : {}) }, of);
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
          const picker = new PanePicker({ rex: this.rex, title: `Rebind slot "${slot}" (${n.label}) to a pane`, exclude: [...taken, ...sources], byKey: !!this.host, onChange: () => this.render() });
          this.cover({ kind: 'panes', node: n.id, iter: n.iter, slot, picker, of });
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
      items.push({ label: 'Stop the run', run: () => this.askStop({ ...of, node: null }) });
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
    this.cover({ kind: 'menu', node: n.id, iter: n.iter, title: `Recover ${n.label}`, items });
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
