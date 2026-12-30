import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { graphOfRun } from '../../src/canvas/graphModel.ts';
import { buildScene } from '../../src/canvas/renderer.ts';
import { DemoDriver } from '../../src/cli/demo.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { later } from './helpers/decision.ts';

const ref = { run_id: 'demo', expected_repo: '/demo', expected_started_at: '2026-01-01T00:00:00.000Z' };
const SEEN = { expected_iter: 1, expected_holds: [] };
const approval = { ...ref, node: 'gate', iter: 1, choice: 'approved' };
let dir: string;
let driver: DemoDriver;
let snap: RunSnapshot;
const get = (id: string) => snap.nodes.find((n) => n.id === id)!;

beforeEach(async () => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-sample-'));
  driver = new DemoDriver(dir, 100);
  await driver.subscribeCanvas('demo', 'canvas', (s) => { snap = s; });
});
afterEach(() => {
  driver.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('demo', () => {
  it('advances the real monitor snapshots and waits at the check and the SHA-pinned gate', async () => {
    const first = snap;
    expect(get('coder').status).toBe('working');
    vi.advanceTimersByTime(100);
    expect(get('test').status).toBe('working');
    expect(first.nodes[1]!.status).toBe('working');
    vi.advanceTimersByTime(60_000);
    expect(get('test')).toMatchObject({ status: 'needs you', iter: 1, manual_ports: ['ok'] });
    expect(snap.holds[0]?.reason).toBe('check_failed');
    expect(fs.readFileSync(get('test').artifact!, 'utf8')).toContain('FAIL');
    expect(fs.readFileSync(get('test').artifacts![0]!, 'utf8')).toContain('Team inbox');
    await expect(driver.call('gate_decide', approval)).rejects.toThrow();
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'retry' });
    expect(get('test')).toMatchObject({ status: 'working', iter: 2, artifact: null });
    vi.advanceTimersByTime(60_000);
    expect(get('gate').status).toBe('waiting on you');
    expect(snap.holds).toEqual([]);
    const firstStep = await driver.call('gate_decide', approval);
    if (firstStep.ok) throw new Error('missing confirmation');
    const info = firstStep.needs_confirm;
    expect(info.text).toMatch(/Approve: [a-f0-9]{10} \(2 commits over main\); tests: passed/);
    expect(info.overrides).toEqual([]);
    expect(info.integration_sha).toHaveLength(40);
    expect(await driver.call('gate_decide', { ...approval, confirm_sha: 'wrong' })).toEqual(firstStep);
    await expect(driver.call('gate_decide', { ...approval, iter: 2, confirm_sha: info.integration_sha, audit_version: info.audit_version })).rejects.toThrow();
    expect(get('land').status).toBe('not reached');
    expect(await driver.call('gate_decide', { ...approval, confirm_sha: info.integration_sha, audit_version: info.audit_version })).toEqual({ ok: true });
    expect(get('land').status).toBe('working');
    vi.advanceTimersByTime(100);
    expect(snap.state).toBe('ended');
    expect(get('end').finished_at).toBeTruthy();
    await expect(driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'retry' })).rejects.toThrow();
  });

  it('hands over from step to step as a real run does: each time once, and never for a retry or a rejection', async () => {
    const sent = () => snap.transitions!.map((t) => `${t.sequence} ${t.kind} ${snap.edges.find((e) => e.id === t.edgeId)!.from}#${t.fromIteration} ${snap.edges.find((e) => e.id === t.edgeId)!.to}`);
    const fed = (id: string) => get(id).arrivals!.map((a) => `${snap.edges.find((e) => e.id === a.edgeId)!.from}#${a.fromIteration}`);
    const expected = ['1 forward start#1 coder'];
    expect(sent()).toEqual(expected);
    expect([fed('coder'), fed('test')]).toEqual([['start#1'], []]);
    vi.advanceTimersByTime(200);
    expected.push('2 forward coder#1 test');
    expect(sent()).toEqual(expected);
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'retry' });
    expect(sent()).toEqual(expected);
    expect([get('test').iter, fed('test')]).toEqual([2, ['coder#1']]);
    vi.advanceTimersByTime(100);
    expected.push('3 forward test#2 gate');
    expect(sent()).toEqual(expected);
    expect(fed('gate')).toEqual(['test#2']);
    const ask = await driver.call('gate_decide', approval);
    expect(sent()).toEqual(expected); // still to be confirmed
    await driver.call('gate_decide', { ...approval, confirm_sha: 'deca7ed123456789012345678901234567890abc', audit_version: ask.ok ? null : ask.needs_confirm.audit_version });
    expected.push('4 forward gate#1 land');
    expect(sent()).toEqual(expected);
    vi.runAllTimers();
    expect(sent()).toEqual([...expected, '5 forward land#1 end']);

    driver = new DemoDriver(fs.mkdtempSync(path.join(dir, 'again-')), 100);
    await driver.subscribeCanvas('demo', 'canvas', (s) => { snap = s; });
    vi.advanceTimersByTime(200);
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'complete', port: 'ok' });
    const byHand = ['1 forward start#1 coder', '2 forward coder#1 test', '3 forward test#1 gate'];
    expect(sent()).toEqual(byHand);
    await driver.call('gate_decide', { ...approval, choice: 'rejected' });
    expect(sent()).toEqual(byHand);
  });

  it('never describes an override as passed, and rejection never lands', async () => {
    vi.advanceTimersByTime(200);
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'complete', port: 'ok' });
    expect(await driver.call('gate_decide', approval)).toMatchObject({
      ok: false, needs_confirm: { tests: { status: 'failed' }, text: expect.stringContaining('tests: failed; overrides: manual_complete test @') },
    });
    await driver.call('gate_decide', { ...approval, choice: 'rejected' });
    vi.runAllTimers();
    expect(snap.state).toBe('ended');
    expect(get('land').status).toBe('not reached');
  });

  it('supports pause, resume, stop and cleanup without outstanding timers', async () => {
    await driver.call('pause', ref);
    vi.advanceTimersByTime(5000);
    expect(get('coder').status).toBe('working');
    await driver.call('resume', ref);
    vi.advanceTimersByTime(200);
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action: 'clear' });
    await driver.call('stop', ref);
    expect(snap.state).toBe('ended');
    expect(get('test').status).toBe('cancelled');
    driver.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the sample log and diff inline for v and Enter without a Rex pane or daemon', async () => {
    vi.stubEnv('REX_BLOCK', undefined);
    const app = new CanvasApp('demo') as any;
    app.simulated = true;
    app.term.write = vi.fn();
    app.rex = { sessionOf: vi.fn() };
    vi.advanceTimersByTime(200);
    app.update(snap);
    for (const key of [{ kind: 'char', ch: 'v' }, { kind: 'key', name: 'enter' }]) {
      await app.onKey(key);
      expect(app.mode.kind).toBe('file');
      expect(app.scr.dump()).toMatch(/FAIL title[\s\S]+diff\.patch/);
      await app.onKey({ kind: 'key', name: 'esc' });
    }
    expect(app.rex.sessionOf).not.toHaveBeenCalled();
  });

  it.each([['retry', 'passed'], ['complete', 'FAILED']] as const)('lands from the card after %s: tests %s, and only the commit shown', async (action, tests) => {
    const app = new CanvasApp('demo') as any;
    app.simulated = true;
    app.term.write = vi.fn();
    const call = vi.spyOn(driver, 'call');
    app.ipc = driver;
    await driver.subscribeCanvas('demo', 'canvas', (s) => { snap = s; app.update(s); });
    vi.advanceTimersByTime(200);
    await driver.call('recover', { ...ref, ...SEEN, node: 'test', action, ...(action === 'complete' ? { port: 'ok' } : {}) });
    vi.advanceTimersByTime(100);
    call.mockClear();
    expect(app.current()).toBe('gate');
    const key = (k: object) => app.onKey({ ctrl: false, alt: false, ...k });
    await key({ kind: 'key', name: 'enter' });
    expect(app.scr.dump()).toContain('Your decision · Review diff · iter 1');
    expect(app.scr.dump()).toContain('Test title: ok');
    expect(call).not.toHaveBeenCalled();
    await key({ kind: 'char', ch: 'y' });
    expect(call).not.toHaveBeenCalled();
    later();
    await key({ kind: 'key', name: 'enter' });
    expect(app.scr.dump()).toContain(`Confirm deca7ed123 · tests ${tests}`);
    expect(app.scr.dump()).toContain('2 commits over main');
    expect(app.scr.dump().includes('manual_complete test @ deca7ed123')).toBe(tests === 'FAILED');
    expect(get('land').status).toBe('not reached');
    later();
    await key({ kind: 'char', ch: 'y' });
    expect(app.mode.kind).toBe('normal');
    expect(get('land').status).toBe('working');
    expect(call.mock.calls.map(([, p]) => (p as { confirm_sha?: string }).confirm_sha)).toEqual([null, 'deca7ed123456789012345678901234567890abc']);
  });

  it('lays out its steps on one straight spine without snaking arrows', () => {
    expect(snap.nodes.every((n) => n.ui === undefined)).toBe(true);
    const scene = buildScene(graphOfRun(snap, null, Date.now()), { cols: 140 });
    for (const r of scene.routes) {
      expect(new Set(r.points.map(([, y]) => y)).size, r.edge.id).toBe(1);
    }
  });

  it('refuses non-TTY input outside Git with a readable hint, no escape sequences or files', () => {
    const result = spawnSync(process.execPath, [path.resolve('src/cli/index.ts'), 'demo', '--fast'], {
      cwd: dir, encoding: 'utf8', env: { PATH: '', HOME: dir, TMPDIR: dir, REX_WF_STATE_DIR: path.join(dir, 'state') },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('interactive terminal');
    expect(fs.readdirSync(dir).sort()).toEqual(['diff.patch', 'failed.log', 'passed.log']);
  });
});
