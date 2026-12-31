/**
 * M6 mouse authoring (DESIGN-M6 §8, tests 38–65): raw SGR mouse bytes through the terminal parser
 * into an EditorApp with no terminal and no Rex.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { boxSize } from '../../src/canvas/layout.ts';
import { type NodeType } from '../../src/schema/workflow.ts';
import { SpriteLayer } from '../../src/canvas/sprites.ts';
import { cellToPx, dropCell, fitView, toScene } from '../../src/canvas/viewport.ts';
import { launcherArgv } from '../../src/cli/launch.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Cell, type Harness, afterAutosave, ch, editorHarness, launchSetup, named, savedFile, toolCell, until } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
const prevBlock = process.env.REX_BLOCK;
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
  if (prevBlock === undefined) delete process.env.REX_BLOCK;
  else process.env.REX_BLOCK = prevBlock;
});
const open = (wf?: object, o: { cols?: number; rows?: number; toolbox?: boolean } = {}): Harness => {
  const h = editorHarness(savedFile(wf), o);
  apps.push(h);
  return h;
};
const tick = () => new Promise((r) => setImmediate(r));

/** A key on the last row, by its words. */
const keyCell = (h: Harness, words: string): Cell => ({ x: barLine(h).indexOf(words), y: h.a.layout().barRow });
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const nodeIds = (h: Harness): string[] => h.a.doc.json.nodes.map((n: { id: string }) => n.id);
const barLine = (h: Harness): string => h.dump().split('\n')[h.a.layout().barRow]!;
const graphRows = (h: Harness): string => {
  const g = h.a.layout().graph;
  return h.dump().split('\n').slice(g.y, g.y + g.h).map((l) => l.slice(g.x, g.x + g.w)).join('\n');
};
/** What the cells draw of the lines and the cards, on the way of a calm graph: nothing while sprites do. The frame of a stage is not theirs. */
const cardLines = (h: Harness): string => graphRows(h).replace(/╭┄.*┄?╮|╰┄+╯|‹[^╭│\n]*─ |─ [^│\n]*›/g, '').replace(/[^─│╭╮╰╯╌╎▸▴▾◂]/g, '');
/** An empty graph cell, well away from the fresh document's boxes. */
const EMPTY: Cell = { x: 60, y: 20 };
/** Add nodes with the model, then rebuild as an edit would. */
function add(h: Harness, type: NodeType, x: number, y: number): string {
  const id = h.a.doc.addNode(type, { x, y });
  h.a.rebuild();
  h.a.render();
  return id;
}
const hotspot = (h: Harness, pred: (k: any, hs: any) => boolean): Cell => {
  h.a.render();
  const hs = h.a.hotspots.find((q: any) => pred(q.key, q));
  if (!hs) throw new Error(`no hotspot:\n${h.dump()}`);
  return { x: hs.x + 1, y: hs.y };
};
const isKey = (k: any, name: string) => (k.kind === 'key' ? k.name === name : k.ch === name);

describe('M6 toolbox', () => {
  it('toolbox click on ◉ Agent adds agent_1 at the same ui as +, on its own, 1 in a twin app', async () => {
    // Right of done, where nothing is in the way (in the way, the click takes the nearest free place:
    // editorCodex, "a toolbox click never stacks").
    const h = open(undefined, { toolbox: true });
    const twin = open(undefined, { toolbox: true });
    for (const a of [h, twin]) {
      a.a.view.selected = 'done';
      a.a.render();
    }
    h.click(toolCell(h, 'agent'));
    await twin.key(ch('+'));
    await twin.key(named('backtab'));
    await twin.key(ch('1'));
    expect(h.a.doc.node('agent_1')).toBeTruthy();
    expect(h.a.doc.node('agent_1').ui).toEqual(twin.a.doc.node('agent_1').ui);
    expect(h.a.view.selected).toBe('agent_1');
    expect(h.a.doc.text()).toBe(twin.a.doc.text());
  });

  it('toolbox drag of ◉ Agent onto empty canvas: ghost in mid-drag dump; agent_1.ui = cellToPx(dropCell); saved after autosave; one u removes it', async () => {
    const h = open(undefined, { toolbox: true });
    h.drag(toolCell(h, 'agent'), EMPTY, { noRelease: true });
    const mid = h.dump();
    expect(mid).toMatch(/┌┄+┐/);
    expect(mid).toContain('┆ ◉ agent');
    expect(barLine(h)).toContain('Add Agent: release on the canvas');
    const c = toScene(h.a.view, h.a.layout().graph, EMPTY.x, EMPTY.y);
    h.release(EMPTY.x, EMPTY.y);
    expect(h.a.doc.node('agent_1').ui).toEqual(cellToPx(dropCell(c, boxSize({ id: '', type: 'agent', label: 'agent' }))));
    expect(h.a.view.selected).toBe('agent_1');
    expect(h.a.message.text).toBe('added agent_1 (click it to edit, drag ● to connect)');
    expect(h.dump()).not.toContain('┄');
    await afterAutosave();
    expect(h.saved().nodes.map((n: { id: string }) => n.id)).toContain('agent_1');
    await h.key(ch('u'));
    expect(h.a.doc.node('agent_1')).toBeUndefined();
  });

  it('toolbox drag released on toolbox/toolbar: nothing added, flash names the reason', () => {
    const h = open(undefined, { toolbox: true });
    const before = h.a.doc.text();
    h.drag(toolCell(h, 'agent'), toolCell(h, 'end'));
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.message).toMatchObject({ text: 'drag onto the canvas to add', error: true });
    h.a.message = null;
    h.drag(toolCell(h, 'command'), { x: 40, y: 0 });
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.message.text).toBe('drag onto the canvas to add');
  });

  it('toolbox drag of >_ Command onto the start→done line inserts: start.out->command_1, command_1.ok->done; one u restores the exact text; U redoes', async () => {
    const h = open(undefined, { toolbox: true });
    const before = h.a.doc.text();
    const at = h.edgeCell('start.out->done');
    h.drag(toolCell(h, 'command'), at, { noRelease: true });
    const mid = h.dump();
    expect(mid).toContain('✚'); // the line it goes into is highlighted
    h.release(at.x, at.y);
    expect(edges(h)).toEqual(['start.out->command_1', 'command_1.ok->done']);
    expect(h.a.message.text).toBe('inserted command_1 into start.out → done (u undoes)');
    const after = h.a.doc.text();
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
    await h.key(ch('U'));
    expect(h.a.doc.text()).toBe(after);
  });

  it('toolbox drag of ◎ End onto a line creates without inserting and flashes the reason', () => {
    const h = open(undefined, { toolbox: true });
    const at = h.edgeCell('start.out->done');
    h.drag(toolCell(h, 'end'), at, { noRelease: true });
    expect([...h.dump().split('\n')[at.y]!][at.x]).toBe('◎'); // the ghost, on the line
    expect(barLine(h)).toContain('an end node has no outputs');
    h.release(at.x, at.y);
    expect(h.a.doc.json.nodes.filter((n: { type: string }) => n.type === 'end')).toHaveLength(2);
    expect(edges(h)).toEqual(['start.out->done']);
    expect(h.a.message).toMatchObject({ error: true, text: expect.stringContaining('an end node has no outputs') });
  });

  it('toolbox toggle: closed at first (graph x 1), t opens it (20), « closes it; no room under 40 cols', async () => {
    const h = open();
    const L = () => h.a.layout();
    expect(L().graph).toMatchObject({ x: 1, w: 178 });
    await h.key(ch('t'));
    expect(L().graph.x).toBe(20);
    expect(h.dump().split('\n')[2]).toContain('Add nodes «');
    h.click({ x: 5, y: L().toolbox.y });
    expect(L().graph.x).toBe(1);
    await h.key(ch('t'));
    expect(L().graph.x).toBe(20);
    await h.key(ch('t'));
    expect(L().graph.x).toBe(1);
    const small = open(undefined, { cols: 39, rows: 24 });
    await small.key(ch('t'));
    expect(small.a.layout().graph.x).toBe(1);
    expect(small.a.message).toMatchObject({ error: true, text: expect.stringContaining('no room') });
    expect(h.a.doc.canUndo).toBe(false); // toggling is not an edit
  });
});

describe('M6 handles (connect by dragging)', () => {
  it('handle drag from agent_1 done-handle to done: mid-drag dump has ╌ and ◆, bar "Connect agent_1.done → done"; release creates agent_1.done->done with no port menu', () => {
    const h = open();
    add(h, 'agent', 16, 200);
    const from = h.handleCell('agent_1', 'done');
    expect(h.dump().split('\n')[from.y]!.slice(from.x - 2, from.x + 1)).toBe('├─●');
    const to = h.cellOf('done');
    h.drag(from, to, { noRelease: true });
    const mid = h.dump();
    expect(mid).toContain('╌');
    expect(mid).toContain('◆');
    expect(mid).not.toMatch(/[╭╮╰╯]╌|╌[╭╮╰╯]/);
    expect(barLine(h)).toContain('Connect agent_1.done → done');
    h.release(to.x, to.y);
    expect(edges(h)).toContain('agent_1.done->done');
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.message.text).toBe('connected agent_1.done->done');
  });

  it("handle drag from shell_1's fail handle connects shell_1.fail->X (port taken from the handle, no menu)", () => {
    const h = open();
    add(h, 'shell', 120, 200);
    add(h, 'agent', 400, 200);
    h.drag(h.handleCell('shell_1', 'fail'), h.cellOf('agent_1'));
    expect(edges(h)).toContain('shell_1.fail->agent_1');
    expect(h.a.mode.kind).toBe('normal');
  });

  it('legacy right-border press on a non-handle row still opens "Connect X → Y: which port?"; clicking its [1] row connects', () => {
    const h = open();
    add(h, 'agent', 120, 200);
    const b = h.a.scene.boxes.get('agent_1');
    const g = h.a.layout().graph;
    const corner = { x: b.x + b.w - 1 - h.a.view.ox + g.x, y: b.y + b.h - 1 - h.a.view.oy + g.y };
    h.drag(corner, h.cellOf('done'));
    expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Connect agent_1 → done: which port?' });
    h.click(hotspot(h, (k) => isKey(k, '1')));
    expect(edges(h)).toContain(`agent_1.${h.a.doc.ports('agent_1')[0]}->done`);
    expect(h.a.mode.kind).toBe('normal');
  });

  it('handle drag closing a cycle opens the form of the loop at its limit; Apply sets it', () => {
    const h = open();
    add(h, 'agent', 120, 200);
    add(h, 'shell', 400, 200);
    h.a.doc.connect('agent_1', 'done', 'shell_1');
    h.a.rebuild();
    h.drag(h.handleCell('shell_1', 'fail'), h.cellOf('agent_1'));
    expect(h.a.form.view.focus).toBe('max:shell_1.fail->agent_1');
    h.feed('\x7f5');
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.edge('shell_1.fail->agent_1')).toMatchObject({ loop: true, max_traversals: 5 });
  });

  it('handle drag released on start / on empty canvas / on its own node: no edge, flash reason', () => {
    const h = open();
    add(h, 'agent', 120, 200);
    const before = edges(h);
    h.drag(h.handleCell('agent_1', 'done'), h.cellOf('start'));
    expect(h.a.message).toMatchObject({ error: true, text: 'nothing connects into start' });
    h.drag(h.handleCell('agent_1', 'done'), EMPTY);
    expect(h.a.message).toMatchObject({ error: true, text: 'drop on a node to connect' });
    h.drag(h.handleCell('agent_1', 'done'), h.cellOf('agent_1'));
    expect(h.a.message).toMatchObject({ error: true, text: 'drop on another node (c makes self-loops)' });
    expect(edges(h)).toEqual(before);
    expect(h.a.mode.kind).toBe('normal');
  });
});

describe('M6 moving, inserting, opening forms', () => {
  it('move drag: +6 cols = +48 px, one undo step, toolbox open and closed', async () => {
    for (const pref of ['open', 'closed'] as const) {
      const h = open();
      h.a.toolboxPref = pref;
      const before = h.a.doc.text();
      const x0 = h.a.doc.node('done').ui.x;
      const c = h.cellOf('done');
      h.drag(c, { x: c.x + 6, y: c.y }, { steps: 6 });
      expect(h.a.doc.node('done').ui.x).toBe(x0 + 48);
      await h.key(ch('u'));
      expect(h.a.doc.text()).toBe(before);
      expect(h.a.doc.canUndo).toBe(false);
    }
  });

  it('move drag of an isolated node onto a line inserts; one u restores both position and edges; a connected node crossing a line only moves', async () => {
    const h = open();
    add(h, 'agent', 120, 300);
    const before = h.a.doc.text();
    const at = h.edgeCell('start.out->done');
    h.drag(h.cellOf('agent_1'), at, { noRelease: true });
    expect(barLine(h)).toContain('release to insert agent_1 into start.out → done');
    h.release(at.x, at.y);
    expect(edges(h)).toEqual(['start.out->agent_1', 'agent_1.done->done']);
    expect(h.a.message.text).toBe('inserted agent_1 into start.out → done (u undoes)');
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);

    const k = open();
    add(k, 'shell', 120, 300);
    k.a.doc.connect('shell_1', 'ok', 'done');
    k.a.rebuild();
    const e0 = edges(k);
    const at2 = k.edgeCell('start.out->done');
    k.drag(k.cellOf('shell_1'), at2, { noRelease: true });
    expect(barLine(k)).not.toContain('release to insert');
    k.release(at2.x, at2.y);
    expect(edges(k)).toEqual(e0);
    expect(k.a.doc.node('shell_1').ui.y).not.toBe(300);
  });

  it('one click on a node opens its form, a double click opens it once, a press-drag does not', () => {
    const h = open();
    h.click(h.cellOf('done'));
    expect(h.a.form.id).toBe('done');
    h.a.dropForm();
    // The second click falls on the form, which is over the node here: it must not press anything there.
    h.a.scr.resize(60, 12);
    const at = h.cellOf('done');
    h.dblclick(at, 200);
    expect(h.a.form.id).toBe('done');
    expect(h.a.form.view.model.dirty).toBe(false);
    h.a.dropForm();
    h.a.scr.resize(180, 45);
    const c = h.cellOf('done');
    h.press(c.x, c.y);
    h.move(c.x + 1, c.y);
    h.release(c.x + 1, c.y);
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.json.nodes.find((n: { id: string }) => n.id === 'done').ui.x).toBe(240 + 8);
  });

  it('beside an open form: a click on another node opens that one, one on empty canvas closes it, a drag of the canvas pans', async () => {
    const h = open();
    await h.key(named('enter'));
    expect(h.a.form.id).toBe('start');
    h.click(h.cellOf('done'));
    expect(h.a.form.id).toBe('done');
    expect(h.a.view.selected).toBe('done');
    expect(h.dump()).toContain('done · end');
    const { ox } = h.a.view;
    h.drag(EMPTY, { x: EMPTY.x + 10, y: EMPTY.y });
    expect(h.a.view.ox).toBe(ox - 10);
    expect(h.a.form.id).toBe('done');
    h.click(EMPTY);
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.form).toBeNull();
  });
});

describe('M6 pan and fit', () => {
  it('pan: canvas drag shifts ox/oy by −Δ, doc text unchanged, saveTimer null, no history; node click after pan does not snap; Tab re-follows exactly like a fresh app', async () => {
    const h = open();
    const text = h.a.doc.text();
    const { ox, oy } = h.a.view;
    h.drag(EMPTY, { x: EMPTY.x + 10, y: EMPTY.y + 2 }, { noRelease: true });
    expect(barLine(h)).toContain('panning · release to keep the view · Esc restores');
    h.release(EMPTY.x + 10, EMPTY.y + 2);
    h.a.render();
    expect([h.a.view.ox, h.a.view.oy]).toEqual([ox - 10, oy - 2]);
    expect(h.a.doc.text()).toBe(text);
    expect(h.a.saveTimer).toBeNull();
    expect(h.a.doc.canUndo).toBe(false);
    h.click(h.cellOf('done'));
    h.a.render();
    expect(h.a.view.selected).toBe('done');
    expect([h.a.view.ox, h.a.view.oy]).toEqual([ox - 10, oy - 2]);
    await h.esc();
    await h.key(named('tab'));
    const fresh = open();
    await fresh.key(named('tab'));
    await fresh.key(named('tab'));
    expect(h.a.view).toEqual(fresh.a.view);
  });

  it('wheel and middle-drag pan; wheel past the selection does not snap back', () => {
    const h = open({
      version: 1,
      name: 'mine',
      nodes: [
        { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
        { id: 'a', type: 'shell', cmd: 'true', ui: { x: 200, y: 600 } },
        { id: 'done', type: 'end', ui: { x: 400, y: 1200 } },
      ],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'done' }],
    });
    expect(h.a.view.oy).toBe(0);
    for (let i = 0; i < 5; i++) h.wheel(EMPTY, 1);
    h.a.render();
    expect(h.a.view.oy).toBe(10); // start (rows 2–4) is out of view: no snap back to it
    expect(h.a.view.selected).toBe('start');
    h.wheel(EMPTY, -1);
    expect(h.a.view.oy).toBe(8);
    const text = h.a.doc.text();
    const c = h.cellOf('a');
    const ox = h.a.view.ox;
    h.drag(c, { x: c.x + 5, y: c.y }, { button: 1 });
    h.a.render();
    expect(h.a.view.ox).toBe(ox - 5);
    expect(h.a.doc.text()).toBe(text); // a middle drag on a node pans; it never moves it
    expect(h.a.view.selected).toBe('start');
    // The right button does nothing.
    h.drag(h.cellOf('a'), { x: c.x + 9, y: c.y + 1 }, { button: 2 });
    expect(h.a.doc.text()).toBe(text);
  });

  it('0 gives the view of fitView; oversize graph flashes the hint', async () => {
    const wf = {
      version: 1,
      name: 'mine',
      nodes: [
        { id: 'start', type: 'start', ui: { x: 400, y: 300 } },
        { id: 'done', type: 'end', ui: { x: 640, y: 300 } },
      ],
      edges: [{ from: 'start.out', to: 'done' }],
    };
    const k = open(wf);
    await k.key(ch('0'));
    k.a.render();
    const v = { ...k.a.view };
    fitView(v, k.a.scene, k.a.layout().graph);
    expect([k.a.view.ox, k.a.view.oy]).toEqual([v.ox, v.oy]);
    expect(k.a.doc.canUndo).toBe(false);
    const big = open({ ...wf, nodes: [wf.nodes[0], { ...wf.nodes[1], ui: { x: 4000, y: 300 } }] }, { cols: 100, rows: 30 });
    await big.key(ch('0'));
    expect(big.a.message.text).toBe('the graph is larger than the pane: drag empty space (or use the wheel) to pan');
  });
});

describe('header and last row', () => {
  it('a click on a key of the last row equals the key in a twin app (doc text, mode.kind, message)', async () => {
    const m = open();
    const k = open();
    for (const x of [m, k]) {
      x.a.doc.moveNode('done', 400, 200);
      x.a.doc.seal();
      x.a.rebuild();
    }
    const same = () => {
      expect(m.a.doc.text()).toBe(k.a.doc.text());
      expect(m.a.mode.kind).toBe(k.a.mode.kind);
      expect(m.a.message?.text).toBe(k.a.message?.text);
      expect(m.a.allRoutes).toBe(k.a.allRoutes);
    };
    for (const [words, key] of [['u undo', ch('u')], ['a routes', ch('a')], ['a fewer', ch('a')], ['enter edit', named('enter')], ['esc close', named('esc')], ['+ add', ch('+')], ['esc cancel', named('esc')], ['c connect', ch('c')]] as const) {
      m.a.message = k.a.message = null;
      m.click(keyCell(m, words));
      await tick();
      await k.key(key);
      same();
    }
    expect(m.a.mode.kind).toBe('target');
  });

  it('a press on one key released on another does nothing', async () => {
    const h = open();
    h.a.doc.moveNode('done', 400, 200);
    h.a.doc.seal();
    h.a.rebuild();
    const text = h.a.doc.text();
    const u = keyCell(h, 'u undo');
    const l = keyCell(h, 'c connect');
    h.press(u.x, u.y);
    h.move(l.x, l.y);
    h.release(l.x, l.y);
    await tick();
    expect(h.a.doc.text()).toBe(text);
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.message).toBeNull();
    expect(h.a.pressTarget).toBeNull();
    // Moving within the same key still counts as releasing on it.
    h.press(u.x, u.y);
    h.move(u.x + 2, u.y);
    h.release(u.x + 2, u.y);
    await tick();
    expect(h.a.doc.node('done').ui).toEqual({ x: 240, y: 40 });
  });

  it.each([[58, 8], [58, 7], [58, 6], [58, 5], [30, 7]].flatMap(([c, r]) => (['Enter', 'S', 'a click'] as const).map((by) => [c!, r!, by] as const)))('a confirmation of any size starts nothing before the reminder was on the screen (%ix%i, %s)', async (cols, rows, by) => {
    process.env.REX_BLOCK = 'b-editor';
    const { h, splits } = launchSetup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    apps.push(h);
    await h.key(ch('R'));
    for (const slot of ['agent_a', 'agent_b']) {
      await until(() => h.a.mode.kind === 'panes' && h.a.mode.picker.title.includes(slot));
      await h.a.mode.picker.refresh();
      await h.key(named('enter'));
    }
    await until(() => h.a.mode.kind === 'input');
    h.a.scr.resize(cols, rows);
    await h.key(named('enter'));
    await until(() => h.a.mode.kind === 'launch');
    const words = 'Use empty prompts. These panes will receive tasks.'.split(' ');
    let read = 0;
    const look = () => {
      const seen = h.dump().split(/[ │\n]+/);
      for (let at = 0; read < words.length && (at = seen.indexOf(words[read]!, at)) >= 0; at++) read++;
    };
    look();
    if (cols === 58 && rows > 5) expect(read).toBe(words.length);
    for (let i = 0; i < 20 && h.a.mode.kind === 'launch'; i++) {
      const start = read === words.length;
      expect(barLine(h).includes('enter start')).toBe(start);
      // One that shows the reminder does not start with the second half of a double click.
      if (by === 'a click') h[start ? 'click' : 'dblclick'](hotspot(h, (k, hs) => isKey(k, 'enter') && hs.y === h.a.layout().barRow));
      else await h.key(by === 'S' ? ch('s') : named('enter'));
      if (!start) await tick();
      else await until(() => splits.length === 1);
      expect([h.a.mode.kind === 'launch', splits.length]).toEqual([!start, start ? 1 : 0]);
      if (!start) look();
    }
    expect(splits).toHaveLength(1);
  });

  it('r run with the R setup() fake rex reaches the same picker → task → launch box as R; clicking [Enter/S] Start records the same newSplit argv (incl. --expect-plan) as R', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { h, file, splits } = launchSetup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    apps.push(h);
    const a = h.a;
    h.click(keyCell(h, 'r run'));
    await until(() => a.mode.kind === 'panes');
    expect(a.mode.picker.title).toBe('Run discuss: the agent pane for slot "agent_a" (1 of 2)');
    const pickRow = async (label: string) => {
      await a.mode.picker.refresh();
      const lines = h.dump().split('\n');
      const y = lines.findIndex((l) => l.includes(label));
      const x = lines[y]!.indexOf(label);
      h.click({ x, y });
      h.click({ x, y });
    };
    await pickRow('Claude');
    await until(() => a.mode.kind === 'panes' && a.mode.picker.title.includes('agent_b'));
    await pickRow('Codex');
    await until(() => a.mode.kind === 'input');
    expect(a.mode.title).toBe('Run it: task input');
    h.feed('split the API?');
    expect(a.mode.buf).toBe('split the API?');
    h.click(hotspot(h, (k) => isKey(k, 'enter')));
    await until(() => a.mode.kind === 'launch');
    const box = h.dump();
    expect(box).toContain('Run discuss?');
    expect(box).toContain('Task: split the API?');
    expect(splits).toEqual([]);
    // Said above the keys, wherever a box that does not fit is scrolled to, and the keys can be clicked as ever.
    a.scr.resize(80, 24);
    expect(h.dump()).toContain('↓ more');
    for (const [end, more] of [['end', '↑ more'], ['home', '↓ more']] as const) {
      h.key({ kind: 'key', name: end, shift: false });
      await until(() => h.dump().includes(more));
      expect(h.dump()).toContain('Use empty prompts. These panes will receive tasks.');
    }
    const sha = a.mode.l.preview.plan_sha;
    const L = a.layout();
    h.click(hotspot(h, (k, hs) => isKey(k, 'enter') && hs.y !== L.barRow));
    await until(() => splits.length === 1);
    expect(splits[0]!.spec.argv).toEqual(launcherArgv('/abs/bin/rex-wf', ['run', file, '--bind=agent_a=b-cl', '--bind=agent_b=b-cx', `--expect-plan=${sha}`, '--input=split the API?']));
    await until(() => a.mode.kind === 'normal');
  });

  it('menu hotspots: a click on the issues in the header lists them, a click on a row selects its node; click outside a menu = Esc', async () => {
    const m = open();
    const k = open();
    for (const x of [m, k]) add(x, 'agent', 120, 300);
    m.click(m.textCell('issue'));
    await tick();
    await k.key(ch('V'));
    expect(m.a.mode.kind).toBe('menu');
    expect(m.a.mode.title).toBe(k.a.mode.title);
    m.a.view.selected = k.a.view.selected = 'start';
    m.click(hotspot(m, (key) => isKey(key, '1')));
    await tick();
    await k.key(ch('1'));
    expect(m.a.mode.kind).toBe('normal');
    expect(m.a.view.selected).toBe(k.a.view.selected);
    expect(m.a.view.selected).not.toBe('start');
    m.click(m.textCell('issue'));
    await tick();
    expect(m.a.mode.kind).toBe('menu');
    m.click({ x: 1, y: 5 });
    await tick();
    expect(m.a.mode.kind).toBe('normal');
    m.click(keyCell(m, '? help'));
    await tick();
    expect(m.a.mode.kind).toBe('help');
    expect(m.dump()).toContain('onto a node to connect');
    m.click(EMPTY);
    await tick();
    expect(m.a.mode.kind).toBe('normal');
  });
});

describe('M6 gesture edges', () => {
  it('Esc mid-move restores the node with no undo entry and swallows the rest of the drag; Esc mid-link/create adds nothing; Esc mid-pan restores the view', async () => {
    const h = open();
    const text = h.a.doc.text();
    const c = h.cellOf('done');
    h.drag(c, { x: c.x + 6, y: c.y + 2 }, { noRelease: true });
    expect(h.a.doc.text()).not.toBe(text);
    await h.esc();
    expect(h.a.doc.text()).toBe(text);
    expect(h.a.doc.canUndo).toBe(false);
    expect(h.a.message.text).toBe('cancelled');
    h.move(c.x + 9, c.y + 3);
    h.release(c.x + 9, c.y + 3);
    expect(h.a.doc.text()).toBe(text);
    expect(h.a.tracker.active).toBeNull();
    expect(h.a.saveTimer).toBeNull();

    add(h, 'agent', 120, 300);
    const t1 = h.a.doc.text();
    const to = h.cellOf('done');
    h.drag(h.handleCell('agent_1', 'done'), to, { noRelease: true });
    await h.esc();
    h.release(to.x, to.y);
    expect(h.a.doc.text()).toBe(t1);
    h.drag(toolCell(h, 'command'), EMPTY, { noRelease: true });
    await h.esc();
    h.release(EMPTY.x, EMPTY.y);
    expect(h.a.doc.text()).toBe(t1);
    expect(h.dump()).not.toContain('┄');

    h.a.render();
    const v0 = { ...h.a.view };
    const panned0 = h.a.panned;
    h.drag(EMPTY, { x: EMPTY.x + 7, y: EMPTY.y + 1 }, { noRelease: true });
    expect(h.a.view.ox).not.toBe(v0.ox);
    await h.esc();
    h.a.render();
    expect(h.a.view).toEqual(v0);
    expect(h.a.panned).toBe(panned0);
  });

  it('keys other than Esc are ignored while a gesture is active (d does not delete the dragged node)', async () => {
    const h = open();
    add(h, 'agent', 120, 300);
    const c = h.cellOf('agent_1');
    h.drag(c, { x: c.x + 3, y: c.y }, { noRelease: true });
    await h.key(ch('d'));
    await h.key(ch('u'));
    await h.key(named('delete'));
    expect(h.a.mode.kind).toBe('normal');
    h.release(c.x + 3, c.y);
    expect(h.a.doc.node('agent_1')).toBeTruthy();
    expect(h.a.doc.node('agent_1').ui.x).toBe(120 + 24);
    await h.key(ch('d'));
    expect(h.a.mode.kind).toBe('confirm');
  });

  it('focus-out mid-move commits; mid-link drops', () => {
    const h = open();
    const c = h.cellOf('done');
    h.drag(c, { x: c.x + 6, y: c.y }, { noRelease: true });
    h.feed('\x1b[O');
    expect(h.a.drag).toBeNull();
    expect(h.a.tracker.active).toBeNull();
    expect(h.a.doc.node('done').ui.x).toBe(240 + 48);
    expect(h.a.saveTimer).not.toBeNull();
    h.release(c.x + 9, c.y);
    expect(h.a.doc.node('done').ui.x).toBe(240 + 48);
    add(h, 'agent', 120, 300);
    const e0 = edges(h);
    const to = h.cellOf('done');
    h.drag(h.handleCell('agent_1', 'done'), to, { noRelease: true });
    h.feed('\x1b[O');
    h.release(to.x, to.y);
    expect(edges(h)).toEqual(e0);
    // A stray press while one is held (its release was lost) aborts the same way.
    const d = h.cellOf('agent_1');
    h.drag(d, { x: d.x + 2, y: d.y }, { noRelease: true });
    h.press(EMPTY.x, EMPTY.y);
    h.release(EMPTY.x, EMPTY.y);
    expect(h.a.doc.node('agent_1').ui.x).toBe(120 + 16);
  });

  it('mouse inert in confirm/busy except hotspots; launch wheel scroll unchanged (M5)', async () => {
    const h = open(undefined, { toolbox: true });
    h.select('done');
    await h.key(ch('d'));
    expect(h.a.mode.kind).toBe('confirm');
    h.click(h.cellOf('start'));
    h.click(toolCell(h, 'agent'));
    expect(h.a.mode.kind).toBe('confirm');
    expect(h.a.view.selected).toBe('done');
    expect(nodeIds(h)).toEqual(['start', 'done']);
    h.click(hotspot(h, (k) => isKey(k, 'n')));
    await tick();
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.node('done')).toBeTruthy();
    await h.key(ch('d'));
    h.click(hotspot(h, (k) => isKey(k, 'y')));
    await tick();
    expect(h.a.doc.node('done')).toBeUndefined();

    h.a.mode = { kind: 'busy', text: 'checking…' };
    const t = h.a.doc.text();
    h.click(h.cellOf('start'));
    h.drag(h.cellOf('start'), { x: 70, y: 20 });
    h.click(h.textCell('issue'));
    await tick();
    expect(h.a.mode.kind).toBe('busy');
    expect(h.a.doc.text()).toBe(t);
    h.a.mode = { kind: 'normal' };

    process.env.REX_BLOCK = 'b-editor';
    const team = generateWorkflow('team', { coders: Array(7).fill('claude') }) as any;
    const { h: r } = launchSetup({ ...team, name: 'big' }, ['claude']);
    apps.push(r);
    r.a.scr.resize(80, 24);
    await r.key(ch('R'));
    for (const c of 'go') await r.key(ch(c));
    await r.key(named('enter'));
    expect(r.a.mode.kind).toBe('launch');
    expect(r.dump()).toContain('↓ more');
    const view = { ...r.a.view };
    r.wheel({ x: 40, y: 12 }, 1);
    expect(r.dump()).toContain('↑ more');
    expect(r.a.mode.kind).toBe('launch');
    expect(r.a.view).toEqual(view);
  });

  it('pixel tier (stub pixels.on/frame): area {cols:g.w, rows:g.h, left:g.x, top:g.y}; the graph has no ─ │ ╭╮╰╯ at idle; handles show ●; cases 39, 41, 44 pass', () => {
    const h = open(undefined, { toolbox: true });
    const areas: any[] = [];
    h.a.pixels = { on: true, frame: (_s: unknown, _sc: unknown, _v: unknown, _p: unknown, area: unknown) => (areas.push(area), ''), glyphEdges: () => new Set(), invalidate() {}, clear: () => '', toggle: () => '' };
    add(h, 'agent', 120, 300);
    const g = h.a.layout().graph;
    expect(areas.at(-1)).toEqual({ cols: g.w, rows: g.h, left: 20, top: 3 });
    const idle = graphRows(h);
    expect(idle).not.toMatch(/[─│╭╮╰╯]/);
    expect(idle).not.toMatch(/[─│┌┐└┘▸▴]{2,}/);
    expect(idle).toContain('●');
    expect(h.dump()).not.toMatch(/[╭╮╰╯]/);
    // 44: connect by a handle.
    const to = h.cellOf('done');
    h.drag(h.handleCell('agent_1', 'done'), to, { noRelease: true });
    expect(h.dump()).toContain('◆');
    h.release(to.x, to.y);
    expect(edges(h)).toContain('agent_1.done->done');
    // 41: drop a shell onto a line.
    h.drag(toolCell(h, 'command'), h.edgeCell('start.out->done'));
    expect(edges(h)).toEqual(['start.out->command_1', 'command_1.ok->done', 'agent_1.done->done']);
    // 39: drop an agent onto empty canvas.
    h.drag(toolCell(h, 'agent'), { x: 100, y: 30 });
    expect(h.a.doc.node('agent_2')).toBeTruthy();
    expect(graphRows(h)).not.toMatch(/[─│╭╮╰╯]/);
  });
});

describe.each(['cells', 'pixels'])('a handle with a line close by (%s)', (tier) => {
  const gated = () => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/templates/gated.json'), 'utf8'));

  /** Placed by hand, `a` one column from `b`. The layouts leave more. */
  const tight = () => ({
    version: 1,
    name: 'tight',
    nodes: [{ id: 'start', type: 'start', ui: { x: 16, y: 40 } }, { id: 'a', type: 'shell', cmd: 'true', ui: { x: 80, y: 40 } }, { id: 'b', type: 'shell', cmd: 'true', ui: { x: 176, y: 40 } }, { id: 'c', type: 'shell', cmd: 'true', ui: { x: 80, y: 200 } }],
    edges: [{ from: 'start.out', to: 'a' }],
  });

  it.each([['a', 'near', 120, 'c', false], ['coder_1', 'blocked', 213, 'coder_2', true]] as const)('a handle of %s (%s) is pulled from its dot to a step, and the band starts there', (id, how, cols, step, all) => {
    const wf = how === 'near' ? tight() : gated();
    const h = open(wf, { cols: 300, rows: 60 });
    h.a.allRoutes = all;
    const port = how === 'near' ? 'fail' : 'error';
    if (tier === 'pixels') h.a.pixels.layer = new SpriteLayer({ enabled: true, cell: { w: 8, h: 16 } });
    h.a.scr.resize(cols, 60);
    h.a.rebuild();
    h.select(id);
    const from = h.handleCell(id, port);
    const handle = h.a.handlesNow().find((q: { node: string; port: string }) => q.node === id && q.port === port);
    expect(handle).toMatchObject({ connected: false, [how]: true });
    expect([...h.dump().split('\n')[from.y]!][from.x]).toBe('●');
    const view = { ...h.a.view };
    const to = h.cellOf(step);
    h.drag(from, to, { noRelease: true });
    expect(h.a.drag).toMatchObject({ kind: 'link', from: id, port, ax: from.x, ay: from.y, to: step });
    h.release(to.x, to.y);
    expect(edges(h)).toContain(`${id}.${port}->${step}`);
    expect(h.a.view).toMatchObject({ ox: view.ox, oy: view.oy });
  });
});

describe('pixel tier: a box over the graph', () => {
  /** The same editor in cells and in pixels, with a graph that has every shape. */
  const both = (cols: number) => {
    const wf = generateWorkflow('gated', {});
    const [cells, px] = [open(wf, { cols }), open(wf, { cols })];
    const layer = (px.a.pixels.layer = new SpriteLayer({ enabled: true, cell: { w: 8, h: 16 } }));
    for (const h of [cells, px]) {
      h.a.view.selected = 'coder_1';
      h.a.render();
    }
    const placed = () => [...(layer as any).nodeStates.values(), ...(layer as any).edgeStates.values()].filter((s) => s.placed).length;
    return { cells, px, placed, keys: async (k: Parameters<Harness['key']>[0]) => { for (const h of [cells, px]) await h.key(k); } };
  };

  it.each([['the add list', 160, '+'], ['the help', 160, '?'], ['a form with no room beside the graph', 70, 'e']])('%s hides every sprite, and the cells draw all shapes and lines around it', async (_name, cols, k) => {
    const { cells, px, placed, keys } = both(cols);
    const before = px.dump();
    expect(cardLines(px)).toBe('');
    expect(placed()).toBeGreaterThan(0);
    await keys(ch(k));
    expect(px.a.overlayOpen()).toBe(true);
    expect(placed()).toBe(0);
    expect(px.dump()).toBe(cells.dump());
    await keys(named('esc'));
    expect(px.dump()).toBe(before);
    expect(placed()).toBeGreaterThan(0);
  });

  it('a form in the drawer beside the graph leaves the sprites on, cropped to the graph', async () => {
    const { px, placed, keys } = both(160);
    await keys(ch('e'));
    expect(px.a.layout().drawer).toBeTruthy();
    expect(px.a.overlayOpen()).toBe(false);
    expect(placed()).toBeGreaterThan(0);
    expect(graphRows(px)).toContain('coder_1');
    expect(cardLines(px)).toBe('');
  });
});

describe('M6 harness sanity', () => {
  it('the feeders are raw SGR bytes through the terminal parser', () => {
    const h = open();
    const seen: unknown[] = [];
    h.a.term.on('mouse', (m: unknown) => seen.push(m));
    h.press(5, 7);
    h.move(6, 7);
    h.release(6, 7);
    h.wheel({ x: 1, y: 2 }, 1);
    expect(seen).toEqual([
      { button: 0, x: 5, y: 7, release: false, drag: false, wheel: 0 },
      { button: 0, x: 6, y: 7, release: false, drag: true, wheel: 0 },
      { button: 0, x: 6, y: 7, release: true, drag: false, wheel: 0 },
      { button: 1, x: 1, y: 2, release: false, drag: false, wheel: 1 },
    ]);
    expect(fs.existsSync(h.a.o.file)).toBe(true);
  });
});
