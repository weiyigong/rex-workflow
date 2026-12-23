/**
 * `rex-wf canvas`: live, interactive run monitor in a Rex pane (M1b cells tier).
 * Talks to the daemon over its socket; never decides anything itself (gate decisions and recovery
 * are daemon calls; the landing confirm is the daemon's 2-step protocol).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type ConfirmInfo, type FocusTarget, type IpcMethods, type NodeView, PROTOCOL_VERSION, type RunSnapshot } from '../schema/ipc.ts';
import { attentionNode } from '../schema/attention.ts';
import { DaemonVersionError, type IpcClient, binPath, connectDaemon } from '../engine/ipcClient.ts';
import { runEnv } from '../cli/launch.ts';
import { forgetReturns, rememberReturn } from '../engine/canvasReturn.ts';
import { RexClient } from '../engine/rexClient.ts';
import { readNotifyPrefs } from '../engine/notify.ts';
import { runInputInfos } from '../engine/runInputs.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import { Screen, fit, fitTail, graphemes, textWidth, wrap } from './buffer.ts';
import { type GraphViewModel, graphOfRun } from './graphModel.ts';
import { type Palette, type Scene, type ViewState, buildScene, clampView, drawGraph, fitScene, hitTest, neighbour, palette, statusStyle } from './renderer.ts';
import { GestureTracker } from './gesture.ts';
import { drawRunList } from './listView.ts';
import { LogView } from './logView.ts';
import { type Rect, clampList, listHit, listKey, listWheel, newList } from './widgets.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';

/** What a mouse press landed on: a release only activates it if this is still what is there. */
type Pressed = { id: string; iter: number; block: string | null } | null;
type MenuItem = { label: string; run: () => Promise<void> | void };
export type CanvasMethod = 'hello' | 'pause' | 'resume' | 'stop' | 'recover' | 'gate_decide';
export interface CanvasIpc extends Pick<IpcClient, 'subscribeCanvas' | 'close'> {
  call<M extends CanvasMethod>(method: M, params: IpcMethods[M]['params'], timeoutMs?: number): Promise<IpcMethods[M]['result']>;
}

/** Gate, note and confirm modes pin the gate iteration shown when they opened (decisions send it). */
type Mode =
  | { kind: 'normal' }
  | { kind: 'help'; lines?: string[] }
  | { kind: 'gate'; node: string; iter: number }
  | { kind: 'note'; node: string; iter: number; choice: string; required: boolean; buf: string }
  | { kind: 'confirm'; node: string; iter: number; choice: string; note: string | null; info: ConfirmInfo; warn?: string }
  | { kind: 'menu'; title: string; items: MenuItem[] }
  /** A running command's log, shown here because no Rex pane could be opened for it. */
  | { kind: 'log'; view: LogView }
  | { kind: 'stop' }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> }
  | { kind: 'panes'; node: string; slot: string; picker: PanePicker };

type Choice = NonNullable<NodeView['choices']>[number];

const b64 = (s: string) => Buffer.from(s).toString('base64');
const URGENT = new Set(['waiting on you', 'needs you']);
/** A newly urgent node takes the selection only after this long without a key press or click. */
const AUTO_SELECT_IDLE_MS = 4000;
/** Holds that mean the agent process is gone or never started: the only cases Resume is for. */
const RESUMABLE_HOLDS = new Set(['dead_agent', 'spawn_failed', 'startup_timeout']);
const VIEW_TOGGLE = '[ Graph | List ]';
/** A second click this soon after the first is the same click (never two actions). */
const DOUBLE_CLICK_MS = 400;
const CLOSED = Symbol('canvas closed');

/** The choice `key` picks: by its place first, then by its own key. */
function gateChoice(n: NodeView | null | undefined, key: string): Choice | undefined {
  const choices = n?.choices ?? [];
  const byNumber = /^[1-9]$/.test(key) ? choices[Number(key) - 1] : undefined;
  return byNumber ?? choices.find((c) => c.key === key);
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
  private graph: GraphViewModel | null = null;
  private scene: Scene | null = null;
  private sceneCols = 0;
  private view: ViewState = { ox: 0, oy: 0, selected: null };
  private mode: Mode = { kind: 'normal' };
  private message: { text: string; error: boolean; at: number } | null = null;
  private p: Palette = palette(true);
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
  /** A node that became urgent while the user was busy; selected once they are idle. */
  private pendingUrgent: string | null = null;
  /** The selection was moved automatically and the user has not pressed anything since. */
  private autoMoved = false;
  /** Pause state when the snapshot cannot tell (it has no paused flag while nodes are active). */
  private pauseRequested = false;
  private readonly gesture = new GestureTracker<Pressed>({ now: Date.now, doubleMs: DOUBLE_CLICK_MS, key: (t) => t?.id ?? '' });
  /** Agent panes that still exist (drawn with ↗). */
  private openPanes: ReadonlySet<string> = new Set();
  /** The user went from here to an agent pane: keep the selection for their return. */
  private away = false;
  /** Gate whose decision is in flight (its update must not cancel the prompt that sent it). */
  private deciding: string | null = null;

  constructor(runId: string, initialFocus?: FocusTarget) {
    this.runId = runId;
    this.initialFocus = initialFocus;
    this.term = new Term();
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
      this.term.enter();
      const theme = await this.untilClosed(this.term.probeTheme());
      this.p = palette(isDark(theme.bg));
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
          } catch {
            try {
              const c = await connectDaemon();
              if (this.closed) return c.close();
              this.ipc.close();
              this.ipc = c;
              await subscribe(c);
            } catch (e) {
              this.flash(e instanceof DaemonVersionError ? e.message : 'daemon not reachable; retrying…', true);
            }
          }
        }, 5000),
      );
      timers.push(
        setInterval(() =>
          this.guard(() => {
            let changed = this.maybeAutoSelect();
            if (this.message && Date.now() - this.message.at > 6000) {
              this.message = null;
              changed = true;
            }
            if (this.mode.kind === 'log' && this.mode.view.poll()) changed = true;
            if (changed || this.listView) this.render();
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
    if (!inFocus) this.gesture.abort();
    if (!inFocus || this.closed) return;
    if (this.away) this.touch(); // back from an agent pane: same selection, and a fresh idle timer
    const t = await this.term.probeTheme(250);
    if (t.bg) {
      this.p = palette(isDark(t.bg));
      this.pixels.setTheme({ ...t, dark: isDark(t.bg) });
    }
    this.pixels.invalidate(); // a tab switch may have dropped the images (M0-10)
    this.scr.resize(this.term.cols, this.term.rows);
    this.render();
  }

  private update(s: RunSnapshot, focus?: FocusTarget): void {
    if (this.closed) return;
    const first = !this.snap;
    const previousSelection = this.selected();
    const prev = new Map((this.snap?.nodes ?? []).map((n) => [n.id, n.status]));
    this.snap = s;
    if (this.live && s.nodes.some((n) => n.block_id && !this.openPanes.has(n.block_id) && prev.get(n.id) !== n.status)) void this.refreshPanes();
    this.listRows = s.nodes.map((n) => ({ ...n, selectable: true }));
    this.graph = graphOfRun(s);
    this.scene = buildScene(this.graph, { cols: this.scr.cols });
    this.sceneCols = this.scr.cols;
    // A node that newly needs a human is queued for the selection; maybeAutoSelect decides when.
    const urgent = s.nodes.find((n) => URGENT.has(n.status) && prev.get(n.id) !== n.status);
    if (urgent && !first) this.pendingUrgent = urgent.id;
    if (first || (this.view.selected && !s.nodes.some((n) => n.id === this.view.selected))) {
      const pick = s.nodes.find((n) => n.status === 'waiting on you') ?? s.nodes.find((n) => n.status === 'needs you') ?? s.nodes.find((n) => n.status === 'working') ?? s.nodes[0];
      this.view.selected = pick?.id ?? null;
    }
    if (!focus && !this.initialFocus) this.maybeAutoSelect();
    // Without a paused flag: 'paused' with any reason but 'you paused' means scheduling is not paused
    // (core.derived checks the pause flag first); while nodes run the state says 'running' either way.
    if (s.state === 'paused') this.pauseRequested = s.detail === 'you paused';
    else if (s.state === 'ended') this.pauseRequested = false;
    // A gate prompt is for one iteration: drop it if the gate stopped waiting or moved to another iter.
    const m = this.mode;
    if ((m.kind === 'gate' || m.kind === 'note' || m.kind === 'confirm') && this.deciding !== m.node) {
      const n = s.nodes.find((x) => x.id === m.node);
      if (!n || n.status !== 'waiting on you' || n.iter !== m.iter) {
        this.mode = { kind: 'normal' };
        const why = n && n.status === 'waiting on you' ? `moved on to iter ${n.iter}` : 'is no longer waiting';
        this.message = { text: `${n?.label ?? m.node} ${why}; nothing was decided`, error: true, at: Date.now() };
      }
    }
    const selected = this.selected();
    if (this.mode.kind === 'normal' && selected?.type === 'gate' && selected.status === 'waiting on you' &&
        previousSelection?.id === selected.id && previousSelection.iter !== selected.iter) {
      this.autoMoved = true;
      this.message = { text: `${selected.label} moved to iter ${selected.iter}; nothing was decided`, error: true, at: Date.now() };
    }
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
    const previousSelection = this.selected();
    if (snapshot && snapshot !== this.snap) this.update(snapshot, target);
    const n = attentionNode(snapshot, target);
    if (!n) {
      this.flash(`Stale target: ${target.node_id} · iter ${target.iter} no longer needs you`, true);
      return false;
    }
    const m = this.mode;
    const dismissed = m.kind !== 'normal' && (!('iter' in m) || m.node !== n.id || m.iter !== n.iter);
    if (dismissed) this.mode = { kind: 'normal' };
    if (previousSelection?.id !== n.id) this.message = null;
    if (dismissed || previousSelection?.id !== n.id || previousSelection.iter !== n.iter) this.autoMoved = true;
    this.view.selected = n.id;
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

  private listRect(): Rect {
    return { x: 0, y: 1, w: this.scr.cols, h: Math.max(0, this.scr.rows - 4) };
  }

  private setListView(list: boolean): void {
    this.touch();
    this.listView = list;
    this.render();
  }

  /**
   * Move the selection to a newly urgent node only when the user is idle (no key/click for
   * AUTO_SELECT_IDLE_MS), in normal mode, and not sitting on another urgent node. Until then the bar
   * names it. After a move, the first decision key is swallowed (see onKey). Returns true if moved.
   */
  private maybeAutoSelect(): boolean {
    const id = this.pendingUrgent;
    if (!id || !this.snap || this.away) return false;
    const n = this.snap.nodes.find((x) => x.id === id);
    if (!n || !URGENT.has(n.status) || this.view.selected === id) {
      this.pendingUrgent = null;
      return false;
    }
    // Follow the single scripted hold/gate immediately so the demo's Enter hint
    // always targets the new prompt. The first decision key is still guarded.
    if (this.mode.kind !== 'normal' || (!this.simulated && Date.now() - this.lastInputAt < AUTO_SELECT_IDLE_MS)) return false;
    const cur = this.selected();
    if (cur && URGENT.has(cur.status)) return false;
    this.view.selected = id;
    if (this.simulated) this.message = null;
    this.pendingUrgent = null;
    this.autoMoved = true;
    return true;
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
      if (hold && n.type === 'agent' && n.status === 'quiet' && !(n.holds ?? []).length) want.set(`hold/${n.id}`, `state=blocked:kind=question:msg=${b64(`${n.label}: quiet`)}`);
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

  private selected(): NodeView | null {
    return this.snap?.nodes.find((n) => n.id === this.view.selected) ?? null;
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
    scr.clear();
    const s = this.snap;
    const footer = 3;
    const graphRows = Math.max(1, scr.rows - footer);
    const graph = this.graphNow();
    if (!s || !graph || !this.scene) {
      scr.text(2, 1, `rex-wf canvas — connecting to run ${this.runId}…`, { fg: p.dim });
    } else {
      if (this.listView) {
        const r = this.listRect();
        this.list.cursor = this.listRows.findIndex((n) => n.id === this.view.selected);
        clampList(this.list, this.listRows, r.h);
        if (!this.view.selected) this.list.cursor = -1;
        if (r.h) drawRunList(scr, p, r, this.list, this.listRows, Date.now(), this.openPanes);
      } else {
        if (this.sceneCols !== scr.cols) {
          this.scene = fitScene(graph, this.scene, scr.cols);
          this.sceneCols = scr.cols;
        }
        clampView(this.view, this.scene, scr.cols, graphRows);
        drawGraph(scr, graph, this.scene, this.view, p, graphRows, { pixels: this.pixels.on, glyphEdges: this.pixels.glyphEdges(this.scene), openPanes: this.openPanes });
      }
      // Header (top-right): run state
      const schedPaused = s.state === 'running' && this.isPaused();
      const head = ` ${s.workflow} · ${s.run_id} · ${s.state}${s.detail ? ` (${s.detail})` : ''}${schedPaused ? ' · scheduling paused' : ''} `;
      const hs = s.state === 'ended' ? p.ok : s.state === 'paused' ? (s.detail === 'you paused' ? p.quiet : p.needs) : schedPaused ? p.quiet : p.working;
      const header = VIEW_TOGGLE.length + 1;
      scr.fill(0, 0, scr.cols, 1, ' ', { bg: p.barBg });
      scr.text(0, 0, VIEW_TOGGLE, { fg: p.dim, bg: p.barBg });
      scr.text(this.listView ? 10 : 2, 0, this.listView ? 'List' : 'Graph', { fg: p.accent, bg: p.barBg, bold: true });
      scr.text(header, 0, fit(head + (s.workflow_changed ? ' · workflow changed' : ''), scr.cols - header), { fg: hs, bold: true, bg: p.barBg });
      this.drawInfo(graphRows);
    }
    this.drawBar();
    if (this.mode.kind === 'help') {
      if (this.mode.lines) this.box(this.mode.lines, true);
      else this.drawHelp();
    }
    if (this.mode.kind === 'menu') this.drawMenu(this.mode);
    if (this.mode.kind === 'confirm') this.drawConfirm(this.mode.info);
    if (this.mode.kind === 'panes') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'log') this.mode.view.draw(scr, p, { x: 0, y: 1, w: scr.cols, h: scr.rows - 2 });
    const spr = this.pixels.frame(this.listView ? null : graph, this.scene, this.view, p, { cols: scr.cols, rows: Math.max(1, scr.rows - 3) }, this.overlayOpen(), this.openPanes);
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
  }

  /** The graph with the current selection. */
  private graphNow(): GraphViewModel | null {
    return this.graph && { ...this.graph, selection: this.view.selected };
  }

  /** A filled box is drawn over the graph: hide the sprites (they would show through). */
  private overlayOpen(): boolean {
    const k = this.mode.kind;
    return k === 'help' || k === 'menu' || k === 'panes' || k === 'log' || (k === 'confirm' && textWidth(`CONFIRM ${this.mode.info.text}   ${confirmKeys(this.mode.info)}`) > this.scr.cols - 2);
  }

  private drawInfo(row: number): void {
    const scr = this.scr;
    const p = this.p;
    const n = this.selected();
    scr.fill(0, row, scr.cols, 1, '─', { fg: p.dim });
    const kind = this.mode.kind;
    if (this.message && (kind === 'gate' || kind === 'note' || kind === 'confirm')) {
      scr.text(1, row + 1, fit(this.message.text, scr.cols - 2), { fg: this.message.error ? p.needs : p.ok });
      return;
    }
    if (!n) return;
    const { color, badge } = statusStyle(n, p);
    let x = scr.text(1, row + 1, ` ${n.label} `, { bold: true });
    x = scr.text(x, row + 1, `${badge}`, { fg: color });
    if (n.iter) x = scr.text(x, row + 1, `  iter ${n.iter}`, { fg: p.dim });
    if (n.provider) x = scr.text(x, row + 1, `  ${n.provider}`, { fg: p.dim });
    if (n.usage) x = scr.text(x, row + 1, `  in ${k(n.usage.input)} · cache ${k(n.usage.cache_read)} · out ${k(n.usage.output)}`, { fg: p.dim });
    const detail = n.holds?.[0] ? `${n.holds[0].reason.replace(/_/g, ' ')}: ${n.holds[0].detail}` : (n.detail ?? '');
    if (detail) scr.text(x + 2, row + 1, fit(detail.split('\n')[0]!, scr.cols - x - 3), { fg: n.holds?.length ? p.needs : p.dim });
  }

  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const bar = { bg: p.barBg };
    scr.fill(0, y, scr.cols, 1, ' ', bar);
    const m = this.mode;
    const width = scr.cols - 2;
    let text: string;
    let style = { ...bar, fg: p.fg } as { bg: string; fg: string | null; bold?: boolean };
    if (this.message && (m.kind === 'normal' || m.kind === 'help' || m.kind === 'menu' || m.kind === 'log')) {
      text = this.message.text;
      style = { ...bar, fg: this.message.error ? p.needs : p.ok, bold: true };
    } else if (m.kind === 'gate') {
      const n = this.node(m.node);
      const choices = n?.choices ?? [];
      const list = choices.map((c, i) => `[${i + 1}${c.key && gateChoice(n, c.key) === c ? `/${c.key}` : ''}] ${c.label}${c.landing ? ' (lands)' : ''}`).join('   ');
      text = `Decide ${n?.label}: ${list}${choices.some((c) => c.key === 'v') ? '' : '   [v] view'}   [Esc] cancel`;
      style = { ...bar, fg: p.gate, bold: true };
    } else if (m.kind === 'input') {
      const head = `${m.title}: `;
      const tail = '█   [Enter] ok  [Esc] cancel';
      text = head + fitTail(m.buf, width - textWidth(head) - textWidth(tail)) + tail;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'note') {
      // Newlines show as ↵; the end of the note (where typing happens) stays visible.
      const head = `Note for "${m.choice}"${m.required ? ' (required)' : ' (optional, Enter to skip)'}: `;
      text = head + fitTail(m.buf.replace(/\n/g, '↵'), width - textWidth(head) - 1) + '█';
      style = { ...bar, fg: p.gate, bold: true };
    } else if (m.kind === 'confirm') {
      // The key hints always fit; the facts are cut here but shown in full in the box above.
      const hints = `   ${confirmKeys(m.info)}`;
      text = fit(m.warn ?? `CONFIRM ${m.info.text}`, width - textWidth(hints)) + hints;
      style = { ...bar, fg: p.needs, bold: true };
    } else if (m.kind === 'panes') {
      text = `Rebind slot "${m.slot}" to the pane you pick`;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'log') {
      text = 'Live log · closing it does not stop the command   [Esc] back';
      style = { ...bar, fg: p.dim };
    } else if (m.kind === 'stop') {
      text = 'Stop this run? Running agents keep running; the run is marked ended (stopped).   [y] stop   [n] cancel';
      style = { ...bar, fg: p.needs, bold: true };
    } else {
      const n = this.selected();
      const hints = ['L Graph/List', this.listView ? '↑↓ select' : '←↑↓→ select', n?.status === 'waiting on you' ? 'Enter/1-9 decide' : 'Enter open', 'v view'];
      const pending = this.pendingUrgent ? this.node(this.pendingUrgent) : undefined;
      if (pending) hints.splice(1, 0, `new: ${pending.label} ${pending.status}`);
      if (n && (n.holds?.length || n.status === 'needs you' || n.status === 'quiet' || n.status === 'working' || n.status === 'idle')) hints.push('r recover');
      hints.push(this.isPaused() ? 'p resume' : 'p pause', 'S stop', '? help', 'q quit');
      text = hints.join('  ·  ');
      style = { ...bar, fg: p.dim };
    }
    scr.text(1, y, fit(text, width), style);
  }

  private drawHelp(): void {
    const lines = [
      'rex-wf canvas',
      '',
      '←↑↓→ / hjkl          select node (Tab / Shift-Tab cycle)',
      'L / Graph | List     switch monitor view',
      'g                    toggle graph graphics tier',
      'Enter / click        agent: go to its pane (↗ = open) · report: open',
      '                     shell: its log, live while it runs',
      '                     gate: open the decide bar (a click never decides)',
      '1-9, y/n             decide a pending gate (landing choices ask to confirm)',
      '                     in the decide bar (Enter) every choice key works; on a',
      '                     selected gate, q ? hjkl v r p S stay canvas keys',
      'A                    land untested code (the confirm shows tests SKIPPED at that commit)',
      'v                    view output / log / report / diff in a floating pager',
      'r                    recovery: resume · restart fresh · retry · complete manually · clear',
      'p / S                pause-resume scheduling / stop the run',
      this.simulated ? 'q                    leave the demo and discard its sample files' : 'q                    quit the canvas (the run keeps going)',
      '',
      this.simulated ? 'The demo selects the failed test and review gate when they need you.' : 'A node that newly needs you is selected once you have not typed for a few seconds.',
      '',
      'Esc to close',
    ];
    this.box(lines);
  }

  private drawMenu(m: { title: string; items: { label: string }[] }): void {
    this.box([m.title, '', ...m.items.map((it, i) => `[${i + 1}] ${it.label}`), '', 'Esc to cancel']);
  }

  /** The engine's confirm facts in full (SHA, tests, override trace), wrapped, when the bar cuts them. */
  private drawConfirm(info: ConfirmInfo): void {
    if (textWidth(`CONFIRM ${info.text}   ${confirmKeys(info)}`) <= this.scr.cols - 2) return;
    const inner = Math.max(10, this.scr.cols - 8);
    // One engine fact per line (label + SHA, tests, each override), wrapped to the box.
    const facts = `CONFIRM ${info.text}`.split('; ').flatMap((part) => wrap(part, inner));
    this.box([...facts, '', confirmKeys(info)], true);
  }

  private box(lines: string[], keepLast = false): void {
    const scr = this.scr;
    const w = Math.min(scr.cols - 4, Math.max(...lines.map(textWidth)) + 4);
    const h = Math.min(scr.rows - 4, lines.length + 2);
    if (w < 4 || h < 3) return;
    const x = Math.floor((scr.cols - w) / 2);
    const y = Math.floor((scr.rows - h) / 2);
    const st = { bg: this.p.barBg, fg: this.p.fg };
    scr.fill(x, y, w, h, ' ', st);
    scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', { ...st, fg: this.p.accent });
    scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', { ...st, fg: this.p.accent });
    for (let i = 1; i < h - 1; i++) {
      scr.put(x, y + i, '│', { ...st, fg: this.p.accent });
      scr.put(x + w - 1, y + i, '│', { ...st, fg: this.p.accent });
    }
    let shown = lines.slice(0, h - 2);
    if (keepLast && lines.length > h - 2 && h - 2 >= 2) shown = [...lines.slice(0, h - 4), '…', lines.at(-1)!];
    shown.forEach((l, i) => scr.text(x + 2, y + 1 + i, fit(l, w - 4), { ...st, bold: i === 0 }));
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------

  /** Any deliberate input: resets the idle clock and the "selection moved automatically" guard. */
  private touch(): boolean {
    const moved = this.autoMoved;
    this.autoMoved = false;
    this.away = false;
    this.lastInputAt = Date.now();
    return moved;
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
    if (this.mode.kind === 'log' && m.wheel) {
      this.mode.view.wheel(m.wheel);
      return this.render();
    }
    if (!this.scene || this.mode.kind !== 'normal') return void this.gesture.abort();
    if (m.wheel) {
      this.gesture.cancel();
      this.touch();
      if (this.listView) {
        listWheel(this.list, this.listRows, this.listRect().h, m.wheel);
        this.view.selected = this.listRows[this.list.cursor]?.id ?? null;
      } else this.view.oy = Math.max(0, this.view.oy + m.wheel * 2);
      return this.render();
    }
    if (!m.release && !m.drag && m.button === 0 && m.y === 0 && m.x < VIEW_TOGGLE.length) return this.setListView(m.x >= 9);
    // Nothing changes on the press: selecting could scroll the graph and move the box off the pointer.
    for (const e of this.gesture.feed(m, (x, y) => this.nodeAt(x, y))) {
      if (e.kind !== 'click' || e.button !== 0 || e.count !== 1 || !e.t) continue;
      const now = this.nodeAt(e.x, e.y);
      if (now?.id !== e.t.id) continue;
      this.touch();
      this.view.selected = now.id;
      if (now.iter !== e.t.iter || now.block !== e.t.block) {
        this.flash(`${this.node(now.id)?.label ?? now.id} changed while you clicked; click again`, true);
        continue;
      }
      this.render();
      void this.open().catch((err: Error) => this.flash(err.message, true));
    }
  }

  /** The node drawn at a cell, never one hidden behind the header or the footer. */
  private nodeAt(x: number, y: number): Pressed {
    const r = this.listRect();
    if (!this.scene || y < r.y || y >= r.y + r.h) return null;
    const hit = this.listView ? listHit(this.list, this.listRows, r, { x, y }) : null;
    const n = this.node((this.listView ? this.listRows[hit ?? -1]?.id : hitTest(this.scene, this.view, x, y)) ?? '');
    return n ? { id: n.id, iter: n.iter, block: n.block_id ?? null } : null;
  }

  /** Bracketed paste: text for the note / input prompts (newlines kept in notes); ignored elsewhere. */
  private onPaste(text: string): void {
    const m = this.mode;
    if (m.kind === 'note') m.buf += cleanPaste(text, true);
    else if (m.kind === 'input') m.buf += cleanPaste(text, false);
    else return this.flash('paste ignored: only a text prompt takes pasted text', true);
    this.touch();
    this.render();
  }

  /** Consume the first actual decision attempt after automatic selection. */
  private swallowDecision(key: string, node: string): boolean {
    if (!this.touch()) return false;
    this.flash(`Selection moved to ${this.node(node)?.label ?? node}; press ${key} again`, true);
    return true;
  }

  private async onKey(k: Key): Promise<void> {
    this.lastInputAt = Date.now();
    this.gesture.cancel();
    const m = this.mode;
    if (k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
    if (m.kind === 'help') {
      this.touch();
      this.mode = { kind: 'normal' };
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
    if (m.kind === 'note') {
      if (k.kind === 'key' && k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.kind === 'key' && k.name === 'backspace') m.buf = dropLast(m.buf);
      else if (k.kind === 'key' && k.name === 'enter') {
        // Alt+Enter, or an Enter inside an unbracketed paste burst, is a newline in the note.
        if (k.alt || k.burst) m.buf += '\n';
        else if (m.required && !m.buf.trim()) this.flash('a note is required', true);
        else {
          if (!this.swallowDecision('Enter', m.node)) await this.decide(m.node, m.iter, m.choice, m.buf.trim() || null, null);
          return this.render();
        }
      } else if (k.kind === 'char' && !k.ctrl && isPrintable(k.ch)) m.buf += k.ch;
      else return;
      this.touch();
      return this.render();
    }
    if (m.kind === 'confirm') {
      if (k.kind === 'char' && !k.ctrl && !k.alt && (k.ch === 'y' || (k.ch === 'A' && m.info.ack_required))) {
        if (this.swallowDecision(k.ch, m.node)) return;
        // Skipped tests: only the explicit A acknowledges landing untested code (pinned to the shown SHA).
        if (k.ch === 'y' && m.info.ack_required) m.warn = 'tests were skipped: press A to land untested code';
        else await this.decide(m.node, m.iter, m.choice, m.note, m.info.approved_sha ?? 'none', k.ch === 'A' ? m.info.approved_sha : null);
      } else if ((k.kind === 'char' && k.ch === 'n') || (k.kind === 'key' && k.name === 'esc')) {
        this.touch();
        this.mode = { kind: 'normal' };
        this.flash('cancelled');
      }
      return this.render();
    }
    if (m.kind === 'gate') {
      // In the decide bar, choices win over every canvas key ('v' views only if no choice uses it).
      if (k.kind === 'key' && k.name === 'esc') {
        this.touch();
        this.mode = { kind: 'normal' };
        return this.render();
      }
      if (k.kind === 'char' && !k.ctrl && !k.alt) {
        const n = this.node(m.node);
        const choice = gateChoice(n, k.ch);
        if (choice) {
          if (!this.swallowDecision(k.ch, m.node)) this.choose(m.node, m.iter, choice);
        } else if (k.ch === 'v') {
          this.touch();
          return this.view_(n ?? null);
        }
      }
      return;
    }
    // normal
    if (k.kind === 'key') {
      if (k.name === 'esc') return;
      if (k.name === 'enter') return this.open();
      if (k.name === 'up' || k.name === 'down' || k.name === 'left' || k.name === 'right') return this.move(k.name);
      if (k.name === 'tab' || k.name === 'backtab') return this.cycle(k.name === 'tab' ? 1 : -1);
      return;
    }
    if (k.ctrl || k.alt) return;
    const ch = k.ch;
    // On a selected pending gate, the canvas keys below still win; a choice whose key clashes with one
    // is picked by its number, or by its key after Enter opens the decide bar.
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
    const choice = n?.status === 'waiting on you' ? gateChoice(n, ch) : undefined;
    if (n && choice && !this.swallowDecision(ch, n.id)) {
      this.mode = { kind: 'gate', node: n.id, iter: n.iter };
      this.choose(n.id, n.iter, choice);
    }
  }

  private move(dir: 'up' | 'down' | 'left' | 'right'): void {
    if (!this.scene) return;
    this.touch();
    if (this.listView) {
      if (dir === 'up' || dir === 'down') {
        listKey(this.list, this.listRows, { kind: 'key', name: dir, shift: false }, this.listRect().h);
        this.view.selected = this.listRows[this.list.cursor]?.id ?? null;
      }
      return this.render();
    }
    const id = neighbour(this.scene, this.view.selected, dir);
    if (id) this.view.selected = id;
    this.render();
  }

  private cycle(d: number): void {
    const nodes = this.snap?.nodes ?? [];
    if (!nodes.length) return;
    this.touch();
    const i = nodes.findIndex((n) => n.id === this.view.selected);
    this.view.selected = nodes[(i + d + nodes.length) % nodes.length]!.id;
    this.render();
  }

  private async open(): Promise<void> {
    const n = this.selected();
    if (!n) return;
    this.touch();
    if (n.status === 'waiting on you') {
      this.message = null;
      this.mode = { kind: 'gate', node: n.id, iter: n.iter };
      return this.render();
    }
    if (n.type === 'agent' && n.block_id) return this.enterPane(n, n.block_id);
    if (n.type === 'shell' && n.status === 'working' && !this.simulated) return this.openLog(n);
    return this.view_(n);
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
        const session = await this.rex.sessionOf(self);
        const win = session && (await this.rex.listBlocks(session)).find((b) => b.block_id === self)?.window_id;
        if (!win) throw new Error('canvas window not found');
        await this.rex.newFloating(session, win, { label: `log ${n.label}`, argv: [binPath(), 'log', n.id, '--run', this.runId, '--iter', String(n.iter)], cwd: this.snap!.repo, env: runEnv() });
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

  private choose(node: string, iter: number, c: Choice): void {
    this.message = null;
    if (c.note === 'required' || c.note === 'optional') this.mode = { kind: 'note', node, iter, choice: c.id, required: c.note === 'required', buf: '' };
    else void this.decide(node, iter, c.id, null, null).catch((e: Error) => this.flash(e.message, true));
    this.render();
  }

  /** Decide the gate iteration the prompt was opened for (the engine refuses it if that iter is gone). */
  private async decide(node: string, iter: number, choice: string, note: string | null, confirmSha: string | null, ackUntested: string | null = null): Promise<void> {
    if (this.deciding) return;
    const prompt = this.mode;
    const label = this.node(node)?.label ?? node;
    this.deciding = node;
    let r;
    try {
      r = await this.ipc.call('gate_decide', { run_id: this.runId, node, iter, choice, note, confirm_sha: confirmSha, ...(ackUntested ? { ack_untested: ackUntested } : {}) });
    } finally {
      this.deciding = null;
    }
    if (this.mode !== prompt) return;
    if (!r.ok) {
      if (!attentionNode(this.snap, { node_id: node, iter }) || this.node(node)?.status !== 'waiting on you') {
        this.mode = { kind: 'normal' };
        return this.flash(`Stale target: ${label} · iter ${iter} is no longer waiting`, true);
      }
      this.mode = { kind: 'confirm', node, iter, choice, note, info: r.needs_confirm };
      return this.render();
    }
    this.mode = { kind: 'normal' };
    this.flash(`${label}: ${choice}`);
  }

  /** Open an artifact in `$PAGER` inside a floating Rex pane over the canvas. */
  private async view_(n: NodeView | null): Promise<void> {
    if (!n || !this.snap) return;
    const files = [n.artifact, ...(n.artifacts ?? [])].filter((f): f is string => !!f && fs.existsSync(f));
    if (!files.length) return this.flash('nothing to view yet', true);
    // Only the demo's tiny, generated samples are safe to read in full here.
    const inline = () => {
      if (this.closed || !this.simulated) return;
      const lines = files.flatMap((f) => [path.basename(f), ...fs.readFileSync(f, 'utf8').trimEnd().split('\n'), '']);
      this.mode = { kind: 'help', lines: [...lines, 'Esc to close'] };
      this.render();
    };
    try {
      const self = process.env.REX_BLOCK;
      if (this.simulated && !self) return inline();
      const block = self ?? this.snap.canvas_block;
      const session = self ? await this.rex.sessionOf(self) : this.snap.rex_session;
      if (this.simulated && !session) return inline();
      if (!session || !block) return this.flash('no Rex session for this canvas', true);
      const blocks = await this.rex.listBlocks(session);
      const win = blocks.find((b) => b.block_id === block)?.window_id;
      if (!win) throw new Error('canvas window not found');
      const pager = process.env.PAGER || 'less -R';
      await this.rex.newFloating(session, win, {
        label: `view ${n.label}`,
        // The sample never runs a user-supplied command or writes a pager history file.
        argv: this.simulated ? ['/usr/bin/less', '-R', ...files] : ['/bin/sh', '-c', `${pager} "$@"`, 'sh', ...files],
        ...(this.simulated ? { env: { LESSHISTFILE: '-', LESSSECURE: '1' } } : {}),
        cwd: path.dirname(files[0]!),
      });
    } catch (e) {
      if (this.simulated) return inline();
      this.flash(`viewer failed: ${(e as Error).message.split('\n')[0]}`, true);
    }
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
      const r = await this.ipc.call('recover', { run_id: this.runId, node: n.id, action, port, ...(hold ? { hold } : {}) });
      this.flash(r.detail ?? action);
    };
    const running = ['working', 'needs you', 'quiet', 'idle'].includes(n.status) || !!n.holds?.length;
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
    this.mode = { kind: 'menu', title: `Recover ${n.label}`, items };
    this.render();
  }
}

/** Key hints of the landing confirm: skipped tests need the explicit untested acknowledgment. */
function confirmKeys(info: ConfirmInfo): string {
  return info.ack_required ? '[A] land untested   [n/Esc] cancel' : '[y] confirm   [n/Esc] cancel';
}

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
