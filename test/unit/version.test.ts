/** Which version and build a rex-wf says that it is, wherever it is asked from and however it got here. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DAEMON_FEATURES, PROTOCOL_VERSION } from '../../src/schema/ipc.ts';
import { APP_VERSION, buildId, readBuildId, readVersion, versionLine } from '../../src/version.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
let dir: string;
beforeEach(() => void (dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-version-')))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
/** Something that has the folders of a checkout. */
function code(root: string): string {
  for (const [rel, text] of Object.entries({ 'package.json': '{"version":"1.2.3"}', 'bin/rex-wf': 'x', 'src/a.ts': 'a', 'src/deep/b.ts': 'b', 'README.md': 'r' })) write(root, rel, text);
  return root;
}
const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function commit(root: string): string {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'one');
  return git(root, 'rev-parse', 'HEAD').slice(0, 12);
}

describe('rex-wf --version', () => {
  it.each(['--version', '-V'])('%s says it from any folder, through a link on PATH, and starts and writes nothing', (flag) => {
    fs.symlinkSync(path.join(ROOT, 'bin', 'rex-wf'), path.join(dir, 'rex-wf'));
    const state = path.join(dir, 'state');
    const r = spawnSync(path.join(dir, 'rex-wf'), [flag], { cwd: dir, encoding: 'utf8', env: { ...process.env, REX_WF_STATE_DIR: state, HOME: dir, REX_WF_REX_BIN: '/nonexistent/rex' } });
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).toBe(`rex-wf ${pkg.version} (build ${readBuildId()})\n`);
    expect(fs.readdirSync(dir)).toEqual(['rex-wf']);
  });

  it('says it in an export without .git, where there is no Git to ask either', () => {
    for (const rel of ['package.json', 'bin', 'src']) fs.cpSync(path.join(ROOT, rel), path.join(dir, 'export', rel), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'export', 'node_modules'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.symlinkSync(process.execPath, path.join(dir, 'bin', 'node'));
    for (const tool of ['readlink', 'dirname']) fs.symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), path.join(dir, 'bin', tool));
    const r = spawnSync(path.join(dir, 'export', 'bin', 'rex-wf'), ['--version'], { cwd: '/', encoding: 'utf8', env: { PATH: path.join(dir, 'bin'), HOME: dir } });
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).toMatch(new RegExp(`^rex-wf ${pkg.version.replaceAll('.', '\\.')} \\(build src-[0-9a-f]{12}\\)\n$`));
  });
});

describe('the build', () => {
  it('is that of this checkout, looked up once', () => {
    expect(APP_VERSION).toBe(pkg.version);
    expect(buildId()).toBe(buildId());
    expect(versionLine()).toBe(`rex-wf ${APP_VERSION} (build ${buildId()})`);
  });

  it('is the commit, and with changes in the code also what they are', () => {
    code(dir);
    const head = commit(dir);
    expect(readBuildId(dir)).toBe(head);
    write(dir, 'README.md', 'other words');
    write(dir, 'notes.txt', 'mine');
    expect(readBuildId(dir)).toBe(head); // no other code
    write(dir, 'src/a.ts', 'changed');
    const first = readBuildId(dir);
    expect(first).toMatch(new RegExp(`^${head}-dirty\\.[0-9a-f]{12}$`));
    write(dir, 'src/a.ts', 'changed again'); // a daemon that was started in between has another one
    expect(readBuildId(dir)).not.toBe(first);
    write(dir, 'src/a.ts', 'a');
    expect(readBuildId(dir)).toBe(head);
    write(dir, 'src/new.ts', 'n');
    expect(readBuildId(dir)).toMatch(/-dirty\./);
  });

  it('changes nothing in the checkout, and goes by no GIT_DIR of a hook', () => {
    code(dir);
    const head = commit(dir);
    write(dir, 'src/a.ts', 'a'); // the index is out of date, which a plain `git status` would put right
    const index = () => fs.statSync(path.join(dir, '.git', 'index')).mtimeMs;
    const before = index();
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(ROOT, 'nowhere');
    try {
      expect(readBuildId(dir)).toBe(head);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
    expect(index()).toBe(before);
  });

  it('is a hash of the code without .git, the same wherever that is and also inside another repository', () => {
    const [one, two] = [code(path.join(dir, 'one')), code(path.join(dir, 'outer', 'two'))];
    write(path.join(dir, 'outer'), 'x', 'x');
    commit(path.join(dir, 'outer'));
    expect(readBuildId(one)).toMatch(/^src-[0-9a-f]{12}$/);
    expect(readBuildId(two)).toBe(readBuildId(one));
    write(one, 'README.md', 'other words');
    expect(readBuildId(two)).toBe(readBuildId(one));
    write(one, 'src/deep/b.ts', 'c');
    expect(readBuildId(two)).not.toBe(readBuildId(one));
    fs.mkdirSync(path.join(two, '.git')); // broken: not the commit of the repository around it
    expect(readBuildId(two)).toMatch(/^src-/);
  });

  it('has something to say where there is nothing', () => {
    expect(readVersion(path.join(dir, 'gone'))).toBe('unknown');
    write(dir, 'package.json', '{ broken');
    expect(readVersion(dir)).toBe('unknown');
    expect(readBuildId(path.join(dir, 'gone'))).toMatch(/^src-/);
  });
});

it('the daemon can say so without another protocol, and the package names its pnpm', () => {
  expect(PROTOCOL_VERSION).toBe(4);
  expect(DAEMON_FEATURES).toContain('native_canvas');
  const [, pnpm] = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager)!;
  // Without it there, `pnpm install --frozen-lockfile` refuses: the lockfile would have to change.
  expect(fs.readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8')).toContain(`packageManagerDependencies:\n      pnpm:\n        specifier: ${pnpm}\n`);
});
