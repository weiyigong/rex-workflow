/**
 * M5b launch preview: buildPreview over temp git repos with injected provider detection and a fake
 * pane probe (no Rex server, no daemon, no agents), plus the shared preview/run flag parser.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import {
  type PaneProbe,
  buildPreview,
  checkAttachSlots,
  checkExpectedPlan,
  formatPreview,
  parseLaunchArgs,
  planSha,
  previewArgs,
  previewWithWorkflow,
  refusalCode,
  resolveSource,
  runPreviewCli,
  testCmdParam,
} from '../../src/cli/preview.ts';
import { readJson } from '../../src/engine/fsutil.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import type { ProviderProbe } from '../../src/engine/providers/detect.ts';
import { createRun } from '../../src/engine/reconciler.ts';
import { PROVIDERS, type Provider } from '../../src/schema/agents.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { redactSecrets, redactUrl } from '../../src/schema/redact.ts';
import { adapterFor } from '../../src/engine/providers/index.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import type { LaunchPreview } from '../../src/cli/preview.ts';

const BIN = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
let tmp = '';
let state = '';
const savedState = process.env.REX_WF_STATE_DIR;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-preview-'));
  state = path.join(tmp, 'state');
  fs.mkdirSync(state);
  process.env.REX_WF_STATE_DIR = state;
});

afterAll(() => {
  if (savedState === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = savedState;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let seq = 0;
function repo(opts: { commit?: boolean } = {}): string {
  const dir = path.join(tmp, `repo-${++seq}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  if (opts.commit !== false) {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  }
  return fs.realpathSync(dir);
}

const only = (...ps: Provider[]) => (): ProviderProbe[] => PROVIDERS.map((provider) => ({ provider, installed: ps.includes(provider), path: null }));

/** A pane probe that must not be used. */
const noRex: PaneProbe = {
  blockExists: async () => {
    throw new Error('Rex was asked');
  },
  process: async () => {
    throw new Error('Rex was asked');
  },
};

function fakeRex(panes: Record<string, string | null>): PaneProbe & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    blockExists: async (b) => (calls.push(`exists ${b}`), b in panes),
    process: async (b) => (calls.push(`process ${b}`), { foreground: panes[b] ? { name: panes[b]! } : null }),
  };
}

/** Every file under `dir` (including .git) with its bytes hashed. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

const codes = (p: { diagnostics: { code: string; level: string }[] }, level?: string) => p.diagnostics.filter((d) => !level || d.level === level).map((d) => d.code);
const template = (name: Parameters<typeof generateWorkflow>[0], opts = {}) => ({ kind: 'template' as const, name: name as never, opts });

describe('what a run executes and may change', () => {
  const slackWebhook = ['https://hooks.slack.com/services', 'T00000000', 'B00000000', 'abcdefghijklmnopqrstuvwx'].join('/');
  const githubToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
  const wf = (over: object = {}) => ({
    version: 1, name: 'fx', params: { cmd: 'make all' },
    agents: { bot: { provider: 'codex', mode: 'auto' }, shy: { provider: 'claude', mode: 'manual' } },
    workspace_setup: { commands: ['npm ci --registry https://bob:hunter2@npm.test'], copy_untracked: ['.env'] },
    notifications: [{ id: 'web', events: ['finish'], target: { type: 'webhook', url: slackWebhook, headers: { Authorization: 'Bearer hunter2' } } }],
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'build', type: 'shell', cwd: 'repo', cmd: '{{params.cmd}} && rm -rf dist' },
      { id: 'push', type: 'shell', cwd: 'integration', cmd: 'curl -H "Authorization: Bearer hunter2" -u me:hunter2 --token hunter2 https://x.test?api_key=hunter2', env: { API_TOKEN: 'hunter2' } },
      { id: 'a', type: 'agent', agent: 'bot', prompt: 'x' }, { id: 'b', type: 'agent', agent: 'shy', prompt: 'x' },
      { id: 'done', type: 'end' },
    ],
    edges: [{ from: 'start.out', to: 'build' }, { from: 'build.ok', to: 'push' }, { from: 'push.ok', to: 'a' }, { from: 'a.done', to: 'b' }, { from: 'b.done', to: 'done' }],
    ...over,
  });
  const look = async (raw: object = wf()) => {
    const r = repo();
    fs.writeFileSync(path.join(r, 'w.json'), JSON.stringify(raw));
    return buildPreview({ repo: r, source: { kind: 'file', path: path.join(r, 'w.json') }, detect: only('codex', 'claude'), rex: noRex });
  };

  it('is told in the CLI and in the launch box: commands and where they run, setup, permissions, hooks', async () => {
    const p = await look();
    expect(p.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    expect(p.summary).toContain('no managed merge');
    for (const text of [formatPreview(p), previewLines(p).join('\n')]) {
      expect(text).toContain('build: make all && rm -rf dist');
      expect(text).toMatch(/build: .* · in .*(checkout|repo)/);
      expect(text).toMatch(/push: .*integration.*with API_TOKEN/);
      expect(text).toContain('runs npm ci');
      expect(text).toContain('copies .env from your checkout');
      expect(text).toMatch(/a: auto, works without asking \(.*-/);
      expect(text).toContain('b: manual, asks');
      expect(text).toMatch(/web on finish/);
      expect(text).toContain('not the text of the task');
      expect(text).not.toMatch(/report only/i);
      for (const secret of ['hunter2', 'abcdefghijklmnopqrstuvwx']) expect(text).not.toContain(secret);
    }
  });

  it('is in --json by value, where a secret is only in the workflow itself', async () => {
    const { effects } = await look();
    expect(effects).toMatchObject({ commands: [{ node: 'build', cwd: 'repo' }, { node: 'push', cwd: 'integration', env: ['API_TOKEN'] }], setup: { copy_untracked: ['.env'] }, agents: [{ node: 'a', mode: 'auto' }, { node: 'b', mode: 'manual' }] });
    expect(JSON.stringify(effects)).not.toContain('hunter2');
  });

  it('changes the plan that is confirmed, but the text of the task does not', async () => {
    const r = repo();
    const file = path.join(r, 'w.json');
    const sha = async (raw: object) => (fs.writeFileSync(file, JSON.stringify(raw)), planSha(await buildPreview({ repo: r, source: { kind: 'file', path: file }, detect: only('codex', 'claude'), rex: noRex })));
    const was = await sha(wf());
    fs.writeFileSync(path.join(r, 'TASK.md'), 'other text');
    expect(await sha(wf())).toBe(was);
    expect(await sha(wf({ workspace_setup: { commands: ['npm ci'], copy_untracked: [] } }))).not.toBe(was);
  });

  it.each([
    ['curl -H "Authorization: Bearer s3cretvalue" https://x.test', 'Authorization: ***'],
    ["curl -H 'X-Api-Key: s3cretvalue' https://x.test", 'X-Api-Key: ***'],
    ['TOKEN=s3cretvalue make', 'TOKEN=*** make'],
    ['tool --password s3cretvalue --verbose', '--password *** --verbose'],
    ['git push https://me:s3cretvalue@git.test/x.git', 'https://***@git.test/x.git'],
    ['curl https://x.test/a?token=s3cretvalue&b=1', 'token=***&b=1'],
    [`echo ${githubToken}`, 'echo ***'],
  ])('%s is shown without its secret', (cmd, shows) => {
    expect(redactSecrets(cmd)).toContain(shows);
    expect(redactSecrets(cmd)).not.toMatch(/s3cretvalue|ghp_/);
  });

  it.each(['curl -H "Authorization: Bearer $TOKEN" https://x.test', 'tool --token {{params.token}}', 'npm test -- --grep author', 'make all && rm -rf dist'])('%s has none, and stays as it is', (cmd) => {
    expect(redactSecrets(cmd)).toBe(cmd);
  });

  it.each([
    ['curl -H "Authorization: Custom s3cretvalue id=s3cretvalue" x', 'curl -H "Authorization: ***" x'],
    ['curl -H "Authorization: Digest username=\\"s3cretvalue\\", response=\\"s3cretvalue\\"" x', 'curl -H "Authorization: ***" x'],
    ['curl -H "Authorization: Bearer "s3cretvalue x', 'curl -H "Authorization: ***" x'],
    ["curl -H 'Cookie: a=s3cretvalue; b=s3cretvalue' x && rm -rf dist", "curl -H 'Cookie: ***' x && rm -rf dist"],
    ['Set-Cookie: a=s3cretvalue; b=s3cretvalue', 'Set-Cookie: ***'],
    ['Authorization: Custom s3cretvalue s3cretvalue', 'Authorization: ***'],
    ['tool --api-key="s3cretvalue s3cretvalue" x', 'tool --api-key=*** x'],
    ['TOKEN=s3cretvalue\\ s3cretvalue make', 'TOKEN=*** make'],
    ['docker run -e "TOKEN=s3cretvalue s3cretvalue" img', 'docker run -e "TOKEN=***" img'],
    ["sh -c 'tool --token '\\''s3cretvalue s3cretvalue'\\'' && rm -rf dist'", "sh -c 'tool --token *** && rm -rf dist'"],
    ['sh -c "TOKEN=s3cretvalue make all"', 'sh -c "TOKEN=*** make all"'],
    ['echo $(tool --token s3cretvalue)', 'echo $(tool --token ***)'],
    [`curl -d '{"token":"s3cretvalue","n":1}' x`, `curl -d '{"token":"***","n":1}' x`],
    ['curl https://x.test/a?api-secret=s3cretvalue&page=2&x-goog-signature=s3cretvalue', 'curl https://x.test/a?api-secret=***&page=2&x-goog-signature=***'],
    ['curl https://x.test/a?key=s3cretvalue#top', 'curl https://x.test/a?key=***#top'],
    ['curl https://hooks.x.test/hooks/catch/s3cretvalue', 'curl https://hooks.x.test/hooks/***/***'],
  ])('%s keeps nothing of it, and hides nothing else', (cmd, shows) => {
    expect(redactSecrets(cmd)).toBe(shows);
    expect(redactSecrets(shows)).toBe(shows);
  });

  it.each(['tool --author bob --design x --signal TERM', 'docker login --password-stdin x.test', "echo don't", 'tool --token $(pass show x) -v', `echo "a \\"b\\" $c" 'd e'`])('%s names no secret', (cmd) => {
    expect(redactSecrets(cmd)).toBe(cmd);
  });

  const step = (over: object, params: Record<string, string> = {}) => wf({
    params, nodes: [{ id: 'start', type: 'start' }, { id: 'push', type: 'shell', cwd: 'integration', role: 'test', ...over }, { id: 'also', type: 'shell', cwd: 'integration', ...over }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'push' }, { from: 'push.ok', to: 'also' }, { from: 'also.ok', to: 'done' }], agents: {}, notifications: [],
  });
  const everything = (p: LaunchPreview) => [formatPreview(p), previewLines(p).join('\n'), p.summary, ...p.diagnostics.map((d) => d.message), JSON.stringify([p.effects, p.tests.nodes, p.tests.cmd, p.tests.reason])];

  it.each<[string, object, Record<string, string>, string]>([
    ['a param whose name says that it is secret', { argv: ['tool', '{{params.api_token}}'] }, { api_token: 'HIDE_THIS' }, 'tool ***'],
    ['one within a word', { cmd: 'tool x{{params.db_password}}y | tee log' }, { db_password: 'HIDE_THIS' }, 'tool x***y | tee log'],
    ['a flag of a step that tests nothing', { cmd: 'true --token HIDE_THIS' }, {}, 'true --token ***'],
    ['the same with a param', { argv: ['true', '{{params.cookie}}'] }, { cookie: 'HIDE_THIS' }, 'true ***'],
    ['one in a param that is a whole command', { cmd: '{{params.cmd}}' }, { cmd: 'tool --token "HIDE_THIS HIDE_THIS"' }, 'tool --token ***'],
    ['a command within an argument', { argv: ['sh', '-c', "tool --token 'HIDE_THIS HIDE_THIS'"] }, {}, "sh -c 'tool --token ***'"],
  ])('%s is in nothing that is shown of a launch', async (_what, over, params, shows) => {
    const p = await look(step(over, params));
    expect(p.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    expect(p.tests.nodes.map((t) => t.cmd)).toEqual([shows]);
    expect(p.effects!.commands.map((c) => c.command)).toEqual([shows, shows]);
    for (const text of everything(p)) expect(text).not.toContain('HIDE_THIS');
    if (p.tests.status === 'skipped') expect(p.diagnostics.find((d) => d.code === 'tests_skipped')?.message).toContain(JSON.stringify(shows));
    // What is run is not touched.
    expect(JSON.stringify(p.workflow_json)).toContain('HIDE_THIS');
  });

  it('a param that is changed is shown without its value if its name says that it is secret', async () => {
    const r = repo();
    fs.writeFileSync(path.join(r, 'w.json'), JSON.stringify(step({ cmd: 'x {{params.api_token}} {{params.n}}' }, { api_token: '', n: '1' })));
    const p = await buildPreview({ repo: r, source: { kind: 'file', path: path.join(r, 'w.json') }, params: { api_token: 'HIDE THIS', n: '2' }, detect: only('codex'), rex: noRex });
    expect(formatPreview(p)).toContain('param api_token=***\nparam n=2');
    for (const text of everything(p)) expect(text).not.toMatch(/HIDE|THIS\b/);
    expect(p.params.effective.api_token).toBe('HIDE THIS');
  });

  it('what is known of a command is shown, also when only the run knows the rest', async () => {
    const p = await look(step({ cmd: '{{params.op}} {{run.id}}' }, { op: 'make publish' }));
    expect(p.tests).toMatchObject({ status: 'planned', cmd: 'make publish {{run.id}}' });
    expect(p.effects!.commands[0]!.command).toBe('make publish {{run.id}}');
    expect(formatPreview(p)).not.toContain('params.op');
  });

  it.each([[true, 'no managed merge'], [false, 'report only']])('a run that only notifies, with the hook on: %s', async (enabled, says) => {
    for (const target of [{ type: 'command', argv: ['./tell.sh'] }, { type: 'webhook', url: 'https://x.test/h' }]) {
      const p = await look(wf({ nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }], agents: {}, notifications: [{ id: 'web', enabled, events: ['finish'], target }] }));
      expect(p.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
      expect(p.summary).toContain(says);
      for (const text of [formatPreview(p), previewLines(p).join('\n')]) expect(text.includes('report only')).toBe(!enabled);
    }
  });

  it.each(PROVIDERS.flatMap((provider) => (['auto', 'manual'] as const).flatMap((mode) => [undefined, 'mine'].map((native) => ({ provider, mode, native })))))('$provider, $mode, as $native: the permissions that are shown are those of the launch', async (a) => {
    vi.stubEnv('REX_WF_FAKE_AGENT', 'x'); // no agent of this machine is asked about
    const p = await look(wf({ agents: { bot: a }, nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'agent', agent: 'bot', prompt: 'x' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'done' }] })).finally(() => vi.unstubAllEnvs());
    expect(codes(p, 'error').filter((c) => c !== 'provider_not_installed')).toEqual([]);
    const { grants } = p.effects!.agents[0]!;
    const argv = adapterFor(a.provider).launchArgv({ bin: '/b/rex-wf', pointer: 'P', nodesDir: '/r/nodes', cwd: '/c', sessionId: 'S', agent: p.agents.a!, instructionsFile: null });
    const real = (x: string) => x.replace('<run>/nodes', '/r/nodes').replace('<checkout>', '/c').replace('rex-wf', '/b/rex-wf');
    // Every grant is in the launch as it stands, and nothing in the launch that grants something is left out.
    let rest = argv.join('\0');
    for (const g of grants) {
      expect(rest).toContain(g.args.map(real).join('\0'));
      rest = rest.replace(g.args.map(real).join('\0'), '');
      for (const text of [formatPreview(p), previewLines(p).join('\n')]) expect(text).toContain(g.says);
    }
    expect(rest).not.toMatch(/--(?:add-dir|allowedTools|settings|profile|agent|mode|permission-mode|approve|sandbox|dangerously)/);
    expect(grants.some((g) => g.says === 'works without asking')).toBe(a.mode === 'auto');
    expect(grants.some((g) => g.says.includes('mine'))).toBe(!!a.native);
  });

  it('the address of a webhook shows where it is, and not what lets one in', () => {
    expect(redactUrl(slackWebhook)).toBe('https://hooks.slack.com/services/***/***/***');
    expect(redactUrl('https://u:p@x.test/hook?key=abc')).toBe('https://x.test/hook?key=***');
    expect(redactUrl('no address')).toBe('***');
  });
});

describe('buildPreview — templates', () => {
  it('solo with only codex: summary, roles, tests, landing, workflow_json', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(true);
    expect(p.version).toBe(1);
    expect(p.summary).toBe('Codex · new worktree · tests skipped · approval before merge to main');
    expect(p.source).toEqual({ kind: 'template', name: 'solo', file: null });
    expect(p.workflow).toEqual({ name: 'solo', lands_code: true });
    expect(p.base).toEqual({ branch: 'main', sha: git(r, 'rev-parse', 'HEAD') });
    expect(p.providers.used).toEqual(['codex']);
    expect(p.providers.missing).toEqual([]);
    expect(p.roles).toEqual([{ node: 'worker', provider: 'codex', agent: 'worker', placement: 'worktree', session: 'new', slot: null }]);
    expect(p.attach).toEqual([]);
    expect(p.tests).toMatchObject({ node: 'test', cmd: 'true', status: 'skipped' });
    expect(codes(p)).toEqual(['tests_skipped']);
    expect(p.diagnostics[0]!.message).toMatch(/^tests: SKIPPED, no test command \(test_cmd="true"\); .*--param test_cmd=/);
    expect(p.landing).toEqual({ gate: 'land_gate', target_branch: 'main' });
    expect(p.params).toEqual({ declared: { test_cmd: 'true' }, effective: { test_cmd: 'true' } });
    expect(p.workflow_json).toStrictEqual(generateWorkflow('solo', { providers: ['codex'] }));
    expect(p.args).toEqual(['template:solo']);
  });

  it('is side-effect free: the repo stays byte-identical and the state dir empty', async () => {
    const r = repo();
    const before = tree(r);
    const exclude = fs.readFileSync(path.join(r, '.git', 'info', 'exclude'), 'utf8');
    for (const name of ['solo', 'pair', 'team', 'race', 'lead', 'panel'] as const) {
      await buildPreview({ repo: r, source: template(name), params: name === 'panel' ? {} : { test_cmd: 'make test' }, detect: only('codex'), rex: noRex });
    }
    await buildPreview({ repo: r, source: template('discuss', { attach: true }), detect: only('codex'), rex: noRex });
    expect(tree(r)).toEqual(before);
    expect(fs.existsSync(path.join(r, '.rex-wf'))).toBe(false);
    expect(fs.readFileSync(path.join(r, '.git', 'info', 'exclude'), 'utf8')).toBe(exclude);
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it('fresh repo with no commits: no_commits error, sha null', async () => {
    const r = repo({ commit: false });
    const p = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(false);
    expect(p.base).toEqual({ branch: 'main', sha: null });
    expect(codes(p, 'error')).toEqual(['no_commits']);
    expect(p.workflow_json).not.toBeNull();
  });

  it('outside a git repo: not_a_repo', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'plain-'));
    const p = await buildPreview({ repo: dir, source: template('panel'), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(false);
    expect(codes(p, 'error')).toEqual(['not_a_repo']);
    expect(p.base).toEqual({ branch: null, sha: null });
  });

  it('pair / panel / team / race / lead summaries', async () => {
    const r = repo();
    const s = async (name: Parameters<typeof generateWorkflow>[0], opts = {}, params = {}) =>
      (await buildPreview({ repo: r, source: template(name, opts), params, detect: only('codex'), rex: noRex })).summary;
    expect(await s('pair')).toBe('Codex coder + Codex reviewer · new worktree · tests skipped · approval before merge to main');
    expect(await s('panel')).toBe('3 panelists + synthesis (Codex) · no managed merge');
    expect(await s('discuss')).toBe('Codex + Codex talk in new panes · no managed merge');
    expect(await s('team', {}, { test_cmd: 'pnpm test' })).toBe('planner (Codex) + 2 coders (Codex) + reviewer (Codex) · new worktrees · tests: pnpm test · approval before merge to main');
    expect(await s('race', { coders: ['codex'] })).toBe('1 coder race (Codex) + judge (Codex) · new worktree · tests skipped · approval before merge to main');
    expect(await s('lead')).toBe('lead (Codex) + researcher (Codex) + 2 helpers (Codex) · new worktrees · tests skipped · approval before merge to main');
  });

  it('discuss --attach with no bindings: unbound slots are errors, Rex is not asked', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: template('discuss', { attach: true }), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(false);
    expect(p.summary).toBe('2 agents talk in open panes · no managed merge');
    expect(p.attach).toEqual([
      { slot: 'agent_a', nodes: ['agent_a', 'synthesize'], block_id: null, status: 'unbound', foreground: null },
      { slot: 'agent_b', nodes: ['agent_b'], block_id: null, status: 'unbound', foreground: null },
    ]);
    expect(codes(p, 'error')).toEqual(['attach_unbound', 'attach_unbound']);
    expect(p.diagnostics.map((d) => d.message).join('\n')).toMatch(/--bind agent_b=<block_id>/);
    expect(p.roles.map((x) => x.placement)).toEqual(['attach', 'attach', 'attach']);
    expect(p.providers.used).toEqual([]);
    expect(p.tests.status).toBe('none');
    expect(p.landing).toBeNull();
    expect(refusalCode(p)).toBe(2);
  });

  it('discuss --attach checks each bound pane', async () => {
    const r = repo();
    const rex = fakeRex({ b1: 'codex', b2: 'zsh' });
    const p = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b1', agent_b: 'b2', ghost: 'b3' }, detect: only('codex'), rex });
    expect(p.attach.map((a) => [a.slot, a.block_id, a.status, a.foreground])).toEqual([
      ['agent_a', 'b1', 'ok', 'codex'],
      ['agent_b', 'b2', 'shell', 'zsh'],
    ]);
    expect(codes(p, 'error').sort()).toEqual(['attach_not_agent', 'attach_unknown_slot']);
    const two = fakeRex({ b1: 'codex', b2: 'zsh', b4: '/opt/bin/codex' });
    const ok = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b1', agent_b: 'b4' }, detect: only(), rex: two });
    expect(ok.ok).toBe(true); // attached panes need no installed CLI
    const gone = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b9', agent_b: 'b1' }, detect: only('codex'), rex });
    expect(gone.attach[0]!.status).toBe('missing');
    expect(codes(gone, 'error')).toEqual(['attach_missing']);
    expect(p.args).toEqual(['template:discuss', '--attach', '--bind=agent_a=b1', '--bind=agent_b=b2', '--bind=ghost=b3']);
  });

  it('one pane bound to both slots is an attach_duplicate error (run refuses it with exit 2)', async () => {
    const r = repo();
    const rex = fakeRex({ b1: 'claude' });
    const p = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b1', agent_b: 'b1' }, detect: only('claude'), rex });
    expect(p.ok).toBe(false);
    expect(p.attach.map((a) => [a.slot, a.status])).toEqual([
      ['agent_a', 'ok'],
      ['agent_b', 'duplicate'],
    ]);
    expect(p.diagnostics.filter((d) => d.level === 'error')).toEqual([
      { level: 'error', code: 'attach_duplicate', message: '--bind agent_b=b1: that pane is already bound to slot agent_a; each slot needs its own pane', at: 'agent_b' },
    ]);
    expect(refusalCode(p)).toBe(2);
    expect(rex.calls.filter((c) => c === 'process b1')).toHaveLength(1); // one Rex answer per block
  });

  it('a template slot follows the agent running in its pane; --role or a saved workflow that disagrees is attach_wrong_agent', async () => {
    const r = repo();
    const rex = fakeRex({ cx: 'codex', ag: '/usr/local/bin/agy', vim: 'vim' });
    // All three installed: the template default would be claude + agy.
    const p = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'cx', agent_b: 'ag' }, detect: only('claude', 'agy', 'codex'), rex });
    expect(p.ok).toBe(true);
    expect(p.roles.map((x) => [x.node, x.provider])).toEqual([
      ['agent_a', 'codex'],
      ['agent_b', 'agy'],
      ['synthesize', 'codex'],
    ]);
    expect(p.args).toEqual(['template:discuss', '--attach', '--bind=agent_a=cx', '--bind=agent_b=ag']); // run derives the same
    // An explicit --role wins, so the pane is checked against it.
    const forced = await buildPreview({ repo: r, source: template('discuss', { attach: true, roles: { agent_a: 'claude' } }), bindings: { agent_a: 'cx', agent_b: 'ag' }, detect: only('claude', 'agy', 'codex'), rex });
    expect(forced.attach.map((a) => a.status)).toEqual(['wrong_agent', 'ok']);
    expect(forced.diagnostics.find((d) => d.code === 'attach_wrong_agent')).toMatchObject({
      level: 'error',
      at: 'agent_a',
      message: '--bind agent_a=cx: that pane runs codex, not a claude agent (agent_a, synthesize are claude); pick a claude pane or change the agent',
    });
    expect(refusalCode(forced)).toBe(2);
    // A pane running no known agent keeps the template's agent and is refused.
    const other = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'vim', agent_b: 'ag' }, detect: only('claude', 'agy', 'codex'), rex });
    expect(codes(other, 'error')).toEqual(['attach_wrong_agent']);
    // A saved workflow stays as written.
    const file = path.join(r, 'd.json');
    fs.writeFileSync(file, JSON.stringify(generateWorkflow('discuss', { attach: true })));
    const saved = await buildPreview({ repo: r, source: { kind: 'file', path: file }, bindings: { agent_a: 'cx', agent_b: 'ag' }, detect: only('claude', 'agy', 'codex'), rex });
    expect(saved.attach.map((a) => a.status)).toEqual(['wrong_agent', 'ok']);
  });

  it('detached HEAD: a code-landing workflow is refused (it could never land); a report-only one is fine', async () => {
    const r = repo();
    git(r, 'checkout', '-q', '--detach');
    const p = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(false);
    expect(p.base.branch).toBeNull();
    expect(codes(p, 'error')).toEqual(['detached_head']);
    expect(p.diagnostics.find((d) => d.code === 'detached_head')!.message).toMatch(/detached HEAD .*check out that branch first/);
    const panel = await buildPreview({ repo: r, source: template('panel'), detect: only('codex'), rex: noRex });
    expect(panel.ok).toBe(true);
  });

  it('REX_WF_PROVIDERS (real detection only): unknown names warn; naming none says so instead of "on PATH"', async () => {
    const r = repo();
    const saved = process.env.REX_WF_PROVIDERS;
    try {
      process.env.REX_WF_PROVIDERS = 'Codex bogus';
      const p = await buildPreview({ repo: r, source: template('solo'), rex: noRex });
      expect(p.ok).toBe(true);
      expect(p.providers.used).toEqual(['codex']);
      expect(p.diagnostics.find((d) => d.code === 'providers_override')).toMatchObject({ level: 'warning', message: expect.stringMatching(/ignoring "bogus"/) });
      process.env.REX_WF_PROVIDERS = 'bogus';
      const none = await buildPreview({ repo: r, source: template('solo'), rex: noRex });
      expect(none.diagnostics.find((d) => d.code === 'provider_not_installed')!.message).toMatch(/REX_WF_PROVIDERS="bogus" names no known agent CLI/);
    } finally {
      if (saved === undefined) delete process.env.REX_WF_PROVIDERS;
      else process.env.REX_WF_PROVIDERS = saved;
    }
  });

  it('--param: planned tests, baked into the template; unknown params are errors', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: template('solo'), params: { test_cmd: 'pnpm test' }, detect: only('codex'), rex: noRex });
    expect(p.tests).toMatchObject({ status: 'planned', cmd: 'pnpm test' });
    expect(codes(p)).toEqual([]);
    expect((p.workflow_json as { params: unknown }).params).toEqual({ test_cmd: 'pnpm test' });
    expect(p.params).toEqual({ declared: { test_cmd: 'true' }, effective: { test_cmd: 'pnpm test' } });
    const bad = await buildPreview({ repo: r, source: template('panel'), params: { test_cmd: 'x' }, detect: only('codex'), rex: noRex });
    expect(codes(bad, 'error')).toEqual(['unknown_param']);
    expect(refusalCode(bad)).toBe(2);
  });

  it('provider_not_installed for an explicit uninstalled coder; no CLI at all keeps the defaults', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: template('race', { coders: ['codex', 'agy'] }), detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(false);
    expect(p.providers).toMatchObject({ used: ['codex', 'agy'], missing: ['agy'] });
    expect(p.diagnostics.find((d) => d.code === 'provider_not_installed')).toMatchObject({ level: 'error', at: 'coder_2' });
    expect(refusalCode(p)).toBe(1);
    const none = await buildPreview({ repo: r, source: template('solo'), detect: only(), rex: noRex });
    expect(none.workflow_json).toStrictEqual(generateWorkflow('solo'));
    expect(none.diagnostics.find((d) => d.code === 'provider_not_installed')!.message).toMatch(/no agent CLI found on PATH/);
  });

  it('bad template flags become a bad_options error', async () => {
    const p = await buildPreview({ repo: repo(), source: template('pair', { plan: true }), detect: only('codex'), rex: noRex });
    expect(codes(p, 'error')).toEqual(['bad_options']);
    expect(p.workflow_json).toBeNull();
  });
});

describe('buildPreview — saved workflows', () => {
  it('previews a file as written (params are run-time), with --layout', async () => {
    const r = repo();
    const file = path.join(r, '.rex-wf', 'workflows', 'mine.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const wf = generateWorkflow('pair', { coders: ['codex'] });
    fs.writeFileSync(file, JSON.stringify(wf));
    const p = await buildPreview({ repo: r, source: { kind: 'file', path: file }, params: { test_cmd: 'npm test' }, layout: 'tabs', detect: only('codex'), rex: noRex });
    expect(p.ok).toBe(true);
    expect(p.source).toEqual({ kind: 'file', name: 'mine', file });
    expect(p.summary).toBe('Codex coder + Codex reviewer · new worktree · tests: npm test · approval before merge to main');
    expect(p.workflow_json).toStrictEqual({ ...wf, layout: 'tabs' });
    expect(p.args).toEqual([file, '--param=test_cmd=npm test', '--layout=tabs']);
  });

  it('a non-template workflow gets a generic summary; bad JSON is an error', async () => {
    const r = repo();
    const file = path.join(r, 'x.json');
    const wf = generateWorkflow('panel', { coders: ['codex', 'agy'] });
    fs.writeFileSync(file, JSON.stringify({ ...wf, name: 'my review' }));
    const p = await buildPreview({ repo: r, source: { kind: 'file', path: file }, detect: only('codex', 'agy', 'claude'), rex: noRex });
    expect(p.summary).toBe('3 agents (Codex, Agy, Claude) · no managed merge');
    fs.writeFileSync(file, '{nope');
    const bad = await buildPreview({ repo: r, source: { kind: 'file', path: file }, detect: only('codex'), rex: noRex });
    expect(codes(bad, 'error')).toEqual(['invalid_json']);
  });
});

describe('resolveSource', () => {
  it('saved workflow first, then template; prefixes force the kind', () => {
    const r = repo();
    expect(resolveSource(r, 'solo')).toEqual({ kind: 'template', name: 'solo', opts: {} });
    const file = path.join(r, '.rex-wf', 'workflows', 'solo.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    expect(resolveSource(r, 'solo')).toEqual({ kind: 'file', path: file });
    expect(resolveSource(r, 'workflow:solo')).toEqual({ kind: 'file', path: file });
    expect(resolveSource(r, 'template:solo', { coders: ['codex'] })).toEqual({ kind: 'template', name: 'solo', opts: { coders: ['codex'] } });
    expect(() => resolveSource(r, 'solo', { coders: ['codex'] })).toThrow(/template:solo/);
    expect(() => resolveSource(r, 'template:nope')).toThrow(/unknown template/);
    expect(() => resolveSource(r, 'nope')).toThrow(/not found/);
  });

  it('a file in the current folder named like a template never shadows it', () => {
    const r = repo();
    const cwd = process.cwd();
    try {
      process.chdir(r);
      fs.writeFileSync(path.join(r, 'race'), 'not json');
      fs.writeFileSync(path.join(r, 'mine'), '{}');
      expect(resolveSource(r, 'race')).toEqual({ kind: 'template', name: 'race', opts: {} });
      expect(() => resolveSource(r, 'workflow:race')).toThrow(/workflow "race" not found in/);
      expect(resolveSource(r, './race')).toEqual({ kind: 'file', path: path.join(r, 'race') });
      expect(resolveSource(r, 'mine')).toEqual({ kind: 'file', path: path.join(r, 'mine') }); // not a template name: a path
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('previewArgs / parseLaunchArgs', () => {
  it('round-trips every source flag', () => {
    const opts = { coders: ['codex', 'agy'], roles: { judge: 'claude' }, gates: ['plan'], plan: true, attach: true };
    const args = previewArgs({ kind: 'template', name: 'race', opts }, undefined, { test_cmd: 'a=b c' }, { agent_a: 'blk-1' }, 'tabs', { replies: '/r' });
    expect(args[0]).toBe('template:race');
    const a = parseLaunchArgs([...args, '--input', 'task', '--run-id=r1']);
    expect(a).toEqual({ spec: 'template:race', opts, params: { test_cmd: 'a=b c' }, bindings: { agent_a: 'blk-1' }, files: { replies: '/r' }, layout: 'tabs', input: 'task', runId: 'r1', json: false, last: false });
    expect(previewArgs('workflow:mine')).toEqual(['workflow:mine']);
  });

  it('rejects bad flags as usage errors', () => {
    for (const bad of [['solo', '--nope'], ['a', 'b'], ['solo', '--layout', 'grid'], ['solo', '--param', 'x'], ['solo', '--coders', 'a,'], ['solo', '--gates', '']]) {
      expect(() => parseLaunchArgs(bad), bad.join(' ')).toThrow(expect.objectContaining({ code: 2 }));
    }
  });
});

describe('checkAttachSlots', () => {
  it('collects slots without asking Rex when nothing is bound', async () => {
    const wf = WorkflowSchema.parse(generateWorkflow('discuss', { attach: true }));
    const { attach, diagnostics } = await checkAttachSlots(wf, {}, () => noRex);
    expect(attach.map((a) => a.status)).toEqual(['unbound', 'unbound']);
    expect(diagnostics.map((d) => d.message)).toEqual([
      'attach slot agent_a is not bound to a pane: --bind agent_a=<block_id>',
      'attach slot agent_b is not bound to a pane: --bind agent_b=<block_id>',
    ]);
  });
});

describe('run starts exactly the preview', () => {
  it('the frozen workflow is workflow_json, validated', async () => {
    const r = repo();
    const { preview, workflow, agents } = await previewWithWorkflow({ repo: r, source: template('team', { coders: ['codex'] }), params: { test_cmd: 'make check' }, detect: only('codex'), rex: noRex });
    expect(preview.ok).toBe(true);
    const v = validateWorkflow(preview.workflow_json);
    expect(workflow).toStrictEqual(v.workflow);
    await createRun({ repo: r, runId: 'pv-run-1', workflow: workflow!, agents, source: null, input: 'x', params: { test_cmd: 'make check' }, bindings: {}, worktreesRoot: path.join(tmp, 'wt') });
    const frozen = readJson<{ workflow: unknown; source: unknown }>(new RunPaths(r, 'pv-run-1').frozenWorkflow)!;
    // Without a default that an older daemon would not know.
    const older = JSON.parse(JSON.stringify(v.workflow)) as { nodes: { type: string; result_mode?: string }[] };
    for (const n of older.nodes) if (n.type === 'shell') delete n.result_mode;
    delete (older as { notifications?: unknown }).notifications;
    expect(frozen.workflow).toStrictEqual(older);
    expect(WorkflowSchema.parse(frozen.workflow)).toStrictEqual(v.workflow);
    expect(frozen.source).toBeNull();
    fs.rmSync(path.join(state, 'runs.json'), { force: true });
    fs.rmSync(path.join(state, 'runs.json.lock'), { force: true });
  });
});

/** solo with a second test step `smoke` (cmd as given) in front of `test`. */
function twoTests(smokeCmd: string, testCmd = '{{params.test_cmd}}', smokeLast = false): Record<string, any> {
  const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
  const test = wf.nodes.find((n: { id: string }) => n.id === 'test');
  test.cmd = testCmd;
  const smoke = { ...test, id: 'smoke', cmd: smokeCmd };
  wf.nodes.splice(wf.nodes.indexOf(test) + (smokeLast ? 1 : 0), 0, smoke);
  wf.edges = wf.edges.map((e: { from: string; to: string }) => (e.from === 'integrate.ok' ? { ...e, to: 'smoke' } : e));
  wf.edges.push({ from: 'smoke.ok', to: 'test' }, { from: 'smoke.fail', to: 'worker', loop: true, max_traversals: 3, on_exhausted: 'blocked' });
  return wf;
}

describe('every test step is previewed', () => {
  const file = (r: string, wf: unknown) => {
    const f = path.join(r, `wf-${++seq}.json`);
    fs.writeFileSync(f, JSON.stringify(wf));
    return { kind: 'file' as const, path: f };
  };

  it('a no-op step in front of a real test: planned, no acknowledgment warning, both steps listed', async () => {
    const r = repo();
    for (const smokeLast of [false, true]) {
      const p = await buildPreview({ repo: r, source: file(r, twoTests('true', '{{params.test_cmd}}', smokeLast)), params: { test_cmd: 'npm test' }, detect: only('codex'), rex: noRex });
      expect(p.ok).toBe(true);
      expect(p.tests).toMatchObject({ node: 'test', cmd: 'npm test', status: 'planned' });
      expect(p.tests.nodes.map((t) => [t.node, t.cmd, t.status])).toEqual(
        smokeLast
          ? [
              ['test', 'npm test', 'planned'],
              ['smoke', 'true', 'skipped'],
            ]
          : [
              ['smoke', 'true', 'skipped'],
              ['test', 'npm test', 'planned'],
            ],
      );
      expect(codes(p)).toEqual([]);
      expect(p.summary).toMatch(/· tests: npm test ·/);
      expect(formatPreview(p)).toMatch(/smoke: skipped \(no-op "true"\)/);
    }
  });

  it('two real steps are both shown; all no-op steps are skipped; no step is none', async () => {
    const r = repo();
    const both = await buildPreview({ repo: r, source: file(r, twoTests('make lint')), params: { test_cmd: 'npm test' }, detect: only('codex'), rex: noRex });
    expect(both.tests.status).toBe('planned');
    expect(both.tests.nodes.map((t) => t.status)).toEqual(['planned', 'planned']);
    expect(both.summary).toMatch(/· tests: make lint; npm test ·/);
    const none = await buildPreview({ repo: r, source: file(r, twoTests(':')), detect: only('codex'), rex: noRex });
    expect(none.tests).toMatchObject({ status: 'skipped', node: 'test' });
    expect(codes(none)).toEqual(['tests_skipped']);
    expect(none.diagnostics[0]!.message).toMatch(/--param test_cmd=/);
    const panel = await buildPreview({ repo: r, source: template('panel'), detect: only('codex'), rex: noRex });
    expect(panel.tests).toEqual({ node: null, cmd: null, status: 'none', reason: 'no test step', nodes: [], editable: [] });
  });

  // Verifier finding: Home's and the editor's confirmation box showed only the first command (the
  // summary cuts the joined list at 40 characters), so a second real step appeared nowhere.
  it('the launch confirmation box lists every test step', async () => {
    const r = repo();
    const long = 'pnpm vitest run --reporter=verbose --coverage packages/core';
    const p = await buildPreview({ repo: r, source: file(r, twoTests(long, 'make e2e-against-production-db')), detect: only('codex'), rex: noRex });
    const lines = previewLines(p);
    expect(lines).toContain(`  smoke: ${long}`);
    expect(lines).toContain('  test: make e2e-against-production-db');
    expect(lines).toContain('Tests: 2 test steps run at the integrated commit before landing');
    const one = await buildPreview({ repo: r, source: template('solo'), params: { test_cmd: 'npm test' }, detect: only('codex'), rex: noRex });
    expect(previewLines(one)).toContain('Tests: npm test');
  });

  // Codex re-review: the aggregate's representative step (the first planned one) decided which
  // command Home and Lua offered for editing; a fixed `make lint` in front of `{{params.test_cmd}}`
  // (default `true`) took the setting away.
  it('tests.editable lists every param-only test step, whatever step stands for the aggregate', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: file(r, twoTests('make lint')), detect: only('codex'), rex: noRex });
    expect(p.tests).toMatchObject({ node: 'smoke', cmd: 'make lint', status: 'planned' });
    expect(p.tests.editable).toEqual([{ node: 'test', param: 'test_cmd', declared: 'true' }]);
    // Workflow order, independent of status; `make {{params.suite}}` is not editable as a whole.
    const wf = twoTests('{{params.smoke_cmd}}', '{{params.test_cmd}}');
    wf.params.smoke_cmd = ':';
    const both = await buildPreview({ repo: r, source: file(r, wf), params: { test_cmd: 'npm test' }, detect: only('codex'), rex: noRex });
    expect(both.tests.editable).toEqual([
      { node: 'smoke', param: 'smoke_cmd', declared: ':' },
      { node: 'test', param: 'test_cmd', declared: 'true' },
    ]);
    const part = twoTests('make {{params.test_cmd}}', 'make lint');
    const none = await buildPreview({ repo: r, source: file(r, part), detect: only('codex'), rex: noRex });
    expect(none.tests.editable).toEqual([]);
    const panel = await buildPreview({ repo: r, source: template('panel'), detect: only('codex'), rex: noRex });
    expect(panel.tests.editable).toEqual([]);
  });

  // Codex re-review (P3) follow-up: Lua labelled a reusing worktree agent as sharing the target's
  // worktree, but Home/editor (previewLines) and `rex-wf preview` (formatPreview) still said
  // "new worktree" / "worktree", though the engine runs it in the target's checkout (SPEC §2.5).
  it('a node reusing another node\'s session is shown sharing that node\'s checkout, everywhere', async () => {
    const r = repo();
    const p = await buildPreview({ repo: r, source: template('solo'), detect: only('claude', 'codex'), rex: noRex });
    p.roles.push(
      { ...p.roles[0]!, node: 'fixer', provider: 'claude', agent: 'claude', placement: 'worktree', session: 'reuse:worker' },
      { ...p.roles[0]!, node: 'notes', provider: 'claude', agent: 'claude', placement: 'scratch', session: 'reuse:worker' },
      { ...p.roles[0]!, node: 'alt', provider: 'claude', agent: 'claude', placement: 'worktree', session: 'fork:worker' },
    );
    const lines = previewLines(p).map((l) => l.trim());
    expect(lines).toContain("fixer   Claude · shares worker's worktree · continues its session");
    expect(lines).toContain("notes   Claude · scratch · shares worker's checkout · continues its session");
    expect(lines).toContain('alt     Claude · new worktree · session fork:worker');
    const text = formatPreview(p).split('\n').map((l) => l.trim());
    expect(text).toContain("fixer   claude  shares worker's worktree  session reuse:worker");
    expect(text).toContain("notes   claude  scratch, shares worker's checkout  session reuse:worker");
    expect(text).toContain('alt     claude  worktree  session fork:worker');
  });

  it('testCmdParam: only a command that is exactly one param reference is "the test command"', () => {
    expect(testCmdParam('{{params.test_cmd}}')).toBe('test_cmd');
    expect(testCmdParam(' {{ params.test_cmd }}\n')).toBe('test_cmd');
    for (const cmd of ['make {{params.suite}}', '{{params.a}} {{params.b}}', '{{params.a}}{{params.a}}', '{{run.input}}', 'true', '']) expect(testCmdParam(cmd), cmd).toBeNull();
  });
});

describe('plan_sha binds a confirmation to the launch plan', () => {
  it('same inputs give the same sha; params, repo agents, bindings and the base commit change it', async () => {
    const r = repo();
    const a = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    const b = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(a.plan_sha).toMatch(/^[0-9a-f]{64}$/);
    expect(b.plan_sha).toBe(a.plan_sha);
    expect(planSha(a)).toBe(a.plan_sha);
    expect(planSha(JSON.parse(JSON.stringify(a)))).toBe(a.plan_sha); // what a JSON consumer hands back
    const tested = await buildPreview({ repo: r, source: template('solo'), params: { test_cmd: 'npm test' }, detect: only('codex'), rex: noRex });
    expect(tested.plan_sha).not.toBe(a.plan_sha);
    const claude = await buildPreview({ repo: r, source: template('solo'), detect: only('claude'), rex: noRex });
    expect(claude.plan_sha).not.toBe(a.plan_sha); // an inferred provider is part of the plan

    // A saved workflow naming a repo agent: editing .rex-wf/agents/mine.json changes the plan.
    const wf = path.join(r, 'mine.json');
    fs.writeFileSync(wf, JSON.stringify(generateWorkflow('solo', { coders: ['mine'] })));
    fs.mkdirSync(path.join(r, '.rex-wf', 'agents'), { recursive: true });
    const agentFile = path.join(r, '.rex-wf', 'agents', 'mine.json');
    fs.writeFileSync(agentFile, JSON.stringify({ provider: 'codex', mode: 'auto' }));
    const m1 = await buildPreview({ repo: r, source: { kind: 'file', path: wf }, detect: only('codex'), rex: noRex });
    expect(m1.ok).toBe(true);
    expect(m1.agents).toMatchObject({ worker: { provider: 'codex', mode: 'auto' } });
    fs.writeFileSync(agentFile, JSON.stringify({ provider: 'codex', mode: 'auto', model: 'o3' }));
    const m2 = await buildPreview({ repo: r, source: { kind: 'file', path: wf }, detect: only('codex'), rex: noRex });
    expect(m2.plan_sha).not.toBe(m1.plan_sha);

    // Bindings.
    const rex = fakeRex({ b1: 'codex', b2: 'codex', b3: 'codex' });
    const d1 = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b1', agent_b: 'b2' }, detect: only('codex'), rex });
    const d2 = await buildPreview({ repo: r, source: template('discuss', { attach: true }), bindings: { agent_a: 'b1', agent_b: 'b3' }, detect: only('codex'), rex });
    expect(d1.ok && d2.ok).toBe(true);
    expect(d2.plan_sha).not.toBe(d1.plan_sha);

    // Base commit.
    fs.writeFileSync(path.join(r, 'b.txt'), 'more\n');
    git(r, 'add', 'b.txt');
    git(r, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more');
    const moved = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(moved.plan_sha).not.toBe(a.plan_sha);
  });

  // Codex re-review: the definition holds only the instructions file's path, so editing the file
  // after the confirmation left plan_sha unchanged while the agent would read the new text.
  it('instructions_digests: a file-backed agent\'s instructions are part of the plan', async () => {
    const r = repo();
    const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
    wf.agents.worker.instructions_file = 'prompts/worker.md';
    delete wf.agents.worker.instructions;
    const f = path.join(r, 'fileinstr.json');
    fs.writeFileSync(f, JSON.stringify(wf));
    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
    // A missing file: no digest and no new diagnostic (the agent is told it is missing, as before).
    const missing = await buildPreview({ repo: r, source: { kind: 'file', path: f }, detect: only('codex'), rex: noRex });
    expect(missing.ok).toBe(true);
    expect(missing.instructions_digests).toEqual({});
    fs.mkdirSync(path.join(r, 'prompts'));
    fs.writeFileSync(path.join(r, 'prompts', 'worker.md'), 'Be careful.\n');
    const p1 = await buildPreview({ repo: r, source: { kind: 'file', path: f }, detect: only('codex'), rex: noRex });
    expect(p1.instructions_digests).toEqual({ worker: sha('Be careful.\n') });
    expect(p1.plan_sha).not.toBe(missing.plan_sha);
    expect(planSha(JSON.parse(JSON.stringify(p1)))).toBe(p1.plan_sha);
    fs.writeFileSync(path.join(r, 'prompts', 'worker.md'), 'Delete everything.\n');
    const p2 = await buildPreview({ repo: r, source: { kind: 'file', path: f }, detect: only('codex'), rex: noRex });
    expect(p2.instructions_digests).toEqual({ worker: sha('Delete everything.\n') });
    expect(p2.plan_sha).not.toBe(p1.plan_sha);
    // Inline instructions are already in the definition: no digest.
    const inline = await buildPreview({ repo: r, source: template('solo'), detect: only('codex'), rex: noRex });
    expect(inline.instructions_digests).toEqual({});
  });

  it('checkExpectedPlan: a match passes; a stale sha is exit 3 with the new human preview', async () => {
    const p = await buildPreview({ repo: repo(), source: template('solo'), detect: only('codex'), rex: noRex });
    expect(() => checkExpectedPlan(p, undefined)).not.toThrow();
    expect(() => checkExpectedPlan(p, p.plan_sha)).not.toThrow();
    let e: unknown;
    try {
      checkExpectedPlan(p, 'f'.repeat(64));
    } catch (x) {
      e = x;
    }
    expect(e).toMatchObject({ code: 3, message: expect.stringMatching(/^the launch plan changed since it was confirmed/) });
    expect((e as Error).message).toContain(formatPreview(p).trimEnd());
  });

  it('bin/rex-wf run with a stale --expect-plan refuses with exit 3 and creates nothing; preview ignores the flag', () => {
    const r = repo();
    const before = tree(r);
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: state, REX_WF_REX_BIN: '/nonexistent/rex' };
    delete env.REX_WF_FAKE_AGENT;
    delete env.REX_WF_NODE;
    const pv = spawnSync(BIN, ['preview', 'template:solo', '--json', '--expect-plan=abc'], { cwd: r, env, encoding: 'utf8' });
    expect(pv.status).toBe(0);
    const sha = JSON.parse(pv.stdout).plan_sha as string;
    fs.writeFileSync(path.join(r, 'b.txt'), 'more\n');
    git(r, 'add', 'b.txt');
    git(r, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more');
    const moved = tree(r);
    const run = spawnSync(BIN, ['run', 'template:solo', `--expect-plan=${sha}`, '--input', 'x'], { cwd: r, env, encoding: 'utf8' });
    expect(run.status).toBe(3);
    expect(run.stderr.startsWith('rex-wf: the launch plan changed since it was confirmed')).toBe(true);
    expect(run.stderr).toMatch(/tests: SKIPPED/);
    expect(run.stderr).toMatch(/\nready\n/);
    expect(tree(r)).toEqual(moved);
    expect(before).not.toEqual(moved);
    expect(fs.readdirSync(state)).toEqual([]);
  });
});

describe('native agents are checked whatever REX_WF_PROVIDERS says', () => {
  it('a missing codex profile is native_not_found with the override and with injected detection; REX_WF_FAKE_AGENT bypasses', async () => {
    const r = repo();
    const home = fs.mkdtempSync(path.join(tmp, 'codex-home-'));
    const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
    wf.agents.worker.native = 'nope';
    const f = path.join(r, 'native.json');
    fs.writeFileSync(f, JSON.stringify(wf));
    const saved = { p: process.env.REX_WF_PROVIDERS, c: process.env.CODEX_HOME, f: process.env.REX_WF_FAKE_AGENT };
    const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    try {
      process.env.CODEX_HOME = home;
      delete process.env.REX_WF_FAKE_AGENT;
      process.env.REX_WF_PROVIDERS = 'codex';
      const viaOverride = await buildPreview({ repo: r, source: { kind: 'file', path: f }, rex: noRex });
      expect(codes(viaOverride, 'error')).toEqual(['native_not_found']);
      const injected = await buildPreview({ repo: r, source: { kind: 'file', path: f }, detect: only('codex'), rex: noRex });
      expect(codes(injected, 'error')).toEqual(['native_not_found']);
      fs.writeFileSync(path.join(home, 'nope.config.toml'), '');
      expect((await buildPreview({ repo: r, source: { kind: 'file', path: f }, rex: noRex })).ok).toBe(true);
      fs.rmSync(path.join(home, 'nope.config.toml'));
      process.env.REX_WF_FAKE_AGENT = '1';
      expect((await buildPreview({ repo: r, source: { kind: 'file', path: f }, rex: noRex })).ok).toBe(true);
    } finally {
      restore('REX_WF_PROVIDERS', saved.p);
      restore('CODEX_HOME', saved.c);
      restore('REX_WF_FAKE_AGENT', saved.f);
    }
  });

  it('agy native agents are not checked when agy is not really on PATH', async () => {
    const r = repo();
    const wf = generateWorkflow('solo', { coders: ['agy'] }) as Record<string, any>;
    wf.agents.worker.native = 'nope';
    const f = path.join(r, 'native-agy.json');
    fs.writeFileSync(f, JSON.stringify(wf));
    // A PATH with git only (no agy).
    const bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
    fs.symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), path.join(bin, 'git'));
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = bin;
      const p = await buildPreview({ repo: r, source: { kind: 'file', path: f }, detect: only('agy'), rex: noRex });
      expect(codes(p, 'error')).toEqual([]);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe('rex-wf preview CLI', () => {
  it('large --json output survives a slow pipe (drained before exit)', () => {
    const r = repo();
    const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
    wf.agents.worker.instructions = 'x'.repeat(200_000);
    const f = path.join(r, 'big.json');
    fs.writeFileSync(f, JSON.stringify(wf));
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: state, REX_WF_REX_BIN: '/nonexistent/rex', BIN, F: f };
    delete env.REX_WF_FAKE_AGENT;
    const res = spawnSync('/bin/sh', ['-c', '"$BIN" preview "$F" --json | { sleep 1; cat; }; echo "exit=$?"'], { cwd: r, env, encoding: 'utf8', maxBuffer: 1 << 24 });
    const out = res.stdout.slice(0, res.stdout.lastIndexOf('exit='));
    const p = JSON.parse(out);
    expect(p.ok).toBe(true);
    expect(p.workflow_json.agents.worker.instructions).toHaveLength(200_000);
  });

  // Verifier finding: draining stdout before exit made a reader that stops early (`| head -c 10`)
  // crash the CLI with an unhandled `write EPIPE` stack trace and exit 1.
  it('a reader that closes early ends it quietly (no EPIPE crash)', () => {
    const r = repo();
    const wf = generateWorkflow('solo', { coders: ['codex'] }) as Record<string, any>;
    wf.agents.worker.instructions = 'x'.repeat(200_000);
    const f = path.join(r, 'big.json');
    fs.writeFileSync(f, JSON.stringify(wf));
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: state, REX_WF_REX_BIN: '/nonexistent/rex', BIN, F: f };
    delete env.REX_WF_FAKE_AGENT;
    const res = spawnSync('/bin/sh', ['-c', '"$BIN" preview "$F" --json 2>"$F.err" | head -c 10 >/dev/null; echo "exit=$?"; cat "$F.err"'], { cwd: r, env, encoding: 'utf8', maxBuffer: 1 << 24 });
    expect(res.stdout).not.toMatch(/EPIPE|Error/);
    // The pipe's status is head's: report rex-wf's own exit code (the preview's, 0 = ready) on stderr.
    const own = spawnSync('/bin/sh', ['-c', '{ "$BIN" preview "$F" --json; echo "rc=$?" >&2; } | head -c 10 >/dev/null'], { cwd: r, env, encoding: 'utf8', maxBuffer: 1 << 24 });
    expect(own.stderr).not.toMatch(/EPIPE/);
    expect(own.stderr).toMatch(/rc=0/);
  });


  it('--json prints the preview; exit 1 when not ready', async () => {
    const r = repo();
    let out = '';
    const code = await runPreviewCli(['template:solo', '--json'], { cwd: r, out: (s) => (out += s), detect: only('codex'), rex: noRex });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toStrictEqual(JSON.parse(JSON.stringify(await buildPreview({ repo: r, source: template('solo'), detect: only('codex') }))));
    out = '';
    expect(await runPreviewCli(['discuss', '--attach'], { cwd: r, out: (s) => (out += s), detect: only('codex'), rex: noRex })).toBe(1);
    expect(out).toMatch(/2 agents talk in open panes · no managed merge/);
    expect(out).toMatch(/attach agent_a \(agent_a, synthesize\): unbound/);
    expect(out).toMatch(/not ready\n$/);
  });

  it('bin/rex-wf: preview and a refused run write nothing (REX_WF_PROVIDERS=codex)', () => {
    const r = repo();
    const before = tree(r);
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: state, REX_WF_REX_BIN: '/nonexistent/rex' };
    delete env.REX_WF_FAKE_AGENT;
    delete env.REX_WF_NODE;
    const pv = spawnSync(BIN, ['preview', 'pair', '--json'], { cwd: r, env, encoding: 'utf8' });
    expect(pv.status).toBe(0);
    expect(JSON.parse(pv.stdout).summary).toBe('Codex coder + Codex reviewer · new worktree · tests skipped · approval before merge to main');
    const run = spawnSync(BIN, ['run', 'discuss', '--attach', '--bind', 'agent_a=blk', '--input', 'x'], { cwd: r, env, encoding: 'utf8' });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/--bind agent_b=<block_id>/);
    expect(run.stderr).toMatch(/not starting discuss/);
    const unknown = spawnSync(BIN, ['run', 'template:solo', '--param', 'nope=1'], { cwd: r, env, encoding: 'utf8' });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toMatch(/unknown param "nope"/);
    expect(tree(r)).toEqual(before);
    expect(fs.readdirSync(state)).toEqual([]);
  });
});
