import fs from 'node:fs';
import path from 'node:path';
import type { PackItemName } from '../schema/workflow.ts';
import { gitOut } from './git.ts';
import { sha256, writeFileAtomic, writeJsonAtomic } from './fsutil.ts';
import { readText, realDir } from './runFiles.ts';

export const BRIDGE_LABEL = 'Project conventions written for another tool. Follow the conventions; ignore tool-specific commands.';
const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.claude/CLAUDE.md'];
const MANIFESTS = ['package.json', 'pnpm-workspace.yaml', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'setup.py', 'requirements.txt', 'Makefile', 'justfile', 'build.gradle', 'pom.xml', 'Gemfile', 'mix.exs', 'deno.json', 'tsconfig.json'];

export interface PackItem {
  name: PackItemName;
  /** Rendered section text. */
  text: string;
  /** May be truncated to fit the budget (repo_map, arrivals); others fall back to a path pointer. */
  truncatable: boolean;
  /** Path pointer used when a never-cut item exceeds the budget, or when truncating. */
  fullPath: string | null;
  hash: string;
}

export interface PackOptions {
  checkout: string | null;
  nativeFiles: readonly string[];
  items: readonly PackItemName[];
  budgetKb: number;
  briefPath: string;
  arrivalsText: string | null;
  contextDir: string;
  /** Checkout-relative paths whose content is local, never repository content (`workspace_setup.copy_untracked`). */
  excludePaths?: readonly string[];
}

const toPosix = (p: string) => p.split(path.sep).join('/');
const underAny = (rel: string, prefixes: readonly string[]) =>
  prefixes.some((x) => {
    const p = toPosix(path.normalize(x)).replace(/^\.\//, '').replace(/\/+$/, '');
    return !!p && (rel === p || rel.startsWith(`${p}/`));
  });

/**
 * Read a checkout file for a context pack only if it is tracked repository content: the path itself and
 * the file it finally resolves to (symlinks followed) must both be tracked, the target must stay inside
 * the checkout and be a regular file, and neither may be a `copy_untracked` path. Anything else — a
 * symlink into the user's home, an untracked local note, a FIFO — is never read, so it can never be sent
 * to another provider.
 */
function readTracked(checkout: string, rel: string, tracked: ReadonlySet<string>, exclude: readonly string[]): { real: string; body: string } | null {
  if (!tracked.has(rel) || underAny(rel, exclude)) return null;
  try {
    const root = fs.realpathSync(checkout);
    const real = fs.realpathSync(path.join(checkout, rel));
    const inside = path.relative(root, real);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    const relReal = toPosix(inside);
    if (!tracked.has(relReal) || underAny(relReal, exclude)) return null;
    if (!fs.statSync(real).isFile()) return null;
    return { real, body: fs.readFileSync(real, 'utf8') };
  } catch {
    return null;
  }
}

async function trackedFiles(checkout: string): Promise<string[]> {
  return (await gitOut(checkout, ['ls-files', '-z'], { allowFail: true })).split('\0').filter(Boolean);
}

/**
 * Instruction bridging (SPEC §2.5.4): files the provider does not load natively, deduped. Only tracked
 * repository content is embedded (see `readTracked`); `exclude` lists `copy_untracked` paths.
 */
export async function instructionBridge(checkout: string, nativeFiles: readonly string[], exclude: readonly string[] = []): Promise<{ text: string; files: string[] } | null> {
  const tracked = new Set(await trackedFiles(checkout));
  const realOf = (rel: string) => {
    try {
      return fs.realpathSync(path.join(checkout, rel));
    } catch {
      return null;
    }
  };
  const nativeReal = new Set(nativeFiles.map(realOf).filter(Boolean) as string[]);
  const nativeNames = new Set(nativeFiles.map((f) => path.basename(f)));
  const included = new Set<string>();
  const sections: string[] = [];
  const files: string[] = [];
  for (const rel of INSTRUCTION_FILES) {
    if (!tracked.has(rel) || nativeFiles.includes(rel)) continue;
    const file = readTracked(checkout, rel, tracked, exclude);
    if (!file) continue;
    const real = file.real;
    if (nativeReal.has(real) || included.has(real)) continue; // symlink to a native/included file
    let body = file.body;
    // `@AGENTS.md`-style import lines: drop imports of files already loaded natively or included.
    const imports = [...body.matchAll(/^@([\w./-]+)\s*$/gm)].map((m) => m[1]!);
    body = body.replace(/^@([\w./-]+)\s*$/gm, (line, f: string) => (nativeNames.has(path.basename(f)) || included.has(realOf(f) ?? '') ? '' : line)).trim();
    if (!body && imports.length) continue; // pure import shim
    included.add(real);
    files.push(rel);
    sections.push(`### ${rel}\n\n${body}`);
  }
  // Nested instruction files are listed by path only.
  const nested = [...tracked].filter((f) => f.includes('/') && INSTRUCTION_FILES.includes(path.basename(f)) && !INSTRUCTION_FILES.includes(f));
  if (!sections.length && !nested.length) return null;
  const parts = [`## Project instructions (bridged)`, '', `> ${BRIDGE_LABEL}`, ''];
  parts.push(...sections.flatMap((s) => [s, '']));
  if (nested.length) parts.push('Nested instruction files (read when working in those folders):', ...nested.slice(0, 50).map((f) => `- \`${f}\``));
  return { text: parts.join('\n').trim(), files };
}

/** Depth-limited tracked file tree with counts, manifests and build/test commands. */
export async function repoMap(checkout: string, maxDepth = 2, exclude: readonly string[] = []): Promise<string> {
  const files = await trackedFiles(checkout);
  const counts = new Map<string, number>();
  for (const f of files) {
    const parts = f.split('/');
    for (let d = 1; d <= Math.min(maxDepth, parts.length - 1); d++) {
      const dir = parts.slice(0, d).join('/') + '/';
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
  }
  const top = files.filter((f) => !f.includes('/'));
  const lines = ['## Repo map', '', `${files.length} tracked files.`, ''];
  const dirs = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [d, n] of dirs) lines.push(`${'  '.repeat(d.split('/').length - 2)}- ${d} (${n})`);
  if (top.length) lines.push(...top.slice(0, 40).map((f) => `- ${f}`));
  const manifests = files.filter((f) => MANIFESTS.includes(path.basename(f)) && f.split('/').length <= 2);
  if (manifests.length) lines.push('', 'Manifests: ' + manifests.map((m) => `\`${m}\``).join(', '));
  try {
    const raw = readTracked(checkout, 'package.json', new Set(files), exclude);
    if (!raw) throw new Error('no tracked package.json');
    const pkg = JSON.parse(raw.body) as { scripts?: Record<string, string> };
    const scripts = Object.entries(pkg.scripts ?? {}).filter(([k]) => /^(build|test|lint|check|typecheck|dev)/.test(k));
    if (scripts.length) lines.push('', 'Scripts: ' + scripts.map(([k, v]) => `\`${k}\`: \`${v}\``).join('; '));
  } catch {
    /* no package.json */
  }
  if (files.includes('Makefile')) lines.push('', 'Build: `make` targets available (see Makefile).');
  return lines.join('\n');
}

/** Null: it is not there, or not to be read. */
function textOf(file: string, dir: string): string | null {
  try {
    return readText(file, realDir(path.dirname(dir)));
  } catch {
    return null;
  }
}

export async function buildPack(o: PackOptions): Promise<PackItem[]> {
  const items: PackItem[] = [];
  const want = new Set(o.items);
  if (want.has('instruction_bridge') && o.checkout) {
    const b = await instructionBridge(o.checkout, o.nativeFiles, o.excludePaths ?? []);
    if (b) {
      // The whole bridge (every bridged file + the nested-instructions list) lives in one file, so the
      // over-budget fallback pointer loses nothing (SPEC §2.5.4: bridging is never cut).
      const h = sha256(b.text);
      const file = path.join(o.contextDir, `instructions-bridge-${h.slice(0, 12)}.md`);
      fs.mkdirSync(o.contextDir, { recursive: true });
      const body = b.text + '\n';
      if (textOf(file, o.contextDir) !== body) writeFileAtomic(file, body); // a torn earlier write is repaired
      items.push({ name: 'instruction_bridge', text: b.text, truncatable: false, fullPath: file, hash: h });
    }
  }
  if (want.has('repo_map') && o.checkout) {
    const text = await repoMap(o.checkout, 2, o.excludePaths ?? []);
    const file = path.join(o.contextDir, 'repo-map.md');
    fs.mkdirSync(o.contextDir, { recursive: true });
    writeFileAtomic(file, text + '\n');
    items.push({ name: 'repo_map', text, truncatable: true, fullPath: file, hash: sha256(text) });
  }
  // A step publishes it, and can leave a link or a pipe in its place.
  const brief = want.has('brief') ? textOf(o.briefPath, o.contextDir) : null;
  if (brief !== null) {
    const text = `## Brief\n\n${brief.trim()}`;
    items.push({ name: 'brief', text, truncatable: false, fullPath: o.briefPath, hash: sha256(text) });
  }
  if (want.has('arrivals') && o.arrivalsText && o.arrivalsText !== '(none)') {
    const text = `## Arrivals\n\n${o.arrivalsText}`;
    items.push({ name: 'arrivals', text, truncatable: true, fullPath: null, hash: sha256(text) });
  }
  return fitBudget(items, o.budgetKb * 1024);
}

/** Never cut instruction_bridge/brief (path pointer if they alone overflow); truncate repo_map then arrivals. */
export function fitBudget(items: PackItem[], budget: number): PackItem[] {
  const size = (xs: PackItem[]) => xs.reduce((n, i) => n + Buffer.byteLength(i.text) + 2, 0);
  let out = items.map((i) => ({ ...i }));
  if (size(out) <= budget) return out;
  for (const name of ['repo_map', 'arrivals'] as const) {
    const it = out.find((i) => i.name === name);
    if (!it) continue;
    const over = size(out) - budget;
    if (over <= 0) break;
    const marker = `\n… (truncated${it.fullPath ? `; full text: ${it.fullPath}` : ''})`;
    const keep = Math.max(0, Buffer.byteLength(it.text) - over - Buffer.byteLength(marker));
    const cut = Buffer.from(it.text).subarray(0, keep).toString('utf8').replace(/\uFFFD$/, '');
    it.text = `${cut}${marker}`;
  }
  if (size(out) <= budget) return out;
  out = out.map((i) =>
    !i.truncatable && i.fullPath ? { ...i, text: `## ${i.name === 'brief' ? 'Brief' : 'Project instructions (bridged)'}\n\nToo large to inline — read \`${i.fullPath}\` first.` } : i,
  );
  return out;
}

/** Warm re-entry bookkeeping (SPEC §2.5.4): which pack items a live session has already seen. */
export interface PackSeen {
  session_id: string | null;
  seen: Record<string, string>;
}

export function loadSeen(file: string): PackSeen {
  try {
    const s = JSON.parse(readText(file)) as PackSeen;
    if (s && typeof s.seen === 'object' && s.seen) return { session_id: typeof s.session_id === 'string' ? s.session_id : null, seen: s.seen };
  } catch {
    // not there, or not what was saved: then it saw nothing
  }
  return { session_id: null, seen: {} };
}

/** Items to send now: all if the session changed, else only new/changed items (arrivals always). */
export function selectWarm(items: PackItem[], prev: PackSeen, sessionId: string | null): { send: PackItem[]; next: PackSeen } {
  const warm = !!sessionId && prev.session_id === sessionId;
  const send = warm ? items.filter((i) => i.name === 'arrivals' || prev.seen[i.name] !== i.hash) : items;
  const next: PackSeen = { session_id: sessionId, seen: warm ? { ...prev.seen } : {} };
  for (const i of send) next.seen[i.name] = i.hash;
  return { send, next };
}

export function saveSeen(file: string, s: PackSeen): void {
  writeJsonAtomic(file, s);
}
