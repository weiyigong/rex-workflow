/**
 * UX.4b on a real Rex: a person decides inside a block, with the keys of an attached app (`client.key`), and
 * works from the Home block. What counts is what the daemon recorded (events.jsonl, Git) and what Rex wrote
 * to disk. The last test uses the shared server, which has no plugin.
 *   sh test/e2e/run-project-cases.sh test/e2e/ux4b.test.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { COLS, type Listed, blockServer } from './blockServer.ts';
import { BIN, type Env, SERVER, cli, daemonPid, events, git, ipc, isolatedServerOk, makeEnv, status, stopDaemon, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Longer than a double click. */
const apart = () => sleep(700);
const ROWS = 30;
const r = blockServer('ux4b', ok, ROWS);
const { base, at, address, env, rex, api, call, list, text, type, click, configure, plugin, blocksOf, focusedBlock, newBlock, go, lineOf } = r;

/** A gate that goes round, finishes, or asks to confirm. */
const review = {
  version: 1, name: 'review',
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
    { from: 'sign.rejected', to: 'check', loop: true, max_traversals: 9 },
  ],
};

/** A key, and what happens to it: pressed and let go, unless it says otherwise. `wait` in ms. */
type Press = { key: string; text?: string; shift?: boolean; action?: 'press' | 'repeat' | 'release' } | { wait: number };
const letter = (c: string): Press => ({ key: `key_${c.toLowerCase()}`, text: c, ...(c !== c.toLowerCase() ? { shift: true } : {}) });
const ENTER: Press = { key: 'enter' };
const ESC: Press = { key: 'escape' };

const KEYS_LUA = `local a = rex.args
assert(rex.call("session.attach", { session_id = a.s }))
assert(rex.call("session.own_block", { session_id = a.s, block_ids = { a.b }, mode = "take" }))
rex.sleep(0.4)
local function send(key, text, action, shift)
  assert(rex.call("client.key", { session_id = a.s, block_id = a.b, key = {
    action = action, key = key, text = text, mods = shift and "shift" or nil, consumed_mods = shift and "shift" or nil,
    unshifted_codepoint = (#key == 5) and string.byte(key:sub(5)) or 0 } }))
end
for word in a.keys:gmatch("%S+") do
  local key, text, shift, action = word:match("^([^,]*),([^,]*),([^,]*),([^,]*)$")
  if key == "wait" then rex.sleep(tonumber(text) / 1000)
  else
    send(key, text, action == "" and "press" or action, shift == "1")
    if action == "" then send(key, "", "release", shift == "1") end
    rex.sleep(0.12)
  end
end
`;
/** An app that only has the block, so that Rex says which keys work there. */
const OWN_LUA = KEYS_LUA.slice(0, KEYS_LUA.indexOf('rex.sleep(')) + 'rex.sleep(40)\n';
/** Down, without being let go, and what the terminal says while it stays so. */
const down = (c: string): Press => ({ ...letter(c), action: 'press' }) as Press;
const repeats = (c: string, n = 4): Press[] => Array.from({ length: n }, () => ({ ...letter(c), action: 'repeat' }) as Press);
const up = (c: string): Press => ({ ...letter(c), text: '', action: 'release' }) as Press;
/** As an app that is attached to the session and has the block: Rex sees the key first, with its bindings. */
async function press(block: string, session: string, ...keys: Press[]): Promise<void> {
  const words = keys.map((k) => ('wait' in k ? `wait,${k.wait},,` : `${k.key},${k.text ?? ''},${k.shift ? 1 : ''},${k.action ?? ''}`));
  await rex('do', at('keys.lua'), `s=${session}`, `b=${block}`, `keys=${words.join(' ')}`);
}

/** The turn of `sign` that waits now: no test counts on how many the ones before it took. */
const turn = async (): Promise<number> => (await waitFor('sign to wait', async () => (await status(e, 'signing')).nodes.find((n) => n.id === 'sign' && n.status === 'waiting on you'), 15_000)).iter;
const sessionOf = async (run: string): Promise<string> => (await status(e, run)).rex_session!;
const waiting = (run: string, gate: string, iter: number) =>
  waitFor(`${gate} iter ${iter} of ${run}`, async () => (await status(e, run)).nodes.some((n) => n.id === gate && n.iter === iter && n.status === 'waiting on you'), 60_000);
async function startRun(wf: string, run: string, gate: string, extra: string[] = []): Promise<void> {
  const done = await cli(e, ['run', wf, '--input', 'x', '--run-id', run, ...extra]);
  if (done.code) throw new Error(`rex-wf run ${wf}: ${done.stderr}`);
  await waiting(run, gate, 1);
}
type Decided = Extract<RunEvent, { t: 'gate_decided' }>;
const decided = (run: string) => events(e, run).filter((x): x is Decided => x.t === 'gate_decided');
const recordOf = (run: string) => fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'engine', 'events.jsonl'), 'utf8');
const ended = (run: string) => waitFor(`the end of ${run}`, () => events(e, run).some((x) => x.t === 'run_ended'), 60_000);
const shows = (block: string, what: string | RegExp) => waitFor(`${what} in the block`, async () => {
  const t = await text(block);
  return typeof what === 'string' ? t.includes(what) : what.test(t);
}, 20_000, 100).catch(async (err: Error) => { throw new Error(`${err.message}\n${await text(block)}`); });
const listed = (block: string, what: string, fn: (l: Listed) => unknown) => waitFor(what, async () => {
  const l = await list(block);
  return l.link === 'live' && fn(l) ? l : null;
}, 30_000, 100);
/** With the list live, selects `key` in a new block. */
async function blockOn(run: string, flavor: string, key: string, options: object = {}): Promise<{ b: string; s: string }> {
  const s = await sessionOf(run);
  const b = await newBlock(s, flavor, options);
  await listed(b, key, (l) => l.items.some((i) => i.key === key));
  await call(b, 'select', { key });
  return { b, s };
}
const closeBlock = (s: string, b: string) => api('block.close', { session_id: s, block_id: b });
/** Presses the mouse on `what`, the last one in its line: the button of a row is at the end. */
async function clickOn(block: string, what: string): Promise<void> {
  await apart(); // no double click, nor the first moment of a card
  const y = await lineOf(block, what);
  await click(block, (await text(block)).split('\n')[y - 1]!.lastIndexOf(what) + 2, y);
}
/** Every file below `dir` that has `what` in it. */
const holding = (dir: string, what: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((f) => {
  const file = path.join(f.parentPath, f.name);
  return f.isFile() && fs.readFileSync(file).includes(what) ? [file] : [];
});

let e: Env;
/** The key of a saved workflow in Home. */
const wf = (name: string) => `wf:${path.join(fs.realpathSync(e.repo), '.rex-wf', 'workflows', `${name}.json`)}`;

describe.skipIf(!ok)('UX.4b: decisions and Home in the blocks', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await r.install();
    fs.writeFileSync(at('keys.lua'), KEYS_LUA);
    fs.writeFileSync(at('own.lua'), OWN_LUA);
    e = makeEnv('ux4b', template('solo'), { worker: { delay: 0.2, edit: 'greet.txt' } }, r.runEnv, (repo) =>
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'review.json'), JSON.stringify(review)));
    await startRun('review', 'signing', 'sign');
    // One that ended, for Home.
    await startRun('review', 'earlier', 'sign');
    ipc(e, 'gate_decide', { run_id: 'earlier', node: 'sign', iter: 1, choice: 'approved', note: null, confirm_sha: null });
    await ended('earlier');
  }, 90_000);

  afterAll(async () => {
    // Rex first: a canvas that is still open there would start another daemon in place of the one that stops.
    try {
      await r.stop();
    } finally {
      if (e) await stopDaemon(e);
    }
    console.log(`UX.4b evidence in ${base}`);
  }, 30_000);

  it('registers its block types, and no method that takes a choice', async () => {
    expect(await plugin()).toMatchObject({ version: PLUGIN_VERSION, creators: ['com.rexwf'] });
    const actions = await rex('actions');
    for (const m of ['decide_selected', 'edit_selected', 'open_selected', 'focus_selected']) expect(actions).toContain(`com.rexwf.${m}`);
    const s = await sessionOf('signing');
    for (const f of ['home', 'needs_you', 'monitor', 'canvas']) {
      const b = await newBlock(s, f);
      for (const m of ['decide', 'gate_decide', 'approve']) await expect(call(b, m, { node: 'sign', iter: 1, choice: 'approved' })).rejects.toThrow();
      await closeBlock(s, b);
    }
    expect(decided('signing')).toEqual([]);
    const doctor = JSON.parse((await cli(e, ['doctor', '--json'])).stdout);
    expect(doctor.checks.find((c: { name: string }) => c.name === 'plugin')).toMatchObject({ status: 'pass' });
  });

  it('selecting, focusing, opening a card and leaving it with Esc or Cancel record nothing', async () => {
    const before = recordOf('signing');
    const n = await turn();
    const { b, s } = await blockOn('signing', 'needs_you', `signing/sign@${n}`);
    expect((await go(b, 'focus_selected')).status).toBe('focused');
    expect((await go(b, 'open_selected')).status).toBe('focused');
    await press(b, s, letter('d'));
    await shows(b, `Your decision · sign · iter ${n}`);
    expect((await list(b)).deciding).toBe(`signing/sign@${n}`);
    await expect(call(b, 'open_selected')).rejects.toThrow(/close it there first/);
    await press(b, s, letter('u'), letter('u'), ENTER, { wait: 800 });
    await shows(b, 'Publish it?');
    await press(b, s, ESC);
    await shows(b, `Your decision · sign · iter ${n}`);
    await press(b, s, ESC);
    await listed(b, 'no card', (l) => l.deciding === null);
    await clickOn(b, ' review');
    await shows(b, '[ Cancel ]');
    await clickOn(b, '[ Cancel ]');
    await listed(b, 'no card again', (l) => l.deciding === null);
    // Opened by a caller: whoever types at that moment does not decide with one key.
    await call(b, 'decide_selected');
    await press(b, s, letter('y')); // selects it
    await shows(b, 'Enter · ');
    await press(b, s, letter('y'), ENTER);
    await shows(b, 'This card opened by itself; press Enter again');
    await press(b, s, ESC);
    // And by a program that types into the block: Rex says nothing of a key then.
    await type(b, 'd');
    await listed(b, 'the card', (l) => l.deciding);
    await type(b, 'y');
    await shows(b, 'Enter · ');
    await sleep(2100); // pressed again, not held down
    await type(b, '\r');
    await shows(b, 'This card opened by itself; press Enter again');
    await press(b, s, ESC);
    await sleep(1500);
    expect(recordOf('signing')).toBe(before);
    await closeBlock(s, b);
  });

  it('a method refuses arguments that it does not have, and does nothing', async () => {
    const { b, s } = await blockOn('signing', 'home', `signing/sign@${await turn()}`);
    const before = await list(b);
    for (const m of ['decide_selected', 'open_selected', 'focus_selected', 'edit_selected', 'list']) await expect(call(b, m, { choice: 'approved' }), m).rejects.toThrow(`${m} does not take choice`);
    await expect(call(b, 'select', { key: before.selected, choice: 'approved' })).rejects.toThrow('select does not take choice');
    expect(await list(b)).toMatchObject({ deciding: null, last: null, selected: before.selected });
    expect(decided('signing')).toEqual([]);
    await closeBlock(s, b);
  });

  it('a key that was down before the card picks nothing on it, whatever opened it', async () => {
    const before = recordOf('signing');
    const { b, s } = await blockOn('signing', 'needs_you', `signing/sign@${await turn()}`);
    await configure('rex.bind("y", "com.rexwf.select_next")\n');
    await press(b, s, down('y'), letter('d'), letter('u'), ENTER, { wait: 500 }, ...repeats('y', 20)); // over 2 s: Rex sends a repeat like a new y
    await shows(b, 'Publish it?');
    await shows(b, 'Let go of y');
    await press(b, s, up('y'), ESC, ESC);
    await listed(b, 'no card', (l) => l.deciding === null);
    await press(b, s, down('y'));
    await clickOn(b, ' review');
    await listed(b, 'the card', (l) => l.deciding);
    await press(b, s, ...repeats('y'), letter('u'), ENTER, { wait: 500 }, ...repeats('y'));
    await shows(b, 'Publish it?');
    await shows(b, 'Let go of y');
    await press(b, s, up('y'), ESC, ESC);
    await sleep(1000);
    expect(recordOf('signing')).toBe(before);
    await configure();
    await closeBlock(s, b);
  });

  it('a landing takes the commit, the acceptance of untested code, and a key of its own for each', async () => {
    await startRun('wf', 'landing', 'land_gate', ['--param', 'test_cmd=true']);
    const head = git(e, 'rev-parse', 'wf/landing/integration');
    const main = git(e, 'rev-parse', 'main');
    const { b, s } = await blockOn('landing', 'needs_you', 'landing/land_gate@1');
    await press(b, s, letter('d'));
    await shows(b, 'Your decision · land_gate · iter 1');
    // Held down, y only selects, and Enter takes only the first step.
    await press(b, s, { key: 'key_y', text: 'y', action: 'press' }, { wait: 1200 }, ...repeats('y'), up('y'));
    await shows(b, /Enter · \S/);
    expect(await text(b)).not.toContain('Confirm ');
    await press(b, s, { ...ENTER, action: 'press' } as Press, { wait: 1200 }, ...Array.from({ length: 6 }, () => ({ ...ENTER, action: 'repeat' }) as Press), { ...ENTER, action: 'release' } as Press);
    await shows(b, `Confirm ${head.slice(0, 10)} · tests SKIPPED`);
    await shows(b, head);
    expect(decided('landing')).toEqual([]);
    await press(b, s, down('y'));
    await shows(b, 'No tests ran at this commit');
    expect(decided('landing')).toEqual([]);
    await press(b, s, letter('A'));
    await shows(b, '[x] Land untested code');
    // Down since before A: it was no answer to what A changed.
    await press(b, s, ...repeats('y'), up('y'));
    await sleep(1000);
    expect(events(e, 'landing').filter((x) => x.t === 'gate_decided' || x.t === 'override')).toEqual([]);
    expect(git(e, 'rev-parse', 'main')).toBe(main);
    await press(b, s, letter('y'));
    await ended('landing');
    expect(decided('landing')).toMatchObject([{ node: 'land_gate', iter: 1, choice: 'approved', approved_sha: head, confirmed: true, overrides: [{ kind: 'untested_ack', node: 'land_gate', sha: head }] }]);
    expect(git(e, 'rev-parse', 'main')).toBe(head);
    expect((await list(b)).deciding).toBeNull();
    await closeBlock(s, b);
  });

  it('keys are text in the card, also those that the user bound, and are actions again after it', async () => {
    const n = await turn();
    const { b, s } = await blockOn('signing', 'monitor', `signing/sign@${n}`, { run: 'signing' });
    await configure('rex.bind("x", "com.rexwf.decide_selected")\nrex.bind("n", "com.rexwf.select_next")\nrex.bind("z", "com.rexwf.select", { key = "signing/check" })\n');
    await press(b, s, letter('x'));
    await shows(b, `Your decision · sign · iter ${n}`);
    await press(b, s, letter('n'), ENTER, letter('c'), letter('j'), ENTER, letter('x'), letter('z'));
    await shows(b, 'Feedback for Reject');
    await shows(b, 'cj');
    // The button after the text sends it. Rex does not say when Enter is let go, so the one in the text has to be 2 s old.
    await press(b, s, { key: 'tab' }, { wait: 2100 }, ENTER);
    await waiting('signing', 'sign', n + 1);
    expect(decided('signing').at(-1)).toMatchObject({ iter: n, choice: 'rejected', note: 'cj\nxz' });
    await call(b, 'toggle_filter');
    await press(b, s, letter('z')); // a binding with arguments
    expect((await list(b)).selected).toBe('signing/check');
    await configure();
    await closeBlock(s, b);
  });

  it('a card says STALE when its iteration was decided elsewhere, and does not decide the next one', async () => {
    const n = await turn();
    const { b, s } = await blockOn('signing', 'monitor', `signing/sign@${n}`);
    await press(b, s, letter('d'));
    await shows(b, `Your decision · sign · iter ${n}`);
    ipc(e, 'gate_decide', { run_id: 'signing', node: 'sign', iter: n, choice: 'rejected', note: 'by someone else', confirm_sha: null });
    await waiting('signing', 'sign', n + 1);
    await shows(b, 'STALE · this gate');
    const before = recordOf('signing');
    await press(b, s, letter('y'), ENTER, { key: 'digit_1', text: '1' }, letter('u'), letter('y'));
    await clickOn(b, 'Approve');
    await sleep(1500);
    expect(recordOf('signing')).toBe(before);
    await press(b, s, ESC);
    const l = await list(b);
    expect([l.deciding, l.selected]).toEqual([null, null]);
    expect(l.items.map((i) => i.key)).toContain(`signing/sign@${n + 1}`);
    await closeBlock(s, b);
  });

  it('files open in a pager over the block, which goes on answering', async () => {
    const n = await turn();
    const { b, s } = await blockOn('signing', 'needs_you', `signing/sign@${n}`);
    const before = new Set((await blocksOf(s)).map((x) => x.block_id));
    await press(b, s, letter('d'));
    await clickOn(b, '[ check log');
    const pager = await waitFor('the pager', async () => (await blocksOf(s)).find((x) => !before.has(x.block_id)), 15_000, 100);
    expect((await list(b)).deciding).toBe(`signing/sign@${n}`);
    await waitFor('the file in it', async () => (await rex('capture', '-s', s, '-b', pager.block_id)).includes('EVIDENCE of the check'), 10_000, 200);
    await rex('send', '-s', pager.block_id, '-b', pager.block_id, 'q');
    await shows(b, `Your decision · sign · iter ${n}`);
    await closeBlock(s, b);
  });

  it('what is written on a card is never on disk, and is gone after SIGKILL and after a restart of Rex; the selection is not', async () => {
    const SECRET = 'draft-xyzzy';
    const key = `signing/sign@${await turn()}`;
    const before = decided('signing').length;
    const { b, s } = await blockOn('signing', 'home', key, { repo: e.repo });
    const write = async () => {
      await press(b, s, letter('d'), letter('n'), { wait: 2100 }, ENTER, ...[...SECRET].map((c): Press => (c === '-' ? { key: 'minus', text: '-' } : letter(c))));
      await shows(b, SECRET);
    };
    await write();
    await call(b, 'refresh');
    const states = () => holding(at('server'), key).filter((f) => path.basename(f) === 'state.json');
    await waitFor('Rex to save the block', () => states().length, 20_000, 100); // a while after a checkpoint
    for (const f of states()) expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ selected: key, filter: false, run: { run_id: 'signing', repo: expect.any(String), started_at: expect.any(String) } });
    expect(holding(at('server'), SECRET)).toEqual([]);

    const { pid } = await plugin();
    process.kill(pid, 'SIGKILL');
    await waitFor('a new plugin process', async () => {
      const p = await plugin();
      return p.pid && p.pid !== pid;
    });
    await r.pluginReady();
    const fresh = async () => {
      const l = await listed(b, 'the run', (x) => x.items.some((i) => i.key === key));
      expect(l).toMatchObject({ selected: key, deciding: null });
      await press(b, s, letter('d'), letter('n'), ENTER);
      await shows(b, 'Feedback for Reject');
      expect(await text(b)).not.toContain(SECRET);
      await press(b, s, ESC, ESC);
    };
    await fresh();
    await write();
    await press(b, s, ESC);
    await r.stop();
    expect(holding(at('server'), SECRET)).toEqual([]);
    await r.start();
    await fresh();
    expect(decided('signing')).toHaveLength(before);
    await closeBlock(s, b);
  });

  it('Home lists runs and workflows, and opens canvas, launch, editor and demo without making a call wait', async () => {
    const n = await turn();
    const repo = fs.realpathSync(e.repo);
    const { b, s } = await blockOn('signing', 'home', 'run:signing', { repo: e.repo });
    const keys = (await list(b)).items.map((i) => i.key);
    expect(keys).toEqual(expect.arrayContaining([`signing/sign@${n}`, 'run:signing', wf('review'), wf('wf'), `create:new:${repo}`, `create:template:${repo}`, 'create:demo', 'recent:earlier']));
    for (const t of ['Needs you', 'Active runs', 'Workflows', 'Start', 'Recent']) await shows(b, new RegExp(`^  ${t}$`, 'm'));
    const quick = async (key: string, method: 'open_selected' | 'edit_selected') => {
      await call(b, 'select', { key });
      const from = Date.now();
      expect(await call(b, method)).toEqual({ status: 'opening', key });
      expect(Date.now() - from).toBeLessThan(2000);
      const end = await waitFor(`${method} of ${key}`, async () => (await list(b)).last, 20_000, 100);
      expect(end.status).toBe('focused');
      return end.block_id;
    };
    // Rex was restarted just before: until the canvas is connected again, opening the run makes another one.
    const { canvas_block } = await waitFor('the canvas to be back', async () => {
      const v = await status(e, 'signing');
      const r = ipc<{ handled?: string[] }>(e, 'canvas_focus', { run_id: 'signing', node_id: 'sign', iter: n, pending_gate: true });
      return v.canvas_block && r.handled?.includes(v.canvas_block) ? v : null;
    });
    const canvas = await quick('run:signing', 'open_selected');
    expect(canvas).toBe(canvas_block);
    expect(await focusedBlock(s)).toBe(canvas);
    const before = decided('signing').length;
    for (const [key, method, screen] of [
      [wf('review'), 'edit_selected', /check/],
      [wf('review'), 'open_selected', /Run review/],
      [`create:template:${repo}`, 'open_selected', /New workflow from a template/],
      ['create:demo', 'open_selected', /Simulated|demo/i],
    ] as const) {
      const pane = await quick(key, method);
      expect(await focusedBlock(s)).toBe(pane);
      await waitFor(`${key} on the screen`, async () => screen.test(await rex('capture', '-s', s, '-b', pane)), 20_000, 200)
        .catch(async (err: Error) => { throw new Error(`${err.message}\n${await rex('capture', '-s', s, '-b', pane)}`); });
      await closeBlock(s, pane);
    }
    expect(decided('signing')).toHaveLength(before);
    expect((await status(e, 'signing')).state).not.toBe('ended');
    await closeBlock(s, b);
  });

  it('Home follows rex.bind, decides on its own card, and shows the run move on', async () => {
    const n = await turn();
    const { b, s } = await blockOn('signing', 'home', `signing/sign@${n}`, { repo: e.repo });
    const owned = spawn('rex', ['-S', address, '--autostart=false', 'do', at('own.lua'), `s=${s}`, `b=${b}`], { env, cwd: base, stdio: 'ignore' });
    try {
      const footer = async () => (await text(b)).split('\n').at(-1)!;
      await sleep(800); // nothing says that the app has the block
      expect(await footer()).not.toMatch(/edit/); // a decision has nothing to edit
      await call(b, 'select', { key: wf('review') });
      await configure('rex.bind("x", "com.rexwf.edit_selected")\nrex.unbind("e", "com.rexwf.edit_selected")\n');
      await waitFor('the new key', async () => /x edit/.test(await footer()));
      await configure();
      await waitFor('the default key', async () => /e edit/.test(await footer()));
    } finally {
      owned.kill();
    }
    await call(b, 'select', { key: `signing/sign@${n}` });
    await press(b, s, ENTER);
    await shows(b, `Your decision · sign · iter ${n}`);
    await press(b, s, letter('y'));
    await shows(b, /Enter · \S/);
    expect(decided('signing').filter((x) => x.iter === n)).toEqual([]);
    await press(b, s, letter('y'), { wait: 2100 }, ENTER); // Enter opened the card
    await ended('signing');
    expect(decided('signing').at(-1)).toMatchObject({ iter: n, choice: 'approved' });
    await listed(b, 'the run among the recent ones', (l) => l.items.some((i) => i.key === 'recent:signing') && !l.items.some((i) => i.key === 'run:signing'));
    await closeBlock(s, b);
  });

  it('Home shows files without a daemon, and never starts one', async () => {
    const session = JSON.parse(await rex('api', 'call', 'session.create', JSON.stringify({ label: 'quiet', initial_windows: [{ window_label: 'w', layout: { block: { flavor: 'com.superlogical.terminal.shell', options: { command: ['/bin/sh'] } } } }] }))).session_id as string;
    const b = await newBlock(session, 'home', { repo: e.repo });
    await listed(b, 'the live list', (l) => l.items.length);
    // A canvas in a terminal starts the daemon again, as it should: close them all while the daemon cannot reopen them.
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGSTOP');
    for (const { session_id } of (await api('session.list', {})).sessions)
      for (const x of await blocksOf(session_id)) if (x.label === 'rex-wf canvas') await closeBlock(session_id, x.block_id);
    process.kill(pid, 'SIGKILL');
    await waitFor('the offline list', async () => (await list(b)).link === 'offline');
    const second = await newBlock(session, 'home', { repo: e.repo });
    await shows(second, /Home · .*○ offline/);
    expect((await list(second)).items.map((i) => i.key)).toEqual(expect.arrayContaining(['create:demo', 'recent:earlier']));
    await call(second, 'refresh');
    await sleep(4000);
    expect(daemonPid(e)).toBeNull();
    await status(e, 'signing').catch(() => null); // any rex-wf command may start it
    await waitFor('both live again', async () => (await list(b)).link === 'live' && (await list(second)).link === 'live', 30_000, 200);
  });

  it('Home in a terminal previews a workflow without starting a daemon, also when the registry has an active run that is gone', async () => {
    const state = at('stale');
    fs.mkdirSync(state);
    const run = { run_id: 'gone', repo: e.repo, workflow: 'review', status: 'active', started_at: '2026-01-01T00:00:00.000Z' };
    fs.writeFileSync(path.join(state, 'runs.json'), JSON.stringify({ version: 1, runs: { gone: run } }));
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'review.json');
    const options = { command: [BIN, 'home', '--run', file], cwd: e.repo, env: { PATH: process.env.PATH, REX_WF_STATE_DIR: state, REX_SERVER: address, REX_WF_REX_SERVER: address } };
    const s = await api('session.create', { label: 'stale', initial_windows: [{ window_label: 'home', layout: { block: { flavor: 'com.superlogical.terminal.shell', options } } }] });
    const { block_id } = (await blocksOf(s.session_id))[0]!;
    const screen = () => rex('capture', '-s', block_id, '-b', block_id);
    const on = (what: string) => waitFor(`${what} on the screen`, async () => (await screen()).includes(what), 20_000, 200).catch(async (err: Error) => { throw new Error(`${err.message}\n${await screen()}`); });
    await on('Run review');
    await rex('send-key', '-s', block_id, '-b', block_id, 'escape');
    await on('it is not running; opening a run starts it');
    await sleep(3000); // Home looks again every 2 s
    expect(fs.readdirSync(state)).toEqual(['runs.json']);
    await closeBlock(s.session_id, block_id);
  });
});

describe.skipIf(!ok)('UX.4b without the plugin', { timeout: 90_000 }, () => {
  it('a gate is decided on the card in the terminal canvas, and Home is a terminal program', async () => {
    const t = makeEnv('ux4b-plain', review);
    const plain = (...args: string[]) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', timeout: 20_000 });
    try {
      expect((await cli(t, ['run', 'wf', '--input', 'x', '--run-id', 'plain'])).code).toBe(0);
      const s = await waitFor('the gate in a canvas', async () => {
        const v = await status(t, 'plain');
        return v.canvas_block && v.nodes.some((n) => n.id === 'sign' && n.status === 'waiting on you') ? v : null;
      });
      const [session, canvas] = [s.rex_session!, s.canvas_block!];
      const { blocks } = JSON.parse(plain('api', 'call', 'session.list_blocks', JSON.stringify({ session_id: session })));
      expect(blocks.filter((b: { flavor: string }) => b.flavor.startsWith('com.rexwf'))).toEqual([]);
      const screen = (b: string) => plain('capture', '-s', b, '-b', b);
      const on = (b: string, what: string) => waitFor(`${what} on the screen`, () => screen(b).includes(what), 20_000, 200).catch((err: Error) => { throw new Error(`${err.message}\n${screen(b)}`); });
      await on(canvas, 'd decide sign');
      plain('send-key', '-s', canvas, '-b', canvas, 'enter');
      await on(canvas, 'Your decision · sign · iter 1');
      plain('send-key', '-s', canvas, '-b', canvas, 'y');
      await on(canvas, 'Enter · ');
      await sleep(2100); // it opened with Enter, and this terminal does not say when that was let go
      plain('send-key', '-s', canvas, '-b', canvas, 'enter');
      await waitFor('the end', () => events(t, 'plain').some((x) => x.t === 'run_ended'), 20_000);
      expect(events(t, 'plain').filter((x) => x.t === 'gate_decided')).toMatchObject([{ node: 'sign', iter: 1, choice: 'approved' }]);
      const w = JSON.parse(plain('api', 'call', 'session.new_window', JSON.stringify({ session_id: session, window_label: 'home', layout: { block: { flavor: 'com.superlogical.terminal.shell', options: { command: [BIN, 'home'], cwd: t.repo, env: { PATH: process.env.PATH, REX_WF_STATE_DIR: t.env.REX_WF_STATE_DIR, REX_SERVER: SERVER, REX_WF_REX_SERVER: SERVER } } } } })));
      await on(w.block_ids[0], 'More…');
    } finally {
      await teardown(t, 'plain');
    }
  });
});
