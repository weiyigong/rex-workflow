/**
 * The form of a step or a line in the terminal: it draws the rows of a FormModel as controls, and turns
 * keys, clicks and pastes into edits of that model. A popup, or a drawer beside the graph; the host owns
 * where it goes, and what only it can do (`FormEvent` ask).
 */
import type { Ask, Choice, FormModel, FormRow, Item } from './nodeFormModel.ts';
import { type Screen, type Style, fit, textWidth, wrap } from './buffer.ts';
import type { WorkflowDoc } from './editor.ts';
import type { Palette } from './renderer.ts';
import { RefPicker } from './refPicker.ts';
import { type EditSize, type TextEdit, drawEdit, editClick, editKey, editWheel, insertRef, newEdit, pasteText, showCursor, textRows } from './textEdit.ts';
import type { Key, Mouse } from './term.ts';
import type { Rect } from './widgets.ts';

export type FormEvent = { kind: 'apply' } | { kind: 'cancel' } | { kind: 'ask'; ask: NonNullable<Ask> } | null;

const LABEL_W = 16;
/** Rows of a long text: never fewer, and more only as it grows. */
const AREA_ROWS = [3, 10] as const;
const POPUP_W = 90;

/** A control where it is drawn, in rows of the form's content (before scrolling). A pill is one of them. */
interface Placed {
  item: Exclude<Item, { kind: 'info' }>;
  option?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

const isText = (i: Item | undefined): i is Extract<Item, { kind: 'text' | 'area' }> => i?.kind === 'text' || i?.kind === 'area';
const APPLY = { kind: 'button', key: 'apply', label: 'Apply' } as const;
const CANCEL = { kind: 'button', key: 'cancel', label: 'Cancel' } as const;

export class FormView {
  readonly model: FormModel;
  /** The key of the control in use. */
  focus: string;
  /** A list open over the form. */
  picker: RefPicker<Choice> | null = null;
  /** What the form has to say: why it cannot be applied, that closing it loses changes. */
  notice: { text: string; error: boolean } | null = null;
  /** Where the form is, once drawn. */
  rect: Rect | null = null;
  /** Why the text of a control cannot be typed in now (it is open in an editor), if so. */
  private readonly locked: (key: string) => string | null;
  private picking: string | null = null;
  private leaving = false;
  private readonly edits = new Map<string, TextEdit>();
  private scroll = 0;
  /** Bring the control in use into view on the next drawing (the wheel must be able to leave it). */
  private follow = true;
  private width = 60;
  private body: Rect | null = null;
  private foot: Placed[] = [];
  /** Which control, in order, was in use last. */
  private was = 0;

  constructor(model: FormModel, o: { locked?: (key: string) => string | null } = {}) {
    this.model = model;
    this.focus = model.start;
    this.locked = o.locked ?? (() => null);
  }

  // --- where things are -------------------------------------------------------

  /** The controls in order, and the text around them. */
  private layout(rows: readonly FormRow[] = this.model.rows()): { placed: Placed[]; words: { x: number; y: number; text: string; tone: 'label' | 'dim' | 'accent' | 'error' | 'warning' }[]; height: number } {
    const placed: Placed[] = [];
    const words: ReturnType<FormView['layout']>['words'] = [];
    const W = this.width;
    const left = Math.min(LABEL_W, Math.floor(W / 3));
    let y = 0;
    for (const r of rows) {
      let x = left;
      if (r.label) words.push({ x: 0, y, text: fit(r.label, r.items[0]?.kind === 'area' ? W : left - 1), tone: 'label' });
      /** Room for `w` columns: on this line, else on the next (`more`: what must fit there after it). */
      const at = (w: number, more = 0) => {
        if (x > left && x + w + more > W) {
          x = left;
          y++;
        }
        const here = x;
        x += w + 1;
        return here;
      };
      const tight = squeeze(r, W - left);
      for (const [i, item] of r.items.entries()) {
        if (item.kind === 'info') {
          const lines = wrap(item.text, W - left);
          // A word before a field (`key`, `→`) stays with it.
          const next = r.items[i + 1];
          const more = next?.kind === 'text' || next?.kind === 'pick' ? 1 + fieldW(next) : 0;
          const px = at(Math.max(...lines.map(textWidth)), more);
          lines.forEach((t, i) => words.push({ x: px, y: y + i, text: t, tone: item.tone ?? 'dim' }));
          y += lines.length - 1;
        } else if (item.kind === 'area') {
          if (r.label) y++;
          const h = Math.max(AREA_ROWS[0], Math.min(AREA_ROWS[1], textRows(item.value, W - 1).length));
          placed.push({ item, x: 0, y, w: W, h });
          y += h - 1;
        } else if (item.kind === 'section') placed.push({ item, x: 0, y, w: W, h: 1 });
        else if (item.kind === 'pills')
          for (const o of item.options) {
            const w = pillW(o, W - left);
            // A button that ends the row does not go on to the next line alone.
            const end = o === item.options.at(-1) && i === r.items.length - 2 ? r.items[i + 1]! : null;
            const px = at(w, end?.kind === 'button' ? 1 + textWidth(face(end)) : 0);
            placed.push({ item, option: o.value, x: px, y, w, h: 1 });
          }
        else {
          const w = Math.min(W - left, item.kind === 'text' ? fieldW(item) - (item.minWidth === undefined ? 0 : tight) : textWidth(face(item)));
          const px = at(w);
          placed.push({ item, x: px, y, w, h: 1 });
        }
      }
      y++;
      if (r.problem) for (const t of wrap(`${r.problem.level === 'error' ? '✗' : '!'} ${r.problem.text}`, W - left)) words.push({ x: left, y: y++, text: t, tone: r.problem.level });
    }
    return { placed, words, height: y };
  }

  /** One of each control, in order: where Tab goes. */
  private stops(): Placed[] {
    const seen = new Set<string>();
    const { placed, height } = this.layout();
    const foot = this.foot.map((c) => ({ ...c, x: c.x - (this.body?.x ?? 0), y: height + 1 }));
    return [...placed, ...foot].filter((c) => !seen.has(c.item.key) && !!seen.add(c.item.key));
  }

  /** Is a letter text here, or a key of a list that is open? */
  get typing(): boolean {
    return !!this.picker || isText(this.item);
  }

  private get item(): Placed['item'] | undefined {
    return this.stops().find((s) => s.item.key === this.focus)?.item;
  }

  private size(item: Item, w = this.width): EditSize {
    return item.kind === 'area' ? { multiline: true, width: this.width - 1, page: AREA_ROWS[0] } : { multiline: false, width: w };
  }

  /** The cursor in the text of `item`: where it was left, while the text is the same. */
  private edit(item: Extract<Item, { kind: 'text' | 'area' }>): TextEdit {
    let e = this.edits.get(item.key);
    if (!e || e.text !== item.value) this.edits.set(item.key, (e = newEdit(item.value)));
    return e;
  }

  // --- edits ------------------------------------------------------------------

  private changed(): void {
    this.notice = null;
    this.leaving = false;
    this.follow = true;
  }

  /** Go to another control. What was typed takes effect first, which may add controls and rename them: one that is gone is counted to. */
  private go(to: (stops: Placed[], i: number) => number): void {
    const stops = this.stops();
    const i = Math.max(0, stops.findIndex((s) => s.item.key === this.focus));
    const j = to(stops, i);
    this.model.settle();
    const now = this.stops();
    const same = now.find((s) => s.item.key === stops[j]?.item.key);
    this.focus = (same ?? now[Math.max(0, Math.min(now.length - 1, j))])?.item.key ?? this.focus;
    this.follow = true;
  }

  private step(d: 1 | -1): void {
    this.go((s, i) => (i + d + s.length) % s.length);
  }

  /** ↑↓: the control above or below, the nearest across. */
  private line(d: 1 | -1): void {
    this.go((s, i) => {
      const c = s[i]!;
      const rows = s.filter((p) => (d > 0 ? p.y > c.y + c.h - 1 : p.y < c.y));
      if (!rows.length) return d > 0 ? 0 : s.length - 1;
      const y = d > 0 ? Math.min(...rows.map((p) => p.y)) : Math.max(...rows.map((p) => p.y));
      const best = rows.filter((p) => p.y === y).sort((a, b) => Math.abs(a.x - c.x) - Math.abs(b.x - c.x))[0]!;
      return s.indexOf(best);
    });
  }

  private typed(item: Extract<Item, { kind: 'text' | 'area' }>, e: TextEdit): void {
    this.changed();
    this.model.type(item.key, e.text);
  }

  /** Text for the control in use, if it takes any now. */
  private writable(): { item: Extract<Item, { kind: 'text' | 'area' }>; e: TextEdit } | null {
    const item = this.item;
    if (!isText(item)) return null;
    const no = this.locked(item.key);
    if (!no) return { item, e: this.edit(item) };
    this.notice = { text: no, error: true };
    return null;
  }

  /** Do `f`, which may take the control in use away or rename it: the one now in its place is in use then. */
  keep<T>(f: () => T): T {
    this.land();
    const out = f();
    this.land();
    return out;
  }

  /** Make sure that a control which is there is in use. */
  private land(): void {
    const now = this.stops();
    const i = now.findIndex((s) => s.item.key === this.focus);
    if (i >= 0) this.was = i;
    else this.focus = now[Math.min(now.length - 1, this.was)]?.item.key ?? this.focus;
  }

  /** Use a control that is not text, or press `option` of its pills. */
  private use(item: Placed['item'], option?: string): FormEvent {
    if (item.key === 'apply' || item.key === 'cancel') return { kind: item.key };
    this.changed();
    return this.keep(() => this.act(item, option));
  }

  private act(item: Placed['item'], option?: string): FormEvent {
    if (item.kind === 'pills') {
      const next = item.options.findIndex((o) => o.value === item.value) + 1;
      this.model.set(item.key, option ?? item.options[next % item.options.length]!.value);
    } else if (item.kind === 'check') this.model.set(item.key, item.value ? '' : 'on');
    else if (item.kind === 'option') this.model.set(item.key, 'on');
    else if (item.kind === 'pick' || item.kind === 'button') {
      this.model.settle();
      const list = this.list(item.key);
      if (list === null) return null;
      if (!list && item.kind === 'pick') return { kind: 'ask', ask: { kind: item.key as 'agent' } };
      if (!list) {
        const ask = this.model.press(item.key);
        return ask && { kind: 'ask', ask };
      }
      this.picking = item.key;
      this.picker = new RefPicker(list.title, list.list, { noun: list.noun, ...(list.current === undefined ? {} : { current: (c: Choice) => c.value === list.current }) });
    } else this.model.press(item.key);
    return null;
  }

  /** The list behind `key`; undefined when it has none; null when it cannot be made (the form says why). */
  private list(key: string): ReturnType<FormModel['choices']> | undefined {
    try {
      return this.model.choices(key) ?? undefined;
    } catch (e) {
      this.notice = { text: (e as Error).message, error: true };
      return null;
    }
  }

  private picked(r: ReturnType<RefPicker<Choice>['key']>): void {
    if (!r) return;
    const key = this.picking!;
    this.picker = this.picking = null;
    if (r.kind === 'cancel') return;
    this.changed();
    if (!key.startsWith('var:')) return this.keep(() => this.model.set(key, r.ref.value));
    // A variable goes in at the cursor of its text, which is then the one in use.
    this.focus = key.slice('var:'.length);
    const w = this.writable();
    if (!w) return;
    const { text, end } = insertRef(w.e.text, w.e.pos, r.ref.value);
    Object.assign(w.e, { text, pos: end });
    this.typed(w.item, w.e);
  }

  /** The form is asked to close: true when nothing is lost by it, or it was already said that something is. */
  leave(): boolean {
    this.model.settle();
    if (!this.model.dirty || this.leaving) return true;
    this.leaving = true;
    this.notice = { text: 'not applied yet: once more drops the changes, Ctrl-S applies them', error: true };
    return false;
  }

  /** Take the form over into `doc`: true when done, else the form says why not, at the control that keeps it. */
  apply(doc: WorkflowDoc): boolean {
    const why = this.model.apply(doc);
    if (!why) return true;
    this.notice = { text: why, error: true };
    this.focus = this.model.stuck ?? this.focus;
    this.follow = true;
    return false;
  }

  /** Text that comes from elsewhere (an editor) into `key`. */
  put(key: string, text: string): void {
    this.changed();
    this.model.type(key, text);
    this.model.settle();
  }

  // --- input ------------------------------------------------------------------

  key(k: Key): FormEvent {
    if (this.picker) return this.picked(this.picker.key(k)), null;
    this.land();
    if (k.kind === 'char' && k.ctrl && k.ch === 's') return { kind: 'apply' };
    if (k.kind === 'key' && k.name === 'esc') return this.leave() ? { kind: 'cancel' } : null;
    if (k.kind === 'key' && (k.name === 'tab' || k.name === 'backtab')) return this.step(k.name === 'tab' ? 1 : -1), null;
    const item = this.item;
    if (isText(item)) {
      const moves = k.kind === 'key' && !['enter', 'backspace', 'delete'].includes(k.name);
      const w = moves ? { item, e: this.edit(item) } : this.writable();
      const did = w && editKey(w.e, k, this.size(item, this.stops().find((s) => s.item.key === item.key)?.w));
      if (did === 'changed') this.typed(w!.item, w!.e);
      if (did) return (this.follow = true), null;
    }
    if (k.kind === 'char') {
      if (k.ch === ' ' && item && !isText(item)) return this.use(item);
      return null;
    }
    if (k.name === 'up' || k.name === 'down') return this.line(k.name === 'up' ? -1 : 1), null;
    if (k.name === 'left' || k.name === 'right') {
      if (item?.kind !== 'pills') return this.step(k.name === 'left' ? -1 : 1), null;
      const i = item.options.findIndex((o) => o.value === item.value);
      const to = item.options[i < 0 ? 0 : i + (k.name === 'left' ? -1 : 1)];
      return to ? this.use(item, to.value) : null;
    }
    if (k.name === 'enter' && item) return isText(item) || item.kind === 'pills' ? (this.step(1), null) : this.use(item);
    if (k.name === 'pgup' || k.name === 'pgdn') this.scroll += (k.name === 'pgup' ? -1 : 1) * Math.max(1, (this.body?.h ?? 2) - 1);
    return null;
  }

  paste(text: string): void {
    if (this.picker) return this.picker.paste(text);
    const w = this.writable();
    if (!w) return;
    pasteText(w.e, text, w.item.kind === 'area');
    this.typed(w.item, w.e);
  }

  mouse(m: Mouse): FormEvent {
    if (this.picker) return this.picked(this.picker.mouse(m)), null;
    const b = this.body;
    if (!b || m.release || m.drag) return null;
    const { placed } = this.layout();
    const inBody = m.y >= b.y && m.y < b.y + b.h;
    const hit = (cs: readonly Placed[], x: number, y: number) => cs.findIndex((c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h);
    const i = inBody ? hit(placed, m.x - b.x, m.y - b.y + this.scroll) : hit(this.foot, m.x, m.y);
    const c = (inBody ? placed : this.foot)[i];
    if (m.wheel) {
      const over = c && isText(c.item) && c.item.kind === 'area' ? c : null;
      if (!over || !editWheel(this.edit(over.item as Extract<Item, { kind: 'area' }>), m.wheel * 3, over.h, this.size(over.item))) this.scroll += m.wheel * 3;
      return null;
    }
    if (m.button !== 0 || !c) return null;
    if (!inBody) {
      this.focus = c.item.key;
      return this.use(c.item);
    }
    // What was typed takes effect before anything else is used, which may move the controls or rename them.
    // One of another name has its place among them, or, where some came or went, on the screen: a message above it moves only the latter.
    const focused = this.focus === c.item.key;
    this.model.settle();
    const after = this.layout().placed;
    const now = after.find((q) => q.item.key === c.item.key && q.option === c.option) ?? after[after.length === placed.length ? i : hit(after, m.x - b.x, m.y - b.y + this.scroll)];
    if (!now || now.item.kind !== c.item.kind) return null;
    this.focus = now.item.key;
    if (!isText(now.item)) return this.use(now.item, now.option);
    editClick(this.edit(now.item), m.x - b.x - now.x, m.y - b.y + this.scroll - now.y, this.size(now.item, now.w), focused);
    return null;
  }

  // --- drawing ----------------------------------------------------------------

  /** Into `drawer`, or as a popup: centred, or next to the cell `near`. */
  draw(scr: Screen, p: Palette, o: { drawer?: Rect | null; near?: { x: number; y: number } | null } = {}): void {
    const d = o.drawer ?? null;
    const w = d ? d.w : Math.min(scr.cols - 2, o.near ? Math.min(POPUP_W, 72) : POPUP_W);
    const showed = this.shows();
    const was = this.width;
    this.width = Math.max(1, w - 4);
    // Another width wraps the rows anew: a control in use that showed goes on showing, one that was scrolled away from stays away.
    if (showed && this.width !== was) this.follow = true;
    this.land();
    const rows = this.model.rows();
    const L = this.layout(rows);
    // Title, blank, content, blank, notice, buttons, inside a frame (a drawer has only its left edge).
    const h = d ? d.h : Math.min(scr.rows - 2, L.height + 7);
    if (w < 24 || h < 9) {
      this.rect = this.body = null;
      this.follow ||= showed;
      return;
    }
    const x = d ? d.x : o.near ? Math.max(1, Math.min(scr.cols - w - 1, o.near.x - 4)) : Math.floor((scr.cols - w) / 2);
    const under = o.near ? (o.near.y + 1 + h <= scr.rows - 1 ? o.near.y + 1 : Math.max(0, o.near.y - h)) : Math.floor((scr.rows - h) / 2);
    const y = d ? d.y : under;
    this.rect = { x, y, w, h };
    const bg = { bg: p.barBg };
    const edge: Style = { ...bg, fg: p.rail };
    scr.fill(x, y, w, h, ' ', bg);
    for (let i = 0; i < h; i++) {
      scr.put(x, y + i, '│', edge);
      if (!d) scr.put(x + w - 1, y + i, '│', edge);
    }
    if (!d) {
      scr.text(x, y, '╭' + '─'.repeat(w - 2) + '╮', edge);
      scr.text(x, y + h - 1, '╰' + '─'.repeat(w - 2) + '╯', edge);
    }
    const top = d ? y : y + 1;
    const last = d ? y + h - 1 : y + h - 2;
    const W = this.width;
    scr.text(x + 2, top, fit(this.model.title, W), { ...bg, fg: p.fg, bold: true });
    const b = (this.body = { x: x + 2, y: top + 2, w: W, h: Math.max(1, last - top - 4) });
    if (this.follow) this.show(L.placed, b.h);
    this.scroll = Math.max(0, Math.min(this.scroll, L.height - b.h));
    this.follow = false;
    const line = (ry: number) => (ry >= this.scroll && ry < this.scroll + b.h ? b.y + ry - this.scroll : null);
    const tone = { label: p.dim, dim: p.dim, accent: p.accent, error: p.error, warning: p.quiet };
    const on = L.placed.find((c) => c.item.key === this.focus);
    for (const t of L.words) {
      const ry = line(t.y);
      // The label of the control in use stands out too.
      if (ry !== null) scr.text(b.x + t.x, ry, fit(t.text, W - t.x), { ...bg, fg: t.tone === 'label' && on && t.y <= on.y && !L.words.some((q) => q.tone === 'label' && q.y > t.y && q.y <= on.y) ? p.accent : tone[t.tone] });
    }
    for (const c of L.placed) this.drawControl(scr, p, c, { ...b, y: b.y - this.scroll }, b);
    if (this.scroll > 0) scr.put(x + w - 2, b.y, '↑', { ...bg, fg: p.accent });
    if (this.scroll + b.h < L.height) scr.put(x + w - 2, b.y + b.h - 1, '↓', { ...bg, fg: p.accent });
    const says = this.notice ?? { text: 'Tab next · ←→ change · Ctrl-S apply · Esc close', error: false };
    scr.text(x + 2, last - 1, fit(says.text, W), { ...bg, fg: this.notice ? (says.error ? p.error : p.fg) : p.dim, bold: !!this.notice });
    this.foot = [];
    let fx = x + 2;
    for (const item of [APPLY, CANCEL, ...(this.model.remove ? [{ kind: 'button' as const, key: 'delete', label: this.model.remove }] : [])]) {
      const fw = textWidth(face(item));
      // Deleting stands apart, at the far end.
      if (item.key === 'delete') fx = Math.max(fx, x + 2 + W - fw);
      if (fx + fw > x + 2 + W) break;
      this.foot.push({ item, x: fx, y: last, w: fw, h: 1 });
      fx += fw + 1;
    }
    for (const c of this.foot) this.drawControl(scr, p, c, { x: 0, y: 0, w: 0, h: 0 }, { x, y, w, h });
    this.picker?.draw(scr, p);
  }

  /** Is the control in use in view, as last drawn? */
  private shows(): boolean {
    const c = this.body && this.layout().placed.find((q) => q.item.key === this.focus);
    return !!c && c.y < this.scroll + this.body!.h && c.y + c.h > this.scroll;
  }

  /** Scroll so the control in use shows, its cursor above all. */
  private show(placed: readonly Placed[], h: number): void {
    const c = placed.find((q) => q.item.key === this.focus);
    if (!c) return;
    let [a, z] = [c.y, c.y + c.h];
    if (isText(c.item) && c.item.kind === 'area') {
      const e = this.edit(c.item);
      showCursor(e, c.h, this.size(c.item));
      if (c.h > h) {
        const cur = textRows(e.text, this.width - 1).findLastIndex((r) => r.start <= e.pos) - e.top;
        [a, z] = [c.y + cur, c.y + cur + 1];
      }
    }
    this.scroll = Math.max(z - h, Math.min(this.scroll, a));
  }

  private drawControl(scr: Screen, p: Palette, c: Placed, at: Rect, clip: Rect): void {
    const y = at.y + c.y;
    const x = at.x + c.x;
    const { item } = c;
    const on = item.key === this.focus && !this.picker;
    if (isText(item)) {
      const e = this.edit(item);
      const empty = !item.value && !!item.placeholder;
      drawEdit(scr, p, { x, y, w: c.w, h: c.h }, e, { multiline: item.kind === 'area', focused: on, bg: p.raisedBg, fg: p.fg, clip });
      if (empty && y >= clip.y && y < clip.y + clip.h) scr.text(x + (on ? 1 : 0), y, fit(item.placeholder!, c.w - 1), { bg: p.raisedBg, fg: p.dim });
      return;
    }
    if (y < clip.y || y >= clip.y + clip.h) return;
    if (item.kind === 'section') {
      const end = scr.text(x, y, `${item.open ? '▾' : '▸'} ${item.label}`, { bg: on ? p.selBg : p.barBg, fg: p.accent, bold: true });
      if (item.summary) scr.text(end + 2, y, fit(item.summary, c.w - (end - x) - 3), { bg: p.barBg, fg: p.dim });
      return;
    }
    if (item.kind === 'pills') {
      const mine = c.option === item.value;
      const label = item.options.find((o) => o.value === c.option)!.label;
      scr.text(x, y, ` ${fit(`${mine ? '●' : '○'} ${label}`, c.w - 2)} `, { bg: p.raisedBg, fg: mine ? p.accent : p.fg, bold: mine, inverse: mine && on });
      return;
    }
    const st: Style = { bg: on ? p.selBg : p.barBg, fg: item.kind === 'pick' && !item.value && item.placeholder ? (on ? p.sel : p).dim : item.kind === 'option' && !item.value ? p.fg : p.accent, bold: on };
    scr.text(x, y, fit(face(item), c.w), { ...st, inverse: on && item.kind === 'button' });
  }
}

const fieldW = (item: Extract<Item, { kind: 'text' | 'pick' }>) => (item.kind === 'text' ? (item.width ?? 24) : textWidth(face(item)));

const pillW = (o: { label: string }, room: number) => Math.min(room, textWidth(o.label) + 4);

/** How many columns the text of `r` that may be narrower has to give for all of the row to fit in `room`; 0 when that is not enough. */
function squeeze(r: FormRow, room: number): number {
  const field = r.items.find((i) => i.kind === 'text' && i.minWidth !== undefined);
  if (field?.kind !== 'text') return 0;
  const widths = r.items.flatMap((i) => {
    if (i.kind === 'pills') return i.options.map((o) => pillW(o, room));
    if (i.kind === 'info') return [textWidth(i.text)];
    return i.kind === 'area' || i.kind === 'section' ? [room] : [i.kind === 'text' ? fieldW(i) : textWidth(face(i))];
  });
  const over = widths.reduce((a, b) => a + b + 1, -1) - room;
  return over > 0 && over <= fieldW(field) - field.minWidth! ? over : 0;
}

/** A control's text, for those that are all text. */
function face(item: Exclude<Item, { kind: 'info' | 'text' | 'area' | 'pills' | 'section' }>): string {
  if (item.kind === 'button') return `[ ${item.label} ]`;
  if (item.kind === 'pick') return `[ ${item.value || item.placeholder ? `${item.value || item.placeholder} ` : ''}▾ ]`;
  return `${item.kind === 'check' ? (item.value ? '[x]' : '[ ]') : item.value ? '●' : '○'} ${item.label}`;
}
