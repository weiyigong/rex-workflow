/**
 * What `rex-wf run` does when a run did not start, and what it says when one did. Kept out of the CLI entry point (which runs `main` on import) so it
 * can be unit-tested.
 */
import { releaseLock, tryLock } from '../engine/fsutil.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { daemonPidFile } from '../engine/paths.ts';
import { type NotifyPrefs, hasGates, launchAlertLines, readNotifyPrefs } from '../engine/notify.ts';
import { pluginCapability } from '../engine/presentationHost.ts';
import { stopRunOffline } from '../engine/reconciler.ts';
import { type RexClient, TERMINAL } from '../engine/rexClient.ts';
import { CANVAS, NEEDS_YOU, RESTART_ARGS, flavorName } from '../plugin/contract.ts';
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

type Launched = Pick<RunSnapshot, 'rex_session' | 'canvas_block' | 'nodes'>;
type LaunchRex = Pick<RexClient, 'listBlocks' | 'serverStatus' | 'offers' | 'shellCommand'>;

/** For how long a launch that has worked waits for what else there is to say of it. */
export const NOTES_MS = 2500;

/**
 * What to say of a run that has just opened: that nothing alerts the user of it, or why it is not in a Canvas block
 * although this Rex has the plugin. The run has started, whatever Rex says or does not say now: this never throws,
 * and has nothing to say where it cannot tell, or not in time.
 */
export async function launchNotes(rex: LaunchRex, run: Launched, o: { prefs?: NotifyPrefs; platform?: string } = {}): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string[]>((resolve) => (timer = setTimeout(resolve, NOTES_MS, [])));
  return Promise.race([notesOf(rex, run, o), late]).catch(() => []).finally(() => clearTimeout(timer));
}

async function notesOf(rex: LaunchRex, run: Launched, { prefs, platform }: { prefs?: NotifyPrefs; platform?: string }): Promise<string[]> {
  if (!run.rex_session || !run.canvas_block) return [];
  const flavor = (await rex.listBlocks(run.rex_session)).find((b) => b.block_id === run.canvas_block)?.flavor;
  if (flavor === flavorName(CANVAS)) return launchAlertLines(prefs ?? readNotifyPrefs(), rex.shellCommand(['block', 'new', flavorName(NEEDS_YOU)]), hasGates(run), platform);
  if (flavor !== TERMINAL) return [];
  const said = await fallbackReason(rex);
  return said ? [`opened in a terminal, not as a Canvas block: ${said}`] : [];
}

/** Why there is no Canvas block, and what helps against just that. Null: nobody asked for one here, or Rex does not say. */
async function fallbackReason(rex: LaunchRex): Promise<string | null> {
  const doctor = 'rex-wf doctor says more';
  const restart = rex.shellCommand(RESTART_ARGS);
  const can = pluginCapability(await rex.serverStatus());
  if (can.ok) {
    const offered = await rex.offers(flavorName(CANVAS)).catch(() => true);
    return offered ? `the plugin runs, but did not make one; ${doctor}` : `Rex does not offer ${flavorName(CANVAS)}; ${doctor}. To try again: ${restart}`;
  }
  const why = plainText(can.why);
  switch (can.cause) {
    case 'unknown':
    case 'unregistered':
      return null;
    case 'revision':
      return `${why}; ${doctor}`; // the plugin started again meets the same Rex
    case 'foreign':
      return `${why}. Set the REX_WF_STATE_DIR that it has: ${doctor}`; // and here the same folder
    case 'down':
      return `${why}. Once that is repaired, start the plugin again: ${restart}`;
    case 'outdated':
      return `${why}. Restart the plugin: ${restart}`;
  }
}
