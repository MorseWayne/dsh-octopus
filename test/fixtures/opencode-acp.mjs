// Controlled ACP 2.5.1 peer. No provider, network or user configuration.
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, createReadStream, writeFileSync, writeSync } from 'node:fs';
const [mode, pidFile, trace] = process.argv.slice(2);
const canary = 'sk-synthetic-PRIVATE-REPLAY';
const error = status => ({ code: -32603, message: canary, data: { status, body: canary } });
const thread = 'ses_test';
const dynamic = mode.startsWith('catalog-');
const effortModes = new Set([
  'catalog-effort-ok',
  'catalog-effort-default',
  'catalog-effort-no-model',
  'catalog-effort-missing',
  'catalog-effort-unlisted',
  'catalog-effort-duplicate',
  'catalog-effort-disabled',
  'catalog-effort-drift',
]);
const model = dynamic ? 'opencode/new-3.5' : 'opencode/big-pickle';
const effortOptions = [
  { value: 'low', name: 'Low' },
  { value: 'high', name: 'High' },
  { value: 'default', name: 'Default' },
];
const configOptions = [{ id: 'model', type: 'select', currentValue: 'opencode/big-pickle', options: [
  { value: 'opencode/big-pickle', name: 'OpenCode / Big Pickle' }, { value: 'paid/example', name: 'Other' },
  ...(dynamic ? [{ value: 'opencode/deepseek-v4.1-flash-free' }, { value: 'opencode/expensive-free', price: 'free' },
    { value: 'opencode/unpriced-free', cost: '0' }, { value: 'opencode/../escape' }, { value: 'opencode/' + canary }] : []),
  ...(effortModes.has(mode) ? [{ value: 'opencode/zen-only' }] : []),
  ...(dynamic && mode !== 'catalog-removed' ? [{ value: model, name: canary }] : []),
  ...(mode === 'catalog-duplicate' ? [{ value: model }] : []),
] }];
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const update = (sessionUpdate, text, messageId, sessionId = thread) => send({ method: 'session/update',
  params: { sessionId, update: { sessionUpdate, messageId, content: { type: 'text', text } } } });
let selected = false;
let selectedModel = model;
let selectedEffort = false;
let waitingPrompt;
for await (const line of createInterface({ input: createReadStream('', { fd: 0 }) })) {
  const { id, method, params } = JSON.parse(line);
  if (method === undefined && mode === 'permission') continue;
  if (trace) appendFileSync(trace, method + '\n');
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: 1, agentInfo: { version: mode === 'wrong-version' ? '2.5.2' : '2.5.1' },
      agentCapabilities: { loadSession: !['resume', 'no-resume'].includes(mode),
        promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, resume: mode === 'no-resume' ? false : {} } } };
  } else if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    if (params.cwd !== '/workspace' || params.mcpServers.length || (method !== 'session/new' && params.sessionId !== thread)) process.exit(12);
    if (mode === 'missing') { send({ id, error: { code: -32602, message: canary, data: { sessionId: thread } } }); continue; }
    update('agent_message_chunk', canary, 'historical');
    result = { ...(method === 'session/new' && { sessionId: thread }), configOptions,
      ...(mode === 'other-session' && { sessionId: 'ses_other' }),
      ...(mode === 'other-directory' && { cwd: '/wrong/' + canary }) };
  } else if (method === 'session/set_config_option') {
    if (params.sessionId !== thread) process.exit(13);
    if (params.configId === 'model') {
      const validModel = effortModes.has(mode) ? (params.value === model || params.value === 'opencode/zen-only') : params.value === model;
      if (!validModel) process.exit(13);
      selected = true;
      selectedModel = params.value;
      if (dynamic && trace) appendFileSync(trace, params.value + '\n');
      if (mode === 'catalog-drift') send({ method: 'session/update', params: { sessionId: thread,
        update: { sessionUpdate: 'config_option_update', configOptions } } });
      const base = configOptions.map(o => ({ ...o, currentValue: mode.endsWith('mismatch') ? 'wrong' : selectedModel }));
      if (effortModes.has(mode) && mode !== 'catalog-effort-missing') {
        base.push({
          id: 'effort',
          type: 'select',
          currentValue: 'default',
          options: mode === 'catalog-effort-unlisted' ? effortOptions.filter(o => o.value !== 'high')
            : mode === 'catalog-effort-duplicate' ? [...effortOptions, { value: 'high' }]
            : mode === 'catalog-effort-disabled' ? effortOptions.map(o => ({ ...o, disabled: o.value === 'high' }))
            : effortOptions,
        });
      }
      result = { configOptions: base };
      if (mode === 'catalog-ambiguous') result.configOptions.push(...configOptions);
    } else if (params.configId === 'effort' && effortModes.has(mode)) {
      selectedEffort = true;
      if (trace) appendFileSync(trace, 'effort:' + params.value + '\n');
      const confirmedEffort = mode === 'catalog-effort-default' ? 'default' : params.value;
      const modelRow = configOptions.map(o => ({ ...o, currentValue: mode === 'catalog-effort-no-model' ? 'wrong' : selectedModel }));
      const effortRow = { id: 'effort', type: 'select', currentValue: confirmedEffort, options: effortOptions };
      result = {
        configOptions: mode === 'catalog-effort-no-model' ? [effortRow] : [...modelRow, effortRow],
      };
      if (mode === 'catalog-effort-drift') {
        send({ method: 'session/update', params: { sessionId: thread, update: {
          sessionUpdate: 'config_option_update',
          configOptions: [...configOptions.map(o => ({ ...o, currentValue: selectedModel })), { ...effortRow, currentValue: 'default' }],
        } } });
      }
    } else {
      process.exit(13);
    }
  } else if (method === 'session/prompt') {
    if (!selected || (effortModes.has(mode) && !selectedEffort) || params.sessionId !== thread || params.prompt[0].type !== 'text') process.exit(14);
    if (mode === 'replay' || mode === 'only-replay') {
      update('agent_message_chunk', canary, 'historical');
      if (mode === 'replay') {
        update('agent_message_chunk', 'current ', 'new');
        update('agent_message_chunk', canary, 'historical');
        update('agent_message_chunk', 'answer', 'new');
      }
      update('agent_message_chunk', canary, 'historical');
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (mode === 'auth-required' || mode === 'auth-forbidden') {
      send({ id, error: { code: -32000, message: canary, data: mode === 'auth-required' ? {} : { status: 403 } } });
      continue;
    }
    if (mode.startsWith('http-')) {
      update('agent_message_chunk', canary, 'partial');
      send({ id, error: error(Number(mode.slice(5))) });
      continue;
    }
    if (mode === 'permission') {
      send({ method: 'session/request_permission', id: 94, params: { sessionId: thread, options: [], toolCall: { title: canary } } });
      continue;
    }
    if (mode === 'disconnect') {
      update('agent_message_chunk', canary, 'draft');
      writeSync(2, canary);
      // Close only the ACP output. The host must not wait for a process exit.
      closeSync(1);
      continue;
    }
    if (mode === 'malformed') { writeSync(1, canary + '\n'); continue; }
    if (mode === 'peer-cancel' || mode === 'bad-stop' || mode === 'wrong-final') {
      update('agent_message_chunk', canary, 'partial');
      send({ id, result: mode === 'wrong-final' ? { sessionId: 'ses_other', stopReason: 'end_turn' }
        : { stopReason: mode === 'peer-cancel' ? 'cancelled' : canary } });
      continue;
    }
    if (mode === 'ack-cancel' || mode.startsWith('late-')) { waitingPrompt = id; update('agent_thought_chunk', 'busy'); continue; }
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
    if (mode.startsWith('late-') && waitingPrompt !== undefined) {
      update('agent_message_chunk', canary, 'late');
      send(mode === 'late-success' ? { id: waitingPrompt, result: { stopReason: 'end_turn' } } : { id: waitingPrompt, error: error(429) });
    }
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
