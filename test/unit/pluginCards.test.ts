/** UX.4b: a decision made inside a block. The card is the canvas's own (decisionCard.test.ts); this is what the block adds. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionCard } from '../../src/canvas/decisionCard.ts';
import { cardDecider } from '../../src/plugin/decider.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { SHA, decision, needs } from './helpers/decision.ts';
import { type BlockSetup, setupBlocks, settle } from './helpers/plugin.ts';

const KEY = 'r1/land_gate@1';
const D = [{ method: 'decide_selected', default: true }];
const FLAVORS = ['needs_you', 'monitor', 'home'];

let tmp: string;
beforeEach(() => (tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-cards-'))));
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const waiting = (gate: Partial<NodeView> = {}): RunSnapshot => ({ ...decision({ gate }), started_at: '2026-01-01T00:00:00.000Z' });

/** A block whose daemon gives these answers, one after the other, and then takes what comes. */
async function desk(answers: unknown[] = [], o: BlockSetup & { flavor?: string; run?: RunSnapshot; rows?: number } = {}) {
  const sent: unknown[] = [];
  const submit = vi.fn(async (params: unknown) => {
    sent.push(params);
    const a = answers.length ? answers.shift() : { ok: true };
    if (a instanceof Error) throw a;
    return a as never;
  });
  const t = await setupBlocks([o.run ?? waiting()], { submit, ...o });
  const b = await t.open('b', o.flavor ?? 'needs_you', undefined, 100, o.rows ?? 30);
  await b.call('select', { key: KEY });
  return { t, b, sent };
}
const asks = (over: object = {}) => ({ run_id: 'r1', node: 'land_gate', iter: 1, choice: 'approved', note: null, confirm_sha: null, ...over });

describe.each(FLAVORS)('a landing decided in %s', (flavor) => {
  it('takes two steps, and the second names the commit that the first one showed', async () => {
    const { t, b, sent } = await desk([needs()], { flavor });
    await b.press('d', D);
    expect(b.screen()).toContain('Your decision · Land gate · iter 1');
    expect((await b.list()).deciding).toBe(KEY);
    await b.press('y');
    expect(sent).toEqual([asks()]);
    expect(b.screen()).toContain(SHA);
    await b.press('\r', [{ method: 'open_selected' }]); // consents to nothing while no button is in use
    expect(sent).toHaveLength(1);
    await b.press('y');
    expect(sent).toEqual([asks(), asks({ confirm_sha: SHA })]);
    expect((await b.list()).deciding).toBeNull();
    expect(b.screen()).toContain('Land gate: Approve');
    expect(t.went).toEqual([]);
    expect(t.daemon.calls.map((c) => c.method)).not.toContain('gate_decide'); // the feed's own connection
  });
});

describe('the card', () => {
  it('wants untested code accepted for exactly that commit', async () => {
    const { b, sent } = await desk([needs({ ack_required: true, tests: 'skipped', test_status: 'skipped' })]);
    await b.press('d', D);
    await b.press('y');
    await b.press('y');
    expect(sent).toHaveLength(1);
    expect(b.screen()).toContain('No tests ran at this commit');
    await b.press('A', [], 97);
    expect(sent).toHaveLength(1);
    await b.press('y');
    expect(sent[1]).toEqual(asks({ confirm_sha: SHA, ack_untested: SHA }));
  });

  it('asks again when what it confirms has changed', async () => {
    const other = 'f'.repeat(40);
    const { b, sent } = await desk([needs(), needs({ approved_sha: other })]);
    await b.press('d', D);
    for (let i = 0; i < 3; i++) await b.press('y');
    expect(sent.map((s: any) => s.confirm_sha)).toEqual([null, SHA, other]);
  });

  it('is only for its own iteration', async () => {
    const { t, b, sent } = await desk([needs()]);
    await b.press('d', D);
    await b.press('y');
    t.daemon.push(waiting({ iter: 2 }));
    await settle();
    expect(b.screen()).toContain('STALE');
    expect(b.screen()).toContain('moved on to iter 2');
    for (const k of ['y', '1', 'A', '\r']) await b.press(k);
    expect(sent).toHaveLength(1);
    await b.press('\x1b[27u');
    expect(await b.list()).toMatchObject({ deciding: null, selected: null });
    // The new iteration is another decision, and nothing of the old one carries over to it.
    await b.press('d', D);
    expect((await b.list()).deciding).toBeNull();
  });

  it.each(['ends', 'is removed'])('is of no use once the run %s', async (how) => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    if (how === 'ends') t.daemon.push({ ...waiting(), state: 'ended', detail: 'stopped' });
    else t.daemon.remove('r1');
    await settle();
    expect(b.screen()).toContain('STALE · the run has ended');
    await b.press('y');
    expect(sent).toEqual([]);
    await b.press('\x1b[27u');
    expect(t.feed.runs.size).toBe(0);
  });

  it('leaves the daemon alone when it is closed at any step', async () => {
    const { b, sent } = await desk([needs()]);
    await b.press('d', D);
    await b.press('\x1b[27u');
    expect((await b.list()).deciding).toBeNull();
    await b.press('d', D);
    await b.press('y');
    await b.press('\x1b[27u'); // back from the confirm
    expect(b.screen()).toContain('Your decision');
    await b.press('\x1b[27u');
    expect((await b.list()).deciding).toBeNull();
    expect(sent).toEqual([asks()]); // it only asked what there is to confirm
  });

  it('shows why a decision did not get through, and decides again only when asked', async () => {
    const { b, sent } = await desk([new Error('The rex-wf daemon is not running, so nothing was decided')]);
    await b.press('d', D);
    await b.press('y');
    expect(b.screen()).toContain('nothing was decided');
    expect(sent).toHaveLength(1);
    await b.press('y');
    expect(sent).toHaveLength(2);
  });
});

describe('keys', () => {
  it('are text in the card, whatever they are bound to outside it', async () => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    await b.press('n');
    for (const [k, method] of [['c', 'focus_selected'], ['j', 'select_next'], ['?', 'toggle_help'], ['\r', 'open_selected'], ['d', 'decide_selected']] as const) await b.press(k, [{ method }]);
    await b.type('\x1b[200~pasted\nlines\x1b[201~');
    await b.press('\x13', [], 115); // Ctrl-S
    expect(sent).toEqual([asks({ choice: 'rejected', note: 'cj?\ndpasted\nlines' })]);
    expect(t.went).toEqual([]);
  });

  it('do what Rex says that they are bound to, also those without a name here', async () => {
    const { t, b } = await desk();
    await b.press('c', []); // unbound for whoever pressed it
    expect(t.went).toEqual([]);
    await b.press('x', [{ method: 'focus_selected' }]);
    expect(t.went).toEqual([['canvas', 'b', KEY]]);
    b.stream.frame(5, '{"actions":[{"method":"decide_selected"}]}');
    await b.type('\x1b[15~'); // F5
    expect((await b.list()).deciding).toBe(KEY);
    b.stream.frame(5, '{"actions":[{"method":"focus_selected"}]}');
    await b.type('\x1b[15~'); // over the card it is no command
    expect(t.went).toHaveLength(1);
  });

  it('that are held down take one step only', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([needs()], { now: () => now });
    expect(b.stream.text()).toContain('\x1b[>2u');
    const hold = async (k: string, n: number) => {
      for (let i = 0; i < n; i++, now += 50) await b.type(k);
    };
    await hold('d', 20);
    expect(sent).toEqual([]);
    await hold('y', 40);
    expect(sent).toHaveLength(1);
    await b.type('\x1b[121;1:3u'); // let go
    await b.type('y');
    expect(sent).toHaveLength(2);
  });

  it('that opened the card take no choice on it while they are still held', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([needs()], { now: () => now });
    for (let i = 0; i < 20; i++, now += 50) { // the user bound y to it
      b.stream.frame(5, JSON.stringify({ actions: [{ method: 'decide_selected' }] }));
      await b.type('y');
    }
    expect((await b.list()).deciding).toBe(KEY);
    expect(sent).toEqual([]);
    await b.type('\x1b[121;1:3u');
    await b.type('y');
    expect(sent).toEqual([asks()]);
  });

  it('that made the decision do nothing in the list while they are still held', async () => {
    let now = 1_000_000;
    const other = { ...waiting(), run_id: 'r2', started_at: '2026-01-02T00:00:00.000Z' };
    const { t, b, sent } = await desk([], { now: () => now, flavor: 'home' });
    t.daemon.push(other);
    await settle();
    await b.press('d', D);
    await b.press('\x1b[B', [], 9999); // the second choice, which wants feedback
    await b.press('\x1b[B', [], 9999);
    await b.press('\x1b[B', [], 9999);
    await b.press('\x1b[A', [], 9999);
    await b.press('\x1b[A', [], 9999);
    await b.type('\r'); // Approve
    expect(sent).toHaveLength(1);
    expect((await b.list()).deciding).toBeNull();
    for (let i = 0; i < 10; i++, now += 100) await b.type('\r');
    expect((await b.list()).deciding).toBeNull();
    await b.type('\x1b[13;1:3u');
    await b.type('\r');
    expect((await b.list()).deciding).toBe(KEY);
  });

  it('typed ahead, all at once, decide nothing', async () => {
    const { b, sent } = await desk([needs()]);
    await b.press('d', D);
    await b.type('yyyy');
    expect(sent).toEqual([]);
    expect(b.screen()).toContain('Several keys came at once');
  });
});

describe('the mouse', () => {
  it('opens the card on the button of the decision, and its double click picks nothing', async () => {
    let now = 1_000_000;
    const { t, b, sent } = await desk([], { now: () => now });
    await b.clickOn(' decide ');
    expect((await b.list()).deciding).toBe(KEY);
    await b.clickOn('1 Approve');
    expect(sent).toEqual([]);
    now += 500;
    await b.clickOn('Cancel');
    expect((await b.list()).deciding).toBeNull();
    await b.click(98, b.line('DECISION')); // the second click
    expect((await b.list()).deciding).toBeNull();
    now += 500;
    await b.clickOn(' decide ');
    now += 500;
    await b.clickOn('1 Approve');
    expect(sent).toEqual([asks()]);
    expect(t.went).toEqual([]);
  });

  it('a button that is let go elsewhere, or in another pane, is not used', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([], { now: () => now });
    await b.press('d', D);
    now += 500;
    const y = b.line('1 Approve');
    const x = b.lines()[y - 1]!.indexOf('1 Approve') + 2;
    await b.type(`\x1b[<0;${x};${y}M\x1b[O\x1b[<0;${x};${y}m`);
    await b.type(`\x1b[<0;${x};${y}M\x1b[<0;2;2m`);
    expect(sent).toEqual([]);
  });
});

describe('a caller of the methods', () => {
  it('can open a card and never use it', async () => {
    const { t, b, sent } = await desk();
    expect(await b.call('decide_selected')).toEqual({ status: 'shown', key: KEY });
    expect(await b.call('decide_selected')).toEqual({ status: 'shown', key: KEY });
    for (const [m, args] of [['open_selected'], ['focus_selected'], ['edit_selected'], ['select_next'], ['toggle_filter'], ['toggle_help'], ['select', { key: KEY }]] as const)
      expect(await b.error(m, args)).toMatchObject({ code: 'conflict', message: expect.stringContaining('close it') });
    for (const m of ['decide', 'gate_decide', 'approve', 'submit']) expect((await b.error(m)).code).toBe('not_found');
    expect(await b.call('refresh')).toMatchObject({ link: 'live' });
    expect((await b.list()).deciding).toBe(KEY);
    // Nobody at the block asked for this card: one key of someone who is typing does not decide.
    await b.press('y');
    expect(sent).toEqual([]);
    expect(b.screen()).toContain('opened by itself');
    expect(t.went).toEqual([]);
  });

  it('is told what cannot be decided', async () => {
    const { t, b } = await desk();
    t.daemon.push(waiting({ status: 'approved' }));
    await settle();
    expect((await b.go('decide_selected')).status).toBe('stale');
    const other = await t.open('m', 'monitor', { run: 'r1' });
    await other.call('toggle_filter');
    await other.call('select', { key: 'r1/coder' });
    expect(await other.call('decide_selected')).toMatchObject({ status: 'refused', message: 'Coder is not a decision that waits for you' });
  });

  it('gets no card while there is no daemon', async () => {
    const { t, b } = await desk();
    t.daemon.up = false;
    t.daemon.conns[0]!.drop();
    await settle();
    expect(await b.call('decide_selected')).toMatchObject({ status: 'refused', message: expect.stringContaining('not running') });
    expect((await b.list()).deciding).toBeNull();
  });
});

describe('files', () => {
  const withFiles = () => {
    const gate = path.join(tmp, 'gate.md');
    fs.writeFileSync(gate, '# Gate\n\nIntegration: `abc` (1 commits over main)\n');
    return waiting({ artifact: gate, artifacts: [gate] });
  };

  it('open in a pager, and nothing waits for that', async () => {
    const { t, b } = await desk([], { run: withFiles(), view: () => new Promise(() => {}) });
    await b.press('d', D);
    expect(b.screen()).toContain('Integration: abc (1 commits over main)');
    await b.press('v');
    expect(t.viewed).toEqual([['Review file', [path.join(tmp, 'gate.md')]]]);
    expect((await b.list()).deciding).toBe(KEY); // block.call still answers
    await t.rex.request({ type: 'block.snapshot', block_id: 'b', dir: t.rex.dir });
    expect(b.screen()).toContain('Your decision');
  });

  it('show in the block when there is no pane, and closing them brings the card back', async () => {
    const { b, sent } = await desk([], { run: withFiles(), view: async () => { throw new Error('no such tab'); } });
    await b.press('d', D);
    await b.press('v');
    expect(b.screen()).toContain('▸ gate.md');
    for (const k of ['y', '1', '\r']) await b.press(k);
    expect(b.screen()).toContain('▸ gate.md');
    await b.press('\x1b[27u');
    expect(b.screen()).toContain('Your decision');
    expect(sent).toEqual([]);
  });
});

describe('what is written on a card', () => {
  const SECRET = 'not-on-disk';
  const write = async (b: { press(k: string): Promise<void>; type(d: string): Promise<void> }) => {
    await b.press('n');
    await b.type(`\x1b[200~${SECRET}\x1b[201~`);
  };

  it.each(FLAVORS)('is never saved, nor told to anyone (%s)', async (flavor) => {
    const { t, b, sent } = await desk([needs()], { flavor });
    const checkpoints = b.checkpoints();
    await b.press('d', D);
    await write(b);
    expect(b.screen()).toContain(SECRET);
    const saved = async () => {
      await t.rex.request({ type: 'block.snapshot', block_id: 'b', dir: t.rex.dir });
      return JSON.parse(fs.readFileSync(path.join(t.rex.dir, 'state.json'), 'utf8'));
    };
    expect(await saved()).toEqual({ selected: KEY, filter: false });
    expect(b.checkpoints()).toBe(checkpoints);
    expect(JSON.stringify(await b.list())).not.toContain(SECRET);
    expect(JSON.stringify(t.rex.sent)).not.toContain(SECRET);
    // Half confirmed.
    await b.press('\x1b[27u');
    await b.press('d', D);
    await b.press('y');
    expect(b.screen()).toContain(SHA);
    expect(await saved()).toEqual({ selected: KEY, filter: false });
    expect(sent).toHaveLength(1);
    // What a restart brings back: the selection, and neither the card nor the text.
    await t.rex.request({ type: 'block.restore', block_id: 'again', flavor, dir: t.rex.dir });
    const again = await t.attach('again', 100, 30);
    expect(await again.list()).toMatchObject({ selected: KEY, deciding: null });
    await again.press('d', D);
    await again.press('n');
    expect(again.screen()).toContain('Feedback for Reject');
    expect(again.screen()).not.toContain(SECRET);
  });

  it('stays while the daemon is away, and the card is still for the gate that waits', async () => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    await write(b);
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    expect(b.screen()).toContain(SECRET);
    expect(b.screen()).not.toContain('STALE');
    t.daemon.up = true;
    await vi.waitFor(() => expect(t.feed.link).toBe('live'));
    expect(b.screen()).toContain(SECRET);
    expect(b.screen()).not.toContain('STALE');
    expect((await b.list()).deciding).toBe(KEY);
    expect(sent).toEqual([]);
  });

  it('is there again when the same card is opened again, until the gate is over', async () => {
    const { t, b } = await desk();
    await b.press('d', D);
    await write(b);
    await b.press('\x1b[27u');
    await b.press('d', D);
    await b.press('n');
    expect(b.screen()).toContain(SECRET);
    await b.press('\x1b[27u');
    t.daemon.push(waiting({ status: 'approved' }));
    await settle();
    t.daemon.push(waiting());
    await settle();
    await b.press('d', D);
    await b.press('n');
    expect(b.screen()).not.toContain(SECRET);
  });
});

describe('the decider', () => {
  const card = (phase: object) => ({ model: { runId: 'r1', node: 'land_gate', iter: 1, phase } }) as unknown as DecisionCard;
  const sending = card({ kind: 'sending', choice: { id: 'approved' } });
  const daemon = () => ({ call: vi.fn(async () => ({ ok: true })), close: vi.fn() });

  it('sends one gate_decide, unchanged, and closes the connection', async () => {
    const d = daemon();
    const params = asks({ confirm_sha: SHA, ack_untested: SHA }) as never;
    expect(await cardDecider(async () => d as never)(params, sending)).toEqual({ ok: true });
    expect(d.call.mock.calls).toEqual([['gate_decide', params]]);
    expect(d.close).toHaveBeenCalledTimes(1);
  });

  it('refuses what the card does not send, before it connects', async () => {
    const connect = vi.fn();
    const decide = cardDecider(connect);
    for (const kind of ['choosing', 'writing', 'confirming', 'stale', 'decided']) await expect(decide(asks() as never, card({ kind, choice: { id: 'approved' } }))).rejects.toThrow('only a decision card');
    for (const over of [{ iter: 2 }, { node: 'x' }, { run_id: 'r2' }, { choice: 'rejected' }]) await expect(decide(asks(over) as never, sending)).rejects.toThrow('only a decision card');
    expect(connect).not.toHaveBeenCalled();
  });

  it('says that nothing was decided when there is no daemon, and never starts one', async () => {
    vi.stubEnv('REX_WF_STATE_DIR', tmp);
    await expect(cardDecider()(asks() as never, sending)).rejects.toThrow('nothing was decided');
    expect(fs.readdirSync(tmp)).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('closes the connection also when the daemon refuses', async () => {
    const d = { call: vi.fn(async () => { throw new Error('gate is not waiting'); }), close: vi.fn() };
    await expect(cardDecider(async () => d as never)(asks() as never, sending)).rejects.toThrow('not waiting');
    expect(d.close).toHaveBeenCalledTimes(1);
  });
});
