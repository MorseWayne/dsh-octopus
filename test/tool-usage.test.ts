import assert from 'node:assert/strict';
import test from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { SessionId } from '@deepseek-ai/dsh-session';
import { NativeHarness, route } from './helpers.ts';
import { readUsage, registerUsage } from '../src/adapter/dsh/tool-usage.ts';
import { startLocalAgentCapabilityBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import { createDefaultHostCapabilitiesConfig } from '../src/core/host-tool-policy.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';
import { localAgentHostToolsRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { fetchToolUsage } from '../src/ui/host-tools-client.ts';

const name = 'test_search';
const tool = () => defineTool({
  name, description: name, parameters: { q: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
  execute: async () => 'private result',
});

test('host usage counts true turns, aggregates same-directory coordinator sessions and never exposes arguments', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  ctx.tools.register(tool());
  const owner = await h.lead();
  const call = async (agent = owner) => {
    h.adapter.callToolOnNextRequest(agent.id, name, { q: 'private query' });
    await h.drive(agent, 'start');
  };
  await call();
  await h.drive(owner, 'empty');
  const handle = await registerUsage(ctx);
  const undo = ctx.tools.guard(exec => exec.name === name ? 'denied' : undefined);
  await call();
  undo();
  const query = { range: 'session', source: 'main', name } as const;
  const usage = () => readUsage(ctx, handle, owner, query, h.signals.signal);
  const first = await usage();
  assert.equal(first.turns, 3);
  assert.equal(first.tools[0]!.turns, 2);
  assert.equal(first.tools[0]!.calls, 2);
  assert.equal(first.tools[0]!.failed, 1);
  assert.equal(first.tools[0]!.success, 1);
  assert.doesNotMatch(JSON.stringify(first), /private|denied/);
  const otherDir = await h.tempDir();
  for (const [id, cwd, preset] of [['included', h.directory, 'octopus-coordinator'],
    ['excluded', otherDir, 'octopus-coordinator'], ['standard', h.directory, 'standard']] as const) {
    const next = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd, agentPreset: preset },
      agentOptions: route('strong') });
    await call(next.agent);
    if (id === 'included') await next.dispose();
    else h.handles.push(next);
  }
  assert.equal(ctx.agents.get(SessionId('included')), undefined);
  const week = await readUsage(ctx, handle, owner, { ...query, range: '7' }, h.signals.signal);
  assert.equal(week.partial, false);
  assert.equal(week.sessions, 2);
  assert.equal(week.tools[0]!.calls, 3);
  assert.equal(week.details!.daily.reduce((a,b) => a+b, 0), 3);
  assert.deepEqual(await usage(), first);
  const endpoint = localAgentHostToolsRoute(() => assert.fail(), undefined,
    async id => id === owner.id ? usage() : undefined);
  const environment = { pageOrigin: 'https://host', baseURI: 'https://host/',
    fetch: async (url: URL | RequestInfo) => endpoint.fetch(new Request(url)) };
  assert.deepEqual(await fetchToolUsage(owner.id, query, { environment }), first);
  assert.equal(await fetchToolUsage('other', query, { environment }), undefined);
  assert.equal((await endpoint.fetch(new Request('https://host/?exposure=test&usage=invalid'))).status, 400);
});

test('bridge records the resolved tool once, preserves caller separation, and paginates without model messages', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const owner = await h.lead();
  ctx.tools.register(tool());
  const net = memoryNetwork(t);
  const handle = await registerUsage(ctx);
  const stats = (source: 'main' | 'codex' | 'agy' | 'all', offset = 0) =>
    readUsage(ctx, handle, owner, { source, range: 'session', name, offset }, h.signals.signal);
  assert.equal((await stats('codex')).workerSince, null);
  for (const executor of ['codex', 'agy']) {
    const bridge = await startLocalAgentCapabilityBridge({ executor, ctx, agent: owner,
      policy: { ...createDefaultHostCapabilitiesConfig(), allowedTools: [name] }, readOnlyRun: true });
    const http = bridge.toAcpMcpServer({ preferHttp: true });
    assert.ok('url' in http);
    const options = { port: Number(new URL(http.url).port), headers: { authorization: http.headers[0]!.value } };
    bridge.startUsage?.();
    for (let i = 0; i < 6; i++) {
      const params = i % 2 ? { name } : { name: 'dsh_call_tool', arguments: { name } };
      const r = await net.post({ jsonrpc: '2.0', id: i, method: 'tools/call', params }, options);
      assert.equal(r.value.result.isError, false);
    }
    await bridge.dispose();
  }
  assert.equal((await stats('main')).tools.length, 0);
  assert.equal((await stats('codex')).tools[0]?.calls, 6);
  assert.equal((await stats('agy')).tools[0]?.turns, 1);
  const all = await stats('all');
  assert.equal(all.turns, 2);
  assert.equal(all.tools[0]?.success, 12);
  assert.equal(all.details?.next, 10);
  assert.equal((await stats('all', 10)).details?.records.length, 2);
  assert.equal(owner.session.requestHeader(), undefined);
});

test('switching the main model separates native and AGY counts without counting the bridge twice', async t => {
  const { PROVIDER_ID } = await import('../src/core/agy-types.ts');
  const { OfflineAdapter } = await import('./helpers.ts');
  const { recordPublication, exposureHistory } = await import('../src/adapter/dsh/tool-usage.ts');
  const { previewCoordinatorBridge } = await import('../src/adapter/engines/agy/mcp/display.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const agy = new OfflineAdapter();
  ctx.llm.registerAdapter([PROVIDER_ID], agy);
  const handle = await registerUsage(ctx);
  const owner = await h.lead();
  ctx.tools.register(tool());
  h.adapter.callToolOnNextRequest(owner.id, name);
  await h.drive(owner, 'first');
  owner.model.select({ provider: PROVIDER_ID, model: 'strong' });
  agy.callToolOnNextRequest(owner.id, name);
  await h.drive(owner, 'second');
  const display = previewCoordinatorBridge([{ name }]).display;
  recordPublication(ctx, owner, display);
  const read = (engine: 'native' | 'agy' | 'all') => readUsage(ctx, handle, owner,
    { range: 'session', source: 'main', engine, name }, h.signals.signal);
  for (const engine of ['agy', 'native'] as const) {
    const single = await read(engine);
    assert.equal(single.turns, 1);
    assert.equal(single.tools[0]?.calls, 1);
    assert.equal(single.details?.records[0]?.engine, engine);
  }
  assert.equal((await read('all')).tools[0]?.calls, 2);
  const history = await exposureHistory(owner, handle.stateOf(owner.session), previewCoordinatorBridge, ctx);
  assert.equal(history?.replay, false);
  assert.equal(history?.previousEngine, 'native');
  assert.equal(history?.engine, 'agy');
  assert.equal(history?.after.gateways, 2);
});

test('only proven cold checkpoints serve aggregate usage, while details, changed revisions and stale rows use exact reads', async t => {
  const { registerUsageSummary } = await import('../src/adapter/dsh/tool-usage.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  h.fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-storage')).default));
  h.fibers.push(await ctx.plugin(await import('@deepseek-ai/dsh-storage-json'), { root: await h.tempDir() }));
  h.fibers.push(await ctx.plugin(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' }));
  h.fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-session-projection-cache')).SessionProjectionCache,
    { writeEveryEvents: 200, writeIntervalMs: 5000 }));
  ctx.tools.register(tool());
  const handle = await registerUsage(ctx);
  await registerUsageSummary(ctx, handle);
  const owner = await h.lead();
  const id = SessionId('checkpoint-worker');
  const worker = await ctx.agents.create({ sessionId: id, meta: { cwd: h.directory, agentPreset: 'octopus-coordinator' },
    agentOptions: route('strong') });
  h.adapter.callToolOnNextRequest(id, name, { q: 'private query' });
  await h.drive(worker.agent, 'go');
  const { workerUsage } = await import('../src/adapter/dsh/tool-usage.ts');
  const bridge = workerUsage(ctx, worker.agent, 'codex')!;
  bridge.result('external_search', Date.now(), false);
  await ctx.sessionProjectionCache.write(worker.agent.session);
  const summary = ctx.sessionData.getStatesFromCache(worker.agent.session.header, ['octopus.usageSummary']);
  assert.ok(summary);
  assert.doesNotMatch(JSON.stringify(summary), /private query|private result/);
  await worker.dispose();
  const read = (range: '7' | '30', details = false) =>
    readUsage(ctx, handle, owner, { range, source: 'all', ...(details && { name }) }, h.signals.signal);
  const observe = t.mock.method(ctx.sessionQuery, 'observeSession');
  const first = await read('7');
  assert.equal(first.tools[0]?.success, 1);
  assert.equal(first.tools.find(row => row.name === 'external_search')?.success, 1);
  assert.equal(observe.mock.callCount(), 1);
  assert.deepEqual(await read('30'), first);
  assert.equal(observe.mock.callCount(), 1);
  assert.equal((await read('7', true)).details?.records.length, 1);
  assert.equal(observe.mock.callCount(), 2);
  const invalid = t.mock.method(ctx.sessionData, 'getStatesFromCache', () => ({ ...summary, asOfSeq: -1 }));
  assert.deepEqual(await read('7'), first);
  assert.equal(observe.mock.callCount(), 3);
  invalid.mock.restore();
  const reopened = await ctx.agents.resume({ resumeSessionId: id, agentOptions: route('strong') });
  h.adapter.callToolOnNextRequest(id, name, { q: 'new' });
  await h.drive(reopened.agent, 'more');
  await ctx.sessionProjectionCache.write(reopened.agent.session);
  await reopened.dispose();
  assert.equal((await read('7')).tools[0]?.success, 2);
  assert.equal(observe.mock.callCount(), 4);
});

test('official domain stores compact bridge pages without appending DSH events, reopens and deletes by binding', async t => {
  const { bridgeUsage } = await import('../src/adapter/dsh/bridge-usage.ts');
  const { SessionBindings } = await import('../src/adapter/dsh/session-binding.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const ctx = h.ctx;
  const root = await h.tempDir();
  h.fibers.push(await ctx.plugin((await import('@deepseek-ai/dsh-storage')).default));
  h.fibers.push(await ctx.plugin(await import('@deepseek-ai/dsh-storage-json'), { root }));
  h.fibers.push(await ctx.plugin(await import('@deepseek-ai/dsh-storage-domain'), { backend: 'json' }));
  const owner = await h.lead();
  await h.drive(owner, 'private seed');
  const binding = new SessionBindings(ctx).capture(owner.id)!;
  assert.ok(binding);
  const before = await owner.session.readEvents();
  const mount = async () => {
    let stats!: NonNullable<ReturnType<typeof bridgeUsage>>;
    let read!: (offset?: number) => ReturnType<typeof readUsage>;
    const fiber = await ctx.plugin({ name: 'test-usage', inject: ['agents'], async apply(child: typeof ctx) {
      const handle = await registerUsage(child);
      stats = bridgeUsage(child)!;
      read = (offset = 0) => readUsage(child, handle, owner,
        { source: 'codex', name, range: 'session', offset }, h.signals.signal);
    } });
    return { stats, fiber, read };
  };
  const first = await mount();
  const a = first.stats.worker(owner, 'codex')!;
  const b = first.stats.worker(owner, 'codex')!;
  b.start();
  const start = Date.now() - 512;
  for (let i = 0; i < 260; i++) a.result(name, start + i, i % 2 === 0);
  const stats = await first.read(250);
  assert.equal(stats.turns, 2);
  assert.equal(stats.tools[0]?.calls, 260);
  assert.equal(stats.tools[0]?.failed, 130);
  assert.equal(stats.details?.records.length, 10);
  assert.equal(stats.partial, false);
  assert.deepEqual(await owner.session.readEvents(), before);
  await first.fiber.dispose();
  const second = await mount();
  assert.deepEqual(await second.read(250), stats);
  const other = { ...binding, header: { ...binding.header, createdAt: binding.header.createdAt + 1 } };
  second.stats.forget(other);
  assert.deepEqual(await second.read(250), stats);
  const stale = second.stats.worker(owner, 'agy')!;
  stale.start();
  second.stats.forget(binding);
  stale.result(name, Date.now(), false);
  await second.fiber.dispose();
  const third = await mount();
  assert.equal((await third.read()).turns, 0);
  await third.fiber.dispose();
});

test('an unavailable optional domain leaves main statistics intact and reports partial worker data', async t => {
  const { workerUsage } = await import('../src/adapter/dsh/tool-usage.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const ctx = h.ctx;
  const owner = await h.lead();
  const handle = await registerUsage(ctx);
  workerUsage(ctx, owner, 'codex')!.result(name, Date.now(), false);
  const read = (source: 'main' | 'codex') => readUsage(ctx, handle, owner,
    { source, range: 'session' }, h.signals.signal);
  assert.equal((await read('main')).partial, false);
  const workers = await read('codex');
  assert.equal(workers.partial, true);
  assert.equal(workers.tools[0]?.success, 1);
});
