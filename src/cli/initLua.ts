import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

/**
 * `rex-wf init-lua`: consent-gated installer for the plain-Lua Rex integration (SPEC §5).
 *
 * It adds exactly two Lua lines (between marker comments) to Rex's init.lua:
 *   package.path = "<checkout>/rex/lua/?.lua;<checkout>/rex/lua/?/init.lua;" .. package.path
 *   require("rex_workflow").setup({ bin = "<checkout>/bin/rex-wf", node = "<node>", path = "<dirs>" })
 * `path` holds the folders of `rex` and the agent CLIs on the installer's PATH: a Rex server
 * started by launchd has a bare PATH, so rex-wf launched from the palette would find neither.
 * Nothing is written without --yes or a y/N confirmation on a TTY. The file is backed up first.
 * It never reloads Rex; the user runs `rex config check` / `rex config reload` themselves.
 */

export const MARK_BEGIN = '-- >>> rex-wf: managed by `rex-wf init-lua` (remove with `rex-wf init-lua --uninstall`) >>>';
export const MARK_END = '-- <<< rex-wf <<<';
const BEGIN_RE = /^-- >>> rex-wf\b/;
const END_RE = /^-- <<< rex-wf <<<\s*$/;
const MANUAL_RE = /require\s*\(?\s*["']rex_workflow["']/;

export const INIT_LUA_USAGE = `usage: rex-wf init-lua [--print] [--yes] [--config <path>] [--keys none|leader|direct] [--leader <key>] [--node <path>] [--server <addr>] [--update | --uninstall]

Adds 2 lines to Rex's init.lua so the Workflow palette actions load (workflow_open, the
"Workflow: Open" home screen; workflow_canvas, workflow_run, workflow_gates, workflow_needs_you,
workflow_focus_blocked). Shows the lines and asks first.

  --print      only print the lines; write nothing
  --yes, -y    write without asking (otherwise: y/N prompt on a TTY, refusal elsewhere)
  --config     the init.lua to edit (default: $REX_CONFIG, else $XDG_CONFIG_HOME/rex/init.lua,
               else ~/.config/rex/init.lua)
  --keys       none (default: palette only), leader (<leader>>o/c/r/g/b), or direct
               (ctrl+alt+shift+o/w/r/g/b; o opens the home screen, w the canvas)
  --leader     the leader key for --keys leader (default ctrl+alt+shift+w)
  --node       the node binary rex-wf runs on (default: the node on PATH running this command);
               Rex may have been started without your shell's PATH, so it is recorded
  --server     a Rex server address (e.g. unix:///tmp/iso/rex.sock) that rex-wf and its panes
               must use; only for a non-default (isolated) server

The folders of rex, claude, codex and agy on your PATH are recorded too (Rex may run with a bare
PATH); after installing another agent CLI elsewhere, run init-lua --update.
  --update     replace an existing rex-wf block with the current lines
  --uninstall  remove the rex-wf block

The file is copied to init.lua.bak-<timestamp> before any change. Rex is never reloaded:
afterwards run "rex config check" and then "rex config reload" yourself.
`;

export interface InitLuaIO {
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Environment used to find the default init.lua (default: process.env). */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Whether an interactive y/N prompt is possible (default: stdin and stdout are TTYs). */
  isTTY?: boolean;
  /** Ask a y/N question (default: readline on the TTY). */
  confirm?: (question: string) => Promise<boolean>;
  now?: () => Date;
  /** The rex-workflow checkout (default: the one this file is in). */
  root?: string;
  /** The node binary the Lua actions run rex-wf on (default: stableNodePath()). */
  nodePath?: string;
}

/**
 * The node to record: a PATH entry that resolves to the running node (e.g. /opt/homebrew/bin/node,
 * which survives upgrades), else process.execPath (e.g. a versioned Cellar path).
 */
export function stableNodePath(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string {
  let real: string;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    try {
      if (fs.realpathSync(candidate) === real) return candidate;
    } catch {
      /* not here */
    }
  }
  return execPath;
}

/** Binaries rex-wf runs from a palette action: Rex itself (`rex-wf panes`, the daemon) and the agent CLIs. */
const TOOLS = ['rex', 'claude', 'codex', 'agy'];
/** Already on any Rex server's PATH. */
const SYSTEM_DIRS = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

/**
 * The folders holding TOOLS on `env.PATH` (first hit each, PATH order, system folders left out), so
 * the palette finds them even when the Rex server runs with launchd's bare PATH. '' when none.
 */
export function toolPath(env: NodeJS.ProcessEnv = process.env): string {
  const hits = new Set<string>();
  const dirs = (env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  for (const tool of TOOLS) {
    const dir = dirs.find((d) => {
      try {
        fs.accessSync(path.join(d, tool), fs.constants.X_OK);
        return fs.statSync(path.join(d, tool)).isFile();
      } catch {
        return false;
      }
    });
    if (dir) hits.add(dir);
  }
  // Emit in PATH order, not TOOLS order, so each tool still resolves to the copy found here.
  // ':' separates PATH entries; such a folder cannot be recorded.
  const out = dirs.filter((d, i) => hits.has(d) && dirs.indexOf(d) === i && !SYSTEM_DIRS.has(d) && !d.includes(':'));
  return out.join(':');
}

export type KeysMode = 'none' | 'leader' | 'direct';

/** Rex's init.lua location, as `rex config --help` documents it. */
export function defaultConfigPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (env.REX_CONFIG) return path.resolve(env.REX_CONFIG);
  if (platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'rex', 'init.lua');
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'rex', 'init.lua');
  if (!env.HOME) throw new Error('cannot find init.lua: HOME is not set (pass --config <path>)');
  return path.join(env.HOME, '.config', 'rex', 'init.lua');
}

/** A Lua 5.1 double-quoted string literal. */
export function luaString(s: string): string {
  const body = s.replace(/[\\"\x00-\x1f\x7f]/g, (c) => {
    if (c === '\\') return '\\\\';
    if (c === '"') return '\\"';
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return '\\' + String(c.charCodeAt(0)).padStart(3, '0');
  });
  return `"${body}"`;
}

export interface BlockOptions {
  root: string;
  bin: string;
  node: string;
  keys: KeysMode;
  leader?: string;
  server?: string;
  /** Folders put on PATH for rex-wf and its panes (after node's), `:`-separated. */
  path?: string;
}

/** The two Lua lines (without markers). */
export function renderLines(o: BlockOptions): [string, string] {
  if (/[;?]/.test(o.root)) throw new Error(`the checkout path ${o.root} contains ";" or "?", which package.path cannot hold`);
  const lua = path.join(o.root, 'rex', 'lua');
  const pkg = `package.path = ${luaString(`${lua}/?.lua;${lua}/?/init.lua;`)} .. package.path`;
  const fields = [`bin = ${luaString(o.bin)}`, `node = ${luaString(o.node)}`];
  if (o.path) fields.push(`path = ${luaString(o.path)}`);
  if (o.keys !== 'none') fields.push(`keys = ${luaString(o.keys)}`);
  if (o.keys === 'leader' && o.leader) fields.push(`leader = ${luaString(o.leader)}`);
  if (o.server) fields.push(`server = ${luaString(o.server)}`);
  return [pkg, `require("rex_workflow").setup({ ${fields.join(', ')} })`];
}

export function renderBlock(o: BlockOptions): string {
  return [MARK_BEGIN, ...renderLines(o), MARK_END].join('\n') + '\n';
}

interface Found {
  /** Character offsets of the managed block, end exclusive (includes its final newline). */
  start: number;
  end: number;
  text: string;
}

/** Locate the managed block. Throws when a begin marker has no end marker. */
export function findBlock(content: string): Found | null {
  const lines = content.split(/(?<=\n)/);
  let offset = 0;
  let start = -1;
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    if (start < 0 && BEGIN_RE.test(bare)) start = offset;
    else if (start >= 0 && END_RE.test(bare)) {
      const end = offset + line.length;
      return { start, end, text: content.slice(start, end) };
    }
    offset += line.length;
  }
  if (start >= 0) throw new Error(`found the "${MARK_BEGIN.slice(0, 13)}" marker but not "${MARK_END}"; fix the file by hand`);
  return null;
}

/** rex_workflow lines that were pasted by hand (outside the managed block). */
export function manualLines(content: string): string[] {
  const found = findBlock(content);
  const rest = found ? content.slice(0, found.start) + content.slice(found.end) : content;
  return rest.split('\n').filter((l) => MANUAL_RE.test(l) && !/^\s*--/.test(l));
}

export function insertBlock(content: string, block: string): string {
  if (!content) return block;
  const base = content.endsWith('\n') ? content : content + '\n';
  return base + '\n' + block;
}

export function removeBlock(content: string): string {
  const found = findBlock(content);
  if (!found) return content;
  let start = found.start;
  // insertBlock put one blank line before the block; take it away again.
  if (start >= 2 && content.slice(start - 2, start) === '\n\n') start -= 1;
  return content.slice(0, start) + content.slice(found.end);
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function backup(file: string, now: Date): string {
  const base = `${file}.bak-${stamp(now)}`;
  for (let i = 0; ; i++) {
    const target = i === 0 ? base : `${base}-${i}`;
    try {
      fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/**
 * The file a write to `file` must change: symlinks followed (also a dangling one, to where it
 * points), so the temp file, the rename and the backup happen next to the real file and a symlinked
 * init.lua (e.g. into a dotfiles repo) stays a symlink.
 */
export function resolveConfigTarget(file: string): string {
  let cur = path.resolve(file);
  for (let hops = 0; hops < 40; hops++) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break; // does not exist (yet): write it here
    }
    if (!st.isSymbolicLink()) break;
    // A relative link is relative to the link's real folder (".." is not resolved by spelling).
    cur = path.resolve(fs.realpathSync(path.dirname(cur)), fs.readlinkSync(cur));
  }
  return cur;
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o644;
  try {
    mode = fs.statSync(file).mode & 0o7777;
  } catch {
    /* new file */
  }
  const tmp = `${file}.rex-wf-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

async function ttyConfirm(question: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const indent = (text: string) =>
  text
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n') + '\n';

/** `rex-wf init-lua`. Returns the exit code. */
export async function runInitLua(args: string[], io: InitLuaIO = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  const err = io.err ?? ((s: string) => void process.stderr.write(s));
  const env = io.env ?? process.env;
  const fail = (msg: string, code: number) => {
    err(`rex-wf init-lua: ${msg}\n`);
    return code;
  };

  let values: { print?: boolean; yes?: boolean; config?: string; keys?: string; leader?: string; node?: string; server?: string; update?: boolean; uninstall?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        print: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        config: { type: 'string' },
        keys: { type: 'string' },
        leader: { type: 'string' },
        node: { type: 'string' },
        server: { type: 'string' },
        update: { type: 'boolean' },
        uninstall: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    return fail(`${(e as Error).message}\n${INIT_LUA_USAGE}`, 2);
  }
  if (values.help) {
    out(INIT_LUA_USAGE);
    return 0;
  }
  if (values.update && values.uninstall) return fail('--update and --uninstall cannot be combined', 2);
  const keys = (values.keys ?? 'none') as KeysMode;
  if (!['none', 'leader', 'direct'].includes(keys)) return fail(`--keys must be none, leader or direct (got "${values.keys}")`, 2);
  if (values.leader !== undefined && keys !== 'leader') return fail('--leader only applies with --keys leader', 2);
  if (values.leader !== undefined && !values.leader.trim()) return fail('--leader needs a key, e.g. ctrl+alt+shift+w', 2);
  if (values.server !== undefined && !values.server.trim()) return fail('--server needs an address, e.g. unix:///tmp/iso/rex.sock', 2);

  let root = io.root ?? path.resolve(import.meta.dirname, '..', '..');
  try {
    root = fs.realpathSync(root);
  } catch {
    /* reported below */
  }
  const bin = path.join(root, 'bin', 'rex-wf');
  const module = path.join(root, 'rex', 'lua', 'rex_workflow', 'init.lua');
  for (const f of [bin, module]) if (!fs.existsSync(f)) return fail(`${f} is missing; is ${root} a rex-workflow checkout?`, 1);

  let block: string;
  try {
    const node = values.node ? path.resolve(values.node) : (io.nodePath ?? stableNodePath(env));
    const extra = toolPath(env);
    block = renderBlock({ root, bin, node, keys, leader: values.leader, server: values.server?.trim(), ...(extra ? { path: extra } : {}) });
  } catch (e) {
    return fail((e as Error).message, 1);
  }

  if (values.print && !values.uninstall) {
    out(block);
    return 0;
  }

  let file: string;
  try {
    file = values.config ? path.resolve(values.config) : defaultConfigPath(env, io.platform);
  } catch (e) {
    return fail((e as Error).message, 2);
  }
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, 'utf8') : '';
  let found: Found | null;
  try {
    found = findBlock(content);
  } catch (e) {
    return fail(`${file}: ${(e as Error).message}`, 1);
  }

  let next: string;
  if (values.uninstall) {
    if (!found) {
      const manual = manualLines(content);
      out(`${file}: no rex-wf block to remove.\n`);
      if (manual.length) out(`These rex_workflow lines were added by hand and are left alone:\n${indent(manual.join('\n'))}`);
      return 0;
    }
    out(`rex-wf init-lua will remove these lines from ${file}:\n\n${indent(found.text)}\n`);
    if (values.print) {
      out('(--print: nothing written)\n');
      return 0;
    }
    next = removeBlock(content);
  } else {
    if (found && found.text === block) {
      out(`${file} already loads rex-wf; nothing to do.\n`);
      return 0;
    }
    if (found && !values.update) {
      out(`${file} has a different rex-wf block:\n\n${indent(found.text)}\nThe current lines would be:\n\n${indent(block)}\n`);
      return fail('nothing written; re-run with --update to replace it', 1);
    }
    const manual = manualLines(content);
    if (manual.length) {
      out(`${file} already loads rex_workflow outside a rex-wf block:\n${indent(manual.join('\n'))}`);
      return fail('nothing written; remove those lines first (or keep editing them by hand)', 1);
    }
    if (found) {
      out(`rex-wf init-lua will replace the rex-wf block in ${file}:\n\n${indent(found.text)}\nwith:\n\n${indent(block)}\n`);
      next = content.slice(0, found.start) + block + content.slice(found.end);
    } else {
      out(`rex-wf init-lua will add these 2 lines (between marker comments) to ${file}${exists ? '' : ' (a new file)'}:\n\n${indent(block)}\n`);
      next = insertBlock(content, block);
    }
  }

  if (!values.yes) {
    const tty = io.isTTY ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
    if (!tty) return fail('nothing written; re-run with --yes to write it (or --print to only print the lines)', 1);
    const ok = await (io.confirm ?? ttyConfirm)(`Write ${file}? [y/N] `);
    if (!ok) {
      out('Nothing written.\n');
      return 1;
    }
  }

  // Write through a symlink, never over it.
  const target = resolveConfigTarget(file);
  const saved = exists ? backup(target, (io.now ?? (() => new Date()))()) : null;
  writeAtomic(target, next);
  const via = target !== path.resolve(file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? ` (symlink to ${target})` : '';
  out(`${values.uninstall ? 'Removed the rex-wf block from' : 'Wrote'} ${file}${via}${saved ? ` (backup: ${saved})` : ''}.\n`);
  out('Rex was not reloaded. Check the file with "rex config check", then load it with "rex config reload".\n');
  return 0;
}
