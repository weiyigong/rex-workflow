/** Pilot 5.2: which choice of a gate is selected, that it can be seen, and that nothing but a deliberate step sends it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { palette } from '../../src/canvas/renderer.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import { NOW, Run, type OpenRun, gatedRun, key, openRun } from './helpers/calm.ts';
import { later, needs } from './helpers/decision.ts';
import { runOf } from './helpers/graph.ts';
import { setupBlocks } from './helpers/plugin.ts';
import { snapped } from './helpers/rexTheme.ts';

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
afterEach(() => vi.useRealTimers());

const CHOICES = [
  { id: 'approve', label: 'Accept synthesis', key: 'y', note: 'none', landing: false },
  { id: 'another_round', label: 'Run another round', note: 'required', landing: false },
  { id: 'stop', label: 'Stop discussion', note: 'none', landing: false },
];
const NEUTRAL = 'Choose an option · nothing selected';

/** A gate with these choices; the loop of the second one was used `used` times out of two. */
function waiting(o: { used?: number; detail?: string } = {}): Run {
  const run = gatedRun();
  Object.assign(run.node('review_gate'), { choices: CHOICES, detail: o.detail ?? 'discussion: agreed after 2 rounds' });
  const { edges } = run.snap;
  edges.splice(0, edges.length, ...edges.filter((e) => e.from !== 'review_gate'));
  const edge = (port: string, to: string, over: object = {}) => edges.push({ id: `review_gate.${port}->${to}`, from: 'review_gate', port, to, loop: false, max: null, traversals: 0, on_exhausted: null, ...over } as never);
  edge('approve', 'land');
  edge('another_round', 'planner', { loop: true, max: 2, traversals: o.used ?? 0, on_exhausted: 'blocked' });
  edge('stop', 'aborted');
  return run;
}

const SIZES = [['a card', 96, 30], ['a card', 100, 29], ['the Inspector', 100, 30], ['the Inspector', 180, 45]] as const;
/** What is said in the card, or in the Inspector, on one line. */
const flat = (t: OpenRun) => {
  const { x, w } = (t.a.mode.card?.rect ?? t.a.dock()) as { x: number; w: number };
  return t.screen().slice(0, -2).map((l) => l.slice(x, x + w)).join(' ').replace(/[│┃]/g, ' ').replace(/\s+/g, ' ');
};
const using = (t: OpenRun) => t.a.mode.card?.using ?? null;
const phase = (t: OpenRun) => t.a.mode.card?.model.phase.kind ?? t.a.mode.kind;
const row = (t: OpenRun, words: string) => t.screen().findIndex((l) => l.includes('❯') && l.includes(words));
async function open(cols: number, rows: number, run = waiting()): Promise<OpenRun> {
  const t = openRun(run, cols, rows, { inspector: true });
  await t.press('d');
  later();
  return t;
}

describe.each(SIZES)('in %s of %i × %i', (where, cols, rows) => {
  it('it opens with nothing selected, and then neither Enter nor Space sends anything', async () => {
    const t = await open(cols, rows);
    expect(t.a.inline).toBe(where === 'the Inspector');
    expect(using(t)).toBeNull();
    expect(flat(t)).toContain('Choose an option · nothing');
    for (const k of [key('enter'), ' '] as const) {
      await t.press(k);
      later();
    }
    expect([phase(t), t.calls]).toEqual(['choosing', []]);
    expect(flat(t)).toContain('the arrows or a number select a choice');
  });

  it('↓ selects the first and ↑ the last, and they go round within the choices', async () => {
    const down = await open(cols, rows);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      await down.press(key('down'));
      seen.push(using(down));
    }
    expect(seen).toEqual(['pick:approve', 'pick:another_round', 'pick:stop', 'pick:approve']);
    const up = await open(cols, rows);
    await up.press(key('up'));
    expect(using(up)).toBe('pick:stop');
    expect([down.calls, up.calls]).toEqual([[], []]);
  });

  it('a number and a click only select, and what Enter does is said by name', async () => {
    const t = await open(cols, rows);
    await t.press('1');
    expect([using(t), phase(t), t.calls]).toEqual(['pick:approve', 'choosing', []]);
    expect(row(t, 'Accept synthesis')).toBeGreaterThan(0);
    expect(flat(t)).toContain('Enter · Accept synthesis');
    expect(flat(t)).not.toContain(NEUTRAL);
    const y = t.screen().findIndex((l) => l.includes('Run another round'));
    t.click(t.screen()[y]!.indexOf('Run another') + 1, y);
    t.a.render();
    expect([using(t), phase(t), t.calls]).toEqual(['pick:another_round', 'choosing', []]);
    expect(flat(t)).toContain('Enter · Write feedback');
    await t.press(key('enter'));
    expect([phase(t), t.calls]).toEqual(['writing', []]);
  });

  it('a double click on another choice, and a key held down on it, go no further than to select it', async () => {
    const t = await open(cols, rows);
    const y = t.screen().findIndex((l) => l.includes('Accept synthesis'));
    const x = t.screen()[y]!.indexOf('Accept') + 1;
    for (let i = 0; i < 2; i++, vi.advanceTimersByTime(150)) t.click(x, y);
    expect([using(t), t.calls]).toEqual(['pick:approve', []]);
    const held = await open(cols, rows);
    for (let i = 0; i < 60; i++, vi.advanceTimersByTime(40)) await held.press('y');
    expect([using(held), held.calls]).toEqual(['pick:approve', []]);
  });

  it('the button that says what Enter does is one', async () => {
    const t = await open(cols, rows);
    await t.press('1');
    later();
    const y = t.screen().findIndex((l) => l.includes('Enter · Accept synthesis'));
    t.click(t.screen()[y]!.indexOf('Enter ·') + 2, y);
    await vi.waitFor(() => expect(t.sent.map((s) => s.params)).toMatchObject([{ node: 'review_gate', iter: 1, choice: 'approve' }]));
  });

  it('a gate that moves on under a selected choice takes no decision for it any more', async () => {
    const t = await open(cols, rows);
    await t.press('1');
    const run = waiting();
    run.node('review_gate').iter = 2;
    t.update(run);
    later();
    await t.press(key('enter'), 'y', '1', ' ');
    expect(t.calls).toEqual([]);
    expect(flat(t)).toContain('STALE');
  });
});

describe('what stays selected', () => {
  it('through every size, from the Inspector to the card and back, and a resize sends nothing', async () => {
    const t = await open(100, 30);
    await t.press('2');
    for (const [cols, rows] of [[96, 30], [100, 30], [100, 29], [180, 45], [60, 20], [100, 30]] as const) {
      t.a.scr.resize(cols, rows);
      t.a.render();
      expect(t.a.inline, `${cols}`).toBe(cols >= 100 && rows >= 30);
      expect(using(t)).toBe('pick:another_round');
      expect(row(t, 'Run another round')).toBeGreaterThan(0);
    }
    expect([phase(t), t.calls]).toEqual(['choosing', []]);
  });

  it('but the Enter that comes just as it changes over is not taken', async () => {
    const t = await open(100, 30);
    await t.press('1');
    t.a.scr.resize(96, 30);
    t.a.render();
    await t.press(key('enter'));
    expect(t.calls).toEqual([]);
    later();
    await t.press(key('enter'));
    expect(t.sent.map((s) => (s.params as any).choice)).toEqual(['approve']);
  });

  it('nothing, where nothing was', async () => {
    const t = await open(100, 30);
    t.a.scr.resize(96, 30);
    t.a.render();
    expect(using(t)).toBeNull();
    expect(flat(t)).toContain(NEUTRAL);
  });
});

describe('the words of the footer', () => {
  /** Clicks what the last row says under `words`. */
  const foot = (t: OpenRun, words: string) => {
    const y = t.screen().length - 1;
    const x = t.screen()[y]!.indexOf(words);
    expect(x, t.screen()[y]).toBeGreaterThanOrEqual(0);
    t.click(x + 1, y);
    t.a.render();
  };

  it('do what Enter does, and nothing for a choice that is out of sight', async () => {
    const run = waiting();
    run.node('review_gate').choices = [...CHOICES, ...Array.from({ length: 6 }, (_, i) => ({ id: `more_${i}`, label: `Something else ${i} that has more words than fit into one row`, note: 'none', landing: false }))] as never;
    const t = await open(100, 30, run);
    await t.press('1');
    expect(row(t, 'Accept synthesis')).toBeGreaterThan(0);
    later();
    const x = 90;
    for (let i = 0; i < 20; i++) t.mouse(x, 10, { wheel: 1 });
    t.a.render();
    expect(row(t, 'Accept synthesis')).toBe(-1);
    foot(t, 'enter Accept synthesis');
    expect(t.calls).toEqual([]);
    expect(row(t, 'Accept synthesis')).toBeGreaterThan(0); // it is brought back to look at
    later();
    foot(t, 'enter Accept synthesis');
    await vi.waitFor(() => expect(t.sent.map((s) => (s.params as any).choice)).toEqual(['approve']));
  });

  it('nor for one that was only just selected, or while none is', async () => {
    const t = await open(100, 30);
    expect(t.screen().at(-1)).not.toMatch(/enter \w/);
    await t.press('1');
    const y = row(t, 'Accept synthesis');
    later();
    t.click(80, y + 2); // the next one
    t.a.render();
    expect(using(t)).toBe('pick:another_round');
    foot(t, 'enter Write feedback');
    expect(phase(t)).toBe('choosing');
    later();
    foot(t, 'enter Write feedback');
    expect([phase(t), t.calls]).toEqual(['writing', []]);
  });
});

describe('before the keyboard is in it', () => {
  it('the choices are a preview that says which keys go there, and the arrows stay on the steps', async () => {
    const t = openRun(waiting(), 140, 40, { inspector: true });
    t.a.select('review_gate');
    t.a.render();
    expect(flat(t)).toMatch(/Choices · preview\s+Enter or d to choose/);
    await t.press(key('down'));
    expect([t.a.mode.kind, t.calls]).toEqual(['normal', []]);
  });

  it.each([
    [{ enter: 'open_selected', d: 'decide_selected' }, 'Enter or d to choose'],
    [{ x: 'decide_selected' }, 'x to choose'],
    [{ j: 'select_next' }, null],
  ] as const)('with the keys %j it says %s', async (keys, says) => {
    vi.useRealTimers();
    const t = await setupBlocks([Object.assign({ repo: '/r', detail: '', rex_session: null, canvas_block: null, started_at: '2026-01-01T00:00:00.000Z', workflow_changed: false, holds: [], overrides: [], generation: 1 }, waiting().snap) as never], { join: (async () => { throw new Error('no daemon'); }) as never });
    const b = await t.open('b', 'canvas', { run: waiting().snap.run_id }, 140, 40);
    t.rex.event('b', 'keys_changed', { keys: Object.entries(keys).map(([key, action]) => ({ key, action })) });
    await vi.waitFor(() => {
      const all = b.screen().replace(/[│┃]/g, ' ').replace(/\s+/g, ' ');
      expect(all).toContain('Choices · preview');
      if (says) expect(all).toContain(says);
      else expect(all).not.toContain('to choose');
    });
  });
});

describe('a way back that is used up, and one that is not', () => {
  it.each(SIZES)('in %s of %i × %i it is said before anything is written, and again over the note', async (_where, cols, rows) => {
    const t = await open(cols, rows, waiting({ used: 2 }));
    expect(flat(t)).toContain(t.a.inline ? 'no retries left: the run stops here, on a hold' : '2/2 used: the run stops here');
    await t.press('2', key('enter'));
    expect(phase(t)).toBe('writing');
    expect(flat(t)).toMatch(/No retries left \(2\/2 used\): "Run another round" stops the run on a hold, and a note starts nothing/);
    const ok = await open(cols, rows, waiting({ used: 1 }));
    await ok.press('2', key('enter'));
    expect(flat(ok)).not.toContain('a note starts nothing');
  });
});

describe('a gate about a discussion', () => {
  /** `discuss` at its gate, opened again `used` times out of two. */
  const discussed = (used: number, maxRounds?: number) => {
    const run = new Run(runOf(generateWorkflow('discuss', maxRounds ? { maxRounds } : {}) as never));
    const choices = [{ ...CHOICES[0]!, key: undefined }, ...CHOICES.slice(1)];
    run.done('start', 'out').done('agent_a', 'reply').done('agent_b', 'agree').done('synthesize').now('gate', 'waiting on you', { choices, detail: 'discussion: they agreed' } as never);
    run.count('gate.another_round>agent_a', used);
    run.snap.state = 'paused';
    return run;
  };

  it.each(SIZES)('in %s of %i × %i says how often it can be opened again, and for how many rounds', async (_where, cols, rows) => {
    for (const [used, max, says] of [[0, undefined, '2 reopens left, up to 4 rounds each'], [1, 6, '1 reopen left, up to 6 rounds each']] as const) expect(flat(await open(cols, rows, discussed(used, max)))).toContain(says);
    const over = await open(cols, rows, discussed(2));
    expect(flat(over)).toContain('no reopens left');
    await over.press('2', key('enter'));
    expect(flat(over)).toContain('No reopens left (2/2 used)');
    expect(over.calls).toEqual([]);
  });
});

describe.each(['dark', 'light'] as const)('what is selected can be seen (%s)', (theme) => {
  const t = TOKENS[theme];
  const of = (sgr: string, layer: 3 | 4) => {
    const m = new RegExp(`(?:^|;)${layer}8;2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
    return m ? `#${[1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, '0')).join('')}` : null;
  };

  it('its background stands out from the canvas more than that of a card, and every ink on it reaches 4.5', () => {
    const canvas = hexRgb(t.canvas);
    expect(contrast(hexRgb(t.selected), canvas)).toBeGreaterThanOrEqual(1.5);
    expect(contrast(hexRgb(t.selected), canvas)).toBeGreaterThan(contrast(hexRgb(t.raised), canvas) + 0.2);
    const { sel } = palette(theme === 'dark');
    for (const k of ['fg', 'dim', 'muted', 'working', 'needs', 'ok', 'error'] as const) {
      const ink = of(sel[k], 3)!;
      expect(contrast(hexRgb(ink), hexRgb(t.selected)), k).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(SIZES)('in %s of %i × %i it is filled, marked and bold, and its number is on a plate', async (_where, cols, rows) => {
    const o = await open(cols, rows);
    o.a.setTheme({ dark: theme === 'dark', fg: hexRgb(t.text), bg: hexRgb(t.canvas) });
    await o.press('1');
    const y = row(o, 'Accept synthesis');
    const line = o.screen()[y]!;
    const cell = (x: number) => o.a.scr.back[y * cols + x] as { ch: string; sgr: string };
    const at = line.indexOf('Accept synthesis');
    const selected = t.selected.toLowerCase();
    for (let x = at; x < at + 'Accept synthesis'.length; x++) {
      const { ch, sgr } = cell(x);
      if (ch === ' ') continue;
      const [fg, bg] = [of(sgr, 3)!, of(sgr, 4)!];
      expect(sgr).toMatch(/^1;/);
      expect(bg).toBe(selected);
      expect(contrast(hexRgb(fg), hexRgb(bg))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hexRgb(snapped(theme, fg)), hexRgb(bg))).toBeGreaterThanOrEqual(4.5);
    }
    expect(cell(line.indexOf('❯')).sgr).toMatch(/^1;/);
    const digit = cell(line.indexOf('1', line.indexOf('❯'))).sgr;
    const [fg, bg] = [of(digit, 3), of(digit, 4)];
    expect(/(^|;)7(;|$)/.test(digit) || bg !== selected, digit).toBe(true);
    expect(contrast(hexRgb(fg!), hexRgb(bg!))).toBeGreaterThanOrEqual(4.5);
    // The one beside it has none of that.
    const other = o.screen().findIndex((l) => l.includes('Run another round'));
    expect(o.a.scr.back[other * cols + o.screen()[other]!.indexOf('Run another')].sgr).not.toMatch(/^1;/);
  });
});

it('a landing is still confirmed in a step of its own', async () => {
  const run = waiting();
  run.node('review_gate').choices = [{ ...CHOICES[0]!, landing: true }] as never;
  const t = await open(100, 30, run);
  t.a.ipc.call = async (method: string, params: any) => (t.sent.push({ method, params }), params.confirm_sha ? { ok: true } : needs({ choice: 'approve', label: 'Accept synthesis' }));
  await t.press('1', key('enter'));
  expect(phase(t)).toBe('confirming');
  await t.press(key('enter')); // nothing is in use on the page that confirms
  expect(t.sent).toHaveLength(1);
});
