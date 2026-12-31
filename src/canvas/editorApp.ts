/**
 * `rex-wf canvas --edit <workflow>`: interactive flowchart authoring in a Rex pane (M3a cells tier,
 * M6 mouse-discoverable). Edits `.rex-wf/workflows/<name>.json` live (autosaved, two-way synced);
 * never a run's frozen copy.
 *
 * Screen (UX.6): one line over a hairline (the workflow, and how the document is doing), the graph, a line about
 * the selected step, and the keys. `+` lists what can be added; `t` keeps that list open as a toolbox on the left.
 * A click on a step opens its form: a popup, or a drawer beside the graph in a wide pane.
 * Mouse: click a `+` beside the selected step to insert there, a line's label for its settings; drag a node up or down to
 * reorder its branch (an unconnected one onto a line inserts it; in a hand-placed layout a drag moves
 * the box); drag a `●` handle, or a step's right border, onto a node to connect; drag empty space to pan;
 * `[k]` tokens in boxes and the keys on the last row are clickable.
 * Keys: + add · a all routes · b branch · J/K reorder · d delete · e/Enter edit · c connect · x lines · L auto-layout · 0 fit · t toolbox ·
 * u undo · U redo · , workflow settings · V validate · r run · s save · q quit · ? help.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Diagnostic, ValidateOptions } from '../schema/validate.ts';
import { commandText } from '../schema/shell.ts';
import { edgeId, parseEdgeFrom } from '../schema/workflow.ts';
import { type AgentDefinition, type AgentDefinitionInput, type AgentRef, PROVIDERS, agentRefName, resolveAgent } from '../schema/agents.ts';
import { RexClient } from '../engine/rexClient.ts';
import { listPanes, recheckPane } from '../engine/panes.ts';
import { listScripts, runsItself } from '../engine/scriptFiles.ts';
import type { ProviderProbe } from '../engine/providers/detect.ts';
import { launcherArgv, runEnv } from '../cli/launch.ts';
import { type LaunchPreview, buildPreview, previewArgs } from '../cli/preview.ts';
import { Screen, fit, fitTail, textWidth, wrap } from './buffer.ts';
import { ConfirmBox, NO_ROOM, blockingErrors, diagnosticLine, firstError, previewLines, slotsToPick } from './launchBox.ts';
import { type HintSpot, type KeyHint, type Seg, boxScrollKey, boxScrollWheel, ctrlKey, drawBox, drawFrame, drawHeader, drawKeys, drawPrompt, hint, keysWidth, note } from './widgets.ts';
import { type RawNode, WorkflowDoc } from './editor.ts';
import { type FormEvent, FormView } from './formView.ts';
import { type Ask, EdgeFormModel, NodeFormModel } from './nodeFormModel.ts';
import { WorkflowSettingsModel } from './workflowSettingsModel.ts';
import { agentEntries, installedAgents, projectAgents, readProjectAgent, saveProjectAgent } from './agentLibrary.ts';
import { AgentPicker, type AgentPick } from './agentPicker.ts';
import { AgentForm, type AgentFormResult } from './agentForm.ts';
import { PRESETS, type Preset, presetOf } from './presets.ts';
import { type EndOutcome, type GraphNode, type GraphViewModel, graphEdges, workflowEdgeId } from './graphModel.ts';
import { type Palette, type Scene, SceneCache, type ViewState, clampView, dragView, drawGraph, edgesOf, hitTest, labelAt, labelledRoutes, neighbour, offscreenAt, stageAt, palette, wheelView } from './renderer.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';
import { type Theme, ThemeProbe } from './theme.ts';
import { type AddList, addList, drawAddList, drawToolbox, editorLayout, hitAddList, hitChrome, hotspotAt, scanHotspots } from './chrome.ts';
import { GestureTracker } from './gesture.ts';
import { type ConnectCheck, type EditorLayout, type GestureEvent, type Handle, type Hotspot, type Rect, type Slot, type Target, type ToolboxState, targetKey } from './interaction.ts';
import { boxSize } from './layout.ts';
import { type EdgeIndex, NO_INSERT, SHARED_LABEL, drawDropBar, drawEdgeHighlight, drawGhost, drawHandles, drawInsertMark, drawRubberBand, drawSlots, drawTargetMark, edgeAt, edgeIndex, handleAt, handlesOf, rubberBand, slotAt, slotsOf } from './overlay.ts';
import { cellToPx, clampPan, doubleClickMs, dropOrigin, fitView, freeCell, inRect, makeRoom, screenView, toScene, toScreen } from './viewport.ts';

type MenuItem = { label: string; run: () => Promise<void> | void };

type Mode =
  | { kind: 'normal' }
  | { kind: 'help' }
  /** `from`: the first item shown, in a menu of more than ten (see `menuRows`). */
  | { kind: 'menu'; title: string; items: MenuItem[]; from?: number }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> | void }
  | { kind: 'confirm'; text: string; run: () => void }
  /** `this.form` takes the input. */
  | { kind: 'form' }
  /**
   * The list of what can be added, to the place of `places` that is `place`: into its line, or on its own.
   * `follow`: the view goes where it is put, as for all the keyboard does. `cell`: where on the canvas (see addNodeOf); `near`: the screen cell it opens at.
   */
  | { kind: 'add'; places: AddPlace[]; place: number; follow?: boolean; cell?: { x: number; y: number }; near?: { x: number; y: number } }
  | { kind: 'target'; from: string; port: string; cursor: string | null }
  | { kind: 'conflict' }
  | { kind: 'panes'; picker: PanePicker; done: (r: PickResult) => Promise<void> | void }
  | { kind: 'agents'; picker: AgentPicker; done: (r: Exclude<AgentPick, null>) => void }
  /** `save` throws to keep the form open (its message shows there). */
  | { kind: 'agentForm'; form: AgentForm; save: (name: string, def: AgentDefinitionInput) => void }
  | { kind: 'launch'; l: Launch; box: ConfirmBox }
  /** `R` waiting on a preview or pane check: keys do not reach the document; Esc cancels unless `locked`. */
  | { kind: 'busy'; text: string; locked?: boolean };

/** `line`: the edge it goes into; null: on its own, to connect. */
interface AddPlace {
  line: string | null;
  text: string;
}
const ALONE: AddPlace = { line: null, text: 'on its own, to connect' };

/** The open form of a step or a line. It stays while a picker it opened is on top. */
interface OpenForm {
  view: FormView;
  /** The step's or line's id in the document (the draft may have renamed it). */
  id: string;
  /** Opens next to this screen cell (a line's label), not in the middle. */
  near: { x: number; y: number } | null;
  /** The open panes are being listed. */
  listing?: boolean;
}

/** The step an agent is chosen for: in the document, or in the draft of its open form. */
interface AgentStep {
  id: string;
  doc: WorkflowDoc;
  use(name: string, def?: AgentDefinitionInput): void;
  /** A library agent; `keep`: with the step's own settings on top. */
  saved(name: string, o?: { keep?: boolean }): void;
}

/** One `R` in progress: what the preview said, the panes picked for attach slots, the task. */
interface Launch {
  preview: LaunchPreview;
  bindings: Record<string, string>;
  /** Pane label per slot, for the confirmation box and recheck messages. */
  labels: Record<string, string>;
  task: string;
  session: string;
  block: string;
}

/**
 * A mouse drag in progress (DESIGN-M6 §4.2). Screen cells unless noted.
 * - order: a node in a structured layout: up or down among its rank (`col`, top to bottom) to place
 *   `to`, or, unconnected (`iso`), onto the line `over` or beside the node `beside`.
 * - move: a node in a legacy manual layout: `off` = press cell minus the box's top-left; `iso` = an unconnected node (may be dropped onto
 *   a line); `base` = the pre-drag edge index (live routes move away from the dragged box); `over` =
 *   the line it would be inserted into.
 * - link: from a handle (`port`) or the legacy right border (`port` null: the port is asked on drop);
 *   `ax/ay` = where the band starts; `to`/`check` = the node under the pointer and whether it connects.
 * - create: a toolbox item; `over` = the line it would be inserted into, `beside` = the node it would
 *   run in parallel with, `reason` = why what is under the pointer refuses it (it is then added unconnected).
 * - pan: the view at the press, restored by Esc.
 */
type Drag =
  | { kind: 'order'; node: string; iso: boolean; col: string[]; to: number | null; over: string | null; beside: string | null; reason: string | null; x: number; y: number; y0: number }
  | { kind: 'move'; node: string; offX: number; offY: number; moved: boolean; iso: boolean; base: EdgeIndex; over: string | null; reason: string | null; x: number; y: number; before: string }
  | { kind: 'link'; from: string; port: string | null; ax: number; ay: number; x: number; y: number; to: string | null; check: ConnectCheck | null }
  | { kind: 'create'; preset: Preset; x: number; y: number; inGraph: boolean; over: string | null; beside: string | null; reason: string | null }
  | { kind: 'pan'; x0: number; y0: number; ox0: number; oy0: number; panned0: boolean; followed0: string | null; homes0: ViewState['homes'] };

/** Why nothing goes into a line whose label was dropped on, when that label names several. */
const SHARED_REASON = 'several lines share it: drop on the name of one, or on one that is on its own';
/** The most lines of a step that `+` offers to insert into. */
const MAX_AFTER = 4;

const ESC_KEY: Key = { kind: 'key', name: 'esc', shift: false };
const ENTER_KEY: Key = { kind: 'key', name: 'enter', shift: false };
const charKey = (ch: string): Key => ({ kind: 'char', ch, ctrl: false, alt: false });

export interface EditorOptions {
  file: string;
  /** Workflow name for a new document (when `file` does not exist). */
  name: string;
  repo: string;
  bin: string;
  vopts: ValidateOptions;
  /** Where the quit-time note about unsaved edits goes, after the terminal is restored (default: stderr). */
  stderr?: (s: string) => void;
  /** Provider detection for R's preview (default: PATH scan). */
  detect?: () => ProviderProbe[];
  /** Clock for double-click detection (default: Date.now). */
  now?: () => number;
  /** Double-click window in ms (default: REX_WF_DOUBLE_CLICK_MS, else 400). */
  doubleClickMs?: number;
}

export class EditorApp {
  private readonly term = new Term();
  private readonly scr = new Screen(80, 24);
  private readonly rex = new RexClient();
  private readonly pixels = new PixelTier();
  private readonly doc: WorkflowDoc;
  private readonly o: EditorOptions;
  private scene: Scene | null = null;
  private readonly scenes = new SceneCache();
  /** What of it is on screen: everything the mouse can touch. */
  private seen: Scene | null = null;
  private allRoutes = false;
  private graph: GraphViewModel | null = null;
  private view: ViewState = { ox: 0, oy: 0, selected: null };
  private mode: Mode = { kind: 'normal' };
  /** Bumped by Esc on a busy `R` step: whatever that step was waiting for is then dropped. */
  private launchSeq = 0;
  private drag: Drag | null = null;
  private message: { text: string; error: boolean; at: number } | null = null;
  private p: Palette = palette(true);
  private readonly themes = new ThemeProbe();
  private closed = false;
  private resolveClosed!: () => void;
  private readonly closedP = new Promise<void>((r) => (this.resolveClosed = r));
  private saveTimer: NodeJS.Timeout | null = null;
  private conflict = false;
  /** Whether the toolbox is kept open (`t`, its « row); a very narrow pane has no room for it. */
  private toolboxPref: ToolboxState = 'closed';
  /** The mouse moved the view: it stays put (clampPan) until the selection changes another way. */
  private panned = false;
  /** The selection the view last followed; a selection change made any other way re-follows it. */
  private followed: string | null = null;
  /** Hit-test state from the last frame: clickable `[k]` tokens and the open box's rect. */
  private hotspots: Hotspot[] = [];
  private overlayRect: Rect | null = null;
  /** The column where the document's state starts in the header, while a click there has something to show. */
  private headState: number | null = null;
  /** The `+` slots of what is on screen, found once for each frame. */
  private slotCache: { scene: Scene; slots: Slot[] } | null = null;
  private form: OpenForm | null = null;
  /** The last press that opened or used a form: the second one of a double click there is for nothing it brought up. */
  private opener: { x: number; y: number; at: number } | null = null;
  /** The keys on the last row (never the text beside them, which may be the user's). */
  private barKeys: Hotspot[] = [];
  /** The press being held (its toolbox item is highlighted). */
  private pressTarget: Target | null = null;
  /** What validation found. */
  private issues = { errors: 0, warnings: 0 };
  private readonly tracker: GestureTracker<Target>;
  private readonly now: () => number;
  private readonly dblMs: number;
  /** The last press: where and when (for telling a double-click's second half). */
  private press: { x: number; y: number; at: number } | null = null;
  /** Fields open in `$EDITOR` (`node.field`): what is saved there replaces the field, so nothing else edits it. */
  private readonly inEditor = new Set<unknown>();
  /**
   * The last `[k]` hotspot click and the dialog it was made in. When that click replaced the dialog
   * (a menu row opening a submenu, Enter on the task prompt opening the launch box), the second click
   * of the same double-click must not press whatever control the new dialog has under the pointer.
   */
  private hotClick: { x0: number; x1: number; y: number; at: number; mode: Mode } | null = null;

  constructor(o: EditorOptions) {
    this.o = o;
    this.doc = fs.existsSync(o.file) ? WorkflowDoc.load(o.file, o.vopts) : WorkflowDoc.create(o.file, o.name, o.vopts);
    if (!fs.existsSync(o.file)) this.doc.save();
    this.view.selected = this.doc.json.nodes[0]?.id ?? null;
    this.followed = this.view.selected;
    this.now = o.now ?? (() => Date.now());
    this.dblMs = o.doubleClickMs ?? doubleClickMs();
    this.tracker = new GestureTracker<Target>({ now: this.now, doubleMs: this.dblMs, key: targetKey });
  }

  async run(): Promise<void> {
    const onExit = () => this.quit();
    // A signal (kill, the pane closing) still saves, clears the sprites and restores the terminal.
    const onSignal = () => this.quit();
    const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
    process.on('exit', onExit);
    for (const sig of signals) process.on(sig, onSignal);
    const timers: NodeJS.Timeout[] = [];
    try {
      this.followTheme();
      this.term.enter();
      const theme = await this.term.probeTheme();
      this.p = palette(isDark(theme.bg), theme);
      await this.pixels.init(this.term, { ...theme, dark: isDark(theme.bg) }, () => this.guard(() => this.render()));
      this.scr.resize(this.term.cols, this.term.rows);
      this.listen();
      this.rebuild();
      this.render();
      // Two-way sync: pick up edits made to the file elsewhere.
      timers.push(setInterval(() => this.guard(() => this.syncTick()), 1000));
      await this.closedP;
    } finally {
      for (const t of timers) clearInterval(t);
      this.quit();
      process.off('exit', onExit);
      for (const sig of signals) process.off(sig, onSignal);
    }
  }

  /** Terminal input → handlers (one place, so tests wire an app exactly as run() does). */
  private listen(): void {
    this.term.on('key', (k) => this.pressKey(k));
    this.term.on('mouse', (m) => this.guard(() => this.onMouse(m)));
    this.term.on('hangup', () => this.quit());
    this.term.on('paste', (t) => this.guard(() => this.onPaste(t)));
    this.term.on('resize', ({ cols, rows }) => this.guard(() => (this.scr.resize(cols, rows), this.pixels.invalidate(), this.render())));
    this.term.on('focus', (inFocus) => void this.onFocus(inFocus).catch((e: Error) => this.flash(e.message, true)));
  }

  /** Apart from listen(): the theme may change as soon as the terminal is asked to report it. */
  private followTheme(): void {
    this.term.on('theme', (dark) => void this.onTheme(dark).catch((e: Error) => this.flash(e.message, true)));
  }

  /** The terminal changed its colours, with or without the focus: draw everything in the new ones. */
  private async onTheme(dark: boolean): Promise<void> {
    const t = await this.themes.read(this.term, dark);
    if (!t || this.closed) return;
    this.setTheme(t);
    this.pixels.invalidate();
    this.render();
  }

  private setTheme(t: Theme | null): void {
    if (!t) return;
    this.p = palette(t.dark, t);
    this.pixels.setTheme(t);
  }

  /** Focus-out ends a mouse gesture (its release may never come); focus-in redraws in the theme of now. */
  private async onFocus(inFocus: boolean): Promise<void> {
    if (!inFocus) return this.abortGesture();
    const t = await this.themes.read(this.term);
    if (this.closed) return;
    this.setTheme(t);
    this.pixels.invalidate(); // a tab switch or reconnect may have dropped the images (M0-10)
    this.scr.resize(this.term.cols, this.term.rows);
    this.render();
  }

  /** A key as if typed: hotspots go through here too. */
  private pressKey(k: Key): void {
    void this.onKey(k).catch((e: Error) => this.flash(e.message, true));
  }

  /** One poll of the file: reload outside edits, enter a conflict, or leave one that resolved itself. */
  private syncTick(): void {
    if (this.drag || this.tracker.active !== null) return;
    const r = this.doc.syncFromDisk();
    if (r === 'reloaded') {
      this.leaveConflict();
      this.flash('reloaded: the file changed on disk (u undoes)');
      this.rebuild();
    } else if (r === 'conflict') {
      if (!this.conflict) this.enterConflict();
    } else if (this.conflict) {
      // The file is back to what we last saw (or now equals our version): nothing left to decide.
      this.leaveConflict();
      this.flash('the file on disk no longer conflicts; autosave resumed');
      if (this.doc.dirty) this.changed();
    }
    if (this.message && Date.now() - this.message.at > 6000) this.message = null;
    this.render();
  }

  private enterConflict(): void {
    this.conflict = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    // Open the dialog unless the user is in the middle of typing or picking something.
    const k = this.mode.kind;
    if (k === 'normal' || k === 'help') this.mode = { kind: 'conflict' };
  }

  private leaveConflict(): void {
    this.conflict = false;
    if (this.mode.kind === 'conflict') this.mode = { kind: 'normal' };
  }

  /** Event-handler bodies: an error is shown on the bar; nothing is rethrown (not even from drawing it). */
  private guard(fn: () => unknown): void {
    try {
      fn();
    } catch (e) {
      this.flash((e as Error)?.message ?? String(e), true);
    }
  }

  /** Autosave and quit never overwrite an edit made elsewhere; only [w] in the conflict dialog does. */
  private autosave(): void {
    this.saveTimer = null;
    if (this.conflict || this.closed) return;
    // Mid-gesture the document holds a drag that Esc may still take back: save once it is over.
    if (this.drag || this.tracker.active !== null) {
      this.saveTimer = setTimeout(() => this.guard(() => this.autosave()), 250);
      return;
    }
    if (this.doc.saveIfUnchanged() === 'conflict') {
      this.enterConflict();
      this.render();
    }
  }

  private quit(): void {
    if (this.closed) return;
    this.closed = true;
    let note: string | null = null;
    try {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      this.saveTimer = null;
      if (this.doc.dirty) {
        let why = 'it changed on disk while you had unsaved edits';
        let saved = false;
        if (!this.conflict) {
          try {
            saved = this.doc.saveIfUnchanged() === 'saved';
          } catch (e) {
            why = `saving it failed (${(e as Error).message})`;
          }
        }
        if (!saved) {
          try {
            note = `rex-wf canvas: ${this.o.file} was not saved: ${why}. Your version is in ${this.doc.saveSideCopy()}\n`;
          } catch (e) {
            note = `rex-wf canvas: ${this.o.file} was not saved: ${why}, and writing your version next to it failed too (${(e as Error).message}). Your edits are lost.\n`;
          }
        }
      }
    } finally {
      try {
        if (this.pixels.on) this.term.write(this.pixels.clear());
        this.term.leave();
        if (note) (this.o.stderr ?? ((t: string) => void process.stderr.write(t)))(note);
      } finally {
        this.resolveClosed();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Model → view
  // -------------------------------------------------------------------------

  private changed(): void {
    this.rebuild();
    if (this.conflict) return; // never overwrite the other side until the user chooses
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.guard(() => this.autosave()), 250);
  }

  private rebuild(): void {
    const diags = [...this.doc.diagnosticsByTarget().values()].flat();
    const errors = diags.filter((d) => d.level === 'error').length;
    this.issues = { errors, warnings: diags.length - errors };
    this.graph = this.graphOfDoc();
    this.setScene();
    if (this.view.selected && !this.doc.node(this.view.selected)) this.view.selected = this.doc.json.nodes[0]?.id ?? null;
  }

  /** The scene for the document, the selection and the pane as they are now. */
  private setScene(): void {
    const L = this.layout();
    this.scene = this.graph && this.scenes.get(this.graphNow()!, this.graphCols(L), L.graph.h);
  }

  /** The document as a graph: what each step runs, and what is wrong with it. */
  private graphOfDoc(): GraphViewModel {
    const wf = this.doc.json;
    const diags = this.doc.diagnosticsByTarget();
    const orphans = this.doc.orphans();
    const types = new Map(wf.nodes.map((n) => [n.id, n.type]));
    return {
      nodes: wf.nodes.map((n) => {
        const diagnostics = (diags.get(n.id) ?? []).filter((d) => d.level === 'error');
        const lost = !diagnostics.length && orphans.has(n.id) && n.type !== 'start';
        return {
          id: n.id,
          kind: n.type,
          title: n.label ?? n.id,
          subtitle: this.subtitle(n),
          provider: n.type === 'agent' ? this.providerOf(n) : null,
          badge: diagnostics[0] ? { icon: '✗', text: 'error', tone: 'error' } : lost ? { icon: '·', text: 'no path', tone: 'dim' } : null,
          muted: lost,
          diagnostics,
          outcome: n.type === 'end' ? ((n.outcome as EndOutcome | undefined) ?? 'completed') : null,
          block: null,
          ui: (n.ui as GraphNode['ui'] | undefined) ?? null,
        };
      }),
      edges: graphEdges(
        wf.edges.map((e) => {
          const { node, port } = parseEdgeFrom(e.from);
          const priority = this.doc.ports(node).indexOf(port);
          return { id: edgeId(e), from: node, port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, count: 0, on_exhausted: e.on_exhausted ?? null, label: e.label ?? null, ...(priority < 0 ? {} : { priority }) };
        }),
        (id) => types.get(id),
      ),
      selection: null,
    };
  }

  /** The graph with the current selection. */
  private graphNow(): GraphViewModel | null {
    // The step is raised only while the keyboard is on the graph: not beside its form, nor under anything else.
    return this.graph && { ...this.graph, aside: this.mode.kind !== 'normal' || !!this.form, selection: this.view.selected, follow: this.mode.kind === 'target' ? this.mode.cursor : null };
  }

  private subtitle(n: RawNode): string {
    switch (n.type) {
      case 'agent':
        return `${n.agent ? agentRefName(n.agent as AgentRef) : 'no agent'}${n.target === 'attach' ? ' (attach)' : ''}`;
      case 'shell':
        return `$ ${commandText(n).split('\n')[0]}`;
      case 'gate':
        return `${Array.isArray(n.choices) ? n.choices.length : 2} choices`;
      case 'join':
        return String(n.mode ?? 'all');
      case 'wait':
        return `for ${n.signal ?? 'no signal yet'}`;
      default:
        return n.type;
    }
  }

  private providerOf(n: RawNode): string | null {
    return this.doc.agentOf(n.id)?.provider ?? null;
  }

  // -------------------------------------------------------------------------
  // Drawing
  // -------------------------------------------------------------------------

  private drawHead(rule: boolean): void {
    const p = this.p;
    const dot: Seg = { text: ' · ', fg: p.dim };
    const n = this.doc.json.nodes.length;
    const { errors, warnings } = this.issues;
    const found = errors || warnings;
    const right: Seg[] = [
      { text: `${n} step${n === 1 ? '' : 's'}`, fg: p.muted }, dot,
      ...(found ? [{ text: `${found} ${errors ? 'issue' : 'warning'}${found === 1 ? '' : 's'}`, fg: errors ? p.error : p.muted, bold: errors > 0 }, dot] : []),
      ...(this.conflict ? [{ text: 'CONFLICT (s)', fg: p.needs, bold: true }] : this.doc.dirty ? [{ text: 'unsaved', fg: p.muted }] : [{ text: '✓', fg: p.ok }, { text: ' saved', fg: p.muted }]),
    ];
    const at = drawHeader(this.scr, p, [{ text: this.doc.json.name, fg: p.fg, bold: true }, dot, { text: 'editing', fg: p.muted }], right, rule);
    this.headState = this.conflict || found ? at : null;
  }

  /** The screen partition for the current size, mode and toolbox preference (DESIGN-M6 §2.2). */
  private layout(): EditorLayout {
    return editorLayout(this.scr.cols, this.scr.rows, { toolbox: this.toolboxPref, drawer: !!this.form && !this.form.near });
  }

  /** Columns that pick the layout density: a form's drawer does not count, so opening it moves nothing. */
  private graphCols(L: EditorLayout): number {
    return L.graph.w + (L.drawer?.w ?? 0);
  }

  /** Mouse graph targets (handles, nodes, the canvas, chrome) are live only in these modes. */
  private live(): boolean {
    return this.mode.kind === 'normal' || this.mode.kind === 'form';
  }

  private render(): void {
    if (this.closed) return;
    const scr = this.scr;
    const p = this.p;
    scr.clear();
    const L = this.layout();
    const g = L.graph;
    const live = this.live();
    const d = this.drag;
    const graph = this.graphNow();
    if (!d) this.setScene();
    if (graph && this.scene) {
      // Follow rule: the view tracks the selection until the mouse pans; a selection change made any
      // other way (keys, undo, an add) makes it follow again.
      // While a target is picked, the view goes with that instead.
      const { selected } = this.view;
      const eye = this.mode.kind === 'target' && this.mode.cursor ? this.mode.cursor : selected;
      if (eye !== this.followed) {
        this.panned = false;
        this.followed = eye;
      }
      this.view.free = this.panned || undefined;
      this.view.selected = eye;
      if (this.panned && !this.scene.calm) clampPan(this.view, this.scene, g);
      else clampView(this.view, this.scene, g.w, g.h, graph);
      this.view.selected = selected;
      // The graph rect starts at (g.x, g.y): drawing with a shifted view puts it there.
      const sv = screenView(this.view, g);
      // Under a box the sprites are hidden: the cells draw the shapes and lines meanwhile.
      const pixels = this.pixels.on && !this.overlayOpen();
      const scene = drawGraph(scr, graph, this.scene, sv, p, g.y + g.h, { pixels, glyphEdges: this.pixels.glyphEdges(this.scene), allRoutes: this.allRoutes, area: g });
      this.seen = scene;
      // They are where the selected step has its lines; while a step is dragged, wherever it can go.
      const dropping = d?.kind === 'create' || (d?.kind === 'order' && d.iso);
      if (live && (!d || dropping)) drawSlots(scr, p, this.slotsNow(), sv, g, (s) => dropping || this.slotShows(s));
      if (live) drawHandles(scr, p, this.handlesNow(), sv, g, { pixels, selected: graph.aside ? null : this.view.selected, scene });
      if (d?.kind === 'link') {
        const ok = !d.check || d.check.ok;
        drawRubberBand(scr, p, rubberBand({ x: d.ax, y: d.ay }, { x: d.x, y: d.y }), g, ok, { scene, sv });
        if (d.to) drawTargetMark(scr, p, scene, sv, g, d.to, ok);
      } else if (d?.kind === 'create' && d.inGraph) {
        if (d.over) drawEdgeHighlight(scr, p, scene, sv, g, d.over, { x: d.x, y: d.y });
        if (d.beside) drawDropBar(scr, p, scene, sv, g, { after: d.beside });
        const at = this.dropAt(d);
        drawGhost(scr, p, d.preset.type, d.preset.base, toScreen(this.view, g, at.x, at.y), g, !d.reason);
        if (d.over) drawInsertMark(scr, p, g, d);
      } else if ((d?.kind === 'move' || d?.kind === 'order') && d.over) drawEdgeHighlight(scr, p, scene, sv, g, d.over, { x: d.x, y: d.y });
      else if (d?.kind === 'order' && d.beside) drawDropBar(scr, p, scene, sv, g, { after: d.beside });
      else if (d?.kind === 'order' && d.to !== null) {
        const others = d.col.filter((id) => id !== d.node);
        drawDropBar(scr, p, scene, sv, g, d.to < others.length ? { before: others[d.to]! } : { after: others.at(-1)! });
      }
      if (this.mode.kind === 'target' && this.mode.cursor) drawTargetMark(scr, p, scene, sv, g, this.mode.cursor, true);
    }
    const pt = this.pressTarget;
    drawToolbox(scr, p, L, d?.kind === 'create' ? d.preset.id : pt?.kind === 'tool' ? pt.preset : null);
    this.drawHead(L.head.h > 1);
    this.drawInfo(L.infoRow);
    this.drawBar(L.barRow);
    let over: Rect | null = null;
    /** The part of the open box whose `[k]` tokens are keys (the whole box unless set). */
    let keysIn: Rect | null = null;
    this.form?.view.draw(scr, p, { drawer: L.drawer, near: this.form.near });
    if (this.mode.kind === 'add') drawAddList(scr, p, this.addBox(this.mode), this.mode.place, pt?.kind === 'tool' ? pt.preset : null);
    if (this.mode.kind === 'help') over = this.box(HELP);
    if (this.mode.kind === 'menu') over = this.box([this.mode.title, '', ...this.menuRows(this.mode).map((r) => `[${r.digit}] ${r.item.label}`), '', 'Esc to cancel']);
    if (this.mode.kind === 'panes' || this.mode.kind === 'agents') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'agentForm') this.mode.form.draw(scr, p);
    if (this.mode.kind === 'busy') over = drawBox(scr, p, [this.mode.text, '', this.mode.locked ? '' : 'Esc cancel'], { wrap: true })?.box ?? null;
    if (this.mode.kind === 'launch') {
      const l = this.mode.l;
      const lines = [`Run ${this.doc.json.name}?`, '', ...previewLines(l.preview, l.labels), `Task: ${l.task || '(empty)'}`];
      // It shows the user's task, pane labels and commands: only the key hints it draws are keys.
      const b = this.mode.box.draw(scr, p, l.preview, lines, LAUNCH_KEYS);
      this.drawBar(L.barRow); // again: the box says what Enter does now
      over = b?.box ?? null;
      keysIn = b?.foot ?? null;
    }
    if (this.mode.kind === 'conflict')
      over = this.box([
        'The workflow file changed on disk while you had unsaved edits (or it is not a valid workflow now).',
        '',
        '[w] keep mine (overwrite the file)',
        '[r] take the file (drop my edits)',
        '[Esc] decide later (autosave paused; s reopens this; quitting keeps yours in a side file)',
      ]);
    this.overlayRect = over;
    this.hotspots = [...(over ? scanHotspots(scr, keysIn ?? over, { menuRows: this.mode.kind === 'menu' }) : []), ...this.barKeys];
    // Sprites are cropped to the graph rect: never under the header, the toolbox or a form's drawer.
    const spr = this.pixels.frame(graph, this.seen, this.view, p, { cols: g.w, rows: g.h, left: g.x, top: g.y }, this.overlayOpen());
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
  }

  private overlayOpen(): boolean {
    const k = this.mode.kind;
    if (this.form && (!this.layout().drawer || this.form.view.picker)) return true;
    return k === 'add' || k === 'help' || k === 'menu' || k === 'conflict' || k === 'panes' || k === 'agents' || k === 'agentForm' || k === 'launch' || k === 'busy';
  }

  /** Output handles of the current scene (scene cells). */
  private handlesNow(): Handle[] {
    const wired = new Set(this.doc.json.edges.map((e) => e.from));
    return this.seen ? handlesOf(this.seen, (id) => this.doc.ports(id), (id, port) => wired.has(`${id}.${port}`)) : [];
  }

  /** The `+` slots of what is on screen: every forward line, and (structured) under each set of branches. */
  private slotsNow(): Slot[] {
    const scene = this.seen;
    if (!scene) return [];
    if (this.slotCache?.scene !== scene) {
      const last = new Map<string, string>();
      if (!this.doc.manualLayout)
        for (const b of scene.boxes.values()) {
          const plan = this.doc.branchPlan(b.id);
          const cur = plan && last.get(plan.from);
          if (plan && (!cur || scene.boxes.get(cur)!.y < b.y)) last.set(plan.from, b.id);
        }
      this.slotCache = { scene, slots: slotsOf(scene, [...last.values()], this.view.selected) };
    }
    return this.slotCache.slots;
  }

  /** Is this `+` drawn, and so there for a click? Those of the selected step are. */
  private slotShows(s: Slot): boolean {
    const id = this.view.selected;
    if (!id || s.onHead) return false;
    if (s.kind === 'branch') return s.beside === id;
    const e = this.doc.edge(s.edge);
    return !!e && (parseEdgeFrom(e.from).node === id || e.to === id);
  }

  /** The node a box dropped on scene cell `c` would run beside: the free rows right under it. */
  private besideAt(c: { x: number; y: number }): string | null {
    for (const s of this.slotsNow()) {
      const b = s.kind === 'branch' ? this.scene!.boxes.get(s.beside) : null;
      if (b && c.x >= b.x && c.x < b.x + b.w && (c.y === b.y + b.h || c.y === b.y + b.h + 1)) return b.id;
    }
    return null;
  }

  private drawInfo(y: number): void {
    const scr = this.scr;
    const p = this.p;
    scr.fill(0, y, scr.cols, 1, ' ', {});
    if (this.message) return void scr.text(1, y, fit(this.message.text, scr.cols - 2), { fg: this.message.error ? p.error : p.fg, bold: true });
    const n = this.view.selected ? this.doc.node(this.view.selected) : null;
    if (!n) return;
    const x = scr.text(scr.text(1, y, n.label ?? n.id, { fg: p.fg, bold: true }) + 2, y, `${n.type}  ports: ${this.doc.ports(n.id).join(', ') || '—'}`, { fg: p.dim });
    const diags = this.doc.diagnosticsByTarget().get(n.id) ?? [];
    if (diags.length) scr.text(x + 2, y, fit(`${diags[0]!.level}: ${diags[0]!.message}`, scr.cols - x - 3), { fg: diags[0]!.level === 'error' ? p.error : p.muted });
  }

  private drawBar(y: number): void {
    const scr = this.scr;
    const p = this.p;
    const m = this.mode;
    const cancel = hint('esc', 'cancel', 'cancel');
    const say = (text: string, fg: string = p.fg, keys: KeyHint[] = []) => {
      this.barKeys = keyspots(drawPrompt(scr, p, y, text, fg, keys), y);
    };
    const drag = this.live() ? this.dragHint() : null;
    if (m.kind === 'input') {
      const keys = [hint('enter', 'ok', 'ok'), cancel];
      const head = `${m.title}: `;
      return say(`${head}${fitTail(m.buf, scr.cols - 6 - textWidth(head) - keysWidth(keys))}█`, p.fg, keys);
    }
    if (m.kind === 'confirm') return say(m.text, p.needs, [hint('y', 'yes', 'yes'), hint('n', 'no', 'no')]);
    if (m.kind === 'target') return say(`Connect ${m.from}.${m.port} → ${m.cursor ?? '?'}`, p.fg, [note('←→', 'pick'), hint('enter', 'connect', 'connect', m.cursor ? { node: m.cursor } : {}), cancel]);
    if (m.kind === 'panes' || m.kind === 'agents') return say(m.picker.title);
    if (m.kind === 'busy') return say(m.text, p.fg, m.locked ? [] : [cancel]);
    if (m.kind === 'launch') return say(`Run ${this.doc.json.name}`, p.fg, [m.box.read ? hint('enter', 'start', 'start') : hint('enter', 'more', 'reveal'), cancel]);
    if (m.kind === 'form' && !drag) {
      const v = this.form!.view;
      return v.picker ? say(v.picker.title) : say(v.model.title, p.fg, [hint(ctrlKey('s'), 'apply', 'apply'), hint('esc', 'close', 'close')]);
    }
    if (m.kind === 'add') return say('Add a step', p.fg, [...(m.places.length > 1 ? [hint('tab', 'where', 'where')] : []), cancel]);
    if (drag) return say(drag.text, drag.fg);
    this.barKeys = keyspots(drawKeys(scr, p, y, this.keys()), y);
  }

  private keys(): KeyHint[] {
    const node = this.view.selected;
    return [
      hint('+', 'add', 'add'), ...(node ? [hint('enter', 'edit', 'edit', { node }), hint('c', 'connect', 'connect', { node })] : []),
      this.allRoutes ? hint('a', 'fewer routes', 'fewer-routes') : hint('a', 'routes', 'all-routes'),
      ...(node ? [hint('i', 'inspector', 'edit', { node })] : []),
      ...(this.doc.canUndo ? [hint('u', 'undo', 'undo')] : []), this.doc.dirty || this.conflict ? hint('s', 'save', 'save') : hint('r', 'run', 'run'), hint('?', 'help', 'help'),
    ];
  }

  /** What the last row says while a mouse drag runs. */
  private dragHint(): { text: string; fg: string } | null {
    const d = this.drag;
    const p = this.p;
    if (!d) return null;
    if (d.kind === 'link') {
      if (d.check && !d.check.ok) return { text: `${d.check.reason} · Esc cancels`, fg: p.error };
      return { text: `Connect ${d.port ? `${d.from}.${d.port}` : d.from} → ${d.to ?? '?'} · release on a node · Esc cancels`, fg: p.accent };
    }
    if (d.kind === 'create') {
      if (d.reason) return { text: `Add ${d.preset.label}: not here (${d.reason}); release adds it unconnected · Esc cancels`, fg: p.error };
      const e = d.over ? this.doc.edge(d.over) : null;
      if (e) return { text: `Add ${d.preset.label}: release to insert it into ${e.from} → ${e.to} · Esc cancels`, fg: p.accent };
      if (d.beside) return { text: `Add ${d.preset.label}: release to run it in parallel with ${d.beside} · Esc cancels`, fg: p.accent };
      return { text: `Add ${d.preset.label}: release on the canvas (onto a line to insert) · Esc cancels`, fg: p.accent };
    }
    if ((d.kind === 'order' || d.kind === 'move') && d.reason) return { text: `${d.node}: not here (${d.reason}) · Esc cancels`, fg: p.error };
    if (d.kind === 'order') {
      const e = d.over ? this.doc.edge(d.over) : null;
      if (e) return { text: `release to insert ${d.node} into ${e.from} → ${e.to} · Esc cancels`, fg: p.accent };
      if (d.beside) return { text: `release to run ${d.node} in parallel with ${d.beside} · Esc cancels`, fg: p.accent };
      const others = d.col.filter((id) => id !== d.node);
      if (d.to !== null && !d.col.every((id) => this.seen?.boxes.has(id))) return { text: `release to put ${d.node} ${d.to + 1}. of ${d.col.length}, ${d.to < others.length ? `before ${others[d.to]}` : `after ${others.at(-1)}`} · Esc cancels`, fg: p.accent };
      if (d.to !== null) return { text: `release to put ${d.node} ${d.to < others.length ? `above ${others[d.to]}` : `below ${others.at(-1)}`} · Esc cancels`, fg: p.accent };
      return { text: `${d.node}: ${others.length ? 'drag up or down to reorder its branch' : d.iso ? 'drag onto a line to insert it' : 'the layout places it'} · Esc cancels`, fg: p.dim };
    }
    if (d.kind === 'move') {
      const e = d.over ? this.doc.edge(d.over) : null;
      return e ? { text: `release to insert ${d.node} into ${e.from} → ${e.to} · Esc cancels`, fg: p.accent } : null;
    }
    return { text: 'panning · release to keep the view · Esc restores', fg: p.accent };
  }

  /** The rows a menu shows, each with its digit. More than ten items come nine at a time, and `[0]` shows the next ones. */
  private menuRows(m: Extract<Mode, { kind: 'menu' }>): { digit: string; item: MenuItem }[] {
    const n = m.items.length;
    if (n <= 10) return m.items.map((item, i) => ({ digit: String((i + 1) % 10), item }));
    const from = m.from ?? 0;
    const next = from + 9 < n ? from + 9 : 0;
    const more: MenuItem = { label: `${next ? 'more' : 'back'}: ${next + 1}–${Math.min(next + 9, n)} of ${n}`, run: () => void (this.mode = { ...m, from: next }) };
    return [...m.items.slice(from, from + 9).map((item, i) => ({ digit: String(i + 1), item })), { digit: '0', item: more }];
  }

  /** A centred box; returns its rect (for hotspots and outside clicks), null when too small to draw. */
  private box(lines: string[]): Rect | null {
    const scr = this.scr;
    const inner = Math.max(10, scr.cols - 8);
    const body = lines.flatMap((l) => (l === '' ? [''] : wrap(l, inner)));
    const w = Math.min(scr.cols - 4, Math.max(...body.map(textWidth)) + 4);
    const h = Math.min(scr.rows - 2, body.length + 2);
    if (w < 6 || h < 3) return null;
    const x = Math.floor((scr.cols - w) / 2);
    const y = Math.floor((scr.rows - h) / 2);
    drawFrame(scr, this.p, { x, y, w, h });
    for (let i = 1; i < h - 1; i++) scr.text(x + 2, y + i, fit(body[i - 1] ?? '', w - 4), { bg: this.p.barBg, fg: this.p.fg });
    return { x, y, w, h };
  }

  private flash(text: string, error = false): void {
    this.message = { text, error, at: Date.now() };
    try {
      this.render();
    } catch {
      /* drawing failed too: the message shows on the next frame that draws; never rethrow from a handler */
    }
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  private onPaste(text: string): void {
    if (this.mode.kind === 'agents') return this.mode.picker.paste(text), this.render();
    if (this.mode.kind === 'agentForm') return this.mode.form.paste(text), this.render();
    if (this.mode.kind === 'form') return this.form!.view.paste(text), this.render();
    if (this.mode.kind !== 'input') return this.flash('paste ignored: only a text prompt takes pasted text', true);
    this.mode.buf += cleanPaste(text, false);
    this.render();
  }

  // -------------------------------------------------------------------------
  // Mouse (DESIGN-M6 §4)
  // -------------------------------------------------------------------------

  private onMouse(m: Mouse): void {
    // The right button does nothing, so it never holds a gesture (or the keyboard) either.
    if (m.button === 2 && !m.wheel) return;
    const down = !m.release && !m.drag && !m.wheel;
    const o = this.opener;
    if (o && down) {
      this.opener = null;
      if (o.x === m.x && o.y === m.y && this.now() - o.at <= this.dblMs) return;
    }
    if (this.mode.kind === 'panes') {
      // The picker takes the mouse from here: a press held since before it opened is over (its release
      // goes to the picker), or it would hold every key back.
      if (this.tracker.active !== null || this.drag) this.abortGesture(false);
      const mode = this.mode;
      void mode.picker
        .mouse(m)
        .then((r) => this.onPicked(mode, r))
        .catch((e: Error) => this.flash(e.message, true));
      return;
    }
    if (this.mode.kind === 'agents' || this.mode.kind === 'agentForm') {
      if (this.tracker.active !== null || this.drag) this.abortGesture(false);
      if (this.mode.kind === 'agents') this.onAgentPick(this.mode, this.mode.picker.mouse(m));
      else this.onAgentForm(this.mode, this.mode.form.mouse(m));
      return this.render();
    }
    if (this.mode.kind === 'form' && this.tracker.active === null && !this.drag) {
      const v = this.form!.view;
      if (v.picker || inRect(v.rect, m.x, m.y)) {
        if (down) this.opener = { x: m.x, y: m.y, at: this.now() };
        return this.onForm(v.mouse(m)), this.render();
      }
    }
    if (m.wheel) {
      if (this.mode.kind === 'launch') {
        boxScrollWheel(this.mode.box.scroll, m.wheel);
        return this.render();
      }
      // The wheel pans the graph (a mouse pan: the view stops following the selection).
      // Not during a drag: its target, insertion line and band were found for the view it shows.
      const g = this.layout().graph;
      if (this.live() && this.scene && !this.drag && inRect(g, m.x, m.y)) {
        wheelView(this.view, this.scene, g.w, g.h, m.wheel, this.graphNow()!);
        this.panned = true;
        this.followed = this.view.selected;
        this.render();
      }
      return;
    }
    for (const e of this.tracker.feed(m, (x, y) => this.hitAt(x, y))) this.onGesture(e);
    this.render();
  }

  /** What a screen cell is for the mouse, in the current mode (priority order of DESIGN-M6 §4.1). */
  private hitAt(x: number, y: number): Target {
    const m = this.mode;
    const hot = (): Target | null => {
      const h = hotspotAt(this.hotspots, x, y);
      return h ? { kind: 'hotspot', key: h.key, ...(h.does ? { does: h.does } : {}) } : null;
    };
    switch (m.kind) {
      case 'menu':
      case 'conflict':
      case 'launch':
        return hot() ?? (inRect(this.overlayRect, x, y) ? { kind: 'inert' } : { kind: 'outside' });
      case 'help':
        return { kind: 'outside' };
      case 'input':
      case 'confirm':
        return hot() ?? { kind: 'inert' };
      case 'busy':
      case 'panes':
      case 'agents':
      case 'agentForm':
        return { kind: 'inert' };
      case 'add':
        return hot() ?? hitAddList(this.addBox(m), x, y);
      case 'target': {
        const key = hot();
        if (key) return key;
        const L = this.layout();
        if (!this.seen || !inRect(L.graph, x, y)) return { kind: 'outside' };
        const sv = screenView(this.view, L.graph);
        const hidden = this.hiddenAt(this.seen, sv, x, y);
        if (hidden) return { kind: 'offscreen', node: hidden };
        const id = hitTest(this.seen, sv, x, y);
        return id ? { kind: 'node', node: id } : { kind: 'outside' };
      }
      default:
        break;
    }
    const L = this.layout();
    const c = hitChrome(L, x, y, this.headState) ?? hot();
    if (c) return c;
    const g = L.graph;
    const seen = this.seen;
    if (!seen || !inRect(g, x, y)) return { kind: 'inert' };
    const sv = screenView(this.view, g);
    const hidden = this.hiddenAt(seen, sv, x, y);
    if (hidden) return { kind: 'offscreen', node: hidden };
    const s = toScene(this.view, g, x, y);
    const named = labelAt(seen, s.x, s.y);
    if (named) return { kind: 'edgeLabel', edges: [...new Set(labelledRoutes(seen, named).flatMap(edgesOf).map(workflowEdgeId))] };
    const slots = this.slotsNow().filter((q) => this.slotShows(q));
    const slot = slotAt(slots, s.x, s.y);
    if (slot) return { kind: 'slot', slot };
    const h = handleAt(this.handlesNow(), s.x, s.y);
    if (h) return { kind: 'handle', node: h.node, port: h.port };
    const id = hitTest(seen, sv, x, y);
    if (!id) {
      const near = slotAt(slots, s.x, s.y, true);
      return near ? { kind: 'slot', slot: near } : { kind: 'canvas' };
    }
    const b = seen.boxes.get(id)!;
    // Legacy rule: a press on the right border (off a handle row) links, the port asked on drop.
    if (s.x === b.x + b.w - 1 && this.doc.ports(id).length) return { kind: 'handle', node: id, port: null };
    return { kind: 'node', node: id };
  }

  /** The step that a click goes to on the words for what is off screen, or on the counts of a stage. */
  private hiddenAt(seen: Scene, sv: ViewState, x: number, y: number): string | null {
    const stage = stageAt(seen, sv, x, y);
    return stage ? (stage.members.find((id) => !seen.boxes.has(id)) ?? stage.members[0]!) : offscreenAt(seen, sv, x, y);
  }

  private onGesture(e: GestureEvent<Target>): void {
    if (e.kind === 'dragAbort') return this.endAbort();
    if (e.kind === 'dragCancel') return;
    const graph = (t: Target) => t.kind === 'handle' || t.kind === 'node' || t.kind === 'canvas' || t.kind === 'slot' || t.kind === 'edgeLabel' || t.kind === 'offscreen';
    if (e.button === 2) return; // right button: ignored
    if (e.button === 1) {
      // Middle button: a drag on the graph pans, whatever is under it.
      if (e.kind === 'dragStart' && graph(e.t) && this.live()) this.startPan(e.x0, e.y0);
      // The release cell counts too (motion reports may have been coalesced), as for the left button.
      if (e.kind === 'dragStart' || e.kind === 'dragMove' || e.kind === 'dragEnd') this.panTo(e.x, e.y);
      if (e.kind === 'dragEnd') this.drag = null;
      return;
    }
    switch (e.kind) {
      case 'press':
        this.press = { x: e.x, y: e.y, at: this.now() };
        return this.onPress(e.t);
      case 'dragStart':
        this.message = null; // a new gesture dismisses the last flash, so its hint shows
        this.startDrag(e.t, e.x0, e.y0);
        return this.dragTo(e.x, e.y);
      case 'dragMove':
        return this.dragTo(e.x, e.y);
      case 'dragEnd':
        return this.endDrag(e.t, e.x, e.y);
      case 'click':
        // The key, or what is off screen there, may be another one by the time of the release.
        if ((e.t.kind === 'hotspot' || e.t.kind === 'offscreen') && targetKey(this.hitAt(e.x, e.y)) !== targetKey(e.t)) return void (this.pressTarget = null);
        return this.onClick(e.t, e.x, e.y, e.count);
    }
  }

  private onPress(t: Target): void {
    this.pressTarget = t;
    if ((t.kind === 'node' || t.kind === 'handle') && this.mode.kind === 'normal') this.selectByMouse(t.node);
  }

  /**
   * A selection made by the mouse: the view does not jump to it (it stays put, as after a pan, until
   * the selection changes another way), so a box pressed near the edge stays under the pointer while
   * it is dragged.
   */
  private selectByMouse(id: string): void {
    this.view.selected = id;
    this.followed = id;
    this.panned = true;
  }

  /** Unconnected, and not start/end: such a node may be dropped onto a line (DESIGN-M6 §5.2). */
  private isolated(id: string): boolean {
    const n = this.doc.node(id);
    if (!n || n.type === 'start' || n.type === 'end') return false;
    return !this.doc.json.edges.some((e) => parseEdgeFrom(e.from).node === id || e.to === id || e.on_exhausted === id);
  }

  private startDrag(t: Target, x0: number, y0: number): void {
    const scene = this.seen;
    if (this.mode.kind === 'add' && t.kind === 'tool') this.mode = { kind: 'normal' }; // off the list, onto the graph
    if (!scene || !this.live()) return;
    const g = this.layout().graph;
    if (t.kind === 'edgeLabel') {
      // A label may lie over its line's handle.
      const s = toScene(this.view, g, x0, y0);
      const h = handleAt(this.handlesNow(), s.x, s.y);
      if (h) t = { kind: 'handle', node: h.node, port: h.port };
    }
    // Beside an open form the graph can be panned; an edit of it closes the form first.
    if (this.mode.kind === 'form' && (t.kind === 'tool' || t.kind === 'handle' || t.kind === 'node')) {
      if (!this.closeForm()) return;
      if (t.kind !== 'tool') this.selectByMouse(t.node);
    }
    if (t.kind === 'tool') this.drag = { kind: 'create', preset: presetOf(t.preset), x: x0, y: y0, inGraph: false, over: null, beside: null, reason: null };
    else if (t.kind === 'handle') {
      const h = t.port === null ? null : this.handlesNow().find((q) => q.node === t.node && q.port === t.port);
      const a = h ? toScreen(this.view, g, h.x + (h.connected || h.blocked ? 0 : this.pixels.on || h.near ? 1 : 2), h.y) : { x: x0, y: y0 };
      this.drag = { kind: 'link', from: t.node, port: t.port, ax: a.x, ay: a.y, x: x0, y: y0, to: null, check: null };
    } else if (t.kind === 'node') {
      const b = scene.boxes.get(t.node);
      if (!b) return;
      if (!this.doc.manualLayout) {
        this.drag = { kind: 'order', node: t.node, iso: this.isolated(t.node), col: this.rankOf(t.node), to: null, over: null, beside: null, reason: null, x: x0, y: y0, y0 };
        return;
      }
      const s = toScreen(this.view, g, b.x, b.y);
      this.drag = { kind: 'move', node: t.node, offX: x0 - s.x, offY: y0 - s.y, moved: false, iso: this.isolated(t.node), base: edgeIndex(scene), over: null, reason: null, x: x0, y: y0, before: this.doc.text() };
    } else if (t.kind === 'canvas' || t.kind === 'slot' || t.kind === 'edgeLabel' || t.kind === 'offscreen') this.startPan(x0, y0);
  }

  /** The nodes `id` can change places with, itself included, top to bottom: its column's, on its side of the expected way ([] for a node not wired in yet). */
  private rankOf(id: string): string[] {
    const { rank, side, calm } = this.scene ?? {};
    if (calm) {
      // Of a stage with counts too, whose members are not all on screen.
      return [...(calm.plan.layout.frames.find((f) => f.members.includes(id))?.members ?? [])];
    }
    const r = rank?.get(id);
    if (!rank || r === undefined) return [];
    return [...rank].filter(([n, q]) => q === r && side?.has(n) === side?.has(id)).map(([n]) => n).sort((a, b) => this.scene!.boxes.get(a)!.y - this.scene!.boxes.get(b)!.y);
  }

  private startPan(x0: number, y0: number): void {
    this.drag = { kind: 'pan', x0, y0, ox0: this.view.ox, oy0: this.view.oy, panned0: this.panned, followed0: this.followed, homes0: this.view.homes };
  }

  private panTo(x: number, y: number): void {
    const d = this.drag;
    if (d?.kind !== 'pan') return;
    const [ox, oy] = [d.ox0 - (x - d.x0), d.oy0 - (y - d.y0)];
    if (this.scene?.calm) dragView(this.view, this.scene.calm, this.layout().graph.w, ox, oy);
    else Object.assign(this.view, { ox, oy });
    this.panned = true;
    this.followed = this.view.selected;
  }

  /** Put a step of a hand-placed layout at a scene cell. */
  private place(id: string, cell: { x: number; y: number }): void {
    const px = cellToPx(cell, this.doc.node(id)?.type);
    this.doc.moveNode(id, px.x, px.y);
  }

  /** The pointer moved to screen cell (x, y) during the current drag. */
  private dragTo(x: number, y: number): void {
    const d = this.drag;
    const scene = this.seen;
    if (!d || !scene) return;
    const g = this.layout().graph;
    const c = toScene(this.view, g, x, y);
    if (d.kind === 'pan') return this.panTo(x, y);
    d.x = x;
    d.y = y;
    if (d.kind === 'link') {
      d.to = inRect(g, x, y) ? hitTest(scene, screenView(this.view, g), x, y) : null;
      d.check = d.to ? this.linkCheck(d.from, d.port, d.to) : null;
    } else if (d.kind === 'create') {
      d.inGraph = inRect(g, x, y);
      const idx = edgeIndex(scene);
      const raw = d.inGraph ? edgeAt(idx, c.x, c.y) : null;
      // Right on a loop (or its dotted when-exhausted line): refused, never a neighbouring line.
      const onLoop = d.inGraph && idx.get(`${c.x},${c.y}`) === NO_INSERT;
      const shared = d.inGraph && idx.get(`${c.x},${c.y}`) === SHARED_LABEL;
      const beside = d.inGraph && !idx.has(`${c.x},${c.y}`) ? this.besideAt(c) : null;
      const s = { type: d.preset.type };
      d.reason = beside ? this.doc.branchCheck(beside, s) : raw ? this.doc.insertCheck(raw, s) : onLoop ? "can't insert into a loop edge" : shared ? SHARED_REASON : null;
      d.beside = beside && !d.reason ? beside : null;
      d.over = !beside && raw && !d.reason ? raw : null;
    } else if (d.kind === 'order') {
      const inGraph = inRect(g, x, y);
      const s = { node: d.node };
      const idx = edgeIndex(scene);
      const cell = `${c.x},${c.y}`;
      const beside = d.iso && inGraph && !idx.labels?.has(cell) ? this.besideAt(c) : null;
      d.beside = beside && !this.doc.branchCheck(beside, s) ? beside : null;
      d.over = d.iso && inGraph && !d.beside ? edgeAt(idx, c.x, c.y, (e) => !!this.doc.insertCheck(e, s)) : null;
      d.reason = d.iso && inGraph && idx.get(cell) === SHARED_LABEL ? SHARED_REASON : null;
      const others = d.col.filter((id) => id !== d.node);
      const from = d.col.indexOf(d.node);
      // Members of a stage that have no card on screen have no place to drop on: two rows are one place there.
      const at = others.every((id) => scene.boxes.has(id))
        ? others.filter((id) => scene.boxes.get(id)!.y + scene.boxes.get(id)!.h / 2 <= c.y).length
        : Math.max(0, Math.min(others.length, from + Math.round((y - d.y0) / 2)));
      d.to = inGraph && others.length && at !== from ? at : null;
    } else {
      const id = d.node;
      this.place(id, toScene(this.view, g, x - d.offX, y - d.offY));
      d.moved = true;
      this.rebuild();
      // Only over the visible graph: a line hidden behind the toolbox is no target.
      const on = d.iso && inRect(g, x, y);
      d.over = on ? edgeAt(d.base, c.x, c.y, (e) => !!this.doc.insertCheck(e, { node: id })) : null;
      d.reason = on && d.base.get(`${c.x},${c.y}`) === SHARED_LABEL ? SHARED_REASON : null;
    }
  }

  /** connectCheck; for a legacy border link (port null), ok when any port can connect. */
  private linkCheck(from: string, port: string | null, to: string): ConnectCheck {
    if (port !== null) return this.doc.connectCheck(from, port, to);
    const first = this.doc.connectCheck(from, null, to);
    if (first.ok) return first;
    for (const p of this.doc.ports(from)) {
      const c = this.doc.connectCheck(from, p, to);
      if (c.ok) return c;
    }
    return first;
  }

  private endDrag(t: Target, x: number, y: number): void {
    const d = this.drag;
    this.pressTarget = null;
    if (!d) {
      // Moving a little on a key is still a press of it.
      const h = this.hitAt(x, y);
      if (t.kind === 'hotspot' && h.kind === 'hotspot' && targetKey(h) === targetKey(t)) this.onClick(t, x, y, 1);
      return;
    }
    try {
      this.dragTo(x, y);
    } finally {
      this.drag = null; // never left set: it would hold every key back
    }
    if (d.kind === 'create') this.dropCreate(d);
    else if (d.kind === 'link') this.dropLink(d);
    else if (d.kind === 'move') this.dropMove(d);
    else if (d.kind === 'order') this.dropOrder(d);
  }

  /**
   * Where a toolbox drag's box goes (top-left scene cell, maybe left of / above cell 1): its title
   * under the pointer, or onto a line its middle row; off a line, never over another box.
   */
  private dropAt(d: Extract<Drag, { kind: 'create' }>): { x: number; y: number } {
    const size = boxSize({ id: '', type: d.preset.type, label: d.preset.base });
    const want = dropOrigin(toScene(this.view, this.layout().graph, d.x, d.y), size);
    return d.over ? want : freeCell(this.scene?.boxes.values() ?? [], want, size);
  }

  /**
   * Inside a transaction, for a box the mouse adds to a manual layout at scene cell `at` (its
   * top-left): `at` in ui pixels. Left of / above scene cell 1 (the margin Fit leaves), every box moves right / down
   * by the shortfall instead; `shift` gets it, for the view to follow (followShift) so the box lands
   * where it was dropped and nothing else on screen moves.
   */
  private pinForAdd(type: string, at: { x: number; y: number }, shift: { x: number; y: number }): { x: number; y: number } {
    shift.x = Math.max(0, 1 - at.x);
    shift.y = Math.max(0, 1 - at.y);
    if (shift.x || shift.y) for (const b of this.scene?.boxes.values() ?? []) this.place(b.id, { x: b.x + shift.x, y: b.y + shift.y });
    return cellToPx({ x: at.x + shift.x, y: at.y + shift.y }, type);
  }

  private followShift(shift: { x: number; y: number }): void {
    this.view.ox += shift.x;
    this.view.oy += shift.y;
  }

  /** A toolbox item released on the canvas (DESIGN-M6 §5.1): add (+ insert or branch) as one undo step. */
  private dropCreate(d: Extract<Drag, { kind: 'create' }>): void {
    if (!d.inGraph) return this.flash('drag onto the canvas to add', true);
    if (d.over) return this.insertPreset(d.preset, d.over, this.dropAt(d));
    if (d.beside) return this.branchPreset(d.preset, d.beside);
    const id = this.addNodeOf(d.preset, this.dropAt(d));
    if (d.reason) this.flash(`added ${id}, not inserted: ${d.reason}`, true);
    else this.flash(ADDED_BY_MOUSE(id));
    this.ask(d.preset, id);
  }

  /** `preset` on line `eid`, one undo step. `at`: its scene cell in a manual layout. */
  private insertPreset(preset: Preset, eid: string, at: { x: number; y: number }): void {
    const e = this.doc.edge(eid);
    if (!e) return;
    const shift = { x: 0, y: 0 };
    const manual = this.doc.manualLayout;
    const id = this.doc.transact(null, () => {
      if (!manual) return this.doc.insertPreset(eid, preset);
      const id = this.doc.addPreset(preset, this.pinForAdd(preset.type, at, shift));
      this.doc.insertOnEdge(eid, id);
      this.makeRoom(id);
      return id;
    });
    this.followShift(shift);
    this.added(id);
    this.flash(`inserted ${id} into ${e.from} → ${e.to} (u undoes)`);
    this.ask(preset, id);
  }

  private branchPreset(preset: Preset, beside: string): void {
    const id = this.doc.branchPreset(beside, preset);
    this.added(id);
    this.flash(`added ${id} in parallel with ${beside} (u undoes)`);
    this.ask(preset, id);
  }

  /** Select a node an edit just added; the view stays unless the node is out of it. */
  private added(id: string): void {
    this.view.selected = this.followed = id;
    this.changed();
    this.reveal(id);
  }

  /** A structured edit moves boxes: let the view follow the selection when it went out of sight. */
  private reveal(id: string): void {
    const b = this.scene?.boxes.get(id);
    if (!b || this.doc.manualLayout) return;
    if (this.scene!.calm) return void (this.followed = null); // it moves only if it has to
    const g = this.layout().graph;
    const a = toScreen(this.view, g, b.x, b.y);
    if (!inRect(g, a.x, a.y) || !inRect(g, a.x + b.w - 1, a.y + b.h - 1)) this.followed = null;
  }

  /** What a preset still needs to know: which agent, or which open pane. */
  private ask(preset: Preset, id: string): void {
    if (preset.ask === 'agent') this.agentPicker(this.agentStep(id));
    else if (preset.ask === 'slot') this.openForm(id, { fresh: true });
  }

  /** A `+` was clicked (or `b` pressed): pick what goes there. */
  private slotMenu(slot: Slot): void {
    const e = slot.kind === 'edge' ? this.doc.edge(slot.edge) : null;
    if (slot.kind === 'edge' && !e) return;
    const check = (p: Preset) => (slot.kind === 'edge' ? this.doc.insertCheck(slot.edge, { type: p.type }) : this.doc.branchCheck(slot.beside, { type: p.type }));
    this.mode = {
      kind: 'menu',
      title: slot.kind === 'edge' ? `Insert into ${e!.from} → ${e!.to}` : `Add in parallel with ${slot.beside}`,
      items: PRESETS.filter((p) => check(p) === null).map((p) => ({
        label: p.label,
        run: () => (slot.kind === 'edge' ? this.insertPreset(p, slot.edge, dropOrigin(slot, boxSize({ id: '', type: p.type, label: p.base }))) : this.branchPreset(p, slot.beside)),
      })),
    };
  }

  /** The `+` on line `edge`, which leaves `id` (just right of it when the line shows none). */
  private slotOn(id: string, edge: string): Slot {
    const b = this.scene?.boxes.get(id);
    return this.slotsNow().find((s) => s.kind === 'edge' && s.edge === edge) ?? { kind: 'edge', edge, x: (b?.x ?? 0) + (b?.w ?? 0) + 2, y: (b?.y ?? 0) + 1 };
  }

  /** `J` / `K`: the selected node one place down / up among its column. */
  private moveSibling(id: string, d: 1 | -1): void {
    if (this.doc.manualLayout) return this.flash('a hand-placed layout: drag the node, or L for the automatic layout', true);
    const col = this.rankOf(id);
    const i = col.indexOf(id);
    if (i < 0 || !col[i + d]) return this.flash(`nothing ${d > 0 ? 'below' : 'above'} ${id} to swap with`, true);
    [col[i], col[i + d]] = [col[i + d]!, col[i]!];
    this.doc.reorder(col);
    this.changed();
    this.flash(`moved ${id} ${d > 0 ? 'down' : 'up'} (u undoes)`);
  }

  /** End of a node drag in a structured layout. */
  private dropOrder(d: Extract<Drag, { kind: 'order' }>): void {
    if (d.reason) return this.flash(`${d.node} not inserted: ${d.reason}`, true);
    const e = d.over ? this.doc.edge(d.over) : null;
    let text: string;
    if (e) {
      this.doc.insertOnEdge(d.over!, d.node);
      text = `inserted ${d.node} into ${e.from} → ${e.to} (u undoes)`;
    } else if (d.beside) {
      this.doc.branchNode(d.beside, d.node);
      text = `${d.node} now runs in parallel with ${d.beside} (u undoes)`;
    } else if (d.to !== null) {
      const col = d.col.filter((id) => id !== d.node);
      col.splice(d.to, 0, d.node);
      this.doc.reorder(col);
      text = `reordered ${col.join(', ')} (u undoes)`;
    } else return;
    this.changed();
    this.reveal(d.node);
    this.flash(text);
  }

  private dropLink(d: Extract<Drag, { kind: 'link' }>): void {
    if (d.to && d.check?.ok) return d.port ? this.connect(d.from, d.port, d.to) : this.pickPortThenConnect(d.from, d.to);
    if (d.to && d.check && !d.check.ok) return this.flash(d.check.reason, true);
    this.flash('drop on a node to connect', true);
  }

  /**
   * End of a node move: an unconnected node over a line goes into it, in the move's undo step, and
   * the boxes make room for it. A move that ends where it began leaves no undo step (and keeps redo).
   */
  private dropMove(d: Extract<Drag, { kind: 'move' }>): void {
    const id = d.node;
    const over = d.over;
    const e = over ? this.doc.edge(over) : null;
    let msg: { text: string; error: boolean } | null = null;
    const refused = d.reason && `${id} not inserted: ${d.reason}`;
    if (over && e) {
      try {
        this.doc.transact(`move:${id}`, () => {
          this.doc.insertOnEdge(over, id);
          this.makeRoom(id);
        });
        msg = { text: `inserted ${id} into ${e.from} → ${e.to} (u undoes)`, error: false };
      } catch (err) {
        msg = { text: (err as Error).message, error: true };
      }
    }
    if (d.moved && !msg) {
      // Released over another box: it goes to the nearest free place instead (never stacked).
      const b = this.scene?.boxes.get(id);
      const others = [...(this.scene?.boxes.values() ?? [])].filter((q) => q.id !== id);
      const to = b ? freeCell(others, b, b) : null;
      if (b && to && (to.x !== b.x || to.y !== b.y)) {
        this.doc.transact(`move:${id}`, () => this.place(id, to));
        this.rebuild();
      }
    }
    if (d.moved && !msg && this.doc.text() === d.before) {
      this.doc.abandonMove(id);
      this.rebuild();
      if (refused) this.flash(refused, true);
      return;
    }
    this.doc.seal();
    if (d.moved || msg) this.changed();
    if (msg) this.flash(msg.text, msg.error);
    else if (refused) this.flash(refused, true);
  }

  /** Inside a transaction, after `id` went into a line: shift boxes so it covers none (viewport.makeRoom). */
  private makeRoom(id: string): void {
    this.rebuild();
    if (!this.scene) return;
    for (const [n, c] of makeRoom(this.scene.boxes, id)) {
      this.place(n, c);
    }
  }

  /**
   * A click at (x, y) that may change what is open: another one right after it, near where this one was pressed or
   * released or anywhere on the same key, is its second half and must not answer what opened meanwhile.
   */
  private markHot(x: number, y: number, mode: Mode): void {
    const key = hotspotAt(this.hotspots, x, y);
    const from = this.press ?? { x };
    this.hotClick = { x0: Math.min(x, from.x, key?.x ?? x) - 1, x1: Math.max(x, from.x, key ? key.x + key.w - 1 : x) + 1, y, at: this.now(), mode };
  }

  private onClick(t: Target, x: number, y: number, count: 1 | 2): void {
    this.pressTarget = null;
    const hc = this.hotClick;
    this.hotClick = null;
    const pr = this.press;
    const again = !!hc && !!pr && pr.y === hc.y && pr.x >= hc.x0 && pr.x <= hc.x1 && pr.at - hc.at <= this.dblMs;
    const m = this.mode;
    if (again && (m !== hc.mode || m.kind === 'form')) return; // its first click changed the dialog, or was refused by the form
    if (m.kind === 'form' && t.kind !== 'inert' && t.kind !== 'hotspot') {
      // Outside the form: it closes, unless that would lose changes, and the click then does what it does. The keys
      // on the last row are the form's own.
      this.markHot(x, y, m);
      if (!this.closeForm()) return;
    }
    switch (t.kind) {
      case 'header':
        // As a hotspot: a double click on a control that opens a dialog must not close it again.
        this.markHot(x, y, this.mode);
        return this.pressKey(charKey(this.conflict ? 's' : 'V'));
      case 'offscreen':
        if (m.kind === 'target') m.cursor = t.node;
        else this.view.selected = t.node;
        this.followed = null;
        return;
      case 'toolboxToggle':
        if (count === 1) this.toggleToolbox();
        return;
      case 'addPlace':
        if (m.kind === 'add') m.place = t.place;
        return;
      case 'tool':
        if (m.kind === 'add') {
          this.markHot(x, y, m);
          return this.addPick(m, presetOf(t.preset));
        }
        // A click adds next to the selection as `+` + its key, but never over another box (a double
        // click adds once).
        if (count === 1) {
          const id = this.addNodeOf(presetOf(t.preset), this.defaultAddCell());
          this.flash(ADDED_BY_MOUSE(id));
          this.ask(presetOf(t.preset), id);
        }
        return;
      case 'slot':
        this.markHot(x, y, this.mode);
        return this.slotMenu(t.slot);
      case 'edgeLabel':
        this.markHot(x, y, this.mode);
        return this.linesMenu('Which line?', t.edges, { x, y });
      case 'node':
        if (m.kind === 'target') {
          m.cursor = t.node;
          return this.pressKey(ENTER_KEY);
        }
        return this.clickStep(t.node, count);
      case 'handle':
        return this.clickStep(t.node, count);
      case 'canvas':
        if (count === 2) {
          const cell = dropOrigin(toScene(this.view, this.layout().graph, x, y), { w: 14, h: 4 });
          this.mode = { kind: 'add', places: [ALONE], place: 0, cell, near: { x, y } };
        }
        return;
      case 'hotspot':
        this.markHot(x, y, m);
        return this.pressKey(t.key);
      case 'outside':
        return this.pressKey(ESC_KEY);
      default:
        return;
    }
  }

  /** A click on a step, its border or a handle opens its form (a double click opens it once). */
  private clickStep(id: string, count: 1 | 2): void {
    if (count === 2 || this.mode.kind !== 'normal') return;
    this.selectByMouse(id);
    this.openForm(id);
  }

  /** Esc while the mouse is held: undo what the drag did so far, and ignore the rest of it. */
  private cancelGesture(): void {
    const d = this.drag;
    // cancel() then abort(): the tracker forgets the press, so the drag's motion and release are
    // ignored and the keyboard works again even if that release never arrives.
    this.tracker.cancel();
    this.tracker.abort();
    this.drag = null;
    this.pressTarget = null;
    if (d?.kind === 'move' && d.moved) {
      this.doc.abandonMove(d.node);
      this.rebuild();
      // An edit made before the drag may still be unsaved (its autosave waited for the drag).
      if (this.doc.dirty && !this.saveTimer) this.changed();
    } else if (d?.kind === 'pan') {
      this.view.ox = d.ox0;
      this.view.oy = d.oy0;
      this.view.homes = d.homes0;
      this.panned = d.panned0;
      this.followed = d.followed0;
    }
    this.flash('cancelled');
  }

  /** Focus-out (or a press while one was held): a move is kept, a pan stays, anything else is dropped. */
  private abortGesture(draw = true): void {
    for (const e of this.tracker.abort()) this.onGesture(e); // forgets a press with no drag too
    this.drag = null;
    this.pressTarget = null;
    if (draw) this.render();
  }

  private endAbort(): void {
    const d = this.drag;
    this.drag = null;
    this.pressTarget = null;
    if (d?.kind === 'move') {
      this.doc.seal();
      if (d.moved) this.changed();
    }
  }

  private toggleToolbox(): void {
    this.toolboxPref = this.toolboxPref === 'open' ? 'closed' : 'open';
    if (this.layout().toolbox.state === this.toolboxPref) return;
    this.toolboxPref = 'closed';
    this.flash('no room for the toolbox in a pane this narrow (+ adds a step)', true);
  }

  /** `0`: the whole graph in view when it fits (no zoom); the view then stays put. */
  private fit(): void {
    if (!this.scene) return;
    if (this.scene.calm) {
      this.view.homes = undefined;
      this.followed = null;
      this.render();
      const { plan } = this.scene.calm;
      const { w, h } = this.layout().graph;
      const at = this.view.window;
      const right = Math.max(plan.layout.width, ...[...plan.layout.cards.values()].map((c) => c.x + c.w));
      if (at?.from === 0 && at.to === plan.layout.units.length - 1 && right <= w && plan.height <= h) return;
      return this.flash('the graph is larger than the pane: drag empty space (or use the wheel) to pan');
    }
    const r = fitView(this.view, this.scene, this.layout().graph);
    this.panned = true;
    this.followed = this.view.selected;
    if (!r.fitsX || !r.fitsY) this.flash('the graph is larger than the pane: drag empty space (or use the wheel) to pan');
  }

  // -------------------------------------------------------------------------
  // The form of a step or a line
  // -------------------------------------------------------------------------

  /** `fresh`: the step was just added (see NodeFormOptions). */
  private openForm(id: string, o: { fresh?: boolean } = {}): void {
    if (!this.doc.node(id)) return;
    this.refreshLibrary();
    const model = new NodeFormModel(this.doc, id, { natives: installedAgents(this.o.repo), scripts: () => listScripts(this.o.repo), runsItself: (f) => runsItself(path.resolve(this.o.repo, f)), canEdit: !!process.env.REX_BLOCK, ...o });
    const locked = (key: string) => (this.inEditor.has(`${id}.${key}`) ? 'open in your editor: save and close it there first' : null);
    this.showForm({ view: new FormView(model, { locked }), id, near: null });
    // The drawer may have come over the step.
    const b = this.scene?.boxes.get(id);
    const g = this.layout().graph;
    if (b && !inRect(g, toScreen(this.view, g, b.x + b.w - 1, b.y).x, g.y)) this.followed = null;
  }

  private openEdge(eid: string, o: { start?: 'max'; near?: { x: number; y: number } } = {}): void {
    if (!this.doc.edge(eid)) return;
    this.showForm({ view: new FormView(new EdgeFormModel(this.doc, eid, o)), id: eid, near: o.near ?? { x: Math.floor(this.scr.cols / 2) - 32, y: Math.floor(this.scr.rows / 3) } });
  }

  /** What the workflow says about itself, its notification hooks included. `at`: the problem to show first. */
  private openSettings(at?: string): void {
    this.showForm({ view: new FormView(new WorkflowSettingsModel(this.doc, at === undefined ? {} : { at })), id: '(workflow)', near: null });
  }

  private showForm(f: OpenForm): void {
    this.form = f;
    this.mode = { kind: 'form' };
    this.opener = this.press;
    this.message = null;
    this.needPanes(f);
  }

  /** Close the form unless that would lose changes (it then says so, and closes the next time). True when the graph has the input again. */
  private closeForm(): boolean {
    if (this.form && !this.form.view.leave()) return false;
    this.dropForm();
    return this.mode.kind === 'normal';
  }

  private dropForm(): void {
    this.form = null;
    this.mode = this.conflict ? { kind: 'conflict' } : { kind: 'normal' };
  }

  /** Where a dialog goes back to: the form it was opened from, else the graph. */
  private home(): void {
    this.mode = { kind: this.form ? 'form' : 'normal' };
  }

  private onForm(r: FormEvent): void {
    const f = this.form!;
    if (r?.kind === 'cancel') this.dropForm();
    else if (r?.kind === 'apply') this.applyForm(f);
    else if (r) this.formAsk(f, r.ask);
    if (this.form === f) this.needPanes(f);
  }

  private applyForm(f: OpenForm): void {
    const before = this.doc.text();
    if (!f.view.apply(this.doc)) return;
    this.dropForm();
    if (this.doc.text() === before) return;
    const m = f.view.model;
    if (m instanceof NodeFormModel) this.view.selected = this.followed = m.node;
    this.changed();
    if (m instanceof NodeFormModel) this.reveal(m.node);
    const bind = m instanceof NodeFormModel ? m.picked : null;
    this.flash(bind ? `run with --bind ${bind.slot}=${bind.block}` : `updated ${m instanceof NodeFormModel ? m.node : m instanceof EdgeFormModel ? m.edge : 'the workflow settings'} (u undoes)`);
  }

  /** What a form leaves to the editor. */
  private formAsk(f: OpenForm, ask: NonNullable<Ask>): void {
    const m = f.view.model;
    if (ask.kind === 'delete') {
      if (m instanceof NodeFormModel) this.doc.deleteNode(f.id);
      else if (m instanceof EdgeFormModel) this.doc.deleteEdge(f.id);
      this.dropForm();
      this.changed();
      return this.flash(`deleted ${f.id} (u undoes)`);
    }
    if (!(m instanceof NodeFormModel)) return;
    if (ask.kind === 'editor') return this.formEditor(f, m, ask.key);
    if (ask.kind === 'panes') return void (m.panes = null); // listed again
    const step = this.agentStep(f.id);
    if (ask.kind === 'agent') this.agentPicker(step);
    else this.libraryForm(step, ask.kind);
  }

  /** The open panes a step could run in, once its form asks for them. */
  private needPanes(f: OpenForm): void {
    const m = f.view.model;
    if (!(m instanceof NodeFormModel) || m.runIn !== 'pane' || m.panes !== null || f.listing) return;
    f.listing = true;
    // Outside Rex there are none.
    void (process.env.REX_BLOCK ? listPanes(this.rex, {}) : Promise.resolve([]))
      .then(
        (panes) => void (m.panes = panes),
        (e: Error) => {
          m.panes = [];
          f.view.notice = { text: `cannot list Rex panes: ${e.message.split('\n')[0]}`, error: true };
        },
      )
      .finally(() => {
        f.listing = false;
        this.guard(() => this.render());
      });
  }

  /** A long text of the form in `$EDITOR`. What is saved there goes to the form or, when it was closed, to the document. */
  private formEditor(f: OpenForm, m: NodeFormModel, key: string): void {
    const at = `${f.id}.${key}`;
    const orig = m.textOf(key) ?? '';
    const apply = (written: string): string | null => {
      if (editorText(written) === editorText(orig)) return null;
      const text = editorText(written) + (orig.endsWith('\n') ? '\n' : '');
      const open = this.form?.id === f.id && this.form.view.model instanceof NodeFormModel ? this.form.view : null;
      const to = (open?.model as NodeFormModel | undefined) ?? new NodeFormModel(this.doc, f.id, { natives: () => [] });
      if (to.textOf(key) !== orig) throw new Error('the step or its text changed meanwhile');
      if (open) return open.put(key, text), `${at} is in the form: Apply keeps it`;
      to.type(key, text);
      const why = to.apply(this.doc);
      if (why) throw new Error(why);
      this.changed();
      return `${at} updated (u undoes)`;
    };
    void this.openEditor(at, at, `${at}.md`, orig, apply).then(
      (ok) => {
        if (!ok) f.view.notice = { text: 'no pane for $EDITOR here: type the text in the form', error: true };
        this.render();
      },
      (e: Error) => this.flash(e.message, true),
    );
  }

  private async onKey(k: Key): Promise<void> {
    const m = this.mode;
    if (k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
    // While the mouse is held: Esc cancels the gesture; other keys are dropped (d must not delete
    // the node being dragged, u must not split a move).
    if (this.tracker.active !== null || this.drag) {
      if (k.kind === 'key' && k.name === 'esc') this.cancelGesture();
      else this.flash('mouse button held: keys wait for its release (Esc cancels the drag)', true);
      return;
    }
    if (m.kind === 'help') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'conflict') {
      if (k.kind === 'char' && k.ch === 'w') {
        this.doc.save();
        this.leaveConflict();
        this.flash('saved: the file now has your version');
      } else if (k.kind === 'char' && k.ch === 'r') {
        // Only a successful take ends the conflict; an unreadable file keeps the dialog (and yours).
        this.reloadFromDisk();
        this.leaveConflict();
      } else if (k.kind === 'key' && k.name === 'esc') this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'confirm') {
      this.mode = { kind: 'normal' };
      if (k.kind === 'char' && k.ch === 'y') m.run();
      return this.render();
    }
    if (m.kind === 'menu') {
      if (k.kind === 'key' && k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.kind === 'char' && /^[0-9]$/.test(k.ch)) {
        const item = this.menuRows(m).find((r) => r.digit === k.ch)?.item;
        if (item) {
          this.mode = { kind: 'normal' };
          await item.run();
        }
      }
      return this.render();
    }
    if (m.kind === 'input') {
      if (k.kind === 'key' && k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.kind === 'key' && k.name === 'enter') {
        this.mode = { kind: 'normal' };
        try {
          await m.submit(m.buf);
        } catch (e) {
          this.flash((e as Error).message, true);
        }
      } else if (k.kind === 'key' && k.name === 'backspace') m.buf = m.buf.slice(0, -1);
      else if (k.kind === 'char' && !k.ctrl && isPrintable(k.ch)) m.buf += k.ch;
      return this.render();
    }
    if (m.kind === 'busy') {
      if (!m.locked && ((k.kind === 'key' && k.name === 'esc') || (k.kind === 'char' && k.ch === 'q'))) {
        this.launchSeq++;
        this.mode = { kind: 'normal' };
        return this.flash('run cancelled: nothing was started');
      }
      return;
    }
    if (m.kind === 'panes') return this.onPicked(m, await m.picker.key(k));
    if (m.kind === 'agents') return this.onAgentPick(m, m.picker.key(k)), this.render();
    if (m.kind === 'agentForm') return this.onAgentForm(m, m.form.key(k)), this.render();
    if (m.kind === 'launch') return this.onLaunchKey(m, k);
    if (m.kind === 'form') {
      // `i` closes what it opened, as Esc would. In a text it is a letter.
      const toggles = k.kind === 'char' && k.ch === 'i' && !k.ctrl && !k.alt && !k.burst && !!this.doc.node(this.form!.id) && !this.form!.view.typing;
      if (toggles) this.closeForm();
      else this.onForm(this.form!.view.key(k));
      return this.render();
    }
    if (m.kind === 'add') return this.onAddKey(m, k), this.render();
    if (m.kind === 'target') return this.onTargetKey(m, k);
    return this.onNormalKey(k);
  }

  private async onNormalKey(k: Key): Promise<void> {
    this.message = null; // it said what the last key did
    const sel = this.view.selected;
    if (k.kind === 'key') {
      if (['up', 'down', 'left', 'right'].includes(k.name) && this.scene) this.view.selected = neighbour(this.scene, sel, k.name as 'up') ?? sel;
      else if (k.name === 'tab' || k.name === 'backtab') this.cycle(k.name === 'tab' ? 1 : -1);
      else if (k.name === 'enter' && sel) this.openForm(sel);
      else if ((k.name === 'delete' || k.name === 'backspace') && sel) this.askDelete(sel);
      return this.render();
    }
    if (k.ctrl) {
      if (k.ch === 'r') this.redo();
      return this.render();
    }
    const dir = ({ h: 'left', j: 'down', k: 'up', l: 'right' } as const)[k.ch as 'h'];
    if (dir && this.scene) this.view.selected = neighbour(this.scene, sel, dir) ?? sel;
    else if (k.ch === 'q') return this.quit();
    else if (k.ch === '?') this.mode = { kind: 'help' };
    else if (k.ch === '+') this.openAdd();
    else if (k.ch === 'a') this.allRoutes = !this.allRoutes;
    else if (k.ch === 'b' && sel) {
      if (this.doc.manualLayout) this.flash('a hand-placed layout: L switches to the automatic one, which can add branches', true);
      else if (this.doc.branchRefusal(sel)) this.flash(this.doc.branchRefusal(sel)!, true);
      else this.slotMenu({ kind: 'branch', beside: sel, x: 0, y: 0 });
    } else if ((k.ch === 'J' || k.ch === 'K') && sel) this.moveSibling(sel, k.ch === 'J' ? 1 : -1);
    else if (k.ch === 'd' && sel) this.askDelete(sel);
    else if ((k.ch === 'e' || k.ch === 'i') && sel) this.openForm(sel);
    else if (k.ch === 'c' && sel) this.connectFrom(sel);
    else if (k.ch === 'x' && sel) this.linesOf(sel);
    else if (k.ch === 'g') this.flash(this.pixels.toggle());
    else if (k.ch === '0') this.fit();
    else if (k.ch === 't') this.toggleToolbox();
    else if (k.ch === 'L') {
      this.doc.autoLayout();
      this.changed();
      this.flash('automatic layout (u undoes)');
    } else if (k.ch === 'u') this.undo();
    else if (k.ch === 'U') this.redo();
    else if (k.ch === 's') {
      if (this.conflict) this.mode = { kind: 'conflict' };
      else if (this.doc.saveIfUnchanged() === 'conflict') this.enterConflict();
      else this.flash(`saved ${this.o.file}`);
    } else if (k.ch === ',') this.openSettings();
    else if (k.ch === 'V') this.validateMenu();
    else if (k.ch === 'r' || k.ch === 'R') await this.runPrompt();
    this.render();
  }

  private cycle(step: number): void {
    const ids = this.doc.json.nodes.map((n) => n.id);
    if (!ids.length) return;
    const i = this.view.selected ? ids.indexOf(this.view.selected) : -1;
    this.view.selected = ids[(i + step + ids.length) % ids.length]!;
  }

  private undo(): void {
    if (this.doc.undo()) {
      this.changed();
      this.flash('undone');
    } else this.flash('nothing to undo', true);
  }

  private redo(): void {
    if (this.doc.redo()) {
      this.changed();
      this.flash('redone');
    } else this.flash('nothing to redo', true);
  }

  private reloadFromDisk(): void {
    this.doc.takeDisk();
    this.rebuild();
    this.flash('reloaded the file from disk (u brings your edits back)');
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /** Where the mouse adds without a place of its own (scene cell): right of the selection, else near the view's top-left. */
  private defaultAddCell(): { x: number; y: number } {
    const sel = this.view.selected ? this.scene?.boxes.get(this.view.selected) : null;
    return sel ? { x: sel.x + sel.w + 6, y: sel.y } : { x: this.view.ox + 4, y: this.view.oy + 2 };
  }

  /** What can be added: after the selected step or before it, where it has a line there, or on its own. */
  private openAdd(): void {
    const sel = this.view.selected;
    const lines = this.doc.json.edges.filter((e) => !e.loop);
    const out = lines.filter((e) => parseEdgeFrom(e.from).node === sel);
    const ports = sel ? this.doc.ports(sel) : [];
    out.sort((a, b) => ports.indexOf(parseEdgeFrom(a.from).port) - ports.indexOf(parseEdgeFrom(b.from).port));
    const into = lines.find((e) => e.to === sel);
    const place = (e: typeof into, where: string): AddPlace[] => (e ? [{ line: edgeId(e), text: `${where}: into ${e.from} → ${e.to}` }] : []);
    const b = sel ? this.seen?.boxes.get(sel) : null;
    const at = b && toScreen(this.view, this.layout().graph, b.x + b.w, b.y + 1);
    this.mode = { kind: 'add', places: [...out.slice(0, MAX_AFTER).flatMap((e) => place(e, 'after')), ...place(into, 'before'), ALONE], place: 0, follow: true, cell: this.defaultAddCell(), ...(at ? { near: at } : {}) };
  }

  private addBox(m: Extract<Mode, { kind: 'add' }>): AddList {
    return addList(this.layout(), m.places.map((p) => p.text), m.near);
  }

  private onAddKey(m: Extract<Mode, { kind: 'add' }>, k: Key): void {
    if (k.kind === 'key') {
      if (k.name === 'esc') this.mode = { kind: 'normal' };
      else if (['tab', 'backtab', 'up', 'down', 'left', 'right'].includes(k.name)) m.place = (m.place + (['backtab', 'up', 'left'].includes(k.name) ? -1 : 1) + m.places.length) % m.places.length;
    } else if (!k.ctrl) {
      const preset = PRESETS.find((p) => p.key === k.ch);
      if (!preset) return;
      this.addPick(m, preset);
      if (m.follow) this.followed = null;
    }
  }

  private addPick(m: Extract<Mode, { kind: 'add' }>, preset: Preset): void {
    this.mode = { kind: 'normal' };
    const line = m.places[m.place]!.line;
    const e = line === null ? null : this.doc.edge(line);
    const no = e && this.doc.insertCheck(line!, { type: preset.type });
    if (e && !no) {
      const slot = this.slotOn(parseEdgeFrom(e.from).node, line!);
      return this.insertPreset(preset, line!, dropOrigin(slot, boxSize({ id: '', type: preset.type, label: preset.base })));
    }
    const id = this.addNodeOf(preset, m.cell);
    if (no) this.flash(`added ${id}, not inserted: ${no}`, true);
    this.ask(preset, id);
  }

  /**
   * Add an unconnected node: a structured layout places it (below the graph until it is wired in). In a
   * manual one it goes to scene cell `cell`, or the nearest free place, never over another box, and the
   * view stays.
   */
  private addNodeOf(preset: Preset, cell: { x: number; y: number } = this.defaultAddCell()): string {
    let id: string;
    if (!this.doc.manualLayout) id = this.doc.addPreset(preset);
    else {
      const shift = { x: 0, y: 0 };
      const to = freeCell(this.scene?.boxes.values() ?? [], cell, boxSize({ id: '', type: preset.type, label: preset.base }));
      id = this.doc.transact(null, () => this.doc.addPreset(preset, this.pinForAdd(preset.type, to, shift)));
      this.followShift(shift);
    }
    this.added(id);
    this.flash(`added ${id} (e to edit, c to connect)`);
    return id;
  }

  private askDelete(id: string): void {
    const n = this.doc.node(id);
    if (!n) return;
    if (n.type === 'start') return this.flash('the start node cannot be deleted', true);
    this.mode = {
      kind: 'confirm',
      text: `Delete ${id} and its edges?`,
      run: () => {
        this.doc.deleteNode(id);
        this.changed();
        this.flash(`deleted ${id} (u undoes)`);
      },
    };
  }

  private connectFrom(from: string): void {
    const ports = this.doc.ports(from);
    if (!ports.length) return this.flash(`${from} has no outputs`, true);
    const start = (port: string) => {
      this.mode = { kind: 'target', from, port, cursor: this.scene ? neighbour(this.scene, from, 'right') : null };
      this.render();
    };
    if (ports.length === 1) return start(ports[0]!);
    this.mode = { kind: 'menu', title: `Connect from ${from}: which port?`, items: ports.map((p) => ({ label: p, run: () => start(p) })) };
  }

  private onTargetKey(m: Extract<Mode, { kind: 'target' }>, k: Key): void {
    if (k.kind === 'key') {
      if (k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.name === 'enter' && m.cursor) {
        this.mode = { kind: 'normal' };
        this.connect(m.from, m.port, m.cursor);
      } else if (['up', 'down', 'left', 'right'].includes(k.name) && this.scene) m.cursor = neighbour(this.scene, m.cursor ?? m.from, k.name as 'up') ?? m.cursor;
      else if (k.name === 'tab' || k.name === 'backtab') {
        const ids = this.doc.json.nodes.map((n) => n.id);
        const i = m.cursor ? ids.indexOf(m.cursor) : -1;
        m.cursor = ids[(i + (k.name === 'tab' ? 1 : -1) + ids.length) % ids.length]!;
      }
    } else {
      const dir = ({ h: 'left', j: 'down', k: 'up', l: 'right' } as const)[k.ch as 'h'];
      if (dir && this.scene) m.cursor = neighbour(this.scene, m.cursor ?? m.from, dir) ?? m.cursor;
    }
    this.render();
  }

  private pickPortThenConnect(from: string, to: string): void {
    const ports = this.doc.ports(from);
    if (ports.length === 1) return this.connect(from, ports[0]!, to);
    this.mode = { kind: 'menu', title: `Connect ${from} → ${to}: which port?`, items: ports.map((p) => ({ label: p, run: () => this.connect(from, p, to) })) };
  }

  private connect(from: string, port: string, to: string): void {
    try {
      const r = this.doc.connect(from, port, to);
      this.changed();
      if (r.loop) {
        // A cycle: it became a loop back-edge; its bound is asked for right away.
        this.flash(`loop ${r.edge} (max ${this.doc.edge(r.edge)!.max_traversals})`);
        this.openEdge(r.edge, { start: 'max' });
      } else this.flash(`connected ${r.edge}`);
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private linesOf(id: string): void {
    const edges = this.doc.json.edges.filter((e) => parseEdgeFrom(e.from).node === id || e.to === id);
    if (!edges.length) return this.flash(`${id} has no lines`, true);
    this.linesMenu(`Lines of ${id}`, edges.map(edgeId));
  }

  /** The form of a line, asking which when there are several. */
  private linesMenu(title: string, ids: string[], near?: { x: number; y: number }): void {
    const open = (eid: string) => this.openEdge(eid, near ? { near } : {});
    if (ids.length === 1) return open(ids[0]!);
    this.mode = {
      kind: 'menu',
      title,
      items: ids.flatMap((eid) => {
        const e = this.doc.edge(eid);
        if (!e) return [];
        return { label: `${eid}${e.loop ? `  (loop, max ${e.max_traversals ?? '?'}${e.on_exhausted ? `, then ${e.on_exhausted}` : ''})` : ''}`, run: () => open(eid) };
      }),
    };
  }

  private validateMenu(): void {
    const v = this.doc.validate();
    if (!v.diagnostics.length) return this.flash('valid ✓  (r to run it)');
    this.mode = {
      kind: 'menu',
      title: `${v.ok ? 'Valid, with warnings' : 'Invalid'}: ${v.diagnostics.length} issue(s)`,
      items: v.diagnostics.slice(0, 9).map((d) => ({
        label: `${d.level === 'error' ? '✗' : '!'} ${d.at ? `${d.at}: ` : ''}${d.message}`,
        run: () => {
          const target = d.at && this.doc.node(d.at) ? d.at : d.at?.includes('->') ? parseEdgeFrom(d.at.split('->')[0]!).node : null;
          if (target && this.doc.node(target)) this.view.selected = target;
          else if (d.at?.startsWith('notifications')) this.openSettings(d.at);
        },
      })),
    };
  }

  /**
   * `R`: preview the saved file (read-only, the same check `rex-wf run` makes) → a pane for each
   * unbound attach slot → task input → confirmation → re-check the panes → a launcher split that
   * closes itself once the run has started (and stays open on failure). Nothing is started or
   * written before Start; outside Rex it says the equivalent command instead.
   */
  private async runPrompt(): Promise<void> {
    const v = this.doc.validate();
    if (!v.ok) return this.validateMenu();
    if (this.conflict) {
      this.mode = { kind: 'conflict' };
      return this.flash('resolve the conflict with the file on disk first', true);
    }
    // The run reads the file: it must hold this version, but never at the cost of an outside edit.
    if (this.doc.saveIfUnchanged() === 'conflict') {
      this.enterConflict();
      return this.flash('the file changed on disk; resolve the conflict, then R again', true);
    }
    const block = process.env.REX_BLOCK;
    const r = await this.whileBusy('checking what the run would do…', async () => {
      const session = block ? await this.rex.sessionOf(block).catch(() => null) : null;
      return { session, preview: session ? await this.preview({}) : null };
    });
    if (!r) return;
    this.mode = { kind: 'normal' };
    const { session, preview } = r;
    if (!block || !session || !preview) {
      const binds = [...new Set(this.doc.json.nodes.filter((n) => n.type === 'agent' && n.target === 'attach').map((n) => String(n.slot ?? n.id)))];
      return this.flash(`not in a Rex pane; run it yourself: rex-wf run ${this.o.file} --input="…"${binds.map((s) => ` --bind ${s}=<block>`).join('')}`, true);
    }
    const bad = blockingErrors(preview);
    if (bad.length) return this.problemsMenu(bad);
    const l: Launch = { preview, bindings: {}, labels: {}, task: '', session, block };
    this.pickSlots(l, slotsToPick(preview), 0);
  }

  private preview(bindings: Record<string, string>): Promise<LaunchPreview> {
    return buildPreview({ repo: this.o.repo, source: { kind: 'file', path: this.o.file }, bindings, rex: this.rex, ...(this.o.detect ? { detect: this.o.detect } : {}) });
  }

  /**
   * Run `f` behind a busy box. Null when Esc cancelled it meanwhile (its result is dropped); on
   * success the box stays up until the caller moves on.
   */
  private async whileBusy<T>(text: string, f: () => Promise<T>): Promise<T | null> {
    const seq = ++this.launchSeq;
    const m: Mode = { kind: 'busy', text };
    this.message = null;
    this.mode = m;
    this.render();
    try {
      const v = await f();
      return seq === this.launchSeq && this.mode === m && !this.closed ? v : null;
    } catch (e) {
      if (this.mode === m) this.mode = { kind: 'normal' };
      throw e;
    }
  }

  /** What stops the run (the same refusal `rex-wf run` would print); picking one selects its node. */
  private problemsMenu(diags: Diagnostic[]): void {
    this.message = null;
    this.mode = {
      kind: 'menu',
      title: `Cannot run ${this.doc.json.name}: ${diags.length} problem(s)`,
      items: diags.slice(0, 9).map((d) => ({
        label: diagnosticLine(d),
        run: () => {
          if (d.at && this.doc.node(d.at)) this.view.selected = d.at;
        },
      })),
    };
  }

  /** One picker per attach slot that needs a pane, in order; each excludes the panes already picked. */
  private pickSlots(l: Launch, slots: { slot: string; error: string | null }[], i: number, then: () => Promise<void> | void = () => this.askTask(l)): void {
    if (i >= slots.length) return void then();
    const { slot, error } = slots[i]!;
    const step = slots.length > 1 ? ` (${i + 1} of ${slots.length})` : '';
    this.pickSlot(l, slot, error ? { step, error: `${error} — pick another` } : { step }, () => this.pickSlots(l, slots, i + 1, then));
  }

  private pickSlot(l: Launch, slot: string, o: { step?: string; error?: string }, next: () => Promise<void> | void): void {
    const exclude = Object.entries(l.bindings).flatMap(([s, b]) => (s === slot ? [] : [b]));
    const picker = new PanePicker({ rex: this.rex, title: `Run ${this.doc.json.name}: the agent pane for slot "${slot}"${o.step ?? ''}`, exclude, onChange: () => this.render() });
    this.mode = {
      kind: 'panes',
      picker,
      done: (r) => {
        if (!r || r.kind !== 'pick') return this.flash('run cancelled: nothing was started');
        l.bindings[slot] = r.pane.block_id;
        l.labels[slot] = r.pane.label;
        return next();
      },
    };
    void (o.error ? picker.fail(o.error) : picker.refresh());
  }

  private askTask(l: Launch): void {
    this.mode = {
      kind: 'input',
      title: 'Run it: task input',
      buf: l.task,
      submit: async (t) => {
        l.task = t;
        await this.confirmLaunch(l);
      },
    };
  }

  /**
   * The confirmation box; with panes bound, the preview is rebuilt so it checks them too, and a
   * slot whose pane it refuses (gone, no or the wrong agent, taken) is picked again first.
   */
  private async confirmLaunch(l: Launch): Promise<void> {
    if (Object.keys(l.bindings).length) {
      const p = await this.whileBusy('checking the picked panes…', () => this.preview(l.bindings));
      if (!p) return;
      return this.confirmBox(l, p);
    }
    this.message = null;
    this.mode = { kind: 'launch', l, box: new ConfirmBox() };
  }

  /** The confirm box for preview `p` (after the pickers its attach slots need), `note` flashed on it. */
  private confirmBox(l: Launch, p: LaunchPreview, note?: string): void {
    l.preview = p;
    const again = slotsToPick(p);
    if (again.length && !blockingErrors(p).length) {
      for (const { slot } of again) {
        delete l.bindings[slot];
        delete l.labels[slot];
      }
      return this.pickSlots(l, again, 0, () => this.confirmLaunch(l));
    }
    this.mode = { kind: 'launch', l, box: new ConfirmBox() };
    if (note) return this.flash(note, true);
    this.message = null;
  }

  private async onLaunchKey(m: Extract<Mode, { kind: 'launch' }>, k: Key): Promise<void> {
    if (boxScrollKey(m.box.scroll, k)) return this.render();
    if ((k.kind === 'key' && k.name === 'esc') || (k.kind === 'char' && (k.ch === 'n' || k.ch === 'q'))) {
      this.mode = { kind: 'normal' };
      return this.flash('run cancelled: nothing was started');
    }
    if ((k.kind === 'key' && k.name === 'enter') || (k.kind === 'char' && (k.ch === 'S' || k.ch === 's'))) {
      if (m.box.read) await this.startLaunch(m.l);
      else if (!m.box.reveal()) return this.flash(NO_ROOM, true);
      else {
        this.mode = { ...m }; // another one, for the second half of a double click
        this.message = null;
      }
    }
    this.render();
  }

  /**
   * Start: re-check each picked pane behind a busy box (a gone one reopens its picker; Esc there
   * starts nothing), then a fresh preview that must match the confirmed plan (else the new one is
   * shown to confirm), then the launcher split pinned to it.
   */
  private async startLaunch(l: Launch): Promise<void> {
    if (this.conflict) {
      this.mode = { kind: 'conflict' };
      return this.flash('the file changed on disk; resolve the conflict, then R again', true);
    }
    if (!l.preview.ok) return this.flash(`cannot start: ${firstError(l.preview)}`, true);
    const seq = ++this.launchSeq;
    const m: Extract<Mode, { kind: 'busy' }> = { kind: 'busy', text: 'checking the picked panes…' };
    this.mode = m;
    this.render();
    for (const [slot, block] of Object.entries(l.bindings)) {
      const r = await recheckPane(this.rex, block, { label: l.labels[slot] });
      if (seq !== this.launchSeq || this.mode !== m || this.closed) return;
      if (!r.ok) return this.pickSlot(l, slot, { error: `${r.reason ?? `pane ${block} is not usable`} — pick another` }, () => this.confirmLaunch(l));
    }
    // Start only what was confirmed: the file on disk (what the run reads), a repo agent, the base
    // commit or a pane's agent may have changed since. The run refuses another plan too (--expect-plan).
    const confirmed = l.preview.plan_sha;
    m.text = 'checking the plan…';
    this.render();
    let p: LaunchPreview;
    try {
      p = await this.preview(l.bindings);
    } catch (e) {
      if (this.mode !== m) return;
      this.mode = { kind: 'normal' };
      return this.flash(`cannot start: ${(e as Error).message.split('\n')[0]}`, true);
    }
    if (seq !== this.launchSeq || this.mode !== m || this.closed) return;
    if (p.plan_sha !== confirmed) return this.confirmBox(l, p, 'the plan changed since you confirmed it: check it, then Start again');
    if (!p.ok) return this.confirmBox(l, p);
    l.preview = p;
    // From here the split opens: too late to cancel.
    m.text = 'opening the run pane…';
    m.locked = true;
    this.render();
    try {
      await this.startSplit(l);
    } finally {
      if (this.mode === m) this.mode = { kind: 'normal' };
    }
    this.flash('run started in the pane below; it closes once the run is up (stays open if it fails)');
  }

  private async startSplit(l: Launch): Promise<void> {
    await this.rex.newSplit(
      l.session,
      l.block,
      {
        label: `run ${this.doc.json.name}`,
        // previewArgs: the same flags Home and Lua pass. --input=… in one argv entry: a task that
        // starts with "-" must not read as an option.
        argv: launcherArgv(this.o.bin, ['run', ...previewArgs({ kind: 'file', path: this.o.file }, {}, {}, l.bindings), `--expect-plan=${l.preview.plan_sha}`, `--input=${l.task}`]),
        cwd: this.o.repo,
        env: runEnv(),
        keepOpen: false,
      },
      'below',
    );
  }

  // -------------------------------------------------------------------------
  // Agents
  // -------------------------------------------------------------------------

  /** Step `id`, to give it an agent: in its open form, else in the document. */
  private agentStep(id: string): AgentStep {
    const v = this.form?.id === id ? this.form.view : null;
    const m = v?.model;
    if (v && m instanceof NodeFormModel) return { id: m.node, doc: m.draft, use: (name, def) => v.keep(() => m.useAgent(name, def)), saved: (name, o) => v.keep(() => m.useSavedAgent(name, o)) };
    return { id, doc: this.doc, use: (name, def) => (this.doc.useAgent(id, name, def), this.changed()), saved: (name) => (this.doc.useSavedAgent(id, name), this.changed()) };
  }

  /** Re-read `.rex-wf/agents/`: another canvas, Home or an editor may have added one meanwhile. */
  private refreshLibrary(): void {
    this.o.vopts.repoAgents = projectAgents(this.o.repo);
  }

  /** The library both Home and the editor offer: this workflow's agents, the project's, each provider's. */
  private agentPicker(s: AgentStep): void {
    this.refreshLibrary();
    const ref = s.doc.node(s.id)?.agent as AgentRef | undefined;
    const picker = new AgentPicker({
      title: `Agent for ${s.id}`,
      entries: agentEntries({ workflow: s.doc.json.agents as Record<string, AgentDefinition> | undefined, project: this.o.vopts.repoAgents, natives: installedAgents(this.o.repo) }),
      current: ref ? agentRefName(ref) : null,
    });
    const done = (r: Exclude<AgentPick, null>) => {
      if (r.kind === 'create') return this.agentForm(s, { title: 'New custom agent', name: r.name }, (name) => s.saved(name));
      if (r.kind === 'pick') s.use(r.entry.name, r.entry.def);
    };
    this.mode = { kind: 'agents', picker, done };
  }

  private onAgentPick(m: Extract<Mode, { kind: 'agents' }>, r: AgentPick): void {
    if (!r || this.mode !== m) return;
    this.home();
    m.done(r);
  }

  /** Fill in an agent, save it to the project library, then `use` it. `source`: the library agent it may replace (it is that one being edited). */
  private agentForm(s: AgentStep, o: { title: string; name?: string; def?: AgentDefinitionInput; source?: string }, use: (name: string) => void): void {
    const form = new AgentForm({ title: o.title, name: o.name, ...(o.def ? { def: o.def } : {}), natives: installedAgents(this.o.repo), canWrite: !!process.env.REX_BLOCK });
    const save = (name: string, def: AgentDefinitionInput) => {
      const taken = s.doc.savedAgentConflict(s.id, name);
      if (taken) throw new Error(taken);
      saveProjectAgent(this.o.repo, name, def, { overwrite: name === o.source });
      this.refreshLibrary();
      use(name);
      this.home();
      this.rebuild(); // other steps may run it too
      this.flash(`saved .rex-wf/agents/${name}.json${name === o.source ? ': every step that uses it changed' : `; ${s.id} uses it`}`);
    };
    this.mode = { kind: 'agentForm', form, save };
  }

  /**
   * The step's agent and the project library: save what the step runs under a new name, duplicate the
   * library agent for this step, or edit it for every step. Only the last one changes a library file that exists.
   */
  private libraryForm(s: AgentStep, what: 'saveAgent' | 'copyAgent' | 'editAgent'): void {
    this.refreshLibrary();
    const ref = s.doc.node(s.id)?.agent as AgentRef | undefined;
    const name = ref ? agentRefName(ref) : '';
    const own = (s.doc.json.agents as Record<string, AgentDefinitionInput> | undefined)?.[name];
    const raw = own ?? readProjectAgent(this.o.repo, name || '-');
    if (!ref || !raw) return this.flash(`${s.id} has no agent definition to save: pick an agent first`, true);
    const free = (base: string) => {
      let n = base;
      for (let i = 2; this.o.vopts.repoAgents?.[n] || (n !== name && s.doc.agents()[n]); i++) n = `${base}_${i}`;
      return n;
    };
    if (what === 'editAgent') return this.agentForm(s, { title: `Edit ${name} for every step that uses it`, name, def: raw, source: name }, (n) => n !== name && s.saved(n, { keep: true }));
    if (what === 'copyAgent') return this.agentForm(s, { title: `Duplicate ${name} for ${s.id}`, name: free(`${name}_copy`), def: raw }, (n) => s.saved(n, { keep: true }));
    const def = resolveAgent(ref, { [name]: raw as AgentDefinition })! as AgentDefinitionInput;
    const fresh = (PROVIDERS as readonly string[]).includes(name) || !own;
    this.agentForm(s, { title: `Save ${s.id}'s agent for reuse`, name: fresh ? free(`${s.id}_agent`) : name, def }, (n) => s.saved(n));
  }

  private onAgentForm(m: Extract<Mode, { kind: 'agentForm' }>, r: AgentFormResult): void {
    if (!r || this.mode !== m) return;
    if (r.kind === 'save') {
      try {
        m.save(r.name, r.def);
      } catch (e) {
        m.form.error = (e as Error).message;
      }
    } else if (r.kind === 'cancel') {
      this.home();
    } else {
      void this.openEditor(m.form, 'role instructions', 'instructions.md', r.text, (text) => {
        if (editorText(text) === editorText(r.text)) return null; // looked, changed nothing: an instructions_file stays
        if (this.mode !== m) throw new Error('the agent form was closed');
        m.form.setInstructions(editorText(text));
        return null;
      }).then((ok) => {
        if (!ok) this.flash('no pane for $EDITOR here: type the instructions in the form', true);
      }, (e: Error) => this.flash(e.message, true));
    }
  }

  /** A picker result: the mode closes first (so `done` may open another), unless nothing was decided. */
  private async onPicked(m: Extract<Mode, { kind: 'panes' }>, r: PickResult): Promise<void> {
    if (this.mode !== m) return;
    if (r) {
      this.mode = { kind: 'normal' };
      try {
        await m.done(r);
      } catch (e) {
        this.flash((e as Error).message, true);
      }
    }
    this.render();
  }

  /**
   * `text` in `$EDITOR`, in a split right of the canvas; `apply` gets what was saved once it closes (its
   * result is flashed). False when there is no Rex pane to split. `field`: what is being edited. It is taken
   * from before the pane opens until it closes, so a second editor can never overwrite what the first saved.
   */
  private async openEditor(field: unknown, what: string, fileName: string, text: string, apply: (written: string) => string | null): Promise<boolean> {
    if (this.inEditor.has(field)) return this.flash(`${what} is open in your editor: save and close it there first`, true), true;
    this.inEditor.add(field);
    let opened = false;
    try {
      return (opened = await this.splitEditor(field, what, fileName, text, apply));
    } finally {
      if (!opened) this.inEditor.delete(field);
    }
  }

  private async splitEditor(field: unknown, what: string, fileName: string, text: string, apply: (written: string) => string | null): Promise<boolean> {
    const block = process.env.REX_BLOCK;
    const session = block ? await this.rex.sessionOf(block).catch(() => null) : null;
    if (!block || !session) return false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-edit-'));
    const file = path.join(dir, fileName);
    fs.writeFileSync(file, text);
    const r = await this.rex.newSplit(session, block, { label: `edit ${what}`, argv: ['/bin/sh', '-c', '${VISUAL:-${EDITOR:-vi}} "$0"', file], cwd: this.o.repo, env: Object.fromEntries(['VISUAL', 'EDITOR'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) }, 'right');
    const ed = r.block_ids[0];
    if (ed) await this.rex.focus(ed).catch(() => undefined);
    this.flash(`editing ${what} in the pane on the right; save and quit the editor to apply`);
    const poll = setInterval(async () => {
      if (this.closed) return clearInterval(poll);
      if (ed && (await this.rex.blockExists(ed).catch(() => false))) return;
      clearInterval(poll);
      this.inEditor.delete(field); // whatever becomes of the text
      try {
        const done = apply(fs.readFileSync(file, 'utf8'));
        fs.rmSync(dir, { recursive: true, force: true });
        if (done) this.flash(done);
      } catch (e) {
        // Keep what the user wrote: the node may have been renamed, deleted or reloaded meanwhile.
        this.flash(`${what} not applied: ${(e as Error).message}; ${fs.existsSync(file) ? `your text is kept in ${file}` : 'the field is as it was'}`, true);
      } finally {
        if (block) await this.rex.focus(block).catch(() => undefined);
        this.guard(() => this.render());
      }
    }, 500);
    return true;
  }
}

/** Text back from `$EDITOR`, without what editors change by themselves (CRLF, a final newline). */
const editorText = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n$/, '');

/** The keys on the last row that a click presses. */
const keyspots = (spots: readonly HintSpot[], y: number): Hotspot[] => spots.flatMap(({ x, w, does }) => (does ? [{ x, y, w, key: does.key, does }] : []));

const ADDED_BY_MOUSE = (id: string) => `added ${id} (click it to edit, drag ● to connect)`;

const LAUNCH_KEYS = '[Enter/S] Start (in a pane below; it closes once the run is up)   [Esc] cancel';

/** One line each, at most 72 columns: the whole help fits an 80x24 pane without wrapping. */
const HELP = [
  'rex-wf canvas — editing',
  '',
  'mouse    click a step: its settings · a + beside it: insert there',
  '         drag ●, or its right border, onto a node to connect',
  '         drag a node up/down to reorder it (unconnected: onto a line)',
  '         double-click empty space: add · drag it, or wheel: pan',
  'arrows   select (hjkl too) · Tab cycles · Esc cancels a drag',
  '+        add: after the step, before it, or on its own',
  'b        parallel branch · J/K reorder · d delete',
  'a        show every line, or only those of the selected step',
  'e/Enter  its settings: Tab next · ←→ change · Ctrl-S apply · Esc close',
  'i        the same; again, outside of a text, closes them',
  'c        connect: pick a port, then the target (a cycle becomes a loop)',
  'x        its lines: where to, label, loop limit, delete',
  'L        auto-layout · 0 fits the graph in view · t toggles the toolbox',
  'u / U    undo / redo · , workflow settings and notification hooks',
  'V        validate (errors show on the nodes too)',
  'r        run it: preview, a pane per attach slot, the task, then confirm',
  's        save now (edits autosave); after a conflict: choose again',
  'q        quit                                          press any key',
];
