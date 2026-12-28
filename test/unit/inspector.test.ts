/** UX.7: the Step Inspector beside the graph, and the decision that is made in it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { statesOf } from '../../src/canvas/graphModel.ts';
import { NO_FACTS, type RunFacts, type StepDef, StepInspectorModel } from '../../src/canvas/inspectorModel.ts';
import { inspectorRect, inspectorWidth } from '../../src/canvas/inspectorView.ts';
import { PIXELS_SIGNED_OFF } from '../../src/canvas/pixels.ts';
import type { Row } from '../../src/canvas/inspectorRows.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import type { Key } from '../../src/canvas/term.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { NOW, type OpenRun, type Run, demoRun, gatedRun, key, openRun, teamRun } from './helpers/calm.ts';
import { SHA, later, needs } from './helpers/decision.ts';
import { ch, editorHarness, named, savedFile } from './helpers/editorHarness.ts';

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

const CTRL_S: Key = { kind: 'char', ch: 's', ctrl: true, alt: false };
const CHOICES: NodeView['choices'] = [
  { id: 'retry', label: 'Send back', note: 'required', landing: false },
  { id: 'accept', label: 'Accept & land', key: 'y', note: 'none', landing: true },
  { id: 'stop', label: 'Stop here', key: 'd', note: 'none', landing: false },
];

function waiting(): Run {
  const run = gatedRun();
  Object.assign(run.node('reviewer'), { detail: 'Empty title still saves.' });
  Object.assign(run.node('review_gate'), { choices: CHOICES });
  return run;
}
const open = (run: Run = waiting(), cols = 140, rows = 40) => openRun(run, cols, rows, { inspector: true });

/** The Inspector's own columns, without its line. */
function side(t: OpenRun): string[] {
  const { cols } = t.a.scr;
  const w = inspectorWidth(cols);
  return t.screen().slice(2, -2).map((l) => l.padEnd(cols).slice(cols - w + 1));
}
const words = (t: OpenRun) => side(t).join(' ').replace(/\s+/g, ' ');
const marks = (t: OpenRun) => t.screen().slice(2, -2).join('').split('❯').length - 1;
const text = (rows: readonly Row[], sep = '\n') => rows.map((r) => [...r.l, ...(r.r ?? [])].map((p) => p.text).join(' ')).join(sep);
const cells = (t: OpenRun) => t.a.scr.back as { ch: string; sgr: string }[];

/** Rows of the Inspector with the background of what is in use, and the same of everything left of it. */
function raised(t: OpenRun): { inside: number; outside: number } {
  const { cols, rows } = t.a.scr;
  const [from, bg] = [cols - inspectorWidth(cols), `4${t.a.p.selBg.slice(1)}`];
  const on = (y: number, a: number, b: number) => cells(t).slice(y * cols + a, y * cols + b).some((c) => c.sgr.includes(bg));
  const count = (a: number, b: number) => Array.from({ length: rows - 4 }, (_, y) => on(y + 2, a, b)).filter(Boolean).length;
  return { inside: count(from, cols), outside: count(0, from) };
}

describe('where it is', () => {
  it.each([[180, 40], [130, 40], [129, 34], [96, 34], [95, 0], [60, 0]])('a pane of %i columns gives it %i, on the right', (cols, w) => {
    expect(inspectorWidth(cols)).toBe(w);
    const t = open(waiting(), cols, 40);
    const x = cols - w;
    const rows = t.screen().slice(2, -2).map((l) => l.padEnd(cols));
    if (!w) {
      expect(t.a.dock()).toBeNull();
      expect(t.screen()[1]).toBe('─'.repeat(cols));
      return expect(t.a.graphRect().w).toBe(cols - 2);
    }
    expect(rows.every((l) => l[x] === '│')).toBe(true);
    expect(t.screen()[1]![x]).toBe('┬');
    expect(words(t)).toContain('needs you');
    expect(t.a.graphRect().x + t.a.graphRect().w).toBeLessThanOrEqual(x);
    expect(inspectorRect(cols, 40)).toEqual({ x: x + 2, y: 2, w: w - 4, h: 36 });
  });

  it('`i` hides and shows it: the selection stays, and the graph has the columns', async () => {
    const t = open();
    t.a.select('coder_1');
    t.a.render();
    const before = { screen: t.screen(), where: t.where() };
    await t.press('i');
    expect([t.a.view.selected, t.a.graphRect().w, t.a.dock()]).toEqual(['coder_1', 138, null]);
    expect(t.screen().at(-1)).toContain('i inspector');
    await t.press('i');
    expect(t.a.view.selected).toBe('coder_1');
    expect({ screen: t.screen(), where: t.where() }).toEqual(before);
    expect(t.screen().at(-1)).toContain('i hide inspector');
  });

  it('stays, with the selection, while `a` and `L` change what is beside it', async () => {
    const t = open();
    t.a.select('coder_1');
    t.a.render();
    const said = side(t);
    for (const k of ['a', 'a', 'L']) {
      await t.press(k);
      expect(side(t)).toEqual(said);
      expect(t.a.view.selected).toBe('coder_1');
    }
    expect(t.screen().join('\n')).toMatch(/^›.*coder_1/m); // the list marks it
  });

  it('says why `i` does nothing in a narrow pane', async () => {
    const t = open(waiting(), 90, 40);
    await t.press('i');
    expect(t.screen().slice(-2).join()).toContain('the Inspector needs a pane of 96 columns; this one has 90');
  });
});

describe('one place has the keyboard', () => {
  it('while the graph has it, nothing in the Inspector is marked, and Enter on a gate sends nothing', async () => {
    const t = open();
    for (const id of [null, 'coder_1', 'review_gate']) {
      t.a.view.selected = id;
      t.a.render();
      expect([side(t).join('').includes('❯'), raised(t).inside]).toEqual([false, 0]);
    }
    for (let i = 0; i < 5; i++) await t.press(key('enter'));
    expect(t.calls).toEqual([]);
    expect(t.a.mode.card.model.phase.kind).toBe('choosing');
  });

  it.each([['Tab', key('tab')], ['d', 'd']] as const)('%s goes into it: one mark, one bar, and no card raised', async (_n, k) => {
    const t = open();
    t.a.select('review_gate');
    t.a.render();
    expect(raised(t).outside).toBeGreaterThan(0);
    await t.press(k);
    expect(marks(t)).toBe(1);
    expect(side(t).find((l) => l.includes('❯'))).toContain('Send back');
    expect(raised(t).outside).toBe(0);
    expect(raised(t).inside).toBeGreaterThan(0);
    await t.press(key('down'));
    expect(marks(t)).toBe(1);
    expect(side(t).find((l) => l.includes('❯'))).toContain('Accept & land');
  });

  it('a click on a row goes there, and one on a step comes back', async () => {
    const t = open();
    const y = 2 + side(t).findIndex((l) => l.includes('Accept & land'));
    t.click(120, y);
    t.a.render();
    expect([t.a.inline, marks(t), t.calls.length]).toEqual([true, 1, 0]);
    expect(side(t).find((l) => l.includes('❯'))).toContain('Accept & land');
    const [b, area] = [t.a.seen.boxes.get('reviewer'), t.a.graphRect()];
    t.click(b.x - t.a.view.ox + area.x + 2, b.y - t.a.view.oy + area.y + 1);
    t.a.render();
    expect([t.a.mode.kind, side(t).join('').includes('❯')]).toEqual(['normal', false]);
  });

  it('Esc goes back one step at a time: note, choices, graph, following', async () => {
    const t = open();
    t.a.select('review_gate');
    await t.press('d');
    later();
    await t.press('1', ...'why');
    const phase = () => (t.a.mode.kind === 'card' ? t.a.mode.card.model.phase.kind : t.a.mode.kind);
    expect(phase()).toBe('writing');
    await t.press(key('esc'));
    expect(phase()).toBe('choosing');
    expect(t.a.mode.card.model.draft).toBe('why');
    await t.press(key('esc'));
    expect([phase(), t.a.view.selected]).toEqual(['normal', 'review_gate']);
    await t.press(key('esc'));
    expect([phase(), t.a.view.selected]).toEqual(['normal', null]);
    expect(t.calls).toEqual([]);
  });

  it('`d` with two gates asks which, and then goes into the one that was picked', async () => {
    const run = waiting();
    run.now('plan_gate', 'waiting on you');
    Object.assign(run.node('plan_gate'), { choices: [{ id: 'approve', label: 'Go ahead', note: 'none', landing: false }] });
    const t = open(run);
    await t.press('d');
    expect(t.a.mode.kind).toBe('gates');
    await t.press('1');
    const { node } = t.a.mode.card.model;
    expect(['plan_gate', 'review_gate']).toContain(node);
    expect(side(t)[0]).toContain(node);
    expect([t.a.inline, marks(t), t.calls.length]).toEqual([true, 1, 0]);
  });
});

describe('a decision in a pane of 100 × 30', () => {
  const ask = (o: Parameters<typeof needs>[0] = {}) => needs({ choice: 'accept', label: 'Accept & land', ...o });
  const start = async (answer = ask()) => {
    const t = open(waiting(), 100, 30);
    t.a.ipc.call = async (method: string, params: any) => (t.calls.push(method), t.sent.push({ method, params }), params.confirm_sha ? { ok: true } : answer);
    await t.press('d');
    later();
    return t;
  };

  it('has the reason, the choices with where they lead, and keys that are free', async () => {
    const t = await start();
    const all = words(t);
    for (const s of ['review_gate', 'needs you', 'Empty title still saves.', 'coder_1 used all 3 retries.', '1 Send back', '→ both coders ↺ 0/2 · note', '2 Accept & land', '→ integrate · confirm', '3 Stop here', '→ ends the run']) expect(all).toContain(s);
    expect(side(t).find((l) => l.includes('Accept & land'))).toMatch(/y\s*$/);
    expect(side(t).find((l) => l.includes('Stop here'))).not.toMatch(/d\s*$/); // `d` is the canvas's own
    for (const l of t.screen()) expect([...l].length).toBeLessThanOrEqual(100);
  });

  it('wants the note that a choice needs, and sends it with Ctrl-S', async () => {
    const t = await start();
    await t.press('1');
    expect(t.a.inline).toBe(true);
    await t.press(CTRL_S);
    expect(t.calls).toEqual([]);
    expect(t.a.mode.card.model.phase.kind).toBe('writing');
    await t.press(...'Reject a', key('enter'), ...'blank title');
    expect(words(t)).toContain('Reject a blank title');
    expect(t.calls).toEqual([]);
    later();
    await t.press(CTRL_S);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.params).toMatchObject({ node: 'review_gate', iter: 1, choice: 'retry', note: 'Reject a\nblank title' });
  });

  it('confirms a landing in a second step, for exactly the commit that it shows', async () => {
    const t = await start(ask({ overrides: ['complete reviewer: reviewed by hand'] }));
    await t.press('2');
    expect(t.a.inline).toBe(true);
    const all = words(t);
    for (const s of ['step 2 of 2', 'Branch main', 'Commit 1a2b3c4d5e', '3 commits over main', 'Tests ✓ passed', 'complete reviewer:', 'reviewed by hand']) expect(all).toContain(s);
    expect(side(t).map((l) => l.trim()).join('')).toContain(SHA);
    expect(marks(t)).toBe(1);
    expect(t.sent.every((s) => !s.params.confirm_sha)).toBe(true);
    later();
    await t.press('y');
    expect(t.sent.at(-1)!.params).toMatchObject({ node: 'review_gate', iter: 1, choice: 'accept', confirm_sha: SHA });
  });

  it('says one commit as one, and failed tests as FAILED', async () => {
    const t = await start(ask({ commit_count: 1, tests: 'failed', test_status: 'failed' }));
    await t.press('2');
    expect(words(t)).toContain('1 commit over main');
    expect(words(t)).toContain('Tests FAILED');
  });

  it('lands untested code only after `A`', async () => {
    const t = await start(ask({ ack_required: true, test_status: 'skipped', tests: 'skipped' }));
    await t.press('2');
    expect(words(t)).toContain('Tests SKIPPED');
    expect(words(t)).toContain('[ ] Land untested code at');
    later();
    await t.press('y');
    expect(t.sent.filter((s) => s.params.confirm_sha)).toEqual([]);
    await t.press('A');
    expect(words(t)).toContain('[x] Land untested code at');
    later();
    await t.press('A');
    expect(words(t)).toContain('[ ] Land untested code at');
    later();
    await t.press('A');
    later();
    await t.press('y');
    expect(t.sent.at(-1)!.params).toMatchObject({ choice: 'accept', confirm_sha: SHA, ack_untested: SHA });
  });

  it('a key that is held down goes one step and lands nothing', async () => {
    const t = await start();
    for (let i = 0; i < 30; i++) {
      vi.setSystemTime(Date.now() + 40);
      await t.press('y');
    }
    expect(t.a.mode.card.model.phase.kind).toBe('confirming');
    expect(t.sent.filter((s) => s.params.confirm_sha)).toEqual([]);
    later();
    await t.press('y');
    expect(t.sent.filter((s) => s.params.confirm_sha)).toHaveLength(1);
  });

  it('Esc and `n` go from the landing page to the choices', async () => {
    for (const k of [key('esc'), 'n'] as const) {
      const t = await start();
      await t.press('2');
      expect(t.a.mode.card.model.phase.kind).toBe('confirming');
      await t.press(k);
      expect(t.a.mode.card.model.phase.kind).toBe('choosing');
      expect(t.a.inline).toBe(true);
    }
  });

  it('another commit, or another result of its tests, has to be confirmed anew', async () => {
    for (const next of [ask({ approved_sha: 'f'.repeat(40) }), ask({ test_status: 'failed', tests: 'failed' })]) {
      const t = await start();
      await t.press('2');
      // The daemon refuses what was confirmed, and says what holds now.
      t.a.ipc.call = async (method: string, params: any) => (t.sent.push({ method, params }), next);
      later();
      await t.press('y');
      expect(t.a.mode.card.model.phase.kind).toBe('confirming');
      expect(t.a.mode.card.model.phase.acked).toBe(false);
      const { approved_sha, test_status } = next.needs_confirm;
      expect(words(t)).toContain(approved_sha!.slice(0, 10));
      expect(words(t)).toContain(test_status === 'failed' ? 'Tests FAILED' : 'Tests ✓ passed');
      const n = t.sent.length;
      await t.press('y'); // still held
      expect(t.sent).toHaveLength(n);
    }
  });

  it('a gate that moved on says STALE, keeps the note in sight, and decides nothing', async () => {
    const t = await start();
    await t.press('1', ...'my words');
    const run = waiting();
    run.node('review_gate').iter = 2;
    t.update(run);
    t.a.render();
    expect(words(t)).toContain('STALE');
    expect(words(t)).toContain('my words');
    later();
    await t.press(CTRL_S, 'y', '1', key('enter'));
    expect(t.calls).toEqual([]);
  });

  it('is on the card where it does not fit: a small pane, a hidden Inspector, or more facts than rows', async () => {
    for (const [cols, rows] of [[99, 40], [140, 29], [90, 40]] as const) {
      const t = open(waiting(), cols, rows);
      await t.press('d');
      expect(t.a.inline).toBe(false);
      expect(t.screen().join('\n')).toContain('Your decision · review_gate');
    }
    const hidden = open();
    await hidden.press('i', 'd');
    expect(hidden.screen().join('\n')).toContain('Your decision · review_gate');

    const long = await start(ask({ overrides: Array.from({ length: 12 }, (_, i) => `complete step_${i}: for a reason that takes a second line`) }));
    expect(long.a.inline).toBe(true);
    await long.press('2');
    expect(long.a.inline).toBe(false);
    expect(long.screen().join('\n')).toContain('Confirm 1a2b3c4d5e');
    await long.press(key('esc'));
    expect(long.a.inline).toBe(true);
  });

  it('goes over to the card and back when the pane changes, with the note', async () => {
    const t = await start();
    await t.press('1', ...'kept');
    for (const [cols, inline] of [[90, false], [140, true]] as const) {
      t.a.scr.resize(cols, 40);
      t.a.render();
      expect(t.a.inline).toBe(inline);
      expect(t.screen().join('\n')).toContain('kept');
    }
    expect(t.a.mode.card.model.draft).toBe('kept');
  });
});

describe('what it says of a step', () => {
  const page = (run: Run, id: string, o: { facts?: Partial<RunFacts>; w?: number } = {}) => {
    const node = run.node(id);
    const snap = Object.assign({ holds: [], overrides: [], generation: 1 }, run.snap);
    const decision = node.type === 'gate' && node.status === 'waiting on you' ? new DecisionModel(snap, { node_id: id, iter: node.iter }) : null;
    return new StepInspectorModel({ snap, node, state: statesOf(snap, NOW).get(id), now: NOW, decision, facts: o.facts ? { ...NO_FACTS, ...o.facts } : NO_FACTS });
  };
  const said = (...a: Parameters<typeof page>) => text(page(...a).rows(a[2]?.w ?? 36));

  it('its parts come in one order', () => {
    const run = teamRun();
    Object.assign(run.node('coder_1'), { detail: 'Wrote the form.', artifact: '/r/nodes/coder_1/iter-1/output.md', usage: { input: 1200, output: 340, cache_read: 0, cache_write: 0 } });
    const all = said(run, 'coder_1');
    const at = ['coder_1', 'agent', 'Wrote the form.', 'Usage', 'Files', 'Routes'].map((s) => all.indexOf(s));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(all).toContain('in 1.2k · out 340');
  });

  it.each([
    ['working', 'working', {}], ['needs you', 'needs you', {}], ['fail', 'failed', { finished_at: new Date(NOW).toISOString() }],
    ['cancelled', '⊘ stopped', { finished_at: new Date(NOW).toISOString() }], ['done', '✓  done', { finished_at: new Date(NOW).toISOString() }],
  ] as const)('a step that is `%s` has "%s" beside its name', (status, shown, o) => {
    const run = teamRun();
    run.now('coder_2', status, o);
    expect(said(run, 'coder_2').split('\n')[0]).toMatch(new RegExp(`${shown.replace('⊘ stopped', '⊘ (stopped|cancelled)')}$`));
  });

  it('a hold says why', () => {
    const run = teamRun();
    run.now('coder_2', 'needs you', { holds: [{ id: 'h', reason: 'timeout', detail: 'no answer for 20 minutes' }] as never });
    expect(said(run, 'coder_2')).toMatch(/timeout\.?[\s\S]*no answer for 20 minutes/i);
    expect(said(run, 'coder_2')).toContain('Press r');
  });

  it('what has to happen next, in a sentence', () => {
    const run = teamRun();
    run.done('coder_1');
    const next = (id: string) => said(run, id).replace(/\s+/g, ' ');
    expect(next('coder_2')).toMatch(/Next .*starts after both coders finish\. coder_1 is done\./);
    expect(next('reviewer')).toMatch(/Next Starts after both coders finish\./);
  });

  it('a script has its command, filled in, and where it runs', () => {
    const def: StepDef = { argv: ['npm', 'test', '--', '{{params.what}}'], cwd: 'repo', subdir: 'app' };
    const all = said(demoRun(), 'test', { facts: { step: () => def, params: { what: 'title spec' } } });
    expect(all).toContain('$  npm test -- ');
    expect(all).toContain('title spec');
    expect(all).toContain('repo/app');
  });

  it('a wait has the whole command, which can be copied, and how long it still waits', async () => {
    const command = `rex-wf signal --run r1 --started-at 2026-12-27T11:58:55.000Z --node test --iter 1 --signal-id ${'a1b2'.repeat(8)}`;
    const run = demoRun();
    run.now('test', 'waiting');
    Object.assign(run.node('test'), { type: 'wait', wait: { signal: 'deploy', signal_id: 'x', deadline: new Date(NOW + 600_000).toISOString(), command } });
    const rows = page(run, 'test').rows(30);
    const from = rows.findIndex((r) => text([r]).startsWith('rex-wf signal'));
    let copied = '';
    for (const r of rows.slice(from)) {
      const l = text([r]);
      if (!l) break;
      copied += `${l}\n`;
    }
    // As a shell reads what was copied, rows and all.
    expect(copied.replace(/\\\n/g, '').trim()).toBe(command);
    expect(text(rows, ' ')).toContain('10m');
    expect(text(rows.slice(0, 1))).toMatch(/waiting$/);

    const t = open(run);
    t.a.select('test');
    await t.press(key('tab'), key('enter'));
    expect(t.a.mode.kind).toBe('signal');
    expect(t.calls).toEqual([]);
  });

  it('how long a gate waits is said in minutes: nothing on the screen moves while the run rests', () => {
    const t = open();
    t.a.render();
    expect(words(t)).toContain('◇ decision · waiting 1m ');
    const before = t.a.scr.dump();
    vi.setSystemTime(NOW + 50_000);
    t.a.render();
    expect(t.a.scr.dump()).toBe(before);
    vi.setSystemTime(NOW + 60_000);
    t.a.render();
    expect(words(t)).toContain('waiting 2m ');
  });

  it('files that are not there are told apart, and cannot be opened', () => {
    const run = teamRun();
    const m = page(run, 'reviewer');
    expect(m.files).toEqual([{ name: 'output.md', note: 'not run yet', path: null }]);
    expect(m.rows(36).filter((r) => r.id !== undefined)).toEqual([]);
    const row = m.rows(36).find((r) => text([r]).includes('output.md'))!;
    expect([...row.l, ...row.r!].filter((p) => p.text.trim()).every((p) => p.ink === 'dim')).toBe(true);

    Object.assign(run.node('coder_1'), { artifact: '/r/nodes/coder_1/iter-1/output.md', artifacts: ['/r/nodes/coder_1/iter-1/diff.patch', '/r/nodes/coder_1/iter-1/gone.md'] });
    const facts = { file: (f: string) => (f.endsWith('gone.md') ? null : f.endsWith('.patch') ? { size: 900, lines: { added: 142, removed: 38 } } : { size: 2100, lines: null }) };
    const coder = page(run, 'coder_1', { facts });
    expect(coder.files.map((f) => [f.name, f.note])).toEqual([['output.md', '2.1k'], ['diff.patch', '+142 −38']]);
    expect(coder.pickOf('file:/r/nodes/coder_1/iter-1/diff.patch').index).toBe(1);
  });

  it('every route is told, also those that the graph does not draw', () => {
    for (const run of [teamRun(), waiting(), demoRun()]) for (const n of run.snap.nodes) {
      const rows = page(run, n.id).rows(36);
      const all = text(rows).split('Routes')[1] ?? '';
      const label = (id: string) => run.snap.nodes.find((x) => x.id === id)!;
      for (const e of run.snap.edges) {
        const [from, to] = [label(e.from), label(e.to)];
        if (e.to === n.id && from.type !== 'join') expect(all, `${e.id} into ${n.id}`).toContain(`←  ${from.label}`.slice(0, 20));
        if (e.from === n.id && to.type !== 'join' && !/^coder_/.test(to.id)) expect(all, `${e.id} from ${n.id}`).toMatch(new RegExp(`[→⊘]  ${to.label.slice(0, 12)}`));
      }
    }
    expect(said(waiting(), 'coder_1')).toContain('returned ↺ 3/3');
  });

  it('no row is wider than the column', () => {
    for (const w of [30, 36]) for (const run of [teamRun(4), waiting(), demoRun()]) for (const n of run.snap.nodes)
      for (const r of page(run, n.id).rows(w)) expect([...r.l, ...(r.r ?? [])].reduce((s, p) => s + [...p.text].length, 0), text([r])).toBeLessThanOrEqual(w);
  });
});

describe('it can be read', () => {
  const REX = { // the text colours of Rex's own themes, which `terminalUseThemePalette` snaps to
    dark: ['#888681', '#D47563', '#9ACA86', '#E8C96B', '#6A9BCC', '#9B87F5', '#3CBE8C', '#E2E1DA', '#A6A59B', '#F4A9A9', '#A8D166', '#FAB319', '#9FC5F4', '#F3AAC5', '#79D7B3', '#EFEEEB', '#E5E4E1'],
    light: ['#0A0A0A', '#A84B3A', '#2E7C4C', '#8A6220', '#184E95', '#882B4D', '#066049', '#B6B5AA', '#51504D', '#E34A4A', '#639900', '#B87700', '#3886E5', '#D55382', '#199F70', '#E2E1DA', '#141413'],
  };
  const lab = (hex: string): number[] => {
    const { r, g, b } = hexRgb(hex);
    const [x, y, z] = [r, g, b].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
    const [l, m, s] = [0.4122214708 * x + 0.5363325363 * y + 0.0514459929 * z, 0.2119034982 * x + 0.6806995451 * y + 0.1073969566 * z, 0.0883024619 * x + 0.2817188376 * y + 0.6299787005 * z].map(Math.cbrt) as [number, number, number];
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  const snapped = (theme: 'dark' | 'light', hex: string) => {
    const at = lab(hex);
    const far = (c: string) => Math.hypot(...lab(c).map((v, i) => v - at[i]!));
    return REX[theme].reduce((a, b) => (far(b) < far(a) ? b : a));
  };
  const ink = (sgr: string, layer: 3 | 4) => {
    const m = new RegExp(`(?:^|;)${layer}8;2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
    return m && `#${m.slice(1).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  };

  it.each(['dark', 'light'] as const)('%s: each letter reaches 4.5, as sent and in the colours of the theme', async (theme) => {
    const t = TOKENS[theme];
    const low = new Set<string>();
    let letters = 0;
    const look = (o: OpenRun) => {
      o.a.setTheme({ dark: theme === 'dark', fg: hexRgb(t.text), bg: hexRgb(t.canvas) });
      o.a.render();
      const { cols, rows } = o.a.scr;
      for (let y = 2; y < rows - 2; y++) for (let x = cols - inspectorWidth(cols) + 1; x < cols; x++) {
        const c = cells(o)[y * cols + x]!;
        if (!c.ch.trim()) continue;
        const [fg, bg] = [ink(c.sgr, 3), ink(c.sgr, 4) ?? t.canvas];
        if (!fg) { low.add(`no colour for ${c.ch}`); continue; }
        letters++;
        if (contrast(hexRgb(fg), hexRgb(bg)) < 4.5) low.add(`${c.ch} ${fg} on ${bg}`);
        // The check alone is green, and says nothing that the word beside it does not.
        if (fg !== t.ok && contrast(hexRgb(snapped(theme, fg)), hexRgb(bg)) < 4.5) low.add(`${c.ch} ${fg} on ${bg}, forced`);
      }
    };
    for (const run of [waiting(), teamRun(), demoRun()]) for (const n of run.snap.nodes) {
      const o = open(run);
      o.a.select(n.id);
      look(o);
      await o.press(key('tab'));
      look(o);
    }
    const o = open(waiting(), 100, 30);
    o.a.ipc.call = async () => needs({ choice: 'accept', ack_required: true, test_status: 'skipped', tests: 'skipped' });
    await o.press('d');
    later();
    await o.press('1', ...'words');
    look(o);
    await o.press(key('esc'), '2');
    expect(o.a.mode.card.model.phase.kind).toBe('confirming');
    look(o);
    expect([...low]).toEqual([]);
    expect(letters).toBeGreaterThan(3000);
  });

  it('pixels are still not signed off', () => expect(PIXELS_SIGNED_OFF).toBe(false));
});

describe('it reads what the run left', () => {
  let repo: string;
  beforeEach(() => void (repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-inspector-'))));
  afterEach(() => fs.rmSync(repo, { recursive: true }));

  it('the command, its parameters, the diff counts and the size of a log that grows', () => {
    const run = teamRun();
    const dir = path.join(repo, '.rex-wf', 'runs', 'r1');
    const put = (f: string, s: string) => { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };
    put('engine/events.jsonl', `${JSON.stringify({ type: 'run_started', params: { task: 'x' } })}\n`);
    const patch = put('nodes/coder_1/iter-1/diff.patch', 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n+c\n d\n');
    const log = put('nodes/coder_2/iter-1/output.md', 'one');
    Object.assign(run.snap, { repo });
    Object.assign(run.node('coder_1'), { artifact: patch });
    Object.assign(run.node('coder_2'), { artifact: log });
    const t = open(run);
    t.a.select('coder_1');
    t.a.render();
    expect(words(t)).toContain('diff.patch +2 −1');
    t.a.select('coder_2');
    t.a.render();
    expect(words(t)).toContain('output.md writing');
  });

  it('nothing of a snapshot without a repo is an error', () => {
    const run = teamRun();
    Object.assign(run.snap, { repo: undefined });
    expect(() => open(run)).not.toThrow();
  });
});

describe('`i` in the editor', () => {
  it('opens the form of the selected step and closes it; in a text it is a letter', async () => {
    const h = editorHarness(savedFile(), { cols: 140, rows: 40 });
    h.a.view.selected = 'start';
    await h.a.onKey(ch('i'));
    expect(h.a.form?.id).toBe('start');
    if (h.a.form.view.typing) {
      const before = h.a.doc.text();
      await h.a.onKey(ch('i'));
      expect([h.a.form?.id, h.a.doc.text()]).toEqual(['start', before]);
      for (let i = 0; i < 20 && h.a.form.view.typing; i++) await h.a.onKey(named('tab'));
    }
    expect(h.a.form.view.typing).toBe(false);
    await h.a.onKey(ch('i')); // asks once if something was typed
    if (h.a.form) await h.a.onKey(ch('i'));
    expect([h.a.form, h.a.view.selected, h.a.mode.kind]).toEqual([null, 'start', 'normal']);
  });
});
