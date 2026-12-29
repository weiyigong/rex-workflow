/** `rex-wf clean --yes`: what it closes, what it leaves, and that it says which. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanPanes, cleanText, paneClaims } from '../../src/cli/runQueries.ts';
import { RexError } from '../../src/engine/rexClient.ts';
import { runPathsOf, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunEvent } from '../../src/schema/events.ts';

const at = '2026-01-01T00:00:00.000Z';
const ev = (e: object) => ({ at, ...e }) as RunEvent;
const spawned = (block_id: string) => ev({ t: 'spawn_done', node: 'coder', iter: 1, block_id });
const SESSION = ev({ t: 'rex_session', session_id: 's1', canvas_block: 'canvas-1' });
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
  return { closed, blockExists: async (b: string) => b in panes, sessionOf: async (b: string) => panes[b] ?? null, closeBlock: async (b: string) => (close(b), void closed.push(b)) };
}
const started = (over: object) => ev({ t: 'run_started', run_id: 'r2', repo: tmp, bindings: {}, ...over });

it('tells closed, gone, protected and failed apart', async () => {
  other('r2', [started({ bindings: { me: 'borrowed' } })]);
  const r = rex({ mine: 's1', borrowed: 's1', stuck: 's1', moved: 's9', self: 's1' }, (b) => {
    if (b === 'stuck') throw new Error('permission denied');
  });
  const report = await cleanPanes(r as never, 'r1', [SESSION, ...['mine', 'missing', 'borrowed', 'stuck', 'moved', 'self'].map(spawned)], 'self');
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
  const report = await cleanPanes(r as never, 'r1', [SESSION, spawned('p')], null);
  expect([report.protected.length, r.closed.length]).toEqual(kept ? [1, 0] : [0, 1]);
});

it('a run that has ended claims nothing, and one whose log cannot be read claims everything', async () => {
  other('r2', [started({ bindings: { me: 'p' } })], 'ended');
  expect(paneClaims('r1')).toEqual({ claims: new Map(), unknown: null });
  other('r3', '{broken\n{}\n');
  const report = await cleanPanes(rex({ p: 's1' }) as never, 'r1', [SESSION, spawned('p')], null);
  expect(report.protected).toMatchObject([{ block_id: 'p', why: expect.stringContaining('log of the active run r3 cannot be read') }]);
});

it('a pane that another run borrows while others are closed is left alone', async () => {
  const r = rex({ a: 's1', b: 's1' }, (b) => b === 'a' && other('r2', [started({ bindings: { me: 'b' } })]));
  expect(await cleanPanes(r as never, 'r1', [SESSION, spawned('a'), spawned('b')], null)).toMatchObject({ closed: ['a'], protected: [{ block_id: 'b' }] });
});

it('one that closes by itself just then is gone, and a Rex that does not answer is a failure', async () => {
  const gone = rex({ p: 's1' }, () => { throw new RexError(['block', 'close', 'p'], 'no such block: p'); });
  const quiet = { ...rex({ p: 's1' }), blockExists: async () => { throw new Error('no server'); } };
  expect(await cleanPanes(gone as never, 'r1', [SESSION, spawned('p')], null)).toEqual({ closed: [], gone: ['p'], protected: [], failed: [] });
  expect(await cleanPanes(quiet as never, 'r1', [SESSION, spawned('p')], null)).toMatchObject({ closed: [], gone: [], failed: [{ block_id: 'p', why: expect.stringContaining('no server') }] });
});
