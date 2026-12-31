import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ATTACH_NOTICE } from '../../src/canvas/launchBox.ts';
import { runInitLua } from '../../src/cli/initLua.ts';
import { launcherArgv } from '../../src/cli/launch.ts';

/**
 * The Lua module is checked with Rex's own Lua 5.1: `rex config check <file>` loads a config file
 * inside the rex binary and needs no server. `-S <missing socket> --autostart=false` guarantees no
 * Rex server is contacted or started. Skipped when `rex` is not installed.
 */
const ROOT = fs.realpathSync(path.resolve(import.meta.dirname, '..', '..'));
const MODULE = path.join(ROOT, 'rex', 'lua', 'rex_workflow', 'init.lua');
const HARNESS = path.join(ROOT, 'test', 'lua', 'harness.lua');
const hasRex = spawnSync('rex', ['version'], { encoding: 'utf8' }).error === undefined;

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-lua-'));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function configCheck(file: string, env: Record<string, string> = {}) {
  return spawnSync('rex', ['-S', path.join(tmp, 'no-server.sock'), '--autostart=false', 'config', 'check', '--json', file], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, ...env },
    timeout: 20_000,
  });
}

describe.skipIf(!hasRex)('rex_workflow Lua module (offline, via rex config check)', () => {
  it('passes the offline harness (fake rex API, real Lua 5.1)', () => {
    for (const d of ['state-gates', 'state-run', 'state-idle', 'state-last', 'state-node', 'state-return', 'node-ck/bin', 'node-ck/src/cli']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
    const r = spawnSync('rex', ['-S', path.join(tmp, 'no-server.sock'), '--autostart=false', 'config', 'check', HARNESS], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, HARNESS_MODULE: MODULE, HARNESS_DIR: tmp },
      timeout: 20_000,
    });
    expect(r.stdout + r.stderr).toMatch(/harness: all \d+ passed/);
    expect(r.status).toBe(0);
  });

  it('workflow_run launches with the same auto-closing script as launcherArgv', () => {
    // The harness checks the Lua argv against its own copy of the script; this ties both to launch.ts.
    const script = launcherArgv('/bin/rex-wf', [])[2]!;
    const lua = fs.readFileSync(MODULE, 'utf8');
    expect(lua).toContain(`local LAUNCH_SCRIPT = [[${script}]]`);
    expect(fs.readFileSync(HARNESS, 'utf8')).toContain(`local LAUNCHER = '${script}'`);
  });

  it('says about open panes what Home and the editor say', () => {
    expect(fs.readFileSync(MODULE, 'utf8')).toContain(`local ATTACH_NOTICE = "${ATTACH_NOTICE}"`);
  });

  it('runs rex-wf on the configured node exactly as bin/rex-wf runs its entry point', () => {
    // cli_argv bypasses bin/rex-wf (which runs the bare `node` on PATH unless REX_WF_NODE_BIN is set): it must start the same
    // entry point with the same flags, at the place init-lua records bin.
    const launcher = fs.readFileSync(path.join(ROOT, 'bin', 'rex-wf'), 'utf8');
    expect(launcher).toContain('exec "$node" --no-warnings=ExperimentalWarning "$root/src/cli/index.ts" "$@"');
    const lua = fs.readFileSync(MODULE, 'utf8');
    expect(lua).toContain('cfg.bin:match("^(.*)/bin/rex%-wf$")');
    expect(lua).toContain('local entry = root .. "/src/cli/index.ts"');
    expect(lua).toContain('argv = { cfg.node, "--no-warnings=ExperimentalWarning", entry }');
  });

  for (const keys of ['none', 'leader', 'direct'] as const) {
    it(`the init.lua that init-lua writes loads cleanly (--keys ${keys})`, async () => {
      const config = path.join(tmp, 'init.lua');
      const code = await runInitLua(['--yes', '--config', config, '--keys', keys], { out: () => {}, err: () => {}, env: { HOME: tmp }, root: ROOT, nodePath: process.execPath });
      expect(code).toBe(0);
      const r = configCheck(config);
      expect(r.status).toBe(0);
      const report = JSON.parse(r.stdout) as { actions: { name: string; category: string }[]; bindings: number; diagnostics: unknown[] };
      expect(report.diagnostics).toEqual([]);
      expect(report.actions.map((a) => a.name).sort()).toEqual(['workflow_canvas', 'workflow_focus_blocked', 'workflow_gates', 'workflow_needs_you', 'workflow_open', 'workflow_return_canvas', 'workflow_run']);
      expect(report.actions.every((a) => a.category === 'Workflow')).toBe(true);
      expect(report.bindings).toBe(keys === 'none' ? 0 : 5);
    });
  }

  it('an init.lua with server = … loads cleanly', async () => {
    const config = path.join(tmp, 'init.lua');
    const code = await runInitLua(['--yes', '--config', config, '--server', 'unix:///tmp/iso/rex.sock'], { out: () => {}, err: () => {}, env: { HOME: tmp }, root: ROOT, nodePath: process.execPath });
    expect(code).toBe(0);
    expect(fs.readFileSync(config, 'utf8')).toContain('server = "unix:///tmp/iso/rex.sock"');
    const r = configCheck(config);
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout) as { actions: { name: string }[]; diagnostics: unknown[] };
    expect(report.diagnostics).toEqual([]);
    expect(report.actions).toHaveLength(7);
  });
});
