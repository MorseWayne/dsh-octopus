import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { evaluateAgyPermissionRequest, runAgyAcpTurn } from '../src/adapter/dsh/local-agent-acp.ts';
import type { AgyAcpTurnRequest } from '../src/adapter/dsh/local-agent-acp.ts';
import type { LocalAgentStreamEvent } from '../src/adapter/dsh/local-agent-executor.ts';

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const options = ['allow_always', 'allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind + '-id' }));
const selected = (kind: string) => ({ outcome: { outcome: 'selected', optionId: kind + '-id' } });
const cancelled = { outcome: { outcome: 'cancelled' } };

test('unattended permission decisions respect native tool kinds and both MCP paths', t => {
  const policy = { cwd: directory(t), allowWrite: false, bridgeServerName: 'my-bridge' };
  const decide = (call: object, choices = options) => evaluateAgyPermissionRequest({ toolCall: call, options: choices }, policy);
  for (const name of ['write_file', 'edit_file', 'apply_patch']) assert.deepEqual(decide({ name, kind: 'read' }), selected('reject_once'));
  for (const kind of ['edit', 'delete', 'move']) assert.deepEqual(decide({ kind, name: 'call_mcp_tool' }), selected('reject_once'));
  for (const toolCallId of ['interaction_42', 'ask_user', 'ask_question_1']) assert.deepEqual(decide({ toolCallId }), cancelled);
  for (const name of ['mcp_my-bridge_lookup', 'mcp_calendar_list', 'list_resources', 'read_resource', 'read_file', 'view_file']) {
    assert.deepEqual(decide({ name }), selected('allow_once'));
  }
  for (const ServerName of ['my-bridge', 'user-calendar']) {
    assert.deepEqual(decide({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName, ToolName: 'mnemon_recall' } }), selected('allow_once'));
  }
  assert.deepEqual(
    decide({ name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'my-bridge', ToolName: 'mnemon_remember' } }),
    selected('reject_once'),
  );
  assert.deepEqual(
    decide({ name: 'read_file', kind: 'read', rawInput: { Path: '/etc/shadow' } }),
    selected('reject_once'),
  );
  assert.deepEqual(
    decide({ name: 'read_file', kind: 'read', rawInput: { Path: '/home/user/.gemini/antigravity-cli/mcp/my-bridge/mnemon_recall.json' } }),
    selected('allow_once'),
  );
  assert.deepEqual(decide({ kind: 'search' }, options.slice(0, 1)), selected('allow_always'));
  assert.deepEqual(decide({ kind: 'unknown' }, options.slice(0, 1)), cancelled);
  if (process.platform === 'win32') {
    assert.deepEqual(decide({ kind: 'execute', rawInput: { command: 'pwd' } }), selected('reject_once'));
    return;
  }
  writeFileSync(join(policy.cwd, 'notes'), 'hello world');
  for (const command of ['ls -lah', 'cat notes', 'head -n 3 notes', 'grep -n "hello world" notes', 'find . -name test']) {
    assert.deepEqual(decide({ kind: 'execute', rawInput: { command } }), selected('allow_once'), command);
  }
  for (const CommandLine of ['rm a', 'git commit', 'echo x > a', 'git diff --output=out', 'tee x', 'find . -exec ls',
    'find . -delete', 'rg --pre=program foo', 'ls $(pwd)', 'npm test', 'git status && touch x', 'curl -X POST url',
    'git status', 'git diff --stat', 'git log -1']) {
    assert.deepEqual(decide({ name: 'run_command', rawInput: { CommandLine } }), selected('reject_once'), CommandLine);
  }
});

test('workspace writes check all targets including missing leaves and symlink ancestors', t => {
  const root = directory(t);
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  symlinkSync(root, join(cwd, 'escape'), 'dir');
  symlinkSync(join(root, 'missing'), join(cwd, 'dangling'));
  const decide = (call: object) => evaluateAgyPermissionRequest({ toolCall: call, options }, { cwd, allowWrite: true });
  assert.deepEqual(decide({ kind: 'edit', rawInput: { TargetFile: 'src/new' } }), selected('allow_once'));
  for (const path of ['../outside', root, 'escape/file', 'dangling', '.git/hooks/pre-commit', '.git/config']) {
    assert.deepEqual(decide({ kind: 'move', rawInput: { SourcePath: 'src/a' }, locations: [{ path }] }), selected('reject_once'), path);
  }
  for (const command of ['mkdir new', 'touch new']) {
    assert.deepEqual(decide({ kind: 'execute', rawInput: { command } }), selected(process.platform === 'win32' ? 'reject_once' : 'allow_once'), command);
  }
  for (const command of ['npm test', 'npm run build', 'git push origin main', 'sudo touch x', 'rm escape/file', 'touch ../outside', 'mv a .git/config', 'rm -rf .', 'cp a .']) {
    assert.deepEqual(decide({ kind: 'execute', rawInput: { command } }), selected('reject_once'), command);
  }
});

// Node executes the fixture named "acp" in cwd, so argv exercises the real launch path.
const server = `
const { createInterface } = require('node:readline');
const { appendFileSync, writeFileSync, writeSync, createReadStream } = require('node:fs');
const mode = process.argv[2];
const sessionId = mode === 'resume' || mode === 'load' ? 'old' : 'new';
const log = data => appendFileSync('frames', JSON.stringify(data) + '\\n');
const send = data => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...data }) + '\\n');
const update = (sessionUpdate, fields, sid = sessionId) => send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate, ...fields } } });
const text = text => ({ content: { type: 'text', text } });
const configOptions = [{id:'model', currentValue:'other', options:[{groupId:'g', options:[{value:'gemini'}]}]},
  {id:'thought_level', currentValue:'low', options:[{value:'high'}]}];
let promptId;
writeFileSync('pid', String(process.pid));
if (mode === 'stubborn') {
  process.on('SIGTERM', () => log({signal:'SIGTERM'}));
  setInterval(() => {}, 1000);
}
createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) }).on('line', line => {
  const frame = JSON.parse(line);
  log(frame);
  const { id, method, params } = frame;
  const reply = result => send({id, result});
  switch (method) {
    case 'initialize':
      if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') process.exit(2);
      reply({agentCapabilities:{mcpCapabilities:{http:true}, sessionCapabilities:{resume:mode !== 'load'},
        loadSession:true, _meta:{antigravity:{systemPrompt:{append:mode !== 'prefix'}}}}});
      break;
    case 'session/load':
    case 'session/resume':
      update('agent_message_chunk', text('replayed'), 'old');
      if (mode === 'stale') send({id,error:{code:-32000,message:'missing thread'}});
      else reply({configOptions});
      break;
    case 'session/new': reply({sessionId,configOptions}); break;
    case 'session/set_config_option': reply({}); break;
    case 'session/prompt':
      promptId = id;
      update('agent_message_chunk', text('wrong session'), 'unrelated');
      update('agent_thought_chunk', text('thinking'));
      update('tool_call', {toolCallId:'1', name:'run_command', rawInput:{CommandLine:'git status'}});
       if (['abort', 'timeout', 'stubborn'].includes(mode)) break;
      if (mode.startsWith('denied-')) {
        update('agent_message_chunk', text('I will inspect the workspace.'));
        send({id:'denied',method:'session/request_permission',params:{sessionId,toolCall:{kind:'execute',toolCallId:'1',rawInput:{CommandLine:'npm test'}},options:[{kind:'reject_once',optionId:'no'}]}});
        break;
      }
      send({id:'permission', method:'session/request_permission', params:{sessionId,toolCall:{kind:'read'},options:[{kind:'allow_once',optionId:'yes'}]}});
      break;
    case 'session/cancel': if (mode !== 'stubborn') process.exit(0); break;
    default:
      if (id === 'denied' && frame.result.outcome.optionId === 'no') {
        if (mode === 'denied-rpc') send({id:promptId,error:{code:-32000,message:'SYNTHETIC PRIVATE DIAGNOSTIC'}});
        else {
          if (mode === 'denied-answer') update('agent_message_chunk', text('Two files match.'));
          if (mode === 'denied-intro') update('agent_message_chunk', text("I'll check now."));
          send({id:promptId,result:{stopReason:mode === 'denied-cancel' ? 'cancelled' : 'end_turn'}});
        }
        break;
      }
      if (id !== 'permission' || frame.result.outcome.optionId !== 'yes') process.exit(3);
      update('tool_call_update', {toolCallId:'1',status:'completed',rawOutput:'clean',durationMs:123});
      update('usage_update', {used:9,size:100});
      update('agent_message_chunk', text('hello'));
      update('agent_message_chunk', text(' world'));
      send({id:promptId,result:{stopReason:'end_turn', ...(mode === 'prefix' ? {} : {usage:{outputTokens:2}})}});
  }
});
`;
function fixture(t: TestContext, mode: string) {
  const cwd = directory(t);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(join(cwd, 'acp'), server);
  const controller = new AbortController();
  const events: LocalAgentStreamEvent[] = [];
  const request: AgyAcpTurnRequest = { command: process.execPath, extraArgs: [mode], cliModel: 'gemini-high', prompt: 'current',
    systemInstructions: 'rules', allowWrite: false, turnIndex: 2, cwd, signal: controller.signal,
    timeoutMs: 5000, onEvent: event => events.push(event) };
  const frames = () => readFileSync(join(cwd, 'frames'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { request, controller, events, frames };
}

test('ACP handshake, model and implied effort selection, permission and incremental transcript', async t => {
  const { request, frames, events } = fixture(t, 'new');
  const servers = [{ type: 'http' as const, name: 'bridge', url: 'http://localhost', headers: [] }];
  request.resolveMcpServers = async caps => { assert.deepEqual(caps, { mcpHttp: true }); return servers; };
  const result = await runAgyAcpTurn(request);
  assert.equal(result.threadId, 'new');
  assert.equal(result.response, 'hello world');
  assert.equal(result.continuationMode, 'new_thread');
  assert.equal(result.systemDelivery, 'meta_append');
  assert.deepEqual(result.usage, { outputTokens: 2 });
  const wire = frames();
  assert.deepEqual(wire.map(f => f.method), ['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt', undefined]);
  assert.deepEqual(wire[0].params, { protocolVersion: 1, clientInfo: { name: 'dsh-octopus', version: '1.3.0' },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  assert.deepEqual(wire[1].params, { cwd: request.cwd, mcpServers: servers, _meta: { antigravity: { systemPrompt: { append: 'rules' } } } });
  assert.deepEqual(wire.slice(2, 4).map(f => [f.params.configId, f.params.value]), [['model', 'gemini'], ['thought_level', 'high']]);
  assert.deepEqual(wire[4].params.prompt, [{ type: 'text', text: 'current' }]);
  assert.equal(events[0]?.kind, 'meta');
  assert.equal(events[0]?.threadId, 'new');
  const items = events.filter(e => e.kind !== 'meta').map(e => e.transcript);
  assert.ok(items.every(item => item?.id.startsWith('t2-')));
  assert.ok(items.some(i => i?.kind === 'thinking' && i.streaming && i.text === 'thinking'));
  assert.ok(items.some(i => i?.kind === 'tool' && i.status === 'running'));
  assert.ok(items.some(i => i?.kind === 'tool' && i.status === 'completed' && i.command === 'git status' && i.output === 'clean' && i.durationMs === 123));
  assert.ok(items.some(i => i?.kind === 'message' && !i.streaming && i.text === result.response));
});

test('prompt-prefix delivery preserves instructions and usage notifications', async t => {
  const { request, frames } = fixture(t, 'prefix');
  const result = await runAgyAcpTurn(request);
  assert.equal(result.systemDelivery, 'prompt_prefix');
  assert.deepEqual(result.usage, { used: 9, size: 100 });
  assert.equal(frames()[1].params._meta, undefined);
  assert.equal(frames().find(f => f.method === 'session/prompt').params.prompt[0].text, '[System Instructions]\nrules\n\ncurrent');
});

test('zero assistant text after a terminal refusal preserves bounded host facts, not the peer error', async t => {
  const { request } = fixture(t, 'denied-rpc');
  await assert.rejects(runAgyAcpTurn(request), (e: Error) => {
    assert.equal((e as Error & { source: string }).source, 'upstream');
    assert.match(e.message, /Team Router denied 1.*not a user refusal.*1 unfinished/);
    assert.doesNotMatch(e.message, /PRIVATE|git status|npm test/);
    assert.ok(e.message.length < 512);
    return true;
  });
});

for (const mode of ['empty', 'intro', 'cancel', 'answer']) {
  test('legacy ACP attributes the final result after a denial: ' + mode, async t => {
    const { request } = fixture(t, 'denied-' + mode);
    const run = runAgyAcpTurn(request);
    if (mode === 'answer') {
      const result = await run;
      assert.equal(result.response, 'Two files match.');
      assert.equal(result.policyDenials, 1);
    } else {
      await assert.rejects(run, { source: mode === 'cancel' ? 'peer_cancel' : 'host_policy', policyDenials: 1 });
    }
  });
}

for (const mode of ['resume', 'load', 'stale']) {
  test('ACP continuation via ' + mode, async t => {
    const { request, frames, events } = fixture(t, mode);
    const result = await runAgyAcpTurn({ ...request, resumeThreadId: 'old', fallbackHistoryPrompt: 'previous' });
    assert.equal(result.response, 'hello world');
    assert.equal(result.threadId, mode === 'stale' ? 'new' : 'old');
    assert.equal(result.continuationMode, mode === 'stale' ? 'restarted_with_history' : 'resumed_thread');
    assert.equal(frames()[1].method, mode === 'load' ? 'session/load' : 'session/resume');
    assert.equal(frames().find(f => f.method === 'session/prompt').params.prompt[0].text, mode === 'stale' ? 'previous\n\ncurrent' : 'current');
    assert.equal(events.some(e => e.transcript?.kind === 'status' && e.transcript.tone === 'warning'), mode === 'stale');
  });
}
test('stale resume without history reports the error and never starts an empty session', async t => {
  const { request, frames } = fixture(t, 'stale');
  await assert.rejects(runAgyAcpTurn({ ...request, resumeThreadId: 'old' }), /Cannot resume.*missing thread/);
  assert.deepEqual(frames().map(f => f.method), ['initialize', 'session/resume']);
});
for (const mode of ['abort', 'timeout']) {
  test(mode + ' during an active tool sends cancellation and reaps the ACP process', { timeout: 5000 }, async t => {
    const { request, controller, frames } = fixture(t, mode);
    if (mode === 'abort') request.onEvent = e => { if (e.kind === 'tool') controller.abort(); };
    else {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.after(() => {
        t.mock.timers.reset();
        controller.abort();
      });
      request.onEvent = e => { if (e.kind === 'tool') t.mock.timers.tick(request.timeoutMs); };
    }
    await assert.rejects(runAgyAcpTurn(request), mode === 'abort' ? /aborted/ : /timeout/);
    assert.ok(existsSync(join(request.cwd, 'pid')));
    const pid = Number(readFileSync(join(request.cwd, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(frames().at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'new' } });
  });
}

test('an uncooperative ACP process receives SIGTERM and is reaped after cancellation grace', { skip: process.platform === 'win32' }, async t => {
  const { request, controller, frames } = fixture(t, 'stubborn');
  request.onEvent = e => { if (e.kind === 'tool') controller.abort(); };
  request.cancelGraceMs = 150;
  request.killGraceMs = 150;
  await assert.rejects(runAgyAcpTurn(request), /aborted/);
  assert.deepEqual(frames().slice(-2), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'new' } },
    { signal: 'SIGTERM' },
  ]);
  assert.throws(() => process.kill(Number(readFileSync(join(request.cwd, 'pid'), 'utf8')), 0), { code: 'ESRCH' });
});

test('an unadvertised model fails before prompting', async t => {
  const { request, frames, events } = fixture(t, 'new');
  await assert.rejects(runAgyAcpTurn({ ...request, cliModel: 'missing' }), /requested model: missing/);
  assert.equal(frames().at(-1).method, 'session/new');
  assert.ok(events.some(e => e.kind === 'meta' && e.threadId === 'new'));
});
