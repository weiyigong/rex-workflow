/**
 * Regression tests for the codex review's infrastructure findings (lane B-infra): pane cleanup,
 * scratch/worktree safety, run-id uniqueness, runs-index and daemon locking, `rex-wf refs`, and the
 * daemon's run startup / host disposal.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanTargets, joinSnapshotRefs } from '../../src/cli/runQueries.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { acquirePidLock, releasePidLock } from '../../src/engine/fsutil.ts';
import { ensureBranchWorktree, ensureScratch, headSha } from '../../src/engine/git.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { findRunRepo, readRunsIndex, reserveRunId, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { happy, loadTemplate, simulate } from '../helpers.ts';

const SRC = path.resolve(import.meta.dirname, '../../src/engine');

const savedEnv = { ...process.env };
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  // Any accidental Rex call fails instead of reaching a real server.
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  delete process.env.GIT_WORK_TREE;
});
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const tmpDirs: string[] = [];
function tmp(prefix = 'rexwf-infra-'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).replace(/\n$/, '');
}

function makeRepo(name = 'repo'): { repo: string; c1: string } {
  const repo = path.join(tmp('rexwf-repo-'), name);
  fs.mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a1\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'c1');
  return { repo, c1: g(repo, 'rev-parse', 'HEAD') };
}

const at = '2026-01-01T00:00:00.000Z';

// ───────────────────────────────────────────────────────────── [P1] clean never closes attach panes

describe('rex-wf clean targets', () => {
  const started = (bindings: Record<string, string>): RunEvent =>
    ({
      t: 'run_started',
      at,
      run_id: 'r1',
      workflow_name: 'w',
      repo: '/r',
      base_branch: 'main',
      base_sha: 'x',
      input: '',
      params: {},
      bindings,
      rex_session: null,
      worktrees_root: '/wt',
      workflow_sha256: 'x',
      bin: '/b',
    }) as RunEvent;

  it('closes only engine-spawned panes: never a slot pane bound at start or later by Rebind', () => {
    const events: RunEvent[] = [
      started({ me: 'B-orig' }),
      { t: 'spawn_done', at, node: 'coder', iter: 1, block_id: 'S1' },
      // Recovery respawned the coder: the first pane is still the engine's.
      { t: 'spawn_done', at, node: 'coder', iter: 1, block_id: 'S2' },
      // Rebind moved the attach slot to the user's other agent pane; the engine then delivered there.
      { t: 'slot_bound', at, slot: 'me', block_id: 'B-rebound' },
      { t: 'session_changed', at, node: 'me', session_id: null, block_id: 'B-rebound' } as RunEvent,
      { t: 'send_done', at, node: 'me', iter: 1, block_id: 'B-rebound' },
    ];
    expect(cleanTargets(events)).toEqual(['S1', 'S2']);
  });

  it('a spawned pane later adopted by Rebind is left alone', () => {
    const events: RunEvent[] = [started({}), { t: 'spawn_done', at, node: 'coder', iter: 1, block_id: 'S1' }, { t: 'slot_bound', at, slot: 'me', block_id: 'S1' }];
    expect(cleanTargets(events)).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── [P1] scratch ownership

describe('ensureScratch never deletes a folder it cannot prove it owns', () => {
  it('refuses an unrelated non-empty folder at the scratch path and leaves it intact', async () => {
    const { repo, c1 } = makeRepo();
    const dir = path.join(tmp(), 'scratch');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'precious.txt'), 'keep me');
    await expect(ensureScratch(repo, dir, c1)).rejects.toThrow(/refusing to replace/);
    expect(fs.readFileSync(path.join(dir, 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it("refuses another repository's worktree at the same path (shared REX_WF_WORKTREES, same run id)", async () => {
    const a = makeRepo('proj');
    const b = makeRepo('proj');
    const dir = path.join(tmp(), 'wts', 'proj', 'demo', 'reviewer');
    await ensureScratch(b.repo, dir, b.c1);
    fs.writeFileSync(path.join(dir, 'b-work.txt'), 'b');
    await expect(ensureScratch(a.repo, dir, a.c1)).rejects.toThrow(/refusing to replace/);
    expect(fs.readFileSync(path.join(dir, 'b-work.txt'), 'utf8')).toBe('b');
    expect(await headSha(dir)).toBe(b.c1);
  });

  it('reuses an empty folder (interrupted worktree add)', async () => {
    const { repo, c1 } = makeRepo();
    const dir = path.join(tmp(), 'scratch');
    fs.mkdirSync(dir);
    await ensureScratch(repo, dir, c1);
    expect(await headSha(dir)).toBe(c1);
  });

  it("replaces an orphaned checkout of this repo whose registration was lost", async () => {
    const { repo, c1 } = makeRepo();
    const dir = path.join(tmp(), 'scratch');
    await ensureScratch(repo, dir, c1);
    fs.writeFileSync(path.join(dir, 'junk.txt'), 'x');
    // Drop the admin dir: the checkout still points into this repo's .git/worktrees/.
    fs.rmSync(path.join(repo, '.git', 'worktrees'), { recursive: true, force: true });
    expect(g(repo, 'worktree', 'list', '--porcelain')).not.toContain(dir);
    await ensureScratch(repo, dir, c1);
    expect(await headSha(dir)).toBe(c1);
    expect(fs.existsSync(path.join(dir, 'junk.txt'))).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────── [P1] worktree branch check

describe('ensureBranchWorktree verifies the checked-out branch before reuse', () => {
  it('throws (→ workspace_failed hold) when the worktree was switched to another branch', async () => {
    const { repo, c1 } = makeRepo();
    const wt = path.join(tmp(), 'integration');
    await ensureBranchWorktree(repo, wt, 'wf/r1/integration', c1);
    g(wt, 'switch', '-q', '-c', 'users-feature');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'feature\n');
    g(wt, 'commit', '-qam', 'feature');
    const feature = g(wt, 'rev-parse', 'HEAD');
    await expect(ensureBranchWorktree(repo, wt, 'wf/r1/integration', c1)).rejects.toThrow(/is on users-feature, not wf\/r1\/integration/);
    expect(g(repo, 'rev-parse', 'refs/heads/users-feature')).toBe(feature);
  });

  it('throws on a detached HEAD, and passes again once switched back', async () => {
    const { repo, c1 } = makeRepo();
    const wt = path.join(tmp(), 'worker');
    await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
    g(wt, 'switch', '-q', '--detach');
    await expect(ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1)).rejects.toThrow(/detached HEAD/);
    g(wt, 'switch', '-q', 'wf/r1/worker');
    await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
  });
});

// ───────────────────────────────────────────────────────────── [P1] run id uniqueness / [P2] index lock

describe('runs index', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = tmp('rexwf-state-');
    process.env.REX_WF_STATE_DIR = stateDir;
    delete process.env.REX_WF_RUN_REPO;
  });
  afterEach(() => {
    delete process.env.REX_WF_STATE_DIR;
  });

  const entry = (run_id: string, repo: string) => ({ run_id, repo, workflow: 'w', status: 'active' as const, started_at: at });

  it('reserveRunId refuses an id already used by another repo and keeps the original owner', () => {
    const a = tmp('rexwf-a-');
    const b = tmp('rexwf-b-');
    reserveRunId(entry('demo', a));
    expect(fs.existsSync(path.join(a, '.rex-wf', 'runs', 'demo'))).toBe(true);
    expect(() => reserveRunId(entry('demo', b))).toThrow(/already used by/);
    expect(fs.existsSync(path.join(b, '.rex-wf', 'runs', 'demo'))).toBe(false);
    expect(readRunsIndex().demo!.repo).toBe(a);
    expect(findRunRepo('demo', b)).toBe(a);
  });

  it('reserveRunId refuses a second claim in the same repo', () => {
    const a = tmp('rexwf-a-');
    reserveRunId(entry('demo', a));
    expect(() => reserveRunId(entry('demo', a))).toThrow(/already exists/);
  });

  it('an id whose run folder is gone may be reused elsewhere', () => {
    const a = tmp('rexwf-a-');
    const b = tmp('rexwf-b-');
    reserveRunId(entry('demo', a));
    fs.rmSync(path.join(a, '.rex-wf'), { recursive: true });
    reserveRunId(entry('demo', b));
    expect(findRunRepo('demo', a)).toBe(b);
  });

  it('createRun in a second repo cannot hijack an id (lane A3 wires reserveRunId into createRun)', async () => {
    const a = makeRepo('one');
    const b = makeRepo('two');
    const wf = loadTemplate('solo');
    const base = { workflow: wf, agents: {}, source: null, input: '', params: {}, bindings: {} };
    await createRun({ ...base, repo: a.repo, runId: 'demo', worktreesRoot: tmp() });
    await createRun({ ...base, repo: b.repo, runId: 'demo', worktreesRoot: tmp() }).catch(() => undefined);
    // Whether or not createRun itself refuses, the index and lookups must keep pointing at the first repo.
    expect(readRunsIndex().demo!.repo).toBe(a.repo);
    expect(findRunRepo('demo', b.repo)).toBe(a.repo);
  }, 20_000);

  it('concurrent read-modify-write updates from several processes are never lost', async () => {
    const procs = 6;
    const perProc = 15;
    const code = `import { updateRunsIndex } from ${JSON.stringify(pathToFileURL(path.join(SRC, 'runsIndex.ts')).href)};
      while (Date.now() < Number(process.env.GO_AT)) {}
      for (let i = 0; i < ${perProc}; i++) updateRunsIndex((runs) => {
        const id = 'p' + process.env.P + '-' + i;
        runs[id] = { run_id: id, repo: '/r', workflow: 'w', status: 'active', started_at: 'x' };
      });`;
    const goAt = Date.now() + 1500;
    const results = await Promise.all(
      Array.from({ length: procs }, (_, p) =>
        new Promise<number | null>((resolve) => {
          const c = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, P: String(p), GO_AT: String(goAt) }, stdio: 'ignore' });
          c.on('exit', (code) => resolve(code));
        }),
      ),
    );
    expect(results.every((c) => c === 0)).toBe(true);
    expect(Object.keys(readRunsIndex())).toHaveLength(procs * perProc);
    expect(fs.existsSync(path.join(stateDir, 'runs.json.lock'))).toBe(false);
  }, 30_000);

  it('updateRunsIndex leaves the file untouched when the update throws', () => {
    updateRunsIndex((runs) => {
      runs.a = entry('a', '/r');
    });
    expect(() =>
      updateRunsIndex((runs) => {
        runs.b = entry('b', '/r');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(Object.keys(readRunsIndex())).toEqual(['a']);
  });
});

// ───────────────────────────────────────────────────────────── [P2] race-safe pid lock

describe('acquirePidLock (portable daemon lock)', () => {
  const deadPid = 2 ** 22 + 12345;

  it('a just-created lock whose pid is not yet readable is not taken over', () => {
    const file = path.join(tmp(), 'daemon.pid');
    fs.writeFileSync(file, ''); // what O_EXCL create + later write exposed to a racing reader
    expect(acquirePidLock(file)).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });

  it('takes over a lock left by a dead process, and its contents are complete from the start', () => {
    const file = path.join(tmp(), 'daemon.pid');
    fs.writeFileSync(file, `${deadPid}\n`);
    const token = acquirePidLock(file);
    expect(token).not.toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(`${process.pid}\n${token}\n`);
    expect(acquirePidLock(file)).toBeNull(); // held by a live pid (us)
    releasePidLock(file, 'not-the-token');
    expect(fs.existsSync(file)).toBe(true);
    releasePidLock(file, token!);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a short lock held by a live pid past staleAfterMs is presumed wedged (pid reuse)', () => {
    const file = path.join(tmp(), 'x.lock');
    fs.writeFileSync(file, `${process.ppid}\nother\n`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    expect(acquirePidLock(file)).toBeNull();
    expect(acquirePidLock(file, { staleAfterMs: 30_000 })).not.toBeNull();
  });

  it('many processes racing to take over one stale lock: exactly one wins', async () => {
    const file = path.join(tmp(), 'daemon.pid');
    const code = `import { acquirePidLock } from ${JSON.stringify(pathToFileURL(path.join(SRC, 'fsutil.ts')).href)};
      while (Date.now() < Number(process.env.GO_AT)) {}
      const t = acquirePidLock(process.env.LOCK_FILE);
      process.stdout.write(t ? 'locked' : 'null');
      setTimeout(() => {}, 1500); // keep holding while the others decide`;
    for (let round = 0; round < 3; round++) {
      fs.writeFileSync(file, `${deadPid}\n`);
      const goAt = Date.now() + 1200;
      const outs = await Promise.all(
        Array.from({ length: 8 }, () =>
          new Promise<string>((resolve) => {
            let out = '';
            const c = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, LOCK_FILE: file, GO_AT: String(goAt) }, stdio: ['ignore', 'pipe', 'ignore'] });
            c.stdout.on('data', (d) => (out += d));
            c.on('exit', () => resolve(out));
          }),
        ),
      );
      expect(outs.filter((o) => o === 'locked')).toHaveLength(1);
      expect(outs.filter((o) => o === 'null')).toHaveLength(7);
      fs.rmSync(file, { force: true });
    }
  }, 60_000);
});

// ───────────────────────────────────────────────────────────── [P2] rex-wf refs fails on missing snapshots

describe('rex-wf refs', () => {
  it('reports a missing worktree snapshot ref instead of silently dropping that input', async () => {
    const { repo, c1 } = makeRepo();
    const wf = loadTemplate('team');
    const { core } = simulate(wf, happy({ reviewer: () => 'hang' }));
    const runId = core.state.meta!.run_id;
    const paths = new RunPaths(repo, runId);
    const held = core.state.joins.get('join_coders')!;
    const iters = Object.fromEntries([...held.values()].map((h) => [h.arrival.from, h.arrival.iter]));
    expect(Object.keys(iters).sort()).toEqual(['coder_1', 'coder_2']);
    g(repo, 'update-ref', paths.snapRef('coder_1', iters.coder_1!), c1);
    const partial = await joinSnapshotRefs(core, paths, 'join_coders');
    expect(partial.shas).toEqual([c1]);
    expect(partial.missing).toEqual([`coder_2 iter ${iters.coder_2} (${paths.snapRef('coder_2', iters.coder_2!)})`]);
    g(repo, 'update-ref', paths.snapRef('coder_2', iters.coder_2!), c1);
    expect(await joinSnapshotRefs(core, paths, 'join_coders')).toEqual({ shas: [c1, c1], missing: [] });
  });

  it('generated integrate commands stop before touching the checkout when refs fails', () => {
    const { repo, c1 } = makeRepo();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted\n');
    const bin = path.join(tmp(), 'fake-rex-wf');
    fs.writeFileSync(bin, '#!/bin/sh\necho "rex-wf: missing snapshot ref(s)" >&2\nexit 1\n', { mode: 0o755 });
    type Gen = { nodes: { id: string; cmd?: string }[] };
    const team = generateWorkflow('team', {}) as Gen;
    const lead = generateWorkflow('lead', {}) as Gen;
    const cmds = [team.nodes.find((n) => n.id === 'integrate')!.cmd!, lead.nodes.find((n) => n.id === 'round_integrate')!.cmd!];
    for (const cmd of cmds) {
      const r = spawnSync('/bin/sh', ['-c', cmd], { cwd: repo, env: { ...process.env, REX_WF_BIN: bin, WF_BASE_SHA: c1 }, encoding: 'utf8' });
      expect(r.status, cmd).not.toBe(0);
      expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('uncommitted\n'); // no reset --hard ran
    }
  });
});

// ───────────────────────────────────────────────────────────── [P2] start_run / [P3] host disposal

describe('daemon', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = tmp('rexwf-state-');
    process.env.REX_WF_STATE_DIR = stateDir;
  });
  afterEach(() => {
    delete process.env.REX_WF_STATE_DIR;
  });

  type DaemonInternals = {
    rex: unknown;
    hosts: Map<string, unknown>;
    watchers: Map<string, fs.FSWatcher>;
    handle(method: string, params: unknown, sock: unknown, setSub: unknown): Promise<unknown>;
    onTick(): void;
  };
  const internals = (d: Daemon) => d as unknown as DaemonInternals;
  const closeAll = (d: Daemon) => {
    const i = internals(d);
    for (const w of i.watchers.values()) w.close();
    for (const h of i.hosts.values()) (h as { dispose?: () => void }).dispose?.();
  };

  it('start_run fails when the Rex session cannot be created (instead of acknowledging the start)', async () => {
    const { repo } = makeRepo();
    await createRun({ repo, runId: 'r-start', workflow: loadTemplate('solo'), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp() });
    const d = new Daemon({ startTimeoutMs: 1500, idleExitMs: 0 });
    let calls = 0;
    internals(d).rex = {
      server: null,
      createSession: async () => {
        calls++;
        throw new Error('rex refused: no server');
      },
    };
    try {
      await expect(internals(d).handle('start_run', { repo, run_id: 'r-start' }, null, () => undefined)).rejects.toThrow(/rex refused|Rex session could not be created/);
      expect(calls).toBeGreaterThan(0);
    } finally {
      closeAll(d);
    }
  }, 20_000);

  it('start_run resolves once the session exists', async () => {
    const { repo } = makeRepo();
    await createRun({ repo, runId: 'r-ok', workflow: loadTemplate('solo'), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp() });
    const d = new Daemon({ startTimeoutMs: 5000, idleExitMs: 0 });
    // A Rex double that creates the session, then stalls every other call so no pane is touched.
    internals(d).rex = new Proxy(
      {
        server: null,
        createSession: async () => ({ session_id: 'sess-1', block_ids: ['canvas-1'], window_id: 'w1' }),
      } as Record<string | symbol, unknown>,
      { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : () => new Promise(() => {})) },
    );
    try {
      await internals(d).handle('start_run', { repo, run_id: 'r-ok' }, null, () => undefined);
      const host = internals(d).hosts.get('r-ok') as { core: { state: { rexSession: string | null } } };
      expect(host.core.state.rexSession).toBe('sess-1');
    } finally {
      closeAll(d);
    }
  }, 20_000);

  it('start_run refuses a run id that belongs to another repo', async () => {
    const a = tmp('rexwf-a-');
    const b = tmp('rexwf-b-');
    reserveRunId({ run_id: 'demo', repo: a, workflow: 'w', status: 'active', started_at: at });
    const d = new Daemon({ idleExitMs: 0 });
    await expect(internals(d).handle('start_run', { repo: b, run_id: 'demo' }, null, () => undefined)).rejects.toThrow(/belongs to/);
  });

  it('evicting an ended host disposes it (closes its event log)', () => {
    const d = new Daemon({ idleExitMs: 0 });
    let disposed = 0;
    internals(d).hosts.set('r-end', { ended: true, dispose: () => disposed++, core: { state: {} } });
    internals(d).onTick();
    expect(disposed).toBe(1);
    expect(internals(d).hosts.size).toBe(0);
    clearInterval((d as unknown as { tick: NodeJS.Timeout | null }).tick ?? undefined);
  });
});
