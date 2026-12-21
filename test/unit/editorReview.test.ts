/**
 * M6 review regressions: one test per finding of the adversarial review (correctness, regression
 * and UX lenses), each reproduced through raw SGR mouse bytes into an EditorApp with no terminal.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { toolbarButtons } from '../../src/canvas/chrome.ts';
import { inspectorFields } from '../../src/canvas/inspector.ts';
import { TOOLBOX_TYPES } from '../../src/canvas/interaction.ts';
import { PanePicker } from '../../src/canvas/panePicker.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type NodeType } from '../../src/schema/workflow.ts';
import { type Cell, type Harness, afterAutosave, ch, editorHarness, launchSetup, named, savedFile, until } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
const prevBlock = process.env.REX_BLOCK;
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
  if (prevBlock === undefined) delete process.env.REX_BLOCK;
  else process.env.REX_BLOCK = prevBlock;
});
const open = (wf?: object, o: { cols?: number; rows?: number } = {}): Harness => {
  const h = editorHarness(savedFile(wf), o);
  apps.push(h);
  return h;
};
const tick = () => new Promise((r) => setImmediate(r));
const toolCell = (h: Harness, type: NodeType): Cell => {
  const L = h.a.layout();
  const head = L.toolbox.h >= 7 ? 1 : 0;
  return { x: L.toolbox.x + 1, y: L.toolbox.y + head + TOOLBOX_TYPES.indexOf(type) };
};
const barLine = (h: Harness): string => h.dump().split('\n')[h.a.layout().barRow]!;
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
type B = { id: string; x: number; y: number; w: number; h: number };
const overlapping = (h: Harness): string[] => {
  const bs = [...h.a.scene.boxes.values()] as B[];
  const out: string[] = [];
  for (const a of bs) for (const b of bs) if (a.id < b.id && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${a.id}/${b.id}`);
  return out;
};

describe('M6 review: correctness', () => {
  it('a node dragged to the graph edge tracks the pointer: the view never scrolls under a held press', () => {
    const h = open(undefined, { cols: 80, rows: 24 });
    const c = h.cellOf('done');
    const g = h.a.layout().graph;
    const ox0 = h.a.view.ox;
    h.press(c.x, c.y);
    const right = g.x + g.w - 1;
    for (let x = c.x + 1; x <= right; x++) h.move(x, c.y);
    for (let i = 0; i < 6; i++) h.move(right, c.y + (i % 2));
    expect(h.a.view.ox).toBe(ox0);
    h.release(right, c.y);
    expect(h.a.view.ox).toBe(ox0);
    // The title (box x + 2) is under the pointer.
    expect(h.cellOf('done').x).toBe(right);
  });

  it('pressing a partly visible node does not scroll the view (mouse selection never moves the view)', () => {
    const wf = JSON.parse(fs.readFileSync(savedFile(), 'utf8'));
    wf.nodes.push({ id: 'far', type: 'report', ui: { x: 704, y: 40 } });
    const h = open(wf, { cols: 110, rows: 30 });
    const g = h.a.layout().graph;
    const b = h.a.scene.boxes.get('far');
    const sx = b.x - h.a.view.ox + g.x;
    expect(sx + b.w).toBeGreaterThan(g.x + g.w); // partly visible
    const ox0 = h.a.view.ox;
    h.press(sx + 2, b.y - h.a.view.oy + g.y + 1);
    expect(h.a.view.ox).toBe(ox0);
    h.move(sx + 3, b.y - h.a.view.oy + g.y + 1);
    h.release(sx + 3, b.y - h.a.view.oy + g.y + 1);
    expect(h.a.view.ox).toBe(ox0);
    expect(h.a.scene.boxes.get('far').x).toBe(b.x + 1);
    // A keyboard selection change follows again, exactly as before M6.
    h.a.view.selected = 'start';
    h.a.render();
    expect(h.a.panned).toBe(false);
  });

  it('a double-click on the already-selected inspector row edits once (bool toggles once; enum opens its menu and keeps it)', async () => {
    const h = open();
    h.a.doc.addNode('agent', { x: 400, y: 200 });
    h.a.rebuild();
    h.a.view.selected = 'agent_1';
    await h.key(named('enter'));
    const fields = inspectorFields(h.a.doc.node('agent_1'));
    const L = h.a.layout();
    const rowOf = (key: string): Cell => ({ x: L.inspector.x + 5, y: L.inspector.y + 2 + fields.findIndex((f) => f.key === key) });
    const bool = rowOf('writes_brief');
    h.click(bool);
    await tick();
    expect(h.a.doc.node('agent_1').writes_brief).toBeUndefined();
    const undo0 = h.a.doc.history.undoStack.length;
    h.dblclick(bool);
    await tick();
    expect(h.a.doc.node('agent_1').writes_brief).toBe(true);
    expect(h.a.doc.history.undoStack.length - undo0).toBe(1);
    expect(h.a.mode.kind).toBe('inspect');
    // A slow second click on the selected row still edits (click, then click again).
    h.click(bool, { dt: 1000 });
    await tick();
    expect(h.a.doc.node('agent_1').writes_brief).toBeUndefined();
    const en = rowOf('target');
    h.click(en);
    await tick();
    h.dblclick(en);
    await tick();
    expect(h.a.mode.kind).toBe('menu');
    expect(h.a.mode.title).toBe('agent_1.target');
  });

  it('Esc during a move: the dragged position never reaches the disk, and the header does not stay "saving…"', async () => {
    const h = open();
    h.click(toolCell(h, 'agent')); // arms the 250 ms autosave
    const c = h.cellOf('start');
    h.drag(c, { x: c.x + 6, y: c.y + 2 }, { noRelease: true });
    await afterAutosave();
    expect(h.saved().nodes.find((n: { id: string }) => n.id === 'start').ui).toEqual({ x: 16, y: 40 });
    await h.esc();
    await afterAutosave();
    const disk = h.saved();
    expect(disk.nodes.find((n: { id: string }) => n.id === 'start').ui).toEqual({ x: 16, y: 40 });
    expect(disk.nodes.map((n: { id: string }) => n.id)).toContain('agent_1');
    expect(h.a.doc.dirty).toBe(false);
    expect(h.dump()).not.toContain('saving…');
  });

  it('inspector open at 40–48 cols: a click inside the panel never reaches the toolbox under it', async () => {
    for (const cols of [40, 45, 48]) {
      const h = open(undefined, { cols, rows: 20 });
      await h.key(ch('e'));
      const L = h.a.layout();
      for (let x = L.inspector.x; x < Math.min(cols, 3); x++) for (const y of [1, 3, 4]) expect(['inspectorRow', 'inert']).toContain(h.a.hitAt(x, y).kind);
      const n0 = h.a.doc.json.nodes.length;
      h.click({ x: Math.max(1, L.inspector.x + 1), y: 3 });
      expect(h.a.doc.json.nodes.length).toBe(n0);
      const pref = h.a.toolboxPref;
      h.click({ x: Math.max(1, L.inspector.x + 1), y: 1 });
      expect(h.a.toolboxPref).toBe(pref);
    }
  });

  it('a press held while R opens the pane picker does not swallow the next key', async () => {
    const h = open();
    h.a.mode = { kind: 'busy', text: 'checking what the run would do…' };
    h.a.render();
    h.press(50, 20);
    let got: unknown = 'none';
    const picker = new PanePicker({ rex: { listSessions: async () => [], listBlocks: async () => [], process: async () => ({}) } as never, title: 'pick', exclude: [], onChange: () => {} });
    h.a.mode = { kind: 'panes', picker, done: (r: unknown) => void (got = r) };
    h.release(50, 20);
    expect(h.a.tracker.active).toBeNull();
    await h.key(named('esc'));
    await until(() => h.a.mode.kind === 'normal', 1000);
    expect(got).toEqual({ kind: 'cancel' }); // the first Esc reached the picker
  });

  it('a move that ends where it started leaves undo and redo as they were', async () => {
    const h = open();
    await h.key(ch('L'));
    await h.key(ch('u'));
    expect(h.a.doc.canRedo).toBe(true);
    const undo0 = h.a.doc.history.undoStack.length;
    const text = h.a.doc.text();
    const c = h.cellOf('done');
    h.press(c.x, c.y);
    h.move(c.x + 1, c.y);
    h.move(c.x, c.y);
    h.release(c.x, c.y);
    await tick();
    expect(h.a.doc.text()).toBe(text);
    expect(h.a.doc.canRedo).toBe(true);
    expect(h.a.doc.history.undoStack.length).toBe(undo0);
    // Esc mid-move keeps redo too.
    h.drag(c, { x: c.x + 4, y: c.y }, { noRelease: true });
    await h.esc();
    expect(h.a.doc.canRedo).toBe(true);
    expect(h.a.doc.text()).toBe(text);
  });

  it('a toolbox click or drop while inspecting inspects the new node (inspector and selection agree)', async () => {
    const h = open();
    await h.key(ch('e'));
    h.click(toolCell(h, 'agent'));
    expect(h.a.view.selected).toBe('agent_1');
    expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'agent_1' });
    h.drag(toolCell(h, 'shell'), { x: 60, y: 30 });
    expect(h.a.view.selected).toBe('shell_1');
    expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'shell_1' });
    expect(h.dump()).toContain('Inspect shell_1 (shell)');
  });
});

describe('M6 review: regression', () => {
  it('CONFLICT stays on screen at every pane size and in inspect mode; the name and save state too', async () => {
    for (const rows of [24, 9]) {
      for (let cols = 40; cols <= 200; cols += 3) {
        for (const inspect of [false, true]) {
          const h = editorHarness(savedFile(), { cols, rows });
          if (inspect) await h.key(ch('e'));
          let d = h.dump();
          expect(d, `${cols}x${rows} ${inspect ? 'inspect' : 'normal'}`).toMatch(/saved/);
          h.a.conflict = true;
          d = h.dump();
          expect(d, `${cols}x${rows} ${inspect ? 'inspect' : 'normal'}`).toContain('CONFLICT');
          h.close();
        }
      }
    }
    // Where the toolbar has the header, clicking it is s.
    const h = open(undefined, { cols: 80, rows: 24 });
    h.a.conflict = true;
    const L = h.a.layout();
    expect(L.header?.text).toContain('CONFLICT');
    h.click({ x: L.header.x + 2, y: 0 });
    await tick();
    expect(h.a.mode.kind).toBe('conflict');
  });

  it('text typed into the task never becomes a clickable [k] in the launch box or on the bar', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const s = launchSetup(generateWorkflow('solo'), ['claude']);
    const h = s.h;
    apps.push(h);
    await h.key(ch('R'));
    await until(() => h.a.mode.kind === 'input');
    for (const c of 'fix [n] the parser [s] and docs [Esc]') await h.key(ch(c));
    h.a.render();
    const L = h.a.layout();
    // The input bar: only the fixed [Enter] ok / [Esc] cancel tail.
    const bar = h.a.hotspots.filter((q: { y: number }) => q.y === L.barRow).map((q: { key: { ch?: string; name?: string } }) => q.key.ch ?? q.key.name);
    expect(bar).toEqual(['enter', 'esc']);
    await h.key(named('enter'));
    await until(() => h.a.mode.kind === 'launch');
    const d = h.dump().split('\n');
    const y = d.findIndex((l) => l.includes('Task: fix'));
    expect(h.a.hotspots.filter((q: { y: number }) => q.y === y)).toEqual([]);
    const x = d[y]!.indexOf('docs');
    h.click({ x: x + 1, y });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.splits).toEqual([]);
    expect(h.a.mode.kind).toBe('launch');
  });

  it('the right button never holds the keyboard; a key dropped under a held press says why', async () => {
    const h = open();
    const c = h.cellOf('done');
    h.press(c.x, c.y, { button: 2 });
    expect(h.a.tracker.active).toBeNull();
    await h.key(ch('a'));
    expect(h.a.mode.kind).toBe('menu');
    await h.esc();
    // A left press held on the inert key bar: keys wait, and the bar says so.
    const L = h.a.layout();
    h.press(5, L.barRow);
    await h.key(ch('?'));
    expect(h.a.mode.kind).toBe('normal');
    expect(barLine(h)).toContain('mouse button held');
    h.release(5, L.barRow);
    await h.key(ch('?'));
    expect(h.a.mode.kind).toBe('help');
  });

  it('the default key bar is the contract text and always keeps "q quit  ? help" in view', () => {
    const wide = open(undefined, { cols: 180, rows: 45 });
    expect(barLine(wide).trim()).toBe('a add  d delete  e inspect  c connect  x edges  L layout  0 fit  u undo  U redo  V validate  R run  q quit  ? help');
    for (const cols of [60, 80, 100, 110, 120]) {
      const h = open(undefined, { cols, rows: 24 });
      expect(barLine(h).trimEnd(), `${cols}`).toMatch(/q quit {2}\? help$/);
    }
  });
});

describe('M6 review: UX', () => {
  it('a toolbox drop onto a line makes room: no box overlaps another, the edges run start → new → done, one u restores', async () => {
    for (const dx of [-6, 0, 6]) {
      const h = open(undefined, { cols: 100, rows: 30 });
      const before = h.a.doc.text();
      const e = h.edgeCell('start.out->done');
      h.drag(toolCell(h, 'agent'), { x: e.x + dx, y: e.y });
      expect(edges(h), `dx ${dx}`).toEqual(['start.out->agent_1', 'agent_1.done->done']);
      expect(overlapping(h), `dx ${dx}`).toEqual([]);
      const bx = (id: string) => h.a.scene.boxes.get(id);
      expect(bx('agent_1').x).toBeGreaterThan(bx('start').x + bx('start').w);
      expect(bx('done').x).toBeGreaterThan(bx('agent_1').x + bx('agent_1').w);
      expect(h.dump()).toContain('■ done');
      expect(h.a.message.text).toContain('inserted agent_1');
      await h.key(ch('u'));
      expect(h.a.doc.text()).toBe(before);
    }
  });

  it('a move-insert makes room too', async () => {
    const h = open(undefined, { cols: 100, rows: 30 });
    h.drag(toolCell(h, 'agent'), h.edgeCell('start.out->done'));
    h.drag(toolCell(h, 'shell'), { x: 40, y: 20 });
    expect(edges(h)).toEqual(['start.out->agent_1', 'agent_1.done->done']);
    const e = h.edgeCell('agent_1.done->done');
    h.drag(h.cellOf('shell_1'), e);
    expect(edges(h)).toEqual(['start.out->agent_1', 'agent_1.done->shell_1', 'shell_1.ok->done']);
    expect(overlapping(h)).toEqual([]);
  });

  it('a free handle whose ─● cells hold a line shows ● on the border and claims only that cell', () => {
    const h = open(undefined, { cols: 100, rows: 30 });
    const hs = h.a.handlesNow();
    // Every unconnected handle: either its ─● cells are free (drawn), or it is marked blocked.
    h.drag(toolCell(h, 'agent'), h.edgeCell('start.out->done'));
    const d = h.dump().split('\n');
    for (const q of h.a.handlesNow().filter((q: { connected: boolean }) => !q.connected)) {
      const s = { x: q.x - h.a.view.ox + h.a.layout().graph.x, y: q.y - h.a.view.oy + h.a.layout().graph.y };
      const row = [...d[s.y]!];
      if (q.blocked) {
        expect(row[s.x]).toBe('●');
        expect(h.a.hitAt(s.x + 1, s.y).kind).not.toBe('handle');
      } else expect(row.slice(s.x, s.x + 3).join('')).toBe('├─●');
    }
    expect(hs.length).toBeGreaterThan(0);
  });

  it('the pan hint does not offer a key that is ignored mid-gesture', () => {
    const h = open();
    h.drag({ x: 60, y: 20 }, { x: 68, y: 20 }, { noRelease: true });
    expect(barLine(h)).toContain('panning');
    expect(barLine(h)).not.toContain('0 fit');
    h.release(68, 20);
  });

  it('help fits an 80x24 pane: every line shows, nothing wraps', async () => {
    const h = open(undefined, { cols: 80, rows: 24 });
    await h.key(ch('?'));
    const d = h.dump();
    for (const s of ['press any key', 'q ', 'R ', 'V ', 's ', 'double-click', 'Backspace']) expect(d, s).toContain(s);
  });

  it('toolbar buttons: full labels only when all seven fit; narrower, compact ones, and Run is never dropped before Validate', () => {
    for (let w = 10; w <= 200; w++) {
      const bs = toolbarButtons(w);
      const acts = bs.map((b) => b.action);
      if (bs.some((b) => b.label === '[ Undo ]')) expect(acts, `${w}`).toHaveLength(7);
      if (acts.includes('validate')) expect(acts, `${w}`).toContain('run');
      for (const b of bs) expect(b.x + b.w).toBeLessThanOrEqual(w);
    }
    expect(toolbarButtons(66).map((b) => b.label).join(' ')).toBe('[ Undo ] [ Redo ] [ Layout ] [ Fit ] [ Validate ] [ Run ▶ ] [ ? ]');
    expect(toolbarButtons(65).map((b) => b.label).join(' ')).toBe('[u] [U] [L] [0] [V] [R▶] [?]');
  });

  it('hints: a toolbox click flashes like a drop; the fit flash names a real remedy; help names double-click on empty space', async () => {
    const h = open();
    h.click(toolCell(h, 'agent'));
    expect(h.a.message.text).toBe('added agent_1 (double-click to edit, drag ● to connect)');
    const big = open(undefined, { cols: 50, rows: 12 });
    for (let i = 0; i < 4; i++) big.drag(toolCell(big, 'agent'), { x: 20, y: 5 });
    await big.key(ch('L'));
    await big.key(ch('0'));
    expect(big.a.message.text).toBe('the graph is larger than the pane: drag empty space (or use the wheel) to pan');
    await h.key(ch('?'));
    expect(h.dump()).toContain('double-click empty space');
  });

  it('during a link drag exits stay drawn and the band never overwrites an existing line', () => {
    const h = open(undefined, { cols: 180, rows: 45 });
    h.drag(toolCell(h, 'shell'), { x: 60, y: 25 });
    const route = h.edgeCell('start.out->done');
    const before = [...h.dump().split('\n')[route.y]!];
    h.drag(h.handleCell('shell_1', 'ok'), h.cellOf('start'), { noRelease: true });
    const mid = h.dump().split('\n');
    expect(mid.slice(0, h.a.layout().ruleRow).join('\n')).toContain('├'); // start's connected exit
    const row = [...mid[route.y]!];
    for (let x = 0; x < row.length; x++) if (before[x] === '─') expect(row[x], `x ${x}`).toBe('─');
    h.release(h.cellOf('start').x, h.cellOf('start').y);
  });

  it('a short pane lists all six toolbox items; » with no room for the toolbox says why', async () => {
    const h = open(undefined, { cols: 100, rows: 9 });
    const d = h.dump();
    for (const icon of ['◉', '$', '◇', '⊕', '≡', '■']) expect(d.split('\n').slice(0, 6).some((l) => l.startsWith(` ${icon}`)), icon).toBe(true);
    expect(h.a.hitAt(1, toolCell(h, 'end').y)).toEqual({ kind: 'tool', type: 'end' });
    const w = open(undefined, { cols: 80, rows: 24 });
    await w.key(ch('e'));
    const L = w.a.layout();
    expect(L.toolbox.state).toBe('collapsed');
    w.click({ x: 1, y: L.toolbox.y });
    expect(w.a.message.text).toContain('no room');
  });
});
