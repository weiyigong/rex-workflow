import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from '../../src/cli/doctor.ts';
import { renderBlock } from '../../src/cli/initLua.ts';
import { collisions, luaBindings } from '../../src/cli/luaBindings.ts';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import { DAEMON_FEATURES, PROTOCOL_VERSION } from '../../src/schema/ipc.ts';
import { APP_VERSION, buildId } from '../../src/version.ts';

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
      case 'api': return '{"api_revision":41}';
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
    const checks: { name: string; status: string; message: string; hint?: string; details?: { mode?: string; reasons?: string[] } }[] = args.includes('--json') ? JSON.parse(out).checks : [];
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
    expect(commands).toEqual([['--version'], ['whoami', '--json'], ['keymap', '--json'], ['api', 'call', 'server.status'], ['config', 'check', '--json', config]]);
    expect(r.check('launch')).toMatchObject({ message: 'terminal canvas: no "rex-wf" plugin is registered', hint: expect.stringMatching(/^This is fine\. Optional/) });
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

  it('is not mentioned when it is not configured, but runs still open in its canvas while Rex has it', async () => {
    answering(plugin());
    const r = await doctor('--json');
    expect(r.check('plugin')).toBeUndefined();
    expect(r.check('launch')).toMatchObject({ status: 'pass', message: `native com.rexwf.canvas (plugin ${PLUGIN_VERSION})` });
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

describe('the running daemon and how a run would open', () => {
  /** Rex with the blocks, installed for the state folder of this doctor unless `other` names one. */
  function rexWithBlocks(o: { plugin?: object | null; api?: number; flavors?: string[]; stateDir?: string } = {}) {
    fs.writeFileSync(config, renderBlock({ root: dir, bin: process.execPath, node: process.execPath, keys: 'none', plugin: true, stateDir: o.stateDir ?? state }));
    const normal = response;
    const plugins = o.plugin === null ? [] : [{ name: PLUGIN_NAME, pid: 77, version: PLUGIN_VERSION, creators: ['com.rexwf'], ...o.plugin }];
    response = (args) => args[0] === 'api' ? JSON.stringify({ api_revision: o.api ?? 69, plugins })
      : args[0] === 'block' ? JSON.stringify({ creators: [{ creator: 'com.rexwf', flavors: (o.flavors ?? ['com.rexwf.home', 'com.rexwf.canvas']).map((flavor) => ({ flavor })) }] }) : normal(args);
  }

  let daemon: net.Server | null = null;
  let asked: string[] = [];
  afterEach(async () => {
    if (daemon) await new Promise((r) => daemon!.close(r));
    daemon = null;
  });
  /** Answers `hello` as a daemon does. The fields of `more` replace those of this build; `undefined` leaves one out. */
  async function running(more: object = {}) {
    fs.mkdirSync(state, { recursive: true });
    asked = [];
    daemon = net.createServer((sock) => {
      sock.on('error', () => {}).on('data', (d) => {
        const { id, method } = JSON.parse(String(d));
        asked.push(method);
        sock.write(`${JSON.stringify({ id, ok: true, result: { protocol: PROTOCOL_VERSION, pid: 4242, version: APP_VERSION, build: buildId(), features: [...DAEMON_FEATURES], ...more } })}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => daemon!.once('error', reject).listen(path.join(state, 'daemon.sock'), resolve));
  }
  const before = (feature: string) => DAEMON_FEATURES.filter((f) => f !== feature);

  it('passes both when all are of this build, with a daemon and without one', async () => {
    rexWithBlocks();
    const native = { status: 'pass', message: `native com.rexwf.canvas (plugin ${PLUGIN_VERSION})`, details: { mode: 'native', reasons: [] } };
    expect((await doctor('--json')).check('launch')).toMatchObject(native);
    await running();
    const files = () => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
    const was = files();
    const r = await doctor('--json');
    expect(r.check('daemon')).toMatchObject({ status: 'pass', message: `pid 4242, protocol 4, version ${APP_VERSION} (build ${buildId()})` });
    expect(r.check('launch')).toMatchObject(native);
    expect(asked).toEqual(['hello']);
    expect(files()).toEqual(was);
  });

  it('warns of a daemon from before native canvases, however new the plugin is, and stops nothing', async () => {
    rexWithBlocks();
    await running({ build: undefined, features: before('native_canvas') });
    const kill = vi.spyOn(process, 'kill');
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(/pid 4242.*predates this checkout.*native_canvas.*legacy\) presentation host until it restarts/), hint: expect.stringMatching(/^Let its active runs finish.*exits by itself.*Doctor stops nothing/) });
    expect(r.check('plugin')?.status).toBe('pass');
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(/^terminal canvas: the running daemon \(pid 4242\)/), details: { mode: 'terminal', reasons: [expect.any(String)] } });
    expect((await doctor()).out).toMatch(/\[WARN\] daemon: [\s\S]*\[WARN\] launch: terminal canvas/);
    expect(kill).not.toHaveBeenCalled();
    expect(asked).toEqual(['hello', 'hello']);
  });

  it.each([
    ['build', { build: '0123456789ab' }, /not started from this checkout as it is now: it is build 0123456789ab, and this rex-wf is /],
    ['version', { version: '9.9.9', build: undefined }, /it is version 9\.9\.9, and this rex-wf is /],
  ])('warns of a daemon of another %s, which still knows the canvas', async (_name, more, message) => {
    rexWithBlocks();
    await running(more);
    const r = await doctor('--json');
    expect(r.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(message) });
    expect(r.check('launch')?.details?.mode).toBe('native');
  });

  it('compares no build with a daemon that does not say one', async () => {
    await running({ build: undefined });
    expect((await doctor('--json')).check('daemon')?.status).toBe('pass');
  });

  it('tells a plugin of 0.3.0, from before the last fixes, from this one', async () => {
    expect(PLUGIN_VERSION).toBe('0.3.1');
    rexWithBlocks({ plugin: { version: '0.3.0' } });
    const r = await doctor('--json');
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: 'Rex runs version 0.3.0, and this rex-wf has 0.3.1', hint: expect.stringMatching(/plugin_restart/) });
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(/^native com\.rexwf\.canvas, drawn by older code/), details: { mode: 'native' } });
  });

  it.each<[string, Parameters<typeof rexWithBlocks>[0], RegExp, RegExp]>([
    ['no plugin is registered', { plugin: null }, /no "rex-wf" plugin is registered/, /config reload/],
    ['the plugin is down', { plugin: { creators: [], availability: { state: 'unavailable', message: 'it crashed' } } }, /it crashed/, /plugin_restart/],
    ['the plugin is too old to have a canvas', { plugin: { version: '0.2.0' }, flavors: ['com.rexwf.home'] }, /does not offer com\.rexwf\.canvas; Rex runs plugin 0\.2\.0, and this rex-wf has 0\.3\.1/, /plugin_restart/],
    ['Rex does not offer the block', { flavors: [] }, /Rex does not offer com\.rexwf\.canvas$/, /plugin_restart/],
    ['Rex has another revision', { api: 70 }, /revision 70 was not tested/, /API 69/],
    ['the plugin has other runs', { stateDir: '/elsewhere/rex-wf' }, /with the state folder \/elsewhere\/rex-wf, and this rex-wf uses /, /same REX_WF_STATE_DIR/],
  ])('says why a run opens in a terminal when %s', async (_name, o, message, hint) => {
    rexWithBlocks(o);
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(message), hint: expect.stringMatching(hint), details: { mode: 'terminal' } });
    expect(r.check('launch')!.message).toMatch(/^terminal canvas: /);
  });

  it('names every reason at once', async () => {
    rexWithBlocks({ plugin: null, stateDir: '/elsewhere' });
    await running({ features: [] });
    expect((await doctor('--json')).check('launch')?.details?.reasons).toEqual([expect.stringMatching(/running daemon/), expect.stringMatching(/no "rex-wf" plugin/), expect.stringMatching(/elsewhere/)]);
  });

  it('claims no mode that it cannot know', async () => {
    rexWithBlocks();
    const normal = response;
    response = (args) => (args[0] === 'api' ? null : normal(args));
    expect((await doctor('--json')).check('launch')).toMatchObject({ status: 'warn', message: 'Unknown: unavailable', details: { mode: 'unknown' } });
    await running({ protocol: 3 });
    const r = await doctor('--json');
    expect(r.check('daemon')?.status).toBe('fail');
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(/no run can start/), details: { mode: 'unknown' } });
  });

  it('takes a Rex without server.status for one without plugins', async () => {
    vi.mocked(spawnSync).mockImplementation(((_cmd: string, argv: string[]) => {
      const args = argv.slice(argv.indexOf('--autostart=false') + 1);
      const out = args[0] === 'api' ? null : response(args);
      return { status: out == null ? 1 : 0, stdout: out ?? '', stderr: out == null ? 'error: method_not_found' : '' };
    }) as typeof spawnSync);
    expect((await doctor('--json')).check('launch')).toMatchObject({ status: 'pass', details: { mode: 'terminal' } });
  });
});
