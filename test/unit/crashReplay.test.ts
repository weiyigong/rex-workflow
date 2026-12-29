/** The engine may die between any two writes. What a decision means is either all there afterwards, once, or nothing of it is. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunHost } from '../../src/engine/reconciler.ts';
import { readRunsIndex, updateRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { events, fakeRex, newRun, pending, until } from './helpers/engine.ts';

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
async function atGate() {
  const dir = path.join(tmp, `c${++n}`);
  const { repo, host } = await newRun(dir, `cut-${n}`, WF);
  await until(host, 'the gate', () => pending(host, 'gate'));
  const reopen = () => RunHost.open(repo, `cut-${n}`, { rex: fakeRex });
  return { host, file: host.paths.eventsFile, reopen, ran: () => (fs.existsSync(path.join(dir, 'ran')) ? fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split('\n').length : 0) };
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
