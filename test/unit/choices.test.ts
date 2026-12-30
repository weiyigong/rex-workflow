import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { choiceArgs, choiceFor, choicesFile, expandLastArgs, lastChoice, readChoices, rememberChoice } from '../../src/cli/choices.ts';
import { parseLaunchArgs, resolveSource } from '../../src/cli/preview.ts';

let tmp = '';
let repo = '';
const savedState = process.env.REX_WF_STATE_DIR;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-choices-'));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, '.rex-wf', 'workflows'), { recursive: true });
});

afterEach(() => fs.rmSync(path.join(tmp, 'state'), { recursive: true, force: true }));

afterAll(() => {
  if (savedState === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = savedState;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('choices.json', () => {
  it('remembers the last choice per repo (template options, params; never providers)', () => {
    const c = choiceFor(repo, { kind: 'template', name: 'pair', opts: { coders: ['codex'], roles: { reviewer: 'claude' }, providers: ['codex'] } }, { test_cmd: 'make test' });
    expect(c).toEqual({ source: 'template:pair', coders: ['codex'], roles: { reviewer: 'claude' }, params: { test_cmd: 'make test' } });
    rememberChoice(repo, c, '2026-12-20T10:00:00.000Z');
    rememberChoice('/other/repo', { source: 'template:solo' }, '2026-12-20T10:01:00.000Z');
    expect(lastChoice(repo)).toEqual({ ...c, at: '2026-12-20T10:00:00.000Z' });
    expect(Object.keys(readChoices()).sort()).toEqual(['/other/repo', repo].sort());
    rememberChoice(repo, { source: 'template:solo' }, '2026-12-20T11:00:00.000Z');
    expect(lastChoice(repo)).toEqual({ source: 'template:solo', at: '2026-12-20T11:00:00.000Z' });
  });

  it('never stores block ids', () => {
    rememberChoice(repo, { source: 'template:discuss', attach: true, bindings: { agent_a: 'blk-secret' } } as never);
    const text = fs.readFileSync(choicesFile(), 'utf8');
    expect(text).not.toMatch(/blk-secret|bindings/);
    expect(lastChoice(repo)).toMatchObject({ source: 'template:discuss', attach: true });
  });

  it('names saved workflows by name, other files by path', () => {
    const saved = path.join(repo, '.rex-wf', 'workflows', 'mine.json');
    expect(choiceFor(repo, { kind: 'file', path: saved }).source).toBe('workflow:mine');
    expect(choiceFor(repo, { kind: 'file', path: '/elsewhere/wf.json' }, {}, 'tabs')).toEqual({ source: 'workflow:/elsewhere/wf.json', layout: 'tabs' });
  });

  it('an unreadable or odd file remembers nothing', () => {
    fs.mkdirSync(path.dirname(choicesFile()), { recursive: true });
    fs.writeFileSync(choicesFile(), '{broken');
    expect(readChoices()).toEqual({});
    fs.writeFileSync(choicesFile(), JSON.stringify({ [repo]: { nope: 1 }, x: 'y' }));
    expect(lastChoice(repo)).toBeNull();
    rememberChoice(repo, { source: 'template:solo' });
    expect(lastChoice(repo)!.source).toBe('template:solo');
  });
});

describe('--last', () => {
  it('expands to the remembered flags; later flags win', () => {
    expect(expandLastArgs(repo, ['solo', '--json'])).toEqual(['solo', '--json']);
    expect(() => expandLastArgs(repo, ['--last'])).toThrow(/no remembered choice/);
    rememberChoice(repo, { source: 'template:race', coders: ['codex', 'codex'], plan: true, params: { test_cmd: 'a' } });
    const args = expandLastArgs(repo, ['--last', '--json', '--param', 'test_cmd=b']);
    const a = parseLaunchArgs(args);
    expect(a).toMatchObject({ spec: 'template:race', opts: { coders: ['codex', 'codex'], plan: true }, params: { test_cmd: 'b' }, json: true, last: false });
    expect(() => expandLastArgs(repo, ['solo', '--last'])).toThrow(expect.objectContaining({ code: 2 }));
  });

  it('keeps the model, effort and profile of each role, but not for another agent', () => {
    const opts = { coders: ['agy', 'codex'], models: { agent_a: 'neon', agent_b: 'gpt-6' }, efforts: { agent_a: 'high' }, profiles: { agent_b: 'deep' } };
    rememberChoice(repo, choiceFor(repo, { kind: 'template', name: 'discuss', opts }));
    expect(lastChoice(repo)).toMatchObject({ source: 'template:discuss', ...opts });
    const last = (...args: string[]) => parseLaunchArgs(expandLastArgs(repo, ['--last', ...args])).opts;
    expect(last()).toEqual(opts);
    expect(last('--model', 'agent_a=other').models).toEqual({ agent_a: 'other', agent_b: 'gpt-6' });
    expect(last('--role', 'agent_b=claude')).toEqual({ coders: ['agy', 'codex'], roles: { agent_b: 'claude' }, models: { agent_a: 'neon' }, efforts: { agent_a: 'high' } });
    expect(last('--coders', 'claude')).toEqual({ coders: ['claude'] });
    // None set: nothing is written of them.
    expect(choiceFor(repo, { kind: 'template', name: 'solo', opts: { models: {} } })).toEqual({ source: 'template:solo' });
  });

  it('keeps them for each role whose agent stays the same, however that is said', () => {
    const last = (...args: string[]) => parseLaunchArgs(expandLastArgs(repo, ['--last', ...args])).opts;
    const saved = process.env.REX_WF_PROVIDERS;
    process.env.REX_WF_PROVIDERS = 'claude,agy,codex';
    try {
      const opts = { coders: ['claude', 'codex'], models: { coder_1: 'opus', coder_2: 'gpt-6', reviewer: 'sonnet' }, efforts: { coder_1: 'max' }, profiles: { coder_2: 'deep' } };
      rememberChoice(repo, choiceFor(repo, { kind: 'template', name: 'team', opts }));
      expect(last('--coders', 'claude,codex')).toEqual(opts);
      expect(last('--role', 'reviewer=claude')).toEqual({ ...opts, roles: { reviewer: 'claude' } }); // it was that already
      expect(last('--coders', 'claude,agy')).toEqual({ coders: ['claude', 'agy'], models: { coder_1: 'opus', reviewer: 'sonnet' }, efforts: { coder_1: 'max' } });
      expect(last('--coders', 'claude,agy', '--role', 'reviewer=codex')).toEqual({ coders: ['claude', 'agy'], roles: { reviewer: 'codex' }, models: { coder_1: 'opus' }, efforts: { coder_1: 'max' } });
      expect(last('--coders', 'claude').models).toEqual({ coder_1: 'opus', reviewer: 'sonnet' }); // there is no coder_2
      rememberChoice(repo, choiceFor(repo, { kind: 'template', name: 'discuss', opts: { roles: { agent_b: 'mine' }, models: { agent_a: 'opus', agent_b: 'x' } } }));
      expect(last('--role', 'agent_b=mine').models).toEqual({ agent_a: 'opus', agent_b: 'x' });
      expect(last('--role', 'agent_b=other').models).toEqual({ agent_a: 'opus' });
      // A new value takes the place of the remembered one; two new ones do not go together.
      expect(last('--model', 'agent_b=y').models).toEqual({ agent_a: 'opus', agent_b: 'y' });
      expect(() => last('--model', 'agent_b=y', '--model', 'agent_b=z')).toThrow('--model agent_b is given twice');
    } finally {
      if (saved === undefined) delete process.env.REX_WF_PROVIDERS;
      else process.env.REX_WF_PROVIDERS = saved;
    }
  });

  it('a remembered saved workflow resolves again', () => {
    const saved = path.join(repo, '.rex-wf', 'workflows', 'mine.json');
    fs.writeFileSync(saved, '{}');
    rememberChoice(repo, choiceFor(repo, { kind: 'file', path: saved }, { test_cmd: 'x' }));
    const a = parseLaunchArgs(choiceArgs(lastChoice(repo)!));
    expect(a.spec).toBe('workflow:mine');
    expect(a.params).toEqual({ test_cmd: 'x' });
    expect(resolveSource(repo, a.spec!, a.opts)).toEqual({ kind: 'file', path: saved });
  });
});
