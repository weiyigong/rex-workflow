/** `rex-wf plugin`: the rex-wf blocks for Rex 1.1. Rex starts it, from `rex.plugin{ command = … }`. */
import { binPath } from '../engine/ipcClient.ts';
import { BlockPresentationHost } from '../engine/presentationHost.ts';
import { RexClient } from '../engine/rexClient.ts';
import { CANVAS_OPTIONS, CanvasBlock, type CanvasDeps } from './canvasBlock.ts';
import { CANVAS, CREATOR, HOME, MONITOR, NEEDS_YOU, PLUGIN_VERSION } from './contract.ts';
import { DaemonFeed } from './daemonFeed.ts';
import { cardDecider } from './decider.ts';
import type { DiscoveryOptions } from './discovery.ts';
import { scrubEnv } from './env.ts';
import { HomeBlock } from './home.ts';
import { ACTIONS, DEFAULT_KEYS } from './keymap.ts';
import { MonitorBlock } from './monitor.ts';
import { Navigator } from './navigator.ts';
import { NeedsYouBlock } from './needsYou.ts';
import { PluginConnection, type PluginDef, pipeIO, pluginPipes } from './rexProtocol.ts';
import type { BlockDeps } from './stepList.ts';

export function pluginDef(deps: BlockDeps & CanvasDeps & { discovery?: DiscoveryOptions }): PluginDef {
  return {
    version: PLUGIN_VERSION,
    creator: CREATOR,
    title: 'rex-wf',
    description: 'Shows rex-wf runs, goes to their panes, and opens the card on which you decide.',
    flavors: [
      {
        name: NEEDS_YOU,
        title: 'Workflow: Needs You',
        description: 'Decisions, blocked or quiet agents, and holds in all rex-wf runs.',
        create: (ctx, _options, saved) => new NeedsYouBlock(ctx, deps, saved),
      },
      {
        name: MONITOR,
        title: 'Workflow: Monitor',
        description: 'The steps under way in one rex-wf run, or in all of them.',
        options_schema: { type: 'object', properties: { run: { type: 'string', description: 'The run to show. Left out: all active runs.' } }, additionalProperties: false },
        create: (ctx, options, saved) => new MonitorBlock(ctx, deps, options, saved),
      },
      {
        name: HOME,
        title: 'Workflow: Home',
        description: 'What needs you, active runs, saved workflows, new ones, and recent runs.',
        options_schema: { type: 'object', properties: { repo: { type: 'string', description: 'The repository whose active runs, workflows, new ones and recent runs to show. Left out: all runs, and the workflows of the repositories used last. What needs you is always of all repositories.' } }, additionalProperties: false },
        create: (ctx, options, saved) => new HomeBlock(ctx, deps, options, saved),
      },
      {
        name: CANVAS,
        title: 'Workflow: Canvas',
        description: 'One rex-wf run as a graph or a list, with its steps, files and decisions.',
        options_schema: CANVAS_OPTIONS,
        create: (ctx, options, saved) => new CanvasBlock(ctx, deps, options, saved),
      },
    ],
    events: {
      selection_changed: { type: 'object', properties: { key: { type: 'string', description: 'The key of the item, as list returns it.' } }, required: ['key'], additionalProperties: false },
      opened: { type: 'object', properties: { status: { type: 'string', description: 'focused, manual, stale or failed. Of a canvas also shown, refused or merged (something else was asked for meanwhile).' }, message: { type: 'string' } }, required: ['status', 'message'], additionalProperties: false },
    },
    methods: Object.fromEntries(Object.entries(ACTIONS).map(([name, { hint: _, ...method }]) => [name, method])),
    keys: DEFAULT_KEYS,
  };
}

export interface PluginOptions {
  /** Put in front of PATH, which a Rex server may have bare. */
  dirs?: string;
  /** The Rex server and the rex-wf state folder to use, whatever the environment says. */
  server?: string;
  stateDir?: string;
}

/**
 * The plugin's own environment: little of what Rex gave it, and what the command line says. The latter is
 * set here and not passed around, because the canvases that the plugin opens have to get it as well.
 */
export function prepareEnv(o: PluginOptions, env: NodeJS.ProcessEnv = process.env): void {
  scrubEnv(env);
  if (o.dirs) env.PATH = [o.dirs, env.PATH].filter(Boolean).join(':');
  if (o.server) env.REX_SERVER = env.REX_WF_REX_SERVER = o.server;
  if (o.stateDir) env.REX_WF_STATE_DIR = o.stateDir;
}

/** False when Rex did not start this process. */
export function runPlugin(o: PluginOptions = {}): boolean {
  const pipes = pluginPipes();
  if (!pipes) return false;
  prepareEnv(o);
  const io = pipeIO(pipes);
  // The server that runs the plugin is the one its blocks are in.
  const rex = new RexClient({ server: process.env.REX_SERVER ?? process.env.REX_WF_REX_SERVER ?? null, autostart: false });
  const feed = new DaemonFeed();
  // A run opens in a canvas block of this plugin, or in a terminal where that fails.
  const host = new BlockPresentationHost({ rex, navigate: (p) => feed.focus(p), log: io.log });
  const path = process.env.PATH;
  const navigator = new Navigator(rex, host, { bin: binPath(), ...(path ? { path } : {}) });
  new PluginConnection(pluginDef({ feed, navigator, submit: cardDecider({ live: () => feed.link === 'live' }), canvas: { rex, log: io.log } }), io);
  return true;
}
