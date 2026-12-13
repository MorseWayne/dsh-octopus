import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { safeSlice } from '../src/core/local-agent-runs.ts';
import {
  buildLocalAgentsGuidance,
  createDefaultLocalAgentsConfig,
  createDefaultHostCapabilitiesConfig,
  MAX_ALLOWED_HOST_TOOLS,
  effectiveLocalAgentWritePolicy,
  effectiveLocalAgentsConfig,
  parseAgyModelsOutput,
  parseCodexModelList,
  parseLocalAgentsConfig,
  resolveCliModelInvocation,
  recommendScenarioRoutes, scenarioPreviews, LocalCandidatesUnavailable,
  selectLocalAgentTarget,
  shouldAutoWorktree,
  type LocalAgentStatus,
} from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, parseRoutingConfig, routingConfigFingerprint, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import { scenarioSchema } from '../src/core/reviewed-routing.ts';
import { LocalAgentDiscovery, localAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import {
  buildAgyPrintArgs,
  buildAgyReadOnlySettings,
  buildAgyStreamInput,
  buildCodexExecArgs,
  createAgyStreamParserState,
  parseAgyJsonOutput,
  parseAgyStreamLine,
  parseCodexExecJsonl,
  parseCodexStreamLine,
} from '../src/adapter/dsh/local-agent-executor.ts';
import {
  presentLocalAgentDelegateCall,
  presentLocalAgentDelegateResult,
  presentLocalAgentStatusCall,
  presentLocalAgentStatusResult,
} from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import {
  localAgentCancelRoute,
  localAgentResumeRoute,
  localAgentRunsRoute,
  localAgentStreamRoute,
} from '../src/adapter/dsh/local-agent-run-routes.ts';
import {
  createLocalAgentWorktree,
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  mergeLocalAgentWorktree,
} from '../src/adapter/dsh/local-agent-worktree.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { localAgentsEn, localAgentsZh } from '../src/ui/local-agents-copy.ts';
import {
  localAgentCancelUrl,
  localAgentRunAddress,
  localAgentRunsUrl,
  parseLocalAgentRunAddress,
} from '../src/ui/local-agent-runs-client.ts';
import { localAgentStatusUrl } from '../src/ui/local-agent-status.ts';
import { RoutingEditor, type RoutingForm, type RoutingFormSnapshot } from '../src/ui/routing-editor.ts';
import { fixtureAgyAdapter, NativeHarness } from './helpers.ts';

const SAMPLE_AGY_MODELS = `Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`;

const SAMPLE_CODEX_LIST = {
  data: [
    {
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: 'low',
      inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
        { reasoningEffort: 'ultra' },
      ],
    },
    {
      id: 'gpt-6.2-astra',
      displayName: 'GPT-6.2-Astra',
      hidden: false,
      isDefault: false,
      defaultReasoningEffort: 'low',
      inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'xhigh' },
        { reasoningEffort: 'max' },
      ],
    },
    {
      id: 'hidden-internal',
      displayName: 'Hidden',
      hidden: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
    },
  ],
};

function sampleStatuses(): LocalAgentStatus[] {
  return [
    {
      id: 'codex',
      label: 'Codex CLI',
      enabled: true,
      available: true,
      command: '/usr/local/bin/codex',
      version: '0.174.0',
      signedIn: true,
      models: parseCodexModelList(SAMPLE_CODEX_LIST),
      probedAt: Date.now(),
    },
    {
      id: 'agy',
      label: 'Antigravity (AGY)',
      enabled: true,
      available: true,
      command: '/usr/local/bin/agy',
      version: '1.5.25',
      signedIn: true,
      models: parseAgyModelsOutput(SAMPLE_AGY_MODELS),
      probedAt: Date.now(),
    },
  ];
}

test('localAgents config schema validates cleanly and preserves legacy fingerprints when omitted', () => {
  const legacy = createDefaultRoutingConfig();
  const legacyFp = routingConfigFingerprint(legacy);
  assert.equal(parseRoutingConfig(legacy).localAgents, undefined);
  assert.equal(routingConfigFingerprint(parseRoutingConfig(legacy)), legacyFp);

  const parsed = parseLocalAgentsConfig({
    priority: 'local-first',
    agents: {
      codex: { enabled: true, command: '/home/u/.local/bin/codex' },
      agy: { enabled: false },
    },
    exceptions: [
      { agent: 'codex', scope: '*', model: 'gpt-6.2-sol', effort: 'medium' },
      { agent: 'codex', scope: 'code-review', model: 'gpt-6.2-astra', effort: 'high' },
    ],
    allowWrite: true,
    timeoutSeconds: 900,
  });
  assert.equal(parsed.priority, 'local-first');
  assert.equal(parsed.writePolicy, 'workspace-write');
  assert.ok(!Object.hasOwn(parsed, 'allowWrite'));
  assert.equal(parsed.timeoutSeconds, 900);
  assert.equal(parsed.agents.agy.enabled, false);
  assert.equal(parsed.exceptions.length, 2);

  assert.throws(() => parseLocalAgentsConfig({
    exceptions: [
      { agent: 'codex', scope: 'code-review', model: 'gpt-6.2-astra' },
      { agent: 'codex', scope: 'code-review', model: 'gpt-6.2-sol' },
    ],
  }), /duplicate exception/);
  assert.throws(() => parseLocalAgentsConfig({ timeoutSeconds: 5 }), /timeoutSeconds/);
  assert.throws(() => parseLocalAgentsConfig({ priority: 'invalid' }), /priority/);
});

test('normalizes host capabilities and preserves explicit Fast Mode for either CLI', () => {
  const legacy = parseLocalAgentsConfig({});
  assert.ok(!Object.hasOwn(legacy, 'hostCapabilities'));
  assert.ok(!Object.hasOwn(legacy.agents.codex, 'fastMode'));
  const defaults = createDefaultHostCapabilitiesConfig();
  const cfg = parseLocalAgentsConfig({
    hostCapabilities: { ...defaults, skills: false, allowedTools: ['z.saved', 'a', 'z.saved'] },
    agents: { codex: { enabled: true, fastMode: false }, agy: { enabled: false, fastMode: true } },
  });
  assert.deepEqual(cfg.hostCapabilities, { ...defaults, skills: false, allowedTools: ['a', 'z.saved'] });
  assert.equal(cfg.agents.codex.fastMode, false);
  assert.equal(cfg.agents.agy.fastMode, true);
  assert.deepEqual(parseRoutingConfig({ ...createDefaultRoutingConfig(), localAgents: cfg }).localAgents, cfg);
  for (const id of ['codex', 'agy']) {
    assert.throws(() => parseLocalAgentsConfig({ agents: { [id]: { enabled: true, fastMode: 'false' } } }), /fastMode/);
  }
  for (const key of ['enabled', 'mnemonReadOnly', 'skills', 'readOnlyHelpers', 'allowWhitelistInReadOnly']) {
    assert.throws(() => parseLocalAgentsConfig({ hostCapabilities: { ...defaults, [key]: 1 } }), /boolean/);
  }
  for (const allowedTools of [null, 'tool', [''], [' leading-space'], ['a'.repeat(129)], [2], new Array(1),
    Object.assign(['a'], { extra: 'bad' }), Array(MAX_ALLOWED_HOST_TOOLS + 1).fill('x')]) {
    assert.throws(() => parseLocalAgentsConfig({ hostCapabilities: { ...defaults, allowedTools } }), /allowedTools/);
  }
  assert.throws(() => parseLocalAgentsConfig({ hostCapabilities: { ...defaults, extra: true } }), /unknown field/);
});

test('parses nonempty Codex service tiers without adding fields to legacy model rows', () => {
  const [withTiers, legacy] = parseCodexModelList([
    { id: 'new', serviceTiers: ['standard', { id: ' priority ' }, 'priority', '', null, { id: 7 }], defaultServiceTier: ' priority ' },
    { id: 'old', serviceTiers: [null, {}], defaultServiceTier: '   ' },
  ]);
  assert.deepEqual(withTiers?.serviceTiers, ['standard', 'priority']);
  assert.equal(withTiers?.defaultServiceTier, 'priority');
  assert.ok(legacy && !Object.hasOwn(legacy, 'serviceTiers') && !Object.hasOwn(legacy, 'defaultServiceTier'));
});

test('parses AGY variant models and Codex app-server model/list accurately', () => {
  const agyModels = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
  const neon = agyModels.find(m => m.id === 'gemini-4-neon');
  assert.ok(neon);
  assert.equal(neon.label, 'Gemini 4 Neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(resolveCliModelInvocation(neon, 'xhigh'), { cliModel: 'gemini-4-neon-xhigh' });

  const opus = agyModels.find(m => m.id === 'claude-opus-5-5');
  assert.ok(opus);
  assert.deepEqual(opus.efforts, ['low', 'medium', 'high']);
  assert.deepEqual(resolveCliModelInvocation(opus, 'high'), { cliModel: 'claude-opus-5-5-high' });

  const orch = agyModels.find(m => m.id === 'gemini-pro-orchestrator-neon');
  assert.ok(orch);
  assert.deepEqual(orch.efforts, []);
  assert.deepEqual(resolveCliModelInvocation(orch), { cliModel: 'gemini-pro-orchestrator-neon' });

  const codexModels = parseCodexModelList(SAMPLE_CODEX_LIST);
  assert.deepEqual(codexModels.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra']);
  assert.deepEqual(resolveCliModelInvocation(codexModels[0]!, 'high'), { cliModel: 'gpt-6.2-sol', cliEffort: 'high' });
});

test('built-in opt-outs exclude exceptions, ranking and both recommended endpoints without hiding explicit choices', () => {
  const statuses = sampleStatuses();
  const scenario = scenarioSchema.parse({workload:'visual', depth:'routine'});
  const request = {category:'visual-engineering', scenario};
  for (const id of ['codex', 'agy'] as const) {
    const local = createDefaultLocalAgentsConfig();
    local.priority = 'local-first';
    const target = statuses.find(s => s.id === id)!;
    const other = statuses.find(s => s.id !== id)!;
    const endpoint = {channel:'local' as const,agent:id,model:target.models[0]!.id};
    local.exceptions = ['*', request.category].map(scope => ({agent:id,scope,model:endpoint.model}));
    assert.equal(selectLocalAgentTarget(local,statuses,request).agent,id);
    local.agents[id].autoParticipate = false;
    assert.deepEqual(parseLocalAgentsConfig(local),local);
    assert.equal(selectLocalAgentTarget(local,statuses,request).agent,other.id);
    assert.equal(selectLocalAgentTarget(local,statuses,{...request,agent:id}).agent,id);
    assert.throws(() => selectLocalAgentTarget(local,statuses,{...request,requestedModel:endpoint.model}),/not available/);
    const rules = { [request.category]: {primary:endpoint} };
    const fallback = { [request.category]: {primary:{...endpoint,agent:other.id,model:'missing'},fallback:endpoint} };
    assert.equal(selectLocalAgentTarget(local,statuses,{...request,scenarioRoutes:rules}).selectionMode,'scenario-primary');
    assert.equal(selectLocalAgentTarget(local,statuses,{...request,scenarioRoutes:fallback}).selectionMode,'scenario-fallback');
    for (const rule of Object.values(recommendScenarioRoutes(statuses,undefined,local,[],undefined,rules))) {
      assert.equal(rule.primary?.channel === 'local' && rule.primary.agent,other.id);
      if (rule.fallback?.channel === 'local') assert.equal(rule.fallback.agent,other.id);
    }
    local.agents[other.id]!.autoParticipate = false;
    assert.throws(() => selectLocalAgentTarget(local,statuses,request),LocalCandidatesUnavailable);
    assert.deepEqual(scenarioPreviews(statuses,undefined,local).engineering,{});
    assert.deepEqual(recommendScenarioRoutes(statuses,undefined,local).engineering,{});
    const catalog = {groups:[{id:'offline',name:'DSH',models:[{id:'only',name:'Only'}]}],failures:[]};
    assert.deepEqual(recommendScenarioRoutes(statuses,catalog,local).engineering,
      {primary:{channel:'dsh',provider:'offline',model:'only'}});
  }
});

test('automatic discovery filters opt-outs even with warm inventory and the legacy OpenCode selector', async () => {
  const local = createDefaultLocalAgentsConfig();
  const probes:string[] = [];
  const discovery = new LocalAgentDiscovery({adapters:[fixtureAgyAdapter],probeFn:async id => {
    probes.push(id);
    return sampleStatuses().find(s => s.id === id)!;
  }});
  const inventory = await discovery.probeAll(local);
  assert.deepEqual(inventory.map(s=>s.autoParticipate),[true,true]);
  local.agents.codex.autoParticipate = false;
  local.agents.agy.autoParticipate = false;
  probes.length = 0;
  const status = await localAgentStatusRoute(() => local,discovery)
    .fetch(new Request('http://fixture.invalid/api/octopus/status?snapshot=1'));
  assert.deepEqual((await status.json()).agents.map((s: LocalAgentStatus) => s.autoParticipate),[false,false]);
  for (const id of ['codex','agy']) assert.equal(discovery.automaticReady(local,id),false);
  assert.deepEqual(await discovery.probeAll(local,{dispatch:'auto'}),[]);
  assert.deepEqual(await discovery.probeAll(local,{includeOpenCode:false,forceRefresh:true}),[]);
  assert.deepEqual(probes,[]);
  await discovery.probeAll(local,{dispatch:'agy',forceRefresh:true});
  assert.deepEqual(probes,['agy']);
  const rule = {fallback:{channel:'local' as const,agent:'codex',model:'gpt-6.2-sol'}};
  await discovery.probeAll(local,{route:{rule},forceRefresh:true});
  assert.deepEqual(probes,['agy','codex']);
  local.agents.agy.autoParticipate = true;
  assert.equal(discovery.automaticReady(local,'agy'),true);
  assert.deepEqual((await discovery.probeAll(local,{dispatch:'auto'})).map(s=>s.id),['agy']);
});

test('4-tier local agent selection honors priority: one-time > category exception > agent exception > Plan C auto', () => {
  const statuses = sampleStatuses();
  const baseCfg = createDefaultLocalAgentsConfig();
  const reviewScenario = scenarioSchema.parse({ workload: 'repository-code', depth: 'complex' });
  const frontendScenario = scenarioSchema.parse({ workload: 'visual', depth: 'complex' });

  // Tier 4: Automatic selection for Codex code-review (complex) -> picks a top measured model
  const autoCodex = selectLocalAgentTarget(baseCfg, statuses, {
    agent: 'codex',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'balanced',
  });
  assert.equal(autoCodex.agent, 'codex');
  assert.equal(autoCodex.selectionMode, 'auto-ranked');
  assert.equal(autoCodex.model, 'gpt-6.2-astra');
  assert.equal(autoCodex.explanation.chosen.agent,'codex');

  // Tier 4 cross-agent: visual-engineering selects across both Codex & AGY
  const autoCross = selectLocalAgentTarget(baseCfg, statuses, {
    category: 'visual-engineering',
    scenario: frontendScenario,
    priority: 'quality',
  });
  assert.equal(autoCross.selectionMode, 'auto-ranked');
  assert.equal(autoCross.agent,'agy');

  // Tier 3: Agent-wide exception overrides automatic selection
  const withGlobal = {
    ...baseCfg,
    exceptions: [{ agent: 'codex' as const, scope: '*', model: 'gpt-6.2-sol', effort: 'medium' }],
  };
  const hitGlobal = selectLocalAgentTarget(withGlobal, statuses, {
    agent: 'codex',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'quality',
  });
  assert.equal(hitGlobal.selectionMode, 'exception-agent');
  assert.equal(hitGlobal.model, 'gpt-6.2-sol');
  assert.equal(hitGlobal.effort, 'medium');

  // Tier 2: Category exception overrides agent-wide exception
  const withCategory = {
    ...withGlobal,
    exceptions: [
      ...withGlobal.exceptions,
      { agent: 'codex' as const, scope: 'code-review', model: 'gpt-6.2-astra', effort: 'high' },
    ],
  };
  const hitCategory = selectLocalAgentTarget(withCategory, statuses, {
    agent: 'codex',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'quality',
  });
  assert.equal(hitCategory.selectionMode, 'exception-category');
  assert.equal(hitCategory.model, 'gpt-6.2-astra');
  assert.equal(hitCategory.effort, 'high');

  // Tier 1: One-time request overrides everything (including AGY variant ID parsing)
  const hitOnce = selectLocalAgentTarget(withCategory, statuses, {
    agent: 'agy',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'balanced',
    requestedModel: 'gemini-4-neon-xhigh',
  });
  assert.equal(hitOnce.selectionMode, 'requested-once');
  assert.equal(hitOnce.agent, 'agy');
  assert.equal(hitOnce.model, 'gemini-4-neon');
  assert.equal(hitOnce.effort, 'xhigh');
  assert.equal(hitOnce.cliModel, 'gemini-4-neon-xhigh');

  // Disabled or unavailable explicitly requested agent never falls back to the other agent
  const codexDisabled = { ...baseCfg, agents: { codex: { enabled: false }, agy: { enabled: true } } };
  assert.throws(() => selectLocalAgentTarget(codexDisabled, statuses, {
    agent: 'codex',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'balanced',
  }), /disabled/);

  // Deterministic fallback when live models are unknown to capability-atlas
  const unknownStatuses: LocalAgentStatus[] = [{
    id: 'codex',
    label: 'Codex CLI',
    enabled: true,
    available: true,
    command: '/usr/local/bin/codex',
    models: [{ id: 'future-unlisted-model', label: 'Future', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true }],
    probedAt: Date.now(),
  }];
  const fallback = selectLocalAgentTarget(baseCfg, unknownStatuses, {
    agent: 'codex',
    category: 'code-review',
    scenario: reviewScenario,
    priority: 'balanced',
  });
  assert.equal(fallback.selectionMode, 'fallback-default');
  assert.equal(fallback.model, 'future-unlisted-model');
  assert.equal(fallback.effort, 'high');
});

test('CLI arg builders enforce read-only vs write modes and parsers extract structured outputs', () => {
  const codexRo = buildCodexExecArgs({ cliModel: 'gpt-6.2-astra', cliEffort: 'high', allowWrite: false, cwd: '/repo' });
  assert.ok(codexRo.includes('--sandbox'));
  assert.equal(codexRo[codexRo.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(codexRo.includes('model_reasoning_effort="high"'));

  const codexRw = buildCodexExecArgs({ cliModel: 'gpt-6.2-astra', allowWrite: true, cwd: '/repo' });
  assert.equal(codexRw[codexRw.indexOf('--sandbox') + 1], 'workspace-write');

  const agyRo = buildAgyPrintArgs({ cliModel: 'gemini-4-neon-high', allowWrite: false, prompt: 'Inspect files' });
  assert.ok(!agyRo.includes('--mode'), 'read-only AGY must not pass --mode plan');
  assert.ok(agyRo.includes('--print='));
  assert.equal(agyRo[agyRo.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(agyRo[agyRo.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(agyRo.includes('--sandbox'));
  assert.ok(agyRo.includes('--disable-slash-commands'));
  assert.ok(!agyRo.includes('--dangerously-skip-permissions'));
  assert.ok(!agyRo.some(arg => arg.includes('Inspect files')), 'AGY prompt must travel via stdin, not argv');
  const roSettingsRaw = agyRo[agyRo.indexOf('--settings') + 1];
  assert.ok(roSettingsRaw);
  const roSettings = JSON.parse(roSettingsRaw) as {
    agentMode?: unknown;
    toolPermission?: unknown;
    enableTerminalSandbox?: unknown;
    allowNonWorkspaceAccess?: unknown;
    disableSlashCommands?: unknown;
    permissions?: { deny?: string[] };
  };
  assert.deepEqual(roSettings, buildAgyReadOnlySettings());
  assert.equal(roSettings.agentMode, '');
  assert.equal(roSettings.toolPermission, 'proceed-in-sandbox');
  assert.equal(roSettings.enableTerminalSandbox, true);
  assert.equal(roSettings.allowNonWorkspaceAccess, false);
  assert.equal(roSettings.disableSlashCommands, true);
  assert.ok(roSettings.permissions?.deny?.includes('write_file(*)'));
  assert.ok(roSettings.permissions?.deny?.includes('unsandboxed(*)'));
  assert.ok(roSettings.permissions?.deny?.includes('mcp(*)'));
  assert.ok(roSettings.permissions?.deny?.includes('command(rm)'));
  assert.ok(!roSettings.permissions?.deny?.includes('command(*)'));

  const agyStdin = JSON.parse(buildAgyStreamInput('Inspect files').trim()) as {
    event?: string;
    message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
  };
  assert.equal(agyStdin.event, 'user');
  assert.equal(agyStdin.message?.role, 'user');
  assert.equal(agyStdin.message?.content?.[0]?.text, 'Inspect files');

  const agyRw = buildAgyPrintArgs({ cliModel: 'gemini-4-neon-high', allowWrite: true, prompt: 'Edit files' });
  assert.equal(agyRw[agyRw.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(agyRw.includes('--dangerously-skip-permissions'));
  assert.ok(agyRw.includes('--disable-slash-commands'));
  assert.ok(agyRw.includes('--print='));
  assert.ok(!agyRw.includes('--settings'));

  const codexParsed = parseCodexExecJsonl([
    '{"type":"thread.started","thread_id":"thr-1"}',
    '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Draft note"}}',
    '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"Final answer"}}',
    '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":20}}',
  ].join('\n'));
  assert.equal(codexParsed.threadId, 'thr-1');
  assert.equal(codexParsed.response, 'Final answer');
  assert.deepEqual(codexParsed.usage, { input_tokens: 100, output_tokens: 20 });

  const agyParsed = parseAgyJsonOutput('some banner\n{"conversation_id":"c-1","status":"SUCCESS","response":"Done\\n","usage":{"total_tokens":50}}');
  assert.equal(agyParsed.threadId, 'c-1');
  assert.equal(agyParsed.response, 'Done');
  assert.deepEqual(agyParsed.usage, { total_tokens: 50 });
});

test('discovery caches probes, supports forced refresh, and exposes no-store JSON status route', async () => {
  let probeCalls = 0;
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
    ttlMs: 60_000,
    probeFn: async id => {
      probeCalls++;
      return sampleStatuses().find(s => s.id === id)!;
    },
  });
  const cfg = createDefaultLocalAgentsConfig();
  const first = await discovery.probeAll(cfg);
  assert.equal(first.length, 2);
  assert.equal(probeCalls, 2);

  await discovery.probeAll(cfg);
  assert.equal(probeCalls, 2);

  await discovery.probeAll(cfg, { forceRefresh: true });
  assert.equal(probeCalls, 4);

  const route = localAgentStatusRoute(() => cfg, discovery);
  const res = await route.fetch(new Request('http://127.0.0.1/api/octopus/status?refresh=1'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json() as { agents: LocalAgentStatus[] };
  assert.equal(body.agents.length, 2);
  assert.equal(probeCalls, 6);
});

test('local_agent_status and local_agent_delegate integrate with TeamRouter, read-only boundary, and reviewer switching', async () => {
  const h = await NativeHarness.create();
  try {
    await h.unloadRouter();
    const cfg: ParsedRoutingConfig = createDefaultRoutingConfig();
    cfg.preference = 'balanced';
    cfg.smart = { mode: 'best-effort', reviewer: { provider: 'offline', model: 'review', allowScenarioData: true } };
    cfg.candidatePool = [];
    cfg.localAgents = {
      priority: 'local-first',
      agents: { codex: { enabled: true }, agy: { enabled: true } },
      exceptions: [],
      writePolicy: 'read-only',
      timeoutSeconds: 120,
    };

    const executed: Array<{ agent: string; cliModel: string; cliEffort?: string; allowWrite: boolean; prompt: string }> = [];
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
      probeFn: async id => sampleStatuses().find(s => s.id === id)!,
    });
    await discovery.probeAll(cfg.localAgents);

    const router = new TeamRouter(
      h.ctx,
      { routing: createVolatile(cfg), stateDir: `${h.directory}/local-routes` } as never,
      {
        localAgentDiscovery: discovery,
        localAgentRunner: async req => {
          executed.push({
            agent: req.agent,
            cliModel: req.cliModel,
            ...(req.cliEffort ? { cliEffort: req.cliEffort } : {}),
            allowWrite: req.allowWrite,
            prompt: req.prompt,
          });
          return { response: `OK from ${req.agent}:${req.cliModel}`, durationMs: 42, threadId: 't-local' };
        },
      },
    );
    await router.start();
    const root = await h.lead('local-root');

    // Prompt section reflects local-first priority and read-only boundary
    const assembly = await h.ctx.systemPrompt.assemble({ scope: root, agent: root });
    const localSection = assembly.sections.find(s => s.name === 'octopus:local-agents')?.text ?? '';
    assert.match(localSection, /local-first/);
    assert.match(localSection, /read-only/i);

    const status = await h.tool<{ priority: string; agents: Array<{ id: string; available: boolean }> }>(root, 'local_agent_status');
    assert.equal(status.priority, 'local-first');
    assert.equal(status.agents.filter(a => a.available).length, 2);

    // Reviewer approves top nominee
    h.adapter.reviewerReply = '{"decision":"approve"}';
    const result = await h.tool<{
      status: string;
      agent: string;
      model: string;
      readOnly: boolean;
      selectionMode: string;
      review: { status: string; decision: { decision: string } };
      response: string;
    }>(root, 'local_agent_delegate', {
      category: 'code-review',
      description: 'Review diff',
      prompt: 'Inspect the patch and report issues.',
      workload: 'repository-code',
      depth: 'complex',
      agent: 'codex',
      run_in_background: false,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.agent, 'codex');
    assert.equal(result.readOnly, true);
    assert.equal(result.selectionMode, 'auto-ranked');
    assert.equal(result.review, undefined);
    assert.equal(h.adapter.requests.filter(r => r.purpose === 'octopus-review').length, 0);
    assert.match(executed[0]!.prompt, /READ-ONLY/);
    assert.equal(executed[0]!.allowWrite, false);

    // Guidance builder separates dsh-first vs local-first cleanly
    assert.match(buildLocalAgentsGuidance(createDefaultLocalAgentsConfig(), ['codex']), /dsh-first/);
    assert.equal(buildLocalAgentsGuidance(createDefaultLocalAgentsConfig(), []), '');

    router.stop();
  } finally {
    await h.close();
  }
});

test('UI helpers: same-origin status URL, balanced en/zh copy keys, and RoutingEditor saves localAgents without DSH catalog', async () => {
  assert.equal(
    localAgentStatusUrl('http://127.0.0.1:3080/settings', 'http://127.0.0.1:3080', true)?.href,
    'http://127.0.0.1:3080/api/octopus/status?refresh=1',
  );
  assert.equal(localAgentStatusUrl('http://evil.example/settings', 'http://127.0.0.1:3080'), undefined);

  assert.deepEqual(Object.keys(localAgentsEn).sort(), Object.keys(localAgentsZh).sort());

  let savedValue = { routing: createDefaultRoutingConfig() };
  let revision = 1;
  const listeners = new Set<() => void>();
  const form: RoutingForm = {
    getSnapshot: (): RoutingFormSnapshot => ({ status: 'ready', value: savedValue, revision, writable: true }),
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    mutate: async ops => {
      for (const op of ops) if (op.op === 'set' && op.path[0] === 'routing') savedValue = { routing: op.value };
      revision++;
      for (const fn of listeners) fn();
      return true;
    },
  };
  const editor = new RoutingEditor(form);
  const initial = editor.getSnapshot();
  assert.ok(initial.draft);
  editor.edit({
    ...initial.draft,
    localAgents: {
      ...createDefaultLocalAgentsConfig(),
      priority: 'local-first',
      agents: { codex: { enabled: true, fastMode: false }, agy: { enabled: true } },
      hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), allowedTools: ['saved.unloaded'] },
      exceptions: [{ agent: 'codex', scope: 'code-review', model: 'gpt-6.2-astra', effort: 'high' }],
    },
  }, initial.revision);
  assert.equal(editor.getSnapshot().dirty, true);
  const ok = await editor.save({ catalogReady: false });
  assert.equal(ok, true);
  assert.equal(revision, 2);
  assert.equal(savedValue.routing.localAgents?.priority, 'local-first');
  assert.equal(savedValue.routing.localAgents?.writePolicy, 'read-only');
  assert.ok(!Object.hasOwn(savedValue.routing.localAgents!, 'allowWrite'));
  assert.equal(savedValue.routing.localAgents?.agents.codex.fastMode, false);
  assert.deepEqual(savedValue.routing.localAgents?.hostCapabilities?.allowedTools, ['saved.unloaded']);
  assert.equal(savedValue.routing.localAgents?.exceptions.length, 1);
  editor.dispose();
});

test('streaming parsers handle Codex JSONL and AGY stream-json events incrementally', () => {
  const agyArgs = buildAgyPrintArgs({ cliModel: 'gemini-4-neon-high', allowWrite: false, prompt: 'Check repo' });
  assert.equal(agyArgs[agyArgs.indexOf('--output-format') + 1], 'stream-json');

  assert.equal(parseCodexStreamLine('{"type":"thread.started","thread_id":"t-9"}')?.threadId, 't-9');
  const cmdEvt = parseCodexStreamLine('{"type":"item.completed","item":{"id":"cmd-1","type":"command_execution","command":"git status","exit_code":0,"aggregated_output":"clean"}}');
  assert.equal(cmdEvt?.kind, 'tool');
  assert.match(cmdEvt?.summary ?? '', /git status.*exit 0/);
  assert.equal(cmdEvt?.detail, 'clean');
  assert.equal(cmdEvt?.transcript?.kind, 'tool');
  if (cmdEvt?.transcript?.kind === 'tool') {
    assert.equal(cmdEvt.transcript.command, 'git status');
    assert.equal(cmdEvt.transcript.exitCode, 0);
    assert.equal(cmdEvt.transcript.output, 'clean');
    assert.equal(cmdEvt.transcript.status, 'completed');
  }

  const thinkEvt = parseCodexStreamLine('{"type":"item.completed","item":{"id":"r-1","type":"reasoning","text":"Checking imports"}}');
  assert.equal(thinkEvt?.kind, 'thinking');
  assert.match(thinkEvt?.summary ?? '', /Checking imports/);
  assert.equal(thinkEvt?.transcript?.kind, 'thinking');

  const agyState = createAgyStreamParserState();
  const agyLines = [
    '{"event":"init","conversation_id":"conv-42","init":{"model":"gemini-4-neon"}}',
    '{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}',
    '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"system_message"}}',
    '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/repo/package.json"}}}}',
    '{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file","duration_seconds":0.4,"tool_info":{"name":"read_file","parameters":{"Path":"/repo/package.json"},"output":"89 lines"}}}',
    '{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"All checks pass\\n","usage":{"total_tokens":320}}}',
    '{"event":"result","result":{"conversation_id":"conv-42","status":"SUCCESS","response":"All checks pass\\n","usage":{"total_tokens":320}}}',
  ];
  const parsedEvents = agyLines.map(line => parseAgyStreamLine(line, agyState)).filter(Boolean);
  assert.equal(parsedEvents.length, 5);
  assert.equal(parsedEvents[0]?.threadId, 'conv-42');
  assert.equal(parsedEvents[1]?.kind, 'tool');
  assert.equal(parsedEvents[2]?.kind, 'tool');
  if (parsedEvents[2]?.transcript?.kind === 'tool') {
    assert.equal(parsedEvents[2].transcript.id, 'agy-step-2');
    assert.equal(parsedEvents[2].transcript.toolName, 'read_file');
    assert.equal(parsedEvents[2].transcript.summary, '/repo/package.json');
    assert.equal(parsedEvents[2].transcript.output, '89 lines');
    assert.equal(parsedEvents[2].transcript.status, 'completed');
  }
  assert.equal(parsedEvents[3]?.kind, 'message');
  assert.equal(parsedEvents[4]?.kind, 'phase');

  const toolErrEvt = parseAgyStreamLine(
    '{"event":"step_update","step_update":{"step_index":4,"state":"ERROR","step_type":"tool","tool_name":"write_file","tool_info":{"name":"write_file","parameters":{"Path":"/repo/a.ts"},"error":{"type":"TOOL_ERROR","message":"Permission denied for write_file"}}}}',
    agyState,
  );
  assert.equal(toolErrEvt?.kind, 'tool');
  if (toolErrEvt?.transcript?.kind === 'tool') {
    assert.equal(toolErrEvt.transcript.status, 'failed');
    assert.match(toolErrEvt.transcript.output ?? '', /Permission denied for write_file/);
  }
  const topErrEvt = parseAgyStreamLine('{"event":"error","error":{"message":"Quota exhausted"}}', agyState);
  assert.equal(topErrEvt?.kind, 'error');
  assert.match(topErrEvt?.summary ?? '', /Quota exhausted/);

  const agyFinal = parseAgyJsonOutput(agyLines.join('\n'));
  assert.equal(agyFinal.threadId, 'conv-42');
  assert.equal(agyFinal.response, 'All checks pass');
  assert.deepEqual(agyFinal.usage, { total_tokens: 320 });
});

test('LocalAgentRunTracker tracks live steps, filters by sessionId, and exposes HTTP list/cancel routes', async () => {
  const tracker = new LocalAgentRunTracker();
  let cancelledWith: string | undefined;
  const runA = tracker.start({
    sessionId: 'sess-a',
    background: true,
    category: 'code-review',
    description: 'Review auth middleware',
    prompt: 'Inspect auth middleware carefully',
    readOnly: true,
  });
  tracker.setCancel(runA, reason => { cancelledWith = reason; });
  tracker.updateMeta(runA, { agent: 'codex', agentLabel: 'Codex CLI', model: 'gpt-6.2-sol', effort: 'medium' });
  tracker.upsertTranscript(runA, {
    id: 'cmd-1',
    kind: 'tool',
    startedAt: 100,
    updatedAt: 100,
    toolName: 'bash',
    title: 'Shell command',
    command: 'git diff',
    status: 'running',
  });
  tracker.upsertTranscript(runA, {
    id: 'cmd-1',
    kind: 'tool',
    startedAt: 200,
    updatedAt: 200,
    toolName: 'bash',
    title: 'Shell command',
    output: 'diff --git a/a.ts b/a.ts',
    exitCode: 0,
    status: 'completed',
  });
  tracker.appendEvent(runA, 'tool', 'Running command: git diff');

  const runB = tracker.start({
    sessionId: 'sess-b',
    background: false,
    category: 'scout',
    description: 'Scan docs',
    readOnly: true,
  });
  tracker.finish(runB, { phase: 'completed', durationMs: 1200, response: 'Found 3 files' });

  const listRoute = localAgentRunsRoute(tracker);
  const resAll = await listRoute.fetch(new Request('http://127.0.0.1/api/octopus/runs'));
  const allBody = await resAll.json() as { runs: { runId: string; phase: string }[] };
  assert.equal(allBody.runs.length, 2);
  assert.equal(allBody.runs[0]?.runId, runA);

  const resFiltered = await listRoute.fetch(new Request('http://127.0.0.1/api/octopus/runs?sessionId=sess-b'));
  const filteredBody = await resFiltered.json() as { runs: { runId: string; responsePreview?: string }[] };
  assert.equal(filteredBody.runs.length, 1);
  assert.equal(filteredBody.runs[0]?.runId, runB);
  assert.equal(filteredBody.runs[0]?.responsePreview, 'Found 3 files');

  const cancelRoute = localAgentCancelRoute(tracker);
  const cancelRes = await cancelRoute.fetch(new Request('http://127.0.0.1/api/octopus/runs/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: runA, reason: 'User pressed Stop' }),
  }));
  const cancelBody = await cancelRes.json() as { ok: boolean; status: string };
  assert.equal(cancelBody.ok, true);
  assert.equal(cancelBody.status, 'requested');
  assert.equal(cancelledWith, 'User pressed Stop');

  const resDetail = await listRoute.fetch(new Request(`http://127.0.0.1/api/octopus/runs?runId=${runA}`));
  assert.equal(resDetail.status, 200);
  const detailBody = await resDetail.json() as { run: { runId: string; prompt?: string; transcript?: { id: string; kind: string; command?: string; output?: string; startedAt?: number }[] } };
  assert.equal(detailBody.run.runId, runA);
  assert.equal(detailBody.run.prompt, 'Inspect auth middleware carefully');
  const cmdItem = detailBody.run.transcript?.find(item => item.id === 'cmd-1');
  assert.equal(cmdItem?.command, 'git diff');
  assert.equal(cmdItem?.output, 'diff --git a/a.ts b/a.ts');
  assert.equal(cmdItem?.startedAt, 100);

  assert.equal(
    localAgentRunsUrl('http://127.0.0.1:3080/settings', 'http://127.0.0.1:3080', 'sess-a')?.href,
    'http://127.0.0.1:3080/api/octopus/runs?sessionId=sess-a',
  );
  assert.equal(
    localAgentRunsUrl('http://127.0.0.1:3080/settings', 'http://127.0.0.1:3080', { runId: 'lar-abc' })?.href,
    'http://127.0.0.1:3080/api/octopus/runs?runId=lar-abc',
  );
  assert.equal(parseLocalAgentRunAddress(localAgentRunAddress('lar-xyz')), 'lar-xyz');
  assert.equal(parseLocalAgentRunAddress('dsh-resource://file/foo'), undefined);
  assert.equal(
    localAgentCancelUrl('http://127.0.0.1:3080/settings', 'http://127.0.0.1:3080')?.href,
    'http://127.0.0.1:3080/api/octopus/runs/cancel',
  );
  assert.equal(localAgentRunsUrl('http://evil.example/chat', 'http://127.0.0.1:3080'), undefined);
});

test('tool presentation formats readable call and result cards for status, foreground, and background runs', () => {
  assert.equal(presentLocalAgentStatusCall({ refresh: true }).title, 'Refresh local CLI agents');
  const statusCard = presentLocalAgentStatusResult({}, {
    isError: false,
    content: [{
      type: 'text',
      text: JSON.stringify({
        priority: 'local-first',
        allowWrite: false,
        agents: [{ id: 'codex', label: 'Codex CLI', enabled: true, available: true, version: '0.174.0', models: [{ id: 'gpt-6.2-sol' }] }],
      }),
    }],
  });
  assert.equal(statusCard?.card, 'generic');
  assert.match(statusCard?.title ?? '', /local-first/);
  assert.match((statusCard?.content?.[0] as { text?: string })?.text ?? '', /Codex CLI/);

  const callView = presentLocalAgentDelegateCall({ agent: 'codex', category: 'scout', description: 'Check package.json', run_in_background: true });
  assert.equal(callView.card, 'generic');
  assert.match(callView.title, /Codex CLI · scout \[bg\]: Check package\.json/);

  const bgCard = presentLocalAgentDelegateResult({ category: 'scout' }, {
    isError: false,
    content: [{
      type: 'text',
      text: JSON.stringify({ status: 'background', runId: 'lar-1', turn: 2, category: 'scout', description: 'Check repo', readOnly: true }),
    }],
  });
  assert.match(bgCard?.title ?? '', /background · lar-1 · turn 2/);
  assert.match((bgCard?.content?.[0] as { text?: string })?.text ?? '', /local_agent_result/);

  const doneCard = presentLocalAgentDelegateResult({ category: 'scout' }, {
    isError: false,
    content: [{
      type: 'text',
      text: JSON.stringify({
        status: 'completed',
        agentLabel: 'Codex CLI',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        category: 'scout',
        readOnly: true,
        durationMs: 4200,
        review: { status: 'reviewed', reviewer: 'aisub2api/gpt-6.1-sol', decision: { decision: 'approve' } },
        usage: { input_tokens: 1000, output_tokens: 200 },
        response: 'All good.',
      }),
    }],
  });
  assert.match(doneCard?.title ?? '', /Codex CLI · gpt-6\.2-sol \(medium\) · 4\.2s/);
  assert.match((doneCard?.content?.[0] as { text?: string })?.text ?? '', /All good\./);
});

test('local CLI turns use one roster, route results to the owner and isolate follow-ups', { timeout: 15000 }, async () => {
  const h = await NativeHarness.create();
  try {
    await h.unloadRouter();
    const cfg = createDefaultRoutingConfig();
    cfg.localAgents = createDefaultLocalAgentsConfig();
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => sampleStatuses().find(s => s.id === id)! });
    await discovery.probeAll(cfg.localAgents);
    const jobs: string[] = [];
    const origGet = h.ctx.get.bind(h.ctx);
    (h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => key === 'jobs'
      ? { start: () => { jobs.push('start'); throw new Error('Native registry must not be used'); }, wait() {}, kill() {}, remove() {} }
      : origGet(key as never);

    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
    const long = '分'.repeat(12 * 1024 - 1) + '🚀后半段';
    const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: `${h.directory}/local-runs`,
      localAgentExecution: { maxConcurrentPerSession: 1, wakeOnResult: true } } as never, {
      localAgentDiscovery: discovery,
      localAgentRunner: async req => {
        req.onEvent?.({ kind: 'tool', summary: 'Inspecting the project' });
        for (const [key, gate] of gates) if (req.prompt.includes(key)) {
          req.signal.throwIfAborted();
          const onAbort = () => gate.reject(req.signal.reason);
          req.signal.addEventListener('abort', onAbort, { once: true });
          try { await gate.promise; } finally { req.signal.removeEventListener('abort', onAbort); }
        }
        if (req.prompt.includes('FAIL_NOW')) throw new Error('CLI failed deliberately');
        return { response: req.prompt.includes('LONG_ANSWER') ? long : `Answer ${req.turnIndex}`, durationMs: 25, threadId: 'thread-test' };
      },
    });
    await router.start();
    const owner = await h.lead('local-owner');
    const other = await h.lead('other-owner');
    const notices = (agent: typeof owner) => agent.session.ownEvents().flatMap(e =>
      e.type === 'user/message' && e.data.source.kind === 'octopus-local-result' ? [e.data] : []);
    const args = { agent: 'codex', category: 'scout', description: 'inspect', prompt: 'initial' };
    type Receipt = { status: string; runId: string; turn: number; response?: string };
    const delegate = (extra: Record<string, unknown> = {}) => h.tool<Receipt>(owner, 'local_agent_delegate', { ...args, ...extra });
    const terminal = async (runId: string, turn: number) => {
      if (!router.localAgents.tracker.turnResult(runId, turn)) {
        await new Promise<void>(resolve => {
          const off = router.localAgents.tracker.subscribe(() => {
            if (router.localAgents.tracker.turnResult(runId, turn)) { off(); resolve(); }
          });
        });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      await h.idle(owner);
    };
    const first = await delegate({ run_in_background: false });
    assert.equal(first.response, 'Answer 1');
    assert.equal(first.turn, 1);
    assert.equal('jobId' in first, false);
    assert.deepEqual(notices(owner), []);

    const gate = Promise.withResolvers<void>(); gates.set('WAIT_LONG', gate);
    // Omitting run_in_background runs in the background by default.
    const bg = await delegate({ prompt: 'WAIT_LONG LONG_ANSWER' });
    assert.equal(bg.status, 'background'); assert.equal(bg.turn, 1); assert.ok(!('jobId' in bg));
    const key = { run_id: bg.runId, turn: 1 };
    assert.match((await h.tool<Receipt>(owner, 'local_agent_result', key)).status, /selecting|running/);
    await assert.rejects(delegate(), /limit reached/);
    for (const name of ['local_agent_result', 'local_agent_cancel']) await assert.rejects(h.tool(other, name, key), /not found in this session/);
    gate.resolve(); await terminal(bg.runId, 1);
    assert.equal(notices(owner).length, 1); assert.equal(notices(other).length, 0);
    assert.match(JSON.stringify(notices(owner)[0]?.content), /local_agent_result/);
    assert.ok(!JSON.stringify(notices(owner)[0]?.content).includes(long));

    const ui = await router.localAgents.resumeRunFromUi(bg.runId, 'From the sidebar');
    assert.deepEqual(ui, { ok: true, runId: bg.runId, turn: 2 }); await terminal(bg.runId, 2);
    assert.equal(notices(owner).length, 1, 'manual sidebar turn does not wake parent');
    const read = (turn: number, offset = 0) => h.tool<{ response: string; nextOffset?: number }>(owner, 'local_agent_result', { ...key, turn, offset });
    const page = await read(1); assert.ok(page.nextOffset); assert.equal(page.response + (await read(1, page.nextOffset)).response, long);
    assert.equal((await read(2)).response, 'Answer 2');
    await assert.rejects(h.tool(other, 'local_agent_delegate', { ...args, resume_run_id: bg.runId }), /not found/);

    gates.set('WAIT_CANCEL', Promise.withResolvers<void>());
    const third = await delegate({ resume_run_id: bg.runId, prompt: 'WAIT_CANCEL', run_in_background: true });
    assert.equal(third.turn, 3); assert.equal(third.runId, bg.runId);
    await assert.rejects(h.tool(owner, 'local_agent_cancel', key), /current turn/);
    await assert.rejects(delegate({ resume_run_id: bg.runId }), /currently active/);
    assert.equal((await h.tool<Receipt>(owner, 'local_agent_cancel', { ...key, turn: 3 })).status, 'requested');
    await terminal(bg.runId, 3); assert.equal(router.localAgents.tracker.turnResult(bg.runId, 3)?.status, 'killed');
    const failed = await delegate({ prompt: 'FAIL_NOW', run_in_background: true }); await terminal(failed.runId, 1);
    assert.equal(router.localAgents.tracker.turnResult(failed.runId, 1)?.status, 'failed');
    assert.equal(notices(owner).length, 3);
    assert.deepEqual(jobs, [], 'no native jobs registered for foreground, background, or resume');

    gates.set('WAIT_DISPOSE', Promise.withResolvers<void>());
    const stopping = await delegate({ prompt: 'WAIT_DISPOSE', run_in_background: true, resume_run_id: bg.runId });
    router.localAgents.forget(owner);
    await terminal(stopping.runId, stopping.turn);
    assert.equal(router.localAgents.tracker.turnResult(stopping.runId, stopping.turn)?.status, 'killed');
    assert.equal(notices(owner).length, 3, 'teardown must not wake the old owner');
  } finally { await h.close(); }
});

test('P0: tracker persists runs across restart and reconciles interrupted live runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-la-persist-'));
  const storagePath = join(dir, 'local-agent-runs.json');
  try {
    const first = new LocalAgentRunTracker({ storagePath });
    const doneId = first.start({
      sessionId: 'sess-p0',
      background: false,
      category: 'code-review',
      description: 'Persisted completed review',
      prompt: 'Review auth module',
      readOnly: true,
      agent: 'codex',
      agentLabel: 'Codex CLI',
      model: 'gpt-6.2-astra',
      cliModel: 'gpt-6.2-astra',
    });
    first.upsertTranscript(doneId, {
      id: 'tool-lingering',
      kind: 'tool',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      toolName: 'bash',
      title: 'bash',
      command: 'git status',
      status: 'running',
    });
    first.finish(doneId, {
      phase: 'completed',
      durationMs: 1200,
      threadId: 'thr-persist-1',
      response: 'All checks look good.',
    });

    // Verify AGY review fix: finish() with response also settles lingering running tool items.
    const settledDone = first.get(doneId, true)!;
    const lingeringTool = settledDone.transcript?.find(item => item.id === 'tool-lingering');
    assert.equal(lingeringTool?.kind === 'tool' ? lingeringTool.status : undefined, 'completed');
    assert.equal(settledDone.canResume, true);

    const liveId = first.start({
      sessionId: 'sess-p0',
      background: true,
      category: 'scout',
      description: 'In-flight run during restart',
      prompt: 'Inspect repo',
      readOnly: true,
      agent: 'agy',
      agentLabel: 'Antigravity (AGY)',
    });
    first.setPhase(liveId, 'running', 'Scanning files');
    first.upsertTranscript(liveId, {
      id: 'tool-inflight',
      kind: 'tool',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      toolName: 'read_file',
      title: 'read_file',
      status: 'running',
    });
    first.flushToDisk();

    // Simulate a DSH restart with a fresh tracker pointing at the same file.
    const reloaded = new LocalAgentRunTracker({ storagePath });
    const restoredDone = reloaded.get(doneId, true);
    assert.ok(restoredDone);
    assert.equal(restoredDone.phase, 'completed');
    assert.equal(restoredDone.threadId, 'thr-persist-1');
    assert.equal(restoredDone.response, 'All checks look good.');
    assert.equal(restoredDone.canResume, true);

    const restoredLive = reloaded.get(liveId, true);
    assert.ok(restoredLive);
    assert.equal(restoredLive.phase, 'killed');
    assert.match(restoredLive.phaseDetail ?? '', /restart/i);
    assert.equal(restoredLive.canCancel, false);
    const settledTool = restoredLive.transcript?.find(item => item.id === 'tool-inflight');
    assert.equal(settledTool?.kind === 'tool' ? settledTool.status : undefined, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0: CLI resume args, prepareResume turns, cancel dedup, and surrogate-safe slicing', async () => {
  // Initial Codex exec must NOT pass --ephemeral so codex exec resume can reload the session.
  const initialCodex = buildCodexExecArgs({
    cliModel: 'gpt-6.2-astra',
    cliEffort: 'medium',
    allowWrite: false,
    cwd: '/tmp/repo',
  });
  assert.ok(!initialCodex.includes('--ephemeral'));

  const resumedCodex = buildCodexExecArgs({
    cliModel: 'gpt-6.2-astra',
    cliEffort: 'high',
    allowWrite: true,
    cwd: '/tmp/repo',
    resumeThreadId: 'thr-abc-123',
  });
  assert.equal(resumedCodex[0], 'exec');
  assert.equal(resumedCodex[1], 'resume');
  assert.ok(resumedCodex.includes('thr-abc-123'));
  assert.ok(resumedCodex.includes('sandbox_mode="workspace-write"'));

  const resumedAgy = buildAgyPrintArgs({
    cliModel: 'gemini-4-neon-high',
    allowWrite: false,
    prompt: 'Follow up question',
    resumeThreadId: 'conv-xyz-999',
  });
  assert.equal(resumedAgy[0], '--resume');
  assert.equal(resumedAgy[1], 'conv-xyz-999');

  // Surrogate pair safety: 'a🚀b' has length 4 (🚀 is surrogate pair at indices 1..2).
  assert.equal(safeSlice('a🚀b', 2), 'a');
  assert.equal(safeSlice('a🚀b', 3), 'a🚀');

  // Multi-turn prepareResume + cancel deduplication + resume HTTP route.
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({
    sessionId: 'sess-resume',
    background: false,
    category: 'scout',
    description: 'Multi-turn test',
    prompt: 'Turn 1 prompt',
    readOnly: true,
    agent: 'codex',
    agentLabel: 'Codex CLI',
    model: 'gpt-6.2-astra',
    cliModel: 'gpt-6.2-astra',
  });

  let cancelCount = 0;
  tracker.setCancel(runId, () => { cancelCount += 1; });
  assert.equal(tracker.cancel(runId, 'stop once'), 'requested');
  assert.equal(tracker.cancel(runId, 'stop twice'), 'requested');
  assert.equal(cancelCount, 1);

  tracker.finish(runId, {
    phase: 'completed',
    threadId: 'thr-multi-1',
    response: 'Turn 1 answer',
  });
  const resumed = tracker.prepareResume(runId, 'Turn 2 follow-up');
  assert.ok(resumed);
  assert.equal(resumed.turn, 2);
  assert.equal(resumed.snapshot.phase, 'running');
  assert.ok(resumed.snapshot.transcript?.some(item => item.kind === 'user' && item.turn === 2 && item.text === 'Turn 2 follow-up'));

  const resumeRoute = localAgentResumeRoute({
    resume: async (id, prompt) => ({ ok: true, runId: id, turn: prompt.length > 0 ? 3 : 0 }),
  });
  const okRes = await resumeRoute.fetch(new Request('http://dsh.local/api/octopus/runs/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId, prompt: 'Turn 3 question' }),
  }));
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as { ok: boolean; turn: number };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.turn, 3);
});

test('P1: SSE stream route pushes initial snapshot, live updates, and returns 404 for unknown runs', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({
    sessionId: 'sess-sse',
    background: false,
    category: 'scout',
    description: 'SSE live task',
    prompt: 'Stream test',
    readOnly: true,
  });

  const streamRoute = localAgentStreamRoute(tracker);

  // Unknown runId returns 404 immediately.
  const notFoundRes = await streamRoute.fetch(new Request('http://dsh.local/api/octopus/runs/stream?runId=lar-missing'));
  assert.equal(notFoundRes.status, 404);

  const ac = new AbortController();
  const res = await streamRoute.fetch(new Request(
    `http://dsh.local/api/octopus/runs/stream?runId=${runId}`,
    { signal: ac.signal },
  ));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  // First chunk should be initial snapshot.
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  const firstText = decoder.decode(firstChunk.value);
  assert.match(firstText, /event: snapshot/);
  assert.match(firstText, new RegExp(runId));

  // Trigger a live completion and verify update event streams immediately.
  tracker.finish(runId, { phase: 'completed', response: 'Done via SSE', threadId: 'thr-sse' });
  const secondChunk = await reader.read();
  assert.equal(secondChunk.done, false);
  const secondText = decoder.decode(secondChunk.value);
  assert.match(secondText, /event: update/);
  assert.match(secondText, /Done via SSE/);

  ac.abort();
  await reader.cancel();
});

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
}

test('P1: isolated Git worktree lifecycle supports diff, clean merge, conflict safety, and discard', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-la-wt-repo-'));
  const worktreeBase = join(root, '.worktrees');
  const repoDir = join(root, 'repo');

  try {
    mkdirSync(repoDir);
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(repoDir, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial']);

    // 1) Create worktree, modify tracked file + add untracked file, inspect diff, merge cleanly.
    const wt1 = await createLocalAgentWorktree(repoDir, 'lar-wt-1', worktreeBase);
    assert.equal(wt1.status, 'active');
    assert.ok(existsSync(wt1.path));

    writeFileSync(join(wt1.path, 'hello.txt'), 'line 1\nline 2 edited\n', 'utf8');
    writeFileSync(join(wt1.path, 'added.ts'), 'export const ok = true;\n', 'utf8');
    // Main repo remains completely untouched before merge!
    assert.equal(readFileSync(join(repoDir, 'hello.txt'), 'utf8'), 'line 1\nline 2\n');
    assert.equal(existsSync(join(repoDir, 'added.ts')), false);

    const diff1 = await getLocalAgentWorktreeDiff('lar-wt-1', wt1);
    assert.equal(diff1.hasChanges, true);
    assert.equal(diff1.files.length, 2);
    assert.ok(diff1.files.some(f => f.path === 'hello.txt' && f.status === 'modified'));
    assert.ok(diff1.files.some(f => f.path === 'added.ts' && f.status === 'untracked' && f.additions === 1));
    assert.match(diff1.diff, /line 2 edited/);
    assert.match(diff1.diff, /export const ok = true;/);

    const merged = await mergeLocalAgentWorktree('lar-wt-1', wt1);
    assert.equal(merged.ok, true);
    assert.equal(merged.filesChanged, 2);
    assert.equal(readFileSync(join(repoDir, 'hello.txt'), 'utf8'), 'line 1\nline 2 edited\n');
    assert.equal(readFileSync(join(repoDir, 'added.ts'), 'utf8'), 'export const ok = true;\n');
    assert.equal(existsSync(wt1.path), true);

    // 2) Conflict safety: incompatible edits on main and worktree abort cleanly and keep worktree intact.
    const wt2 = await createLocalAgentWorktree(repoDir, 'lar-wt-2', worktreeBase);
    writeFileSync(join(repoDir, 'hello.txt'), 'main branch version\n', 'utf8');
    git(repoDir, ['add', 'hello.txt']);
    git(repoDir, ['commit', '-m', 'main change']);

    writeFileSync(join(wt2.path, 'hello.txt'), 'worktree branch version\n', 'utf8');
    const conflictRes = await mergeLocalAgentWorktree('lar-wt-2', wt2);
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict, true);
    // Main repo must remain clean (merge aborted) and worktree preserved for inspection/discard.
    assert.equal(readFileSync(join(repoDir, 'hello.txt'), 'utf8'), 'main branch version\n');
    assert.equal(existsSync(wt2.path), true);

    // 3) Discard cleans up worktree and branch.
    await discardLocalAgentWorktree(wt2);
    assert.equal(existsSync(wt2.path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('three-tier writePolicy: parsing, backwards compatibility, auto-worktree matrix, and guidance', () => {
  // Default config is read-only.
  const def = createDefaultLocalAgentsConfig();
  assert.equal(def.writePolicy, 'read-only');
  assert.equal(effectiveLocalAgentWritePolicy(def), 'read-only');
  assert.deepEqual(parseLocalAgentsConfig({}), def);
  assert.deepEqual(effectiveLocalAgentsConfig(undefined), def);

  // Legacy allowWrite: true without writePolicy maps cleanly to workspace-write.
  const legacyWrite = parseLocalAgentsConfig({ allowWrite: true });
  assert.equal(legacyWrite.writePolicy, 'workspace-write');

  // Legacy allowWrite: false without writePolicy maps cleanly to read-only.
  const legacyRo = parseLocalAgentsConfig({ allowWrite: false });
  assert.equal(legacyRo.writePolicy, 'read-only');

  // A legal policy always wins over a conflicting legacy flag.
  const wtCfg = parseLocalAgentsConfig({ writePolicy: 'worktree', allowWrite: true });
  assert.equal(wtCfg.writePolicy, 'worktree');
  const directCfg = parseLocalAgentsConfig({ writePolicy: 'workspace-write', allowWrite: false });
  assert.equal(directCfg.writePolicy, 'workspace-write');
  const roCfg = parseLocalAgentsConfig({ writePolicy: 'read-only', allowWrite: true });
  assert.equal(roCfg.writePolicy, 'read-only');
  for (const value of [def, legacyWrite, legacyRo, wtCfg, directCfg, roCfg]) {
    assert.equal(Object.hasOwn(value, 'allowWrite'), false);
    assert.deepEqual(parseLocalAgentsConfig(value), value);
  }
  assert.equal(routingConfigFingerprint({version:3, localAgents:{allowWrite:true}}),
    routingConfigFingerprint({version:3, localAgents:{writePolicy:'workspace-write'}}));

  for (const writePolicy of [null, undefined, false, 1, '', 'yolo']) {
    const invalid = { writePolicy, allowWrite: true };
    assert.throws(() => parseLocalAgentsConfig(invalid), /writePolicy/);
    assert.throws(() => effectiveLocalAgentWritePolicy(invalid), /writePolicy/);
  }
  assert.throws(() => parseLocalAgentsConfig({ writePolicy: 'worktree', allowWrite: 'false' }), /allowWrite/);

  // Auto-worktree decision matrix.
  assert.equal(shouldAutoWorktree('read-only', 'deep'), false);
  assert.equal(shouldAutoWorktree('read-only', 'deep', true), true);
  assert.equal(shouldAutoWorktree('workspace-write', 'deep'), false);
  assert.equal(shouldAutoWorktree('workspace-write', 'deep', true), true);
  assert.equal(shouldAutoWorktree('worktree', 'deep'), true);
  assert.equal(shouldAutoWorktree('worktree', 'frontend-engineering'), true);
  assert.equal(shouldAutoWorktree('worktree', 'code-review'), false);
  assert.equal(shouldAutoWorktree('worktree', 'scout'), false);
  assert.equal(shouldAutoWorktree('worktree', 'code-review', true), true);
  assert.equal(shouldAutoWorktree('worktree', 'deep', false), false);

  // Guidance reflects each tier accurately.
  assert.match(buildLocalAgentsGuidance(legacyRo, ['codex']), /read-only by default/i);
  assert.match(buildLocalAgentsGuidance(wtCfg, ['codex']), /automatically use isolated Git worktree/i);
  assert.match(buildLocalAgentsGuidance(directCfg, ['codex']), /Workspace writes are enabled/i);

  // Compact mode keeps write/background contract without repeating the delegation priority preamble.
  const localFirstWt = parseLocalAgentsConfig({ priority: 'local-first', writePolicy: 'worktree' });
  const compactGuide = buildLocalAgentsGuidance(localFirstWt, ['codex', 'agy'], { compact: true });
  assert.match(compactGuide, /\[octopus: local-agents \(codex, agy\) · local-first\]/);
  assert.match(compactGuide, /automatically use isolated Git worktree/i);
  assert.match(compactGuide, /Local runs execute in the background by default \(not DSH jobs\)/);
  assert.doesNotMatch(compactGuide, /For unnamed new delegations, prefer/);
});

test('local_agent_delegate honors writePolicy=worktree (auto-worktree, read-only categories, explicit false, and non-Git fallback)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dtr-wt-policy-'));
  const repoDir = join(root, 'repo');
  const nonGitDir = join(root, 'plain');
  const h = await NativeHarness.create();

  try {
    mkdirSync(repoDir);
    mkdirSync(nonGitDir);
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(repoDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);

    await h.unloadRouter();
    const cfg = createDefaultRoutingConfig();
    cfg.localAgents = {
      ...createDefaultLocalAgentsConfig(),
      priority: 'local-first',
      writePolicy: 'worktree',
    };
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
      probeFn: async id => sampleStatuses().find(s => s.id === id)!,
    });
    await discovery.probeAll(cfg.localAgents);

    const calls: Array<{ cwd: string; allowWrite: boolean; prompt: string }> = [];
    const router = new TeamRouter(
      h.ctx,
      { routing: createVolatile(cfg), stateDir: join(root, 'state') } as never,
      {
        localAgentDiscovery: discovery,
        localAgentRunner: async req => {
          calls.push({ cwd: req.cwd, allowWrite: req.allowWrite, prompt: req.prompt });
          return { response: 'Done', durationMs: 25, threadId: 'thr-wt' };
        },
      },
    );
    await router.start();
    const lead = await h.lead('wt-policy-root');

    // Status exposes writePolicy = 'worktree' and allowWrite = false.
    const statusRes = await h.tool<Record<string, unknown>>(lead, 'local_agent_status', {});
    assert.equal(statusRes.writePolicy, 'worktree');
    assert.equal(statusRes.allowWrite, false);

    // 1) Non-read-only category automatically spawns an isolated Git worktree.
    const resAuto = await h.tool<Record<string, unknown>>(lead, 'local_agent_delegate', {
      category: 'deep',
      description: 'Edit feature in repo',
      prompt: 'Implement v2',
      agent: 'codex',
      cwd: repoDir,
      run_in_background: false,
    });
    assert.equal(resAuto.readOnly, false);
    assert.ok(resAuto.worktree && typeof resAuto.worktree === 'object');
    assert.notEqual(calls[0]!.cwd, repoDir);
    assert.equal(calls[0]!.allowWrite, true);
    assert.match(calls[0]!.prompt, /ISOLATED GIT WORKTREE/);

    // Clean up worktree created in step 1.
    await discardLocalAgentWorktree(resAuto.worktree as { branch: string; path: string; baseRepoPath: string; status: 'active' });

    // 2) Read-only category (code-review) stays read-only without creating a worktree.
    const resReview = await h.tool<Record<string, unknown>>(lead, 'local_agent_delegate', {
      category: 'code-review',
      description: 'Review code',
      prompt: 'Inspect index.ts',
      agent: 'codex',
      cwd: repoDir,
      run_in_background: false,
    });
    assert.equal(resReview.readOnly, true);
    assert.equal(resReview.worktree, undefined);
    assert.equal(calls[1]!.cwd, repoDir);
    assert.equal(calls[1]!.allowWrite, false);

    // 3) Explicit worktree: false forces read-only even for non-read-only category.
    const resFalse = await h.tool<Record<string, unknown>>(lead, 'local_agent_delegate', {
      category: 'deep',
      description: 'Analyze only',
      prompt: 'Just read architecture',
      agent: 'codex',
      cwd: repoDir,
      worktree: false,
      run_in_background: false,
    });
    assert.equal(resFalse.readOnly, true);
    assert.equal(resFalse.worktree, undefined);
    assert.equal(calls[2]!.allowWrite, false);

    // 4) Non-Git directory under auto-worktree falls back safely to read-only instead of failing.
    const resPlain = await h.tool<Record<string, unknown>>(lead, 'local_agent_delegate', {
      category: 'deep',
      description: 'Inspect plain folder',
      prompt: 'Check folder contents',
      agent: 'codex',
      cwd: nonGitDir,
      run_in_background: false,
    });
    assert.equal(resPlain.readOnly, true);
    assert.equal(resPlain.worktree, undefined);
    assert.equal(calls[3]!.cwd, nonGitDir);
    assert.equal(calls[3]!.allowWrite, false);
    assert.match(calls[3]!.prompt, /Execution policy: READ-ONLY/);
    const snapPlain = router.localAgents.tracker.get(String(resPlain.runId), true);
    assert.equal(snapPlain?.readOnly, true);
    assert.ok(snapPlain?.transcript?.some(item => item.id === 'worktree-fallback'));
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('local_agent_delegate auto-detaches slow foreground runs and emits non-destructive stall notices', { timeout: 15000 }, async () => {
  const h = await NativeHarness.create();
  try {
    await h.unloadRouter();
    const cfg = createDefaultRoutingConfig();
    cfg.localAgents = createDefaultLocalAgentsConfig();
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => sampleStatuses().find(s => s.id === id)! });
    await discovery.probeAll(cfg.localAgents);

    const gate = Promise.withResolvers<void>();
    const router = new TeamRouter(
      h.ctx,
      {
        routing: createVolatile(cfg),
        stateDir: `${h.directory}/detach-stall-runs`,
        localAgentExecution: {
          wakeOnResult: true,
          foregroundDetachMs: 40,
          modelWaitStallMs: 50,
          toolQuietStallMs: 80,
        },
      } as never,
      {
        localAgentDiscovery: discovery,
        localAgentRunner: async req => {
          await gate.promise;
          return { response: 'Finished after detach and stall', durationMs: 120, threadId: 'thr-detach' };
        },
      },
    );
    await router.start();
    const owner = await h.lead('detach-owner');
    const notices = () => owner.session.ownEvents().flatMap(e =>
      e.type === 'user/message' && e.data.source.kind === 'octopus-local-result'
        ? [JSON.parse((e.data.content[0] as { text: string }).text) as Record<string, unknown>]
        : []);

    // Explicit run_in_background: false still auto-detaches after foregroundDetachMs instead of hanging.
    const receipt = await h.tool<{ status: string; detached?: boolean; runId: string; turn: number }>(
      owner,
      'local_agent_delegate',
      {
        agent: 'codex',
        category: 'scout',
        description: 'Slow foreground task',
        prompt: 'Analyze large repo',
        run_in_background: false,
      },
    );
    assert.equal(receipt.status, 'background');
    assert.equal(receipt.detached, true);
    assert.equal(receipt.turn, 1);

    // Wait for non-destructive stall notice while task is still running.
    await new Promise<void>(resolve => setTimeout(resolve, 110));
    await h.idle(owner);
    const stallNotices = notices().filter(n => n.type === 'stall');
    assert.equal(stallNotices.length, 1);
    assert.equal(stallNotices[0]?.runId, receipt.runId);
    assert.equal(stallNotices[0]?.kind, 'waiting');
    assert.equal(router.localAgents.tracker.get(receipt.runId, false)?.phase, 'running');

    // Release gate: the task must still complete and deliver its result notice.
    gate.resolve();
    if (!router.localAgents.tracker.turnResult(receipt.runId, 1)) {
      await new Promise<void>(resolve => {
        const off = router.localAgents.tracker.subscribe(() => {
          if (router.localAgents.tracker.turnResult(receipt.runId, 1)) { off(); resolve(); }
        });
      });
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    await h.idle(owner);
    const resultNotices = notices().filter(n => n.type === 'result');
    assert.equal(resultNotices.length, 1);
    assert.equal(resultNotices[0]?.status, 'completed');
    assert.equal(resultNotices[0]?.body, 'Finished after detach and stall');
  } finally {
    await h.close();
  }
});
