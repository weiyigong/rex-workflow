/**
 * Phase 5.0 acceptance on a real Rex 1.1: what a new user does first (`--version` from anywhere, the zero-token smoke of
 * the README), and what one meets who updated the checkout while an older daemon still runs.
 *   sh test/e2e/run-project-cases.sh test/e2e/phase50.test.ts
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../../src/plugin/contract.ts';
import { DAEMON_FEATURES, PROTOCOL_VERSION } from '../../src/schema/ipc.ts';
import { APP_VERSION, buildId } from '../../src/version.ts';
import { blockServer } from './blockServer.ts';
import { BIN, type Env, ROOT, cli, daemonPid, events, fakeLog, git, isolatedServerOk, makeEnv, status, stopDaemon, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const r = blockServer('p50', ok, 40);
const { at, env, rex, call, text, plugin, blocksOf } = r;
const SMOKE = path.join(ROOT, 'examples', 'zero-token-smoke.json');
const CANVAS = 'com.rexwf.canvas';

interface Check { name: string; status: string; message: string; hint?: string; details?: { mode?: string; reasons?: string[]; pid?: number } }
let e: Env;
async function doctor(x: Env): Promise<(name: string) => Check> {
  const d = await cli(x, ['doctor', '--json']);
  const { checks } = JSON.parse(d.stdout) as { checks: Check[] };
  return (name) => checks.find((c) => c.name === name)!;
}
/** What Git knows of the repository. `.git/info/exclude`, which gets a line for the runs, is no part of it. */
const facts = (x: Env) => [git(x, 'status', '--porcelain', '--untracked-files=all'), git(x, 'for-each-ref'), git(x, 'worktree', 'list'), git(x, 'log', '--oneline', '--all'), git(x, 'stash', 'list')];
/** The canvas shows that, or the error has what it shows instead. */
const shows = (block: string, what: string | RegExp) => waitFor(`${what} in the canvas`, async () => {
  const t = await text(block);
  return typeof what === 'string' ? t.includes(what) : what.test(t);
}, 20_000, 100).catch(async (err: Error) => { throw new Error(`${err.message}\n${await text(block)}`); });

describe.skipIf(!ok)('Phase 5.0 acceptance (isolated Rex 1.1)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await r.install();
    e = makeEnv('p50', { version: 1, name: 'unused', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] }, {}, r.runEnv);
  }, 60_000);
  afterAll(async () => {
    // Rex first: a canvas that is still open there would start another daemon in place of the one that stops.
    try {
      await r.stop();
    } finally {
      if (e) await stopDaemon(e);
    }
  }, 40_000);

  it('5.0.1 · the launcher says its version through a link on PATH, from a folder outside the checkout, and starts no daemon', () => {
    fs.mkdirSync(at('bin'));
    fs.symlinkSync(BIN, at('bin', 'rex-wf'));
    for (const flag of ['--version', '-V']) {
      const v = spawnSync('/bin/sh', ['-c', `rex-wf ${flag}`], { cwd: at('home'), env: { ...env, PATH: `${at('bin')}:${env.PATH}` }, encoding: 'utf8' });
      expect([v.status, v.stdout, v.stderr]).toEqual([0, `rex-wf ${APP_VERSION} (build ${buildId()})\n`, '']);
    }
    expect(fs.existsSync(at('wf', 'daemon.sock'))).toBe(false);
  });

  it('5.0.2 · the zero-token smoke runs on a real daemon in a Canvas block, shows its file, is decided there by a person, and leaves the repository as it was', async () => {
    const before = facts(e);
    const ready = await doctor(e);
    expect(ready('daemon').message).toMatch(/^Not running/);
    expect(ready('launch')).toMatchObject({ status: 'pass', message: `native ${CANVAS} (plugin ${PLUGIN_VERSION})` });

    const started = await cli(e, ['run', SMOKE, '--run-id', 'smoke']);
    expect(started.code, started.stderr).toBe(0);
    const v = await waitFor('the gate', async () => {
      const x = await status(e, 'smoke');
      return x.canvas_block && x.nodes.some((n) => n.id === 'review' && n.status === 'waiting on you') ? x : null;
    });
    const [s, b] = [v.rex_session!, v.canvas_block!];
    expect((await blocksOf(s)).map((x) => [x.block_id, x.flavor])).toEqual([[b, CANVAS]]);
    // The daemon of this checkout says so, and nothing is out of date.
    const live = await doctor(e);
    expect(live('daemon')).toMatchObject({ status: 'pass', details: { pid: daemonPid(e), build: buildId(), version: APP_VERSION, protocol: PROTOCOL_VERSION, features: [...DAEMON_FEATURES] } });
    expect(live('launch')).toMatchObject({ status: 'pass', details: { mode: 'native' } });

    const output = path.join(e.repo, '.rex-wf', 'runs', 'smoke', 'nodes', 'smoke', 'iter-1', 'output.md');
    expect(fs.readFileSync(output, 'utf8')).toMatch(/^# Zero-token smoke/);
    await call(b, 'resize', { columns: 140, rows: 40 });
    await shows(b, 'd decide');
    await call(b, 'select', { key: 'review' });
    const files: string[] = (await call(b, 'list')).files.map((f: { file: string }) => f.file);
    expect(files).toContain(output);
    expect(files.map((x) => path.basename(x))).toEqual(['gate.md', 'output.md', 'shell.log']); // what the README tells to read

    // Keys of a person, through the client that has the block. `rex send` alone decides nothing.
    fs.writeFileSync(at('keys.lua'), `local a = rex.args
assert(rex.call("session.attach", { session_id = a.s }))
assert(rex.call("session.own_block", { session_id = a.s, block_ids = { a.b }, mode = "take" }))
rex.sleep(0.4)
for k in a.keys:gmatch("[%a_]") do -- _ is the space bar
  local key, text = "key_" .. k, k
  if k == "_" then key, text = "space", " " end
  for _, action in ipairs({ "press", "release" }) do
    assert(rex.call("client.key", { session_id = a.s, block_id = a.b, key = { action = action, key = key, text = action == "press" and text or "", unshifted_codepoint = string.byte(text) } }))
  end
  rex.sleep(0.8)
end
`);
    await rex('do', at('keys.lua'), `s=${s}`, `b=${b}`, 'keys=d');
    await shows(b, '◇ your decision');
    for (const what of ['Finish', 'wrote output.md', /output\.md +Write a result/]) await shows(b, what); // the file, and what the step says of it
    expect(events(e, 'smoke').some((x) => x.t === 'gate_decided')).toBe(false);
    await rex('do', at('keys.lua'), `s=${s}`, `b=${b}`, 'keys=y');
    await shows(b, 'Enter · Finish');
    expect(events(e, 'smoke').some((x) => x.t === 'gate_decided')).toBe(false); // selected, and no more
    await rex('do', at('keys.lua'), `s=${s}`, `b=${b}`, 'keys=y_');
    await waitFor('the end', () => events(e, 'smoke').some((x) => x.t === 'run_ended'), 30_000);

    const log = events(e, 'smoke');
    expect(log.filter((x) => x.t === 'gate_decided')).toMatchObject([{ node: 'review', iter: 1, choice: 'finish' }]);
    expect(log.at(-1)).toMatchObject({ t: 'run_ended', outcome: 'completed' });
    expect(fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', 'smoke', 'nodes', 'report', 'iter-1', 'report.md'), 'utf8')).toContain('Result: output.md beside it');
    await shows(b, /ended/);
    // No agent, no token, no worktree, no commit, no file.
    expect(fakeLog(e)).toEqual([]);
    expect(log.filter((x) => /spawn/.test(x.t))).toEqual([]);
    expect((await status(e, 'smoke')).nodes.filter((n) => n.usage || n.provider)).toEqual([]);
    expect(fs.existsSync(e.env.REX_WF_WORKTREES!)).toBe(false);
    expect(facts(e)).toEqual(before);
  });

  it('5.0.3 · without the plugin the same smoke runs in a terminal canvas, and can be stopped at the gate', async () => {
    const t = makeEnv('p50-term', JSON.parse(fs.readFileSync(SMOKE, 'utf8')), {}, { PAGER: 'less -R', LESSHISTFILE: '-' });
    const plain = (...args: string[]) => execFileSync('rex', ['-S', t.env.REX_SERVER!, '--autostart=false', ...args], { encoding: 'utf8', timeout: 20_000 });
    let session: string | null = null;
    try {
      const before = facts(t);
      const d = (await doctor(t))('launch');
      expect(d).toMatchObject({ message: expect.stringMatching(/^terminal canvas: no "rex-wf" plugin is registered/), details: { mode: 'terminal' } });
      expect((await cli(t, ['run', 'wf', '--run-id', 'term'])).code).toBe(0);
      const v = await waitFor('the gate', async () => {
        const x = await status(t, 'term');
        session = x.rex_session;
        return x.canvas_block && x.nodes.some((n) => n.id === 'review' && n.status === 'waiting on you') ? x : null;
      });
      const b = v.canvas_block!;
      const screen = (at = b) => plain('capture', '-s', at, '-b', at);
      const on = (what: string, at = b) => waitFor(`${what} on the screen`, () => screen(at).includes(what), 20_000, 200).catch((err: Error) => { throw new Error(`${err.message}\n${screen(at)}`); });
      const key = (k: string, at = b) => plain('send-key', '-s', at, '-b', at, k);
      const blocks = (): string[] => JSON.parse(plain('api', 'call', 'session.list_blocks', JSON.stringify({ session_id: session }))).blocks.map((x: { block_id: string }) => x.block_id);
      const undecided = () => expect(events(t, 'term').filter((x) => x.t === 'gate_decided')).toEqual([]);
      // As the README says it: read the files of the gate, then d, n and Ctrl-S. The canvas has the gate selected by itself.
      await on('d decide');
      await on('Look at the result');
      key('v');
      // This server has no file viewer, so they come in a pager: the three of the gate, in the order of the README.
      const pager = await waitFor('the pager', () => blocks().find((x) => x !== b), 10_000, 200);
      await on('# Gate Look at the result', pager);
      for (const text of ['# Zero-token smoke', 'wrote output.md (8 lines)']) {
        plain('send', '-s', pager, '-b', pager, ':n');
        await on(text, pager);
      }
      key('q', pager);
      await waitFor('the pager to close', () => blocks().length === 1, 10_000, 200);
      await on('d decide');
      key('d');
      await on('Stop');
      undecided();
      key('n');
      await on('Enter · Write feedback');
      undecided();
      key('enter');
      await on('Ctrl-S sends');
      undecided(); // the note is optional, but the choice is not sent without this
      key('ctrl+s');
      await waitFor('the end', () => events(t, 'term').some((x) => x.t === 'run_ended'), 30_000);
      expect(events(t, 'term').filter((x) => x.t === 'gate_decided')).toMatchObject([{ node: 'review', iter: 1, choice: 'stop' }]);
      expect(events(t, 'term').at(-1)).toMatchObject({ t: 'run_ended', outcome: 'stopped' });
      expect(fs.existsSync(path.join(t.repo, '.rex-wf', 'runs', 'term', 'nodes', 'report'))).toBe(false);
      expect(fakeLog(t)).toEqual([]);
      expect(facts(t)).toEqual(before);
    } finally {
      try {
        await stopDaemon(t);
        if (session) plain('kill', session);
      } finally {
        await stopDaemon(t); // the canvas may have started another one meanwhile
      }
    }
  });

  it('5.0.4 · an older daemon makes doctor warn, and leaves open how a run opens unless something else decides it; a plugin of other runs does', async () => {
    expect(await plugin()).toMatchObject({ version: PLUGIN_VERSION });
    // In the place of the real daemon, so that the running plugin is the one of this state folder.
    await stopDaemon(e);
    let hello: object = {};
    const daemon = net.createServer((sock) => sock.on('error', () => {}).on('data', (d) => {
      // The plugin asks here as well, as long as a block of it is open.
      for (const line of String(d).split('\n').filter(Boolean)) {
        const { id, method } = JSON.parse(line);
        sock.write(`${JSON.stringify(method === 'hello' ? { id, ok: true, result: { protocol: PROTOCOL_VERSION, pid: process.pid, version: APP_VERSION, ...hello } } : { id, ok: false, error: 'only hello here' })}\n`);
      }
    }));
    const listen = (file: string) => new Promise<void>((resolve, reject) => daemon.once('error', reject).listen(file, resolve));
    fs.rmSync(at('wf', 'daemon.sock'), { force: true });
    fs.rmSync(at('wf', 'daemon.pid'), { force: true });
    await listen(at('wf', 'daemon.sock'));
    try {
      hello = { features: DAEMON_FEATURES.filter((f) => f !== 'native_canvas') }; // as 5b2652f, which opens native canvases, and as older ones, which do not
      const stale = await doctor(e);
      expect(stale('plugin').status).toBe('pass');
      expect(stale('daemon')).toMatchObject({ status: 'warn', message: expect.stringMatching(/may predate this checkout.*native_canvas/), hint: expect.stringMatching(/active runs finish/) });
      expect(stale('launch')).toMatchObject({ status: 'warn', message: expect.stringMatching(/^unconfirmed: running daemon \(pid \d+\) does not advertise `native_canvas`; it may open a native block or fall back to a terminal canvas$/), details: { mode: 'unknown', reasons: [expect.any(String)] } });
      const said = await cli(e, ['doctor']);
      expect(said.stdout).toMatch(/\[WARN\] daemon: [\s\S]*\[WARN\] launch: unconfirmed/);

      hello = { features: [...DAEMON_FEATURES], build: '0123456789ab' };
      const other = await doctor(e);
      expect(other('daemon')).toMatchObject({ status: 'warn', message: expect.stringContaining(`it is build 0123456789ab, and this rex-wf is ${buildId()}`) });
      hello = { features: [...DAEMON_FEATURES], build: buildId() };
      const same = await doctor(e);
      expect([same('daemon').status, same('launch').status]).toEqual(['pass', 'pass']);

      // init.lua and the shell name another state folder by now, and Rex still runs the plugin of the first.
      fs.writeFileSync(at('other.lua'), fs.readFileSync(at('init.lua'), 'utf8').replaceAll(at('wf'), at('other')));
      const moved = await doctor({ ...e, env: { ...e.env, REX_WF_STATE_DIR: at('other'), REX_CONFIG: at('other.lua') } });
      expect(moved('daemon').message).toMatch(/^Not running/);
      expect(moved('launch')).toMatchObject({ status: 'warn', message: expect.stringContaining(`terminal canvas: the command line of the running plugin has the state folder ${at('wf')}, and this rex-wf uses ${at('other')}`), details: { mode: 'terminal' } });
    } finally {
      await new Promise((done) => daemon.close(done));
    }
  });
});
