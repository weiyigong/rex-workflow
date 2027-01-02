/** UX.4b: a decision made inside a block. The card is the canvas's own (decisionCard.test.ts); this is what the block adds. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionCard } from '../../src/canvas/decisionCard.ts';
import { cardDecider } from '../../src/plugin/decider.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { AUDIT, SHA, decision, needs } from './helpers/decision.ts';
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
const asks = (over: object = {}) => ({ run_id: 'r1', node: 'land_gate', iter: 1, choice: 'approved', note: null, confirm_sha: null, expected_repo: '/repo', expected_started_at: '2026-01-01T00:00:00.000Z', ...over });

describe.each(FLAVORS)('a landing decided in %s', (flavor) => {
  it('takes two steps, and the second names the commit that the first one showed', async () => {
    const { t, b, sent } = await desk([needs()], { flavor });
    await b.press('d', D);
    expect(b.screen()).toContain('Your decision · Land gate · iter 1');
    expect((await b.list()).deciding).toBe(KEY);
    expect(b.screen()).toContain('Choose an option · nothing selected');
    await b.press('y'); // selects it
    expect(sent).toEqual([]);
    expect(b.screen()).toContain('[ Enter · Approve ]');
    await b.press('\r', [{ method: 'open_selected' }]);
    expect(sent).toEqual([asks()]);
    expect(b.screen()).toContain(SHA);
    await b.press('\r', [{ method: 'open_selected' }]); // consents to nothing while no button is in use
    expect(sent).toHaveLength(1);
    await b.press('y');
    expect(sent).toEqual([asks(), asks({ audit_version: AUDIT, confirm_sha: SHA })]);
    expect((await b.list()).deciding).toBeNull();
    expect(b.screen()).toContain('Land gate: Approve');
    expect(t.went).toEqual([]);
    expect(t.daemon.calls.map((c) => c.method)).not.toContain('gate_decide'); // the feed's own connection
  });
});

it.each(FLAVORS)('a choice that is selected in %s stays only selected, by any key or click for it', async (flavor) => {
  let now = 1_000_000;
  const { b, sent } = await desk([needs()], { flavor, now: () => now });
  await b.press('d', D);
  now += 500;
  await b.press('\x1b[B', [], 9999);
  for (const k of ['1', 'y', '1']) await b.press(k);
  for (const ms of [0, 100, 500]) {
    now += ms;
    await b.clickOn('1 Approve');
  }
  await b.press('y');
  expect(sent).toEqual([]);
  expect(b.screen()).toContain('[ Enter · Approve ]');
  await b.press(' ');
  expect(sent).toEqual([asks()]);
});

describe('the card', () => {
  it('wants untested code accepted for exactly that commit', async () => {
    const { b, sent } = await desk([needs({ ack_required: true, test_status: 'skipped' })]);
    await b.press('d', D);
    await b.press('y');
    await b.press('\r');
    await b.press('y');
    expect(sent).toHaveLength(1);
    expect(b.screen()).toContain('No tests ran at this commit');
    await b.press('A', [], 97);
    expect(sent).toHaveLength(1);
    await b.press('y');
    expect(sent[1]).toEqual(asks({ audit_version: AUDIT, confirm_sha: SHA, ack_untested: SHA }));
  });

  it('asks again when what it confirms has changed', async () => {
    const other = 'f'.repeat(40);
    const { b, sent } = await desk([needs(), needs({ integration_sha: other })]);
    await b.press('d', D);
    for (const k of ['y', '\r', 'y', 'y']) await b.press(k);
    expect(sent.map((s: any) => s.confirm_sha)).toEqual([null, SHA, other]);
  });

  it('is only for its own iteration', async () => {
    const { t, b, sent } = await desk([needs()]);
    await b.press('d', D);
    await b.press('y');
    await b.press('\r');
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
    await b.press('\r');
    await b.press('\x1b[27u'); // back from the confirm
    expect(b.screen()).toContain('Your decision');
    await b.press('\x1b[27u');
    expect((await b.list()).deciding).toBeNull();
    expect(sent).toEqual([asks()]); // it only asked what there is to confirm
  });

  it('shows why a decision did not get through, and decides again only when asked', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([new Error('The rex-wf daemon is not running, so nothing was decided')], { now: () => now });
    await b.press('d', D);
    await b.press('y');
    await b.press('\r');
    expect(b.screen()).toContain('nothing was decided');
    await b.press('\r'); // too soon: nobody can have read that yet
    expect(sent).toHaveLength(1);
    now += 500;
    await b.press('\r');
    expect(sent).toHaveLength(2);
  });
});

describe('keys', () => {
  it('are text in the card, whatever they are bound to outside it', async () => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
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

  it('that come in parts, or are none that the block knows, do what they are bound to once they are complete', async () => {
    const other = { ...waiting(), run_id: 'r2', started_at: '2026-01-02T00:00:00.000Z' };
    const t = await setupBlocks([waiting(), other]);
    const b = await t.open('b', 'needs_you');
    const bind = (method: string) => b.stream.frame(5, JSON.stringify({ actions: [{ method }] }));
    const filter = async () => (await b.list()).filter;
    const at = async () => (await b.list()).selected;
    expect(await at()).toBe(KEY);
    bind('select_next');
    await b.type('\x1b[');
    expect(await at()).toBe(KEY);
    await b.type('B');
    expect(await at()).toBe('r2/land_gate@1');

    bind('toggle_filter');
    await b.type('\x1b'); // a lone Esc: only the wait tells it from the start of a sequence
    expect(await filter()).toBe('all');
    await vi.waitFor(async () => expect(await filter()).toBe('decisions'));

    for (const [key, want] of [['\x1b[15~', 'all'], ['\x1bOP', 'decisions'], ['\x1b[1;5P', 'all'], ['\x1b[57376u', 'decisions']]) {
      bind('toggle_filter');
      await b.type(key!);
      expect(await filter(), JSON.stringify(key)).toBe(want);
    }
    // What is no key does nothing, and leaves nothing behind for the next one.
    for (const other of ['\x1b[I', '\x1b[O', '\x1b[200~text\x1b[201~', '\x1b[106;1:3u', '\x1b[15;1:3~', '\x1b[?997;1n', '\x1b[<35;3;3M']) {
      bind('toggle_filter');
      await b.type(other);
      await b.type('q'); // bound to nothing
      expect(await filter(), JSON.stringify(other)).toBe('decisions');
    }
  });

  it('that were half there when the terminal was replaced are forgotten', async () => {
    const { t, b } = await desk();
    b.stream.frame(5, JSON.stringify({ actions: [{ method: 'toggle_filter' }] }));
    await b.type('\x1b[');
    const again = await t.attach('b', 100, 30);
    await again.type('B');
    await again.type('q');
    expect((await again.list()).filter).toBe('all');
  });

  it('close the help with Esc, whatever that is bound to', async () => {
    const { b } = await desk();
    await b.call('toggle_help');
    expect(b.screen()).toContain('esc close');
    await b.press('\x1b[27u', D);
    expect(b.screen()).not.toContain('esc close');
    expect((await b.list()).deciding).toBeNull();
    await b.press('\x1b[27u', D);
    expect((await b.list()).deciding).toBe(KEY);
  });

  it('that are held down take one step only', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([needs()], { now: () => now });
    expect(b.stream.text()).toContain('\x1b[>2u');
    const hold = async (k: string, n: number) => {
      for (let i = 0; i < n; i++, now += 50) await b.type(k);
    };
    for (let i = 0; i < 20; i++, now += 50) {
      b.stream.frame(5, JSON.stringify({ actions: D }));
      await b.type('d');
    }
    for (const [k, up, steps] of [['y', '\x1b[121;1:3u', 0], ['\r', '\x1b[13;1:3u', 1], ['y', '', 2]] as const) { // it is selected, then sent, then confirmed
      await hold(k, 40);
      expect(sent).toHaveLength(steps);
      await b.type(up); // let go
    }
  });

  it('that opened the card take no choice on it while they are still held', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([needs()], { now: () => now });
    for (let i = 0; i < 20; i++, now += 50) { // the user bound Enter to it
      if (i === 10) await b.press('1');
      b.stream.frame(5, JSON.stringify({ actions: [{ method: 'decide_selected' }] }));
      await b.type('\r');
    }
    expect((await b.list()).deciding).toBe(KEY);
    expect(sent).toEqual([]);
    await b.type('\x1b[13;1:3u');
    await b.type('\r');
    expect(sent).toEqual([asks()]);
  });

  describe('that stay down while another one is pressed', () => {
    /** The user bound Enter to an action of the list. It goes down there, and no release comes. */
    const holdEnter = async (b: { stream: { frame(t: number, d: string): void }; type(d: string): Promise<void> }) => {
      b.stream.frame(5, JSON.stringify({ actions: [{ method: 'select_next' }] }));
      await b.type('\r');
    };

    it('pick nothing on the card that the other one opened', async () => {
      const { b, sent } = await desk([needs()]);
      await holdEnter(b);
      await b.press('d', D);
      expect((await b.list()).deciding).toBe(KEY);
      await b.type('y');
      await b.type('\r');
      expect(sent).toEqual([]);
      expect(b.screen()).toContain('Let go of Enter');
      await b.type('\x1b[13;1:3u');
      await b.type('\r');
      expect(sent).toEqual([asks()]);
    });

    it('nor on one that a click opened', async () => {
      const { b, sent } = await desk([needs()]);
      await b.type('j'); // the first row is chosen, so it has its button
      await holdEnter(b);
      await b.clickOn(' review ');
      expect((await b.list()).deciding).toBe(KEY);
      await b.type('y');
      await b.type('\r');
      expect(sent).toEqual([]);
      expect(b.screen()).toContain('Let go of Enter');
    });

    it('nor after a file was read', async () => {
      const file = path.join(tmp, '.rex-wf', 'runs', 'r1', 'gate.md');
      const { b, sent } = await desk([needs()], { view: async () => { throw new Error('no tab'); }, run: { ...waiting({ artifact: file, artifacts: [] }), repo: tmp } });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'READ ME\n');
      await b.press('d', D);
      await b.press('y');
      await b.press('v');
      expect(b.screen()).toContain('READ ME');
      await b.type('\r'); // goes down in the file
      await b.press('\x1b[27u');
      expect(b.screen()).toContain('Your decision');
      await b.type('\r');
      expect(sent).toEqual([]);
      expect(b.screen()).toContain('Let go of Enter');
    });

    it('confirm nothing after A', async () => {
      const { b, sent } = await desk([needs({ ack_required: true, test_status: 'skipped' })]);
      await b.press('d', D);
      await b.press('y');
      await b.press('\r');
      await b.type('y');
      expect(sent).toHaveLength(1);
      await b.press('A', [], 97);
      expect(b.screen()).toContain('[x] Land untested code');
      await b.type('y');
      expect(sent).toHaveLength(1);
      await b.type('\x1b[121;1:3u');
      await b.type('y');
      expect(sent[1]).toEqual(asks({ audit_version: AUDIT, confirm_sha: SHA, ack_untested: SHA }));
    });
  });

  it('that Rex reports as repeats are held down however long it took', async () => {
    let now = 1_000_000;
    const { b, sent } = await desk([needs()], { now: () => now });
    await b.press('d', D);
    await b.press('y');
    await b.press('\r');
    await b.type('\x1b[121;1:2u');
    expect(sent).toHaveLength(1);
    now += 60_000;
    await b.type('\x1b[121;1:2u');
    expect(sent).toHaveLength(1);
    await b.press('\x1b[27u');
    await b.type('\x1b[27;1u'); // closes the card
    expect((await b.list()).deciding).toBeNull();
    now += 60_000;
    // Still down from the card, so not for the list.
    b.stream.frame(5, JSON.stringify({ actions: D }));
    await b.type('\x1b[27;1:2u');
    expect((await b.list()).deciding).toBeNull();
    // Let go and pressed again, it is.
    await b.type('\x1b[27;1:3u');
    b.stream.frame(5, JSON.stringify({ actions: D }));
    await b.type('\x1b[27;1u');
    expect((await b.list()).deciding).toBe(KEY);
  });

  it('written without a word from Rex open a card that selects by a choice key, and takes the next one twice', async () => {
    const { b, sent } = await desk();
    await b.type('d'); // as `rex block call write` and `rex send-key` do
    expect((await b.list()).deciding).toBe(KEY);
    for (const [k, up] of [['y', '\x1b[121;1:3u'], ['\r', '\x1b[13;1:3u']]) {
      await b.type(k!);
      expect(sent).toEqual([]);
      await b.type(up!);
    }
    expect(b.screen()).toContain('Press Enter again to continue');
    await b.type('\r');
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
    expect(b.screen()).toContain('[ Enter · Approve ]');
    await b.type('\r');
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
    await b.clickOn(' review ');
    expect((await b.list()).deciding).toBe(KEY);
    await b.clickOn('1 Approve');
    expect(sent).toEqual([]);
    now += 500;
    await b.clickOn('Cancel');
    expect((await b.list()).deciding).toBeNull();
    await b.click(98, b.line('decision')); // the second click
    expect((await b.list()).deciding).toBeNull();
    now += 500;
    await b.clickOn(' review ');
    now += 500;
    await b.clickOn('1 Approve');
    expect(sent).toEqual([]);
    for (const ms of [0, 500, 500]) { // the second click of a double click, and later ones
      now += ms;
      await b.clickOn('1 Approve');
      expect(sent).toEqual([]);
    }
    now += 500;
    await b.clickOn('Enter · Approve');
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

describe('a button held down', () => {
  const down = async (b: { line(s: string): number; lines(): string[]; type(d: string): Promise<void> }) => {
    const y = b.line('1 Approve');
    const x = b.lines()[y - 1]!.indexOf('1 Approve') + 2;
    await b.type(`\x1b[<0;${x};${y}M`);
    return () => b.type(`\x1b[<0;${x};${y}m`);
  };

  it.each(['shrinks and is large again', 'is replaced'])('is not used once the terminal %s', async (how) => {
    let now = 1_000_000;
    const { t, b, sent } = await desk([], { now: () => now });
    await b.press('d', D);
    now += 500;
    const up = await down(b);
    if (how === 'is replaced') {
      const again = await t.attach('b', 100, 30);
      expect(again.screen()).toContain('1 Approve');
      const y = again.line('1 Approve');
      await again.type(`\x1b[<0;${again.lines()[y - 1]!.indexOf('1 Approve') + 2};${y}m`);
    } else {
      b.block.resize({ cols: 20, rows: 5, cellW: 9, cellH: 18 });
      b.block.resize({ cols: 100, rows: 30, cellW: 9, cellH: 18 });
      await up();
    }
    expect(sent).toEqual([]);
    expect((await b.list()).deciding).toBe(KEY);
  });
});

describe('a decision under way whose card was closed', () => {
  /** Sends, closes the card, has a caller open it again, and then answers. */
  const reopened = async (answer: (r: { resolve(v: unknown): void; reject(e: Error): void }) => void) => {
    let settled!: { resolve(v: unknown): void; reject(e: Error): void };
    const submit = vi.fn(() => new Promise((resolve, reject) => (settled = { resolve, reject })));
    let now = 1_000_000;
    const t = await setupBlocks([waiting()], { submit: submit as never, now: () => now });
    const b = await t.open('b', 'needs_you', undefined, 100, 30);
    await b.press('d', D);
    await b.press('1');
    await b.press('\r');
    expect(submit).toHaveBeenCalledTimes(1);
    await b.press('\x1b[27u');
    expect(await b.call('decide_selected')).toEqual({ status: 'shown', key: KEY });
    expect(b.screen()).toContain('Sending your decision');
    await b.press('y'); // while it is under way, this counts for nothing
    answer(settled);
    await settle();
    now += 500;
    return { b, submit };
  };

  it.each([
    ['the confirm', 'y', (r: { resolve(v: unknown): void }) => r.resolve(needs())],
    ['the choices', '\r', (r: { reject(e: Error): void }) => r.reject(new Error('the daemon went away'))],
  ])('comes back guarded, and %s takes its key twice', async (_, k, answer) => {
    const { b, submit } = await reopened(answer as never);
    await b.press(k);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(b.screen()).toContain(`Press ${k === 'y' ? 'y' : 'Enter'} again to continue`);
    await b.press(k);
    expect(submit).toHaveBeenCalledTimes(2);
  });
});

describe('without a connection', () => {
  const drop = async (t: { daemon: any; feed: { link: string } }) => {
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
  };

  it('nothing is sent, the text stays, and it takes another key once the daemon is back', async () => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
    await b.type('\x1b[200~keep this\x1b[201~');
    await drop(t);
    await b.press('\x13', [], 115);
    expect(sent).toEqual([]);
    expect(b.screen()).toContain('nothing was sent');
    expect(b.screen()).toContain('keep this');
    t.daemon.up = true;
    await vi.waitFor(() => expect(t.feed.link).toBe('live'));
    await settle();
    expect(sent).toEqual([]);
    await b.press('\x13', [], 115);
    expect(sent).toEqual([asks({ choice: 'rejected', note: 'keep this' })]);
  });

  it('another run that took the same id meanwhile gets neither the decision nor the text', async () => {
    const { t, b, sent } = await desk();
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
    await b.type('\x1b[200~for the old one\x1b[201~');
    await drop(t);
    t.daemon.runs = [{ ...waiting(), started_at: '2026-06-01T00:00:00.000Z' }];
    t.daemon.up = true;
    await vi.waitFor(() => expect(t.feed.link).toBe('live'));
    expect(b.screen()).toContain('STALE · a different run now has this id');
    await b.press('\x13', [], 115);
    await b.press('y');
    expect(sent).toEqual([]);
    await b.press('\x1b[27u');
    await b.press('d', D);
    expect((await b.list()).deciding).toBeNull(); // nobody selected the gate of the new one yet
    await b.call('select', { key: KEY });
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
    expect(b.screen()).toContain('Feedback for Reject');
    expect(b.screen()).not.toContain('for the old one');
    await b.press('\x13', [], 115);
    expect(sent).toEqual([asks({ choice: 'rejected', expected_started_at: '2026-06-01T00:00:00.000Z' })]);
  });

  it('nothing is sent when the gate moved on, or the daemon went away, while connecting', async () => {
    for (const what of ['moved', 'offline'] as const) {
      let connected!: () => void;
      const d = { call: vi.fn(async () => ({ ok: true })), close: vi.fn() };
      let live = true;
      const submit = cardDecider({ live: () => live, connect: () => new Promise((r) => (connected = () => r(d as never))) });
      const { t, b } = await desk([], { submit });
      await b.press('d', D);
      await b.press('y');
      await b.press('\r');
      if (what === 'moved') t.daemon.push(waiting({ iter: 2 }));
      else live = false;
      await settle();
      connected();
      await settle();
      expect(d.call).not.toHaveBeenCalled();
      expect(d.close).toHaveBeenCalledTimes(1);
      expect(b.screen()).toContain(what === 'moved' ? 'STALE · this gate moved on to iter 2' : 'nothing was sent');
    }
  });
});

describe('a caller of the methods', () => {
  it('gets nothing done with arguments that a method does not have', async () => {
    const { b } = await desk();
    const checkpoints = b.checkpoints();
    for (const m of ['decide_selected', 'open_selected', 'focus_selected', 'edit_selected', 'select_next', 'toggle_filter', 'toggle_help', 'refresh', 'list'])
      expect(await b.error(m, { choice: 'approved' }), m).toMatchObject({ code: 'bad_request', message: `${m} does not take choice` });
    expect(await b.error('select', { key: KEY, choice: 'approved' })).toMatchObject({ code: 'bad_request' });
    for (const args of [[], 'x', 5]) expect(await b.error('decide_selected', args as never), String(args)).toMatchObject({ code: 'bad_request' });
    expect(await b.list()).toMatchObject({ deciding: null, last: null, filter: 'all', selected: KEY });
    expect(b.checkpoints()).toBe(checkpoints);
  });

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
    for (const k of ['y', 'y', '\r']) {
      await b.press(k);
      expect(sent).toEqual([]);
    }
    expect(b.screen()).toContain('Press Enter again to continue');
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
  const gateFile = () => path.join(tmp, '.rex-wf', 'runs', 'r1', 'gate.md');
  const withFiles = () => {
    fs.mkdirSync(path.dirname(gateFile()), { recursive: true });
    fs.writeFileSync(gateFile(), '# Gate\n\nIntegration: `abc` (1 commit over main)\n');
    return { ...waiting({ artifact: gateFile(), artifacts: [gateFile()] }), repo: tmp };
  };

  it('open in a pager, and nothing waits for that', async () => {
    const { t, b } = await desk([], { run: withFiles(), view: () => new Promise(() => {}) });
    await b.press('d', D);
    expect(b.screen()).toContain('Integration: abc (1 commit over main)');
    await b.press('v');
    expect(t.viewed).toEqual([['Review file', [gateFile()]]]);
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
    await b.press('\r');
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
    expect(await saved()).toEqual({ selected: KEY, filter: false, run: { run_id: 'r1', repo: '/repo', started_at: '2026-01-01T00:00:00.000Z' } });
    expect(b.checkpoints()).toBe(checkpoints);
    expect(JSON.stringify(await b.list())).not.toContain(SECRET);
    expect(JSON.stringify(t.rex.sent)).not.toContain(SECRET);
    // Half confirmed.
    await b.press('\x1b[27u');
    await b.press('d', D);
    await b.press('y');
    await b.press('\r');
    expect(b.screen()).toContain(SHA);
    expect(await saved()).toEqual({ selected: KEY, filter: false, run: { run_id: 'r1', repo: '/repo', started_at: '2026-01-01T00:00:00.000Z' } });
    expect(sent).toHaveLength(1);
    // What a restart brings back: the selection, and neither the card nor the text.
    await t.rex.request({ type: 'block.restore', block_id: 'again', flavor, dir: t.rex.dir });
    const again = await t.attach('again', 100, 30);
    expect(await again.list()).toMatchObject({ selected: KEY, deciding: null });
    await again.press('d', D);
    await again.press('n');
    await again.press('\r');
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
    await b.press('\x1b[27u');
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
    expect(b.screen()).toContain(SECRET);
    await b.press('\x1b[27u');
    await b.press('\x1b[27u');
    t.daemon.push(waiting({ status: 'approved' }));
    await settle();
    t.daemon.push(waiting());
    await settle();
    await b.call('select', { key: KEY });
    await b.press('d', D);
    await b.press('n');
    await b.press('\r');
    expect(b.screen()).toContain('Feedback for Reject');
    expect(b.screen()).not.toContain(SECRET);
  });
});

describe('the decider', () => {
  const card = (phase: object) => ({ model: { runId: 'r1', repo: '/repo', node: 'land_gate', iter: 1, phase } }) as unknown as DecisionCard;
  const sending = card({ kind: 'sending', choice: { id: 'approved' } });
  const daemon = () => ({ call: vi.fn(async () => ({ ok: true })), close: vi.fn() });

  it('sends one gate_decide, unchanged, and closes the connection', async () => {
    const d = daemon();
    const params = asks({ audit_version: AUDIT, confirm_sha: SHA, ack_untested: SHA }) as never;
    expect(await cardDecider({ live: () => true, connect: async () => d as never })(params, sending)).toEqual({ ok: true });
    expect(d.call.mock.calls).toEqual([['gate_decide', params]]);
    expect(d.close).toHaveBeenCalledTimes(1);
  });

  it('refuses what the card does not send, before it connects', async () => {
    const connect = vi.fn();
    const decide = cardDecider({ live: () => true, connect: connect as never });
    for (const kind of ['choosing', 'writing', 'confirming', 'stale', 'decided']) await expect(decide(asks() as never, card({ kind, choice: { id: 'approved' } }))).rejects.toThrow('only a decision card');
    for (const over of [{ iter: 2 }, { node: 'x' }, { run_id: 'r2' }, { choice: 'rejected' }, { expected_repo: '/other' }, { expected_repo: undefined }]) await expect(decide(asks(over) as never, sending)).rejects.toThrow('only a decision card');
    expect(connect).not.toHaveBeenCalled();
  });

  it('says that nothing was decided when there is no daemon, and never starts one', async () => {
    vi.stubEnv('REX_WF_STATE_DIR', tmp);
    await expect(cardDecider({ live: () => true })(asks() as never, sending)).rejects.toThrow('nothing was decided');
    expect(fs.readdirSync(tmp)).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('closes the connection also when the daemon refuses', async () => {
    const d = { call: vi.fn(async () => { throw new Error('gate is not waiting'); }), close: vi.fn() };
    await expect(cardDecider({ live: () => true, connect: async () => d as never })(asks() as never, sending)).rejects.toThrow('not waiting');
    expect(d.close).toHaveBeenCalledTimes(1);
  });
});
