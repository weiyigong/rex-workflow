import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Usage } from '../../schema/events.ts';
import { AUTO, type Grant, type GrantContext, type LaunchContext, type ProviderAdapter } from './types.ts';

export function agyDataDir(): string {
  return process.env.ANTIGRAVITY_APP_DATA_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/** Minimal protobuf wire decoder: field number → list of raw values (varint as number, len-delimited as bytes). */
export function pbDecode(buf: Uint8Array): Map<number, (number | Uint8Array)[]> {
  const out = new Map<number, (number | Uint8Array)[]>();
  let i = 0;
  const varint = (): number => {
    let shift = 0;
    let result = 0;
    for (;;) {
      if (i >= buf.length) throw new Error('truncated varint');
      const b = buf[i++]!;
      result += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return result;
      shift += 7;
      if (shift > 63) throw new Error('varint too long');
    }
  };
  while (i < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    let v: number | Uint8Array;
    if (wire === 0) v = varint();
    else if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error('truncated field');
      v = buf.subarray(i, i + len);
      i += len;
    } else if (wire === 1) {
      i += 8;
      continue;
    } else if (wire === 5) {
      i += 4;
      continue;
    } else throw new Error(`unsupported wire type ${wire}`);
    const list = out.get(field) ?? [];
    list.push(v);
    out.set(field, list);
  }
  return out;
}

function sub(m: Map<number, (number | Uint8Array)[]>, f: number): Map<number, (number | Uint8Array)[]> | null {
  const v = m.get(f)?.[0];
  if (!(v instanceof Uint8Array)) return null;
  try {
    return pbDecode(v);
  } catch {
    return null;
  }
}

function num(m: Map<number, (number | Uint8Array)[]> | null, f: number): number {
  const v = m?.get(f)?.[0];
  return typeof v === 'number' ? v : 0;
}

/**
 * Usage of one `gen_metadata.data` row (M0-S9, agy 1.6.x, undocumented): `.1.4.{2 input, 3 output, 5 cache_read}`.
 * cache_write is not reported (returned as -1 → shown as n/a).
 */
export function agyRowUsage(data: Uint8Array): Usage | null {
  try {
    const top = pbDecode(data);
    const meta = sub(top, 1);
    const u = meta ? (sub(meta, 4) ?? sub(sub(meta, 17) ?? new Map(), 2)) : null;
    if (!u) return null;
    return { input: num(u, 2), cache_read: num(u, 5), cache_write: -1, output: num(u, 3) };
  } catch {
    return null;
  }
}

/**
 * Conversation ids an agy process tree holds open (`<data>/conversations/<id>.db`, SQLite), among the
 * conversations written since `sinceMs`. agy neither pre-assigns ids nor prints them; tool shells see
 * `ANTIGRAVITY_CONVERSATION_ID` only while the agent runs a command. Asking the live process which
 * conversation it has open identifies it before `rex-wf done`, without guessing among other agy
 * sessions of the user. `openFiles` lists the files the pids hold open (default: `lsof`; tests inject
 * one); returns [] when it is unavailable or fails.
 */
export async function findAgyConversations(pids: readonly number[], sinceMs: number, openFiles: (pids: readonly number[]) => Promise<string[]> = lsofOpenFiles): Promise<string[]> {
  if (!pids.length) return [];
  let dir: string;
  try {
    dir = fs.realpathSync(path.join(agyDataDir(), 'conversations'));
  } catch {
    return [];
  }
  const recent = new Set<string>();
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.db')) continue;
      try {
        if (fs.statSync(path.join(dir, f)).mtimeMs >= sinceMs) recent.add(f.slice(0, -3));
      } catch {
        /* vanished */
      }
    }
  } catch {
    return [];
  }
  if (!recent.size) return [];
  const files = await openFiles(pids).catch(() => [] as string[]);
  const ids = new Set<string>();
  for (const file of files) {
    if (path.dirname(file) !== dir) continue;
    const m = /^(.+)\.db(?:-wal|-shm|-journal)?$/.exec(path.basename(file));
    if (m && recent.has(m[1]!)) ids.add(m[1]!);
  }
  return [...ids];
}

/** Files the pids hold open, per `lsof` ([] when it is missing or cannot run). */
export function lsofOpenFiles(pids: readonly number[]): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      // lsof exits 1 when one of the pids has no open files: its output is still what we need.
      execFile('lsof', ['-n', '-P', '-Fn', '-p', pids.join(',')], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (_e, stdout) =>
        resolve(
          String(stdout ?? '')
            .split('\n')
            .filter((l) => l.startsWith('n'))
            .map((l) => l.slice(1)),
        ),
      );
    } catch {
      resolve([]); // spawn failed synchronously (EPERM in a sandbox)
    }
  });
}

const profile = (a: LaunchContext['agent']): Grant[] => (a.native ? [{ args: ['--agent', a.native], says: `works as your Agy agent ${a.native}, with what that one may do` }] : []);
/**
 * Settings of this session, never saved: they ask Agy to trust the checkout (M0-6c), and name the launcher of rex-wf, which
 * runs the finish command, as allowed. That is all they do. What Agy's sandbox or policy refuses or asks about stays so,
 * and that can be the launcher itself, which is outside the checkout.
 */
const settings = (ctx: GrantContext): Grant => ({
  args: ['--settings', JSON.stringify({ trustedWorkspaces: [ctx.cwd], permissions: { allow: [`command(${ctx.bin})`] } })],
  says: 'is set to trust its checkout and to allow the command rex-wf; Agy may still ask about that command, or refuse it',
});
const nodesDir = (ctx: GrantContext): Grant => ({ args: ['--add-dir', ctx.nodesDir], says: "may write in the run's folder of steps" });

export const agyAdapter: ProviderAdapter = {
  id: 'agy',
  binary: 'agy',
  autoArgs: ['--mode', 'auto'],
  supportsResume: true, // only in the ORIGINAL worktree path (M0-S5); the engine enforces this
  supportsFork: false,
  preassignsSessionId: false,
  sessionEnvVars: ['ANTIGRAVITY_CONVERSATION_ID'],
  nativeInstructions: false,
  nativeInstructionFiles: ['GEMINI.md', 'AGENTS.md'], // M0-S7 verified
  processNames: ['agy'],

  grants(ctx) {
    return [...(ctx.agent.mode === 'auto' ? [{ args: [...this.autoArgs], says: AUTO }] : []), settings(ctx), ...profile(ctx.agent), nodesDir(ctx)];
  },

  launchArgv(ctx: LaunchContext): string[] {
    const a = ctx.agent;
    const argv = [this.binary];
    if (a.mode === 'auto') argv.push(...this.autoArgs);
    argv.push(...settings(ctx).args);
    if (ctx.resumeSessionId) argv.push('--resume', ctx.resumeSessionId);
    else argv.push(...profile(a).flatMap((g) => g.args)); // a conversation remembers its agent
    if (a.model) argv.push('--model', a.model);
    if (a.effort) argv.push('--effort', a.effort);
    argv.push(...a.extra_args);
    argv.push(...nodesDir(ctx).args);
    argv.push('-i', ctx.pointer);
    return argv;
  },

  async usage(sessionId) {
    const db = path.join(agyDataDir(), 'conversations', `${sessionId}.db`);
    if (!fs.existsSync(db)) return null;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const conn = new DatabaseSync(db, { readOnly: true });
      try {
        const rows = conn.prepare('SELECT data FROM gen_metadata').all() as { data: Uint8Array }[];
        const total: Usage = { input: 0, cache_read: 0, cache_write: -1, output: 0 };
        for (const r of rows) {
          const u = agyRowUsage(r.data);
          if (!u) continue;
          total.input += u.input;
          total.cache_read += u.cache_read;
          total.output += u.output;
        }
        return total;
      } finally {
        conn.close();
      }
    } catch {
      return null;
    }
  },

  nativeAgents(repo) {
    // `agy agents` prints one agent name per line (project + user agents).
    try {
      const out = execFileSync('agy', ['agents'], { cwd: repo, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
      return out.split('\n').map((l) => l.trim()).filter((l) => /^[A-Za-z0-9_.-]+$/.test(l));
    } catch {
      return null;
    }
  },
};
