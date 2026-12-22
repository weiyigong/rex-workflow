/**
 * Phase 3a against real Rex panes and a real daemon, on the isolated server only. The isolated server
 * has no Rex app, so a small `rex` shim stands in for one attached app (its Remote Control can be off
 * or on); every other call, and every focus change that is asserted, goes to the real server.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, type Env, ROOT, SERVER, attachedPanes, cli, daemonPid, events, isolatedServerOk, makeEnv, status, teardown, useServerConfig, waitFor } from './harness.ts';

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

/** A canvas in its own session, driven by real mouse events, plus the attached app it believes it has. */
function openCanvas(e: Env, run: string) {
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
  const env = { PATH: process.env.PATH!, REX_WF_STATE_DIR: e.env.REX_WF_STATE_DIR!, REX_WF_REX_SERVER: SERVER, REX_SERVER: SERVER, REX_WF_REX_BIN: shim, REX_WF_NODE_BIN: process.execPath };
  const tab = (label: string, command: string[]) => ({ window_label: label, layout: { block: { flavor: 'com.superlogical.terminal.shell', label, options: { command, cwd: e.repo, env, size: { columns: 160, rows: 45 } } } } });
  const made = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: 'desk', initial_windows: [tab('canvas', [BIN, 'canvas', '--run', run]), tab('other', ['/bin/cat'])] }))) as {
    session_id: string; initial_windows: { window_id: string; block_ids: string[] }[];
  };
  const session = made.session_id;
  const block = made.initial_windows[0]!.block_ids[0]!;
  cleanups.push(() => { try { rex(['kill', session]); } catch { /* gone */ } });
  const screen = () => rex(['capture', '-s', block, '-b', block]).split('\n').slice(-45);
  const mouse = (action: 'press' | 'release', x: number, y: number) =>
    rex(['api', 'call', '-s', session, 'block.event', '-'], JSON.stringify({ session_id: session, block_id: block, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action === 'press' }, x, y } } }));
  return {
    session, block, screen,
    window: made.initial_windows[0]!.window_id,
    otherWindow: made.initial_windows[1]!.window_id,
    remoteControl: (on: boolean) => (on ? fs.writeFileSync(remote, '') : fs.rmSync(remote, { force: true })),
    selects: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    key: (k: string) => rex(['send-key', '-s', block, '-b', block, k]),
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
      return l[l.findLastIndex((x) => /^─{20,}/.test(x)) + 1]?.trim() ?? '';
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
    await waitFor('three open panes marked', () => canvas.screen().join('\n').split('↗').length === 4, 15_000);

    // Remote Control off: the canvas says where the pane is and changes no focus anywhere.
    const before = activeWindow(panes.session);
    const away = SLOTS.find((s) => windowOf(panes.session, panes.blocks[s]!) !== before)!;
    await canvas.click(`Visit ${away}`);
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
      await canvas.click(`Visit ${slot}`);
      await waitFor(`${slot} entered`, () => canvas.selected().startsWith(`Visit ${slot}`) && canvas.selects().at(-1)?.includes(window) && activeWindow(panes.session) === window);
      await waitFor('the way back', () => fs.readFileSync(path.join(e.env.REX_WF_STATE_DIR!, 'canvas-returns.json'), 'utf8').includes(block));
      rex(['focus', '-s', canvas.session, canvas.otherWindow]); // the canvas tab is no longer in front
      expect(module.returnFrom(panes.session, block)).toMatchObject({ block_id: canvas.block, run_id: run, node: `visit_${slot}` });
      expect(activeWindow(canvas.session)).toBe(canvas.window);
      expect(module.queued().at(-1)).toBe(`session.select ${canvas.session} ${canvas.window}`);
      expect(canvas.selected()).toMatch(new RegExp(`^Visit ${slot}`));
    }

    for (let i = 0; i < 3; i++) await canvas.click('Verdict');
    await waitFor('the decide bar', () => canvas.screen().join('\n').includes('Decide Verdict'));
    expect(events(e, run).filter((ev) => ev.t === 'gate_decided')).toEqual([]);

    // The canvas and the way back survive a daemon restart; so does the undecided gate.
    canvas.key('esc');
    const old = daemonPid(e)!;
    process.kill(old, 'SIGTERM');
    await waitFor('the daemon to stop', () => daemonPid(e) === null);
    await waitFor('the gate after a restart', async () => (await status(e, run)).nodes.some((n) => n.id === 'verdict' && n.status === 'waiting on you'));
    expect(daemonPid(e)).not.toBe(old);
    expect(module.returnFrom(panes.session, panes.blocks.one!)).toMatchObject({ block_id: canvas.block });
    expect(events(e, run).filter((ev) => ev.t === 'gate_decided')).toEqual([]);
  }, 120_000);
});
