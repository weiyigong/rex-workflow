/**
 * Phase 3a against real Rex panes and a real daemon, on the isolated server only. The isolated server
 * has no Rex app, so a small `rex` shim stands in for one attached app (its Remote Control can be off
 * or on); every other call, and every focus change that is asserted, goes to the real server.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, type Env, ROOT, SERVER, attachedPanes, cli, daemonPid, events, ipc, isolatedServerOk, makeEnv, outsideGit, status, teardown, useServerConfig, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const config = process.env.REXWF_E2E_CONFIG ?? '';
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!();
  } finally {
    cleanups.length = 0;
  }
});

const rexArgs = ['-S', SERVER, '--autostart=false'];
const rex = (args: string[], input?: string) => execFileSync('rex', [...rexArgs, ...args], { encoding: 'utf8', input, timeout: 10_000 });
const api = <T>(method: string, params: Record<string, unknown>) => JSON.parse(rex(['api', 'call', '-s', String(params.session_id), method, '-'], JSON.stringify(params))) as T;
const lua = (s: string) => JSON.stringify(s);

/** The session's active tab: what an attached app would show. */
const activeWindow = (session: string) => api<{ active_window_id: string }>('session.view', { session_id: session }).active_window_id;
const windowOf = (session: string, block: string) => api<{ blocks: { block_id: string; window_id: string }[] }>('session.list_blocks', { session_id: session }).blocks.find((b) => b.block_id === block)!.window_id;

/** A canvas (or whatever `rex-wf <args>` shows) in its own session, driven by real input, plus the attached app it believes it has. */
function openCanvas(e: Env, run: string, args = ['canvas', '--run', run]) {
  const log = path.join(e.dir, 'app.log');
  const remote = path.join(e.dir, 'remote-control-on');
  const shim = path.join(e.dir, 'rex-shim');
  fs.writeFileSync(shim, `#!/bin/sh
case " $* " in
  *" client ls "*) echo '{"clients":[{"client_id":"client:test-app","info":{"kind":"app","label":"test"}}]}'; exit 0 ;;
  *" -C client:test-app do session.select "*)
    [ -f '${remote}' ] || { echo 'Error: refused: Remote Control is off' >&2; exit 1; }
    echo "$*" >> '${log}'; exit 0 ;;
esac
exec rex "$@"
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_REX_BIN: shim, REX_WF_NODE_BIN: process.execPath, REX_WF_FAKE_AGENT: e.env.REX_WF_FAKE_AGENT!, REX_WF_TICK_MS: '400' };
  const tab = (label: string, command: string[]) => ({ window_label: label, layout: { block: { flavor: 'com.superlogical.terminal.shell', label, options: { command, cwd: e.repo, env, size: { columns: 160, rows: 45 } } } } });
  const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [tab('canvas', [BIN, ...args]), tab('other', ['/bin/cat'])] }))) as {
    session_id: string; initial_windows: { window_id: string; block_ids: string[] }[];
  };
  const session = made.session_id;
  const block = made.initial_windows[0]!.block_ids[0]!;
  cleanups.push(() => { try { rex(['kill', session]); } catch { /* gone */ } });
  const screen = () => rex(['capture', '-s', block, '-b', block]).replace(/\n$/, '').split('\n').slice(-45);
  const mouse = (action: 'press' | 'release', x: number, y: number) =>
    rex(['api', 'call', '-s', session, 'block.event', '-'], JSON.stringify({ session_id: session, block_id: block, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action === 'press' }, x, y } } }));
  return {
    session, block, screen,
    window: made.initial_windows[0]!.window_id,
    otherWindow: made.initial_windows[1]!.window_id,
    remoteControl: (on: boolean) => (on ? fs.writeFileSync(remote, '') : fs.rmSync(remote, { force: true })),
    selects: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    key: (k: string) => rex(['send-key', '-s', block, '-b', block, k]),
    type: (text: string) => rex(['send', '-s', block, '-b', block, text]),
    shows: (what: string) => waitFor(`"${what}" on screen`, () => screen().join('\n').includes(what)).catch((err: Error) => { throw new Error(`${err.message}\n${screen().join('\n')}`); }),
    /** Click the node with this title, wherever the canvas drew it. */
    click: async (title: string) => {
      const at = await waitFor(`${title} on the canvas`, () => {
        const y = screen().findIndex((l) => l.includes(title));
        return y < 0 ? null : { x: screen()[y]!.indexOf(title) + 1, y };
      });
      mouse('press', at.x, at.y);
      mouse('release', at.x, at.y);
    },
    selected: () => {
      const l = screen();
      return l[l.findLastIndex((x) => x.trim()) - 1]?.trim() ?? ''; // the line over the keys
    },
  };
}

/** Load the Workflow module on the isolated server; the app switch it queues is logged (no app is attached). */
async function loadModule(e: Env) {
  const queued = path.join(e.dir, 'queued.log');
  cleanups.push(await useServerConfig(config, `
local native = rex
local proxy = setmetatable({ client = { queue = function(name, args)
  local f = assert(io.open(${lua(queued)}, "a"))
  f:write(name .. " " .. args.session_id .. " " .. tostring(args.window_id) .. "\\n")
  f:close()
end } }, { __index = native })
local load = assert(loadfile(${lua(path.join(ROOT, 'rex/lua/rex_workflow/init.lua'))}))
setfenv(load, setmetatable({ rex = proxy }, { __index = _G }))
load().setup({ bin = ${lua(BIN)}, node = ${lua(process.execPath)}, state_dir = ${lua(e.env.REX_WF_STATE_DIR!)}, server = ${lua(SERVER)} })
`));
  return {
    returnFrom: (session: string, block: string) => JSON.parse(rex(['do', '-s', session, '-b', block, 'workflow_return_canvas'])) as Record<string, unknown>,
    queued: () => fs.readFileSync(queued, 'utf8').trim().split('\n'),
  };
}

const SLOTS = ['one', 'two', 'three'];
const visits = {
  version: 1, name: 'visits',
  agents: { helper: { provider: 'claude' } },
  nodes: [
    { id: 'start', type: 'start' },
    ...SLOTS.map((slot) => ({ id: `visit_${slot}`, label: `Visit ${slot}`, type: 'agent', agent: 'helper', target: 'attach', slot, prompt: '{{run.input}}' })),
    { id: 'join', type: 'join' },
    { id: 'verdict', label: 'Verdict', type: 'gate' },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [
    ...SLOTS.flatMap((slot) => [{ from: 'start.out', to: `visit_${slot}` }, { from: `visit_${slot}.done`, to: 'join' }]),
    { from: 'join.out', to: 'verdict' },
    { from: 'verdict.approved', to: 'done' },
    { from: 'verdict.rejected', to: 'done' },
  ],
};

describe.skipIf(!ok)('Phase 3a acceptance (isolated Rex)', () => {
  it.skipIf(!config)('3a.2 · visits three tabs of another session by click, returns to the same canvas, and never decides a gate by click', async () => {
    const e = makeEnv('visits', visits);
    const run = 'visits';
    const panes = attachedPanes(e, SLOTS, 'tabs');
    cleanups.push(panes.close, () => teardown(e, run));
    const module = await loadModule(e);
    const started = await cli(e, ['run', 'wf', '--input', 'Look around', '--run-id', run, ...SLOTS.flatMap((s) => ['--bind', `${s}=${panes.blocks[s]}`])]);
    expect(started.code, started.stderr).toBe(0);
    await waitFor('the gate', async () => (await status(e, run)).nodes.some((n) => n.id === 'verdict' && n.status === 'waiting on you'));
    const canvas = openCanvas(e, run);
    await canvas.shows('◉ Visit one');
    canvas.type('L'); // the list marks open panes
    await waitFor('three open panes marked', () => canvas.screen().join('\n').split('↗').length === 4, 15_000);
    canvas.type('L');
    await canvas.shows('│ ◉ Visit one');

    // Remote Control off: the canvas says where the pane is and changes no focus anywhere.
    const before = activeWindow(panes.session);
    const away = SLOTS.find((s) => windowOf(panes.session, panes.blocks[s]!) !== before)!;
    await canvas.click(`◉ Visit ${away}`);
    const notice = await waitFor('the fallback', () => { const s = canvas.screen().join('\n'); return /another Rex session/.test(s) && s; });
    expect(notice).toContain('user panes');
    expect(notice).toMatch(new RegExp(`tab +\\d: ${away}`));
    expect(notice).toContain('Remote Control is off');
    expect(activeWindow(panes.session)).toBe(before);
    expect(canvas.selects()).toEqual([]);
    canvas.key('esc');

    canvas.remoteControl(true);
    for (const slot of SLOTS) {
      const block = panes.blocks[slot]!;
      const window = windowOf(panes.session, block);
      await canvas.click(`◉ Visit ${slot}`);
      await waitFor(`${slot} entered`, () => canvas.selected().startsWith(`Visit ${slot}`) && canvas.selects().at(-1)?.includes(window) && activeWindow(panes.session) === window);
      await waitFor('the way back', () => fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'canvas-returns.json'), 'utf8').includes(block));
      rex(['focus', '-s', canvas.session, canvas.otherWindow]); // the canvas tab is no longer in front
      expect(module.returnFrom(panes.session, block)).toMatchObject({ block_id: canvas.block, run_id: run, node: `visit_${slot}` });
      expect(activeWindow(canvas.session)).toBe(canvas.window);
      expect(module.queued().at(-1)).toBe(`session.select ${canvas.session} ${canvas.window}`);
      expect(canvas.selected()).toMatch(new RegExp(`^Visit ${slot}`));
    }

    for (let i = 0; i < 3; i++) await canvas.click('◇ Verdict');
    await canvas.shows('◇ your decision · iter 1');
    expect(events(e, run).filter((ev) => ev.t === 'gate_decided')).toEqual([]);

    // The canvas and the way back survive a daemon restart; so does the undecided gate.
    canvas.key('esc');
    const old = daemonPid(e)!;
    process.kill(old, 'SIGTERM');
    await waitFor('the daemon to stop', () => daemonPid(e) !== old); // an open canvas may already have started the next one
    await waitFor('the gate after a restart', async () => (await status(e, run)).nodes.some((n) => n.id === 'verdict' && n.status === 'waiting on you'));
    expect(daemonPid(e)).not.toBe(old);
    expect(module.returnFrom(panes.session, panes.blocks.one!)).toMatchObject({ block_id: canvas.block });
    expect(events(e, run).filter((ev) => ev.t === 'gate_decided')).toEqual([]);
  }, 120_000);

  it.skipIf(!config)('3a.3 · from a folder outside Git, Home asks three open tabs and gets one report; the folder is never touched', async () => {
    const base = makeEnv('ask', visits, { panel_3: { delay: 8 } });
    const e = outsideGit(base);
    const names = ['Ada', 'Bob', 'Cyd'];
    const panes = attachedPanes(e, names, 'tabs');
    let run = '';
    cleanups.push(() => fs.rmSync(path.dirname(e.repo), { recursive: true, force: true }), panes.close, () => teardown(e, run));
    const tree = () => fs.readdirSync(path.dirname(e.repo), { recursive: true }).map(String).sort();
    const before = tree();
    expect(before.some((f) => /\.git|\.rex-wf/.test(f))).toBe(false);
    const module = await loadModule(e);

    // What needs a repository is refused, with the reason, before a daemon or any file exists.
    const solo = await cli(e, ['run', 'template:solo', '--input', 'x']);
    expect(solo.code).toBe(1);
    expect(solo.stderr).toMatch(/is not in a Git repository, and solo needs one: worker starts an agent in a new worktree/);
    expect(fs.existsSync(e.env.REX_WF_STATE_DIR!)).toBe(false);

    // Home, by keyboard and mouse: no block id is ever typed.
    const home = openCanvas(e, '', []);
    await home.shows('Ask open agents…');
    for (let i = 0; i < 10 && !home.screen().join('\n').includes('Ask open agents: pick agent 1'); i++) {
      await home.click('Ask open agents…');
      await new Promise((r) => setTimeout(r, 700));
    }
    for (const [i, name] of names.entries()) {
      const title = `pick agent ${i + 1}`;
      await home.shows(title);
      await home.click(`· ${name} `); // selects the row, or picks it when it was selected already
      await new Promise((r) => setTimeout(r, 700));
      if (home.screen().join('\n').includes(title)) home.key('enter');
    }
    await home.shows('pick agent 4');
    home.key('d');
    await home.shows('Who writes the synthesis?');
    home.key('2');
    await home.shows('non-Git directory');
    expect(home.screen().join('\n')).toContain('3 open agents + synthesis (Claude, reuses panel_2) · no managed merge');
    home.key('enter');
    await home.shows('Task for panel');
    home.type('Which parser?');
    home.key('enter');
    await home.shows('press any key to open');
    const index = JSON.parse(fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'runs.json'), 'utf8')).runs as Record<string, { repo: string; workspace_kind: string; artifacts_dir: string }>;
    run = Object.keys(index)[0]!;
    const entry = index[run]!;
    expect(entry).toMatchObject({ repo: e.repo, workspace_kind: 'non-git', artifacts_dir: path.join(e.env.REX_WF_STATE_DIR!, 'runs', run) });

    // The daemon dies while an agent still works (all three have their task): the run goes on from its artifact folder.
    const sent = () => fs.readFileSync(path.join(entry.artifacts_dir, 'engine', 'events.jsonl'), 'utf8').split('"send_done"').length - 1;
    await waitFor('three tasks sent', () => sent() === 3);
    const old = daemonPid(e)!;
    process.kill(old, 'SIGTERM');
    await waitFor('the daemon to stop', () => daemonPid(e) !== old); // an open canvas may already have started the next one
    expect((await status(e, run)).nodes.find((n) => n.id === 'panel_3')?.status).not.toBe('done');
    expect(daemonPid(e)).not.toBe(old);

    // Home opens the run's canvas in the same pane. Remote Control off: told where, nothing moves.
    home.key('enter');
    await home.shows('│ ◉ panel_1');
    home.type('L');
    await waitFor('the panel’s panes marked open', () => home.screen().join('\n').split('↗').length >= 4);
    home.type('L');
    await home.shows('│ ◉ panel_1');
    const shown = activeWindow(panes.session);
    const away = names.findIndex((n) => windowOf(panes.session, panes.blocks[n]!) !== shown);
    await home.click(`◉ panel_${away + 1}`);
    await home.shows('Remote Control is off');
    expect(activeWindow(panes.session)).toBe(shown);
    expect(home.selects()).toEqual([]);
    home.key('esc');
    home.remoteControl(true);
    for (const [i, name] of names.entries()) {
      const window = windowOf(panes.session, panes.blocks[name]!);
      await home.click(`◉ panel_${i + 1}`);
      await waitFor(`${name} entered`, () => home.selects().at(-1)?.includes(window) && activeWindow(panes.session) === window);
      await waitFor('the way back', () => fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'canvas-returns.json'), 'utf8').includes(`"panel_${i + 1}"`));
      rex(['focus', '-s', home.session, home.otherWindow]);
      expect(module.returnFrom(panes.session, panes.blocks[name]!)).toMatchObject({ block_id: home.block, run_id: run, node: `panel_${i + 1}` });
      expect(activeWindow(home.session)).toBe(home.window);
    }

    const artifact = (...p: string[]) => fs.readFileSync(path.join(entry.artifacts_dir, ...p), 'utf8');
    await waitFor('the report', () => fs.existsSync(path.join(entry.artifacts_dir, 'engine', 'summary.md')), 45_000);
    const report = artifact('nodes', 'report', 'iter-1', 'report.md');
    for (const n of ['panel_1', 'panel_2', 'panel_3', 'synthesize']) {
      expect(report).toContain(path.join(entry.artifacts_dir, 'nodes', n, 'iter-1', 'output.md'));
      expect(artifact('nodes', n, 'iter-1', 'output.md')).toContain(`${run}:${n}:1 handoff text.`);
    }
    expect(report).toContain('panel_2, one of the panelists');
    const events = artifact('engine', 'events.jsonl').trim().split('\n').map((l) => JSON.parse(l) as { t: string; node?: string; block_id?: string });
    expect(events.filter((x) => x.t === 'spawn_done')).toEqual([]);
    expect(events.filter((x) => x.t === 'send_done').map((x) => [x.node, x.block_id]).sort()).toEqual([...names.map((n, i) => [`panel_${i + 1}`, panes.blocks[n]]), ['synthesize', panes.blocks.Bob]]);
    const prompts = ['panel_1', 'synthesize'].map((n) => artifact('nodes', n, 'iter-1', 'prompt.md')).join('\n');
    expect(prompts).not.toMatch(/Repo map|not for this run|other-project/);

    // The three tabs are as they were, and the folder too (nothing beside it either).
    for (const n of names) expect(windowOf(panes.session, panes.blocks[n]!)).toBeTruthy();
    expect(tree()).toEqual(before);
    const choices = fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'choices.json'), 'utf8');
    expect(JSON.parse(choices)[e.repo]).toMatchObject({ source: 'template:panel', attach: true, synthesizer: 'panel_2', coders: ['claude', 'claude', 'claude'] });
    for (const b of Object.values(panes.blocks)) expect(choices).not.toContain(b);
  }, 180_000);

  it('3a.3 · a discussion outside Git: clicking its gate decides nothing, before or after a daemon restart', async () => {
    const base = makeEnv('talk', visits, { agent_a: { verdict: 'reply' }, agent_b: { verdict: 'agree' } });
    const e = outsideGit(base);
    const run = 'talk';
    const panes = attachedPanes(e, ['agent_a', 'agent_b'], 'tabs');
    cleanups.push(() => fs.rmSync(path.dirname(e.repo), { recursive: true, force: true }), panes.close, () => teardown(e, run));
    const before = fs.readdirSync(path.dirname(e.repo), { recursive: true }).map(String).sort();
    const started = await cli(e, ['run', 'template:discuss', '--attach', '--input', 'Which parser?', '--run-id', run, ...Object.entries(panes.blocks).map(([s, b]) => `--bind=${s}=${b}`)]);
    expect(started.code, started.stderr).toBe(0);
    const waiting = async () => (await status(e, run)).nodes.some((n) => n.id === 'gate' && n.status === 'waiting on you');
    await waitFor('the gate', waiting);
    const decided = () => fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'runs', run, 'engine', 'events.jsonl'), 'utf8').includes('"gate_decided"');
    const canvas = openCanvas(e, run);
    for (let i = 0; i < 3; i++) await canvas.click('◇ gate');
    await canvas.shows('◇ your decision · iter 1');
    const old = daemonPid(e)!;
    process.kill(old, 'SIGTERM');
    await waitFor('the daemon to stop', () => daemonPid(e) !== old); // an open canvas may already have started the next one
    await waitFor('the gate after a restart', waiting);
    expect(decided()).toBe(false);
    ipc(e, 'gate_decide', { run_id: run, node: 'gate', iter: 1, choice: 'approve', note: null, confirm_sha: null });
    const report = path.join(e.env.REX_WF_STATE_DIR!, 'runs', run, 'nodes', 'report', 'iter-1', 'report.md');
    expect(await waitFor('the report', () => fs.existsSync(report) && fs.readFileSync(report, 'utf8'))).toContain('**Consensus:** converged');
    expect(fs.readdirSync(path.dirname(e.repo), { recursive: true }).map(String).sort()).toEqual(before);
  }, 90_000);
});
