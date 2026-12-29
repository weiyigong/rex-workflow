/**
 * What became of the test cases that somebody asked for, from Vitest's JSON report.
 *
 * The report says `skipped` of a case that skipped itself and of one that `-t` left out alike. Only the first is a
 * failure here, so the names are matched again, the way Vitest 5 does it: the titles are joined with " > ". The `fullName`
 * of the report has spaces there, and would match other cases.
 *
 *   node scripts/caseReport.ts <results.json> [pattern]     exit 1: something that was asked for did not run
 */
import fs from 'node:fs';
import path from 'node:path';

export interface VitestReport {
  testResults: { name: string; status: string; message?: string; assertionResults: VitestCase[] }[];
}
export interface VitestCase {
  ancestorTitles: string[];
  title: string;
  status: string;
  /** `unexercised`: set by a case that passed, but could not check all that it is there for on this machine, and says what. */
  meta?: { unexercised?: unknown };
}

export interface CaseCounts {
  /** All that was asked for: the sum of passed, failed, skipped and unexercised. */
  requested: number;
  /** Those that ran to an end: passed, failed and unexercised. */
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  unexercised: number;
}
export interface CaseResult extends CaseCounts {
  failures: string[];
  skips: string[];
  gaps: { name: string; why: string }[];
  /** Why this is no success, in words. Empty: it is one. */
  problems: string[];
}

/** The name that `-t` is matched with. A title that is empty has its place in it too. */
export const caseName = (t: Pick<VitestCase, 'ancestorTitles' | 'title'>): string => [...t.ancestorTitles, t.title].join(' > ');

export function readCases(report: VitestReport, pattern?: string): CaseResult {
  const wanted = pattern === undefined ? null : new RegExp(pattern);
  const r: CaseResult = { requested: 0, executed: 0, passed: 0, failed: 0, skipped: 0, unexercised: 0, failures: [], skips: [], gaps: [], problems: [] };
  /** Those that ran although the pattern does not match them: then Vitest and this do not mean the same by it. */
  const strays: string[] = [];
  let good = 0;
  for (const file of report.testResults) {
    for (const t of file.assertionResults) {
      const name = caseName(t);
      const ran = t.status === 'passed' || t.status === 'failed';
      const meant = !wanted || wanted.test(name);
      if (!ran && !meant) continue;
      if (!meant) strays.push(name);
      r.requested++;
      if (ran) r.executed++;
      const why = t.meta?.unexercised;
      if (meant && t.status === 'passed') good++;
      if (t.status === 'failed') r.failed++, r.failures.push(name);
      else if (!ran) r.skipped++, r.skips.push(name);
      else if (why) r.unexercised++, r.gaps.push({ name, why: String(why) });
      else r.passed++;
    }
    // A file that could not be loaded, or whose hooks failed, may have no failed case to show for it.
    if (file.status === 'failed' && !file.assertionResults.some((t) => t.status === 'failed')) r.problems.push(`${path.basename(file.name)} failed: ${(file.message || 'no reason given').split('\n')[0]}`);
  }
  if (r.failed) r.problems.push(`${r.failed} of ${r.requested} cases failed: ${r.failures.join('; ')}`);
  if (r.skipped) r.problems.push(`${r.skipped} of ${r.requested} cases did not run: ${r.skips.join('; ')}`);
  if (strays.length) r.problems.push(`${strays.length} cases ran that ${pattern} does not match: ${strays.join('; ')}`);
  if (!good) r.problems.push(`no case passed${pattern === undefined ? '' : ` that matches ${pattern}`}`);
  return r;
}

if (import.meta.main) {
  const [file, pattern] = process.argv.slice(2);
  const r = readCases(JSON.parse(fs.readFileSync(file!, 'utf8')) as VitestReport, pattern);
  for (const g of r.gaps) console.log(`unexercised: ${g.name}: ${g.why}`);
  for (const p of r.problems) console.error(p);
  process.exitCode = r.problems.length ? 1 : 0;
}
