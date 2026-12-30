import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runsIndexFile, stateDir } from '../engine/paths.ts';
import { detectProviders } from '../engine/providers/detect.ts';
import { PLUGIN_NAME } from '../plugin/contract.ts';
import { type Check, reason, record } from './checks.ts';
import { daemonCheck } from './doctorDaemon.ts';
import { type PluginFacts, launchCheck, notificationCheck, pluginCheck, pluginFacts } from './doctorLaunch.ts';
import { defaultConfigPath, findBlock } from './initLua.ts';
import { collisions, luaBindings, type Binding, type PluginCommand } from './luaBindings.ts';
import { checkConfig, executable, readOnlyRex, rexBinary } from './rexCheck.ts';

function stateChecks(checks: Check[]): void {
  const dir = stateDir();
  try {
    const exists = fs.statSync(dir, { throwIfNoEntry: false });
    if (exists && !exists.isDirectory()) throw new Error('not a directory');
    let parent = path.resolve(dir);
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
    checks.push({ name: 'state', status: 'pass', message: exists ? `${dir} is writable` : `${dir} absent, writable parent ${parent}` });
  } catch (e) {
    checks.push({ name: 'state', status: 'fail', message: `${dir}: ${reason(e)}`, hint: 'Check permissions or set REX_WF_STATE_DIR to a writable directory.' });
  }
  try {
    const file = runsIndexFile();
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st) {
      if (!st.isFile()) throw new Error('expected a regular file');
      const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record(data) || data.version !== 1 || !record(data.runs)) throw new Error('expected a version 1 runs index');
    }
    checks.push({ name: 'runs', status: 'pass', message: st ? 'runs.json parsed' : 'No runs.json yet' });
  } catch (e) {
    checks.push({ name: 'runs', status: 'fail', message: `${runsIndexFile()}: ${reason(e)}`, hint: 'Inspect the index and restore a valid backup.' });
  }
}

function rexChecks(checks: Check[], bin: string | null, env: NodeJS.ProcessEnv): void {
  if (!bin) {
    checks.push({ name: 'rex', status: 'fail', message: 'Rex CLI not found', hint: 'Install rex and put it on PATH or set REX_WF_REX_BIN.' });
    checks.push({ name: 'server', status: 'warn', message: 'Cannot probe without Rex', hint: 'Check the CLI first.' });
    return;
  }
  const run = (...args: string[]) => {
    const r = readOnlyRex(bin, args, env);
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr.trim() || `rex ${args[0]} failed`);
    return r.stdout;
  };
  try {
    // Rex 1.0.2-preview.3 uses the "version" subcommand.
    let out: string;
    try { out = run('--version'); } catch { out = run('version'); }
    const version = out.trim().split('\n')[0]!;
    const api = /api:\s*revision\s*(\d+)/i.exec(out)?.[1];
    if (!version) throw new Error('empty version response');
    checks.push({ name: 'rex', status: 'pass', message: `${version}${api ? ', API ' + api : ''} (${bin})`, details: { path: bin, version, api_revision: api ? Number(api) : undefined } });
  } catch (e) {
    checks.push({ name: 'rex', status: 'warn', message: reason(e), hint: 'Check rex version or upgrade the CLI.' });
  }
  try {
    const server: unknown = JSON.parse(run('whoami', '--json'));
    if (!record(server) || !server.instance_id) throw new Error('unrecognized whoami response');
    const { rex_version, api_revision, instance_id } = server;
    checks.push({ name: 'server', status: api_revision == null ? 'warn' : 'pass',
      message: `Connected to Rex ${rex_version ?? '?'} (API ${api_revision ?? '?'})`,
      hint: api_revision == null ? 'Upgrade Rex for API revision reporting.' : undefined,
      details: { instance_id, rex_version, api_revision } });
  } catch (e) {
    checks.push({ name: 'server', status: 'warn', message: `Server unavailable: ${reason(e)}`, hint: 'Open Rex or check REX_WF_REX_SERVER and retry.' });
    return;
  }
  try {
    const map: unknown = JSON.parse(run('keymap', '--json'));
    if (!record(map) || !Array.isArray(map.bindings)) throw new Error('keymap unavailable');
    const bindings: Binding[] = map.bindings.flatMap((b) => Array.isArray(b?.keys) && typeof b.action === 'string'
      ? [{ key: b.keys.join('>'), action: b.action }] : []);
    bindingCheck(checks, 'server keymap', bindings);
  } catch (e) {
    checks.push({ name: 'server keymap', status: 'warn', message: reason(e), hint: 'Use the local shortcut check or retry with an updated Rex client.' });
  }
}

function bindingCheck(checks: Check[], name: string, bindings: Binding[]) {
  const conflicts = collisions(bindings);
  checks.push(conflicts.length
    ? { name, status: 'warn', message: `Shortcut collision: ${conflicts.join(', ')}`, hint: 'Change the competing binding or use keys = false for palette only.' }
    : { name, status: 'pass', message: 'No conflicting workflow shortcuts detected' });
}

/** Returns what init.lua registers the plugin with, or null when it does not. */
function luaChecks(checks: Check[], bin: string | null, env: NodeJS.ProcessEnv, facts: PluginFacts): PluginCommand | null {
  const fix = 'Check the selected config or run rex-wf init-lua --update.';
  let file = 'init.lua';
  let plugin: PluginCommand | null = null;
  try {
    file = defaultConfigPath(env);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error('expected a regular file');
    const text = st ? fs.readFileSync(file, 'utf8') : '';
    const config = luaBindings(text);
    const result = bin ? checkConfig(bin, file, env) : undefined;
    const loaded = result?.actions ? result.actions.includes('workflow_open') : config.loaded;
    checks.push({ name: 'lua', status: loaded ? 'pass' : 'warn',
      message: `${file}: ${!st ? 'missing' : loaded ? 'rex_workflow detected' : 'workflow actions not detected'}`,
      hint: loaded ? undefined : 'For optional palette actions, run rex-wf init-lua.' });
    checks.push({ name: 'config', status: !result ? 'warn' : !result.ok ? 'fail' : result.detail ? 'warn' : 'pass',
      message: !result ? 'Rex unavailable' : `rex config check: ${result.detail || 'OK'}`,
      hint: !result ? 'Install Rex to validate Lua.' : result.ok && !result.detail ? undefined : fix });
    bindingCheck(checks, 'init.lua shortcuts', config.bindings);
    const [first, ...others] = config.pluginCommands.filter((p) => p.name === PLUGIN_NAME);
    // Of several, which one Rex takes may hang on what the Lua around them does.
    plugin = first && others.length ? { ...first, literal: false } : (first ?? null);
    if (plugin) pluginCheck(checks, facts, env);
    const managed = findBlock(text);
    if (managed) {
      for (const { name, file } of luaBindings(managed.text).paths) {
        const ok = executable(file);
        checks.push({ name: `managed ${name}`, status: ok ? 'pass' : 'fail', message: ok ? file : `Missing or not executable: ${file}`, hint: ok ? undefined : fix });
      }
    }
  } catch (e) {
    checks.push({ name: 'init.lua', status: 'fail', message: `${file}: ${reason(e)}`, hint: fix });
  }
  return plugin;
}

export async function runDoctor(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' }, config: { type: 'string' } } });
  const node = parseInt(process.versions.node, 10) >= 26;
  const checks: Check[] = [{ name: 'node', status: node ? 'pass' : 'fail', message: `${process.version} (${process.execPath})`,
    details: { version: process.version, path: process.execPath }, hint: node ? undefined : 'Install Node.js 26 or newer.' }];
  const env = values.config === undefined ? process.env : { ...process.env, REX_CONFIG: path.resolve(values.config) };
  const rex = rexBinary(env);
  rexChecks(checks, rex, env);
  const providers = detectProviders();
  const installed = providers.filter((p) => p.installed).length;
  checks.push({ name: 'providers', status: !installed ? 'fail' : installed < providers.length ? 'warn' : 'pass', details: providers,
    message: providers.map((p) => `${p.provider}: ${p.path ?? (p.installed ? 'enabled by environment' : 'missing')}`).join(', '),
    hint: installed === providers.length ? undefined : installed ? 'One provider is enough. Install others only if needed.' : 'Install claude, codex or agy and check PATH and REX_WF_PROVIDERS.' });
  stateChecks(checks);
  const daemon = await daemonCheck(checks);
  const facts = pluginFacts(rex, env);
  launchCheck(checks, daemon, facts, luaChecks(checks, rex, env, facts), env);
  notificationCheck(checks);
  const ok = !checks.some((c) => c.status === 'fail');
  const text = checks.map((c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.message}${c.hint ? '\n       ' + c.hint : ''}`).join('\n');
  process.stdout.write((values.json ? JSON.stringify({ ok, checks }, null, 2) : text) + '\n');
  return ok ? 0 : 1;
}
