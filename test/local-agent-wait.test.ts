import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { TeamRouter } from '../src/index.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { apply as mount } from '../src/adapter/dsh/coordinator-preset.ts';
import { AcpAdapter } from '../src/adapter/engines/agy/provider/adapter.ts';
import { detectContinuation } from '../src/adapter/engines/agy/provider/continuation.ts';
import { AcpRunStore, type AcpRunRecording } from '../src/adapter/engines/agy/provider/run-store.ts';
import { ReverseMcpBridge } from '../src/adapter/engines/agy/mcp/server.ts';
import { LOCAL_WAIT_MS, MAX_WAIT_TURNS, waitForLocalTurns } from '../src/adapter/dsh/local-agent-wait.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig,
  resolvePermittedBridgeToolNames } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { NativeHarness, text } from './helpers.ts';

const name = 'local_agent_wait';
const user = () => createUserMessage({ source: { kind: 'user' }, content: text('new direction') });
const notice = () => createUserMessage({ source: { kind: 'octopus-integration-result', form: 'notice', summary: 'review' },
  content: text('private notice') });
const key = (run_id: string, turn = 1) => ({ run_id, turn });
const ready = (runId: string, status: string) => ({ status: 'ready', turns: [{ runId, turn: 1, status }] });

async function fixture(t: TestContext, installed?: string) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  const { ctx } = h;
  const finish = Promise.withResolvers<void>();
  t.after(async () => { finish.resolve(); await h.close(); });
  if (installed) {
    const host = createRequire(installed);
    h.fibers.push(await ctx.plugin(host('@deepseek-ai/dsh-goal').default));
    h.fibers.push(await ctx.plugin(host('@deepseek-ai/dsh-goal-round-driver')));
    h.fibers.push(await ctx.plugin(host('@deepseek-ai/dsh-plan-mode').default, { section: 'Read-only investigation.' }));
  }
  const selected = new WeakSet<object>();
  ctx.provide('agentPresets', {
    composedPreset: (view: object) => selected.has(view) ? COORDINATOR_PRESET : 'standard',
    presetForSession: () => null,
    serviceFor: () => installed ? ctx.get('planMode') : { get: () => ({ active: true }) },
  });
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'read-only',
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } };
  const adapterRegistry = new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe() { return { id: 'codex', label: 'Codex', enabled: true, available: true, signedIn: true,
      probedAt: Date.now(), models: [{ id: 'gpt-6.2-sol', label: 'fixture', efforts: ['high', 'low'] }] }; },
    async executeTurn(req) {
      assert.equal(req.allowWrite, false);
      await finish.promise;
      return { durationMs: 1, response: 'unique-worker-body', threadId: 'fixture-thread' };
    },
  }]);
  let router!: TeamRouter;
  h.routerFiber = await ctx.plugin({ inject: ['agents', 'tools', 'llm'], async apply(view) {
    router = new TeamRouter(view, { routing: createVolatile(cfg), stateDir: join(h.directory, 'state') }, { adapterRegistry });
    await router.start();
  } });
  const handle = await ctx.agents.create({ sessionId: SessionId('coordinator'),
    meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET }, agentOptions: { provider: 'offline', model: 'fast' },
    setup: async view => { selected.add(view); mount(view); },
  });
  h.handles.push(handle);
  const owner = handle.agent;
  const { tracker } = router.localAgents;
  const start = (sessionId: string = owner.id, background = true) =>
    tracker.start({ sessionId, background, category: 'code-review', description: 'fixture', readOnly: true });
  const wait = (...turns: ReturnType<typeof key>[]) => h.tool(owner, name, { turns });
  return { h, owner, start, tracker, wait, finish, tools: router.localAgents };
}

test('real coordinator step stays in one call until delivery, with one notice and reusable result', { timeout: 5000 }, async t => {
  const { h, owner, tracker, finish } = await fixture(t);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate',
    { category: 'code-review', description: 'inspect', prompt: 'inspect', worktree: false });
  const listening = Promise.withResolvers<void>();
  const subscribe = tracker.subscribe.bind(tracker);
  t.mock.method(tracker, 'subscribe', listener => { listening.resolve(); return subscribe(listener); });
  h.adapter.callToolOnNextRequest(owner.id, name, { turns: [key(runId)] });
  const drive = h.drive(owner, 'wait on the review', 2);
  await listening.promise;
  owner.inject(createUserMessage({ source: { kind: 'tool-registry' }, content: text('catalog') }));
  tracker.updateMeta(runId, { model: 'progress' });
  await setImmediate();
  assert.equal(h.requests(owner).length, 1);
  finish.resolve();
  await drive;
  const messages = JSON.stringify(h.requests(owner)[1]!.messages);
  assert.match(messages, /ready/);
  assert.equal(messages.split('unique-worker-body').length, 2);
  assert.equal((await h.tool<{ response: string }>(owner, 'local_agent_result', key(runId))).response, 'unique-worker-body');
});

test('DSH steering and tool cancellation interrupt the wait while the same background worker continues', { timeout: 5000 }, async t => {
  const { h, owner, tracker, finish } = await fixture(t);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate',
    { category: 'code-review', description: 'inspect', prompt: 'inspect', worktree: false });
  const subscribe = tracker.subscribe.bind(tracker);
  let listening = Promise.withResolvers<void>();
  t.mock.method(tracker, 'subscribe', listener => { listening.resolve(); return subscribe(listener); });
  for (const interrupt of ['steer', 'cancel', 'finish']) {
    listening = Promise.withResolvers<void>();
    h.adapter.callToolOnNextRequest(owner.id, name, { turns: [key(runId)] });
    owner.followup(user());
    await listening.promise;
    assert.ok(tracker.isLiveTurn(runId, 1));
    if (interrupt === 'steer') owner.steer(user());
    if (interrupt === 'cancel') owner.cancel({ kind: 'user' });
    if (interrupt === 'finish') finish.resolve();
    await owner.whenIdle();
    if (interrupt === 'steer') assert.match(JSON.stringify(h.requests(owner).at(-1)!.messages), /user_input/);
    assert.equal(tracker['listeners'].size, 0);
  }
  assert.equal(tracker.turnResult(runId, 1)?.status, 'completed');
});

test('a foreground run resumed in the background is waitable only by its new receipt', async t => {
  const { h, owner, wait, finish, tools } = await fixture(t);
  finish.resolve();
  const args = { category: 'code-review', description: 'inspect', prompt: 'inspect', worktree: false };
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', { ...args, run_in_background: false });
  await assert.rejects(wait(key(runId)), /unavailable/);
  await h.tool(owner, 'local_agent_delegate', { ...args, resume_run_id: runId });
  assert.deepEqual(await wait(key(runId, 2)), { status: 'ready', turns: [{ runId, turn: 2, status: 'completed' }] });
  await assert.rejects(wait(key(runId)), /unavailable/);
  await h.idle(owner);
  assert.deepEqual(await tools.resumeRunFromUi(runId, 'sidebar'), { ok: true, runId, turn: 3 });
  assert.equal(tools.tracker.get(runId)?.background, false);
  await assert.rejects(wait(key(runId, 3)), /unavailable/);
});

test('selection is exact, bounded, all-or-nothing and coordinator-only', async t => {
  const { h, owner, start, tracker, wait } = await fixture(t);
  const other = await h.lead();
  const id = start();
  tracker.finish(id, { phase: 'completed', response: 'secret' });
  assert.deepEqual(await wait(key(id)), ready(id, 'completed'));
  const foreign = start(other.id);
  for (const selection of [[], [key(id), key(id)], [key(id, 0)], [key(id, Number.MAX_SAFE_INTEGER + 1)],
    Array.from({ length: MAX_WAIT_TURNS + 1 }, (_, i) => key(String(i)))]) {
    await assert.rejects(wait(...selection), /Select/);
  }
  for (const invalid of [key(foreign), key('missing'), key(start(owner.id, false)), key(start(), 2)]) {
    await assert.rejects(wait(key(id), invalid), /Background turn unavailable in this session/);
  }
  await assert.rejects(h.tool(owner, name, { turns: [key(foreign)] }, other), /live Octopus coordinator/);
  assert.equal(resolvePermittedBridgeToolNames([name], { ...createDefaultHostCapabilitiesConfig(), allowedTools: [name] }, true).size, 0);
  tracker.prepareResume(id, 'new');
  await assert.rejects(wait(key(id)), /unavailable/);
  const pending = wait(key(id, 2));
  tracker.delete(id);
  await assert.rejects(pending, /unavailable/);
});

test('subscribe then recheck closes the finish race, concurrent waits keep their exact turns', async t => {
  const { tracker, start, wait } = await fixture(t);
  const a = start(), b = start();
  const subscribe = tracker.subscribe.bind(tracker);
  t.mock.method(tracker, 'subscribe', listener => {
    tracker.finish(a, { phase: 'failed', error: 'private error' });
    return subscribe(listener);
  }, { times: 1 });
  assert.deepEqual(await wait(key(a)), ready(a, 'failed'));
  const c = start();
  const both = wait(key(c), key(b)), single = wait(key(b));
  tracker.finish(b, { phase: 'killed' });
  tracker.prepareResume(b, 'next');
  assert.deepEqual(await both, ready(b, 'killed'));
  assert.deepEqual(await single, ready(b, 'killed'));
  assert.ok(tracker.isLiveTurn(c, 1));
});

test('queued and incoming user input wins over notices and completion without consuming either queue', async t => {
  const { h, owner, tracker, start, wait } = await fixture(t);
  const id = start();
  const first = wait(key(id));
  (await h.lead()).inject(user());
  owner.inject(notice());
  assert.deepEqual(await first, { status: 'notice' });
  assert.deepEqual(await wait(key(id)), { status: 'notice' });
  owner.inbox.append('next-turn', user());
  assert.match(JSON.stringify(await wait(key(id))), /user_input.*Yield now/);
  assert.equal(owner.inbox.nextTurn.length, 1);
  assert.equal(owner.inbox.nextStep.length, 1);
  owner.inbox.clear();
  const second = wait(key(id));
  tracker.finish(id, { phase: 'completed', response: 'done' });
  owner.inject(notice());
  owner.inject(user());
  assert.deepEqual(await second, { status: 'user_input' });
  assert.equal(owner.inbox.nextStep.length, 2);
});

test('one deadline, no periodic reads, abort and lifetime cleanup leave the turn alone', async t => {
  const { h, tools, owner, start, tracker, wait } = await fixture(t);
  const id = start(), target = key(id);
  tracker.appendEvent(id, 'tool', 'Read config', 'private tool output');
  tracker.setPhase(id, 'running', 'Checking routes', false);
  const snapshot = tracker.get(id, false)!;
  const live = { runId: id, turn: 1, status: 'running', progress: {
    updatedAt: snapshot.updatedAt, phaseDetail: 'Checking routes',
    lastEvent: { at: snapshot.events.at(-1)!.at, kind: 'tool', summary: 'Read config' },
  } };
  assert.deepEqual(await h.tool(owner, 'local_agent_result', target), live);
  const reads = t.mock.method(tracker, 'backgroundTurnPhase');
  const listeners = tracker['listeners'].size;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const pending = wait(target);
  t.mock.timers.tick(LOCAL_WAIT_MS - 1);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(tracker['listeners'].size, listeners + 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { status: 'timeout', turns: [live] });
  t.mock.timers.reset();
  const controller = new AbortController();
  const direct = () => waitForLocalTurns(owner, tracker, [target], controller.signal);
  const interrupted = direct();
  controller.abort(new Error('host stopped'));
  await assert.rejects(interrupted, /host stopped/);
  await assert.rejects(direct(), /host stopped/);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const released = wait(target);
  tools.forget(owner);
  await assert.rejects(released, { name: 'AbortError' });
  assert.ok(tracker.isLiveTurn(id, 1));
  assert.equal(tracker['listeners'].size, listeners);
  await h.unloadRouter();
});

test('timeout samples each selected turn at the deadline and bounds event summaries', async t => {
  const { tracker, start, wait } = await fixture(t);
  const a = start(), b = start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = wait(key(a), key(b));
  tracker.appendEvent(b, 'tool', '😀'.repeat(80), 'private details');
  tracker.flushToDisk();
  t.mock.timers.tick(LOCAL_WAIT_MS);
  const result = await pending as { status: string; turns: { runId: string; progress: { lastEvent: { summary: string } } }[] };
  t.mock.timers.reset();
  assert.equal(result.status, 'timeout');
  assert.deepEqual(result.turns.map(turn => turn.runId), [a, b]);
  assert.match(result.turns[1]!.progress.lastEvent.summary, /^😀+…$/u);
  assert.doesNotMatch(JSON.stringify(result), /private details/);
});

test('unloading the plugin interrupts a pending call immediately', async t => {
  const { h, start, wait, tracker } = await fixture(t);
  const pending = wait(key(start()));
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await h.unloadRouter();
  await rejected;
  assert.equal(tracker['listeners'].size, 0);
});

const installed = process.env.DSH_TEST_CLI_PACKAGE;
test('installed Goal driver stays on one active round throughout a real plan-mode wait', {
  skip: !installed && 'Set DSH_TEST_CLI_PACKAGE to the installed DSH package.json', timeout: 6000,
}, async t => {
  const { h, owner, tracker, finish } = await fixture(t, installed);
  const goals = h.ctx.get('goals');
  const plan = h.ctx.get('planMode');
  plan.set(owner, true);
  assert.equal(plan.get(owner).active, true);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate',
    { category: 'code-review', description: 'inspect', prompt: 'inspect', worktree: false });
  const listening = Promise.withResolvers<void>();
  const subscribe = tracker.subscribe.bind(tracker);
  t.mock.method(tracker, 'subscribe', listener => { listening.resolve(); return subscribe(listener); });
  h.adapter.callToolOnNextRequest(owner.id, name, { turns: [key(runId)] });
  const goal = goals.create(owner, { objective: 'Verify the review result', maxGoalRounds: 3 });
  await listening.promise;
  const counts = () => [goals.get(owner).roundsStarted, h.requests(owner).length];
  assert.deepEqual(counts(), [1, 1]);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(owner.status, 'running');
  assert.equal(goals.get(owner).activation, 'armed');
  assert.equal(goals.get(owner).phase, 'active');
  assert.deepEqual(counts(), [1, 1]);
  const response = h.adapter.holdNextRequest(request => request.sessionId === owner.id);
  finish.resolve();
  const request = await response.started;
  assert.match(JSON.stringify(request.messages), /unique-worker-body/);
  assert.deepEqual(counts(), [1, 2]);
  goals.complete(owner, { id: goal.id, revision: goal.revision });
  response.release();
  await h.idle(owner, 2);
  assert.equal(goals.get(owner).phase, 'complete');
  assert.deepEqual(counts(), [1, 2]);
});

test('queued user input opens the very next turn once, steering remains in the current step', async t => {
  const { h, owner, tracker, start } = await fixture(t);
  const id = start();
  for (const steer of [false, true]) {
    const listening = Promise.withResolvers<void>();
    const subscribe = tracker.subscribe.bind(tracker);
    const spy = t.mock.method(tracker, 'subscribe', listener => { listening.resolve(); return subscribe(listener); });
    h.adapter.callToolOnNextRequest(owner.id, name, { turns: [key(id)] });
    const before = h.requests(owner).length;
    owner.followup(user());
    await listening.promise;
    const queued = user(), steering = user();
    owner.followup(queued);
    if (steer) owner.steer(steering);
    await h.idle(owner, before + (steer ? 3 : 2));
    spy.mock.restore();
    const requests = h.requests(owner).slice(before);
    assert.equal(requests.filter(req => req.messages.some(m => m.id === queued.id)).length, 1);
    assert.ok(requests.at(-1)!.messages.some(m => m.id === queued.id));
    if (steer) assert.ok(requests[1]!.messages.some(m => m.id === steering.id));
    assert.equal(owner.session.ownEvents().filter(e => e.type === 'user/message' && e.data.id === queued.id).length, 1);
    assert.ok(tracker.isLiveTurn(id, 1));
  }
});

test('serial DSH batches skip multiple or mixed waits before sleeping, retaining sibling results', async t => {
  const { h, owner, start, tracker } = await fixture(t);
  updateVolatile(h.ctx.agentLoop.config.maxParallelToolCalls, createVolatile(1));
  const turn = key(start());
  const subscribe = t.mock.method(tracker, 'subscribe');
  for (const batch of [[name, name], [name, 'local_agent_result'], ['local_agent_result', name]]) {
    const stream = t.mock.method(h.adapter, 'stream', async function* () {
      for (const [index, tool] of batch.entries()) {
        const id = ToolCallId('call-' + index);
        const args = JSON.stringify(tool === name ? { turns: [turn] } : turn);
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id, name: tool, argumentsDelta: args };
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: tool, arguments: args } };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    }, { times: 1 });
    await h.drive(owner, 'batch');
    stream.mock.restore();
    const receipts = h.requests(owner).at(-1)!.messages.filter(m => m.role === 'tool').slice(-2);
    for (const [i, tool] of batch.entries()) {
      assert.match(JSON.stringify(receipts[i]), tool === name ? /not_waiting.*alone/ : /selecting/);
    }
  }
  assert.equal(subscribe.mock.callCount(), 0);
});

function assertToolIssue(rec: AcpRunRecording, code: string) {
  const reason = rec.finishReason('end_turn');
  assert.equal(reason.kind, 'error');
  assert.equal(reason.failure.code, code);
}

test('a cancelled wait accounts for exactly one suppressed ACP wrapper without claiming success', async () => {
  for (const wrapper of [
    { name: 'mcp_dsh-tools_local_agent_wait' },
    { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'dsh-tools', ToolName: name } },
  ]) {
    const rec = new AcpRunStore().create('owner');
    rec.delegatesMcp = true;
    rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'wait', ...wrapper });
    assert.ok(rec.isSuppressedMcpTool('wait'));
    const cancel = new AbortController();
    const pending = rec.enqueueMcpCall(name, {}, cancel.signal);
    const ordinary = rec.enqueueMcpCall('local_agent_result', {});
    rec.resolveMcpCall(2, { content: [{ type: 'text', text: 'done' }] });
    await ordinary;
    assertToolIssue(rec, 'ACP_TOOL_RESULT_UNKNOWN');
    cancel.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(rec.finishReason('end_turn').kind, 'stop');
    const item = rec.items[1];
    assert.ok(item?.kind === 'mcp-call' && item.call.receipt === 'cancelled');
    rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'another', ...wrapper });
    assertToolIssue(rec, 'ACP_TOOL_RESULT_UNKNOWN');
  }
});

test('cancelling a wait cannot mask missing, aborted or failed ordinary MCP results', async () => {
  const rec = new AcpRunStore().create('owner');
  const cancel = new AbortController();
  const pending = rec.enqueueMcpCall('ordinary', {}, cancel.signal);
  const wait = rec.enqueueMcpCall(name, {}, cancel.signal);
  cancel.abort();
  await Promise.all([assert.rejects(pending), assert.rejects(wait)]);
  assertToolIssue(rec, 'ACP_TOOL_RESULT_UNKNOWN');
  const failed = rec.enqueueMcpCall('ordinary', {});
  rec.resolveMcpCall(2, { content: [], isError: true });
  await failed;
  assertToolIssue(rec, 'ACP_TOOL_INCOMPLETE');
});

// Exercise the HTTP handler in memory (no sockets), ACP tool emission, DSH
// batch and engine turn/end, with scripted ACP and offline responses.
for (const action of ['queue', 'queue with steer', 'queue with late sibling', 'cancel', 'disconnect', 'mixed', 'late sibling'] as const) {
  test('AGY wait after dispatch handles ' + action, { timeout: 5000 }, async t => {
    const { h, owner, start, tracker } = await fixture(t);
    const target = key(start());
    const listening = Promise.withResolvers<void>();
    const subscribe = tracker.subscribe.bind(tracker);
    t.mock.method(tracker, 'subscribe', listener => { listening.resolve(); return subscribe(listener); });
    let rec!: AcpRunRecording;
    const begin = AcpRunStore.prototype.beginHostTurn;
    t.mock.method(AcpRunStore.prototype, 'beginHostTurn', function (this: AcpRunStore, key, turn) {
      begin.call(this, key, turn);
      if (key === owner.id && turn === 1) rec = this.create(key);
    });
    let sibling: ReturnType<AcpRunRecording['enqueueMcpCall']> | undefined;
    const bridge = new ReverseMcpBridge({
      listTools: () => [{ name, description: name, inputSchema: {} }],
      callTool: (tool, args, signal) => {
        const pending = rec.enqueueMcpCall(tool, args, signal);
        if (action === 'mixed') sibling = rec.enqueueMcpCall('local_agent_result', target);
        return pending;
      },
    });
    t.after(() => bridge.dispose());
    const connection = new EventEmitter();
    const send = async (body: object, socket = new EventEmitter()) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...body }))]),
        { url: '/mcp', method: 'POST', headers: { authorization: 'Bearer ' + bridge['token'] } });
      let status = 0, payload = '';
      const res = Object.assign(socket, {
        writeHead(code: number) { status = code; return this; },
        end(text = '') { payload = text; },
      });
      await bridge['handleHttp'](req as never, res as never);
      return { status, payload };
    };
    let response!: ReturnType<typeof send>;
    const adapter = new AcpAdapter({} as never);
    const original = h.adapter.stream.bind(h.adapter);
    t.mock.method(h.adapter, 'stream', async function* (options) {
      if (!response) {
        response = send({ id: 7, method: 'tools/call', params: { name, arguments: { turns: [target] } } }, connection);
      } else {
        const continuation = detectContinuation(options.messages, rec, true);
        if (continuation) adapter['deliverToolResults'](rec, continuation);
        if (!rec.hasPendingUnemittedMcpCall()) return yield* original(options);
      }
      yield* adapter['driveRecording'](rec, rec.cursor, {
        canMirrorNativeTools: true, canDelegateMcpTools: true, isCodeMode: false,
        listMcpTools: () => options.tools,
      }, options.signal);
    });
    owner.followup(user());
    if (action !== 'mixed') await listening.promise;
    if (action === 'mixed' || action === 'late sibling') {
      if (action === 'late sibling') sibling = rec.enqueueMcpCall('local_agent_result', target);
      await h.idle(owner, 1);
      assert.match((await response).payload, /not_waiting.*alone/);
      assert.match(JSON.stringify(await sibling), /selecting/);
      assert.equal(tracker['listeners'].size, 0);
      return;
    }
    const cancel = (requestId: unknown) => send({ method: 'notifications/cancelled', params: { requestId } });
    assert.equal((await cancel('7')).status, 202);
    assert.equal(tracker['listeners'].size, 1);
    if (action === 'queue' || action === 'queue with steer' || action === 'queue with late sibling') {
      const queued = user();
      owner.followup(queued);
      if (action === 'queue with late sibling') {
        sibling = rec.enqueueMcpCall('local_agent_result', target);
        assert.match(JSON.stringify(await sibling), /selecting/);
      }
      if (action === 'queue with steer') owner.steer(createUserMessage({ source: { kind: 'user' }, content: text('urgent steer') }));
      const receipt = JSON.parse((await response).payload);
      assert.match(JSON.stringify(receipt.result), /user_input.*queued/);
      if (action === 'queue with steer') assert.match(JSON.stringify(receipt.result), /urgent steer/);
      await h.idle(owner, action === 'queue' ? 1 : 2);
      assert.ok(h.requests(owner).at(-1)!.messages.some(m => m.id === queued.id));
      const events = owner.session.ownEvents();
      const inputs = events.filter(e => e.type === 'user/message' && e.data.id === queued.id);
      assert.equal(inputs.length, 1);
      const replies = events.filter(e => e.type === 'assistant/message' && e.seq > inputs[0]!.seq);
      assert.equal(replies.length, 1);
      assert.match(JSON.stringify(replies[0]!.data), /Offline completion/);
      if (sibling) assert.equal(events.filter(e => e.type === 'tool/call' && e.data.name === 'local_agent_result').length, 1);
    } else {
      if (action === 'cancel') {
        assert.equal((await cancel(7)).status, 202);
        assert.ok(JSON.parse((await response).payload).error);
      } else {
        connection.emit('close');
        assert.ok(JSON.parse((await response).payload).error);
      }
      await h.idle(owner, 1);
      assert.match(JSON.stringify(h.requests(owner)[0]!.messages), /not_waiting/);
    }
    assert.equal(tracker['listeners'].size, 0);
    assert.ok(tracker.isLiveTurn(target.run_id, 1));
  });
}
