/** How the files of a run are called, in the file viewer, the Step Inspector and gate.md alike: one name for one file, wherever somebody reads it. */
import type { NodeView } from './ipc.ts';
import { plainText } from './text.ts';

/** `owner`: the label of the step that it is of. `folder`: what tells it from the rest when its owner does not. */
export interface OwnedFile {
  base: string;
  owner: string | null;
  iter: number;
  folder: string;
}

/** The last two folders of a file on disk: `coder_1/iter-4`. */
export const folderOf = (file: string): string => file.split('/').slice(-3, -1).join('/');

/** A file of a step, which need not be there. `iter` 0: the step has not run. */
export const stepFile = (id: string, label: string, iter: number, base: string): OwnedFile => ({ base, owner: label, iter, folder: iter ? `${id}/iter-${iter}` : id });

/** What `show` means by a file of a step of that type, as `nodeInfo` has it: by the output of a script not its log. */
export const shownBase = (type: string | undefined, artifact: 'output' | 'diff' | 'log'): string =>
  artifact === 'diff' ? 'diff.patch' : artifact === 'log' ? 'shell.log' : type === 'report' ? 'report.md' : type === 'gate' ? 'feedback.md' : 'output.md';

/** Names that tell `files` apart. Where two have one name, it says first whose they are: Rex cuts a long one at its end. */
export function namesOf(files: readonly OwnedFile[]): string[] {
  const shown = (text: string) => plainText(text).replace(/\s+/g, ' ').trim();
  // Two names that look the same are one name here, whatever else is in them.
  const seen = (name: string) => name.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFC');
  const alone = (names: readonly string[], name: string) => names.filter((x) => seen(x) === seen(name)).length === 1;
  const bases = files.map((f) => shown(f.base));
  const whose = files.map(({ owner, iter }, i) => {
    const of = shown(owner ?? '');
    return alone(bases, bases[i]!) || !seen(of) ? bases[i]! : `${of}${iter > 1 ? ` · i${iter}` : ''} · ${bases[i]}`;
  });
  // A folder may be what another step is called: that one goes by its folder too then.
  for (let names = whose; ; ) {
    const next = names.map((name, i) => (alone(names, name) ? name : `${shown(files[i]!.folder)} · ${bases[i]}`));
    if (next.every((name, i) => name === names[i])) return names;
    names = next;
  }
}

const WORDS = new Map([['output.md', 'output'], ['diff.patch', 'diff'], ['shell.log', 'log'], ['report.md', 'report'], ['feedback.md', 'feedback']]);
/** What a file is, in a word: `coder_1 output`. */
export const wordOf = (base: string): string => WORDS.get(base) ?? base;

/** Why the daemon names the integration diff of a gate as refused: what is on the disk, if anything, is not of the commit that is to be reviewed. */
export const WITHHELD = 'unavailable';
export const isWithheld = (n: Pick<NodeView, 'refused_artifacts'> | undefined, file: string): boolean => !!n?.refused_artifacts?.some((r) => r.file === file && r.why === WITHHELD);
