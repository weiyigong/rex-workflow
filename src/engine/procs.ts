import { execFile } from 'node:child_process';

export interface ProcRow {
  pid: number;
  ppid: number;
  cpu: number;
  comm: string;
  args: string;
}

/** One `ps` snapshot of all processes (used for quiet_after activity + argv checks; local server only). */
export function psSnapshot(): Promise<Map<number, ProcRow>> {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,time=,comm=,args='], { maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, out) => {
      const m = new Map<number, ProcRow>();
      if (err) return resolve(m);
      for (const line of out.split('\n')) {
        const mm = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!mm) continue;
        m.set(Number(mm[1]), { pid: Number(mm[1]), ppid: Number(mm[2]), cpu: parseCpu(mm[3]!), comm: mm[4]!, args: mm[5]! });
      }
      resolve(m);
    });
  });
}

function parseCpu(t: string): number {
  // [[dd-]hh:]mm:ss.cc
  const [d, rest] = t.includes('-') ? t.split('-') : ['0', t];
  const parts = rest!.split(':').map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return Number(d) * 86400 + s;
}

/** Descendants of `pid` (excluding itself). */
export function descendants(ps: Map<number, ProcRow>, pid: number): ProcRow[] {
  const kids = new Map<number, ProcRow[]>();
  for (const r of ps.values()) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const out: ProcRow[] = [];
  const stack = [...(kids.get(pid) ?? [])];
  while (stack.length) {
    const r = stack.pop()!;
    out.push(r);
    stack.push(...(kids.get(r.pid) ?? []));
  }
  return out;
}

/**
 * Tool-subprocess activity under an agent (M0-6d): ignore Claude's long-lived git helper subtree,
 * `caffeinate`, and MCP/language-server helpers that live for the whole session.
 */
export function toolSubprocesses(ps: Map<number, ProcRow>, agentPid: number): ProcRow[] {
  const all = descendants(ps, agentPid);
  const helperRoots = new Set(all.filter((r) => /protocol\.ext\.allow=never|caffeinate|language_server|mcp/i.test(r.args)).map((r) => r.pid));
  const underHelper = (r: ProcRow): boolean => {
    let cur: ProcRow | undefined = r;
    while (cur && cur.pid !== agentPid) {
      if (helperRoots.has(cur.pid)) return true;
      cur = ps.get(cur.ppid);
    }
    return false;
  };
  return all.filter((r) => !underHelper(r));
}

export const SHELL_NAMES = new Set(['zsh', '-zsh', 'bash', '-bash', 'sh', '-sh', 'fish', '-fish', 'login', 'dash', 'tcsh', 'ksh']);

export function isShellName(name: string | undefined): boolean {
  if (!name) return false;
  const base = name.slice(name.lastIndexOf('/') + 1);
  return SHELL_NAMES.has(base);
}
