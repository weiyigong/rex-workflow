/**
 * Raw terminal I/O for the canvas (ARCHITECTURE §7): alt screen, SGR mouse, focus and in-band resize
 * reports, synchronized output, OSC 10/11 theme probe with a DA1 sentinel (M0-5: Rex replies to
 * OSC 10/11 only when the block has a theme). No TUI framework.
 */
import { EventEmitter } from 'node:events';
import { PROBE_ID, probe as kittyProbe, probeResult } from './kitty.ts';
import { type CellSize, QUERY_CELL_SIZE, parseCsiT } from './sprites.ts';

export type KeyName = 'up' | 'down' | 'left' | 'right' | 'enter' | 'esc' | 'tab' | 'backtab' | 'backspace' | 'home' | 'end' | 'pgup' | 'pgdn' | 'delete';

/**
 * `burst`: the key arrived in one read together with other key presses, however they were encoded,
 * which is how a paste looks on a terminal without bracketed paste. Note prompts use it to keep a
 * pasted newline as text instead of submitting.
 * `fresh`: the terminal reported that this key was let go since it last came, so it is not held down.
 * `repeat`: the terminal reported that it is held down.
 */
export type Key =
  | { kind: 'char'; ch: string; ctrl: boolean; alt: boolean; burst?: boolean; fresh?: boolean; repeat?: boolean }
  | { kind: 'key'; name: KeyName; shift: boolean; alt?: boolean; burst?: boolean; fresh?: boolean; repeat?: boolean };

export interface Mouse {
  button: number;
  x: number;
  y: number;
  release: boolean;
  drag: boolean;
  wheel: -1 | 0 | 1;
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface TermEvents {
  key: [Key];
  /** All of a key arrived, and it is none that `Key` has, such as F5. */
  unknown_key: [];
  mouse: [Mouse];
  resize: [{ cols: number; rows: number }];
  focus: [boolean];
  /** Bracketed paste (mode 2004): the pasted text, raw (may hold newlines and control characters). */
  paste: [string];
  /** The terminal went away (input closed or output broken): the pane or its session is gone. */
  hangup: [];
  /** Cell size in pixels (CSI 16 t reply or a mode-2048 resize report). */
  cellsize: [CellSize];
  /** The terminal's colours changed to a dark (true) or light theme (mode 2031). */
  theme: [boolean];
}

type TermEvent = { [K in keyof TermEvents]: [K, ...TermEvents[K]] }[keyof TermEvents];

const ESC = '\x1b';
/** The numeric keypad in the Kitty protocol: characters from 57399 on, then these keys. */
const KEYPAD = 57399;
const KEYPAD_CHARS = '0123456789./*-+\r=,';
const KEYPAD_KEYS: (KeyName | null)[] = ['left', 'right', 'up', 'down', 'pgup', 'pgdn', 'home', 'end', null, 'delete'];
/** What a release calls the keys that are characters to the terminal. The others go by their name. */
const KEY_CHARS: Partial<Record<KeyName, string>> = { enter: '\r', tab: '\t', backtab: '\t', backspace: '\x7f', esc: ESC };
const CSI_KEYS: Record<string, KeyName> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'backtab' };
const TILDE_KEYS: Record<string, KeyName> = { '5': 'pgup', '6': 'pgdn', '3': 'delete', '1': 'home', '4': 'end' };
const PASTE_END = `${ESC}[201~`;
/** How long an unfinished escape sequence may wait for its next bytes. */
const ESC_WAIT_MS = 30;
const SEQ_WAIT_MS = 200;
const PASTE_WAIT_MS = 1500;
/** How long the reply to a probe that gave up may still come. After that it counts as lost. */
const LATE_MS = 2000;
/** Second bytes that start an OSC / DCS / APC / PM / SOS string (also Alt+] / P / _ / ^ / X). */
const STRING_INTROS = new Set([']', 'P', '_', '^', 'X']);

/**
 * Could `c`, the byte after ESC <intro>, start a reply the terminal sends unasked (a late probe
 * answer)? OSC replies start with a number (`ESC ] 11;rgb:…`), Kitty graphics replies with `G`
 * (`ESC _ G…`), DCS replies with a digit, `>` or `!` (DECRQSS, XTVERSION, DA3). PM / SOS: never.
 */
function fitsReply(intro: string, c: string): boolean {
  if (intro === ']') return /\d/.test(c);
  if (intro === '_') return c === 'G';
  if (intro === 'P') return /[\d>!]/.test(c);
  return false;
}

/** Characters a text prompt accepts as typed: no C0/C1 controls, no DEL. */
export function isPrintable(ch: string): boolean {
  return ch.length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(ch);
}

/** Pasted text for a prompt: CRLF/CR become '\n' (or a space when single-line), tabs a space, other controls dropped. */
export function cleanPaste(s: string, multiline: boolean): string {
  const t = s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  return (multiline ? t : t.replace(/\n/g, ' ')).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

export class Term extends EventEmitter<TermEvents> {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
  cols = 80;
  rows = 24;
  private buf = '';
  /** Text collected since ESC[200~ (null when not inside a bracketed paste). */
  private paste: string | null = null;
  /** What the current read holds, emitted once all of it is decoded: only then is it known how many keys came together. */
  private decoded: TermEvent[] = [];
  private stallTimer: NodeJS.Timeout | null = null;
  /** When the unfinished unit at the start of buf began waiting (new bytes never extend its wait). */
  private pendingSince: number | null = null;
  private active = false;
  private left = false;
  /** The probe that waits for replies. They do not say whose they are, so there is only one at a time. */
  private probe: { done: Promise<void>; reply: (s: string) => void; wait: () => void; end: () => void } | null = null;
  /** Probes that gave up before their reply came, each with when that reply counts as lost. Theirs come first. */
  private late: number[] = [];
  /** No probe is sent until the next enter(): another app gets the terminal. */
  private settling = false;
  private onSettled: (() => void) | null = null;
  private readonly releases: boolean;
  /** Keys that were let go since they last came: characters in lower case (a release names the unshifted key), or names. */
  private readonly letGo = new Set<string>();

  /** `releases`: ask for key releases (Kitty keyboard protocol). A terminal without them ignores that. */
  constructor(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout, o: { releases?: boolean } = {}) {
    super();
    this.input = input;
    this.output = output;
    this.releases = o.releases ?? false;
  }

  write(s: string): void {
    this.output.write(s);
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.left = false;
    this.settling = false;
    if (this.input.isTTY) this.input.setRawMode(true);
    this.input.setEncoding('utf8');
    this.input.on('data', this.onData);
    this.input.on('end', this.onHangup);
    this.input.on('close', this.onHangup);
    this.output.on('error', this.onHangup);
    this.input.resume();
    this.cols = this.output.columns || 80;
    this.rows = this.output.rows || 24;
    this.output.on('resize', this.onResize);
    // alt screen, hide cursor, button+drag mouse (SGR), focus events, in-band resize (2048), bracketed paste (2004), theme changes (2031)
    this.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?1000h${ESC}[?1002h${ESC}[?1006h${ESC}[?1004h${ESC}[?2048h${ESC}[?2004h${ESC}[?2031h`);
    // Event types only: text still comes as plain text, whatever the layout or input method.
    if (this.releases) this.write(`${ESC}[>2u`);
  }

  /** Restore the terminal. Synchronous and idempotent, so it is safe from a process 'exit' handler. */
  leave(): void {
    if (!this.active) return;
    this.active = false;
    this.left = true;
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    this.pendingSince = null;
    this.buf = '';
    this.paste = null;
    this.letGo.clear();
    this.decoded = [];
    this.probe?.end();
    this.late = []; // whoever reads the terminal next gets them (see settle)
    this.onSettled?.();
    if (this.releases) this.write(`${ESC}[<u`);
    this.write(`${ESC}[?2031l${ESC}[?2004l${ESC}[?2048l${ESC}[?1004l${ESC}[?1006l${ESC}[?1002l${ESC}[?1000l${ESC}[0m${ESC}[?25h${ESC}[?1049l`);
    this.input.off('data', this.onData);
    this.input.off('end', this.onHangup);
    this.input.off('close', this.onHangup);
    // Home re-enters terms (its own, the canvas', the editor's) in one process: never pile up listeners.
    this.output.off('error', this.onHangup);
    this.output.off('resize', this.onResize);
    if (this.input.isTTY) this.input.setRawMode(false);
    this.input.pause();
  }

  private onHangup = (): void => {
    this.emit('hangup');
  };

  private onResize = (): void => {
    this.cols = this.output.columns || this.cols;
    this.rows = this.output.rows || this.rows;
    this.emit('resize', { cols: this.cols, rows: this.rows });
  };

  /**
   * Kitty graphics support (`a=q` probe; a DA1 reply with no `_G` reply first means no) and the cell
   * size in pixels (CSI 16 t), for the M3b pixel tier.
   */
  async probeGraphics(timeoutMs = 400): Promise<{ kitty: boolean; cell: CellSize | null }> {
    let cell: CellSize | null = null;
    const onCell = (c: CellSize) => (cell = c);
    this.on('cellsize', onCell);
    const replies = await this.ask(QUERY_CELL_SIZE + kittyProbe(PROBE_ID, true), timeoutMs);
    // The cell-size reply precedes DA1, but give a straggler a moment.
    if (!cell) await new Promise((r) => setTimeout(r, 30));
    this.off('cellsize', onCell);
    return { kitty: probeResult(replies.join(''), PROBE_ID) === true, cell };
  }

  /** The replies to `query`, which ends with a DA1 request: every terminal answers that, so its reply ends the wait. */
  private async ask(query: string, timeoutMs: number): Promise<string[]> {
    while (this.probe) await this.probe.done;
    if (this.left || this.settling) return []; // whoever reads the terminal next would get the replies
    const replies: string[] = [];
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    let timer: NodeJS.Timeout | undefined;
    const end = () => {
      clearTimeout(timer);
      this.probe = null;
      resolve();
    };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.late.push(Date.now() + LATE_MS);
        end();
      }, timeoutMs);
    };
    this.probe = { done, reply: (s) => void replies.push(s), wait, end };
    wait();
    this.write(query);
    await done;
    return replies;
  }

  /** A reply to a probe: to the oldest one that still waits for its DA1, which may have given up by now. */
  private onReply(s: string): void {
    const last = /^\x1b\[\?[\d;]*c$/.test(s);
    this.dropLost();
    if (this.late.length) {
      if (!last) return;
      this.late.shift();
      if (!this.late.length) this.probe?.wait(); // its own reply is only next: count its time from here
    } else {
      this.probe?.reply(s);
      if (last) this.probe?.end();
    }
    if (last && !this.probe && !this.late.length) this.onSettled?.();
  }

  private dropLost(): void {
    this.late = this.late.filter((lost) => lost > Date.now());
  }

  /**
   * Before leave(), where another app reads the same terminal next: it would take a reply that is still to
   * come for one of its own. Sends no more probes and waits until all replies are in, `maxMs` at most.
   */
  async settle(maxMs = 1000): Promise<void> {
    this.settling = true;
    this.dropLost();
    if (this.left || (!this.probe && !this.late.length)) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, maxMs);
      this.onSettled = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.onSettled = null;
  }

  /** Probe fg/bg via OSC 10/11 (M0-5). */
  async probeTheme(timeoutMs = 400): Promise<{ fg: Rgb | null; bg: Rgb | null }> {
    const replies = await this.ask(`${ESC}]10;?\x07${ESC}]11;?\x07${ESC}[c`, timeoutMs);
    const parse = (n: number): Rgb | null => {
      const r = replies.find((x) => x.startsWith(`${ESC}]${n};`));
      const m = r && /rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(r);
      if (!m) return null;
      const c = (h: string) => Math.round((parseInt(h, 16) / (16 ** h.length - 1)) * 255);
      return { r: c(m[1]!), g: c(m[2]!), b: c(m[3]!) };
    };
    return { fg: parse(10), bg: parse(11) };
  }

  private onData = (d: string): void => this.feed(d);

  /** Part of a key or a report arrived, and the rest may still come. */
  get pending(): boolean {
    return this.paste === null && this.buf.length > 0;
  }

  /** Feed raw input (public for tests). Keys, mouse, paste and replies are emitted synchronously. */
  feed(d: string): void {
    this.buf += d;
    this.drain();
    this.flush();
  }

  private flush(): void {
    const together = this.decoded.filter(([type]) => type === 'key').length > 1;
    this.decoded.reverse();
    // leave() in a handler drops the rest.
    for (let e = this.decoded.pop(); e; e = this.decoded.pop()) {
      if (e[0] === 'key' && together && !e[1].alt && (e[1].kind === 'char' || ['enter', 'tab', 'backspace'].includes(e[1].name))) e = ['key', { ...e[1], burst: true }];
      this.emit(...(e as ['key', Key]));
    }
  }

  private drain(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
    for (;;) {
      if (this.paste !== null) {
        const end = this.buf.indexOf(PASTE_END);
        if (end < 0) {
          // Keep a possibly split end marker in buf; everything before it is pasted text.
          let keep = Math.min(PASTE_END.length - 1, this.buf.length);
          while (keep > 0 && !PASTE_END.startsWith(this.buf.slice(this.buf.length - keep))) keep--;
          this.paste += this.buf.slice(0, this.buf.length - keep);
          this.buf = this.buf.slice(this.buf.length - keep);
          break;
        }
        const text = this.paste + this.buf.slice(0, end);
        this.paste = null;
        this.buf = this.buf.slice(end + PASTE_END.length);
        this.decoded.push(['paste', text]);
        continue;
      }
      if (!this.buf.length) break;
      const consumed = this.parseOne(this.buf);
      if (consumed === 0) break;
      this.buf = this.buf.slice(consumed);
      this.pendingSince = null;
    }
    if (this.paste !== null) {
      this.stallTimer = setTimeout(() => this.stall(), PASTE_WAIT_MS);
    } else if (this.buf.length) {
      // The wait is counted from when this unit started, so a stream of new bytes cannot hold it open.
      this.pendingSince ??= Date.now();
      const short = this.buf === ESC || (this.buf.length === 2 && STRING_INTROS.has(this.buf[1]!) && !this.probing);
      const ms = Math.max(0, (short ? ESC_WAIT_MS : SEQ_WAIT_MS) - (Date.now() - this.pendingSince));
      this.stallTimer = setTimeout(() => this.stall(), ms);
    } else this.pendingSince = null;
  }

  /** A probe is waiting for replies (strings are then always parsed as replies). */
  private get probing(): boolean {
    return !!this.probe;
  }

  /** Input stopped mid-sequence: a lone ESC is the Esc key; an unfinished sequence is dropped (never typed). */
  private stall(): void {
    this.expire();
    this.flush();
  }

  private expire(): void {
    this.stallTimer = null;
    if (this.paste !== null) {
      const text = this.paste + this.buf;
      this.paste = null;
      this.buf = '';
      this.decoded.push(['paste', text]);
      return;
    }
    this.pendingSince = null;
    if (!this.buf.startsWith(ESC)) return;
    const intro = this.buf[1];
    if (intro && STRING_INTROS.has(intro) && !this.probing) {
      // No terminator in time and no probe asked for one: it was Alt+<intro>; what followed was typed.
      const rest = this.buf.slice(2);
      this.buf = '';
      this.decoded.push(['key', { kind: 'char', ch: intro, ctrl: false, alt: true }]);
      if (rest) {
        this.buf = rest;
        this.drain();
      }
      return;
    }
    this.buf = '';
    this.named('esc');
  }

  /** Parse one input unit at the start of `s`; returns chars consumed (0 = incomplete). */
  private parseOne(s: string): number {
    if (s[0] !== ESC) return this.plain(s, false);
    if (s.length < 2) return 0;
    const n = s[1]!;
    // ESC ESC…: the first is the Esc key; the second starts the next unit (never Alt+Esc).
    if (n === ESC) {
      this.named('esc');
      return 1;
    }
    if (n === '[') return this.parseCsi(s);
    if (STRING_INTROS.has(n)) {
      // Outside a probe, ESC _ (etc.) is usually Alt+_ typed by the user: a string only when the
      // next byte fits a reply. Alone, wait ESC_WAIT_MS for that byte (stall() then emits Alt+key).
      if (!this.probing) {
        if (s.length < 3) return 0;
        if (!fitsReply(n, s[2]!)) return 1 + this.plain(s.slice(1), true);
      }
      return this.parseString(s);
    }
    if (n === 'O') {
      if (s.length < 3) return 0;
      const name = s[2] === 'Z' ? undefined : CSI_KEYS[s[2]!];
      if (name) this.named(name);
      else if (/[\x40-\x7e]/.test(s[2]!)) this.decoded.push(['unknown_key']);
      return 3;
    }
    // Alt+key
    return 1 + this.plain(s.slice(1), true);
  }

  /** One key that is not an escape sequence (optionally Alt-prefixed). */
  private plain(s: string, alt: boolean): number {
    const c = s[0]!;
    const code = c.charCodeAt(0);
    if (c === '\r' || c === '\n') this.named('enter', { alt });
    else if (c === '\t') this.named('tab', { alt });
    else if (code === 0x7f || code === 0x08) this.named('backspace', { alt });
    else if (code < 0x20) {
      const ch = String.fromCharCode(code + 96);
      this.decoded.push(['key', { kind: 'char', ch, ctrl: true, alt, ...this.fresh(ch) }]);
    }
    else {
      const ch = String.fromCodePoint(s.codePointAt(0)!);
      this.decoded.push(['key', { kind: 'char', ch, ctrl: false, alt, ...this.fresh(ch.toLowerCase()) }]);
      return ch.length;
    }
    return 1;
  }

  private fresh(id: string): { fresh?: true } {
    return this.letGo.delete(id) ? { fresh: true } : {};
  }

  private named(name: KeyName, o: { shift?: boolean; alt?: boolean } = {}): void {
    this.decoded.push(['key', { kind: 'key', name, shift: false, ...o, ...this.fresh(KEY_CHARS[name] ?? name) }]);
  }

  /** `CSI code;mods u`: a key that is no plain text, which means the same as its old form. */
  private kittyKey(code: number, mods: number): void {
    const alt = !!(mods & 2);
    const unknown = () => void this.decoded.push(['unknown_key']);
    if (!code) return;
    // Super, Hyper and Meta are not for us; from 57344 on are keys without a character.
    if (mods & 0b111000) return unknown();
    const keypad = keypadKey(code);
    if (keypad) return this.named(keypad, { shift: !!(mods & 1), alt });
    if (code >= 57344 && code <= 63743) return unknown();
    if (code === 27 || (code === 91 && mods & 4)) this.named('esc');
    else if (code === 9 && mods & 1) this.named('backtab', { shift: true, alt });
    else if (mods & 4 && code !== 9 && code !== 13 && code !== 127) {
      if (code === 32 || (code >= 64 && code < 127)) this.plain(String.fromCharCode(code & 0x1f), alt);
      else unknown();
    } else {
      const ch = String.fromCodePoint(code);
      this.plain(mods & 1 ? ch.toUpperCase() : ch, alt);
    }
  }

  private parseCsi(s: string): number {
    const m = /^\x1b\[([<?>=]?)([\d;:]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(s);
    if (m) {
      const [all, priv, params, , final] = m;
      const n = this.decoded.length;
      this.csi(priv!, params!, final!, all!);
      const e = this.decoded[n];
      // Reported as a repeat: whatever was let go before, this one is held.
      if (e?.[0] === 'key' && /^\d*;\d*:2(;|$)/.test(params!)) e[1] = { ...e[1], repeat: true, fresh: undefined };
      return all!.length;
    }
    // A valid prefix: wait for the rest (the stall timer drops it if it never comes).
    if (/^\x1b\[[<?>=]?[\d;:]*[\x20-\x2f]*$/.test(s)) return 0;
    // Malformed: swallow it through its final byte, or up to the byte that broke it. Its bytes are
    // never emitted as keys.
    for (let i = 2; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i + 1;
      if (c < 0x20 || c > 0x7e) return i;
    }
    return s.length;
  }

  /** OSC (BEL or ST terminated) and DCS/APC/PM/SOS (ST terminated) strings. */
  private parseString(s: string): number {
    const st = s.indexOf(`${ESC}\\`, 2);
    const bel = s[1] === ']' ? s.indexOf('\x07', 2) : -1;
    const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st >= 0 ? st + 2 : -1;
    if (end < 0) return s.length > 4096 ? s.length : 0;
    if (s[1] === ']' || s[1] === '_') {
      this.onReply(s.slice(0, end));
    }
    return end;
  }

  private csi(priv: string, params: string, final: string, all: string): void {
    if (priv === '?' && final === 'c') {
      this.onReply(all);
      return;
    }
    if (priv === '?' && final === 'n') {
      const scheme = /^997;([12])$/.exec(params)?.[1];
      if (scheme) this.decoded.push(['theme', scheme === '1']);
      return;
    }
    if (priv === '<' && (final === 'M' || final === 'm')) {
      const [b = 0, x = 1, y = 1] = params.split(';').map(Number);
      const wheel = b & 64 ? ((b & 1) ? 1 : -1) : 0;
      this.decoded.push(['mouse', { button: b & 3, x: x - 1, y: y - 1, release: final === 'm', drag: !!(b & 32), wheel: wheel as -1 | 0 | 1 }]);
      return;
    }
    if (final === 'I' || final === 'O') {
      if (!params) this.decoded.push(['focus', final === 'I']);
      return;
    }
    if (final === 't') {
      const r = parseCsiT(params);
      // Cell size first: the resize handler then renders (once) at the new cell size.
      if (r?.cell) this.decoded.push(['cellsize', r.cell]);
      if (r?.kind === 'resize' && r.rows && r.cols) {
        this.rows = r.rows;
        this.cols = r.cols;
        this.decoded.push(['resize', { cols: r.cols, rows: r.rows }]);
      }
      return;
    }
    if (final === '~' && params === '200') {
      this.paste = '';
      return;
    }
    const [mod, event] = (params.split(';')[1] ?? '').split(':').map(Number);
    const mods = (mod || 1) - 1;
    const first = parseInt(params, 10) || 0;
    const code = KEYPAD_CHARS.codePointAt(first - KEYPAD) ?? first;
    const named = final === '~' ? TILDE_KEYS[code] : CSI_KEYS[final];
    if (event === 3) {
      const id = final !== 'u' ? named : (keypadKey(code) ?? (code <= 0x10ffff ? String.fromCodePoint(code).toLowerCase() : undefined));
      if (id) this.letGo.add(id);
      return;
    }
    if (final === 'u' && !priv) {
      return void (code <= 0x10ffff && this.kittyKey(code, mods));
    }
    if (named) this.named(named, { shift: !!(mods & 1), alt: !!(mods & 2) });
    // Function keys and such. Other sequences are reports.
    else if (!priv && /[~EPQRS]/.test(final) && params !== '201') this.decoded.push(['unknown_key']);
  }
}

const keypadKey = (code: number): KeyName | null => KEYPAD_KEYS[code - KEYPAD - KEYPAD_CHARS.length] ?? null;

/** Relative luminance check used to pick the light or dark palette. */
export function isDark(bg: Rgb | null): boolean {
  if (!bg) return true;
  return 0.2126 * bg.r + 0.7152 * bg.g + 0.0722 * bg.b < 128;
}
