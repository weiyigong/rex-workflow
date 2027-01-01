import fs from 'node:fs';
import path from 'node:path';
import type { Arrival } from '../schema/events.ts';
import { NONE, renderTemplate, type TemplateRef } from '../schema/template.ts';
import { FAILURE_PORT, type GateNode, type WorkflowNode, agentWorkspace, gateChoices, isJsonShell } from '../schema/workflow.ts';
import type { RunCore, RunState } from './core.ts';
import { discussionOf, exchangesText } from './discussion.ts';
import { ITER_FILES, type RunPaths } from './paths.ts';
import { readChecked, readText, realDir } from './runFiles.ts';

/** Info about the latest completed iteration of a node, as exposed to templates / input.json. */
export interface NodeInfo {
  iter: number;
  dir: string;
  path: string;
  diff: string | null;
  log: string | null;
  ref: string | null;
  branch: string | null;
  data: Record<string, string>;
}

export function nodeInfo(core: RunCore, paths: RunPaths, id: string): NodeInfo | null {
  const n = core.node(id);
  const c = n.completed;
  if (!c) return null;
  const def = core.def(id);
  const dir = paths.iterDir(id, c.iter);
  // A `session: reuse:` node works in its chain root's checkout, on the root's branch.
  const rootId = core.sessionRootId(id);
  const root = core.def(rootId);
  const isWorktree = def.type === 'agent' && root.type === 'agent' && agentWorkspace(root) === 'worktree';
  return {
    iter: c.iter,
    dir,
    path: path.join(dir, def.type === 'report' ? ITER_FILES.report : def.type === 'gate' ? ITER_FILES.feedback : ITER_FILES.output),
    diff: isWorktree ? path.join(dir, ITER_FILES.diff) : null,
    log: def.type === 'shell' ? path.join(dir, ITER_FILES.shellLog) : null,
    ref: isWorktree ? (c.snapshot?.sha ?? null) : null,
    branch: isWorktree ? paths.branch(rootId) : null,
    data: c.data,
  };
}

/** What feedback.md of a decision says. The log has all of it. */
export function feedbackText(def: GateNode, d: RunState['gateDecisions'][number]): string {
  const label = gateChoices(def).find((x) => x.id === d.choice)?.label ?? d.choice;
  return `# ${d.feedback?.source ?? `${def.id}: ${label}`}\n\n${(d.feedback?.note ?? d.note)?.trim() || '(no note)'}\n`;
}

/**
 * What was said at an iteration of a gate: its feedback.md, but only while that says what was decided. Where it cannot be
 * written, or something else is in its place, whoever comes next is given the words themselves, as the log has them.
 */
export function gateFeedback(core: RunCore, paths: RunPaths, def: GateNode, iter: number): { file: string } | { text: string } | null {
  const d = core.state.gateDecisions.findLast((x) => x.node === def.id && x.iter === iter);
  if (!d) return null;
  const file = path.join(paths.iterDir(def.id, iter), ITER_FILES.feedback);
  const text = feedbackText(def, d);
  try {
    if (readText(file, realDir(paths.runDir)) === text) return { file };
  } catch {
    // not to be read: the log is
  }
  return { text: text.trim() };
}

/** What a back-edge source leaves as feedback (SPEC §2.4 `{{feedback}}`): the path of its file, or the words of a decision that has none. */
export function feedbackOf(core: RunCore, paths: RunPaths, a: Arrival): string | null {
  const def = core.def(a.from);
  if (def.type === 'wait') return null; // it leaves no file: what a signal said is in the arrivals
  const dir = paths.iterDir(a.from, a.iter);
  if (def.type === 'gate') {
    const said = gateFeedback(core, paths, def, a.iter);
    return said && ('file' in said ? said.file : said.text);
  }
  if (def.type === 'shell') return path.join(dir, ITER_FILES.shellLog);
  return path.join(dir, ITER_FILES.output);
}

/** Extract the `## Handoff` section of an output.md (or the start of the file), bounded. Only of a file that is in `runDir`: a step may have left a link there. */
export function handoffOf(file: string, runDir: string, maxBytes = 2000): string | null {
  let text: string;
  try {
    text = readChecked(file, realDir(runDir), (fd) => fs.readFileSync(fd, 'utf8'));
  } catch {
    return null;
  }
  const m = /^#{1,3}\s*Handoff\b.*$/im.exec(text);
  let body = m ? text.slice(m.index + m[0].length) : text;
  if (m) {
    const next = /^#{1,3}\s+\S/m.exec(body);
    if (next) body = body.slice(0, next.index);
  }
  return bounded(body.trim(), maxBytes, file) || null;
}

/** As much of `text` as `maxBytes` have room for. */
export const cutTo = (text: string, maxBytes: number): string =>
  Buffer.byteLength(text) <= maxBytes ? text : Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');

/** `text`, cut to `maxBytes` where it is longer, with the file that has all of it. */
function bounded(text: string, maxBytes: number, file: string): string {
  const cut = cutTo(text, maxBytes);
  return cut === text ? text : `${cut}\n… (truncated; full text: ${file})`;
}

/**
 * What a command said of itself in the iteration that arrived, as the log has it. Never from its result file:
 * one that failed or timed out may have written a summary too, and that counts for nothing.
 */
export function shellSummary(core: RunCore, a: Arrival): string | null {
  if (!isJsonShell(core.def(a.from))) return null;
  const rec = core.node(a.from).history.find((h) => h.iter === a.iter);
  if (!rec?.verdicts || rec.status !== 'ok' || rec.manual || rec.verdicts.includes(FAILURE_PORT.shell!)) return null;
  return rec.summary ?? null;
}

/** What came with the signal that ended the wait of the iteration that arrived; null: none did (it timed out, or was completed by hand). */
export function signalSummary(core: RunCore, a: Arrival): string | null {
  const rec = core.node(a.from).history.find((h) => h.iter === a.iter);
  return rec && !rec.manual && rec.verdicts?.includes('received') ? (rec.summary ?? null) : null;
}

/** Flatten join pass-through arrivals into their underlying inputs. */
export function flattenArrivals(arrivals: Arrival[]): Arrival[] {
  return arrivals.flatMap((a) => (a.via?.length ? flattenArrivals(a.via) : [a]));
}

export function formatArrivals(core: RunCore, paths: RunPaths, arrivals: Arrival[], maxBytesEach = 2000): string {
  const flat = flattenArrivals(arrivals).filter((a) => core.def(a.from).type !== 'start');
  if (!flat.length) return NONE;
  return flat
    .map((a) => {
      const def = core.def(a.from);
      const dir = paths.iterDir(a.from, a.iter);
      const lines = [`- **${a.from}** (iter ${a.iter}) → ${a.verdicts.join(', ') || a.port}${a.exhausted ? ' (loop limit reached)' : ''}`];
      if (def.type === 'agent') {
        lines.push(`  - output: ${path.join(dir, ITER_FILES.output)}`);
        if (agentWorkspace(def) === 'worktree') lines.push(`  - diff: ${path.join(dir, ITER_FILES.diff)}`);
        // As the log has it: by now anything can be where the result was.
        const said = core.node(a.from).history.find((h) => h.iter === a.iter)?.summary;
        const handoff = handoffOf(path.join(dir, ITER_FILES.output), paths.runDir, maxBytesEach) ?? (said ? bounded(said, maxBytesEach, paths.eventsFile) : null);
        if (handoff) lines.push(indent(`handoff:\n${handoff}`, '    '));
      } else if (def.type === 'shell') {
        lines.push(`  - log: ${path.join(dir, ITER_FILES.shellLog)}`);
        const summary = shellSummary(core, a);
        if (summary) lines.push(indent(`summary:\n${bounded(summary, maxBytesEach, path.join(dir, ITER_FILES.shellResult))}`, '    '));
      } else if (def.type === 'wait') {
        lines.push(`  - signal: ${def.signal}`);
        const summary = signalSummary(core, a);
        if (summary) lines.push(indent(`summary:\n${bounded(summary, maxBytesEach, paths.eventsFile)}`, '    '));
      } else if (def.type === 'gate') {
        const said = gateFeedback(core, paths, def, a.iter);
        if (said) lines.push('file' in said ? `  - human note: ${said.file}` : indent(`human note:\n${bounded(said.text, maxBytesEach, paths.eventsFile)}`, '    '));
      }
      return lines.join('\n');
    })
    .join('\n');
}

function indent(s: string, pad: string): string {
  return s
    .split('\n')
    .map((l) => pad + l)
    .join('\n');
}

export interface RenderContext {
  core: RunCore;
  paths: RunPaths;
  node: WorkflowNode;
  iter: number;
  arrivals: Arrival[];
  integrationBranch?: string;
}

/**
 * Test status at the approved SHA, worded for reports (`{{run.test_status}}`, summary.md). "overridden" /
 * "acknowledged" only when that override is actually recorded for this SHA: an approval that never
 * landed (or a status that changed after the gate) has none.
 */
export function approvedTestStatus(core: RunCore): string | null {
  const sha = core.state.approvedSha;
  if (!sha) return null;
  const has = (kind: string) => core.state.overrides.some((o) => o.kind === kind && o.sha === sha);
  switch (core.state.tests.get(sha)) {
    case 'passed':
      return 'passed';
    case 'failed':
      return has('test_override') ? 'failed (overridden)' : 'failed';
    case 'skipped':
      return has('untested_ack') ? 'SKIPPED (acknowledged untested)' : 'SKIPPED';
    default:
      return 'not run';
  }
}

/** Template resolver bound to one activation (SPEC §2.4). */
export function resolver(ctx: RenderContext): (ref: TemplateRef) => string | null {
  const { core, paths } = ctx;
  const meta = core.state.meta;
  return (ref) => {
    switch (ref.kind) {
      case 'run':
        switch (ref.field) {
          case 'id':
            return paths.runId;
          case 'repo':
            return paths.repo;
          case 'input':
            return meta?.input ?? null;
          case 'base_branch':
            return meta?.base_branch ?? null;
          case 'base_sha':
            return meta?.base_sha ?? null;
          case 'integration_branch':
            return paths.integrationBranch;
          case 'integration_diff':
            return fs.existsSync(paths.integrationDiff) ? paths.integrationDiff : null;
          case 'approved_sha':
            return core.state.approvedSha;
          case 'test_status':
            return approvedTestStatus(core);
        }
        return null;
      case 'discussion': {
        const d = discussionOf(core);
        return d ? (ref.field === 'exchanges' ? exchangesText(d) : d[ref.field]) : null;
      }
      case 'param':
        return meta && Object.hasOwn(meta.params, ref.key) ? (meta.params[ref.key] ?? null) : null;
      case 'node_id':
        return ctx.node.id;
      case 'iter':
        return String(ctx.iter);
      case 'arrivals':
        return formatArrivals(core, paths, ctx.arrivals);
      case 'feedback': {
        const loopArrival = flattenArrivals(ctx.arrivals).find((a) => a.loop || a.exhausted) ?? (ctx.iter > 1 ? flattenArrivals(ctx.arrivals)[0] : undefined);
        return loopArrival ? feedbackOf(core, paths, loopArrival) : null;
      }
      case 'nodes': {
        const info = nodeInfo(core, paths, ref.node);
        return info ? (info[ref.field] ?? null) : null;
      }
      case 'nodes_data': {
        const info = nodeInfo(core, paths, ref.node);
        return info && Object.hasOwn(info.data, ref.key) ? info.data[ref.key]! : null;
      }
    }
  };
}

export function render(tpl: string, ctx: RenderContext): string {
  return renderTemplate(tpl, resolver(ctx));
}

/** What an integration commit adds to its base branch. `count`: null when it cannot be told. */
export const commitsOver = (count: number | null, branch: string): string => `${count ?? '?'} ${count === 1 ? 'commit' : 'commits'} over ${branch}`;

/** The landing facts shown by the canvas for both live and simulated gates. */
export function landingText(confirmLabel: string, sha: string | null, count: number | null, branch: string, tests: string, overrides: string[], untested = false): string {
  return `${confirmLabel}: ${sha ? `${sha.slice(0, 10)} (${commitsOver(count, branch)})` : 'no integration branch'}; tests: ${untested ? 'SKIPPED (no test command ran)' : tests}${overrides.length ? `; overrides: ${overrides.join('; ')}` : ''}${untested ? '; press A to land untested code' : ''}`;
}
