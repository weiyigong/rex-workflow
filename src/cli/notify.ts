/** `rex-wf notify`: how this machine tells you that a gate waits, a hold was raised or a run finished. */
import { parseArgs } from 'node:util';
import { PROTOCOL_VERSION } from '../schema/ipc.ts';
import { IpcClient } from '../engine/ipcClient.ts';
import { rexCommand, rexTarget } from '../engine/rexClient.ts';
import { NEEDS_YOU, TESTED_API_REVISION, flavorName } from '../plugin/contract.ts';
import { NOTIFY_CHANNELS, NOTIFY_EVENTS, type NotifyChannel, deliveryLines, readNotifyPrefs, writeNotifyPrefs } from '../engine/notify.ts';
import { CliError } from './workflowFiles.ts';

const USAGE = 'usage: rex-wf notify [--gate <channels>] [--hold <channels>] [--finish <channels>]   (channels: rex,macos,sound or none)';
const LABELS = { gate: 'gate waiting', hold: 'hold raised', finish: 'run finished' };

export async function runNotify(args: readonly string[], io: { out?: (s: string) => void; platform?: string } = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  let values: { gate?: string; hold?: string; finish?: string };
  try {
    ({ values } = parseArgs({ args: [...args], options: { gate: { type: 'string' }, hold: { type: 'string' }, finish: { type: 'string' } } }));
  } catch (e) {
    throw new CliError(`${(e as Error).message}\n${USAGE}`, 2);
  }
  const prefs = readNotifyPrefs();
  for (const e of NOTIFY_EVENTS) {
    const v = values[e];
    if (v === undefined) continue;
    const list = v === 'none' ? [] : v.split(',').map((x) => x.trim());
    const bad = list.find((c) => !(NOTIFY_CHANNELS as readonly string[]).includes(c));
    if (bad !== undefined) throw new CliError(`--${e}: "${bad}" is not a channel\n${USAGE}`, 2);
    if ((io.platform ?? process.platform) !== 'darwin' && list.some((c) => c !== 'rex')) throw new CliError(`--${e}: macos and sound need macOS`, 2);
    prefs[e] = NOTIFY_CHANNELS.filter((c) => list.includes(c)) as NotifyChannel[];
  }
  if (Object.keys(values).length) writeNotifyPrefs(prefs);
  for (const e of NOTIFY_EVENTS) out(`${LABELS[e].padEnd(12)}  ${prefs[e].join(', ') || 'none'}\n`);
  if (!Object.keys(values).length) out(`\n${deliveryLines(prefs, rexCommand(['block', 'new', flavorName(NEEDS_YOU)], rexTarget(process.env, undefined, io.platform)), TESTED_API_REVISION, io.platform).join('\n')}\n`);
  if (NOTIFY_EVENTS.some((e) => prefs[e].some((c) => c !== 'rex')) && (await daemonIsOlder())) {
    out('The running rex-wf daemon is older than this setting: macos and sound start working once it has restarted (it stops by itself when no run is active).\n');
  }
  return 0;
}

/** A daemon runs, and cannot send notifications. Never starts one. */
async function daemonIsOlder(): Promise<boolean> {
  let c: IpcClient | undefined;
  try {
    c = await IpcClient.connect();
    return !(await c.call('hello', { protocol: PROTOCOL_VERSION, client: 'cli' }, 1500)).features?.includes('notify');
  } catch {
    return false; // none is running
  } finally {
    c?.close();
  }
}
