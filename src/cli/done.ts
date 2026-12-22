import fs from 'node:fs';
import path from 'node:path';
import { headSha } from '../engine/git.ts';
import { exists, nowIso, readJson, writeFileAtomic, writeJsonAtomic } from '../engine/fsutil.ts';
import { connectDaemon } from '../engine/ipcClient.ts';
import { ITER_FILES } from '../engine/paths.ts';
import { sessionIdFromEnv } from '../engine/providers/index.ts';
import { findRunRepo, runPathsOf } from '../engine/runsIndex.ts';
import { type InputJson, InputJsonSchema, type ResultJson, checkDoneRequest, effectiveVerdicts, parseTicket } from '../schema/io.ts';

export interface DoneArgs {
  ticket: string;
  verdicts: string[];
  data: string[];
  summary?: string;
  outputStdin: boolean;
  error?: string;
  amend: boolean;
  noWake?: boolean;
}

export class DoneError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Marker the engine writes once it has consumed a result (after which `--amend` is refused). */
export const CONSUMED_MARKER = 'result.consumed';

/**
 * `rex-wf done <ticket>` — offline validation against input.json, atomic result.json, then wake
 * (autostarting) the daemon. Everything that can be checked without the daemon is checked here,
 * so an agent gets immediate, actionable errors in its own pane.
 */
export async function runDone(a: DoneArgs, stdin: () => Promise<string>): Promise<string> {
  try {
    return await record(a, stdin);
  } catch (e) {
    // An attached agent's own sandbox (codex's default) may only write below its folder, which outside Git never holds the run.
    const { code, path: file } = e as NodeJS.ErrnoException;
    if (!file || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EROFS')) throw e;
    throw new DoneError(`nothing was recorded: this agent may not write to ${path.dirname(file)} (${code}). If you run in a sandbox, run the same command again outside it (ask the user to approve that). Do not write the files elsewhere.`);
  }
}

async function record(a: DoneArgs, stdin: () => Promise<string>): Promise<string> {
  const t = parseTicket(a.ticket);
  if (!t) throw new DoneError(`invalid ticket "${a.ticket}" (expected <run>:<node>:<iter>)`);
  const repo = findRunRepo(t.runId);
  if (!repo) throw new DoneError(`run "${t.runId}" not found (no runs.json entry and no .rex-wf/runs/${t.runId} above ${process.cwd()})`);
  const paths = runPathsOf(repo, t.runId);
  const iterDir = paths.iterDir(t.nodeId, t.iter);
  if (exists(path.join(iterDir, ITER_FILES.superseded))) {
    throw new DoneError(`ticket ${a.ticket} was SUPERSEDED by a newer iteration; stop working on it. Your result was not recorded.`, 3);
  }
  const rawInput = readJson(path.join(iterDir, ITER_FILES.input));
  if (!rawInput) throw new DoneError(`no input.json for ${a.ticket} at ${iterDir}`);
  const input: InputJson = InputJsonSchema.parse(rawInput);
  if (input.ticket !== a.ticket) throw new DoneError(`input.json ticket mismatch (${input.ticket})`);

  const resultFile = path.join(iterDir, ITER_FILES.result);
  if (exists(resultFile)) {
    if (!a.amend) throw new DoneError(`${a.ticket} is already done. Use --amend to replace the result before the engine consumes it.`, 4);
    if (exists(path.join(iterDir, CONSUMED_MARKER))) throw new DoneError(`${a.ticket} was already consumed by the engine; --amend is no longer possible.`, 4);
  }

  if (a.outputStdin) {
    const text = await stdin();
    writeFileAtomic(path.join(iterDir, ITER_FILES.output), text.endsWith('\n') ? text : text + '\n');
  }

  const data: Record<string, string> = {};
  for (const kv of a.data) {
    const eq = kv.indexOf('=');
    if (eq <= 0) throw new DoneError(`--data expects KEY=VALUE (got "${kv}")`);
    data[kv.slice(0, eq)] = kv.slice(eq + 1);
  }

  const isError = a.error !== undefined;
  const verdicts = isError ? [] : effectiveVerdicts(input, a.verdicts);
  if (!isError) {
    const nodeIds = Object.keys(input.nodes);
    const problems = checkDoneRequest(input, { verdicts, data }, (rel) => exists(path.join(iterDir, rel)), nodeIds.length ? nodeIds : [t.nodeId]);
    if (!exists(path.join(iterDir, ITER_FILES.output)) && !a.outputStdin) problems.push(`missing ${ITER_FILES.output} in ${iterDir} (write it, or pipe it with --output-stdin)`);
    if (problems.length) throw new DoneError(`rex-wf done rejected:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }

  // Brief: required non-empty on the first iteration; SHA-stamped and published (SPEC §2.3 writes_brief).
  let briefSha: string | null = null;
  if (input.writes_brief && !isError) {
    const brief = path.join(iterDir, ITER_FILES.brief);
    const has = exists(brief) && fs.readFileSync(brief, 'utf8').trim().length > 0;
    if (!has && t.iter === 1) throw new DoneError(`writes_brief: write a non-empty ${brief} before calling done`);
    if (has) {
      briefSha = input.workspace_dir ? await headSha(input.workspace_dir).catch(() => null) : null;
      const body = fs.readFileSync(brief, 'utf8');
      const header = `<!-- rex-wf brief: node ${t.nodeId} iter ${t.iter}${briefSha ? ` @ ${briefSha}` : ''} -->\n`;
      writeFileAtomic(input.brief_publish_path ?? paths.contextDir + '/brief.md', header + body);
    }
  }

  const outputPath = path.join(iterDir, ITER_FILES.output);
  const result: ResultJson = {
    ticket: a.ticket,
    generation: input.generation,
    status: isError ? 'error' : 'ok',
    verdicts,
    data,
    summary: a.summary ?? null,
    error: isError ? a.error || 'unspecified error' : null,
    session_id: sessionIdFromEnv(input.provider, process.env),
    brief_sha: briefSha,
    output_path: exists(outputPath) ? outputPath : null,
    artifacts: fs.readdirSync(iterDir).filter((f) => !f.startsWith('.')).map((f) => path.join(iterDir, f)),
    completed_at: nowIso(),
  };
  writeJsonAtomic(resultFile, result);

  // result.json is the commit point; the daemon also finds it by watching the nodes dir. Waking (and
  // autostarting) the daemon is skipped inside the codex sandbox: Unix sockets are blocked there and a
  // daemon started from it would inherit the sandbox (M0-6).
  if (!a.noWake && !process.env.CODEX_SANDBOX) {
    try {
      const c = await connectDaemon();
      await c.call('wake', { run_id: t.runId, reason: `done ${a.ticket}` });
      c.close();
    } catch (e) {
      return `recorded ${a.ticket} (${isError ? 'error' : verdicts.join(',')}); daemon not reachable (${(e as Error).message}); it will pick this up from disk. You are finished with this task; wait for further instructions.`;
    }
  }
  return `recorded ${a.ticket} → ${isError ? `error: ${result.error}` : verdicts.join(', ')}. You are finished with this task; wait for further instructions.`;
}
