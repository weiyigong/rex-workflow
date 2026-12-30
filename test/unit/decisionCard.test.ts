/** UX.3a: the decision card by keyboard and mouse, at any pane size, with no Rex and no files. */
import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { DecisionCard } from '../../src/canvas/decisionCard.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { type Key, type KeyName, type Mouse, Term } from '../../src/canvas/term.ts';
import type { Rect } from '../../src/canvas/widgets.ts';
import type { ConfirmInfo, RunSnapshot } from '../../src/schema/ipc.ts';
import { AUDIT, GATE, SHA, decision, needs } from './helpers/decision.ts';

const char = (c: string, o: Partial<Extract<Key, { kind: 'char' }>> = {}): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false, ...o });
const named = (name: KeyName, o: Partial<Extract<Key, { kind: 'key' }>> = {}): Key => ({ kind: 'key', name, shift: false, ...o });
const SAVE = char('s', { ctrl: true });

/** A card on a screen, with a clock of its own. `sent` is what would go to the daemon. */
function show(o: { size?: [number, number]; snap?: RunSnapshot; guarded?: boolean; key?: string; draft?: string; review?: string } = {}) {
  let time = 10_000;
  const model = new DecisionModel(o.snap ?? decision(), { node_id: 'land_gate', iter: 1 }, o.draft);
  model.review = o.review ?? null;
  const card = new DecisionCard(model, { guarded: o.guarded, key: o.key, now: () => time });
  const scr = new Screen(...(o.size ?? [100, 30]));
  const sent: Record<string, unknown>[] = [];
  const viewed: string[] = [];
  let closed = 0;
  const draw = () => {
    scr.clear();
    card.draw(scr, palette(true));
  };
  const took = (e: ReturnType<DecisionCard['key']>) => {
    if (e?.kind === 'send') sent.push({ ...e.params });
    if (e?.kind === 'view') viewed.push(e.evidence.label);
    if (e?.kind === 'close') closed++;
    draw();
  };
  const press = (...keys: (string | Key)[]) => {
    for (const k of keys) took(card.key(typeof k !== 'string' ? k : k.length === 1 ? char(k) : named(k as KeyName)));
  };
  /** Select the choice with this key, and go on with it. */
  const pick = (key: string) => press(key, 'enter');
  const mouse = (x: number, y: number, m: Partial<Mouse> = {}) => took(card.mouse({ x, y, button: 0, release: false, drag: false, wheel: 0, ...m }));
  /** Where `text` is on the screen. */
  const at = (text: string): [number, number] => {
    const lines = scr.dump().split('\n');
    const y = lines.findIndex((l) => l.includes(text));
    if (y < 0) throw new Error(`not on the screen: ${text}\n${lines.join('\n')}`);
    return [lines[y]!.indexOf(text) + 1, y];
  };
  const click = (text: string, m: Partial<Mouse> = {}) => {
    const [x, y] = at(text);
    mouse(x, y, m);
    mouse(x, y, { ...m, release: true });
  };
  const wait = (ms = 2100) => void (time += ms);
  const answer = (over: Parameters<typeof needs>[0] = {}) => {
    model.answered(needs(over));
    draw();
  };
  draw();
  return { model, card, scr, sent, viewed, press, pick, mouse, click, at, wait, answer, draw, closed: () => closed, text: () => scr.dump(), last: () => sent.at(-1) };
}
const approved = { run_id: 'r1', node: 'land_gate', iter: 1, choice: 'approved', note: null, confirm_sha: null, expected_repo: '/repo', expected_started_at: '' };

describe('what is under the card', () => {
  const under = (cols: number, rows: number) => {
    const c = show({ size: [cols, rows] });
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) c.scr.put(x, y, '‹');
    c.card.draw(c.scr, palette(true));
    return { r: (c.card as unknown as { rect: Rect }).rect, lines: c.text().split('\n').map((l) => [...l.padEnd(cols)]) };
  };

  it.each([[100, 40], [95, 34], [60, 24], [48, 16], [40, 20], [30, 12], [24, 8]])('touches it nowhere in %i×%i, and goes on a cell further; the header and the bar stay', (cols, rows) => {
    const { r, lines } = under(cols, rows);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const out = Math.max(r.x - x, x - (r.x + r.w - 1), r.y - y, y - (r.y + r.h - 1));
      if (out > 0) expect(lines[y]![x], `${x},${y}`).toBe(out === 1 && y >= 2 && y < rows - 2 ? ' ' : '‹');
    }
  });
});

describe('choosing', () => {
  it('shows the gate, what to read, and where every choice leads', () => {
    const c = show();
    for (const s of ['Your decision · Land gate · iter 1', 'Test: ok · passed on retry', '[ Review file ]', '[ Integration diff ]', '[ Coder output · iter 2 ]', '[ Test log ]', '[ 1 Approve (y) ]', '→ Land on main · can land · asks to confirm', '[ 2 Reject (n) ]', '↺ Coder · 1/3 used · feedback optional', 'feedback required', '[ Cancel ]']) expect(c.text()).toContain(s);
    expect(c.sent).toEqual([]);
  });

  it.each(['y', '1'])('selects with %s, which sends nothing; Enter goes on with it, and only once', (key) => {
    const c = show();
    c.press(key, key);
    expect([c.sent, c.card.using]).toEqual([[], 'pick:approved']);
    c.press('enter', 'enter');
    expect(c.sent).toEqual([approved]);
    expect(c.text()).toContain('Sending your decision');
  });

  it('decides nothing by Enter or Space until something is in use', () => {
    const c = show();
    c.press('enter', 'enter', ' ', 'enter');
    expect(c.sent).toEqual([]);
    expect(c.text()).toContain('Nothing is selected yet');
    c.wait();
    c.press('down', 'enter');
    expect(c.sent).toEqual([approved]);
  });

  it('has the choice selected whose key opened the card, which picked nothing', () => {
    const c = show({ key: 't' });
    expect(c.card.using).toBe('pick:retry');
    expect(c.text()).toContain('[ Enter · Write feedback ]');
    c.press('enter');
    expect(c.model.phase.kind).toBe('choosing'); // it has only just come up
    c.wait();
    c.press('enter');
    expect(c.model.phase).toMatchObject({ kind: 'writing', choice: { id: 'retry' } });
  });

  it('ignores keys with Ctrl or Alt, keys that pick nothing, and keys that came in one read', () => {
    const c = show();
    c.press(char('y', { ctrl: true }), char('y', { alt: true }), SAVE, '9', 'x', 'down', named('enter', { alt: true }));
    const term = new Term({} as NodeJS.ReadStream, { write() {} } as unknown as NodeJS.WriteStream);
    term.on('key', (k) => c.press(k));
    term.feed('yes\t\r'); // a paste on a terminal that does not mark one
    expect(c.sent).toEqual([]);
    expect(c.model.phase.kind).toBe('choosing');
    expect(c.text()).toContain('press one at a time');
    c.wait();
    term.feed('y');
    term.feed('\r');
    expect(c.sent).toEqual([approved]);
  });

  it('opens what there is to read with v, also if a choice asked for that key', () => {
    const c = show();
    c.press('v');
    c.wait();
    c.click('[ Test log ]');
    c.press('backtab', 'enter');
    expect(c.viewed).toEqual(['Review file', 'Test log', 'Coder output · iter 2']);
    const v = show({ snap: decision({ gate: { choices: [{ id: 'view', label: 'Very good', key: 'v', note: 'none', landing: false }] } }) });
    v.press('v');
    expect([v.viewed, v.last()]).toEqual([['Review file'], undefined]);
    v.pick('1');
    expect(v.last()).toMatchObject({ choice: 'view' });
    const none = show({ snap: decision({ gate: { artifact: null, artifacts: [] }, edges: [] }) });
    none.press('v');
    expect(none.text()).toContain('Nothing to read yet');
  });

  it('cuts a long review and says how to open the rest', () => {
    const c = show({ review: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') });
    expect(c.text()).toContain('line 0');
    expect(c.text()).toContain('… v opens all of it');
    expect(c.text()).not.toContain('line 20');
    expect(c.text()).toContain('[ 1 Approve (y) ]');
  });

  it('closes with Esc and with Cancel', () => {
    const c = show();
    c.press('esc');
    c.wait();
    c.click('[ Cancel ]');
    expect(c.closed()).toBe(2);
    expect(c.sent).toEqual([]);
  });
});

describe('a card that opened by itself', () => {
  it('takes no first key, whatever other keys came before it', () => {
    const c = show({ guarded: true });
    c.press('x', '9', 'v', 'enter', 'y');
    expect(c.sent).toEqual([]);
    expect(c.card.using).toBe('pick:approved'); // selecting sends nothing, so it is not guarded
    c.wait();
    c.press('enter');
    expect(c.sent).toEqual([]);
    expect(c.text()).toContain('This card opened by itself; press Enter again');
    c.wait();
    c.press('enter');
    expect(c.sent).toEqual([approved]);
  });

  it.each(['yes and no, or not now', 'y1y1', 'y n y n', 'yxy'])('takes no key from someone who is typing: %s', (typed) => {
    const c = show({ guarded: true });
    for (const k of typed) {
      c.press(k);
      c.wait(150);
    }
    expect([c.sent, c.model.phase.kind]).toEqual([[], 'choosing']);
    c.wait();
    c.press('1');
    for (let i = 0; i < 2; i++) {
      c.wait();
      c.press('enter');
    }
    expect(c.sent).toEqual([approved]);
  });

  it('is the user\'s own once they moved in it or clicked it', () => {
    const c = show({ guarded: true });
    c.press('down', 'enter');
    expect(c.sent).toHaveLength(1);
    const clicked = show({ guarded: true });
    clicked.wait();
    clicked.click('Your decision');
    clicked.pick('y');
    expect(clicked.sent).toHaveLength(1);
  });
});

describe('feedback', () => {
  it('is written in the card, on several lines, where every key is text', () => {
    const c = show();
    c.pick('n');
    expect(c.text()).toContain('Feedback for Reject (optional)');
    c.press(...'1. yA', 'enter', ...'2');
    c.card.paste('\r\nand\x1b more');
    c.press(named('enter', { burst: true }), char('q', { burst: true }), char('\x7f', { alt: true }));
    expect(c.sent).toEqual([]);
    expect(c.text()).toContain('and more');
    c.press(SAVE);
    expect(c.sent).toEqual([{ ...approved, choice: 'rejected', note: '1. yA\n2\nand more\nq' }]);
  });

  it('is sent with the button too, and may be left out only where it is optional', () => {
    const c = show();
    c.pick('n');
    c.wait();
    c.press('tab', 'enter');
    expect(c.last()).toMatchObject({ choice: 'rejected', note: null });
    const must = show();
    must.pick('t');
    must.press(SAVE);
    expect(must.sent).toEqual([]);
    expect(must.text()).toContain('"Run the tests again" needs feedback: write it first');
    must.press(...'flaky');
    must.wait();
    must.click('[ Send: Run the tests again ]');
    expect(must.last()).toMatchObject({ choice: 'retry', note: 'flaky' });
  });

  it('typing outside of the text goes on in it and picks nothing', () => {
    const c = show();
    c.pick('n');
    c.press(...'12', 'backtab', ...'y3');
    expect(c.sent).toEqual([]);
    expect(c.model.draft).toBe('12y3');
    c.press('up', 'up', 'enter'); // out of the text only by Tab: Enter is a new line
    expect(c.sent).toEqual([]);
  });

  it('takes a space after Tab as text, never as a press of the button', () => {
    const c = show();
    c.pick('n');
    c.press(...'fix', 'tab', ' ', ...'it');
    expect([c.sent, c.closed(), c.model.draft]).toEqual([[], 0, 'fix it']);
  });

  it('stays where the wheel scrolled it until a key moves the cursor', () => {
    const c = show({ draft: Array.from({ length: 30 }, (_, i) => `row ${i};`).join('\n') });
    c.pick('n');
    expect(c.text()).toContain('row 29;');
    const [x, y] = c.at('row 29;');
    for (let i = 0; i < 12; i++) c.mouse(x, y, { wheel: -1 });
    c.draw();
    expect(c.text()).toContain('row 0;');
    expect(c.text()).not.toContain('row 29;');
    c.press('left');
    expect(c.text()).toContain('row 29;');
  });

  it('tells where the rest of a long review is, while v is text', () => {
    const c = show({ review: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') });
    expect(c.text()).toContain('… v opens all of it');
    c.pick('n');
    c.press('v');
    expect(c.text()).not.toContain('v opens');
    expect(c.text()).toContain('… all of it is in [ Review file ]');
    expect([c.viewed, c.model.draft]).toEqual([[], 'v']);
  });

  it('is kept when another choice is picked, and by the model when the card closes', () => {
    const c = show({ draft: 'from before' });
    c.pick('n');
    expect(c.text()).toContain('from before');
    c.press(...'!');
    c.wait();
    c.click('[ 3 Run the tests again (t) ]');
    expect([c.model.phase.kind, c.card.using]).toEqual(['choosing', 'pick:retry']); // selected, as with any other click on one
    c.wait();
    c.press('enter');
    expect(c.text()).toContain('Feedback for Run the tests again (required)');
    expect(c.text()).toContain('from before!');
    c.press('esc');
    expect([c.closed(), c.model.phase.kind]).toEqual([0, 'choosing']);
    c.press('esc');
    expect(c.closed()).toBe(1);
    expect(c.model.draft).toBe('from before!');
  });

  it('puts the cursor where the text is clicked, and drops a paste where there is no text', () => {
    const c = show();
    c.card.paste('y');
    c.draw();
    expect(c.text()).toContain('Paste ignored');
    c.pick('n');
    c.press(...'ab');
    c.wait();
    const [x, y] = c.at('ab');
    c.mouse(x, y);
    c.mouse(x, y, { release: true });
    c.press('-');
    expect(c.model.draft).toBe('a-b');
  });
});

describe('the confirm', () => {
  it('shows the whole commit, its tests and the overrides, and sends that commit', () => {
    const c = show();
    c.pick('y');
    c.answer({ test_status: 'failed', overrides: ['test_override test @ 1a2b3c4d5e: flaky CI', 'manual_complete lint'] });
    for (const s of ['Confirm 1a2b3c4d5e · tests FAILED', 'Land changes onto main?', SHA, '3 commits over main', 'Tests     FAILED', 'Override  test_override test @ 1a2b3c4d5e: flaky CI', 'Override  manual_complete lint', '[ Confirm: Approve ]', '[ Back ]']) expect(c.text()).toContain(s);
    c.press('enter', ' ', 'A', 'x', '1');
    expect(c.sent).toHaveLength(1);
    c.wait();
    c.press('y');
    expect(c.last()).toEqual({ ...approved, audit_version: AUDIT, confirm_sha: SHA });
  });

  it.each<[number, number]>([[30, 9], [40, 12], [100, 30]])('%ix%i: tells how many overrides there are next to the key that confirms', (cols, rows) => {
    const c = show({ size: [cols, rows] });
    c.pick('y');
    c.answer({ overrides: ['test_override test', 'manual_complete lint'] });
    expect(c.text()).toContain('2 overrides · y confirms');
    c.press('end');
    expect(c.text()).toContain('2 overrides · y confirms');
  });

  it('shows the feedback that goes with it', () => {
    const c = show({ snap: decision({ gate: { choices: GATE.choices!.map((x) => ({ ...x, landing: true })) } }) });
    c.pick('n');
    c.press(...'fix it', SAVE);
    c.answer({ choice: 'rejected' });
    expect(c.text()).toContain('Feedback  fix it');
    c.press('y');
    expect(c.last()).toMatchObject({ choice: 'rejected', note: 'fix it', confirm_sha: SHA });
  });

  it('lands untested code only after A and then y', () => {
    const c = show();
    c.pick('y');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait();
    expect(c.text()).toContain('SKIPPED · no test command ran at this commit');
    expect(c.text()).toContain('[ ] Land untested code at 1a2b3c4d5e');
    c.press('y', 'a');
    expect(c.sent).toHaveLength(1);
    expect(c.text()).toContain('No tests ran at this commit: press A to accept that, then y');
    c.wait();
    c.press('A');
    expect(c.text()).toContain('[x] Land untested code');
    expect(c.sent).toHaveLength(1);
    c.wait();
    c.press('y');
    expect(c.last()).toEqual({ ...approved, audit_version: AUDIT, confirm_sha: SHA, ack_untested: SHA });
  });

  it('works with the mouse alone', () => {
    const c = show();
    c.wait();
    c.click('[ 1 Approve (y) ]');
    expect(c.sent).toEqual([]);
    c.wait();
    c.click('[ Enter · Approve ]');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait();
    c.click('[ Confirm: Approve ]');
    expect(c.sent).toHaveLength(1);
    c.wait();
    c.click('Land untested code at');
    c.wait();
    c.click('[ Confirm: Approve ]');
    expect(c.last()).toMatchObject({ confirm_sha: SHA, ack_untested: SHA });
  });

  it('goes back to the choices with n, Esc and Back, and closes only from there', () => {
    const c = show();
    for (const back of [() => c.press('n'), () => c.press('esc'), () => (c.wait(), c.click('[ Back ]'))]) {
      c.wait();
      c.pick('y');
      c.answer();
      back();
      expect(c.model.phase.kind).toBe('choosing');
      expect(c.text()).toContain('Your decision');
    }
    expect(c.closed()).toBe(0);
    c.press('esc');
    expect(c.closed()).toBe(1);
  });

  it('asks again when the commit has changed', () => {
    const c = show();
    c.pick('y');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait();
    c.press('A', 'y');
    c.answer({ integration_sha: 'f'.repeat(40), test_status: 'skipped', ack_required: true });
    expect(c.text()).toContain('What you confirm has changed: read it again');
    expect(c.text()).toContain('[ ] Land untested code at ffffffffff');
    c.wait();
    c.press('y');
    expect(c.sent).toHaveLength(2);
  });
});

describe('a key held down', () => {
  /** What a terminal sends for one long press: the key, and after a delay the key again and again. */
  const hold = (c: ReturnType<typeof show>, key: string, each: (ms: number) => void = () => {}, delay = 500) => {
    c.press(key);
    c.wait(delay);
    for (let ms = delay; ms <= delay + 3000; ms += 30) {
      each(ms);
      c.press(key);
      c.wait(30);
    }
  };

  it.each(['y', '1'])('%s selects its choice and goes no further', (key) => {
    const c = show();
    hold(c, key);
    expect([c.sent, c.card.using, c.model.phase.kind]).toEqual([[], 'pick:approved', 'choosing']);
    c.wait();
    c.press(key, char(key, { fresh: true }));
    expect(c.sent).toEqual([]);
    c.press('enter');
    expect(c.sent).toEqual([approved]);
  });

  it.each([0, 200, 700, 2000])('Enter goes on once and never confirms, when the answer comes after %i ms', (after) => {
    const c = show();
    c.press('y');
    let asked = false;
    hold(c, 'enter', (ms) => {
      if (asked || ms < after) return;
      asked = true;
      c.answer();
      c.press('down');
    });
    expect(c.sent).toEqual([approved]);
    expect(c.model.phase.kind).toBe('confirming');
    expect(c.text()).toContain('Let go of Enter, wait 2 s, then press it again');
    c.wait();
    c.press('y');
    expect(c.sent).toEqual([approved, { ...approved, audit_version: AUDIT, confirm_sha: SHA }]);
  });

  it('is told from a second press even with the longest delay before keys repeat', () => {
    const c = show();
    c.press('y');
    hold(c, 'enter', (ms) => { if (ms === 1800) { c.answer(); c.press('down'); } }, 1800);
    expect(c.sent).toEqual([approved]);
    expect(c.model.phase.kind).toBe('confirming');
  });

  it('that picked a choice does not accept untested code too', () => {
    const c = show({ snap: decision({ gate: { choices: [{ id: 'approved', label: 'Approve', key: 'A', note: 'none', landing: true }] } }) });
    c.press('A', 'enter');
    hold(c, 'A', (ms) => { if (ms === 500) c.answer({ test_status: 'skipped', ack_required: true }); });
    expect(c.model.phase).toMatchObject({ kind: 'confirming', acked: false });
    c.press(char('A', { fresh: true }));
    expect(c.model.phase).toMatchObject({ acked: true });
    c.press('y');
    expect(c.last()).toMatchObject({ confirm_sha: SHA, ack_untested: SHA });
  });

  it.each([' ', 'enter'])('that accepts untested code does not take it back: %j', (key) => {
    const c = show();
    c.pick('y');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait();
    c.press('down');
    hold(c, key);
    expect(c.model.phase).toMatchObject({ kind: 'confirming', acked: true });
    expect(c.sent).toEqual([approved]);
  });

  it('sends feedback once, also when that fails, and keeps the reason in sight', () => {
    const c = show();
    c.pick('n');
    c.press('x', SAVE);
    c.model.failed('daemon went away');
    for (let i = 0; i < 20; i++) {
      c.wait(100);
      c.press(SAVE);
    }
    expect(c.sent).toHaveLength(1);
    expect(c.text()).toContain('daemon went away');
  });

  it('takes no step where the terminal reports the repeat, however late it comes', () => {
    const c = show();
    c.pick('y');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait(60_000);
    c.press(char('A', { repeat: true }), 'x');
    expect(c.model.phase).toMatchObject({ kind: 'confirming', acked: false });
    c.wait();
    c.press('A');
    c.wait(60_000);
    c.press(char('y', { repeat: true }));
    expect(c.sent).toEqual([approved]);
    expect(c.text()).toContain('Let go of y');
    c.press('down', named('enter', { repeat: true }));
    expect([c.sent.length, c.model.phase]).toMatchObject([1, { acked: true }]);
    const opened = show({ guarded: true });
    opened.press(char('y', { repeat: true }), char('y', { repeat: true }));
    expect(opened.sent).toEqual([]);
  });

  it('is no matter for a second Enter after a reported release', () => {
    const c = show({ size: [40, 12] });
    c.press('down', 'end', 'enter', named('enter', { fresh: true })); // the first one only brings it into view
    expect(c.sent).toEqual([approved]);
    c.answer({ test_status: 'skipped', ack_required: true });
    c.press('down', named('enter', { fresh: true }));
    expect(c.model.phase).toMatchObject({ acked: true });
    c.press(named('enter', { fresh: true }));
    expect(c.model.phase).toMatchObject({ acked: false });
  });

  it('typed ahead in one read is refused, also with the releases in it', () => {
    const c = show();
    const term = new Term({} as NodeJS.ReadStream, { write() {} } as unknown as NodeJS.WriteStream);
    term.on('key', (k) => c.press(k));
    c.pick('y');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.wait();
    term.feed('A\x1b[97;2:3uy\x1b[121;1:3u');
    expect(c.sent).toEqual([approved]);
    expect(c.model.phase).toMatchObject({ kind: 'confirming', acked: false });
    expect(c.text()).toContain('press one at a time');
    term.feed('A');
    term.feed('\x1b[97;2:3uy');
    expect(c.last()).toMatchObject({ confirm_sha: SHA, ack_untested: SHA });
  });

  it('stays held through a click', () => {
    const c = show();
    c.press('y', 'enter');
    c.answer();
    c.wait(500);
    c.press('y');
    c.click('Confirm 1a2b');
    c.wait(30);
    c.press('y');
    expect(c.sent).toEqual([approved]);
  });

  it('is no matter where the terminal reports that it was let go', () => {
    const c = show({ key: 'enter' });
    c.wait(500);
    c.press('y', named('enter', { fresh: true }));
    c.answer();
    c.press(char('y', { fresh: true }));
    expect(c.last()).toEqual({ ...approved, audit_version: AUDIT, confirm_sha: SHA });
  });

  // It counted as let go before UX.4b: only the last key was remembered.
  it('is still held down after another key came between', () => {
    const c = show({ key: 'y' });
    c.press('1', '2', '1', 'enter');
    c.answer({ test_status: 'skipped', ack_required: true });
    c.press('A', 'y');
    expect(c.sent).toEqual([approved]);
    expect(c.text()).toContain('Let go of y');
    c.wait();
    c.press('y');
    expect(c.last()).toEqual({ ...approved, audit_version: AUDIT, confirm_sha: SHA, ack_untested: SHA });
  });

  it.each([{ key: 'enter' }, { guarded: true }])('picks nothing on a card that it opened, or that opened under it: %j', (o) => {
    const c = show({ guarded: o.guarded });
    c.press('y');
    if (o.key) c.card.saw(named('enter')); // the press itself went to the canvas
    c.wait(500);
    hold(c, 'enter');
    expect(c.sent).toEqual([]);
    expect(c.text()).toContain('Let go of Enter, wait 2 s, then press it again');
    c.wait();
    c.press('enter');
    expect(c.sent).toEqual([approved]);
  });

  it('goes back one step with n, and rejects nothing', () => {
    const c = show();
    c.pick('y');
    c.answer();
    hold(c, 'n');
    expect([c.model.phase.kind, c.card.using]).toEqual(['choosing', 'pick:rejected']); // the first one goes back, the next selects
    expect(c.sent).toEqual([approved]);
  });

  it('still writes in the feedback', () => {
    const c = show();
    c.pick('n');
    c.press(...'yyy');
    expect(c.model.draft).toBe('yyy');
  });
});

describe('the mouse', () => {
  it('ignores the clicks right after the card opened or went on, so a double click lands nothing', () => {
    const c = show();
    c.click('[ 1 Approve (y) ]');
    expect(c.sent).toEqual([]);
    expect(c.card.using).toBeNull();
    c.wait();
    c.click('[ 1 Approve (y) ]');
    c.wait(300);
    c.click('[ 1 Approve (y) ]');
    expect([c.sent, c.card.using]).toEqual([[], 'pick:approved']);
    c.wait();
    c.click('[ 1 Approve (y) ]');
    expect(c.sent).toEqual([]);
    c.click('[ Enter · Approve ]');
    expect(c.sent).toEqual([]);
    c.wait();
    c.click('[ Enter · Approve ]');
    c.answer();
    c.wait(300);
    c.click('[ Confirm: Approve ]');
    expect(c.sent).toHaveLength(1);
    c.wait();
    c.click('[ Confirm: Approve ]');
    expect(c.sent).toHaveLength(2);
  });

  it('acts on a press and release of the main button on one control', () => {
    const c = show();
    c.wait();
    const [yes, no] = [c.at('[ 1 Approve'), c.at('[ 2 Reject')];
    c.click('[ 1 Approve', { button: 2 });
    c.mouse(...no);
    c.mouse(...yes, { drag: true });
    c.mouse(...yes, { release: true });
    c.mouse(...yes, { release: true });
    c.mouse(...yes);
    c.press('x');
    c.mouse(...yes, { release: true });
    c.mouse(...yes);
    c.card.blur();
    c.mouse(...yes, { release: true });
    c.mouse(0, 0);
    c.mouse(0, 0, { release: true });
    expect([c.sent, c.closed(), c.model.phase.kind]).toEqual([[], 0, 'choosing']);
  });

  it('presses nothing across a change of step', () => {
    const c = show();
    c.pick('y');
    c.answer();
    c.wait();
    const spot = c.at('[ Confirm: Approve ]');
    c.mouse(...spot);
    c.press('n');
    c.wait();
    c.press('enter');
    c.answer();
    c.mouse(...spot, { release: true });
    expect(c.sent).toHaveLength(2);
    expect(c.sent.every((p) => p.confirm_sha === null)).toBe(true);
  });
});

describe('a stale card', () => {
  it.each(['choosing', 'writing', 'confirming'])('says so and decides nothing more: %s', (step) => {
    const c = show();
    if (step === 'writing') {
      c.pick('n');
      c.press(...'my words');
    }
    if (step === 'confirming') {
      c.pick('y');
      c.answer();
    }
    const before = c.sent.length;
    c.model.observe(decision({ gate: { iter: 2 } }));
    c.draw();
    expect(c.text()).toContain('STALE · this gate moved on to iter 2');
    if (step === 'writing') expect(c.text()).toContain('my words');
    expect(c.text()).not.toMatch(/\[ (Send|Confirm)/);
    c.wait();
    c.press('y', '1', 'A', SAVE, 'enter');
    c.click('[ 1 Approve (y) ]');
    for (let i = 0; i < 8; i++) c.press('down', 'enter');
    expect(c.sent).toHaveLength(before);
    c.click('[ Test log ]');
    expect(c.viewed).toContain('Test log');
    const closed = c.closed();
    c.press('esc');
    expect(c.closed()).toBe(closed + 1);
  });

  it('shows why a decision failed, in the step to decide it again', () => {
    const c = show();
    c.pick('y');
    c.model.failed('the integration branch moved');
    c.draw();
    expect(c.text()).toContain('the integration branch moved');
    c.press('x');
    expect(c.text()).toContain('the integration branch moved');
    expect(c.card.using).toBe('pick:approved'); // still
    c.wait();
    c.press('enter');
    expect(c.sent).toHaveLength(2);
  });
});

describe('small panes', () => {
  const sizes: [number, number][] = [[120, 40], [80, 24], [40, 12], [30, 9], [24, 8]];
  const longError = 'the integration branch moved since this gate opened (now deadbeef00): gate.md and the integration diff were regenerated; review them, then decide again';

  it.each(sizes)('%ix%i: Tab reaches every control, and the way out and the title always show', (cols, rows) => {
    const c = show({ size: [cols, rows] });
    const reach = (want: string[]) => {
      const left = new Set(want);
      for (let i = 0; i < 14; i++) {
        c.press('tab');
        for (const w of [...left]) if (c.text().includes(w)) left.delete(w);
        expect(c.text()).toMatch(/\[ (Cancel|Back) \]/);
      }
      expect([...left]).toEqual([]);
    };
    reach(['[ Review file ]', '[ Integration diff ]', '[ Test log ]', '[ 1 Approve (y) ]', '[ 2 Reject (n) ]', '[ 3 Run the']);
    c.pick('n');
    c.press(...'words of mine');
    expect(c.text()).toContain('mine');
    expect(c.text()).toContain('[ Send: Rej');
    c.press('esc');
    c.model.pick('approved');
    c.answer({ test_status: 'skipped', ack_required: true, overrides: ['manual_complete lint'] });
    expect(c.text().split('\n').slice(0, 14).join(' ')).toMatch(/1a2b3c4d5e · (tests )?SKIPPED/);
    expect(c.text()).toContain('[ Confirm: ');
    c.press('A');
    expect(c.text()).toContain('1a2b3c4d5e');
    c.press('end');
    expect(c.text()).toMatch(/1a2b3c4d5e · (tests )?SKIPPED/); // scrolled away from the facts, still in sight
    c.press('y');
    expect(c.last()).toMatchObject({ confirm_sha: SHA, ack_untested: SHA });
  });

  it.each(sizes)('%ix%i: all of a long error can be read', (cols, rows) => {
    const c = show({ size: [cols, rows] });
    c.pick('y');
    c.model.failed(longError);
    c.draw();
    let seen = '';
    for (let i = 0; i < 30; i++) {
      seen += c.text().replace(/[│╭╮╰╯─↑↓\s]+/g, ' ');
      c.mouse(5, 3, { wheel: 1 });
    }
    for (const word of longError.split(' ')) expect(seen).toContain(word);
  });

  it('after a long error, the arrows bring each choice into view, and Enter uses only what is in view', () => {
    const c = show({ size: [40, 12] });
    c.pick('y');
    c.model.failed(longError);
    c.draw();
    expect(c.text()).not.toContain('[ 1 Approve (y) ]');
    c.press('down');
    expect(c.text()).toContain('[ 2 Reject (n) ]');
    c.press('up');
    expect(c.text()).toContain('[ 1 Approve (y) ]');
    c.press('down', 'down');
    expect(c.text()).toContain('[ 3 Run the');
    c.press('up', 'up');
    for (const [away, use] of [['home', 'enter'], ['wheel', ' ']] as const) {
      if (away === 'wheel') for (let i = 0; i < 9; i++) c.mouse(5, 3, { wheel: -1 });
      else c.press(away);
      expect(c.text()).not.toContain('[ 1 Approve (y) ]');
      c.press(use);
      expect(c.sent).toHaveLength(1);
      expect(c.text()).toContain('[ 1 Approve (y) ]');
    }
    c.wait();
    c.press('enter');
    expect(c.sent).toHaveLength(2);
  });

  it('uses no choice that End or the wheel moved out of view', () => {
    const c = show({ size: [40, 12] });
    c.press('down', 'end');
    expect(c.text()).not.toContain('[ 1 Approve (y) ]');
    c.press('enter');
    expect(c.sent).toEqual([]);
    expect(c.text()).toContain('[ 1 Approve (y) ]');
    expect(c.text()).toContain('out of sight');
    c.wait();
    c.press('enter');
    expect(c.sent).toEqual([approved]);
  });

  it.each<[number, number]>([[23, 30], [80, 7], [1, 1]])('%ix%i: decides nothing blind', (cols, rows) => {
    const c = show({ size: [cols, rows] });
    expect('pane too small to decide · Esc').toContain(c.text().split('\n')[0]!.replace('…', ''));
    c.wait();
    c.press('y', '1', 'down', 'enter');
    c.mouse(2, 2);
    c.mouse(2, 2, { release: true });
    expect([c.sent, c.model.phase.kind]).toEqual([[], 'choosing']);
    c.press('esc');
    expect(c.closed()).toBe(1);
    c.scr.resize(80, 24);
    c.draw();
    c.wait();
    c.pick('y');
    expect(c.sent).toHaveLength(1);
  });
});
