import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { TeamRouter } from '../src/index.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { apply as mount, sessionMode } from '../src/adapter/dsh/coordinator-preset.ts';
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
  const router = new TeamRouter(ctx, { routing: createVolatile(cfg), stateDir: join(h.directory, 'state') });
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
  for (const name of ['bash', 'terminal_open', 'subagent', 'edit', 'dsh_call_tool', 'grep', 'late_plugin']) {
    ctx.tools.register(def(name));
    assert.ok(ctx.tools.get(name, standard));
    assert.equal(ctx.tools.get(name, owner), undefined);
  }
  owner.ctx.tools.register(def('local_terminal'));
  assert.equal(ctx.tools.get('local_terminal', owner), undefined);
  const step = ctx.tools.getAll(owner);
  assert.equal(step.filter(t => t.name.startsWith('local_agent_')).length, 5);
  for (const tool of step) assert.equal(ctx.tools.get(tool.name, owner), tool);
  const schema = (name: string) => JSON.stringify(ctx.tools.get(name, owner)?.parameters);
  assert.doesNotMatch(schema('local_agent_delegate'), /workspace-write|editPaths|fork_run_id/);
  assert.match(JSON.stringify(ctx.tools.get('local_agent_delegate', standard)?.parameters), /workspace-write/);
  assert.doesNotMatch(schema('local_agent_worktree'), /"merge"|discard|reconcile|mark_merged/);
  assert.match(schema('local_agent_worktree'), /file_diff/);
  const prompt = await ctx.systemPrompt.assemble({ scope: owner, agent: owner });
  const guidance = prompt.sections.find(section => section.name === 'octopus:local-agents')?.text ?? '';
  assert.match(guidance, /Octopus Coordinator/);
  assert.doesNotMatch(guidance, /\bscout\b/);
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'merge' }), /action/);
  await assert.rejects(h.tool(standard, 'local_agent_worktree', { action: 'merge' }, owner), /mode changed/);
  planning = true;
  await assert.rejects(h.tool(owner, 'local_agent_worktree', { action: 'integrate' }), /planning/);
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { category: 'deep', prompt: 'test', description: 'test', worktree: true }), /read-only/);
  assert.equal(router.localAgents.tracker.list().length, 0);
  assert.ok(router.agyEngine.active);
  assert.equal(router.agyEngine.pool.policy(owner.id).coordinator, true);
  assert.equal(router.agyEngine.pool.policy(standard.id).coordinator, undefined);
  failOwnership = true;
  assert.throws(() => router.agyEngine.pool.policy(owner.id), /ownership/);
});
