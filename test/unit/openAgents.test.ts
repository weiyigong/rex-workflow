/**
 * 3a.3: `panel --attach` (numbered slots that follow the panes, a chosen synthesizer) and attach-only
 * report runs outside Git, whose artifacts stay out of the launch folder.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { choiceArgs, choiceFor, lastChoice, rememberChoice } from '../../src/cli/choices.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import { type PaneProbe, buildPreview, planSha } from '../../src/cli/preview.ts';
import { startedAtOf } from '../../src/engine/eventLog.ts';
import { stopRunOffline, RunHost, createRun } from '../../src/engine/reconciler.ts';
import type { ProviderProbe } from '../../src/engine/providers/detect.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { findRunRepo, readRunsIndex, reserveRunId, runPathsOf } from '../../src/engine/runsIndex.ts';
import { PROVIDERS, type Provider } from '../../src/schema/agents.ts';
import { gitNeeds } from '../../src/schema/gitNeeds.ts';
import { parseWorkflowOrThrow } from '../../src/schema/validate.ts';

const BIN = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
let tmp = '';
let state = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER', 'CODEX_HOME', 'ANTIGRAVITY_APP_DATA_DIR'];

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-open-')));
  state = path.join(tmp, 'state');
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.REX_WF_FAKE_AGENT;
  Object.assign(process.env, {
    REX_WF_STATE_DIR: state,
    REX_WF_REX_BIN: '/nonexistent/rex',
    REX_WF_REX_SERVER: '/nonexistent/rex.sock',
    CODEX_HOME: path.join(tmp, 'codex-home'),
    ANTIGRAVITY_APP_DATA_DIR: path.join(tmp, 'agy-data'),
  });
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Raw = Record<string, any>;
let seq = 0;
/** A plain folder holding what a parent like ~/Projects does: another project and an instructions file. */
function plainDir(): string {
  const dir = path.join(tmp, `plain-${++seq}`);
  fs.mkdirSync(path.join(dir, 'other-project'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'SECRET-INSTRUCTIONS\n');
  return dir;
}
function gitRepo(dir = path.join(tmp, `repo-${++seq}`)): string {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return dir;
}
const files = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
const only = (...ps: Provider[]) => (): ProviderProbe[] => PROVIDERS.map((provider) => ({ provider, installed: ps.includes(provider), path: null }));
const probe = (panes: Record<string, string>): PaneProbe => ({ blockExists: async (b) => b in panes, process: async (b) => ({ foreground: panes[b] ? { name: panes[b]! } : null }) });
const PANES = { p1: 'codex', p2: 'claude', p3: 'agy' };
const BIND3 = { panel_1: 'p1', panel_2: 'p2', panel_3: 'p3' };
const panel = (opts = {}) => ({ kind: 'template' as const, name: 'panel' as const, opts: { attach: true, ...opts } });
const preview = (repo: string, source: Parameters<typeof buildPreview>[0]['source'], bindings: Record<string, string> = {}) =>
  buildPreview({ repo, source, bindings, detect: only('claude'), rex: probe(PANES) });

describe('panel --attach', () => {
  it('has a numbered slot per agent; the synthesis reuses the first pane unless told otherwise', () => {
    const slots = (o = {}) => (generateWorkflow('panel', { attach: true, ...o }) as Raw).nodes.filter((n: Raw) => n.type === 'agent').map((n: Raw) => [n.id, n.target ?? n.workspace, n.slot, n.agent]);
    expect(slots({ coders: ['agy', 'codex'] })).toEqual([['panel_1', 'attach', 'panel_1', 'agy'], ['panel_2', 'attach', 'panel_2', 'codex'], ['synthesize', 'attach', 'panel_1', 'agy']]);
    expect(slots({ coders: ['agy', 'codex'], synthesizer: 'panel_2' }).at(-1)).toEqual(['synthesize', 'attach', 'panel_2', 'codex']);
    expect(slots({ coders: ['agy', 'codex'], synthesizer: 'new', roles: { synthesize: 'codex' } }).at(-1)).toEqual(['synthesize', 'scratch', undefined, 'codex']);
    expect(slots({ roles: { panel_2: 'claude' } }).map((x: string[]) => x[3])).toEqual(['claude', 'claude', 'codex', 'claude']);
    for (const synthesizer of ['panel_1', 'new']) parseWorkflowOrThrow(generateWorkflow('panel', { attach: true, synthesizer }), {});
  });

  it('a reusing synthesis is told which answer is its own, and the report says so', () => {
    const text = (o = {}) => JSON.stringify(generateWorkflow('panel', { attach: true, ...o }));
    expect(text({ synthesizer: 'panel_2' })).toMatch(/One of the submissions \(panel_2\) is your own.*Synthesis by:\*\* panel_2, one of the panelists/);
    expect(text({ synthesizer: 'new' })).not.toMatch(/is your own|Synthesis by/);
  });

  it('refuses slots and synthesizers this panel does not have', () => {
    const gen = (o: object) => () => generateWorkflow('panel', { attach: true, coders: ['claude', 'codex'], ...o });
    expect(gen({ synthesizer: 'panel_3' })).toThrow(/"panel_3" is not one of this panel's open agents \(panel_1, panel_2\) or "new"/);
    expect(gen({ roles: { panel_3: 'claude' } })).toThrow(/this panel has 2 open agents/);
    expect(gen({ roles: { synthesize: 'codex' } })).toThrow(/pass --synthesizer new/);
    expect(() => generateWorkflow('panel', { roles: { panel_1: 'claude' } })).toThrow(/has no role "panel_1"/); // new panes: --coders
  });

  it('preview: the panes alone say how many panelists there are and which agent each one is', async () => {
    const p = await preview(gitRepo(), panel(), BIND3);
    expect(p.diagnostics.map((d) => [d.level, d.code])).toEqual([['warning', 'synthesis_bias']]);
    expect(p.ok).toBe(true);
    expect(p.roles.map((r) => [r.node, r.provider, r.slot])).toEqual([['panel_1', 'codex', 'panel_1'], ['panel_2', 'claude', 'panel_2'], ['panel_3', 'agy', 'panel_3'], ['synthesize', 'codex', 'panel_1']]);
    expect(p.summary).toBe('3 open agents + synthesis (Codex, reuses panel_1) · no managed merge');
    expect(p.args).toEqual(['template:panel', '--attach', '--bind=panel_1=p1', '--bind=panel_2=p2', '--bind=panel_3=p3']);
    // The panes win over --coders (as for discuss), --role over both.
    const q = await preview(gitRepo(), panel({ coders: ['claude', 'claude'], roles: { panel_1: 'claude' }, synthesizer: 'new' }), { panel_1: 'p1', panel_2: 'p3' });
    expect(q.roles.map((r) => [r.provider, r.placement])).toEqual([['claude', 'attach'], ['agy', 'attach'], ['claude', 'scratch']]);
    expect(q.diagnostics.map((d) => d.code)).toEqual(['attach_wrong_agent']); // and no bias notice for a new synthesizer
  });

  it('a gap in the bound slots is an unbound slot, never a smaller panel', async () => {
    const p = await preview(gitRepo(), panel(), { panel_1: 'p1', panel_3: 'p3' });
    expect(p.attach.map((a) => a.status)).toEqual(['ok', 'unbound', 'ok']);
    expect(p.ok).toBe(false);
  });

  it('the remembered choice keeps the agents and the synthesizer, never a pane', () => {
    const repo = path.join(tmp, 'chosen');
    rememberChoice(repo, choiceFor(repo, panel({ coders: ['codex', 'agy'], synthesizer: 'panel_2' })));
    expect(choiceArgs(lastChoice(repo)!)).toEqual(['template:panel', '--coders=codex,agy', '--attach', '--synthesizer=panel_2']);
    expect(fs.readFileSync(path.join(state, 'choices.json'), 'utf8')).not.toMatch(/bind|block/);
  });
});

describe('what needs a Git repository', () => {
  it('every template that starts agents does; attached discuss and panel do not', () => {
    const needs = (name: string, o = {}) => gitNeeds(parseWorkflowOrThrow(generateWorkflow(name, o), { forkProviders: ['claude'] }).workflow).length > 0;
    for (const t of TEMPLATE_NAMES) expect(needs(t), t).toBe(true);
    expect([needs('discuss', { attach: true }), needs('panel', { attach: true }), needs('panel', { attach: true, synthesizer: 'new' })]).toEqual([false, false, true]);
  });

  it('custom graphs: plain shells, gates and reports are fine; integration, landing and spawned agents are not', () => {
    const wf = (nodes: Raw[]) => gitNeeds({ nodes: nodes as never }).map((n) => n.why);
    expect(wf([{ id: 'a', type: 'agent', target: 'attach' }, { id: 's', type: 'shell', cwd: 'repo', role: 'normal' }, { id: 'g', type: 'gate', show: [{ node: 'a', artifact: 'output' }] }])).toEqual([]);
    expect(wf([
      { id: 'a', type: 'agent', target: 'spawn', workspace: 'shared' },
      { id: 'b', type: 'agent', target: 'spawn', session: 'reuse:a' },
      { id: 's', type: 'shell', cwd: 'integration', role: 'test' },
      { id: 'l', type: 'shell', cwd: 'repo', role: 'land' },
      { id: 'g', type: 'gate', show: ['integration_diff'] },
    ])).toEqual(['starts an agent in the main checkout', 'continues the agent a starts', 'runs in the integration checkout', 'lands code on a branch', 'shows the integration diff']);
  });
});

describe('launch outside Git', () => {
  it('preview: an attach-only report workflow is ready; the location and its kind are part of the plan', async () => {
    const dir = plainDir();
    const p = await preview(dir, panel(), BIND3);
    expect(p).toMatchObject({ ok: true, repo: dir, workspace_kind: 'non-git', base: { branch: null, sha: null } });
    expect(p.location).toBe(`${p.host} · ${dir} · non-Git directory`);
    expect(p.diagnostics.map((d) => d.message).join()).toContain('a separate synthesizer needs a Git repository');
    expect(planSha(JSON.parse(JSON.stringify(p)))).toBe(p.plan_sha);
    expect(planSha({ ...p, repo: '/elsewhere' })).not.toBe(p.plan_sha);
    expect(planSha({ ...p, workspace_kind: 'git' })).not.toBe(p.plan_sha);
    // The same folder through a symlink is the same place.
    const link = path.join(tmp, `link-${seq}`);
    fs.symlinkSync(dir, link);
    expect((await preview(link, panel(), BIND3)).plan_sha).toBe(p.plan_sha);
    expect(files(dir)).toEqual(['AGENTS.md', 'other-project']);
    const g = await preview(gitRepo(), panel(), BIND3);
    expect(g.location).toMatch(/ · main@[0-9a-f]{10}$/);
  });

  it('anything that needs a repository is refused with what needs it', async () => {
    const dir = plainDir();
    const why = async (source: Parameters<typeof preview>[1], b = {}) => (await preview(dir, source, b)).diagnostics.filter((d) => d.code === 'not_a_repo').map((d) => d.message);
    expect(await why({ kind: 'template', name: 'solo', opts: {} })).toEqual([expect.stringMatching(/is not in a Git repository, and solo needs one: worker starts an agent in a new worktree; .*outside Git only report workflows between open agents run/)]);
    expect(await why(panel({ synthesizer: 'new' }), BIND3)).toEqual([expect.stringContaining('synthesize starts an agent in a scratch checkout of HEAD')]);
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '../../src/cli/index.ts'), 'run', 'template:solo', '--input', 'x'], { cwd: dir, encoding: 'utf8', env: { ...process.env, REX_WF_NODE: '', REX_WF_STATE_DIR: path.join(tmp, 'state-refused') } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('solo needs one');
    expect(fs.existsSync(path.join(tmp, 'state-refused'))).toBe(false); // no daemon, no run, no index
    expect(files(dir)).toEqual(['AGENTS.md', 'other-project']);
  });

  it('a folder git cannot judge is never taken for a plain one', async () => {
    const dir = plainDir();
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nonexistent/worktree\n');
    const p = await preview(dir, panel(), BIND3);
    expect(p.diagnostics.filter((d) => d.level === 'error').map((d) => d.message)).toEqual([expect.stringMatching(/^cannot tell whether .* is in a Git repository/)]);
  });
});

/** In-memory Rex: the user's three open panes (p1..p3), and what was typed into them. */
function fakeRex(state = 'idle') {
  const sent: { block: string; text: string }[] = [];
  const pid = (b: string) => 1000 + Number(b.slice(1));
  const fg = (b: string) => ({ pid: pid(b), name: (PANES as Record<string, string>)[b]! });
  const rex = {
    server: null,
    createSession: async () => ({ session_id: 'sess-1', block_ids: ['canvas'], window_id: 'w0' }),
    sessionExists: async () => true,
    blockExists: async (b: string) => b === 'canvas' || b in PANES,
    process: async (b: string) => ({ foreground: b in PANES ? fg(b) : null }),
    programStatus: async (b: string) => (b in PANES ? [{ state, updated_at: '2026-01-01T00:00:00Z', owner: fg(b) }] : []),
    sendSubmit: async (block: string, text: string) => void sent.push({ block, text }),
    listBlocks: async () => Object.keys(PANES).map((block_id) => ({ block_id, label: block_id })),
    sessionOf: async () => 'sess-user',
    view: async () => ({ windows: [] }),
  } as unknown as RexClient;
  return { rex, sent };
}

describe('a run outside Git', () => {
  const raw = () => generateWorkflow('panel', { attach: true, coders: ['codex', 'claude', 'agy'] });
  const create = (dir: string, runId: string, wf: unknown = raw()) => {
    const { workflow, agents } = parseWorkflowOrThrow(wf, { forkProviders: ['claude'] });
    return createRun({ repo: dir, workspaceKind: 'non-git', runId, workflow, agents, source: null, input: 'why?', params: {}, bindings: BIND3, worktreesRoot: path.join(tmp, 'never-created') });
  };
  const open = (dir: string, runId: string, rex: RexClient) => RunHost.open(dir, runId, { rex, procs: { snapshot: async () => new Map(), openFiles: async () => [] } });
  const until = async (host: RunHost, ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) {
      await host.kick();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(ok(), JSON.stringify([...host.core.state.holds.values()])).toBe(true);
  };

  it('keeps every artifact under the state dir, survives a restart, and never reads or writes the folder', async () => {
    const dir = plainDir();
    const { paths } = await create(dir, 'r-plain');
    expect(paths.runDir).toBe(path.join(state, 'runs', 'r-plain'));
    expect(readRunsIndex()['r-plain']).toMatchObject({ repo: dir, workspace_kind: 'non-git', artifacts_dir: paths.runDir });
    expect(findRunRepo('r-plain', '/')).toBe(dir);

    const { rex, sent } = fakeRex();
    let host = open(dir, 'r-plain', rex);
    const file = (node: string, name: string) => path.join(host.paths.iterDir(node, 1), name);
    await until(host, () => sent.length === 3);
    expect(sent.map((s) => s.block).sort()).toEqual(['p1', 'p2', 'p3']);
    const prompt = fs.readFileSync(file('panel_1', 'prompt.md'), 'utf8');
    expect(prompt).toContain("--output-stdin <<'REX_WF_OUTPUT'");
    expect(prompt).not.toMatch(/Repo map|bridged|SECRET-INSTRUCTIONS|other-project/);
    expect(fs.readdirSync(host.paths.contextDir).filter((f) => !f.endsWith('-pack-seen.json'))).toEqual([]);

    // The daemon goes away and comes back: the same run, from the same place.
    host.dispose();
    host = open(dir, 'r-plain', rex);
    expect(host.core.state.meta).toMatchObject({ repo: dir, workspace_kind: 'non-git', base_sha: '' });
    // Agents finish from anywhere, writing nothing themselves.
    const done = (ticket: string) => {
      const r = spawnSync(BIN, ['done', ticket, '--output-stdin', '--summary', 's', '--no-wake'], { cwd: '/', input: `answer of ${ticket}\n`, encoding: 'utf8', env: { ...process.env, REX_WF_NODE_BIN: process.execPath } });
      expect(r.stderr + r.stdout).toContain('recorded');
    };
    for (const p of ['panel_1', 'panel_2', 'panel_3']) done(`r-plain:${p}:1`);
    await until(host, () => sent.length === 4);
    expect(sent[3]!.block).toBe('p1'); // the synthesis goes to the reused pane
    expect(fs.readFileSync(file('synthesize', 'prompt.md'), 'utf8')).toContain('(panel_1) is your own');
    done('r-plain:synthesize:1');
    await until(host, () => host.ended);
    expect(sent).toHaveLength(4);
    expect(fs.readFileSync(file('panel_2', 'output.md'), 'utf8')).toBe('answer of r-plain:panel_2:1\n');
    expect(fs.readFileSync(file('report', 'report.md'), 'utf8')).toContain(file('synthesize', 'output.md'));
    expect(fs.readFileSync(host.paths.summaryFile, 'utf8')).toContain(`- directory: ${dir} (not in a Git repository)`);
    host.dispose();
    expect(files(dir)).toEqual(['AGENTS.md', 'other-project']);
    expect(fs.existsSync(path.join(tmp, 'never-created'))).toBe(false);
    expect(files(tmp).filter((f) => f.includes('.rex-wf'))).toEqual([]);
  });

  it('a pane that is busy before its task arrives can already be entered from the canvas', async () => {
    const dir = plainDir();
    await create(dir, 'r-busy');
    const { rex, sent } = fakeRex('blocked');
    const host = open(dir, 'r-busy', rex);
    const view = (id: string) => host.snapshot().nodes.find((n) => n.id === id)!;
    await until(host, () => view('panel_1').iter === 1);
    expect(sent).toEqual([]);
    expect([view('panel_1').block_id, view('synthesize').block_id]).toEqual(['p1', null]); // not reached yet: nothing to enter
    host.dispose();
  });

  it('done says what to do when the agent may not write to the run folder, and records nothing', async () => {
    const dir = plainDir();
    const { paths } = await create(dir, 'r-sandboxed');
    const { rex, sent } = fakeRex();
    const host = open(dir, 'r-sandboxed', rex);
    await until(host, () => sent.length === 3);
    host.dispose();
    const iter = paths.iterDir('panel_1', 1);
    const files0 = files(iter);
    fs.chmodSync(iter, 0o555);
    try {
      const r = spawnSync(BIN, ['done', 'r-sandboxed:panel_1:1', '--output-stdin', '--no-wake'], { cwd: dir, input: 'x\n', encoding: 'utf8', env: { ...process.env, REX_WF_NODE_BIN: process.execPath } });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/nothing was recorded: this agent may not write to .*iter-1 \(EACCES\)\. .*run the same command again outside it \(ask the user to approve that\)/);
    } finally {
      fs.chmodSync(iter, 0o755);
    }
    expect(files(iter)).toEqual(files0);
  });

  it('createRun itself refuses a workflow that needs a repository, before creating or registering anything', async () => {
    const dir = plainDir();
    const before = Object.keys(readRunsIndex());
    await expect(create(dir, 'r-solo', generateWorkflow('solo'))).rejects.toThrow(/solo needs one: worker starts an agent in a new worktree/);
    expect(Object.keys(readRunsIndex())).toEqual(before);
    expect(fs.existsSync(path.join(state, 'runs', 'r-solo'))).toBe(false);
    expect(files(dir)).toEqual(['AGENTS.md', 'other-project']);
  });

  it('a run id stays taken when the folder later becomes a Git repository; Git entries keep their shape', async () => {
    const dir = plainDir();
    await create(dir, 'r-kind');
    gitRepo(dir);
    const { workflow, agents } = parseWorkflowOrThrow(raw(), {});
    const asGit = (runId: string) => createRun({ repo: dir, runId, workflow, agents, source: null, input: 'x', params: {}, bindings: BIND3, worktreesRoot: path.join(tmp, 'wt') });
    await expect(asGit('r-kind')).rejects.toThrow(/already used by/);
    expect(fs.existsSync(path.join(dir, '.rex-wf'))).toBe(false);
    expect((await asGit('r-git')).paths.runDir).toBe(path.join(dir, '.rex-wf', 'runs', 'r-git'));
    expect(Object.keys(readRunsIndex()['r-git']!).sort()).toEqual(['repo', 'rex_session', 'run_id', 'started_at', 'status', 'workflow', 'worktrees_root']);
    expect(runPathsOf(dir, 'r-kind').runDir).toBe(path.join(state, 'runs', 'r-kind'));
    expect(() => reserveRunId({ run_id: 'r-kind', repo: '/other', workflow: 'x', status: 'active', started_at: '' })).toThrow(/already used by/);
    await stopRunOffline(dir, 'r-kind', startedAtOf(runPathsOf(dir, 'r-kind').eventsFile)!);
    expect(readRunsIndex()['r-kind']!.status).toBe('ended');
  });
});
