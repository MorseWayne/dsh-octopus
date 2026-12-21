import assert from 'node:assert/strict';
import test from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { bindScopeParent, createScope, scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope';
import { type Session, SessionId } from '@deepseek-ai/dsh-session';
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent';
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process';
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import * as octopus from '../src/index.ts';
import * as coordinator from '../src/adapter/dsh/coordinator-preset.ts';
import { COORDINATOR_IDENTITY_TEXT, COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME } from '../src/core/agy-types.ts';
import { SHOW_TOOLS_NAME } from '../src/core/host-tool-policy.ts';
import { NativeHarness, route, text } from './helpers.ts';

test('coordinator spawn refuses a preset mismatch and completes a restricted plugin task', { timeout: 10_000 }, async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx, adapter } = h;
  h.fibers.push(await ctx.plugin(SubagentRuntime).await());
  h.fibers.push(await ctx.plugin(spawn).await());
  h.routerFiber = await ctx.plugin(octopus, { stateDir: await h.tempDir(), agyAcp: { enabled: false } }).await();

  // Model the preset service's shared revision. DSH itself chooses composeFrom on spawn.
  const revision = {};
  const preset = createScope(ctx, revision);
  await preset.ctx.plugin(coordinator).await();
  let mismatch = true;
  ctx.provide('agentPresets', {
    composedPreset: (view: Context) => scopeParentOf(scopeOf(view)!) === revision ? COORDINATOR_PRESET : undefined,
    composeFrom: (child: Context, parent: Context) => bindScopeParent(scopeOf(child)!, scopeParentOf(scopeOf(parent)!)!),
    presetForSession: (session: Session) => mismatch && session.header.origin === 'subagent' ? 'standard' : null,
    serviceFor: () => ({ get: () => ({ active: false }) }),
  });
  const handle = await ctx.agents.create({
    sessionId: SessionId('owner'), meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET },
    agentOptions: route('strong'), setup: (_, agent) => { bindScopeParent(agent, revision); },
  });
  h.handles.push(handle);
  const root = handle.agent;
  const delegate = ctx.tools.get('local_agent_delegate', root);
  assert.ok(delegate);

  // A thrown pre-step can leave the activation pending. Require a terminal
  // refusal before installing the plugin or holding any model requests.
  const failure = Promise.withResolvers<never>();
  ctx.on('agent/error', ({ error }) => failure.reject(error));
  const mismatched = await ctx.subagents.startActivation({
    parent: root, provider: 'spawn', delivery: 'caller', name: 'mismatch', label: 'Mismatch',
    prompt: text('This request must not reach the model.'), signal: h.signals.signal,
  });
  const refusalTimer = setTimeout(() => failure.reject(new Error('Preset mismatch did not settle')), 2000);
  try {
    const result = await Promise.race([mismatched.result, failure.promise]);
    assert.equal(result.stopReason, 'refusal');
    assert.ok(!adapter.requests.some(request => request.sessionId === mismatched.childId));
  } finally {
    clearTimeout(refusalTimer);
    await mismatched.dispose();
  }
  mismatch = false;

  const allowed = ['fixture_write', 'fixture_result'];
  const privileged = ['bash', 'write', 'edit', 'apply_patch', 'subagent', MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME];
  const calls: string[] = [];
  let entry = '';
  for (const name of [...allowed, 'fixture_private', ...privileged]) {
    ctx.tools.register(defineTool({
      name, description: name, parameters: { value: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_, value) => text(value) },
      execute: async ({ value }) => {
        calls.push(name);
        if (name === 'fixture_write') entry = value ?? '';
        return name === 'fixture_result' ? 'Recorded ' + entry : 'OK';
      },
    }));
  }
  assert.ok(ctx.tools.get('fixture_private', root));

  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.parentSession !== root.id) return;
    // Even an overly broad plugin allowlist cannot grant coordinator or native execution.
    agent.ctx.tools.restrict({ allow: [...allowed, ...privileged, SHOW_TOOLS_NAME] });
    agent.ctx.tools.guard(exec => {
      if (!allowed.includes(exec.name)) return 'Outside plugin scope';
      if (exec.name === 'fixture_write' && !(exec.arguments as { value?: string }).value) return 'Empty entry';
    });
    agent.ctx.systemPrompt.section({
      name: PERSONA_PREFIX_SECTION, order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: 'Fixture recorder persona',
    });
    adapter.callToolOnNextRequest(agent.id, 'fixture_write', { value: 'offline sample' });
    return undefined;
  });

  // Hold the first model request while probing live permissions.
  const gate = adapter.holdNextRequest();
  const activation = await ctx.subagents.startActivation({
    parent: root, provider: 'spawn', delivery: 'caller', name: 'recorder', label: 'Record',
    prompt: text('Record the entry and report the result.'), signal: h.signals.signal,
  });
  const timer = setTimeout(() => failure.reject(new Error('Child activation stalled')), 3000);
  try {
    const child = ctx.agents.get(activation.childId);
    assert.ok(child);
    assert.equal(ctx.subagents.rootOf(child), root);
    assert.equal(child.session.header.agentPreset, COORDINATOR_PRESET);
    assert.equal(scopeParentOf(child), revision);
    const first = await Promise.race([gate.started, failure.promise, activation.result]);
    assert.ok('sessionId' in first, 'Activation terminated before reaching the model');
    assert.equal(first.sessionId, child.id);
    assert.equal(ctx.tools.get('local_agent_delegate', root), delegate);
    const denied = ['fixture_private', ...privileged, SHOW_TOOLS_NAME, 'local_agent_delegate',
      'local_agent_worktree', 'local_agent_cancel', 'local_agent_result', 'local_agent_status', 'local_agent_brief'];
    for (const name of denied) assert.equal(ctx.tools.get(name, child), undefined, name);
    const batch = await ctx.tools.execute({
      agent: child, signal: h.signals.signal, toolStep: ToolStep.capture(ctx.tools, child),
      calls: [...denied, 'fixture_write'].map(name => ({ type: 'tool-call', id: ToolCallId(name), name, arguments: '{}' })),
    });
    for (const item of batch.results) assert.ok(item.result.isError);
    assert.match(JSON.stringify(batch.results.at(-1)), /Empty entry/);

    adapter.callToolOnNextRequest(child.id, 'fixture_result');
    gate.release();
    const result = await Promise.race([activation.result, failure.promise]);
    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(result.output, text('Offline completion.'));
    assert.deepEqual(calls, allowed);
    const requests = h.requests(child);
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.deepEqual(request.tools?.map(tool => tool.name).sort(), [...allowed].sort());
      const prompt = JSON.stringify([request.system, request.messages]);
      assert.match(prompt, /Fixture recorder persona/);
      assert.doesNotMatch(prompt, /Octopus Coordinator|Plan, delegate, and verify|local_agent_|Automatic routing categories/);
    }
    assert.match(JSON.stringify(requests.at(-1)!.messages), /Recorded offline sample/);
  } finally {
    clearTimeout(timer);
    gate.release();
    await activation.dispose();
  }

  await h.drive(root, 'Continue coordinating.', 1);
  const [request] = h.requests(root);
  const prompt = JSON.stringify([request!.system, request!.messages]);
  assert.ok(prompt.includes(COORDINATOR_IDENTITY_TEXT));
  assert.match(prompt, /Plan, delegate, and verify/);
  assert.doesNotMatch(prompt, /Fixture recorder persona/);
  assert.ok(request!.tools?.some(tool => tool.name === 'local_agent_delegate'));
  assert.ok(ctx.tools.get('fixture_private', root));
});
