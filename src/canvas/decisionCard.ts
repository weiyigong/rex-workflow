/**
 * The card on which a person decides a gate: what to read, the choices, feedback, and the commit to
 * confirm. It draws a DecisionModel into a Screen and turns keys, clicks and pastes into steps of it. The
 * host sends what comes out, and opens files; the card itself reads nothing and decides nothing.
 */
import { type ChoiceRow, type DecisionModel, type Evidence, type Phase, shortSha } from './decisionModel.ts';
import { type Screen, type Style, fit, textWidth, wrap } from './buffer.ts';
import { DOUBLE_CLICK_MS } from './interaction.ts';
import type { Palette } from './renderer.ts';
import type { Key, Mouse } from './term.ts';
import { type EditSize, type TextEdit, drawEdit, editClick, editKey, editWheel, newEdit, pasteText, showCursor, textRows } from './textEdit.ts';
import type { Rect } from './widgets.ts';

export type CardEvent =
  | { kind: 'close' }
  | { kind: 'send'; params: NonNullable<ReturnType<DecisionModel['submit']>> }
  | { kind: 'view'; evidence: Evidence }
  | null;

type ControlId = `see:${number}` | `pick:${string}` | 'text' | 'ack' | 'send' | 'cancel' | 'confirm' | 'back' | 'close';
interface Control extends Rect {
  id: ControlId;
  face: string[];
}
type Tone = 'fg' | 'dim' | 'accent' | 'needs' | 'quiet' | 'ok' | 'error';
interface Word {
  x: number;
  y: number;
  text: string;
  tone: Tone;
  bold: boolean;
}

const CARD_W = 90;
const MIN = { cols: 24, rows: 8 };
const LABEL_W = 10;
const TEXT_ROWS = [3, 10] as const;
/** A key that comes again sooner is held down (longer than the usual delay before keys repeat). */
const HELD_MS = 600;

const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const button = (label: string, w = Infinity) => `[ ${fit(label, w - 4)} ]`;

export class DecisionCard {
  readonly model: DecisionModel;
  /** The control in use. None when a step begins: Enter then decides nothing. */
  private focus: ControlId | null = null;
  /** Nobody asked for this card, and the user may be typing: a key picks only when it comes twice in a row. */
  private guard: { key: string | null } | null;
  private readonly asked: ControlId | null;
  private readonly now: () => number;
  private step: Phase;
  private since: number;
  private press: ControlId | null = null;
  /** The last letter or digit, and when it came: also one that did nothing, or a held key would pass for a new one. */
  private last: { ch: string; at: number } | null = null;
  private readonly edit: TextEdit;
  private scroll = 0;
  private follow = false;
  private rect: Rect | null = null;
  private body: Rect = { x: 0, y: 0, w: 1, h: 1 };
  private controls: Control[] = [];
  private foot: Control[] = [];

  constructor(model: DecisionModel, o: { guarded?: boolean; key?: string; now?: () => number } = {}) {
    this.model = model;
    this.guard = o.guarded ? { key: null } : null;
    this.now = o.now ?? Date.now;
    this.edit = newEdit(model.draft);
    this.step = model.phase;
    this.since = this.now();
    const asked = o.key === undefined ? undefined : model.choiceFor(o.key);
    this.asked = asked ? `pick:${asked.id}` : null;
    if (asked) {
      this.last = { ch: o.key!, at: this.since };
      model.notice = { text: `Press ${o.key} again to pick ${asked.label}`, error: false };
    }
  }

  private sync(): void {
    const p = this.model.phase;
    if (p === this.step) return;
    this.step = p;
    this.since = this.now();
    this.press = null;
    this.scroll = 0;
    this.focus = p.kind === 'writing' ? 'text' : null;
    this.follow = p.kind === 'writing';
  }

  key(k: Key): CardEvent {
    this.sync();
    this.press = null;
    const m = this.model;
    const now = this.now();
    const held = k.kind === 'char' && this.last?.ch === k.ch && now - this.last.at < HELD_MS;
    if (k.kind === 'char') this.last = { ch: k.ch, at: now };
    if (this.guard && (k.kind !== 'char' || k.ch !== this.guard.key)) this.guard.key = null;
    if (k.kind === 'key' && k.name === 'esc') return m.back() ? null : { kind: 'close' };
    const step = m.phase.kind;
    if (!this.rect || step === 'sending' || step === 'decided') return null;
    if (!m.notice?.error) m.notice = null;
    const tab = k.kind === 'key' && (k.name === 'tab' || k.name === 'backtab');
    const save = k.kind === 'char' && k.ctrl && !k.alt && k.ch === 's';
    if (step === 'writing' && this.focus === 'text' && (k.burst || !(tab || save))) {
      if (!this.typed(k) && k.kind === 'key') this.page(k.name);
      return null;
    }
    // Typed ahead, or pasted into a terminal that does not mark a paste: not a decision.
    if (k.burst) return this.say('Several keys came at once, so none was used: press one at a time');
    if (k.kind === 'char') {
      if (save && step === 'writing') return this.sent(m.submit());
      if (k.ctrl || k.alt) return null;
      return k.ch === ' ' && step !== 'writing' ? this.use(this.focus) : this.letter(k, held);
    }
    if (k.name === 'enter') return k.alt ? null : this.use(this.focus);
    if (k.name === 'tab' || k.name === 'down' || k.name === 'right') this.move(1);
    else if (k.name === 'backtab' || k.name === 'up' || k.name === 'left') this.move(-1);
    else this.page(k.name);
    return null;
  }

  private letter(k: Extract<Key, { kind: 'char' }>, held: boolean): CardEvent {
    const m = this.model;
    const step = m.phase.kind;
    if (step === 'writing') {
      this.typed(k);
      return null;
    }
    // One long press must not pick a choice and then confirm it too.
    if (held && (step === 'choosing' ? m.choiceFor(k.ch) : step === 'confirming' && k.ch === 'y')) return this.say(`Let go of ${k.ch}, then press it again`);
    if (step === 'choosing') {
      const c = m.choiceFor(k.ch);
      if (c && this.guard && this.guard.key !== k.ch) {
        this.guard.key = k.ch;
        return this.say(`This card opened by itself; press ${k.ch} again`);
      }
      if (c) {
        this.guard = null;
        return this.use(`pick:${c.id}`);
      }
    }
    if (step === 'confirming') {
      if (k.ch === 'y') return this.sent(m.submit());
      if (k.ch === 'n') return m.back(), null;
      if (k.ch === 'A' && m.phase.kind === 'confirming' && m.phase.audit.ackRequired) {
        m.acknowledge(true);
        this.go('ack');
        return null;
      }
    }
    if (k.ch !== 'v') return null;
    return m.evidence.length ? this.use('see:0') : this.say('Nothing to read yet');
  }

  paste(text: string): void {
    this.sync();
    if (this.model.phase.kind !== 'writing' || !this.rect) return void this.say('Paste ignored: only feedback takes text');
    this.go('text');
    pasteText(this.edit, text, true);
    this.model.write(this.edit.text);
  }

  mouse(m: Mouse): CardEvent {
    this.sync();
    const step = this.model.phase.kind;
    if (!this.rect || step === 'sending' || step === 'decided') return null;
    const x = m.x - this.body.x;
    const y = m.y - this.body.y + this.scroll;
    const c = this.foot.find((q) => inside(q, m.x, m.y)) ?? (inside(this.body, m.x, m.y) ? this.controls.find((q) => inside(q, x, y)) : undefined);
    if (m.wheel) {
      if (c?.id !== 'text' || !editWheel(this.edit, m.wheel * 3, c.h, this.size)) this.scroll += m.wheel * Math.min(3, this.body.h);
      return null;
    }
    if (m.drag) return null;
    const pressed = this.press;
    this.press = null;
    if (m.release) {
      if (!c || c.id !== pressed) return null;
      this.focus = c.id;
      // The second click of a double click must not reach what the first one brought up.
      this.since = this.now();
      return this.use(c.id);
    }
    if (m.button !== 0 || !inside(this.rect, m.x, m.y) || this.now() - this.since < DOUBLE_CLICK_MS) return null;
    this.guard = null;
    if (c?.id === 'text') {
      this.focus = 'text';
      editClick(this.edit, x - c.x, y - c.y, this.size);
    } else this.press = c?.id ?? null;
    return null;
  }

  /** The pane lost the focus: a button held down there is let go somewhere else. */
  blur(): void {
    this.press = null;
  }

  private say(text: string): null {
    this.model.notice = { text, error: false };
    return null;
  }

  private sent(params: ReturnType<DecisionModel['submit']>): CardEvent {
    if (params) return { kind: 'send', params };
    if (this.model.phase === this.step && this.step.kind === 'writing') this.go('text');
    return null;
  }

  private get size(): EditSize {
    return { multiline: true, width: this.body.w - 1, page: TEXT_ROWS[0] };
  }

  private typed(k: Key): boolean {
    const did = editKey(this.edit, k, this.size);
    if (did === 'changed') this.model.write(this.edit.text);
    if (did) this.go('text');
    return !!did;
  }

  private go(id: ControlId): void {
    this.focus = id;
    this.follow = true;
  }

  private move(d: 1 | -1): void {
    this.guard = null;
    const ids = [...this.controls, ...this.foot].map((c) => c.id);
    const i = this.focus ? ids.indexOf(this.focus) : -1;
    const first = this.asked && ids.includes(this.asked) ? this.asked : (ids.find((id) => id.startsWith('pick:') || id === 'ack' || id === 'confirm') ?? ids[0]);
    if (first) this.go(i < 0 ? first : ids[(i + d + ids.length) % ids.length]!);
  }

  private page(name: string): void {
    const page = Math.max(1, this.body.h - 1);
    this.scroll += { pgup: -page, pgdn: page, home: -1e6, end: 1e6 }[name] ?? 0;
  }

  private use(id: ControlId | null): CardEvent {
    const m = this.model;
    const p = m.phase;
    if (id === null) {
      if (p.kind === 'choosing') return this.say('Pick a choice with its key, or with the arrows and Enter');
      return p.kind === 'confirming' ? this.say('Press y to confirm, or n to go back') : null;
    }
    if (id.startsWith('see:')) {
      const evidence = m.evidence[Number(id.slice(4))];
      return evidence ? { kind: 'view', evidence } : null;
    }
    if (id.startsWith('pick:')) return this.sent(m.pick(id.slice(5)));
    if (id === 'send' || id === 'confirm') return this.sent(m.submit());
    if (id === 'cancel' || id === 'close') return { kind: 'close' };
    if (id === 'back') m.back();
    if (id === 'ack' && p.kind === 'confirming') m.acknowledge(!p.acked);
    return null;
  }

  private title(W: number): string {
    const m = this.model;
    const p = m.phase.kind === 'sending' ? m.phase.from : m.phase;
    const what = `${m.label} · iter ${m.iter}`;
    if (p.kind === 'confirming') {
      // The commit and its tests stay in sight in any pane, however far the rest is scrolled.
      const sha = p.audit.sha && shortSha(p.audit.sha);
      const tests = p.audit.tests === 'n/a' ? null : (TESTS[p.audit.tests]?.[0] ?? p.audit.tests);
      const full = ['Confirm', sha].filter(Boolean).join(' ') + (tests ? ` · tests ${tests}` : '');
      const head = textWidth(full) <= W ? full : [sha, tests].filter(Boolean).join(' · ');
      return W - textWidth(head) < 8 ? fit(head, W) : fit(`${head} · ${what}`, W);
    }
    const full = `Your decision · ${what}`;
    return fit(textWidth(full) <= W ? full : what, W);
  }

  private hint(): string {
    const m = this.model;
    const p = m.phase;
    if (p.kind === 'writing') return 'Ctrl-S sends · Tab to the buttons · Esc closes';
    if (p.kind === 'confirming') {
      // A short pane may have the overrides out of sight.
      const n = p.audit.overrides.length;
      const over = n ? `${n} override${n > 1 ? 's' : ''} · ` : '';
      return over + (p.audit.ackRequired && !p.acked ? 'A accepts untested code · n back' : 'y confirms · n goes back');
    }
    if (p.kind === 'sending') return 'Sending your decision… · Esc closes only the card';
    if (p.kind !== 'choosing') return 'Esc closes';
    const n = Math.min(9, m.choices.length);
    return [n > 1 ? `1-${n} choose` : '1 chooses', ...(this.vReads ? ['v reads'] : []), 'arrows + Enter', 'Esc closes'].join(' · ');
  }

  private get vReads(): boolean {
    return this.model.evidence.length > 0 && !this.model.choiceFor('v');
  }

  private footer(W: number): Control[] {
    const p = this.model.phase;
    const labels: [ControlId, string][] =
      p.kind === 'choosing' ? [['cancel', 'Cancel']]
      : p.kind === 'writing' ? [['send', `Send: ${p.choice.label}`], ['cancel', 'Cancel']]
      : p.kind === 'confirming' ? [['confirm', `Confirm: ${p.choice.label}`], ['back', 'Back']]
      : p.kind === 'stale' ? [['close', 'Close']] : [];
    const last = labels.at(-1);
    const left = last ? W - textWidth(button(last[1])) - 1 : W;
    const wide = labels.length < 2 || left >= Math.min(14, textWidth(button(labels[0]![1])));
    let x = 0;
    return labels.map(([id, label], y) => {
      const face = button(label, wide && labels.length > 1 && !y ? left : W);
      const c = { id, face: [face], x: wide ? x : 0, y: wide ? 0 : y, w: textWidth(face), h: 1 };
      x += c.w + 1;
      return c;
    });
  }

  private layout(W: number, room: number, o: { tall: boolean; gaps: boolean; first: string | null }): { words: Word[]; controls: Control[]; height: number } {
    const { tall, gaps, first } = o;
    const m = this.model;
    const p = m.phase.kind === 'sending' ? m.phase.from : m.phase;
    const words: Word[] = [];
    const controls: Control[] = [];
    let y = 0;
    const say = (text: string, tone: Tone = 'fg', { x = 0, bold = false } = {}) => {
      for (const t of wrap(text, W - x)) words.push({ x, y: y++, text: t, tone, bold });
    };
    const gap = () => { if (gaps && y) y++; };
    const fact = (label: string, text: string, tone: Tone = 'fg', bold = false) => {
      words.push({ x: 0, y, text: label, tone: 'dim', bold: false });
      say(text, tone, { x: LABEL_W, bold });
    };
    const read = () => {
      let x = 0;
      const all = m.evidence;
      if (all.length) gap();
      all.forEach((e, i) => {
        const face = button(e.label, W);
        if (x && x + textWidth(face) > W) {
          x = 0;
          y++;
        }
        controls.push({ id: `see:${i}`, face: [face], x, y, w: textWidth(face), h: 1 });
        x += textWidth(face) + 1;
      });
      if (all.length) y++;
    };

    if (first) say(first, 'needs', { bold: true });
    if (p.kind === 'confirming') {
      const a = p.audit;
      say(a.question, 'fg', { bold: true });
      gap();
      fact('Commit', a.sha ? (a.sha.length <= W - LABEL_W ? a.sha : shortSha(a.sha)) : 'none', 'fg', true);
      if (a.commits) fact('Changes', a.commits);
      const [tests, tone, more] = TESTS[a.tests] ?? [a.tests, 'quiet'];
      fact('Tests', tests + (more ?? ''), tone, tone !== 'dim');
      for (const o of a.overrides) fact('Override', o, 'needs');
      const note = m.noteFor(p.choice);
      if (note) fact('Feedback', note);
      if (a.ackRequired) {
        gap();
        const face = wrap(`${p.acked ? '[x]' : '[ ]'} Land untested code at ${shortSha(a.token)}`, W);
        controls.push({ id: 'ack', face, x: 0, y, w: Math.max(...face.map(textWidth)), h: face.length });
        y += face.length;
      }
      read();
      return { words, controls, height: y };
    }

    if (p.kind === 'stale') {
      say(`STALE · ${p.why}`, 'needs', { bold: true });
      say('Nothing can be decided on this card any more.', 'dim');
    } else {
      const lines = m.summary.flatMap((l) => {
        const indent = Math.min(4, l.search(/\S/));
        return wrap(l.slice(indent), W - indent).map((t) => ' '.repeat(indent) + t);
      });
      const most = Math.max(1, Math.floor(room / 3));
      const cut = lines.length > most && this.vReads;
      for (const l of cut ? lines.slice(0, most - 1) : lines) say(l);
      if (cut) say('… v opens all of it', 'dim');
    }
    const last = !tall && p.kind !== 'stale';
    if (!last) read();
    gap();
    const rows = m.choices.map((c) => ({ c, face: button(choiceFace(c), W - 2), says: choiceHint(c) }));
    const col = 2 + Math.max(0, ...rows.map((r) => textWidth(r.face))) + 2;
    const beside = rows.every((r) => col + textWidth(r.says) <= W);
    for (const { c, face, says } of rows) {
      const picked = p.kind === 'writing' && p.choice.id === c.id;
      if (picked) words.push({ x: 0, y, text: '▸', tone: 'accent', bold: true });
      if (says && beside) words.push({ x: col, y, text: says, tone: 'dim', bold: false });
      controls.push({ id: `pick:${c.id}`, face: [face], x: 2, y: y++, w: textWidth(face), h: 1 });
      if (says && !beside) say(says, 'dim', { x: 4 });
    }
    if (last) read();
    if (p.kind === 'writing') {
      gap();
      say(`Feedback for ${p.choice.label} (${p.choice.feedback})`, 'accent');
      const h = Math.min(Math.max(1, room - 1), Math.max(TEXT_ROWS[0], Math.min(TEXT_ROWS[1], textRows(this.edit.text, W - 1).length)));
      controls.push({ id: 'text', face: [], x: 0, y, w: W, h });
      y += h;
    } else if (p.kind === 'stale' && m.draft.trim()) {
      gap();
      say('What you wrote', 'accent');
      say(m.draft.trimEnd());
    }
    return { words, controls, height: y };
  }

  draw(scr: Screen, p: Palette): void {
    this.sync();
    if (scr.cols < MIN.cols || scr.rows < MIN.rows) {
      this.rect = null;
      scr.fill(0, 0, scr.cols, scr.rows, ' ');
      scr.text(0, 0, fit('pane too small to decide · Esc', scr.cols), { fg: p.needs, bold: true });
      return;
    }
    const m = this.model;
    const tall = scr.rows >= 16;
    const w = scr.cols < 48 ? scr.cols : Math.min(scr.cols - 2, CARD_W);
    const W = w - 4;
    const most = scr.rows - (tall ? 2 : 1);
    const foot = this.footer(W);
    const footH = Math.max(1, ...foot.map((c) => c.y + 1));
    const chrome = 3 + footH + (tall ? 2 : 0);
    let says = m.notice ? wrap(m.notice.text, W) : [fit(this.hint(), W)];
    const long = says.length > Math.max(1, Math.floor((most - chrome) / 2));
    if (long) says = [fit(m.notice!.text, W)];
    const room = most - chrome - says.length;
    const o = { tall, gaps: tall, first: long ? m.notice!.text : null };
    let L = this.layout(W, room, o);
    if (tall && L.height > room) L = this.layout(W, room, { ...o, gaps: false });
    const h = chrome + says.length + Math.min(room, L.height);
    const x = Math.floor((scr.cols - w) / 2);
    const y = Math.floor((scr.rows - 1 - h) / 2);
    this.rect = { x, y, w, h };
    const b = (this.body = { x: x + 2, y: y + (tall ? 3 : 2), w: W, h: Math.min(room, L.height) });

    const bg = { bg: p.barBg };
    const edge: Style = { ...bg, fg: p.accent };
    scr.fill(x, y, w, h, ' ', bg);
    scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', edge);
    scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', edge);
    for (let i = 1; i < h - 1; i++) {
      scr.put(x, y + i, '│', edge);
      scr.put(x + w - 1, y + i, '│', edge);
    }
    scr.text(b.x, y + 1, this.title(W), { ...edge, bold: true });

    const on = L.controls.find((c) => c.id === this.focus);
    if (on?.id === 'text') showCursor(this.edit, on.h, this.size);
    if (this.follow && on && !long) this.scroll = Math.max(on.y + on.h - b.h, Math.min(this.scroll, on.y - (on.id === 'text' ? 1 : 0)));
    this.follow = false;
    this.scroll = Math.max(0, Math.min(this.scroll, L.height - b.h));
    const shows = (ry: number) => ry >= this.scroll && ry < this.scroll + b.h;
    const top = b.y - this.scroll;
    for (const t of L.words) if (shows(t.y)) scr.text(b.x + t.x, top + t.y, fit(t.text, W - t.x), { ...bg, fg: p[t.tone], bold: t.bold });
    const live = (id: ControlId) => m.phase.kind !== 'sending' && !(m.phase.kind === 'stale' && id.startsWith('pick:'));
    this.controls = L.controls.filter((c) => live(c.id));
    this.foot = foot.map((c) => ({ ...c, x: b.x + c.x, y: y + h - 1 - footH + c.y }));
    const draw = (c: Control, at: { x: number; y: number }, seen: (row: number) => boolean) => c.face.forEach((face, i) => {
      const using = c.id === this.focus && live(c.id);
      if (seen(c.y + i)) scr.text(at.x + c.x, at.y + c.y + i, face, { ...bg, fg: live(c.id) ? p.accent : p.dim, bold: using, inverse: using });
    });
    for (const c of L.controls) {
      if (c.id === 'text') drawEdit(scr, p, { x: b.x + c.x, y: top + c.y, w: c.w, h: c.h }, this.edit, { multiline: true, focused: this.focus === 'text' && live('text'), bg: p.selBg, fg: live('text') ? p.fg : p.dim, clip: b });
      else draw(c, { x: b.x, y: top }, shows);
    }
    for (const c of this.foot) draw(c, { x: 0, y: 0 }, () => true);
    if (this.scroll > 0) scr.put(x + w - 2, b.y, '↑', edge);
    if (this.scroll + b.h < L.height) scr.put(x + w - 2, b.y + b.h - 1, '↓', edge);
    says.forEach((t, i) => scr.text(b.x, y + h - 1 - footH - says.length + i, t, { ...bg, fg: m.notice ? (m.notice.error ? p.needs : p.accent) : p.dim, bold: !!m.notice }));
  }
}

const TESTS: Record<string, [word: string, tone: Tone, more?: string]> = {
  passed: ['passed', 'ok'],
  failed: ['FAILED', 'error'],
  skipped: ['SKIPPED', 'needs', ' · no test command ran at this commit'],
  'not run': ['not run', 'quiet', ' at this commit'],
  'n/a': ['none to run', 'dim'],
};

function choiceFace(c: ChoiceRow): string {
  const place = c.keys.find((k) => /^[1-9]$/.test(k));
  const own = c.keys.find((k) => k !== place);
  return `${place ? `${place} ` : ''}${c.label}${own ? ` (${own})` : ''}`;
}

const choiceHint = (c: ChoiceRow) =>
  [c.leads, c.landing ? 'lands after you confirm' : null, c.feedback === 'none' ? null : `feedback ${c.feedback}`].filter(Boolean).join(' · ');
