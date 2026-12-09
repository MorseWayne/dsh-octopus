#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createReadStream, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const legacy = basename(process.argv[1]) === 'cli-only.mjs';
const account = legacy ? 'host-cli' : basename(process.env.HOME);
assert.ok(legacy || ['acct-a', 'acct-b'].includes(account));
if (legacy && process.argv.includes('models')) {
  writeSync(1, 'gemini-pro\tGemini Pro\n');
  process.exit(0);
}
if (process.argv.includes('--version')) {
  writeSync(1, 'agy 1.5.26\n');
  process.exit(0);
}
if (process.argv.includes('/usage')) {
  const groups = ['Gemini Models', 'Claude Models'].map((name, i) => ({
    name, buckets: ['5h', 'weekly'].map((window, j) => ({ window, remaining_fraction:
      i === j && (account === 'acct-a') === (i === 0) ? 0 : 1 })),
  }));
  writeSync(1, JSON.stringify({ event: 'command_result', command: { name: 'usage', data: { groups } } }) + '\n');
  process.exit(0);
}
assert.ok(process.argv.includes('acp'));
const strict = process.argv.includes('--settings');
let sid;
let servers;
const selector = (id, value, options) => ({ id, category: id, type: 'select', currentValue: value,
  options: options.map(v => ({ name: v, value: v })) });
const selectors = [selector('model', 'gemini-pro', ['gemini-pro', 'claude-opus']),
  selector('mode', strict ? 'plan' : 'default', ['default', 'plan']), selector('thought_level', 'high', ['high'])];
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let pending;
function checkNext() {
  const probe = pending.checks.shift();
  if (probe) {
    const [name, kind, path] = probe;
    send({ method: 'session/request_permission', id: 'check-' + pending.outcomes.length, params: { sessionId: sid,
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'probe', name, kind, rawInput: { AbsolutePath: path } },
      options: [{ kind: 'allow_once', optionId: 'yes', name: 'Allow' }] } });
  } else {
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: pending.outcomes.join(',') } } } });
    send({ id: pending.id, result: { stopReason: 'end_turn' } });
    pending = undefined;
  }
}
for await (const line of createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) })) {
  const { id, method, params, result } = JSON.parse(line);
  if (pending && !method) {
    pending.outcomes.push(result.outcome.optionId === 'yes' ? 'allowed' : 'denied');
    checkNext();
    continue;
  }
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new' || method === 'session/load') {
    servers = params.mcpServers;
    sid = params.sessionId ?? account + '-' + randomUUID();
    assert.ok(sid.startsWith(account + '-'));
    send({ id, result: { sessionId: sid, configOptions: selectors } });
  } else if (method === 'session/set_config_option') {
    selectors.find(s => s.id === params.configId).currentValue = params.value;
    send({ id, result: { configOptions: selectors } });
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sid);
    if (params.prompt[0].text === 'check read permissions') {
      const file = join(process.cwd(), 'sample');
      pending = { id, outcomes: [], checks: [
        ['view_file', 'read', file], ['view_file', 'read', join(process.cwd(), '..', 'outside')],
        ['view_file', 'read', join(process.cwd(), 'escape')], ['run_command', 'execute', file], ['write_file', 'edit', file],
      ] };
      checkNext();
      continue;
    }
    if (params.prompt[0].text === 'rate limit this account') {
      send({ id, error: { code: -32603, message: 'HTTP 429 quota exhausted' } });
      continue;
    }
    if (params.prompt[0].text === 'report bridge') {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(servers.map(server => server.name)) } } } });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (params.prompt[0].text.includes('hold until cancelled')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'waiting' } } } });
      continue;
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: [account, selectors[0].currentValue, strict ? 'child' : 'primary'].join('/') } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 } } });
  } else if (method === 'session/close') send({ id, result: {} });
  else send({ id, error: { code: -32601, message: 'Unsupported mock method ' + method } });
}
