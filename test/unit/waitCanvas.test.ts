/** Phase 4d as it is seen: the pill in cells and pixels, how a waiting step reads, its form, and the command to copy. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseSignalArgs } from '../../src/cli/signal.ts';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { awaitsSignal, commandLines, graphOfRun, runBadge, waitText } from '../../src/canvas/graphModel.ts';
import { progress } from '../../src/canvas/homeData.ts';
import { drawRunRow, runColumns } from '../../src/canvas/listView.ts';
import { type Item, NodeFormModel } from '../../src/canvas/nodeFormModel.ts';
import { runSummary } from '../../src/plugin/monitor.ts';
import { presetOf } from '../../src/canvas/presets.ts';
import { ICON, buildScene, drawGraph, palette, statusStyle } from '../../src/canvas/renderer.ts';
import { boxSize, outlinePx, sdOutline } from '../../src/canvas/shapes.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { signalCommand, signalFields } from '../../src/schema/signal.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { ch, editorHarness, named, opts, savedFile, toolCell } from './helpers/editorHarness.ts';
import { run, setupBlocks } from './helpers/plugin.ts';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
type Fields = Record<string, 'string' | 'number' | 'boolean' | 'node_ref'>;
/** What a snapshot has of a step `w` that waits for these data. */
const told = (fields: Fields, runId = 'r1') => {
  const node = { id: 'w', data_schema: Object.fromEntries(Object.entries(fields).map(([k, type]) => [k, { type }])) };
  return { command: signalCommand(runId, null, node, 1), data: signalFields(node)! };
};
const { command: COMMAND, data: FIELDS } = told({ build: 'string' });
const LONG = told({ build: 'string', a_rather_long_name_for_a_field: 'string', last: 'number' });
const waiting = (o: Partial<NodeView> = {}, deadline: string | null = '2026-01-01T01:00:00.000Z'): NodeView =>
  ({ id: 'w', type: 'wait', label: 'CI', status: 'waiting', iter: 1, started_at: '2026-01-01T00:00:00.000Z', finished_at: null, detail: 'for signal ci.done', wait: { signal: 'ci.done', deadline, command: COMMAND, data: FIELDS }, ...o }) as NodeView;

describe('its card', () => {
  const box = { type: 'wait', ...boxSize({ type: 'wait', label: 'Wait' }) };

  it('is the card of any step, in cells and in pixels alike', () => {
    expect(box).toEqual({ type: 'wait', ...boxSize({ type: 'agent', label: 'Wait' }) });
    for (const cell of [{ w: 8, h: 16 }, { w: 14, h: 28 }]) {
      const o = outlinePx(box, cell);
      expect(sdOutline(o, 2, 2)).toBeGreaterThan(0); // the corner is outside of it
      expect(sdOutline(o, (box.w * cell.w) / 2, (box.h * cell.h) / 2)).toBeLessThan(0);
      expect(o).toEqual(outlinePx({ ...box, type: 'agent' }, cell));
    }
  });

  it('stands apart from every other type by its glyph, and by no colour', () => {
    expect(Object.values(ICON).filter((i) => i === ICON.wait)).toHaveLength(1);
    const g = graphOfRun({ nodes: [waiting()], edges: [] }, { now: T0 + 65_000 } as never);
    const scr = new Screen(60, 8);
    drawGraph(scr, g, buildScene(g, { cols: 60 }), { ox: 0, oy: 0 }, palette(true), 8);
    const text = scr.dump();
    expect(text).toMatch(/╭─+╮/);
    expect(text).toMatch(/│ ◷ CI +│/);
    const p = palette(true);
    for (const status of ['waiting', 'received', 'timeout']) expect(Object.values({ w: p.working, n: p.needs, e: p.error }), status).not.toContain(statusStyle(waiting({ status }), p).color);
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
    drawRunRow(scr, palette(true), { x: 0, y: 0, w: 120, h: 1 }, runColumns([waiting()], 120), waiting(), 0, false, T0 + 60_000);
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

  it('what is in quotes stays in one piece', () => {
    expect(commandLines("x --data continuous_integration_status='a b' y", 32)).toEqual(['x --data \\', "continuous_integration_status=\\", "'a b' y"]);
    expect(commandLines("x 'a b c d e f g h' y", 10)).toEqual(['x \\', "'a b c d e f g h' \\", 'y']);
    expect(commandLines("it's a b", 4)).toEqual(["it'\\", 's \\', 'a b']); // no quote ends it
  });

  /** What `rex-wf` gets as arguments when `shell` reads `text`. */
  function argsIn(shell: string, text: string): string[] {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-args-'));
    try {
      fs.writeFileSync(path.join(bin, 'rex-wf'), '#!/bin/sh\nprintf \'%s\\0\' "$@"\n', { mode: 0o755 });
      return execFileSync(shell, ['-c', text], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } }).split('\0').slice(0, -1);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }
  /** As somebody does it who types ` ='…'` after each name on the screen, wherever a line ends in it. */
  const fillIn = (text: string, values: Record<string, string>) =>
    Object.entries(values).reduce((t, [k, v]) => t.replace(new RegExp(`(--data (?:\\\\\\n)?${[...k].join('(?:\\\\\\n)?')})(?=[ \\n]|$)`), (at) => `${at}='${v}'`), text);

  it.each(['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s)))('%s reads the lines of a small canvas as one command: refused as it is, right once it is filled in', (shell) => {
    const { command } = told({ continuous_integration_status: 'string', ['k'.repeat(32)]: 'number', green: 'boolean', by: 'node_ref' }, 'nightly-1');
    const values = { continuous_integration_status: 'ok, <all of it>', ['k'.repeat(32)]: '-12.4', green: 'true', by: 'push' };
    const { by: _by, ...some } = values;
    for (const w of [14, 20, 32, 40, 72]) {
      const text = commandLines(command, w).join('\n');
      const plain = argsIn(shell, text);
      expect(plain, `${w}`).toEqual(command.split(' ').slice(1));
      expect(() => parseSignalArgs(plain.slice(1)), `${w}`).toThrow(/--data expects KEY=VALUE \(got "continuous_integration_status"\)/);
      expect(() => parseSignalArgs(argsIn(shell, fillIn(text, some)).slice(1)), `${w}`).toThrow(/--data expects KEY=VALUE \(got "by"\)/);
      expect(parseSignalArgs(argsIn(shell, fillIn(text, values)).slice(1)), `${w}`).toMatchObject({ run_id: 'nightly-1', node: 'w', iter: 1, signal_id: 'w-1', data: values });
      // Values that were there before the lines were made.
      const filled = argsIn(shell, commandLines(fillIn(command, values), w).join('\n'));
      expect(parseSignalArgs(filled.slice(1)).data, `${w}`).toEqual(values);
    }
  }, 60_000);

  it('the command of an older daemon is shown without its placeholders, in the canvas and in the Monitor', async () => {
    for (const q of ['', "'"]) {
      const old = { signal: 'ci.done', deadline: null, command: `rex-wf signal --run r1 --node w --iter 1 --signal-id w-1 --data build=${q}<string>${q} --data ms=${q}<number>${q}` };
      const { a } = canvas([waiting({ wait: old })]);
      await a.open();
      const t = await setupBlocks([run('r1', [waiting({ wait: old })])]);
      const b = await t.open('m', 'monitor', { run: 'r1' }, 160, 20);
      for (const text of [a.scr.dump(), b.screen()]) {
        expect(text).toMatch(/--data build --data ms/);
        expect(text).toMatch(/ill each --data with =VALUE \(build: string, ms: number\)/);
        expect(text).not.toMatch(/=.?</);
      }
    }
  });

  it('the words of a wait are verdicts like any other when a command or an agent says them', () => {
    const said = (status: string, type: string, finished_at: string | null = '2026-01-01T00:00:05.000Z') => waiting({ type, status, finished_at, wait: undefined } as never);
    for (const status of ['waiting', 'timeout']) for (const type of ['shell', 'agent']) {
      const n = said(status, type);
      expect(runBadge(n), `${type} ${status}`).toMatchObject({ icon: '✓', tone: 'ok' });
      expect(runSummary(run('r1', [n]), T0)).toContain('1/1 done');
      expect(progress(run('r1', [n]))).toBe('1/1 done');
      expect(graphOfRun({ nodes: [n], edges: [] }, null, T0 + 60_000).nodes[0]!.state!.text).not.toMatch(/◷|left/);
    }
    for (const n of [said('timeout', 'wait'), waiting()]) {
      expect(runSummary(run('r1', [n]), T0)).toContain('0/1 done');
      expect(progress(run('r1', [n]))).toBe('0/1 done');
    }
    expect(graphOfRun({ nodes: [waiting()], edges: [] }, null, T0 + 60_000).nodes[0]!.state!.text).toBe('◷ 59m left');
  });

  /** The live canvas of run r1 with `nodes`, its first one selected, and what it asks the daemon. */
  function canvas(nodes: NodeView[], cols = 100, rows = 30) {
    const a = new CanvasApp('r1') as any;
    const call = vi.fn(async (_method: string, _params: any) => ({ ok: true }));
    a.term = { write: () => {} };
    a.ipc = { call };
    a.scr = new Screen(cols, rows);
    a.update(run('r1', nodes));
    a.view.selected = nodes[0]!.id;
    const key = (name: string) => a.onKey({ kind: 'key', name });
    const text = (): string => (a.render(), a.scr.dump());
    return { a, call, key, text };
  }

  it('the canvas shows the command to send, and sends nothing itself', async () => {
    const { a, call } = canvas([waiting()]);
    await a.open();
    const text = a.scr.dump();
    expect(text).toContain('CI waits for signal ci.done');
    expect(text).toContain('rex-wf signal --run r1 --node w --iter 1');
    expect(text).toMatch(/--data build +│/);
    expect(text).toContain('Fill each --data with =VALUE (build: string).');
    expect(call).not.toHaveBeenCalled();
  });

  it('all of the command can be read in a small canvas, also in one that gets smaller meanwhile', async () => {
    const long = LONG.command;
    const { a, key, text } = canvas([waiting({ wait: { signal: 'ci.done', deadline: null, ...LONG } })], 80, 14);
    /** The text in the box, from its top to its bottom, a line at a time. */
    const read = async () => {
      const seen: string[] = [];
      await key('home');
      for (let i = 0; i < 60; i++) {
        for (const l of text().split('\n')) {
          const inside = /│ (.*?) *│/.exec(l)?.[1];
          if (inside && !seen.includes(inside)) seen.push(inside);
        }
        await key('down');
      }
      return seen;
    };
    await a.open();
    expect(text()).toContain('rex-wf signal --run r1'); // at once
    for (const [cols, rows] of [[80, 14], [40, 6], [80, 14]] as const) {
      a.scr.resize(cols, rows);
      const seen = await read();
      const from = seen.findIndex((l) => l.startsWith('rex-wf signal'));
      const to = seen.findIndex((l) => /(^| )last$/.test(l));
      expect(seen.slice(from, to + 1).map((l) => l.replace(/\\$/, '')).join(''), `${cols}x${rows}\n${seen.join('\n')}`).toBe(long);
    }
    await key('esc');
    expect(a.mode.kind).toBe('normal');
  });

  it('what is open about one iteration closes when the next one begins, and asks for just that one', async () => {
    const { a, call, text } = canvas([waiting({ manual_ports: ['received', 'timeout'] })]);
    a.recoverMenu();
    expect(text()).toContain('Recover CI');
    const { items } = a.mode;
    a.update(run('r1', [waiting({ manual_ports: ['received', 'timeout'], detail: 'still' })]));
    expect(a.mode.kind).toBe('menu'); // the same iteration
    a.update(run('r1', [waiting({ iter: 2, manual_ports: ['received', 'timeout'] })]));
    expect(a.mode.kind).toBe('normal');
    expect(text()).toContain('CI is in iteration 2 now');
    await a.onKey({ kind: 'char', ch: '1' });
    await expect(items[0].run()).rejects.toThrow('nothing was done: CI is in iteration 2 now'); // chosen at the very moment at which it changed
    expect(call).not.toHaveBeenCalled();
    a.recoverMenu();
    await a.mode.items[0].run();
    expect(call).toHaveBeenCalledWith('recover', expect.objectContaining({ node: 'w', action: 'complete', port: 'received', expected_iter: 2 })); // so that the daemon can tell as well
    a.uncover();

    await a.open();
    expect(a.mode.kind).toBe('signal');
    a.update(run('r1', [waiting({ iter: 2, status: 'received', finished_at: '2026-01-01T00:00:05.000Z', wait: undefined })]));
    expect(a.mode.kind).toBe('normal');
    expect(text()).toContain('CI waits no longer');
  });

  it('so does the Monitor block, under the step, at any width', async () => {
    const t = await setupBlocks([run('r1', [waiting()])]);
    for (const [id, cols] of [['wide', 160], ['narrow', 50]] as const) {
      const b = await t.open(id, 'monitor', { run: 'r1' }, cols, 20);
      const said = b.lines().map((l: string) => l.trim());
      for (const word of COMMAND.split(' ')) expect(said.join(' '), `${id} ${word}`).toContain(word);
      expect((await b.list()).items).toMatchObject([{ status: 'waiting', wait: { signal: 'ci.done', command: COMMAND } }]);
      expect(said.join(' ')).toContain('fill each --data with =VALUE (build: string)');
    }
  });
});

describe('the Monitor in a small pane', () => {
  const long = LONG.command;
  const nodes = [waiting({ wait: { signal: 'ci.done', deadline: null, ...LONG } }), waiting({ id: 'v', label: 'Other', wait: { signal: 'v.done', deadline: null, command: 'rex-wf signal --run r1 --node v' } })];
  const WHEEL = '\x1b[<65;5;3M';

  for (const [cols, rows] of [[80, 14], [40, 6]] as const) for (const [how, key] of [['PgDn', '\x1b[6~'], ['the wheel', WHEEL]] as const)
    it(`${cols}×${rows}: ${how} reaches every line of the command, then the next step`, async () => {
      const t = await setupBlocks([run('r1', nodes)]);
      const b = await t.open('small', 'monitor', { run: 'r1' }, cols, rows);
      const all = commandLines(long, cols - 6);
      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) {
        for (const l of b.lines().slice(1, -1)) seen.add(l.replace(/[↑↓]$/, '').trim());
        await b.type(key);
      }
      for (const l of [...all, 'rex-wf signal --run r1 --node v'].flatMap((x) => (x.length > cols - 6 ? commandLines(x, cols - 6) : [x]))) expect([...seen], l).toContain(l);
    });

  it('40×6: End shows the end of the last one, down reads on in it, up goes back through it', async () => {
    const t = await setupBlocks([run('r1', [nodes[0]!])]);
    const b = await t.open('small', 'monitor', { run: 'r1' }, 40, 6);
    expect(b.screen()).toContain('CI');
    expect(b.screen()).not.toContain('last: number)');
    await b.type('\x1b[F');
    expect(b.screen()).toContain('last: number)');
    await b.type('\x1b[H');
    expect(b.screen()).not.toContain('last: number)');
    for (let i = 0; i < 12; i++) await b.call('select_next');
    expect(b.screen()).toContain('last: number)');
    expect((await b.list()).selected).toBe('r1/w');
    for (let i = 0; i < 12; i++) await b.call('select_previous');
    expect(b.screen()).toContain('rex-wf signal');
    expect(b.screen()).toContain('CI');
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
    await h.key(ch('+'));
    await h.key(ch('w'));
    while (h.a.mode.kind !== 'normal') await h.key(named('esc'));
    expect(h.a.doc.json.nodes.at(-1)).toMatchObject({ type: 'wait' });
    await h.key(ch('u'));
    expect(h.a.doc.json.nodes).toHaveLength(had);
  });
});
