import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './fsutil.ts';
import { ITER_FILES } from './paths.ts';

export interface ShellSpec {
  cmd: string;
  cwd: string;
  env: Record<string, string>;
  iterDir: string;
  timeoutSec: number;
}

export interface ShellHandle {
  pid: number;
  done: Promise<{ exitCode: number | null; timedOut: boolean }>;
}

/**
 * Run a `shell` node as a daemon child (`sh -c`, no pane). stdout+stderr go to `shell.log`.
 * The exit code is ALSO written atomically to `shell.exit` by the wrapper shell itself, so a daemon
 * that crashed mid-run can still learn the outcome on replay (the child survives in its own group).
 */
export function startShell(spec: ShellSpec): ShellHandle {
  fs.mkdirSync(spec.iterDir, { recursive: true });
  const log = path.join(spec.iterDir, ITER_FILES.shellLog);
  const exitFile = path.join(spec.iterDir, ITER_FILES.shellExit);
  fs.rmSync(exitFile, { force: true });
  const out = fs.openSync(log, 'w', 0o644);
  // Wrapper records the inner command's status even if the daemon is gone.
  const wrapper = 'sh -c "$REX_WF_SHELL_CMD"; rc=$?; printf "%s\\n" "$rc" > "$REX_WF_SHELL_EXIT.tmp" && mv "$REX_WF_SHELL_EXIT.tmp" "$REX_WF_SHELL_EXIT"; exit $rc';
  const child = spawn('/bin/sh', ['-c', wrapper], {
    cwd: spec.cwd,
    env: { ...spec.env, REX_WF_SHELL_CMD: spec.cmd, REX_WF_SHELL_EXIT: exitFile },
    stdio: ['ignore', out, out],
    detached: true,
  });
  fs.closeSync(out);
  let timedOut = false;
  const timer =
    spec.timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child.pid!);
        }, spec.timeoutSec * 1000)
      : null;
  const done = new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve) => {
    child.on('exit', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        fs.appendFileSync(log, `\n[rex-wf] timed out after ${spec.timeoutSec}s; process group killed\n`);
        writeFileAtomic(exitFile, 'timeout\n');
      }
      resolve({ exitCode: timedOut ? null : code, timedOut });
    });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      fs.appendFileSync(log, `\n[rex-wf] failed to start: ${e.message}\n`);
      resolve({ exitCode: 127, timedOut: false });
    });
  });
  return { pid: child.pid ?? -1, done };
}

export function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    /* gone */
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }, 3000).unref();
}

/** Outcome recorded by the wrapper, if the shell finished (used on replay after a daemon crash). */
export function readShellExit(iterDir: string): { exitCode: number | null; timedOut: boolean } | null {
  try {
    const s = fs.readFileSync(path.join(iterDir, ITER_FILES.shellExit), 'utf8').trim();
    if (s === 'timeout') return { exitCode: null, timedOut: true };
    if (!/^-?\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? { exitCode: n, timedOut: false } : null;
  } catch {
    return null;
  }
}
