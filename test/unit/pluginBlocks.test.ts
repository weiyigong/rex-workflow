/** Needs You and the Monitor as a person uses them: drawn, selected, opened, and never deciding anything. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonFeed } from '../../src/plugin/daemonFeed.ts';
import { pluginDef } from '../../src/plugin/index.ts';
import { runSummary } from '../../src/plugin/monitor.ts';
import { Navigator, type Outcome, type Step, focusTargetOf } from '../../src/plugin/navigator.ts';
import { repoLabels } from '../../src/plugin/needsYou.ts';
import { readPreferences } from '../../src/plugin/stepList.ts';
import type { PluginDef } from '../../src/plugin/rexProtocol.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { run, settle, setupBlocks } from './helpers/plugin.ts';

const choices = [{ id: 'approve', label: 'Approve', note: 'none', landing: false }, { id: 'stop', label: 'Stop', note: 'none', landing: false }] as NodeView['choices'];
const GATE: Partial<NodeView> = { id: 'gate', type: 'gate', label: 'Plan gate', status: 'waiting on you', choices, iter: 2 };
const BLOCKED: Partial<NodeView> = { id: 'coder', type: 'agent', label: 'Coder', status: 'needs you', detail: 'Run npm install?', provider: 'codex', block_id: 'block:coder' };
const HELD: Partial<NodeView> = { id: 'loop', type: 'shell', label: 'Tests', status: 'fail', holds: [{ id: 'h', reason: 'loop_exhausted', detail: '3 of 3' }] };
const WORKING: Partial<NodeView> = { id: 'work', type: 'agent', label: 'Worker', status: 'working', provider: 'claude', block_id: 'block:work', started_at: '2026-01-01T00:00:00.000Z' };
const DONE: Partial<NodeView> = { id: 'plan', type: 'agent', label: 'Planner', status: 'done', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z' };
const r1 = (nodes = [DONE, GATE, BLOCKED]) => run('r1', nodes);
const r2 = (nodes: Partial<NodeView>[] = [WORKING, HELD]) => run('r2', nodes, { started_at: '2026-01-02T00:00:00.000Z' });

afterEach(() => vi.unstubAllEnvs());

const setup = setupBlocks;

describe('Needs You', () => {
  it('lists decisions, agents and holds of all runs, the oldest run first', async () => {
    const t = await setup([r2(), r1()]);
    const b = await t.open('b', 'needs_you');
    const l = await b.list();
    expect(l).toMatchObject({ link: 'live', filter: 'all', selected: 'r1/gate@2' });
    expect(l.items.map((i: any) => [i.key, i.status, i.pending_gate, i.reason])).toEqual([
      ['r1/gate@2', 'waiting on you', true, 'Approve / Stop'],
      ['r1/coder@1', 'needs you', false, 'Run npm install?'],
      ['r2/loop@1', 'fail', false, 'loop exhausted: 3 of 3'],
    ]);
    expect(b.lines()[0]).toMatch(/Needs You +3 waiting · 2 runs.*● live/);
    expect(b.screen()).toMatch(/› DECISION Plan gate wf · r1 · iter 2/);
    expect(b.screen()).toMatch(/AGENT Coder wf · r1 · codex/);
    expect(b.screen()).toContain('HOLD Tests');
    expect(b.stream.text()).toContain('\x1b[?1003h');
  });

  it('says the repository once the active runs are of several, and tells those of one name apart', async () => {
    const at = (id: string, repo: string, nodes: Partial<NodeView>[] = [GATE]) => run(id, nodes, { repo });
    const t = await setup([at('r1', '/a/app'), at('r2', '/a/app')]);
    const b = await t.open('b', 'needs_you');
    expect(b.screen()).toMatch(/DECISION Plan gate wf · r1 · iter 2/);
    expect(b.screen()).not.toContain('app');
    // Also where nothing waits in the other one.
    t.daemon.push(at('r3', '/a/web', [WORKING]));
    await settle();
    expect(b.screen()).toMatch(/DECISION Plan gate app · wf · r1 · iter 2/);
    t.daemon.push(run('r4', [{ id: 'x', status: 'fail' }], { repo: '/b/app', state: 'paused', detail: 'stalled' }));
    t.daemon.push(at('r5', '/a/web', [BLOCKED]));
    await settle();
    expect(b.screen()).toMatch(/DECISION Plan gate a\/app · wf · r1/);
    expect(b.screen()).toMatch(/STALLED wf · r4 b\/app/);
    expect(b.screen()).toMatch(/AGENT Coder web · wf · r5 · codex/);
    const h = await t.open('h', 'home', undefined, 100, 40);
    expect(h.screen()).toMatch(/DECISION Plan gate a\/app · wf · r1/);
    // A run that ended counts for nothing.
    for (const [id, repo] of [['r3', '/a/web'], ['r4', '/b/app'], ['r5', '/a/web']] as const) t.daemon.push(run(id, [], { repo, state: 'ended' }));
    await settle();
    expect(b.screen()).toMatch(/DECISION Plan gate wf · r1 · iter 2/);
  });

  it('takes as many folders for a name as it needs, and no more', () => {
    expect(Object.fromEntries(repoLabels(['/x/a/app', '/y/a/app', '/y/b/app', '/y/b/app', '/y/web', '/app']))).toEqual({ '/x/a/app': 'x/a/app', '/y/a/app': 'y/a/app', '/y/b/app': 'b/app', '/y/web': 'web', '/app': 'app' });
    expect(repoLabels([]).size).toBe(0);
  });

  describe('for how long it has waited', () => {
    const T0 = Date.parse('2026-01-01T00:00:00.000Z');
    const ago = (seconds: number) => new Date(T0 - seconds * 1000).toISOString();

    it('is said to the minute, of each step that has a time', async () => {
      const nodes = [{ ...GATE, started_at: ago(59) }, { ...BLOCKED, started_at: ago(299) }, { ...HELD, started_at: ago(9000), finished_at: ago(3720) }, { ...GATE, id: 'old', label: 'Old gate', started_at: ago(2 * 86_400 + 3 * 3600) }, { ...GATE, id: 'bare', label: 'Bare gate' }];
      const t = await setup([run('r1', nodes)], { now: () => T0 });
      for (const flavor of ['needs_you', 'home']) {
        const b = await t.open(flavor, flavor, undefined, 100, 40);
        const line = (what: string) => b.lines()[b.line(what) - 1];
        expect(line('Plan gate')).toMatch(/r1 · iter 2 · <1m( |$)/);
        expect(line('AGENT Coder')).toMatch(/r1 · codex · 4m( |$)/);
        expect(line('HOLD Tests')).toMatch(/r1 · 1h 2m( |$)/); // since it finished, not since it began
        expect(line('Old gate')).toMatch(/iter 2 · 2d 3h( |$)/);
        expect(line('Bare gate')).toMatch(/iter 2 *$/);
      }
    });

    it('goes on by itself, and a timer runs only while such a time is shown', async () => {
      let now = T0;
      const t = await setup([run('r1', [WORKING])], { now: () => now });
      const b = await t.open('b', 'needs_you');
      const ticks = () => [b.block.ticking(), b.block.timer !== null];
      expect(ticks()).toEqual([false, false]);
      t.daemon.push(run('r1', [{ ...BLOCKED, started_at: ago(0) }]));
      await settle();
      expect(ticks()).toEqual([true, true]);
      expect(b.screen()).toContain('codex · <1m');
      const written = b.stream.out.length;
      now += 59_000;
      b.block.draw();
      expect(b.stream.out.length - written).toBeLessThanOrEqual(1);
      expect(b.screen()).toContain('codex · <1m');
      now += 1000;
      await vi.waitFor(() => expect(b.screen()).toContain('codex · 1m'), 3000); // nothing was pushed
      // Decisions only: the agent is not shown.
      await b.call('toggle_filter');
      expect(ticks()).toEqual([false, false]);
      await b.call('toggle_filter');
      expect(ticks()).toEqual([true, true]);
      // One without a time has nothing that moves, and neither has one that is stalled as a whole.
      t.daemon.push(run('r1', [{ id: 'x', status: 'fail' }], { state: 'paused', detail: 'stalled' }));
      await settle();
      expect(b.screen()).toContain('STALLED');
      expect(ticks()).toEqual([false, false]);
      t.daemon.push(run('r1', [], { state: 'ended' }));
      await settle();
      expect(ticks()).toEqual([false, false]);
    });

    it('goes on in Home, too, where only another repository has a run', async () => {
      const t = await setup([run('r1', [{ ...GATE, started_at: ago(0) }], { repo: '/other' })], { now: () => T0 });
      const b = await t.open('h', 'home', { repo: '/repo' });
      expect(b.screen()).toContain('No run is active.');
      expect(b.block.ticking()).toBe(true);
      t.daemon.push(run('r1', [], { repo: '/other', state: 'ended' }));
      await settle();
      expect(b.block.ticking()).toBe(false);
    });
  });

  it('drops the decision of a run whose folder was deleted', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    t.daemon.remove('r1');
    await settle();
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r2/loop@1']);
    expect(t.daemon.asked('status')).toBe(1);
  });

  it('shows a pushed change on its own', async () => {
    const t = await setup([r1()]);
    const b = await t.open('b', 'needs_you');
    t.daemon.push(r2());
    await settle();
    expect(b.screen()).toContain('HOLD Tests');
    t.daemon.push(run('r2', [HELD], { state: 'ended' }));
    await settle();
    expect(b.screen()).not.toContain('HOLD Tests');
    expect(t.daemon.asked('status')).toBe(1);
  });

  it('draws at every size without going over the edge', async () => {
    const t = await setup([r1([{ ...GATE, label: 'A very long label with 漢字 in it that goes on and on' }, BLOCKED]), r2()]);
    for (const [cols, rows] of [[20, 4], [1, 1], [40, 8], [200, 60]] as const) {
      const b = await t.open(`b${cols}`, 'needs_you', undefined, cols, rows);
      await b.call('toggle_help');
      expect(b.lines()).toHaveLength(rows);
    }
  });

  it('moves with keys, clicks and the wheel, and saves each choice', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    const selected = async () => (await b.list()).selected;
    expect(b.checkpoints()).toBe(0);
    await b.type('j');
    expect(await selected()).toBe('r1/coder@1');
    await b.type('\x1b[B\x1b[B\x1b[B');
    expect(await selected()).toBe('r2/loop@1');
    await b.type('k');
    await b.click(6, b.line('DECISION'));
    expect(await selected()).toBe('r1/gate@2');
    await b.type('\x1b[F');
    expect(await selected()).toBe('r2/loop@1');
    expect(b.checkpoints()).toBeGreaterThanOrEqual(5);
    expect(t.rex.sent.find((m) => m.action?.type === 'event').action.payload).toEqual({ name: 'selection_changed', payload: { key: 'r1/coder@1' } });
    expect(t.went).toEqual([]);
  });

  it('the wheel scrolls a list that is longer than the block, and takes the selection along', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you', undefined, 100, 4);
    await b.type('\x1b[<65;6;2M\x1b[<65;6;2M');
    expect((await b.list()).selected).toBe('r2/loop@1');
    await b.type('\x1b[<64;6;2M\x1b[<64;6;2M');
    expect((await b.list()).selected).toBe('r1/gate@2');
  });

  it('opens with enter, a second click or the button, and only then', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    await b.type('\r');
    expect(t.went).toEqual([['open', 'b', 'r1/gate@2']]);
    const y = b.line('AGENT Coder');
    await b.click(6, y);
    expect(t.went).toHaveLength(1);
    await b.click(6, y);
    expect(t.went.at(-1)).toEqual(['open', 'b', 'r1/coder@1']);
    await b.type('c');
    expect(t.went.at(-1)).toEqual(['canvas', 'b', 'r1/coder@1']);
    const other = b.line('HOLD Tests');
    await b.type(`\x1b[<35;6;${other}M`);
    expect(b.lines()[other - 1]).toContain('go to canvas');
    await b.click(98, other);
    expect(t.went.at(-1)).toEqual(['open', 'b', 'r2/loop@1']);
  });

  it('selects, and does not open, on the first click where an unselected row shows no button', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    const y = b.line('HOLD Tests');
    expect(b.lines()[y - 1]).not.toContain('go to');
    for (const x of [100, 90]) {
      await b.call('select', { key: 'r1/gate@2' });
      await b.click(x, y);
      expect((await b.list()).selected).toBe('r2/loop@1');
    }
    expect(t.went).toEqual([]);
    await b.click(98, y); // now it shows
    expect(t.went).toEqual([['open', 'b', 'r2/loop@1']]);
  });

  it('survives any terminal size', async () => {
    const t = await setup([r1()]);
    const b = await t.open('b', 'needs_you', undefined, 4_000_000_000, 4_000_000_000);
    const other = await t.open('c', 'needs_you');
    const resize = async (cols: number, rows: number) => {
      const body = Buffer.alloc(16);
      [cols, rows, 9, 18].forEach((n, i) => body.writeUInt32BE(n, i * 4));
      b.stream.frame(2, body);
      await settle();
      return [b.block.scr.cols, b.block.scr.rows];
    };
    expect([b.block.scr.cols, b.block.scr.rows]).toEqual([512, 128]);
    expect(await resize(0, 0)).toEqual([1, 1]);
    expect(await resize(0xffffffff, 1)).toEqual([512, 1]);
    expect(await resize(1, 0xffffffff)).toEqual([1, 256]);
    expect(await resize(120, 40)).toEqual([120, 40]);
    await b.type('\x1b[48;999999999;999999999;0;0t'); // the terminal's own report
    expect(b.block.scr.cols * b.block.scr.rows).toBeLessThanOrEqual(65_536);
    expect(await resize(100, 20)).toEqual([100, 20]);
    expect(b.screen()).toContain('Plan gate');
    expect(other.screen()).toContain('Plan gate');
    expect(t.rex.logs).toEqual([]);
  });

  it('refuses a step that is gone, marks the nearest, and opens that only when asked again', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    await b.call('select', { key: 'r1/gate@2' });
    const checkpoints = b.checkpoints();
    t.daemon.push(r1([DONE, BLOCKED]));
    await settle();
    expect(b.checkpoints()).toBe(checkpoints);
    expect((await b.list()).selected).toBeNull();
    expect(b.screen()).not.toContain('›');
    expect(await b.go('open_selected')).toMatchObject({ status: 'stale', message: expect.stringContaining('r1/gate@2') });
    expect(t.went).toEqual([]);
    expect((await b.list()).selected).toBe('r1/coder@1');
    // The old choice is not what a restart may bring back.
    expect(b.checkpoints()).toBe(checkpoints + 1);
    expect(b.block.save()).toEqual({ selected: null, filter: false });
    await b.go('open_selected');
    expect(t.went).toEqual([['open', 'b', 'r1/coder@1']]);
  });

  it('a gate that waits again is another decision', async () => {
    const t = await setup([r1()]);
    const b = await t.open('b', 'needs_you');
    await b.call('select', { key: 'r1/gate@2' });
    t.daemon.push(r1([{ ...GATE, iter: 3 }]));
    await settle();
    expect((await b.go('open_selected')).status).toBe('stale');
    expect(t.went).toEqual([]);
  });

  it('reads the runs again when the daemon calls the step stale', async () => {
    const t = await setup([r1()], () => ({ status: 'stale', message: 'Plan gate no longer needs you' }));
    const b = await t.open('b', 'needs_you');
    t.daemon.runs = [r1([DONE, BLOCKED])];
    expect((await b.go('open_selected')).status).toBe('stale');
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r1/coder@1']);
    expect(b.screen()).toContain('no longer needs you');
  });

  it('answers before it is there, does one thing at a time, and then says how it ended', async () => {
    let done = (_: Outcome) => {};
    const t = await setup([r1()], () => new Promise((r) => (done = r)));
    const b = await t.open('b', 'needs_you');
    // Rex answers nothing about a session while a method of a block in it is running.
    expect(await b.call('open_selected')).toEqual({ status: 'opening', key: 'r1/gate@2' });
    expect(await b.list()).toMatchObject({ opening: 'r1/gate@2', last: null });
    expect((await b.call('focus_selected')).status).toBe('busy');
    done({ status: 'focused', message: 'ok' });
    await settle();
    expect(await b.list()).toMatchObject({ opening: null, last: { status: 'focused', message: 'ok' } });
    expect(t.rex.sent.find((m) => m.action?.payload?.name === 'opened').action.payload.payload).toEqual({ status: 'focused', message: 'ok' });
    expect(t.went).toHaveLength(1);
  });

  it('reports a failure in the block', async () => {
    const t = await setup([r1()], () => { throw new Error('Rex is gone\nstack'); });
    const b = await t.open('b', 'needs_you');
    expect(await b.go('open_selected')).toEqual({ status: 'failed', message: 'could not open it: Rex is gone' });
    expect(b.screen()).toContain('Rex is gone');
  });

  it('shows only decisions when asked, and remembers it', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    expect(await b.call('toggle_filter')).toEqual({ filter: 'decisions' });
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r1/gate@2']);
    expect(b.block.save()).toEqual({ selected: null, filter: true });
  });

  it('refuses to select what is not listed, and bad arguments', async () => {
    const t = await setup([r1()]);
    await t.open('b', 'needs_you');
    expect((await t.rex.call('b', 'select', { key: 'nope' })).error.code).toBe('not_found');
    for (const key of [5, undefined, null, {}]) expect((await t.rex.call('b', 'select', { key })).error.code).toBe('bad_request');
  });

  it('says that the daemon is gone, keeps the last list, and is live again by itself', async () => {
    const t = await setup([r1()]);
    const b = await t.open('b', 'needs_you');
    t.daemon.up = false;
    t.daemon.conns[0]!.drop();
    await settle();
    expect(b.lines()[0]).toMatch(/○ .*as of \d\d:\d\d/);
    expect(b.screen()).toContain('Plan gate');
    t.daemon.up = true;
    await vi.waitFor(() => expect(b.lines()[0]).toContain('● live'));
  });

  it('says so when there never was a daemon, and when nothing waits', async () => {
    const t = await setup([]);
    t.daemon.up = false;
    const b = await t.open('b', 'needs_you');
    expect(b.screen()).toContain('daemon is not running');
    t.daemon.up = true;
    await vi.waitFor(() => expect(b.screen()).toContain('Nothing needs you.'));
  });
});

describe('keys', () => {
  it('footer and help show the keys that work, and an unbound one does nothing', async () => {
    const t = await setup([r1()]);
    const b = await t.open('b', 'needs_you');
    expect(b.lines().at(-1)).toMatch(/enter open.*c canvas.*f filter.*r refresh.*\? help/);
    t.rex.event('b', 'keys_changed', { keys: [{ key: 'x', action: 'open_selected' }, { key: '?', action: 'toggle_help' }] });
    await settle();
    expect(b.lines().at(-1)).toMatch(/x open/);
    expect(b.lines().at(-1)).not.toMatch(/enter|canvas|refresh/);
    await b.type('\rc');
    expect(t.went).toEqual([]);
    await b.type('x');
    expect(t.went).toHaveLength(1);
    await b.type('?');
    expect(b.screen()).toMatch(/x +Open the Selected Item/);
    expect(b.screen()).toMatch(/\(no key\) +Refresh/);
    await b.type('\x1b');
    await vi.waitFor(() => expect(b.screen()).not.toContain('(no key)'));
    t.rex.event('b', 'keys_changed', {});
    await settle();
    expect(b.lines().at(-1)).toMatch(/enter open.*c canvas/);
  });

  it('a click on the footer runs what it names', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    const footer = b.lines().at(-1)!;
    await b.click(footer.indexOf('f filter') + 2, 20);
    expect((await b.list()).filter).toBe('decisions');
  });
});

describe('what is saved', () => {
  it('is the selection and the filter, and nothing about the runs', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('b', 'needs_you');
    t.rex.event('b', 'keys_changed', { keys: [{ key: 'x', action: 'refresh' }] });
    await b.call('select', { key: 'r2/loop@1' });
    await t.rex.request({ type: 'block.snapshot', block_id: 'b', dir: t.rex.dir });
    const { default: fs } = await import('node:fs');
    expect(JSON.parse(fs.readFileSync(`${t.rex.dir}/state.json`, 'utf8'))).toEqual({ selected: 'r2/loop@1', filter: false });
    await t.rex.request({ type: 'block.restore', block_id: 'again', flavor: 'needs_you', dir: t.rex.dir });
    await settle();
    expect((await t.rex.call('again', 'list')).result.selected).toBe('r2/loop@1');
  });

  it('a restored step that no longer waits is not replaced by another', async () => {
    const t = await setup([r1()]);
    const { default: fs } = await import('node:fs');
    fs.writeFileSync(`${t.rex.dir}/state.json`, '{"selected":"r0/gone@1","filter":false}');
    await t.rex.request({ type: 'block.restore', block_id: 'b', flavor: 'needs_you', dir: t.rex.dir });
    await settle();
    expect((await t.rex.call('b', 'list')).result.selected).toBeNull();
    expect((await t.rex.call('b', 'open_selected')).result.status).toBe('stale');
    expect(t.went).toEqual([]);
  });

  it('takes nothing on trust', () => {
    for (const bad of [null, 5, 'x', [], { selected: 5, filter: 'yes', draft: 'x' }, { selected: 'x'.repeat(513) }]) expect(readPreferences(bad)).toEqual({ selected: null, filter: false });
  });
});

describe('the Monitor', () => {
  it('shows the live steps of one run with provider, time and reason', async () => {
    const t = await setup([r1([DONE, GATE, { ...WORKING, status: 'needs you', detail: 'Drop the table?' }]), r2()]);
    const b = await t.open('m', 'monitor', { run: 'r1' });
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r1/gate@2', 'r1/work']);
    expect(b.lines()[0]).toMatch(/r1 +running · 1\/3 done · 2 need you/);
    expect(b.screen()).toMatch(/claude.*Worker.*Drop the table\?/);
    expect(await b.call('toggle_filter')).toEqual({ filter: 'all' });
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r1/plan', 'r1/gate@2', 'r1/work']);
  });

  it('without a run, shows all active ones under their names, and headers cannot be selected', async () => {
    const t = await setup([r1(), r2()]);
    const b = await t.open('m', 'monitor');
    expect(b.lines()[0]).toContain('2 active runs');
    const before = (await b.list()).selected;
    await b.click(4, b.line('r2'));
    expect((await b.list()).selected).toBe(before);
    expect((await b.list()).items.map((i: any) => i.key)).toEqual(['r1/gate@2', 'r1/coder', 'r2/work', 'r2/loop']);
  });

  it('follows a step into its next iteration', async () => {
    const t = await setup([r1([WORKING])]);
    const b = await t.open('m', 'monitor', { run: 'r1' });
    await b.call('select', { key: 'r1/work' });
    t.daemon.push(r1([{ ...WORKING, iter: 2 }]));
    await settle();
    expect(await b.list()).toMatchObject({ selected: 'r1/work', items: [{ iter: 2 }] });
  });

  it('does not follow a decision into its next iteration', async () => {
    const t = await setup([r1([{ ...GATE, iter: 1 }])]);
    const b = await t.open('m', 'monitor', { run: 'r1' });
    await b.call('select', { key: 'r1/gate@1' });
    t.daemon.push(r1([GATE]));
    await settle();
    expect(await b.list()).toMatchObject({ selected: null, items: [{ key: 'r1/gate@2' }] });
    expect((await b.go('open_selected')).status).toBe('stale');
    expect(t.went).toEqual([]);
  });

  it('keeps showing its run after the end, until the block is closed', async () => {
    const t = await setup([r1([WORKING])]);
    const b = await t.open('m', 'monitor', { run: 'r1' });
    await t.open('n', 'needs_you');
    t.daemon.push(run('r1', [DONE], { state: 'ended', detail: 'completed' }));
    await settle();
    expect(b.lines()[0]).toContain('ended: completed');
    await t.rex.request({ type: 'block.close', block_id: 'm' });
    expect(t.feed.runs.size).toBe(0);
  });

  it('reads an ended run once, and says when there is none of that name', async () => {
    const t = await setup([run('old', [DONE], { state: 'ended', detail: 'completed' })]);
    const b = await t.open('m', 'monitor', { run: 'old' });
    expect(b.lines()[0]).toContain('ended: completed · 1/1 done');
    expect(b.screen()).toContain('The run has ended.');
    const none = await t.open('n', 'monitor', { run: 'nope' });
    expect(none.screen()).toContain('does not know a run nope');
    expect(t.daemon.asked('status')).toBe(3);
  });

  it('shares one connection with every other block', async () => {
    const t = await setup([r1(), r2()]);
    for (const id of ['a', 'b', 'c']) await t.open(id, 'monitor');
    await t.open('d', 'needs_you');
    expect(t.daemon.connects).toBe(1);
    expect(t.daemon.asked('subscribe')).toBe(1);
    expect(t.daemon.asked('status')).toBe(1);
  });

  it('sums a run up', () => {
    const at = Date.parse('2026-01-01T00:02:00.000Z');
    expect(runSummary(run('r', [{ id: 's', type: 'start', status: 'done' }, DONE, WORKING]), at)).toMatch(/^running · 1\/2 done · 2m/);
    expect(runSummary(run('r', [HELD], { paused: true } as never), at)).toContain('paused · 0/1 done · 1 needs you');
    // Stopping a run gives its unfinished steps an end time, but does not finish them.
    const cut = { started_at: WORKING.started_at, finished_at: '2026-01-01T00:01:30.000Z' };
    const stopped = run('r', [DONE, { ...cut, id: 'a', status: 'cancelled' }, { ...cut, id: 'b', status: 'error' }, { ...cut, id: 'c', status: 'fail' }], { state: 'ended', detail: 'stopped' });
    expect(runSummary(stopped, at)).toContain('ended: stopped · 1/4 done');
    expect(runSummary(run('r', [{ ...cut, id: 'a', status: 'cancelled' }], { state: 'ended', detail: 'stopped' }), at)).toContain('0/1 done');
  });
});

describe('navigation', () => {
  const place = { session: 'other', tab: '2: work', pane: 'coder' };
  const step = (n: Partial<NodeView>, over: Partial<RunSnapshot> = {}): Step => {
    const s = run('r1', [n], over);
    return { key: 'k', run: s, node: s.nodes[0]! };
  };
  const navigator = (jump: object, focus: object = { status: 'focused', block_id: 'block:canvas', opened: false }) => {
    const calls: unknown[][] = [];
    return { calls, nav: new Navigator({ jump: async (...a: unknown[]) => (calls.push(['jump', ...a]), jump) } as never, { focus: async (...a: unknown[]) => (calls.push(['focus', ...a]), focus) } as never, { bin: '/bin/rex-wf' }) };
  };

  it('an agent: its pane, or where that is', async () => {
    const a = navigator({ status: 'focused' });
    expect(await a.nav.open('b', step(BLOCKED))).toMatchObject({ status: 'focused', block_id: 'block:coder' });
    expect(a.calls).toEqual([['jump', 'b', 'block:coder']]);
    const m = navigator({ status: 'manual', reason: 'Remote Control is off', place });
    expect(await m.nav.open('b', step(BLOCKED))).toMatchObject({ status: 'manual', place, message: 'Coder is in session "other", tab 2: work, pane "coder" (Remote Control is off)' });
  });

  it('a decision, or an agent whose pane is closed: exactly this step in the canvas', async () => {
    const g = navigator({});
    expect((await g.nav.open('b', step(GATE))).status).toBe('focused');
    expect(g.calls).toEqual([['focus', 'b', { run_id: 'r1', repo: '/repo', session: 'session:s', canvas: 'block:canvas', bin: '/bin/rex-wf' }, { node_id: 'gate', iter: 2, pending_gate: true }]]);
    const c = navigator({ status: 'closed' });
    await c.nav.open('b', step(BLOCKED));
    expect(c.calls.map((x) => x[0])).toEqual(['jump', 'focus']);
    expect((await navigator({}, { status: 'stale' }).nav.open('b', step(GATE)))).toMatchObject({ status: 'stale', message: 'Plan gate · iter 2 of r1 no longer needs you' });
  });

  it('does not ask for what cannot be shown', async () => {
    const n = navigator({});
    expect((await n.nav.canvas('b', step(DONE, { state: 'ended' }))).message).toContain('rex-wf canvas --run r1');
    expect((await n.nav.canvas('b', step({ id: 'x', iter: 0, status: 'not reached' }))).status).toBe('stale');
    expect(n.calls).toEqual([]);
  });

  it('names the state it expects', () => {
    expect(focusTargetOf(step(GATE).node)).toEqual({ node_id: 'gate', iter: 2, pending_gate: true });
    expect(focusTargetOf(step(BLOCKED).node)).toEqual({ node_id: 'coder', iter: 1 });
    expect(focusTargetOf(step(WORKING).node)).toEqual({ node_id: 'work', iter: 1, any_state: true });
  });
});

// UX.4b: `d` and the button of a decision now open its card, on which a person can decide. That has tests of its
// own (pluginCards.test.ts), so both are left out here. All else must still decide nothing in any block.
it('whatever is typed or clicked in a list, nothing is decided, and the daemon is only asked to read or to focus', async () => {
  const submit = vi.fn();
  const t = await setup([r1(), r2()], { submit });
  for (const flavor of ['needs_you', 'monitor']) {
    const b = await t.open(flavor, flavor);
    for (let c = 1; c < 127; c++) if (c !== 27 && c !== 100) await b.type(String.fromCharCode(c));
    for (let y = 1; y <= 19; y++) for (const x of [2, 30, 60]) b.stream.frame(1, `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`);
    await settle();
    expect((await b.list()).deciding).toBeNull();
  }
  expect(submit).not.toHaveBeenCalled();
  expect([...new Set(t.daemon.calls.map((c) => c.method))].filter((m) => !['hello', 'status', 'subscribe', 'canvas_focus'].includes(m))).toEqual([]);
  expect(t.rex.logs).toEqual([]);
});
