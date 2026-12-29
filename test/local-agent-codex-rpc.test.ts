import { WorkspaceSessionWork } from '../src/adapter/dsh/workspace-session-work.ts';
import pkg from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cliProbe } from '../src/adapter/agents/cli.ts';
import { createCodexAdapter } from '../src/adapter/agents/codex-adapter.ts';
import type { AgentAdapter } from '../src/adapter/agents/types.ts';
import type { AgentConfinement } from '../src/adapter/sandbox/types.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { extractCodexDefaultServiceTier, runCodexRpcTask, type CodexLiveTurnHandle, type CodexRpcExecutionRequest } from '../src/adapter/dsh/local-agent-codex-rpc.ts';
import type { LocalAgentStreamEvent } from '../src/adapter/dsh/local-agent-executor.ts';

const expectedClientInfo = { name: pkg.name, title: 'DSH Octopus', version: pkg.version };

const server = String.raw`
const fs = require('node:fs');
const mode = fs.readFileSync('mode', 'utf8');
const bridgeReplies = fs.existsSync('bridge-replies') ? JSON.parse(fs.readFileSync('bridge-replies', 'utf8')) : [];
if (process.argv[2] !== 'app-server') process.exit(17);
fs.writeFileSync('pid', String(process.pid));
fs.writeFileSync('home', process.env.CODEX_HOME ?? '');
if (mode === 'ignore-term') process.on('SIGTERM', () => {});
const send = frame => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const notify = (method, params) => send({ method, params: { threadId: 'thread', turnId: 'turn', ...params } });
const item = (method, id, type, data) => notify(method, { item: { id, type, ...data } });
const finish = (status, message) => notify('turn/completed', { turn: { id: 'turn', status, error: {message} } });
function transcript() {
  notify('item/agentMessage/delta', { threadId: 'other', itemId: 'ignore', delta: 'foreign' });
  notify('item/agentMessage/delta', { turnId: 'other', itemId: 'ignore', delta: 'foreign' });
  for (const [id, method] of [['summary','summaryTextDelta'], ['reason','textDelta']]) {
    notify('item/reasoning/' + method, { itemId: id, delta: 'think' });
    item('item/completed', id, 'reasoning', { summary: ['thought'] });
  }
  item('item/started','cmd','commandExecution',{command:'echo ok'});
  notify('item/commandExecution/outputDelta',{itemId:'cmd',delta:'o'});
  item('item/completed','cmd','commandExecution',{aggregatedOutput:'ok',exitCode:1,durationMs:7});
  for (const [type, data] of [
    ['fileChange',{changes:[{path:'a'}]}], ['webSearch',{query:'topic'}],
    ['mcpToolCall',{server:'server',tool:'tool',arguments:{x:1},result:'result'}]
  ]) for (const method of ['item/started','item/completed']) item(method,type,type,data);
  notify('item/agentMessage/delta',{itemId:'a',delta:'par'});
  item('item/completed','a','agentMessage',{text:'part', ...(mode.startsWith('phased') && {phase:'commentary'})});
  notify('item/agentMessage/delta',{itemId:'b',delta:'two'});
  item('item/completed','b','agentMessage',mode === 'phased' ? {phase:'final_answer'} : {});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:11,cachedInputTokens:5,outputTokens:3}}});
  finish('completed');
}
let resumes = 0, replies = 0;
const requests = ['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval',
  'mcpServer/elicitation/request','item/tool/requestUserInput','unknown'];
require('node:readline').createInterface({input:fs.createReadStream(null, { fd: 0, autoClose: false })}).on('line', line => {
  const {method,params,id} = JSON.parse(line);
  fs.appendFileSync('frames', line + '\n');
  const ok = result => send({id,result});
  const error = message => send({id,error:{code:-32600,message}});
  switch (method) {
    case 'initialize': if (mode !== 'hang') ok({}); break;
    case 'initialized': break;
    case 'config/read': ok({config:{...(mode==='small-limit' && {tool_output_token_limit:1024}),service_tier:'priority',mcp_servers:{dsh:{command:'mine'},dsh_2:{}}}}); break;
    case 'thread/resume':
      if (++resumes === 1 && mode === 'archived') return error('thread old is archived');
      if (mode === 'missing' || mode === 'missing-bridge-fail') return error('no rollout found for thread id old');
      if (mode === 'busy') return error('thread old already has an active writer');
    case 'thread/start':
      if (mode === 'unsupported-reviewer') return error('Unsupported approvalsReviewer: SECRET');
      notify('thread/started', {thread:{id:'thread'}});
      ok({thread:{id:'thread'}, approvalPolicy:mode==='forced-never'?'never':params.approvalPolicy,
        approvalsReviewer:mode==='no-reviewer'?undefined:mode==='manual-reviewer'?'user':params.approvalsReviewer}); break;
    case 'thread/unarchive': ok({}); break;
    case 'thread/archive':
      if (mode === 'silent') break;
      if (mode === 'exit-archive') process.exit(1);
      error('unsupported'); break;
    case 'mcpServerStatus/list':
      if (bridgeReplies.length) {
        const reply = bridgeReplies.length === 1 ? bridgeReplies[0] : bridgeReplies.shift();
        if (reply === 'exit') {
          fs.writeSync(2, 'SECRET upstream stderr');
          process.exit(1);
        }
        return send({id, ...reply});
      }
      ok({data:[{name:'dsh_3',runtimeStatus:mode.endsWith('bridge-fail') ? 'failed' : 'connected'}]}); break;
    case 'turn/start':
      if (mode === 'exit-start') process.exit(1);
      if (mode === 'reject-review-turn') return error('approvalsReviewer is unavailable');
      ok({turn:{id:'turn'}});
      if (mode === 'reviews' || mode === 'review-stop') {
        const review = (reviewId,status,extra={}) => notify('item/autoApprovalReview/' + (status==='inProgress'?'started':'completed'), {
          reviewId, review: {status, rationale:'SECRET review notes'}, action:{command:'SECRET command'}, ...extra,
        });
        review('foreign','denied',{threadId:'other'});
        review('foreign','denied',{turnId:'other'});
        review('review-1','inProgress');
        review('review-1','denied');
        review('review-1','denied');
        if (mode === 'review-stop') return finish('interrupted','SECRET');
        review('review-2','approved');
        review('review-3','timedOut');
        review('review-4','aborted');
      }
      if (mode === 'ignore-term') { setInterval(() => {}, 5000); break; }
      if (mode === 'live') break;
      if (mode === 'failed') return finish('failed','quota exhausted');
      if (mode === 'approvals') {
        requests.forEach((method,id) => send({method,id,params:{}}));
      } else transcript();
      break;
    case 'turn/steer':
      if (params.input[0].text === 'disconnect') process.exit(1);
      if (params.input[0].text === 'missing-result') return send({id});
      if (params.input[0].text === 'wrong-turn') return ok({turnId:'other'});
      if (params.input[0].text === 'reject') error('already finishing'); else ok({}); break;
    case 'turn/interrupt': ok({}); finish('interrupted'); break;
    case undefined: if (++replies === requests.length) transcript(); break;
    default: error('unknown method');
  }
});
`;

async function fixture(t: TestContext, mode = 'normal') {
  const cwd = await mkdtemp(join(process.cwd(), '.codex-rpc-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = join(cwd, 'server.cjs');
  await writeFile(command, '#!' + process.execPath + '\n' + server, { mode: 0o700 });
  await writeFile(join(cwd, 'mode'), mode);
  const controller = new AbortController();
  const events: LocalAgentStreamEvent[] = [];
  return {
    cwd, command, controller, events,
    run: (options: Partial<CodexRpcExecutionRequest> = {}) => runCodexRpcTask({
      cwd, command, cliModel: 'model', cliEffort: 'high', prompt: 'hello', allowWrite: false,
      timeoutMs: 5000, signal: controller.signal, onEvent: e => events.push(e), ...options,
    }),
    frames: async () => (await readFile(join(cwd,'frames'),'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)),
    async assertExited() {
      const pid = Number(await readFile(join(cwd,'pid'),'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    },
  };
}

test('the Codex adapter delivers a stored image as an RPC input and keeps the read-only sandbox', async t => {
  const f = await fixture(t);
  const adapter = createCodexAdapter();
  assert.equal(adapter.manifest.supportsAdditionalReadRoots, false);
  assert.equal(adapter.manifest.supportsImageAttachments, true);
  const localPath = join(f.cwd, 'screen.png');
  await writeFile(localPath, Buffer.from('iVBORw0KGgo=', 'base64'));
  await adapter.executeTurn({ agent: 'codex', command: f.command, cwd: f.cwd, cliModel: 'model', allowWrite: false,
    prompt: 'Inspect', timeoutMs: 5000, signal: f.controller.signal, images: [{ mimeType: 'image/png', localPath }] });
  const turn = (await f.frames()).find(frame => frame.method === 'turn/start').params;
  assert.deepEqual(turn.input, [{type:'text',text:'Inspect',text_elements:[]},{type:'localImage',path:localPath}]);
  assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly' });
});

test('start handshakes, merges the bridge without owner collisions, and streams one scoped transcript', async t => {
  const f = await fixture(t);
  const r = await f.run({ turnIndex: 2, developerInstructions: 'DSH capabilities on dsh: lookup.', bridgeServerName: 'dsh',
    bridgeServerConfig: { command: 'bridge', args: ['run'] }, requireBridgeConnected: true });
  assert.equal(r.response, 'part\n\ntwo');
  assert.equal(r.threadId, 'thread');
  assert.equal(r.continuationMode, 'started');
  assert.deepEqual(r.usage, {input_tokens:11,cached_input_tokens:5,output_tokens:3});
  const frames = await f.frames();
  assert.deepEqual(frames.map(m => m.method), ['initialize','initialized','config/read','thread/start','mcpServerStatus/list','turn/start']);
  assert.deepEqual(frames[0].params, { clientInfo: expectedClientInfo, capabilities:{} });
  assert.deepEqual(frames[3].params, { cwd:f.cwd,model:'model',sandbox:'read-only',approvalPolicy:'never',
    developerInstructions:'DSH capabilities on dsh_3: lookup.', config:{'mcp_servers.dsh_3.command':'bridge','mcp_servers.dsh_3.args':['run']} });
  assert.deepEqual(frames[4].params, { threadId: 'thread', serverName: 'dsh_3' });
  assert.deepEqual(frames[5].params, { threadId:'thread',input:[{type:'text',text:'hello',text_elements:[]}],
    model:'model',effort:'high',approvalPolicy:'never',sandboxPolicy:{type:'readOnly'} });
  assert.ok(f.events.some(e => e.summary.includes('dsh_3: connected')));
  const items = f.events.flatMap(e => e.transcript ? [e.transcript] : []);
  assert.ok(items.every(i => i.id.startsWith('t2-')));
  assert.ok(items.some(i => i.kind === 'message' && i.streaming && i.text === 'par'));
  assert.ok(items.some(i => i.kind === 'message' && !i.streaming && i.text === 'part'));
  for (const id of ['summary','reason']) {
    assert.ok(items.some(i => i.id.endsWith(id) && i.kind === 'thinking' && i.streaming && i.text === 'think'));
    assert.ok(items.some(i => i.id.endsWith(id) && i.kind === 'thinking' && !i.streaming && i.text === 'thought'));
  }
  assert.ok(items.some(i => i.kind === 'tool' && i.category === 'command' && i.summary === 'echo ok'));
  assert.ok(items.some(i => i.kind === 'tool' && i.category === 'edit' && i.summary === 'a'));
  assert.ok(items.some(i => i.kind === 'tool' && i.category === 'search' && i.summary === 'topic'));
  assert.ok(items.some(i => i.kind === 'tool' && i.status === 'running' && i.output === 'o' && i.command === 'echo ok'));
  assert.ok(items.some(i => i.kind === 'tool' && i.status === 'failed' && i.exitCode === 1 && i.durationMs === 7 && i.output === 'ok'));
  for (const type of ['mcpToolCall','fileChange','webSearch']) {
    for (const status of ['running','completed']) assert.ok(items.some(i => i.id.endsWith(type) && i.kind === 'tool' && i.status === status && i.input));
  }
  await f.assertExited();
});

for (const [name, options] of Object.entries({
  priority:{fastMode:true}, unsupported:{fastMode:true, modelSupportsFastTier:false}, standard:{fastMode:false}, inherited:{},
})) test('service tier and writable sandbox: ' + name, async t => {
  const f = await fixture(t);
  const result = await f.run({ ...options, allowWrite:true, resumeThreadId:'old', developerInstructionsOnResume:'new rules' });
  const frames = await f.frames();
  const thread = frames.find(x => x.method === 'thread/resume').params;
  const turn = frames.find(x => x.method === 'turn/start').params;
  assert.equal(result.fastApplied, name === 'priority');
  for (const params of [thread,turn]) assert.equal(params.serviceTier, name === 'priority' ? 'priority' : undefined);
  assert.equal(turn.serviceTierForTurn, name === 'standard' ? 'default' : undefined);
  if (name === 'unsupported' || name === 'priority') assert.ok(f.events.some(e => e.summary.includes(name === 'priority' ? 'Fast mode enabled (priority)' : 'does not advertise priority tier')));
  assert.equal(thread.sandbox, 'workspace-write');
  assert.deepEqual(turn.sandboxPolicy,{type:'workspaceWrite',writableRoots:[f.cwd]});
  assert.equal(turn.input[0].text, '[Execution Policy Update]\nnew rules\n\nhello');
});

for (const mode of ['archived','missing','busy']) test('resume recovery: ' + mode, async t => {
  const f = await fixture(t, mode);
  const fallback = t.mock.fn(async () => 'history plus hello');
  const run = f.run({ resumeThreadId:'old', developerInstructions:'rules', policyUpdateNotice:'policy',
    fallbackHistoryPrompt:'base only', resolveFallbackHistory: fallback });
  if (mode === 'busy') await assert.rejects(run,/active writer/);
  else assert.equal((await run).continuationMode, mode === 'missing' ? 'restarted_with_history' : 'resumed');
  assert.equal(fallback.mock.callCount(), mode === 'missing' ? 1 : 0);
  const calls = (await f.frames()).slice(3);
  assert.deepEqual(calls.map(c => c.method), mode === 'busy' ? ['thread/resume']
    : mode === 'missing' ? ['thread/resume','thread/start','turn/start'] : ['thread/resume','thread/unarchive','thread/resume','turn/start']);
  assert.equal(calls[0].params.developerInstructions, undefined);
  if (mode === 'archived') assert.deepEqual(calls[1].params,{threadId:'old'});
  if (mode === 'missing') assert.equal(calls[1].params.developerInstructions, 'rules');
  if (mode !== 'busy') assert.equal(calls.at(-1).params.input[0].text, mode === 'missing' ? 'history plus hello' : '[Execution Policy Update]\npolicy\n\nhello');
});

for (const mode of ['bridge-fail', 'missing-bridge-fail']) test('required bridge failure prevents turn/start: ' + mode, async t => {
  const f = await fixture(t, mode);
  let sending = 0;
  await assert.rejects(f.run({
    ...(mode === 'missing-bridge-fail' && { resumeThreadId: 'old', fallbackHistoryPrompt: 'history plus hello' }),
    bridgeServerName:'dsh', bridgeServerConfig:{url:'http://bridge'}, requireBridgeConnected:true,
    onPromptSending: () => { sending++; },
  }), /dsh_3: failed/);
  assert.ok(f.events.some(e => e.summary === 'Codex thread ready' && e.threadId === 'thread'));
  assert.equal(sending, 0);
  assert.ok(!f.events.some(e => e.promptAccepted));
  assert.ok(!(await f.frames()).some(m => m.method === 'turn/start'));
  await f.assertExited();
});

const requiredBridge = { bridgeServerName: 'dsh', bridgeServerConfig: { command: 'bridge' }, requireBridgeConnected: true };
const scopedBridge = { threadId: 'thread', serverName: 'dsh_3' };
const legacyTools = { lookup: { name: 'lookup', inputSchema: { type: 'object' } } };
const bridgePage = (server: object) => ({ result: { data: [{ name: 'dsh_3', ...server }] } });
const unsupportedFilters = { error: { code: -32602, message: 'unknown field threadId SECRET' } };
const bridgeRpcError = { error: { code: -32000, message: 'SECRET upstream error' } };

async function bridgeFixture(t: TestContext, ...replies: unknown[]) {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'bridge-replies'), JSON.stringify(replies));
  return f;
}

async function assertBridgeBlocked(f: Awaited<ReturnType<typeof fixture>>, reason: RegExp,
  options: Partial<CodexRpcExecutionRequest> = {}) {
  let sending = 0;
  await assert.rejects(f.run({ ...requiredBridge, ...options, onPromptSending: () => sending++ }), error => {
    assert.match(String(error), reason);
    assert.doesNotMatch(String(error), /SECRET/);
    return true;
  });
  assert.equal(sending, 0);
  assert.ok(!f.events.some(e => e.promptAccepted));
  assert.doesNotMatch(JSON.stringify(f.events), /SECRET/);
  assert.ok(!(await f.frames()).some(m => m.method === 'turn/start'));
  await f.assertExited();
}

for (const runtimeStatus of ['disabled', 'authenticationRequired', 'cancelled', 'failed', 'SECRET unknown', null]) {
  test(`required bridge rejects ${runtimeStatus} even with cached tools`, async t => {
    const f = await bridgeFixture(t, bridgePage({ runtimeStatus, tools: legacyTools }));
    await assertBridgeBlocked(f, /dsh_3: (disabled|authenticationRequired|cancelled|failed|unconfirmed)$/);
  });
}

for (const [label, reply] of Object.entries({
  'connected with toolsError': bridgePage({ runtimeStatus: 'connected', toolsError: 'SECRET discovery failure' }),
  'legacy toolsError': bridgePage({ tools: legacyTools, toolsError: 'SECRET discovery failure' }),
  'empty legacy catalog': bridgePage({ tools: {} }),
  'malformed legacy catalog': bridgePage({ tools: { lookup: null } }),
  'missing server': bridgePage({ name: 'dsh', runtimeStatus: 'connected' }),
  'malformed response': { result: {} },
  'ambiguous server': { result: { data: [{ name: 'dsh_3', runtimeStatus: 'connected' }, { name: 'dsh_3', runtimeStatus: 'disabled' }] } },
  'RPC error': bridgeRpcError,
  'transport error': 'exit',
})) test('required bridge blocks submission on ' + label, async t => {
  const f = await bridgeFixture(t, reply);
  await assertBridgeBlocked(f, /Codex MCP bridge/);
  assert.equal((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').length, 1);
});

test('a required bridge cannot be satisfied by an inherited registration alone', async t => {
  const f = await fixture(t);
  await assertBridgeBlocked(f, /bridge not configured/, { bridgeServerConfig: {} });
});

test('required bridge follows cursors and rechecks the resumed thread until connected', async t => {
  const f = await bridgeFixture(t,
    { result: { data: [{ name: 'dsh', runtimeStatus: 'connected' }], nextCursor: 'page2' } },
    bridgePage({ runtimeStatus: 'notStarted' }), bridgePage({ runtimeStatus: 'starting' }),
    bridgePage({ runtimeStatus: 'connected', toolsError: null }));
  const result = await f.run({ ...requiredBridge, resumeThreadId: 'old' });
  assert.equal(result.continuationMode, 'resumed');
  const calls = (await f.frames()).filter(m => ['mcpServerStatus/list', 'turn/start'].includes(m.method));
  assert.deepEqual(calls.slice(0, -1).map(m => m.params), [scopedBridge, { ...scopedBridge, cursor: 'page2' }, scopedBridge, scopedBridge]);
  assert.equal(calls.at(-1).method, 'turn/start');
});

test('required bridge stops pagination on a repeated cursor', async t => {
  const f = await bridgeFixture(t, { result: { data: [], nextCursor: 'same' } });
  await assertBridgeBlocked(f, /unconfirmed/);
  assert.equal((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').length, 2);
});

test('legacy bridge requires exact-name tool evidence after explicit filter rejection', async t => {
  const f = await bridgeFixture(t, unsupportedFilters,
    { result: { data: [{ name: 'dsh', tools: legacyTools }], nextCursor: 'next' } },
    bridgePage({ tools: legacyTools }));
  await f.run(requiredBridge);
  assert.deepEqual((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').map(m => m.params),
    [scopedBridge, {}, { cursor: 'next' }]);
  assert.doesNotMatch(JSON.stringify(f.events), /SECRET/);
  const unscoped = await bridgeFixture(t, unsupportedFilters, bridgePage({ runtimeStatus: 'connected' }));
  await assertBridgeBlocked(unscoped, /unconfirmed/);
});

test('older servers ignoring filters can confirm the injected name with a tool catalog', async t => {
  const f = await bridgeFixture(t, bridgePage({ tools: legacyTools, toolsError: null }));
  await f.run(requiredBridge);
  assert.ok(f.events.some(e => e.promptAccepted));
});

test('required bridge bounds startup retries even with a long task deadline', { timeout: 3000 }, async t => {
  const replies = Array.from({ length: 42 }, (_, i) => bridgePage({ runtimeStatus: i % 2 ? 'starting' : 'notStarted' }));
  const f = await bridgeFixture(t, ...replies);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await assertBridgeBlocked(f, /dsh_3: notStarted/, {
    timeoutMs: 60000,
    onEvent(event) {
      f.events.push(event);
      if (event.summary.includes('dsh_3:')) setImmediate(() => t.mock.timers.tick(250));
    },
  });
  assert.equal((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').length, 41);
});

for (const action of ['cancel', 'timeout']) test('required bridge startup wait respects ' + action, { timeout: 3000 }, async t => {
  const f = await bridgeFixture(t, bridgePage({ runtimeStatus: 'starting' }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timeoutMs = 1200;
  await assertBridgeBlocked(f, action === 'cancel' ? /cancelled/ : /timed out/, {
    timeoutMs,
    onEvent(event) {
      f.events.push(event);
      if (event.summary.endsWith('dsh_3: starting')) {
        setImmediate(() => action === 'cancel' ? f.controller.abort() : t.mock.timers.tick(timeoutMs));
      }
    },
  });
  assert.equal((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').length, 1);
});

for (const reply of [bridgeRpcError, bridgePage({ runtimeStatus: 'starting' })]) {
  test('optional bridge degrades without polling or exposing diagnostics: ' + ('error' in reply ? 'RPC error' : 'starting'), async t => {
    const f = await bridgeFixture(t, reply);
    await f.run({ ...requiredBridge, requireBridgeConnected: false });
    assert.equal((await f.frames()).filter(m => m.method === 'mcpServerStatus/list').length, 1);
    assert.ok(f.events.some(e => e.transcript?.kind === 'status' && e.transcript.tone === 'warning' && e.summary.includes('dsh_3')));
    assert.doesNotMatch(JSON.stringify(f.events), /SECRET/);
  });
}

test('Codex adapter stops before turn/start if recording the pending prompt fails', async t => {
  const f = await fixture(t, 'missing');
  const failure = new Error('cannot persist prompt');
  const phases: string[] = [];
  await assert.rejects(createCodexAdapter().executeTurn({
    agent: 'codex', command: f.command, cwd: f.cwd, cliModel: 'model', allowWrite: false,
    prompt: 'hello', timeoutMs: 5000, signal: f.controller.signal,
    resumeThreadId: 'old', fallbackHistoryPrompt: 'history plus hello',
    onEvent: e => { if (e.kind === 'meta' || e.promptAccepted) phases.push(e.summary); },
    onPromptSending() { phases.push('sending'); throw failure; },
  }), error => error === failure);
  assert.deepEqual(phases, ['Codex thread ready', 'sending']);
  assert.deepEqual((await f.frames()).slice(3).map(m => m.method), ['thread/resume', 'thread/start']);
});

test('turn/start received before disconnect stays pending without acceptance or replay', async t => {
  const f = await fixture(t, 'exit-start');
  let sending = 0;
  await assert.rejects(f.run({ onPromptSending: () => { sending++; } }), /app-server exited/);
  assert.equal(sending, 1);
  assert.ok(!f.events.some(e => e.promptAccepted));
  assert.equal((await f.frames()).filter(m => m.method === 'turn/start').length, 1);
});

// Protocol fixtures only. The OS boundary itself is exercised by agent-confinement.test.ts.
const testConfinement: AgentConfinement = {
  canConfine: () => true,
  async prepare(argv, spec) {
    assert.equal(spec.hostFullAccess, undefined);
    return { argv: [...argv], cwd: spec.workspaceRoot, backend: 'bwrap', enforcement: 'full' };
  },
};

test('Codex reports live supportsAdditionalReadRoots from Linux outer confinement', async () => {
  assert.equal(createCodexAdapter().manifest.supportsAdditionalReadRoots, false);
  let available = true;
  const adapter = createCodexAdapter(undefined, undefined, undefined, {
    ...testConfinement, canConfine: () => available,
  });
  assert.equal(adapter.manifest.supportsAdditionalReadRoots, process.platform === 'linux');
  const probedEnabled = await adapter.probe({ enabled: false });
  assert.equal(probedEnabled.manifest?.supportsAdditionalReadRoots, process.platform === 'linux');
  available = false;
  assert.equal(adapter.manifest.supportsAdditionalReadRoots, false);
  const probedDisabled = await adapter.probe({ enabled: false });
  assert.equal(probedDisabled.manifest?.supportsAdditionalReadRoots, false);
});

test('Codex passes internal view and skill roots only to the full outer sandbox', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  const roots = [join(tmpdir(), 'view'), join(tmpdir(), 'skills')];
  let mounted: readonly string[] | undefined;
  const adapter = createCodexAdapter(undefined, undefined, undefined, {
    ...testConfinement,
    async prepare(argv, spec, signal) {
      mounted = spec.additionalReadRoots;
      assert.equal(spec.mode, 'read-only');
      return testConfinement.prepare(argv, spec, signal);
    },
  });
  await adapter.executeTurn({
    agent: 'codex', command: f.command, cwd: f.cwd, cliModel: 'model', allowWrite: false,
    prompt: 'inspect', timeoutMs: 5000, signal: f.controller.signal, additionalReadRoots: roots,
  });
  assert.deepEqual(mounted, roots);
  const turn = (await f.frames()).find(frame => frame.method === 'turn/start').params;
  assert.deepEqual(turn.sandboxPolicy, { type: 'externalSandbox', networkAccess: 'enabled' });
  assert.equal(turn.approvalPolicy, 'never');
});

for (const mode of ['absent', 'lost', 'partial']) test('Codex refuses additional roots before launch when confinement is ' + mode, async t => {
  const f = await fixture(t);
  let sending = 0;
  const confinement: AgentConfinement = {
    canConfine: () => mode !== 'lost',
    async prepare(argv, spec) {
      return { argv: [...argv], cwd: spec.workspaceRoot, backend: 'bwrap', enforcement: 'partial' };
    },
  };
  await assert.rejects(f.run({
    ...(mode !== 'absent' && { confinement }),
    additionalReadRoots: [join(tmpdir(), 'view')],
    onPromptSending: () => { sending++; },
  }), /full Linux sandbox enforcement/);
  assert.equal(sending, 0);
  await assert.rejects(readFile(join(f.cwd, 'pid')), { code: 'ENOENT' });
});

for (const mode of ['normal', 'archived', 'missing']) test('native auto-review is pinned through thread and turn setup: ' + mode, async t => {
  const f = await fixture(t, mode);
  const allowWrite = mode !== 'normal';
  const outcome = await f.run({ codexAutoReview: true, confinement: testConfinement, allowWrite,
    ...(mode !== 'normal' && { resumeThreadId: 'old', fallbackHistoryPrompt: 'history' }) });
  const frames = (await f.frames()).filter(m => ['thread/start','thread/resume','turn/start'].includes(m.method));
  assert.deepEqual(frames.map(x => x.method), mode === 'normal' ? ['thread/start','turn/start'] :
    ['thread/resume', mode === 'archived' ? 'thread/resume' : 'thread/start', 'turn/start']);
  for (const { method, params } of frames) {
    assert.equal(params.approvalPolicy, 'on-request');
    assert.equal(params.approvalsReviewer, 'auto_review');
    if (method === 'turn/start') assert.deepEqual(params.sandboxPolicy, { type: 'externalSandbox', networkAccess: 'enabled' });
    else assert.equal(params.sandbox, allowWrite ? 'workspace-write' : 'read-only');
  }
  assert.equal(outcome.policyDenials, undefined);
  assert.deepEqual(f.events.find(e => e.adapterEvidence)?.adapterEvidence,
    { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
});

test('native auto-review stays disabled without an independent sandbox', async t => {
  const f = await fixture(t);
  await f.run({ codexAutoReview: true, allowWrite: true });
  const frames = (await f.frames()).filter(m => m.method === 'thread/start' || m.method === 'turn/start');
  assert.equal(frames.length, 2);
  for (const { params } of frames) {
    assert.equal(params.approvalPolicy, 'never');
    assert.equal(params.approvalsReviewer, undefined);
  }
  assert.equal(frames[1].params.sandboxPolicy.type, 'workspaceWrite');
  assert.ok(f.events.some(e => e.summary.includes('without the outer sandbox')));
  await assert.rejects(f.run({ codexAutoReview: true, confinement: testConfinement, hostFullAccess: true }), /Conflicting/);
});

for (const mode of ['unsupported-reviewer', 'no-reviewer', 'manual-reviewer', 'forced-never', 'reject-review-turn'])
  test('Codex review policy rejection or mismatch never retries under weaker permissions: ' + mode, async t => {
    const f = await fixture(t, mode);
    await assert.rejects(f.run({ codexAutoReview: true, confinement: testConfinement }), /did not confirm on-request with auto_review/);
    const frames = await f.frames();
    assert.equal(frames.filter(m => m.method === 'thread/start').length, 1);
    assert.equal(frames.filter(m => m.method === 'turn/start').length, mode === 'reject-review-turn' ? 1 : 0);
    assert.ok(!f.events.some(e => e.promptAccepted));
    await f.assertExited();
  });

test('Codex reports scoped native decisions once and keeps review details out of the transcript', async t => {
  const f = await fixture(t, 'reviews');
  const adapter = createCodexAdapter(undefined, undefined, undefined, testConfinement);
  const result = await adapter.executeTurn({ agent: 'codex', command: f.command, cwd: f.cwd, cliModel: 'model',
    prompt: 'inspect', allowWrite: false, timeoutMs: 5000, signal: f.controller.signal, codexAutoReview: true,
    onEvent: event => f.events.push(event) });
  assert.equal(result.policyDenials, 1);
  const reviews = f.events.filter(e => e.summary.startsWith('Codex auto-review '));
  assert.deepEqual(reviews.map(e => e.summary.replace('Codex auto-review ', '')),
    ['in progress', 'denied', 'approved', 'timed out', 'aborted']);
  assert.equal(reviews[0]?.transcript?.id, reviews[1]?.transcript?.id);
  assert.doesNotMatch(JSON.stringify([f.events, result]), /SECRET/);
});

test('interruption after review denial carries the observed policy denial count', async t => {
  const f = await fixture(t, 'review-stop');
  await assert.rejects(f.run({ codexAutoReview: true, confinement: testConfinement }),
    { source: 'host_policy', policyDenials: 1, message: /auto-review denied/ });
});

for (const auto of [false, true]) test('server requests always receive a correlated safe reply, auto-review=' + auto, async t => {
  const f = await fixture(t, 'approvals');
  await f.run(auto ? { codexAutoReview: true, confinement: testConfinement } : {});
  const replies = (await f.frames()).filter(m => !m.method);
  assert.deepEqual(replies.map(m => m.id), [0,1,2,3,4,5]);
  assert.deepEqual(replies.map(m => m.result ?? m.error.code),
    [{decision:'decline'},{decision:'decline'},{permissions:{},scope:'turn'},{action:'cancel'},{answers:{}},-32601]);
});

test('live steer and interrupt only target the active turn', async t => {
  const f = await fixture(t,'live');
  const handle = Promise.withResolvers<CodexLiveTurnHandle>();
  const phases: string[] = [];
  const run = f.run({
    onHandleReady: handle.resolve,
    onPromptSending: () => phases.push('sending'),
    onEvent: e => {
      f.events.push(e);
      if (e.promptAccepted) phases.push('accepted');
    },
  });
  const h = await handle.promise;
  assert.equal(f.events[0]?.kind, 'meta');
  assert.equal(f.events[0]?.threadId, 'thread');
  const accepted = await h.steer('more');
  const rejected = await h.steer('reject');
  await h.interrupt();
  await assert.rejects(run,/interrupted/);
  assert.deepEqual(accepted, { status: 'accepted' });
  assert.deepEqual(rejected, { status: 'unknown' });
  assert.deepEqual(await h.steer('late'), { status: 'not_sent' });
  assert.deepEqual(phases, ['sending', 'accepted']);
  await h.interrupt();
  const live = (await f.frames()).slice(-3);
  assert.deepEqual(live[0].params,{threadId:'thread',expectedTurnId:'turn',input:[{type:'text',text:'more',text_elements:[]}]});
  assert.deepEqual(live[2].params,{threadId:'thread',turnId:'turn'});
});

test('turn/steer received before disconnect returns unknown and is never retried', async t => {
  const f = await fixture(t, 'live');
  const handle = Promise.withResolvers<CodexLiveTurnHandle>();
  const failure = assert.rejects(f.run({ onHandleReady: handle.resolve }), /app-server exited/);
  const h = await handle.promise;
  const result = await h.steer('disconnect');
  await failure;
  assert.deepEqual(result, { status: 'unknown' });
  assert.deepEqual(await h.steer('late'), { status: 'not_sent' });
  assert.deepEqual((await f.frames()).slice(3).map(m => m.method), ['thread/start', 'turn/start', 'turn/steer']);
});

test('turn/steer cannot confirm delivery from a missing result or a different turn', async t => {
  const f = await fixture(t, 'live');
  const handle = Promise.withResolvers<CodexLiveTurnHandle>();
  const run = f.run({ onHandleReady: handle.resolve });
  const h = await handle.promise;
  const missing = await h.steer('missing-result');
  const foreign = await h.steer('wrong-turn');
  await h.interrupt();
  await assert.rejects(run, /interrupted/);
  assert.deepEqual([missing, foreign], [{ status: 'unknown' }, { status: 'unknown' }]);
});

test('server failure propagates its message', async t => {
  const f = await fixture(t,'failed');
  await assert.rejects(f.run(),/quota exhausted/);
  await f.assertExited();
});

test('abort kills a TERM-resistant server and invalidates its handle', async t => {
  const f = await fixture(t,'ignore-term');
  let handle: CodexLiveTurnHandle | undefined;
  await assert.rejects(f.run({killGraceMs: 150, onHandleReady:h => {handle = h; f.controller.abort();}}),/cancelled/);
  assert.deepEqual(await handle?.steer('late'), { status: 'not_sent' });
  await f.assertExited();
});

test('timeout during initialize releases process and pending call', { timeout: 5000 }, async t => {
  const f = await fixture(t,'hang');
  const timeoutMs = 1200;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watcher = watch(f.cwd, (event, name) => {
    if (event !== 'change' || name !== 'frames') return;
    watcher.close();
    t.mock.timers.tick(timeoutMs);
  });
  t.after(() => {
    watcher.close();
    t.mock.timers.reset();
    f.controller.abort();
  });
  await assert.rejects(f.run({timeoutMs}),/timed out/);
  assert.equal((await f.frames())[0]?.method, 'initialize');
  await f.assertExited();
});

test('pre-aborted request never launches the server', async t => {
  const f = await fixture(t);
  f.controller.abort();
  await assert.rejects(f.run(),/cancelled before start/);
  await assert.rejects(readFile(join(f.cwd,'pid')), { code:'ENOENT' });
});

test('default tier extraction tolerates missing and null config', () => {
  assert.equal(extractCodexDefaultServiceTier({config:{service_tier:'priority'}}),'priority');
  for (const value of [null,{}, {config:{service_tier:null}}, {config:{service_tier:4}}]) assert.equal(extractCodexDefaultServiceTier(value),undefined);
});

test('a new priority thread can proceed after an optional bridge fails', async t => {
  const f = await fixture(t, 'bridge-fail');
  const result = await f.run({ fastMode: true, bridgeServerName: 'dsh', bridgeServerConfig: { url: 'http://bridge' } });
  assert.equal(result.fastApplied, true);
  const frames = await f.frames();
  assert.equal(frames.find(m => m.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(frames.find(m => m.method === 'turn/start').params.serviceTier, 'priority');
  assert.ok(f.events.some(e => e.transcript?.kind === 'status' && e.transcript.tone === 'warning' && e.summary.includes('dsh_3: failed')));
});

test('a missing thread requires history before opening a replacement', async t => {
  const f = await fixture(t, 'missing');
  await assert.rejects(f.run({ resumeThreadId: 'old' }), /no rollout found/);
  assert.ok(!(await f.frames()).some(m => m.method === 'thread/start'));
});

for (const mode of ['missing', 'archived']) test('repair refuses a missing or different thread before turn/start: ' + mode, async t => {
  const f = await fixture(t, mode);
  await assert.rejects(f.run({ resumeThreadId: 'old', requireOriginalThread: true, fallbackHistoryPrompt: 'history' }),
    mode === 'missing' ? /no rollout found/ : /original thread/);
  assert.ok(!(await f.frames()).some(m => m.method === 'thread/start' || m.method === 'turn/start'));
});

type ProbeOptionalBehavior = number | 'hang' | 'error';

interface CodexProbeScriptOptions {
  accountDelayMs?: number;
  modelDelayMs?: number;
  quotaBehavior?: ProbeOptionalBehavior;
  configBehavior?: ProbeOptionalBehavior;
}

async function codexProbeScript(
  t: TestContext,
  accountBehavior: 'local-login' | 'custom-provider' | 'signed-out' | 'timeout' | 'rpc-error' | 'ambiguous' | 'close-early',
  options: CodexProbeScriptOptions = {},
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dtr-codex-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  const script = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeSync, writeFileSync } from 'node:fs';
if (process.argv[2] === '--version') { console.log('codex-cli 0.99.1'); process.exit(0); }
if (process.argv[2] !== 'app-server') process.exit(2);
const mode = ${JSON.stringify(accountBehavior)};
writeFileSync(process.argv[1] + '.home', process.env.CODEX_HOME ?? '');
const opts = ${JSON.stringify(options)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const reply = (id, payload) => writeSync(1, JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\\n');
const replyOptional = (id, behavior, result, secretTag) => {
  if (behavior === 'hang') return;
  const send = () => behavior === 'error'
    ? reply(id, { error: { code: -32000, message: 'optional failed: ' + secretTag } })
    : reply(id, { result });
  if (typeof behavior === 'number' && behavior > 0) setTimeout(send, behavior);
  else send();
};
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    writeFileSync(process.argv[1] + '.client', JSON.stringify(msg.params.clientInfo));
    return reply(msg.id, { result: {} });
  }
  if (msg.method === 'thread/delete') {
    writeFileSync(process.argv[1] + '.deleted', process.env.CODEX_HOME + '/' + msg.params.threadId);
    return reply(msg.id, { error: { code: -32601, message: 'unavailable' } });
  }
  if (msg.method === 'model/list') {
    const sendModels = () => {
      reply(msg.id, { result: { data: [{ id: 'gpt-5', displayName: 'GPT-5', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }] } });
      if (mode === 'close-early') setTimeout(() => process.exit(0), 25);
    };
    if (typeof opts.modelDelayMs === 'number' && opts.modelDelayMs > 0) setTimeout(sendModels, opts.modelDelayMs);
    else sendModels();
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    return replyOptional(msg.id, opts.quotaBehavior, { rateLimits: { primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796887642 } } }, 'PRIVATE-QUOTA');
  }
  if (msg.method === 'config/read') {
    return replyOptional(msg.id, opts.configBehavior, { config: { service_tier: 'priority' } }, 'PRIVATE-CONFIG');
  }
  if (msg.method === 'account/read') {
    if (mode === 'timeout' || mode === 'close-early') return;
    const sendAccount = () => {
      if (mode === 'local-login') return reply(msg.id, { result: { account: { email: 'user@example.com' }, requiresOpenaiAuth: true } });
      if (mode === 'custom-provider') return reply(msg.id, { result: { account: null, requiresOpenaiAuth: false } });
      if (mode === 'signed-out') return reply(msg.id, { result: { account: null, requiresOpenaiAuth: true } });
      if (mode === 'rpc-error') return reply(msg.id, { error: { code: -32000, message: 'token check failed: PRIVATE-FIXTURE' } });
      if (mode === 'ambiguous') return reply(msg.id, { result: {} });
    };
    if (typeof opts.accountDelayMs === 'number' && opts.accountDelayMs > 0) setTimeout(sendAccount, opts.accountDelayMs);
    else sendAccount();
  }
});
`;
  await writeFile(bin, script, 'utf8');
  await chmod(bin, 0o755);
  return bin;
}

test('Codex probe preserves usable local logins and custom providers while refusing false success on timeout/error/exit', async t => {
  const adapter = createCodexAdapter();

  const localBin = await codexProbeScript(t, 'local-login');
  const local = await adapter.probe({ enabled: true, command: localBin });
  assert.deepEqual(JSON.parse(await readFile(localBin + '.client', 'utf8')), expectedClientInfo);
  assert.equal(local.available, true);
  assert.equal(local.signedIn, true);
  assert.equal(local.models.length, 1);
  assert.equal(local.defaultServiceTier, 'priority');
  assert.equal(local.quota?.status, 'ok');

  const customBin = await codexProbeScript(t, 'custom-provider');
  const custom = await adapter.probe({ enabled: true, command: customBin });
  assert.equal(custom.available, true);
  assert.equal(custom.signedIn, undefined);
  assert.equal(custom.models.length, 1);

  const signedOutBin = await codexProbeScript(t, 'signed-out');
  const signedOut = await adapter.probe({ enabled: true, command: signedOutBin });
  assert.equal(signedOut.available, false);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.unavailableReason, 'signed-out');
  assert.equal(signedOut.models.length, 1);

  const timeoutBin = await codexProbeScript(t, 'timeout');
  // Real ChatGPT account/read may take ~11s even when model/list is instant.
  const lateBin = await codexProbeScript(t, 'local-login', { accountDelayMs: 11_000, quotaBehavior: 4200 });
  const [timedOut, late] = await Promise.all([timeoutBin, lateBin].map(command => adapter.probe({ enabled: true, command })));
  assert.equal(timedOut.available, false);
  assert.equal(timedOut.signedIn, undefined);
  assert.equal(timedOut.unavailableReason, undefined);
  assert.equal(timedOut.models.length, 1);
  assert.match(timedOut.error ?? '', /account status timed out/i);
  assert.equal(late.available, true);
  assert.equal(late.signedIn, true);
  assert.equal(late.models.length, 1);
  assert.equal(late.error, undefined);
  assert.equal(late.quota?.status, 'ok');

  const rpcErrBin = await codexProbeScript(t, 'rpc-error');
  const rpcErr = await adapter.probe({ enabled: true, command: rpcErrBin });
  assert.equal(rpcErr.available, false);
  assert.equal(rpcErr.signedIn, undefined);
  assert.equal(rpcErr.models.length, 1);
  assert.match(rpcErr.error ?? '', /identity could not be confirmed/i);
  assert.doesNotMatch(JSON.stringify(rpcErr), /PRIVATE-FIXTURE/);

  const ambiguousBin = await codexProbeScript(t, 'ambiguous');
  const ambiguous = await adapter.probe({ enabled: true, command: ambiguousBin });
  assert.equal(ambiguous.available, false);
  assert.equal(ambiguous.signedIn, undefined);
  assert.match(ambiguous.error ?? '', /confirm/i);

  const closeEarlyBin = await codexProbeScript(t, 'close-early');
  const closeEarly = await adapter.probe({ enabled: true, command: closeEarlyBin });
  assert.equal(closeEarly.available, false);
  assert.equal(closeEarly.signedIn, undefined);
  assert.equal(closeEarly.models.length, 1);
  assert.match(closeEarly.error ?? '', /exited before/i);

  const missingPath = await adapter.probe({ enabled: true, command: '/nonexistent-dtr-test-bin/codex' });
  assert.equal(missingPath.available, false);
  assert.equal(missingPath.unavailableReason, 'missing-executable');
  assert.deepEqual(missingPath.models, []);
});

test('unavailable probes stay unavailable while enabled executors remain addressable', async () => {
  const probe = cliProbe('custom', 'Custom', async () => ({
    models: [{ id: 'm1', label: 'M1', efforts: ['medium'] }],
    available: false,
    error: 'Identity unconfirmed',
  }));
  const probed = await probe({ enabled: true, command: process.execPath });
  assert.equal(probed.available, false);
  assert.equal(probed.signedIn, undefined);
  assert.equal(probed.error, 'Identity unconfirmed');

  let configured = false;
  const fakeAgyAdapter: AgentAdapter = {
    manifest: BUILTIN_AGENT_MANIFESTS.agy,
    hasConfiguration: () => configured,
    probe: async entry => ({ id: 'agy', label: 'AGY', enabled: entry.enabled, available: false, models: [], probedAt: Date.now() }),
    executeTurn: async () => { throw new Error('unused'); },
  };
  const discovery = new LocalAgentDiscovery({ adapters: [fakeAgyAdapter] });
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.codex.enabled = false; // Test AGY independent of a locally installed Codex.
  cfg.agents.agy = { enabled: true, command: process.execPath };
  assert.deepEqual(discovery.detectActiveAgents(cfg), ['agy']);
  assert.deepEqual(discovery.getCachedReadyAgents(cfg), []);
  configured = true;
  assert.deepEqual(discovery.detectActiveAgents(cfg), ['agy']);
});

test('Codex retries an inconclusive identity on the next status read after 30s and keeps healthy inventory for 5 minutes', async t => {
  let now = Date.now(), calls = 0;
  t.mock.method(Date, 'now', () => now);
  const cfg = createDefaultLocalAgentsConfig();
  const discovery = new LocalAgentDiscovery({ probeFn: async id => ({
    id, label: id, enabled: true, command: 'codex', probedAt: now, models: [{ id: 'm', label: 'm', efforts: [] }],
    ...(calls++ === 0 ? { available: false, error: 'Codex account status timed out' } : { available: true, signedIn: true }),
  }) });
  const [initial] = await discovery.probeAll(cfg);
  assert.equal(initial?.available, false);
  assert.equal(discovery.snapshot(cfg)?.expiresAt, now + 30_000);
  assert.equal(discovery.freshProbe(cfg, 'codex'), undefined);
  now += 29_999;
  await discovery.probeAll(cfg);
  assert.equal(calls, 1);
  now++;
  assert.equal(discovery.snapshot(cfg)?.fresh, false);
  const recovered = await discovery.revalidateAgent(cfg, 'codex');
  assert.equal(recovered?.signedIn, true);
  assert.equal(calls, 2);
  assert.equal(discovery.snapshot(cfg)?.expiresAt, now + 300_000);
});

test('Codex probe confirms slow (>900ms) identity without an extra wait for missing optional data', { timeout: 4000 }, async t => {
  const adapter = createCodexAdapter();
  const probe = async (mode: 'local-login' | 'custom-provider', options: CodexProbeScriptOptions) => {
    const command = await codexProbeScript(t, mode, options);
    return adapter.probe({ enabled: true, command });
  };
  const [local, custom, late, optionalMissing] = await Promise.all([
    probe('local-login', { accountDelayMs: 1300, quotaBehavior: 1050, configBehavior: 1100 }),
    probe('custom-provider', { accountDelayMs: 1250 }),
    // Quota would be included if a second 900ms grace started after account/read.
    probe('local-login', { accountDelayMs: 1250, quotaBehavior: 1750, configBehavior: 'error' }),
    probe('local-login', { quotaBehavior: 'hang', configBehavior: 'hang' }),
  ]);
  assert.equal(custom.available, true);
  assert.equal(custom.signedIn, undefined);
  for (const status of [local, late, optionalMissing]) {
    assert.equal(status.available, true);
    assert.equal(status.signedIn, true);
    assert.equal(status.models.length, 1);
  }
  assert.equal(local.quota?.status, 'ok');
  assert.equal(local.defaultServiceTier, 'priority');
  assert.doesNotMatch(JSON.stringify(late), /PRIVATE-CONFIG/);
  for (const status of [late, optionalMissing]) {
    assert.equal(status.quota, undefined);
    assert.equal(status.defaultServiceTier, undefined);
  }
});

test('Codex probe keeps slow (>900ms) signed-out, error, and cancelled probes unavailable', async t => {
  const adapter = createCodexAdapter();
  const [slowSignedOutBin, slowRpcErrBin, slowAbortBin] = await Promise.all([
    codexProbeScript(t, 'signed-out', { accountDelayMs: 1150 }),
    codexProbeScript(t, 'rpc-error', { accountDelayMs: 1150 }),
    codexProbeScript(t, 'local-login', { accountDelayMs: 3000 }),
  ]);

  const abortController = new AbortController();
  const abortTimer = setTimeout(() => abortController.abort(), 150);
  t.after(() => clearTimeout(abortTimer));
  const [slowSignedOut, slowRpcErr, aborted] = await Promise.all([
    adapter.probe({ enabled: true, command: slowSignedOutBin }),
    adapter.probe({ enabled: true, command: slowRpcErrBin }),
    adapter.probe({ enabled: true, command: slowAbortBin }, { signal: abortController.signal }),
  ]);

  assert.equal(slowSignedOut.available, false);
  assert.equal(slowSignedOut.signedIn, false);
  assert.equal(slowSignedOut.unavailableReason, 'signed-out');
  assert.equal(slowSignedOut.models.length, 1);

  assert.equal(slowRpcErr.available, false);
  assert.equal(slowRpcErr.signedIn, undefined);
  assert.equal(slowRpcErr.models.length, 1);
  assert.match(slowRpcErr.error ?? '', /identity could not be confirmed/i);
  assert.doesNotMatch(JSON.stringify(slowRpcErr), /PRIVATE-FIXTURE/);

  assert.equal(aborted.available, false);
  assert.equal(aborted.signedIn, undefined);
  assert.match(aborted.error ?? '', /cancelled/i);
});

test('Codex only titles new threads, including a missing-thread restart, without requiring name support', async t => {
  for (const mode of ['normal', 'missing', 'archived']) {
    const f = await fixture(t, mode);
    const result = await f.run({ sessionTitle: '🐙 修复登录', ...(mode === 'normal' ? {} :
      { resumeThreadId: 'old', fallbackHistoryPrompt: 'history' }) });
    assert.ok(result.response);
    const titles = (await f.frames()).filter(row => row.method === 'thread/name/set');
    assert.deepEqual(titles.map(row => row.params), mode === 'archived' ? [] : [{ threadId: 'thread', name: '🐙 修复登录' }]);
  }
});

test('silent archive follows naming and a valid response, ignores RPC failure and skips queued, failed or cancelled turns', async t => {
  const ok = await fixture(t);
  const result = await ok.run({ autoArchive: true, sessionTitle: 'Octopus' });
  assert.ok(result.response);
  assert.deepEqual((await ok.frames()).slice(-2).map(f => f.method), ['thread/name/set', 'thread/archive']);
  const queued = await fixture(t);
  await queued.run({ autoArchive: true, hasQueuedPrompts: () => true });
  const failed = await fixture(t, 'failed');
  await assert.rejects(failed.run({ autoArchive: true }));
  const cancelled = await fixture(t, 'live');
  await assert.rejects(cancelled.run({ autoArchive: true, onHandleReady: () => cancelled.controller.abort() }));
  for (const item of [queued, failed, cancelled]) assert.ok(!(await item.frames()).some(f => f.method === 'thread/archive'));
});

test('isolated Codex retains ordinary CLI config, pins CODEX_HOME, and never imports interactive credentials', async t => {
  const server = await fixture(t);
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-home-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const home = join(stateDir, 'isolated-homes', 'codex');
  const result = await server.run({ nativeStorage: 'isolated', stateDir });
  assert.equal(result.threadId, 'thread');
  assert.equal(await readFile(join(server.cwd, 'home'), 'utf8'), home);
  await assert.rejects(readFile(join(home, 'auth.json')), { code: 'ENOENT' });
  const adapter = createCodexAdapter(stateDir);
  const cli = await codexProbeScript(t, 'local-login');
  const status = await adapter.probe({ enabled: true, command: cli }, { nativeStorage: 'isolated' });
  assert.equal(status.signedIn, true);
  assert.equal(await readFile(cli + '.home', 'utf8'), home);
  const deletion = await adapter.manageSession!({ action: 'delete', threadId: 'thread', nativeStorage: 'isolated',
    name: '', signal: server.controller.signal, command: cli });
  assert.equal(deletion.status, 'unsupported');
  assert.equal(await readFile(cli + '.deleted', 'utf8'), home + '/thread');
});

test('a silent or disconnected archive RPC never discards successful output', async t => {
  for (const mode of ['silent', 'exit-archive']) {
    const server = await fixture(t, mode);
    const result = await server.run({ autoArchive: true, timeoutMs: 3500 });
    assert.ok(result.response);
    assert.equal((await server.frames()).at(-1)?.method, 'thread/archive');
    await server.assertExited();
  }
});

test('Step 3: Codex resume policy delta sync emits notices only when policy/boundary/instructions change without mutating thread/resume RPC', async t => {
  const { buildCodexResumePolicyNotice, createLocalAgentPolicySnapshot } = await import('../src/core/local-agent-runs.ts');

  const base = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/repo/wt-1',
    additionalReadRoots: ['/docs/a', '/docs/b'],
    systemInstructions: 'DSH capabilities on dsh: mnemon_document_search.',
  });

  // Unchanged resume (even with reordered/duplicated read paths): ZERO notice.
  const unchanged = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/repo/wt-1',
    additionalReadRoots: ['/docs/b', '/docs/a', '/docs/b'],
    systemInstructions: '  DSH capabilities on dsh: mnemon_document_search.  ',
  });
  assert.equal(buildCodexResumePolicyNotice(base, unchanged, 'DSH capabilities on dsh: mnemon_document_search.'), undefined);

  // Changed developer/bridge supplement + added read_paths + writeBoundary change -> full delta delivered.
  const changed = createLocalAgentPolicySnapshot({
    writeBoundary: 'read-only',
    approvalPolicy: 'file-only',
    cwd: '/repo/wt-2',
    additionalReadRoots: ['/docs/a', '/docs/c'],
    systemInstructions: 'DSH capabilities on dsh: mnemon_document_search, web_fetch.',
  });
  const delta = buildCodexResumePolicyNotice(base, changed, 'DSH capabilities on dsh: mnemon_document_search, web_fetch.')!;
  assert.match(delta, /Execution policy: READ-ONLY/);
  assert.match(delta, /Approval policy updated to: file-only/);
  assert.match(delta, /Working directory updated to: \/repo\/wt-2/);
  assert.match(delta, /Additional permitted read-only paths outside the workspace: \/docs\/a, \/docs\/c/);
  assert.match(delta, /DSH capabilities on dsh: mnemon_document_search, web_fetch\./);

  // Revoked read_paths and cleared bridge supplement emit explicit withdrawal lines.
  const revoked = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/repo/wt-1',
    additionalReadRoots: [],
    systemInstructions: '',
  });
  const revokedNotice = buildCodexResumePolicyNotice(base, revoked, '')!;
  assert.match(revokedNotice, /Earlier additional read-only paths outside the workspace are no longer permitted\./);
  assert.match(revokedNotice, /Earlier DSH capability bridge and developer supplement instructions no longer apply/);

  // RPC layer: unchanged resume sends plain prompt and omits developerInstructions from thread/resume.
  const f1 = await fixture(t);
  await f1.run({ resumeThreadId: 'old', developerInstructions: 'ignored on resume' });
  const frames1 = await f1.frames();
  assert.equal(frames1.find(x => x.method === 'thread/resume').params.developerInstructions, undefined);
  assert.equal(frames1.find(x => x.method === 'turn/start').params.input[0].text, 'hello');

  // RPC layer: policyUpdateNotice + bridge collision rewrite + deduplicated developerInstructionsOnResume.
  const f2 = await fixture(t);
  await f2.run({
    resumeThreadId: 'old',
    bridgeServerName: 'dsh',
    bridgeServerConfig: { command: 'bridge', args: ['run'] },
    policyUpdateNotice: 'DSH capabilities on dsh: web_fetch.',
    developerInstructionsOnResume: 'Additional resumed note.',
  });
  const frames2 = await f2.frames();
  assert.equal(frames2.find(x => x.method === 'thread/resume').params.developerInstructions, undefined);
  assert.equal(
    frames2.find(x => x.method === 'turn/start').params.input[0].text,
    '[Execution Policy Update]\nDSH capabilities on dsh_3: web_fetch.\n\nAdditional resumed note.\n\nhello',
  );
});

test('Review fixes: restarted_with_history omits [Execution Policy Update], cloneSnapshot isolates appliedPolicy, and legacy Codex resume preserves pre-resume baseline', async t => {
  const { mkdirSync } = await import('node:fs');
  const { createVolatile } = await import('@deepseek-ai/cosmokit');
  const { createDefaultRoutingConfig } = await import('../src/core/routing-policy.ts');
  const { createLocalAgentPolicySnapshot } = await import('../src/core/local-agent-runs.ts');
  const { LocalAgentRunTracker } = await import('../src/adapter/dsh/local-agent-tracker.ts');
  const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
  const { NativeHarness } = await import('./helpers.ts');

  // 1) High #2: restarted_with_history fallback already passes full developerInstructions to thread/start,
  //    so it must NOT prepend [Execution Policy Update] even when policyUpdateNotice / developerInstructionsOnResume are supplied.
  const missingFixture = await fixture(t, 'missing');
  const fallbackResult = await missingFixture.run({
    resumeThreadId: 'old',
    developerInstructions: 'Fresh thread full developer instructions.',
    policyUpdateNotice: 'Earlier additional read-only paths outside the workspace are no longer permitted.',
    developerInstructionsOnResume: 'Resumed-only addendum.',
    fallbackHistoryPrompt: 'Recovered history prompt',
  });
  assert.equal(fallbackResult.continuationMode, 'restarted_with_history');
  const missingFrames = await missingFixture.frames();
  assert.equal(missingFrames.find(m => m.method === 'thread/start')?.params.developerInstructions, 'Fresh thread full developer instructions.');
  assert.equal(missingFrames.find(m => m.method === 'turn/start')?.params.input[0].text, 'Recovered history prompt');

  // 2) Medium #4: cloneSnapshot deep-clones appliedPolicy (including additionalReadRoots) and readPaths.
  const tracker = new LocalAgentRunTracker();
  const clonedRunId = tracker.start({
    background: false,
    category: 'scout',
    description: 'clone check',
    agent: 'codex',
    readOnly: true,
    readPaths: ['/docs/initial'],
    cwd: '/workspace',
  });
  tracker.updateMeta(clonedRunId, {
    appliedPolicy: createLocalAgentPolicySnapshot({
      writeBoundary: 'read-only',
      approvalPolicy: 'auto',
      cwd: '/workspace',
      additionalReadRoots: ['/docs/initial'],
      systemInstructions: 'initial',
    }),
  });
  const snap1 = tracker.get(clonedRunId, false)!;
  snap1.appliedPolicy!.additionalReadRoots.push('/docs/tampered');
  snap1.readPaths!.push('/docs/tampered');
  const snap2 = tracker.get(clonedRunId, false)!;
  assert.deepEqual(snap2.appliedPolicy!.additionalReadRoots, ['/docs/initial']);
  assert.deepEqual(snap2.readPaths, ['/docs/initial']);

  // 3) High #1: End-to-end LocalAgentTools.startResumedTurn with legacy persisted Codex runs
  //    (`appliedPolicy: undefined`) must detect drift in writeBoundary / approvalPolicy / readPaths / recreated worktree cwd
  //    before prepareResume mutates the snapshot.
  const { execFileSync } = await import('node:child_process');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const stateDir = await mkdtemp(join(tmpdir(), 'dtr-legacy-codex-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true, maxRetries: 5 }));
  const extraDocsDir = join(h.directory, 'extra-docs');
  const oldCwd = join(h.directory, 'old-cwd');
  mkdirSync(extraDocsDir, { recursive: true });
  mkdirSync(oldCwd, { recursive: true });

  // Initialize h.directory as a real git repo for the recreated-worktree cwd drift test.
  execFileSync('git', ['init', '-b', 'main'], { cwd: h.directory });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: h.directory });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: h.directory });
  await writeFile(join(h.directory, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: h.directory });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: h.directory });
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: h.directory, encoding: 'utf8' }).trim();

  const storagePath = join(stateDir, 'local-agent-runs.json');
  const root = await h.lead('legacy-codex-resume');
  const seedTracker = new LocalAgentRunTracker({ storagePath });
  seedTracker.bindSessions(new WorkspaceSessionWork(h.ctx, h.signals.signal));

  // Case 3a: legacy run with writeBoundary / approvalPolicy / readPaths drift.
  const legacyRunId = seedTracker.start({
    sessionId: String(root.id),
    background: false,
    category: 'deep',
    description: 'legacy codex run',
    agent: 'codex',
    readOnly: true,
    readPaths: [extraDocsDir],
    cwd: oldCwd,
    evidence: {
      writeBoundary: 'workspace-write',
      approvalPolicy: 'file-only',
      threadId: 'legacy-thread-1',
    },
  });
  seedTracker.finish(legacyRunId, {
    phase: 'completed',
    threadId: 'legacy-thread-1',
    response: 'prior turn answer',
  });
  assert.equal(seedTracker.get(legacyRunId, false)?.appliedPolicy, undefined);

  // Case 3b: legacy run with empty-cleaned worktree whose recreation changes cwd.
  const oldWtPath = join(stateDir, 'worktrees', 'legacy-old-wt');
  const legacyWtRunId = seedTracker.start({
    sessionId: String(root.id),
    background: false,
    category: 'deep',
    description: 'legacy codex empty-cleaned worktree run',
    agent: 'codex',
    readOnly: false,
    cwd: oldWtPath,
    worktree: {
      repoRoot: h.directory,
      path: oldWtPath,
      branch: 'octopus/legacy-old-wt',
      baseBranch: 'main',
      baseCommit,
      status: 'discarded',
      reconcileState: 'empty',
    },
    evidence: {
      writeBoundary: 'worktree',
      approvalPolicy: 'auto',
      threadId: 'legacy-thread-wt',
    },
  });
  seedTracker.finish(legacyWtRunId, {
    phase: 'completed',
    threadId: 'legacy-thread-wt',
    response: 'prior worktree answer',
  });
  assert.equal(seedTracker.get(legacyWtRunId, false)?.appliedPolicy, undefined);

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.agents.codex.enabled = true;
  cfg.localAgents.agents.agy.enabled = false;
  if (cfg.localAgents.agents.opencode) cfg.localAgents.agents.opencode.enabled = false;
  cfg.localAgents.allowWrite = true;
  cfg.localAgents.writePolicy = 'worktree';
  cfg.behavior.delegationMode = 'orchestrator';
  cfg.candidatePool = [];

  const discovery = new LocalAgentDiscovery({
    probeFn: async id => ({
      id,
      label: id,
      available: id === 'codex',
      enabled: id === 'codex',
      probedAt: Date.now(),
      ...(id === 'codex'
        ? { command: process.execPath, models: [{ id: 'gpt-5.4', label: 'gpt-5.4', efforts: [] }] }
        : { unavailableReason: 'disabled' as const, models: [] }),
    }),
  });
  await discovery.probeAll(cfg.localAgents);

  const capturedRequests: Array<{ resumeThreadId?: string; policyUpdateNotice?: string; cwd: string; allowWrite: boolean }> = [];
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async req => {
      capturedRequests.push({
        ...(req.resumeThreadId ? { resumeThreadId: req.resumeThreadId } : {}),
        ...(req.policyUpdateNotice ? { policyUpdateNotice: req.policyUpdateNotice } : {}),
        cwd: req.cwd,
        allowWrite: req.allowWrite,
      });
      return { response: 'resumed ok', durationMs: 1, threadId: req.resumeThreadId ?? 'legacy-thread', continuationMode: 'resumed' };
    },
  });
  await router.start();
  t.after(() => router.stop());

  await h.tool(root, 'local_agent_delegate', {
    category: 'deep',
    description: 'legacy codex resume',
    resume_run_id: legacyRunId,
    prompt: 'Continue read-only inspection',
    run_in_background: false,
  });

  await h.tool(root, 'local_agent_delegate', {
    category: 'deep',
    description: 'legacy codex worktree resume',
    resume_run_id: legacyWtRunId,
    prompt: 'Continue in recreated worktree',
    run_in_background: false,
  });

  assert.equal(capturedRequests.length, 2);
  const reqA = capturedRequests[0]!;
  assert.equal(reqA.resumeThreadId, 'legacy-thread-1');
  assert.equal(reqA.allowWrite, false);
  assert.ok(reqA.policyUpdateNotice, 'legacy persisted Codex run resume must receive policyUpdateNotice on boundary/approval/readPaths drift');
  assert.match(reqA.policyUpdateNotice!, /Execution policy: READ-ONLY/);
  assert.match(reqA.policyUpdateNotice!, /Approval policy updated to: auto\./);
  assert.match(reqA.policyUpdateNotice!, /Earlier additional read-only paths outside the workspace are no longer permitted\./);

  const reqB = capturedRequests[1]!;
  assert.equal(reqB.resumeThreadId, 'legacy-thread-wt');
  assert.equal(reqB.allowWrite, true);
  assert.notEqual(reqB.cwd, oldWtPath);
  assert.ok(reqB.policyUpdateNotice, 'legacy persisted Codex run with recreated worktree must receive cwd drift notice');
  assert.match(reqB.policyUpdateNotice!, new RegExp(`Working directory updated to: ${reqB.cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
  await router.stop();
});

test('read-only coordinator analysis keeps progress in the transcript and limits native tool history', async t => {
  const f = await fixture(t, 'phased');
  const result = await createCodexAdapter().executeTurn({
    agent: 'codex', command: f.command, cwd: f.cwd, cliModel: 'model', allowWrite: false,
    prompt: 'Inspect', coordinatorAnalysis: true, timeoutMs: 5000, signal: f.controller.signal,
    onEvent: e => f.events.push(e),
  });
  assert.equal(result.response, 'two');
  assert.ok(f.events.some(e => e.transcript?.kind === 'message' && e.transcript.text === 'part'));
  const thread = (await f.frames()).find(m => m.method === 'thread/start').params;
  assert.equal(thread.config.tool_output_token_limit, 4096);
  assert.equal(thread.sandbox, 'read-only');
});

test('analysis limit preserves MCP settings on resume, unphased output and stricter native limits', async t => {
  const f = await fixture(t, 'phased-no-final');
  const r = await f.run({ coordinatorAnalysis: true, resumeThreadId: 'old', bridgeServerName: 'dsh',
    bridgeServerConfig: { command: 'bridge' } });
  assert.equal(r.response, 'part\n\ntwo');
  const thread = (await f.frames()).find(m => m.method === 'thread/resume').params;
  assert.deepEqual(thread.config, { 'mcp_servers.dsh_3.command': 'bridge', tool_output_token_limit: 4096 });
  for (const [mode, opts] of [
    ['small-limit', { coordinatorAnalysis: true }],
    ['phased', { coordinatorAnalysis: true, allowWrite: true }],
    ['phased', {}],
  ] as const) {
    const other = await fixture(t, mode);
    assert.equal((await other.run(opts)).response, 'part\n\ntwo');
    assert.equal((await other.frames()).find(m => m.method === 'thread/start').params.config, undefined);
  }
});
