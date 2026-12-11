import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { extractCodexDefaultServiceTier, runCodexRpcTask, type CodexLiveTurnHandle, type CodexRpcExecutionRequest } from '../src/adapter/dsh/local-agent-codex-rpc.ts';
import type { LocalAgentStreamEvent } from '../src/adapter/dsh/local-agent-executor.ts';

const server = String.raw`
const fs = require('node:fs');
const mode = fs.readFileSync('mode', 'utf8');
if (process.argv[2] !== 'app-server') process.exit(17);
fs.writeFileSync('pid', String(process.pid));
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
  item('item/completed','a','agentMessage',{text:'part'});
  notify('item/agentMessage/delta',{itemId:'b',delta:'two'});
  item('item/completed','b','agentMessage',{});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:11,cachedInputTokens:5,outputTokens:3}}});
  finish('completed');
}
let resumes = 0, replies = 0;
const requests = ['item/commandExecution/requestApproval','item/fileChange/requestApproval',
  'mcpServer/elicitation/request','item/tool/requestUserInput','unknown'];
require('node:readline').createInterface({input:fs.createReadStream(null, { fd: 0, autoClose: false })}).on('line', line => {
  const {method,params,id} = JSON.parse(line);
  fs.appendFileSync('frames', line + '\n');
  const ok = result => send({id,result});
  const error = message => send({id,error:{code:-32600,message}});
  switch (method) {
    case 'initialize': if (mode !== 'hang') ok({}); break;
    case 'initialized': break;
    case 'config/read': ok({config:{service_tier:'priority',mcp_servers:{dsh:{command:'mine'},dsh_2:{}}}}); break;
    case 'thread/resume':
      if (++resumes === 1 && mode === 'archived') return error('thread old is archived');
      if (mode === 'missing') return error('no rollout found for thread id old');
      if (mode === 'busy') return error('thread old already has an active writer');
    case 'thread/start':
      notify('thread/started', {thread:{id:'thread'}});
      ok({thread:{id:'thread'}}); break;
    case 'thread/unarchive': ok({}); break;
    case 'mcpServerStatus/list':
      ok({data:[{name:'dsh_3',runtimeStatus:mode === 'bridge-fail' ? 'failed' : 'connected'}]}); break;
    case 'turn/start':
      ok({turn:{id:'turn'}});
      if (mode === 'ignore-term') { setInterval(() => {}, 5000); break; }
      if (mode === 'live') break;
      if (mode === 'failed') return finish('failed','quota exhausted');
      if (mode === 'approvals') {
        requests.forEach((method,id) => send({method,id,params:{}}));
      } else transcript();
      break;
    case 'turn/steer': if (params.input[0].text === 'reject') error('already finishing'); else ok({}); break;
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
    cwd, controller, events,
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
  assert.deepEqual(frames[0].params, { clientInfo: {name:'dsh-octopus',version:'2.1.0'}, capabilities:{} });
  assert.deepEqual(frames[3].params, { cwd:f.cwd,model:'model',sandbox:'read-only',approvalPolicy:'never',
    developerInstructions:'DSH capabilities on dsh_3: lookup.', config:{'mcp_servers.dsh_3.command':'bridge','mcp_servers.dsh_3.args':['run']} });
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
  const run = f.run({ resumeThreadId:'old', developerInstructions:'rules', policyUpdateNotice:'policy', fallbackHistoryPrompt:'history plus hello' });
  if (mode === 'busy') await assert.rejects(run,/active writer/);
  else assert.equal((await run).continuationMode, mode === 'missing' ? 'restarted_with_history' : 'resumed');
  const calls = (await f.frames()).slice(3);
  assert.deepEqual(calls.map(c => c.method), mode === 'busy' ? ['thread/resume']
    : mode === 'missing' ? ['thread/resume','thread/start','turn/start'] : ['thread/resume','thread/unarchive','thread/resume','turn/start']);
  assert.equal(calls[0].params.developerInstructions, undefined);
  if (mode === 'archived') assert.deepEqual(calls[1].params,{threadId:'old'});
  if (mode === 'missing') assert.equal(calls[1].params.developerInstructions, 'rules');
  if (mode !== 'busy') assert.equal(calls.at(-1).params.input[0].text, mode === 'missing' ? '[Execution Policy Update]\npolicy\n\nhistory plus hello' : '[Execution Policy Update]\npolicy\n\nhello');
});

test('required bridge failure prevents turn/start', async t => {
  const f = await fixture(t,'bridge-fail');
  await assert.rejects(f.run({bridgeServerName:'dsh',bridgeServerConfig:{url:'http://bridge'},requireBridgeConnected:true}),/dsh_3: failed/);
  assert.ok(!(await f.frames()).some(m => m.method === 'turn/start'));
  await f.assertExited();
});

test('server requests always receive a correlated safe reply', async t => {
  const f = await fixture(t, 'approvals');
  await f.run();
  const replies = (await f.frames()).filter(m => !m.method);
  assert.deepEqual(replies.map(m => m.id), [0,1,2,3,4]);
  assert.deepEqual(replies.map(m => m.result ?? m.error.code), [{decision:'decline'},{decision:'decline'},{action:'cancel'},{answers:{}},-32601]);
});

test('live steer and interrupt only target the active turn', async t => {
  const f = await fixture(t,'live');
  const handle = Promise.withResolvers<CodexLiveTurnHandle>();
  const run = f.run({ onHandleReady:handle.resolve });
  const h = await handle.promise;
  assert.equal(f.events[0]?.kind, 'meta');
  assert.equal(f.events[0]?.threadId, 'thread');
  assert.equal(await h.steer('more'),true);
  assert.equal(await h.steer('reject'),false);
  await h.interrupt();
  await assert.rejects(run,/interrupted/);
  assert.equal(await h.steer('late'),false);
  await h.interrupt();
  const live = (await f.frames()).slice(-3);
  assert.deepEqual(live[0].params,{threadId:'thread',expectedTurnId:'turn',input:[{type:'text',text:'more',text_elements:[]}]});
  assert.deepEqual(live[2].params,{threadId:'thread',turnId:'turn'});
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
  assert.equal(await handle?.steer('late'),false);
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
