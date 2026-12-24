/**
 * `rex-wf replies --out <folder> <block>…`: copy what open agents already answered into text files, for
 * `rex-wf run synthesize --replies <folder>`: the latest answer of each, or with --all everything the tab
 * holds. The tabs are only read; all are copied or nothing is written.
 */
import { parseArgs } from 'node:util';
import { NOT_FOUND, NO_ANSWER, type ReplyRex, answerLines, captureReply, captureSize, saveReplies } from '../engine/replies.ts';
import { paneAgent } from '../engine/panes.ts';
import { RexClient } from '../engine/rexClient.ts';
import { MAX_REPLIES, plainName, size } from '../engine/runInputs.ts';
import { CliError } from './workflowFiles.ts';

const USAGE = 'usage: rex-wf replies --out <folder> [--all] <block>...   (rex-wf panes --any-host lists the blocks of open agents)';

export async function runReplies(args: readonly string[], io: { rex?: ReplyRex; out?: (s: string) => void } = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { out: { type: 'string' }, all: { type: 'boolean' } } });
  } catch (e) {
    throw new CliError(`${(e as Error).message}\n${USAGE}`, 2);
  }
  const dir = parsed.values.out;
  const blocks = [...new Set(parsed.positionals)];
  if (!dir || !blocks.length) throw new CliError(USAGE, 2);
  if (blocks.length > MAX_REPLIES) throw new CliError(`${blocks.length} tabs: at most ${MAX_REPLIES} replies fit one synthesis`, 2);
  const rex = io.rex ?? new RexClient({ autostart: false });
  const captures = await Promise.all(blocks.map((b) => captureReply(rex, b).catch((e: Error) => Promise.reject(new CliError(`${b}: ${e.message}; nothing was copied`)))));
  const kept = captures.map((c) => (parsed.values.all ? c.lines : answerLines(c)));
  const none = kept.findIndex((k) => !k.length);
  if (none >= 0) throw new CliError(`${blocks[none]}: "${plainName(captures[none]!.pane.label)}" ${NO_ANSWER} (--all copies everything it holds); nothing was copied`);
  let files: string[];
  try {
    files = saveReplies(dir, captures.map((capture, i) => ({ capture, text: kept[i]!.join('\n') })));
  } catch (e) {
    throw new CliError(`--out: ${(e as Error).message}`);
  }
  captures.forEach((c, i) => {
    out(`${files[i]}  ${paneAgent(c.pane)} "${plainName(c.pane.label)}", ${kept[i]!.length < c.lines.length ? `kept ${kept[i]!.length} of ` : ''}${captureSize(c.lines).replace(/, .*/, '')}, ${size(Buffer.byteLength(kept[i]!.join('\n')))}\n`);
    if (!parsed.values.all && !c.answer.found) out(`  ! ${NOT_FOUND}\n`);
    if (c.cut) out(`  ! may be cut off: ${c.cut}\n`);
  });
  out(`Trim the files in ${dir} to the text you want, or delete the ones to leave out${kept.some((k, i) => k.length < captures[i]!.lines.length) ? '; --all copies everything a tab holds' : ''}. Then:\n  rex-wf preview synthesize --replies ${dir}\n  rex-wf run synthesize --replies ${dir} --input "..."\n`);
  return 0;
}
