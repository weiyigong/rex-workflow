import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { drawRunList, elapsed } from '../../src/canvas/listView.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { attentionReason } from '../../src/schema/attention.ts';
import type { NodeView } from '../../src/schema/ipc.ts';

const start = '2026-12-21T12:00:00Z';
const node: NodeView = { id: 'scan', label: 'Scan', type: 'agent', iter: 2, status: 'needs you', detail: 'Approve write\nMore details', provider: 'codex', started_at: start };

describe('run List view', () => {
  it('ticks active iterations, freezes completed ones, and shows no timer before activation', () => {
    const now = Date.parse(start);
    expect(elapsed(node, now + 13_500)).toBe('13s');
    expect(elapsed(node, now + 68_000)).toBe('1m08s');
    expect(elapsed({ ...node, finished_at: '2026-12-21T12:00:05Z' }, now + 90_000)).toBe('5s');
    expect(elapsed({ ...node, started_at: null }, now)).toBe('–');
  });

  it('leaves room for timer, provider and label beside a long reason, and says what wants somebody and not the verdict', () => {
    const s = new Screen(80, 6);
    const verdicts = { ...node, status: 'helper_1, helper_2, helper_3, helper_4, helper_5, helper_6', detail: null,
      holds: [{ id: 'hold', reason: 'base_moved', detail: 'head changed' }], selectable: true };
    drawRunList(s, palette(true), { x: 0, y: 1, w: 80, h: 4 }, { cursor: 0, scroll: 0 }, [verdicts], Date.parse(start) + 8_000);
    expect(s.dump()).toMatch(/^❯ ⚠ hold +Scan +codex +base moved: head changed +8s$/m);
    // Without the hold it is the verdict, and all of it, as far as there is room.
    s.clear();
    drawRunList(s, palette(true), { x: 0, y: 1, w: 80, h: 4 }, { cursor: 0, scroll: 0 }, [{ ...verdicts, holds: [] }], Date.parse(start) + 8_000);
    expect(s.dump()).toMatch(/✓ helper_1, … +Scan +codex +helper_1, helper_2,[^…]*… 8s$/m);
  });

  it('shows an unselected node’s live blocked reason and timer in a narrow pane', () => {
    const rows = [
      { ...node, id: 'review', label: 'Review', detail: null, type: 'gate', status: 'waiting on you', provider: null, selectable: true },
      { ...node, selectable: true },
    ];
    const s = new Screen(36, 6);
    const draw = (seconds: number) => {
      s.clear();
      drawRunList(s, palette(true), { x: 0, y: 1, w: 36, h: 4 }, { cursor: 0, scroll: 0 }, rows, Date.parse(start) + seconds * 1000);
      return s.dump();
    };
    expect(draw(8)).toMatch(/❯ ◇ Review +your decision +8s\s+◉ Scan +blocked · Approve w… +8s/);
    expect(draw(9)).toMatch(/❯ ◇ Review +your decision +9s\s+◉ Scan +blocked · Approve w… +9s/);
    // Of a decision: what it is about, and then the choices, which may be cut.
    const gate = { ...node, status: 'waiting on you', detail: 'discussion: unresolved after 4 exchanges\nmore', choices: [{ id: 'a', label: 'Accept' }, { id: 'b', label: 'Stop' }] } as never as typeof node;
    expect(attentionReason(gate)).toBe('discussion: unresolved after 4 exchanges · Accept / Stop');
    expect(attentionReason({ ...gate, detail: null } as never)).toBe('Accept / Stop');
    expect(attentionReason({ ...gate, detail: '', choices: undefined } as never)).toBe('your decision');
    expect(attentionReason({ ...node, holds: [{ id: '1', reason: 'dead_agent', detail: 'pane closed' }] })).toBe('dead agent: pane closed · Approve write');
  });

  const NOW = Date.parse(start) + 240_000;
  const P = palette(true);
  const list = (nodes: Partial<NodeView>[], w: number, cursor = -1, open: string[] = []) => {
    const s = new Screen(w, nodes.length);
    drawRunList(s, P, { x: 0, y: 0, w, h: nodes.length }, { cursor, scroll: 0 }, nodes.map((n) => ({ id: 'n', type: 'agent', label: '', iter: 1, status: 'working', started_at: start, selectable: true, ...n }) as NodeView & { selectable: true }), NOW, new Set(open));
    return { rows: s.dump().split('\n'), sgr: (x: number, y: number) => (s as unknown as { back: { sgr: string }[] }).back[y * w + x]!.sgr };
  };

  it.each([58, 72, 132])('no column moves when a step gets on (%i columns)', (w) => {
    const steps = [{ id: 'planner', provider: 'claude' }, { id: 'review_gate', type: 'gate' }] as Partial<NodeView>[];
    const states: Partial<NodeView>[] = [
      { status: 'not reached', iter: 0, started_at: null }, { status: 'queued' }, { status: 'working', block_id: 'b' }, { status: 'waiting on you' }, { status: 'needs you', detail: 'a question' },
      { status: 'quiet' }, { status: 'done', finished_at: start, holds: [{ id: 'h', reason: 'base_moved', detail: '' }] }, { status: 'done', finished_at: start }, { status: 'a_verdict_that_is_rather_long', finished_at: start },
    ];
    const seen = states.map((s) => list([{ ...steps[0], ...s }, { ...steps[1], detail: 'the plan' }], w, -1, ['b']).rows);
    const at = (row: string, what: string) => row.indexOf(what);
    expect(new Set(seen.map(([first]) => at(first!, 'planner')))).toEqual(new Set([w < 72 ? 4 : 17]));
    expect(new Set(seen.map(([, second]) => at(second!, 'the plan'))).size).toBe(1);
    if (w >= 72) expect(new Set(seen.map(([first]) => at(first!, 'claude'))).size).toBe(1);
    else for (const [first] of seen) expect(first).not.toMatch(/claude|↗/);
    if (w >= 72) expect(seen[2]![0]).toContain('claude ↗');
  });

  it('cuts a long name in the middle at 30% of the width, and gives no more than 32 columns to names', () => {
    const long = [{ id: 'a_very_long_name_of_a_step_that_goes_on_1' }, { id: 'a_very_long_name_of_a_step_that_goes_on_2' }];
    for (const [w, room] of [[58, 17], [80, 24], [200, 32]] as const) {
      const names = list(long, w).rows.map((r) => /a_very\S*/.exec(r)![0]);
      expect(names.map((n) => [n.length, n.at(-1)])).toEqual([[room, '1'], [room, '2']]);
    }
  });

  it.each([58, 132])('what only holds a run together is quiet, and an end that failed is not (%i columns)', (w) => {
    const steps: Partial<NodeView>[] = [
      { id: 'start', type: 'start', status: 'out', finished_at: start }, { id: 'join', type: 'join', status: 'out', finished_at: start },
      { id: 'end', type: 'end', status: 'done', outcome: 'completed', finished_at: start }, { id: 'bad', type: 'end', status: 'done', outcome: 'failed', finished_at: start }, { id: 'work', status: 'done', finished_at: start },
    ];
    const { rows, sgr } = list(steps, w);
    const name = (y: number) => sgr(rows[y]!.indexOf(String(steps[y]!.id)), y);
    for (const y of [0, 1, 2]) expect([sgr(2, y), name(y)]).toEqual([P.dim, P.dim]);
    expect([sgr(2, 3), name(3)]).toEqual([P.error, P.dim]);
    expect([sgr(2, 4), name(4)]).toEqual([P.ok, P.fg]);
  });

  it('says every state without colour: by the word where there is room, else by the glyph and, where nothing else is said, the word', () => {
    const states: [Partial<NodeView>, string, string][] = [
      [{ type: 'gate', status: 'waiting on you' }, '◇', 'decision'], [{ status: 'needs you' }, '◉', 'blocked'], [{ status: 'quiet' }, '◉', 'quiet'],
      [{ status: 'fail', holds: [{ id: 'h', reason: 'dead_agent', detail: '' }] }, '⚠', 'hold'], [{ status: 'working' }, '●', 'working'], [{ status: 'error' }, '✗', 'error'], [{ status: 'not reached', iter: 0 }, '·', 'not reached'],
    ];
    for (const [n, glyph, word] of states) {
      expect(list([n], 132).rows[0]).toContain(`${glyph} ${word}`);
      expect(list([n], 58).rows[0]).toMatch(new RegExp(`^  ${glyph} n .*${word}`));
    }
    expect(list([{}, {}], 58, 1).rows.map((r) => r[0])).toEqual([' ', '❯']);
  });
});
