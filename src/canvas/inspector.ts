/**
 * M3a inspector model: which fields a node shows, how typed text becomes a value, and the live
 * pickers (native agents per provider, attachable Rex panes). The canvas draws it; this is pure
 * except for the discovery helpers, which read the filesystem / ask Rex.
 */
import { adapterFor } from '../engine/providers/index.ts';
import { isShellName } from '../engine/procs.ts';
import type { RexClient } from '../engine/rexClient.ts';
import type { RawNode } from './editor.ts';

export type FieldKind = 'text' | 'multiline' | 'enum' | 'bool' | 'int' | 'agent' | 'list' | 'json';

export interface Field {
  key: string;
  label: string;
  kind: FieldKind;
  options?: readonly string[];
  /** Shown when the field is unset. */
  placeholder?: string;
}

const COMMON: Field[] = [
  { key: 'id', label: 'id', kind: 'text' },
  { key: 'label', label: 'label', kind: 'text', placeholder: '(id)' },
];

const BY_TYPE: Record<string, Field[]> = {
  agent: [
    { key: 'agent', label: 'agent', kind: 'agent' },
    { key: 'prompt', label: 'prompt', kind: 'multiline' },
    { key: 'reentry_prompt', label: 're-entry prompt', kind: 'multiline', placeholder: '(prompt)' },
    { key: 'target', label: 'target', kind: 'enum', options: ['spawn', 'attach'], placeholder: 'spawn' },
    { key: 'slot', label: 'slot', kind: 'text', placeholder: '(none)' },
    { key: 'workspace', label: 'workspace', kind: 'enum', options: ['worktree', 'scratch', 'integration', 'shared'], placeholder: 'worktree' },
    { key: 'session', label: 'session', kind: 'text', placeholder: 'new  (reuse:<node> | fork:<node>)' },
    { key: 'on_reentry', label: 'on re-entry', kind: 'enum', options: ['continue', 'fresh'], placeholder: 'continue' },
    { key: 'verdicts', label: 'verdicts', kind: 'list', placeholder: 'done' },
    { key: 'writes_brief', label: 'writes brief', kind: 'bool', placeholder: 'false' },
    { key: 'notes', label: 'notes.md', kind: 'bool', placeholder: 'false' },
    { key: 'requires_files', label: 'requires files', kind: 'list', placeholder: '(none)' },
    { key: 'quiet_after_sec', label: 'quiet after (s)', kind: 'int', placeholder: '600' },
  ],
  shell: [
    { key: 'cmd', label: 'command', kind: 'multiline' },
    { key: 'cwd', label: 'cwd', kind: 'enum', options: ['repo', 'integration'], placeholder: 'repo' },
    { key: 'role', label: 'role', kind: 'enum', options: ['normal', 'test', 'land'], placeholder: 'normal' },
    { key: 'timeout_sec', label: 'timeout (s)', kind: 'int', placeholder: '600' },
  ],
  gate: [
    { key: 'choices', label: 'choices', kind: 'json', placeholder: 'approved (y) / rejected (n)' },
    { key: 'show', label: 'show', kind: 'json', placeholder: '[]' },
    { key: 'confirm_label', label: 'confirm label', kind: 'text', placeholder: '(choice label)' },
  ],
  join: [
    { key: 'mode', label: 'mode', kind: 'enum', options: ['all', 'dispatched'], placeholder: 'all' },
    { key: 'dispatcher', label: 'dispatcher', kind: 'text', placeholder: '(none)' },
  ],
  report: [{ key: 'template', label: 'template', kind: 'multiline' }],
  end: [{ key: 'outcome', label: 'outcome', kind: 'enum', options: ['completed', 'stopped', 'failed'], placeholder: 'completed' }],
  start: [],
};

export function inspectorFields(node: RawNode): Field[] {
  const fields = [...COMMON, ...(BY_TYPE[node.type] ?? [])];
  // Object-form verdicts ({"approved": {"exclusive": true}, …}) are edited as JSON, never split as a list.
  const v = node.verdicts;
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) return fields.map((f) => (f.key === 'verdicts' ? { ...f, kind: 'json' as const } : f));
  return fields;
}

/** One-line display of a field's value (multiline values show their first line and a line count). */
export function formatValue(node: RawNode, f: Field): string {
  const v = node[f.key];
  if (v === undefined || v === null || v === '') return f.placeholder ?? '';
  if (f.kind === 'agent' && typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'string') {
    const lines = v.split('\n');
    return lines.length > 1 ? `${lines[0]}  (+${lines.length - 1} lines)` : v;
  }
  if (Array.isArray(v) && f.kind === 'list') return v.join(', ');
  if (typeof v === 'object' && f.key === 'verdicts' && !Array.isArray(v)) return Object.keys(v).join(', ');
  return JSON.stringify(v);
}

/** Text typed into the inspector → field value (`undefined` = unset). Throws with a short reason. */
export function parseFieldInput(f: Field, text: string): unknown {
  const t = text.trim();
  if (t === '' && f.key !== 'prompt' && f.key !== 'cmd' && f.key !== 'template') return undefined;
  switch (f.kind) {
    case 'enum':
      if (!f.options!.includes(t)) throw new Error(`one of: ${f.options!.join(', ')}`);
      return t;
    case 'bool':
      if (/^(true|yes|y|on|1)$/i.test(t)) return true;
      if (/^(false|no|n|off|0)$/i.test(t)) return false;
      throw new Error('true or false');
    case 'int': {
      if (!/^\d+$/.test(t)) throw new Error('a whole number');
      return Number(t);
    }
    case 'list':
      if (t.startsWith('{') || t.startsWith('[')) return parseJson(t);
      return t
        .split(/[,\s]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    case 'json':
      return parseJson(t);
    case 'agent':
      if (t.startsWith('{')) return JSON.parse(t);
      return t;
    default:
      return text;
  }
}

function parseJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch (e) {
    throw new Error(`JSON: ${(e as Error).message}`);
  }
}

export interface AgentChoice {
  /** Name to store in the node's `agent` field. */
  name: string;
  label: string;
  /** Definition to add to the workflow's `agents` when it is not defined yet. */
  def?: { provider: 'claude' | 'agy' | 'codex'; native?: string; effort?: string };
}

/** The agent picker: workflow agents, repo agents, then installed native agents/profiles per provider. */
export function agentChoices(repo: string, workflowAgents: Record<string, { provider?: string; native?: string }>, repoAgents: Record<string, { provider?: string; native?: string }>): AgentChoice[] {
  const out: AgentChoice[] = [];
  const seen = new Set<string>();
  const add = (c: AgentChoice) => {
    if (seen.has(c.name)) return;
    seen.add(c.name);
    out.push(c);
  };
  for (const [name, d] of Object.entries(workflowAgents)) add({ name, label: `${name}  (${d.provider ?? '?'}${d.native ? `: ${d.native}` : ''})` });
  for (const [name, d] of Object.entries(repoAgents)) add({ name, label: `${name}  (${d.provider ?? '?'}${d.native ? `: ${d.native}` : ''}, repo)` });
  for (const provider of ['claude', 'agy', 'codex'] as const) {
    add({ name: provider, label: `${provider}  (default)`, def: { provider, ...(provider === 'codex' ? {} : { effort: 'high' }) } });
    let natives: string[] | null = null;
    try {
      natives = adapterFor(provider).nativeAgents(repo);
    } catch {
      natives = null;
    }
    for (const n of natives ?? []) add({ name: `${provider}_${n.replace(/[^A-Za-z0-9_.-]/g, '_')}`, label: `${provider}: ${n}  (native)`, def: { provider, native: n } });
  }
  return out;
}

const AGENT_PROCS = /^(claude|codex|agy|gemini|antigravity|aider|node)$/i;

export interface PaneChoice {
  block_id: string;
  label: string;
  foreground: string;
}

/** Rex panes an `attach` slot could bind to: a live non-shell foreground (an agent CLI, ideally). */
export async function attachablePanes(rex: RexClient, session: string): Promise<PaneChoice[]> {
  const blocks = await rex.listBlocks(session);
  const out: PaneChoice[] = [];
  for (const b of blocks) {
    const fg = (await rex.process(b.block_id).catch(() => null))?.foreground;
    if (!fg || isShellName(fg.name)) continue;
    out.push({ block_id: b.block_id, label: b.label ?? b.block_id, foreground: fg.name });
  }
  // Agent CLIs first.
  return out.sort((a, b) => Number(AGENT_PROCS.test(b.foreground)) - Number(AGENT_PROCS.test(a.foreground)));
}
