/** Pilot 5.2: the model, effort and profile of each role, said before a run and set for one launch; what a plan is confirmed by; and help and input that are unambiguous. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { type NewOptions, generateWorkflow, runNew } from '../../src/cli/new.ts';
import { type LaunchPreview, buildPreview, checkExpectedPlan, discussionLines, formatPreview, parseLaunchArgs, planSha, previewArgs, resolveSource, roleSettings } from '../../src/cli/preview.ts';
import type { ProviderProbe } from '../../src/engine/providers/detect.ts';

const BIN = path.resolve(import.meta.dirname, '../../bin/rex-wf');
let tmp = '';
let repo = '';
const saved = { codex: process.env.CODEX_HOME };
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-settings-')));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, '.rex-wf', 'agents'), { recursive: true });
  const git = (...a: string[]) => expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo }).status).toBe(0);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  const agent = (name: string, def: object) => fs.writeFileSync(path.join(repo, '.rex-wf', 'agents', `${name}.json`), JSON.stringify(def));
  agent('mine', { provider: 'claude', model: 'opus', effort: 'low', mode: 'manual' });
  agent('coded', { provider: 'codex' });
  agent('flags', { provider: 'claude', extra_args: ['--model', 'sonnet'] });
  process.env.CODEX_HOME = path.join(tmp, 'codex');
  fs.mkdirSync(process.env.CODEX_HOME);
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'deep.config.toml'), '');
});
afterAll(() => {
  if (saved.codex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = saved.codex;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const detect = (): ProviderProbe[] => (['claude', 'agy', 'codex'] as const).map((provider) => ({ provider, installed: true, path: `/x/${provider}` })) as never;
const rex = { listBlocks: async () => [], blockExists: async () => false, process: async () => ({ foreground: null }) } as never;
const preview = (name: string, opts: NewOptions = {}) => buildPreview({ repo, source: { kind: 'template', name: name as never, opts }, detect, rex });
const node = (wf: Record<string, unknown>, id: string) => (wf.nodes as { id: string; agent?: unknown }[]).find((n) => n.id === id)!;
const said = (p: LaunchPreview) => Object.fromEntries(p.roles.map((r) => [r.node, roleSettings(p, r)]));
const errors = (p: LaunchPreview) => p.diagnostics.filter((d) => d.level === 'error').map((d) => [d.code, d.at, d.message]);

describe('the settings of each role before it starts', () => {
  it('are said as they are resolved, with what is a default, in the CLI as in the launch box', async () => {
    const p = await preview('discuss', { coders: ['claude', 'codex'] });
    expect(said(p)).toEqual({
      agent_a: 'model (default) · effort high · profile (default)',
      agent_b: 'model (default) · effort (from its profile) · profile (default)',
      synthesize: 'reuses agent_a, with its model, effort and profile',
    });
    const text = formatPreview(p);
    const box = previewLines(p).join('\n');
    for (const s of Object.values(said(p))) {
      expect(text).toContain(s);
      expect(box).toContain(s);
    }
  });

  it('are those of a project agent, and it says where flags of its own may say otherwise', async () => {
    const p = await preview('discuss', { roles: { agent_a: 'mine', agent_b: 'flags' } });
    expect(said(p)).toMatchObject({ agent_a: 'model opus · effort low · profile (default)', agent_b: 'model (default) · effort (default) · profile (default) · its extra_args may say otherwise' });
  });

  it('of an open pane are not known here, and it says so', async () => {
    const p = await preview('discuss', { attach: true });
    for (const s of Object.values(said(p))) expect(s).toBe('model, effort and profile as its pane was started, not set by rex-wf');
  });

  it('are words only: the plan is the same without them, and a preview of an older rex-wf still shows', async () => {
    const p = await preview('pair');
    expect(p.plan_sha).toBe(planSha(JSON.parse(JSON.stringify(p))));
    expect(JSON.stringify(p.roles)).not.toMatch(/model|effort|default/);
    const old = JSON.parse(JSON.stringify(p));
    delete old.agents;
    expect(previewLines(old).join('\n')).not.toContain('model');
  });
});

describe('--model, --effort and --profile', () => {
  it('set one thing of one role, over its agent, in what is validated, hashed and started', async () => {
    const plain = await preview('pair');
    const p = await preview('pair', { models: { coder: 'opus' }, efforts: { reviewer: 'xhigh' } });
    expect(p.ok).toBe(true);
    expect(p.plan_sha).not.toBe(plain.plan_sha);
    expect(p.agents.coder).toMatchObject({ model: 'opus', effort: 'high' });
    expect(p.agents.reviewer).toMatchObject({ provider: 'agy', effort: 'xhigh' });
    expect(node(p.workflow_json!, 'coder').agent).toEqual({ use: 'coder', model: 'opus' });
    expect(said(p)).toEqual({ coder: 'model opus · effort high · profile (default)', reviewer: 'model (default) · effort xhigh · profile (default)' });
    // Over a project agent too, whose file stays as it is.
    const mine = await preview('solo', { roles: { worker: 'mine' }, efforts: { worker: 'max' } });
    expect(mine.agents.worker).toMatchObject({ model: 'opus', effort: 'max', mode: 'manual' });
  });

  it('are for the step that goes on in the same session as well, so its session can still be reused', async () => {
    const p = await preview('discuss', { coders: ['agy', 'codex'], models: { agent_a: 'neon', agent_b: 'gpt-6' }, efforts: { agent_a: 'high' }, profiles: { agent_b: 'deep' } });
    expect(errors(p)).toEqual([]);
    expect(p.agents.synthesize).toEqual(p.agents.agent_a);
    expect(p.agents.agent_b).toMatchObject({ provider: 'codex', model: 'gpt-6', native: 'deep' });
    const team = generateWorkflow('team', { models: { reviewer: 'opus' } });
    expect(node(team, 'resolve_conflicts').agent).toEqual(node(team, 'reviewer').agent);
  });

  it('reach a single agent among several with the same definition', async () => {
    const p = await preview('panel', { coders: ['claude', 'claude'], models: { panel_2: 'opus' } });
    expect([p.agents.panel_1!.model, p.agents.panel_2!.model, p.agents.synthesize!.model]).toEqual([undefined, 'opus', undefined]);
  });

  it('refuse an effort for Codex, whichever way it was chosen, and say how to give it one', async () => {
    for (const opts of [{ coders: ['claude', 'codex'] }, { roles: { agent_b: 'coded' } }]) {
      const p = await preview('discuss', { ...opts, efforts: { agent_b: 'high' } });
      expect(p.ok).toBe(false);
      expect(errors(p)).toEqual([['bad_options', 'agent_b', expect.stringMatching(/^--effort agent_b=high: codex takes its effort from a profile only.*model_reasoning_effort = "high".*--profile agent_b=<name>$/)]]);
      expect(p.diagnostics.map((d) => d.code)).not.toContain('effort_ignored');
    }
    let err = '';
    expect(await runNew(['solo', '--coders', 'codex', '--effort', 'worker=high'], { repo, cwd: repo, env: { REX_WF_PROVIDERS: 'codex' }, out: () => {}, err: (s) => void (err += s) })).toBe(2);
    expect(err).toContain('--profile worker=<name>');
  });

  it('refuse an effort or a profile that there is not', async () => {
    expect(errors(await preview('solo', { efforts: { worker: 'silly' } }))).toEqual([['bad_effort', 'worker', expect.stringContaining('low, medium, high')]]);
    expect(errors(await preview('solo', { coders: ['codex'], profiles: { worker: 'nope' } }))).toEqual([['native_not_found', 'worker', expect.stringContaining('nope')]]);
  });

  it.each([
    ['an unknown role', 'pair', { models: { nope: 'x' } }, /^--model nope: pair has no role "nope" \(roles: coder, reviewer\)$/],
    ['a step that is no agent', 'pair', { models: { test: 'x' } }, /^--model test: pair has no role/],
    ['an open pane', 'discuss', { attach: true, models: { agent_a: 'x' } }, /^--model agent_a: this agent runs already in an open pane.*change them there$/],
    ['a synthesis in an open pane', 'panel', { attach: true, efforts: { synthesize: 'high' } }, /^--effort synthesize: this agent runs already in an open pane/],
    ['a step in the session of another', 'discuss', { profiles: { synthesize: 'x' } }, /^--profile synthesize: agent_a does this step too, in the same session; use --profile agent_a=x$/],
    ['who resolves conflicts', 'team', { models: { resolve_conflicts: 'x' } }, /use --model reviewer=x$/],
    ['nothing', 'solo', { models: { worker: '' } }, /^--model worker: "" is no model$/],
    ['another flag', 'solo', { models: { worker: '--yolo' } }, /^--model worker: "--yolo" is no model$/],
  ] as const)('refuse %s', async (_n, name, opts, says) => {
    const p = await preview(name, opts as never);
    expect(errors(p)).toEqual([['bad_options', undefined, expect.stringMatching(says)]]);
  });

  it('leave what a new synthesizer of open agents gets to them', () => {
    const wf = generateWorkflow('panel', { attach: true, synthesizer: 'new', models: { synthesize: 'opus' } });
    expect(node(wf, 'synthesize').agent).toEqual({ use: 'claude', model: 'opus' });
  });

  it('go through the command line and back, and are for templates only', () => {
    const args = ['template:discuss', '--model=agent_a=a=b', '--model=agent_b=c', '--effort=agent_a=high', '--profile=agent_b=deep'];
    const { opts } = parseLaunchArgs(args);
    expect(opts).toEqual({ models: { agent_a: 'a=b', agent_b: 'c' }, efforts: { agent_a: 'high' }, profiles: { agent_b: 'deep' } });
    expect(previewArgs({ kind: 'template', name: 'discuss', opts })).toEqual(args);
    expect(() => parseLaunchArgs(['solo', '--model', 'opus'])).toThrow('--model must be KEY=VALUE');
    const file = path.join(tmp, 'saved.json');
    fs.writeFileSync(file, '{}');
    expect(() => resolveSource(repo, file, opts)).toThrow(/--model, --effort and --profile apply to templates only/);
  });

  it('are written by `new`, which other templates and workflows without them do not notice', async () => {
    let out = '';
    expect(await runNew(['discuss', '--model', 'agent_a=opus', '--effort', 'agent_a=max'], { repo, cwd: repo, env: { REX_WF_PROVIDERS: 'claude,agy' }, out: (s) => void (out += s), err: () => {} })).toBe(0);
    for (const id of ['agent_a', 'synthesize']) expect(node(JSON.parse(out), id).agent).toEqual({ use: 'agent_a', model: 'opus', effort: 'max' });
    expect(generateWorkflow('discuss', { models: {}, efforts: {} })).toEqual(generateWorkflow('discuss'));
  });
});

describe('how long a discussion may go on', () => {
  it('is said with its default too, and how often it can be opened again', async () => {
    const [plain, six, solo] = [await preview('discuss'), await preview('discuss', { maxRounds: 6 }), await preview('solo')];
    expect(discussionLines(plain)).toEqual(['at most 4 rounds (the default; --max-rounds sets it) before synthesize; "Run another round" at gate can reopen it 2 times, for up to 4 rounds each']);
    expect(discussionLines(six)).toEqual(['at most 6 rounds before synthesize; "Run another round" at gate can reopen it 2 times, for up to 6 rounds each']);
    expect(discussionLines(solo)).toEqual([]);
    expect(formatPreview(plain)).toContain('\ndiscussion: at most 4 rounds');
    expect(previewLines(plain).join('\n')).toContain('\nDiscussion: at most 4 rounds');
  });
});

describe('--expect-plan', () => {
  it('is printed whole and on its own line, once a preview is ready, next to what it does not cover', async () => {
    const p = await preview('solo');
    const lines = formatPreview(p).split('\n');
    expect(lines.filter((l) => l.startsWith('--expect-plan='))).toEqual([`--expect-plan=${p.plan_sha}`]);
    expect(formatPreview(p)).toContain('not the text of the task');
    const not = await preview('discuss', { attach: true });
    expect(not.ok).toBe(false);
    expect(formatPreview(not)).not.toContain('--expect-plan=');
  });

  it('takes that and nothing else; only another whole one is a plan that changed', async () => {
    const p = await preview('solo');
    expect(() => checkExpectedPlan(p, p.plan_sha)).not.toThrow();
    const thrown = (sha: string) => { try { checkExpectedPlan(p, sha); } catch (e) { return e as Error & { code: number }; } throw new Error('it was taken'); };
    expect(thrown('0'.repeat(64))).toMatchObject({ code: 3, message: expect.stringMatching(/^the launch plan changed/) });
    for (const [sha, what] of [[p.plan_sha.slice(0, 12), '12 hex digits'], [`${p.plan_sha}0`, '65 hex digits'], [p.plan_sha.toUpperCase(), '64 hex digits'], ['g'.repeat(64), 'no plan_sha'], ['', 'no plan_sha']] as const) {
      const e = thrown(sha);
      expect(e).toMatchObject({ code: 2, message: expect.stringContaining('needs the full 64-character plan_sha that rex-wf preview prints') });
      expect(e.message).toContain(`this is ${what}`);
      expect(e.message).not.toContain('changed');
    }
  });
});

describe('the command line', () => {
  const cli = (args: string[], cwd = tmp) => {
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'claude,agy,codex', REX_WF_STATE_DIR: path.join(tmp, 'state'), REX_WF_REX_BIN: '/nonexistent/rex' };
    delete env.REX_WF_NODE;
    return spawnSync(BIN, args, { cwd, env, encoding: 'utf8' });
  };

  it.each(['run', 'preview', 'new', 'status', 'validate', 'canvas', 'recover', 'resume', 'refs', 'notify', 'daemon'])('%s --help says how it is used, starts nothing, and needs no repository', (cmd) => {
    for (const flag of cmd === 'run' ? ['--help', '-h'] : ['--help']) {
      const r = cli([cmd, flag]);
      expect([r.status, r.stderr]).toEqual([0, '']);
      expect(r.stdout).toMatch(new RegExp(`^usage:[^]*\\b${cmd}\\b`));
    }
    expect(fs.existsSync(path.join(tmp, 'state'))).toBe(false);
  });

  it('says in the help of run, preview and new how to give a role its own settings', () => {
    for (const cmd of ['run', 'preview', 'new']) {
      const { stdout } = cli([cmd, '--help']);
      for (const s of ['--model', '--effort', '--profile', '.rex-wf/agents/', '--role agent_a=']) expect(stdout, `${cmd} ${s}`).toContain(s);
    }
  });

  it('refuses a task that is given twice, before anything is started', () => {
    const file = path.join(tmp, 'task.txt');
    fs.writeFileSync(file, 'one');
    for (const cmd of ['run', 'preview']) {
      const r = cli([cmd, 'solo', '--input', 'two', '--input-file', file], repo);
      expect([r.status, r.stderr.trim()]).toEqual([2, 'rex-wf: --input and --input-file both give the task: use one of them']);
    }
    expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs'))).toBe(false);
  });

  it('a short --expect-plan starts nothing and does not claim that the plan changed', () => {
    const r = cli(['run', 'template:solo', '--input', 'x', '--expect-plan=0123456789ab'], repo);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('full 64-character plan_sha');
    expect(r.stderr).not.toContain('changed');
    expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs'))).toBe(false);
  });
});
