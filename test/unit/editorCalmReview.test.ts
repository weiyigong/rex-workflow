/** Regressions of the UX.6 review in the editor, driven with raw mouse bytes and keys. */
import { afterEach, describe, expect, it } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { templateOf } from './helpers/calm.ts';
import { type Harness, ch, editorHarness, named, savedFile, toolCell } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
});
const open = (wf: object, o: { cols?: number; rows?: number; toolbox?: boolean } = {}): Harness => {
  const h = editorHarness(savedFile({ version: 1, name: 'mine', ...wf }), { cols: 140, rows: 40, ...o });
  apps.push(h);
  return h;
};
const LINE = {
  nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }],
  edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'done' }],
};
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
/** A key on the last row. */
const foot = (h: Harness, text: string) => {
  const rows = h.dump().trimEnd().split('\n');
  const x = rows.at(-1)!.indexOf(text);
  if (x < 0) throw new Error(`no ${text} in ${rows.at(-1)}`);
  return { x: x + 1, y: rows.length - 1 };
};
const last = (h: Harness) => h.dump().trimEnd().split('\n').at(-1)!;
const tick = () => new Promise((r) => setImmediate(r));

describe('S2: the keys at the bottom belong to the box that is open', () => {
  it('a click on `ctrl-s apply` saves what was typed, and one on `esc close` does what Esc does', async () => {
    const h = open(LINE);
    h.a.openForm('a');
    await h.fill('cmd', 'make test');
    h.click(foot(h, 'ctrl-s apply'));
    await tick();
    expect(h.a.doc.node('a').cmd).toBe('make test');
    expect(h.a.mode.kind).toBe('normal');
    h.a.openForm('a');
    h.click(foot(h, 'esc close'));
    await tick();
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.node('a').cmd).toBe('make test');
  });

  it('the settings of the workflow, too', async () => {
    const h = open(LINE);
    await h.key(ch(','));
    if (h.a.mode.kind !== 'form') h.a.openSettings();
    const field = { key: 'max_parallel' };
    const before = h.a.doc.text();
    await h.fill(field.key, '7');
    h.click(foot(h, 'ctrl-s apply'));
    await tick();
    expect(h.a.doc.text()).not.toBe(before);
    expect(h.a.doc.text()).toMatch(/\b7\b/);
  });
});

describe('S7: adding and connecting with the keys at the bottom', () => {
  it('a click on `tab where` picks the next place and leaves the list open', async () => {
    const h = open(LINE);
    h.select('a');
    await h.key(ch('+'));
    const was = h.a.mode.place;
    h.click(foot(h, 'tab where'));
    expect(h.a.mode).toMatchObject({ kind: 'add', place: was + 1 });
    h.click(foot(h, 'esc cancel'));
    expect(h.a.mode.kind).toBe('normal');
  });

  it('a click on `enter connect` connects to the step that is named there', async () => {
    const h = open({ ...LINE, nodes: [...LINE.nodes, { id: 'b', type: 'shell', cmd: 'true' }] });
    h.select('a');
    await h.key(ch('c'));
    for (let i = 0; i < 6 && h.a.mode.kind === 'menu'; i++) await h.key(ch('2'));
    expect(h.a.mode.kind, h.dump()).toBe('target');
    h.a.mode.cursor = 'b';
    h.click(foot(h, 'enter connect'));
    await tick();
    expect(edges(h).some((e) => /^a\.\w+->b$/.test(e))).toBe(true);
  });

  it('at 100×30 the target is always in sight, wherever the arrows go', async () => {
    const h = open(templateOf('gated'), { cols: 100, rows: 30 });
    h.select('planner');
    await h.key(ch('c'));
    if (h.a.mode.kind === 'menu') await h.key(ch('1'));
    expect(h.a.mode.kind, h.dump()).toBe('target');
    const seen = new Set<string>();
    for (const k of [...Array(12).fill('right'), 'down', 'up', ...Array(12).fill('left')] as const) {
      await h.key(named(k));
      h.a.render();
      const { cursor } = h.a.mode;
      seen.add(cursor);
      const b = h.a.seen.boxes.get(cursor);
      expect(b, cursor).toBeTruthy();
      const at = toScreen(h.a.view, h.a.layout().graph, b.x, b.y);
      expect(at.x >= 0 && at.x + b.w <= 100, `${cursor} at ${at.x}`).toBe(true);
    }
    expect(seen.size).toBeGreaterThan(6);
    expect(h.a.view.selected).toBe('planner');
    await h.esc();
    expect(h.a.mode.kind).toBe('normal');
  });
});

describe('S5: a key at the bottom that changed while the button was down', () => {
  it('does nothing', () => {
    const h = open(LINE);
    const c = foot(h, 'r run');
    h.press(c.x, c.y);
    h.a.doc.addNode('gate', { x: 480, y: 500 });
    h.a.rebuild();
    h.a.render();
    const now = last(h);
    h.release(c.x, c.y);
    expect(now).not.toBe('');
    expect(h.a.mode.kind).toBe('normal');
    expect(edges(h)).toEqual(['start.out->a', 'a.ok->done']);
  });
});

describe('S8: the order in a stage that is one card with counts', () => {
  const order = (h: Harness) => ['coder_1', 'coder_2', 'coder_3', 'coder_4', 'coder_5'].map((id) => [h.a.doc.node(id)?.ui?.order ?? 0, id] as const).sort((a, b) => a[0] - b[0]).map(([, id]) => id);
  it('J and K move a member past those that have no card', async () => {
    const h = open(templateOf('gated', 5), { cols: 180, rows: 30 });
    h.select('coder_1');
    expect(h.a.scene.calm.plan.layout.frames[0].summary).toBeTruthy();
    expect(['coder_2', 'coder_3', 'coder_4', 'coder_5'].filter((id) => !h.a.scene.boxes.has(id)).length).toBeGreaterThan(0);
    for (const [k, to] of [['J', 1], ['J', 2], ['J', 3], ['K', 2]] as const) {
      await h.key(ch(k));
      expect(order(h).indexOf('coder_1'), `${k} to ${to}: ${order(h)}`).toBe(to);
      expect(h.a.view.selected).toBe('coder_1');
    }
    await h.key(ch('u'));
    expect(order(h).indexOf('coder_1')).toBe(3);
  });

  it('and a drag does, with words for where it goes', () => {
    const h = open(templateOf('gated', 5), { cols: 180, rows: 30 });
    h.select('coder_1');
    const c = h.cellOf('coder_1');
    h.drag(c, { x: c.x, y: c.y + 4 }, { noRelease: true });
    expect(h.dump()).toMatch(/release to put coder_1 3\. of 5, before coder_4/);
    h.release(c.x, c.y + 4);
    expect(order(h).indexOf('coder_1')).toBe(2);
  });
});

describe('S11: a `+` that is not drawn', () => {
  it('opens nothing: the free cells under a step that is not selected are free', () => {
    const h = open(templateOf('gated'), { cols: 180, rows: 45 });
    h.a.render();
    const at = (s: { x: number; y: number }) => toScreen(h.a.view, h.a.layout().graph, s.x, s.y);
    const slots = h.a.slotsNow() as { kind: string; x: number; y: number; beside?: string }[];
    const branches = slots.filter((s) => s.kind === 'branch');
    expect(branches.length).toBeGreaterThan(0);
    for (const s of branches) {
      h.a.view.selected = null;
      h.a.render();
      const c = at(s);
      expect(h.a.scr.get(c.x, c.y)).not.toBe('+');
      h.click(c);
      expect(h.a.mode.kind, `beside ${s.beside}`).not.toBe('menu');
      if (h.a.mode.kind !== 'normal') void h.a.pressKey(named('esc'));
    }
    // The one of the selected step is drawn, and works.
    const s = branches[0]!;
    h.select(s.beside!);
    const own = (h.a.slotsNow() as typeof slots).find((q) => q.kind === 'branch' && q.beside === s.beside)!;
    h.click(at(own));
    expect(h.a.mode.kind).toBe('menu');
  });
});

describe('V2 in the editor', () => {
  it.each(['discuss', 'race', 'gated'] as const)('%s: tab and the arrows reach what is there, and never throw', async (name) => {
    const h = open(generateWorkflow(name, {}), { cols: 180, rows: 45 });
    for (let i = 0; i < h.a.doc.json.nodes.length; i++) {
      await h.key(named('tab'));
      const at = h.a.view.selected;
      for (const k of ['up', 'down', 'left', 'right'] as const) {
        await h.key(named(k));
        h.a.render();
        h.select(at);
      }
    }
    expect(h.a.view.selected).toBeTruthy();
  });
});

describe('V1 in the editor', () => {
  it('opens a loop whose only way out is its limit', () => {
    const h = open({ nodes: LINE.nodes, edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'a', loop: true, max_traversals: 3, on_exhausted: 'done' }] }, { toolbox: true });
    expect(h.dump()).toMatch(/>_ a/);
    h.drag(toolCell(h, 'command'), h.cellOf('a')); // the drop looks at every line
    expect(h.a.doc.json.edges).toHaveLength(2);
  });
});
