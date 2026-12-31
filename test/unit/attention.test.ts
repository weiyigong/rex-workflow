import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fitApart, fitFields, isApart, textWidth } from '../../src/canvas/buffer.ts';
import { Readable } from '../../src/canvas/homeData.ts';
import { fitStep } from '../../src/canvas/shapes.ts';
import { attentionKind, attentionLine, sameRun, stepNames } from '../../src/schema/attention.ts';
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
  it('keeps names apart that differ in several places, each of which is cut away in turn', () => {
    const names = ['a', 'b'].flatMap((x) => ['a', 'b'].map((y) => `nightly-prod-${x}-deployment-${y}-baseline`));
    for (let w = 9; w < 36; w++) {
      const out = apart(names, w);
      expect(new Set(out).size, `${w}: ${out.join(' | ')}`).toBe(4);
    }
  });
  it('writes nothing that another name could be behind, so that a narrower row is not taken for another one', () => {
    const names = ['nightly-prod-a-deployment-b-baseline', 'nightly-prod-b-deployment-b-baseline', 'nightly-prod-a-deployment-a-baseline'];
    for (const w of [10, 14, 20, 30]) for (const n of names) expect(isApart(fitApart(n, names, w), names.filter((o) => o !== n)), `${n} in ${w}`).toBe(true);
    expect(isApart('night…line', names.slice(1))).toBe(false);
    expect(isApart('ab…bc', ['abc'])).toBe(true); // nothing is written twice
  });
});

describe('names that no cut tells apart', () => {
  const zeros = (n: number) => `build_${'0'.repeat(n)}1`;
  const all = [zeros(18), zeros(19), zeros(20)];
  it('have a short mark of their own, the same each time', () => {
    for (const w of [5, 8, 17]) {
      const out = all.map((n) => fitApart(n, all, w));
      expect(new Set(out).size, `${w}: ${out.join(' | ')}`).toBe(3);
      for (const o of out) expect(textWidth(o)).toBeLessThanOrEqual(w);
      expect([...all].reverse().map((n) => fitApart(n, all, w))).toEqual([...out].reverse());
    }
  });
  it('get the room for a cut that does, where a row has it, before other names get more', () => {
    const rows = all.map((n) => [n, 'a-repository-with-a-long-name', 'solo-1220-1100-ab12']);
    const out = rows.map((x) => fitFields(x, rows, 50, [2, 1, 0])[0]!);
    expect(new Set(out).size).toBe(3);
    expect(out.join(' ')).not.toContain('~');
  });
});

describe('fitFields', () => {
  it('empties no field that has room for a cell, and fills none where there is no room', () => {
    const two = [['land_gate', 'alpha-repository', 'solo-1220-1100-ab12'], ['land_gate', 'bravo-repository', 'solo-1220-1100-cd34']];
    for (let room = 3; room < 30; room++) for (const x of two) {
      const out = fitFields(x, two, room);
      expect(out.every(Boolean), `${room}: ${JSON.stringify(out)}`).toBe(true);
      expect(textWidth(out.join(''))).toBeLessThanOrEqual(room);
    }
    for (const room of [-9, 0]) expect(fitFields(two[0]!, two, room)).toEqual(['', '', '']);
    expect(fitFields(['a-long-name-of-a-step', '', 'b'], [['a-long-name-of-a-step', '', 'b']], 9)[1]).toBe('');
  });
  const rows = ['a', 'b'].flatMap((x) => ['a', 'b'].map((y) => ['land_gate', 'very-long-repository-name-shared', `nightly-prod-${x}-deployment-${y}-baseline`])).concat([['land_gate', 'other-repository-of-the-same-length', 'solo-1220-1100-ab12']]);
  it('gives each name what tells it from the others before any gets more', () => {
    for (const room of [30, 36, 44, 48, 60, 80]) {
      const out = rows.map((r) => fitFields(r, rows, room, [2, 0, 1]));
      for (const r of out) expect(textWidth(r.join('')), r.join(' · ')).toBeLessThanOrEqual(room);
      expect(new Set(out.map((r) => r.join(' · '))).size, `${room}: ${JSON.stringify(out)}`).toBe(rows.length);
    }
    expect(fitFields(rows[0]!, rows, 60, [2, 0, 1])[2]).toBe(rows[0]![2]);
    expect(fitFields(rows[0]!, rows, 100)).toEqual(rows[0]);
  });
});

describe('the name of a step', () => {
  const cut = (nodes: { id: string; label: string }[], w: number) => nodes.map((n) => fitStep(stepNames(nodes), n.id, w));
  it('is cut as in the graph, and elsewhere where that says the same of another step', () => {
    expect(cut([{ id: 'a', label: 'implementation_coder_1' }, { id: 'b', label: 'implementation_coder_2' }], 12)[0]).toBe('implement…_1');
    const [alpha, bravo] = cut([{ id: 'a', label: 'integration_test_alpha_linux' }, { id: 'b', label: 'integration_test_bravo_linux' }], 17);
    expect(alpha).toMatch(/al/);
    expect(bravo).toMatch(/br/);
  });
  it('is its id where no cut of the label tells it from another step, and has a mark where the id does not either', () => {
    const label = (n: number) => `build_${'0'.repeat(n)}1`;
    expect(cut([{ id: 'alpha', label: label(18) }, { id: 'beta', label: label(19) }, { id: 'other', label: 'Land it' }], 17)).toEqual(['alpha', 'beta', 'Land it']);
    const alike = cut([{ id: label(18), label: '' }, { id: label(19), label: '' }], 17);
    expect(new Set(alike).size).toBe(2);
    for (const x of alike) expect(textWidth(x)).toBeLessThanOrEqual(17);
  });
  it('is its id where another step has the same label', () => {
    expect([...stepNames([{ id: 'a', label: 'Check' }, { id: 'b', label: 'Check' }, { id: 'c', label: 'Land' }, { id: 'd', label: '' }, { id: 'e', label: 'd' }]).values()]).toEqual(['a', 'b', 'Land', 'd', 'e']);
    expect([...stepNames([{ id: 'a', label: 'Check' }, { id: 'b', label: 'Check' }, { id: 'c', label: 'a' }]).values()]).toEqual(['a', 'b', 'c']);
  });
});

describe('sameRun', () => {
  const run = { run_id: 'solo-1', repo: '/w/a', started_at: '2026-01-01T00:00:00.000Z' };
  it('tells two runs apart that had the same id, and takes a start that is not known for the same', () => {
    expect(sameRun(run, { ...run, started_at: '2026-01-01T00:00:00Z' })).toBe(true);
    expect(sameRun(run, { ...run, started_at: null })).toBe(true);
    expect(sameRun(run, { ...run, started_at: '2026-01-02T00:00:00.000Z' })).toBe(false);
    expect(sameRun(run, { ...run, repo: '/w/b' })).toBe(false);
    expect(sameRun(run, { ...run, run_id: 'solo-2' })).toBe(false);
  });
});

describe('Readable', () => {
  it('reads the folders of a run once, until it is told to forget', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-readable-'));
    const dir = path.join(repo, '.rex-wf', 'runs', 'solo-1');
    fs.mkdirSync(path.join(dir, 'nodes'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'engine'));
    const e = { run_id: 'solo-1', repo, workflow: 'solo', status: 'ended' as const, started_at: '2026-01-01T00:00:00.000Z' };
    const r = new Readable();
    const reads = vi.spyOn(fs, 'readdirSync');
    try {
      expect(r.has(e)).toBe(false);
      const n = reads.mock.calls.length;
      fs.writeFileSync(path.join(dir, 'engine', 'summary.md'), '# Done');
      expect([r.has(e), r.has({ ...e }), reads.mock.calls.length]).toEqual([false, false, n]);
      r.forget();
      expect(r.has(e)).toBe(true);
    } finally {
      reads.mockRestore();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
