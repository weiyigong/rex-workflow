import fs from 'node:fs';
import path from 'node:path';
import type { AgentDefinition } from '../schema/agents.ts';
import type { Arrival } from '../schema/events.ts';
import type { VerdictSpec } from '../schema/workflow.ts';
import { ITER_FILES } from './paths.ts';

export interface PromptParts {
  ticket: string;
  bin: string;
  iterDir: string;
  /** An agent the user had open already: its sandbox may not allow writes to `iterDir`, so `done` writes for it. */
  attached?: boolean;
  /** Working checkout, or null for attach nodes (their own cwd). */
  cwd: string | null;
  workspaceKind: string | null;
  /** Context Pack sections already assembled (in fixed order), possibly empty. */
  pack: string[];
  /** Role header text when instructions are routed into prompt.md (forks, agy/codex, attach, reentry). */
  role: string | null;
  task: string;
  verdicts: Record<string, VerdictSpec>;
  dataSchema: Record<string, { type: string; of?: string[] }>;
  requiresFiles: string[];
  writesBrief: boolean;
  firstIteration: boolean;
  notes: boolean;
  notesPath: string;
  /** Path of iter-1/prompt.md for warm re-entry reminders. */
  originalPrompt: string | null;
  /**
   * The node's first-round task, rendered with its original input: given to a revision round that
   * starts in a cold session (Restart fresh, `on_reentry: fresh`, a new attached pane), whose
   * re-entry prompt alone only says what to change.
   */
  originalTask?: string | null;
}

/** `[rex-wf <ticket>] Read <abs>/prompt.md and follow it.` (ARCHITECTURE §4.2) */
export function pointer(ticket: string, iterDir: string): string {
  return `[rex-wf ${ticket}] Read ${path.join(iterDir, ITER_FILES.prompt)} and follow it.`;
}

/** The file an agent's role text comes from (relative to the repo), or null when it has inline (or no) instructions. */
export function instructionsFilePath(def: AgentDefinition, repo: string): string | null {
  if (def.instructions || !def.instructions_file) return null;
  return path.isAbsolute(def.instructions_file) ? def.instructions_file : path.join(repo, def.instructions_file);
}

/**
 * The role text. `frozen` is the instructions file's content as `rex-wf run` froze it into the run
 * (null: the file was missing then); undefined (a run created before freezing) reads the live file.
 */
export function roleHeader(def: AgentDefinition, repo: string, frozen?: string | null): string | null {
  let text = def.instructions ?? null;
  const f = instructionsFilePath(def, repo);
  if (f) {
    if (frozen !== undefined) text = frozen ?? `(instructions file not found: ${f})`;
    else {
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        text = `(instructions file not found: ${f})`;
      }
    }
  }
  return text ? text.trim() : null;
}

function finishProtocol(p: PromptParts): string {
  const names = Object.keys(p.verdicts);
  const lines: string[] = [];
  lines.push('## Finish protocol (rex-wf)');
  lines.push('');
  lines.push('You are one node in a workflow; do not start other agents, panes, or workflow runs.');
  const handoff = 'with a `## Handoff` section: what you did, what the next node needs, open issues.';
  if (p.attached) lines.push(`- Your output: pass it to the finish command below, which writes \`${ITER_FILES.output}\` to \`${p.iterDir}\` for you (you may not be allowed to write there). Where the task says to write \`${ITER_FILES.output}\`, this is how. End it ${handoff}`);
  else lines.push(`- Your output folder: \`${p.iterDir}\` — write \`${ITER_FILES.output}\` there. End it ${handoff}`);
  if (p.cwd) lines.push(`- Your working checkout (${p.workspaceKind}): \`${p.cwd}\`${p.workspaceKind === 'scratch' ? ' — disposable: uncommitted edits are discarded when this node runs again; keep notes in your output folder' : ''}.`);
  if (p.notes) lines.push(`- Keep a persistent scratchpad in \`${p.notesPath}\` (plan, decisions, progress) so a fresh session can pick up where you left off${p.attached ? '; skip this if you may not write there' : ''}.`);
  if (p.writesBrief) lines.push(`- Also write \`${path.join(p.iterDir, ITER_FILES.brief)}\`${p.firstIteration ? ' (required)' : ' (optional update)'}: context for implementers — \`path + symbol\` references, invariants, build/test commands, ruled-out approaches.`);
  for (const f of p.requiresFiles) lines.push(`- Required file: \`${path.join(p.iterDir, f)}\`.`);
  lines.push('');
  lines.push('When you are completely finished, run exactly one command:');
  lines.push('');
  const finish = `${p.bin} done ${p.ticket}${names.length === 1 ? '' : ' --verdict <VERDICT>'} --summary "<one line>"`;
  lines.push('```sh');
  if (p.attached) lines.push(`${finish} --output-stdin <<'REX_WF_OUTPUT'`, '<your complete output>', 'REX_WF_OUTPUT');
  else lines.push(finish);
  lines.push('```');
  if (names.length !== 1) {
    lines.push('');
    lines.push('Allowed verdicts:');
    for (const [v, spec] of Object.entries(p.verdicts)) {
      const notes: string[] = [];
      if (spec.exclusive) notes.push('exclusive — cannot be combined');
      else notes.push('may be combined with other non-exclusive verdicts (repeat --verdict)');
      if (spec.requires_data.length) notes.push(`requires ${spec.requires_data.map((k) => `--data ${k}=...`).join(' ')}`);
      if (spec.requires_files.length) notes.push(`requires files ${spec.requires_files.join(', ')} in your output folder`);
      lines.push(`- \`${v}\` (${notes.join('; ')})`);
    }
  }
  const data = Object.entries(p.dataSchema);
  if (data.length) {
    lines.push('');
    lines.push('Data fields:');
    for (const [k, f] of data) lines.push(`- \`--data ${k}=<${f.type === 'node_ref' ? (f.of ?? []).join('|') || 'node id' : f.type === 'number' ? 'number' : f.type === 'boolean' ? 'true|false' : f.of?.join('|') || 'text'}>\``);
  }
  lines.push('');
  if (p.attached) lines.push('If your output is in a file already, pipe that instead: end the command with `--output-stdin < <file>`.');
  else lines.push(`Alternatively pipe your output with \`--output-stdin\` instead of writing ${ITER_FILES.output}.`);
  lines.push(`If you cannot complete the task, run: \`${p.bin} done ${p.ticket} --error "<reason>"\`.`);
  lines.push('If the command rejects your call, fix what it reports and run it again.');
  return lines.join('\n');
}

export function buildPrompt(p: PromptParts): string {
  const out: string[] = [`# rex-wf task ${p.ticket}`, ''];
  if (p.pack.length) {
    out.push(...p.pack.flatMap((s) => [s, '']));
  }
  if (!p.firstIteration && p.originalPrompt) {
    out.push(`> Your original context is in \`${p.originalPrompt}\`; read it again if you no longer have it.`, '');
  }
  if (p.role) out.push('## Role', '', p.role, '');
  if (p.originalTask?.trim()) {
    out.push('## Original task', '', 'You are picking up work on this task in a new session. It is your original assignment, for context; the current request follows under Task.', '', p.originalTask.trim(), '');
  }
  out.push('## Task', '', p.task.trim(), '');
  out.push(finishProtocol(p), '');
  return out.join('\n');
}

export function nudgeText(ticket: string, bin: string, attached = false): string {
  return `[rex-wf ${ticket}] You have not called \`${bin} done ${ticket}\` yet. If you are finished, ${attached ? 'run it now with your output on stdin (--output-stdin)' : 'write output.md and run it now'}; if you are still working, continue and call it when done.`;
}

export function reentryPointer(ticket: string, iterDir: string): string {
  return pointer(ticket, iterDir);
}

/** Map pack items already seen by a live session (warm re-entry rule, SPEC §2.5.4). */
export type SeenPack = Record<string, string>;

export function arrivalsKey(arrivals: Arrival[]): string {
  return arrivals.map((a) => `${a.edge}@${a.iter}`).join(',');
}
