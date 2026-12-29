import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/isolate.ts'],
    testTimeout: 30_000,
    pool: 'forks',
    // A test that sets no state dir of its own must not see the user's (preferences, runs, choices).
    env: { REX_WF_STATE_DIR: path.join(os.tmpdir(), `rexwf-test-state-${process.pid}`) },
  },
});
