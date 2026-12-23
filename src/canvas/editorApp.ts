/**
 * `rex-wf canvas --edit <workflow>`: interactive flowchart authoring in a Rex pane (M3a cells tier,
 * M6 mouse-discoverable). Edits `.rex-wf/workflows/<name>.json` live (autosaved, two-way synced);
 * never a run's frozen copy.
 *
 * Screen (M6): a toolbar on row 0 (buttons are key events), a toolbox on the left (drag a node type
 * onto the canvas), the graph, the inspector (inspect mode), then the rule, info line and key bar.
 * Mouse: click a `+` to insert there, an edge's label for its settings; drag a node up or down to
 * reorder its branch (an unconnected one onto a line inserts it; in a hand-placed layout a drag moves
 * the box); drag a `├─●` handle onto a node to connect; drag empty space to pan; double-click a node
 * to inspect it; `[k]` tokens in boxes and on the bar are clickable.
 * Keys: a add · i insert after · b branch · J/K reorder · d delete · e/Enter inspect · c connect · x edges · L auto-layout · 0 fit · t toolbox ·
 * u undo · U redo · V validate · R run · s save · q quit · ? help.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Diagnostic, ValidateOptions } from '../schema/validate.ts';
import { edgeId, parseEdgeFrom } from '../schema/workflow.ts';
import { type AgentDefinition, type AgentDefinitionInput, type AgentRef, PROVIDERS, type Provider, agentRefName, resolveAgent } from '../schema/agents.ts';
import { RexClient } from '../engine/rexClient.ts';
import { recheckPane } from '../engine/panes.ts';
import type { ProviderProbe } from '../engine/providers/detect.ts';
import { launcherArgv, runEnv } from '../cli/launch.ts';
import { type LaunchPreview, buildPreview, previewArgs } from '../cli/preview.ts';
import { Screen, fit, fitTail, textWidth, wrap } from './buffer.ts';
import { blockingErrors, diagnosticLine, firstError, previewLines, slotsToPick } from './launchBox.ts';
import { type BoxScroll, boxScrollKey, boxScrollWheel, drawBox, newBoxScroll } from './widgets.ts';
import { DEFAULT_MAX_TRAVERSALS, type RawNode, WorkflowDoc } from './editor.ts';
import { isTemplated } from '../schema/references.ts';
import { RefPicker, type RefPick, RefPlacer, insertRef } from './refPicker.ts';
import { type Field, agentSetting, fieldValue, formatValue, inspectorFields, overrides, parseFieldInput } from './inspector.ts';
import { type AgentEntry, agentEntries, installedAgents, projectAgents, readProjectAgent, saveProjectAgent } from './agentLibrary.ts';
import { AgentPicker, type AgentPick } from './agentPicker.ts';
import { AgentForm, type AgentFormResult } from './agentForm.ts';
import { PRESETS, type Preset, presetOf } from './presets.ts';
import { PX_PER_COL, PX_PER_ROW } from './autoLayout.ts';
import { type EndOutcome, type GraphNode, type GraphViewModel, graphEdges, workflowEdgeId } from './graphModel.ts';
import { type Palette, type Scene, type ViewState, buildScene, clampView, drawGraph, fitScene, hitTest, labelAt, labelledRoutes, neighbour, palette } from './renderer.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';
import { type SaveStatus, drawChrome, editorLayout, hitChrome, hotspotAt, scanHotspots, shortHead } from './chrome.ts';
import { GestureTracker } from './gesture.ts';
import { type ConnectCheck, type EditorLayout, type GestureEvent, type Handle, type Hotspot, type Rect, type Slot, TOOL_KEYS, type Target, type ToolAction, WHEEL_ROWS, targetKey } from './interaction.ts';
import { boxSize } from './layout.ts';
import { type EdgeIndex, NO_INSERT, SHARED_LABEL, drawDropBar, drawEdgeHighlight, drawGhost, drawHandles, drawRubberBand, drawSlots, drawTargetMark, edgeAt, edgeIndex, handleAt, handlesOf, rubberBand, slotAt, slotsOf } from './overlay.ts';
import { cellToPx, clampPan, doubleClickMs, dropOrigin, fitView, freeCell, inRect, makeRoom, screenView, toScene, toScreen } from './viewport.ts';

type MenuItem = { label: string; run: () => Promise<void> | void };

type Mode =
  | { kind: 'normal' }
  | { kind: 'help' }
  /** `from`: the first item shown, in a menu of more than ten (see `menuRows`). */
  | { kind: 'menu'; title: string; items: MenuItem[]; from?: number }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> | void }
  | { kind: 'confirm'; text: string; run: () => void }
  | { kind: 'inspect'; node: string; field: number }
  | { kind: 'target'; from: string; port: string; cursor: string | null }
  | { kind: 'conflict' }
  | { kind: 'panes'; picker: PanePicker; done: (r: PickResult) => Promise<void> | void }
  | { kind: 'agents'; picker: AgentPicker; done: (r: Exclude<AgentPick, null>) => void }
  /** A variable for the field `f` of `node`: pick it, then place it (`placer`) in `text`, the field as it was. */
  | { kind: 'refs'; picker: RefPicker; node: string; f: Field; text: string; placer: RefPlacer | null }
  /** `save` throws to keep the form open (its message shows there). */
  | { kind: 'agentForm'; form: AgentForm; save: (name: string, def: AgentDefinitionInput) => void; back: () => void }
  /** `scroll`: the confirmation's position when it does not fit (↑↓ PgUp PgDn, the wheel). */
  | { kind: 'launch'; l: Launch; scroll: BoxScroll }
  /** `R` waiting on a preview or pane check: keys do not reach the document; Esc cancels unless `locked`. */
  | { kind: 'busy'; text: string; locked?: boolean };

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
  | { kind: 'order'; node: string; iso: boolean; col: string[]; to: number | null; over: string | null; beside: string | null; reason: string | null; x: number; y: number }
  | { kind: 'move'; node: string; offX: number; offY: number; moved: boolean; iso: boolean; base: EdgeIndex; over: string | null; reason: string | null; x: number; y: number; before: string }
  | { kind: 'link'; from: string; port: string | null; ax: number; ay: number; x: number; y: number; to: string | null; check: ConnectCheck | null }
  | { kind: 'create'; preset: Preset; x: number; y: number; inGraph: boolean; over: string | null; beside: string | null; reason: string | null }
  | { kind: 'pan'; x0: number; y0: number; ox0: number; oy0: number; panned0: boolean; followed0: string | null };

/** Why nothing goes into a line whose label was dropped on, when that label names several. */
const SHARED_REASON = 'that name is on several lines: drop on the line itself';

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

/** Loop bound typed into a prompt: a whole number ≥ 1 (the schema's positive integer). */
export function parseMaxTraversals(t: string): number {
  const s = t.trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new Error('max traversals: a whole number ≥ 1');
  return Number(s);
}

export class EditorApp {
  private readonly term = new Term();
  private readonly scr = new Screen(80, 24);
  private readonly rex = new RexClient();
  private readonly pixels = new PixelTier();
  private readonly doc: WorkflowDoc;
  private readonly o: EditorOptions;
  private scene: Scene | null = null;
  private sceneCols = 0;
  private graph: GraphViewModel | null = null;
  private view: ViewState = { ox: 0, oy: 0, selected: null };
  private mode: Mode = { kind: 'normal' };
  /** Bumped by Esc on a busy `R` step: whatever that step was waiting for is then dropped. */
  private launchSeq = 0;
  private drag: Drag | null = null;
  private message: { text: string; error: boolean; at: number } | null = null;
  private p: Palette = palette(true);
  private closed = false;
  private resolveClosed!: () => void;
  private readonly closedP = new Promise<void>((r) => (this.resolveClosed = r));
  private saveTimer: NodeJS.Timeout | null = null;
  private conflict = false;
  /** Toolbox preference (`t`, the « / » row); the layout may still collapse or hide it. */
  private toolboxPref: 'auto' | 'open' | 'collapsed' = 'auto';
  /** The mouse moved the view: it stays put (clampPan) until the selection changes another way. */
  private panned = false;
  /** The selection the view last followed; a selection change made any other way re-follows it. */
  private followed: string | null = null;
  /** Hit-test state from the last frame: clickable `[k]` tokens and the open box's rect. */
  private hotspots: Hotspot[] = [];
  private overlayRect: Rect | null = null;
  /** The header when it is drawn on the rule row (no room in the toolbar); clickable while it shows a CONFLICT. */
  private ruleHead: Rect | null = null;
  /** The scene's `+` slots, found once per scene. */
  private slotCache: { scene: Scene; slots: Slot[] } | null = null;
  /** First inspector field shown (a long form scrolls in a short pane). */
  private inspTop = 0;
  /** Where the key bar's own `[k]` hints are (never the text around them, which may be the user's). */
  private barKeys: Rect | null = null;
  /** The press being held (toolbar button drawn pressed, toolbox item highlighted). */
  private pressTarget: Target | null = null;
  /** Validation state for the Validate button's colour. */
  private valid: 'ok' | 'warn' | 'error' = 'ok';
  private readonly tracker: GestureTracker<Target>;
  private readonly now: () => number;
  private readonly dblMs: number;
  /** The last press: where and when (for telling a double-click's second half). */
  private press: { x: number; y: number; at: number } | null = null;
  /** Fields open in `$EDITOR` (`node.field`): what is saved there replaces the field, so nothing else edits it. */
  private readonly inEditor = new Set<unknown>();
  /** The last variable inserted: the next one into the same text starts after it. */
  private lastRef: { at: string; text: string; pos: number } | null = null;
  /**
   * A click on the selected inspector row just edited it: the second click of a double-click there
   * must not edit again (it would toggle a bool back, or land on the menu the first click opened).
   */
  private rowEdit: { x: number; y: number; at: number } | null = null;
  /**
   * The last `[k]` hotspot click and the dialog it was made in. When that click replaced the dialog
   * (a menu row opening a submenu, Enter on the task prompt opening the launch box), the second click
   * of the same double-click must not press whatever control the new dialog has under the pointer.
   */
  private hotClick: { x: number; y: number; at: number; mode: Mode } | null = null;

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
      this.term.enter();
      const theme = await this.term.probeTheme();
      this.p = palette(isDark(theme.bg));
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

  /** Focus-out ends a mouse gesture (its release may never come); focus-in redraws in the theme of now. */
  private async onFocus(inFocus: boolean): Promise<void> {
    if (!inFocus) return this.abortGesture();
    const t = await this.term.probeTheme(250);
    if (this.closed) return;
    if (t.bg) {
      this.p = palette(isDark(t.bg));
      this.pixels.setTheme({ ...t, dark: isDark(t.bg) });
    }
    this.pixels.invalidate(); // a tab switch or reconnect may have dropped the images (M0-10)
    this.scr.resize(this.term.cols, this.term.rows);
    this.render();
  }

  /** A key as if typed: toolbar buttons and `[k]` hotspots go through here too. */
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
    if (k === 'normal' || k === 'help' || k === 'inspect') this.mode = { kind: 'conflict' };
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
    this.valid = diags.some((d) => d.level === 'error') ? 'error' : diags.length ? 'warn' : 'ok';
    this.graph = this.graphOfDoc();
    this.sceneCols = this.graphCols(this.layout());
    this.scene = buildScene(this.graph, { cols: this.sceneCols });
    if (this.view.selected && !this.doc.node(this.view.selected)) this.view.selected = this.doc.json.nodes[0]?.id ?? null;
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
          badge: diagnostics[0] ? { icon: '✗', text: diagnostics[0].message, tone: 'error' } : lost ? { icon: '·', text: 'not reached', short: 'no path', tone: 'dim' } : null,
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
    return this.graph && { ...this.graph, selection: this.view.selected };
  }

  private subtitle(n: RawNode): string {
    switch (n.type) {
      case 'agent':
        return `${n.agent ? agentRefName(n.agent as AgentRef) : 'no agent'}${n.target === 'attach' ? ' (attach)' : ''}`;
      case 'shell':
        return `$ ${String(n.cmd ?? '').split('\n')[0]}`;
      case 'gate':
        return `${Array.isArray(n.choices) ? n.choices.length : 2} choices`;
      case 'join':
        return String(n.mode ?? 'all');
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

  private saveStatus(): SaveStatus {
    return this.conflict ? 'conflict' : this.doc.dirty ? 'saving' : 'saved';
  }

  private head(): string {
    const st = this.saveStatus();
    return ` ${this.doc.json.name} · editing ${path.basename(this.o.file)}${st === 'conflict' ? ' · CONFLICT (s to resolve)' : st === 'saving' ? ' · saving…' : ' · saved'} `;
  }

  /** The screen partition for the current size, mode and toolbox preference (DESIGN-M6 §2.2). */
  private layout(): EditorLayout {
    return editorLayout(this.scr.cols, this.scr.rows, { toolbox: this.toolboxPref, inspector: this.mode.kind === 'inspect', head: this.head(), status: this.saveStatus() });
  }

  /** Columns that pick the layout density: the inspector does not count, so opening it moves nothing. */
  private graphCols(L: EditorLayout): number {
    return L.graph.w + (L.inspector?.w ?? 0);
  }

  /** Mouse graph targets (handles, nodes, the canvas, chrome) are live only in these modes. */
  private live(): boolean {
    return this.mode.kind === 'normal' || this.mode.kind === 'inspect';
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
    if (graph && this.scene) {
      const cols = this.graphCols(L);
      if (this.sceneCols !== cols && !d) {
        this.scene = fitScene(graph, this.scene, cols);
        this.sceneCols = cols;
      }
      const scene = this.scene;
      // Follow rule: the view tracks the selection until the mouse pans; a selection change made any
      // other way (keys, undo, an add) makes it follow again.
      if (this.view.selected !== this.followed) {
        this.panned = false;
        this.followed = this.view.selected;
      }
      if (this.panned) clampPan(this.view, scene, g);
      else clampView(this.view, scene, g.w, g.h);
      // The graph rect starts at (g.x, g.y): drawing with a shifted view puts it there; the chrome
      // painted afterwards covers any spill.
      const sv = screenView(this.view, g);
      drawGraph(scr, graph, scene, sv, p, g.y + g.h, { pixels: this.pixels.on, glyphEdges: this.pixels.glyphEdges(scene) });
      if (live && (!d || d.kind === 'create' || (d.kind === 'order' && d.iso))) drawSlots(scr, p, this.slotsNow(), sv, g, (s) => this.slotTouches(s, this.view.selected));
      if (live) drawHandles(scr, p, this.handlesNow(), sv, g, { pixels: this.pixels.on, selected: this.view.selected, scene });
      if (d?.kind === 'link') {
        const ok = !d.check || d.check.ok;
        drawRubberBand(scr, p, rubberBand({ x: d.ax, y: d.ay }, { x: d.x, y: d.y }), g, ok, { scene, sv });
        if (d.to) drawTargetMark(scr, p, scene, sv, g, d.to, ok);
      } else if (d?.kind === 'create' && d.inGraph) {
        if (d.over) drawEdgeHighlight(scr, p, scene, sv, g, d.over, { x: d.x, y: d.y });
        if (d.beside) drawDropBar(scr, p, scene, sv, g, { after: d.beside });
        const at = this.dropAt(d);
        drawGhost(scr, p, d.preset.type, d.preset.base, toScreen(this.view, g, at.x, at.y), g, !d.reason);
      } else if ((d?.kind === 'move' || d?.kind === 'order') && d.over) drawEdgeHighlight(scr, p, scene, sv, g, d.over, { x: d.x, y: d.y });
      else if (d?.kind === 'order' && d.beside) drawDropBar(scr, p, scene, sv, g, { after: d.beside });
      else if (d?.kind === 'order' && d.to !== null) {
        const others = d.col.filter((id) => id !== d.node);
        drawDropBar(scr, p, scene, sv, g, d.to < others.length ? { before: others[d.to]! } : { after: others.at(-1)! });
      }
      if (this.mode.kind === 'target' && this.mode.cursor) drawTargetMark(scr, p, scene, sv, g, this.mode.cursor, true);
    }
    const pt = this.pressTarget;
    drawChrome(scr, p, L, {
      enabled: live,
      canUndo: this.doc.canUndo,
      canRedo: this.doc.canRedo,
      valid: this.valid,
      pressed: pt?.kind === 'button' ? pt.action : null,
      activeTool: d?.kind === 'create' ? d.preset.id : pt?.kind === 'tool' ? pt.preset : null,
      headColor: this.conflict ? p.needs : p.accent,
    });
    if (graph && this.scene) this.drawInfo(L.ruleRow);
    this.drawRuleHead(L);
    if (this.mode.kind === 'inspect' && L.inspector) this.drawInspector(this.mode, L.inspector);
    this.drawBar(L.barRow);
    let over: Rect | null = null;
    /** The part of the open box whose `[k]` tokens are keys (the whole box unless set). */
    let keysIn: Rect | null = null;
    if (this.mode.kind === 'help') over = this.box(HELP);
    if (this.mode.kind === 'menu') over = this.box([this.mode.title, '', ...this.menuRows(this.mode).map((r) => `[${r.digit}] ${r.item.label}`), '', 'Esc to cancel']);
    if (this.mode.kind === 'panes' || this.mode.kind === 'agents') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'refs') (this.mode.placer ?? this.mode.picker).draw(scr, p);
    if (this.mode.kind === 'agentForm') this.mode.form.draw(scr, p);
    if (this.mode.kind === 'busy') over = drawBox(scr, p, [this.mode.text, '', this.mode.locked ? '' : 'Esc cancel'], { wrap: true })?.box ?? null;
    if (this.mode.kind === 'launch') {
      const l = this.mode.l;
      const lines = [`Run ${this.doc.json.name}?`, '', ...previewLines(l.preview, l.labels), `Task: ${l.task || '(empty)'}`, '', LAUNCH_KEYS];
      // It shows the user's task, pane labels and commands: only the key hints it draws are keys.
      const b = drawBox(scr, p, lines, { wrap: true, keepLast: true, scroll: this.mode.scroll });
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
    this.hotspots = [...(over ? scanHotspots(scr, keysIn ?? over, { menuRows: this.mode.kind === 'menu' }) : []), ...(this.barKeys ? scanHotspots(scr, this.barKeys) : [])];
    // Sprites are cropped to the graph rect: never under the toolbar, toolbox or inspector panel.
    const spr = this.pixels.frame(graph, this.scene, this.view, p, { cols: g.w, rows: g.h, left: g.x, top: g.y }, this.overlayOpen());
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
  }

  private overlayOpen(): boolean {
    const k = this.mode.kind;
    return k === 'help' || k === 'menu' || k === 'conflict' || k === 'panes' || k === 'agents' || k === 'refs' || k === 'agentForm' || k === 'launch' || k === 'busy';
  }

  /** Output handles of the current scene (scene cells). */
  private handlesNow(): Handle[] {
    return this.scene ? handlesOf(this.scene, (id) => this.doc.ports(id)) : [];
  }

  /** The `+` slots of the current scene: every forward line, and (structured) under each set of branches. */
  private slotsNow(): Slot[] {
    const scene = this.scene;
    if (!scene) return [];
    if (this.slotCache?.scene !== scene) {
      const last = new Map<string, string>();
      if (!this.doc.manualLayout)
        for (const b of scene.boxes.values()) {
          const plan = this.doc.branchPlan(b.id);
          const cur = plan && last.get(plan.from);
          if (plan && (!cur || scene.boxes.get(cur)!.y < b.y)) last.set(plan.from, b.id);
        }
      this.slotCache = { scene, slots: slotsOf(scene, [...last.values()]) };
    }
    return this.slotCache.slots;
  }

  private slotTouches(s: Slot, id: string | null): boolean {
    if (!id) return false;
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

  /**
   * When the toolbar has no room for the header (or there is no toolbar), it goes on the rule row:
   * the name, the save state and above all a CONFLICT (autosave paused) are always on screen.
   */
  private drawRuleHead(L: EditorLayout): void {
    this.ruleHead = null;
    if (L.header) return;
    const scr = this.scr;
    const head = this.head();
    const text = fit(textWidth(head) <= scr.cols - 4 ? head : shortHead(this.saveStatus()), Math.max(0, scr.cols - 4));
    const w = textWidth(text);
    if (!w) return;
    const x = Math.max(1, scr.cols - w - 2);
    scr.text(x, L.ruleRow, text, { fg: this.conflict ? this.p.needs : this.p.accent, bold: true });
    this.ruleHead = { x, y: L.ruleRow, w, h: 1 };
  }

  private drawInfo(row: number): void {
    const scr = this.scr;
    const p = this.p;
    scr.fill(0, row, scr.cols, 1, '─', { fg: p.dim });
    const n = this.view.selected ? this.doc.node(this.view.selected) : null;
    if (!n) return;
    let x = scr.text(1, row + 1, ` ${n.label ?? n.id} `, { bold: true });
    x = scr.text(x, row + 1, `${n.type}  ports: ${this.doc.ports(n.id).join(', ') || '—'}`, { fg: p.dim });
    const diags = this.doc.diagnosticsByTarget().get(n.id) ?? [];
    if (diags.length) scr.text(x + 2, row + 1, fit(`${diags[0]!.level}: ${diags[0]!.message}`, scr.cols - x - 3), { fg: diags[0]!.level === 'error' ? p.error : p.quiet });
  }

  private drawInspector(m: { node: string; field: number }, r: Rect): void {
    const scr = this.scr;
    const p = this.p;
    const n = this.doc.node(m.node);
    if (!n) return;
    const x0 = r.x;
    const W = r.w;
    const h = r.h;
    scr.fill(x0, 0, W, h, ' ', { bg: p.barBg });
    for (let y = 0; y < h; y++) scr.put(x0, y, '│', { fg: p.accent, bg: p.barBg });
    scr.text(x0 + 2, 0, fit(`Inspect ${n.id} (${n.type})`, W - 3), { bold: true, fg: p.accent, bg: p.barBg });
    const agent = this.doc.agentOf(n.id);
    const fields = inspectorFields(n, agent);
    const rows = Math.max(1, h - 2);
    this.inspTop = Math.max(0, Math.min(fields.length - rows, m.field, Math.max(this.inspTop, m.field - rows + 1)));
    fields.forEach((f, i) => {
      const y = 2 + i - this.inspTop;
      if (y < 2 || y >= h) return;
      const sel = i === m.field;
      const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg };
      scr.fill(x0 + 1, y, W - 1, 1, ' ', st);
      scr.text(x0 + 2, y, fit(f.label, 15), { ...st, fg: p.dim });
      const v = formatValue(n, f, agent);
      const own = overrides(n, f);
      scr.text(x0 + 18, y, fit(own ? `${v}  (this node)` : v, W - 19), { ...st, fg: fieldValue(n, f, agent) === undefined ? p.dim : own ? p.accent : p.fg, bold: sel });
    });
    if (this.inspTop > 0) scr.put(x0 + W - 1, 2, '↑', { bg: p.barBg, fg: p.dim });
    if (this.inspTop + rows < fields.length) scr.put(x0 + W - 1, h - 1, '↓', { bg: p.barBg, fg: p.dim });
    const tail = 2 + fields.length + 1;
    if (tail < h) scr.text(x0 + 2, tail, fit('↑↓ field · Enter edit · v variable · Esc close', W - 3), { fg: p.dim, bg: p.barBg });
  }

  private drawBar(y: number): void {
    const scr = this.scr;
    const p = this.p;
    const bar = { bg: p.barBg };
    scr.fill(0, y, scr.cols, 1, ' ', bar);
    this.barKeys = null;
    const m = this.mode;
    const width = scr.cols - 2;
    let text = BAR_HINT;
    /** The fixed `[k] …` tail of `text` (its keys are clickable; what comes before may be the user's). */
    let keys = '';
    let style = { ...bar, fg: p.dim } as { bg: string; fg: string | null; bold?: boolean };
    const hint = this.live() && !this.message ? this.dragHint() : null;
    if (m.kind === 'input') {
      const head = `${m.title}: `;
      keys = '[Enter] ok  [Esc] cancel';
      const tail = `█   ${keys}`;
      text = head + fitTail(m.buf, width - textWidth(head) - textWidth(tail)) + tail;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'confirm') {
      keys = '[y] yes   [n/Esc] no';
      text = `${m.text}   ${keys}`;
      style = { ...bar, fg: p.needs, bold: true };
    } else if (m.kind === 'target') {
      text = `Connect ${m.from}.${m.port} → ${m.cursor ?? '?'}   arrows/Tab pick target · Enter connect · Esc cancel`;
      style = { ...bar, fg: p.gate, bold: true };
    } else if (m.kind === 'panes' || m.kind === 'agents' || m.kind === 'refs') {
      text = m.picker.title;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'busy') {
      text = m.locked ? m.text : `${m.text}  ·  Esc cancel`;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'launch' && !this.message) {
      keys = '[Enter/S] start   [Esc] cancel';
      text = `Run ${this.doc.json.name}: ${keys}`;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (this.message) {
      text = this.message.text;
      style = { ...bar, fg: this.message.error ? p.needs : p.ok, bold: true };
    } else if (m.kind === 'inspect') {
      const n = this.doc.node(m.node);
      const f = n && this.fieldsOf(n)[m.field];
      text = keys = `[Enter] edit${n && f && isTemplated(n.type, f.key) ? '  [v] insert a variable' : ''}  [Esc] close`;
    } else if (hint) {
      text = hint.text;
      style = { ...bar, fg: hint.fg, bold: true };
    } else if (textWidth(text) > width) {
      // Too narrow for every hint: the middle goes, `q quit  ? help` always stays.
      text = fit(BAR_HINT.slice(0, -BAR_TAIL.length), Math.max(0, width - textWidth(BAR_TAIL))) + BAR_TAIL;
    }
    const shown = fit(text, width);
    scr.text(1, y, shown, style);
    if (keys) {
      // The keys' columns that show (a cut bar ends in fit's '…'): each `[k]` there whose token is
      // whole stays clickable, even when a later one is cut off.
      const at = textWidth(text) - textWidth(keys);
      const end = shown === text ? textWidth(shown) : textWidth(shown) - 1;
      if (end > at) this.barKeys = { x: 1 + at, y, w: end - at, h: 1 };
    }
  }

  /** The bar text while a mouse drag runs (no flash message showing). */
  private dragHint(): { text: string; fg: string } | null {
    const d = this.drag;
    const p = this.p;
    if (!d) return null;
    if (d.kind === 'link') {
      if (d.check && !d.check.ok) return { text: `${d.check.reason} · Esc cancels`, fg: p.needs };
      return { text: `Connect ${d.port ? `${d.from}.${d.port}` : d.from} → ${d.to ?? '?'} · release on a node · Esc cancels`, fg: p.gate };
    }
    if (d.kind === 'create') {
      if (d.reason) return { text: `Add ${d.preset.label}: not here (${d.reason}); release adds it unconnected · Esc cancels`, fg: p.needs };
      const e = d.over ? this.doc.edge(d.over) : null;
      if (e) return { text: `Add ${d.preset.label}: release to insert it into ${e.from} → ${e.to} · Esc cancels`, fg: p.gate };
      if (d.beside) return { text: `Add ${d.preset.label}: release to run it in parallel with ${d.beside} · Esc cancels`, fg: p.gate };
      return { text: `Add ${d.preset.label}: release on the canvas (onto a line to insert) · Esc cancels`, fg: p.accent };
    }
    if ((d.kind === 'order' || d.kind === 'move') && d.reason) return { text: `${d.node}: not here (${d.reason}) · Esc cancels`, fg: p.needs };
    if (d.kind === 'order') {
      const e = d.over ? this.doc.edge(d.over) : null;
      if (e) return { text: `release to insert ${d.node} into ${e.from} → ${e.to} · Esc cancels`, fg: p.gate };
      if (d.beside) return { text: `release to run ${d.node} in parallel with ${d.beside} · Esc cancels`, fg: p.gate };
      const others = d.col.filter((id) => id !== d.node);
      if (d.to !== null) return { text: `release to put ${d.node} ${d.to < others.length ? `above ${others[d.to]}` : `below ${others.at(-1)}`} · Esc cancels`, fg: p.gate };
      return { text: `${d.node}: ${others.length ? 'drag up or down to reorder its branch' : d.iso ? 'drag onto a line to insert it' : 'the layout places it'} · Esc cancels`, fg: p.dim };
    }
    if (d.kind === 'move') {
      const e = d.over ? this.doc.edge(d.over) : null;
      return e ? { text: `release to insert ${d.node} into ${e.from} → ${e.to} · Esc cancels`, fg: p.gate } : null;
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
    const st = { bg: this.p.barBg, fg: this.p.fg };
    scr.fill(x, y, w, h, ' ', st);
    scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', { ...st, fg: this.p.accent });
    scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', { ...st, fg: this.p.accent });
    for (let i = 1; i < h - 1; i++) {
      scr.put(x, y + i, '│', { ...st, fg: this.p.accent });
      scr.put(x + w - 1, y + i, '│', { ...st, fg: this.p.accent });
      scr.text(x + 2, y + i, fit(body[i - 1] ?? '', w - 4), st);
    }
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
    if (this.mode.kind === 'refs' && !this.mode.placer) return this.mode.picker.paste(text), this.render();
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
    if (this.mode.kind === 'agents' || this.mode.kind === 'refs' || this.mode.kind === 'agentForm') {
      if (this.tracker.active !== null || this.drag) this.abortGesture(false);
      if (this.mode.kind === 'agents') this.onAgentPick(this.mode, this.mode.picker.mouse(m));
      else if (this.mode.kind === 'refs') {
        if (this.mode.placer) this.mode.placer.mouse(m);
        else this.onRefPick(this.mode, this.mode.picker.mouse(m));
      } else this.onAgentForm(this.mode, this.mode.form.mouse(m));
      return this.render();
    }
    if (m.wheel) {
      if (this.mode.kind === 'launch') {
        boxScrollWheel(this.mode.scroll, m.wheel);
        return this.render();
      }
      // The wheel pans the graph vertically (a mouse pan: the view stops following the selection).
      // Not during a drag: its target, insertion line and band were found for the view it shows.
      if (this.live() && this.scene && !this.drag && inRect(this.layout().graph, m.x, m.y)) {
        this.view.oy += m.wheel * WHEEL_ROWS;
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
      return h ? { kind: 'hotspot', key: h.key } : null;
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
      case 'refs':
      case 'agentForm':
        return { kind: 'inert' };
      case 'inspect': {
        const h = hot();
        if (h) return h;
        break;
      }
      case 'target': {
        const L = this.layout();
        const id = this.scene && inRect(L.graph, x, y) ? hitTest(this.scene, screenView(this.view, L.graph), x, y) : null;
        return id ? { kind: 'node', node: id } : { kind: 'outside' };
      }
      default:
        break;
    }
    const L = this.layout();
    // The inspector panel is drawn over everything else: in a narrow pane it covers the toolbox.
    if (m.kind === 'inspect' && L.inspector && inRect(L.inspector, x, y)) {
      const n = this.doc.node(m.node);
      const i = y - L.inspector.y - 2 + this.inspTop;
      return n && y >= L.inspector.y + 2 && i < this.fieldsOf(n).length && y < L.inspector.y + L.inspector.h ? { kind: 'inspectorRow', field: i } : { kind: 'inert' };
    }
    const c = hitChrome(L, x, y);
    if (c) return c;
    if (this.conflict && inRect(this.ruleHead, x, y)) return { kind: 'header' };
    const g = L.graph;
    if (!this.scene || !inRect(g, x, y)) return { kind: 'inert' };
    const s = toScene(this.view, g, x, y);
    const named = labelAt(this.scene, s.x, s.y);
    if (named) return { kind: 'edgeLabel', edges: [...new Set(labelledRoutes(this.scene, named).map((r) => workflowEdgeId(r.edge.id)))] };
    const slot = slotAt(this.slotsNow(), s.x, s.y);
    if (slot) return { kind: 'slot', slot };
    const h = handleAt(this.handlesNow(), s.x, s.y);
    if (h) return { kind: 'handle', node: h.node, port: h.port };
    const id = hitTest(this.scene, screenView(this.view, g), x, y);
    if (!id) {
      const near = slotAt(this.slotsNow(), s.x, s.y, true);
      return near ? { kind: 'slot', slot: near } : { kind: 'canvas' };
    }
    const b = this.scene.boxes.get(id)!;
    // Legacy rule: a press on the right border (off a handle row) links, the port asked on drop.
    if (s.x === b.x + b.w - 1 && this.doc.ports(id).length) return { kind: 'handle', node: id, port: null };
    return { kind: 'node', node: id };
  }

  private onGesture(e: GestureEvent<Target>): void {
    if (e.kind === 'dragAbort') return this.endAbort();
    if (e.kind === 'dragCancel') return;
    const graph = (t: Target) => t.kind === 'handle' || t.kind === 'node' || t.kind === 'canvas' || t.kind === 'slot' || t.kind === 'edgeLabel';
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
        return this.onClick(e.t, e.x, e.y, e.count);
    }
  }

  private onPress(t: Target): void {
    this.pressTarget = t;
    if ((t.kind === 'node' || t.kind === 'handle') && this.live()) this.selectByMouse(t.node);
  }

  /**
   * A selection made by the mouse: the view does not jump to it (it stays put, as after a pan, until
   * the selection changes another way), so a box pressed near the edge stays under the pointer while
   * it is dragged. The inspector follows it.
   */
  private selectByMouse(id: string): void {
    this.view.selected = id;
    this.followed = id;
    this.panned = true;
    if (this.mode.kind === 'inspect' && this.mode.node !== id) this.mode = { kind: 'inspect', node: id, field: 0 };
  }

  /** Unconnected, and not start/end: such a node may be dropped onto a line (DESIGN-M6 §5.2). */
  private isolated(id: string): boolean {
    const n = this.doc.node(id);
    if (!n || n.type === 'start' || n.type === 'end') return false;
    return !this.doc.json.edges.some((e) => parseEdgeFrom(e.from).node === id || e.to === id || e.on_exhausted === id);
  }

  private startDrag(t: Target, x0: number, y0: number): void {
    const scene = this.scene;
    if (!scene || !this.live()) return;
    const g = this.layout().graph;
    if (t.kind === 'edgeLabel') {
      // A label may lie over its line's handle.
      const s = toScene(this.view, g, x0, y0);
      const h = handleAt(this.handlesNow(), s.x, s.y);
      if (h) t = { kind: 'handle', node: h.node, port: h.port };
    }
    if (t.kind === 'tool') this.drag = { kind: 'create', preset: presetOf(t.preset), x: x0, y: y0, inGraph: false, over: null, beside: null, reason: null };
    else if (t.kind === 'handle') {
      const h = t.port === null ? null : this.handlesNow().find((q) => q.node === t.node && q.port === t.port);
      const a = h ? toScreen(this.view, g, h.x + (h.connected ? 0 : this.pixels.on ? 1 : 2), h.y) : { x: x0, y: y0 };
      this.drag = { kind: 'link', from: t.node, port: t.port, ax: a.x, ay: a.y, x: x0, y: y0, to: null, check: null };
    } else if (t.kind === 'node') {
      const b = scene.boxes.get(t.node);
      if (!b) return;
      if (!this.doc.manualLayout) {
        this.drag = { kind: 'order', node: t.node, iso: this.isolated(t.node), col: this.rankOf(t.node), to: null, over: null, beside: null, reason: null, x: x0, y: y0 };
        return;
      }
      const s = toScreen(this.view, g, b.x, b.y);
      this.drag = { kind: 'move', node: t.node, offX: x0 - s.x, offY: y0 - s.y, moved: false, iso: this.isolated(t.node), base: edgeIndex(scene), over: null, reason: null, x: x0, y: y0, before: this.doc.text() };
    } else if (t.kind === 'canvas' || t.kind === 'slot' || t.kind === 'edgeLabel') this.startPan(x0, y0);
  }

  /** The nodes `id` can change places with, itself included, top to bottom: its column's, on its side of the expected way ([] for a node not wired in yet). */
  private rankOf(id: string): string[] {
    const { rank, side } = this.scene ?? {};
    const r = rank?.get(id);
    if (!rank || r === undefined) return [];
    return [...rank].filter(([n, q]) => q === r && side?.has(n) === side?.has(id)).map(([n]) => n).sort((a, b) => this.scene!.boxes.get(a)!.y - this.scene!.boxes.get(b)!.y);
  }

  private startPan(x0: number, y0: number): void {
    this.drag = { kind: 'pan', x0, y0, ox0: this.view.ox, oy0: this.view.oy, panned0: this.panned, followed0: this.followed };
  }

  private panTo(x: number, y: number): void {
    const d = this.drag;
    if (d?.kind !== 'pan') return;
    this.view.ox = d.ox0 - (x - d.x0);
    this.view.oy = d.oy0 - (y - d.y0);
    this.panned = true;
    this.followed = this.view.selected;
  }

  /** Scene positions (px) of every box. */
  private scenePositions(): Map<string, { x: number; y: number }> {
    return new Map([...(this.scene?.boxes.values() ?? [])].map((b) => [b.id, { x: b.x * PX_PER_COL, y: b.y * PX_PER_ROW }]));
  }

  /** The pointer moved to screen cell (x, y) during the current drag. */
  private dragTo(x: number, y: number): void {
    const d = this.drag;
    const scene = this.scene;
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
      const at = others.filter((id) => {
        const b = scene.boxes.get(id)!;
        return b.y + b.h / 2 <= c.y;
      }).length;
      d.to = inGraph && others.length && at !== d.col.indexOf(d.node) ? at : null;
    } else {
      const id = d.node;
      const px = cellToPx(toScene(this.view, g, x - d.offX, y - d.offY));
      this.doc.moveNode(id, px.x, px.y);
      d.moved = true;
      this.rebuild();
      // Only over the visible graph: a line hidden behind the toolbox or the inspector is no target.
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
      // A toolbar button acts only when released on itself.
      const h = this.hitAt(x, y);
      if (t.kind === 'button' && h.kind === 'button' && h.action === t.action) this.pressButton(t.action);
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
    const want = dropOrigin(toScene(this.view, this.layout().graph, d.x, d.y), size, !!d.over);
    return d.over ? want : freeCell(this.scene?.boxes.values() ?? [], want, size);
  }

  /**
   * Inside a transaction, for a box the mouse adds to a manual layout at scene cell `at` (its
   * top-left): `at` in ui pixels. Left of / above scene cell 1 (the margin Fit leaves), every box moves right / down
   * by the shortfall instead; `shift` gets it, for the view to follow (followShift) so the box lands
   * where it was dropped and nothing else on screen moves.
   */
  private pinForAdd(at: { x: number; y: number }, shift: { x: number; y: number }): { x: number; y: number } {
    shift.x = Math.max(0, 1 - at.x);
    shift.y = Math.max(0, 1 - at.y);
    if (shift.x || shift.y) for (const [id, q] of this.scenePositions()) this.doc.moveNode(id, q.x + shift.x * PX_PER_COL, q.y + shift.y * PX_PER_ROW);
    return cellToPx({ x: at.x + shift.x, y: at.y + shift.y });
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
      const id = this.doc.addPreset(preset, this.pinForAdd(at, shift));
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
    this.inspectNew(id);
    this.changed();
    this.reveal(id);
  }

  /** A structured edit moves boxes: let the view follow the selection when it went out of sight. */
  private reveal(id: string): void {
    const b = this.scene?.boxes.get(id);
    if (!b || this.doc.manualLayout) return;
    const g = this.layout().graph;
    const a = toScreen(this.view, g, b.x, b.y);
    if (!inRect(g, a.x, a.y) || !inRect(g, a.x + b.w - 1, a.y + b.h - 1)) this.followed = null;
  }

  /** What a preset still needs to know: which agent, or which open pane. */
  private ask(preset: Preset, id: string): void {
    const n = this.doc.node(id);
    if (!n || !preset.ask) return;
    const was = this.mode;
    const back = () => void (this.mode = was);
    if (preset.ask === 'agent') return this.agentPicker(n, back);
    void this.slotPicker(n, (v, provider) => {
      this.doc.transact(null, () => {
        this.doc.setNodeField(id, 'slot', v);
        if (provider) this.doc.useProvider(id, provider); // else the run would refuse the very pane picked
      });
      this.changed();
      back();
    }).catch((e: Error) => this.flash(e.message, true));
  }

  /** A `+` was clicked (or `i` / `b` pressed): pick what goes there. */
  private slotMenu(slot: Slot): void {
    const e = slot.kind === 'edge' ? this.doc.edge(slot.edge) : null;
    if (slot.kind === 'edge' && !e) return;
    const check = (p: Preset) => (slot.kind === 'edge' ? this.doc.insertCheck(slot.edge, { type: p.type }) : this.doc.branchCheck(slot.beside, { type: p.type }));
    this.mode = {
      kind: 'menu',
      title: slot.kind === 'edge' ? `Insert into ${e!.from} → ${e!.to}` : `Add in parallel with ${slot.beside}`,
      items: PRESETS.filter((p) => check(p) === null).map((p) => ({
        label: p.label,
        run: () => (slot.kind === 'edge' ? this.insertPreset(p, slot.edge, dropOrigin(slot, boxSize({ id: '', type: p.type, label: p.base }), true)) : this.branchPreset(p, slot.beside)),
      })),
    };
  }

  /** `i`: insert after the selected node (asking which line when it has several). */
  private insertAfter(id: string): void {
    const slot = (edge: string): Slot => {
      const b = this.scene?.boxes.get(id);
      return this.slotsNow().find((s) => s.kind === 'edge' && s.edge === edge) ?? { kind: 'edge', edge, x: (b?.x ?? 0) + (b?.w ?? 0) + 2, y: (b?.y ?? 0) + 1 };
    };
    const out = this.doc.json.edges.filter((e) => !e.loop && parseEdgeFrom(e.from).node === id);
    if (!out.length) return this.flash(`no line leaves ${id}: a adds a node, c connects it`, true);
    if (out.length === 1) return this.slotMenu(slot(edgeId(out[0]!)));
    this.mode = { kind: 'menu', title: `Insert after ${id}: on which line?`, items: out.map((e) => ({ label: `${e.from} → ${e.to}`, run: () => this.slotMenu(slot(edgeId(e))) })) };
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
        const px = cellToPx(to);
        this.doc.transact(`move:${id}`, () => this.doc.moveNode(id, px.x, px.y));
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
      const px = cellToPx(c);
      this.doc.moveNode(n, px.x, px.y);
    }
  }

  private onClick(t: Target, x: number, y: number, count: 1 | 2): void {
    this.pressTarget = null;
    const re = this.rowEdit;
    this.rowEdit = null;
    const hc = this.hotClick;
    this.hotClick = null;
    const pr = this.press;
    const again = (c: { x: number; y: number; at: number } | null) => !!c && !!pr && pr.x === c.x && pr.y === c.y && pr.at - c.at <= this.dblMs;
    if (again(re)) return; // that double-click already edited
    if (again(hc) && this.mode !== hc!.mode) return; // its first click changed the dialog
    const m = this.mode;
    switch (t.kind) {
      case 'button':
      case 'header':
        // As a hotspot: a double click on a control that opens a dialog must not close it again.
        if (m.kind === 'inspect') this.mode = { kind: 'normal' };
        this.hotClick = { x, y, at: this.now(), mode: this.mode };
        return t.kind === 'button' ? this.pressButton(t.action) : this.pressKey(charKey('s'));
      case 'toolboxToggle':
        if (count === 1) this.toggleToolbox();
        return;
      case 'tool':
        // A click adds next to the selection as `a` + its digit, but never over another box (a double
        // click adds once).
        if (count === 1) {
          const id = this.addNodeOf(presetOf(t.preset), this.defaultAddCell());
          this.flash(ADDED_BY_MOUSE(id));
          this.ask(presetOf(t.preset), id);
        }
        return;
      case 'slot':
        if (m.kind === 'inspect') this.mode = { kind: 'normal' };
        this.hotClick = { x, y, at: this.now(), mode: this.mode };
        return this.slotMenu(t.slot);
      case 'edgeLabel':
        if (m.kind === 'inspect') this.mode = { kind: 'normal' };
        this.hotClick = { x, y, at: this.now(), mode: this.mode };
        return t.edges.length === 1 ? this.oneEdgeMenu(t.edges[0]!) : this.edgesMenu('Which line?', t.edges);
      case 'handle':
        if (count === 2 && this.live()) this.openInspector(t.node);
        return;
      case 'node':
        if (m.kind === 'target') {
          m.cursor = t.node;
          return this.pressKey(ENTER_KEY);
        }
        if (count === 2 && this.live()) this.openInspector(t.node);
        return;
      case 'canvas': {
        if (count === 2) {
          const cell = dropOrigin(toScene(this.view, this.layout().graph, x, y), { w: 14, h: 4 }, false);
          if (m.kind === 'inspect') this.mode = { kind: 'normal' };
          return this.addMenu(cell);
        }
        if (m.kind === 'inspect') this.mode = { kind: 'normal' };
        return;
      }
      case 'inspectorRow':
        if (m.kind !== 'inspect') return;
        if (count === 2 || t.field === m.field) {
          if (count === 1) this.rowEdit = { x, y, at: this.now() };
          m.field = t.field;
          return this.pressKey(ENTER_KEY);
        }
        m.field = t.field;
        return;
      case 'hotspot':
        this.hotClick = { x, y, at: this.now(), mode: m };
        return this.pressKey(t.key);
      case 'outside':
        return this.pressKey(ESC_KEY);
      default:
        return;
    }
  }

  /** A toolbar button: its key, through the same path as typing it (the inspector closes first). */
  private pressButton(a: ToolAction): void {
    if (this.mode.kind === 'inspect') this.mode = { kind: 'normal' };
    this.pressKey(TOOL_KEYS[a]);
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

  /** A node added by the mouse while inspecting: the inspector shows it (it is the selection now). */
  private inspectNew(id: string): void {
    if (this.mode.kind === 'inspect') this.mode = { kind: 'inspect', node: id, field: 0 };
  }

  private toggleToolbox(): void {
    const L = this.layout();
    this.toolboxPref = L.toolbox.state === 'open' ? 'collapsed' : 'open';
    if (this.layout().toolbox.state === L.toolbox.state) this.flash(L.toolbox.state === 'hidden' ? 'no room for the toolbox in a pane this narrow (a adds a node)' : 'no room to open the toolbox while the inspector is open', true);
  }

  /** `0` / [ Fit ]: the whole graph in view when it fits (no zoom); the view then stays put. */
  private fit(): void {
    if (!this.scene) return;
    const r = fitView(this.view, this.scene, this.layout().graph);
    this.panned = true;
    this.followed = this.view.selected;
    if (!r.fitsX || !r.fitsY) this.flash('the graph is larger than the pane: drag empty space (or use the wheel) to pan');
  }

  private openInspector(id: string): void {
    this.mode = { kind: 'inspect', node: id, field: 0 };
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
    if (m.kind === 'refs') return this.onRefsKey(m, k), this.render();
    if (m.kind === 'agentForm') return this.onAgentForm(m, m.form.key(k)), this.render();
    if (m.kind === 'launch') return this.onLaunchKey(m, k);
    if (m.kind === 'inspect') return this.onInspectKey(m, k);
    if (m.kind === 'target') return this.onTargetKey(m, k);
    return this.onNormalKey(k);
  }

  private async onNormalKey(k: Key): Promise<void> {
    const sel = this.view.selected;
    if (k.kind === 'key') {
      if (['up', 'down', 'left', 'right'].includes(k.name) && this.scene) this.view.selected = neighbour(this.scene, sel, k.name as 'up') ?? sel;
      else if (k.name === 'tab' || k.name === 'backtab') this.cycle(k.name === 'tab' ? 1 : -1);
      else if (k.name === 'enter' && sel) this.openInspector(sel);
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
    else if (k.ch === 'a') this.addMenu();
    else if (k.ch === 'i' && sel) this.insertAfter(sel);
    else if (k.ch === 'b' && sel) {
      if (this.doc.manualLayout) this.flash('a hand-placed layout: L switches to the automatic one, which can add branches', true);
      else if (this.doc.branchRefusal(sel)) this.flash(this.doc.branchRefusal(sel)!, true);
      else this.slotMenu({ kind: 'branch', beside: sel, x: 0, y: 0 });
    } else if ((k.ch === 'J' || k.ch === 'K') && sel) this.moveSibling(sel, k.ch === 'J' ? 1 : -1);
    else if (k.ch === 'd' && sel) this.askDelete(sel);
    else if (k.ch === 'e' && sel) this.openInspector(sel);
    else if (k.ch === 'c' && sel) this.connectFrom(sel);
    else if (k.ch === 'x' && sel) this.edgeMenu(sel);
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
    } else if (k.ch === 'V') this.validateMenu();
    else if (k.ch === 'R') await this.runPrompt();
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

  /** Where `a` (and a toolbox click) adds (scene cell): right of the selection, else near the view's top-left. */
  private defaultAddCell(): { x: number; y: number } {
    const sel = this.view.selected ? this.scene?.boxes.get(this.view.selected) : null;
    return sel ? { x: sel.x + sel.w + 6, y: sel.y } : { x: this.view.ox + 4, y: this.view.oy + 2 };
  }

  /** `cell`: where the mouse asked for it (see addNodeOf). */
  private addMenu(cell?: { x: number; y: number }): void {
    this.mode = {
      kind: 'menu',
      title: 'Add node',
      items: PRESETS.map((p) => ({
        label: p.label,
        run: () => {
          const id = this.addNodeOf(p, cell);
          this.ask(p, id);
        },
      })),
    };
  }

  /**
   * Add an unconnected node: a structured layout places it (below the graph until it is wired in). In a
   * manual one it goes to scene cell `cell`, or the nearest free place, never over another box, and the
   * view stays; the keyboard `a` (no cell) puts it right of the selection and follows it.
   */
  private addNodeOf(preset: Preset, cell?: { x: number; y: number }): string {
    let id: string;
    if (!this.doc.manualLayout) id = this.doc.addPreset(preset);
    else if (cell) {
      const shift = { x: 0, y: 0 };
      const to = freeCell(this.scene?.boxes.values() ?? [], cell, boxSize({ id: '', type: preset.type, label: preset.base }));
      id = this.doc.transact(null, () => this.doc.addPreset(preset, this.pinForAdd(to, shift)));
      this.followShift(shift);
    } else {
      id = this.doc.addPreset(preset, cellToPx(this.defaultAddCell()));
      this.view.selected = id;
      this.changed();
      this.flash(`added ${id} (e to edit, c to connect)`);
      return id;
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
        // A cycle: it became a loop back-edge; ask for its bound right away.
        this.mode = {
          kind: 'input',
          title: `Loop ${r.edge}: max traversals`,
          buf: String(this.doc.edge(r.edge)!.max_traversals ?? 3),
          submit: (t) => {
            const max = parseMaxTraversals(t);
            this.doc.setEdgeField(r.edge, 'max_traversals', max);
            this.doc.seal();
            this.changed();
            this.flash(`loop ${r.edge} (max ${max})`);
          },
        };
      } else this.flash(`connected ${r.edge}`);
    } catch (e) {
      this.flash((e as Error).message, true);
    }
  }

  private edgeMenu(id: string): void {
    const edges = this.doc.json.edges.filter((e) => parseEdgeFrom(e.from).node === id || e.to === id);
    if (!edges.length) return this.flash(`${id} has no edges`, true);
    this.edgesMenu(`Edges of ${id}`, edges.map(edgeId));
  }

  private edgesMenu(title: string, ids: string[]): void {
    this.mode = {
      kind: 'menu',
      title,
      items: ids.flatMap((eid) => {
        const e = this.doc.edge(eid);
        if (!e) return [];
        return { label: `${eid}${e.loop ? `  (loop, max ${e.max_traversals ?? '?'}${e.on_exhausted ? `, then ${e.on_exhausted}` : ''})` : ''}`, run: () => this.oneEdgeMenu(eid) };
      }),
    };
  }

  private oneEdgeMenu(eid: string): void {
    const e = this.doc.edge(eid);
    if (!e) return;
    // Each submitted edge edit is its own undo step (never merged with a later edit of the same field).
    const ask = (title: string, cur: string, apply: (t: string) => void) => {
      this.mode = { kind: 'input', title, buf: cur, submit: (t) => (apply(t.trim()), this.doc.seal(), this.changed()) };
    };
    const items: MenuItem[] = [
      {
        label: 'Delete edge',
        run: () => {
          this.doc.deleteEdge(eid);
          this.changed();
          this.flash(`deleted ${eid}`);
        },
      },
      {
        label: e.loop ? 'Make it a forward edge' : 'Make it a loop back-edge',
        run: () => {
          this.doc.setEdgeField(eid, 'loop', e.loop ? undefined : true);
          if (!e.loop) this.doc.setEdgeField(eid, 'max_traversals', undefined);
          else if (!this.doc.edge(eid)!.max_traversals) this.doc.setEdgeField(eid, 'max_traversals', DEFAULT_MAX_TRAVERSALS);
          this.doc.seal();
          this.changed();
        },
      },
    ];
    if (e.loop) {
      items.push({ label: `Max traversals (${e.max_traversals ?? '?'})`, run: () => ask('Max traversals', String(e.max_traversals ?? DEFAULT_MAX_TRAVERSALS), (t) => this.doc.setEdgeField(eid, 'max_traversals', parseMaxTraversals(t))) });
      items.push({ label: `When exhausted (${e.on_exhausted ?? 'blocked'})`, run: () => ask('When exhausted: "blocked" or a node id', e.on_exhausted ?? 'blocked', (t) => this.doc.setEdgeField(eid, 'on_exhausted', t || undefined)) });
    }
    items.push({ label: `Label (${e.label ?? 'none'})`, run: () => ask('Edge label', typeof e.label === 'string' ? e.label : '', (t) => this.doc.setEdgeField(eid, 'label', t || undefined)) });
    this.mode = { kind: 'menu', title: `Edge ${eid}`, items };
  }

  private validateMenu(): void {
    const v = this.doc.validate();
    if (!v.diagnostics.length) return this.flash('valid ✓  (R to run it)');
    this.mode = {
      kind: 'menu',
      title: `${v.ok ? 'Valid, with warnings' : 'Invalid'}: ${v.diagnostics.length} issue(s)`,
      items: v.diagnostics.slice(0, 9).map((d) => ({
        label: `${d.level === 'error' ? '✗' : '!'} ${d.at ? `${d.at}: ` : ''}${d.message}`,
        run: () => {
          const target = d.at && this.doc.node(d.at) ? d.at : d.at?.includes('->') ? parseEdgeFrom(d.at.split('->')[0]!).node : null;
          if (target && this.doc.node(target)) this.view.selected = target;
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
    this.mode = { kind: 'launch', l, scroll: newBoxScroll() };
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
    this.mode = { kind: 'launch', l, scroll: newBoxScroll() };
    if (note) return this.flash(note, true);
    this.message = null;
  }

  private async onLaunchKey(m: Extract<Mode, { kind: 'launch' }>, k: Key): Promise<void> {
    if (boxScrollKey(m.scroll, k)) return this.render();
    if ((k.kind === 'key' && k.name === 'esc') || (k.kind === 'char' && (k.ch === 'n' || k.ch === 'q'))) {
      this.mode = { kind: 'normal' };
      return this.flash('run cancelled: nothing was started');
    }
    if ((k.kind === 'key' && k.name === 'enter') || (k.kind === 'char' && (k.ch === 'S' || k.ch === 's'))) await this.startLaunch(m.l);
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
  // Inspector
  // -------------------------------------------------------------------------

  private async onInspectKey(m: Extract<Mode, { kind: 'inspect' }>, k: Key): Promise<void> {
    const n = this.doc.node(m.node);
    if (!n) {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    const fields = this.fieldsOf(n);
    if (k.kind === 'key') {
      if (k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.name === 'up') m.field = (m.field - 1 + fields.length) % fields.length;
      else if (k.name === 'down' || k.name === 'tab') m.field = (m.field + 1) % fields.length;
      else if (k.name === 'enter') await this.editField(n, fields[m.field]!);
    } else if (k.ch === 'j') m.field = (m.field + 1) % fields.length;
    else if (k.ch === 'k') m.field = (m.field - 1 + fields.length) % fields.length;
    else if (k.ch === 'v') this.pickRef(n, fields[m.field]!);
    else if (k.ch === 'q' || k.ch === 'e') this.mode = { kind: 'normal' };
    this.render();
  }

  private async editField(n: RawNode, f: Field): Promise<void> {
    const back = () => {
      const id = f.key === 'id' ? (this.view.selected ?? n.id) : n.id;
      this.mode = { kind: 'inspect', node: id, field: Math.max(0, this.fieldsOf(this.doc.node(id) ?? n).findIndex((x) => x.key === f.key)) };
    };
    /** Back in the inspector with the reason when the node cannot switch to `provider`. */
    const refused = (provider: Provider): boolean => {
      const bad = this.doc.providerProblem(n.id, provider);
      if (!bad) return false;
      back();
      this.flash(bad, true);
      return true;
    };
    const set = (v: unknown) => {
      if (f.key === 'id') {
        if (typeof v !== 'string' || !v.trim()) throw new Error('id is required');
        this.doc.renameNode(n.id, v.trim());
        this.view.selected = v.trim();
      } else if (f.key === 'agent.provider') {
        if (refused(v as Provider)) return;
        this.doc.setAgentProvider(n.id, v as Provider);
      }
      else this.writeField(n.id, f, v);
      this.doc.seal();
      this.changed();
      back();
    };
    if (f.kind === 'enum') {
      const items: MenuItem[] = f.options!.map((o) => ({ label: o, run: () => set(o) }));
      if (f.key !== 'agent.provider') items.push({ label: agentSetting(f) ? '(as the agent defines it)' : '(default)', run: () => set(undefined) });
      this.mode = { kind: 'menu', title: `${n.id}.${f.key}`, items };
      return;
    }
    if (f.kind === 'bool') return set(n[f.key] === true ? undefined : true);
    if (f.kind === 'agent') return this.agentPicker(n, back);
    if (f.kind === 'save') return this.saveReusable(n, back);
    if (f.kind === 'native') {
      const provider = this.doc.agentOf(n.id)?.provider;
      return provider ? this.nativePicker(n, provider, set, back) : this.flash(`${n.id} names no known agent: pick one first`, true);
    }
    if (f.key === 'slot' && n.target === 'attach')
      return this.slotPicker(n, (v, provider) => {
        if (provider && refused(provider)) return false;
        this.doc.transact(null, () => {
          this.doc.setNodeField(n.id, 'slot', v);
          if (provider) this.doc.setAgentProvider(n.id, provider);
        });
        this.changed();
        back();
      });
    if (f.kind === 'multiline') return this.editInEditor(n, f, back);
    const cur = fieldValue(n, f, this.doc.agentOf(n.id));
    this.mode = {
      kind: 'input',
      title: `${n.id}.${f.key}`,
      buf: cur === undefined ? '' : typeof cur === 'string' ? cur : Array.isArray(cur) && f.kind === 'list' ? cur.join(', ') : JSON.stringify(cur),
      submit: (t) => set(parseFieldInput(f, t)),
    };
  }

  /** `v`: a variable into a templated field, from the list of what the validator accepts at this node. */
  private pickRef(n: RawNode, f: Field): void {
    if (!isTemplated(n.type, f.key)) return this.flash(`${f.label} takes no variables`, true);
    const at = `${n.id}.${f.key}`;
    if (this.inEditor.has(at)) return this.flash(`${at} is open in your editor: save and close it there first`, true);
    const text = String(n[f.key] ?? '');
    this.mode = { kind: 'refs', picker: new RefPicker(`Insert a variable into ${at}`, this.doc.references(n.id)), node: n.id, f, text, placer: null };
    this.message = null;
  }

  private onRefPick(m: Extract<Mode, { kind: 'refs' }>, r: RefPick): void {
    if (!r || this.mode !== m) return;
    if (r.kind === 'cancel') return this.inspectField(m.node, m.f);
    // After the last one put into this text, so several go in one after another; else at its end.
    const last = this.lastRef?.text === m.text && this.lastRef.at === `${m.node}.${m.f.key}` ? this.lastRef.pos : m.text.length;
    m.placer = new RefPlacer({ field: `${m.node}.${m.f.key}`, text: m.text, ref: r.ref.text, pos: last });
    if (!m.text) this.placeRef(m, m.placer);
  }

  private onRefsKey(m: Extract<Mode, { kind: 'refs' }>, k: Key): void {
    if (!m.placer) return this.onRefPick(m, m.picker.key(k));
    const r = m.placer.key(k);
    if (r === 'insert') this.placeRef(m, m.placer);
    else if (r === 'cancel') this.inspectField(m.node, m.f);
  }

  /** One undo step. */
  private placeRef(m: Extract<Mode, { kind: 'refs' }>, placer: RefPlacer): void {
    this.inspectField(m.node, m.f);
    const n = this.doc.node(m.node);
    if (!n || String(n[m.f.key] ?? '') !== m.text) return this.flash(`${m.node}.${m.f.key} changed meanwhile: nothing was inserted`, true);
    const { text, end } = insertRef(m.text, placer.pos, placer.ref);
    this.doc.seal();
    this.writeField(m.node, m.f, text);
    this.doc.seal();
    this.changed();
    this.lastRef = { at: `${m.node}.${m.f.key}`, text, pos: end };
    this.flash(`inserted ${placer.ref} into ${m.node}.${m.f.key} (u undoes, once the inspector is closed)`);
  }

  private inspectField(id: string, f: Field): void {
    const n = this.doc.node(id);
    this.mode = n ? { kind: 'inspect', node: id, field: Math.max(0, this.fieldsOf(n).findIndex((x) => x.key === f.key)) } : { kind: 'normal' };
  }

  /** An agent node's fields depend on its provider (a codex profile, claude's efforts, …). */
  private fieldsOf(n: RawNode): Field[] {
    return inspectorFields(n, this.doc.agentOf(n.id));
  }

  /** Write a field: the node's own, or a setting of its agent (kept on the node, never on the shared definition). */
  private writeField(id: string, f: Field, v: unknown): void {
    const k = agentSetting(f);
    if (k) this.doc.setAgentSetting(id, k, v === undefined || v === '' ? undefined : String(v));
    else this.doc.setNodeField(id, f.key, v);
  }

  /** Re-read `.rex-wf/agents/`: another canvas, Home or an editor may have added one meanwhile. */
  private refreshLibrary(): void {
    this.o.vopts.repoAgents = projectAgents(this.o.repo);
  }

  /** The library both Home and the editor offer: this workflow's agents, the project's, each provider's. */
  private agentPicker(n: RawNode, back: () => void): void {
    this.refreshLibrary();
    const picker = new AgentPicker({
      title: `Agent for ${n.id}`,
      entries: agentEntries({ workflow: this.doc.json.agents as Record<string, AgentDefinition> | undefined, project: this.o.vopts.repoAgents, natives: installedAgents(this.o.repo) }),
      current: n.agent ? agentRefName(n.agent as AgentRef) : null,
    });
    const done = (r: Exclude<AgentPick, null>) => {
      if (r.kind === 'cancel') return back();
      if (r.kind === 'create') return this.agentForm(n, { title: 'New custom agent', name: r.name }, back);
      this.doc.useAgent(n.id, r.entry.name, r.entry.def);
      this.changed();
      back();
    };
    this.mode = { kind: 'agents', picker, done };
  }

  private onAgentPick(m: Extract<Mode, { kind: 'agents' }>, r: AgentPick): void {
    if (!r || this.mode !== m) return;
    this.mode = { kind: 'normal' };
    m.done(r);
  }

  /** Fill in an agent, save it to the project library and use it on `n`. `source`: the library agent being edited. */
  private agentForm(n: RawNode, o: { title: string; name?: string; def?: AgentDefinitionInput; source?: string }, back: () => void): void {
    const form = new AgentForm({ title: o.title, name: o.name, ...(o.def ? { def: o.def } : {}), natives: installedAgents(this.o.repo), canWrite: !!process.env.REX_BLOCK });
    const save = (name: string, def: AgentDefinitionInput) => {
      const taken = this.doc.savedAgentConflict(n.id, name);
      if (taken) throw new Error(taken);
      saveProjectAgent(this.o.repo, name, def, { overwrite: name === o.source });
      this.refreshLibrary();
      this.doc.useSavedAgent(n.id, name);
      this.changed();
      back();
      this.flash(`saved .rex-wf/agents/${name}.json; ${n.id} uses it`);
    };
    this.mode = { kind: 'agentForm', form, save, back };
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
      this.mode = { kind: 'normal' };
      m.back();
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

  /** `save as reusable`: this node's agent, its own settings included, as a library agent. */
  private saveReusable(n: RawNode, back: () => void): void {
    const ref = n.agent as AgentRef | undefined;
    const name = ref ? agentRefName(ref) : '';
    const own = (this.doc.json.agents as Record<string, AgentDefinitionInput> | undefined)?.[name];
    const saved = own ? null : readProjectAgent(this.o.repo, name || '-');
    const raw = own ?? saved;
    if (!ref || !raw) return this.flash(`${n.id} has no agent definition to save: pick an agent first`, true);
    const def = resolveAgent(ref, { [name]: raw as AgentDefinition })! as AgentDefinitionInput;
    const fresh = (PROVIDERS as readonly string[]).includes(name);
    this.agentForm(n, { title: `Save ${n.id}'s agent for reuse`, name: fresh ? `${n.id}_agent` : name, def, ...(saved ? { source: name } : {}) }, back);
  }

  /** Native agents of the node's provider; any name can be typed too. */
  private nativePicker(n: RawNode, provider: Provider, set: (v: unknown) => void, back: () => void): void {
    const word = provider === 'codex' ? 'profile' : 'agent';
    const typed = (buf: string) => {
      this.mode = { kind: 'input', title: `${n.id}: ${provider} ${word} (empty: none)`, buf, submit: (t) => set(t.trim() || undefined) };
    };
    const names = installedAgents(this.o.repo)(provider);
    const cur = this.doc.agentOf(n.id)?.native;
    if (!names.length) return typed(cur ?? '');
    const entries: AgentEntry[] = names.map((native) => ({ group: provider, name: native, provider, native, detail: `installed ${word}` }));
    this.mode = {
      kind: 'agents',
      picker: new AgentPicker({ title: `${provider} ${word} for ${n.id}`, entries, create: 'Type a name, or none…', current: cur ?? null }),
      done: (r) => (r.kind === 'pick' ? set(r.entry.native) : r.kind === 'create' ? typed(r.name || (cur ?? '')) : back()),
    };
  }

  /**
   * Attach slots: name the slot after a live agent pane (any Rex session), or type a name. Only the
   * name is saved; the pane is bound when the run starts (--bind), so no block id reaches the file.
   * `set` also gets the provider a picked pane runs, when known, and returns false when it refused (it says why).
   * A name another node uses with another provider is numbered when taken from a pane, asked again when typed.
   */
  private async slotPicker(n: RawNode, set: (v: string | undefined, provider?: Provider) => false | void): Promise<void> {
    const typed = (buf = String(n.slot ?? n.id), why = 'a name; bind a pane at run: --bind <slot>=<block>') => {
      this.mode = {
        kind: 'input',
        title: `${n.id}.slot (${why})`,
        buf,
        submit: (t) => {
          const bad = this.doc.slotConflict(n.id, t.trim() || n.id);
          if (bad) typed(t, `${bad}: choose another name`);
          else set(t.trim() || undefined);
        },
      };
    };
    // Outside Rex there are no panes to name it after.
    if (!process.env.REX_BLOCK) return typed();
    const picker = new PanePicker({ rex: this.rex, title: `Slot for ${n.id}: name it after a live pane (bound at run time)`, actions: [{ key: 't', hint: 'type a name' }], onChange: () => this.render() });
    this.mode = {
      kind: 'panes',
      picker,
      done: (r) => {
        if (!r || r.kind === 'cancel') return;
        if (r.kind === 'action') return typed();
        const provider = r.pane.provider ?? undefined;
        const name = r.pane.label.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '') || n.id;
        if (set(this.doc.freeSlot(n.id, name, provider), provider) === false) return;
        this.flash(`run with --bind ${String(this.doc.node(n.id)?.slot)}=${r.pane.block_id}`);
      },
    };
    void picker.refresh();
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

  /** Multiline fields open `$EDITOR` in a Rex split next to the canvas; the value is read back when it closes. */
  private async editInEditor(n: RawNode, f: Field, back: () => void): Promise<void> {
    const orig = String(fieldValue(n, f, this.doc.agentOf(n.id)) ?? '');
    const at = `${n.id}.${f.key}`;
    if (await this.openEditor(at, at, `${at}.md`, orig, (written) => (this.applyEditorText(n.id, f, orig, written, back) === 'updated' ? `${at} updated` : null))) return;
    // Not inside Rex: edit on the bar (newlines as \n).
    this.mode = {
      kind: 'input',
      title: `${n.id}.${f.key} (\\n = newline)`,
      buf: orig.replace(/\n/g, '\\n'),
      submit: (t) => {
        this.writeField(n.id, f, parseFieldInput(f, t.replace(/\\n/g, '\n')));
        this.doc.seal();
        this.changed();
        back();
      },
    };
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

  /**
   * Apply text written in $EDITOR to node `id`'s field. Trailing-newline differences (editors add
   * one) do not count as an edit; the original's final newline, if any, is kept. Throws when the node
   * is gone. Returns to the inspector only if the user is still inspecting that node.
   */
  private applyEditorText(id: string, f: Field, orig: string, written: string, back: () => void): 'updated' | 'unchanged' {
    if (editorText(written) === editorText(orig)) return 'unchanged';
    const value = editorText(written) + (orig.endsWith('\n') ? '\n' : '');
    this.writeField(id, f, parseFieldInput(f, value));
    this.doc.seal();
    this.changed();
    if (this.mode.kind === 'inspect' && this.mode.node === id) back();
    return 'updated';
  }
}

/** Text back from `$EDITOR`, without what editors change by themselves (CRLF, a final newline). */
const editorText = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n$/, '');

const BAR_TAIL = '  q quit  ? help';
const BAR_HINT = `a add  i insert  b branch  d delete  e inspect  c connect  x edges  L layout  0 fit  u undo  U redo  V validate  R run${BAR_TAIL}`;

const ADDED_BY_MOUSE = (id: string) => `added ${id} (double-click to edit, drag ● to connect)`;

const LAUNCH_KEYS = '[Enter/S] Start (in a pane below; it closes once the run is up)   [Esc] cancel';

/** One line each, at most 72 columns: the whole help fits an 80x24 pane without wrapping. */
const HELP = [
  'rex-wf canvas — editing',
  '',
  'mouse    click a +, or drag a toolbox item onto a line or under a box',
  '         drag ├─● onto a node to connect · double-click a node: inspect',
  '         drag a node up/down to reorder it (unconnected: onto a line)',
  '         drag empty space or wheel: pan · double-click empty space: add',
  '         click a line\'s name: its settings · Esc cancels a drag',
  'arrows   select (hjkl too) · Tab cycles',
  'a        add · i insert after · b parallel branch · J/K reorder · d del',
  'e/Enter  inspector: ↑↓ field · Enter edits ($EDITOR) · v: add a variable',
  'c        connect: pick a port, then the target (a cycle becomes a loop)',
  'x        its edges: delete, loop bound, when exhausted, label',
  'L        auto-layout · 0 fits the graph in view · t toggles the toolbox',
  'u / U    undo / redo',
  'V        validate (errors show on the nodes too)',
  'R        run it: preview, a pane per attach slot, the task, then confirm',
  's        save now (edits autosave); after a conflict: choose again',
  'q        quit',
  '',
  'press any key',
];
