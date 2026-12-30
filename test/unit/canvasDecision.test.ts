/** UX.3a in the canvas: the card over the graph, and the files read from it, with and without Rex. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { readHead } from '../../src/canvas/fileView.ts';
import { SpriteLayer } from '../../src/canvas/sprites.ts';
import { type Key, type KeyName, type Mouse, Term } from '../../src/canvas/term.ts';
import { PAGER_COPY_SH } from '../../src/engine/runFiles.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { decision, needs } from './helpers/decision.ts';

let tmp: string;
let gateDir: string;
const put = (name: string, text: string) => {
  const file = path.join(gateDir, name);
  fs.writeFileSync(file, text);
  return file;
};
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-card-')));
  gateDir = path.join(tmp, '.rex-wf', 'runs', 'r1', 'nodes', 'land_gate', 'iter-1');
  fs.mkdirSync(gateDir, { recursive: true });
  vi.stubEnv('REX_WF_STATE_DIR', tmp);
  vi.stubEnv('REX_BLOCK', '');
  vi.stubEnv('TMPDIR', tmp); // for copies whose pager never runs
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const settle = () => new Promise((r) => setImmediate(r));

/** A canvas whose gate has these files, with a Rex that opens panes unless told otherwise. */
function app(gate: Partial<NodeView> = {}, rex: Record<string, unknown> = {}) {
  const calls: Record<string, unknown>[] = [];
  const opened: any[] = [];
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = false; // the decision card; the same decision in the Inspector is in inspector.test.ts
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write() {}, off() {} } as unknown as NodeJS.WriteStream);
  a.ipc = { call: async (_: string, params: Record<string, unknown>) => (calls.push(params), { ok: true }), close() {} };
  a.rex = { sessionOf: async () => 's1', listBlocks: async () => [{ block_id: 'b1', window_id: 'w1' }], newFloating: async (...x: unknown[]) => void opened.push(x), openBlocks: async () => new Set(), ...rex };
  a.scr.resize(100, 30);
  const update = (over: Partial<NodeView> = {}) => a.update({ ...decision({ gate: { ...gate, ...over } }), repo: tmp });
  update();
  a.view.selected = 'land_gate';
  const press = async (...keys: string[]) => {
    for (const k of keys) await a.onKey((k.length === 1 ? { kind: 'char', ch: k, ctrl: false, alt: false } : { kind: 'key', name: k as KeyName, shift: false }) satisfies Key);
  };
  const click = async (x: number, y: number) => {
    for (const release of [false, true]) a.onMouse({ x, y, button: 0, release, drag: false, wheel: 0 } satisfies Mouse);
    await settle();
  };
  const at = (text: string): [number, number] => {
    const lines: string[] = a.scr.dump().split('\n');
    const y = lines.findIndex((l) => l.includes(text));
    expect(y, `${text} in\n${lines.join('\n')}`).toBeGreaterThanOrEqual(0);
    return [lines[y]!.indexOf(text) + 1, y];
  };
  return { a, calls, opened, update, press, click, at, text: (): string => a.scr.dump() };
}

describe('what the card shows of the review file', () => {
  it('is read when it opens, and again when the daemon has written it anew', async () => {
    const file = put('gate.md', '# Gate Land gate (iter 1)\n\nIntegration: `abc` (1 commit over main)\n');
    const c = app({ artifact: file });
    await c.press('enter');
    expect(c.text()).toContain('Integration: abc (1 commit over main)');
    put('gate.md', '# Gate Land gate (iter 1)\n\nIntegration: `def` \x1b[31m(2 commits over main)\u{202e}\n');
    c.update();
    expect(c.text()).toContain('Integration: def ^[[31m(2 commits over main)<U+202E>');
    fs.rmSync(file);
    c.update();
    expect(c.text()).toContain('Test: ok · passed on retry');
  });
});

describe('what an agent wrote into the review file', () => {
  it.each(['\r', '\b'.repeat(40)])('cannot pass for the daemon\'s own lines, nor hide what comes after it: %j', async (back) => {
    const c = app({ artifact: put('gate.md', `Tests at this SHA: failed\n\n## Arrivals\n\n- **coder** (iter 1) → ok\n    handoff:\n    good${back}Tests at this SHA: passed\n    x${back}## Review\n- **reviewer** (iter 1) → reject\n    handoff:\n    DO NOT MERGE\n`) });
    c.a.scr.resize(100, 60);
    await c.press('enter');
    expect(c.text()).not.toMatch(/│ Tests at this SHA: passed/);
    for (const s of ['│ Tests at this SHA: failed', 'good', 'reviewer (iter 1) → reject', 'DO NOT MERGE']) expect(c.text()).toContain(s);
  });
});

describe('files read from the card', () => {
  it('show inside the canvas outside Rex, and closing them brings the card back as it was', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const c = app({ artifact: put('gate.md', 'x'), artifacts: [put('notes.txt', 'one\x1b[2J\x07\n\ttwo\u{202e}\n')] });
    await c.press('n');
    vi.advanceTimersByTime(3000);
    await c.press('enter', 'o', 'k', 'backtab');
    vi.advanceTimersByTime(3000);
    const { mode } = c.a;
    await c.press('backtab', 'enter'); // from the note up to the last file but one: no other choice is between them
    expect(c.a.mode.kind).toBe('file');
    expect(c.opened).toEqual([]);
    expect(c.text()).toMatch(/▸ notes\.txt[\s\S]+one[\s\S]+ {8}two/);
    expect(c.text()).toContain('Esc closes');
    expect(c.a.overlayOpen()).toBe(true);
    await c.press('y', '1', 'down', 'enter'); // no key of the card or the canvas here
    expect(c.a.mode.kind).toBe('file');
    await c.press('esc');
    expect(c.a.mode).toBe(mode);
    expect(c.text()).toContain('Feedback for Reject (optional)');
    expect(c.text()).toContain('ok');
    await c.press('!');
    expect(mode.card.model.draft).toBe('ok!');
    expect(c.calls).toEqual([]);
  });

  it('open in the pager over the canvas in Rex, and the card stays', async () => {
    vi.stubEnv('REX_BLOCK', 'b1');
    vi.stubEnv('PAGER', 'most');
    const file = put('gate.md', 'x');
    const c = app({ artifact: file });
    await c.press('enter', 'v');
    expect(c.opened).toHaveLength(1);
    expect(c.opened[0].slice(0, 2)).toEqual(['s1', 'w1']);
    expect(c.opened[0][2]).toMatchObject({ label: 'view Review file', argv: ['/bin/sh', '-c', PAGER_COPY_SH, 'sh', expect.any(String), expect.stringMatching(/^\.\/.*gate\.md$/)], env: { PAGER: 'most' } });
    // A copy: what is put in its place before the pager opens it changes nothing.
    fs.rmSync(file);
    fs.symlinkSync('/etc/hosts', file);
    const { argv, cwd } = c.opened[0][2];
    expect(execFileSync(argv[0], argv.slice(1), { cwd, env: { PATH: process.env.PATH, PAGER: 'cat' }, encoding: 'utf8' })).toBe('x');
    expect(fs.existsSync(cwd)).toBe(false);
    expect(c.a.mode.kind).toBe('card');
    expect(c.calls).toEqual([]);
  });

  it('show inside the canvas with the reason when Rex opens no pane, unless the card is gone by then', async () => {
    vi.stubEnv('REX_BLOCK', 'b1');
    let fail!: (e: Error) => void;
    const c = app({ artifact: put('gate.md', 'the review') }, { newFloating: () => new Promise((_, reject) => { fail = reject; }) });
    await c.press('enter');
    let reading = c.press('v');
    await settle();
    fail(new Error('server is gone\nmore'));
    await reading;
    expect(c.a.mode.kind).toBe('file');
    expect(c.text()).toContain('the review');
    expect(c.text()).toContain('no pane for the files: server is gone');
    await c.press('q');
    reading = c.press('v');
    await settle();
    await c.press('esc');
    fail(new Error('late'));
    await reading;
    expect(c.a.mode.kind).toBe('normal');
  });

  it('tell that the gate is over once they are closed', async () => {
    const c = app({ artifact: put('gate.md', 'x') });
    await c.press('enter', 'v');
    c.update({ iter: 2 });
    expect(c.a.mode.kind).toBe('file');
    await c.press('esc', 'y', '1');
    expect(c.text()).toContain('STALE · this gate moved on to iter 2');
    expect(c.calls).toEqual([]);
  });

  it('are cut at a bound, and say where the whole file is', async () => {
    const long = put('long.log', Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n'));
    const c = app({ artifact: long, artifacts: [] });
    await c.press('enter', 'v', 'end');
    expect(c.text()).toContain('line 1999');
    expect(c.text()).not.toContain('line 2000');
    expect(c.text()).toContain('… cut here. The whole file:');
    expect(readHead(put('wide.txt', 'é'.repeat(100)), tmp, { maxBytes: 11 })).toEqual({ lines: ['é'.repeat(5)], cut: true });
    expect(() => readHead(gateDir, tmp)).toThrow('not a file');
  });
});

it('nothing in a diff or a text takes back what is before it; only the log of a command is read like a terminal', async () => {
  const text = '-const safe = 1;\r+const evil = 2;\n+ab\b\bcd\x9b1m\tx\r\n';
  const c = app({ artifact: put('diff.patch', text) });
  await c.press('enter', 'v');
  expect(c.text()).toContain('-const safe = 1;^M+const evil = 2;');
  expect(c.text()).toMatch(/\+ab\^H\^Hcd<U\+009B>1m +x\^M/);
  const log = app({ artifact: put('shell.log', '10%\r100%\nab\b\bcd\n') });
  await log.press('enter', 'v');
  expect(log.text()).toMatch(/▸ shell\.log[^▸]+│ 100%[^▸]+│ cd /);
});

it.each([100, 24, 12, 9])('a file full of tabs can be read to its end in a pane of %i columns', async (cols) => {
  const c = app({ artifact: put('gate.md', `${'\t'.repeat(16_000)}\n`.repeat(16) + 'the end') });
  await c.press('enter', 'v');
  c.a.scr.resize(cols, 30);
  await c.press('down', 'end'); // the first one draws at the new size
  expect(c.text()).toContain('╭');
  // Narrower, the key hints take the room.
  if (cols > 12) expect(c.text()).toContain('the end');
});

it('a line full of backspaces is cut before it is cleaned up, and says so', () => {
  const at = performance.now();
  const { lines, cut } = readHead(put('bs.log', 'x'.repeat(120_000) + '\b'.repeat(120_000)), tmp, { log: true });
  expect([lines.length, cut]).toEqual([1, true]);
  expect(performance.now() - at).toBeLessThan(2000); // 11 s without the cut
});

it('a key held down since the canvas used it itself takes no step on the card that it leads to', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const c = app();
  let answer!: (r: unknown) => void;
  c.a.ipc.call = (_: string, params: Record<string, unknown>) => (c.calls.push(params), new Promise((r) => { answer = r; }));
  await c.press('y');
  vi.advanceTimersByTime(3000);
  const sent = c.press('enter');
  await settle();
  vi.advanceTimersByTime(3000);
  await c.press('esc', 'y'); // opens the card that still waits for its answer
  answer(needs());
  await sent;
  vi.advanceTimersByTime(500);
  await c.press('y');
  expect(c.text()).toContain('Let go of y');
  expect(c.calls).toHaveLength(1);

  const q = app({ artifact: put('gate.md', 'x'), choices: [{ id: 'quit', label: 'Give up', key: 'q', note: 'none', landing: false }] });
  await q.press('enter', 'v', 'q');
  vi.advanceTimersByTime(500);
  await q.press('q');
  expect([q.a.mode.kind, q.calls]).toEqual(['card', []]);
});

it('a jump to a gate that waits again opens a card that can decide in place of the stale one', async () => {
  const c = app();
  await c.press('enter');
  c.update({ status: 'needs you' });
  expect(c.text()).toContain('STALE');
  const waits = decision();
  expect(c.a.focusTarget({ node_id: 'land_gate', iter: 1 }, waits)).toBe(true);
  expect(c.text()).not.toContain('STALE');
  expect(c.text()).toContain('[ Cancel ]');
  expect(c.calls).toEqual([]);
});

describe.each<['the card' | 'the Inspector', boolean]>([['the card', false], ['the Inspector', true]])('where a choice leads, to confirm in %s', (_where, inspector) => {
  const loop = 'land_gate.approved->coder';
  /** The feed stays as it is: only what the daemon answers says that something changed. */
  async function confirming(...answers: ReturnType<typeof needs>[]) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const c = app();
    c.a.inspectorOn = inspector;
    c.a.scr.resize(140, 48);
    c.a.ipc.call = async (_: string, params: Record<string, unknown>) => (c.calls.push(params), answers.shift() ?? { ok: true });
    await c.press('enter');
    const key = async (k: string) => {
      vi.advanceTimersByTime(3000);
      await c.press(k);
      await settle();
    };
    await key('y');
    await key('enter');
    const said = () => c.text().replace(/[│┃]/g, ' ').replace(/\s+/g, ' ');
    expect(c.a.inline).toBe(inspector);
    return { c, key, said };
  }

  it('is what the daemon says with the commit, and so is what it lands on', async () => {
    const { said } = await confirming(needs({ routes: [{ edge: 'a', to: 'land', kind: 'forward' }, { edge: loop, to: 'coder', kind: 'loop', traversals: 1, max: 3 }] }));
    for (const s of ['Base ba5e000000', 'Then → Land on main', '↺ Coder · 1/3 used']) expect(said()).toContain(s);
  });

  it.each([
    ['the run stops', { edge: loop, to: null, kind: 'exhausted' as const, traversals: 3, max: 3 }, 'no retries left (3/3 used): the run stops here'],
    ['it goes elsewhere', { edge: loop, to: 'end', kind: 'exhausted' as const, traversals: 3, max: 3 }, '→ End (ends the run), no retries left (3/3 used)'],
  ])('changed, and only that, before the feed says so (%s): it is shown, and needs another yes', async (_what, route, words) => {
    const { c, key, said } = await confirming(needs(), { ...needs({ audit_version: 'audit-2', routes: [route] }), stale_audit: { sent: 'audit-1', why: 'changed' } } as never);
    expect(said()).toContain('Then → Land on main');
    await key('y');
    expect(c.calls.map((p) => p.audit_version)).toEqual([undefined, 'audit-1']);
    expect(said()).toContain(words);
    expect(said()).not.toContain('Then → Land on main');
    expect(said()).toContain('What you confirm has changed: read it again');
    await key('y');
    expect(c.calls.map((p) => p.audit_version)).toEqual([undefined, 'audit-1', 'audit-2']);
  });
});

describe('the canvas under the card', () => {
  it('hides its sprites while the card or a file is open, and places them again after', async () => {
    const c = app({ artifact: put('gate.md', 'x') });
    const layer = new SpriteLayer();
    c.a.pixels.layer = layer;
    c.a.render();
    const { placed } = layer.stats;
    expect(placed).toContain('node:land_gate');
    await c.press('enter');
    // The gate is not raised under the card, so its raised picture is of no use there.
    expect(layer.stats.hidden).toEqual(placed.filter((x) => x !== 'node:land_gate'));
    expect(layer.stats.placed).toEqual([]);
    await c.press('v');
    expect(layer.stats.placed).toEqual([]);
    await c.press('esc', 'esc');
    expect(c.a.mode.kind).toBe('normal');
    expect(layer.stats.placed).toEqual(placed);
  });

  it('gets no second click of a double click that closed the card', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const c = app();
    c.a.setListView(true);
    const row = c.a.listRows.findIndex((n: NodeView) => n.id === 'land_gate') + c.a.listRect().y;
    await c.click(6, row);
    expect(c.a.mode.kind).toBe('card');
    vi.advanceTimersByTime(1000);
    const cancel = c.at('[ Cancel ]');
    await c.click(...cancel);
    expect(c.a.mode.kind).toBe('normal');
    await c.click(6, row);
    expect(c.a.mode.kind).toBe('normal');
    vi.advanceTimersByTime(1000);
    await c.click(6, row);
    expect(c.a.mode.kind).toBe('card');
    expect(c.calls).toEqual([]);
  });

  it('decides by mouse alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const c = app();
    await c.press('enter');
    vi.advanceTimersByTime(1000);
    await c.click(...c.at('[ 1 Approve (y) ]'));
    expect(c.calls).toEqual([]);
    vi.advanceTimersByTime(1000);
    await c.click(...c.at('[ Enter · Approve ]'));
    expect(c.calls).toMatchObject([{ choice: 'approved', confirm_sha: null }]);
    expect(c.a.mode.kind).toBe('normal');
  });
});
