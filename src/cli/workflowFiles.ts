/**
 * CLI helpers shared by `src/cli/index.ts` and the Home screen. index.ts runs main() on import, so
 * anything a test (or another module) needs lives here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type AgentDefinition, AgentDefinitionSchema } from '../schema/agents.ts';
import { RUN_ID_RE } from '../schema/io.ts';
import { shownValue } from '../schema/redact.ts';
import { validateWorkflow } from '../schema/validate.ts';
import { readJson } from '../engine/fsutil.ts';
import { FORK_PROVIDERS, adapterFor } from '../engine/providers/index.ts';
import type { RunIndexEntry } from '../engine/runsIndex.ts';

export class CliError extends Error {
  readonly code: number;
  constructor(msg: string, code = 1) {
    super(msg);
    this.code = code;
  }
}

/** A workflow name that maps to `.rex-wf/workflows/<name>.json` (what `canvas --edit` creates). */
export const WORKFLOW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** `KEY=VALUE` flags; the last one of a key counts, unless it is said `once`. Without a prototype: every key is only what was given. */
export function kv(list: string[] | undefined, what: string, { once = false } = {}): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const item of list ?? []) {
    const i = item.indexOf('=');
    if (i <= 0) throw new CliError(`${what} must be KEY=VALUE (got "${item}")`, 2);
    const [k, v] = [item.slice(0, i), item.slice(i + 1)];
    if (once && k in out && out[k] !== v) throw new CliError(`${what} ${shownValue(k)} is given twice, with different values: use one of them`, 2);
    out[k] = v;
  }
  return out;
}

/** What every object has: no step of a template has such a name. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

/** `ROLE=VALUE` flags. */
export function roleFlags(list: string[] | undefined, what: string, o: { once?: boolean } = {}): Record<string, string> {
  const out = kv(list, what, o);
  const bad = Object.keys(out).find((role) => RESERVED.has(role));
  if (bad) throw new CliError(`${what} ${bad}: "${bad}" cannot be the name of a role`, 2);
  return out;
}

export function loadRepoAgents(repo: string): Record<string, AgentDefinition> {
  const dir = path.join(repo, '.rex-wf', 'agents');
  const out: Record<string, AgentDefinition> = {};
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    const parsed = AgentDefinitionSchema.safeParse(readJson(path.join(dir, f)));
    if (!parsed.success) throw new CliError(`.rex-wf/agents/${f}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    out[f.slice(0, -5)] = parsed.data;
  }
  return out;
}

export function resolveWorkflowFile(repo: string, arg: string): string {
  const candidates = [arg, path.join(repo, '.rex-wf', 'workflows', arg), path.join(repo, '.rex-wf', 'workflows', `${arg}.json`)];
  for (const c of candidates) if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
  throw new CliError(`workflow "${arg}" not found (tried ${candidates.join(', ')})`);
}

/** `native: false`: do not ask the agent programs which native agents they have (that can start them). */
export function validateFile(repo: string, file: string, o: { native?: boolean } = {}) {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(`${file}: ${(e as Error).message}`);
  }
  const cache = new Map<string, string[] | null>();
  return validateWorkflow(raw, {
    repoAgents: loadRepoAgents(repo),
    forkProviders: FORK_PROVIDERS,
    nativeAgentExists: o.native === false ? () => true : (provider, name) => {
      if (!cache.has(provider)) cache.set(provider, adapterFor(provider).nativeAgents(repo));
      const list = cache.get(provider);
      return list === null || list === undefined ? true : list.includes(name);
    },
  });
}

export function newRunId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'run';
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  const id = `${slug}-${stamp}-${rand}`.replace(/^-/, 'r');
  return RUN_ID_RE.test(id) ? id : `run-${stamp}-${rand}`;
}

/** Active runs of `repo` (all active runs when outside a repo), as `pickRun` sees them. */
export function activeRuns(index: Record<string, RunIndexEntry>, repo: string | null): RunIndexEntry[] {
  return Object.values(index).filter((e) => e.status === 'active' && (!repo || e.repo === repo));
}

export type CanvasTarget =
  /** `--run`, a positional id or REX_WF_RUN: resolve it with pickRun (which reports an unknown id). */
  | { kind: 'explicit'; id: string }
  | { kind: 'run'; runId: string; repo: string }
  | { kind: 'home' }
  | { kind: 'error'; message: string };

/**
 * What `rex-wf canvas` opens. An explicit run always wins (the run's own canvas pane sets
 * REX_WF_RUN, so Home never takes it over). Otherwise exactly one active run opens its canvas; with
 * none or several, an interactive terminal gets Home and anything else keeps the old errors.
 */
export function decideCanvasTarget(o: { explicit?: string; envRun?: string; interactive: boolean; active: RunIndexEntry[] }): CanvasTarget {
  const id = o.explicit || o.envRun;
  if (id) return { kind: 'explicit', id };
  if (o.active.length === 1) return { kind: 'run', runId: o.active[0]!.run_id, repo: o.active[0]!.repo };
  if (o.interactive) return { kind: 'home' };
  if (!o.active.length) return { kind: 'error', message: 'no active run here (pass --run <id>)' };
  return { kind: 'error', message: `several active runs (pass --run): ${o.active.map((e) => e.run_id).join(', ')}` };
}

/** `rex-wf` with no arguments: Home in a terminal, else the usage text (scripts and pipes never block). */
export function decideNoArgs(interactive: boolean): 'home' | 'usage' {
  return interactive ? 'home' : 'usage';
}
