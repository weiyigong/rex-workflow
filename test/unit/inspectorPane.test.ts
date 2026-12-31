/** The Inspector in the canvas: what has room, who has the keyboard, and that nothing is cut, hidden or painted over. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Screen, textWidth } from '../../src/canvas/buffer.ts';
import { commandLines } from '../../src/canvas/graphModel.ts';
import { inspectorWidth } from '../../src/canvas/inspectorView.ts';
import { drawRunRow, runColumns } from '../../src/canvas/listView.ts';
import { palette } from '../../src/canvas/renderer.ts';
import type { Key } from '../../src/canvas/term.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { NOW, type OpenRun, type Run, demoRun, gatedRun, key, openRun, teamRun } from './helpers/calm.ts';
import { SHA, later, needs } from './helpers/decision.ts';
import { ch, editorHarness, named, savedFile } from './helpers/editorHarness.ts';

let base: string;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-pane-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(base, 'state'));
  vi.stubEnv('REX_BLOCK', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true });
});

const k = (name: 'pgdn' | 'pgup' | 'home' | 'end' | 'tab' | 'enter' | 'esc' | 'up' | 'down'): Key => ({ kind: 'key', name, shift: false });
const put = (f: string, s = 'text\n') => {
  const p = path.join(base, '.rex-wf', 'runs', 'r1', f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
  return p;
};
const CHOICES = [
  { id: 'retry', label: 'Send back', note: 'required', landing: false },
  { id: 'accept', label: 'Accept & land', key: 'y', note: 'none', landing: true },
] as NodeView['choices'];
function waiting(): Run {
  const run = gatedRun();
  Object.assign(run.node('review_gate'), { choices: CHOICES });
  return run;
}
function open(run: Run, cols = 140, rows = 40, answer?: unknown): OpenRun {
  Object.assign(run.snap, { repo: base });
  const t = openRun(run, cols, rows, { inspector: true });
  if (answer) t.a.ipc.call = async (method: string, params: any) => (t.sent.push({ method, params }), params.confirm_sha ? { ok: true } : answer);
  return t;
}
/** The Inspector's own columns. */
function side(t: OpenRun): string[] {
  const { cols } = t.a.scr;
  return t.screen().slice(2, -2).map((l) => [...l.padEnd(cols)].slice(cols - inspectorWidth(cols) + 1).join(''));
}
const words = (t: OpenRun) => side(t).join(' ').replace(/\s+/g, ' ');
const squashed = (t: OpenRun) => side(t).join('').replace(/\s+/g, '');
const cells = (t: OpenRun) => t.a.scr.back as { ch: string; sgr: string }[];
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const resize = (t: OpenRun, cols: number, rows = 40) => { t.a.scr.resize(cols, rows); t.a.render(); };
const noted = (run: Run, hooks = true) => Object.assign(run.snap, hooks ? { hooks: { counts: { failed: 2, unknown: 0 }, problems: [], blocked: null } } : {});
/** Is anything left of the Inspector painted as the thing in use? */
function raisedOutside(t: OpenRun): boolean {
  const { cols, rows } = t.a.scr;
  const bg = `4${(t.a.listView ? t.a.p.selBg : t.a.p.raisedBg).slice(1)}`;
  const w = t.a.dock() ? inspectorWidth(cols) : 0;
  return Array.from({ length: rows - 4 }, (_, y) => cells(t).slice((y + 2) * cols, (y + 2) * cols + cols - w)).flat().some((c) => c.sgr.includes(bg));
}

describe('more than there is room for', () => {
  /** Nothing in it can be used, and there is much to read. */
  const long = () => {
    const run = teamRun();
    run.now('coder_2', 'working', { detail: 'A detail that goes on. '.repeat(20) });
    run.done('reviewer', 'not reached', { iter: 0, started_at: null, finished_at: null });
    return run;
  };

  it('Tab goes in to read on where nothing can be used, and Esc comes back', async () => {
    const t = open(long(), 100, 12);
    t.a.select('coder_2');
    t.a.render();
    expect([t.a.inspector.max > 0, t.a.inspector.items()]).toEqual([true, []]);
    await t.press(key('tab'));
    expect(t.a.mode.kind).toBe('inspect');
    expect(t.screen().at(-1)).toContain('↑↓ scroll');
    expect(t.screen().at(-1)).not.toContain('enter');
    const top = side(t);
    for (const [there, back] of [['down', 'up'], ['pgdn', 'pgup'], ['end', 'home']] as const) {
      await t.press(k(there));
      expect(side(t), there).not.toEqual(top);
      await t.press(k(back));
      expect(side(t), back).toEqual(top);
    }
    await t.press(k('enter'));
    expect(t.a.mode.kind).toBe('inspect');
    await t.press(k('esc'));
    expect([t.a.mode.kind, t.a.view.selected]).toEqual(['normal', 'coder_2']);
    t.a.scr.resize(100, 60);
    t.a.render();
    await t.press(key('tab')); // all of it is on the screen now
    expect(t.a.mode.kind).toBe('normal');
  });

  it('Enter uses nothing that is out of sight: it brings it back first', async () => {
    const run = teamRun();
    Object.assign(run.node('coder_1'), { detail: 'word '.repeat(60), artifact: put('nodes/coder_1/iter-1/output.md'), artifacts: [put('nodes/coder_1/iter-1/diff.patch')] });
    const t = open(run, 100, 9);
    t.a.select('coder_1');
    const read = vi.spyOn(t.a, 'pickFile').mockResolvedValue(undefined);
    await t.press(key('tab'), k('end'));
    expect(side(t).join()).not.toContain('❯');
    await t.press(k('enter'));
    expect(read).not.toHaveBeenCalled();
    expect(side(t).find((l) => l.includes('❯'))).toContain('output.md');
    await t.press(k('enter'));
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('long and foreign names', () => {
  it('are whole in the Inspector, so two that differ at the end can be told apart', () => {
    const run = teamRun();
    const name = (n: number) => `Check that the settings page saves an empty title, part ${n}`;
    Object.assign(run.node('coder_1'), { label: name(1) });
    Object.assign(run.node('coder_2'), { label: name(2) });
    for (const cols of [100, 140]) for (const n of [1, 2]) {
      const t = open(run, cols);
      t.a.select(`coder_${n}`);
      t.a.render();
      expect(squashed(t)).toContain(name(n).replace(/\s/g, ''));
      expect(words(t)).toMatch(n === 1 ? /✓ done/ : /working/);
    }
    const w = waiting();
    Object.assign(w.node('review_gate'), { label: `${'very '.repeat(9)}long gate` });
    const t = open(w, 100, 40);
    expect(words(t)).toContain('long gate needs you');
  });

  it.each([
    ['CJK', '設定ページは空のタイトルを保存します'.repeat(3)], ['combining marks', 'e\u0301a\u0308o\u0302'.repeat(30)], ['emoji', '👩‍👩‍👧‍👦🇯🇵👍🏽✅'.repeat(12)],
    ['colours', `\x1b[31mred\x1b[0m and \x1b[1;38;2;1;2;3mbold\x1b[m \x1b]8;;http://x\x07link\x1b]8;;\x07 \x9b32mgreen `.repeat(4)],
  ])('%s stay in their columns, and nothing of an escape sequence is left', (_n, s) => {
    for (const cols of [96, 100, 140]) {
      const run = waiting();
      Object.assign(run.node('coder_1'), { label: s, detail: s });
      Object.assign(run.node('review_gate'), { label: s, detail: s, choices: [{ ...CHOICES![0]!, label: s }] });
      const t = open(run, cols, 60);
      for (const id of ['coder_1', 'review_gate']) {
        t.a.select(id);
        t.a.render();
        const [x, w] = [cols - inspectorWidth(cols), inspectorWidth(cols)];
        for (let y = 2; y < 58; y++) {
          expect(cells(t)[y * cols + x]!.ch, `row ${y}`).toBe('│');
          expect([' ', ''], `row ${y}`).toContain(cells(t)[y * cols + cols - 1]!.ch.trim() ? 'x' : ' ');
          const row = cells(t).slice(y * cols + x + 1, (y + 1) * cols).map((c) => c.ch).join('');
          expect(textWidth(row)).toBe(w - 1);
        }
        expect(words(t)).not.toMatch(/\?\[|\[3[12]m|\[0m|8;;/);
        const plain = s.replace(/\x1b\][^\x07]*\x07|(?:\x1b\[|\x9b)[\d;]*m/g, '').replace(/\s+/g, '');
        expect(squashed(t)).toContain([...new Intl.Segmenter().segment(plain)].slice(0, 6).map((g) => g.segment).join(''));
      }
    }
  });
});

describe('the list beside the Inspector', () => {
  const row = (cols: number, o: Partial<NodeView>, drawn: (s: Screen, w: number) => void = () => {}) => {
    const scr = new Screen(cols, 3);
    const w = cols - inspectorWidth(cols);
    for (let x = w; x < cols; x++) scr.put(x, 1, '#');
    const n = { id: 'n', type: 'agent', label: 'E'.repeat(105), status: 'working', iter: 1, started_at: new Date(NOW - 923_000).toISOString(), block_id: 'b', provider: 'claude', ...o } as NodeView;
    drawRunRow(scr, palette(true), { x: 0, y: 0, w, h: 3 }, runColumns([n], w), n, 1, true, NOW, { openPanes: new Set(['b']) });
    drawn(scr, w);
    return scr.dump().split('\n')[1]!;
  };

  it.each([105, 106, 129, 130, 140])('%i columns: a very long name stays on its side', (cols) => {
    const w = cols - inspectorWidth(cols);
    for (const o of [{}, { provider: 'a-provider-with-a-long-name' }, { status: 'needs you', holds: [{ id: 'h', reason: 'timeout', detail: 'no answer '.repeat(20) }] as never }, { type: 'wait', status: 'waiting', wait: { signal: 's'.repeat(90), signal_id: 'x', deadline: null, command: '' } }]) {
      const l = row(cols, o as Partial<NodeView>);
      expect(l.slice(w)).toBe('#'.repeat(cols - w));
      // The name of a signal comes before how long it has been waited for.
      expect(l.includes('15m23s')).toBe(!('wait' in o));
      if ('wait' in o) expect(l).toContain('sss');
      expect(l).toContain('E');
    }
    if (w >= 72) expect(row(cols, {})).toContain('claude ↗');
    else expect(row(cols, {})).not.toMatch(/claude|↗/);
  });

  it('nothing of the list is drawn over the Inspector in the canvas either', async () => {
    const run = teamRun();
    Object.assign(run.node('coder_2'), { label: 'E'.repeat(105), provider: 'claude', started_at: new Date(NOW - 923_000).toISOString() });
    const t = open(run, 106, 30);
    t.a.select('coder_1');
    t.a.render();
    const said = side(t);
    await t.press('L');
    expect(side(t)).toEqual(said);
  });
});

describe('a command to be copied', () => {
  it.each([[100, 30], [140, 40]] as const)('is whole on a pane of %i × %i, whatever the length of its words', (cols, rows) => {
    for (const n of [27, 28, 29, 30, 34, 35, 36, 37, 70]) for (const last of [false, true]) {
      const command = `rex-wf signal ${'a'.repeat(n)}${last ? '' : ` --iter ${'b'.repeat(n)} x`}`;
      const run = demoRun();
      run.now('test', 'waiting');
      Object.assign(run.node('test'), { type: 'wait', wait: { signal: 'deploy', signal_id: 'x', deadline: null, command } });
      const t = open(run, cols, rows);
      t.a.select('test');
      t.a.render();
      const all = side(t).map((l) => l.slice(1).trimEnd());
      const from = all.findIndex((l) => l.startsWith('rex-wf signal'));
      const lines = all.slice(from, all.findIndex((l, i) => i > from && !l));
      for (const l of lines) expect(l).not.toContain('…');
      expect(lines.map((l) => l.replace(/\\$/, '')).join(''), `${n}`).toBe(command);
      for (const l of lines.slice(0, -1)) expect(l).toMatch(/\\$/);
      for (const l of lines) expect(textWidth(l)).toBeLessThanOrEqual(cols === 100 ? 30 : 36);
    }
  });

  it('is cut by its cells, never inside a character', () => {
    for (const w of [4, 5, 10, 30]) {
      const lines = commandLines(`say ${'設定👩‍👧'.repeat(12)} now`, w);
      expect(lines.map((l) => l.replace(/\\$/, '')).join('')).toBe(`say ${'設定👩‍👧'.repeat(12)} now`);
      for (const l of lines) expect(textWidth(l)).toBeLessThanOrEqual(w);
    }
  });
});

describe('what has the keyboard', () => {
  const OVER: [string, (t: OpenRun) => unknown][] = [
    ['help', (t) => t.press('?')], ['the recovery menu', (t) => { t.a.select('coder_2'); return t.press('r'); }],
    ['the question to stop', (t) => t.press('S')], ['a log', (t) => t.a.openLog(t.a.node('test'))], ['a file', (t) => t.press('v')],
    ['how to signal', (t) => { t.a.select('test'); return t.a.showSignal(t.a.node('test')); }],
    ['which decision', (t) => { Object.assign(t.a.node('plan_gate'), { status: 'waiting on you', choices: CHOICES }); t.a.select('coder_1'); return t.press('d'); }],
    ['the decision card', (t) => { t.a.inspectorOn = false; return t.press('d'); }],
  ];

  it.each(OVER.flatMap(([n, go]) => [[n, false, go], [n, true, go]] as const))('under %s nothing in the graph is raised (list: %s)', async (_n, list, go) => {
    const run = waiting();
    run.now('coder_2', 'working');
    Object.assign(run.node('coder_1'), { artifact: put('nodes/coder_1/iter-4/output.md') });
    const t = open(run);
    Object.assign(t.a.node('test'), { wait: { signal: 'x', signal_id: 'x', deadline: null, command: 'rex-wf signal' } });
    t.a.listView = list;
    t.a.select('coder_1');
    t.a.render();
    expect(raisedOutside(t)).toBe(true);
    await go(t);
    expect(t.a.mode.kind).not.toBe('normal');
    expect(t.a.graph.aside).toBe(true);
    const drawn = vi.fn();
    // Without what is over it.
    for (const draw of ['drawHelp', 'drawMenu', 'drawGates', 'drawSignal', 'box'] as const) t.a[draw] = drawn;
    if (t.a.mode.kind === 'card') t.a.mode.card.draw = drawn;
    if (t.a.mode.view) t.a.mode.view.draw = drawn;
    t.a.render();
    expect(raisedOutside(t)).toBe(false);
  });

  const inside = async (over: Partial<NodeView> = {}) => {
    const run = waiting();
    run.now('plan_gate', 'waiting on you', { choices: CHOICES });
    Object.assign(run.node('coder_1'), { artifact: put('nodes/coder_1/iter-4/output.md'), artifacts: [put('nodes/coder_1/iter-4/diff.patch')], ...over });
    const t = open(run);
    t.a.select('coder_1');
    await t.press(key('tab'), k('down'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', expect.stringContaining('diff.patch')]);
    return t;
  };

  it.each([['help', '?'], ['which decision', 'd'], ['the question to stop', 'S']])('after %s it is back in the Inspector, on the same file', async (_n, c) => {
    const t = await inside();
    await t.press(c);
    expect(t.a.mode.kind).not.toBe('inspect');
    await t.press(k('esc'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', expect.stringContaining('diff.patch')]);
    expect(side(t).find((l) => l.includes('❯'))).toContain('diff.patch');
  });

  it('after the recovery menu and after a file too', async () => {
    const t = await inside({ status: 'working', finished_at: null });
    await t.press('r', k('esc'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', expect.stringContaining('diff.patch')]);
    await t.press(k('enter'));
    await settle();
    expect(t.a.mode.kind).toBe('file');
    await t.press(k('esc'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', expect.stringContaining('diff.patch')]);
  });

  it('after a log too, that opened in the canvas because Rex made no pane for it', async () => {
    vi.stubEnv('REX_BLOCK', 'block:me');
    const t = await inside();
    let fail = (_: Error) => {};
    t.a.rex = { ...t.a.rex, sessionOf: () => new Promise((_, no) => (fail = no)) };
    const log = t.a.openLog(t.a.node('test'));
    fail(new Error('no'));
    await log;
    expect(t.a.mode.kind).toBe('log');
    await t.press(k('esc'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', expect.stringContaining('diff.patch')]);
  });

  it('but on the graph if that place is gone meanwhile, or is about another step', async () => {
    const narrow = await inside();
    await narrow.press('?');
    resize(narrow, 90);
    await narrow.press(k('esc'));
    expect(narrow.a.mode.kind).toBe('normal');
    const other = await inside();
    await other.press('?');
    other.a.select('coder_2');
    await other.press(k('esc'));
    expect(other.a.mode.kind).toBe('normal');
    const graph = await inside();
    await graph.press(k('esc'), '?', k('esc'));
    expect(graph.a.mode.kind).toBe('normal');
  });

  it('a signal goes back to the wait it is about, and to the graph when the wait is over', async () => {
    const run = demoRun();
    run.now('test', 'waiting');
    Object.assign(run.node('test'), { type: 'wait', wait: { signal: 'deploy', signal_id: 'x', deadline: null, command: 'rex-wf signal' } });
    const t = open(run);
    t.a.select('test');
    await t.press(key('tab'), k('enter'));
    expect(t.a.mode.kind).toBe('signal');
    await t.press(k('esc'));
    expect([t.a.mode.kind, t.a.inspector.item]).toEqual(['inspect', 'signal']);
    await t.press(k('enter'));
    run.done('test', 'received');
    Object.assign(run.node('test'), { wait: undefined });
    t.update(run);
    expect(t.a.mode.kind).not.toBe('signal');
  });
});

describe('beside a file viewer', () => {
  const viewer = (o: object = {}) => ({ block: 'block:v', file: null, behind: false, refused: null, dismiss: () => false, tick() {}, ...o });

  it.each([[95, false, false], [96, true, false], [99, true, false], [100, true, true]])('in %i columns the Inspector is there: %s, with the viewer open: %s', (cols, alone, beside) => {
    const t = open(waiting(), cols);
    expect(!!t.a.dock()).toBe(alone);
    t.a.viewer = viewer();
    t.a.render();
    expect(!!t.a.dock()).toBe(beside);
    expect(t.a.graphRect().w).toBe(cols - 2 - (beside ? inspectorWidth(cols) : 0));
    expect(t.screen()[1]!.includes('┬')).toBe(beside);
    expect(t.a.inspectorOn).toBe(true);
    // Closed, without a change of size.
    t.a.viewer = null;
    t.a.render();
    expect(!!t.a.dock()).toBe(alone);
  });

  it('gives the keyboard back to where it was, unless the user went on meanwhile', async () => {
    for (const how of ['closed', 'wider', 'key'] as const) {
      const run = waiting();
      Object.assign(run.node('coder_1'), { artifact: put('nodes/coder_1/iter-4/output.md'), artifacts: [put('nodes/coder_1/iter-4/diff.patch')] });
      const t = open(run, 160);
      t.a.select('coder_1');
      await t.press(key('tab'), k('down'));
      t.a.viewer = viewer();
      resize(t, 97);
      expect([t.a.mode.kind, t.a.dock()]).toEqual(['normal', null]);
      if (how === 'key') await t.press('a');
      if (how !== 'wider') t.a.viewer = null;
      if (how === 'wider') resize(t, 100);
      else t.a.render();
      expect(t.a.dock(), how).not.toBeNull();
      if (how === 'key') expect(t.a.mode.kind).toBe('normal');
      else expect([t.a.mode.kind, t.a.inspector.item], how).toEqual(['inspect', expect.stringContaining('diff.patch')]);
    }
  });

  it('`i` says why there is none, and changes nothing', async () => {
    const t = open(waiting(), 98);
    t.a.viewer = viewer();
    t.a.render();
    expect(t.screen().at(-1)).not.toContain('i hide');
    await t.press('i');
    expect(t.a.inspectorOn).toBe(true);
    expect(t.screen().at(-1)).toContain('when the file viewer is closed');
  });

  const REFUSED = { asked: { step: 'review_gate with quite a long name of its own', file: 'integration.diff' }, why: 'permission denied', stays: { step: 'coder_1 with quite a long name of its own', file: 'output.md' } };

  it.each([100, 120, 140])('%i columns: what was refused and what was opened last are both named, beside the trouble with notifications', (cols) => {
    const run = waiting();
    noted(run);
    const t = open(run, cols);
    t.a.viewer = viewer({ refused: REFUSED });
    t.a.render();
    const info = t.screen().at(-2)!;
    expect(info).toMatch(/Cannot show integr\S* of review_\S*.* · last opened: output\S* of coder_/);
    expect(info).toContain('notifications: 2 failed');
    expect(textWidth(info)).toBeLessThanOrEqual(cols);
    expect(words(t)).toContain('Last opened from here: output.md of coder_1');
  });

  it.each([[140, 40], [140, 30]] as const)('it is said on the page that confirms too, in %i × %i', async (cols, rows) => {
    const t = open(waiting(), cols, rows, needs({ choice: 'accept' }));
    await t.press('d', '2', key('enter'));
    expect(t.a.mode.card.model.phase.kind).toBe('confirming');
    t.a.viewer = viewer({ refused: { asked: { step: 'g', file: 'a.md' }, why: 'no', stays: null } });
    t.a.render();
    expect(t.a.inline).toBe(true);
    expect(words(t)).toContain('Cannot show a.md of g: no');
    expect(squashed(t)).toContain(SHA);
    expect(words(t)).toContain('Accept & land');
  });

  it('Esc on the graph dismisses it, and then goes on as before', async () => {
    const t = open(waiting());
    let refused: unknown = REFUSED;
    t.a.viewer = { ...viewer(), get refused() { return refused; }, dismiss: () => { const had = !!refused; refused = null; return had; } };
    t.a.select('coder_1');
    t.a.render();
    expect(t.screen().at(-1)).toContain('esc dismiss');
    await t.press(k('esc'));
    expect([t.a.view.selected, t.screen().at(-2)!.includes('Cannot show')]).toEqual(['coder_1', false]);
    await t.press(k('esc'));
    expect(t.a.view.selected).toBeNull();
  });
});

describe('one list of files', () => {
  const run = () => {
    const r = waiting();
    r.snap.state = 'ended';
    Object.assign(r.node('report'), { status: 'out', iter: 1, started_at: new Date(NOW - 9000).toISOString(), finished_at: new Date(NOW - 5000).toISOString(), artifact: put('nodes/report/iter-1/report.md') });
    put('engine/summary.md');
    for (const id of ['coder_1', 'coder_2']) Object.assign(r.node(id), { artifact: put(`nodes/${id}/iter-4/output.md`), artifacts: [put(`nodes/${id}/iter-4/prompt.md`), put(`nodes/${id}/iter-4/diff.patch`)] });
    return r;
  };
  const picked = async (t: OpenRun, go: () => Promise<unknown>) => {
    const spy = vi.fn(async (_pick: unknown) => ({ status: 'shown' }));
    t.a.fileViewer = () => ({ pick: spy });
    await go();
    return spy.mock.calls.map(([p]) => p as { step: string; items: { name: string; path: string }[]; index: number });
  };

  it('`v`, and a file that is picked in the Inspector, bring the same ones', async () => {
    for (const [id, names] of [['report', ['report.md', 'summary.md']], ['coder_1', ['output.md', 'diff.patch', 'prompt.md']]] as const) {
      const t = open(run());
      t.a.select(id);
      t.a.render();
      const v = await picked(t, () => t.press('v'));
      const picks = await picked(t, () => t.press(key('tab'), k('down'), k('enter')));
      expect(v[0]!.items.map((x) => x.name)).toEqual(names);
      expect(picks[0]!.items).toEqual(v[0]!.items);
      expect([v[0]!.index, picks[0]!.index]).toEqual([0, 1]);
    }
  });

  it('`v` on a gate has the evidence of its decision, with a name for each file of its own', async () => {
    const r = run();
    r.snap.state = 'paused';
    r.done('join_coders', 'out', { iter: 4 });
    const gate = r.node('review_gate');
    const files = ['coder_1', 'coder_2'].map((id) => r.node(id).artifact!);
    Object.assign(gate, { artifact: put('nodes/review_gate/iter-1/gate.md'), artifacts: files });
    const t = open(r);
    t.a.select('review_gate');
    t.a.render();
    const [v] = await picked(t, () => t.press('v'));
    expect(v!.items.map((x) => x.name)).toEqual(['gate.md', 'coder_1 · i4 · output.md', 'coder_2 · i4 · output.md']);
    await t.press('d');
    const [d] = await picked(t, () => t.press('v'));
    expect(d!.items).toEqual(v!.items);
  });

  it('files of one name differ in the 14 characters that a narrow file viewer shows of them', async () => {
    const r = run();
    r.snap.state = 'paused';
    r.done('coder_1', 'done', { iter: 4, artifact: put('nodes/coder_1/iter-4/output.md') }).done('coder_2');
    const files = [put('nodes/coder_1/iter-4/diff.patch'), put('nodes/coder_2/iter-1/diff.patch')];
    const gate = r.node('review_gate');
    // Two of one step and one name too, which only their folders tell apart.
    const twins = [put('nodes/coder_1/iter-4/a/log.txt'), put('nodes/coder_1/iter-4/b/log.txt')];
    Object.assign(gate, { artifact: null, artifacts: [...files, ...twins] });
    const t = open(r);
    t.a.select('review_gate');
    t.a.render();
    const [v] = await picked(t, () => t.press('v'));
    const named = (path: string) => v!.items.find((x) => x.path === path)!.name;
    expect(files.map(named)).toEqual(['coder_1 · i4 · diff.patch', 'coder_2 · diff.patch']);
    const shown = [...files, ...twins].map((f) => [...named(f)].slice(0, 14).join(''));
    expect(new Set(shown).size, shown.join(' | ')).toBe(4);
  });

  it('a file that comes meanwhile moves no other one under the pointer', async () => {
    const r = run();
    r.snap.state = 'paused';
    const gate = r.node('review_gate');
    Object.assign(gate, { artifact: null, artifacts: [r.node('coder_1').artifact!, r.node('coder_2').artifact!] });
    const t = open(r);
    await t.press('d');
    later();
    const row = () => side(t).findIndex((l) => l.includes('coder_2')) + 2;
    const y = row();
    t.mouse(120, y);
    Object.assign(gate, { artifact: put('nodes/review_gate/iter-1/gate.md') });
    t.update(r);
    expect(row()).not.toBe(y); // another file is there now
    expect(await picked(t, async () => t.mouse(120, y, { release: true }))).toEqual([]);
    later();
    const [p] = await picked(t, async () => { t.click(120, row()); await settle(); });
    expect(p!.items[p!.index]!.path).toBe(r.node('coder_2').artifact);
  });

  it('a file that is gone is named, and no other one opens for it', async () => {
    const t = open(run());
    t.a.select('coder_1');
    t.a.render();
    await t.press(key('tab'), k('down'));
    fs.rmSync(t.a.node('coder_1').artifacts[1]);
    expect(await picked(t, () => t.press(k('enter')))).toEqual([]);
    expect(t.screen().at(-1)).toContain('diff.patch is not there any more');
    const model = t.a.inspect(t.a.node('coder_1'));
    expect(model.pickOf('file:/x/nodes/coder_1/iter-1/other.md').index).toBe(-1);
  });

  it('the footer has `v` only for a step with something to read', () => {
    const t = open(run());
    for (const [id, has] of [['coder_1', true], ['planner', false]] as const) for (const on of [true, false]) {
      t.a.inspectorOn = on;
      t.a.select(id);
      t.a.render();
      expect(t.screen().at(-1)!.includes('v view'), `${id} ${on}`).toBe(has);
    }
  });
});

describe('where Esc leads from a decision', () => {
  it.each([['graph', []], ['list', ['L']]] as const)('from the %s, the footer says that it goes back there, and it does', async (view, first) => {
    const t = open(waiting(), 140, 40, needs({ choice: 'accept' }));
    await t.press(...first);
    const footer = () => t.screen().at(-1)!;
    await t.press('d');
    expect(t.a.inline).toBe(true);
    expect(footer()).toContain(`esc back to the ${view}`);
    await t.press('2');
    expect(footer()).toContain('enter Accept & land');
    await t.press(key('enter'));
    expect(footer()).toContain('back to the choices');
    await t.press(key('esc'));
    expect(footer()).toContain(`esc back to the ${view}`);
    await t.press(key('esc'));
    expect([t.a.mode.kind, t.a.listView]).toEqual(['normal', view === 'list']);
  });

  it('says so too once the decision was made elsewhere', async () => {
    const r = waiting();
    const t = open(r);
    await t.press('L', 'd');
    r.done('review_gate', 'accept');
    t.update(r);
    t.a.render();
    expect(t.a.mode.card.model.phase.kind).toBe('stale');
    expect(t.screen().at(-1)).toContain('esc back to the list');
  });
});

describe('the card over the graph', () => {
  it.each([40, 48, 52, 60, 90])('in %i columns it has every digit of the commit to confirm', async (cols) => {
    const t = open(waiting(), cols, 30, needs({ choice: 'accept' }));
    await t.press('d', '2', key('enter'));
    expect(t.a.inline).toBe(false);
    const said = t.screen().join('\n');
    expect(said).toContain(`Confirm ${SHA.slice(0, 10)}`);
    expect(said.split('\n').slice(4).join('').replace(/[│\s]/g, '')).toContain(SHA);
  });
});

describe('colours', () => {
  const of = (sgr: string, layer: 3 | 4) => {
    const m = new RegExp(`(?:^|;)${layer}8;2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
    return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) } : null;
  };
  /** Cells of `what`, on the screen of `t`. */
  const found = (t: OpenRun, what: string) => {
    const rows = t.screen();
    const y = rows.findIndex((l) => l.includes(what));
    expect(y, `${what} in\n${rows.join('\n')}`).toBeGreaterThanOrEqual(0);
    const x = [...rows[y]!.slice(0, rows[y]!.indexOf(what))].length;
    return cells(t).slice(y * t.a.scr.cols + x, y * t.a.scr.cols + x + [...what].length);
  };

  it.each((['dark', 'light'] as const).flatMap((theme) => (['passed', 'failed', 'skipped'] as const).flatMap((tests) => [140, 90].map((cols) => [theme, tests, cols] as const))))('%s: the tests that %s can be read in %i columns, as can the title', async (theme, tests, cols) => {
    const tokens = TOKENS[theme];
    const t = open(waiting(), cols, 40, needs({ choice: 'accept', test_status: tests, ack_required: tests === 'skipped' }));
    t.a.setTheme({ dark: theme === 'dark', fg: hexRgb(tokens.text), bg: hexRgb(tokens.canvas) });
    await t.press('d', '2', key('enter'));
    expect(t.a.inline).toBe(cols === 140);
    const word = tests === 'passed' ? 'passed' : tests.toUpperCase();
    const label = cols === 140 ? 'Tests     ' : 'Tests     ';
    const all = [found(t, `${label}${tests === 'passed' ? '✓ ' : ''}${word}`).slice(-word.length), ...(cols === 90 ? [found(t, `Confirm ${SHA.slice(0, 10)}`)] : [])];
    for (const c of all.flat().filter((x) => x.ch.trim())) {
      const [fg, bg] = [of(c.sgr, 3), of(c.sgr, 4) ?? hexRgb(tokens.canvas)];
      expect(fg, c.ch).not.toBeNull();
      expect(contrast(fg!, bg), `${c.ch} ${c.sgr}`).toBeGreaterThanOrEqual(4.5);
      // As Rex paints it with the colours of its own theme: a word is never in the green of a check.
      expect(fg).not.toEqual(hexRgb(tokens.ok));
    }
    if (tests === 'passed') expect(of(found(t, '✓ passed')[0]!.sgr, 3)).toEqual(hexRgb(tokens.ok));
  });
});

describe('`i` in the editor', () => {
  it('is a letter in a field of one line and of several, and saved as one', async () => {
    const wf = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'work', type: 'agent', agent: 'claude', label: 'A', prompt: 'Do ' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'work' }, { from: 'work.done', to: 'done' }] };
    const h = editorHarness(savedFile(wf), { cols: 150, rows: 50 });
    h.a.view.selected = 'work';
    h.a.render();
    expect(h.a.graphNow().aside).toBe(false);
    await h.a.onKey(ch('i'));
    expect([h.a.form?.id, h.a.graphNow().aside]).toEqual(['work', true]); // the form has the keyboard, so the step is not raised
    if (!h.a.form.view.stops().some((x: any) => x.item.key === 'label')) await h.use('sec:more');
    for (const [field, was] of [['label', 'A'], ['prompt', 'Do ']] as const) {
      h.a.form.view.focus = field;
      expect([h.a.form.view.typing, h.value(field)]).toEqual([true, was]);
      await h.a.onKey(named('end' as 'enter'));
      await h.a.onKey(ch('i'));
      expect([h.a.form?.id, h.value(field)]).toEqual(['work', `${was}i`]);
    }
    // Out of a text it closes, but first says what would be lost; who goes on writing is asked again.
    const off = h.a.form.view.stops().find((x: any) => x.item.kind === 'button').item.key;
    h.a.form.view.focus = off;
    await h.a.onKey(ch('i'));
    expect([h.a.form?.id, h.formText()]).toEqual(['work', expect.stringContaining('not applied yet')]);
    h.a.form.view.focus = 'prompt';
    await h.a.onKey(ch('i'));
    h.a.form.view.focus = off;
    await h.a.onKey(ch('i'));
    expect(h.a.form?.id).toBe('work');
    expect(JSON.parse(h.a.doc.text()).nodes[1]).toMatchObject({ label: 'A', prompt: 'Do ' });
    await h.a.onKey({ kind: 'char', ch: 's', ctrl: true, alt: false });
    const text: string = h.a.doc.text();
    const work = JSON.parse(text).nodes.find((x: { id: string }) => x.id === 'work');
    expect(work).toMatchObject({ label: 'Ai', prompt: 'Do ii' });
    expect(h.a.form).toBeNull();
    h.close();
  });

  it.each([true, false])('leaves nothing on the graph in the colour of what is selected while the form or anything else has the keyboard (new layout: %s)', async (flow) => {
    const wf = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'work', type: 'agent', agent: 'claude', prompt: 'x', verdicts: ['done', 'changes'] }, { id: 'done', type: 'end' }].map((n, i) => (flow ? n : { ...n, ui: { x: 16 + 200 * i, y: 40 } })), edges: [{ from: 'start.out', to: 'work' }, { from: 'work.done', to: 'done' }] };
    const h = editorHarness(savedFile(wf), { cols: 150, rows: 48 });
    h.select('work');
    const raised = () => {
      h.a.render();
      const [g, scr, bg] = [h.a.layout().graph, h.a.scr, `4${h.a.p.raisedBg.slice(1)}`];
      return scr.back.filter((c: any, i: number) => {
        const [x, y] = [i % scr.cols, Math.floor(i / scr.cols)];
        return x >= g.x && x < g.x + g.w && y >= g.y && y < g.y + g.h && c.sgr.includes(bg);
      }).length;
    };
    expect(raised()).toBeGreaterThan(1);
    await h.a.onKey(ch('i'));
    expect([h.a.mode.kind, raised()]).toEqual(['form', 0]);
    await h.esc();
    expect(raised()).toBeGreaterThan(1);
    h.a.mode = { kind: 'conflict' };
    h.a.box = () => {};
    expect(raised()).toBe(0);
    h.close();
  });

  it('is a letter in the filter of a list that is open', async () => {
    const wf = { version: 1, name: 'mine', agents: { lead: { provider: 'claude' } }, nodes: [{ id: 'start', type: 'start' }, { id: 'work', type: 'agent', agent: 'lead', prompt: 'x' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'work' }, { from: 'work.done', to: 'done' }] };
    const h = editorHarness(savedFile(wf), { cols: 150, rows: 50 });
    h.select('work');
    await h.a.onKey(ch('i'));
    await h.use('pick:model');
    const { picker } = h.a.form.view;
    expect(picker).toBeTruthy();
    await h.a.onKey(ch('i'));
    expect([h.a.form?.id, h.a.form.view.picker === picker, picker.query]).toEqual(['work', true, 'i']);
    h.close();
  });
});
