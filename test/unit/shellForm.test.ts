/**
 * Phases 4a and 4b in the editor: the form of a command. Its three ways to write one, that no argument is lost
 * between them, where it runs, its environment, references to steps that are renamed or deleted, and the
 * verdicts and data it may report.
 */
import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { FormView } from '../../src/canvas/formView.ts';
import { type RawWorkflow, WorkflowDoc } from '../../src/canvas/editor.ts';
import { type FormModel, type Item, NodeFormModel, type NodeFormOptions, argsText, envText, parseArgs, parseEnv } from '../../src/canvas/nodeFormModel.ts';
import { presetOf } from '../../src/canvas/presets.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { opts, savedFile } from './helpers/editorHarness.ts';

const agent = (id: string, o: object = {}) => ({ id, type: 'agent', agent: 'lead', prompt: 'P', ...o });
const wf = (sh: object) => ({
  version: 1,
  name: 'mine',
  params: { p: 'x' },
  agents: { lead: { provider: 'claude' } },
  nodes: [{ id: 'start', type: 'start' }, agent('code'), agent('more', { session: 'reuse:code' }), agent('look', { workspace: 'scratch' }), { id: 'sh', type: 'shell', ...sh }, { id: 'done', type: 'end' }, agent('late')],
  edges: [
    { from: 'start.out', to: 'code' },
    { from: 'code.done', to: 'more' },
    { from: 'more.done', to: 'look' },
    { from: 'look.done', to: 'sh' },
    { from: 'sh.ok', to: 'done' },
    { from: 'sh.fail', to: 'late' },
    { from: 'late.done', to: 'done' },
  ],
});
const load = (sh: object) => WorkflowDoc.load(savedFile(wf(sh)), { ...opts });
const form = (sh: object | WorkflowDoc, o: Partial<NodeFormOptions> = {}) => new NodeFormModel(sh instanceof WorkflowDoc ? sh : load(sh), 'sh', { natives: () => [], ...o });
const items = (m: FormModel): Item[] => m.rows().flatMap((r) => r.items);
const keys = (m: FormModel): string[] => items(m).flatMap((i) => ('key' in i ? [i.key] : []));
const val = (m: FormModel, key: string): unknown => (items(m).find((x) => 'key' in x && x.key === key) as { value?: unknown } | undefined)?.value;
const rowOf = (m: FormModel, key: string) => m.rows().find((r) => r.items.some((i) => 'key' in i && i.key === key))!;
const node = (m: NodeFormModel) => m.draft.node('sh')!;
const put = (m: NodeFormModel, key: string, text: string) => (m.type(key, text), m.settle());
const NASTY = ['a b', '', ' lead', 'trail ', '"quoted"', "it's", 'x\ny', '\t', '$HOME; rm', '{{nodes.code.path}}', '"', '\\', '--x=1', 'é'];

describe('arguments and variables as lines', () => {
  it('any list of arguments is the same after a round trip', () => {
    for (const a of [NASTY, [], [''], ['', ''], ['[]', '""', '"\\n"'], ['\r', '\0x'.slice(1)]]) expect(parseArgs(argsText(a)), JSON.stringify(a)).toEqual(a);
    expect(argsText(['--name', 'a b', '$X'])).toBe('--name\na b\n$X'); // as they are, where a line can show them
    expect(parseArgs('a\n\n  \n""\n"b c"\n"not json')).toEqual(['a', '', 'b c', '"not json']);
  });
  it('and so is any environment', () => {
    const env = { A: '', B: 'x=y', C: ' pad ', D: 'l1\nl2', E: '"q"', F: 'a b' };
    expect(parseEnv(envText(env))).toEqual(env);
    expect(envText({ A: '', B: 'x=y' })).toBe('A=\nB=x=y');
    expect(() => parseEnv('A')).toThrow('NAME=value');
    expect(() => parseEnv('A=1\nA=2')).toThrow('twice');
    expect(() => parseEnv('1A=2')).toThrow('environment variable name');
    expect(() => parseEnv('WF_REF_X=2')).toThrow('reserved');
  });
});

describe('how a command is written', () => {
  it('opens as what the step has, and saving without a change changes nothing', () => {
    const cases: [object, string, string][] = [
      [{ cmd: 'a && b' }, 'inline', 'cmd'],
      [{ argv: ['./scripts/run.sh', ...NASTY] }, 'script', 'script'],
      [{ argv: ['python3', 'scripts/b.py', '-u'] }, 'script', 'script'],
      [{ argv: ['python3.12', 'b.py'] }, 'script', 'script'],
      [{ argv: ['python3', '-u', 'scripts/b.py'] }, 'args', 'prog'],
      [{ argv: ['npm', 'test', ...NASTY] }, 'args', 'prog'],
      [{ argv: ['env', 'node', 'x.mjs'] }, 'args', 'prog'],
      [{ argv: ['bash', '-c', 'x\ny'] }, 'args', 'prog'],
    ];
    for (const [sh, mode, start] of cases) {
      const doc = load(sh);
      const before = doc.text();
      const m = form(doc);
      expect([m.runMode, m.start, val(m, 'how')], JSON.stringify(sh)).toEqual([mode, start, mode]);
      expect(keys(m)).toContain(start);
      expect(m.dirty).toBe(false);
      // Every text typed as it stands is the same step.
      for (const k of ['cmd', 'script', 'prog', 'args']) if (typeof val(m, k) === 'string') put(m, k, val(m, k) as string);
      expect(node(m)).toEqual(expect.objectContaining(sh));
      expect(m.apply(doc)).toBeNull();
      expect(doc.text()).toBe(before);
    }
  });

  it('a script: its file, what runs it, its arguments; one undo step', () => {
    const doc = load({ cmd: 'true' });
    const before = doc.text();
    const m = form(doc);
    m.set('how', 'script');
    expect(node(m)).toMatchObject({ argv: [''] });
    expect(node(m)).not.toHaveProperty('cmd');
    expect(rowOf(m, 'script').problem).toMatchObject({ level: 'error', text: 'write something here' });
    put(m, 'script', 'scripts/bench.py');
    expect(node(m).argv).toEqual(['python3', 'scripts/bench.py']);
    expect(val(m, 'via')).toBe('auto');
    put(m, 'args', '--size\n10 000\n""');
    expect(node(m).argv).toEqual(['python3', 'scripts/bench.py', '--size', '10 000', '']);
    put(m, 'script', 'run'); // auto goes along with the file
    expect(node(m).argv).toEqual(['./run', '--size', '10 000', '']);
    m.set('via', 'bash');
    expect(node(m).argv).toEqual(['bash', './run', '--size', '10 000', '']);
    expect(val(m, 'via')).toBe('bash');
    put(m, 'script', 'other.py'); // what was chosen stays
    expect(node(m).argv![0 as never]).toBe('bash');
    m.set('via', '');
    expect(node(m).argv).toEqual(['./other.py', '--size', '10 000', '']);
    expect(val(m, 'via')).toBe('');
    m.set('via', 'node');
    put(m, 'script', ''); // emptied, and written again
    put(m, 'script', 'z.py');
    expect(node(m).argv).toEqual(['node', 'z.py', '--size', '10 000', '']);
    m.type('script', '~/x.sh');
    expect(rowOf(m, 'script').problem!.text).toMatch(/~ is not your home/);
    m.type('script', 'z.py');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('sh')).toEqual({ id: 'sh', type: 'shell', argv: ['node', 'z.py', '--size', '10 000', ''] });
    expect(WorkflowSchema.safeParse(doc.json).success).toBe(true);
    doc.undo();
    expect(doc.text()).toBe(before);
  });

  it('auto lets a file run itself that says how', () => {
    const asked: string[] = [];
    const m = form({ cmd: '', subdir: 'pkg' }, { runsItself: (f) => (asked.push(f), f === 'pkg/a.sh' || f === 'b.sh') });
    m.set('how', 'script');
    put(m, 'script', 'a.sh');
    expect(node(m).argv).toEqual(['./a.sh']);
    expect(val(m, 'via')).toBe('auto');
    put(m, 'script', '{{run.repo}}/b.sh');
    expect(node(m).argv).toEqual(['{{run.repo}}/b.sh']);
    put(m, 'script', 'c.sh');
    expect(node(m).argv).toEqual(['bash', 'c.sh']);
    expect(asked).toContain('pkg/a.sh');
  });

  it('a script is picked from the repository, from where the step runs', () => {
    const scripts = () => ['pkg/a.sh', 'tools/b.py'];
    const list = (sh: object) => form({ argv: ['bash', 'x.sh'], ...sh }, { scripts }).choices('pick:script')!.list.map((c) => c.value);
    expect(list({})).toEqual(['pkg/a.sh', 'tools/b.py']);
    expect(list({ subdir: 'pkg' })).toEqual(['a.sh']);
    expect(list({ cwd: 'run' })).toEqual(['{{run.repo}}/pkg/a.sh', '{{run.repo}}/tools/b.py']);
    const m = form({ argv: ['bash', 'x.sh', 'arg'] }, { scripts });
    m.set('pick:script', 'tools/b.py');
    expect(node(m).argv).toEqual(['python3', 'tools/b.py', 'arg']);
  });

  it('a program and its arguments, one per line', () => {
    const m = form({ argv: ['npm', 'test'] });
    put(m, 'prog', ' make ');
    put(m, 'args', NASTY.map((a) => argsText([a])).join('\n'));
    expect(node(m).argv).toEqual(['make', ...NASTY]);
    m.type('prog', '-x');
    expect(rowOf(m, 'prog').problem!.text).toMatch(/options go under Arguments/);
    put(m, 'prog', '');
    expect(rowOf(m, 'prog').problem!.text).toBe('write something here');
    put(m, 'prog', 'npm test');
    expect(rowOf(m, 'prog').problem).toMatchObject({ level: 'warning' });
    put(m, 'args', 'ok\n{{nodes.nope.path}}');
    expect(rowOf(m, 'args').problem).toMatchObject({ level: 'error' });
  });

  it('from one way to another and back nothing is lost', () => {
    const m = form({ cmd: 'bash scripts/x.sh "a b" \'\'' });
    m.set('how', 'script'); // a plain call is taken over
    expect(node(m).argv).toEqual(['bash', 'scripts/x.sh', 'a b', '']);
    m.set('how', 'args');
    expect([val(m, 'prog'), val(m, 'args')]).toEqual(['bash', 'scripts/x.sh\na b\n""']);
    m.set('how', 'inline');
    expect(node(m).cmd).toBe('bash scripts/x.sh "a b" \'\''); // as it was written
    m.set('how', 'args');
    put(m, 'args', 'scripts/x.sh\nnew one');
    m.set('how', 'inline'); // changed since: not the old text
    expect(node(m).cmd).toBe("bash scripts/x.sh 'new one'");

    const long = 'set -e\nfor f in *; do echo "$f"; done';
    const n = form({ cmd: long });
    n.set('how', 'script'); // needs a shell: nothing to take over
    expect(node(n).argv).toEqual(['']);
    n.set('how', 'args');
    n.set('how', 'inline');
    expect(node(n)).toEqual({ id: 'sh', type: 'shell', cmd: long });
    expect(n.dirty).toBe(false);
  });

  it('an edit made any other way is what each way then has: the old text never comes back over it', () => {
    const start = () => {
      const m = form({ cmd: 'bash   old.sh a' });
      m.set('how', 'script');
      return m;
    };
    const edits: [string, (m: NodeFormModel) => void, string][] = [
      ['file', (m) => put(m, 'script', 'new.sh'), 'bash new.sh a'],
      ['interpreter', (m) => m.set('via', 'sh'), 'sh old.sh a'],
      ['arguments', (m) => put(m, 'args', 'b c'), "bash old.sh 'b c'"],
    ];
    for (const [what, edit, cmd] of edits) {
      const m = start();
      edit(m);
      m.set('how', 'args');
      m.set('how', 'inline');
      expect(node(m).cmd, what).toBe(cmd);
      m.set('how', 'script');
      m.set('how', 'args');
      m.set('how', 'inline');
      expect(node(m).cmd, what).toBe(cmd);
    }
    const same = start();
    same.set('how', 'args');
    same.set('how', 'inline');
    expect(node(same).cmd).toBe('bash   old.sh a'); // nothing changed: as it was written
    // A program that is no script waits, over any number of steps, while nothing is written in its place.
    const p = form({ argv: ['npm', 'run', 'x y'] });
    p.set('how', 'script');
    p.set('how', 'inline');
    p.set('how', 'args');
    expect(node(p).argv).toEqual(['npm', 'run', 'x y']);
  });

  it('a command with variables is never turned from arguments into shell text, or back', () => {
    const shown = (m: NodeFormModel) => items(m).flatMap((i) => (i.kind === 'info' ? [i.text] : [])).join('\n');
    // With the task `a b; echo extra` the same words would run a second command.
    const argv = ['python3', 'scripts/bench.py', '--name', '{{run.input}}'];
    const m = form({ argv });
    m.set('how', 'inline');
    expect(node(m)).toMatchObject({ cmd: '' });
    expect(node(m)).not.toHaveProperty('argv');
    expect(shown(m)).toMatch(/a shell would read the values of its variables .* Script file still has it/);
    expect(rowOf(m, 'cmd').problem).toMatchObject({ level: 'error' }); // it cannot be saved by mistake
    m.set('how', 'args');
    expect(node(m).argv).toEqual(argv);
    m.set('how', 'script');
    expect(node(m).argv).toEqual(argv);
    expect(m.dirty).toBe(false);

    const make = form({ cmd: 'make {{params.p}}' }); // `-j 4` is two words here
    make.set('how', 'args');
    expect(node(make).argv).toEqual(['']);
    expect(shown(make)).toMatch(/each variable would be one argument .* Inline script still has it/);
    make.set('how', 'inline');
    expect(node(make).cmd).toBe('make {{params.p}}');
    expect(shown(make)).not.toMatch(/still has it/);

    const plain = form({ argv: ['echo', 'a b; echo extra', "it's"] });
    plain.set('how', 'inline');
    expect(node(plain).cmd).toBe("echo 'a b; echo extra' 'it'\\''s'");
  });

  it('variables: templates for argv and env, shell names for cmd; one goes in at the cursor, also on a new line', () => {
    const m = form({ argv: ['npm', 'test'] });
    const offered = (k: string) => m.choices(`var:${k}`)!.list.map((c) => c.value);
    expect(offered('args')).toContain('{{nodes.code.path}}');
    expect(offered('env').some((v) => v.startsWith('$'))).toBe(false);
    expect(form({ cmd: 'x' }).choices('var:cmd')!.list.map((c) => c.value)).toContain('$WF_REF_CODE');
    const v = new FormView(m);
    v.focus = 'args';
    for (const ch of [{ kind: 'key', name: 'end' }, { kind: 'key', name: 'enter' }] as const) v.key(ch as never);
    v.key({ kind: 'key', name: 'tab' } as never);
    expect(v.focus).toBe('var:args');
    v.key({ kind: 'key', name: 'enter' } as never);
    v.paste('nodes.code.path');
    v.key({ kind: 'key', name: 'enter' } as never);
    m.settle();
    expect(node(m).argv).toEqual(['npm', 'test', '{{nodes.code.path}}']);
    m.press('preview:args');
    expect(items(m).some((i) => i.kind === 'info' && /‹(?!✗)/.test(i.text))).toBe(true);
  });

  it('long texts go to $EDITOR and back', () => {
    const m = form({ argv: ['npm', 'a b', ''], env: { A: '1' } }, { canEdit: true });
    expect(m.press('editor:args')).toEqual({ kind: 'editor', key: 'args' });
    expect([m.textOf('args'), m.textOf('env')]).toEqual(['a b\n""', 'A=1']);
  });

  it('the Script preset opens as a script file', () => {
    const doc = load({ cmd: 'x' });
    const id = doc.addPreset(presetOf('script'));
    const m = new NodeFormModel(doc, id, { natives: () => [] });
    expect([m.runMode, m.start, val(m, 'via')]).toEqual(['script', 'script', 'auto']);
    expect(rowOf(m, 'script').problem).toBeUndefined();
  });
});

describe('where it runs', () => {
  it('in one of five places; a worktree is that of an agent which has one', () => {
    const m = form({ cmd: 'x' });
    for (const cwd of ['integration', 'run', 'iteration']) {
      m.set('cwd', cwd);
      expect(node(m).cwd).toBe(cwd);
    }
    m.set('cwd', 'worktree');
    expect(node(m).cwd).toBe('worktree:code');
    expect(val(m, 'cwd')).toBe('worktree');
    expect(m.choices('tree')!.list.map((c) => c.value)).toEqual(['code', 'more']); // `late` only starts after this step
    m.set('tree', 'more');
    m.set('cwd', 'repo');
    expect(node(m)).not.toHaveProperty('cwd');
    expect(keys(m)).not.toContain('tree');
    m.set('cwd', 'worktree'); // back to the one it had
    expect(node(m).cwd).toBe('worktree:more');
    m.set('tree', 'late');
    expect(rowOf(m, 'cwd').problem).toMatchObject({ level: 'error', text: expect.stringMatching(/neither could ever run/) });
  });

  it('a file that says something else there is shown as wrong, and can be put right', () => {
    for (const cwd of [123, null, ['repo'], 'nowhere']) {
      const m = form({ cmd: 'x', cwd });
      expect(val(m, 'cwd'), String(cwd)).not.toBe('repo');
      expect(rowOf(m, 'cwd').problem, String(cwd)).toMatchObject({ level: 'error' });
      m.set('cwd', 'repo');
      expect(node(m)).not.toHaveProperty('cwd');
      expect(rowOf(m, 'cwd').problem).toBeUndefined();
    }
  });

  it('a subfolder of it, relative and inside', () => {
    const m = form({ cmd: 'x' });
    put(m, 'subdir', './pkg/web/');
    expect(node(m).subdir).toBe('pkg/web');
    for (const bad of ['/etc', '../x', 'a/../..', '/']) {
      m.type('subdir', bad);
      expect(rowOf(m, 'subdir').problem?.text, bad).toMatch(/relative path/);
    }
    put(m, 'subdir', '');
    expect(node(m)).not.toHaveProperty('subdir');
  });

  it('a test stays in the merged results, landing in the root of the repository', () => {
    const m = form({ argv: ['make'], subdir: 'pkg', cwd: 'run' });
    m.set('role', 'test');
    expect(node(m)).toMatchObject({ cwd: 'integration', subdir: 'pkg' });
    expect(keys(m)).toContain('subdir');
    expect(keys(m)).not.toContain('cwd');
    m.set('role', 'land');
    expect(node(m).cwd).toBe('repo');
    expect(node(m)).not.toHaveProperty('subdir');
    expect(keys(m)).not.toContain('subdir');
  });

  it('without such an agent it says so', () => {
    const w = wf({ cmd: 'x' }) as unknown as RawWorkflow;
    for (const n of w.nodes) if (n.type === 'agent' && !n.session) n.workspace = 'scratch';
    const m = form(WorkflowDoc.load(savedFile(w), { ...opts }));
    m.set('cwd', 'worktree');
    expect(rowOf(m, 'cwd').problem!.text).toMatch(/no agent step before this one has a worktree/);
    expect(node(m)).not.toHaveProperty('cwd');
  });
});

describe('advanced', () => {
  it('its environment, one per line; what is wrong with a line', () => {
    const m = form({ cmd: 'x' });
    m.press('sec:more');
    put(m, 'env', 'MODE=fast mode\nOUT={{nodes.code.path}}\n');
    expect(node(m).env).toEqual({ MODE: 'fast mode', OUT: '{{nodes.code.path}}' });
    expect(val(m, 'env')).toBe('MODE=fast mode\nOUT={{nodes.code.path}}\n'); // as it was typed
    m.type('env', 'REX_WF_NODE=1');
    expect(rowOf(m, 'env').problem!.text).toMatch(/reserved/);
    put(m, 'env', 'A={{nodes.nope.path}}');
    m.press('sec:more');
    expect(m.rows().find((r) => r.items.some((i) => i.kind === 'section'))!.problem!.level).toBe('error');
    m.press('sec:more');
    put(m, 'env', '');
    expect(m.dirty).toBe(false);
  });
});

describe('steps it refers to', () => {
  const sh = { argv: ['sh', '-c', 'cat "$WF_REF_CODE"', '$WF_REF_CODE', '{{nodes.code.path}}'], env: { P: '{{nodes.code.diff}}' }, cwd: 'worktree:code' };
  it('a rename goes along, but not into text that no shell reads', () => {
    const doc = load(sh);
    doc.renameNode('code', 'coder');
    expect(doc.node('sh')).toMatchObject({ argv: ['sh', '-c', 'cat "$WF_REF_CODER"', '$WF_REF_CODE', '{{nodes.coder.path}}'], env: { P: '{{nodes.coder.diff}}' }, cwd: 'worktree:coder' });
    doc.undo();
    expect(doc.node('sh')).toMatchObject(sh);
  });
  it('a rename goes into `rex-wf ref <step>` as argv, of this run only', () => {
    const argv = (a: string[]) => {
      const doc = load({ argv: a });
      doc.renameNode('code', 'coder');
      return doc.node('sh')!.argv;
    };
    expect(argv(['rex-wf', 'ref', 'code'])).toEqual(['rex-wf', 'ref', 'coder']);
    expect(argv(['env', 'code=1', 'rex-wf', 'refs', '--run', '{{run.id}}', 'code', 'code'])).toEqual(['env', 'code=1', 'rex-wf', 'refs', '--run', '{{run.id}}', 'coder', 'code']);
    for (const a of [['rex-wf', 'ref', 'code', '--run', 'other'], ['echo', 'ref', 'code'], ['rex-wf', 'status', 'code']]) expect(argv(a)).toEqual(a);
  });
  it('a deleted worktree is reported, and never becomes the repository', () => {
    const doc = load({ cmd: 'rm -rf build', cwd: 'worktree:late' });
    doc.deleteNode('late');
    expect(doc.node('sh')!.cwd).toBe('worktree:late');
    const m = form(doc);
    expect(rowOf(m, 'cwd').problem).toMatchObject({ level: 'error', text: expect.stringMatching(/unknown node/) });
    m.set('tree', 'code');
    expect(rowOf(m, 'cwd').problem).toBeUndefined();
  });
});

describe('what a command reports', () => {
  const VERDICTS = { pass: { requires_data: ['ms'] }, regress: {} };
  const DATA = { ms: { type: 'number' }, who: { type: 'node_ref', of: ['code'] } };
  /** `sh` reports; its verdicts lead on, and `late` reads its data. */
  const reporting = (o: object = {}, more?: (w: RawWorkflow) => void) => {
    const w = wf({ cmd: 'x', result_mode: 'json', verdicts: VERDICTS, data_schema: DATA, ...o }) as unknown as RawWorkflow;
    w.edges = w.edges.flatMap((e) => (e.from === 'sh.ok' ? [{ from: 'sh.pass', to: 'done' }, { from: 'sh.regress', to: 'late' }] : [e]));
    w.nodes.find((n) => n.id === 'late')!.prompt = '{{nodes.sh.data.ms}} {{ nodes.sh.data.ms }} {{nodes.sh.data.who}} {{nodes.sh.path}}';
    more?.(w);
    return WorkflowDoc.load(savedFile(w), { ...opts });
  };
  const from = (m: NodeFormModel) => m.draft.json.edges.filter((e) => e.from.startsWith('sh.')).map((e) => `${e.from}>${e.to}`);
  const errs = (m: NodeFormModel) => m.rows().flatMap((r) => (r.problem?.level === 'error' ? [r.problem.text] : []));
  const shown = (m: NodeFormModel) => items(m).flatMap((i) => (i.kind === 'info' ? [i.text] : [])).join('\n');

  it('its exit code, or its own verdicts and data; all of it one undo step', () => {
    const doc = load({ cmd: 'x' });
    const before = doc.text();
    const m = form(doc);
    expect(val(m, 'result_mode')).toBe('exit_code');
    expect(keys(m)).not.toContain('add:out');
    m.set('result_mode', 'json');
    expect(node(m)).toEqual({ id: 'sh', type: 'shell', cmd: 'x', result_mode: 'json' });
    expect(shown(m)).toMatch(/"verdict".*"data".*"summary".*\$WF_RESULT_FILE/);
    expect(from(m)).toEqual(['sh.ok>done', 'sh.fail>late']); // `ok` is its verdict until it has others
    put(m, 'name:ok', 'pass');
    m.press('add:out');
    put(m, 'name:verdict_1', 'regress');
    m.set('new:regress', 'late');
    expect(node(m).verdicts).toEqual(['pass', 'regress']);
    expect(from(m).sort()).toEqual(['sh.fail>late', 'sh.pass>done', 'sh.regress>late']);
    expect(keys(m)).toEqual(expect.arrayContaining(['to:sh.pass->done', 'to:sh.regress->late', 'to:sh.fail->late']));
    m.press('add:data');
    put(m, 'data:value_1', 'latency_ms');
    m.set('dtype:latency_ms', 'number');
    m.press('add:data');
    put(m, 'data:value_1', 'passed');
    m.set('dtype:passed', 'boolean');
    expect(node(m).data_schema).toEqual({ latency_ms: { type: 'number' }, passed: { type: 'boolean' } });
    expect(errs(m)).toEqual([]);
    expect(doc.text()).toBe(before);
    expect(m.apply(doc)).toBeNull();
    const texts = doc.references('late').map((r) => r.text);
    expect(texts).toEqual(expect.arrayContaining(['{{nodes.sh.data.latency_ms}}', '{{nodes.sh.data.passed}}']));
    const after = new NodeFormModel(doc, 'late', { natives: () => [] });
    expect(after.choices('var:prompt')!.list.map((c) => c.value)).toContain('{{nodes.sh.data.latency_ms}}');
    expect(form(doc).choices('var:cmd')!.list.map((c) => c.value)).toContain('$WF_RESULT_FILE');
    doc.undo();
    expect(doc.text()).toBe(before);
  });

  it('back to its exit code none of that is left; what it had returns with the way it reports', () => {
    const doc = reporting();
    const before = structuredClone(doc.json);
    const m = form(doc);
    m.set('result_mode', 'exit_code');
    expect(node(m)).toEqual({ id: 'sh', type: 'shell', cmd: 'x' });
    expect(from(m)).toEqual(['sh.ok>done', 'sh.fail>late']);
    m.set('result_mode', 'json');
    expect(m.draft.json).toEqual(before);
    m.set('result_mode', 'exit_code');
    m.set('to:sh.ok->done', 'late'); // a line changed since: only the data returns
    m.set('result_mode', 'json');
    expect(node(m)).toEqual({ id: 'sh', type: 'shell', cmd: 'x', result_mode: 'json', data_schema: DATA });
    expect(from(m)).toContain('sh.ok>late');
    m.set('result_mode', 'exit_code');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('sh')).toEqual({ id: 'sh', type: 'shell', cmd: 'x' });
    doc.undo();
    expect(doc.json).toEqual(before);
  });

  it('a test and a landing go by their exit code', () => {
    for (const role of ['test', 'land']) {
      const m = form(reporting());
      m.set('role', role);
      expect(node(m), role).toMatchObject({ role });
      for (const k of ['result_mode', 'verdicts', 'data_schema']) expect(node(m), role).not.toHaveProperty(k);
      expect(from(m), role).toEqual(['sh.ok>done', 'sh.fail>late']);
      expect(keys(m), role).not.toContain('result_mode');
      expect(shown(m), role).toMatch(/its exit code, always/);
      m.set('role', 'normal');
      expect(node(m), role).toMatchObject({ result_mode: 'json', verdicts: VERDICTS, data_schema: DATA });
      expect(from(m), role).toEqual(['sh.pass>done', 'sh.regress>late', 'sh.fail>late']);
    }
    const doc = reporting(); // also when it is not the form that says so
    doc.setNodeField('sh', 'role', 'test');
    expect(doc.node('sh')).not.toHaveProperty('verdicts');
    doc.undo();
    expect(doc.node('sh')).toMatchObject({ verdicts: VERDICTS });
  });

  it('a renamed data field goes along to all who read it; a removed one is required by nobody', () => {
    const m = form(reporting({}, (w) => w.nodes.push({ id: 'use', type: 'shell', cmd: 'echo $WF_DATA_SH_MS $WF_DATA_SH_MS_X ${WF_DATA_SH_WHO}' })));
    put(m, 'data:ms', 'p99');
    expect(Object.keys(node(m).data_schema as object)).toEqual(['p99', 'who']);
    expect(node(m).verdicts).toMatchObject({ pass: { requires_data: ['p99'] } });
    expect(m.draft.node('late')!.prompt).toBe('{{nodes.sh.data.p99}} {{ nodes.sh.data.p99 }} {{nodes.sh.data.who}} {{nodes.sh.path}}');
    expect(m.draft.node('use')!.cmd).toBe('echo $WF_DATA_SH_P99 $WF_DATA_SH_MS_X ${WF_DATA_SH_WHO}');
    for (const bad of ['who', 'P99', 'a-b', '']) {
      m.type('data:p99', bad);
      expect(rowOf(m, 'data:p99').problem, bad).toMatchObject({ level: 'error' });
      m.type('data:p99', 'p99');
    }
    m.settle();
    m.press('undata:p99');
    expect(node(m).data_schema).toEqual({ who: DATA.who });
    expect(node(m).verdicts).toMatchObject({ pass: { requires_data: [] } });
    m.set('dtype:who', 'node_ref');
    expect(node(m).data_schema).toEqual({ who: DATA.who });
    m.set('dtype:who', 'string');
    expect(node(m).data_schema).toEqual({ who: { type: 'string' } });
    m.press('undata:who');
    expect(node(m)).not.toHaveProperty('data_schema');
  });

  it('a click right after a name was typed is for what was clicked, though that has another name now and a message moved it', () => {
    const v = new FormView(form(reporting({ data_schema: { value_1: { type: 'string' }, other: { type: 'string' } } }, (w) => (w.edges = w.edges.filter((e) => e.from !== 'sh.regress')))));
    const m = v.model as NodeFormModel;
    const scr = new Screen(150, 60);
    const draw = () => v.draw(scr, palette(true), { drawer: { x: 84, y: 0, w: 66, h: 60 } });
    const at = (key: string, option?: string) => {
      const { body, layout } = v as unknown as { body: { x: number; y: number }; layout(): { placed: { item: { key: string }; option?: string; x: number; y: number }[] } };
      const c = layout.call(v).placed.find((p) => p.item.key === key && p.option === option)!;
      return { x: body.x + c.x + 1, y: body.y + c.y, button: 0 } as never;
    };
    draw();
    m.type('data:value_1', 'ms');
    draw();
    v.mouse(at('dtype:value_1', 'number'));
    expect(node(m).data_schema).toEqual({ ms: { type: 'number' }, other: { type: 'string' } });
    draw();
    const was = at('undata:other');
    const rows = m.rows.bind(m); // one more line above, from now on
    m.type('data:other', 'more');
    m.rows = () => [...(Object.hasOwn(node(m).data_schema as object, 'more') ? [{ label: '', items: [], problem: { level: 'error' as const, text: 'new' } }] : []), ...rows()];
    v.mouse(was);
    expect(node(m).data_schema).toEqual({ ms: { type: 'number' } });
  });

  it('its verdicts, as those of an agent; `fail` is not one of them', () => {
    const m = form(reporting());
    expect(keys(m)).not.toContain('only:pass'); // it always has just one
    m.press('drop:regress');
    expect(node(m).verdicts).toEqual({ pass: VERDICTS.pass });
    expect(from(m)).toEqual(['sh.pass>done', 'sh.fail>late']);
    expect(keys(m)).not.toContain('drop:pass');
    m.type('name:pass', 'fail');
    m.settle();
    expect(errs(m)).not.toEqual([]);
  });

  it('what it had comes back under a new name of the step too, whatever else changed', () => {
    for (const [key, off, on] of [['result_mode', 'exit_code', 'json'], ['role', 'test', 'normal']] as const) {
      const doc = reporting({ data_schema: { ...DATA, who: { type: 'node_ref', of: ['code', 'sh'] } } }, (w) => w.edges.push({ from: 'sh.regress', to: 'sh', loop: true, max_traversals: 2 } as never));
      const before = structuredClone(doc.json);
      const m = form(doc);
      m.set(key, off);
      put(m, 'id', 'speed');
      m.draft.setEdgeField('look.done->speed', 'label', 'new'); // a line of another step
      m.set(key, on);
      const n = m.draft.node('speed')!;
      expect(n, key).toMatchObject({ result_mode: 'json', verdicts: VERDICTS, data_schema: { ms: DATA.ms, who: { type: 'node_ref', of: ['code', 'speed'] } } });
      expect(m.draft.json.edges.slice(3), key).toEqual([
        { from: 'look.done', to: 'speed', label: 'new' },
        { from: 'speed.pass', to: 'done' },
        { from: 'speed.regress', to: 'late' },
        { from: 'speed.fail', to: 'late' },
        { from: 'late.done', to: 'done' },
        { from: 'speed.regress', to: 'speed', loop: true, max_traversals: 2 },
      ]);
      expect(m.apply(doc)).toBeNull();
      expect(doc.node('speed')).toEqual(n);
      expect(doc.node('late')!.prompt).toContain('{{nodes.speed.data.ms}}');
      doc.undo();
      expect(doc.json, key).toEqual(before);
    }
    const m = form(reporting()); // one of its own lines changed since: that one stays
    m.set('result_mode', 'exit_code');
    m.set('to:sh.ok->done', 'late');
    put(m, 'id', 'speed');
    m.set('result_mode', 'json');
    expect(m.draft.node('speed')).not.toHaveProperty('verdicts');
    expect(m.draft.json.edges.map((e) => `${e.from}>${e.to}`)).toContain('speed.ok>late');
  });

  it('a new verdict gets a free name, also while another one is not right yet', () => {
    const first = { requires_files: ['out.csv'], requires_data: 5 }; // does not parse
    const m = form(reporting({ verdicts: { verdict_1: first } }));
    m.press('add:out');
    expect(node(m).verdicts).toEqual({ verdict_1: first, verdict_2: {} });
    m.type('name:verdict_2', 'verdict_1');
    m.settle();
    expect(rowOf(m, 'name:verdict_2').problem).toMatchObject({ level: 'error', text: expect.stringMatching(/there already/) });
    m.type('name:verdict_2', 'fail');
    expect(rowOf(m, 'name:verdict_2').problem).toMatchObject({ level: 'error', text: expect.stringMatching(/taken/) });
    m.type('name:verdict_2', 'slow');
    m.settle();
    expect(node(m).verdicts).toEqual({ verdict_1: first, slow: {} });
    expect(m.draft.ports('sh')).toEqual(['verdict_1', 'slow', 'fail']);
  });

  it('a test or a landing has no choice of result, also where its file names the only one it can have', () => {
    for (const role of ['test', 'land']) {
      for (const o of [{}, { result_mode: 'exit_code' }]) {
        const m = form({ cmd: 'x', role, ...o });
        expect(shown(m), role).toMatch(/its exit code, always/);
        expect(keys(m).filter((k) => /result/.test(k)), role).toEqual([]);
        expect(node(m)).toMatchObject(o); // looking changes nothing
      }
      for (const o of [{ result_mode: 'json' }, { result_mode: 'exit_code', verdicts: ['a'] }, { data_schema: DATA }]) {
        const m = form({ cmd: 'x', role, ...o });
        expect(keys(m).filter((k) => /result/.test(k)), JSON.stringify(o)).toEqual(['clear:result']);
        m.press('clear:result');
        expect(Object.keys(node(m)).filter((k) => /^(result_mode|verdicts|data_schema)$/.test(k))).toEqual([]);
        expect(node(m).role).toBe(role);
        expect(keys(m)).not.toContain('clear:result');
      }
    }
  });

  it('what cannot be made a text is shown as that, and stays until it is edited', () => {
    const evil: unknown[] = [{ toString: 1 }, [{ toString: null }], { toString: null, valueOf: 1 }, null];
    for (const j of evil) {
      const at = JSON.stringify(j);
      const o = { result_mode: 'json', verdicts: { a: { requires_data: [j], requires_files: [j, 'x'], exclusive: j } }, data_schema: { k: { type: j, of: [j, 'y'] } } };
      const m = form({ cmd: 'x', ...o });
      expect(() => m.rows(), at).not.toThrow();
      expect(shown(m), at).toMatch(/with .*, x/);
      expect(shown(m), at).toMatch(/one of .*, y/);
      expect(node(m), at).toMatchObject(o);
      m.set('dtype:k', 'number');
      expect(node(m).data_schema, at).toEqual({ k: { type: 'number' } });
      for (const k of ['cmd', 'argv', 'cwd', 'subdir', 'env', 'role', 'timeout_sec', 'result_mode', 'verdicts', 'data_schema', 'label'])
        for (const v of [j, [j], { a: j }]) {
          const f = form({ cmd: 'x', ...(k === 'argv' ? { cmd: undefined } : {}), [k]: v });
          expect(() => f.rows(), `${k} ${JSON.stringify(v)}`).not.toThrow();
          expect(node(f)[k], k).toEqual(v);
        }
    }
  });

  it('`rex-wf ref|refs|branch` is told of a new name, whether it gets the step from data or by name', () => {
    for (const sub of ['ref', 'refs', 'branch']) {
      const m = form(reporting({}, (w) => {
        w.nodes.push({ id: 'use', type: 'shell', argv: ['rex-wf', sub, '{{nodes.sh.data.who}}', '{{nodes.sh.data.ms}}'] });
        w.nodes.push({ id: 'named', type: 'shell', argv: ['rex-wf', sub, 'sh'] });
      }));
      put(m, 'data:who', 'best');
      expect(m.draft.node('use')!.argv).toEqual(['rex-wf', sub, '{{nodes.sh.data.best}}', '{{nodes.sh.data.ms}}']);
      put(m, 'id', 'pick');
      expect(m.draft.node('use')!.argv).toEqual(['rex-wf', sub, '{{nodes.pick.data.best}}', '{{nodes.pick.data.ms}}']);
      expect(m.draft.node('named')!.argv).toEqual(['rex-wf', sub, 'pick']);
    }
  });

  it('the variables of its data go along with the step, whether anything names them or not, but not one that two steps have', () => {
    const m = form(reporting({ data_schema: undefined, verdicts: { pass: { requires_data: ['ms', 'b_c'] }, regress: {} } }, (w) => {
      w.nodes.push({ id: 'sh_b', type: 'shell', cmd: 'true', result_mode: 'json', data_schema: { c: { type: 'string' } } });
      w.nodes.push({ id: 'use', type: 'shell', cmd: 'echo $WF_DATA_SH_MS $WF_DATA_SH_B_C $WF_DATA_SH_ANY' });
    }));
    put(m, 'id', 'speed');
    expect(m.draft.node('use')!.cmd).toBe('echo $WF_DATA_SPEED_MS $WF_DATA_SH_B_C $WF_DATA_SPEED_ANY');
    m.draft.renameData('speed', 'ms', 'p99');
    expect(m.draft.node('use')!.cmd).toBe('echo $WF_DATA_SPEED_P99 $WF_DATA_SH_B_C $WF_DATA_SPEED_ANY');
    expect(m.draft.node('speed')).toMatchObject({ verdicts: { pass: { requires_data: ['p99', 'b_c'] } } });
    expect(m.draft.node('speed')!.data_schema).toBeUndefined();
  });

  it('settings it does not show stay; a file that has anything there is shown, and can be put right', () => {
    const m = form(reporting({ note: 'mine' }));
    put(m, 'name:regress', 'slower');
    m.set('dtype:ms', 'string');
    expect(node(m)).toMatchObject({ note: 'mine', verdicts: { pass: VERDICTS.pass, slower: {} } });
    const junk = [null, 5, 'x', [], [1, null], {}, { a: null }, { a: 5 }, { a: [] }, { a: { type: 5, of: 3, requires_data: 'x', requires_files: 7 } }];
    for (const result_mode of ['json', 'exit_code', undefined, 7, null]) {
      for (const role of ['normal', 'test', 5]) {
        for (const j of junk) {
          const at = JSON.stringify([result_mode, role, j]);
          for (const o of [{ verdicts: j }, { data_schema: j }]) {
            const f = form({ cmd: 'x', result_mode, role, ...o });
            expect(() => f.rows(), at).not.toThrow();
            f.set('role', 'normal');
            for (const k of keys(f).filter((x) => /^(add:|drop:|undata:)/.test(x))) expect(() => f.press(k), `${at} ${k}`).not.toThrow();
            f.set('result_mode', 'json');
            f.set('result_mode', 'exit_code');
            expect(Object.keys(node(f)).filter((k) => /^(result_mode|verdicts|data_schema)$/.test(k)), at).toEqual([]);
          }
        }
      }
    }
  });
});
