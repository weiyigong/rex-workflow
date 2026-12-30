/**
 * M1b acceptance tests (IMPLEMENTATION_PLAN §M1b), driven through the real canvas pane by keypresses
 * on an isolated Rex server. Same env as m1a.test.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, ROOT, SERVER, cli, events, fakeLog, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const capture = (block: string) => rex(['capture', '-s', block, '-b', block]);
const typeKeys = (block: string, text: string) => rex(['send', '-s', block, '-b', block, text]);
const pressKey = (block: string, ...keys: string[]) => rex(['send-key', '-s', block, '-b', block, ...keys]);
const api = (session: string, method: string, params: object) => JSON.parse(rex(['api', 'call', '-s', session, method, '-'], JSON.stringify(params)) || '{}');
const blocks = (session: string): { block_id: string; label?: string; window_id?: string; placement?: string }[] => {
  const r = api(session, 'session.list_blocks', { session_id: session });
  return r.blocks ?? r;
};

const m1b = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'templates', 'linear-m1b.json'), 'utf8'));

async function start(e: Env, runId: string): Promise<{ session: string; canvas: string }> {
  const r = await cli(e, ['run', 'wf', '--input', 'write a haiku', '--run-id', runId]);
  expect(r.code, r.stderr).toBe(0);
  cleanups.push(() => teardown(e, runId));
  const s = await waitFor('canvas up', async () => {
    const st = await status(e, runId);
    return st.canvas_block && capture(st.canvas_block).includes(runId) ? st : null;
  }, 20_000);
  return { session: s.rex_session!, canvas: s.canvas_block! };
}

/** Longer than a card takes for one long press: the same key is then pressed again. */
const apart = () => new Promise((r) => setTimeout(r, 2100));

const node = async (e: Env, runId: string, id: string) => (await status(e, runId)).nodes.find((n) => n.id === id)!;

/** The canvas info line (over the keys) names the node in use. */
const infoLine = (canvas: string): string => (capture(canvas).trimEnd().split('\n').at(-2) ?? '').trim();

/** Move the canvas selection onto `label` (Tab cycles nodes; the info line names the selection). */
async function select(canvas: string, label: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    if (infoLine(canvas).startsWith(`${label} `)) return;
    pressKey(canvas, 'tab');
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`could not select ${label}:\n${capture(canvas)}`);
}

describe.skipIf(!ok)('M1b acceptance (isolated Rex server)', () => {
  it('1. live canvas → focus worker → view output in floating pager → approve via 2-step confirm → report + summary', async () => {
    const e = makeEnv('m1b-gate', m1b(), { worker: { delay: 2 } });
    const runId = 'gate-run';
    const { session, canvas } = await start(e, runId);
    // Live state: the gate becomes pending and takes the canvas selection.
    await waitFor('gate pending in canvas', () => capture(canvas).includes('◆ your call'), 30_000);
    expect(capture(canvas)).toMatch(/gate-run · paused \(gate\)/);
    // The canvas raises a Rex attention record for the gate (and only it: the worker reports itself).
    const recs = () => JSON.parse(rex(['block', 'call', '-s', canvas, '-b', canvas, 'program_status', '-'], '{}')).records ?? [];
    await waitFor('gate record', () => recs().some((r: { id?: string; state?: string }) => r.id === 'gate/gate' && r.state === 'blocked'), 10_000);
    const worker = await node(e, runId, 'worker');
    expect(worker.status).toBe('done');

    // Focus the worker pane (Enter on an agent node).
    await select(canvas, 'worker');
    pressKey(canvas, 'enter');
    await waitFor('worker focused', () => api(session, 'session.view', { session_id: session }).active_window_id === blocks(session).find((b) => b.block_id === worker.block_id)?.window_id, 10_000);

    // View output.md in a floating pager over the canvas.
    const before = new Set(blocks(session).map((b) => b.block_id));
    typeKeys(canvas, 'v');
    const pager = await waitFor('floating pager', () => blocks(session).find((b) => !before.has(b.block_id))?.block_id, 10_000);
    await waitFor('pager shows output.md', () => capture(pager).includes('Handoff'), 10_000);
    typeKeys(pager, 'q');
    await waitFor('pager closed', () => !blocks(session).some((b) => b.block_id === pager), 10_000);

    // status says how to get to the decision, and the same command opens it.
    expect((await cli(e, ['status', '--run', runId])).stdout).toContain(`open it: rex-wf canvas --run ${runId} --node gate --iter 1 --pending-gate\n`);
    // Decide the gate: `y` opens its card with the choice selected, Space there asks to confirm, and only then `y` decides.
    await select(canvas, 'gate');
    typeKeys(canvas, 'y');
    await waitFor('card', () => capture(canvas).includes('Enter · Approve'), 10_000);
    typeKeys(canvas, 'y'); // selected it is already, and it stays at that
    await apart();
    expect(capture(canvas)).toContain('Enter · Approve');
    typeKeys(canvas, ' ');
    await waitFor('confirm', () => capture(canvas).includes('Publish the report?') && capture(canvas).includes('[ Confirm: Approve ]'), 10_000);
    await apart();
    expect(events(e, runId).some((x) => x.t === 'gate_decided')).toBe(false);
    typeKeys(canvas, 'y');
    await waitFor('run ended', () => events(e, runId).some((x) => x.t === 'run_ended'), 20_000);
    const dec = events(e, runId).find((x) => x.t === 'gate_decided');
    expect(dec).toMatchObject({ choice: 'approved', confirmed: true });
    const runDir = path.join(e.repo, '.rex-wf', 'runs', runId);
    expect(fs.readFileSync(path.join(runDir, 'nodes', 'report', 'iter-1', 'report.md'), 'utf8')).toContain('nodes/worker/iter-1/output.md');
    const summary = fs.readFileSync(path.join(runDir, 'engine', 'summary.md'), 'utf8');
    expect(summary).toMatch(/outcome: completed/);
    expect(summary).toMatch(/gate.*approved/);
    await waitFor('canvas shows ended', () => capture(canvas).includes('ended (completed)'), 10_000);
    await waitFor('gate record cleared', () => !recs().some((r: { id?: string }) => r.id === 'gate/gate'), 10_000);
  }, 120_000);

  it('2. closing the worker pane → r → Resume keeps the session id; r → Restart fresh starts a new one', async () => {
    const e = makeEnv('m1b-recover', m1b(), { worker: { hang: true } });
    const runId = 'recover-run';
    const { session, canvas } = await start(e, runId);
    await waitFor('worker spawned', () => events(e, runId).some((x) => x.t === 'spawn_done' && x.node === 'worker'));
    const first = (await node(e, runId, 'worker')).block_id!;
    const sid1 = events(e, runId).find((x) => x.t === 'spawn_intent' && x.node === 'worker')!;
    api(session, 'block.close', { session_id: session, block_id: first });
    await waitFor('dead_agent hold', async () => (await node(e, runId, 'worker')).holds?.some((h) => h.reason === 'dead_agent'), 30_000, 500);
    await waitFor('worker needs you in canvas', () => capture(canvas).includes('needs you'), 10_000);

    await select(canvas, 'worker');
    typeKeys(canvas, 'r');
    await waitFor('recovery menu', () => capture(canvas).includes('Recover worker'), 15_000);
    expect(capture(canvas)).toMatch(/\[1\] Resume session/);
    typeKeys(canvas, '1');
    await waitFor('resumed pane', async () => {
      const w = await node(e, runId, 'worker');
      return w.block_id && w.block_id !== first && w.status === 'working' ? w : null;
    }, 20_000);
    const intents = events(e, runId).filter((x) => x.t === 'spawn_intent' && x.node === 'worker');
    expect(intents).toHaveLength(2);
    expect(intents[1]!.t === 'spawn_intent' && intents[1]!.session_id).toBe(sid1.t === 'spawn_intent' && sid1.session_id);
    expect(intents[1]!.t === 'spawn_intent' && intents[1]!.key).toContain(':resume:');

    // Restart fresh: new session id, pointer re-delivered from disk.
    typeKeys(canvas, 'r');
    await waitFor('recovery menu', () => capture(canvas).includes('Recover worker'), 15_000);
    typeKeys(canvas, '2');
    await waitFor('restarted', () => events(e, runId).filter((x) => x.t === 'spawn_done' && x.node === 'worker').length === 3, 20_000);
    const all = events(e, runId).filter((x) => x.t === 'spawn_intent' && x.node === 'worker');
    const sid3 = all.at(-1)!.t === 'spawn_intent' ? (all.at(-1) as { session_id: string | null }).session_id : null;
    expect(sid3).toBeTruthy();
    expect(sid3).not.toBe(sid1.t === 'spawn_intent' && sid1.session_id);
    expect(events(e, runId).some((x) => x.t === 'node_reactivate' && x.node === 'worker' && x.reason === 'restart')).toBe(true);
    // The prompt lands in the pane a moment after spawn_done: wait for it rather than race it.
    await waitFor('third prompt delivered', () => fakeLog(e).filter((x) => x.ev === 'prompt').length >= 3, 15_000);
  }, 120_000);

  it('3. Complete manually on a stuck shell logs an override; it is forbidden on a gate', async () => {
    const wf = {
      version: 1,
      name: 'stuck-shell',
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'slow', type: 'shell', cwd: 'repo', cmd: 'sleep 600' },
        { id: 'gate', type: 'gate' },
        { id: 'done', type: 'end', outcome: 'completed' },
        { id: 'no', type: 'end', outcome: 'stopped' },
      ],
      edges: [
        { from: 'start.out', to: 'slow' },
        { from: 'slow.ok', to: 'gate' },
        { from: 'gate.approved', to: 'done' },
        { from: 'gate.rejected', to: 'no' },
      ],
    };
    const e = makeEnv('m1b-complete', wf);
    const runId = 'complete-run';
    const { canvas } = await start(e, runId);
    await waitFor('shell running', async () => (await node(e, runId, 'slow')).status === 'working', 20_000);
    await select(canvas, 'slow');
    typeKeys(canvas, 'r');
    await waitFor('recovery menu', () => /Complete manually → fire "ok"/.test(capture(canvas)), 15_000);
    const item = capture(canvas).match(/\[(\d)\] Complete manually → fire "ok"/)![1]!;
    typeKeys(canvas, item);
    await waitFor('gate pending', async () => (await node(e, runId, 'gate')).status === 'waiting on you', 15_000);
    const ov = events(e, runId).find((x) => x.t === 'override');
    expect(ov).toMatchObject({ kind: 'manual_complete', node: 'slow' });
    expect(events(e, runId).find((x) => x.t === 'node_completed' && x.node === 'slow')).toMatchObject({ manual: true, verdicts: ['ok'] });

    // Gates are never completed manually: canvas refuses, and so does the daemon.
    await waitFor('canvas shows gate pending', () => infoLine(canvas).startsWith('gate ') && infoLine(canvas).includes('your call'), 15_000);
    typeKeys(canvas, 'r');
    await waitFor('refusal', () => capture(canvas).includes('gates are decided, not recovered'), 15_000);
    const r = await cli(e, ['recover', 'gate', 'complete', '--port', 'approved', '--run', runId]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/gates cannot be completed manually/);

    // The key of a choice opens the card, even after the refused recovery, and rejects nothing yet.
    typeKeys(canvas, 'n');
    await waitFor('card', () => capture(canvas).includes('Enter · Write feedback'), 10_000);
    await apart();
    expect(events(e, runId).some((x) => x.t === 'gate_decided')).toBe(false);
    // Reject (feedback optional, sent empty with Ctrl-S) → summary lists the override.
    typeKeys(canvas, ' ');
    await waitFor('feedback', () => /Feedback for \w+ \(optional\)/.test(capture(canvas)), 15_000);
    typeKeys(canvas, '\x13');
    await waitFor('run ended', () => events(e, runId).some((x) => x.t === 'run_ended'), 15_000);
    const summary = fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', runId, 'engine', 'summary.md'), 'utf8');
    expect(summary).toMatch(/manual_complete slow/);
    expect(summary).toMatch(/outcome: stopped/);
  }, 90_000);
});
