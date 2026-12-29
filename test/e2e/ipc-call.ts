/** Test helper: `node test/e2e/ipc-call.ts <method> '<json params>'` → prints the daemon's JSON reply. */
import { connectDaemon } from '../../src/engine/ipcClient.ts';
import { targetOf } from '../../src/schema/ipc.ts';

const [method, params] = process.argv.slice(2);
const c = await connectDaemon();
try {
  let p = JSON.parse(params ?? '{}');
  // A decision has to say which run it is for. A test that does not means the one that has the id now, as somebody would who looks at it.
  if (method === 'gate_decide' && !p.expected_started_at) p = { ...targetOf((await c.call('status', { run_id: p.run_id })).runs[0]!), ...p };
  const r = await c.call(method as never, p as never);
  process.stdout.write(`${JSON.stringify(r)}\n`);
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  c.close();
}
