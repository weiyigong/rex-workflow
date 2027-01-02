/**
 * Phase 4a: the script files that shell steps name are part of the plan. What a preview says of them, that
 * the plan's hash follows them, and that `run --expect-plan` refuses once one changed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { buildPreview, formatPreview, planSha } from '../../src/cli/preview.ts';
import { listScripts, runsItself, scriptDigests, scriptDrift } from '../../src/engine/scriptFiles.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

const BIN = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
let tmp = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-scripts-')));
});
afterEach(() => void vi.unstubAllEnvs());
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
let seq = 0;
function repo(files: Record<string, string | Buffer> = {}): string {
  const dir = path.join(tmp, `repo-${++seq}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [f, text] of Object.entries({ 'a.txt': 'x', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return dir;
}
const wf = (sh: object) => ({ version: 1, name: 'w', params: { s: 'scripts/x.sh' }, nodes: [{ id: 'start', type: 'start' }, { id: 's', type: 'shell', ...sh }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 's' }, { from: 's.ok', to: 'done' }, { from: 's.fail', to: 'done' }] });
const digests = (dir: string, sh: object, base: string | null = null, more: object = {}) => scriptDigests(WorkflowSchema.parse({ ...wf(sh), ...more }), { s: 'scripts/x.sh' }, dir, base).s;
const head = (dir: string) => git(dir, 'rev-parse', 'HEAD');
const commit = (dir: string) => (git(dir, 'add', '-A'), git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more'));
async function preview(dir: string, sh: object) {
  const file = path.join(dir, '.rex-wf', 'workflows', 'w.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(wf(sh)));
  return buildPreview({ repo: dir, source: { kind: 'file', path: file }, detect: () => [], rex: {} as never });
}

describe('what is known of a script file', () => {
  it('its bytes, whatever they are; where a link leads; what is no file', () => {
    const bin = Buffer.from([0, 255, 254, 128, 10]);
    const dir = repo({ 'scripts/x.sh': bin, 'pkg/y.py': 'y' });
    expect(digests(dir, { argv: ['bash', '{{params.s}}'] })).toEqual([{ path: 'scripts/x.sh', status: 'file', sha256: sha(bin) }]);
    expect(digests(dir, { argv: ['python3', 'y.py'], subdir: 'pkg' })).toEqual([{ path: 'pkg/y.py', status: 'file', sha256: sha('y') }]);
    expect(digests(dir, { argv: ['./scripts/x.sh'] })).toEqual([{ path: 'scripts/x.sh', status: 'file', sha256: sha(bin), not_executable: true }]);
    fs.symlinkSync('pkg/y.py', path.join(dir, 'link.py'));
    expect(digests(dir, { cmd: 'python3 link.py' })).toEqual([{ path: 'link.py', status: 'file', sha256: sha('y'), target: 'pkg/y.py' }]);
    fs.symlinkSync('nowhere', path.join(dir, 'dead.py'));
    expect(digests(dir, { cmd: 'python3 dead.py' })).toEqual([{ path: 'dead.py', status: 'missing', sha256: null, target: 'nowhere' }]);
    expect(digests(dir, { cmd: 'bash ./pkg' })).toEqual([{ path: 'pkg', status: 'not_a_file', sha256: null }]);
    execFileSync('mkfifo', [path.join(dir, 'pipe.sh')]);
    expect(digests(dir, { cmd: 'bash pipe.sh' })).toEqual([{ path: 'pipe.sh', status: 'not_a_file', sha256: null }]); // and does not wait for a writer
    fs.chmodSync(path.join(dir, 'scripts/x.sh'), 0);
    expect(digests(dir, { cmd: 'bash scripts/x.sh' })).toEqual([{ path: 'scripts/x.sh', status: 'unreadable', sha256: null }]);
  });

  it('one that the run is to create is not missing', () => {
    const dir = repo({ 'x.sh': 'x' });
    expect(digests(dir, { cmd: './gen.sh' })![0]!.status).toBe('missing');
    for (const cwd of ['integration', 'worktree:a', 'run', 'iteration']) expect(digests(dir, { cmd: './gen.sh', cwd })![0], cwd).toMatchObject({ path: 'gen.sh', status: 'later' });
    // A checkout starts with the repository's files; the run's folders do not.
    expect(digests(dir, { cmd: 'bash x.sh', cwd: 'worktree:a' })![0]!.status).toBe('file');
    expect(digests(dir, { cmd: 'bash x.sh', cwd: 'run' })![0]!.status).toBe('later');
    expect(digests(dir, { argv: ['bash', '{{run.repo}}/x.sh'], cwd: 'run' })![0]).toMatchObject({ path: 'x.sh', status: 'file' });
  });

  it('`..` leads out of the folder a link leads to, as it does when the step runs', () => {
    const dir = repo({ 'x.sh': 'root', 'tools/x.sh': 'tools', 'tools/build/f': '' });
    fs.symlinkSync('tools/build', path.join(dir, 'alias'));
    commit(dir);
    const want = [{ path: 'tools/x.sh', status: 'file', sha256: sha('tools') }];
    expect(execFileSync('/bin/cat', ['alias/../x.sh'], { cwd: dir, encoding: 'utf8' })).toBe('tools');
    for (const cwd of ['repo', 'integration', 'worktree:a']) {
      expect(digests(dir, { argv: ['bash', 'alias/../x.sh'], cwd }, head(dir)), cwd).toEqual(want);
      expect(digests(dir, { argv: ['bash', '../x.sh'], cwd, subdir: 'alias' }, head(dir)), cwd).toEqual(want);
    }
    expect(digests(dir, { argv: ['bash', '{{run.repo}}/alias/../x.sh'], cwd: 'run' }, head(dir))).toEqual(want);
  });

  it('a checkout gets what is committed, not the edits beside it', async () => {
    const dir = repo({ 'x.sh': 'old', 'pkg/y.sh': 'y', '.gitignore': 'local\n' });
    fs.symlinkSync('pkg/y.sh', path.join(dir, 'link.sh'));
    fs.symlinkSync('../pkg', path.join(dir, 'pkg', 'self'));
    fs.symlinkSync('/etc/hosts', path.join(dir, 'abs.sh'));
    fs.symlinkSync('loop.sh', path.join(dir, 'loop.sh'));
    commit(dir);
    const base = head(dir);
    fs.writeFileSync(path.join(dir, 'x.sh'), 'new');
    fs.writeFileSync(path.join(dir, 'fresh.sh'), 'f');
    fs.mkdirSync(path.join(dir, 'local'));
    fs.writeFileSync(path.join(dir, 'local', 'z.sh'), 'z');
    const one = (file: string, o: object = {}, more: object = {}) => digests(dir, { argv: ['bash', file], cwd: 'integration', ...o }, base, more)![0];
    for (const cwd of ['integration', 'worktree:a']) expect(one('x.sh', { cwd }), cwd).toEqual({ path: 'x.sh', status: 'file', sha256: sha('old') });
    expect(one('x.sh', { cwd: 'repo' })).toMatchObject({ sha256: sha('new') });
    expect(one('{{run.repo}}/x.sh')).toMatchObject({ sha256: sha('new') }); // the repository's own, wherever it runs
    expect(one('fresh.sh')).toEqual({ path: 'fresh.sh', status: 'later', sha256: null });
    expect(one('link.sh')).toEqual({ path: 'link.sh', status: 'file', sha256: sha('y'), target: 'pkg/y.sh' });
    expect(one('self/y.sh', { subdir: 'pkg' })).toEqual({ path: 'pkg/y.sh', status: 'file', sha256: sha('y') });
    expect(one('abs.sh')).toMatchObject({ path: 'abs.sh', target: '/etc/hosts', sha256: sha(fs.readFileSync('/etc/hosts')) });
    expect(one('loop.sh')).toMatchObject({ status: 'later' });
    expect(one('./pkg')).toMatchObject({ path: 'pkg', status: 'not_a_file' });
    expect(one('../beside.sh')).toMatchObject({ status: 'later' });
    expect(one('local/z.sh')).toMatchObject({ status: 'later' });
    for (const c of ['local', 'local/z.sh']) expect(one('local/z.sh', {}, { workspace_setup: { copy_untracked: [c] } }), c).toEqual({ path: 'local/z.sh', status: 'file', sha256: sha('z') });
    expect(one('x.sh', {}, { workspace_setup: { copy_untracked: ['x.sh'] } })).toMatchObject({ sha256: sha('new') });

    // The preview says so, and an edit that does not count does not change the plan.
    const p = await preview(dir, { cmd: 'bash x.sh; bash fresh.sh', cwd: 'integration' });
    expect(p.diagnostics.filter((d) => d.code === 'script_uncommitted').map((d) => [d.level, d.message])).toEqual([
      ['warning', expect.stringMatching(/^x\.sh has changes that are not committed/)],
      ['warning', expect.stringMatching(/^fresh\.sh is not committed/)],
    ]);
    fs.writeFileSync(path.join(dir, 'x.sh'), 'newer');
    expect((await preview(dir, { cmd: 'bash x.sh; bash fresh.sh', cwd: 'integration' })).plan_sha).toBe(p.plan_sha);
  });

  it('losing or getting the permission to run is a change', () => {
    const dir = repo({ 'x.sh': 'x' });
    const at = (mode: number) => (fs.chmodSync(path.join(dir, 'x.sh'), mode), digests(dir, { argv: ['./x.sh'] })!);
    const [no, yes] = [at(0o644), at(0o755)];
    expect(scriptDrift(yes, no)).toEqual({ path: 'x.sh', was: `sha256 ${sha('x').slice(0, 12)}`, now: `sha256 ${sha('x').slice(0, 12)}, not executable` });
    expect(scriptDrift(no, yes)).not.toBeNull();
    commit(dir); // 0755
    expect(digests(dir, { argv: ['./x.sh'], cwd: 'integration' }, head(dir))![0]).not.toHaveProperty('not_executable');
  });

  it('programs of the machine are no scripts; a script elsewhere on it is', () => {
    const dir = repo();
    expect(digests(dir, { argv: ['/bin/ls', './x'] })).toBeUndefined();
    expect(digests(dir, { cmd: 'npm test' })).toBeUndefined();
    const out = path.join(tmp, 'tool');
    fs.writeFileSync(out, '#!/bin/sh\n', { mode: 0o755 });
    expect(digests(dir, { argv: [out] })).toEqual([{ path: out, status: 'file', sha256: sha('#!/bin/sh\n') }]);
    expect(runsItself(out)).toBe(true);
    expect(runsItself(path.join(dir, 'a.txt'))).toBe(false);
  });

  it('the list to pick from: executables and what is named like a script, tracked or new, not ignored', () => {
    const dir = repo({ 's/a.sh': '', 'b.py': '', 'README.md': '', '.gitignore': 'dist\n', 'd e.mjs': '' });
    fs.writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    git(dir, 'add', 'tool');
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.writeFileSync(path.join(dir, 'dist', 'x.js'), '');
    fs.writeFileSync(path.join(dir, 'new.sh'), '');
    expect(listScripts(dir)).toEqual(['b.py', 'd e.mjs', 'new.sh', 's/a.sh', 'tool']);
    expect(listScripts(tmp)).toEqual([]);
  });
});

/** `rex-wf run` with the plan of a preview, after the script of it changed. */
function runDrifted(dir: string, more: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_STATE_DIR: path.join(tmp, 'state'), REX_WF_REX_BIN: '/nonexistent/rex', REX_WF_REX_SERVER: '/nonexistent/rex.sock' };
  delete env.REX_WF_NODE; // also where a step of a workflow runs these tests
  const cli = (...a: string[]) => spawnSync(BIN, a, { cwd: dir, env: { ...env, ...more }, encoding: 'utf8', timeout: 30_000 });
  const plan = JSON.parse(cli('preview', 'w', '--json').stdout) as { plan_sha: string };
  fs.appendFileSync(path.join(dir, 'scripts/x.sh'), '; rm -rf build');
  return cli('run', 'w', '--expect-plan', plan.plan_sha);
}

describe('the plan', () => {
  it('its hash follows the content and the target of a script, and nothing else changes it', async () => {
    const dir = repo({ 'scripts/x.sh': 'one' });
    const sh = { argv: ['bash', 'scripts/x.sh', 'a b'] };
    const p = await preview(dir, sh);
    expect(p.script_digests).toEqual({ s: [{ path: 'scripts/x.sh', status: 'file', sha256: sha('one') }] });
    expect(planSha(await preview(dir, sh))).toBe(p.plan_sha);
    fs.writeFileSync(path.join(dir, 'scripts/x.sh'), 'two');
    const q = await preview(dir, sh);
    expect(q.plan_sha).not.toBe(p.plan_sha);
    fs.writeFileSync(path.join(dir, 'scripts/x.sh'), 'one');
    expect((await preview(dir, sh)).plan_sha).toBe(p.plan_sha);
    // A preview of an older rex-wf, and a workflow without scripts, hash as before.
    const none = await preview(dir, { cmd: 'npm test' });
    const { script_digests: _, ...old } = none;
    expect(planSha(old as typeof none)).toBe(none.plan_sha);
  });

  it('is shown with its scripts, and warns of what cannot run', async () => {
    const dir = repo({ 'scripts/x.sh': 'one' });
    const p = await preview(dir, { cmd: './scripts/x.sh && bash gone.sh' });
    const line = `s: scripts/x.sh · ${sha('one').slice(0, 12)}`;
    expect(formatPreview(p)).toContain(`scripts:\n  ${line}\n  s: gone.sh · does not exist`);
    expect(previewLines(p)).toEqual(expect.arrayContaining(['Scripts:', `  ${line}`]));
    expect(p.diagnostics.filter((d) => d.code.startsWith('script_')).map((d) => [d.level, d.code, d.at])).toEqual([['warning', 'script_not_executable', 's'], ['warning', 'script_missing', 's']]);
    expect(p.ok).toBe(true);
  });

  it.each<[string, object]>([
    ['argv', { argv: ['bash', 'scripts/x.sh'] }],
    ['a command line in argv with a variable', { argv: ['sh', '-c', 'bash scripts/x.sh "{{run.input}}"'] }],
    ['a command line in argv with the repository', { argv: ['sh', '-c', 'bash "{{run.repo}}/scripts/x.sh"'] }],
    ['the repository in single quotes', { cmd: "bash '{{run.repo}}/scripts/x.sh'" }],
  ])('run --expect-plan refuses with exit 3 once a script changed: %s', async (_, sh) => {
    const dir = repo({ 'scripts/x.sh': 'echo one' });
    expect((await preview(dir, sh)).script_digests).toEqual({ s: [{ path: 'scripts/x.sh', status: 'file', sha256: sha('echo one') }] });
    const r = runDrifted(dir);
    expect(r.status, r.stderr).toBe(3);
    expect(fs.existsSync(path.join(dir, '.rex-wf', 'runs'))).toBe(false);
  });

  it('a workflow step that runs these tests gets the refusal of the plan, and its own run is refused before that', async () => {
    const dir = repo({ 'scripts/x.sh': 'echo one' });
    await preview(dir, { argv: ['bash', 'scripts/x.sh'] });
    vi.stubEnv('REX_WF_NODE', 'reviewer');
    const drifted = runDrifted(dir);
    expect(drifted.status, drifted.stderr).toBe(3);
    const nested = runDrifted(dir, { REX_WF_NODE: 'reviewer' });
    expect(nested.status, nested.stderr).toBe(2);
    expect(nested.stderr).toContain('from inside a workflow node');
    expect(fs.existsSync(path.join(dir, '.rex-wf', 'runs'))).toBe(false);
  });
});
