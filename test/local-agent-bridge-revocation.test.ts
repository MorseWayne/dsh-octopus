import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { startLocalAgentCapabilityBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import type { LocalAgentBridgeBinding } from '../src/adapter/dsh/local-agent-executor.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';
import { NativeHarness } from './helpers.ts';

function client(net: ReturnType<typeof memoryNetwork>, bridge: LocalAgentBridgeBinding) {
  const http = bridge.toAcpMcpServer({ preferHttp: true });
  assert.ok('url' in http);
  const options = { port: Number(new URL(http.url).port), headers: { authorization: http.headers[0]!.value } };
  let id = 0;
  const rpc = async (method: string, params = {}) =>
    (await net.post({ jsonrpc: '2.0', id: ++id, method, params }, options)).value.result;
  const call = (name: string) => rpc('tools/call', { name });
  const lazy = (name: string) => rpc('tools/call', { name: 'dsh_call_tool', arguments: { name } });
  const list = async () => (await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name);
  return { call, lazy, list };
}

const query = (name: string, body: (signal: AbortSignal) => Promise<string>) => defineTool({
  name, description: name, parameters: {}, execute: (_, exec) => body(exec.signal),
  output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
});

const policy = () => ({ ...createDefaultHostCapabilitiesConfig(), allowedTools: ['lookup', 'keep'] });
const effects = (host: NativeHarness) => host.ctx.fiber.getEffects().map(e => e.label).filter(label =>
  ['ctx.on("tools/change")', 'ctx.on("loader/volatile-update")', 'ctx.on("agent/disposed")', 'ctx.on("session/event")'].includes(label)).sort();

for (const id of ['codex', 'agy'] as const) test(id + ' shared bridge narrows direct and on-demand tools across settings updates', { timeout: 5000 }, async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  const owner = await host.lead();
  const net = memoryNetwork(t);
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.hostCapabilities = policy();
  const entered = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  for (const [index, name] of ['web_fetch', 'lookup', 'keep', 'new_tool', 'mnemon_recall'].entries()) {
    owner.ctx.tools.register(query(name, async signal => {
      calls.push(name);
      if (entered[index]) {
        entered[index].resolve(signal);
        await release.promise;
        if (index) throw new Error('withheld diagnostic');
        return 'withheld result';
      }
      return name;
    }));
  }
  const opened = Promise.withResolvers<LocalAgentBridgeBinding>();
  const finish = Promise.withResolvers<void>();
  const adapterRegistry = new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS[id],
    async probe() { return { id, label: id, available: true, enabled: true, probedAt: 1,
      models: [{ id: 'fixture', label: 'fixture', efforts: [] }] }; },
    async executeTurn(request) {
      opened.resolve(request.capabilityBridge!);
      await finish.promise;
      return { durationMs: 1, response: 'done' };
    },
  }]);
  const tools = new LocalAgentTools(host.ctx, { config: () => routing, root: agent => agent === owner }, { adapterRegistry });
  const before = effects(host);
  const run = await tools.startRunFromUi({ agent: id, sessionId: String(owner.id), category: 'scout',
    prompt: 'test', requiresMcpBridge: true });
  assert.ok(run.ok, JSON.stringify(run));
  try {
    const bridge = await opened.promise;
    const { call, lazy, list } = client(net, bridge);
    assert.equal(effects(host).length, before.length + 4);
    assert.ok((await list()).includes('web_fetch'));
    const requests = [call('web_fetch'), lazy('lookup')];
    const signals = await Promise.all(entered.map(e => e.promise));
    const update = (changes: Partial<ReturnType<typeof policy>>) => {
      local.hostCapabilities = { ...local.hostCapabilities!, ...changes };
      host.ctx.emit('loader/volatile-update', []);
    };
    update({ allowedTools: ['new_tool', 'keep'], readOnlyHelpers: false });
    assert.ok(signals.every(signal => signal.aborted));
    update({ allowedTools: ['new_tool', 'lookup', 'keep'], readOnlyHelpers: true });
    release.resolve();
    for (const result of await Promise.all(requests)) {
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /withheld/);
    }
    assert.ok(!(await list()).includes('web_fetch'));
    const found = JSON.parse((await call('dsh_discover_tools')).content[0].text);
    assert.deepEqual(found.map((tool: { name: string }) => tool.name), ['keep']);
    for (const denied of [call('web_fetch'), lazy('lookup'), lazy('new_tool')])
      assert.equal((await denied).isError, true);
    assert.equal((await lazy('keep')).isError, false);
    host.ctx.tools.guard(exec => exec.name === 'keep' ? 'guard refused' : undefined);
    assert.match((await lazy('keep')).content[0].text, /guard refused/);
    update({ allowWhitelistInReadOnly: false });
    update({ allowWhitelistInReadOnly: true });
    assert.equal((await lazy('keep')).isError, true);
    assert.equal((await call('mnemon_recall')).isError, false);
    update({ enabled: false });
    update({ enabled: true });
    assert.deepEqual(await list(), []);
    assert.equal((await call('mnemon_recall')).isError, true);
    assert.deepEqual(calls.sort(), ['keep', 'lookup', 'mnemon_recall', 'web_fetch']);
  } finally {
    release.resolve();
    finish.resolve();
    await t.waitFor(() => assert.ok(tools.tracker.turnResult(run.runId, 1)));
  }
  assert.equal(net.servers.size, 0);
  assert.deepEqual(effects(host), before);
});

for (const phase of ['wrapper', 'result', 'identity', 'owner'] as const)
  test('shared bridge checks live authority at ' + phase + ' and cannot regain it', { timeout: 5000 }, async t => {
    const host = await NativeHarness.create({}, true, { mountRouter: false });
    t.after(() => host.close());
    const owner = await host.lead();
    const net = memoryNetwork(t);
    const current = policy();
    let calls = 0;
    const original = query('lookup', async () => { calls++; return 'withheld'; });
    const unregister = owner.ctx.tools.register(original);
    if (phase === 'wrapper') host.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'lookup') current.allowedTools = [];
      return next();
    });
    if (phase === 'result') host.ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.name === 'lookup') current.allowedTools = [];
      return next();
    });
    const before = effects(host);
    const bridge = await startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, policy: current, readOnlyRun: false });
    try {
      const { lazy } = client(net, bridge);
      if (phase === 'identity') {
        unregister();
        owner.ctx.tools.register(query('lookup', async () => { calls++; return 'replacement'; }));
      }
      if (phase === 'owner') host.ctx.emit('agent/disposed', { agent: owner } as never);
      const result = await lazy('lookup');
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /withheld|replacement/);
      current.allowedTools = ['lookup'];
      assert.equal((await lazy('lookup')).isError, true);
      assert.equal(calls, phase === 'result' ? 1 : 0);
    } finally { await bridge.dispose(); }
    assert.deepEqual(effects(host), before);
  });

test('turn cancellation cuts off the shared bridge before a slow runner settles', { timeout: 5000 }, async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  const owner = await host.lead();
  const net = memoryNetwork(t);
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ isError: boolean }>();
  owner.ctx.tools.register(query('web_fetch', async signal => {
    entered.resolve(signal);
    await release.promise;
    return 'withheld';
  }));
  const adapterRegistry = new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe() { return { id: 'codex', label: 'fixture', available: true, enabled: true, probedAt: 1,
      models: [{ id: 'fixture', label: 'fixture', efforts: [] }] }; },
    async executeTurn(request) {
      response.resolve(await client(net, request.capabilityBridge!).call('web_fetch'));
      await finish.promise;
      return { durationMs: 1, response: 'done' };
    },
  }]);
  const before = effects(host);
  const tools = new LocalAgentTools(host.ctx, { config: createDefaultRoutingConfig, root: agent => agent === owner }, { adapterRegistry });
  const run = await tools.startRunFromUi({ agent: 'codex', sessionId: String(owner.id), category: 'scout',
    prompt: 'test', requiresMcpBridge: true });
  assert.ok(run.ok, JSON.stringify(run));
  try {
    const signal = await entered.promise;
    assert.equal(tools.tracker.cancel(run.runId), 'requested');
    assert.ok(signal.aborted);
    assert.deepEqual(effects(host), before);
    release.resolve();
    const result = await response.promise;
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /withheld/);
  } finally {
    release.resolve();
    finish.resolve();
    await t.waitFor(() => assert.ok(tools.tracker.turnResult(run.runId, 1)));
  }
  assert.equal(net.servers.size, 0);
});

test('a failed skill catalog load releases the shared bridge listeners', async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  const owner = await host.lead();
  owner.ctx.tools.register(query('skill', async () => 'unused'));
  const before = effects(host);
  host.ctx.provide('skills', { list() { throw new Error('catalog failed'); } } as never);
  await assert.rejects(startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, policy: policy(), readOnlyRun: true }),
    /catalog failed/);
  assert.deepEqual(effects(host), before);
});
