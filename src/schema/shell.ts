/**
 * What a `shell` step runs, read from its fields alone: whether a test step does anything, which part of
 * it a shell will read, and which script files it names. Pure: nothing here looks at the disk.
 */
import { MASK, maskParams, redactArgs, redactSecrets } from './redact.ts';
import { NONE, isNoopTestCmd, parseTemplate, renderParams, renderParamsOnly } from './template.ts';

/** The fields these questions are about: a parsed step or the editor's raw JSON. */
export interface ShellCommand {
  cmd?: unknown;
  argv?: unknown;
  readonly [field: string]: unknown;
}

/** `argv` as a list of strings; null when the step has none. */
export function argvOf(n: ShellCommand): string[] | null {
  // A file may hold what is no text there, and cannot even be made one: it is shown as it is written.
  return Array.isArray(n.argv) ? n.argv.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))) : null;
}

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Marks, in a word, a part that only a run knows. No argument can hold a NUL, so it is never one of its own. */
const UNKNOWN = '\0?';
/** Stands for the repository (`{{run.repo}}`, `$REX_WF_RUN_REPO`) in a word, and for the home folder. */
const REPO = '\0repo';
const HOME = '\0home';
const unknown = (w: string): boolean => w.includes(UNKNOWN);

/**
 * A text with its params filled in, and the other variables as marks: they are replaced before any shell
 * reads the text, so quotes around them make no difference.
 */
const marked = (text: string, params: Record<string, string>): string =>
  text.replace(/\{\{[^{}]*\}\}/g, (v) => (/^\{\{\s*run\.repo\s*\}\}$/.test(v) ? REPO : (renderParamsOnly(v, params) ?? UNKNOWN)));

/** One argument as a POSIX shell would have to read it. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command for people to read: `cmd` as written, or `argv` with quotes where an argument needs them. */
export function commandText(n: ShellCommand): string {
  const argv = argvOf(n);
  if (!argv) return typeof n.cmd === 'string' ? n.cmd : '';
  // A variable needs no quotes to be read as one argument here.
  return argv.map((a) => (/^(\{\{[^{}]*\}\}|[A-Za-z0-9_@%+=:,./-])+$/.test(a) ? a : shellQuote(a))).join(' ');
}

/** Arguments as they may be shown, in one line. */
export const shownArgs = (argv: readonly string[]): string =>
  redactArgs(argv).map((a) => (a.includes(MASK) && !/\s/.test(a) ? a : commandText({ argv: [a] }))).join(' ');

/**
 * The command of a step for people to read, wherever that is: with the params that are known, without what is secret in it.
 * A secret param is masked before it is filled in: nothing in the finished command would say what it was. Never to be run.
 */
export function displayCommand(n: ShellCommand, params: Readonly<Record<string, string>>): string {
  const safe = maskParams(params);
  const argv = argvOf(n);
  return argv ? shownArgs(argv.map((a) => renderParams(a, safe))) : redactSecrets(renderParams(String(n.cmd ?? ''), safe));
}

// -----------------------------------------------------------------------------
// Programs that run another one, and what they run
// -----------------------------------------------------------------------------

/** Options that take the next word as their value, by program. */
interface Launcher {
  value: RegExp;
  /** Words of its own before the program: the seconds of `timeout`. */
  skip?: number;
  /** `uv run x`: only after this word does it run anything. */
  sub?: string;
}
const LAUNCHERS: Record<string, Launcher> = {
  env: { value: /^(-u|--unset|-C|--chdir|-P)$/ },
  nohup: { value: /^$/ },
  command: { value: /^$/ },
  exec: { value: /^-a$/ },
  time: { value: /^(-o|-f)$/ },
  nice: { value: /^-n$/ },
  caffeinate: { value: /^-[tw]$/ },
  timeout: { value: /^(-k|-s|--kill-after|--signal)$/, skip: 1 },
  gtimeout: { value: /^(-k|-s|--kill-after|--signal)$/, skip: 1 },
  uv: { value: /^(-p|--python|--with|--with-requirements|--env-file|--directory|--project|--extra|--group)$/, sub: 'run' },
  poetry: { value: /^$/, sub: 'run' },
  pipenv: { value: /^$/, sub: 'run' },
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Where the program itself stands in `argv`, past `env A=b nohup …`; -1 when it cannot be told. */
function programAt(argv: readonly string[]): number {
  let i = 0;
  for (let guard = 0; guard < 8; guard++) {
    const name = baseName(argv[i] ?? '');
    const l = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : undefined;
    if (!l) return i < argv.length ? i : -1;
    if (l.sub && argv[i + 1] !== l.sub) return i;
    i += l.sub ? 2 : 1;
    for (; i < argv.length; i++) {
      const a = argv[i]!;
      if (name === 'env' && ASSIGNMENT.test(a)) continue;
      // `env -S "python3 -u"` is split by env itself; -C moves the folder.
      if (name === 'env' && /^(-S|--split-string|-C|--chdir)/.test(a)) return -1;
      if (!a.startsWith('-') || a === '-') break;
      if (l.value.test(a)) i++;
    }
    i += l.skip ?? 0;
  }
  return -1;
}

const SHELLS = /^(sh|bash|zsh|dash|ksh)$/;

/**
 * Where in `argv` a shell finds a command line to read (`sh -c "…"`), or -1. Only there do `$VAR` and
 * quotes mean anything; every other argument reaches its program as it stands.
 */
export function shellTextAt(argv: readonly string[]): number {
  const p = programAt(argv);
  if (p < 0 || !SHELLS.test(baseName(argv[p]!))) return -1;
  let text = false;
  for (let i = p + 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (!/^[-+]./.test(a)) return text ? i : -1;
    if (a === '--') return text ? i + 1 : -1;
    if (a.startsWith('--')) {
      if (/^--(rcfile|init-file)$/.test(a)) i++;
      continue;
    }
    if (a.startsWith('-') && a.includes('c')) text = true;
    if (/[oO]$/.test(a)) i++;
  }
  return -1;
}

/** The texts of a step that a shell reads: its `cmd`, or the one `argv` hands to a shell. */
export function shellTexts(n: ShellCommand): string[] {
  const argv = argvOf(n);
  if (!argv) return typeof n.cmd === 'string' ? [n.cmd] : [];
  const i = shellTextAt(argv);
  return i >= 0 && argv[i] !== undefined ? [argv[i]] : [];
}

/**
 * The step of this run that `argv` names when it is itself `rex-wf ref|refs|branch <node>`: the place of
 * that argument, and the call. Null when it is not, or (`--run <other>`) means a step of another run.
 */
export function nodeArg(argv: readonly string[]): { at: number; call: string } | null {
  const p = programAt(argv);
  if (p < 0 || baseName(argv[p]!) !== 'rex-wf' || !/^(ref|refs|branch)$/.test(argv[p + 1] ?? '')) return null;
  const here = (run: string | undefined) => /^\{\{\s*run\.id\s*\}\}$/.test(run ?? '');
  let at = -1;
  let local = true;
  let words = false; // after `--`
  for (let i = p + 2; i < argv.length; i++) {
    const a = argv[i]!;
    if (!words && a === '--') words = true;
    else if (!words && a === '--run') local = here(argv[++i]);
    else if (!words && a.startsWith('--run=')) local = here(a.slice('--run='.length));
    else if (at < 0 && (words || !a.startsWith('-'))) at = i;
  }
  return local && at >= 0 ? { at, call: `rex-wf ${argv[p + 1]} ${argv[at]}` } : null;
}

// -----------------------------------------------------------------------------
// Test steps
// -----------------------------------------------------------------------------

/**
 * The param a test command consists of (`{{params.test_cmd}}`, whitespace aside), else null. Only such a
 * command can be edited as "the test command": in `make {{params.suite}}` the param is a part. With `argv`
 * it is the whole of it, or of what it hands to a shell.
 */
export function testCmdParam(command: string | ShellCommand): string | null {
  const n = typeof command === 'string' ? { cmd: command } : command;
  const argv = argvOf(n);
  const [t] = argv?.length === 1 ? argv : shellTexts(n);
  if (t === undefined) return null;
  const text = t.trim();
  const refs = parseTemplate(text);
  const r = refs[0];
  return refs.length === 1 && r && r.ok && r.ref.kind === 'param' && r.start === 0 && r.end === text.length ? r.ref.key : null;
}

/** Programs that do nothing, whatever their arguments. */
const NOOP_PROGRAMS = new Set(['', NONE, ':', 'true', '/bin/true', '/usr/bin/true']);

/** Whether a program call provably does nothing; words that only a run knows count for nothing. */
function idleCall(argv: readonly string[]): boolean {
  const p = programAt(argv);
  if (p < 0 || argv.slice(0, p + 1).some((w) => unknown(w) && !ASSIGNMENT.test(w))) return false;
  if (NOOP_PROGRAMS.has(argv[p]!.trim())) return true;
  const text = argv[shellTextAt(argv)];
  return text !== undefined && idleText(text);
}

/** The same of a command line: nothing but no-ops, or one plain call of a program that does nothing. */
function idleText(text: string): boolean {
  // What a variable brings in, or a command inside this one, may do anything.
  if (text.includes('\0') || /\$\(|`/.test(text)) return false;
  if (isNoopTestCmd(text)) return true;
  const ts = tokens(text.trim());
  const words = ts.flatMap((t) => ('word' in t ? [t.word] : []));
  return words.length > 0 && words.length === ts.length && idleCall(words);
}

/**
 * Whether the command as it is about to run, with every variable filled in, does nothing. One that is
 * `(none)` lacks a value it was to have, which is no way to leave tests out: it is run, and fails.
 */
export function runsNothing(n: ShellCommand): boolean {
  const argv = argvOf(n);
  const text = argv ? (argv[shellTextAt(argv)] ?? argv[programAt(argv)] ?? '') : String(n.cmd ?? '');
  return text.trim() !== NONE && (argv ? idleCall(argv) : idleText(text));
}

/**
 * A test step's command with the params filled in, and whether it provably tests nothing; null when only a
 * run can tell. A variable that is no part of what makes it do nothing (`true {{run.input}}`) does not matter.
 */
export function testCommand(n: ShellCommand, params: Record<string, string>): { text: string; noop: boolean } | null {
  const argv = argvOf(n);
  const parts = argv ?? [String(n.cmd ?? '')];
  const rendered = parts.map((a) => renderParamsOnly(a, params));
  const marks = parts.map((a) => marked(a, params));
  const noop = argv ? idleCall(marks) : idleText(marks[0]!);
  if (!noop && rendered.includes(null)) return null;
  const shown = rendered.map((r, i) => r ?? parts[i]!);
  return { text: argv ? commandText({ argv: shown }) : shown[0]!, noop };
}

// -----------------------------------------------------------------------------
// Script files
// -----------------------------------------------------------------------------

/** A script file a step names. */
export interface ScriptRef {
  /** As written; relative to the folder the step runs in, unless it starts with `/` or `in` says where. */
  path: string;
  /** Written after `$REX_WF_RUN_REPO/` or `{{run.repo}}/`, or after a `~/` that a shell reads. */
  in?: 'repo' | 'home';
  /** Run as a program: it needs its execute permission. */
  direct?: true;
  /** One of several files it could mean (`python -m a.b`, `node server`): nothing is missing when it is not there. */
  maybe?: true;
}

interface Interpreter {
  name: RegExp;
  /** Options whose value is the next word. */
  value: RegExp;
  /** Options after which no script file follows: the code is right there, or on stdin. */
  inline: RegExp;
  /** Options that load a file of code before the script. */
  loads?: RegExp;
  /** Words before the script: `deno run x.ts`. */
  sub?: readonly string[];
}
const INTERPRETERS: readonly Interpreter[] = [
  { name: SHELLS, value: /^([-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/, inline: /^-[a-zA-Z]*[cs]/ },
  { name: /^(python|pypy)[\d.]*$/, value: /^-[a-zA-Z]*[WX]$/, inline: /^-[a-bd-zA-Z]*c/ },
  { name: /^(node|nodejs|tsx|ts-node|bun|deno)$/, value: /^(-C|--conditions|--env-file|--import-map|--config|-P|--project)$/, inline: /^(-e|--eval|-p|--print|-pe)$/, loads: /^(-r|--require|--import|--loader|--experimental-loader)$/, sub: ['run'] },
  { name: /^(ruby|perl)$/, value: /^-[IC]$/, inline: /^-[a-zA-Z]*[eE]/, loads: /^-r$/ },
  { name: /^(Rscript|julia|lua|php|osascript|fish)$/, value: /^(-l|-d)$/, inline: /^(-e|-c|-r|--eval|--command)$/ },
];
const interpreterOf = (prog: string): Interpreter | undefined => INTERPRETERS.find((x) => x.name.test(baseName(prog)));

/** Whether `prog` is known to run the script file named after it. */
export const isInterpreter = (prog: string): boolean => !!interpreterOf(prog);

/** The interpreter a script's name calls for; null: it runs by itself, on its `#!` line. */
export function interpreterFor(script: string): string | null {
  const ext = /\.([A-Za-z]+)$/.exec(script)?.[1]?.toLowerCase();
  if (ext === 'py') return 'python3';
  if (ext === 'sh' || ext === 'bash') return 'bash';
  return ext && ['js', 'mjs', 'cjs', 'ts', 'mts'].includes(ext) ? 'node' : null;
}

function refOf(path: string, o: Omit<ScriptRef, 'path' | 'in'> = {}): ScriptRef {
  for (const [at, mark] of [['repo', REPO], ['home', HOME]] as const) if (path.startsWith(`${mark}/`)) return { path: path.slice(mark.length + 1), in: at, ...o };
  return { path, ...o };
}

/** The script files one program call names. */
function refsOfCall(words: readonly string[]): ScriptRef[] {
  // An unknown word cannot be told from an option or a file: what is before it still can.
  const cut = words.findIndex((w) => unknown(w) && !ASSIGNMENT.test(w));
  const argv = cut < 0 ? words : words.slice(0, cut);
  const p = programAt(argv);
  if (p < 0) return [];
  const prog = argv[p]!;
  // A command line can be read around what is unknown in it.
  const text = shellTextAt(cut < 0 ? words : words.slice(0, cut + 1));
  if (text >= 0) return words[text] === undefined ? [] : refsOfText(words[text]);
  if (prog === '.' || prog === 'source') return argv[p + 1] ? [refOf(argv[p + 1]!)] : [];
  const it = interpreterOf(prog);
  if (!it) return prog.includes('/') ? [refOf(prog, { direct: true })] : [];
  const out: ScriptRef[] = [];
  let i = p + 1;
  if (it.sub?.includes(argv[i] ?? '') && !/^(node|nodejs)$/.test(baseName(prog))) i++;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-') return out;
    if (a === '--') {
      i++;
      break;
    }
    if (!/^[-+]./.test(a)) break;
    const python = it.name.test('python') && /^-[a-zA-Z]*m$/.test(a);
    if (python) {
      const mod = (argv[i + 1] ?? '').replaceAll('.', '/');
      return /^[\w/-]+$/.test(mod) ? [refOf(`${mod}.py`, { maybe: true }), refOf(`${mod}/__main__.py`, { maybe: true })] : out;
    }
    if (it.inline.test(a)) return out;
    const load = it.loads?.test(a) ? argv[++i] : (/^--(?:require|import|loader)=(.+)$/.exec(a)?.[1] ?? null);
    if (load) {
      if (/^(\.{1,2})?\/|^\0/.test(load)) out.push(refOf(load, { maybe: true }));
    } else if (it.value.test(a)) i++;
  }
  const script = argv[i];
  if (!script) return out;
  const js = it.name.test('node') && !/\.\w+$/.test(script);
  // `bash x`, unlike `bash ./x`, may also find x on PATH.
  const maybe = js || (!script.includes('/') && !/\.\w+$/.test(script)) ? { maybe: true as const } : {};
  out.push(refOf(script, maybe));
  if (js) out.push(refOf(`${script}.js`, maybe), refOf(`${script}/index.js`, maybe));
  return out;
}

type Token = { word: string } | { op: string };
/** There is more, which was not read. */
const CUT: Token = { op: '…' };

/** The words and operators of a command line, as far as they can be told: a here-document ends it. */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  let word: string | null = null;
  /** The word is a pattern: which files it means only a run knows. */
  let open = false;
  let skip = false; // the target of a redirection
  const end = () => {
    if (word !== null && !skip) out.push({ word: open ? word + UNKNOWN : word });
    if (word !== null) skip = false;
    word = null;
    open = false;
  };
  const add = (s: string) => void (word = (word ?? '') + s);
  /** A `$…` or a backtick at `i`: what it is, or that it cannot be known. Returns the last index read. */
  const dollar = (i: number): number => {
    const repo = /^\$(?:REX_WF_RUN_REPO(?![A-Za-z0-9_])|\{REX_WF_RUN_REPO\})/.exec(text.slice(i));
    if (repo) return add(REPO), i + repo[0].length - 1;
    add(UNKNOWN);
    if (text[i] === '`') return Math.max(i, text.indexOf('`', i + 1));
    if (text[i + 1] === '(' || text[i + 1] === '{') {
      const [a, z] = text[i + 1] === '(' ? ['(', ')'] : ['{', '}'];
      let depth = 0;
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === a) depth++;
        else if (text[j] === z && --depth === 0) return j;
      }
      return text.length;
    }
    return i + (/^[A-Za-z_][A-Za-z0-9_]*|^./.exec(text.slice(i + 1))?.[0].length ?? 0);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\') {
      if (i + 1 === text.length) return [...out, CUT];
      if (text[i + 1] !== '\n') add(text[i + 1] ?? '');
      i++;
    } else if (c === "'") {
      const z = text.indexOf("'", i + 1);
      if (z < 0) return [...out, CUT];
      add(text.slice(i + 1, z));
      i = z;
    } else if (c === '"') {
      add('');
      for (i++; text[i] !== '"'; i++) {
        if (i >= text.length) return [...out, CUT];
        if (text[i] === '\\' && /["\\$`\n]/.test(text[i + 1] ?? '')) add(text[++i]!);
        else if (text[i] === '$' || text[i] === '`') i = dollar(i);
        else add(text[i]!);
      }
    } else if (c === '$' || c === '`') i = dollar(i);
    else if (/[ \t\r]/.test(c)) end();
    else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (/[\n;&|()]/.test(c)) {
      end();
      out.push({ op: c });
    } else if (c === '<' || c === '>') {
      if (text.startsWith('<<', i)) {
        end();
        return [...out, CUT];
      }
      if (/^\d+$/.test(word ?? '')) word = null;
      end();
      while (/[<>&|]/.test(text[i + 1] ?? '')) i++;
      skip = true;
    } else {
      const tilde = c === '~' && word === null;
      const home = tilde && text[i + 1] === '/';
      // `~` and `~name` are somebody's home too; `{a,b}` is two words to bash.
      if (/[*?[]/.test(c) || (tilde && !home) || (c === '{' && /[^\s}]/.test(text[i + 1] ?? ''))) open = true;
      add(home ? HOME : c);
    }
  }
  end();
  return out;
}

/** Words that stand before a command without being one. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
const isAbsolute = (p: string): boolean => /^[/\0]/.test(p);
const joined = (dir: string, p: string): string => (dir === '' || isAbsolute(p) ? p : `${dir}/${p}`);

/** The script files a command line names, where that can be read from it. */
function refsOfText(text: string): ScriptRef[] {
  const out: ScriptRef[] = [];
  /** Where the command has gone with `cd`; null: somewhere only a run knows. */
  let dir: string | null = '';
  const outer: (string | null)[] = [];
  let words: string[] = [];
  const call = () => {
    let i = 0;
    while (i < words.length && (KEYWORDS.has(words[i]!) || ASSIGNMENT.test(words[i]!))) i++;
    const w = words.slice(i);
    words = [];
    if (w[0] === 'cd') {
      const to = w[1];
      dir = to === undefined || to === '-' || unknown(to) ? null : isAbsolute(to) ? to : dir === null ? null : joined(dir, to);
      return;
    }
    for (const r of refsOfCall(w)) {
      const from: string = r.in ? `${r.in === 'repo' ? REPO : HOME}/${r.path}` : r.path;
      if (dir === null && !isAbsolute(from)) continue;
      const { in: _, path: __, ...o } = r;
      out.push(refOf(joined(dir ?? '', from), o));
    }
  };
  for (const t of tokens(text)) {
    if ('word' in t) {
      words.push(t.word);
      continue;
    }
    call();
    if (t.op === '(') outer.push(dir);
    else if (t.op === ')') dir = outer.pop() ?? dir;
  }
  call();
  return out;
}

/**
 * The script files a step names, in order: the program, or what an interpreter is given. Params are filled
 * in; a file whose name takes more than them (a step's result, a shell variable) is left out.
 */
export function scriptRefs(n: ShellCommand, params: Record<string, string>): ScriptRef[] {
  const argv = argvOf(n);
  return named(argv ? refsOfCall(argv.map((a) => marked(a, params))) : refsOfText(marked(String(n.cmd ?? ''), params)));
}

/**
 * The same of an `argv` that is run exactly as it is written, as a hook's is: `{{…}}` is part of a name, and a
 * program given by its path is that very file, whatever its name reminds of (`./node`).
 */
export function literalScriptRefs(argv: readonly string[]): ScriptRef[] {
  const programs = [argv[0], argv[programAt(argv)]].filter((p) => p?.includes('/')) as string[];
  return named([...programs.map((path): ScriptRef => ({ path, direct: true })), ...refsOfCall(argv)]);
}

/** Each file once, and none that cannot be one. */
function named(refs: readonly ScriptRef[]): ScriptRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    if (r.path.includes('\0')) return false; // the repository's path in the middle of a name
    const key = `${r.in ?? ''}:${r.path}`;
    return !seen.has(key) && !!seen.add(key);
  });
}

/**
 * The words of a command that is one plain program call, which `argv` can hold as it is; else null. Never one
 * with a variable: its value is text that a shell reads here, and would be one argument there.
 */
export function plainWords(cmd: string): string[] | null {
  const t = cmd.replace(/\n+$/, ''); // the spaces at its end may be escaped
  if (t.trim() === '' || t.includes('{{') || /[<>\n#]/.test(t)) return null;
  const ts = tokens(t);
  if (ts.some((x) => !('word' in x) || x.word.includes('\0'))) return null;
  const words = ts.map((x) => (x as { word: string }).word);
  if (!words.length || KEYWORDS.has(words[0]!) || ASSIGNMENT.test(words[0]!)) return null;
  return BUILTINS.has(words[0]!) ? null : words;
}

/** Commands only a shell has. */
const BUILTINS = new Set(['cd', 'exit', 'export', 'set', 'unset', 'eval', 'exec', 'source', '.', ':', 'trap', 'umask', 'ulimit', 'read', 'wait', 'shift', 'return', 'alias', 'local', 'case', 'for', 'function', '[[', 'command', 'type']);

// -----------------------------------------------------------------------------
// `argv` as a script file with what runs it
// -----------------------------------------------------------------------------

export interface ScriptCall {
  /** What runs the script; '' when it runs by itself, on its `#!` line. */
  via: string;
  script: string;
  args: string[];
}

/** `argv` for a script. Without a folder in its name a program would be looked for on PATH. */
export function scriptArgv(c: ScriptCall): string[] {
  if (!c.script) return ['', ...c.args];
  const script = c.script.startsWith('-') || (!c.via && !c.script.includes('/')) ? `./${c.script}` : c.script;
  return [...(c.via ? [c.via] : []), script, ...c.args];
}

/** What `scriptArgv` made `argv` of. */
export function scriptCall(argv: readonly string[]): ScriptCall {
  const [first = '', ...rest] = argv;
  return first !== '' && !first.includes('/') ? { via: first, script: rest[0] ?? '', args: rest.slice(1) } : { via: '', script: first, args: rest };
}

/** Whether `argv` clearly is a script file with what runs it, and not a program with options of its own. */
export function isScriptCall(argv: readonly string[]): boolean {
  const { via, script } = scriptCall(argv);
  const named = /\.[A-Za-z]{1,4}$/.test(script);
  if (via) return isInterpreter(via) && !script.startsWith('-') && (named || script.includes('/'));
  return !!script && !isInterpreter(script) && (named || !script.startsWith('/'));
}
