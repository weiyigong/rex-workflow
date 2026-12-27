/**
 * Reads `$WF_RESULT_FILE`, which a command wrote and which may therefore be anything: a link that leads
 * out, a pipe, a file without end. Never throws and never waits. What is in it is judged by `parseShellResult`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type ShellResult, parseShellResult } from '../schema/io.ts';
import { type ShellNode, shellVerdicts } from '../schema/workflow.ts';
import { ITER_FILES } from './paths.ts';

/** Far more than a verdict and some values take: larger things belong in files of their own. */
export const MAX_SHELL_RESULT_BYTES = 256 * 1024;

/** Where `rel` of `dir` really is, or null when links lead out of `dir`. Throws when nothing is there. */
function inside(dir: string, rel: string): string | null {
  const real = fs.realpathSync(path.join(dir, rel));
  return real.startsWith(fs.realpathSync(dir) + path.sep) ? real : null;
}

function fileInside(dir: string, rel: string): boolean {
  try {
    const real = inside(dir, rel);
    return !!real && fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

/** The text of the file, or what is wrong with it. */
function readText(iterDir: string): { text: string } | { problem: string } {
  let fd: number | null = null;
  try {
    const real = inside(iterDir, ITER_FILES.shellResult);
    if (!real) return { problem: 'is a link that leads out of the folder of this step' };
    // Without O_NONBLOCK, opening a pipe that nobody writes to would stop the daemon.
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return { problem: 'is not a regular file' };
    // One byte more than allowed: its size may still change, so what was read decides.
    const buf = Buffer.alloc(MAX_SHELL_RESULT_BYTES + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = fs.readSync(fd, buf, n, buf.length - n, null);
    if (n > MAX_SHELL_RESULT_BYTES) return { problem: `is larger than ${MAX_SHELL_RESULT_BYTES / 1024} KiB` };
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)) };
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOENT') return { problem: 'was not written' };
    return { problem: code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'is not UTF-8 text' : `cannot be read (${code ?? (e as Error).message})` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The result of a command that ended with exit 0. `nodeIds`: the steps that a `node_ref` without `of` may name. */
export function readShellResult(node: ShellNode, iterDir: string, nodeIds: readonly string[]): ShellResult {
  const r = readText(iterDir);
  if ('problem' in r) return { ok: false, problems: [r.problem] };
  return parseShellResult({ verdicts: shellVerdicts(node), data_schema: node.data_schema }, r.text, (rel) => fileInside(iterDir, rel), nodeIds);
}
