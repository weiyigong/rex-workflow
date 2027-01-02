/**
 * UX.7 acceptance on an isolated Rex 1.1 server that has the file viewer: files that are picked in the Inspector show
 * in one viewer beside the canvas, and a landing is decided in the Inspector. Real keys on a real pane; the viewer
 * says itself what it shows, and events.jsonl and Git what was decided.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/schema/events.ts';
import { BIN, type Env, SERVER, cli, events, git, isolatedServerOk, makeEnv, status, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const wrong: unknown[] = [];
  // One that fails keeps none of the others from their work.
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch (e) {
      wrong.push(e);
    }
  }
  if (wrong.length) throw new AggregateError(wrong, `cleaning up: ${wrong.map(String).join('; ')}`);
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Longer than a double click: what comes next is meant. */
const apart = () => sleep(700);
/** Long enough for a decision that must not come. */
const quiet = () => sleep(1500);

type Pane = ReturnType<typeof open>;

/** All that a canvas here is told by its environment. */
const PASSED = ['PATH', 'HOME', 'SHELL', 'TERM', 'USER', 'LANG', 'REX_SERVER', 'REX_WF_REX_SERVER', 'REX_WF_STATE_DIR', 'REX_WF_WORKTREES', 'REX_WF_TICK_MS', 'REX_WF_IDLE_EXIT_MS', 'REX_WF_FAKE_AGENT', 'FAKE_LOG', 'FAKE_PLAN'];

/** `rex-wf <args>` in a session of its own. `wrap` makes the command that runs it. */
function open(e: Env, args: string[], o: { size?: { columns: number; rows: number }; wrap?: (argv: string[]) => string[]; env?: Record<string, string> } = {}) {
  const env = { ...Object.fromEntries(PASSED.flatMap((k) => (e.env[k] === undefined ? [] : [[k, e.env[k]]]))), ...o.env };
  const size = o.size ?? { columns: 140, rows: 40 };
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label: `ux7 ${path.basename(e.dir)}`,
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
  const mouse = (action: 'press' | 'release' | 'motion', x: number, y: number) =>
    void rex(['api', 'call', '-s', s, 'block.event', '-'], JSON.stringify({ session_id: s, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x, y } } }));
  return {
    s, b, text, find,
    shows: (what: string | RegExp) => until(`${what} on screen`, () => (typeof what === 'string' ? text().includes(what) : what.test(text()))),
    gone: (what: string) => until(`${what} off the screen`, () => !text().includes(what)),
    type: (t: string, block = b) => rex(['send', '-s', block, '-b', block, t]),
    key: (k: string) => rex(['send-key', '-s', b, '-b', b, k]),
    /** A letter or digit pressed and let go. `action`: only that part of it. */
    press: (c: string, action?: 'press' | 'repeat' | 'release') => rex(['send-key', '-s', b, '-b', b, ...(action ? ['--action', action] : []), /[A-Z]/.test(c) ? `shift+${c.toLowerCase()}` : c]),
    click: async (what: string) => {
      await apart(); // never a double click with the one before, nor the first moment of a card
      const { x, y } = find(what);
      mouse('press', x, y);
      mouse('release', x, y);
    },
    mouse,
    /** Whole clicks on these, `ms` apart, where they are now. */
    clicks: async (whats: string[], ms: number) => {
      await apart();
      const spots = whats.map(find);
      for (const [i, { x, y }] of spots.entries()) {
        if (i) await sleep(ms);
        mouse('press', x, y);
        mouse('release', x, y);
      }
    },
    resize: (columns: number, rows: number) => void (Object.assign(size, { columns, rows }), rex(['api', 'call', '-s', s, 'com.superlogical.terminal.resize', '-'], JSON.stringify({ session_id: s, block_id: b, args: { columns, rows } }))),
    blocks: () => (JSON.parse(rex(['api', 'call', '-s', s, 'session.list_blocks', '-'], JSON.stringify({ session_id: s }))) as { blocks: { block_id: string }[] }).blocks.map((x) => x.block_id),
  };
}

const VIEWER = 'com.superlogical.viewer.file';
/** The viewers in the session of `p`, and what one shows. */
const viewers = (p: Pane): string[] =>
  (JSON.parse(rex(['api', 'call', '-s', p.s, 'session.list_blocks', '-'], JSON.stringify({ session_id: p.s }))) as { blocks: { block_id: string }[] }).blocks
    .filter((x) => JSON.stringify(x).includes(VIEWER)).map((x) => x.block_id);
/** The one viewer, drawn as in an app: it draws nothing before a client says how large it is. Tall, so that all of a file is in it. */
const viewerOf = async (p: Pane): Promise<string> => {
  await waitFor('a viewer', () => viewers(p).length === 1, 15_000, 150);
  const [v] = viewers(p) as [string];
  rex(['block', 'call', '-s', v, '-b', v, 'resize', '{"columns":100,"rows":120}']);
  return v;
};
const shown = (v: string): string => (JSON.parse(rex(['block', 'call', '-s', v, '-b', v, 'format', '{"trim":true}'])) as { content: string }).content;
const shows = (v: string, what: string | RegExp, ms = 15_000) =>
  waitFor(`${what} in the viewer`, () => (typeof what === 'string' ? shown(v).includes(what) : what.test(shown(v))), ms, 150).catch((err: Error) => {
    throw new Error(`${err.message}\n${shown(v)}`);
  });
/** The block that has the focus in the session of `p`. */
const focus = (p: Pane): string => {
  const v = JSON.parse(rex(['api', 'call', '-s', p.s, 'session.view', '-'], JSON.stringify({ session_id: p.s }))) as { active_window_id: string; windows: { window_id: string; focused_block_id: string }[] };
  return (v.windows.find((w) => w.window_id === v.active_window_id) ?? v.windows[0]!).focused_block_id;
};
/** What the Inspector says, in one line. */
const inspector = (p: Pane): string => p.text().split('\n').slice(2, -2).map((l) => l.slice(l.lastIndexOf('│ ') + 2).trim()).join(' ').replace(/\s+/g, ' ');
const step = async (e: Env, run: string, id: string, state: string) =>
  waitFor(`${id} ${state}`, async () => (await status(e, run)).nodes.some((n) => n.id === id && n.status === state), 60_000);
type Decided = Extract<RunEvent, { t: 'gate_decided' }>;
const decided = (e: Env, run: string) => events(e, run).filter((x): x is Decided => x.t === 'gate_decided');

/** What the worker writes, and nothing else that a viewer shows here. */
const OUTPUT = 'What the worker says of itself';

/** A solo run whose tests write a line every 0.4 s, for `lines` of them. */
async function start(name: string, lines: number) {
  const e = makeEnv(name, template('solo'), { worker: { delay: 0.2, edit: 'greet.txt', output: `# Done\n\n${OUTPUT}\n\n## Handoff\n\nNothing.\n` } });
  cleanups.push(() => teardown(e, name)); // also if the run does not start
  const r = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', name, '--param', `test_cmd=for i in $(seq 1 ${lines}); do echo "line $i of the tests"; sleep 0.4; done; test -f greet.txt`]);
  expect(r.code, r.stderr).toBe(0);
  return { e, run: name };
}

describe.skipIf(!ok)('UX.7 acceptance (isolated Rex with its file viewer)', () => {
  it('ux7.1 · picked files share one viewer, which never takes the focus, follows a log that grows, and stays closed once closed', async () => {
    const { e, run } = await start('ux7-files', 90);
    const p = open(e, ['canvas', '--run', run]);
    await step(e, run, 'test', 'working');
    await p.shows(/test +working/);
    expect(viewers(p)).toEqual([]);

    // The log of the step that is at work: Tab goes into the Inspector, Enter opens the file.
    p.key('tab');
    await p.shows(/❯ shell\.log +writing/);
    expect(viewers(p)).toEqual([]);
    p.key('enter');
    const v = await viewerOf(p);
    expect(focus(p)).toBe(p.b);
    await shows(v, /line \d+ of the tests/);
    const last = () => Number([...shown(v).matchAll(/line (\d+) of the tests/g)].at(-1)?.[1] ?? 0);
    const before = last();
    await waitFor('the log goes on in the viewer', () => last() >= before + 5, 15_000, 200);

    // Going through the graph changes nothing in it; the next pick shows there.
    p.key('esc');
    for (const k of ['left', 'left', 'right', 'left']) p.key(k);
    await p.shows(/worker +✓ done/);
    expect(shown(v)).toContain('of the tests');
    p.key('tab');
    await p.shows('❯ output.md');
    p.key('down');
    await p.shows(/❯ diff\.patch +\+\d+ −\d+/);
    p.key('enter');
    /** Only this one of the three files is on screen, in the same viewer, with the keyboard in the canvas and nothing decided. */
    const only = async (what: 'log' | 'output' | 'diff') => {
      const has = { log: /line \d+ of the tests/, output: OUTPUT, diff: 'greet.txt' };
      await shows(v, has[what]);
      const now = shown(v);
      expect(Object.entries(has).filter(([, x]) => (typeof x === 'string' ? now.includes(x) : x.test(now))).map(([k]) => k)).toEqual([what]);
      expect([viewers(p), focus(p), decided(e, run)]).toEqual([[v], p.b, []]);
    };
    await only('diff');

    // Fast picks: the last one stays. It is never the one that was there before them.
    for (const last of ['output', 'diff'] as const) {
      const there = last === 'output' ? 'up' : 'down';
      const back = last === 'output' ? 'down' : 'up';
      for (const k of [there, 'enter', back, 'enter', there, 'enter', back, 'enter', there, 'enter']) p.key(k);
      await only(last);
      await sleep(2000);
      await only(last); // and no slow answer brings back another
    }

    // Another size and another place are nothing to it.
    p.resize(84, 40);
    await p.gone('Routes');
    rex(['block', 'move', '-s', p.s, v, 'below', p.b]);
    p.resize(140, 40);
    await p.shows('❯ diff.patch'); // the keyboard is back where it was
    p.key('esc');
    await p.gone('❯');
    p.key('v'); // the step in use, worker, whose files it shows from the first
    await only('output');

    // Closed by the user, while the log is on screen and goes on.
    p.key('right');
    p.key('right');
    await p.shows(/test +(working|✓ done)/);
    p.key('v');
    await only('log');
    rex(['block', 'close', '-s', p.s, v]);
    await sleep(4000);
    expect(viewers(p)).toEqual([]);
    p.key('v');
    const again = await viewerOf(p);
    expect(again).not.toBe(v);
    await shows(again, /line \d+ of the tests/);
  }, 120_000);

  it('ux7.2 · a landing is decided in the Inspector, with its evidence beside it, in two steps', async () => {
    const { e, run } = await start('ux7-land', 3);
    const p = open(e, ['canvas', '--run', run], { size: { columns: 100, rows: 30 } });
    await step(e, run, 'land_gate', 'waiting on you');
    const head = git(e, 'rev-parse', `wf/${run}/integration`);
    const base = git(e, 'rev-parse', 'main');
    await p.shows('d to choose');
    expect(p.text()).not.toContain('❯');

    p.press('d');
    await p.shows('❯ Choose an option');
    expect(p.text()).toContain('◇ your decision');
    expect(p.text()).not.toContain('Your decision · land_gate'); // no card over the graph
    p.press('v');
    const v = await viewerOf(p);
    await shows(v, 'Integration');
    expect([focus(p), decided(e, run)]).toEqual([p.b, []]);

    // Each file of the evidence, in the same viewer.
    const has = { 'gate.md': 'Integration', 'output.md': OUTPUT, 'integration.diff': '+++ b/greet.txt', 'shell.log': 'line 3 of the tests' };
    for (const file of ['output.md', 'integration.diff', 'shell.log', 'gate.md', 'integration.diff'] as const) {
      await p.click(file);
      await shows(v, has[file]);
      const others = Object.entries(has).filter(([f]) => f !== file && f !== 'gate.md').map(([, x]) => x);
      for (const x of others) expect(shown(v), `${file} is there, not ${x}`).not.toContain(x);
      expect([viewers(p), focus(p), decided(e, run)]).toEqual([[v], p.b, []]);
    }

    p.press('y');
    await p.shows(/Enter · \S/);
    expect(p.text()).not.toContain('step 2 of 2');
    p.key('enter');
    await p.shows('step 2 of 2');
    const said = inspector(p);
    for (const s of ['Land changes onto main?', 'Branch main', `Commit ${head.slice(0, 10)}`, 'Tests ✓ passed']) expect(said).toContain(s);
    expect(said.replace(/ /g, '')).toContain(head);
    await quiet();
    expect(decided(e, run)).toEqual([]);
    p.key('esc');
    await p.shows(/Enter · \S/); // still selected
    expect(git(e, 'rev-parse', 'main')).toBe(base);
    await sleep(2100);
    p.key('enter');
    await p.shows('step 2 of 2');
    await sleep(2100);
    p.press('y');
    await waitFor('run ended', () => events(e, run).some((x) => x.t === 'run_ended'), 60_000);
    expect(decided(e, run)).toMatchObject([{ choice: 'approved', approved_sha: head, confirmed: true }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
  }, 120_000);

  it('ux7.3 · a file that Rex cannot read is named with the one that stays, in the Inspector and under the graph', async () => {
    const { e, run } = await start('ux7-refused', 2);
    const p = open(e, ['canvas', '--run', run]);
    await step(e, run, 'land_gate', 'waiting on you');
    await p.shows('d to choose');
    p.press('d');
    await p.shows('❯ Choose an option');
    p.press('v');
    const v = await viewerOf(p);
    await shows(v, 'Integration');
    const log = path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', 'test', 'iter-1', 'shell.log');
    fs.chmodSync(log, 0);
    cleanups.push(() => fs.chmodSync(log, 0o600));
    await p.click('shell.log');
    await p.shows(/Cannot show shell\.log of land_gate · last opened: gate\.md of land_gate/);
    expect(inspector(p)).toContain('Cannot show shell.log of land_gate');
    expect(inspector(p)).toContain('Last opened from here: gate.md of land_gate');
    expect(shown(v)).toContain('Integration');
    expect([viewers(p), decided(e, run)]).toEqual([[v], []]);
  }, 120_000);

  it('ux7.4 · in the Inspector as on the card, no key, click or change of size that was meant for something else decides', async () => {
    const { e, run } = await start('ux7-guards', 2);
    await step(e, run, 'land_gate', 'waiting on you');
    const p = open(e, ['canvas', '--run', run, '--node', 'land_gate', '--iter', '1'], { size: { columns: 100, rows: 30 } });
    await p.shows('◇ your decision');
    const none = async (what: string) => {
      await quiet();
      expect(decided(e, run), what).toEqual([]);
    };

    // It opened by itself: the first key counts for nothing, also after the pane went over to the card and back.
    p.resize(99, 30);
    await p.shows('Your decision · land_gate');
    p.key('enter');
    await none('the first key, on the card');
    p.resize(100, 30);
    await p.gone('Your decision · land_gate');
    p.key('enter');
    await none('the first key, in the Inspector');
    expect(p.text()).not.toContain('step 2 of 2');

    // Each press takes its one step: nothing is selected, it is, what goes on is asked for twice, and then it goes on.
    expect(p.text()).toContain('❯ Choose an option');
    expect(p.text()).not.toMatch(/Enter · \S/);
    for (let i = 0; i < 2; i++) {
      p.press('y');
      await p.shows(/Enter · \S/);
      await none('a choice that is selected');
      expect(p.text()).not.toContain('❯ Choose an option');
      expect(p.text()).not.toContain('step 2 of 2');
    }
    await sleep(2100);
    p.key('enter');
    await p.shows('Press Enter again to continue');
    await none('the first key that would go on');
    expect(p.text()).toMatch(/Enter · \S/);
    expect(p.text()).not.toContain('step 2 of 2');
    await sleep(2100);
    p.key('enter');
    await p.shows('step 2 of 2');
    await none('the step that asks to confirm');
    // A press on the choice that is dragged away.
    await sleep(2100);
    const at = p.find('y land');
    p.mouse('press', at.x, at.y);
    p.mouse('motion', at.x, at.y - 3);
    p.mouse('release', at.x, at.y - 3);
    await none('a press on the last key that was dragged away');
    p.mouse('press', at.x, at.y);
    p.resize(99, 30);
    p.resize(100, 30);
    await p.shows('y land');
    p.mouse('release', at.x, at.y);
    await none('a press from before the size changed');

    // One step back at a time, and out.
    p.key('esc');
    await p.gone('step 2 of 2');
    await p.shows('◇ your decision');
    p.key('esc');
    await p.gone('❯');
    await none('going back');
    expect(git(e, 'rev-parse', 'main')).not.toBe(git(e, 'rev-parse', `wf/${run}/integration`));
  }, 120_000);

  it('ux7.5 · a link out of the run that takes the place of the open log is not followed, and what was read stays', async () => {
    const { e, run } = await start('ux7-link', 90);
    const p = open(e, ['canvas', '--run', run]);
    await step(e, run, 'test', 'working');
    await p.shows(/test +working/);
    p.key('tab');
    await p.shows(/❯ shell\.log +writing/);
    p.key('enter');
    const v = await viewerOf(p);
    await shows(v, /line \d+ of the tests/);
    const log = path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', 'test', 'iter-1', 'shell.log');
    const secret = path.join(e.dir, 'outside.txt');
    fs.writeFileSync(secret, 'NOT OF THIS RUN\n');
    // In one step, as a command of the workflow could do it: the shell goes on writing into the old file.
    fs.renameSync(log, `${log}.old`);
    fs.symlinkSync(secret, log);
    await p.shows('Cannot show shell.log of test again · the viewer keeps what it read before · outside the run: not opened');
    for (let i = 0; i < 12; i++) {
      expect(shown(v)).not.toContain('NOT OF THIS RUN');
      expect(shown(v)).toMatch(/line \d+ of the tests/);
      await sleep(300);
    }
    expect(inspector(p)).toContain('Cannot show shell.log of test again: outside the run: not opened');
    // Back in its place, it is followed again.
    const last = () => Number([...shown(v).matchAll(/line (\d+) of the tests/g)].at(-1)?.[1] ?? 0);
    const before = last();
    fs.unlinkSync(log);
    fs.renameSync(`${log}.old`, log);
    await waitFor('the log goes on in the viewer', () => last() >= before + 5, 15_000, 200);
    await p.gone('Cannot show');
    expect([viewers(p), focus(p), decided(e, run)]).toEqual([[v], p.b, []]);
  }, 120_000);

  it('ux7.6 · in a decision two files that are clicked fast are both asked for, and one that is missing or leads out is told in both places', async () => {
    const { e, run } = await start('ux7-picks', 3);
    await step(e, run, 'land_gate', 'waiting on you');
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('d to choose');
    p.press('d');
    await p.shows('❯ Choose an option');
    p.press('v');
    const v = await viewerOf(p);
    await shows(v, 'Integration');
    const has = { 'output.md': OUTPUT, 'shell.log': 'line 3 of the tests' };
    for (const two of [['output.md', 'shell.log'], ['shell.log', 'output.md']] as const) {
      await p.clicks([...two], 0);
      await shows(v, has[two[1]]);
      await sleep(1000);
      expect(shown(v)).toContain(has[two[1]]);
      expect([viewers(p), focus(p), decided(e, run)]).toEqual([[v], p.b, []]);
    }

    // output.md is there now. The first file of the decision cannot be read in the second step either.
    const gate = path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', 'land_gate', 'iter-1', 'gate.md');
    const secret = path.join(e.dir, 'outside.txt');
    fs.writeFileSync(secret, 'NOT OF THIS RUN\n');
    p.press('y');
    await p.shows(/Enter · \S/);
    p.key('enter');
    await p.shows('step 2 of 2');
    fs.renameSync(gate, `${gate}.old`);
    cleanups.push(() => { fs.rmSync(gate, { force: true }); fs.renameSync(`${gate}.old`, gate); });
    for (const why of ['not there any more', 'outside the run: not opened']) {
      if (why.startsWith('outside')) fs.symlinkSync(secret, gate);
      // At once, and when the daemon has long told what it finds now.
      for (const ms of [0, 2500]) {
        await sleep(ms);
        p.press('v');
        await p.shows(`Cannot show gate.md of land_gate · last opened: output.md of land_gate · ${why}`);
        await sleep(2500); // and so it stays
        expect(p.text()).toContain(`Cannot show gate.md of land_gate · last opened: output.md of land_gate · ${why}`);
        const said = inspector(p);
        expect(said).toContain('step 2 of 2');
        expect(said).toContain(`Cannot show gate.md of land_gate: ${why}`);
        expect(said).toContain('Last opened from here: output.md of land_gate');
        expect(p.text().split('\n').at(-1)).toContain('y land');
        expect(shown(v)).toContain(OUTPUT);
        expect(shown(v)).not.toContain('+++ b/greet.txt');
      }
    }
    expect([viewers(p), focus(p), decided(e, run)]).toEqual([[v], p.b, []]);
  }, 120_000);
});
