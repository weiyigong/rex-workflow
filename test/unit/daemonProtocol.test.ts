/**
 * Review finding: a daemon started before M5a (protocol 1) knows nothing of the skipped-test
 * acknowledgment, so a new CLI / canvas must refuse it (with how to restart it) instead of handing it
 * runs and gate decisions. A stand-in daemon socket answers `hello` (no real daemon, no Rex).
 *
 * The stand-in also drives the CLI paths that need a daemon: `run` (the base drifting while the
 * daemon is reached) and the streaming text canvas (its reader going away).
 */
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { DaemonVersionError, IpcClient, connectDaemon } from '../../src/engine/ipcClient.ts';
import { daemonLogFile, daemonSocket } from '../../src/engine/paths.ts';
import { DAEMON_FEATURES, PROTOCOL_VERSION, type RunSnapshot } from '../../src/schema/ipc.ts';

const BIN = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');

let stateDir = '';
let server: net.Server | null = null;
const saved = process.env.REX_WF_STATE_DIR;

/** Null when this sandbox lets a Unix socket listen; else why not (socket tests are skipped). */
let noSockets: string | null = null;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-probe-'));
  const probe = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(path.join(dir, 's'), () => resolve());
    });
    await new Promise<void>((r) => probe.close(() => r()));
  } catch (e) {
    noSockets = `Unix sockets cannot listen here (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  // Short path: Unix socket paths are limited to ~104 bytes.
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-'));
  process.env.REX_WF_STATE_DIR = stateDir;
});

const conns = new Set<net.Socket>();
const children = new Set<ChildProcess>();

afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  children.clear();
  for (const s of conns) s.destroy();
  conns.clear();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

/** Answers a request other than `hello` (without one, everything is answered like `hello`). */
type Handler = (method: string, params: unknown, sock: net.Socket) => unknown;

/**
 * A daemon stand-in that answers `hello` with the given protocol and everything else through
 * `handle`. Rejects (instead of hanging until the test times out) when the socket cannot listen.
 */
async function fakeDaemon(protocol: number, pid = 4242, handle?: Handler, features?: string[]): Promise<void> {
  const hello = { protocol, pid, version: '0.1.0', ...(features ? { features } : {}) };
  const srv = net.createServer((sock) => {
    conns.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params: unknown };
        buf = buf.slice(nl + 1);
        // `handle` sees `hello` too (before it is answered) but cannot change the answer.
        const answer = handle?.(req.method, req.params, sock);
        const result = req.method === 'hello' || !handle ? hello : answer;
        sock.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(daemonSocket(), () => {
      srv.off('error', reject);
      resolve();
    });
  });
  server = srv;
}

function gitRepo(): { repo: string; git: (...a: string[]) => void } {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-repo-')));
  const git = (...a: string[]) => void execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return { repo, git };
}

function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: stateDir, REX_WF_REX_BIN: '/nonexistent/rex' };
  delete env.REX_WF_FAKE_AGENT;
  delete env.REX_WF_NODE;
  delete env.REX_WF_RUN;
  return env;
}

/** Async: the stand-in daemon lives in this process and must keep answering. */
function runCli(cwd: string, args: string[], more: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(BIN, args, { cwd, env: { ...cliEnv(), ...more } }, (_e, stdout, stderr) => resolve({ code: child.exitCode, stdout, stderr }));
    children.add(child);
  });
}

/** Nothing registered: no run directory and no runs.json entry a later daemon would replay. */
function expectNotRegistered(repo: string, runId: string): void {
  expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs', runId))).toBe(false);
  const runsJson = path.join(stateDir, 'runs.json');
  expect(fs.existsSync(runsJson) ? fs.readFileSync(runsJson, 'utf8') : '').not.toContain(runId);
}

/**
 * What each refusal of a daemon of another version has to say, written out here and not taken from the code: what is
 * wrong, that its runs come first, and only then what stops it, and what to do after that.
 */
function drainsFirst(said: string, why: string, then = '', pid = 4242): void {
  expect(said).toContain(`${why}; finish or stop its active runs with the rex-wf that started it first; only once no run is active: kill ${pid} (it restarts on demand)${then}`);
  expect(said).not.toMatch(/stop it: kill|picks its runs up/i);
}

describe('daemon protocol negotiation', () => {
  for (const protocol of [PROTOCOL_VERSION, PROTOCOL_VERSION - 1]) it(`doctor sends only hello to a running protocol ${protocol} daemon`, async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const methods: string[] = [];
    await fakeDaemon(protocol, 4242, (method) => methods.push(method), [...DAEMON_FEATURES]);
    const r = await runCli(stateDir, ['doctor', '--json', '--config', path.join(stateDir, 'init.lua')]);
    // cliEnv has no rex binary. Check the daemon result independently.
    const check = JSON.parse(r.stdout).checks.find((c: { name: string }) => c.name === 'daemon');
    expect(check.status).toBe(protocol === PROTOCOL_VERSION ? 'warn' : 'fail'); // the stand-in does not say its build
    expect(check.message).toContain(`protocol ${protocol}`);
    expect(methods).toEqual(['hello']);
    expect(fs.readdirSync(stateDir)).toEqual(['daemon.sock']);
  });

  it('a daemon that is only looked at by doctor still goes when it is idle', async () => {
    const d = new Daemon({ idleExitMs: 0 } as never);
    const hello = (client: string) => d['handle']('hello', { client, protocol: PROTOCOL_VERSION }, null as never);
    d['lastBusy'] = 1;
    for (let i = 0; i < 3; i++) await hello('doctor');
    expect(d['lastBusy']).toBe(1);
    await hello('cli'); // somebody is about to ask for something
    expect(d['lastBusy']).toBeGreaterThan(1);
  });

  it('status --all asks for all runs, also in the shell of a run that has ended', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const run = (run_id: string, state: string) => ({ run_id, name: run_id, repo: '/r', state, nodes: [], holds: [] });
    const asked: unknown[] = [];
    await fakeDaemon(PROTOCOL_VERSION, 4242, (method, params) => {
      if (method !== 'status') return {};
      asked.push(params);
      return { runs: (params as { run_id?: string }).run_id ? [run('finished', 'completed')] : [run('busy', 'running')] };
    }, [...DAEMON_FEATURES]);
    const ids = async (...args: string[]) => {
      const r = await runCli(stateDir, ['status', '--json', ...args], { REX_WF_RUN: 'finished' });
      expect(r.code, r.stderr).toBe(0);
      return JSON.parse(r.stdout).map((s: { run_id: string }) => s.run_id);
    };
    expect(await ids()).toEqual(['finished']);
    expect(await ids('--all')).toEqual(['busy']);
    expect(asked).toEqual([{ run_id: 'finished' }, {}]);
    const both = await runCli(stateDir, ['status', '--all', '--run', 'finished']);
    expect([both.code, both.stderr]).toEqual([2, expect.stringContaining('cannot combine --all with --run')]);
    expect(asked).toHaveLength(2);
  });

  it('status shows all of a report\'s path, and where it cut anything else', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const report = `/${'a-long-folder/'.repeat(12)}report.md`;
    const node = (id: string, type: string, detail: string) => ({ id, type, status: 'done', iter: 1, detail });
    const more: [type: string, detail: string, shown: string][] = [
      ['agent', `${'a'.repeat(79)}🧪`, `${'a'.repeat(79)}…`], // it is two columns wide, and stays whole or goes
      ['agent', `${'a'.repeat(78)}🧪`, `${'a'.repeat(78)}🧪`],
      ['agent', `${'a'.repeat(79)}e\u0301bc`, `${'a'.repeat(79)}e\u0301…`],
      ['agent', `${'a'.repeat(78)}👩‍🔬 and more`, `${'a'.repeat(78)}👩‍🔬…`],
      ['agent', 'one\r\ntwo', 'one…'],
      ['agent', 'one\r\n\r\n', 'one'],
      ['agent', 'a\x1b[31mb\rc\td\u202ee', 'a\\u001b[31mb\\rc\\td\\u202ee'],
      ['report', '/a\nb/🧪\r/\x1b]0;x\x07/report.md', '/a\\nb/🧪\\r/\\u001b]0;x\\u0007/report.md'],
    ];
    const nodes = [node('rep', 'report', report), node('long', 'agent', 'x'.repeat(81)), node('fits', 'agent', 'y'.repeat(80)), node('two', 'agent', 'first\nsecond'), ...more.map(([type, detail], i) => node(`m${i}`, type, detail))];
    await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ runs: [{ run_id: 'r', workflow: 'w', state: 'running', nodes }] }), [...DAEMON_FEATURES]);
    const r = await runCli(stateDir, ['status', '--all']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split('\n').flatMap((l) => l.split('  — ').slice(1))).toEqual([report, `${'x'.repeat(80)}…`, 'y'.repeat(80), 'first…', ...more.map(([, , shown]) => shown)]);
  });

  it('status shows the command of a daemon from before without its placeholders, and --json what the daemon said', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const at = (id: string, command: string, more: object = {}) => ({ id, type: 'wait', status: 'waiting', iter: 1, detail: null, started_at: '2026-01-01T00:00:00.000Z', wait: { signal: 's', deadline: null, command, ...more } });
    const nodes = [at('bare', 'rex-wf signal --node bare --data score=<number> --data status=<string>'), at('quoted', "rex-wf signal --node quoted --data status='<string>'"), at('new', 'rex-wf signal --node new --data by', { data: { by: 'step' } }), at('none', 'rex-wf signal --node none')];
    await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ runs: [{ run_id: 'r', workflow: 'w', state: 'running', nodes }] }), [...DAEMON_FEATURES]);
    const { stdout } = await runCli(stateDir, ['status', '--all']);
    expect(stdout.split('\n').filter((l) => /signal --node|fill/.test(l)).map((l) => l.trim())).toEqual([
      'send it: rex-wf signal --node bare --data score --data status', 'fill each --data with =VALUE (score: number, status: string)',
      'send it: rex-wf signal --node quoted --data status', 'fill each --data with =VALUE (status: string)',
      'send it: rex-wf signal --node new --data by', 'fill each --data with =VALUE (by: step)',
      'send it: rex-wf signal --node none',
    ]);
    expect(JSON.parse((await runCli(stateDir, ['status', '--all', '--json'])).stdout)[0].nodes).toEqual(nodes);
  });

  it.each<[string, object]>([
    ['plugins that are no list', { api_revision: 70, plugins: {} }],
    ['plugins that are none', { api_revision: 69, plugins: [null, 7] }],
    ['nothing', {}],
  ])('a run that has started is said to have, when Rex answers with %s', async (_what, answer) => {
    if (noSockets) return expect(noSockets).toBeNull();
    const rex = path.join(stateDir, 'rex');
    const answers = { 'server.status': answer, 'session.list_blocks': { blocks: [{ block_id: 'b1', flavor: 'com.superlogical.terminal.shell' }] } };
    fs.writeFileSync(rex, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(path.join(stateDir, 'asked'))}, process.argv.at(-2) + '\\n');\nconsole.log(JSON.stringify(${JSON.stringify(answers)}[process.argv.at(-2)] ?? {}));\n`, { mode: 0o755 });
    const methods: string[] = [];
    const snap = { run_id: 'late', workflow: 'w', state: 'running', rex_session: 's1', canvas_block: 'b1', nodes: [] };
    await fakeDaemon(PROTOCOL_VERSION, 4242, (m) => (methods.push(m), { ok: true, runs: [snap] }), [...DAEMON_FEATURES]);
    const { repo } = gitRepo();
    try {
      fs.writeFileSync(path.join(repo, 'wf.json'), JSON.stringify({ version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 's', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 's' }, { from: 's.ok', to: 'done' }] }));
      const r = await runCli(repo, ['run', './wf.json', '--input', 'x', '--run-id=late'], { REX_WF_REX_BIN: rex });
      expect([r.code, r.stderr]).toEqual([0, expect.not.stringContaining('is not a function')]);
      expect(r.stdout).toContain('started late');
      expect(methods.filter((m) => m === 'start_run' || m === 'stop')).toEqual(['start_run']);
      const asked = fs.readFileSync(path.join(stateDir, 'asked'), 'utf8').split('\n');
      expect(asked.filter((m) => m === 'session.list_blocks')).toHaveLength(1);
      expect(asked).toContain('server.status'); // it did get that far
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it('a Rex that never answers holds up no run that has started, and is not left behind', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const [rex, pids] = [path.join(stateDir, 'rex'), path.join(stateDir, 'pids')];
    fs.writeFileSync(rex, `#!/bin/sh\necho $$ >> '${pids}'\nexec sleep 30\n`, { mode: 0o755 });
    await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, runs: [{ run_id: 'late', rex_session: 's1', canvas_block: 'b1', nodes: [] }] }), [...DAEMON_FEATURES]);
    const { repo } = gitRepo();
    try {
      fs.writeFileSync(path.join(repo, 'wf.json'), JSON.stringify({ version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 's', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 's' }, { from: 's.ok', to: 'done' }] }));
      const t0 = Date.now();
      const r = await runCli(repo, ['run', './wf.json', '--input', 'x', '--run-id=late'], { REX_WF_REX_BIN: rex });
      expect([r.code, r.stdout], r.stderr).toEqual([0, expect.stringMatching(/started late[^\n]*\n {2}open it: [^\n]*\n$/)]);
      expect(Date.now() - t0).toBeLessThan(15_000);
      const asked = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
      expect(asked).toHaveLength(1);
      await vi.waitFor(() => expect(() => process.kill(asked[0]!, 0)).toThrow('ESRCH'), 3000);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses daemons that would drop what a landing or a control is pinned to (protocol 4)', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    expect(PROTOCOL_VERSION).toBe(5);
    await fakeDaemon(4);
    await expect(connectDaemon()).rejects.toThrow(/older version.*protocol 4.*needs 5/);
    expect(fs.existsSync(daemonLogFile())).toBe(false);
  });

  it('refuses a pre-ack daemon (protocol 1) with restart instructions, and does not try to start another', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    await fakeDaemon(1, 4242);
    const err = await connectDaemon().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonVersionError);
    drainsFirst((err as Error).message, `rex-wf daemon is an older version (protocol 1, this rex-wf needs ${PROTOCOL_VERSION})`);
    // startDaemonProcess() would have opened the daemon log: the old daemon holds the lock anyway.
    expect(fs.existsSync(daemonLogFile())).toBe(false);
  });

  it.each<[string, unknown, string | null, boolean]>([
    ['no pid is written down', 4242, null, true],
    ['that very pid is', 4242, '4242\n', true],
    ['another pid is', 4242, '4243\n', false],
    ['the file of the pid is empty', 4242, '', false],
    ['it says none', null, null, false],
    ['it says a command', '1; touch x', null, false],
    ['it says that of a group', -4242, null, false],
    ['it says 0', 0, '0\n', false],
    ['it says a part of one', 1.5, null, false],
  ])('names a process to kill only if the daemon can be that one: %s', async (_what, pid, file, sure) => {
    if (noSockets) return expect(noSockets).toBeNull();
    if (file !== null) fs.writeFileSync(path.join(stateDir, 'daemon.pid'), file);
    await fakeDaemon(1, pid as number);
    const { message } = (await connectDaemon().catch((e: unknown) => e)) as Error;
    if (sure) return drainsFirst(message, '(protocol 1, this rex-wf needs 5)');
    expect(message).toMatch(/; finish or stop its active runs with the rex-wf that started it first; only once no run is active: .*rex-wf doctor/);
    expect(message).not.toMatch(/kill|touch|4242|1\.5/);
  });

  it('a newer daemon is refused too', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    await fakeDaemon(PROTOCOL_VERSION + 1, 7);
    const err = (await connectDaemon().catch((e: unknown) => e)) as Error;
    drainsFirst(err.message, `rex-wf daemon is a newer version (protocol ${PROTOCOL_VERSION + 1}, this rex-wf needs ${PROTOCOL_VERSION})`, '', 7);
  });

  it('a daemon speaking this protocol is accepted', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    await fakeDaemon(PROTOCOL_VERSION);
    const c = await connectDaemon();
    c.close();
  });

  it('rex-wf run with a pre-ack daemon refuses before registering the run (nothing left to replay)', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    await fakeDaemon(1, 4242);
    const { repo } = gitRepo();
    try {
      const r = await runCli(repo, ['run', 'template:solo', '--input', 'x', '--run-id=r-old']);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('rex-wf daemon is an older version (protocol 1');
      expect(r.stderr).toContain('kill 4242');
      expectNotRegistered(repo, 'r-old');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  const PINS = { run_id: 'r', expected_repo: '/r', expected_started_at: '2026-01-01T00:00:00.000Z' };

  it('a rebind is not sent to a daemon that does not check the host of a pane; other recoveries are', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const sent: unknown[] = [];
    await fakeDaemon(PROTOCOL_VERSION, 4242, (m, p) => (m === 'hello' ? null : (sent.push((p as { action: string }).action), { ok: true })), ['notify', 'reply_sources']);
    const c = await connectDaemon();
    const err = await c.call('recover', { ...PINS, expected_iter: 1, expected_holds: [], node: 'helper', action: 'rebind', block_id: 'b' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonVersionError);
    drainsFirst((err as Error).message, "older version that does not check a pane's host");
    await c.call('recover', { ...PINS, expected_iter: 1, expected_holds: [], node: 'helper', action: 'clear' });
    c.close();
    expect(sent).toEqual(['clear']);
  });

  it('a rebind is sent to a daemon of this version', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { features } = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
    expect(features).toContain('same_host');
    await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, detail: 'rebound' }), features);
    const c = await connectDaemon();
    await expect(c.call('recover', { ...PINS, expected_iter: 1, expected_holds: [], node: 'helper', action: 'rebind', block_id: 'b' })).resolves.toMatchObject({ detail: 'rebound' });
    c.close();
  });

  describe('replies combined by an open agent', () => {
    /** A Rex with the open agent `c`, and copies of two others' replies as Home leaves them (a draft). */
    function openAgent(): { env: NodeJS.ProcessEnv; dir: string; draft: string } {
      const dir = path.join(stateDir, 'plain');
      const draft = path.join(stateDir, 'drafts', 'replies-1');
      fs.mkdirSync(dir);
      fs.mkdirSync(draft, { recursive: true });
      const text = 'Use a lexer.';
      fs.writeFileSync(path.join(draft, '1-ada.txt'), text);
      fs.writeFileSync(path.join(draft, 'replies.json'), JSON.stringify({ version: 1, replies: [{ file: '1-ada.txt', name: 'Ada', agent: 'codex', source: 'a', captured_at: '2026-01-01T00:00:00Z', cut: null, sha256: '0' }] }));
      const rex = path.join(stateDir, 'rex');
      const answers = {
        size: {},
        process: { foreground: { pid: 7, name: 'codex' } },
        program_status: { records: [{ state: 'idle', updated_at: '2026-01-01T00:00:00Z', owner: { pid: 7, name: 'codex' } }] },
        'session.list': { sessions: [{ session_id: 's', label: 'work' }] },
        'session.list_blocks': { blocks: [{ block_id: 'c', label: 'Cyd' }] },
        'session.view': { windows: [] },
        'target.resolve': { results: [{ status: 'resolved', target: { session_id: 's' } }] },
      };
      fs.writeFileSync(rex, `#!${process.execPath}\nconst a = ${JSON.stringify(answers)};\nconsole.log(JSON.stringify(a[process.argv.at(-2)] ?? {}));\n`, { mode: 0o755 });
      return { env: { REX_WF_REX_BIN: rex, REX_WF_REX_SERVER: '' }, dir, draft };
    }
    const args = (draft: string, attach: boolean) => ['run', 'template:synthesize', ...(attach ? ['--attach', '--bind', 'synthesize=c'] : []), '--replies', draft, '--input', 'x', '--run-id=syn'];

    // Phase 3c review, 2: such a daemon would bind a later rebind to a tab a reply came from.
    it('are not handed to a running daemon that does not know which tabs to keep out of: nothing is registered', async ({ skip }) => {
      skip(!!noSockets, noSockets ?? undefined);
      const { env, dir, draft } = openAgent();
      const methods: string[] = [];
      await fakeDaemon(PROTOCOL_VERSION, 4242, (m) => void methods.push(m), ['notify']);
      const r = await runCli(dir, args(draft, true), env);
      expect(r.code).not.toBe(0);
      drainsFirst(r.stderr, 'which tabs to keep out of when an open agent combines replies', ', then start this again; in a Git repository');
      expect(methods).toEqual(['hello']);
      expect(fs.existsSync(path.join(stateDir, 'runs', 'syn'))).toBe(false);
      expectNotRegistered(dir, 'syn');
      expect(fs.existsSync(draft)).toBe(true);
    }, 30_000);

    // Codex review of the same-host guard, 1: such a daemon delivers into a pane on another host.
    it('are not handed to a running daemon that does not check the host of a pane either', async ({ skip }) => {
      skip(!!noSockets, noSockets ?? undefined);
      const { env, dir, draft } = openAgent();
      const methods: string[] = [];
      await fakeDaemon(PROTOCOL_VERSION, 4242, (m) => void methods.push(m), ['notify', 'reply_sources']);
      const r = await runCli(dir, args(draft, true), env);
      expect(r.code).not.toBe(0);
      drainsFirst(r.stderr, "older version that does not check a pane's host", ', then start this again');
      expect(methods).toEqual(['hello']);
      expectNotRegistered(dir, 'syn');
      expect(fs.existsSync(draft)).toBe(true);
    }, 30_000);

    it('are by a new agent, whatever the daemon knows', async ({ skip }) => {
      skip(!!noSockets, noSockets ?? undefined);
      const { env, draft } = openAgent();
      const methods: string[] = [];
      await fakeDaemon(PROTOCOL_VERSION, 4242, (m) => (methods.push(m), { ok: true, runs: [] }), ['notify']);
      const { repo } = gitRepo();
      try {
        const r = await runCli(repo, args(draft, false), env);
        expect([r.code, r.stdout]).toEqual([0, expect.stringContaining('started syn')]);
        expect(methods).toContain('start_run');
        expect(fs.existsSync(draft)).toBe(false);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }, 30_000);

    // Phase 3c review, 13.
    it('a run that started is reported as started, even if the copies cannot be removed', async ({ skip }) => {
      skip(!!noSockets, noSockets ?? undefined);
      const { env, dir, draft } = openAgent();
      const features = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
      await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, runs: [] }), features.features);
      fs.chmodSync(draft, 0o500);
      try {
        const r = await runCli(dir, args(draft, true), env);
        expect([r.code, r.stdout]).toEqual([0, expect.stringContaining('started syn')]);
        expect(r.stderr).toMatch(/warning: .*drafts.replies-1.* could not be removed/);
        expect(fs.existsSync(path.join(draft, '1-ada.txt'))).toBe(true);
      } finally {
        fs.chmodSync(draft, 0o700);
      }
    }, 30_000);
  });

  // Test-environment finding: without an `error` handler a sandbox that refuses `listen` (EPERM)
  // left every socket test waiting for its 30 s timeout with an uncaught error.
  it('the stand-in daemon reports a socket that cannot listen instead of hanging', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    process.env.REX_WF_STATE_DIR = path.join(stateDir, 'no', 'such', 'dir');
    await expect(fakeDaemon(PROTOCOL_VERSION)).rejects.toMatchObject({ code: expect.stringMatching(/^E/) });
    expect(server).toBeNull();
  });

  it('the daemon reports the current protocol in hello', async () => {
    const d = new Daemon({ idleExitMs: 0 });
    const handle = (d as unknown as { handle(m: string, p: unknown, s: unknown, f: unknown): Promise<{ protocol: number; pid: number }> }).handle.bind(d);
    expect(await handle('hello', { protocol: PROTOCOL_VERSION, client: 'cli' }, null, () => undefined)).toMatchObject({ protocol: PROTOCOL_VERSION, pid: process.pid });
  });
});

describe('who may change something, over a real socket', () => {
  const CHANGES = ['start_run', 'pause', 'resume', 'stop', 'gate_decide', 'recover', 'signal', 'hook_retry', 'shutdown'] as const;
  type Answer = { id: number; ok: boolean; result?: unknown; error?: string };

  /** The connections of a real daemon, whose methods only note that they were reached. */
  async function daemon() {
    const d = new Daemon({ idleExitMs: 0 }) as any;
    const reached: string[] = [];
    const real = d.handle.bind(d);
    d.handle = async (method: string, params: unknown, sock: unknown) => (method === 'hello' ? real(method, params, sock) : (reached.push(method), { done: method }));
    const srv = net.createServer((sock) => {
      conns.add(sock);
      d.onConnection(sock);
    });
    await new Promise<void>((resolve, reject) => void srv.once('error', reject).listen(daemonSocket(), resolve));
    server = srv;
    return reached;
  }
  /** Sends all of it in one piece, and resolves with one answer for each, by their ids. */
  async function pipelined(...requests: [method: string, params?: unknown][]): Promise<Answer[]> {
    const sock = net.connect(daemonSocket());
    conns.add(sock);
    sock.write(requests.map(([method, params], id) => `${JSON.stringify({ id, method, params })}\n`).join(''));
    let buf = '';
    for await (const chunk of sock) {
      buf += chunk;
      if (buf.split('\n').length > requests.length) break;
    }
    return buf.trim().split('\n').map((l) => JSON.parse(l) as Answer).sort((a, b) => a.id - b.id);
  }
  const hello = (protocol?: unknown): [string, unknown] => ['hello', { client: 'cli', ...(protocol === undefined ? {} : { protocol }) }];

  it('nobody who has not said which protocol they speak', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const reached = await daemon();
    for (const m of CHANGES) {
      const [a, b, c] = await pipelined([m, {}], hello(), [m, {}]);
      expect([a!.ok, b!.ok, c!.ok]).toEqual([false, true, false]);
      for (const x of [a!, c!]) expect(x.error).toBe(`${m} was refused, and nothing was done: this connection did not say hello first, and this rex-wf daemon needs protocol ${PROTOCOL_VERSION}`);
    }
    expect(reached).toEqual([]);
  });

  it.each([PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1, String(PROTOCOL_VERSION), null])('nobody who speaks protocol %j', async (protocol) => {
    if (noSockets) return expect(noSockets).toBeNull();
    const reached = await daemon();
    for (const m of CHANGES) {
      const [, x, looks] = await pipelined(hello(protocol), [m, {}], ['status', {}]);
      expect(x).toMatchObject({ ok: false, error: expect.stringContaining(`this connection speaks protocol ${protocol}`) });
      expect(looks!.ok).toBe(true); // it may still ask how things are
    }
    expect(reached).toEqual(CHANGES.map(() => 'status'));
  });

  it('whoever says hello with this one, for as long as that is the last thing they said, and for no other connection', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const reached = await daemon();
    const answers = await pipelined(hello(PROTOCOL_VERSION), ...CHANGES.map((m): [string, unknown] => [m, {}]), hello(PROTOCOL_VERSION - 1), ['stop', {}], hello(PROTOCOL_VERSION), ['pause', {}]);
    expect(answers.map((a) => a.ok)).toEqual([true, ...CHANGES.map(() => true), true, false, true, true]);
    expect(reached).toEqual([...CHANGES, 'pause']);
    expect((await pipelined(['stop', {}]))[0]!.ok).toBe(false);
    expect(reached).toHaveLength(CHANGES.length + 1);
    const c = await connectDaemon({ autostart: false }); // what every client of rex-wf does
    await expect(c.call('shutdown', {} as never)).resolves.toEqual({ done: 'shutdown' });
    c.close();
  });
});

describe('canvas_focus over the daemon socket', () => {
  it('targets subscribed canvases, counts acknowledgments, and rejects stale iterations without calling a gate decision', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const d = new Daemon() as unknown as {
      onConnection(sock: net.Socket): void;
      hosts: Map<string, { snapshot(): RunSnapshot }>;
    };
    let iter = 2;
    let gateStatus = 'waiting on you';
    const snapshot = (run_id: string) => ({
      run_id, nodes: [{ type: 'gate', id: 'review', status: gateStatus, iter, holds: [{ reason: 'loop_exhausted' }] }],
    }) as RunSnapshot;
    d.hosts.set('r1', { snapshot: () => snapshot('r1') });
    d.hosts.set('r2', { snapshot: () => snapshot('r2') });
    const srv = net.createServer((socket) => {
      conns.add(socket);
      d.onConnection(socket);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(daemonSocket(), resolve);
    });
    server = srv;
    const [caller, main, other, home, ignored] = await Promise.all(Array.from({ length: 5 }, () => IpcClient.connect()));
    const received: unknown[] = [];
    try {
      await main!.subscribeCanvas('r1', 'block:1', () => {}, (e) => {
        received.push([e.canvas_id, e.node_id, e.iter]);
        return e.iter === e.snapshot?.nodes[0]?.iter && (!e.pending_gate || e.snapshot.nodes[0]?.status === 'waiting on you');
      });
      await other!.subscribeCanvas('r2', 'block:2', () => {}, (e) => {
        received.push(e);
        return true;
      });
      await ignored!.subscribeCanvas('r1', 'block:ignored', () => {}, () => false);
      home!.onEvent((e) => { if (e.event === 'canvas_focus') received.push(e); });
      await home!.call('subscribe', {});
      const target = { node_id: 'review', iter: 2 };
      await expect(caller!.call('canvas_focus', { ...target, run_id: 'r1' })).resolves.toEqual({ status: 'current', handled: ['block:1'] });
      expect(received).toEqual([['block:1', 'review', 2]]);
      await expect(caller!.call('canvas_focus', { ...target, canvas_id: 'block:1' })).resolves.toEqual({ status: 'current', handled: ['block:1'] });
      iter = 3;
      await expect(caller!.call('canvas_focus', { ...target, canvas_id: 'block:1', run_id: 'r1' })).resolves.toEqual({ status: 'stale', handled: [] });
      expect(received).toHaveLength(3);
      gateStatus = 'approved';
      await expect(caller!.call('canvas_focus', { ...target, iter: 3, run_id: 'r1', pending_gate: true })).resolves.toEqual({ status: 'stale', handled: [] });
      await main!.call('subscribe', { run_id: 'r1' });
      await expect(caller!.call('canvas_focus', { ...target, iter: 3, run_id: 'r1' })).resolves.toEqual({ status: 'current', handled: [] });
      expect(received).toHaveLength(4);
    } finally {
      for (const client of [caller, main, other, home, ignored]) client!.close();
    }
  });
});

// Codex re-review P1: `run` checked the confirmed plan, then awaited the daemon, and createRun read the
// branch and HEAD again: a branch switch or commit in that window started a run on an unconfirmed
// base. The stand-in changes the repo while answering `hello` (exactly that window).
describe('rex-wf run starts from the base it previewed', () => {
  it('a command that an older daemon cannot run is not handed to it; any other still is', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    const run = async (sh: object, id: string, report?: { id: string; type: string; template: string }) => {
      const wf = { version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 'bench', type: 'shell', ...sh }, ...(report ? [report] : []), { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'bench' }, { from: 'bench.ok', to: report?.id ?? 'done' }, ...(report ? [{ from: `${report.id}.out`, to: 'done' }] : [])] };
      fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'w.json'), JSON.stringify(wf));
      return runCli(repo, ['run', 'w', '--input', 'x', `--run-id=${id}`]);
    };
    try {
      await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, runs: [] }), ['notify', 'reply_sources', 'same_host']);
      for (const [i, sh] of [{ argv: ['true'] }, { cmd: 'true', env: { A: '1' } }, { cmd: 'true', subdir: 'x' }, { cmd: 'true', cwd: 'run' }].entries()) {
        const r = await run(sh, `new${i}`);
        expect(r.code, JSON.stringify(sh)).not.toBe(0);
        drainsFirst(r.stderr, 'older version that does not know how bench is to be run (argv, env, subdir or its cwd)', ', then start this again');
        expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs', `new${i}`))).toBe(false);
      }
      // Nor is a variable that it would leave as it is written, in any text of any step.
      for (const [who, r] of [
        ['bench', await run({ cmd: 'ls "{{run.repo}}"' }, 'var')],
        ['say', await run({ cmd: 'true' }, 'var', { id: 'say', type: 'report', template: 'in {{ run.repo }}' })],
      ] as const) {
        expect(r.code, who).not.toBe(0);
        drainsFirst(r.stderr, `older version that does not know {{run.repo}}, which ${who} uses`, ', then start this again');
        expectNotRegistered(repo, 'var');
      }
      expect((await run({ cmd: 'echo "{{run.input}} {{run.id}}"', cwd: 'integration' }, 'old')).stdout).toContain('started old');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('a command that reports its verdict, and data that is a number or a boolean, are not handed to a daemon that does not know them', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    const run = async (node: object, id: string, out = 'ok') => {
      const wf = { version: 1, name: 'w', agents: { a: { provider: 'codex' } }, nodes: [{ id: 'start', type: 'start' }, { id: 'bench', ...node }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'bench' }, { from: `bench.${out}`, to: 'done' }] };
      fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'w.json'), JSON.stringify(wf));
      return runCli(repo, ['run', 'w', '--input', 'x', `--run-id=${id}`]);
    };
    const json = { type: 'shell', cmd: 'true', result_mode: 'json' };
    const agent = (type: string) => ({ type: 'agent', agent: 'a', prompt: 'p', data_schema: { n: { type } } });
    try {
      const { features } = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
      expect(features).toContain('shell_result_json');
      await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, runs: [] }), features.filter((f) => f !== 'shell_result_json'));
      for (const [i, [node, what, out]] of ([[json, 'the JSON result of bench (result_mode)'], [agent('number'), 'the number and boolean data fields of bench', 'done'], [agent('boolean'), 'the number and boolean data fields of bench', 'done']] as [object, string, string?][]).entries()) {
        const r = await run(node, `res${i}`, out);
        expect(r.code, what).not.toBe(0);
        drainsFirst(r.stderr, `older version that does not know ${what}`, ', then start this again');
        expectNotRegistered(repo, `res${i}`);
      }
      expect((await run({ type: 'shell', cmd: 'true', result_mode: 'exit_code' }, 'plain')).stdout).toContain('started plain');
      expect((await run(agent('string'), 'text', 'done')).stdout).toContain('started text');
      for (const c of conns) c.destroy();
      await new Promise<void>((r) => server!.close(() => r()));
      await fakeDaemon(PROTOCOL_VERSION, 4242, () => ({ ok: true, runs: [] }), features);
      expect((await run(json, 'new')).stdout).toContain('started new');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('a workflow with a wait step is not handed to a daemon that does not know them, nor is a signal', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    const run = (node: object, id: string, out: string) => {
      const wf = { version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 'ci', ...node }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'ci' }, { from: `ci.${out}`, to: 'done' }] };
      fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'w.json'), JSON.stringify(wf));
      return runCli(repo, ['run', 'w', '--input', 'x', `--run-id=${id}`]);
    };
    const wait = { type: 'wait', signal: 'ci.done' };
    const signal = (...more: string[]) => runCli(repo, ['signal', '--run', 'new', '--node', 'ci', '--iter', '1', '--signal-id', 's1', ...more]);
    try {
      const { features } = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
      expect(features).toContain('wait_signal');
      const asked: unknown[] = [];
      let status = 'delivered';
      const answer: Handler = (method, params) => (method === 'signal' ? (asked.push(params), { status, node: 'ci', iter: 1, signal: 'ci.done' }) : { ok: true, runs: [] });
      await fakeDaemon(PROTOCOL_VERSION, 4242, answer, features);
      expect((await run(wait, 'new', 'received')).stdout).toContain('started new');
      expect(await signal('--data', 'a=1', '--summary', 'ok')).toMatchObject({ code: 0, stdout: 'delivered: ci.done to ci iteration 1 of new\n', stderr: expect.stringContaining('warning: without --started-at this is for whichever run has the id new now') });
      expect(asked).toEqual([{ run_id: 'new', node: 'ci', iter: 1, signal_id: 's1', data: { a: '1' }, summary: 'ok' }]);
      status = 'duplicate';
      const again = await signal('--json');
      expect([again.code, JSON.parse(again.stdout)]).toEqual([0, { status: 'duplicate', run_id: 'new', node: 'ci', iter: 1, signal: 'ci.done', signal_id: 's1' }]);
      for (const c of conns) c.destroy();
      await new Promise<void>((r) => server!.close(() => r()));
      await fakeDaemon(PROTOCOL_VERSION, 4242, answer, features.filter((f) => f !== 'wait_signal'));
      const r = await run(wait, 'refused', 'received');
      expect(r.code).not.toBe(0);
      drainsFirst(r.stderr, 'older version that does not know wait steps (ci)', ', then start this again');
      expectNotRegistered(repo, 'refused');
      const old = await signal();
      expect(old.code).not.toBe(0);
      drainsFirst(old.stderr, 'older version that does not know wait steps', ', then send this again');
      expect(asked).toHaveLength(2);
      expect((await run({ type: 'shell', cmd: 'true' }, 'plain', 'ok')).stdout).toContain('started plain');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('a workflow with notification hooks is not handed to a daemon that does not know them, nor is a retry', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    const run = (id: string, notifications: object[]) => {
      const wf = { version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 's', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 's' }, { from: 's.ok', to: 'done' }], notifications };
      fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'w.json'), JSON.stringify(wf));
      return runCli(repo, ['run', 'w', `--run-id=${id}`]);
    };
    const hook = { id: 'ping', events: ['finish'], target: { type: 'command', argv: ['true'] } };
    try {
      const { features } = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
      const asked: unknown[] = [];
      const answer: Handler = (method, params) => (method === 'hook_retry' && asked.push(params), { ok: true, runs: [], queued: [] });
      const stop = () => (conns.forEach((c) => c.destroy()), new Promise<void>((r) => server!.close(() => r())));
      await fakeDaemon(PROTOCOL_VERSION, 4242, answer, features);
      expect((await run('new', [hook])).stdout).toContain('started new');
      expect(await runCli(repo, ['hooks', 'retry', '--run', 'new', '--all'])).toMatchObject({ code: 0, stdout: 'nothing failed and nothing is unknown\n' });
      expect(asked).toEqual([{ run_id: 'new', all: true }]);
      await stop();
      await fakeDaemon(PROTOCOL_VERSION, 4242, answer, features.filter((f) => f !== 'notify_hooks'));
      const r = await run('refused', [hook]);
      expect(r.code).not.toBe(0);
      drainsFirst(r.stderr, 'older version that does not know the notification hooks of w (ping)', ', then start this again');
      expectNotRegistered(repo, 'refused');
      const again = await runCli(repo, ['hooks', 'retry', '--run', 'new', '--all']);
      expect(again.code).not.toBe(0);
      drainsFirst(again.stderr, 'older version that does not know notification hooks', ', then try again');
      expect(asked).toHaveLength(1);
      expect((await runCli(repo, ['hooks', '--run', 'new'])).stdout).toBe('nothing to tell yet\n');
      expect((await run('plain', [])).stdout).toContain('started plain');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('a script that lost its permission to run while the daemon is reached: exit 3, nothing registered', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    try {
      const script = path.join(repo, 'x.sh');
      fs.writeFileSync(script, '#!/bin/sh\n');
      fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'w.json'), JSON.stringify({ version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, { id: 's', type: 'shell', argv: ['./x.sh'] }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 's' }, { from: 's.ok', to: 'done' }] }));
      const { features } = (await new Daemon({ idleExitMs: 0 } as never)['handle']('hello', {} as never, null as never)) as { features: string[] };
      let mode = 0;
      await fakeDaemon(PROTOCOL_VERSION, 4242, (method) => (method === 'hello' && fs.chmodSync(script, mode), {}), features);
      for (const [from, to, why] of [[0o755, 0o644, /x\.sh.* now sha256 \w+, not executable/], [0o644, 0o755, /x\.sh.*was sha256 \w+, not executable/]] as const) {
        fs.chmodSync(script, from);
        mode = to;
        const r = await runCli(repo, ['run', 'w', '--input', 'x', '--run-id=r-mode']);
        expect([r.code, r.stderr]).toEqual([3, expect.stringMatching(why)]);
        expectNotRegistered(repo, 'r-mode');
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  const cases: [string, (repo: string, git: (...a: string[]) => void) => void, RegExp][] = [
    ['a branch switch', (_r, git) => git('switch', '-q', '-c', 'elsewhere'), /\(was main, now elsewhere\)/],
    [
      'a commit',
      (r, git) => {
        fs.writeFileSync(path.join(r, 'b.txt'), 'more\n');
        git('add', 'b.txt');
        git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more');
      },
      /\(was [0-9a-f]{7,}, now [0-9a-f]{7,}\)/,
    ],
  ];
  for (const [what, change, why] of cases) {
    it(`${what} while the daemon is reached: exit 3, nothing registered`, async ({ skip }) => {
      skip(!!noSockets, noSockets ?? undefined);
      const { repo, git } = gitRepo();
      try {
        let changed = false;
        await fakeDaemon(PROTOCOL_VERSION, 4242, (method) => {
          if (method === 'hello' && !changed) {
            changed = true;
            change(repo, git);
          }
          return {};
        });
        const r = await runCli(repo, ['run', 'template:solo', '--input', 'x', '--run-id=r-drift']);
        expect(changed).toBe(true);
        expect(r.stderr).toMatch(/^rex-wf: the launch plan changed since it was confirmed: /m);
        expect(r.stderr).toMatch(why);
        expect(r.stderr).toMatch(/; nothing was started\n/m);
        expect(r.code).toBe(3);
        expectNotRegistered(repo, 'r-drift');
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }, 30_000);
  }

  it('an instructions file edited while the daemon is reached: exit 3, nothing registered', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const { repo } = gitRepo();
    try {
      const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
      wf.agents.worker.instructions_file = 'worker.md';
      delete wf.agents.worker.instructions;
      fs.writeFileSync(path.join(repo, 'wf.json'), JSON.stringify(wf));
      fs.writeFileSync(path.join(repo, 'worker.md'), 'Be careful.\n');
      await fakeDaemon(PROTOCOL_VERSION, 4242, (method) => {
        if (method === 'hello') fs.writeFileSync(path.join(repo, 'worker.md'), 'Delete everything.\n');
        return {};
      });
      const r = await runCli(repo, ['run', './wf.json', '--input', 'x', '--run-id=r-instr']);
      expect(r.stderr).toMatch(/^rex-wf: the launch plan changed since it was confirmed: [^\n]*; nothing was started\n/m);
      expect(r.stderr).toMatch(/worker/);
      expect(r.code).toBe(3);
      expectNotRegistered(repo, 'r-instr');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);
});

// Codex re-review P2: the process-wide EPIPE swallow kept `canvas --text --run ID | head -n 1`
// subscribed and waiting forever once `head` exited.
describe('rex-wf canvas --text --run streams until its reader goes away', () => {
  it('a reader that closes after the first update ends it (exit 0) and its subscription', async ({ skip }) => {
    skip(!!noSockets, noSockets ?? undefined);
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-cv-')));
    const timers: NodeJS.Timeout[] = [];
    let subscriberClosed = false;
    try {
      // findRunRepo finds the run by its directory above the working folder.
      fs.mkdirSync(path.join(cwd, '.rex-wf', 'runs', 'r-stream'), { recursive: true });
      const snap = (n: number) => ({ run_id: 'r-stream', repo: cwd, workflow: 'solo', state: 'running', detail: `tick ${n}`, nodes: [], edges: [], holds: [], overrides: [] });
      let n = 0;
      await fakeDaemon(PROTOCOL_VERSION, 4242, (method, _p, sock) => {
        if (method === 'status') return { runs: [snap(n++)] };
        if (method === 'subscribe') {
          sock.on('close', () => (subscriberClosed = true));
          timers.push(setInterval(() => sock.writable && sock.write(JSON.stringify({ event: 'run_update', run_id: 'r-stream', snapshot: snap(n++) }) + '\n'), 20));
        }
        return {};
      });
      const child = spawn(BIN, ['canvas', '--text', '--run', 'r-stream'], { cwd, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      let stderr = '';
      child.stderr!.on('data', (d: Buffer) => (stderr += d));
      child.stdout!.once('data', () => child.stdout!.destroy()); // like `| head -n 1`
      const exit = await new Promise<number | string | null>((resolve) => {
        const t = setTimeout(() => resolve('still running after 5 s'), 5000);
        child.on('exit', (code) => {
          clearTimeout(t);
          resolve(code);
        });
      });
      expect(exit, stderr).toBe(0);
      expect(stderr).not.toMatch(/EPIPE|Error/);
      await new Promise((r) => setTimeout(r, 100));
      expect(subscriberClosed).toBe(true);
    } finally {
      for (const t of timers) clearInterval(t);
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
