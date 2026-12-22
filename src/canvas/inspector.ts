/**
 * M3a inspector model: which fields a node shows, how typed text becomes a value, and the live
 * pickers (native agents per provider, attachable Rex panes). The canvas draws it; this is pure
 * except for the discovery helpers, which read the filesystem / ask Rex.
 */
import { type PaneRex, listPanes } from '../engine/panes.ts';
import { AGENT_SCALAR_OVERRIDE_KEYS, type AgentDefinition, PROVIDERS, PROVIDER_EFFORTS, agentRefName } from '../schema/agents.ts';
import type { RawNode } from './editor.ts';

export type FieldKind = 'text' | 'multiline' | 'enum' | 'bool' | 'int' | 'agent' | 'native' | 'save' | 'list' | 'json';

export interface Field {
  /** A node field, or `agent.<setting>`: a setting of the node's agent (see `agentSetting`). */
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
    { key: 'agent', label: 'agent', kind: 'agent', placeholder: '(pick one)' },
    { key: 'agent.provider', label: 'provider', kind: 'enum', options: PROVIDERS },
    { key: 'agent.native', label: 'native agent', kind: 'native', placeholder: '(none)' },
    { key: 'agent.model', label: 'model', kind: 'text', placeholder: '(provider default)' },
    { key: 'agent.effort', label: 'effort', kind: 'enum', placeholder: '(provider default)' },
    { key: 'agent.mode', label: 'permissions', kind: 'enum', options: ['auto', 'manual'], placeholder: 'auto' },
    { key: 'agent.instructions', label: 'instructions', kind: 'multiline', placeholder: '(none)' },
    { key: 'agent.save', label: 'save reusable', kind: 'save', placeholder: '.rex-wf/agents/<name>.json …' },
    { key: 'prompt', label: 'task prompt', kind: 'multiline' },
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

/** Settings an attach node cannot have: its agent is already running, in a pane of its own. */
const SPAWN_ONLY = ['agent.native', 'agent.model', 'agent.effort', 'agent.mode', 'workspace', 'session'];

/** The agent setting an `agent.<setting>` field edits, or null. */
export function agentSetting(f: Field): (typeof AGENT_SCALAR_OVERRIDE_KEYS)[number] | null {
  const k = f.key.startsWith('agent.') ? f.key.slice(6) : '';
  return (AGENT_SCALAR_OVERRIDE_KEYS as readonly string[]).includes(k) ? (k as 'model') : null;
}

/** `agent`: the settings the node's agent runs with; they pick what its provider offers. */
export function inspectorFields(node: RawNode, agent?: AgentDefinition): Field[] {
  let fields = [...COMMON, ...(BY_TYPE[node.type] ?? [])];
  if (node.type === 'agent') {
    const attach = node.target === 'attach';
    const efforts = agent ? PROVIDER_EFFORTS[agent.provider] : [];
    fields = fields.filter((f) => {
      if (f.key === 'agent.effort' && !efforts.length) return false;
      // A misplaced value stays reachable, or the user could not take it out.
      if (attach && SPAWN_ONLY.includes(f.key)) return f.key.startsWith('agent.') ? overrides(node, f) : node[f.key] !== undefined;
      return f.key !== 'slot' || attach || node.slot !== undefined;
    });
    fields = fields.map((f) => (f.key === 'agent.effort' ? { ...f, options: efforts } : f.key === 'agent.native' && agent?.provider === 'codex' ? { ...f, label: 'profile' } : f));
  }
  // Object-form verdicts ({"approved": {"exclusive": true}, …}) are edited as JSON, never split as a list.
  const v = node.verdicts;
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) return fields.map((f) => (f.key === 'verdicts' ? { ...f, kind: 'json' as const } : f));
  return fields;
}

/** Whether the node itself sets this agent setting (rather than the definition it names). */
export function overrides(node: RawNode, f: Field): boolean {
  const k = agentSetting(f);
  return !!k && typeof node.agent === 'object' && node.agent !== null && (node.agent as Record<string, unknown>)[k] !== undefined;
}

/** A field's value: the node's own, or for an agent setting the one the node's agent runs with. */
export function fieldValue(node: RawNode, f: Field, agent?: AgentDefinition): unknown {
  if (f.key === 'agent.provider') return agent?.provider;
  const k = agentSetting(f);
  return k ? agent?.[k] : node[f.key];
}

/** One-line display of a field's value (multiline values show their first line and a line count). */
export function formatValue(node: RawNode, f: Field, agent?: AgentDefinition): string {
  const v = fieldValue(node, f, agent);
  if (f.key === 'agent.instructions' && !v && agent?.instructions_file) return `(from ${agent.instructions_file})`;
  if (v === undefined || v === null || v === '') return f.placeholder ?? '';
  if (f.kind === 'agent' && typeof v === 'object') return `${agentRefName(v as { use: string })}  (+ this node's settings)`;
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

export interface PaneChoice {
  block_id: string;
  label: string;
  foreground: string;
}

/** Rex panes of `session` an `attach` slot could bind to (live non-shell foreground, agents first). */
export async function attachablePanes(rex: PaneRex, session: string): Promise<PaneChoice[]> {
  return (await listPanes(rex, { session })).map((p) => ({ block_id: p.block_id, label: p.label, foreground: p.foreground }));
}
