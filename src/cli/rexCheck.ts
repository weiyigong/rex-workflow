import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { onPath } from '../engine/providers/detect.ts';

export function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function rexBinary(env: NodeJS.ProcessEnv): string | null {
  const bin = env.REX_WF_REX_BIN || 'rex';
  return path.isAbsolute(bin) ? (executable(bin) ? bin : null) : onPath(bin, env.PATH);
}

export interface ConfigResult {
  ok: boolean;
  detail: string;
  actions?: string[];
}

/**
 * Even whoami can create a Rex machine-owner file in a fresh home. Config check
 * also executes arbitrary Lua. Never retry outside the read-only sandbox.
 */
export function readOnlyRex(bin: string, args: string[], env: NodeJS.ProcessEnv, offline = false) {
  const server = env.REX_WF_REX_SERVER;
  const argv = [bin, ...(server && !offline ? ['-S', server] : []), '--autostart=false', ...args];
  const command = process.platform === 'darwin'
    ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny file-write*)' + (offline ? '(deny network*)' : ''), ...argv]
    : ['/usr/bin/bwrap', '--ro-bind', '/', '/', ...(offline ? ['--unshare-net'] : []), '--die-with-parent', '--', ...argv];
  return spawnSync(command[0]!, command.slice(1), {
    env, encoding: 'utf8', timeout: offline ? 10_000 : 4000, maxBuffer: 4 * 1024 * 1024,
  });
}

export function checkConfig(bin: string, file: string, env: NodeJS.ProcessEnv): ConfigResult {
  const run = (...flags: string[]) => readOnlyRex(bin, ['config', 'check', ...flags, file], { ...env, REX_CONFIG: file }, true);
  let r = run('--json');
  if (r.status !== 0 && /unknown (?:flag|option).*--json/i.test(r.stderr ?? '')) r = run();
  if (r.error) {
    const tool = process.platform === 'darwin' ? 'sandbox-exec' : 'Bubblewrap (/usr/bin/bwrap)';
    return { ok: false, detail: `cannot run protected config check: ${r.error.message}. Check that ${tool} is available` };
  }
  let report: { diagnostics?: { severity?: string; source?: string; message?: string }[]; actions?: { name: string }[] } | undefined;
  try { report = JSON.parse(r.stdout); } catch { /* older CLI or an error printed as text */ }
  const diagnostics = Array.isArray(report?.diagnostics) ? report.diagnostics : [];
  const ok = r.status === 0 && !diagnostics.some((d) => d?.severity === 'error');
  const detail = diagnostics.map((d) => [d?.source, d?.message].filter(Boolean).join(' ')).join(' · ')
    || (ok ? '' : (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 500));
  const actions = Array.isArray(report?.actions) ? report.actions.map((a) => a?.name) : undefined;
  return { ok, detail, actions };
}
