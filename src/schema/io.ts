import { z } from 'zod';
import { DataFieldSchema, VerdictSpecSchema } from './workflow.ts';

/** Run ids appear in branch names (`wf/<run>/<node>`), refs and tickets, so they are kept conservative. */
export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{2,40}$/;
export const TICKET_RE = /^([a-z0-9][a-z0-9-]{2,40}):([a-z][a-z0-9_]{0,31}):([1-9][0-9]*)$/;

export interface Ticket {
  runId: string;
  nodeId: string;
  iter: number;
}

export function formatTicket(t: Ticket): string {
  return `${t.runId}:${t.nodeId}:${t.iter}`;
}

export function parseTicket(s: string): Ticket | null {
  const m = TICKET_RE.exec(s.trim());
  if (!m) return null;
  return { runId: m[1]!, nodeId: m[2]!, iter: Number(m[3]) };
}

export const NodeRefInfoSchema = z.object({
  iter: z.number().int().positive(),
  dir: z.string(),
  path: z.string(),
  diff: z.string().nullable(),
  log: z.string().nullable(),
  ref: z.string().nullable(),
  branch: z.string().nullable(),
  data: z.record(z.string(), z.string()),
});
export type NodeRefInfo = z.infer<typeof NodeRefInfoSchema>;

/** `iter-<n>/input.json`: the engine-written invocation contract (SPEC §2.6). */
export const InputJsonSchema = z.object({
  ticket: z.string().regex(TICKET_RE),
  run_id: z.string(),
  node_id: z.string(),
  iter: z.number().int().positive(),
  generation: z.number().int().nonnegative(),
  provider: z.string().nullable().default(null),
  verdicts: z.record(z.string(), VerdictSpecSchema),
  data_schema: z.record(z.string(), DataFieldSchema).default({}),
  requires_files: z.array(z.string()).default([]),
  writes_brief: z.boolean().default(false),
  /** Path of the published brief (`nodes/_context/brief.md`), set when writes_brief. */
  brief_publish_path: z.string().nullable().default(null),
  /** Workspace checkout the agent works in (for brief SHA stamping), or null. */
  workspace_dir: z.string().nullable().default(null),
  nodes: z.record(z.string(), NodeRefInfoSchema).default({}),
  created_at: z.string(),
});
export type InputJson = z.infer<typeof InputJsonSchema>;

/** `iter-<n>/result.json`: atomic completion record written by `rex-wf done` (SPEC §2.6). */
export const ResultJsonSchema = z.object({
  ticket: z.string().regex(TICKET_RE),
  generation: z.number().int().nonnegative(),
  status: z.enum(['ok', 'error']),
  verdicts: z.array(z.string()),
  data: z.record(z.string(), z.string()),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  session_id: z.string().nullable(),
  brief_sha: z.string().nullable(),
  output_path: z.string().nullable(),
  artifacts: z.array(z.string()),
  completed_at: z.string(),
  /** Set when the result was written by a human "Complete manually" action, not the agent. */
  manual: z.boolean().optional(),
});
export type ResultJson = z.infer<typeof ResultJsonSchema>;

export interface DoneRequest {
  verdicts: string[];
  data: Record<string, string>;
}

/**
 * Offline validation of a `rex-wf done` call against its `input.json` (SPEC §3 `done`).
 * Returns a list of human-readable problems (empty = valid). `existsInIter` checks files relative to `iter-<n>/`.
 */
export function checkDoneRequest(
  input: InputJson,
  req: DoneRequest,
  existsInIter: (rel: string) => boolean,
  nodeIds: readonly string[],
): string[] {
  const problems: string[] = [];
  const allowed = Object.keys(input.verdicts);
  const verdicts = [...new Set(req.verdicts)];
  if (verdicts.length === 0) {
    if (allowed.length === 1) verdicts.push(allowed[0]!);
    else problems.push(`a --verdict is required (one of: ${allowed.join(', ')})`);
  }
  for (const v of verdicts) {
    if (!allowed.includes(v)) problems.push(`unknown verdict "${v}" (allowed: ${allowed.join(', ')})`);
  }
  const exclusive = verdicts.filter((v) => Object.hasOwn(input.verdicts, v) && input.verdicts[v]?.exclusive);
  if (exclusive.length && verdicts.length > 1) {
    problems.push(`verdict "${exclusive[0]}" is exclusive and cannot be combined with ${verdicts.filter((v) => v !== exclusive[0]).join(', ')}`);
  }
  for (const [k, v] of Object.entries(req.data)) {
    const field = Object.hasOwn(input.data_schema, k) ? input.data_schema[k] : undefined;
    if (!field) {
      if (Object.keys(input.data_schema).length) problems.push(`unknown data key "${k}" (declared: ${Object.keys(input.data_schema).join(', ')})`);
      continue;
    }
    if (field.type === 'node_ref') {
      const allowedRefs = field.of ?? nodeIds;
      if (!allowedRefs.includes(v)) problems.push(`data ${k}="${v}" must name one of: ${allowedRefs.join(', ')}`);
    } else if (field.of && !field.of.includes(v)) {
      problems.push(`data ${k}="${v}" must be one of: ${field.of.join(', ')}`);
    }
  }
  const files = new Set(input.requires_files);
  for (const v of verdicts) {
    const spec = Object.hasOwn(input.verdicts, v) ? input.verdicts[v] : undefined;
    if (!spec) continue;
    for (const k of spec.requires_data) if (!Object.hasOwn(req.data, k)) problems.push(`verdict "${v}" requires --data ${k}=...`);
    for (const f of spec.requires_files) files.add(f);
  }
  for (const f of files) if (!existsInIter(f)) problems.push(`required file missing: ${f}`);
  return problems;
}

/** Verdict list `rex-wf done` will record (fills in the single allowed verdict when omitted). */
export function effectiveVerdicts(input: InputJson, requested: string[]): string[] {
  const v = [...new Set(requested)];
  const allowed = Object.keys(input.verdicts);
  if (v.length === 0 && allowed.length === 1) return [allowed[0]!];
  return v;
}
