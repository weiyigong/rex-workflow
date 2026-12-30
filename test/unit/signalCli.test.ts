/** Phase 4d: `rex-wf signal` as it is typed, and what it says of a request that cannot be right. What the run makes of one is in waitStep.test.ts. */
import { describe, expect, it } from 'vitest';
import { parseSignalArgs, runSignal } from '../../src/cli/signal.ts';
import { CliError } from '../../src/cli/workflowFiles.ts';

const ARGS = ['--run', 'nightly-1', '--node', 'w', '--iter', '2', '--signal-id', 'sig-1'];
const without = (k: string) => ARGS.filter((_, i) => ARGS[i] !== k && ARGS[i - 1] !== k);
const refused = (args: string[]): CliError => {
  try {
    parseSignalArgs(args);
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error(`accepted: ${args.join(' ')}`);
};

describe('the arguments of rex-wf signal', () => {
  it('are passed on as they are given', () => {
    expect(parseSignalArgs(ARGS)).toEqual({ run_id: 'nightly-1', node: 'w', iter: 2, signal_id: 'sig-1', data: {}, summary: null, json: false });
    expect(parseSignalArgs([...ARGS, '--data', 'a=x=y z', '--data', 'b=', '--summary', 'all green', '--json'])).toMatchObject({ data: { a: 'x=y z', b: '' }, summary: 'all green', json: true });
  });

  it('data without a value is refused, all of it or a part; a value that looks like a placeholder is a value', () => {
    for (const data of [['score', '--data', 'status'], ['score=5', '--data', 'status'], ['score', '--data', 'status=ok']]) expect(refused([...ARGS, '--data', ...data])).toMatchObject({ code: 2, message: expect.stringMatching(/^--data expects KEY=VALUE \(got "(score|status)"\)/) });
    expect(parseSignalArgs([...ARGS, '--data', 'status=<string>']).data).toEqual({ status: '<string>' });
  });

  it('the run, step, iteration and id are never guessed', () => {
    for (const k of ['--run', '--node', '--iter', '--signal-id']) expect(refused(without(k)), k).toMatchObject({ code: 2, message: expect.stringMatching(new RegExp(`^${k} is needed\nusage: rex-wf signal`)) });
  });

  it('an iteration is a positive whole number', () => {
    for (const n of ['0', '-1', '1.5', '1e3', '0x1', '', ' 1', 'one', '99999999999999999999']) expect(refused([...without('--iter'), `--iter=${n}`]).message, n).toContain('--iter must be a positive integer');
  });

  it('a signal id is one word of a bounded length', () => {
    for (const id of ['', 'a b', 'a\n', 'a\0b', 'x'.repeat(201)]) expect(refused([...without('--signal-id'), `--signal-id=${id}`]).message, JSON.stringify(id)).toContain('--signal-id: signal id');
  });

  it('a run and a step are named as they can be, before anything is looked up', async () => {
    for (const run of ['', 'r1', '../x', 'A-run', 'a b', 'x'.repeat(42)]) expect(refused([...without('--run'), `--run=${run}`]), run).toMatchObject({ code: 2, message: expect.stringContaining('cannot be the id of a run') });
    for (const node of ['', 'W', '1w', 'a-b', '../x', 'x'.repeat(33)]) expect(refused([...without('--node'), `--node=${node}`]), node).toMatchObject({ code: 2, message: expect.stringContaining('cannot be the id of a step') });
    await expect(runSignal([...without('--node'), '--node', 'A-B'])).rejects.toMatchObject({ code: 2 }); // and not "run not found"
  });

  it('two different values for one of them are refused; the same one twice is one', () => {
    const more = { '--run': 'other-run', '--node': 'v', '--iter': '3', '--signal-id': 'sig-2', '--summary': 'b', '--started-at': '2026-01-02T00:00:00.000Z' };
    const args = [...ARGS, '--summary', 'a', '--started-at', '2026-01-01T00:00:00.000Z'];
    for (const [k, v] of Object.entries(more)) {
      expect(refused([...args, k, v]), k).toMatchObject({ code: 2, message: expect.stringContaining(`${k} is given twice, with different values`) });
      expect(parseSignalArgs([...args, k, args[args.indexOf(k) + 1]!]), k).toEqual(parseSignalArgs(args));
    }
  });

  it('when the run began goes along if it is given', () => {
    expect(parseSignalArgs(ARGS)).not.toHaveProperty('expected_started_at');
    for (const at of ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00Z', '2026-01-01T02:00:00+02:00']) expect(parseSignalArgs([...ARGS, '--started-at', at]).expected_started_at).toBe('2026-01-01T00:00:00.000Z');
    for (const at of ['', 'now', '2026-01-01', '2026-13-01T00:00:00Z', '1767225600000']) expect(refused([...ARGS, `--started-at=${at}`]), at).toMatchObject({ code: 2, message: expect.stringContaining('--started-at must be the time') });
  });

  it('data is KEY=VALUE, each key once', () => {
    for (const [d, says] of [['x', 'KEY=VALUE'], ['=x', 'KEY=VALUE'], ['X=1', 'must match'], ['__proto__=1', 'must match'], ['a-b=1', 'must match']] as const) expect(refused([...ARGS, '--data', d]).message, d).toContain(says);
    expect(refused([...ARGS, '--data', 'a=1', '--data', 'a=2']).message).toContain('--data a is given twice');
  });

  it('nothing else is taken', () => {
    for (const more of [['extra'], ['--port', 'x'], ['--data']]) expect(refused([...ARGS, ...more]).code).toBe(2);
  });

  it('a run that nobody knows is said to be unknown, before any daemon is started', async () => {
    await expect(runSignal(ARGS.map((a) => (a === 'nightly-1' ? 'r-nobody-knows' : a)))).rejects.toThrow('run "r-nobody-knows" not found');
  });
});
