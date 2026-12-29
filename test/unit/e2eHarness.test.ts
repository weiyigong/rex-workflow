import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { recorded, stopChild } from '../e2e/harness.ts';

describe('the recorder of the e2e tests', () => {
  const argv = ['printf', '%s|', 'a b', "it's", '$HOME "x"', ''];

  it('gives script(1) of macOS the words', () => {
    expect(recorded('/tmp/log', argv, 'darwin')).toEqual(['/usr/bin/script', '-q', '-t', '0', '/tmp/log', ...argv]);
  });

  it('gives script(1) of util-linux one shell command that means the same words', () => {
    const [script, ...rest] = recorded('/tmp/log', argv, 'linux');
    expect([script, ...rest.slice(0, 3), ...rest.slice(4)]).toEqual(['/usr/bin/script', '-q', '-f', '-c', '/tmp/log']);
    expect(execFileSync('/bin/sh', ['-c', rest[3]!], { encoding: 'utf8' })).toBe("a b|it's|$HOME \"x\"||");
  });
});

describe('stopChild', () => {
  const start = (code: string) => {
    const child = spawn(process.execPath, ['-e', `${code}; console.log('up')`], { stdio: ['ignore', 'pipe', 'ignore'] });
    return new Promise<ChildProcess>((resolve) => child.stdout.once('data', () => resolve(child)));
  };
  it('returns at once for one that a signal ended before, which has no exit code', async () => {
    const child = await start('setInterval(() => {}, 1000)');
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    expect([child.exitCode, child.signalCode]).toEqual([null, 'SIGKILL']);
    await stopChild(child);
  });
  it('waits for one that is asked, and makes one stop that does not listen', async () => {
    const good = await start('setInterval(() => {}, 1000)');
    await stopChild(good);
    expect(good.signalCode).toBe('SIGTERM');
    const deaf = await start('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    await stopChild(deaf, 'SIGTERM', 200);
    expect(deaf.signalCode).toBe('SIGKILL');
  });
  it('does not wait for ever for one that never goes, nor for one that never began', async () => {
    const ghost = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill: () => false }) as unknown as ChildProcess;
    await expect(stopChild(ghost, 'SIGTERM', 20)).rejects.toThrow('process 1 does not stop');
    await stopChild(Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null }) as unknown as ChildProcess);
  });
});
