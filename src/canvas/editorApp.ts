/**
 * `rex-wf canvas --edit <workflow>`: interactive flowchart authoring in a Rex pane (M3a, cells tier).
 * Edits `.rex-wf/workflows/<name>.json` live (autosaved, two-way synced); never a run's frozen copy.
 *
 * Mouse: drag a node to move it; drag from a node's right edge onto another node to connect.
 * Keys: a add · d delete · e/Enter inspect · c connect · x edges · L auto-layout · u undo · U redo ·
 * V validate · R run · s save · q quit · ? help.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import type { Diagnostic, ValidateOptions } from '../schema/validate.ts';
import { type NodeType, edgeId, parseEdgeFrom } from '../schema/workflow.ts';
import { RexClient } from '../engine/rexClient.ts';
import { recheckPane } from '../engine/panes.ts';
import type { ProviderProbe } from '../engine/providers/detect.ts';
import { launcherArgv, runEnv } from '../cli/launch.ts';
import { type LaunchPreview, buildPreview, previewArgs } from '../cli/preview.ts';
import { Screen, fit, fitTail, textWidth, wrap } from './buffer.ts';
import { blockingErrors, diagnosticLine, firstError, previewLines, slotsToPick } from './launchBox.ts';
import { type BoxScroll, boxScrollKey, boxScrollWheel, drawBox, newBoxScroll } from './widgets.ts';
import { DEFAULT_MAX_TRAVERSALS, type RawNode, WorkflowDoc } from './editor.ts';
import { type Field, agentChoices, formatValue, inspectorFields, parseFieldInput } from './inspector.ts';
import { PX_PER_COL, PX_PER_ROW } from './autoLayout.ts';
import { type Palette, type Scene, type ViewState, buildScene, clampView, drawGraph, hitTest, neighbour, palette } from './renderer.ts';
import { PixelTier } from './pixels.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Key, type Mouse, Term, cleanPaste, isDark, isPrintable } from './term.ts';

type MenuItem = { label: string; run: () => Promise<void> | void };

type Mode =
  | { kind: 'normal' }
  | { kind: 'help' }
  | { kind: 'menu'; title: string; items: MenuItem[] }
  | { kind: 'input'; title: string; buf: string; submit: (text: string) => Promise<void> | void }
  | { kind: 'confirm'; text: string; run: () => void }
  | { kind: 'inspect'; node: string; field: number }
  | { kind: 'target'; from: string; port: string; cursor: string | null }
  | { kind: 'conflict' }
  | { kind: 'panes'; picker: PanePicker; done: (r: PickResult) => Promise<void> | void }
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

type Drag = { kind: 'move'; node: string; offX: number; offY: number; moved: boolean } | { kind: 'link'; from: string; x: number; y: number };

const NODE_TYPES: NodeType[] = ['agent', 'shell', 'gate', 'join', 'report', 'end'];
const INSPECTOR_W = 46;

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
  private snap: RunSnapshot | null = null;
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

  constructor(o: EditorOptions) {
    this.o = o;
    this.doc = fs.existsSync(o.file) ? WorkflowDoc.load(o.file, o.vopts) : WorkflowDoc.create(o.file, o.name, o.vopts);
    if (!fs.existsSync(o.file)) this.doc.save();
    this.view.selected = this.doc.json.nodes[0]?.id ?? null;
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
      await this.pixels.init(this.term, { fg: theme.fg, dark: isDark(theme.bg) }, () => this.guard(() => this.render()));
      this.scr.resize(this.term.cols, this.term.rows);
      this.term.on('key', (k) => void this.onKey(k).catch((e: Error) => this.flash(e.message, true)));
      this.term.on('mouse', (m) => this.guard(() => this.onMouse(m)));
      this.term.on('hangup', () => this.quit());
      this.term.on('paste', (t) => this.guard(() => this.onPaste(t)));
      this.term.on('resize', ({ cols, rows }) => this.guard(() => (this.scr.resize(cols, rows), this.pixels.invalidate(), this.render())));
      // A tab switch or reconnect may have dropped the images (M0-10).
      this.term.on('focus', (inFocus) => inFocus && this.guard(() => (this.pixels.invalidate(), this.scr.resize(this.term.cols, this.term.rows), this.render())));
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

  /** One poll of the file: reload outside edits, enter a conflict, or leave one that resolved itself. */
  private syncTick(): void {
    if (this.drag) return;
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
    const wf = this.doc.json;
    const diags = this.doc.diagnosticsByTarget();
    const orphans = this.doc.orphans();
    const nodes: NodeView[] = wf.nodes.map((n) => {
      const errs = (diags.get(n.id) ?? []).filter((d) => d.level === 'error');
      const status = errs.length ? `!${errs[0]!.message}` : orphans.has(n.id) && n.type !== 'start' ? 'not reached' : `@${this.badge(n)}`;
      return { id: n.id, type: n.type, status, iter: 0, label: n.label ?? n.id, provider: n.type === 'agent' ? this.providerOf(n) : null, ui: (n.ui as { x?: number; y?: number }) ?? null };
    });
    const edges = wf.edges.map((e) => {
      const f = parseEdgeFrom(e.from);
      return { id: edgeId(e), from: f.node, port: f.port, to: e.to, loop: !!e.loop, max: e.max_traversals ?? null, traversals: 0, on_exhausted: e.on_exhausted ?? null };
    });
    this.snap = { run_id: '', repo: this.o.repo, workflow: wf.name, state: 'editing', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false, nodes, edges, holds: [], overrides: [], generation: 0 };
    this.scene = buildScene(this.snap);
    if (this.view.selected && !this.doc.node(this.view.selected)) this.view.selected = wf.nodes[0]?.id ?? null;
  }

  private badge(n: RawNode): string {
    switch (n.type) {
      case 'agent':
        return `${typeof n.agent === 'string' ? n.agent : 'agent'}${n.target === 'attach' ? ' (attach)' : ''}`;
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
    const name = typeof n.agent === 'string' ? n.agent : (n.agent as { use?: string } | undefined)?.use;
    const def = name ? ((this.doc.json.agents as Record<string, { provider?: string }> | undefined)?.[name] ?? this.o.vopts.repoAgents?.[name]) : undefined;
    return def?.provider ?? null;
  }

  // -------------------------------------------------------------------------
  // Drawing
  // -------------------------------------------------------------------------

  private graphCols(): number {
    return this.mode.kind === 'inspect' ? Math.max(20, this.scr.cols - INSPECTOR_W) : this.scr.cols;
  }

  private render(): void {
    if (this.closed) return;
    const scr = this.scr;
    const p = this.p;
    scr.clear();
    const graphRows = Math.max(1, scr.rows - 3);
    if (this.snap && this.scene) {
      clampView(this.view, this.scene, this.graphCols(), graphRows);
      drawGraph(scr, this.snap, this.scene, this.view, p, graphRows, { pixels: this.pixels.on, glyphEdges: this.pixels.glyphEdges(this.scene) });
      if (this.mode.kind === 'target' && this.mode.cursor) this.outline(this.mode.cursor, p.gate);
      if (this.drag?.kind === 'link') {
        const tgt = hitTest(this.scene, this.view, this.drag.x, this.drag.y);
        if (tgt) this.outline(tgt, p.gate);
        scr.put(this.drag.x, this.drag.y, '◆', { fg: p.gate, bold: true });
      }
      const head = ` ${this.doc.json.name} · editing ${path.basename(this.o.file)}${this.conflict ? ' · CONFLICT (s to resolve)' : this.doc.dirty ? ' · saving…' : ' · saved'} `;
      scr.text(Math.max(0, this.graphCols() - textWidth(head) - 1), 0, head, { fg: this.conflict ? p.needs : p.accent, bold: true });
      this.drawInfo(graphRows);
    }
    if (this.mode.kind === 'inspect') this.drawInspector(this.mode);
    this.drawBar();
    if (this.mode.kind === 'help') this.box(HELP);
    if (this.mode.kind === 'menu') this.box([this.mode.title, '', ...this.mode.items.map((it, i) => `[${i + 1}] ${it.label}`), '', 'Esc to cancel']);
    if (this.mode.kind === 'panes') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'busy') drawBox(scr, p, [this.mode.text, '', this.mode.locked ? '' : 'Esc cancel'], { wrap: true });
    if (this.mode.kind === 'launch') {
      const l = this.mode.l;
      const lines = [`Run ${this.doc.json.name}?`, '', ...previewLines(l.preview, l.labels), `Task: ${l.task || '(empty)'}`, '', '[Enter/S] Start (in a pane below; it closes once the run is up)   [Esc] cancel'];
      drawBox(scr, p, lines, { wrap: true, keepLast: true, scroll: this.mode.scroll });
    }
    if (this.mode.kind === 'conflict')
      this.box([
        'The workflow file changed on disk while you had unsaved edits (or it is not a valid workflow now).',
        '',
        '[w] keep mine (overwrite the file)',
        '[r] take the file (drop my edits)',
        '[Esc] decide later (autosave paused; s reopens this; quitting keeps yours in a side file)',
      ]);
    // Sprites stay inside the graph area (never under the inspector panel).
    const spr = this.pixels.frame(this.pixelSnap(), this.scene, this.view, p, { cols: this.graphCols(), rows: Math.max(1, scr.rows - 3) }, this.overlayOpen());
    const out = scr.flush();
    // Sprites and text in one synchronized update (flush() already closes it with ?2026l).
    if (spr) this.term.write('\x1b[?2026h' + spr + (out || '\x1b[?2026l'));
    else if (out) this.term.write(out);
  }

  private pixelSnap(): RunSnapshot | null {
    return this.snap;
  }

  private overlayOpen(): boolean {
    const k = this.mode.kind;
    return k === 'help' || k === 'menu' || k === 'conflict' || k === 'panes' || k === 'launch' || k === 'busy';
  }

  private outline(id: string, color: string): void {
    const b = this.scene?.boxes.get(id);
    if (!b) return;
    const x = b.x - this.view.ox - 1;
    const y = b.y - this.view.oy;
    this.scr.put(x, y + Math.floor(b.h / 2), '▶', { fg: color, bold: true });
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

  private drawInspector(m: { node: string; field: number }): void {
    const scr = this.scr;
    const p = this.p;
    const n = this.doc.node(m.node);
    if (!n) return;
    const x0 = scr.cols - INSPECTOR_W;
    const h = scr.rows - 3;
    scr.fill(x0, 0, INSPECTOR_W, h, ' ', { bg: p.barBg });
    for (let y = 0; y < h; y++) scr.put(x0, y, '│', { fg: p.accent, bg: p.barBg });
    scr.text(x0 + 2, 0, fit(`Inspect ${n.id} (${n.type})`, INSPECTOR_W - 3), { bold: true, fg: p.accent, bg: p.barBg });
    const fields = inspectorFields(n);
    fields.forEach((f, i) => {
      const y = 2 + i;
      if (y >= h) return;
      const sel = i === m.field;
      const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg };
      scr.fill(x0 + 1, y, INSPECTOR_W - 1, 1, ' ', st);
      scr.text(x0 + 2, y, fit(f.label, 15), { ...st, fg: p.dim });
      const v = formatValue(n, f);
      scr.text(x0 + 18, y, fit(v, INSPECTOR_W - 19), { ...st, fg: n[f.key] === undefined ? p.dim : p.fg, bold: sel });
    });
    const tail = 2 + fields.length + 1;
    if (tail < h) scr.text(x0 + 2, tail, fit('↑↓ field · Enter edit · Esc close', INSPECTOR_W - 3), { fg: p.dim, bg: p.barBg });
  }

  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const bar = { bg: p.barBg };
    scr.fill(0, y, scr.cols, 1, ' ', bar);
    const m = this.mode;
    const width = scr.cols - 2;
    let text = 'a add  d delete  e inspect  c connect  x edges  L layout  u undo  U redo  V validate  R run  q quit  ? help';
    let style = { ...bar, fg: p.dim } as { bg: string; fg: string | null; bold?: boolean };
    if (m.kind === 'input') {
      const head = `${m.title}: `;
      const tail = '█   [Enter] ok  [Esc] cancel';
      text = head + fitTail(m.buf, width - textWidth(head) - textWidth(tail)) + tail;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'confirm') {
      text = `${m.text}   [y] yes   [n/Esc] no`;
      style = { ...bar, fg: p.needs, bold: true };
    } else if (m.kind === 'target') {
      text = `Connect ${m.from}.${m.port} → ${m.cursor ?? '?'}   arrows/Tab pick target · Enter connect · Esc cancel`;
      style = { ...bar, fg: p.gate, bold: true };
    } else if (m.kind === 'panes') {
      text = m.picker.title;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'busy') {
      text = m.locked ? m.text : `${m.text}  ·  Esc cancel`;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'launch' && !this.message) {
      text = `Run ${this.doc.json.name}: [Enter/S] start   [Esc] cancel`;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (this.message) {
      text = this.message.text;
      style = { ...bar, fg: this.message.error ? p.needs : p.ok, bold: true };
    }
    scr.text(1, y, fit(text, width), style);
  }

  private box(lines: string[]): void {
    const scr = this.scr;
    const inner = Math.max(10, scr.cols - 8);
    const body = lines.flatMap((l) => (l === '' ? [''] : wrap(l, inner)));
    const w = Math.min(scr.cols - 4, Math.max(...body.map(textWidth)) + 4);
    const h = Math.min(scr.rows - 2, body.length + 2);
    if (w < 6 || h < 3) return;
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
    if (this.mode.kind !== 'input') return this.flash('paste ignored: only a text prompt takes pasted text', true);
    this.mode.buf += cleanPaste(text, false);
    this.render();
  }

  /** Screen cell → canvas pixel coordinates of a node's top-left (cells grid: 8 × 20 px). */
  private toPx(sx: number, sy: number): { x: number; y: number } {
    return { x: (sx + this.view.ox) * PX_PER_COL, y: (sy + this.view.oy) * PX_PER_ROW };
  }

  private onMouse(m: Mouse): void {
    if (this.mode.kind === 'panes') {
      const mode = this.mode;
      void mode.picker
        .mouse(m)
        .then((r) => this.onPicked(mode, r))
        .catch((e: Error) => this.flash(e.message, true));
      return;
    }
    if (this.mode.kind === 'launch') {
      if (!m.wheel) return;
      boxScrollWheel(this.mode.scroll, m.wheel);
      return this.render();
    }
    if (!this.scene || this.mode.kind !== 'normal') return;
    if (m.wheel) {
      this.view.oy = Math.max(0, this.view.oy + m.wheel * 2);
      return this.render();
    }
    if (m.release) {
      const d = this.drag;
      this.drag = null;
      if (d?.kind === 'move') {
        this.doc.seal();
        if (d.moved) this.changed();
      } else if (d?.kind === 'link') {
        const to = hitTest(this.scene, this.view, m.x, m.y);
        if (to) this.pickPortThenConnect(d.from, to);
      }
      return this.render();
    }
    if (m.drag && this.drag) {
      if (this.drag.kind === 'move') {
        const px = this.toPx(m.x - this.drag.offX, m.y - this.drag.offY);
        this.doc.moveNode(this.drag.node, px.x, px.y);
        this.drag.moved = true;
        this.rebuild();
      } else {
        this.drag.x = m.x;
        this.drag.y = m.y;
      }
      return this.render();
    }
    const id = hitTest(this.scene, this.view, m.x, m.y);
    if (!id) return;
    this.view.selected = id;
    const b = this.scene.boxes.get(id)!;
    const bx = b.x - this.view.ox;
    const by = b.y - this.view.oy;
    // Pressing on the right border starts a connection; anywhere else starts a move.
    if (m.x === bx + b.w - 1 && this.doc.ports(id).length) this.drag = { kind: 'link', from: id, x: m.x, y: m.y };
    else this.drag = { kind: 'move', node: id, offX: m.x - bx, offY: m.y - by, moved: false };
    this.render();
  }

  private async onKey(k: Key): Promise<void> {
    const m = this.mode;
    if (k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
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
      else if (k.kind === 'char' && /^[1-9]$/.test(k.ch)) {
        const item = m.items[Number(k.ch) - 1];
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
      else if (k.name === 'enter' && sel) this.mode = { kind: 'inspect', node: sel, field: 0 };
      else if (k.name === 'delete' && sel) this.askDelete(sel);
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
    else if (k.ch === 'd' && sel) this.askDelete(sel);
    else if (k.ch === 'e' && sel) this.mode = { kind: 'inspect', node: sel, field: 0 };
    else if (k.ch === 'c' && sel) this.connectFrom(sel);
    else if (k.ch === 'x' && sel) this.edgeMenu(sel);
    else if (k.ch === 'g') this.flash(this.pixels.toggle());
    else if (k.ch === 'L') {
      this.doc.autoLayout();
      this.changed();
      this.flash('auto-layout (u undoes)');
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

  private addMenu(): void {
    const sel = this.view.selected ? this.scene?.boxes.get(this.view.selected) : null;
    const at = sel ? { x: (sel.x + sel.w + 6) * PX_PER_COL, y: sel.y * PX_PER_ROW } : this.toPx(4, 2);
    this.mode = {
      kind: 'menu',
      title: 'Add node',
      items: NODE_TYPES.map((t) => ({
        label: t,
        run: () => {
          const id = this.doc.addNode(t, at);
          this.view.selected = id;
          this.changed();
          this.flash(`added ${id} (e to edit, c to connect)`);
        },
      })),
    };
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
    this.mode = {
      kind: 'menu',
      title: `Edges of ${id}`,
      items: edges.map((e) => {
        const eid = edgeId(e);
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
    items.push({ label: `Label (${e.label ?? 'none'})`, run: () => ask('Edge label', e.label ?? '', (t) => this.doc.setEdgeField(eid, 'label', t || undefined)) });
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
    const fields = inspectorFields(n);
    if (k.kind === 'key') {
      if (k.name === 'esc') this.mode = { kind: 'normal' };
      else if (k.name === 'up') m.field = (m.field - 1 + fields.length) % fields.length;
      else if (k.name === 'down' || k.name === 'tab') m.field = (m.field + 1) % fields.length;
      else if (k.name === 'enter') await this.editField(n, fields[m.field]!);
    } else if (k.ch === 'j') m.field = (m.field + 1) % fields.length;
    else if (k.ch === 'k') m.field = (m.field - 1 + fields.length) % fields.length;
    else if (k.ch === 'q' || k.ch === 'e') this.mode = { kind: 'normal' };
    this.render();
  }

  private async editField(n: RawNode, f: Field): Promise<void> {
    const back = () => {
      const id = f.key === 'id' ? (this.view.selected ?? n.id) : n.id;
      this.mode = { kind: 'inspect', node: id, field: inspectorFields(this.doc.node(id) ?? n).findIndex((x) => x.key === f.key) };
    };
    const set = (v: unknown) => {
      if (f.key === 'id') {
        if (typeof v !== 'string' || !v.trim()) throw new Error('id is required');
        this.doc.renameNode(n.id, v.trim());
        this.view.selected = v.trim();
      } else this.doc.setNodeField(n.id, f.key, v);
      this.doc.seal();
      this.changed();
      back();
    };
    if (f.kind === 'enum') {
      this.mode = { kind: 'menu', title: `${n.id}.${f.key}`, items: [...f.options!.map((o) => ({ label: o, run: () => set(o) })), { label: '(default)', run: () => set(undefined) }] };
      return;
    }
    if (f.kind === 'bool') return set(n[f.key] === true ? undefined : true);
    if (f.kind === 'agent') return this.agentPicker(n, back);
    if (f.key === 'slot' && n.target === 'attach') return this.slotPicker(n, set);
    if (f.kind === 'multiline') return this.editInEditor(n, f, back);
    const cur = n[f.key];
    this.mode = {
      kind: 'input',
      title: `${n.id}.${f.key}`,
      buf: cur === undefined ? '' : typeof cur === 'string' ? cur : Array.isArray(cur) && f.kind === 'list' ? cur.join(', ') : JSON.stringify(cur),
      submit: (t) => set(parseFieldInput(f, t)),
    };
  }

  /** Live picker: workflow agents, repo agents, installed native agents/profiles per provider. */
  private agentPicker(n: RawNode, back: () => void): void {
    const choices = agentChoices(this.o.repo, (this.doc.json.agents as Record<string, { provider?: string }>) ?? {}, (this.o.vopts.repoAgents as Record<string, { provider?: string }>) ?? {});
    this.mode = {
      kind: 'menu',
      title: `Agent for ${n.id}`,
      items: choices.slice(0, 9).map((c) => ({
        label: c.label,
        run: () => {
          this.doc.useAgent(n.id, c.name, c.def);
          this.changed();
          back();
        },
      })),
    };
  }

  /**
   * Attach slots: name the slot after a live agent pane (any Rex session), or type a name. Only the
   * name is saved; the pane is bound when the run starts (--bind), so no block id reaches the file.
   */
  private async slotPicker(n: RawNode, set: (v: unknown) => void): Promise<void> {
    const typed = () => {
      this.mode = { kind: 'input', title: `${n.id}.slot (a name; bind a pane at run: --bind <slot>=<block>)`, buf: String(n.slot ?? n.id), submit: (t) => set(t.trim() || undefined) };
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
        set(r.pane.label.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '') || n.id);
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
    const block = process.env.REX_BLOCK;
    const session = block ? await this.rex.sessionOf(block).catch(() => null) : null;
    if (!block || !session) {
      // Not inside Rex: edit on the bar (newlines as \n).
      this.mode = {
        kind: 'input',
        title: `${n.id}.${f.key} (\\n = newline)`,
        buf: String(n[f.key] ?? '').replace(/\n/g, '\\n'),
        submit: (t) => {
          this.doc.setNodeField(n.id, f.key, parseFieldInput(f, t.replace(/\\n/g, '\n')));
          this.doc.seal();
          this.changed();
          back();
        },
      };
      return;
    }
    const orig = String(n[f.key] ?? '');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-edit-'));
    const file = path.join(dir, `${n.id}.${f.key}.md`);
    fs.writeFileSync(file, orig);
    const r = await this.rex.newSplit(session, block, { label: `edit ${n.id}.${f.key}`, argv: ['/bin/sh', '-c', '${VISUAL:-${EDITOR:-vi}} "$0"', file], cwd: this.o.repo, env: Object.fromEntries(['VISUAL', 'EDITOR'].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) }, 'right');
    const ed = r.block_ids[0];
    if (ed) await this.rex.focus(ed).catch(() => undefined);
    this.flash(`editing ${n.id}.${f.key} in the pane on the right; save and quit the editor to apply`);
    const poll = setInterval(async () => {
      if (this.closed) return clearInterval(poll);
      if (ed && (await this.rex.blockExists(ed).catch(() => false))) return;
      clearInterval(poll);
      try {
        const outcome = this.applyEditorText(n.id, f, orig, fs.readFileSync(file, 'utf8'), back);
        fs.rmSync(dir, { recursive: true, force: true });
        if (outcome === 'updated') this.flash(`${n.id}.${f.key} updated`);
      } catch (e) {
        // Keep what the user wrote: the node may have been renamed, deleted or reloaded meanwhile.
        this.flash(`${n.id}.${f.key} not applied: ${(e as Error).message}; your text is kept in ${file}`, true);
      } finally {
        if (block) await this.rex.focus(block).catch(() => undefined);
        this.guard(() => this.render());
      }
    }, 500);
  }

  /**
   * Apply text written in $EDITOR to node `id`'s field. Trailing-newline differences (editors add
   * one) do not count as an edit; the original's final newline, if any, is kept. Throws when the node
   * is gone. Returns to the inspector only if the user is still inspecting that node.
   */
  private applyEditorText(id: string, f: Field, orig: string, written: string, back: () => void): 'updated' | 'unchanged' {
    const norm = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    if (norm(written) === norm(orig)) return 'unchanged';
    const value = norm(written) + (orig.endsWith('\n') ? '\n' : '');
    this.doc.setNodeField(id, f.key, parseFieldInput(f, value));
    this.doc.seal();
    this.changed();
    if (this.mode.kind === 'inspect' && this.mode.node === id) back();
    return 'updated';
  }
}

const HELP = [
  'rex-wf canvas — editing',
  '',
  'mouse     drag a node to move it · drag from its right edge onto a node to connect',
  'arrows    select (hjkl too) · Tab cycles',
  'a         add a node (agent, shell, gate, join, report, end)',
  'd / Del   delete the selected node and its edges',
  'e / Enter inspector: ↑↓ field, Enter edits (prompts open $EDITOR in a split)',
  'c         connect: pick a port, then the target (a cycle becomes a loop back-edge)',
  'x         edges of the selected node: delete, loop bound, when exhausted, label',
  'L         auto-layout (u undoes)',
  'u / U     undo / redo',
  'V         validate (errors show on the nodes too)',
  'R         run it: preview, a pane per attach slot, the task, then confirm',
  's         save now (edits autosave); after a conflict with the file on disk: choose again',
  'q         quit',
  '',
  'press any key',
];
