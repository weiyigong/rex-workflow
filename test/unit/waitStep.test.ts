/** Phase 4d: what a wait step may be, where it leads, what later steps read of it, and which signals its run takes. No Rex, no daemon. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSignalArgs } from '../../src/cli/signal.ts';
import { RunCore } from '../../src/engine/core.ts';
import { Daemon, type DaemonOptions } from '../../src/engine/daemon.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { type HostOptions, RunHost, createRun } from '../../src/engine/reconciler.ts';
import { formatArrivals } from '../../src/engine/render.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { readRunsIndex } from '../../src/engine/runsIndex.ts';
import { needsAttention } from '../../src/schema/attention.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import { gitNeeds } from '../../src/schema/gitNeeds.ts';
import { MAX_SIGNAL_ID, isoTime, signalCommand, signalFields, signalHelp, signalIdProblem, waitDeadline } from '../../src/schema/signal.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { WorkflowNodeSchema, WorkflowSchema, nodePorts } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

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

  it('of a producer that names no data the reading of a variable is not certain: said, with the exact names to use instead', () => {
    const any: [object, string][] = [[wait('a'), 'received'], [{ id: 'a', type: 'agent', agent: 'x', prompt: 'P' }, 'done'], [sh('a', 'true', { result_mode: 'json' }), 'ok']];
    const read = (first: object, port: string, second: object, cmd: string) =>
      validateWorkflow({ agents: { x: { provider: 'claude' } }, ...flow([first, second, sh('use', cmd)], [['start.out', 'a'], [`a.${port}`, 'a_b'], ['a_b.ok', 'use'], ['use.ok', 'done']]) }).diagnostics.filter((d) => d.code === 'data_env_collision');
    const told = sh('a_b', 'true', { result_mode: 'json', data_schema: { c: { type: 'string' } } });
    for (const [first, port] of any) for (const second of [told, sh('a_b', 'true', { result_mode: 'json' })]) {
      const hits = read(first, port, second, 'echo $WF_DATA_A_B_C $WF_DATA_A_B_C');
      expect(hits, JSON.stringify([first, second])).toMatchObject([{ level: 'warning', at: 'use' }]);
      expect(hits[0]!.message).toContain('{{nodes.a.data.b_c}} or {{nodes.a_b.data.c}}');
      expect(read(first, port, second, 'echo $WF_DATA_A_X {{nodes.a.data.b_c}} {{nodes.a_b.data.c}}')).toEqual([]);
    }
    // One that names its fields, and not this one, is no second reading.
    expect(read(wait('a', { data_schema: { x: { type: 'string' } } }), 'received', told, 'echo $WF_DATA_A_B_C')).toEqual([]);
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
  it('the command to copy names the iteration and every field, and no value', () => {
    expect(signalCommand('r1', '2026-01-01T00:00:00.000Z', WorkflowNodeSchema.parse(wait('w', { data_schema: DATA })) as never, 3)).toBe("rex-wf signal --run r1 --started-at 2026-01-01T00:00:00.000Z --node w --iter 3 --signal-id w-3 --data build --data ms --data green --data by");
    expect(signalCommand('r1', null, WorkflowNodeSchema.parse(wait('w')) as never, 1)).toBe('rex-wf signal --run r1 --node w --iter 1 --signal-id w-1');
  });
  it('beside it stands what each field takes, also for the command of an older daemon', () => {
    const node = WorkflowNodeSchema.parse(wait('w', { data_schema: DATA })) as never;
    const at = (command: string, data?: Record<string, string>) => signalHelp({ signal: 's', deadline: null, command, ...(data ? { data } : {}) });
    const command = signalCommand('r1', null, node, 1);
    const fill = 'fill each --data with =VALUE (build: string, ms: number, green: boolean, by: step)';
    expect(at(command, signalFields(node))).toEqual({ command, fill });
    for (const q of ['', "'"]) expect(at(`rex-wf signal --run r1 --node w --iter 1 --signal-id w-1 --data build=${q}<string>${q} --data ms=${q}<number>${q} --data green=${q}<boolean>${q} --data by=${q}<step>${q}`)).toEqual({ command, fill });
    // Without data there is nothing to fill in, and what is no such mark is left alone.
    expect(signalFields(WorkflowNodeSchema.parse(wait('w')) as never)).toBeUndefined();
    for (const c of ['rex-wf signal --run r1', "x --data a='b'", 'x --data a=<other>', 'x --data a=<string>b']) expect(at(c)).toEqual({ command: c, fill: null });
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
  vi.restoreAllMocks(); // first: a spy on a fake timer would put that one back
  vi.useRealTimers();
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
  const open = (o: Partial<HostOptions> = {}) => {
    const h = RunHost.open(repo, runId, { rex, ...o });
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

/** Waits side by side, each way of theirs to an end of its own kind: `bad` (failed) or `good` (completed). */
const RACE = (nodes: object[], ways: Record<string, 'good' | 'bad'>, o: object = {}) => ({
  ...flow(nodes, []), ...o,
  nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'good', type: 'end' }, { id: 'bad', type: 'end', outcome: 'failed' }],
  edges: [...nodes.map((n) => ({ from: 'start.out', to: (n as { id: string }).id })), ...Object.entries(ways).map(([from, to]) => ({ from, to }))],
});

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
    expect(n).toMatchObject({ status: 'waiting', detail: 'for signal w.done', manual_ports: ['received', 'timeout'], rerunnable: false, wait: { signal: 'w.done', command: expect.stringMatching(/--run r1 --started-at \S+Z --node w --iter 1 --signal-id w-1/), data: { build: 'string', ms: 'number', green: 'boolean', by: 'step' } } });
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

  it('of many weeks is waited for in several timers that Node can hold, to the millisecond', async () => {
    const { h, open } = await start(flow([wait('w', { timeout_sec: 7_000_000 })], [['start.out', 'w'], ['w.received', 'done']]));
    await waits(h);
    const from = Date.parse(h.core.node('w').history.at(-1)!.activatedAt);
    await gone(h);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: from });
    const idle = async (host: RunHost) => {
      for (let i = 0; i < 20 || running(host); i++) {
        if (i > 20_000) throw new Error('the engine does not come to rest');
        await new Promise((r) => setImmediate(r));
      }
    };
    const set = vi.spyOn(globalThis, 'setTimeout');
    const next = open();
    await next.kick();
    await idle(next);
    const armed = () => set.mock.calls.map((c) => Number(c[1])).filter((ms) => ms > 60_000);
    // Nobody else wakes the engine here: each of these is its own timer going off, and setting the next one.
    for (const [ms, sets] of [[2e9, [2e9, 2e9]], [2e9, [2e9, 2e9, 2e9]], [2e9, [2e9, 2e9, 2e9, 1e9]]] as const) {
      vi.advanceTimersByTime(ms);
      await idle(next);
      expect([armed(), view(next).status, ends(next, 'w')]).toEqual([sets, 'waiting', []]);
    }
    vi.advanceTimersByTime(1e9 - 1);
    await idle(next);
    expect([view(next).status, ends(next, 'w')]).toEqual(['waiting', []]);
    vi.advanceTimersByTime(1);
    await idle(next);
    expect(ends(next, 'w')).toMatchObject([{ iter: 1, verdicts: ['timeout'], at: new Date(from + 7e9).toISOString() }]);
    expect(view(next).status).toBe('timeout');
    expect(next.snapshot().holds).toMatchObject([{ node: 'w' }]); // one, as that leads nowhere
  });

  it('several that passed while no engine ran end in the order in which they passed, not in that of the file', async () => {
    const two = [wait('slow', { timeout_sec: 60 }), wait('fast', { timeout_sec: 20 })];
    for (const [i, nodes] of [two, [...two].reverse()].entries()) for (const by of ['pass', 'signal']) {
      const { h, open } = await start(RACE(nodes, { 'slow.timeout': 'bad', 'fast.timeout': 'good', 'slow.received': 'bad', 'fast.received': 'bad' }), `order-${i}-${by}`);
      await waits(h, 1, 'fast');
      await waits(h, 1, 'slow');
      await gone(h);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 });
      const next = open();
      if (by === 'signal') expect(() => next.signal('slow', 1, 'late')).toThrow('iteration 1 of slow was cancelled'); // by the end that the other one led to
      await over(next);
      vi.useRealTimers();
      const timedOut = log(next).flatMap((e) => (e.t === 'node_completed' && e.verdicts.includes('timeout') ? [e.node] : []));
      expect(timedOut, `${i} ${by}`).toEqual(['fast']);
      expect(next.core.state.ended!.outcome, `${i} ${by}`).toBe('completed');
    }
  });

  it('two that pass at one moment end in the order of their names, whatever the file says', async () => {
    const two = [wait('b', { timeout_sec: 60 }), wait('a', { timeout_sec: 60 })];
    for (const [i, nodes] of [two, [...two].reverse()].entries()) {
      const { h, open } = await start(RACE(nodes, { 'a.timeout': 'good', 'b.timeout': 'good', 'a.received': 'bad', 'b.received': 'bad' }), `tie-${i}`);
      await waits(h, 1, 'a');
      await waits(h, 1, 'b');
      await gone(h);
      // Begun at the very same time.
      const lines = fs.readFileSync(h.paths.eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const { at } = lines.find((e) => e.t === 'node_activated' && ['a', 'b'].includes(e.node));
      fs.writeFileSync(h.paths.eventsFile, `${lines.map((e) => JSON.stringify(e.t === 'node_activated' && ['a', 'b'].includes(e.node) ? { ...e, at } : e)).join('\n')}\n`);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 });
      const next = open();
      await over(next);
      vi.useRealTimers();
      expect(log(next).find((e) => e.t === 'node_completed' && ['a', 'b'].includes(e.node))).toMatchObject({ node: 'a' });
    }
  });

  it('does nothing to a run whose folder was moved away meanwhile, nor to the one in its place', async () => {
    for (const instead of [false, true]) {
      const { h } = await start(FLOW({ timeout_sec: 1 }), `moved-${instead}`);
      await waits(h);
      const dir = h.paths.runDir;
      const old = path.join(`${dir}.old`, path.relative(dir, h.paths.eventsFile));
      const before = fs.readFileSync(h.paths.eventsFile, 'utf8');
      fs.renameSync(dir, `${dir}.old`);
      if (instead) {
        fs.mkdirSync(path.dirname(h.paths.eventsFile), { recursive: true });
        fs.writeFileSync(h.paths.eventsFile, 'another run\n');
      }
      await sleep(1500);
      expect(running(h)).toBe(false);
      const files = (d: string) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
      expect(fs.existsSync(dir) && files(dir)).toEqual(instead ? [h.paths.eventsFile] : false);
      if (instead) expect(fs.readFileSync(h.paths.eventsFile, 'utf8')).toBe('another run\n');
      expect(fs.readFileSync(old, 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(`${dir}.old`, 'nodes', 'late'))).toBe(false);
      expect(readRunsIndex()[h.runId]).toMatchObject({ status: 'active' });
      expect(h.core.node('w').phase).toBe('active');
    }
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

  it('after it took a signal: that comes before another wait times out, wherever the two stand in the file', async () => {
    const two = [wait('a', { timeout_sec: 1 }), wait('b')];
    for (const [i, nodes] of [two, [...two].reverse()].entries()) {
      const told = path.join(tmp, `told-${i}`);
      const notifications = [{ id: 'ping', events: ['finish'], target: { type: 'command', argv: ['sh', '-c', `cat >> "${told}"`] } }];
      const { h, open } = await start(RACE(nodes, { 'a.timeout': 'bad', 'a.received': 'bad', 'b.received': 'good' }, { notifications }), `receipt-${i}`);
      await waits(h, 1, 'a');
      await waits(h, 1, 'b');
      await gone(h);
      fs.appendFileSync(h.paths.eventsFile, `${JSON.stringify({ seq: log(h).length + 1, at: new Date().toISOString(), t: 'signal_received', node: 'b', iter: 1, signal_id: 'sig-1', data: { x: '1' }, summary: 'built' })}\n`);
      await sleep(1100);
      const next = open({ hooks: {} });
      // Before anything of it could run, and before anyone could ask it.
      expect(ends(next, 'b')).toMatchObject([{ verdicts: ['received'], data: { x: '1' }, summary: 'built' }]);
      expect(next.signal('b', 1, 'sig-1')).toEqual({ status: 'duplicate', node: 'b', iter: 1, signal: 'b.done' });
      await over(next);
      expect(next.core.state.ended).toMatchObject({ outcome: 'completed' });
      expect(next.signal('b', 1, 'sig-1').status).toBe('duplicate');
      expect(ends(next, 'b')).toHaveLength(1);
      await until(next, 'the hook', () => fs.existsSync(told) && fs.readFileSync(told, 'utf8').endsWith('\n'));
      expect(fs.readFileSync(told, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toMatchObject([{ event: 'finish', outcome: 'completed' }]);
      await next.drainHooks(1000);
    }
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
      await expect(recover(h, 'w', 'complete', { port: 'done' })).rejects.toThrow(/received, timeout/);
      await recover(h, 'w', 'complete', { port });
      expect(() => h.signal('w', 1, 's')).toThrow(/completed by hand|has ended/);
      await over(h);
      expect([begun(h, 'use'), begun(h, 'late')]).toEqual(port === 'received' ? [1, 0] : [0, 1]);
    }
  });

  it('there is nothing to restart, rebind or retry while it waits', async () => {
    const { h } = await start(FLOW());
    await waits(h);
    await expect(recover(h, 'w', 'retry', {})).rejects.toThrow('there is nothing to retry');
    await expect(recover(h, 'w', 'restart', {})).rejects.toThrow('restart does not apply to wait nodes');
    await expect(recover(h, 'w', 'rebind', { block_id: 'b' })).rejects.toThrow();
    expect([view(h).status, begun(h, 'w')]).toEqual(['waiting', 1]);
  });

  it('one that timed out into nothing can wait again, for a new signal', async () => {
    const { h } = await start(flow([wait('w', { timeout_sec: 1 })], [['start.out', 'w'], ['w.received', 'done']]));
    await until(h, 'it to time out', () => h.core.node('w').phase === 'done');
    expect(view(h)).toMatchObject({ status: 'timeout', rerunnable: true });
    await recover(h, 'w', 'retry', {});
    await waits(h, 2);
    expect(() => h.signal('w', 1, 's')).toThrow('timed out at');
    h.signal('w', 2, 's');
    await over(h);
  });

  it('what was chosen for one iteration is not done to the next one', async () => {
    const { h } = await start(LOOP);
    await waits(h);
    h.signal('w', 1, 'sig-1');
    await waits(h, 2);
    await expect(recover(h, 'w', 'complete', { port: 'received', expected_iter: 1 })).rejects.toThrow('w is in iteration 2 now, not 1: nothing was done');
    expect([ends(h, 'w').length, view(h)]).toMatchObject([1, { status: 'waiting', iter: 2 }]);
    await recover(h, 'w', 'complete', { port: 'received', expected_iter: 2 });
    await over(h);
  });
});

describe('what the daemon is asked', () => {
  const daemons: any[] = [];
  afterEach(() => {
    for (const d of daemons.splice(0)) for (const [id, h] of [...d.hosts]) d.evict(id, h);
  });
  function daemon(): any {
    const d = new Daemon({ idleExitMs: 0, notify: () => {} } as unknown as DaemonOptions) as any;
    d.log = () => {};
    d.rex = rex;
    daemons.push(d);
    return d;
  }
  const waiting = async (o: object = {}) => {
    const { h } = await start(FLOW(o), 'asked');
    await waits(h);
    await gone(h);
    const d = daemon();
    const ask = (more: object = {}) => d.handle('signal', { run_id: 'asked', node: 'w', iter: 1, signal_id: 's', data: GOOD, ...more }, null);
    return { d, ask, host: (): RunHost => d.host('asked') };
  };

  it('a signal for a run that began at another time is refused; one that does not say is taken', async () => {
    const { ask, host } = await waiting();
    const began = host().snapshot().started_at!;
    expect(view(host()).wait!.command).toContain(`--run asked --started-at ${began} --node w`);
    await expect(ask({ expected_started_at: '2020-01-01T00:00:00.000Z' })).rejects.toThrow(`a different run now has the id asked (it started at ${began}, not 2020-01-01T00:00:00.000Z): signal "s" was refused`);
    expect([view(host()).status, host().core.state.signals.size]).toEqual(['waiting', 0]);
    expect(await ask({ expected_started_at: began })).toMatchObject({ status: 'delivered' });
    expect(await ask()).toMatchObject({ status: 'duplicate' });
    expect(await ask({ expected_started_at: null })).toMatchObject({ status: 'duplicate' });
  });

  it('a signal with the start that runs.json gives is taken', async () => {
    const { d } = await waiting({ data_schema: undefined });
    const { json: _, ...req } = parseSignalArgs(['--run', 'asked', '--started-at', readRunsIndex().asked!.started_at, '--node', 'w', '--iter', '1', '--signal-id', 's']);
    expect(await d.handle('signal', req, null)).toMatchObject({ status: 'delivered' });
  });

  it('data that is no object is refused, and the id is still free; none at all is no data', async () => {
    const { ask, host } = await waiting({ data_schema: undefined });
    for (const data of [null, [], 'x', 7]) await expect(ask({ data }), JSON.stringify(data)).rejects.toThrow('data must be an object');
    expect([view(host()).status, host().core.state.signals.size]).toEqual(['waiting', 0]);
    expect(await ask({ data: undefined })).toMatchObject({ status: 'delivered' });
    expect(ends(host(), 'w')).toMatchObject([{ data: {} }]);
  });
});
