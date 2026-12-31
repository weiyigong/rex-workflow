/** Regressions of the UX.6 review on the run canvas: what it draws, says and does with keys and clicks. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isStep, unitOf } from '../../src/canvas/calm.ts';
import { runBadge, statesOf } from '../../src/canvas/graphModel.ts';
import { MotionModel } from '../../src/canvas/motion.ts';
import { type ViewState, SceneCache, buildScene, edgesOf, labelParts, progressOf } from '../../src/canvas/renderer.ts';
import { TOKENS, contrast, coloursFor, hexRgb } from '../../src/canvas/theme.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { NOW, Run, type Shot, coderIds, gatedRun, key, openRun, shoot, templateOf } from './helpers/calm.ts';
import { type Raw, graphOf, runOf } from './helpers/graph.ts';

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());
const later = (ms = 1000) => void vi.setSystemTime(Date.now() + ms);

/** start → fan of gates → join → done; each gate says yes or no. */
const gatesOf = (n: number): Raw => {
  const ids = Array.from({ length: n }, (_, i) => `g${i + 1}`);
  return {
    nodes: [{ id: 'start', type: 'start' }, ...ids.map((id) => ({ id, type: 'gate' })), { id: 'work', type: 'shell', cmd: 'x' }, { id: 'all', type: 'join' }, { id: 'done', type: 'end' }],
    edges: [...[...ids, 'work'].map((to) => ({ from: 'start.out', to })), ...ids.map((id) => ({ from: `${id}.approved`, to: 'all' })), { from: 'work.ok', to: 'all' }, { from: 'all.out', to: 'done' }],
  };
};
const CHOICES = [{ id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: false }, { id: 'rejected', label: 'Send back', key: 'n', note: 'none', landing: false }];
const gatesRun = (n: number, iter = 1): Run => {
  const r = new Run(runOf(gatesOf(n))).done('start', 'out').now('work');
  for (let i = 1; i <= n; i++) r.now(`g${i}`, 'waiting on you', { iter, choices: CHOICES } as never);
  return r;
};
const foot = (t: { screen(): string[] }) => t.screen().at(-1)!.trim();
const info = (t: { screen(): string[] }) => t.screen().at(-2)!.trim();
const decided = (t: { sent: { method: string; params: any }[] }) => t.sent.filter((c) => c.method === 'gate_decide').map((c) => c.params);

describe('S3: `d` with several decisions', () => {
  it('always asks which one, and a digit there never decides anything', async () => {
    const t = openRun(gatesRun(2));
    expect(t.a.current()).toBe('g1'); // followed: that is no choice of the user's
    expect(foot(t)).toContain('d decide (2)');
    await t.press('d');
    expect(t.a.mode.kind).toBe('gates');
    expect(t.screen().join('\n')).toMatch(/❯ \[1\] g1[\s\S]*\[2\] g2/);
    later();
    await t.press('2');
    expect(t.a.mode).toMatchObject({ kind: 'card' });
    expect(t.a.current()).toBe('g2');
    expect(decided(t)).toEqual([]);
    // Also when one of them was picked.
    await t.press(key('esc'), 'd');
    expect(t.a.mode.kind).toBe('gates');
    await t.press(key('esc'));
    expect(t.a.mode.kind).toBe('normal');
  });

  it('reaches more than nine by the arrows and Enter, in a small pane too', async () => {
    const t = openRun(gatesRun(12), 100, 18);
    await t.press('d');
    expect(t.screen().join('\n')).toContain('1–8 of 12');
    await t.press(key('up'));
    expect(t.screen().join('\n')).toMatch(/❯ {5}g12/);
    await t.press(key('up'), key('enter'));
    expect([t.a.mode.kind, t.a.current()]).toEqual(['card', 'g11']);
    expect(decided(t)).toEqual([]);
  });

  it('opens an entry only in the iteration that it was listed for, and its place does not move', async () => {
    const t = openRun(gatesRun(3));
    await t.press('d');
    // The first is decided elsewhere, the second is in another round.
    const run = gatesRun(3).done('g1', 'approved').now('g2', 'waiting on you', { iter: 2, choices: CHOICES } as never);
    t.update(run);
    expect(t.a.mode.kind).toBe('gates');
    await t.press('2');
    expect(t.a.mode.kind).toBe('normal');
    expect(foot(t)).toContain('g2 · iter 1 waits for you no longer');
    await t.press('d', '2');
    expect([t.a.mode.kind, t.a.current()]).toEqual(['card', 'g3']);
    // With none left there is nothing to choose.
    await t.press(key('esc'), 'd');
    t.update(gatesRun(3).done('g1').done('g2').done('g3'));
    expect(t.a.mode.kind).toBe('normal');
  });
});

describe('S4: a jump to a step that needs nobody any more', () => {
  it('leaves no other step in use until the user picks one', async () => {
    const t = openRun(gatesRun(2, 2));
    expect(t.a.focusTarget({ node_id: 'g2', iter: 1 }, t.a.snap)).toBe(false);
    expect(t.a.current()).toBeNull();
    for (const k of [key('enter'), '1', 'y', 'v', 'r'] as const) {
      later();
      await t.press(k);
    }
    later(60_000);
    t.update(gatesRun(2, 2)); // nor does following pick one meanwhile
    t.a.maybeFollow();
    await t.press(key('enter'), '1');
    expect([t.a.current(), t.a.mode.kind]).toEqual([null, 'normal']);
    expect(t.calls).toEqual([]);
    await t.press(key('esc'));
    expect(t.a.current()).toBe('g1');
  });
});

describe('S5 and S14: what a click at the bottom or at an edge does', () => {
  const at = (t: { screen(): string[] }, text: string) => ({ x: t.screen().at(-1)!.indexOf(text), y: t.screen().length - 1 });

  it('a key that became another one between press and release does nothing', async () => {
    const run = gatedRun();
    (run.snap as any).paused = true;
    const t = openRun(run);
    const c = at(t, 'p resume');
    expect(c.x).toBeGreaterThanOrEqual(0);
    t.mouse(c.x, c.y);
    t.update(gatedRun());
    expect(at(t, 'd decide').x).toBe(c.x);
    t.mouse(c.x, c.y, { release: true });
    await vi.waitFor(() => expect(foot(t)).toContain('does something else now'));
    expect([t.a.mode.kind, t.calls]).toEqual(['normal', []]);
    // The same words for another iteration are another thing, too.
    t.a.message = null;
    t.a.render();
    const d = at(t, 'd decide');
    t.mouse(d.x, d.y);
    t.update(gatedRun().now('review_gate', 'waiting on you', { iter: 2 }));
    t.mouse(d.x, d.y, { release: true });
    expect(t.a.mode.kind).toBe('normal');
    // Unchanged, it acts.
    t.a.message = null;
    t.a.render();
    t.click(d.x, d.y);
    expect(t.a.mode.kind).toBe('card');
  });

  it('`‹ N` and `N ›` act on a clean release alone', () => {
    const t = openRun(gatedRun(), 100, 40);
    t.a.select('planner');
    t.a.render();
    const y = t.screen().findIndex((r) => /\d( \S)? › *$/.test(r));
    const x = t.screen()[y]!.lastIndexOf('›');
    const was = t.where();
    t.mouse(x, y);
    expect([t.a.view.selected, t.where()]).toEqual(['planner', was]);
    t.mouse(x - 30, y + 9, { release: true });
    expect([t.a.view.selected, t.where()]).toEqual(['planner', was]);
    t.click(x, y);
    expect(t.a.view.selected).not.toBe('planner');
    expect(t.where()[t.a.view.selected]).toBeDefined();
    expect(t.a.mode.kind).toBe('normal'); // it goes there, and opens nothing
  });
});

describe('S6: a second step that needs you', () => {
  const run = (o: { a?: boolean; b?: boolean }) => {
    const r = new Run(runOf(gatesOf(2))).done('start', 'out').now('work');
    if (o.a) r.now('g1', 'waiting on you', { choices: CHOICES } as never);
    if (o.b) r.now('g2', 'needs you', { holds: [{ reason: 'crashed', detail: 'gone' }] as never });
    return r;
  };
  it('takes away no selection that was made with it in sight; Esc goes where the footer says', async () => {
    const t = openRun(run({ a: true }));
    t.update(run({ a: true, b: true }));
    expect(t.a.current()).toBe('g1');
    expect(foot(t)).toContain('esc g2 needs you');
    for (let i = 0; i < 3; i++) {
      t.a.select('work');
      later(10_000);
      t.a.maybeFollow();
      t.update(run({ a: true, b: true }));
      expect(t.a.current(), `time ${i}`).toBe('work');
      expect(foot(t)).toContain('esc g2 needs you');
    }
    await t.press(key('esc'));
    expect([t.a.current(), t.a.view.selected]).toEqual(['g2', null]);
    expect(foot(t)).not.toContain('esc ');
  });

  it('still ends a selection that was there before it, once', () => {
    const t = openRun(run({}));
    t.a.select('work');
    later(10_000);
    t.update(run({ b: true }));
    expect(t.a.current()).toBe('g2');
    t.a.select('work');
    later(10_000);
    t.update(run({ b: true }));
    t.a.maybeFollow();
    expect(t.a.current()).toBe('work');
  });
});

describe('S12: trouble with the notifications', () => {
  it('is said beside the reason of the selected step, not in place of it', () => {
    const run = gatedRun().now('coder_1', 'error', { holds: [{ reason: 'crashed', detail: 'exit status 137' }] as never });
    (run.snap as any).hooks = { counts: { pending: 0, attempting: 0, delivered: 0, failed: 2, unknown: 0 }, problems: [], blocked: null };
    const t = openRun(run, 110);
    t.a.select('coder_1');
    t.a.render();
    expect(info(t)).toMatch(/^coder_1 ✗ error.* crashed: exit status 137 .*! notifications: 2 failed$/);
  });
});

describe('V1: a loop whose only way out is its limit', () => {
  const wf = {
    nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'shell', cmd: 'x' }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'a', loop: true, max_traversals: 3, on_exhausted: 'done' }],
  };
  it.each([96, 140, 180])('is drawn with that way out, in a run and in the editor (%i columns)', (cols) => {
    for (const all of [false, true]) for (const g of [graphOf(wf), new Run(runOf(wf)).done('start', 'out').now('a').graph()]) {
      const s = shoot(g, { cols, rows: 30, all });
      expect(s.seen.routes.length).toBeGreaterThan(0);
      for (const r of s.seen.routes) expect(edgesOf(r).every((id) => typeof id === 'string') && edgesOf(r).length).toBeGreaterThan(0);
      expect(s.seen.routes.some((r) => edgesOf(r).some((id) => id.includes('~exhausted')))).toBe(true);
      expect(['a', 'done'].every((id) => s.seen.boxes.has(id))).toBe(true);
    }
  });
});

describe('V2: an end that a run draws nowhere', () => {
  it.each(['discuss', 'race', 'gated'] as const)('%s: no key gets to it, and none throws', async (name) => {
    const t = openRun(new Run(runOf(generateWorkflow(name, {}) as unknown as Raw)).done('start', 'out'), 180, 45);
    const { layout } = t.a.scene.calm.plan;
    const hidden = t.a.snap.nodes.filter((n: { id: string }) => unitOf(layout, n.id) < 0).map((n: { id: string }) => n.id);
    expect(hidden.length).toBeGreaterThan(0);
    const reached = new Set<string>();
    for (let i = 0; i < t.a.snap.nodes.length; i++) {
      await t.press(key('tab'));
      const at = t.a.current();
      reached.add(at);
      for (const k of ['up', 'down', 'left', 'right'] as const) {
        await t.press(key(k));
        expect(t.a.seen.boxes.has(t.a.current()), `${k} from ${at}: ${t.a.current()}`).toBe(true);
        t.a.select(at);
      }
    }
    for (const id of hidden) expect(reached).not.toContain(id);
    // Picked in the list, it is at the step that leads there.
    await t.press('L');
    t.a.select(hidden[0]);
    await t.press('L');
    expect(t.a.seen.boxes.has(t.a.view.selected)).toBe(true);
    for (const k of ['up', 'down'] as const) await t.press(key(k));
  });

  it('a run that was stopped there is followed at its gate', () => {
    const run = gatedRun().done('review_gate', 'stop').done('aborted', 'done');
    run.snap.transitions = [];
    Object.assign(run.went('review_gate.stop>aborted').snap, { state: 'ended', detail: 'aborted' });
    const t = openRun(run);
    expect(t.a.seen.boxes.has(t.a.current())).toBe(true);
    expect(t.a.current()).toBe('review_gate');
  });
});

describe('V3: a line that leaves the screen', () => {
  const names = (run: Run, id: string) => run.graph().edges.filter((e) => e.from === id || e.to === id);
  it.each([2, 3, 4])('is there or named at the edge, for whatever step is selected (gated, %i coders)', (n) => {
    const run = gatedRun(n);
    const bad: string[] = [];
    let cut = 0;
    const cache = new SceneCache();
    for (let cols = 96; cols <= 132; cols += 3) for (const selected of ['review_gate', 'test_gate', 'land_gate', 'integrate', 'reviewer', 'resolve_conflicts']) for (const all of [false, true]) {
      const s = shoot(run, { cols, rows: 40, selected, all, cache });
      const { layout } = s.scene.calm!.plan;
      const win = s.view.window!;
      const there = (id: string) => { const u = unitOf(layout, id); return u >= win.from && u <= win.to; };
      const text = s.rows.join('\n');
      for (const e of names(run, selected)) {
        const far = e.from === selected ? e.to : e.from;
        if (unitOf(layout, far) < 0 || !there(selected) || s.scene.main!.has(e.id)) continue; // the way itself has its count
        const ids = s.seen.routes.flatMap(edgesOf);
        const member = coderIds(n).includes(far) || far === 'join_coders';
        const named = [far, far.slice(0, 7), ...(member ? ['both coders', `all ${n} coders`, 'the coders', 'coders'] : [])].some((w) => new RegExp(`(?:→|to|from)(?: [\\w·]+)* ${w}`).test(text));
        if (!there(far)) cut++;
        if (!ids.includes(e.id) && !(!there(far) && named) && there(far)) bad.push(`${cols} ${selected}: ${e.id} is not drawn`);
        if (!there(far) && !named && !/\bfrom \d+ (gates|steps)/.test(text)) bad.push(`${cols} ${selected}: ${e.id} goes off the screen without a word`);
      }
    }
    expect(bad.slice(0, 8).join('\n')).toBe('');
    expect(cut).toBeGreaterThan(20);
  });

  it('says which branch it is, and does so for the last transition too', () => {
    const run = gatedRun().done('review_gate', 'accept').now('integrate');
    run.snap.transitions = [];
    run.went('review_gate.accept>integrate');
    const said = new Set<string>();
    for (let cols = 60; cols <= 110; cols++) for (const selected of ['planner', 'plan_gate', 'coder_1', 'reviewer', 'test_gate', 'land_gate', 'land']) for (const all of [false, true]) {
      const s = shoot(run, { cols, rows: 40, selected, all });
      const [a, b] = ['review_gate', 'integrate'].map((id) => s.seen.boxes.has(id));
      const text = s.rows.join('\n');
      if (a && !b) {
        expect(text, `${cols}, ${selected}`).toMatch(/(accept → integr\S*|to integr\S*) ›/);
        said.add('accept');
      }
      if (all && s.seen.boxes.has('test_gate') && !s.seen.boxes.has('land_gate')) {
        expect(text, `${cols}, ${selected}`).toMatch(/(override → land\S*|to land\S*) ›/);
        said.add('override');
      }
    }
    expect([...said].sort()).toEqual(['accept', 'override']);
  });
});

describe('V4: how the run got where it is', () => {
  it('a round of retries is kept while the reviewer works again, and is over when the run goes on from it', () => {
    const run = new Run(runOf(templateOf('gated'))).done('start', 'out').done('planner', 'ready').done('plan_gate', 'approve');
    run.done('reviewer', 'revise_1');
    run.count('reviewer.revise_1>coder_1', 1).count('reviewer.revise_2>coder_2', 1);
    run.went('reviewer.revise_1>coder_1', 'loop').went('reviewer.revise_2>coder_2', 'loop');
    const trace = () => run.graph().run!;
    const ids = (set: ReadonlySet<string>) => [...set].map((id) => id.split('->')[0]).sort();
    expect(ids(trace().latest)).toEqual(['reviewer.revise_1', 'reviewer.revise_2']); // sent back together
    run.done('coder_1', 'done', { iter: 2 }).went('coder_1.done>join_coders', 'forward', 2).done('coder_2', 'done', { iter: 2 }).went('coder_2.done>join_coders', 'forward', 2);
    run.done('join_coders', 'out', { iter: 2 }).now('reviewer', 'working', { iter: 2 }).went('join_coders.out>reviewer', 'forward', 2);
    expect(ids(trace().history)).toEqual(['reviewer.revise_1', 'reviewer.revise_2']);
    const s = shoot(run, { cols: 180, rows: 40 });
    const back = s.seen.routes.filter((r) => edgesOf(r).some((id) => id.startsWith('reviewer.revise_') && !id.includes('~exhausted')));
    expect(back.length).toBeGreaterThan(0);
    for (const r of back) expect(r.style).toBe('solid');
    run.done('reviewer', 'pass', { iter: 2 }).now('integrate').went('reviewer.pass>integrate', 'forward', 2);
    expect(ids(trace().history)).toEqual([]);
  });
});

describe('V5 and V6: the same truth on card, list, footer and header', () => {
  const stopped = () => {
    const run = new Run(runOf(templateOf('gated'))).done('start', 'out').done('planner', 'ready').done('plan_gate', 'stop').done('aborted', 'done');
    return run.went('plan_gate.stop>aborted');
  };
  const text = (s: Shot, id: string) => { const b = s.seen.boxes.get(id)!; const [x, y] = s.at(b.x, b.y); return s.rows[y + 2]!.slice(x + 1, x + b.w - 1).trim(); };

  it('a gate that stopped the run has no check, and nothing of the way was gone with it', () => {
    const run = stopped();
    const s = shoot(run, { cols: 180, rows: 40 });
    expect(text(s, 'plan_gate')).toBe('stop');
    expect(progressOf(s.g, s.scene)[0]).toBe(1); // the planner
    const went = new Run(runOf(templateOf('gated'))).done('start', 'out').done('planner', 'ready').done('plan_gate', 'approve').now('coder_1').went('plan_gate.approve>coder_1');
    expect(progressOf(shoot(went, { cols: 180, rows: 40 }).g, s.scene)[0]).toBe(2);
    expect(text(shoot(went, { cols: 180, rows: 40 }), 'plan_gate')).toBe('✓ approve');
  });

  it.each([['stopped', '⊘', 'muted'], ['failed', '✗', 'error']] as const)('an end that the run %s at says that in the list, the footer and the graph, with no green', async (outcome, icon, tone) => {
    const run = stopped();
    run.node('aborted').outcome = outcome;
    Object.assign(run.snap, { state: 'ended', detail: outcome });
    expect(runBadge(run.node('aborted'))).toEqual({ icon, text: outcome, tone });
    expect(runBadge(run.node('aborted'), statesOf(run.snap).get('aborted'))).toEqual({ icon, text: outcome, tone });
    const t = openRun(run);
    const p = t.a.p;
    const cells = (y: number) => [...t.screen()[y]!].map((c, x) => ({ c, sgr: t.a.scr.back[y * t.a.scr.cols + x].sgr as string }));
    const says = (y: number, p: { ok: string; error: string } & Record<typeof tone, string> = t.a.p, ink: string = p[tone]) => {
      const row = cells(y);
      expect(row.filter((x) => x.c !== ' ' && x.sgr.includes(p.ok))).toEqual([]);
      const at = t.screen()[y]!.indexOf(`${icon} ${outcome}`);
      expect(at).toBeGreaterThanOrEqual(0);
      for (const x of row.slice(at, at + outcome.length + 2)) if (x.c !== ' ') expect(x.sgr).toContain(ink);
    };
    // The graph: at the gate that sent it there.
    const y = t.screen().findIndex((r) => r.includes(`${icon} aborted`));
    expect(y).toBeGreaterThan(0);
    const mark = cells(y)[t.screen()[y]!.indexOf(`${icon} aborted`)]!;
    expect(mark.sgr.includes(p.error)).toBe(outcome === 'failed');
    expect(t.screen()[0]).toContain('1/9 main path');
    await t.press('L');
    for (const selected of ['planner', 'aborted']) { // its row on its own, and selected
      t.a.select(selected);
      t.a.render();
      const at = selected === 'aborted' ? t.a.p.sel : t.a.p;
      says(t.screen().findIndex((r, i) => i > 1 && i < t.screen().length - 2 && / aborted\b/.test(r)), at, outcome === 'failed' ? at.error : at.dim); // an end is quiet in the list, unless it failed
    }
    says(t.screen().length - 2);
    expect(t.screen().at(-2)).toMatch(new RegExp(`^ aborted ${icon} ${outcome}`));
    // Nor does it flash as something that went well.
    const m = new MotionModel({ reduced: false });
    const before = stopped();
    before.node('aborted').status = 'not reached';
    m.observe(before.snap, NOW);
    m.observe(run.snap, NOW + 10);
    expect([...m.inMotion(NOW + 20).badges]).toEqual([]);
  });

  it('an end that completes the run keeps its check', () => {
    expect(runBadge({ type: 'end', status: 'done', iter: 1, finished_at: 'x', outcome: 'completed' })).toEqual({ icon: '✓', text: 'done', tone: 'ok' });
  });

  it('a step that escalated says so everywhere, and never flashes green', async () => {
    const run = gatedRun();
    const n = run.node('reviewer');
    expect(runBadge(n, statesOf(run.snap).get('reviewer'))).toMatchObject({ icon: '→', text: 'escalated', tone: 'dim' });
    const t = openRun(run);
    t.a.select('reviewer');
    t.a.render();
    expect(info(t)).toMatch(/^reviewer → escalated/);
    await t.press('L');
    expect(t.screen().find((r) => r.includes(' reviewer '))).toMatch(/→ escalated/);
    expect(t.screen().join('\n')).not.toMatch(/✓ revise_1/);
    const before = gatedRun().now('reviewer', 'working', { iter: 4 });
    before.snap.transitions = [];
    const m = new MotionModel({ reduced: false });
    m.observe(before.snap, NOW);
    m.observe(run.snap, NOW + 10);
    expect([...m.inMotion(NOW + 20).badges].filter(([, as]) => as === 'check')).toEqual([]);
  });

  it('only the check of a finished step is green, in the list and in the footer', async () => {
    const t = openRun(gatedRun());
    t.a.select('planner');
    const inks = (y: number, words: string) => {
      t.a.render();
      const x = t.screen()[y]!.indexOf(words);
      expect(x).toBeGreaterThanOrEqual(0);
      return [...words].map((_, i) => t.a.scr.back[y * t.a.scr.cols + x + i].sgr as string);
    };
    const p = t.a.p;
    const check = (cells: string[], { ok }: { ok: string } = p) => {
      expect(cells[0]).toContain(ok);
      for (const c of cells.slice(2)) expect(c).not.toContain(ok);
    };
    check(inks(t.screen().length - 2, '✓ ready'));
    await t.press('L');
    check(inks(t.screen().findIndex((r) => r.startsWith('❯')), '✓ ready'), p.sel); // its row is the one in use
  });
});

describe('V7: the counts of a stage', () => {
  const row = (set: (r: Run) => void, selected: string | null = null) => {
    const r = gatedRun(5);
    r.snap.transitions = [];
    for (const id of ['join_coders', 'reviewer', 'review_gate']) Object.assign(r.node(id), { status: 'not reached', iter: 0, started_at: null, finished_at: null });
    set(r);
    const s = shoot(r, { cols: 140, rows: 30, selected });
    const y = s.rows.findIndex((x) => x.includes('5 coders'));
    expect(y).toBeGreaterThan(0);
    const x = s.rows[y]!.indexOf('5 coders') - 2;
    return s.rows[y + 1]!.slice(x + 1, s.rows[y]!.indexOf('│', x + 4)).trim();
  };
  it('only what is done counts as done', () => {
    const work = (n: number) => (r: Run) => coderIds(n).forEach((id) => r.now(id));
    expect(row((r) => { work(4)(r); r.now('coder_5', 'queued'); })).toMatch(/^●\s?4 .*…\s?1$/);
    expect(row((r) => { work(3)(r); r.done('coder_4').done('coder_5', 'cancelled'); })).toMatch(/●\s?3 .*✓\s?1.*⊘\s?1/);
    for (const state of ['superseded', 'cancelled', 'queued']) expect(row((r) => { work(4)(r); r.done('coder_5', state); }), state).not.toContain('✓');
    // One that has no room for all of them says that there is more.
    expect(row((r) => { r.now('coder_1').done('coder_2').now('coder_3', 'needs you').now('coder_4', 'error', { holds: [{ reason: 'x', detail: 'y' }] as never }).done('coder_5', 'cancelled'); })).toMatch(/✗.*◇.*(\+$|●.*✓.*⊘)/);
  });
});

describe('V8: a state moves nothing', () => {
  const places = (s: Shot) => Object.fromEntries([...s.seen.boxes.values()].map((b) => [b.id, s.at(b.x, b.y).join()]));
  it('sideways: what needs you off screen comes and goes in columns of its own', () => {
    let shown = 0;
    for (let cols = 96; cols <= 140; cols++) for (const selected of ['land', 'test', 'planner']) {
      const [calm, loud] = [gatedRun(), gatedRun().now('coder_1', 'error', { holds: [{ reason: 'x', detail: 'y' }] as never }).now('land', 'working')];
      const [a, b] = [calm, loud].map((r) => shoot(r, { cols, rows: 40, selected }));
      expect(places(b!), `${cols}, ${selected}`).toEqual(places(a!));
      if (/^ ‹ \d+ ✗/m.test(b!.rows.join('\n'))) shown++;
    }
    expect(shown).toBeGreaterThan(3);
  });

  it('up or down: a member that a full stage shows keeps its place when another one starts', () => {
    const cache = new SceneCache();
    const run = (...at: string[]) => { const r = gatedRun(5); for (const id of coderIds(5)) r.done(id); for (const id of at) r.now(id); return r; };
    const o = { cols: 160, rows: 34, cache };
    const members = (s: Shot) => coderIds(5).filter((id) => s.scene.boxes.has(id));
    const first = shoot(run('coder_3'), o);
    expect(members(first)).toContain('coder_3');
    let was = first;
    for (const at of [['coder_3', 'coder_1'], ['coder_3', 'coder_1', 'coder_5'], ['coder_1', 'coder_5']]) {
      const s = shoot(run(...at), o);
      for (const id of members(s)) if (members(was).includes(id)) expect(places(s)[id], `${id} with ${at}`).toBe(places(was)[id]);
      was = s;
    }
  });
});

describe('V9: a report that failed', () => {
  const failed = (label?: string) => {
    const r = gatedRun();
    for (const id of ['integrate', 'test', 'land_gate', 'land']) r.done(id, id === 'land_gate' ? 'approve' : 'pass');
    r.done('review_gate', 'accept').done('report', 'error');
    if (label) r.node('report').label = label;
    return r;
  };
  it('is named from 128 to 134 columns', () => {
    let clipped = 0;
    for (let cols = 128; cols <= 134; cols++) for (const selected of [null, 'planner', 'reviewer']) {
      const s = shoot(failed(), { cols, rows: 40, selected });
      expect(s.rows.join('\n'), `${cols}, ${selected}`).toMatch(/✗ report( failed| ›)/);
      if (!s.seen.boxes.has('report')) clipped++;
    }
    expect(clipped).toBeGreaterThan(3);
  });

  it('a long title covers no line, arrow or other word', () => {
    const title = 'The final report of everything that was landed';
    for (let cols = 132; cols <= 180; cols += 4) for (const selected of ['reviewer', 'test_gate', 'land_gate']) {
      const view: ViewState = { ox: 0, oy: 0, selected: null }; // the pane that is open meanwhile
      const [good, bad] = [gatedRun(), failed(title)].map((r) => {
        for (const id of ['integrate', 'test', 'land_gate', 'land']) r.done(id, id === 'land_gate' ? 'approve' : 'pass');
        r.done('review_gate', 'accept');
        return shoot(r, { cols, rows: 40, selected, all: true, view });
      });
      const [a, b] = [good!, bad!].map((s) => s.rows.map((r) => [...r]));
      b!.forEach((row, y) => row.forEach((c, x) => {
        const was = a![y]![x]!;
        if (/[│╎╌╭╮╰╯├┤┬┴┼▴▾▸◂]/.test(was)) expect(c, `${cols} at ${x},${y}: ${row.join('')}`).toBe(was);
      }));
      expect(bad!.rows.join('\n')).toMatch(/✗ .*(failed|›)/);
    }
  });
});

describe('V10: a stage that is one card with counts', () => {
  it('can be selected; Enter lists its members, and Esc goes back to it, then to the run', async () => {
    const t = openRun(gatedRun(5), 140, 30);
    const summary = t.a.scene.calm.plan.layout.frames[0].summary as string;
    expect(summary).toBeTruthy();
    t.a.select('plan_gate');
    t.a.render();
    await t.press(key('right'));
    expect(t.a.view.selected).toBe(summary);
    expect(foot(t)).toContain('enter members');
    expect(info(t)).toContain('coder_1 · coder_2');
    await t.press(key('enter'));
    expect(t.a.listView).toBe(true);
    expect(t.a.listRows.map((n: { id: string }) => n.id)).toEqual(coderIds(5));
    expect(coderIds(5)).toContain(t.a.view.selected);
    expect(foot(t)).toContain('esc graph');
    await t.press(key('down'));
    expect(t.a.view.selected).toBe('coder_2');
    await t.press(key('esc'));
    expect([t.a.listView, t.a.view.selected]).toEqual([false, summary]);
    await t.press(key('esc'));
    expect([t.a.view.selected, t.a.current()]).toEqual([null, 'review_gate']);
    // A click on the counts does the same.
    const y = t.screen().findIndex((r) => r.includes('5 coders'));
    t.click(t.screen()[y]!.indexOf('5 coders'), y);
    await vi.waitFor(() => expect(t.a.listView).toBe(true));
    await t.press('L'); // and L leaves the stage, for the graph
    expect(t.a.listView || t.a.stage === null).toBe(true);
    expect(t.calls).toEqual([]);
  });

  it('goes on from it to both sides, and to the cards that it shows', async () => {
    const t = openRun(gatedRun(5), 140, 30);
    const summary = t.a.scene.calm.plan.layout.frames[0].summary as string;
    t.a.select(summary);
    await t.press(key('right'));
    expect(t.a.view.selected).toBe('reviewer');
    t.a.select(summary);
    await t.press(key('left'));
    expect(t.a.view.selected).toBe('plan_gate');
    // With room for all of them again, the first one takes its place.
    t.a.select(summary);
    t.a.render();
    t.a.scr.resize(140, 60);
    t.a.render();
    expect(t.a.scene.calm.plan.layout.frames[0].summary ?? 'coder_1').toBe(t.a.view.selected);
  });
});

describe('V11: a graph that the calm layout does not know', () => {
  const manual = (): Run => {
    const wf = templateOf('gated');
    wf.nodes.forEach((n, i) => (n.ui = { x: 16 + i * 240, y: 40 + (i % 3) * 120 }));
    return new Run(runOf(wf));
  };
  it.each([['lead', () => new Run(runOf(generateWorkflow('lead', {}) as unknown as Raw))], ['places of its own', manual]] as const)('%s: progress is of the main path, and `a` shows the rest', (_, make) => {
    const run = make().done('start', 'out');
    const g = run.graph();
    const scene = buildScene(g, { cols: 170, rows: 40 });
    expect(scene.mode).not.toBe('calm');
    const [none, all] = progressOf(g, scene);
    expect(none).toBe(0);
    const steps = g.nodes.filter((n) => !['start', 'end', 'join'].includes(n.kind));
    expect(all).toBeGreaterThan(1);
    expect(all).toBeLessThan(steps.length);
    const [calm, more] = [false, true].map((x) => shoot(g, { cols: 180, rows: 45, all: x }));
    expect(more!.seen.routes.length).toBeGreaterThan(calm!.seen.routes.length);
    expect([...calm!.seen.boxes]).toEqual([...more!.seen.boxes]);
    const main = scene.main!;
    for (const id of main) expect(calm!.seen.routes.flatMap(edgesOf)).toContain(id);
    // Off the way, a step that failed or was never needed adds nothing.
    const first = [...scene.way!].map((id) => g.nodes.find((n) => n.id === id)!).find((n) => !['start', 'end', 'join'].includes(n.kind))!;
    run.done(first.id, 'done');
    expect(progressOf(run.graph(), scene)[0]).toBe(1);
  });

  it('the last transition stands out, and what was not travelled is dashed', () => {
    const run = manual().done('start', 'out').done('planner').now('plan_gate', 'waiting on you').went('planner.done>plan_gate');
    const s = shoot(run, { cols: 180, rows: 45, all: true });
    const of = (id: string) => s.seen.routes.find((r) => edgesOf(r).some((e) => e.startsWith(id)))!;
    expect(of('planner.done').look).toMatchObject({ tone: 'muted', strong: true });
    expect(of('plan_gate.revise_plan')).toMatchObject({ style: 'dashed', look: { tone: 'rail' } });
  });
});

describe('V13: colours on a background that is nearly Rex’s', () => {
  it.each(['#353636', '#2F3030', '#3A3B3B', '#1F1F1E', '#F0EEE6', '#E9E7DF'])('%s: words reach 4.5 and lines 3', (hex) => {
    const bg = hexRgb(hex);
    const c = coloursFor(bg.r < 128, { fg: null, bg }) as unknown as Record<string, { r: number; g: number; b: number }>;
    for (const k of ['text', 'faint', 'muted', 'working', 'attention', 'failed', 'ok']) expect(contrast(c[k]!, bg), k).toBeGreaterThanOrEqual(4.5);
    for (const k of ['rail', 'line']) expect(contrast(c[k]!, bg), k).toBeGreaterThanOrEqual(3);
  });
  it('V18: the light line is the one of the specification', () => {
    expect(TOKENS.light.line).toBe('#6F7178');
    expect(contrast(hexRgb(TOKENS.light.line), hexRgb(TOKENS.light.canvas))).toBeCloseTo(4.626, 2);
  });
});

describe('V15: words at the edge of the screen', () => {
  it('are known to every line that they stand on', () => {
    let on = 0;
    for (let cols = 96; cols <= 128; cols += 2) {
      const s = shoot(gatedRun(), { cols, rows: 40, all: true });
      const text = s.rows.join('\n');
      for (const m of ['from land_gate', 'from 2 gates', 'from test_gate · land_gate', 'to both coders', 'to planner']) {
        if (!text.includes(m)) continue;
        const lanes = s.seen.routes.filter((r) => labelParts(r).some((w) => w.text.includes(m)));
        for (const r of lanes) {
          on++;
          const w = labelParts(r).find((x) => x.text.includes(m))!;
          const [x, y] = s.at(w.x, w.y);
          expect(s.rows[y]!.slice(x, x + w.text.length)).toBe(w.text);
        }
        expect(lanes.length, `${cols}: ${m}`).toBeGreaterThan(0);
      }
    }
    expect(on).toBeGreaterThan(5);
  });
});

describe('V16: a stage of short names', () => {
  it('its title leaves the corner of the frame alone', () => {
    const wf: Raw = {
      nodes: [{ id: 'start', type: 'start' }, ...['a', 'b'].map((id) => ({ id, type: 'shell', cmd: 'x' })), { id: 'j', type: 'join' }, { id: 'done', type: 'end' }],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'start.out', to: 'b' }, { from: 'a.ok', to: 'j' }, { from: 'b.ok', to: 'j' }, { from: 'j.out', to: 'done' }],
    };
    for (const cols of [96, 140]) {
      const row = shoot(graphOf(wf), { cols, rows: 30 }).rows.find((r) => r.includes('Parallel · 2'))!;
      expect(row).toMatch(/╭┄ Parallel · 2 ┄*╮/);
    }
  });
});

describe('V17: the wheel', () => {
  it('goes on in its direction at every width, to both ends and no further', () => {
    const bad: string[] = [];
    for (let cols = 96; cols <= 128; cols++) {
      const t = openRun(gatedRun(), cols, 40);
      t.a.select('planner');
      t.a.render();
      const from = () => t.a.view.window.from as number;
      const { layout } = t.a.scene.calm.plan;
      const last = layout.units.findLastIndex((u: { ids: string[] }) => u.ids.some((id) => isStep(layout, id)));
      const roll = (d: number) => {
        for (let i = 0, was = -1; i < 20 && from() !== was; i++) {
          was = from();
          t.mouse(60, 20, { wheel: d });
        }
      };
      roll(1);
      if (t.a.view.window.to < last) bad.push(`${cols}: stands still at ${JSON.stringify(t.a.view.window)}`);
      roll(-1);
      if (from() !== 0) bad.push(`${cols}: does not come back`);
    }
    expect(bad).toEqual([]);
  });

  it('moves a graph of ranks although a step is selected', () => {
    const t = openRun(new Run(runOf(generateWorkflow('lead', {}) as unknown as Raw)).done('start', 'out'), 70, 24);
    expect(t.a.scene.calm).toBeUndefined();
    t.a.select(t.a.snap.nodes[1].id);
    t.a.render();
    const at = () => [t.a.view.ox, t.a.view.oy].join();
    const seen = new Set([at()]);
    for (let i = 0; i < 6; i++) {
      t.mouse(30, 12, { wheel: 1 });
      t.a.render();
      seen.add(at());
    }
    expect(seen.size).toBeGreaterThan(2);
  });
});
