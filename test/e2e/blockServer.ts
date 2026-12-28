/**
 * An isolated Rex server of its own for the rex-wf blocks, installed by `init-lua --plugin`: these tests
 * restart Rex and kill the plugin, which the shared server of run-project-cases.sh must not go through.
 */
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import { BIN, waitFor } from './harness.ts';

export const COLS = 100;

export interface Item { key: string; kind: string; run_id: string; node_id: string; iter: number; type: string; status: string; reason: string; block_id: string | null; pending_gate: boolean }
export interface Listed { link: string; selected: string | null; filter: string; deciding: string | null; last: { status: string; message: string; block_id: string } | null; items: Item[] }

/** `ok`: whether this may run here. Without it nothing is made. `files`: with the file methods, so that Rex has a file viewer. */
export function blockServer(name: string, ok: boolean, rows = 20, files = false) {
  const base = ok ? fs.realpathSync(fs.mkdtempSync(`/tmp/rexwf-${name}-`)) : '';
  const at = (...p: string[]) => path.join(base, ...p);
  const address = `unix://${at('rex.sock')}`;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, SHELL: '/bin/sh', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', USER: process.env.USER,
    XDG_RUNTIME_DIR: base, REX_SERVER: address, REX_WF_REX_SERVER: address, REX_CONFIG: at('init.lua'), REX_WF_STATE_DIR: at('wf'),
  };
  /**
   * Rex gets none of what makes this setup isolated, as when launchd starts it: the plugin has to learn the
   * server and the state folder from its command line. With them wrong it would find no run in this empty home.
   */
  const serverEnv: NodeJS.ProcessEnv = { ...env, HOME: at('home'), GITHUB_PAT: 'not-for-the-plugin' };
  for (const k of ['REX_SERVER', 'REX_WF_REX_SERVER', 'REX_WF_STATE_DIR']) delete serverEnv[k];

  const rex = (...args: string[]): Promise<string> => new Promise((resolve, reject) =>
    execFile('rex', ['-S', address, '--autostart=false', ...args], { env, cwd: base, encoding: 'utf8', timeout: 20_000, maxBuffer: 1 << 26 }, (e, out, err) => (e ? reject(new Error(err.trim() || e.message)) : resolve(out))));
  const api = async (method: string, params: object) => JSON.parse((await rex('api', 'call', method, JSON.stringify(params))) || 'null');
  const call = async (block: string, method: string, args: object = {}) => JSON.parse((await rex('block', 'call', '-s', block, '-b', block, method, JSON.stringify(args))) || 'null');
  const list = (block: string): Promise<Listed> => call(block, 'list');
  const text = async (block: string): Promise<string> => (await call(block, 'format', { trim: true })).content;
  const type = (block: string, data: string) => call(block, 'write', { data });

  let server: ChildProcess | null = null;
  let installed = '';
  const plugin = async () => (await api('server.status', {})).plugins.find((p: { name: string }) => p.name === PLUGIN_NAME);
  /** Rex answers before the plugin has said what it makes, and has no block type of it until then. */
  const pluginReady = () => waitFor(`the plugin at ${PLUGIN_VERSION}`, async () => {
    const p = await plugin();
    return p?.version === PLUGIN_VERSION && p.creators?.includes('com.rexwf');
  }, 20_000, 100);
  const start = async (): Promise<void> => {
    const log = fs.openSync(at('server.log'), 'a');
    server = spawn('rex', ['server', 'run', '--config', at('init.lua'), '--restore=true', ...(files ? [] : ['--no-fs']), '--listen', address, '--state-dir', at('server')], { env: serverEnv, cwd: base, stdio: ['ignore', log, log] });
    fs.closeSync(log);
    await waitFor('the isolated server', () => rex('ls').then(() => true), 15_000, 100);
    await pluginReady();
  };

  return {
    base, at, address, env, serverEnv, rex, api, call, list, text, type, start,
    click: (block: string, x: number, y: number) => type(block, `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`),
    /** The environment of a run on this server (harness.makeEnv). */
    runEnv: { REX_WF_STATE_DIR: at('wf'), REX_WF_REX_SERVER: address, REX_SERVER: address, REX_CONFIG: at('init.lua'), REX_WF_WORKTREES: at('wt'), REX_WF_IDLE_EXIT_MS: '600000' },
    /** Writes the init.lua of `init-lua --plugin`, and starts Rex on it. */
    install: async (): Promise<void> => {
      fs.mkdirSync(at('home'));
      installed = execFileSync(BIN, ['init-lua', '--print', '--plugin', '--server', address, '--state-dir', at('wf')], { env: serverEnv, encoding: 'utf8' });
      fs.writeFileSync(at('init.lua'), installed);
      await start();
    },
    /** The real init.lua, with `more` after it. */
    configure: async (more = ''): Promise<void> => {
      fs.writeFileSync(at('init.lua'), installed + more);
      await rex('config', 'reload');
      await pluginReady();
    },
    stop: async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
      const s = server;
      server = null;
      if (!s || s.exitCode !== null) return;
      const gone = new Promise((r) => s.once('exit', r));
      s.kill(signal);
      // One that does not stop by itself is not left behind.
      const late = setTimeout(() => s.kill('SIGKILL'), 10_000);
      await gone;
      clearTimeout(late);
    },
    plugin, pluginReady,
    focusedBlock: async (session: string): Promise<string> => {
      const v = await api('session.view', { session_id: session });
      return (v.windows.find((w: { window_id: string }) => w.window_id === v.active_window_id) ?? v.windows[0]).focused_block_id;
    },
    blocksOf: async (session: string): Promise<{ block_id: string; label: string; flavor: string; window_id: string }[]> => (await api('session.list_blocks', { session_id: session })).blocks,
    newBlock: async (session: string, flavor: string, options: object = {}): Promise<string> => {
      const id = JSON.parse(await rex('block', 'new', '-s', session, `com.rexwf.${flavor}`, JSON.stringify(options), '--json')).block_ids[0] as string;
      await call(id, 'resize', { columns: COLS, rows });
      return id;
    },
    /** Starts an action that goes somewhere, and says how it ended. It has to answer long before that. */
    go: async (block: string, method: 'open_selected' | 'focus_selected' | 'edit_selected'): Promise<{ status: string; message: string; block_id: string }> => {
      const first = await call(block, method);
      if (first.status !== 'opening') return first;
      return waitFor(`${method} to end`, async () => (await list(block)).last, 20_000, 100);
    },
    /** The line of the screen (from 1) that shows `what`. */
    lineOf: async (block: string, what: string) => (await text(block)).split('\n').findIndex((l) => l.includes(what)) + 1,
  };
}
