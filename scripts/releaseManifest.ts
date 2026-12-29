/** The record of one release verification: what was checked, on what, and what was not. `verify-release.mjs` fills it in. */
import type { CaseCounts, CaseResult } from './caseReport.ts';
import type { Leftovers } from './leftovers.ts';
import { type Snapshot, UNKNOWN } from './provenance.ts';
import { isVerifiedBuild } from '../src/version.ts';

export interface Environment extends Snapshot {
  app_version: string;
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
  /**
   * The whole matrix passed on a clean checkout of `environment.commit`, each case checked all that it is for, and it is
   * known that nothing is left running. What could not be found out makes this false.
   */
  complete: boolean;
  started_at: string;
  finished_at: string;
  environment: Environment;
  /** The checkout when the last suite had ended. */
  after: Snapshot;
  typecheck: { ok: boolean; log: string };
  suites: SuiteEntry[];
  totals: CaseCounts;
  /** Suites of the repository that were not asked for. */
  left_out: string[];
  leftovers: Leftovers;
  problems: string[];
  notes: string[];
}

const COUNTS = ['requested', 'executed', 'passed', 'failed', 'skipped', 'unexercised'] as const;
const NONE: CaseCounts = { requested: 0, executed: 0, passed: 0, failed: 0, skipped: 0, unexercised: 0 };
/** What is wrong with what a suite left behind, or with the search for it. One without a server of its own is not searched. */
function auditProblems({ server, leftovers: l }: Pick<SuiteRun, 'server' | 'leftovers'>): string[] {
  if (server === 'none' && l.status === 'not_checked') return [];
  return [
    ...(l.processes.length || l.sockets.length ? [`it left ${l.processes.length} processes and ${l.sockets.length} sockets behind`] : []),
    ...(l.timed_out_sockets.length ? [`${l.timed_out_sockets.length} sockets neither accepted nor refused a connection`] : []),
    ...(l.errors.length || l.status === 'not_checked' ? [`it is not known what it left behind: ${l.errors.join('; ') || 'nobody looked'}`] : []),
  ];
}

export function suiteEntry({ cases, ...run }: SuiteRun): SuiteEntry {
  const problems = cases ? [...cases.problems] : ['it left no report: nothing is known of its cases'];
  // The runner fails for reasons that no case shows, such as a server that did not start.
  if (run.exit_code !== 0 && !problems.length) problems.push(`it ended with ${run.exit_code === null ? 'a signal' : `exit code ${run.exit_code}`}, although its cases passed`);
  problems.push(...auditProblems(run));
  const counts = Object.fromEntries(COUNTS.map((k) => [k, (cases ?? NONE)[k]])) as Record<(typeof COUNTS)[number], number>;
  return { ...run, ...counts, status: !cases ? 'not_run' : problems.length ? 'failed' : 'passed', problems, gaps: cases?.gaps ?? [] };
}

export interface ManifestInput extends Pick<Manifest, 'scope' | 'started_at' | 'finished_at' | 'environment' | 'typecheck'> {
  runs: SuiteRun[];
  /** All that should be in `runs`, by name, and all that there is. */
  requested: string[];
  available: string[];
  after: Snapshot;
}

/** In what the checkout is not the one that the verification began with. */
function changes(a: Snapshot, b: Snapshot): string[] {
  const files = (s: Snapshot) => JSON.stringify(s.dirty && [...s.dirty].sort());
  return [
    ...(a.commit === b.commit ? [] : [`the commit from ${a.commit} to ${b.commit}`]),
    ...(a.build === b.build ? [] : [`the build from ${a.build} to ${b.build}`]),
    ...(a.inputs === b.inputs || a.inputs === null || b.inputs === null ? [] : ['the code, the tests or what runs them']),
    ...(files(a) === files(b) || a.dirty === null || b.dirty === null ? [] : ['the files that differ from the commit']),
  ];
}

function allLeftovers(suites: SuiteEntry[]): Leftovers {
  const all = suites.filter((s) => s.server !== 'none').map((s) => s.leftovers);
  const some = (status: Leftovers['status']) => all.some((l) => l.status === status);
  return {
    status: !all.length ? 'not_checked' : some('indeterminate') || some('not_checked') ? 'indeterminate' : some('found') ? 'found' : 'verified',
    processes: all.flatMap((l) => l.processes),
    sockets: all.flatMap((l) => l.sockets),
    timed_out_sockets: all.flatMap((l) => l.timed_out_sockets),
    errors: all.flatMap((l) => l.errors),
  };
}

export function buildManifest(o: ManifestInput): Manifest {
  const { environment: env, runs, requested, available, after, ...rest } = o;
  const suites = runs.map(suiteEntry);
  const changed = changes(env, after);
  const problems = [
    ...(o.typecheck.ok ? [] : ['typecheck failed']),
    ...requested.filter((s) => !runs.some((r) => r.suite === s)).map((s) => `${s} was asked for and did not run`),
    ...suites.flatMap((s) => s.problems.map((p) => `${s.suite}: ${p}`)),
    ...(changed.length ? [`the checkout changed meanwhile: ${changed.join(', ')}`] : []),
  ];
  const left_out = available.filter((s) => !requested.includes(s));
  const totals = Object.fromEntries(COUNTS.map((k) => [k, suites.reduce((n, s) => n + s[k], 0)])) as unknown as CaseCounts;
  /** Without these it may be a success, but nobody can say of what, or that it is all. */
  const missing = [
    ...(env.commit === UNKNOWN ? ['this is no Git checkout, or Git did not say which commit it is'] : []),
    ...(env.dirty === null || after.dirty === null ? ['Git did not say whether files differ from the commit'] : []),
    ...(env.dirty?.length ? [`the checkout has ${env.dirty.length} changed files, so this is not a record of ${env.commit}`] : []),
    ...(isVerifiedBuild(env.build) && env.inputs !== null && after.inputs !== null ? [] : ['not all of the code and the tests could be read, so a change meanwhile may have gone unseen']),
    ...(o.scope === 'full' && env.rex_api_revision === null ? ['Rex did not say its API revision'] : []),
    ...(totals.unexercised ? [`${totals.unexercised} cases passed without checking all that they are for (unexercised)`] : []),
    ...(totals.passed ? [] : ['no case passed in full']),
  ];
  const notes = [...missing, ...(left_out.length ? [`not asked for: ${left_out.join(', ')}`] : [])];
  return {
    version: 1,
    ...rest,
    result: problems.length ? 'fail' : 'pass',
    complete: o.scope === 'full' && !problems.length && !left_out.length && !missing.length,
    environment: env,
    after,
    suites,
    totals,
    left_out,
    leftovers: allLeftovers(suites),
    problems,
    notes,
  };
}

const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const listOf = (title: string, items: string[]): string[] => (items.length ? ['', `## ${title}`, '', ...items.map((i) => `- ${i.replaceAll('\n', ' ')}`)] : []);

/** One line on what the whole is worth. */
function headline(m: Manifest): string {
  if (m.complete) return 'The whole matrix passed on this commit.';
  if (m.result === 'fail') return 'This is not a complete verification of the commit.';
  return `What ran passed. This is not a complete verification of the commit${m.notes.length ? `: ${m.notes.join('; ')}` : ''}.`;
}

/** What is known of the processes and sockets that were left, in a few words. */
function leftWords(l: Leftovers, audited: boolean): string {
  if (!audited) return 'no isolated server was started';
  const found = `${l.processes.length} processes, ${l.sockets.length} sockets`;
  if (l.status === 'verified') return 'no process, no socket';
  return l.status === 'found' ? `**${found}**` : `**not known for certain** (found: ${found})`;
}

export function manifestMarkdown(m: Manifest): string {
  const e = m.environment;
  const row = (name: string, c: CaseCounts, more: string[]) => `| ${[name, ...COUNTS.map((k) => String(c[k])), ...more].map(cell).join(' | ')} |`;
  return [
    `# Release verification: ${m.result.toUpperCase()}`,
    '',
    `Scope: ${m.scope}. ${cell(headline(m))}`,
    '',
    '| | |',
    '|---|---|',
    `| Commit | \`${e.commit}\`${e.dirty === null ? ' **(changes unknown)**' : e.dirty.length ? ' **with uncommitted changes**' : ''} |`,
    `| rex-wf | ${e.app_version} (build ${e.build}) |`,
    `| Rex | ${e.rex_version ?? 'not found'}${e.rex_api_revision === null ? '' : `, API ${e.rex_api_revision}`} |`,
    `| Node, pnpm | ${e.node}, ${e.pnpm ?? 'not found'} |`,
    `| Platform | ${e.platform} |`,
    `| Time | ${m.started_at} to ${m.finished_at} |`,
    `| Typecheck | ${m.typecheck.ok ? 'passed' : '**failed**'} |`,
    `| Left behind | ${leftWords(m.leftovers, m.suites.some((s) => s.server !== 'none'))} |`,
    '',
    `| Suite | ${COUNTS.join(' | ')} | server | left behind | status | time |`,
    `|---|${COUNTS.map(() => '---:|').join('')}---|---|---|---:|`,
    ...m.suites.map((s) => row(s.suite, s, [s.server, s.server === 'none' ? '' : s.leftovers.status === 'verified' ? 'nothing' : s.leftovers.status, s.status, `${s.duration_s} s`])),
    row('**all**', m.totals, ['', '', m.result, '']),
    ...listOf('Problems', m.problems),
    ...listOf('Unexercised', m.suites.flatMap((s) => s.gaps.map((g) => `${s.suite}: ${g.name}: ${g.why}`))),
    ...listOf('Left behind', [
      ...m.leftovers.processes.map((p) => `process ${p.pid}: ${p.executable ?? 'unknown program'} (${p.match === 'cwd' ? 'works in a folder of the run' : 'names a folder of the run'})`),
      ...m.leftovers.sockets.map((s) => `socket \`${s}\``),
      ...m.leftovers.timed_out_sockets.map((s) => `socket \`${s}\`: no answer in time`),
    ]),
    ...listOf('Notes', m.notes),
    '',
  ].join('\n');
}
