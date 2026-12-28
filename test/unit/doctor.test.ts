import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from '../../src/cli/doctor.ts';
import { renderBlock } from '../../src/cli/initLua.ts';
import { collisions, luaBindings } from '../../src/cli/luaBindings.ts';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../../src/plugin/contract.ts';

vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawnSync: vi.fn() }));

let dir: string;
let config: string;
let state: string;
let response: (args: string[]) => string | null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-doctor-'));
  config = path.join(dir, 'init.lua');
  state = path.join(dir, 'state');
  vi.stubEnv('REX_WF_STATE_DIR', state);
  vi.stubEnv('REX_CONFIG', config);
  vi.stubEnv('REX_WF_REX_SERVER', 'unix://' + path.join(dir, 'missing.sock'));
  vi.stubEnv('REX_WF_REX_BIN', undefined);
  vi.stubEnv('REX_WF_FAKE_AGENT', undefined);
  vi.stubEnv('REX_WF_PROVIDERS', undefined);
  vi.stubEnv('PATH', dir);
  for (const tool of ['rex', 'codex', 'claude', 'agy']) fs.writeFileSync(path.join(dir, tool), '', { mode: 0o755 });
  fs.writeFileSync(config, renderBlock({ root: dir, bin: process.execPath, node: process.execPath, keys: 'none' }));
  response = (args) => {
    switch (args[0]) {
      case '--version': return 'rex 1.0';
      case 'whoami': return '{"instance_id":"isolated","rex_version":"1.0","api_revision":41}';
      case 'keymap': return '{"bindings":[]}';
      case 'config': return '{"diagnostics":[],"actions":[{"name":"workflow_open"}]}';
      default: return null;
    }
  };
  vi.mocked(spawnSync).mockImplementation(((_cmd: string, argv: string[]) => {
    const out = response(argv.slice(argv.indexOf('--autostart=false') + 1));
    return { status: out == null ? 1 : 0, stdout: out ?? '', stderr: out == null ? 'unavailable' : '' };
  }) as typeof spawnSync);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function doctor(...args: string[]) {
  let out = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out += s, true));
  try {
    const code = await runDoctor(args);
    const checks: { name: string; status: string; message: string; hint?: string }[] = args.includes('--json') ? JSON.parse(out).checks : [];
    return { code, out, checks, check: (name: string) => checks.find((c) => c.name === name) };
  } finally {
    write.mockRestore();
  }
}

describe('read-only doctor', () => {
  it('reports all passes on a fresh machine and never starts a server, agent or daemon', async () => {
    const before = fs.readdirSync(dir);
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(r.check('node')?.message).toContain(process.execPath);
    expect(r.check('server')?.message).toContain('API 41');
    expect(r.check('providers')?.message).toContain(path.join(dir, 'agy'));
    expect(r.check('managed node')?.status).toBe('pass');
    expect(fs.readdirSync(dir)).toEqual(before);
    expect(fs.existsSync(state)).toBe(false);
    const commands = vi.mocked(spawnSync).mock.calls.map(([bin, argv]) => {
      expect(bin).toMatch(/sandbox-exec|bwrap/);
      const args = argv as string[];
      expect(args).toContain(path.join(dir, 'rex'));
      expect(args).toContain('--autostart=false');
      return args.slice(args.indexOf('--autostart=false') + 1);
    });
    expect(commands).toEqual([['--version'], ['whoami', '--json'], ['keymap', '--json'], ['config', 'check', '--json', config]]);
  });

  it('warns on an offline server, a single provider and missing optional init.lua', async () => {
    vi.stubEnv('REX_WF_PROVIDERS', 'codex');
    fs.unlinkSync(config);
    const normal = response;
    response = (args) => args[0] === 'whoami' ? null : args[0] === 'config' ? '{}' : normal(args);
    const r = await doctor();
    expect(r.code).toBe(0);
    expect(r.out).toContain('[WARN] server');
    expect(r.out).toContain('[WARN] providers');
    expect(r.out).toContain('rex-wf init-lua');
    expect(r.out).not.toContain('\x1b');
    expect(fs.existsSync(config)).toBe(false);
  });

  it('falls back to rex version and tolerates an older server with no keymap or API revision', async () => {
    response = ([cmd]) => ({ version: 'rex 0.9', whoami: '{"instance_id":"old"}', config: '{}' } as Record<string, string>)[cmd!] ?? null;
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.check('rex')?.message).toContain('rex 0.9');
    expect(r.check('server')?.status).toBe('warn');
    expect(r.check('server keymap')?.status).toBe('warn');
  });

  it('checks an explicit config, bad executable paths, corrupt state and missing tools without changing files', async () => {
    vi.stubEnv('REX_WF_PROVIDERS', 'none');
    vi.stubEnv('REX_WF_REX_BIN', path.join(dir, 'gone'));
    const custom = path.join(dir, 'other.lua');
    fs.writeFileSync(custom, renderBlock({ root: dir, bin: config, node: dir, keys: 'direct' }));
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'runs.json'), '{bad data');
    fs.writeFileSync(path.join(state, 'daemon.sock'), 'not a socket');
    const snapshot = () => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((f) => [f, fs.statSync(path.join(dir, f)).ctimeMs]);
    const before = snapshot();
    const r = await doctor('--json', '--config', custom);
    expect(r.code).toBe(1);
    expect(r.check('lua')?.message).toContain(custom);
    for (const name of ['providers', 'rex', 'runs', 'managed node', 'managed bin', 'daemon']) {
      expect(r.check(name), name).toMatchObject({ status: 'fail', hint: expect.any(String) });
    }
    expect(snapshot()).toEqual(before);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('fails invalid config checks and a state path that is a file', async () => {
    fs.writeFileSync(state, 'occupied');
    const normal = response;
    response = (args) => args[0] === 'config' ? '{"diagnostics":[{"severity":"error","message":"broken Lua"}]}' : normal(args);
    const r = await doctor('--json');
    expect(r.code).toBe(1);
    expect(r.check('config')).toMatchObject({ status: 'fail', message: expect.stringContaining('broken Lua') });
    expect(r.check('state')?.status).toBe('fail');
  });
});

describe('offline shortcuts', () => {
  it.each([
    ['keys="leader"', 'ctrl+alt+shift+w>c'],
    ['keys="leader", leader="ctrl+x"', 'ctrl+x>o'],
    ['keys="leader", leader="ctrl+x"', 'ctrl+x'],
    ['keys="direct"', 'shift+alt+ctrl+w'],
    ['keys=true', 'ctrl+alt+shift+r'],
    ['keys={ workflow_open = "cmd+q" }', 'cmd+q'],
    ["keys={ ['workflow_needs_you'] = 'cmd+k>g' }", 'cmd+k>g'],
  ])('finds %s against %s in multiline Lua', (options, key) => {
    const lua = `rex.bind( '${key}', 'other.action' )\nrequire ('rex_workflow').setup({\n  ${options},\n})`;
    expect(collisions(luaBindings(lua).bindings)).toContainEqual(expect.stringContaining('other.action'));
  });
  it('ignores comments, quoted code, unrelated tables and palette-only setup', () => {
    const lua = `-- require("rex_workflow").setup({ keys = "direct" })
      local sample = 'require("rex_workflow").setup({ keys = "direct" })'
      --[[ rex.bind("cmd+h", "foo") ]]
      other.setup({ keys = "direct" })
      require("rex_workflow").setup({ keys = false, env = { keys = "direct" } })
      rex.bind("ctrl+alt+shift+w", "other.action")`;
    expect(luaBindings(lua).bindings).toHaveLength(1);
  });
});

describe('the opt-in plugin', () => {
  const installed = () => fs.writeFileSync(config, renderBlock({ root: dir, bin: process.execPath, node: process.execPath, keys: 'none', plugin: true }));
  const types = (...flavors: string[]) => ({ creators: [{ creator: 'com.rexwf', flavors: flavors.map((flavor) => ({ flavor })) }] });
  const answering = (status: object | null, offered: object | null = types('com.rexwf.home', 'com.rexwf.canvas')) => {
    const normal = response;
    response = (args) => (args[0] === 'api' ? status && JSON.stringify(status) : args[0] === 'block' ? offered && JSON.stringify(offered) : normal(args));
  };
  const plugin = (more: object = {}) => ({ api_revision: 69, plugins: [{ name: PLUGIN_NAME, pid: 77, version: PLUGIN_VERSION, creators: ['com.rexwf'], ...more }] });

  it('is not mentioned, and not asked about, when it is not configured', async () => {
    answering(plugin());
    expect((await doctor('--json')).check('plugin')).toBeUndefined();
    expect(vi.mocked(spawnSync).mock.calls.some(([, argv]) => (argv as string[]).includes('server.status'))).toBe(false);
  });

  it('passes when Rex runs this version', async () => {
    installed();
    answering(plugin({ restarts: 2 }));
    expect((await doctor('--json')).check('plugin')).toMatchObject({ status: 'pass', message: `Home, Needs You, Monitor and Canvas with the decision card: version ${PLUGIN_VERSION}, pid 77, restarted 2 times` });
    const asked = vi.mocked(spawnSync).mock.calls.map(([, argv]) => argv as string[]).filter((a) => a.includes('api'));
    expect(asked.map((a) => a.slice(a.indexOf('api')))).toEqual([['api', 'call', 'server.status']]);
  });

  it.each([
    ['does not offer it', types('com.rexwf.home', 'com.rexwf.needs_you'), /Rex does not offer com\.rexwf\.canvas/],
    ['has no blocks at all', { creators: null }, /Rex does not offer com\.rexwf\.canvas/],
    ['does not say', null, /Rex did not say whether it has com\.rexwf\.canvas: unavailable/],
  ])('says that runs stay in a terminal where a healthy plugin of this version %s', async (_name, offered, message) => {
    installed();
    answering(plugin(), offered);
    const r = await doctor('--json');
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: expect.stringMatching(message), hint: expect.stringMatching(/plugin_restart/) });
    expect(r.check('plugin')!.message).toMatch(/runs use the terminal canvas/);
    expect(r.code).toBe(0);
    // One more read-only call, in the same sandbox as the others.
    const asked = vi.mocked(spawnSync).mock.calls.filter(([, argv]) => (argv as string[]).includes('types'));
    expect(asked).toHaveLength(1);
    expect((asked[0]![1] as string[]).slice(-3)).toEqual(['block', 'types', '--json']);
    expect((asked[0]![2] as { timeout?: number }).timeout).toBeLessThanOrEqual(4000);
  });

  it.each([
    ['an old version after an update', plugin({ version: '0.0.1' }), /version 0\.0\.1/, /plugin_restart/],
    ['a crash', plugin({ creators: [], availability: { state: 'unavailable', message: 'the plugin crashed' } }), /the plugin crashed/, /plugin_restart/],
    ['a bye', plugin({ creators: [], last_error: { plugin_message: 'tested with 69 only' } }), /tested with 69 only/, /plugin_restart/],
    ['another revision', { ...plugin(), api_revision: 80 }, /revision 80 was not tested/, /terminal canvas/],
    ['a config that was not reloaded', { api_revision: 69, plugins: [] }, /no "rex-wf" plugin/, /config reload/],
    ['Rex offline', null, /unknown/, /Open Rex/],
  ])('warns, and never fails, on %s', async (_name, status, message, hint) => {
    installed();
    answering(status);
    const r = await doctor('--json');
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: expect.stringMatching(message), hint: expect.stringMatching(hint) });
    expect(r.code).toBe(0);
  });
});
