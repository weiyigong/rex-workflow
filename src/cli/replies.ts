/**
 * `rex-wf replies --out <folder> <block>…`: copy what open agents already answered into text files, for
 * `rex-wf run synthesize --replies <folder>`. The tabs are only read; all are copied or nothing is written.
 */
import { parseArgs } from 'node:util';
import { type ReplyRex, captureReply, captureSize, saveReplies } from '../engine/replies.ts';
import { paneAgent } from '../engine/panes.ts';
import { RexClient } from '../engine/rexClient.ts';
import { MAX_REPLIES, plainName } from '../engine/runInputs.ts';
import { CliError } from './workflowFiles.ts';

const USAGE = 'usage: rex-wf replies --out <folder> <block>...   (rex-wf panes lists the blocks of open agents)';

export async function runReplies(args: readonly string[], io: { rex?: ReplyRex; out?: (s: string) => void } = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { out: { type: 'string' } } });
  } catch (e) {
    throw new CliError(`${(e as Error).message}\n${USAGE}`, 2);
  }
  const dir = parsed.values.out;
  const blocks = [...new Set(parsed.positionals)];
  if (!dir || !blocks.length) throw new CliError(USAGE, 2);
  if (blocks.length > MAX_REPLIES) throw new CliError(`${blocks.length} tabs: at most ${MAX_REPLIES} replies fit one synthesis`, 2);
  const rex = io.rex ?? new RexClient({ autostart: false });
  const captures = await Promise.all(blocks.map((b) => captureReply(rex, b).catch((e: Error) => Promise.reject(new CliError(`${b}: ${e.message}; nothing was copied`)))));
  let files: string[];
  try {
    files = saveReplies(dir, captures.map((capture) => ({ capture })));
  } catch (e) {
    throw new CliError(`--out: ${(e as Error).message}`);
  }
  captures.forEach((c, i) => {
    out(`${files[i]}  ${paneAgent(c.pane)} "${plainName(c.pane.label)}", ${captureSize(c.lines)}\n`);
    if (c.cut) out(`  ! may be cut off: ${c.cut}\n`);
  });
  out(`Trim the files in ${dir} to the text you want, or delete the ones to leave out. Then:\n  rex-wf preview synthesize --replies ${dir}\n  rex-wf run synthesize --replies ${dir} --input "..."\n`);
  return 0;
}
