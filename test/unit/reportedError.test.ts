/**
 * An agent that gives up (`rex-wf done --error`) where nothing is connected to its `error` holds the run. What it said is
 * in the log: here it is what every list and the Inspector lead with, for as long as it holds the run, and nowhere else.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { statesOf } from '../../src/canvas/graphModel.ts';
import { StepInspectorModel } from '../../src/canvas/inspectorModel.ts';
import { drawRunList } from '../../src/canvas/listView.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { noticesOf } from '../../src/engine/notify.ts';
import { RunHost } from '../../src/engine/reconciler.ts';
import { attentionReason, reportedError } from '../../src/schema/attention.ts';
import type { NewEvent } from '../../src/schema/events.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { redactSecrets } from '../../src/schema/redact.ts';
import { fakeRex, newRun, recover } from './helpers/engine.ts';
import { setupBlocks } from './helpers/plugin.ts';

// As it is, but counted.
vi.mock(import('../../src/schema/redact.ts'), async (original) => {
  const real = await original();
  return { ...real, redactSecrets: vi.fn(real.redactSecrets) };
});

/** What two agents said in the pilot. */
const ARCHIVES = "Blocked: the gate's 9 remaining failures are phase2_summarizer tests that need gitignored runs/phase2_* archives, absent here and failing before any edit; all 138 new tests pass. Need the data supplied, a narrower gate, or approval for skip guards. See iter-2/output.md";
const REPLAN = 'Replan required: land_gate asks to verify an error message naming the offending index for duplicate adjacent energy values, which contradicts the fixed planner contract (energy_grid_order returns a Literal status string and never raises) and requires a shared API update with coder_1';
const ROUTE = 'unconnected port: port "error" fired but is not connected';

let tmp = '';
const hosts: RunHost[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-reported-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterEach(() => {
  for (const h of hosts.splice(0)) h.dispose();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const agent = (id: string) => ({ id, type: 'agent', agent: 'claude', workspace: 'scratch', prompt: 'P' });
const flow = (nodes: object[], edges: [string, string, object?][]) => ({
  version: 1, name: 'ship', nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges: edges.map(([from, to, o]) => ({ from, to, ...o })),
});
const LINE = flow([agent('coder')], [['start.out', 'coder'], ['coder.done', 'done']]);

async function open(raw: object = LINE): Promise<RunHost> {
  const { host } = await newRun(tmp, 'r1', raw);
  hosts.push(host);
  return host;
}
const begin = (h: RunHost, id = 'coder') => h.emit(h.core.activationEvent(id));
/** `id` is over, as `rex-wf done` leaves it in the log. */
const end = (h: RunHost, o: Partial<Extract<NewEvent, { t: 'node_completed' }>> = {}, id = 'coder') => {
  const { iter, activeGen } = h.core.node(id);
  h.emit({ t: 'node_completed', node: id, iter, generation: activeGen!, status: 'error', verdicts: [], data: {}, summary: null, ...o });
};
async function held(error: string | null | undefined): Promise<RunHost> {
  const h = await open();
  begin(h);
  end(h, error === undefined ? {} : { error });
  return h;
}
const view = (h: RunHost, id = 'coder'): NodeView => h.snapshot().nodes.find((n) => n.id === id)!;
const detail = (h: RunHost) => view(h).detail;
const holds = (h: RunHost) => view(h).holds!.map((x) => x.id);

describe('what is shown of it', () => {
  it.each([['missing archives', ARCHIVES], ['a contradiction in the plan', REPLAN]])('the start of what it said, in 200 characters: %s', async (_what, said) => {
    const h = await held(said);
    expect(said.length).toBeGreaterThan(200);
    const text = detail(h)!;
    expect(text).toHaveLength(200);
    expect(text.endsWith('…')).toBe(true);
    expect(`agent reported: ${said}`.startsWith(text.slice(0, -1))).toBe(true);
    expect(view(h).holds).toMatchObject([{ id: 'coder:1:unconnected:error', reason: 'unconnected_port', detail: 'port "error" fired but is not connected' }]);
  });

  it.each<[string, string, string]>([
    ['line ends of every kind are spaces', 'first line\r\nsecond\rthird\nfourth\n', 'first line second third fourth'],
    ['what a backspace takes along is the space that was there', 'test 42    \b\b\b\b failed', 'test 42 failed'],
    ['form feeds and line separators are spaces', 'a\fb\vc\u2028d\u2029e', 'a b c d e'],
    ['colours and titles of a terminal go', '\x1b[31mno\x1b[0m \x1b]0;title\x07data\x1b[2K', 'no data'],
    ['controls and what reorders text go', 'a\u202eb\u2066c\x00\x9bd\ttab', 'abc tab'],
    ['secrets go, also where a line end or a colour is beside them', 'curl said 401\r\nAPI_TOKEN=\x1b[1mhunter2hunter2\x1b[0m\nis ghp_abcdefghijklmnopqrstuvwxyz0123 valid?', 'curl said 401 API_TOKEN=*** is *** valid?'],
    ['what fits stays whole', 'x'.repeat(184), 'x'.repeat(184)],
    ['one more is cut', 'x'.repeat(185), `${'x'.repeat(183)}…`],
    ['a character of two halves is not cut in two', `${'x'.repeat(182)}😀😀`, `${'x'.repeat(182)}…`],
  ])('%s', async (_what, said, shown) => {
    expect(detail(await held(said))).toBe(`agent reported: ${shown}`);
  });

  it.each([
    ['an emoji of several parts', `${'x'.repeat(164)}👩‍💻X`.padEnd(185, 'y'), `${'x'.repeat(164)}👩‍💻X${'y'.repeat(13)}…`],
    ['one that does not fit', `${'x'.repeat(180)}👩‍💻X`, `${'x'.repeat(180)}…`],
    ['a letter with an accent of its own', `${'x'.repeat(182)}e\u0301 and more`, `${'x'.repeat(182)}…`],
    ['one that just fits', `${'x'.repeat(181)}e\u0301 and more`, `${'x'.repeat(181)}e\u0301…`],
    ['one that is longer than all there is room for', `a${'\u0301'.repeat(300)}`, '…'],
  ])('is cut between characters as they are seen: %s', async (_what, said, shown) => {
    const h = await held(said);
    const text = detail(h)!;
    expect(text).toBe(`agent reported: ${shown}`);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text.isWellFormed()).toBe(true);
    expect(reportedError(view(h))).toBe(text);
  });

  // 180 and 182 characters with the words before them, as they were found in review.
  it.each([['👩‍💻X', 180], ['e\u0301 and more', 182]])('leaves no part of %j behind', async (tail, before) => {
    const text = detail(await held(`${'x'.repeat(before)}${tail}`.padEnd(200, 'z')))!;
    expect(text).toBe(`agent reported: ${'x'.repeat(before)}…`);
  });

  it.each([
    ['an emoji', '🎨\bRedraw', 'Redraw'],
    ['an emoji of several parts', 'no 👩‍💻\bRedraw', 'no Redraw'],
    ['a letter with an accent of its own', 'cafe\u0301\be', 'cafe'],
    ['half a character', 'a\ud83cb\udfa8', 'a\ufffdb\ufffd'],
    ['half a character at the cut', `${'x'.repeat(182)}\ud83c and more`, `${'x'.repeat(182)}\ufffd…`],
  ])('is well-formed, also after a backspace: %s', async (_what, said, shown) => {
    const text = detail(await held(said))!;
    expect(text).toBe(`agent reported: ${shown}`);
    expect(text.isWellFormed()).toBe(true);
  });

  it('a secret behind the cut, or across it, is not shown in part', async () => {
    const text = detail(await held(`${'word '.repeat(34)}PASSWORD=${'s3cr3t'.repeat(10)}`))!;
    expect(text).toContain('PASSWORD=***');
    expect(text).not.toContain('s3c');
  });

  it.each([['a log from before', undefined], ['null', null], ['nothing', ''], ['only what is never shown', ' \r\n\x1b[31m\u202e ']])('%s: as without it', async (_what, said) => {
    const h = await held(said);
    expect([detail(h), attentionReason(view(h)), holds(h)]).toEqual([null, ROUTE, ['coder:1:unconnected:error']]);
  });

  it('falls back to the summary where it says no reason', async () => {
    const h = await open();
    begin(h);
    end(h, { summary: 'half of it is done' });
    expect([detail(h), attentionReason(view(h))]).toEqual(['half of it is done', `${ROUTE} · half of it is done`]);
  });

  const LIKE = `agent reported: the first line\n${'of a summary that is long '.repeat(12)}\nits end`;
  it.each<[string, Partial<Extract<NewEvent, { t: 'node_completed' }>>]>([
    ['the error is a space', { error: ' ', summary: LIKE }],
    ['a log from before', { summary: LIKE }],
    ['with space before it', { error: ' ', summary: `\n  ${LIKE}` }],
    ['completed by hand', { error: 'by hand', manual: true, summary: LIKE }],
  ])('a summary that begins like a report is not taken for one: %s', async (_what, o) => {
    expect(LIKE.length).toBeGreaterThan(300);
    const h = await open();
    begin(h);
    end(h, o);
    const n = view(h);
    expect([n.detail, reportedError(n)]).toEqual([`summary: ${LIKE}`, null]);
    expect(attentionReason(n)).toBe(`${ROUTE} · summary: agent reported: the first line`);
    expect(h.core.node('coder').completed!.summary).toBe(o.summary);
    const page = new StepInspectorModel({ snap: h.snapshot(), node: n, state: statesOf(h.snapshot(), Date.now()).get('coder'), now: Date.now() }).rows(40).map((r) => r.l.map((p) => p.text).join('')).join('\n');
    const top = page.slice(0, page.indexOf('Unconnected port.'));
    expect(page).toContain('Unconnected port.');
    expect(top).not.toContain('agent reported');
    // Nobody takes it for one where nothing holds the run.
    await recover(h, 'coder', 'clear');
    expect(detail(h)).toBe(o.summary);
  });
});

describe('only as long as it holds the run', () => {
  it('is the same after a restart of the daemon, and gone once the hold is cleared', async () => {
    const h = await held(ARCHIVES);
    const before = view(h);
    h.dispose();
    const again = RunHost.open(h.paths.repo, 'r1', { rex: fakeRex });
    hosts.push(again);
    expect(view(again)).toEqual(before);
    await recover(again, 'coder', 'clear');
    expect([again.core.node('coder').phase, detail(again), holds(again)]).toEqual(['done', null, []]);
  });

  it('a retry begins without it, and says what the next one says', async () => {
    const h = await held(ARCHIVES);
    h.emit({ t: 'hold_cleared', id: 'coder:1:unconnected:error', action: 'retry' });
    h.emit({ t: 'node_reactivate', node: 'coder', reason: 'retry' });
    expect(detail(h)).toBeNull();
    begin(h);
    expect([view(h).iter, detail(h)]).toEqual([2, null]);
    end(h, { error: 'still no data' });
    expect([detail(h), holds(h)]).toEqual(['agent reported: still no data', ['coder:2:unconnected:error']]);
  });

  it('a long one is worked through once, and its hold is still looked at each time', async () => {
    const LONG = 'a1b2'.repeat(512);
    const NEXT = 'c3d4'.repeat(512);
    const times = (said: string) => vi.mocked(redactSecrets).mock.calls.filter(([t]) => t === said).length;
    const shown = (said: string) => `agent reported: ${said.slice(0, 183)}…`;
    const h = await held(LONG);
    for (let i = 0; i < 20; i++) expect(detail(h)).toBe(shown(LONG));
    expect(times(LONG)).toBe(1);
    h.emit({ t: 'hold_cleared', id: 'coder:1:unconnected:error', action: 'retry' });
    expect(detail(h)).toBeNull();
    h.emit({ t: 'node_reactivate', node: 'coder', reason: 'retry' });
    begin(h);
    expect(detail(h)).toBeNull();
    end(h, { error: NEXT });
    for (let i = 0; i < 20; i++) expect(detail(h)).toBe(shown(NEXT));
    expect([times(LONG), times(NEXT)]).toEqual([1, 1]);
  });

  it.each([
    ['one long word', 'a1b2'.repeat(24 * 1024)],
    ['one that names secrets', 'token'.repeat(20 * 1024)],
    ['words with a secret', `PASSWORD=hunter2hunter2 ${'word '.repeat(20 * 1024)}`],
    ['just more than is looked through', 'x'.repeat(2049)],
  ])('one that is too long to look through is not shown, and holds nobody up: %s', async (_what, said) => {
    const h = await held(said);
    vi.mocked(redactSecrets).mockClear();
    const from = performance.now();
    const n = view(h);
    expect(performance.now() - from).toBeLessThan(500);
    expect(redactSecrets).not.toHaveBeenCalled();
    expect(n.detail).toBe("agent reported: error too long to show here; inspect the step's output or result");
    expect(reportedError(n)).toBe(n.detail);
    expect(attentionReason(n)).toBe(`${n.detail} · ${ROUTE}`);
  });

  it.each([['a long word that names secrets', 'pwd'.repeat(682)], ['one with a quote before it', `"${'pwd'.repeat(682)}`]])('eight at once hold nobody up when the daemon starts again: %s', async (_what, said) => {
    const coders = Array.from({ length: 8 }, (_, i) => `coder_${i + 1}`);
    const h = await open(generateWorkflow('team', { coders: coders.map(() => 'claude') }));
    begin(h, 'planner');
    end(h, { status: 'ok', verdicts: ['done'] }, 'planner');
    for (const c of coders) begin(h, c);
    for (const c of coders) end(h, { error: said }, c);
    h.dispose();
    const again = RunHost.open(h.paths.repo, 'r1', { rex: fakeRex });
    hosts.push(again);
    const daemon = new Daemon({ idleExitMs: 0 }) as any;
    daemon.hosts.set('r1', again);
    vi.mocked(redactSecrets).mockClear();
    const from = performance.now();
    const { runs } = await daemon.handle('status', {}, null);
    expect(performance.now() - from).toBeLessThan(200);
    expect(redactSecrets).toHaveBeenCalledTimes(8);
    const held = runs[0].nodes.filter((n: NodeView) => n.holds!.length);
    expect(held.map((n: NodeView) => [n.id, n.detail])).toEqual(coders.map((c) => [c, `agent reported: ${said.slice(0, 183)}…`]));
  });

  it('goes with a round that a loop begins anew', async () => {
    const h = await open(flow([agent('coder'), agent('helper'), { ...agent('judge'), verdicts: ['ok', 'again'] }], [
      ['start.out', 'coder'], ['coder.done', 'helper'], ['coder.done', 'judge'], ['helper.done', 'done'], ['judge.ok', 'done'], ['judge.again', 'coder', { loop: true, max_traversals: 2 }],
    ]));
    begin(h);
    end(h, { status: 'ok', verdicts: ['done'] });
    begin(h, 'helper');
    begin(h, 'judge');
    end(h, { error: REPLAN }, 'helper');
    expect(view(h, 'helper').detail).toMatch(/^agent reported: Replan/);
    end(h, { status: 'ok', verdicts: ['again'] }, 'judge');
    expect([view(h, 'helper').detail, view(h, 'helper').holds]).toEqual([null, []]);
  });

  it('goes with the end of the run', async () => {
    const h = await held(ARCHIVES);
    h.emit({ t: 'run_ended', outcome: 'stopped', end_node: null });
    expect([h.snapshot().state, detail(h), holds(h)]).toEqual(['ended', null, []]);
  });

  it('an error that leads on is that of nobody', async () => {
    const h = await open(flow([agent('coder'), agent('fixer')], [['start.out', 'coder'], ['coder.done', 'done'], ['coder.error', 'fixer'], ['fixer.done', 'done']]));
    begin(h);
    end(h, { error: ARCHIVES });
    expect([view(h).status, detail(h), holds(h)]).toEqual(['error', null, []]);
  });

  it('who completed the step by hand knows why', async () => {
    const h = await open();
    begin(h);
    end(h, { error: 'by hand', manual: true });
    expect([detail(h), holds(h)]).toEqual([null, ['coder:1:unconnected:error']]);
  });

  it('a script keeps its own words', async () => {
    const h = await open(flow([{ id: 'coder', type: 'shell', cmd: 'false' }], [['start.out', 'coder'], ['coder.ok', 'done']]));
    begin(h);
    end(h, { verdicts: ['fail'], summary: 'exit 1', error: 'not of an agent' });
    expect(detail(h)).toBe('exit 1');
  });
});

describe('where it is read', () => {
  const NOW = Date.now();
  const inspector = (s: RunSnapshot, w = 40) => {
    const node = s.nodes.find((n) => n.id === 'coder')!;
    return new StepInspectorModel({ snap: s, node, state: statesOf(s, NOW).get('coder'), now: NOW }).rows(w).map((r) => [...r.l, ...(r.r ?? [])].map((p) => p.text).join(''));
  };
  const list = (s: RunSnapshot, cols: number) => {
    const scr = new Screen(cols, 6);
    drawRunList(scr, palette(true), { x: 0, y: 0, w: cols, h: 6 }, { cursor: 0, scroll: 0 }, s.nodes.map((n) => ({ ...n, selectable: true })), NOW);
    return scr.dump();
  };

  it.each([[ARCHIVES, "Blocked: the gate's 9", "the gate's 9 remaining failures are phase2_summarizer"], [REPLAN, 'Replan required: land_gate', 'land_gate asks to verify an error message naming']])('Needs You leads with it in 58 and in 112 columns: %s', async (said, narrow, wide) => {
    const t = await setupBlocks([(await held(said)).snapshot()], { now: () => NOW });
    const needs = async (cols: number) => (await t.open(`n${cols}`, 'needs_you', undefined, cols, 8)).lines().find((l) => l.includes('agent reported'));
    expect(await needs(58)).toMatch(/^ {4}hold · agent reported: /);
    expect(await needs(58)).toContain(narrow);
    expect(await needs(112)).toMatch(/^ {14}agent reported: /);
    expect(await needs(112)).toContain(wide);
  });

  it('the route follows as far as there is room for it', async () => {
    const t = await setupBlocks([(await held('no data')).snapshot()], { now: () => NOW });
    expect((await t.open('n', 'needs_you', undefined, 112, 8)).screen()).toContain(`agent reported: no data · ${ROUTE}`);
    expect((await t.open('m', 'monitor', undefined, 112, 12)).screen()).toContain('agent reported: no data');
  });

  it('the list of a canvas leads with it too', async () => {
    const s = (await held(ARCHIVES)).snapshot();
    expect(list(s, 112)).toContain("agent reported: Blocked: the gate's 9 remaining");
    expect(list(s, 58)).toContain('hold · agent reported: ');
  });

  it('the Inspector has all of it over the route, also where there is no output.md', async () => {
    const h = await held(REPLAN);
    expect(fs.existsSync(path.join(h.paths.iterDir('coder', 1), 'output.md'))).toBe(false);
    const rows = inspector(h.snapshot());
    const text = rows.join(' ').replace(/\s+/g, ' ');
    expect(text).toContain(detail(h)!);
    expect(text.indexOf('agent reported: ')).toBeLessThan(text.indexOf('Unconnected port.'));
    expect(text).toContain('Unconnected port. port "error" fired but is not connected');
    expect(Math.max(...rows.map((r) => r.length))).toBeLessThanOrEqual(40);
    // Without it the page is as it was.
    const without = structuredClone(h.snapshot());
    without.nodes.find((n) => n.id === 'coder')!.detail = null;
const [from, to] = ['agent reported: ', 'Unconnected port.'].map((t) => rows.findIndex((r) => r.startsWith(t)));
    expect(inspector(without)).toEqual([...rows.slice(0, from), ...rows.slice(to)]);
  });

  it('other holds, and other words of a step, keep their order', () => {
    const n = (over: Partial<NodeView>) => ({ id: 'a', type: 'agent', label: 'a', status: 'error', iter: 1, detail: 'agent reported: x', holds: [{ id: 'a:1:unconnected:error', seq: 1, reason: 'unconnected_port', detail: 'R' }], ...over }) as NodeView;
    const hold = (id: string, reason: string) => [{ id, seq: 1, reason, detail: 'R' }] as NodeView['holds'];
    expect(attentionReason(n({}))).toBe('agent reported: x · unconnected port: R');
    expect(attentionReason(n({ detail: 'a summary' }))).toBe('unconnected port: R · a summary');
    expect(attentionReason(n({ type: 'shell' }))).toBe('unconnected port: R · agent reported: x');
    expect(attentionReason(n({ holds: hold('a:1:unconnected:b', 'unconnected_port') }))).toBe('unconnected port: R · agent reported: x');
    expect(attentionReason(n({ iter: 2 }))).toBe('unconnected port: R · agent reported: x');
    expect(attentionReason(n({ holds: hold('a:1:dead', 'dead_agent') }))).toBe('dead agent: R · agent reported: x');
  });

  it('is in no notification and no hook: those say what they said before', async () => {
    const told = async (error?: string) => {
      const h = await held(error);
      const s = h.snapshot();
      const out = [[...noticesOf(s)], h.core.state.lifecycle.map(({ at: _, ...x }) => x), s.holds.map(({ at: _, ...x }) => x)];
      h.dispose();
      for (const d of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, d), { recursive: true });
      return out;
    };
    const [without, withIt] = [await told(), await told(ARCHIVES)];
    expect(withIt).toEqual(without);
    expect(withIt[0]).toMatchObject([[expect.stringMatching(/^hold\/coder:1:unconnected:error#/), { event: 'hold', body: 'Run r1 · coder: unconnected port' }]]);
    expect(withIt[1]).toMatchObject([{ event: 'hold', node: 'coder', reason: 'unconnected_port', detail: 'port "error" fired but is not connected' }]);
  });
});
