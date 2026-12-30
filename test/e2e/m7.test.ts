/** M7 against real Rex panes and daemon. A scripted picker answer stands in for an attached app. */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, ROOT, SERVER, cli, daemonPid, events, isolatedServerOk, makeEnv, status, useServerConfig, waitFor } from './harness.ts';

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
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const send = (b: string, text: string) => rex(['send', '-s', b, '-b', b, text]);
const key = (b: string, k: string) => rex(['send-key', '-s', b, '-b', b, k]);
const selected = (b: string) => {
  const lines = capture(b).trimEnd().split('\n');
  return lines.at(-2)?.trim() ?? ''; // the line over the keys
};
const shows = (b: string, what: string) => waitFor(`"${what}" on screen`, () => capture(b).includes(what)).catch((err: Error) => { throw new Error(`${err.message}\n${capture(b)}`); });
const lua = (s: string) => JSON.stringify(s);

const workflow = {
  version: 1, name: 'm7-monitor',
  agents: { worker: { provider: 'codex' } },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'first', label: 'First Gate', type: 'gate' },
    { id: 'second', label: 'Second Gate', type: 'gate' },
    { id: 'worker', label: 'Worker', type: 'agent', agent: 'worker', workspace: 'scratch', prompt: 'Task: {{run.input}}' },
    { id: 'after_second', type: 'shell', cwd: 'repo', cmd: 'true' },
    { id: 'join', type: 'join' },
    { id: 'done', type: 'end', outcome: 'completed' },
  ],
  edges: [
    { from: 'start.out', to: 'first' },
    { from: 'start.out', to: 'second' },
    { from: 'start.out', to: 'worker' },
    { from: 'first.approved', to: 'done' },
    { from: 'first.rejected', to: 'done' },
    { from: 'second.approved', to: 'after_second' },
    { from: 'second.rejected', to: 'after_second' },
    { from: 'after_second.ok', to: 'join' },
    { from: 'worker.done', to: 'join' },
    { from: 'join.out', to: 'done' },
  ],
};

describe.skipIf(!ok)('M7 acceptance (isolated Rex)', () => {
  it.skipIf(!config)('jumps to the exact live gate, guards the decision key, refreshes a stale choice and shows live List details', async () => {
    const e = makeEnv('m7', workflow, { worker: { delay: 5, hang: true, blocked: 'Approve scratch access' } });
    const started: { run: string; session: string }[] = [];
    cleanups.push(async () => {
      for (const { run, session } of started) {
        await cli(e, ['stop', '--run', run]).catch(() => undefined);
        try { rex(['kill', session]); } catch { /* gone */ }
      }
      const pid = daemonPid(e);
      if (pid) process.kill(pid, 'SIGTERM');
    });
    for (const run of ['m7-a', 'm7-b']) {
      const r = await cli(e, ['run', 'wf', '--input', 'Wait for review', '--run-id', run]);
      expect(r.code, r.stderr).toBe(0);
      started.push({ run, session: (await status(e, run)).rex_session! });
    }
    const a = await status(e, 'm7-a');
    expect(a.nodes.filter((n) => n.status === 'waiting on you')).toHaveLength(2);
    const b = await waitFor('both gates in run B', async () => {
      const s = await status(e, 'm7-b');
      return s.canvas_block && s.nodes.filter((n) => n.status === 'waiting on you').length === 2 ? s : null;
    });
    const block = b.canvas_block!;
    await waitFor('first gate selected', () => {
      if (selected(block).startsWith('First Gate')) return true;
      key(block, 'tab');
      throw new Error(capture(block));
    }, 10_000);
    const go = (action: string) => promisify(execFile)('rex', [...rexArgs, 'do', '-s', b.rex_session!, '-b', block, action], { encoding: 'utf8', timeout: 25_000 }).then(({ stdout }) => JSON.parse(stdout));

    // The module still registers real Rex actions and calls rex.exec/focus. Only the native picker
    // is replaced so the test can pause it, model a stale choice, and inspect the refreshed items.
    const ready = path.join(e.dir, 'picker-ready');
    const releasePick = path.join(e.dir, 'picker-release');
    const refresh = path.join(e.dir, 'picker-refreshed');
    cleanups.push(await useServerConfig(config, `
local native = rex
local function mark(file)
  local f = assert(io.open(file, "w"))
  f:close()
end
local function pick(spec)
  local again = spec.title:find("Target is stale", 1, true) ~= nil
  if again then
    mark(${lua(refresh)})
    for _, item in ipairs(spec.items) do
      assert(not item.subtitle:find("m7%-b/second"), "stale gate still offered")
    end
  elseif spec.title == "Needs you" then
    assert(#spec.items >= 4, "missing cross-run targets")
    mark(${lua(ready)})
    local r = native.exec({ "/bin/sh", "-c", 'until [ -f "$1" ]; do sleep 0.1; done', "wait", ${lua(releasePick)} }, { timeout = 12 })
    assert(r and r.ok, "picker wait failed")
  end
  local destination = again and "m7-b/first" or "m7-b/second"
  for _, item in ipairs(spec.items) do
    if item.subtitle:find(destination, 1, true) then return item.id end
  end
  error("missing picker target " .. destination)
end
local proxy = setmetatable({ ui = { pick = pick } }, { __index = native })
local load = assert(loadfile(${lua(path.join(ROOT, 'rex/lua/rex_workflow/init.lua'))}))
setfenv(load, setmetatable({ rex = proxy }, { __index = _G }))
load().setup({ bin = ${lua(BIN)}, node = ${lua(process.execPath)}, state_dir = ${lua(e.env.REX_WF_STATE_DIR!)}, server = ${lua(SERVER)} })
`));

    const jump = await go('workflow_gates');
    expect(jump).toMatchObject({ gate: 'second', iter: 1, run_id: 'm7-b', block_id: block, opened: false });
    await shows(block, 'Your decision · Second Gate · iter 1');
    send(block, 'sa9'); // typed ahead: no key of it is used, and the card stays guarded
    await shows(block, 'press one at a time');
    send(block, 'y');
    await shows(block, 'Enter · '); // selected, which decides nothing
    await new Promise((r) => setTimeout(r, 2100)); // pressed again, not held down
    send(block, 'y');
    await shows(block, 'This card opened by itself; press y again');
    expect(events(e, 'm7-b').filter((ev) => ev.t === 'gate_decided')).toEqual([]);
    key(block, 'esc');
    await waitFor('card closed', () => selected(block).startsWith('Second Gate') && !capture(block).includes('Your decision'));

    send(block, 'L');
    const listRow = () => capture(block).split('\n').find((line) => line.includes('Approve scratch access'));
    const row = await waitFor('unselected agent reason in List', listRow);
    expect(row).toMatch(/⚠ needs you\s+\S+\s+codex\s+(↗\s+)?Worker/);
    await waitFor('elapsed timer ticks without selection changing', () => {
      const current = listRow();
      return current && current !== row && selected(block).startsWith('Second Gate');
    });
    const foot = capture(block).trimEnd().split('\n');
    const at = { x: foot.at(-1)!.indexOf('L graph'), y: foot.length - 1 };
    for (const action of ['press', 'release']) rex(['api', 'call', '-s', b.rex_session!, 'block.event', '-'], JSON.stringify({
      session_id: b.rex_session, block_id: block,
      event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action === 'press' }, ...at } },
    }));
    await waitFor('Graph restored by clicking its key', () => !listRow() && selected(block).startsWith('Second Gate'));

    const pending = go('workflow_needs_you');
    // Ensure a timeout earlier in the test cannot leave a Rex action running.
    cleanups.push(async () => { fs.writeFileSync(releasePick, ''); await pending.catch(() => undefined); });
    await waitFor('picker open on old snapshots', () => fs.existsSync(ready));
    send(block, 'n');
    await shows(block, 'Enter · Write feedback');
    await new Promise((r) => setTimeout(r, 2100)); // pressed again, not held down
    send(block, 'n');
    await shows(block, 'Feedback for');
    send(block, '\x13'); // Ctrl-S
    await waitFor('second gate no longer waiting', () => events(e, 'm7-b').some((ev) => ev.t === 'gate_decided' && ev.node === 'second'));
    fs.writeFileSync(releasePick, '');
    expect(await pending).toMatchObject({ node: 'first', iter: 1, run_id: 'm7-b', block_id: block, opened: false });
    expect(fs.existsSync(refresh)).toBe(true);
    expect(events(e, 'm7-b').filter((ev) => ev.t === 'gate_decided')).toHaveLength(1);
    await shows(block, 'Your decision · First Gate · iter 1');
  }, 110_000);
});
