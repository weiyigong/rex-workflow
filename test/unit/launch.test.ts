import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launcherArgv, runEnv } from '../../src/cli/launch.ts';

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake bin that prints its args (one per line) and exits with $FAKE_CODE, and a fake login shell. */
function fixture(): { bin: string; shell: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-launch-'));
  tmp.push(dir);
  const bin = path.join(dir, 'rex wf'); // a space in the path must survive too
  fs.writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do echo "arg:$a"; done\nexit "${FAKE_CODE:-0}"\n', { mode: 0o755 });
  const shell = path.join(dir, 'fakesh');
  fs.writeFileSync(shell, '#!/bin/sh\necho "login shell $1"\n', { mode: 0o755 });
  return { bin, shell };
}

function launch(args: string[], code: number) {
  const { bin, shell } = fixture();
  const [cmd, ...rest] = launcherArgv(bin, args);
  const r = spawnSync(cmd!, rest, { encoding: 'utf8', env: { ...process.env, SHELL: shell, FAKE_CODE: String(code) } });
  return { status: r.status, out: r.stdout };
}

describe('launcherArgv', () => {
  it('runs the command with its arguments verbatim and exits 0 on success (the pane closes)', () => {
    const r = launch(['run', 'solo', '--input=fix "it"; rm -rf $HOME `x`'], 0);
    expect(r.status).toBe(0);
    expect(r.out).toBe('arg:run\narg:solo\narg:--input=fix "it"; rm -rf $HOME `x`\n');
  });

  it('on failure reports the exit status and stays open as a login shell', () => {
    const r = launch(['run', 'solo'], 3);
    expect(r.out).toBe('arg:run\narg:solo\n\nrex-wf: run failed (exit 3). Close this pane when done.\nlogin shell -l\n');
  });
});

describe('runEnv', () => {
  it('passes rex-wf settings and the Rex server, never a node or run identity', () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { REX_WF_STATE_DIR: '/s', REX_SERVER: 'unix:/x', FAKE_AGENT_X: '1', REX_WF_NODE: 'n', REX_WF_RUN: 'r', HOME_X: 'no' });
      const env = runEnv();
      expect(env).toMatchObject({ REX_WF_STATE_DIR: '/s', REX_SERVER: 'unix:/x', FAKE_AGENT_X: '1' });
      expect(env).not.toHaveProperty('REX_WF_NODE');
      expect(env).not.toHaveProperty('REX_WF_RUN');
      expect(env).not.toHaveProperty('HOME_X');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  // Codex re-review [P2] follow-up: Lua starts Home on the configured node (`init-lua --node /b/node`),
  // but the editor's run pane ran bin/rex-wf on the first `node` on PATH (an older /a/node), and so
  // did the daemon that run started. The run pane must run on the node this process runs on.
  it('pins rex-wf to the node this process runs on (REX_WF_NODE_BIN), over an inherited one', () => {
    const saved = { ...process.env };
    try {
      delete process.env.REX_WF_NODE_BIN;
      expect(runEnv().REX_WF_NODE_BIN).toBe(process.execPath);
      process.env.REX_WF_NODE_BIN = '/a/node';
      expect(runEnv().REX_WF_NODE_BIN).toBe(process.execPath);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  it('keeps PATH, so the run pane resolves the same tools as the preview did (a Rex pane may start with a bare PATH)', () => {
    const saved = { ...process.env };
    try {
      process.env.PATH = '/opt/tools/bin:/usr/bin:/bin';
      expect(runEnv().PATH).toBe('/opt/tools/bin:/usr/bin:/bin');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
