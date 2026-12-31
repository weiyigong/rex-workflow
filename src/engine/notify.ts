/**
 * Telling the person at this machine that a run needs them or has ended: which events, over which
 * channels, is a local preference (`<state>/notify.json`, `rex-wf notify`). The canvas writes the Rex
 * records itself (OSC 7501); this module sends macOS notifications and sounds, from the daemon, so there
 * is one sender per machine however many canvases are open. Best effort: a run never waits for it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { RunSnapshot } from '../schema/ipc.ts';
import { readJson, writeJsonAtomic } from './fsutil.ts';
import { stateDir } from './paths.ts';
import { plainLine } from './shellLog.ts';

export const NOTIFY_EVENTS = ['gate', 'hold', 'finish'] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];
export const NOTIFY_CHANNELS = ['rex', 'macos', 'sound'] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];
export type NotifyPrefs = Record<NotifyEvent, NotifyChannel[]>;

export const notifyFile = (): string => path.join(stateDir(), 'notify.json');

/** What is not set, or cannot be read, is the default: Rex only. */
export function readNotifyPrefs(): NotifyPrefs {
  let raw: Partial<Record<NotifyEvent, unknown>> | undefined;
  try {
    raw = readJson(notifyFile());
  } catch {
    /* unreadable: defaults */
  }
  const of = (e: NotifyEvent): NotifyChannel[] => {
    const v = raw && typeof raw === 'object' ? raw[e] : undefined;
    return Array.isArray(v) ? NOTIFY_CHANNELS.filter((c) => v.includes(c)) : ['rex'];
  };
  return { gate: of('gate'), hold: of('hold'), finish: of('finish') };
}

/** What a channel depends on: Rex's Activity takes nothing from a Canvas block (`native`), and the two others are programs of macOS. `gates: false`: the run has none, so it never waits at one. */
export interface NotifyPlace { native: boolean; platform?: string; gates?: boolean }

/** Whether a run can ever wait for a decision, not whether it does now. */
export const hasGates = (run: { nodes: readonly { type: string }[] } | null): boolean => !!run?.nodes.some((n) => n.type === 'gate');

/** The channels of an event that do tell the user something there. */
export const effectiveChannels = (p: NotifyPrefs, e: NotifyEvent, { native, platform = process.platform }: NotifyPlace): NotifyChannel[] =>
  p[e].filter((c) => (c === 'rex' ? !native : platform === 'darwin'));

/** The events that nobody is told of there, although the user wants to be. One that they turned off (`none`) is not among them. */
export const silentEvents = (p: NotifyPrefs, at: NotifyPlace): NotifyEvent[] => NOTIFY_EVENTS.filter((e) => (e !== 'gate' || at.gates !== false) && p[e].length > 0 && !effectiveChannels(p, e, at).length);

/** Sets the notifications of macOS for these events, beside what Rex shows. */
export const macosOptIn = (events: readonly NotifyEvent[] = NOTIFY_EVENTS): string => `rex-wf notify ${events.map((e) => `--${e} rex,macos`).join(' ')}`;

/** For being told only where a run needs the user, not of each that ends. */
export const ATTENTION_PRESETS: { args: string; does: string; mac: boolean }[] = [
  { args: '--gate rex,macos --hold rex,macos --finish none', does: 'a macOS notification (it comes from Script Editor, which macOS must allow)', mac: true },
  { args: '--gate rex,sound --hold rex,sound --finish none', does: 'a sound, without Script Editor', mac: true },
  { args: '--gate rex --hold rex --finish none', does: 'nothing that interrupts: from a Canvas block, look at Needs You', mac: false },
];

const REACHES: Record<NotifyChannel, string> = { rex: "Rex's Activity", macos: 'a macOS notification', sound: 'a sound' };

/** The ways that the settings open to the user, by where a run is shown, and what else they could set (`rex-wf notify`). `api`: the version of Rex's API that this was found with. */
export function deliveryLines(p: NotifyPrefs, needsYou: string, api: number, platform: string = process.platform): string[] {
  const reach = (native: boolean) => NOTIFY_EVENTS.map((e) => `${e}: ${!p[e].length ? 'off' : effectiveChannels(p, e, { native, platform }).map((c) => REACHES[c]).join(', ') || 'nothing'}`).join(' · ');
  const presets = ATTENTION_PRESETS.filter((x) => !x.mac || platform === 'darwin');
  return [
    'Where these settings can reach you (configured paths, not what was delivered)',
    `  native Canvas block  ${reach(true)}`,
    `  terminal canvas      ${reach(false)}`,
    ...(NOTIFY_EVENTS.some((e) => p[e].includes('rex')) ? [`rex does nothing for a native Canvas: with Rex API ${api}, a com.rexwf.canvas block cannot emit the OSC 7501 that Rex's Activity reads.`] : []),
    `What waits is always in Needs You. In the session where you want it, run: ${needsYou}`,
    'To be told only when a run needs you',
    ...presets.flatMap((x) => [`  rex-wf notify ${x.args}`, `      ${x.does}`]),
  ];
}

/** What `rex-wf run` says of a run that opened in a Canvas block: nothing if the user is told of everything that they want to be told of. */
export function launchAlertLines(p: NotifyPrefs, needsYou: string, gates: boolean, platform: string = process.platform): string[] {
  const silent = silentEvents(p, { native: true, platform, gates });
  if (!silent.length) return [];
  return [`nothing alerts you of: ${silent.join(', ')} (it opened as a Canvas block). What waits is in Needs You: ${needsYou}`, ...(platform === 'darwin' ? [`macOS alerts: ${macosOptIn(silent)}`] : [])];
}

/** The same for the last row of a Canvas block, the longest first. */
export function canvasAlertNotes(p: NotifyPrefs, gates: boolean, platform: string = process.platform): string[] {
  const silent = silentEvents(p, { native: true, platform, gates });
  if (!silent.length) return [];
  const mac = platform === 'darwin' ? ' · macOS alerts: rex-wf doctor' : '';
  return [`No alerts from here (${silent.join(', ')}): see Needs You${mac}`, `No alerts from here: see Needs You${mac}`, 'No alerts: see Needs You'];
}

export const writeNotifyPrefs = (p: NotifyPrefs): void => writeJsonAtomic(notifyFile(), { version: 1, ...p }, 0o600);

export interface Notice {
  event: NotifyEvent;
  title: string;
  body: string;
}

const plain = (s: string) => plainLine(s.replace(/\s+/g, ' ')).trim().slice(0, 200);

/**
 * What in this snapshot is worth telling, by a key that is the same after a restart or a replay. A hold's
 * ends in the number of the event that raised it: cleared and raised again, however fast, it is another one.
 */
export function noticesOf(s: RunSnapshot): Map<string, Notice> {
  const out = new Map<string, Notice>();
  const add = (key: string, event: NotifyEvent, body: string) => out.set(key, { event, title: plain(`rex-wf · ${s.workflow}`), body: plain(body) });
  if (s.state === 'ended') {
    add('ended', 'finish', `Run ${s.run_id}: ${s.detail || 'ended'}`);
    return out;
  }
  for (const n of s.nodes) {
    if (n.type === 'gate' && n.status === 'waiting on you') add(`gate/${n.id}/${n.iter}`, 'gate', `Run ${s.run_id} · ${n.label}: your decision`);
    for (const h of n.holds ?? []) add(`hold/${h.id}${h.seq === undefined ? '' : `#${h.seq}`}`, 'hold', `Run ${s.run_id} · ${n.label}: ${h.reason.replace(/_/g, ' ')}`);
  }
  if (s.state === 'paused' && s.detail === 'stalled') add('stalled', 'hold', `Run ${s.run_id} is stalled`);
  return out;
}

/** `text` is only ever an argument of the fixed script, never part of it. */
export function macosArgv(title: string, body: string): string[] {
  return ['/usr/bin/osascript', '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body];
}
const SOUND_ARGV = ['/usr/bin/afplay', '/System/Library/Sounds/Glass.aiff'];

export type NotifySender = (channel: 'macos' | 'sound', n: Notice) => void | Promise<void>;

const systemSender: NotifySender = (channel, n) =>
  new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') return resolve();
    const [cmd, ...args] = channel === 'macos' ? macosArgv(n.title, n.body) : SOUND_ARGV;
    const p = spawn(cmd!, args, { stdio: 'ignore', timeout: 10_000 });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd!)} exited with ${code}`))));
  });

/**
 * Sends each notice once. What a run has already been told is kept next to its events
 * (`engine/notified.json`), whatever the preferences are, and before anything is sent: a restart, a
 * replay or a channel turned on later repeats nothing. What cannot be recorded is not sent; the next
 * update tries again.
 */
export class Notifier {
  private readonly told = new Map<string, ReadonlySet<string>>();
  /** Records that could not be written last time: said once, not on every pass. */
  private readonly unwritable = new Set<string>();
  private readonly send: NotifySender;
  private readonly log: (msg: string) => void;

  constructor(o: { send?: NotifySender; log?: (msg: string) => void } = {}) {
    this.send = o.send ?? systemSender;
    this.log = o.log ?? (() => {});
  }

  /** The daemon starts following a run that is not over: from here on, what happens to it is news. */
  follow(engineDir: string): void {
    const file = path.join(engineDir, 'notified.json');
    try {
      if (fs.existsSync(file)) return;
    } catch {
      return;
    }
    if (!this.record(file, [])) this.told.set(engineDir, new Set()); // what happens from here on is news all the same
  }

  private record(file: string, keys: string[]): boolean {
    try {
      writeJsonAtomic(file, keys);
      this.unwritable.delete(file);
      return true;
    } catch (e) {
      if (!this.unwritable.has(file)) this.log(`notifications: cannot write ${file}, so nothing is sent until it can be: ${(e as Error).message}`);
      this.unwritable.add(file);
      return false;
    }
  }

  /** Never throws and never waits for a channel. */
  update(engineDir: string, s: RunSnapshot): void {
    try {
      const file = path.join(engineDir, 'notified.json');
      const now = noticesOf(s);
      // No record of a run that is over: it ended before anyone kept count, and that is no news.
      const told = this.told.get(engineDir) ?? this.saved(file) ?? (s.state === 'ended' ? new Set(now.keys()) : new Set<string>());
      // Records of the version before name a hold without its number.
      const fresh = [...now].filter(([k]) => !told.has(k) && !(k.startsWith('hold/') && told.has(k.replace(/#\d+$/, ''))));
      const same = told.size === now.size && [...now.keys()].every((k) => told.has(k));
      if (!same && !this.record(file, [...now.keys()])) return;
      this.told.set(engineDir, new Set(now.keys()));
      if (!fresh.length) return;
      const prefs = readNotifyPrefs();
      const notices = fresh.map(([, n]) => n);
      for (const n of notices) if (prefs[n.event].includes('macos')) this.try('macos', n);
      const loud = notices.find((n) => prefs[n.event].includes('sound'));
      if (loud) this.try('sound', loud); // one sound, however many things happened at once
    } catch (e) {
      this.log(`notifications: ${(e as Error).message}`);
    }
  }

  forget(engineDir: string): void {
    this.told.delete(engineDir);
  }

  private saved(file: string): Set<string> | null {
    try {
      const v = readJson<unknown>(file);
      return Array.isArray(v) ? new Set(v.map(String)) : null;
    } catch {
      return null;
    }
  }

  private try(channel: 'macos' | 'sound', n: Notice): void {
    const failed = (e: unknown) => this.log(`${channel} notification failed (what waits is still in Needs You and the canvas): ${(e as Error)?.message ?? e}`);
    try {
      void Promise.resolve(this.send(channel, n)).catch(failed);
    } catch (e) {
      failed(e);
    }
  }
}
