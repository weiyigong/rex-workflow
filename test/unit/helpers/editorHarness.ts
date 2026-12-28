/**
 * M6 test harness: an EditorApp with no terminal and no Rex, wired exactly as `run()` wires it, fed
 * raw SGR mouse bytes through `term.feed` (DESIGN-M6 §8). Cells are 0-based screen cells; the
 * feeders turn them into the 1-based SGR reports a terminal sends.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowDoc } from '../../../src/canvas/editor.ts';
import { EditorApp } from '../../../src/canvas/editorApp.ts';
import { routeCells } from '../../../src/canvas/layout.ts';
import { type PresetId, toolboxRows } from '../../../src/canvas/presets.ts';
import { type Key, Term } from '../../../src/canvas/term.ts';
import { toScreen } from '../../../src/canvas/viewport.ts';
import type { ProviderProbe } from '../../../src/engine/providers/detect.ts';
import type { ProgramRecord } from '../../../src/engine/rexClient.ts';
import { PROVIDERS, type Provider } from '../../../src/schema/agents.ts';

export const opts = { forkProviders: ['claude'] as const };

export const tmpFile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-m6-')), '.rex-wf', 'workflows', 'mine.json');

/** start → done as a pre-3b file saved it: hand-placed (drags move boxes). */
export const MANUAL = {
  version: 1,
  name: 'mine',
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'done', type: 'end', ui: { x: 240, y: 40 } },
  ],
  edges: [{ from: 'start.out', to: 'done' }],
};

/** Screen cell of a toolbox item (its icon); the harness must have it open (`toolbox`). */
export function toolCell(h: Harness, preset: PresetId): Cell {
  const T = h.a.layout().toolbox;
  const i = toolboxRows(T.h).findIndex((r) => r.kind === 'item' && r.preset.id === preset);
  return { x: T.x + 1, y: T.y + i };
}

/** A saved workflow file: `wf`, or the fresh start → done document. */
export function savedFile(wf?: object): string {
  const file = tmpFile();
  if (wf) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n');
    return file;
  }
  return savedFile(MANUAL);
}

export const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
export const named = (name: 'enter' | 'esc' | 'tab' | 'backtab' | 'up' | 'down' | 'left' | 'right' | 'backspace' | 'delete'): Key => ({ kind: 'key', name, shift: false });

export interface Cell {
  x: number;
  y: number;
}

export interface Harness {
  a: any;
  log: string[];
  clock: { t: number };
  /** Raw bytes into the terminal parser (keys too). */
  feed(s: string): void;
  /** Left press; the fake clock first advances `dt` ms (default 1000: never a double click by accident). */
  press(x: number, y: number, o?: { button?: number; dt?: number }): void;
  move(x: number, y: number, o?: { button?: number }): void;
  release(x: number, y: number, o?: { button?: number }): void;
  click(c: Cell, o?: { dt?: number }): void;
  /** Two clicks `gap` ms apart (default 200). */
  dblclick(c: Cell, gap?: number): void;
  /** Press at `a`, move in `steps` cells-steps to `b`, release there (optionally stopping before the release). */
  drag(a: Cell, b: Cell, o?: { steps?: number; button?: number; noRelease?: boolean }): void;
  wheel(c: Cell, d: -1 | 1): void;
  /** A key through onKey (Esc this way: a lone ESC byte waits for a sequence). */
  key(k: Key): Promise<void>;
  esc(): Promise<void>;
  /** The cell of `text` on screen, `after` another text when given: what to click. */
  textCell(text: string, after?: string): Cell;
  /** In the open form: put the cursor on control `key` and press Enter. */
  use(key: string): Promise<void>;
  /** In the open form: replace the (one-line) text of `key` by typing. */
  fill(key: string, text: string): Promise<void>;
  /** What the open form says, its lines joined (long ones wrap) and the borders and extra blanks left out. */
  formText(): string;
  /** What control `key` of the open form shows now. */
  value(key: string): unknown;
  /** Select a node as the keyboard does (a click opens its form). */
  select(id: string): void;
  /** Screen cell of a node's icon, after a render. */
  cellOf(id: string): Cell;
  /** Screen cell to press for a handle: the `●` of an unconnected one, the border of a connected one. */
  handleCell(id: string, port: string): Cell;
  /** A screen cell on an edge's route, between the boxes. */
  edgeCell(edgeId: string): Cell;
  dump(): string;
  /** The rows above the info line. */
  graphText(): string;
  saved(): Record<string, any>;
  close(): void;
}

export function editorHarness(file: string, o: { cols?: number; rows?: number; repo?: string; bin?: string; detect?: () => ProviderProbe[]; name?: string; toolbox?: boolean } = {}): Harness {
  const log: string[] = [];
  const clock = { t: 1_000_000 };
  const a = new EditorApp({
    file,
    name: o.name ?? 'mine',
    repo: o.repo ?? path.dirname(file),
    bin: o.bin ?? '/nonexistent/rex-wf',
    vopts: opts,
    stderr: (s) => log.push(`stderr:${s}`),
    now: () => clock.t,
    doubleClickMs: 400,
    ...(o.detect ? { detect: o.detect } : {}),
  }) as any;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => log.push(s), off() {} } as unknown as NodeJS.WriteStream);
  a.term.active = true; // as if entered, so leave() writes the restore sequence
  a.scr.resize(o.cols ?? 180, o.rows ?? 45);
  if (o.toolbox) a.toolboxPref = 'open';
  a.followTheme();
  a.listen();
  a.rebuild();
  a.render();
  const sgr = (b: number, x: number, y: number, final: 'M' | 'm') => a.term.feed(`\x1b[<${b};${x + 1};${y + 1}${final}`);
  const h: Harness = {
    a,
    log,
    clock,
    feed: (s) => a.term.feed(s),
    press(x, y, p = {}) {
      clock.t += p.dt ?? 1000;
      sgr(p.button ?? 0, x, y, 'M');
    },
    move(x, y, p = {}) {
      sgr(32 + (p.button ?? 0), x, y, 'M');
    },
    release(x, y, p = {}) {
      sgr(p.button ?? 0, x, y, 'm');
    },
    click(c, p = {}) {
      h.press(c.x, c.y, p);
      h.release(c.x, c.y);
    },
    dblclick(c, gap = 200) {
      h.click(c);
      h.click(c, { dt: gap });
    },
    drag(from, to, p = {}) {
      const steps = p.steps ?? 4;
      const b = p.button ?? 0;
      h.press(from.x, from.y, { button: b });
      for (let i = 1; i <= steps; i++) h.move(Math.round(from.x + ((to.x - from.x) * i) / steps), Math.round(from.y + ((to.y - from.y) * i) / steps), { button: b });
      if (!p.noRelease) h.release(to.x, to.y, { button: b });
    },
    wheel(c, d) {
      sgr(d > 0 ? 65 : 64, c.x, c.y, 'M');
    },
    key: (k) => a.onKey(k),
    esc: () => a.onKey(named('esc')),
    textCell(text, after) {
      const lines = h.dump().split('\n');
      const from = after === undefined ? 0 : lines.findIndex((l) => l.includes(after));
      const y = lines.findIndex((l, i) => i >= from && l.includes(text, i === from && after !== undefined ? l.indexOf(after) + after.length : 0));
      if (from < 0 || y < 0) throw new Error(`no ${JSON.stringify(text)} on screen:\n${lines.join('\n')}`);
      const line = lines[y]!;
      return { x: line.indexOf(text, y === from && after !== undefined ? line.indexOf(after) + after.length : 0) + 1, y };
    },
    async use(key) {
      if (!a.form.view.stops().some((s: any) => s.item.key === key)) throw new Error(`no control ${key}:\n${h.dump()}`);
      a.form.view.focus = key;
      await a.onKey(named('enter'));
    },
    async fill(key, text) {
      if (!a.form.view.stops().some((s: any) => s.item.key === key)) throw new Error(`no control ${key}:\n${h.dump()}`);
      a.form.view.focus = key;
      await a.onKey({ kind: 'char', ch: 'u', ctrl: true, alt: false });
      for (const c of text) await a.onKey(ch(c));
    },
    formText() {
      const lines = h.dump().split('\n');
      const r = a.form.view.rect;
      return lines.slice(r.y, r.y + r.h).map((l) => [...l].slice(r.x + 1, r.x + r.w - 1).join('')).join(' ').replace(/[ │]+/g, ' ');
    },
    value: (key) => a.form.view.stops().find((s: any) => s.item.key === key)?.item.value,
    select(id) {
      a.view.selected = id;
      a.render();
    },
    cellOf(id) {
      a.render();
      const b = a.scene.boxes.get(id);
      if (!b) throw new Error(`no box ${id}`);
      return toScreen(a.view, a.layout().graph, b.x + (b.w > 1 ? 2 : 0), b.y + (b.w > 1 ? 1 : 0));
    },
    handleCell(id, port) {
      a.render();
      const hd = a.handlesNow().find((q: { node: string; port: string }) => q.node === id && q.port === port);
      if (!hd) throw new Error(`no handle ${id}.${port}`);
      return toScreen(a.view, a.layout().graph, hd.x + (hd.connected || hd.blocked ? 0 : a.pixels.on || hd.near ? 1 : 2), hd.y);
    },
    edgeCell(edgeId) {
      a.render();
      const r = a.seen.routes.find((q: { edge: { id: string } }) => q.edge.id === edgeId);
      if (!r) throw new Error(`no route ${edgeId}`);
      const boxes = [...a.scene.boxes.values()] as { x: number; y: number; w: number; h: number }[];
      const free = routeCells(r.points).filter(([x, y]) => !boxes.some((b) => x >= b.x - 1 && x <= b.x + b.w && y >= b.y && y < b.y + b.h));
      const [x, y] = free[Math.floor(free.length / 2)] ?? r.points[0];
      return toScreen(a.view, a.layout().graph, x, y);
    },
    dump() {
      a.render();
      return a.scr.dump();
    },
    graphText() {
      const lines = h.dump().split('\n');
      return lines.slice(0, a.layout().infoRow).join('\n');
    },
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    close() {
      if (a.saveTimer) clearTimeout(a.saveTimer);
      a.saveTimer = null;
      a.closed = true;
    },
  };
  return h;
}

/** Let a pending 250 ms autosave fire. */
export const afterAutosave = () => new Promise((r) => setTimeout(r, 320));

/**
 * The R fixtures of editor.test.ts: a git repo holding `wf`, an app on it, and a fake Rex with three
 * panes (Claude, Codex, zsh) whose newSplit calls are recorded.
 */
export function launchSetup(wf: Record<string, unknown>, providers: Provider[] = ['claude', 'agy']) {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-m6r-')));
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const file = path.join(repo, '.rex-wf', 'workflows', `${String(wf.name)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n');
  const detect = (): ProviderProbe[] => PROVIDERS.map((provider) => ({ provider, installed: providers.includes(provider), path: null }));
  const h = editorHarness(file, { repo, bin: '/abs/bin/rex-wf', detect, name: String(wf.name), cols: 120, rows: 40 });
  const live = new Map([
    ['b-cl', { session: 's1', label: 'Claude', fg: 'claude', pid: 11 }],
    ['b-cx', { session: 's1', label: 'Codex', fg: 'codex', pid: 12 }],
    ['b-sh', { session: 's1', label: 'zsh', fg: 'zsh', pid: 13 }],
  ]);
  const splits: { session: string; block: string; spec: any; dir: string }[] = [];
  h.a.rex = {
    listSessions: async () => [{ session_id: 's1', label: 'work' }],
    listBlocks: async (s: string) => [...live].filter(([, p]) => p.session === s).map(([block_id, p]) => ({ block_id, label: p.label, placement: 'placed' })),
    process: async (b: string) => {
      const p = live.get(b);
      if (!p) throw new Error('block not found');
      return { foreground: { pid: p.pid, name: p.fg } };
    },
    programStatus: async (b: string) => {
      const p = live.get(b);
      return p ? [{ state: 'idle', updated_at: '', owner: { pid: p.pid, name: p.fg } } as ProgramRecord] : [];
    },
    blockExists: async (b: string) => live.has(b) || b === 'b-editor',
    sessionOf: async (b: string) => (b === 'b-editor' ? 's1' : (live.get(b)?.session ?? null)),
    newSplit: async (session: string, block: string, spec: any, dir: string) => (splits.push({ session, block, spec, dir }), { block_ids: ['b-run'] }),
  };
  return { h, repo, file, splits };
}

/** Wait until `f()` is truthy (async steps such as R's preview), polling every 10 ms. */
export async function until<T>(f: () => T, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
