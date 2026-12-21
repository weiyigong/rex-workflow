/**
 * M6 Codex review regressions: one test per fixed finding, through raw SGR mouse bytes into an
 * EditorApp with no terminal and no Rex (the fake clock tells double-clicks).
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { editorLayout, hotspotAt } from '../../src/canvas/chrome.ts';
import { TOOLBOX_TYPES } from '../../src/canvas/interaction.ts';
import { routeCells } from '../../src/canvas/layout.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type NodeType } from '../../src/schema/workflow.ts';
import { type Cell, type Harness, ch, editorHarness, launchSetup, named, savedFile, until } from './helpers/editorHarness.ts';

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
const launch = (wf: Record<string, unknown>) => {
  process.env.REX_BLOCK = 'b-editor';
  const s = launchSetup(wf, ['claude']);
  apps.push(s.h);
  return s;
};
const tick = () => new Promise((r) => setImmediate(r));
const toolCell = (h: Harness, type: NodeType): Cell => {
  const L = h.a.layout();
  const head = L.toolbox.h >= 7 ? 1 : 0;
  return { x: L.toolbox.x + 1, y: L.toolbox.y + head + TOOLBOX_TYPES.indexOf(type) };
};
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const isKey = (k: any, name: string) => (k.kind === 'key' ? k.name === name : k.ch === name);
const hotspot = (h: Harness, pred: (k: any, hs: any) => boolean): Cell => {
  h.a.render();
  const hs = h.a.hotspots.find((q: any) => pred(q.key, q));
  if (!hs) throw new Error(`no hotspot:\n${h.dump()}`);
  return { x: hs.x + 1, y: hs.y };
};
type B = { id: string; x: number; y: number; w: number; h: number };
const overlapping = (h: Harness): string[] => {
  h.a.render();
  const bs = [...h.a.scene.boxes.values()] as B[];
  const out: string[] = [];
  for (const a of bs) for (const b of bs) if (a.id < b.id && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) out.push(`${a.id}/${b.id}`);
  return out;
};
/** The fresh start → done document with its name (and nothing else) changed. */
const fresh = (name: string) => ({ ...JSON.parse(fs.readFileSync(savedFile(), 'utf8')), name });

describe('Codex M6 review: dialogs and hotspots', () => {
  it('[P1] a double-click on [Enter] ok in the R task prompt does not also press the Start that replaced it', async () => {
    const { h, splits } = launch({ ...generateWorkflow('solo'), name: 'test-project-name' });
    await h.key(ch('R'));
    await until(() => h.a.mode.kind === 'input');
    h.feed('hi');
    const ok = hotspot(h, (k) => isKey(k, 'enter'));
    h.dblclick(ok);
    await tick();
    expect(h.a.mode.kind).toBe('launch');
    // The second click did land on a Start control of the new dialog (the bar's [Enter/S] start).
    h.a.render();
    expect(hotspotAt(h.a.hotspots, ok.x, ok.y)?.key).toMatchObject({ kind: 'key', name: 'enter' });
    await new Promise((r) => setTimeout(r, 50));
    expect(splits).toEqual([]);
    // A deliberate click later still starts it.
    h.click(ok);
    await until(() => splits.length === 1);
  });

  it('[P1] a double-click on an edge row of a three-edge x menu opens its submenu and deletes nothing', async () => {
    const h = open();
    const id = h.a.doc.addNode('shell', { x: 400, y: 300 });
    h.a.doc.connect('start', 'out', id);
    h.a.doc.connect(id, 'ok', 'done');
    h.a.doc.connect(id, 'fail', 'done');
    h.a.rebuild();
    h.click(h.cellOf(id));
    await h.key(ch('x'));
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: `Edges of ${id}` });
    expect(h.a.mode.items).toHaveLength(3);
    const before = edges(h);
    const row = hotspot(h, (k) => isKey(k, '1'));
    h.dblclick({ x: Math.floor(h.a.scr.cols / 2), y: row.y });
    await tick();
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Edge start.out->shell_1' });
    expect(edges(h)).toEqual(before);
  });

  it('[P2] a 40x7 launch box: only the key hints it draws are clickable, never a [s] in the workflow name', async () => {
    const { h, splits } = launch({ ...generateWorkflow('solo'), name: 'normal-[s]-one' });
    h.a.scr.resize(40, 7);
    await h.key(ch('R'));
    await until(() => h.a.mode.kind === 'input');
    for (const c of 'go') await h.key(ch(c));
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('launch');
    const lines = h.dump().split('\n');
    const y = lines.findIndex((l) => l.includes('normal-[s]'));
    expect(y).toBeGreaterThanOrEqual(0);
    expect(lines.join('\n')).not.toContain('Start');
    h.click({ x: lines[y]!.indexOf('[s]') + 1, y });
    await tick();
    expect(h.a.mode.kind).toBe('launch');
    await new Promise((r) => setTimeout(r, 50));
    expect(splits).toEqual([]);
  });

  it('[P2] a 70-col Loop prompt: the visible [Enter] ok is clickable though "cancel" is clipped', async () => {
    const h = open(undefined, { cols: 70, rows: 30 });
    h.a.doc.addNode('agent', { x: 120, y: 300 });
    h.a.doc.addNode('shell', { x: 300, y: 300 });
    h.a.doc.connect('agent_1', 'done', 'shell_1');
    h.a.rebuild();
    h.drag(h.handleCell('shell_1', 'fail'), h.cellOf('agent_1'));
    expect(h.a.mode).toMatchObject({ kind: 'input', title: 'Loop shell_1.fail->agent_1: max traversals' });
    const bar = h.dump().split('\n')[h.a.layout().barRow]!;
    expect(bar).toContain('[Enter] ok');
    expect(bar).not.toContain('cancel');
    h.click(hotspot(h, (k) => isKey(k, 'enter')));
    await tick();
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.edge('shell_1.fail->agent_1')).toMatchObject({ loop: true, max_traversals: 3 });
  });

  it('[P1] a double-click on a toolbar button that opens a dialog leaves it open ([ Validate ], [ ? ])', async () => {
    const h = open(undefined, { cols: 100, rows: 30 });
    h.a.doc.addNode('shell', { x: 480, y: 300 }); // unconnected, empty cmd: Validate opens its issue menu
    h.a.rebuild();
    const btn = (a: string): Cell => {
      const b = h.a.layout().buttons.find((q: any) => q.action === a);
      return { x: b.x + 1, y: 0 };
    };
    h.dblclick(btn('validate'));
    await tick();
    expect(h.a.mode).toMatchObject({ kind: 'menu' });
    expect(h.a.mode.title).toMatch(/^Invalid/);
    await h.esc();
    h.dblclick(btn('help'));
    await tick();
    expect(h.a.mode.kind).toBe('help');
    await h.esc();
    // A button that opens nothing still acts on each click of a double-click (two undos).
    const t0 = h.a.doc.text();
    h.a.doc.addNode('gate', { x: 480, y: 500 });
    h.a.doc.addNode('report', { x: 480, y: 700 });
    h.a.rebuild();
    h.dblclick(btn('undo'));
    expect(h.a.doc.text()).toBe(t0);
  });

  it('[P3] the compact save status comes from the document, not from the workflow name', () => {
    const toolbar = (h: Harness) => h.dump().split('\n')[0]!;
    const saving = open(fresh('power_saving'), { cols: 80, rows: 24 });
    expect(saving.a.doc.dirty).toBe(false);
    expect(toolbar(saving)).toMatch(/ saved$/);
    expect(toolbar(saving)).not.toContain('saving');
    const conflicts = open(fresh('RESOLVE_CONFLICTS'), { cols: 80, rows: 24 });
    expect(toolbar(conflicts)).not.toContain('CONFLICT');
    expect(conflicts.a.layout().buttons[0].label).toBe('[ Undo ]');
    // A full header naming CONFLICTS is not the clickable conflict header either.
    const L = editorLayout(180, 45, { toolbox: 'auto', inspector: false, head: ' RESOLVE_CONFLICTS · editing mine.json · saved ', status: 'saved' });
    expect(L.header!.text).toContain('RESOLVE_CONFLICTS');
    const wide = open(fresh('RESOLVE_CONFLICTS'), { cols: 180, rows: 45 });
    const hd = wide.a.layout().header;
    wide.click({ x: hd.x + 3, y: 0 });
    expect(wide.a.mode.kind).toBe('normal');
    expect(wide.a.message).toBeNull();
  });
});

describe('Codex M6 review: drops and drags', () => {
  it('[P2] dropping Report on a dotted exhaustion route right under b.ok→done inserts nothing and leaves b.ok alone', () => {
    const h = open({
      version: 1,
      name: 'mine',
      nodes: [
        { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
        { id: 'a', type: 'shell', cmd: 'true', ui: { x: 160, y: 40 } },
        { id: 'b', type: 'shell', cmd: 'true', ui: { x: 360, y: 40 } },
        { id: 'done', type: 'end', ui: { x: 720, y: 40 } },
      ],
      edges: [
        { from: 'start.out', to: 'a' },
        { from: 'a.ok', to: 'b' },
        { from: 'b.ok', to: 'done' },
        { from: 'b.fail', to: 'a', loop: true, max_traversals: 2, on_exhausted: 'done' },
      ],
    });
    h.a.render();
    const scene = h.a.scene;
    const ok = scene.routes.find((r: any) => r.edge.id === 'b.ok->done');
    const ex = scene.routes.find((r: any) => r.edge.id.includes('~exhausted'));
    const okCells = new Set(routeCells(ok.points).map(([x, y]: [number, number]) => `${x},${y}`));
    const inBox = (x: number, y: number) => [...scene.boxes.values()].some((b: any) => x >= b.x - 1 && x <= b.x + b.w && y >= b.y && y < b.y + b.h);
    // A cell of the dotted route, off every box and every other line, with b.ok→done one row away.
    const [sx, sy] = routeCells(ex.points).find(([x, y]: [number, number]) => !okCells.has(`${x},${y}`) && !inBox(x, y) && (okCells.has(`${x},${y - 1}`) || okCells.has(`${x},${y + 1}`)))!;
    const at = toScreen(h.a.view, h.a.layout().graph, sx, sy);
    const before = edges(h);
    h.drag(toolCell(h, 'report'), at);
    expect(h.a.doc.node('report_1')).toBeTruthy();
    expect(edges(h)).toEqual(before);
    expect(h.a.message.error).toBe(true);
    expect(h.a.message.text).toContain('not inserted');
  });

  it('[P2] releasing an isolated node over the toolbox never inserts it into a line hidden behind it', () => {
    const h = open();
    h.a.doc.addNode('shell', { x: 480, y: 300 });
    h.a.rebuild();
    h.a.render();
    const g = h.a.layout().graph;
    const r = h.a.scene.routes.find((q: any) => q.edge.id === 'start.out->done');
    const cells = routeCells(r.points);
    const [rx, ry] = cells[cells.length - 2]!;
    // Pan so that route cell sits under the toolbox's Gate row column 6.
    const tool = toolCell(h, 'gate');
    h.a.view.ox = rx - (6 - g.x);
    h.a.view.oy = ry - (tool.y - g.y);
    h.a.panned = true;
    h.a.followed = h.a.view.selected;
    h.a.render();
    const p = toScreen(h.a.view, g, rx, ry);
    expect(p.x).toBeLessThan(g.x); // the line runs on behind the toolbox
    expect(p.y).toBe(tool.y);
    const before = edges(h);
    h.drag(h.cellOf('shell_1'), p);
    expect(edges(h)).toEqual(before);
  });

  it('[P2] the wheel during a link drag does not change what the release connects', () => {
    const h = open({
      version: 1,
      name: 'mine',
      nodes: [
        { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
        { id: 'x', type: 'shell', cmd: 'true', ui: { x: 240, y: 40 } },
        { id: 'y', type: 'shell', cmd: 'true', ui: { x: 240, y: 160 } },
      ],
      edges: [],
    });
    const to = h.cellOf('x');
    h.drag(h.handleCell('start', 'out'), to, { noRelease: true });
    expect(h.dump().split('\n')[h.a.layout().barRow]).toContain('Connect start.out → x');
    for (let i = 0; i < 3; i++) h.wheel(to, 1);
    h.release(to.x, to.y);
    expect(edges(h)).toEqual(['start.out->x']);
  });

  it('[P2] a double-click add on an unpositioned workflow lands where clicked; one u restores the exact text', async () => {
    const wf = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] };
    const h = open(wf, { cols: 90, rows: 30 });
    const before = h.a.doc.text();
    h.dblclick({ x: 72, y: 15 });
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Add node' });
    await h.key(ch('1'));
    expect(h.cellOf('agent_1')).toEqual({ x: 72, y: 15 });
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.doc.canUndo).toBe(false);

    // A toolbox click places it right of the selection (the nearest free place: done is in the way).
    const k = open(wf, { cols: 90, rows: 30 });
    const t0 = k.a.doc.text();
    k.a.render();
    const s = k.a.scene.boxes.get('start');
    k.click(toolCell(k, 'shell'));
    k.a.render();
    const b = k.a.scene.boxes.get('shell_1');
    expect(b.y).toBe(s.y);
    expect(b.x).toBeGreaterThan(s.x + s.w);
    expect(overlapping(k)).toEqual([]);
    expect(k.a.scene.boxes.get('start')).toMatchObject({ x: s.x, y: s.y });
    await k.key(ch('u'));
    expect(k.a.doc.text()).toBe(t0);
  });

  it('[P2] after Fit, a drop in the margin left of / above scene cell 1 lands exactly at the drop point', async () => {
    const h = open(undefined, { cols: 100, rows: 25 });
    const before = h.a.doc.text();
    await h.key(ch('0'));
    h.a.render();
    const start0 = h.cellOf('start');
    const at = { x: 25, y: 3 };
    h.drag(toolCell(h, 'agent'), at);
    expect(h.cellOf('agent_1')).toEqual(at);
    expect(h.cellOf('start')).toEqual(start0); // the screen does not jump
    expect(overlapping(h)).toEqual([]);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('[P2] after Fit, a double-click add and a toolbox click land where shown and nothing else moves', async () => {
    const h = open(undefined, { cols: 100, rows: 25 });
    const before = h.a.doc.text();
    await h.key(ch('0'));
    h.a.render();
    const start0 = h.cellOf('start');
    const view0 = { ox: h.a.view.ox, oy: h.a.view.oy };
    expect(view0.ox).toBeLessThan(0); // Fit centred the graph: the view starts in the margin
    for (const at of [{ x: 60, y: 18 }, { x: 25, y: 3 }]) {
      h.dblclick(at);
      expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Add node' });
      await h.key(ch(String(TOOLBOX_TYPES.indexOf('shell') + 1)));
      const id = h.a.view.selected;
      expect(h.cellOf(id)).toEqual(at);
      expect(h.cellOf('start')).toEqual(start0);
    }
    expect(overlapping(h)).toEqual([]);
    await h.key(ch('u'));
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);

    const k = open(undefined, { cols: 100, rows: 25 });
    await k.key(ch('0'));
    k.a.render();
    const s0 = k.cellOf('start');
    k.click(toolCell(k, 'shell'));
    expect(k.cellOf('start')).toEqual(s0);
  });

  it('[P2] a toolbox click never stacks the new box on another one (with or without a selection)', () => {
    const h = open(undefined, { cols: 100, rows: 30 });
    h.click(h.cellOf('start'));
    expect(h.a.view.selected).toBe('start');
    h.click(toolCell(h, 'shell'));
    expect(h.a.doc.node('shell_1')).toBeTruthy();
    expect(overlapping(h)).toEqual([]);
    h.dblclick(h.cellOf('done'));
    expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'done' });

    const k = open(undefined, { cols: 100, rows: 30 });
    k.a.view.selected = null;
    k.a.render();
    k.click(toolCell(k, 'gate'));
    expect(k.a.doc.node('gate_1')).toBeTruthy();
    expect(overlapping(k)).toEqual([]);
  });

  it('[P2] a drop on an existing node does not stack: both stay visible and hit-test as themselves', async () => {
    const h = open();
    h.drag(toolCell(h, 'shell'), h.cellOf('done'));
    expect(h.a.doc.node('shell_1')).toBeTruthy();
    expect(overlapping(h)).toEqual([]);
    h.dblclick(h.cellOf('shell_1'));
    expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'shell_1' });
    await h.esc();
    h.dblclick(h.cellOf('done'));
    expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'done' });
    await h.esc();
    // A node moved onto another one does not stack either.
    h.drag(h.cellOf('start'), h.cellOf('done'));
    expect(overlapping(h)).toEqual([]);
  });

  it('[P3] a middle-button pan applies the release cell (coalesced motion)', () => {
    const h = open();
    h.a.render();
    const ox = h.a.view.ox;
    h.press(60, 20, { button: 1 });
    h.move(62, 20, { button: 1 });
    h.release(70, 20, { button: 1 });
    expect(h.a.view.ox).toBe(ox - 10);
  });
});
