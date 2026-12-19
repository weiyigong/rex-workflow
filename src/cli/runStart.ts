/**
 * Failure path of `rex-wf run`, kept out of the CLI entry point (which runs `main` on import) so it
 * can be unit-tested.
 */
import { releaseLock, tryLock } from '../engine/fsutil.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { daemonPidFile } from '../engine/paths.ts';
import { stopRunOffline } from '../engine/reconciler.ts';

/**
 * A run that was created but failed to start is stopped, never left registered as active: a daemon
 * would otherwise start it later on its own, after the user was told it failed (and re-running the
 * command would start a second run). Through the daemon when one answers (it may hold the run's
 * host); directly on disk only while holding the daemon lock, i.e. when no daemon is alive (one that
 * did not answer may still be running the run from memory) and none can start meanwhile.
 * Returns the line to show the user.
 */
export async function abandonRun(repo: string, runId: string, connect: () => Promise<IpcClient> = () => connectDaemon({ autostart: false })): Promise<string> {
  const stopped = `run ${runId} was stopped; fix the problem and run the workflow again`;
  const manual = (why: string) => `run ${runId} could not be stopped (${why}) and may still start on its own; cancel it with: rex-wf stop --run ${runId}`;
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
    if (lock === null) return `run ${runId}: could not confirm the run was stopped (a daemon is running but did not answer): run rex-wf stop --run ${runId}`;
    // No daemon, and none can start while we hold its lock: nobody holds the run, so its log can be ended here.
    try {
      await stopRunOffline(repo, runId);
      return stopped;
    } catch (e) {
      return manual((e as Error).message);
    } finally {
      releaseLock(daemonPidFile(), lock);
    }
  }
  try {
    await c.call('stop', { run_id: runId }, 30_000);
    return stopped;
  } catch (e) {
    return manual((e as Error).message);
  } finally {
    c.close();
  }
}
