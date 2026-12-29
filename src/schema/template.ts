/**
 * Template variables (SPEC §2.4): dotted paths only, `{{ path }}`.
 * No expressions, filters or escaping — unknown paths are validation errors,
 * and missing values render as `(none)`.
 */

export const NONE = '(none)';

export const RUN_FIELDS = [
  'id',
  'repo',
  'input',
  'base_branch',
  'base_sha',
  'integration_branch',
  'integration_diff',
  'approved_sha',
  'test_status',
] as const;
export type RunField = (typeof RUN_FIELDS)[number];

export const NODE_FIELDS = ['path', 'dir', 'diff', 'log', 'ref', 'branch'] as const;
export type NodeField = (typeof NODE_FIELDS)[number];

/** How a discussion ended (Graph.discussion): completed exchanges, why it ended, whether the agents agreed. */
export const DISCUSSION_FIELDS = ['exchanges', 'reason', 'consensus'] as const;
export type DiscussionField = (typeof DISCUSSION_FIELDS)[number];

/** The run-wide `$WF_*` names a shell command gets (Reconciler.shellEnv); per-node ones are `nodeShellVar`. */
export const SHELL_RUN_VARS = [
  'WF_RUN_ID',
  'WF_BASE',
  'WF_BASE_SHA',
  'WF_INTEGRATION_BRANCH',
  'WF_INTEGRATION_DIR',
  'WF_NODES_DIR',
  'WF_NODE_ITER_DIR',
  'WF_APPROVED_SHA',
] as const;
export type ShellRunVar = (typeof SHELL_RUN_VARS)[number];
/** Only set for a step with `result_mode: "json"`: the file in which it reports its result. */
export const SHELL_RESULT_VAR = 'WF_RESULT_FILE';

/** The shell variable that carries the same value as `{{nodes.<id>.ref|branch|data.<key>}}`; null for the others. */
export function nodeShellVar(ref: TemplateRef): string | null {
  if (ref.kind === 'nodes_data') return `WF_DATA_${ref.node.toUpperCase()}_${ref.key.toUpperCase()}`;
  if (ref.kind === 'nodes' && (ref.field === 'ref' || ref.field === 'branch')) return `WF_${ref.field.toUpperCase()}_${ref.node.toUpperCase()}`;
  return null;
}

export type TemplateRef =
  | { kind: 'run'; field: RunField }
  | { kind: 'discussion'; field: DiscussionField }
  | { kind: 'param'; key: string }
  | { kind: 'node_id' }
  | { kind: 'iter' }
  | { kind: 'arrivals' }
  | { kind: 'feedback' }
  | { kind: 'nodes'; node: string; field: NodeField }
  | { kind: 'nodes_data'; node: string; key: string };

export type ParsedRef = { raw: string; start: number; end: number } & ({ ok: true; ref: TemplateRef } | { ok: false; error: string });

const VAR_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function parseRef(path: string): { ok: true; ref: TemplateRef } | { ok: false; error: string } {
  const parts = path.split('.');
  const [root, a, b, c] = parts;
  const bad = (error: string) => ({ ok: false as const, error });
  if (parts.some((p) => p.length === 0)) return bad(`malformed template path "${path}"`);
  switch (root) {
    case 'run':
      if (parts.length === 2 && (RUN_FIELDS as readonly string[]).includes(a!)) return { ok: true, ref: { kind: 'run', field: a as RunField } };
      return bad(`unknown run variable "{{${path}}}" (expected run.${RUN_FIELDS.join('|')})`);
    case 'discussion':
      if (parts.length === 2 && (DISCUSSION_FIELDS as readonly string[]).includes(a!)) return { ok: true, ref: { kind: 'discussion', field: a as DiscussionField } };
      return bad(`unknown discussion variable "{{${path}}}" (expected discussion.${DISCUSSION_FIELDS.join('|')})`);
    case 'params':
      if (parts.length === 2) return { ok: true, ref: { kind: 'param', key: a! } };
      return bad(`malformed params variable "{{${path}}}"`);
    case 'node':
      if (parts.length === 2 && a === 'id') return { ok: true, ref: { kind: 'node_id' } };
      return bad(`unknown variable "{{${path}}}" (only node.id is defined)`);
    case 'iter':
      if (parts.length === 1) return { ok: true, ref: { kind: 'iter' } };
      break;
    case 'arrivals':
      if (parts.length === 1) return { ok: true, ref: { kind: 'arrivals' } };
      break;
    case 'feedback':
      if (parts.length === 1) return { ok: true, ref: { kind: 'feedback' } };
      break;
    case 'nodes':
      if (parts.length === 3 && (NODE_FIELDS as readonly string[]).includes(b!)) {
        return { ok: true, ref: { kind: 'nodes', node: a!, field: b as NodeField } };
      }
      if (parts.length === 4 && b === 'data') return { ok: true, ref: { kind: 'nodes_data', node: a!, key: c! } };
      return bad(`unknown nodes variable "{{${path}}}" (expected nodes.<id>.${NODE_FIELDS.join('|')}|data.<key>)`);
  }
  return bad(`unknown template variable "{{${path}}}"`);
}

export function parseTemplate(tpl: string): ParsedRef[] {
  const out: ParsedRef[] = [];
  for (const m of tpl.matchAll(VAR_RE)) {
    const raw = m[1] ?? '';
    out.push({ raw, start: m.index, end: m.index + m[0].length, ...parseRef(raw) });
  }
  return out;
}

/** Resolver returns `undefined`/`null` for "not available yet" → rendered as `(none)`. */
export type TemplateResolver = (ref: TemplateRef) => string | undefined | null;

export function renderTemplate(tpl: string, resolve: TemplateResolver): string {
  return tpl.replace(VAR_RE, (whole, raw: string) => {
    const parsed = parseRef(raw.trim());
    if (!parsed.ok) return whole; // validation reports these; never silently drop text
    const value = resolve(parsed.ref);
    return value === undefined || value === null || value === '' ? NONE : value;
  });
}

/** `text` with the params that it has filled in, and every other variable left as it is written: only a run knows those. */
export function renderParams(text: string, params: Readonly<Record<string, string>>): string {
  return text.replace(VAR_RE, (whole, raw: string) => {
    const r = parseRef(raw.trim());
    return r.ok && r.ref.kind === 'param' ? params[r.ref.key] || NONE : whole;
  });
}

/** Commands that provably run nothing. */
const NOOP_TOKENS = new Set(['true', ':', 'exit 0']);

/**
 * A rendered test command that cannot test anything (the templates' default `true`, an unset or
 * empty param rendering `(none)`, a comment-only placeholder such as `# TODO`): the run records tests
 * as skipped instead of passed or failed. Conservative: every line, with a trailing `# comment`
 * removed, must be blank or a `;`-separated sequence of NOOP_TOKENS (an optional trailing `;`);
 * anything else (`npm test # unit`, `true; npm test`, `true && x`, a `\` continuation) is a real command.
 * The Lua launcher's `noop_test_cmd` (rex/lua/rex_workflow/init.lua) follows the same rule.
 */
export function isNoopTestCmd(rendered: string): boolean {
  if (rendered.trim() === NONE) return true;
  return rendered.split('\n').every((line) => {
    // `#` starts a comment at the start of a word only (after a blank or `;`): `true#x` is one word.
    // `[^]*`, not `.*`: `.` stops at `\r`, so a CRLF comment would survive as a "command".
    const l = line.replace(/(^|[\s;])#[^]*$/, '$1').trim();
    if (l === '') return true;
    const parts = l.split(';').map((p) => p.trim());
    // Only the last part may be empty (`true;`); `;` alone or `true;;` is a shell syntax error.
    return parts.every((p, i) => NOOP_TOKENS.has(p) || (p === '' && i === parts.length - 1 && i > 0));
  });
}

/**
 * `cmd` rendered from params alone, or null when it references anything else (an unresolved
 * `{{nodes…}}` would render `(none)` and be misread as "no test command").
 */
export function renderParamsOnly(cmd: string, params: Record<string, string>): string | null {
  const refs = parseTemplate(cmd);
  if (refs.some((r) => !r.ok || r.ref.kind !== 'param')) return null;
  return renderTemplate(cmd, (ref) => (ref.kind === 'param' ? params[ref.key] : undefined));
}
