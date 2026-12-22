#!/usr/bin/env node
// Fake interactive agent for end-to-end tests (REX_WF_FAKE_AGENT). Behaves like a TUI agent:
// reports OSC 7501 status, reads the pointed-to prompt, writes output.md, calls `rex-wf done`,
// then stays alive waiting for the next pointer on stdin (same-pane reuse / nudges).
//
// Behaviour per node via env FAKE_PLAN (JSON): { "<node>": { "verdict": "x", "delay": 1.5, "hang": true, "blocked": "reason",
//   "error": "msg", "exit": true, "data": {"k":"v"}, "files": {"name":"content"}, "edit": "path" | [..],
//   "output": "custom output.md including handoff", "session_id": "id-reported-at-done" } }, keyed by node id
//   (optionally "<node>@<iter>"). A per-ticket log is appended to $FAKE_LOG.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const osc = (fields) => process.stdout.write(`\x1b]7501;${fields}\x07`);
const b64 = (s) => Buffer.from(s).toString('base64');
const plan = JSON.parse(process.env.FAKE_PLAN || '{}');
const log = (o) => process.env.FAKE_LOG && fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\n');
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

// Like a real provider, the agent has one session id for its lifetime (FAKE_SESSION_ID when the
// engine pre-assigned one, as for claude --session-id; otherwise per process).
const SESSION = process.env.FAKE_SESSION_ID || `fake-${process.pid}`;

async function handle(line) {
  if (!line.trim()) return; // started without a task (an attached pane waiting for work)
  const m = /\[rex-wf ([^\]]+)\] Read (\S+prompt\.md)/.exec(line);
  if (!m) {
    log({ ev: 'input', line });
    osc(`state=working:app=fake:msg=${b64(`input: ${line.slice(0, 40)}`)}`);
    return;
  }
  const [, ticket, promptFile] = m;
  const [, node, iter] = ticket.split(':');
  const p = plan[`${node}@${iter}`] ?? plan[node] ?? {};
  osc(`state=working:app=fake:msg=${b64(`working on ${ticket}`)}`);
  const prompt = fs.readFileSync(promptFile, 'utf8');
  log({ ev: 'prompt', ticket, bytes: prompt.length, cwd: process.cwd() });
  if (p.delay) await sleep(p.delay);
  if (p.hang) {
    if (p.blocked) osc(`state=blocked:app=fake:kind=permission:msg=${b64(p.blocked)}`);
    else osc('state=working:app=fake');
    log({ ev: 'hang', ticket });
    return;
  }
  if (p.exit) {
    log({ ev: 'exit', ticket });
    process.exit(0);
  }
  const dir = path.dirname(promptFile);
  for (const f of [].concat(p.edit ?? [])) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true });
    fs.appendFileSync(path.join(process.cwd(), f), `edit by ${ticket}\n`);
  }
  for (const [f, c] of Object.entries(p.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  const args = ['done', ticket];
  let stdin = '';
  if (p.error) args.push('--error', p.error);
  else {
    const output = p.output ?? `# ${ticket}\n\nDid the thing.\n\n## Handoff\n\n${ticket} handoff text.\n`;
    // Told to hand its output over (an attached agent), it writes nothing into the run folder itself.
    if (prompt.includes("--output-stdin <<'REX_WF_OUTPUT'")) {
      args.push('--output-stdin');
      stdin = output;
    } else fs.writeFileSync(path.join(dir, 'output.md'), output);
    for (const v of [].concat(p.verdict ?? [])) args.push('--verdict', v);
    for (const [k, v] of Object.entries(p.data ?? {})) args.push('--data', `${k}=${v}`);
    args.push('--summary', `fake ${ticket}`);
  }
  try {
    // "session_id" simulates the provider session changing under the pane (e.g. /clear).
    const sid = p.session_id || SESSION;
    const env = { ...process.env, CLAUDE_CODE_SESSION_ID: sid, ANTIGRAVITY_CONVERSATION_ID: sid, CODEX_THREAD_ID: sid };
    const out = execFileSync(process.env.REX_WF_BIN, args, { encoding: 'utf8', stdio: 'pipe', input: stdin, env });
    log({ ev: 'done', ticket, out: out.trim() });
  } catch (e) {
    log({ ev: 'done_failed', ticket, err: String(e.stderr || e.message) });
  }
  osc(`state=done:app=fake:msg=${b64(`finished ${ticket}`)}`);
}

osc('state=idle:app=fake');
const first = process.argv[2] ?? '';
let chain = handle(first);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  chain = chain.then(() => handle(line));
});
setInterval(() => {}, 1 << 30);
