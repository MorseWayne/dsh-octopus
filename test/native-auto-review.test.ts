import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import type { Context, Fiber } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent';
import type {} from '@deepseek-ai/dsh-user-approval';
import * as router from '../src/index.ts';
import { alpha4Coverage } from '../src/adapter/dsh/reviewed-coverage.ts';
import { SMART_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
import { OfflineAdapter, safeRouting, text } from './helpers.ts';
import type { ParsedRoutingConfig } from '../src/core/routing-policy.ts';

const hostAnchor = process.env.DSH_INSTALL_DIR;
const hostOnly = { skip: !hostAnchor && 'Set DSH_INSTALL_DIR to an installed DSH 0.2.3-alpha.4 CLI package directory', timeout: 15_000 };
const pinnedHost = '0.2.3-alpha.4';
const fixed = { provider: 'offline', model: 'fast', reasoningEffort: 'low' };
const pooled = { provider: 'offline-pool', model: 'fast', reasoningEffort: 'high' };
const reviewer = { provider: 'offline', model: 'review', allowScenarioData: true } as const;
const childBrief = 'PRIVATE_DELEGATION_FIXTURE: Verify the small sample.';
const autoDenialReason = 'Offline Auto Review fixture denied the nested call';
const routeCases = [
  { label: 'smart fixed', category: 'quick', target: fixed },
  { label: 'smart routed', category: 'verification-automation', target: pooled },
  { label: 'legacy reviewed profile', category: 'verification-automation', target: pooled },
] as const;
type RouteCase = typeof routeCases[number];
type Session = Agent['session'];
type InstalledContext = Context & {
  permissionPresets: { set(session: Session, preset: string): void; current(session: Session): string };
  sandboxPolicy: { resolve(input: { session: Session }): { mode: string; workspaceRoot: string } };
};

function textMessage(request: GenerateOptions, index: number) {
  const block = request.messages.at(index)?.content[0];
  assert.equal(block?.type, 'text');
  return block.text;
}

function pendingAction(request: GenerateOptions) {
  return JSON.parse(textMessage(request, -1)) as {
    kind: string; mode: string; name: string; arguments: string;
  };
}

class ScriptedAutoTransport extends OfflineAdapter {
  denyTool: string | undefined;

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // The released Auto Review plugin builds and validates these requests. Only
    // the model's response is scripted; no policy listener or execution is stubbed.
    if (String(options.purpose) !== 'auto-review') {
      yield* super.stream(options);
      return;
    }
    options.signal?.throwIfAborted();
    this.requests.push(options);
    const deny = pendingAction(options).name === this.denyTool;
    const reply = JSON.stringify(deny
      ? { risk: 'medium', decision: 'deny', reason: autoDenialReason }
      : { risk: 'low', decision: 'allow' });
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: reply };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function installedFixture(t: TestContext, team: boolean, route: RouteCase, taskTools = false) {
  // Load the Host as one module graph, as for a linked plugin. Pulling just the
  // Auto Review plugin from this path would leave tools/AgentLoop on a separate graph.
  assert.ok(hostAnchor);
  const req = createRequire(join(hostAnchor, 'package.json'));
  assert.deepEqual(
    ['@deepseek-ai/dsh', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-experimental-auto-review']
      .map(name => req(`${name}/package.json`).version),
    [pinnedHost, pinnedHost, pinnedHost],
  );
  const host = (name: string) => req(`@deepseek-ai/${name}`);
  const ctx: InstalledContext = new (host('cordis').Context)();
  const transport = new ScriptedAutoTransport();
  const directory = await mkdtemp(join(tmpdir(), 'dsh-octopus-native-auto-'));
  const fibers: Fiber[] = [];
  let lead: AgentHandle | undefined;
  t.after(async () => {
    transport.releaseAll();
    try {
      if (lead) {
        await ctx.subagents.drainDescendants([lead.agent]);
        await lead.dispose();
      }
      for (const fiber of fibers.reverse()) await fiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      assert.ok(directory.startsWith(join(tmpdir(), 'dsh-octopus-native-auto-')));
      await rm(directory, { recursive: true, force: true });
    }
  });

  const mount = async (name: string, config?: object, namespace = false) => {
    const pkg = host(name);
    fibers.push(await ctx.plugin(namespace ? pkg : pkg.default, config));
  };
  await mount('dsh-session-store');
  await mount('dsh-session-projection');
  await mount('dsh-system-prompt');
  await mount('dsh-tools');
  await mount('dsh-tool-registry-native', undefined, true);
  await mount('dsh-llm');
  ctx.llm.registerAdapter([reviewer.provider, pooled.provider], transport);
  await mount('dsh-agent');
  await mount('dsh-fs-local', { cwd: directory });
  await mount('dsh-working-directory', { defaultDirectory: directory });
  await mount('dsh-session-persistence-jsonl', { root: join(directory, 'sessions'), compression: 'none' }, true);
  await mount('dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' });
  await mount('dsh-session-data-persisted');
  await mount('dsh-agent-loop', { agents: [] });
  await mount('dsh-subagent', { maxActiveSubagents: 4, maxDepth: 2 });
  await mount('dsh-subagent-spawn-in-process', { providerName: 'spawn' }, true);
  await mount('dsh-agent-team', { defaultEnabled: team });
  if (taskTools) {
    await mount('dsh-tool-agent-team', {}, true);
    await mount('dsh-tool-subagent-control', { interrupt: false }, true);
  }
  await mount('dsh-tool-subagent/model-selection-settings', {
    enabled: true, allowedModels: [fixed, pooled].map(({ provider, model }) => ({ provider, model })),
  });
  await mount('dsh-tool-subagent', { provider: 'spawn', modelSelection: true }, true);
  await mount('dsh-subprocess-local');
  await mount('dsh-sandbox-local');
  await mount('dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: directory });
  await mount('dsh-bash-sandbox');
  await mount('dsh-user-approval', { policy: 'ask' });
  await mount('dsh-permission-presets');
  await mount('dsh-experimental-auto-review', undefined, true);
  const routing: ParsedRoutingConfig = safeRouting();
  if (route.label === 'legacy reviewed profile') {
    routing.reviewed = { mode: 'required', reviewer, priority: 'balanced', useAutomaticPool: true };
    routing.candidatePool = [{ provider: pooled.provider, model: pooled.model, effort: pooled.reasoningEffort }];
    routing.builtins[route.category] = { binding: { mode: 'explicit', ...route.target } };
  } else if (route.label === 'smart fixed') {
    routing.smart = { mode: 'best-effort', reviewer };
    routing.builtins.quick = { binding: { mode: 'explicit', ...fixed } };
  } else {
    routing.scenarioRoutes = { 'debugging-qa': {
      primary: { channel: 'dsh', provider: pooled.provider, model: pooled.model }, effort: pooled.reasoningEffort,
    } };
  }
  fibers.push(await ctx.plugin({ ...router, apply: async (scoped: Context, config: Parameters<typeof router.apply>[1]) => {
    await new router.TeamRouter(scoped, config).start();
  } }, { routing, stateDir: join(directory, 'routes') }));

  const children: Agent[] = [];
  const errors: unknown[] = [];
  const ended = Promise.withResolvers<SubagentRunEndInfo>();
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin === 'subagent') children.push(agent);
    return undefined;
  });
  ctx.on('agent/error', ({ error }) => { errors.push(error); });
  ctx.on('subagent/end', info => { ended.resolve(info); });
  const { SessionId } = host('dsh-session');
  const { createUserMessage } = host('dsh-llm');
  lead = await ctx.agents.create({ sessionId: SessionId('native-auto-lead'), meta: { cwd: directory },
    agentOptions: { provider: reviewer.provider, model: 'strong' } });
  const root = lead.agent;
  assert.equal(ctx.agentTeams.isEnabled(root), team);
  assert.equal(alpha4Coverage(ctx).auditedRoot?.(root)?.kind, 'native');
  const targetName = team ? 'octopus_delegate' : 'subagent';
  const run = async (name: string, taskId?: string) => {
    const args = { category: route.category, workload: 'general', depth: 'routine',
      name, ...(taskId === undefined ? {prompt: childBrief, description: 'Verify fixture'} : {taskId}) };
    const since = root.session.seq;
    const requestStart = transport.requests.length;
    transport.callToolOnNextRequest(root.id, SMART_TOOL, args);
    root.followup(createUserMessage({ content: text('Delegate the fixture verification once.'), source: { kind: 'user' } }));
    await root.whenIdle();
    assert.deepEqual(errors, [], 'The native AgentLoop turn must not fail');
    const events = root.session.snapshotEvents(since);
    const calls = events.filter(event => event.type === 'tool/call');
    assert.deepEqual(calls.map(event => event.data.name), [SMART_TOOL], 'Only the real model call is a native root call');
    const callId = calls[0]!.data.callId;
    const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === callId);
    assert.ok(result?.type === 'tool/result', 'The AgentLoop must publish the wrapper result');
    const requests = transport.requests.slice(requestStart);
    assert.deepEqual(requests.filter(request => request.purpose === 'octopus-review'), []);
    return { args, callId, events, requests, message: result.data.message };
  };

  const assertChild = async (sandbox: string) => {
    assert.equal(children.length, 1, 'Exactly one real child should be created');
    const child = children[0]!;
    const completion = await ended.promise;
    assert.equal(completion.id, child.id);
    assert.equal(completion.parentSessionId, root.id);
    assert.equal(completion.provider, 'spawn');
    assert.equal(completion.local, true);
    assert.equal(completion.stopReason, 'completed');
    assert.deepEqual(transport.requests.filter(request => request.sessionId === child.id && request.purpose === undefined)
      .map(({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort })), [route.target]);
    const policy = ctx.sandboxPolicy.resolve({ session: child.session });
    assert.equal(policy.mode, sandbox);
    assert.equal(policy.workspaceRoot, directory);
    assert.equal(ctx.approval.overrideOf(child.session), 'never');
  };
  return { ctx, root, directory, children, transport, targetName, run, assertChild, ended: ended.promise };
}

type Run = Awaited<ReturnType<Awaited<ReturnType<typeof installedFixture>>['run']>>;
// The alpha.4 nested event vocabulary is supplied by the installed host, not a workspace dependency.
type NestedCall = { rootCallId: string; parentCallId: string; subCallId: string; name: string; arguments: unknown };
type NestedEvent = { type: 'tool/ptc-dispatch-start'; data: NestedCall }
  | { type: 'tool/ptc-dispatch'; data: NestedCall & { isError: boolean; error?: { code: string; reason?: string } } };

function assertNested(run: Run, route: RouteCase, targetName: string, isError: boolean) {
  const events: readonly (Run['events'][number] | NestedEvent)[] = run.events;
  const starts = events.filter(event => event.type === 'tool/ptc-dispatch-start');
  const settles = events.filter(event => event.type === 'tool/ptc-dispatch');
  assert.equal(starts.length, 1, 'The host review needs one logged nested call start');
  assert.equal(settles.length, 1, 'The nested call must settle exactly once');
  const { rootCallId, parentCallId, subCallId, name, arguments: args } = starts[0]!.data;
  const settle = settles[0]!.data;
  assert.deepEqual({ rootCallId, parentCallId, name }, { rootCallId: run.callId, parentCallId: run.callId, name: targetName });
  assert.notEqual(subCallId, run.callId);
  assert.deepEqual({ rootCallId: settle.rootCallId, parentCallId: settle.parentCallId, subCallId: settle.subCallId,
    name: settle.name, args: settle.arguments, isError: settle.isError }, { rootCallId, parentCallId, subCallId, name, args, isError });
  if (targetName === 'subagent') {
    const fields = args as Record<string, unknown>;
    assert.deepEqual({ provider: fields.provider, model: fields.model, reasoningEffort: fields.reasoning_effort }, route.target);
    assert.match(String(fields.prompt), /PRIVATE_DELEGATION_FIXTURE/);
  } else {
    const {workload, depth, ...fields} = run.args;
    assert.deepEqual(args, fields);
  }
  return settle;
}

function assertAutoReviews(run: Run, targetName: string, id: string, nestedArgs: unknown) {
  const auto = run.requests.filter(request => String(request.purpose) === 'auto-review');
  assert.deepEqual(auto.map(request => pendingAction(request).name), [SMART_TOOL, targetName]);
  for (const [index, request] of auto.entries()) {
    assert.equal(request.sessionId, id);
    assert.equal(request.model, 'strong');
    const pending = pendingAction(request);
    assert.equal(pending.kind, 'tool-call');
    assert.equal(pending.mode, index === 0 ? 'native' : 'ptc-inner');
    assert.deepEqual(JSON.parse(pending.arguments), index === 0 ? run.args : nestedArgs);
    const schema = request.messages.slice(1).map((_, i) => JSON.parse(textMessage(request, i + 1)))
      .find(entry => entry.kind === 'tool-schema' && entry.name === pending.name && entry.mode === pending.mode);
    assert.equal(typeof schema?.parameters?.properties?.prompt, 'object', `Auto Review must receive the real ${pending.name} schema`);
    if (pending.name === SMART_TOOL || pending.name === 'octopus_delegate') {
      assert.deepEqual([...schema.parameters.required].sort(), pending.name === SMART_TOOL ? ['category','depth','workload'] : ['category']);
    }
  }
}

// These are actual installed Host tool calls and journal transitions; the LLM
// decisions are scripted. Count children/reviews and inspect delivery IDs instead
// of treating an instruction mentioning reuse as proof that reuse works.
it('installed Team: blocked → ready → claimed → follow-up reaches the original session without a duplicate worker', hostOnly, async t => {
  const route = routeCases[1];
  const { ctx, root, run, transport, targetName, children, ended } = await installedFixture(t, true, route, true);
  const blocker = await ctx.agentTeams.createTask(root, { subject: 'Reproduce', description: 'Find the failing check' });
  const task = await ctx.agentTeams.createTask(root, { subject: 'Verify fix', description: 'Report remaining failures', blockedBy: [blocker.id] });
  const refused = await run('too-early', task.id);
  assert.equal(refused.message.isError, true);
  assert.match(JSON.stringify(refused.message.content), /not_started.*dependencies/);
  assert.equal(children.length, 0);
  assert.ok(!refused.events.some(event => String(event.type) === 'tool/ptc-dispatch-start'), 'Do not submit the nested dispatch');
  const claimed = await ctx.agentTeams.updateTask(root, { taskId: blocker.id, expectedRevision: blocker.revision, action: 'claim' });
  await ctx.agentTeams.updateTask(root, { taskId: blocker.id, expectedRevision: claimed.revision, action: 'complete' });
  const scriptedClaim = ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin === 'subagent') transport.callToolOnNextRequest(agent.id, 'team_task_update', {
      task_id: task.id, expected_revision: task.revision, action: 'claim',
    });
  });
  const started = await run('verifier', task.id);
  assert.notEqual(started.message.isError, true, JSON.stringify(started.message.content));
  const summary = started.message.content[0];
  assert.ok(summary?.type === 'text');
  const receipt = JSON.parse(summary.text);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.taskId, task.id);
  assert.equal(receipt.name, 'verifier');
  assert.ok(receipt.executionId);
  assert.ok(!('review' in receipt), 'Keep the full selection audit out of model-facing text');
  assertNested(started, route, targetName, false);
  const completed = await ended;
  scriptedClaim();
  assert.equal(completed.stopReason, 'completed');
  const board = ctx.agentTeams.getTask(root, task.id);
  assert.equal(board.ownerId, completed.id);
  assert.equal(board.status, 'in_progress', 'A normal worker exit does not accept the deliverable');
  const duplicate = await run('replacement', task.id);
  assert.equal(duplicate.message.isError, true);
  assert.equal(children.length, 1, 'A new name cannot bypass the existing owner');
  // Drive the public status and messaging tools via real AgentLoop turns, not
  // a direct call on a pre-picked Agent object. Cold resume may rehydrate it.
  const call = async (tool: string, args: Record<string, unknown>) => {
    const since = root.session.seq;
    transport.callToolOnNextRequest(root.id, tool, args);
    root.followup(createUserMessage({ content: text('Follow up on the same task.'), source: { kind: 'user' } }));
    await root.whenIdle();
    const events = root.session.snapshotEvents(since);
    const sent = events.find(event => event.type === 'tool/call' && event.data.name === tool);
    assert.ok(sent?.type === 'tool/call');
    const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === sent.data.callId);
    assert.ok(result?.type === 'tool/result' && !result.data.message.isError, JSON.stringify(result?.data));
    return result.data.message.content;
  };
  const [status] = await call('octopus_status', { taskId: task.id });
  assert.ok(status?.type === 'text');
  const report = JSON.parse(status.text);
  assert.deepEqual(report.task.currentOwner, { id: completed.id, name: 'verifier' });
  assert.equal(report.attempt.executionId, receipt.executionId);
  assert.equal(report.attempt.executor.id, completed.id);
  assert.doesNotMatch(status.text, /PRIVATE_DELEGATION_FIXTURE|"categories"/);
  const followUp = 'TEST_FOLLOWUP_174: Recheck the failing assertion.';
  // Use the handle in the status response, not the name supplied on the rejected call.
  const received = transport.holdNextRequest(req => req.sessionId === completed.id && JSON.stringify(req.messages).includes(followUp));
  try {
    const follow = call('send_message', { agent: report.task.currentOwner.name, message: followUp });
    await Promise.all([received.started, follow]);
  } finally { received.release(); }
  assert.equal(new Set(children.map(child => child.id)).size, 1);
  assert.equal(transport.requests.filter(req => req.purpose === 'octopus-review').length, 0);
});

it('refuses the installed environment registry even with the local machine selected', hostOnly, async t => {
  const { ctx, root, run, children } = await installedFixture(t, false, routeCases[0]);
  const req = createRequire(join(hostAnchor!, 'package.json'));
  await ctx.plugin(req('@deepseek-ai/dsh-environment').default);
  await ctx.plugin(req('@deepseek-ai/dsh-tool-environment'), {});
  assert.equal(ctx.workingDirectory.environment(root.session), undefined);
  assert.equal(alpha4Coverage(ctx).auditedRoot?.(root), undefined);
  const result = await run('local-wrapped');
  assert.equal(result.message.isError, true);
  assert.match(JSON.stringify(result.message.content), /not_started/);
  assert.equal(children.length, 0);
});

it('installed ordinary root: a Team task id is rejected before route review or child creation', hostOnly, async t => {
  const { run, children } = await installedFixture(t, false, routeCases[1]);
  const denied = await run('wrong-mode', 'task-1');
  assert.equal(denied.message.isError, true);
  assert.match(JSON.stringify(denied.message.content), /Team/);
  assert.deepEqual(children, []);
});

for (const route of [routeCases[1], routeCases[2]]) {
  it(`installed Team: ${route.label} refuses a brief revised during target model preflight`, hostOnly, async t => {
    const { ctx, root, run, transport, children } = await installedFixture(t, true, route);
    const task = await ctx.agentTeams.createTask(root, { subject: 'Verify sample', description: 'Original brief' });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const listModels = transport.listModels.bind(transport);
    t.mock.method(transport, 'listModels', async (provider: string) => {
      if (provider === route.target.provider) {
        entered.resolve();
        await release.promise;
      }
      return listModels(provider);
    });
    const pending = run('stale-brief', task.id);
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('Expected target model preflight'))]);
      await ctx.agentTeams.updateTask(root, { taskId: task.id, expectedRevision: task.revision, action: 'edit', description: 'Different deliverable' });
    } finally { release.resolve(); }
    const result = await pending;
    assert.equal(result.message.isError, true);
    assert.match(JSON.stringify(result.message.content), /team_task_changed/);
    assert.equal(children.length, 0, 'A revised task must be re-read before starting its child');
  });
}

for (const team of [false, true]) {
  const caller = team ? 'Team' : 'ordinary';
  for (const route of routeCases) {
    it(`installed native ${caller}: Auto Review allows and denies ${route.label} delegation`, hostOnly, async t => {
      const { ctx, root, children, transport, targetName, run, assertChild } = await installedFixture(t, team, route);
      ctx.permissionPresets.set(root.session, 'auto');
      assert.equal(ctx.permissionPresets.current(root.session), 'auto');
      // Assert allow first: on the unfixed router the actual nested Auto Review fails
      // even though our transport allows every valid pending action it receives.
      const newCard = async () => team ? (await ctx.agentTeams.createTask(root, {
        subject: 'Verify fixture', description: childBrief,
      })).id : undefined;
      const allowed = await run('allowed', await newCard());
      assert.notEqual(allowed.message.isError, true, JSON.stringify(allowed.message.content));
      const innerAllowed = assertNested(allowed, route, targetName, false);
      assertAutoReviews(allowed, targetName, root.id, innerAllowed.arguments);
      assert.deepEqual(allowed.events.filter(event => event.type === 'approval/asked'), []);
      await assertChild('danger-full-access'); // Actual Auto preset semantics on alpha.4.

      ctx.on('approval/request', async () => 'rejected');
      transport.denyTool = targetName;
      // Web's default `ask` uses the real approval service; headless `never` records the final Auto denial.
      for (const [policy, code] of [['ask', 'APPROVAL_REJECTED'], ['never', 'AUTO_REVIEW_DENIED']] as const) {
        ctx.approval.setPolicy(root, policy);
        assert.equal(ctx.permissionPresets.current(root.session), 'auto');
        const denied = await run(`denied-${policy}`, await newCard());
        assert.equal(denied.message.isError, true);
        assert.match(JSON.stringify(denied.message.content), /no child was started/i);
        const inner = assertNested(denied, route, targetName, true);
        assertAutoReviews(denied, targetName, root.id, inner.arguments);
        assert.equal(inner.error?.code, code);
        assert.equal(children.length, 1, 'A denied invocation must not add a child');
        const asked = denied.events.filter(event => event.type === 'approval/asked').map(event => event.data);
        const decided = denied.events.filter(event => event.type === 'approval/decided').map(event => event.data);
        if (policy === 'ask') {
          assert.deepEqual(asked.map(({ toolName, callId }) => ({ toolName, callId })), [{ toolName: targetName, callId: inner.subCallId }]);
          assert.deepEqual(decided, [{ id: asked[0]!.id, outcome: 'rejected' }]);
        } else {
          assert.deepEqual([...asked, ...decided], []);
          assert.equal(inner.error?.reason, autoDenialReason);
        }
      }
    });
  }
  for (const route of routeCases.slice(0, 2)) {
    it(`installed native ${caller}: workspace-write retains confinement for ${route.label} delegation`, hostOnly, async t => {
      const { ctx, root, directory, targetName, run, assertChild } = await installedFixture(t, team, route);
      assert.equal(ctx.permissionPresets.current(root.session), 'workspace-write');
      assert.equal(ctx.approval.overrideOf(root.session), 'ask');
      const policy = ctx.sandboxPolicy.resolve({ session: root.session });
      assert.equal(policy.mode, 'workspace-write');
      assert.equal(policy.workspaceRoot, directory);
      const result = await run('workspace-child');
      assert.notEqual(result.message.isError, true, JSON.stringify(result.message.content));
      assertNested(result, route, targetName, false);
      assert.deepEqual(result.requests.filter(request => String(request.purpose) === 'auto-review'), []);
      assert.deepEqual(result.events.filter(event => event.type === 'approval/asked'), []);
      await assertChild('workspace-write');
    });
  }
}
