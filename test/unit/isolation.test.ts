/** The tests make repositories and commit in them. With a GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE of the caller, that must not be done in its repository. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { binPath } from '../../src/engine/ipcClient.ts';
import { withoutGit } from '../../src/version.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
let dir: string;
let outer: string;
/** As in a Git hook of `outer`, in a pane of another rex-wf. */
let hostile: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-iso-')));
  outer = path.join(dir, 'outer');
  fs.mkdirSync(outer);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@o', ...a], { cwd: outer, env: withoutGit(), stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(outer, 'mine.txt'), 'mine\n');
  git('add', '-A');
  git('commit', '-qm', 'mine');
  fs.writeFileSync(path.join(outer, 'mine.txt'), 'staged\n');
  git('add', '-A');
  const at = (...p: string[]) => path.join(outer, '.git', ...p);
  hostile = {
    ...process.env, GIT_DIR: at(), GIT_WORK_TREE: outer, GIT_INDEX_FILE: at('index'), GIT_OBJECT_DIRECTORY: at('objects'), GIT_COMMON_DIR: at(), GIT_ALTERNATE_OBJECT_DIRECTORIES: at('objects'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'injected', REX_WF_BIN: '/elsewhere/rex-wf',
  };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Every file of it, with its contents: refs, index, objects, configuration and work tree. */
const all = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name)).sort()
  .map((f) => `${path.relative(root, f)} ${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`);

describe('the repository of the caller', () => {
  it('would be the one that changes, without this', () => {
    const before = all(outer);
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'astray'], { cwd: repo, env: hostile, stdio: 'ignore' });
    expect(all(outer)).not.toEqual(before);
  });

  it('is left alone by the E2E harness, which makes one of its own, for this rex-wf', () => {
    const before = all(outer);
    const code = `const { makeEnv, git } = await import(${JSON.stringify(path.join(ROOT, 'test', 'e2e', 'harness.ts'))});
      const e = makeEnv('iso', { version: 1 });
      console.log(JSON.stringify({ repo: e.repo, bin: e.env.REX_WF_BIN, left: Object.keys(e.env).filter((k) => k.startsWith('GIT_')), log: git(e, 'log', '--format=%an %s') }));`;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { cwd: outer, env: { ...hostile, REXWF_E2E_DIR: path.join(dir, 'runs') }, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const made = JSON.parse(r.stdout);
    expect(made).toMatchObject({ bin: path.join(ROOT, 'bin', 'rex-wf'), left: [], log: expect.stringMatching(/^t init\s*$/) });
    expect(fs.existsSync(path.join(made.repo, '.git', 'HEAD'))).toBe(true);
    expect(all(outer)).toEqual(before);
  });

  it('is left alone by the unit tests, which are run from its hook here', () => {
    const before = all(outer);
    const env = { ...hostile };
    for (const k of Object.keys(env)) if (k.startsWith('VITEST')) delete env[k];
    const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'test/unit/smokeExample.test.ts', 'test/unit/version.test.ts', 'test/unit/storage.test.ts'], { cwd: ROOT, env, encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(all(outer)).toEqual(before);
  }, 120_000);

  it('and nothing of it is in the environment of a test', () => {
    expect(Object.keys(process.env).filter((k) => k.startsWith('GIT_'))).toEqual([]);
    expect(binPath()).toBe(path.join(ROOT, 'bin', 'rex-wf'));
  });
});
