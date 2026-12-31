/**
 * UX.4a on real servers: the rex-wf blocks, and the navigation in them that decides nothing, as a `rex.plugin{ command }`, installed by
 * `init-lua --plugin`. Rex is restarted here, and the plugin killed, so the blocks get a server of their own
 * (with `--restore=true`); the last test uses the shared one, which has no plugin.
 *   sh test/e2e/run-project-cases.sh test/e2e/ux4a.test.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import { COLS, type Listed, blockServer } from './blockServer.ts';
import { type Env, SERVER, cli, daemonPid, ipc, isolatedServerOk, linear, makeEnv, status, stopDaemon, teardown, template, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ROWS = 20;
const r = blockServer('ux4a', ok, ROWS);
const { base, at, address, env, rex, api, call, list, text, type, click, configure, plugin, focusedBlock, newBlock, go, lineOf, start: startServer, stop: stopServer } = r;

const sessionOf = async (run: string): Promise<string> => (await status(e, run)).rex_session!;
const logOf = (run: string) => createHash('sha256').update(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', run, 'engine', 'events.jsonl'))).digest('hex');
const keyOf = (l: Listed, run: string) => l.items.find((i) => i.run_id === run)!.key;
const canvases = async (session: string): Promise<string[]> =>
  (await api('session.list_blocks', { session_id: session })).blocks.filter((b: { label: string }) => b.label === 'rex-wf canvas').map((b: { block_id: string }) => b.block_id);
const live = (block: string, n: number) => waitFor(`${n} live items`, async () => {
  const l = await list(block);
  return l.link === 'live' && l.items.length === n ? l : null;
}, 30_000, 100);

let e: Env;
let needs: string;

describe.skipIf(!ok)('UX.4a: the blocks in Rex 1.1', { timeout: 90_000 }, () => {
  beforeAll(async () => {
    await r.install();
    const agent = (id: string) => JSON.stringify(JSON.parse(JSON.stringify(linear()).replaceAll('worker', id)));
    e = makeEnv('ux4a', template('gated'), {
      planner: { files: { 'brief.md': 'brief\n', 'subtasks/coder_1.md': 'one\n', 'subtasks/coder_2.md': 'two\n' } },
      installer: { hang: true, blocked: 'Run npm install?' },
      migrator: { hang: true, blocked: 'Drop the old table?' },
    }, r.runEnv, (repo) => {
      for (const id of ['installer', 'migrator']) fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', `${id}.json`), agent(id));
    });
    for (const [wf, id] of [['wf', 'plan'], ['installer', 'setup']] as const) {
      const r = await cli(e, ['run', wf, '--input', 'sample', '--run-id', id]);
      if (r.code) throw new Error(`rex-wf run ${wf}: ${r.stderr}`);
    }
    needs = await newBlock(await sessionOf('setup'), 'needs_you');
    await live(needs, 2);
  }, 90_000);

  afterAll(async () => {
    // Rex first: a canvas that is still open there would start another daemon in place of the one that stops.
    try {
      await stopServer();
    } finally {
      if (e) await stopDaemon(e);
    }
    console.log(`UX.4a evidence in ${base}`);
  }, 30_000);

  it('registers with the methods that Rex, the Command Palette and doctor look for', async () => {
    expect(await plugin()).toMatchObject({ version: PLUGIN_VERSION, creators: ['com.rexwf'] });
    const actions = await rex('actions');
    for (const m of ['open_selected', 'focus_selected', 'select_next', 'toggle_filter', 'refresh', 'toggle_help', 'list', 'select']) expect(actions).toContain(`com.rexwf.${m}`);
    const doctor = JSON.parse((await cli({ ...e, env: { ...e.env, REX_CONFIG: at('init.lua') } }, ['doctor', '--json'])).stdout);
    expect(doctor.checks.find((c: { name: string }) => c.name === 'plugin')).toMatchObject({ status: 'pass' });
  });

  it('shows what waits in all runs, and a new run without being asked', async () => {
    const l = await list(needs);
    expect(l.items.map((i) => [i.run_id, i.node_id, i.pending_gate])).toEqual([['plan', 'plan_gate', true], ['setup', 'installer', false]]);
    const screen = await text(needs);
    expect(screen).toContain('● live');
    expect(screen).toContain('◇ decision');
    expect(screen).toContain('Run npm install?');
    expect((await cli(e, ['run', 'migrator', '--input', 'sample', '--run-id', 'migrate'])).code).toBe(0);
    await waitFor('the pushed update on the screen', async () => (await text(needs)).includes('Drop the old table?'), 30_000, 100);
  });

  it('shows a run in a canvas block, and one run in a Monitor where that is asked for', async () => {
    const session = await sessionOf('setup');
    const { canvas_block } = await status(e, 'setup');
    const { blocks } = await api('session.list_blocks', { session_id: session });
    expect(blocks.find((b: { block_id: string }) => b.block_id === canvas_block).flavor).toBe('com.rexwf.canvas');
    expect(blocks.filter((b: { flavor: string }) => b.flavor === 'com.rexwf.monitor')).toEqual([]);
    const monitor = await newBlock(session, 'monitor', { run: 'setup' });
    const l = await waitFor('the live step', async () => {
      const v = await list(monitor);
      return v.items.length ? v : null;
    });
    expect(l.items.map((i) => i.key)).toEqual(['setup/installer']);
    await call(monitor, 'toggle_filter');
    expect((await list(monitor)).items.map((i) => i.node_id)).toContain('report');
    await api('block.close', { session_id: session, block_id: monitor });
  });

  it('selects with a click, highlights under the pointer, and scrolls with the wheel', async () => {
    const l = await live(needs, 3);
    await click(needs, 6, await lineOf(needs, 'Drop the old table?'));
    await waitFor('the clicked step', async () => (await list(needs)).selected === keyOf(l, 'migrate'));
    const vt = async () => (await call(needs, 'format', { format: 'vt' })).content as string;
    const calm = await vt();
    await type(needs, `\x1b[<35;6;${await lineOf(needs, 'Run npm install?')}M`);
    await waitFor('the hovered row', async () => (await vt()) !== calm);
    await call(needs, 'resize', { columns: COLS, rows: 4 }); // too short for the list
    await type(needs, '\x1b[<64;6;2M'.repeat(5));
    await waitFor('the first step', async () => (await list(needs)).selected === keyOf(l, 'plan'));
    await call(needs, 'resize', { columns: COLS, rows: ROWS });
  });

  it('follows rex.bind and rex.unbind in the footer and the help', async () => {
    const owner = at('own.lua');
    fs.writeFileSync(owner, `local a = rex.args
assert(rex.call("session.attach", { session_id = a.s }))
assert(rex.call("session.own_block", { session_id = a.s, block_ids = { a.b }, mode = "take" }))
rex.sleep(tonumber(a.t) * 1000)
`);
    const session = await sessionOf('setup');
    const owned = spawn('rex', ['-S', address, '--autostart=false', 'do', owner, `s=${session}`, `b=${needs}`, 't=40'], { env, cwd: base, stdio: 'ignore' });
    try {
      const footer = async () => (await text(needs)).split('\n').at(-1)!;
      const l = await live(needs, 3);
      await call(needs, 'select', { key: keyOf(l, 'plan') });
      expect(await footer()).toMatch(/enter canvas · d review · f decisions · r refresh · \? help/);
      await call(needs, 'select', { key: keyOf(l, 'setup') }); // an agent has a pane as well as a canvas
      expect(await footer()).toMatch(/enter pane · c canvas · f decisions · r refresh · \? help/);
      await sleep(800);
      await configure('rex.bind("x", "com.rexwf.focus_selected")\nrex.unbind("c", "com.rexwf.focus_selected")\nrex.unbind("r", "com.rexwf.refresh")\n');
      await waitFor('the new keys', async () => /x canvas/.test(await footer()));
      expect(await footer()).not.toMatch(/c canvas|refresh/);
      await call(needs, 'toggle_help');
      const help = await text(needs);
      expect(help).toMatch(/x +Show the Selected Step in Its Canvas/);
      expect(help).toMatch(/\(no key\) +Refresh/);
      await call(needs, 'toggle_help');
      await configure();
      await waitFor('the default keys', async () => /c canvas.*r refresh/.test(await footer()));
    } finally {
      owned.kill();
    }
  });

  it('goes to the pane of an agent', async () => {
    const l = await live(needs, 3);
    const session = await sessionOf('setup');
    await call(needs, 'select', { key: keyOf(l, 'setup') });
    const r = await go(needs, 'open_selected');
    expect(r).toMatchObject({ status: 'focused', block_id: l.items.find((i) => i.run_id === 'setup')!.block_id });
    expect(await focusedBlock(session)).toBe(r.block_id);
  });

  it('says where a pane is when no app can be sent there', async () => {
    const l = await live(needs, 3);
    await call(needs, 'select', { key: keyOf(l, 'migrate') });
    expect(await go(needs, 'open_selected')).toMatchObject({ status: 'manual', place: { session: expect.stringContaining('migrate') } });
    expect(await text(needs)).toContain('is in session');
  });

  it('shows the exact decision in the canvas, and decides nothing whatever is typed or clicked', async () => {
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    const l = await live(inPlan, 3);
    const before = logOf('plan');
    const { canvas_block } = await status(e, 'plan');
    // UX.4b: the button of a decision now opens its card here (ux4b.test.ts). A second click on the row, like
    // open_selected, still goes to the canvas.
    await click(inPlan, 6, await lineOf(inPlan, '◇ decision'));
    await click(inPlan, 6, await lineOf(inPlan, '◇ decision'));
    await waitFor('the canvas in focus', async () => (await focusedBlock(plan)) === canvas_block);
    expect(await go(inPlan, 'focus_selected')).toMatchObject({ status: 'focused', block_id: canvas_block });
    expect(ipc(e, 'canvas_focus', { canvas_id: canvas_block, run_id: 'plan', node_id: 'plan_gate', iter: 1, pending_gate: true })).toMatchObject({ status: 'current', handled: [canvas_block] });
    await call(inPlan, 'select', { key: keyOf(l, 'plan') });
    // Without `d`, which opens the card since UX.4b: all other keys are for the list, and none of them decides.
    for (const k of ['1', '2', '3', 'y', 'n', 'a', 'A', 'l', 'p', 's', 'x', ' ', '\t', '\x03', '\x1b']) await type(inPlan, k);
    for (let y = 1; y <= ROWS; y += 2) await click(inPlan, 30, y);
    expect((await list(inPlan)).deciding).toBeNull();
    // Nor does `d`: the card it opens takes a choice of its own, and Esc leaves it.
    await call(inPlan, 'select', { key: keyOf(l, 'plan') }); // the clicks went over all rows
    await type(inPlan, 'd');
    await waitFor('the card', async () => (await list(inPlan)).deciding === keyOf(l, 'plan'));
    await type(inPlan, '\x1b');
    await waitFor('no card', async () => (await list(inPlan)).deciding === null);
    await sleep(1500);
    expect(logOf('plan')).toBe(before);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('opens a canvas on the decision when the run has none', async () => {
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    await call(inPlan, 'select', { key: keyOf(await live(inPlan, 3), 'plan') });
    // A run whose canvas shows nothing: the engine would bring its own back, so ask at once.
    const { canvas_block } = await status(e, 'plan');
    await api('block.close', { session_id: plan, block_id: canvas_block });
    const r = await go(inPlan, 'open_selected');
    expect(r.status).toBe('focused');
    expect(r.block_id).not.toBe(canvas_block);
    expect(await focusedBlock(plan)).toBe(r.block_id);
    expect((await list(r.block_id)).deciding).toBe(keyOf(await list(inPlan), 'plan'));
    await call(r.block_id, 'resize', { columns: COLS, rows: ROWS });
    await waitFor('the decision', async () => /approve/i.test(await text(r.block_id)));
    // The engine looks for the canvas that it recorded every 3 s. This one is enough for it.
    for (const end = Date.now() + 9000; Date.now() < end; await sleep(500)) expect(await canvases(plan)).toEqual([r.block_id]);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('opens many times in a row, each right after a change that Rex saves', async () => {
    // Rex holds a session while it saves a block, and saves it only between two calls of its methods.
    const plan = await sessionOf('plan');
    const inPlan = await newBlock(plan, 'needs_you');
    const key = keyOf(await live(inPlan, 3), 'plan');
    for (let i = 0; i < 6; i++) {
      const other = (await list(inPlan)).items.find((x) => x.key !== key)!.key;
      await call(inPlan, 'select', { key: other });
      await call(inPlan, 'select', { key });
      const at = Date.now();
      expect((await go(inPlan, 'open_selected')).status).toBe('focused');
      expect(Date.now() - at).toBeLessThan(8000);
    }
    expect(await canvases(plan)).toHaveLength(1);
    await api('block.close', { session_id: plan, block_id: inPlan });
  });

  it('comes back from SIGKILL with the same blocks and selection', async () => {
    const l = await live(needs, 3);
    await call(needs, 'select', { key: keyOf(l, 'migrate') });
    await sleep(1500); // Rex saves the block after a checkpoint
    const { pid } = await plugin();
    process.kill(pid, 'SIGKILL');
    await waitFor('a new plugin process', async () => {
      const p = await plugin();
      return p.pid && p.pid !== pid && p.creators?.length;
    });
    expect((await live(needs, 3)).selected).toBe(keyOf(l, 'migrate'));
  });

  it('says that the daemon is gone, never starts it, and reconnects by itself', async () => {
    // A canvas in a terminal starts the daemon again, as it should. Close them all while the daemon cannot
    // reopen them, so that only the plugin could be what starts one here.
    const pid = daemonPid(e)!;
    process.kill(pid, 'SIGSTOP');
    for (const { session_id } of (await api('session.list', {})).sessions)
      for (const b of (await api('session.list_blocks', { session_id })).blocks)
        if (b.label === 'rex-wf canvas') await api('block.close', { session_id, block_id: b.block_id });
    process.kill(pid, 'SIGKILL');
    await waitFor('the offline list', async () => (await list(needs)).link === 'offline');
    expect(await text(needs)).toMatch(/3 last known +○ offline · \d\d:\d\d/);
    await call(needs, 'refresh');
    await sleep(3000);
    expect(daemonPid(e)).toBeNull();
    expect((await list(needs)).items).toHaveLength(3);
    await status(e, 'plan'); // starts it
    expect(daemonPid(e)).not.toBe(pid);
    await live(needs, 3);
  });

  it('refuses a decision that was made meanwhile, and shows what is true now', async () => {
    const l = await live(needs, 3);
    const key = keyOf(l, 'plan');
    await call(needs, 'select', { key });
    ipc(e, 'gate_decide', { run_id: 'plan', node: 'plan_gate', iter: 1, choice: 'approve', note: null, confirm_sha: null });
    await waitFor('the decision to leave the list', async () => !(await list(needs)).items.some((i) => i.key === key), 20_000, 50);
    const r = await go(needs, 'open_selected');
    expect(r.status).toBe('stale');
    const after = await list(needs);
    expect(after.selected).not.toBe(key);
    expect(after.items.map((i) => i.key)).not.toContain(key);
  });

  it('keeps blocks and selection over a restart of Rex', async () => {
    // The agents end with Rex, so what needs you changes. The steps of a run are there before and after.
    const monitor = await newBlock(await sessionOf('setup'), 'monitor', { run: 'setup' });
    await waitFor('the live step', async () => (await list(monitor)).items.length > 0);
    await call(monitor, 'toggle_filter');
    await call(monitor, 'select', { key: 'setup/report' });
    const { items } = await list(monitor);
    await stopServer();
    await startServer();
    const back = await waitFor('the restored block', async () => {
      const v = await list(monitor);
      return v.link === 'live' && v.items.length ? v : null;
    });
    expect(back).toMatchObject({ selected: 'setup/report', filter: 'all' });
    expect(back.items.map((i) => i.key)).toEqual(items.map((i) => i.key));
    expect((await list(needs)).filter).toBe('all'); // the same id, too
  });
});

describe.skipIf(!ok)('UX.4a without the plugin', { timeout: 60_000 }, () => {
  it('runs keep their canvas in a terminal pane, and nothing else', async () => {
    const t = makeEnv('ux4a-plain', linear(), { worker: { hang: true } });
    try {
      expect((await cli(t, ['run', 'wf', '--input', 'x', '--run-id', 'plain'])).code).toBe(0);
      const s = await waitFor('the canvas', async () => {
        const v = await status(t, 'plain');
        return v.canvas_block ? v : null;
      });
      const { blocks } = JSON.parse(execFileSync('rex', ['-S', SERVER, '--autostart=false', 'api', 'call', 'session.list_blocks', JSON.stringify({ session_id: s.rex_session })], { encoding: 'utf8' }));
      expect(blocks.map((b: { flavor: string }) => b.flavor)).not.toContain('com.rexwf.monitor');
      expect(blocks.map((b: { block_id: string }) => b.block_id)).toContain(s.canvas_block);
    } finally {
      await teardown(t, 'plain');
    }
  });
});
