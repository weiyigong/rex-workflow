import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { luaBindings } from '../../src/cli/luaBindings.ts';
import * as rexCheck from '../../src/cli/rexCheck.ts';
import { MARK_BEGIN, MARK_END, defaultConfigPath, findBlock, luaString, renderBlock, runInitLua, stableNodePath, toolPath } from '../../src/cli/initLua.ts';

const ROOT = fs.realpathSync(path.resolve(import.meta.dirname, '..', '..'));
const NODE = '/opt/node/bin/node';

let tmp: string;
let home: string;
let config: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-initlua-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  config = path.join(tmp, 'cfg', 'init.lua');
  // Never let a test see (let alone touch) the real HOME or Rex config.
  saved = { HOME: process.env.HOME, REX_CONFIG: process.env.REX_CONFIG, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  delete process.env.REX_CONFIG;
  delete process.env.XDG_CONFIG_HOME;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function run(args: string[], extra: { isTTY?: boolean; confirm?: (q: string) => Promise<boolean>; now?: () => Date; rex?: string; stateDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<Ran> {
  let out = '';
  let err = '';
  const code = await runInitLua(args, {
    out: (s) => void (out += s),
    err: (s) => void (err += s),
    env: { HOME: home, REX_WF_REX_BIN: extra.rex, ...(extra.stateDir ? { REX_WF_STATE_DIR: extra.stateDir } : {}), ...extra.env },
    platform: extra.platform ?? 'darwin',
    isTTY: extra.isTTY ?? false,
    confirm: extra.confirm,
    now: extra.now,
    root: ROOT,
    nodePath: NODE,
  });
  return { code, out, err };
}

const read = (f: string) => fs.readFileSync(f, 'utf8');
const backups = (f: string) => fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(`${path.basename(f)}.bak-`));

describe('rendering', () => {
  it('is the two SPEC lines between markers, with absolute paths of this checkout', () => {
    const block = renderBlock({ root: ROOT, bin: path.join(ROOT, 'bin', 'rex-wf'), node: NODE, keys: 'none' });
    const lines = block.trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(MARK_BEGIN);
    expect(lines[1]).toBe(`package.path = "${ROOT}/rex/lua/?.lua;${ROOT}/rex/lua/?/init.lua;" .. package.path`);
    expect(lines[2]).toBe(`require("rex_workflow").setup({ bin = "${ROOT}/bin/rex-wf", node = "${NODE}" })`);
    expect(lines[3]).toBe(MARK_END);
  });

  it('adds keys and leader only when asked', () => {
    const block = renderBlock({ root: ROOT, bin: '/b', node: NODE, keys: 'leader', leader: 'ctrl+b' });
    expect(block).toContain('setup({ bin = "/b", node = "/opt/node/bin/node", keys = "leader", leader = "ctrl+b" })');
  });

  it('registers the plugin only when asked, on one line that Rex 1.0 skips', () => {
    const o = { root: ROOT, bin: '/b', node: NODE, keys: 'none' as const, path: '/opt/a:/opt/b' };
    expect(renderBlock(o)).not.toContain('rex.plugin');
    const lines = renderBlock({ ...o, plugin: true }).trimEnd().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[3]).toBe(`if rex.plugin then rex.plugin{ name = "rex-wf", command = { "${NODE}", "--no-warnings=ExperimentalWarning", "${ROOT}/src/cli/index.ts", "plugin", "--path", "/opt/a:/opt/b" } } end`);
    expect(renderBlock({ ...o, path: undefined, plugin: true })).toContain('"plugin" } } end');
    expect(luaBindings(lines[3]!).plugins).toEqual(['rex-wf']);
    expect(luaBindings(`-- ${lines[3]}`).plugins).toEqual([]);
  });

  it('adds server only when asked', () => {
    const block = renderBlock({ root: ROOT, bin: '/b', node: NODE, keys: 'none', server: 'unix:///tmp/iso/rex.sock' });
    expect(block).toContain('setup({ bin = "/b", node = "/opt/node/bin/node", server = "unix:///tmp/iso/rex.sock" })');
  });

  it('records the folders of rex and the agent CLIs found on PATH (Rex may run with a bare PATH)', () => {
    const a = path.join(tmp, 'tools-a');
    const b = path.join(tmp, 'Rex Server.app');
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    for (const [dir, name] of [[a, 'claude'], [a, 'codex'], [b, 'rex']] as const) {
      fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n');
      fs.chmodSync(path.join(dir, name), 0o755);
    }
    fs.writeFileSync(path.join(a, 'agy'), ''); // not executable: not a hit
    expect(toolPath({ PATH: ['/usr/bin', b, 'relative', a].join(path.delimiter) })).toBe(`${b}:${a}`);
    expect(toolPath({})).toBe('');
    const block = renderBlock({ root: ROOT, bin: '/b', node: NODE, keys: 'none', path: `${b}:${a}` });
    expect(block).toContain(`setup({ bin = "/b", node = "/opt/node/bin/node", path = "${b}:${a}" })`);
  });

  it('keeps PATH precedence among the recorded tool folders', () => {
    // codex in /a shadows an older codex in /b, which also holds rex: recording /b first would flip that.
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    for (const [dir, name] of [[a, 'codex'], [b, 'rex'], [b, 'codex']] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n');
      fs.chmodSync(path.join(dir, name), 0o755);
    }
    expect(toolPath({ PATH: [a, b].join(path.delimiter) })).toBe(`${a}:${b}`);
  });

  it('escapes Lua strings', () => {
    expect(luaString('a"b\\c\nd\x01')).toBe('"a\\"b\\\\c\\nd\\001"');
  });

  it('refuses checkout paths that package.path cannot hold', () => {
    expect(() => renderBlock({ root: '/x;y', bin: '/b', node: NODE, keys: 'none' })).toThrow(/package\.path/);
  });

  it('records a PATH entry for node when it resolves to the running node', () => {
    const real = path.join(tmp, 'Cellar', 'node', '26.0.0', 'bin', 'node');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, '');
    const binDir = path.join(tmp, 'brew-bin');
    fs.mkdirSync(binDir);
    fs.symlinkSync(real, path.join(binDir, 'node'));
    expect(stableNodePath({ PATH: `/nonexistent:${binDir}` }, real)).toBe(path.join(binDir, 'node'));
    expect(stableNodePath({ PATH: '/nonexistent' }, real)).toBe(real);
  });

  it('finds Rex init.lua the way `rex config --help` describes', () => {
    expect(defaultConfigPath({ HOME: '/h' }, 'darwin')).toBe('/h/.config/rex/init.lua');
    expect(defaultConfigPath({ HOME: '/h', XDG_CONFIG_HOME: '/x' }, 'linux')).toBe('/x/rex/init.lua');
    expect(defaultConfigPath({ HOME: '/h', XDG_CONFIG_HOME: '/x', REX_CONFIG: '/r/init.lua' }, 'darwin')).toBe('/r/init.lua');
  });
});

describe('rex-wf init-lua', () => {
  it('--print prints the lines and writes nothing', async () => {
    const r = await run(['--print', '--config', config]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(MARK_BEGIN);
    expect(r.out).toContain('require("rex_workflow").setup({ bin = ');
    expect(fs.existsSync(config)).toBe(false);
    expect(fs.existsSync(path.dirname(config))).toBe(false);
  });

  it('refuses to write without --yes when there is no TTY, but shows the lines', async () => {
    const r = await run(['--config', config]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('will add these 2 lines');
    expect(r.out).toContain(`@@ -0,0 +1,4 @@\n+${MARK_BEGIN}`);
    expect(r.out).not.toContain('No newline at end of file');
    expect(r.out).toContain(`package.path = "${ROOT}/rex/lua/?.lua;`);
    expect(r.err).toMatch(/nothing written; re-run with --yes/);
    expect(fs.existsSync(config)).toBe(false);
  });

  it('on a TTY asks y/N and writes nothing on "no"', async () => {
    const asked: string[] = [];
    const r = await run(['--config', config], { isTTY: true, confirm: async (q) => (asked.push(q), false) });
    expect(asked).toEqual([`Write ${config}? [y/N] `]);
    expect(r.code).toBe(1);
    expect(fs.existsSync(config)).toBe(false);
  });

  it('on a TTY writes after "yes"', async () => {
    const r = await run(['--config', config], { isTTY: true, confirm: async () => true });
    expect(r.code).toBe(0);
    expect(findBlock(read(config))).not.toBeNull();
  });

  it('--yes creates a new file with the marked block and no backup', async () => {
    const r = await run(['--yes', '--config', config]);
    expect(r.code).toBe(0);
    const text = read(config);
    expect(text.startsWith(MARK_BEGIN + '\n')).toBe(true);
    expect(text.endsWith(MARK_END + '\n')).toBe(true);
    expect(text.split('\n').filter((l) => l && !l.startsWith('--'))).toHaveLength(2);
    expect(backups(config)).toEqual([]);
    expect(r.out).toContain('Rex was not reloaded');
  });

  it('appends to an existing file after a backup, leaving the rest untouched', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const original = 'rex.bind("cmd+d", "pane.split", { direction = "right" })\n';
    fs.writeFileSync(config, original);
    const r = await run(['--yes', '--config', config], { now: () => new Date(2026, 11, 19, 8, 30, 5) });
    expect(r.code).toBe(0);
    const text = read(config);
    expect(text.startsWith(original + '\n' + MARK_BEGIN)).toBe(true);
    expect(backups(config)).toEqual(['init.lua.bak-20261219-083005']);
    expect(read(config + '.bak-20261219-083005')).toBe(original);
    expect(r.out).toContain('backup: ');
  });

  it('is idempotent: a second run changes nothing and makes no backup', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '-- mine\n');
    await run(['--yes', '--config', config]);
    const once = read(config);
    const nBackups = backups(config).length;
    const r = await run(['--yes', '--config', config]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('nothing to do');
    expect(read(config)).toBe(once);
    expect(backups(config)).toHaveLength(nBackups);
  });

  it('a changed block needs --update, which replaces only the block', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '-- before\n');
    await run(['--yes', '--config', config]);
    fs.appendFileSync(config, '-- after\n');

    const refused = await run(['--yes', '--keys', 'leader', '--config', config]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--update');
    expect(read(config)).not.toContain('keys = "leader"');

    const r = await run(['--yes', '--update', '--keys', 'leader', '--config', config]);
    expect(r.code).toBe(0);
    const text = read(config);
    expect(text).toContain('keys = "leader"');
    expect(text.startsWith('-- before\n\n' + MARK_BEGIN)).toBe(true);
    expect(text.endsWith(MARK_END + '\n-- after\n')).toBe(true);
    expect(text.split(MARK_BEGIN)).toHaveLength(2);
  });

  it('--plugin adds a third line, and says how to restart the plugin after an update', async () => {
    const plain = await run(['--yes', '--config', config]);
    expect(plain.out).toContain('add these 2 lines');
    expect(plain.out).not.toContain('plugin_restart');
    expect((await run(['--yes', '--plugin', '--config', config])).code).toBe(1); // a change needs --update
    const r = await run(['--yes', '--plugin', '--update', '--config', config]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`(a reload does not): rex api call server.plugin_restart '{"name":"rex-wf"}'\n`);
    expect(findBlock(read(config))!.text).toContain('rex.plugin{ name = "rex-wf"');
    await run(['--yes', '--update', '--config', config]);
    expect(read(config)).not.toContain('rex.plugin');
    fs.unlinkSync(config);
    expect((await run(['--yes', '--plugin', '--config', config])).out).toContain('add these 3 lines');
    expect((await run(['--rollback', '--plugin', '--config', config])).code).toBe(2);
  });

  it.each<[string, string[], NodeJS.ProcessEnv, string]>([
    ['nothing named', [], {}, ''],
    ['the usual server in a pane of it', [], { REX_SERVER: 'unix://HOME/Library/Application%20Support/rex/server.sock' }, ''],
    ['--server', ['--server', 'unix:///iso/rex.sock'], {}, ' -S unix:///iso/rex.sock --autostart=false'],
    ['--server with what a shell would read', ['--server', " unix:///it's mine/$(x).sock "], {}, ` -S 'unix:///it'\\''s mine/$(x).sock' --autostart=false`],
    ['--server before the environment', ['--server', '/b.sock'], { REX_WF_REX_SERVER: '/c.sock', REX_SERVER: '/a.sock' }, ' -S /b.sock --autostart=false'],
    ['REX_WF_REX_SERVER before REX_SERVER', [], { REX_WF_REX_SERVER: '/c.sock', REX_SERVER: '/a.sock' }, ' -S /c.sock --autostart=false'],
    ['REX_SERVER', [], { REX_SERVER: '/a.sock' }, ' -S /a.sock --autostart=false'],
  ])('says how to reload and restart at one and the same server: %s', async (_what, args, env, at) => {
    const r = await run(['--yes', '--plugin', ...args, '--config', config], { env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v?.replace('HOME', home.replace(/ /g, '%20'))])) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Rex was not reloaded. When ready, run rex${at} config reload\n`);
    expect(r.out).toContain(`(a reload does not): rex${at} api call server.plugin_restart '{"name":"rex-wf"}'\n`);
    // Only what was asked for is written.
    expect(read(config).includes('server = ')).toBe(args.length > 0);
    expect(read(config)).not.toMatch(/[ac]\.sock/);
  });

  it('a remote server is reloaded on its own machine, and its plugin restarted from here', async () => {
    const r = await run(['--yes', '--plugin', '--server', 'devbox:7777', '--config', config]);
    expect(r.out).toContain('When ready, run rex config reload on the machine of the Rex server devbox:7777 (');
    expect(r.out).toContain('rex -S devbox:7777 --autostart=false api call server.plugin_restart');
  });

  it('--server and --state-dir reach the plugin, which may be started without either in its environment', async () => {
    const o = { root: ROOT, bin: '/b', node: NODE, keys: 'none' as const, plugin: true };
    expect(renderBlock({ ...o, server: 'unix:///iso/rex.sock', stateDir: '/iso/wf' })).toContain('"plugin", "--server", "unix:///iso/rex.sock", "--state-dir", "/iso/wf" } } end');
    const r = await run(['--print', '--plugin', '--server', 'unix:///iso/rex.sock', '--state-dir', '/iso/wf']);
    expect(r.out).toContain('server = "unix:///iso/rex.sock", state_dir = "/iso/wf" })');
    expect(r.out).toContain('"--server", "unix:///iso/rex.sock", "--state-dir", "/iso/wf"');
    expect((await run(['--print', '--plugin', '--state-dir', path.join(home, '.local', 'state', 'rex-wf')])).out).not.toContain('state');
    expect((await run(['--print', '--state-dir', ' '])).code).toBe(2);
    // This shell's folder, but only for the plugin: without it nothing changes.
    expect((await run(['--print', '--plugin'], { stateDir: '/mine' })).out).toContain('"--state-dir", "/mine"');
    expect((await run(['--print'], { stateDir: '/mine' })).out).not.toContain('/mine');
  });

  it('--uninstall restores the original file (after a backup)', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const original = '-- my config\nrex.bind("ctrl+b>c", "window.new")\n';
    fs.writeFileSync(config, original);
    await run(['--yes', '--config', config], { now: () => new Date(2026, 0, 1, 0, 0, 0) });
    const r = await run(['--yes', '--uninstall', '--config', config], { now: () => new Date(2026, 0, 1, 0, 0, 0) });
    expect(r.code).toBe(0);
    expect(read(config)).toBe(original);
    // Two backups in the same second get distinct names.
    expect(backups(config).sort()).toEqual(['init.lua.bak-20260101-000000', 'init.lua.bak-20260101-000000-1']);
    expect(read(config + '.bak-20260101-000000-1')).toContain(MARK_BEGIN);
  });

  it('--uninstall without --yes refuses, and with nothing installed does nothing', async () => {
    await run(['--yes', '--config', config]);
    const before = read(config);
    const refused = await run(['--uninstall', '--config', config]);
    expect(refused.code).toBe(1);
    expect(read(config)).toBe(before);

    fs.writeFileSync(config, '-- empty\n');
    const r = await run(['--yes', '--uninstall', '--config', config]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('no rex-wf block');
    expect(read(config)).toBe('-- empty\n');
  });

  it('refuses to add a second copy when rex_workflow was loaded by hand', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const manual = 'require("rex_workflow").setup({ bin = "/x/rex-wf" })\n';
    fs.writeFileSync(config, manual);
    const r = await run(['--yes', '--config', config]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('remove those lines first');
    expect(read(config)).toBe(manual);
    expect(backups(config)).toEqual([]);
  });

  it('rejects a begin marker without an end marker', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, `${MARK_BEGIN}\nrequire("rex_workflow")\n`);
    const r = await run(['--yes', '--config', config]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('fix the file by hand');
  });

  it('--node overrides the recorded node', async () => {
    const r = await run(['--print', '--node', '/usr/local/bin/node']);
    expect(r.out).toContain('node = "/usr/local/bin/node"');
  });

  it('--server records the Rex server address', async () => {
    const r = await run(['--print', '--server', 'unix:///tmp/iso/rex.sock']);
    expect(r.out).toContain('server = "unix:///tmp/iso/rex.sock"');
    expect((await run(['--print'])).out).not.toContain('server =');
  });

  it('usage lists the five actions, workflow_open first', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    for (const a of ['workflow_open', 'workflow_canvas', 'workflow_run', 'workflow_gates', 'workflow_focus_blocked']) expect(r.out).toContain(a);
    expect(r.out).toContain('Workflow: Open');
  });

  it('validates flags', async () => {
    expect((await run(['--keys', 'bogus', '--config', config])).code).toBe(2);
    expect((await run(['--leader', 'ctrl+b', '--config', config])).code).toBe(2);
    expect((await run(['--update', '--uninstall', '--config', config])).code).toBe(2);
    expect((await run(['extra'])).code).toBe(2);
    expect((await run(['--server', ' ', '--config', config])).code).toBe(2);
  });

  it('writes through a symlinked init.lua: the link stays, the real file gets the block and the backup', async () => {
    const dotfiles = path.join(tmp, 'dotfiles');
    fs.mkdirSync(dotfiles);
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const real = path.join(dotfiles, 'init.lua');
    const original = 'rex.bind("cmd+d", "pane.split", { direction = "right" })\n';
    fs.writeFileSync(real, original);
    fs.symlinkSync('../dotfiles/init.lua', config);
    const r = await run(['--yes', '--config', config], { now: () => new Date(2026, 11, 19, 8, 30, 5) });
    expect(r.code).toBe(0);
    expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(config)).toBe('../dotfiles/init.lua');
    expect(findBlock(read(real))).not.toBeNull();
    expect(read(real).startsWith(original)).toBe(true);
    expect(backups(real)).toEqual(['init.lua.bak-20261219-083005']);
    expect(read(`${real}.bak-20261219-083005`)).toBe(original);
    expect(backups(config)).toEqual([]);
    expect(fs.readdirSync(path.dirname(config))).toEqual(['init.lua']); // no temp file left beside the link
    expect(r.out).toContain(`(symlink to ${fs.realpathSync(real)})`);
    // --uninstall edits the same real file, still through the link.
    const u = await run(['--yes', '--uninstall', '--config', config]);
    expect(u.code).toBe(0);
    expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
    expect(read(real)).toBe(original);
  });

  it('a dangling symlinked init.lua is created at its target, keeping the link', async () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const real = path.join(tmp, 'dotfiles', 'rex', 'init.lua');
    fs.symlinkSync(real, config);
    const r = await run(['--yes', '--config', config]);
    expect(r.code).toBe(0);
    expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
    expect(findBlock(read(real))).not.toBeNull();
  });

  it('defaults to ~/.config/rex/init.lua under HOME (a temp dir here, never the real one)', async () => {
    const r = await run(['--yes']);
    expect(r.code).toBe(0);
    const target = path.join(home, '.config', 'rex', 'init.lua');
    expect(r.out).toContain(`Wrote ${target}`);
    expect(findBlock(read(target))).not.toBeNull();
    expect(target.startsWith(tmp)).toBe(true);
  });
});

describe('init-lua preview and rollback', () => {
  const args = () => ['--config', config];
  beforeEach(() => fs.mkdirSync(path.dirname(config)));

  it('previews the changed range for add, replace and remove without checking or writing', async () => {
    fs.writeFileSync(config, '-- no newline');
    const add = await run(args());
    expect(add.out).toContain('-' + '-- no newline\n\\ No newline at end of file\n+-- no newline\n+\n+' + MARK_BEGIN);
    await run([...args(), '--yes']);
    const original = read(config);
    const check = vi.spyOn(rexCheck, 'checkConfig');
    const change = await run([...args(), '--update', '--keys', 'leader', '--print', '--yes'], { rex: process.execPath });
    expect(change.out).toContain('-require("rex_workflow")');
    expect(change.out).toMatch(/\+require\(.*keys = "leader"/);
    const remove = await run([...args(), '--uninstall', '--print'], { rex: process.execPath });
    expect(remove.out).toContain('-' + MARK_BEGIN);
    expect(remove.out).toContain('-' + MARK_END);
    expect(check).not.toHaveBeenCalled();
    expect(read(config)).toBe(original);
    expect(backups(config)).toHaveLength(1);
  });

  it('previews and restores the latest same-second backup, keeping the symlink and backing up the replaced file', async () => {
    const real = path.join(tmp, 'dotfiles.lua');
    fs.writeFileSync(real, '-- current\n', { mode: 0o600 });
    fs.symlinkSync(real, config);
    for (const suffix of ['-2', '-10', '']) fs.writeFileSync(real + '.bak-20261220-121212' + suffix, '-- old' + suffix + '\n');
    const rollback = [...args(), '--rollback'];
    const r = await run([...rollback, '--print']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('--- current\n+-- old-10');
    expect((await run(rollback)).code).toBe(1);
    expect((await run(rollback, { isTTY: true, confirm: async () => false })).code).toBe(1);
    expect(backups(real)).toHaveLength(3);
    expect(read(config)).toBe('-- current\n');
    expect((await run(rollback, { isTTY: true, confirm: async () => true })).code).toBe(0);
    expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
    expect(read(config)).toBe('-- old-10\n');
    expect(backups(real)).toHaveLength(4);
    expect(backups(real).map((name) => read(path.join(tmp, name)))).toContain('-- current\n');
  });

  it('ignores .bak- files it did not create and keeps a private backup private when the config is gone', async () => {
    fs.writeFileSync(config + '.bak-20261221-160621', '-- installer', { mode: 0o600 });
    fs.writeFileSync(config + '.bak-old', '-- unrelated');
    expect((await run([...args(), '--yes', '--rollback'])).code).toBe(0);
    expect(read(config)).toBe('-- installer');
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
  });

  it('recovers even a broken marker from a specified backup and checks the restored bytes', async () => {
    fs.writeFileSync(config, MARK_BEGIN);
    const source = path.join(tmp, 'saved config.lua');
    fs.writeFileSync(source, '-- saved');
    const check = vi.spyOn(rexCheck, 'checkConfig').mockImplementation((_bin, file) => {
      expect(file).toBe(config);
      expect(read(file)).toBe('-- saved');
      return { ok: true, detail: '' };
    });
    const r = await run(['--rollback', source, ...args(), '--yes'], { rex: process.execPath });
    expect(r.code).toBe(0);
    expect(check).toHaveBeenCalledOnce();
    expect(read(source)).toBe('-- saved');
    expect(read(path.join(path.dirname(config), backups(config)[0]!))).toBe(MARK_BEGIN);
  });

  it('refuses missing and non-regular backups, conflicting flags and changes during confirmation', async () => {
    fs.writeFileSync(config, '-- original');
    const rollback = [...args(), '--yes', '--rollback'];
    expect((await run(rollback)).err).toContain('no backups');
    expect((await run([...rollback, tmp])).code).toBe(1);
    expect((await run([...rollback, path.join(tmp, 'gone')])).code).toBe(1);
    expect((await run([...rollback, '--update'])).code).toBe(2);
    expect((await run([...rollback, '--uninstall'])).code).toBe(2);
    const r = await run(args(), { isTTY: true, confirm: async () => {
      fs.writeFileSync(config, '-- fixed elsewhere');
      return true;
    } });
    expect(r.err).toContain('changed during preview');
    expect(read(config)).toBe('-- fixed elsewhere');
    expect(backups(config)).toEqual([]);
  });

  it.each(['new', 'existing', 'rollback', 'uninstall'])('automatically undoes a failed config check (%s)', async (kind) => {
    if (kind !== 'new') fs.writeFileSync(config, '-- original\n');
    if (kind === 'uninstall') await run([...args(), '--yes']);
    const old = fs.existsSync(config) ? read(config) : null;
    const backup = path.join(tmp, 'bad.lua');
    fs.writeFileSync(backup, 'invalid Lua');
    const extra = kind === 'uninstall' ? ['--uninstall'] : kind === 'rollback' ? ['--rollback', backup] : [];
    const check = vi.spyOn(rexCheck, 'checkConfig').mockReturnValue({ ok: false, detail: 'syntax error at line 3' });
    const r = await run([...args(), '--yes', ...extra], { rex: process.execPath });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/rex config check failed: syntax error at line 3\nRolled back/);
    expect(check).toHaveBeenCalledOnce();
    expect(fs.existsSync(config) ? read(config) : null).toBe(old);
    expect(fs.readdirSync(path.dirname(config)).some((f) => f.includes('.rex-wf-tmp-'))).toBe(false);
  });
});
