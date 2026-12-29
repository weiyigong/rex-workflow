import { execFileSync, spawnSync } from 'node:child_process';
import { validateWorkflow } from '../../src/schema/validate.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventLog, readEvents } from '../../src/engine/eventLog.ts';
import { pidAlive, readJson, tryLock, writeFileAtomic, writeJsonAtomic } from '../../src/engine/fsutil.ts';
import { commitCount, currentBranch, diffRange, ensureBranchWorktree, ensureScratch, headSha, revParse, snapshot, workingTree } from '../../src/engine/git.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import { findRunRepo, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import { readShellExit, startShell } from '../../src/engine/shellRunner.ts';
import { prepareScratch, setupCheckout } from '../../src/engine/workspace.ts';
import type { NewEvent } from '../../src/schema/events.ts';
import type { Workflow } from '../../src/schema/workflow.ts';
import { loadTemplate } from '../helpers.ts';

const SRC = path.resolve(import.meta.dirname, '../../src/engine');

// Isolate every git invocation (ours and the module's, which inherits process.env) from the user's config.
const savedEnv = { ...process.env };
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  delete process.env.GIT_WORK_TREE;
});
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

const tmpDirs: string[] = [];
function tmp(prefix = 'rexwf-unit-'): string {
  // realpath so comparisons are stable under macOS's /var -> /private/var symlink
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

function write(dir: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

function commitAll(dir: string, msg: string): string {
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}

/** Fresh repo with one commit: a.txt, b.txt, .gitignore (ignores .env-ignored). */
function makeRepo(): { repo: string; c1: string } {
  const repo = path.join(tmp('rexwf-repo-'), 'repo');
  fs.mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  write(repo, 'a.txt', 'a1\n');
  write(repo, 'b.txt', 'b1\n');
  write(repo, '.gitignore', 'ignored.env\nsecrets/\n');
  return { repo, c1: commitAll(repo, 'c1') };
}

function lsTree(dir: string, rev: string): string[] {
  return g(dir, 'ls-tree', '-r', '--name-only', rev).split('\n').filter(Boolean).sort();
}

async function waitFor(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

// ───────────────────────────────────────────────────────────── EventLog

describe('EventLog / readEvents', () => {
  const ev = (node: string): NewEvent => ({ t: 'nudge_sent', node, iter: 1 });

  it('append + read round trip, preserving order and the given timestamp', () => {
    const file = path.join(tmp(), 'deep', 'engine', 'events.jsonl');
    const log = EventLog.open(file); // creates parent dirs
    const a = log.append(ev('a'), '2026-01-01T00:00:00.000Z');
    const b = log.append(ev('b'));
    log.close();
    expect(a).toEqual({ t: 'nudge_sent', node: 'a', iter: 1, at: '2026-01-01T00:00:00.000Z' });
    expect(typeof b.at).toBe('string');
    expect(Number.isNaN(Date.parse(b.at))).toBe(false);
    expect(readEvents(file)).toEqual([a, b]);
    expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('readEvents on a missing file returns []', () => {
    expect(readEvents(path.join(tmp(), 'nope.jsonl'))).toEqual([]);
  });

  it('reopening appends after existing events', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const l1 = EventLog.open(file);
    l1.append(ev('a'), 'x');
    l1.close();
    const l2 = EventLog.open(file);
    l2.append(ev('b'), 'y');
    l2.close();
    expect(readEvents(file).map((e) => (e as { node: string }).node)).toEqual(['a', 'b']);
  });

  it('close() is idempotent', () => {
    const log = EventLog.open(path.join(tmp(), 'e.jsonl'));
    log.close();
    expect(() => log.close()).not.toThrow();
  });

  it('tolerates a partial trailing line (crash mid-write), also when followed by blank lines', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const good = JSON.stringify({ ...ev('a'), at: 'x' });
    fs.writeFileSync(file, `${good}\n{"t":"nudge_sent","no`);
    expect(readEvents(file)).toHaveLength(1);
    fs.writeFileSync(file, `${good}\n{"t":"nudge_sent","no\n\n  \n`);
    expect(readEvents(file)).toHaveLength(1);
  });

  it('corruption in a middle line throws with the line number', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const good = JSON.stringify({ ...ev('a'), at: 'x' });
    fs.writeFileSync(file, `${good}\n{garbage\n${good}\n`);
    expect(() => readEvents(file)).toThrow(/events\.jsonl:2: corrupt event line/);
  });

  it('EventLog.open truncates a partial trailing line before the next append', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const good = JSON.stringify({ ...ev('a'), at: 'x' });
    fs.writeFileSync(file, `${good}\n{"t":"nudge_sent","no`);
    const log = EventLog.open(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${good}\n`);
    log.append(ev('b'), 'y');
    log.close();
    // Without the repair, the new event would be glued to the partial line and become a corrupt middle line later.
    expect(readEvents(file).map((e) => (e as { node: string }).node)).toEqual(['a', 'b']);
    const l2 = EventLog.open(file);
    l2.append(ev('c'), 'z');
    l2.close();
    expect(readEvents(file)).toHaveLength(3);
  });

  it('EventLog.open keeps a complete trailing event that only lacks its newline', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const good = JSON.stringify({ ...ev('a'), at: 'x' });
    fs.writeFileSync(file, good);
    const log = EventLog.open(file);
    log.append(ev('b'), 'y');
    log.close();
    expect(readEvents(file).map((e) => (e as { node: string }).node)).toEqual(['a', 'b']);
  });

  it('EventLog.open on a file whose only content is a partial line empties it', () => {
    const file = path.join(tmp(), 'events.jsonl');
    fs.writeFileSync(file, '{"t":"run_sta');
    EventLog.open(file).close();
    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(readEvents(file)).toEqual([]);
  });

  // BUG (src/engine/eventLog.ts:77-83): repairTrailingLine computes `lastNl` as a UTF-16 string index
  // but passes it to fs.truncateSync, which takes a BYTE offset. With any multi-byte UTF-8 character
  // (e.g. an em dash in the user's task input) before the last newline, the truncation point lands too
  // early: it eats the newline (or more) of the last COMPLETE event, the next append is glued onto it,
  // and the log becomes unreadable (corrupt middle line) or silently loses events.
  it('EventLog.open repair is byte-correct when earlier events contain multi-byte UTF-8', () => {
    const file = path.join(tmp(), 'events.jsonl');
    const good = JSON.stringify({ t: 'nudge_sent', node: 'fix the thing — café ✓', iter: 1, at: 'x' });
    fs.writeFileSync(file, `${good}\n{"t":"nudge_sent","no`);
    const log = EventLog.open(file);
    log.append(ev('b'), 'y');
    log.close();
    expect(fs.readFileSync(file, 'utf8')).toBe(`${good}\n${JSON.stringify({ ...ev('b'), at: 'y' })}\n`);
    expect(readEvents(file)).toHaveLength(2);
  });
});

// ───────────────────────────────────────────────────────────── fsutil

describe('fsutil', () => {
  it('writeFileAtomic creates parent dirs, replaces content, leaves no temp files, honours mode', () => {
    const dir = tmp();
    const file = path.join(dir, 'a', 'b', 'x.json');
    writeFileAtomic(file, 'one');
    expect(fs.readFileSync(file, 'utf8')).toBe('one');
    writeFileAtomic(file, new TextEncoder().encode('two'), 0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('two');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['x.json']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writeFileAtomic never exposes a partially written file to a reader holding the old inode', () => {
    const file = path.join(tmp(), 'f.txt');
    writeFileAtomic(file, 'old');
    const fd = fs.openSync(file, 'r');
    writeFileAtomic(file, 'new-content');
    // rename(2) swaps the directory entry: the already-open fd still sees the complete old file.
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    fs.closeSync(fd);
    expect(buf.subarray(0, n).toString()).toBe('old');
    expect(fs.readFileSync(file, 'utf8')).toBe('new-content');
  });

  it('writeJsonAtomic / readJson round trip; readJson returns undefined for ENOENT but throws on bad JSON', () => {
    const dir = tmp();
    const file = path.join(dir, 'j.json');
    writeJsonAtomic(file, { a: [1, 2] });
    expect(readJson(file)).toEqual({ a: [1, 2] });
    expect(readJson(path.join(dir, 'missing.json'))).toBeUndefined();
    fs.writeFileSync(file, '{oops');
    expect(() => readJson(file)).toThrow();
  });

  it('pidAlive: own pid alive, absurd pid not', () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });

  describe('tryLock', () => {
    const childTryLock = (file: string) => {
      const code = `import { tryLock } from ${JSON.stringify(pathToFileURL(path.join(SRC, 'fsutil.ts')).href)};
        const fd = tryLock(process.env.LOCK_FILE);
        process.stdout.write(fd === null ? 'null' : 'locked');`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, LOCK_FILE: file },
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };

    it('holds an exclusive lock: another process cannot lock until the holder releases it', () => {
      const file = path.join(tmp(), 'state', 'daemon.pid');
      const fd = tryLock(file);
      expect(fd).not.toBeNull();
      try {
        expect(fs.readFileSync(file, 'utf8').trim()).toBe(String(process.pid));
        expect(childTryLock(file)).toBe('null');
      } finally {
        fs.closeSync(fd!);
      }
      // released: a new process may lock now (darwin: flock released on close; elsewhere: holder pid is dead/stale)
      if (process.platform === 'darwin') expect(childTryLock(file)).toBe('locked');
    });

    it('a lock left by a dead process does not block a new holder', () => {
      const file = path.join(tmp(), 'daemon.pid');
      expect(childTryLock(file)).toBe('locked'); // child exits, releasing (or leaving a stale pid file)
      const fd = tryLock(file);
      expect(fd).not.toBeNull();
      fs.closeSync(fd!);
    });
  });
});

// ───────────────────────────────────────────────────────────── git

describe('git helpers', () => {
  it('ensureBranchWorktree creates a worktree on a new branch at startSha, and is idempotent', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, 'a.txt', 'a2\n');
    commitAll(repo, 'c2');
    const wt = path.join(tmp(), 'wts', 'run', 'worker');
    await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
    expect(await headSha(wt)).toBe(c1);
    expect(await currentBranch(wt)).toBe('wf/r1/worker');
    fs.writeFileSync(path.join(wt, 'a.txt'), 'edited\n');
    // second call (crash replay) must not fail nor touch the checkout
    await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('edited\n');
    const wts = g(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
    expect(wts).toHaveLength(2);
  });

  it('ensureBranchWorktree reuses an existing branch (ignoring startSha)', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, 'a.txt', 'a2\n');
    const c2 = commitAll(repo, 'c2');
    g(repo, 'branch', 'wf/r1/worker', c2);
    const wt = path.join(tmp(), 'worker');
    await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
    expect(await headSha(wt)).toBe(c2);
  });

  it('ensureScratch creates a detached checkout and re-pointing discards edits and untracked files', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, 'a.txt', 'a2\n');
    write(repo, 'dir/c.txt', 'c\n');
    const c2 = commitAll(repo, 'c2');
    const dir = path.join(tmp(), 'scratch');
    await ensureScratch(repo, dir, c1);
    expect(await headSha(dir)).toBe(c1);
    expect(await currentBranch(dir)).toBeNull();

    fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'staged\n');
    g(dir, 'add', 'b.txt');
    write(dir, 'untracked.txt', 'u');
    write(dir, 'newdir/deep/x.txt', 'x');
    await ensureScratch(repo, dir, c2);
    expect(await headSha(dir)).toBe(c2);
    expect(await currentBranch(dir)).toBeNull();
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('a2\n');
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('b1\n');
    expect(fs.existsSync(path.join(dir, 'dir/c.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'untracked.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'newdir'))).toBe(false);
    expect(g(dir, 'status', '--porcelain')).toBe('');

    // re-pointing back to the same sha also resets edits
    fs.writeFileSync(path.join(dir, 'a.txt'), 'dirty again\n');
    await ensureScratch(repo, dir, c2);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('a2\n');
  });

  // Codex review P1: an unrecognized folder at the scratch path is never deleted (it may be another
  // repo's checkout or user data); only provably owned ones are replaced (see codexInfra.test.ts).
  it('ensureScratch refuses a stray unregistered directory at the target path', async () => {
    const { repo, c1 } = makeRepo();
    const dir = path.join(tmp(), 'scratch');
    write(dir, 'leftover.txt', 'junk');
    await expect(ensureScratch(repo, dir, c1)).rejects.toThrow(/refusing to replace/);
    expect(fs.readFileSync(path.join(dir, 'leftover.txt'), 'utf8')).toBe('junk');
  });

  // BUG (src/engine/git.ts:75-79,92,98): worktreeRegistered() only consults `git worktree list`, which still
  // lists a worktree whose folder was deleted (marked prunable). ensureScratch then runs `git checkout` with
  // cwd = the missing dir, which fails (spawn ENOENT surfaced as GitError code 1), instead of pruning and
  // re-creating — even though it already handles the opposite case (dir present but unregistered).
  // A scratch node whose checkout was removed (e.g. user cleaned ../.rex-wf-worktrees) can never activate again.
  it('ensureScratch recovers when a registered scratch dir was deleted from disk', async () => {
    const { repo, c1 } = makeRepo();
    const dir = path.join(tmp(), 'scratch');
    await ensureScratch(repo, dir, c1);
    fs.rmSync(dir, { recursive: true, force: true });
    await ensureScratch(repo, dir, c1);
    expect(await headSha(dir)).toBe(c1);
  });

  describe('snapshot', () => {
    async function setup() {
      const { repo, c1 } = makeRepo();
      const wt = path.join(tmp(), 'worker');
      await ensureBranchWorktree(repo, wt, 'wf/r1/worker', c1);
      return { repo, c1, wt };
    }
    const state = (wt: string) => ({
      head: g(wt, 'rev-parse', 'HEAD'),
      branch: g(wt, 'rev-parse', 'refs/heads/wf/r1/worker'),
      status: g(wt, 'status', '--porcelain=v1', '--untracked-files=all'),
      cached: g(wt, 'diff', '--cached', '--name-status'),
    });

    it('unchanged tree returns HEAD and points the ref at it', async () => {
      const { c1, wt } = await setup();
      const sha = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-1', 'snap');
      expect(sha).toBe(c1);
      expect(await revParse(wt, 'refs/rex-wf/snap/r1/worker/iter-1')).toBe(c1);
    });

    it('changed tree creates a commit whose parent is HEAD, without touching the real index, HEAD or branch', async () => {
      const { c1, wt } = await setup();
      fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
      fs.rmSync(path.join(wt, 'b.txt'));
      write(wt, 'new/file.txt', 'new\n');
      write(wt, 'staged.txt', 'staged\n');
      g(wt, 'add', 'staged.txt'); // a real staged change that must survive untouched
      write(wt, 'ignored.env', 'SECRET=1'); // gitignored: never snapshotted
      const before = state(wt);
      const indexFile = g(wt, 'rev-parse', '--git-path', 'index');
      const indexBytes = fs.readFileSync(path.resolve(wt, indexFile));

      const ref = 'refs/rex-wf/snap/r1/worker/iter-1';
      const sha = await snapshot(wt, ref, 'rex-wf snapshot worker iter-1');
      expect(sha).not.toBe(c1);
      expect(g(wt, 'rev-parse', `${sha}^`)).toBe(c1);
      expect(g(wt, 'rev-list', '--parents', '-n', '1', sha).split(' ')).toHaveLength(2);
      expect(await revParse(wt, ref)).toBe(sha);
      expect(lsTree(wt, sha)).toEqual(['.gitignore', 'a.txt', 'new/file.txt', 'staged.txt']);
      expect(g(wt, 'show', `${sha}:a.txt`)).toBe('changed');
      expect(g(wt, 'log', '-1', '--format=%an <%ae>|%s', sha)).toBe('rex-wf <rex-wf@localhost>|rex-wf snapshot worker iter-1');

      expect(state(wt)).toEqual(before);
      expect(before.head).toBe(c1);
      expect(before.branch).toBe(c1);
      expect(fs.readFileSync(path.resolve(wt, indexFile)).equals(indexBytes)).toBe(true);
    });

    it('a second snapshot after further edits chains on HEAD (not on the previous snapshot)', async () => {
      const { c1, wt } = await setup();
      fs.writeFileSync(path.join(wt, 'a.txt'), 'v1\n');
      const s1 = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-1', 's1');
      fs.writeFileSync(path.join(wt, 'a.txt'), 'v2\n');
      const s2 = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-2', 's2');
      expect(s2).not.toBe(s1);
      expect(g(wt, 'rev-parse', `${s2}^`)).toBe(c1);
      expect(await revParse(wt, 'refs/rex-wf/snap/r1/worker/iter-1')).toBe(s1);
    });

    it('honours exclude pathspecs: a non-ignored copy_untracked file is NOT in the snapshot tree', async () => {
      const { c1, wt } = await setup();
      write(wt, '.env', 'API_KEY=x'); // NOT gitignored: only the pathspec keeps it out
      write(wt, 'config/local.json', '{}');
      // Only excluded files changed → tree unchanged → HEAD.
      expect(await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-1', 's', ['.env', 'config/local.json', 'not-present.env'])).toBe(c1);

      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const sha = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-2', 's', ['.env', 'config/local.json', 'not-present.env']);
      expect(sha).not.toBe(c1);
      expect(lsTree(wt, sha)).toEqual(['.gitignore', 'a.txt', 'b.txt']);
      // the files are still in the worktree, untouched
      expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('API_KEY=x');

      // without the exclude, the same .env WOULD be captured (proves the pathspec is what excludes it)
      const sha2 = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-3', 's');
      expect(lsTree(wt, sha2)).toContain('.env');
    });

    it('a copy_untracked file that is tracked AND gitignored keeps its HEAD version in the snapshot (no secret leak)', async () => {
      const repo = tmp();
      g(repo, 'init', '-q', '-b', 'main');
      write(repo, '.env', 'KEY=placeholder\n');
      write(repo, 'a.txt', 'a\n');
      commitAll(repo, 'init');
      write(repo, '.gitignore', '.env\n');
      const c1 = commitAll(repo, 'ignore .env');
      write(repo, '.env', 'KEY=SECRET\n');
      write(repo, 'a.txt', 'changed\n');
      const sha = await snapshot(repo, 'refs/rex-wf/snap/r1/x/iter-1', 's', ['.env']);
      expect(sha).not.toBe(c1);
      expect(g(repo, 'show', `${sha}:.env`)).toBe('KEY=placeholder');
      expect(g(repo, 'show', `${sha}:a.txt`)).toBe('changed');
    });

    it('copy_untracked entries are excluded literally: a glob-looking name does not hide other changes', async () => {
      const repo = tmp();
      g(repo, 'init', '-q', '-b', 'main');
      write(repo, 'config/d.json', '1\n');
      write(repo, 'config/[dev].json', 'x\n');
      commitAll(repo, 'init');
      write(repo, 'config/d.json', '2\n');
      write(repo, 'config/[dev].json', 'local\n');
      const sha = await snapshot(repo, 'refs/rex-wf/snap/r1/x/iter-1', 's', ['config/[dev].json']);
      expect(g(repo, 'show', `${sha}:config/d.json`)).toBe('2');
      expect(g(repo, 'show', `${sha}:config/[dev].json`)).toBe('x');
    });

    it('trackedOnly ignores new untracked files (test reports) but keeps tracked edits', async () => {
      const repo = tmp();
      g(repo, 'init', '-q', '-b', 'main');
      write(repo, 'a.txt', 'a\n');
      commitAll(repo, 'init');
      const headTree = g(repo, 'rev-parse', 'HEAD^{tree}');
      write(repo, 'junit.xml', '<x/>\n');
      expect(await workingTree(repo, [], true)).toBe(headTree);
      expect(await workingTree(repo, [])).not.toBe(headTree);
      write(repo, 'a.txt', 'b\n');
      const sha = await snapshot(repo, 'refs/rex-wf/snap/r1/t/iter-1', 's', [], true);
      expect(g(repo, 'show', `${sha}:a.txt`)).toBe('b');
      expect(lsTree(repo, sha)).toEqual(['a.txt']);
    });

    // BUG (src/engine/git.ts:115-116): when a copy_untracked path is gitignored (the configuration SPEC §2.3
    // recommends; setupCheckout warns otherwise) and present in the worktree, naming it in an
    // `:(exclude,top)<path>` pathspec makes `git add -A` exit 1 with "The following paths are ignored by one
    // of your .gitignore files". snapshot() then throws, so every snapshot of a worktree with a copied,
    // gitignored `.env` fails (reconciler.ts:659 passes copy_untracked verbatim as `exclude`).
    // Repro (shell): echo .env > .gitignore; commit; echo s > .env;
    //   GIT_INDEX_FILE=/tmp/i git add -A -- . ':(exclude,top).env'   → rc=1
    it('works when the excluded copy_untracked paths are gitignored and present (file and dir)', async () => {
      const { c1, wt } = await setup();
      write(wt, 'ignored.env', 'SECRET=1');
      write(wt, 'secrets/k', 'k');
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const sha = await snapshot(wt, 'refs/rex-wf/snap/r1/worker/iter-1', 's', ['ignored.env', 'secrets']);
      expect(g(wt, 'rev-parse', `${sha}^`)).toBe(c1);
      expect(lsTree(wt, sha)).toEqual(['.gitignore', 'a.txt', 'b.txt']);
    });

    it('end to end: setupCheckout copies a gitignored .env, then snapshot with exclude=copy_untracked succeeds', async () => {
      const { repo, c1 } = makeRepo();
      write(repo, 'ignored.env', 'SECRET=1\n');
      const paths = new RunPaths(repo, 'r1', path.join(tmp(), 'wts'));
      const wf = { ...loadTemplate('linear-m1a'), workspace_setup: { commands: [], copy_untracked: ['ignored.env'] } };
      const dir = paths.checkoutDir('worker');
      await ensureBranchWorktree(repo, dir, paths.branch('worker'), c1);
      expect(await setupCheckout(wf, paths, dir)).toEqual([]); // no "not gitignored" warning
      fs.writeFileSync(path.join(dir, 'a.txt'), 'work\n');
      const sha = await snapshot(dir, paths.snapRef('worker', 1), 'm', wf.workspace_setup.copy_untracked);
      expect(lsTree(dir, sha)).not.toContain('ignored.env');
    });

    it('fails (GitError) outside a git checkout and leaves no temp index dir behind', async () => {
      const dir = tmp();
      // A private temp root: other test files snapshot concurrently in the shared one.
      const root = tmp();
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = root;
      try {
        await expect(snapshot(dir, 'refs/x', 'm')).rejects.toThrow(/git rev-parse HEAD failed/);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
      expect(fs.readdirSync(root).filter((n) => n.startsWith('rexwf-idx-'))).toEqual([]);
    });
  });

  it('diffRange uses the merge base (three-dot) and commitCount counts base..head', async () => {
    const { repo, c1 } = makeRepo();
    g(repo, 'checkout', '-q', '-b', 'feature');
    write(repo, 'feat.txt', 'f1\n');
    commitAll(repo, 'f1');
    write(repo, 'feat.txt', 'f2\n');
    const f2 = commitAll(repo, 'f2');
    g(repo, 'checkout', '-q', 'main');
    write(repo, 'mainonly.txt', 'm\n');
    commitAll(repo, 'm1');

    const diff = await diffRange(repo, 'main', 'feature');
    expect(diff).toContain('feat.txt');
    expect(diff).toContain('+f2');
    expect(diff).not.toContain('mainonly.txt'); // main's own progress is not in base...head
    expect(await commitCount(repo, 'main', 'feature')).toBe(2);
    expect(await commitCount(repo, 'feature', 'main')).toBe(1);
    expect(await commitCount(repo, c1, c1)).toBe(0);
    expect(await diffRange(repo, f2, f2)).toBe('');
  });

  // Dogfooding [P1]: git() strips the final newline of stdout, which left the exported diff.patch /
  // integration.diff one byte short ("error: corrupt patch").
  it('diffRange output saved as a patch applies to its base commit (final newline kept)', async () => {
    const { repo, c1 } = makeRepo();
    g(repo, 'checkout', '-q', '-b', 'feature');
    write(repo, 'a.txt', 'a1\na2\n\n'); // ends in a blank added line
    write(repo, 'b.txt', 'no newline at the end');
    write(repo, 'new.txt', 'n1\n');
    const head = commitAll(repo, 'edit');
    const patch = path.join(tmp(), 'diff.patch');
    fs.writeFileSync(patch, await diffRange(repo, c1, head));
    expect(fs.readFileSync(patch, 'utf8')).toMatch(/[^\n]\n$/);

    g(repo, 'checkout', '-q', '--detach', c1);
    const check = spawnSync('git', ['apply', '--check', patch], { cwd: repo, encoding: 'utf8' });
    expect({ code: check.status, stderr: check.stderr }).toEqual({ code: 0, stderr: '' });
    g(repo, 'apply', '--index', patch);
    expect(g(repo, 'write-tree')).toBe(g(repo, 'rev-parse', `${head}^{tree}`));
  });
});

// ───────────────────────────────────────────────────────────── workspace

describe('workspace', () => {
  function wfWith(setup: { commands?: string[]; copy_untracked?: string[] }): Workflow {
    const wf = loadTemplate('linear-m1a');
    return { ...wf, workspace_setup: { commands: setup.commands ?? [], copy_untracked: setup.copy_untracked ?? [] } };
  }

  it('setupCheckout copies copy_untracked files and runs commands exactly once (marker kept out of the tree)', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, 'ignored.env', 'SECRET=1\n');
    write(repo, 'secrets/a/key', 'K\n');
    const side = tmp();
    const counter = path.join(side, 'count');
    const paths = new RunPaths(repo, 'r1', path.join(side, 'wts'));
    const wf = wfWith({
      copy_untracked: ['ignored.env', 'secrets'],
      commands: [`echo run >> '${counter}'`, `pwd > '${path.join(side, 'cwd')}'`],
    });
    const dir = paths.checkoutDir('worker');
    await ensureBranchWorktree(repo, dir, paths.branch('worker'), c1);

    expect(await setupCheckout(wf, paths, dir)).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'ignored.env'), 'utf8')).toBe('SECRET=1\n');
    expect(fs.readFileSync(path.join(dir, 'secrets/a/key'), 'utf8')).toBe('K\n');
    expect(fs.readFileSync(counter, 'utf8')).toBe('run\n');
    expect(fs.realpathSync(fs.readFileSync(path.join(side, 'cwd'), 'utf8').trim())).toBe(fs.realpathSync(dir));
    // marker lives in the worktree's private git dir, not in the checkout
    expect(fs.existsSync(path.join(dir, '.git-rexwf-setup'))).toBe(false);
    expect(g(dir, 'status', '--porcelain', '--untracked-files=all')).toBe('');

    // second call: commands do not re-run, existing copies are left alone, missing copies are restored
    fs.writeFileSync(path.join(repo, 'ignored.env'), 'SECRET=2\n');
    fs.rmSync(path.join(dir, 'secrets'), { recursive: true });
    expect(await setupCheckout(wf, paths, dir)).toEqual([]);
    expect(fs.readFileSync(counter, 'utf8')).toBe('run\n');
    expect(fs.readFileSync(path.join(dir, 'ignored.env'), 'utf8')).toBe('SECRET=1\n');
    expect(fs.readFileSync(path.join(dir, 'secrets/a/key'), 'utf8')).toBe('K\n');
  });

  describe('copy_untracked stays in the two checkouts', () => {
    const checkout = async () => {
      const { repo, c1 } = makeRepo();
      const side = tmp();
      write(side, 'outside/key', 'NOT YOURS');
      const paths = new RunPaths(repo, 'r1', path.join(side, 'wts'));
      const dir = paths.checkoutDir('worker');
      await ensureBranchWorktree(repo, dir, paths.branch('worker'), c1);
      return { repo, dir, outside: path.join(side, 'outside'), copy: (...copy_untracked: string[]) => setupCheckout(wfWith({ copy_untracked }), paths, dir) };
    };

    it.each(['/etc/hosts', '../outside/key', 'a/../../outside/key', '.', './', 'a\0b', '.git/config', './.git/', 'a\\..\\..\\key', '\\\\host\\share\\key', 'c:key', 'C:/key'])('refuses %j, in the run and when the workflow is validated', async (rel) => {
      const { copy } = await checkout();
      await expect(copy(rel)).rejects.toThrow('is not copied: it must');
      const found = validateWorkflow(wfWith({ copy_untracked: [rel] }));
      expect(found.diagnostics.filter((d) => d.code === 'copy_untracked_path')).toMatchObject([{ level: 'error' }]);
    });

    it('takes ordinary names, also odd ones', async () => {
      const { repo, dir, copy } = await checkout();
      for (const f of ['.env', 'a/b.key', '..x', 'c d']) write(repo, f, f);
      await copy('.env', './a/b.key', '..x', 'c d');
      for (const f of ['.env', 'a/b.key', '..x', 'c d']) expect(fs.readFileSync(path.join(dir, f), 'utf8')).toBe(f);
    });

    it('refuses a link in the checkout that leads out of it, also on the way', async () => {
      const { repo, dir, outside, copy } = await checkout();
      fs.symlinkSync(path.join(outside, 'key'), path.join(repo, 'leak'));
      fs.symlinkSync(outside, path.join(repo, 'way'));
      for (const rel of ['leak', 'way/key', 'way']) {
        await expect(copy(rel), rel).rejects.toThrow('leads out of the main checkout');
        expect(fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false })).toBeUndefined();
      }
    });

    /** Every file below `dir`, with what is in it: nothing may be different, more or less. */
    const tree = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true, withFileTypes: true })).map((e) => {
      const at = path.join(e.parentPath, e.name);
      return `${path.relative(dir, at)}=${e.isFile() ? fs.readFileSync(at, 'utf8') : e.isSymbolicLink() ? fs.readlinkSync(at) : '/'}`;
    }).sort();

    it.each(['assets', 'assets/', 'assets/.', './assets//', 'assets/././'])('leaves what a link at the target leads to as it is: %j', async (rel) => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'assets/key', 'new');
      write(repo, 'assets/sub/deep', 'new');
      write(outside, 'sub/deep', 'old');
      const was = tree(outside);
      fs.symlinkSync(outside, path.join(dir, 'assets'));
      await expect(copy(rel)).rejects.toThrow('it is a folder, and a link in the new checkout');
      expect([tree(outside), fs.readlinkSync(path.join(dir, 'assets'))]).toEqual([was, outside]);
    });

    it.each([
      ['a file where the target has a folder', (r: string) => write(r, 'assets/a/b', 'file'), (d: string) => write(d, 'assets/a/b/mine', 'x')],
      ['a folder where it has a file', (r: string) => write(r, 'assets/a/b/c', 'file'), (d: string) => write(d, 'assets/a/b', 'mine')],
    ])('refuses %s before it changes anything', async (_what, source, target) => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'assets/0first', 'new');
      source(repo);
      target(dir);
      fs.symlinkSync(outside, path.join(dir, 'assets', 'out'));
      const was = [tree(path.join(dir, 'assets')), tree(outside)];
      await expect(copy('assets/')).rejects.toThrow(/assets\/a\/b is not copied: it is a folder/);
      expect([tree(path.join(dir, 'assets')), tree(outside)]).toEqual(was);
    });

    it('a file that goes where a folder on the way leads out, deep in what is copied, changes nothing there', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'assets/in/key', 'new');
      fs.mkdirSync(path.join(dir, 'assets'));
      fs.symlinkSync(outside, path.join(dir, 'assets', 'in'));
      const was = tree(outside);
      await expect(copy('assets')).rejects.toThrow('assets/in is not copied');
      expect(tree(outside)).toEqual(was);
    });

    it('makes no link that stays in the main checkout and would lead out of the new one', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'target/file', 'ours');
      write(repo, 'links/own', 'ours');
      fs.symlinkSync('../target/file', path.join(repo, 'links', 'file'));
      fs.symlinkSync(path.join(repo, 'target', 'file'), path.join(repo, 'links', 'absolute'));
      fs.symlinkSync('own', path.join(repo, 'links', 'fine'));
      fs.symlinkSync(outside, path.join(dir, 'target'));
      const warnings = await copy('links');
      expect(fs.readdirSync(path.join(dir, 'links')).sort()).toEqual(['fine', 'own']);
      expect(warnings.join('\n')).toMatch(/links was copied without links\/absolute, links\/file: a link that would lead out of the new checkout/);
    });

    it('looks at a link once more when what was copied later is on its way', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'real/x/file', 'ours');
      fs.mkdirSync(path.join(repo, 'later'));
      fs.symlinkSync('../real/x', path.join(repo, 'later', 'x'));
      fs.mkdirSync(path.join(repo, 'first'));
      fs.symlinkSync('../later/x/file', path.join(repo, 'first', 'file'));
      fs.mkdirSync(path.join(dir, 'real'));
      fs.symlinkSync(outside, path.join(dir, 'real', 'x'));
      const warnings = (await copy('first', 'later')).filter((w) => w.includes('would lead out'));
      expect([fs.readdirSync(path.join(dir, 'first')), fs.readdirSync(path.join(dir, 'later')), warnings.length]).toEqual([[], [], 2]);
    });

    /** Every link that is made while `what` goes on, by its place in `dir`, and where each link there leads right after. */
    const watched = async (dir: string, what: () => Promise<string[]>) => {
      const root = fs.realpathSync(dir);
      const real = fs.symlinkSync;
      const made: string[] = [];
      const out: string[] = [];
      const spy = vi.spyOn(fs, 'symlinkSync').mockImplementation((text, at, type) => {
        real(text, at, type);
        made.push(path.relative(root, String(at)));
        for (const l of made) {
          let to = root;
          try {
            to = fs.realpathSync.native(path.join(root, l));
          } catch { /* nowhere, yet */ }
          if (to !== root && !to.startsWith(`${root}/`)) out.push(`${l} → ${to}`);
        }
      });
      try {
        return { warnings: (await what()).filter((w) => w.includes('would lead out')), made: made.sort(), out };
      } finally {
        spy.mockRestore();
      }
    };

    it('never makes a link that would lead out, not for a moment, nor one over such a link or in circles', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'target/key', 'ours');
      write(repo, 'links/own', 'ours');
      const link = (text: string, name: string) => fs.symlinkSync(text, path.join(repo, 'links', name));
      link('../target/key', 'escapes');
      link('escapes', 'a-over'); // looked at before the one that it leads over, and after it
      link('escapes', 'z-over');
      link('own', 'fine');
      link('fine', 'over-fine');
      link('../later/own', 'later');
      write(repo, 'later/own', 'ours');
      write(repo, 'round/key', 'ours');
      link('../round/key', 'circle');
      fs.mkdirSync(path.join(dir, 'round'));
      fs.symlinkSync('../links/circle', path.join(dir, 'round', 'key'));
      fs.symlinkSync(outside, path.join(dir, 'target'));
      const was = tree(outside);
      const { warnings, made, out } = await watched(dir, () => copy('links', 'later'));
      expect([made, out]).toEqual([['links/fine', 'links/later', 'links/over-fine'], []]);
      expect(fs.readdirSync(path.join(dir, 'links')).sort()).toEqual(['fine', 'later', 'over-fine', 'own']);
      for (const l of ['fine', 'later', 'over-fine']) expect(fs.readFileSync(path.join(dir, 'links', l), 'utf8')).toBe('ours');
      expect(warnings).toEqual(['copy_untracked: links was copied without links/a-over, links/circle, links/escapes and 1 more: a link that would lead out of the new checkout']);
      expect([tree(outside), fs.readFileSync(path.join(outside, 'key'), 'utf8')]).toEqual([was, 'NOT YOURS']);
    });

    it('nor where an entry that comes later, or is written in other letters, makes it lead out', async () => {
      const { repo, dir, copy } = await checkout();
      write(repo, 'p/q/file', 'ours');
      write(repo, 'file', 'ours');
      write(repo, 'deep/a/b/own', 'ours');
      fs.symlinkSync('../deep/a/b', path.join(repo, 'p', 'way'));
      fs.mkdirSync(path.join(repo, 'first'));
      fs.symlinkSync('../p/way/../../../file', path.join(repo, 'first', 'ok'));
      write(dir, 'top/own', 'theirs');
      fs.mkdirSync(path.join(dir, 'p'));
      fs.symlinkSync('../top', path.join(dir, 'p', 'way')); // over this one, first/ok is outside
      const one = await watched(dir, () => copy('first', 'p', 'deep', 'file'));
      expect([one.made, one.out, fs.readFileSync(path.join(dir, 'first', 'ok'), 'utf8')]).toEqual([['first/ok', 'p/way'], [], 'ours']);

      const two = await checkout();
      const folds = fs.existsSync(path.join(two.repo, '.GIT'));
      write(two.repo, 'top/own', 'ours');
      write(two.repo, 'x/file', 'ours');
      fs.mkdirSync(path.join(two.repo, 'x', 'Way'));
      fs.mkdirSync(path.join(two.repo, 'x', 'links'));
      if (folds) fs.symlinkSync('../../X/WAY/../file', path.join(two.repo, 'x', 'links', 'case'));
      write(two.dir, 'x/file', 'theirs');
      fs.symlinkSync(two.outside, path.join(two.dir, 'x', 'Way'));
      const cased = await watched(two.dir, () => two.copy('x/links'));
      expect([cased.made, cased.out, cased.warnings.length]).toEqual([[], [], folds ? 1 : 0]);
    });

    it('a later entry goes where a link that is copied before it leads', async () => {
      const { repo, dir, copy } = await checkout();
      write(repo, 'real/key', 'ours');
      write(repo, 'real/other', 'not asked for');
      fs.symlinkSync('real', path.join(repo, 'way'));
      fs.mkdirSync(path.join(repo, 'holds'));
      fs.symlinkSync('../real', path.join(repo, 'holds', 'way'));
      await copy('real/key', 'holds', 'holds/way/key');
      expect([fs.readlinkSync(path.join(dir, 'holds', 'way')), fs.readdirSync(path.join(dir, 'real')), fs.readFileSync(path.join(dir, 'holds/way/key'), 'utf8')]).toEqual(['../real', ['key'], 'ours']);
    });

    it('follows a link as the system does: `..` after a folder that is a link is the parent of where that leads', async () => {
      const { repo, dir, copy } = await checkout();
      write(repo, 'top/own', 'ours');
      write(repo, 'a/b/own', 'ours');
      fs.symlinkSync('../../top', path.join(repo, 'a', 'b', 'way'));
      // As text this is a/key of the checkout; it is `key` beside the checkout.
      write(path.dirname(repo), 'key', 'NOT YOURS');
      fs.symlinkSync('way/../../key', path.join(repo, 'a', 'b', 'leak'));
      write(repo, 'a/key', 'ours');
      const warnings = await copy('a', 'top');
      expect(fs.readdirSync(path.join(dir, 'a', 'b')).sort()).toEqual(['own', 'way']);
      expect(warnings.join()).toContain('was copied without a/b/leak: a link that leads out of the main checkout');
    });

    it('leaves such a link out of a folder, and says so', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'conf/own', 'mine');
      fs.symlinkSync('own', path.join(repo, 'conf', 'same'));
      fs.symlinkSync(path.join(outside, 'key'), path.join(repo, 'conf', 'leak'));
      expect((await copy('conf')).join()).toContain('was copied without conf/leak');
      expect(fs.readdirSync(path.join(dir, 'conf')).sort()).toEqual(['own', 'same']);
      expect(fs.readFileSync(path.join(dir, 'conf', 'same'), 'utf8')).toBe('mine');
    });

    it('never writes through a link of the new checkout', async () => {
      const { repo, dir, outside, copy } = await checkout();
      write(repo, 'sub/key', 'copied');
      fs.symlinkSync(outside, path.join(dir, 'sub'));
      await expect(copy('sub/key')).rejects.toThrow('leads out of it');
      write(repo, 'one', 'copied');
      fs.symlinkSync(path.join(outside, 'gone'), path.join(dir, 'one'));
      await copy('one');
      expect([fs.readFileSync(path.join(outside, 'key'), 'utf8'), fs.readdirSync(outside), fs.readFileSync(path.join(dir, 'one'), 'utf8')]).toEqual(['NOT YOURS', ['key'], 'copied']);
    });
  });

  it('setupCheckout warns on missing and non-gitignored copy_untracked paths (still copying the latter)', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, '.env', 'X=1\n'); // not ignored
    const paths = new RunPaths(repo, 'r1', path.join(tmp(), 'wts'));
    const dir = paths.checkoutDir('worker');
    await ensureBranchWorktree(repo, dir, paths.branch('worker'), c1);
    const warnings = await setupCheckout(wfWith({ copy_untracked: ['.env', 'nope.env'] }), paths, dir);
    expect(warnings).toHaveLength(2);
    expect(warnings.some((w) => w.includes('.env is not gitignored'))).toBe(true);
    expect(warnings.some((w) => w.includes('nope.env does not exist'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.env'), 'utf8')).toBe('X=1\n');
  });

  it('a failing setup command rejects and leaves no marker, so the next call retries', async () => {
    const { repo, c1 } = makeRepo();
    const side = tmp();
    const counter = path.join(side, 'count');
    const flag = path.join(side, 'ok');
    const paths = new RunPaths(repo, 'r1', path.join(side, 'wts'));
    const dir = paths.checkoutDir('worker');
    await ensureBranchWorktree(repo, dir, paths.branch('worker'), c1);
    const wf = wfWith({ commands: [`echo run >> '${counter}'; test -f '${flag}' || { echo boom >&2; exit 3; }`] });
    await expect(setupCheckout(wf, paths, dir)).rejects.toThrow(/workspace_setup command failed[\s\S]*boom/);
    fs.writeFileSync(flag, '');
    await setupCheckout(wf, paths, dir);
    await setupCheckout(wf, paths, dir);
    expect(fs.readFileSync(counter, 'utf8')).toBe('run\nrun\n');
  });

  it('setupCheckout in a non-worktree dir uses an in-dir marker', async () => {
    const { repo } = makeRepo();
    const dir = tmp();
    const counter = path.join(tmp(), 'count');
    const paths = new RunPaths(repo, 'r1', tmp());
    const wf = wfWith({ commands: [`echo run >> '${counter}'`] });
    await setupCheckout(wf, paths, dir);
    await setupCheckout(wf, paths, dir);
    expect(fs.readFileSync(counter, 'utf8')).toBe('run\n');
    expect(fs.existsSync(path.join(dir, '.git-rexwf-setup'))).toBe(true);
  });

  it('prepareScratch creates a detached checkout at sha, re-points on reactivation, setup runs once', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, 'a.txt', 'a2\n');
    const c2 = commitAll(repo, 'c2');
    write(repo, 'ignored.env', 'S=1\n');
    const side = tmp();
    const counter = path.join(side, 'count');
    const paths = new RunPaths(repo, 'r1', path.join(side, 'wts'));
    const wf = wfWith({ copy_untracked: ['ignored.env'], commands: [`echo run >> '${counter}'`] });

    const r1 = await prepareScratch(wf, paths, 'explore', c1);
    expect(r1).toEqual({ dir: paths.checkoutDir('explore'), warnings: [] });
    expect(await headSha(r1.dir)).toBe(c1);
    expect(await currentBranch(r1.dir)).toBeNull();
    expect(fs.readFileSync(path.join(r1.dir, 'ignored.env'), 'utf8')).toBe('S=1\n');
    // no branch was created for the scratch node
    expect(g(repo, 'branch', '--list', 'wf/*')).toBe('');

    fs.writeFileSync(path.join(r1.dir, 'a.txt'), 'scribble\n');
    write(r1.dir, 'tmp.txt', 't');
    const r2 = await prepareScratch(wf, paths, 'explore', c2);
    expect(r2.dir).toBe(r1.dir);
    expect(await headSha(r2.dir)).toBe(c2);
    expect(fs.readFileSync(path.join(r2.dir, 'a.txt'), 'utf8')).toBe('a2\n');
    expect(fs.existsSync(path.join(r2.dir, 'tmp.txt'))).toBe(false);
    // gitignored copy_untracked survives `git clean -fd`; commands did not re-run
    expect(fs.readFileSync(path.join(r2.dir, 'ignored.env'), 'utf8')).toBe('S=1\n');
    expect(fs.readFileSync(counter, 'utf8')).toBe('run\n');
  });

  // BUG (src/engine/git.ts:100 + src/engine/workspace.ts:24): on scratch re-point, `git clean -fdq`
  // deletes a copy_untracked file that is not gitignored, but the setup marker survives in the worktree's
  // git dir, so setupCheckout returns early and never re-copies it. Second and later activations of a
  // scratch node silently lack e.g. `.env` (only a warning was emitted on the first activation).
  it('prepareScratch keeps non-gitignored copy_untracked files available on re-activation', async () => {
    const { repo, c1 } = makeRepo();
    write(repo, '.env', 'X=1\n');
    const paths = new RunPaths(repo, 'r1', path.join(tmp(), 'wts'));
    const wf = wfWith({ copy_untracked: ['.env'] });
    const r1 = await prepareScratch(wf, paths, 'explore', c1);
    expect(fs.existsSync(path.join(r1.dir, '.env'))).toBe(true);
    const r2 = await prepareScratch(wf, paths, 'explore', c1);
    expect(fs.readFileSync(path.join(r2.dir, '.env'), 'utf8')).toBe('X=1\n');
  });
});

// ───────────────────────────────────────────────────────────── shellRunner

describe('shellRunner', () => {
  const baseEnv = () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' });

  it('captures exit code in shell.exit and stdout+stderr in shell.log, with given cwd and env', async () => {
    const iterDir = path.join(tmp(), 'nodes', 'test', 'iter-1');
    const cwd = tmp();
    const h = startShell({
      cmd: 'echo out; echo err >&2; echo "$FOO"; pwd; exit 7',
      cwd,
      env: { ...baseEnv(), FOO: 'bar' },
      iterDir,
      timeoutSec: 30,
    });
    expect(h.pid).toBeGreaterThan(0);
    expect(await h.done).toEqual({ exitCode: 7, timedOut: false });
    expect(fs.readFileSync(path.join(iterDir, 'shell.exit'), 'utf8')).toBe('7\n');
    expect(readShellExit(iterDir)).toEqual({ exitCode: 7, timedOut: false });
    const log = fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8').split('\n');
    expect(log).toEqual(expect.arrayContaining(['out', 'err', 'bar']));
    expect(fs.realpathSync(log[3]!)).toBe(cwd);
    // no leftover temp file from the wrapper's atomic write
    expect(fs.readdirSync(iterDir).sort()).toEqual(['shell.exit', 'shell.log', 'shell.pid']);
  });

  it('success writes 0; a re-run clears the previous exit file and log first', async () => {
    const iterDir = tmp();
    fs.writeFileSync(path.join(iterDir, 'shell.exit'), '9\n');
    fs.writeFileSync(path.join(iterDir, 'shell.log'), 'stale stale stale\n');
    const h = startShell({ cmd: 'true', cwd: iterDir, env: baseEnv(), iterDir, timeoutSec: 0 });
    expect(await h.done).toEqual({ exitCode: 0, timedOut: false });
    expect(readShellExit(iterDir)).toEqual({ exitCode: 0, timedOut: false });
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toBe('');
  });

  it('the child does not inherit the daemon environment beyond spec.env', async () => {
    const iterDir = tmp();
    process.env.REXWF_UNIT_LEAK = 'leaked';
    try {
      const h = startShell({ cmd: 'printf "[%s]" "$REXWF_UNIT_LEAK"', cwd: iterDir, env: baseEnv(), iterDir, timeoutSec: 0 });
      await h.done;
    } finally {
      delete process.env.REXWF_UNIT_LEAK;
    }
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toBe('[]');
  });

  it('timeout writes "timeout", logs it, and kills the whole process group', async () => {
    const iterDir = tmp();
    const pidFile = path.join(iterDir, 'grandchild.pid');
    const t0 = Date.now();
    const h = startShell({ cmd: `sleep 60 & echo $! > '${pidFile}'; wait`, cwd: iterDir, env: baseEnv(), iterDir, timeoutSec: 1 });
    expect(await h.done).toEqual({ exitCode: null, timedOut: true });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(fs.readFileSync(path.join(iterDir, 'shell.exit'), 'utf8')).toBe('timeout\n');
    expect(readShellExit(iterDir)).toEqual({ exitCode: null, timedOut: true });
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toMatch(/timed out after 1s; process group killed/);
    const gpid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(gpid).toBeGreaterThan(0);
    expect(await waitFor(() => !pidAlive(gpid))).toBe(true);
  });

  it('timeout escalates to SIGKILL for group members that ignore SIGTERM', async () => {
    const iterDir = tmp();
    const pidFile = path.join(iterDir, 'grandchild.pid');
    const h = startShell({ cmd: `trap '' TERM; sleep 60 & echo $! > '${pidFile}'; wait`, cwd: iterDir, env: baseEnv(), iterDir, timeoutSec: 1 });
    const gpidReady = await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 5000);
    expect(gpidReady).toBe(true);
    const gpid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    try {
      expect((await h.done).timedOut).toBe(true);
      expect(await waitFor(() => !pidAlive(gpid), 10_000)).toBe(true);
    } finally {
      try {
        process.kill(gpid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  });

  it('spawn failure (missing cwd) resolves 127 and logs the reason', async () => {
    const iterDir = tmp();
    const h = startShell({ cmd: 'true', cwd: path.join(iterDir, 'does-not-exist'), env: baseEnv(), iterDir, timeoutSec: 5 });
    expect(await h.done).toEqual({ exitCode: 127, timedOut: false });
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toMatch(/failed to start/);
  });

  it('readShellExit: missing → null, garbage → null, number and timeout parsed', () => {
    const d = tmp();
    expect(readShellExit(d)).toBeNull();
    fs.writeFileSync(path.join(d, 'shell.exit'), 'not-a-number\n');
    expect(readShellExit(d)).toBeNull();
    fs.writeFileSync(path.join(d, 'shell.exit'), '  42 \n');
    expect(readShellExit(d)).toEqual({ exitCode: 42, timedOut: false });
    fs.writeFileSync(path.join(d, 'shell.exit'), 'timeout');
    expect(readShellExit(d)).toEqual({ exitCode: null, timedOut: true });
  });

  // BUG (src/engine/shellRunner.ts:86): Number('') === 0, so an empty (or whitespace-only) shell.exit is
  // read as a SUCCESSFUL exit 0 on replay instead of "unknown". Fails open: a shell node could be routed
  // to `ok` without its command ever having reported success.
  it('readShellExit treats an empty shell.exit as unknown, not exit 0', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'shell.exit'), '');
    expect(readShellExit(d)).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────── runsIndex

describe('runsIndex.findRunRepo', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = tmp('rexwf-state-');
    process.env.REX_WF_STATE_DIR = stateDir;
    delete process.env.REX_WF_RUN_REPO;
  });
  afterEach(() => {
    delete process.env.REX_WF_STATE_DIR;
    delete process.env.REX_WF_RUN_REPO;
  });

  const mkRunRepo = (runId: string) => {
    const repo = tmp('rexwf-runrepo-');
    fs.mkdirSync(path.join(repo, '.rex-wf', 'runs', runId), { recursive: true });
    return repo;
  };
  const register = (runId: string, repo: string) =>
    updateRunsIndex((runs) => {
      runs[runId] = { run_id: runId, repo, workflow: 'w', status: 'active', started_at: 'x' };
    });

  it('finds the repo via runs.json even from an unrelated cwd', () => {
    const repo = mkRunRepo('r-1');
    register('r-1', repo);
    expect(fs.statSync(path.join(stateDir, 'runs.json')).mode & 0o777).toBe(0o600);
    expect(findRunRepo('r-1', tmp())).toBe(repo);
  });

  it('runs.json wins over REX_WF_RUN_REPO and the cwd walk', () => {
    const indexed = mkRunRepo('r-1');
    const envRepo = mkRunRepo('r-1');
    const cwdRepo = mkRunRepo('r-1');
    register('r-1', indexed);
    process.env.REX_WF_RUN_REPO = envRepo;
    expect(findRunRepo('r-1', cwdRepo)).toBe(indexed);
  });

  it('falls back to REX_WF_RUN_REPO when the index entry is missing or stale', () => {
    const stale = tmp(); // no .rex-wf/runs/r-1 here
    register('r-1', stale);
    const envRepo = mkRunRepo('r-1');
    process.env.REX_WF_RUN_REPO = envRepo;
    expect(findRunRepo('r-1', tmp())).toBe(envRepo);
  });

  it('ignores REX_WF_RUN_REPO that lacks the run and walks up from cwd', () => {
    process.env.REX_WF_RUN_REPO = tmp();
    const repo = mkRunRepo('r-1');
    const deep = path.join(repo, 'src', 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    expect(findRunRepo('r-1', deep)).toBe(repo);
    expect(findRunRepo('r-1', repo)).toBe(repo);
  });

  it('returns null when nothing matches (other run ids do not count)', () => {
    const repo = mkRunRepo('r-other');
    register('r-other', repo);
    expect(findRunRepo('r-1', repo)).toBeNull();
  });
});
