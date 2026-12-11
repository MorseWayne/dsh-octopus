// Controlled ACP 2.5.1 peer. No provider, network or user configuration.
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { createReadStream, writeFileSync, writeSync } from 'node:fs';
const [mode, pidFile] = process.argv.slice(2);
const thread = 'ses_test';
const model = 'opencode/big-pickle';
const configOptions = [{ id: 'model', type: 'select', currentValue: model, options: [
  { value: model, name: 'OpenCode / Big Pickle' }, { value: 'paid/example', name: 'Other' },
] }];
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const update = (sessionUpdate, text, messageId, sessionId = thread) => send({ method: 'session/update',
  params: { sessionId, update: { sessionUpdate, messageId, content: { type: 'text', text } } } });
let selected = false;
let waitingPrompt;
for await (const line of createInterface({ input: createReadStream('', { fd: 0 }) })) {
  const { id, method, params } = JSON.parse(line);
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: 1, agentInfo: { version: '2.5.1' },
      agentCapabilities: { loadSession: mode !== 'resume', sessionCapabilities: { resume: {} } } };
  } else if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    if (params.cwd !== '/workspace' || params.mcpServers.length || (method !== 'session/new' && params.sessionId !== thread)) process.exit(12);
    update('agent_message_chunk', 'replay');
    result = { ...(method === 'session/new' && { sessionId: thread }), configOptions };
  } else if (method === 'session/set_config_option') {
    if (params.sessionId !== thread || params.value !== model || params.configId !== 'model') process.exit(13);
    selected = true;
    result = { configOptions: configOptions.map(o => ({ ...o, currentValue: mode === 'mismatch' ? 'wrong' : model })) };
  } else if (method === 'session/prompt') {
    if (!selected || params.sessionId !== thread || params.prompt[0].type !== 'text') process.exit(14);
    if (mode === 'ack-cancel') { waitingPrompt = id; update('agent_thought_chunk', 'busy'); continue; }
    if (mode === 'hang') {
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      writeFileSync(pidFile, JSON.stringify([process.pid, child.pid]));
      update('agent_thought_chunk', 'busy');
      continue;
    }
    update('agent_message_chunk', 'draft', '1');
    update('agent_thought_chunk', 'thought');
    update('tool_call', 'args');
    update('tool_call_update', 'tool output');
    if (mode !== 'empty') {
      update('agent_message_chunk', 'old draft', '2');
      update('agent_message_chunk', 'fi', '3');
      update('agent_message_chunk', 'foreign', '4', 'ses_other');
      update('agent_message_chunk', 'nal', '3');
      send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk', messageId: 'child',
        _meta: { 'opencode/child-session': { id: 'subtask' } }, content: { type: 'text', text: 'child report' } } } });
    }
    result = { stopReason: 'end_turn', usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 3, totalTokens: 13, thoughtTokens: -1, extra: 'not a counter' } };
  } else if (method === 'session/cancel') {
    if (mode === 'ack-cancel' && waitingPrompt !== undefined && params.sessionId === thread) {
      writeFileSync(pidFile, 'cancel-received');
      send({ id: waitingPrompt, result: { stopReason: 'cancelled' } });
    }
    continue;
  }
  else process.exit(15);
  send({ id, result });
  if (method === 'session/prompt') update('agent_message_chunk', 'late', '5');
}
