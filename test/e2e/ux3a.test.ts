/**
 * UX.3a acceptance on the isolated Rex server: a person judges a waiting gate from one card, with real key
 * and mouse events on real panes. What counts is what the daemon recorded (events.jsonl, feedback.md, Git);
 * the screen comes from `rex capture`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/schema/events.ts';
import { BIN, type Env, SERVER, cli, events, git, ipc, isolatedServerOk, makeEnv, recorded, status, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Longer than a double click: what comes next is meant. */
const apart = () => sleep(700);
/** Long enough for a decision that must not come. */
const quiet = () => sleep(1500);

type Pane = ReturnType<typeof open>;

/** `rex-wf <args>` in a session of its own. `wrap` makes the command that runs it. */
function open(e: Env, args: string[], o: { size?: { columns: number; rows: number }; wrap?: (argv: string[]) => string[]; env?: Record<string, string> } = {}) {
  const env = { ...Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))), ...o.env };
  const size = o.size ?? { columns: 95, rows: 40 }; // too narrow for the Inspector: what is judged here is the card
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label: `ux3a ${path.basename(e.dir)}`,
    initial_windows: [{ window_label: 'canvas', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'canvas', options: { command: (o.wrap ?? ((argv) => argv))([BIN, ...args]), cwd: e.repo, env, size, exit: { on_completion: false } } } } }],
  }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  const s = r.session_id;
  const b = r.initial_windows[0]!.block_ids[0]!;
  cleanups.push(() => {
    try {
      rex(['kill', s]);
    } catch {
      /* gone */
    }
  });
  const text = (block = b) => rex(['capture', '-s', block, '-b', block]).replace(/\n$/, '').split('\n').slice(-size.rows).join('\n');
  const until = (what: string, fn: () => boolean) =>
    waitFor(what, fn, 20_000, 150).catch((err: Error) => {
      throw new Error(`${err.message}\n${text()}`);
    });
  const find = (what: string) => {
    const lines = text().split('\n');
    const y = lines.findIndex((l) => l.includes(what));
    if (y < 0) throw new Error(`${what} not on screen:\n${lines.join('\n')}`);
    return { x: [...lines[y]!.slice(0, lines[y]!.indexOf(what))].length + 1, y };
  };
  return {
    s, b, text, find,
    shows: (what: string | RegExp) => until(`${what} on screen`, () => (typeof what === 'string' ? text().includes(what) : what.test(text()))),
    gone: (what: string) => until(`${what} off the screen`, () => !text().includes(what)),
    type: (t: string, block = b) => rex(['send', '-s', block, '-b', block, t]),
    key: (k: string) => rex(['send-key', '-s', b, '-b', b, k]),
    /** A letter or digit pressed and let go. `action`: only that part of it. */
    press: (c: string, action?: 'press' | 'repeat' | 'release') => rex(['send-key', '-s', b, '-b', b, ...(action ? ['--action', action] : []), /[A-Z]/.test(c) ? `shift+${c.toLowerCase()}` : c]),
    /** Selects a choice by its key, which decides nothing: `go` goes on with it. */
    async pick(c: string) {
      this.press(c);
      await this.shows(/Enter · \S/);
    },
    /** Space: Rex says when it is let go, as it does not of Enter. */
    go: () => rex(['send-key', '-s', b, '-b', b, 'space']),
    click: async (what: string) => {
      await apart(); // never a double click with the one before, nor the first moment of a card
      const { x, y } = find(what);
      for (const action of ['press', 'release']) {
        rex(['api', 'call', '-s', s, 'block.event', '-'], JSON.stringify({ session_id: s, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action === 'press' }, x, y } } }));
      }
    },
    blocks: () => (JSON.parse(rex(['api', 'call', '-s', s, 'session.list_blocks', '-'], JSON.stringify({ session_id: s }))) as { blocks: { block_id: string }[] }).blocks.map((x) => x.block_id),
  };
}

/** A check, then a gate that finishes, goes round again, or asks to confirm first. */
const review = {
  version: 1, name: 'wf',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'check', type: 'shell', cwd: 'repo', cmd: 'echo EVIDENCE of the check' },
    { id: 'sign', type: 'gate', show: [{ node: 'check', artifact: 'log' }], confirm_label: 'Publish it', choices: [
      { id: 'approved', label: 'Approve', key: 'y' },
      { id: 'rejected', label: 'Reject', key: 'n', note: 'optional' },
      { id: 'publish', label: 'Publish', key: 'u', confirm: true },
    ] },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [
    { from: 'start.out', to: 'check' }, { from: 'check.ok', to: 'sign' }, { from: 'sign.approved', to: 'done' }, { from: 'sign.publish', to: 'done' },
    { from: 'sign.rejected', to: 'check', loop: true, max_traversals: 3 },
  ],
};
const CARD = 'Your decision · sign · iter 1';

/** Start `wf` and wait until `gate` waits. */
async function atGate(e: Env, run: string, gate: string, extra: string[] = []): Promise<void> {
  const r = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', run, ...extra]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, run));
  await waiting(e, run, gate, 1);
}
const waiting = (e: Env, run: string, gate: string, iter: number) =>
  waitFor(`${gate} iter ${iter}`, async () => (await status(e, run)).nodes.some((n) => n.id === gate && n.iter === iter && n.status === 'waiting on you'), 60_000);

type Decided = Extract<RunEvent, { t: 'gate_decided' }>;
const decided = (e: Env, run: string) => events(e, run).filter((x): x is Decided => x.t === 'gate_decided');
const ended = (e: Env, run: string) => waitFor('run ended', () => events(e, run).some((x) => x.t === 'run_ended'), 60_000);
const runDir = (e: Env, run: string) => path.join(e.repo, '.rex-wf', 'runs', run);

/** A solo run in a real repository, at its landing gate. */
async function landing(name: string, testCmd: string) {
  const e = makeEnv(name, template('solo'), { worker: { delay: 0.2, edit: 'greet.txt' } });
  await atGate(e, name, 'land_gate', ['--param', `test_cmd=${testCmd}`]);
  const branch = `wf/${name}/integration`;
  return { e, run: name, branch, head: git(e, 'rev-parse', branch), base: git(e, 'rev-parse', 'main') };
}

/** The images that the program put on the terminal and did not take away again, from all that it wrote. */
function placed(bytes: string): string[] {
  const on = new Set<string>();
  for (const [, keys] of bytes.matchAll(/\x1b_G([^;\x1b]*)/g)) {
    const k = Object.fromEntries(keys!.split(',').map((x) => x.split('=') as [string, string]));
    const id = `${k.i}/${k.p ?? ''}`;
    if (k.a === 'p' || k.a === 'T') on.add(id);
    if (k.a === 'd') for (const x of [...on]) if (/^a$/i.test(k.d!) || (k.p ? x === id : x.startsWith(`${k.i}/`))) on.delete(x);
  }
  return [...on].sort();
}

describe.skipIf(!ok)('UX.3a acceptance (isolated Rex)', () => {
  it('ux3a.1 · a click, Enter, a choice key and canvas_focus open the card and decide nothing; a focused card swallows the first key', async () => {
    const e = makeEnv('ux3a-open', review);
    const run = 'open';
    await atGate(e, run, 'sign');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');

    await p.click('◇ sign');
    await p.shows(CARD);
    for (const s of ['[ Review file ]', '[ check log ]', '[ 1 Approve (y) ]', '[ 2 Reject (n) ]', '[ 3 Publish (u) ]', '[ Cancel ]']) expect(p.text()).toContain(s);
    p.key('esc');
    await p.gone(CARD);
    p.key('enter');
    await p.shows(CARD);
    p.key('esc');
    await p.gone(CARD);
    p.press('y');
    await p.shows('Enter · Approve');
    p.key('esc');
    await p.gone(CARD);

    const target = { canvas_id: p.b, node_id: 'sign', iter: 1, pending_gate: true };
    expect(ipc(e, 'canvas_focus', target)).toEqual({ status: 'current', handled: [p.b] });
    await p.shows(CARD);
    p.press('y');
    await p.shows('Enter · Approve');
    p.press('y');
    p.go();
    await p.shows('This card opened by itself; press Space again');
    // The same from the command line, in a canvas of its own.
    const q = open(e, ['canvas', '--run', run, '--node', 'sign', '--iter', '1', '--pending-gate']);
    await q.shows(CARD);
    q.press('1');
    await q.shows('Enter · Approve');
    q.press('1');
    q.go();
    await q.shows('This card opened by itself; press Space again');
    await quiet();
    expect(decided(e, run)).toEqual([]);

    p.go();
    await ended(e, run);
    expect(decided(e, run)).toMatchObject([{ node: 'sign', iter: 1, choice: 'approved', note: null }]);
    await p.gone(CARD);
    await q.shows('STALE · ');
  }, 120_000);

  it('ux3a.2 · a card on an iteration that is over says STALE, and neither its keys nor its buttons decide the next one', async () => {
    const e = makeEnv('ux3a-stale', review);
    const run = 'stale';
    await atGate(e, run, 'sign');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    await p.click('◇ sign');
    await p.shows(CARD);
    expect(ipc(e, 'gate_decide', { run_id: run, node: 'sign', iter: 1, choice: 'rejected', note: 'by someone else', confirm_sha: null })).toEqual({ ok: true });
    await waiting(e, run, 'sign', 2);
    await p.shows('STALE · this gate');
    await p.shows('◆ your call'); // the canvas knows that iter 2 waits
    for (const k of ['y', '1', 'n', '\x13', 'u', 'A', 'y']) {
      p.type(k);
      await apart();
    }
    p.key('enter');
    await p.click('[ 1 Approve (y) ]');
    await quiet();
    expect(p.text()).toContain('STALE · this gate');
    expect(p.text()).toContain('sign · iter 1');
    expect(decided(e, run)).toMatchObject([{ iter: 1, choice: 'rejected', note: 'by someone else' }]);

    // Iteration 2 is decided only on a card of its own.
    await p.click('[ Close ]');
    await p.gone('STALE');
    p.key('enter');
    await p.shows('Your decision · sign · iter 2');
    expect(decided(e, run)).toHaveLength(1);
    await p.pick('y');
    p.press('y');
    await quiet();
    expect(decided(e, run)).toHaveLength(1);
    p.go();
    await ended(e, run);
    expect(decided(e, run).map((x) => [x.iter, x.choice])).toEqual([[1, 'rejected'], [2, 'approved']]);
  }, 120_000);

  it('ux3a.3 · Esc goes from the confirm to the card to the graph, Cancel closes, and nothing of the card stays; in pixels the images come back', async () => {
    const e = makeEnv('ux3a-esc', review);
    const run = 'esc';
    await atGate(e, run, 'sign');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    await p.shows('d decide sign');
    const graph = p.text();
    const same = () => waitFor('the graph as it was', () => p.text() === graph, 10_000, 150).catch(() => expect(p.text()).toBe(graph));
    p.key('enter');
    await p.shows(CARD);
    await p.pick('u');
    p.go();
    await p.shows('[ Confirm: Publish ]');
    expect(p.text()).toContain('Publish it?');
    p.key('esc');
    await p.shows(CARD);
    p.key('esc');
    await same();
    await apart();
    await p.click('◇ sign');
    await p.shows(CARD);
    await p.click('[ Cancel ]');
    await p.gone(CARD);
    p.key('esc'); // the click picked the step, and with it its routes: back to following
    await same();

    const log = path.join(e.dir, 'pixels.log');
    const x = open(e, ['canvas', '--run', run], { env: { REX_WF_PIXELS: '1' }, wrap: (argv) => recorded(log, argv) });
    const images = () => placed(fs.readFileSync(log, 'latin1'));
    await x.shows('◆ your call');
    await x.shows('d decide sign');
    await waitFor('images', () => images().length > 0);
    await apart(); // all of the first frame is in the log
    const before = images();
    const text = x.text();
    expect(text).not.toMatch(/[╭╮╰╯╱╲║═]/);
    x.key('enter');
    await x.shows(CARD);
    await waitFor('no image under the card', () => images().length === 0);
    x.key('esc');
    await waitFor('the same images again', () => images().join() === before.join(), 10_000, 150).catch(() => expect(images()).toEqual(before));
    await waitFor('the graph as it was', () => x.text() === text, 10_000, 150).catch(() => expect(x.text()).toBe(text));
    expect(decided(e, run)).toEqual([]);
  }, 120_000);

  it.each([true, false])('ux3a.4 · evidence opens by click, and the card is as it was after it (in a Rex pane: %s)', async (inRex) => {
    const e = makeEnv('ux3a-read', review);
    const run = 'read';
    await atGate(e, run, 'sign');
    const p = open(e, ['canvas', '--run', run], inRex ? {} : { wrap: (argv) => ['/usr/bin/env', '-u', 'REX_BLOCK', ...argv] });
    await p.shows('◆ your call');
    p.key('enter');
    await p.shows(CARD);
    await p.pick('n');
    p.go();
    await p.shows('Feedback for Reject (optional)');
    p.type('half a thought');
    await p.shows('half a thought');
    await p.click('[ check log ]');
    if (inRex) {
      const pager = await waitFor('floating pager', () => p.blocks().find((b) => b !== p.b), 10_000);
      await waitFor('the file in it', () => p.text(pager).includes('EVIDENCE of the check'), 10_000);
      p.type('q', pager);
      await waitFor('pager closed', () => p.blocks().length === 1, 10_000);
    } else {
      await p.shows('EVIDENCE of the check');
      expect(p.text()).toContain('▸ shell.log');
      expect(p.text()).not.toContain('Feedback for Reject');
      expect(p.blocks()).toEqual([p.b]);
      p.key('esc');
    }
    await p.shows('Feedback for Reject (optional)');
    expect(p.text()).toContain('half a thought');
    expect(p.text()).not.toContain('EVIDENCE');
    expect(decided(e, run)).toEqual([]);
    p.type('\x13');
    await waitFor('decided', () => decided(e, run).length === 1, 10_000);
    expect(decided(e, run)).toMatchObject([{ choice: 'rejected', note: 'half a thought' }]);
  }, 120_000);

  it('ux3a.5 · feedback of several lines, typed and pasted, is what the run gets', async () => {
    const e = makeEnv('ux3a-feedback', review);
    const run = 'feedback';
    await atGate(e, run, 'sign');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    p.key('enter');
    await p.shows(CARD);
    await p.click('[ 2 Reject (n) ]');
    await p.shows('Enter · Write feedback');
    await p.click('[ 2 Reject (n) ]');
    await sleep(1000);
    expect(p.text()).not.toContain('Feedback for');
    await p.click('[ Enter · Write feedback ]');
    await p.shows('Feedback for Reject (optional)');
    for (const c of '1. yes') p.type(c);
    p.key('enter');
    p.type('\x1b[200~second line\r\n- third: y\x1b[201~');
    await p.shows('- third: y');
    p.key('enter');
    p.type('last');
    await p.shows('last');
    expect(decided(e, run)).toEqual([]);
    await p.click('[ Send: Reject ]');
    await waitFor('decided', () => decided(e, run).length === 1, 10_000);
    const note = '1. yes\nsecond line\n- third: y\nlast';
    expect(decided(e, run)[0]).toMatchObject({ iter: 1, choice: 'rejected', note });
    const feedback = path.join(runDir(e, run), 'nodes', 'sign', 'iter-1', 'feedback.md');
    await waitFor('feedback.md, which is written after the log', () => fs.existsSync(feedback), 10_000);
    expect(fs.readFileSync(feedback, 'utf8')).toContain(`\n${note}\n`);
  }, 120_000);

  it('ux3a.6 · a landing takes two steps, and lands the commit that the card shows', async () => {
    const { e, run, head, base } = await landing('ux3a-land', 'test -f greet.txt');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    p.key('enter');
    await p.shows('Your decision · land_gate · iter 1');
    await p.pick('y');
    p.go();
    await p.shows(`Confirm ${head.slice(0, 10)} · tests passed`);
    expect(p.text()).toContain(head);
    expect(p.text()).toContain('Land changes onto main?');
    expect(p.text()).toContain('2 commits over main');
    await quiet();
    expect(decided(e, run)).toEqual([]);
    expect(git(e, 'rev-parse', 'main')).toBe(base);
    p.press('y');
    await ended(e, run);
    expect(decided(e, run)).toMatchObject([{ choice: 'approved', approved_sha: head, confirmed: true }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
  }, 120_000);

  it('ux3a.6 · a landing is refused when the integration branch moves while the confirm shows, and the card says why', async () => {
    const { e, run, branch, head, base } = await landing('ux3a-moved', 'test -f greet.txt');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    p.key('enter');
    await p.shows('Your decision · land_gate · iter 1');
    await p.pick('y');
    p.go();
    await p.shows(`Confirm ${head.slice(0, 10)}`);
    const moved = git(e, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'behind their back');
    git(e, 'update-ref', `refs/heads/${branch}`, moved);
    await apart();
    p.press('y');
    await p.shows('the integration branch moved since this gate opened');
    expect(p.text()).toContain('Your decision · land_gate · iter 1');
    await p.shows(`Integration: ${moved.slice(0, 10)}`); // the review file of the new commit
    await apart();
    p.go();
    await p.shows('was never tested');
    await quiet();
    expect(decided(e, run)).toEqual([]);
    expect(git(e, 'rev-parse', 'main')).toBe(base);
  }, 120_000);

  it('ux3a.7 · untested code lands only after A and then y, and the acknowledgment is recorded for that commit', async () => {
    const { e, run, head } = await landing('ux3a-untested', 'true');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call');
    p.key('enter');
    await p.shows('Your decision · land_gate · iter 1');
    await p.pick('y');
    p.go();
    await p.shows(`Confirm ${head.slice(0, 10)} · tests SKIPPED`);
    expect(p.text()).toContain(`[ ] Land untested code at ${head.slice(0, 10)}`);
    await apart();
    p.press('y');
    await p.shows('No tests ran at this commit: press A to accept that, then y');
    p.press('A');
    await p.shows('[x] Land untested code');
    await quiet();
    expect(events(e, run).filter((x) => x.t === 'gate_decided' || x.t === 'override')).toEqual([]);
    p.press('y');
    await ended(e, run);
    expect(decided(e, run)).toMatchObject([{ choice: 'approved', approved_sha: head, confirmed: true, overrides: [{ kind: 'untested_ack', node: 'land_gate', sha: head }] }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
  }, 120_000);

  it('ux3a.7 · keys held down, however slowly they repeat, take one step each; let go and pressed at once, they take the next', async () => {
    const { e, run, head } = await landing('ux3a-held', 'true');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('d decide land_gate');
    const hold = async (key: string) => {
      p.press(key, 'press');
      await sleep(1200); // a long delay before the first repeat
      for (let i = 0; i < 8; i++) p.press(key, 'repeat');
    };
    await hold('y');
    await p.shows('Enter · Approve');
    expect(p.text()).toContain('Your decision · land_gate · iter 1');
    p.press('y', 'release');
    await hold('space');
    await p.shows('[ ] Land untested code');
    p.press('space', 'release');
    await hold('y');
    await p.shows('No tests ran at this commit');
    p.press('y', 'release');
    await hold('A');
    p.press('A', 'release');
    expect(p.text()).toContain('[x] Land untested code');
    await quiet();
    expect(decided(e, run)).toEqual([]);
    p.press('y');
    await ended(e, run);
    expect(decided(e, run)).toMatchObject([{ choice: 'approved', approved_sha: head, confirmed: true }]);
  }, 120_000);

  it('ux3a.8 · the gate of the demo is decided with the mouse alone', async () => {
    const e = makeEnv('ux3a-demo', review);
    const p = open(e, ['demo', '--fast'], { size: { columns: 100, rows: 28 } });
    await p.shows('Test failed');
    p.press('r');
    await p.shows('Retry the command');
    p.press('1');
    await p.shows('Review · Enter to decide');
    await p.click('Review diff');
    await p.shows('Your decision · Review diff · iter 1');
    await p.click('[ 1 Approve (y) ]');
    await p.shows('Enter · Approve');
    await p.click('[ Enter · Approve ]');
    await p.shows(/Confirm [0-9a-f]{10} · tests passed/);
    await p.click('[ Back ]');
    await p.shows('Your decision · Review diff · iter 1');
    await p.click('[ Enter · Approve ]');
    await p.shows(/Confirm [0-9a-f]{10} · tests passed/);
    expect(p.text()).not.toContain('ended (');
    await p.click('[ Confirm: Approve ]');
    await p.shows('ended (completed');
    await p.gone('[ Confirm');
  }, 60_000);

  it('ux3a.9 · in a pane of 40x12 a landing can be read and confirmed, and every control is within reach', async () => {
    const { e, run, head } = await landing('ux3a-small', 'test -f greet.txt');
    const p = open(e, ['canvas', '--run', run, '--node', 'land_gate', '--iter', '1'], { size: { columns: 40, rows: 12 } });
    await p.shows('[ Cancel ]');
    /** Tab through one step; the way out always shows. */
    const reach = async (want: string[], out: string) => {
      const left = new Set(want);
      for (let i = 0; i < 12 && left.size; i++) {
        const t = p.text();
        for (const w of left) if (t.includes(w)) left.delete(w);
        expect(t).toContain(out);
        p.key('tab');
        await sleep(200);
      }
      expect([...left], p.text()).toEqual([]);
    };
    await reach(['land_gate · iter 1', '[ Review file ]', '[ Integration diff ]', '[ worker output ]', '[ test log ]', '[ 1 Approve', '[ 2 Reject'], '[ Cancel ]');
    expect(decided(e, run)).toEqual([]);
    await p.pick('y');
    p.go();
    await p.shows(`${head.slice(0, 10)} · `);
    await reach(['Land changes onto main?', `Commit    ${head.slice(0, 10)}`, '2 commits over main', 'Tests     ✓ passed', '[ Integration diff ]', '[ Confirm: Approve ]'], '[ Back ]');
    expect(p.text()).toContain(head.slice(0, 10)); // in the title, wherever the rest is scrolled
    expect(decided(e, run)).toEqual([]);
    await p.click('[ Confirm: Approve ]');
    await ended(e, run);
    expect(decided(e, run)).toMatchObject([{ choice: 'approved', approved_sha: head, confirmed: true }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
  }, 120_000);
});
