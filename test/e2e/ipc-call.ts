/** Test helper: `node test/e2e/ipc-call.ts <method> '<json params>'` → prints the daemon's JSON reply. */
import { connectDaemon } from '../../src/engine/ipcClient.ts';

const [method, params] = process.argv.slice(2);
const c = await connectDaemon();
try {
  const r = await c.call(method as never, JSON.parse(params ?? '{}') as never);
  process.stdout.write(`${JSON.stringify(r)}\n`);
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  c.close();
}
