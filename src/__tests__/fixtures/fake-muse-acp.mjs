#!/usr/bin/env node
// Stand-in for `muse acp`: speaks just enough ACP v1 over ndjson stdio for the
// Muse client tests. Behaviour is chosen by MUSE_FAKE_SCENARIO (forwarded to
// the child because every MUSE_* variable is on the client's env allowlist).
//   text          one text chunk, end_turn, usage
//   permission    asks session/request_permission (kind in MUSE_FAKE_TOOL_KIND)
//                 and reports the chosen option in the answer text
//   max-tokens    text chunk then stopReason max_tokens
//   hang          never answers session/prompt (abort test); writes pid to MUSE_FAKE_PID_FILE
//   auth-error    session/new fails with "Authentication required"
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = process.env.MUSE_FAKE_SCENARIO ?? 'text';
const logFile = process.env.MUSE_FAKE_LOG;
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const record = (entry) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
};
record({ argv: process.argv.slice(2), env: Object.keys(process.env) });
if (process.env.MUSE_FAKE_PID_FILE) writeFileSync(process.env.MUSE_FAKE_PID_FILE, String(process.pid));

const pending = new Map();
let nextId = 9000;

function chunk(sessionId, text) {
  send({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
    return;
  }
  record({ method: msg.method, params: msg.params });
  if (msg.id === undefined) return;
  switch (msg.method) {
    case 'initialize':
      send({ id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true, sse: false } },
        agentInfo: { name: 'muse', version: '0.0.0-test' },
        authMethods: [{ id: 'muse-login', name: 'muse-login' }],
      } });
      break;
    case 'session/new':
      if (scenario === 'auth-error') {
        send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
        break;
      }
      send({ id: msg.id, result: {
        sessionId: 'sess-1',
        modes: { currentModeId: 'promptUnmatched', availableModes: [] },
      } });
      break;
    case 'session/set_mode':
      send({ id: msg.id, result: {} });
      break;
    case 'session/prompt': {
      const sessionId = msg.params.sessionId;
      if (scenario === 'hang') return;
      if (scenario === 'permission') {
        const reqId = nextId++;
        pending.set(reqId, (answer) => {
          const outcome = answer.result?.outcome;
          chunk(sessionId, outcome?.outcome === 'selected' ? `selected:${outcome.optionId}` : `outcome:${outcome?.outcome}`);
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        });
        send({ id: reqId, method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 't1', title: 'tool', kind: process.env.MUSE_FAKE_TOOL_KIND ?? 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        } });
        return;
      }
      chunk(sessionId, 'OK');
      send({ id: msg.id, result: scenario === 'max-tokens'
        ? { stopReason: 'max_tokens' }
        : { stopReason: 'end_turn', usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 } } });
      break;
    }
    default:
      send({ id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
});
