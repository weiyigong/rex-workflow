/** What may give consent in a decision, on the card and in the Inspector: never a key or a click that was meant for something else. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionDesk } from '../../src/canvas/decisionDesk.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import type { Key } from '../../src/canvas/term.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { NOW, type OpenRun, type Run, gatedRun, key, openRun } from './helpers/calm.ts';
import { SHA, decision, edge, later, needs } from './helpers/decision.ts';

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const CTRL_S: Key = { kind: 'char', ch: 's', ctrl: true, alt: false };
const SPACE: Key = { kind: 'char', ch: ' ', ctrl: false, alt: false };
const named = (name: 'backtab' | 'tab' | 'enter' | 'pgdn'): Key => ({ kind: 'key', name, shift: false });
const STOP = { id: 'stop', label: 'Stop here', note: 'none', landing: false };
const RETRY = { id: 'retry', label: 'Send back', note: 'required', landing: false };
const ACCEPT = { id: 'accept', label: 'Accept & land', key: 'y', note: 'none', landing: true };
const NOTED = { ...ACCEPT, id: 'noted', label: 'Land with a note', key: 'w', note: 'optional' };
type Choices = NodeView['choices'];

function waiting(choices: Choices = [STOP, RETRY, ACCEPT, NOTED] as Choices): Run {
  const run = gatedRun();
  Object.assign(run.node('review_gate'), { choices });
  return run;
}
const UNTESTED = needs({ choice: 'accept', ack_required: true, test_status: 'skipped' });

function open(cols: number, rows: number, o: { answer?: unknown; choices?: Choices } = {}): OpenRun {
  const t = openRun(waiting(o.choices), cols, rows, { inspector: true });
  t.a.ipc.call = async (method: string, params: any) => (t.calls.push(method), t.sent.push({ method, params }), params.confirm_sha || !o.answer ? { ok: true } : o.answer);
  return t;
}
const resize = (t: OpenRun, [cols, rows]: readonly [number, number]) => { t.a.scr.resize(cols, rows); t.a.render(); };
/** Somebody else brings up the decision, as `canvas_focus` does. */
const jump = (t: OpenRun) => t.a.focusTarget({ canvas_id: 'x', node_id: 'review_gate', iter: 1, pending_gate: true }, t.a.snap);
const wait = (ms: number) => void vi.setSystemTime(Date.now() + ms);
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const phase = (t: OpenRun): string => (t.a.mode.kind === 'card' ? t.a.mode.card.model.phase.kind : t.a.mode.kind);
/** The first cell of `what` on the screen. */
function at(t: OpenRun, what: string, from = 0): [number, number] {
  const rows = t.screen();
  const y = rows.findIndex((l, i) => i >= from && l.includes(what));
  if (y < 0) throw new Error(`${what} is not in\n${rows.join('\n')}`);
  return [rows[y]!.indexOf(what), y];
}
const pointer = (t: OpenRun, x: number, y: number, o: object = {}) => t.a.onMouse({ x, y, button: 0, release: false, drag: false, wheel: 0, ...o });
const click = async (t: OpenRun, [x, y]: [number, number]) => { pointer(t, x, y); pointer(t, x, y, { release: true }); await settle(); };

type Size = [number, number];

describe('a decision that opened by itself', () => {
  const SIZES = [[[100, 30], [99, 30]], [[140, 40], [140, 29]]] as [Size, Size][];

  it.each(SIZES.flatMap(([a, b]): [Size, Size][] => [[a, b], [b, a]]).flatMap(([a, b]): [string, Key, Size, Size][] => [[`Enter counts for nothing at first, also after the pane went from ${a.join(' × ')} to ${b.join(' × ')}`, key('enter'), a, b], [`and so does Space, from ${a.join(' × ')} to ${b.join(' × ')}`, SPACE, a, b]]))('%s', async (_n, k, a, b) => {
    const t = open(...a);
    jump(t);
    wait(1000);
    resize(t, b);
    expect(t.a.inline).toBe(b[0] >= 100 && b[1] >= 30);
    wait(1000);
    await t.press(k);
    expect(t.sent).toEqual([]);
    expect(t.screen().join('\n')).toContain(`Press ${k === SPACE ? 'Space' : 'Enter'} again to continue`);
  });

  it.each(SIZES)('a first key in %s is no first key of the other presentation in %s', async (a, b) => {
    const t = open(...a);
    jump(t);
    wait(1000);
    await t.press(key('enter'));
    resize(t, b);
    later();
    await t.press(key('enter'));
    expect(t.sent).toEqual([]);
  });

  it.each(SIZES)('nothing is selected at first, nor after it went over from %s to %s; what the user selects stays, there and back', async (a, b) => {
    const t = open(...a);
    await t.press('d'); // by the user, so no guard
    expect(t.a.mode.card.using).toBeNull();
    resize(t, b);
    expect([t.a.inline, t.a.mode.card.using]).toEqual([false, null]);
    later();
    await t.press(key('enter'));
    expect(t.sent).toEqual([]);
    await t.press(key('down'), key('down'));
    for (const [size, inline] of [[a, true], [b, false], [a, true]] as const) {
      resize(t, size);
      expect([t.a.inline, t.a.mode.card.using]).toEqual([inline, 'pick:retry']);
    }
  });

  it('what has only just come up in the other presentation takes no Enter yet', async () => {
    const t = open(99, 30);
    await t.press('d', key('down'));
    later();
    resize(t, [100, 30]);
    await t.press(key('enter'));
    expect(t.sent).toEqual([]);
    later();
    await t.press(key('enter'));
    expect(t.sent.map((s) => s.params.choice)).toEqual(['stop']);
  });
});

describe('clicks', () => {
  it.each([[100, 30], [140, 40]] as const)('two on `A accept untested` in %i × %i accept, and do not land', async (cols, rows) => {
    const t = open(cols, rows, { answer: UNTESTED });
    await t.press('d', '3', key('enter'));
    await settle();
    wait(1000);
    const spot: [number, number] = [at(t, 'A accept untested', rows - 1)[0], rows - 1];
    await click(t, spot);
    expect(t.a.mode.card.model.phase).toMatchObject({ kind: 'confirming', acked: true });
    expect(t.screen().at(-1)!.slice(spot[0])).toMatch(/^y land/); // under the very same cell
    wait(70);
    await click(t, spot);
    expect([phase(t), t.sent.filter((s) => s.params.confirm_sha)]).toEqual(['confirming', []]);
    wait(1000);
    await click(t, spot);
    expect(t.sent.at(-1)!.params).toMatchObject({ choice: 'accept', confirm_sha: SHA, ack_untested: SHA });
  });

  it.each([[100, 30], [140, 40]] as const)('two on `Ctrl-S send` in %i × %i send the note, and do not land', async (cols, rows) => {
    const t = open(cols, rows, { answer: needs({ choice: 'noted' }) });
    await t.press('d', '4', key('enter'), ...'ok');
    wait(1000);
    const spot: [number, number] = [at(t, 'ctrl-s send', rows - 1)[0], rows - 1];
    await click(t, spot);
    expect(phase(t)).toBe('confirming');
    wait(70);
    await click(t, spot);
    expect(t.sent.map((s) => s.params.confirm_sha)).toEqual([null]);
    wait(1000);
    await click(t, spot);
    expect(t.sent.at(-1)!.params).toMatchObject({ choice: 'noted', note: 'ok', confirm_sha: SHA });
  });

  it('a press on the last row ends only on the same key, for the same commit', async () => {
    const t = open(100, 30, { answer: needs({ choice: 'accept' }) });
    await t.press('d', '3', key('enter'));
    wait(1000);
    const [x] = at(t, 'y land', 29);
    pointer(t, x, 29);
    // The daemon has another answer before the button is let go.
    const m = t.a.mode.card.model;
    m.phase = { ...m.phase, audit: { ...m.phase.audit, sha: 'f'.repeat(40), token: 'f'.repeat(40) } };
    t.a.render();
    pointer(t, x, 29, { release: true });
    expect(t.sent).toHaveLength(1);
    // Nor on a row of the page, or with the other button.
    wait(1000);
    pointer(t, x, 29);
    pointer(t, ...at(t, '  Back', 10), { release: true });
    pointer(t, x, 29, { button: 2 });
    pointer(t, x, 29, { button: 2, release: true });
    expect(t.sent).toHaveLength(1);
  });

  it.each([[100, 30], [90, 30]] as const)('in %i × %i a press on a choice that is dragged away does nothing, also when it comes back', async (cols, rows) => {
    const t = open(cols, rows);
    await t.press('d');
    wait(1000);
    const [x, y] = at(t, 'Stop here');
    for (const [dx, dy] of [[0, 1], [3, 0]] as const) {
      pointer(t, x, y);
      pointer(t, x + dx, y + dy, { drag: true });
      pointer(t, x, y, { drag: true });
      pointer(t, x, y, { release: true });
      await settle();
      expect(t.sent).toEqual([]);
    }
    expect(t.a.mode.card.using).toBeNull();
    await click(t, [x, y]);
    expect([t.sent, t.a.mode.card.using]).toEqual([[], 'pick:stop']);
    wait(1000);
    await click(t, [x, y]);
    expect([t.sent, t.a.mode.card.using]).toEqual([[], 'pick:stop']);
    wait(1000);
    await click(t, at(t, 'Enter · Stop here'));
    expect(t.sent.map((s) => s.params.choice)).toEqual(['stop']);
  });

  it.each([
    ['the wheel turned', (t: OpenRun, x: number, y: number) => pointer(t, x, y, { wheel: 1 })],
    ['the pane lost the focus', (t: OpenRun) => t.a.mode.card.blur()],
    ['the pane changed its size', (t: OpenRun) => { resize(t, [99, 30]); resize(t, [100, 30]); }],
    ['a key was pressed', (t: OpenRun) => t.press(named('pgdn'))],
  ] as const)('a press is over once %s', async (_n, meanwhile) => {
    const t = open(100, 30);
    await t.press('d');
    wait(1000);
    const [x, y] = at(t, 'Stop here');
    pointer(t, x, y);
    await meanwhile(t, x, y);
    pointer(t, ...at(t, 'Stop here'), { release: true });
    await settle();
    expect(t.sent).toEqual([]);
  });
});

describe.each([[140, 40], [90, 40]] as const)('clicks on the files of a decision in %i × %i', (cols, rows) => {
  const FILES = ['gate.md', 'output.md', 'shell.log'].map((f) => `/r/.rex-wf/runs/r1/nodes/x/iter-1/${f}`);
  /** `seen`: the files that are asked for. */
  const files = async () => {
    const run = waiting();
    Object.assign(run.node('review_gate'), { artifact: FILES[0], artifacts: FILES.slice(1) });
    const t = open(cols, rows, { answer: UNTESTED });
    t.a.facts.of = () => ({ step: () => undefined, params: {}, file: () => ({ size: 1, lines: null }), summary: null });
    t.update(run);
    const seen: string[] = [];
    t.a.read = async (_: unknown, item: string) => void seen.push(item.split('/').at(-1)!);
    await t.press('d');
    wait(1000);
    const spot = (f: string): [number, number] => {
      const c = t.a.mode.card;
      const at = c.controls.find((x: any) => x.id === `see:${FILES.find((p) => p.endsWith(f))}`);
      return [c.body.x + at.x + 1, c.body.y + at.y - c.scroll];
    };
    return { t, seen, spot };
  };

  it.each([25, 70, 250])('two different ones %i ms apart are both opened', async (ms) => {
    const { t, seen, spot } = await files();
    for (const f of ['output.md', 'shell.log', 'gate.md']) {
      await click(t, spot(f));
      wait(ms);
    }
    expect(seen).toEqual(['output.md', 'shell.log', 'gate.md']);
    expect(t.sent).toEqual([]);
  });

  it('a double click on one opens it once, and does nothing to what is under it by then', async () => {
    const { t, seen, spot } = await files();
    const at0 = spot('output.md');
    await click(t, at0);
    wait(70);
    await click(t, at0);
    expect(seen).toEqual(['output.md']);
    wait(1000);
    // The rows move: a choice is where the file was.
    const c = t.a.mode.card;
    const stop = at(t, 'Stop here');
    c.opened = { on: 'see:x', x: stop[0], y: stop[1], at: Date.now() - 70 };
    await click(t, stop);
    expect(t.sent).toEqual([]);
  });

  it('neither gives nor takes time for consent: what comes just after a step further does nothing', async () => {
    const { t, seen, spot } = await files();
    const log = spot('shell.log');
    // A file does not start the time again ...
    await click(t, spot('output.md'));
    wait(70);
    await click(t, at(t, 'Accept & land')); // only selects it, so it needs no more time than that
    expect([phase(t), t.a.mode.card.using]).toEqual(['choosing', 'pick:accept']);
    await t.press(key('enter'));
    expect(phase(t)).toBe('confirming');
    // ... nor is one opened by the second click of what brought it up, nor does trying end that time.
    wait(70);
    await click(t, log);
    expect([seen, phase(t)]).toEqual([['output.md'], 'confirming']);
    if (cols >= 100) return; // this page has no files in the Inspector
    const box = t.a.mode.card.controls.find((x: any) => x.id === 'ack');
    const ack: [number, number] = [t.a.mode.card.body.x + box.x + 1, t.a.mode.card.body.y + box.y - t.a.mode.card.scroll];
    wait(70);
    await click(t, ack);
    expect(t.a.mode.card.model.phase.acked).toBe(false);
    wait(400);
    await click(t, spot('shell.log'));
    wait(70);
    await click(t, ack);
    expect([seen, t.a.mode.card.model.phase.acked]).toEqual([['output.md', 'shell.log'], true]);
    // The acceptance does.
    wait(70);
    await click(t, spot('gate.md'));
    wait(70);
    const confirm = [...t.a.mode.card.controls, ...t.a.mode.card.foot].find((x: any) => x.id === 'confirm');
    const inFoot = t.a.mode.card.foot.includes(confirm);
    const last: [number, number] = inFoot ? [confirm.x + 1, confirm.y] : [t.a.mode.card.body.x + confirm.x + 1, t.a.mode.card.body.y + confirm.y - t.a.mode.card.scroll];
    await click(t, last);
    expect([seen.length, t.sent.filter((s) => s.params.confirm_sha)]).toEqual([2, []]);
  });
});

describe('the graph beside an open decision', () => {
  const graphCell = (t: OpenRun, id: string): [number, number] => {
    const [b, area] = [t.a.seen.boxes.get(id), t.a.graphRect()];
    return [b.x - t.a.view.ox + area.x + 2, b.y - t.a.view.oy + area.y + 1];
  };
  const writing = async () => {
    const t = open(140, 40);
    await t.press('d', '2', key('enter'), ...'my note');
    wait(1000);
    return t;
  };
  const same = (t: OpenRun, before: string[]) => {
    t.a.render();
    expect([phase(t), t.a.mode.card.model.draft, t.screen()]).toEqual(['writing', 'my note', before]);
  };

  it('a press alone, one that is dragged away, or one with another button leaves the note as it is', async () => {
    const t = await writing();
    const before = t.screen();
    const [x, y] = graphCell(t, 'reviewer');
    pointer(t, x, y);
    same(t, before);
    pointer(t, x + 30, y + 5, { drag: true });
    pointer(t, x + 30, y + 5, { release: true });
    same(t, before);
    pointer(t, x, y, { button: 2 });
    pointer(t, x, y, { button: 2, release: true });
    same(t, before);
    pointer(t, x, y);
    t.a.gesture.cancel();
    pointer(t, x, y, { release: true });
    same(t, before);
    await click(t, graphCell(t, 'review_gate')); // the one that is open
    same(t, before);
    await t.press('!');
    expect(t.a.mode.card.model.draft).toBe('my note!');
  });

  it('a whole click goes to the step at once, and the note is there again later', async () => {
    const t = await writing();
    pointer(t, ...graphCell(t, 'reviewer'));
    pointer(t, ...graphCell(t, 'reviewer'), { release: true });
    expect([t.a.mode.kind, t.a.view.selected]).toEqual(['normal', 'reviewer']);
    expect(t.screen().join('\n')).not.toContain('my note');
    expect(t.screen().at(-1)).toContain('d decide review_gate');
    later();
    await t.press('d', '2', key('enter'));
    expect(t.screen().join('\n')).toContain('my note');
    expect(t.sent).toEqual([]);
  });
});

describe('while a note is written', () => {
  it('Tab and Shift-Tab stay in it in the Inspector, and Enter is a new line', async () => {
    const t = open(100, 30);
    await t.press('d', '2', key('enter'), ...'one');
    for (const k of [named('tab'), named('backtab'), named('tab'), named('tab')]) {
      await t.press(k);
      expect([t.a.mode.card.using, phase(t)]).toEqual(['text', 'writing']);
    }
    wait(7000);
    t.a.maybeFollow();
    t.a.message = null;
    t.a.render();
    expect(t.screen().at(-1)).toContain('enter new line');
    await t.press(key('enter'), 'x');
    expect([t.a.mode.card.model.draft, t.sent]).toEqual(['one\nx', []]);
  });

  it('a file that is clicked in the Inspector leaves the keyboard in the note', async () => {
    const t = open(100, 40);
    t.a.mode.card?.blur();
    const run = waiting();
    Object.assign(run.node('review_gate'), { artifact: '/r/.rex-wf/runs/r1/nodes/review_gate/iter-1/gate.md' });
    t.update(run);
    t.a.facts.of = () => ({ step: () => undefined, params: {}, file: () => ({ size: 1, lines: null }), summary: null });
    await t.press('d', '2', key('enter'), 'x');
    wait(1000);
    const seen = vi.spyOn(t.a, 'pickFile').mockResolvedValue(undefined);
    await click(t, at(t, 'gate.md'));
    expect(seen).toHaveBeenCalledTimes(1);
    expect([t.a.mode.card.using, phase(t)]).toEqual(['text', 'writing']);
  });

  it('on the card Tab goes to the buttons and the files, never to another choice', async () => {
    const snap = decision({ gate: { choices: [STOP, RETRY] as Choices } });
    for (const back of [false, true]) {
      const t = open(90, 40);
      const run = waiting();
      Object.assign(run.node('review_gate'), { artifact: snap.nodes.at(-1)!.artifact });
      t.update(run);
      await t.press('d', '2', key('enter'), 'x');
      const seen: string[] = [];
      for (let i = 0; i < 5; i++) {
        await t.press(named(back ? 'backtab' : 'tab'));
        seen.push(t.a.mode.card.using);
        const said = t.screen().join('\n');
        if (t.a.mode.card.using !== 'text') expect(said).not.toContain('new line');
      }
      expect(new Set(seen)).toEqual(new Set(['send', 'cancel', `see:${snap.nodes.at(-1)!.artifact}`, 'text']));
    }
  });

  it('on the card Enter does what the button under it says, and nothing before Tab', async () => {
    const t = open(90, 40);
    await t.press('d', '2', key('enter'), ...'why');
    later();
    await t.press(named('tab'));
    expect(t.a.mode.card.using).toBe('send');
    await t.press(key('enter'));
    expect(t.sent.map((s) => s.params)).toMatchObject([{ choice: 'retry', note: 'why' }]);
  });

  it.each([[100, 30], [90, 30]] as const)('Esc in %i × %i goes to the choices and then out, with the note kept', async (cols, rows) => {
    const t = open(cols, rows);
    await t.press('d', '2', key('enter'), ...'kept', key('esc'));
    expect([phase(t), t.a.mode.card.model.draft]).toEqual(['choosing', 'kept']);
    await t.press(key('esc'));
    expect(phase(t)).toBe('normal');
    if (cols === 90) return;
    later();
    await t.press('d', '2', key('enter'), CTRL_S);
    expect(t.sent.at(-1)!.params.note).toBe('kept');
  });

  it('the cursor stays in sight when the pane changes its size, unless the wheel had left it', async () => {
    const t = open(100, 30);
    await t.press('d', '2', key('enter'), ...'word '.repeat(56), 'Z');
    const more = 'word '.repeat(200);
    const cursor = () => t.screen().join('\n').includes('Z');
    expect(cursor()).toBe(true);
    for (const cols of [98, 100, 60, 140, 44, 100]) {
      resize(t, [cols, 30]);
      expect(cursor(), `${cols} columns`).toBe(true);
    }
    // Read back to the start of a longer one: that stays as well.
    t.a.onPaste(`\n${more}Y`);
    t.a.render();
    const end = () => t.screen().join('\n').includes('Y');
    expect(end()).toBe(true);
    const [x, y] = at(t, 'Y');
    for (let i = 0; i < 20; i++) pointer(t, x, y, { wheel: -1 });
    t.a.render();
    expect(end()).toBe(false);
    resize(t, [130, 30]);
    expect(end()).toBe(false);
  });
});

describe('what a confirm is about', () => {
  const LAND = [{ id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: true }, { id: 'rejected', label: 'Reject', note: 'optional', landing: true }] as Choices;
  const EDGES = [edge('land_gate', 'approved', 'land', { loop: true, max: 2, traversals: 1, on_exhausted: 'end' }), edge('land_gate', 'rejected', 'coder')];
  const at0 = (o: { edges?: RunSnapshot['edges']; choices?: Choices; gate?: Partial<NodeView> } = {}) => decision({ edges: o.edges ?? EDGES, gate: { choices: o.choices ?? LAND, ...o.gate } });
  const confirming = (id = 'approved') => {
    const m = new DecisionModel(at0(), { node_id: 'land_gate', iter: 1 });
    m.pick(id);
    if (m.phase.kind === 'writing') m.submit();
    m.answered(needs({ choice: id, ack_required: true, test_status: 'skipped' }));
    m.acknowledge(true);
    expect(m.phase).toMatchObject({ kind: 'confirming', acked: true });
    return m;
  };
  const CHANGED = 'What you would confirm changed: review it again';

  it('stands as long as only other things of the run change', () => {
    const m = confirming();
    const other = at0();
    other.nodes[0]!.status = 'working';
    other.generation++;
    m.observe(other);
    expect(m.phase).toMatchObject({ kind: 'confirming', acked: true });
  });

  it.each([
    ['its loop ran out', { edges: [{ ...EDGES[0]!, traversals: 2 }, EDGES[1]!] }],
    ['its loop was used once more', { edges: [{ ...EDGES[0]!, max: 5, traversals: 2 }, EDGES[1]!] }],
    ['it leads somewhere else', { edges: [edge('land_gate', 'approved', 'end'), EDGES[1]!] }],
    ['it has another name', { choices: [{ ...LAND![0]!, label: 'Approve all' }, LAND![1]!] }],
    ['it does not land any more', { choices: [{ ...LAND![0]!, landing: false }, LAND![1]!] }],
    ['the gate says something else', { gate: { detail: 'the reviewer took it back' } }],
  ])('is over when %s', (_n, o) => {
    const m = confirming();
    m.observe(at0(o));
    expect([m.phase.kind, m.notice]).toEqual(['choosing', { text: CHANGED, error: true }]);
    expect(m.submit()).toBeNull();
    // Picked again, it asks again, with nothing accepted.
    expect(m.pick('approved')).toMatchObject({ confirm_sha: null });
    m.answered(needs({ ack_required: true, test_status: 'skipped' }));
    expect(m.phase).toMatchObject({ kind: 'confirming', acked: false });
  });

  it('goes back to the note where the choice has one, and is STALE where the choice is gone', () => {
    const m = confirming('rejected');
    m.observe(at0({ edges: [EDGES[0]!, edge('land_gate', 'rejected', 'test')] }));
    expect([m.phase.kind, m.notice?.text]).toEqual(['writing', CHANGED]);
    const gone = confirming();
    gone.observe(at0({ choices: [LAND![1]!] }));
    expect(gone.phase).toMatchObject({ kind: 'stale', why: expect.stringContaining('not offered') });
  });

  it('does not begin with an answer to what the choice meant before', () => {
    const m = new DecisionModel(at0(), { node_id: 'land_gate', iter: 1 });
    m.pick('approved');
    m.observe(at0({ edges: [{ ...EDGES[0]!, traversals: 2 }, EDGES[1]!] }));
    expect(m.phase.kind).toBe('sending');
    m.answered(needs());
    expect([m.phase.kind, m.notice?.text]).toEqual(['choosing', CHANGED]);
  });

  it('is said on the page in both presentations, and `y` lands nothing', async () => {
    for (const [cols, rows] of [[100, 30], [90, 40]] as const) {
      const t = open(cols, rows, { answer: needs({ choice: 'accept' }) });
      await t.press('d', '3', key('enter'));
      expect(phase(t)).toBe('confirming');
      const run = waiting();
      Object.assign(run.node('review_gate'), { detail: 'Another review came in.' });
      t.update(run);
      expect(t.screen().join(' ').replace(/[│\s]+/g, ' ')).toMatch(/What you would confirm/);
      later();
      await t.press('y');
      expect(t.sent.filter((s) => s.params.confirm_sha)).toEqual([]);
    }
  });

  it('the changes are said whole for a branch with brackets in its name', () => {
    const m = new DecisionModel(at0(), { node_id: 'land_gate', iter: 1 });
    m.pick('approved');
    m.answered(needs({ question: 'Land it?', branch: 'fix(ui)-2' }));
    expect(m.phase).toMatchObject({ audit: { question: 'Land it?', commits: '3 commits over fix(ui)-2' } });
  });
});

describe('the files that a decision is about', () => {
  const G = '/r/.rex-wf/runs/r1/nodes/land_gate/iter-1';
  const [MD, DIFF, LOG, OUT] = [`${G}/gate.md`, '/r/.rex-wf/runs/r1/engine/integration.diff', '/r/.rex-wf/runs/r1/nodes/test/iter-1/shell.log', '/r/.rex-wf/runs/r1/nodes/coder/iter-1/output.md'];
  const at = (artifacts: string[], artifact: string | null = artifacts.includes(MD) ? MD : null) => decision({ gate: { artifact, artifacts, arrivals: [] } });
  const files = (m: DecisionModel) => m.evidence.map((e) => e.file);
  const model = (artifacts: string[]) => new DecisionModel(at(artifacts), { node_id: 'land_gate', iter: 1 });

  it('keep their places when some are gone, and new ones come where they belong', () => {
    const m = model([MD, DIFF, OUT]);
    for (const [now, want] of [[[DIFF, OUT], [MD, DIFF, OUT]], [[OUT], [MD, DIFF, OUT]], [[], [MD, DIFF, OUT]], [[DIFF, LOG], [MD, DIFF, OUT, LOG]], [[MD, DIFF, LOG], [MD, DIFF, OUT, LOG]]] as const) {
      m.observe(at([...now]));
      expect([...files(m)].sort()).toEqual([...want].sort());
      expect(files(m).filter((f) => f !== LOG)).toEqual([MD, DIFF, OUT]);
    }
    const late = model([DIFF]);
    late.observe(at([MD, DIFF]));
    expect(files(late)).toEqual([MD, DIFF]);
  });

  it('are those of this iteration of this gate in this run alone', () => {
    const desk = new DecisionDesk(async () => ({ ok: true }));
    const gate = { id: 'land_gate', iter: 1 };
    expect(files(desk.model(at([MD, DIFF]), gate))).toEqual([MD, DIFF]);
    expect(files(desk.card(at([DIFF]), gate).model)).toEqual([MD, DIFF]);
    expect(files(desk.model({ ...at([DIFF]), repo: '/other' }, gate))).toEqual([DIFF]);
    const next = decision({ gate: { artifact: null, artifacts: [DIFF], arrivals: [], iter: 2 } });
    desk.model(at([MD, DIFF]), gate);
    desk.observe('r1', next, null);
    expect(files(desk.model(next, { id: 'land_gate', iter: 2 }))).toEqual([DIFF]);
    expect(files(desk.model(at([DIFF]), gate))).toEqual([DIFF]); // forgotten with its iteration
  });

  it('do not keep the changes that stood in only while the workflow had picked nothing', () => {
    const run = (artifacts: string[]) => {
      const s = at(artifacts);
      const before = s.nodes.find((n) => n.finished_at && n.type === 'agent')!;
      Object.assign(before, { artifact: OUT, artifacts: ['/r/.rex-wf/runs/r1/nodes/coder/iter-1/diff.patch'] });
      Object.assign(s.nodes.find((n) => n.id === 'land_gate')!, { arrivals: [{ edgeId: 'e', fromIteration: before.iter, generation: 1, kind: 'forward' }] });
      s.edges = [{ ...edge(before.id, 'done', 'land_gate'), id: 'e' }];
      return s;
    };
    const m = new DecisionModel(run([MD]), { node_id: 'land_gate', iter: 1 });
    expect(files(m).map((f) => f.split('/').at(-1))).toEqual(['gate.md', 'output.md', 'diff.patch']);
    for (const now of [[MD, DIFF], [MD]]) {
      m.observe(run(now));
      expect(files(m).map((f) => f.split('/').at(-1))).toEqual(['gate.md', 'integration.diff', 'output.md']);
    }
  });
});
