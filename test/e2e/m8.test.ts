/** M8 runs only in a disposable repository on the explicitly selected isolated Rex server. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderBlock } from '../../src/cli/initLua.ts';
import { RexClient, shellBlock } from '../../src/engine/rexClient.ts';
import { BIN, ROOT, SERVER, cli, fakeLog, isolatedServerOk, makeEnv, useServerConfig, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const config = process.env.REXWF_E2E_CONFIG ?? '';
const rex = new RexClient({ server: SERVER, autostart: false });
const cleanup: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function setup() {
  const e = makeEnv('m8', {});
  cleanup.push(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const tools = path.join(e.dir, 'tools');
  fs.mkdirSync(tools);
  // Any accidental provider launch, even outside the fake agent adapter, leaves evidence.
  for (const tool of ['claude', 'codex', 'agy']) {
    fs.writeFileSync(path.join(tools, tool), '#!/bin/sh\necho "{}" >> "$FAKE_LOG"\nexit 99\n', { mode: 0o755 });
  }
  e.env.PATH = [tools, path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  e.env.HOME = e.dir;
  delete e.env.REX_WF_PROVIDERS;
  return e;
}

// Includes untracked files, .git refs/index, inode replacement and same-content writes.
function tree(dir: string) {
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const s = fs.lstatSync(path.join(dir, name));
    return [name, s.ino, s.mode, s.size, s.ctimeMs];
  });
}

describe.skipIf(!ok)('M8 acceptance (isolated Rex)', () => {
  it('recovers, reviews the SHA, cancels and confirms, leaving no agent, run or repo changes', async () => {
    const e = setup();
    const tmp = path.join(e.dir, 'tmp');
    fs.mkdirSync(tmp);
    const before = tree(e.repo);
    const env: Record<string, string> = { TMPDIR: tmp };
    for (const k of ['PATH', 'HOME', 'REX_SERVER', 'REX_WF_REX_SERVER', 'REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'FAKE_LOG']) env[k] = e.env[k]!;
    const session = await rex.createSession('M8', { label: 'demo', layout: shellBlock({
      label: 'demo', argv: [BIN, 'demo', '--fast'], cwd: e.repo, env, size: { columns: 100, rows: 28 },
    }) });
    cleanup.push(() => rex.run(['kill', session.session_id]).catch(() => {}));
    const b = session.block_ids[0]!;
    const send = (s: string) => rex.run(['send', '-s', b, '-b', b, s]);
    const press = (s: string) => rex.run(['send-key', '-s', b, '-b', b, s]);
    const screen = (pattern: RegExp, target = b) => waitFor(String(pattern), async () => {
      const out = await rex.run(['capture', '-s', target, '-b', target]);
      if (pattern.test(out)) return out;
      throw new Error(out);
    }, 8000, 100);
    const record = (id: string) => waitFor(id, async () => (await rex.programStatus(b)).find((r) => r.id === id && r.state === 'blocked'));
    const demoFiles = () => fs.readdirSync(tmp).filter((name) => name.startsWith('rex-wf-demo-'));
    const graph = await screen(/Test failed/);
    expect(graph).toContain('Test title');
    expect(graph).toContain('Review diff');
    await record('hold/test');
    expect(demoFiles()).toHaveLength(1);
    await send('L');
    await screen(/⚠.*Test title.*check failed/);
    await send('v');
    const blocks = () => rex.listBlocks(session.session_id);
    const pager = await waitFor('floating sample log', async () => (await blocks()).find((x) => x.block_id !== b));
    await screen(/FAIL title.test.ts/, pager.block_id);
    await rex.run(['send', '-s', pager.block_id, '-b', pager.block_id, 'q']);
    await waitFor('pager closed', async () => (await blocks()).length === 1);
    await send('r');
    await screen(/Retry the command/);
    await send('1');
    await screen(/Review · Enter to decide/);
    await record('gate/gate');
    await screen(/› ◆.*Review diff/);
    const apart = () => new Promise((r) => setTimeout(r, 2100)); // pressed again, not held down
    await press('enter');
    await screen(/Your decision · Review diff · iter 1/);
    await send('y');
    await screen(/Enter · Approve/);
    await apart();
    await send('y');
    await screen(/Confirm [0-9a-f]{10} · tests passed/);
    await send('n');
    await screen(/Your decision · Review diff · iter 1/);
    await record('gate/gate');
    await apart();
    await send('y'); // still selected
    await screen(/Confirm [0-9a-f]{10} · tests passed/);
    await apart();
    await send('y');
    await screen(/ended \(completed/);
    await send('q');
    await waitFor('sample cleanup', () => !demoFiles().length);
    expect(fakeLog(e)).toEqual([]);
    expect(tree(e.repo)).toEqual(before);
    expect(fs.existsSync(e.env.REX_WF_STATE_DIR!)).toBe(false);
    expect(fs.existsSync(e.env.REX_WF_WORKTREES!)).toBe(false);
  }, 60_000);

  it.skipIf(!config)('reports the actual server, config, bindings and providers without writing files', async () => {
    const e = setup();
    delete e.env.REX_WF_FAKE_AGENT;
    e.env.REX_CONFIG = config;
    const text = renderBlock({ root: ROOT, bin: BIN, node: process.execPath, keys: 'leader', leader: 'ctrl+b' })
      + 'rex.bind("ctrl+b>r", "window.new")\n';
    cleanup.push(await useServerConfig(config, text));
    const actual = JSON.parse(execFileSync('rex', ['-S', SERVER, '--autostart=false', 'whoami', '--json'], { encoding: 'utf8' }));
    const before = tree(e.dir);
    const old = fs.statSync(config);
    const r = await cli(e, ['doctor', '--json']);
    expect(r.code, r.stderr + r.stdout).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.ok).toBe(true);
    const result = (name: string) => report.checks.find((c: { name: string }) => c.name === name);
    expect(result('server')).toMatchObject({ status: 'pass', details: { instance_id: actual.instance_id, api_revision: actual.api_revision } });
    for (const name of ['node', 'rex', 'providers', 'lua', 'config', 'managed bin', 'managed node']) expect(result(name)?.status, name).toBe('pass');
    for (const name of ['init.lua shortcuts', 'server keymap']) expect(result(name)).toMatchObject({ status: 'warn', message: expect.stringContaining('ctrl+b>r') });
    expect(tree(e.dir)).toEqual(before);
    expect(fs.statSync(config).ctimeMs).toBe(old.ctimeMs);
    expect(fs.readFileSync(config, 'utf8')).toBe(text);
  }, 300_000); // useServerConfig may wait 240 s for the shared config lock

  it.skipIf(!config)('denies Lua writes during validation and restores the previous config after a bad rollback', async () => {
    const e = setup();
    e.env.REX_CONFIG = config;
    const target = path.join(e.dir, 'init.lua');
    const bad = path.join(e.dir, 'unsafe.lua');
    fs.writeFileSync(target, '-- original\n');
    fs.writeFileSync(bad, 'assert(io.open(os.getenv("HOME") .. "/unwanted", "w"))\n');
    const before = tree(e.dir);
    const report = await cli(e, ['doctor', '--config', bad, '--json']);
    expect(report.code).toBe(1);
    expect(report.stdout).toContain('unwanted');
    expect(tree(e.dir)).toEqual(before);
    const result = await cli(e, ['init-lua', '--config', target, '--yes', '--rollback', bad]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('rex config check failed');
    expect(result.stderr).toContain('Rolled back');
    expect(fs.readFileSync(target, 'utf8')).toBe('-- original\n');
    expect(fs.existsSync(path.join(e.dir, 'unwanted'))).toBe(false);
  });
});
