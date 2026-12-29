/** Names and versions that the plugin, the engine and `doctor` must agree on. */

/** The only Rex API revision whose undocumented plugin protocol this was tested with (Rex 1.1.0-preview.4). */
export const TESTED_API_REVISION = 69;

/** `rex.plugin{ name = … }`, and what `server.plugin_restart` takes. */
export const PLUGIN_NAME = 'rex-wf';
/** Reported to Rex. Raise it with every change of the plugin, so that `doctor` can tell when Rex still runs an old one. */
export const PLUGIN_VERSION = '0.3.1';

export const CREATOR = 'com.rexwf';
export const NEEDS_YOU = 'needs_you';
export const MONITOR = 'monitor';
export const HOME = 'home';
export const CANVAS = 'canvas';
/** Why the plugin does not make a canvas for a daemon that is not its own. The engine looks for these words in what Rex passes on. */
export const OTHER_STATE = 'the plugin uses another rex-wf state folder';
export const flavorName = (flavor: string): string => `${CREATOR}.${flavor}`;

/** `rex config reload` keeps the old code of a `command` plugin running; this does not. */
export const RESTART_COMMAND = `rex api call server.plugin_restart '{"name":"${PLUGIN_NAME}"}'`;
