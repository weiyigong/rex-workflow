import { z } from 'zod';
import { DATA_KEY_RE, type DataField, DataFieldSchema, type VerdictSpec, VerdictSpecSchema, noProto } from './workflow.ts';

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
  verdicts: noProto(z.record(z.string(), VerdictSpecSchema)),
  data_schema: noProto(z.record(z.string(), DataFieldSchema)).default({}),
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

/** A number as JSON writes one: the text that every program reads as the same number. */
const NUMBER_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** What is wrong with reported data, by the fields the step declares (none: any key goes). Values as text. */
function checkData(schema: Record<string, DataField>, data: Record<string, string>, nodeIds: readonly string[]): string[] {
  const problems: string[] = [];
  const declared = Object.keys(schema);
  for (const [k, v] of Object.entries(data)) {
    const field = Object.hasOwn(schema, k) ? schema[k] : undefined;
    const is = `data ${k}="${brief(v)}"`;
    if (!field) {
      if (declared.length) problems.push(`unknown data key "${brief(k)}" (declared: ${declared.join(', ')})`);
    } else if (field.type === 'node_ref') {
      const refs = field.of ?? nodeIds;
      if (!refs.includes(v)) problems.push(`${is} must name one of: ${refs.join(', ')}`);
    } else if (field.type === 'number') {
      if (!NUMBER_RE.test(v) || !Number.isFinite(Number(v))) problems.push(`${is} must be a number`);
    } else if (field.type === 'boolean') {
      if (v !== 'true' && v !== 'false') problems.push(`${is} must be true or false`);
    } else if (field.of && !field.of.includes(v)) problems.push(`${is} must be one of: ${field.of.join(', ')}`);
  }
  return problems;
}

/** `s` short enough to be quoted in a message. */
const brief = (s: string): string => (s.length > 80 ? `${s.slice(0, 80)}…` : s);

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
  problems.push(...checkData(input.data_schema, req.data, nodeIds));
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

/**
 * What is wrong with the data of a signal, by the fields its wait step declares (none: any key goes). Unlike
 * the data of an agent, nothing has looked at it before: whatever the sender passed on is checked here.
 */
export function checkSignalData(schema: Record<string, DataField> | undefined, data: unknown, nodeIds: readonly string[]): string[] {
  if (!isObject(data)) return [`data must be an object, not ${kindOf(data)}`];
  const problems: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (!DATA_KEY_RE.test(k)) problems.push(`data key "${brief(k)}" must match ${DATA_KEY_RE.source}`);
    else if (typeof v !== 'string') problems.push(`data ${k} must be a text, not ${kindOf(v)}`);
    else if (v.includes('\0')) problems.push(`data ${k} must not contain NUL`); // it becomes an environment variable of later commands
  }
  return problems.length ? problems : checkData(schema ?? {}, data as Record<string, string>, nodeIds);
}

// ---------------------------------------------------------------------------
// `$WF_RESULT_FILE` of a shell step with `result_mode: "json"`
// ---------------------------------------------------------------------------

/** What such a step declares (`shellVerdicts`, `data_schema`). */
export interface ShellResultSpec {
  verdicts: Record<string, VerdictSpec>;
  data_schema?: Record<string, DataField> | undefined;
}

export type ShellResult = { ok: true; verdict: string; data: Record<string, string>; summary: string | null } | { ok: false; problems: string[] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const kindOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
const WANTED: Record<DataField['type'], string> = { string: 'a string', number: 'a finite number', boolean: 'true or false', node_ref: 'a string that names a step' };

/** The text a run keeps of one reported value, or what it should have been. */
function dataText(v: unknown, type: DataField['type'] | undefined): { text: string } | { wanted: string } {
  const is = typeof v;
  const fits = type === undefined ? is === 'string' || is === 'number' || is === 'boolean' : is === (type === 'node_ref' ? 'string' : type);
  // JSON has no NaN or Infinity, but 1e999 is read as one.
  if (!fits || (is === 'number' && !Number.isFinite(v))) return { wanted: type ? WANTED[type] : 'a string, a finite number, true or false' };
  // It becomes an environment variable of later commands.
  return is === 'string' && (v as string).includes('\0') ? { wanted: 'a text without NUL' } : { text: String(v) };
}

/**
 * Reads what a command wrote to `$WF_RESULT_FILE`: one JSON object `{ verdict, data?, summary? }`. Strict,
 * because a result that is not understood must not move the run on. Declared verdicts, data and files are
 * checked by the rules of `rex-wf done`. `existsInIter` is asked for files relative to `iter-<n>/`.
 */
export function parseShellResult(spec: ShellResultSpec, text: string, existsInIter: (rel: string) => boolean, nodeIds: readonly string[]): ShellResult {
  const no = (...problems: string[]): ShellResult => ({ ok: false, problems });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return no(text.trim() ? `is not valid JSON: ${(e as Error).message.slice(0, 200)}` : 'is empty');
  }
  if (!isObject(json)) return no(`must hold one JSON object { verdict, data, summary }, not ${kindOf(json)}`);
  const problems: string[] = [];
  for (const k of Object.keys(json)) if (!['verdict', 'data', 'summary'].includes(k)) problems.push(`has an unknown key "${brief(k)}" (only verdict, data and summary)`);
  const { verdict, summary } = json;
  const names = Object.keys(spec.verdicts);
  const declared = typeof verdict === 'string' && Object.hasOwn(spec.verdicts, verdict) ? spec.verdicts[verdict] : undefined;
  if (typeof verdict !== 'string') problems.push(`needs a "verdict" (a string, one of: ${names.join(', ')})`);
  else if (!declared) problems.push(`has an unknown verdict "${brief(verdict)}" (declared: ${names.join(', ')})`);
  if (summary !== undefined && typeof summary !== 'string') problems.push(`"summary" must be a string, not ${kindOf(summary)}`);

  const schema = spec.data_schema ?? {};
  const data: Record<string, string> = {};
  if (json.data !== undefined && !isObject(json.data)) problems.push(`"data" must be an object, not ${kindOf(json.data)}`);
  else {
    const given = Object.entries(json.data ?? {});
    for (const [k, v] of given) {
      const field = Object.hasOwn(schema, k) ? schema[k] : undefined;
      const t = dataText(v, field?.type);
      if (!DATA_KEY_RE.test(k)) problems.push(`data key "${brief(k)}" must match ${DATA_KEY_RE.source}`);
      else if (!field && Object.keys(schema).length) data[k] = ''; // unknown: reported below, whatever its value
      else if ('wanted' in t) problems.push(`data.${k} must be ${t.wanted}, not ${typeof v === 'string' ? brief(JSON.stringify(v)) : typeof v === 'number' ? v : kindOf(v)}`);
      else data[k] = t.text;
    }
    problems.push(...checkData(schema, data, nodeIds));
    for (const k of declared?.requires_data ?? []) if (!given.some(([name]) => name === k)) problems.push(`verdict "${verdict}" requires data.${k}`);
  }
  for (const f of declared?.requires_files ?? []) if (!existsInIter(f)) problems.push(`verdict "${verdict}" requires the file ${f} in $WF_NODE_ITER_DIR`);
  if (problems.length) return no(...problems);
  return { ok: true, verdict: verdict as string, data, summary: (summary as string | undefined)?.trim() || null };
}
