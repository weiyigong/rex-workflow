/** 3c.4: `discuss --max-rounds` and `--include`. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { choiceArgs, choiceFor, expandLastArgs, lastChoice, rememberChoice } from '../../src/cli/choices.ts';
import { generateWorkflow, runNew } from '../../src/cli/new.ts';
import { buildPreview, formatPreview, parseLaunchArgs, previewArgs, previewWithWorkflow, resolveSource } from '../../src/cli/preview.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { MAX_FILE_BYTES } from '../../src/engine/runInputs.ts';
import { PROVIDERS } from '../../src/schema/agents.ts';
import { parseWorkflowOrThrow } from '../../src/schema/validate.ts';

let tmp: string;
let repo: string;
const saved = process.env.REX_WF_STATE_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-inc-')));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1; // {{run.id}}\n');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
});
afterEach(() => {
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});
const detect = () => PROVIDERS.map((provider) => ({ provider, installed: true, path: null }));
const discuss = (opts = {}) => ({ kind: 'template' as const, name: 'discuss' as const, opts });

describe('discuss --max-rounds', () => {
  it('sets how often the loop runs; a round is one message from each agent, and the default stays 4', () => {
    const max = (o = {}) => (generateWorkflow('discuss', o) as any).edges.find((e: any) => e.from === 'agent_b.reply').max_traversals;
    expect([max(), max({ maxRounds: 4 }), max({ maxRounds: 2 }), max({ maxRounds: 20, attach: true })]).toEqual([3, 3, 1, 19]);
    parseWorkflowOrThrow(generateWorkflow('discuss', { maxRounds: 2 }), {});
  });

  it('is checked the same way in new, run and preview', async () => {
    for (const bad of ['0', '1', '21', '2.5', '-3', 'x', '', '1e1']) {
      expect(() => parseLaunchArgs(['discuss', `--max-rounds=${bad}`]), bad).toThrow(/--max-rounds: .* is not a whole number from 2 to 20/);
      let err = '';
      expect(await runNew(['discuss', `--max-rounds=${bad}`], { cwd: tmp, err: (s) => void (err += s) }), bad).toBe(2);
      expect(err).toMatch(/--max-rounds/);
    }
    expect(() => parseLaunchArgs(['discuss', '--max-rounds=1'])).toThrow(/use panel/);
    expect(() => generateWorkflow('panel', { maxRounds: 3 })).toThrow(/only applies to discuss/);
    fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'mine.json'), '{}');
    expect(() => resolveSource(repo, 'mine', { maxRounds: 3 })).toThrow(/apply to templates only/);
    let out = '';
    expect(await runNew(['discuss', '--max-rounds', '6'], { cwd: tmp, out: (s) => void (out += s) })).toBe(0);
    expect(out).toContain('"max_traversals": 5');
  });

  it('shows in the preview and is remembered for --last, where a new value wins', async () => {
    const p = await buildPreview({ repo, detect, source: discuss({ maxRounds: 6 }) });
    expect(p.summary).toBe('Claude + Agy talk in new panes, at most 6 rounds · no managed merge');
    expect(p.args).toEqual(['template:discuss', '--max-rounds=6']);
    rememberChoice(repo, choiceFor(repo, discuss({ maxRounds: 6 })));
    expect(choiceArgs(lastChoice(repo)!)).toEqual(['template:discuss', '--max-rounds=6']);
    expect(parseLaunchArgs(expandLastArgs(repo, ['--last'])).opts).toEqual({ maxRounds: 6 });
    expect(parseLaunchArgs(expandLastArgs(repo, ['--last', '--max-rounds', '3'])).opts).toEqual({ maxRounds: 3 });
  });
});

describe('--include', () => {
  const see = (...include: string[]) => buildPreview({ repo, detect, source: discuss(), files: { include } });

  it('refuses what cannot be given to an agent, naming every such file', async () => {
    const f = (name: string, data: string | Buffer) => (fs.writeFileSync(path.join(tmp, name), data), path.join(tmp, name));
    const p = await see(path.join(tmp, 'none.md'), path.join(repo, 'src'), f('big.txt', 'x'.repeat(MAX_FILE_BYTES + 1)), f('nul.txt', 'a\0b'), f('latin.txt', Buffer.from([0x63, 0xe9])), path.join(repo, 'src', 'a.ts'));
    expect(p.ok).toBe(false);
    expect(p.diagnostics.filter((d) => d.code === 'include').map((d) => d.message)).toEqual([
      expect.stringMatching(/none\.md: no such file/),
      expect.stringMatching(/src: is a folder/),
      expect.stringMatching(/big\.txt: is 256\.0 KB/),
      expect.stringMatching(/nul\.txt: is a binary file/),
      expect.stringMatching(/latin\.txt: is not UTF-8/),
    ]);
    const many = await see(...Array.from({ length: 21 }, (_, i) => `/f${i}`));
    expect(many.diagnostics.map((d) => d.message)).toContainEqual(expect.stringMatching(/21 files: at most 20/));
    const five = Array.from({ length: 5 }, (_, i) => f(`p${i}.txt`, 'x'.repeat(MAX_FILE_BYTES)));
    expect((await see(...five)).diagnostics.map((d) => d.message)).toContainEqual(expect.stringMatching(/together; at most 1\.0 MB/));
  });

  it('is part of the plan, travels as absolute paths, and is not remembered', async () => {
    const a = path.join(repo, 'src', 'a.ts');
    const p = await see(a, a);
    expect(p.ok).toBe(true);
    expect(p.inputs).toEqual([{ kind: 'file', name: 'src/a.ts', file: '1-a.ts', bytes: 34, sha256: expect.stringMatching(/^\w{64}$/) }]);
    expect(formatPreview(p)).toContain('file src/a.ts · 34 B');
    expect(p.plan_sha).not.toBe((await see()).plan_sha);
    fs.appendFileSync(a, '// more\n');
    expect((await see(a)).plan_sha).not.toBe(p.plan_sha);
    expect(parseLaunchArgs(previewArgs(discuss(), {}, {}, {}, undefined, { include: [a, '/b c'] })).files).toEqual({ include: [a, '/b c'] });
    rememberChoice(repo, choiceFor(repo, discuss()));
    expect(parseLaunchArgs(expandLastArgs(repo, ['--last', '--include', a]))).toMatchObject({ spec: 'template:discuss', files: { include: [a] } });
  });

  it('warns when no agent would hear of the files', async () => {
    const file = path.join(tmp, 'w.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, name: 'w', agents: { a: { provider: 'claude' } }, nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'agent', agent: 'a', prompt: 'Do it' }, { id: 'done', type: 'end', outcome: 'completed' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'done' }] }));
    const p = await buildPreview({ repo, detect, source: { kind: 'file', path: file }, files: { include: [path.join(repo, 'src', 'a.ts')] } });
    expect(p.diagnostics.map((d) => [d.level, d.code])).toContainEqual(['warning', 'include_unused']);
  });

  it('the run keeps the previewed bytes where agents may read them, and the task says where', async () => {
    const a = path.join(repo, 'src', 'a.ts');
    fs.writeFileSync(a, '\xef\xbb\xbf\xc3\xa9 {{run.id}}\r\n', 'latin1'); // a BOM and é, as UTF-8 bytes
    const before = fs.readFileSync(a);
    const { workflow, agents, inputs } = await previewWithWorkflow({ repo, detect, source: discuss(), files: { include: [a] } });
    fs.writeFileSync(a, 'changed');
    const { paths } = await createRun({ repo, runId: 'inc', workflow: workflow!, agents, source: null, input: 'Look', inputs, params: {}, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
    const copy = path.join(paths.nodesDir, '_inputs', '1-a.ts');
    expect(fs.readFileSync(copy).equals(before)).toBe(true);
    expect(fs.statSync(copy).mode & 0o222).toBe(0);
    const { input } = readEvents(paths.eventsFile)[0] as unknown as { input: string };
    expect(input).toMatch(/^Look\n\nINCLUDED FILES \(1\)\n/);
    expect(input).toContain(`- ${copy} ("src/a.ts", ${before.length} B, sha256 `);
    expect(input).not.toContain('é');
  });
});
