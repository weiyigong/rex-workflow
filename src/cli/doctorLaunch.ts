/** `rex-wf doctor`: what Rex has of the plugin, and how a run that starts now would open. Rex is only asked, and nothing is started. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { NOTIFY_EVENTS, type NotifyPrefs, effectiveChannels, macosOptIn, readNotifyPrefs, silentEvents } from '../engine/notify.ts';
import { defaultStateDir, stateDir, stateId } from '../engine/paths.ts';
import { type ServerStatus, namedServer, offersFlavor, rexCommand } from '../engine/rexClient.ts';
import { CANVAS, CREATOR, NEEDS_YOU, PLUGIN_NAME, PLUGIN_VERSION, RESTART_ARGS, TESTED_API_REVISION, flavorName, otherProtocol, speaksWithPlugin } from '../plugin/contract.ts';
import { type Check, plainText, reason } from './checks.ts';
import type { DaemonState } from './doctorDaemon.ts';
import type { PluginCommand } from './luaBindings.ts';
import { readOnlyRex } from './rexCheck.ts';

const NATIVE = flavorName(CANVAS);
const NEEDS = `Canvas blocks need Rex 1.1.0-preview.4 (API ${TESTED_API_REVISION})`;

/** `rex <args>` for the user to type: at the server that was asked here, also in a shell that has another one. */
const toType = (args: readonly string[], env: NodeJS.ProcessEnv): string => rexCommand(args, { bin: env.REX_WF_REX_BIN, server: namedServer(env) });

/** What is known of the plugin, each fact for itself: one that is wrong hides no other one. */
export interface PluginFacts {
  /** Why Rex could not be asked. Then nothing else is known. */
  offline: string | null;
  /** Null: this Rex has no `server.status`, and so no plugins. */
  revision: number | null;
  registered: boolean;
  /** Why it does not run, or null. */
  down: string | null;
  pid: number | null;
  version: string | null;
  restarts: number;
  /** Whether Rex offers the canvas block. Only asked while the plugin runs. */
  offered: { yes: true } | { yes: false; why: string } | { yes: null; why: string };
  /** What the running process was started with after the word `plugin`, on one line. Null: that could not be read. */
  live: string | null;
}

type Entry = NonNullable<ServerStatus['plugins']>[number];

/** The arguments of the running plugin, from `ps`: init.lua may say something else by now. Only where Rex runs on this machine. */
function liveArguments(pid: number | null, env: NodeJS.ProcessEnv): string | null {
  const server = env.REX_WF_REX_SERVER ?? env.REX_SERVER;
  if (pid === null || (server && !/^(?:unix:|\/)/.test(server))) return null;
  const r = spawnSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 4000 });
  // `ps` rewrites what is not plain text. Then it is not what the process has.
  const line = r.status === 0 ? r.stdout.replace(/\n$/, '') : '';
  return /^[\x20-\x5b\x5d-\x7e]*$/.test(line) ? (/\splugin(?= |$)(.*)$/.exec(line)?.[1]?.trim() ?? null) : null;
}

export function pluginFacts(bin: string | null, env: NodeJS.ProcessEnv): PluginFacts {
  const none: PluginFacts = { offline: null, revision: null, registered: false, down: null, pid: null, version: null, restarts: 0, offered: { yes: null, why: 'nobody asked' }, live: null };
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
    return /method_not_found/.test(String(e)) ? none : { ...none, offline: plainText(reason(e)) };
  }
  if (!status) return { ...none, offline: 'Rex did not answer' };
  const revision = status.api_revision ?? 0;
  const plugin: Entry | undefined = status.plugins?.find((p) => p.name === PLUGIN_NAME);
  if (!plugin) return { ...none, revision };
  const up = plugin.availability?.state !== 'unavailable' && !!plugin.creators?.includes(CREATOR);
  const why = plugin.last_error?.plugin_message ?? plugin.last_error?.message ?? plugin.availability?.message;
  const pid = Number.isSafeInteger(plugin.pid) && plugin.pid! > 0 ? plugin.pid! : null;
  let offered: PluginFacts['offered'] = none.offered;
  if (up) {
    try {
      offered = offersFlavor(ask('block', 'types', '--json'), NATIVE) ? { yes: true } : { yes: false, why: `Rex does not offer ${NATIVE}` };
    } catch (e) {
      offered = { yes: null, why: `Rex did not say whether it has ${NATIVE}: ${plainText(reason(e))}` };
    }
  }
  return {
    offline: null, revision, registered: true, pid, offered,
    down: up ? null : plainText(why ?? 'the plugin is not running'),
    version: (plugin.version && plainText(plugin.version)) || null,
    restarts: plugin.restarts ?? 0,
    live: up ? liveArguments(pid, env) : null,
  };
}

/** It runs, and could not show the runs of this rex-wf: its canvas blocks would stay empty. The engine goes by the same. */
const tooOld = (f: PluginFacts): boolean => f.registered && f.down === null && !speaksWithPlugin(f.version);

/** Why this Rex cannot have the canvas, each by itself. They hold whatever the daemon and the state folder are. */
function blockersOf(f: PluginFacts): string[] {
  return [
    ...(f.revision === null || f.revision === TESTED_API_REVISION ? [] : [`Rex API revision ${f.revision} was not tested with the plugin (${TESTED_API_REVISION} was)`]),
    ...(f.registered ? [] : [`no "${PLUGIN_NAME}" plugin is registered`]),
    ...(f.down === null ? [] : [`the plugin does not run: ${f.down}`]),
    ...(f.offered.yes === false ? [f.offered.why] : []),
    ...(tooOld(f) ? [otherProtocol(f.version)] : []),
  ];
}

/** Which of the two is newer is not said: nobody knows from here. This is for one that a run can open in, or that does not run. */
const versionNote = (f: PluginFacts): string | null =>
  !f.registered || tooOld(f) || f.version === PLUGIN_VERSION || (f.version === null && f.down !== null) ? null
  : f.version === null ? `the plugin does not say its version, and this rex-wf has ${PLUGIN_VERSION}`
  : `plugin version ${f.version} differs from this rex-wf's ${PLUGIN_VERSION}`;

/** The one thing to do about them. A restart changes neither the revision of Rex nor what is registered. */
function hintFor(f: PluginFacts, configured: boolean, env: NodeJS.ProcessEnv): string | undefined {
  if (f.revision !== null && f.revision !== TESTED_API_REVISION) return `Runs use the terminal canvas there. ${NEEDS}.`;
  if (!f.registered) return configured ? `Run rex config reload. Until then runs use the terminal canvas.${f.revision === null ? ` ${NEEDS}.` : ''}` : undefined;
  if (tooOld(f)) return `Runs use the terminal canvas until the plugin is restarted: ${toType(RESTART_ARGS, env)}`;
  if (f.down !== null || f.offered.yes !== true) return `Runs use the terminal canvas meanwhile. To try again: ${toType(RESTART_ARGS, env)}`;
  return undefined;
}

/** The opt-in Rex 1.1 blocks. Everything else works without them, so nothing here is a failure. */
export function pluginCheck(checks: Check[], f: PluginFacts, env: NodeJS.ProcessEnv): void {
  const push = (status: Check['status'], message: string, hint?: string) => void checks.push({ name: 'plugin', status, message, ...(hint ? { hint } : {}), details: f });
  if (f.offline !== null) return push('warn', `Configured, but its state is unknown: ${f.offline}`, 'Open Rex and retry.');
  const blockers = blockersOf(f);
  const version = versionNote(f);
  const all = [...blockers, ...(f.offered.yes === null && f.registered && f.down === null ? [f.offered.why] : []), ...(version ? [version] : [])].join('; ');
  if (blockers.length) return push('warn', `Configured, but runs use the terminal canvas: ${all}`, hintFor(f, true, env));
  if (f.offered.yes === null) return push('warn', `Version ${f.version ?? 'unknown'} is running, but runs may use the terminal canvas: ${all}`, 'Open Rex and retry.');
  if (version) return push('warn', all, `Restart it: ${toType(RESTART_ARGS, env)}. Blocks that are open now get new actions when Rex restarts, or when you open them again.`);
  push('pass', `Home, Needs You, Monitor and Canvas with the decision card: version ${f.version}, pid ${f.pid ?? 'unknown'}${f.restarts ? `, restarted ${f.restarts} times` : ''}`);
}

/** The `--state-dir` of a command line, as `rex-wf plugin` reads it. Undefined: it has none. Null: that cannot be told. */
function stateDirOf(c: PluginCommand): string | null | undefined {
  const at = c.command.indexOf('plugin');
  if (!c.literal || at < 0) return null;
  try {
    const { values } = parseArgs({ args: c.command.slice(at + 1) as string[], options: { path: { type: 'string' }, server: { type: 'string' }, 'state-dir': { type: 'string' } } });
    return values['state-dir'] || undefined; // an empty one is none, there too
  } catch {
    return null; // the plugin does not start with it
  }
}

/** The same of the one line that `ps` has, where a value may have spaces. */
const liveStateDir = (line: string): string | undefined =>
  [...` ${line}`.matchAll(/ --(path|server|state-dir)[= ](.*?)(?= --(?:path|server|state-dir)[= ]|$)/g)].findLast((m) => m[1] === 'state-dir')?.[2] || undefined;

/** Whether the plugin has the runs of this rex-wf. `other` and `unsure` say why. */
type Runs = { kind: 'same' } | { kind: 'other' | 'unsure'; why: string };

function runsAt(dir: string | null | undefined, who: string, env: NodeJS.ProcessEnv): Runs {
  const mine = `this rex-wf uses ${stateDir()}`;
  if (dir === null) return { kind: 'unsure', why: `which state folder ${who} gives the plugin cannot be told from it; ${mine}` };
  if (dir === undefined) {
    const usual = defaultStateDir(env);
    return stateId(usual) === stateId() ? { kind: 'same' } : { kind: 'unsure', why: `${who} has no --state-dir, so the plugin uses the REX_WF_STATE_DIR of Rex itself, or else ${usual}; ${mine}` };
  }
  if (!path.isAbsolute(dir)) return { kind: 'unsure', why: `${who} has the relative state folder ${plainText(dir)}, and from where that goes is not known; ${mine}` };
  return stateId(dir) === stateId() ? { kind: 'same' } : { kind: 'other', why: `${who} has the state folder ${plainText(dir)}, and ${mine}` };
}

/** What the running plugin says goes before what init.lua says: that may have been changed, or be another file than Rex reads. */
function runsOf(f: PluginFacts, command: PluginCommand | null, env: NodeJS.ProcessEnv): Runs {
  if (f.live !== null) return runsAt(liveStateDir(f.live), 'the command line of the running plugin', env);
  const set: Runs = command ? runsAt(stateDirOf(command), 'the plugin line of init.lua', env) : { kind: 'same' };
  if (set.kind !== 'same' || !f.registered || f.down !== null) return set;
  return { kind: 'unsure', why: `whether the running plugin has the runs of this rex-wf could not be checked: its command line cannot be read${command ? ', and init.lua may have changed since' : ''}` };
}

/** Whether init.lua says something else than what the plugin was started with. */
function configNote(f: PluginFacts, command: PluginCommand | null): string | null {
  if (f.live === null || !command?.literal) return null;
  const args = command.command.slice(command.command.indexOf('plugin') + 1).join(' ');
  return !command.command.includes('plugin') || args === f.live || /[^\x20-\x7e]/.test(args) ? null : 'init.lua has another command than the running plugin was started with';
}

/**
 * How a run that starts now would open. A terminal is only said where something of its own rules out a Canvas block, and
 * native only where nothing is left open; else it is unconfirmed, with what is not known. A terminal is a problem only
 * where a block was asked for.
 */
export function launchCheck(checks: Check[], daemon: DaemonState, f: PluginFacts, command: PluginCommand | null, env: NodeJS.ProcessEnv): void {
  const push = (status: Check['status'], mode: 'native' | 'terminal' | 'unknown', message: string, reasons: string[], hint?: string) =>
    void checks.push({ name: 'launch', status, message, ...(hint ? { hint } : {}), details: { mode, reasons } });
  if (daemon.kind === 'refused') return push('warn', 'unknown', 'Unknown: no run can start through this daemon', ['the daemon check failed'], 'See daemon above.');
  const old = daemon.kind === 'running' && !daemon.native
    ? `running daemon${daemon.pid === null ? '' : ` (pid ${daemon.pid})`} does not advertise \`native_canvas\`; it may open a native block or fall back to a terminal canvas` : null;
  if (f.offline !== null) return push('warn', 'unknown', `Unknown: ${[f.offline, ...(old ? [old] : [])].join('; ')}`, [f.offline, ...(old ? [old] : [])], 'Open Rex and retry.');

  const runs = runsOf(f, command, env);
  const blockers = [...blockersOf(f), ...(runs.kind === 'other' ? [runs.why] : [])];
  const open = [...(old ? [old] : []), ...(runs.kind === 'unsure' ? [runs.why] : []), ...(f.registered && f.down === null && f.offered.yes === null ? [f.offered.why] : [])];
  const notes = [versionNote(f), configNote(f, command)].filter((n) => n !== null);
  const reasons = [...blockers, ...open, ...notes];
  const wanted = !!command || f.registered;
  const same = 'Set the same REX_WF_STATE_DIR, or run rex-wf init-lua --update --plugin with the options you use, then rex config reload, and restart the plugin.';
  const seeDaemon = old ? ' See daemon above, too.' : '';

  if (blockers.length) {
    const hint = !wanted ? 'This is fine. Optional, with Rex 1.1.0-preview.4 (API 69): rex-wf init-lua --plugin, then rex config reload.' : (hintFor(f, !!command, env) ?? same);
    return push(old || wanted ? 'warn' : 'pass', 'terminal', `terminal canvas: ${reasons.join('; ')}`, reasons, hint + seeDaemon);
  }
  if (open.length) return push('warn', 'unknown', `unconfirmed: ${reasons.join('; ')}`, reasons, old ? 'See daemon above: finish its runs and let it restart.' : runs.kind === 'unsure' ? same : 'Open Rex and retry.');
  if (notes.length) return push('warn', 'native', `native ${NATIVE}: ${notes.join('; ')}`, notes, `Restart the plugin: ${toType(RESTART_ARGS, env)}`);
  push('pass', 'native', `native ${NATIVE} (plugin ${f.version})`, []);
}

/**
 * Whether anything tells the user of a gate, a hold or the end of a run that starts now. Whether macOS lets a notification
 * through cannot be asked, and none is sent to find out.
 */
export function notificationCheck(checks: Check[], prefs: NotifyPrefs = readNotifyPrefs(), platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): void {
  const mode = checks.find((c) => c.name === 'launch')?.details as { mode?: string } | undefined;
  const mac = platform === 'darwin';
  const native = mode?.mode === 'native';
  // Where it is not known how a run opens, what counts is what holds in both.
  const silent = silentEvents(prefs, { native, platform });
  const inBlock = silentEvents(prefs, { native: true, platform });
  const dead = mac ? [] : NOTIFY_EVENTS.filter((e) => prefs[e].some((c) => c !== 'rex'));
  const list = NOTIFY_EVENTS.map((e) => `${e}: ${prefs[e].join(', ') || 'none'}`).join('; ');
  const push = (status: Check['status'], message: string, hint?: string) =>
    void checks.push({ name: 'notifications', status, message: `${list}${message}`, ...(hint ? { hint } : {}), details: { channels: prefs, effective: Object.fromEntries(NOTIFY_EVENTS.map((e) => [e, effectiveChannels(prefs, e, { native, platform })])), canvas: mode?.mode ?? 'unknown', silent, off: NOTIFY_EVENTS.filter((e) => !prefs[e].length) } });
  const needsYou = `Needs You lists what waits (${toType(['block', 'new', flavorName(NEEDS_YOU)], env)})`;
  const others = `${needsYou}. For alerts: run with a terminal canvas, whose Activity Rex shows, or give the workflow a notification hook.`;
  if (silent.length) {
    const why = [...(native ? ["A native Canvas block cannot tell Rex's Activity (OSC 7501)"] : []), ...(dead.length ? [`macos and sound do nothing here (${dead.join(', ')})`] : [])];
    return push('warn', `. ${why.join('; ')}, so nothing alerts you of: ${silent.join(', ')}`,
      mac ? `${needsYou}. To be alerted: ${macosOptIn(silent)}. Alerts name the workflow, the run and the step, never the task.` : others);
  }
  if (dead.length) return push('warn', `. macos and sound do nothing here (${dead.join(', ')})`, others);
  if (mode?.mode === 'unknown' && inBlock.length) return push('pass', `. rex alone alerts you only where the run opens in a terminal canvas`, mac ? `If it opens as a native Canvas: ${macosOptIn(inBlock)}` : undefined);
  push('pass', NOTIFY_EVENTS.some((e) => prefs[e].includes('macos')) ? '. macOS must also allow them, for Script Editor, in System Settings › Notifications' : '');
}
