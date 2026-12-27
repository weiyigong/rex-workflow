/**
 * Phase 4a: what a shell step is allowed to say (`cmd` or `argv`, `cwd`, `subdir`, `env`), which script
 * files it names, and that `argv` reaches its program byte for byte with its exit status on disk.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ShellSpec, groupAlive, killGroup, readShellExit, readShellPid, shellToken, startShell, voidShell } from '../../src/engine/shellRunner.ts';
import { gitNeeds } from '../../src/schema/gitNeeds.ts';
import { Graph } from '../../src/schema/graph.ts';
import { referencesFor } from '../../src/schema/references.ts';
import { type ShellCommand, argvOf, commandText, isScriptCall, plainWords, scriptArgv, runsNothing, scriptCall, scriptRefs, testCmdParam, testCommand } from '../../src/schema/shell.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { type Workflow, WorkflowSchema } from '../../src/schema/workflow.ts';

let tmp = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-shell-')));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const agent = (id: string, o: object = {}) => ({ id, type: 'agent', agent: 'claude', prompt: 'P', ...o });
/** start → a → b (reuses a) → sh → done, with other agents beside them. */
const flow = (sh: object, more: object[] = []) => ({
  version: 1,
  name: 'f',
  params: { test_cmd: 'true', dir: 'x' },
  nodes: [{ id: 'start', type: 'start' }, agent('a'), agent('b', { session: 'reuse:a' }), { id: 'sh', type: 'shell', ...sh }, { id: 'done', type: 'end' }, ...more],
  edges: [
    { from: 'start.out', to: 'a' },
    { from: 'a.done', to: 'b' },
    { from: 'b.done', to: 'sh' },
    { from: 'sh.ok', to: 'done' },
    ...more.map((n) => ({ from: 'start.out', to: (n as { id: string }).id })),
  ],
});
const found = (sh: object, more?: object[]) => validateWorkflow(flow(sh, more)).diagnostics.filter((d) => ['sh', 'nodes.3'].some((x) => d.at === x || d.at?.startsWith(`${x}.`)) && d.code !== 'unconnected_port');
const errors = (sh: object, more?: object[]) => found(sh, more).filter((d) => d.level === 'error');
const codes = (sh: object, more?: object[]) => found(sh, more).map((d) => d.code);

describe('a shell step has either cmd or argv', () => {
  it('one of them, never both, never neither', () => {
    expect(errors({ cmd: 'true' })).toEqual([]);
    expect(errors({ argv: ['true'] })).toEqual([]);
    expect(errors({ cmd: 'true', argv: ['true'] })[0]).toMatchObject({ at: 'nodes.3.argv', message: expect.stringMatching(/not both/) });
    expect(errors({})[0]).toMatchObject({ at: 'nodes.3.cmd', message: expect.stringMatching(/needs cmd .* or argv/) });
    expect(errors({ argv: [] })).toHaveLength(1);
    expect(errors({ argv: [''] })[0]!.at).toBe('nodes.3.argv.0');
    expect(errors({ argv: ['  ', 'x'] })[0]!.at).toBe('nodes.3.argv.0');
    expect(errors({ argv: ['-x'] })[0]!.message).toMatch(/cannot start with "-"/);
    expect(errors({ argv: ['true', '', ' ', '\n'] })).toEqual([]);
    expect(errors({ argv: ['true', 1] })).toHaveLength(1);
    expect(errors({ argv: ['true', 'a\0b'] })[0]!.message).toMatch(/NUL/);
  });

  it('templates are checked in every element of argv and every value of env', () => {
    expect(errors({ argv: ['echo', '{{nodes.a.path}}', '{{params.dir}}'], env: { OUT: '{{nodes.b.path}}' } })).toEqual([]);
    expect(errors({ argv: ['echo', 'ok', '{{nodes.nope.path}}'] })[0]!.at).toBe('sh.argv.2');
    expect(errors({ argv: ['echo', '{{params.nope}}'] })[0]!.at).toBe('sh.argv.1');
    expect(errors({ cmd: 'x', env: { A: '{{oops}}' } })[0]!.at).toBe('sh.env.A');
  });

  it('$WF_ names mean something only to a shell: there they are checked, elsewhere they are pointed out', () => {
    expect(errors({ argv: ['sh', '-c', 'cat "$WF_REF_A"'] })).toEqual([]);
    expect(errors({ argv: ['bash', '-euo', 'pipefail', '-c', 'cat "$WF_REF_GONE"'] })[0]).toMatchObject({ code: 'shell_ref_unknown', message: expect.stringMatching(/^argv uses \$WF_REF_GONE/) });
    expect(codes({ argv: ['echo', '$WF_REF_GONE'] })).toEqual(['argv_no_shell']);
    expect(codes({ cmd: 'x', env: { P: '$HOME/bin' } })).toEqual(['env_no_shell']);
    expect(codes({ argv: ['npm test'] })).toEqual(['argv_program_spaces']);
    expect(codes({ argv: ['{{params.test_cmd}}'] })).toEqual(['argv_one_param']);
  });

  it('`rex-wf ref <step>` as argv names a step too', () => {
    for (const ok of [['rex-wf', 'ref', 'a'], ['env', 'A=b', '/x/rex-wf', 'branch', '--run', '{{run.id}}', 'a'], ['rex-wf', 'refs', 'gone', '--run', 'other'], ['rex-wf', 'ref', '--run=other', 'gone'], ['echo', 'rex-wf', 'ref', 'gone'], ['rex-wf', 'status', 'gone'], ['rex-wf', 'ref', '{{params.dir}}']])
      expect(errors({ argv: ok }), ok.join(' ')).toEqual([]);
    for (const bad of [['rex-wf', 'ref', 'gone'], ['nohup', 'rex-wf', 'refs', '--', 'gone'], ['rex-wf', 'branch', '--run={{run.id}}', 'gone'], ['rex-wf', 'ref', 'gone', '--run', '{{ run.id }}']])
      expect(errors({ argv: bad })[0], bad.join(' ')).toMatchObject({ code: 'shell_ref_unknown', message: expect.stringMatching(/^argv uses rex-wf (ref|refs|branch) gone,/) });
  });

  it('variables offered for argv and env are templates only', () => {
    const wf = WorkflowSchema.parse(flow({ cmd: 'x' }));
    const texts = (f?: string) => referencesFor(wf, 'sh', f).map((r) => r.text);
    expect(texts()).toEqual(expect.arrayContaining(['{{nodes.a.path}}', '{{run.repo}}', '$WF_REF_A']));
    expect(texts('args')).toContain('{{nodes.a.path}}');
    expect(texts('args').some((t) => t.startsWith('$'))).toBe(false);
    const argv = WorkflowSchema.parse(flow({ argv: ['x'] }));
    expect(referencesFor(argv, 'sh').some((r) => r.text === '$WF_REF_A')).toBe(true);
  });
});

describe('where it runs', () => {
  const others = [
    agent('scratchy', { workspace: 'scratch' }),
    agent('merged', { workspace: 'integration' }),
    agent('mine', { workspace: 'shared' }),
    agent('pane', { target: 'attach' }),
    { id: 'gate', type: 'gate' },
  ];
  it('worktree:<node> needs an agent that has one', () => {
    expect(codes({ cmd: 'x', cwd: 'worktree:a' }, others)).toEqual([]);
    expect(codes({ cmd: 'x', cwd: 'worktree:b' }, others)).toEqual([]); // b works in a's
    expect(codes({ cmd: 'x', cwd: 'worktree:nope' }, others)).toEqual(['cwd_unknown_node']);
    expect(codes({ cmd: 'x', cwd: 'worktree:gate' }, others)).toEqual(['cwd_not_agent']);
    for (const id of ['scratchy', 'merged', 'mine', 'pane']) expect(codes({ cmd: 'x', cwd: `worktree:${id}` }, others), id).toEqual(['cwd_no_worktree']);
    expect(codes({ cmd: 'x', cwd: 'worktree:c' }, [agent('c')])).toEqual(['cwd_not_after']);
    for (const bad of ['worktree:', 'worktree:A', 'worktree:a/b', '/tmp', 'scratch']) expect(errors({ cmd: 'x', cwd: bad })[0]!.at, bad).toBe('nodes.3.cwd');
  });

  it('a worktree that is only made after the step is an error: neither could ever run', () => {
    const wf = (edges: [string, string][]) => validateWorkflow({ version: 1, name: 'f', nodes: [{ id: 'start', type: 'start' }, agent('a'), agent('b', { session: 'reuse:a' }), { id: 's', type: 'shell', cmd: 'x', cwd: 'worktree:b' }, { id: 'j', type: 'join' }, { id: 'done', type: 'end' }], edges: edges.map(([from, to]) => ({ from, to })) })
      .diagnostics.filter((d) => d.code.startsWith('cwd_')).map((d) => `${d.level}:${d.code}`);
    expect(wf([['start.out', 's'], ['s.ok', 'a'], ['s.fail', 'done'], ['a.done', 'b'], ['b.done', 'done']])).toEqual(['error:cwd_never']);
    expect(wf([['start.out', 's'], ['start.out', 'a'], ['a.done', 'b'], ['s.ok', 'j'], ['b.done', 'j'], ['j.out', 'done']])).toEqual(['warning:cwd_not_after']);
    expect(wf([['start.out', 'a'], ['a.done', 'b'], ['b.done', 's'], ['s.ok', 'done']])).toEqual([]);
  });

  it('a chain of reused sessions has one owner, however long; one in a circle ends', () => {
    const chain = (n: number, last?: string) => ({ nodes: Array.from({ length: n }, (_, i) => agent(`n${i}`, i ? { session: `reuse:n${i - 1}` } : last ? { session: `reuse:${last}` } : {})), edges: [] }) as unknown as Workflow;
    const g = new Graph(chain(100));
    expect([g.sessionRoot('n99'), g.worktreeOwner('n99')]).toEqual(['n0', 'n0']);
    expect(new Graph(chain(3, 'n2')).sessionRoot('n2')).toBe('n0');
    expect(new Graph(chain(3, 'gone')).sessionRoot('n2')).toBe('n0');
  });

  it('a reuse of a step without a worktree has none either', () => {
    const wf = flow({ cmd: 'x', cwd: 'worktree:b' });
    (wf.nodes[1] as Record<string, unknown>).workspace = 'scratch';
    expect(validateWorkflow(wf).diagnostics.map((d) => d.code)).toContain('cwd_no_worktree');
  });

  it('test and land stay where they were', () => {
    for (const cwd of ['repo', 'run', 'iteration', 'worktree:a']) expect(codes({ cmd: 'x', role: 'test', cwd }), cwd).toContain('test_cwd');
    for (const cwd of ['integration', 'run', 'iteration', 'worktree:a']) expect(codes({ cmd: 'x', role: 'land', cwd }), cwd).toContain('land_cwd');
    expect(codes({ argv: ['make'], role: 'test', cwd: 'integration', subdir: 'pkg' })).not.toContain('test_cwd');
    expect(codes({ cmd: 'x', role: 'land', subdir: 'pkg' })).toContain('land_subdir');
  });

  it('subdir is a relative path that stays inside', () => {
    for (const ok of ['pkg', 'pkg/a..b', './pkg', '..hidden']) expect(errors({ cmd: 'x', subdir: ok }), ok).toEqual([]);
    for (const bad of ['/etc', '..', 'a/../b', 'a/..', '']) expect(errors({ cmd: 'x', subdir: bad })[0]?.at, bad).toBe('nodes.3.subdir');
  });

  it('env names are POSIX names, and never the engine’s', () => {
    expect(errors({ cmd: 'x', env: { A_1: '', _b: ' x ', PATH: '/bin' } })).toEqual([]);
    for (const bad of ['1A', 'A-B', '', 'A B', 'WF_RUN', 'REX_WF_NODE', 'REX_WF_SHELL_CMD', 'REX_WF_SHELL_EXIT']) expect(errors({ cmd: 'x', env: { [bad]: 'v' } })[0]?.message, bad).toMatch(/environment variable name|reserved/);
  });

  it('only a worktree or the merged results need Git', () => {
    const plain = (cwd: string) => gitNeeds(WorkflowSchema.parse({ version: 1, name: 'p', nodes: [{ id: 'start', type: 'start' }, agent('a', { target: 'attach' }), { id: 'sh', type: 'shell', cmd: 'x', cwd }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'sh' }, { from: 'sh.ok', to: 'done' }] })).map((n) => n.why);
    for (const cwd of ['repo', 'run', 'iteration']) expect(plain(cwd), cwd).toEqual([]);
    expect(plain('worktree:a')).toEqual(["runs in a's worktree"]);
    expect(plain('integration')).toHaveLength(1);
  });
});

describe('test commands', () => {
  it('a param that is the whole command, and a command that tests nothing, in either form', () => {
    expect(testCmdParam('  {{params.test_cmd}} ')).toBe('test_cmd');
    expect(testCmdParam({ argv: ['{{params.test_cmd}}'] })).toBe('test_cmd');
    expect(testCmdParam({ argv: ['sh', '-c', '{{params.test_cmd}}'] })).toBe('test_cmd');
    expect(testCmdParam({ argv: ['make', '{{params.suite}}'] })).toBeNull();
    const noop = (n: ShellCommand, params = {}) => testCommand(n, params)?.noop;
    expect(noop({ argv: ['true'] })).toBe(true);
    expect(noop({ argv: ['{{params.t}}'] }, { t: '' })).toBe(true);
    expect(noop({ argv: ['{{params.t}}'] })).toBe(true); // renders (none)
    expect(noop({ argv: ['bash', '-lc', '{{params.t}}'] }, { t: 'true' })).toBe(true);
    expect(noop({ argv: ['sh', '-c', '{{params.t}}'] }, { t: 'npm test' })).toBe(false);
    expect(noop({ argv: ['echo', 'true'] })).toBe(false);
    expect(noop({ cmd: 'true' })).toBe(true);
    expect(testCommand({ argv: ['{{nodes.a.path}}'] }, {})).toBeNull(); // only a run can tell
    expect(testCommand({ argv: ['make', 'a b', ''] }, {})).toEqual({ text: "make 'a b' ''", noop: false });
  });

  it('what else is passed along, and what starts it, does not hide that it does nothing', () => {
    const noop = (n: ShellCommand, params = { t: 'true' }) => testCommand(n, params)?.noop;
    for (const argv of [['sh', '-c', '{{params.t}}', '_', '{{run.input}}'], ['true', '{{run.input}}'], ['env', 'true'], ['env', 'A={{run.input}}', 'nice', '-n', '5', '/usr/bin/true'], ['timeout', '60', 'sh', '-c', ': # later'], ['sh', '-c', 'env true x'], ['bash', '-c', "sh -c 'true'"]])
      expect(noop({ argv }), argv.join(' ')).toBe(true);
    for (const cmd of ['env true', 'true "$HOME"', 'sh -c true']) expect(noop({ cmd }), cmd).toBe(true);
    // Only a run can tell; or something is done after all.
    for (const argv of [['{{run.input}}', 'true'], ['sh', '-c', '{{run.input}}'], ['sh', '-c', 'true {{run.input}}'], ['env', '-S', 'true', '{{run.input}}']]) expect(testCommand({ argv }, {}), argv.join(' ')).toBeNull();
    for (const argv of [['env', 'npm', 'test'], ['sh', '-c', 'true && npm test'], ['sh', '-c', 'true $(npm test)'], ['sh', '-c', 'true `x`'], ['sh', 'true']]) expect(noop({ argv }), argv.join(' ')).toBe(false);
    expect(runsNothing({ argv: ['sh', '-c', 'true', '_', 'x'] })).toBe(true);
    expect(runsNothing({ cmd: 'true with the task' })).toBe(true);
    // A value that is not there makes it fail; that is not "no test command".
    for (const n of [{ cmd: '(none)' }, { argv: ['(none)'] }, { argv: ['sh', '-c', '(none)'] }, { cmd: 'npm test' }]) expect(runsNothing(n), JSON.stringify(n)).toBe(false);
  });
});

describe('which script files a step names', () => {
  const refs = (n: ShellCommand, params: Record<string, string> = {}) => scriptRefs(n, params).map((r) => `${r.in ? `${r.in}:` : ''}${r.path}${r.maybe ? '?' : ''}${r.direct ? '!' : ''}`);
  it.each<[string[], string[]]>([
    [['./scripts/run.sh', 'a'], ['./scripts/run.sh!']],
    [['python3', 'scripts/bench.py', '--x', 'y.py'], ['scripts/bench.py']],
    [['python3', '-u', 'scripts/bench.py'], ['scripts/bench.py']],
    [['python3', '-W', 'ignore', '-Xdev', 'b.py'], ['b.py']],
    [['python3', '-c', 'print(1)', 'x.py'], []],
    [['python3', '-m', 'tools.bench', 'x'], ['tools/bench.py?', 'tools/bench/__main__.py?']],
    [['env', 'node', 'tools/eval.mjs'], ['tools/eval.mjs']],
    [['/usr/bin/env', '-i', 'A=b', '-u', 'X', 'node', '--require', './setup.cjs', 'e.mjs'], ['./setup.cjs?', 'e.mjs']],
    [['node', '-e', '1', 'x.js'], []],
    [['node', 'server'], ['server?', 'server.js?', 'server/index.js?']],
    [['bash', 'scripts/check.sh'], ['scripts/check.sh']],
    [['bash', '-euo', 'pipefail', 'scripts/check.sh'], ['scripts/check.sh']],
    [['bash', '-c', 'cd tools && ./a.sh; python3 b.py'], ['tools/./a.sh!', 'tools/b.py']],
    [['timeout', '-k', '5', '60', 'nice', '-n', '5', 'bash', 'x.sh'], ['x.sh']],
    [['uv', 'run', '--with', 'numpy', 'python', 'x.py'], ['x.py']],
    [['npm', 'test'], []],
    [['git', 'status', './x'], []],
    [['bash', '~/x.sh'], ['~/x.sh']], // no shell reads it: a folder named ~
    [['bash', '{{run.repo}}/scripts/x.sh'], ['repo:scripts/x.sh']],
    [['bash', '{{nodes.a.dir}}/x.sh'], []],
    [['{{params.s}}'], ['./p.sh!']],
    [['sh', '-c', 'bash scripts/x.sh "{{run.input}}"; ./{{nodes.a.path}}; ./y.sh'], ['scripts/x.sh', './y.sh!']],
    [['sh', '-c', "bash '{{run.repo}}/scripts/x.sh' $1", '_', '{{run.input}}'], ['repo:scripts/x.sh']],
    [['env', 'A={{run.input}}', 'bash', 'x.sh'], ['x.sh']],
    [['sh', '{{run.input}}', '-c', './x.sh'], []],
    [['bash', 'pre{{run.repo}}/x.sh'], []],
  ])('argv %j', (argv, want) => expect(refs({ argv }, { s: './p.sh' })).toEqual(want));

  it.each<[string, string[]]>([
    ['./scripts/run.sh --fast', ['./scripts/run.sh!']],
    ['set -eu\n# ./no.sh\nA=1 bash "scripts/a b.sh" > ./log.txt 2>&1 && ./c.sh | node d.mjs', ['scripts/a b.sh', './c.sh!', 'd.mjs']],
    ['if ./check.sh; then . lib/env.sh; fi', ['./check.sh!', 'lib/env.sh']],
    ['(cd sub && ./a.sh); ./b.sh', ['sub/./a.sh!', './b.sh!']],
    ['cd "$DIR" && ./a.sh; /opt/x.sh', ['/opt/x.sh!']],
    ['"$REX_WF_RUN_REPO/scripts/a.sh" && ${REX_WF_RUN_REPO}/b.sh; {{run.repo}}/c.sh; ~/d.sh; "~/e.sh"', ['repo:scripts/a.sh!', 'repo:b.sh!', 'repo:c.sh!', 'home:d.sh!', '~/e.sh!']],
    ['bash $SCRIPT; ./$(name).sh; `./x.sh`; bash {{nodes.a.path}}; bash {{params.s}}', ['./p.sh']],
    ['cat <<EOF\n./x.sh\nEOF', []],
    ['./*.sh; echo ./x.sh; npm test', []],
    ['./a.sh; ./a.sh', ['./a.sh!']],
    [`bash '{{run.repo}}/x.sh'; bash "{{run.repo}}/y z.sh"; bash '{{run.input}}.sh'; A=$(date) ./b.sh`, ['repo:x.sh', 'repo:y z.sh', './b.sh!']],
  ])('cmd %j', (cmd, want) => expect(refs({ cmd }, { s: './p.sh' })).toEqual(want));

  it('a script with what runs it, there and back', () => {
    for (const c of [{ via: '', script: './a.sh', args: ['x', ''] }, { via: 'python3', script: 'a.py', args: [] }, { via: 'bash', script: 'x/y', args: ['-c'] }]) {
      expect(scriptCall(scriptArgv(c))).toEqual(c);
      expect(isScriptCall(scriptArgv(c))).toBe(true);
    }
    expect(scriptArgv({ via: '', script: 'run.sh', args: [] })).toEqual(['./run.sh']); // not one on PATH
    for (const argv of [['python3', '-u', 'a.py'], ['npm', 'test'], ['bash', '-c', 'x'], ['/usr/bin/make', 'x'], ['env', 'node', 'a.mjs'], ['node', 'server'], ['']]) expect(isScriptCall(argv), argv.join(' ')).toBe(false);
  });

  it('a plain command line is the same argv; one that needs a shell is not', () => {
    expect(plainWords('npm run "a b" \'$x\' ""')).toEqual(['npm', 'run', 'a b', '$x', '']);
    expect(plainWords(' a b\\  \n')).toEqual(['a', 'b ']);
    expect(plainWords('a "~" x~ \\~')).toEqual(['a', '~', 'x~', '~']);
    expect(plainWords('find . -exec ls {} +')).toEqual(['find', '.', '-exec', 'ls', '{}', '+']);
    for (const c of ['a && b', 'a | b', 'a > b', 'A=1 b', 'echo $X', 'ls *.ts', 'a\nb', 'cd x', 'a {{params.x}}.txt', '{{params.x}}', 'bash x.sh {{nodes.a.path}}', 'make {{params.flags}}', 'cat ~/x', 'cat ~', 'cat ~bob/x', 'ls {a,b}', 'ls x{,y}', 'a \\', 'a \\\n', '  ', '', "a 'b", 'a & b', '`x`']) expect(plainWords(c), c).toBeNull();
    for (const argv of [['a', "it's", '', '$x `y`', 'p\nq'], ['npm', 'test']]) if (!argv.some((a) => a.includes('\n'))) expect(plainWords(commandText({ argv }))).toEqual(argv);
    expect(argvOf({ cmd: 'x' })).toBeNull();
  });
});

describe('running it', () => {
  let n = 0;
  const run = async (o: { cmd: string } | { argv: string[] }, env: Record<string, string> = {}, timeoutSec = 20) => {
    const iterDir = path.join(tmp, `i${++n}`);
    const cwd = path.join(tmp, `w${n}`);
    fs.mkdirSync(cwd);
    const h = startShell({ ...o, cwd, iterDir, env: { PATH: process.env.PATH!, ...env }, timeoutSec } as ShellSpec);
    const out = await h.done;
    return { ...out, pid: h.pid, cwd, exit: readShellExit(iterDir), log: fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8') };
  };
  const show = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--'];

  it('every argument arrives as it is', async () => {
    const args = ['a b', "it's", '"q"', '$(touch pwned)', '`touch pwned`', '; touch pwned', '&& touch pwned', '*', '', 'line1\nline2\n', 'FOO=bar', '-n', '\\', '$HOME', '~', 'é✓', ' ', '\t', '%s', '--', '{a,b}', '!!'];
    const r = await run({ argv: [process.execPath, ...show, ...args] });
    expect(JSON.parse(r.log)).toEqual(args);
    expect(r.exit).toEqual({ exitCode: 0, timedOut: false });
    expect(fs.readdirSync(r.cwd)).toEqual([]);
  });

  it('the program is never something of the wrapper’s shell, and the status is always recorded', async () => {
    const code = async (argv: string[], env?: Record<string, string>) => {
      const r = await run({ argv }, env);
      expect(r.exit?.exitCode, argv.join(' ')).toBe(r.exitCode);
      return r.exitCode;
    };
    expect(await code(['sh', '-c', 'exit 7'])).toBe(7);
    expect(await code(['exit', '5'])).toBe(127);
    expect(await code(['FOO=bar', 'true'])).toBe(127);
    expect(await code(['no-such-program-here'])).toBe(127);
    expect(await code(['-p'])).toBe(127);
    expect(await code(['', 'x'])).toBe(127);
    expect(await code(['/bin/sh', '-c', 'exit 3'], { PATH: '/nonexistent' })).toBe(3); // the wrapper needs mv
    const ev = await run({ argv: ['eval', 'echo EXPANDED'] });
    expect(ev.log).not.toMatch(/^EXPANDED/m);
    const file = path.join(tmp, 'plain.txt');
    fs.writeFileSync(file, 'x');
    expect(await code([file])).toBe(126);
  });

  it('cmd is still what sh -c reads, with its own PATH too', async () => {
    const r = await run({ cmd: 'x="a b"; printf "%s|" $x "$FOO"; exit 4' }, { FOO: 'f f' });
    expect(r).toMatchObject({ log: 'a|b|f f|', exit: { exitCode: 4 } });
    expect((await run({ cmd: 'exit 6' }, { PATH: '/nonexistent:/bin' })).exit?.exitCode).toBe(6);
  });

  it('no PATH of the step’s keeps the wrapper from its work, and the command gets that PATH', async () => {
    const bad = path.join(tmp, 'bad');
    fs.mkdirSync(bad);
    for (const p of ['mv', 'sh', 'printf', 'pwd']) fs.writeFileSync(path.join(bad, p), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    for (const PATH of ['/nonexistent', `${bad}:/usr/bin:/bin`]) {
      expect(await run({ cmd: 'echo "$PATH"; exit 6' }, { PATH }), PATH).toMatchObject({ log: `${PATH}\n`, exit: { exitCode: 6 } });
      expect(await run({ argv: ['/bin/sh', '-c', 'echo "$PATH"; exit 5'] }, { PATH }), PATH).toMatchObject({ log: `${PATH}\n`, exit: { exitCode: 5 } });
    }
  });

  it('every variable of the step arrives as it was given, also one named like the wrapper’s', async () => {
    const env = { rc: 'custom', _rex_wf_rc: 'mine', d: 'x' };
    const show = 'echo "$rc $_rex_wf_rc $d [$REX_WF_SHELL_ROOT]"; exit 3';
    for (const o of [{ cmd: show }, { argv: ['/bin/sh', '-c', show] }]) expect(await run(o, env)).toMatchObject({ log: 'custom mine x []\n', exit: { exitCode: 3 } });
    expect((await run({ argv: ['/bin/sh', '-c', 'exit 4'] }, { SHELLOPTS: 'errexit' })).exit?.exitCode).toBe(4);
  });

  it('a folder that is no longer inside the one it was to be in runs nothing', async () => {
    const base = path.join(tmp, 'base');
    for (const d of ['base/in', 'base-out']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
    fs.symlinkSync('../base-out', path.join(base, 'link'));
    const at = async (cwd: string) => {
      const iterDir = path.join(tmp, `within${++n}`);
      await startShell({ cmd: 'touch ran', cwd: path.join(base, cwd), within: base, iterDir, env: {}, timeoutSec: 5 }).done;
      return readShellExit(iterDir);
    };
    expect(await at('in')).toEqual({ exitCode: 0, timedOut: false });
    expect(await at('link')).toEqual({ exitCode: 126, timedOut: false, outside: true });
    expect(fs.readdirSync(path.join(tmp, 'base-out'))).toEqual([]);
  });

  it('it says who it is before anything runs, or, when that was ruled out first, runs nothing', async () => {
    const r = await run({ cmd: 'cat ../i*/shell.pid | grep "^$PPID "' });
    const iterDir = path.join(tmp, `i${n}`);
    expect(r.log).toBe(`${r.pid} ${shellToken(iterDir)}\n`);
    expect(readShellPid(iterDir)).toBe(r.pid);
    expect(voidShell(iterDir)).toBe(false);
    expect(shellToken(path.join(tmp, 'i1'))).not.toBe(shellToken(path.join(tmp, 'i10')));
    fs.copyFileSync(path.join(iterDir, 'shell.pid'), path.join(tmp, 'shell.pid'));
    expect(readShellPid(tmp)).toBeNull(); // another command's

    const late = path.join(tmp, 'late');
    const h = startShell({ cmd: 'touch ran', cwd: tmp, iterDir: late, env: {}, timeoutSec: 5 });
    const first = voidShell(late); // whoever is first, only one of the two holds
    await h.done;
    expect(fs.existsSync(path.join(tmp, 'ran'))).toBe(!first);
    expect(readShellPid(late)).toBe(first ? null : h.pid);
    expect(voidShell(late)).toBe(first);
  });

  it('the wrapper’s own variables are not the step’s to set', async () => {
    const other = path.join(tmp, 'elsewhere');
    const r = await run({ argv: ['/bin/sh', '-c', 'echo "[$REX_WF_SHELL_CMD]"'] }, { REX_WF_SHELL_EXIT: other, REX_WF_SHELL_CMD: 'touch pwned' });
    expect(r).toMatchObject({ log: '[]\n', exit: { exitCode: 0 } });
    expect(fs.existsSync(other)).toBe(false);
  });

  it('what cannot be started at all has failed, and says why', async () => {
    const r = await run({ argv: ['echo', 'a\0b'] });
    expect(r).toMatchObject({ exitCode: 127, exit: { exitCode: 127 }, log: expect.stringMatching(/failed to start/) });
    const iterDir = path.join(tmp, 'gone');
    const h = startShell({ argv: ['true'], cwd: path.join(tmp, 'no-such-folder'), iterDir, env: {}, timeoutSec: 5 });
    expect((await h.done).exitCode).toBe(127);
    expect(readShellExit(iterDir)?.exitCode).toBe(127);
    killGroup(-1); // must not reach anything
    expect(groupAlive(-1)).toBe(false);
  });

  it('a timeout ends the program and what it started, and is over only then', async () => {
    const r = await run({ argv: ['sh', '-c', 'sleep 60 & echo $!; wait'] }, {}, 1);
    expect(r).toMatchObject({ timedOut: true, exit: { timedOut: true } });
    expect(groupAlive(r.pid)).toBe(false);
    // One that goes on writing for as long as it can.
    const w = await run({ argv: ['sh', '-c', "trap '' TERM; while :; do echo x >> beat; sleep 0.05; done"] }, {}, 1);
    expect(w).toMatchObject({ timedOut: true, exit: { timedOut: true } });
    expect(groupAlive(w.pid)).toBe(false);
    const size = () => fs.statSync(path.join(w.cwd, 'beat')).size;
    const then = size();
    await new Promise((res) => setTimeout(res, 300));
    expect(size()).toBe(then);
  }, 20_000);

  it('the status is recorded when the engine that started it is gone', async () => {
    const iterDir = path.join(tmp, 'crash');
    const [ready, go] = [path.join(tmp, 'crash-ready'), path.join(tmp, 'crash-go')];
    const src = `import { startShell } from ${JSON.stringify(path.resolve('src/engine/shellRunner.ts'))};
startShell({ argv: ['sh', '-c', 'touch "$2"; until [ -e "$3" ]; do sleep 0.05; done; echo "$1"; exit 9', '_', 'late * $HOME', ${JSON.stringify(ready)}, ${JSON.stringify(go)}], cwd: ${JSON.stringify(tmp)}, iterDir: ${JSON.stringify(iterDir)}, env: { PATH: process.env.PATH }, timeoutSec: 30 });
process.exit(0);`;
    const f = path.join(tmp, 'starter.ts');
    fs.writeFileSync(f, src);
    expect(spawnSync(process.execPath, [f], { encoding: 'utf8' }).status).toBe(0);
    await expect.poll(() => fs.existsSync(ready), { timeout: 8000 }).toBe(true);
    expect(readShellExit(iterDir)).toBeNull();
    fs.writeFileSync(go, '');
    await expect.poll(() => readShellExit(iterDir), { timeout: 8000 }).toEqual({ exitCode: 9, timedOut: false });
    expect(fs.readFileSync(path.join(iterDir, 'shell.log'), 'utf8')).toBe('late * $HOME\n');
  });
});
