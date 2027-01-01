/** How the files of a run are called, in the file viewer, the Step Inspector and gate.md alike: one name for one file, wherever somebody reads it. */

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
  const alone = (names: readonly string[], name: string) => names.filter((x) => x === name).length === 1;
  const bases = files.map((f) => f.base);
  const whose = files.map(({ base, owner, iter }) => {
    const of = owner?.replace(/\s+/g, ' ').trim();
    return alone(bases, base) || !of ? base : `${of}${iter > 1 ? ` · i${iter}` : ''} · ${base}`;
  });
  return whose.map((name, i) => (alone(whose, name) ? name : `${files[i]!.folder} · ${files[i]!.base}`));
}

const WORDS = new Map([['output.md', 'output'], ['diff.patch', 'diff'], ['shell.log', 'log'], ['report.md', 'report'], ['feedback.md', 'feedback']]);
/** What a file is, in a word: `coder_1 output`. */
export const wordOf = (base: string): string => WORDS.get(base) ?? base;
