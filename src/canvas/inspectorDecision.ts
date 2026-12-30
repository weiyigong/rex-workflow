/**
 * A decision as rows of the Step Inspector: the reason, the choices in real words with where each leads, the note, and
 * the page on which landing is confirmed. The DecisionModel says all of it, and the DecisionCard takes the keys: this
 * only words it for a narrow column.
 */
import { stageName } from './calm.ts';
import { type ChoiceRow, type DecisionModel, type LandingAudit, type Way, diffWord, shortSha } from './decisionModel.ts';
import { plainText } from './buffer.ts';
import { GAP, type Ink, type Piece, type Row, type StepFile, clip, fileRow, heading, linesOf, pair, piece, prose, title } from './inspectorRows.ts';

/**
 * What can be used in a decision, on the card as in the Inspector. A file goes by its path: another one that comes meanwhile
 * moves none of them. `act`: does what Enter does now. `none`: the words that nothing is selected, which are no control.
 */
export type ControlId = `see:${string}` | `pick:${string}` | 'text' | 'ack' | 'send' | 'cancel' | 'confirm' | 'back' | 'close' | 'act' | 'none';

export interface DecisionPageOptions {
  /** The keyboard is in it. */
  active: boolean;
  /** What the keyboard is on, while it is in it. */
  using?: ControlId | null;
  /** The keys that open it, while the keyboard is not in it. */
  keys: readonly string[];
  /** Rows to leave for the note, while one is written. */
  textRows: number;
  /** The evidence in the model's order, then what is not there yet. */
  files: StepFile[];
  notice: Row<never>[];
  meta: Row<never>[];
  reason: Row<never>[];
  routes: Row<never>[];
}

/** How the tests went at the commit (`passed` has a green `✓` before it): the word, its colour, and what else there is to know. */
export const TESTS: Record<string, [word: string, ink: Ink, more?: string]> = {
  passed: ['passed', 'fg'],
  failed: ['FAILED', 'error'],
  skipped: ['SKIPPED', 'needs', 'no test command ran at this commit'],
  'not run': ['not run', 'quiet', 'at this commit'],
  'n/a': ['none to run', 'dim'],
};

const LABEL_W = 10;
/** Columns before the words of a choice, and before its note. */
export const NOTE_X = 5;

const fact = (label: string, text: string, w: number, ink: Ink = 'fg', bold = false): Row<never>[] =>
  linesOf(text, w - LABEL_W).map((t, i) => ({ l: [piece((i ? '' : label).padEnd(LABEL_W), 'dim'), piece(t, ink, bold)] }));

/** What several steps are called together, `both coders`, if their names say what they are. */
export function commonName(ids: string[]): string | null {
  const name = ids.length > 1 ? stageName(ids) : '';
  return name && !name.endsWith(' steps') ? name : null;
}

export const NOTHING_SELECTED = 'Choose an option · nothing selected';

/** What Enter does with the control `using`, in words. Null: nothing. */
export function actionOf(m: DecisionModel, using: ControlId | null): string | null {
  if (using?.startsWith('see:')) return 'Open the file';
  if (using === 'cancel' || using === 'close') return 'Close';
  const c = using?.startsWith('pick:') ? m.choices.find((x) => x.id === using.slice(5)) : undefined;
  return c ? (c.feedback === 'none' ? plainText(c.label).replace(/\s+/g, ' ') : 'Write feedback') : null;
}

/** How often the discussion that this choice opens again can still be, and how many rounds it then has. Null: it opens none. */
export function reopens(m: DecisionModel, c: ChoiceRow): string | null {
  const [way] = m.waysOf(c.id).filter((w) => w.loop);
  const talk = way && m.discussionFrom(way.id);
  if (!way?.loop || !talk) return null;
  const left = Math.max(0, way.loop.max - way.loop.count);
  return `${left || 'no'} ${left === 1 ? 'reopen' : 'reopens'} left${left && talk.rounds ? `, up to ${talk.rounds} rounds each` : ''}`;
}

/** Where some steps are, by name. */
function namesOf(ways: readonly Way[]): string {
  return commonName([...new Set(ways.map((x) => x.id))]) ?? [...new Set(ways.map((x) => x.to?.label ?? x.id))].join(', ');
}

/**
 * What to know before choosing `c` if a way back of it is used up and stops on a hold. The other edges of the choice are
 * taken all the same: only without any does nothing start. Null: no way of it stops.
 */
export function holdOf(m: DecisionModel, c: ChoiceRow): string | null {
  const ways = m.waysOf(c.id);
  const over = ways.find((w) => w.stops);
  if (!over?.loop) return null;
  const why = `${reopens(m, c) ? 'No reopens' : 'No retries'} left (${over.loop.count}/${over.loop.max} used): `;
  const others = ways.filter((w) => !w.stops);
  if (others.length) return `${why}going back stops on a hold, but "${plainText(c.label)}" still goes on to ${namesOf(others)}.`;
  return `${why}"${plainText(c.label)}" stops the run on a hold${c.feedback === 'none' ? '' : ', and a note starts nothing'}.`;
}

/** `both coders ↺ 1/3 · note`: where a choice leads, and what else it asks for. */
export function leadsTo(m: DecisionModel, c: ChoiceRow): string {
  const all = m.waysOf(c.id);
  const ways = all.filter((x) => !x.stops);
  const spent = all.length > ways.length ? (reopens(m, c) ?? 'no retries left') : null;
  const ends = ways.length > 0 && ways.every((x) => x.to?.type === 'end');
  const loops = ways.flatMap((x) => (x.loop && !x.over ? [`↺ ${x.loop.count}/${x.loop.max}`] : []));
  const on = !ways.length ? '' : ends ? 'ends the run' : [namesOf(ways), ...new Set(loops)].join(' ');
  const where = [on, spent && `${spent}: ${on ? 'going back stops on a hold' : 'the run stops here, on a hold'}`].filter(Boolean).join(' · ');
  return [where, all.some((x) => x.over) ? '' : (reopens(m, c) ?? ''), c.feedback === 'required' ? 'note' : c.feedback === 'optional' ? 'optional note' : '', c.landing ? 'confirm' : ''].filter(Boolean).join(' · ');
}

function choiceRows(m: DecisionModel, c: ChoiceRow, i: number, w: number, on: boolean): Row<ControlId>[] {
  const id: ControlId = `pick:${c.id}`;
  const own = c.keys.find((k) => !/^[1-9]$/.test(k));
  const digit = c.keys.find((k) => /^[1-9]$/.test(k)) ?? ' ';
  const face = linesOf(c.label, w - NOTE_X - (own ? 2 : 0));
  const leads = leadsTo(m, c);
  const ink: Ink = holdOf(m, c) ? 'needs' : 'dim';
  return [
    ...face.map((t, j): Row<ControlId> => ({ l: [...(j ? [piece('     ')] : [piece(' '), { ...piece(` ${digit} `, on ? 'fg' : 'muted', on), mark: 'plate' as const }, piece(' ')]), { ...piece(t, 'fg', on), mark: 'bold' as const }], ...(own && !j ? { r: [piece(own, 'muted')] } : {}), id })),
    ...(leads ? linesOf(leads, w - 7).map((t, j): Row<ControlId> => ({ l: [piece(j ? '       ' : '     → ', ink), piece(t, ink)], id })) : []),
  ];
}

/** What Enter does now, or that nothing is selected: as many rows for either, so that the choices under it stay where they are. A row that only keeps the place is nothing to click on. */
function actionRows(m: DecisionModel, using: ControlId | null, w: number): Row<ControlId>[] {
  const act = actionOf(m, using);
  const none = linesOf(NOTHING_SELECTED, w - 2);
  const says = act ? linesOf(`Enter · ${act}`, w - 2) : none;
  const id: ControlId | null = !act ? 'none' : using!.startsWith('pick:') ? 'act' : null;
  return Array.from({ length: Math.max(none.length, says.length) }, (_, i): Row<ControlId> => ({ l: [piece('  '), piece(says[i] ?? ' ', 'fg', true)], ...(id && says[i] !== undefined ? { id } : {}) }));
}

/** `unit SKIPPED`: how each test step went, where there are several. */
export const outcomesOf = (a: LandingAudit): string[] => (a.outcomes.length < 2 ? [] : a.outcomes.map((o) => `${o.node}: ${TESTS[o.status]?.[0] ?? o.status}`));

function confirmRows(m: DecisionModel, choice: ChoiceRow, a: LandingAudit, acked: boolean, w: number): Row<ControlId>[] {
  const diff = diffWord(a.diff);
  const [tests, ink, more] = TESTS[a.tests] ?? [a.tests, 'quiet' as Ink];
  const note = m.noteFor(choice);
  const needs = a.ackRequired && !acked;
  const shaW = Math.min(20, w - LABEL_W);
  const key = (k: string): Piece[] => [piece(k, 'fg', true)];
  const sha = a.sha ?? '';
  return [
    ...prose(a.question, w, 'fg', true),
    GAP,
    ...(a.branch ? fact('Branch', a.branch, w) : []),
    ...fact('Commit', a.sha ? shortSha(a.sha) : 'none', w, 'fg', true),
    ...Array.from({ length: Math.ceil(sha.length / shaW) }, (_, i): Row<never> => ({ l: [piece(' '.repeat(LABEL_W)), piece(sha.slice(i * shaW, (i + 1) * shaW), 'dim')] })),
    ...(a.commits ? fact('Changes', a.commits, w) : []),
    ...(a.base ? fact('Base', shortSha(a.base), w, 'muted') : []),
    ...a.then.flatMap((t, i) => fact(i ? '' : 'Then', t, w)),
    ...(diff ? fact('Diff', diff, w, 'needs') : []),
    ...fact('Tests', tests, w, ink, ink !== 'dim').map((r, i) => (i || a.tests !== 'passed' ? r : { l: [r.l[0]!, piece('✓ ', 'ok', true), ...r.l.slice(1)] })),
    ...(more ? fact('', more, w, 'muted') : []),
    ...outcomesOf(a).flatMap((o) => fact('', o, w, 'muted')),
    ...a.overrides.flatMap((o) => fact('Override', o, w)),
    ...(note ? fact('Note', note, w) : []),
    GAP,
    ...(a.ackRequired ? linesOf(`${acked ? '[x]' : '[ ]'} Land untested code at ${shortSha(a.token)}`, w - 4).map((t, i): Row<ControlId> => ({ l: [piece(i ? '      ' : '  ', 'fg'), piece(t, 'fg', true)], ...(i ? {} : { r: key('A') }), id: 'ack' })) : []),
    ...pair<ControlId>([piece(`  ${clip(choice.label, w - 2)}`, needs ? 'dim' : 'fg')], needs ? [piece('y, once accepted', 'dim')] : key('y'), w, 'confirm'),
    { l: [piece('  Back')], r: key('n'), id: 'back' },
  ];
}

export function decisionPage(m: DecisionModel, w: number, o: DecisionPageOptions): Row<ControlId>[] {
  const p = m.phase.kind === 'sending' ? m.phase.from : m.phase;
  const head = (state: Piece[]) => title(m.label, state, w);
  const says: Row<never>[] = m.phase.kind === 'sending' ? [GAP, ...prose('Sending your decision…', w, 'fg', true)] : m.notice ? [GAP, ...prose(m.notice.text, w, m.notice.error ? 'error' : 'fg', true)] : [];
  if (p.kind === 'stale') {
    const wrote = m.draft.trim() ? [GAP, heading('What you wrote'), ...prose(m.draft.trimEnd(), w, 'fg')] : [];
    return [...head([]), ...prose(`◇ decision · iter ${m.iter}`, w), GAP, ...prose(`STALE · ${p.why}`, w, 'needs', true), ...prose('Nothing can be decided here any more.', w), ...wrote];
  }
  const you = head([piece('needs you', 'needs', true)]);
  if (p.kind === 'confirming') return [...you, ...prose(`◇ ${p.choice.label} · step 2 of 2`, w), ...o.notice, ...says, GAP, ...confirmRows(m, p.choice, p.audit, p.acked, w)];
  if (p.kind === 'decided') return [...you, ...prose(`Decided: ${p.choice.label}`, w)];
  const writing = p.kind === 'writing' ? p.choice : null;
  const choices = m.choices.flatMap((c, i) => {
    const on = writing?.id === c.id;
    const rows = choiceRows(m, c, i, w, on);
    if (!on) return rows;
    const warns = holdOf(m, c);
    const note: Row<ControlId> = { l: [piece('     Note', 'dim')], r: [piece(c.feedback, 'dim')], id: `pick:${c.id}` };
    return [...rows, ...(warns ? linesOf(warns, w - NOTE_X).map((t): Row<ControlId> => ({ l: [piece('     '), piece(t, 'needs', true)], id: `pick:${c.id}` })) : []), note, ...Array.from({ length: o.textRows }, (): Row<ControlId> => ({ l: [], id: 'text' }))];
  });
  const evidence = o.files.flatMap((f) => fileRow<ControlId>(f, w, `see:${f.path}`));
  return [
    ...you,
    ...(o.active ? prose(`◇ your decision · iter ${m.iter}`, w) : o.meta),
    ...o.notice,
    ...says,
    ...(o.reason.length ? [GAP, ...o.reason] : []),
    GAP,
    ...(o.active ? [heading('Choices')] : pair([piece('Choices · preview', 'dim')], o.keys.length ? [...o.keys.flatMap((k, i) => [...(i ? [piece(' or ', 'dim')] : []), piece(k, 'fg', true)]), piece(' to choose', 'dim')] : [], w)),
    ...(o.active && m.phase.kind === 'choosing' ? actionRows(m, o.using ?? null, w) : []),
    ...choices,
    ...(evidence.length ? [GAP, heading('Evidence'), ...evidence] : []),
    ...(writing || !o.routes.length ? [] : [GAP, ...o.routes]),
  ];
}
