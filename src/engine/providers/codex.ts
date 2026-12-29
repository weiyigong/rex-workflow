import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Usage } from '../../schema/events.ts';
import { AUTO, type Grant, type GrantContext, type LaunchContext, type ProviderAdapter } from './types.ts';

export function codexHome(): string {
  return process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
}

interface RolloutMeta {
  id: string;
  cwd: string;
  parent_thread_id?: string;
  forked_from_id?: string;
  thread_source?: string;
  timestamp?: string;
}

function readFirstLine(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const s = buf.subarray(0, n).toString('utf8');
    const nl = s.indexOf('\n');
    return nl >= 0 ? s.slice(0, nl) : s;
  } finally {
    fs.closeSync(fd);
  }
}

function rolloutMeta(file: string): RolloutMeta | null {
  try {
    const first = readFirstLine(file);
    if (!first) return null;
    const o = JSON.parse(first) as { type?: string; timestamp?: string; payload?: RolloutMeta };
    if (o.type !== 'session_meta' || !o.payload?.id) return null;
    return { ...o.payload, timestamp: o.payload.timestamp ?? o.timestamp };
  } catch {
    return null;
  }
}

/** Rollout files from the last `days` day folders (`sessions/YYYY/MM/DD/rollout-*.jsonl`), newest days first. */
export function recentRollouts(days = 3, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(now.getTime() - i * 86400_000);
    const dir = path.join(codexHome(), 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    try {
      for (const f of fs.readdirSync(dir)) if (f.startsWith('rollout-') && f.endsWith('.jsonl')) out.push(path.join(dir, f));
    } catch {
      /* no folder */
    }
  }
  return out;
}

/** Texts of the user turns a rollout records (codex 0.179+: `response_item` user messages; older: `event_msg` `user_message`). */
export function rolloutUserTexts(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"user')) continue;
    try {
      const o = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; message?: unknown; content?: { type?: string; text?: unknown }[] } };
      const p = o.payload;
      if (o.type === 'event_msg' && p?.type === 'user_message' && typeof p.message === 'string') out.push(p.message);
      else if (o.type === 'response_item' && p?.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
        for (const c of p.content) if (typeof c?.text === 'string') out.push(c.text);
      }
    } catch {
      /* partial line being written */
    }
  }
  return out;
}

/**
 * Launch-time session-id discovery (M0-S4, SPEC §2.5.2): user threads whose recorded cwd is `cwd`, that
 * started after `sinceMs`, AND whose user turns include `prompt`, the activation's own pointer (it travels
 * in the launch argv, so codex records it as the thread's first user message; a fork's copied history
 * holds only its parent's pointers). Checkout and time alone are no evidence: concurrent codex agents of
 * a `shared` / `integration` checkout would swap threads. A rollout that has no user turn yet is not
 * claimed (the caller retries). Returns all matches; the caller treats >1 as ambiguous.
 */
export function findCodexThreads(cwd: string, sinceMs: number, prompt: string): string[] {
  const ids: string[] = [];
  // codex may record the resolved path (e.g. /private/var/… for /var/…): accept either spelling.
  const dirs = new Set([cwd]);
  try {
    dirs.add(fs.realpathSync(cwd));
  } catch {
    /* gone */
  }
  const want = prompt.trim();
  for (const f of recentRollouts()) {
    try {
      if (fs.statSync(f).mtimeMs < sinceMs) continue;
    } catch {
      continue;
    }
    const m = rolloutMeta(f);
    if (!m || !dirs.has(m.cwd) || (m.thread_source && m.thread_source !== 'user')) continue;
    if (m.timestamp && Date.parse(m.timestamp) < sinceMs - 5000) continue;
    let text: string;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    if (rolloutUserTexts(text).some((t) => t.includes(want))) ids.push(m.id);
  }
  return ids;
}

/** Per-request usage from `token_usage_record` lines (never cumulative thread totals: forks inherit them). */
export function parseCodexUsage(text: string): Usage {
  const u: Usage = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  for (const line of text.split('\n')) {
    if (!line.includes('token_usage_record')) continue;
    try {
      const o = JSON.parse(line) as { type?: string; payload?: { usage?: Record<string, number> } };
      if (o.type !== 'token_usage_record' || !o.payload?.usage) continue;
      const r = o.payload.usage;
      const cached = r.cached_input_tokens ?? 0;
      u.input += (r.input_tokens ?? 0) - cached;
      u.cache_read += cached;
      u.cache_write += r.cache_write_input_tokens ?? 0;
      u.output += r.output_tokens ?? 0;
    } catch {
      /* skip */
    }
  }
  return u;
}

const profile = (a: LaunchContext['agent']): Grant[] =>
  a.native ? [{ args: ['--profile', a.native], says: `works by your Codex profile ${a.native}${a.mode === 'auto' ? ', but for when it asks' : ''}` }] : [];
const nodesDir = (ctx: GrantContext): Grant => ({ args: ['--add-dir', ctx.nodesDir], says: "may write in the run's folder of steps" });

export const codexAdapter: ProviderAdapter = {
  id: 'codex',
  binary: 'codex',
  autoArgs: ['--approve-for-me'],
  supportsResume: true, // M0-S4
  supportsFork: true, // M0-S4: `codex fork <id> -C <dir>` keeps the child in its own folder
  preassignsSessionId: false,
  sessionEnvVars: ['CODEX_THREAD_ID', 'CODEX_SESSION_ID'],
  nativeInstructions: false,
  nativeInstructionFiles: ['AGENTS.md'], // M0-S7 verified
  processNames: ['codex'],

  grants(ctx) {
    return [...profile(ctx.agent), ...(ctx.agent.mode === 'auto' ? [{ args: [...this.autoArgs], says: AUTO }] : []), nodesDir(ctx)];
  },

  /**
   * `--no-daemon` is required: without it tool shells run under the user's shared app-server daemon with
   * its env and version (M0-6). Pointer goes right after the subcommand (only `-i` is variadic).
   */
  launchArgv(ctx: LaunchContext): string[] {
    const a = ctx.agent;
    const argv = [this.binary];
    if (ctx.forkFromSessionId) argv.push('fork', ctx.forkFromSessionId, ctx.pointer, '-C', ctx.cwd);
    else if (ctx.resumeSessionId) argv.push('resume', ctx.resumeSessionId, ctx.pointer);
    else argv.push(ctx.pointer);
    argv.push(...profile(a).flatMap((g) => g.args));
    if (a.mode === 'auto') argv.push(...this.autoArgs); // overrides a profile's approval/sandbox (M0-6b)
    argv.push('--no-daemon');
    if (a.model) argv.push('--model', a.model);
    argv.push(...a.extra_args);
    argv.push(...nodesDir(ctx).args);
    return argv;
  },

  async usage(sessionId) {
    let total: Usage | null = null;
    for (const f of recentRollouts(14)) {
      if (!f.includes(sessionId)) {
        // guardian child threads: parent_thread_id == sessionId
        const m = rolloutMeta(f);
        if (!m || m.parent_thread_id !== sessionId) continue;
      }
      const u = parseCodexUsage(fs.readFileSync(f, 'utf8'));
      total ??= { input: 0, cache_read: 0, cache_write: 0, output: 0 };
      total.input += u.input;
      total.cache_read += u.cache_read;
      total.cache_write += u.cache_write;
      total.output += u.output;
    }
    return total;
  },

  nativeAgents() {
    // Codex "native agents" are profiles: `$CODEX_HOME/<name>.config.toml` (and legacy [profiles.<name>]).
    const names = new Set<string>();
    try {
      for (const f of fs.readdirSync(codexHome())) {
        const m = /^(.+)\.config\.toml$/.exec(f);
        if (m) names.add(m[1]!);
      }
      const cfg = fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8');
      for (const m of cfg.matchAll(/^\[profiles\.("?)([^\]"]+)\1\]/gm)) names.add(m[2]!);
    } catch {
      /* none */
    }
    return [...names];
  },
};
