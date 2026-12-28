/** A floating Rex pane over the pane that it is opened from, for files and logs to read. */
import type { BlockSpec, RexClient } from '../engine/rexClient.ts';

/**
 * Throws when no pane can be opened: the caller then shows the text itself. `spec`: asked for once Rex has said where the
 * pane goes, because what is to be shown may be another file by then. If it throws, there is no pane.
 */
export async function openFloatingPane(rex: Pick<RexClient, 'sessionOf' | 'listBlocks' | 'newFloating'>, from: string, spec: () => BlockSpec): Promise<void> {
  const session = await rex.sessionOf(from);
  const win = session && (await rex.listBlocks(session)).find((b) => b.block_id === from)?.window_id;
  if (!win) throw new Error('the tab it was opened from is gone');
  await rex.newFloating(session, win, spec());
}
