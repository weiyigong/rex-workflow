/**
 * Run by itself (`node swapped.ts <repo> <run id>`), because what it looks for would block a whole process: whatever a
 * step puts in the place of a file that the engine reads back, the engine neither waits for it nor takes what is outside
 * the run for something of the run. Prints what the engine made of each, as JSON.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildPack, loadSeen } from '../../../src/engine/contextPack.ts';
import { diffProblem, loadReview } from '../../../src/engine/gateReview.ts';
import { RunHost } from '../../../src/engine/reconciler.ts';
import { formatArrivals } from '../../../src/engine/render.ts';
import type { RexClient } from '../../../src/engine/rexClient.ts';
import { realDir } from '../../../src/engine/runFiles.ts';
import { LogTail } from '../../../src/engine/shellLog.ts';
import { readShellExit, readShellPid, recordTimeout, shellToken, startShell, voidShell } from '../../../src/engine/shellRunner.ts';
import { FakePanes, finish } from './agents.ts';

const [repo, runId] = process.argv.slice(2) as [string, string];
const outside = path.join(path.dirname(repo), 'outside');
const host = RunHost.open(repo, runId, { rex: new FakePanes() as unknown as RexClient, procs: { snapshot: async () => new Map(), openFiles: async () => [] } });
const engine = host as unknown as { consumeResult(def: unknown, iter: number): Promise<boolean>; emit(e: object): void; kick(): Promise<void> };
engine.kick = async () => {};
const { core, paths } = host;
const root = realDir(paths.runDir);
const dir = paths.iterDir('work', 1);
const at = (name: string) => path.join(dir, name);
const sha = 'a'.repeat(40);
const SENTINEL = 'FROM-OUTSIDE';

const TRAPS: Record<string, (f: string) => void> = {
  link: (f) => fs.symlinkSync(outside, f),
  fifo: (f) => void execFileSync('mkfifo', [f]),
  endless: (f) => fs.symlinkSync('/dev/zero', f),
  loop: (f) => fs.symlinkSync(path.basename(f), f),
  folder: (f) => void fs.mkdirSync(f),
};
const said: Record<string, unknown> = {};
/** `text` is what is outside, for the one that reads it to like it. */
async function each(what: string, file: string, text: string, look: () => unknown, traps = Object.keys(TRAPS)): Promise<void> {
  const own = fs.existsSync(file) ? fs.readFileSync(file) : null;
  for (const t of traps) {
    fs.rmSync(file, { recursive: true, force: true });
    fs.writeFileSync(outside, text);
    TRAPS[t]!(file);
    said[`${what}: ${t}`] = await look();
    if (fs.readFileSync(outside, 'utf8') !== text) said[`${what}: ${t}: written`] = true;
  }
  fs.rmSync(file, { recursive: true, force: true });
  if (own) fs.writeFileSync(file, own);
}
const clear = () => {
  const holds = [...core.state.holds.values()].map((h) => h.detail);
  for (const id of [...core.state.holds.keys()]) engine.emit({ t: 'hold_cleared', id, action: 'clear' });
  return holds;
};

finish(host, 'work', 1, { summary: SENTINEL });
const good = fs.readFileSync(at('result.json'), 'utf8');
await each('result', at('result.json'), good, async () => {
  await engine.consumeResult(core.def('work'), 1);
  return [core.node('work').phase, ...clear()];
});
const diff = { status: 'ok', base_sha: sha, head_sha: sha, file: paths.integrationDiff, sha256: 'b'.repeat(64), size: SENTINEL.length, empty: false } as const;
await each('review', at('.gate-review.json'), JSON.stringify({ sha, base_sha: sha, revision: 1, diff }), () => loadReview(dir, root, paths.integrationDiff));
await each('commit', at('.gate-sha'), `${sha}\n`, () => loadReview(dir, root, paths.integrationDiff));
await each('diff', paths.integrationDiff, SENTINEL, () => diffProblem(diff, root));
await each('exit', at('shell.exit'), '0\n', () => readShellExit(dir));
await each('pid', at('shell.pid'), `4242 ${shellToken(dir)}\n`, () => [readShellPid(dir), voidShell(dir)]);
await each('log', at('shell.log'), SENTINEL, () => {
  const tail = new LogTail(at('shell.log'), { root: () => root });
  tail.poll();
  fs.rmSync(at('shell.exit'), { force: true });
  return [tail.lines, tail.refused !== null, recordTimeout(dir, 5)];
});
await each('new log', at('shell.log'), SENTINEL, async () => {
  const { exitCode } = await startShell({ cmd: 'echo mine', cwd: repo, env: process.env as Record<string, string>, iterDir: dir, timeoutSec: 10 }).done;
  return [exitCode, fs.readFileSync(at('shell.log'), 'utf8')];
});
const context = path.join(paths.runDir, 'context');
fs.mkdirSync(context, { recursive: true });
await each('brief', path.join(context, 'brief.md'), SENTINEL, async () => (await buildPack({ items: ['brief'], checkout: repo, contextDir: context, briefPath: path.join(context, 'brief.md') } as never)).length);
await each('seen', path.join(context, 'seen.json'), JSON.stringify({ session_id: SENTINEL, seen: { brief: SENTINEL } }), () => loadSeen(path.join(context, 'seen.json')));

// It did finish; what is in its place now is not what it said then.
finish(host, 'work', 1, { summary: 'what it said' });
await engine.consumeResult(core.def('work'), 1);
await each('handed over', at('result.json'), good, () => formatArrivals(core, paths, [{ edge: 'e', from: 'work', iter: 1, port: 'done', verdicts: ['done'] }] as never));

host.dispose();
process.stdout.write(JSON.stringify(said));
process.exit(0);
