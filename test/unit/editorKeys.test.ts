/**
 * M6 keyboard regression (DESIGN-M6 §8, tests 66–75): with the toolbar and toolbox on screen, every
 * key does what it did before M6 (`e`, Enter and the lines of `x` open forms since UX.2). Each case runs
 * with the toolbox open and closed.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { PX_PER_COL, PX_PER_ROW } from '../../src/canvas/autoLayout.ts';
import { boxSize } from '../../src/canvas/layout.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { clampView, neighbour } from '../../src/canvas/renderer.ts';
import { cellToPx, freeCell } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Harness, ch, editorHarness, launchSetup, named, savedFile } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
const prevBlock = process.env.REX_BLOCK;
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
  if (prevBlock === undefined) delete process.env.REX_BLOCK;
  else process.env.REX_BLOCK = prevBlock;
});

/** A four-node document: start → a → done, plus b below a (rank layout is never used: all have ui). */
const WF = {
  version: 1,
  name: 'mine',
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'a', type: 'shell', cmd: 'true', ui: { x: 200, y: 40 } },
    { id: 'b', type: 'agent', prompt: 'p', ui: { x: 200, y: 200 } },
    { id: 'done', type: 'end', ui: { x: 420, y: 40 } },
  ],
  edges: [
    { from: 'start.out', to: 'a' },
    { from: 'a.ok', to: 'done' },
  ],
};

const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const ctrl = (c: string) => ({ kind: 'char' as const, ch: c, ctrl: true, alt: false });

for (const pref of ['open', 'closed'] as const) {
  describe(`M6 keyboard regression (toolbox ${pref})`, () => {
    const open = (wf: object | undefined = WF, o: { cols?: number; rows?: number } = {}): Harness => {
      const h = editorHarness(savedFile(wf), o);
      h.a.toolboxPref = pref;
      h.a.render();
      apps.push(h);
      return h;
    };
    const keys = async (h: Harness, ...ks: Parameters<Harness['key']>[0][]) => {
      for (const k of ks) await h.key(k);
    };

    it('arrows / hjkl / Tab / backtab selection', async () => {
      const h = open();
      const sel = () => h.a.view.selected;
      expect(sel()).toBe('start');
      await h.key(named('right'));
      expect(sel()).toBe(neighbour(h.a.scene, 'start', 'right'));
      expect(sel()).toBe('a');
      await h.key(named('down'));
      expect(sel()).toBe('b');
      await h.key(named('up'));
      expect(sel()).toBe('a');
      await h.key(named('right'));
      expect(sel()).toBe('done');
      await h.key(named('left'));
      expect(sel()).toBe('a');
      await keys(h, ch('j'));
      expect(sel()).toBe('b');
      await keys(h, ch('k'), ch('l'));
      expect(sel()).toBe('done');
      await keys(h, ch('h'), ch('h'));
      expect(sel()).toBe('start');
      await h.key(named('tab'));
      expect(sel()).toBe('a');
      await keys(h, named('tab'), named('tab'), named('tab'));
      expect(sel()).toBe('start');
      await h.key(named('backtab'));
      expect(sel()).toBe('done');
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.canUndo).toBe(false);
    });

    it('Enter and e open the form; ↑↓ Tab Enter Esc in it', async () => {
      const h = open();
      const v = () => h.a.form.view;
      const stops = () => v().stops().map((s: any) => s.item.key);
      await h.key(named('enter'));
      expect(h.a.mode.kind).toBe('form');
      expect(v().model.node).toBe('start');
      await h.key(named('esc'));
      expect(h.a.mode.kind).toBe('normal');
      await keys(h, named('tab'), ch('e'));
      expect(v().model.node).toBe('a');
      expect(h.dump()).toMatch(/a · command/);
      expect(v().focus).toBe('cmd');
      const i = stops().indexOf('cmd');
      await h.key(named('tab'));
      expect(v().focus).toBe(stops()[i + 1]);
      await h.key(named('down')); // the next row
      expect(v().focus).toBe('role');
      await h.key(named('up'));
      expect(stops().indexOf(v().focus)).toBeLessThan(stops().indexOf('role'));
      v().focus = stops()[i + 1];
      await h.key(named('backtab'));
      expect(v().focus).toBe('cmd');
      await h.key(named('esc'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.canUndo).toBe(false);
    });

    it('d, Delete and Backspace + y delete; n cancels', async () => {
      const h = open();
      for (const k of [ch('d'), named('delete'), named('backspace')]) {
        h.a.view.selected = 'b';
        await h.key(k);
        expect(h.a.mode).toMatchObject({ kind: 'confirm', text: 'Delete b and its edges?' });
        await h.key(ch('n'));
        expect(h.a.mode.kind).toBe('normal');
        expect(h.a.doc.node('b')).toBeTruthy();
      }
      for (const [id, k] of [['b', ch('d')], ['a', named('delete')], ['done', named('backspace')]] as const) {
        h.a.view.selected = id;
        await keys(h, k, ch('y'));
        expect(h.a.doc.node(id)).toBeUndefined();
        expect(h.a.message.text).toBe(`deleted ${id} (u undoes)`);
      }
      h.a.view.selected = 'start';
      await h.key(named('backspace'));
      expect(h.a.message).toMatchObject({ text: 'the start node cannot be deleted', error: true });
    });

    it('+, a place, and its key adds each preset (1..9 and 0 as before there was a wait); on its own in a hand-placed layout, right of the selection as before M6', async () => {
      const h = open();
      expect(PRESETS.filter((t) => t.id !== 'wait').map((t) => t.key).join('')).toBe('1234567890');
      for (const t of PRESETS) {
        h.a.view.selected = 'a';
        h.a.render();
        const b = h.a.scene.boxes.get('a');
        const size = boxSize({ type: t.type, label: t.base });
        // Before M6: right of the selection, (sel.x + sel.w + 6, sel.y) in cells, whatever was there. Now the nearest free place.
        const cell = freeCell(h.a.scene.boxes.values(), { x: b.x + b.w + 6, y: b.y }, size);
        await keys(h, ch('+'), named('backtab'), ch(t.key)); // the last place: on its own
        const n = h.a.doc.json.nodes.at(-1);
        expect(n).toMatchObject({ type: t.type, ...t.fields });
        if (t.ask) while (h.a.mode.kind !== 'normal') await h.key(named('esc')); // the agent / slot question
        expect(n.ui).toEqual(cellToPx(cell, t.type));
        expect(h.a.view.selected).toBe(n.id);
        await h.key(ch('u')); // the next one would go beside it
      }
      // Nothing selected: toPx(4, 2) = the scene cell (ox + 4, oy + 2).
      h.a.view.selected = null;
      h.a.render();
      const { ox, oy } = h.a.view;
      await keys(h, ch('+'), ch('4'));
      expect(h.a.doc.json.nodes.at(-1).ui).toEqual({ x: (ox + 4) * PX_PER_COL, y: (oy + 2) * PX_PER_ROW });
    });

    it('c + port digit + Tab/Enter target connects; loop prompt', async () => {
      const h = open();
      h.a.view.selected = 'a';
      await h.key(ch('c'));
      expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Connect from a: which port?' });
      await h.key(ch('1'));
      expect(h.a.mode).toMatchObject({ kind: 'target', from: 'a', port: 'ok' });
      for (let i = 0; i < 6 && h.a.mode.cursor !== 'b'; i++) await h.key(named('tab'));
      expect(h.dump()).toContain('Connect a.ok → b');
      await h.key(named('enter'));
      expect(edges(h)).toContain('a.ok->b');
      expect(h.a.message.text).toBe('connected a.ok->b');
      // a.fail → start is refused; a.fail → a makes a loop and opens its form on its bound.
      h.a.view.selected = 'a';
      await keys(h, ch('c'), ch('2'));
      for (let i = 0; i < 6 && h.a.mode.cursor !== 'a'; i++) await h.key(named('tab'));
      await h.key(named('enter'));
      expect(h.a.mode.kind).toBe('form');
      expect(h.a.form.view.focus).toBe('max:a.fail->a');
      expect(h.value('max:a.fail->a')).toBe('3');
      expect(h.a.doc.edge('a.fail->a')).toMatchObject({ loop: true, max_traversals: 3 });
      await h.key(named('esc'));
      await keys(h, ch('c'), ch('1'), named('esc'));
      expect(h.a.mode.kind).toBe('normal');
    });

    it('x opens the one line of a step; L one undo step; u, U, Ctrl-R; V; s save; g toggles; ? help; q quits', async () => {
      const h = open();
      await h.key(ch('x'));
      expect(h.a.form.id).toBe('start.out->a');
      await h.use('delete');
      expect(edges(h)).toEqual(['a.ok->done']);
      await h.key(ch('u'));
      expect(edges(h)).toEqual(['start.out->a', 'a.ok->done']);
      const pre = h.a.doc.text();
      await h.key(ch('L'));
      expect(h.a.message.text).toBe('automatic layout (u undoes)');
      const post = h.a.doc.text();
      expect(post).not.toBe(pre);
      await h.key(ch('u'));
      expect(h.a.doc.text()).toBe(pre);
      await h.key(ch('U'));
      expect(h.a.doc.text()).toBe(post);
      await h.key(ch('u'));
      await h.key(ctrl('r'));
      expect(h.a.doc.text()).toBe(post);
      await h.key(ch('U'));
      expect(h.a.message).toMatchObject({ text: 'nothing to redo', error: true });
      await h.key(ch('V'));
      expect(h.a.mode.kind === 'menu' || /^valid ✓/.test(h.a.message.text)).toBe(true);
      if (h.a.mode.kind === 'menu') await h.key(named('esc'));
      await h.key(ch('s'));
      expect(h.a.message.text).toBe(`saved ${h.a.o.file}`);
      expect(fs.readFileSync(h.a.o.file, 'utf8')).toBe(h.a.doc.text());
      await h.key(ch('g'));
      expect(h.a.message.text).toMatch(/^pixel tier unavailable/);
      await h.key(ch('?'));
      expect(h.a.mode.kind).toBe('help');
      await h.key(ch('x'));
      expect(h.a.mode.kind).toBe('normal');
      await h.key(ch('q'));
      expect(h.a.closed).toBe(true);
    });

    it('R reaches its first mode (busy/panes/input) exactly as before', async () => {
      process.env.REX_BLOCK = 'b-editor';
      const solo = launchSetup(generateWorkflow('solo'), ['claude']);
      apps.push(solo.h);
      solo.h.a.toolboxPref = pref;
      const pending = solo.h.key(ch('R'));
      expect(solo.h.a.mode.kind).toBe('busy');
      await pending;
      expect(solo.h.a.mode).toMatchObject({ kind: 'input', title: 'Run it: task input' });
      const discuss = launchSetup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
      apps.push(discuss.h);
      await discuss.h.key(ch('R'));
      expect(discuss.h.a.mode.kind).toBe('panes');
      delete process.env.REX_BLOCK;
      const out = launchSetup(generateWorkflow('solo'), ['claude']);
      apps.push(out.h);
      await out.h.key(ch('R'));
      expect(out.h.a.mode.kind).toBe('normal');
      expect(out.h.a.message.text).toMatch(/^not in a Rex pane; run it yourself: rex-wf run /);
    });

    it('menu digits/Esc, form typing/Esc/Ctrl-S, confirm y/n, conflict w/r/Esc', async () => {
      const h = open();
      await h.key(ch('+'));
      expect(h.a.mode).toMatchObject({ kind: 'add', place: 0 });
      await h.key(ch('z'));
      expect(h.a.mode.kind).toBe('add');
      await h.key(named('esc'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.canUndo).toBe(false);
      // The label of a line, in its form: type, backspace, Ctrl-S applies.
      await h.key(ch('x'));
      h.a.form.view.focus = 'label';
      await keys(h, ch('h'), ch('i'), ch('0'), named('backspace'), named('backspace'));
      expect(h.value('label')).toBe('h');
      await h.key(ctrl('s'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.edge('start.out->a').label).toBe('h');
      // Esc asks once before it drops what was typed.
      await h.key(ch('x'));
      h.a.form.view.focus = 'label';
      await keys(h, ch('z'), named('esc'));
      expect(h.a.mode.kind).toBe('form');
      await h.key(named('esc'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.edge('start.out->a').label).toBe('h');
      // The lines of a step that has several, in a menu.
      h.a.view.selected = 'a';
      await h.key(ch('x'));
      expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Lines of a' });
      await h.key(ch('1'));
      expect(h.a.form.id).toBe('start.out->a');
      await h.key(named('esc'));
      // Confirm.
      h.a.view.selected = 'b';
      await keys(h, ch('d'), ch('x'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.doc.node('b')).toBeTruthy();
      // Conflict dialog keys.
      h.a.enterConflict();
      h.a.render();
      expect(h.a.mode.kind).toBe('conflict');
      expect(h.dump()).toContain('[w] keep mine');
      await h.key(named('esc'));
      expect(h.a.mode.kind).toBe('normal');
      await h.key(ch('s'));
      expect(h.a.mode.kind).toBe('conflict');
      await h.key(ch('w'));
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.conflict).toBe(false);
      expect(h.a.message.text).toBe('saved: the file now has your version');
      h.a.enterConflict();
      await h.key(ch('r'));
      expect(h.a.conflict).toBe(false);
      expect(h.a.message.text).toBe('reloaded the file from disk (u brings your edits back)');
    });

    it('0 is harmless in non-normal modes (a menu without a tenth item ignores it, a text field takes it)', async () => {
      const h = open();
      h.a.view.selected = 'a';
      h.a.render();
      await h.key(ch('x'));
      const view = { ...h.a.view };
      await h.key(ch('0'));
      expect(h.a.mode).toMatchObject({ kind: 'menu', title: 'Lines of a' });
      expect(h.a.panned).toBe(false);
      await keys(h, ch('1'));
      h.a.form.view.focus = 'label';
      await h.key(ch('0'));
      expect(h.value('label')).toBe('0');
      await keys(h, named('esc'), named('esc'));
      await h.key(named('enter'));
      h.a.form.view.focus = 'cancel';
      await h.key(ch('0'));
      expect(h.a.mode.kind).toBe('form');
      expect(h.a.panned).toBe(false);
      await h.key(named('esc'));
      expect(h.a.view).toEqual(view);
    });

    it("with no mouse use, view after any key script equals clampView's result (follow behaviour unchanged)", async () => {
      // A graph wider and taller than the pane, so following the selection scrolls.
      const wide = {
        ...WF,
        nodes: [...WF.nodes.slice(0, 3), { id: 'far', type: 'shell', cmd: 'true', ui: { x: 1400, y: 900 } }, { ...WF.nodes[3], ui: { x: 1700, y: 40 } }],
        edges: [...WF.edges, { from: 'b.done', to: 'far' }],
      };
      const h = open(wide, { cols: 100, rows: 30 });
      const script = [named('tab'), named('tab'), named('tab'), named('right'), ch('j'), named('backtab'), ch('h'), ch('+'), ch('3'), named('tab'), ch('u'), named('tab'), named('tab'), ch('L'), ch('u'), named('enter'), named('esc'), named('left')];
      let maxOx = 0;
      for (const k of script) {
        const before = { ...h.a.view };
        await h.key(k);
        const expected = { ox: before.ox, oy: before.oy, selected: h.a.view.selected };
        const g = h.a.layout().graph;
        clampView(expected, h.a.scene, g.w, g.h);
        h.a.render();
        expect(h.a.view).toEqual(expected);
        expect(h.a.panned).toBe(false);
        maxOx = Math.max(maxOx, h.a.view.ox);
      }
      expect(maxOx).toBeGreaterThan(0); // the script did scroll
    });
  });
}
