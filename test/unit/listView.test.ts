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

  it('leaves room for timer, provider, label and hold after a long verdict badge', () => {
    const s = new Screen(80, 6);
    const verdicts = { ...node, status: 'helper_1, helper_2, helper_3, helper_4, helper_5, helper_6', detail: null,
      holds: [{ id: 'hold', reason: 'base_moved', detail: 'head changed' }], selectable: true };
    drawRunList(s, palette(true), { x: 0, y: 1, w: 80, h: 4 }, { cursor: 0, scroll: 0 }, [verdicts], Date.parse(start) + 8_000);
    expect(s.dump()).toMatch(/✓ helper_1,[^…]*… 8s codex Scan base moved: head changed/);
  });

  it('shows an unselected node’s live blocked reason, provider and timer in a narrow pane', () => {
    const rows = [
      { ...node, label: 'Review', detail: null, type: 'gate', status: 'waiting on you', provider: null, selectable: true },
      { ...node, selectable: true },
    ];
    const s = new Screen(36, 6);
    const draw = (seconds: number) => {
      s.clear();
      drawRunList(s, palette(true), { x: 0, y: 1, w: 36, h: 4 }, { cursor: 0, scroll: 0 }, rows, Date.parse(start) + seconds * 1000);
      return s.dump();
    };
    expect(draw(8)).toMatch(/› ◆ 8s Review your decision\s+⚠ 8s codex Scan Approve write/);
    expect(draw(9)).toMatch(/› ◆ 9s Review your decision\s+⚠ 9s codex Scan Approve write/);
    // Of a decision: what it is about, and then the choices, which may be cut.
    const gate = { ...node, status: 'waiting on you', detail: 'discussion: unresolved after 4 exchanges\nmore', choices: [{ id: 'a', label: 'Accept' }, { id: 'b', label: 'Stop' }] } as never as typeof node;
    expect(attentionReason(gate)).toBe('discussion: unresolved after 4 exchanges · Accept / Stop');
    expect(attentionReason({ ...gate, detail: null } as never)).toBe('Accept / Stop');
    expect(attentionReason({ ...gate, detail: '', choices: undefined } as never)).toBe('your decision');
    expect(attentionReason({ ...node, holds: [{ id: '1', reason: 'dead_agent', detail: 'pane closed' }] })).toBe('dead agent: pane closed · Approve write');
  });
});
