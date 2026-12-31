/**
 * Live motion on the isolated Rex server: real runs, a real canvas pane, and every byte that the canvas wrote
 * (`script` keeps them). A braille glyph is the spinner, '●' in those bytes a hand-off on its way: at rest a
 * badge may show one too, so what a test looks at starts after the canvas has drawn itself, or tells them apart by
 * their cells (`handoffs`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { handoffs } from '../handoffs.ts';
import { BIN, type Env, SERVER, cli, daemonPid, ipc, isolatedServerOk, makeEnv, recorded, status, teardown, waitFor } from './harness.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SPINNER = /[⠁-⣿]/;
/** Longer than any one-shot: what still moves after it recurs. */
const settled = () => sleep(2500);

/** `rex-wf <args>` in a pane of its own. `since(mark)`: what it wrote after `mark()`. */
function open(e: Env, name: string, args: string[], extra: Record<string, string> = {}, columns = 140) {
  const log = path.join(e.dir, `${name}.bytes`);
  const env = { ...Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))), REX_WF_REDUCE_MOTION: '0', ...extra }; // whatever the user of this machine prefers
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label: `ux3b ${name}`,
    initial_windows: [{ window_label: 'canvas', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'canvas', options: {
      command: recorded(log, [BIN, ...args]), cwd: e.repo, env, size: { columns, rows: 40 }, exit: { on_completion: false },
    } } } }],
  }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  cleanups.push(() => {
    try {
      rex(['kill', r.session_id]);
    } catch {
      /* gone */
    }
  });
  const b = r.initial_windows[0]!.block_ids[0]!;
  const text = () => rex(['capture', '-s', b, '-b', b]);
  const bytes = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return {
    text,
    mark: () => bytes().length,
    since: (mark: number) => bytes().slice(mark),
    type: (t: string) => rex(['send', '-s', b, '-b', b, t]),
    shows: (what: string | RegExp) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? text().includes(what) : what.test(text())), 20_000, 150).catch((err: Error) => {
      throw new Error(`${err.message}\n${text()}`);
    }),
  };
}

const graphics = (bytes: string) => bytes.includes('\x1b_G');
/** Was an image put on the screen? Any canvas asks whether it could be (`a=q`). */
const image = (bytes: string) => /\x1b_G(?:[^;\x1b]*,)?a=[Tp]\b/.test(bytes);
const count = (bytes: string, what: RegExp | string) => bytes.split(what).length - 1;

/** A command that runs until the test lets it, then a gate that ends the run or sends it round again. */
const wf = {
  version: 1, name: 'wf',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'build', type: 'shell', cwd: 'repo', cmd: 'while [ ! -f "go-{{iter}}" ]; do sleep 0.1; done' },
    { id: 'sign', type: 'gate', choices: [{ id: 'approved', label: 'Approve', key: 'y' }, { id: 'again', label: 'Again', key: 'n' }] },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [
    { from: 'start.out', to: 'build' }, { from: 'build.ok', to: 'sign' }, { from: 'sign.approved', to: 'done' },
    { from: 'sign.again', to: 'build', loop: true, max_traversals: 3 },
  ],
};

async function running(name: string) {
  const e = makeEnv(name, wf);
  const r = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', name]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, name));
  const reaches = (node: string, state: string, iter = 1) =>
    waitFor(`${node} ${state} iter ${iter}`, async () => (await status(e, name)).nodes.some((n) => n.id === node && n.iter === iter && n.status === state), 30_000);
  await reaches('build', 'working');
  return {
    e, reaches,
    go: (iter: number) => fs.writeFileSync(path.join(e.repo, `go-${iter}`), ''),
    decide: (iter: number, choice: string) => expect(ipc(e, 'gate_decide', { run_id: name, node: 'sign', iter, choice, note: null, confirm_sha: null })).toEqual({ ok: true }),
  };
}
const deliveries = (s: RunSnapshot) => s.transitions!.map((t) => [t.sequence, t.edgeId, t.fromIteration, t.kind]);

describe.skipIf(!isolatedServerOk())('Live motion (isolated Rex)', { timeout: 150_000 }, () => {
  it.each(['0', '1'])('spins while a step runs, sends no image for it, shows each hand-off, and writes nothing at rest (REX_WF_PIXELS=%s)', async (pixels) => {
    const run = `motion-${pixels}`;
    const r = await running(run);
    const p = open(r.e, 'canvas', ['canvas', '--run', run], { REX_WF_PIXELS: pixels });
    await p.shows(SPINNER);
    await settled();
    expect(image(p.since(0))).toBe(pixels === '1');
    let from = p.mark();
    await sleep(3000);
    const moving = p.since(from);
    expect(count(moving, SPINNER)).toBeGreaterThanOrEqual(12);
    expect(count(moving, SPINNER)).toBeLessThanOrEqual(27); // 8 a second, and some room
    expect(moving).toContain('•'); // start -> build feeds it
    expect(moving).not.toContain('●'); // and was handed over before this canvas looked
    expect(graphics(moving)).toBe(false);

    from = p.mark();
    r.go(1);
    await r.reaches('sign', 'waiting on you');
    await settled();
    expect(p.since(from)).toContain('●');
    from = p.mark();
    await sleep(3000);
    expect(p.since(from)).toBe('');

    r.decide(1, 'again');
    await r.reaches('build', 'working', 2);
    await settled();
    expect(count(p.since(from), '●')).toBeGreaterThanOrEqual(3); // back along the loop
    r.go(2);
    await r.reaches('sign', 'waiting on you', 2);
    r.decide(2, 'approved');
    await p.shows('ended (completed)');
    await settled();
    from = p.mark();
    await sleep(3000);
    expect(p.since(from)).toBe('');
  });

  it('stands still without focus and with REX_WF_REDUCE_MOTION=1, the time apart', async () => {
    const r = await running('still');
    const calm = open(r.e, 'calm', ['canvas', '--run', 'still'], { REX_WF_REDUCE_MOTION: '1' });
    const p = open(r.e, 'canvas', ['canvas', '--run', 'still']);
    await calm.shows(/● .*\d+s/);
    await p.shows(SPINNER);
    p.type('\x1b[O'); // what a terminal reports when it loses focus
    await sleep(500);
    let from = p.mark();
    await sleep(2000);
    expect(p.since(from)).not.toMatch(SPINNER);
    expect(p.since(from)).not.toContain('•');
    p.type('\x1b[I');
    await sleep(500);
    from = p.mark();
    await sleep(1500);
    expect(p.since(from)).toMatch(SPINNER);
    r.go(1);
    await calm.shows('◆ your call');
    await settled();
    expect(calm.since(0)).not.toMatch(SPINNER);
    expect(calm.since(0)).not.toContain('•');
  });

  it('numbers a delivery once for all: a restarted daemon and a canvas that connects again play nothing twice', async () => {
    const r = await running('again');
    r.go(1);
    await r.reaches('sign', 'waiting on you');
    r.decide(1, 'again');
    await r.reaches('build', 'working', 2);
    const before = await status(r.e, 'again');
    expect(deliveries(before)).toEqual([
      [1, 'start.out->build', 1, 'forward'], [2, 'build.ok->sign', 1, 'forward'], [3, 'sign.again->build', 1, 'loop'],
    ]);
    expect(before.nodes.find((n) => n.id === 'build')!.arrivals).toMatchObject([{ edgeId: 'sign.again->build', fromIteration: 1, kind: 'loop' }]);

    const p = open(r.e, 'canvas', ['canvas', '--run', 'again']);
    await p.shows(SPINNER);
    await settled();
    const from = p.mark();
    const old = daemonPid(r.e)!;
    process.kill(old, 'SIGTERM');
    await waitFor('another daemon', () => {
      const pid = daemonPid(r.e);
      return pid && pid !== old;
    }, 30_000);
    await sleep(6000); // the canvas looks every five seconds
    expect(deliveries(await status(r.e, 'again'))).toEqual(deliveries(before));
    const again = p.since(from);
    expect(again).toMatch(/○ offline[^]*● live[^]*[⠁-⣿]/); // it was cut off, is connected again, and the card is at work again
    expect(handoffs(again)).toEqual([]); // only the card, whose spinner stood still meanwhile, has a dot
    const mark = p.mark();
    r.go(2);
    await r.reaches('sign', 'waiting on you', 2);
    await settled();
    expect(handoffs(p.since(mark), p.since(from))).not.toEqual([]); // it listens to the new daemon
  });

  it('a land card names what led to it: after a retest the passed test, not the gate that asked for it', async () => {
    const run = 'retest';
    const e = makeEnv(run, generateWorkflow('gated'), {
      planner: { files: { 'brief.md': 'b', 'subtasks/coder_1.md': '1', 'subtasks/coder_2.md': '2' } },
      coder_1: { edit: 'a1.txt' }, coder_2: { edit: 'a2.txt' }, reviewer: { verdict: 'pass' },
    });
    const r = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', run, '--param', 'test_cmd=test -f "$REX_WF_RUN_REPO/../ready"']);
    expect(r.code, r.stderr).toBe(0);
    cleanups.push(() => teardown(e, run));
    const at = (gate: string) => waitFor(gate, async () => (await status(e, run)).nodes.find((n) => n.id === gate && n.status === 'waiting on you'), 60_000);
    const choose = (node: string, choice: string) => expect(ipc(e, 'gate_decide', { run_id: run, node, iter: 1, choice, note: null, confirm_sha: null })).toEqual({ ok: true });
    await at('plan_gate');
    choose('plan_gate', 'approve');
    await at('test_gate');
    fs.writeFileSync(path.join(e.dir, 'ready'), '');
    choose('test_gate', 'retest');
    const land = await at('land_gate');
    expect(land.arrivals).toMatchObject([{ edgeId: 'test.ok->land_gate', fromIteration: 2, kind: 'forward' }]);
    const reviewer = (await status(e, run)).nodes.find((n) => n.id === 'reviewer')!;
    expect(reviewer.arrivals![0]!.via!.map((a) => a.edgeId).sort()).toEqual(['coder_1.done->join_coders', 'coder_2.done->join_coders']);

    const p = open(e, 'canvas', ['canvas', '--run', run, '--node', 'land_gate', '--iter', '1'], {}, 95); // the card, not the Inspector
    await p.shows('Your decision · ');
    const card = p.text();
    expect(card).toMatch(/\[ .*log · iter 2 \]/); // configured in the workflow
    expect(card).not.toMatch(/\[ .*feedback.* \]/i);
  });

  it('the demo hands over for real', async () => {
    const e = makeEnv('demo-motion', {});
    const p = open(e, 'demo', ['demo']);
    await p.shows(SPINNER);
    const from = p.mark();
    await p.shows('Test failed');
    await settled();
    expect(count(p.since(from), '●')).toBeGreaterThanOrEqual(3);
    const rest = p.mark();
    await sleep(2000);
    expect(p.since(rest)).toBe('');
  });
});
