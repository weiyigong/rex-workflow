import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { connectDaemon } from '../../src/engine/ipcClient.ts';
import { Screen, charWidth, clusterWidth, fit, fitTail, textWidth, wrap } from '../../src/canvas/buffer.ts';
import { FileView } from '../../src/canvas/fileView.ts';
import { SpriteLayer } from '../../src/canvas/sprites.ts';
import { type Key, type Mouse, Term, cleanPaste, isPrintable } from '../../src/canvas/term.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { later, needs } from './helpers/decision.ts';

vi.mock('../../src/engine/ipcClient.ts', async (orig) => ({ ...(await orig<typeof import('../../src/engine/ipcClient.ts')>()), connectDaemon: vi.fn() }));

type Ev = { key: Key } | { mouse: Mouse } | { paste: string };

/** A Term that is never entered: feed() parses without touching any stream. */
function term(): { t: Term; evs: Ev[] } {
  const t = new Term({} as NodeJS.ReadStream, { write() {} } as unknown as NodeJS.WriteStream);
  const evs: Ev[] = [];
  t.on('key', (key) => evs.push({ key }));
  t.on('mouse', (mouse) => evs.push({ mouse }));
  t.on('paste', (paste) => evs.push({ paste }));
  return { t, evs };
}

const keyNames = (evs: Ev[]) =>
  evs.map((e) => ('key' in e ? (e.key.kind === 'key' ? e.key.name : `char:${e.key.ch}`) : 'mouse' in e ? `mouse:${e.mouse.x},${e.mouse.y}` : `paste:${e.paste}`));

describe('Term input parser', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('emits a lone Esc after a short wait', () => {
    const { t, evs } = term();
    t.feed('\x1b');
    expect(evs).toEqual([]);
    vi.advanceTimersByTime(50);
    expect(keyNames(evs)).toEqual(['esc']);
  });

  it('parses Esc followed by a mouse report in one read as Esc + click (no stray keys)', () => {
    const { t, evs } = term();
    t.feed('\x1b\x1b[<0;15;7M');
    expect(keyNames(evs)).toEqual(['esc', 'mouse:14,6']);
  });

  it('parses Esc followed by an arrow in one read as Esc + up', () => {
    const { t, evs } = term();
    t.feed('\x1b\x1b[A');
    expect(keyNames(evs)).toEqual(['esc', 'up']);
    t.feed('\x1b\x1bOB');
    expect(keyNames(evs)).toEqual(['esc', 'up', 'esc', 'down']);
  });

  it('joins escape sequences split across reads', () => {
    const { t, evs } = term();
    t.feed('\x1b');
    t.feed('[');
    t.feed('<0;3');
    t.feed(';4M');
    t.feed('\x1b[1;');
    t.feed('2A');
    vi.advanceTimersByTime(1000);
    expect(keyNames(evs)).toEqual(['mouse:2,3', 'up']);
    expect(evs[1]).toEqual({ key: { kind: 'key', name: 'up', shift: true, alt: false } });
  });

  it('never turns bytes of a malformed or unfinished CSI into keys', () => {
    const { t, evs } = term();
    t.feed('\x1b[1;5\x1b[A');
    expect(keyNames(evs)).toEqual(['up']);
    t.feed('\x1b[12;');
    vi.advanceTimersByTime(1000);
    expect(keyNames(evs)).toEqual(['up', 'esc']);
    t.feed('1');
    expect(keyNames(evs)).toEqual(['up', 'esc', 'char:1']);
  });

  it('maps Alt+key, Alt+Enter and Alt+Backspace without raw control characters', () => {
    const { t, evs } = term();
    t.feed('\x1bx');
    t.feed('\x1b\r');
    t.feed('\x1b\x7f');
    expect(evs).toEqual([
      { key: { kind: 'char', ch: 'x', ctrl: false, alt: true } },
      { key: { kind: 'key', name: 'enter', shift: false, alt: true } },
      { key: { kind: 'key', name: 'backspace', shift: false, alt: true } },
    ]);
  });

  it('turns a bracketed paste into one paste event, newlines included', () => {
    const { t, evs } = term();
    t.feed('\x1b[200~Please fix:\r1. tests\r2. naming\x1b[201~q');
    expect(keyNames(evs)).toEqual(['paste:Please fix:\r1. tests\r2. naming', 'char:q']);
  });

  it('handles a paste whose start and end markers are split across reads', () => {
    const { t, evs } = term();
    t.feed('\x1b[20');
    t.feed('0~abc\x1b[2');
    expect(evs).toEqual([]);
    t.feed('01');
    t.feed('~x');
    expect(keyNames(evs)).toEqual(['paste:abc', 'char:x']);
  });

  it('keeps ESC sequences inside a paste as text and ends an unterminated paste after a pause', () => {
    const { t, evs } = term();
    t.feed('\x1b[200~a\x1b[Ab');
    expect(evs).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(keyNames(evs)).toEqual(['paste:a\x1b[Ab']);
  });

  it('marks keys from a multi-key read without escapes as a burst (unbracketed paste)', () => {
    const { t, evs } = term();
    t.feed('ab\r');
    t.feed('\r');
    expect(evs.map((e) => 'key' in e && !!e.key.burst)).toEqual([true, true, true, false]);
  });

  it('Alt+_ / Alt+P / Alt+X / Alt+^ are keys, not the start of a string that swallows typing', () => {
    const { t, evs } = term();
    t.feed('\x1b_');
    t.feed('hello');
    t.feed('q');
    expect(keyNames(evs)).toEqual(['char:_', 'char:h', 'char:e', 'char:l', 'char:l', 'char:o', 'char:q']);
    expect(evs[0]).toEqual({ key: { kind: 'char', ch: '_', ctrl: false, alt: true } });
    evs.length = 0;
    for (const c of ['P', 'X', '^', '_']) {
      t.feed(`\x1b${c}`); // alone in a read: Alt+key after the short Esc wait
      vi.advanceTimersByTime(40);
    }
    expect(evs).toEqual(['P', 'X', '^', '_'].map((c) => ({ key: { kind: 'char', ch: c, ctrl: false, alt: true } })));
  });

  it('still drops late terminal replies (OSC, Kitty APC, DCS) outside a probe', () => {
    const { t, evs } = term();
    t.feed('\x1b]11;rgb:0000/0000/0000\x07a');
    t.feed('\x1b_Gi=31;OK\x1b\\b');
    t.feed('\x1bP>|kitty(0.40)\x1b\\c');
    expect(keyNames(evs)).toEqual(['char:a', 'char:b', 'char:c']);
  });

  it('an unterminated reply-like string ends after a fixed wait that new input cannot extend', () => {
    const { t, evs } = term();
    t.feed('\x1b_G');
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(50);
      t.feed('x');
    }
    // 500 ms of input later: the wait (200 ms) has long ended; it was Alt+_ and typed text after all.
    expect(keyNames(evs)[0]).toBe('char:_');
    expect(keyNames(evs).join('')).toContain('char:Gchar:x');
    expect(evs.filter((e) => 'key' in e && e.key.kind === 'key' && e.key.name === 'esc')).toEqual([]);
  });

  it('during a probe, ESC _ … ESC \\ is a reply even when it does not look like one', async () => {
    const t = new Term({} as NodeJS.ReadStream, { write() {} } as unknown as NodeJS.WriteStream);
    const evs: Key[] = [];
    t.on('key', (k) => evs.push(k));
    const p = t.probeGraphics(100);
    t.feed('\x1b_zz\x1b\\');
    t.feed('\x1b[?62;22c');
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(evs).toEqual([]);
  });

  it('a mode-2048 report emits the cell size before the resize', () => {
    const { t } = term();
    const order: string[] = [];
    t.on('cellsize', (c) => order.push(`cell:${c.w}x${c.h}`));
    t.on('resize', (r) => order.push(`resize:${r.cols}x${r.rows}`));
    t.feed('\x1b[48;40;80;1280;1290t');
    expect(order).toEqual(['cell:16.125x32', 'resize:80x40']);
  });

  it('cleans pasted and typed text for prompts', () => {
    expect(cleanPaste('a\r\nb\rc\td\x1b[1m\x07', true)).toBe('a\nb\nc d[1m');
    expect(cleanPaste('a\r\nb', false)).toBe('a b');
    expect(isPrintable('a')).toBe(true);
    expect(isPrintable('é')).toBe(true);
    for (const c of ['\r', '\x1b', '\x7f', '\x85', '']) expect(isPrintable(c)).toBe(false);
  });

  it('tells a key that was let go from one that is held down, where the terminal reports releases', () => {
    const { t, evs } = term();
    const seen = (bytes: string) => {
      evs.length = 0;
      t.feed(bytes);
      return evs.map((e) => ('key' in e ? e.key : e));
    };
    const y = { kind: 'char', ch: 'y', ctrl: false, alt: false };
    expect(seen('y')).toEqual([y]);
    expect(seen('y')).toEqual([y]);
    expect(seen('\x1b[121;1:3u')).toEqual([]);
    expect(seen('y')).toEqual([{ ...y, fresh: true }]);
    expect(seen('y')).toEqual([y]);
    // A release names the key without Shift.
    expect(seen('A\x1b[97;2:3u')).toEqual([{ ...y, ch: 'A' }]);
    expect(seen('A')).toEqual([{ ...y, ch: 'A', fresh: true }]);
  });

  it('says which keys the terminal reported as held down, and forgets their last release', () => {
    const { t, evs } = term();
    const states = (bytes: string) => {
      evs.length = 0;
      t.feed(bytes);
      return evs.map((e) => 'key' in e && [e.key.fresh, e.key.repeat]);
    };
    expect(states('\x1b[115;5u')).toEqual([[undefined, undefined]]);
    expect(states('\x1b[115;5:3u')).toEqual([]);
    for (const again of ['\x1b[115;5:2u', '\x1b[121;1:2u', '\x1b[13;1:2u', '\x1b[57400;1:2u', '\x1b[1;1:2B', '\x1b[5;1:2~', '\x1b[27;1:2u']) expect(states(again)).toEqual([[undefined, true]]);
    expect(states('\x1b[115;5u')).toEqual([[undefined, undefined]]);
  });

  it('tells a second Enter from a held one where its release is reported', () => {
    const { t, evs } = term();
    const enter = (bytes: string) => {
      evs.length = 0;
      t.feed(bytes);
      return evs.map((e) => 'key' in e && !!e.key.fresh);
    };
    for (const [press, release] of [['\r', '\x1b[13;1:3u'], ['\x1b[57414u', '\x1b[57414;1:3u']] as const) {
      expect(enter(press)).toEqual([false]);
      expect(enter(release)).toEqual([]);
      expect(enter(press)).toEqual([true]);
      expect(enter(press)).toEqual([false]);
    }
  });

  it('counts the key presses of a read, not its bytes, to tell keys typed ahead', () => {
    const bursts = (bytes: string) => {
      const { t, evs } = term();
      t.feed(bytes);
      return evs.map((e) => ('key' in e ? !!e.key.burst : null));
    };
    expect(bursts('A\x1b[97;2:3uy\x1b[121;1:3u')).toEqual([true, true]);
    expect(bursts('\x1b[115;5u\x1b[13;2u')).toEqual([true, true]);
    expect(bursts('\x1b[B\r')).toEqual([false, true]);
    expect(bursts('y\x1b[121;1:3u')).toEqual([false]);
    expect(bursts('\x1b[121;1:3uy')).toEqual([false]);
    expect(bursts('y\x1b[<0;3;3M\x1b[I')).toEqual([false, null]);
    expect(bursts('\x1b[200~ab\x1b[201~y')).toEqual([null, false]);
  });

  it('drops the rest of a read once a key left the terminal', () => {
    const input = { isTTY: false, setEncoding() {}, on() {}, off() {}, resume() {}, pause() {} } as unknown as NodeJS.ReadStream;
    const t = new Term(input, { write() {}, on() {}, off() {} } as unknown as NodeJS.WriteStream);
    const got: string[] = [];
    t.on('key', (k) => {
      if (k.kind === 'char') got.push(k.ch);
      if (got.length === 2) t.leave();
    });
    t.enter();
    t.feed('abcd');
    expect(got).toEqual(['a', 'b']);
  });

  it('reads the keys that a terminal with key releases sends in another form as the same keys', () => {
    const { t, evs } = term();
    t.feed('\x1b[27u\x1b[27;1:3u\x1b[99;5u\x1b[99;5:3u\x1b[9;2u\x1b[13;5u\x1b[127;3u\x1b[1;1:1A\x1b[1;1:2A\x1b[1;1:3A\x1b[5;1:3~\x1b[120;4u\x1b[121;9u\x1b[57441;2u\x1b[1114112u\x1b[27;129u');
    expect(keyNames(evs)).toEqual(['esc', 'char:c', 'backtab', 'enter', 'backspace', 'up', 'up', 'char:X', 'esc']);
    expect(evs[1]).toMatchObject({ key: { ctrl: true } });
    expect(evs[7]).toMatchObject({ key: { alt: true } });
  });

  it('reads the numeric keypad and Ctrl-[ as before in Rex, which then sends them as codes', () => {
    const { t, evs } = term();
    t.feed('\x1b[57414u\x1b[57414;1:2u\x1b[57414;1:3u\x1b[57400u\x1b[57400;1:3u\x1b[57400u\x1b[91;5u\x1b[91;5:3u\x1b[57409u\x1b[57419u\x1b[57426u\x1b[57427u\x1b[57358u');
    expect(keyNames(evs)).toEqual(['enter', 'enter', 'char:1', 'char:1', 'esc', 'char:.', 'up', 'delete']);
    expect(evs.map((e) => 'key' in e && e.key.kind === 'char' && !!e.key.fresh)).toEqual([false, false, false, true, false, false, false, false]);
  });

  it('asks for releases only when told to, on the alternate screen, and takes that back', () => {
    const written = (releases: boolean) => {
      const out: string[] = [];
      const t = new Term({ isTTY: false, setEncoding() {}, on() {}, off() {}, resume() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => out.push(s), on() {}, off() {} } as unknown as NodeJS.WriteStream, { releases });
      t.enter();
      t.leave();
      return out.join('');
    };
    expect(written(true)).toMatch(/\x1b\[\?1049h.*\x1b\[>2u.*\x1b\[<u.*\x1b\[\?1049l/s);
    expect(written(false)).not.toMatch(/\x1b\[[<>]\d*u/);
  });

  it('enter/leave cycles leave no listeners behind (Home re-enters terms in one process)', async () => {
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    const output = new PassThrough() as unknown as NodeJS.WriteStream;
    for (let i = 0; i < 12; i++) {
      const t = new Term(input, output);
      t.enter();
      t.leave();
    }
    for (const ev of ['error', 'resize']) expect(output.listenerCount(ev)).toBe(0);
    for (const ev of ['data', 'end', 'close']) expect(input.listenerCount(ev)).toBe(0);
  });
});

describe('charWidth / textWidth', () => {
  it('knows wide, narrow and zero-width code points', () => {
    for (const c of ['a', '─', '│', '◆', '◇', '◉', '⚠', '▶', '…', '✓', '✗', '·', 'é']) expect(charWidth(c), c).toBe(1);
    for (const c of ['中', '한', 'Ａ', '✅', '⭐', '⌛', '❌', '🚀', '😀', '🧪']) expect(charWidth(c), c).toBe(2);
    for (const c of ['\u200d', '\ufe0f', '\ufe0e', '\u0301', '\u200b', '\x1b', '\x85']) expect(charWidth(c), JSON.stringify(c)).toBe(0);
  });

  it('measures grapheme clusters', () => {
    expect(clusterWidth('e\u0301')).toBe(1);
    expect(clusterWidth('❤\ufe0f')).toBe(2);
    expect(clusterWidth('⌛\ufe0e')).toBe(1);
    expect(clusterWidth('👨\u200d👩\u200d👧')).toBe(2);
    expect(textWidth('cafe\u0301')).toBe(4);
    expect(textWidth('✅ tests')).toBe(8);
    expect(textWidth('plan 中文')).toBe(9);
  });

  it('fits, tail-fits and wraps by display width', () => {
    expect(fit('中文字', 4)).toBe('中…');
    expect(fit('hello', 5)).toBe('hello');
    expect(fit('hello!', 5)).toBe('hell…');
    expect(fitTail('abcdef', 4)).toBe('…def');
    expect(wrap('the quick brown fox', 10)).toEqual(['the quick', 'brown fox']);
    expect(wrap('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(wrap('a\nb', 10)).toEqual(['a', 'b']);
    expect(wrap('中文中文', 5)).toEqual(['中文', '中文']);
  });
});

describe('Screen diff', () => {
  it('re-positions the cursor after a wide glyph and skips its second cell', () => {
    const scr = new Screen(10, 1);
    expect(scr.text(0, 0, 'a中b')).toBe(4);
    const out = scr.flush();
    expect(out).toContain('a中\x1b[1;4Hb');
    expect(scr.dump()).toBe('a中b');
    expect(scr.flush()).toBe('');
  });

  it('re-positions after an emoji so the box border lands in its own column', () => {
    const scr = new Screen(12, 1);
    scr.text(0, 0, '│✅ ok│');
    expect(scr.dump()).toBe('│✅ ok│');
    const out = scr.flush();
    expect(out).toContain('│✅\x1b[1;4H ok│');
  });

  it('blanks the other half when one half of a wide glyph is overwritten', () => {
    const scr = new Screen(6, 1);
    scr.text(0, 0, 'a中b');
    scr.flush();
    scr.text(2, 0, 'x'); // right half of 中
    expect(scr.dump()).toBe('a xb');
    let out = scr.flush();
    expect(out).toMatch(/\x1b\[1;2H(\x1b\[[\d;]*m)? x/);
    scr.text(0, 0, '中');
    scr.flush();
    scr.put(0, 0, 'y'); // left half of 中
    expect(scr.dump()).toBe('y xb');
    out = scr.flush();
    expect(out).toContain('y ');
  });

  it('keeps zero-width marks with their base and drops control characters', () => {
    const scr = new Screen(8, 1);
    expect(scr.text(0, 0, 'cafe\u0301!')).toBe(5);
    expect(scr.dump()).toBe('cafe\u0301!');
    scr.clear();
    scr.text(0, 0, 'a\rb\x1bc');
    expect(scr.dump()).toBe('a?b?c');
  });

  it('does not split a wide glyph at the right edge', () => {
    const scr = new Screen(3, 1);
    expect(scr.text(0, 0, 'ab中')).toBe(2);
    scr.put(2, 0, '中');
    expect(scr.dump()).toBe('ab');
  });
});

// ---------------------------------------------------------------------------
// CanvasApp behaviour, driven through its private seams with a fake daemon and terminal.
// ---------------------------------------------------------------------------

type Call = { method: string; params: Record<string, unknown> };

function snap(nodes: Partial<NodeView>[], extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run_id: 'r1',
    repo: '/repo',
    workflow: 'wf',
    state: 'running',
    detail: '',
    rex_session: null,
    canvas_block: null,
    started_at: null,
    workflow_changed: false,
    nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'working', iter: 1, label: n.id ?? 'x', ...n }) as NodeView),
    edges: [],
    holds: [],
    overrides: [],
    generation: 1,
    ...extra,
  };
}

const GATE_CHOICES = [
  { id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: false },
  { id: 'rejected', label: 'Reject', key: 'n', note: 'optional', landing: false },
];

const gate = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ id: 'g', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES, ...over });
const shown = (a: any): string => a.scr.dump();

function app(): { a: any; calls: Call[]; out: string[] } {
  const calls: Call[] = [];
  const out: string[] = [];
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = false; // the decision card; the same decision in the Inspector is in inspector.test.ts
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => out.push(s), off() {} } as unknown as NodeJS.WriteStream);
  a.term.active = true; // as if entered, so leave() writes the restore sequence
  a.ipc = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { ok: true };
    },
    close() {},
  };
  a.scr.resize(100, 30);
  return { a, calls, out };
}

const ch = (c: string, extra: { ctrl?: boolean } = {}): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false, ...extra });
const named = (name: 'enter' | 'esc' | 'tab', extra: Partial<Extract<Key, { kind: 'key' }>> = {}): Key => ({ kind: 'key', name, shift: false, ...extra });

describe('CanvasApp', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] })); // for later()
  afterEach(() => vi.useRealTimers());

  it('offers Resume only for a dead / never-started agent with a session id; Restart fresh stays [2]', async () => {
    const { a } = app();
    const items = (n: Partial<NodeView>) => {
      a.mode = { kind: 'normal' };
      a.update(snap([{ id: 'w', status: 'needs you', ...n }]));
      a.view.selected = 'w';
      a.recoverMenu();
      return a.mode.items.map((i: { label: string }) => i.label) as string[];
    };
    expect(items({ session_id: 's1', holds: [{ id: 'h', reason: 'dead_agent', detail: '' }] })[0]).toBe('Resume session (same session, full launch flags)');
    expect(items({ session_id: 's1', holds: [{ id: 'h', reason: 'startup_timeout', detail: '' }] })[0]).toMatch(/^Resume session \(/);
    expect(items({ session_id: 's1', status: 'working' })).toEqual(['Resume session — not available', 'Restart fresh from disk (new session)']);
    expect(items({ session_id: 's1', holds: [{ id: 'h', reason: 'no_done_after_nudge', detail: '' }] })[0]).toBe('Resume session — not available');
    expect(items({ session_id: null, holds: [{ id: 'h', reason: 'dead_agent', detail: '' }] })[0]).toBe('Resume session — not available');
    expect(a.mode.title).toBe('Recover w');
  });

  it('offers Retry on a finished node whose routing stopped, even with its hold cleared', async () => {
    const { a } = app();
    const items = (n: Partial<NodeView>) => {
      a.mode = { kind: 'normal' };
      a.update(snap([{ id: 'w', status: 'error', holds: [], ...n }]));
      a.view.selected = 'w';
      a.recoverMenu();
      return (a.mode.items ?? []).map((i: { label: string }) => i.label) as string[];
    };
    expect(items({ type: 'shell', rerunnable: true })).toContain('Retry the command');
    expect(items({ type: 'shell', rerunnable: false })).not.toContain('Retry the command');
    expect(items({ type: 'agent', rerunnable: true })).toEqual(expect.arrayContaining(['Retry (same task)', 'Restart fresh from disk (new session)']));
    expect(items({ type: 'agent', slot: 's', rerunnable: true })).toContain('Retry (run the same task again in the bound pane)');
  });

  it('opens the card by Enter or a choice key without deciding, and decides the iteration that it shows', async () => {
    for (const key of [named('enter'), ch('y')]) {
      const { a, calls } = app();
      a.update(snap([gate()]));
      await a.onKey(key);
      expect(shown(a)).toContain('Your decision · g · iter 1');
      await a.onKey(named('enter')); // the same key again, or held down
      expect(calls).toEqual([]);
      later();
      await a.onKey(ch('y')); // it was selected already where this key opened the card
      expect(calls).toEqual([]);
      await a.onKey(named('enter', { fresh: true }));
      expect(calls).toEqual([{ method: 'gate_decide', params: { run_id: 'r1', node: 'g', iter: 1, choice: 'approved', note: null, confirm_sha: null, expected_repo: '/repo', expected_started_at: '' } }]);
      expect(a.mode.kind).toBe('normal');
      expect(a.message.text).toBe('g: Approve');
    }
  });

  it('a card on an iteration that is over says so, keeps the text in sight, and never decides the next one', async () => {
    const { a, calls } = app();
    a.update(snap([gate()]));
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    for (const c of 'mine') await a.onKey(ch(c));
    a.update(snap([gate({ iter: 2 })]));
    expect(shown(a)).toContain('STALE · this gate moved on to iter 2');
    expect(shown(a)).toContain('mine');
    for (const key of [ch('y'), ch('1'), named('enter'), ch('s', { ctrl: true })]) await a.onKey(key);
    expect(calls).toEqual([]);
    await a.onKey(named('esc'));
    later();
    // Opened on iter 2: a new card, without that text, and the decision carries iter 2.
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    expect(shown(a)).not.toContain('mine');
    await a.onKey(ch('s', { ctrl: true }));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'g', iter: 2, choice: 'rejected', note: null } }]);
  });

  it('keeps pasted and typed newlines in the feedback, filters control characters, and keeps it while the card is closed', async () => {
    const { a, calls } = app();
    a.update(snap([gate()]));
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    a.onPaste('Please fix:\r\n1. tests\x1b');
    await a.onKey(named('enter'));
    await a.onKey({ kind: 'char', ch: '\x7f', ctrl: false, alt: true });
    await a.onKey(ch('2'));
    await a.onKey(named('enter', { burst: true }));
    await a.onKey(named('esc'));
    expect(a.mode.card.model.phase.kind).toBe('choosing');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    a.update(snap([gate()]));
    later();
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    expect(shown(a)).toContain('1. tests');
    await a.onKey(ch('s', { ctrl: true }));
    expect(calls.map((c) => c.params.note)).toEqual(['Please fix:\n1. tests\n2']);
    // Decided: nothing of it is left for another time.
    a.update(snap([gate()]));
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    expect(shown(a)).toContain('Feedback for Reject');
    expect(shown(a)).not.toContain('1. tests');
  });

  it('a letter of the canvas is no choice, on the graph, in the list or on the card; its digit is', async () => {
    for (const list of [false, true]) for (const key of ['a', 'd', 'i', 'v', 'p', 'r']) {
      const { a, calls } = app();
      a.update(snap([gate({ choices: [{ id: 'odd', label: 'Odd one', key, note: 'none', landing: false }] })]));
      if (list) await a.onKey(ch('L'));
      for (let i = 0; i < 2; i++) {
        later();
        await a.onKey(ch(key));
      }
      if (a.mode.kind !== 'card') await a.onKey(named('enter'));
      expect(a.mode.kind, key).toBe('card');
      expect(shown(a)).toContain('[ 1 Odd one ]');
      for (let i = 0; i < 2; i++) {
        later();
        await a.onKey(ch(key));
      }
      expect(calls.filter((c) => c.method === 'gate_decide'), `${key}, list ${list}`).toEqual([]);
      if (a.mode.kind === 'file') await a.onKey(named('esc'));
      later();
      await a.onKey(ch('1'));
      await a.onKey(named('enter'));
      expect(calls.at(-1)).toMatchObject({ method: 'gate_decide', params: { choice: 'odd' } });
    }
  });

  it('moves the selection to a newly urgent node only when idle, and only selects it', async () => {
    const { a, calls } = app();
    a.update(snap([{ id: 'w' }, gate({ status: 'not reached' })]));
    a.select('w');
    a.lastInputAt = Date.now(); // the user just typed
    a.update(snap([{ id: 'w' }, gate()]));
    expect(a.current()).toBe('w');
    expect(a.pendingUrgent).toBe('g');
    a.lastInputAt = Date.now() - 10_000; // idle now
    expect(a.maybeFollow()).toBe(true);
    expect([a.current(), a.view.selected]).toEqual(['g', null]); // it follows: that is no selection of the user's
    expect(a.mode.kind).toBe('normal');
    await a.onKey(ch('y')); // meant for something else, perhaps
    expect(calls).toEqual([]);
    expect(shown(a)).toContain('[ Enter · Approve ]');
    expect(a.mode.card.using).toBe('pick:approved');
    later();
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    await a.onKey(named('enter'));
    expect(calls).toHaveLength(1);
  });

  it('does not move away from a selected urgent node', () => {
    const { a } = app();
    a.update(snap([{ id: 'a', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }, { id: 'b', type: 'gate', status: 'not reached' }]));
    a.view.selected = 'a';
    a.update(snap([{ id: 'a', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }, { id: 'b', type: 'gate', status: 'waiting on you' }]));
    expect(a.view.selected).toBe('a');
  });

  it('clears Graph sprites in List and restores them when the graph is back', async () => {
    const { a } = app();
    const layer = new SpriteLayer();
    a.pixels.layer = layer;
    a.update(snap([{ id: 'worker' }, { id: 'gate', type: 'gate' }]));
    expect(layer.stats.placed.length).toBeGreaterThan(0);
    await a.onKey(ch('L'));
    expect(layer.stats.deleted).toContain('node:worker');
    await a.onKey(ch('j'));
    expect(a.view.selected).toBe('gate');
    const click = (x: number, y: number) => {
      for (const release of [false, true]) a.onMouse({ x, y, button: 0, release, drag: false, wheel: 0 } satisfies Mouse);
    };
    click(6, a.listRect().y);
    expect(a.view.selected).toBe('worker');
    await a.onKey(ch('L'));
    expect(layer.stats.placed.length).toBeGreaterThan(0);
    expect(a.view.selected).toBe('worker');
  });

  it('focus opens the card of the exact iteration in List, closes another one, and takes no stray approval', async () => {
    const { a, calls } = app();
    const s = snap(['a', 'b'].map((id) => gate({ id, iter: 2 })));
    a.update(s);
    await a.onKey(ch('L'));
    for (const key of [ch('n'), named('enter'), ch('!')]) {
      await a.onKey(key);
      later();
    }
    expect(a.focusTarget({ node_id: 'b', iter: 2 }, s)).toBe(true);
    expect(a.view.selected).toBe('b');
    expect(shown(a)).toContain('Your decision · b · iter 2');
    await a.onKey(ch('y'));
    later();
    await a.onKey(ch(' '));
    expect(calls).toEqual([]);
    expect(shown(a)).toContain('Press Space again to continue');
    const { card } = a.mode;
    expect(a.focusTarget({ node_id: 'a', iter: 1 }, s)).toBe(false);
    expect(a.mode.card).toBe(card);
    expect(a.view.selected).toBe('b');
    expect(shown(a)).toContain('Stale target: a');
    await a.onKey(named('enter')); // another key than the one that it asked for
    expect(calls).toEqual([]);
    later();
    await a.onKey(named('enter'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'b', iter: 2 } }]);
    // What was written on the card that focus closed is still there.
    a.focusTarget({ node_id: 'a', iter: 2 }, s);
    for (const key of [ch('n'), named('enter'), named('enter')]) {
      await a.onKey(key);
      later();
    }
    expect(shown(a)).toMatch(/│ ! /);
  });

  it('keeps the guard of a focused card through keys that pick nothing', async () => {
    const { a, calls } = app();
    const s = snap([{ id: 'worker', status: 'working' }, gate({ id: 'review', choices: [{ ...GATE_CHOICES[0]!, key: undefined }] })]);
    a.update(s);
    a.view.selected = 'worker';
    a.focusTarget({ node_id: 'review', iter: 1 }, s);
    for (const key of ['s', 'a', 'y', '9', 'r', '1']) await a.onKey(ch(key));
    later();
    await a.onKey(named('enter'));
    expect(calls).toEqual([]);
    expect(shown(a)).toContain('Press Enter again to continue');
    later();
    await a.onKey(named('enter'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'review', iter: 1 } }]);
  });

  it.each(['update', 'focus'])('takes no key for the next iteration when the gate advances via %s', async (event) => {
    const { a, calls } = app();
    const first = snap([gate({ id: 'review' })]);
    a.update(first);
    a.focusTarget({ node_id: 'review', iter: 1 }, first);
    await a.onKey(ch('y'));
    later();
    await a.onKey(named('enter'));
    expect(shown(a)).toContain('Press Enter again to continue');

    const next = snap([gate({ id: 'review', iter: 2 })]);
    if (event === 'focus') {
      a.focusTarget({ node_id: 'review', iter: 2 }, next);
      expect(shown(a)).toContain('Your decision · review · iter 2');
    } else {
      a.update(next);
      expect(shown(a)).toContain('STALE · this gate moved on to iter 2');
    }
    for (const key of [ch('y'), named('enter')]) {
      later();
      await a.onKey(key);
      expect(calls).toEqual([]);
    }
    later();
    await a.onKey(named('enter'));
    expect(calls).toHaveLength(event === 'focus' ? 1 : 0);
    if (event === 'focus') expect(calls).toMatchObject([{ params: { node: 'review', iter: 2 } }]);
  });

  it.each(['feedback', 'confirm', 'menu'])('leaves the %s as it is when another focus target is stale', async (what) => {
    const { a } = app();
    a.ipc.call = async () => needs();
    const s = snap([gate({ id: 'review' })]);
    a.update(s);
    if (what === 'menu') a.mode = { kind: 'menu', title: 'Recover', items: [] };
    else for (const key of what === 'confirm' ? [ch('y'), named('enter')] : [ch('n'), named('enter'), ...[...'keep'].map((c) => ch(c))]) {
      await a.onKey(key);
      later();
    }
    const before = a.mode;
    expect(a.focusTarget({ node_id: 'other', iter: 2 }, { ...s })).toBe(false);
    expect(a.mode).toBe(before);
    if (what !== 'menu') expect(shown(a)).toContain(what === 'confirm' ? 'Confirm 1a2b3c4d5e' : 'keep');
    expect(shown(a)).toContain('Stale target: other');
  });

  it('leaves the card as it is when the same iteration is focused again, also under a file', async () => {
    const { a, calls } = app();
    const s = snap([gate({ id: 'review' })]);
    const target = { node_id: 'review', iter: 1 };
    a.update(s);
    await a.onKey(ch('n'));
    later();
    await a.onKey(named('enter'));
    for (const key of '19ynA') {
      a.focusTarget(target, { ...s });
      await a.onKey(ch(key));
    }
    await a.onKey(named('enter', { alt: true }));
    a.focusTarget(target, s);
    await a.onKey(named('enter', { burst: true }));
    a.mode = { kind: 'file', view: new FileView('x', [], null), back: a.mode };
    a.focusTarget(target, s);
    expect(a.mode.kind).toBe('file');
    await a.onKey(ch('q'));
    expect(calls).toEqual([]);
    // Whoever asked for it may have done so between two keys of the user: the next one that gives consent is taken twice.
    await a.onKey(ch('s', { ctrl: true }));
    expect(calls).toEqual([]);
    expect(shown(a)).toContain('Press Ctrl-S again to continue');
    later();
    await a.onKey(ch('s', { ctrl: true }));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { note: '19ynA', iter: 1 } }]);
  });

  it('guards the card that focus puts in place of another prompt (e.g. stop)', async () => {
    const { a, calls } = app();
    const s = snap([gate({ id: 'review', label: 'Review' })]);
    a.update(s);
    await a.onKey(ch('S'));
    expect(a.mode.kind).toBe('stop');
    expect(a.focusTarget({ node_id: 'review', iter: 1 }, s)).toBe(true);
    expect(shown(a)).toContain('Your decision · Review');
    await a.onKey(ch('y'));
    later();
    await a.onKey(named('enter'));
    expect(calls).toEqual([]);
    expect(shown(a)).toContain('Press Enter again to continue');
  });

  it('drops the advice to press again once the card goes on', async () => {
    const { a } = app();
    a.ipc.call = async () => needs();
    const s = snap([gate({ id: 'g1' }), gate({ id: 'g2' })]);
    a.update(s);
    for (const [key, step] of [['n', 'Feedback for Reject'], ['y', 'Confirm 1a2b3c4d5e']] as const) {
      a.focusTarget({ node_id: 'g1', iter: 1 }, s);
      a.focusTarget({ node_id: 'g2', iter: 1 }, s);
      await a.onKey(ch(key));
      later();
      await a.onKey(named('enter'));
      expect(shown(a)).toContain('Press Enter again to continue');
      later();
      await a.onKey(named('enter'));
      expect(shown(a)).toContain(step);
      expect(shown(a)).not.toContain('Press Enter again to continue');
      later();
    }
  });

  it('honors initial exact focus, and leaves a stale initial choice unselected', async () => {
    const s = snap(['g1', 'g2'].map((id) => ({ id, type: 'gate', status: 'waiting on you', choices: GATE_CHOICES })));
    for (const node_id of ['g1', 'g2']) {
      const first = app();
      first.a.initialFocus = { node_id, iter: 1 };
      first.a.update(s);
      expect(first.a.view.selected).toBe(node_id);
      await first.a.onKey(ch('y'));
      expect(first.calls).toEqual([]);
    }
    const stale = app();
    stale.a.initialFocus = { node_id: 'g2', iter: 2 };
    stale.a.update(s);
    stale.a.update(s);
    expect(stale.a.view.selected).toBeNull();
    expect(stale.a.message.text).toContain('Stale target');
  });

  it('gives an answer only to the card that asked, whatever is shown by then', async () => {
    const { a } = app();
    const s = snap(['a', 'b'].map((id) => gate({ id })));
    const replies: ((r: unknown) => void)[] = [];
    a.ipc.call = () => new Promise((resolve) => replies.push(resolve));
    const settle = () => new Promise((r) => setImmediate(r));
    a.update(s);
    await a.onKey(ch('y'));
    later();
    void a.onKey(named('enter'));
    later();
    expect(a.focusTarget({ node_id: 'b', iter: 1 }, s)).toBe(true);
    replies[0]!(needs());
    await settle();
    expect(shown(a)).toContain('Your decision · b');
    for (const key of [ch('y'), named('enter')]) {
      await a.onKey(key); // still guarded
      expect(replies).toHaveLength(1);
      later();
    }
    // Closed while it was under way, and opened again: the same question, not a second one.
    void a.onKey(named('enter'));
    await a.onKey(named('esc'));
    await a.onKey(ch('y'));
    later();
    await a.onKey(named('enter'));
    expect(shown(a)).toContain('Sending your decision');
    expect(replies).toHaveLength(2);
    replies[1]!({ ok: true });
    await settle();
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('b: Approve');
  });

  it('a key held down from the graph on, or on the card, lands nothing; pressed once more, it confirms', async () => {
    for (const first of [ch('y'), named('enter')]) {
      const { a, calls } = app();
      a.ipc.call = async (method: string, params: Record<string, unknown>) => (calls.push({ method, params }), needs());
      a.update(snap([gate()]));
      await a.onKey(first);
      if (first.kind === 'key') await a.onKey(ch('y'));
      const at = Date.now();
      for (let ms = 500; ms <= 3500; ms += 30) {
        vi.setSystemTime(at + ms);
        await a.onKey(first);
      }
      expect(calls).toEqual([]);
      expect(a.mode.card.using).toBe('pick:approved');
      if (first.kind === 'key') expect(shown(a)).toContain('Let go of Enter, wait 2 s, then press it again');
      later();
      await a.onKey(named('enter'));
      expect(shown(a)).toContain('Confirm 1a2b3c4d5e');
      later();
      await a.onKey(ch('y'));
      expect(calls.map((c) => c.params.confirm_sha)).toEqual([null, needs().needs_confirm.integration_sha]);
    }
  });

  it('says that a decision failed even when its card was closed', async () => {
    const { a } = app();
    a.update(snap([gate()]));
    let fail!: (e: Error) => void;
    a.ipc.call = () => new Promise((_, reject) => { fail = reject; });
    await a.onKey(ch('y'));
    later();
    void a.onKey(named('enter'));
    await a.onKey(named('esc'));
    fail(new Error('gate g iter 1 is not pending'));
    await new Promise((r) => setImmediate(r));
    expect(a.mode.kind).toBe('normal');
    expect(a.message).toMatchObject({ text: 'g: gate g iter 1 is not pending', error: true });
  });

  it('toggles p between pause and resume while nodes are still running', async () => {
    const { a, calls } = app();
    a.update(snap([{ id: 'w' }]));
    await a.onKey(ch('p'));
    a.update(snap([{ id: 'w' }])); // still 'running': the snapshot cannot say it is paused
    await a.onKey(ch('p')); // it may be held down
    expect(calls.map((c) => c.method)).toEqual(['pause']);
    expect(shown(a)).toContain('let go of p, wait 2 s');
    await a.onKey({ ...ch('p'), fresh: true });
    expect(calls.map((c) => c.method)).toEqual(['pause', 'resume']);
    a.update(snap([{ id: 'w', status: 'done' }], { state: 'paused', detail: 'you paused' }));
    await a.onKey({ ...ch('p'), fresh: true });
    expect(calls.at(-1)!.method).toBe('resume');
  });

  it('what is asked about a run ends with that run, also in a terminal', async () => {
    const working = (over: Partial<RunSnapshot> = {}) => snap([{ id: 'w', status: 'needs you', holds: [{ id: 'h', reason: 'dead_agent', detail: '' }] as never }], { started_at: '2026-01-01T00:00:00.000Z', ...over });
    for (const [key, kind, then] of [['S', 'stop', 'y'], ['r', 'menu', '2']] as const) for (const how of ['removed', 'other start', 'other repo'] as const) {
      const { a, calls } = app();
      a.update(working());
      a.view.selected = 'w';
      await a.onKey(ch(key));
      expect(a.mode.kind).toBe(kind);
      if (how === 'removed') a.lost(new Error('gone'));
      else a.update(working(how === 'other repo' ? { repo: '/other' } : { started_at: '2027-01-01T00:00:00.000Z' }));
      expect(a.mode.kind, `${kind}, ${how}`).toBe('normal');
      later();
      await a.onKey(ch(then));
      expect(calls).toEqual([]);
      if (how === 'removed') continue;
      expect(shown(a)).toContain('a different run now has this id');
      // The new one has its own say.
      later();
      await a.onKey(ch('p'));
      expect(calls.map((c) => c.method)).toEqual(['pause']);
    }
  });

  it('clears its OSC 7501 records on quit and never writes one afterwards', () => {
    const { a, out } = app();
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]));
    expect(out.join('')).toContain('\x1b]7501;id=gate/g:');
    a.quit();
    const after = out.join('');
    expect(after).toContain('\x1b]7501;state=clear:id=gate/g\x07');
    expect(after).toContain('\x1b[?1049l');
    out.length = 0;
    a.update(snap([{ id: 'g2', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]));
    expect(out).toEqual([]);
  });

  it('keeps the facts and the way to confirm in sight when the overrides are long', async () => {
    const { a } = app();
    a.scr.resize(60, 20);
    a.ipc.call = async () => needs({ commit_count: 3, test_status: 'failed', overrides: ['manual_complete test @ 1a2b3c4d5e: completed manually via port pass'] });
    a.update(snap([gate()]));
    await a.onKey(ch('y'));
    later();
    await a.onKey(named('enter'));
    for (const s of ['Confirm 1a2b3c4d5e · tests FAILED', '3 commits over main', 'manual_complete test @ 1a2b3c4d5e: completed', 'manually via port pass', 'y confirms · n goes back', '[ Back ] [ Confirm: Approve ]']) expect(shown(a)).toContain(s);
  });
});

describe('CanvasApp.run cleanup', () => {
  it('restores the terminal and rethrows when the daemon fails after the alt screen is entered', async () => {
    const out: string[] = [];
    let closed = 0;
    vi.mocked(connectDaemon).mockResolvedValue({
      subscribeCanvas: async () => { throw new Error('unknown run r1'); },
      close: () => void closed++,
    } as never);
    const a = new CanvasApp('r1') as any;
    const input = { isTTY: false, setEncoding() {}, on() {}, off() {}, resume() {}, pause() {} };
    const output = { columns: 80, rows: 24, write: (s: string) => out.push(s), on() {}, off() {} };
    a.term = new Term(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    const exitListeners = process.listenerCount('exit');
    await expect(a.run()).rejects.toThrow('unknown run r1');
    const all = out.join('');
    expect(all).toContain('\x1b[?1049h');
    expect(all.lastIndexOf('\x1b[?1049l')).toBeGreaterThan(all.lastIndexOf('\x1b[?1049h'));
    expect(all).toContain('\x1b[?2004l');
    expect(closed).toBe(1);
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });
});
