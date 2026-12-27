/**
 * The form of what a workflow says about itself and not of any step: its name, how it is laid out, and its
 * notification hooks, which are no part of the graph. Drawn by formView.ts like every other form.
 *
 * A file may hold anything where these are expected. What cannot be shown is left as it is, and said so.
 */
import { argvOf, commandText } from '../schema/shell.ts';
import type { Diagnostic } from '../schema/validate.ts';
import { DEFAULT_IDEMPOTENCY_HEADER, HOOK_EVENTS, HOOK_ID_RE, HOOK_TIMEOUT, type HookEvent, hookHeaderProblem, hookUrlProblem } from '../schema/workflow.ts';
import type { RawWorkflow, WorkflowDoc } from './editor.ts';
import { type Ask, type Choice, FormModel, type FormRow, type Item, argsText, button, envText, info, opts, parseArgs, parseEnv, pills, row, say, text } from './nodeFormModel.ts';

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const EVENT_LABELS: Record<HookEvent, string> = { gate: 'gate waits', hold: 'hold or stall', finish: 'run ended' };
const LAYOUTS = opts(['stage-splits', 'Stages side by side'], ['tabs', 'A tab per agent']);
const KINDS = opts(['command', 'Command'], ['webhook', 'Webhook']);
/** The number fields of the workflow itself, with what holds when they are left empty. */
const NUMBERS = { max_parallel: { max: Infinity, normal: 4 }, max_panes_per_tab: { max: 8, normal: 3 } } as const;

/** Request headers, a `Name: value` per line. `key`: the header that the delivery id goes in. */
export const headersText = (h: unknown): string => (isObject(h) ? Object.entries(h).map(([k, v]) => `${k}: ${say(v)}`).join('\n') : '');
export function parseHeaders(t: string, key?: string): Record<string, string> {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const l of t.split(/\r?\n/).filter((x) => x.trim())) {
    const at = l.indexOf(':');
    if (at < 0) throw new Error(`"${l.trim()}": write Name: value`);
    const name = l.slice(0, at).trim();
    const bad = hookHeaderProblem(name, key) ?? (seen.has(name.toLowerCase()) ? `${name} is there twice` : null);
    if (bad) throw new Error(bad);
    seen.add(name.toLowerCase());
    out.push([name, l.slice(at + 1).trim()]);
  }
  return Object.fromEntries(out);
}

/** A whole number as typed; empty: nothing, so that the default holds. */
function wholeNumber(t: string, min: number, max: number): number | undefined {
  const s = t.trim();
  if (!s) return undefined;
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < min || n > max) throw new Error(max === Infinity ? `a whole number ≥ ${min}` : `a whole number from ${min} to ${max}`);
  return n;
}

function put(o: Raw, key: string, value: unknown): void {
  if (value === undefined) delete o[key];
  else o[key] = value;
}

/** The hooks as the file has them; null when that is no list. */
const hooksOf = (wf: RawWorkflow): unknown[] | null => (wf.notifications === undefined ? [] : Array.isArray(wf.notifications) ? wf.notifications : null);

export class WorkflowSettingsModel extends FormModel {
  readonly title = 'Workflow settings';
  readonly remove = null;
  readonly start: string;
  /** A name for each hook that lasts while others come and go; their ids in the file may be missing or twice. */
  private names: number[] = [];
  private next = 0;
  private readonly open = new Set<number>();
  /** What a hook was before its kind was changed, by name and kind, in case it is changed back. */
  private readonly before = new Map<string, unknown>();

  /** `at`: the place of a problem to show first, as the validator names it. */
  constructor(doc: WorkflowDoc, o: { at?: string } = {}) {
    super(doc);
    this.sync();
    const n = this.names[Number(/^notifications\.(\d+)/.exec(o.at ?? '')?.[1] ?? NaN)];
    if (n !== undefined) this.open.add(n);
    this.start = (o.at !== undefined && this.keyAt(o.at)) || 'name';
  }

  /** One name per hook, also after the file's version was taken over. */
  private sync(): void {
    const n = hooksOf(this.draft.json)?.length ?? 0;
    while (this.names.length < n) this.names.push(this.next++);
    this.names.length = n;
  }

  // --- rows -------------------------------------------------------------------

  protected build(): FormRow[] {
    this.sync();
    const wf = this.draft.json;
    const number = (key: keyof typeof NUMBERS): Item => text(key, wf[key], { width: 5, placeholder: String(NUMBERS[key].normal) });
    const rows: FormRow[] = [
      { ...row('Name', text('name', wf.name, { width: 40 })), about: ['workflow'] },
      row('Description', text('description', wf.description, { width: 60, placeholder: '(none)' })),
      row('Tabs', pills('layout', wf.layout === undefined ? 'stage-splits' : say(wf.layout), LAYOUTS)),
      row('Agents at once', number('max_parallel'), info('panes in a tab'), number('max_panes_per_tab')),
      row(''),
      { ...row('Notifications', info('tell a program or a web address when something happens; no step waits for it')), about: ['notifications'] },
    ];
    const hooks = hooksOf(wf);
    if (!hooks) return [...rows, row('', info('the file has something else than a list here'), button('reset', 'Replace it with an empty list'))];
    hooks.forEach((h, i) => rows.push(...this.hookRows(h, this.names[i]!, i)));
    rows.push(row('', button('add:command', '+ Command hook'), button('add:webhook', '+ Webhook')));
    return rows;
  }

  private hookRows(h: unknown, n: number, i: number): FormRow[] {
    const k = (field: string) => `h:${n}:${field}`;
    const open = this.open.has(n);
    if (!isObject(h)) return [row('', { kind: 'section', key: k(''), label: `hook ${i + 1}`, open, summary: 'not a hook' }), ...(open ? [row('', info(`the file has ${JSON.stringify(h)} here`), button(k('delete'), 'Delete'))] : [])];
    const head = row('', { kind: 'section', key: k(''), label: say(h.id) || `hook ${i + 1}`, open, summary: summary(h) });
    // Folded, a hook shows on its one line what was refused in it.
    if (!open) return [{ ...head, about: this.refusals.filter((key) => key.startsWith(k(''))) }];
    const t = isObject(h.target) ? h.target : {};
    const argv = argvOf(t) ?? [];
    const events = Array.isArray(h.events) ? h.events : [];
    const command = t.type === 'command';
    const webhook = t.type === 'webhook';
    const timeout = text(k('timeout'), t.timeout_sec, { width: 5, placeholder: command || webhook ? String(HOOK_TIMEOUT[command ? 'command' : 'webhook']) : '' });
    return [
      head,
      row('  Id', text(k('id'), h.id, { width: 32 }), { kind: 'check', key: k('enabled'), value: h.enabled !== false, label: 'on' }),
      row('  Label', text(k('label'), h.label, { width: 40, placeholder: '(none)' })),
      { ...row('  When', ...HOOK_EVENTS.map((e): Item => ({ kind: 'check', key: k(`on.${e}`), value: events.includes(e), label: EVENT_LABELS[e] }))), about: [k('events')] },
      row('  Kind', pills(k('type'), command || webhook ? String(t.type) : null, KINDS)),
      ...(command
        ? [
            row('  Program', text(k('program'), argv[0], { width: 50, placeholder: './notify.sh' })),
            row('  Arguments, one per line', { kind: 'area', key: k('args'), value: argsText(argv.slice(1)), placeholder: 'as they are: no shell, no {{…}}. What happened is JSON on stdin' }),
            row('  Environment, NAME=value', { kind: 'area', key: k('env'), value: isObject(t.env) ? envText(t.env) : '', placeholder: '(none)' }),
          ]
        : []),
      ...(webhook
        ? [
            row('  Address', text(k('url'), t.url, { width: 60, placeholder: 'https://…  gets the JSON as a POST' })),
            row('  Headers, Name: value', { kind: 'area', key: k('headers'), value: headersText(t.headers), placeholder: '(none)' }),
          ]
        : []),
      ...(command || webhook ? [row('  Time limit', timeout, info('seconds'))] : []),
      row('  Repeats', { kind: 'check', key: k('idempotent'), value: h.idempotent === true, label: 'the receiver takes the same delivery id twice as one' }),
      ...(h.idempotent === true || h.max_retries !== undefined ? [row('  Retries', text(k('retries'), h.max_retries, { width: 3, placeholder: '0' }), info('by itself, when it failed'))] : []),
      ...(webhook && (h.idempotent === true || t.idempotency_header !== undefined) ? [row('  Id header', text(k('key'), t.idempotency_header, { width: 30, placeholder: DEFAULT_IDEMPOTENCY_HEADER }))] : []),
      row('', button(k('delete'), `Delete ${say(h.id) || 'hook'}`)),
    ];
  }

  // --- edits ------------------------------------------------------------------

  protected write(d: WorkflowDoc, key: string, value: string): void {
    const [, name, field] = /^h:(\d+):(.*)$/.exec(key) ?? [];
    if (field !== undefined) return this.writeHook(d, Number(name), field, value);
    if (key === 'name') {
      if (!value.trim()) throw new Error('a workflow needs a name');
      d.setField('name', value.trim());
    } else if (key === 'description') d.setField('description', value.trim() || undefined);
    else if (key === 'layout') d.setField('layout', value === 'stage-splits' ? undefined : value);
    else if (key === 'max_parallel' || key === 'max_panes_per_tab') d.setField(key, wholeNumber(value, 1, NUMBERS[key].max));
  }

  private writeHook(d: WorkflowDoc, name: number, field: string, value: string): void {
    const i = this.names.indexOf(name);
    const hooks = structuredClone(hooksOf(d.json) ?? []);
    const h = hooks[i];
    if (!isObject(h)) throw new Error('this hook is gone');
    const v = value.trim();
    const target = (): Raw => (isObject(h.target) ? h.target : (h.target = {}) as Raw);
    if (field === 'id') {
      if (!HOOK_ID_RE.test(v)) throw new Error('small letters, digits, - and _, starting with a letter');
      if (hooks.some((o, j) => j !== i && isObject(o) && o.id === v)) throw new Error(`another hook is ${v}`);
      h.id = v;
    } else if (field === 'label') put(h, 'label', v || undefined);
    else if (field === 'enabled') put(h, 'enabled', value ? undefined : false);
    else if (field.startsWith('on.')) {
      const e = field.slice(3);
      const had = Array.isArray(h.events) ? h.events : [];
      // What is none of these stays, and is reported, until the file is put right.
      h.events = value ? [...had.filter((x) => x !== e), e].sort((a, b) => order(a) - order(b)) : had.filter((x) => x !== e);
    } else if (field === 'type') h.target = this.retarget(name, isObject(h.target) ? h.target : {}, v);
    else if (field === 'program') {
      if (/\s/.test(v) && !v.includes('/')) throw new Error('only the program: what follows it goes below, one argument per line');
      target().argv = [v, ...(argvIn(target()) ?? []).slice(1)];
    } else if (field === 'args') target().argv = [(argvIn(target()) ?? [''])[0], ...parseArgs(value)];
    else if (field === 'env') put(target(), 'env', some(parseEnv(value)));
    else if (field === 'url') {
      const bad = v && hookUrlProblem(v);
      if (bad) throw new Error(bad);
      target().url = v;
    } else if (field === 'headers') put(target(), 'headers', some(parseHeaders(value, typeof target().idempotency_header === 'string' ? (target().idempotency_header as string) : undefined)));
    else if (field === 'key') put(target(), 'idempotency_header', v || undefined);
    else if (field === 'timeout') put(target(), 'timeout_sec', wholeNumber(value, 1, 300));
    else if (field === 'idempotent') {
      put(h, 'idempotent', value ? true : undefined);
      if (!value) delete h.max_retries; // which is for these only
    } else if (field === 'retries') put(h, 'max_retries', wholeNumber(value, 0, 5) || undefined);
    d.setField('notifications', hooks);
  }

  protected override controls(): Set<string> {
    const open = [...this.open];
    this.names.forEach((n) => this.open.add(n));
    try {
      return super.controls();
    } finally {
      this.open.clear();
      for (const n of open) this.open.add(n);
    }
  }

  /** What keeps the form from being applied is shown, also when its hook was folded away. */
  override apply(doc: WorkflowDoc): string | null {
    const why = super.apply(doc);
    const [, name] = /^h:(\d+):/.exec(this.stuck ?? '') ?? [];
    if (why && name !== undefined) this.open.add(Number(name));
    return why;
  }

  /** `from` as a hook of another kind: what it was as that before, or an empty one with the same time limit. */
  private retarget(name: number, from: Raw, kind: string): unknown {
    if (from.type === kind) return from;
    if (from.type !== undefined) this.before.set(`${name} ${say(from.type)}`, from);
    return this.before.get(`${name} ${kind}`) ?? { ...emptyTarget(kind), ...(from.timeout_sec === undefined ? {} : { timeout_sec: from.timeout_sec }) };
  }

  override press(key: string): Ask {
    const [, name, field] = /^h:(\d+):(.*)$/.exec(key) ?? [];
    this.settle();
    this.sync();
    if (field === '') {
      const n = Number(name);
      if (!this.open.delete(n)) this.open.add(n);
    } else if (field === 'delete') {
      const i = this.names.indexOf(Number(name));
      const rest = (hooksOf(this.draft.json) ?? []).filter((_, j) => j !== i);
      this.names.splice(i, 1);
      this.draft.setField('notifications', rest.length ? rest : undefined);
    } else if (key === 'reset') this.draft.setField('notifications', undefined);
    else if (key.startsWith('add:')) {
      const hooks = hooksOf(this.draft.json) ?? [];
      const taken = new Set(hooks.map((h) => (isObject(h) ? h.id : null)));
      let id = 'notify';
      for (let i = 2; taken.has(id); i++) id = `notify_${i}`;
      this.draft.setField('notifications', [...hooks, { id, events: [...HOOK_EVENTS], target: emptyTarget(key.slice(4)) }]);
      this.sync();
      this.open.add(this.names.at(-1)!);
    }
    return null;
  }

  choices(): { title: string; noun: string; list: Choice[] } | null {
    return null;
  }

  // --- problems ---------------------------------------------------------------

  protected about(d: Diagnostic): string | null {
    return d.at === undefined ? null : this.keyAt(d.at);
  }

  /** The control for a place in the file; null when it belongs to a step or a line. */
  private keyAt(at: string): string | null {
    const [top, i, a, b, c] = at.split('.');
    if (top && ['name', 'description', 'layout', 'max_parallel', 'max_panes_per_tab'].includes(top)) return top;
    if (top !== 'notifications') return ['nodes', 'edges', 'agents'].includes(top!) || this.draft.node(at) || at.includes('->') ? null : 'workflow';
    if (i === undefined) return 'notifications';
    const n = this.names[Number(i)];
    if (n === undefined) return 'notifications';
    const h = hooksOf(this.draft.json)?.[Number(i)];
    const t = isObject(h) && isObject(h.target) ? h.target : {};
    // Closed, a hook shows all that is wrong with it on its one line.
    if (!this.open.has(n) || !isObject(h)) return `h:${n}:`;
    const inTarget = () => {
      if (b === 'argv') return c === undefined || c === '0' ? 'program' : 'args';
      const known: Record<string, string> = { env: 'env', url: 'url', headers: 'headers', idempotency_header: 'key', timeout_sec: 'timeout' };
      return (b && known[b]) || (b ? 'type' : t.type === 'command' ? 'args' : t.type === 'webhook' ? 'url' : 'type');
    };
    const field = a === 'target' ? inTarget() : ({ id: 'id', label: 'label', enabled: 'enabled', events: 'events', idempotent: 'idempotent', max_retries: 'retries' } as Record<string, string>)[a ?? ''];
    return `h:${n}:${field ?? ''}`;
  }
}

const order = (e: unknown): number => (HOOK_EVENTS as readonly unknown[]).indexOf(e);
/** The arguments with whatever is in them. */
const argvIn = (t: Raw): unknown[] | null => (Array.isArray(t.argv) ? t.argv : null);
const some = <T extends object>(o: T): T | undefined => (Object.keys(o).length ? o : undefined);
const emptyTarget = (kind: string): Raw => (kind === 'webhook' ? { type: 'webhook', url: '' } : { type: 'command', argv: [''] });

function summary(h: Raw): string {
  const t = isObject(h.target) ? h.target : {};
  const what = t.type === 'webhook' ? say(t.url) || '(no address yet)' : t.type === 'command' ? commandText(t).replace(/^''/, '') || '(no program yet)' : '(neither a command nor a webhook)';
  return `${h.enabled === false ? 'off · ' : ''}${Array.isArray(h.events) ? h.events.map(say).join(', ') : ''} · ${what}`;
}
