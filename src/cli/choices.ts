/**
 * The last launch choice per repo (`<stateDir>/choices.json`), so Home, Lua and `--last` can offer
 * "run that again". Written only after a run started; never holds pane block ids (bindings belong to
 * one run). Lock-free: concurrent starts may drop one entry, which only costs a remembered default.
 *
 *   { "<repo abs>": { "source": "template:solo" | "workflow:<name>", "coders"?: [...], "roles"?: {...},
 *                     "gates"?: [...], "plan"?: true, "attach"?: true, "synthesizer"?: "panel_<n>" | "new", "max_rounds"?: 6,
 *                     "models"?: {...}, "efforts"?: {...}, "profiles"?: {...}, "params"?: {...}, "layout"?: "tabs",
 *                     "at": "<iso>" } }
 */
import path from 'node:path';
import { nowIso, readJson, writeJsonAtomic } from '../engine/fsutil.ts';
import { stateDir } from '../engine/paths.ts';
import { type NewOptions, ROLE_SETTINGS, type RoleSettings, roleSettingsOf } from './new.ts';
import { type Layout, type PreviewSource, parseLaunchArgs, previewArgs } from './preview.ts';
import { CliError } from './workflowFiles.ts';

export interface LastChoice extends RoleSettings {
  source: string;
  coders?: string[];
  roles?: Record<string, string>;
  gates?: string[];
  plan?: boolean;
  attach?: boolean;
  synthesizer?: string;
  max_rounds?: number;
  params?: Record<string, string>;
  layout?: Layout;
  at: string;
}

export const choicesFile = (): string => path.join(stateDir(), 'choices.json');

export function readChoices(): Record<string, LastChoice> {
  let raw: unknown;
  try {
    raw = readJson(choicesFile());
  } catch {
    return {}; // unreadable or corrupt: nothing remembered
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, LastChoice> = {};
  for (const [repo, c] of Object.entries(raw)) {
    if (c && typeof c === 'object' && typeof (c as LastChoice).source === 'string') out[repo] = c as LastChoice;
  }
  return out;
}

export function lastChoice(repo: string): LastChoice | null {
  return readChoices()[path.resolve(repo)] ?? null;
}

/**
 * The choice to remember for a started source. A saved workflow under `.rex-wf/workflows/` is
 * kept by name; any other file by absolute path. Bindings are deliberately not a parameter.
 */
export function choiceFor(repo: string, source: PreviewSource, params: Readonly<Record<string, string>> = {}, layout?: Layout): Omit<LastChoice, 'at'> {
  const c: Omit<LastChoice, 'at'> = { source: '' };
  if (source.kind === 'template') {
    c.source = `template:${source.name}`;
    const o: NewOptions = source.opts;
    if (o.coders) c.coders = [...o.coders];
    if (o.roles && Object.keys(o.roles).length) c.roles = { ...o.roles };
    if (o.gates) c.gates = [...o.gates];
    if (o.plan) c.plan = true;
    if (o.attach) c.attach = true;
    if (o.synthesizer !== undefined) c.synthesizer = o.synthesizer;
    if (o.maxRounds !== undefined) c.max_rounds = o.maxRounds;
    Object.assign(c, roleSettingsOf(o));
  } else {
    const file = path.resolve(source.path);
    const saved = path.join(path.resolve(repo), '.rex-wf', 'workflows');
    c.source = path.dirname(file) === saved && file.endsWith('.json') ? `workflow:${path.basename(file, '.json')}` : `workflow:${file}`;
  }
  if (Object.keys(params).length) c.params = { ...params };
  if (layout) c.layout = layout;
  return c;
}

export function rememberChoice(repo: string, choice: Omit<LastChoice, 'at'>, at: string = nowIso()): void {
  const all = readChoices();
  // Rebuild from known fields only, so nothing else (e.g. a stray bindings key) is ever persisted.
  const { source, coders, roles, gates, plan, attach, synthesizer, max_rounds, params, layout } = choice;
  all[path.resolve(repo)] = { source, ...(coders ? { coders } : {}), ...(roles ? { roles } : {}), ...(gates ? { gates } : {}), ...(plan ? { plan } : {}), ...(attach ? { attach } : {}), ...(synthesizer !== undefined ? { synthesizer } : {}), ...(max_rounds !== undefined ? { max_rounds } : {}), ...roleSettingsOf(choice), ...(params ? { params } : {}), ...(layout ? { layout } : {}), at };
  writeJsonAtomic(choicesFile(), all);
}

/** `[spec, ...flags]` for a remembered choice (the same flags `preview` and `run` take). */
export function choiceArgs(c: LastChoice): string[] {
  const opts: NewOptions = {
    ...(c.coders ? { coders: c.coders } : {}),
    ...(c.roles ? { roles: c.roles } : {}),
    ...(c.gates ? { gates: c.gates } : {}),
    ...(c.plan ? { plan: true } : {}),
    ...(c.attach ? { attach: true } : {}),
    ...(c.synthesizer !== undefined ? { synthesizer: c.synthesizer } : {}),
    ...(c.max_rounds !== undefined ? { maxRounds: c.max_rounds } : {}),
    ...roleSettingsOf(c),
  };
  return previewArgs(c.source, opts, c.params ?? {}, {}, c.layout);
}

/**
 * Expand `--last` into the repo's remembered choice; flags given with it come after and win
 * (`preview --last --param test_cmd=…`). A model, effort or profile was
 * for the agent of its role, so it is not kept for another one (`--last --role …`, `--coders`). Arguments without `--last` are returned unchanged.
 */
export function expandLastArgs(repo: string, args: readonly string[]): string[] {
  const a = parseLaunchArgs(args);
  if (!a.last) return [...args];
  if (a.spec) throw new CliError('--last takes no workflow or template', 2);
  const c = lastChoice(repo);
  if (!c) throw new CliError(`nothing launched from ${repo} yet (no remembered choice for --last)`);
  const others = a.opts.coders ? null : Object.keys(a.opts.roles ?? {});
  const kept = Object.fromEntries(ROLE_SETTINGS.map(([, of]) => [of, Object.fromEntries(Object.entries(c[of] ?? {}).filter(([role]) => others && !others.includes(role)))]));
  return [...choiceArgs({ ...c, ...kept }), ...args.filter((x) => x !== '--last')];
}
