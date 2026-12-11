import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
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
  function adapter(manifest: AgentCapabilityManifest, models: string[]): AgentAdapter {
    return { manifest,
      async probe(entry) {
        return { id: manifest.id, label: manifest.label, enabled: entry.enabled, available: true, probedAt: 1,
          models: models.map(id => ({ id, label: id, efforts: ['high'] })),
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
  registry.register(adapter(claude, ['claude-opus-5-5', 'claude-sonnet-5-5']));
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

test('open executors rank against built-ins and enforce capability, model-group and account pins', async () => {
  const { registry } = fixture();
  const cfg = createDefaultLocalAgentsConfig();
  const statuses = await new LocalAgentDiscovery({ adapterRegistry: registry }).probeAll(cfg);
  const choose = (overrides: Partial<Parameters<typeof selectLocalAgentTarget>[2]>) =>
    selectLocalAgentTarget(cfg, statuses, { ...request, ...overrides });
  const selected = choose({});
  assert.equal(selected.agent, claude.id);
  assert.equal(selected.selectionMode, 'auto-ranked');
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
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), priority: 'local-first',
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: h.directory } as never, { adapterRegistry: initial });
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
  await assert.rejects(h.tool(lead, 'local_agent_delegate', { ...args, accountId: 'acct-a',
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
  const h = await NativeHarness.create({},false,{mountRouter:false});
  t.after(() => h.close());
  const { registry, calls } = fixture();
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = {...createDefaultLocalAgentsConfig(),priority:'local-first',
    hostCapabilities:{...createDefaultHostCapabilitiesConfig(),enabled:false}};
  const router = new TeamRouter(h.ctx,{routing:createVolatile(cfg),stateDir:h.directory} as never,{adapterRegistry:registry});
  await router.start();
  t.after(() => router.stop());
  const lead = await h.lead();
  const blank = {agent:'',accountId:'',account_id:'',model:'',effort:''};
  const delegate = (extra:object) => h.tool<{agent:string;runId:string;accountId?:string}>(lead,'local_agent_delegate',
    {category:'code-review',description:'audit',prompt:'inspect',run_in_background:false,worktree:false,...extra});
  const first = await delegate({...blank,account_id:'acct-b',model:'claude-other'});
  assert.equal(first.accountId,'acct-b');
  const resume = {...blank,resume_run_id:first.runId};
  await assert.rejects(delegate({...resume,accountId:'acct-a'}),/Cannot switch account/);
  await assert.rejects(delegate({...resume,agent:'codex'}),/original agent/);
  await assert.rejects(delegate({...resume,accountId:'acct-a',account_id:'acct-b'}),/Conflicting account IDs/);
  await assert.rejects(delegate({...resume,agent:'codex',approval_policy:'auto'}),/approval_policy requires/);
  for (const key of ['model','effort','accountId','account_id']) {
    await assert.rejects(delegate({...resume,[key]:' '}),new RegExp(`Invalid ${key}:`));
  }
  assert.equal(calls.length,1);
  const second = await delegate(resume);
  assert.equal(second.runId,first.runId);
  assert.equal(calls[1]?.resumeThreadId,'mock-thread');
  assert.equal(calls[1]?.accountId,'acct-b');
  const pinned = await delegate({...blank,accountId:'acct-b',model:'claude-other'});
  assert.equal(pinned.accountId,'acct-b');
  assert.equal((await delegate(blank)).agent,(await delegate({})).agent);
  assert.equal(calls.length,5);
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
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), priority: 'local-first',
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: h.directory } as never, { adapterRegistry: registry });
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
  await assert.rejects(delegate({ accountId: 'first' }), /selection rejected/);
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
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), priority:'local-first', writePolicy:'workspace-write',
    hostCapabilities:{ ...createDefaultHostCapabilitiesConfig(), enabled:false } };
  const router = new TeamRouter(h.ctx, {routing:createVolatile(cfg),stateDir:h.directory} as never, {adapterRegistry:registry});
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
