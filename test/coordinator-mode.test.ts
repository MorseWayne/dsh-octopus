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
import { isPhysicalWorkspaceFile } from '../src/adapter/sandbox/path-policy.ts';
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
  for (const name of ['write', 'edit', 'apply_patch', 'subagent', 'subagent_fork', 'workflow',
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
  assert.doesNotMatch(schema('local_agent_delegate'), /workspace-write|OpenCode|sharedContext|editPaths|fork_run_id|requireFreeOpenCode/);
  const normal = JSON.parse(JSON.stringify(ctx.tools.get('local_agent_delegate', standard)?.parameters));
  const task = { category: 'deep', prompt: 'the user says choose codex', description: 'test', worktree: false };
  for (const [input, reason] of [
    [{ task: 'draft', category: 'writing', worktree: true }, /Unsupported coordinator delegation field\(s\): task\./],
    [{ ...task, agent: '', model: 'demo' }, /field\(s\): agent, model\./],
    [null, /arguments object/],
    ['task', /arguments object/],
    [[], /arguments object/],
  ] as const) {
    await assert.rejects(h.tool(owner, 'local_agent_delegate', input), (error: Error) => {
      assert.match(error.message, reason);
      assert.ok(error.message.includes(`Allowed fields: ${Object.keys(automatic.properties).join(', ')}.`));
      assert.match(error.message, /Required for new delegations: category, prompt, description\./);
      assert.match(error.message, /Required to resume: prompt, resume_run_id\./);
      assert.match(error.message, /Routing pins \(agent, model, effort, account_id\) are not permitted in coordinator mode/);
      assert.doesNotMatch(error.message, /Use task requirements only/);
      return true;
    });
  }
  const restricted = { agent: 'codex', model: 'demo', account_id: 'x', effort: 'high', fast: false,
    approval_policy: 'review', skillName: 'inspect' };
  for (const key of Object.keys(restricted)) {
    assert.ok(Object.hasOwn(normal.properties, key), key);
    assert.ok(!Object.hasOwn(automatic.properties, key), key);
  }
  for (const retired of ['sharedContext', 'editPaths', 'fork_run_id', 'accountId']) {
    assert.ok(!Object.hasOwn(normal.properties, retired), retired);
    assert.ok(!Object.hasOwn(automatic.properties, retired), retired);
  }
  for (const [key, value] of Object.entries({ ...restricted, accountId: 'x', editPaths: [], fork_run_id: '', sharedContext: false,
    approvalPolicy: 'auto', requestedTarget: {}, account: '',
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
  assert.doesNotMatch(guidance, /host bash or pwsh|Never modify code|Shell commands are disabled in plan mode|local_agent_wait/);
  assert.match(guidance, /local_agent_delegate.*Parallelize independent tasks/);
  assert.match(guidance, /Do independent work first.*end your turn instead of polling.*completion and stall notices arrive automatically/);
  assert.doesNotMatch(guidance, /\bscout\b/);
  assert.match(guidance, /minimum capabilities.*host selects.*workbench/);
  const readOnly = ['pending', 'inspect', 'diff', 'file_diff', 'status'];
  for (const agent of [owner, standard]) {
    const params = ctx.tools.get('local_agent_worktree', agent)!.parameters;
    assert.deepEqual(JSON.parse(JSON.stringify(params)).properties.action.enum, readOnly);
  }
  assert.match(guidance, /Only the user can merge or discard/);
  assert.doesNotMatch(guidance, /request_review|Smart Merge/);
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'merge' }), /action/);
  await assert.rejects(h.tool(standard, 'local_agent_worktree', { action: 'pending' }, owner), /mode changed/);
  planning = true;
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'integrate' }), /action/);
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { category: 'deep', prompt: 'test', description: 'test', worktree: true }), /read-only/);
  assert.equal(router.localAgents.tracker.list().length, 0);
  const discovery = t.mock.method(router.localAgents.discovery, 'detectActiveAgents', () => []);
  // While retained-run tools remain visible, disabled delegation still keeps their rules aligned.
  const disabledWithTools = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const disabledTextWithTools = disabledWithTools.sections.find(s => s.name === 'octopus:local-agents')?.text ?? '';
  assert.match(disabledTextWithTools, /No local agents or task categories are enabled/);
  assert.match(disabledTextWithTools, /Only the user can merge or discard/);
  assert.match(disabledTextWithTools, /end your turn instead of polling.*completion and stall notices arrive automatically/);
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
    const personaPrefix = String(plugins.find(row => row.name === '@deepseek-ai/dsh-persona')?.config?.prefix ?? '');
    assert.match(personaPrefix, /Delegate implementation and broad research to local agents/);
    assert.match(personaPrefix, /host bash or pwsh only in the main workspace.*Never modify code or bypass delegation via shell\. Shell commands are disabled in plan mode/);
    const shellPlugin = plugins.find(row => /dsh-tool-(bash|pwsh)$/.test(row.name));
    assert.ok(shellPlugin?.config);
    assert.equal(shellPlugin.config.enableRunInBackground, false);
    assert.equal(shellPlugin.config.promoteOnTimeout, false);
    const fs = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs')?.config;
    assert.ok(fs);
    assert.deepEqual([fs.write, fs.edit, fs.applyPatch], [false, false, false]);
    assert.equal(fs.readLimit, 400);
    assert.equal(fs.readMaxBytes, 24576);
    const fsSearch = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-fs-search')?.config;
    assert.ok(fsSearch);
    assert.equal(fsSearch.sampleOverCapGlobResults, false);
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

test('coordinator DSH read guard enforces physical workspace files without aborting sibling reads', async t => {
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
  const workflowYml = join(cwd, '.github', 'workflows', 'ci.yml');
  const workflowYaml = join(cwd, '.github', 'workflows', 'build.test.yaml');
  for (const target of [srcFile, workflowYml, workflowYaml]) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'ok');
  }
  const blockedRelPaths = [
    '.github/config.yml',
    '.github/workflows/.hidden.yml',
    '.github/workflows/ci.yaml.bak',
    '.github/workflows/sub/ci.yml',
    'sub/.github/workflows/ci.yml',
    '.config/ci.yml',
    'id_rsa',
    '.env',
  ];
  for (const rel of blockedRelPaths) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), 'secret');
  }
  linkSync(outside, join(cwd, '.github', 'workflows', 'hard.yml'));
  symlinkSync(outside, join(cwd, '.github', 'workflows', 'link.yml'));
  symlinkSync(srcFile, join(cwd, 'link.tsx'));
  symlinkSync(join(cwd, 'absent'), join(cwd, 'dangling'));
  symlinkSync(join(cwd, '.github', 'workflows'), join(cwd, 'alias'));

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
  const toolStep = ToolStep.capture(ctx.tools, owner);
  assert.ok(toolStep.declarations.some(tool => tool.name === 'read'));

  // Parallel batch mixing an out-of-workspace read and a valid workspace read:
  // the blocked read returns a soft tool error while the sibling succeeds.
  const batch = await ctx.tools.execute({
    agent: owner,
    signal,
    toolStep,
    calls: [
      { type: 'tool-call', id: ToolCallId('r-out'), name: 'read', arguments: JSON.stringify({ file_path: outside }) },
      { type: 'tool-call', id: ToolCallId('r-ok-abs'), name: 'read', arguments: JSON.stringify({ file_path: srcFile }) },
      { type: 'tool-call', id: ToolCallId('r-ok-rel'), name: 'read', arguments: JSON.stringify({ path: 'src/primitives.tsx' }) },
      { type: 'tool-call', id: ToolCallId('r-wf-1'), name: 'read', arguments: JSON.stringify({ file_path: workflowYml }) },
      { type: 'tool-call', id: ToolCallId('r-wf-2'), name: 'read', arguments: JSON.stringify({ path: '.github/workflows/build.test.yaml' }) },
    ],
  });
  assert.equal(batch.results[0]!.result.isError, true);
  assert.match(batch.results[0]!.result.error.message, /Only individual project files are available here/);
  for (let i = 1; i <= 4; i++) {
    assert.equal(batch.results[i]!.result.isError, false);
  }
  assert.deepEqual(readCalls, [srcFile, 'src/primitives.tsx', workflowYml, '.github/workflows/build.test.yaml']);

  // Dual path arguments where one is unsafe must also be rejected.
  const dualBatch = await ctx.tools.execute({
    agent: owner,
    signal,
    toolStep,
    calls: [{ type: 'tool-call', id: ToolCallId('r-dual'), name: 'read', arguments: JSON.stringify({ file_path: srcFile, path: outside }) }],
  });
  assert.equal(dualBatch.results[0]!.result.isError, true);

  // All unsafe, hidden, symlinked, hardlinked, missing, unnormalized, or codex-store paths stay blocked.
  const blockedTargets = [
    ...blockedRelPaths.map(p => join(cwd, p)),
    join(cwd, 'alias', 'ci.yml'),
    join(cwd, 'link.tsx'),
    join(cwd, 'dangling'),
    join(cwd, '.github', 'workflows', 'hard.yml'),
    join(cwd, '.github', 'workflows', 'link.yml'),
    join(cwd, 'nonexistent', 'child.ts'),
    join(cwd, 'missing.txt'),
    join(cwd, 'src'),
    outside,
    srcFile + '/',
    srcFile + '\n',
    cwd + '/src/../src/primitives.tsx',
    cwd + '//src/primitives.tsx',
  ];
  for (const target of blockedTargets) {
    assert.equal(isPhysicalWorkspaceFile(cwd, target), false, target);
  }

  const accountWorkspace = join(externalRoot, '.dsh', 'storages', 'octopus', 'codex-accounts', 'account');
  mkdirSync(accountWorkspace, { recursive: true });
  writeFileSync(join(accountWorkspace, 'secret.json'), 'secret');
  assert.equal(isPhysicalWorkspaceFile(accountWorkspace, join(accountWorkspace, 'secret.json')), false);
  assert.equal(isPhysicalWorkspaceFile(accountWorkspace, 'secret.json'), false);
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
  const siblingProject = join(h.directory, 'dsh-team-router');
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
    'terminal_open', 'user_terminal_list', 'session_search', 'workflow', 'ralph']) {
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

  // 1. Live root coordinator outside DSH checkout (sibling /dsh-team-router must NOT match /dsh).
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
