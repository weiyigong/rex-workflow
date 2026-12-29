/**
 * What an isolated test run left behind: processes that still belong to its folders, and sockets that still answer.
 *
 * It is a check of its own that can fail. What could not be looked at is said, and is never taken for nothing there.
 * Nothing outside the folders of the run is connected to: no link is followed, and each socket is looked at again first.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isInside } from '../src/version.ts';

/** A process that is left. Not its arguments: this ends up in a report that is passed on, and they may hold secrets. */
export interface LeftProcess {
  pid: number;
  /** The name of the program, without its folder. Null: the process is there, and `ps` did not say. */
  executable: string | null;
  /** How it belongs to the run: it works in one of its folders, or only names one. */
  match: 'cwd' | 'env-or-argv';
}

export interface Leftovers {
  /** `verified`: all was looked at, and nothing is left. `indeterminate`: not all could be (`errors`, `timed_out_sockets`), whatever was found. */
  status: 'verified' | 'found' | 'indeterminate' | 'not_checked';
  processes: LeftProcess[];
  /** Somebody accepts connections there. The file of a server that is gone is no leftover. */
  sockets: string[];
  /** The connection was neither accepted nor refused. */
  timed_out_sockets: string[];
  errors: string[];
}

export const notChecked = (...errors: string[]): Leftovers => ({ status: 'not_checked', processes: [], sockets: [], timed_out_sockets: [], errors });

export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | undefined;
}
export type Answer = 'accepted' | 'gone' | 'timeout' | { error: string };
/** What this asks of the machine. Tests replace it. */
export interface Probes {
  exec: (cmd: string, args: string[]) => Ran;
  connect: (file: string) => Promise<Answer>;
  alive: (pid: number) => boolean;
  platform: NodeJS.Platform;
}

const code = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));

const real: Probes = {
  exec: (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 20_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] }),
  connect: (file) => new Promise((resolve) => {
    const sock = net.createConnection(file);
    const done = (a: Answer) => (sock.destroy(), resolve(a));
    sock.setTimeout(1000, () => done('timeout'));
    sock.once('connect', () => done('accepted')).once('error', (e) => done(['ENOENT', 'ECONNREFUSED'].includes(code(e)) ? 'gone' : { error: code(e) }));
  }),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return code(e) !== 'ESRCH';
    }
  },
  platform: process.platform,
};

/** On macOS `/private/tmp/x` and `/tmp/x` are one folder, and a process may name it either way. Elsewhere they are two. */
const plain = (file: string, platform: NodeJS.Platform): string => (platform === 'darwin' ? file.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '') : file);

/** What may stand before a path that is named in a command line or an environment: `=`, a quote, `unix://`, `-S`. Not the rest of a longer path. */
const BEFORE = /(?:^|[\s"'`=:,;()[\]{}<>|&]|:\/\/|(?:^|\s)-[A-Za-z])$/;
const AFTER = /^(?:$|[/\s"'`:,;()[\]{}<>|&?#])/;

/** Whether `text` names `root` or something in it, and not only a path that has these letters in it. */
export function names(text: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const wanted = plain(root, platform);
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    if (!AFTER.test(text.slice(at + wanted.length, at + wanted.length + 1))) continue;
    const before = text.slice(Math.max(0, at - 64), at);
    if (BEFORE.test(before) || (platform === 'darwin' && before.endsWith('/private') && BEFORE.test(before.slice(0, -'/private'.length)))) return true;
  }
  return false;
}

/** `ps`: lines of a pid and all that is known of the process (arguments, environment). A line without a pid goes on with the last one. */
export function pidsOf(ps: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): number[] {
  const pids = new Set<number>();
  let pid = 0;
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line);
    if (m) pid = Number(m[1]);
    if (pid && roots.some((r) => names(m ? m[2]! : line, r, platform))) pids.add(pid);
  }
  return [...pids];
}

/** `lsof -Fpn`: a line `p<pid>`, and then one `n<folder>`. */
export function pidsIn(lsof: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): number[] {
  const pids = new Set<number>();
  let pid = 0;
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid && roots.some((r) => isInside(plain(r, platform), plain(line.slice(1), platform)))) pids.add(pid);
  }
  return [...pids];
}

function processesOf(roots: readonly string[], p: Probes, errors: string[]): LeftProcess[] {
  const tell = (what: string, r: Ran) => errors.push(`${what}: ${r.error ? code(r.error) : `exit code ${r.status}${r.stdout.trim() ? '' : ', and it lists nothing'}`}`);
  const found = new Map<number, LeftProcess['match']>();
  // With the environment, as a daemon has the folder nowhere else. It holds secrets: only pids are taken from it.
  const all = p.exec('ps', p.platform === 'darwin' ? ['-axww', '-E', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,command=']);
  if (all.error || all.status !== 0 || !all.stdout.trim()) tell('ps could not list the processes', all);
  for (const pid of pidsOf(all.stdout ?? '', roots, p.platform)) found.set(pid, 'env-or-argv');
  // Of a system program macOS shows no environment, but where it runs.
  const cwds = p.exec('lsof', ['-w', '-d', 'cwd', '-Fpn']);
  if (cwds.error || cwds.status !== 0 || !cwds.stdout.trim()) tell('lsof could not list where the processes work', cwds);
  for (const pid of pidsIn(cwds.stdout ?? '', roots, p.platform)) found.set(pid, 'cwd');
  found.delete(process.pid);
  if (!found.size) return [];

  const named = p.exec('ps', ['-o', 'pid=,comm=', '-p', [...found.keys()].join(',')]);
  // It says 1, and nothing else, when none of them is there any more.
  const failed = !!named.error || (named.status !== 0 && !(named.status === 1 && !named.stdout.trim() && !named.stderr.trim()));
  if (failed) tell('ps could not say what the processes that it found are', named);
  const programs = new Map((named.stdout ?? '').split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(l);
    return m ? [[Number(m[1]), path.basename(m[2]!)] as const] : [];
  }));
  // One that was found is only gone when it is known to be.
  return [...found].filter(([pid]) => failed || programs.has(pid) || p.alive(pid)).map(([pid, match]) => ({ pid, executable: programs.get(pid) ?? null, match }));
}

/** A folder of the run as it was when the search began: nobody may put another one, or a link, in its place. */
interface Root { path: string; real: string; id: string }
const idOf = (st: fs.Stats): string => `${st.dev}:${st.ino}`;

/** Null: it is not there. The tests remove some of their folders. */
function rootOf(root: string): Root | null {
  const st = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) throw new Error('it is a link');
  if (!st.isDirectory()) throw new Error('it is no folder');
  return { path: root, real: fs.realpathSync(root), id: idOf(st) };
}

/** The sockets in `root`. No link is followed; one that hides something from this search is an error. */
function socketsIn(root: Root, errors: string[]): string[] {
  const sockets: string[] = [];
  const pending = [root.path];
  for (let dir; (dir = pending.pop()) !== undefined; ) {
    let entries: fs.Dirent[];
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || !isInside(root.real, fs.realpathSync(dir))) throw new Error('it was replaced meanwhile');
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (code(e) !== 'ENOENT') errors.push(`${dir} could not be searched: ${code(e)}`);
      continue;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const why = hidden(file, dir, root);
        if (why) errors.push(`${file} was not followed: ${why}`);
      } else if (entry.isDirectory()) pending.push(file);
      else if (entry.isSocket()) sockets.push(file);
    }
  }
  return sockets;
}

/** What a link keeps from this search, or null: a plain file has no socket, and what is in the same folder is found there. */
function hidden(link: string, dir: string, root: Root): string | null {
  try {
    const to = fs.realpathSync(link);
    if (isInside(to, fs.realpathSync(dir))) return 'it leads back to a folder that it is in';
    const st = fs.statSync(to);
    return isInside(root.real, to) || !(st.isDirectory() || st.isSocket()) ? null : `it leads to a ${st.isSocket() ? 'socket' : 'folder'} outside`;
  } catch (e) {
    return code(e) === 'ENOENT' ? null : code(e); // it leads nowhere
  }
}

/** Why nobody connects to `file`, or null. It was a socket of the run when it was found. */
function unsafe(file: string, root: Root): string | null {
  const now = fs.lstatSync(root.path);
  if (now.isSymbolicLink() || idOf(now) !== root.id) return `${root.path} was replaced meanwhile`;
  if (!fs.lstatSync(file).isSocket()) return 'it is no socket any more';
  return isInside(root.real, fs.realpathSync(path.dirname(file))) ? null : 'it is not in the folder of the run';
}

async function look(given: readonly string[], p: Probes): Promise<Leftovers> {
  const errors: string[] = [];
  const roots = given.flatMap((r) => {
    try {
      return rootOf(r) ?? [];
    } catch (e) {
      errors.push(`${r} was not searched: ${code(e)}`);
      return [];
    }
  });
  const [sockets, timed_out_sockets]: [string[], string[]] = [[], []];
  await Promise.all(roots.flatMap((root) => socketsIn(root, errors).map(async (file) => {
    try {
      const why = unsafe(file, root);
      const answer = why ? { error: why } : await p.connect(file);
      if (answer === 'accepted') sockets.push(file);
      else if (answer === 'timeout') timed_out_sockets.push(file);
      else if (answer !== 'gone') errors.push(`${file} could not be asked: ${answer.error}`);
    } catch (e) {
      if (code(e) !== 'ENOENT') errors.push(`${file} could not be asked: ${code(e)}`);
    }
  })));
  const processes = processesOf(given, p, errors);
  const found = processes.length || sockets.length;
  return { status: errors.length || timed_out_sockets.length ? 'indeterminate' : found ? 'found' : 'verified', processes, sockets: sockets.sort(), timed_out_sockets: timed_out_sockets.sort(), errors };
}

/** Looks again until nothing is left, or for `patienceMs`: what was asked to stop may take a moment. */
export async function leftoversOf(roots: readonly string[], patienceMs = 15_000, probes: Partial<Probes> = {}): Promise<Leftovers> {
  if (!roots.length) return notChecked('no folder was named');
  for (const end = Date.now() + patienceMs; ; ) {
    const left = await look(roots, { ...real, ...probes });
    if (left.status === 'verified' || Date.now() >= end) return left;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const EVIDENCE = /^(?:\/private)?\/tmp\/rex-wf-cases\.[A-Za-z0-9]+$/;
const BASE = /^(?:\/private)?\/tmp\/rexwf-[A-Za-z0-9_-]+$/;

/** The folders that one suite worked in: that of the runner, and those that its tests noted in `bases` (harness.ts, serverBase). */
export function rootsOf(evidence: string): { roots: string[]; errors: string[] } {
  if (!EVIDENCE.test(evidence)) return { roots: [], errors: [`${evidence} is no folder of the runner`] };
  const [roots, errors]: [string[], string[]] = [[evidence], []];
  const bases = path.join(evidence, 'bases');
  try {
    const st = fs.lstatSync(bases, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error('it is no regular file');
    for (const line of st ? fs.readFileSync(bases, 'utf8').split('\n').filter(Boolean) : []) {
      if (BASE.test(line)) roots.push(line); // whether it is a folder is looked at when it is searched
      else errors.push(`${bases} names ${JSON.stringify(line.slice(0, 200))}, which is no folder of a test`);
    }
  } catch (e) {
    errors.push(`${bases} could not be read: ${code(e)}`);
  }
  return { roots, errors };
}

/** What the runner of one suite left, by what it printed. Never throws: a check that failed is a result too. */
export async function auditOf(output: string, patienceMs?: number, probes?: Partial<Probes>): Promise<{ evidence: string | null; leftovers: Leftovers }> {
  const evidence = /^Project case evidence in (\/.*)$/m.exec(output)?.[1] ?? null;
  if (!evidence) return { evidence, leftovers: notChecked('the runner ended before it named its folder') };
  try {
    const { roots, errors } = rootsOf(evidence);
    if (!roots.length) return { evidence: null, leftovers: { ...notChecked(...errors), status: 'indeterminate' } };
    const left = await leftoversOf(roots, patienceMs, probes);
    return { evidence, leftovers: errors.length ? { ...left, status: 'indeterminate', errors: [...errors, ...left.errors] } : left };
  } catch (e) {
    return { evidence, leftovers: { ...notChecked(`the search failed: ${code(e)}`), status: 'indeterminate' } };
  }
}
