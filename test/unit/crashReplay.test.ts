/** The engine may die between any two writes. What a decision means is either all there afterwards, once, or nothing of it is. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Arrival } from '../../src/schema/events.ts';
import { EventLog, LogUncertain, readEvents } from '../../src/engine/eventLog.ts';
import { RunHost } from '../../src/engine/reconciler.ts';
import { formatArrivals, render } from '../../src/engine/render.ts';
import { readRunsIndex, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { PROTOCOL_VERSION } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { asked, events, fakeRex, git, newRun, pending, until, yes } from './helpers/engine.ts';

let tmp = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-cut-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const WF = {
  version: 1, name: 'cut',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'gate', type: 'gate', choices: [{ id: 'go', label: 'Go on', note: 'optional' }, { id: 'no', label: 'No' }] },
    { id: 'next', type: 'shell', cwd: 'repo', cmd: 'echo ran >> ../ran' },
    { id: 'done', type: 'end' }, { id: 'dropped', type: 'end', outcome: 'stopped' },
  ],
  edges: [{ from: 'start.out', to: 'gate' }, { from: 'gate.go', to: 'next' }, { from: 'gate.no', to: 'dropped' }, { from: 'next.ok', to: 'done' }],
};

let n = 0;
/** Opened, and stopped before it does anything by itself: a step that it started would go on without it. */
const still = (h: RunHost): RunHost => (vi.spyOn(h, 'kick').mockResolvedValue(undefined as never), h);
async function atGate(wf: object = WF) {
  const dir = path.join(tmp, `c${++n}`);
  const { repo, host } = await newRun(dir, `cut-${n}`, wf);
  await until(host, 'the gate', () => pending(host, 'gate'));
  const reopen = () => RunHost.open(repo, `cut-${n}`, { rex: fakeRex });
  return { dir, repo, host, file: host.paths.eventsFile, reopen, ran: () => (fs.existsSync(path.join(dir, 'ran')) ? fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split('\n').length : 0) };
}
const write = (file: string, evs: RunEvent[]) => fs.writeFileSync(file, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
const add = (file: string, ...evs: object[]) => write(file, [...readEvents(file), ...evs.map((e) => ({ at: '2026-01-01T00:00:00.000Z', ...e }) as RunEvent)]);
/** As the versions before 0.3.2 wrote it. */
const old = { t: 'gate_decided', node: 'gate', iter: 1, choice: 'go', note: 'my note', approved_sha: null, confirmed: false };
const oldDone = (generation: number) => ({ t: 'node_completed', node: 'gate', iter: 1, generation, status: 'ok', verdicts: ['go'], data: {}, summary: 'my note' });
const starts = (h: RunHost) => events(h).filter((e) => e.t === 'node_activated' && e.node === 'next').length;
/** It ends, and everything after the gate happened once. */
async function once(h: RunHost, ran: () => number) {
  await until(h, 'the end', () => h.ended);
  expect([h.core.state.ended?.outcome, starts(h), ran()]).toEqual(['completed', 1, 1]);
  expect(h.core.state.gateDecisions).toHaveLength(1);
}

describe('a decision', () => {
  it('that was not written did not happen: the gate still waits', async () => {
    const { host, reopen, ran } = await atGate();
    host.dispose();
    const h = reopen();
    expect([pending(h, 'gate'), starts(h)]).toEqual([true, 0]);
    expect(await h.gateDecide('gate', 1, 'go', 'my note')).toEqual({ ok: true });
    await once(h, ran);
  });

  it('that could not be written did not happen either, now or after a restart', async () => {
    const { host, file, reopen, ran } = await atGate();
    const before = fs.readFileSync(file, 'utf8');
    const real = fs.writeSync;
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: never, ...rest: never[]) => {
      if (Buffer.isBuffer(data) && (data as Buffer).includes('gate_decided')) {
        (real as Function)(fd, (data as Buffer).subarray(0, 20)); // half of it, then the disk is full
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return (real as Function)(fd, data, ...rest);
    }) as never);
    try {
      await expect(host.gateDecide('gate', 1, 'go', null)).rejects.toThrow('ENOSPC');
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect([pending(host, 'gate'), host.core.state.gateDecisions]).toEqual([true, []]);
    host.dispose();
    const h = reopen();
    expect(pending(h, 'gate')).toBe(true);
    await h.gateDecide('gate', 1, 'go', null);
    await once(h, ran);
  });

  it('is one record with all that follows from it, and the engine may die right after', async () => {
    const { host, file, reopen, ran } = await atGate();
    const kick = vi.spyOn(host, 'kick').mockResolvedValue(undefined as never);
    const count = events(host).length;
    await host.gateDecide('gate', 1, 'go', 'my note');
    kick.mockRestore();
    host.dispose();
    const added = readEvents(file).slice(count);
    expect(added).toMatchObject([{ t: 'gate_decided', choice: 'go', overrides: [], feedback: { source: 'gate: Go on', note: 'my note' }, completion: { verdicts: ['go'] } }]);
    const feedback = path.join(host.paths.iterDir('gate', 1), 'feedback.md');
    const text = fs.readFileSync(feedback, 'utf8');
    fs.rmSync(feedback); // it may have died before this one, too
    const h = reopen();
    expect(pending(h, 'gate')).toBe(false);
    expect(fs.readFileSync(feedback, 'utf8')).toBe(text);
    await once(h, ran);
  });

  it('is the same when it is read twice, or was written twice', async () => {
    const { host, file, reopen, ran } = await atGate();
    vi.spyOn(host, 'kick').mockResolvedValue(undefined as never);
    await host.gateDecide('gate', 1, 'go', null);
    host.dispose();
    const all = readEvents(file);
    write(file, [...all, all.at(-1)!]);
    reopen().dispose();
    const h = reopen();
    expect(h.core.state.gateDecisions).toHaveLength(1);
    await once(h, ran);
  });
});

describe('a log from before 0.3.2', () => {
  it('that ends right after the decision is completed before anybody sees the run', async () => {
    const { host, file, reopen, ran } = await atGate();
    host.dispose();
    add(file, old);
    const h = reopen();
    expect(h.snapshot().nodes.find((x) => x.id === 'gate')!.status).not.toBe('waiting on you');
    expect(events(h).filter((e) => e.t === 'node_completed' && e.node === 'gate')).toMatchObject([{ iter: 1, verdicts: ['go'], summary: 'my note' }]);
    await expect(h.gateDecide('gate', 1, 'no', null)).rejects.toThrow('not pending');
    h.dispose();
    const again = reopen(); // repaired once
    expect(events(again).filter((e) => e.t === 'node_completed' && e.node === 'gate')).toHaveLength(1);
    await once(again, ran);
  });

  it('with the whole pair goes on as it did', async () => {
    const { host, file, reopen, ran } = await atGate();
    const gen = host.core.node('gate').activeGen!;
    host.dispose();
    add(file, old, oldDone(gen));
    const before = readEvents(file).length;
    const h = reopen();
    expect(events(h)).toHaveLength(before);
    await once(h, ran);
  });

  it('that ends between the override and its decision has neither', async () => {
    const { host, file, reopen, ran } = await atGate();
    host.dispose();
    add(file, { t: 'override', kind: 'untested_ack', node: 'gate', sha: 'a'.repeat(40), note: 'x' });
    const h = reopen();
    expect([h.core.state.overrides, pending(h, 'gate')]).toEqual([[], true]);
    await h.gateDecide('gate', 1, 'go', null);
    expect(h.core.state.overrides).toEqual([]);
    await once(h, ran);
  });
});

describe('a run that has ended', () => {
  const ended = async () => {
    const t = await atGate();
    await t.host.gateDecide('gate', 1, 'go', 'my note');
    await until(t.host, 'the end', () => t.host.ended);
    await vi.waitFor(() => expect(readRunsIndex()[t.host.paths.runId]!.status).toBe('ended'));
    t.host.dispose();
    return t;
  };

  it('without its summary, and still active in runs.json, gets both', async () => {
    const { host, file, reopen, ran } = await ended();
    const { summaryFile, runId } = host.paths;
    const [summary, log] = [fs.readFileSync(summaryFile, 'utf8'), fs.readFileSync(file, 'utf8')];
    fs.rmSync(summaryFile);
    updateRunsIndex((all) => void (all[runId]!.status = 'active'));
    const h = reopen();
    expect(fs.readFileSync(summaryFile, 'utf8')).toBe(summary);
    expect(readRunsIndex()[runId]!.status).toBe('ended');
    expect(fs.readFileSync(file, 'utf8')).toBe(log);
    await once(h, ran);
  });

  it.each(['summary', 'index'])('and lacks only the %s gets that', async (what) => {
    const { host, reopen } = await ended();
    const { summaryFile, runId } = host.paths;
    if (what === 'summary') fs.rmSync(summaryFile);
    else updateRunsIndex((all) => void (all[runId]!.status = 'active'));
    reopen();
    expect([fs.existsSync(summaryFile), readRunsIndex()[runId]!.status]).toEqual([true, 'ended']);
  });
});

/** Lands what nobody tested, unless it goes round again. */
const LAND = {
  version: 1, name: 'land',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'integrate', type: 'shell', cwd: 'integration', cmd: 'echo v1 > f.txt && git add f.txt && git commit -qm feature' },
    { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'true' },
    { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Land' }, { id: 'no', label: 'Again', note: 'optional' }] },
    { id: 'land', type: 'shell', cwd: 'repo', role: 'land', cmd: 'git merge --ff-only "$WF_APPROVED_SHA"' },
    { id: 'done', type: 'end' }, { id: 'dropped', type: 'end', outcome: 'stopped' },
  ],
  edges: [
    { from: 'start.out', to: 'integrate' }, { from: 'integrate.ok', to: 'test' }, { from: 'test.ok', to: 'gate' }, { from: 'test.fail', to: 'dropped' },
    { from: 'gate.yes', to: 'land' }, { from: 'gate.no', to: 'test', loop: true, max_traversals: 3, on_exhausted: 'dropped' }, { from: 'land.ok', to: 'done' },
  ],
};
const guard = (h: RunHost, sha: string): string | null => (h as unknown as { untestedLanding(sha: string): string | null }).untestedLanding(sha);

describe('an override from before 0.3.2 whose decision was never written', () => {
  const head = (t: { repo: string; host: RunHost }) => git(t.repo, 'rev-parse', t.host.paths.integrationBranch);
  const ack = (sha: string) => ({ t: 'override', kind: 'untested_ack', node: 'gate', sha, note: 'x' });

  it('is not taken for one of the next decision, however often the log is read', async () => {
    const t = await atGate(LAND);
    const sha = head(t);
    t.host.dispose();
    add(t.file, ack(sha));
    const count = readEvents(t.file).length;
    let h = still(t.reopen());
    expect(h.core.state.eventCount).toBe(count); // it keeps its number: those after it are told by theirs
    const page = asked(await h.gateDecide('gate', 1, 'yes', null));
    expect([page.requires_ack, page.overrides]).toEqual([true, []]);
    const r = await h.gateDecide('gate', 1, 'no', 'once more');
    if (!r.ok) expect(await h.gateDecide('gate', 1, 'no', 'once more', yes(asked(r)))).toEqual({ ok: true });
    for (let i = 0; i < 2; i++) {
      h.dispose();
      h = i ? t.reopen() : still(t.reopen());
      expect([h.core.state.overrides, guard(h, sha)]).toEqual([[], expect.stringContaining('skipped')]);
    }
    await until(h, 'the gate again', () => pending(h, 'gate') && h.core.node('gate').iter === 2);
    expect(asked(await h.gateDecide('gate', 2, 'yes', null)).requires_ack).toBe(true);
    expect(guard(h, sha)).not.toBeNull();
  });

  const decided = (sha: string | null, over: object = {}) => ({ t: 'gate_decided', node: 'gate', iter: 1, choice: 'yes', note: null, approved_sha: sha, confirmed: true, ...over });
  it.each<[string, (sha: string) => object[], number]>([
    ['right before its own decision counts', (sha) => [ack(sha), decided(sha)], 1],
    ['before a decision of another iteration does not', (sha) => [ack(sha), decided(sha, { iter: 2 })], 0],
    ['before a decision about another commit does not', (sha) => [ack(sha), decided('b'.repeat(40))], 0],
    ['with something in between does not', (sha) => [ack(sha), { t: 'run_paused' }, decided(sha)], 0],
    ['before a decision that has overrides of its own does not', (sha) => [ack(sha), decided(sha, { overrides: [] })], 0],
  ])('%s', async (_what, of, counts) => {
    const t = await atGate(LAND);
    const sha = head(t);
    t.host.dispose();
    add(t.file, ...of(sha));
    const h = t.reopen();
    expect(h.core.state.overrides).toHaveLength(counts);
    h.dispose();
  });
});

describe('the feedback of a decision', () => {
  /** Decided, and the engine died before anything came of it. */
  async function decidedOnce() {
    const t = await atGate();
    await still(t.host).gateDecide('gate', 1, 'go', 'my note');
    t.host.dispose();
    const file = path.join(t.host.paths.iterDir('gate', 1), 'feedback.md');
    /** What the next step is given: in its prompt, and as `{{feedback}}` of a way back. */
    const passed = (h: RunHost) => {
      const arrivals: Arrival[] = [{ edge: 'gate.go->next', from: 'gate', iter: 1, port: 'go', verdicts: ['go'], loop: true }] as never;
      return [formatArrivals(h.core, h.paths, arrivals), render('{{feedback}}', { core: h.core, paths: h.paths, node: h.core.def('next'), iter: 1, arrivals })];
    };
    return { ...t, file, text: fs.readFileSync(file, 'utf8'), passed, open: () => still(t.reopen()) };
  }
  const outside = () => {
    const f = path.join(tmp, `outside-${n}`);
    fs.writeFileSync(f, 'OUTSIDE');
    return f;
  };

  it.each<[string, (f: string) => void]>([
    ['is not there', (f) => fs.rmSync(f)],
    ['says something else', (f) => fs.writeFileSync(f, '# gate: No\n\nan older note\n')],
    ['is a link out of the run', (f) => (fs.rmSync(f), fs.symlinkSync(outside(), f))],
    ['is a folder', (f) => (fs.rmSync(f), fs.mkdirSync(f))],
  ])('that %s is put right, and that is what is passed on', async (_what, spoil) => {
    const { file, text, passed, open } = await decidedOnce();
    spoil(file);
    const h = open();
    expect([fs.lstatSync(file).isFile(), fs.readFileSync(file, 'utf8')]).toEqual([true, text]);
    expect(passed(h)).toEqual([expect.stringContaining(`human note: ${file}`), file]);
    const out = path.join(tmp, `outside-${n}`);
    if (fs.existsSync(out)) expect(fs.readFileSync(out, 'utf8')).toBe('OUTSIDE');
    h.dispose();
  });

  it('that cannot be written is passed on in the words of the log', async () => {
    const { file, passed, open } = await decidedOnce();
    const dir = path.dirname(file);
    const away = path.join(tmp, `away-${n}`);
    fs.renameSync(dir, away);
    fs.symlinkSync(away, dir); // its whole folder leads out of the run
    fs.writeFileSync(path.join(away, 'feedback.md'), 'INJECTED');
    const h = open();
    expect(fs.readFileSync(path.join(away, 'feedback.md'), 'utf8')).toBe('INJECTED');
    for (const t of passed(h)) {
      expect(t).toContain('my note');
      expect(t).not.toContain('INJECTED');
      expect(t).not.toContain('feedback.md');
    }
    h.dispose();
  });

  it('that is swapped while the run goes on is not believed either', async () => {
    const { file, passed, open } = await decidedOnce();
    const h = open();
    fs.writeFileSync(file, 'INJECTED');
    for (const t of passed(h)) expect([t.includes('my note'), t.includes('INJECTED'), t.includes(file)]).toEqual([true, false, false]);
    h.dispose();
  });
});

describe('a run that an older engine would misread', () => {
  const frozen = (h: RunHost) => JSON.parse(fs.readFileSync(h.paths.frozenWorkflow, 'utf8'));

  it.each(['a new run', 'a run that an older engine began'])('%s says so before its first decision is written', async (which) => {
    const t = await atGate();
    if (which !== 'a new run') {
      t.host.dispose();
      add(t.file, { t: 'run_paused' }, { t: 'run_resumed' });
    }
    const h = which === 'a new run' ? t.host : t.reopen();
    WorkflowSchema.parse(frozen(h).workflow); // until then the older one can go on with it
    still(h);
    const real = (h as any).log.append.bind((h as any).log);
    let then: unknown;
    (h as any).log.append = (e: { t: string }) => {
      if (e.t === 'gate_decided') then = frozen(h).workflow.min_protocol;
      return real(e);
    };
    const mode = fs.statSync(h.paths.frozenWorkflow).mode;
    await h.gateDecide('gate', 1, 'go', null);
    expect([then, fs.statSync(h.paths.frozenWorkflow).mode]).toEqual([PROTOCOL_VERSION, mode]);
    h.dispose();
    // The schema of the versions before is as strict as this one: it knows no such key, so the run does not open there.
    expect(() => WorkflowSchema.parse(frozen(h).workflow)).toThrow('min_protocol');
    await once(t.reopen(), t.ran);
  });

  it('is not opened by this one either where it needs a newer one, and says which', async () => {
    const t = await atGate();
    t.host.dispose();
    const f = frozen(t.host);
    f.workflow.min_protocol = PROTOCOL_VERSION + 1;
    fs.writeFileSync(t.host.paths.frozenWorkflow, JSON.stringify(f));
    const before = fs.readFileSync(t.file, 'utf8');
    expect(() => t.reopen()).toThrow(new RegExp(`protocol ${PROTOCOL_VERSION + 1}.*${PROTOCOL_VERSION}`, 's'));
    expect(fs.readFileSync(t.file, 'utf8')).toBe(before);
  });

  it('gets no decision when it cannot say so', async () => {
    const { host, file } = await atGate();
    const before = fs.readFileSync(file, 'utf8');
    fs.renameSync(host.paths.frozenWorkflow, `${host.paths.frozenWorkflow}.away`);
    await expect(host.gateDecide('gate', 1, 'go', null)).rejects.toThrow('nothing was decided');
    expect([fs.readFileSync(file, 'utf8'), pending(host, 'gate')]).toEqual([before, true]);
    host.dispose();
  });
});

describe('a disk that fails', () => {
  const open = () => {
    const file = path.join(fs.mkdtempSync(path.join(tmp, 'log-')), 'events.jsonl');
    const log = EventLog.open(file);
    log.append({ t: 'run_paused' });
    return { file, log, before: fs.readFileSync(file, 'utf8') };
  };
  const fail = (code: string) => () => {
    throw Object.assign(new Error(`${code}: i/o error`), { code });
  };
  const kinds = (file: string) => readEvents(file).map((e) => e.t);

  it('takes nothing: that is an error, and not a loop without an end', () => {
    const { file, log, before } = open();
    const spy = vi.spyOn(fs, 'writeSync').mockReturnValue(0);
    expect(() => log.append({ t: 'run_resumed' })).toThrow('took nothing');
    spy.mockRestore();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    log.append({ t: 'run_resumed' });
    expect(kinds(file)).toEqual(['run_paused', 'run_resumed']);
    log.close();
  });

  it('cannot make sure of an event: it is taken back, and that is made sure of', () => {
    const { file, log, before } = open();
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fail('EIO'));
    expect(() => log.append({ t: 'run_resumed' })).toThrow(/^EIO/);
    expect(sync).toHaveBeenCalledTimes(2);
    sync.mockRestore();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    log.close();
  });

  it.each(['ftruncateSync', 'fsyncSync'] as const)('cannot take it back either (%s): nobody is told that it did not happen, and nothing is added until it is settled', (what) => {
    const { file, log, before } = open();
    const spies = [vi.spyOn(fs, 'fsyncSync').mockImplementation(fail('EIO')), ...(what === 'ftruncateSync' ? [vi.spyOn(fs, what).mockImplementation(fail('EIO'))] : [])];
    expect(() => log.append({ t: 'run_resumed' })).toThrow(LogUncertain);
    expect(() => log.append({ t: 'run_stopped' })).toThrow('it is not known whether this was recorded');
    for (const s of spies) s.mockRestore();
    log.append({ t: 'run_stopped' }); // the disk is well again
    expect(fs.readFileSync(file, 'utf8').startsWith(before)).toBe(true);
    expect(kinds(file)).toEqual(['run_paused', 'run_stopped']);
    log.close();
    EventLog.open(file).close();
    expect(kinds(file)).toEqual(['run_paused', 'run_stopped']);
  });

  it('is not well again before the engine dies: the next one reads what is there, all of it or nothing', () => {
    const { file, log } = open();
    const spies = [vi.spyOn(fs, 'fsyncSync').mockImplementation(fail('EIO')), vi.spyOn(fs, 'ftruncateSync').mockImplementation(fail('EIO'))];
    expect(() => log.append({ t: 'run_resumed' })).toThrow(LogUncertain);
    log.close();
    for (const s of spies) s.mockRestore();
    const next = EventLog.open(file);
    next.append({ t: 'run_stopped' });
    next.close();
    expect(kinds(file)).toEqual(['run_paused', 'run_resumed', 'run_stopped']);
  });

  it.each(['{"t":"run_res', '{"t":"run_res\n', '{"t":"run_res\n\n  \n', '\u0000\u0000\u0000\n', '{"t":"\u00e9'])('left %j as the last line: it is dropped before anything comes after it', (torn) => {
    const { file, log, before } = open();
    log.close();
    fs.appendFileSync(file, torn);
    expect(kinds(file)).toEqual(['run_paused']);
    const next = EventLog.open(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    next.append({ t: 'run_stopped' });
    next.close();
    expect(kinds(file)).toEqual(['run_paused', 'run_stopped']);
  });
});
