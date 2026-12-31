import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Check } from '../../src/cli/checks.ts';
import { notificationCheck } from '../../src/cli/doctorLaunch.ts';
import { readNotifyPrefs } from '../../src/engine/notify.ts';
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf doctor-'));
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
  live = null;
  vi.mocked(spawnSync).mockImplementation(((cmd: string, argv: string[]) => {
    const out = cmd === '/bin/ps' ? live : response(argv.slice(argv.indexOf('--autostart=false') + 1));
    return { status: out == null ? 1 : 0, stdout: out ?? '', stderr: out == null ? 'unavailable' : '' };
  }) as typeof spawnSync);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A command as a shell reads it. */
const words = (command: string): string[] => execFileSync('/bin/bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf8' }).split('\0').slice(0, -1);
/** The commands for the user that a hint has, whatever program and server they name. */
const commandsIn = (hint = ''): string[][] =>
  [...hint.matchAll(/(?:Run |then |restarted: |again: |it: |plugin: |waits \()((?:(?!, and ).)*?(?:config reload(?: on the machine .*?\))?|server\.plugin_restart '.*?'|com\.rexwf\.needs_you))/g)].map(([, c]) => words(c!.replace(/ on the machine.*/, ' REMOTE')));
const RESTART = ['api', 'call', 'server.plugin_restart', '{"name":"rex-wf"}'];
const RELOAD = ['config', 'reload'];
const OPEN = ['block', 'new', 'com.rexwf.needs_you'];
/** The server that these tests name. */
const here = () => ['rex', '-S', `unix://${path.join(dir, 'missing.sock')}`, '--autostart=false'];

/** What `ps` says of the running plugin: its command line, or null when it cannot say. */
let live: string | null = null;
const started = (...args: string[]) => ['/usr/bin/node', '--no-warnings=ExperimentalWarning', '/x/src/cli/index.ts', 'plugin', ...args].join(' ') + '\n';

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
    expect(r.check('launch')).toMatchObject({ message: 'terminal canvas: Rex API revision 41 was not tested with the plugin (69 was); no "rex-wf" plugin is registered', hint: expect.stringMatching(/^This is fine\. Optional/) });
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
    vi.stubEnv('REX_WF_STATE_DIR', undefined);
    live = started();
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
    ['does not say', null, /runs may use the terminal canvas: Rex did not say whether it has com\.rexwf\.canvas: unavailable/],
  ])('says that runs stay in a terminal where a healthy plugin of this version %s', async (_name, offered, message) => {
    installed();
    answering(plugin(), offered);
    const r = await doctor('--json');
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: expect.stringMatching(message), hint: expect.stringMatching(offered ? /plugin_restart/ : /Open Rex/) });
    expect(r.check('launch')?.details?.mode).toBe(offered ? 'terminal' : 'unknown');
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
    ['a plugin that is down and says no version', plugin({ version: undefined, creators: [], availability: { state: 'unavailable' } }), /terminal canvas: the plugin does not run: the plugin is not running$/, /plugin_restart/],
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
  function rexWithBlocks(o: { plugin?: object | null; api?: number; flavors?: string[]; stateDir?: string; live?: string | null } = {}) {
    fs.writeFileSync(config, renderBlock({ root: dir, bin: process.execPath, node: process.execPath, keys: 'none', plugin: true, stateDir: o.stateDir ?? state }));
    const normal = response;
    live = o.live === undefined ? started('--state-dir', o.stateDir ?? state) : o.live;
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
    expect(r.check('daemon')).toMatchObject({ status: 'pass', message: `pid 4242, protocol 5, version ${APP_VERSION} (build ${buildId()})` });
    expect(r.check('launch')).toMatchObject(native);
    expect(asked).toEqual(['hello']);
    expect(files()).toEqual(was);
  });

  it('warns of a daemon that does not name native canvases, and claims no terminal for it: 5b2652f did not name them, and opens them', async () => {
    rexWithBlocks();
    // What `hello` of 5b2652f says, word for word.
    await running({ version: '0.1.0', build: undefined, features: ['notify', 'reply_sources', 'same_host', 'shell_argv', 'shell_result_json', 'notify_hooks', 'wait_signal'] });
    const kill = vi.spyOn(process, 'kill');
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(/pid 4242.*may predate this checkout.*native_canvas.*legacy\) presentation host until it restarts/), hint: expect.stringMatching(/^Let its active runs finish \(env -u REX_WF_RUN rex-wf status --all\).*exits by itself.*once no run is active: kill 4242\. Doctor stops nothing/) });
    expect(r.check('plugin')?.status).toBe('pass');
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: 'unconfirmed: running daemon (pid 4242) does not advertise `native_canvas`; it may open a native block or fall back to a terminal canvas', details: { mode: 'unknown', reasons: [expect.any(String)] } });
    expect((await doctor()).out).toMatch(/\[WARN\] daemon: [\s\S]*\[WARN\] launch: unconfirmed/);
    expect(kill).not.toHaveBeenCalled();
    expect(asked).toEqual(['hello', 'hello']);
  });

  it('says a terminal of such a daemon only for a reason of its own, and names both', async () => {
    rexWithBlocks({ flavors: ['com.rexwf.home'] });
    await running({ build: undefined, features: before('native_canvas') });
    const r = await doctor('--json');
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(/^terminal canvas: Rex does not offer com\.rexwf\.canvas; running daemon \(pid 4242\) does not advertise/), hint: expect.stringMatching(/plugin_restart.*See daemon above/), details: { mode: 'terminal', reasons: [expect.any(String), expect.any(String)] } });
  });

  it.each([
    ['build', { build: '0123456789ab' }, /not started from this checkout as it is now: it is build 0123456789ab, and this rex-wf is /],
    ['version', { version: '9.9.9' }, /it is version 9\.9\.9, and this rex-wf is /],
  ])('warns of a daemon of another %s, which still knows the canvas', async (_name, more, message) => {
    rexWithBlocks();
    await running(more);
    const r = await doctor('--json');
    expect(r.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(message) });
    expect(r.check('launch')?.details?.mode).toBe('native');
  });

  it.each<[string, string | undefined, RegExp]>([
    ['says none', undefined, /does not say which build it is/],
    ['has one without a hash', '5b2652f49bf3-dirty', /its build \(5b2652f49bf3-dirty\) could not be verified/],
    ['could not read its own code', 'unknown', /its build \(unknown\) could not be verified/],
    ['marks it as unverified', `src-${'0'.repeat(12)}-unverified`, /could not be verified/],
  ])('takes no daemon for one of this build that %s', async (_name, build, message) => {
    rexWithBlocks();
    await running({ build });
    const r = await doctor('--json');
    expect(r.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(message) });
    expect(r.check('launch')?.details?.mode).toBe('native'); // which it says itself
  });

  it.each<[string, object, string[]]>([
    ['a command for a pid', { pid: '1; touch /tmp/x' }, ['pid']],
    ['a pid that no process has', { pid: -1 }, ['pid']],
    ['a pid that is no whole number', { pid: 1.5 }, ['pid']],
    ['no pid', { pid: undefined }, ['pid']],
    ['features that are one text', { features: 'native_canvas' }, ['features']],
    ['features that are no texts', { features: ['native_canvas', 7] }, ['features']],
    ['a version that is none', { version: { a: 1 } }, ['version']],
  ])('trusts no hello that has %s', async (_name, more, wrong) => {
    rexWithBlocks();
    await running(more);
    const r = await doctor('--json');
    const d = r.check('daemon')!;
    expect(d).toMatchObject({ status: 'warn', message: expect.stringContaining(`what it says of its ${wrong.join(', ')} is not valid`) });
    if (wrong[0] === 'pid') expect([d.hint, d.message, r.check('launch')!.message].join().replace(buildId(), '')).not.toMatch(/kill|touch|-1|1\.5/);
    if (wrong[0] === 'features') expect(r.check('launch')?.details?.mode).toBe('unknown');
  });

  it('gives no kill for a pid that is not the one that the daemon wrote down', async () => {
    await running({ build: '0123456789ab' });
    fs.writeFileSync(path.join(state, 'daemon.pid'), '4243\n');
    expect((await doctor('--json')).check('daemon')!.hint).not.toContain('kill');
    fs.writeFileSync(path.join(state, 'daemon.pid'), '4242\n');
    expect((await doctor('--json')).check('daemon')!.hint).toContain('kill 4242.');
  });

  it('writes no control characters of others to the terminal', async () => {
    rexWithBlocks({ plugin: { version: '0.3.0\x1b[2J\u202e', creators: ['com.rexwf'] } });
    await running({ version: '9\x1b]0;x\x07\n[PASS] fake', build: '\u009b31m' });
    const { out } = await doctor();
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
    expect(out).not.toMatch(/^\[PASS\] fake/m);
  });

  it('says of a daemon that does not answer as one what is wrong, and what to do about just that', async () => {
    fs.mkdirSync(state, { recursive: true });
    const file = path.join(state, 'daemon.sock');
    // A daemon that was killed leaves its socket.
    const { spawnSync: spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))', file]);
    rexWithBlocks();
    const gone = await doctor('--json');
    expect(gone.check('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(/nobody listens there/), hint: expect.stringMatching(/next command starts a new daemon.*Doctor removes nothing/) });
    expect(gone.check('launch')).toMatchObject({ status: 'pass', details: { mode: 'native' } }); // by the daemon that starts then
    expect(fs.statSync(file).isSocket()).toBe(true);
    fs.rmSync(file);

    fs.writeFileSync(file, 'x');
    expect((await doctor('--json')).check('daemon')).toMatchObject({ status: 'fail', message: expect.stringMatching(/another kind of file/), hint: expect.stringMatching(/move it away yourself/) });
    fs.rmSync(file);

    await running({ protocol: 3 });
    expect((await doctor('--json')).check('daemon')).toMatchObject({ status: 'fail', message: expect.stringMatching(/protocol 3, expected 5: the daemon is of an older rex-wf/), hint: expect.stringMatching(/finish its runs\. Then, once no run is active: kill 4242/) });
    await new Promise((r) => daemon!.close(r));
    await running({ protocol: 'four' });
    expect((await doctor('--json')).check('daemon')).toMatchObject({ status: 'fail', message: expect.stringMatching(/not as a rex-wf daemon/) });
    await new Promise((r) => daemon!.close(r));

    if (process.getuid!() !== 0) {
      await running();
      fs.chmodSync(file, 0);
      expect((await doctor('--json')).check('daemon')).toMatchObject({ status: 'fail', message: expect.stringMatching(/no permission \(EACCES\)/), hint: expect.stringMatching(/permissions/) });
      await new Promise((r) => daemon!.close(r));
    }
    daemon = net.createServer((sock) => void sock.on('error', () => {}).resume());
    await new Promise<void>((r) => daemon!.listen(file, r));
    expect((await doctor('--json')).check('daemon')).toMatchObject({ status: 'fail', message: expect.stringMatching(/does not answer in time/), hint: expect.stringMatching(/try again.*daemon\.log/) });
  });

  describe('notifications', () => {
    const prefs = (p: object) => (fs.mkdirSync(state, { recursive: true }), fs.writeFileSync(path.join(state, 'notify.json'), JSON.stringify(p)));
    const mac = (platform = 'darwin') => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    const all = { gate: ['rex', 'macos'], hold: ['rex', 'macos'], finish: ['rex', 'macos'] };
    const check = (canvas: 'native' | 'terminal' | 'unknown', p: object, platform = 'darwin') => {
      const checks: Check[] = [{ name: 'launch', status: 'pass', message: '', details: { mode: canvas } }];
      prefs(p);
      notificationCheck(checks, readNotifyPrefs(), platform);
      return checks.at(-1)!;
    };

    it('of a native canvas with Rex only: nothing would tell anyone, and the way out is named', async () => {
      rexWithBlocks();
      mac();
      const r = await doctor('--json');
      expect(r.check('notifications')).toMatchObject({
        status: 'warn', message: expect.stringMatching(/^gate: rex; hold: rex; finish: rex\. .*OSC 7501.*gate, hold, finish$/),
        hint: expect.stringMatching(/Needs You.*rex-wf notify --gate rex,macos --hold rex,macos --finish rex,macos.*never the task/),
        details: { canvas: 'native', silent: ['gate', 'hold', 'finish'], channels: { gate: ['rex'] } },
      });
      expect(r.code).toBe(0);
      const { out } = await doctor();
      expect(out).toMatch(/\[WARN\] notifications: gate: rex;[^\n]*\n {7}\S[^\n]*rex-wf notify --gate rex,macos/);
    });

    it('of a native canvas with macOS alerts: fine, in both forms', async () => {
      rexWithBlocks();
      mac();
      prefs(all);
      expect((await doctor('--json')).check('notifications')).toMatchObject({ status: 'pass', message: expect.stringContaining('gate: rex, macos') });
      expect((await doctor()).out).toContain('[PASS] notifications: gate: rex, macos;');
    });

    it.each(['darwin', 'linux'])('of a terminal canvas with Rex only: fine (%s)', async (platform) => {
      rexWithBlocks({ plugin: null });
      mac(platform);
      expect((await doctor('--json')).check('notifications')).toMatchObject({ status: 'pass', details: { canvas: 'terminal', silent: [] } });
    });

    it('names only the events that nothing tells, and not one that was turned off', () => {
      expect(check('native', { ...all, hold: ['rex'], finish: [] })).toMatchObject({ status: 'warn', details: { silent: ['hold'] } });
      expect(check('native', { gate: ['sound'], hold: ['macos'], finish: [] })).toMatchObject({ status: 'pass' });
      expect(check('unknown', {})).toMatchObject({ status: 'pass', message: expect.stringContaining('only where the run opens in a terminal canvas') });
    });

    it('elsewhere than on macOS: what there is instead, and no command that does nothing', () => {
      const linux = check('native', {}, 'linux');
      expect(linux).toMatchObject({ status: 'warn', hint: expect.stringMatching(/Needs You.*terminal canvas.*notification hook/) });
      expect(linux.hint).not.toContain('macos');
      // Each event for itself: none of these three is told of, whatever else is set for it.
      expect(check('native', { gate: ['rex', 'macos'], hold: ['sound'], finish: ['rex'] }, 'linux')).toMatchObject({
        status: 'warn', message: expect.stringMatching(/OSC 7501.*macos and sound do nothing here \(gate, hold\), so nothing alerts you of: gate, hold, finish$/),
        details: { silent: ['gate', 'hold', 'finish'], off: [], effective: { gate: [], hold: [], finish: [] } },
      });
      expect(check('terminal', { gate: ['rex', 'macos'], hold: ['sound'], finish: [] }, 'linux')).toMatchObject({
        status: 'warn', message: expect.stringMatching(/finish: none.*nothing alerts you of: hold$/), details: { silent: ['hold'], off: ['finish'], effective: { gate: ['rex'], hold: [], finish: [] } },
      });
      expect(check('native', { gate: [], hold: [], finish: [] }, 'linux')).toMatchObject({ status: 'pass', details: { silent: [], off: ['gate', 'hold', 'finish'] } });
      expect(check('terminal', all, 'linux')).toMatchObject({ status: 'warn', message: expect.stringContaining('do nothing here') });
      expect(check('terminal', {}, 'linux').status).toBe('pass');
    });
  });

  it.each(['0.3.3'])('tells a plugin of %s from this one, without a word on which is newer', async (version) => {
    expect(PLUGIN_VERSION).toBe('0.3.2');
    rexWithBlocks({ plugin: { version } });
    const r = await doctor('--json');
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: `plugin version ${version} differs from this rex-wf's 0.3.2`, hint: expect.stringMatching(/plugin_restart/) });
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: `native com.rexwf.canvas: plugin version ${version} differs from this rex-wf's 0.3.2`, details: { mode: 'native' } });
  });

  it.each([['0.3.1', 'is version 0.3.1'], ['0.4.0', 'is version 0.4.0'], [undefined, 'does not say its version']])('says that runs open in a terminal while a plugin of version %s runs, which refuses this daemon', async (version, is) => {
    rexWithBlocks({ plugin: { version } });
    const r = await doctor('--json');
    const message = expect.stringContaining(`terminal canvas: the running plugin ${is}, and this rex-wf needs 0.3.2, or a later one of 0.3`);
    expect(r.check('launch')).toMatchObject({ status: 'warn', message, hint: expect.stringContaining('until the plugin is restarted: '), details: { mode: 'terminal' } });
    expect(r.check('plugin')).toMatchObject({ status: 'warn', message: expect.stringContaining('runs use the terminal canvas'), hint: expect.stringContaining('until the plugin is restarted: ') });
    for (const name of ['plugin', 'launch']) expect(commandsIn(r.check(name)!.hint), name).toEqual([[...here(), ...RESTART]]);
  });

  const usual = (home: string) => `unix://${home.replace(/ /g, '%20')}/Library/Application%20Support/rex/server.sock`;
  const name = (o: { wf?: string; rex?: string; platform?: string }) => {
    vi.stubEnv('HOME', dir);
    vi.stubEnv('REX_WF_REX_SERVER', o.wf);
    vi.stubEnv('REX_SERVER', o.rex);
    vi.spyOn(process, 'platform', 'get').mockReturnValue((o.platform ?? 'darwin') as NodeJS.Platform);
  };
  /** All that doctor tells the user to type in the cases where it does: restart, reload, open. */
  async function told(): Promise<string[][]> {
    const all: string[][] = [];
    const add = async (o: Parameters<typeof rexWithBlocks>[0], ...from: string[]) => {
      rexWithBlocks(o);
      const r = await doctor('--json');
      for (const n of from) {
        const found = commandsIn(r.check(n)!.hint);
        expect(found.length, `${n}: ${r.check(n)!.hint}`).toBeGreaterThan(0);
        all.push(...found);
      }
    };
    // Too old, of another version, and down.
    for (const plugin of [{ version: '0.3.1' }, { version: '0.3.3' }, { creators: [], availability: { state: 'unavailable' } }]) await add({ plugin }, 'plugin', 'launch');
    await add({ plugin: null }, 'plugin', 'launch'); // configured, and not registered
    await add({ stateDir: '/elsewhere' }, 'launch');
    await add({}, 'notifications');
    return all;
  }

  it.each<[string, (home: string) => Parameters<typeof name>[0]]>([
    ['nothing is set', () => ({})],
    ['Rex has set its usual server, as in each of its panes', (home) => ({ rex: usual(home) })],
    ['the variable is empty', () => ({ wf: '' })],
  ])('gives the short commands where %s', async (_what, set) => {
    name(set(dir));
    const all = await told();
    for (const c of [RESTART, RELOAD, OPEN]) expect(all).toContainEqual(['rex', ...c]);
    expect(all.filter((c) => c.includes('-S'))).toEqual([]);
    rexWithBlocks({ plugin: { version: '0.3.1' } });
    expect((await doctor('--json')).check('launch')!.hint).toContain(`restarted: rex api call server.plugin_restart '{"name":"rex-wf"}'`);
    rexWithBlocks({ plugin: null });
    for (const c of ['plugin', 'launch']) expect((await doctor('--json')).check(c)!.hint).toMatch(/^Run rex config reload\. Until then/);
  });

  it.each<[string, (home: string) => Parameters<typeof name>[0], (home: string) => string]>([
    ['REX_WF_REX_SERVER', () => ({ wf: "unix:///tmp/it's mine/$(x).sock" }), () => "unix:///tmp/it's mine/$(x).sock"],
    ['REX_WF_REX_SERVER, a path with spaces', (home) => ({ wf: path.join(home, 'my rex.sock') }), (home) => path.join(home, 'my rex.sock')],
    ['REX_SERVER', () => ({ rex: 'unix:///tmp/iso/rex.sock' }), () => 'unix:///tmp/iso/rex.sock'],
    ['REX_WF_REX_SERVER before REX_SERVER', () => ({ wf: 'unix:///tmp/b.sock', rex: 'unix:///tmp/a.sock' }), () => 'unix:///tmp/b.sock'],
    ['REX_WF_REX_SERVER before the usual one', (home) => ({ wf: 'unix:///tmp/b.sock', rex: usual(home) }), () => 'unix:///tmp/b.sock'],
    ['REX_SERVER, a control character in it', () => ({ rex: 'unix:///tmp/a\nb\u202e\\\'c.sock' }), () => 'unix:///tmp/a\nb\u202e\\\'c.sock'],
  ])('names the server of %s in every command', async (_what, set, server) => {
    name(set(dir));
    const all = await told();
    const at = ['rex', '-S', server(dir), '--autostart=false'];
    for (const c of [RESTART, RELOAD, OPEN]) expect(all).toContainEqual([...at, ...c]);
    expect(all.filter((c) => c.slice(0, 4).join() !== at.join())).toEqual([]);
    rexWithBlocks({ plugin: null });
    expect((await doctor()).out).not.toMatch(/[\x00-\x09\x0b-\x1f\u202e]/);
  });

  it('names the address of the usual server of macOS on Linux, where it is another one', async () => {
    name({ rex: usual(dir), platform: 'linux' });
    rexWithBlocks({ plugin: { version: '0.3.1' } });
    expect(commandsIn((await doctor('--json')).check('launch')!.hint)).toEqual([['rex', '-S', usual(dir), '--autostart=false', ...RESTART]]);
  });

  it('sends the user to the machine of a remote server for a reload, which is refused from here', async () => {
    name({ wf: 'devbox' });
    rexWithBlocks({ plugin: null });
    const r = await doctor('--json');
    for (const n of ['plugin', 'launch']) expect(r.check(n)!.hint).toMatch(/^Run rex config reload on the machine of the Rex server devbox \(it refuses that from another one\)\. Until then/);
    rexWithBlocks({ plugin: { version: '0.3.1' } });
    expect(commandsIn((await doctor('--json')).check('launch')!.hint)).toEqual([['rex', '-S', 'devbox', '--autostart=false', ...RESTART]]); // that goes from anywhere
  });

  it('names the program that is used, too', async () => {
    const bin = path.join(dir, 'my rex');
    fs.writeFileSync(bin, '', { mode: 0o755 });
    vi.stubEnv('REX_WF_REX_BIN', bin);
    name({});
    const all = await told();
    for (const c of [RESTART, RELOAD, OPEN]) expect(all).toContainEqual([bin, ...c]);
    expect(all.filter(([program]) => program !== bin)).toEqual([]);
  });

  it.each<[string, Parameters<typeof rexWithBlocks>[0], RegExp, RegExp]>([
    ['no plugin is registered', { plugin: null }, /no "rex-wf" plugin is registered/, /config reload/],
    ['the plugin is down', { plugin: { creators: [], availability: { state: 'unavailable', message: 'it crashed' } } }, /it crashed/, /plugin_restart/],
    ['the plugin is too old to have a canvas', { plugin: { version: '0.2.0' }, flavors: ['com.rexwf.home'] }, /does not offer com\.rexwf\.canvas; the running plugin is version 0\.2\.0, and this rex-wf needs 0\.3\.2/, /plugin_restart/],
    ['Rex does not offer the block', { flavors: [] }, /Rex does not offer com\.rexwf\.canvas$/, /plugin_restart/],
    ['Rex has another revision', { api: 70 }, /revision 70 was not tested/, /API 69/],
    ['the plugin has other runs', { stateDir: '/elsewhere/rex-wf' }, /running plugin has the state folder \/elsewhere\/rex-wf, and this rex-wf uses /, /same REX_WF_STATE_DIR/],
  ])('says why a run opens in a terminal when %s', async (_name, o, message, hint) => {
    rexWithBlocks(o);
    const r = await doctor('--json');
    expect(r.code).toBe(0);
    expect(r.check('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(message), hint: expect.stringMatching(hint), details: { mode: 'terminal' } });
    expect(r.check('launch')!.message).toMatch(/^terminal canvas: /);
  });

  it('names every reason at once, and gives no hint that cannot help', async () => {
    rexWithBlocks({ plugin: null, api: 70, stateDir: '/elsewhere' });
    await running({ features: [] });
    const r = await doctor('--json');
    expect(r.check('launch')?.details?.reasons).toEqual([expect.stringMatching(/revision 70/), expect.stringMatching(/no "rex-wf" plugin/), expect.stringMatching(/plugin line of init\.lua has the state folder \/elsewhere/), expect.stringMatching(/running daemon/)]);
    rexWithBlocks({ api: 70, plugin: { version: '0.2.0', creators: [], last_error: { message: 'it crashed' } } });
    const down = await doctor('--json');
    for (const name of ['plugin', 'launch']) {
      expect(down.check(name)!.message, name).toMatch(/revision 70.*does not run: it crashed.*version 0\.2\.0 differs/);
      expect(down.check(name)!.hint, name).toMatch(/API 69/);
      expect(down.check(name)!.hint, name).not.toMatch(/plugin_restart|config reload/);
    }
  });

  describe('which runs the plugin has', () => {
    /** init.lua with this command, and the plugin that runs with the arguments `ps`. */
    async function launch(command: string, ps: string | null) {
      rexWithBlocks({ live: ps });
      fs.writeFileSync(config, `if rex.plugin then rex.plugin{ name = "rex-wf", command = ${command} } end\n`);
      return (await doctor('--json')).check('launch')!;
    }
    const lua = (...args: string[]) => `{ ${['node', '/x/src/cli/index.ts', 'plugin', ...args].map((a) => JSON.stringify(a)).join(', ')} }`;

    it('goes by the running one, in either spelling, and the last of several', async () => {
      for (const args of [['--state-dir', state], [`--state-dir=${state}`], ['--state-dir', '/other', `--state-dir=${state}`], ['--state-dir', state, '--path', '/a b:/c d']]) {
        expect(await launch(lua(...args), started(...args)), args.join(' ')).toMatchObject({ status: 'pass', details: { mode: 'native' } });
      }
      for (const args of [['--state-dir', '/other'], ['--state-dir=/other'], [`--state-dir=${state}`, '--state-dir', '/other']]) {
        expect(await launch(lua(...args), started(...args)), args.join(' ')).toMatchObject({ status: 'warn', message: expect.stringMatching(/running plugin has the state folder \/other/), details: { mode: 'terminal' } });
      }
    });

    it('says so when init.lua was changed and the plugin was not started again', async () => {
      const was = started('--state-dir', '/other');
      expect(await launch(lua('--state-dir', state), was)).toMatchObject({ message: expect.stringMatching(/running plugin has the state folder \/other.*init\.lua has another command/), details: { mode: 'terminal' } });
      expect(await launch(lua('--state-dir', '/other'), started('--state-dir', state))).toMatchObject({ status: 'warn', message: expect.stringMatching(/^native .*init\.lua has another command/), details: { mode: 'native' } });
    });

    it('reads init.lua the same way, and takes it for no proof of what runs', async () => {
      for (const args of [['--state-dir', '/other'], ['--state-dir=/other'], [`--state-dir=${state}`, '--state-dir=/other']]) {
        expect(await launch(lua(...args), null), args.join(' ')).toMatchObject({ message: expect.stringMatching(/plugin line of init\.lua has the state folder \/other/), details: { mode: 'terminal' } });
      }
      for (const args of [[`--state-dir=${state}`], ['--state-dir', '/other', '--state-dir', state]]) {
        expect(await launch(lua(...args), null), args.join(' ')).toMatchObject({ status: 'warn', message: expect.stringMatching(/^unconfirmed: .*could not be checked: its command line cannot be read, and init\.lua may have changed/), details: { mode: 'unknown' } });
      }
    });

    it('guesses no folder from an expression, a relative path or a command that is not a plugin', async () => {
      const unresolved = { status: 'warn', message: expect.stringMatching(/^unconfirmed: which state folder the plugin line of init\.lua gives the plugin cannot be told/), details: { mode: 'unknown' } };
      for (const command of ['{ "rex-wf", "plugin", "--state-dir", os.getenv("DIR") }', '{ "rex-wf", "plugin", "--state-dir=" .. dir }', 'make_command("--state-dir", "/other")', '{ "my-wrapper" }', '{ "rex-wf", "plugin", "--state-dir" }']) {
        const c = await launch(command, null);
        expect(c, command).toMatchObject(unresolved);
        expect(c.message, command).not.toMatch(/folder DIR|\/other/);
      }
      expect(await launch(lua('--state-dir', 'here/wf'), null)).toMatchObject({ message: expect.stringMatching(/^unconfirmed: .*relative state folder here\/wf/), details: { mode: 'unknown' } });
      expect(await launch('{ "rex-wf", "plugin", "--state-dir", os.getenv("DIR") }', started('--state-dir', state))).toMatchObject({ status: 'pass' }); // what runs is known
    });

    it('takes a plugin without the flag for that of the usual folder only', async () => {
      const custom = await launch(lua(), started());
      expect(custom).toMatchObject({ status: 'warn', message: expect.stringMatching(/^unconfirmed: the command line of the running plugin has no --state-dir, so the plugin uses the REX_WF_STATE_DIR of Rex itself, or else /), details: { mode: 'unknown' } });
      vi.stubEnv('REX_WF_STATE_DIR', undefined);
      expect(await launch(lua(), started())).toMatchObject({ status: 'pass', details: { mode: 'native' } });
    });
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
      const out = args[0] === 'api' ? null : response(args); // `ps` is not asked: there is no plugin
      return { status: out == null ? 1 : 0, stdout: out ?? '', stderr: out == null ? 'error: method_not_found' : '' };
    }) as typeof spawnSync);
    expect((await doctor('--json')).check('launch')).toMatchObject({ status: 'pass', details: { mode: 'terminal' } });
  });
});
