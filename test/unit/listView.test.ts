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
    expect(attentionReason({ ...node, holds: [{ id: '1', reason: 'dead_agent', detail: 'pane closed' }] })).toBe('dead agent: pane closed · Approve write');
  });
});
