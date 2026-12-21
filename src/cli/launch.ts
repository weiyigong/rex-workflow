/** Launching `rex-wf` in other panes or processes: the environment to pass and the launcher script. */

/**
 * Environment for a run launched elsewhere: a Rex pane does not inherit this process's environment,
 * so it must get the rex-wf settings we run with (state dir / daemon, Rex server, test knobs), and
 * PATH: the pane may start with the server's bare PATH, yet must find the same node and agent CLIs
 * the preview found.
 */
export function runEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (k.startsWith('REX_WF_') || k.startsWith('FAKE_') || k === 'REX_SERVER' || k === 'PATH')) env[k] = v;
  delete env.REX_WF_NODE;
  delete env.REX_WF_RUN;
  // bin/rex-wf runs the first `node` on PATH unless told otherwise; PATH may list an older node
  // first (init-lua --node chose a later folder's): run on the node this process runs on.
  env.REX_WF_NODE_BIN = process.execPath;
  return env;
}

/**
 * argv for a launcher pane running `<bin> <args…>`: it exits (and the pane closes, with keep_open
 * false) when the command succeeds, and on failure stays open as a login shell so the error can be
 * read. Arguments travel as positional parameters, never through the script text.
 */
export function launcherArgv(bin: string, args: readonly string[]): string[] {
  const script = '"$0" "$@"; s=$?; if [ "$s" -eq 0 ]; then exit 0; fi; echo; echo "rex-wf: run failed (exit $s). Close this pane when done."; exec "${SHELL:-/bin/zsh}" -l';
  return ['/bin/sh', '-c', script, bin, ...args];
}
