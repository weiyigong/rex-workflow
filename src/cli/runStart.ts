/**
 * What `rex-wf run` does when a run did not start, and what it says when one did. Kept out of the CLI entry point (which runs `main` on import) so it
 * can be unit-tested.
 */
import { releaseLock, tryLock } from '../engine/fsutil.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { daemonPidFile } from '../engine/paths.ts';
import { type NotifyPrefs, launchAlertLines, readNotifyPrefs } from '../engine/notify.ts';
import { pluginCapability } from '../engine/presentationHost.ts';
import { stopRunOffline } from '../engine/reconciler.ts';
import type { RexClient } from '../engine/rexClient.ts';
import { CANVAS, NEEDS_YOU, PLUGIN_NAME, RESTART_COMMAND, TESTED_API_REVISION, flavorName } from '../plugin/contract.ts';
import { type RunSnapshot, targetOf } from '../schema/ipc.ts';
import { plainText } from './checks.ts';

/**
 * A run that was created but failed to start is stopped, never left registered as active: a daemon
 * would otherwise start it later on its own, after the user was told it failed (and re-running the
 * command would start a second run). Through the daemon when one answers (it may hold the run's
 * host); directly on disk only while holding the daemon lock, i.e. when no daemon is alive (one that
 * did not answer may still be running the run from memory) and none can start meanwhile.
 * `startedAt`: of the very run that was created (`CreatedRun`): another one may have got its id by now, and is left alone.
 * Returns the line to show the user.
 */
export async function abandonRun(repo: string, runId: string, startedAt: string, connect: () => Promise<IpcClient> = () => connectDaemon({ autostart: false })): Promise<string> {
  const stopped = `run ${runId} was stopped; fix the problem and run the workflow again`;
  const manual = (why: string) => `run ${runId} could not be stopped (${why}) and may still start on its own; cancel it with: rex-wf stop --run ${runId} --started-at ${startedAt}`;
  let c: IpcClient | null = null;
  try {
    c = await connect();
  } catch {
    let lock: number | null;
    try {
      lock = tryLock(daemonPidFile());
    } catch (e) {
      return manual((e as Error).message);
    }
    if (lock === null) return `run ${runId}: could not confirm the run was stopped (a daemon is running but did not answer): run rex-wf stop --run ${runId} --started-at ${startedAt}`;
    // No daemon, and none can start while we hold its lock: nobody holds the run, so its log can be ended here.
    try {
      await stopRunOffline(repo, runId, startedAt);
      return stopped;
    } catch (e) {
      return manual((e as Error).message);
    } finally {
      releaseLock(daemonPidFile(), lock);
    }
  }
  try {
    await c.call('stop', targetOf({ run_id: runId, repo, started_at: startedAt }), 30_000);
    return stopped;
  } catch (e) {
    return manual((e as Error).message);
  } finally {
    c.close();
  }
}

type Launched = Pick<RunSnapshot, 'rex_session' | 'canvas_block'>;

/** The canvas that a run has just opened with; undefined: it has none, or Rex does not say. */
async function canvasOf(rex: Pick<RexClient, 'listBlocks'>, run: Launched) {
  if (!run.rex_session || !run.canvas_block) return undefined;
  return (await rex.listBlocks(run.rex_session).catch(() => [])).find((b) => b.block_id === run.canvas_block);
}

/** What to say of a run that has just opened as a Canvas block, where that leaves the user without any alert. Rex is only asked if so. */
export async function silentLaunch(rex: Pick<RexClient, 'listBlocks'>, run: Launched, hasGates: boolean, prefs: NotifyPrefs = readNotifyPrefs(), platform: string = process.platform): Promise<string[]> {
  const lines = launchAlertLines(prefs, `rex block new ${flavorName(NEEDS_YOU)}`, hasGates, platform);
  return lines.length && (await canvasOf(rex, run))?.flavor === flavorName(CANVAS) ? lines : [];
}

/** Why a run opened in a terminal although this Rex has the plugin. Null: it did not, or nobody asked for the plugin here. */
export async function fallbackNote(rex: Pick<RexClient, 'listBlocks' | 'serverStatus' | 'offers'>, run: Launched): Promise<string | null> {
  const canvas = await canvasOf(rex, run);
  if (!canvas || canvas.flavor === flavorName(CANVAS)) return null;
  const status = await rex.serverStatus().catch(() => null);
  if (!status?.plugins?.some((p) => p.name === PLUGIN_NAME)) return null;
  const note = (why: string) => `opened in a terminal, not as a Canvas block: ${why}`;
  const restart = `. Restart the plugin: ${RESTART_COMMAND}`;
  const can = pluginCapability(status);
  if (!can.ok) {
    const why = plainText(can.why);
    if (why.includes(RESTART_COMMAND)) return note(why);
    // A restart of the plugin does not make another Rex of this one.
    return note(`${why}${(status.api_revision ?? 0) === TESTED_API_REVISION ? restart : ''}`);
  }
  if (!(await rex.offers(flavorName(CANVAS)).catch(() => true))) return note(`Rex does not offer ${flavorName(CANVAS)}${restart}`);
  return note('the plugin runs, but did not make one. More: rex-wf doctor');
}
