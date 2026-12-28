import { describe, expect, it } from 'vitest';
import { runBadge } from '../../src/canvas/graphModel.ts';
import { FRAME_MS, MotionModel, finishedWell } from '../../src/canvas/motion.ts';
import type { DeliveryKind, EdgeDelivery, EdgeTransition, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';

const T0 = Date.parse('2026-12-21T12:00:00Z');
type N = [id: string, status: string, iter?: number, arrivals?: EdgeDelivery[]];
const came = (edgeId: string, o: Partial<EdgeDelivery> = {}): EdgeDelivery => ({ edgeId, fromIteration: 1, generation: 1, kind: 'forward', ...o });
const sent = (sequence: number, edgeId: string, kind: DeliveryKind = 'forward'): EdgeTransition => ({ sequence, edgeId, kind, fromIteration: 1, generation: 1 });
const run = (nodes: N[], transitions: EdgeTransition[] = [], state = 'running'): RunSnapshot => ({
  state, transitions, edges: [],
  nodes: nodes.map(([id, status, iter = 1, arrivals]): NodeView => ({ id, type: 'agent', label: id, status, iter, started_at: new Date(T0).toISOString(), ...(arrivals ? { arrivals } : {}) })),
} as unknown as RunSnapshot);
const watch = (first: RunSnapshot, o = { reduced: false }) => {
  const m = new MotionModel(o);
  m.observe(first, T0);
  return m;
};
/** Everything shown from `from` on, frame by frame, until nothing moves (or 5 s have passed). */
const play = (m: MotionModel, from: number) => {
  const frames = [];
  for (let t = from; t < from + 5000 && m.moving(t); t += FRAME_MS) frames.push(m.frame(t));
  return frames;
};
const lines = (m: MotionModel, from: number, tone: 'flow' | 'pulse') => new Set(play(m, from).flatMap((f) => f.markers.filter((x) => x.tone === tone).map((x) => `${x.kind} ${x.edgeId}`)));

describe('the spinner', () => {
  it('turns one step per frame on nodes at work, and only on those', () => {
    const m = watch(run([['a', 'working'], ['b', 'quiet'], ['c', 'idle'], ['d', 'needs you'], ['e', 'done']]));
    const frames = [0, 1, 2].map((i) => m.frame(T0 + i * FRAME_MS).spinner);
    for (const f of frames) expect(f.nodes).toEqual(['a']);
    expect(new Set(frames.map((f) => f.glyph)).size).toBe(3);
    expect(1000 / FRAME_MS).toBe(8);
  });

  it('stops when the run ends', () => {
    const m = watch(run([['a', 'working']]));
    expect(m.moving(T0 + 60_000)).toBe(true);
    m.observe(run([['a', 'working']], [], 'ended'), T0 + 60_000);
    expect(m.moving(T0 + 60_000)).toBe(false);
    expect(m.frame(T0 + 60_000).spinner.nodes).toEqual([]);
  });
});

describe('the incoming flow', () => {
  it('runs along the edge that activated a node at work, again and again, with a rest between', () => {
    const m = watch(run([['a', 'done'], ['b', 'working', 1, [came('a>b')]]]));
    const at = Array.from({ length: 40 }, (_, i) => m.frame(T0 + i * FRAME_MS).markers);
    expect(at.flat().every((x) => x.edgeId === 'a>b' && x.tone === 'flow')).toBe(true);
    const shown = at.map((x) => x.length);
    expect(Math.max(...shown)).toBe(1);
    const starts = shown.flatMap((n, i) => (n && !shown[i - 1] ? [i * FRAME_MS] : []));
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThan(2000);
    expect(starts[1]! - starts[0]!).toBeLessThan(3000);
    const pass = at.slice(starts[0]! / FRAME_MS).flat().map((x) => x.at).slice(0, 9);
    expect(pass).toEqual([...pass].sort((x, y) => x - y));
  });

  it('behind a join shows the inputs that made it fire, not one kept from an earlier round', () => {
    const join = came('join>c', { via: [came('b>join', { fromIteration: 2 })] }); // a>join was delivered in round 1
    expect(lines(watch(run([['a', 'done'], ['b', 'done', 2], ['c', 'working', 2, [join]]])), T0, 'flow')).toEqual(new Set(['forward join>c', 'forward b>join']));
  });

  it.each(['loop', 'exhausted'] as const)('knows a %s that activated the node', (kind) => {
    expect(lines(watch(run([['a', 'working', 2, [came('b>a', { kind })]]])), T0, 'flow')).toEqual(new Set([`${kind} b>a`]));
  });

  it('is not guessed without provenance, nor shown for a node that does not work', () => {
    const m = watch(run([['a', 'working'], ['b', 'quiet', 1, [came('a>b')]]]));
    expect(play(m, T0).flatMap((f) => f.markers)).toEqual([]);
    expect(m.moving(T0)).toBe(true);
  });

  it('gives way to a pulse on the same edge', () => {
    const m = watch(run([['a', 'working'], ['b', 'working', 1, [came('a>b')]]]));
    const t = T0 + 1800; // while a dot travels
    expect(m.frame(t).markers.map((x) => x.tone)).toEqual(['flow']);
    m.observe(run([['a', 'working'], ['b', 'working', 1, [came('a>b')]]], [sent(1, 'a>b')]), t);
    expect(m.frame(t).markers.map((x) => x.tone)).toEqual(['pulse']);
  });
});

it('a gate whose choice is called "working" is over once it was made, however long the run waits for another', () => {
  const s = run([['ask', 'working', 1, [came('start>ask')]], ['sign', 'waiting on you']]);
  expect(watch(s).inMotion(T0)).toEqual({ badges: new Map([['ask', 'spin']]), ways: [came('start>ask')] });
  s.nodes[0]!.finished_at = new Date(T0).toISOString();
  const m = watch(s);
  expect(m.moving(T0)).toBe(false);
  expect(m.frame(T0 + 1800)).toMatchObject({ spinner: { nodes: [] }, markers: [] });
});

describe('the hand-off pulse', () => {
  const before = run([['a', 'idle'], ['b', 'not reached', 0]], [sent(1, 'start>a')]);
  const after = run([['a', 'idle'], ['b', 'not reached', 0]], [sent(1, 'start>a'), sent(2, 'a>b')]);

  it.each(['forward', 'loop', 'exhausted'] as const)('crosses a %s once, from start to end, in 700 ms', (kind) => {
    const m = watch(before);
    m.observe(run([], [sent(1, 'start>a'), sent(2, 'a>b', kind)]), T0);
    const marks = play(m, T0).map((f) => f.markers);
    expect(marks).toHaveLength(6); // at 0, 125, ... 625 ms
    expect(marks.every((x) => x.length === 1 && x[0]!.edgeId === 'a>b' && x[0]!.kind === kind && x[0]!.tone === 'pulse')).toBe(true);
    const at = marks.map((x) => x[0]!.at);
    expect([at[0], at.at(-1)]).toEqual([0, 1]);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(m.moving(T0 + 700)).toBe(false);
  });

  it('plays each delivery once, however often it is reported', () => {
    const m = watch(before);
    m.observe(after, T0);
    m.observe(after, T0 + 300);
    expect(m.frame(T0 + 300).markers).toHaveLength(1);
    m.observe(after, T0 + 1000);
    expect(m.moving(T0 + 1000)).toBe(false);
    m.observe(run([], [sent(2, 'a>b'), sent(3, 'b>a', 'loop')]), T0 + 2000);
    expect(lines(m, T0 + 2000, 'pulse')).toEqual(new Set(['loop b>a']));
  });

  it('never replays what happened before connecting, or before connecting again', () => {
    const m = watch(after);
    expect(m.moving(T0)).toBe(false);
    m.rebase();
    m.observe(run([['a', 'done'], ['b', 'needs you']], [sent(1, 'start>a'), sent(2, 'a>b'), sent(3, 'b>c')]), T0);
    expect(m.moving(T0)).toBe(false);
    m.observe(run([['a', 'done'], ['b', 'needs you']], [sent(3, 'b>c'), sent(4, 'c>d')]), T0);
    expect(lines(m, T0, 'pulse')).toEqual(new Set(['forward c>d']));
  });

  it('takes a sequence that went back as a new start', () => {
    const m = watch(run([], [sent(8, 'x'), sent(9, 'y')]));
    m.observe(run([], [sent(1, 'x'), sent(2, 'y')]), T0);
    expect(m.moving(T0)).toBe(false);
    m.observe(run([], [sent(2, 'y'), sent(3, 'z')]), T0);
    expect(lines(m, T0, 'pulse')).toEqual(new Set(['forward z']));
  });

  it('finishes after the run has ended, and then nothing moves', () => {
    const m = watch(before);
    m.observe({ ...after, state: 'ended' }, T0);
    expect(m.moving(T0 + 600)).toBe(true);
    expect(m.moving(T0 + 700)).toBe(false);
  });
});

describe('badges', () => {
  /** What a badge does over time: the stretches of equal frames, in frames. */
  const beats = (m: MotionModel, id: string) => {
    const out: [string, number][] = [];
    for (const f of play(m, T0)) {
      const as = f.badges.get(id) ?? 'lit';
      if (out.at(-1)?.[0] === as) out.at(-1)![1]++;
      else out.push([as, 1]);
    }
    return out;
  };

  it.each(['needs you', 'waiting on you'])('pulse three times when a node starts to say "%s", then stay', (status) => {
    const m = watch(run([['a', 'idle']]));
    m.observe(run([['a', status]]), T0);
    expect(beats(m, 'a')).toEqual([['soft', 2], ['lit', 2], ['soft', 2], ['lit', 2], ['soft', 2], ['lit', 2]]); // 1.5 s
    m.observe(run([['a', status]]), T0 + 2000);
    expect(m.moving(T0 + 2000)).toBe(false);
    m.observe(run([['a', status, 2]]), T0);
    expect(beats(m, 'a')).toHaveLength(6);
  });

  it('show a check for a moment when a node finishes well', () => {
    const m = watch(run([['a', 'working'], ['b', 'working'], ['c', 'approve']]));
    m.observe(run([['a', 'approve'], ['b', 'fail'], ['c', 'approve']], [], 'ended'), T0);
    expect(m.frame(T0).badges).toEqual(new Map([['a', 'check']]));
    expect(m.frame(T0 + 800).badges).toEqual(new Map([['a', 'check']]));
    expect(m.frame(T0 + 900).badges).toEqual(new Map());
    expect(m.moving(T0 + 900)).toBe(false);
  });

  it('finished well means what the check mark of the badge means', () => {
    const statuses = ['needs you', 'waiting on you', 'quiet', 'working', 'queued', 'not reached', 'error', 'fail', 'cancelled', 'superseded', 'idle', 'done', 'ok', 'approve', 'helper_1, helper_2'];
    const well = (type: string, all = statuses) => all.filter((status) => finishedWell({ type, status }));
    expect(well('agent')).toEqual(['done', 'ok', 'approve', 'helper_1, helper_2']);
    for (const type of ['agent', 'shell', 'wait']) {
      const all = [...statuses, 'waiting', 'timeout', 'received'];
      expect(well(type, all), type).toEqual(all.filter((status) => runBadge({ type, status, iter: 1 }).icon === '✓'));
      expect(well(type, all).includes('waiting'), type).toBe(type !== 'wait');
    }
  });
});

describe('stillness', () => {
  const still = { nodes: [] as string[], badges: 0, markers: 0 };
  const seen = (m: MotionModel, t: number) => {
    const f = m.frame(t);
    return { nodes: f.spinner.nodes, badges: f.badges.size, markers: f.markers.length };
  };
  const a = run([['a', 'working'], ['b', 'working', 1, [came('a>b')]]], [sent(1, 'a>b')]);
  const b = run([['a', 'needs you'], ['b', 'working', 1, [came('a>b')]]], [sent(1, 'a>b'), sent(2, 'b>c')]);

  it('reduced motion moves nothing, ever', () => {
    const [m, live] = [watch(a, { reduced: true }), watch(a)];
    for (const x of [m, live]) x.observe(b, T0);
    expect([m.moving(T0), seen(m, T0)]).toEqual([false, still]);
    expect([live.moving(T0), seen(live, T0)]).toEqual([true, { nodes: ['b'], badges: 1, markers: 1 }]);
  });

  it('without the focus nothing moves, and what happened meanwhile is not played afterwards', () => {
    const m = watch(a);
    m.observe(b, T0);
    m.setFocused(false);
    expect([m.moving(T0), seen(m, T0)]).toEqual([false, still]);
    m.observe(run([['a', 'done'], ['b', 'working']], [sent(2, 'b>c'), sent(3, 'c>d')]), T0);
    m.setFocused(true);
    expect([m.moving(T0), seen(m, T0)]).toEqual([true, { nodes: ['b'], badges: 0, markers: 0 }]);
    m.observe(run([['a', 'done'], ['b', 'working']], [sent(3, 'c>d'), sent(4, 'd>e')]), T0);
    expect(lines(m, T0, 'pulse')).toEqual(new Set(['forward d>e']));
  });
});
