import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Server } from 'node:http';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import { UnsupportedModelError } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { BUILTIN_AGENT_MANIFESTS, isValidAgentId, type AgentCapabilityManifest } from '../src/core/agent-adapter.ts';
import { PreparationRefused } from '../src/core/dispatch-receipt.ts';
import { createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig, parseLocalAgentsConfig,
  selectLocalAgentTarget, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { scenarioSchema } from '../src/core/reviewed-routing.ts';
import { NativeHarness } from './helpers.ts';

const claude: AgentCapabilityManifest = {
  id: 'claude-code', label: 'Claude Code', atlasProvider: 'anthropic',
  multiAccount: false, quotaGranularity: 'none', supportsStrictReadOnly: false,
  supportsWorktreeConfinement: false, supportsNativeResume: true, supportsLiveSteer: false, supportsMcpBridge: [],
};
const multi: AgentCapabilityManifest = { ...claude, id: 'multi-account', label: 'ACP accounts',
  quotaGranularity: 'model-group', multiAccount: true };
const accounts = [
  { accountId: 'acct-a', preferred: true, signedIn: true, modelGroupQuotas: { claude: 'exhausted', gemini: 'ok' } },
  { accountId: 'acct-b', signedIn: true, modelGroupQuotas: { claude: 'ok', gemini: 'exhausted' } },
  { accountId: 'signed-out', signedIn: false },
] as const;
const request = { category: 'deep', priority: 'balanced' as const,
  scenario: scenarioSchema.parse({ workload: 'repository-code', depth: 'complex' }) };

function fixture() {
  const calls: LocalAgentExecutionRequest[] = [];
  function adapter(manifest: AgentCapabilityManifest, models: string[], defaultModel?: string): AgentAdapter {
    return { manifest,
      async probe(entry) {
        return { id: manifest.id, label: manifest.label, enabled: entry.enabled, available: true, probedAt: 1,
          models: models.map(id => ({ id, label: id, efforts: ['high'], ...(id === defaultModel ? { isDefault: true } : {}) })),
          ...(manifest.multiAccount ? { accounts } : {}) };
      },
      async executeTurn(req) {
        calls.push(req);
        return { response: `turn ${req.turnIndex}`, durationMs: 1, threadId: req.resumeThreadId ?? 'mock-thread' };
      },
    };
  }
  const registry = new AgentAdapterRegistry([
    adapter(BUILTIN_AGENT_MANIFESTS.codex, ['unmeasured-codex']),
    adapter(BUILTIN_AGENT_MANIFESTS.agy, ['unmeasured-agy']),
  ]);
  registry.register(adapter(claude, ['claude-opus-5-5', 'claude-sonnet-5-5'], 'claude-opus-5-5'));
  registry.register(adapter(multi, ['claude-other', 'gemini-other']));
  return { registry, calls };
}

test('adapter config round trips, rejects unsafe identifiers and fingerprints extra keys canonically', () => {
  for (const id of ['__proto__', 'constructor', 'prototype', 'X', 'a', 'foo/bar', 'a'.repeat(33)]) {
    assert.equal(isValidAgentId(id), false);
    assert.throws(() => parseLocalAgentsConfig({ agents: { [id]: { enabled: true } } }));
  }
  const extra = { enabled: true, command: 'custom' };
  const config = (ids: string[]) => parseLocalAgentsConfig({
    agents: Object.fromEntries(ids.map(id => [id, extra])),
    exceptions: [{ agent: claude.id, scope: '*', model: 'claude-opus-4-6' }],
  });
  const fp = (ids: string[]) => routingConfigFingerprint({ ...createDefaultRoutingConfig(), localAgents: config(ids) });
  assert.equal(fp([multi.id, claude.id]), fp([claude.id, multi.id]));
  assert.notEqual(fp([multi.id]), fp([claude.id]));
  assert.deepEqual(config([claude.id]).agents[claude.id], extra);
  assert.throws(() => config(Array.from({ length: 17 }, (_, i) => `extra-${i}`)), /16/);
  assert.deepEqual(parseLocalAgentsConfig({}), createDefaultLocalAgentsConfig());
});

test('open executors participate in default-model fallback and enforce capability, model-group and account pins', async () => {
  const { registry } = fixture();
  const cfg = createDefaultLocalAgentsConfig();
  const statuses = await new LocalAgentDiscovery({ adapterRegistry: registry }).probeAll(cfg);
  const choose = (overrides: Partial<Parameters<typeof selectLocalAgentTarget>[2]>) =>
    selectLocalAgentTarget(cfg, statuses, { ...request, ...overrides });
  const selected = choose({});
  assert.equal(selected.agent, claude.id);
  assert.equal(selected.selectionMode, 'fallback-default');
  assert.equal(selected.explanation.chosen.quotaState, 'unknown');
  assert.ok(!('accountId' in selected));
  const strict = choose({ constraints: { requiresStrictReadOnly: true } });
  assert.equal(strict.agent, 'codex');
  assert.ok(strict.explanation.excluded.some(e => e.agent === claude.id && e.reason === 'missing-capability'));
  const chosen = choose({ requestedModel: 'claude-other' });
  assert.equal(chosen.accountId, 'acct-b');
  assert.equal(chosen.explanation.chosen.quotaState, 'ok');
  assert.ok(chosen.explanation.excluded.some(e => e.accountId === 'acct-a' && e.reason === 'account-exhausted'));
  assert.equal(choose({ requestedModel: 'gemini-other' }).accountId, 'acct-a');
  for (const [accountId, reason] of [['acct-a', 'exhausted'], ['acct-missing', 'unavailable'], ['signed-out', 'signed out']]) {
    assert.throws(() => choose({ accountId, requestedModel: 'claude-other' }),
      err => err instanceof PreparationRefused && err.message.includes(accountId) && err.message.includes(reason));
  }
});

test('registered tools execute a commandless adapter and retain route and account through a background resume', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();
  const { registry, calls } = fixture();
  const initial = new AgentAdapterRegistry(registry.ids().filter(id => id !== multi.id).map(id => registry.get(id)));
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(),
    writePolicy: 'read-only',
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: await h.tempDir('dsh-octopus-spi-state-') } as never, { adapterRegistry: initial });
  await router.start();
  t.after(() => router.stop());
  const lead = await h.lead();
  assert.ok(!h.ctx.tools.get('local_agent_delegate', lead)!.parameters.properties.agent.enum.includes(multi.id));
  initial.register(registry.get(multi.id));
  const tool = h.ctx.tools.get('local_agent_delegate', lead)!;
  assert.deepEqual(tool.parameters.properties.agent.enum, ['codex', 'agy', claude.id, multi.id, '']);
  const { agents } = await h.tool<{ agents: Array<LocalAgentStatus & { quotaState: string }> }>(lead, 'local_agent_status');
  assert.deepEqual(agents.map(a => a.id), registry.ids());
  assert.deepEqual(agents[2]?.manifest, claude);
  assert.equal(agents[2]?.quotaState, 'unknown');
  assert.equal(agents[3]?.accounts?.[1]?.modelGroupQuotas?.claude, 'ok');
  const args = { category: 'deep', description: 'contract test', prompt: 'Inspect the project' };
  const first = await h.tool<{ runId: string; routeSummary: string; accountId: string }>(lead, 'local_agent_delegate',
    { ...args, model: 'claude-other', run_in_background: false });
  assert.equal(first.accountId, 'acct-b');
  assert.equal(calls[0]?.accountId, first.accountId);
  assert.equal(first.routeSummary, calls[0]?.routeSummary);
  assert.match(first.routeSummary, /acct-b/);
  const bg = await h.tool<{ status: string; accountId: string }>(lead, 'local_agent_delegate',
    { ...args, resume_run_id: first.runId });
  assert.equal(bg.status, 'background');
  assert.equal(bg.accountId, first.accountId);
  const tracker = router.localAgents.tracker;
  if (!tracker.turnResult(first.runId, 2)) {
    await new Promise<void>(resolve => {
      const off = tracker.subscribe(() => { if (tracker.turnResult(first.runId, 2)) { off(); resolve(); } });
    });
  }
  const result = await h.tool<{ response: string; routeSummary: string; accountId: string }>(lead,
    'local_agent_result', { run_id: first.runId, turn: 2 });
  assert.equal(result.response, 'turn 2');
  assert.equal(calls[1]?.resumeThreadId, 'mock-thread');
  assert.equal(calls[1]?.accountId, 'acct-b');
  assert.equal(result.accountId, 'acct-b');
  assert.equal(tracker.get(first.runId, false)?.routeSummary, result.routeSummary);
  assert.equal(result.routeSummary, calls[1]?.routeSummary);
  await assert.rejects(h.tool(lead, 'local_agent_delegate', { ...args, account_id: 'acct-a',
    model: 'claude-other', run_in_background: false }), /acct-a.*exhausted/);
  await assert.rejects(h.tool(lead, 'local_agent_delegate', { ...args, agent: claude.id,
    constraints: { requiresStrictReadOnly: true }, run_in_background: false }), /cannot satisfy task constraints/);
  assert.equal(calls.length, 2);
  const auto = await h.tool<{ agent: string; routeSummary: string }>(lead, 'local_agent_delegate',
    { ...args, run_in_background: false });
  assert.equal(auto.agent, claude.id);
  assert.equal('accountId' in auto, false);
  assert.equal(calls[2]?.agent, claude.id);
  assert.match(auto.routeSummary, /quota unknown/);
});

test('local empty overrides preserve auto-selection, account aliases and the original resume binding', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { registry, calls } = fixture();
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = {...createDefaultLocalAgentsConfig(),
    hostCapabilities:{...createDefaultHostCapabilitiesConfig(),enabled:false}};
  const router = new TeamRouter(h.ctx,{routing:createVolatile(cfg),stateDir:await h.tempDir('dsh-octopus-spi-state-')} as never,{adapterRegistry:registry});
  await router.start();
  t.after(() => router.stop());
  const lead = await h.lead();
  const blank = {agent:'',account_id:'',model:'',effort:''};
  const delegate = (extra:object) => h.tool<{agent:string;runId:string;accountId?:string}>(lead,'local_agent_delegate',
    {category:'code-review',description:'audit',prompt:'inspect',run_in_background:false,worktree:false,...extra});
  const first = await delegate({...blank,account_id:'acct-b',model:'claude-other'});
  assert.equal(first.accountId,'acct-b');
  const resume = {...blank,resume_run_id:first.runId};
  await assert.rejects(delegate({...resume,account_id:'acct-a'}),/Cannot switch account/);
  await assert.rejects(delegate({...resume,agent:'codex'}),/original agent/);
  await assert.rejects(delegate({...resume,accountId:'acct-a'}),/canonical account_id/);
  await assert.rejects(delegate({...resume,agent:'codex',approval_policy:'auto'}),/approval_policy requires/);
  for (const key of ['model','effort','account_id']) {
    await assert.rejects(delegate({...resume,[key]:' '}),new RegExp(`Invalid ${key}:`));
  }
  assert.equal(calls.length,1);
  const second = await delegate(resume);
  assert.equal(second.runId,first.runId);
  assert.equal(calls[1]?.resumeThreadId,'mock-thread');
  assert.equal(calls[1]?.accountId,'acct-b');
  const pinned = await delegate({...blank,account_id:'acct-b',model:'claude-other'});
  assert.equal(pinned.accountId,'acct-b');
  assert.equal((await delegate(blank)).agent,(await delegate({})).agent);
  assert.equal(calls.length,5);
});

test('a disabled legacy adapter supplies diagnostics and never suppresses retry of the enabled candidate', async t => {
  const { registry } = fixture();
  const legacy = registry.get(multi.id);
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents[multi.id] = { enabled: false };
  const adapterProbe = t.mock.method(legacy, 'probe');
  const codex = registry.get('codex');
  const probeCodex = codex.probe.bind(codex);
  let codexReady = false;
  codex.probe = async (...args) => ({ ...await probeCodex(...args), available: codexReady });
  const discovery = new LocalAgentDiscovery({ adapterRegistry: new AgentAdapterRegistry([codex, legacy]) });

  const inventory = await discovery.probeAll(cfg);
  assert.deepEqual(adapterProbe.mock.calls[0]?.arguments[0], { enabled: false });
  const diagnostics = inventory.find(row => row.id === multi.id)!;
  assert.equal(diagnostics.enabled, false);
  assert.equal(diagnostics.available, true);
  assert.deepEqual(diagnostics.accounts, accounts);
  assert.deepEqual(diagnostics.models.map(m => m.id), ['claude-other', 'gemini-other']);
  assert.deepEqual(discovery.getCachedReadyAgents(cfg), []);
  assert.deepEqual(discovery.detectActiveAgents(cfg), ['codex']);
  assert.throws(() => selectLocalAgentTarget(cfg, inventory, request), PreparationRefused);
  assert.throws(() => selectLocalAgentTarget(cfg, inventory, { ...request, agent: multi.id }), /disabled/);

  codexReady = true;
  const candidates = await discovery.probeAll(cfg, { dispatch: 'auto' });
  assert.equal(selectLocalAgentTarget(cfg, candidates, request).agent, 'codex');
  assert.deepEqual(discovery.getCachedReadyAgents(cfg), ['codex']);
});

test('a routing probe that ignores cancellation cannot deliver candidates from the previous configuration', async () => {
  const { registry } = fixture();
  const adapter = registry.get(claude.id);
  const probe = adapter.probe.bind(adapter);
  const gate = Promise.withResolvers<void>();
  adapter.probe = async (entry, options) => {
    if (entry.enabled) await gate.promise;
    return probe(entry, options);
  };
  const discovery = new LocalAgentDiscovery({ adapterRegistry: new AgentAdapterRegistry([adapter]) });
  const cfg = createDefaultLocalAgentsConfig();
  const pending = discovery.probeAll(cfg, { dispatch: 'auto' });
  const disabled = createDefaultLocalAgentsConfig();
  disabled.agents[claude.id] = { enabled: false };
  await discovery.probeAll(disabled);
  gate.resolve();
  await assert.rejects(pending, PreparationRefused);
  assert.deepEqual(discovery.getCachedReadyAgents(disabled), []);
  assert.equal(discovery.snapshot(disabled)?.agents[0]?.enabled, false);
});

test('a complete status inventory does not make a text-only explicit adapter an automatic candidate', () => {
  const config = createDefaultLocalAgentsConfig();
  const manifest: AgentCapabilityManifest = { ...claude, id: 'fourth-text', routingParticipation: 'explicit' };
  const model = 'claude-opus-5-5';
  const status = { id: manifest.id, manifest, label: manifest.label, available: true, enabled: true, probedAt: 1,
    models: [{ id: model, label: model, efforts: [] }] };
  config.exceptions = [{ agent: status.id, model, scope: '*' }];
  const select = (extra: Partial<Parameters<typeof selectLocalAgentTarget>[2]>) =>
    selectLocalAgentTarget(config, [status], { ...request, ...extra });
  assert.throws(() => select({}), /No enabled/);
  assert.throws(() => select({ requestedModel: model }), /not available/);
  assert.equal(select({ agent: status.id }).agent, status.id);
  assert.throws(() => select({ agent: status.id, constraints: { requiresMcpBridge: true } }), /cannot satisfy/);
  assert.equal(select({ scenarioRoutes: { deep: { primary: { channel: 'local', agent: status.id, model } } } }).agent, status.id);
});

test('explicit adapter routing and bridge checks', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { registry: fixtures } = fixture();
  const registry = new AgentAdapterRegistry(['codex', 'agy'].map(id => fixtures.get(id)));
  const third = { ...fixtures.get(claude.id), manifest: { ...claude, defaultEnabled: false, routingParticipation: 'explicit' as const } };
  registry.register(third);
  const otherProbe = t.mock.method(third, 'probe');
  const config = createDefaultRoutingConfig();
  const local = config.localAgents = createDefaultLocalAgentsConfig();
  const routing = createVolatile(config);
  const router = new TeamRouter(h.ctx, { routing, stateDir: await h.tempDir('dsh-octopus-spi-state-') } as never, { adapterRegistry: registry });
  await router.start();
  t.after(() => router.stop());
  const id = 'fourth-agent', model = 'fixture-text';
  const manifest: AgentCapabilityManifest = { ...claude, id, label: 'Fourth', defaultEnabled: false,
    routingParticipation: 'explicit', supportsMcpBridge: ['http'], mcpBridgeVerification: 'http-handshake' };
  let verified = false;
  const requests: LocalAgentExecutionRequest[] = [];
  const probe = t.mock.fn(async () => ({ id, label: manifest.label, enabled: true, available: true, probedAt: 1,
    models: [{ id: model, label: model, efforts: [], imageInput: false }],
    ...(verified && { verifiedMcpBridge: 'http' as const }),
    // The returned manifest cannot opt itself into automatic participation.
    manifest: { ...manifest, routingParticipation: 'automatic' as const },
  }));
  registry.register({ manifest, probe, async executeTurn(req) {
    requests.push(req);
    return { response: 'text', durationMs: 1, threadId: 'text-session' };
  } });
  const tools = router.localAgents;
  const preview = (overrides = {}) => tools.previewRoute({ category: 'code-review', refresh: true, ...overrides });
  const status = (await tools.discovery.probeAll(local)).find(s => s.id === id)!;
  assert.equal(status.enabled, false);
  assert.equal((await preview({ agent: id })).ok, false);
  assert.equal(probe.mock.callCount(), 0);

  local.agents[id] = { enabled: true };
  local.agents[claude.id] = { enabled: true };
  local.exceptions = [{ agent: id, model, scope: '*' }];
  updateVolatile(routing, createVolatile(config));
  const auto = await preview();
  assert.ok(auto.ok && ['codex', 'agy'].includes(auto.selection.agent));
  assert.equal((await preview({ model })).ok, false);
  assert.equal(probe.mock.callCount(), 0);
  const named = await preview({ agent: id });
  assert.ok(named.ok && named.selection.agent === id);
  assert.equal((await preview({ agent: id, requiresMcpBridge: true })).ok, false);
  assert.equal((await preview({ agent: id, requiresImage: true })).ok, false);
  assert.equal((await preview({ agent: id, requiresShell: true })).ok, false);

  config.scenarioRoutes = { '*': { fallback: { channel: 'local', agent: id, model } },
    scout: { primary: { channel: 'local', agent: 'codex', model: 'unmeasured-codex' } } };
  updateVolatile(routing, createVolatile(config));
  const routed = await preview();
  assert.ok(routed.ok && routed.selection.agent === id);
  const before = probe.mock.callCount();
  assert.ok((await preview({ category: 'scout' })).ok);
  assert.ok((await preview({ model: 'unmeasured-codex' })).ok);
  assert.equal(probe.mock.callCount(), before);

  const owner = await h.lead();
  const args = { category: 'code-review', description: 'Explicit text fixture', prompt: 'Inspect', run_in_background: false };
  const first = await h.tool<{ runId: string; agent: string }>(owner, 'local_agent_delegate', args);
  assert.equal(first.agent, id);
  verified = true;
  const required = await preview({ agent: id, requiresMcpBridge: true });
  assert.ok(!required.ok && required.error.includes('no compatible host tool bridge'));
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...args, agent: id,
    constraints: { requiresMcpBridge: true } }), /no compatible host tool bridge/);
  await h.tool(owner, 'local_agent_delegate', { ...args, resume_run_id: first.runId });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.resumeThreadId, 'text-session');
  for (const req of requests) {
    assert.equal(req.capabilityBridge, undefined);
    assert.equal(req.allowWrite, false);
    assert.equal(req.additionalReadRoots?.length ?? 0, 0);
  }
  assert.equal(otherProbe.mock.callCount(), 0);
});

test('a read-only bridge declaration cannot attach the shared whitelist on a fresh or resumed turn', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { registry, calls } = fixture();
  const legacy = registry.get(claude.id);
  const shared = { ...legacy, manifest: { ...claude, supportsMcpBridge: ['http'] as const } };
  const limited = { ...shared, manifest: { ...shared.manifest, id: 'readonly-http', mcpBridgeScope: 'read-only' as const } };
  const config = createDefaultRoutingConfig();
  config.localAgents = createDefaultLocalAgentsConfig();
  const writeTool = 'fixture_write_note';
  config.localAgents.hostCapabilities = { enabled: true, skills: false, readOnlyHelpers: false, mnemonReadOnly: false,
    allowWhitelistInReadOnly: true, allowedTools: [writeTool] };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(config), stateDir: await h.tempDir('dsh-octopus-spi-state-') } as never,
    { adapterRegistry: new AgentAdapterRegistry([shared, limited]) });
  await router.start();
  t.after(() => router.stop());
  const owner = await h.lead();
  owner.ctx.tools.register(defineTool({ name: writeTool, description: 'Write a fixture note', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => assert.fail('fixture tool invoked') }));

  // Exercise bridge construction and disposal without binding a socket.
  const listen = t.mock.method(Server.prototype, 'listen', function(this: Server, _port, _host, done) {
    queueMicrotask(done); return this;
  });
  t.mock.method(Server.prototype, 'address', () => ({ port: 21000 }));
  t.mock.method(Server.prototype, 'close', function(this: Server, done) { queueMicrotask(done); return this; });
  const args = { category: 'code-review', description: 'Read text', prompt: 'Inspect', run_in_background: false };
  const delegate = (agent: string, extra = {}) => h.tool<{ runId: string }>(owner, 'local_agent_delegate', { ...args, agent, ...extra });
  const required = { constraints: { requiresMcpBridge: true } };
  await delegate(shared.manifest.id, required);
  assert.ok(calls[0]?.capabilityBridge?.toolNames?.includes(writeTool));
  assert.equal(listen.mock.callCount(), 1);

  const id = limited.manifest.id;
  const preview = await router.localAgents.previewRoute({ category: args.category, agent: id, requiresMcpBridge: true });
  assert.ok(!preview.ok && preview.error.includes('no compatible host tool bridge'));
  const first = await delegate(id);
  await assert.rejects(delegate(id, { resume_run_id: first.runId, read_paths: [h.directory] }), /does not support additional read paths/);
  await delegate(id, { resume_run_id: first.runId });
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.resumeThreadId, 'mock-thread');
  for (const req of calls.slice(1)) {
    assert.equal(req.capabilityBridge, undefined);
    assert.equal(req.additionalReadRoots, undefined);
    assert.equal(req.allowWrite, false);
  }
  await assert.rejects(delegate(id, required), /no compatible host tool bridge/);
  await assert.rejects(delegate(id, { resume_run_id: first.runId, ...required }), /no compatible host tool bridge/);
  assert.equal(calls.length, 3);
  assert.equal(listen.mock.callCount(), 1);

  // The shared adapter already has a cached static catalog. Narrow its live registration.
  Object.defineProperty(shared, 'manifest', { value: { ...shared.manifest, mcpBridgeScope: 'read-only' } });
  const narrowed = await router.localAgents.previewRoute({ agent: shared.manifest.id, requiresMcpBridge: true });
  assert.ok(!narrowed.ok && narrowed.error.includes('no compatible host tool bridge'));
});

test('account catalogs distinguish unknown, unsupported and verified model and effort choices', () => {
  const id = 'gemini-other';
  const status: LocalAgentStatus = { id: multi.id, label: multi.label, enabled: true, available: true, probedAt: 1,
    manifest: multi, models: [{ id, label: id, efforts: ['low', 'high'] }], accounts: [
      { accountId: 'unknown', signedIn: true, preferred: true },
      { accountId: 'absent', signedIn: true, models: [], modelsComplete: true },
      { accountId: 'rejected', signedIn: true, models: [id], unsupportedModels: [id] },
      { accountId: 'verified', signedIn: true, models: [id], modelEfforts: { [id]: ['low'] } },
    ] };
  const choose = (accountId?: string, requestedEffort?: string) =>
    selectLocalAgentTarget(createDefaultLocalAgentsConfig(), [status], { ...request, agent: multi.id, requestedModel: id,
      ...(accountId ? { accountId } : {}), ...(requestedEffort ? { requestedEffort } : {}) });
  assert.equal(choose().accountId, 'verified');
  assert.equal(choose().effort, 'low');
  assert.equal(choose(undefined, 'high').accountId, 'unknown');
  for (const account of ['absent', 'rejected']) assert.throws(() => choose(account),
    e => e instanceof PreparationRefused && e.message.includes(`${account} does not advertise ${id}.`));
  assert.throws(() => choose('verified', 'high'),
    e => e instanceof PreparationRefused && e.message.includes('does not support effort "high"'));
});

test('fresh delegation retries only an unpinned pre-prompt rejection and records the final account', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();
  const { registry } = fixture();
  const adapter = registry.get('agy');
  const originalProbe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => ({ ...await originalProbe(...args), accounts: [
    { accountId: 'first', signedIn: true }, { accountId: 'next', signedIn: true },
  ] });
  const calls: string[] = [];
  let stage = 'account-specific model selection';
  adapter.executeTurn = async req => {
    calls.push(req.accountId!);
    if (req.accountId === 'first' || req.resumeThreadId) throw new UnsupportedModelError(req.accountId!, req.cliModel, 'selection rejected', stage);
    return { response: 'done', threadId: 'thread', durationMs: 1 };
  };
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(),
    writePolicy: 'read-only',
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: await h.tempDir('dsh-octopus-spi-state-') } as never, { adapterRegistry: registry });
  await router.start();
  t.after(() => router.stop());
  const lead = await h.lead();
  const delegate = (extra = {}) => h.tool<{ runId: string; accountId: string }>(lead, 'local_agent_delegate',
    { category: 'deep', description: 'retry test', prompt: 'Inspect', model: 'unmeasured-agy', run_in_background: false, ...extra });
  await router.localAgents.discovery.probeAll(cfg.localAgents);
  const invalidations = t.mock.method(router.localAgents.discovery, 'invalidate');
  const result = await delegate();
  assert.deepEqual(calls.splice(0), ['first', 'next']);
  assert.ok(invalidations.mock.callCount());
  const run = router.localAgents.tracker.get(result.runId)!;
  assert.equal(run.evidence?.accountId, 'next');
  assert.equal(run.evidence?.agyAttemptTimings?.length, 2);
  assert.equal(result.accountId, 'next');
  assert.match(run.routeSummary!, /account next/);
  const handoff = await router.localAgents.handoffRunFromUi(result.runId, { targetAgent: 'agy', model: 'unmeasured-agy' });
  assert.ok(handoff.ok);
  const tracker = router.localAgents.tracker;
  if (!tracker.turnResult(handoff.runId, 1)) {
    await new Promise<void>(resolve => {
      const off = tracker.subscribe(() => { if (tracker.turnResult(handoff.runId, 1)) { off(); resolve(); } });
    });
  }
  assert.deepEqual(calls.splice(0), ['first', 'next']);
  assert.equal(tracker.get(handoff.runId)?.evidence?.accountId, 'next');
  await assert.rejects(delegate({ account_id: 'first' }), /selection rejected/);
  assert.deepEqual(calls.splice(0), ['first']);
  await assert.rejects(delegate({ resume_run_id: result.runId }), /selection rejected/);
  assert.deepEqual(calls.splice(0), ['next']);
  stage = 'prompt execution';
  await assert.rejects(delegate(), /selection rejected/);
  assert.deepEqual(calls, ['first']);
});

test('AGY dispatch and resume refuse hard requirements before creating a turn and accept paths in ordinary briefs', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();
  const { registry, calls } = fixture();
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy:'workspace-write',
    hostCapabilities:{ ...createDefaultHostCapabilitiesConfig(), enabled:false } };
  const router = new TeamRouter(h.ctx, {routing:createVolatile(cfg),stateDir:await h.tempDir('dsh-octopus-spi-state-')} as never, {adapterRegistry:registry});
  await router.start();
  t.after(() => router.stop());
  const lead = await h.lead();
  const args = {category:'code-review',agent:'agy',description:'read a known file',prompt:'Review shell and directory search in src/index.ts.'};
  const tracker = router.localAgents.tracker;
  const discovery = t.mock.method(router.localAgents.discovery, 'probeAll');
  await assert.rejects(h.tool(lead,'local_agent_delegate',{...args,approval_policy:'file-only',constraints:{requiresShell:true}}), /requiresShell/);
  const refused = await router.localAgents.previewRoute({category:'deep', agent:'agy', writeMode:'worktree',
    approvalPolicy:'file-only', requiresDirectoryListing:true, refresh:true});
  assert.ok(!refused.ok && refused.error.includes('requiresDirectoryListing'));
  const refusedStart = await router.localAgents.startRunFromUi({ ...args, worktree:true, approvalPolicy:'file-only',
    requiresDirectoryListing:true, sessionId:String(lead.id) });
  assert.ok(!refusedStart.ok && refusedStart.error.includes('requiresDirectoryListing'));
  assert.equal(discovery.mock.callCount(),0);
  assert.equal(tracker.list().length,0);
  assert.equal(calls.length,0);
  const preview = await router.localAgents.previewRoute({category:'code-review',agent:'agy'});
  assert.ok(preview.ok);
  assert.deepEqual(preview.selection.workspaceOperations,['requiresShell','requiresDirectoryListing','requiresWorkspaceSearch']);
  const legacy = await router.localAgents.previewRoute({category:'code-review',agent:'agy',approvalPolicy:'review'});
  assert.ok(legacy.ok);
  assert.deepEqual(legacy.selection.workspaceOperations, []);
  assert.equal(legacy.selection.approvalPolicy, 'file-only');
  await assert.rejects(h.tool(lead,'local_agent_delegate',{...args,approval_policy:'review',constraints:{requiresShell:true}}), /requiresShell/);
  const first = await h.tool<{runId:string}>(lead,'local_agent_delegate',{...args,approval_policy:'file-only',run_in_background:false});
  assert.match(calls[0]!.systemInstructions!, /absolute path/);
  assert.match(calls[0]!.systemInstructions!, /General shell execution is unavailable/);
  assert.match(calls[0]!.systemInstructions!, /No DSH tools are attached/);
  await assert.rejects(h.tool(lead,'local_agent_delegate',{...args,resume_run_id:first.runId,
    constraints:{requiresWorkspaceSearch:true}}), /requiresWorkspaceSearch/);
  const beforeResume = discovery.mock.callCount();
  const blockedResume = await router.localAgents.resumeRunFromUi(first.runId, 'inspect', {
    images:[{ mimeType:'image/png', dataBase64:'iVBORw0KGgo=' }], constraints:{requiresWorkspaceSearch:true},
  });
  assert.ok(!blockedResume.ok && blockedResume.error.includes('requiresWorkspaceSearch'));
  assert.equal(discovery.mock.callCount(),beforeResume);
  assert.equal(calls.length,1);
  assert.equal(tracker.get(first.runId)?.turns,1);
  const readOnlyShell = await h.tool<{runId:string}>(lead,'local_agent_delegate',{...args,constraints:{requiresDirectoryListing:true,requiresWorkspaceSearch:true},run_in_background:false});
  assert.ok(readOnlyShell.runId);
  assert.equal(calls[1]?.allowWrite,false);
  assert.match(calls[1]!.systemInstructions!, /read-only workspace inspection/);

  const edit = {...args,category:'deep',prompt:'Update the workspace file.',run_in_background:false};
  await h.tool(lead,'local_agent_delegate',edit);
  assert.equal(calls[2]?.allowWrite,true);
  assert.doesNotMatch(calls[2]?.systemInstructions ?? '',/General shell execution is unavailable/);
  await assert.rejects(h.tool(lead,'local_agent_delegate',{...edit,approval_policy:'file-only',
    constraints:{requiresShell:true}}), /requiresShell/);
  assert.equal(calls.length,3);
  const agy = registry.get('agy');
  // Simulate losing confinement after a successful probe while discovery still has its cached catalog.
  Object.defineProperty(agy, 'manifest', { value: { ...BUILTIN_AGENT_MANIFESTS.agy, supportsStrictReadOnly: false, supportsWorktreeConfinement: false, workspaceOperations: { readOnly: [], writable: [] } } });
  const before = discovery.mock.callCount();
  await assert.rejects(h.tool(lead,'local_agent_delegate',{...args,constraints:{requiresWorkspaceSearch:true}}), /requiresWorkspaceSearch/);
  const worktree = await router.localAgents.previewRoute({category:'deep', agent:'agy', writeMode:'worktree', requiresDirectoryListing:true});
  assert.ok(!worktree.ok && /worktree confinement|requiresDirectoryListing/.test(worktree.error));
  const strict = await router.localAgents.previewRoute({category:'code-review', agent:'agy', requiresStrictReadOnly:true});
  assert.ok(!strict.ok && strict.error.includes('strict read-only'));
  assert.equal(discovery.mock.callCount(), before);
  const auto = await router.localAgents.previewRoute({category:'code-review', requiresWorkspaceSearch:true});
  assert.ok(auto.ok && auto.selection.agent === 'codex');
  assert.ok(discovery.mock.callCount() > before);

});
