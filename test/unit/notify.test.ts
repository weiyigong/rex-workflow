/** 3c.4: notification preferences, and notices that are sent once however often a run is replayed. No test sends a real one. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { runNotify } from '../../src/cli/notify.ts';
import { fallbackNote, silentLaunch } from '../../src/cli/runStart.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { type Notice, Notifier, canvasAlertNotes, effectiveChannels, launchAlertLines, macosArgv, noticesOf, notifyFile, readNotifyPrefs, silentEvents, writeNotifyPrefs } from '../../src/engine/notify.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { type NodeView, type RunSnapshot, targetOf } from '../../src/schema/ipc.ts';
import { PLUGIN_VERSION, RESTART_COMMAND, TESTED_API_REVISION } from '../../src/plugin/contract.ts';
import { needsAttention } from '../../src/schema/attention.ts';
import { parseWorkflowOrThrow } from '../../src/schema/validate.ts';

let tmp: string;
const saved = process.env.REX_WF_STATE_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-notify-')));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
});
afterEach(() => {
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const everything = () => writeNotifyPrefs({ gate: ['rex', 'macos', 'sound'], hold: ['rex', 'macos', 'sound'], finish: ['rex', 'macos', 'sound'] });
const snap = (nodes: Partial<NodeView>[], extra: Partial<RunSnapshot> = {}) =>
  ({ run_id: 'r1', workflow: 'ship', state: 'running', detail: '', nodes: nodes.map((n) => ({ label: n.id, iter: 1, type: 'agent', status: 'working', ...n })), ...extra }) as RunSnapshot;
const gate = (iter = 1) => ({ id: 'review', label: 'Review', type: 'gate', status: 'waiting on you', iter }) as Partial<NodeView>;
const held = (...ids: string[]) => ({ id: 'w', holds: ids.map((id) => ({ id, reason: 'dead_agent', detail: 'x' })) }) as Partial<NodeView>;

function notifier() {
  const sent: string[] = [];
  const log: string[] = [];
  return { sent, log, n: new Notifier({ send: (c, x) => void sent.push(`${c} ${x.body}`), log: (m) => log.push(m) }) };
}
const engine = () => path.join(tmp, 'engine');

describe('preferences', () => {
  it('default to Rex only, whatever the file holds', () => {
    const dflt = { gate: ['rex'], hold: ['rex'], finish: ['rex'] };
    expect(readNotifyPrefs()).toEqual(dflt);
    fs.mkdirSync(path.dirname(notifyFile()), { recursive: true });
    for (const bad of ['{', 'null', '[]', '{"gate":"macos"}']) {
      fs.writeFileSync(notifyFile(), bad);
      expect(readNotifyPrefs()).toEqual(dflt);
    }
    fs.writeFileSync(notifyFile(), '{"gate":["sound","pager","rex"],"finish":[]}');
    expect(readNotifyPrefs()).toEqual({ gate: ['rex', 'sound'], hold: ['rex'], finish: [] });
  });

  it('rex-wf notify shows and sets them, one event at a time', async () => {
    let text = '';
    const run = (args: string[], platform = 'darwin') => ((text = ''), runNotify(args, { platform, out: (s) => void (text += s) }));
    expect(await run([])).toBe(0);
    expect(text).toBe('gate waiting  rex\nhold raised   rex\nrun finished  rex\n');
    expect(fs.existsSync(notifyFile())).toBe(false);
    await run(['--gate', 'sound,macos', '--finish', 'none']);
    expect(text).toBe('gate waiting  macos, sound\nhold raised   rex\nrun finished  none\n');
    await run(['--hold', 'rex,macos']);
    expect(readNotifyPrefs()).toEqual({ gate: ['macos', 'sound'], hold: ['rex', 'macos'], finish: [] });
    await expect(run(['--gate', 'email'])).rejects.toThrow(/"email" is not a channel/);
    await expect(run(['--gate', 'macos'], 'linux')).rejects.toThrow(/need macOS/);
    await expect(run(['gate'])).rejects.toThrow(/usage: rex-wf notify/);
    expect(readNotifyPrefs().gate).toEqual(['macos', 'sound']);
  });

  it('the canvas writes no Rex record for an event that has rex turned off', () => {
    const records = () => {
      const c = new CanvasApp('r1') as any;
      const out: string[] = [];
      c.closed = false;
      c.live = true;
      c.term.write = (s: string) => void out.push(s);
      c.snap = snap([gate(), held('h')]);
      c.emitRecords();
      return out.join('').match(/id=[^:]+/g) ?? [];
    };
    expect(records()).toEqual(['id=gate/review', 'id=hold/w']);
    writeNotifyPrefs({ gate: ['macos'], hold: ['rex'], finish: [] });
    expect(records()).toEqual(['id=hold/w']);
  });
});

describe('which of them tell anybody', () => {
  const rex: Parameters<typeof silentEvents>[0] = { gate: ['rex'], hold: ['rex'], finish: ['rex'] };
  const p = (o: object) => ({ ...rex, ...o });

  it.each<[string, boolean, string, object, string[]]>([
    ['Rex only, in a Canvas block of macOS', true, 'darwin', {}, ['gate', 'hold', 'finish']],
    ['the same in a terminal', false, 'darwin', {}, []],
    ['macOS and sound beside it, in a Canvas block', true, 'darwin', { gate: ['rex', 'macos'], hold: ['sound'] }, ['finish']],
    ['the same on Linux: neither does anything there', true, 'linux', { gate: ['rex', 'macos'], hold: ['sound'] }, ['gate', 'hold', 'finish']],
    ['the same on Linux in a terminal: only what Rex is not told of', false, 'linux', { gate: ['rex', 'macos'], hold: ['sound'] }, ['hold']],
    ['what was turned off is not silent, but off', true, 'linux', { gate: [], hold: ['macos'] }, ['hold', 'finish']],
  ])('%s', (_what, native, platform, prefs, silent) => {
    expect(silentEvents(p(prefs), { native, platform })).toEqual(silent);
    for (const e of ['gate', 'hold', 'finish'] as const) expect(effectiveChannels(p(prefs), e, { native, platform }).length > 0).toBe(!silent.includes(e) && p(prefs)[e].length > 0);
  });

  it('are named at a launch, with what does tell, and with nothing that would do nothing', () => {
    expect(launchAlertLines(p({}), 'OPEN', true, 'darwin')).toEqual([
      'nothing alerts you of: gate, hold, finish (it opened as a Canvas block). What waits is in Needs You: OPEN',
      'macOS alerts: rex-wf notify --gate rex,macos --hold rex,macos --finish rex,macos',
    ]);
    // An event that is off is not turned on by the way.
    expect(launchAlertLines(p({ hold: [], finish: ['macos'] }), 'OPEN', true, 'darwin')[1]).toBe('macOS alerts: rex-wf notify --gate rex,macos');
    expect(launchAlertLines(p({}), 'OPEN', true, 'linux')).toHaveLength(1);
    expect(launchAlertLines(p({ gate: ['macos'], hold: ['sound'], finish: [] }), 'OPEN', true, 'darwin')).toEqual([]);
    expect(canvasAlertNotes(p({}), 'linux').join()).not.toContain('macOS');
    expect(canvasAlertNotes(p({}), 'darwin')[0]).toBe('No alerts from here (gate, hold, finish): see Needs You · macOS alerts: rex-wf doctor');
  });

  it('are only looked for where the run did open as a Canvas block', async () => {
    const asked: string[] = [];
    const rexWith = (flavor: string | null) => ({ listBlocks: async (s: string) => (asked.push(s), flavor === null ? Promise.reject(new Error('x')) : [{ block_id: 'b1', flavor }]) }) as never;
    const run = { rex_session: 's1', canvas_block: 'b1' };
    expect((await silentLaunch(rexWith('com.rexwf.canvas'), run, true, p({}), 'darwin'))[0]).toContain('rex block new com.rexwf.needs_you');
    expect(await silentLaunch(rexWith('com.superlogical.terminal.shell'), run, true, p({}), 'darwin')).toEqual([]);
    expect(await silentLaunch(rexWith(null), run, true, p({}), 'darwin')).toEqual([]);
    expect(asked).toEqual(['s1', 's1', 's1']);
    expect(await silentLaunch(rexWith('com.rexwf.canvas'), run, true, p({ gate: ['macos'], hold: [], finish: ['sound'] }), 'darwin')).toEqual([]);
    expect(asked).toHaveLength(3);
  });
});

describe('a launch', () => {
  const rex: Parameters<typeof launchAlertLines>[0] = { gate: ['rex'], hold: ['rex'], finish: ['rex'] };
  const run = { rex_session: 's1', canvas_block: 'b1' };

  it('names gates only where the workflow has one; holds and the end always', async () => {
    expect(launchAlertLines(rex, 'OPEN', false, 'darwin')).toEqual([
      'nothing alerts you of: hold, finish (it opened as a Canvas block). What waits is in Needs You: OPEN',
      'macOS alerts: rex-wf notify --hold rex,macos --finish rex,macos',
    ]);
    const onlyGate = { ...rex, hold: ['macos' as const], finish: [] };
    expect(launchAlertLines(onlyGate, 'OPEN', false, 'darwin')).toEqual([]);
    expect(launchAlertLines(onlyGate, 'OPEN', true, 'darwin')[0]).toContain('of: gate (');
    const native = { listBlocks: async () => [{ block_id: 'b1', flavor: 'com.rexwf.canvas' }] } as never;
    expect((await silentLaunch(native, run, false, rex, 'darwin'))[0]).toContain('of: hold, finish (');
  });

  const plugin = (o: object = {}) => ({ name: 'rex-wf', pid: 1, version: PLUGIN_VERSION, creators: ['com.rexwf'], ...o });
  /** A Rex where the run opened as `flavor`, with these plugins. */
  const at = (plugins: object[] | null, o: { flavor?: string; revision?: number; offers?: boolean; status?: () => Promise<never> } = {}) => ({
    listBlocks: async () => [{ block_id: 'b1', flavor: o.flavor ?? 'com.superlogical.terminal.shell' }],
    serverStatus: o.status ?? (async () => ({ api_revision: o.revision ?? TESTED_API_REVISION, plugins })),
    offers: async () => o.offers ?? true,
  }) as never;

  it.each<[string, never, RegExp, boolean]>([
    ['the plugin is of another protocol', at([plugin({ version: '0.3.0' })]), /the running plugin is version 0\.3\.0, and this rex-wf needs 0\.3\.2/, true],
    ['the plugin is down', at([plugin({ creators: [], availability: { state: 'unavailable', message: 'it\ncrashed' } })]), /block: it crashed\. /, true],
    ['Rex does not have the block', at([plugin()], { offers: false }), /Rex does not offer com\.rexwf\.canvas/, true],
    ['another Rex, which a restart of the plugin does not change', at([plugin()], { revision: 70 }), /Rex API revision 70 was not tested/, false],
    ['nothing that can be told from here', at([plugin()]), /rex-wf doctor$/, false],
  ])('in a terminal says why, on one line, and what helps: %s', async (_what, rexAt, why, restart) => {
    const note = await fallbackNote(rexAt, run);
    expect(note).toMatch(/^opened in a terminal, not as a Canvas block: [^\n]+$/);
    expect(note).toMatch(why);
    expect(note!.split(RESTART_COMMAND)).toHaveLength(restart ? 2 : 1);
  });

  it('says nothing of it as a Canvas block, without the plugin, or where Rex does not say', async () => {
    expect(await fallbackNote(at([plugin({ version: '0.3.0' })], { flavor: 'com.rexwf.canvas' }), run)).toBeNull();
    for (const none of [null, [], [{ name: 'other' }]]) expect(await fallbackNote(at(none), run)).toBeNull();
    expect(await fallbackNote(at([], { status: async () => Promise.reject(new Error('x')) }), run)).toBeNull();
    expect(await fallbackNote(at([plugin({ version: '0.3.0' })]), { rex_session: 's1', canvas_block: null })).toBeNull();
    expect(await fallbackNote(at([plugin({ version: '0.3.0' })]), { rex_session: 's1', canvas_block: 'gone' })).toBeNull();
  });
});

describe('notices', () => {
  it('are a waiting gate, each hold, a stall and the end; ordinary progress is none', () => {
    const of = (s: RunSnapshot) => [...noticesOf(s)].map(([k, n]) => [k, n.event, n.body]);
    expect(of(snap([{ id: 'a' }, { id: 'q', status: 'quiet' }]))).toEqual([]);
    expect(of(snap([gate(3), held('w:1:dead_agent')]))).toEqual([['gate/review/3', 'gate', 'Run r1 · Review: your decision'], ['hold/w:1:dead_agent', 'hold', 'Run r1 · w: dead agent']]);
    expect(of(snap([], { state: 'paused', detail: 'stalled' }))).toEqual([['stalled', 'hold', 'Run r1 is stalled']]);
    expect(of(snap([], { state: 'paused', detail: 'you paused' }))).toEqual([]);
    expect(of(snap([gate()], { state: 'ended', detail: 'completed' }))).toEqual([['ended', 'finish', 'Run r1: completed']]);
  });

  it('text from a run is an argument of the script, as plain text', () => {
    const evil = '-e"\x1b]0;x\x07 & (do shell script "id")\nsecond';
    const n = [...noticesOf(snap([{ ...gate(), label: evil }])).values()][0]!;
    expect(n.body).not.toMatch(/[\x00-\x1f]/);
    expect(n.body).toContain('(do shell script "id") second: your decision');
    const argv = macosArgv(n.title, n.body);
    expect(argv.slice(-2)).toEqual(['rex-wf · ship', n.body]);
    expect(argv.slice(0, -2)).toEqual(macosArgv('', '').slice(0, -2)); // the script never changes
  });
});

describe('Notifier', () => {
  it('tells each thing once, over the channels chosen for it, with one sound for all that came together', () => {
    writeNotifyPrefs({ gate: ['macos', 'sound'], hold: ['sound'], finish: ['rex'] });
    const { n, sent } = notifier();
    n.follow(engine());
    n.update(engine(), snap([gate(), held('a')]));
    n.update(engine(), snap([gate(), held('a')]));
    expect(sent).toEqual(['macos Run r1 · Review: your decision', 'sound Run r1 · Review: your decision']);
    n.update(engine(), snap([held('a')]));
    n.update(engine(), snap([gate(2), held('a')]));
    n.update(engine(), snap([], { state: 'ended', detail: 'completed' }));
    expect(sent.slice(2)).toEqual(['macos Run r1 · Review: your decision', 'sound Run r1 · Review: your decision']);
  });

  it('a restart, a replay and a channel turned on later repeat nothing; a hold raised again is told again', () => {
    const first = notifier();
    first.n.follow(engine());
    first.n.update(engine(), snap([gate(), held('a')])); // Rex only: nothing to send, but it has been told
    everything();
    const second = notifier();
    second.n.follow(engine());
    second.n.update(engine(), snap([gate(), held('a')]));
    expect([...first.sent, ...second.sent]).toEqual([]);
    second.n.update(engine(), snap([gate()]));
    second.n.update(engine(), snap([gate(), held('a')]));
    expect(second.sent).toEqual(['macos Run r1 · w: dead agent', 'sound Run r1 · w: dead agent']);
  });

  it('a run that ended before anyone kept count is no news', () => {
    everything();
    const { n, sent } = notifier();
    n.update(engine(), snap([], { state: 'ended', detail: 'completed' }));
    expect(sent).toEqual([]);
  });

  it('a channel that throws, rejects or never answers, and a folder that cannot be written, are only logged', async () => {
    everything();
    const log: string[] = [];
    const how = [() => { throw new Error('sync'); }, () => Promise.reject(new Error('async')), () => new Promise<void>(() => {})];
    let i = 0;
    new Notifier({ send: () => how[i++ % 3]!(), log: (m) => log.push(m) }).update(engine(), snap([gate(), held('a', 'b')]));
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual([...[['macos', 'sync'], ['sound', 'sync'], ['macos', 'async']].map(([c, why]) => `${c} notification failed (what waits is still in Needs You and the canvas): ${why}`)]);
    const file = path.join(tmp, 'file');
    fs.writeFileSync(file, '');
    const blocked = notifier();
    blocked.n.update(file, snap([gate()]));
    blocked.n.update(file, snap([gate()]));
    expect(blocked.sent).toEqual([]); // no record, no notification: it could be sent again after a restart
    expect(blocked.log).toEqual([expect.stringMatching(/cannot write/)]);
  });
});

describe('the daemon', () => {
  it('tells of a gate and of the end once, across restarts and with a sender that fails', async () => {
    everything();
    const repo = path.join(tmp, 'plain');
    fs.mkdirSync(repo);
    const { workflow } = parseWorkflowOrThrow({ version: 1, name: 'ask', nodes: [{ id: 'start', type: 'start' }, { id: 'ok', label: 'Go on?', type: 'gate' }, { id: 'done', type: 'end', outcome: 'completed' }], edges: [{ from: 'start.out', to: 'ok' }, { from: 'ok.approved', to: 'done' }, { from: 'ok.rejected', to: 'done' }] }, {});
    const { paths } = await createRun({ repo, workspaceKind: 'non-git', runId: 'r1', workflow, agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp });
    const sent: Notice[] = [];
    const rex = new Proxy(
      { server: null, createSession: async () => ({ session_id: 's', block_ids: ['c'], window_id: 'w' }), blockExists: async () => true, process: async () => ({ foreground: { pid: 1, name: 'node' } }), programStatus: async () => [] } as Record<string | symbol, unknown>,
      { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) },
    );
    const daemon = () => {
      const d = new Daemon({
        idleExitMs: 0,
        startTimeoutMs: 5000,
        notify: (c, n) => {
          if (c === 'macos') sent.push(n);
          throw new Error('no');
        },
      }) as any;
      d.rex = rex;
      return d;
    };
    const until = async (what: () => boolean) => {
      for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
    };
    const stop = (d: any) => {
      for (const [id, h] of [...d.hosts]) d.evict(id, h);
    };
    const look = async () => {
      const d = daemon();
      const { runs } = await d.handle('status', { run_id: 'r1' }, null);
      await d.hosts.get('r1')?.kick();
      return { d, run: runs[0] as RunSnapshot };
    };

    const a = daemon();
    await a.handle('start_run', { repo, run_id: 'r1' }, null);
    await until(() => sent.length > 0);
    expect(sent.map((n) => n.body)).toEqual(['Run r1 · Go on?: your decision']);
    stop(a);

    const b = await look();
    expect(b.run.nodes.find((n) => n.id === 'ok')!.status).toBe('waiting on you');
    expect(sent).toHaveLength(1);
    expect(await b.d.handle('gate_decide', { ...targetOf(b.run), node: 'ok', iter: 1, choice: 'approved' }, null)).toMatchObject({ ok: true });
    await until(() => sent.length > 1);
    expect(sent.map((n) => [n.event, n.body])).toEqual([['gate', 'Run r1 · Go on?: your decision'], ['finish', 'Run r1: completed']]);
    stop(b.d);

    // Looking at the finished run again, with or without the record, is no news either.
    stop((await look()).d);
    fs.rmSync(path.join(paths.engineDir, 'notified.json'));
    stop((await look()).d);
    expect(sent).toHaveLength(2);
  });

  it.each(['held', 'ended'])('tells of a run that is %s once, with nobody looking and with two canvases open, and never what the task is', async (how) => {
    writeNotifyPrefs({ gate: ['macos'], hold: ['macos'], finish: ['macos'] });
    for (const canvases of [0, 2]) {
      const repo = path.join(tmp, `${how}-${canvases}`);
      const runId = `r-${how}-${canvases}`;
      fs.mkdirSync(repo);
      const { workflow } = parseWorkflowOrThrow({ version: 1, name: 'bg', nodes: [{ id: 'start', type: 'start' }, { id: 'step', type: 'shell', cwd: 'repo', cmd: how === 'held' ? 'sleep 0.5; exit 3' : 'sleep 0.5' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'step' }, { from: 'step.ok', to: 'done' }] }, {});
      await createRun({ repo, workspaceKind: 'non-git', runId, workflow, agents: {}, source: null, input: 'PRIVATE TASK', params: {}, bindings: {}, worktreesRoot: tmp });
      const sent: string[] = [];
      const d = new Daemon({ idleExitMs: 0, startTimeoutMs: 5000, notify: (c, x) => void sent.push(`${c} ${x.event} ${x.title} ${x.body}`) }) as any;
      d.rex = new Proxy({ server: null, createSession: async () => ({ session_id: 's', block_ids: ['c'], window_id: 'w' }), blockExists: async () => true, process: async () => ({ foreground: { pid: 1, name: 'node' } }), programStatus: async () => [] } as Record<string | symbol, unknown>, { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) });
      await d.handle('start_run', { repo, run_id: runId }, null);
      const got: string[][] = [];
      for (let i = 0; i < canvases; i++) {
        const lines: string[] = [];
        got.push(lines);
        await d.handle('subscribe', { run_id: runId, canvas_id: `canvas:${i}` }, { writable: true, write: (l: string) => lines.push(l) });
      }
      const h = d.hosts.get(runId);
      for (let i = 0; i < 200 && !sent.length; i++) await new Promise((r) => setTimeout(r, 50));
      for (let i = 0; i < 3; i++) (h.publish(), await h.kick());
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(how === 'held' ? new RegExp(`^macos hold rex-wf · bg Run ${runId} · step: `) : /^macos finish rex-wf · bg Run .*completed/);
      expect(sent.join()).not.toContain('PRIVATE TASK');
      for (const lines of got) expect(lines.length).toBeGreaterThan(0);
      for (const [id, x] of [...d.hosts]) d.evict(id, x);
    }
  });

  it('macOS that does not allow it changes nothing for the run: it waits as before, and the log says where to look', async () => {
    writeNotifyPrefs({ gate: ['macos'], hold: ['rex'], finish: ['rex'] });
    const log: string[] = [];
    const n = new Notifier({ send: () => Promise.reject(new Error('osascript exited with 1')), log: (m) => log.push(m) });
    n.follow(engine());
    const s = snap([gate()]);
    for (let i = 0; i < 3; i++) n.update(engine(), s);
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual(['macos notification failed (what waits is still in Needs You and the canvas): osascript exited with 1']);
    expect(needsAttention(s.nodes[0]!)).toBe(true);
  });

  it('says in hello that it can', async () => {
    expect((await (new Daemon({ idleExitMs: 0 }) as any).handle('hello', {}, null)).features).toContain('notify');
  });
});
