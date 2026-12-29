/** The record of a release verification: what makes it a failure, and what it may not keep to itself. No suite is run here. */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseResult } from '../../scripts/caseReport.ts';
import { type Leftovers, type Ran, auditOf, leftoversOf, names, notChecked, pidsIn, pidsOf, rootsOf } from '../../scripts/leftovers.ts';
import { changedFiles } from '../../scripts/provenance.ts';
import { type Environment, type ManifestInput, type SuiteRun, buildManifest, manifestMarkdown } from '../../scripts/releaseManifest.ts';
import { withoutGit } from '../../src/version.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const environment: Environment = { commit: 'c'.repeat(40), dirty: [], app_version: '0.1.0', build: 'cccccccccccc', inputs: 'abababababab', rex_version: '1.1.0-preview.4', rex_api_revision: 69, node: 'v26.11.1', pnpm: '12.18.0', platform: 'darwin arm64' };
const cases = (o: Partial<CaseResult> = {}): CaseResult => ({ requested: 2, executed: 2, passed: 2, failed: 0, skipped: 0, unexercised: 0, failures: [], skips: [], gaps: [], problems: [], ...o });
const nothing: Leftovers = { status: 'verified', processes: [], sockets: [], timed_out_sockets: [], errors: [] };
const suite = (name: string, o: Partial<SuiteRun> = {}): SuiteRun => ({ suite: name, server: 'no-fs', exit_code: 0, duration_s: 3, cases: cases(), leftovers: nothing, log: `/out/${name}.log`, ...o });
const build = (runs: SuiteRun[], o: Partial<ManifestInput> = {}) => {
  const names = runs.map((r) => r.suite);
  return buildManifest({ scope: 'full', started_at: 'A', finished_at: 'B', environment, typecheck: { ok: true, log: '/out/tsc.log' }, runs, requested: names, available: names, after: environment, ...o });
};

describe('the manifest', () => {
  it('is complete when all there is passed on a clean commit', () => {
    const m = build([suite('core and unit', { server: 'none', leftovers: notChecked() }), suite('ux8', { server: 'fs' })]);
    expect(m).toMatchObject({ version: 1, result: 'pass', complete: true, problems: [], notes: [], left_out: [], totals: { requested: 4, executed: 4, passed: 4, failed: 0, skipped: 0, unexercised: 0 } });
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
    const md = manifestMarkdown(m);
    for (const s of [environment.commit, 'API 69', 'v26.11.1, 12.18.0', '| ux8 | 2 | 2 | 2 | 0 | 0 | 0 | fs | nothing | passed | 3 s |', 'no process, no socket']) expect(md).toContain(s);
  });

  it.each<[string, SuiteRun, string, RegExp]>([
    ['a failure', suite('m1a', { exit_code: 1, cases: cases({ passed: 1, failed: 1, problems: ['1 of 2 cases failed: x'] }) }), 'failed', /^m1a: 1 of 2 cases failed: x$/],
    ['a case that skipped itself', suite('m1a', { exit_code: 1, cases: cases({ executed: 1, passed: 1, skipped: 1, problems: ['1 of 2 cases did not run: x'] }) }), 'failed', /did not run: x/],
    ['no report', suite('m1a', { exit_code: 1, cases: null }), 'not_run', /it left no report/],
    ['a runner that failed after its cases passed', suite('m1a', { exit_code: 143 }), 'failed', /exit code 143, although its cases passed/],
    ['a process that goes on', suite('m1a', { leftovers: { ...nothing, status: 'found', processes: [{ pid: 7, executable: 'node', match: 'cwd' }], sockets: ['/tmp/x/daemon.sock'] } }), 'failed', /left 1 processes and 1 sockets behind/],
    ['a search that failed', suite('m1a', { leftovers: { ...nothing, status: 'indeterminate', errors: ['lsof could not list where the processes work: ENOENT'] } }), 'failed', /not known what it left behind: lsof .*ENOENT/],
    ['a socket that does not say', suite('m1a', { leftovers: { ...nothing, status: 'indeterminate', timed_out_sockets: ['/tmp/x/s'] } }), 'failed', /1 sockets neither accepted nor refused/],
    ['a suite that nobody searched', suite('m1a', { leftovers: notChecked() }), 'failed', /not known what it left behind: nobody looked/],
  ])('fails on %s', (_name, run, status, problem) => {
    const m = build([suite('ux7'), run]);
    expect(m).toMatchObject({ result: 'fail', complete: false, problems: [expect.stringMatching(problem)] });
    expect(m.suites.map((s) => s.status)).toEqual(['passed', status]);
    expect(manifestMarkdown(m)).toMatch(/^# Release verification: FAIL/);
  });

  it('fails without a suite that was asked for, with a type error, and when the checkout changed under it', () => {
    expect(build([suite('ux7')], { requested: ['ux7', 'ux8'] }).problems).toEqual(['ux8 was asked for and did not run']);
    expect(build([suite('ux7')], { typecheck: { ok: false, log: '' } }).problems).toEqual(['typecheck failed']);
    expect(build([suite('ux7')], { after: { ...environment, build: 'cccccccccccc-dirty.0123456789ab' } }).problems).toEqual([expect.stringMatching(/changed meanwhile: the build/)]);
    // Of a test alone neither the commit nor the build says anything.
    expect(build([suite('ux7')], { after: { ...environment, inputs: 'cdcdcdcdcdcd' } })).toMatchObject({ result: 'fail', complete: false, problems: ['the checkout changed meanwhile: the code, the tests or what runs them'] });
    expect(build([suite('ux7')], { after: { ...environment, dirty: ['docs/x.md'] } }).problems).toEqual(['the checkout changed meanwhile: the files that differ from the commit']);
  });

  it('tells what was not checked, which is no failure, and never calls that complete by its scope alone', () => {
    const m = build([suite('m3b', { cases: cases({ passed: 1, unexercised: 1, gaps: [{ name: 'g > pixels', why: 'no graphics | here' }] }) })], { scope: 'partial', available: ['m3b', 'ux8'] });
    expect(m).toMatchObject({ result: 'pass', complete: false, left_out: ['ux8'], totals: { requested: 2, executed: 2, passed: 1, unexercised: 1 } });
    expect(m.notes).toEqual([expect.stringMatching(/^1 cases passed without checking all/), 'not asked for: ux8']);
    expect(manifestMarkdown(m)).toContain('- m3b: g > pixels: no graphics | here');
    expect(build([suite('ux7')], { scope: 'quick' }).complete).toBe(false);
  });

  it('is not complete with a case that could not check all, although all of the matrix ran and passed', () => {
    const half = cases({ requested: 1, executed: 1, passed: 0, unexercised: 1, gaps: [{ name: 'g > pixels', why: 'no graphics' }] });
    for (const runs of [[suite('m3b', { cases: half })], [suite('m3b', { cases: half }), suite('ux7')]]) {
      const m = build(runs);
      expect(m).toMatchObject({ scope: 'full', result: 'pass', complete: false, problems: [] });
      expect(manifestMarkdown(m)).not.toContain('The whole matrix passed');
      expect(manifestMarkdown(m)).toMatch(/What ran passed\. This is not a complete verification of the commit: 1 cases passed without checking all/);
    }
    expect(build([suite('m3b', { cases: half })]).notes).toContain('no case passed in full');
  });

  it.each<[string, Partial<Environment>, Partial<Environment>, RegExp]>([
    ['a commit', { commit: 'unknown' }, { commit: 'unknown' }, /no Git checkout/],
    ['a clean checkout', { dirty: ['src/a.ts'] }, { dirty: ['src/a.ts'] }, /1 changed files/],
    ['an answer of Git at the start', { dirty: null }, {}, /did not say whether files differ/],
    ['an answer of Git at the end', {}, { dirty: null }, /did not say whether files differ/],
    ['a build that can be compared', { build: 'cccccccccccc-dirty.0123456789ab-unverified' }, { build: 'cccccccccccc-dirty.0123456789ab-unverified' }, /could be read/],
    ['tests that could be read', { inputs: null }, { inputs: null }, /could be read/],
    ['the revision of Rex', { rex_api_revision: null }, {}, /API revision/],
  ])('is not complete without %s, which is no failure', (_name, before, end, note) => {
    const m = build([suite('ux7')], { environment: { ...environment, ...before }, after: { ...environment, ...end } });
    expect(m).toMatchObject({ result: 'pass', complete: false, notes: [expect.stringMatching(note)] });
  });

  it('reads the names of files as Git gives them, with spaces, line breaks and the old name of a renamed one', () => {
    expect(changedFiles(' M src/a b.ts\0R  new\nname\0old name\0?? x\0')).toEqual(['src/a b.ts', 'new\nname', 'x']);
    expect(changedFiles('')).toEqual([]);
  });
});

describe('what is left behind', () => {
  let dir: string;
  beforeEach(() => void (dir = fs.realpathSync(fs.mkdtempSync('/tmp/rexwf-left-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is known by the folder, and not by a path that only has its letters in it', () => {
    const root = '/private/tmp/x.1234';
    for (const yes of ['HOME=/tmp/x.1234', 'node /tmp/x.1234/run', 'rex --listen unix:///tmp/x.1234/s', "sh -c 'cd /tmp/x.1234'", 'a --at=/private/tmp/x.1234', 'PATH=/bin:/tmp/x.1234/bin:/x', 'cc -I/tmp/x.1234/include', '/tmp/x.1234']) expect(names(yes, root, 'darwin'), yes).toBe(true);
    for (const no of ['node /workspace/tmp/x.1234', 'node /tmp/x.1234+different', 'node /tmp/x.12345', 'node /tmp/x.1234-2/s', 'node /tmp/x.1234.old', 'node /workspace/private/tmp/x.1234', 'node ./tmp/x.1234', 'node', '']) expect(names(no, root, 'darwin'), no).toBe(false);
    // Only on macOS are the two one folder.
    expect(names('HOME=/tmp/x.1234', root, 'linux')).toBe(false);
    expect(names('HOME=/private/tmp/x.1234', '/tmp/x.1234', 'linux')).toBe(false);
    expect(names('HOME=/private/tmp/x.1234', root, 'linux')).toBe(true);
    expect(pidsOf(['  11 node x --at /private/tmp/x.1234/run', ' 12 node HOME=/tmp/x.1234', '13 node /tmp/x.1234c/run', '14 node A=one', 'two /tmp/x.1234', '11 /tmp/x.1234'].join('\n'), [root], 'darwin')).toEqual([11, 12, 14]);
    expect(pidsOf('11 /tmp/x.1234', [], 'darwin')).toEqual([]);
    expect(pidsIn('p21\nfcwd\nn/private/tmp/x.1234/a b\np22\nn/private/tmp/x.12345\np23\nn/tmp/x.1234', [root], 'darwin')).toEqual([21, 23]);
    expect(pidsIn('p23\nn/tmp/x.1234', [root], 'linux')).toEqual([]);
  });

  it('is a socket that answers and the process that listens there, not the file of one that is gone', async () => {
    const [live, stale] = [path.join(dir, 'live.sock'), path.join(dir, 'stale.sock')];
    // Killed, a server leaves its file.
    const code = 'const s = require("node:net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))';
    spawnSync(process.execPath, ['-e', code, stale]);
    expect(fs.statSync(stale).isSocket()).toBe(true);
    expect(await leftoversOf([dir], 0)).toEqual(nothing);
    const server = net.createServer().listen(live);
    await new Promise((r) => server.once('listening', r));
    try {
      expect(await leftoversOf([dir], 0)).toMatchObject({ status: 'found', sockets: [live], errors: [] });
    } finally {
      server.close();
    }
    expect(await leftoversOf([path.join(dir, 'gone')], 0)).toEqual(nothing); // the test removed it
    expect((await leftoversOf([], 0)).status).toBe('not_checked');
  });

  it('is a process that has the folder in its environment alone, of which only the program is told', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--token=FAKE_VALUE'], { env: { REX_WF_STATE_DIR: dir, SECRET: 'hush' }, cwd: os.tmpdir(), stdio: 'ignore' });
    const inside = spawn('/bin/sleep', ['60'], { env: {}, cwd: dir, stdio: 'ignore' });
    try {
      await Promise.all([child, inside].map((c) => new Promise((r) => c.once('spawn', r))));
      const left = await leftoversOf([dir], 0);
      expect(left.status).toBe('found');
      expect(left.processes.sort((a, b) => (a.match < b.match ? -1 : 1))).toEqual([{ pid: inside.pid, executable: 'sleep', match: 'cwd' }, { pid: child.pid, executable: path.basename(process.execPath), match: 'env-or-argv' }]);
      const m = build([suite('m1a', { leftovers: left })]);
      expect(JSON.stringify(m) + manifestMarkdown(m)).not.toMatch(/hush|FAKE_VALUE|setInterval/);
    } finally {
      await Promise.all([child, inside].map((c) => new Promise((r) => (c.once('exit', r), c.kill('SIGKILL')))));
    }
    expect((await leftoversOf([dir])).processes).toEqual([]);
  });

  describe('where it looks', () => {
    /** Somebody else's server, and how often it was connected to. */
    async function outside(): Promise<{ at: string; count: () => number }> {
      const at = fs.realpathSync(fs.mkdtempSync('/tmp/rexwf-else-'));
      let n = 0;
      const server = net.createServer((s) => (n++, s.destroy())).listen(path.join(at, 's'));
      await new Promise((r) => server.once('listening', r));
      cleanups.push(() => new Promise<void>((r) => server.close(() => (fs.rmSync(at, { recursive: true, force: true }), r()))));
      return { at, count: () => n };
    }
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const c of cleanups.splice(0)) await c();
    });

    it('connects to nothing outside its folders, whatever leads there, and says that it did not', async () => {
      const other = await outside();
      fs.symlinkSync(other.at, path.join(dir, 'folder'));
      fs.symlinkSync(path.join(other.at, 's'), path.join(dir, 'socket'));
      const left = await leftoversOf([dir], 0);
      expect(left).toMatchObject({ status: 'indeterminate', sockets: [], timed_out_sockets: [], errors: [expect.stringMatching(/was not followed: it leads to a (folder|socket) outside/), expect.stringMatching(/was not followed: it leads to a (folder|socket) outside/)] });
      // The folder itself is a link to another one.
      const link = path.join(dir, 'root');
      fs.symlinkSync(other.at, link);
      expect(await leftoversOf([link], 0)).toMatchObject({ status: 'indeterminate', sockets: [], errors: [`${link} was not searched: it is a link`] });
      await new Promise((r) => setTimeout(r, 50));
      expect(other.count()).toBe(0);
    });

    it('does not go round in circles, and finds the rest', async () => {
      const deep = path.join(dir, 'a', 'b');
      fs.mkdirSync(deep, { recursive: true });
      fs.symlinkSync('../..', path.join(deep, 'up'));
      fs.symlinkSync('self', path.join(dir, 'self'));
      const server = net.createServer().listen(path.join(deep, 's'));
      await new Promise((r) => server.once('listening', r));
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      const left = await leftoversOf([dir], 0);
      expect(left).toMatchObject({ status: 'indeterminate', sockets: [path.join(deep, 's')] });
      expect(left.errors.sort()).toEqual([expect.stringMatching(/b\/up was not followed: it leads back/), expect.stringMatching(/self was not followed: ELOOP/)]);
    });

    it('is not put off by links that hide nothing: to a file, to nothing, and to what it searches anyway', async () => {
      fs.mkdirSync(path.join(dir, 'a'));
      fs.symlinkSync(path.join(ROOT, 'bin', 'rex-wf'), path.join(dir, 'rex-wf'));
      fs.symlinkSync('gone', path.join(dir, 'broken'));
      fs.symlinkSync('a', path.join(dir, 'same'));
      expect(await leftoversOf([dir], 0)).toEqual(nothing);
    });

    it('says when it may not look, and when it is given a file', async () => {
      const file = path.join(dir, 'file');
      fs.writeFileSync(file, '');
      expect(await leftoversOf([file], 0)).toMatchObject({ status: 'indeterminate', errors: [`${file} was not searched: it is no folder`] });
      if (process.getuid!() === 0) return;
      const shut = path.join(dir, 'shut');
      fs.mkdirSync(shut, { mode: 0 });
      try {
        expect(await leftoversOf([dir], 0)).toMatchObject({ status: 'indeterminate', errors: [`${shut} could not be searched: EACCES`] });
      } finally {
        fs.chmodSync(shut, 0o700);
      }
    });
  });

  describe('a search that fails is no clean one', () => {
    const ran = (stdout: string, o: Partial<Ran> = {}): Ran => ({ status: 0, stdout, stderr: '', ...o });
    const missing: Ran = { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) };
    /** `ps`, `lsof` and the second `ps` answer this. */
    const probe = (first: Ran, lsof: Ran, second: Ran, alive = true) =>
      leftoversOf([dir], 0, { alive: () => alive, exec: (cmd, args) => (cmd === 'lsof' ? lsof : args.includes('-p') ? second : first) });
    const [others, cwds] = [ran('1 init\n'), ran('p1\nn/\n')];

    it('without ps or lsof, or with an answer that is none', async () => {
      expect(await probe(others, cwds, missing)).toEqual(nothing);
      expect(await probe(missing, cwds, missing)).toMatchObject({ status: 'indeterminate', errors: [expect.stringMatching(/^ps could not list the processes: ENOENT/)] });
      expect(await probe(ran(''), cwds, missing)).toMatchObject({ status: 'indeterminate', errors: [expect.stringMatching(/lists nothing/)] });
      expect(await probe(others, missing, missing)).toMatchObject({ status: 'indeterminate', errors: [expect.stringMatching(/^lsof .*ENOENT/)] });
      expect(await probe(others, { ...cwds, status: 1 }, missing)).toMatchObject({ status: 'indeterminate', errors: [expect.stringMatching(/^lsof .*exit code 1/)] });
      expect(await probe(others, { ...cwds, status: null, error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }, missing)).toMatchObject({ status: 'indeterminate', errors: [expect.stringMatching(/ETIMEDOUT/)] });
    });

    it('keeps a process that it found when it can no longer ask what it is', async () => {
      const found = ran(`4242 node ${dir}/x --token=FAKE_VALUE\n`);
      for (const second of [missing, ran('', { status: 1, stderr: 'ps: not permitted' })]) {
        const left = await probe(found, cwds, second, false);
        expect(left).toMatchObject({ status: 'indeterminate', processes: [{ pid: 4242, executable: null, match: 'env-or-argv' }], errors: [expect.stringMatching(/could not say what/)] });
        expect(JSON.stringify(left)).not.toContain('FAKE');
      }
      expect(await probe(found, cwds, ran('', { status: 1 }), true)).toMatchObject({ status: 'found', processes: [{ pid: 4242, executable: null }] }); // it is there all the same
      expect(await probe(found, cwds, ran('', { status: 1 }), false)).toEqual(nothing); // it ended meanwhile
      expect(await probe(found, cwds, ran('4242 /opt/my tools/node\n'))).toMatchObject({ status: 'found', processes: [{ pid: 4242, executable: 'node' }] });
    });

    it('tells a socket that accepts from one that does not answer, and from one that it may not ask', async () => {
      const server = net.createServer().listen(path.join(dir, 's'));
      await new Promise((r) => server.once('listening', r));
      try {
        const quiet = { exec: (cmd: string) => (cmd === 'lsof' ? cwds : others) };
        const s = path.join(dir, 's');
        expect(await leftoversOf([dir], 0, { ...quiet, connect: async () => 'accepted' })).toMatchObject({ status: 'found', sockets: [s], timed_out_sockets: [] });
        expect(await leftoversOf([dir], 0, { ...quiet, connect: async () => 'timeout' })).toMatchObject({ status: 'indeterminate', sockets: [], timed_out_sockets: [s] });
        expect(await leftoversOf([dir], 0, { ...quiet, connect: async () => 'gone' })).toEqual(nothing);
        if (process.getuid!() !== 0) {
          fs.chmodSync(s, 0);
          expect(await leftoversOf([dir], 0, quiet)).toMatchObject({ status: 'indeterminate', sockets: [], errors: [`${s} could not be asked: EACCES`] });
        }
      } finally {
        await new Promise((r) => server.close(r));
      }
    });
  });

  it('is looked for in the folders of the run alone, whatever stands in its list', async () => {
    const evidence = fs.realpathSync(fs.mkdtempSync('/tmp/rex-wf-cases.'));
    try {
      const said = `Project case evidence in ${evidence}\n`;
      expect(rootsOf(evidence)).toEqual({ roots: [evidence], errors: [] });
      fs.writeFileSync(path.join(evidence, 'bases'), `${dir}\n/tmp/rexwf-gone-abc123\n`);
      expect(rootsOf(evidence)).toEqual({ roots: [evidence, dir, '/tmp/rexwf-gone-abc123'], errors: [] });
      expect(await auditOf(said, 0)).toEqual({ evidence, leftovers: nothing });
      for (const line of [os.homedir(), '/', '/tmp/rexwf-a/../../Users', '/tmp/rexwf-a/b', '/tmp/other', 'rexwf-a']) {
        fs.writeFileSync(path.join(evidence, 'bases'), `${line}\n`);
        expect(rootsOf(evidence), line).toEqual({ roots: [evidence], errors: [expect.stringContaining('is no folder of a test')] });
        expect((await auditOf(said, 0)).leftovers.status, line).toBe('indeterminate');
      }
      fs.rmSync(path.join(evidence, 'bases'));
      fs.symlinkSync('/etc/hosts', path.join(evidence, 'bases'));
      expect(rootsOf(evidence).errors).toEqual([expect.stringContaining('no regular file')]);
    } finally {
      fs.rmSync(evidence, { recursive: true, force: true });
    }
    expect(await auditOf('rex: command not found\n')).toEqual({ evidence: null, leftovers: notChecked('the runner ended before it named its folder') });
    expect(await auditOf(`Project case evidence in ${os.homedir()}\n`)).toMatchObject({ evidence: null, leftovers: { status: 'indeterminate', errors: [expect.stringContaining('no folder of the runner')] } });
  });
});

it('verify-release refuses what it does not know, before it runs anything', () => {
  for (const args of [['--quick', '--full'], ['--only=ux7'], ['--full', '--only=nope'], ['--full', '--only='], ['--fast'], ['--full', '--jobs=0'], ['--full', '--only=m1a,m1a'], ['--full', '--only=m1a, ux7 ,m1a']]) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-release.mjs'), ...args], { encoding: 'utf8' });
    expect([r.status, r.stdout], args.join(' ')).toEqual([2, '']);
    expect(r.stderr).toMatch(/usage: verify-release/);
  }
});

/** The real verifier in a small checkout of its own: Git is real, and stand-ins are what takes long. */
describe('verify-release', () => {
  let dir: string;
  let own: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-verify-')));
    own = path.join(dir, 'checkout');
    const put = (rel: string, text: string, mode = 0o644) => {
      fs.mkdirSync(path.dirname(path.join(own, rel)), { recursive: true });
      fs.writeFileSync(path.join(own, rel), text, { mode });
    };
    const report = { testResults: [{ name: 'a', status: 'passed', assertionResults: [{ ancestorTitles: [], title: 'a', status: 'passed', meta: {} }] }] };
    fs.cpSync(path.join(ROOT, 'scripts'), path.join(own, 'scripts'), { recursive: true });
    put('src/version.ts', fs.readFileSync(path.join(ROOT, 'src', 'version.ts'), 'utf8'));
    put('package.json', '{"version":"0.0.7","type":"module"}');
    put('.gitignore', 'node_modules/\n/out/\n');
    put('node_modules/typescript/bin/tsc', '');
    put('node_modules/vitest/vitest.mjs', `import fs from 'node:fs'; fs.writeFileSync(process.argv.find((a) => a.startsWith('--outputFile')).split('=')[1], ${JSON.stringify(JSON.stringify(report))});`);
    put('test/e2e/one.test.ts', '// one');
    // What the runner prints and leaves. DURING: what somebody does meanwhile.
    put('test/e2e/run-project-cases.sh', `[ -z "$BROKEN" ] || { echo 'no server'; exit 1; }\nwork=$(cd "$(mktemp -d /tmp/rex-wf-cases.XXXXXX)" && pwd -P)\necho "Project case evidence in $work"\necho "$work" >> '${path.join(dir, 'works')}'\nenv | grep -E '^(GIT_|REX_WF_BIN)' > '${path.join(dir, 'env')}'\necho '${JSON.stringify(report)}' > "$work/results.json"\neval "$DURING"\n`);
    put('bin/tools/rex', '#!/bin/sh\necho "rex 1.1.0"; [ -n "$NO_API" ] || echo "api: revision 69"\n', 0o755);
  });
  afterEach(() => {
    const works = path.join(dir, 'works');
    for (const w of fs.existsSync(works) ? fs.readFileSync(works, 'utf8').split('\n') : []) if (/^(\/private)?\/tmp\/rex-wf-cases\.\w+$/.test(w)) fs.rmSync(w, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, env: withoutGit(), encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const commit = (at: string) => (git(at, 'init', '-q', '-b', 'main'), git(at, 'add', '-A'), git(at, 'commit', '-qm', 'one'), git(at, 'rev-parse', 'HEAD'));
  function verify(more: NodeJS.ProcessEnv = {}) {
    const out = path.join(own, 'out');
    const r = spawnSync(process.execPath, [path.join(own, 'scripts', 'verify-release.mjs'), '--full', `--out=${out}`], { env: { ...process.env, PATH: `${path.join(own, 'bin', 'tools')}:${process.env.PATH}`, ...more }, encoding: 'utf8' });
    return { status: r.status, said: r.stdout + r.stderr, m: JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')), md: fs.readFileSync(path.join(out, 'manifest.md'), 'utf8') };
  }

  it('is complete for a clean checkout, whatever repository and rex-wf the shell has set', () => {
    const head = commit(own);
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'x'), 'x');
    commit(other);
    const r = verify({ GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, REX_WF_BIN: '/elsewhere/rex-wf' });
    expect(r.m, r.said).toMatchObject({ result: 'pass', complete: true, environment: { dirty: [], rex_api_revision: 69, app_version: '0.0.7' }, after: { dirty: [] }, leftovers: { status: 'verified' }, totals: { passed: 2 } });
    expect(r.m.environment.commit).toBe(head);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'env'), 'utf8')).toBe('');
    expect(verify({ NO_API: '1' }).m).toMatchObject({ result: 'pass', complete: false, notes: ['Rex did not say its API revision'] });
  }, 60_000);

  it('takes no commit from a repository around an export', () => {
    commit(dir);
    expect(verify().m).toMatchObject({ result: 'pass', complete: false, environment: { commit: 'unknown', dirty: null, build: expect.stringMatching(/^src-/) } });
  }, 60_000);

  it('fails when a test was changed under it, also when that was the only thing', () => {
    commit(own);
    const r = verify({ DURING: 'echo "// two" >> test/e2e/one.test.ts' });
    expect([r.status, r.m.result, r.m.complete]).toEqual([1, 'fail', false]);
    expect(r.m.problems).toEqual([expect.stringMatching(/changed meanwhile: the code, the tests or what runs them, the files that differ/)]);
    expect(r.m.after.dirty).toEqual(['test/e2e/one.test.ts']);
  }, 60_000);

  it('writes the manifest also when a runner fails before it names its folder, and when a search fails', () => {
    commit(own);
    const early = verify({ BROKEN: '1' });
    expect(early.m).toMatchObject({ result: 'fail', complete: false, leftovers: { status: 'indeterminate' }, suites: [{ suite: 'core and unit', status: 'passed' }, { suite: 'one', status: 'not_run', exit_code: 1, leftovers: { status: 'not_checked' } }] });
    expect(early.md).toContain('**not known for certain**');
    const odd = verify({ DURING: 'echo /etc > "$work/bases"' });
    expect(odd.m).toMatchObject({ result: 'fail', complete: false, suites: [{}, { status: 'failed', passed: 1, leftovers: { status: 'indeterminate' } }] });
  }, 60_000);
});
