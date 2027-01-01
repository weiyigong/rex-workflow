/**
 * gate.md: what somebody reads before deciding at a gate, mostly in a narrow split beside the canvas. What is to be
 * decided now comes first, and the paths to copy last. Agents are not given this: they get `formatArrivals`.
 */
import path from 'node:path';
import { graphemes, plainText, textWidth } from '../canvas/buffer.ts';
import { stepNames } from '../canvas/shapes.ts';
import type { Arrival } from '../schema/events.ts';
import { type OwnedFile, WITHHELD, folderOf, namesOf, stepFile, wordOf } from '../schema/fileNames.ts';
import type { DiffStatus } from '../schema/ipc.ts';
import { NONE } from '../schema/template.ts';
import { type GateNode, agentWorkspace, gateChoices } from '../schema/workflow.ts';
import type { RunCore } from './core.ts';
import { discussionOf, exchangesText } from './discussion.ts';
import { ITER_FILES, type RunPaths } from './paths.ts';
import { commitsOver, cutTo, flattenArrivals, gateFeedback, handoffOf, shellSummary, signalSummary } from './render.ts';
import { GONE, checkFile, realDir } from './runFiles.ts';

/** A file to name under Files. `node`: null for one of the run. `file`: null where the step has none. */
export interface GateFile { node: string | null; iter: number; base: string; file: string | null }

export interface GateTextInput {
  node: GateNode;
  iter: number;
  arrivals: Arrival[];
  sha: string | null;
  /** Git could not say what `sha` is: nobody knows whether there is a commit. */
  unknown?: boolean;
  /** Null: there is no integration to review at this gate. */
  diff: DiffStatus | null;
  /** How many commits `sha` is over the base branch, where that can be told. */
  count: number | null;
  /** Of the review that this text is written for. */
  revision: number;
  /** What the gate is to show, in its order. */
  show: GateFile[];
}

/** A split of 58 columns less the line numbers of the viewer. A full commit after `Integration: ` is as long. */
const WIDTH = 53;
/** Of one text, as agents get it. */
const MAX_BYTES = 2000;
/** Of the note of an override, as what the steps said comes after it. */
const MAX_NOTE = { bytes: 300, rows: 6 };
/** A line of somebody else's that starts further in does so only by this much. */
const MAX_INDENT = 16;

/** What to do about a diff that could not be made. */
export const diffRefusal = (d: DiffStatus | null | undefined): string =>
  `So nobody can review what would land, and nothing lands. Choose to land once more to generate it again${d ? ` (or look for yourself: git diff ${d.base_sha.slice(0, 10)}...${d.head_sha.slice(0, 10)})` : ''}, or decide something else`;

const one = (text: string): string => plainText(text).replace(/\s+/g, ' ').trim();

/** Prose without spaces, which can be cut anywhere, and not a path, a commit or a URL. */
const isProse = (word: string): boolean => /[^\x00-\x7f]/.test(word) && !word.includes('/');

/**
 * `text` in lines, the first after `first` and the others after `rest`. A word is never cut, however long it is: it may
 * be a path, a commit or a URL. Only prose that is written without spaces is.
 */
function fill(text: string, first: string, rest = ' '.repeat(textWidth(first))): string[] {
  const out: string[] = [];
  let line = first;
  let begun = false;
  for (const [, gap, word] of text.matchAll(/(\s*)(\S+)/g)) {
    const prose = textWidth(rest + word) > WIDTH && isProse(word!);
    (prose ? graphemes(word!) : [word!]).forEach((part, i) => {
      const more = (begun && !i ? gap! : '') + part;
      if (begun && textWidth(line + more) > WIDTH) {
        out.push(line);
        line = rest + part;
      } else line += more;
      begun = true;
    });
  }
  return [...out, line];
}

/** What a step, a person or Git wrote, each line after `pad`, so that none can be taken for one of ours. */
function quoted(text: string, pad: string): string[] {
  const blank = pad.trimEnd();
  const out: string[] = [];
  for (const line of plainText(text).split(/[\n\u2028\u2029]/)) {
    const [all, own, mark = ''] = /^(\s*)((?:[-*+•]|\d{1,3}[.)])\s{1,4})?/.exec(line)!;
    const lead = pad + ' '.repeat(Math.min(textWidth(own!), MAX_INDENT));
    if (line.trim()) out.push(...fill(line.slice(all.length), lead + mark, lead + ' '.repeat(textWidth(mark))));
    else if (out.length && out.at(-1) !== blank) out.push(blank);
  }
  if (out.at(-1) === blank) out.pop();
  return out;
}

export function gateText(core: RunCore, paths: RunPaths, o: GateTextInput): string {
  const { node, iter, sha, diff } = o;
  const labelOf = (id: string) => core.def(id).label ?? id;
  const names = stepNames(core.wf.nodes.map((n) => ({ id: n.id, label: one(labelOf(n.id)) })));
  const stepOf = (id: string) => names.get(id) ?? id;
  const of = (id: string, at: number, base: string) => ({ node: id, iter: at, base, file: path.join(paths.iterDir(id, at), base) });
  const log: GateFile = { node: null, iter: 1, base: path.basename(paths.eventsFile), file: paths.eventsFile };
  const root = realDir(paths.runDir);

  /** Where there is more to read than what is shown. */
  const cut: GateFile[] = [];
  /** `text` as `quoted` has it, as far as there is room for it, and where `all` of it is. */
  const brief = (text: string, all: GateFile, pad = '  ', max = { bytes: MAX_BYTES, rows: Infinity }): string[] => {
    const plain = plainText(text);
    const short = cutTo(plain, max.bytes);
    // No part of a word that does not fit: it may be a path, a commit or a URL.
    const [begun] = /\S*$/.exec(short)!;
    const word = begun + /^\S*/.exec(plain.slice(short.length))![0];
    const lines = quoted(word === begun || isProse(word) ? short : short.slice(0, short.length - begun.length), pad);
    if (short === plain && lines.length <= max.rows) return lines;
    cut.push(all);
    return [...lines.slice(0, max.rows), `${pad}… truncated, all of it is under Files`];
  };

  const integration = (): string[] => {
    if (!sha || !diff) return o.show.some((f) => f.file === paths.integrationDiff) ? [`Integration diff: unavailable (${o.unknown ? 'Git lookup failed' : 'no integration commit'})`] : [];
    const tests = core.state.tests.get(sha) ?? 'not run';
    return [
      ...fill(`Integration: ${sha}`, '', '  '),
      ...fill(one(commitsOver(o.count, core.state.meta?.base_branch ?? '')), '  '),
      ...(diff.status === 'failed' ? [...fill(`Integration diff: FAILED, ${one(diff.error)}`, '', '  '), ...fill(diffRefusal(diff), '  ')] : diff.empty ? ['Integration diff: empty, nothing changed'] : []),
      `Tests at this SHA: ${tests}`,
      ...(tests === 'skipped' ? ['  no test command ran at this commit'] : []),
    ];
  };
  const review = (): string[] => [
    ...(o.revision > 1 ? ['Review refreshed — recheck current diff.'] : []),
    ...integration(),
    // Also where there is no commit: one that is about none counts at every gate.
    ...core.state.overrides.filter((x) => !x.sha || x.sha === sha).flatMap((x) => [...fill(`Override: ${x.kind} ${x.node}${x.sha ? ` @ ${x.sha.slice(0, 10)}` : ''}`, '', '  '), ...brief(x.note ?? '', log, '  ', MAX_NOTE)]),
  ];

  const discussion = (): string[] => {
    const d = discussionOf(core);
    return d?.reason ? [`Discussion: ${d.reason}`, `  consensus: ${d.consensus}`, `  completed exchanges: ${exchangesText(d)}`] : [];
  };

  /** Why nobody can open it; null: they can. What is on the disk may be the diff of an earlier commit. */
  const refused = (f: GateFile): string | null => {
    if (f.file === paths.integrationDiff && diff?.status !== 'ok') return WITHHELD;
    const is = f.file === null ? { status: 'gone' as const } : checkFile(f.file, root);
    return is.status === 'ok' ? null : is.status === 'denied' ? is.why : GONE;
  };
  const files: GateFile[] = [...o.show];
  /** As in `DecisionModel.seen`: what the agents before the gate changed is only part of it where the gate shows nothing of its own, and what it is to show is its own also while that is not there. */
  const picked = o.show.some((f) => f.file !== null);
  const arrival = (a: Arrival): string[] => {
    const def = core.def(a.from);
    const its = (base: string) => of(a.from, a.iter, base);
    const out = fill(`${stepOf(a.from)} (iter ${a.iter}) -> ${one(a.verdicts.join(', ') || a.port)}${a.exhausted ? ' (loop limit reached)' : ''}`, '- ');
    if (def.type === 'agent') {
      const output = its(ITER_FILES.output);
      files.push(output, ...(!picked && agentWorkspace(def) === 'worktree' ? [its(ITER_FILES.diff)] : []));
      const handoff = handoffOf(output.file, paths.runDir, Infinity);
      const said = core.node(a.from).history.find((h) => h.iter === a.iter)?.summary;
      if (handoff || said) out.push(...(handoff ? brief(handoff, output) : brief(said!, log)));
    } else if (def.type === 'shell') {
      files.push(its(ITER_FILES.shellLog));
      const summary = shellSummary(core, a);
      if (summary) out.push(...brief(summary, log));
    } else if (def.type === 'report') {
      files.push(its(ITER_FILES.report));
    } else if (def.type === 'wait') {
      out.push(...fill(`Signal: ${def.signal}`, '  '));
      const summary = signalSummary(core, a);
      if (summary) out.push(...brief(summary, log));
    } else if (def.type === 'gate') {
      const said = gateFeedback(core, paths, def, a.iter);
      const feedback = its(ITER_FILES.feedback);
      if (said && 'file' in said) files.push(feedback);
      const note = noteOf(core.state.gateDecisions.findLast((x) => x.node === a.from && x.iter === a.iter));
      if (note) out.push(...brief(note, said && 'file' in said ? feedback : log, '  > '));
    }
    return out;
  };

  const before = (): string[] => {
    const last = new Map(core.state.gateDecisions.filter((d) => d.node === node.id && d.iter < iter).map((d) => [d.iter, d]));
    return [...last.values()].sort((a, b) => b.iter - a.iter).flatMap((d) => {
      const note = noteOf(d);
      const choice = gateChoices(node).find((c) => c.id === d.choice)?.label ?? d.choice;
      return [...fill(`iter ${d.iter} · ${one(choice)} (${new Date(d.at).toISOString().slice(0, 16).replace('T', ' ')} UTC)`, '- '), ...(note ? brief(note, log, '  > ') : ['  (no note)'])];
    });
  };

  const choices = (): string[] => {
    const landing = core.graph.landingChoices(node);
    return gateChoices(node).flatMap((c, i) => fill(`${one(c.label)} (\`${c.id}\`)${sha && landing.includes(c.id) ? ` — confirms commit ${sha.slice(0, 10)}` : c.confirm || landing.includes(c.id) ? ' — requires confirmation' : ''}${c.note === 'none' ? '' : `, note ${c.note}`}`, `${i + 1}. `));
  };

  const listed = (): string[] => {
    const all = [...files, ...cut];
    const found = all.flatMap((f, i): (OwnedFile & GateFile & { says: string | null })[] => {
      if (all.findIndex((x) => x.file === f.file && (f.file !== null || (x.node === f.node && x.base === f.base))) < i) return [];
      const why = refused(f);
      const gone = why === GONE;
      if (gone && i >= o.show.length) return [];
      // One that is not there goes by the iteration that its step is in, as in the Inspector.
      const at = gone && f.node !== null ? core.node(f.node).iter : f.iter;
      const owned = f.node === null ? { base: f.base, owner: null, iter: at, folder: folderOf(f.file ?? '') } : stepFile(f.node, labelOf(f.node), at, f.base);
      return [{ ...f, ...owned, says: !gone ? why : at ? 'none' : 'not run yet' }];
    });
    const called = namesOf(found);
    return found.flatMap((f, i) => {
      const label = called[i] !== f.base ? called[i]! : f.node === null ? (f.file === paths.integrationDiff ? 'integration diff' : f.base) : `${stepOf(f.node)}${f.iter ? ` (iter ${f.iter})` : ''} ${wordOf(f.base)}`;
      return f.says === null ? [...fill(`${label}:`, '- '), `  ${f.file}`] : fill(`${label}: ${f.says}`, '- ');
    });
  };

  // One result may have come over several edges: it is told once.
  const results = new Map(flattenArrivals(o.arrivals).filter((a) => core.def(a.from).type !== 'start').map((a) => [JSON.stringify([a.from, a.iter, a.port, a.verdicts, !!a.exhausted]), a]));
  const arrived = [...results.values()].flatMap(arrival);
  const section = (title: string, lines: string[]) => (lines.length ? [`## ${title}`, ...lines] : []);
  // In this order also for what each of them adds to the files.
  const parts = [fill(`${one(labelOf(node.id))} (iter ${iter})`, '# Gate ', '  '), review(), discussion(), section('Arrivals', arrived.length ? arrived : [NONE]), section('Previous decision at this gate', before()), section('Choices', choices()), section('Files', listed())];
  return `${parts.filter((p) => p.length).map((p) => p.join('\n')).join('\n\n')}\n`;
}

const noteOf = (d: RunCore['state']['gateDecisions'][number] | undefined): string | undefined => (d?.feedback?.note ?? d?.note)?.trim();
