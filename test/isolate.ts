/**
 * Before each test file: what the calling shell has set for a repository or a rex-wf of its own does not reach the tests.
 * They make repositories and commit in them, and with a GIT_DIR or GIT_INDEX_FILE that would be done in that of the caller.
 */
import { withoutGit } from '../src/version.ts';

const kept = withoutGit();
for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
delete process.env.REX_WF_BIN; // binPath() then is the launcher of this checkout
