/** What an isolated test run left behind: processes that still belong to its folders, and sockets that still answer. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface Leftovers {
  processes: { pid: number; command: string }[];
  /** Somebody still listens there. The file of a server that is gone is no leftover. */
  sockets: string[];
}

/** `/private/tmp/x` and `/tmp/x` are one folder on macOS, and a process may name it either way. */
const short = (root: string): string => root.replace(/^\/private\//, '/');

/** `ps`: lines of a pid and everything that is known of the process (arguments, environment, folder). */
export function pidsOf(ps: string, roots: readonly string[]): number[] {
  const wanted = roots.map(short);
  const pids = ps.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s(.*)$/.exec(line);
    // The name goes on to its end: `/tmp/a.1` is not in `/tmp/a.12`.
    return m && wanted.some((r) => m[2]!.split(r).slice(1).some((rest) => !/^[\w.-]/.test(rest))) ? [Number(m[1])] : [];
  });
  return [...new Set(pids)];
}

const run = (cmd: string, args: string[]): string => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? ''); // lsof and ps say 1 when one of many things was not found
  }
};

function processesOf(roots: readonly string[]): Leftovers['processes'] {
  // With the environment, as a daemon has the folder nowhere else. It holds secrets: only the pid is taken from it.
  const all = run('ps', process.platform === 'darwin' ? ['-axww', '-E', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,command=']);
  if (!all.trim()) throw new Error('ps lists no processes, so nothing can be said about leftovers');
  // Of a system program macOS shows no environment, but where it runs.
  let pid = '';
  const cwds = run('lsof', ['-w', '-d', 'cwd', '-Fpn']).split('\n').map((l) => (l.startsWith('p') ? ((pid = l.slice(1)), '') : `${pid} ${l.slice(1)}`)).join('\n');
  const pids = pidsOf(`${all}\n${cwds}`, roots).filter((p) => p !== process.pid);
  if (!pids.length) return [];
  return run('ps', ['-ww', '-o', 'pid=,command=', '-p', pids.join(',')]).split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), command: m[2]!.slice(0, 300) }] : [];
  });
}

function socketFiles(root: string): string[] {
  try {
    return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isSocket()).map((f) => path.join(f.parentPath, f.name));
  } catch {
    return []; // the test removed the folder
  }
}

const answers = (file: string): Promise<boolean> => new Promise((resolve) => {
  const sock = net.createConnection(file);
  const done = (yes: boolean) => (sock.destroy(), resolve(yes));
  sock.setTimeout(1000, () => done(true)); // it does not refuse, so there is somebody
  sock.once('connect', () => done(true)).once('error', () => done(false));
});

/** Looks again until nothing is left, or for `patienceMs`: what was asked to stop may take a moment. */
export async function leftoversOf(roots: readonly string[], patienceMs = 15_000): Promise<Leftovers> {
  if (!roots.length) return { processes: [], sockets: [] };
  for (const end = Date.now() + patienceMs; ; ) {
    const sockets: string[] = [];
    for (const f of roots.flatMap(socketFiles)) if (await answers(f)) sockets.push(f);
    const left = { processes: processesOf(roots), sockets };
    if ((!left.processes.length && !left.sockets.length) || Date.now() >= end) return left;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
