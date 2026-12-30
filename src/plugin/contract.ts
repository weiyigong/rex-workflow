/** Names and versions that the plugin, the engine and `doctor` must agree on. */

/** The only Rex API revision whose undocumented plugin protocol this was tested with (Rex 1.1.0-preview.4). */
export const TESTED_API_REVISION = 69;

/** `rex.plugin{ name = … }`, and what `server.plugin_restart` takes. */
export const PLUGIN_NAME = 'rex-wf';
/** Reported to Rex. Raise it with every change of the plugin, so that `doctor` can tell when Rex still runs an old one. */
export const PLUGIN_VERSION = '0.3.2';

/**
 * The oldest plugin that this daemon can talk to: its feed says protocol 5. Raise it when `PROTOCOL_VERSION` is raised.
 * Rex goes on running the plugin that it started, whatever is installed since, until that is restarted.
 */
export const MIN_COMPATIBLE_PLUGIN_VERSION = '0.3.2';

/** Whether a running plugin of `version` can show the runs of this daemon: not older than that one, and of the same minor version. */
export function speaksWithPlugin(version: string | null | undefined): boolean {
  const parts = (v: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const min = parts(MIN_COMPATIBLE_PLUGIN_VERSION)!;
  const is = parts(version ?? '');
  return !!is && is[0] === min[0] && is[1] === min[1] && is[2]! >= min[2]!;
}

/** Why it cannot. */
export const otherProtocol = (version: string | null | undefined): string =>
  `the running plugin ${version ? `is version ${version}` : 'does not say its version'}, and this rex-wf needs ${MIN_COMPATIBLE_PLUGIN_VERSION}, or a later one of ${MIN_COMPATIBLE_PLUGIN_VERSION.replace(/\.\d+$/, '')}`;

export const CREATOR = 'com.rexwf';
export const NEEDS_YOU = 'needs_you';
export const MONITOR = 'monitor';
export const HOME = 'home';
export const CANVAS = 'canvas';
/** Why the plugin does not make a canvas for a daemon that is not its own. The engine looks for these words in what Rex passes on. */
export const OTHER_STATE = 'the plugin uses another rex-wf state folder';
export const flavorName = (flavor: string): string => `${CREATOR}.${flavor}`;

/** `rex config reload` keeps the old code of a `command` plugin running; this does not. The arguments of `rex`. */
export const RESTART_ARGS = ['api', 'call', 'server.plugin_restart', JSON.stringify({ name: PLUGIN_NAME })];
export const RESTART_COMMAND = `rex api call server.plugin_restart '{"name":"${PLUGIN_NAME}"}'`;
