/** Phase 4d: what a wait step may be, where it leads, what later steps read of it, and which signals its run takes. No Rex, no daemon. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunCore } from '../../src/engine/core.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { formatArrivals } from '../../src/engine/render.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { needsAttention } from '../../src/schema/attention.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { gitNeeds } from '../../src/schema/gitNeeds.ts';
import { MAX_SIGNAL_ID, isoTime, signalCommand, signalIdProblem, waitDeadline } from '../../src/schema/signal.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowNodeSchema, WorkflowSchema, nodePorts } from '../../src/schema/workflow.ts';

const wait = (id: string, o: object = {}) => ({ id, type: 'wait', signal: `${id}.done`, ...o });
const sh = (id: string, cmd = 'true', o: object = {}) => ({ id, type: 'shell', cmd, ...o });
const flow = (nodes: object[], edges: [string, string, object?][]) => ({
  version: 1, name: 'w', nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges: edges.map(([from, to, e]) => ({ from, to, ...e })),
});
const DATA = { build: { type: 'string' }, ms: { type: 'number' }, green: { type: 'boolean' }, by: { type: 'node_ref', of: ['prep'] } };
/** prep → w (its data) → use → done; w.timeout → late → done. */
const FLOW = (o: object = {}, use = 'echo "$WF_DATA_W_BUILD {{nodes.w.data.ms}}"') =>
  flow([sh('prep'), wait('w', { data_schema: DATA, ...o }), sh('use', use), sh('late')], [['start.out', 'prep'], ['prep.ok', 'w'], ['w.received', 'use'], ['w.timeout', 'late'], ['use.ok', 'done'], ['late.ok', 'done']]);
const codes = (wf: object) => validateWorkflow(wf).diagnostics.filter((d) => d.code !== 'no_landing').map((d) => `${d.level} ${d.code}`);

describe('what a wait step may be', () => {
  it('its signal, its time limit and its data; nothing else', () => {
    expect(WorkflowNodeSchema.parse(wait('w'))).toEqual({ id: 'w', type: 'wait', signal: 'w.done', timeout_sec: 0 });
    const ok = (o: object) => WorkflowNodeSchema.safeParse(wait('w', o)).success;
    for (const signal of ['a', '9', 'ci:build-1_x.y', 'a'.repeat(64)]) expect(ok({ signal }), signal).toBe(true);
    for (const signal of ['', ' a', '-a', '.a', 'a b', 'a\n', 'é', 'a'.repeat(65), undefined, 7]) expect(ok({ signal }), String(signal)).toBe(false);
    for (const timeout_sec of [0, 1, 3_000_000]) expect(ok({ timeout_sec })).toBe(true);
    for (const timeout_sec of [-1, 1.5, '3']) expect(ok({ timeout_sec })).toBe(false);
    expect(ok({ data_schema: DATA })).toBe(true);
    for (const data_schema of [{ A: { type: 'string' } }, { a: { type: 'date' } }, JSON.parse('{"__proto__":{"type":"string"}}')]) expect(ok({ data_schema })).toBe(false);
    expect(ok({ cmd: 'x' })).toBe(false);
  });

  it('leaves on received, and on timeout off the way', () => {
    expect(nodePorts(WorkflowNodeSchema.parse(wait('w')))).toEqual({ main: ['received'], optional: ['timeout'] });
  });

  it('a timeout line without a time limit is pointed out; with one, or without the line, nothing is', () => {
    expect(codes(FLOW())).toEqual(['warning wait_timeout_unused']);
    expect(codes(FLOW({ timeout_sec: 5 }))).toEqual([]);
    expect(codes(flow([wait('w', { timeout_sec: 5 })], [['start.out', 'w'], ['w.received', 'done']])).filter((c) => c.startsWith('error'))).toEqual([]);
    expect(codes(flow([wait('w')], [['start.out', 'w'], ['w.received', 'done']]))).toEqual([]);
    expect(codes(flow([wait('w')], [['start.out', 'w'], ['w.done', 'done']])).some((c) => c.startsWith('error'))).toBe(true); // no such port
    expect(codes(flow([wait('w')], [['start.out', 'w'], ['w.timeout', 'done']])).some((c) => c.startsWith('error'))).toBe(true); // received leads nowhere
  });

  it('what others read of its data is checked as that of an agent or a command', () => {
    const with_ = (use: string, o: object = {}) => codes(FLOW({ timeout_sec: 5, ...o }, use));
    expect(with_('echo {{nodes.w.data.build}} $WF_DATA_W_MS')).toEqual([]);
    expect(with_('echo {{nodes.w.data.nope}}')).toEqual(['warning template_data_key']);
    expect(with_('echo $WF_DATA_W_NOPE').some((c) => c.startsWith('error'))).toBe(true);
    expect(with_('echo $WF_DATA_W_ANY {{nodes.w.data.any}}', { data_schema: undefined })).toEqual([]); // it takes any key then
    expect(with_('echo hi', { data_schema: { by: { type: 'node_ref', of: ['nobody'] } } }).some((c) => c.startsWith('error'))).toBe(true);
  });

  it('two names that make the same variable are found between a wait and a command', () => {
    const wf = flow(
      [wait('a', { data_schema: { b_c: { type: 'string' } } }), sh('a_b', 'true', { result_mode: 'json', data_schema: { c: { type: 'string' } } }), sh('use', 'echo $WF_DATA_A_B_C')],
      [['start.out', 'a'], ['a.received', 'a_b'], ['a_b.ok', 'use'], ['use.ok', 'done']],
    );
    const hit = validateWorkflow(wf).diagnostics.find((d) => d.message.includes('WF_DATA_A_B_C'))!;
    expect(hit).toMatchObject({ level: 'error' });
    expect(hit.message).toMatch(/a\.b_c/);
    expect(hit.message).toMatch(/a_b\.c/);
  });

  it('needs no Git repository, and is no gate before a landing', () => {
    expect(gitNeeds(WorkflowSchema.parse(flow([wait('w')], [['start.out', 'w'], ['w.received', 'done']])))).toEqual([]);
    const land = (n: object, out: string) => codes(flow([n, sh('l', 'git merge x', { role: 'land', cwd: 'repo' })], [['start.out', 'g'], [`g.${out}`, 'l'], ['l.ok', 'done']]));
    const missing = land(wait('g'), 'received').filter((c) => c.startsWith('error'));
    expect(missing.length).toBeGreaterThan(0);
    expect(land({ id: 'g', type: 'gate' }, 'approved')).not.toEqual(expect.arrayContaining(missing));
  });
});

describe('what the sender and the step agree on', () => {
  it('an id is one word of a bounded length', () => {
    for (const id of ['a', 'build/1234:x', 'é', 'x'.repeat(MAX_SIGNAL_ID)]) expect(signalIdProblem(id), id).toBeNull();
    for (const id of ['', ' ', 'a b', 'a\tb', 'a\0', 'a\n', 'a\u200b', 'x'.repeat(MAX_SIGNAL_ID + 1), 7, null, undefined]) expect(signalIdProblem(id), JSON.stringify(id)).toBeTruthy();
  });
  it('the deadline comes from when the step began, and a far one does not break a snapshot', () => {
    expect(waitDeadline({ timeout_sec: 0 }, '2026-01-01T00:00:00.000Z')).toBeNull();
    expect(isoTime(waitDeadline({ timeout_sec: 90 }, '2026-01-01T00:00:00.000Z'))).toBe('2026-01-01T00:01:30.000Z');
    expect(isoTime(waitDeadline({ timeout_sec: Number.MAX_SAFE_INTEGER }, '2026-01-01T00:00:00.000Z'))).toBeNull();
  });
  it('the command to copy names the iteration and every field', () => {
    expect(signalCommand('r1', WorkflowNodeSchema.parse(wait('w', { data_schema: DATA })) as never, 3)).toBe('rex-wf signal --run r1 --node w --iter 3 --signal-id w-3 --data build=<string> --data ms=<number> --data green=<boolean> --data by=<step>');
  });
});

// -----------------------------------------------------------------------------------------------
// A run
// -----------------------------------------------------------------------------------------------

let tmp = '';
const saved = process.env.REX_WF_STATE_DIR;
const hosts: RunHost[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-wait-')));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const h of hosts.splice(0)) await gone(h);
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running = (h: RunHost) => (h as unknown as { running: boolean }).running;
/** The engine is no more: nothing of it acts, or writes, after this. */
async function gone(h: RunHost) {
  h.dispose();
  while (running(h)) await sleep(5);
}
const panes: string[] = [];
const rex = new Proxy(
  { server: null, createSession: async () => ({ session_id: 's', block_ids: ['c'], window_id: 'w' }), sessionExists: async () => true, blockExists: async () => true, newWindow: async () => (panes.push('pane'), { block_ids: ['b'], window_id: 'w' }), process: async () => ({ foreground: null }), programStatus: async () => [] } as Record<string | symbol, unknown>,
  { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) },
) as unknown as RexClient;

async function start(wf: object, runId = 'r1') {
  const repo = fs.mkdtempSync(path.join(tmp, 'plain-')); // no Git repository: a wait needs none
  await createRun({ repo, workspaceKind: 'non-git', runId, workflow: WorkflowSchema.parse(wf), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp });
  const open = () => {
    const h = RunHost.open(repo, runId, { rex });
    hosts.push(h);
    return h;
  };
  return { repo, open, h: open() };
}
async function until(h: RunHost, what: string, pred: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !pred() || running(h); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(h.snapshot().nodes)}`);
    if (!running(h)) void h.kick();
    await sleep(10);
  }
}
const waits = (h: RunHost, iter = 1, id = 'w') => until(h, `${id} to wait in iteration ${iter}`, () => h.core.node(id).phase === 'active' && h.core.node(id).iter === iter);
const over = (h: RunHost) => until(h, 'the end', () => !!h.core.state.ended);
const log = (h: RunHost): RunEvent[] => readEvents(h.paths.eventsFile);
const ends = (h: RunHost, id: string) => log(h).filter((e) => e.t === 'node_completed' && e.node === id) as Extract<RunEvent, { t: 'node_completed' }>[];
const begun = (h: RunHost, id: string) => log(h).filter((e) => e.t === 'node_activated' && e.node === id).length;
const view = (h: RunHost, id = 'w') => h.snapshot().nodes.find((n) => n.id === id)!;
const shellLog = (h: RunHost, id: string) => fs.readFileSync(path.join(h.paths.iterDir(id, 1), 'shell.log'), 'utf8');
const GOOD = { build: 'b-7', ms: '12.5', green: 'true', by: 'prep' };
/** Fails the first time, and is content the second. */
const TWICE = 'test -e once || { touch once; exit 1; }';
/** w loops back to itself by way of `again`. */
const LOOP = flow([wait('w'), sh('again', TWICE)], [['start.out', 'w'], ['w.received', 'again'], ['again.fail', 'w', { loop: true, max_traversals: 3 }], ['again.ok', 'done']]);

describe('while it waits', () => {
  it('has no pane, does not stall the run, and calls for nobody', async () => {
    panes.length = 0;
    const { h } = await start(FLOW({ timeout_sec: 3600 }));
    await waits(h);
    for (let i = 0; i < 5; i++) await h.kick();
    const s = h.snapshot();
    expect(s.state).toBe('running');
    expect(s.holds).toEqual([]);
    const n = view(h);
    expect(n).toMatchObject({ status: 'waiting', detail: 'for signal w.done', manual_ports: ['received', 'timeout'], rerunnable: false, wait: { signal: 'w.done', command: expect.stringContaining('--run r1 --node w --iter 1 --signal-id w-1') } });
    expect(Date.parse(n.wait!.deadline!)).toBe(Date.parse(n.started_at!) + 3_600_000);
    expect(n.block_id ?? null).toBeNull();
    expect(needsAttention(n)).toBe(false);
    expect(panes).toEqual([]);
  });

  it('a signal brings its data and words to the steps after it', async () => {
    const { h } = await start(FLOW());
    await waits(h);
    expect(view(h).wait!.deadline).toBeNull();
    expect(h.signal('w', 1, 'sig-1', GOOD, '  all green ')).toEqual({ status: 'delivered', node: 'w', iter: 1, signal: 'w.done' });
    expect(formatArrivals(h.core, h.paths, [{ from: 'w', verdicts: ['received'], iter: 1 } as never])).toMatch(/signal: w\.done[\s\S]*all green/);
    await over(h);
    expect(shellLog(h, 'use')).toBe('b-7 12.5\n');
    expect(log(h).filter((e) => e.t === 'signal_received')).toMatchObject([{ node: 'w', iter: 1, signal_id: 'sig-1', data: GOOD, summary: 'all green' }]);
    expect(ends(h, 'w')).toMatchObject([{ iter: 1, status: 'ok', verdicts: ['received'], data: GOOD, summary: 'all green' }]);
    expect(view(h).wait).toBeUndefined();
  });

  it('a wait on another branch is given up when the run reaches its end', async () => {
    const { h } = await start(flow([wait('w'), sh('quick')], [['start.out', 'w'], ['start.out', 'quick'], ['w.received', 'done'], ['quick.ok', 'done']]));
    await over(h);
    expect(h.core.state.ended).toMatchObject({ outcome: 'completed' });
    expect(() => h.signal('w', 1, 's')).toThrow('has ended');
  });
});

describe('which signals count', () => {
  it('the same one again changes nothing, also for the next engine and after the end', async () => {
    const { h, open } = await start(FLOW());
    await waits(h);
    h.signal('w', 1, 'sig-1', GOOD);
    expect(h.signal('w', 1, 'sig-1', GOOD).status).toBe('duplicate');
    expect(h.signal('w', 1, 'sig-1', { ms: 'other' }).status).toBe('duplicate');
    await over(h);
    await gone(h);
    const next = open();
    expect(next.signal('w', 1, 'sig-1').status).toBe('duplicate');
    expect([ends(next, 'w').length, begun(next, 'use'), log(next).filter((e) => e.t === 'signal_received').length]).toEqual([1, 1, 1]);
  });

  it('an id counts once: not for another iteration, not for another step, also after a restart', async () => {
    const { h, open } = await start(flow([wait('w'), wait('v'), sh('again', TWICE)], [['start.out', 'w'], ['w.received', 'again'], ['again.fail', 'w', { loop: true, max_traversals: 3 }], ['again.ok', 'v'], ['v.received', 'done']]));
    await waits(h);
    h.signal('w', 1, 'sig-1');
    await waits(h, 2);
    await gone(h);
    const g = open();
    expect(() => g.signal('w', 2, 'sig-1')).toThrow('"sig-1" was already used for w iteration 1');
    expect(() => g.signal('w', 1, 'sig-new')).toThrow(/iteration 1 of w already received its signal; it waits in iteration 2 now/);
    expect(() => g.signal('w', 3, 'sig-new')).toThrow('has not reached iteration 3');
    expect(ends(g, 'w')).toHaveLength(1);
    expect(g.signal('w', 2, 'sig-new').status).toBe('delivered'); // what was refused did not use up its id
    await waits(g, 1, 'v');
    expect(() => g.signal('v', 1, 'sig-new')).toThrow('already used for w iteration 2');
    g.signal('v', 1, 'sig-3');
    await over(g);
  });

  it('one for a step that does not wait is refused, and not kept for later', async () => {
    const { h } = await start(flow([sh('prep', 'sleep 0.3'), wait('w')], [['start.out', 'prep'], ['prep.ok', 'w'], ['w.received', 'done']]));
    await until(h, 'prep to run', () => h.core.node('prep').phase === 'active');
    expect(() => h.signal('w', 1, 'early')).toThrow('has not been reached yet');
    expect(() => h.signal('nobody', 1, 's')).toThrow('no step "nobody"');
    expect(() => h.signal('prep', 1, 's')).toThrow('only a wait step takes a signal');
    await waits(h);
    for (let i = 0; i < 3; i++) await h.kick();
    expect(view(h).status).toBe('waiting');
    for (const iter of [0, -1, 1.5, NaN]) expect(() => h.signal('w', iter, 's')).toThrow('positive integer');
    for (const id of ['', 'a b', 'x\0']) expect(() => h.signal('w', 1, id)).toThrow('signal id');
    expect(log(h).filter((e) => e.t === 'signal_received')).toEqual([]);
  });

  it('bad data is refused and the step still waits', async () => {
    const { h } = await start(FLOW());
    await waits(h);
    const bad: [object, string][] = [
      [{ ms: 'fast' }, 'ms'], [{ green: 'yes' }, 'green'], [{ by: 'late' }, 'by'], [{ more: '1' }, 'more'], [{ BAD: '1' }, 'BAD'], [JSON.parse('{"__proto__":"x"}'), '__proto__'], [{ ms: 7 }, 'ms'], [{ build: 'a\0' }, 'NUL'], [[], 'must be an object'],
    ];
    for (const [data, says] of bad) expect(() => h.signal('w', 1, 'sig-1', data), JSON.stringify(data)).toThrow(says);
    expect(view(h).status).toBe('waiting');
    expect(h.signal('w', 1, 'sig-1', GOOD).status).toBe('delivered');
    await over(h);
  });

  it('a field that the signal leaves out is no error', async () => {
    const { h } = await start(FLOW({}, 'echo "[$WF_DATA_W_BUILD]"'));
    await waits(h);
    expect(h.signal('w', 1, 'sig-1', { ms: '1' }).status).toBe('delivered');
    await over(h);
    expect(shellLog(h, 'use')).toBe('[]\n');
  });

  it('without fields of its own it takes any key', async () => {
    const { h } = await start(FLOW({ data_schema: undefined }, 'echo "$WF_DATA_W_ANYTHING"'));
    await waits(h);
    h.signal('w', 1, 's', { anything: 'goes' });
    await over(h);
    expect(shellLog(h, 'use')).toBe('goes\n');
  });
});

describe('its time limit', () => {
  it('leaves on timeout without being asked, says so, and refuses what comes later', async () => {
    const { h } = await start(FLOW({ timeout_sec: 1 }));
    await waits(h);
    // Only its own timer: nothing here kicks the run.
    for (const end = Date.now() + 5000; !h.core.state.ended && Date.now() < end; ) await sleep(20);
    expect(h.core.state.ended).toMatchObject({ outcome: 'completed' });
    expect(ends(h, 'w')).toMatchObject([{ verdicts: ['timeout'], data: {}, summary: 'timed out after 1s' }]);
    expect([begun(h, 'late'), begun(h, 'use')]).toEqual([1, 0]);
    const said = formatArrivals(h.core, h.paths, [{ from: 'w', verdicts: ['timeout'], iter: 1 } as never]);
    expect(said).toContain('signal: w.done');
    expect(said).not.toContain('summary');
    expect(() => h.signal('w', 1, 'late')).toThrow('has ended');
  });

  it('a signal that comes after the deadline is refused, though no timer went off', async () => {
    const { h } = await start(FLOW({ timeout_sec: 60 }));
    await waits(h);
    const began = Date.parse(h.core.node('w').history.at(-1)!.activatedAt);
    vi.useFakeTimers({ toFake: ['Date'], now: began + 60_000 });
    expect(() => h.signal('w', 1, 'late', GOOD)).toThrow(/iteration 1 of w timed out at .*signal "late" was refused/);
    vi.useRealTimers();
    await over(h);
    expect(ends(h, 'w').map((e) => e.verdicts)).toEqual([['timeout']]);
    expect(log(h).some((e) => e.t === 'signal_received')).toBe(false);
  });

  it('one just before it counts', async () => {
    const { h } = await start(FLOW({ timeout_sec: 60 }));
    await waits(h);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(h.core.node('w').history.at(-1)!.activatedAt) + 59_999 });
    expect(h.signal('w', 1, 'in-time', GOOD).status).toBe('delivered');
  });

  it('that passed while no engine ran: the next one ends the wait before it takes a signal', async () => {
    const { h, open } = await start(FLOW({ timeout_sec: 1 }));
    await waits(h);
    await gone(h);
    await sleep(1100);
    expect(ends(h, 'w')).toEqual([]);
    const next = open();
    expect(() => next.signal('w', 1, 'late', GOOD)).toThrow('timed out at');
    await over(next);
    expect([begun(next, 'late'), begun(next, 'use')]).toEqual([1, 0]);
  });

  it('of many weeks sets a timer that Node can hold, and goes off when it is due', async () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const { h } = await start(FLOW({ timeout_sec: 90 * 86_400 }));
    await waits(h);
    await h.kick();
    const long = set.mock.calls.map((c) => Number(c[1])).filter((ms) => ms > 60_000);
    expect(long.length).toBeGreaterThan(0);
    expect(Math.max(...long)).toBe(2_000_000_000);
    expect(view(h).status).toBe('waiting');
  });
});

describe('an engine that dies', () => {
  it('while it waits: the next one waits on, by the same deadline', async () => {
    const { h, open } = await start(FLOW({ timeout_sec: 3600 }));
    await waits(h);
    const { deadline } = view(h).wait!;
    await gone(h);
    const next = open();
    await waits(next);
    expect([view(next).wait!.deadline, begun(next, 'w')]).toEqual([deadline, 1]);
    next.signal('w', 1, 'sig-1', GOOD);
    await over(next);
  });

  it('right after a signal was on disk: it still counts, once, even past the deadline', async () => {
    const { h, open } = await start(FLOW({ timeout_sec: 1 }));
    await waits(h);
    h.signal('w', 1, 'sig-1', GOOD, 'built');
    await gone(h);
    const lines = fs.readFileSync(h.paths.eventsFile, 'utf8').split('\n').filter(Boolean);
    const at = lines.findIndex((l) => l.includes('"signal_received"'));
    // The next line was on its way to the disk.
    fs.writeFileSync(h.paths.eventsFile, `${lines.slice(0, at + 1).join('\n')}\n${lines[at + 1]!.slice(0, 20)}`);
    await sleep(1100);
    const next = open();
    expect(next.signal('w', 1, 'sig-1', GOOD).status).toBe('duplicate');
    await over(next);
    expect(ends(next, 'w')).toMatchObject([{ verdicts: ['received'], data: GOOD, summary: 'built' }]);
    expect([begun(next, 'use'), begun(next, 'late')]).toEqual([1, 0]);
  });

  it('a replay of the log knows every signal', async () => {
    const { h } = await start(LOOP);
    await waits(h);
    h.signal('w', 1, 'sig-1', { a: '1' });
    await waits(h, 2);
    h.signal('w', 2, 'sig-2');
    await over(h);
    const core = new RunCore(h.wf);
    for (const e of log(h)) core.apply(e);
    expect([...core.state.signals]).toEqual([['sig-1', { node: 'w', iter: 1, data: { a: '1' }, summary: null }], ['sig-2', { node: 'w', iter: 2, data: {}, summary: null }]]);
  });
});

describe('by hand', () => {
  it('it can be completed on either way; a signal after that is refused', async () => {
    for (const port of ['received', 'timeout']) {
      const { h } = await start(FLOW(), port);
      await waits(h);
      await expect(h.recover('w', 'complete', { port: 'done' })).rejects.toThrow(/received, timeout/);
      await h.recover('w', 'complete', { port });
      expect(() => h.signal('w', 1, 's')).toThrow(/completed by hand|has ended/);
      await over(h);
      expect([begun(h, 'use'), begun(h, 'late')]).toEqual(port === 'received' ? [1, 0] : [0, 1]);
    }
  });

  it('there is nothing to restart, rebind or retry while it waits', async () => {
    const { h } = await start(FLOW());
    await waits(h);
    await expect(h.recover('w', 'retry', {})).rejects.toThrow('there is nothing to retry');
    await expect(h.recover('w', 'restart', {})).rejects.toThrow('restart does not apply to wait nodes');
    await expect(h.recover('w', 'rebind', { block_id: 'b' })).rejects.toThrow();
    expect([view(h).status, begun(h, 'w')]).toEqual(['waiting', 1]);
  });

  it('one that timed out into nothing can wait again, for a new signal', async () => {
    const { h } = await start(flow([wait('w', { timeout_sec: 1 })], [['start.out', 'w'], ['w.received', 'done']]));
    await until(h, 'it to time out', () => h.core.node('w').phase === 'done');
    expect(view(h)).toMatchObject({ status: 'timeout', rerunnable: true });
    await h.recover('w', 'retry', {});
    await waits(h, 2);
    expect(() => h.signal('w', 1, 's')).toThrow('timed out at');
    h.signal('w', 2, 's');
    await over(h);
  });
});
