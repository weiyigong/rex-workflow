import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultStateDir } from '../engine/paths.ts';
import { reloadCommand, rexCommand, rexTarget } from '../engine/rexClient.ts';
import { PLUGIN_NAME, RESTART_ARGS, TESTED_API_REVISION } from '../plugin/contract.ts';
import { checkConfig, rexBinary } from './rexCheck.ts';

/**
 * `rex-wf init-lua`: consent-gated installer for the plain-Lua Rex integration (SPEC §5).
 *
 * It adds two Lua lines (between marker comments) to Rex's init.lua:
 *   package.path = "<checkout>/rex/lua/?.lua;<checkout>/rex/lua/?/init.lua;" .. package.path
 *   require("rex_workflow").setup({ bin = "<checkout>/bin/rex-wf", node = "<node>", path = "<dirs>" })
 * With --plugin, a third line registers the opt-in blocks for Rex 1.1 (`rex.plugin`).
 * `path` holds the folders of `rex` and the agent CLIs on the installer's PATH: a Rex server
 * started by launchd has a bare PATH, so rex-wf launched from the palette would find neither.
 * Nothing is written without --yes or a y/N confirmation on a TTY. The file is backed up first.
 * Check the result before keeping it. Only the user reloads Rex.
 */

export const MARK_BEGIN = '-- >>> rex-wf: managed by `rex-wf init-lua` (remove with `rex-wf init-lua --uninstall`) >>>';
export const MARK_END = '-- <<< rex-wf <<<';
const BEGIN_RE = /^-- >>> rex-wf\b/;
const END_RE = /^-- <<< rex-wf <<<\s*$/;
const MANUAL_RE = /require\s*\(?\s*["']rex_workflow["']/;

export const INIT_LUA_USAGE = `usage: rex-wf init-lua [--print] [--yes] [--config <path>] [--keys none|leader|direct] [--leader <key>] [--node <path>] [--server <addr>] [--state-dir <dir>] [--plugin] [--update | --uninstall | --rollback [backup-path]]

Adds 2 lines to Rex's init.lua so the Workflow palette actions load (workflow_open, the
"Workflow: Open" home screen; workflow_canvas, workflow_run, workflow_gates, workflow_needs_you,
workflow_focus_blocked, workflow_return_canvas). Shows the lines and asks first.

  --print      show the block or preview the requested change, writing nothing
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
  --state-dir  the rex-wf state folder to use instead of ~/.local/state/rex-wf (with --plugin,
               the default is $REX_WF_STATE_DIR if that is set)
  --plugin     add a third line that registers the rex-wf blocks (Home, Needs You and Monitor,
               with the decision card) with Rex 1.1; tested with API revision ${TESTED_API_REVISION} only, and any
               other Rex works as without it

The folders of rex, claude, codex and agy on your PATH are recorded too (Rex may run with a bare
PATH); after installing another agent CLI elsewhere, run init-lua --update.
  --update     replace an existing rex-wf block with the current lines; pass --keys, --plugin and
               the other options again to keep them
  --uninstall  remove the rex-wf block
  --rollback [backup-path]  restore the whole file from the newest backup or the given file

Existing files are backed up as init.lua.bak-<timestamp>. If installed, Rex checks the result.
A failed check undoes the change. Rex is not reloaded: the command for that is shown at the end.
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
  /** The rex-wf state folder, when it is not the default one. */
  stateDir?: string;
  /** Register the Rex 1.1 blocks. */
  plugin?: boolean;
}

/** The Lua lines (without markers): two, and a third for the plugin. */
export function renderLines(o: BlockOptions): string[] {
  if (/[;?]/.test(o.root)) throw new Error(`the checkout path ${o.root} contains ";" or "?", which package.path cannot hold`);
  const lua = path.join(o.root, 'rex', 'lua');
  const pkg = `package.path = ${luaString(`${lua}/?.lua;${lua}/?/init.lua;`)} .. package.path`;
  const fields = [`bin = ${luaString(o.bin)}`, `node = ${luaString(o.node)}`];
  if (o.path) fields.push(`path = ${luaString(o.path)}`);
  if (o.keys !== 'none') fields.push(`keys = ${luaString(o.keys)}`);
  if (o.keys === 'leader' && o.leader) fields.push(`leader = ${luaString(o.leader)}`);
  if (o.server) fields.push(`server = ${luaString(o.server)}`);
  if (o.stateDir) fields.push(`state_dir = ${luaString(o.stateDir)}`);
  return [pkg, `require("rex_workflow").setup({ ${fields.join(', ')} })`, ...(o.plugin ? [pluginLine(o)] : [])];
}

/** Rex 1.0 has no `rex.plugin`: the same init.lua still loads there. */
function pluginLine(o: BlockOptions): string {
  // Node directly, not bin/rex-wf: Rex talks to this process over descriptors that it inherits.
  const command = [o.node, '--no-warnings=ExperimentalWarning', path.join(o.root, 'src', 'cli', 'index.ts'), 'plugin', ...(o.path ? ['--path', o.path] : []), ...(o.server ? ['--server', o.server] : []), ...(o.stateDir ? ['--state-dir', o.stateDir] : [])];
  return `if rex.plugin then rex.plugin{ name = ${luaString(PLUGIN_NAME)}, command = { ${command.map(luaString).join(', ')} } } end`;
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

/** An existing file keeps its mode; a new one gets `newMode`. */
function writeAtomic(file: string, text: string, newMode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode ?? newMode;
  const tmp = `${file}.rex-wf-tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'wx', mode & 0o777);
  try {
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.unlinkSync(tmp);
    throw e;
  }
}

/** The newest backup() copy. Other .bak-* files (e.g. a hand-made .bak-old) must be named explicitly. */
function latestBackup(target: string): string {
  const dir = path.dirname(target);
  const prefix = path.basename(target) + '.bak-';
  const backups = fs.readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.startsWith(prefix) && /^\d{8}-\d{6}(-\d+)?$/.test(f.name.slice(prefix.length)))
    .map((f) => f.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!backups.length) throw new Error(`no backups found for ${target}`);
  return path.join(dir, backups.at(-1)!);
}

function readText(file: string): string {
  if (!fs.lstatSync(file).isFile()) throw new Error(`expected a regular file: ${file}`);
  const bytes = fs.readFileSync(file);
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Error(`expected UTF-8 Lua text: ${file}`);
  return bytes.toString();
}

/** A single changed range, preserving blank lines and missing final newlines. */
function preview(before: string, after: string): string {
  const a = before ? before.split(/(?<=\n)/) : [];
  const b = after ? after.split(/(?<=\n)/) : [];
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (a.length > start && b.length > start && a.at(-1) === b.at(-1)) {
    a.pop();
    b.pop();
  }
  const lines = (prefix: string, range: string[]) => range.slice(start)
    .map((line) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');
  const range = (end: number) => `${end === start ? start : start + 1},${end - start}`;
  return `@@ -${range(a.length)} +${range(b.length)} @@\n` + lines('-', a) + lines('+', b);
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

  let values: { print?: boolean; yes?: boolean; config?: string; keys?: string; leader?: string; node?: string; server?: string; 'state-dir'?: string; plugin?: boolean; update?: boolean; uninstall?: boolean; rollback?: boolean; help?: boolean };
  let source: string | undefined;
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        print: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        config: { type: 'string' },
        keys: { type: 'string' },
        leader: { type: 'string' },
        node: { type: 'string' },
        server: { type: 'string' },
        'state-dir': { type: 'string' },
        plugin: { type: 'boolean' },
        update: { type: 'boolean' },
        uninstall: { type: 'boolean' },
        rollback: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    values = parsed.values;
    source = parsed.positionals[0];
    if (parsed.positionals.length > 1 || (source !== undefined && (!values.rollback || !source))) throw new Error('unexpected argument');
  } catch (e) {
    return fail(`${(e as Error).message}\n${INIT_LUA_USAGE}`, 2);
  }
  if (values.help) {
    out(INIT_LUA_USAGE);
    return 0;
  }
  if (values.config !== undefined && !values.config.trim()) return fail('--config needs a file path', 2);
  if ([values.update, values.uninstall, values.rollback].filter(Boolean).length > 1) return fail('choose one of --update, --uninstall or --rollback', 2);
  if (values.rollback && [values.keys, values.leader, values.node, values.server, values['state-dir'], values.plugin].some((v) => v !== undefined)) return fail('installation options do not apply to --rollback', 2);
  const keys = (values.keys ?? 'none') as KeysMode;
  if (!['none', 'leader', 'direct'].includes(keys)) return fail(`--keys must be none, leader or direct (got "${values.keys}")`, 2);
  if (values.leader !== undefined && keys !== 'leader') return fail('--leader only applies with --keys leader', 2);
  if (values.leader !== undefined && !values.leader.trim()) return fail('--leader needs a key, e.g. ctrl+alt+shift+w', 2);
  if (values.server !== undefined && !values.server.trim()) return fail('--server needs an address, e.g. unix:///tmp/iso/rex.sock', 2);

  if (values['state-dir'] !== undefined && !values['state-dir'].trim()) return fail('--state-dir needs a folder', 2);

  let block = '';
  if (!values.uninstall && !values.rollback) {
    let root = io.root ?? path.resolve(import.meta.dirname, '..', '..');
    try {
      root = fs.realpathSync(root);
    } catch {
      /* reported below */
    }
    const bin = path.join(root, 'bin', 'rex-wf');
    const module = path.join(root, 'rex', 'lua', 'rex_workflow', 'init.lua');
    for (const f of [bin, module]) if (!fs.existsSync(f)) return fail(`${f} is missing; is ${root} a rex-workflow checkout?`, 1);

    try {
      const node = values.node ? path.resolve(values.node) : (io.nodePath ?? stableNodePath(env));
      const extra = toolPath(env);
      // The plugin must find the daemon of this shell, and Rex may run without its environment.
      const dir = values['state-dir'] ?? (values.plugin ? env.REX_WF_STATE_DIR : undefined);
      const stateDir = dir && path.resolve(dir);
      block = renderBlock({ root, bin, node, keys, leader: values.leader, server: values.server?.trim(), ...(extra ? { path: extra } : {}), ...(stateDir && stateDir !== defaultStateDir(env) ? { stateDir } : {}), ...(values.plugin ? { plugin: true } : {}) });
    } catch (e) {
      return fail((e as Error).message, 1);
    }

    if (values.print && !values.update) {
      out(block);
      return 0;
    }
  }

  let file: string;
  try {
    file = values.config ? path.resolve(values.config) : defaultConfigPath(env, io.platform);
  } catch (e) {
    return fail((e as Error).message, 2);
  }
  const target = resolveConfigTarget(file);
  const exists = fs.existsSync(target);
  let content: string;
  let next: string;
  let description: string;
  let newMode: number | undefined;
  try {
    content = exists ? readText(target) : '';
    if (values.rollback) {
      const from = source ? path.resolve(source) : latestBackup(target);
      next = readText(from);
      newMode = fs.statSync(from).mode;
      description = `restore all of ${file} from ${from}`;
    } else {
      const found = findBlock(content);
      if (values.uninstall) {
        if (!found) {
          const manual = manualLines(content);
          out(`${file}: no rex-wf block to remove.\n`);
          if (manual.length) out(`These rex_workflow lines were added by hand and are left alone:\n${indent(manual.join('\n'))}`);
          return 0;
        }
        next = removeBlock(content);
        description = `remove the rex-wf block from ${file}`;
      } else {
        next = found ? content.slice(0, found.start) + block + content.slice(found.end) : insertBlock(content, block);
        description = found ? `replace the rex-wf block in ${file}` : `add these ${values.plugin ? 3 : 2} lines (between marker comments) to ${file}`;
        if (found && next !== content && !values.update) {
          out(`${file} has a different rex-wf block:\n${preview(content, next)}`);
          return fail('nothing written; re-run with --update to replace it', 1);
        }
        const manual = manualLines(content);
        if (manual.length) {
          out(`${file} already loads rex_workflow outside a rex-wf block:\n${indent(manual.join('\n'))}`);
          return fail('nothing written; remove those lines first (or keep editing them by hand)', 1);
        }
      }
    }
  } catch (e) {
    return fail(`${file}: ${(e as Error).message}`, 1);
  }
  if (exists && next === content) {
    out(`${file} is unchanged; nothing to do.\n`);
    return 0;
  }
  out(`rex-wf init-lua will ${description}${exists ? '' : ' (a new file)'}:\n${preview(content, next)}\n`);
  if (values.print) return 0;

  if (!values.yes) {
    const tty = io.isTTY ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
    if (!tty) return fail('nothing written; re-run with --yes to write it (or --print to only print the lines)', 1);
    const ok = await (io.confirm ?? ttyConfirm)(`Write ${file}? [y/N] `);
    if (!ok) {
      out('Nothing written.\n');
      return 1;
    }
  }

  // Never replace an edit made while the preview was on screen, or replace a symlink.
  if (resolveConfigTarget(file) !== target || fs.existsSync(target) !== exists || (exists && readText(target) !== content)) {
    return fail('config changed during preview; nothing written. Review the new preview and try again.', 1);
  }
  const saved = exists ? backup(target, (io.now ?? (() => new Date()))()) : null;
  writeAtomic(target, next, newMode);
  const via = target !== path.resolve(file) ? ` (symlink to ${target})` : '';
  out(`${values.uninstall ? 'Removed the rex-wf block from' : 'Wrote'} ${file}${via}${saved ? ` (backup: ${saved})` : ''}.\n`);
  const rex = rexBinary(env);
  if (rex) {
    let check;
    try {
      check = checkConfig(rex, file, env);
    } catch (e) {
      check = { ok: false, detail: (e as Error).message };
    }
    if (!check.ok) {
      const reason = `rex config check failed: ${check.detail}`;
      try {
        if (readText(target) !== next) throw new Error('config changed during validation');
        if (saved) writeAtomic(target, readText(saved));
        else fs.unlinkSync(target);
      } catch (e) {
        return fail(`${reason}\nAutomatic rollback failed: ${(e as Error).message}. Check ${saved ?? target}.`, 1);
      }
      return fail(`${reason}\nRolled back: ${saved ? `restored ${saved}` : 'removed the new file'}. Rex was not reloaded.`, 1);
    }
    out(`rex config check passed${check.detail ? ': ' + check.detail : ''}.\n`);
  } else out('Rex is unavailable. Run "rex config check" after installing it.\n');
  // What is written to init.lua does not hang on this: there only --server counts.
  const to = rexTarget(env, values.server, io.platform);
  out(`Rex was not reloaded. When ready, run ${reloadCommand(to)}\n`);
  if (values.plugin) out(`After each update of rex-wf, restart its plugin too (a reload does not): ${rexCommand(RESTART_ARGS, to)}\n`);
  return 0;
}
