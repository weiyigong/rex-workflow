/** The record of a release verification: what makes it a failure, and what it may not keep to itself. No suite is run here. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseResult } from '../../scripts/caseReport.ts';
import { leftoversOf, pidsOf } from '../../scripts/leftovers.ts';
import { type Environment, type ManifestInput, type SuiteRun, buildManifest, manifestMarkdown } from '../../scripts/releaseManifest.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const environment: Environment = { commit: 'c'.repeat(40), dirty: [], app_version: '0.1.0', build: 'cccccccccccc', rex_version: '1.1.0-preview.4', rex_api_revision: 69, node: 'v26.11.1', pnpm: '12.18.0', platform: 'darwin arm64' };
const cases = (o: Partial<CaseResult> = {}): CaseResult => ({ requested: 2, executed: 2, passed: 2, failed: 0, skipped: 0, unexercised: 0, failures: [], skips: [], gaps: [], problems: [], ...o });
const suite = (name: string, o: Partial<SuiteRun> = {}): SuiteRun => ({ suite: name, server: 'no-fs', exit_code: 0, duration_s: 3, cases: cases(), leftovers: { processes: [], sockets: [] }, log: `/out/${name}.log`, ...o });
const build = (runs: SuiteRun[], o: Partial<ManifestInput> = {}) => {
  const names = runs.map((r) => r.suite);
  return buildManifest({ scope: 'full', started_at: 'A', finished_at: 'B', environment, typecheck: { ok: true, log: '/out/tsc.log' }, runs, requested: names, available: names, after: environment, ...o });
};

describe('the manifest', () => {
  it('is complete when all there is passed on a clean commit', () => {
    const m = build([suite('core and unit', { server: 'none' }), suite('ux8', { server: 'fs' })]);
    expect(m).toMatchObject({ version: 1, result: 'pass', complete: true, problems: [], notes: [], left_out: [], totals: { requested: 4, executed: 4, passed: 4, failed: 0, skipped: 0, unexercised: 0 } });
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
    const md = manifestMarkdown(m);
    for (const s of [environment.commit, 'API 69', 'v26.11.1, 12.18.0', '| ux8 | 2 | 2 | 2 | 0 | 0 | 0 | fs | passed | 3 s |', 'no process, no socket']) expect(md).toContain(s);
  });

  it.each<[string, SuiteRun, string, RegExp]>([
    ['a failure', suite('m1a', { exit_code: 1, cases: cases({ passed: 1, failed: 1, problems: ['1 of 2 cases failed: x'] }) }), 'failed', /^m1a: 1 of 2 cases failed: x$/],
    ['a case that skipped itself', suite('m1a', { exit_code: 1, cases: cases({ executed: 1, passed: 1, skipped: 1, problems: ['1 of 2 cases did not run: x'] }) }), 'failed', /did not run: x/],
    ['no report', suite('m1a', { exit_code: 1, cases: null }), 'not_run', /it left no report/],
    ['a runner that failed after its cases passed', suite('m1a', { exit_code: 143 }), 'failed', /exit code 143, although its cases passed/],
    ['a process that goes on', suite('m1a', { leftovers: { processes: [{ pid: 7, command: 'node daemon' }], sockets: ['/tmp/x/daemon.sock'] } }), 'failed', /left 1 processes and 1 sockets behind/],
  ])('fails on %s', (_name, run, status, problem) => {
    const m = build([suite('ux7'), run]);
    expect(m).toMatchObject({ result: 'fail', complete: false, problems: [expect.stringMatching(problem)] });
    expect(m.suites.map((s) => s.status)).toEqual(['passed', status]);
    expect(manifestMarkdown(m)).toMatch(/^# Release verification: FAIL/);
  });

  it('fails without a suite that was asked for, with a type error, and when the checkout changed under it', () => {
    expect(build([suite('ux7')], { requested: ['ux7', 'ux8'] }).problems).toEqual(['ux8 was asked for and did not run']);
    expect(build([suite('ux7')], { typecheck: { ok: false, log: '' } }).problems).toEqual(['typecheck failed']);
    expect(build([suite('ux7')], { after: { commit: environment.commit, build: 'cccccccccccc-dirty.1' } }).problems).toEqual([expect.stringMatching(/changed meanwhile/)]);
  });

  it('tells what was not checked, which is no failure, and never calls that complete by its scope alone', () => {
    const m = build([suite('m3b', { cases: cases({ passed: 1, unexercised: 1, gaps: [{ name: 'g > pixels', why: 'no graphics | here' }] }) })], { scope: 'partial', available: ['m3b', 'ux8'] });
    expect(m).toMatchObject({ result: 'pass', complete: false, left_out: ['ux8'], totals: { requested: 2, executed: 2, passed: 1, unexercised: 1 } });
    expect(m.notes).toEqual([expect.stringMatching(/^1 cases passed without checking all/), 'not asked for: ux8']);
    expect(manifestMarkdown(m)).toContain('- m3b: g > pixels: no graphics | here');
    for (const o of [{ dirty: ['src/a.ts'] }, { commit: 'unknown' }]) expect(build([suite('ux7')], { environment: { ...environment, ...o }, after: { ...environment, ...o } }), JSON.stringify(o)).toMatchObject({ result: 'pass', complete: false, notes: [expect.any(String)] });
    expect(build([suite('ux7')], { scope: 'quick' }).complete).toBe(false);
  });
});

describe('what is left behind', () => {
  let dir: string;
  beforeEach(() => void (dir = fs.realpathSync(fs.mkdtempSync('/tmp/rexwf-left-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is known by the folder, under either of its names, and never by one that only begins like it', () => {
    const ps = ['  11 node x --at /private/tmp/w.ab/run', ' 12 node HOME=/tmp/w.ab', '13 node /tmp/w.abc/run', '14 node', '11 /private/tmp/w.ab', '15 rex unix:///tmp/w.ab-2/s'].join('\n');
    expect(pidsOf(ps, ['/private/tmp/w.ab'])).toEqual([11, 12]);
    expect(pidsOf(ps, [])).toEqual([]);
  });

  it('is a socket that answers and the process that listens there, not the file of one that is gone', async () => {
    const [live, stale] = [path.join(dir, 'live.sock'), path.join(dir, 'stale.sock')];
    // Killed, a server leaves its file.
    const code = 'const s = require("node:net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))';
    spawnSync(process.execPath, ['-e', code, stale]);
    expect(fs.statSync(stale).isSocket()).toBe(true);
    expect(await leftoversOf([dir], 0)).toEqual({ processes: [], sockets: [] });
    const server = net.createServer().listen(live);
    await new Promise((r) => server.once('listening', r));
    try {
      expect((await leftoversOf([dir], 0)).sockets).toEqual([live]);
    } finally {
      server.close();
    }
    expect(await leftoversOf([path.join(dir, 'gone')], 0)).toEqual({ processes: [], sockets: [] });
    expect(await leftoversOf([], 0)).toEqual({ processes: [], sockets: [] });
  });

  it('is a process that has the folder in its environment alone, which is not told', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { REX_WF_STATE_DIR: dir, SECRET: 'hush' }, cwd: os.tmpdir(), stdio: 'ignore' });
    try {
      await new Promise((r) => child.once('spawn', r));
      const { processes } = await leftoversOf([dir], 0);
      expect(processes.map((p) => p.pid)).toEqual([child.pid]);
      expect(processes[0]!.command).toContain('setInterval');
      expect(JSON.stringify(processes)).not.toContain('hush');
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    expect((await leftoversOf([dir])).processes).toEqual([]);
  });
});

it('verify-release refuses what it does not know, before it runs anything', () => {
  for (const args of [['--quick', '--full'], ['--only=ux7'], ['--full', '--only=nope'], ['--full', '--only='], ['--fast'], ['--full', '--jobs=0']]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-release.mjs'), ...args], { encoding: 'utf8' });
    expect([r.status, r.stdout], args.join(' ')).toEqual([2, '']);
    expect(r.stderr).toMatch(/usage: verify-release/);
  }
});
