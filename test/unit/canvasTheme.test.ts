/** The colours of the terminal change while a canvas is open: what it reads, and what it draws again. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { HomeApp } from '../../src/canvas/homeApp.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { SpriteLayer } from '../../src/canvas/sprites.ts';
import { PROBE_ID } from '../../src/canvas/kitty.ts';
import { type Rgb, Term } from '../../src/canvas/term.ts';
import { ThemeProbe } from '../../src/canvas/theme.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { editorHarness, savedFile } from './helpers/editorHarness.ts';

const DARK = { fg: { r: 220, g: 220, b: 220 }, bg: { r: 30, g: 30, b: 34 } };
const LIGHT = { fg: { r: 20, g: 20, b: 20 }, bg: { r: 250, g: 249, b: 245 } };
type Look = typeof DARK;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A terminal with colours: it answers probes after `delay` ms, and reports a change where mode 2031 is on. */
class FakeTerminal {
  out = '';
  delay = 0;
  /** Does it say its colours (OSC 10/11)? */
  says = true;
  private mode = false;
  readonly term: Term;
  private look: Look;
  private reader: ((d: string) => void) | null = null;
  private unread: string[] = [];

  constructor(look: Look) {
    this.look = look;
    this.term = this.open();
  }

  /** What an app in it reads and writes. What comes while none reads, the next one gets. */
  open(): Term {
    const input = {
      isTTY: false, setEncoding() {}, pause() {},
      on: (e: string, fn: (d: string) => void) => void (e === 'data' && (this.reader = fn)),
      off: (e: string) => void (e === 'data' && (this.reader = null)),
      resume: () => this.unread.splice(0).forEach((d) => this.send(d)),
    };
    const output = { columns: 150, rows: 40, write: (s: string) => this.take(s), on() {}, off() {} };
    return new Term(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
  }

  private send(d: string): void {
    if (this.reader) this.reader(d);
    else this.unread.push(d);
  }

  set(look: Look): void {
    this.look = look;
    if (this.mode) this.send(`\x1b[?997;${look === DARK ? 1 : 2}n`);
  }

  private take(s: string): void {
    this.out += s;
    for (const [, on] of s.matchAll(/\x1b\[\?2031([hl])/g)) this.mode = on === 'h';
    const graphics = s.includes('\x1b_G') && s.includes('\x1b[16t');
    if (!graphics && !s.includes('\x1b]11;?')) return;
    const osc = (n: number, c: Rgb) => `\x1b]${n};rgb:${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0').repeat(2)).join('/')}\x1b\\`;
    const reply = (graphics ? `\x1b[6;16;8t\x1b_Gi=${PROBE_ID};OK\x1b\\` : this.says ? osc(10, this.look.fg) + osc(11, this.look.bg) : '') + '\x1b[?62;22c';
    if (this.delay) setTimeout(() => this.send(reply), this.delay);
    else queueMicrotask(() => this.send(reply));
  }
}

const NOTHING = { fg: null, bg: null };
const cell = { w: 8, h: 16 };
const settle = () => vi.advanceTimersByTimeAsync(1000);

describe('Term: mode 2031', () => {
  it('is on from enter() to leave()', () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    expect(t.out).toContain('\x1b[?2031h');
    expect(t.out).not.toContain('\x1b[?2031l');
    t.term.leave();
    expect(t.out.lastIndexOf('\x1b[?2031l')).toBeGreaterThan(t.out.lastIndexOf('\x1b[?2031h'));
  });

  it('reports dark and light, whole or split, among keys, and never as a key', () => {
    const { term } = new FakeTerminal(DARK);
    const seen: unknown[] = [];
    term.on('theme', (dark) => seen.push(dark));
    term.on('key', (k) => seen.push(k.kind === 'char' ? k.ch : k.name));
    term.feed('a\x1b[?997;1nb');
    term.feed('\x1b[?997');
    term.feed(';2n');
    term.feed('\x1b[?997;3n\x1b[?997n\x1b[?1997;1n\x1b[0n\x1b[?997;1;1n'); // none of its business
    expect(seen).toEqual(['a', true, 'b', false]);
  });

  it('does not disturb a probe that waits, which gets the colours all the same', async () => {
    const t = new Term({} as NodeJS.ReadStream, { write() {} } as unknown as NodeJS.WriteStream);
    const seen: boolean[] = [];
    t.on('theme', (dark) => seen.push(dark));
    const p = t.probeTheme();
    t.feed('\x1b]10;rgb:ffff/ffff/ffff\x07\x1b[?997;1n\x1b]11;rgb:0000/0000/0000\x07\x1b[?997;2n\x1b[?62c');
    expect(await p).toEqual({ fg: { r: 255, g: 255, b: 255 }, bg: { r: 0, g: 0, b: 0 } });
    expect(seen).toEqual([true, false]);
  });

  it('probes that overlap run one after the other, each with its own answer; none is sent once the terminal is left', async () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    t.delay = 50;
    const both = Promise.all([t.term.probeTheme(), t.term.probeTheme(), t.term.probeGraphics()]);
    expect(t.out.split('\x1b]11;?')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60);
    t.set(LIGHT);
    await settle();
    expect((await both).slice(0, 2)).toEqual([DARK, DARK]); // the second was asked before the change
    const first = t.term.probeTheme();
    const queued = t.term.probeTheme();
    t.term.leave();
    t.out = '';
    await settle();
    expect(await Promise.all([first, queued])).toEqual([NOTHING, NOTHING]);
    expect(t.out).toBe('');
  });

  it('a reply that comes after its probe gave up is not taken for one to the next: the graphics are found', async () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    for (const delay of [300, 450]) {
      t.delay = delay;
      const [theme, graphics] = [t.term.probeTheme(250), t.term.probeGraphics()];
      await settle();
      expect(await theme).toEqual(NOTHING);
      expect(await graphics).toEqual({ kitty: true, cell });
    }
    t.delay = 0;
    const later = t.term.probeTheme();
    await settle();
    expect(await later).toEqual(DARK); // nothing is owed any more
  });

  it('of several replies that are late, none counts for a later probe', async () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    t.delay = 300;
    const early = [t.term.probeTheme(100), t.term.probeTheme(100)];
    await vi.advanceTimersByTimeAsync(210); // both gave up, and no reply is in
    expect(await Promise.all(early)).toEqual([NOTHING, NOTHING]);
    t.set(LIGHT);
    const now = t.term.probeTheme(400);
    await settle();
    expect(await now).toEqual(LIGHT);
  });

  it('a reply that never comes is not waited for for ever, nor by the next one to use the terminal', async () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    const mute = async () => {
      t.delay = 1e9;
      const p = t.term.probeTheme(100);
      await vi.advanceTimersByTimeAsync(110);
      expect(await p).toEqual(NOTHING);
      t.delay = 0;
    };
    const works = async () => {
      const p = t.term.probeTheme(100);
      await vi.advanceTimersByTimeAsync(110);
      expect(await p).toEqual(DARK);
    };
    await mute();
    await vi.advanceTimersByTimeAsync(2000);
    await works();
    await mute();
    t.term.leave();
    t.term.enter();
    await works();
  });

  it('settle() waits for every reply that is still to come, but not for ever, and sends no more probes', async () => {
    const t = new FakeTerminal(DARK);
    t.term.enter();
    const settled = (): Promise<number> => {
      const from = Date.now();
      return t.term.settle(500).then(() => Date.now() - from);
    };
    expect(await settled()).toBe(0); // nothing to wait for
    t.term.leave();
    t.term.enter();
    t.delay = 200;
    const [late, waits, queued] = [t.term.probeTheme(50), t.term.probeTheme(), t.term.probeTheme()];
    await vi.advanceTimersByTimeAsync(60); // the first gave up, the second was sent, the third was not
    const took = settled();
    await settle();
    expect(await took).toBe(190); // at 250, when the second has its reply
    expect(await Promise.all([late, waits, queued])).toEqual([NOTHING, DARK, NOTHING]);
    t.term.leave();
    t.term.enter();
    t.delay = 1e9;
    void t.term.probeTheme();
    const never = settled();
    await settle();
    expect(await never).toBe(500);
    void t.term.probeTheme(); // sends nothing
    t.term.leave();
    t.term.enter();
    void t.term.probeTheme();
    const cut = settled();
    t.term.leave();
    expect(await cut).toBe(0);
  });
});

describe('ThemeProbe', () => {
  /** Answers by hand, in any order. */
  const asked = () => {
    const answers: ((t: { fg: Rgb | null; bg: Rgb | null }) => void)[] = [];
    return { answers, probeTheme: vi.fn(() => new Promise<{ fg: Rgb | null; bg: Rgb | null }>((r) => answers.push(r))) };
  };
  const SILENT = { fg: null, bg: null };

  it('takes only the last of reads that overlap, whichever ends first', async () => {
    const [probe, term] = [new ThemeProbe(), asked()];
    const [a, b] = [probe.read(term, true), probe.read(term, false)];
    term.answers[1]!(LIGHT);
    term.answers[0]!(DARK);
    expect(await Promise.all([a, b])).toEqual([null, { ...LIGHT, dark: false }]);
  });

  it('believes the report when the terminal names no colours, also for a later read that has none', async () => {
    const [probe, term] = [new ThemeProbe(), asked()];
    const a = probe.read(term, false);
    const focus = probe.read(term); // back in focus meanwhile
    for (const r of term.answers) r(SILENT);
    expect(await Promise.all([a, focus])).toEqual([null, { ...SILENT, dark: false }]);
    const later = probe.read(term);
    term.answers[2]!(SILENT);
    expect(await later).toBeNull(); // nothing new: what is known stays
  });

  it('asks once more when the answer contradicts the report, and no more than that', async () => {
    const [probe, term] = [new ThemeProbe(), asked()];
    const late = probe.read(term, false);
    term.answers[0]!(DARK);
    await vi.advanceTimersByTimeAsync(0);
    term.answers[1]!(LIGHT);
    expect(await late).toEqual({ ...LIGHT, dark: false });
    const odd = probe.read(term, false);
    term.answers[2]!(DARK);
    await vi.advanceTimersByTimeAsync(0);
    term.answers[3]!(DARK);
    expect(await odd).toEqual({ ...DARK, dark: true });
    expect(term.probeTheme).toHaveBeenCalledTimes(4);
  });
});

const RUN = {
  run_id: 'r1', repo: '/repo', workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
  nodes: [['start', 'start', 'done'], ['code', 'agent', 'quiet'], ['test', 'shell', 'needs you'], ['ask', 'gate', 'not reached']].map(([id, type, status]) => ({ id, type, status, iter: 1, label: id, ...(type === 'agent' ? { provider: 'claude' } : {}) }) as NodeView), // an outline that is the same in both themes,
  edges: [['start', 'code'], ['code', 'test'], ['test', 'ask']].map(([from, to]) => ({ id: `${from}->${to}`, from, port: 'out', to, loop: false, max: null, traversals: 0, on_exhausted: null })),
  holds: [], overrides: [], generation: 1,
} as unknown as RunSnapshot;

interface Open { a: any; t: FakeTerminal; close(): void }

/** The monitor, as run() starts it. */
async function monitor(look: Look): Promise<Open> {
  vi.stubEnv('REX_WF_PIXELS', '1');
  vi.stubEnv('REX_WF_REDUCE_MOTION', '1');
  vi.stubEnv('REX_BLOCK', '');
  const t = new FakeTerminal(look);
  const a = new CanvasApp('r1') as any;
  a.term = t.term;
  t.term.probeGraphics = async () => ({ kitty: true, cell });
  const done = a.run({ call: async () => ({ ok: true }), close() {}, subscribeCanvas: async (_r: string, _c: string, on: (s: RunSnapshot) => void) => on(RUN) });
  await settle();
  return { a, t, close: () => (a.quit(), void done, vi.unstubAllEnvs()) };
}

/** The editor, wired as run() wires it. */
async function editor(look: Look): Promise<Open> {
  const h = editorHarness(savedFile());
  const t = new FakeTerminal(look);
  h.a.term = t.term;
  t.term.enter();
  h.a.followTheme();
  h.a.listen();
  h.a.pixels.layer = new SpriteLayer({ enabled: true, cell });
  await h.a.onFocus(true);
  await settle();
  return { a: h.a, t, close: () => h.close() };
}

/** What the sprites on screen are made of, and the image data the terminal was last sent for each. */
function sprites(o: Open): Record<string, string> {
  const layer = o.a.pixels.layer;
  const out: Record<string, string> = {};
  for (const [id, s] of layer.nodeStates) {
    const img = layer.nodeImages.get(s.key);
    expect(img.loaded && s.placed, id).toBeTruthy();
    out[id] = `${s.key} ${img.payload}`;
  }
  for (const [id, s] of layer.edgeStates) {
    expect(s.loaded && s.placed, id).toBeTruthy();
    out[id] = `${s.key} ${s.payload}`;
  }
  return out;
}

describe.each([['the monitor', monitor], ['the editor', editor]])('%s in a theme that changes', (_name, open) => {
  it.each([['dark to light', DARK, LIGHT], ['light to dark', LIGHT, DARK]])('%s and back, in focus all the while: text and sprites are those of a canvas opened in it', async (_way, from, to) => {
    const [o, fresh, back] = [await open(from), await open(to), await open(from)];
    const start = sprites(o);
    expect(start).toEqual(sprites(back));
    for (const [look, want] of [[to, fresh], [from, back], [to, fresh]] as const) {
      const mark = o.t.out.length;
      o.t.set(look);
      await settle();
      expect(o.a.p).toEqual(palette(look === DARK));
      expect(o.a.pixels.theme).toEqual({ ...look, dark: look === DARK });
      expect(sprites(o)).toEqual(sprites(want));
      for (const [id, s] of Object.entries(sprites(o))) expect(s, id).not.toBe(sprites(look === to ? back : fresh)[id]);
      const wrote = o.t.out.slice(mark);
      expect(wrote).toMatch(/\x1b_G[^;\x1b]*a=[Tt]/); // sent, not only worked out
      expect(wrote).toContain(palette(look === DARK).barBg);
      expect(wrote).not.toContain(palette(look !== DARK).barBg);
      expect(o.a.scr.dump()).toBe(want.a.scr.dump());
    }
    for (const x of [o, fresh, back]) x.close();
  });

  it('changes that come faster than the answers end in the last one', async () => {
    const [o, fresh] = [await open(DARK), await open(LIGHT)];
    o.t.delay = 100;
    for (const look of [LIGHT, DARK, LIGHT, DARK, LIGHT]) {
      o.t.set(look);
      await vi.advanceTimersByTimeAsync(30);
    }
    await settle();
    expect(o.a.p).toEqual(palette(false));
    expect(sprites(o)).toEqual(sprites(fresh));
    for (const x of [o, fresh]) x.close();
  });

  it('goes by the report when the terminal does not name its colours', async () => {
    const o = await open(DARK);
    o.t.says = false;
    o.t.set(LIGHT);
    await settle();
    expect(o.a.p).toEqual(palette(false));
    expect(o.a.pixels.theme).toEqual({ fg: null, bg: null, dark: false });
    o.close();
  });

  it('a change that comes as the focus returns is not lost', async () => {
    const [o, fresh] = [await open(DARK), await open(LIGHT)];
    o.t.delay = 20;
    o.t.term.feed('\x1b[O\x1b[I');
    o.t.set(LIGHT);
    o.t.term.feed('\x1b[I');
    await settle();
    expect(sprites(o)).toEqual(sprites(fresh));
    for (const x of [o, fresh]) x.close();
  });
});

it('the monitor takes a change that comes while it still starts', async () => {
  const t = new FakeTerminal(DARK);
  t.delay = 50;
  const a = new CanvasApp('r1') as any;
  a.term = t.term;
  const done = a.run({ call: async () => ({ ok: true }), close() {}, subscribeCanvas: async (_r: string, _c: string, on: (s: RunSnapshot) => void) => on(RUN) });
  t.delay = 100;
  t.set(LIGHT);
  await settle();
  expect(a.p).toEqual(palette(false));
  a.quit();
  await done;
  await settle();
  expect(t.out.slice(t.out.lastIndexOf('\x1b[?1049l'))).toBe('\x1b[?1049l');
});

it('Home follows the theme, also one that changed while a canvas had the terminal', async () => {
  class HomeTerm extends EventEmitter {
    cols = 100;
    rows = 30;
    look = DARK;
    enter() {}
    leave() {}
    write() {}
    async settle() {}
    probeTheme = async () => this.look;
  }
  const term = new HomeTerm();
  const home = new HomeApp({ repo: '/nonexistent', term: term as unknown as Term, connect: async () => { throw new Error('no daemon'); }, readIndex: () => ({}) } as never) as any;
  const run = async (during: () => Promise<void>) => {
    const done = home.run();
    await settle();
    await during();
    home.quit();
    await done;
  };
  await run(async () => {
    expect(home.p).toEqual(palette(true));
    term.look = LIGHT;
    term.emit('theme', false);
    await settle();
    expect(home.p).toEqual(palette(false));
  });
  expect(term.listenerCount('theme')).toBe(0);
  term.look = DARK;
  await run(async () => expect(home.p).toEqual(palette(true)));
});

describe('Home opens another app in its terminal while a reply is still to come', () => {
  beforeEach(() => {
    vi.stubEnv('REX_WF_PIXELS', '1');
    vi.stubEnv('REX_WF_REDUCE_MOTION', '1');
    vi.stubEnv('REX_BLOCK', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  const homeIn = (t: FakeTerminal) => new HomeApp({ repo: '/nonexistent', term: t.term, connect: async () => { throw new Error('no daemon'); }, readIndex: () => ({}) } as never) as any;

  it.each(['the monitor', 'the editor'])('%s starts in the colours of now, with its sprites', async (which) => {
    const t = new FakeTerminal(DARK);
    t.delay = 100;
    const home = homeIn(t);
    const ran = home.run();
    await settle();
    t.set(LIGHT); // Home asks for the colours ...
    await vi.advanceTimersByTimeAsync(10);
    t.set(DARK); // ... and would once more
    home.exit({ kind: 'canvas', runId: 'r1' });
    t.set(LIGHT); // reported while it closes
    const asked = () => t.out.split('\x1b]11;?').length;
    const before = asked();
    expect(t.out).not.toContain('\x1b[?1049l');
    const a = which === 'the editor' ? editorHarness(savedFile()).a : (new CanvasApp('r1') as any);
    a.term = t.open();
    const done = ran.then((next: unknown) => {
      expect(next).toEqual({ kind: 'canvas', runId: 'r1' });
      expect(t.out.endsWith('\x1b[?1049l')).toBe(true);
      expect(asked()).toBe(before);
      return a.run({ call: async () => ({ ok: true }), close() {}, subscribeCanvas: async (_r: string, _c: string, on: (s: RunSnapshot) => void) => on(RUN) });
    });
    await settle();
    expect(a.p).toEqual(palette(false));
    expect(a.pixels.theme).toEqual({ ...LIGHT, dark: false });
    expect(a.pixels.on).toBe(true);
    a.quit();
    await done;
  });

  it('a signal that comes meanwhile restores the terminal at once, and nothing opens', async () => {
    const t = new FakeTerminal(DARK);
    t.delay = 1e9;
    const home = homeIn(t);
    const before = process.listeners('SIGTERM');
    const ran = home.run();
    await settle();
    home.exit({ kind: 'edit', file: 'x' });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.out).not.toContain('\x1b[?1049l');
    for (const fn of process.listeners('SIGTERM')) if (!before.includes(fn)) (fn as () => void)();
    expect(t.out.endsWith('\x1b[?1049l')).toBe(true);
    expect(await ran).toEqual({ kind: 'quit' });
    expect(process.listeners('SIGTERM')).toEqual(before);
  });
});
