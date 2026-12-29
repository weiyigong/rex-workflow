/** `rex-wf clean --yes`: what it closes, what it leaves, and that it says which. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanPanes, cleanText, endedRun, paneClaims } from '../../src/cli/runQueries.ts';
import { RexError } from '../../src/engine/rexClient.ts';
import { runPathsOf, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { newRepo } from './helpers/engine.ts';

const at = '2026-01-01T00:00:00.000Z';
const ev = (e: object) => ({ at, ...e }) as RunEvent;
const spawned = (block_id: string) => ev({ t: 'spawn_done', node: 'coder', iter: 1, block_id });
const SESSION = ev({ t: 'rex_session', session_id: 's1', canvas_block: 'canvas-1' });
const OVER = ev({ t: 'run_stopped' });
let tmp = '';
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-clean-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Another run in runs.json, with this log. */
function other(run_id: string, evs: RunEvent[] | string, status: 'active' | 'ended' = 'active') {
  updateRunsIndex((all) => void (all[run_id] = { run_id, repo: tmp, workflow: 'w', status, started_at: at }));
  const file = runPathsOf(tmp, run_id).eventsFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof evs === 'string' ? evs : evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
}
/** Rex with these panes, by their session. */
function rex(panes: Record<string, string>, close: (b: string) => void = () => {}) {
  const closed: string[] = [];
  return { closed, blockExists: async (b: string) => b in panes, sessionOf: async (b: string) => panes[b] ?? null, closeBlock: async (b: string, at?: string) => {
    close(b);
    if (at !== panes[b]) throw new RexError(['block', 'close', b], `no open block has ID ${b}`);
    closed.push(b);
  } };
}
const started = (over: object) => ev({ t: 'run_started', run_id: 'r2', repo: tmp, bindings: {}, ...over });

it('tells closed, gone, protected and failed apart', async () => {
  other('r2', [started({ bindings: { me: 'borrowed' } })]);
  const r = rex({ mine: 's1', borrowed: 's1', stuck: 's1', moved: 's9', self: 's1' }, (b) => {
    if (b === 'stuck') throw new Error('permission denied');
  });
  const report = await cleanPanes(r as never, 'r1', [OVER, SESSION, ...['mine', 'missing', 'borrowed', 'stuck', 'moved', 'self'].map(spawned)], 'self');
  expect(report).toEqual({
    closed: ['mine'], gone: ['missing'],
    protected: [{ block_id: 'borrowed', why: 'run r2 uses it: it is bound to its slot me' }, { block_id: 'moved', why: 'it was moved to another session' }, { block_id: 'self', why: 'this command runs in it' }],
    failed: [{ block_id: 'stuck', why: expect.stringContaining('permission denied') }],
  });
  expect(r.closed).toEqual(['mine']);
  const text = cleanText('r1', report);
  expect(text).toContain('r1: closed 1 pane(s), 1 gone, 3 protected, 1 failed');
  expect(text).toMatch(/protected borrowed: run r2 uses it[\s\S]*failed stuck: .*permission denied/);
});

it.each([
  ['bound by a Rebind', [started({}), ev({ t: 'slot_bound', slot: 'me', block_id: 'p' })], true],
  ['not any more after another Rebind', [started({ bindings: { me: 'p' } }), ev({ t: 'slot_bound', slot: 'me', block_id: 'q' })], false],
  ['whose replies it was given', [started({ reply_sources: [{ name: 'a', source: 'p' }] })], true],
  ['of a run that is over, which runs.json does not know yet', [started({ bindings: { me: 'p' } }), ev({ t: 'run_ended', outcome: 'completed', end_node: 'done' })], false],
])('a pane of another active run: %s', async (_what, evs, kept) => {
  other('r2', evs as RunEvent[]);
  const r = rex({ p: 's1' });
  const report = await cleanPanes(r as never, 'r1', [OVER, SESSION, spawned('p')], null);
  expect([report.protected.length, r.closed.length]).toEqual(kept ? [1, 0] : [0, 1]);
});

it('a run that has ended claims nothing, and one whose log cannot be read claims everything', async () => {
  other('r2', [started({ bindings: { me: 'p' } })], 'ended');
  expect(paneClaims('r1')).toEqual({ claims: new Map(), unknown: null });
  other('r3', '{broken\n{}\n');
  const report = await cleanPanes(rex({ p: 's1' }) as never, 'r1', [OVER, SESSION, spawned('p')], null);
  expect(report.protected).toMatchObject([{ block_id: 'p', why: expect.stringContaining('log of the active run r3 is missing or not whole') }]);
});

it('a pane that another run borrows while others are closed is left alone', async () => {
  const r = rex({ a: 's1', b: 's1' }, (b) => b === 'a' && other('r2', [started({ bindings: { me: 'b' } })]));
  expect(await cleanPanes(r as never, 'r1', [OVER, SESSION, spawned('a'), spawned('b')], null)).toMatchObject({ closed: ['a'], protected: [{ block_id: 'b' }] });
});

it('one that closes by itself just then is gone, and a Rex that does not answer is a failure', async () => {
  const there: Record<string, string> = { p: 's1' };
  const gone = rex(there, () => { delete there.p; throw new RexError(['block', 'close', 'p'], 'no such block: p'); });
  const quiet = { ...rex({ p: 's1' }), blockExists: async () => { throw new Error('no server'); } };
  expect(await cleanPanes(gone as never, 'r1', [OVER, SESSION, spawned('p')], null)).toEqual({ closed: [], gone: ['p'], protected: [], failed: [] });
  expect(await cleanPanes(quiet as never, 'r1', [OVER, SESSION, spawned('p')], null)).toMatchObject({ closed: [], gone: [], failed: [{ block_id: 'p', why: expect.stringContaining('no server') }] });
});

it.each<[string, RunEvent[] | string | null]>([
  ['has no log', null], ['has an empty log', ''], ['has a log that does not say how it began', [ev({ t: 'run_paused' })]],
  ['has a torn last line', `${JSON.stringify(started({}))}\n{"t":"slot_bou`], ['has a last line that is no event', `${JSON.stringify(started({}))}\n{"t":"slot_bou\n`],
  ['is just writing a line', JSON.stringify(started({}))],
])('another active run that %s may use any pane, so none is closed', async (_what, log) => {
  other('r2', log ?? '');
  if (log === null) fs.rmSync(runPathsOf(tmp, 'r2').eventsFile);
  const r = rex({ p: 's1' });
  expect((await cleanPanes(r as never, 'r1', [OVER, SESSION, spawned('p')], null)).protected).toMatchObject([{ block_id: 'p', why: expect.stringContaining('active run r2') }]);
  expect(r.closed).toEqual([]);
});

it('a run that goes on keeps its panes, and so does one whose own log is not whole', async () => {
  const file = path.join(tmp, 'log.jsonl');
  const r = rex({ p: 's1' });
  await expect(cleanPanes(r as never, 'r1', [SESSION, spawned('p')], null)).rejects.toThrow('has not ended');
  const lines = (...evs: RunEvent[]) => fs.writeFileSync(file, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
  lines(started({}), SESSION, spawned('p'));
  expect(() => endedRun('r1', file)).toThrow('run r1 has not ended');
  lines(started({}), SESSION, spawned('p'), OVER);
  expect(endedRun('r1', file)).toHaveLength(4);
  fs.appendFileSync(file, '{"t":"slot');
  expect(() => endedRun('r1', file)).toThrow('missing or not whole');
  expect(() => endedRun('r1', `${file}.none`)).toThrow('missing or not whole');
  expect(r.closed).toEqual([]);
});

it('a run that did not write down its session: where its panes should be is not known', async () => {
  const r = rex({ p: 's1' });
  expect((await cleanPanes(r as never, 'r1', [OVER, spawned('p')], null)).protected).toMatchObject([{ block_id: 'p', why: expect.stringContaining('did not write down in which session') }]);
  expect(r.closed).toEqual([]);
});

it('a pane that is moved right before it is closed stays, for Rex closes it only where it was', async () => {
  const panes: Record<string, string> = { p: 's1' };
  const r = rex(panes, () => void (panes.p = 's9'));
  expect(await cleanPanes(r as never, 'r1', [OVER, SESSION, spawned('p')], null)).toEqual({ closed: [], gone: [], protected: [{ block_id: 'p', why: 'it was moved to another session' }], failed: [] });
  expect(r.closed).toEqual([]);
});

it('a pane that another run borrows while Rex is asked where it is stays', async () => {
  const r = rex({ p: 's1' });
  const asked = { ...r, sessionOf: async () => (await new Promise((f) => setTimeout(f, 10)), other('r2', [started({ bindings: { me: 'p' } })]), 's1') };
  expect(await cleanPanes(asked as never, 'r1', [OVER, SESSION, spawned('p')], null)).toMatchObject({ closed: [], protected: [{ block_id: 'p' }] });
  expect(r.closed).toEqual([]);
});

it('without --yes it says the same of each, and closes nothing', async () => {
  other('r2', [started({ bindings: { me: 'borrowed' } })]);
  const r = rex({ mine: 's1', borrowed: 's1', moved: 's9' });
  const evs = [OVER, SESSION, ...['mine', 'missing', 'borrowed', 'moved'].map(spawned)];
  const dry = await cleanPanes(r as never, 'r1', evs, null, true);
  expect(r.closed).toEqual([]);
  const text = cleanText('r1', dry, true);
  expect(text).toMatch(/would close 1 pane\(s\), 1 gone, 2 protected, 0 failed; re-run with --yes[^\n]*\n {2}would close mine\n {2}gone missing\n {2}protected borrowed: .*\n {2}protected moved: /);
  expect(await cleanPanes(r as never, 'r1', evs, null)).toEqual(dry);
  expect(r.closed).toEqual(['mine']);
});

it('the command exits with 1 when one could not be closed, and refuses a run that goes on', () => {
  const repo = newRepo(path.join(tmp, 'repo'));
  updateRunsIndex((all) => void (all.r1 = { run_id: 'r1', repo, workflow: 'w', status: 'ended', started_at: at }));
  const file = runPathsOf(repo, 'r1').eventsFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (...evs: RunEvent[]) => fs.writeFileSync(file, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const clean = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', '..', 'src', 'cli', 'index.ts'), 'clean', '--run', 'r1', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, REX_BLOCK: '', REX_WF_REX_BIN: '/nonexistent/rex' } });
  write(started({ run_id: 'r1', repo }), SESSION, spawned('p'), OVER);
  for (const args of [['--yes'], []]) {
    const r = clean(...args);
    expect([r.status, r.stdout]).toEqual([1, expect.stringMatching(/1 failed[\s\S]* {2}failed p: /)]);
  }
  write(started({ run_id: 'r1', repo }), SESSION, spawned('p'));
  const r = clean('--yes');
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining('has not ended')]);
});
