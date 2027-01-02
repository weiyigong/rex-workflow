import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONSUMED_MARKER, type DoneArgs, DoneError, runDone } from '../../src/cli/done.ts';
import { BRIDGE_LABEL, type PackItem, fitBudget, instructionBridge, selectWarm } from '../../src/engine/contextPack.ts';
import { sha256 } from '../../src/engine/fsutil.ts';
import { ITER_FILES, RunPaths } from '../../src/engine/paths.ts';
import { buildPrompt, nudgeText, type PromptParts } from '../../src/engine/prompt.ts';
import { agyAdapter, agyRowUsage, pbDecode } from '../../src/engine/providers/agy.ts';
import { claudeAdapter, parseClaudeUsage } from '../../src/engine/providers/claude.ts';
import { codexAdapter, parseCodexUsage } from '../../src/engine/providers/codex.ts';
import { sessionIdFromEnv } from '../../src/engine/providers/index.ts';
import type { LaunchContext } from '../../src/engine/providers/types.ts';
import { type AgentDefinitionInput, AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { ResultJsonSchema } from '../../src/schema/io.ts';
import { VerdictSpecSchema } from '../../src/schema/workflow.ts';

// ---------------------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------------------

const tmpDirs: string[] = [];
function mkTmp(prefix = 'rexwf-agentio-'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const GIT_ID = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function gitRepo(files: Record<string, string>, symlinks: Record<string, string> = {}): string {
  const dir = mkTmp('rexwf-git-');
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  for (const [rel, target] of Object.entries(symlinks)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, rel));
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Environment variables these tests touch; saved and restored around every test. */
const ENV_KEYS = [
  'REX_WF_STATE_DIR',
  'REX_WF_RUN_REPO',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CODEX_SANDBOX',
  'REX_WF_FAKE_AGENT',
] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// ---------------------------------------------------------------------------------------------------------
// runDone
// ---------------------------------------------------------------------------------------------------------

const RUN = 'run-abc';
const NODE = 'worker';

interface Layout {
  repo: string;
  paths: RunPaths;
  iterDir: string;
  ticket: string;
}

function layout(input: Record<string, unknown> = {}, opts: { iter?: number; node?: string; run?: string } = {}): Layout {
  const run = opts.run ?? RUN;
  const node = opts.node ?? NODE;
  const iter = opts.iter ?? 1;
  const repo = mkTmp('rexwf-repo-');
  const paths = new RunPaths(repo, run);
  const iterDir = paths.iterDir(node, iter);
  fs.mkdirSync(iterDir, { recursive: true });
  const ticket = `${run}:${node}:${iter}`;
  const full = {
    ticket,
    run_id: run,
    node_id: node,
    iter,
    generation: 7,
    provider: null,
    verdicts: { ok: {} },
    created_at: new Date().toISOString(),
    ...input,
  };
  fs.writeFileSync(path.join(iterDir, ITER_FILES.input), JSON.stringify(full, null, 2));
  process.env.REX_WF_STATE_DIR = mkTmp('rexwf-state-');
  process.env.REX_WF_RUN_REPO = repo;
  return { repo, paths, iterDir, ticket };
}

function args(ticket: string, over: Partial<DoneArgs> = {}): DoneArgs {
  return { ticket, verdicts: [], data: [], outputStdin: false, amend: false, noWake: true, ...over };
}

const noStdin = async (): Promise<string> => {
  throw new Error('stdin must not be read');
};

function writeOutput(l: Layout, body = 'did things\n\n## Handoff\nall good\n'): void {
  fs.writeFileSync(path.join(l.iterDir, ITER_FILES.output), body);
}

function readResult(l: Layout) {
  return ResultJsonSchema.parse(JSON.parse(fs.readFileSync(path.join(l.iterDir, ITER_FILES.result), 'utf8')));
}

async function expectDoneError(p: Promise<unknown>, exitCode: number, msg?: RegExp): Promise<DoneError> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(DoneError);
  const de = err as DoneError;
  expect(de.exitCode).toBe(exitCode);
  if (msg) expect(de.message).toMatch(msg);
  return de;
}

describe('runDone — happy path', () => {
  it('writes an atomic, schema-valid result.json with ticket, generation, and the implied single verdict', async () => {
    const l = layout();
    writeOutput(l);
    const msg = await runDone(args(l.ticket, { summary: 'did it' }), noStdin);
    expect(msg).toContain(`recorded ${l.ticket}`);
    expect(msg).toContain('ok');
    const r = readResult(l);
    expect(r).toMatchObject({
      ticket: l.ticket,
      generation: 7,
      status: 'ok',
      verdicts: ['ok'],
      data: {},
      summary: 'did it',
      error: null,
      session_id: null,
      brief_sha: null,
      output_path: path.join(l.iterDir, ITER_FILES.output),
    });
    expect(Number.isNaN(Date.parse(r.completed_at))).toBe(false);
    expect(r.artifacts).toContain(path.join(l.iterDir, ITER_FILES.output));
    // No temp files left behind by the atomic writer.
    expect(fs.readdirSync(l.iterDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('summary defaults to null and explicit multi-verdicts are recorded deduplicated', async () => {
    const l = layout({ verdicts: { fixed: {}, docs: {}, blocked: { exclusive: true } } });
    writeOutput(l);
    await runDone(args(l.ticket, { verdicts: ['fixed', 'docs', 'fixed'] }), noStdin);
    const r = readResult(l);
    expect(r.verdicts).toEqual(['fixed', 'docs']);
    expect(r.summary).toBeNull();
  });

  it('resolves the run by walking up from cwd when runs.json and REX_WF_RUN_REPO do not know it', async () => {
    const l = layout();
    writeOutput(l);
    delete process.env.REX_WF_RUN_REPO;
    const prev = process.cwd();
    process.chdir(l.iterDir);
    try {
      await runDone(args(l.ticket), noStdin);
    } finally {
      process.chdir(prev);
    }
    expect(readResult(l).status).toBe('ok');
  });

  it('resolves the run from the runs.json index in REX_WF_STATE_DIR', async () => {
    const l = layout();
    writeOutput(l);
    delete process.env.REX_WF_RUN_REPO;
    fs.writeFileSync(
      path.join(process.env.REX_WF_STATE_DIR!, 'runs.json'),
      JSON.stringify({ version: 1, runs: { [RUN]: { run_id: RUN, repo: l.repo, workflow: 'x', status: 'active', started_at: 'now' } } }),
    );
    await runDone(args(l.ticket), noStdin);
    expect(readResult(l).ticket).toBe(l.ticket);
  });
});

describe('runDone — rejections', () => {
  it('rejects a malformed ticket with exit 2', async () => {
    layout();
    await expectDoneError(runDone(args('not-a-ticket'), noStdin), 2, /invalid ticket/);
    await expectDoneError(runDone(args('run-abc:Worker:1'), noStdin), 2, /invalid ticket/);
    await expectDoneError(runDone(args('run-abc:worker:0'), noStdin), 2, /invalid ticket/);
  });

  it('rejects an unknown run with exit 2', async () => {
    layout();
    await expectDoneError(runDone(args('zz-no-such-run-9:worker:1'), noStdin), 2, /run "zz-no-such-run-9" not found/);
  });

  it('rejects when the iteration has no input.json', async () => {
    const l = layout();
    await expectDoneError(runDone(args(`${RUN}:${NODE}:2`), noStdin), 2, /no input\.json/);
    expect(fs.existsSync(path.join(l.paths.iterDir(NODE, 2), ITER_FILES.result))).toBe(false);
  });

  it('rejects when input.json names a different ticket', async () => {
    const l = layout({ ticket: `${RUN}:other:1` });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /ticket mismatch/);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);
  });

  it('SUPERSEDED iteration exits 3 and records nothing (even with --error)', async () => {
    const l = layout();
    writeOutput(l);
    fs.writeFileSync(path.join(l.iterDir, ITER_FILES.superseded), '');
    await expectDoneError(runDone(args(l.ticket), noStdin), 3, /SUPERSEDED/);
    await expectDoneError(runDone(args(l.ticket, { error: 'x' }), noStdin), 3);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);
  });

  it('missing output.md is rejected (exit 2) and no result is written', async () => {
    const l = layout();
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /missing output\.md/);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);
  });

  it('requires --verdict when several verdicts are allowed', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} } });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /a --verdict is required \(one of: pass, fail\)/);
  });

  it('rejects unknown verdicts, exclusive combinations, missing requires_data and requires_files', async () => {
    const l = layout({
      verdicts: {
        approve: {},
        nit: {},
        reject: { exclusive: true, requires_data: ['reason'], requires_files: ['review.md'] },
      },
      data_schema: { reason: { type: 'string' } },
    });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket, { verdicts: ['maybe'] }), noStdin), 2, /unknown verdict "maybe"/);
    const e = await expectDoneError(runDone(args(l.ticket, { verdicts: ['reject', 'nit'] }), noStdin), 2);
    expect(e.message).toMatch(/"reject" is exclusive/);
    expect(e.message).toMatch(/requires --data reason=/);
    expect(e.message).toMatch(/required file missing: review\.md/);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);

    fs.writeFileSync(path.join(l.iterDir, 'review.md'), 'r');
    await runDone(args(l.ticket, { verdicts: ['reject'], data: ['reason=too risky'] }), noStdin);
    expect(readResult(l)).toMatchObject({ verdicts: ['reject'], data: { reason: 'too risky' } });
  });

  it('checks node-level requires_files', async () => {
    const l = layout({ requires_files: ['plan.md'] });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /required file missing: plan\.md/);
  });
});

describe('runDone — --data parsing', () => {
  it('splits on the first "=" only and keeps empty values', async () => {
    const l = layout();
    writeOutput(l);
    await runDone(args(l.ticket, { data: ['a=b=c', 'empty=', 'url=http://x/?q=1'] }), noStdin);
    expect(readResult(l).data).toEqual({ a: 'b=c', empty: '', url: 'http://x/?q=1' });
  });

  it('rejects entries without a key or without "="', async () => {
    const l = layout();
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket, { data: ['novalue'] }), noStdin), 2, /--data expects KEY=VALUE \(got "novalue"\)/);
    await expectDoneError(runDone(args(l.ticket, { data: ['=v'] }), noStdin), 2, /KEY=VALUE/);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);
  });

  it('validates declared keys, enumerations and node_ref fields', async () => {
    const l = layout({
      data_schema: { target: { type: 'node_ref' }, level: { type: 'string', of: ['low', 'high'] } },
      nodes: {
        planner: { iter: 1, dir: '/d', path: '/p', diff: null, log: null, ref: null, branch: null, data: {} },
        worker: { iter: 1, dir: '/d', path: '/p', diff: null, log: null, ref: null, branch: null, data: {} },
      },
    });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket, { data: ['bogus=1'] }), noStdin), 2, /unknown data key "bogus"/);
    await expectDoneError(runDone(args(l.ticket, { data: ['level=mid'] }), noStdin), 2, /must be one of: low, high/);
    await expectDoneError(runDone(args(l.ticket, { data: ['target=nobody'] }), noStdin), 2, /must name one of: planner, worker/);
    await runDone(args(l.ticket, { data: ['target=planner', 'level=high'] }), noStdin);
    expect(readResult(l).data).toEqual({ target: 'planner', level: 'high' });
  });
});

describe('runDone — --output-stdin', () => {
  it('writes stdin to output.md (newline-terminated) and that satisfies the output requirement', async () => {
    const l = layout();
    const msg = await runDone(args(l.ticket, { outputStdin: true }), async () => 'piped body');
    expect(msg).toContain('recorded');
    expect(fs.readFileSync(path.join(l.iterDir, ITER_FILES.output), 'utf8')).toBe('piped body\n');
    expect(readResult(l).output_path).toBe(path.join(l.iterDir, ITER_FILES.output));
  });

  it('does not double the trailing newline and replaces an existing output.md', async () => {
    const l = layout();
    writeOutput(l, 'old');
    await runDone(args(l.ticket, { outputStdin: true }), async () => 'new\n');
    expect(fs.readFileSync(path.join(l.iterDir, ITER_FILES.output), 'utf8')).toBe('new\n');
  });
});

describe('runDone — --amend', () => {
  it('a second call without --amend exits 4 and leaves the first result intact', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} } });
    writeOutput(l);
    await runDone(args(l.ticket, { verdicts: ['pass'] }), noStdin);
    await expectDoneError(runDone(args(l.ticket, { verdicts: ['fail'] }), noStdin), 4, /already done.*--amend/);
    expect(readResult(l).verdicts).toEqual(['pass']);
  });

  it('--amend replaces the result before consumption', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} } });
    writeOutput(l);
    await runDone(args(l.ticket, { verdicts: ['pass'], summary: 'first' }), noStdin);
    await runDone(args(l.ticket, { verdicts: ['fail'], summary: 'second', amend: true }), noStdin);
    expect(readResult(l)).toMatchObject({ verdicts: ['fail'], summary: 'second', status: 'ok' });
  });

  it('--amend after the engine wrote result.consumed exits 4 and changes nothing', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} } });
    writeOutput(l);
    await runDone(args(l.ticket, { verdicts: ['pass'] }), noStdin);
    const before = fs.readFileSync(path.join(l.iterDir, ITER_FILES.result), 'utf8');
    fs.writeFileSync(path.join(l.iterDir, CONSUMED_MARKER), '');
    await expectDoneError(runDone(args(l.ticket, { verdicts: ['fail'], amend: true }), noStdin), 4, /consumed/);
    expect(fs.readFileSync(path.join(l.iterDir, ITER_FILES.result), 'utf8')).toBe(before);
  });

  it('--amend with no prior result behaves like a first call', async () => {
    const l = layout();
    writeOutput(l);
    await runDone(args(l.ticket, { amend: true }), noStdin);
    expect(readResult(l).status).toBe('ok');
  });

  it('a rejected --amend (validation failure) keeps the previous result', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} } });
    writeOutput(l);
    await runDone(args(l.ticket, { verdicts: ['pass'] }), noStdin);
    await expectDoneError(runDone(args(l.ticket, { verdicts: ['nope'], amend: true }), noStdin), 2);
    expect(readResult(l).verdicts).toEqual(['pass']);
  });
});

describe('runDone — --error', () => {
  it('records status error without verdict or output.md validation', async () => {
    const l = layout({ verdicts: { pass: {}, fail: {} }, requires_files: ['plan.md'] });
    const msg = await runDone(args(l.ticket, { error: 'cannot build', verdicts: ['bogus'] }), noStdin);
    expect(msg).toContain('error: cannot build');
    expect(readResult(l)).toMatchObject({ status: 'error', error: 'cannot build', verdicts: [], output_path: null });
  });

  it('an empty --error message becomes "unspecified error"', async () => {
    const l = layout();
    await runDone(args(l.ticket, { error: '' }), noStdin);
    expect(readResult(l)).toMatchObject({ status: 'error', error: 'unspecified error' });
  });

  it('skips the iter-1 brief requirement', async () => {
    const l = layout({ writes_brief: true });
    await runDone(args(l.ticket, { error: 'gave up' }), noStdin);
    expect(readResult(l)).toMatchObject({ status: 'error', brief_sha: null });
  });
});

describe('runDone — writes_brief', () => {
  it('rejects iteration 1 without a brief.md, and with a whitespace-only brief.md', async () => {
    const l = layout({ writes_brief: true });
    writeOutput(l);
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /writes_brief: write a non-empty .*brief\.md/);
    fs.writeFileSync(path.join(l.iterDir, ITER_FILES.brief), '  \n\n');
    await expectDoneError(runDone(args(l.ticket), noStdin), 2, /writes_brief/);
    expect(fs.existsSync(path.join(l.iterDir, ITER_FILES.result))).toBe(false);
  });

  it('publishes the brief to brief_publish_path with a header carrying the workspace HEAD SHA', async () => {
    const ws = gitRepo({ 'a.txt': 'a' });
    const sha = git(ws, 'rev-parse', 'HEAD');
    const l = layout({ writes_brief: true, workspace_dir: ws });
    const publish = path.join(l.paths.contextDir, 'published-brief.md');
    // brief_publish_path must be set on the input; rewrite with the computed path.
    const inputFile = path.join(l.iterDir, ITER_FILES.input);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    fs.writeFileSync(inputFile, JSON.stringify({ ...input, brief_publish_path: publish }));
    writeOutput(l);
    fs.writeFileSync(path.join(l.iterDir, ITER_FILES.brief), '- src/x.ts `foo` — invariant\n');

    await runDone(args(l.ticket), noStdin);
    const published = fs.readFileSync(publish, 'utf8');
    expect(published).toBe(`<!-- rex-wf brief: node ${NODE} iter 1 @ ${sha} -->\n- src/x.ts \`foo\` — invariant\n`);
    expect(readResult(l).brief_sha).toBe(sha);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    // The original brief.md in the iteration folder is not modified.
    expect(fs.readFileSync(path.join(l.iterDir, ITER_FILES.brief), 'utf8')).toBe('- src/x.ts `foo` — invariant\n');
  });

  it('defaults the publish path to nodes/_context/brief.md and omits the SHA when the workspace is not a git checkout', async () => {
    const notGit = mkTmp('rexwf-nogit-');
    const l = layout({ writes_brief: true, workspace_dir: notGit });
    writeOutput(l);
    fs.writeFileSync(path.join(l.iterDir, ITER_FILES.brief), 'brief body\n');
    await runDone(args(l.ticket), noStdin);
    expect(fs.readFileSync(path.join(l.paths.contextDir, 'brief.md'), 'utf8')).toBe(`<!-- rex-wf brief: node ${NODE} iter 1 -->\nbrief body\n`);
    expect(readResult(l).brief_sha).toBeNull();
  });

  it('a later iteration may skip the brief: accepted, nothing published', async () => {
    const l = layout({ writes_brief: true }, { iter: 2 });
    writeOutput(l);
    await runDone(args(l.ticket), noStdin);
    expect(readResult(l).brief_sha).toBeNull();
    expect(fs.existsSync(path.join(l.paths.contextDir, 'brief.md'))).toBe(false);
  });

  it('nodes without writes_brief never publish, even if brief.md exists', async () => {
    const l = layout();
    writeOutput(l);
    fs.writeFileSync(path.join(l.iterDir, ITER_FILES.brief), 'stray');
    await runDone(args(l.ticket), noStdin);
    expect(fs.existsSync(path.join(l.paths.contextDir, 'brief.md'))).toBe(false);
  });
});

describe('runDone — session_id capture', () => {
  it('provider codex ignores a leaked CLAUDE_CODE_SESSION_ID and uses CODEX_THREAD_ID', async () => {
    const l = layout({ provider: 'codex' });
    writeOutput(l);
    process.env.CLAUDE_CODE_SESSION_ID = 'leaked-claude';
    process.env.CODEX_THREAD_ID = 'codex-thread-1';
    await runDone(args(l.ticket), noStdin);
    expect(readResult(l).session_id).toBe('codex-thread-1');
  });

  it('provider codex with only CLAUDE_CODE_SESSION_ID set records null', async () => {
    const l = layout({ provider: 'codex' });
    writeOutput(l);
    process.env.CLAUDE_CODE_SESSION_ID = 'leaked-claude';
    await runDone(args(l.ticket), noStdin);
    expect(readResult(l).session_id).toBeNull();
  });

  it('provider claude uses CLAUDE_CODE_SESSION_ID; provider agy uses ANTIGRAVITY_CONVERSATION_ID', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'cl-1';
    process.env.CODEX_THREAD_ID = 'cx-1';
    process.env.ANTIGRAVITY_CONVERSATION_ID = 'ag-1';
    const c = layout({ provider: 'claude' });
    writeOutput(c);
    await runDone(args(c.ticket), noStdin);
    expect(readResult(c).session_id).toBe('cl-1');
    const a = layout({ provider: 'agy' });
    writeOutput(a);
    await runDone(args(a.ticket), noStdin);
    expect(readResult(a).session_id).toBe('ag-1');
  });

  it('no provider (attach/shell) records null even when session vars exist', async () => {
    const l = layout({ provider: null });
    writeOutput(l);
    process.env.CLAUDE_CODE_SESSION_ID = 'cl-1';
    process.env.CODEX_THREAD_ID = 'cx-1';
    await runDone(args(l.ticket), noStdin);
    expect(readResult(l).session_id).toBeNull();
  });
});

describe('sessionIdFromEnv', () => {
  const env = {
    CLAUDE_CODE_SESSION_ID: 'cl',
    CODEX_THREAD_ID: 'thr',
    CODEX_SESSION_ID: 'sess',
    ANTIGRAVITY_CONVERSATION_ID: 'ag',
    ANTIGRAVITY_CSRF_TOKEN: 'secret',
  };
  it('reads only the node provider’s variables', () => {
    expect(sessionIdFromEnv('claude', env)).toBe('cl');
    expect(sessionIdFromEnv('codex', env)).toBe('thr');
    expect(sessionIdFromEnv('agy', env)).toBe('ag');
  });
  it('codex falls back to CODEX_SESSION_ID; empty values are skipped', () => {
    expect(sessionIdFromEnv('codex', { CODEX_THREAD_ID: '', CODEX_SESSION_ID: 'sess', CLAUDE_CODE_SESSION_ID: 'cl' })).toBe('sess');
    expect(sessionIdFromEnv('claude', { CLAUDE_CODE_SESSION_ID: '' })).toBeNull();
  });
  it('unknown or null provider yields null and never returns other env values', () => {
    expect(sessionIdFromEnv(null, env)).toBeNull();
    expect(sessionIdFromEnv('gemini', env)).toBeNull();
    expect(sessionIdFromEnv('agy', { ANTIGRAVITY_CSRF_TOKEN: 'secret' })).toBeNull();
  });
  // BUG (suspected): `provider in ADAPTERS` also matches inherited Object.prototype keys, so an
  // input.json with provider "toString"/"constructor" (the schema accepts any string) makes
  // `rex-wf done` crash with "sessionEnvVars is not iterable" instead of recording null.
  it('provider names that collide with Object.prototype keys yield null instead of throwing', () => {
    expect(sessionIdFromEnv('toString', env)).toBeNull();
    expect(sessionIdFromEnv('constructor', env)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------
// Provider launch argv
// ---------------------------------------------------------------------------------------------------------

function agent(input: AgentDefinitionInput) {
  return AgentDefinitionSchema.parse(input);
}

function ctx(over: Partial<LaunchContext> & Pick<LaunchContext, 'agent'>): LaunchContext {
  return {
    bin: '/opt/rex-wf/bin/rex-wf',
    pointer: '[rex-wf r1:worker:1] Read /abs/prompt.md and follow it.',
    nodesDir: '/repo/.rex-wf/runs/r1/nodes',
    cwd: '/wt/r1/worker',
    sessionId: null,
    instructionsFile: null,
    ...over,
  };
}

/** Rex's built-in `claude` resume keep-list (M0-S8 / iso-server findings), plus the session flags Rex drops. */
const CLAUDE_KEEP_LIST = new Set([
  '--add-dir',
  '--agent',
  '--agents',
  '--allowedTools',
  '--append-system-prompt',
  '--system-prompt',
  '--effort',
  '--mcp-config',
  '--model',
  '--permission-mode',
  '--setting-sources',
  '--settings',
  '--strict-mcp-config',
  '--tools',
  '--disallowedTools',
  '--name',
  '--plugin-dir',
  '--resume',
  '--session-id',
  '--fork-session',
]);

function flagsOf(argv: string[]): string[] {
  return argv.filter((a) => a.startsWith('-'));
}

function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

describe('claude launchArgv', () => {
  let instr: string;
  beforeEach(() => {
    const d = mkTmp();
    instr = path.join(d, 'instructions.md');
    fs.writeFileSync(instr, 'You are a careful reviewer.\nLine two.');
  });

  const full = () =>
    agent({
      provider: 'claude',
      native: 'reviewer',
      model: 'opus',
      effort: 'high',
      mode: 'auto',
      setting_sources: 'project',
      tools: ['Bash', 'Read'],
      disallowed_tools: ['WebFetch'],
      mcp_config: ['/cfg/a.json'],
    });

  it('fresh: pointer first, session id, native instructions text, --settings additionalDirectories, --allowedTools last', () => {
    const c = ctx({ agent: full(), sessionId: 'sess-1', instructionsFile: instr, mcpDoneConfig: '/cfg/done.json' });
    const argv = claudeAdapter.launchArgv(c);
    expect(argv[0]).toBe('claude');
    expect(argv[1]).toBe(c.pointer);
    expect(valueAfter(argv, '--session-id')).toBe('sess-1');
    expect(argv).not.toContain('--resume');
    expect(argv).not.toContain('--fork-session');
    expect(valueAfter(argv, '--permission-mode')).toBe('auto');
    expect(valueAfter(argv, '--agent')).toBe('reviewer');
    expect(valueAfter(argv, '--model')).toBe('opus');
    expect(valueAfter(argv, '--effort')).toBe('high');
    expect(valueAfter(argv, '--setting-sources')).toBe('project');
    expect(valueAfter(argv, '--append-system-prompt')).toBe('You are a careful reviewer.\nLine two.');
    expect(argv).not.toContain('--append-system-prompt-file');
    expect(JSON.parse(valueAfter(argv, '--settings')!)).toEqual({ permissions: { additionalDirectories: [c.nodesDir] } });
    expect(argv).not.toContain('--add-dir');
    expect(valueAfter(argv, '--disallowedTools')).toBe('WebFetch');
    expect(valueAfter(argv, '--tools')).toBe('Bash,Read');
    // Variadic --mcp-config carries user configs plus the done server, then --allowedTools ends the argv.
    const mi = argv.indexOf('--mcp-config');
    expect(argv.slice(mi + 1, mi + 3)).toEqual(['/cfg/a.json', '/cfg/done.json']);
    expect(argv.slice(-3)).toEqual(['--allowedTools', `Bash(${c.bin} done:*)`, 'mcp__rexwf__done']);
    expect(argv.indexOf('--allowedTools')).toBeGreaterThan(mi);
  });

  it('minimal fresh launch ends with exactly --allowedTools Bash(<bin> done:*)', () => {
    const c = ctx({ agent: agent({ provider: 'claude', mode: 'manual' }) });
    const argv = claudeAdapter.launchArgv(c);
    expect(argv.slice(0, 2)).toEqual(['claude', c.pointer]);
    expect(argv.slice(-2)).toEqual(['--allowedTools', `Bash(${c.bin} done:*)`]);
    expect(argv).not.toContain('--permission-mode');
    expect(argv).not.toContain('--session-id');
    expect(argv).not.toContain('--append-system-prompt');
    expect(argv).not.toContain('--mcp-config');
    expect(argv.filter((a) => a === '--allowedTools')).toHaveLength(1);
  });

  it('every flag in every launch shape is on Rex’s claude keep-list (no --add-dir, no *-file variants)', () => {
    const shapes: LaunchContext[] = [
      ctx({ agent: full(), sessionId: 'S', instructionsFile: instr, mcpDoneConfig: '/cfg/done.json' }),
      ctx({ agent: full(), sessionId: 'S', resumeSessionId: 'R', instructionsFile: instr }),
      ctx({ agent: full(), sessionId: 'C', forkFromSessionId: 'P', instructionsFile: instr, mcpDoneConfig: '/cfg/done.json' }),
      ctx({ agent: agent({ provider: 'claude' }) }),
    ];
    for (const c of shapes) {
      const flags = flagsOf(claudeAdapter.launchArgv(c));
      for (const f of flags) expect(CLAUDE_KEEP_LIST.has(f), `flag ${f} is not on Rex's keep-list`).toBe(true);
      expect(flags).not.toContain('--add-dir');
    }
  });

  it('resume: --resume X only, no --session-id, no --append-system-prompt', () => {
    const c = ctx({ agent: full(), sessionId: 'new-id', resumeSessionId: 'old-id', instructionsFile: instr });
    const argv = claudeAdapter.launchArgv(c);
    expect(argv[1]).toBe(c.pointer);
    expect(valueAfter(argv, '--resume')).toBe('old-id');
    expect(argv).not.toContain('--session-id');
    expect(argv).not.toContain('--fork-session');
    expect(argv).not.toContain('--append-system-prompt');
    expect(argv.at(-2)).toBe('--allowedTools');
  });

  it('fork: --resume X --fork-session --session-id Y, no --append-system-prompt; fork wins over resume', () => {
    const c = ctx({ agent: full(), sessionId: 'child', forkFromSessionId: 'parent', resumeSessionId: 'ignored', instructionsFile: instr });
    const argv = claudeAdapter.launchArgv(c);
    expect(argv.slice(0, 7)).toEqual(['claude', c.pointer, '--resume', 'parent', '--fork-session', '--session-id', 'child']);
    expect(argv.filter((a) => a === '--resume')).toHaveLength(1);
    expect(argv).not.toContain('ignored');
    expect(argv).not.toContain('--append-system-prompt');
  });

  it('fork without a pre-assigned child id omits --session-id', () => {
    const argv = claudeAdapter.launchArgv(ctx({ agent: full(), forkFromSessionId: 'parent' }));
    expect(argv.slice(2, 5)).toEqual(['--resume', 'parent', '--fork-session']);
    expect(argv).not.toContain('--session-id');
  });

  it('extra_args are passed through before the variadic tail flags', () => {
    const argv = claudeAdapter.launchArgv(ctx({ agent: agent({ provider: 'claude', extra_args: ['--name', 'w1'], tools: ['Read'] }) }));
    const ni = argv.indexOf('--name');
    expect(argv[ni + 1]).toBe('w1');
    expect(ni).toBeLessThan(argv.indexOf('--tools'));
    expect(ni).toBeGreaterThan(argv.indexOf('--settings'));
  });
});

describe('codex launchArgv', () => {
  it('fresh auto: pointer right after binary, --approve-for-me, --no-daemon, --add-dir nodes last', () => {
    const c = ctx({ agent: agent({ provider: 'codex', model: 'gpt-x', native: 'fast', extra_args: ['--search'] }) });
    const argv = codexAdapter.launchArgv(c);
    expect(argv).toEqual(['codex', c.pointer, '--profile', 'fast', '--approve-for-me', '--no-daemon', '--model', 'gpt-x', '--search', '--add-dir', c.nodesDir]);
  });

  it('manual mode drops --approve-for-me but keeps --no-daemon', () => {
    const argv = codexAdapter.launchArgv(ctx({ agent: agent({ provider: 'codex', mode: 'manual' }) }));
    expect(argv).not.toContain('--approve-for-me');
    expect(argv).toContain('--no-daemon');
  });

  it('resume: codex resume <id> <pointer> …', () => {
    const c = ctx({ agent: agent({ provider: 'codex' }), resumeSessionId: 'thr-1' });
    const argv = codexAdapter.launchArgv(c);
    expect(argv.slice(0, 4)).toEqual(['codex', 'resume', 'thr-1', c.pointer]);
    expect(argv).toContain('--no-daemon');
    expect(argv).toContain('--approve-for-me');
    expect(argv.slice(-2)).toEqual(['--add-dir', c.nodesDir]);
  });

  it('fork: codex fork <id> <pointer> -C <cwd> …, fork wins over resume', () => {
    const c = ctx({ agent: agent({ provider: 'codex' }), forkFromSessionId: 'parent', resumeSessionId: 'other' });
    const argv = codexAdapter.launchArgv(c);
    expect(argv.slice(0, 6)).toEqual(['codex', 'fork', 'parent', c.pointer, '-C', c.cwd]);
    expect(argv).not.toContain('resume');
    expect(argv).not.toContain('other');
    expect(argv).toContain('--no-daemon');
  });

  it('never uses claude-only flags', () => {
    const argv = codexAdapter.launchArgv(ctx({ agent: agent({ provider: 'codex', effort: 'high' }), sessionId: 'x', instructionsFile: '/nope' }));
    for (const f of ['--allowedTools', '--settings', '--session-id', '--append-system-prompt', '--effort']) expect(argv).not.toContain(f);
  });
});

describe('agy launchArgv', () => {
  it('says what it asks Agy for, and does not promise that Agy goes along', () => {
    const says = agyAdapter.grants({ bin: 'rex-wf', nodesDir: 'N', cwd: 'C', agent: AgentDefinitionSchema.parse({ provider: 'agy', mode: 'manual' }) }).map((g) => g.says);
    expect(says).toContain('is set to trust its checkout and to allow the command rex-wf; Agy may still ask about that command, or refuse it');
    expect(says.join()).not.toMatch(/without asking/);
  });

  it('fresh auto: --settings trusts cwd and allows command(<bin>); -i pointer last', () => {
    const c = ctx({ agent: agent({ provider: 'agy', native: 'coder', model: 'gem', effort: 'high', extra_args: ['--x'] }) });
    const argv = agyAdapter.launchArgv(c);
    expect(argv.slice(0, 3)).toEqual(['agy', '--mode', 'auto']);
    expect(JSON.parse(valueAfter(argv, '--settings')!)).toEqual({ trustedWorkspaces: [c.cwd], permissions: { allow: [`command(${c.bin})`] } });
    expect(valueAfter(argv, '--agent')).toBe('coder');
    expect(valueAfter(argv, '--model')).toBe('gem');
    expect(valueAfter(argv, '--effort')).toBe('high');
    expect(argv).toContain('--x');
    expect(valueAfter(argv, '--add-dir')).toBe(c.nodesDir);
    expect(argv.slice(-2)).toEqual(['-i', c.pointer]);
    expect(argv.filter((a) => a === c.pointer)).toHaveLength(1);
  });

  it('resume: --resume <id> and no --agent (the conversation remembers it)', () => {
    const c = ctx({ agent: agent({ provider: 'agy', native: 'coder' }), resumeSessionId: 'conv-1' });
    const argv = agyAdapter.launchArgv(c);
    expect(valueAfter(argv, '--resume')).toBe('conv-1');
    expect(argv).not.toContain('--agent');
    expect(argv.slice(-2)).toEqual(['-i', c.pointer]);
  });

  it('manual mode omits --mode auto; fork is unsupported and ignored', () => {
    expect(agyAdapter.supportsFork).toBe(false);
    const argv = agyAdapter.launchArgv(ctx({ agent: agent({ provider: 'agy', mode: 'manual' }), forkFromSessionId: 'p' }));
    expect(argv).not.toContain('--mode');
    expect(argv).not.toContain('p');
    expect(argv).not.toContain('--fork-session');
  });
});

// ---------------------------------------------------------------------------------------------------------
// Usage parsers
// ---------------------------------------------------------------------------------------------------------

describe('parseClaudeUsage', () => {
  const line = (o: Record<string, unknown>) => JSON.stringify(o);
  const asst = (requestId: string | undefined, ts: string, usage: Record<string, number>, msgId = 'm') =>
    line({ type: 'assistant', requestId, timestamp: ts, message: { id: msgId, usage } });

  it('keeps the last line per requestId and sums across requests', () => {
    const text = [
      asst('req-1', '2026-01-01T00:00:01Z', { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }),
      asst('req-1', '2026-01-01T00:00:02Z', { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }),
      asst('req-2', '2026-01-01T00:00:03Z', { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 200 }),
      line({ type: 'user', message: { usage: { input_tokens: 9999 } } }),
      '{not json "usage"',
      '',
    ].join('\n');
    expect(parseClaudeUsage(text)).toEqual({ input: 13, cache_read: 300, cache_write: 5, output: 47, requests: 2 });
  });

  it('falls back to message.id when requestId is missing', () => {
    const text = [
      asst(undefined, '2026-01-01T00:00:01Z', { input_tokens: 1, output_tokens: 1 }, 'msg-a'),
      asst(undefined, '2026-01-01T00:00:02Z', { input_tokens: 1, output_tokens: 2 }, 'msg-a'),
      asst(undefined, '2026-01-01T00:00:03Z', { input_tokens: 4, output_tokens: 4 }, 'msg-b'),
    ].join('\n');
    expect(parseClaudeUsage(text)).toMatchObject({ input: 5, output: 6, requests: 2 });
  });

  it('drops lines older than sinceIso (fork history)', () => {
    const text = [
      asst('old', '2026-01-01T00:00:00Z', { input_tokens: 1000, output_tokens: 1000 }),
      asst('new', '2026-01-02T00:00:00Z', { input_tokens: 2, output_tokens: 3 }),
    ].join('\n');
    expect(parseClaudeUsage(text, '2026-01-01T12:00:00Z')).toEqual({ input: 2, cache_read: 0, cache_write: 0, output: 3, requests: 1 });
    expect(parseClaudeUsage(text, null).requests).toBe(2);
  });

  it('empty transcript sums to zero', () => {
    expect(parseClaudeUsage('')).toEqual({ input: 0, cache_read: 0, cache_write: 0, output: 0, requests: 0 });
  });
});

describe('parseCodexUsage', () => {
  it('per-request records: input excludes cached tokens, which count as cache_read', () => {
    const rec = (u: Record<string, number>) => JSON.stringify({ type: 'token_usage_record', payload: { usage: u } });
    const text = [
      rec({ input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 }),
      rec({ input_tokens: 500, output_tokens: 20, cache_write_input_tokens: 7 }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1e9 } } }, note: 'token_usage_record' }),
      'garbage token_usage_record',
    ].join('\n');
    expect(parseCodexUsage(text)).toEqual({ input: 700, cache_read: 800, cache_write: 7, output: 70 });
  });

  it('no records → zeros', () => {
    expect(parseCodexUsage('{"type":"session_meta"}\n')).toEqual({ input: 0, cache_read: 0, cache_write: 0, output: 0 });
  });
});

// Tiny protobuf encoder for hand-built agy rows.
function pbVarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}
function pbField(field: number, value: number | Uint8Array | number[]): number[] {
  if (typeof value === 'number') return [...pbVarint(field * 8), ...pbVarint(value)];
  const bytes = [...value];
  return [...pbVarint(field * 8 + 2), ...pbVarint(bytes.length), ...bytes];
}
const pb = (...fields: number[][]) => Uint8Array.from(fields.flat());

describe('pbDecode', () => {
  it('decodes varints (multi-byte and > 2^32), repeated fields and length-delimited bytes', () => {
    const buf = pb(pbField(1, 300), pbField(2, 2 ** 40 + 5), pbField(3, [0x61, 0x62]), pbField(1, 1));
    const m = pbDecode(buf);
    expect(m.get(1)).toEqual([300, 1]);
    expect(m.get(2)).toEqual([2 ** 40 + 5]);
    expect([...(m.get(3)![0] as Uint8Array)]).toEqual([0x61, 0x62]);
  });

  it('skips fixed64 and fixed32 fields', () => {
    const buf = pb([...pbVarint(4 * 8 + 1), 1, 2, 3, 4, 5, 6, 7, 8], [...pbVarint(5 * 8 + 5), 1, 2, 3, 4], pbField(6, 9));
    const m = pbDecode(buf);
    expect(m.has(4)).toBe(false);
    expect(m.has(5)).toBe(false);
    expect(m.get(6)).toEqual([9]);
  });

  it('throws on truncated varints, truncated fields and unsupported wire types', () => {
    expect(() => pbDecode(Uint8Array.from([0x08, 0x80]))).toThrow(/truncated varint/);
    expect(() => pbDecode(Uint8Array.from([0x0a, 0x05, 1, 2]))).toThrow(/truncated field/);
    expect(() => pbDecode(Uint8Array.from([0x0b]))).toThrow(/unsupported wire type 3/);
  });

  it('empty buffer decodes to an empty map', () => {
    expect(pbDecode(new Uint8Array()).size).toBe(0);
  });
});

describe('agyRowUsage', () => {
  it('reads .1.4.{2 input, 3 output, 5 cache_read}; cache_write is -1', () => {
    const usage = pb(pbField(2, 1234), pbField(3, 56), pbField(5, 70000), pbField(9, 1));
    const meta = pb(pbField(1, [0x78]), pbField(4, usage));
    const row = pb(pbField(1, meta), pbField(2, 5));
    expect(agyRowUsage(row)).toEqual({ input: 1234, cache_read: 70000, cache_write: -1, output: 56 });
  });

  it('missing counters default to 0', () => {
    const row = pb(pbField(1, pb(pbField(4, pb(pbField(2, 9))))));
    expect(agyRowUsage(row)).toEqual({ input: 9, cache_read: 0, cache_write: -1, output: 0 });
  });

  it('falls back to .1.17.2 when .1.4 is absent', () => {
    const usage = pb(pbField(2, 11), pbField(3, 22), pbField(5, 33));
    const row = pb(pbField(1, pb(pbField(17, pb(pbField(2, usage))))));
    expect(agyRowUsage(row)).toEqual({ input: 11, cache_read: 33, cache_write: -1, output: 22 });
  });

  it('returns null for rows without usage or with garbage bytes', () => {
    expect(agyRowUsage(pb(pbField(2, 5)))).toBeNull();
    expect(agyRowUsage(pb(pbField(1, pb(pbField(3, 1)))))).toBeNull();
    expect(agyRowUsage(Uint8Array.from([0xff, 0xff, 0xff]))).toBeNull();
    expect(agyRowUsage(pb(pbField(1, 7)))).toBeNull(); // field 1 is a varint, not a message
  });
});

// ---------------------------------------------------------------------------------------------------------
// Context Pack
// ---------------------------------------------------------------------------------------------------------

const CLAUDE_NATIVE = claudeAdapter.nativeInstructionFiles;
const CODEX_NATIVE = codexAdapter.nativeInstructionFiles;
const AGY_NATIVE = agyAdapter.nativeInstructionFiles;

describe('instructionBridge', () => {
  it('bridges only files the provider does not load natively, with the bridge label', async () => {
    const repo = gitRepo({ 'CLAUDE.md': 'claude rules', 'AGENTS.md': 'agents rules', 'GEMINI.md': 'gemini rules' });
    const forClaude = await instructionBridge(repo, CLAUDE_NATIVE);
    expect(forClaude!.files).toEqual(['GEMINI.md']);
    expect(forClaude!.text).toContain(`> ${BRIDGE_LABEL}`);
    expect(forClaude!.text).toContain('### GEMINI.md\n\ngemini rules');
    expect(forClaude!.text).not.toContain('claude rules');
    expect(forClaude!.text).not.toContain('agents rules');

    const forCodex = await instructionBridge(repo, CODEX_NATIVE);
    expect(forCodex!.files).toEqual(['CLAUDE.md', 'GEMINI.md']);
    expect(forCodex!.text).not.toContain('agents rules');

    const forAgy = await instructionBridge(repo, AGY_NATIVE);
    expect(forAgy!.files).toEqual(['CLAUDE.md']);
  });

  it('returns null when every instruction file is native (or none exist)', async () => {
    expect(await instructionBridge(gitRepo({ 'AGENTS.md': 'a', 'README.md': 'r' }), CODEX_NATIVE)).toBeNull();
    expect(await instructionBridge(gitRepo({ 'README.md': 'r' }), CLAUDE_NATIVE)).toBeNull();
  });

  it('ignores untracked instruction files', async () => {
    const repo = gitRepo({ 'README.md': 'r' });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'untracked rules');
    expect(await instructionBridge(repo, CODEX_NATIVE)).toBeNull();
  });

  it('skips a symlinked instruction file pointing at a native one', async () => {
    const repo = gitRepo({ 'AGENTS.md': 'shared rules' }, { 'CLAUDE.md': 'AGENTS.md' });
    expect(fs.lstatSync(path.join(repo, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(await instructionBridge(repo, CODEX_NATIVE)).toBeNull();
  });

  it('dedupes a symlink pointing at an already-bridged file', async () => {
    const repo = gitRepo({ 'CLAUDE.md': 'one copy only' }, { 'GEMINI.md': 'CLAUDE.md' });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b!.files).toEqual(['CLAUDE.md']);
    expect(b!.text.split('one copy only')).toHaveLength(2);
  });

  it('drops a pure @AGENTS.md import shim', async () => {
    const repo = gitRepo({ 'AGENTS.md': 'agents rules', 'CLAUDE.md': '@AGENTS.md\n' });
    expect(await instructionBridge(repo, CODEX_NATIVE)).toBeNull();
    const repo2 = gitRepo({ 'AGENTS.md': 'agents rules', 'GEMINI.md': '@AGENTS.md\n' });
    expect(await instructionBridge(repo2, CLAUDE_NATIVE)).toBeNull();
  });

  it('strips native imports but keeps the rest of a mixed file (and non-native imports)', async () => {
    const repo = gitRepo({ 'AGENTS.md': 'a', 'CLAUDE.md': '@AGENTS.md\n@docs/STYLE.md\nUse tabs.\n' });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b!.files).toEqual(['CLAUDE.md']);
    expect(b!.text).toContain('Use tabs.');
    expect(b!.text).toContain('@docs/STYLE.md');
    expect(b!.text).not.toContain('@AGENTS.md');
  });

  it('lists nested instruction files by path only', async () => {
    const repo = gitRepo({ 'pkg/api/CLAUDE.md': 'SECRET NESTED BODY', 'web/AGENTS.md': 'x', 'src/main.ts': '' });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b).not.toBeNull();
    expect(b!.files).toEqual([]);
    expect(b!.text).toContain('Nested instruction files');
    expect(b!.text).toContain('- `pkg/api/CLAUDE.md`');
    expect(b!.text).toContain('- `web/AGENTS.md`');
    expect(b!.text).not.toContain('SECRET NESTED BODY');
    expect(b!.text).not.toContain('src/main.ts');
  });

  it('bridges .claude/CLAUDE.md for non-claude providers and does not list it as nested', async () => {
    const repo = gitRepo({ '.claude/CLAUDE.md': 'dot claude rules' });
    const b = await instructionBridge(repo, CODEX_NATIVE);
    expect(b!.files).toEqual(['.claude/CLAUDE.md']);
    expect(b!.text).not.toContain('Nested instruction files');
    expect(await instructionBridge(repo, CLAUDE_NATIVE)).toBeNull();
  });
});

function item(name: PackItem['name'], bytes: number, fullPath: string | null, truncatable = name === 'repo_map' || name === 'arrivals'): PackItem {
  const text = `## ${name}\n\n` + 'x'.repeat(Math.max(0, bytes - name.length - 5));
  return { name, text, truncatable, fullPath, hash: sha256(text) };
}
const packSize = (xs: PackItem[]) => xs.reduce((n, i) => n + Buffer.byteLength(i.text) + 2, 0);

describe('fitBudget', () => {
  it('returns copies unchanged when within budget', () => {
    const items = [item('instruction_bridge', 500, '/r/CLAUDE.md'), item('repo_map', 500, '/ctx/repo-map.md')];
    const out = fitBudget(items, 10_000);
    expect(out.map((i) => i.text)).toEqual(items.map((i) => i.text));
    expect(out[0]).not.toBe(items[0]);
  });

  it('truncates repo_map before arrivals, with a pointer to the full text', () => {
    const items = [
      item('instruction_bridge', 1000, '/r/CLAUDE.md', false),
      item('repo_map', 8000, '/ctx/repo-map.md'),
      item('brief', 1000, '/ctx/brief.md', false),
      item('arrivals', 2000, null),
    ];
    const budget = 9000;
    const out = fitBudget(items, budget);
    expect(packSize(out)).toBeLessThanOrEqual(budget);
    const byName = Object.fromEntries(out.map((i) => [i.name, i]));
    expect(byName.repo_map!.text).toMatch(/… \(truncated; full text: \/ctx\/repo-map\.md\)$/);
    expect(byName.arrivals!.text).toBe(items[3]!.text);
    expect(byName.instruction_bridge!.text).toBe(items[0]!.text);
    expect(byName.brief!.text).toBe(items[2]!.text);
    // Input not mutated.
    expect(items[1]!.text).not.toContain('truncated');
  });

  it('truncates arrivals once repo_map is exhausted, still never cutting brief/bridge', () => {
    const items = [
      item('instruction_bridge', 1000, '/r/CLAUDE.md', false),
      item('repo_map', 1000, '/ctx/repo-map.md'),
      item('brief', 1000, '/ctx/brief.md', false),
      item('arrivals', 5000, null),
    ];
    const out = fitBudget(items, 4000);
    expect(packSize(out)).toBeLessThanOrEqual(4000);
    const byName = Object.fromEntries(out.map((i) => [i.name, i]));
    expect(byName.repo_map!.text.length).toBeLessThan(200);
    expect(byName.arrivals!.text).toMatch(/… \(truncated\)$/);
    expect(byName.instruction_bridge!.text).toBe(items[0]!.text);
    expect(byName.brief!.text).toBe(items[2]!.text);
  });

  it('when brief/bridge alone overflow, replaces them with path pointers instead of cutting', () => {
    const items = [item('instruction_bridge', 6000, '/r/GEMINI.md', false), item('brief', 6000, '/ctx/brief.md', false), item('arrivals', 500, null)];
    const out = fitBudget(items, 4000);
    const byName = Object.fromEntries(out.map((i) => [i.name, i]));
    expect(byName.brief!.text).toBe('## Brief\n\nToo large to inline — read `/ctx/brief.md` first.');
    expect(byName.instruction_bridge!.text).toBe('## Project instructions (bridged)\n\nToo large to inline — read `/r/GEMINI.md` first.');
    // Never-cut items are never partially truncated.
    expect(byName.brief!.text).not.toContain('(truncated');
    expect(byName.instruction_bridge!.text).not.toContain('(truncated');
  });

  // BUG (suspected): the truncation margin is a fixed 120 bytes, but the appended marker is
  // "\n… (truncated; full text: <fullPath>)", which exceeds 120 bytes for realistic absolute paths
  // (e.g. a macOS tmp/worktree path). repo_map then ends up slightly over budget although it had plenty
  // left to give, and the never-cut items get replaced by pointers needlessly.
  it('a long repo_map fullPath does not push brief/bridge out of the prompt when repo_map has room to shrink', () => {
    // A realistic RunPaths.contextDir/repo-map.md (109 chars).
    const longPath = '/Users/someone/Projects/my-company-monorepo/.rex-wf/runs/fix-login-timeout-2026-12/nodes/_context/repo-map.md';
    const items = [item('instruction_bridge', 1000, '/r/GEMINI.md', false), item('repo_map', 20_000, longPath), item('brief', 1000, '/ctx/brief.md', false)];
    const budget = 10_000;
    const out = fitBudget(items, budget);
    const byName = Object.fromEntries(out.map((i) => [i.name, i]));
    expect(byName.brief!.text).toBe(items[2]!.text);
    expect(byName.instruction_bridge!.text).toBe(items[0]!.text);
    expect(packSize(out)).toBeLessThanOrEqual(budget);
  });

  it('keeps multi-byte text valid when cutting mid-character', () => {
    const text = '## repo_map\n\n' + 'é'.repeat(4000);
    const items: PackItem[] = [{ name: 'repo_map', text, truncatable: true, fullPath: '/m', hash: sha256(text) }];
    const out = fitBudget(items, 1001);
    expect(out[0]!.text).not.toContain('\uFFFD');
    expect(packSize(out)).toBeLessThanOrEqual(1001);
  });
});

describe('selectWarm', () => {
  const items = (): PackItem[] => [
    item('instruction_bridge', 100, '/r/CLAUDE.md', false),
    item('repo_map', 100, '/m'),
    item('brief', 100, '/b', false),
    item('arrivals', 100, null),
  ];

  it('new session (or none recorded) gets everything and resets seen', () => {
    const its = items();
    const { send, next } = selectWarm(its, { session_id: null, seen: {} }, 's1');
    expect(send.map((i) => i.name)).toEqual(['instruction_bridge', 'repo_map', 'brief', 'arrivals']);
    expect(next).toEqual({ session_id: 's1', seen: Object.fromEntries(its.map((i) => [i.name, i.hash])) });
  });

  it('same session: only new or changed items, plus arrivals always', () => {
    const its = items();
    const prev = selectWarm(its, { session_id: null, seen: {} }, 's1').next;
    const same = selectWarm(its, prev, 's1');
    expect(same.send.map((i) => i.name)).toEqual(['arrivals']);

    const changedBrief = { ...its[2]!, text: '## Brief\n\nv2', hash: sha256('v2') };
    const withNew = [its[0]!, its[1]!, changedBrief, its[3]!];
    const r = selectWarm(withNew, prev, 's1');
    expect(r.send.map((i) => i.name)).toEqual(['brief', 'arrivals']);
    expect(r.next.seen.brief).toBe(changedBrief.hash);
    expect(r.next.seen.repo_map).toBe(its[1]!.hash);
  });

  it('same session: an item never seen before is sent', () => {
    const its = items();
    const prev = { session_id: 's1', seen: { instruction_bridge: its[0]!.hash, arrivals: 'old' } };
    expect(selectWarm(its, prev, 's1').send.map((i) => i.name)).toEqual(['repo_map', 'brief', 'arrivals']);
  });

  it('a changed session id sends the full pack and drops stale seen entries', () => {
    const its = items();
    const prev = { session_id: 's1', seen: { instruction_bridge: its[0]!.hash, repo_map: its[1]!.hash, gone: 'x' } };
    const r = selectWarm(its, prev, 's2');
    expect(r.send).toHaveLength(4);
    expect(r.next.session_id).toBe('s2');
    expect(r.next.seen).not.toHaveProperty('gone');
  });

  it('an unknown (null) current session is never treated as warm', () => {
    const its = items();
    const r = selectWarm(its, { session_id: null, seen: Object.fromEntries(its.map((i) => [i.name, i.hash])) }, null);
    expect(r.send).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------------------------------------
// buildPrompt
// ---------------------------------------------------------------------------------------------------------

function parts(over: Partial<PromptParts> = {}): PromptParts {
  return {
    ticket: 'r1:worker:1',
    bin: '/opt/rex-wf/bin/rex-wf',
    iterDir: '/repo/.rex-wf/runs/r1/nodes/worker/iter-1',
    cwd: '/wt/r1/worker',
    workspaceKind: 'worktree',
    pack: [],
    role: null,
    task: '  Implement the thing.  \n',
    verdicts: { ok: VerdictSpecSchema.parse({}) },
    dataSchema: {},
    requiresFiles: [],
    writesBrief: false,
    firstIteration: true,
    notes: false,
    notesPath: '/repo/.rex-wf/runs/r1/nodes/worker/notes.md',
    originalPrompt: null,
    ...over,
  };
}

describe('buildPrompt', () => {
  it('single-verdict form omits --verdict', () => {
    const p = buildPrompt(parts());
    expect(p.startsWith('# rex-wf task r1:worker:1\n')).toBe(true);
    expect(p).toContain('## Task\n\nImplement the thing.\n');
    expect(p).toContain('/opt/rex-wf/bin/rex-wf done r1:worker:1 --summary "<one line>"');
    expect(p).not.toContain('--verdict');
    expect(p).not.toContain('Allowed verdicts');
    expect(p).toContain('/opt/rex-wf/bin/rex-wf done r1:worker:1 --error "<reason>"');
    expect(p).toContain('--output-stdin');
    expect(p).toContain('`/repo/.rex-wf/runs/r1/nodes/worker/iter-1` — write `output.md`');
    expect(p).not.toContain('brief.md');
  });

  it('multi-verdict form lists verdicts with exclusive / requires_data / requires_files notes', () => {
    const p = buildPrompt(
      parts({
        verdicts: {
          approve: VerdictSpecSchema.parse({}),
          reject: VerdictSpecSchema.parse({ exclusive: true, requires_data: ['reason', 'owner'], requires_files: ['review.md'] }),
        },
        dataSchema: { reason: { type: 'string' }, owner: { type: 'node_ref', of: ['planner', 'worker'] }, level: { type: 'string', of: ['lo', 'hi'] }, who: { type: 'node_ref' } },
      }),
    );
    expect(p).toContain('done r1:worker:1 --verdict <VERDICT> --summary "<one line>"');
    expect(p).toContain('Allowed verdicts:');
    expect(p).toContain('- `approve` (may be combined with other non-exclusive verdicts (repeat --verdict))');
    expect(p).toContain('- `reject` (exclusive — cannot be combined; requires --data reason=... --data owner=...; requires files review.md in your output folder)');
    expect(p).toContain('- `--data reason=<text>`');
    expect(p).toContain('- `--data owner=<planner|worker>`');
    expect(p).toContain('- `--data level=<lo|hi>`');
    expect(p).toContain('- `--data who=<node id>`');
  });

  it('an attached agent hands its output to `done`, which writes the files for it', () => {
    const one = buildPrompt(parts({ attached: true, cwd: null, workspaceKind: null }));
    expect(one).toContain("done r1:worker:1 --summary \"<one line>\" --output-stdin <<'REX_WF_OUTPUT'\n<your complete output>\nREX_WF_OUTPUT\n```");
    expect(one).toContain('which writes `output.md` to `/repo/.rex-wf/runs/r1/nodes/worker/iter-1` for you');
    expect(one).not.toContain('write `output.md` there');
    const two = buildPrompt(parts({ attached: true, verdicts: { agree: VerdictSpecSchema.parse({}), reply: VerdictSpecSchema.parse({}) } }));
    expect(two).toContain("--verdict <VERDICT> --summary \"<one line>\" --output-stdin <<'REX_WF_OUTPUT'");
    expect(two).toContain('Allowed verdicts:');
    expect(nudgeText('r1:worker:1', 'rex-wf', true)).toContain('--output-stdin');
    expect(nudgeText('r1:worker:1', 'rex-wf')).toContain('write output.md');
  });

  it('includes brief instructions when writes_brief: required on the first iteration, optional later', () => {
    const first = buildPrompt(parts({ writesBrief: true }));
    expect(first).toContain('Also write `/repo/.rex-wf/runs/r1/nodes/worker/iter-1/brief.md` (required)');
    const later = buildPrompt(parts({ writesBrief: true, firstIteration: false, iterDir: '/n/worker/iter-2' }));
    expect(later).toContain('Also write `/n/worker/iter-2/brief.md` (optional update)');
  });

  it('orders pack sections before role and task, and adds the original-context reminder on re-entry', () => {
    const p = buildPrompt(
      parts({
        pack: ['## Project instructions (bridged)\n\nB', '## Arrivals\n\nA'],
        role: 'You are the worker.',
        firstIteration: false,
        originalPrompt: '/n/worker/iter-1/prompt.md',
      }),
    );
    const iBridge = p.indexOf('## Project instructions (bridged)');
    const iArr = p.indexOf('## Arrivals');
    const iRemind = p.indexOf('Your original context is in `/n/worker/iter-1/prompt.md`');
    const iRole = p.indexOf('## Role\n\nYou are the worker.');
    const iTask = p.indexOf('## Task');
    const iFinish = p.indexOf('## Finish protocol (rex-wf)');
    expect([iBridge, iArr, iRemind, iRole, iTask, iFinish].every((i) => i >= 0)).toBe(true);
    expect(iBridge < iArr && iArr < iRemind && iRemind < iRole && iRole < iTask && iTask < iFinish).toBe(true);
    // No reminder on the first iteration.
    expect(buildPrompt(parts({ originalPrompt: '/x/prompt.md' }))).not.toContain('Your original context');
  });

  it('mentions scratch workspaces as disposable, notes and required files; omits checkout line for attach (cwd null)', () => {
    const p = buildPrompt(parts({ workspaceKind: 'scratch', notes: true, requiresFiles: ['plan.md'] }));
    expect(p).toContain('Your working checkout (scratch): `/wt/r1/worker` — disposable');
    expect(p).toContain('persistent scratchpad in `/repo/.rex-wf/runs/r1/nodes/worker/notes.md`');
    expect(p).toContain('Required file: `/repo/.rex-wf/runs/r1/nodes/worker/iter-1/plan.md`');
    expect(buildPrompt(parts({ cwd: null }))).not.toContain('Your working checkout');
  });
});
