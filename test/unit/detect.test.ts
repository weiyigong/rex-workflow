import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { availableProviders, detectProviders, noProviderReason, providerOverride, providerOverrideWarning } from '../../src/engine/providers/detect.ts';

let tmp = '';
let binA = '';
let binB = '';

function touch(file: string, mode: number): void {
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, mode);
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-detect-'));
  binA = path.join(tmp, 'a');
  binB = path.join(tmp, 'b');
  fs.mkdirSync(binA);
  fs.mkdirSync(binB);
  touch(path.join(binA, 'codex'), 0o755);
  touch(path.join(binA, 'claude'), 0o644); // not executable
  touch(path.join(binB, 'agy'), 0o755);
  fs.mkdirSync(path.join(binB, 'claude')); // a directory is not a binary
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('detectProviders', () => {
  it('scans PATH for executable files, in PROVIDERS order', () => {
    const probes = detectProviders({ PATH: [binA, binB].join(path.delimiter) });
    expect(probes).toEqual([
      { provider: 'claude', installed: false, path: null },
      { provider: 'agy', installed: true, path: path.join(binB, 'agy') },
      { provider: 'codex', installed: true, path: path.join(binA, 'codex') },
    ]);
    expect(availableProviders({ PATH: [binA, binB].join(path.delimiter) })).toEqual(['agy', 'codex']);
  });

  it('takes the first PATH hit and ignores empty and relative entries', () => {
    touch(path.join(binB, 'codex'), 0o755);
    try {
      const probes = detectProviders({ PATH: ['', 'relative/dir', binB, binA].join(path.delimiter) });
      expect(probes.find((p) => p.provider === 'codex')!.path).toBe(path.join(binB, 'codex'));
    } finally {
      fs.rmSync(path.join(binB, 'codex'));
    }
    expect(availableProviders({ PATH: '' })).toEqual([]);
    expect(availableProviders({})).toEqual([]);
  });

  it('REX_WF_PROVIDERS decides alone (paths null)', () => {
    const env = { PATH: [binA, binB].join(path.delimiter), REX_WF_PROVIDERS: 'codex, claude' };
    expect(detectProviders(env)).toEqual([
      { provider: 'claude', installed: true, path: null },
      { provider: 'agy', installed: false, path: null },
      { provider: 'codex', installed: true, path: null },
    ]);
    expect(availableProviders(env)).toEqual(['claude', 'codex']);
    expect(availableProviders({ PATH: binA, REX_WF_PROVIDERS: 'none' })).toEqual([]);
    expect(availableProviders({ REX_WF_PROVIDERS: 'codex', REX_WF_FAKE_AGENT: '/x/fake.mjs' })).toEqual(['codex']);
  });

  it('REX_WF_PROVIDERS: case-insensitive, comma or space separated; unknown names are reported, not silently dropped', () => {
    expect(availableProviders({ REX_WF_PROVIDERS: 'Codex' })).toEqual(['codex']);
    expect(availableProviders({ REX_WF_PROVIDERS: 'codex agy' })).toEqual(['agy', 'codex']);
    expect(availableProviders({ REX_WF_PROVIDERS: ' CLAUDE,\tcodex ' })).toEqual(['claude', 'codex']);
    expect(providerOverride({})).toBeNull();
    expect(providerOverride({ REX_WF_PROVIDERS: '  ' })).toBeNull();
    const bogus = providerOverride({ REX_WF_PROVIDERS: 'codex, bogus None' });
    expect(bogus).toEqual({ raw: 'codex, bogus None', providers: ['codex'], unknown: ['bogus'] });
    expect(providerOverrideWarning(bogus)).toBe('REX_WF_PROVIDERS="codex, bogus None": ignoring "bogus" (known: claude, agy, codex, or none)');
    expect(providerOverrideWarning(providerOverride({ REX_WF_PROVIDERS: 'none' }))).toBeNull();
    expect(noProviderReason(providerOverride({ REX_WF_PROVIDERS: 'bogus' }))).toBe('REX_WF_PROVIDERS="bogus" names no known agent CLI (claude, agy, codex)');
    expect(noProviderReason(null)).toBe('no agent CLI found on PATH: claude, agy, codex');
  });

  it('REX_WF_FAKE_AGENT alone makes every provider installed', () => {
    expect(availableProviders({ PATH: '', REX_WF_FAKE_AGENT: '/x/fake.mjs' })).toEqual(['claude', 'agy', 'codex']);
    expect(detectProviders({ PATH: binA, REX_WF_FAKE_AGENT: '/x/fake.mjs' }).find((p) => p.provider === 'codex')!.path).toBe(path.join(binA, 'codex'));
  });
});
