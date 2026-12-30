/**
 * The card on which a person decides a gate: what to read, the choices, feedback, and the commit to
 * confirm. It draws a DecisionModel into a Screen and turns keys, clicks and pastes into steps of it. The
 * host sends what comes out, and opens files; the card itself reads nothing and decides nothing.
 */
import { type ChoiceRow, type DecisionModel, type Evidence, type Phase, diffWord, shortSha } from './decisionModel.ts';
import { type Screen, type Style, fit, textWidth, wrap } from './buffer.ts';
import { DOUBLE_CLICK_MS } from './interaction.ts';
import { HeldKeys } from './heldKeys.ts';
import { type ControlId, NOTE_X, NOTHING_SELECTED, TESTS, actionOf, holdOf, outcomesOf, reopens } from './inspectorDecision.ts';
import { type Row, drawRows, squeeze } from './inspectorRows.ts';
import type { Palette } from './renderer.ts';
import type { Key, Mouse } from './term.ts';
import { type EditSize, type TextEdit, cursorRow, drawEdit, editClick, editKey, editWheel, newEdit, pasteText, showCursor, textRows } from './textEdit.ts';
import { type HintAction, type Rect, actionId } from './widgets.ts';

export type CardEvent =
  | { kind: 'close' }
  | { kind: 'send'; params: NonNullable<ReturnType<DecisionModel['submit']>> }
  | { kind: 'view'; evidence: Evidence }
  | null;

interface Control extends Rect {
  id: ControlId;
  face: string[];
  /** Of a choice: what it says beside its face (`col`) or under it, and whether that is a warning. */
  says?: { text: string[]; col: number | null; warns: boolean };
}
type Tone = 'fg' | 'muted' | 'dim' | 'working' | 'accent' | 'needs' | 'quiet' | 'ok' | 'error';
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
const KEY_NAMES: Record<string, string> = { enter: 'Enter', ' ': 'Space', '^s': 'Ctrl-S' };

const keyId = (k: Key) => (k.kind === 'key' ? k.name : (k.ctrl ? '^' : '') + k.ch);
const inside = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const button = (label: string, w = Infinity) => `[ ${fit(label, w - 4)} ]`;

export class DecisionCard {
  readonly model: DecisionModel;
  /** The control in use. None until the user picks one: Enter then decides nothing. A choice in use is only selected. */
  private focus: ControlId | null = null;
  /** Nobody asked for this card, and the user may be typing: a key gives consent only when it comes twice in a row. */
  private guard: { key: string | null } | null;
  private readonly now: () => number;
  private step: Phase;
  /** When the last step came up, or a click or an answer changed what the next one would do: no click counts right after. */
  private since: number;
  /** When this step came up; long ago once the user moved in it. */
  private up: number;
  /** When this step came up where it is now: a click before that was seen selects nothing. */
  private began: number;
  /** When the button for what Enter does came to stand for what it does now: a click before that was seen was meant for something else. */
  private offered = -Infinity;
  /** What a button went down on, as `bind` names it: only its release on the very same thing uses that. */
  private press: { on: string; x: number; y: number } | null = null;
  /** The last click on a file. */
  private opened: { on: string; x: number; y: number; at: number } | null = null;
  /** Of whoever shows the card: also keys pressed before it opened, or that did nothing, may still be down. */
  private readonly keys: HeldKeys;
  /** The key being handled, when it may still be held down from the step before: it must not take the next one. */
  private held: string | null = null;
  private readonly edit: TextEdit;
  private scroll = 0;
  /** Bring the control in use into view: `step` leaves an error that needs the room, `user` does not. */
  private follow: 'step' | 'user' | null = null;
  /** Bring the cursor of the text into view (the wheel must be able to leave it). */
  private reveal = true;
  /** The scroll on the screen now. */
  private drawn = 0;
  private rect: Rect | null = null;
  private body: Rect = { x: 0, y: 0, w: 1, h: 1 };
  private controls: Control[] = [];
  private foot: Control[] = [];
  /** Drawn in the Inspector. */
  private inline = false;
  /** Nobody put the keyboard where it is: the Inspector did, which has it somewhere on the page to confirm. */
  private auto = false;
  /** Columns for the text, the cursor's included. */
  private textW = 1;
  /** The size of the text field as drawn last, and whether the cursor was in sight in it. */
  private field: { size: string; cursor: boolean } | null = null;
  /** The choice that was picked last, to go on from when the user comes back to the choices. */
  private last: ControlId | null = null;

  constructor(model: DecisionModel, o: { guarded?: boolean; key?: string; on?: string; now?: () => number; keys?: HeldKeys } = {}) {
    this.model = model;
    this.guard = o.guarded ? { key: null } : null;
    this.now = o.now ?? Date.now;
    this.keys = o.keys ?? new HeldKeys(this.now);
    this.edit = newEdit(model.draft);
    this.step = model.phase;
    this.since = this.up = this.began = this.now();
    // Asked for by its key or by a click on it: it is selected, and no more.
    const asked = o.key === undefined ? undefined : model.choiceFor(o.key);
    if (asked) this.saw({ kind: 'char', ch: o.key!, ctrl: false, alt: false });
    this.focus = asked ? `pick:${asked.id}` : ((o.on ?? null) as ControlId | null);
    if (this.focus?.startsWith('pick:')) this.last = this.focus;
    this.follow = 'step';
  }

  private sync(): void {
    const p = this.model.phase;
    if (p === this.step) return;
    this.step = p;
    this.since = this.up = this.began = this.now();
    this.press = null;
    this.scroll = 0;
    this.auto = false;
    // Back at the choices, the one that the user came from is still selected.
    this.focus = p.kind === 'writing' ? 'text' : p.kind === 'choosing' ? this.last : null;
    this.follow = 'step';
    this.reveal = true;
  }

  /** A key that the host used itself, to open this card or to come back to it: held down, it comes here next. */
  saw(k: Key): void {
    this.keys.press(k);
  }

  /** What Enter would use now. */
  get using(): ControlId | null {
    return this.focus;
  }

  /** Someone else brought this card back: from here on it is as one that opened by itself. */
  armGuard(): void {
    this.guard = { key: null };
  }

  key(k: Key): CardEvent {
    this.sync();
    this.press = null;
    const m = this.model;
    const key = keyId(k);
    this.held = this.keys.press(k) ? key : null;
    if (this.guard && key !== this.guard.key) this.guard.key = null;
    if (k.kind === 'key' && k.name === 'esc') return this.leave();
    const step = m.phase.kind;
    if (!this.rect || step === 'sending' || step === 'decided') return null;
    if (!m.notice?.error) m.notice = null;
    const tab = k.kind === 'key' && (k.name === 'tab' || k.name === 'backtab');
    const save = k.kind === 'char' && k.ctrl && !k.alt && k.ch === 's';
    if (step === 'writing' && this.focus === 'text' && (k.burst || !(tab || save))) {
      if (!this.typed(k) && k.kind === 'key') this.page(k.name);
      return null;
    }
    // The Inspector shows no buttons for the note, so there is nowhere to go from it but to send it or to leave it.
    if (step === 'writing' && this.inline && tab && !k.burst) return this.say(`${KEY_NAMES['^s']} sends the note, Esc goes back to the choices`);
    // Typed ahead, or pasted into a terminal that does not mark a paste: not a decision.
    if (k.burst) return this.say('Several keys came at once, so none was used: press one at a time');
    if (k.kind === 'char') {
      if (save && step === 'writing') return this.first(k) ? null : this.use('send');
      if (k.ctrl || k.alt) return null;
      return k.ch === ' ' && step !== 'writing' ? (this.first(k) ? null : this.activate()) : this.letter(k);
    }
    if (k.name === 'enter') return k.alt || this.first(k) ? null : this.activate();
    if (k.name === 'tab') this.move(1);
    else if (k.name === 'backtab') this.move(-1);
    else if (k.name === 'down' || k.name === 'right') this.arrow(1);
    else if (k.name === 'up' || k.name === 'left') this.arrow(-1);
    else this.page(k.name);
    return null;
  }

  /** One step back: from the commit or the note to the choices, and from those out of the card. What was written stays. */
  private leave(): CardEvent {
    return this.model.back() || this.model.unpick() ? null : { kind: 'close' };
  }

  /** On a guarded card: this key did not come just before, so it does nothing yet. */
  private first(k: Key): boolean {
    const key = keyId(k);
    if (!this.guard || this.guard.key === key) return false;
    this.guard.key = key;
    this.say(`This card opened by itself; press ${KEY_NAMES[key] ?? key} again`);
    return true;
  }

  /** Enter or Space on the control in use, or what stands for them: never on one that is out of sight. */
  private activate(): CardEvent {
    const c = this.controls.find((x) => x.id === this.focus);
    // Nobody moved here: a second Enter by the way must not use what has only just come up.
    if (this.focus !== null && this.now() - this.up < DOUBLE_CLICK_MS) return this.say('This has only just come up: look, then press it again');
    if (c) {
      const { h } = this.body;
      const rows = Math.min(c.y + c.h, this.scroll + h) - Math.max(c.y, this.scroll);
      // One that is taller than the page is in sight when it fills it.
      if (this.scroll !== this.drawn || rows < Math.min(c.h, h)) {
        this.follow = 'user';
        return this.model.notice ? null : this.say('That was out of sight: look, then press it again');
      }
    }
    return this.use(this.focus);
  }

  private letter(k: Extract<Key, { kind: 'char' }>): CardEvent {
    const m = this.model;
    const step = m.phase.kind;
    if (step === 'writing') {
      this.typed(k);
      return null;
    }
    if (step === 'choosing') {
      const c = m.choiceFor(k.ch);
      if (c) return this.select(`pick:${c.id}`);
    }
    if (m.phase.kind === 'confirming') {
      if (k.ch === 'y') return this.first(k) ? null : this.use('confirm');
      if (k.ch === 'n') return m.back(), null;
      if (k.ch === 'A' && m.phase.audit.ackRequired) {
        if (this.first(k)) return null;
        this.go('ack');
        return this.use('ack');
      }
    }
    if (k.ch !== 'v') return null;
    return this.read();
  }

  /** Selecting a choice sends nothing, also when it is selected already, so it takes no guard from the card either. */
  private select(id: ControlId): null {
    this.last = id;
    this.since = this.up = -Infinity;
    this.go(id);
    return null;
  }

  /** Would a click on `on` only select it? On a choice it never does more: what goes on is a button of its own. */
  private selects(on: string): boolean {
    return this.model.phase.kind === 'choosing' && on.startsWith('pick:');
  }

  /** The first there is to read. */
  private read(): CardEvent {
    const [first] = this.model.evidence;
    return first ? this.use(`see:${first.file}`) : this.say('Nothing to read yet');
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
      this.press = null;
      if (c?.id !== 'text' || !editWheel(this.edit, m.wheel * 3, c.h, this.size)) this.scroll += m.wheel * Math.min(3, this.body.h);
      return null;
    }
    const selects = !!c && this.selects(c.id);
    const clicked = this.pointer(m, inside(this.rect, m.x, m.y) ? (c?.id ?? '') : null);
    if (c?.id === 'text' && !m.release && !m.drag && this.press) {
      this.press = null;
      this.guard = null;
      this.focus = 'text';
      this.auto = false;
      editClick(this.edit, x - c.x, y - c.y, this.size);
    }
    if (!clicked || !c) return null;
    if (selects) {
      const { since } = this;
      this.select(c.id);
      this.since = since; // the second click of a double click goes no further
      return null;
    }
    if (this.model.phase.kind === 'writing' && c.id.startsWith('pick:')) {
      // Another choice than the one that the note is for: it is selected, and what was written is kept.
      if (c.id === `pick:${this.model.phase.choice.id}`) this.go('text');
      else {
        this.last = c.id;
        this.model.unpick();
        this.sync();
      }
      return null;
    }
    if (c.id === 'act') return this.activate();
    // While the note is written in the Inspector it keeps the keyboard: a file opens beside it.
    if (!(this.inline && step === 'writing' && c.id.startsWith('see:'))) this.focus = c.id;
    this.auto = false;
    return this.use(c.id);
  }

  /** The pointer on the host's last row, where `does` stands for a key of this card (null: for none). The same rules hold there. */
  hintMouse(m: Mouse, does: HintAction | null): CardEvent {
    this.sync();
    const step = this.model.phase.kind;
    if (!this.rect || m.wheel || !this.pointer(m, does && `key ${actionId(does)}`, does?.action === 'use') || !does) return null;
    if (does.action === 'back') return this.leave();
    if (step === 'sending' || step === 'decided') return null;
    switch (does.action) {
      case 'send': return this.use('send');
      case 'confirm': return this.use('confirm');
      case 'ack': return this.go('ack'), this.use('ack');
      case 'read': return this.read();
      case 'use': return this.activate();
      default: return null;
    }
  }

  /**
   * One event of the pointer over `on` (null: over nothing here). True: this ends a click on it. Every click on the card
   * comes through here, as each may give consent: it takes a press and a release on one thing, which must not have changed
   * meanwhile in anything that it stands for, and no less than a double click after the last such step. A file is only
   * read: the next one may be clicked at once, and neither click starts that time again. The second click of a double
   * click on one does nothing, whatever is under it by then. Selecting a choice needs only that the step was seen, and
   * `acts`, which does what Enter does, that this was: another choice may have been selected with a key just before.
   */
  private pointer(m: Mouse, on: string | null, acts = on === 'act'): boolean {
    const { press } = this;
    if (m.drag) {
      if (press && (m.x !== press.x || m.y !== press.y)) this.press = null;
      return false;
    }
    this.press = null;
    this.held = null;
    if (on === null || m.button !== 0) return false;
    if (!m.release) {
      const { opened } = this;
      const twice = opened && this.now() - opened.at < DOUBLE_CLICK_MS && (opened.on === on || (opened.x === m.x && opened.y === m.y));
      if (!twice && this.now() - (this.selects(on) ? this.began : acts ? Math.max(this.since, this.offered) : this.since) >= DOUBLE_CLICK_MS) this.press = { on: this.bind(on), x: m.x, y: m.y };
      return false;
    }
    if (press?.on !== this.bind(on)) return false;
    this.guard = null;
    if (on === '') return false;
    // The second click of a double click must not reach what this one brings up.
    if (on.startsWith('see:')) this.opened = { on, x: m.x, y: m.y, at: this.now() };
    else this.since = this.now();
    return true;
  }

  /** `on` and all that it stands for now: the decision, how far it is, and exactly what would be confirmed. */
  private bind(on: string): string {
    const { runId, node, iter, phase: p } = this.model;
    return JSON.stringify([on, runId, node, iter, p.kind, p.kind === 'choosing' ? this.focus : null, 'choice' in p ? p.choice.id : null, ...(p.kind === 'confirming' ? [p.audit, p.acked] : [])]);
  }

  /** The pane lost the focus, or its terminal: a button held down there is let go somewhere else. */
  blur(): void {
    this.press = null;
  }

  private say(text: string): null {
    this.model.notice = { text, error: false };
    return null;
  }

  private sent(params: ReturnType<DecisionModel['submit']>): CardEvent {
    if (params) return { kind: 'send', params };
    if (this.model.phase === this.step && this.step.kind === 'writing') this.go('text', 'step');
    return null;
  }

  private get size(): EditSize {
    return { multiline: true, width: this.textW - 1, page: TEXT_ROWS[0] };
  }

  private typed(k: Key): boolean {
    this.reveal = true;
    const did = editKey(this.edit, k, this.size);
    if (did === 'changed') this.model.write(this.edit.text);
    if (did) this.go('text');
    return !!did;
  }

  private go(id: ControlId, follow: 'step' | 'user' = 'user'): void {
    if (id.startsWith('pick:') && id !== this.focus) this.offered = this.now();
    this.focus = id;
    this.auto = false;
    this.follow = follow;
    this.reveal = true;
  }

  private move(d: 1 | -1): void {
    this.guard = null;
    this.since = this.up = -Infinity;
    // While a note is written another choice is not one Tab away.
    const ids = [...this.controls, ...this.foot].map((c) => c.id).filter((id) => id !== 'act' && (this.model.phase.kind !== 'writing' || !id.startsWith('pick:')));
    const i = this.focus ? ids.indexOf(this.focus) : -1;
    const first = d < 0 && this.model.phase.kind === 'choosing' ? ids.at(-1) : (ids.find((id) => id.startsWith('pick:') || id === 'ack' || id === 'confirm') ?? ids[0]);
    if (first) this.go(i < 0 ? first : ids[(i + d + ids.length) % ids.length]!);
    if (this.focus?.startsWith('pick:')) this.last = this.focus;
  }

  /** Among the choices the arrows stay with them: from anywhere else down goes to the first, and up to the last. */
  private arrow(d: 1 | -1): void {
    const picks = this.model.phase.kind === 'choosing' ? this.controls.map((c) => c.id).filter((id) => id.startsWith('pick:')) : [];
    if (!picks.length) return this.move(d);
    this.guard = null;
    const i = this.focus ? picks.indexOf(this.focus) : -1;
    this.select(picks[i < 0 ? (d > 0 ? 0 : picks.length - 1) : (i + d + picks.length) % picks.length]!);
  }

  private page(name: string): void {
    const page = Math.max(1, this.body.h - 1);
    this.scroll += { pgup: -page, pgdn: page, home: -1e6, end: 1e6 }[name] ?? 0;
  }

  private use(id: ControlId | null): CardEvent {
    const m = this.model;
    const p = m.phase;
    if (id === null) {
      if (p.kind === 'choosing') return this.say('Nothing is selected yet: the arrows or a number select a choice');
      return p.kind === 'confirming' ? this.say('Press y to confirm, or n to go back') : null;
    }
    if (id.startsWith('see:')) {
      const evidence = m.evidence.find((e) => e.file === id.slice(4));
      return evidence ? { kind: 'view', evidence } : this.say('That file is not part of this decision any more');
    }
    if (id === 'cancel' || id === 'close') return { kind: 'close' };
    if (id === 'back') return m.back(), null;
    // What is left gives consent, and each such step needs a key press of its own.
    if (this.held) return m.notice?.error ? null : this.say(`Let go of ${KEY_NAMES[this.held] ?? this.held}, wait 2 s, then press it again`);
    this.guard = null;
    if (id.startsWith('pick:')) {
      this.last = id;
      return this.sent(m.pick(id.slice(5)));
    }
    if (id === 'send' || id === 'confirm') return this.sent(m.submit());
    if (id === 'ack' && p.kind === 'confirming') {
      m.acknowledge(!p.acked);
      this.since = this.now();
    }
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
    if (p.kind === 'writing') return 'Ctrl-S sends · Tab to the buttons · Esc back';
    if (p.kind === 'confirming') {
      // A short pane may have the overrides out of sight.
      const n = p.audit.overrides.length;
      const over = n ? `${n} override${n > 1 ? 's' : ''} · ` : '';
      return over + (p.audit.ackRequired && !p.acked ? 'A accepts untested code · n back' : 'y confirms · n goes back');
    }
    if (p.kind === 'sending') return 'Sending your decision… · Esc closes only the card';
    if (p.kind !== 'choosing') return 'Esc closes';
    const n = Math.min(9, m.choices.length);
    const picked = this.focus?.startsWith('pick:');
    return [picked ? '↑/↓ other choices' : `↑/↓ select a choice`, ...(picked ? [] : [n > 1 ? `1-${n} too` : '1 too']), ...(this.focus?.startsWith('see:') ? ['Enter opens the file'] : []), ...(this.vReads ? ['v reads'] : []), 'Esc closes'].join(' · ');
  }

  private get vReads(): boolean {
    return this.model.evidence.length > 0 && !this.model.choiceFor('v');
  }

  /** The way out is always in the same place, so that nothing else ever comes under a pointer that is on it. */
  private footer(W: number): Control[] {
    const p = this.model.phase;
    const labels: [ControlId, string][] =
      p.kind === 'choosing' ? [...(this.focus?.startsWith('pick:') ? [['act', `Enter · ${actionOf(this.model, this.focus)}`] as [ControlId, string]] : []), ['cancel', 'Cancel']]
      : p.kind === 'writing' ? [['send', `Send: ${p.choice.label}`], ['cancel', 'Cancel']]
      : p.kind === 'confirming' ? [['confirm', `Confirm: ${p.choice.label}`], ['back', 'Back']]
      : p.kind === 'stale' ? [['close', 'Close']] : [];
    const last = labels.at(-1);
    const left = last ? W - textWidth(button(last[1])) - 1 : W;
    // Of the choices, one may be selected next: the room for its button is there before.
    const choosing = p.kind === 'choosing';
    const wide = (labels.length < 2 && !choosing) || left >= (choosing ? 14 : Math.min(14, textWidth(button(labels[0]![1]))));
    return labels.map(([id, label], i) => {
      const out = i === labels.length - 1;
      const face = button(label, wide && !out ? left : W);
      return { id, face: [face], x: wide && !out ? W - left : 0, y: !wide && out ? 1 : 0, w: textWidth(face), h: 1 };
    });
  }

  private layout(W: number, room: number, o: { tall: boolean; gaps: boolean; first: string | null }): { words: Word[]; controls: Control[]; height: number; none: number | null } {
    const { tall, gaps, first } = o;
    const m = this.model;
    const p = m.phase.kind === 'sending' ? m.phase.from : m.phase;
    const words: Word[] = [];
    const controls: Control[] = [];
    let none: number | null = null;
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
      all.forEach((e) => {
        const face = button(e.label, W);
        if (x && x + textWidth(face) > W) {
          x = 0;
          y++;
        }
        controls.push({ id: `see:${e.file}`, face: [face], x, y, w: textWidth(face), h: 1 });
        x += textWidth(face) + 1;
      });
      if (all.length) y++;
    };

    if (first) say(first, 'needs', { bold: true });
    if (p.kind === 'confirming') {
      const a = p.audit;
      say(a.question, 'fg', { bold: true });
      gap();
      const shaW = W - LABEL_W >= (a.sha?.length ?? 0) ? Infinity : Math.min(20, W - LABEL_W);
      fact('Commit', a.sha ? chunks(a.sha, shaW).join('\n') : 'none', 'fg', true);
      if (a.commits) fact('Changes', a.commits);
      if (a.base) fact('Base', shortSha(a.base), 'muted');
      a.then.forEach((t, i) => fact(i ? '' : 'Then', t));
      const diff = diffWord(a.diff);
      if (diff) fact('Diff', diff, 'needs');
      const [tests, tone, more] = TESTS[a.tests] ?? [a.tests, 'quiet'];
      const passed = a.tests === 'passed';
      if (passed) words.push({ x: LABEL_W, y, text: '✓', tone: 'ok', bold: true });
      words.push({ x: 0, y, text: 'Tests', tone: 'dim', bold: false });
      say(tests + (more ? `${a.tests === 'skipped' ? ' ·' : ''} ${more}` : ''), tone, { x: LABEL_W + (passed ? 2 : 0), bold: tone !== 'dim' });
      for (const o of outcomesOf(a)) fact('', o, 'muted');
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
      return { words, controls, height: y, none };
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
      // While feedback is written, v is text.
      if (cut) say(p.kind === 'writing' ? `… all of it is in [ ${m.evidence[0]!.label} ]` : '… v opens all of it', 'dim');
    }
    const last = !tall && p.kind !== 'stale';
    if (!last) read();
    gap();
    // Nothing is selected: the mark is on the words that say so, and later on the choice, whose rows stay where they are.
    if (p.kind === 'choosing') {
      const on = this.focus === null;
      if (on) words.push({ x: 0, y: (none = y), text: '❯', tone: 'fg', bold: true });
      words.push({ x: 2, y: y++, text: this.focus?.startsWith('pick:') ? 'Choices' : NOTHING_SELECTED, tone: on ? 'fg' : 'dim', bold: on });
    }
    const rows = m.choices.map((c) => ({ c, face: button(choiceFace(c), W - 2), says: choiceHint(m, c) }));
    const col = 2 + Math.max(0, ...rows.map((r) => textWidth(r.face))) + 2;
    const beside = rows.every((r) => col + textWidth(r.says) <= W);
    for (const { c, face, says } of rows) {
      const text = !says ? [] : beside ? [says] : wrap(says, W - 4);
      const h = beside ? 1 : 1 + text.length;
      controls.push({ id: `pick:${c.id}`, face: [face], says: { text, col: beside ? col : null, warns: !!holdOf(m, c) }, x: 0, y, w: W, h });
      y += h;
    }
    if (last) read();
    if (p.kind === 'writing') {
      gap();
      const warns = holdOf(m, p.choice);
      if (warns) say(warns, 'needs', { bold: true });
      say(`Feedback for ${p.choice.label} (${p.choice.feedback})`, 'accent');
      const h = Math.min(Math.max(1, room - 1), Math.max(TEXT_ROWS[0], Math.min(TEXT_ROWS[1], textRows(this.edit.text, W - 1).length)));
      controls.push({ id: 'text', face: [], x: 0, y, w: W, h });
      y += h;
    } else if (p.kind === 'stale' && m.draft.trim()) {
      gap();
      say('What you wrote', 'accent');
      say(m.draft.trimEnd());
    }
    return { words, controls, height: y, none };
  }

  /**
   * Into the Inspector's text area `r`, with the rows that `page` words for it (`textRows`: how many of them it is to
   * leave for the note). False: the commit to confirm and what goes with it do not fit whole, so the card has to show.
   */
  drawInline(scr: Screen, p: Palette, r: Rect, page: (o: { textRows: number; using: ControlId | null }) => Row<string>[]): boolean {
    this.sync();
    const { phase } = this.model;
    const from = phase.kind === 'sending' ? phase.from : phase;
    const textW = Math.max(2, r.w - NOTE_X);
    const textH = from.kind === 'writing' ? Math.max(2, Math.min(TEXT_ROWS[1], textRows(this.edit.text, textW - 1).length, r.h - 4)) : 0;
    if (from.kind === 'choosing') this.dropGone((id) => id === 'cancel' || id === 'close');
    const rows = squeeze(page({ textRows: textH, using: this.focus }), r.h);
    if (from.kind === 'confirming' && rows.length > r.h) return false;
    this.turn(true);
    this.textW = textW;
    const box = { x: r.x - 1, y: r.y, w: r.w + 2, h: r.h };
    if (this.rect && (this.rect.x !== box.x || this.rect.y !== box.y || this.rect.w !== box.w || this.rect.h !== box.h)) this.press = null;
    this.rect = this.body = box;
    this.foot = [];
    this.controls = [];
    rows.forEach((row, y) => {
      if (row.id === undefined || row.id === 'none') return;
      const id = row.id as ControlId;
      const same = this.controls.find((c) => c.id === id);
      // A button is its words, and nothing beside or under them.
      if (id === 'act') this.controls.push({ id, face: [], y, h: 1, x: 3, w: row.l.slice(1).reduce((n, t) => n + textWidth(t.text), 0) });
      else if (same) same.h = y + 1 - same.y;
      else this.controls.push({ id, face: [], y, h: 1, ...(id === 'text' ? { x: 1 + NOTE_X, w: textW } : { x: 0, w: box.w }) });
    });
    const has = (id: ControlId | null) => id !== null && this.controls.some((c) => c.id === id);
    const live = phase.kind !== 'sending' && phase.kind !== 'stale' && phase.kind !== 'decided';
    if (live && from.kind === 'writing') this.focus = 'text';
    else if (live && from.kind === 'confirming' && !has(this.focus)) {
      this.auto = true;
      this.focus = (['ack', 'confirm'] as const).find(has) ?? null;
      this.follow = 'step';
    }
    const on = this.controls.find((c) => c.id === this.focus);
    this.place(on);
    // With the note, the choice that it is for.
    const top = on?.id === 'text' && phase.kind === 'writing' ? (this.controls.find((c) => c.id === `pick:${phase.choice.id}`) ?? on) : on;
    const none = rows.findIndex((row) => row.id === 'none');
    if (on && top && this.follow) {
      const end = on.y + Math.min(on.h, r.h) - r.h;
      this.scroll = top === this.controls.find((c) => c.id !== 'act') ? Math.max(0, end) : Math.max(end, Math.min(this.scroll, top.y));
    } else if (this.follow && none >= 0) this.scroll = Math.max(none + 1 - r.h, Math.min(this.scroll, none));
    this.follow = null;
    this.scroll = this.drawn = Math.max(0, Math.min(this.scroll, rows.length - r.h));
    const writing = from.kind === 'writing' ? `pick:${from.choice.id}` : null;
    drawRows(scr, p, r, rows, { scroll: this.scroll, on: (id) => live && (id === this.focus || (id === 'none' && this.focus === null) || (this.focus === 'text' && id === writing)) });
    const text = this.controls.find((c) => c.id === 'text');
    if (text) drawEdit(scr, this.focus === 'text' && live ? p.sel : p, { x: box.x + text.x, y: r.y + text.y - this.scroll, w: text.w, h: text.h }, this.edit, { multiline: true, focused: live && this.focus === 'text', bg: this.focus === 'text' && live ? p.selBg : p.barBg, fg: live ? p.fg : p.dim, clip: r });
    if (this.scroll > 0) scr.put(r.x + r.w, r.y, '↑', { fg: p.dim });
    if (this.scroll + r.h < rows.length) scr.put(r.x + r.w, r.y + r.h - 1, '↓', { fg: p.dim });
    return true;
  }

  /** What was in use is not there any more: then nothing is, and never what has come in its place. */
  private dropGone(also: (id: ControlId) => boolean = () => false): void {
    const { focus } = this;
    if (focus === null) return;
    const { choices, evidence } = this.model;
    const gone = focus.startsWith('pick:') ? !choices.some((c) => `pick:${c.id}` === focus) : focus.startsWith('see:') && !evidence.some((e) => `see:${e.file}` === focus);
    if (gone || also(focus)) this.focus = null;
  }

  /** From the card into the Inspector, or back. What is under the pointer and the keys is another place then: nothing goes on over that. */
  private turn(inline: boolean): void {
    if (this.inline === inline) return;
    this.inline = inline;
    this.press = null;
    this.since = this.up = this.began = this.now();
    if (this.guard) this.guard.key = null;
    if (this.auto) this.focus = null;
    this.auto = false;
    // The rows are others there, so how far it was scrolled says nothing any more.
    if (this.model.phase.kind === 'choosing') this.follow = 'step';
  }

  /** Scroll the text in its field `on`. In a field of another size the cursor stays in sight if it was. */
  private place(on: Control | undefined): void {
    if (on?.id === 'text') {
      const size = `${this.textW} ${on.h}`;
      const moved = !!this.field?.cursor && this.field.size !== size;
      if (moved) this.follow ??= 'step';
      if (this.reveal || moved) showCursor(this.edit, on.h, this.size);
      else editWheel(this.edit, 0, on.h, this.size);
      const row = cursorRow(this.edit, this.size) - this.edit.top;
      this.field = { size, cursor: row >= 0 && row < on.h };
    } else this.field = null;
    this.reveal = false;
  }

  draw(scr: Screen, p: Palette): void {
    this.sync();
    this.turn(false);
    if (scr.cols < MIN.cols || scr.rows < MIN.rows) {
      this.rect = this.press = null;
      scr.fill(0, 0, scr.cols, scr.rows, ' ');
      scr.text(0, 0, fit('pane too small to decide · Esc', scr.cols), { fg: p.error, bold: true });
      return;
    }
    const m = this.model;
    if (m.phase.kind === 'choosing') this.dropGone();
    const tall = scr.rows >= 16;
    const w = scr.cols < 48 ? scr.cols : Math.min(scr.cols - 2, CARD_W);
    const W = w - 4;
    this.textW = W;
    const most = scr.rows - (tall ? 2 : 1);
    const foot = this.footer(W);
    const footH = Math.max(1, ...foot.map((c) => c.y + c.h));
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
    // What the pointer was pressed on is not there any more.
    if (this.rect && (this.rect.x !== x || this.rect.y !== y || this.rect.w !== w || this.rect.h !== h)) this.press = null;
    this.rect = { x, y, w, h };
    const b = (this.body = { x: x + 2, y: y + (tall ? 3 : 2), w: W, h: Math.min(room, L.height) });

    const bg = { bg: p.barBg };
    const edge: Style = { ...bg, fg: p.rail };
    // A cell of space around it, so nothing that it cuts off under it touches its border. Not in the header, nor in the bar.
    const [left, above] = [Math.max(0, x - 1), Math.max(2, y - 1)];
    scr.fill(left, above, Math.min(scr.cols, x + w + 1) - left, Math.min(scr.rows - 2, y + h + 1) - above, ' ');
    scr.fill(x, y, w, h, ' ', bg);
    scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', edge);
    scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', edge);
    for (let i = 1; i < h - 1; i++) {
      scr.put(x, y + i, '│', edge);
      scr.put(x + w - 1, y + i, '│', edge);
    }
    scr.text(b.x, y + 1, this.title(W), { ...bg, fg: p.fg, bold: true });

    const on = L.controls.find((c) => c.id === this.focus);
    this.place(on);
    if (on && (this.follow === 'user' || (this.follow === 'step' && !long))) this.scroll = Math.max(on.y + Math.min(on.h, b.h) - b.h, Math.min(this.scroll, on.y - (on.id === 'text' ? 1 : 0)));
    else if (this.follow && !long && L.none !== null) this.scroll = Math.max(L.none + 1 - b.h, Math.min(this.scroll, L.none));
    this.follow = null;
    this.scroll = this.drawn = Math.max(0, Math.min(this.scroll, L.height - b.h));
    const shows = (ry: number) => ry >= this.scroll && ry < this.scroll + b.h;
    const top = b.y - this.scroll;
    for (const t of L.words) if (shows(t.y)) scr.text(b.x + t.x, top + t.y, fit(t.text, W - t.x), { ...bg, fg: p[t.tone], bold: t.bold });
    const live = (id: ControlId) => m.phase.kind !== 'sending' && !(m.phase.kind === 'stale' && id.startsWith('pick:'));
    this.controls = L.controls.filter((c) => live(c.id));
    this.foot = foot.map((c) => ({ ...c, x: b.x + c.x, y: y + h - 1 - footH + c.y }));
    const { phase } = m;
    /** It does nothing yet but say what must be acknowledged first. */
    const held = (id: ControlId) => id === 'confirm' && phase.kind === 'confirming' && phase.audit.ackRequired && !phase.acked;
    const draw = (c: Control, at: { x: number; y: number }, seen: (row: number) => boolean) => c.face.forEach((face, i) => {
      const using = c.id === this.focus && live(c.id);
      const muted = !live(c.id) || held(c.id);
      if (seen(c.y + i)) scr.text(at.x + c.x, at.y + c.y + i, face, { ...bg, fg: muted ? p.dim : p.accent, dim: muted && !using, bold: using, inverse: using });
    });
    const writes = phase.kind === 'writing' ? `pick:${phase.choice.id}` : null;
    for (const c of L.controls) {
      if (c.says) {
        const at = { x: b.x + c.x, y: top + c.y };
        for (let i = 0; i < c.h; i++) if (shows(c.y + i)) drawChoice(scr, p, c, { ...at, y: at.y + i }, i, live(c.id) && (c.id === this.focus || c.id === writes), live(c.id));
      } else if (c.id === 'text') drawEdit(scr, p.sel, { x: b.x + c.x, y: top + c.y, w: c.w, h: c.h }, this.edit, { multiline: true, focused: this.focus === 'text' && live('text'), bg: p.selBg, fg: live('text') ? p.sel.fg : p.sel.dim, clip: b });
      else draw(c, { x: b.x, y: top }, shows);
    }
    for (const c of this.foot) draw(c, { x: 0, y: 0 }, () => true);
    if (this.scroll > 0) scr.put(x + w - 2, b.y, '↑', edge);
    if (this.scroll + b.h < L.height) scr.put(x + w - 2, b.y + b.h - 1, '↓', edge);
    says.forEach((t, i) => scr.text(b.x, y + h - 1 - footH - says.length + i, t, { ...bg, fg: m.notice ? (m.notice.error ? p.error : p.accent) : p.dim, bold: !!m.notice }));
  }
}

/** Row `i` of a choice. The one in use is filled from edge to edge, with a `❯`, its number as a plate, and its name in bold. */
function drawChoice(scr: Screen, p: Palette, c: Control, at: { x: number; y: number }, i: number, on: boolean, live: boolean): void {
  const q = on ? p.sel : p;
  const bg = { bg: on ? p.selBg : p.barBg };
  if (on) scr.fill(at.x, at.y, c.w, 1, ' ', bg);
  const { text, col, warns } = c.says!;
  const says = { ...bg, fg: warns && live ? q.needs : q.dim };
  if (i) return void scr.text(at.x + 4, at.y, text[i - 1]!, says);
  const face = c.face[0]!;
  scr.text(at.x + 2, at.y, face, { ...bg, fg: live ? q.fg : p.dim, dim: !live, bold: on });
  if (on) {
    scr.put(at.x, at.y, '❯', { ...bg, fg: q.fg, bold: true });
    if (/^\[ [1-9] /.test(face)) scr.text(at.x + 3, at.y, face.slice(1, 4), { ...bg, fg: q.fg, bold: true, inverse: true });
  }
  if (col !== null && text[0]) scr.text(at.x + col, at.y, text[0], says);
}

const chunks = (s: string, w: number): string[] => (s.length <= w ? [s] : [s.slice(0, w), ...chunks(s.slice(w), w)]);

function choiceFace(c: ChoiceRow): string {
  const place = c.keys.find((k) => /^[1-9]$/.test(k));
  const own = c.keys.find((k) => k !== place);
  return `${place ? `${place} ` : ''}${c.label}${own ? ` (${own})` : ''}`;
}

const choiceHint = (m: DecisionModel, c: ChoiceRow) =>
  [c.leads, reopens(m, c), c.landing ? 'can land · asks to confirm' : null, c.feedback === 'none' ? null : `feedback ${c.feedback}`].filter(Boolean).join(' · ');
