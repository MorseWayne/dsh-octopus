import assert from 'node:assert/strict';
import test from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createDefaultRoutingConfig, parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { PROVIDER_ID, MIRROR_TOOL_NAME } from '../src/core/agy-types.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { buildLazyToolCatalogGuidance, resolveToolExposure } from '../src/core/agy-mcp-tool-policy.ts';
import { planCoordinatorBridge, previewCoordinatorBridge, bridgeSummary } from '../src/adapter/engines/agy/mcp/display.ts';
import { ReverseMcpBridge, SchemaBudgetExceeded } from '../src/adapter/engines/agy/mcp/server.ts';
import { coordinatorPreferences, managementReport } from '../src/adapter/dsh/tool-management.ts';
import { localAgentHostToolsRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { exposureHistory, registerUsage } from '../src/adapter/dsh/tool-usage.ts';
import { fetchToolExposure } from '../src/ui/host-tools-client.ts';
import * as coordinator from '../src/adapter/dsh/coordinator-preset.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';
import { NativeHarness } from './helpers.ts';

const query = 'mcp__docs__query';
const impact = 'mcp__docs__impact';
const tool = (name: string) => ({ name, description: name, parameters: { type: 'object' } });
const base = ['read', 'grep', 'glob', 'local_agent_delegate', 'local_agent_result', 'local_agent_status',
  'local_agent_cancel', 'local_agent_brief', 'local_agent_worktree', 'bash', MIRROR_TOOL_NAME].map(tool);
const tools = [...base, tool('agy_acp_tool'), tool(query), tool(impact)];
const overrides = { [query]: 'direct', [impact]: 'deferred', local_agent_worktree: 'deferred' } as const;
const draft = { mode: 'adaptive', scope: 'coordinators', overrides } as const;

test('AGY list, discovery, budget and bridge acknowledgment share the same projection', async t => {
  const net = memoryNetwork(t);
  const plan = planCoordinatorBridge(tools, overrides);
  assert.ok(plan.display.direct.includes(query));
  assert.ok(!plan.display.direct.includes('local_agent_worktree'));
  assert.deepEqual(plan.display.gateways, ['dsh_discover_tools', 'dsh_call_tool']);
  for (const name of ['octopus_agy_tool', 'agy_acp_tool']) {
    assert.equal(resolveToolExposure(name, plan.policy).mode, 'off');
    assert.ok(!plan.display.direct.includes(name) && !plan.display.deferred.includes(name));
  }
  const lazy = tools.filter(row => resolveToolExposure(row.name, plan.policy).mode === 'lazy');
  const catalog = buildLazyToolCatalogGuidance(lazy, undefined, plan.policy)!;
  assert.ok(catalog.includes(impact) && !catalog.includes(query));
  assert.equal(Buffer.byteLength(catalog), plan.display.catalogBytes);
  const publications: unknown[] = [];
  const bridge = new ReverseMcpBridge({
    listTools: () => tools, toolPolicy: plan.policy, callTool: async () => assert.fail(),
    onPublished: event => publications.push(bridgeSummary(event, plan.policy)),
  });
  await bridge.start();
  t.after(() => bridge.dispose());
  const spec = bridge.getHttpMcpServerSpec()!;
  const rpc = async (method: string, params = {}) => (await net.post({ jsonrpc: '2.0', id: 1, method, params },
    { port: Number(new URL(spec.url).port), headers: { authorization: spec.headers[0]!.value } })).value.result;
  assert.deepEqual(publications, []);
  const listed = await rpc('tools/list');
  assert.deepEqual(publications, [plan.display]);
  assert.deepEqual(listed.tools.map((v: {name: string}) => v.name), [...plan.display.direct, ...plan.display.gateways]);
  const discovered = await rpc('tools/call', { name: 'dsh_discover_tools', arguments: { names: [impact, query] } });
  const states = JSON.parse(discovered.content[0].text).tools;
  assert.equal(states.find((t: { name: string }) => t.name === query).mode, 'eager');
  assert.equal(states.find((t: { name: string }) => t.name === impact).mode, 'on-demand');
  assert.equal(publications.length, 1);
});

test('AGY compresses descriptions, rejects budget conflicts in previews and keeps working lazy routes at runtime', () => {
  const verbose = tools.map(t => t.name === query ? { ...t, description: 'x'.repeat(30000) } : t);
  const plan = planCoordinatorBridge(verbose, overrides);
  assert.ok(plan.display.compressed.includes(query));
  assert.ok(plan.display.originalBytes > plan.display.budget && plan.display.estimatedBytes <= plan.display.budget);
  const huge = { type: 'object', properties: { value: { type: 'string', enum: ['x'.repeat(30000)] } } };
  const bad = tools.map(t => t.name === query ? { ...t, parameters: huge } : t);
  const fallback = planCoordinatorBridge(bad, overrides);
  assert.deepEqual(fallback.display.conflicts, [query]);
  assert.ok(fallback.display.deferred.includes(query));
  assert.ok(fallback.display.deferred.includes('local_agent_worktree'));
  assert.deepEqual(previewCoordinatorBridge(bad, overrides).display, fallback.display);
  const broken = [{ ...tool('local_agent_delegate'), parameters: huge }];
  assert.throws(() => planCoordinatorBridge(broken), SchemaBudgetExceeded);
  assert.ok(previewCoordinatorBridge(broken).display.unavailable);
  assert.equal(planCoordinatorBridge(tools).signature, planCoordinatorBridge([...tools, tool('other_plugin')]).signature);
  assert.notEqual(planCoordinatorBridge(tools).signature, plan.signature);
});

test('native-only legacy settings require opt-in. AGY preview never activates, grants or writes settings', async t => {
  const routing = createDefaultRoutingConfig();
  const h = await NativeHarness.create({ routing });
  t.after(() => h.close());
  const { ctx } = h;
  let planning = false;
  ctx.provide('agentPresets', { composedPreset: () => COORDINATOR_PRESET, presetForSession: () => COORDINATOR_PRESET,
    serviceFor: () => ({ get: () => ({ active: planning }) }) });
  const owner = await h.lead();
  await owner.ctx.plugin(coordinator);
  const current = owner.model.current.bind(owner.model);
  owner.model.current = () => ({ ...current()!, provider: PROVIDER_ID });
  for (const name of [query, impact, 'bash', 'mcp__other__load_tools', 'mcp__other__tool']) {
    ctx.tools.register(defineTool({ name, description: 'sensitive-body-' + name, parameters: {},
      output: { schema: { type: 'boolean' }, render: () => [] }, execute: async () => assert.fail() }));
  }
  const reporter = { ready: true, preview: previewCoordinatorBridge, publication: () => undefined };
  const report = (id: string, config?: typeof draft) => managementReport(ctx, reporter, undefined, id, config);
  const route = localAgentHostToolsRoute(() => assert.fail(), report);
  const environment = { pageOrigin: 'https://host', baseURI: 'https://host/',
    fetch: async (url: URL | RequestInfo, options?: RequestInit) => route.fetch(new Request(url, options)) };
  h.updatePolicy({ routing: { ...routing, toolExposure: { mode: 'adaptive', overrides } } });
  assert.deepEqual(coordinatorPreferences(ctx, owner), {});
  const live = await fetchToolExposure(owner.id, { environment });
  assert.equal(live?.engine, 'agy');
  assert.ok(live?.agy?.deferred.includes(query));
  assert.ok(live?.pending && !live.published);
  const projected = await fetchToolExposure(owner.id, { environment, draft });
  assert.ok(projected?.agy?.direct.includes(query));
  assert.doesNotMatch(JSON.stringify(projected), /sensitive-body|inputSchema|parameters/);
  assert.deepEqual(coordinatorPreferences(ctx, owner), {});
  assert.equal(await fetchToolExposure('missing', { environment, draft }), undefined);
  assert.equal((await fetchToolExposure('', { environment, draft }))?.reason, 'catalog');
  const pins = { ...draft, overrides: { ...overrides, bash: 'direct', 'mcp__other__tool': 'direct', local_agent_delegate: 'deferred' } };
  h.updatePolicy({ routing: { ...routing, toolExposure: pins } });
  assert.deepEqual(coordinatorPreferences(ctx, owner), overrides);
  assert.equal(routingConfigFingerprint({ ...routing, toolExposure: draft }), routingConfigFingerprint(routing));
  assert.throws(() => parseRoutingConfig({ ...routing, toolExposure: { ...draft, scope: 'workers' } }), /scope/);
  assert.ok(ctx.tools.get(impact, owner));
  planning = true;
  assert.deepEqual(coordinatorPreferences(ctx, owner), {});
  assert.equal(ctx.tools.get(query, owner), undefined);
  assert.ok((await report(owner.id))?.catalog?.some(t => t.name === query));
  planning = false;
  h.updatePolicy({ routing: { ...routing, toolExposure: { ...draft, mode: 'native' } } });
  assert.deepEqual(coordinatorPreferences(ctx, owner), {});
  owner.model.current = current;
  h.updatePolicy({ routing: { ...routing, toolExposure: draft } });
  assert.ok(ctx.tools.get(query, owner));
  assert.equal(ctx.tools.get(impact, owner), undefined);
});

test('mirror calls in either generation never contribute to tool usage', () => {
  const fold = registerUsage({ get: () => ({ register: (value: unknown) => value }) } as never) as any;
  const initial = fold.init({ agentPreset: COORDINATOR_PRESET }, 0);
  for (const name of ['octopus_agy_tool', 'agy_acp_tool']) {
    const call = { name, turn: 1, step: 1, callId: 'fixture' };
    assert.equal(fold.apply(initial, { seq: 1, type: 'tool/call', data: call }), initial);
    assert.equal(fold.apply(initial, { seq: 1, type: 'plugin:octopus/worker-usage', ignorable: true,
      data: { source: 'agy', turn: '1', call: { name, time: 100, failed: false } } }), initial);
  }
});

test('the 31 to 52 AGY history change is a replay, not 21 direct declarations', async () => {
  const fold = registerUsage({ get: () => ({ register: (value: unknown) => value }) } as never) as any;
  const before = [...base, ...Array.from({length: 20}, (_, i) => tool('plugin_' + i))];
  const after = [...before, ...Array.from({length: 21}, (_, i) => tool('added_' + i))];
  const events = [before, after, after].map((tools, seq) => ({ seq, time: 100 + seq, type: 'request/header',
    data: { header: { tools, config: { provider: PROVIDER_ID } } } }));
  const state = events.reduce(fold.apply, fold.init({agentPreset: COORDINATOR_PRESET}, 0));
  const history = await exposureHistory({session: {readEvents: async (seq: number) => [events[seq]]}} as never, state, previewCoordinatorBridge);
  assert.ok(history?.replay);
  assert.deepEqual([history.before.host, history.after.host, history.added.length], [31, 52, 21]);
  assert.deepEqual([history.before.direct, history.after.direct, history.after.deferred, history.after.gateways], [9, 9, 42, 2]);
});

test('a real tools/list response transitions the same owner from pending to published until the policy changes', async t => {
  const { createAgyAcpEngine } = await import('../src/adapter/engines/agy/engine.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const net = memoryNetwork(t);
  const owner = await h.lead();
  const prefs = { ...draft, sharing: undefined };
  ctx.provide('agentPresets', { composedPreset: () => COORDINATOR_PRESET, presetForSession: () => COORDINATOR_PRESET,
    serviceFor: () => ({ get: () => ({ active: false }) }) });
  ctx.provide('sandboxPolicy', { resolve: () => ({ sessionId: owner.id, mode: 'workspace-write', workspaceRoot: h.directory }) });
  ctx.provide('approval', { overrideOf: () => 'ask' });
  ctx.provide('permissionPresets', { current: () => 'workspace-write' });
  ctx.provide('octopusExposureSettings', () => prefs);
  const engine = createAgyAcpEngine(ctx, { enabled: false, mcpBridge: true }, await h.tempDir(), {
    isCoordinator: current => current === owner,
  });
  assert.ok(engine.active);
  await owner.ctx.plugin(coordinator);
  const current = owner.model.current.bind(owner.model);
  owner.model.current = () => ({ ...current()!, provider: PROVIDER_ID });
  for (const name of ['local_agent_delegate', 'local_agent_result', query, impact]) {
    ctx.tools.register(defineTool({ name, description: name, parameters: {}, execute: async () => true,
      output: { schema: { type: 'boolean' }, render: () => [] } }));
  }
  const getReport = () => managementReport(ctx, { ready: true, preview: previewCoordinatorBridge,
    publication: agent => engine.publication(agent) }, undefined, owner.id);
  const list = () => ctx.tools.getAll(owner);
  const bridgePlan = planCoordinatorBridge(list(), coordinatorPreferences(ctx, owner));
  const [server] = await engine.pool['deps'].getMcpServers!(owner.id, { preferHttp: true, listMcpTools: list, bridgePlan });
  assert.ok(server && 'url' in server);
  assert.equal((await getReport())?.pending, true);
  const reply = await net.post({ jsonrpc: '2.0', id: 42, method: 'tools/list' },
    { port: Number(new URL(server.url).port), headers: { authorization: server.headers[0]!.value } });
  assert.equal(reply.status, 200);
  const report = await getReport();
  assert.equal(report?.pending, false);
  assert.ok(report?.published?.direct.includes(query));
  assert.ok(report?.published?.deferred.includes(impact));
  Object.assign(prefs, { overrides: { [query]: 'deferred' } });
  const next = await getReport();
  assert.ok(next?.pending && next.published?.direct.includes(query) && next.agy?.deferred.includes(query));
});
