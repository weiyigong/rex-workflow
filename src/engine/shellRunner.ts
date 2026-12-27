import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
  /** The folder that `cwd` must still be in when the command starts, wherever symbolic links lead by then. */
  within?: string;
};

export interface ShellHandle {
  pid: number;
  done: Promise<{ exitCode: number | null; timedOut: boolean }>;
}

/**
 * What the wrapper of one activation's command has in its arguments (`ps`) and in `shell.pid`: no other
 * command has it, on any run, so a process with it is this one and not one that got its number later.
 */
export function shellToken(iterDir: string): string {
  return `rex-wf-shell:${crypto.createHash('sha256').update(path.resolve(iterDir)).digest('hex').slice(0, 24)}`;
}

/** The wrapper's own variable: set once the step's command is over, which has its `env` as it was given. */
const RC = '_rex_wf_rc';
/**
 * Before anything of the step runs, the wrapper says who it is, in a file that only one can make: when the
 * engine died while starting it, the next one finds it there, or makes the file itself (`voidShell`), and
 * then the wrapper ends here. System programs by their full path: PATH is the step's own.
 */
const claim = (token: string) =>
  `: ${token}; { set -C; printf "%s %s\\n" "$$" ${token} > "\${REX_WF_SHELL_EXIT%/*}/${ITER_FILES.shellPid}"; } 2>/dev/null || { echo "[rex-wf] not started: ${ITER_FILES.shellPid} could not be made" >&2; exit 126; }; set +C`;
/** Records the command's status even if the daemon is gone. */
const RECORD = `printf "%s\\n" "$${RC}" > "$REX_WF_SHELL_EXIT.tmp" && /bin/mv -f "$REX_WF_SHELL_EXIT.tmp" "$REX_WF_SHELL_EXIT"`;
const OUTSIDE = 'outside';
const CHECK = `case "$(pwd -P)/" in "$REX_WF_SHELL_ROOT"/*) ;; *) ${RC}=${OUTSIDE}; ${RECORD}; exit 126;; esac; unset REX_WF_SHELL_ROOT`;
const wrapper = (token: string, run: string) => `${claim(token)}; ${CHECK}; if ${run}; then ${RC}=0; else ${RC}=$?; fi; ${RECORD}; exit $${RC}`;
const RUN_CMD = '/bin/sh -c "$REX_WF_SHELL_CMD"';
/**
 * `"$@"` is the argument list as it is: the shell neither splits nor expands it. `exec`, because a bare
 * `"$@"` would run the wrapper's own `exit`, `exec`, `cd` or `eval` instead of a program, and could then
 * lose the status; in a subshell, so that the wrapper is still there to record it.
 */
const RUN_ARGV = '( exec "$@" )';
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
  fs.rmSync(path.join(spec.iterDir, ITER_FILES.shellPid), { force: true });
  const failed = (e: Error) => {
    fs.appendFileSync(log, `\n[rex-wf] failed to start: ${e.message}\n`);
    writeFileAtomic(exitFile, '127\n'); // no wrapper is there to do it
    return { exitCode: 127, timedOut: false };
  };
  const argv = spec.argv && (spec.argv[0]?.startsWith('-') ? [...NO_PROGRAM, spec.argv[0]] : spec.argv);
  const { REX_WF_SHELL_CMD: _, ...env } = spec.env;
  const token = shellToken(spec.iterDir);
  const out = fs.openSync(log, 'w', 0o644);
  let child: ChildProcess;
  try {
    child = spawn('/bin/sh', argv ? ['-c', wrapper(token, RUN_ARGV), 'rex-wf', ...argv] : ['-c', wrapper(token, RUN_CMD)], {
      cwd: spec.cwd,
      env: { ...env, ...(argv ? {} : { REX_WF_SHELL_CMD: spec.cmd }), REX_WF_SHELL_EXIT: exitFile, REX_WF_SHELL_ROOT: spec.within?.replace(/\/+$/, '') ?? '' },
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
        // What it started may take until the SIGKILL to go.
        void groupGone(child.pid!, 10_000).then(() => resolve({ exitCode: null, timedOut }));
        return;
      }
      resolve({ exitCode: code, timedOut });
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

/** Resolves with true once no process of the group is left, or with false after `ms`. */
export async function groupGone(pid: number, ms: number): Promise<boolean> {
  for (const t0 = Date.now(); groupAlive(pid); ) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 40));
  }
  return true;
}

/** The process (and group) number the wrapper wrote down before it ran anything; null when it did not. */
export function readShellPid(iterDir: string): number | null {
  try {
    const [pid, token] = fs.readFileSync(path.join(iterDir, ITER_FILES.shellPid), 'utf8').trim().split(' ');
    return token === shellToken(iterDir) && /^\d+$/.test(pid!) ? Number(pid) : null;
  } catch {
    return null;
  }
}

/**
 * Makes sure that a command whose start was never logged cannot start any more. False when its wrapper was
 * there first (`readShellPid` then has its number).
 */
export function voidShell(iterDir: string): boolean {
  const f = path.join(iterDir, ITER_FILES.shellPid);
  try {
    fs.writeFileSync(f, 'void\n', { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true; // without its folder it cannot record anything, and does not run
    try {
      return fs.readFileSync(f, 'utf8') === 'void\n';
    } catch {
      return false;
    }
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

export interface ShellExit {
  exitCode: number | null;
  timedOut: boolean;
  /** Nothing was run: its folder led out of the one it had to be in. */
  outside?: true;
}

/** Outcome recorded by the wrapper, if the shell finished (used on replay after a daemon crash). */
export function readShellExit(iterDir: string): ShellExit | null {
  try {
    const s = fs.readFileSync(path.join(iterDir, ITER_FILES.shellExit), 'utf8').trim();
    if (s === 'timeout') return { exitCode: null, timedOut: true };
    if (s === OUTSIDE) return { exitCode: 126, timedOut: false, outside: true };
    if (!/^-?\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? { exitCode: n, timedOut: false } : null;
  } catch {
    return null;
  }
}
