import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultHostCapabilitiesConfig, SHOW_TOOLS_NAME } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { PROVIDER_ID } from '../src/core/agy-types.ts';
import * as coordinator from '../src/adapter/dsh/coordinator-preset.ts';
import { LazyToolRegistry } from '../src/adapter/dsh/lazy-tool-registry.ts';
import { exposureReport } from '../src/adapter/dsh/coordinator-exposure.ts';
import { startLocalAgentCapabilityBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import { NativeHarness } from './helpers.ts';
import { localAgentHostToolsRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { fetchToolExposure } from '../src/ui/host-tools-client.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';

const heavy = 'mcp__docs__inspect';
const shared = 'mcp__docs__lookup';
async function fixture(t: TestContext) {
  const routing = createDefaultRoutingConfig();
  const policy = { ...createDefaultHostCapabilitiesConfig(), allowedTools: [shared, SHOW_TOOLS_NAME] };
  routing.localAgents = { ...createDefaultLocalAgentsConfig(), hostCapabilities: policy };
  const h = await NativeHarness.create({ routing });
  t.after(() => h.close());
  const { ctx } = h;
  const plan = { active: false };
  ctx.provide('agentPresets', {
    composedPreset: () => COORDINATOR_PRESET,
    presetForSession: () => COORDINATOR_PRESET,
    serviceFor: () => ({ get: () => plan }),
  });
  const owner = await h.lead();
  await owner.ctx.plugin(coordinator);
  const calls: string[] = [];
  const register = (name: string, size = 19000) => ctx.tools.register(defineTool({
    name, description: name + ' examples ' + 'x'.repeat(size), parameters: {},
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async () => { calls.push(name); return name; },
  }));
  register(shared);
  const remove = register(heavy);
  const capture = () => ToolStep.capture(ctx.tools, owner);
  const invoke = async (toolStep: ToolStep, name: string, args = {}) => {
    const batch = await ctx.tools.execute({ agent: owner, toolStep, signal: h.signals.signal,
      calls: [{ type: 'tool-call', id: ToolCallId('test'), name, arguments: JSON.stringify(args) }] });
    return batch.results[0]!.result;
  };
  const report = () => exposureReport(coordinator.coordinatorView(ctx, owner)!.presentation(owner));
  return { h, ctx, owner, plan, policy, routing, register, remove, calls, capture, invoke, report };
}

test('adaptive presentation changes only the next native step, preserving real approvals and identity', async t => {
  const { h, ctx, owner, register, remove, calls, capture, invoke, report } = await fixture(t);
  const another = await h.lead();
  await another.ctx.plugin(coordinator);
  const before = capture();
  const info = report();
  assert.equal(info.reason, 'adaptive');
  assert.ok(info.visibleBytes < info.originalBytes);
  assert.ok(!ctx.tools.get(heavy, owner));
  assert.equal(ctx.tools.get(shared, owner), undefined);
  assert.equal(ctx.tools.get(SHOW_TOOLS_NAME), undefined);
  const search = await invoke(before, SHOW_TOOLS_NAME, { query: 'inspect' });
  assert.match(JSON.stringify(search.value), /mcp__docs__inspect/);
  assert.ok(JSON.stringify(search.value).length < 500);
  assert.deepEqual((await invoke(before, SHOW_TOOLS_NAME, { names: [heavy] })).value,
    { availableNextStep: [heavy], unavailableOrDirect: 0 });
  assert.ok((await invoke(before, heavy)).isError);
  assert.equal(ctx.tools.get(heavy, another), undefined);
  assert.deepEqual(calls, []);
  const next = capture();
  const undo = ctx.tools.guard(exec => exec.name === heavy ? 'host refusal' : undefined);
  assert.match(JSON.stringify(await invoke(next, heavy)), /host refusal/);
  undo();
  assert.equal((await invoke(next, heavy)).value, heavy);
  assert.deepEqual(calls, [heavy]);
  remove();
  register(heavy);
  assert.equal(ctx.tools.get(heavy, owner), undefined);
  assert.ok((await invoke(next, heavy)).isError);
  assert.deepEqual(calls, [heavy]);
});

test('real model requests gain the original schema without a nested tool call', async t => {
  const { h, owner, calls } = await fixture(t);
  h.adapter.callToolOnNextRequest(owner.id, SHOW_TOOLS_NAME, { names: [heavy] });
  await h.drive(owner, 'show the tool', 2);
  const names = h.requests(owner).map(request => request.tools?.map(tool => tool.name) ?? []);
  assert.ok(names[0]!.includes(SHOW_TOOLS_NAME) && !names[0]!.includes(heavy));
  assert.ok(names[1]!.includes(heavy) && names[1]!.includes(SHOW_TOOLS_NAME) && !names[1]!.includes(shared));
  assert.deepEqual(calls, []);
});

test('native mode, plan, host on-demand servers and AGY keep their own tool boundaries', async t => {
  const { h, ctx, owner, plan, routing, register, report } = await fixture(t);
  const nativeLoaded = 'mcp__other__huge';
  register('mcp__other__load_tools', 100);
  register(nativeLoaded);
  register('plugin_toolbox');
  assert.ok(ctx.tools.get(nativeLoaded, owner));
  assert.equal(ctx.tools.get('plugin_toolbox', owner), undefined);
  assert.equal(report().tools.find(t => t.name === nativeLoaded)?.state, 'host');
  plan.active = true;
  assert.ok(!ctx.tools.get(SHOW_TOOLS_NAME, owner));
  assert.ok(!ctx.tools.get(shared, owner));
  plan.active = false;
  const current = owner.model.current.bind(owner.model);
  owner.model.current = () => ({ ...current()!, provider: PROVIDER_ID });
  assert.equal(report().reason, 'agy');
  assert.ok(ctx.tools.get(heavy, owner));
  assert.ok(!ctx.tools.get(SHOW_TOOLS_NAME, owner));
  owner.model.current = current;
  h.updatePolicy({ routing: { ...routing, toolExposure: { mode: 'native' } } });
  assert.equal(report().reason, 'native');
  assert.ok(ctx.tools.get(heavy, owner));
  assert.ok(!ctx.tools.get(SHOW_TOOLS_NAME, owner));
  h.updatePolicy({ routing });
  assert.equal(report().reason, 'adaptive');
});

test('first dispatch grants are identical in native and adaptive modes without loading tools', async t => {
  const { h, ctx, owner, policy, routing, capture, calls } = await fixture(t);
  const steps: ToolStep[] = [];
  ctx.systemPrompt.tools(({ toolStep }) => {
    if (toolStep) steps.push(toolStep);
    return { schemas: [] };
  });
  const net = memoryNetwork(t);
  const unbound = await startLocalAgentCapabilityBridge({ agent: owner, ctx, policy, originatingStep: capture(), readOnlyRun: true });
  assert.deepEqual(unbound.hostToolNames, []);
  await unbound.dispose();
  for (const mode of ['adaptive', 'native'] as const) {
    h.updatePolicy({ routing: { ...routing, toolExposure: { mode } } });
    await h.drive(owner, 'pin worker capabilities');
    const originatingStep = steps.at(-1)!;
    assert.ok(originatingStep.declarations.some(t => t.name === 'local_agent_delegate'));
    assert.equal(originatingStep.declarations.some(t => t.name === shared), mode === 'native');
    const bridge = await startLocalAgentCapabilityBridge({ agent: owner, ctx, policy, originatingStep, readOnlyRun: true });
    try {
      assert.deepEqual(bridge.hostToolNames, [shared]);
      const server = bridge.toAcpMcpServer({ preferHttp: true });
      assert.ok('url' in server);
      const call = async () => (await net.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: shared } },
        { port: Number(new URL(server.url).port), headers: { authorization: server.headers[0]!.value } })).value.result;
      assert.equal((await call()).isError, false);
      const undo = ctx.tools.guard(exec => exec.name === shared ? 'guard refusal' : undefined);
      assert.match(JSON.stringify(await call()), /guard refusal/);
      undo();
      assert.equal(calls.at(-1), shared);
    }
    finally { await bridge.dispose(); }
  }
});

test('pagination bounds output and activating a batch never executes or exposes unrelated tools', async t => {
  const { capture, invoke, register, calls, report } = await fixture(t);
  const tools = Array.from({ length: 15 }, (_, i) => 'mcp__catalog__item_' + i);
  for (const name of tools) register(name, 18000);
  const step = capture();
  const page = (await invoke(step, SHOW_TOOLS_NAME, { query: 'catalog' })).value as { tools: unknown[]; nextOffset?: number };
  assert.equal(page.nextOffset, 12);
  assert.equal(page.tools.length, 12);
  assert.ok(JSON.stringify(page).length < 4096);
  assert.ok((await invoke(step, SHOW_TOOLS_NAME, { names: tools })).isError);
  const tail = (await invoke(step, SHOW_TOOLS_NAME, { query: 'catalog', offset: 12 })).value as { tools: unknown[]; nextOffset?: number };
  assert.equal(tail.tools.length, 3);
  assert.deepEqual((await invoke(step, SHOW_TOOLS_NAME, { names: [tools[0], tools[1], 'subagent', 'not_registered'] })).value,
    { availableNextStep: tools.slice(0, 2), unavailableOrDirect: 2 });
  assert.equal(report().tools.filter(t => t.state === 'activated').length, 2);
  assert.deepEqual(calls, []);
});

test('an existing gateway or a small catalog leaves the host view alone', async t => {
  const { ctx, owner, register, remove, h, routing } = await fixture(t);
  const legacy = await h.lead();
  legacy.ctx.tools.setRoot(new LazyToolRegistry(ctx, { off: [shared] }));
  await legacy.ctx.plugin(coordinator);
  assert.equal(coordinator.coordinatorView(ctx, legacy)!.presentation(legacy).reason, 'legacy');
  assert.equal(ctx.tools.get(SHOW_TOOLS_NAME, legacy), undefined);
  assert.equal(ctx.tools.get(shared, legacy), undefined);
  remove();
  h.updatePolicy({ routing: { ...routing, localAgents: createDefaultLocalAgentsConfig() } });
  const def = ctx.tools.getAll(owner).find(t => t.name === SHOW_TOOLS_NAME);
  assert.ok(def);
  assert.equal(ctx.tools.get(shared, owner), undefined);
  const tiny = await h.lead();
  await tiny.ctx.plugin(coordinator);
  tiny.ctx.tools.restrict({ deny: [shared] });
  register('mcp__small__ping', 18);
  assert.ok(ctx.tools.get('mcp__small__ping', tiny));
  assert.equal(ctx.tools.get(SHOW_TOOLS_NAME, tiny), undefined);
});

test('session reports use the scoped route and never return schemas or fall back to the shared catalog', async t => {
  const { report, owner } = await fixture(t);
  const route = localAgentHostToolsRoute(() => assert.fail('unscoped catalog requested'),
    id => id === owner.session.id ? report() : undefined);
  const environment = { pageOrigin: 'https://host', baseURI: 'https://host/',
    fetch: async (url: URL | RequestInfo) => route.fetch(new Request(url)) };
  const result = await fetchToolExposure(owner.session.id, { environment });
  assert.equal(result?.tools.find(tool => tool.name === heavy)?.state, 'deferred');
  assert.equal(result?.tools.find(tool => tool.name === shared)?.shared, true);
  assert.doesNotMatch(JSON.stringify(result), /examples|parameters|inputSchema/);
  assert.equal(await fetchToolExposure('missing', { environment }), undefined);
  assert.equal(await fetchToolExposure('bad', { environment: { ...environment,
    fetch: async () => Response.json({ exposure: { ...report(), reason: 'constructor' } }) } }), undefined);
});

test('manual folding lasts exactly one DSH turn, even below the selector cost, and pins win over budget', async t => {
  const { h, ctx, owner, register, routing, report } = await fixture(t);
  const small = 'plugin_search';
  register(small, 1);
  const overrides = { [heavy]: 'direct', [shared]: 'direct', [small]: 'deferred', local_agent_delegate: 'deferred' } as const;
  h.updatePolicy({ routing: { ...routing, toolExposure: { mode: 'adaptive', overrides } } });
  assert.ok(ctx.tools.get(heavy, owner));
  assert.ok(ctx.tools.get('local_agent_delegate', owner));
  assert.equal(ctx.tools.get(small, owner), undefined);
  assert.ok(report().tools.find(t => t.name === small)!.bytes < report().selectorBytes!);
  h.adapter.callToolOnNextRequest(owner.id, SHOW_TOOLS_NAME, { names: [small] });
  await h.drive(owner, 'activate', 2);
  assert.equal(ctx.tools.get(small, owner), undefined);
  await h.drive(owner, 'next turn', 3);
  assert.deepEqual(h.requests(owner).map(r => r.tools!.some(t => t.name === small)), [false, true, false]);
  h.updatePolicy({ routing: { ...routing, toolExposure: { mode: 'native', overrides } } });
  assert.ok(ctx.tools.get(small, owner));
  assert.equal(ctx.tools.get(SHOW_TOOLS_NAME, owner), undefined);
});

test('turns keep automatic activations and a manual override clears them', async t => {
  const { h, owner, routing, report } = await fixture(t);
  h.adapter.callToolOnNextRequest(owner.id, SHOW_TOOLS_NAME, { names: [heavy] });
  await h.drive(owner, 'activate', 2);
  await h.drive(owner, 'next turn', 3);
  assert.ok(h.requests(owner)[2]!.tools!.some(t => t.name === heavy));
  h.updatePolicy({ routing: { ...routing, toolExposure: { mode: 'adaptive', overrides: { [heavy]: 'deferred' } } } });
  assert.equal(report().tools.find(t => t.name === heavy)?.state, 'deferred');
});

test('a pending step cannot share a same-name replacement or newly enabled tools', async t => {
  const { h, ctx, owner, policy, register, remove, routing } = await fixture(t);
  memoryNetwork(t);
  let originatingStep: ToolStep | undefined;
  ctx.systemPrompt.tools(({ toolStep }) => { originatingStep ??= toolStep; return { schemas: [] }; });
  h.adapter.callToolOnNextRequest(owner.id, SHOW_TOOLS_NAME, { query: 'docs' });
  await h.drive(owner, 'capture', 2);
  assert.ok(originatingStep);
  const expanded = { ...policy, allowedTools: [shared, heavy, 'late'] };
  h.updatePolicy({ routing: { ...routing, localAgents: { ...routing.localAgents!, hostCapabilities: expanded } } });
  register('late');
  remove();
  register(heavy);
  const bridge = await startLocalAgentCapabilityBridge({ agent: owner, ctx, policy: expanded, originatingStep, readOnlyRun: true });
  t.after(() => bridge.dispose());
  assert.deepEqual(bridge.hostToolNames, [shared]);
});
