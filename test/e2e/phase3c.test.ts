/** Phase 3c against real Rex panes and a real daemon, on the isolated server only. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, type Env, SERVER, cli, events, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    cleanups.length = 0;
  }
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 10_000 });
const api = <T>(method: string, params: Record<string, unknown>) => JSON.parse(rex(['api', 'call', '-s', String(params.session_id), method, '-'], JSON.stringify(params))) as T;
const blocksOf = (session: string) => api<{ blocks: { block_id: string; label?: string }[] | null }>('session.list_blocks', { session_id: session }).blocks ?? [];

/** `rex-wf <args>` in a pane of its own session, driven by real input. */
function openPane(e: Env, args: string[]) {
  const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT!, REX_WF_TICK_MS: '400' };
  const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [{ window_label: 'desk', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'desk', options: { command: [BIN, ...args], cwd: e.repo, env, size: { columns: 140, rows: 40 } } } } }] }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  cleanups.push(() => { try { rex(['kill', made.session_id]); } catch { /* gone */ } });
  return { session: made.session_id, ...pane(made.initial_windows[0]!.block_ids[0]!) };
}
function pane(block: string) {
  const screen = () => rex(['capture', '-s', block, '-b', block]);
  return {
    block, screen,
    key: (k: string) => rex(['send-key', '-s', block, '-b', block, k]),
    type: (text: string) => rex(['send', '-s', block, '-b', block, text]),
    shows: (what: string | RegExp, ms = 20_000) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? screen().includes(what) : what.test(screen())), ms).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); }),
  };
}

describe.skipIf(!ok)('Phase 3c acceptance (isolated Rex)', () => {
  it('3c.1 · follows a running command in a floating pane, through a retry, and closing it stops nothing', async () => {
    const go = 'go';
    const e = makeEnv('log', {
      version: 1, name: 'log',
      nodes: [
        { id: 'start', type: 'start' },
        // Prints, tries to break the terminal, then waits for the file; fails on the first try only.
        { id: 'build', label: 'Build it', type: 'shell', cwd: 'repo', cmd: `printf 'compiling\\n\\033[2J\\033]0;owned\\007\\033[?1049lharmless\\n'; until [ -f ../${go}-$(basename "$WF_NODE_ITER_DIR") ]; do sleep 0.2; done; echo linked; exit 0` },
        { id: 'done', type: 'end', outcome: 'completed' },
      ],
      edges: [{ from: 'start.out', to: 'build' }, { from: 'build.ok', to: 'done' }, { from: 'build.fail', to: 'done' }],
    });
    const run = 'log';
    cleanups.push(() => teardown(e, run));
    const started = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', run]);
    expect(started.code, started.stderr).toBe(0);
    const canvas = openPane(e, ['canvas', '--run', run]);
    await canvas.shows('Build it');
    const open = async (iter: number) => {
      await waitFor(`iter ${iter} running`, async () => (await status(e, run)).nodes.some((n) => n.id === 'build' && n.iter === iter && n.status === 'working'));
      const before = new Set(blocksOf(canvas.session).map((b) => b.block_id));
      canvas.key('enter');
      return pane((await waitFor('the log pane', () => blocksOf(canvas.session).find((b) => !before.has(b.block_id) && b.label === 'log Build it'))).block_id);
    };
    for (let i = 0; i < 8 && !/ Build it +●/.test(canvas.screen()); i++) canvas.key('tab');
    const one = await open(1);
    await one.shows('compiling');
    await one.shows(/iter 1 +● running +\d+s/);
    expect(one.screen()).toContain('harmless');
    expect(canvas.screen()).toContain('Build it');

    // A retry replaces iteration 1: the open pane stays on it.
    expect((await cli(e, ['recover', '--run', run, 'build', 'retry'])).code).toBe(0);
    await one.shows('killed: iter 2 replaced it');
    const two = await open(2);
    await two.shows(/iter 2 +● running/);
    expect(one.screen()).toMatch(/iter 1 +⊘/);
    one.type('q');
    await waitFor('the first log pane closed', () => !blocksOf(canvas.session).some((b) => b.block_id === one.block));

    // The canvas goes; the log pane and the command do not.
    canvas.type('q');
    await two.shows(/● running/);
    fs.writeFileSync(path.join(e.dir, `${go}-iter-2`), '');
    await two.shows(/✓ exit 0/);
    await two.shows('linked');
    await waitFor('the run ended', () => events(e, run).some((ev) => ev.t === 'run_ended'));
    expect(two.screen()).toMatch(/✓ exit 0/);
    expect(events(e, run).filter((ev) => ev.t === 'shell_started')).toHaveLength(2);
  }, 90_000);

  it('3c.2 · a variable picked in the inspector is in the saved workflow, and has its value when it runs', async () => {
    const e = makeEnv('vars', {
      version: 1, name: 'vars',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'say', type: 'shell', cwd: 'repo', cmd: 'echo "id=<>"' },
        { id: 'done', type: 'end', outcome: 'completed' },
      ],
      edges: [{ from: 'start.out', to: 'say' }, { from: 'say.ok', to: 'done' }],
    });
    const run = 'vars';
    cleanups.push(() => teardown(e, run));
    const ed = openPane(e, ['canvas', '--edit', 'wf']);
    await ed.shows('Validate');
    await ed.shows('say');
    for (let i = 0; i < 6 && !ed.screen().includes('Inspect say'); i++) {
      ed.key('tab');
      ed.key('enter');
      await new Promise((r) => setTimeout(r, 400));
      if (!ed.screen().includes('Inspect say')) ed.key('escape');
      await new Promise((r) => setTimeout(r, 400));
    }
    await ed.shows('Inspect say');
    for (let i = 0; i < 2; i++) ed.key('down');
    await ed.shows('[v] insert a variable');
    ed.type('v');
    await ed.shows('Insert a variable into say.cmd');
    ed.type('WF_RUN_ID');
    await ed.shows(/1 of \d+/);
    ed.key('enter');
    await ed.shows('Where in say.cmd?');
    ed.key('left');
    ed.key('left');
    ed.key('enter');
    await ed.shows('inserted $WF_RUN_ID into say.cmd');
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'wf.json');
    const cmd = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: { id: string; cmd?: string }[] }).nodes.find((n) => n.id === 'say')!.cmd;
    await waitFor('the edit saved', () => cmd() === 'echo "id=<$WF_RUN_ID>"').catch(() => expect(cmd()).toBe('echo "id=<$WF_RUN_ID>"'));

    const started = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', run]);
    expect(started.code, started.stderr).toBe(0);
    await waitFor('the run ended', () => events(e, run).some((ev) => ev.t === 'run_ended'));
    expect((await cli(e, ['status', '--run', run, '--json'])).stdout).toContain('completed');
    const log = path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', 'say', 'iter-1', 'shell.log');
    expect(fs.readFileSync(log, 'utf8')).toContain(`id=<${run}>`);
  }, 90_000);
});
