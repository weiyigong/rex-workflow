/** `rex-wf doctor`: who answers at the daemon's socket, and whether it is of this checkout. It says `hello` and nothing else. */
import fs from 'node:fs';
import { IpcClient } from '../engine/ipcClient.ts';
import { daemonLogFile, daemonPidFile, daemonSocket } from '../engine/paths.ts';
import { CANVAS, flavorName } from '../plugin/contract.ts';
import { type DaemonFeature, PROTOCOL_VERSION } from '../schema/ipc.ts';
import { APP_VERSION, buildId, isVerifiedBuild } from '../version.ts';
import { type Check, plainText, reason, record } from './checks.ts';

/** What answers at the daemon's socket. `none`: nothing does, so the next command starts a daemon of this checkout. */
export type DaemonState = { kind: 'none' } | { kind: 'refused' } | { kind: 'running'; pid: number | null; native: boolean };

/** `hello` as it was answered. Whoever listens there can say anything, so nothing is taken over that is not what it should be. */
interface Hello {
  protocol: number;
  /** Null: not one that could be put behind `kill`. */
  pid: number | null;
  version: string | null;
  build: string | null;
  features: string[];
  /** Fields that are something else than they should be. An older daemon leaves some out, which is no such thing. */
  malformed: string[];
}

function readHello(v: unknown): Hello {
  if (!record(v) || !Number.isSafeInteger(v.protocol)) throw new DaemonProblem('it answers, but not as a rex-wf daemon does', 'Something else listens there, or the daemon is broken. See who has the socket, and stop that yourself.');
  const malformed: string[] = [];
  const text = (key: 'version' | 'build', required: boolean): string | null => {
    const s = typeof v[key] === 'string' ? plainText(v[key]) : '';
    if (!s && (required || v[key] !== undefined)) malformed.push(key);
    return s || null;
  };
  const pid = Number.isSafeInteger(v.pid) && (v.pid as number) > 0 ? (v.pid as number) : null;
  if (pid === null) malformed.push('pid');
  const listed = Array.isArray(v.features) && v.features.every((f) => typeof f === 'string') ? (v.features as string[]).map(plainText) : null;
  if (!listed && v.features !== undefined) malformed.push('features');
  return { protocol: v.protocol as number, pid, version: text('version', true), build: text('build', false), features: listed ?? [], malformed };
}

/** A problem with a daemon, and what to do about it. */
class DaemonProblem extends Error {
  readonly hint: string;
  readonly status: 'warn' | 'fail';
  constructor(message: string, hint: string, status: 'warn' | 'fail' = 'fail') {
    super(message);
    this.hint = hint;
    this.status = status;
  }
}

/** The daemon writes its pid down. Another one there means that `hello` names a process that is not this daemon. */
function stopCommand(pid: number | null): string | null {
  if (pid === null) return null;
  try {
    if (fs.readFileSync(daemonPidFile(), 'utf8').trim() !== String(pid)) return null;
  } catch {
    /* it is not written down */
  }
  return `kill ${pid}`;
}

/** How a daemon that is not of this checkout is replaced, without a run that is lost. */
function replaceHint(pid: number | null): string {
  const stop = stopCommand(pid);
  return `Let its active runs finish (env -u REX_WF_RUN rex-wf status --all), and close the canvases and rex-wf blocks: it then exits by itself after about 10 minutes, and the next command starts this version. ${stop ? `Sooner, once no run is active: ${stop}. ` : ''}Doctor stops nothing.`;
}

function connectionProblem(e: unknown): DaemonProblem {
  if (e instanceof DaemonProblem) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ECONNREFUSED') return new DaemonProblem('nobody listens there: the daemon that made this socket is gone', 'Nothing to repair: the next command starts a new daemon, which replaces the socket. Doctor removes nothing.', 'warn');
  if (code === 'EACCES' || code === 'EPERM') return new DaemonProblem(`no permission (${code})`, 'The state folder or the socket belongs to another user, or its permissions were changed. Check them, or whether you are in a sandbox.');
  if (/time(d )?out/.test(reason(e))) return new DaemonProblem(`the daemon does not answer in time (${reason(e)})`, `It may be busy: try again. If it stays like this, read ${daemonLogFile()}.`);
  return new DaemonProblem(plainText(reason(e)), `Try again. If it stays like this, read ${daemonLogFile()}.`);
}

/** Why it is not known that the daemon has the code of this checkout, or null. */
function buildUnknown(hello: Hello): string | null {
  if (hello.build === null) return 'it does not say which build it is, so nobody can tell whether it has the code of this checkout';
  if (!isVerifiedBuild(hello.build)) return `its build (${hello.build}) could not be verified when it started`;
  return isVerifiedBuild(buildId()) ? null : `the build of this checkout (${buildId()}) cannot be verified`;
}

/** Direct hello only. Never start a daemon, attach a run, acquire a lock, or clean a stale socket. */
export async function daemonCheck(checks: Check[]): Promise<DaemonState> {
  const idle = (): DaemonState => (checks.push({ name: 'daemon', status: 'pass', message: 'Not running (starts on demand)' }), { kind: 'none' });
  let client: IpcClient | undefined;
  try {
    const socket = fs.statSync(daemonSocket(), { throwIfNoEntry: false });
    if (!socket) return idle();
    if (!socket.isSocket()) throw new DaemonProblem('expected a Unix socket, and this is another kind of file', 'No daemon can start while it is there. Look at what it is, and move it away yourself. Doctor removes nothing.');
    client = await IpcClient.connect(daemonSocket(), 1500);
    const hello = readHello(await client.call('hello', { client: 'doctor', protocol: PROTOCOL_VERSION }, 1500));
    if (hello.protocol !== PROTOCOL_VERSION) {
      throw new DaemonProblem(`protocol ${hello.protocol}, expected ${PROTOCOL_VERSION}: the daemon is of ${hello.protocol < PROTOCOL_VERSION ? 'an older' : 'a newer'} rex-wf, and this one cannot use it`, `Use the rex-wf that started it to finish its runs. ${stopCommand(hello.pid) ? `Then, once no run is active: ${stopCommand(hello.pid)}. ` : ''}Doctor stops nothing.`);
    }
    const canvas: DaemonFeature = 'native_canvas';
    const native = hello.features.includes(canvas);
    const drift = [
      ...(native ? [] : [`it does not say that it knows ${flavorName(CANVAS)} (${canvas})`]),
      ...(hello.version && hello.version !== APP_VERSION ? [`it is version ${hello.version}, and this rex-wf is ${APP_VERSION}`] : []),
      ...(isVerifiedBuild(hello.build) && isVerifiedBuild(buildId()) && hello.build !== buildId() ? [`it is build ${hello.build}, and this rex-wf is ${buildId()}`] : []),
    ];
    const unknown = buildUnknown(hello);
    const who = `${hello.pid === null ? 'no valid pid' : `pid ${hello.pid}`}, protocol ${hello.protocol}, version ${hello.version ?? 'not given'}${hello.build ? ` (build ${hello.build})` : ''}`;
    const said = [
      ...(!native ? [`it may predate this checkout: ${drift.join('; ')}. New runs may use its older (legacy) presentation host until it restarts`] : drift.length ? [`it was not started from this checkout as it is now: ${drift.join('; ')}`] : []),
      ...(unknown ? [unknown] : []),
      ...(hello.malformed.length ? [`what it says of its ${hello.malformed.join(', ')} is not valid`] : []),
    ];
    const { malformed: _malformed, ...details } = hello;
    checks.push({ name: 'daemon', status: said.length ? 'warn' : 'pass', message: said.length ? `${who}: ${said.join('. Also, ')}` : who, details, ...(said.length ? { hint: replaceHint(hello.pid) } : {}) });
    return { kind: 'running', pid: hello.pid, native };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return idle(); // it went away in between
    const p = connectionProblem(e);
    checks.push({ name: 'daemon', status: p.status, message: `${daemonSocket()}: ${p.message}`, hint: p.hint });
    return { kind: p.status === 'warn' ? 'none' : 'refused' };
  } finally {
    client?.close();
  }
}
