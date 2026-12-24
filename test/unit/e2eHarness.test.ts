import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { recorded } from '../e2e/harness.ts';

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
