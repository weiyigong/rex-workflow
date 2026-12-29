/**
 * M5b acceptance (IMPLEMENTATION_PLAN §M5b) on the isolated Rex server, with fake agents only:
 * 1. A fresh Git repo where only Codex "is installed" (REX_WF_PROVIDERS=codex): the palette action
 *    `Workflow: Run…` (workflow_run, answered through its action args because no app is connected)
 *    previews Solo, a cancelled preview leaves zero files / worktrees / runs / panes, Start reaches
 *    the review gate with every role on Codex, and the launcher pane closes itself on success.
 * 2. A second run in the same repo needs only a new task and confirmation (preset = last).
 * 3. Two already-open agent panes run `discuss --attach` from Home without typing any block id: the
 *    live pane picker binds both slots.
 *
 * Tests 1-2 need REXWF_E2E_CONFIG: the init.lua the isolated server was started with (REX_CONFIG).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunIndexEntry } from '../../src/engine/runsIndex.ts';
import { BIN, FAKE, ROOT, SERVER, type Env, attachedPanes, cli, events, isolatedServerOk, makeEnv, status, teardown, useServerConfig, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const CONFIG = process.env.REXWF_E2E_CONFIG ?? '';
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 40_000, stdio: ['pipe', 'pipe', 'pipe'] });
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const press = (b: string, ...keys: string[]) => rex(['send-key', '-s', b, '-b', b, ...keys]);
const typeText = (b: string, text: string) => rex(['send', '-s', b, '-b', b, text]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mouse = (session: string, b: string, action: 'press' | 'release', x: number, y: number) =>
  rex(['api', 'call', '-s', session, 'block.event', '-'], JSON.stringify({ session_id: session, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x, y } } }));
/** Click (select, then activate) the picker row showing `label`. */
async function clickRow(session: string, b: string, label: string): Promise<void> {
  // Listing every session's panes can take a moment on a busy server.
  const lines: string[] = await waitFor(`picker row ${label}`, () => {
    const l = capture(b).split('\n');
    return l.some((x) => x.includes(label)) ? l : null;
  });
  const y = lines.findIndex((l) => l.includes(label));
  const x = lines[y]!.indexOf(label);
  for (let i = 0; i < 2; i++) {
    mouse(session, b, 'press', x, y);
    mouse(session, b, 'release', x, y);
    await sleep(250);
    // An already selected row activates on the first click. Never send the
    // second click to the next slot's picker at the same screen coordinates.
    const current = capture(b);
    if (!current.split('\n')[y]?.includes(label) || current.includes('Checking the pane…')) break;
  }
}
const blocksOf = (session: string) => (JSON.parse(rex(['api', 'call', '-s', session, 'session.list_blocks', '-'], JSON.stringify({ session_id: session }))) as { blocks: { block_id: string }[] }).blocks.map((b) => b.block_id).sort();
const blockGone = (b: string) => {
  try {
    capture(b);
    return false;
  } catch {
    return true;
  }
};
const runsIndex = (e: Env): Record<string, RunIndexEntry> => {
  const f = path.join(e.env.REX_WF_STATE_DIR!, 'runs.json');
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as { runs: Record<string, RunIndexEntry> }).runs : {};
};

/** Point the isolated server's init.lua at rex_workflow, with the fake agent and Codex-only detection. */
async function useLua(e: Env, extra: Record<string, string>): Promise<void> {
  const env: Record<string, string> = { REX_WF_FAKE_AGENT: FAKE, FAKE_LOG: e.fakeLog, FAKE_PLAN: e.env.FAKE_PLAN!, REX_WF_WORKTREES: e.env.REX_WF_WORKTREES!, REX_WF_TICK_MS: '400', REX_WF_IDLE_EXIT_MS: '60000', ...extra };
  const lua = (s: string) => JSON.stringify(s);
  const envLua = `{ ${Object.entries(env).map(([k, v]) => `${k} = ${lua(v)}`).join(', ')} }`;
  const release = await useServerConfig(
    CONFIG,
    [
      `package.path = ${lua(`${ROOT}/rex/lua/?.lua;${ROOT}/rex/lua/?/init.lua;`)} .. package.path`,
      `require("rex_workflow").setup({ bin = ${lua(BIN)}, node = ${lua(process.execPath)}, state_dir = ${lua(e.env.REX_WF_STATE_DIR!)}, server = ${lua(SERVER)}, env = ${envLua} })`,
      '',
    ].join('\n'),
  );
  cleanups.push(release);
}

/** Run a palette action as the Rex app would, from a pane of the user's own session. */
function act(session: string, name: string, args: object): Record<string, unknown> {
  return JSON.parse(rex(['do', '-s', session, name, '--args', JSON.stringify(args)])) as Record<string, unknown>;
}

/** The user's own session: one plain shell pane in the repo. */
function userSession(e: Env): string {
  const out = rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: `user ${path.basename(e.dir)}`, initial_windows: [{ window_label: 'shell', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'shell', options: { cwd: e.repo } } } }] }));
  const id = (JSON.parse(out) as { session_id: string }).session_id;
  cleanups.push(() => {
    try {
      rex(['kill', id]);
    } catch {
      /* gone */
    }
  });
  return id;
}

describe.skipIf(!ok)('M5b acceptance (isolated Rex)', () => {
  it.skipIf(!CONFIG)('1-2. fresh repo, Codex only: preview, cancel leaves nothing, Start reaches the gate; second run needs only a task', async () => {
    const e = makeEnv('m5b-fresh', {}, { worker: { verdict: 'done' } }, { REX_WF_PROVIDERS: 'codex' }, (repo) => fs.rmSync(path.join(repo, '.rex-wf'), { recursive: true, force: true }));
    await useLua(e, { REX_WF_PROVIDERS: 'codex' });
    cleanups.push(async () => {
      for (const id of Object.keys(runsIndex(e))) await teardown(e, id);
    });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: e.repo, env: e.env, encoding: 'utf8' }).trim();
    const wt = e.env.REX_WF_WORKTREES!;

    // The shared preview: every role on Codex, tests skipped, nothing written.
    const pv = await cli(e, ['preview', 'solo', '--json']);
    expect(pv.code, pv.stderr).toBe(0);
    const p = JSON.parse(pv.stdout) as { ok: boolean; roles: { provider: string }[]; tests: { status: string }; summary: string; providers: { used: string[] } };
    expect(p.ok).toBe(true);
    expect(p.roles.every((r) => r.provider === 'codex')).toBe(true);
    expect(p.providers.used).toEqual(['codex']);
    expect(p.tests.status).toBe('skipped');
    expect(p.summary).toMatch(/^Codex · new worktree · tests skipped · approval before merge to main$/);

    // Cancel at the confirmation: zero files, worktrees, runs, panes.
    const mine = userSession(e);
    const before = blocksOf(mine);
    const cancelled = act(mine, 'workflow_run', { cwd: e.repo, preset: 'solo', input: 'add a line', confirm: 'cancel' });
    expect(cancelled.cancelled).toBe(true);
    expect(fs.existsSync(path.join(e.repo, '.rex-wf'))).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain', '--ignored'], { cwd: e.repo, env: e.env, encoding: 'utf8' })).toBe('');
    expect(fs.existsSync(wt)).toBe(false);
    expect(Object.keys(runsIndex(e))).toEqual([]);
    expect(fs.existsSync(path.join(e.env.REX_WF_STATE_DIR!, 'choices.json'))).toBe(false);
    expect(blocksOf(mine)).toEqual(before); // no launcher pane (and no run, so no run session)

    // Start: no CLI typed by the user; the launcher pane runs `rex-wf run template:solo …`.
    const started = act(mine, 'workflow_run', { cwd: e.repo, preset: 'solo', input: 'add a line', confirm: 'start' });
    const runId = started.run_id as string;
    expect(runId, JSON.stringify(started)).toBeTruthy();
    expect(started.args).toEqual(['template:solo']);
    cleanups.push(() => teardown(e, runId));
    await waitFor('launcher pane closes itself after a successful start', () => blockGone(started.block_id as string), 60_000);
    const gate = await waitFor(
      'solo reaches the review gate',
      async () => (await status(e, runId)).nodes.find((n) => n.id === 'land_gate' && n.status === 'waiting on you'),
      90_000,
    );
    expect(gate).toBeTruthy();
    const frozen = JSON.parse(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', runId, 'engine', 'workflow.json'), 'utf8')) as { workflow: { agents: Record<string, { provider: string }> } };
    expect(Object.values(frozen.workflow.agents).map((a) => a.provider)).toEqual(['codex']);
    const gateMd = path.join(e.repo, '.rex-wf', 'runs', runId, 'nodes', 'land_gate', 'iter-1', 'gate.md');
    expect(await waitFor('gate.md', () => fs.existsSync(gateMd) && fs.readFileSync(gateMd, 'utf8'))).toContain('Tests at this SHA: SKIPPED');
    expect(execFileSync('git', ['rev-parse', 'main'], { cwd: e.repo, env: e.env, encoding: 'utf8' }).trim()).toBe(head); // nothing landed

    // The choice is remembered for this repo, without any pane ids.
    const choices = JSON.parse(fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'choices.json'), 'utf8')) as Record<string, { source: string }>;
    expect(Object.values(choices).map((c) => c.source)).toEqual(['template:solo']);
    expect(JSON.stringify(choices)).not.toMatch(/block:/);

    // 2. Second run: only a new task and confirmation.
    const again = act(mine, 'workflow_run', { cwd: e.repo, preset: 'last', input: 'add another line', confirm: 'start' });
    const run2 = again.run_id as string;
    expect(run2, JSON.stringify(again)).toBeTruthy();
    expect(again.args).toEqual(['template:solo']);
    cleanups.push(() => teardown(e, run2));
    await waitFor('the second run reaches its gate', async () => (await status(e, run2)).nodes.find((n) => n.id === 'land_gate' && n.status === 'waiting on you'), 90_000);
  }, 300_000);

  it('3. discuss --attach from Home binds two open panes through the picker (no block ids typed)', async () => {
    const e = makeEnv('m5b-discuss', {}, { agent_a: { verdict: 'agree' }, synthesize: {} });
    const panes = attachedPanes(e, ['fake-a', 'fake-b']);
    cleanups.push(() => panes.close());
    cleanups.push(async () => {
      for (const id of Object.keys(runsIndex(e))) await teardown(e, id);
    });

    const env: Record<string, string> = {};
    for (const k of ['PATH', 'HOME', 'REX_WF_STATE_DIR', 'REX_WF_REX_SERVER', 'REX_SERVER', 'REX_WF_FAKE_AGENT', 'REX_WF_WORKTREES', 'REX_WF_TICK_MS', 'REX_WF_IDLE_EXIT_MS', 'FAKE_LOG', 'FAKE_PLAN']) {
      if (e.env[k] !== undefined) env[k] = e.env[k]!;
    }
    const out = rex(
      ['api', 'call', 'session.create', '-'],
      JSON.stringify({ label: `home ${path.basename(e.dir)}`, initial_windows: [{ window_label: 'home', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'home', options: { command: [BIN], cwd: e.repo, env, size: { columns: 160, rows: 45 } } } } }] }),
    );
    const created = JSON.parse(out) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    const home = created.initial_windows[0]!.block_ids[0]!;
    cleanups.push(() => {
      try {
        rex(['kill', created.session_id]);
      } catch {
        /* gone */
      }
    });
    const screen = (what: string, re: RegExp, ms = 20_000) => waitFor(what, () => re.test(capture(home)) && capture(home), ms);

    await screen('home', /From template…/);
    // Workflows: wf · Create: + New workflow, From template…
    press(home, 'down');
    await sleep(150);
    press(home, 'down');
    await sleep(150);
    press(home, 'enter');
    await screen('template menu', /New workflow from a template/);
    press(home, 'down');
    await sleep(150);
    press(home, 'down'); // solo, pair, discuss
    await sleep(150);
    press(home, 'enter');
    await screen('discuss menu', /Discuss: which agents\?/);
    press(home, 'enter'); // Use open agents
    await screen('picker for agent_a', /slot "agent_a"/);
    await screen('picker lists the open panes', /fake-a[\s\S]*fake-b|fake-b[\s\S]*fake-a/);
    await clickRow(created.session_id, home, 'fake-a');
    await screen('picker for agent_b', /slot "agent_b"/);
    await clickRow(created.session_id, home, 'fake-b');
    await screen('confirmation', /\[S\/Enter\] Start/);
    press(home, 's');
    await screen('task prompt', /Task for/);
    typeText(home, 'is a monorepo right for us?');
    press(home, 'enter');

    const runId = await waitFor('the run starts', () => Object.values(runsIndex(e)).find((r) => r.workflow === 'discuss')?.run_id, 60_000);
    cleanups.push(() => teardown(e, runId));
    const started = await waitFor('run_started', () => events(e, runId).find((ev) => ev.t === 'run_started'));
    const bindings = (started as unknown as { bindings: Record<string, string> }).bindings;
    expect(Object.keys(bindings).sort()).toEqual(['agent_a', 'agent_b']);
    expect(bindings).toEqual({ agent_a: panes.blocks['fake-a'], agent_b: panes.blocks['fake-b'] });
    // The task reaches the open pane bound to agent_a, and nothing remembers the pane ids.
    await waitFor('agent_a completes in its open pane', () => events(e, runId).find((ev) => ev.t === 'node_completed' && (ev as { node?: string }).node === 'agent_a'), 60_000);
    const choices = path.join(e.env.REX_WF_STATE_DIR!, 'choices.json');
    if (fs.existsSync(choices)) expect(fs.readFileSync(choices, 'utf8')).not.toMatch(/block:/);
    for (const f of fs.readdirSync(path.join(e.repo, '.rex-wf', 'workflows'))) expect(fs.readFileSync(path.join(e.repo, '.rex-wf', 'workflows', f), 'utf8')).not.toMatch(/block:/);
  }, 240_000);
});
