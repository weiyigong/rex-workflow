/**
 * Phase 3b.2: structural authoring. Every edit re-derives the layout and is one undo step; the file
 * never gets positions. Raw SGR mouse bytes into an EditorApp with no terminal and no Rex.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { PRESETS, type PresetId, presetOf } from '../../src/canvas/presets.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowNodeSchema, edgeId } from '../../src/schema/workflow.ts';
import { type Cell, type Harness, afterAutosave, ch, editorHarness, named, opts, savedFile, tmpFile, toolCell } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
const prevBlock = process.env.REX_BLOCK;
delete process.env.REX_BLOCK;
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
  if (prevBlock !== undefined) process.env.REX_BLOCK = prevBlock;
  delete process.env.REX_BLOCK;
});
const FRESH = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] };
/** start → a, b, c → join → done */
const FAN = {
  version: 1,
  name: 'mine',
  nodes: [{ id: 'start', type: 'start' }, ...['a', 'b', 'c'].map((id) => ({ id, type: 'shell', cmd: 'true' })), { id: 'all', type: 'join' }, { id: 'done', type: 'end' }],
  edges: [...['a', 'b', 'c'].map((to) => ({ from: 'start.out', to })), ...['a', 'b', 'c'].map((n) => ({ from: `${n}.ok`, to: 'all' })), { from: 'all.out', to: 'done' }],
};
const open = (wf: object = FRESH, o: { cols?: number; rows?: number; toolbox?: boolean } = {}): Harness => {
  const h = editorHarness(savedFile(wf), { cols: 140, rows: 45, ...o });
  apps.push(h);
  return h;
};
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const y = (h: Harness, id: string): number => h.a.scene.boxes.get(id).y;
const noUi = (h: Harness) => expect(h.a.doc.json.nodes.filter((n: any) => n.ui?.x !== undefined || n.ui?.y !== undefined)).toEqual([]);
const undoDepth = (h: Harness): number => h.a.doc.history.undoStack.length;
type B = { id: string; x: number; y: number; w: number; h: number };
const overlapping = (h: Harness): string[] => {
  const bs = [...h.a.scene.boxes.values()] as B[];
  return bs.flatMap((a) => bs.filter((b) => a.id < b.id && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => `${a.id}/${b.id}`));
};
/** A `+` is there for the step that is selected, and for no other. */
const slotCell = (h: Harness, at: string, pick: (s: any) => boolean): Cell => {
  h.select(at);
  h.a.render();
  const s = h.a.slotsNow().find(pick);
  if (!s) throw new Error(`no slot\n${h.dump()}`);
  return toScreen(h.a.view, h.a.layout().graph, s.x, s.y);
};
const edgeSlot = (h: Harness, id: string) => slotCell(h, id.split('.')[0]!, (s) => s.kind === 'edge' && s.edge === id);
const branchSlot = (h: Harness, id: string) => slotCell(h, id, (s) => s.kind === 'branch' && s.beside === id);
/** The menu digit for a preset in the open menu. */
const digit = (h: Harness, id: PresetId): string => String((h.a.mode.items.findIndex((i: { label: string }) => i.label === presetOf(id).label) + 1) % 10);

describe('toolbox presets', () => {
  it('each preset is a valid node of an engine type; the file never names the preset', () => {
    for (const p of PRESETS) {
      const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
      const id = doc.addPreset(p);
      const n = doc.node(id)!;
      expect(WorkflowNodeSchema.safeParse(n).success, p.id).toBe(true);
      expect(n).toMatchObject({ type: p.type, ...p.fields });
      expect(n.ui).toBeUndefined();
      expect(JSON.stringify(n)).not.toContain('preset');
      if (p.type === 'shell') expect(Object.keys(n).filter((k) => k === 'cmd' || k === 'argv')).toHaveLength(1);
    }
    expect(PRESETS.map((p) => p.label)).toEqual(['Agent', 'Custom Agent', 'Existing Agent', 'Command', 'Script', 'Test', 'Human Gate', 'Join', 'Wait / Signal', 'Report', 'End']);
    expect(presetOf('existing').fields).toMatchObject({ target: 'attach' });
    expect(presetOf('test').fields).toMatchObject({ role: 'test' });
  });

  it('a new Test step fails until its command is set (it never passes by default)', () => {
    expect(String(presetOf('test').fields!.cmd)).toMatch(/exit 1$/);
  });
});

describe('+ slots', () => {
  it('every forward line has a + with nothing under it; a click asks what to insert and inserts it in one undo step', async () => {
    const h = open();
    const at = edgeSlot(h, 'start.out->done');
    expect([...h.dump().split('\n')[at.y]!][at.x]).toBe('+');
    const before = h.a.doc.text();
    h.click(at);
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Insert into start.out → done' });
    expect(h.a.mode.items.map((i: any) => i.label)).not.toContain('End');
    await h.key(ch(digit(h, 'command')));
    expect(edges(h)).toEqual(['start.out->command_1', 'command_1.ok->done']);
    noUi(h);
    expect(overlapping(h)).toEqual([]);
    expect(undoDepth(h)).toBe(1);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
    await h.key(ch('U'));
    expect(edges(h)).toEqual(['start.out->command_1', 'command_1.ok->done']);
  });

  it('slots sit on free cells for every template: off boxes, labels, arrow heads and other lines', () => {
    for (const t of TEMPLATE_NAMES) {
      const h = open(generateWorkflow(t), { cols: 160, rows: 60 });
      h.a.allRoutes = true;
      h.a.render();
      const scene = h.a.seen;
      // An output that goes to a whole stage has one line, and what a stage says to its join is its frame.
      const forward = scene.routes.filter((r: any) => !r.edge.loop && !r.edge.id.includes('~') && !r.also);
      const slots = h.a.slotsNow();
      expect(slots.filter((s: any) => s.kind === 'edge').map((s: any) => s.edge).sort(), t).toEqual(forward.map((r: any) => r.edge.id).sort());
      for (const s of slots) {
        for (const b of scene.boxes.values()) expect(s.x >= b.x && s.x < b.x + b.w && s.y >= b.y && s.y < b.y + b.h, `${t} ${JSON.stringify(s)}`).toBe(false);
        for (const r of scene.routes) {
          if (r.head.x === s.x && r.head.y === s.y) expect(s.onHead && r.edge.id === s.edge, `${t} ${JSON.stringify(s)}`).toBe(true);
          if (r.label) expect(s.y === r.label.y && s.x >= r.label.x && s.x < r.label.x + r.label.text.length, `${t} ${JSON.stringify(s)}`).toBe(false);
        }
      }
    }
  });

  it('the + under a branch adds a parallel one that meets the others at their join', async () => {
    const h = open(FAN);
    const before = h.a.doc.text();
    h.click(branchSlot(h, 'c'));
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Add in parallel with c' });
    await h.key(ch(digit(h, 'command')));
    expect(edges(h)).toContain('start.out->command_1');
    expect(edges(h)).toContain('command_1.ok->all');
    expect(['a', 'b', 'c', 'command_1'].map((id) => y(h, id))).toEqual([...['a', 'b', 'c', 'command_1'].map((id) => y(h, id))].sort((p, q) => p - q));
    expect(undoDepth(h)).toBe(1);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('a first branch beside a lone step brings its join, in the same undo step', async () => {
    const h = open(FRESH, { toolbox: true });
    h.click(edgeSlot(h, 'start.out->done'));
    await h.key(ch(digit(h, 'command')));
    const before = h.a.doc.text();
    h.drag(toolCell(h, 'agent'), branchSlot(h, 'command_1'));
    expect(edges(h).sort()).toEqual(['agent_1.done->join_1', 'command_1.ok->join_1', 'join_1.out->done', 'start.out->agent_1', 'start.out->command_1']);
    expect(h.a.message.text).toContain('in parallel with command_1');
    expect(overlapping(h)).toEqual([]);
    expect(h.a.doc.validate().ok).toBe(true);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('no branch slot where branches do not meet; dropping an End there is refused, not half done', () => {
    const doc = WorkflowDoc.load(savedFile(generateWorkflow('pair')), opts);
    for (const n of doc.json.nodes) {
      const plan = doc.branchPlan(n.id);
      if (!plan) expect(() => doc.branchPreset(n.id, presetOf('command'))).toThrow(/no parallel branch/);
    }
    expect(doc.canUndo).toBe(false);
    const fan = WorkflowDoc.load(savedFile(FAN), opts);
    expect(() => fan.branchPreset('a', presetOf('end'))).toThrow(/no outputs/);
    expect(fan.canUndo).toBe(false);
    expect(fan.json.nodes).toHaveLength(6);
  });

  it('wherever a branch slot shows in a template, a command added there leaves the workflow valid', () => {
    for (const t of TEMPLATE_NAMES) {
      const wf = generateWorkflow(t);
      const doc = WorkflowDoc.load(savedFile(wf), opts);
      const errors = (w: unknown) => validateWorkflow(w, opts).diagnostics.filter((d) => d.level === 'error').map((d) => `${d.code} ${d.message}`);
      expect(errors(doc.json), t).toEqual([]);
      for (const n of [...doc.json.nodes]) {
        if (!doc.branchPlan(n.id)) continue;
        doc.branchPreset(n.id, presetOf('command'));
        expect(errors(doc.json), `${t} beside ${n.id}`).toEqual([]);
        doc.undo();
      }
    }
  });
});

describe('drag and drop', () => {
  it('a toolbox item dropped on a line goes into it; elsewhere it waits unconnected below the graph', async () => {
    const h = open(FAN, { toolbox: true });
    h.drag(toolCell(h, 'gate'), h.edgeCell('all.out->done'));
    expect(edges(h)).toContain('all.out->gate_1');
    expect(edges(h)).toContain('gate_1.approved->done');
    h.drag(toolCell(h, 'command'), { x: 120, y: 38 });
    expect(edges(h).some((e) => e.includes('command_1'))).toBe(false);
    const bottom = Math.max(...['a', 'b', 'c', 'gate_1', 'done'].map((id) => y(h, id)));
    expect(y(h, 'command_1')).toBeGreaterThan(bottom);
    noUi(h);
    expect(undoDepth(h)).toBe(2);
    // The waiting node goes onto a line, or beside a branch, by dragging it there.
    h.drag(h.cellOf('command_1'), h.edgeCell('gate_1.approved->done'));
    expect(edges(h)).toContain('gate_1.approved->command_1');
    expect(edges(h)).toContain('command_1.ok->done');
    await h.key(ch('u'));
    h.drag(h.cellOf('command_1'), branchSlot(h, 'c'));
    expect(edges(h)).toContain('start.out->command_1');
    expect(edges(h)).toContain('command_1.ok->all');
    expect(overlapping(h)).toEqual([]);
  });

  it('dragging a sibling up or down reorders its rank; the order survives other edits, saving and reopening', async () => {
    const h = open(FAN);
    const before = h.a.doc.text();
    const c = h.cellOf('c');
    const a = h.cellOf('a');
    h.drag(c, { x: a.x + 3, y: a.y - 1 }, { noRelease: true });
    expect(h.dump()).toContain('┄┄┄');
    expect(h.dump()).toContain('release to put c above a');
    h.release(a.x + 3, a.y - 1);
    const order = (g: Harness) => ['a', 'b', 'c'].sort((p, q) => y(g, p) - y(g, q));
    expect(order(h)).toEqual(['c', 'a', 'b']);
    expect(undoDepth(h)).toBe(1);
    noUi(h);
    // Unrelated and nearby edits keep it.
    h.click(edgeSlot(h, 'all.out->done'));
    await h.key(ch(digit(h, 'report')));
    expect(order(h)).toEqual(['c', 'a', 'b']);
    // Before `a`, with + and its key: the step goes first in that branch.
    h.select('a');
    for (const k of [ch('+'), named('tab'), ch(presetOf('command').key)]) await h.key(k);
    expect(edges(h)).toContain('start.out->command_1');
    expect(y(h, 'c')).toBeLessThan(y(h, 'command_1'));
    expect(y(h, 'command_1')).toBeLessThan(y(h, 'b'));
    await h.key(ch('u'));
    await afterAutosave();
    const again = open(h.saved());
    expect(order(again)).toEqual(['c', 'a', 'b']);
    // L resets it; undo goes all the way back.
    await h.key(ch('L'));
    expect(order(h)).toEqual(['a', 'b', 'c']);
    for (let i = 0; i < 3; i++) await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('Esc during a reorder drag, or a drag that ends in place, changes nothing', async () => {
    const h = open(FAN);
    const before = h.a.doc.text();
    h.drag(h.cellOf('c'), h.cellOf('a'), { noRelease: true });
    await h.esc();
    h.release(5, 5);
    expect(h.a.doc.text()).toBe(before);
    const b = h.cellOf('b');
    h.drag(b, { x: b.x + 8, y: b.y });
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.doc.canUndo).toBe(false);
  });

  it('dragging an output handle onto a node connects it', () => {
    const h = open({ ...FAN, edges: FAN.edges.filter((e) => e.from !== 'c.ok') });
    h.drag(h.handleCell('c', 'ok'), h.cellOf('all'));
    expect(edges(h)).toContain('c.ok->all');
    expect(undoDepth(h)).toBe(1);
  });
});

describe('keyboard', () => {
  it('J / K keep the expected way where it is: what lies beside it is ordered on its own', async () => {
    const h = open(generateWorkflow('discuss', {}));
    const before = h.a.doc.text();
    for (const [id, key, where] of [['report', 'J', 'below'], ['aborted', 'K', 'above']] as const) {
      h.a.view.selected = id;
      await h.key(ch(key));
      expect(h.dump()).toContain(`nothing ${where} ${id} to swap with`);
    }
    expect(h.a.doc.text()).toBe(before);
  });

  it('+ inserts after the selection, b adds a branch beside it, J / K reorder', async () => {
    const h = open();
    h.a.view.selected = 'start';
    await h.key(ch('i')); // the details of the step, and no insertion
    expect([h.a.mode.kind, h.a.form.id, undoDepth(h)]).toEqual(['form', 'start', 0]);
    await h.key(named('esc'));
    expect(h.a.mode.kind).toBe('normal');
    await h.key(ch('+'));
    expect(h.dump()).toContain('after: into start.out → done');
    await h.key(ch(presetOf('command').key));
    expect(h.a.view.selected).toBe('command_1');
    expect(edges(h)).toEqual(['start.out->command_1', 'command_1.ok->done']);
    await h.key(ch('b'));
    await h.key(ch(digit(h, 'command')));
    expect(h.a.view.selected).toBe('command_2');
    expect(y(h, 'command_2')).toBeGreaterThan(y(h, 'command_1'));
    await h.key(ch('K'));
    expect(y(h, 'command_2')).toBeLessThan(y(h, 'command_1'));
    await h.key(ch('J'));
    expect(y(h, 'command_2')).toBeGreaterThan(y(h, 'command_1'));
    expect(undoDepth(h)).toBe(4);
    await h.key(ch('J'));
    expect(h.a.message).toMatchObject({ error: true });
  });
});

describe('the file', () => {
  it('opening, resizing, panning, looking at a form and quitting never write it', async () => {
    for (const wf of [FAN, JSON.parse(fs.readFileSync(savedFile(), 'utf8')), generateWorkflow('gated')]) {
      const h = open(wf);
      const file = h.a.o.file as string;
      const text = fs.readFileSync(file, 'utf8');
      const mtime = fs.statSync(file).mtimeMs;
      for (const cols of [80, 100, 160, 60, 200]) {
        h.a.scr.resize(cols, 40);
        h.a.render();
      }
      await h.key(ch('0'));
      await h.key(ch('e'));
      await h.key(named('esc'));
      await afterAutosave();
      await h.key(ch('q'));
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      expect(fs.statSync(file).mtimeMs).toBe(mtime);
    }
  });

  it('a hand-placed file stays hand-placed through edits; L is what converts it', async () => {
    const h = open(JSON.parse(fs.readFileSync(savedFile(), 'utf8')));
    expect(h.a.doc.manualLayout).toBe(true);
    h.click(edgeSlot(h, 'start.out->done'));
    await h.key(ch(digit(h, 'command')));
    expect(h.a.doc.manualLayout).toBe(true);
    expect(overlapping(h)).toEqual([]);
    expect(h.a.slotsNow().some((s: any) => s.kind === 'branch')).toBe(false);
    await h.key(ch('L'));
    expect(h.a.doc.manualLayout).toBe(false);
    expect(h.a.doc.json.nodes.every((n: any) => n.ui === undefined)).toBe(true);
  });

  it('a file with stray positions on some nodes is laid out by structure, and an edit drops the strays', () => {
    const wf = structuredClone(FAN) as any;
    wf.nodes[1].ui = { x: 900, y: 900, color: 'red' };
    const doc = WorkflowDoc.load(savedFile(wf), opts);
    expect(doc.manualLayout).toBe(false);
    doc.deleteEdge(edgeId(doc.json.edges.at(-1)!));
    expect(doc.node('a')!.ui).toEqual({ color: 'red' });
  });
});
