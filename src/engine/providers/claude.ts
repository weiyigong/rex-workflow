import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Usage } from '../../schema/events.ts';
import { AUTO, type Grant, type GrantContext, type LaunchContext, type ProviderAdapter } from './types.ts';

/** `~/.claude/projects/<cwd with "/" and "." → "-">/<session>.jsonl` (M0-S9). */
export function claudeTranscript(sessionId: string, cwd: string): string {
  const slug = cwd.replace(/[/.]/g, '-');
  return path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects', slug, `${sessionId}.jsonl`);
}

function findTranscript(sessionId: string, cwd: string): string | null {
  const direct = claudeTranscript(sessionId, cwd);
  if (fs.existsSync(direct)) return direct;
  const root = path.dirname(path.dirname(direct));
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {
    /* no projects dir */
  }
  return null;
}

/**
 * Sum per-request usage from a Claude transcript. One API request spans several `assistant` lines that
 * repeat usage, so keep the last line per `requestId`. Lines older than `sinceIso` are skipped, which
 * also drops parent history copied into a fork's transcript.
 */
export function parseClaudeUsage(text: string, sinceIso?: string | null): Usage & { requests: number } {
  const byReq = new Map<string, Usage>();
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let o: { type?: string; requestId?: string; timestamp?: string; message?: { id?: string; usage?: Record<string, number> } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type !== 'assistant' || !o.message?.usage) continue;
    if (sinceIso && o.timestamp && o.timestamp < sinceIso) continue;
    const u = o.message.usage;
    byReq.set(o.requestId ?? o.message.id ?? String(byReq.size), {
      input: u.input_tokens ?? 0,
      cache_read: u.cache_read_input_tokens ?? 0,
      cache_write: u.cache_creation_input_tokens ?? 0,
      output: u.output_tokens ?? 0,
    });
  }
  const total = { input: 0, cache_read: 0, cache_write: 0, output: 0, requests: byReq.size };
  for (const u of byReq.values()) {
    total.input += u.input;
    total.cache_read += u.cache_read;
    total.cache_write += u.cache_write;
    total.output += u.output;
  }
  return total;
}

const profile = (a: LaunchContext['agent']): Grant[] => (a.native ? [{ args: ['--agent', a.native], says: `works as your Claude agent ${a.native}, with what that one may do` }] : []);
const nodesDir = (ctx: GrantContext): Grant => ({
  args: ['--settings', JSON.stringify({ permissions: { additionalDirectories: [ctx.nodesDir] } })],
  says: "may work in the run's folder of steps",
});
const finish = (ctx: GrantContext): Grant => ({
  args: ['--allowedTools', `Bash(${ctx.bin} done:*)`, ...(ctx.mcpDoneConfig ? ['mcp__rexwf__done'] : [])],
  says: 'may run rex-wf done without asking',
});

export const claudeAdapter: ProviderAdapter = {
  id: 'claude',
  binary: 'claude',
  autoArgs: ['--permission-mode', 'auto'],
  supportsResume: true,
  supportsFork: true, // M0-S2 passed
  preassignsSessionId: true,
  sessionEnvVars: ['CLAUDE_CODE_SESSION_ID'],
  nativeInstructions: true,
  // M0-S7 (inferred from debug log): CLAUDE.md + AGENTS.md via built-in cc-plugin-agents-md; never GEMINI.md.
  nativeInstructionFiles: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md'],
  processNames: ['claude'],

  grants(ctx) {
    return [...(ctx.agent.mode === 'auto' ? [{ args: [...this.autoArgs], says: AUTO }] : []), ...profile(ctx.agent), nodesDir(ctx), finish(ctx)];
  },

  /**
   * Only flags on Rex's built-in `claude` resume keep-list are used, so a Rex server restart relaunches
   * the pane with full flags (M0-S8). Hence `--append-system-prompt` (text) instead of `-file`, and the
   * nodes dir via `--settings permissions.additionalDirectories` instead of `--add-dir`, which would
   * raise an unreported "Adding a new directory" prompt on every launch and resume.
   */
  launchArgv(ctx: LaunchContext): string[] {
    const a = ctx.agent;
    // Pointer FIRST: --allowedTools / --tools / --mcp-config are variadic and would swallow it (M0-6).
    const argv = [this.binary, ctx.pointer];
    if (ctx.forkFromSessionId) {
      argv.push('--resume', ctx.forkFromSessionId, '--fork-session');
      if (ctx.sessionId) argv.push('--session-id', ctx.sessionId);
    } else if (ctx.resumeSessionId) {
      argv.push('--resume', ctx.resumeSessionId);
    } else if (ctx.sessionId) {
      argv.push('--session-id', ctx.sessionId);
    }
    if (a.mode === 'auto') argv.push(...this.autoArgs);
    argv.push(...profile(a).flatMap((g) => g.args));
    if (a.model) argv.push('--model', a.model);
    if (a.effort) argv.push('--effort', a.effort);
    if (a.setting_sources) argv.push('--setting-sources', a.setting_sources);
    // Instructions natively only on fresh sessions: resume/fork reuse the recorded system prompt (M0-S10).
    if (ctx.instructionsFile && !ctx.forkFromSessionId && !ctx.resumeSessionId) {
      argv.push('--append-system-prompt', fs.readFileSync(ctx.instructionsFile, 'utf8'));
    }
    argv.push(...nodesDir(ctx).args);
    argv.push(...a.extra_args);
    if (a.disallowed_tools?.length) argv.push('--disallowedTools', a.disallowed_tools.join(','));
    if (a.tools?.length) argv.push('--tools', a.tools.join(','));
    const mcp = [...a.mcp_config, ...(ctx.mcpDoneConfig ? [ctx.mcpDoneConfig] : [])];
    if (mcp.length) argv.push('--mcp-config', ...mcp);
    argv.push(...finish(ctx).args);
    return argv;
  },

  async usage(sessionId, cwd, sinceIso) {
    const f = findTranscript(sessionId, cwd);
    if (!f) return null;
    const { requests: _r, ...u } = parseClaudeUsage(fs.readFileSync(f, 'utf8'), sinceIso);
    return u;
  },

  nativeAgents(repo) {
    const names = new Set<string>();
    for (const dir of [path.join(repo, '.claude', 'agents'), path.join(os.homedir(), '.claude', 'agents')]) {
      try {
        for (const f of fs.readdirSync(dir)) if (f.endsWith('.md')) names.add(f.slice(0, -3));
      } catch {
        /* none */
      }
    }
    return [...names];
  },
};

/** Read-only preflight: has the user accepted Claude's folder trust for `repoRoot`? (M0-6c) */
export function claudeTrustsRepo(repoRoot: string): boolean | null {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    const real = fs.realpathSync(repoRoot);
    for (const [p, v] of Object.entries(cfg.projects ?? {})) {
      if ((p === repoRoot || p === real || real.startsWith(p + '/')) && v.hasTrustDialogAccepted) return true;
    }
    return false;
  } catch {
    return null;
  }
}
