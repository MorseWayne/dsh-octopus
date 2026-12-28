import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { startLocalAgentCapabilityBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import type { LocalAgentBridgeBinding } from '../src/adapter/dsh/local-agent-executor.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';
import { shellFixture } from './coordinator-shell.ts';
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
  ['ctx.on("skills/change")', 'ctx.on("tools/change")', 'ctx.on("loader/volatile-update")', 'ctx.on("agent/disposed")', 'ctx.on("workspace/session-stop")', 'ctx.on("session/event")'].includes(label)).sort();

for (const id of ['codex', 'agy'] as const) test(id + ' shared bridge narrows direct and on-demand tools across settings updates', { timeout: 5000 }, async t => {
  const host = await NativeHarness.create({}, { mountRouter: false });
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
    assert.equal(effects(host).length, before.length + 5);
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

for (const phase of ['wrapper', 'result', 'identity', 'owner', 'stop'] as const)
  test('shared bridge checks live authority at ' + phase + ' and cannot regain it', { timeout: 5000 }, async t => {
    const host = await NativeHarness.create({}, { mountRouter: false });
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
      if (phase === 'stop') await host.ctx.parallel('workspace/session-stop', { sessionIds: [owner.id] });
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
  const host = await NativeHarness.create({}, { mountRouter: false });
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
  const host = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => host.close());
  const owner = await host.lead();
  const { SkillRegistry } = await import('@deepseek-ai/dsh-skill');
  host.fibers.push(await host.ctx.plugin(SkillRegistry));
  host.fibers.push(await host.ctx.plugin(await import('@deepseek-ai/dsh-tool-skill'), {}));
  const before = effects(host);
  t.mock.method(host.ctx.skills, 'list', async () => { throw new Error('catalog failed'); });
  await assert.rejects(startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, policy: policy(), readOnlyRun: true }),
    /catalog failed/);
  assert.deepEqual(effects(host), before);
});

test('coordinator shares only selected extensions, keeps host guards and withdraws grants in plan mode', async t => {
  const { ctx, owner, state } = await shellFixture(t);
  const net = memoryNetwork(t);
  const calls: string[] = [];
  const tools = ['web_fetch', 'plugin_search', 'mcp__docs__query', 'other_plugin', 'mnemon_related', 'terminal_spawn'];
  for (const name of tools) ctx.tools.register(query(name, async () => { calls.push(name); return name; }));
  const current = { ...policy(), allowedTools: ['plugin_search', 'mcp__docs__query', 'terminal_spawn'] };
  const bridge = await startLocalAgentCapabilityBridge({ ctx, agent: owner, policy: current, readOnlyRun: true });
  t.after(() => bridge.dispose());
  const { call, lazy, list } = client(net, bridge);
  assert.deepEqual((await list()).sort(), ['mcp__docs__query', 'mnemon_related', 'plugin_search', 'web_fetch']);
  assert.ok(ctx.tools.get('other_plugin', owner));
  assert.equal((await call('other_plugin')).isError, true);
  assert.equal((await lazy('plugin_search')).isError, false);
  ctx.tools.guard(exec => exec.name === 'mcp__docs__query' ? 'approval refused' : undefined);
  assert.match((await call('mcp__docs__query')).content[0].text, /approval refused/);
  state.plan = { active: false, pending: true };
  owner.session.append('plan/mode', { active: true });
  state.plan = { active: false };
  assert.deepEqual((await list()).sort(), ['mnemon_related', 'web_fetch']);
  assert.equal((await lazy('plugin_search')).isError, true);
  assert.deepEqual(calls, ['plugin_search']);
  owner.session.append('agent-preset/selected', { preset: 'standard' });
  assert.deepEqual(await list(), []);
});

test('settings inventory is never used as a grant and previews agree with strict dispatch', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const owner = await h.lead('target');
  const other = await h.lead('another');
  const net = memoryNetwork(t);
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.hostCapabilities = policy();
  owner.ctx.tools.register(query('lookup', async () => 'target'));
  other.ctx.tools.register(query('keep', async () => 'other'));
  h.ctx.tools.register(query('web_fetch', async () => 'ok'));
  const actual: string[][] = [];
  const adapterRegistry = new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe() { return { id: 'codex', label: 'codex', available: true, enabled: true, probedAt: 1,
      models: [{ id: 'fixture', label: 'fixture', efforts: [] }] }; },
    async executeTurn(req) {
      actual.push(await client(net, req.capabilityBridge!).list());
      return { durationMs: 1, response: 'done' };
    },
  }]);
  const tools = new LocalAgentTools(h.ctx, { config: () => routing, root: () => true }, { adapterRegistry });
  assert.deepEqual(tools.listShareableHostTools().map(t => t.name).sort(), ['keep', 'lookup', 'web_fetch']);
  assert.deepEqual(tools.listShareableHostTools(owner).map(t => t.name).sort(), ['lookup', 'web_fetch']);
  for (const strict of [false, true]) {
    const request = { agent: 'codex', sessionId: String(owner.id), category: 'scout',
      prompt: 'test', requiresMcpBridge: true, requiresStrictReadOnly: strict };
    const preview = await tools.previewRoute(request);
    assert.ok(preview.ok, JSON.stringify(preview));
    const expected = strict ? ['web_fetch'] : ['lookup', 'web_fetch'];
    assert.deepEqual(preview.selection.sharedHostTools, expected);
    const run = await tools.startRunFromUi(request);
    assert.ok(run.ok, JSON.stringify(run));
    await t.waitFor(() => assert.ok(tools.tracker.turnResult(run.runId, 1)));
    assert.deepEqual(actual.at(-1)?.sort(), ['ask_coordinator', ...expected]);
    assert.deepEqual(tools.tracker.get(run.runId)?.evidence?.sharedHostTools, expected);
  }
});

test('a model step cannot grant new or replaced tools during delegation preparation', async t => {
  const { ctx, owner } = await shellFixture(t);
  memoryNetwork(t);
  ctx.tools.register(query('web_fetch', async () => 'ok'));
  const remove = ctx.tools.register(query('lookup', async () => 'original'));
  const originatingStep = ToolStep.capture(ctx.tools, owner);
  remove();
  ctx.tools.register(query('lookup', async () => 'replacement'));
  ctx.tools.register(query('keep', async () => 'late'));
  const bridge = await startLocalAgentCapabilityBridge({ ctx, agent: owner, policy: policy(), readOnlyRun: false, originatingStep });
  t.after(() => bridge.dispose());
  assert.deepEqual(bridge.hostToolNames, ['web_fetch']);
});

test('a real coordinator step delegates a folded tool before activation and only records worker use', async t => {
  const { createVolatile } = await import('@deepseek-ai/cosmokit');
  const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
  const { readUsage, registerUsage } = await import('../src/adapter/dsh/tool-usage.ts');
  const preset = await import('../src/adapter/dsh/coordinator-preset.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const net = memoryNetwork(t);
  const routing = createDefaultRoutingConfig();
  routing.localAgents = { ...createDefaultLocalAgentsConfig(), hostCapabilities: policy() };
  routing.toolExposure = { mode: 'adaptive', overrides: { lookup: 'deferred' } };
  ctx.provide('agentPresets', { composedPreset: () => 'octopus-coordinator', presetForSession: () => 'octopus-coordinator',
    serviceFor: () => ({ get: () => ({ active: false }) }) });
  const usage = await registerUsage(ctx);
  const called: string[] = [];
  ctx.tools.register(query('lookup', async () => 'worker only'));
  const adapterRegistry = new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe() { return { id: 'codex', label: 'codex', available: true, enabled: true, probedAt: 1,
      models: [{ id: 'fixture', label: 'fixture', efforts: [] }] }; },
    async executeTurn(req) {
      const result = await client(net, req.capabilityBridge!).lazy('lookup');
      called.push(result.content[0].text);
      return { durationMs: 1, response: 'done' };
    },
  }]);
  const router = new TeamRouter(ctx, { routing: createVolatile(routing), stateDir: await h.tempDir() } as never, { adapterRegistry });
  t.after(() => router.stop());
  await router.start();
  const owner = await h.lead();
  await owner.ctx.plugin(preset);
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    agent: 'codex', category: 'scout', prompt: 'read only', worktree: false, run_in_background: false,
    constraints: { requiresMcpBridge: true },
  });
  await h.drive(owner, 'dispatch', 2);
  assert.ok(h.requests(owner).every(r => !r.tools?.some(t => t.name === 'lookup')));
  assert.deepEqual(called, ['worker only']);
  const stats = await readUsage(ctx, usage, owner, { range: 'session', source: 'all', name: 'lookup' }, h.signals.signal);
  assert.deepEqual(stats.details?.records.map(r => r.source), ['codex']);
  assert.equal(stats.tools.find(t => t.name === 'local_agent_delegate')?.success, 1);
});

test('PTC mode uses ctx.tools.getRegistration(name, agent) without falsely revoking shared tools', { timeout: 5000 }, async t => {
  const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc');
  const host = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => host.close());
  const owner = await host.lead();
  const net = memoryNetwork(t);
  const runtime = {
    language: 'typescript', isolation: 'in-process-test', programFormat: 'scoped-repl', retainsState: true,
    release: async () => {},
    resolve: (r: Record<string, unknown>) => ({ ...r, timeoutMs: 60_000 }),
    run: async () => ({ output: [], outputTruncated: false }),
  };
  const ptc = new PtcToolRegistry(owner.ctx, { name: 'run_code', runtime } as never);
  ptc.mountRoot();
  const unregisterLookup = owner.ctx.tools.register(query('lookup', async () => 'ptc-ok'));
  owner.ctx.tools.register(query('web_fetch', async () => 'fetch-ok'));
  // In PTC mode, ctx.tools.get('lookup', owner) returns undefined because only run_code is directly declared,
  // while the 0.4.0 public API ctx.tools.getRegistration('lookup', owner) resolves the underlying tool.
  assert.equal(host.ctx.tools.get('lookup', owner), undefined);
  assert.ok(host.ctx.tools.getRegistration('lookup', owner));
  const bridge = await startLocalAgentCapabilityBridge({
    ctx: host.ctx, agent: owner, policy: policy(), readOnlyRun: false,
  });
  t.after(() => bridge.dispose());
  const { call, lazy, list } = client(net, bridge);
  assert.ok((await list()).includes('web_fetch'));
  // Registering an unrelated tool triggers tools/change; shared tools must stay active via getRegistration.
  const unregisterOther = owner.ctx.tools.register(query('unrelated_tool', async () => 'noop'));
  unregisterOther();
  assert.equal((await call('web_fetch')).isError, false);
  assert.equal((await lazy('lookup')).content[0].text, 'ptc-ok');
  // Actually unregistering the underlying tool revokes it promptly.
  unregisterLookup();
  assert.equal((await lazy('lookup')).isError, true);
});

test('an unrecognized root cannot publish bindings through method names alone', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const agent = await h.lead();
  let inspected = false;
  agent.ctx.tools.setRoot({
    getAll: () => [], get: () => undefined, include: () => () => {},
    bindings() { inspected = true; return []; },
  } as never);
  await assert.rejects(startLocalAgentCapabilityBridge({
    ctx: h.ctx, agent, policy: policy(), readOnlyRun: true,
  }), /Cannot verify/);
  assert.equal(inspected, false);
});

test('stopping a session interrupts native skill discovery before granting any directory', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { SkillRegistry } = await import('@deepseek-ai/dsh-skill');
  h.fibers.push(await h.ctx.plugin(SkillRegistry));
  h.fibers.push(await h.ctx.plugin(await import('@deepseek-ai/dsh-tool-skill'), {}));
  const owner = await h.lead();
  const entered = Promise.withResolvers<AbortSignal>();
  t.mock.method(h.ctx.skills, 'list', ({ signal }) => new Promise((_, reject) => {
    entered.resolve(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const before = effects(h);
  const pending = startLocalAgentCapabilityBridge({ ctx: h.ctx, agent: owner, policy: policy(), readOnlyRun: true });
  const signal = await entered.promise;
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await h.ctx.parallel('workspace/session-stop', { sessionIds: [owner.id] });
  await rejected;
  assert.ok(signal.aborted);
  assert.deepEqual(effects(h), before);
});
