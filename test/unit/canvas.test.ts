import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { connectDaemon } from '../../src/engine/ipcClient.ts';
import { Screen, charWidth, clusterWidth, fit, fitTail, textWidth, wrap } from '../../src/canvas/buffer.ts';
import { SpriteLayer } from '../../src/canvas/sprites.ts';
import { type Key, type Mouse, Term, cleanPaste, isPrintable } from '../../src/canvas/term.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';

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

function app(): { a: any; calls: Call[]; out: string[] } {
  const calls: Call[] = [];
  const out: string[] = [];
  const a = new CanvasApp('r1') as any;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => out.push(s), off() {} } as unknown as NodeJS.WriteStream);
  a.term.active = true; // as if entered, so leave() writes the restore sequence
  a.ipc = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'gate_decide') return { ok: true };
      return { ok: true };
    },
    close() {},
  };
  a.scr.resize(100, 30);
  return { a, calls, out };
}

const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
const named = (name: 'enter' | 'esc' | 'tab', extra: Partial<Extract<Key, { kind: 'key' }>> = {}): Key => ({ kind: 'key', name, shift: false, ...extra });

describe('CanvasApp', () => {
  it('the decide bar names a digit key only where it picks that choice', () => {
    const { a } = app();
    const [yes, no] = GATE_CHOICES as [(typeof GATE_CHOICES)[0], (typeof GATE_CHOICES)[0]];
    const choices = [{ ...yes, key: '2' }, { ...no, key: '2' }, { ...no, id: 'later', label: 'Later', key: 'l' }];
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', choices }]));
    a.view.selected = 'g';
    a.mode = { kind: 'gate', node: 'g', iter: 1 };
    a.render();
    expect(a.scr.dump()).toContain('[1] Approve   [2/2] Reject   [3/l] Later');
  });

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

  it('pins the gate iteration shown when the note prompt opened; a new iteration cancels it', async () => {
    const { a, calls } = app();
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', iter: 1, choices: GATE_CHOICES }]));
    a.view.selected = 'g';
    await a.onKey(ch('n'));
    expect(a.mode).toMatchObject({ kind: 'note', iter: 1, choice: 'rejected' });
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', iter: 2, choices: GATE_CHOICES }]));
    expect(a.mode.kind).toBe('normal');
    await a.onKey(named('enter'));
    expect(calls.filter((c) => c.method === 'gate_decide')).toEqual([]);
    // Opened on iter 2: the decision carries iter 2.
    await a.onKey(ch('n'));
    await a.onKey(named('enter'));
    expect(calls.find((c) => c.method === 'gate_decide')!.params).toMatchObject({ node: 'g', iter: 2, choice: 'rejected', note: null });
  });

  it('keeps pasted and Alt+Enter newlines in the note and filters control characters', async () => {
    const { a, calls } = app();
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]));
    a.view.selected = 'g';
    await a.onKey(ch('n'));
    a.onPaste('Please fix:\r\n1. tests\x1b');
    await a.onKey(named('enter', { alt: true }));
    await a.onKey({ kind: 'char', ch: '\x7f', ctrl: false, alt: true });
    await a.onKey(ch('2'));
    await a.onKey(named('enter', { burst: true }));
    expect(a.mode).toMatchObject({ kind: 'note', buf: 'Please fix:\n1. tests\n2\n' });
    await a.onKey(named('enter'));
    expect(calls.find((c) => c.method === 'gate_decide')!.params.note).toBe('Please fix:\n1. tests\n2');
  });

  it('lets gate choice keys win in the decide bar, including over v', async () => {
    const { a, calls } = app();
    const choices = [{ id: 'view', label: 'Very good', key: 'v', note: 'none', landing: false }];
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', choices }]));
    a.view.selected = 'g';
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('gate');
    await a.onKey(ch('v'));
    await new Promise((r) => setImmediate(r));
    expect(calls.find((c) => c.method === 'gate_decide')!.params).toMatchObject({ choice: 'view' });
  });

  it('moves the selection to a newly urgent node only when idle and swallows the first decision key after', async () => {
    const { a, calls } = app();
    const g = (status: string) => ({ id: 'g', type: 'gate', status, choices: GATE_CHOICES });
    a.update(snap([{ id: 'w' }, g('not reached')]));
    a.view.selected = 'w';
    a.lastInputAt = Date.now(); // the user just typed
    a.update(snap([{ id: 'w' }, g('waiting on you')]));
    expect(a.view.selected).toBe('w');
    expect(a.pendingUrgent).toBe('g');
    a.lastInputAt = Date.now() - 10_000; // idle now
    expect(a.maybeAutoSelect()).toBe(true);
    expect(a.view.selected).toBe('g');
    await a.onKey(ch('y'));
    expect(calls.filter((c) => c.method === 'gate_decide')).toEqual([]);
    expect(a.message.text).toMatch(/press y again/);
    await a.onKey(ch('y'));
    await new Promise((r) => setImmediate(r));
    expect(calls.filter((c) => c.method === 'gate_decide')).toHaveLength(1);
  });

  it('does not move away from a selected urgent node', () => {
    const { a } = app();
    a.update(snap([{ id: 'a', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }, { id: 'b', type: 'gate', status: 'not reached' }]));
    a.view.selected = 'a';
    a.update(snap([{ id: 'a', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }, { id: 'b', type: 'gate', status: 'waiting on you' }]));
    expect(a.view.selected).toBe('a');
  });

  it('clears Graph sprites in List and restores them when the Graph header is clicked', async () => {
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
    click(6, 1);
    expect(a.view.selected).toBe('worker');
    click(3, 0);
    expect(layer.stats.placed.length).toBeGreaterThan(0);
    expect(a.view.selected).toBe('worker');
  });

  it('focuses the exact waiting iteration in List, clears a different prompt, and swallows a stray approval', async () => {
    const { a, calls } = app();
    const s = snap(['a', 'b'].map((id) => ({ id, type: 'gate', status: 'waiting on you', iter: 2, choices: GATE_CHOICES })));
    a.update(s);
    await a.onKey(ch('L'));
    await a.onKey(ch('n'));
    expect(a.mode.kind).toBe('note');
    expect(a.focusTarget({ node_id: 'b', iter: 2 }, s)).toBe(true);
    expect(a.mode.kind).toBe('normal');
    expect(a.scr.dump()).toMatch(/› .* b /);
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    expect(a.message.text).toContain('press y again');
    expect(a.focusTarget({ node_id: 'a', iter: 1 }, s)).toBe(false);
    expect(a.view.selected).toBe('b');
    expect(a.message.text).toContain('Stale target: a');
    expect(a.autoMoved).toBe(false);
    await a.onKey(ch('1'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'b', iter: 2 } }]);
  });

  it('keeps the jump guard armed through unbound keys and out-of-range choices', async () => {
    const { a, calls } = app();
    const choices = [{ ...GATE_CHOICES[0]!, key: undefined }];
    const s = snap([{ id: 'worker', status: 'working' }, { id: 'review', type: 'gate', status: 'waiting on you', choices }]);
    a.update(s);
    a.view.selected = 'worker';
    a.focusTarget({ node_id: 'review', iter: 1 }, s);
    for (const key of ['s', 'a', 'y', '9', 'r']) {
      await a.onKey(ch(key));
      expect(a.autoMoved).toBe(true);
    }
    await a.onKey(ch('1'));
    expect(calls).toEqual([]);
    expect(a.message.text).toContain('press 1 again');
    await a.onKey(ch('1'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'review', iter: 1 } }]);
  });

  it.each(['update', 'focus'])('replaces the retry warning and re-guards when the selected gate advances via %s', async (event) => {
    const { a, calls } = app();
    const review = { id: 'review', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES };
    const first = snap([review]);
    a.update(first);
    a.view.selected = null;
    a.focusTarget({ node_id: 'review', iter: 1 }, first);
    await a.onKey(ch('y'));
    expect(a.message.text).toContain('press y again');

    const next = snap([{ ...review, iter: 2 }]);
    if (event === 'focus') a.focusTarget({ node_id: 'review', iter: 2 }, next);
    else a.update(next);
    expect(a.message.text).toBe('review moved to iter 2; nothing was decided');
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    await a.onKey(ch('y'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { node: 'review', iter: 2 } }]);
  });

  it.each([
    { kind: 'note', node: 'review', iter: 1, choice: 'rejected', required: false, buf: 'keep this' },
    { kind: 'confirm', node: 'review', iter: 1, choice: 'approved', info: { text: 'Land changes?', overrides: [] } },
    { kind: 'menu', title: 'Recover', items: [] },
  ])('preserves the $kind prompt when a different focus target is stale', (prompt) => {
    const { a } = app();
    const s = snap([{ id: 'review', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]);
    a.update(s);
    a.mode = prompt;
    expect(a.focusTarget({ node_id: 'other', iter: 2 }, { ...s })).toBe(false);
    expect(a.mode).toBe(prompt);
    expect(a.autoMoved).toBe(false);
    expect(a.scr.dump()).toContain('Stale target: other');
  });

  it('preserves note text and Enter semantics when the same iteration is refocused', async () => {
    const { a, calls } = app();
    const s = snap([{ id: 'review', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]);
    const target = { node_id: 'review', iter: 1 };
    a.update(s);
    await a.onKey(ch('n'));
    a.focusTarget(target, { ...s });
    expect(a.autoMoved).toBe(false);
    for (const key of '19ynA') {
      a.focusTarget(target, s);
      await a.onKey(ch(key));
    }
    await a.onKey(named('enter', { alt: true }));
    a.focusTarget(target, s);
    await a.onKey(named('enter', { burst: true }));
    expect(a.mode.buf).toBe('19ynA\n\n');
    expect(calls).toEqual([]);
    a.focusTarget(target, s);
    await a.onKey(named('enter'));
    expect(calls).toMatchObject([{ method: 'gate_decide', params: { note: '19ynA', iter: 1 } }]);
  });

  it('arms the guard when same-iteration focus dismisses a conflicting prompt (e.g. stop)', async () => {
    const { a, calls } = app();
    const s = snap([{ id: 'review', label: 'Review', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]);
    a.update(s);
    await a.onKey(ch('S'));
    expect(a.mode.kind).toBe('stop');
    expect(a.focusTarget({ node_id: 'review', iter: 1 }, s)).toBe(true);
    expect(a.mode.kind).toBe('normal');
    expect(a.autoMoved).toBe(true);
    await a.onKey(ch('y'));
    expect(calls).toEqual([]);
    expect(a.message.text).toContain('Selection moved to Review; press y again');
  });

  it('clears the retry warning once a gate choice opens a note or landing confirm prompt', async () => {
    const { a } = app();
    const s = snap([
      { id: 'g1', label: 'First', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES },
      { id: 'g2', label: 'Review', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES },
    ]);
    a.ipc.call = async (method: string) =>
      method === 'gate_decide' ? { ok: false, needs_confirm: { choice: 'approved', label: 'Approve', approved_sha: 'abc1234', commit_count: 1, tests: 'passed', overrides: [], text: 'Approve abc1234' } } : { ok: true };
    a.update(s);
    a.focusTarget({ node_id: 'g2', iter: 1 }, s);
    await a.onKey(ch('y'));
    expect(a.message.text).toContain('press y again');
    await a.onKey(ch('n'));
    expect(a.mode.kind).toBe('note');
    expect(a.message).toBeNull();
    expect(a.scr.dump()).not.toContain('press y again');

    await a.onKey(named('esc'));
    a.focusTarget({ node_id: 'g1', iter: 1 }, s);
    a.focusTarget({ node_id: 'g2', iter: 1 }, s);
    await a.onKey(ch('y'));
    expect(a.message.text).toContain('press y again');
    await a.onKey(ch('y'));
    await Promise.resolve();
    expect(a.mode.kind).toBe('confirm');
    expect(a.message).toBeNull();
    expect(a.scr.dump()).not.toContain('press y again');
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

  it('does not reopen an old landing confirmation when focus moves during its IPC request', async () => {
    const { a } = app();
    const s = snap(['a', 'b'].map((id) => ({ id, type: 'gate', status: 'waiting on you', choices: GATE_CHOICES })));
    let reply!: (answer: unknown) => void;
    a.ipc.call = () => new Promise((resolve) => { reply = resolve; });
    a.update(s);
    await a.onKey(ch('y'));
    expect(a.deciding).toBe('a');
    expect(a.focusTarget({ node_id: 'b', iter: 1 }, s)).toBe(true);
    reply({ ok: false, needs_confirm: { text: 'Confirm a' } });
    await Promise.resolve();
    expect(a.mode.kind).toBe('normal');
    expect(a.view.selected).toBe('b');
    expect(a.deciding).toBeNull();
  });

  it('toggles p between pause and resume while nodes are still running', async () => {
    const { a, calls } = app();
    a.update(snap([{ id: 'w' }]));
    await a.onKey(ch('p'));
    a.update(snap([{ id: 'w' }])); // still 'running': the snapshot cannot say it is paused
    await a.onKey(ch('p'));
    expect(calls.map((c) => c.method)).toEqual(['pause', 'resume']);
    a.update(snap([{ id: 'w', status: 'done' }], { state: 'paused', detail: 'you paused' }));
    await a.onKey(ch('p'));
    expect(calls.at(-1)!.method).toBe('resume');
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

  it('keeps the [y] prompt visible when the confirm facts are long', () => {
    const { a } = app();
    a.scr.resize(60, 20);
    a.update(snap([{ id: 'g', type: 'gate', status: 'waiting on you', choices: GATE_CHOICES }]));
    const text = 'Land it: 1a2b3c4d5e (3 commits over main); tests: fail; overrides: manual_complete test @ 1a2b3c4d5e: completed manually via port pass';
    a.mode = { kind: 'confirm', node: 'g', iter: 1, choice: 'approved', note: null, info: { choice: 'approved', label: 'Land', approved_sha: '1a2b3c4d5e', commit_count: 3, tests: 'fail', overrides: [], text } };
    a.render();
    const lines = a.scr.dump().split('\n');
    expect(lines.at(-1)).toMatch(/^ CONFIRM .*\[y\] confirm {3}\[n\/Esc\] cancel$/);
    const screen = lines.join('\n');
    expect(screen).toContain('overrides: manual_complete test @ 1a2b3c4d5e:');
    expect(screen).toContain('completed manually via port pass');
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
