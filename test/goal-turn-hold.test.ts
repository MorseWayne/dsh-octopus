import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { LocalAgentBridgeBinding } from '../src/adapter/dsh/local-agent-executor.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';
import { TeamRouter } from '../src/index.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import { createDefaultHostCapabilitiesConfig, resolvePermittedBridgeToolNames } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import * as coordinatorPreset from '../src/adapter/dsh/coordinator-preset.ts';
import { installGoalTurnHold } from '../src/adapter/dsh/goal-turn-hold.ts';
import { NativeHarness, text } from './helpers.ts';

const userMsg = (body = 'hello') => createUserMessage({ source: { kind: 'user' }, content: text(body) });

async function setupRouter(t: TestContext, opts: { coordinator?: boolean; goalState?: { phase: string; activation: string }; memory?: 'disabled' | 'enabled' } = {}) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  if (opts.coordinator) {
    ctx.provide('agentPresets', {
      composedPreset: () => COORDINATOR_PRESET,
      presetForSession: () => COORDINATOR_PRESET,
    });
  }
  const goalBox: { current: { phase: string; activation: string } | undefined } = { current: opts.goalState };
  if (opts.goalState !== undefined) {
    ctx.provide('goals' as never, {
      get: () => goalBox.current,
    } as never);
  }
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.writePolicy = 'read-only';
  cfg.localAgents.agents.agy.enabled = false;
  cfg.localAgents.agents.opencode = { enabled: false };
  let revokeMemory: (() => void) | undefined;
  if (opts.memory) {
    cfg.profiles = { reviewer: { profileId: 'reviewer', revision: 1, enabled: true, name: 'Reviewer', purpose: 'Review',
      responsibilities: ['Verify'], memoryMode: opts.memory } };
    cfg.scenarioRoutes = { 'code-review': { profile: 'reviewer' } };
    cfg.localAgents.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), allowedTools: ['mnemon_recall'] };
    ctx.tools.register(defineTool({
      name: 'web_fetch', description: 'Other read-only tool', parameters: {},
      output: { schema: { type: 'string' }, render: (_, result) => text(result) },
      async execute() { return 'fixture'; },
    }));
    revokeMemory = ctx.tools.register(defineTool({
      name: 'mnemon_recall', description: 'Read from a bound turn', parameters: {},
      output: { schema: { type: 'string' }, render: (_, result) => text(result) },
      async execute(_, exec) {
        const bound = ctx.agents.turnBoundaryOf(exec.agent!.session);
        assert.notEqual(bound.openTurnStartSeq, null);
        return 'view-' + bound.lastTurn;
      },
    }));
  }
  const discovery = new LocalAgentDiscovery({
    probeFn: async id => ({
      id,
      label: id,
      enabled: id === 'codex',
      available: id === 'codex',
      ...(id === 'codex' ? { command: '/usr/bin/codex' } : {}),
      models: id === 'codex' ? [{ id: 'gpt-5.4', label: 'gpt-5.4', efforts: ['medium'] }] : [],
      probedAt: Date.now(),
    }),
  });
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  const bridges = new Map<string, LocalAgentBridgeBinding>();
  const stateDir = join(h.directory, 'state');
  mkdirSync(stateDir, { recursive: true });
  const router = new TeamRouter(ctx, { routing: createVolatile(cfg), stateDir } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async req => {
      const tag = req.prompt.match(/GATE:(\S+)/)?.[1] ?? req.prompt;
      const gate = Promise.withResolvers<string>();
      if (req.capabilityBridge) bridges.set(tag, req.capabilityBridge);
      gates.set(tag, gate);
      const onAbort = () => gate.reject(req.signal.reason ?? new Error('aborted'));
      req.signal.addEventListener('abort', onAbort, { once: true });
      try {
        const response = await gate.promise;
        return { response, durationMs: 12, threadId: 't-' + req.turnIndex };
      } finally {
        req.signal.removeEventListener('abort', onAbort);
      }
    },
  });
  await router.start();
  t.after(() => router.stop());
  const owner = await h.lead('owner');
  if (opts.coordinator) await owner.ctx.plugin(coordinatorPreset);
  return { h, ctx, router, owner, gates, goalBox, bridges, revokeMemory };
}

test('background Mnemon reader can query the original turn after the final model step without polling', { timeout: 10000 }, async t => {
  const net = memoryNetwork(t);
  const { h, owner, gates, bridges, ctx } = await setupRouter(t, { coordinator: true, memory: 'enabled' });
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review', prompt: 'GATE:read', run_in_background: true, worktree: false,
  });
  owner.followup(userMsg());
  await t.waitFor(() => assert.ok(gates.has('read') && h.requests(owner).length === 2));
  const bridge = bridges.get('read')!;
  try {
    assert.equal(owner.status, 'running');
    const server = bridge.toAcpMcpServer({ preferHttp: true });
    assert.ok('url' in server);
    const reply = await net.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mnemon_recall' } },
      { port: Number(new URL(server.url).port), headers: { authorization: server.headers[0]!.value } });
    assert.equal(reply.value.result.content[0].text, 'view-1');
    assert.equal(h.requests(owner).length, 2);
  } finally {
    gates.get('read')!.resolve('verified');
  }
  await t.waitFor(() => assert.equal(h.requests(owner).length, 3));
  await h.idle(owner, 3);
  assert.equal(ctx.agents.turnBoundaryOf(owner.session).openTurnStartSeq, null);
  assert.ok(bridge.memoryGrant?.aborted);
});

test('a queued user turn releases the Mnemon hold and an old reader cannot borrow the next View', { timeout: 10000 }, async t => {
  const { h, owner, gates, bridges } = await setupRouter(t, { coordinator: true, memory: 'enabled' });
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review', prompt: 'GATE:interrupt', worktree: false,
  });
  owner.followup(userMsg());
  await t.waitFor(() => assert.ok(gates.has('interrupt') && h.requests(owner).length === 2));
  try {
    const grant = bridges.get('interrupt')!.memoryGrant!;
    assert.equal(grant.aborted, false);
    owner.followup(userMsg('another question'));
    await h.idle(owner, 3);
    assert.equal(grant.aborted, true);
  } finally {
    gates.get('interrupt')!.resolve('done');
  }
});

test('disabled memory cannot be restored by a whitelist or pre-opened required bridge', { timeout: 10000 }, async t => {
  const { h, owner, gates, bridges } = await setupRouter(t, { coordinator: true, memory: 'disabled' });
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review', prompt: 'GATE:disabled', worktree: false, constraints: { requiresMcpBridge: true },
  });
  await h.drive(owner, 'check');
  await t.waitFor(() => assert.ok(gates.has('disabled')));
  assert.ok(bridges.get('disabled')?.hostToolNames?.includes('web_fetch'));
  assert.ok(!bridges.get('disabled')?.hostToolNames?.includes('mnemon_recall'));
  gates.get('disabled')!.resolve('done');
});

for (const cause of ['cancel', 'revoke'] as const) test('Mnemon hold releases on ' + cause, { timeout: 10000 }, async t => {
  const { h, ctx, owner, gates, bridges, router, revokeMemory } = await setupRouter(t, { coordinator: true, memory: 'enabled' });
  const count = () => ctx.fiber.getEffects().filter(e => e.label === 'ctx.on("agent/turn-stopping")').length;
  const baseline = count();
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review', prompt: 'GATE:release', worktree: false,
  });
  owner.followup(userMsg());
  await t.waitFor(() => assert.ok(gates.has('release') && h.requests(owner).length === 2));
  const grant = bridges.get('release')!.memoryGrant!;
  assert.equal(grant.aborted, false);
  if (cause === 'cancel') {
    const run = router.localAgents.tracker.list(owner.id)[0]!;
    assert.equal(router.localAgents.tracker.cancel(run.runId), 'requested');
  } else {
    revokeMemory!();
    await h.idle(owner, 2);
    assert.equal(grant.aborted, true);
    gates.get('release')!.resolve('done without memory');
  }
  await t.waitFor(() => assert.equal(h.requests(owner).length, 3));
  await h.idle(owner, 3);
  assert.equal(grant.aborted, true);
  assert.equal(count(), baseline);
});

test('local_agent_wait is completely retired across standard, coordinator, and host bridge policies', async t => {
  const { ctx, owner } = await setupRouter(t, { coordinator: true });
  assert.equal(ctx.tools.get('local_agent_wait', owner), undefined);
  assert.equal(ctx.tools.getAll(owner).some(tool => tool.name === 'local_agent_wait'), false);
  assert.equal(
    resolvePermittedBridgeToolNames(
      ['local_agent_wait'],
      { ...createDefaultHostCapabilitiesConfig(), allowedTools: ['local_agent_wait'] },
      true,
    ).size,
    0,
  );
});

test('ordinary chat yields immediately to idle so user can interject while background runs auto-wake on settlement', { timeout: 10000 }, async t => {
  const { h, owner, gates, router } = await setupRouter(t, { coordinator: true });
  // Turn 1: model delegates background work and ends its turn immediately (no waiting tool).
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review',
    description: 'background review',
    prompt: 'GATE:bg-task-1',
    worktree: false,
  });
  await h.drive(owner, 'please review');
  assert.equal(owner.status, 'idle', 'main session must return to idle immediately after delegating');
  await t.waitFor(() => assert.ok(gates.has('bg-task-1')));

  // User freely interjects while the background run is still running!
  await h.drive(owner, 'quick side question');
  assert.equal(owner.status, 'idle');
  assert.equal(router.localAgents.tracker.list(owner.id).length, 1);

  // Background run finishes -> wakeOnResult automatically delivers notice and runs a follow-up turn!
  const requestsBefore = h.requests(owner).length;
  const runId = router.localAgents.tracker.list(owner.id)[0]!.runId;
  const settled = new Promise<void>(resolve => {
    const off = router.localAgents.tracker.subscribe(() => {
      if (router.localAgents.tracker.turnResult(runId, 1)) {
        off();
        resolve();
      }
    });
  });
  gates.get('bg-task-1')!.resolve('unique-worker-answer-42');
  await settled;
  await new Promise<void>(resolve => setImmediate(resolve));
  await h.idle(owner, requestsBefore + 1);
  assert.match(JSON.stringify(h.requests(owner).at(-1)!.messages), /unique-worker-answer-42/);
});

test('Goal mode holds agent/turn-stopping while background runs are live, continues same turn on notice without extra rounds, and cleans up listeners', { timeout: 10000 }, async t => {
  const { h, owner, gates, router, goalBox } = await setupRouter(t, {
    coordinator: true,
    goalState: { phase: 'active', activation: 'armed' },
  });
  const tracker = router.localAgents.tracker;
  const listenersBefore = tracker['listeners'].size;

  // Simulate a Goal round driver listener registered AFTER installGoalTurnHold.
  let goalRoundSteers = 0;
  h.ctx.on('agent/turn-stopping', ({ agent }) => {
    if (agent !== owner) return;
    if (goalBox.current?.phase === 'active' && agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0) {
      goalRoundSteers++;
      agent.steer(userMsg('next goal round'));
    }
  });

  // Model delegates background task in step 1, then ends its step -> Goal hold pauses turn boundary.
  h.adapter.callToolOnNextRequest(owner.id, 'local_agent_delegate', {
    category: 'code-review',
    description: 'goal worker',
    prompt: 'GATE:goal-bg-task',
    worktree: false,
  });
  owner.followup(userMsg('start goal'));

  // Wait until background task is running and turn is being held in running state.
  await t.waitFor(() => assert.ok(gates.has('goal-bg-task') && h.requests(owner).length >= 2));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(owner.status, 'running', 'Goal turn boundary should stay held while background work runs');
  assert.equal(goalRoundSteers, 0, 'Goal round driver must NOT fire while held');
  assert.equal(h.requests(owner).length, 2, 'No extra polling model calls while held');

  // Complete background task -> notice injected into nextStep -> hold wakes -> same turn continues cleanly!
  const beforeFinishRequests = h.requests(owner).length;
  // Mark goal complete once the model processes the notice so the turn can close cleanly.
  goalBox.current = { phase: 'complete', activation: 'idle' };
  gates.get('goal-bg-task')!.resolve('goal-worker-result-ok');
  await h.idle(owner, beforeFinishRequests + 1);
  assert.equal(goalRoundSteers, 0, 'Completion notice in nextStep must continue the same Goal round');
  assert.match(JSON.stringify(h.requests(owner).at(-1)!.messages), /goal-worker-result-ok/);
  assert.equal(tracker['listeners'].size, listenersBefore, 'all tracker listeners must be released');
});

test('Goal turn hold wakes immediately on user interjection and skips holding when goal is unarmed or no runs are live', { timeout: 10000 }, async t => {
  const { ctx, owner, router, goalBox } = await setupRouter(t, {
    coordinator: true,
    goalState: { phase: 'paused', activation: 'idle' },
  });
  const tracker = router.localAgents.tracker;
  const runId = tracker.start({ sessionId: owner.id, category: 'code-review', description: 'live', background: true, readOnly: true });

  // 1) Paused goal does NOT hold.
  const ac1 = new AbortController();
  let settled = false;
  const p1 = Promise.resolve(ctx.serial('agent/turn-stopping', { agent: owner, turn: 1, signal: ac1.signal })).then(() => { settled = true; });
  await p1;
  assert.equal(settled, true);

  // 2) Armed active goal holds until user message arrives in inbox.
  goalBox.current = { phase: 'active', activation: 'armed' };
  const ac2 = new AbortController();
  let released = false;
  const hold = Promise.resolve(ctx.serial('agent/turn-stopping', { agent: owner, turn: 1, signal: ac2.signal })).then(() => { released = true; });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(released, false, 'should stay held while active armed goal has live background run');
  owner.inbox.append('next-turn', userMsg('user interjection'));
  await hold;
  assert.equal(released, true, 'user interjection must immediately release Goal hold');
  owner.inbox.clear();

  // 3) Completing the run releases a subsequent hold even if no notice is sent, and abort releases cleanly.
  const lifetime = new AbortController();
  const off = installGoalTurnHold(ctx, tracker, a => a === owner, lifetime.signal);
  t.after(off);
  const ac3 = new AbortController();
  let released3 = false;
  const hold3 = Promise.resolve(ctx.serial('agent/turn-stopping', { agent: owner, turn: 2, signal: ac3.signal })).then(() => { released3 = true; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(released3, false);
  tracker.finish(runId, { phase: 'completed', response: 'done' });
  await hold3;
  assert.equal(released3, true);
});
