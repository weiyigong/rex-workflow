/** Which e2e files run-project-cases.sh gives a server with file methods, and which skipped cases it lets pass. No Rex is started here: `rex` is a stand-in. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type VitestCase, caseName, readCases } from '../../scripts/caseReport.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const E2E = path.join(ROOT, 'test', 'e2e');
const [UX7, UX8, UX4A] = ['ux7', 'ux8', 'ux4a'].map((n) => path.join(E2E, `${n}.test.ts`)) as [string, string, string];
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-runner-')));
  fs.writeFileSync(path.join(dir, 'rex'), `#!/bin/sh\necho "$@" >> '${path.join(dir, 'asked')}'\nexit 1\n`, { mode: 0o755 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Null: refused before there is a server. Else how the server would have been started. */
function run(...args: string[]): string | null {
  const r = spawnSync('/bin/sh', [path.join(E2E, 'run-project-cases.sh'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeout: 20_000 });
  const work = /^Project case evidence in (\/\S*\/rex-wf-cases\.\w+)$/m.exec(r.stdout)?.[1];
  if (work) fs.rmSync(work, { recursive: true, force: true });
  if (r.status === 2) return null;
  expect(r.status, r.stderr).toBe(1); // that server never came
  return fs.readFileSync(path.join(dir, 'asked'), 'utf8').split('\n').find((l) => l.startsWith('server run'))!;
}

it('gives file methods to ux7 or ux8 alone, however their path is written', () => {
  const link = path.join(dir, 'other-name.test.ts');
  fs.symlinkSync(UX8, link);
  for (const f of [UX7, UX8, 'test/e2e/../e2e/ux8.test.ts', link]) {
    fs.rmSync(path.join(dir, 'asked'), { force: true });
    expect(run(f), f).not.toContain('--no-fs');
  }
});

it('takes the words of -t for no file', () => {
  for (const args of [['-t', 'ux8.1 · a run', UX8], [UX8, '--testNamePattern', 'a b'], [UX8, '--testNamePattern=a b'], [UX8, '-t=a b']]) {
    fs.rmSync(path.join(dir, 'asked'), { force: true });
    expect(run(...args), args.join(' ')).not.toContain('--no-fs');
  }
});

it('gives them to no other file, also not to one that is only called like that', () => {
  const same = path.join(dir, 'ux8.test.ts');
  fs.writeFileSync(same, '');
  for (const args of [[UX4A], [same], [same, UX4A]]) {
    fs.rmSync(path.join(dir, 'asked'), { force: true });
    expect(run(...args), args.join(' ')).toContain('--no-fs');
  }
});

it('refuses either of them with anything else', () => {
  const link = path.join(dir, 'other-name.test.ts');
  fs.symlinkSync(UX8, link);
  for (const args of [[UX7, UX8], [UX8, UX4A], [link, UX4A], [link, UX7], ['test/e2e'], ['--reporter=dot'], ['--testNamePattern=x'], [UX4A, '-t'], [UX4A, '-t', ''], [UX4A, '-t', 'x', '--testNamePattern=y']]) expect(run(...args), args.join(' ')).toBeNull();
  expect(fs.existsSync(path.join(dir, 'asked'))).toBe(false);
});

describe('a case that skips itself', () => {
  /** A checkout of its own, with the runner and one test file: these cases skip themselves on purpose, and nobody else may find them. */
  let own: string;
  beforeEach(() => {
    own = path.join(dir, 'checkout');
    fs.mkdirSync(path.join(own, 'test', 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(own, 'scripts'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(own, 'node_modules'));
    for (const f of ['test/e2e/run-project-cases.sh', 'scripts/caseReport.ts']) fs.copyFileSync(path.join(ROOT, f), path.join(own, f));
    fs.writeFileSync(path.join(own, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(own, 'vitest.config.ts'), `export default { cacheDir: '.cache', test: { include: ['test/e2e/*.test.ts'] } };\n`);
    for (const f of ['ux7', 'ux8']) fs.writeFileSync(path.join(own, 'test', 'e2e', `${f}.test.ts`), '');
    fs.writeFileSync(path.join(own, 'test', 'e2e', 'some.test.ts'), `
      import { describe, expect, it } from 'vitest';
      describe('group', () => {
        it('alpha runs', () => {
          expect(process.env.REXWF_E2E_INSTANCE).toBe('stand-in');
          expect(Object.keys(process.env).filter((k) => /^GIT_|^REX_WF_(BIN|REX_BIN|NODE_BIN|RUN)$/.test(k))).toEqual([]);
        });
        it.skipIf(true)('alpha needs more', () => {});
        it.skip('beta is off', () => {});
        it('beta finds out late', (ctx) => { ctx.skip('not here'); });
        it('gamma runs', () => {});
        it('gamma sees half', ({ task }) => { task.meta.unexercised = 'no graphics'; });
        it.todo('delta is to come');
        it('delta runs', () => {});
      });
      describe.skipIf(true)('elsewhere', () => { it('epsilon', () => {}); });
      it('epsilon runs', () => {});
      describe('numbers', () => { it('5.0 now', () => {}); it('n5', () => {}); it('1x0', () => {}); });
      describe('outer', () => { describe('', () => { it.skip('unnamed off', () => {}); it('unnamed runs', () => {}); }); });
    `);
    // A server that is there, and says who it is.
    fs.writeFileSync(path.join(dir, 'rex'), `#!/bin/sh
case "$*" in
  "server run"*) while [ "$1" != --listen ]; do shift; done; exec '${process.execPath}' -e 'require("node:net").createServer().listen(process.argv[1].slice(7))' "$2" ;;
  *whoami*) echo '{"instance_id":"stand-in"}' ;;
esac
`, { mode: 0o755 });
  });

  function ask(...pattern: string[]) {
    // As from a Git hook, in a pane of another rex-wf.
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GIT_DIR: '/elsewhere/.git', GIT_INDEX_FILE: '/elsewhere/index', GIT_CONFIG_COUNT: '0', REX_WF_BIN: '/elsewhere/rex-wf', REX_WF_RUN: 'r1' };
    for (const k of Object.keys(env)) if (k.startsWith('VITEST')) delete env[k];
    const r = spawnSync('/bin/sh', [path.join(own, 'test', 'e2e', 'run-project-cases.sh'), 'test/e2e/some.test.ts', ...pattern], { encoding: 'utf8', env, timeout: 60_000 });
    const work = /^Project case evidence in (\/\S*\/rex-wf-cases\.\w+)$/m.exec(r.stdout)?.[1];
    if (work) fs.rmSync(work, { recursive: true, force: true });
    return r;
  }

  it('fails the run when the pattern matches it, however it was skipped, although another one passes', () => {
    for (const [args, left] of [
      [['-t', 'alpha'], 'group > alpha needs more'],
      [['--testNamePattern=group > alpha'], 'group > alpha needs more'],
      [['-t', 'gamma runs|beta is off'], 'group > beta is off'],
      [['-t', 'gamma runs|finds out late'], 'group > beta finds out late'],
      [['-t', 'delta'], 'group > delta is to come'],
      [['-t', 'epsilon'], 'elsewhere > epsilon'],
      [['-t', '^outer >  > unnamed'], 'outer >  > unnamed off'],
    ] as const) {
      const r = ask(...args);
      expect(r.stdout, args.join(' ')).toMatch(/Tests .*1 passed/);
      expect([r.status, r.stderr], args.join(' ')).toEqual([1, expect.stringContaining(`cases did not run: ${left}\n`)]);
    }
  }, 120_000);

  it('lets the run pass when only cases that the pattern does not match were left out, and says what was not checked', () => {
    const r = ask('-t', 'runs$');
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).toMatch(/Tests .*5 passed/);
    const half = ask('--testNamePattern', 'gamma');
    expect(half.status, half.stderr).toBe(0);
    expect(half.stdout).toContain('unexercised: group > gamma sees half: no graphics');
  }, 60_000);

  it('takes a pattern that looks like a number for a pattern', () => {
    const some = ask('-t', '5.0');
    expect([some.status, some.stderr]).toEqual([0, '']);
    expect(some.stdout).toMatch(/Tests .*1 passed/);
    const any = ask('-t', '1.0'); // a point is any character, and `1` alone is no match
    expect([any.status, any.stderr]).toEqual([0, '']);
    expect(any.stdout).toMatch(/Tests .*1 passed/);
    const none = ask('-t', '7'); // Vitest would run all of them for a number that it takes for none
    expect([none.status, none.stderr]).toEqual([1, expect.stringContaining('no case passed that matches 7')]);
  }, 60_000);

  it('fails a run in which nothing matches, and one without a pattern', () => {
    const none = ask('-t', 'group alpha'); // Vitest joins the names with " > "
    expect([none.status, none.stderr]).toEqual([1, expect.stringContaining('no case passed that matches group alpha')]);
    const all = ask();
    expect([all.status, all.stderr]).toEqual([1, expect.stringContaining('6 of 15 cases did not run')]);
  }, 60_000);
});

describe('the report', () => {
  const one = (title: string, status: string, more: Partial<VitestCase> = {}): VitestCase => ({ ancestorTitles: ['g'], title, status, ...more });
  const report = (...assertionResults: VitestCase[]) => ({ testResults: [{ name: '/x/a.test.ts', status: assertionResults.some((t) => t.status === 'failed') ? 'failed' : 'passed', assertionResults }] });

  it('matches the names as Vitest does, and counts each case once', () => {
    expect(caseName(one('a', 'passed'))).toBe('g > a');
    expect(caseName(one('a', 'passed', { ancestorTitles: ['g', ''] }))).toBe('g >  > a');
    const r = readCases(report(one('a', 'passed'), one('b', 'failed'), one('c', 'skipped'), one('d', 'todo'), one('e', 'passed', { meta: { unexercised: 'why' } }), one('f', 'pending')));
    expect(r).toMatchObject({ requested: 6, executed: 3, passed: 1, failed: 1, skipped: 3, unexercised: 1, failures: ['g > b'], skips: ['g > c', 'g > d', 'g > f'], gaps: [{ name: 'g > e', why: 'why' }] });
    expect(r.passed + r.failed + r.skipped + r.unexercised).toBe(r.requested);
    expect(readCases(report(one('a', 'passed'), one('b', 'skipped')), 'g > a').problems).toEqual([]);
    expect(readCases(report(one('a', 'passed'), one('b', 'skipped')), 'g a|a$').problems).toEqual([]);
    expect(readCases(report(one('n1', 'passed'), one('other', 'passed'), one('0', 'passed')), '0').problems).toEqual(['2 cases ran that 0 does not match: g > n1; g > other']);
    expect(readCases(report(one('n1', 'passed')), '1.0').problems).toEqual(['1 cases ran that 1.0 does not match: g > n1', 'no case passed that matches 1.0']);
  });

  it('is no success without a case that passed, or with a file that did not load', () => {
    expect(readCases(report()).problems).toEqual(['no case passed']);
    expect(readCases(report(one('a', 'skipped'))).problems).toEqual(['1 of 1 cases did not run: g > a', 'no case passed']);
    expect(readCases(report(one('a', 'passed', { meta: { unexercised: 'why' } }))).problems).toEqual([]); // told apart, and no failure
    const broken = { testResults: [...report(one('a', 'passed')).testResults, { name: '/x/b.test.ts', status: 'failed', message: 'Cannot find module\nmore', assertionResults: [] }] };
    expect(readCases(broken).problems).toEqual(['b.test.ts failed: Cannot find module']);
  });
});
