/**
 * Regression tests for the third Codex review round (misc lane): the daemon pid file stays a bare
 * number on the portable lock path, run ids that name Object.prototype members, `rex-wf run` refusing
 * to stop a run on disk while an unresponsive daemon may hold it, session-chain checks across a
 * synchronizing join, and `rex-wf ref --run <other>` left alone by validation and renames.
 * Temp dirs and REX_WF_STATE_DIR only: no Rex server, no daemon process, no agents.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { renameShellRefs } from '../../src/canvas/editor.ts';
import { abandonRun } from '../../src/cli/runStart.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { releaseLock, tryLock } from '../../src/engine/fsutil.ts';
import { RunPaths, daemonPidFile } from '../../src/engine/paths.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { findRunRepo, indexedRunRepo, readRunsIndex, reserveRunId } from '../../src/engine/runsIndex.ts';
import { shellRefDiagnostics, validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

const SRC = path.resolve(import.meta.dirname, '../../src/engine');
let tmp = '';
let seq = 0;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_RUN_REPO', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'];

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-r3misc-')));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_RUN_REPO;
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dir = (name: string) => {
  const d = path.join(tmp, `${name}-${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

// ───────────────────────────────────────────── [P2] daemon.pid stays numeric off macOS

describe('daemon.pid on the portable (non-macOS) lock path', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const asLinux = () => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
  afterEach(() => Object.defineProperty(process, 'platform', realPlatform));

  it('holds just the pid, which consumers parse as a number, and still excludes a second holder', () => {
    asLinux();
    const file = path.join(dir('lock'), 'daemon.pid');
    const fd = tryLock(file);
    expect(fd).not.toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(`${process.pid}\n`);
    // What test/e2e/harness.ts and storage.test.ts do.
    expect(Number(fs.readFileSync(file, 'utf8').trim())).toBe(process.pid);
    expect(tryLock(file)).toBeNull(); // held by a live pid (us)
    releaseLock(file, fd!);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a bare pid left by a dead process is taken over (and the new contents are a bare pid again)', () => {
    const file = path.join(dir('lock'), 'daemon.pid');
    const code = `Object.defineProperty(process, 'platform', { value: 'linux' });
      const { tryLock } = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'fsutil.ts')).href)});
      process.stdout.write(tryLock(process.env.LOCK_FILE) === null ? 'null' : 'locked');`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, LOCK_FILE: file }, encoding: 'utf8', timeout: 20_000 });
    expect(r.stdout, r.stderr).toBe('locked');
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^\d+\n$/); // the child's (now dead) pid
    asLinux();
    const fd = tryLock(file);
    expect(fd).not.toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(`${process.pid}\n`);
    releaseLock(file, fd!);
  });
});

// ───────────────────────────────────────────── [P3] run ids that name Object.prototype members

describe('runs.json lookups ignore inherited properties', () => {
  const entry = (repo: string) => ({ run_id: 'constructor', repo, workflow: 'w', status: 'active' as const, started_at: new Date().toISOString() });

  it('an unregistered "constructor" id is free: reserveRunId claims it, lookups do not find a prototype member', () => {
    const repo = dir('repo');
    const lookup = (id: string) => readRunsIndex()[id];
    expect(lookup('constructor')).toBeUndefined();
    expect(indexedRunRepo('constructor')).toBeNull();
    expect(findRunRepo('constructor', repo)).toBeNull();
    reserveRunId(entry(repo));
    expect(lookup('constructor')!.repo).toBe(repo);
    expect(indexedRunRepo('constructor')).toBe(repo);
    expect(findRunRepo('constructor', dir('elsewhere'))).toBe(repo);
    // And a second repo cannot take it over.
    expect(() => reserveRunId(entry(dir('repo')))).toThrow(/already used by/);
  });
});

// ───────────────────────────────────────────── [P1] offline stop only without a live daemon

const simpleFlow = () =>
  WorkflowSchema.parse({
    version: 1,
    name: 'simple',
    nodes: [
      { id: 'start', type: 'start' },
      { id: 's', type: 'shell', cmd: 'true' },
      { id: 'done', type: 'end' },
    ],
    edges: [
      { from: 'start.out', to: 's' },
      { from: 's.ok', to: 'done' },
    ],
  });

function makeRepo(): string {
  const repo = dir('git');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return repo;
}

const newRun = (repo: string, runId: string) =>
  createRun({ repo, runId, workflow: simpleFlow(), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(tmp, `wt-${runId}-${++seq}`) });

describe('abandonRun when the daemon does not answer', () => {
  const refused = async (): Promise<never> => {
    throw new Error('hello timed out');
  };

  it('a daemon that holds its lock but did not answer: nothing is written, the user is told to stop the run', async () => {
    const repo = makeRepo();
    const { started_at } = await newRun(repo, 'r-busy');
    const daemonLock = tryLock(daemonPidFile()); // stands in for a live, unresponsive daemon
    expect(daemonLock).not.toBeNull();
    try {
      const msg = await abandonRun(repo, 'r-busy', started_at, refused);
      expect(msg).toMatch(/could not confirm the run was stopped.*run rex-wf stop --run r-busy/);
      expect(readRunsIndex()['r-busy']!.status).toBe('active');
      expect(readEvents(new RunPaths(repo, 'r-busy').eventsFile).some((e) => e.t === 'run_stopped')).toBe(false);
    } finally {
      releaseLock(daemonPidFile(), daemonLock!);
    }
  });

  it('no daemon: the run is stopped on disk under the daemon lock, which is released afterwards', async () => {
    const repo = makeRepo();
    const { started_at } = await newRun(repo, 'r-gone');
    expect(await abandonRun(repo, 'r-gone', started_at, refused)).toMatch(/run r-gone was stopped/);
    expect(readRunsIndex()['r-gone']!.status).toBe('ended');
    expect(readEvents(new RunPaths(repo, 'r-gone').eventsFile).some((e) => e.t === 'run_stopped')).toBe(true);
    const fd = tryLock(daemonPidFile()); // a daemon could start now
    expect(fd).not.toBeNull();
    releaseLock(daemonPidFile(), fd!);
  });
});

// ───────────────────────────────────────────── [P2] a synchronizing join ends a fan-out's concurrency

describe('shared session / slot across a reconverging join', () => {
  const agents = { c: { provider: 'claude', effort: 'high', mode: 'auto' } };
  const agent = (id: string, extra: object = {}) => ({ id, type: 'agent', agent: 'c', workspace: 'worktree', prompt: id, ...extra });
  /** Error codes; the workflow must be otherwise valid so the session check is what decides. */
  const concurrent = (nodes: object[], edges: object[]) => {
    const r = validateWorkflow({ version: 1, name: 'sync', agents, nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges });
    return r.diagnostics.filter((d) => d.level === 'error').map((d) => d.code);
  };
  const fanIn = [
    { from: 'start.out', to: 'x' },
    { from: 'start.out', to: 'y' },
    { from: 'x.done', to: 'j' },
    { from: 'y.done', to: 'j' },
    { from: 'j.out', to: 'g' },
  ];
  const slot = { target: 'attach', slot: 'main', workspace: 'shared' };
  const gate = { id: 'g', type: 'gate', choices: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] };

  it('accepts start→{x,y}→join(all)→gate→{a→b | b} with a and b on one attach slot', () => {
    const diags = concurrent(
      [agent('x'), agent('y'), { id: 'j', type: 'join' }, gate, agent('a', slot), agent('b', slot)],
      [...fanIn, { from: 'g.one', to: 'a' }, { from: 'g.two', to: 'b' }, { from: 'a.done', to: 'b' }, { from: 'b.done', to: 'done' }],
    );
    expect(diags).toEqual([]);
  });

  it('still rejects a fan-out shortcut after the join (the split downstream of it is checked)', () => {
    const diags = concurrent(
      [agent('x'), agent('y'), { id: 'j', type: 'join' }, agent('r'), agent('a', slot), agent('b', slot)],
      [
        ...fanIn.slice(0, 4),
        { from: 'j.out', to: 'r' },
        { from: 'r.done', to: 'a' },
        { from: 'r.done', to: 'b' },
        { from: 'a.done', to: 'b' },
        { from: 'b.done', to: 'done' },
      ],
    );
    expect(diags).toEqual(['shared_session_concurrent']);
  });

  it('still rejects a fan-out whose branches do not both pass the join', () => {
    const diags = concurrent(
      [agent('x'), agent('y'), { id: 'j', type: 'join' }, agent('a', slot), agent('b', slot)],
      [...fanIn.slice(0, 4), { from: 'j.out', to: 'a' }, { from: 'start.out', to: 'b' }, { from: 'a.done', to: 'b' }, { from: 'b.done', to: 'done' }],
    );
    expect(diags).toEqual(['shared_session_concurrent']);
  });
});

// ───────────────────────────────────────────── [P2] `--run <other>` addresses another run

describe('rex-wf ref/refs/branch with an explicit --run', () => {
  const wf = (cmd: string) => ({
    nodes: [
      { id: 'reviewer', type: 'agent' },
      { id: 'sh', type: 'shell', cmd },
    ],
  });
  const bad = (cmd: string) => shellRefDiagnostics(wf(cmd)).map((d) => d.message);

  it('the validator does not look up another run’s node among this workflow’s nodes', () => {
    expect(bad('rex-wf ref --run previous-run tester')).toEqual([]);
    expect(bad('rex-wf ref --run=previous-run tester')).toEqual([]);
    expect(bad('"$REX_WF_BIN" refs tester --run previous-run && echo ok')).toEqual([]);
    // This run (explicitly or implicitly) is still checked, and so is a later command without --run.
    expect(bad('rex-wf ref --run "$REX_WF_RUN" tester')).toHaveLength(1);
    expect(bad('rex-wf ref tester')).toHaveLength(1);
    expect(bad('rex-wf ref tester; rex-wf ref reviewer --run old')).toHaveLength(1);
  });

  it('a rename leaves another run’s node alone and rewrites references to this run', () => {
    const cmd = [
      'rex-wf ref --run previous-run reviewer',
      '"$REX_WF_BIN" branch reviewer --run=previous-run',
      'rex-wf ref --run "$REX_WF_RUN" reviewer',
      'rex-wf ref reviewer; rex-wf refs --run old reviewer',
    ].join('\n');
    expect(renameShellRefs(cmd, 'reviewer', 'critic')).toBe(
      [
        'rex-wf ref --run previous-run reviewer',
        '"$REX_WF_BIN" branch reviewer --run=previous-run',
        'rex-wf ref --run "$REX_WF_RUN" critic',
        'rex-wf ref critic; rex-wf refs --run old reviewer',
      ].join('\n'),
    );
  });
});
