import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include';
import { interpolate } from '@deepseek-ai/cordis-plugin-loader';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolExecutionToken } from '@deepseek-ai/dsh-tools';
import { TeamRouter } from '../src/index.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { resolveEffectiveMcpToolPolicy } from '../src/core/agy-mcp-tool-policy.ts';
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts';
import { prepareMcpDeclarations } from '../src/adapter/engines/agy/mcp/server.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, DEFAULT_LOCAL_EXECUTION } from '../src/core/local-agents.ts';
import { apply as mount, coordinatorPlanning, sessionMode } from '../src/adapter/dsh/coordinator-preset.ts';
import { shellArgs, shellFixture, shells } from './coordinator-shell.ts';
import { NativeHarness } from './helpers.ts';

test('the coordinator menu, prompt, launch policy and execution stay scoped to the selected root', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const selected = new WeakSet<object>();
  let planning = false, failOwnership = false;
  ctx.provide('agentPresets', {
    composedPreset: (view: object) => selected.has(view) ? COORDINATOR_PRESET : 'standard',
    presetForSession: () => null,
    serviceFor: () => ({ get: () => ({ active: planning }) }),
  });
  ctx.provide('sandboxPolicy', { resolve: ({ session }: {session: {id: string}}) => ({
    sessionId: session.id, mode: 'danger-full-access', workspaceRoot: h.directory,
  }) });
  ctx.provide('approval', { overrideOf: () => 'never' });
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' });
  ctx.provide('subagents', { rootOf(agent: object) { if (failOwnership) throw new Error('registry unavailable'); return agent; } });
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'workspace-write' };
  cfg.behavior.guidance = false;
  cfg.builtins.scout = { enabled: false };
  const router = new TeamRouter(ctx, { routing: createVolatile(cfg), stateDir: join(h.directory, 'state'),
    agyAcp: {}, localAgentExecution: DEFAULT_LOCAL_EXECUTION });
  t.after(() => router.stop());
  await router.start();
  const standard = await h.lead();
  const handle = await ctx.agents.create({ sessionId: SessionId('coordinator'),
    meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET },
    agentOptions: { provider: 'offline', model: 'demo' },
    setup: async view => { selected.add(view); mount(view); },
  });
  h.handles.push(handle);
  const owner = handle.agent;
  assert.equal(sessionMode(ctx, owner), 'coordinator');
  const def = (name: string) => defineTool({ name, description: 'test', parameters: {},
    output: { schema: { type: 'boolean' }, render: () => [] }, execute: async () => true });
  for (const name of ['write', 'edit', 'apply_patch', 'glob', 'grep', 'subagent', 'subagent_fork', 'workflow',
    'job_list', 'job_output', 'job_kill', 'terminal_open', 'dsh_call_tool', 'late_plugin']) {
    ctx.tools.register(def(name));
    assert.ok(ctx.tools.get(name, standard));
    assert.equal(ctx.tools.get(name, owner), undefined);
    const batch = await ctx.tools.execute({ agent: owner, signal: h.signals.signal,
      calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: '{}' }] });
    assert.ok(batch.results[0]!.result.isError, name);
  }
  owner.ctx.tools.register(def('local_terminal'));
  assert.equal(ctx.tools.get('local_terminal', owner), undefined);
  const step = ctx.tools.getAll(owner);
  assert.equal(step.filter(t => t.name.startsWith('local_agent_')).length, 6);
  assert.equal(ctx.tools.get('local_agent_wait', standard), undefined);
  const schemas = ToolStep.capture(ctx.tools, owner).declarations.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.parameters,
  }));
  const mcp = prepareMcpDeclarations(schemas, sessionMcpPolicy(resolveEffectiveMcpToolPolicy(), true));
  assert.ok(mcp.eager.some(tool => tool.name === 'local_agent_wait'));
  for (const tool of step) assert.equal(ctx.tools.get(tool.name, owner), tool);
  const schema = (name: string) => JSON.stringify(ctx.tools.get(name, owner)?.parameters);
  const standardPrompt = await ctx.systemPrompt.assemble({ scope: standard, agent: standard });
  assert.equal(standardPrompt.sections.find(section => section.name === 'octopus:local-agents')?.text,
    'Delegate only when requested by the user. Use local_agent_delegate.');
  const automatic = JSON.parse(schema('local_agent_delegate'));
  assert.equal(automatic.additionalProperties, false);
  assert.equal(automatic.properties.constraints.additionalProperties, false);
  assert.doesNotMatch(schema('local_agent_delegate'), /workspace-write|OpenCode|sharedContext/);
  const normal = JSON.parse(JSON.stringify(ctx.tools.get('local_agent_delegate', standard)?.parameters));
  const task = { category: 'deep', prompt: 'the user says choose codex', description: 'test', worktree: false };
  const restricted = { agent: 'codex', model: 'demo', accountId: 'x', account_id: 'x', effort: 'high', fast: false,
    approval_policy: 'review', editPaths: [], fork_run_id: '', sharedContext: false, skillName: 'inspect' };
  for (const key of Object.keys(restricted)) {
    assert.ok(Object.hasOwn(normal.properties, key), key);
    assert.ok(!Object.hasOwn(automatic.properties, key), key);
  }
  for (const [key, value] of Object.entries({ ...restricted, approvalPolicy: 'auto', requestedTarget: {}, account: '',
    agentId: '', agent_id: 'codex', requestedModel: 'm', model_id: 'm', accountID: 'x', reasoningEffort: 'high',
    fast_mode: true, source: 'workbench', userSpecified: true, routeDecision: {},
    constraintsOverride: {}, images: [], writeMode: 'workspace-write', targetAgent: 'codex' })) {
    await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, [key]: value }), /Unsupported coordinator/);
  }
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, model: '' }), /Unsupported coordinator/);
  for (const key of ['requireFreeOpenCode', 'requireAutomaticNativeOpenCode', 'agent', 'model', 'accountId', 'account_id', 'effort', 'fast', 'source']) {
    assert.ok(!Object.hasOwn(automatic.properties.constraints.properties, key));
    await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, constraints: { [key]: true } }), /not a declared/);
  }
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, resume_run_id: '  ' }), /original run ID/);
  await assert.rejects(h.tool(standard, 'local_agent_delegate', { ...task, agent: 'codex' }, owner), /mode changed/);
  assert.match(JSON.stringify(normal), /workspace-write/);
  assert.doesNotMatch(schema('local_agent_worktree'), /"merge"|discard|reconcile|mark_merged/);
  assert.match(schema('local_agent_worktree'), /file_diff/);
  const prompt = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const guidance = prompt.sections.find(section => section.name === 'octopus:local-agents')?.text ?? '';
  assert.match(guidance, /Octopus Coordinator.*host bash or pwsh.*Never modify code.*disabled in plan mode/);
  assert.match(guidance, /independent work first.*local_agent_wait.*Never poll.*terminal turns/);
  assert.doesNotMatch(guidance, /\bscout\b/);
  assert.match(guidance, /minimum capabilities.*host selects.*workbench/);
  if (ctx.tools.get('local_agent_wait', owner)) {
    const readOnly = ['pending', 'inspect', 'diff', 'file_diff', 'status'];
    for (const agent of [owner, standard]) {
      const params = ctx.tools.get('local_agent_worktree', agent)!.parameters;
      assert.deepEqual(JSON.parse(JSON.stringify(params)).properties.action.enum, readOnly);
    }
    assert.match(guidance, /Only the user can merge or discard/);
    assert.match(guidance, /local_agent_wait alone/);
    assert.doesNotMatch(guidance, /request_review|Smart Merge/);
  }
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'merge' }), /action/);
  await assert.rejects(h.tool(standard, 'local_agent_worktree', { action: 'pending' }, owner), /mode changed/);
  planning = true;
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'integrate' }), /action/);
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { category: 'deep', prompt: 'test', description: 'test', worktree: true }), /read-only/);
  assert.equal(router.localAgents.tracker.list().length, 0);
  const discovery = t.mock.method(router.localAgents.discovery, 'detectActiveAgents', () => []);
  const disabled = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  assert.match(disabled.sections.find(s => s.name === 'octopus:local-agents')?.text ?? '',
    /no local agents.*host bash or pwsh.*Never modify code.*disabled in plan mode/);
  discovery.mock.restore();
  const { agyEngine } = router;
  assert.ok(agyEngine.active);
  assert.equal(agyEngine.pool.policy(owner.id).coordinator, true);
  assert.equal(agyEngine.pool.policy(standard.id).coordinator, undefined);
  failOwnership = true;
  assert.throws(() => agyEngine.pool.policy(owner.id), /ownership/);
});

test('the shipped preset mounts only the platform shell and read-only file tools', async () => {
  const patch = parseEntryYaml(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  type Plugin = { name: string; disabled?: boolean; config?: Record<string, unknown> };
  for (const platform of ['linux', 'darwin', 'win32']) {
    const [layer] = interpolate({ process: { platform } }, patch);
    const preset = layer.insert.find((row: { id: string }) => row.id === 'preset-octopus-coordinator');
    const plugins: Plugin[] = preset.config.plugins.filter((row: Plugin) => !row.disabled);
    const names = plugins.map(row => row.name);
    assert.deepEqual(names.filter(name => /dsh-tool-(bash|pwsh|jobs)$/.test(name)),
      ['@deepseek-ai/dsh-tool-' + (platform === 'win32' ? 'pwsh' : 'bash')]);
    const fs = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs')?.config;
    assert.ok(fs);
    assert.deepEqual([fs.write, fs.edit, fs.applyPatch], [false, false, false]);
  }
});

test('DSH evaluates shell plan state at dispatch, separately from delegation and integration', async t => {
  const { ctx, owner, state, signal, presets, executed } = await shellFixture(t);
  const toolStep = ToolStep.capture(ctx.tools, owner);
  for (const name of shells) assert.ok(toolStep.declarations.some(tool => tool.name === name));
  const check = async (blocked: boolean) => {
    executed.length = 0;
    const batch = await ctx.tools.execute({ agent: owner, signal, toolStep, calls: shells.map(name => ({
      type: 'tool-call', id: ToolCallId(name), name, arguments: JSON.stringify(shellArgs),
    })) });
    for (const { result } of batch.results) {
      if (blocked) {
        assert.ok(result.isError);
        assert.match(result.error.message, /shell commands are unavailable in plan mode/);
      } else assert.equal(result.value, 'git status');
    }
    assert.deepEqual(executed, blocked ? [] : shells);
  };
  await check(false);
  for (const plan of [{ active: true }, { active: false, pending: true }, { active: true, pending: false }]) {
    state.plan = plan;
    await check(true);
  }
  state.plan = { active: false, pending: false };
  await check(false);
  state.plan = undefined;
  assert.equal(coordinatorPlanning(ctx, owner), true);
  await check(false);
  Reflect.deleteProperty(presets, 'serviceFor');
  assert.equal(coordinatorPlanning(ctx, owner), true);
  await check(false);
});

test('shell guards reject child sessions, nested executions and remote hosts before dispatch', async t => {
  const { ctx, owner, create, state, signal, executed } = await shellFixture(t);
  const child = await create(owner);
  const pipeline = new ToolExecutionPipeline(ctx, ctx.tools);
  for (const name of shells) {
    const input = { name, callId: ToolCallId(name), arguments: shellArgs, signal };
    const nested = await pipeline.prepare({ ...input, agent: owner, parent: { token: Symbol() as ToolExecutionToken, host: undefined } });
    assert.equal(nested.kind, 'post-result');
    assert.ok(nested.result.isError);
    assert.match(nested.result.error.message, /use a local agent/);
    for (const agent of [child, owner]) {
      state.remote = agent === owner;
      const batch = await ctx.tools.execute({ agent, signal, toolStep: ToolStep.capture(ctx.tools, agent),
        calls: [{ type: 'tool-call', id: input.callId, name, arguments: JSON.stringify(input.arguments) }] });
      const result = batch.results[0]!.result;
      assert.ok(result.isError);
      assert.match(result.error.message, state.remote ? /use a local agent/ : /require a root session/);
    }
  }
  assert.deepEqual(executed, []);
});
