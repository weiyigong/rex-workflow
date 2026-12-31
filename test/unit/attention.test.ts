import { describe, expect, it } from 'vitest';
import { fitApart, textWidth } from '../../src/canvas/buffer.ts';
import { attentionKind, attentionLine } from '../../src/schema/attention.ts';
import type { NodeView } from '../../src/schema/ipc.ts';

const node = (over: Partial<NodeView>): NodeView => ({ id: 'n', type: 'agent', label: 'n', status: 'working', iter: 1, ...over }) as NodeView;
const hold = [{ id: 'h', reason: 'loop_exhausted', detail: '3 of 3' }];

describe('what a step wants of somebody', () => {
  it('has one kind, a hold before all others, and none for a verdict that is only called quiet', () => {
    expect(attentionKind(node({ type: 'gate', status: 'waiting on you' }))).toBe('decision');
    expect(attentionKind(node({ status: 'needs you' }))).toBe('blocked');
    expect(attentionKind(node({ status: 'quiet' }))).toBe('quiet');
    expect(attentionKind(node({ type: 'gate', status: 'waiting on you', holds: hold }))).toBe('hold');
    expect(attentionKind(node({ status: 'quiet', finished_at: '2026-01-01T00:00:00Z' }))).toBeNull();
    expect(attentionKind(node({}))).toBeNull();
  });

  it('is said in words where the reason alone does not say it, and once where it does', () => {
    expect(attentionLine(node({ status: 'needs you' }))).toBe('blocked');
    expect(attentionLine(node({ status: 'needs you', detail: 'Run npm install?' }))).toBe('blocked · Run npm install?');
    expect(attentionLine(node({ status: 'quiet' }))).toBe('quiet');
    expect(attentionLine(node({ status: 'quiet', detail: 'quiet for 10 min' }))).toBe('quiet for 10 min');
    expect(attentionLine(node({ status: 'fail', holds: hold }))).toBe('hold · loop exhausted: 3 of 3');
    expect(attentionLine(node({ type: 'gate', status: 'waiting on you' }))).toBe('your decision');
    expect(attentionLine(node({ detail: 'reading files' }))).toBe('reading files');
  });
});

describe('fitApart', () => {
  const apart = (names: string[], w: number) => {
    const out = names.map((n) => fitApart(n, names, w));
    for (const o of out) expect(textWidth(o)).toBeLessThanOrEqual(w);
    return out;
  };
  it('keeps names apart wherever they differ: at the end, at the start or in the middle', () => {
    for (const names of [
      ['solo-review-1220-1100-ab12', 'solo-review-1220-1100-cd34'],
      ['alpha-checkout-release-2026', 'gamma-checkout-release-2026'],
      ['release-candidate-A-checkout-review', 'release-candidate-B-checkout-review', 'release-candidate-C-checkout-review'],
      ['リリース候補-甲-確認作業', 'リリース候補-乙-確認作業'],
    ]) for (const w of [8, 12, 16]) expect(new Set(apart(names, w)).size, `${names[0]} in ${w}`).toBe(names.length);
  });
  it('cuts nothing that fits, and shows both ends of a name that is alone', () => {
    expect(apart(['solo-1', 'solo-2'], 6)).toEqual(['solo-1', 'solo-2']);
    expect(apart(['solo-review-1220-1100-ab12'], 13)).toEqual(['solo…100-ab12']);
    expect(fitApart('solo', [], 0)).toBe('');
  });
});
