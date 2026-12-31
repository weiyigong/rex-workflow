/** The look of Home, Needs You and the Monitor in a narrow and in a wide pane: what a row says, what is known, and what a click or a key does. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { Screen, textWidth } from '../../src/canvas/buffer.ts';
import { drawRunList } from '../../src/canvas/listView.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import type { RunIndexEntry } from '../../src/engine/runsIndex.ts';
import { needLines } from '../../src/plugin/needsYou.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { run, settle, setupBlocks } from './helpers/plugin.ts';
import { snapped } from './helpers/rexTheme.ts';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const choices = [{ id: 'a', label: 'Approve', note: 'none', landing: false }, { id: 'r', label: 'Reject', note: 'none', landing: false }] as NodeView['choices'];
const gate = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ id: 'land_gate', type: 'gate', label: 'land_gate', status: 'waiting on you', choices, started_at: ago(4), ...over });
const agent = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ id: 'coder', label: 'coder', status: 'working', provider: 'claude', block_id: 'block:c', started_at: ago(5), ...over });

type Setup = Awaited<ReturnType<typeof setupBlocks>>;
type Block = Awaited<ReturnType<Setup['open']>>;
const WIDTHS = [58, 132] as const;
const FLAVORS = ['needs_you', 'monitor', 'home'] as const;

async function drop(t: Setup): Promise<void> {
  t.daemon.up = false;
  t.daemon.conns.at(-1)!.drop();
  await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
  await settle();
}
/** A connection that fails for another reason than that nobody is there. */
const breaks = (t: Setup, why: string) => Object.defineProperty(t.daemon, 'runs', { get: () => { throw new Error(why); } });
/** The first lines of the entries, without the marker, the button and the marks of what is beyond. */
const entries = (b: Block) => b.lines().filter((l) => /^[❯ ] [◇◉⚠⊘]/.test(l)).map((l) => l.slice(2).replace(/ +(review|canvas|pane)$/, '').replace(/[↑↓]$/, '').trimEnd());
const footer = (b: Block) => b.lines().at(-1)!.trim();

describe('two entries never read the same', () => {
  /** Of each of the others the first one differs in one place: at the end, in the middle, at the start. */
  const IDS = ['nightly-checkout-alpha-release-0001', 'nightly-checkout-alpha-release-0002', 'nightly-checkout-bravo-release-0001', 'weekly-checkout-alpha-release-0001'];
  const runs = (repos: readonly string[]) => IDS.flatMap((id, i) => repos.map((repo, j) =>
    run(`${id}${j ? `-${j}` : ''}`, [gate({ iter: 3, label: 'Look at the release candidate', provider: 'codex' })], { workflow: id.split('-')[0]!, repo, started_at: ago(100 - i - 10 * j) })));

  it.each([[40, ['/a/my-app']], [50, ['/a/my-app', '/b/other-repository']], ...WIDTHS.flatMap((w) => [['/a/my-app'], ['/a/my-app', '/b/other-repository']].map((repos) => [w, repos] as const))] as const)('%i columns, in %j', async (cols, repos) => {
    const t = await setupBlocks(runs(repos), { now: () => NOW });
    for (const flavor of ['needs_you', 'home']) {
      const b = await t.open(flavor, flavor, undefined, cols, 60);
      const said = entries(b);
      expect(said).toHaveLength(IDS.length * repos.length);
      for (const { key } of (await b.list()).items.slice(0, said.length)) {
        await b.call('select', { key });
        const now = entries(b);
        expect(new Set(now).size, now.join('\n')).toBe(said.length);
        expect(b.lines().every((l) => textWidth(l) <= cols)).toBe(true);
      }
      if (repos.length > 1) for (const l of said) expect(l).toMatch(/ · (my-app|other-repository) · /);
    }
  });

  it('nor do two steps of one run, whatever their labels have in common', async () => {
    const labels = ['Look at the result of plan A in full', 'Look at the result of plan B in full', 'Same', 'Same'];
    const t = await setupBlocks([run('a-run-with-a-name-of-its-own', labels.map((label, i) => gate({ id: `gate_${i}`, label })))], { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 58, 20);
    for (const { key } of (await b.list()).items) {
      await b.call('select', { key });
      expect(new Set(entries(b)).size, b.screen()).toBe(4);
    }
  });

  it('the Monitor cuts the names of runs so that they differ', async () => {
    const t = await setupBlocks(runs(['/a/a-repository-with-a-long-name']), { now: () => NOW });
    const b = await t.open('b', 'monitor', undefined, 58, 40);
    const names = b.lines().slice(2, -1).filter((l) => l && !l.includes('◇')).map((l) => l.trim().split(/ {2,}/)[0]);
    expect(names).toHaveLength(4);
    expect(new Set(names).size, names.join('\n')).toBe(4);
  });
});

describe('two targets never look the same, whichever is selected or under the pointer (58 columns)', () => {
  /** The rows of the entries as they are drawn, also the button, but not which one is in use or lit: only what tells them apart. */
  const rows = (b: Block, mark: RegExp) => b.lines().filter((l) => mark.test(l)).map((l) => l.slice(1).replace(/ +(review|canvas|pane|preview|read)$/, '').replace(/[↑↓]$/, '').trimEnd());
  async function apart(b: Block, mark: RegExp, count: number, keep: (key: string) => boolean = () => true): Promise<string[]> {
    const keys = (await b.list()).items.map((i: { key: string }) => i.key).filter(keep);
    const calm = rows(b, mark);
    expect(calm).toHaveLength(count);
    for (const key of [null, ...keys]) {
      if (key !== null) await b.call('select', { key });
      const ys = b.lines().flatMap((l, y) => (mark.test(l) ? [y] : []));
      for (const y of [null, ...ys]) {
        await b.type(y === null ? '\x1b[O' : `\x1b[<35;8;${y + 1}M`);
        const now = rows(b, mark);
        expect(new Set(now).size, `${key} ${y}\n${b.screen()}`).toBe(count);
        expect(b.lines().every((l) => textWidth(l) <= 58)).toBe(true);
      }
    }
    return calm;
  }
  const NIGHTLY = ['a', 'b'].flatMap((x) => ['a', 'b'].map((y) => `nightly-prod-${x}-deployment-${y}-baseline`));

  it('four runs whose ids differ in two places, in a repository of a long name (Needs You, Home)', async () => {
    const runs = [...NIGHTLY.map((id, i) => run(id, [gate()], { workflow: 'nightly', repo: '/x/very-long-repository-name-shared', started_at: ago(40 - i) })), run('else', [agent()], { repo: '/x/web', started_at: ago(2) })];
    const t = await setupBlocks(runs, { now: () => NOW });
    for (const flavor of ['needs_you', 'home']) await apart(await t.open(flavor, flavor, undefined, 58, 40), /^[❯ ] ◇/, 4, (key) => key.includes('/land_gate'));
  });

  it('steps whose names differ only in the middle, and steps of one name (Monitor, List of a canvas)', async () => {
    const steps = [
      agent({ id: 'integration_test_alpha_linux', label: 'integration_test_alpha_linux', block_id: 'block:a' }), agent({ id: 'integration_test_bravo_linux', label: 'integration_test_bravo_linux', block_id: 'block:b' }),
      agent({ id: 'review_1', label: 'Review' }), agent({ id: 'review_2', label: 'Review' }),
    ];
    const r = run('r1', steps, { started_at: ago(12) });
    const t = await setupBlocks([r], { now: () => NOW });
    for (const options of [undefined, { run: 'r1' }]) {
      const calm = await apart(await t.open(`m${!options}`, 'monitor', options, 58, 20), /^[❯ ] ●/, 4);
      expect(calm.map((l) => /●\s+(\S+)/.exec(l)![1])).toEqual([expect.stringContaining('alpha'), expect.stringContaining('bravo'), 'review_1', 'review_2']);
    }
    for (const w of [58, 132]) for (let cursor = -1; cursor < 4; cursor++) {
      const scr = new Screen(w, 4);
      drawRunList(scr, palette(true), { x: 0, y: 0, w, h: 4 }, { cursor, scroll: 0 }, r.nodes.map((n) => ({ ...n, selectable: true as const })), NOW, new Set());
      expect(new Set(scr.dump().split('\n').map((l) => l.slice(1))).size, scr.dump()).toBe(4);
    }
  });

  it('steps whose labels differ only in how often a sign is repeated: these have their ids (Monitor, List of a canvas)', async () => {
    const label = (zeros: number) => `build_${'0'.repeat(zeros)}1`;
    const r = run('r1', [gate({ id: 'alpha', label: label(18) }), gate({ id: 'beta', label: label(19) }), gate({ id: 'other', label: 'Land it' })]);
    const t = await setupBlocks([r], { now: () => NOW });
    const b = await t.open('m', 'monitor', undefined, 58, 20);
    await b.call('select', { key: 'r1/other@1' });
    const named = (lines: string[]) => lines.filter((l) => /^[❯ ] ◇/.test(l)).map((l) => /◇ (.*?) {2}/.exec(l)![1]);
    expect(named(b.lines())).toEqual(['alpha', 'beta', 'Land it']);
    const scr = new Screen(58, 3);
    drawRunList(scr, palette(true), { x: 0, y: 0, w: 58, h: 3 }, { cursor: 2, scroll: 0 }, r.nodes.map((n) => ({ ...n, selectable: true as const })), NOW, new Set());
    expect(named(scr.dump().split('\n'))).toEqual(['alpha', 'beta', 'Land it']);
  });

  it.each([['Deploy', 'Deploy '], ['Deploy', '\u200bDeploy'], ['Deploy\nprod', 'Deploy?prod'], ['Deploy\tprod', 'Deploy\u0007prod'], ['D\u00e9ploy', 'De\u0301ploy'], ['first', '  second ']])('steps whose labels are the same on the screen have their ids: %j and %j (Monitor, List of a canvas)', async (one, two) => {
    const r = run('r1', [gate({ id: 'first', label: one }), gate({ id: 'second', label: two }), gate({ id: 'other', label: 'Land it' })]);
    const t = await setupBlocks([r], { now: () => NOW });
    const b = await t.open('m', 'monitor', undefined, 58, 20);
    await b.call('select', { key: 'r1/other@1' });
    const scr = new Screen(58, 3);
    drawRunList(scr, palette(true), { x: 0, y: 0, w: 58, h: 3 }, { cursor: 2, scroll: 0 }, r.nodes.map((n) => ({ ...n, selectable: true as const })), NOW, new Set());
    for (const lines of [b.lines(), scr.dump().split('\n')]) {
      const rows = lines.filter((l) => /^ {2}◇/.test(l));
      expect(rows.map((l) => l.slice(4, 10))).toEqual(['first ', 'second']);
    }
  });

  it('nor does a name move or change as steps go on', async () => {
    const names = async (over: Partial<NodeView>) => {
      const t = await setupBlocks([run('r1', ['alpha', 'bravo'].map((x) => agent({ id: x, label: `integration_test_${x}_linux`, ...over })))], { now: () => NOW });
      const b = await t.open('b', 'monitor', { run: 'r1' }, 58, 20);
      await b.call('toggle_filter');
      return b.lines().filter((l) => /_linux/.test(l)).map((l) => /\S*_linux/.exec(l)).map((m) => [m!.index, m![0]]);
    };
    const working = await names({});
    expect(working).toHaveLength(2);
    for (const over of [{ status: 'done', finished_at: ago(1) }, { status: 'needs you', detail: 'May I?' }, { status: 'not reached', iter: 0, started_at: null }]) expect(await names(over)).toEqual(working);
  });

  describe('in a Home of no repository', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-alike-'))); });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it.each([['alpha', 'bravo'], ['a-repository-with-a-very-long-name-alpha-of-mine', 'a-repository-with-a-very-long-name-bravo-of-mine']])('workflows and runs of one long name in two repositories: %s, %s', async (...folders) => {
      const base = 'release-candidate-verification-with-every-platform-abc'.slice(0, 53);
      const repos = folders.map((f) => path.join(tmp, f));
      for (const repo of repos) {
        fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
        fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', `${base}.json`), JSON.stringify(generateWorkflow('solo')));
      }
      const index = Object.fromEntries(repos.map((repo, i) => [`old-${i}`, { run_id: `${base}-${i}`, repo, workflow: base, status: 'ended', started_at: ago(99) } as RunIndexEntry]));
      const t = await setupBlocks([], { now: () => NOW, discovery: { readIndex: () => index } });
      const b = await t.open('b', 'home', undefined, 58, 30);
      for (const [mark, keys] of [[/^[❯ ] ✓/, /^(wf|create:demo)/], [/^[❯ ] ■/, /^(recent|create:demo)/]] as const) {
        const where = (await apart(b, mark, 2, (key) => keys.test(key))).map((l) => l.split(/ {2,}/).at(-1)!.split(' · ')[0]!);
        if (folders[0] === 'alpha') expect(where).toEqual(folders);
        else expect(where).toEqual([expect.stringMatching(/-a/), expect.stringMatching(/-b/)]); // where it is, and not only what it is
      }
    });
  });
});

describe('what an entry of Needs You gives up', () => {
  it('the provider first, then the iteration, then the age, and then the names give way', async () => {
    const t = await setupBlocks([run('solo-20260101-1939', [gate({ iter: 2, provider: 'codex' })], { workflow: 'solo' })], { now: () => NOW });
    const at = async (cols: number) => entries(await t.open(`b${cols}`, 'needs_you', undefined, cols, 12))[0]!.replace(/ {2,}/g, ' ~ ');
    // The button of the only entry takes 8 columns, and the last one is for marks.
    expect(await at(64)).toBe('◇ land_gate · solo-20260101-1939 · iter 2 · codex ~ 4m');
    for (const cols of [63, 56]) expect(await at(cols)).toBe('◇ land_gate · solo-20260101-1939 · iter 2 ~ 4m');
    for (const cols of [55, 47]) expect(await at(cols)).toBe('◇ land_gate · solo-20260101-1939 ~ 4m');
    for (const cols of [46, 43]) expect(await at(cols)).toBe('◇ land_gate · solo-20260101-1939');
    expect(await at(42)).toMatch(/^◇ \S+ · \S*…\S*1939$/);
    for (const cols of [30, 24]) expect((await at(cols)).length).toBeLessThanOrEqual(cols);
  });

  it.each(WIDTHS)('the reason begins under the name of the step, and only what is timed has an age (%i columns)', async (cols) => {
    const reason = 'The tests need a package that is not installed here, and I may not install any of them myself: may I go on without';
    const t = await setupBlocks([run('r1', [gate({ detail: 'the plan' }), agent({ status: 'needs you', detail: reason }), agent({ id: 'quiet', label: 'silent', status: 'quiet', started_at: ago(50) })])], { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, cols, 20);
    const under = (name: string) => {
      const y = b.line(` ${name} ·`) - 1;
      const [first, second] = [b.lines()[y]!, b.lines()[y + 1]!];
      const x = first.indexOf(name);
      expect(second.slice(0, x).trim()).toBe('');
      expect(second[x]).not.toBe(' ');
      return [x, first, second.slice(x)] as const;
    };
    const [x, asked, what] = under('land_gate');
    expect([asked, what]).toEqual([expect.stringMatching(/ 4m +review$/), 'the plan · Approve / Reject']);
    const [y, blocked, why] = under('coder');
    expect(x).toBe(y);
    expect(why.length).toBeGreaterThan(cols - x - 14); // to the end of the row
    expect(why).toMatch(cols < 76 ? /^blocked · The tests need/ : /^The tests need/);
    for (const row of [blocked, under('silent')[1]]) expect(row).not.toMatch(/\d+m/);
  });

  it('keeps its form when a row gets a button or a mark of what is beyond', async () => {
    const t = await setupBlocks([run('r1', [gate(), ...['a', 'b', 'c', 'd'].map((id) => gate({ id, label: `gate_${id}` }))])], { now: () => NOW });
    for (const [cols, form] of [[76, /^[❯ ] ◇ decision {2}\S/], [75, /^[❯ ] ◇ \S+ ·/]] as const) {
      const b = await t.open(`b${cols}`, 'needs_you', undefined, cols, 8);
      for (const l of b.lines().filter((l) => l.includes('◇'))) expect(l).toMatch(form);
    }
  });
});

describe('a run in which many steps wait', () => {
  /** How often the list reads what a step is called, for a run in which `count` of `of` steps wait. */
  const reads = (count: number, of = 60, runs = 1) => {
    let n = 0;
    const scr = new Screen(58, 20);
    const all = Array.from({ length: runs }, (_, i) => {
      const r = run(`r${i}`, Array.from({ length: of }, (_, k) => gate({ id: `g${k}`, label: `gate ${k}` })));
      for (const node of r.nodes) {
        const { label } = node;
        Object.defineProperty(node, 'label', { get: () => (n++, label) });
      }
      return r.nodes.slice(0, count).map((node) => ({ run: r, node }));
    }).flat();
    const lines = needLines(all, { scr, p: palette(true), toRun: () => 'no', now: () => NOW }, null);
    expect(lines).toHaveLength(2 * count * runs);
    return n;
  };

  it('has its steps named once for the list, and not again for each that waits', () => {
    const one = reads(1);
    expect(one).toBeGreaterThan(0);
    expect(reads(60)).toBeLessThan(2 * one);
    expect(reads(20, 20, 3)).toBeLessThan(6 * reads(1, 20)); // each run has its own names
  });
});

describe('in the smallest panes', () => {
  /** The guard of the plugin catches what a drawing throws, and then nothing is written: so each size has to write a frame. */
  const small = async (flavor: string) => {
    const runs = [['solo-1', '/x/web-shop'], ['solo-2', '/y/billing']].map(([id, repo], i) => run(id!, [gate(), agent({ label: 'a step with a long name' })], { repo: repo!, started_at: ago(20 - i) }));
    const t = await setupBlocks(runs, { now: () => NOW });
    const b = await t.open('b', flavor, undefined, 58, 22);
    await b.call('select', { key: 'solo-2/land_gate@1' });
    /** The size, and the pointer on `y` with the button of that row lit. */
    const at = async (cols: number, rows: number, y: number) => {
      const before = b.stream.text().length;
      await b.type(`\x1b[48;${rows};${cols};0;0t`);
      const drawn = b.stream.text().length;
      await b.type(`\x1b[<35;1;${y}M`);
      expect([t.rex.logs, drawn > before], `${cols}x${rows}`).toEqual([[], true]);
      expect(b.lines()).toHaveLength(rows);
      for (const l of b.lines()) expect(textWidth(l), `${cols}x${rows}\n${b.screen()}`).toBeLessThanOrEqual(cols);
    };
    return { t, b, at };
  };

  it.each(FLAVORS)('two decisions in two repositories are drawn at 19 columns, and at 58 as before (%s)', async (flavor) => {
    const { b, at } = await small(flavor);
    const before = b.screen();
    for (const y of [3, 5]) {
      await at(19, 12, y);
      expect(b.screen()).toMatch(/◇ \S/);
      if (flavor !== 'monitor') expect(new Set(entries(b).slice(0, 2)).size, b.screen()).toBe(2);
      await at(20, 12, y);
    }
    await at(58, 22, 1);
    expect(b.screen()).toBe(before);
  });

  it.each(FLAVORS)('every width up to 30 and every height up to 12 has its frame, with a row in use and one under the pointer (%s)', async (flavor) => {
    const { b, at } = await small(flavor);
    const before = b.screen();
    for (let cols = 30; cols; cols--) for (let rows = 1; rows <= 12; rows++) await at(cols, rows, rows < 10 ? 2 : 3);
    await at(58, 22, 1);
    expect(b.screen()).toBe(before);
  }, 30_000);
});

describe('the same step in the same width reads the same in the Monitor and in the List of a canvas', () => {
  it.each(WIDTHS)('%i columns', async (cols) => {
    const nodes = [gate(), agent(), agent({ id: 'asks', label: 'asks', status: 'needs you', detail: 'Drop the table?', provider: null }), { id: 'ci', type: 'wait', label: 'ci', status: 'waiting', started_at: ago(2), wait: { signal: 'ci.done', deadline: ago(-10), command: 'x' } }] as Partial<NodeView>[];
    const r = run('r1', nodes);
    const t = await setupBlocks([r], { now: () => NOW });
    const b = await t.open('b', 'monitor', { run: 'r1' }, cols, 20);
    await b.call('select', { key: 'r1/ci' });
    const scr = new Screen(cols, 4);
    drawRunList(scr, palette(true), { x: 0, y: 0, w: cols, h: 4 }, { cursor: -1, scroll: 0 }, r.nodes.map((n) => ({ ...n, selectable: true })), NOW, new Set(['block:c']));
    const list = scr.dump().split('\n');
    for (const y of [0, 1, 2]) expect(b.lines()[2 + y]).toBe(list[y]);
  });
});

describe('what the Monitor says of a run', () => {
  it('gives up the count, then the state where somebody is needed, and never the time', async () => {
    const t = await setupBlocks([run('solo-1939', [gate(), agent()], { workflow: 'solo', repo: '/a/xascraft', started_at: ago(12) })], { now: () => NOW });
    const at = async (cols: number) => (await t.open(`b${cols}`, 'monitor', undefined, cols, 12)).lines()[2]!.replace(/ {2,}/g, ' ~ ').replace(/^ ~ /, '');
    expect(await at(70)).toBe('xascraft · solo-1939 ~ running · 0/2 done · 1 needs you · 12m00s');
    expect(await at(60)).toBe('xascraft · solo-1939 ~ running · 1 needs you · 12m00s');
    expect(await at(50)).toBe('xascraft · solo-1939 ~ 1 needs you · 12m00s');
    expect(await at(40)).toBe('xascraft · solo-1939 ~ 12m00s');
    expect(await at(26)).toMatch(/^\S.*…\S*1939 ~ 12m00s$/);
  });

  it('puts a line between two of them, and none before the first', async () => {
    const t = await setupBlocks([run('a', [agent()]), run('b', [agent()])], { now: () => NOW });
    const b = await t.open('b', 'monitor', undefined, 58, 12);
    expect(b.lines().slice(2, 7).map((l) => !!l)).toEqual([true, true, false, true, true]);
    expect(b.lines()[0]).toMatch(/^ Monitor · 2 runs +● live$/);
  });
});

describe('without the daemon', () => {
  const FALSE = /\b0 waiting|nothing waiting|Nothing needs you|No run is active|No active run|\bidle\b/;

  it.each(FLAVORS)('that was never there, nothing is said about what waits or runs (%s)', async (flavor) => {
    const t = await setupBlocks([]);
    t.daemon.up = false;
    for (const cols of WIDTHS) {
      const b = await t.open(`b${cols}`, flavor, undefined, cols, 20);
      await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
      expect(b.lines()[0]).toMatch(new RegExp(`^ ${{ needs_you: 'Needs You', monitor: 'Monitor', home: 'Home' }[flavor]} +○ offline$`));
      for (let i = 0; i < 2; i++) { // with the filter, too
        expect(b.screen()).not.toMatch(FALSE);
        const said = b.lines().slice(2).map((l) => l.trim()).filter(Boolean).join(' ');
        if (flavor !== 'home' || i) expect(said).toContain('Daemon offline — live state unavailable. It connects automatically when the next run starts.');
        await b.call('toggle_filter');
      }
    }
  });

  it.each(FLAVORS)('that went away, what it said last stays, marked as that, and its times stand still (%s)', async (flavor) => {
    let now = Date.now();
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const t = await setupBlocks([run('r1', [gate({ started_at: at(4.5) }), agent({ started_at: at(5.5), detail: 'reading' })], { started_at: at(12.5) })], { now: () => now });
    const b = await t.open('b', flavor, undefined, 132, 24);
    const before = b.lines();
    expect(before[0]).toMatch({ needs_you: /1 waiting +● live/, monitor: /1 run +● live/, home: /1 waiting · 1 active run +● live/ }[flavor]);
    await drop(t);
    const time = new Date(t.feed.seenAt!).toTimeString().slice(0, 5);
    expect(b.lines()[0]).toMatch({ needs_you: `Needs You · 1 last known `, monitor: 'Monitor · 1 run last known ', home: /^ Home +○/ }[flavor]);
    expect(b.lines()[0]!.endsWith(`○ offline · ${time}`)).toBe(true);
    expect(b.lines()[2]).toBe(`  Last known, ${time}. The daemon is offline.`);
    expect(b.screen().split('Last known')).toHaveLength(2);
    // The words stay, but no colour says that any of it goes on.
    expect(b.line('land_gate')).toBe(before.findIndex((l) => l.includes('land_gate')) + 2);
    const [x, y] = [2, b.line('land_gate') - 1];
    expect(b.block.scr.back[y * 132 + x].sgr).toContain(b.block.p.sel.dim);
    for (const hue of ['working', 'needs'] as const) for (let i = 132; i < 23 * 132; i++) expect(b.block.scr.back[i].sgr).not.toContain(b.block.p[hue]);
    const still = b.screen();
    now += 3_600_000;
    b.block.draw();
    expect(b.screen()).toBe(still);
    expect(b.block.changesIn()).toBeNull();
    const l = await b.list();
    expect(l).toMatchObject({ link: 'offline', selected: l.items[0].key });
    expect(l.seen_at).not.toBeNull();
    expect(l.items[0].run_id).toBe('r1');
    expect(b.screen()).not.toMatch(FALSE);
  });

  it('with nothing left of what it said, nothing is claimed either', async () => {
    const t = await setupBlocks([]);
    const all = await Promise.all((['needs_you', 'monitor'] as const).map((f) => t.open(f, f, undefined, 58, 12)));
    expect(all.map((b) => b.lines()[2]!.trim())).toEqual(['Nothing needs you.', 'No run is active.']);
    expect(all[0]!.lines()[0]).toContain('· 0 waiting');
    await drop(t);
    for (const b of all) {
      expect(b.screen()).not.toMatch(FALSE);
      expect(b.screen()).toContain('Daemon offline — live state unavailable.');
    }
  });

  it.each(FLAVORS)('a daemon that is there but cannot be used is named, and no connection is promised (%s)', async (flavor) => {
    const why = 'rex-wf daemon is an older version (protocol 4, this rex-wf needs 5); finish its runs first';
    const said = (b: Block) => b.lines().slice(1).map((l) => l.trim()).join(' ');
    const t = await setupBlocks([]);
    breaks(t, why);
    const b = await t.open('b', flavor, undefined, 58, 24);
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    expect(said(b)).toContain(`Daemon offline — live state unavailable: ${why}`);
    expect(said(b)).not.toContain('It connects automatically');
    // Also after it had been fine.
    const u = await setupBlocks([run('r1', [gate()])]);
    const c = await u.open('c', flavor, undefined, 58, 24);
    breaks(u, why);
    u.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(said(c)).toContain(`The daemon is offline. ${why}`));
    expect(c.screen()).toContain('land_gate');
  });

  it('a Monitor of a run that ended still says so', async () => {
    const t = await setupBlocks([run('old', [agent({ status: 'done', finished_at: ago(1) })], { state: 'ended', detail: 'completed' })]);
    const b = await t.open('b', 'monitor', { run: 'old' }, 80, 12);
    await drop(t);
    expect(b.lines()[0]).toContain('old · ended: completed');
    expect(b.screen()).toContain('The run has ended.');
  });

  it('leaves out the time in the header before the word, where the name is long', async () => {
    const id = 'a-run-with-a-rather-long-name-1939';
    const t = await setupBlocks([run(id, [agent()])]);
    const b = await t.open('b', 'monitor', { run: id }, 50, 12);
    await drop(t);
    expect(b.lines()[0]).toMatch(new RegExp(`^ ${id}.* ○ offline$`));
  });
});

describe('the frame', () => {
  it.each(FLAVORS)('is a line over a hairline, which goes first where there are few rows, and has no fill (%s)', async (flavor) => {
    const t = await setupBlocks([run('r1', [gate(), agent()])], { now: () => NOW });
    for (const rows of [9, 10]) {
      const b = await t.open(`b${rows}`, flavor, undefined, 58, rows);
      expect(b.lines()[1]!.startsWith('───')).toBe(rows === 10);
      expect(b.line('land_gate')).toBeGreaterThan(rows === 10 ? 2 : 1);
      for (const y of [0, 1, rows - 1]) if (y !== 1 || rows === 10) for (let x = 0; x < 58; x++) expect(b.block.scr.back[y * 58 + x].sgr).not.toContain('48;');
      const filled = b.lines().flatMap((_, y) => (b.block.scr.back[y * 58].sgr.includes(b.block.p.selBg) ? [y] : []));
      expect(filled.length).toBeGreaterThan(0);
      for (const y of filled) expect(b.block.scr.back[y * 58 + 40].sgr).toContain(b.block.p.selBg);
      expect(b.screen().match(/❯/g)).toHaveLength(1);
    }
  });
});

describe('the footer', () => {
  const keys = async (t: Setup, id: string, list: [string, string][]) => {
    t.rex.event(id, 'keys_changed', { keys: list.map(([key, action]) => ({ key, action })) });
    await settle();
  };
  const running = () => run('r1', [gate(), agent(), { id: 'sh', type: 'shell', label: 'tests', status: 'working', started_at: ago(1) }, { id: 'later', label: 'later', status: 'not reached', iter: 0 }]);

  it('says what each key does for the entry in use, on each surface', async () => {
    const t = await setupBlocks([running()], { now: () => NOW });
    const said = async (flavor: string, key: string, filter = false) => {
      const b = await t.open(`${flavor}${key}${filter}`, flavor, undefined, 132, 24);
      if (filter) await b.call('toggle_filter');
      await b.call('select', { key });
      return footer(b);
    };
    expect(await said('needs_you', 'r1/land_gate@1')).toBe('enter canvas · d review · f decisions · r refresh · ? help');
    expect(await said('monitor', 'r1/land_gate@1')).toBe('enter canvas · d review · f all · r refresh · ? help');
    expect(await said('home', 'r1/land_gate@1')).toBe('enter review · c canvas · f runs · r refresh · ? help');
    expect(await said('monitor', 'r1/coder')).toBe('enter pane · c canvas · f all · r refresh · ? help');
    expect(await said('monitor', 'r1/sh')).toBe('enter canvas · f all · r refresh · ? help');
    expect(await said('monitor', 'r1/later', true)).toBe('f live · r refresh · ? help'); // it has not begun, so there is nothing to go to
    expect(await said('home', 'run:r1')).toBe('enter canvas · f runs · r refresh · ? help');
  });

  it('follows the keys of the user, and what works is said for the key that does it', async () => {
    const t = await setupBlocks([running()], { now: () => NOW });
    const [n, h] = [await t.open('n', 'needs_you', undefined, 132, 12), await t.open('h', 'home', undefined, 132, 24)];
    await keys(t, 'n', [['x', 'decide_selected'], ['shift+tab', 'open_selected'], ['?', 'toggle_help']]);
    expect(footer(n)).toBe('shift+tab canvas · x review · ? help');
    await keys(t, 'h', [['d', 'decide_selected'], ['c', 'focus_selected'], ['?', 'toggle_help']]);
    expect(footer(h)).toBe('d review · c canvas · ? help');
    await keys(t, 'n', []);
    expect(footer(n)).toBe('');
  });

  it('names no key that would be refused without the daemon', async () => {
    const t = await setupBlocks([running()], { now: () => NOW });
    const m = await t.open('m', 'monitor', undefined, 132, 24);
    const h = await t.open('h', 'home', undefined, 132, 24);
    await drop(t);
    for (const [b, key, says, button] of [
      [m, 'r1/land_gate@1', 'f all · r refresh · ? help', false], [m, 'r1/coder', 'enter pane · f all · r refresh · ? help', true], [m, 'r1/sh', 'f all · r refresh · ? help', false],
      [h, 'r1/land_gate@1', 'f runs · r refresh · ? help', false], [h, 'run:r1', 'enter canvas · f runs · r refresh · ? help', true], // a program of its own, which starts the daemon
    ] as const) {
      await b.call('select', { key });
      expect(footer(b), key).toBe(says);
      expect(/ (pane|canvas|review)$/m.test(b.screen()), key).toBe(button);
    }
    expect(await h.call('open_selected')).toMatchObject({ status: 'opening' });
  });

  it('keeps the way to the canvas and the card of a decision in a narrow pane, and help', async () => {
    const t = await setupBlocks([running()], { now: () => NOW });
    for (const [flavor, want] of [['needs_you', 'enter canvas · d review · ? help'], ['monitor', 'enter canvas · d review · ? help'], ['home', 'enter review · c canvas · ? help']] as const) {
      expect(footer(await t.open(flavor, flavor, undefined, 40, 12))).toBe(want);
    }
  });

  it('in Home, too, keeps both ways to go on with a decision before help, and before their keys, however long these are', async () => {
    const long: [string, string][] = [['ctrl+shift+enter', 'open_selected'], ['ctrl+shift+space', 'focus_selected'], ['r', 'refresh'], ['?', 'toggle_help']];
    const longer: [string, string][] = [['ctrl+alt+shift+enter', 'open_selected'], ['ctrl+alt+shift+space', 'focus_selected'], ['?', 'toggle_help']];
    for (const [cols, list, want] of [
      [32, null, 'enter review · c canvas'], [40, null, 'enter review · c canvas · ? help'],
      [58, long, 'ctrl+shift+enter review · ctrl+shift+space canvas'], [64, long, 'ctrl+shift+enter review · ctrl+shift+space canvas · ? help'],
      // Where not both keys fit, one of them, and then none: a word can still be clicked.
      [58, longer, 'ctrl+alt+shift+enter review · canvas'], [40, long, 'ctrl+shift+enter review · canvas'], [30, longer, 'review · canvas'],
      [20, null, 'review · c canvas'], [17, null, 'review · canvas'], [16, null, 'enter review'],
    ] as const) {
      const t = await setupBlocks([running()], { now: () => NOW });
      const h = await t.open('h', 'home', undefined, cols, 22);
      if (list) await keys(t, 'h', [...list]);
      await h.call('select', { key: 'r1/land_gate@1' });
      expect(footer(h), `${cols}`).toBe(want);
      if (!want.includes('canvas')) continue;
      await h.click(h.lines().at(-1)!.indexOf('canvas') + 2, 22);
      expect(t.went).toEqual([['canvas', 'h', 'r1/land_gate@1']]);
      expect((await h.list()).deciding).toBeNull();
      await h.click(h.lines().at(-1)!.indexOf('review') + 2, 22);
      expect((await h.list()).deciding).toBe('r1/land_gate@1');
    }
  });

  it('in 20 columns, too, a decision in Needs You and in the Monitor has both, and each click does what its word says', async () => {
    for (const flavor of ['needs_you', 'monitor']) {
      const t = await setupBlocks([running()], { now: () => NOW });
      const b = await t.open('b', flavor, undefined, 20, 22);
      expect(footer(b)).toBe('canvas · d review');
      await b.click(3, 22);
      expect(t.went).toEqual([['open', 'b', 'r1/land_gate@1']]);
      await b.click(b.lines().at(-1)!.indexOf('review') + 2, 22);
      expect((await b.list()).deciding).toBe('r1/land_gate@1');
    }
  });

  it('with nothing selected, says first how to select, and that opens nothing', async () => {
    const t = await setupBlocks([run('r1', [gate(), agent({ status: 'needs you' })])], { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 80, 12);
    await b.call('select', { key: 'r1/land_gate@1' });
    t.daemon.push(run('r1', [agent({ status: 'needs you' })]));
    await settle();
    expect(footer(b)).toBe('↓ select · f decisions · r refresh · ? help');
    await b.click(3, 12);
    expect((await b.list()).selected).toBe('r1/coder@1');
    expect(footer(b)).toMatch(/^enter pane · c canvas/);
    expect(t.went).toEqual([]);
  });

  it('a click on a hint does what it says, to the entry in use', async () => {
    const t = await setupBlocks([running()], { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 80, 12);
    const on = (what: string) => b.click(b.lines().at(-1)!.indexOf(what) + 2, 12);
    await on('enter canvas');
    expect(t.went).toEqual([['open', 'b', 'r1/land_gate@1']]);
    await on('d review');
    expect((await b.list()).deciding).toBe('r1/land_gate@1');
  });
});

describe('a click is for the row that the user saw', () => {
  /** Two runs with a gate of one name; the first is decided, and the second one's gate comes to its place. */
  const pair = () => [run('solo-1', [gate()], { started_at: ago(20) }), run('solo-2', [gate()], { started_at: ago(10) })];
  const mouse = (b: Block) => ({
    hover: (x: number, y: number) => b.type(`\x1b[<35;${x};${y}M`),
    press: (x: number, y: number) => b.type(`\x1b[<0;${x};${y}M`),
    release: (x: number, y: number) => b.type(`\x1b[<0;${x};${y}m`),
  });

  it.each(FLAVORS.flatMap((f) => WIDTHS.map((w) => [f, w] as const)))('and one that slides under the pointer is only selected (%s, %i columns)', async (flavor, cols) => {
    for (const x of [8, cols - 3]) for (const when of ['hover', 'between', 'blur'] as const) {
      let now = NOW;
      const t = await setupBlocks(pair(), { now: () => now });
      const b = await t.open('b', flavor, undefined, cols, 24);
      const { hover, press, release } = mouse(b);
      const y = b.line('land_gate');
      const slide = async () => {
        t.daemon.push(run('solo-1', [], { state: 'ended' }));
        await settle();
        expect(b.line('land_gate')).toBe(y);
      };
      const opened = async () => [t.went, t.started, (await b.list()).deciding];
      const what = `${when} at ${x}`;
      await b.call('select', { key: 'solo-2/land_gate@1' });
      await hover(x, y);
      if (when === 'blur') await b.type('\x1b[O');
      if (when === 'between') {
        await press(8, y);
        await release(8, y);
        expect((await b.list()).selected).toBe('solo-1/land_gate@1');
      } else await b.call('select', { key: 'solo-1/land_gate@1' });
      await slide();
      expect((await b.list()).selected, what).toBeNull();
      now += 200;
      await press(x, y);
      await release(x, y);
      expect(await opened(), what).toEqual([[], [], null]);
      expect((await b.list()).selected, what).toBe('solo-2/land_gate@1');
      // Asked for again, where the button now shows, it does open.
      now += 1000;
      await press(cols - 3, y);
      await release(cols - 3, y);
      expect((await b.list()).deciding, what).toBe('solo-2/land_gate@1');
    }
  });

  it('a lit button of a row that moved on is no button of what is there now', async () => {
    const t = await setupBlocks(pair(), { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 80, 12);
    const y = b.line('solo-2');
    const { hover, press } = mouse(b);
    await hover(78, b.line('solo-1'));
    await b.call('select', { key: 'solo-2/land_gate@1' });
    t.daemon.push(run('solo-0', [gate()], { started_at: ago(30) })); // above both
    await settle();
    expect(b.line('solo-1')).toBe(y);
    await hover(78, y);
    t.daemon.push(run('solo-0', [], { state: 'ended' }));
    await settle();
    expect(b.line('solo-2')).toBe(y);
    await b.call('select', { key: 'solo-1/land_gate@1' });
    await press(78, y);
    expect([t.went, (await b.list()).deciding, (await b.list()).selected]).toEqual([[], null, 'solo-2/land_gate@1']);
  });
});

/** Rows move under a pointer that stands still: what is there then is not what the user pointed at. */
describe('the first press on another entry than the one that the pointer came to only selects', () => {
  const two = () => [run('solo-1', [gate()], { started_at: ago(20) }), run('solo-2', [gate()], { started_at: ago(10) })];
  const first = 'solo-1/land_gate@1';
  const second = 'solo-2/land_gate@1';
  /** Two blocks see the same runs, so each way that rows move needs a pointer that came to the first gate, with the second one selected. */
  const point = async (flavor: string, x: number, o: { cols?: number; rows?: number; runs?: RunSnapshot[] } = {}) => {
    let now = NOW;
    const t = await setupBlocks(o.runs ?? two(), { now: () => now });
    const b = await t.open('b', flavor, undefined, o.cols ?? 58, o.rows ?? 22);
    await b.call('select', { key: second });
    const y = b.line('land_gate');
    const press = async (at = y) => { now += 1000; await b.type(`\x1b[<0;${x};${at}M`); await b.type(`\x1b[<0;${x};${at}m`); };
    const did = async () => { const l = await b.list(); return { went: t.went, started: t.started, deciding: l.deciding, selected: l.selected }; };
    return { t, b, y, press, did, hover: (at = y) => b.type(`\x1b[<35;${x};${at}M`), wait: (ms: number) => { now += ms; } };
  };
  const nothing = (selected: string) => ({ went: [], started: [], deciding: null, selected });
  const cases = FLAVORS.flatMap((f) => [55, 8].map((x) => [f, x] as const));

  it.each(cases)('also where the one that comes there is the selected one (%s, column %i)', async (flavor, x) => {
    const { t, b, y, hover, press, did } = await point(flavor, x);
    await hover();
    t.daemon.push(run('solo-1', [], { state: 'ended' }));
    await settle();
    expect(b.line('land_gate')).toBe(y);
    expect((await did()).selected).toBe(second);
    await press();
    expect(await did()).toEqual(nothing(second));
    await press();
    const now = await did();
    if (x === 55 || flavor === 'home') expect(now.deciding).toBe(second);
    else expect(now.went).toEqual([['open', 'b', second]]);
  });

  it('nor does a stay out of the block, or a change of its size, make it another pointer', async () => {
    for (const between of ['\x1b[O\x1b[I', '\x1b[48;22;60;0;0t']) {
      const { t, hover, press, did, b } = await point('needs_you', 55);
      await hover();
      await b.type(between);
      t.daemon.push(run('solo-1', [], { state: 'ended' }));
      await settle();
      await press();
      expect(await did(), JSON.stringify(between)).toEqual(nothing(second));
    }
  });

  it('when a hairline appears, or the list is scrolled, by the wheel or by a key', async () => {
    const taller = await point('needs_you', 8, { rows: 9 }); // the first gate is one row higher than with a hairline
    const { y } = taller;
    await taller.hover(y + 2);
    await taller.b.call('select', { key: first });
    await taller.b.type('\x1b[48;10;58;0;0t');
    expect(taller.b.lines()[y + 1]).not.toContain('land_gate'); // it is the second line of the first gate now
    await taller.press(y + 2);
    expect(await taller.did()).toEqual(nothing(first));

    const runs = Array.from({ length: 6 }, (_, i) => run(`solo-${i + 1}`, [gate()], { started_at: ago(20 - i) }));
    for (const [move, there] of [['\x1b[<65;8;3M', 'solo-2'], ['\x1b[F', 'solo-3']] as const) {
      const { b, hover, press, did } = await point('needs_you', 8, { rows: 9, runs });
      expect([1, 2].map((i) => b.lines()[i])).toEqual([expect.stringContaining('solo-1'), expect.stringContaining('Approve')]);
      await hover(3); // both lines are of the first gate
      await b.type(move);
      await b.call('select', { key: `${there}/land_gate@1` });
      expect(b.lines()[2], b.screen()).toContain(there);
      await press(3);
      expect(await did(), there).toEqual(nothing(`${there}/land_gate@1`));
    }
  });

  it('when a run of the same id takes the place of the one that was there', async () => {
    const { t, hover, press, did, b } = await point('monitor', 8, { runs: [run('solo-2', [gate()], { started_at: ago(10) })] });
    await hover();
    t.daemon.push(run('solo-2', [gate()], { started_at: ago(1) }));
    await b.call('select', { key: second });
    await press();
    expect(await did()).toEqual(nothing(second));
    await press();
    expect((await did()).went).toHaveLength(1);
  });

  it('when a card was over the list: what is under it was not pointed at', async () => {
    const { b, hover, press, did } = await point('needs_you', 8);
    const y = b.line('solo-2');
    await b.call('decide_selected');
    await hover(y);
    await b.press('\x1b[27u');
    await press(y);
    expect(await did()).toEqual(nothing(second));
  });

  it('and a terminal that tells of no pointer needs no more presses than before', async () => {
    const { t, b, press, did } = await point('needs_you', 8);
    const y = b.line('solo-1');
    await press(y);
    expect(await did()).toEqual(nothing(first));
    await press(y);
    expect(t.went).toEqual([['open', 'b', first]]);
    await b.click(55, y); // the button that is drawn for it
    expect((await did()).deciding).toBe(first);
  });

  /** The footer: a hint is for the entry in use, so it is another one with another entry, and so is the place where it came to. */
  describe('a hint in the footer is one of them', () => {
    const three = () => [30, 20, 10].map((m, i) => run(`solo-${i + 1}`, [gate()], { started_at: ago(m) }));
    const size = (rows: number) => `\x1b[48;${rows};58;0;0t`;
    /** Column `x` of the footer is on the hint that says `what`. */
    const spot = (b: Block, what: string) => b.lines().at(-1)!.indexOf(what) + 2;
    const open = async (flavor: string, runs: RunSnapshot[], key: string, rows = 22) => {
      let now = NOW;
      const t = await setupBlocks(runs, { now: () => now });
      const b = await t.open('b', flavor, undefined, 58, rows);
      await b.call('select', { key });
      const press = async (x: number, y: number) => { now += 1000; await b.type(`\x1b[<0;${x};${y}M`); await b.type(`\x1b[<0;${x};${y}m`); };
      const did = async () => { const l = await b.list(); return { went: t.went.map(([where, , k]) => [where, k]), deciding: l.deciding, selected: l.selected }; };
      return { t, b, press, did, hover: (x: number, y: number) => b.type(`\x1b[<35;${x};${y}M`), none: (selected: string) => ({ went: [], deciding: null, selected }) };
    };

    it.each(FLAVORS)('when the block shrinks until it is where a row was (%s)', async (flavor) => {
      const { b, press, did, hover, none } = await open(flavor, three(), first);
      const y = b.lines().findLastIndex((l) => l.includes('land_gate')) + 1;
      await hover(8, y);
      await b.type(size(y));
      expect(footer(b), b.screen()).toMatch(/^enter (canvas|review) · /);
      await press(8, y);
      expect(await did()).toEqual(none(first));
      await press(8, y);
      expect(await did()).toEqual(flavor === 'home' ? { ...none(first), deciding: first } : { ...none(first), went: [['open', first]] });
    });

    it.each(FLAVORS)('and when it grows until a row is where the footer was (%s)', async (flavor) => {
      const { b, press, did, hover, none } = await open(flavor, three(), first);
      const y = b.lines().findLastIndex((l) => l.includes('land_gate')) + 1;
      await b.type(size(y));
      await hover(8, y);
      await b.type(size(22));
      await b.call('select', { key: 'solo-3/land_gate@1' });
      expect(b.line('❯')).toBe(y);
      await press(8, y);
      expect(await did()).toEqual(none('solo-3/land_gate@1'));
    });

    it('when another entry is in use, when the entry leads somewhere else, and when the keys are bound anew', async () => {
      const coder = agent({ status: 'needs you' });
      const held = agent({ status: 'needs you', holds: [{ id: 'h', reason: 'dead_agent', detail: 'gone', at: ago(1) }] } as Partial<NodeView>);
      const change = {
        entry: async ({ b }: { t: Setup; b: Block }) => void (await b.call('select', { key: 'r1/asks@1' })),
        lead: async ({ t }: { t: Setup; b: Block }) => { t.daemon.push(run('r1', [held, agent({ id: 'asks', label: 'asks', status: 'needs you' })])); await settle(); },
        keys: async ({ t }: { t: Setup; b: Block }) => { t.rex.event('b', 'keys_changed', { keys: [['c', 'focus_selected'], ['?', 'toggle_help']].map(([key, action]) => ({ key, action })) }); await settle(); },
      };
      for (const [what, says] of [['entry', 'enter pane'], ['lead', 'enter canvas'], ['keys', 'c canvas']] as const) {
        const o = await open('needs_you', [run('r1', [coder, agent({ id: 'asks', label: 'asks', status: 'needs you' })])], 'r1/coder@1');
        await o.hover(3, 22);
        await change[what](o);
        expect(footer(o.b).startsWith(says), footer(o.b)).toBe(true);
        const { selected } = await o.did();
        await o.press(3, 22);
        expect(await o.did(), what).toEqual(o.none(selected));
        await o.press(3, 22);
        expect((await o.did()).went, what).toEqual([[what === 'keys' ? 'canvas' : 'open', selected]]);
      }
    });

    it('but one that says the same as before works at the first press, however much else has changed', async () => {
      const { t, b, press, did, hover } = await open('needs_you', three(), second);
      await hover(3, 22);
      t.daemon.push(run('solo-1', [gate({ detail: 'the plan' }), agent()], { started_at: ago(30) }));
      t.daemon.push(run('solo-2', [gate({ detail: 'the plan' })], { started_at: ago(20) }));
      t.daemon.remove('solo-3');
      await settle();
      await press(3, 22);
      expect((await did()).went).toEqual([['open', second]]);
      // What is for no entry is the same whatever is selected, and turns on and off at one place.
      const x = spot(b, 'f decisions');
      await hover(x, 22);
      await b.call('select', { key: first });
      for (const filter of ['decisions', 'all', 'decisions']) {
        await press(x, 22);
        expect((await b.list()).filter).toBe(filter);
      }
    });

    it('nor is a row whose button says something else now the one that was pointed at', async () => {
      const { t, b, press, did, hover, none } = await open('monitor', [run('r1', [agent()])], 'r1/coder');
      const y = b.line('coder');
      expect(b.lines()[y - 1]).toMatch(/ pane$/);
      await hover(55, y);
      t.daemon.push(run('r1', [agent({ holds: [{ id: 'h', reason: 'dead_agent', detail: 'gone', at: ago(1) }] } as Partial<NodeView>)]));
      await settle();
      expect(b.lines()[y - 1]).toMatch(/ canvas$/);
      await press(55, y);
      expect(await did()).toEqual(none('r1/coder'));
      await press(55, y);
      expect((await did()).went).toHaveLength(1);
    });

    it.each([['the footer', 3, 12], ['the selected row', 8, null], ['its button', 55, null]] as const)('when the same agent is in another pane by now: %s', async (_what, x, at) => {
      const inPane = (block_id: string) => run('r1', [agent({ block_id })]);
      const { t, b, press, did, hover, none } = await open('monitor', [inPane('block:1')], 'r1/coder', 12);
      const y = at ?? b.line('coder');
      const before = b.screen();
      await hover(x, y);
      t.daemon.push(inPane('block:2'));
      await settle();
      expect(b.screen()).toBe(before);
      await press(x, y);
      expect(await did()).toEqual(none('r1/coder'));
      await press(x, y);
      expect((await did()).went).toEqual([['open', 'r1/coder']]);
    });

    it('when the canvas of a run would show another step by now', async () => {
      const at = (over: Partial<NodeView>) => run('r1', [agent({ status: 'done', finished_at: ago(1), ...over }), agent({ id: 'next', label: 'next', started_at: ago(3) })]);
      const { t, b, press, did, hover, none } = await open('home', [at({ status: 'working', finished_at: null })], 'run:r1');
      await hover(8, b.line('● wf · r1'));
      t.daemon.push(at({}));
      await settle();
      await press(8, b.line('● wf · r1'));
      expect(await did()).toEqual(none('run:r1'));
      await press(8, b.line('● wf · r1'));
      expect((await did()).went).toEqual([['canvas', 'run:r1']]);
    });

    it('and what was pressed on the help is none of what is under it', async () => {
      const { b, press, did, hover, none } = await open('needs_you', three(), first);
      const y = b.line('solo-1');
      await hover(8, y);
      await b.call('toggle_help');
      await press(8, y); // which closes it
      await press(8, y);
      expect(await did()).toEqual(none(first));
      await press(8, y);
      expect((await did()).went).toEqual([['open', first]]);
    });
  });
});

describe('a selection that is gone is gone until somebody selects', () => {
  const KEY = 'solo-1/land_gate@1';
  const one = (over: Partial<RunSnapshot> = {}) => run('solo-1', [gate(), agent({ status: 'needs you' })], { started_at: ago(20), ...over });
  const other = () => run('solo-2', [gate()], { started_at: ago(10) });
  const state = (t: Setup) => path.join(t.rex.dir, 'state.json');
  const restore = async (t: Setup, flavor: string, saved: object, options?: object) => {
    fs.writeFileSync(state(t), JSON.stringify(saved));
    await t.rex.request({ type: 'block.restore', block_id: 'back', flavor, dir: t.rex.dir, ...(options ? { options } : {}) });
    await settle();
    return t.attach('back', 80, 24);
  };
  /** Neither key does anything, however often, and then the arrow selects and Enter works. */
  async function inert(t: Setup, b: Block, what: string) {
    expect((await b.list()).selected, what).toBeNull();
    expect(b.screen(), what).not.toContain('❯');
    for (let i = 0; i < 2; i++) for (const [key, method] of [['\r', 'open_selected'], ['d', 'decide_selected'], ['c', 'focus_selected']] as const) await b.press(key, [{ method }]);
    expect([t.went, t.started, (await b.list()).deciding, (await b.list()).selected], what).toEqual([[], [], null, null]);
  }
  const chosen = async (flavor: string, runs = [one(), other()]) => {
    const t = await setupBlocks(runs, { now: () => NOW });
    const b = await t.open('b', flavor, undefined, 80, 24);
    await b.call('select', { key: KEY });
    return { t, b };
  };

  it.each(FLAVORS)('when the same key comes back (%s)', async (flavor) => {
    const { t, b } = await chosen(flavor);
    t.daemon.remove('solo-1');
    await settle();
    await inert(t, b, 'gone');
    t.daemon.push(one());
    await settle();
    expect((await b.list()).items.map((i: { key: string }) => i.key)).toContain(KEY);
    await inert(t, b, 'back');
    await b.press('j', [{ method: 'select_next' }]);
    const { selected } = await b.list();
    expect(selected).not.toBeNull();
    await b.call('select', { key: KEY });
    await b.press('d', [{ method: 'decide_selected' }]);
    expect((await b.list()).deciding).toBe(KEY);
  });

  it.each(FLAVORS.flatMap((f) => ([['another repository', { repo: '/other' }], ['another start', { started_at: ago(1) }]] as const).map(([what, over]) => [f, what, over] as const)))('when another run has its id, though nothing was ever seen without it (%s, %s)', async (flavor, what, over) => {
    const { t, b } = await chosen(flavor);
    t.daemon.push(one(over));
    await settle();
    await inert(t, b, what);
    expect(await b.call('open_selected')).toMatchObject({ status: 'stale', message: expect.stringContaining(KEY) });
    await b.call('select', { key: KEY });
    await b.press('d', [{ method: 'decide_selected' }]);
    expect((await b.list()).deciding).toBe(KEY);
  });

  it.each(FLAVORS)('when the run that takes its id does not say at first when it began (%s)', async (flavor) => {
    const { t, b } = await chosen(flavor);
    t.daemon.push(one({ started_at: null }));
    await settle();
    t.daemon.push(one({ started_at: ago(1) }));
    await settle();
    await inert(t, b, flavor);
  });

  it('for a run, one that stalled, and one that ended, as well', async () => {
    const index: Record<string, RunIndexEntry> = { old: { run_id: 'old', repo: '/repo', workflow: 'wf', status: 'ended', started_at: ago(99) } };
    const stalled = (at: string) => run('st', [{ id: 'x', status: 'fail' }], { state: 'paused', detail: 'stalled', started_at: at });
    const t = await setupBlocks([one(), stalled(ago(30))], { now: () => NOW, discovery: { readIndex: () => ({ ...index }), pollMs: 10_000 } });
    const b = await t.open('b', 'home', undefined, 80, 40);
    for (const [key, change] of [
      ['run:solo-1', () => t.daemon.push(one({ started_at: ago(1) }))], ['stalled:st', () => t.daemon.push(stalled(ago(2)))],
      ['recent:old', () => { index.old = { ...index.old!, started_at: ago(50) }; return b.call('refresh'); }],
    ] as const) {
      await b.call('select', { key });
      await change();
      await settle();
      await inert(t, b, key);
    }
  });

  it('when the filter hid it, when the daemon was started again, and when all that needed somebody was done', async () => {
    const hidden = await chosen('needs_you');
    await hidden.b.call('select', { key: 'solo-1/coder@1' });
    for (let i = 0; i < 2; i++) await hidden.b.call('toggle_filter');
    expect(hidden.b.screen()).toContain('coder');
    await inert(hidden.t, hidden.b, 'filter');

    const again = await chosen('needs_you');
    await drop(again.t);
    expect((await again.b.list()).selected).toBe(KEY); // what was said last
    again.t.daemon.runs = [other()];
    again.t.daemon.up = true;
    await vi.waitFor(() => expect(again.t.feed.link).toBe('live'));
    await settle();
    again.t.daemon.push(one());
    await settle();
    await inert(again.t, again.b, 'daemon');

    // Also one that nobody chose: it was only the first one.
    const t = await setupBlocks([one()], { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 80, 24);
    expect((await b.list()).selected).toBe(KEY);
    t.daemon.remove('solo-1');
    await settle();
    t.daemon.push(other());
    await settle();
    await inert(t, b, 'empty');
  });

  it('the wheel only scrolls then, and the arrow goes to what is nearest to where it was', async () => {
    const runs = Array.from({ length: 9 }, (_, i) => run(`solo-${i + 1}`, [gate()], { started_at: ago(20 - i) }));
    const t = await setupBlocks(runs, { now: () => NOW });
    const b = await t.open('b', 'needs_you', undefined, 80, 10);
    await b.call('select', { key: 'solo-4/land_gate@1' });
    t.daemon.remove('solo-4');
    await settle();
    await b.type('j');
    expect((await b.list()).selected).toBe('solo-5/land_gate@1');
    t.daemon.remove('solo-5');
    await settle();
    await b.type('\x1b[<65;6;4M\x1b[<65;6;4M\x1b[<65;6;4M');
    expect(b.screen()).toContain('solo-9');
    await inert(t, b, 'wheel');
  });

  it('is saved as what it is: over a restart it is found again, and neither one that was gone nor another run of its id is', async () => {
    const { t, b } = await chosen('needs_you');
    const snapshot = async () => { await t.rex.request({ type: 'block.snapshot', block_id: 'b', dir: t.rex.dir }); return JSON.parse(fs.readFileSync(state(t), 'utf8')); };
    const saved = await snapshot();
    expect(saved).toEqual({ selected: KEY, filter: false, run: { run_id: 'solo-1', repo: '/repo', started_at: ago(20) } });
    const count = b.checkpoints();
    t.daemon.push(one({ repo: '/other' }));
    await settle();
    expect(b.checkpoints()).toBe(count + 1);
    expect(await snapshot()).toEqual({ selected: null, filter: false, lost: true });
    for (const [what, runs, state, want] of [
      ['the same', [one()], saved, KEY], ['another start', [one({ started_at: ago(3) })], saved, null], ['gone', [other()], saved, null],
      ['of an earlier version', [one({ started_at: ago(3) })], { selected: KEY, filter: false }, KEY],
      ['not to be trusted', [one()], { selected: KEY, filter: false, run: { run_id: 5, repo: [] } }, KEY],
    ] as const) for (const flavor of FLAVORS) {
      const u = await setupBlocks([...runs], { now: () => NOW });
      const back = await restore(u, flavor, state);
      expect((await back.list()).selected, `${what} ${flavor}`).toBe(want);
      if (what !== 'gone') continue;
      u.daemon.push(one());
      await settle();
      await inert(u, back, what);
    }
  });

  it('and that nothing is selected any more is saved too, chosen or only marked before: then the restart selects nothing', async () => {
    const snapshot = async (t: Setup) => { await t.rex.request({ type: 'block.snapshot', block_id: 'b', dir: t.rex.dir }); return JSON.parse(fs.readFileSync(state(t), 'utf8')); };
    for (const flavor of FLAVORS) for (const marked of [false, true]) {
      const what = `${flavor} ${marked}`;
      const t = await setupBlocks([one()], { now: () => NOW });
      const b = await t.open('b', flavor, undefined, 80, 24);
      // A block that nobody used is saved as that, and marks what comes first when it is back.
      expect((await b.list()).selected, what).toBe(KEY);
      expect(await snapshot(t), what).toEqual({ selected: null, filter: false });
      if (!marked) await b.call('select', { key: KEY });
      const count = b.checkpoints();
      t.daemon.remove('solo-1');
      await settle();
      const saved = await snapshot(t);
      expect(saved, what).toEqual({ selected: null, filter: false, lost: true });
      expect(b.checkpoints(), what).toBe(count + 1);

      const u = await setupBlocks([one({ started_at: ago(1) })], { now: () => NOW });
      const back = await restore(u, flavor, saved);
      expect((await back.list()).items.map((i: { key: string }) => i.key), what).toContain(KEY);
      await inert(u, back, what);
      expect(await back.call('open_selected')).toMatchObject({ status: 'stale', message: 'nothing is selected' });
      // It still is after another restart, until somebody selects.
      await u.rex.request({ type: 'block.snapshot', block_id: 'back', dir: u.rex.dir });
      expect(JSON.parse(fs.readFileSync(state(u), 'utf8')), what).toEqual(saved);
      await back.press('j', [{ method: 'select_next' }]);
      expect((await back.list()).selected, what).toBe(KEY);
      await u.rex.request({ type: 'block.snapshot', block_id: 'back', dir: u.rex.dir });
      expect(JSON.parse(fs.readFileSync(state(u), 'utf8')), what).toMatchObject({ selected: KEY, filter: false });
    }
  });

  it('what an earlier version saved without a selection marks the first entry, as in a new block', async () => {
    for (const saved of [{ selected: null, filter: false }, { selected: null, filter: false, lost: 'yes' }, {}]) {
      const t = await setupBlocks([one()], { now: () => NOW });
      expect((await (await restore(t, 'needs_you', saved)).list()).selected).toBe(KEY);
    }
  });

  it('what was saved waits for the first list: for the daemon, and for an ended run of the Monitor', async () => {
    const saved = { selected: KEY, filter: true, run: { run_id: 'solo-1', repo: '/repo', started_at: ago(20) } };
    for (const flavor of ['needs_you', 'home']) {
      const t = await setupBlocks([one()], { now: () => NOW });
      t.daemon.up = false;
      const b = await restore(t, flavor, saved);
      await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
      t.daemon.up = true;
      await vi.waitFor(async () => expect((await b.list()).selected).toBe(KEY));
    }
    const t = await setupBlocks([one({ state: 'ended', detail: 'completed' })], { now: () => NOW });
    const b = await restore(t, 'monitor', saved, { run: 'solo-1' });
    expect((await b.list()).selected).toBe(KEY);
  });
});

describe('Home', () => {
  let tmp: string;
  let repo: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-look-')));
    repo = path.join(tmp, 'my-app');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const active = (id: string, at: string): RunIndexEntry => ({ run_id: id, repo: at, workflow: 'wf', status: 'active', started_at: ago(3) });
  const save = (name: string, content: object = generateWorkflow('solo'), at = repo) => {
    fs.mkdirSync(path.join(at, '.rex-wf', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(at, '.rex-wf', 'workflows', `${name}.json`), JSON.stringify(content));
  };
  async function home(o: { index?: RunIndexEntry[]; runs?: RunSnapshot[]; down?: boolean; options?: object; cols?: number; broken?: boolean; check?: () => { ok: boolean; shape?: string; error?: string } } = {}) {
    const readIndex = () => { if (o.broken) throw new Error('torn'); return Object.fromEntries((o.index ?? []).map((e) => [e.run_id, e])); };
    const t = await setupBlocks(o.runs ?? [], { discovery: { readIndex, pollMs: 20, ...(o.check ? { check: o.check } : {}) } });
    if (o.down) t.daemon.up = false;
    const b = await t.open('h', 'home', o.options ?? { repo }, o.cols ?? 132, 30);
    if (o.down) await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    return { t, b, text: () => b.lines().slice(1, -1).map((l) => l.trim()).filter(Boolean).join(' ') };
  }

  it('offers what can be begun in a bare repository at once, each by the program that asks before a run', async () => {
    for (const cols of WIDTHS) {
      const { t, b } = await home({ down: true, cols });
      expect(b.lines()[0]).toMatch(/^ Home · my-app +○ offline$/);
      const rows = b.lines().slice(2, 10);
      expect(rows[0]).toBe('  Start');
      expect(rows.slice(1).map((l) => l.slice(4, 14).trim())).toEqual(['Solo', 'Discuss', 'Panel', 'More…', 'New…', 'Attach…', 'Try demo']);
      for (const l of rows.slice(1)) expect([l[2], l[13], l[14] !== ' ']).toEqual(['+', ' ', true]);
      expect(footer(b)).toBe('enter preview · f runs · r refresh · ? help');
      expect(b.screen()).toContain('pair, team');
      expect(t.started).toEqual([]);
      for (const { key } of (await b.list()).items) {
        await b.call('select', { key });
        await b.go('open_selected');
      }
      expect(t.started.map((p) => [p.args, p.cwd])).toEqual([['home', '--template', 'solo'], ['home', '--template', 'discuss'], ['home', '--template', 'panel'], ['home', '--template'], ['home', '--new'], ['home'], ['demo']].map((args) => [args, repo]));
      expect(t.daemon.connects).toBeGreaterThan(0);
      expect(t.daemon.calls).toEqual([]);
    }
  });

  it.each(WIDTHS)('says for each what comes first there: a preview, or a question (%i columns)', async (cols) => {
    const { b } = await home({ cols });
    const said: string[] = [];
    for (const { key, name } of (await b.list()).items) {
      await b.call('select', { key });
      const button = / {2}(\S.*?)$/.exec(b.lines()[b.line('❯') - 1]!.slice(14))?.[1];
      expect(footer(b)).toMatch(new RegExp(`^enter ${button} · f runs`));
      said.push(`${name}: ${button}`);
    }
    expect(said).toEqual(['Solo: preview', 'Discuss: choose agents', 'Panel: choose agents', 'More…: choose', 'New…: name', 'Attach…: open', 'Try demo: try']);
  });

  it('offers only open agents and the demo where no workflow can run', async () => {
    const plain = path.join(tmp, 'notes');
    fs.mkdirSync(plain);
    for (const [options, cwd] of [[{ repo: plain }, plain], [{}, os.homedir()]] as const) {
      const { t, b } = await home({ options });
      expect((await b.list()).items.map((i: { name: string }) => i.name)).toEqual(['Attach…', 'Try demo']);
      await b.call('select', { key: `create:attach:${cwd}` });
      await b.go('open_selected');
      expect(t.started).toEqual([{ label: 'rex-wf home', args: ['home'], cwd }]);
    }
    // A folder of a repository is one.
    const { b } = await home({ options: { repo: (fs.mkdirSync(path.join(repo, 'packages')), path.join(repo, 'packages')) } });
    expect(b.screen()).toContain('+ Solo');
  });

  it('says once which repository it begins in when it is for none of its own', async () => {
    save('plan');
    const { b } = await home({ options: {}, index: [{ ...active('r', repo), status: 'ended' }] });
    expect(b.lines()).toContain('  Start in my-app');
    expect(b.lines().filter((l) => l.includes('+ ')).join()).not.toContain('my-app');
    expect(b.screen()).toMatch(/✓ plan {2}my-app · 1 agent step · 1 decision/);
  });

  it.each([['2 agent steps · 1 decision', /^ {2}✓ plan {2,}2 agent steps · 1 decision$/m], [undefined, /^ {2}✓ plan$/m]] as const)('a workflow says what it consists of where that is known: %s', async (shape, row) => {
    save('plan');
    const check = vi.fn(() => ({ ok: true, ...(shape ? { shape } : {}) }));
    const { b } = await home({ check });
    await b.call('select', { key: (await b.list()).items.at(-1).key });
    expect(b.screen()).toMatch(row);
    expect(b.lines()[2]).toBe('  Workflows');
    for (let i = 0; i < 5; i++) await b.call('refresh');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('a workflow that is not valid says why, and has a key to edit it but none to run it', async () => {
    save('bad');
    const { t, b } = await home({ check: () => ({ ok: false, error: 'nodes: too few' }) });
    expect(b.screen()).toMatch(/❯ ✗ bad {2}nodes: too few$/m);
    expect(footer(b)).toBe('e edit · f runs · r refresh · ? help');
    expect(await b.go('open_selected')).toMatchObject({ status: 'failed' });
    expect(t.started).toEqual([]);
  });

  it('for one repository, says without the daemon that others have active runs of which nothing is known', async () => {
    const elsewhere = ['/x/a', '/x/b'].map((r, i) => active(`e${i}`, r));
    const two = await home({ down: true, index: [active('mine', repo), ...elsewhere] });
    expect(two.text()).toContain('Needs you 2 active runs in other repositories: whether they need you is not known while the daemon is offline. Active runs');
    expect(two.b.screen()).toMatch(/○ wf · mine {2}state unknown/);
    const one = await home({ down: true, index: [elsewhere[0]!], cols: 58 });
    expect(one.text()).toContain('Needs you 1 active run in another repository: whether it needs you is not known while the daemon is offline.');
    // The daemon knows, and says so in the header.
    const live = await home({ index: elsewhere });
    expect(live.b.screen()).not.toContain('other repositories');
    expect(live.b.lines()[0]).toContain('nothing waiting');
    // Home without a repository of its own lists them.
    const all = await home({ down: true, index: elsewhere, options: {} });
    expect(all.b.screen()).not.toContain('is not known');
    expect(all.b.screen()).toMatch(/○ wf · e0 {2}a · state unknown/);
  });

  it('a run that waited when the daemon went away is not counted among those of which nothing is known', async () => {
    const { t, b } = await home({ runs: [run('e0', [gate()], { repo: '/x/a', started_at: ago(3) })], index: [active('e0', '/x/a'), active('e1', '/x/b')] });
    await drop(t);
    expect(b.screen()).toContain('land_gate · a · wf · e0');
    expect(b.screen()).toContain('1 active run in another repository: whether it');
  });

  it('with only runs to show, says that there is none while that is known, and not when the registry cannot be read', async () => {
    const said = async (o: Parameters<typeof home>[0]) => {
      const { b, text } = await home(o);
      await b.call('toggle_filter');
      return text().replace(/^─+ /, '');
    };
    expect(await said({})).toBe('No active run in my-app.');
    expect(await said({ options: {} })).toBe('No active run.');
    expect(await said({ down: true })).toBe('Daemon offline — live state unavailable. It connects automatically when the next run starts.');
    for (const down of [false, true]) expect(await said({ broken: true, down })).toBe('⚠ The registry of runs cannot be read, so runs may be missing or old: torn');
  });

  it('two repositories of one name have two names, in all sections', async () => {
    const [a, z] = ['a', 'z'].map((d) => path.join(tmp, d, 'app')) as [string, string];
    for (const r of [a, z]) save('plan', undefined, r);
    fs.mkdirSync(path.join(a, '.git'));
    const { b } = await home({ options: {}, runs: [run('r1', [gate()], { repo: a, started_at: ago(1) })], index: [active('r1', a), { ...active('r2', z), status: 'ended', started_at: ago(9) }] });
    expect(b.screen()).toMatch(/● wf · r1 {2}a\/app · running/);
    for (const r of ['a/app', 'z/app']) expect(b.screen()).toContain(`✓ plan  ${r} · 1 agent step`);
    expect(b.screen()).toContain('■ wf · r2  z/app');
    expect(b.lines()).toContain('  Start in a/app');
  });
});

describe('what is drawn can be read', () => {
  const states: Partial<NodeView>[] = [
    { id: 'start', type: 'start', label: 'start', status: 'out', finished_at: ago(9), started_at: ago(9) }, gate(), agent(), agent({ id: 'asks', label: 'asks', status: 'needs you', detail: 'May I?' }), agent({ id: 'silent', label: 'silent', status: 'quiet' }),
    { id: 'held', type: 'shell', label: 'held', status: 'fail', started_at: ago(3), finished_at: ago(2), holds: [{ id: 'h', reason: 'loop_exhausted', detail: '3 of 3', at: ago(2) }] },
    { id: 'ci', type: 'wait', label: 'ci', status: 'waiting', started_at: ago(2), wait: { signal: 'ci.done', deadline: ago(-10), command: 'rex-wf signal --run r1' } } as Partial<NodeView>,
    { id: 'broke', type: 'shell', label: 'broke', status: 'error', started_at: ago(3), finished_at: ago(2) }, agent({ id: 'ok', label: 'ok', status: 'done', finished_at: ago(1) }),
    { id: 'later', label: 'later', status: 'not reached', iter: 0 }, { id: 'end', type: 'end', label: 'end', status: 'not reached', iter: 0 },
  ];
  const all = () => [run('r1', states), run('r2', [{ id: 'x', status: 'fail' }], { state: 'paused', detail: 'stalled', repo: '/other' })];
  const LINES = /[─│╭╮╰╯]/;

  /** Whatever in `scr` is too weak on what is behind it, as it is sent and as the theme of Rex may draw it. */
  function weak(scr: Screen, dark: boolean): string[] {
    const theme = dark ? 'dark' : 'light';
    const { canvas, hairline } = TOKENS[theme];
    const hex = (sgr: string, layer: 38 | 48) => {
      const rgb = new RegExp(`(?:^|;)${layer};2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
      return rgb && `#${rgb.slice(1).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
    };
    const out = new Set<string>();
    (scr as unknown as { back: { ch: string; sgr: string }[] }).back.forEach(({ ch, sgr }, i) => {
      if (!ch.trim()) return;
      const y = Math.floor(i / scr.cols);
      const [fg, bg] = [hex(sgr, 38), hex(sgr, 48) ?? canvas];
      if (fg === hairline && ((y === 1 && ch === '─') || (y === scr.rows - 1 && ch === '·'))) return; // these only divide
      const against = (c: string) => contrast(hexRgb(c), hexRgb(bg));
      const want = LINES.test(ch) ? 3 : 4.5;
      if (!fg || against(fg) < want || (want > 3 && against(snapped(theme, fg)) < want)) out.add(`${ch} ${fg} on ${bg}`);
    });
    return [...out];
  }

  it.each([true, false].flatMap((dark) => WIDTHS.map((w) => [dark ? 'dark' : 'light', w] as const)))('in every block and in the List of a canvas, selected or not, live or not (%s, %i columns)', async (theme, cols) => {
    const dark = theme === 'dark';
    const index = { old: { run_id: 'old', repo: '/repo', workflow: 'wf', status: 'ended', started_at: ago(99) } } as Record<string, RunIndexEntry>;
    const t = await setupBlocks(all(), { now: () => NOW, discovery: { readIndex: () => index } });
    const blocks = await Promise.all(FLAVORS.map((f) => t.open(f, f, undefined, cols, 40)));
    await blocks[1]!.call('toggle_filter');
    for (const live of [true, false]) {
      if (!live) await drop(t);
      for (const b of blocks) {
        b.block.p = palette(dark);
        b.block.update();
        for (const { key } of (await b.list()).items) {
          await b.call('select', { key });
          expect(weak(b.block.scr, dark), `${b.block.name} ${key} ${live}`).toEqual([]);
        }
        const y = b.line('❯');
        await b.type(`\x1b[<35;${cols - 3};${y}M`); // its button lit
        expect(weak(b.block.scr, dark)).toEqual([]);
      }
    }
    const nodes = run('r1', states).nodes.map((n) => ({ ...n, selectable: true as const }));
    nodes.forEach((_, cursor) => {
      for (const aside of [true, false]) {
        const scr = new Screen(cols, nodes.length + 2);
        drawRunList(scr, palette(dark), { x: 0, y: 2, w: cols, h: nodes.length }, { cursor, scroll: 0 }, nodes, NOW, new Set(['block:c']), aside);
        expect(weak(scr, dark)).toEqual([]);
      }
    });
  });

  it.each([true, false].flatMap((dark) => WIDTHS.map((w) => [dark ? 'dark' : 'light', w] as const)))('a hold has the ink of what failed, and a decision that of what wants somebody, on every surface (%s, %i columns)', async (theme, cols) => {
    const t = await setupBlocks([run('r1', states)], { now: () => NOW });
    const p = palette(theme === 'dark');
    const nodes = run('r1', states).nodes.map((n) => ({ ...n, selectable: true as const }));
    const inkAt = (scr: Screen, glyph: string) => {
      const y = scr.dump().split('\n').findIndex((l) => l[2] === glyph);
      return [(scr as unknown as { back: { sgr: string }[] }).back[y * cols + 2]!.sgr, scr.dump().split('\n')[y]!] as const;
    };
    for (const selected of [false, true]) {
      const ink = selected ? p.sel : p;
      for (const f of FLAVORS) {
        const b = await t.open(`${f}${selected}`, f, undefined, cols, 40);
        b.block.p = p;
        b.block.update();
        const { items } = await b.list();
        for (const what of ['held', 'land_gate']) {
          await b.call('select', { key: items.find((i: { key: string }) => i.key.includes(selected ? what : 'silent')).key });
          const [sgr, row] = inkAt(b.block.scr, what === 'held' ? '⚠' : '◇');
          expect(sgr, `${f} ${what}`).toContain(what === 'held' ? ink.error : ink.needs);
          expect(row.startsWith('❯')).toBe(selected);
          if (cols >= 76) expect(row).toContain(what === 'held' ? '⚠ hold' : '◇ decision');
        }
      }
      for (const what of ['held', 'land_gate']) {
        const scr = new Screen(cols, nodes.length);
        drawRunList(scr, p, { x: 0, y: 0, w: cols, h: nodes.length }, { cursor: selected ? nodes.findIndex((n) => n.id === what) : -1, scroll: 0 }, nodes, NOW);
        const [sgr, row] = inkAt(scr, what === 'held' ? '⚠' : '◇');
        expect(sgr, `list ${what}`).toContain(what === 'held' ? ink.error : ink.needs);
        const why = row.lastIndexOf(what === 'held' ? 'loop exhausted' : 'Approve'); // the reason has the same one
        const y = scr.dump().split('\n').indexOf(row);
        expect((scr as unknown as { back: { sgr: string }[] }).back[y * cols + why]!.sgr).toContain(what === 'held' ? ink.error : ink.needs);
      }
    }
  });

  it('the headings of Home are quiet: only its name and what is in use are bold', async () => {
    const t = await setupBlocks(all(), { now: () => NOW });
    const b = await t.open('h', 'home', undefined, 58, 40);
    for (const title of ['Needs you', 'Active runs', 'Start']) {
      const y = b.line(`  ${title}`) - 1;
      expect(b.block.scr.back[y * 58 + 2].sgr.split(';')).not.toContain('1');
      expect(b.block.scr.back[y * 58 + 2].sgr).toContain(b.block.p.muted);
    }
    expect(b.block.scr.back[1].sgr.split(';')).toContain('1');
  });

  it.each(WIDTHS)('and without any colour: which row is in use, and how each step is doing (%i columns)', async (cols) => {
    const t = await setupBlocks(all(), { now: () => NOW });
    const n = await t.open('n', 'needs_you', undefined, cols, 40);
    const entry = (b: Block, name: string) => b.lines().slice(b.line(name) - 1, b.line(name) + 1).join('\n');
    for (const [name, glyph, word] of [['land_gate', '◇', cols < 76 ? 'Approve / Reject' : 'decision'], ['asks', '◉', 'blocked'], ['silent', '◉', 'quiet'], ['held', '⚠', 'hold'], ['wf · r2', '⊘', 'stalled']] as const) {
      expect(entry(n, name)).toContain(glyph);
      expect(entry(n, name)).toContain(word);
    }
    for (const { key } of (await n.list()).items) {
      await n.call('select', { key });
      const marked = n.lines().filter((l) => l.startsWith('❯'));
      expect(marked).toHaveLength(1);
      expect(marked[0]).toContain(key.includes('/') ? key.split('/')[1].split('@')[0] : 'r2');
    }
  });
});
