/**
 * The same-host rule of attached panes: what rex-wf types into one names files of this machine
 * (`prompt.md`), and `rex split --host` can put a pane of another machine into a session here.
 */
import type { LocalHost, RexClient } from './rexClient.ts';

/** A fake Rex without `localHost` counts as one that reports no hosts. */
export type HostRex = Partial<Pick<RexClient, 'localHost' | 'sessionOf' | 'listBlocks'>>;

/** `other`: certainly another host. `unknown`: could not be told right now, so ask again before typing. */
export type HostCheck = { kind: 'same' } | { kind: 'other' | 'unknown'; why: string };

export async function localHostOf(rex: HostRex): Promise<LocalHost> {
  return rex.localHost ? rex.localHost() : { kind: 'legacy' };
}

export function compareHost(local: LocalHost, blockHost: string | undefined): HostCheck {
  if (local.kind === 'legacy') return { kind: 'same' };
  if (local.kind === 'unavailable') return { kind: 'unknown', why: `cannot tell which host it runs on: ${local.error}` };
  if (!blockHost) return { kind: 'unknown', why: 'cannot tell which host it runs on: Rex did not say' };
  if (blockHost === local.host_id) return { kind: 'same' };
  return { kind: 'other', why: `runs on another host (${blockHost}, not this one, ${local.host_id}): a task is a file on this host, which an agent there cannot read` };
}

/** Whether `block` runs on the host of the Rex server. Never throws. */
export async function checkHost(rex: HostRex, block: string): Promise<HostCheck> {
  try {
    const local = await localHostOf(rex);
    if (local.kind !== 'known') return compareHost(local, undefined);
    const session = await rex.sessionOf?.(block);
    const blocks = session ? await rex.listBlocks?.(session) : undefined;
    return compareHost(local, blocks?.find((b) => b.block_id === block)?.host_id);
  } catch (e) {
    return compareHost({ kind: 'unavailable', error: (e as Error).message.split('\n')[0]! }, undefined);
  }
}
