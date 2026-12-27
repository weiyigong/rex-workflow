/**
 * Rex starts a plugin with the server's environment, which can hold the secrets of whoever started it.
 * The plugin needs little of it, so it keeps only the names below. A list of what to drop would always
 * miss some.
 */
const KEEP = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'TMPDIR', 'TZ',
  // Which Rex, and which rex-wf daemon. Not REX_BLOCK and the like: the plugin is in no pane.
  'REX_SERVER', 'REX_CONFIG', 'REX_BIN_DIR', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER', 'REX_WF_STATE_DIR', 'REX_WF_NODE_BIN',
  // A canvas that the plugin opens gets these (see canvasLayout); the fake agent is the hook of the e2e tests.
  'REX_WF_REDUCE_MOTION', 'REX_WF_PIXELS', 'REX_WF_FAKE_AGENT',
]);
const KEEP_LIKE = /^(LC_[A-Z]+|XDG_[A-Z]+_(HOME|DIR|DIRS))$/;

/** Deletes everything else from `env` itself, so that no child gets it either. Returns the names. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const gone = Object.keys(env).filter((k) => !KEEP.has(k) && !KEEP_LIKE.test(k));
  for (const k of gone) delete env[k];
  return gone;
}
