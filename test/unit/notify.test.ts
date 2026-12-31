/** 3c.4: notification preferences, and notices that are sent once however often a run is replayed. No test sends a real one. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { runNotify } from '../../src/cli/notify.ts';
import { NOTES_MS, launchNotes } from '../../src/cli/runStart.ts';
import { Daemon } from '../../src/engine/daemon.ts';
import { type Notice, Notifier, canvasAlertNotes, effectiveChannels, launchAlertLines, macosArgv, noticesOf, notifyFile, readNotifyPrefs, silentEvents, writeNotifyPrefs } from '../../src/engine/notify.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { RexClient, TERMINAL, rexCommand } from '../../src/engine/rexClient.ts';
import { type NodeView, type RunSnapshot, targetOf } from '../../src/schema/ipc.ts';
import { OTHER_STATE, PLUGIN_VERSION, TESTED_API_REVISION } from '../../src/plugin/contract.ts';
import { needsAttention } from '../../src/schema/attention.ts';
import { parseWorkflowOrThrow } from '../../src/schema/validate.ts';

let tmp: string;
const saved = process.env.REX_WF_STATE_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-notify-')));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  for (const name of ['REX_SERVER', 'REX_WF_REX_SERVER']) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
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
    expect(text.startsWith('gate waiting  rex\nhold raised   rex\nrun finished  rex\n\n')).toBe(true);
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

  it('with no flags it says what reaches the user, by where a run is shown, and how to be told only when it needs them', async () => {
    let text = '';
    const run = async (platform: string) => ((text = ''), await runNotify([], { platform, out: (s) => void (text += s) }), text);
    const line = (where: string) => text.split('\n').find((l) => l.trimStart().startsWith(where))!.trim().slice(where.length).trim();
    await run('darwin');
    expect(line('native Canvas block')).toBe('gate: nothing · hold: nothing · finish: nothing');
    expect(line('terminal canvas')).toBe("gate: Rex's Activity · hold: Rex's Activity · finish: Rex's Activity");
    expect(text).toContain('with Rex API 69, a com.rexwf.canvas block cannot emit the OSC 7501');
    for (const [server, at] of [[undefined, ''], ['unix:///tmp/my iso.sock', " -S 'unix:///tmp/my iso.sock' --autostart=false"]] as const) {
      vi.stubEnv('REX_WF_REX_SERVER', undefined);
      vi.stubEnv('REX_SERVER', server);
      await run('darwin');
      expect(text).toContain(`In the session where you want it, run: rex${at} block new com.rexwf.needs_you\n`);
      vi.stubEnv('REX_WF_REX_SERVER', '/b.sock');
      await run('darwin');
      expect(text).toContain('run: rex -S /b.sock --autostart=false block new com.rexwf.needs_you\n');
    }
    vi.unstubAllEnvs();
    for (const preset of ['--gate rex,macos --hold rex,macos --finish none', '--gate rex,sound --hold rex,sound --finish none', '--gate rex --hold rex --finish none']) {
      expect(text).toContain(`  rex-wf notify ${preset}\n`);
      expect(await runNotify(preset.split(' '), { platform: 'darwin', out: () => {} })).toBe(0); // each is one that it takes
    }
    expect(fs.existsSync(notifyFile())).toBe(true);
    writeNotifyPrefs({ gate: ['rex', 'macos'], hold: ['sound'], finish: [] });
    await run('darwin');
    expect(line('native Canvas block')).toBe('gate: a macOS notification · hold: a sound · finish: off');
    expect(line('terminal canvas')).toBe("gate: Rex's Activity, a macOS notification · hold: a sound · finish: off");
    await run('linux');
    expect(line('native Canvas block')).toBe('gate: nothing · hold: nothing · finish: off');
    expect(text).not.toContain('--gate rex,macos');
    expect(text).toContain('--gate rex --hold rex --finish none');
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
    expect(canvasAlertNotes(p({}), true, 'linux').join()).not.toContain('macOS');
    expect(canvasAlertNotes(p({}), true, 'darwin')[0]).toBe('No alerts from here (gate, hold, finish): see Needs You · macOS alerts: rex-wf doctor');
  });
});

describe('a launch', () => {
  const rex: Parameters<typeof launchAlertLines>[0] = { gate: ['rex'], hold: ['rex'], finish: ['rex'] };
  const CANVAS = 'com.rexwf.canvas';
  const opened = (...types: string[]) => ({ rex_session: 's1', canvas_block: 'b1', nodes: types.map((type) => ({ type })) }) as unknown as Parameters<typeof launchNotes>[1];
  const plugin = (o: object = {}) => ({ name: 'rex-wf', pid: 1, version: PLUGIN_VERSION, creators: ['com.rexwf'], ...o });
  const plain = new RexClient({ bin: 'rex', server: '' });
  /** A Rex where the run opened as `flavor`, with these plugins, and what it was asked. */
  function at(plugins: unknown, o: { flavor?: string; revision?: number; offers?: boolean; client?: RexClient } & Record<string, unknown> = {}) {
    const asked: string[] = [];
    const call = (name: string, answer: unknown) => async () => (asked.push(name), typeof o[name] === 'function' ? (o[name] as () => unknown)() : answer);
    const client = o.client ?? plain;
    return {
      asked,
      listBlocks: call('listBlocks', [{ block_id: 'b0', flavor: CANVAS }, { block_id: 'b1', flavor: 'flavor' in o ? o.flavor : TERMINAL }]),
      serverStatus: call('serverStatus', { api_revision: o.revision ?? TESTED_API_REVISION, plugins }),
      offers: call('offers', o.offers ?? true),
      shellCommand: (args: string[]) => client.shellCommand(args),
    } as never as Parameters<typeof launchNotes>[0] & { asked: string[] };
  }
  const notes = (r: Parameters<typeof launchNotes>[0], run = opened('shell', 'wait')) => launchNotes(r, run, { prefs: rex, platform: 'darwin' });
  const OLD = [plugin({ version: '0.3.0' })];

  it('names gates only where the workflow has one; holds and the end always', async () => {
    expect(launchAlertLines(rex, 'OPEN', false, 'darwin')).toEqual([
      'nothing alerts you of: hold, finish (it opened as a Canvas block). What waits is in Needs You: OPEN',
      'macOS alerts: rex-wf notify --hold rex,macos --finish rex,macos',
    ]);
    const onlyGate = { ...rex, hold: ['macos' as const], finish: [] };
    expect(launchAlertLines(onlyGate, 'OPEN', false, 'darwin')).toEqual([]);
    expect(launchAlertLines(onlyGate, 'OPEN', true, 'darwin')[0]).toContain('of: gate (');
    expect(canvasAlertNotes(onlyGate, false, 'darwin')).toEqual([]);
    expect(canvasAlertNotes(onlyGate, true, 'darwin')[0]).toContain('(gate)');
    expect(canvasAlertNotes(rex, false, 'linux')[0]).toBe('No alerts from here (hold, finish): see Needs You');
    const native = at([plugin()], { flavor: CANVAS });
    expect((await notes(native))[0]).toBe('nothing alerts you of: hold, finish (it opened as a Canvas block). What waits is in Needs You: rex block new com.rexwf.needs_you');
    expect((await notes(native, opened('shell', 'gate')))[0]).toContain('of: gate, hold, finish (');
    expect(await launchNotes(native, opened('gate'), { prefs: { gate: ['macos'], hold: [], finish: ['sound'] }, platform: 'darwin' })).toEqual([]);
  });

  it('asks for the blocks once, and for the plugin only of a run in a terminal', async () => {
    const native = at(OLD, { flavor: CANVAS });
    expect(await notes(native)).toHaveLength(2);
    expect(native.asked).toEqual(['listBlocks']);
    const terminal = at([plugin()]);
    expect(await notes(terminal)).toHaveLength(1);
    expect(terminal.asked).toEqual(['listBlocks', 'serverStatus', 'offers']);
    // A type that is something else, or that Rex does not name, is not called a terminal.
    for (const flavor of [undefined, 'com.superlogical.viewer.file']) {
      const other = at(OLD, { flavor });
      expect(await notes(other)).toEqual([]);
      expect(other.asked).toEqual(['listBlocks']);
    }
  });

  const RESTART = /rex api call server\.plugin_restart '\{"name":"rex-wf"\}'$/;
  it.each<[string, ReturnType<typeof at>, RegExp, boolean]>([
    ['the plugin is of another protocol', at(OLD), /the running plugin is version 0\.3\.0, and this rex-wf needs 0\.3\.2.*\. Restart the plugin: /, true],
    ['the plugin is down', at([plugin({ creators: [], availability: { state: 'unavailable', message: 'it\ncrashed' } })]), /block: it crashed\. Once that is repaired, start the plugin again: /, true],
    ['Rex does not have the block', at([plugin()], { offers: false }), /Rex does not offer com\.rexwf\.canvas; rex-wf doctor says more\. To try again: /, true],
    ['another Rex, which a restart of the plugin does not change', at([plugin()], { revision: 70 }), /Rex API revision 70 was not tested.*; rex-wf doctor says more$/, false],
    ['the same with an old plugin, too', at(OLD, { revision: 70 }), /Rex API revision 70 was not tested/, false],
    ['the plugin has another state folder', at([plugin({ creators: [], availability: { state: 'unavailable' }, last_error: { plugin_message: `com.rexwf.canvas: ${OTHER_STATE}` } })]), /another rex-wf state folder\. Set the REX_WF_STATE_DIR that it has: rex-wf doctor/, false],
    ['nothing that can be told from here', at([plugin()]), /the plugin runs, but did not make one; rex-wf doctor says more$/, false],
  ])('in a terminal says why, on one line, and only what helps: %s', async (_what, r, why, restart) => {
    const [note, ...more] = await notes(r);
    expect(more).toEqual([]);
    expect(note).toMatch(/^opened in a terminal, not as a Canvas block: [^\n]+$/);
    expect(note).toMatch(why);
    if (restart) expect(note).toMatch(RESTART);
    else expect(note).not.toContain('plugin_restart');
  });

  it('names the server that was asked, whatever the shell of the user has set', async () => {
    const env = { REX_WF_REX_SERVER: "unix:///tmp/it's mine.sock", REX_SERVER: 'unix:///tmp/other.sock', REX_WF_REX_BIN: '/opt/my rex/rex' };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    try {
      const client = new RexClient({ autostart: false });
      const [restart] = await notes(at(OLD, { client }));
      const [needsYou] = await notes(at([plugin()], { client, flavor: CANVAS }));
      for (const [note, ...args] of [[restart!, 'api', 'call', 'server.plugin_restart', '{"name":"rex-wf"}'], [needsYou!, 'block', 'new', 'com.rexwf.needs_you']] as const) {
        const command = note.slice(note.indexOf("'/opt/"));
        // As a shell reads it.
        expect(execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8' }).trimEnd().split('\n')).toEqual([env.REX_WF_REX_BIN, '-S', env.REX_WF_REX_SERVER, '--autostart=false', ...args]);
        expect(note).not.toContain('other.sock');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names the server that only REX_SERVER has, which it asks too, and runs nothing otherwise than before', async () => {
    vi.stubEnv('REX_WF_REX_SERVER', undefined);
    vi.stubEnv('REX_SERVER', '/a.sock');
    try {
      const client = new RexClient({ bin: 'rex', autostart: false });
      expect((await notes(at([plugin()], { client, flavor: CANVAS })))[0]).toMatch(/: rex -S \/a\.sock --autostart=false block new com\.rexwf\.needs_you$/);
      expect(client.server).toBeNull();
      expect((client as unknown as { baseArgs(): string[] }).baseArgs()).toEqual(['--autostart=false']);
      expect((new RexClient({ bin: 'rex' }) as unknown as { baseArgs(): string[] }).baseArgs()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['/bin/sh', '/bin/bash', '/bin/zsh'].filter((shell) => fs.existsSync(shell)))('runs the program that it names, whatever that is called (%s)', (shell) => {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['my=rex', 'rex 2', "it's", 'rex']) {
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$0" "$@"\n`, { mode: 0o755 });
      const out = execFileSync(shell, ['-c', rexCommand(['a b', '{"x":1}'], { bin: name, server: '/s=1' })], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
      expect(out.trimEnd().split('\n').map((x) => x.replace(`${bin}/`, ''))).toEqual([name, '-S', '/s=1', '--autostart=false', 'a b', '{"x":1}']);
    }
    expect(rexCommand(['x'], { bin: 'my=rex' })).toBe("'my=rex' x");
  });

  it('says nothing without the plugin, or of a run without a canvas', async () => {
    for (const none of [null, undefined, [], [{ name: 'other' }]]) expect(await notes(at(none))).toEqual([]);
    for (const run of [{ canvas_block: null }, { rex_session: null }, { canvas_block: 'gone' }]) expect(await notes(at(OLD), { ...opened(), ...run })).toEqual([]);
  });

  it('never fails, whatever Rex answers', async () => {
    const no = () => Promise.reject(new Error('x'));
    for (const plugins of [{}, 7, 'x', [null], [7], [plugin({ creators: 7, last_error: 'x' })], [plugin({ version: { a: 1 } })]]) expect(Array.isArray(await notes(at(plugins)))).toBe(true);
    for (const plugins of [{}, 7, 'x', [null], [7]]) expect(await notes(at(plugins))).toEqual([]);
    for (const what of [{ listBlocks: no }, { listBlocks: () => null }, { listBlocks: () => ({}) }, { serverStatus: no }, { serverStatus: () => null }, { serverStatus: () => 'x' }]) expect(await notes(at(OLD, what)), JSON.stringify(Object.keys(what))).toEqual([]);
    expect(await notes(at([plugin()], { offers: no as never }))).toHaveLength(1);
  });

  it.each(['listBlocks', 'serverStatus', 'offers'])('does not wait for a Rex that never answers (%s)', async (what) => {
    vi.useFakeTimers();
    try {
      let said: string[] | null = null;
      void notes(at([plugin()], { [what]: () => new Promise(() => {}) })).then((x) => (said = x));
      await vi.advanceTimersByTimeAsync(NOTES_MS - 1);
      expect(said).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(said).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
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
