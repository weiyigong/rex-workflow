/** The record of one release verification: what was checked, on what, and what was not. `verify-release.mjs` fills it in. */
import type { CaseCounts, CaseResult } from './caseReport.ts';
import type { Leftovers } from './leftovers.ts';

export interface Environment {
  commit: string;
  /** Files that differ from the commit, wherever they are. */
  dirty: string[];
  app_version: string;
  build: string;
  rex_version: string | null;
  rex_api_revision: number | null;
  node: string;
  pnpm: string | null;
  platform: string;
}

/** `server`: the isolated Rex that it ran on. Only the suites of the file viewer have one with file methods. */
export interface SuiteRun {
  suite: string;
  server: 'none' | 'fs' | 'no-fs';
  exit_code: number | null;
  duration_s: number;
  /** Null: there is no report, so nobody knows what ran. */
  cases: CaseResult | null;
  leftovers: Leftovers;
  log: string;
  evidence?: string | null;
}

export interface SuiteEntry extends CaseCounts, Omit<SuiteRun, 'cases'> {
  status: 'passed' | 'failed' | 'not_run';
  problems: string[];
  gaps: CaseResult['gaps'];
}

export interface Manifest {
  version: 1;
  scope: 'quick' | 'full' | 'partial';
  result: 'pass' | 'fail';
  /** The whole matrix passed on a clean checkout of `environment.commit`, and nothing is left running. */
  complete: boolean;
  started_at: string;
  finished_at: string;
  environment: Environment;
  typecheck: { ok: boolean; log: string };
  suites: SuiteEntry[];
  totals: CaseCounts;
  /** Suites of the repository that were not asked for. */
  left_out: string[];
  leftovers: Leftovers;
  problems: string[];
  notes: string[];
}

/** The commit of a folder that is no Git checkout. */
export const UNKNOWN = 'unknown';
const COUNTS = ['requested', 'executed', 'passed', 'failed', 'skipped', 'unexercised'] as const;
const NONE: CaseCounts = { requested: 0, executed: 0, passed: 0, failed: 0, skipped: 0, unexercised: 0 };
const left = (l: Leftovers): number => l.processes.length + l.sockets.length;

export function suiteEntry({ cases, ...run }: SuiteRun): SuiteEntry {
  const problems = cases ? [...cases.problems] : ['it left no report: nothing is known of its cases'];
  // The runner fails for reasons that no case shows, such as a server that did not start.
  if (run.exit_code !== 0 && !problems.length) problems.push(`it ended with ${run.exit_code === null ? 'a signal' : `exit code ${run.exit_code}`}, although its cases passed`);
  if (left(run.leftovers)) problems.push(`it left ${run.leftovers.processes.length} processes and ${run.leftovers.sockets.length} sockets behind`);
  const counts = Object.fromEntries(COUNTS.map((k) => [k, (cases ?? NONE)[k]])) as Record<(typeof COUNTS)[number], number>;
  return { ...run, ...counts, status: !cases ? 'not_run' : problems.length ? 'failed' : 'passed', problems, gaps: cases?.gaps ?? [] };
}

export interface ManifestInput extends Pick<Manifest, 'scope' | 'started_at' | 'finished_at' | 'environment' | 'typecheck'> {
  runs: SuiteRun[];
  /** All that should be in `runs`, by name, and all that there is. */
  requested: string[];
  available: string[];
  /** As it was when the last suite had ended. */
  after: Pick<Environment, 'commit' | 'build'>;
}

export function buildManifest(o: ManifestInput): Manifest {
  const { environment: env, runs, requested, available, after, ...rest } = o;
  const suites = runs.map(suiteEntry);
  const problems = [
    ...(o.typecheck.ok ? [] : ['typecheck failed']),
    ...requested.filter((s) => !runs.some((r) => r.suite === s)).map((s) => `${s} was asked for and did not run`),
    ...suites.flatMap((s) => s.problems.map((p) => `${s.suite}: ${p}`)),
    ...(after.commit === env.commit && after.build === env.build ? [] : [`the checkout changed meanwhile: from ${env.build} to ${after.build}`]),
  ];
  const left_out = available.filter((s) => !requested.includes(s));
  const gaps = suites.reduce((n, s) => n + s.unexercised, 0);
  const notes = [
    ...(env.commit === UNKNOWN ? ['this is no Git checkout, so there is no commit that this could be a record of'] : []),
    ...(env.dirty.length ? [`the checkout has ${env.dirty.length} changed files, so this is not a record of ${env.commit}`] : []),
    ...(gaps ? [`${gaps} cases passed without checking all that they are for (unexercised)`] : []),
    ...(left_out.length ? [`not asked for: ${left_out.join(', ')}`] : []),
  ];
  return {
    version: 1,
    ...rest,
    result: problems.length ? 'fail' : 'pass',
    complete: o.scope === 'full' && !problems.length && !left_out.length && !env.dirty.length && env.commit !== UNKNOWN,
    environment: env,
    suites,
    totals: Object.fromEntries(COUNTS.map((k) => [k, suites.reduce((n, s) => n + s[k], 0)])) as unknown as CaseCounts,
    left_out,
    leftovers: { processes: suites.flatMap((s) => s.leftovers.processes), sockets: suites.flatMap((s) => s.leftovers.sockets) },
    problems,
    notes,
  };
}

const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const listOf = (title: string, items: string[]): string[] => (items.length ? ['', `## ${title}`, '', ...items.map((i) => `- ${i.replaceAll('\n', ' ')}`)] : []);

export function manifestMarkdown(m: Manifest): string {
  const e = m.environment;
  const audited = m.suites.some((s) => s.server !== 'none');
  const row = (name: string, c: CaseCounts, more: string[]) => `| ${[name, ...COUNTS.map((k) => String(c[k])), ...more].map(cell).join(' | ')} |`;
  return [
    `# Release verification: ${m.result.toUpperCase()}`,
    '',
    `Scope: ${m.scope}. ${m.complete ? 'The whole matrix passed on this commit.' : 'This is not a complete verification of the commit.'}`,
    '',
    '| | |',
    '|---|---|',
    `| Commit | \`${e.commit}\`${e.dirty.length ? ' **with uncommitted changes**' : ''} |`,
    `| rex-wf | ${e.app_version} (build ${e.build}) |`,
    `| Rex | ${e.rex_version ?? 'not found'}${e.rex_api_revision === null ? '' : `, API ${e.rex_api_revision}`} |`,
    `| Node, pnpm | ${e.node}, ${e.pnpm ?? 'not found'} |`,
    `| Platform | ${e.platform} |`,
    `| Time | ${m.started_at} to ${m.finished_at} |`,
    `| Typecheck | ${m.typecheck.ok ? 'passed' : '**failed**'} |`,
    `| Left behind | ${!audited ? 'no isolated server was started' : left(m.leftovers) ? `**${m.leftovers.processes.length} processes, ${m.leftovers.sockets.length} sockets**` : 'no process, no socket'} |`,
    '',
    `| Suite | ${COUNTS.join(' | ')} | server | status | time |`,
    `|---|${COUNTS.map(() => '---:|').join('')}---|---|---:|`,
    ...m.suites.map((s) => row(s.suite, s, [s.server, s.status, `${s.duration_s} s`])),
    row('**all**', m.totals, ['', m.result, '']),
    ...listOf('Problems', m.problems),
    ...listOf('Unexercised', m.suites.flatMap((s) => s.gaps.map((g) => `${s.suite}: ${g.name}: ${g.why}`))),
    ...listOf('Left behind', [...m.leftovers.processes.map((p) => `process ${p.pid}: \`${p.command}\``), ...m.leftovers.sockets.map((s) => `socket \`${s}\``)]),
    ...listOf('Notes', m.notes),
    '',
  ].join('\n');
}
