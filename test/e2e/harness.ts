/**
 * End-to-end harness: real daemon, real Rex panes, fake agent. Runs ONLY against an isolated Rex
 * server given by REXWF_E2E_SERVER (e.g. unix:///…/iso/rex.sock); never the live server.
 */
import { type ChildProcess, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunEvent } from '../../src/schema/events.ts';
import type { ConfirmInfo, GateAnswer, RunSnapshot } from '../../src/schema/ipc.ts';
import { equalSplit } from '../../src/engine/rexClient.ts';
import { withoutGit } from '../../src/version.ts';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const BIN = path.join(ROOT, 'bin', 'rex-wf');
export const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-agent.mjs');
export const SERVER = process.env.REXWF_E2E_SERVER ?? '';
export const LIVE_INSTANCE = process.env.REXWF_LIVE_INSTANCE ?? '';

/** The server that run-project-cases.sh started. Set, the tests have to run on it: another one, or none, is an error and not a reason to skip them. */
export const INSTANCE = process.env.REXWF_E2E_INSTANCE ?? '';

/** Refuse to run unless SERVER answers and is not the live server. */
export function isolatedServerOk(): boolean {
  const id = instanceOf();
  if (INSTANCE && id !== INSTANCE) throw new Error(`the isolated Rex of this run does not answer at ${SERVER || '(no address)'}`);
  return !!id && id !== LIVE_INSTANCE;
}

function instanceOf(): string | null {
  if (!SERVER) return null;
  try {
    const out = execFileSync('rex', ['-S', SERVER, '--autostart=false', 'whoami', '--json'], { encoding: 'utf8', timeout: 5000 });
    return (JSON.parse(out) as { instance_id?: string }).instance_id ?? null;
  } catch {
    return null;
  }
}

/** The command that runs `argv` on a terminal and keeps every byte it writes in `log`, at once. */
export function recorded(log: string, argv: string[], platform: NodeJS.Platform = process.platform): string[] {
  // script(1) of util-linux takes a shell command, that of BSD and macOS the words.
  if (platform === 'linux') return ['/usr/bin/script', '-q', '-f', '-c', argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' '), log];
  return ['/usr/bin/script', '-q', '-t', '0', log, ...argv];
}

export interface Env {
  dir: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  fakeLog: string;
}

declare module 'vitest' {
  interface TaskMeta {
    /** Why a case that passed could not check what it is there for (scripts/caseReport.ts counts it apart). */
    unexercised?: string;
  }
}

/** A folder for a server that a test starts for itself. Short: a socket path has a length limit. */
export function serverBase(name: string): string {
  const base = fs.realpathSync(fs.mkdtempSync(`/tmp/rexwf-${name}-`));
  if (process.env.REXWF_E2E_BASES) fs.appendFileSync(process.env.REXWF_E2E_BASES, `${base}\n`);
  return base;
}

export function makeEnv(name: string, workflow: object, plan: object = {}, extraEnv: Record<string, string> = {}, prep?: (repo: string) => void): Env {
  const base = process.env.REXWF_E2E_DIR ?? path.join(ROOT, '.e2e');
  const dir = path.join(base, `${name}-${process.pid}-${Date.now().toString(36)}`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env: withoutGit(), stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'wf.json'), JSON.stringify(workflow, null, 2));
  prep?.(repo);
  git('add', '-A');
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo, env: withoutGit() });
  const fakeLog = path.join(dir, 'fake.log');
  const env: NodeJS.ProcessEnv = {
    ...withoutGit(), // the daemon and the agents commit in the repository of the test, and in no other
    REX_WF_BIN: BIN,
    REX_WF_STATE_DIR: path.join(dir, 'state'),
    REX_WF_REX_SERVER: SERVER,
    REX_SERVER: SERVER,
    REX_WF_FAKE_AGENT: FAKE,
    REX_WF_WORKTREES: path.join(dir, 'wt'),
    REX_WF_TICK_MS: '400',
    REX_WF_IDLE_EXIT_MS: '60000',
    FAKE_LOG: fakeLog,
    FAKE_PLAN: JSON.stringify(plan),
    ...extraEnv,
  };
  delete env.REX_WF_NODE;
  delete env.REX_WF_RUN;
  return { dir, repo, env, fakeLog };
}

/** `e` with everything (panes, commands) in a plain folder outside any Git repository, next to another project. */
export function outsideGit(e: Env): Env {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-plain-')));
  const repo = path.join(dir, 'Projects');
  fs.mkdirSync(path.join(repo, 'other-project'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'not for this run\n');
  return { ...e, repo };
}

export function cli(e: Env, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(BIN, args, { cwd: e.repo, env: e.env, encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

export function events(e: Env, runId: string): RunEvent[] {
  const f = path.join(e.repo, '.rex-wf', 'runs', runId, 'engine', 'events.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunEvent);
}

export function fakeLog(e: Env): { ev: string; ticket?: string; line?: string }[] {
  if (!fs.existsSync(e.fakeLog)) return [];
  return fs
    .readFileSync(e.fakeLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export async function status(e: Env, runId: string): Promise<RunSnapshot> {
  for (let tries = 0; ; tries++) {
    const r = await cli(e, ['status', '--run', runId, '--json']);
    if (r.code !== 0) throw new Error(`status failed: ${r.stderr}`);
    const snap = (JSON.parse(r.stdout) as RunSnapshot[])[0]!;
    // A gate waits on you a moment before its review is on disk; a person never decides that fast, a test does.
    const opening = snap.nodes.some((n) => n.type === 'gate' && n.status === 'waiting on you' && !(n.artifact && fs.existsSync(path.join(path.dirname(n.artifact), '.gate-sha'))));
    if (!opening || tries >= 20) return snap;
    await new Promise((done) => setTimeout(done, 100));
  }
}

export async function waitFor<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 30_000, everyMs = 300): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`);
}

export function daemonPid(e: Env): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'daemon.pid'), 'utf8').trim());
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Asks a program that the test started to stop, and makes it. Returns when it is gone, and fails when it does not go. */
export async function stopChild(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM', patienceMs = 10_000): Promise<void> {
  const over = () => child.pid === undefined || child.exitCode !== null || child.signalCode !== null; // one that a signal ended has no exit code
  if (over()) return;
  let timer: NodeJS.Timeout | undefined;
  const gone = new Promise<true>((resolve) => child.once('exit', () => resolve(true)));
  const late = () => new Promise<false>((resolve) => (timer = setTimeout(resolve, patienceMs, false)));
  try {
    for (const s of [signal, 'SIGKILL'] as const) {
      child.kill(s); // false: it is gone already, and its exit is on the way
      const waited = await Promise.race([gone, late()]);
      clearTimeout(timer);
      if (waited || over()) return;
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`process ${child.pid} does not stop`);
}

/** Stops the daemon of `e` and waits until it is gone. Also one that a canvas, which is still open, starts in its place meanwhile. */
export async function stopDaemon(e: Env): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const pid = daemonPid(e);
    if (!pid) return;
    process.kill(pid, 'SIGTERM');
    await waitFor('the daemon to stop', () => daemonPid(e) !== pid, 10_000, 100).catch(() => {
      if (daemonPid(e) === pid) process.kill(pid, 'SIGKILL');
    });
    await new Promise((r) => setTimeout(r, 200));
  }
  if (daemonPid(e)) throw new Error('the daemon comes back each time that it is stopped');
}

/** Stop the daemon and remove the run's Rex session from the isolated server. */
export async function teardown(e: Env, runId: string): Promise<void> {
  const st = await status(e, runId).catch(() => null);
  await cli(e, ['stop', '--run', runId]).catch(() => undefined);
  const pid = daemonPid(e);
  if (pid) process.kill(pid, 'SIGTERM');
  const sid = st?.rex_session;
  if (sid) {
    try {
      execFileSync('rex', ['-S', SERVER, '--autostart=false', 'kill', sid], { stdio: 'ignore', timeout: 10_000 });
    } catch {
      /* already gone */
    }
  }
}

export function linear(over: { quiet?: number } = {}): object {
  return {
    version: 1,
    name: 'linear-m1a',
    agents: { worker: { provider: 'claude', effort: 'medium', mode: 'auto' } },
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'worker', type: 'agent', agent: 'worker', workspace: 'scratch', prompt: 'Task: {{run.input}}', ...(over.quiet !== undefined ? { quiet_after_sec: over.quiet } : {}) },
      { id: 'check', type: 'shell', cwd: 'repo', cmd: 'git status --short' },
      { id: 'report', type: 'report', template: '# Done ({{run.id}})\n\nDeliverable: {{nodes.worker.path}}\nCheck log: {{nodes.check.log}}\n' },
      { id: 'done', type: 'end', outcome: 'completed' },
    ],
    edges: [
      { from: 'start.out', to: 'worker' },
      { from: 'worker.done', to: 'check' },
      { from: 'check.ok', to: 'report' },
      { from: 'report.out', to: 'done' },
    ],
  };
}

/** Call the run's daemon over IPC (as the canvas does). Throws with the daemon's message on error. */
export function ipc<T = Record<string, unknown>>(e: Env, method: string, params: object): T {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'test', 'e2e', 'ipc-call.ts'), method, JSON.stringify(params)], { env: e.env, encoding: 'utf8', timeout: 30_000 });
  return JSON.parse(out) as T;
}

export function git(e: Env, ...args: string[]): string {
  return execFileSync('git', args, { cwd: e.repo, env: e.env, encoding: 'utf8' }).trim();
}

export function template(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'templates', `${name}.json`), 'utf8'));
}

/** What the canvas sends once a person said yes to `page`, the acknowledgment of skipped tests (its `A` key) included. */
export const consentTo = (page: ConfirmInfo) => ({
  confirm_sha: page.integration_sha ?? 'none', audit_version: page.audit_version, // no integration commit yet: the token "none"
  ...(page.requires_ack ? { ack_untested: page.integration_sha } : {}),
});

/** Two-step landing decision: the first call must ask for confirmation, the second (with the audit that it gave) decides. */
export function decideLanding(e: Env, runId: string, node: string, choice: string, note: string | null = null): ConfirmInfo & { sha: string } {
  const ask = { run_id: runId, node, iter: 1, choice, note };
  const r1 = ipc<GateAnswer>(e, 'gate_decide', { ...ask, confirm_sha: null });
  if (r1.ok) throw new Error('landing choice did not ask for confirmation');
  const r2 = ipc<GateAnswer>(e, 'gate_decide', { ...ask, ...consentTo(r1.needs_confirm) });
  if (!r2.ok) throw new Error(`confirmation was refused: ${r2.stale_audit?.why ?? r2.needs_confirm.text}`);
  return { ...r1.needs_confirm, sha: r1.needs_confirm.integration_sha! };
}

/** Panes the user "already has open": fake agents in their own Rex session (for attach slots). */
export function attachedPanes(e: Env, labels: string[], layout: 'splits' | 'tabs' = 'splits'): { session: string; blocks: Record<string, string>; close: () => void } {
  const env: Record<string, string> = {
    REX_WF_BIN: BIN,
    FAKE_PLAN: e.env.FAKE_PLAN ?? '{}',
    FAKE_LOG: e.fakeLog,
    REX_WF_FAKE_AGENT: FAKE, // `done` in the pane may be what starts the next daemon
    REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!,
    REX_WF_REX_SERVER: SERVER,
    REX_SERVER: SERVER,
  };
  const block = (label: string) => ({ block: { flavor: 'com.superlogical.terminal.shell', label, options: { command: [FAKE], cwd: e.repo, env, exit: { on_completion: false } } } });
  const windows = layout === 'tabs'
    ? labels.map(label => ({ window_label: label, layout: block(label) }))
    : [{ window_label: 'mine', layout: equalSplit(labels.map(block) as never) }];
  const out = execFileSync('rex', ['-S', SERVER, '--autostart=false', 'api', 'call', 'session.create', '-'], {
    input: JSON.stringify({ label: `user panes ${path.basename(e.dir)}`, initial_windows: windows }),
    encoding: 'utf8',
  });
  const r = JSON.parse(out) as { session_id: string; initial_windows?: { block_ids: string[] }[]; windows?: { block_ids: string[] }[] };
  const ids = (r.initial_windows ?? r.windows ?? []).flatMap(w => w.block_ids);
  const blocks = Object.fromEntries(labels.map((l, i) => [l, ids[i]!]));
  return {
    session: r.session_id,
    blocks,
    close: () => {
      try {
        execFileSync('rex', ['-S', SERVER, '--autostart=false', 'kill', r.session_id], { stdio: 'ignore', timeout: 10_000 });
      } catch {
        /* gone */
      }
    },
  };
}

/**
 * Swap the isolated server's init.lua (REXWF_E2E_CONFIG) for `text` and reload it. Test files run
 * in parallel and the server has one config, so this holds a lock (a directory) until the returned
 * function restores the old config. Await the release in the test's cleanup.
 */
export async function useServerConfig(config: string, text: string): Promise<() => void> {
  const lock = `${config}.lock`;
  const end = Date.now() + 240_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > end) throw new Error(`timed out waiting for ${lock}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const reload = () => execFileSync('rex', ['-S', SERVER, '--autostart=false', 'config', 'reload'], { stdio: 'ignore', timeout: 20_000 });
  const prev = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
  try {
    fs.writeFileSync(config, text);
    reload();
  } catch (err) {
    fs.writeFileSync(config, prev);
    fs.rmdirSync(lock);
    throw err;
  }
  return () => {
    try {
      fs.writeFileSync(config, prev);
      reload();
    } finally {
      fs.rmdirSync(lock);
    }
  };
}
