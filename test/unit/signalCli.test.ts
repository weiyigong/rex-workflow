/** Phase 4d: `rex-wf signal` as it is typed, and what it says of a request that cannot be right. What the run makes of one is in waitStep.test.ts. */
import { describe, expect, it } from 'vitest';
import { parseSignalArgs, runSignal } from '../../src/cli/signal.ts';
import { CliError } from '../../src/cli/workflowFiles.ts';

const ARGS = ['--run', 'r1', '--node', 'w', '--iter', '2', '--signal-id', 'sig-1'];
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
    expect(parseSignalArgs(ARGS)).toEqual({ run_id: 'r1', node: 'w', iter: 2, signal_id: 'sig-1', data: {}, summary: null, json: false });
    expect(parseSignalArgs([...ARGS, '--data', 'a=x=y z', '--data', 'b=', '--summary', 'all green', '--json'])).toMatchObject({ data: { a: 'x=y z', b: '' }, summary: 'all green', json: true });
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

  it('data is KEY=VALUE, each key once', () => {
    for (const [d, says] of [['x', 'KEY=VALUE'], ['=x', 'KEY=VALUE'], ['X=1', 'must match'], ['__proto__=1', 'must match'], ['a-b=1', 'must match']] as const) expect(refused([...ARGS, '--data', d]).message, d).toContain(says);
    expect(refused([...ARGS, '--data', 'a=1', '--data', 'a=2']).message).toContain('--data a is given twice');
  });

  it('nothing else is taken', () => {
    for (const more of [['extra'], ['--port', 'x'], ['--data']]) expect(refused([...ARGS, ...more]).code).toBe(2);
  });

  it('a run that nobody knows is said to be unknown, before any daemon is started', async () => {
    await expect(runSignal(ARGS.map((a) => (a === 'r1' ? 'r-nobody-knows' : a)))).rejects.toThrow('run "r-nobody-knows" not found');
  });
});
