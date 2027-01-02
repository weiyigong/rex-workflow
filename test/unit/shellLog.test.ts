/** 3c.1: following a running command's log, in its own pane or inline in the canvas. */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { LogView } from '../../src/canvas/logView.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { type Key, type KeyName, Term } from '../../src/canvas/term.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import { LogTail, plainLine, shellProgress } from '../../src/engine/shellLog.ts';
import type { RunEvent } from '../../src/schema/events.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';

let tmp: string;
let paths: RunPaths;
const LIVE = process.pid;
/** A pid that existed and is gone. */
let dead: number;
beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-log-'));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
  paths = new RunPaths(tmp, 'r1');
  fs.mkdirSync(paths.engineDir, { recursive: true });
  const c = spawn('/usr/bin/true');
  dead = c.pid!;
  await new Promise((r) => c.on('exit', r));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
type Ev = Record<string, unknown> & { t: string };
const events = (...evs: Ev[]) => evs.map((e, i) => ({ node: 'build', iter: 1, at: at(i), ...e })) as unknown as RunEvent[];
const record = (...evs: Ev[]) => fs.writeFileSync(paths.eventsFile, events(...evs).map((e) => JSON.stringify(e) + '\n').join(''));
const iterDir = (iter = 1) => {
  const d = paths.iterDir('build', iter);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const log = (text: string, iter = 1) => fs.appendFileSync(path.join(iterDir(iter), 'shell.log'), text);
const started = (pid = LIVE, iter = 1): Ev => ({ t: 'shell_started', pid, iter });
const done = (exit_code: number | null, timed_out = false): Ev => ({ t: 'shell_done', exit_code, timed_out });

/** A step's own program writes in its folder, so what is there under the name of the log may be anything. */
describe('a log that is no log', () => {
  const file = () => path.join(iterDir(), 'shell.log');
  const secret = () => (fs.writeFileSync(path.join(tmp, 'secret'), 'the secret\n'), path.join(tmp, 'secret'));
  const fifo = (f: string) => expect(spawnSync('/usr/bin/mkfifo', [f]).status).toBe(0);
  const text = (v: LogView) => drawn(v, 80).join('\n');

  it.each([
    ['a link out of the run', () => fs.symlinkSync(secret(), file()), 'outside the run'],
    ['a link to a file of the run', () => (fs.writeFileSync(path.join(iterDir(), 'x'), 'the secret\n'), fs.symlinkSync(path.join(iterDir(), 'x'), file())), 'a link'],
    ['a FIFO', () => fifo(file()), 'not a file'],
    ['a folder', () => fs.mkdirSync(file()), 'not a file'],
    ['in a folder that is a link', () => {
      fs.rmSync(iterDir(), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'other'));
      fs.writeFileSync(path.join(tmp, 'other', 'shell.log'), 'the secret\n');
      fs.symlinkSync(path.join(tmp, 'other'), paths.iterDir('build', 1));
    }, 'outside the run'],
  ])('%s is not read, and waited for by nobody', (_n, make, why) => {
    record(started());
    file();
    make();
    const v = new LogView(paths, 'build', 1, 'Build');
    v.poll();
    expect(text(v)).toContain(`the log is ${why}`);
    expect(text(v)).not.toContain('the secret');
  });

  it('nor one that becomes so while it is followed; what was read stays, and it goes on once it is one again', () => {
    for (const swap of [() => fs.symlinkSync(secret(), file()), () => fifo(file())]) {
      record(started());
      fs.writeFileSync(file(), 'mine\n');
      const v = new LogView(paths, 'build', 1, 'Build');
      v.poll();
      expect(text(v)).toContain('mine');
      fs.rmSync(file());
      swap();
      expect(v.poll()).toBe(true);
      expect(text(v)).toContain('mine');
      expect(text(v)).toContain('the log is');
      expect(text(v)).not.toContain('the secret');
      fs.rmSync(file());
      fs.writeFileSync(file(), 'mine\nmore\n');
      v.poll();
      expect(text(v)).toContain('more');
      expect(text(v)).not.toContain('the log is');
      fs.rmSync(file());
    }
  });

  it('the exit code is not read through a link or from a FIFO either', () => {
    record(started(dead));
    fifo(path.join(iterDir(), 'shell.exit'));
    expect(text(new LogView(paths, 'build', 1, 'Build'))).toContain('no exit code');
  });
});

describe('plainLine', () => {
  it.each([
    ['colour', '\x1b[1;31mred\x1b[0m text', 'red text'],
    ['cursor moves and clears', 'a\x1b[2J\x1b[10;5Hb\x1b[?1049l', 'ab'],
    ['window title, ended by BEL or ST', '\x1b]0;evil\x07x\x1b]2;evil\x1b\\y', 'xy'],
    ['an OSC that never ends', 'x\x1b]52;c;ZXZpbA==', 'x'],
    ['Kitty graphics and DCS', 'x\x1b_Ga=d\x1b\\y\x1bP1$qm\x1b\\z', 'xyz'],
    ['8-bit controls', 'a\x9b31mb\x9d0;t\x9cc', 'abc'],
    ['a progress bar', '10%\r50%\r100%', '100%'],
    ['CRLF', 'line\r', 'line'],
    ['overstrike', 'b\x08bo\x08ol\x08ld', 'bold'],
    ['a backspace over an emoji', 'a🎨\x08b', 'ab'],
    ['a backspace over an emoji of several parts', 'a👩‍💻\x08b', 'ab'],
    ['a backspace over a letter with an accent of its own', 'ae\u0301\x08b', 'ab'],
    ['more backspaces than characters', 'ab\x08\x08\x08c', 'c'],
    ['tabs', 'a\tb', 'a       b'],
    ['a reordering mark', 'a\u{202e}b', 'ab'],
    ['ordinary text', 'héllo 世界 ✓', 'héllo 世界 ✓'],
  ])('%s', (_what, raw, want) => expect(plainLine(raw)).toBe(want));

  it('leaves no control character, whatever comes in', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const bits = ['\x1b', '[', ']', 'P', '_', '\\', '\x07', '\r', '\x08', '\x9b', '\x9c', 'm', '3', ';', 'x', '\x00', '\x7f'];
    for (let i = 0; i < 2000; i++) {
      const s = Array.from({ length: 12 }, () => bits[rnd(bits.length)]).join('');
      expect(plainLine(s), JSON.stringify(s)).toMatch(/^[\x20-\x7e]*$/);
    }
  });
});

describe('LogTail', () => {
  it('waits for the file, then follows it, joining split lines and split characters', () => {
    const t = new LogTail(path.join(iterDir(), 'shell.log'));
    expect(t.poll()).toBe(false);
    expect(t.exists).toBe(false);
    log('');
    expect(t.poll()).toBe(true);
    expect([t.exists, t.lines]).toEqual([true, []]);
    log('one\ntw');
    expect(t.poll()).toBe(true);
    expect(t.lines).toEqual(['one', 'tw']);
    expect(t.poll()).toBe(false);
    const e = Buffer.from('é');
    fs.appendFileSync(t.file, Buffer.concat([Buffer.from('o '), e.subarray(0, 1)]));
    t.poll();
    fs.appendFileSync(t.file, Buffer.concat([e.subarray(1), Buffer.from('\nthree\n')]));
    t.poll();
    expect(t.lines).toEqual(['one', 'two é', 'three']);
  });

  it('strips an escape sequence that arrives in two reads', () => {
    const t = new LogTail(path.join(iterDir(), 'shell.log'));
    log('a\x1b[3');
    t.poll();
    log('1mb\n');
    t.poll();
    expect(t.lines).toEqual(['ab']);
  });

  it('holds only the end of a large log, both when it opens one and when it grows', () => {
    const t = new LogTail(path.join(iterDir(), 'shell.log'), { maxBytes: 1000, maxLines: 20 });
    log(Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join(''));
    t.poll();
    expect(t.cut).toBe(true);
    expect(t.lines).toHaveLength(20);
    expect(t.lines.at(-1)).toBe('line 4999');
    expect(t.lines[0]).toBe('line 4980');
    log(Array.from({ length: 5000 }, (_, i) => `more ${i}\n`).join(''));
    t.poll();
    expect(t.lines).toHaveLength(20);
    expect(t.lines.at(-1)).toBe('more 4999');
  });

  it('keeps a line without an end bounded', () => {
    const t = new LogTail(path.join(iterDir(), 'shell.log'));
    for (let i = 0; i < 5; i++) {
      log('x'.repeat(20_000));
      t.poll();
    }
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]!.length).toBeLessThanOrEqual(16 * 1024);
  });

  it('starts over when the file is replaced, and keeps its text when it is removed', () => {
    const t = new LogTail(path.join(iterDir(), 'shell.log'));
    log('old old old\n');
    t.poll();
    fs.writeFileSync(t.file, 'new\n');
    t.poll();
    expect(t.lines).toEqual(['new']);
    fs.rmSync(t.file);
    expect(t.poll()).toBe(false);
    expect(t.lines).toEqual(['new']);
  });
});

describe('shellProgress', () => {
  const of = (...evs: Ev[]) => shellProgress(events(...evs), iterDir(), 'build', 1);
  const exitFile = (s: string) => fs.writeFileSync(path.join(iterDir(), 'shell.exit'), s);
  const retried: Ev = { t: 'node_activated', iter: 2 };

  it.each<[string, () => ReturnType<typeof of>, string, string]>([
    ['not started', () => of({ t: 'node_activated' }), 'waiting', 'starting'],
    ['running', () => of(started()), 'running', 'running'],
    ['finished', () => of(started(), done(0)), 'ok', 'exit 0'],
    ['failed', () => of(started(), done(3)), 'failed', 'exit 3'],
    ['timed out', () => of(started(), done(null, true)), 'failed', 'timed out'],
    ['killed', () => of(started(), done(null)), 'failed', 'killed, no exit code'],
    ['finished with no daemon to log it', () => (exitFile('0\n'), of(started(dead))), 'ok', 'exit 0'],
    ['retried, being killed', () => of(started(), retried), 'running', 'running (iter 2 replaced it)'],
    ['retried, dead', () => of(started(dead), retried), 'stopped', 'killed: iter 2 replaced it'],
    ['run stopped, command goes on', () => of(started(), { t: 'run_stopped' }), 'running', 'running (the run was stopped)'],
    ['run stopped, then it finished', () => (exitFile('1\n'), of(started(dead), { t: 'run_stopped' })), 'failed', 'exit 1'],
    ['run stopped before it started', () => of({ t: 'node_activated' }, { t: 'run_stopped' }), 'stopped', 'never started: the run was stopped'],
    ['gone without a trace', () => of(started(dead)), 'failed', 'ended, no exit code'],
  ])('%s', (_what, get, state, text) => expect(get()).toMatchObject({ state, text }));

  it('is not touched by a later iteration of the same step, or by another step', () => {
    const p = of(started(), done(1), retried, started(LIVE, 2), { t: 'shell_done', iter: 2, exit_code: 0, timed_out: false }, { t: 'shell_done', node: 'other', exit_code: 9, timed_out: false });
    expect(p).toMatchObject({ text: 'exit 1', started_at: at(0), finished_at: at(1) });
  });
});

const k = (name: KeyName): Key => ({ kind: 'key', name, shift: false });
const c = (ch: string): Key => ({ kind: 'char', ch, ctrl: false, alt: false });
const drawn = (v: LogView, w = 60, h = 12, now = Date.parse(at(75))) => {
  const scr = new Screen(w, h);
  v.draw(scr, palette(true), { x: 0, y: 0, w, h }, now);
  return scr.dump().split('\n');
};

describe('LogView', () => {
  it('shows waiting, running with the time, and the final status, which stays', () => {
    record({ t: 'node_activated' });
    const v = new LogView(paths, 'build', 1, 'Build it');
    expect(drawn(v)[0]).toBe(' Build it iter 1  … starting');
    expect(drawn(v)[1]).toBe(' waiting for output…');
    record(started());
    log('hello\n');
    expect(v.poll()).toBe(true);
    expect(drawn(v)[0]).toBe(' Build it iter 1  ● running  1m15s');
    expect(drawn(v)[1]).toBe('hello');
    record(started(), done(2));
    log('bye\n');
    v.poll();
    for (let i = 0; i < 2; i++) {
      expect(drawn(v, 60, 12, Date.parse(at(9999)))[0]).toBe(' Build it iter 1  ✗ exit 2  1s');
      expect(drawn(v).slice(1, 3)).toEqual(['hello', 'bye']);
      expect(v.poll()).toBe(false);
    }
  });

  it('stays on its iteration when the step is retried', () => {
    record(started());
    log('first try\n');
    const v = new LogView(paths, 'build', 1, 'Build');
    record(started(dead), { t: 'node_activated', iter: 2 }, started(LIVE, 2));
    log('second try\n', 2);
    v.poll();
    const text = drawn(v).join('\n');
    expect(text).toContain('iter 1  ⊘ killed: iter 2 replaced it');
    expect(text).toContain('first try');
    expect(text).not.toContain('second try');
  });

  it('follows the end until scrolled back, then holds its place while the log grows', () => {
    record(started());
    log(Array.from({ length: 50 }, (_, i) => `l${i}\n`).join(''));
    const v = new LogView(paths, 'build', 1, 'Build');
    expect(drawn(v)[10]).toBe(`l49`);
    v.key(k('pgup'));
    expect(v.following).toBe(false);
    const held = drawn(v).slice(1, 11);
    log('more\n'.repeat(30));
    v.poll();
    expect(drawn(v).slice(1, 11)).toEqual(held);
    expect(drawn(v).at(-1)).toContain('[G] follow');
    v.key(c('G'));
    expect(v.following).toBe(true);
    expect(drawn(v)[10]).toBe('more');
    v.wheel(-1);
    expect(v.following).toBe(false);
    v.wheel(1);
    expect(v.following).toBe(true);
    v.key(k('home'));
    expect(drawn(v)[1]).toBe('l0');
  });

  it('wraps long lines, says when the start is not shown, and closes on q and Esc only', () => {
    record(started());
    log('a'.repeat(100) + '\n');
    const v = new LogView(paths, 'build', 1, 'Build');
    expect(drawn(v).slice(1, 3)).toEqual(['a'.repeat(59), 'a'.repeat(41)]);
    log('row\n'.repeat(6000));
    v.poll();
    expect(drawn(v, 160).at(-1)).toMatch(/only the end is shown · all of it: .*shell\.log$/);
    expect(['x', 'n', 'j'].map((x) => v.key(c(x)))).toEqual([null, null, null]);
    expect([v.key(c('q')), v.key(k('esc'))]).toEqual(['close', 'close']);
  });

  it('writes no control sequence of the log to the terminal', () => {
    record(started());
    log('\x1b[2J\x1b]0;owned\x07\x1b[?1049lsafe\x1b_Ga=d\x1b\\\n');
    const v = new LogView(paths, 'build', 1, 'Build');
    const scr = new Screen(60, 8);
    v.draw(scr, palette(true), { x: 0, y: 0, w: 60, h: 8 });
    const out = scr.flush();
    expect(out).toContain('safe');
    expect(out).not.toMatch(/\x1b\[2J|\x1b\]|\x1b_|1049/);
  });

  it('draws in any size', () => {
    record(started());
    log('x\n世界世界世界\n');
    const v = new LogView(paths, 'build', 1, 'A very long label for a step');
    for (const [w, h] of [[1, 1], [8, 3], [12, 4], [30, 5], [200, 60]] as const) expect(() => drawn(v, w, h)).not.toThrow();
  });
});

describe('the canvas', () => {
  const snap = (over: Partial<NodeView> = {}): RunSnapshot =>
    ({
      run_id: 'r1', repo: tmp, workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
      nodes: [{ id: 'build', type: 'shell', label: 'Build', status: 'working', iter: 2, ...over }],
      edges: [], holds: [], overrides: [], generation: 1,
    }) as RunSnapshot;
  function app(over: Partial<NodeView> = {}, rex: Record<string, unknown> = {}) {
    const a = new CanvasApp('r1') as any;
    a.inspectorOn = false; // with it, Enter on a finished step goes into the Inspector
    const opened: any[] = [];
    const viewed: string[] = [];
    a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write() {}, off() {} } as unknown as NodeJS.WriteStream);
    a.rex = { sessionOf: async () => 's1', listBlocks: async () => [{ block_id: 'b1', window_id: 'w1' }], newFloating: async (...x: unknown[]) => void opened.push(x), ...rex };
    a.ipc = { call: async () => ({ ok: true }), close() {} };
    a.read = async (n: NodeView) => void viewed.push(n.id);
    a.scr.resize(100, 24);
    a.update(snap(over));
    return { a, opened, viewed };
  }

  it('opens a floating pane on exactly the iteration that runs, with its settings', async () => {
    vi.stubEnv('REX_BLOCK', 'b1');
    const { a, opened, viewed } = app();
    await a.onKey(k('enter'));
    expect(viewed).toEqual([]);
    expect(opened).toHaveLength(1);
    const [session, win, spec] = opened[0];
    expect([session, win]).toEqual(['s1', 'w1']);
    expect(spec.argv.slice(1)).toEqual(['log', 'build', '--run', 'r1', '--iter', '2']);
    expect(spec.env).toMatchObject({ REX_WF_STATE_DIR: path.join(tmp, 'state'), REX_WF_NODE_BIN: process.execPath });
    expect(spec.keepOpen).toBeFalsy();
    expect(a.mode.kind).toBe('normal');
  });

  it.each([['in Rex', 'b1'], ['outside Rex', '']])('a log that leads out of the run opens nothing, %s, and says so', async (_n, self) => {
    vi.stubEnv('REX_BLOCK', self);
    fs.writeFileSync(path.join(tmp, 'secret'), 'the secret\n');
    const file = path.join(iterDir(2), 'shell.log');
    fs.symlinkSync(path.join(tmp, 'secret'), file);
    const { a, opened } = app();
    await a.onKey(k('enter'));
    expect([opened, a.mode.kind]).toEqual([[], 'normal']);
    expect(a.scr.dump()).toContain('shell.log is outside the run');
    fs.rmSync(file);
    if (!self) return;
    // Put there only while Rex says where the pane goes.
    a.rex.sessionOf = async () => (fs.symlinkSync(path.join(tmp, 'secret'), file), 's1');
    await a.onKey(k('enter'));
    expect([opened, a.mode.kind]).toEqual([[], 'normal']);
    expect(a.scr.dump()).not.toContain('the secret');
  });

  it.each(['ok', 'fail', 'needs you', 'cancelled'])('keeps the pager for a step that is %s', async (status) => {
    vi.stubEnv('REX_BLOCK', 'b1');
    const { a, opened, viewed } = app({ status });
    await a.onKey(k('enter'));
    expect([opened.length, viewed]).toEqual([0, ['build']]);
  });

  it('shows the log inline outside Rex, live, and closing it only closes the view', async () => {
    vi.stubEnv('REX_BLOCK', '');
    record(started(LIVE, 2));
    log('inline text\n', 2);
    const { a, opened } = app();
    await a.onKey(k('enter'));
    expect(opened).toEqual([]);
    expect(a.mode.kind).toBe('log');
    expect(a.scr.dump()).toContain('inline text');
    expect(a.scr.dump()).toContain('● running');
    expect(a.overlayOpen()).toBe(true);
    log('and more\n', 2);
    a.mode.view.poll();
    a.update(snap({ status: 'ok' })); // the canvas goes on underneath
    expect(a.scr.dump()).toContain('and more');
    await a.onKey(c('S')); // not a canvas key here
    expect(a.mode.kind).toBe('log');
    await a.onKey(k('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.scr.dump()).not.toContain('inline text');
  });

  it('falls back to the inline view, saying why, when Rex opens no pane', async () => {
    vi.stubEnv('REX_BLOCK', 'b1');
    const { a } = app({}, { newFloating: async () => { throw new Error('server is gone\nmore'); } });
    await a.onKey(k('enter'));
    expect(a.mode.kind).toBe('log');
    expect(a.scr.dump()).toContain('no pane for the log: server is gone');
    expect(a.scr.dump()).toContain('waiting for output…');
  });
});
