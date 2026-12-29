#!/usr/bin/env node
/**
 * Checks a release candidate, and writes down what was checked: manifest.json and manifest.md.
 *
 *   pnpm verify:release [--quick]            typecheck, core and unit tests
 *   pnpm verify:release --full               the same, and every E2E suite on isolated Rex servers of its own
 *   pnpm verify:release --full --only=ux7,m1a   only these E2E suites (never a complete verification)
 *   --out=<folder>                           where to write (default: .local/release/<commit>-<time>)
 *
 *   --jobs=<n>                               how many E2E suites at a time (default 3)
 *
 * Each E2E suite has a Rex server of its own, from test/e2e/run-project-cases.sh. ux7 and ux8, which get one with file
 * methods, run after the others and one after the other: nothing else is at work then.
 * After each suite the processes and sockets are looked for that it left behind. They are reported, never stopped.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { APP_VERSION, withoutGit } from '../src/version.ts';
import { readCases } from './caseReport.ts';
import { auditOf, notChecked } from './leftovers.ts';
import { snapshot } from './provenance.ts';
import { buildManifest, manifestMarkdown } from './releaseManifest.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const UNIT = 'core and unit';
const WITH_FILES = ['ux7', 'ux8'];

/** What the checks run with: nothing that names another repository, or the programs and the run of another rex-wf. */
const env = { ...withoutGit(), PAGER: 'less -R', LESSHISTFILE: '-' };
for (const k of ['REX_WF_BIN', 'REX_WF_NODE_BIN', 'REX_WF_REX_BIN', 'REX_WF_NODE', 'REX_WF_RUN']) delete env[k];

function usage(message) {
  console.error(`${message}\nusage: verify-release.mjs [--quick | --full [--only=suite,...]] [--jobs=n] [--out=folder]`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({ options: { quick: { type: 'boolean' }, full: { type: 'boolean' }, only: { type: 'string' }, out: { type: 'string' }, jobs: { type: 'string', default: '3' } } }));
} catch (e) {
  usage(e.message);
}
if (values.quick && values.full) usage('Either --quick or --full.');
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1) usage('--jobs takes a number from 1.');
if (values.only !== undefined && !values.full) usage('--only goes with --full.');

const available = fs.readdirSync(path.join(ROOT, 'test', 'e2e')).filter((f) => f.endsWith('.test.ts')).map((f) => f.slice(0, -'.test.ts'.length)).sort();
const only = values.only?.split(',').map((s) => s.trim()).filter(Boolean);
const unknown = only?.filter((s) => !available.includes(s)) ?? [];
if (unknown.length || only?.length === 0) usage(`No such E2E suite: ${unknown.join(', ') || '(none named)'}. There are ${available.join(', ')}.`);
const twice = only?.filter((s, i) => only.indexOf(s) !== i) ?? [];
if (twice.length) usage(`Named more than once: ${[...new Set(twice)].join(', ')}. Each suite runs once.`);
const suites = values.full ? (only ?? available) : [];

const read = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env, encoding: 'utf8', timeout: 20_000 });
  return r.status === 0 ? r.stdout.trim() : null;
};

const started_at = new Date().toISOString();
const rex = read('rex', ['version']);
const environment = {
  ...snapshot(ROOT),
  app_version: APP_VERSION,
  rex_version: rex?.split('\n')[0].replace(/^rex\s+/, '') ?? null,
  rex_api_revision: Number(/api:\s*revision\s*(\d+)/i.exec(rex ?? '')?.[1] ?? NaN) || null,
  node: process.version,
  pnpm: read('pnpm', ['--version']),
  platform: `${process.platform} ${process.arch}`,
};
const out = path.resolve(values.out ?? path.join(ROOT, '.local', 'release', `${environment.commit.slice(0, 12)}-${started_at.replace(/\D/g, '').slice(0, 14)}`));
fs.mkdirSync(out, { recursive: true });

/** Runs a command to its end. What it says goes into a log, and is returned. */
async function run(log, cmd, args) {
  const from = Date.now();
  const fd = fs.openSync(log, 'w');
  const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', fd, fd], env });
  const exit_code = await new Promise((resolve) => child.once('exit', resolve).once('error', (e) => (fs.writeSync(fd, `${e.message}\n`), resolve(127))));
  fs.closeSync(fd);
  return { exit_code, duration_s: Math.round((Date.now() - from) / 1000), text: fs.readFileSync(log, 'utf8') };
}

function casesIn(file) {
  try {
    return readCases(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}
const say = (name, { exit_code, duration_s }, c) => console.log(`${name}: ${c ? `${c.passed} of ${c.requested} passed${c.failed ? `, ${c.failed} failed` : ''}${c.skipped ? `, ${c.skipped} skipped` : ''}${c.unexercised ? `, ${c.unexercised} unexercised` : ''}` : 'no report'} (exit ${exit_code}, ${duration_s} s)`);

console.log(`rex-wf ${environment.app_version} (build ${environment.build}), Rex ${environment.rex_version ?? 'not found'}, into ${out}`);
const tscLog = path.join(out, 'typecheck.log');
async function typecheck() {
  const r = await run(tscLog, process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']);
  console.log(`typecheck: ${r.exit_code === 0 ? 'passed' : `failed, see ${tscLog}`}`);
  return r;
}

async function unit() {
  const vitest = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  const log = path.join(out, 'unit.log');
  const report = path.join(out, 'unit.json');
  fs.rmSync(report, { force: true });
  const r = await run(log, process.execPath, [vitest, 'run', '--reporter=default', '--reporter=json', `--outputFile.json=${report}`, 'test/core.test.ts', 'test/unit']);
  const cases = casesIn(report);
  say(UNIT, r, cases);
  return { suite: UNIT, server: 'none', exit_code: r.exit_code, duration_s: r.duration_s, cases, leftovers: notChecked(), log };
}

async function e2e(suite) {
  const log = path.join(out, `${suite}.log`);
  const r = await run(log, '/bin/sh', ['test/e2e/run-project-cases.sh', `test/e2e/${suite}.test.ts`]);
  const { evidence, leftovers } = await auditOf(r.text);
  const cases = evidence && casesIn(path.join(evidence, 'results.json'));
  say(suite, r, cases);
  for (const p of leftovers.processes) console.log(`  still running: ${p.pid} ${p.executable ?? '(unknown program)'}`);
  for (const s of leftovers.sockets) console.log(`  still answers: ${s}`);
  for (const s of leftovers.timed_out_sockets) console.log(`  no answer in time: ${s}`);
  for (const e of leftovers.errors) console.log(`  not known: ${e}`);
  return { suite, server: WITH_FILES.includes(suite) ? 'fs' : 'no-fs', exit_code: r.exit_code, duration_s: r.duration_s, cases, leftovers, log, evidence };
}

/** A suite that could not even be run is a result too: the manifest is written whatever happens to one. */
const always = (suite, server, fn) => fn().catch((e) => {
  console.log(`${suite}: ${e.message}`);
  return { suite, server, exit_code: null, duration_s: 0, cases: null, leftovers: { ...notChecked(`it could not be run: ${e.message}`), status: 'indeterminate' }, log: path.join(out, `${suite}.log`) };
});

const [tsc, ...runs] = await Promise.all([typecheck().catch((e) => (console.log(`typecheck: ${e.message}`), { exit_code: null })), always(UNIT, 'none', unit)]);
const suiteRun = (s) => always(s, WITH_FILES.includes(s) ? 'fs' : 'no-fs', () => e2e(s));
const queue = suites.filter((s) => !WITH_FILES.includes(s));
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let s; (s = queue.shift()); ) runs.push(await suiteRun(s));
}));
for (const s of suites.filter((x) => WITH_FILES.includes(x))) runs.push(await suiteRun(s));
const order = [UNIT, ...suites];
runs.sort((a, b) => order.indexOf(a.suite) - order.indexOf(b.suite));

const manifest = buildManifest({
  scope: !values.full ? 'quick' : only ? 'partial' : 'full',
  started_at,
  finished_at: new Date().toISOString(),
  environment,
  typecheck: { ok: tsc.exit_code === 0, log: tscLog },
  runs,
  requested: [UNIT, ...suites],
  available: [UNIT, ...available],
  after: snapshot(ROOT),
});
fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync(path.join(out, 'manifest.md'), manifestMarkdown(manifest));
for (const p of [...manifest.problems, ...manifest.notes]) console.log(`- ${p}`);
console.log(`${manifest.result.toUpperCase()}${manifest.complete ? ', complete' : ''}: ${path.join(out, 'manifest.md')}`);
process.exitCode = manifest.result === 'pass' ? 0 : 1;
