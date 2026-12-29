import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include';
import { interpolate } from '@deepseek-ai/cordis-plugin-loader';
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope';
import { SessionId } from '@deepseek-ai/dsh-session';
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION, renderContextSections } from '@deepseek-ai/dsh-system-prompt';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import * as coordinatorPreset from '../src/adapter/dsh/coordinator-preset.ts';
import { TeamRouter } from '../src/index.ts';
import {
  COORDINATOR_IDENTITY_TEXT,
  COORDINATOR_PRESET,
  COORDINATOR_ASYNC_GUIDANCE,
  COORDINATOR_REVIEW_GUIDANCE,
  WORKTREE_REVIEW_GUIDANCE,
} from '../src/core/coordinator.ts';
import { createDefaultLocalAgentsConfig, DEFAULT_LOCAL_EXECUTION } from '../src/core/local-agents.ts';
import { buildCodexResumePolicyNotice, createLocalAgentPolicySnapshot } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import {
  buildSystemPromptUpdateBlock,
  computeSystemPromptBlockHashes,
  coordinatorPromptMessages,
  prepareSystemPrompt,
  type PromptMessage,
} from '../src/adapter/engines/agy/provider/prompt-builder.ts';
import { NativeHarness } from './helpers.ts';

function dummyTool(name: string, guidance?: ToolDefinition['guidance']): ToolDefinition {
  return defineTool({
    name,
    description: `Dummy tool ${name}`,
    parameters: {},
    output: { schema: { type: 'boolean' }, render: () => [] },
    ...(guidance ? { guidance } : {}),
    execute: async () => true,
  });
}

function committedSystemMessages(session: { snapshotEvents(): readonly { type: string; data: unknown }[] }): PromptMessage[] {
  const out: PromptMessage[] = [];
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'system/message') continue;
    const data = event.data as { message?: PromptMessage };
    if (data.message) out.push(data.message);
  }
  return out;
}

function commitSystemUpdates(
  session: { append(type: 'system/message', data: { turn: number; step: number; message: unknown }, intent?: unknown): void },
  updates: readonly { readonly message: unknown; readonly intent: unknown }[],
  turn: number,
): void {
  for (const update of updates) {
    session.append('system/message', { turn, step: 1, message: update.message }, update.intent);
  }
}

test('Invariant 1 & 2: scope isolation, tool-visibility alignment, and multi-turn dynamic withdrawal on real DSH services', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;

  ctx.systemPrompt.section({ name: PERSONA_SUFFIX_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'), text: 'Deployment suffix' });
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

  // Coordinator-visible tools
  const readTool = dummyTool('read', { order: 'TOOL_READ', text: 'Use read for files.' });
  const bashTool = dummyTool('bash');
  const getGoal = dummyTool('get_goal');
  const createGoal = dummyTool('create_goal');
  const updateGoal = dummyTool('update_goal');
  for (const tool of [readTool, bashTool, getGoal, createGoal, updateGoal]) {
    ctx.tools.register(tool);
  }

  // Hidden built-in tools (both guidance-attached and independently registered sections)
  ctx.tools.register(dummyTool('write', { order: 'TOOL_WRITE', text: 'Read before write.' }));
  ctx.tools.register(dummyTool('edit', { order: 'TOOL_EDIT', text: 'Read before edit.' }));
  const cuaRunCode = dummyTool('cua_run_code');
  ctx.tools.register(dummyTool('cua'));
  ctx.tools.register(cuaRunCode);
  for (const hidden of ['job_output', 'job_list', 'job_kill', 'terminal_open', 'user_terminal_list', 'session_search', 'list_mcp_resources', 'team_task_create']) {
    ctx.tools.register(dummyTool(hidden));
  }
  ctx.systemPrompt.section({ name: 'tool:bash', order: ctx.systemPrompt.getSectionOrder('TOOL_BASH'), text: 'Check [exit code: N] on bash results.' });
  ctx.systemPrompt.section({
    name: 'tool:goal', order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL'),
    text: 'create_goal may infer goal intent. After session resume, use update_goal action resume to rearm it.',
  });
  ctx.systemPrompt.section({ name: 'tool:jobs', order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS'), text: 'Track background jobs with job_output and job_kill.' });
  ctx.systemPrompt.section({ name: 'tool:pty', order: ctx.systemPrompt.getSectionOrder('TOOL_PTY'), text: 'Use terminal_open for persistent PTY sessions.' });
  ctx.systemPrompt.section({ name: 'tool:pty-panel', order: ctx.systemPrompt.getSectionOrder('TOOL_PTY_PANEL'), text: 'Use user_terminal_list to inspect user terminals.' });
  ctx.systemPrompt.section({ name: 'tool:session-query', order: ctx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY'), text: 'Use session_search to search past sessions.' });
  ctx.systemPrompt.section({ name: 'mcp-resource-servers', order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'), text: 'Inspect MCP resources with list_mcp_resources and read_mcp_resource.' });
  ctx.systemPrompt.section({ name: 'team:policy', order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'), text: 'Coordinate shared tasks with team_task_create and team_task_update.' });
  ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'), text: 'Control the computer with cua_run_code.' });

  const createAgent = async (id: string, opts: { preset?: string; recordedPreset?: string; origin?: 'user' | 'subagent'; attachPreset?: boolean }) => {
    const handle = await ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd: h.directory, ...(opts.recordedPreset ? { agentPreset: opts.recordedPreset } : {}), ...(opts.origin ? { origin: opts.origin } : {}) },
      agentOptions: { provider: 'offline', model: 'demo' },
      setup: (view, agent) => {
        if (opts.attachPreset) bindScopeParent(agent, presetKey);
        if (opts.preset) composed.set(view, opts.preset);
        if (opts.recordedPreset !== undefined) recorded.set(agent.session, opts.recordedPreset);
      },
    });
    h.handles.push(handle);
    return handle.agent;
  };

  const coordRoot = await createAgent('inv-coord', { preset: COORDINATOR_PRESET, recordedPreset: COORDINATOR_PRESET, attachPreset: true });
  const standardRoot = await createAgent('inv-standard', { preset: 'standard', recordedPreset: 'standard' });
  const subagent = await createAgent('inv-subagent', { preset: COORDINATOR_PRESET, recordedPreset: COORDINATOR_PRESET, origin: 'subagent', attachPreset: true });
  const mismatch = await createAgent('inv-mismatch', { preset: COORDINATOR_PRESET, recordedPreset: 'standard', attachPreset: true });

  // Turn 1: coordinator root gets identity rewrite, keeps visible tool sections, withdraws hidden ones.
  const turn1Step = ToolStep.capture(ctx.tools, coordRoot);
  assert.equal(turn1Step.declarations.some(tool => tool.name === 'cua' || tool.name === 'cua_run_code'), false);
  const turn1Asm = await ctx.systemPrompt.assemble({ scope: coordRoot, agent: coordRoot, session: coordRoot.session, toolStep: turn1Step });
  assert.match(turn1Asm.sections.find(s => s.name === PERSONA_PREFIX_SECTION)?.text ?? '', /Plan, delegate, and verify/);
  assert.equal(turn1Asm.sections.find(s => s.name === PERSONA_SUFFIX_SECTION)?.text, '');
  const identity = turn1Asm.sections.find(s => s.name === 'harness:identity');
  assert.equal(identity?.text, COORDINATOR_IDENTITY_TEXT);
  assert.equal(identity?.order, ctx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'));
  assert.match(turn1Asm.sections.find(s => s.name === 'tool:goal')?.text ?? '', /create_goal/);
  assert.match(turn1Asm.sections.find(s => s.name === 'tool:read')?.text ?? '', /Use read for files/);
  assert.match(turn1Asm.sections.find(s => s.name === 'tool:write')?.text ?? '', /Read before write/);
  assert.match(turn1Asm.sections.find(s => s.name === 'tool:edit')?.text ?? '', /Read before edit/);
  assert.match(turn1Asm.sections.find(s => s.name === 'tool:bash')?.text ?? '', /exit code/);
  for (const hidden of ['tool:pty', 'tool:pty-panel', 'tool:jobs', 'tool:session-query', 'mcp-resource-servers', 'team:policy', 'computer-use:dsh-cua']) {
    const sec = turn1Asm.sections.find(s => s.name === hidden);
    assert.ok(sec, `${hidden} must remain present as empty-text withdrawal entry`);
    assert.equal(sec.text, '');
  }
  const turn1Updates = turn1Asm.systemUpdates(false);
  assert.equal(turn1Updates.length, 1);
  commitSystemUpdates(coordRoot.session, turn1Updates, 1);
  assert.equal(turn1Updates[0]!.message.source.sections?.some(s => s.name === 'tool:bash'), true);
  assert.equal(turn1Updates[0]!.message.source.sections?.some(s => s.name === 'tool:jobs' || s.name === 'tool:pty'), false);

  // Turn 2: bash disappears from captured step -> DSH emits explicit withdrawal notice (not silent omission).
  const turn2Step = ToolStep.capture({ getAll: () => [readTool, getGoal, createGoal, updateGoal] }, coordRoot);
  const turn2Asm = await ctx.systemPrompt.assemble({ scope: coordRoot, agent: coordRoot, session: coordRoot.session, toolStep: turn2Step });
  assert.equal(turn2Asm.sections.find(s => s.name === 'tool:bash')?.text, '');
  const turn2Updates = turn2Asm.systemUpdates(false);
  assert.equal(turn2Updates.length, 1);
  const withdrawTexts = turn2Updates[0]!.message.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map(b => b.text)
    .join('\n');
  assert.match(withdrawTexts, /The earlier instructions from tool:bash no longer apply\./);
  commitSystemUpdates(coordRoot.session, turn2Updates, 2);

  // Turn 3: unchanged step emits zero updates (cache-safe).
  const turn3Asm = await ctx.systemPrompt.assemble({ scope: coordRoot, agent: coordRoot, session: coordRoot.session, toolStep: turn2Step });
  assert.equal(turn3Asm.systemUpdates(false).length, 0);

  // Simulate a visible owner without changing the coordinator allowlist.
  const cuaStep = ToolStep.capture({ getAll: () => [cuaRunCode] }, coordRoot);
  const cuaAsm = await ctx.systemPrompt.assemble({ scope: coordRoot, agent: coordRoot, session: coordRoot.session, toolStep: cuaStep });
  assert.match(cuaAsm.sections.find(s => s.name === 'computer-use:dsh-cua')?.text ?? '', /cua_run_code/);

  // Standard root, native subagent, and preset-mismatch sessions pass through completely untouched.
  for (const untouched of [standardRoot, subagent, mismatch]) {
    const asm = await ctx.systemPrompt.assemble({ scope: untouched, agent: untouched, session: untouched.session });
    assert.equal(asm.sections.find(s => s.name === PERSONA_SUFFIX_SECTION)?.text, untouched === standardRoot ? 'Deployment suffix' : '');
    assert.doesNotMatch(asm.sections.find(s => s.name === PERSONA_PREFIX_SECTION)?.text ?? '', /Plan, delegate, and verify/);
    assert.equal(asm.sections.find(s => s.name === 'harness:identity')?.text, 'You are an AI agent powered by DeepSeek Harness.');
    assert.match(asm.sections.find(s => s.name === 'tool:jobs')?.text ?? '', /job_output/);
    assert.match(asm.sections.find(s => s.name === 'tool:pty')?.text ?? '', /terminal_open/);
    assert.match(asm.sections.find(s => s.name === 'mcp-resource-servers')?.text ?? '', /list_mcp_resources/);
    assert.match(asm.sections.find(s => s.name === 'team:policy')?.text ?? '', /team_task_create/);
    assert.match(asm.sections.find(s => s.name === 'computer-use:dsh-cua')?.text ?? '', /cua_run_code/);
  }

  // With a live owner, independently registered tool guidance must also
  // follow the child's actual declarations, even without an allow filter.
  ctx.provide('subagents', { rootOf: (agent: object) => agent === subagent ? coordRoot : agent });
  subagent.ctx.systemPrompt.section({ name: PERSONA_PREFIX_SECTION, order: 0, text: 'Private task' });
  const child = await ctx.systemPrompt.assemble({ scope: subagent, agent: subagent });
  assert.equal(child.sections.find(s => s.name === PERSONA_PREFIX_SECTION)?.text, 'Private task');
  assert.equal(child.sections.find(s => s.name === 'tool:bash')?.text, '');
  assert.equal(child.sections.find(s => s.name === 'tool:write')?.text, '');
  assert.equal(child.sections.find(s => s.name === 'harness:identity')?.text, 'You are an AI agent powered by DeepSeek Harness.');
});

test('Invariant 3: dual-channel DSH source/Web-GUI suppression, prefix-collision safety, and refreshContext() stability', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;

  const dshCheckout = join(h.directory, 'dsh');
  const dshNested = join(dshCheckout, 'packages', 'dsh-system-prompt');
  const siblingPrefixCollision = join(h.directory, 'dsh-octopus');
  mkdirSync(dshNested, { recursive: true });
  mkdirSync(siblingPrefixCollision, { recursive: true });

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

  ctx.systemPrompt.section({ name: 'harness:source', order: ctx.systemPrompt.getSectionOrder('HARNESS_SOURCE'), interpolate: false, text: 'DSH checkout rules.' });
  ctx.systemPrompt.section({ name: 'app:web-surface', order: ctx.systemPrompt.getSectionOrder('WEB_SURFACE'), interpolate: false, text: 'DSH Web GUI rules.' });
  ctx.systemPrompt.context({ name: 'harness:source', order: ctx.systemPrompt.getContextOrder('HARNESS_SOURCE'), interpolate: false, text: `Current DeepSeek Harness implementation checkout: ${JSON.stringify(dshCheckout)}.` });
  ctx.systemPrompt.context({ name: 'app:web-surface', order: ctx.systemPrompt.getContextOrder('WEB_SURFACE'), interpolate: false, text: 'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:4310/".' });

  const openCoord = async (id: string, cwd: string) => {
    const handle = await ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd, agentPreset: COORDINATOR_PRESET },
      agentOptions: { provider: 'offline', model: 'demo' },
      setup: (view, agent) => {
        bindScopeParent(agent, presetKey);
        composed.set(view, COORDINATOR_PRESET);
        recorded.set(agent.session, COORDINATOR_PRESET);
      },
    });
    h.handles.push(handle);
    return handle.agent;
  };

  // Sibling prefix-collision directory (/dsh-octopus vs /dsh) must suppress both sections & optional contexts.
  const outside = await openCoord('inv-outside', siblingPrefixCollision);
  const outAsm = await ctx.systemPrompt.assemble({ scope: outside, agent: outside, session: outside.session });
  assert.equal(outAsm.sections.find(s => s.name === 'harness:source')?.text, '');
  assert.equal(outAsm.sections.find(s => s.name === 'app:web-surface')?.text, '');
  assert.equal(outAsm.contexts.some(c => c.name === 'harness:source' || c.name === 'app:web-surface'), false);
  const outRefreshed = ctx.systemPrompt.refreshContext(outAsm, { scope: outside, agent: outside, session: outside.session });
  assert.equal(renderContextSections(outRefreshed).some(c => c.name === 'harness:source' || c.name === 'app:web-surface'), false);

  // Inside actual DSH checkout retains both sections & contexts; moving CWD outside withdraws both dynamically.
  const inside = await openCoord('inv-inside', dshNested);
  const inAsm = await ctx.systemPrompt.assemble({ scope: inside, agent: inside, session: inside.session });
  assert.equal(inAsm.sections.find(s => s.name === 'harness:source')?.text, 'DSH checkout rules.');
  assert.equal(inAsm.sections.find(s => s.name === 'app:web-surface')?.text, 'DSH Web GUI rules.');
  assert.equal(renderContextSections(ctx.systemPrompt.refreshContext(inAsm, { scope: inside, agent: inside, session: inside.session }))
    .filter(c => c.name === 'harness:source' || c.name === 'app:web-surface').length, 2);
  commitSystemUpdates(inside.session, inAsm.systemUpdates(false), 1);

  await ctx.workingDirectory.set(inside, siblingPrefixCollision);
  const movedAsm = await ctx.systemPrompt.assemble({ scope: inside, agent: inside, session: inside.session });
  const movedUpdates = movedAsm.systemUpdates(false);
  assert.equal(movedUpdates.length, 1);
  const movedText = movedUpdates[0]!.message.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map(b => b.text)
    .join('\n');
  assert.match(movedText, /The earlier instructions from harness:source no longer apply\./);
  assert.match(movedText, /The earlier instructions from app:web-surface no longer apply\./);
  assert.equal(renderContextSections(ctx.systemPrompt.refreshContext(movedAsm, { scope: inside, agent: inside, session: inside.session }))
    .some(c => c.name === 'harness:source' || c.name === 'app:web-surface'), false);
});

test('Invariant 4: coordinator rules appear exactly once across real DSH assembly and AGY bridge', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;

  const presetKey = {};
  const presetScope = createScope(ctx, presetKey);
  t.after(() => presetScope.dispose());
  await presetScope.ctx.plugin(coordinatorPreset);
  presetScope.ctx.inject(['systemPrompt', 'tools'], scoped => {
    for (const name of ['bash', 'read', 'ask_user_question']) {
      scoped.tools.register(dummyTool(name));
    }
  });

  const composed = new WeakMap<object, string>();
  const recorded = new WeakMap<object, string | null>();
  ctx.provide('agentPresets', {
    composedPreset: (view: object) => composed.get(view),
    presetForSession: (session: object) => recorded.get(session) ?? null,
    serviceFor: () => ({ get: () => ({ active: false }) }),
  });
  ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { id: string } }) => ({
    sessionId: session.id, mode: 'danger-full-access', workspaceRoot: h.directory,
  }) });
  ctx.provide('approval', { overrideOf: () => 'never' });
  ctx.provide('permissionPresets', { current: () => 'danger-full-access' });

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'workspace-write' };
  const router = new TeamRouter(ctx, {
    routing: createVolatile(cfg),
    stateDir: join(h.directory, 'state'),
    agyAcp: {},
    localAgentExecution: DEFAULT_LOCAL_EXECUTION,
  });
  t.after(() => router.stop());
  await router.start();

  const handle = await ctx.agents.create({
    sessionId: SessionId('inv-ssot'),
    meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET },
    agentOptions: { provider: 'offline', model: 'demo' },
    setup: (view, agent) => {
      bindScopeParent(agent, presetKey);
      composed.set(view, COORDINATOR_PRESET);
      recorded.set(agent.session, COORDINATOR_PRESET);
    },
  });
  h.handles.push(handle);
  const coord = handle.agent;

  const step = ToolStep.capture(ctx.tools, coord);
  const asm = await ctx.systemPrompt.assemble({ scope: coord, agent: coord, session: coord.session, toolStep: step });
  commitSystemUpdates(coord.session, asm.systemUpdates(false), 1);

  const visibleNames = new Set(step.declarations.map(tool => tool.name));
  const messages = coordinatorPromptMessages(committedSystemMessages(coord.session), visibleNames);
  const prepared = prepareSystemPrompt(undefined, messages, { coordinatorTools: visibleNames })!;

  const count = (needle: string) => prepared.append.split(needle).length - 1;
  assert.equal(count(COORDINATOR_IDENTITY_TEXT), 1, 'identity must appear exactly once');
  assert.equal(count('Delegate multi-file implementation, parallel work, and broad research to local agents'), 1, 'delegation boundary must appear exactly once');
  assert.equal(count('Use local_agent_worktree to inspect diffs and merge or discard completed worktrees.'), 1, 'worktree integration rule must appear exactly once');
  assert.equal(count('Shell commands and file edits are disabled in plan mode.'), 1, 'plan-mode rule must appear exactly once');
  assert.equal(count(COORDINATOR_REVIEW_GUIDANCE), 1, 'risk-based review guidance must appear exactly once');
  assert.equal(count(WORKTREE_REVIEW_GUIDANCE), 1, 'worktree review rule must appear exactly once');
  assert.equal(count(COORDINATOR_ASYNC_GUIDANCE), 1, 'async guidance rule must appear exactly once');
  assert.equal(count('[Octopus coordinator · AGY bridge]'), 1, 'AGY bridge addendum must appear exactly once');
  assert.equal(count('Prefer DSH ask_user_question via mcp_dsh-tools_dsh_discover_tools and mcp_dsh-tools_dsh_call_tool'), 1, 'question precedence must appear exactly once');
});

test('Invariant 5: real DSH SystemPrompt -> AGY incremental sync preserves sibling sections and propagates withdrawals & retirements', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const lead = await h.lead('inv-agy-sync');

  const baseLong = 'Core operational policy paragraph.\n\n'.repeat(25).trim();
  ctx.systemPrompt.section({ name: 'harness:core', order: 10, text: baseLong });

  let alphaText = 'Alpha guidance v1';
  let betaText = 'Beta guidance v1';
  const disposeAlpha = ctx.systemPrompt.section({
    name: 'tool:alpha',
    order: 100,
    text: () => alphaText,
    retirement: 'Alpha tool retired. Stop following alpha guidance.',
  });
  ctx.systemPrompt.section({
    name: 'tool:beta',
    order: 200,
    text: () => betaText,
  });

  // Turn 1: initial admission
  const a1 = await ctx.systemPrompt.assemble({ scope: lead, agent: lead, session: lead.session });
  commitSystemUpdates(lead.session, a1.systemUpdates(false), 1);
  const p1 = prepareSystemPrompt(undefined, committedSystemMessages(lead.session))!;
  assert.ok(p1.append.includes('Alpha guidance v1') && p1.append.includes('Beta guidance v1'));

  // Turn 2: update BOTH alpha and beta in the same real DSH system/message
  alphaText = 'Alpha guidance v2';
  betaText = 'Beta guidance v2';
  const a2 = await ctx.systemPrompt.assemble({ scope: lead, agent: lead, session: lead.session });
  commitSystemUpdates(lead.session, a2.systemUpdates(false), 2);
  const p2 = prepareSystemPrompt(undefined, committedSystemMessages(lead.session))!;
  assert.ok(p2.append.includes('Alpha guidance v2') && p2.append.includes('Beta guidance v2'));

  // Turn 3: update ONLY alpha -> beta v2 must NEVER be overwritten or dropped
  alphaText = 'Alpha guidance v3';
  const a3 = await ctx.systemPrompt.assemble({ scope: lead, agent: lead, session: lead.session });
  commitSystemUpdates(lead.session, a3.systemUpdates(false), 3);
  const p3 = prepareSystemPrompt(undefined, committedSystemMessages(lead.session))!;
  assert.ok(p3.append.includes('Alpha guidance v3'));
  assert.ok(p3.append.includes('Beta guidance v2'), 'sibling beta v2 must survive single-section alpha v3 update');
  const delta23 = buildSystemPromptUpdateBlock(p2.append, p3.append, computeSystemPromptBlockHashes(p2.append), {
    previousSectionHashes: p2.sectionHashes,
    next: p3,
  });
  assert.equal(delta23.type, 'text');
  assert.match(delta23.text, /Alpha guidance v3/);
  assert.doesNotMatch(delta23.text, /Beta guidance v2|Core operational policy paragraph/);

  // Turn 4: withdraw beta via empty text '' AND retire alpha via real Cordis disposer
  betaText = '';
  disposeAlpha();
  const a4 = await ctx.systemPrompt.assemble({ scope: lead, agent: lead, session: lead.session });
  commitSystemUpdates(lead.session, a4.systemUpdates(false), 4);
  const p4 = prepareSystemPrompt(undefined, committedSystemMessages(lead.session))!;
  assert.notEqual(p4.hash, p3.hash);
  assert.doesNotMatch(p4.append, /Alpha guidance|Beta guidance/);

  // Simulate restart (previousAppend = null, only persisted sectionHashes retained)
  const delta34 = buildSystemPromptUpdateBlock(null, p4.append, null, {
    previousSectionHashes: p3.sectionHashes,
    next: p4,
  });
  assert.equal(delta34.type, 'text');
  assert.match(delta34.text, /The earlier instructions from tool:beta no longer apply\./);
  assert.match(delta34.text, /Alpha tool retired\. Stop following alpha guidance\./);

  // Turn 5: unchanged turn produces zero DSH system updates and identical AGY hash
  const a5 = await ctx.systemPrompt.assemble({ scope: lead, agent: lead, session: lead.session });
  assert.equal(a5.systemUpdates(false).length, 0);
  const p5 = prepareSystemPrompt(undefined, committedSystemMessages(lead.session))!;
  assert.equal(p5.hash, p4.hash);
});

test('Invariant 6: Codex resume delta sync emits notices only on real policy/boundary/instruction drift', () => {
  const turn1 = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/workspace/wt-1',
    additionalReadRoots: ['/ext/spec.md'],
    systemInstructions: 'DSH capabilities on dsh: mnemon_document_search.',
  });

  // Unchanged resume -> undefined (no spurious notice).
  const turn2Unchanged = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/workspace/wt-1',
    additionalReadRoots: ['/ext/spec.md'],
    systemInstructions: 'DSH capabilities on dsh: mnemon_document_search.',
  });
  assert.equal(buildCodexResumePolicyNotice(turn1, turn2Unchanged, 'DSH capabilities on dsh: mnemon_document_search.'), undefined);

  // Changed read_paths + developer supplement -> exact delta notice.
  const turn3Changed = createLocalAgentPolicySnapshot({
    writeBoundary: 'worktree',
    approvalPolicy: 'auto',
    cwd: '/workspace/wt-1',
    additionalReadRoots: ['/ext/spec.md', '/ext/design.md'],
    systemInstructions: 'DSH capabilities on dsh: mnemon_document_search, web_fetch.',
  });
  const notice3 = buildCodexResumePolicyNotice(turn1, turn3Changed, 'DSH capabilities on dsh: mnemon_document_search, web_fetch.')!;
  assert.match(notice3, /\/ext\/design\.md/);
  assert.match(notice3, /DSH capabilities on dsh: mnemon_document_search, web_fetch\./);

  // Subsequent resume matching turn3Changed -> undefined again.
  assert.equal(buildCodexResumePolicyNotice(turn3Changed, turn3Changed, 'DSH capabilities on dsh: mnemon_document_search, web_fetch.'), undefined);
});

test('Invariant 7: coordinator excludes computer-use and disables background shell execution and timeout promotion on all platforms', async () => {
  const patch = parseEntryYaml(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  type PluginRow = { id?: string; name: string; disabled?: boolean; config?: Record<string, unknown> };
  for (const platform of ['linux', 'darwin', 'win32']) {
    const [layer] = interpolate({ process: { platform } }, patch);
    const preset = layer.insert.find((row: { id: string }) => row.id === 'preset-octopus-coordinator');
    const allPlugins: PluginRow[] = preset.config.plugins;
    for (const shellName of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh']) {
      const row = allPlugins.find(p => p.name === shellName);
      assert.ok(row, `${shellName} must be declared in preset-octopus-coordinator`);
      assert.equal(row.config?.enableRunInBackground, false, `${shellName} must set enableRunInBackground: false`);
      assert.equal(row.config?.promoteOnTimeout, false, `${shellName} must set promoteOnTimeout: false`);
    }
    const activePlugins = allPlugins.filter(p => !p.disabled);
    const excludedSkills = activePlugins.find(p => p.name === '@deepseek-ai/dsh-tool-skill')?.config?.excludedSkills;
    assert.ok(Array.isArray(excludedSkills) && excludedSkills.includes('computer-use'));
    assert.equal(activePlugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'), false);
  }
});
