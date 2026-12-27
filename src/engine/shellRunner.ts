import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './fsutil.ts';
import { ITER_FILES } from './paths.ts';

/** Either a command line for `sh -c`, or a program with its arguments, which no shell reads. */
export type ShellCommandSpec = { cmd: string; argv?: undefined } | { argv: readonly string[]; cmd?: undefined };

export type ShellSpec = ShellCommandSpec & {
  cwd: string;
  env: Record<string, string>;
  iterDir: string;
  timeoutSec: number;
};

export interface ShellHandle {
  pid: number;
  done: Promise<{ exitCode: number | null; timedOut: boolean }>;
}

/**
 * Records the command's status even if the daemon is gone. The step's own `env` may have a PATH without
 * `mv`, so the system's folders are added once the command is over.
 */
const RECORD = 'PATH="$PATH:/usr/bin:/bin"; printf "%s\\n" "$rc" > "$REX_WF_SHELL_EXIT.tmp" && mv "$REX_WF_SHELL_EXIT.tmp" "$REX_WF_SHELL_EXIT"; exit $rc';
const RUN_CMD = `sh -c "$REX_WF_SHELL_CMD"; rc=$?; ${RECORD}`;
/**
 * `"$@"` is the argument list as it is: the shell neither splits nor expands it. `exec`, because a bare
 * `"$@"` would run the wrapper's own `exit`, `exec`, `cd` or `eval` instead of a program, and could then
 * lose the status; in a subshell, so that the wrapper is still there to record it.
 */
const RUN_ARGV = `rc=0; ( exec "$@" ) || rc=$?; ${RECORD}`;
/** `exec` would take such a first word for an option of its own. */
const NO_PROGRAM = ['/bin/sh', '-c', 'printf "%s: not a program\\n" "$1" >&2; exit 127', 'rex-wf'];

/**
 * Run a `shell` node as a daemon child (no pane): `cmd` with `sh -c`, `argv` directly. stdout+stderr go to
 * `shell.log`. The exit code is ALSO written atomically to `shell.exit` by the wrapper shell itself, so a
 * daemon that crashed mid-run can still learn the outcome on replay (the child survives in its own group).
 * Never throws: a command that cannot be started has exit code 127, like one that is not found.
 */
export function startShell(spec: ShellSpec): ShellHandle {
  fs.mkdirSync(spec.iterDir, { recursive: true });
  const log = path.join(spec.iterDir, ITER_FILES.shellLog);
  const exitFile = path.join(spec.iterDir, ITER_FILES.shellExit);
  fs.rmSync(exitFile, { force: true });
  const failed = (e: Error) => {
    fs.appendFileSync(log, `\n[rex-wf] failed to start: ${e.message}\n`);
    writeFileAtomic(exitFile, '127\n'); // no wrapper is there to do it
    return { exitCode: 127, timedOut: false };
  };
  const argv = spec.argv && (spec.argv[0]?.startsWith('-') ? [...NO_PROGRAM, spec.argv[0]] : spec.argv);
  const { REX_WF_SHELL_CMD: _, ...env } = spec.env;
  const out = fs.openSync(log, 'w', 0o644);
  let child: ChildProcess;
  try {
    child = spawn('/bin/sh', argv ? ['-c', RUN_ARGV, 'rex-wf', ...argv] : ['-c', RUN_CMD], {
      cwd: spec.cwd,
      env: { ...env, ...(argv ? {} : { REX_WF_SHELL_CMD: spec.cmd }), REX_WF_SHELL_EXIT: exitFile },
      stdio: ['ignore', out, out],
      detached: true,
    });
  } catch (e) {
    return { pid: -1, done: Promise.resolve(failed(e as Error)) }; // e.g. a NUL in an argument
  } finally {
    fs.closeSync(out);
  }
  let timedOut = false;
  const timer =
    spec.timeoutSec > 0
      ? setTimeout(() => {
          timedOut = true;
          if (child.pid) killGroup(child.pid);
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
      resolve(failed(e));
    });
  });
  return { pid: child.pid ?? -1, done };
}

/** Whether any process of the group that `startShell` began is still there. */
export function groupAlive(pid: number): boolean {
  if (pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function killGroup(pid: number): void {
  if (pid <= 1) return; // never started: -1 would be every process there is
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
