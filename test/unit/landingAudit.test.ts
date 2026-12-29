/** What a landing confirms: the page that the daemon issued, all of it, and only while nothing in it has changed. Without a diff there is nothing to confirm. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { replay } from '../../src/engine/core.ts';
import { RunHost } from '../../src/engine/reconciler.ts';
import type { NewEvent } from '../../src/schema/events.ts';
import { asked, events, fakeRex, git, newRun, pending, until, yes } from './helpers/engine.ts';

let tmp = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-audit-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const COMMIT = 'echo v1 > f.txt && git add f.txt && git commit -qm feature';
/** Waits for a file in the folder of the case, and ends with what is in it, or when that folder is gone. */
const waitFor = (name: string) => `while [ ! -f @DIR@/${name} ]; do [ -d @DIR@ ] || exit 9; sleep 0.05; done; exit "$(cat @DIR@/${name})"`;
const inDir = (dir: string, wf: object): object => JSON.parse(JSON.stringify(wf).replaceAll('@DIR@', dir));

interface Shape { commit?: string; test?: string; side?: object[]; sideEdges?: object[] }
/** The land gate, and beside it what goes on meanwhile. */
const flow = ({ commit = COMMIT, test = 'test -f a.txt', side = [], sideEdges = [] }: Shape = {}) => ({
  version: 1, name: 'audit',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'integrate', type: 'shell', cwd: 'integration', cmd: commit },
    { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: test },
    ...side,
    { id: 'land_gate', type: 'gate', show: ['integration_diff'], choices: [{ id: 'approved', label: 'Approve' }, { id: 'rejected', label: 'Reject' }, { id: 'again', label: 'Again' }] },
    { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: 'git merge --ff-only "$WF_APPROVED_SHA"' },
    { id: 'done', type: 'end' }, { id: 'dropped', type: 'end', outcome: 'stopped' },
  ],
  edges: [
    { from: 'start.out', to: 'integrate' }, { from: 'integrate.ok', to: 'test' }, { from: 'test.ok', to: 'land_gate' }, { from: 'test.fail', to: 'dropped' }, ...sideEdges,
    { from: 'land_gate.approved', to: 'land' }, { from: 'land_gate.rejected', to: 'dropped' }, { from: 'land_gate.again', to: 'integrate', loop: true, max_traversals: 2, on_exhausted: 'dropped' },
    { from: 'land.ok', to: 'done' },
  ],
});

let n = 0;
async function atGate(shape: Shape = {}) {
  const dir = path.join(tmp, `c${++n}`);
  const { repo, host } = await newRun(dir, `audit-${n}`, inDir(dir, flow(shape)));
  await until(host, 'the land gate', () => pending(host, 'land_gate'));
  return { dir, repo, host, head: git(repo, 'rev-parse', host.paths.integrationBranch), say: (name: string, code: number) => fs.writeFileSync(path.join(dir, name), String(code)) };
}
const ask = async (h: RunHost, note: string | null = null) => asked(await h.gateDecide('land_gate', 1, 'approved', note));
const approve = (h: RunHost, page: Parameters<typeof yes>[0], note: string | null = null, ack = false) => h.gateDecide('land_gate', 1, 'approved', note, yes(page, ack));
const decided = (h: RunHost) => events(h).filter((e) => e.t === 'gate_decided');

describe('the page to confirm', () => {
  it('has each fact as a value, and is the same page however often it is asked for', async () => {
    const { repo, host, head } = await atGate();
    const page = await ask(host);
    const base = git(repo, 'rev-parse', 'main');
    expect(page).toMatchObject({
      choice: 'approved', branch: 'main', base_sha: base, integration_sha: head, commit_count: 1, requires_ack: false, overrides: [],
      diff_status: { status: 'ok', base_sha: base, head_sha: head, empty: false },
      tests: { status: 'passed', outcomes: [{ node: 'test', status: 'passed' }] },
      routes: [{ to: 'land', kind: 'forward' }],
    });
    expect(page.audit_version).toMatch(/^[0-9a-f]{64}$/);
    expect((await ask(host)).audit_version).toBe(page.audit_version);
    expect((await ask(host, 'with a note')).audit_version).not.toBe(page.audit_version);
  });

  it('is needed: a commit alone, or another version, confirms nothing', async () => {
    const { host, head } = await atGate();
    const page = await ask(host);
    for (const consent of [{ confirm_sha: head, audit_version: null, ack_untested: null }, { ...yes(page), audit_version: 'f'.repeat(64) }, { ...yes(page), confirm_sha: 'f'.repeat(40) }]) {
      expect(asked(await host.gateDecide('land_gate', 1, 'approved', null, consent))).toMatchObject({ audit_version: page.audit_version, stale: expect.any(String) });
    }
    expect([decided(host), pending(host, 'land_gate')]).toEqual([[], true]);
    expect(await approve(host, page)).toEqual({ ok: true });
    expect(decided(host)).toMatchObject([{ approved_sha: head, audit_version: page.audit_version, confirmed: true }]);
  });

  it('of two clients that read it, the first decides, and the second is told', async () => {
    const { host } = await atGate();
    const [a, b] = await Promise.all([ask(host), ask(host)]);
    const [first, second] = await Promise.allSettled([approve(host, a), approve(host, b)]);
    expect(first).toEqual({ status: 'fulfilled', value: { ok: true } });
    expect(second).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('not pending') } });
    expect(decided(host)).toHaveLength(1);
  });

  it('for one note is no yes to another one', async () => {
    const { host } = await atGate();
    expect(asked(await approve(host, await ask(host), 'and something else')).stale).toContain('changed');
    expect(decided(host)).toEqual([]);
  });
});

describe('while it is read', () => {
  const side = (id: string, over: object = {}) => ({ side: [{ id, type: 'shell', cwd: 'repo', cmd: waitFor(id), ...over }, { id: 'after', type: 'shell', cwd: 'repo', cmd: 'true' }], sideEdges: [{ from: 'start.out', to: id }, { from: `${id}.ok`, to: 'after' }] });

  it('a step that has nothing to do with it may end', async () => {
    const { host, say } = await atGate(side('other'));
    const page = await ask(host);
    say('other', 0);
    await until(host, 'the other step', () => host.core.node('other').phase === 'done');
    expect((await ask(host)).audit_version).toBe(page.audit_version);
    expect(await approve(host, page)).toEqual({ ok: true });
  });

  const second = { side: [{ id: 'late', type: 'shell', cwd: 'integration', role: 'test', cmd: waitFor('late') }], sideEdges: [{ from: 'integrate.ok', to: 'late' }] };
  it('another test of the same commit passes: it is read again, with that in it', async () => {
    const { host, say, head } = await atGate(second);
    const page = await ask(host);
    say('late', 0);
    await until(host, 'the late test', () => host.core.node('late').phase === 'done');
    const fresh = asked(await approve(host, page));
    expect(fresh).toMatchObject({ integration_sha: head, stale: expect.stringContaining('changed since') });
    expect(fresh.tests.outcomes).toEqual(expect.arrayContaining([{ node: 'test', status: 'passed' }, { node: 'late', status: 'passed' }]));
    expect(decided(host)).toEqual([]);
    expect(await approve(host, fresh)).toEqual({ ok: true });
  });

  it('another test of the same commit fails: it does not land', async () => {
    const { host, say } = await atGate(second);
    const page = await ask(host);
    say('late', 1);
    await until(host, 'the late test', () => host.core.node('late').phase === 'done');
    await expect(approve(host, page)).rejects.toThrow('failed its tests');
    expect(decided(host)).toEqual([]);
  });

  it('somebody overrides something at the same commit: it is read again', async () => {
    const { host, head } = await atGate(side('broken'));
    const page = await ask(host);
    await host.recover('broken', 'complete', { port: 'ok' });
    const fresh = asked(await approve(host, page));
    expect(fresh).toMatchObject({ integration_sha: head, stale: expect.any(String), overrides: [expect.stringContaining('broken')] });
    expect(await approve(host, fresh)).toEqual({ ok: true });
  });

  it('an acknowledgment of untested code goes with the page that asked for it', async () => {
    const { host, say } = await atGate({ ...second, test: 'true' });
    const page = await ask(host);
    expect(page).toMatchObject({ requires_ack: true, tests: { status: 'skipped' } });
    expect(asked(await approve(host, page))).toMatchObject({ requires_ack: true, stale: null });
    say('late', 0);
    await until(host, 'the late test', () => host.core.node('late').phase === 'done');
    expect(asked(await approve(host, page, null, true)).stale).toContain('changed since');
    expect(host.core.state.overrides).toEqual([]);
  });

  it('the connection or the engine may go: an unchanged page still counts, a changed one does not', async () => {
    const { repo, host } = await atGate();
    const page = await ask(host);
    host.dispose();
    const again = RunHost.open(repo, host.paths.runId, { rex: fakeRex });
    expect((await ask(again)).audit_version).toBe(page.audit_version);
    (again as unknown as { emit(e: NewEvent): void }).emit({ t: 'override', kind: 'manual_complete', node: 'test', sha: null, note: 'x' } as NewEvent);
    again.dispose();
    const third = RunHost.open(repo, host.paths.runId, { rex: fakeRex });
    const fresh = asked(await approve(third, page));
    expect(fresh.stale).toBeTruthy();
    expect(await approve(third, fresh)).toEqual({ ok: true });
  });

  it('a loop of the gate is reset: that counts, also when it is back to what it was', async () => {
    const { host } = await atGate();
    const core = replay(host.wf, events(host));
    const at = '2026-01-01T00:00:00.000Z';
    const loop = core.graph.outEdges('land_gate').find((e) => e.loop)!.id;
    const count = () => core.consentGeneration('land_gate');
    const first = count();
    core.apply({ t: 'hold_cleared', at, id: 'none', action: 'clear' });
    expect(count()).toBe(first);
    core.state.traversals.set(loop, 1); // as a way around does
    core.apply({ t: 'hold_cleared', at, id: 'none', action: 'clear' });
    const used = count();
    core.apply({ t: 'loop_reset', at, edge: loop });
    expect(core.state.traversals.get(loop)).toBe(0);
    expect([used > first, count() > used]).toEqual([true, true]);
  });
});

describe('the diff that is reviewed', () => {
  /** Makes Git fail at every diff of a text file, and at nothing else. Returns how to put that right. */
  function breakGit(repo: string): () => void {
    const attributes = path.join(repo, '.git', 'info', 'attributes');
    fs.writeFileSync(attributes, '*.txt diff=broken\n');
    git(repo, 'config', 'diff.broken.textconv', 'false');
    return () => fs.rmSync(attributes);
  }
  const failing = async () => {
    const dir = path.join(tmp, `c${++n}`);
    const { repo, host } = await newRun(dir, `audit-${n}`, inDir(dir, flow({ test: waitFor('go') })));
    await until(host, 'the test', () => pending(host, 'test'));
    const mend = breakGit(repo);
    fs.writeFileSync(path.join(dir, 'go'), '0');
    await until(host, 'the land gate', () => pending(host, 'land_gate'));
    return { repo, host, mend };
  };

  it('blocks the landing when Git could not make it, says so, and leaves no diff of its own making', async () => {
    const { host } = await failing();
    const view = host.snapshot().nodes.find((x) => x.id === 'land_gate')!;
    expect(view.diff_status).toMatchObject({ status: 'failed', error: expect.stringMatching(/\S/) });
    expect(fs.existsSync(host.paths.integrationDiff)).toBe(false);
    expect(fs.readFileSync(path.join(host.paths.iterDir('land_gate', 1), 'gate.md'), 'utf8')).toContain('Integration diff: FAILED');
    await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow(/integration diff could not be generated \(.+\)\. \S/);
    await expect(host.gateDecide('land_gate', 1, 'approved', null, { confirm_sha: view.diff_status!.head_sha, audit_version: 'x', ack_untested: null })).rejects.toThrow('could not be generated');
    expect([pending(host, 'land_gate'), decided(host)]).toEqual([true, []]);
  });

  it('is made anew when Git can again, and is then to be read first', async () => {
    const { host, mend } = await failing();
    mend();
    await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow('is there now: review it');
    expect(fs.readFileSync(host.paths.integrationDiff, 'utf8')).toContain('+v1');
    const page = await ask(host);
    expect(page.diff_status).toMatchObject({ status: 'ok', empty: false });
    expect(await approve(host, page)).toEqual({ ok: true });
  });

  it.each(['rejected', 'again'])('leaves the choice "%s" as it is', async (choice) => {
    const { host } = await failing();
    const r = await host.gateDecide('land_gate', 1, choice, null);
    expect(r.ok || (await host.gateDecide('land_gate', 1, choice, null, yes(asked(r)))).ok).toBe(true);
    expect(decided(host)).toMatchObject([{ choice, approved_sha: null }]);
  });

  it('may be empty: that is told apart from none', async () => {
    const { host } = await atGate({ commit: 'git commit -q --allow-empty -m nothing' });
    const page = await ask(host);
    expect(page.diff_status).toMatchObject({ status: 'ok', empty: true });
    expect(fs.readFileSync(host.paths.integrationDiff, 'utf8')).toBe('');
    expect(await approve(host, page)).toEqual({ ok: true });
  });
});
