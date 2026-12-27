/**
 * What the form of a step or of a line (or of the workflow itself, workflowSettingsModel.ts) shows and does, without drawing anything: rows of controls, what
 * each click or typed text changes, and what is wrong with it. The terminal form (formView.ts) draws it;
 * another renderer, such as a Rex block, can draw the same rows.
 *
 * A form edits a draft of the document through the document's own edits, so every rule there holds here
 * too, and the shared agent library is never written. `apply` takes the draft over as one undo step.
 */
import { isDeepStrictEqual } from 'node:util';
import { type PaneInfo, paneAgent } from '../engine/panes.ts';
import { type AgentDefinition, type AgentDefinitionInput, type AgentOverride, type AgentRef, type Provider, agentRefName, effortsOf, resolveAgent } from '../schema/agents.ts';
import type { Reference } from '../schema/references.ts';
import { argvOf, commandText, interpreterFor, isScriptCall, plainWords, scriptArgv, scriptCall } from '../schema/shell.ts';
import { parseTemplate } from '../schema/template.ts';
import type { Diagnostic } from '../schema/validate.ts';
import { DEFAULT_GATE_CHOICES, FAILURE_PORT, type GateChoice, type GateShow, NODE_ID_RE, SIGNAL_NAME_RE, type VerdictSpec, WorkflowNodeSchema, edgeId, envNameProblem, parseCwd, parseEdgeFrom, parseSession } from '../schema/workflow.ts';
import { type NativeAgents, PERMISSIONS, nativeWord } from './agentLibrary.ts';
import { DEFAULT_MAX_TRAVERSALS, type RawEdge, type RawNode, type RawWorkflow, type WorkflowDoc, isRecord, mergeWorkflow, rawData, rawVerdicts, roleOf } from './editor.ts';

export interface Option {
  value: string;
  label: string;
}

/** One control. `key` names it for `type`, `set`, `press` and `choices`. */
export type Item =
  /** One line of text, edited in place. */
  /** `minWidth`: it may be this narrow where that keeps its row on one line. */
  | { kind: 'text'; key: string; value: string; placeholder?: string; width?: number; minWidth?: number }
  /** Several lines of text, edited in place. */
  | { kind: 'area'; key: string; value: string; placeholder?: string }
  /** One of a few, all in view. */
  | { kind: 'pills'; key: string; value: string | null; options: readonly Option[] }
  /** One of many, from a list (`choices`; without them the host has its own picker). */
  | { kind: 'pick'; key: string; value: string; placeholder?: string }
  | { kind: 'check'; key: string; value: boolean; label: string }
  /** One of a list of rows, all in view. */
  | { kind: 'option'; key: string; value: boolean; label: string }
  | { kind: 'button'; key: string; label: string }
  /** Opens or closes the rows under it. */
  | { kind: 'section'; key: string; label: string; open: boolean; summary: string }
  | { kind: 'info'; text: string; tone?: 'dim' | 'accent' };

export interface FormRow {
  label: string;
  items: Item[];
  /** Diagnostics that belong here besides those of its items' keys. */
  about?: readonly string[];
  /** What is wrong here, shown under it for as long as it is. */
  problem?: { text: string; level: 'error' | 'warning' };
}

export type Choice = Reference & { value: string };

/** What only the host can do: pick from the agent library, open $EDITOR, list panes, delete. */
export type Ask = { kind: 'agent' | 'saveAgent' | 'copyAgent' | 'editAgent' | 'panes' | 'delete' } | { kind: 'editor'; key: string } | null;

/** Loop bound as typed: a whole number ≥ 1 (the schema's positive integer). */
export function parseMaxTraversals(t: string): number {
  const s = t.trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new Error('a whole number ≥ 1');
  return Number(s);
}

/** `v` to be read: a file may hold anything where a word is expected, also what cannot be made one. It stays as it is until it is edited. */
export const say = (v: unknown): string => (typeof v === 'string' ? v : v === undefined ? '' : typeof v === 'object' ? '(not a text)' : String(v));

export const text = (key: string, value: unknown, o: { placeholder?: string; width?: number; minWidth?: number } = {}): Item => ({ kind: 'text', key, value: say(value), ...o });
export const pills = (key: string, value: string | null, options: readonly Option[]): Item => ({ kind: 'pills', key, value, options });
export const button = (key: string, label: string): Item => ({ kind: 'button', key, label });
export const info = (t: string, tone: 'dim' | 'accent' = 'dim'): Item => ({ kind: 'info', text: t, tone });
export const row = (label: string, ...items: Item[]): FormRow => ({ label, items });
export const opts = (...xs: [string, string][]): Option[] => xs.map(([value, label]) => ({ value, label }));

/** `kind:rest` of a control's key (the rest may be an edge id). */
const split = (key: string): [string, string] => [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];

const nodeOf = (e: Pick<RawEdge, 'from'>) => parseEdgeFrom(e.from).node;
/** The output an edge id (`a.port->b`) leaves on, and where it goes. */
const portOf = (eid: string) => parseEdgeFrom(eid.split('->')[0]!).port;
const targetOf = (eid: string) => eid.slice(eid.indexOf('->') + 2);

/** The keys of a row: its controls', and what else is reported on it. */
const keysOf = (r: FormRow): string[] => [...r.items.flatMap((i) => ('key' in i ? [i.key] : [])), ...(r.about ?? [])];

export abstract class FormModel {
  /** The copy being edited. */
  readonly draft: WorkflowDoc;
  /** What the document held when the draft was taken. */
  private base: RawWorkflow;
  /** Text typed but not taken over yet: it is when the cursor leaves it (`settle`), unless it is refused. */
  private readonly typed = new Map<string, string>();
  /** Why a control's last change was refused. */
  private readonly refused = new Map<string, string>();
  private checked: { text: string; diags: Diagnostic[] } | null = null;

  constructor(doc: WorkflowDoc) {
    this.draft = doc.draft();
    this.base = doc.draft().json;
  }

  abstract get title(): string;
  /** The control to start on. */
  abstract get start(): string;
  /** The button that deletes what is edited, if it can be. */
  abstract get remove(): string | null;
  protected abstract build(): FormRow[];
  /** Take over `value` for `key` in `d`. Throws with the reason to refuse it. */
  protected abstract write(d: WorkflowDoc, key: string, value: string): void;
  /** The list behind a pick, or behind a button that inserts something. */
  abstract choices(key: string): { title: string; noun: string; list: Choice[]; current?: string } | null;
  /** The problems of the draft that belong in this form, each with the control it is about. */
  protected abstract about(d: Diagnostic): string | null;

  /** `text` stands in `key` now; whether it can stay is checked at once, on a copy. */
  type(key: string, value: string): void {
    this.typed.set(key, value);
    try {
      this.write(this.draft.draft(), key, value);
      this.refused.delete(key);
    } catch (e) {
      this.refused.set(key, (e as Error).message);
    }
  }

  /** Take over what was typed, but for what is refused. */
  settle(): void {
    for (const [key, value] of [...this.typed]) {
      if (this.refused.has(key)) continue;
      this.typed.delete(key);
      this.draft.transact(null, () => this.write(this.draft, key, value));
      this.settled(key, value);
    }
    // Refused text whose control is gone (its line went elsewhere) goes with it.
    if (!this.typed.size) return;
    const known = this.controls();
    for (const key of [...this.typed.keys()]) if (!known.has(key)) this.typed.delete(key);
  }

  protected settled(_key: string, _value: string): void {}

  /** The keys of all controls that there are, also of those that are folded away. */
  protected controls(): Set<string> {
    return new Set(this.build().flatMap(keysOf));
  }

  /** The controls whose text is refused, in the order it was typed. */
  protected get refusals(): string[] {
    return [...this.typed.keys()].filter((k) => this.refused.has(k));
  }

  /** A pill, a pick or a check was changed. What was refused before stays refused only while it is still typed. */
  set(key: string, value: string): void {
    this.settle();
    for (const k of [...this.refused.keys()]) if (!this.typed.has(k)) this.refused.delete(k);
    this.typed.delete(key);
    this.refused.delete(key);
    try {
      this.draft.transact(null, () => this.write(this.draft, key, value));
    } catch (e) {
      this.refused.set(key, (e as Error).message);
    }
  }

  /** A button was pressed. Returns what the host has to do, if anything. */
  press(key: string): Ask {
    this.set(key, '');
    return null;
  }

  get dirty(): boolean {
    return this.typed.size > 0 || !isDeepStrictEqual(this.result(), this.base);
  }

  /** The draft, without agents that a change taken back added to the workflow and nothing uses. */
  private result(): RawWorkflow {
    const { agents } = this.draft.json;
    if (!agents) return this.draft.json;
    const used = new Set(this.draft.json.nodes.flatMap((n) => (n.agent ? [agentRefName(n.agent as AgentRef)] : [])));
    const kept = Object.entries(agents).filter(([name]) => used.has(name) || (this.base.agents && Object.hasOwn(this.base.agents, name)));
    if (kept.length === Object.keys(agents).length) return this.draft.json;
    const all = Object.entries(this.draft.json).filter(([k]) => k !== 'agents' || kept.length || this.base.agents);
    return Object.fromEntries(all.map(([k, v]) => [k, k === 'agents' ? Object.fromEntries(kept) : v])) as unknown as RawWorkflow;
  }

  /** The first control whose text keeps the form from being applied. */
  get stuck(): string | null {
    return this.typed.keys().next().value ?? null;
  }

  /** Every row, with what is typed so far and what is wrong. */
  rows(): FormRow[] {
    const diags = this.diagnostics().flatMap((d) => {
      const at = this.about(d);
      return at === null ? [] : [{ at, d }];
    });
    const rows = this.build();
    const known = new Set(rows.flatMap(keysOf));
    for (const r of rows) {
      const keys = keysOf(r);
      r.items = r.items.map((i) => ((i.kind === 'text' || i.kind === 'area') && this.typed.has(i.key) ? { ...i, value: this.typed.get(i.key)! } : i));
      const refused = keys.find((k) => this.refused.has(k));
      const found = diags.filter((x) => keys.includes(x.at)).map((x) => x.d);
      const d = found.find((x) => x.level === 'error') ?? found[0];
      if (refused) r.problem = { text: this.refused.get(refused)!, level: 'error' };
      else if (d) r.problem = { text: this.wording(d), level: d.level };
    }
    const rest = diags.filter((x) => !known.has(x.at)).map((x) => x.d);
    const first = rest.find((d) => d.level === 'error') ?? rest[0];
    if (first && rows[0] && !rows[0].problem) rows[0].problem = { text: this.wording(first), level: first.level };
    return rows;
  }

  protected wording(d: Diagnostic): string {
    return d.message;
  }

  private diagnostics(): Diagnostic[] {
    const t = this.draft.text() + JSON.stringify(this.draft.agents()); // the library may change under it
    if (this.checked?.text !== t) this.checked = { text: t, diags: this.draft.validate().diagnostics };
    return this.checked.diags;
  }

  /**
   * Make the draft the document's content, as one undo step. Null when done, else why not. When the
   * document changed since the form opened (the file was edited), both changes are kept; where they are to
   * the same thing nothing is written yet: the draft takes the rest over, and the next `apply` keeps it.
   */
  apply(doc: WorkflowDoc): string | null {
    this.settle();
    if (this.typed.size) return 'fix what is marked first';
    if (!this.dirty) return null;
    let next = this.result();
    if (!isDeepStrictEqual(doc.json, this.base)) {
      const m = mergeWorkflow(this.base, next, doc.json);
      next = m.wf;
      if (m.clashes.length) {
        this.draft.adopt(next);
        this.base = doc.draft().json;
        return `${m.clashes.join(', ')} changed in the file too: Apply again to keep this version, Cancel to keep the file's`;
      }
    }
    doc.transact(null, () => doc.adopt(next));
    return null;
  }

  // ---------------------------------------------------------------------------
  // Lines: where an output goes. The same controls in the form of a step and in that of a line.
  // ---------------------------------------------------------------------------

  /** The controls of loop `e` beyond where it goes: how often, and what then. */
  protected loopItems(e: RawEdge): Item[] {
    const id = edgeId(e);
    return [info('↺ at most'), text(`max:${id}`, e.max_traversals, { width: 5 }), info('times, then'), { kind: 'pick', key: `ex:${id}`, value: !e.on_exhausted || e.on_exhausted === 'blocked' ? 'stop and ask you' : e.on_exhausted }];
  }

  /** Write a line's control; false when `key` is none. */
  protected writeLine(d: WorkflowDoc, key: string, value: string): boolean {
    const [kind, id] = split(key);
    if (kind === 'max') d.setEdgeField(id, 'max_traversals', parseMaxTraversals(value));
    else if (kind === 'ex') d.setEdgeField(id, 'on_exhausted', value || undefined);
    else return false;
    return true;
  }

  /** Where output `from.port` could go: any step but the start. */
  protected targets(from: string, port: string): Choice[] {
    return this.draft.json.nodes
      .filter((n) => n.type !== 'start')
      .map((n) => {
        const c = this.draft.connectCheck(from, port, n.id);
        const back = n.id === from ? 'this step again: a loop' : c.ok && c.loop ? 'an earlier step: a loop' : '';
        return { value: n.id, text: n.id, group: 'Go to', detail: [say(n.label), KIND[n.type], back].filter(Boolean).join(' · ') };
      });
  }

  protected exhausted(eid: string): { title: string; noun: string; list: Choice[]; current: string } {
    const stop = { value: '', text: 'stop and ask you', group: 'When the loop is used up', detail: 'the run waits for your decision' };
    const steps = this.draft.exhaustTargets(eid).map((id) => ({ value: id, text: id, group: 'Go on to', detail: KIND[this.draft.node(id)!.type] ?? '' }));
    const cur = this.draft.edge(eid)?.on_exhausted;
    return { title: `When ${eid} is used up`, noun: 'choices', list: [stop, ...steps], current: cur === 'blocked' ? '' : (cur ?? '') };
  }
}

const KIND: Record<string, string> = { agent: 'agent', shell: 'command', gate: 'human gate', join: 'join', wait: 'wait for a signal', report: 'report', end: 'end', start: 'start' };

// -----------------------------------------------------------------------------
// The form of a line
// -----------------------------------------------------------------------------

export class EdgeFormModel extends FormModel {
  edge: string;
  readonly start: string;

  constructor(doc: WorkflowDoc, eid: string, o: { start?: 'max' } = {}) {
    super(doc);
    this.edge = eid;
    this.start = o.start === 'max' ? `max:${eid}` : 'label';
  }

  get title(): string {
    return `Line ${this.edge.replace('->', ' → ')}`;
  }

  get remove(): string {
    return 'Delete line';
  }

  protected build(): FormRow[] {
    const e = this.draft.edge(this.edge);
    if (!e) return [row('', info('this line is gone: it was deleted in the file'))];
    const { node, port } = parseEdgeFrom(e.from);
    return [
      { ...row('From', info(`${node}, on ${port}`)), about: ['line'] },
      row('Goes to', { kind: 'pick', key: 'to', value: e.to }),
      row('Label', text('label', typeof e.label === 'string' ? e.label : undefined, { placeholder: `(${port})`, width: 34 })),
      row('Kind', pills('loop', e.loop ? 'loop' : '', opts(['', 'Forward'], ['loop', 'Loop back']))),
      ...(e.loop ? [row('Repeat', ...this.loopItems(e))] : []),
    ];
  }

  protected write(d: WorkflowDoc, key: string, value: string): void {
    if (this.writeLine(d, key, value)) return;
    const e = d.edge(this.edge);
    if (!e) throw new Error('this line is gone');
    if (key === 'label') d.setEdgeField(this.edge, 'label', value.trim() || undefined);
    else if (key === 'to') {
      const { node, port } = parseEdgeFrom(e.from);
      this.edge = d.route(this.edge, node, port, value)!;
    } else if (key === 'loop') {
      d.setEdgeField(this.edge, 'loop', value ? true : undefined);
      d.setEdgeField(this.edge, 'max_traversals', value ? (e.max_traversals ?? DEFAULT_MAX_TRAVERSALS) : undefined);
      if (!value) d.setEdgeField(this.edge, 'on_exhausted', undefined);
    }
  }

  override press(key: string): Ask {
    return key === 'delete' ? { kind: 'delete' } : null;
  }

  choices(key: string): { title: string; noun: string; list: Choice[]; current?: string } | null {
    const e = this.draft.edge(this.edge);
    if (!e) return null;
    if (key === 'to') return { title: `Where ${e.from} goes`, noun: 'steps', list: this.targets(nodeOf(e), parseEdgeFrom(e.from).port), current: e.to };
    return key.startsWith('ex:') ? this.exhausted(this.edge) : null;
  }

  protected about(d: Diagnostic): string | null {
    const m = /^edges\.(\d+)(?:\.([a-z_]+))?/.exec(d.at ?? '');
    if (d.at !== this.edge && (!m || this.draft.json.edges[Number(m[1])] !== this.draft.edge(this.edge))) return null;
    if (d.code.startsWith('on_exhausted') || m?.[2] === 'on_exhausted') return `ex:${this.edge}`;
    return m?.[2] === 'label' ? 'label' : m?.[2] === 'max_traversals' ? `max:${this.edge}` : 'line';
  }
}

// -----------------------------------------------------------------------------
// The form of a step
// -----------------------------------------------------------------------------

export type RunIn = 'new' | 'pane' | 'reuse';

/** How a command is written: `inline` is its `cmd`, the others are two ways to read its `argv`. */
export type RunMode = 'inline' | 'script' | 'args';
const MODES: readonly { value: RunMode; label: string }[] = [
  { value: 'inline', label: 'Inline script' },
  { value: 'script', label: 'Script file' },
  { value: 'args', label: 'Command + arguments' },
];
/** The two fields a command can be in. */
type Written = { cmd: unknown; argv: unknown };

/** `s`, or, where a line cannot show it as it is, a JSON string of it. */
function lineOf(s: string, plain = s !== '' && s === s.trim()): string {
  return plain && !/[\x00-\x1f\x7f]/.test(s) && unquoted(s) === null ? s : JSON.stringify(s);
}
/** The string that line `s` writes in JSON; null when it is none, and so stands for itself. */
function unquoted(s: string): string | null {
  if (!/^".*"$/.test(s)) return null;
  try {
    return JSON.parse(s) as string;
  } catch {
    return null;
  }
}

/** Arguments, one per line. */
export const argsText = (args: readonly string[]): string => args.map((a) => lineOf(a)).join('\n');
export const parseArgs = (t: string): string[] => t.split(/\r?\n/).flatMap((l) => (l.trim() ? [unquoted(l.trim()) ?? l] : []));

/** Environment variables, a `NAME=value` per line. */
export const envText = (env: unknown): string => Object.entries((env ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${lineOf(say(v), say(v) === say(v).trim())}`).join('\n');
export function parseEnv(t: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of t.split(/\r?\n/).filter((x) => x.trim())) {
    const at = l.indexOf('=');
    const name = l.slice(0, at).trim();
    if (at < 0) throw new Error(`"${l.trim()}": write NAME=value`);
    const bad = envNameProblem(name);
    if (bad) throw new Error(bad);
    if (Object.hasOwn(out, name)) throw new Error(`${name} is there twice`);
    const v = l.slice(at + 1);
    out[name] = unquoted(v.trim()) ?? v;
  }
  return out;
}

export interface NodeFormOptions {
  /** Installed native agents of a provider (may run a command: asked only for the list). */
  natives: NativeAgents;
  /** The script files of the repository, to pick one from (asked only for the list). */
  scripts?: () => readonly string[];
  /** Whether a file of the repository is executable and has a `#!` line. */
  runsItself?: (file: string) => boolean;
  /** There is a pane to open $EDITOR in. */
  canEdit?: boolean;
  /** Just added, so its agent is only a default: a picked pane brings its own instead of inheriting the role. */
  fresh?: boolean;
}

/** Which control a problem of the step is about, by the validator's code. */
const ABOUT: [RegExp, string][] = [
  [/^(duplicate_node|reserved_id)$/, 'id'],
  [/^(unknown_agent|agent_override|done_unreachable)$/, 'agent'],
  [/^instructions_both$/, 'instructions'],
  [/effort/, 'effort'],
  [/^tools_unenforceable$/, 'provider'],
  [/^native_not_found$/, 'native'],
  [/^(attach_|slot_)/, 'run_in'],
  [/^(at_|refresh_|shared_auto|reuse_workspace)/, 'workspace'],
  [/^(session_|reuse_|shared_session_|fork_)/, 'session'],
  [/^(reserved_verdict|no_verdict|requires_data_|duplicate_choice)/, 'outs'],
  [/^(data_ref_|data_env_)/, 'data_schema'],
  [/^result_|_without_json$/, 'result_mode'],
  [/^show_/, 'show'],
  [/^(land_|test_cwd)/, 'role'],
  [/^cwd_/, 'cwd'],
  [/^dispatch/, 'dispatcher'],
  [/^wait_timeout/, 'timeout_sec'],
];

/** Settings an existing pane cannot be given: its agent is already running. */
const SPAWN_ONLY = ['native', 'model', 'effort', 'mode'] as const;

/** Models each provider knows by a short name that always means its latest; any other can be typed. */
const MODEL_ALIASES: Partial<Record<Provider, readonly string[]>> = { claude: ['opus', 'sonnet', 'haiku'] };

const PROVIDER_PILLS = opts(['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Agy']);
/** Where a command runs. */
const CWDS = opts(['repo', 'Repository'], ['integration', 'Merged results'], ['worktree', 'Agent worktree'], ['run', 'Run folder'], ['iteration', 'Step iteration']);
/** What runs a script: `auto` goes by the file, `` is the file itself. */
const VIA = opts(['auto', 'Auto'], ['', 'Itself (#!)'], ['sh', 'sh'], ['bash', 'bash'], ['python3', 'python3'], ['node', 'node']);
/** What says how a command went, and, where it reports that itself, the kinds of data it can add. */
const RESULTS = opts(['exit_code', 'Exit code'], ['json', 'Structured JSON']);
const DATA_TYPES = opts(['string', 'Text'], ['number', 'Number'], ['boolean', 'True/false'], ['node_ref', 'Step']);
/** The verdict of a step that declares none. */
const PLAIN_VERDICT: Partial<Record<string, string>> = { agent: 'done', shell: 'ok' };
/** The checkout an agent works in. */
const PLACES = opts(['worktree', 'Own worktree'], ['scratch', 'Scratch copy'], ['integration', 'Merged results'], ['shared', 'Your checkout']);

const NOTE = opts(['none', 'No note'], ['optional', 'Note optional'], ['required', 'Note required']);

/** An agent reference without the role instructions a step adds to it. */
function roleless(ref: unknown): unknown {
  if (typeof ref !== 'object' || ref === null) return ref;
  const { instructions: _i, instructions_file: _f, ...rest } = ref as AgentOverride;
  return Object.keys(rest).length > 1 ? rest : rest.use;
}

export class NodeFormModel extends FormModel {
  /** The step's id as the draft has it now. */
  node: string;
  /** Open agent panes: null while they are being listed. */
  panes: readonly PaneInfo[] | null = null;
  /** The last pane picked, with the provider running in it (null: not known). */
  private pick: { block: string; slot: string; provider: Provider | null } | null = null;
  private readonly o: NodeFormOptions;
  private readonly open = new Set<string>();
  /** The template shown with its variables explained. */
  private preview: string | null = null;
  /** How the command is shown: as its fields have it, until another way is chosen here. */
  private how: RunMode;
  /**
   * The command as each way of writing it had it when it was left, with what stands for it now: it comes
   * back only while the step still has just that, and is made anew of what was changed since.
   */
  private readonly wrote = new Map<RunMode, { had: Written; now: Written }>();
  /** What runs the script, as it was or as chosen here: `auto` and what it comes to look the same in the step. */
  private via = 'auto';
  /** Arguments and variables as they were typed, while they still say what the step has. */
  private readonly lines = new Map<string, string>();
  /** The agent step in whose worktree the command ran before it was sent elsewhere. */
  private tree: string | null = null;
  /**
   * What the command reported when its exit code was made to decide (`by`: the control that did it), with
   * all lines as they were and its own as they are `now`: it comes back with the way it was left.
   */
  private report: { by: 'role' | 'result_mode'; verdicts: unknown; data_schema: unknown; edges: RawEdge[]; now: RawEdge[] } | null = null;
  /** The step as it was when each place to run in was left, to come back to. */
  private readonly left = new Map<RunIn, RawNode>();
  /** The agent it had with each provider, likewise. */
  private readonly had = new Map<string, unknown>();
  /** The agent the last move or pick of a pane or step left it with: another one now was chosen since, and stays. */
  private given: unknown;
  /** The role it had after the last move, and the one written since, which goes along to every place. */
  private movedRole: ReturnType<typeof roleOf> = {};
  private newRole: ReturnType<typeof roleOf> | null = null;
  /** An agent was chosen since the last move, to be used with its own settings. */
  private asIs = false;
  /** The agent while it is only a default, which a picked pane replaces; null once one was chosen. */
  private unset: { agent: unknown } | null;

  constructor(doc: WorkflowDoc, id: string, o: NodeFormOptions) {
    super(doc);
    this.node = id;
    this.o = o;
    this.how = this.inferred();
    this.via = this.viaNow();
    this.unset = o.fresh ? { agent: structuredClone(this.n?.agent) } : null;
  }

  /** The pane picked in this form, to say how to bind it, while the step can run in it. Only its slot's name is ever saved. */
  get picked(): { block: string; slot: string } | null {
    const p = this.pick;
    if (!p || this.runIn !== 'pane' || (p.provider && p.provider !== this.agent?.provider)) return null;
    return { block: p.block, slot: p.slot };
  }

  get title(): string {
    return `${this.node} · ${KIND[this.n?.type ?? 'start']}`;
  }

  get start(): string {
    const t = this.n?.type;
    if (t === 'agent') return { new: 'agent', pane: 'run_in', reuse: 'session' }[this.runIn];
    if (t === 'gate') return `label:${this.gateChoices()[0]?.id}`;
    if (t === 'shell') return { inline: 'cmd', script: 'script', args: 'prog' }[this.runMode];
    return ({ report: 'template', join: 'mode', wait: 'signal', end: 'outcome' } as Record<string, string>)[t ?? ''] ?? 'id';
  }

  get remove(): string | null {
    return this.n?.type === 'start' ? null : 'Delete step';
  }

  private get n(): RawNode | undefined {
    return this.draft.node(this.node);
  }

  private get agent(): AgentDefinition | undefined {
    return this.draft.agentOf(this.node);
  }

  get runIn(): RunIn {
    if (this.n?.target === 'attach') return 'pane';
    return parseSession(this.n?.session as string | undefined).kind === 'reuse' ? 'reuse' : 'new';
  }

  // --- rows -------------------------------------------------------------------

  protected build(): FormRow[] {
    const n = this.n;
    if (!n) return [row('', info('this step is gone: it was deleted in the file'))];
    const rows = [row('Step name', text('id', n.id, { width: 34 }))];
    switch (n.type) {
      case 'agent':
        rows.push(...this.agentRows(n));
        break;
      case 'shell':
        rows.push(...this.commandRows(n), row('Use', pills('role', say(n.role ?? 'normal'), opts(['normal', 'Any command'], ['test', 'Test'], ['land', 'Land']))));
        rows.push(
          ...this.resultRows(n),
          ...this.whereRows(n),
          ...(this.reports(n) ? this.outcomeRows(n) : [...this.port('If it works', 'ok'), ...this.port('If it fails', 'fail')]),
          ...(this.reports(n) ? this.dataRows(n) : []),
          ...this.section('more', 'Advanced', this.extras(n), [
            row('Time limit', text('timeout_sec', n.timeout_sec, { placeholder: '600', width: 8 }), info('seconds')),
            ...this.area('Environment', 'env', this.kept('env', n), { placeholder: '(none) NAME=value, one per line' }),
            this.labelRow(n),
          ]),
        );
        break;
      case 'gate':
        rows.push(...this.gateRows(n));
        break;
      case 'join': {
        rows.push(row('Waits for', pills('mode', say(n.mode ?? 'all'), opts(['all', 'Every line in'], ['dispatched', 'Only the branches started']))));
        if (n.mode === 'dispatched' || n.dispatcher !== undefined) rows.push(row('Started by', { kind: 'pick', key: 'dispatcher', value: say(n.dispatcher ?? ''), placeholder: '(pick the step that starts them)' }));
        rows.push(...this.port('Then', 'out'), ...this.section('more', 'Advanced', '', [this.labelRow(n)]));
        break;
      }
      case 'wait':
        rows.push(
          row('Waits for', text('signal', n.signal, { placeholder: 'deploy.finished', width: 34 }), info('a name for what happens outside')),
          row('', info('rex-wf signal tells the step that it has happened; rex-wf status shows the exact command')),
          row('Time limit', text('timeout_sec', n.timeout_sec, { placeholder: '0', width: 8 }), info('seconds; 0: as long as it takes')),
          ...this.dataRows(n),
          ...this.port('When received', 'received'),
          ...this.port('If timed out', FAILURE_PORT.wait!, [], n.timeout_sec ? [] : [info('only with a time limit')]),
          this.labelRow(n),
        );
        break;
      case 'report':
        rows.push(...this.area('Report', 'template', n.template), ...this.port('Then', 'out'), ...this.section('more', 'Advanced', '', [this.labelRow(n)]));
        break;
      case 'end':
        rows.push(row('The run is', pills('outcome', say(n.outcome ?? 'completed'), opts(['completed', 'Completed'], ['stopped', 'Stopped'], ['failed', 'Failed']))), this.labelRow(n));
        break;
      case 'start':
        rows.push(...this.port('Then', 'out'), this.labelRow(n));
    }
    return rows;
  }

  // --- commands ---------------------------------------------------------------

  private inferred(): RunMode {
    const argv = argvOf(this.n ?? {});
    return !argv ? 'inline' : isScriptCall(argv) ? 'script' : 'args';
  }

  get runMode(): RunMode {
    // The file may have been changed to the other field under the form.
    return (this.how === 'inline') === !argvOf(this.n ?? {}) ? this.how : this.inferred();
  }

  /** Which of the ways to run a script the step has. */
  private viaNow(): string {
    const argv = argvOf(this.n ?? {});
    const c = argv && scriptCall(argv);
    if (!c?.script) return this.via; // an empty path has no place for it
    const auto = this.autoVia(c.script, this.n!);
    return c.via === (this.via === 'auto' ? auto : this.via) ? this.via : c.via === auto ? 'auto' : c.via;
  }

  /** Where `argv` starts to be arguments: past the program, or past the script and what runs it. */
  private argsAt(argv: readonly string[]): number {
    return this.runMode === 'script' && scriptCall(argv).via ? 2 : 1;
  }

  /** The text of `args` or `env`: as typed here, while the step still has just that. */
  private kept(key: 'args' | 'env', n: RawNode): string {
    const typed = this.lines.get(key);
    const argv = argvOf(n) ?? [];
    const has = key === 'args' ? argv.slice(this.argsAt(argv)) : (n.env ?? {});
    if (typed !== undefined && isDeepStrictEqual(key === 'args' ? parseArgs(typed) : parseEnv(typed), has)) return typed;
    return key === 'args' ? argsText(has as string[]) : envText(has);
  }

  private commandRows(n: RawNode): FormRow[] {
    const mode = this.runMode;
    const rows = [row('Run', pills('how', mode, MODES)), ...this.notTaken(n)];
    if (mode === 'inline') return [...rows, ...this.area('Command', 'cmd', n.cmd)];
    const argv = argvOf(n)!;
    if (mode === 'args') rows.push(row('Program', text('prog', argv[0], { placeholder: 'npm', width: 34 }), button('var:prog', '+ Insert variable')));
    else {
      const { via, script } = scriptCall(argv);
      const now = this.viaNow();
      const known = VIA.some((o) => o.value === now) ? VIA : [...VIA, { value: now, label: now }];
      rows.push(row('Script file', text('script', script, { placeholder: 'scripts/check.sh', width: 34 }), { kind: 'pick', key: 'pick:script', value: '' }));
      // Nothing of the repository is in the folders that a run makes.
      if (['run', 'iteration'].includes(say(n.cwd)) && script && !/^(\/|\{\{)/.test(script)) rows.push(row('', info(`looked for in the folder it runs in; the repository's is {{run.repo}}/${script}`)));
      rows.push(row('Run with', pills('via', now, known), ...(now === 'auto' && script ? [info(via ? `runs with ${via}` : 'runs by itself: it needs a #! line and chmod +x')] : [])));
    }
    rows.push(...this.area('Arguments', 'args', this.kept('args', n), { placeholder: '(none) one per line, without quotes' }));
    return rows;
  }

  /** The folder of the repository that relative paths of the command start from; null: not in the repository. */
  private from(n: RawNode): string | null {
    return ['run', 'iteration'].includes(say(n.cwd)) ? null : typeof n.subdir === 'string' ? `${n.subdir.replace(/\/+$/, '')}/` : '';
  }

  /** What `auto` runs `script` with ('': itself). */
  private autoVia(script: string, n: RawNode): string {
    const repo = /^\{\{\s*run\.repo\s*\}\}\/(.*)$/.exec(script)?.[1];
    const from = this.from(n);
    const file = repo ?? (from === null ? null : `${script.startsWith('/') ? '' : from}${script.replace(/^(\.\/+)+/, '')}`);
    return file && !file.includes('{{') && this.o.runsItself?.(file) ? '' : (interpreterFor(script) ?? '');
  }

  private whereRows(n: RawNode): FormRow[] {
    const sub = row('Subfolder', text('subdir', n.subdir, { placeholder: '(none)', width: 34 }));
    if (n.role === 'test') return [{ ...row('Runs in', info('the merged results: its exit code decides whether they can land')), about: ['cwd'] }, sub];
    if (n.role === 'land') return [{ ...row('Runs in', info('your repository, once a gate approved it')), about: ['cwd', 'subdir'] }];
    const cwd = parseCwd(n.cwd);
    return [
      row('Runs in', pills('cwd', cwd.kind, CWDS)),
      ...(cwd.kind === 'worktree' ? [row('', info('the worktree of'), { kind: 'pick', key: 'tree', value: cwd.node }, info('(never while it works there)'))] : []),
      sub,
    ];
  }

  /** Whether the command reports its verdict and data itself. */
  private reports(n: RawNode): boolean {
    return n.type === 'shell' && n.result_mode === 'json' && (n.role ?? 'normal') === 'normal';
  }

  private resultRows(n: RawNode): FormRow[] {
    if (n.role === 'test' || n.role === 'land') {
      // A file may have what these cannot: then this is where it goes away.
      const more = (n.result_mode ?? 'exit_code') !== 'exit_code' || n.verdicts !== undefined || n.data_schema !== undefined;
      const always = row('Result', info('its exit code, always'), ...(more ? [button('clear:result', '✕ Drop its verdicts and data')] : []));
      return [{ ...always, about: ['result_mode', 'verdicts', 'data_schema', 'outs'] }];
    }
    const pick = row('Result', pills('result_mode', say(n.result_mode ?? 'exit_code'), RESULTS));
    if (!this.reports(n)) return [{ ...pick, about: ['verdicts', 'data_schema', 'outs'] }];
    return [pick, row('', info('before it exits with 0, it writes { "verdict": "…", "data": {…}, "summary": "…" } to the file $WF_RESULT_FILE'))];
  }

  private dataRows(n: RawNode): FormRow[] {
    // Not written as fields at all. What it was meant to be only its author knows: nothing here writes over it unasked.
    if (n.data_schema !== undefined && !isRecord(n.data_schema)) return this.also([row('Data', info('the file has something else than data fields here'), button('clear:data', '✕ Drop it'))], 'data_schema');
    const fields = Object.entries(rawData(n));
    const rows = fields.map(([k, f], i) =>
      row(i ? '' : 'Data', text(`data:${k}`, k, { width: 20, minWidth: 16 }), pills(`dtype:${k}`, say(f.type), DATA_TYPES), ...(Array.isArray(f.of) ? [info(`one of ${f.of.map(say).join(', ')}`)] : []), button(`undata:${k}`, '✕')),
    );
    rows.push(row(fields.length ? '' : 'Data', button('add:data', '+ Add data field'), ...(fields.length ? [] : [info(`later steps read it as {{nodes.${n.id}.data.…}}`)])));
    return this.also(rows, 'data_schema');
  }

  /** The exit code decides from now on (`f` sees to that). What the command reported is kept here. */
  private byExitCode(d: WorkflowDoc, by: 'role' | 'result_mode', f: () => void): void {
    const n = d.node(this.node)!;
    const was = this.reports(n) ? structuredClone({ verdicts: n.verdicts, data_schema: n.data_schema, edges: d.json.edges }) : null;
    f();
    if (was) this.report = { by, ...was, now: structuredClone(this.mine(d.json.edges)) };
  }

  /** Those of `edges` that leave this step. */
  private mine(edges: readonly RawEdge[]): RawEdge[] {
    return edges.filter((e) => nodeOf(e) === this.node);
  }

  /** What was kept of the command names the step as it was called then: it is `to` now. */
  private renamed(from: string, to: string): void {
    const r = this.report;
    if (!r || from === to) return;
    const id = (x: unknown) => (x === from ? to : x);
    const edges = (es: RawEdge[]) =>
      es.map((e) => {
        const { node, port } = parseEdgeFrom(e.from);
        return { ...e, from: `${id(node)}.${port}`, to: id(e.to) as string, ...(e.on_exhausted === undefined ? {} : { on_exhausted: id(e.on_exhausted) as string }) };
      });
    // Fields that name steps may name this one.
    const fields = Object.entries(isRecord(r.data_schema) ? r.data_schema : {}).map(([k, f]) => [k, isRecord(f) && f.type === 'node_ref' && Array.isArray(f.of) ? { ...f, of: f.of.map(id) } : f]);
    this.report = { ...r, edges: edges(r.edges), now: edges(r.now), ...(fields.length ? { data_schema: Object.fromEntries(fields) } : {}) };
  }

  /** The command reports itself, as it did before; its verdicts and lines too, unless one of its lines was changed since. */
  private byReport(d: WorkflowDoc): void {
    const id = this.node;
    d.setResultMode(id, 'json');
    const r = this.report;
    this.report = null;
    if (!r) return;
    if (r.data_schema !== undefined) d.setNodeField(id, 'data_schema', r.data_schema);
    if (!isDeepStrictEqual(this.mine(d.json.edges), r.now)) return;
    if (r.verdicts !== undefined) d.setNodeField(id, 'verdicts', r.verdicts);
    // In the places they had, among the lines of other steps as those are now.
    const others = new Map(d.json.edges.filter((e) => nodeOf(e) !== id).map((e) => [edgeId(e), e]));
    const edges = r.edges.flatMap((e) => {
      if (nodeOf(e) === id) return d.node(e.to) ? [e] : [];
      const now = others.get(edgeId(e));
      others.delete(edgeId(e));
      return now ? [now] : [];
    });
    d.adopt({ ...d.json, edges: [...edges, ...others.values()] });
  }

  private extras(n: RawNode): string {
    const vars = Object.keys((n.env ?? {}) as object).length;
    return [n.timeout_sec === undefined ? '' : `${say(n.timeout_sec)} s`, vars ? `${vars} variable${vars > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
  }

  /** Write the command another way. What the way it leaves had comes back with it, unless it was changed since. */
  private rewrite(d: WorkflowDoc, to: RunMode): void {
    const from = this.runMode;
    if (from === to) return;
    const n = d.node(this.node)!;
    const was: Written = structuredClone({ cmd: n.cmd, argv: n.argv });
    const still = (w: { had: Written; now: Written } | undefined) => (w && isDeepStrictEqual(w.now, was) ? w.had : undefined);
    // A script file is a command with arguments too.
    const had = still(this.wrote.get(to)) ?? (to === 'args' ? still(this.wrote.get('script')) : undefined);
    const made = had ?? this.rewritten(n, to);
    // Ways left earlier that this one stood for are what the new one stands for as well.
    for (const w of this.wrote.values()) if (isDeepStrictEqual(w.now, was)) w.now = made;
    this.wrote.set(from, { had: was, now: made });
    d.setNodeField(this.node, 'cmd', made.cmd);
    d.setNodeField(this.node, 'argv', structuredClone(made.argv));
    this.how = to;
    this.via = 'auto';
    if (d === this.draft) this.via = this.viaNow();
    this.lines.delete('args');
  }

  /**
   * The command of `n` written the way `to`; an empty one where it would not be the same command. That is so
   * for one with variables: in an inline script their values are read by a shell, as arguments they never are.
   */
  private rewritten(n: RawNode, to: RunMode): Written {
    const argv = argvOf(n);
    if (to === 'inline') return { cmd: argv?.[0] && !argv.some((a) => a.includes('{{')) ? commandText({ argv }) : '', argv: undefined };
    const words = argv ?? plainWords(say(n.cmd ?? ''));
    return { cmd: undefined, argv: words?.[0] && (to === 'args' || isScriptCall(words)) ? words : [''] };
  }

  /** Why the command is empty now, while the one that it was before can still come back. */
  private notTaken(n: RawNode): FormRow[] {
    const now = { cmd: n.cmd, argv: n.argv };
    if (say(argvOf(n)?.[0] ?? n.cmd ?? '') !== '') return [];
    const old = [...this.wrote].find(([, w]) => isDeepStrictEqual(w.now, now) && !!(argvOf(w.had)?.[0] ?? w.had.cmd));
    if (!old) return [];
    const [from, { had }] = old;
    const back = `${MODES.find((o) => o.value === from)!.label} still has it`;
    const vars = (argvOf(had) ?? [say(had.cmd ?? '')]).some((t) => t.includes('{{'));
    const why = !vars || (from !== 'inline' && this.runMode !== 'inline') ? 'the command as it was cannot be written this way' : from === 'inline' ? 'not taken over: each variable would be one argument here, whatever is in it' : 'not taken over: a shell would read the values of its variables as part of the command';
    return [row('', info(`${why} · ${back}`))];
  }

  /** The parts of `argv`: the program, the script, what runs it, the arguments. */
  private writeArgv(d: WorkflowDoc, key: string, value: string): void {
    const n = d.node(this.node)!;
    const argv = argvOf(n);
    if (!argv) throw new Error('this step has an inline script now');
    const t = value.trim();
    const set = (next: string[]) => d.setNodeField(this.node, 'argv', next);
    if (key === 'args') return set([...argv.slice(0, this.argsAt(argv)), ...parseArgs(value)]);
    if (key === 'prog') {
      if (t.startsWith('-')) throw new Error('the program to run: options go under Arguments');
      return set([t, ...argv.slice(1)]);
    }
    const c = scriptCall(argv);
    const script = key === 'script' ? t : c.script;
    if (script.startsWith('~')) throw new Error('no shell reads this path, so ~ is not your home here: write it out');
    const via = key === 'via' ? value : this.viaNow();
    if (key === 'via') this.via = value;
    set(scriptArgv({ via: via === 'auto' ? this.autoVia(script, n) : via, script, args: c.args }));
  }

  private labelRow(n: RawNode): FormRow {
    return row('Title', text('label', n.label, { placeholder: `(${n.id})`, width: 34 }));
  }

  private section(key: string, label: string, summary: string, rows: FormRow[]): FormRow[] {
    const open = this.open.has(key);
    const head = row('', { kind: 'section', key: `sec:${key}`, label, open, summary: open ? '' : summary });
    // A problem in a closed section shows on its heading.
    return open ? [head, ...rows] : [{ ...head, about: rows.flatMap(keysOf) }];
  }

  /** Several lines of text with the buttons that go with them. */
  private area(label: string, key: string, value: unknown, o: { plain?: boolean; placeholder?: string; extra?: Item[] } = {}): FormRow[] {
    const buttons: Item[] = [
      ...(o.plain ? [] : [button(`var:${key}`, '+ Insert variable'), button(`preview:${key}`, this.preview === key ? 'Hide preview' : 'Preview')]),
      ...(this.o.canEdit ? [button(`editor:${key}`, 'Open in $EDITOR')] : []),
      ...(o.extra ?? []),
    ];
    const rows: FormRow[] = [row(label, { kind: 'area', key, value: say(value), ...(o.placeholder ? { placeholder: o.placeholder } : {}) })];
    if (buttons.length) rows.push(row('', ...buttons));
    if (this.preview === key) rows.push(row('', info(this.explained(say(value), key))));
    return rows;
  }

  /** The template as the step will read it, each variable replaced by what it stands for. */
  private explained(t: string, key: string): string {
    let refs: Reference[];
    try {
      refs = this.draft.references(this.node, key);
    } catch (e) {
      return (e as Error).message;
    }
    let out = '';
    let at = 0;
    for (const s of parseTemplate(t)) {
      const raw = t.slice(s.start, s.end);
      const ref = s.ok ? refs.find((r) => r.text === `{{${s.raw}}}`) : undefined;
      out += t.slice(at, s.start) + (ref ? `‹${ref.detail}›` : `‹✗ ${raw} is nothing this step can use›`);
      at = s.end;
    }
    return (out + t.slice(at)).trim() || '(empty)';
  }

  /** Whether the step itself sets this setting of its agent. */
  private own(k: string): boolean {
    const ref = this.n?.agent;
    return typeof ref === 'object' && ref !== null && (ref as Record<string, unknown>)[k] !== undefined;
  }

  /** Where a setting comes from, and the way back to the shared one. */
  private origin(k: 'native' | 'model' | 'effort' | 'mode' | 'instructions'): Item[] {
    if (!this.agent) return [];
    if (this.own(k) || (k === 'instructions' && this.own('instructions_file'))) return [info('overridden', 'accent'), button(`reset:${k}`, 'Reset')];
    return [info('inherited')];
  }

  private agentRows(n: RawNode): FormRow[] {
    const def = this.agent;
    const where = this.runIn;
    const rows = [row('Run in', pills('run_in', where, opts(['new', 'New pane'], ['pane', 'Existing pane'], ['reuse', 'Reuse earlier step'])))];
    if (where === 'reuse') {
      const from = parseSession(n.session as string).kind === 'reuse' ? say(n.session).slice('reuse:'.length) : '';
      rows.push(row('Earlier step', { kind: 'pick', key: 'session', value: from, placeholder: '(pick a step)' }));
      rows.push({ ...row('', info(`it works on in the pane and checkout of ${from}, with its agent${def ? ` (${this.settings(def)})` : ''}`)), about: ['workspace', 'agent', 'provider', 'native', 'model', 'effort', 'mode'] });
    } else {
      if (where === 'pane') rows.push(...this.paneRows(n));
      rows.push(...this.whoRows(n, def, where === 'pane'));
    }
    rows.push(...this.area('Task', 'prompt', n.prompt));
    const role = def?.instructions ?? '';
    const file = def?.instructions_file;
    rows.push(
      ...this.section('role', 'Role instructions', file ? `from ${file}` : (role.split('\n')[0] || 'none'), [
        ...this.area('Role', 'instructions', role, { plain: true, placeholder: file ? `(from ${file}; write here to replace it)` : '(none)', extra: this.origin('instructions') }),
      ]),
      ...this.section('outs', 'Outputs & routing', this.routes(), this.outcomeRows(n)),
    );
    if (where === 'new') rows.push(...this.section('place', 'Workspace & conversation', `${PLACES.find((o) => o.value === (n.workspace ?? 'worktree'))?.label ?? n.workspace} · ${n.session && n.session !== 'new' ? n.session : 'new conversation'}`, this.placeRows(n)));
    rows.push(...this.section('more', 'Re-entry & advanced', '', this.moreRows(n)));
    return rows;
  }

  private settings(def: AgentDefinition): string {
    return [def.provider, def.native, def.model, def.effort].filter(Boolean).map(say).join(' · ');
  }

  private whoRows(n: RawNode, def: AgentDefinition | undefined, attach: boolean): FormRow[] {
    const name = n.agent ? agentRefName(n.agent as AgentRef) : '';
    const source = this.draft.agentSource(name);
    const rows = [row('Agent', { kind: 'pick', key: 'agent', value: name, placeholder: '(pick one)' }, ...(source ? [info(source === 'library' ? 'from the project library' : "this workflow's")] : []))];
    if (def) rows.push(row('', button('saveAgent', 'Save as reusable'), ...(source === 'library' ? [button('copyAgent', 'Duplicate'), button('editAgent', 'Edit for every step')] : [])));
    rows.push(row('Provider', pills('provider', def?.provider ?? null, PROVIDER_PILLS)));
    // A setting that cannot stand on an attached step shows only while it is there, to be reset.
    const show = (k: (typeof SPAWN_ONLY)[number]) => !!def && (!attach || this.own(k));
    if (show('native')) rows.push(row(nativeWord(def!.provider).replace(/^./, (c) => c.toUpperCase()), text('native', def!.native, { placeholder: '(none)', width: 20 }), { kind: 'pick', key: 'pick:native', value: '' }, ...this.origin('native')));
    if (show('model')) rows.push(row('Model', text('model', def!.model, { placeholder: '(provider default)', width: 20 }), { kind: 'pick', key: 'pick:model', value: '' }, ...this.origin('model')));
    const efforts = effortsOf(def?.provider);
    if (show('effort')) {
      const plain = this.draft.agents()[name]?.effort === undefined;
      const known = [...(plain ? [{ value: '', label: 'default' }] : []), ...efforts.map((e) => ({ value: e, label: e }))];
      rows.push(efforts.length ? row('Effort', pills('effort', def!.effort ?? '', known), ...this.origin('effort')) : { ...row('Effort', info(`set in the ${def!.provider} ${nativeWord(def!.provider)}`), ...(this.own('effort') ? this.origin('effort') : [])), about: ['effort'] });
    }
    if (show('mode')) rows.push(row('Permissions', pills('mode', def!.mode ?? 'auto', PERMISSIONS), ...this.origin('mode')));
    return rows;
  }

  private paneRows(n: RawNode): FormRow[] {
    const rows: FormRow[] = [];
    if (this.panes === null) rows.push(row('Open panes', info('looking for agent panes…')));
    else if (!this.panes.length) rows.push(row('Open panes', info('none: start an agent (claude, codex, agy) in a Rex pane, or name the slot now and choose a pane when you run it'), button('panes', 'Refresh')));
    else {
      this.panes.forEach((p, i) => rows.push(row(i ? '' : 'Open panes', { kind: 'option', key: `pane:${p.block_id}`, value: this.picked?.block === p.block_id, label: [p.session_label ?? p.session_id, p.label, paneAgent(p), p.state].join(' · ') })));
      rows.push(row('', button('panes', 'Refresh')));
    }
    rows.push(row('Slot name', text('slot', n.slot, { placeholder: n.id, width: 34 }), info('you choose its pane when you run it')));
    return rows;
  }

  private placeRows(n: RawNode): FormRow[] {
    const s = parseSession(n.session as string | undefined);
    return [
      row('Works in', pills('workspace', say(n.workspace ?? 'worktree'), PLACES)),
      row('Conversation', pills('talk', s.kind === 'fork' ? 'fork' : 'new', opts(['new', 'New'], ['fork', 'Copy of an earlier step'])), ...(s.kind === 'fork' ? [{ kind: 'pick' as const, key: 'session', value: s.target }] : [])),
      ...(s.kind === 'fork' ? [] : [{ label: '', items: [], about: ['session'] }]),
    ];
  }

  private moreRows(n: RawNode): FormRow[] {
    return [
      row('On a next pass', pills('on_reentry', say(n.on_reentry ?? 'continue'), opts(['continue', 'Continue the conversation'], ['fresh', 'Start afresh']))),
      ...this.area('Task then', 'reentry_prompt', n.reentry_prompt, { placeholder: '(the same task)' }),
      row('Also writes', { kind: 'check', key: 'writes_brief', value: n.writes_brief === true, label: 'a brief for the later steps' }, { kind: 'check', key: 'notes', value: n.notes === true, label: 'notes.md' }),
      row('Must deliver', text('requires_files', Array.isArray(n.requires_files) ? n.requires_files.map(say).join(', ') : '', { placeholder: '(no extra files)', width: 34 }), info('files, with commas')),
      row('Quiet after', text('quiet_after_sec', n.quiet_after_sec, { placeholder: '600', width: 8 }), info('seconds without output')),
      this.labelRow(n),
    ];
  }

  /** `done → review · error → fix`, for the closed section. */
  private routes(): string {
    return this.draft.json.edges.filter((e) => nodeOf(e) === this.node).map((e) => `${parseEdgeFrom(e.from).port} → ${e.to}`).join(' · ');
  }

  /** Where output `port` goes: a line per destination, and what a loop does. `head` stands before the first. */
  private port(label: string, port: string, head: Item[] = [], tail: Item[] = []): FormRow[] {
    const edges = this.draft.json.edges.filter((e) => e.from === `${this.node}.${port}`);
    const main = this.draft.ports(this.node)[0] === port;
    const none = main || head.length ? '(pick a step)' : '(nothing: it waits for you)';
    const more = edges.length ? [button(`also:${port}`, '+')] : [];
    const rows: FormRow[] = [];
    if (!edges.length) rows.push({ ...row(label, ...head, info('→'), { kind: 'pick', key: `new:${port}`, value: '', placeholder: none }, ...tail), about: [`out:${port}`] });
    edges.forEach((e, i) => {
      const id = edgeId(e);
      const to: Item[] = [info('→'), { kind: 'pick', key: `to:${id}`, value: e.to }];
      const one = row(i ? '' : label, ...(i ? [info('and')] : head), ...to, ...(i === edges.length - 1 ? more : []), ...(i ? [] : tail));
      rows.push({ ...one, about: i ? [`line:${id}`] : [`line:${id}`, `out:${port}`] });
      if (e.loop) rows.push(row('', ...this.loopItems(e)));
    });
    return rows;
  }

  private verdicts(): Record<string, Partial<VerdictSpec>> {
    return rawVerdicts(this.n) ?? { [PLAIN_VERDICT[this.n!.type]!]: {} };
  }

  private outcomeRows(n: RawNode): FormRow[] {
    const v = Object.entries(this.verdicts());
    const shell = n.type === 'shell';
    const rows = v.flatMap(([name, spec], i) => {
      const needs = [spec.requires_files, spec.requires_data].flatMap((x) => (Array.isArray(x) ? x : []));
      return [
        ...this.port(i ? '' : shell ? 'Verdicts' : 'It can say', name, [text(`name:${name}`, name, { width: 14 })], [
          // A command always has just one verdict.
          ...(v.length > 1 && !shell ? [{ kind: 'check' as const, key: `only:${name}`, value: spec.exclusive === true, label: 'exclusive' }] : []),
          ...(v.length > 1 ? [button(`drop:${name}`, '✕')] : []),
        ]),
        ...(needs.length ? [row('', info(`with ${needs.map(say).join(', ')}`))] : []),
      ];
    });
    rows.push(row('', button('add:out', shell ? '+ Add verdict' : '+ Add outcome')));
    return [...this.also(rows, 'outs', 'verdicts', ...(shell ? [] : ['data_schema'])), ...this.port('If it fails', FAILURE_PORT[n.type]!)];
  }

  /** `rows`, with the problems of `keys` on the first of them. */
  private also([first, ...rest]: FormRow[], ...keys: string[]): FormRow[] {
    return [{ ...first!, about: [...(first!.about ?? []), ...keys] }, ...rest];
  }

  private gateChoices(n = this.n): GateChoice[] {
    return Array.isArray(n?.choices) ? (n.choices as GateChoice[]) : DEFAULT_GATE_CHOICES;
  }

  private gateRows(n: RawNode): FormRow[] {
    const cs = this.gateChoices();
    const show = (Array.isArray(n.show) ? n.show : []) as GateShow[];
    const rows = cs.flatMap((c, i) => [
      ...this.port(`Choice ${i + 1}`, c.id, [text(`label:${c.id}`, c.label, { width: 18 })], cs.length > 1 ? [button(`drop:${c.id}`, '✕')] : []),
      row('', pills(`note:${c.id}`, c.note ?? 'none', NOTE), info('key'), text(`key:${c.id}`, c.key, { width: 3 }), info('port'), text(`name:${c.id}`, c.id, { width: 14 }), { kind: 'check', key: `confirm:${c.id}`, value: c.confirm === true, label: 'ask twice' }),
    ]);
    rows.push(row('', button('add:out', '+ Add choice')));
    return [
      ...this.also(rows, 'outs', 'choices'),
      { ...row('Shows', { kind: 'check', key: 'diff', value: show.includes('integration_diff'), label: 'the merged changes' }), about: ['show'] },
      ...show.flatMap((s, i) => (typeof s === 'object' ? [row('', { kind: 'pick', key: `shown:${i}`, value: s.node }, pills(`part:${i}`, s.artifact ?? 'output', opts(['output', 'Output'], ['diff', 'Changes'], ['log', 'Log'])), button(`unshow:${i}`, '✕'))] : [])),
      row('', { kind: 'pick', key: 'shown:', value: '', placeholder: "+ Show a step's result" }),
      ...this.section('more', 'Advanced', '', [row('Confirm text', text('confirm_label', n.confirm_label, { placeholder: "(the choice's own)", width: 34 }), button('var:confirm_label', '+ Insert variable')), this.labelRow(n)]),
    ];
  }

  // --- edits ------------------------------------------------------------------

  protected write(d: WorkflowDoc, key: string, value: string): void {
    if (this.writeLine(d, key, value)) return;
    const id = this.node;
    const n = d.node(id);
    if (!n) throw new Error('this step is gone');
    /** A field of the step; what says the default goes. */
    const field = (k: string, v: unknown, dflt?: unknown) => {
      d.setNodeField(id, k, v === dflt || v === '' ? undefined : v);
      const bad = WorkflowNodeSchema.safeParse(d.node(id)).error?.issues.find((i) => i.path[0] === k);
      if (bad) throw new Error(bad.message);
    };
    const count = (k: string, min: number) => {
      const t = value.trim();
      if (t && (!/^\d+$/.test(t) || Number(t) < min)) throw new Error(`a whole number${min ? ` ≥ ${min}` : ''}, or empty`);
      field(k, t ? Number(t) : undefined);
    };
    const [kind, rest] = key.includes(':') ? split(key) : ['', ''];
    switch (kind) {
      case 'to':
        return void d.route(rest, id, portOf(rest), value || null);
      case 'new':
      case 'also':
        return void (value && d.route(null, id, rest, value));
      case 'name':
        return d.renamePort(id, rest, value.trim());
      case 'reset':
        d.setAgentSetting(id, rest as 'model', undefined);
        if (rest === 'instructions') d.setAgentSetting(id, 'instructions_file', undefined);
        return;
      case 'pick':
        if (rest === 'script') return this.writeArgv(d, 'script', value);
        return d.setAgentSetting(id, rest as 'model', value || undefined);
      case 'only':
      case 'drop':
      case 'label':
      case 'note':
      case 'key':
      case 'confirm':
        return this.writeOutcome(d, kind, rest, value);
      case 'shown':
      case 'part':
      case 'unshow':
        return this.writeShow(d, kind, rest, value);
      case 'pane':
        return this.usePane(d, rest);
      case 'data':
        return d.renameData(id, rest, value.trim());
      case 'undata':
        return d.dropData(id, rest);
      case 'clear':
        if (rest === 'data') return d.setNodeField(id, 'data_schema', undefined);
        return d.setResultMode(id, 'exit_code');
      case 'dtype': {
        const { of, ...f } = rawData(n)[rest]!;
        // The texts or steps to choose from mean nothing for another type.
        const kept = of !== undefined && f.type === value ? { of } : {};
        return d.setNodeField(id, 'data_schema', { ...(n.data_schema as object), [rest]: { ...f, type: value, ...kept } });
      }
    }
    switch (key) {
      case 'id':
        if (!NODE_ID_RE.test(value.trim())) throw new Error('lower-case letters, digits and _, starting with a letter');
        return d.renameNode(id, value.trim());
      case 'prompt':
      case 'cmd':
      case 'template':
        return d.setNodeField(id, key, value); // empty is a problem to show, not a field to drop
      case 'signal': {
        const name = value.trim();
        if (!SIGNAL_NAME_RE.test(name)) throw new Error(name ? 'up to 64 letters, digits and . _ : -, starting with a letter or digit' : 'a signal needs a name');
        return d.setNodeField(id, key, name);
      }
      case 'timeout_sec':
        if (n.type !== 'wait') return count(key, 1);
        count(key, 0);
        if (d.node(id)![key] === 0) d.setNodeField(id, key, undefined); // that is what it is without one
        return;
      case 'quiet_after_sec':
        return count(key, 0);
      case 'requires_files': {
        const files = value.split(/[,\s]+/).filter(Boolean);
        return field(key, files.length ? files : undefined);
      }
      case 'writes_brief':
      case 'notes':
        return field(key, value ? true : undefined);
      case 'workspace':
        if (value !== 'scratch') d.setNodeField(id, 'at', undefined);
        if (value !== 'worktree') d.setNodeField(id, 'refresh', undefined);
        return field(key, value, 'worktree');
      case 'role':
        if (value !== 'normal') return this.byExitCode(d, 'role', () => field(key, value, 'normal'));
        field(key, value, 'normal');
        if (this.report?.by === 'role') this.byReport(d);
        return;
      case 'result_mode':
        if (value !== 'json') return this.byExitCode(d, 'result_mode', () => d.setResultMode(id, 'exit_code'));
        return n.result_mode === 'json' ? undefined : this.byReport(d);
      case 'how':
        return this.rewrite(d, value as RunMode);
      case 'prog':
      case 'script':
      case 'via':
      case 'args':
        return this.writeArgv(d, key, value);
      case 'env': {
        const env = parseEnv(value);
        return field(key, Object.keys(env).length ? env : undefined);
      }
      case 'subdir':
        return field(key, value.trim().replace(/^\.\/+/, '').replace(/\/+$/, '') || (value.trim().startsWith('/') ? '/' : ''));
      case 'cwd': {
        const was = parseCwd(n.cwd);
        if (was.kind === value) return;
        if (was.kind === 'worktree') this.tree = was.node;
        if (value !== 'worktree') return field(key, value, 'repo');
        const all = d.worktreeChoices(id);
        const to = all.find((c) => c.node === this.tree) ?? all.find((c) => c.before);
        if (!to) throw new Error('no agent step before this one has a worktree of its own');
        return field(key, `worktree:${to.node}`);
      }
      case 'tree':
        return field('cwd', `worktree:${value}`);
      case 'on_reentry':
        return field(key, value, 'continue');
      case 'outcome':
        return field(key, value, 'completed');
      case 'mode':
        if (n.type === 'agent') return d.setAgentSetting(id, 'mode', value);
        if (value === 'all') d.setNodeField(id, 'dispatcher', undefined);
        return field(key, value, 'all');
      case 'native':
      case 'model':
      case 'effort':
        return d.setAgentSetting(id, key, value.trim() || undefined);
      case 'instructions':
        // Emptied on purpose, the shared ones must not come back.
        return d.setAgentSetting(id, key, value || (this.inheritsRole(d) ? '' : undefined));
      case 'provider':
        return this.useProvider(d, value as Provider);
      case 'run_in':
        return this.moveTo(d, value as RunIn);
      case 'session':
        if (this.runIn !== 'reuse') return d.setNodeField(id, 'session', `fork:${value}`);
        d.reuseStep(id, value);
        this.given = structuredClone(d.node(id)!.agent);
        return;
      case 'talk':
        return this.talk(d, value);
      case 'slot': {
        const bad = d.slotConflict(id, value.trim() || id);
        if (bad) throw new Error(`${bad}: choose another name`);
        return field(key, value.trim());
      }
      case 'diff': {
        const show = ((n.show as GateShow[] | undefined) ?? []).filter((s) => s !== 'integration_diff');
        return this.setShow(d, value ? ['integration_diff', ...show] : show);
      }
      case 'add:out':
        return;
      case 'reentry_prompt':
      case 'confirm_label':
        return field(key, value); // as typed: a variable may go in after a space at its end
      default:
        return field(key, value.trim());
    }
  }

  protected override settled(key: string, value: string): void {
    if (key === 'id') {
      this.renamed(this.node, value.trim());
      this.node = value.trim();
    }
    if (key === 'slot') this.pick = null;
    if (key === 'args' || key === 'env') this.lines.set(key, value);
  }

  /** Another agent, chosen by the host's picker (`def`: added to the workflow where the name is new). */
  useAgent(name: string, def?: AgentDefinitionInput): void {
    this.fromHost(() => this.draft.useAgent(this.node, name, def));
    this.taken();
  }

  /**
   * The library agent `name` as it is, or (`keep`) with the settings this step has of its own, less those
   * that belong to a provider it no longer runs on.
   */
  useSavedAgent(name: string, o: { keep?: boolean } = {}): void {
    this.fromHost(() => {
      const ref = this.n!.agent as AgentRef;
      const was = this.agent?.provider;
      this.draft.useSavedAgent(this.node, name);
      if (!o.keep || typeof ref !== 'object') return;
      const { native: _n, model: _m, effort: _e, ...rest } = ref;
      const own = this.agent?.provider === was ? ref : rest;
      if (Object.keys(own).length > 1) this.draft.setNodeField(this.node, 'agent', { ...structuredClone(own), use: name });
    });
    if (!o.keep) this.taken();
  }

  /** The step has an agent as that one is: its own role is not one written here. */
  private taken(): void {
    this.asIs = true;
    this.movedRole = roleOf(this.agent);
  }

  private fromHost(f: () => void): void {
    this.settle();
    this.had.clear();
    this.draft.transact(null, f);
    this.unset = null;
  }

  /** The text of `key` as the draft has it; null when there is no such step. */
  textOf(key: string): string | null {
    if (!this.n) return null;
    if (key === 'args' || key === 'env') return this.kept(key, this.n);
    return key === 'instructions' ? (this.agent?.instructions ?? '') : String(this.n[key] ?? '');
  }

  private inheritsRole(d: WorkflowDoc): boolean {
    const shared = d.agents()[agentRefName((d.node(this.node)!.agent as AgentRef | undefined) ?? '')];
    return !!shared?.instructions || !!shared?.instructions_file;
  }

  /** Another provider, and back: what the step had with that one returns, but never looser permissions or an older role. */
  private useProvider(d: WorkflowDoc, provider: Provider): void {
    const id = this.node;
    const was = d.agentOf(id)?.provider;
    if (was === provider) return;
    const ref = structuredClone(d.node(id)!.agent);
    d.setAgentProvider(id, provider);
    const before = this.had.get(provider);
    if (before) {
      const now = d.agentOf(id)!;
      d.setNodeField(id, 'agent', before);
      const then = d.agentOf(id)!;
      if (now.mode === 'manual' && then.mode !== 'manual') d.setAgentSetting(id, 'mode', 'manual');
      d.setRole(id, now);
    }
    if (was) this.had.set(was, ref);
    this.unset = null;
  }

  /**
   * Where the step runs. What the place it leaves cannot keep comes back with it: its agent too, unless
   * another was chosen since, and never without asking for permission or without the role written since.
   */
  private moveTo(d: WorkflowDoc, to: RunIn): void {
    const from = this.runIn;
    if (from === to) return;
    const id = this.node;
    const was = structuredClone(d.node(id)!);
    const role = roleOf(d.agentOf(id));
    if (to === 'reuse') {
      const all = d.reuseChoices(id);
      const first = all.find((c) => !c.problem);
      if (!first) throw new Error(all[0] ? `no earlier step can be reused: ${all[0].problem}` : 'no earlier agent step runs before this one on every way to it');
      d.reuseStep(id, first.node);
    } else {
      if (from === 'reuse') d.setNodeField(id, 'session', undefined);
      d.setNodeField(id, 'target', to === 'pane' ? 'attach' : undefined);
    }
    const back = to === 'reuse' ? undefined : this.left.get(to);
    if (this.left.size && !isDeepStrictEqual(role, this.movedRole)) this.newRole = role;
    if (back) {
      const chosen = this.asIs || !isDeepStrictEqual(roleless(was.agent), roleless(this.given));
      for (const k of ['workspace', 'at', 'refresh', 'session', 'slot', ...(chosen ? [] : ['agent'])]) d.setNodeField(id, k, structuredClone(back[k]));
      const manual = back.agent ? resolveAgent(back.agent as AgentRef, d.agents())?.mode === 'manual' : false;
      if (chosen && !this.asIs && manual && to === 'new') d.setAgentSetting(id, 'mode', 'manual');
      if (!chosen && this.newRole) d.setRole(id, this.newRole);
    }
    this.left.set(from, was);
    this.given = structuredClone(d.node(id)!.agent);
    this.movedRole = roleOf(d.agentOf(id));
    this.asIs = false;
    this.had.clear();
    this.pick = null;
  }

  /** An open pane was picked: the step is named after it and runs on its provider. Its block id stays here. */
  private usePane(d: WorkflowDoc, block: string): void {
    const p = this.panes?.find((x) => x.block_id === block);
    if (!p) return;
    const id = this.node;
    const swaps = !!p.provider && p.provider !== d.agentOf(id)?.provider;
    if (p.provider && this.unset && isDeepStrictEqual(d.node(id)!.agent, this.unset.agent)) {
      d.useProvider(id, p.provider);
      this.unset = { agent: structuredClone(d.node(id)!.agent) };
      this.movedRole = roleOf(d.agentOf(id));
    } else if (p.provider) d.setAgentProvider(id, p.provider);
    const name = p.label.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '') || id;
    const slot = d.freeSlot(id, name, p.provider ?? undefined);
    d.setNodeField(id, 'slot', slot);
    this.pick = { block, slot, provider: p.provider };
    if (swaps) this.asIs = false;
    this.given = structuredClone(d.node(id)!.agent);
  }

  private talk(d: WorkflowDoc, value: string): void {
    if (value === 'new') return d.setNodeField(this.node, 'session', undefined);
    const all = this.forks(d);
    const first = all.find((c) => !c.problem) ?? all[0];
    if (!first) throw new Error('no earlier agent step runs before this one on every way to it');
    if (first.problem) throw new Error(first.problem);
    d.setNodeField(this.node, 'session', `fork:${first.node}`);
  }

  private forks(d: WorkflowDoc): { node: string; problem: string | null }[] {
    const errors = (x: WorkflowDoc) => x.validate().diagnostics.filter((g) => g.level === 'error').map((g) => g.message);
    const known = errors(d);
    return d.reuseChoices(this.node).map(({ node }) => {
      const t = d.draft();
      t.setNodeField(this.node, 'session', `fork:${node}`);
      return { node, problem: errors(t).find((e) => !known.includes(e)) ?? null };
    });
  }

  private setShow(d: WorkflowDoc, show: GateShow[]): void {
    d.setNodeField(this.node, 'show', show.length ? show : undefined);
  }

  private writeShow(d: WorkflowDoc, kind: string, at: string, value: string): void {
    const show = structuredClone((d.node(this.node)!.show as GateShow[] | undefined) ?? []);
    const i = Number(at);
    if (kind === 'unshow') show.splice(i, 1);
    else if (at === '') show.push({ node: value } as GateShow);
    else if (kind === 'shown') show[i] = { ...(show[i] as object), node: value } as GateShow;
    else {
      const { artifact: _a, ...s } = show[i] as { node: string; artifact?: string };
      show[i] = (value === 'output' ? s : { ...s, artifact: value }) as GateShow;
    }
    this.setShow(d, show);
  }

  /** The settings of one verdict or gate choice. */
  private writeOutcome(d: WorkflowDoc, kind: string, port: string, value: string): void {
    const n = d.node(this.node)!;
    if (kind === 'drop') {
      for (const e of d.json.edges.filter((x) => x.from === `${this.node}.${port}`)) d.deleteEdge(edgeId(e));
      if (n.type === 'gate') return d.setNodeField(this.node, 'choices', this.gateChoices(n).filter((c) => c.id !== port));
      const v = n.verdicts ?? [PLAIN_VERDICT[n.type]];
      return d.setNodeField(this.node, 'verdicts', Array.isArray(v) ? v.filter((x) => x !== port) : Object.fromEntries(Object.entries(v as object).filter(([k]) => k !== port)));
    }
    if (kind === 'only') {
      const v = Object.fromEntries(Object.entries(this.verdicts()).map(([k, s]) => [k, k === port ? { ...s, exclusive: !!value } : s]));
      return d.setNodeField(this.node, 'verdicts', v);
    }
    const all = this.gateChoices(n);
    const set = (c: GateChoice): GateChoice => {
      const { [kind as 'label']: _old, ...rest } = c;
      const v = kind === 'confirm' ? !!value || undefined : kind === 'note' ? (value === 'none' ? undefined : value) : value.trim() || undefined;
      return { ...rest, ...(v === undefined ? {} : { [kind]: v }) } as GateChoice;
    };
    if (kind === 'label' && !value.trim()) throw new Error('a choice needs a name');
    if (kind === 'key' && [...value.trim()].length > 1) throw new Error('one character');
    // The canvas takes a digit for the choice in that place, whatever key another one has.
    if (kind === 'key' && /^[1-9]$/.test(value.trim())) throw new Error('1 to 9 already pick a choice by its place: use a letter');
    if (kind === 'key' && value.trim() && all.some((c) => c.id !== port && c.key === value.trim())) throw new Error(`"${value.trim()}" is another choice's key`);
    d.setNodeField(this.node, 'choices', structuredClone(all).map((c) => (c.id === port ? set(c) : c)));
    // A choice added here takes its port's name from what it is called, until that is set.
    const auto = kind === 'label' && /^choice_\d+$/.test(port) ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 32) : '';
    if (auto && !d.ports(this.node).includes(auto)) d.renamePort(this.node, port, auto);
  }

  private addOutcome(): void {
    const n = this.n!;
    const word = n.type === 'gate' ? 'choice' : n.type === 'shell' ? 'verdict' : 'outcome';
    const ports = this.draft.ports(this.node);
    let i = 1;
    while (ports.includes(`${word}_${i}`)) i++;
    const id = `${word}_${i}`;
    this.draft.transact(null, () => {
      if (n.type === 'gate') this.draft.setNodeField(this.node, 'choices', [...structuredClone(this.gateChoices()), { id, label: `Choice ${this.gateChoices().length + 1}` }]);
      else this.draft.setNodeField(this.node, 'verdicts', n.verdicts && !Array.isArray(n.verdicts) ? { ...(n.verdicts as object), [id]: {} } : [...((n.verdicts as string[] | undefined) ?? [PLAIN_VERDICT[n.type]]), id]);
    });
  }

  private addData(): void {
    const old = this.n?.data_schema === undefined ? {} : this.n.data_schema;
    if (!isRecord(old)) return; // see dataRows
    let i = 1;
    while (Object.hasOwn(old, `value_${i}`)) i++;
    this.draft.transact(null, () => this.draft.setNodeField(this.node, 'data_schema', { ...old, [`value_${i}`]: { type: 'string' } }));
  }

  override press(key: string): Ask {
    this.settle();
    const [kind, rest] = split(key);
    if (kind === 'sec') this.open.has(rest) ? this.open.delete(rest) : this.open.add(rest);
    else if (kind === 'preview') this.preview = this.preview === rest ? null : rest;
    else if (kind === 'editor') return { kind: 'editor', key: rest };
    else if (key === 'add:out') this.addOutcome();
    else if (key === 'add:data') this.addData();
    else if (['saveAgent', 'copyAgent', 'editAgent', 'panes', 'delete'].includes(key)) return { kind: key as 'panes' };
    else return super.press(key);
    return null;
  }

  // --- lists ------------------------------------------------------------------

  choices(key: string): { title: string; noun: string; list: Choice[]; current?: string } | null {
    const [kind, rest] = key.includes(':') ? split(key) : ['', ''];
    const id = this.node;
    const none = { value: '', text: '(not connected)', group: 'Or', detail: 'take this line away' };
    if (kind === 'to') return { title: `Where ${portOf(rest)} goes`, noun: 'steps', list: [...this.targets(id, portOf(rest)), none], current: targetOf(rest) };
    if (kind === 'new' || kind === 'also') return { title: `Where ${rest} goes`, noun: 'steps', list: this.targets(id, rest) };
    if (kind === 'ex') return this.exhausted(rest);
    if (kind === 'var') return { title: `Insert a variable into ${id}.${rest}`, noun: 'variables', list: this.draft.references(id, rest).map((r) => ({ ...r, value: r.text })) };
    if (key === 'pick:script') {
      const from = this.from(this.n!);
      const all = this.o.scripts?.() ?? [];
      const list = from === null ? all.map((f) => ({ f, value: `{{run.repo}}/${f}` })) : all.filter((f) => f.startsWith(from)).map((f) => ({ f, value: f.slice(from.length) }));
      return { title: `Script for ${id}`, noun: 'scripts', list: list.map(({ f, value }) => ({ value, text: f, group: 'In the repository', detail: '' })) };
    }
    if (key === 'tree')
      return {
        title: `In whose worktree ${id} runs`,
        noun: 'steps',
        list: this.draft.worktreeChoices(id).map((c) => ({ value: c.node, text: c.node, group: c.before ? 'Earlier steps' : 'Not before this step', detail: c.root === c.node ? '' : `the one of ${c.root}` })),
        current: say(this.n?.cwd ?? '').slice('worktree:'.length),
      };
    if (key === 'pick:native') {
      const provider = this.agent!.provider;
      const list = this.o.natives(provider).map((x) => ({ value: x, text: x, group: `Installed for ${provider}`, detail: nativeWord(provider) }));
      return { title: `${provider} ${nativeWord(provider)} for ${id}`, noun: 'installed', list: [{ value: '', text: '(none)', group: 'Default', detail: `plain ${provider}` }, ...list], current: this.agent!.native ?? '' };
    }
    if (key === 'pick:model') {
      const provider = this.agent!.provider;
      const alias = MODEL_ALIASES[provider] ?? [];
      const used = Object.values(this.draft.agents()).filter((a) => a.provider === provider);
      const mine = this.draft.json.nodes.filter((x) => this.draft.agentOf(x.id)?.provider === provider).map((x) => this.draft.agentOf(x.id)!);
      const more = [...new Set([...used, ...mine].flatMap((a) => a.model ?? []))].filter((m) => !alias.includes(m)).sort();
      const list = [...alias.map((m) => ({ value: m, text: m, group: provider, detail: 'its latest' })), ...more.map((m) => ({ value: m, text: m, group: 'Used in this project', detail: '' }))];
      return { title: `Model for ${id} (any other can be typed)`, noun: 'models', list: [{ value: '', text: '(default)', group: 'Default', detail: "the agent's or the provider's own" }, ...list], current: this.agent!.model ?? '' };
    }
    if (key === 'session') {
      const fork = this.runIn !== 'reuse';
      const list = fork ? this.forks(this.draft).map((c) => ({ ...c, adopts: false })) : this.draft.reuseChoices(id);
      const fits = list.filter((c) => !c.problem);
      return {
        title: fork ? `Whose conversation ${id} starts from` : `Whose pane ${id} works on in`,
        noun: 'steps',
        list: fits.map((c) => ({ value: c.node, text: c.node, group: 'Earlier steps', detail: `${this.settings(this.draft.agentOf(c.node)!)}${c.adopts ? `: ${id} gets this agent too` : ''}` })),
        current: parseSession(this.n?.session as string | undefined).kind === 'new' ? undefined : say(this.n!.session).split(':')[1],
      };
    }
    if (key === 'dispatcher') return { title: `Which step starts the branches ${id} waits for`, noun: 'steps', list: this.steps((x) => x.id !== id && this.draft.ports(x.id).length > 1), current: say(this.n?.dispatcher ?? '') };
    if (kind === 'shown') return { title: `Which result ${id} shows`, noun: 'steps', list: this.steps((x) => ['agent', 'shell', 'report'].includes(x.type)) };
    return null;
  }

  private steps(which: (n: RawNode) => boolean): Choice[] {
    return this.draft.json.nodes.filter(which).map((n) => ({ value: n.id, text: n.id, group: 'Steps', detail: [say(n.label), KIND[n.type]].filter(Boolean).join(' · ') }));
  }

  // --- what is wrong ----------------------------------------------------------

  protected about(d: Diagnostic): string | null {
    const id = this.node;
    const at = d.at ?? '';
    if (at.includes('->')) return parseEdgeFrom(at).node === id ? (d.code.startsWith('on_exhausted') ? `ex:${at}` : `line:${at}`) : null;
    const m = /^nodes\.(\d+)(?:\.([a-z_]+))?/.exec(at);
    if (m) {
      if (this.draft.json.nodes[Number(m[1])]?.id !== id) return null;
      return this.control(at.slice(at.indexOf('.', 'nodes.'.length) + 1), m[2] ?? 'id');
    }
    if (at.startsWith(`${id}.`)) return this.control(at.slice(id.length + 1)); // a templated field
    if (at !== id) return null;
    if (d.code === 'unconnected_port') return `out:${/"[^"]*\.([a-z0-9_]+)"/.exec(d.message)?.[1]}`;
    return ABOUT.find(([re]) => re.test(d.code))?.[1] ?? 'id';
  }

  /** The control of `field`, or of one element of it (`argv.2`, `env.NAME`). */
  private control(path: string, field = path.split('.')[0]!): string {
    if (field !== 'argv') return field;
    const argv = argvOf(this.n ?? {}) ?? [];
    const i = Number(path.split('.')[1] ?? 0);
    if (i >= this.argsAt(argv)) return 'args';
    return this.runMode === 'script' ? 'script' : 'prog';
  }

  protected override wording(d: Diagnostic): string {
    if (/^nodes\.\d+\.argv\.0$/.test(d.at ?? '') && argvOf(this.n ?? {})?.[0] === '') return 'write something here';
    return this.n?.[/^nodes\.\d+\.([a-z_]+)$/.exec(d.at ?? '')?.[1] ?? ''] === '' ? 'write something here' : d.message;
  }
}
