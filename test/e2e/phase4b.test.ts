/** Phase 4b against real Rex panes and a real daemon, on the isolated server only. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/schema/events.ts';
import { BIN, type Env, SERVER, cli, daemonPid, events, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    cleanups.length = 0;
  }
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 10_000 });
const flow = (nodes: object[], edges: [string, string, object?][]) => ({
  version: 1, name: 'wf', agents: { worker: { provider: 'claude' } },
  nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end', outcome: 'completed' }],
  edges: edges.map(([from, to, o]) => ({ from, to, ...o })),
});
const sh = (id: string, o: object) => ({ id, type: 'shell', ...o });
const DATA = { latency_ms: { type: 'number' }, passed: { type: 'boolean' } };
const bench = (o: object) => sh('bench', { result_mode: 'json', verdicts: ['pass', 'regress', 'invalid'], data_schema: DATA, ...o });
/** Each verdict of `bench` leads to a step of its own. */
const EACH: [string, string][] = [['start.out', 'bench'], ...['pass', 'regress', 'invalid', 'fail'].flatMap((v): [string, string][] => [[`bench.${v}`, `on_${v}`], [`on_${v}.ok`, 'done']])];
const each = (o: object) => flow([bench(o), ...['pass', 'regress', 'invalid', 'fail'].map((v) => sh(`on_${v}`, { cmd: `echo "${v}"` }))], EACH);
const write = (v: object) => `printf '%s' '${JSON.stringify(v)}' > "$WF_RESULT_FILE.tmp" && mv "$WF_RESULT_FILE.tmp" "$WF_RESULT_FILE"`;
const PASS = { verdict: 'pass', data: { latency_ms: 9.5, passed: true }, summary: 'fast enough' };

const nodeDir = (e: Env, run: string, id: string, iter = 1) => path.join(e.repo, '.rex-wf', 'runs', run, 'nodes', id, `iter-${iter}`);
const read = (e: Env, run: string, id: string, file: string, iter = 1) => fs.readFileSync(path.join(nodeDir(e, run, id, iter), file), 'utf8');
const completed = (e: Env, run: string, id: string) => events(e, run).filter((x) => x.t === 'node_completed' && x.node === id) as Extract<RunEvent, { t: 'node_completed' }>[];
const began = (e: Env, run: string) => events(e, run).flatMap((x) => (x.t === 'node_activated' && x.node.startsWith('on_') ? [x.node] : []));
async function start(e: Env, run: string) {
  cleanups.push(() => teardown(e, run));
  const r = await cli(e, ['run', 'wf', '--input', 'the task', '--run-id', run]);
  expect(r.code, r.stderr).toBe(0);
}
async function ended(e: Env, run: string, ms = 60_000): Promise<void> {
  const over = await waitFor('the run ended', () => events(e, run).find((x) => x.t === 'run_ended'), ms).catch(async (err: Error) => {
    throw new Error(`${err.message}\n${JSON.stringify((await status(e, run)).nodes, null, 1)}`);
  });
  expect(over).toMatchObject({ outcome: 'completed' });
}
/** The hold of `bench`, once it has one for this iteration. */
const held = (e: Env, run: string, iter = 1) => waitFor(`bench held in iteration ${iter}`, async () => (await status(e, run)).nodes.find((n) => n.id === 'bench' && n.iter === iter)?.holds?.[0]);

describe.skipIf(!ok)('Phase 4b acceptance (isolated Rex)', () => {
  it('4b.1 · a benchmark loops while it regresses, and its data reaches a command, an agent and the report', async () => {
    const script = `import fs from 'node:fs';
const n = fs.existsSync('../rounds') ? Number(fs.readFileSync('../rounds', 'utf8')) + 1 : 1;
fs.writeFileSync('../rounds', String(n));
const ms = 20.5 - 4 * n;
const out = process.env.WF_RESULT_FILE;
fs.writeFileSync(out + '.tmp', JSON.stringify({ verdict: ms > 10 ? 'regress' : 'pass', data: { latency_ms: ms, passed: ms <= 10, slowest: 'tune' }, summary: ms + ' ms' }));
fs.renameSync(out + '.tmp', out);
`;
    const e = makeEnv('loop', flow(
      [
        { id: 'tune', type: 'agent', agent: 'worker', workspace: 'scratch', prompt: 'Tune it', reentry_prompt: 'It took {{nodes.bench.data.latency_ms}} ms; slowest: {{nodes.bench.data.slowest}}' },
        bench({ argv: ['node', 'bench.mjs'], data_schema: { ...DATA, slowest: { type: 'node_ref', of: ['tune'] } }, verdicts: { pass: { requires_data: ['latency_ms'] }, regress: { requires_data: ['latency_ms'] }, invalid: {} } }),
        sh('use', { cmd: 'echo "$WF_DATA_BENCH_LATENCY_MS $WF_DATA_BENCH_PASSED {{nodes.bench.data.slowest}} ${WF_RESULT_FILE-unset}"' }),
        { id: 'tell', type: 'agent', agent: 'worker', workspace: 'scratch', prompt: 'Tell them: {{nodes.bench.data.latency_ms}} ms, {{nodes.bench.data.passed}}' },
        { id: 'say', type: 'report', template: 'Took {{nodes.bench.data.latency_ms}} ms ({{nodes.bench.data.passed}})' },
      ],
      [['start.out', 'tune'], ['tune.done', 'bench'], ['bench.regress', 'tune', { loop: true, max_traversals: 5 }], ['bench.pass', 'use'], ['bench.invalid', 'say'], ['use.ok', 'tell'], ['tell.done', 'say'], ['say.out', 'done']],
    ), {}, {}, (repo) => fs.writeFileSync(path.join(repo, 'bench.mjs'), script));
    await start(e, 'loop');
    await ended(e, 'loop', 100_000);
    expect(completed(e, 'loop', 'bench').map((x) => [x.iter, x.verdicts, x.data, x.summary])).toEqual([
      [1, ['regress'], { latency_ms: '16.5', passed: 'false', slowest: 'tune' }, '16.5 ms'],
      [2, ['regress'], { latency_ms: '12.5', passed: 'false', slowest: 'tune' }, '12.5 ms'],
      [3, ['pass'], { latency_ms: '8.5', passed: 'true', slowest: 'tune' }, '8.5 ms'],
    ]);
    expect(read(e, 'loop', 'tune', 'prompt.md', 3)).toContain('It took 12.5 ms; slowest: tune');
    expect(read(e, 'loop', 'use', 'shell.log')).toBe('8.5 true tune unset\n');
    expect(read(e, 'loop', 'tell', 'prompt.md')).toContain('Tell them: 8.5 ms, true');
    expect(read(e, 'loop', 'say', 'report.md')).toContain('Took 8.5 ms (true)');
    // Done with, and read once: the file and the run agree.
    expect(JSON.parse(read(e, 'loop', 'bench', 'shell-result.json', 3))).toMatchObject({ verdict: 'pass' });
  }, 120_000);

  it('4b.2 · a command that fails or times out is `fail`, though it wrote a good result', async () => {
    const run = async (name: string, o: object) => {
      const e = makeEnv(name, each(o));
      await start(e, name);
      await ended(e, name);
      expect(JSON.parse(read(e, name, 'bench', 'shell-result.json'))).toEqual(PASS);
      expect(began(e, name)).toEqual(['on_fail']);
      return completed(e, name, 'bench').map(({ verdicts, data, summary }) => ({ verdicts, data, summary }));
    };
    const both = await Promise.all([run('exit', { cmd: `${write(PASS)}; exit 4` }), run('late', { cmd: `${write(PASS)}; sleep 60`, timeout_sec: 2 })]);
    expect(both).toEqual([[{ verdicts: ['fail'], data: {}, summary: 'exit 4' }], [{ verdicts: ['fail'], data: {}, summary: 'timed out after 2s' }]]);
  }, 90_000);

  it('4b.3 · no result, or one that cannot be used, holds the step until a Retry finds it put right', async () => {
    const e = makeEnv('held', each({ argv: ['sh', 'bench.sh'] }), {}, {}, (repo) => fs.writeFileSync(path.join(repo, 'bench.sh'), 'echo measured\n'));
    const script = (text: string) => fs.writeFileSync(path.join(e.repo, 'bench.sh'), text);
    await start(e, 'held');
    expect(await held(e, 'held')).toMatchObject({ reason: 'shell_result_invalid', detail: expect.stringMatching(/\$WF_RESULT_FILE was not written/) });
    expect(read(e, 'held', 'bench', 'shell.log')).toBe('measured\n');
    script(write({ verdict: 'great', data: { latency_ms: '9' }, more: 1 }));
    expect((await cli(e, ['recover', 'bench', 'retry', '--run', 'held'])).code).toBe(0);
    const { detail } = (await held(e, 'held', 2))!;
    for (const why of ['unknown key "more"', 'unknown verdict "great" (declared: pass, regress, invalid)', 'data.latency_ms must be a finite number']) expect(detail).toContain(why);
    expect(completed(e, 'held', 'bench')).toEqual([]);
    expect(began(e, 'held')).toEqual([]);
    script(write(PASS));
    expect((await cli(e, ['recover', 'bench', 'retry', '--run', 'held'])).code).toBe(0);
    await ended(e, 'held');
    expect(completed(e, 'held', 'bench')).toMatchObject([{ iter: 3, verdicts: ['pass'], data: { latency_ms: '9.5', passed: 'true' }, summary: 'fast enough' }]);
    expect(began(e, 'held')).toEqual(['on_pass']);
  }, 90_000);

  it('4b.4 · by hand it takes one of its verdicts', async () => {
    const e = makeEnv('hand', each({ cmd: 'true' }));
    await start(e, 'hand');
    await held(e, 'hand');
    const no = await cli(e, ['recover', 'bench', 'complete', '--port', 'ok', '--run', 'hand']);
    expect(no.code).not.toBe(0);
    expect(no.stderr).toMatch(/choose a port: pass, regress, invalid, fail/);
    expect((await cli(e, ['recover', 'bench', 'complete', '--port', 'invalid', '--run', 'hand'])).code).toBe(0);
    await ended(e, 'hand');
    expect(began(e, 'hand')).toEqual(['on_invalid']);
  }, 90_000);

  it('4b.5 · a daemon that died before it saw the exit: the next one takes the result, or holds the step, by the same rules', async () => {
    const run = async (name: string, text: string) => {
      const e = makeEnv(name, each({ cmd: `echo x >> ../count; until [ -e ../go ]; do sleep 0.1; done; printf '%s' '${text}' > "$WF_RESULT_FILE"` }));
      await start(e, name);
      await waitFor('it runs', () => fs.existsSync(path.join(e.dir, 'count')));
      const pid = daemonPid(e)!;
      process.kill(pid, 'SIGSTOP'); // it sees nothing more, and the canvas starts no other one meanwhile
      try {
        fs.writeFileSync(path.join(e.dir, 'go'), '');
        await waitFor('its status on disk', () => fs.existsSync(path.join(nodeDir(e, name, 'bench'), 'shell.exit')));
        expect(completed(e, name, 'bench')).toEqual([]);
      } finally {
        process.kill(pid, 'SIGKILL');
      }
      await waitFor('the daemon is gone', () => daemonPid(e) !== pid);
      await status(e, name); // starts a new daemon
      return e;
    };
    const [good, bad] = await Promise.all([run('crash', JSON.stringify(PASS)), run('crashbad', '{"verdict":')]);
    await ended(good, 'crash');
    expect(completed(good, 'crash', 'bench')).toMatchObject([{ iter: 1, verdicts: ['pass'], data: { latency_ms: '9.5', passed: 'true' }, summary: 'fast enough' }]);
    expect(began(good, 'crash')).toEqual(['on_pass']);
    expect(await held(bad, 'crashbad')).toMatchObject({ reason: 'shell_result_invalid', detail: expect.stringMatching(/not valid JSON/) });
    for (const e of [good, bad]) expect(fs.readFileSync(path.join(e.dir, 'count'), 'utf8')).toBe('x\n'); // once
  }, 90_000);

  it('4b.6 · verdicts and data given in the form are saved in one step, and the run goes by them', async () => {
    const e = makeEnv('form', flow([sh('say', { argv: ['sh', 'bench.sh'] }), sh('use', { cmd: 'echo "got $WF_DATA_SAY_MS"' })], [['start.out', 'say'], ['say.ok', 'use'], ['use.ok', 'done']]), {}, {}, (repo) => {
      fs.writeFileSync(path.join(repo, 'bench.sh'), write({ verdict: 'pass', data: { ms: 7.25 } }));
    });
    const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT! };
    const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [{ window_label: 'desk', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'desk', options: { command: [BIN, 'canvas', '--edit', 'wf'], cwd: e.repo, env, size: { columns: 150, rows: 50 } } } } }] }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    cleanups.push(() => { try { rex(['kill', made.session_id]); } catch { /* gone */ } });
    const block = made.initial_windows[0]!.block_ids[0]!;
    const screen = () => rex(['capture', '-s', block, '-b', block]);
    const key = (k: string) => rex(['send-key', '-s', block, '-b', block, k]);
    const type = (t: string) => rex(['send', '-s', block, '-b', block, t]);
    const shows = (what: string | RegExp) => waitFor(`${what} on screen`, () => (typeof what === 'string' ? screen().includes(what) : what.test(screen())), 20_000).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); });
    const changes = (from: string) => waitFor('the screen to change', () => (screen() === from ? undefined : screen()), 10_000);
    /** Click the middle of `what`, on the line that has `on`. */
    const click = (what: string, on = what) => {
      const lines = screen().split('\n');
      const y = lines.findIndex((l) => l.includes(on) && l.includes(what));
      if (y < 0) throw new Error(`no "${what}" on screen\n${lines.join('\n')}`);
      const at = `${lines[y]!.indexOf(what) + 1 + Math.floor(what.length / 2)};${y + 1}`;
      type(`\x1b[<0;${at}M\x1b[<0;${at}m`);
    };
    /** Replace the text of the field that has the focus. */
    const retype = (old: string, text: string) => {
      key('end');
      for (let i = 0; i < old.length; i++) key('backspace');
      type(text);
    };
    await shows('· editing');
    for (let i = 0; i < 6 && !screen().includes('say · command'); i++) {
      let was = screen();
      key('tab');
      was = await changes(was);
      key('enter');
      was = await changes(was);
      if (was.includes('say · command')) break;
      key('escape');
      await changes(was);
    }
    await shows('● Exit code');
    click('Structured JSON');
    await shows('● Structured JSON');
    await shows('$WF_RESULT_FILE');
    click('+ Add verdict');
    await shows('verdict_1');
    click('verdict_1');
    retype('verdict_1', 'regress');
    await shows(/regress +→/);
    const verdict = screen().split('\n').find((l) => /Verdicts/.test(l))!;
    click('ok', verdict.trim());
    retype('ok', 'pass');
    await shows(/pass +→/);
    click('+ Add data field');
    await shows('value_1');
    click('value_1');
    retype('value_1', 'ms');
    await shows(/ms .*● Text/);
    click('Number', '● Text');
    await shows('● Number');
    await shows(/regress +→ \[ \(pick a step\)/);
    click('(pick a step)', 'regress');
    await shows('Where regress goes');
    type('done');
    await shows('1 of 3');
    key('enter');
    await shows(/regress +→ \[ done/);
    type('\x13');
    await shows('updated say (u undoes)');
    const saved = () => JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'workflows', 'wf.json'), 'utf8')) as { nodes: Record<string, unknown>[]; edges: { from: string; to: string }[] };
    await waitFor('the edit saved', () => 'result_mode' in saved().nodes.find((n) => n.id === 'say')!).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); });
    expect(saved().nodes.find((n) => n.id === 'say')).toEqual({ id: 'say', type: 'shell', argv: ['sh', 'bench.sh'], result_mode: 'json', verdicts: ['pass', 'regress'], data_schema: { ms: { type: 'number' } } });
    expect(saved().edges).toEqual(expect.arrayContaining([{ from: 'say.pass', to: 'use' }, { from: 'say.regress', to: 'done' }]));
    await start(e, 'form');
    await ended(e, 'form');
    expect(completed(e, 'form', 'say')).toMatchObject([{ verdicts: ['pass'], data: { ms: '7.25' }, summary: 'pass (exit 0)' }]);
    expect(read(e, 'form', 'use', 'shell.log')).toBe('got 7.25\n');
    key('u');
    await waitFor('one undo', () => !('result_mode' in saved().nodes.find((n) => n.id === 'say')!)).catch((err: Error) => { throw new Error(`${err.message}\n${screen()}`); });
    expect(saved().nodes.find((n) => n.id === 'say')).toEqual({ id: 'say', type: 'shell', argv: ['sh', 'bench.sh'] });
  }, 150_000);
});
