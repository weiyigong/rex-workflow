/** Phase 4d as it is seen: the pill in cells and pixels, how a waiting step reads, its form, and the command to copy. */
import { describe, expect, it } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { awaitsSignal, commandLines, graphOfRun, runBadge, waitText } from '../../src/canvas/graphModel.ts';
import { drawRunRow } from '../../src/canvas/listView.ts';
import { type Item, NodeFormModel } from '../../src/canvas/nodeFormModel.ts';
import { presetOf } from '../../src/canvas/presets.ts';
import { ICON, buildScene, drawGraph, palette } from '../../src/canvas/renderer.ts';
import { boxSize, figureSpan, hits, outlinePx, sdOutline } from '../../src/canvas/shapes.ts';
import { rasterNode } from '../../src/canvas/sdf.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { ch, editorHarness, named, opts, savedFile, toolCell } from './helpers/editorHarness.ts';
import { run, setupBlocks } from './helpers/plugin.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const COMMAND = 'rex-wf signal --run r1 --node w --iter 1 --signal-id w-1 --data build=<string>';
const waiting = (o: Partial<NodeView> = {}, deadline: string | null = '2026-01-01T01:00:00.000Z'): NodeView =>
  ({ id: 'w', type: 'wait', label: 'CI', status: 'waiting', iter: 1, started_at: '2026-01-01T00:00:00.000Z', finished_at: null, detail: 'for signal ci.done', wait: { signal: 'ci.done', deadline, command: COMMAND }, ...o }) as NodeView;

describe('the pill', () => {
  const box = { type: 'wait', ...boxSize({ type: 'wait', label: 'Wait' }, { above: 0, below: 1 }) };

  it('is round at both sides, in cells and in pixels alike', () => {
    expect(figureSpan(box, 0)).toEqual([1, box.w - 2]);
    expect(figureSpan(box, 1)).toEqual([0, box.w - 1]);
    expect([hits(box, 0, 0), hits(box, 0, 1)]).toEqual([false, true]);
    for (const cell of [{ w: 8, h: 16 }, { w: 14, h: 28 }]) {
      const o = outlinePx(box, cell, cell.h / 16);
      expect(o).toMatchObject({ kind: 'round', r: 1.5 * cell.h });
      expect(sdOutline(o, 2, 2)).toBeGreaterThan(0); // the corner is outside of it
      expect(sdOutline(o, (box.w * cell.w) / 2, (box.h * cell.h) / 2)).toBeLessThan(0);
    }
  });

  it('the pixel tier paints it: nothing in the corner, its line half way down the side', () => {
    const cell = { w: 10, h: 20 };
    const r = rasterNode({ type: 'wait', cols: box.w, rows: box.h, cellW: cell.w, cellH: cell.h, scale: 1.25, stroke: { r: 76, g: 195, b: 240, a: 1 }, fill: null });
    const at = (x: number, y: number) => r.rgba[(y * r.width + x) * 4 + 3]!;
    const inked = (y: number) => Array.from({ length: r.width }, (_, x) => x).find((x) => at(x, y) > 128)!;
    const mid = Math.round(r.height / 2);
    expect(at(0, 0)).toBe(0);
    expect(inked(mid)).toBeLessThan(inked(Math.round(r.height * 0.1)));
  });

  it('stands apart from every other type, in dark and light', () => {
    for (const dark of [true, false]) {
      const p = palette(dark);
      expect(Object.entries(p.type).filter(([, c]) => c === p.type.wait)).toHaveLength(1);
    }
    expect(Object.values(ICON).filter((i) => i === ICON.wait)).toHaveLength(1);
    const g = graphOfRun({ nodes: [waiting()], edges: [] }, { now: T0 + 65_000 } as never);
    const scr = new Screen(60, 8);
    drawGraph(scr, g, buildScene(g, { cols: 60 }), { ox: 0, oy: 0 }, palette(true), 8);
    const text = scr.dump();
    expect(text).toMatch(/╭─+╮/);
    expect(text).toMatch(/\( ◷ CI +\)/);
    expect(text).not.toContain('│');
  });
});

describe('how a waiting step reads', () => {
  it('it waits, it is not at work; a timeout is no success', () => {
    expect(awaitsSignal(waiting())).toBe(true);
    expect(runBadge(waiting())).toMatchObject({ icon: '◷', text: 'waiting' });
    expect(runBadge(waiting({ status: 'timeout', finished_at: 'x' })).icon).toBe('◷');
    expect(runBadge(waiting({ status: 'received', finished_at: 'x' })).icon).toBe('✓');
    // An agent may call its verdict whatever it likes.
    expect(awaitsSignal(waiting({ type: 'agent', finished_at: 'x', wait: undefined }))).toBe(false);
  });

  it('says for how much longer', () => {
    expect(waitText(waiting(), T0 + 60_000)).toBe('for signal ci.done · 59m00s left');
    expect(waitText(waiting({}, null), T0)).toBe('for signal ci.done · no time limit');
    expect(waitText(waiting(), T0 + 3_600_000)).toBe('for signal ci.done · its time is up');
    expect(waitText(waiting({}, '2026-02-10T05:00:00.000Z'), T0)).toBe('for signal ci.done · 40d05h left');
    expect(waitText({}, T0)).toBeNull();
    const scr = new Screen(120, 1);
    drawRunRow(scr, palette(true), { x: 0, y: 0, w: 120, h: 1 }, waiting(), 0, false, T0 + 60_000);
    expect(scr.dump()).toMatch(/◷ waiting.*59m00s left/);
  });

  it('a command in lines is still one command', () => {
    expect(commandLines(COMMAND, 200)).toEqual([COMMAND]);
    for (const w of [20, 40, 60]) {
      const lines = commandLines(COMMAND, w);
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.map((l, i) => (i < lines.length - 1 ? l.slice(0, -2) : l)).join(' ')).toBe(COMMAND);
      for (const l of lines.slice(0, -1)) expect(l.endsWith(' \\')).toBe(true);
      if (w > 30) for (const l of lines) expect(l.length).toBeLessThanOrEqual(w);
    }
  });

  it('the canvas shows the command to send, and sends nothing itself', () => {
    const snap = run('r1', [waiting()]);
    const calls: string[] = [];
    const a = new CanvasApp({ repo: '/repo', runId: 'r1' } as never) as any;
    a.term = { write: () => {} };
    a.client = { call: async (m: string) => (calls.push(m), {}) };
    a.scr = new Screen(100, 30);
    a.snap = snap;
    a.view.selected = 'w';
    a.render();
    a.open();
    a.render();
    const text = a.scr.dump();
    expect(text).toContain('CI waits for signal ci.done');
    expect(text).toContain('rex-wf signal --run r1 --node w --iter 1');
    expect(text).toContain('--data build=<string>');
    expect(calls).toEqual([]);
  });

  it('so does the Monitor block, under the step, at any width', async () => {
    const t = await setupBlocks([run('r1', [waiting()])]);
    for (const [id, cols] of [['wide', 160], ['narrow', 50]] as const) {
      const b = await t.open(id, 'monitor', { run: 'r1' }, cols, 20);
      const said = b.lines().map((l: string) => l.trim());
      for (const word of COMMAND.split(' ')) expect(said.join(' '), `${id} ${word}`).toContain(word);
      expect((await b.list()).items).toMatchObject([{ status: 'waiting', wait: { signal: 'ci.done', command: COMMAND } }]);
    }
  });
});

const WF = (o: object = {}) => ({
  version: 1, name: 'mine', params: {},
  nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'wait', signal: 'ci.done', ...o }, { id: 'use', type: 'shell', cmd: 'echo {{nodes.w.data.ms}} $WF_DATA_W_MS' }, { id: 'late', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }],
  edges: [{ from: 'start.out', to: 'w' }, { from: 'w.received', to: 'use' }, { from: 'use.ok', to: 'done' }, { from: 'late.ok', to: 'done' }],
});
const load = (o: object = {}) => WorkflowDoc.load(savedFile(WF(o)), { ...opts });
const form = (doc: WorkflowDoc, id = 'w') => new NodeFormModel(doc, id, { natives: () => [] });
const items = (m: NodeFormModel): Item[] => m.rows().flatMap((r) => r.items);
const keys = (m: NodeFormModel) => items(m).flatMap((i) => ('key' in i ? [i.key] : []));
const put = (m: NodeFormModel, key: string, text: string) => (m.type(key, text), m.settle());
const problem = (m: NodeFormModel, key: string) => m.rows().find((r) => r.items.some((i) => 'key' in i && i.key === key))!.problem;

describe('the form of a wait', () => {
  it('opens at the signal, and saving without a change changes nothing', () => {
    const doc = load({ timeout_sec: 5, data_schema: { ms: { type: 'number' } }, label: 'CI' });
    const before = doc.text();
    const m = form(doc);
    expect(m.start).toBe('signal');
    expect(keys(m)).toEqual(expect.arrayContaining(['signal', 'timeout_sec', 'data:ms', 'dtype:ms', 'add:data', 'label']));
    const said = m.rows().map((r) => r.label);
    for (const l of ['Waits for', 'Time limit', 'When received', 'If timed out']) expect(said).toContain(l);
    expect(m.dirty).toBe(false);
    expect(m.apply(doc)).toBeNull();
    expect(doc.text()).toBe(before);
  });

  it('all of it is one undo step, and later steps can insert its data at once', () => {
    const doc = load({ ui: { x: 8, note: 'mine' } });
    const before = doc.text();
    const m = form(doc);
    put(m, 'signal', ' deploy.finished ');
    put(m, 'timeout_sec', '90');
    m.press('add:data');
    put(m, 'data:value_1', 'ms');
    m.set('dtype:ms', 'number');
    put(m, 'label', 'Deploy');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('w')).toEqual({ id: 'w', type: 'wait', signal: 'deploy.finished', ui: { x: 8, note: 'mine' }, timeout_sec: 90, data_schema: { ms: { type: 'number' } }, label: 'Deploy' });
    expect(form(doc, 'use').choices('var:cmd')!.list.map((c) => c.value)).toEqual(expect.arrayContaining(['{{nodes.w.data.ms}}']));
    doc.undo();
    expect(doc.text()).toBe(before);
    doc.redo();
    expect(doc.node('w')).toMatchObject({ signal: 'deploy.finished', timeout_sec: 90 });
  });

  it('a name or a limit that cannot be is said at once, and kept as typed', () => {
    const m = form(load());
    for (const bad of ['', 'a b', '-x', 'x'.repeat(65)]) {
      m.type('signal', bad);
      expect(problem(m, 'signal'), bad).toMatchObject({ level: 'error' });
    }
    m.type('signal', 'fine');
    expect(problem(m, 'signal') ?? null).toBeNull();
    for (const bad of ['-1', '1.5', 'soon']) {
      m.type('timeout_sec', bad);
      expect(problem(m, 'timeout_sec'), bad).toMatchObject({ level: 'error' });
    }
    put(m, 'timeout_sec', '0');
    expect(m.draft.node('w')).not.toHaveProperty('timeout_sec');
  });

  it('a data field that is renamed goes along to all who read it, and so does the step', () => {
    const doc = load({ data_schema: { ms: { type: 'number' } } });
    const m = form(doc);
    put(m, 'data:ms', 'p99');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('use')!.cmd).toBe('echo {{nodes.w.data.p99}} $WF_DATA_W_P99');
    doc.renameNode('w', 'ci');
    expect(doc.node('use')!.cmd).toBe('echo {{nodes.ci.data.p99}} $WF_DATA_CI_P99');
  });

  it('a field that it does not know is left as it is', () => {
    const doc = load({ x_unknown: { a: [1] } });
    const m = form(doc);
    put(m, 'signal', 'other');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('w')).toEqual({ id: 'w', type: 'wait', signal: 'other', x_unknown: { a: [1] } });
  });

  it('a field that is written badly stays as it is when another one is added, renamed or dropped', () => {
    const doc = load({ data_schema: { ms: { type: 'number' }, latency: 'number', x: { type: 'string', more: 1 } } });
    const m = form(doc);
    m.press('add:data');
    expect(m.draft.node('w')!.data_schema).toEqual({ ms: { type: 'number' }, latency: 'number', x: { type: 'string', more: 1 }, value_1: { type: 'string' } });
    put(m, 'data:value_1', 'build');
    m.press('undata:ms');
    expect(m.draft.node('w')!.data_schema).toEqual({ latency: 'number', x: { type: 'string', more: 1 }, build: { type: 'string' } });
  });

  it('data that is no set of fields at all is not written over: it can only be dropped', () => {
    for (const bad of [[{ name: 'ms' }], 'ms', null]) {
      const m = form(load({ data_schema: bad }));
      expect(keys(m)).toContain('clear:data');
      expect(keys(m)).not.toContain('add:data');
      expect(problem(m, 'clear:data'), JSON.stringify(bad)).toBeTruthy();
      m.press('add:data');
      expect(m.draft.node('w')!.data_schema).toEqual(bad);
      m.press('clear:data');
      expect(m.draft.node('w')).not.toHaveProperty('data_schema');
      m.press('add:data');
      expect(m.draft.node('w')!.data_schema).toEqual({ value_1: { type: 'string' } });
    }
  });

  it('a step that names no data takes the variables that can only be its own along to a new name', () => {
    const two = (second: object) => ({
      version: 1, name: 'mine', params: {},
      nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'wait', signal: 's' }, { id: 'a_b', type: 'shell', cmd: 'true', ...second }, { id: 'use', type: 'shell', cmd: 'echo {{nodes.a.data.b_c}} $WF_DATA_A_B_C ${WF_DATA_A_X}' }, { id: 'args', type: 'shell', argv: ['sh', '-c', 'echo $WF_DATA_A_B_C', '$WF_DATA_A_B_C'] }, { id: 'done', type: 'end' }],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'a.received', to: 'a_b' }, { from: 'a_b.ok', to: 'use' }, { from: 'use.ok', to: 'args' }, { from: 'args.ok', to: 'done' }],
    });
    const json = { result_mode: 'json' };
    const renamed = (second: object) => {
      const doc = WorkflowDoc.load(savedFile(two(second)), { ...opts });
      doc.renameNode('a', 'job');
      return { cmd: doc.node('use')!.cmd, argv: doc.node('args')!.argv, codes: doc.validate().diagnostics.map((d) => d.code) };
    };
    const own = renamed({});
    expect(own).toMatchObject({ cmd: 'echo {{nodes.job.data.b_c}} $WF_DATA_JOB_B_C ${WF_DATA_JOB_X}', argv: ['sh', '-c', 'echo $WF_DATA_JOB_B_C', '$WF_DATA_A_B_C'] });
    expect(own.codes).not.toContain('shell_ref_unknown');
    // It may be `c` of a_b as well: whose it is, a rename does not decide.
    for (const other of [json, { ...json, data_schema: { c: { type: 'string' } } }]) expect(renamed(other)).toMatchObject({ cmd: 'echo {{nodes.job.data.b_c}} $WF_DATA_A_B_C ${WF_DATA_JOB_X}', argv: ['sh', '-c', 'echo $WF_DATA_A_B_C', '$WF_DATA_A_B_C'] });
  });

  it('a file written badly by hand still opens', () => {
    for (const o of [{ signal: 7 }, { signal: null, timeout_sec: 'x' }, { data_schema: [] }, { data_schema: { ms: 'number', by: { type: 'node_ref', of: 'use' } } }, { timeout_sec: {} }]) {
      const m = form(load(o));
      expect(keys(m), JSON.stringify(o)).toContain('signal');
      put(m, 'signal', 'ok');
      expect(m.draft.node('w')!.signal).toBe('ok');
    }
  });
});

describe('the toolbox', () => {
  it('has it, and what it adds is a valid step', () => {
    expect(presetOf('wait')).toMatchObject({ group: 'Control', label: 'Wait / Signal', icon: '◷', type: 'wait', base: 'wait' });
    const doc = load();
    const id = doc.addPreset(presetOf('wait'));
    expect(doc.node(id)).toMatchObject({ type: 'wait', signal: id });
    expect(WorkflowSchema.safeParse(doc.json).success).toBe(true);
    expect(doc.ports(id)).toEqual(['received', 'timeout']);
    expect(() => doc.renamePort(id, 'received', 'x')).toThrow('fixed names');
  });

  it('w adds it from the keyboard, and one u takes it away', async () => {
    const h = editorHarness(savedFile(), { rows: 45, cols: 180, toolbox: true });
    const had = h.a.doc.json.nodes.length;
    expect(toolCell(h, 'wait').y).toBeGreaterThan(0);
    await h.key(ch('a'));
    await h.key(ch('w'));
    while (h.a.mode.kind !== 'normal') await h.key(named('esc'));
    expect(h.a.doc.json.nodes.at(-1)).toMatchObject({ type: 'wait' });
    await h.key(ch('u'));
    expect(h.a.doc.json.nodes).toHaveLength(had);
  });
});
