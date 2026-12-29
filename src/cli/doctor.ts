import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { IpcClient } from '../engine/ipcClient.ts';
import { daemonSocket, defaultStateDir, runsIndexFile, stateDir, stateId } from '../engine/paths.ts';
import { detectProviders } from '../engine/providers/detect.ts';
import { type DaemonFeature, type IpcMethods, PROTOCOL_VERSION } from '../schema/ipc.ts';
import { APP_VERSION, buildId } from '../version.ts';
import { type Capability, pluginCapability } from '../engine/presentationHost.ts';
import { type ServerStatus, offersFlavor } from '../engine/rexClient.ts';
import { CANVAS, PLUGIN_NAME, PLUGIN_VERSION, RESTART_COMMAND, TESTED_API_REVISION, flavorName } from '../plugin/contract.ts';
import { defaultConfigPath, findBlock } from './initLua.ts';
import { collisions, luaBindings, type Binding } from './luaBindings.ts';
import { checkConfig, executable, readOnlyRex, rexBinary } from './rexCheck.ts';

interface Check {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
  hint?: string;
  details?: unknown;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What answers at the daemon's socket. `none`: nothing does, so the next command starts a daemon of this checkout. */
type DaemonState = { kind: 'none' } | { kind: 'refused' } | { kind: 'running'; pid: number; native: boolean; drift: string[] };

/** In what the running daemon is not the one that this checkout would start. Older ones leave out what they do not know. */
function daemonState(hello: IpcMethods['hello']['result']): DaemonState {
  const canvas: DaemonFeature = 'native_canvas';
  const native = !!hello.features?.includes(canvas);
  const drift = [
    ...(native ? [] : [`it does not say that it knows ${flavorName(CANVAS)} (${canvas})`]),
    ...(hello.version && hello.version !== APP_VERSION ? [`it is version ${hello.version}, and this rex-wf is ${APP_VERSION}`] : []),
    ...(hello.build && hello.build !== buildId() ? [`it is build ${hello.build}, and this rex-wf is ${buildId()}`] : []),
  ];
  return { kind: 'running', pid: hello.pid, native, drift };
}

async function stateChecks(checks: Check[]): Promise<DaemonState> {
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

  // Direct hello only. Never start a daemon, attach a run, acquire a lock, or clean a stale socket.
  let client: IpcClient | undefined;
  try {
    const socket = fs.statSync(daemonSocket(), { throwIfNoEntry: false });
    if (!socket) {
      checks.push({ name: 'daemon', status: 'pass', message: 'Not running (starts on demand)' });
      return { kind: 'none' };
    }
    if (!socket.isSocket()) throw new Error('expected a Unix socket');
    client = await IpcClient.connect(daemonSocket(), 1500);
    const hello = await client.call('hello', { client: 'doctor', protocol: PROTOCOL_VERSION }, 1500);
    if (hello.protocol !== PROTOCOL_VERSION) throw new Error(`protocol ${hello.protocol}, expected ${PROTOCOL_VERSION}`);
    const daemon = daemonState(hello);
    const who = `pid ${hello.pid}, protocol ${hello.protocol}, version ${hello.version}${hello.build ? ` (build ${hello.build})` : ''}`;
    if (daemon.kind === 'running' && daemon.drift.length) {
      checks.push({
        name: 'daemon', status: 'warn', details: hello,
        message: `${who}: ${daemon.native ? 'it was not started from this checkout as it is now' : 'it predates this checkout'}: ${daemon.drift.join('; ')}. New runs may use its older (legacy) presentation host until it restarts`,
        hint: `Let its active runs finish (rex-wf status --all), and close the canvases and rex-wf blocks: it then exits by itself after about 10 minutes, and the next command starts this version. Sooner, once no run is active: kill ${hello.pid}. Doctor stops nothing.`,
      });
    } else checks.push({ name: 'daemon', status: 'pass', message: who, details: hello });
    return daemon;
  } catch (e) {
    checks.push({ name: 'daemon', status: 'fail', message: `${daemonSocket()}: ${reason(e)}`, hint: 'Check the daemon log and restart an incompatible daemon when idle.' });
    return { kind: 'refused' };
  } finally {
    client?.close();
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

/** Returns the command that init.lua registers the plugin with, or null when it does not. */
function luaChecks(checks: Check[], bin: string | null, env: NodeJS.ProcessEnv, rex: PluginProbe): string[] | null {
  const fix = 'Check the selected config or run rex-wf init-lua --update.';
  let file = 'init.lua';
  let plugin: string[] | null = null;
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
    plugin = config.pluginCommands.find((p) => p.name === PLUGIN_NAME)?.command ?? null;
    if (plugin) pluginCheck(checks, rex);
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

/** What Rex says of the plugin, asked once for all checks. */
interface PluginProbe {
  status: { ok: true; value: ServerStatus | null } | { ok: false; why: string };
  can: Capability;
  /** Whether Rex offers the canvas block, as a run asks before it opens in one: what the plugin's version says is not what Rex has of it. */
  canvas: { ok: true } | { ok: false; why: string };
}

function probePlugin(bin: string | null, env: NodeJS.ProcessEnv): PluginProbe {
  const ask = (...args: string[]): unknown => {
    if (!bin) throw new Error('Rex CLI not found');
    const r = readOnlyRex(bin, args, env);
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr.trim() || `rex ${args.join(' ')} failed`);
    return JSON.parse(r.stdout);
  };
  let status: ServerStatus | null;
  try {
    status = ask('api', 'call', 'server.status') as ServerStatus | null;
  } catch (e) {
    // A Rex 1.0 may not have the method. It has no plugins either.
    if (!/method_not_found/.test(String(e))) return { status: { ok: false, why: reason(e) }, can: { ok: false, why: reason(e) }, canvas: { ok: false, why: reason(e) } };
    status = {};
  }
  const can = pluginCapability(status);
  let canvas: PluginProbe['canvas'] = can.ok ? { ok: true } : can;
  if (can.ok) {
    try {
      if (!offersFlavor(ask('block', 'types', '--json'), flavorName(CANVAS))) canvas = { ok: false, why: `Rex does not offer ${flavorName(CANVAS)}` };
    } catch (e) {
      canvas = { ok: false, why: `Rex did not say whether it has ${flavorName(CANVAS)}: ${reason(e)}` };
    }
  }
  return { status: { ok: true, value: status }, can, canvas };
}

const pluginOf = (rex: PluginProbe) => (rex.status.ok ? rex.status.value?.plugins?.find((p) => p.name === PLUGIN_NAME) : undefined);

/** The opt-in Rex 1.1 blocks. Everything else works without them, so nothing here is a failure. */
function pluginCheck(checks: Check[], rex: PluginProbe): void {
  const name = 'plugin';
  const { status, can, canvas } = rex;
  if (!status.ok) {
    checks.push({ name, status: 'warn', message: `Configured, but its state is unknown: ${status.why}`, hint: 'Open Rex and retry.' });
    return;
  }
  const details = pluginOf(rex);
  if (!can.ok) {
    const hint = details ? `Runs use the terminal canvas meanwhile. To try again: ${RESTART_COMMAND}` : 'Run rex config reload. Rex 1.0 has no block plugins: runs use the terminal canvas there.';
    checks.push({ name, status: 'warn', message: `Configured, but not available: ${can.why}`, hint, details });
  } else if (can.version !== PLUGIN_VERSION) {
    checks.push({ name, status: 'warn', message: `Rex runs version ${can.version ?? '?'}, and this rex-wf has ${PLUGIN_VERSION}`, hint: `Restart it: ${RESTART_COMMAND}. Blocks that are open now get new actions when Rex restarts, or when you open them again.`, details });
  } else if (!canvas.ok) {
    checks.push({ name, status: 'warn', message: `Version ${can.version} is running, but runs use the terminal canvas: ${canvas.why}`, hint: `To try again: ${RESTART_COMMAND}`, details });
  } else {
    checks.push({ name, status: 'pass', message: `Home, Needs You, Monitor and Canvas with the decision card: version ${can.version}, pid ${details?.pid ?? '?'}${details?.restarts ? `, restarted ${details.restarts} times` : ''}`, details });
  }
}

/** Why the plugin that init.lua starts has the runs of another folder, as far as its command line tells, or null. */
function otherState(command: string[] | null, env: NodeJS.ProcessEnv): string | null {
  if (!command?.length) return null;
  const at = command.indexOf('--state-dir');
  const dir = at < 0 ? defaultStateDir(env) : command[at + 1];
  if (!dir || stateId(dir) === stateId()) return null;
  const how = at < 0 ? `without --state-dir, so with ${dir} unless Rex itself has REX_WF_STATE_DIR` : `with the state folder ${dir}`;
  return `init.lua starts the plugin ${how}, and this rex-wf uses ${stateDir()}`;
}

/**
 * How a run that starts now would open, and every reason why that is not in a Canvas block. It goes by what the engine
 * goes by (BlockPresentationHost), in the daemon that is running. A terminal is a problem only where a block was asked for.
 */
function launchCheck(checks: Check[], daemon: DaemonState, rex: PluginProbe, command: string[] | null, env: NodeJS.ProcessEnv): void {
  const name = 'launch';
  const push = (status: Check['status'], mode: 'native' | 'terminal' | 'unknown', message: string, reasons: string[], hint?: string): void => {
    checks.push({ name, status, message, hint, details: { mode, reasons } });
  };
  if (daemon.kind === 'refused') return push('warn', 'unknown', 'Unknown: no run can start through this daemon', ['the daemon check failed'], 'See daemon above.');
  const old = daemon.kind === 'running' && !daemon.native ? `the running daemon (pid ${daemon.pid}) does not say that it knows ${flavorName(CANVAS)}, and an older one opens a terminal, with a Monitor below it` : null;
  if (!rex.status.ok && !old) return push('warn', 'unknown', `Unknown: ${rex.status.why}`, [rex.status.why], 'Open Rex and retry.');

  const running = pluginOf(rex);
  const version = rex.can.ok ? rex.can.version : (running?.version ?? null);
  const outdated = running && version !== PLUGIN_VERSION ? `Rex runs plugin ${version ?? '?'}, and this rex-wf has ${PLUGIN_VERSION}` : null;
  const foreign = otherState(command, env);
  const wanted = !!command || !!running;
  const reasons = [
    ...(old ? [old] : []),
    ...(rex.canvas.ok ? [] : [rex.canvas.why, ...(outdated ? [outdated] : [])]),
    ...(foreign ? [foreign] : []),
  ];
  if (reasons.length) {
    const hint = old ? 'See daemon above: finish its runs and let it restart.'
      : !wanted ? 'This is fine. Optional, with Rex 1.1.0-preview.4 (API 69): rex-wf init-lua --plugin, then rex config reload.'
      : foreign ? 'Set the same REX_WF_STATE_DIR, or run rex-wf init-lua --update --plugin with the options you use.'
      : running && rex.status.ok && (rex.status.value?.api_revision ?? 0) !== TESTED_API_REVISION ? `Runs work there as well. Canvas blocks need Rex 1.1.0-preview.4 (API ${TESTED_API_REVISION}).`
      : `Runs work there as well. To try again: ${running ? RESTART_COMMAND : 'rex config reload'}`;
    return push(old || wanted ? 'warn' : 'pass', 'terminal', `terminal canvas: ${reasons.join('; ')}`, reasons, hint);
  }
  if (outdated) return push('warn', 'native', `native ${flavorName(CANVAS)}, drawn by older code: ${outdated}`, [outdated], `Restart it: ${RESTART_COMMAND}`);
  push('pass', 'native', `native ${flavorName(CANVAS)} (plugin ${version})`, []);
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
  const daemon = await stateChecks(checks);
  const probe = probePlugin(rex, env);
  launchCheck(checks, daemon, probe, luaChecks(checks, rex, env, probe), env);
  const ok = !checks.some((c) => c.status === 'fail');
  const text = checks.map((c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.message}${c.hint ? '\n       ' + c.hint : ''}`).join('\n');
  process.stdout.write((values.json ? JSON.stringify({ ok, checks }, null, 2) : text) + '\n');
  return ok ? 0 : 1;
}
