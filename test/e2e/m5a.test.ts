/**
 * M5a acceptance (IMPLEMENTATION_PLAN §M5a) on the isolated Rex server:
 * 1. Empty-state palette actions return a real message (the picker is called directly, so with no
 *    app connected Rex answers `no_client` instead of a pcall-swallowed `failed`).
 * 2. `rex-wf` with no args opens Home with 0, 1 and N active runs; `rex-wf canvas` opens the run's
 *    canvas with exactly one active run and Home otherwise.
 * (Solo with no test command showing SKIPPED through the gate and report is m2a test 1a.)
 *
 * Test 1 needs REXWF_E2E_CONFIG: the init.lua the isolated server was started with (REX_CONFIG).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, ROOT, SERVER, type Env, cli, isolatedServerOk, linear, makeEnv, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const CONFIG = process.env.REXWF_E2E_CONFIG ?? '';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 20_000, stdio: ['pipe', 'pipe', 'pipe'] });
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const press = (b: string, ...keys: string[]) => rex(['send-key', '-s', b, '-b', b, ...keys]);

/** A pane in its own session running `rex-wf <args>` in the env's repo. */
function openPane(e: Env, args: string[], label: string): { session: string; block: string } {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'REX_WF_STATE_DIR', 'REX_WF_REX_SERVER', 'REX_SERVER', 'REX_WF_FAKE_AGENT', 'REX_WF_WORKTREES', 'REX_WF_TICK_MS', 'REX_WF_IDLE_EXIT_MS', 'FAKE_LOG', 'FAKE_PLAN']) {
    if (e.env[k] !== undefined) env[k] = e.env[k]!;
  }
  const out = rex(
    ['api', 'call', 'session.create', '-'],
    JSON.stringify({
      label: `${label} ${path.basename(e.dir)}`,
      initial_windows: [{ window_label: label, layout: { block: { flavor: 'com.superlogical.terminal.shell', label, options: { command: [BIN, ...args], cwd: e.repo, env, size: { columns: 160, rows: 45 } } } } }],
    }),
  );
  const r = JSON.parse(out) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  const session = r.session_id;
  cleanups.push(() => {
    try {
      rex(['kill', session]);
    } catch {
      /* gone */
    }
  });
  return { session, block: r.initial_windows[0]!.block_ids[0]! };
}

async function startHangingRun(e: Env, id: string): Promise<void> {
  const r = await cli(e, ['run', 'wf.json', '--input', 'hang', `--run-id=${id}`], 120_000);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stdout).toContain(`open it: rex-wf canvas --run ${id}`);
  expect(r.stdout).not.toContain('rex attach');
  cleanups.push(() => teardown(e, id));
}

describe.skipIf(!ok)('M5a acceptance (isolated Rex)', () => {
  it.skipIf(!CONFIG)('1. empty-state palette actions show real messages', async () => {
    const state = fs.mkdtempSync(path.join(process.env.REXWF_E2E_DIR ?? path.join(ROOT, '.e2e'), 'lua-state-'));
    const prev = fs.existsSync(CONFIG) ? fs.readFileSync(CONFIG, 'utf8') : '';
    const lua = (s: string) => JSON.stringify(s);
    fs.writeFileSync(
      CONFIG,
      [
        `package.path = ${lua(`${ROOT}/rex/lua/?.lua;${ROOT}/rex/lua/?/init.lua;`)} .. package.path`,
        `require("rex_workflow").setup({ bin = ${lua(BIN)}, node = ${lua(process.execPath)}, state_dir = ${lua(state)}, server = ${lua(SERVER)} })`,
        '',
      ].join('\n'),
    );
    cleanups.push(() => {
      fs.writeFileSync(CONFIG, prev);
      rex(['config', 'reload']);
      fs.rmSync(state, { recursive: true, force: true });
    });
    rex(['config', 'reload']);
    const actions = rex(['actions', '--json']);
    expect(actions).toContain('workflow_open');

    const gates = JSON.parse(rex(['do', 'workflow_gates'])) as { message?: string; reason?: string; shown?: boolean };
    expect(gates.message).toBe('rex-wf: no gate is waiting on you');
    expect(gates.reason).toBe('no_client'); // asked for real; a pcall would have said "failed"
    expect(gates.shown).toBe(false);

    const blocked = JSON.parse(rex(['do', 'workflow_focus_blocked'])) as { message?: string; reason?: string };
    expect(blocked.message).toBe('rex-wf: nothing needs you right now');
    expect(blocked.reason).toBe('no_client');
    // Neither action started a daemon: no run was active.
    expect(fs.existsSync(path.join(state, 'daemon.pid'))).toBe(false);
  });

  it('2. rex-wf opens Home with 0, 1 and N runs; canvas picks the run only when there is exactly one', async () => {
    const e = makeEnv('m5a-home', linear(), { worker: { hang: true } });

    // 0 runs: Home, and `canvas` falls back to Home instead of failing.
    const home0 = openPane(e, [], 'home0');
    const s0 = await waitFor('home with no runs', () => {
      const s = capture(home0.block);
      return s.includes('Recent (0)') && s;
    });
    expect(s0).toMatch(/rex-wf · repo \(main\)/);
    expect(s0).toContain('Nothing needs you.');
    expect(s0).toContain('Running (0)');
    expect(s0).toContain('Workflows (1)');
    expect(s0).toMatch(/✓ wf/);
    expect(s0).toContain('From template…');
    const canvas0 = openPane(e, ['canvas'], 'canvas0');
    await waitFor('canvas falls back to Home with no runs', () => capture(canvas0.block).includes('Running (0)'));
    // q quits Home and the pane's program ends cleanly.
    press(home0.block, 'q');
    await waitFor('home quits (its pane closes)', () => {
      try {
        capture(home0.block);
        return false;
      } catch {
        return true;
      }
    });

    // 1 run: Home lists it; `canvas` opens that run's canvas.
    await startHangingRun(e, 'm5a-one');
    const home1 = openPane(e, [], 'home1');
    await waitFor('home with one run', () => {
      const s = capture(home1.block);
      return s.includes('Running (1)') && s.includes('m5a-one');
    });
    const canvas1 = openPane(e, ['canvas'], 'canvas1');
    await waitFor('canvas opens the single run', () => {
      const s = capture(canvas1.block);
      return s.includes('worker') && !s.includes('Running (1)');
    });

    // N runs: Home lists both; `canvas` falls back to Home.
    await startHangingRun(e, 'm5a-two');
    await waitFor('home picks up the second run', () => capture(home1.block).includes('Running (2)'), 15_000);
    const canvasN = openPane(e, ['canvas'], 'canvasN');
    await waitFor('canvas falls back to Home with several runs', () => {
      const s = capture(canvasN.block);
      return s.includes('Running (2)') && s.includes('m5a-one') && s.includes('m5a-two');
    });
  }, 180_000);
});
