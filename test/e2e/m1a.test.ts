/**
 * M1a acceptance tests (IMPLEMENTATION_PLAN §M1a) against an isolated Rex server.
 * Run: REXWF_E2E_SERVER=unix:///…/iso/rex.sock REXWF_LIVE_INSTANCE=<live id> pnpm vitest run test/e2e
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, cli, daemonPid, events, fakeLog, isolatedServerOk, linear, makeEnv, status, teardown, waitFor, SERVER } from './harness.ts';
import { execFileSync } from 'node:child_process';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function start(e: Env, runId: string, input = 'write a haiku'): Promise<void> {
  const r = await cli(e, ['run', 'wf', '--input', input, '--run-id', runId]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, runId));
}

describe.skipIf(!ok)('M1a acceptance (isolated Rex server)', () => {
  it('1. linear run survives a daemon kill; `rex-wf done` autostarts it; no duplicate prompts; summary.md', async () => {
    const e = makeEnv('crash', linear(), { worker: { delay: 5 } });
    const runId = 'crash-run';
    await start(e, runId);
    await waitFor('worker spawned', () => events(e, runId).some((x) => x.t === 'spawn_done' && x.node === 'worker'));
    const pid = daemonPid(e);
    expect(pid).toBeTruthy();
    process.kill(pid!, 'SIGKILL');
    await waitFor('daemon dead', () => daemonPid(e) === null, 5000);
    // The fake agent finishes ~5 s after spawn and calls `rex-wf done`, which autostarts the daemon.
    await waitFor('run ended', () => events(e, runId).some((x) => x.t === 'run_ended'), 45_000);
    const newPid = daemonPid(e);
    expect(newPid).toBeTruthy();
    expect(newPid).not.toBe(pid);
    const evs = events(e, runId);
    expect(evs.filter((x) => x.t === 'spawn_done' && x.node === 'worker')).toHaveLength(1);
    expect(evs.filter((x) => x.t === 'node_completed' && x.node === 'worker')).toHaveLength(1);
    expect(evs.filter((x) => x.t === 'node_activated' && x.node === 'check')).toHaveLength(1);
    expect(fakeLog(e).filter((x) => x.ev === 'prompt')).toHaveLength(1);
    const end = evs.find((x) => x.t === 'run_ended');
    expect(end && end.t === 'run_ended' && end.outcome).toBe('completed');
    const summary = fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', runId, 'engine', 'summary.md'), 'utf8');
    expect(summary).toMatch(/\| worker \| agent \| 1 \| done \|/);
    expect(summary).toMatch(/\| check \| shell \| 1 \| ok \|/);
    expect(summary).toMatch(/outcome: completed/);
    const report = fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', runId, 'nodes', 'report', 'iter-1', 'report.md'), 'utf8');
    expect(report).toContain('nodes/worker/iter-1/output.md');
  }, 90_000);

  it('2. quiet_after_sec flags a hung pane as quiet without killing it, and clears on activity', async () => {
    const e = makeEnv('quiet', linear({ quiet: 3 }), { worker: { hang: true } });
    const runId = 'quiet-run';
    await start(e, runId);
    const quiet = await waitFor('worker quiet', async () => {
      const s = await status(e, runId);
      const w = s.nodes.find((n) => n.id === 'worker');
      return w?.status === 'quiet' ? s : null;
    }, 30_000, 500);
    expect(quiet.state).toBe('paused'); // nothing else is running: the run waits on you
    expect(quiet.detail).toBe('needs you');
    const block = quiet.nodes.find((n) => n.id === 'worker')!.block_id!;
    // Pane is still alive.
    const proc = JSON.parse(execFileSync('rex', ['-S', SERVER, '--autostart=false', 'block', 'call', '-s', block, '-b', block, 'process', '-'], { input: '{}', encoding: 'utf8' }));
    expect(proc.foreground?.name).toBe('node');
    // Activity (status report) clears the flag automatically.
    execFileSync('rex', ['-S', SERVER, '--autostart=false', 'send', '-s', block, '-b', block, '--submit', 'ping'], { stdio: 'ignore' });
    await waitFor('worker working again', async () => (await status(e, runId)).nodes.find((n) => n.id === 'worker')?.status === 'working', 15_000, 300);
    expect(events(e, runId).some((x) => x.t === 'hold' && x.node === 'worker')).toBe(false);
  }, 90_000);

  it('3. pause stops scheduling (running agent continues); resume continues the run', async () => {
    const e = makeEnv('pause', linear(), { worker: { delay: 4 } });
    const runId = 'pause-run';
    await start(e, runId);
    await waitFor('worker spawned', () => events(e, runId).some((x) => x.t === 'spawn_done' && x.node === 'worker'));
    expect((await cli(e, ['pause', '--run', runId])).code).toBe(0);
    await waitFor('worker completed while paused', () => events(e, runId).some((x) => x.t === 'node_completed' && x.node === 'worker'), 30_000);
    await new Promise((r) => setTimeout(r, 2000));
    let evs = events(e, runId);
    expect(evs.some((x) => x.t === 'node_activated' && x.node === 'check')).toBe(false);
    const s = await status(e, runId);
    expect(s.state).toBe('paused');
    expect(s.detail).toBe('you paused');
    expect((await cli(e, ['resume', '--run', runId])).code).toBe(0);
    await waitFor('run ended', () => events(e, runId).some((x) => x.t === 'run_ended'), 30_000);
    evs = events(e, runId);
    const iPause = evs.findIndex((x) => x.t === 'run_paused');
    const iResume = evs.findIndex((x) => x.t === 'run_resumed');
    const iCheck = evs.findIndex((x) => x.t === 'node_activated' && x.node === 'check');
    expect(iPause).toBeGreaterThan(-1);
    expect(iCheck).toBeGreaterThan(iResume);
  }, 90_000);
});
