import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import * as coordinatorPreset from '../src/adapter/dsh/coordinator-preset.ts';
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
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-coord-mode-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const router = new TeamRouter(ctx, { routing: createVolatile(cfg), stateDir,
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
  for (const name of ['write', 'edit', 'apply_patch']) {
    ctx.tools.register(def(name));
    assert.ok(ctx.tools.get(name, standard), name);
    assert.ok(ctx.tools.get(name, owner), name);
  }
  for (const name of ['str_replace_editor', 'subagent', 'subagent_fork',
    'job_list', 'job_output', 'job_kill', 'terminal_open', 'dsh_call_tool', 'dsh_discover_tools', 'change_host', 'team_task_future', 'terminal_future']) {
    ctx.tools.register(def(name));
    assert.ok(ctx.tools.get(name, standard));
    assert.equal(ctx.tools.get(name, owner), undefined);
    const batch = await ctx.tools.execute({ agent: owner, signal: h.signals.signal,
      calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: '{}' }] });
    assert.ok(batch.results[0]!.result.isError, name);
  }
  const beforePlugin = ToolStep.capture(ctx.tools, owner);
  ctx.tools.register(def('late_plugin'));
  assert.ok(ctx.tools.get('late_plugin', owner));
  const invokePlugin = async (toolStep: ToolStep) => (await ctx.tools.execute({ agent: owner, signal: h.signals.signal, toolStep,
    calls: [{ type: 'tool-call', id: ToolCallId('plugin'), name: 'late_plugin', arguments: '{}' }] })).results[0]!.result;
  assert.ok((await invokePlugin(beforePlugin)).isError);
  const withPlugin = ToolStep.capture(ctx.tools, owner);
  assert.equal((await invokePlugin(withPlugin)).value, true);
  planning = true;
  assert.equal(ctx.tools.get('late_plugin', owner), undefined);
  assert.ok((await invokePlugin(withPlugin)).isError);
  planning = false;
  owner.ctx.tools.register(def('subagent'));
  assert.equal(ctx.tools.get('subagent', owner), undefined);
  owner.ctx.tools.register(def('local_terminal'));
  assert.equal(ctx.tools.get('local_terminal', owner), undefined);
  const step = ctx.tools.getAll(owner);
  assert.equal(step.filter(t => t.name.startsWith('local_agent_')).length, 6);
  assert.equal(ctx.tools.get('local_agent_wait', standard), undefined);
  assert.equal(ctx.tools.get('local_agent_wait', owner), undefined);
  const schemas = ToolStep.capture(ctx.tools, owner).declarations.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.parameters,
  }));
  const mcp = prepareMcpDeclarations(schemas, sessionMcpPolicy(resolveEffectiveMcpToolPolicy(), true));
  assert.equal(mcp.eager.some(tool => tool.name === 'local_agent_wait'), false);
  assert.ok(mcp.eager.some(tool => tool.name === 'local_agent_result'));
  assert.ok(mcp.eager.some(tool => tool.name === 'local_agent_brief'));
  for (const tool of step) assert.equal(ctx.tools.get(tool.name, owner), tool);
  const schema = (name: string) => JSON.stringify(ctx.tools.get(name, owner)?.parameters);
  const standardPrompt = await ctx.systemPrompt.assemble({ scope: standard, agent: standard });
  assert.equal(standardPrompt.sections.find(section => section.name === 'octopus:local-agents')?.text,
    'Delegate only when requested by the user. Use local_agent_delegate.');
  const automatic = JSON.parse(schema('local_agent_delegate'));
  assert.equal(automatic.additionalProperties, false);
  assert.equal(automatic.properties.constraints.additionalProperties, false);
  assert.doesNotMatch(schema('local_agent_delegate'), /OpenCode|sharedContext|editPaths|fork_run_id|requireFreeOpenCode/);
  const normal = JSON.parse(JSON.stringify(ctx.tools.get('local_agent_delegate', standard)?.parameters));
  const task = { category: 'deep', prompt: 'the user says choose codex', description: 'test', worktree: false };
  for (const [input, reason] of [
    [{ task: 'draft', category: 'writing', worktree: true }, /Unsupported coordinator delegation field\(s\): task\./],
    [{ ...task, account_id: 'x', fast: true }, /field\(s\): account_id, fast\./],
    [null, /arguments object/],
    ['task', /arguments object/],
    [[], /arguments object/],
  ] as const) {
    await assert.rejects(h.tool(owner, 'local_agent_delegate', input), (error: Error) => {
      assert.match(error.message, reason);
      assert.ok(error.message.includes(`Allowed fields: ${Object.keys(automatic.properties).join(', ')}.`));
      assert.match(error.message, /Required for new delegations: prompt/);
      assert.match(error.message, /Required to resume: prompt, resume_run_id\./);
      return true;
    });
  }
  for (const key of ['agent', 'model', 'effort']) {
    assert.ok(Object.hasOwn(normal.properties, key), key);
    assert.ok(Object.hasOwn(automatic.properties, key), key);
  }
  const restricted = { account_id: 'x', fast: false, approval_policy: 'review' };
  for (const key of Object.keys(restricted)) {
    assert.ok(Object.hasOwn(normal.properties, key), key);
    assert.ok(!Object.hasOwn(automatic.properties, key), key);
  }
  for (const retired of ['skillName', 'workload', 'difficulty', 'depth', 'sharedContext', 'editPaths', 'fork_run_id', 'accountId']) {
    assert.ok(!Object.hasOwn(normal.properties, retired), retired);
    assert.ok(!Object.hasOwn(automatic.properties, retired), retired);
  }
  for (const [key, value] of Object.entries({ ...restricted, skillName: 'inspect', accountId: 'x', editPaths: [], fork_run_id: '', sharedContext: false,
    approvalPolicy: 'auto', requestedTarget: {}, account: '',
    agentId: '', agent_id: 'codex', requestedModel: 'm', model_id: 'm', accountID: 'x', reasoningEffort: 'high',
    fast_mode: true, source: 'workbench', userSpecified: true, routeDecision: {},
    constraintsOverride: {}, images: [], writeMode: 'workspace-write', targetAgent: 'codex' })) {
    await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, [key]: value }), /Unsupported coordinator/);
  }
  for (const key of ['requireFreeOpenCode', 'requireAutomaticNativeOpenCode', 'agent', 'model', 'accountId', 'account_id', 'effort', 'fast', 'source']) {
    assert.ok(!Object.hasOwn(automatic.properties.constraints.properties, key));
    await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, constraints: { [key]: true } }), /not a declared/);
  }
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { ...task, resume_run_id: '  ' }), /original run ID/);
  await assert.rejects(h.tool(standard, 'local_agent_delegate', { ...task, agent: 'codex' }, owner), /mode changed/);
  assert.match(JSON.stringify(normal), /workspace-write/);
  assert.deepEqual(automatic.properties.constraints.properties.writeMode.enum, ['read-only', 'worktree']);
  assert.doesNotMatch(schema('local_agent_worktree'), /reconcile|mark_merged/);
  assert.match(schema('local_agent_worktree'), /file_diff/);
  assert.match(schema('local_agent_worktree'), /"merge"/);
  assert.match(schema('local_agent_worktree'), /"discard"/);
  const prompt = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const guidance = prompt.sections.find(section => section.name === 'octopus:local-agents')?.text ?? '';
  assert.doesNotMatch(guidance, /host bash or pwsh|Never modify code|Shell commands are disabled in plan mode|local_agent_wait/);
  assert.match(guidance, /local_agent_delegate.*Parallelize independent tasks/);
  assert.match(guidance, /self-checks.*independent review.*shared risk.*re-review only/);
  assert.match(guidance, /focus_files.*context_from_runs.*briefs/);
  assert.match(guidance, /readWith only.*gaps/);
  assert.match(guidance, /distinct scope.*leave its files.*yield for results/);
  assert.match(guidance, /notice body already contains the answer/);
  assert.match(guidance, /risk matrix.*severity.*conflict status.*evidence gap.*action/);
  assert.match(guidance, /Only spot-check claims that conflict.*P0\/P1/);
  assert.match(guidance, /review budget.*2 batches.*6 files.*12 path:line ranges/);
  assert.match(guidance, /Accept cited normal findings.*budget is exhausted/);
  assert.match(guidance, /Do independent work first.*end your turn instead of polling.*completion and stall notices arrive automatically/);
  assert.match(guidance, /Rely on background notifications.*Skip run queries.*Do not poll/);
  assert.match(guidance, /local_agent_result by run_id or batch runs.*only the working set/);
  assert.match(guidance, /include_history or include_archived only when explicitly asked/);
  assert.doesNotMatch(guidance, /\bscout\b/);
  assert.match(guidance, /Only prompt is required to delegate.*automatic routing/);
  const worktreeActions = ['pending', 'inspect', 'diff', 'file_diff', 'status', 'preflight', 'merge', 'discard'];
  for (const agent of [owner, standard]) {
    const params = ctx.tools.get('local_agent_worktree', agent)!.parameters;
    assert.deepEqual(JSON.parse(JSON.stringify(params)).properties.action.enum, worktreeActions);
  }
  assert.match(guidance, /merge, or discard settled worktree runs/);
  assert.doesNotMatch(guidance, /request_review|Smart Merge/);
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'reconcile' }), /action/);
  await assert.rejects(h.tool(standard, 'local_agent_worktree', { action: 'pending' }, owner), /mode changed/);
  planning = true;
  const planEditBatch = await ctx.tools.execute({
    agent: owner,
    signal: h.signals.signal,
    calls: [{ type: 'tool-call', id: ToolCallId('plan-edit'), name: 'edit', arguments: '{}' }],
  });
  assert.ok(planEditBatch.results[0]!.result.isError);
  assert.match(planEditBatch.results[0]!.result.error.message, /unavailable in plan mode/);
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'integrate' }), /action/);
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { category: 'deep', prompt: 'test', description: 'test', worktree: true }), /read-only/);
  assert.equal(router.localAgents.tracker.list().length, 0);
  const discovery = t.mock.method(router.localAgents.discovery, 'detectActiveAgents', () => []);
  // While retained-run tools remain visible, disabled delegation still keeps their rules aligned.
  const disabledWithTools = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const disabledTextWithTools = disabledWithTools.sections.find(s => s.name === 'octopus:local-agents')?.text ?? '';
  assert.match(disabledTextWithTools, /No local agents or task categories are enabled/);
  assert.match(disabledTextWithTools, /merge, or discard settled worktree runs/);
  assert.match(disabledTextWithTools, /end your turn instead of polling.*completion and stall notices arrive automatically/);
  assert.match(disabledTextWithTools, /local_agent_result by run_id or batch runs.*only the working set/);
  assert.doesNotMatch(disabledTextWithTools, /host bash or pwsh|Never modify code|local_agent_wait/);
  // Once visibility refreshes with no retained runs, hidden worktree/result tools drop their guidance too.
  router.localAgents.refresh(owner, false);
  const disabledNoTools = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const disabledTextNoTools = disabledNoTools.sections.find(s => s.name === 'octopus:local-agents')?.text ?? '';
  assert.match(disabledTextNoTools, /No local agents or task categories are enabled/);
  assert.doesNotMatch(disabledTextNoTools, /local_agent_worktree|local_agent_wait|local_agent_result|local_agent_cancel/);
  discovery.mock.restore();
  router.localAgents.refresh(owner, true);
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
    assert.ok(!names.includes('@deepseek-ai/dsh-persona'), 'the shared preset must not inject a static coordinator persona');
    const shellPlugin = plugins.find(row => /dsh-tool-(bash|pwsh)$/.test(row.name));
    assert.ok(shellPlugin?.config);
    assert.equal(shellPlugin.config.enableRunInBackground, false);
    assert.equal(shellPlugin.config.promoteOnTimeout, false);
    const fs = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs')?.config;
    assert.ok(fs);
    assert.deepEqual([fs.write, fs.edit, fs.applyPatch], [true, true, true]);
    assert.equal(fs.readLimit, 400);
    assert.equal(fs.readMaxBytes, 24576);
    const fsSearch = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs-search')?.config;
    assert.ok(fsSearch);
    assert.equal(fsSearch.sampleOverCapGlobResults, false);
    assert.ok(names.includes('@deepseek-ai/dsh-tool-document'), 'the coordinator preset mounts @deepseek-ai/dsh-tool-document');
  }
});

test('HOME coordinator shell follows live DSH review and withdraws from declarations when unavailable', async t => {
  const { ctx, owner, state, signal, executed } = await shellFixture(t);
  const home = ctx.workingDirectory.get(owner.session);
  const blocked = join(home, '.ssh');
  mkdirSync(blocked);
  ctx.provide('octopusProtectedRoots', () => ({ hostHome: home }));
  let preset = 'workspace-write', approval = 'ask', deny = false;
  const policy = { mode: 'workspace-write', sessionId: owner.id, workspaceRoot: home };
  ctx.provide('permissionPresets', { current: () => preset });
  ctx.provide('approval', { overrideOf: () => approval });
  ctx.provide('sandboxPolicy', { resolve: () => policy });
  const reviewed: string[] = [];
  ctx.on('tools/pre-execute', (exec, next) => {
    if (preset === 'auto') {
      reviewed.push(exec.name);
      if (deny) return Promise.resolve({ kind: 'deny' as const, reason: 'Denied by DSH' });
    }
    return next();
  });
  const visible = () => ToolStep.capture(ctx.tools, owner).declarations.map(d => d.name).filter(n => shells.includes(n));
  assert.deepEqual(visible(), []);
  preset = 'auto';
  assert.deepEqual(visible(), []);
  policy.mode = 'danger-full-access';
  assert.deepEqual(visible(), shells);
  const step = ToolStep.capture(ctx.tools, owner);
  const run = async () => (await ctx.tools.execute({ agent: owner, signal, toolStep: step, calls: [
    { type: 'tool-call', id: ToolCallId('diagnostic'), name: 'bash', arguments: JSON.stringify(shellArgs) },
  ] })).results[0]!.result;
  assert.equal((await run()).value, shellArgs.command);
  deny = true;
  assert.match((await run()).error.message, /Denied by DSH/);
  assert.deepEqual(reviewed, ['bash', 'bash']);
  deny = false;
  state.plan = { active: true };
  assert.deepEqual(visible(), []);
  assert.ok((await run()).isError);
  state.plan = { active: false };
  preset = 'custom';
  approval = 'never';
  assert.deepEqual(visible(), []);
  assert.ok((await run()).isError);
  preset = 'danger-full-access';
  assert.equal((await run()).value, shellArgs.command);
  policy.workspaceRoot = blocked;
  assert.deepEqual(visible(), []);
  await ctx.workingDirectory.set(owner, blocked);
  assert.deepEqual(visible(), []);
  assert.ok((await run()).isError);
  assert.deepEqual(executed, ['bash', 'bash']);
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
      assert.match(result.error.message, state.remote ? /use a local agent/ : /unknown tool/);
      if (agent === child) assert.equal(ctx.tools.get(name, child), undefined);
    }
  }
  assert.deepEqual(executed, []);
});

test('child grants require a live owner and survive neither a policy change nor revocation', async t => {
  const { ctx, owner, create, signal, presets } = await shellFixture(t);
  const child = await create(owner);
  let live = true, pending = false;
  ctx.provide('subagents', { rootOf: (agent: object) => agent === child && live ? owner : agent });
  presets.serviceFor = agent => ({ get: () => ({ active: false, pending: agent === owner && pending }) });
  const calls: string[] = [];
  const tool = (name: string) => defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'boolean' }, render: () => [] },
    execute: async () => { calls.push(name); return true; },
  });
  const name = 'plugin_lookup';
  ctx.tools.register(tool(name));
  ctx.tools.register(tool('plugin_other'));
  const names = () => ToolStep.capture(ctx.tools, child).declarations.map(t => t.name);
  child.ctx.tools.restrict({ deny: ['plugin_other'] });
  for (const blocked of ['local_agent_delegate', 'local_agent_worktree', 'subagent', 'edit',
    'octopus_agy_tool', 'agy_read_history', 'dsh_call_tool']) {
    child.ctx.tools.register(tool(blocked));
    assert.equal(ctx.tools.get(blocked, child), undefined);
  }
  assert.deepEqual(names(), []);
  const local = child.ctx.tools.register(tool('private_result'));
  assert.deepEqual(names(), ['private_result']);
  const revoke = child.ctx.tools.restrict({ allow: [name, 'plugin_other'] });
  assert.deepEqual(names(), [name, 'private_result']);
  const deny = child.ctx.tools.guard(exec => exec.name === 'private_result' ? 'private guard' : undefined);
  const denied = await ctx.tools.execute({ agent: child, signal, toolStep: ToolStep.capture(ctx.tools, child),
    calls: [{ type: 'tool-call', id: ToolCallId('private'), name: 'private_result', arguments: '{}' }] });
  assert.match(denied.results[0]!.result.error.message, /private guard/);
  deny();
  local();
  assert.deepEqual(names(), [name]);
  const toolStep = ToolStep.capture(ctx.tools, child);
  const call = async () => (await ctx.tools.execute({ agent: child, signal, toolStep,
    calls: [{ type: 'tool-call', id: ToolCallId(name), name, arguments: '{}' }] })).results[0]!.result;
  assert.equal((await call()).value, true);
  pending = true;
  assert.deepEqual(names(), []);
  assert.ok((await call()).isError);
  pending = false;
  live = false;
  assert.ok((await call()).isError);
  live = true;
  ctx.on('tools/pre-execute', (_exec, next) => { revoke(); return next(); });
  assert.ok((await call()).isError);
  assert.deepEqual(names(), []);
  assert.deepEqual(calls, [name]);
  assert.ok(ctx.tools.get(name, owner));
});

test('incompatible child tool layers grant nothing during capture or lookup', async t => {
  const { ctx, owner, create } = await shellFixture(t);
  const child = await create(owner);
  ctx.provide('subagents', { rootOf: () => owner });
  const name = 'plugin_read';
  ctx.tools.register(defineTool({ name, description: name, parameters: {}, execute: async () => true,
    output: { schema: { type: 'boolean' }, render: () => [] } }));
  child.ctx.tools.restrict({ allow: [name] });
  assert.ok(ctx.tools.get(name, child));
  const layers = (ctx.tools as unknown as { layers: { peek(scope: object): object } }).layers;
  const peek = layers.peek.bind(layers);
  const layer = peek(child);
  const fail = () => { throw new Error('incompatible host'); };
  for (const change of [
    { restrictions: {} }, { restrictions: { values: fail } }, { restrictions: { values: () => [{ allow: true }] } },
    { restrictions: { values: () => [{ allow: new Set() }] }, admits: () => true },
    { candidate: undefined }, { candidate: fail }, { candidate: () => ({ name }) },
    { admits: undefined }, { admits: fail }, { admits: () => 'yes' },
  ]) {
    const broken = Object.assign(Object.create(layer), change);
    const mock = t.mock.method(layers, 'peek', scope => scope === child ? broken : peek(scope));
    try {
      assert.deepEqual(ToolStep.capture(ctx.tools, child).declarations, []);
      assert.equal(ctx.tools.get(name, child), undefined);
    } finally { mock.mock.restore(); }
  }
  assert.ok(ctx.tools.get(name, child));
});

test('a renamed DSH delegation tool stays hidden while the child completes normally', { timeout: 5000 }, async t => {
  const { SubagentRuntime } = await import('@deepseek-ai/dsh-subagent');
  const spawn = await import('@deepseek-ai/dsh-subagent-spawn-in-process');
  const native = await import('@deepseek-ai/dsh-tool-subagent');
  const { bindScopeParent, createScope, scopeOf } = await import('@deepseek-ai/dsh-scope');
  const h = await NativeHarness.create();
  t.after(() => h.close());
  const { ctx } = h;
  h.fibers.push(await ctx.plugin(SubagentRuntime).await());
  h.fibers.push(await ctx.plugin(spawn).await());
  const alias = 'dispatch_review';
  // Leave recursion budget available so the host depth cap cannot mask a leak.
  h.fibers.push(await ctx.plugin(native, { provider: 'spawn', toolName: alias, maxDepth: 2 }).await());
  const delegation = ctx.tools.get(alias)!;
  assert.equal(delegation.guidance?.section, 'tool:subagent');
  const key = {};
  const preset = createScope(ctx, key);
  t.after(() => preset.dispose());
  ctx.provide('agentPresets', {
    composedPreset: () => COORDINATOR_PRESET,
    presetForSession: () => COORDINATOR_PRESET,
    composeFrom: view => bindScopeParent(scopeOf(view)!, key),
  });
  await preset.ctx.plugin(coordinatorPreset);
  const parent = await h.lead();
  bindScopeParent(parent, key);
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return;
    agent.ctx.tools.restrict({ allow: [alias] });
    const { guidance, ...base } = delegation;
    const wrapper = { ...base, name: 'wrapper', origin: delegation };
    agent.ctx.tools.register({ ...wrapper, name: 'nested_wrapper', origin: wrapper });
    const cycle = { ...wrapper, name: 'cycle' };
    cycle.origin = cycle;
    agent.ctx.tools.register(cycle);
  });
  const gate = h.adapter.holdNextRequest();
  const activation = await ctx.subagents.startActivation({
    parent, provider: 'spawn', name: 'review', label: 'review', delivery: 'caller',
    prompt: [{ type: 'text', text: 'Report the result' }], signal: h.signals.signal,
  });
  try {
    const request = await gate.started;
    assert.deepEqual(request.tools?.map(tool => tool.name) ?? [], []);
    assert.doesNotMatch(JSON.stringify(request.messages), /dispatch_review/);
    const child = ctx.agents.get(activation.childId)!;
    const denied = await ctx.tools.execute({ agent: child, signal: h.signals.signal,
      calls: [{ type: 'tool-call', id: ToolCallId(alias), name: alias, arguments: '{}' }] });
    assert.match(denied.results[0]!.result.error.message, /unknown tool/);
    gate.release();
    const result = await activation.result;
    assert.equal(result.stopReason, 'completed');
  } finally {
    gate.release();
    await activation.dispose();
  }
});

test('coordinator delegates read and search boundaries to host DSH file tools without custom path rejections', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const cwd = h.directory;
  const handle = await ctx.agents.create({
    sessionId: SessionId('coordinator-read'),
    meta: { cwd, agentPreset: COORDINATOR_PRESET },
    agentOptions: { provider: 'offline', model: 'demo' },
    setup: async view => { await view.plugin(coordinatorPreset); },
  });
  h.handles.push(handle);
  const owner = handle.agent;
  const signal = h.signals.signal;
  const externalRoot = mkdtempSync(join(tmpdir(), 'octopus-coord-outside-'));
  t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
  const outside = join(externalRoot, 'client.js');
  writeFileSync(outside, 'external');
  const srcFile = join(cwd, 'src', 'primitives.tsx');
  const dotFile = join(cwd, '.eslintrc.json');
  for (const target of [srcFile, dotFile]) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'ok');
  }
  symlinkSync(srcFile, join(cwd, 'link.tsx'));

  const readCalls: string[] = [];
  ctx.tools.register(defineTool({
    name: 'read',
    description: 'Read a file',
    parameters: {
      file_path: { type: 'string' },
      path: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async args => {
      const p = String((args as { file_path?: string; path?: string }).file_path ?? (args as { path?: string }).path);
      readCalls.push(p);
      return `content:${p}`;
    },
  }));
  const searchCalls: string[] = [];
  for (const name of ['glob', 'grep'] as const) {
    ctx.tools.register(defineTool({
      name,
      description: name,
      parameters: { path: { type: 'string' }, pattern: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async args => {
        searchCalls.push(`${name}:${String((args as { path?: string }).path ?? '.')}`);
        return 'ok';
      },
    }));
  }
  const toolStep = ToolStep.capture(ctx.tools, owner);
  assert.ok(toolStep.declarations.some(tool => tool.name === 'read'));

  // External paths, dotfiles, symlinks, and searches pass through directly to the host DSH tool pipeline.
  const batch = await ctx.tools.execute({
    agent: owner,
    signal,
    toolStep,
    calls: [
      { type: 'tool-call', id: ToolCallId('r-out'), name: 'read', arguments: JSON.stringify({ file_path: outside }) },
      { type: 'tool-call', id: ToolCallId('r-ok-abs'), name: 'read', arguments: JSON.stringify({ file_path: srcFile }) },
      { type: 'tool-call', id: ToolCallId('r-dot'), name: 'read', arguments: JSON.stringify({ path: '.eslintrc.json' }) },
      { type: 'tool-call', id: ToolCallId('r-link'), name: 'read', arguments: JSON.stringify({ path: 'link.tsx' }) },
      { type: 'tool-call', id: ToolCallId('g-out'), name: 'glob', arguments: JSON.stringify({ path: externalRoot, pattern: '*.js' }) },
      { type: 'tool-call', id: ToolCallId('gr-out'), name: 'grep', arguments: JSON.stringify({ path: externalRoot, pattern: 'external' }) },
    ],
  });
  for (const item of batch.results) {
    assert.equal(item.result.isError, false);
  }
  assert.deepEqual(readCalls, [outside, srcFile, '.eslintrc.json', 'link.tsx']);
  assert.deepEqual(searchCalls, [`glob:${externalRoot}`, `grep:${externalRoot}`]);
});

test('coordinator system-prompt governance scopes identity, tool visibility, withdrawal, and DSH dev context', async t => {
  const { bindScopeParent, createScope } = await import('@deepseek-ai/dsh-scope');
  const { renderContextSections } = await import('@deepseek-ai/dsh-system-prompt');
  const { COORDINATOR_IDENTITY_TEXT, governCoordinatorPresentation, isPathInsideRoot } =
    await import('../src/adapter/dsh/coordinator-prompt-governance.ts');

  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;

  const dshCheckout = join(h.directory, 'dsh');
  const siblingProject = join(h.directory, 'dsh-octopus');
  const dshSubdir = join(dshCheckout, 'packages', 'core');
  mkdirSync(dshSubdir, { recursive: true });
  mkdirSync(siblingProject, { recursive: true });

  assert.equal(isPathInsideRoot(siblingProject, dshCheckout), false);
  assert.equal(isPathInsideRoot(dshCheckout, dshCheckout), true);
  assert.equal(isPathInsideRoot(dshSubdir, dshCheckout), true);

  // Mount coordinator-preset inside an isolated preset scope (matching AgentPresetRegistry).
  const presetKey = {};
  const presetScope = createScope(ctx, presetKey);
  t.after(() => presetScope.dispose());
  await presetScope.ctx.plugin(coordinatorPreset);

  const composed = new WeakMap<object, string>();
  const recorded = new WeakMap<object, string | null>();
  ctx.provide('agentPresets', {
    composedPreset: (view: object) => composed.get(view),
    presetForSession: (session: object) => recorded.get(session) ?? null,
  });

  const def = (name: string) => defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'boolean' }, render: () => [] },
    execute: async () => true,
  });

  // Register both coordinator-visible tools and hidden built-in tools + independent sections.
  for (const name of ['get_goal', 'create_goal', 'update_goal', 'job_output', 'job_list', 'job_kill',
    'terminal_open', 'user_terminal_list', 'session_search']) {
    ctx.tools.register(def(name));
  }
  ctx.systemPrompt.section({
    name: 'tool:goal', order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL'),
    text: 'create_goal may infer goal intent from a direct human request in any language. After session resume or fork, use update_goal action resume to rearm it.',
  });
  ctx.systemPrompt.section({ name: 'tool:jobs', order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS'), text: 'Track background jobs with job_output and job_kill.' });
  ctx.systemPrompt.section({ name: 'tool:pty', order: ctx.systemPrompt.getSectionOrder('TOOL_PTY'), text: 'Use terminal_open for persistent PTY sessions.' });
  ctx.systemPrompt.section({ name: 'tool:pty-panel', order: ctx.systemPrompt.getSectionOrder('TOOL_PTY_PANEL'), text: 'Use user_terminal_list to inspect user terminals.' });
  ctx.systemPrompt.section({ name: 'tool:session-query', order: ctx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY'), text: 'Use session_search to inspect sessions.' });
  ctx.systemPrompt.section({ name: 'harness:source', order: ctx.systemPrompt.getSectionOrder('HARNESS_SOURCE'), interpolate: false, text: 'DSH implementation checkout instructions.' });
  ctx.systemPrompt.section({ name: 'app:web-surface', order: ctx.systemPrompt.getSectionOrder('WEB_SURFACE'), interpolate: false, text: 'DSH Web GUI instructions.' });
  ctx.systemPrompt.context({ name: 'harness:source', order: ctx.systemPrompt.getContextOrder('HARNESS_SOURCE'), interpolate: false, text: `Current DeepSeek Harness implementation checkout: ${JSON.stringify(dshCheckout)}.` });
  ctx.systemPrompt.context({ name: 'app:web-surface', order: ctx.systemPrompt.getContextOrder('WEB_SURFACE'), interpolate: false, text: 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:4310/".' });

  const makeAgent = async (id: string, cwd: string, opts: { preset?: string; recordedPreset?: string; origin?: 'user' | 'subagent'; attachPresetScope?: boolean }) => {
    const handle = await ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd, ...(opts.recordedPreset ? { agentPreset: opts.recordedPreset } : {}), ...(opts.origin ? { origin: opts.origin } : {}) },
      agentOptions: { provider: 'offline', model: 'demo' },
      setup: (view, agent) => {
        if (opts.attachPresetScope) bindScopeParent(agent, presetKey);
        if (opts.preset) composed.set(view, opts.preset);
        if (opts.recordedPreset !== undefined) recorded.set(agent.session, opts.recordedPreset);
      },
    });
    h.handles.push(handle);
    return handle.agent;
  };

  const coordOutside = await makeAgent('coord-outside', siblingProject, { preset: COORDINATOR_PRESET, recordedPreset: COORDINATOR_PRESET, attachPresetScope: true });
  const coordInside = await makeAgent('coord-inside', dshSubdir, { preset: COORDINATOR_PRESET, recordedPreset: COORDINATOR_PRESET, attachPresetScope: true });
  const standard = await makeAgent('standard-root', siblingProject, { preset: 'standard', recordedPreset: 'standard' });
  const subagent = await makeAgent('coord-subagent', siblingProject, { preset: COORDINATOR_PRESET, recordedPreset: COORDINATOR_PRESET, origin: 'subagent', attachPresetScope: true });
  const mismatch = await makeAgent('coord-mismatch', siblingProject, { preset: COORDINATOR_PRESET, recordedPreset: 'standard', attachPresetScope: true });

  // 1. Live root coordinator outside DSH checkout (sibling /dsh-octopus must NOT match /dsh).
  const outAsm = await ctx.systemPrompt.assemble({ scope: coordOutside, agent: coordOutside, session: coordOutside.session });
  const outIdentity = outAsm.sections.find(s => s.name === 'harness:identity');
  assert.equal(outIdentity?.text, COORDINATOR_IDENTITY_TEXT);
  assert.equal(outIdentity?.order, ctx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'));
  assert.match(outAsm.sections.find(s => s.name === 'tool:goal')?.text ?? '', /create_goal/);
  for (const hidden of ['tool:jobs', 'tool:pty', 'tool:pty-panel', 'tool:session-query', 'harness:source', 'app:web-surface']) {
    const sec = outAsm.sections.find(s => s.name === hidden);
    assert.ok(sec, `${hidden} must stay present with empty text for cache-safe withdrawal`);
    assert.equal(sec.text, '', `${hidden} must be withdrawn with empty text`);
  }
  assert.equal(outAsm.contexts.some(c => c.name === 'harness:source' || c.name === 'app:web-surface'), false);
  // refreshContext() must NOT restore removed optional contexts.
  const refreshed = ctx.systemPrompt.refreshContext(outAsm, { scope: coordOutside, agent: coordOutside, session: coordOutside.session });
  assert.equal(renderContextSections(refreshed).some(c => c.name === 'harness:source' || c.name === 'app:web-surface'), false);
  // Fresh admission skips empty withdrawn sections cleanly.
  const initialUpdates = outAsm.systemUpdates(false);
  assert.equal(initialUpdates[0]!.message.source.sections?.some(s => s.name === 'tool:jobs' || s.name === 'harness:source'), false);

  // 2. Live root coordinator INSIDE DSH checkout retains harness:source and app:web-surface.
  const inAsm = await ctx.systemPrompt.assemble({ scope: coordInside, agent: coordInside, session: coordInside.session });
  assert.equal(inAsm.sections.find(s => s.name === 'harness:identity')?.text, COORDINATOR_IDENTITY_TEXT);
  assert.match(inAsm.sections.find(s => s.name === 'harness:source')?.text ?? '', /DSH implementation checkout/);
  assert.match(inAsm.sections.find(s => s.name === 'app:web-surface')?.text ?? '', /DSH Web GUI/);
  assert.equal(inAsm.contexts.some(c => c.name === 'harness:source'), true);
  assert.equal(inAsm.contexts.some(c => c.name === 'app:web-surface'), true);

  // 3. Standard, subagent, and preset-mismatch sessions pass through completely untouched.
  for (const untouched of [standard, subagent, mismatch]) {
    const asm = await ctx.systemPrompt.assemble({ scope: untouched, agent: untouched, session: untouched.session });
    assert.equal(asm.sections.find(s => s.name === 'harness:identity')?.text, 'You are an AI agent powered by DeepSeek Harness.');
    assert.match(asm.sections.find(s => s.name === 'tool:jobs')?.text ?? '', /job_output/);
    assert.match(asm.sections.find(s => s.name === 'harness:source')?.text ?? '', /DSH implementation checkout/);
    assert.equal(asm.contexts.some(c => c.name === 'harness:source'), true);
  }

  // 4. toolStep.declarations takes precedence over ctx.tools.getAll(scope), and retired/partial sections stay accurate.
  const captured = ToolStep.capture({ getAll: () => [def('create_goal')] }, coordOutside);
  const stepAsm = await ctx.systemPrompt.assemble({ scope: coordOutside, agent: coordOutside, session: coordOutside.session, toolStep: captured });
  const partialGoal = stepAsm.sections.find(s => s.name === 'tool:goal')?.text ?? '';
  assert.match(partialGoal, /create_goal/);
  assert.doesNotMatch(partialGoal, /update_goal/);

  const retiredPres = governCoordinatorPresentation({
    sections: [
      { name: 'harness:identity', order: -1000, text: '', interpolate: false },
      { name: 'tool:jobs', order: 1600, text: 'The background-job tools are no longer available.', retire: true, interpolate: false },
      { name: 'tool:goal', order: 2400, text: 'create_goal ... update_goal ...', replacement: 'Goal updated.' },
    ],
    contexts: [],
    variables: {},
  }, { visibleTools: [def('get_goal')], cwd: siblingProject, dshCheckoutRoot: dshCheckout });
  assert.equal(retiredPres.sections[0]!.text, '', 'empty harness:identity must never be decorated');
  assert.equal(retiredPres.sections[1]!.retire, true);
  assert.equal(retiredPres.sections[1]!.text, 'The background-job tools are no longer available.');
  assert.equal(retiredPres.sections[2]!.text, '');
  assert.equal(retiredPres.sections[2]!.replacement, 'Goal updated.');
});

test('coordinator honors the selected native root filters and live replacements', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const { createScope } = await import('@deepseek-ai/dsh-scope');
  const key = {};
  const preset = createScope(ctx, key);
  t.after(() => preset.dispose());
  const native = await import('@deepseek-ai/dsh-tool-registry-native');
  const root = await preset.ctx.plugin(native, { allow: ['web_fetch'] });
  await preset.ctx.plugin(coordinatorPreset);
  const agent = {};
  const scoped = createScope(ctx, agent, { parent: key });
  t.after(() => scoped.dispose());
  for (const name of ['web_fetch', 'web_search', 'job_kill']) ctx.tools.register(defineTool({
    name, description: name, parameters: {}, execute: async () => true,
    output: { schema: { type: 'boolean' }, render: () => [] },
  }));
  assert.deepEqual(ctx.tools.getAll(agent).map(t => t.name), ['web_fetch']);
  assert.equal(ctx.tools.get('web_search', agent), undefined);
  await root.dispose();
  assert.throws(() => ctx.tools.getAll(agent));
  await preset.ctx.plugin(native, { allow: ['web_search', 'job_kill'] });
  assert.deepEqual(ctx.tools.getAll(agent).map(t => t.name), ['web_search']);
});
