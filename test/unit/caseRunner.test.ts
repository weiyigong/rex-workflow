/** Which e2e files run-project-cases.sh gives a server with file methods. No server is started here: `rex` is a stand-in. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const E2E = path.resolve(import.meta.dirname, '..', 'e2e');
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
  for (const args of [[UX7, UX8], [UX8, UX4A], [link, UX4A], [link, UX7], ['test/e2e'], ['--reporter=dot'], ['--testNamePattern=x']]) expect(run(...args), args.join(' ')).toBeNull();
  expect(fs.existsSync(path.join(dir, 'asked'))).toBe(false);
});
