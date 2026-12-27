/** Phase 4b without an engine: what a command may declare, and what is made of the file it reports in. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { daemonEnv } from '../../src/engine/ipcClient.ts';
import { ITER_FILES } from '../../src/engine/paths.ts';
import { MAX_SHELL_RESULT_BYTES, readShellResult } from '../../src/engine/shellResult.ts';
import { InputJsonSchema, checkDoneRequest, parseShellResult } from '../../src/schema/io.ts';
import { referencesFor } from '../../src/schema/references.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { DataFieldSchema, type ShellNode, WorkflowSchema, isJsonShell, nodePorts, portPriority } from '../../src/schema/workflow.ts';

type Raw = Record<string, any>;
const JSON_MODE = { result_mode: 'json' };
const DATA = { latency_ms: { type: 'number' }, passed: { type: 'boolean' }, note: { type: 'string', of: ['a', 'b'] }, best: { type: 'node_ref' } };
/** start → bench → (each port of it) done, with `after` behind `ok` or the first verdict. */
const wf = (bench: Raw, ports: string[] = ['ok'], after: Raw = {}): Raw => ({
  version: 1,
  name: 'w',
  nodes: [{ id: 'start', type: 'start' }, { id: 'bench', type: 'shell', cmd: 'true', ...bench }, { id: 'after', type: 'shell', cmd: 'true', ...after }, { id: 'done', type: 'end' }],
  edges: [{ from: 'start.out', to: 'bench' }, { from: `bench.${ports[0]}`, to: 'after' }, ...ports.slice(1).map((p) => ({ from: `bench.${p}`, to: 'done' })), { from: 'after.ok', to: 'done' }],
});
const codes = (raw: Raw, level = 'error') => validateWorkflow(raw).diagnostics.filter((d) => d.level === level).map((d) => d.code);
const shellOf = (o: Raw) => WorkflowSchema.parse(wf(o)).nodes[1] as ShellNode;

describe('what a command may declare', () => {
  it('nothing new for a command judged by its exit code', () => {
    expect(codes(wf({}))).toEqual([]);
    expect(shellOf({})).toMatchObject({ result_mode: 'exit_code' });
    expect(nodePorts(shellOf({}))).toEqual({ main: ['ok'], optional: ['fail'] });
    expect(codes(wf({ verdicts: ['ok'] }))).toEqual(['verdicts_without_json']);
    expect(codes(wf({ data_schema: DATA, result_mode: 'exit_code' }))).toEqual(['data_schema_without_json']);
  });

  it('its verdicts are its ports, in their order, and `fail` stays the one for failures', () => {
    expect(nodePorts(shellOf(JSON_MODE))).toEqual({ main: ['ok'], optional: ['fail'] });
    const n = shellOf({ ...JSON_MODE, verdicts: ['pass', 'regress', 'invalid'] });
    expect(nodePorts(n)).toEqual({ main: ['pass', 'regress', 'invalid'], optional: ['fail'] });
    const order = ['fail', 'invalid', 'regress', 'pass'].sort((a, b) => portPriority(n, a)! - portPriority(n, b)!);
    expect(order).toEqual(['pass', 'regress', 'invalid', 'fail']);
    expect(codes(wf({ ...JSON_MODE, verdicts: ['pass', 'regress'] }, ['pass', 'regress', 'fail']))).toEqual([]);
    expect(codes(wf({ ...JSON_MODE, verdicts: ['pass', 'regress'] }, ['pass']))).toEqual(['unconnected_port']); // each needs a line
    expect(codes(wf({ ...JSON_MODE, verdicts: ['pass'] }, ['pass', 'ok']))).toContain('edge_unknown_port');
    expect(codes(wf({ ...JSON_MODE, verdicts: ['pass', 'fail'] }, ['pass', 'fail']))).toEqual(['reserved_verdict']);
    expect(codes(wf({ ...JSON_MODE, verdicts: {} }))).toContain('no_verdict');
    expect(codes(wf({ ...JSON_MODE, verdicts: [] }))).not.toEqual([]);
  });

  it('a test and a landing go by their exit code', () => {
    for (const role of ['test', 'land']) {
      const raw = wf({ ...JSON_MODE, role, cwd: role === 'test' ? 'integration' : 'repo' });
      expect(codes(raw), role).toContain('result_mode_role');
      expect(isJsonShell(WorkflowSchema.parse(raw).nodes[1]), role).toBe(false);
    }
  });

  it('data and files are held to what an agent is held to', () => {
    const v = { pass: { requires_data: ['p99'], requires_files: ['out.csv'] } };
    expect(codes(wf({ ...JSON_MODE, verdicts: v }, ['pass']))).toEqual([]);
    expect(codes(wf({ ...JSON_MODE, verdicts: v, data_schema: DATA }, ['pass']))).toEqual(['requires_data_unknown']);
    expect(codes(wf({ ...JSON_MODE, data_schema: { best: { type: 'node_ref', of: ['nope', 'after'] } } }))).toEqual(['data_ref_unknown']);
    expect(codes(wf({ ...JSON_MODE, verdicts: { pass: { requires_files: ['../x'] } } }, ['pass']))).not.toEqual([]);
    for (const bad of ['P99', '9a', 'a-b', 'a'.repeat(33)]) expect(codes(wf({ ...JSON_MODE, data_schema: { [bad]: { type: 'string' } } })), bad).not.toEqual([]);
  });

  it('a verdict of a command requires only what its result file can hold; an agent is as free as it was', () => {
    for (const bad of ['P99', 'a-b', 'a.b', '9a']) {
      const v = { pass: { requires_data: [bad] } };
      expect(codes(wf({ ...JSON_MODE, verdicts: v }, ['pass'])), bad).toEqual(['requires_data_key']);
      const raw = wf({}, ['pass']);
      raw.nodes[1] = { id: 'bench', type: 'agent', agent: 'x', prompt: 'P', verdicts: v };
      expect(codes({ ...raw, agents: { x: { provider: 'claude' } } }), bad).toEqual([]);
    }
  });

  it('no required file has a NUL in its name', () => {
    const errors = (o: Raw) => validateWorkflow(wf({ ...JSON_MODE, ...o }, ['pass'])).diagnostics.map((d) => d.message).join();
    expect(errors({ verdicts: { pass: { requires_files: ['a\0b'] } } })).not.toBe('');
    const agent = { id: 'a', type: 'agent', agent: 'x', prompt: 'P' };
    expect(WorkflowSchema.safeParse({ ...wf({}), nodes: [{ ...agent, requires_files: ['ab'] }] }).success).toBe(true);
    expect(WorkflowSchema.safeParse({ ...wf({}), nodes: [{ ...agent, requires_files: ['a\0b'] }] }).error!.issues[0]!.message).toMatch(/NUL/);
  });

  it('a name `__proto__` is refused, not left out without a word', () => {
    const own = (v: string) => JSON.parse(`{ "ok": ${v}, "__proto__": ${v} }`);
    for (const o of [{ verdicts: own('{}') }, { data_schema: own('{ "type": "string" }') }]) {
      const said = validateWorkflow(wf({ ...JSON_MODE, ...o }));
      expect([said.ok, said.diagnostics.map((d) => d.message).join()], Object.keys(o)[0]).toEqual([false, expect.stringMatching(/"__proto__" cannot be a name here/)]);
      const agent = WorkflowSchema.safeParse({ ...wf({}), nodes: [{ id: 'a', type: 'agent', agent: 'x', prompt: 'P', ...o }] });
      expect(agent.success, Object.keys(o)[0]).toBe(false);
      const input = { ticket: 'run-1:a:1', run_id: 'run-1', node_id: 'a', iter: 1, generation: 0, verdicts: {}, created_at: '' };
      expect(InputJsonSchema.safeParse(input).success).toBe(true);
      expect(InputJsonSchema.safeParse({ ...input, ...o }).success).toBe(false);
    }
  });

  it('a number or a boolean has no list to choose from; the older types are as they were', () => {
    for (const type of ['number', 'boolean']) {
      expect(DataFieldSchema.safeParse({ type }).success).toBe(true);
      expect(DataFieldSchema.safeParse({ type, of: ['1'] }).success).toBe(false);
    }
    for (const type of ['string', 'node_ref']) expect(DataFieldSchema.parse({ type, of: ['x'] })).toEqual({ type, of: ['x'] });
    expect(DataFieldSchema.safeParse({ type: 'object' }).success).toBe(false);
  });
});

describe('what later steps may use', () => {
  const said = (bench: Raw, after: Raw) => validateWorkflow(wf(bench, ['ok'], after)).diagnostics.map((d) => `${d.level} ${d.code}`);
  it('its declared data, as a template and as a variable', () => {
    const on = { ...JSON_MODE, data_schema: DATA };
    expect(said(on, { cmd: 'echo {{nodes.bench.data.latency_ms}} $WF_DATA_BENCH_PASSED' })).toEqual([]);
    expect(said(on, { cmd: 'echo {{nodes.bench.data.nope}}' })).toEqual(['warning template_data_key']);
    expect(said(on, { cmd: 'echo $WF_DATA_BENCH_NOPE' })).not.toEqual([]);
    expect(said(JSON_MODE, { cmd: 'echo $WF_DATA_BENCH_ANY' })).toEqual([]); // nothing declared: any key
    expect(said({}, { cmd: 'echo {{nodes.bench.data.x}}' })).toEqual(['warning template_data_key']); // files from before still run
    expect(validateWorkflow(wf({}, ['ok'], { cmd: 'echo {{nodes.bench.data.x}}' })).diagnostics[0]!.message).toMatch(/"bench" reports no data: that takes result_mode: "json"/);
    const texts = referencesFor(WorkflowSchema.parse(wf(on)), 'after').map((r) => r.text);
    expect(texts).toEqual(expect.arrayContaining(['$WF_DATA_BENCH_LATENCY_MS', '{{nodes.bench.data.latency_ms}}', '$WF_DATA_BENCH_BEST']));
    expect(texts).not.toContain('$WF_RESULT_FILE');
    expect(referencesFor(WorkflowSchema.parse(wf({})), 'after').map((r) => r.text).join()).not.toMatch(/data|DATA/);
  });

  it('two steps whose data would get one name', () => {
    const raw = wf({ ...JSON_MODE, data_schema: { b_c: { type: 'string' } } });
    raw.nodes[2] = { id: 'bench_b', type: 'shell', cmd: 'true', ...JSON_MODE, data_schema: { c: { type: 'string' } } };
    raw.edges[1].to = 'bench_b';
    raw.edges[2].from = 'bench_b.ok';
    expect(codes(raw, 'warning')).toContain('data_env_collision');
    raw.nodes.splice(3, 0, { id: 'use', type: 'shell', cmd: 'echo $WF_DATA_BENCH_B_C' });
    raw.edges[2] = { from: 'bench_b.ok', to: 'use' };
    raw.edges.push({ from: 'use.ok', to: 'done' });
    expect(codes(raw)).toEqual(['data_env_collision']);
  });

  it('what a verdict requires is known too, of an agent and of a command, and may clash with a declared field', () => {
    // `a` names no fields, but needs `b_c`; `a_b` declares `c`: both are $WF_DATA_A_B_C.
    const two = (a: Raw, use: string) => ({
      version: 1,
      name: 'w',
      agents: { x: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', ...a, verdicts: { ready: { requires_data: ['b_c', 'only'] } } },
        { id: 'a_b', type: 'shell', cmd: 'true', ...JSON_MODE, data_schema: { c: { type: 'string' } } },
        { id: 'use', type: 'shell', cmd: use },
        { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ready', to: 'a_b' }, { from: 'a_b.ok', to: 'use' }, { from: 'use.ok', to: 'done' }],
    });
    for (const a of [{ type: 'agent', agent: 'x', prompt: 'P' }, { type: 'shell', cmd: 'true', ...JSON_MODE }]) {
      expect(codes(two(a, 'echo $WF_DATA_A_B_C')), a.type).toEqual(['data_env_collision']);
      expect(codes(two(a, 'true')), a.type).toEqual([]);
      expect(codes(two(a, 'true'), 'warning'), a.type).toEqual(['data_env_collision']);
      expect(codes(two(a, 'echo $WF_DATA_A_ONLY $WF_DATA_A_ANY')), a.type).toEqual([]); // it may report any other key
      const texts = referencesFor(WorkflowSchema.parse(two(a, 'true')), 'use').map((r) => r.text);
      expect(texts, a.type).toEqual(expect.arrayContaining(['{{nodes.a.data.b_c}}', '{{nodes.a_b.data.c}}', '$WF_DATA_A_ONLY']));
      expect(texts, a.type).not.toContain('$WF_DATA_A_B_C');
    }
  });

  it('`$WF_RESULT_FILE` in the command that writes it, and nowhere else', () => {
    expect(said({ ...JSON_MODE, cmd: 'echo x > "$WF_RESULT_FILE"' }, {})).toEqual([]);
    expect(said({ cmd: 'echo x > "$WF_RESULT_FILE"' }, {})).toEqual(['warning result_file_unset']);
    const own = (o: Raw) => referencesFor(WorkflowSchema.parse(wf(o)), 'bench').map((r) => r.text);
    expect(own(JSON_MODE)).toContain('$WF_RESULT_FILE');
    expect(own({})).not.toContain('$WF_RESULT_FILE');
  });
});

const spec = { verdicts: shellSpec({ pass: {}, regress: { requires_data: ['latency_ms'] }, saved: { requires_files: ['out.csv'] } }), data_schema: DATA as never };
function shellSpec(v: Raw) {
  return Object.fromEntries(Object.entries(v).map(([k, s]) => [k, { exclusive: false, requires_data: [], requires_files: [], ...s }]));
}
const read = (v: unknown, o: Partial<typeof spec> = {}) => parseShellResult({ ...spec, ...o }, typeof v === 'string' ? v : JSON.stringify(v), (f) => f === 'have.txt', ['bench', 'after']);
const problems = (v: unknown, o: Partial<typeof spec> = {}) => {
  const r = read(v, o);
  return r.ok ? [] : r.problems;
};

describe('what the file may say', () => {
  it('a verdict, data that is kept as text, and a summary', () => {
    expect(read({ verdict: 'pass', data: { latency_ms: 12.4, passed: true, note: 'a', best: 'after' }, summary: '  12 ms \n' })).toEqual({
      ok: true,
      verdict: 'pass',
      data: { latency_ms: '12.4', passed: 'true', note: 'a', best: 'after' },
      summary: '12 ms',
    });
    expect(read({ verdict: 'pass' })).toEqual({ ok: true, verdict: 'pass', data: {}, summary: null });
    expect(read({ verdict: 'pass', summary: ' ' })).toMatchObject({ summary: null });
    for (const [n, text] of [[0, '0'], [-1.5e-9, '-1.5e-9'], [1e21, '1e+21'], [3.0, '3']] as const) expect(read({ verdict: 'pass', data: { latency_ms: n } })).toMatchObject({ data: { latency_ms: text } });
  });

  it('without declared fields, any scalar under a usable name', () => {
    const free = { data_schema: undefined } as never;
    expect(read({ verdict: 'pass', data: { any: 'x', n: 1, b: false } }, free)).toMatchObject({ data: { any: 'x', n: '1', b: 'false' } });
    for (const bad of [null, [1], { a: 1 }]) expect(problems({ verdict: 'pass', data: { any: bad } }, free), JSON.stringify(bad)).toHaveLength(1);
    expect(problems({ verdict: 'pass', data: { 'A-b': 'x' } }, free)[0]).toMatch(/must match/);
  });

  it('anything else is refused, and says why', () => {
    const cases: [unknown, RegExp][] = [
      ['', /is empty/],
      ['{"verdict":', /not valid JSON/],
      ['{"verdict": "pass", "data": {"latency_ms": NaN}}', /not valid JSON/],
      ['{"verdict": "pass", "data": {"latency_ms": 1e999}}', /finite number/],
      ['{"verdict":"pass"} {}', /not valid JSON/],
      ['[]', /one JSON object .* not an array/],
      ['null', /not null/],
      ['"pass"', /not a string/],
      [{}, /needs a "verdict"/],
      [{ verdict: 1 }, /needs a "verdict"/],
      [{ verdict: ['pass'] }, /needs a "verdict"/],
      [{ verdict: 'fail' }, /unknown verdict "fail" \(declared: pass, regress, saved\)/],
      [{ verdict: 'constructor' }, /unknown verdict/],
      [{ verdict: 'pass', status: 'ok' }, /unknown key "status"/],
      ['{"verdict":"pass","__proto__":{}}', /unknown key "__proto__"/],
      [{ verdict: 'pass', summary: 1 }, /"summary" must be a string/],
      [{ verdict: 'pass', summary: null }, /"summary" must be a string, not null/],
      [{ verdict: 'pass', data: [] }, /"data" must be an object, not an array/],
      [{ verdict: 'pass', data: null }, /"data" must be an object, not null/],
      [{ verdict: 'pass', data: { nope: 'x' } }, /unknown data key "nope"/],
      ['{"verdict":"pass","data":{"__proto__":"x"}}', /__proto__/],
      [{ verdict: 'pass', data: { latency_ms: '12' } }, /data.latency_ms must be a finite number, not "12"/],
      [{ verdict: 'pass', data: { latency_ms: null } }, /not null/],
      [{ verdict: 'pass', data: { passed: 'true' } }, /true or false/],
      [{ verdict: 'pass', data: { passed: 1 } }, /true or false, not 1/],
      [{ verdict: 'pass', data: { note: 'c' } }, /must be one of: a, b/],
      [{ verdict: 'pass', data: { note: { a: 1 } } }, /a string, not an object/],
      [{ verdict: 'pass', data: { best: 'nobody' } }, /must name one of: bench, after/],
      [{ verdict: 'regress' }, /requires data.latency_ms/],
      [{ verdict: 'saved' }, /requires the file out.csv/],
    ];
    for (const [v, why] of cases) expect(problems(v).join('; '), JSON.stringify(v)).toMatch(why);
    expect(problems({ verdict: 'x', summary: 1, more: 1 })).toHaveLength(3); // all at once
    expect(problems({ verdict: 'pass', data: { note: 'a\0' } })).not.toEqual([]);
  });
});

describe('the same types from an agent', () => {
  it('arrive as text and are checked as what they stand for', () => {
    const input = InputJsonSchema.shape.data_schema.parse({ n: { type: 'number' }, b: { type: 'boolean' }, s: { type: 'string' } });
    const check = (data: Record<string, string>) => checkDoneRequest({ verdicts: { done: { exclusive: false, requires_data: [], requires_files: [] } }, data_schema: input, requires_files: [] } as never, { verdicts: ['done'], data }, () => true, []);
    expect(check({ n: '-12.5e3', b: 'false', s: '' })).toEqual([]);
    for (const n of ['', 'NaN', 'Infinity', '0x10', ' 1', '1,5', '1e999', '.5']) expect(check({ n }), n).toEqual([expect.stringContaining('must be a number')]);
    for (const b of ['yes', 'True', '1', '']) expect(check({ b }), b).toEqual([expect.stringContaining('must be true or false')]);
  });
});

describe('the file itself', () => {
  let tmp = '';
  let seq = 0;
  beforeAll(() => void (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-result-')))));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const GOOD = JSON.stringify({ verdict: 'ok' });
  const at = (prep: (file: string, dir: string) => void, o: Raw = {}) => {
    const dir = path.join(tmp, `iter-${++seq}`);
    fs.mkdirSync(dir);
    prep(path.join(dir, 'shell-result.json'), dir);
    const r = readShellResult(shellOf({ ...JSON_MODE, ...o }), dir, ['bench']);
    return r.ok ? r.verdict : r.problems.join('; ');
  };

  it('is read when it is a file in the folder of the step, also through a link', () => {
    expect(at((f) => fs.writeFileSync(f, GOOD))).toBe('ok');
    expect(at((f, d) => (fs.writeFileSync(path.join(d, 'r'), GOOD), fs.symlinkSync('r', f)))).toBe('ok');
  });

  it('is refused when it is anything else, without waiting for it', () => {
    const out = path.join(tmp, 'outside.json');
    fs.writeFileSync(out, GOOD);
    expect(at(() => {})).toBe('was not written');
    expect(at((f) => fs.symlinkSync('gone', f))).toBe('was not written');
    expect(at((f) => fs.symlinkSync(out, f))).toMatch(/leads out of the folder/);
    expect(at((f) => fs.symlinkSync('/dev/zero', f))).toMatch(/leads out of the folder/);
    expect(at((f) => fs.symlinkSync(path.basename(f), f))).toMatch(/cannot be read \(ELOOP\)/);
    expect(at((f) => fs.mkdirSync(f))).toBe('is not a regular file');
    expect(at((f) => void execFileSync('mkfifo', [f]))).toBe('is not a regular file');
    expect(at((f) => fs.writeFileSync(f, Buffer.from([0x22, 0xff, 0x22])))).toBe('is not UTF-8 text');
    if (process.getuid?.() !== 0) expect(at((f) => fs.writeFileSync(f, GOOD, { mode: 0 }))).toMatch(/cannot be read \(EACCES\)/);
  });

  it('is another one than that of `rex-wf done`, and its variable stays with the command it was given to', () => {
    expect(ITER_FILES.shellResult).toBe('shell-result.json');
    expect(ITER_FILES.shellResult).not.toBe(ITER_FILES.result);
    // A daemon that a command starts passes its own environment on to every later one.
    expect(daemonEnv({ WF_RESULT_FILE: '/x', WF_DATA_BENCH_MS: '1', KEPT: '1' })).toEqual({ KEPT: '1' });
  });

  it('has a size it may not pass', () => {
    const sized = (n: number) => GOOD.padEnd(n, ' ');
    expect(at((f) => fs.writeFileSync(f, sized(MAX_SHELL_RESULT_BYTES)))).toBe('ok');
    expect(at((f) => fs.writeFileSync(f, sized(MAX_SHELL_RESULT_BYTES + 1)))).toBe('is larger than 256 KiB');
  });

  it('files that a verdict requires are files in that folder too', () => {
    const o = { verdicts: { ok: { requires_files: ['out.csv'] } } };
    const need = (prep: (f: string) => void) => at((f, d) => (fs.writeFileSync(f, GOOD), prep(path.join(d, 'out.csv'))), o);
    expect(need((f) => fs.writeFileSync(f, ''))).toBe('ok');
    for (const prep of [() => {}, (f: string) => fs.mkdirSync(f), (f: string) => fs.symlinkSync('/etc/hosts', f)]) expect(need(prep)).toMatch(/requires the file out.csv/);
  });
});
