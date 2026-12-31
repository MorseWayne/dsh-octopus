import { neon, notice, projectLimitFixture, spendingLimit } from './agy-project-limit-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { startLocalAgentCapabilityBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts';
import { runAgyDelegatedPrompt, type DelegatedRunnerHost } from '../src/adapter/engines/agy/runtime/delegated-runner.ts';
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool-helpers.ts';
import { LocalAgentTurnDriver } from '../src/adapter/dsh/local-agent-turn-driver.ts';
import { UnsupportedModelError } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { readStoredRunSnapshot } from '../src/adapter/dsh/local-agent-run-store.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentResumeRoute, localAgentRunsRoute, localAgentStreamRoute, workbenchRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { resolveActiveRegistry } from '../src/core/active-registry.ts';
import { readRouteDecision } from '../src/core/route-decision.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { AccountModelUnsupportedError, BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig,
  createOpenCodeGenericAcpConfig, type AgentCapabilityManifest, type LocalAgentStatus } from '../src/core/local-agents.ts';

function fixture(t: TestContext, mode: 'standard' | 'coordinator' = 'standard', withState = false) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-policy-'));
  const cwd = join(dir, 'project'), reference = join(dir, 'reference');
  mkdirSync(cwd);
  mkdirSync(reference);
  const owner = { id: 'owner', session: { id: 'owner', header: { cwd } } };
  const policy = { sessionId: owner.id, workspaceRoot: cwd, mode: 'workspace-write' };
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.writePolicy = 'workspace-write';
  local.customAcpAgents = [createOpenCodeGenericAcpConfig()];
  local.agents.opencode = { enabled: true };
  local.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled: false };
  const calls: LocalAgentExecutionRequest[] = [];
  const state = { mode, preset: 'custom', hostHome: undefined as string | undefined, available: true, signedIn: true, account: 'original', model: 'model', owner, probe: () => {} };
  const openCodeAcpManifest: AgentCapabilityManifest = {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    atlasProvider: 'generic-acp',
    multiAccount: false,
    quotaGranularity: 'none',
    routingParticipation: 'explicit',
    executionBoundary: 'confined',
    mcpBridgeScope: 'full',
    mcpBridgeVerification: 'http-handshake',
    supportsImageAttachments: true,
    supportsAdditionalReadRoots: true,
    supportsStrictReadOnly: true,
    supportsWorktreeConfinement: true,
    supportsNativeResume: true,
    supportsLiveSteer: false,
    supportsMcpBridge: ['http'],
  };
  const adapters = [...Object.values(BUILTIN_AGENT_MANIFESTS), openCodeAcpManifest].map((manifest): AgentAdapter => ({
    manifest, requiresExecutable: true,
    async probe(): Promise<LocalAgentStatus> {
      state.probe();
      const id = manifest.id;
      return { id, label: id, command: 'fixture', enabled: true, available: state.available, signedIn: state.signedIn,
        probedAt: Date.now(), models: [{ id: state.model, label: 'Fixture', efforts: [], imageInput: true }],
        ...(id === 'opencode' && { verifiedMcpBridge: 'http', version: '2.5.1',
          declared: { loadSession: true, resume: false, httpMcp: true, image: false, fork: false },
          models: [{ id: 'opencode/big-pickle', label: 'Fixture', efforts: [], imageInput: true }] }),
        ...(id === 'agy' && { accounts: [{ accountId: state.account, signedIn: state.signedIn }] }) };
    },
    async executeTurn(req) {
      calls.push(req);
      return { durationMs: 1, response: 'reply', threadId: req.resumeThreadId ?? 'thread' };
    },
  }));
  const discovery = new LocalAgentDiscovery({ adapterRegistry: new AgentAdapterRegistry(adapters) });
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  let registry: { get(name: string, owner: unknown): { execute(input: object, exec: object): Promise<{runId: string; replayed?: boolean; status?: string}> } };
  const ctx = {
    agents: { get: () => state.owner, list: () => [state.owner] },
    get: (name: string) => name === 'sandboxPolicy' ? { resolve: () => policy }
      : name === 'octopusProtectedRoots' ? () => ({ hostHome: state.hostHome })
      : name === 'permissionPresets' ? { current: () => state.preset }
      : name === 'approval' ? { overrideOf: () => state.preset === 'auto' ? 'ask' : 'never' } : undefined,
    tools: { include: (reg: typeof registry) => { registry = reg; } },
    effect() {}, logger: { warn() {} },
  };
  const tools = new LocalAgentTools(ctx as never, { config: () => routing, root: () => true, mode: () => state.mode },
    { discovery, tracker, ...(withState && { stateDir: join(dir, 'state') }) });
  tools.install();
  tools.stopMaintenanceTimers();
  tools.refresh(owner as never);
  let seq = 0;
  const delegate = (input: object, callId = 'call-' + ++seq) => registry.get('local_agent_delegate', owner).execute({
    prompt: 'read', description: 'test', category: 'scout', run_in_background: false, ...input,
  }, { agent: owner, signal: new AbortController().signal, callId });
  const wait = (id: string, turn: number) => t.waitFor(() => assert.ok(tracker.turnResult(id, turn)));
  t.after(() => {
    tracker.flushToDisk();
    rmSync(dir, { recursive: true, force: true });
  });
  return { tools, tracker, delegate, wait, local, routing, calls, state, cwd, reference, policy, dir };
}

test('DSH auto keeps child credentials masked on new and resumed Codex, AGY and ACP turns', async t => {
  const { delegate, state, policy, calls } = fixture(t);
  policy.mode = 'danger-full-access';
  state.preset = 'auto';
  for (const agent of ['codex', 'agy', 'opencode']) {
    const { runId } = await delegate({ agent });
    await delegate({ resume_run_id: runId });
    for (const call of calls.slice(-2)) {
      assert.equal(call.agent, agent);
      assert.equal(call.approvalPolicy, 'auto');
      assert.equal(call.codexAutoReview, agent === 'codex' ? true : undefined);
      assert.ok(!call.hostFullAccess);
      assert.equal(call.allowWrite, false);
    }
  }
  state.preset = 'danger-full-access';
  await delegate({ agent: 'codex' });
  assert.equal(calls.at(-1)?.hostFullAccess, true);
  assert.equal(calls.at(-1)?.codexAutoReview, undefined);
  assert.equal(calls.at(-1)?.allowWrite, false);
  state.preset = 'custom';
  await delegate({ agent: 'codex' });
  assert.equal(calls.at(-1)?.hostFullAccess, undefined);
});

test('Codex resolves native review per owning session on handoff, queued resume and preset changes', async t => {
  const { delegate, tools, state, policy, tracker, calls, wait } = fixture(t);
  const { runId } = await delegate({ agent: 'agy' });
  state.preset = 'auto';
  policy.mode = 'danger-full-access';
  const handoff = await tools.handoffRunFromUi(runId, { targetAgent: 'codex' });
  assert.ok(handoff.ok);
  await wait(handoff.runId, 1);
  assert.equal(calls.at(-1)?.codexAutoReview, true);
  state.preset = 'custom';
  policy.mode = 'workspace-write';
  await delegate({ resume_run_id: handoff.runId });
  assert.equal(calls.at(-1)?.codexAutoReview, undefined);
  assert.equal(calls.at(-1)?.approvalPolicy, 'auto');
  tracker.enqueuePrompt(handoff.runId, { prompt: 'check the fix' });
  tracker.setQueuePaused(handoff.runId, true);
  state.preset = 'auto';
  policy.mode = 'danger-full-access';
  assert.ok((await tools.queueActionFromUi(handoff.runId, { action: 'resume-queue' })).ok);
  await wait(handoff.runId, 3);
  assert.equal(calls.at(-1)?.codexAutoReview, true);
  assert.equal(calls.at(-1)?.hostFullAccess, undefined);
  assert.equal(calls.at(-1)?.allowWrite, false);
});

test('explicit worktree false stays read-only with workspace-write configured', async t => {
  const { delegate, calls, tools } = fixture(t);
  const request = { agent: 'codex', category: 'deep', worktree: false };
  const preview = await tools.previewRoute(request);
  assert.ok(preview.ok && preview.selection.writeBoundary === 'read-only');
  await delegate(request);
  assert.equal(calls[0]?.allowWrite, false);
  await assert.rejects(delegate({ ...request, constraints: { writeMode: 'workspace-write' } }), /Conflicting/);
  await delegate({ agent: 'codex', category: 'deep', constraints: { writeMode: 'workspace-write' } });
  assert.equal(calls[1]?.allowWrite, true);
});

test('preview and dispatch validate the same explicit project from a HOME session', async t => {
  const { tools, delegate, calls, policy, state, dir, cwd } = fixture(t);
  state.owner.session.header.cwd = dir;
  policy.workspaceRoot = dir;
  state.hostHome = dir;
  const request = { sessionId: state.owner.id, agent: 'codex', category: 'scout', cwd: 'project' };
  const preview = await tools.previewRoute(request);
  assert.ok(preview.ok);
  await delegate({ agent: 'codex', cwd: 'project' });
  assert.equal(calls[0]?.cwd, cwd);
  for (const target of ['project/../project', 'missing', '.']) {
    assert.equal((await tools.previewRoute({ ...request, cwd: target })).ok, false);
    await assert.rejects(delegate({ agent: 'codex', cwd: target }));
  }
  assert.equal(calls.length, 1);
});

test('scout and code-review need explicit writes, local permission and the current parent workspace', async t => {
  const { tools, delegate, calls, tracker, local, policy, reference } = fixture(t);
  for (const category of ['scout', 'code-review']) {
    const args = { category, agent: 'codex' };
    const preview = await tools.previewRoute(args);
    assert.ok(preview.ok && preview.selection.writeBoundary === 'read-only');
    await delegate({ ...args, worktree: false });
    assert.equal(calls.at(-1)?.allowWrite, false);
    await delegate({ ...args, constraints: { writeMode: 'workspace-write' } });
    assert.equal(calls.at(-1)?.allowWrite, true);
    assert.equal(calls.at(-1)?.inWorktree, false);
  }
  await assert.rejects(delegate({ agent: 'codex', cwd: reference, category: 'deep' }), /parent write policy/);
  policy.mode = 'read-only';
  await assert.rejects(delegate({ agent: 'codex', worktree: true }), /parent write policy/);
  assert.equal((await tools.previewRoute({ agent: 'codex', writeMode: 'workspace-write' })).ok, false);
  policy.mode = 'workspace-write';
  local.writePolicy = 'worktree';
  await assert.rejects(delegate({ constraints: { writeMode: 'workspace-write' } }), /workspace-write/);
  await assert.rejects(delegate({ worktree: true, constraints: { writeMode: 'read-only' } }), /Conflicting/);
  assert.equal(calls.length, 4);
  assert.equal(tracker.list().length, 4);
});

test('a writable subdirectory does not authorize creating a worktree for the enclosing repository', async t => {
  const { delegate, calls, dir, cwd } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-qb', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--allow-empty', '-qm', 'base');
  const branches = git('branch', '--list');
  await assert.rejects(delegate({ agent: 'codex', cwd, worktree: true }), /parent write policy/);
  assert.equal(git('branch', '--list'), branches);
  assert.equal(calls.length, 0);
});

test('approval cannot pick an executor, relax review or switch the original account and workspace', async t => {
  const { tools, tracker, delegate, local, calls, state, reference } = fixture(t);
  local.agyPermissionReview = true;
  for (const approvalPolicy of ['auto', 'review', 'file-only'] as const) {
    assert.equal((await tools.previewRoute({ approvalPolicy })).ok, false);
    assert.equal((await tools.startRunFromUi({ prompt: 'check', approvalPolicy })).ok, false);
    await assert.rejects(delegate({ approval_policy: approvalPolicy }), /AGY/);
  }
  await assert.rejects(delegate({ agent: 'agy', approval_policy: 'auto' }), /relax/);
  await assert.rejects(delegate({ agent: 'agy', approval_policy: 'review', approvalPolicy: 'file-only' }), /Conflicting/);
  const first = await delegate({ agent: 'agy', read_paths: [reference] });
  assert.equal(calls[0]?.approvalPolicy, 'review');
  assert.deepEqual(calls[0]?.additionalReadRoots, [reference]);
  const follow = { resume_run_id: first.runId };
  await assert.rejects(delegate({ ...follow, cwd: reference }), /original workspace/);
  await assert.rejects(delegate({ ...follow, agent: 'codex' }), /original agent/);
  await assert.rejects(delegate({ ...follow, account_id: 'other' }), /switch account/);
  state.account = 'new';
  await assert.rejects(delegate(follow), /original|account/i);
  state.account = 'original';
  await delegate({ ...follow, approval_policy: 'file-only' });
  assert.equal(calls[1]?.approvalPolicy, 'file-only');
  assert.equal(calls[1]?.additionalReadRoots, undefined);
  assert.equal(tracker.get(first.runId)?.readPaths, undefined);
  local.agyPermissionReview = false;
  await assert.rejects(delegate({ ...follow, approval_policy: 'review' }), /relax/);
  await delegate({ ...follow, read_paths: [reference] });
  assert.equal(calls[2]?.approvalPolicy, 'file-only');
  assert.deepEqual(calls[2]?.additionalReadRoots, [reference]);
  const route = localAgentResumeRoute(tools.routeActions());
  for (const fields of [{ approval_policy: 'file-only', approvalPolicy: 'auto' }, { accountId: 'original', account_id: 'new' }, { cwd: reference }]) {
    const response = await route.fetch(new Request('http://fixture/runs/resume', {
      method: 'POST', body: JSON.stringify({ ...fields, runId: first.runId, prompt: 'test' }),
    }));
    assert.equal(response.status, 400);
  }
  assert.equal(calls.length, 3);
  assert.equal(tracker.get(first.runId)?.turns, 3);
});

test('confined OpenCode honors host MCP whitelist and read-only opt-in rules like AGY', async t => {
  const { tools, routing, local, tracker, delegate, calls } = fixture(t);
  routing.scenarioRoutes = { scout: { primary: { channel: 'local', agent: 'opencode', model: 'opencode/big-pickle' } } };
  const bridge = local.hostCapabilities!;
  bridge.enabled = false;
  bridge.allowWhitelistInReadOnly = false;
  bridge.allowedTools = ['team_task_get'];
  const args = { category: 'scout', requiresMcpBridge: true };
  // With host capabilities disabled, a turn requiring the MCP bridge is rejected.
  assert.equal((await tools.previewRoute(args)).ok, false);
  bridge.enabled = true;
  bridge.allowWhitelistInReadOnly = true;
  const preview = await tools.previewRoute(args);
  assert.ok(preview.ok && preview.selection.agent === 'opencode');
  // Without host tools available in the mock ctx, starting a turn with requiresMcpBridge fails closed cleanly.
  const start = await tools.startRunFromUi({ ...args, prompt: 'query' });
  assert.equal(start.ok, false);
  assert.equal(tracker.list().length, 0);
  assert.equal(calls.length, 0);
});

test('a required bridge that cannot start leaves both new and resumed turns unadmitted', async t => {
  const { delegate, local, tracker, tools, calls } = fixture(t);
  local.hostCapabilities!.enabled = true;
  const constraints = { requiresMcpBridge: true };
  await assert.rejects(delegate({ agent: 'codex', constraints }), /bridge is unavailable/);
  assert.equal(tracker.list().length, 0);
  const { runId } = await delegate({ agent: 'codex' });
  const before = tracker.get(runId)!;
  assert.equal((await tools.resumeRunFromUi(runId, 'requires bridge', { constraints })).ok, false);
  assert.equal(tracker.get(runId)?.turns, before.turns);
  assert.deepEqual(tracker.get(runId)?.transcript, before.transcript);
  assert.equal(calls.length, 1);
});

test('queue admission rechecks policy, model, account and parent without losing image refs or starting twice', async t => {
  const { tools, local, tracker, delegate, wait, calls, policy, state, dir } = fixture(t);
  const { runId } = await delegate({ category: 'deep', agent: 'agy' });
  const item = tracker.enqueuePrompt(runId, { prompt: 'inspect screenshot', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
  tracker.setQueuePaused(runId, true);
  const replacement = await tools.queueActionFromUi(runId, { action: 'steer', itemId: item.id,
    images: [{ mimeType: 'image/png', dataBase64: 'ZGVm' }] });
  assert.ok(!replacement.ok && /replace images/.test(replacement.error));
  assert.deepEqual(tracker.get(runId)?.queuedPrompts, [item]);
  const resume = () => tools.queueActionFromUi(runId, { action: 'resume-queue' });
  const blocked = async () => {
    const result = await resume();
    assert.equal(result.ok, false, JSON.stringify(result));
    const snapshot = tracker.get(runId)!;
    assert.equal(snapshot.turns, 1);
    assert.equal(snapshot.queuePaused, true);
    assert.deepEqual(snapshot.queuedPrompts, [item]);
    assert.equal(tracker.resolveImages(runId, item.images!)[0]?.dataBase64, 'YWJj');
    assert.equal(calls.length, 1);
  };
  local.writePolicy = 'worktree';
  await blocked();
  local.writePolicy = 'workspace-write';
  policy.mode = 'read-only';
  await blocked();
  policy.mode = 'workspace-write';
  state.available = false;
  await blocked();
  state.available = true;
  state.signedIn = false;
  await blocked();
  state.signedIn = true;
  state.model = 'other';
  await blocked();
  state.model = 'model';
  state.account = 'other';
  await blocked();
  state.account = 'original';
  local.agents.agy.enabled = false;
  await blocked();
  local.agents.agy.enabled = true;
  state.probe = () => { policy.mode = 'read-only'; };
  await blocked();
  policy.mode = 'workspace-write';
  state.probe = () => {};
  tracker.flushToDisk();
  assert.deepEqual(new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') }).get(runId)?.queuedPrompts, [item]);
  const retries = await Promise.all([resume(), resume()]);
  assert.equal(retries.filter(r => r.ok && r.turn === 2).length, 1);
  await wait(runId, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.images?.[0]?.dataBase64, 'YWJj');
  assert.equal(calls[1]?.accountId, 'original');
  assert.equal(calls[1]?.resumeThreadId, 'thread');
  assert.equal(tracker.get(runId)?.queuedPrompts, undefined);
});

test('handoff drops direct writes and external read paths, and looser policy cannot promote a read-only follow-up', async t => {
  const { tools, tracker, delegate, local, calls, wait, reference, cwd } = fixture(t);
  await assert.rejects(delegate({ agent: 'codex', category: 'deep', read_paths: [reference] }), /additional read paths/);
  const { runId } = await delegate({ agent: 'agy', category: 'deep', read_paths: [reference] });
  assert.equal(calls[0]?.allowWrite, true);
  assert.deepEqual(calls[0]?.additionalReadRoots, [reference]);
  const handoff = await tools.handoffRunFromUi(runId, { targetAgent: 'codex' });
  assert.ok(handoff.ok);
  await wait(handoff.runId, 1);
  assert.equal(calls[1]?.allowWrite, false);
  assert.equal(calls[1]?.additionalReadRoots, undefined);
  assert.equal(calls[1]?.cwd, cwd);
  assert.equal(tracker.get(handoff.runId)?.readPaths, undefined);
  assert.equal(tracker.get(handoff.runId)?.sessionId, 'owner');
  assert.deepEqual(tracker.get(runId)?.readPaths, [reference]);
  local.writePolicy = 'read-only';
  const read = await delegate({ category: 'deep', agent: 'codex' });
  local.writePolicy = 'workspace-write';
  assert.ok((await tools.resumeRunFromUi(read.runId, 'continue')).ok);
  await wait(read.runId, 2);
  assert.equal(calls.at(-1)?.allowWrite, false);
});

test('direct dispatch and preview check the actual payload before choosing a configured executor', async t => {
  const { tools, routing, delegate, calls, tracker, reference, wait } = fixture(t);
  const primary = { channel: 'local', agent: 'codex', model: 'model' } as const;
  const fallback = { ...primary, agent: 'agy', model: 'model' };
  routing.scenarioRoutes = { scout: { primary, fallback } };
  const request = { category: 'scout' };
  const preview = await tools.previewRoute({ ...request, requiresAdditionalReadRoots: true });
  assert.ok(preview.ok && preview.selection.agent === 'agy');
  const explicit = await tools.previewRoute({ ...request, agent: 'codex', requiresAdditionalReadRoots: true });
  assert.ok(!explicit.ok && /additional read paths/.test(explicit.error));
  await assert.rejects(delegate({ agent: 'codex', read_paths: [reference] }), /additional read paths/);
  await assert.rejects(delegate({ read_paths: [join(reference, 'secret-filename')] }),
    err => err instanceof Error && /does not exist/.test(err.message) && !err.message.includes('secret-filename'));
  assert.equal(tracker.list().length, 0);
  await delegate({ read_paths: [reference] });
  assert.equal(calls[0]?.agent, 'agy');
  assert.deepEqual(calls[0]?.additionalReadRoots, [reference]);
  assert.equal(calls[0]?.allowWrite, false);

  // Register a text-only custom endpoint to verify inline image attachment fallback.
  tools.adapterRegistry.register({
    manifest: { ...BUILTIN_AGENT_MANIFESTS.agy, id: 'text-primary', label: 'Text Primary', multiAccount: false,
      supportsImageAttachments: false, supportsAdditionalReadRoots: false },
    async probe() {
      return { id: 'text-primary', label: 'Text Primary', enabled: true, available: true, probedAt: 1,
        models: [{ id: 'model', label: 'Model', efforts: [], imageInput: true }] };
    },
    async executeTurn(req) {
      calls.push(req);
      return { durationMs: 1, response: 'reply', threadId: req.resumeThreadId ?? 'thread' };
    },
  });
  const textPrimary = { channel: 'local', agent: 'text-primary', model: 'model' } as const;
  routing.scenarioRoutes.scout = { primary: textPrimary, fallback: { ...primary, agent: 'codex', model: 'model' } };
  await delegate({ constraints: { requiresImage: true }, image_paths: [], read_paths: [] });
  assert.equal(calls[1]?.agent, 'text-primary');
  const images = [{ mimeType: 'image/png', dataBase64: 'YWJj' }];
  const refused = await tools.startRunFromUi({ ...request, agent: 'text-primary', prompt: 'Inspect', images });
  assert.ok(!refused.ok && /image attachments/.test(refused.error));
  const accepted = await tools.startRunFromUi({ ...request, prompt: 'Inspect', images });
  assert.ok(accepted.ok);
  await wait(accepted.runId, 1);
  assert.equal(calls[2]?.agent, 'codex');
  assert.ok(calls[2]?.images?.[0]?.localPath);
  assert.equal(calls[2]?.images?.[0]?.dataBase64, undefined);
  assert.equal(calls.length, 3);
});

test('only parent-backed AGY registrations inherit the child confinement prerequisite', async t => {
  const { tools, delegate, calls, routing } = fixture(t);
  const adapter = tools.adapterRegistry.get('agy');
  const manifest = { ...adapter.manifest, supportsStrictReadOnly: false, supportsWorktreeConfinement: false };
  Object.defineProperty(adapter, 'manifest', { value: manifest });
  const args = { agent: 'agy', category: 'scout' };
  await delegate(args);
  assert.equal(calls[0]?.agent, 'agy');
  Object.defineProperty(adapter, 'requiresParent', { value: true });
  const refused = await tools.previewRoute(args);
  assert.ok(!refused.ok && /confined child/.test(refused.error));
  await assert.rejects(delegate(args), /confined child/);
  routing.scenarioRoutes = { scout: { primary: {channel:'local',agent:'agy',model:'model'},
    fallback:{channel:'local',agent:'codex',model:'model'} } };
  await delegate({});
  assert.deepEqual(calls.map(req => req.agent), ['agy','codex']);
});

test('cold recovery cannot attach history to a newly selected account or implicit model', async t => {
  const { tools, tracker, calls, cwd, state } = fixture(t);
  for (const meta of [{ agent: 'codex' }, { agent: 'agy', model: 'model' }, { agent: 'codex', model: 'obsolete' }]) {
    const id = tracker.start({ ...meta, cwd, sessionId: 'owner', category: 'scout', readOnly: true, background: true,
      prompt: 'private history', description: 'interrupted' });
    tracker.finish(id, { phase: 'failed' });
    assert.equal((await tools.resumeRunFromUi(id, 'again')).ok, false);
    assert.equal(tracker.get(id)?.turns, 1);
  }
  const id = tracker.start({ agent: 'codex', model: state.model, cwd, sessionId: 'owner', category: 'scout',
    readOnly: true, background: true, prompt: 'private history', description: 'interrupted' });
  tracker.finish(id, { phase: 'failed' });
  state.probe = () => { state.owner = { ...state.owner }; };
  assert.equal((await tools.resumeRunFromUi(id, 'again')).ok, false);
  assert.equal(calls.length, 0);
});

test('replacing the project at the same path blocks resume and handoff', async t => {
  const { tools, delegate, cwd, calls, tracker } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  renameSync(cwd, cwd + '-original');
  mkdirSync(cwd);
  assert.equal((await tools.resumeRunFromUi(runId, 'continue')).ok, false);
  assert.equal((await tools.handoffRunFromUi(runId, { targetAgent: 'agy' })).ok, false);
  assert.equal(tracker.get(runId)?.turns, 1);
  assert.equal(calls.length, 1);
});

test('start, resume and handoff publish each tool event after its activity, metadata and transcript', async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const activity = t.mock.method(LocalAgentTurnDriver.prototype, 'noteActivity');
  const published: string[] = [];
  const append = tracker.appendEvent.bind(tracker);
  t.mock.method(tracker, 'appendEvent', (...args: Parameters<typeof append>) => {
    const [id, kind, summary] = args;
    if (kind === 'tool') {
      const snapshot = tracker.get(id);
      assert.deepEqual(activity.mock.calls.at(-1)?.arguments, [id, { kind, summary, toolStatus: 'running' }]);
      assert.equal(snapshot?.threadId, snapshot?.agent + '-thread');
      assert.deepEqual(snapshot?.usage, { tokens: published.length + 1 });
      assert.equal(snapshot?.transcript?.at(-1)?.id, summary);
      if (snapshot?.turns === 2) assert.equal(tracker.handoffCorrection(id), 'follow-up');
      published.push(id);
    }
    append(...args);
  });
  for (const agent of ['codex', 'agy']) {
    tools.adapterRegistry.get(agent).executeTurn = async req => {
      const summary = agent + '-' + req.turnIndex;
      const threadId = agent + '-thread';
      req.onPromptSending?.();
      req.onEvent?.({ kind: 'tool', summary, detail: 'reading', threadId, usage: { tokens: published.length + 1 },
        transcript: { id: summary, kind: 'tool', title: summary, toolName: 'read', startedAt: 1, updatedAt: 2, status: 'running' } });
      return { threadId, response: 'ok', durationMs: 1 };
    };
  }
  const { runId } = await delegate({ agent: 'codex' });
  await delegate({ resume_run_id: runId, prompt: 'follow-up' });
  const next = await tools.handoffRunFromUi(runId, { targetAgent: 'agy' });
  assert.ok(next.ok);
  await wait(next.runId, 1);
  assert.deepEqual(published, [runId, runId, next.runId]);
  const events = (id: string) => tracker.get(id)?.events.filter(e => e.kind === 'tool').map(e => [e.summary, e.detail]);
  assert.deepEqual(events(runId), [['codex-1', 'reading'], ['codex-2', 'reading']]);
  assert.deepEqual(events(next.runId), [['agy-1', 'reading']]);
});

test('late callbacks from account retry, prior turn and cancellation cannot replace live control or write events', async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const adapter = tools.adapterRegistry.get('agy');
  const probe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => ({ ...await probe(...args), accounts: [
    { accountId: 'first', signedIn: true }, { accountId: 'second', signedIn: true },
  ] });
  const stale = t.mock.fn(async () => true);
  const steer = t.mock.fn(async () => true);
  const attempts: LocalAgentExecutionRequest[] = [];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  adapter.executeTurn = async req => {
    attempts.push(req);
    if (req.accountId === 'first')
      throw new UnsupportedModelError('first', req.cliModel, 'rejected', 'account-specific model selection');
    req.onEvent?.({ kind: 'meta', summary: 'ready', threadId: 'thread', agyCliVersion: '1.2.3' });
    req.onLiveControl?.({ steer, interrupt: async () => {} });
    await gates[req.turnIndex! - 1]!.promise;
    return { threadId: 'thread', response: 'ok', durationMs: 1 };
  };
  const replay = (req: LocalAgentExecutionRequest) => {
    req.onEvent?.({ kind: 'meta', summary: 'stale', promptAccepted: true, threadId: 'wrong' });
    req.onEvent?.({ kind: 'tool', summary: 'stale', threadId: 'wrong', agyTerminalRequested: true });
    req.onLiveControl?.(undefined);
    req.onLiveControl?.({ steer: stale, interrupt: async () => {} });
  };
  const { runId } = await delegate({ agent: 'agy', run_in_background: true });
  for (const [i, gate] of gates.entries()) {
    const turn = i + 1;
    try {
      if (i) assert.ok((await tools.resumeRunFromUi(runId, 'continue')).ok);
      await t.waitFor(() => assert.equal(attempts.length, turn + 1));
      replay(attempts[i]!);
      const result = await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'clarify' });
      assert.ok(result.ok && result.turn === turn);
      assert.equal(steer.mock.callCount(), turn);
      assert.equal(stale.mock.callCount(), 0);
      if (i) {
        assert.equal(tracker.cancel(runId), 'requested');
        replay(attempts.at(-1)!);
      }
    } finally { gate.resolve(); }
    await wait(runId, turn);
    const run = tracker.get(runId);
    assert.equal(run?.phase, i ? 'killed' : 'completed');
    assert.equal(run?.threadId, 'thread');
    assert.equal(run?.events.some(e => e.summary === 'stale'), false);
    assert.deepEqual(run?.evidence?.agyReadOnlyProbe, { observedTerminalRequest: false, cliVersion: '1.2.3' });
  }
});

test('tightening policy while a turn runs blocks live steer and pauses automatic drain until one retry', async t => {
  const { tools, local, delegate, calls, tracker, wait } = fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const steer = t.mock.fn(async () => true);
  const original = tools.adapterRegistry.get('codex').executeTurn;
  t.mock.method(tools.adapterRegistry.get('codex'), 'executeTurn', async (req: LocalAgentExecutionRequest) => {
    req.onEvent?.({ kind: 'meta', summary: 'ready', threadId: 'thread' });
    req.onLiveControl?.({ steer, interrupt: async () => {} });
    entered.resolve();
    await release.promise;
    req.onLiveControl?.(undefined);
    return original(req);
  }, { times: 1 });
  const { runId } = await delegate({ agent: 'codex', category: 'deep', run_in_background: true });
  await entered.promise;
  try {
    const live = await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'clarification' });
    assert.ok(live.ok && live.steered && live.turn === 1);
    assert.ok((await tools.queueActionFromUi(runId, { action: 'enqueue', prompt: 'next' })).ok);
    local.writePolicy = 'read-only';
    const itemId = tracker.get(runId)!.queuedPrompts![0]!.id;
    assert.equal((await tools.queueActionFromUi(runId, { action: 'steer', itemId })).ok, false);
    assert.equal(steer.mock.callCount(), 1);
  } finally { release.resolve(); }
  await t.waitFor(() => assert.equal(tracker.get(runId)?.queuePaused, true));
  assert.equal(tracker.get(runId)?.turns, 1);
  assert.equal(tracker.get(runId)?.queuedPrompts?.[0]?.prompt, 'next');
  local.writePolicy = 'workspace-write';
  assert.ok((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok);
  await wait(runId, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.prompt, 'next');
});

test('a shared handoff needs a confined, authorized target and restores ownership if launch fails', async t => {
  const { tools, tracker, wait, state, policy, dir, cwd, reference, calls } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git('init', '-qb', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--allow-empty', '-qm', 'base');
  const wt = await createLocalAgentWorktree(cwd, 'original', join(dir, 'worktrees'));
  const id = tracker.start({ cwd: wt.path, worktree: wt, sessionId: 'owner', agent: 'codex',
    readOnly: false, readPaths: [reference], model: 'model', category: 'deep', description: 'source', background: true });
  tracker.finish(id, { phase: 'completed', response: 'ready', threadId: 'source-thread' });
  tools.adapterRegistry.register({
    manifest: { ...BUILTIN_AGENT_MANIFESTS.agy, id: 'readonly-ext', label: 'RO Ext', multiAccount: false,
      executionBoundary: 'read-only', supportsWorktreeConfinement: false },
    async probe() {
      return { id: 'readonly-ext', label: 'RO Ext', enabled: true, available: true, probedAt: 1,
        models: [{ id: 'model', label: 'Model', efforts: [] }] };
    },
    async executeTurn() { return { response: 'ok', durationMs: 1 }; },
  });
  const handoff = (targetAgent = 'agy') => tools.handoffRunFromUi(id, { targetAgent, shareWorktree: true });
  assert.equal((await handoff('readonly-ext')).ok, false);
  state.available = false;
  assert.equal((await handoff()).ok, false);
  state.available = true;
  state.probe = () => { policy.mode = 'read-only'; };
  assert.equal((await handoff()).ok, false);
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.equal(tracker.list().length, 1);
  assert.equal(calls.length, 0);
  state.probe = () => {};
  policy.mode = 'workspace-write';
  const rejected = t.mock.method(tools.adapterRegistry.get('agy'), 'executeTurn', async () => { throw Error('startup refused'); });
  const failed = await handoff();
  assert.ok(failed.ok);
  await wait(failed.runId, 1);
  assert.equal(rejected.mock.callCount(), 1);
  rejected.mock.restore();
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.equal(restored.get(id)?.worktree?.status, 'active');
  assert.equal(restored.get(id)?.threadId, 'source-thread');
  assert.equal(restored.get(failed.runId)?.canResume, false);
  const accepted = await handoff();
  assert.ok(accepted.ok);
  await wait(accepted.runId, 1);
  assert.equal(calls[0]?.cwd, wt.path);
  assert.equal(calls[0]?.allowWrite, true);
  assert.equal(calls[0]?.additionalReadRoots, undefined);
  assert.equal(tracker.get(id)?.worktree?.handedOffToRunId, accepted.runId);
  assert.deepEqual(tracker.list().filter(s => s.worktree?.status === 'active').map(s => s.runId), [accepted.runId]);
});

test('a third-party adapter can reject a fresh account before submission, never replay a possibly started turn', async t => {
  const { tools, delegate, tracker, routing, calls } = fixture(t);
  const agent = 'test-engine', model = 'synthetic';
  let failure = 'before';
  tools.adapterRegistry.register({
    manifest: { ...BUILTIN_AGENT_MANIFESTS.codex, id: agent, multiAccount: true, supportsMcpBridge: [] },
    async probe() {
      return { id: agent, label: agent, enabled: true, available: true, probedAt: 1,
        models: [{ id: model, label: model, efforts: ['low', 'high'] }],
        accounts: ['A', 'B', 'C'].map(accountId => ({ accountId, signedIn: true, preferred: accountId === 'A',
          modelEfforts: { [model]: [accountId === 'A' ? 'low' : 'high'] } })) };
    },
    async executeTurn(req) {
      calls.push(req);
      if (req.accountId === 'C' && !req.resumeThreadId) return { response: 'ok', durationMs: 1, threadId: 'bound' };
      if (failure === 'changed') routing.scenarioRoutes = {};
      if (failure === 'accepted') req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true });
      if (failure === 'activity') req.onEvent?.({ kind: 'tool', summary: 'already running' });
      if (failure === 'ordinary') throw Object.assign(new Error('unsupported'), { beforePrompt: true, accountId: 'B', model });
      throw new AccountModelUnsupportedError(failure === 'account' ? 'other' : req.accountId!,
        failure === 'model' ? 'other' : req.cliModel, 'unsupported', failure !== 'late');
    },
  });
  routing.scenarioRoutes = { scout: { primary: { channel: 'local', agent, model }, effort: 'high' } };
  const preview = await tools.previewRoute({ agent, category: 'scout' });
  assert.ok(preview.ok && preview.selection.accountId === 'B' && preview.selection.effort === 'high');
  const { runId } = await delegate({ model });
  assert.deepEqual(calls.splice(0).map(r => [r.accountId, r.cliEffort]), [['B', 'high'], ['C', 'high']]);
  assert.equal(tracker.get(runId)?.evidence?.accountId, 'C');
  assert.match(tracker.get(runId)!.routeSummary!, /account C/);
  const decision = tracker.get(runId)!.routeDecision!;
  assert.equal(decision.source, 'standard');
  assert.equal(decision.chosen.effort, 'high');
  assert.equal(decision.excluded[0]?.reason, 'account-unsupported');
  assert.notEqual(decision.chosen.accountRef, decision.excluded[0]?.accountRef);
  assert.doesNotMatch(JSON.stringify(decision), /"B"|"C"/);
  await assert.rejects(delegate({ resume_run_id: runId }), /unsupported/);
  assert.deepEqual(calls.splice(0).map(r => r.accountId), ['C']);
  await assert.rejects(delegate({ model, account_id: 'B' }), /unsupported/);
  assert.deepEqual(calls.splice(0).map(r => r.accountId), ['B']);
  for (failure of ['ordinary', 'account', 'model', 'late', 'accepted', 'activity']) {
    await assert.rejects(delegate({ model }), /unsupported/);
    assert.deepEqual(calls.splice(0).map(r => r.accountId), ['B'], failure);
  }
  failure = 'changed';
  await assert.rejects(delegate({ model }), /policy changed/);
  assert.deepEqual(calls.splice(0).map(r => r.accountId), ['B']);
});

test('a vision extension can receive inline images on new and bound turns without acquiring a read-only bridge or read roots', async t => {
  const { tools, local, wait, calls, reference } = fixture(t);
  const agent = 'vision-fixture';
  tools.adapterRegistry.register({
    manifest: { ...BUILTIN_AGENT_MANIFESTS.agy, id: agent, label: agent, multiAccount: false,
      supportsImageAttachments: true, supportsAdditionalReadRoots: true, mcpBridgeScope: 'read-only' },
    async probe() {
      return { id: agent, label: agent, enabled: true, available: true, probedAt: 1,
        models: [{ id: 'vision', label: 'vision', efforts: [], imageInput: true }] };
    },
    async executeTurn(req) {
      calls.push(req);
      return { response: 'ok', durationMs: 1, threadId: 'bound' };
    },
  });
  local.hostCapabilities!.enabled = true;
  const images = [{ mimeType: 'image/png', dataBase64: 'YWJj' }];
  const start = { agent, category: 'scout', prompt: '', images };
  const selected = await tools.previewRoute({ agent, category: 'scout', requiresImageAttachment: true });
  assert.ok(selected.ok);
  const result = await tools.startRunFromUi(start);
  assert.ok(result.ok, JSON.stringify(result));
  await wait(result.runId, 1);
  assert.ok((await tools.resumeRunFromUi(result.runId, '', { images })).ok);
  await wait(result.runId, 2);
  assert.equal(calls[1]?.resumeThreadId, 'bound');
  for (const req of calls) {
    assert.equal(req.images?.[0]?.dataBase64, 'YWJj');
    assert.equal(req.capabilityBridge, undefined);
    assert.equal(req.additionalReadRoots, undefined);
  }
  const roots = await tools.startRunFromUi({ ...start, readPaths: [reference] });
  assert.ok(!roots.ok && /additional read paths/.test(roots.error) && !/image attachments/.test(roots.error));
  const bridge = await tools.startRunFromUi({ ...start, requiresMcpBridge: true });
  assert.ok(!bridge.ok && /compatible host tool bridge/.test(bridge.error));
  tools.adapterRegistry.register({
    manifest: { ...BUILTIN_AGENT_MANIFESTS.agy, id: 'text-only-ext', label: 'Text Ext', multiAccount: false,
      supportsImageAttachments: false, supportsAdditionalReadRoots: false },
    async probe() {
      return { id: 'text-only-ext', label: 'Text Ext', enabled: true, available: true, probedAt: 1,
        models: [{ id: 'text', label: 'text', efforts: [] }] };
    },
    async executeTurn() { return { response: 'ok', durationMs: 1 }; },
  });
  const textOnly = await tools.startRunFromUi({ ...start, agent: 'text-only-ext' });
  assert.ok(!textOnly.ok && /image attachments/.test(textOnly.error));
  assert.equal(calls.length, 2);
});

test('coordinator uses only the saved chain and preserves its private decision through resume, reload and run projections', async t => {
  const { tracker, state, routing, delegate, calls, dir } = fixture(t, 'coordinator');
  state.account = 'private-account';
  const primary = { channel: 'local', agent: 'codex', model: 'absent' } as const;
  const fallback = { ...primary, agent: 'agy', model: 'model', accountId: state.account };
  routing.scenarioRoutes = { 'scout-quick': { primary, fallback }, '*': { effort: 'auto' } };
  const digest = resolveActiveRegistry(routing).configDigest;
  const { runId } = await delegate({ prompt: 'private-prompt user requests codex',
    constraints: { requiresResume: true, writeMode: 'read-only' } });
  assert.deepEqual(calls.map(r => [r.agent, r.accountId]), [['agy', state.account]]);
  const decision = tracker.get(runId)!.routeDecision!;
  assert.deepEqual(decision, {
    version: 1, source: 'coordinator', selectionMode: 'scenario-fallback', requested: [], configDigest: digest,
    category: 'scout', workload: 'repository-code', depth: 'routine', difficulty: 'light', constraints: ['requiresResume'],
    writeBoundary: 'read-only', scenario: { primary: { agent: 'codex', model: 'absent' },
      fallback: { agent: 'agy', model: 'model', accountRef: 1 }, effort: 'auto' },
    chosen: { agent: 'agy', model: 'model', accountRef: 1, accountPinned: true },
    excluded: [{ agent: 'codex', model: 'absent', reason: 'model-mismatch' }], excludedOmitted: 0,
  });
  assert.doesNotMatch(JSON.stringify(decision), /private-|detail|command|cwd|label/);
  assert.equal(readRouteDecision({ ...decision, version: 2 }), undefined);
  assert.deepEqual(readRouteDecision({ ...decision, prompt: 'private', chosen: { ...decision.chosen, accountId: 'x' } }), decision);
  tracker.list()[0]!.routeDecision!.scenario.primary!.model = 'tampered';
  routing.scenarioRoutes = { scout: { primary: { ...primary, model: 'model' } } };
  await assert.rejects(delegate({ resume_run_id: runId, agent: 'codex' }), /Resume must use the original agent and account/);
  await delegate({ resume_run_id: runId });
  assert.deepEqual([calls[1]?.agent, calls[1]?.accountId, calls[1]?.resumeThreadId], ['agy', state.account, 'thread']);
  assert.deepEqual(tracker.get(runId)?.routeDecision, decision);
  assert.match(tracker.get(runId)!.routeSummary!, /^scenario-fallback/);
  const next = await delegate({});
  assert.equal(tracker.get(next.runId)?.routeDecision?.selectionMode, 'scenario-primary');
  assert.notEqual(tracker.get(next.runId)?.routeDecision?.configDigest, digest);
  const legacy = tracker.start({ sessionId: 'owner', background: true, category: 'scout', description: 'legacy',
    readOnly: true, routeSummary: 'scenario-primary: stale' });
  tracker.finish(legacy, { phase: 'failed' });
  tracker.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.equal(restored.get(legacy)?.routeDecision, undefined);
  const route = localAgentRunsRoute(restored);
  const url = 'http://fixture/api/octopus/runs';
  const list = await (await route.fetch(new Request(url))).json();
  const detail = await (await route.fetch(new Request(url + '?runId=' + runId))).json();
  assert.deepEqual(list.runs.find((run: { runId: string }) => run.runId === runId).routeDecision, decision);
  assert.deepEqual(detail.run.routeDecision, decision);
  const stop = new AbortController();
  const stream = await localAgentStreamRoute(restored).fetch(new Request(url + '/stream?runId=' + runId + '&delta=1', { signal: stop.signal }));
  try {
    const reader = stream.body!.getReader();
    const frame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1]!);
    assert.deepEqual((await frame()).run.routeDecision, decision);
    restored.updateMeta(runId, { background: false });
    assert.deepEqual((await frame()).base.routeDecision, decision);
  } finally { stop.abort(); }
});

test('workbench pins are one-shot in a coordinator session and handoff creates its own decision', async t => {
  const { tools, tracker, routing, state, calls, delegate, wait } = fixture(t, 'coordinator');
  const primary = { channel: 'local', agent: 'codex', model: 'model' } as const;
  routing.scenarioRoutes = { scout: { primary } };
  const route = workbenchRoute('start', tools.routeActions());
  assert.equal(route.auth, 'required');
  const post = (extra: object) => route.fetch(new Request('http://fixture/api/octopus/runs/start', {
    method: 'POST', body: JSON.stringify({ sessionId: 'owner', category: 'scout', prompt: 'read', ...extra }),
  }));
  assert.equal((await post({ source: 'workbench', userSpecified: true })).status, 400);
  assert.equal((await post({ agent: 'agy', accountId: 'unknown' })).status, 409);
  assert.equal(calls.length, 0);
  const manual = await (await post({ agent: 'agy', model: state.model, account_id: state.account })).json();
  assert.ok(manual.ok);
  await wait(manual.runId, 1);
  const decision = tracker.get(manual.runId)!.routeDecision!;
  assert.equal(decision.source, 'workbench');
  assert.deepEqual(decision.requested, ['agent', 'model', 'accountId']);
  assert.equal(decision.selectionMode, 'requested-once');
  assert.equal(decision.scenario.primary?.agent, 'codex');
  assert.equal(decision.chosen.agent, 'agy');
  assert.equal(decision.chosen.accountPinned, true);
  assert.match(tracker.get(manual.runId)!.routeSummary!, /^requested-once/);
  await delegate({ resume_run_id: manual.runId });
  assert.deepEqual(tracker.get(manual.runId)?.routeDecision, decision);
  const fresh = await delegate({});
  assert.equal(tracker.get(fresh.runId)?.routeDecision?.chosen.agent, 'codex');
  const handed = await tools.handoffRunFromUi(manual.runId, { targetAgent: 'codex' });
  assert.ok(handed.ok);
  await wait(handed.runId, 1);
  const handoff = tracker.get(handed.runId)!.routeDecision!;
  assert.equal(handoff.source, 'handoff');
  assert.equal(handoff.selectionMode, 'requested-once');
  assert.deepEqual(handoff.requested, ['agent']);
  assert.equal(handoff.chosen.agent, 'codex');
  assert.deepEqual(tracker.get(manual.runId)?.routeDecision, decision);
  assert.deepEqual(calls.map(r => r.agent), ['agy', 'agy', 'codex', 'codex']);
  const auto = await (await post({})).json();
  assert.ok(auto.ok);
  await wait(auto.runId, 1);
  assert.equal(tracker.get(auto.runId)?.routeDecision?.source, 'workbench');
  assert.equal(tracker.get(auto.runId)?.routeDecision?.selectionMode, 'scenario-primary');
});

test('coordinator refuses an exhausted chain and never redispatches a started primary', async t => {
  const { tools, tracker, routing, calls, delegate } = fixture(t, 'coordinator');
  const primary = { channel: 'local', agent: 'agy', model: 'unknown' } as const;
  routing.scenarioRoutes = { scout: { primary, fallback: { ...primary, agent: 'codex' } } };
  await assert.rejects(delegate({}), /does not advertise/);
  assert.equal(tracker.list().length, 0);
  routing.scenarioRoutes.scout = { primary: { ...primary, model: 'model' }, fallback: { ...primary, agent: 'codex', model: 'model' } };
  t.mock.method(tools.adapterRegistry.get('agy'), 'executeTurn', async (req: LocalAgentExecutionRequest) => {
    calls.push(req);
    req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true });
    throw new AccountModelUnsupportedError(req.accountId!, req.cliModel, 'already submitted', true);
  });
  await assert.rejects(delegate({}), /already submitted/);
  assert.deepEqual(calls.map(r => r.agent), ['agy']);
  assert.equal(tracker.list()[0]?.routeDecision?.selectionMode, 'scenario-primary');
});

test('a standard definition cannot carry a pin across a coordinator mode change during discovery', async t => {
  const { delegate, state, tracker, calls } = fixture(t);
  state.probe = () => { state.mode = 'coordinator'; };
  await assert.rejects(delegate({ agent: 'codex' }), /mode changed/);
  assert.equal(calls.length, 0);
  assert.equal(tracker.list().length, 0);
});

test('pre-prompt account fallback cannot drop an image requirement without an attachment', async t => {
  const { delegate, tools, calls, routing } = fixture(t, 'coordinator');
  const adapter = tools.adapterRegistry.get('agy');
  const probe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => ({ ...await probe(...args), accounts: [true, false].map(imageInput => ({
    accountId: imageInput ? 'vision' : 'text', signedIn: true, modelCapabilities: { model: { imageInput } },
  })) });
  adapter.executeTurn = async req => {
    calls.push(req);
    throw new AccountModelUnsupportedError(req.accountId!, req.cliModel, 'model refused', true);
  };
  routing.scenarioRoutes = { scout: { primary: { channel: 'local', agent: 'agy', model: 'model' } } };
  await assert.rejects(delegate({ constraints: { requiresImage: true } }), /model refused/);
  assert.deepEqual(calls.map(r => r.accountId), ['vision']);
});

test('workspace fallback persists the exact missing operations without free-form diagnostics', async t => {
  const { tools, tracker, routing, delegate, dir } = fixture(t, 'coordinator');
  const agent = tools.adapterRegistry.get('agy');
  Object.defineProperty(agent, 'manifest', { value: { ...agent.manifest,
    workspaceOperations: { readOnly: ['requiresDirectoryListing'], writable: [] } } });
  routing.scenarioRoutes = { scout: { primary: { channel: 'local', agent: 'agy', model: 'model' },
    fallback: { channel: 'local', agent: 'codex', model: 'model' } } };
  const { runId } = await delegate({ constraints: { requiresShell: true, requiresDirectoryListing: true, requiresWorkspaceSearch: true } });
  const original = tracker.get(runId)?.routeDecision;
  assert.equal(original?.selectionMode, 'scenario-fallback');
  assert.deepEqual(original.excluded, [{ agent: 'agy', model: 'model', reason: 'missing-capability',
    missingOperations: ['requiresShell', 'requiresWorkspaceSearch'] }]);
  await delegate({ resume_run_id: runId });
  tracker.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.deepEqual(restored.get(runId)?.routeDecision, original);
  assert.doesNotMatch(JSON.stringify(restored.get(runId)), /has no verified path|Supply known workspace file paths/);
});

test('tool resumes recheck the initiating mode after discovery, while workbench resumes retain their own authority', async t => {
  const { delegate, tools, tracker, state, calls, wait } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  const adapter = tools.adapterRegistry.get('codex');
  const probe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => ({ ...await probe(...args),
    models: [{ id: 'next', label: 'next', efforts: ['high'] }] });
  const overrides = { model: 'next', effort: 'high', fast: true };
  state.probe = () => { state.mode = 'coordinator'; };
  await assert.rejects(delegate({ ...overrides, resume_run_id: runId }), /mode changed/);
  assert.equal(tracker.get(runId)?.turns, 1);
  assert.equal(calls.length, 1);
  state.mode = 'standard';
  const resumed = await tools.resumeRunFromUi(runId, 'continue', overrides);
  assert.ok(resumed.ok);
  await wait(runId, 2);
  assert.equal(state.mode, 'coordinator');
  assert.deepEqual([calls[1]?.cliModel, calls[1]?.cliEffort, calls[1]?.fastMode], ['next', 'high', true]);
});

test('fresh fallback persists account and boundary evidence in the same update as the decision', async t => {
  const { delegate, tools, tracker, local, dir } = fixture(t);
  const adapter = tools.adapterRegistry.get('agy');
  const probe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => ({ ...await probe(...args), accounts: [
    { accountId: 'A', signedIn: true }, { accountId: 'B', signedIn: true },
  ] });
  const execute = adapter.executeTurn.bind(adapter);
  adapter.executeTurn = async req => {
    if (req.accountId === 'A') throw new AccountModelUnsupportedError('A', req.cliModel, 'before prompt', true);
    return execute(req);
  };
  local.writePolicy = 'worktree';
  const update = tracker.updateMeta.bind(tracker);
  const observed: unknown[] = [];
  t.mock.method(tracker, 'updateMeta', (...args: Parameters<typeof update>) => {
    update(...args);
    if (!args[1].routeDecision) return;
    const stored = readStoredRunSnapshot(join(dir, 'runs.json'), args[0]);
    observed.push([stored?.accountId, stored?.routeDecision?.writeBoundary,
      stored?.evidence?.accountId, stored?.evidence?.writeBoundary, stored?.routeDecision?.excluded[0]?.reason]);
  });
  await delegate({ agent: 'agy', category: 'deep' });
  assert.deepEqual(observed, [
    ['A', 'read-only', 'A', 'read-only', undefined],
    ['B', 'read-only', 'B', 'read-only', 'account-unsupported'],
  ]);
});

test('a delegated delivery recovers on its original checkout, notifies its owner and keeps the group on transfer', async t => {
  const { delegate, tools, state, cwd, wait, tracker, calls } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-qb', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--allow-empty', '-qm', 'base');
  const notices: unknown[] = [];
  Object.assign(state.owner, { status: 'idle', followup: (msg: unknown) => notices.push(msg) });
  const failure = t.mock.method(tools.adapterRegistry.get('codex'), 'executeTurn', async () => { throw Error('interrupted'); });
  const { runId } = await delegate({ category: 'deep', agent: 'codex', cwd, worktree: true, run_in_background: true,
    prompt: 'Keep prior edits', delivery_group: 'Import rows' });
  await wait(runId, 1);
  const failed = tracker.get(runId)!;
  assert.equal(failed.deliveryGroup, 'Import rows');
  assert.equal(failed.phase, 'failed');
  assert.ok(failed.worktree?.path);
  assert.match(JSON.stringify(notices[0]), /resume_run_id/);
  failure.mock.restore();
  assert.ok((await tools.resumeRunFromUi(runId, 'continue', { expectedTurn: 1 })).ok);
  await wait(runId, 2);
  assert.equal(calls.at(-1)?.cwd, failed.worktree.path);
  assert.equal(notices.length, 2);
  assert.equal((await tools.resumeRunFromUi(runId, 'stale', { expectedTurn: 1 })).ok, false);
  const next = await tools.handoffRunFromUi(runId, { targetAgent: 'agy', expectedTurn: 2, shareWorktree: true });
  assert.ok(next.ok, JSON.stringify(next));
  await wait(next.runId, 1);
  assert.equal(tracker.get(next.runId)?.worktree?.path, failed.worktree.path);
  assert.equal(tracker.get(next.runId)?.deliveryGroup, 'Import rows');
  assert.equal(notices.length, 3);
});

test('ready, replay and usage before submission cannot replace a bound thread or confirm a correction', async t => {
  const { delegate, tools, tracker, dir } = fixture(t);
  const { runId } = await delegate({ agent: 'codex', prompt: 'original task' });
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onEvent?.({ kind: 'meta', summary: 'ready', threadId: 'empty' });
    req.onEvent?.({ kind: 'message', summary: 'replayed', usage: { tokens: 5 } });
    throw new Error('bridge refused');
  };
  await assert.rejects(delegate({ resume_run_id: runId, prompt: 'never sent' }), /bridge refused/);
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  for (const state of [tracker, restored]) {
    assert.equal(state.get(runId)?.threadId, 'thread');
    assert.equal(state.handoffCorrection(runId), undefined);
    assert.equal(state.get(runId)?.canResume, true);
  }
});

for (const reply of [false, 'disconnect', 'unknown'] as const)
test('uncertain live steer pauses delivery without cancellation or replay: ' + reply, async t => {
  const { delegate, tools, tracker, wait, calls, dir } = fixture(t);
  const gate = Promise.withResolvers<void>();
  const steer = t.mock.fn(async () => {
    if (reply === 'disconnect') throw new Error('lost ack');
    return reply === false ? false : { status: reply };
  });
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    calls.push(req);
    req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true, threadId: 'native' });
    req.onLiveControl?.({ steer, interrupt: async () => {} });
    await gate.promise;
    return { threadId: 'native', response: 'done', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  try {
    await t.waitFor(() => assert.equal(calls.length, 1));
    assert.ok((await tools.queueActionFromUi(runId, { action: 'enqueue', prompt: 'later' })).ok);
    const result = await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'uncertain' });
    assert.ok(!result.ok && /unknown/i.test(result.error));
    assert.equal(calls[0]?.signal.aborted, false);
    assert.equal(tracker.get(runId)?.queuePaused, true);
    assert.equal(tracker.handoffCorrection(runId), undefined);
  } finally { gate.resolve(); }
  await wait(runId, 1);
  assert.equal(steer.mock.callCount(), 1);
  assert.equal(calls.length, 1);
  assert.equal(tracker.get(runId)?.queuePaused, true);
  assert.equal(new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') }).get(runId)?.queuePaused, true);
});

for (const delivery of ['steer', 'queue'] as const)
test('tool replay sends once per call across live delivery, drain and restart: ' + delivery, async t => {
  const { tools, delegate, tracker, wait, dir } = fixture(t);
  const gate = Promise.withResolvers<void>();
  const received: string[] = [];
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onPromptSending?.();
    req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true, threadId: 'native' });
    if (req.turnIndex === 1) {
      req.onLiveControl?.({ interrupt: async () => {}, steer: async text => { received.push(text); return true; } });
      await gate.promise;
    } else received.push(req.prompt.split('\n').at(-1)!);
    return { threadId: 'native', response: 'done', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  const send = (id: string) => delegate({ resume_run_id: runId, delivery, prompt: 'B', run_in_background: true }, id);
  try {
    await t.waitFor(() => assert.equal(tracker.deliveryState(runId)?.inputs[0]?.status, 'accepted'));
    const results = await Promise.allSettled([send('first'), send('first')]);
    assert.ok(results.some(result => result.status === 'fulfilled'));
    assert.equal((await send('first')).replayed, true);
    await send('second');
    if (delivery === 'queue') assert.equal(tracker.get(runId)?.queuedPrompts?.length, 2);
  } finally { gate.resolve(); }
  const last = delivery === 'steer' ? 1 : 3;
  await wait(runId, last);
  const replay = await send('first');
  assert.equal(replay.replayed, true);
  assert.equal(replay.status, delivery === 'steer' ? 'steered' : 'queued');
  assert.deepEqual(received, ['B', 'B']);
  assert.equal(tracker.get(runId)?.turns, last);
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.equal(restored.admittedCall('owner', 'first')?.turn, delivery === 'steer' ? 1 : 2);
  assert.equal(restored.admittedCall('owner', 'second')?.turn, last);
  assert.equal(restored.admittedCall('other', 'first'), undefined);
});

test('concurrent steers on different runs share the session call identity', async t => {
  const { tools, delegate, wait } = fixture(t);
  const gate = Promise.withResolvers<void>();
  const steer = t.mock.fn(async () => true);
  let ready = 0;
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onLiveControl?.({ interrupt: async () => {}, steer });
    ready++;
    await gate.promise;
    return { response: 'done', durationMs: 1 };
  };
  const runs = await Promise.all([1, 2].map(() => delegate({ agent: 'codex', run_in_background: true })));
  try {
    await t.waitFor(() => assert.equal(ready, 2));
    const results = await Promise.allSettled(runs.map(({ runId }) =>
      delegate({ resume_run_id: runId, delivery: 'steer', run_in_background: true }, 'one-call')));
    assert.ok(results.some(result => result.status === 'fulfilled'));
    assert.equal(steer.mock.callCount(), 1);
  } finally { gate.resolve(); }
  await Promise.all(runs.map(({ runId }) => wait(runId, 1)));
});

test('UI cannot claim tool IDs and manual removal survives redelivery and restart', async t => {
  const { tools, tracker, delegate, dir } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  tracker.enqueuePrompt(runId, { prompt: 'first' });
  tracker.setQueuePaused(runId, true);
  const forged = { action: 'enqueue' as const, prompt: 'UI', callId: 'reserved', notify: true };
  assert.ok((await tools.queueActionFromUi(runId, forged)).ok);
  assert.equal(tracker.admittedCall('owner', 'reserved'), undefined);
  const enqueue = () => delegate({ resume_run_id: runId, delivery: 'queue', run_in_background: true }, 'reserved');
  await enqueue();
  const items = tracker.get(runId)?.queuedPrompts!;
  assert.equal(items.length, 3);
  assert.ok(!JSON.stringify(items).includes('reserved'));
  assert.ok((await tools.queueActionFromUi(runId, { action: 'clear' })).ok);
  await assert.rejects(enqueue(), /not sent|removed/i);
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.equal(restored.admittedCall('owner', 'reserved')?.delivery, 'not_sent');
});

test('immediate tool resume rejects replay during submission and after lost acknowledgement', async t => {
  const { tools, tracker, delegate, wait, dir } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  const gate = Promise.withResolvers<void>();
  const sent = t.mock.fn();
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onPromptSending?.();
    sent();
    await gate.promise;
    throw new Error('lost acknowledgement');
  };
  const enqueue = () => delegate({ resume_run_id: runId, delivery: 'queue', run_in_background: true }, 'lost');
  try {
    await enqueue();
    await t.waitFor(() => assert.equal(sent.mock.callCount(), 1));
    await assert.rejects(enqueue(), /in progress/i);
  } finally { gate.resolve(); }
  await wait(runId, 2);
  await assert.rejects(enqueue(), /delivery unknown/i);
  assert.equal(sent.mock.callCount(), 1);
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  assert.equal(restored.admittedCall('owner', 'lost')?.delivery, 'unknown');
});

for (const action of ['remove', 'clear'] as const)
test('deleting prepared input prevents the queued RPC: ' + action, async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  const gate = Promise.withResolvers<void>();
  const sent: string[] = [];
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    await gate.promise;
    req.onPromptSending?.();
    sent.push(req.prompt.split('\n').at(-1)!);
    return { response: 'done', durationMs: 1 };
  };
  const item = tracker.enqueuePrompt(runId, { prompt: 'B' })!;
  assert.ok((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok);
  try {
    assert.equal(tracker.deliveryState(runId)?.inputs.at(-1)?.status, 'prepared');
    assert.ok((await tools.queueActionFromUi(runId, { action, itemId: item.id })).ok);
    tracker.enqueuePrompt(runId, { prompt: 'B' });
  } finally { gate.resolve(); }
  await wait(runId, 2);
  assert.deepEqual(sent, []);
  assert.match(tracker.turnResult(runId, 2)?.error ?? '', /queued prompt/i);
  assert.equal(tracker.deliveryBlocker(runId), undefined);
  assert.ok((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok);
  await wait(runId, 3);
  assert.deepEqual(sent, ['B']);
});

for (const operation of ['steer', 'model', 'remove', 'clear'] as const)
test('sending queue item keeps ownership and images: ' + operation, async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const { runId } = await delegate({ agent: 'codex' });
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalAgentExecutionRequest>();
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onPromptSending?.();
    ready.resolve(req);
    await gate.promise;
    return { response: 'done', durationMs: 1 };
  };
  const item = tracker.enqueuePrompt(runId, { prompt: 'B', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
  assert.ok((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok);
  const req = await ready.promise;
  try {
    const result = await tools.queueActionFromUi(runId, operation === 'model'
      ? { action: 'steer', itemId: item.id, model: 'model' } : { action: operation, itemId: item.id });
    assert.ok(!result.ok && result.status === 409 && /already being sent/i.test(result.error), JSON.stringify(result));
    assert.equal(req.signal.aborted, false);
    assert.deepEqual(tracker.get(runId)?.queuedPrompts, [item]);
    assert.equal(tracker.resolveImages(runId, item.images!)[0]?.dataBase64, 'YWJj');
  } finally { gate.resolve(); }
  await wait(runId, 2);
  assert.equal(tracker.deliveryState(runId)?.inputs.at(-1)?.status, 'accepted');
  assert.equal(tracker.deliveryBlocker(runId), undefined);
});

test('live steer protects only its own queued image until acknowledgement', async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const finish = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<boolean>();
  const steer = t.mock.fn(() => ack.promise);
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onLiveControl?.({ interrupt: async () => {}, steer });
    await finish.promise;
    return { response: 'done', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  const item = tracker.enqueuePrompt(runId, { prompt: 'B', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
  const other = tracker.enqueuePrompt(runId, { prompt: 'C' })!;
  try {
    const result = tools.queueActionFromUi(runId, { action: 'steer', itemId: item.id });
    await t.waitFor(() => assert.equal(steer.mock.callCount(), 1));
    assert.ok((await tools.queueActionFromUi(runId, { action: 'remove', itemId: other.id })).ok);
    for (const action of ['remove', 'clear'] as const) {
      const blocked = await tools.queueActionFromUi(runId, { action, itemId: item.id });
      assert.ok(!blocked.ok && blocked.status === 409);
    }
    ack.resolve(true);
    assert.ok((await result).ok);
    assert.equal(tracker.get(runId)?.queuedPrompts, undefined);
    assert.equal(tracker.readImage(runId, item.images![0]!.id!)?.data.toString(), 'abc');
  } finally { ack.resolve(true); finish.resolve(); }
  await wait(runId, 1);
});

test('same-text steers have distinct identities and late confirmation preserves admission order', async t => {
  const { tools, tracker, delegate, wait, dir } = fixture(t);
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalAgentExecutionRequest>();
  const { runId } = await delegate({ agent: 'codex', prompt: 'A', context: 'retain this constraint' });
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onLiveControl?.({ steer: async () => ({ status: 'accepted' }), interrupt: async () => {} });
    ready.resolve(req);
    await gate.promise;
    return { response: 'ok', durationMs: 1 };
  };
  assert.ok((await tools.resumeRunFromUi(runId, 'B', { context: 'extra rule' })).ok);
  const req = await ready.promise;
  try {
    for (let i = 0; i < 2; i++)
      assert.ok((await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'same' })).ok);
    for (let i = 0; i < 2; i++)
      req.onEvent?.({ kind: 'meta', promptAccepted: true, summary: 'accepted' });
    assert.equal(tracker.handoffCorrection(runId), 'same');
  } finally { gate.resolve(); }
  await wait(runId, 2);
  const state = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') }).deliveryState(runId)!;
  assert.deepEqual(state.inputs.map(i => i.prompt), ['A', 'B', 'same', 'same']);
  assert.deepEqual(state.inputs.map(i => i.context), ['retain this constraint', 'extra rule', undefined, undefined]);
  assert.equal(new Set(state.inputs.map(i => i.id)).size, 4);
  assert.ok(state.inputs.every(i => i.status === 'accepted'));
  assert.equal(tracker.get(runId)?.transcript?.filter(i => i.kind === 'user' && i.text === 'same').length, 2);
});

test('a queued turn disconnecting after submission stays paused with its original identity across restart', async t => {
  const { tools, tracker, delegate, wait, dir, calls } = fixture(t);
  const gate = Promise.withResolvers<void>();
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    calls.push(req);
    req.onPromptSending?.();
    if (req.turnIndex === 2) throw new Error('transport closed');
    await gate.promise;
    return { threadId: 'native', response: 'done', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  const first = tracker.enqueuePrompt(runId, { prompt: 'B' })!;
  tracker.enqueuePrompt(runId, { prompt: 'C' });
  gate.resolve();
  await wait(runId, 2);
  assert.match(tracker.turnResult(runId, 2)?.error ?? '', /unknown.*transport closed/i);
  const restored = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  for (const state of [tracker, restored]) {
    assert.equal(state.get(runId)?.queuePaused, true);
    assert.equal(state.get(runId)?.queuedPrompts?.[0]?.id, first.id);
    const last = state.deliveryState(runId)?.inputs.at(-1);
    assert.equal(last?.status, 'unknown');
    assert.equal(last?.queuedItemId, first.id);
    assert.equal(state.handoffCorrection(runId), undefined);
    assert.equal(state.get(runId)?.canResume, true);
  }
  assert.equal((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok, false);
  assert.equal(calls.length, 2);
});

test('a failed pre-send checkpoint prevents both live and normal RPCs', async t => {
  const { tools, tracker, delegate, wait, dir } = fixture(t);
  const gate = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  const steer = t.mock.fn(async () => true);
  let sent = 0;
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    req.onPromptSending?.();
    sent++;
    req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true, threadId: 'native' });
    req.onLiveControl?.({ steer, interrupt: async () => {} });
    live.resolve();
    await gate.promise;
    return { response: 'ok', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  await live.promise;
  const path = join(dir, 'runs.json');
  renameSync(path, path + '.old');
  mkdirSync(path);
  try {
    for (const action of ['enqueue', 'steer'] as const) {
      const result = await tools.queueActionFromUi(runId, { action, prompt: 'blocked' });
      assert.ok(!result.ok && /persistence_failed/.test(result.error));
    }
    assert.equal(steer.mock.callCount(), 0);
    assert.equal(tracker.get(runId)?.queuedPrompts, undefined);
    gate.resolve();
    await wait(runId, 1);
    await assert.rejects(delegate({ resume_run_id: runId, prompt: 'blocked again' }), /persistence_failed/);
    assert.equal(sent, 1);
  } finally {
    gate.resolve();
    rmSync(path, { recursive: true });
    renameSync(path + '.old', path);
  }
});

for (const origin of ['ui', 'tool'] as const)
test('only an explicit not_sent result allows cancellation and a single redirect: ' + origin, async t => {
  const { tools, tracker, delegate, wait, calls } = fixture(t);
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    calls.push(req);
    if (req.turnIndex === 1) {
      req.onEvent?.({ kind: 'meta', summary: 'accepted', promptAccepted: true, threadId: 'bound' });
      req.onLiveControl?.({ steer: async () => ({ status: 'not_sent' }), interrupt: async () => {} });
      await new Promise<void>(resolve => req.signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    return { response: 'ok', durationMs: 1 };
  };
  const { runId } = await delegate({ agent: 'codex', run_in_background: true });
  await t.waitFor(() => assert.equal(calls.length, 1));
  const redirect = () => delegate({ resume_run_id: runId, delivery: 'steer', prompt: 'redirect', run_in_background: true }, 'redirect');
  if (origin === 'tool') assert.equal((await redirect()).status, 'queued');
  else {
    const result = await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'redirect', expectedTurn: 1 });
    assert.ok(result.ok && result.queued === 1 && !result.steered);
  }
  await wait(runId, 2);
  if (origin === 'tool') {
    const replay = await redirect();
    assert.equal(replay.replayed, true);
    assert.equal(replay.status, 'steered');
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.resumeThreadId, 'bound');
  assert.equal(tracker.get(runId)?.queuedPrompts, undefined);
  assert.deepEqual(tracker.deliveryState(runId)?.inputs.map(i => i.prompt), ['read', 'redirect']);
});

test('AGY execution without an account timer checkpoints sending, while usage alone cannot confirm', async t => {
  const { tools, tracker, delegate, wait, dir } = fixture(t);
  const adapter = tools.adapterRegistry.get('agy');
  const probe = adapter.probe.bind(adapter);
  adapter.probe = async (...args) => {
    const { accounts, ...status } = await probe(...args);
    return status;
  };
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<LocalAgentExecutionRequest>();
  adapter.executeTurn = async req => {
    req.onEvent?.({ kind: 'meta', summary: 'ready', threadId: 'new' });
    req.onAgyPhase?.('execution');
    req.onEvent?.({ kind: 'meta', summary: 'usage', usageOnly: true, usage: { tokens: 1 } });
    started.resolve(req);
    await gate.promise;
    throw new Error('lost connection');
  };
  const { runId } = await delegate({ agent: 'agy', run_in_background: true });
  try {
    const req = await started.promise;
    assert.equal(req.accountId, undefined);
    assert.equal(tracker.deliveryState(runId)?.inputs[0]?.status, 'sending');
    const fresh = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
    assert.equal(fresh.get(runId)?.threadId, undefined);
    assert.equal(fresh.deliveryState(runId)?.inputs[0]?.status, 'unknown');
    assert.equal(fresh.get(runId)?.queuePaused, true);
  } finally { gate.resolve(); }
  await wait(runId, 1);
  assert.equal(tracker.get(runId)?.threadId, undefined);
  assert.match(tracker.deliveryBlocker(runId)!, /unknown/i);
});

test('internal task views and user read paths consistently obey manifest supportsAdditionalReadRoots', async t => {
  const { tools, delegate, calls, reference } = fixture(t, 'standard', true);
  const adapter = tools.adapterRegistry.get('codex');
  const baseManifest = adapter.manifest;
  const source = await delegate({ agent: 'codex' });
  for (const enabled of [true, false]) {
    Object.defineProperty(adapter, 'manifest', {
      configurable: true,
      get: () => ({ ...baseManifest, supportsAdditionalReadRoots: enabled }),
    });
    await delegate({ agent: 'codex', context_from_runs: [source.runId] });
    const roots = calls.at(-1)?.additionalReadRoots;
    assert.equal(roots?.length ?? 0, enabled ? 1 : 0);
    if (enabled) assert.ok(calls.at(-1)?.prompt.includes(roots![0]!));
    if (enabled) {
      await delegate({ agent: 'codex', read_paths: [reference] });
      assert.ok(calls.at(-1)?.additionalReadRoots?.includes(reference));
    } else {
      await assert.rejects(delegate({ agent: 'codex', read_paths: [reference] }), /additional read paths/);
    }
  }
});

test('incomplete recovery history requires the original thread and rejects a replacement before confirmation', async t => {
  const { tools, tracker, delegate, wait } = fixture(t);
  const { runId } = await delegate({ agent: 'codex', prompt: 'A' });
  tracker.prepareResume(runId, 'x'.repeat(200_000));
  tracker.finish(runId, { phase: 'completed' });
  assert.equal(tracker.requiresOriginalThread(runId), true);
  const calls: LocalAgentExecutionRequest[] = [];
  tools.adapterRegistry.get('codex').executeTurn = async req => {
    calls.push(req);
    req.onEvent?.({ kind: 'meta', summary: 'replacement', threadId: 'other', promptAccepted: true });
    return { threadId: 'other', response: 'invalid', durationMs: 1 };
  };
  assert.ok((await tools.resumeRunFromUi(runId, 'continue')).ok);
  await wait(runId, 3);
  assert.equal(calls[0]?.requireOriginalThread, true);
  assert.equal(calls[0]?.fallbackHistoryContext, undefined);
  assert.match(tracker.turnResult(runId, 3)?.error ?? '', /original thread/i);
  assert.equal(tracker.get(runId)?.threadId, 'thread');
  assert.equal((await tools.handoffRunFromUi(runId, { targetAgent: 'agy' })).ok, false);
  assert.equal(calls.length, 1);
});

test('renewed views keep the accepted brief through two handoffs and reject a recreated instance', async t => {
  const { tools, delegate, tracker, calls, wait } = fixture(t, 'standard', true);
  const store = tools.sessionContext;
  const views: string[] = [];
  const contents: string[] = [];
  for (const name of ['codex', 'agy']) {
    const adapter = tools.adapterRegistry.get(name);
    const baseManifest = adapter.manifest;
    Object.defineProperty(adapter, 'manifest', {
      configurable: true,
      get: () => ({ ...baseManifest, supportsAdditionalReadRoots: true }),
    });
    const execute = adapter.executeTurn.bind(adapter);
    adapter.executeTurn = async req => {
      const root = req.additionalReadRoots![0]!;
      views.push(root);
      contents.push(readFileSync(join(root, 'briefs', 'fixed.md'), 'utf8').trim());
      return execute(req);
    };
  }
  store.writeBrief('owner', 'fixed.md', 'VERSION_ONE');
  const { runId } = await delegate({ agent: 'codex', prompt: 'task A', briefs: ['fixed.md'] });
  store.writeBrief('owner', 'fixed.md', 'VERSION_TWO');
  await delegate({ resume_run_id: runId, prompt: 'follow B' });
  assert.match(calls[1]!.prompt, /follow B/);
  assert.doesNotMatch(calls[1]!.prompt, /VERSION_ONE|VERSION_TWO|task A/);
  assert.match(calls[1]!.fallbackHistoryContext!, /task A/);
  assert.doesNotMatch(calls[1]!.fallbackHistoryContext!, /follow B|VERSION_TWO/);
  let id = runId;
  for (const targetAgent of ['agy', 'codex']) {
    const next = await tools.handoffRunFromUi(id, { targetAgent, prompt: 'next ' + targetAgent });
    assert.ok(next.ok, JSON.stringify(next));
    id = next.runId;
    await wait(id, 1);
    assert.equal(tracker.turnResult(id, 1)?.status, 'completed');
    assert.match(calls.at(-1)!.prompt, /task A[\s\S]*follow B/);
    assert.doesNotMatch(JSON.stringify(tracker.get(id)), /VERSION_ONE|VERSION_TWO/);
  }
  assert.equal(new Set(views).size, 4);
  assert.deepEqual(contents, Array(4).fill('VERSION_ONE'));
  for (const [i, path] of views.entries()) {
    assert.ok(calls[i]!.prompt.includes(path));
    assert.ok(!existsSync(path));
  }
  assert.ok(store.deleteBrief('owner', 'fixed.md'));
  store.writeBrief('owner', 'fixed.md', 'VERSION_ONE');
  assert.equal((await tools.resumeRunFromUi(id, 'must refuse')).ok, false);
  assert.equal((await tools.handoffRunFromUi(id, { targetAgent: 'agy' })).ok, false);
  assert.equal(calls.length, 4);
});

test('unmountable oversized explicit references fail before a run is registered', async t => {
  const { tools, delegate, tracker, calls } = fixture(t, 'standard', true);
  const adapter = tools.adapterRegistry.get('codex');
  const baseManifest = adapter.manifest;
  Object.defineProperty(adapter, 'manifest', {
    configurable: true,
    get: () => ({ ...baseManifest, supportsAdditionalReadRoots: false }),
  });
  tools.sessionContext.writeBrief('owner', 'large.md', 'x'.repeat(21_000));
  await assert.rejects(delegate({ agent: 'codex', briefs: ['large.md'] }), /budget|20480/);
  assert.equal(tracker.list().length, 0);
  assert.equal(calls.length, 0);
});

test('UI replies preserve a paused queue and cannot answer another turn', async t => {
  const { delegate, tools, tracker, wait, state, calls } = fixture(t, 'coordinator');
  const notices: unknown[] = [];
  Object.assign(state.owner, { status: 'idle', followup: (message: unknown) => notices.push(message) });
  const { runId } = await delegate({ agent: 'codex' });
  const question = t.mock.method(tools.adapterRegistry.get('codex'), 'executeTurn', async () => ({
    response: 'please clarify', durationMs: 1, threadId: 'thread',
    pendingQuestion: { source: 'ask_coordinator', question: 'Keep compatibility?', askedAt: Date.now() },
  }));
  assert.ok((await tools.resumeRunFromUi(runId, 'clarify', { expectedTurn: 1 })).ok);
  await wait(runId, 2);
  assert.ok(tracker.get(runId)?.pendingQuestion);
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices[0]), /Keep compatibility/);
  question.mock.restore();
  for (const prompt of ['first', 'second']) {
    assert.ok((await tools.queueActionFromUi(runId, { action: 'enqueue', prompt })).ok);
  }
  assert.equal((await tools.queueActionFromUi(runId, { action: 'resume-queue' })).ok, false);
  const queued = tracker.get(runId)!.queuedPrompts!;
  assert.equal((await tools.queueActionFromUi(runId, { action: 'steer', itemId: queued[0]!.id, expectedTurn: 2 })).ok, false);
  assert.ok((await tools.resumeRunFromUi(runId, 'yes', { expectedTurn: 2 })).ok);
  await wait(runId, 3);
  assert.equal(tracker.get(runId)?.queuePaused, true);
  assert.deepEqual(tracker.get(runId)?.queuedPrompts?.map(i => i.prompt), ['first', 'second']);
  assert.equal(tracker.get(runId)?.pendingQuestion, undefined);
  assert.equal(notices.length, 1, 'ordinary UI answers do not wake the owner');
  const stale = { ok: false, status: 409, error: 'selection_stale' };
  assert.deepEqual(await tools.resumeRunFromUi(runId, 'late', { expectedTurn: 2 }), stale);
  assert.deepEqual(await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'late', expectedTurn: 2 }), stale);
  assert.equal(calls.length, 2);
});

test('handoff retains the receiving turn question and routes only unanswered background questions', async t => {
  const { delegate, tools, tracker, wait, state } = fixture(t, 'coordinator');
  const notices: unknown[] = [];
  Object.assign(state.owner, { status: 'idle', followup: (message: unknown) => notices.push(message) });
  const { runId } = await delegate({ agent: 'agy' });
  const pendingQuestion = { source: 'ask_coordinator', question: 'Keep compatibility?', askedAt: Date.now() } as const;
  tools.adapterRegistry.get('codex').executeTurn = async () => ({ response: '', durationMs: 1, pendingQuestion });
  const next = await tools.handoffRunFromUi(runId, { targetAgent: 'codex', expectedTurn: 1, shareWorktree: false });
  assert.ok(next.ok, JSON.stringify(next));
  await wait(next.runId, 1);
  assert.deepEqual(tracker.turnResult(next.runId, 1)?.pendingQuestion, pendingQuestion);
  assert.deepEqual(tracker.get(next.runId)?.pendingQuestion, pendingQuestion);
  assert.equal(tracker.get(runId)?.pendingQuestion, undefined);
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices[0]), new RegExp(next.runId));
  await delegate({ resume_run_id: next.runId, prompt: 'yes', run_in_background: false });
  assert.equal(notices.length, 1, 'foreground caller already received the question');
});

test('AGY named lease waiting on a cooled project switches once before submission unless pinned', async t => {
  for (const variant of ['peer', 'same-account', 'pin', 'twice', 'source-changed']) {
    const { tools, delegate, dir, tracker } = fixture(t);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const leased: string[] = [], released: string[] = [], submitted: string[] = [];
    const accounts = new MultiAccountPool({
      accounts: ['alpha-project', 'alpha-project', 'beta-project', 'gamma-project'].map((gcpProjectId, i) => ({
        id: 'abcd'[i]!, gcpProjectId, homeDir: join(dir, 'home-' + i), env: { SSH_CONNECTION: 'fixture' },
      })),
      inspectAuthStatus: () => 'logged_in',
      slotManager: { async acquire(accountId) {
        leased.push(accountId);
        if (accountId === 'a') { entered.resolve(); await resume.promise; }
        if (accountId === 'c' && variant === 'twice') cool('c');
        if (accountId === 'c' && variant === 'source-changed') accounts.markGeoBlocked('a', Date.now() + 60_000);
        return { accountId, leaseId: accountId, switched: false, async release() { released.push(accountId); } };
      } },
    });
    t.after(() => accounts.dispose());
    const cool = (id: string) => accounts.reportFailure(id, neon, new Error('QUOTA_EXHAUSTED: ' + spendingLimit),
      { code: 'PROJECT_SPENDING_LIMIT' });
    const host = {
      accountProvider: accounts, lifetimeSignal: new AbortController().signal,
      getAccountGenerationSignal: () => new AbortController().signal, getConfig: () => ({ enabled: true }),
      resolveBin: () => process.execPath, getQuotaSample: () => undefined,
    } as unknown as DelegatedRunnerHost;
    const adapter = createEmbeddedAgyAdapter({
      active: true, accounts, canConfine: () => true, getConfig: host.getConfig, resolveBin: host.resolveBin,
      pool: {
        getAccountHealthSnapshots: () => accounts.getHealthSnapshots(),
        refreshAccountQuota: async () => {}, refreshModels: async () => {},
        getStatus: () => ({ models: [{ value: neon, name: 'Neon', efforts: ['high'] }] }),
        getAccountCatalogSnapshot: () => ({ models: [neon], complete: true, modelEfforts: { [neon]: ['high'] } }),
      },
      delegation: { async runReadOnly(req: { accountId: string; signal: AbortSignal; cwd: string; prompt: string }, opts: DelegatedTurnOptions) {
        if (req.accountId === 'a') return runAgyDelegatedPrompt(host, req.accountId, neon, req.prompt, () => ({
          workspaceRoot: req.cwd, mode: 'read-only', approval: 'never',
        } as never), req.signal, opts);
        const lease = await accounts.leaseAccount(req.accountId, neon, req.signal);
        try {
          opts.validate?.();
          opts.onPhase?.('execution');
          submitted.push(req.accountId);
          return { text: 'done', acpSessionId: 'replacement' };
        } finally { await lease.release(); }
      } },
    } as never);
    tools.adapterRegistry.unregister('agy');
    tools.adapterRegistry.register(adapter);
    const result = delegate({ agent: 'agy', model: neon, effort: 'high', ...(variant === 'pin' && { account_id: 'a' }) });
    await Promise.race([entered.promise, result]);
    cool(variant === 'same-account' ? 'a' : 'b');
    resume.resolve();
    if (variant === 'pin' || variant === 'twice' || variant === 'source-changed') {
      await assert.rejects(result, variant === 'source-changed' ? /no longer eligible/ : /项目已达到消费上限/);
      assert.deepEqual(submitted, []);
      assert.equal(tracker.deliveryState(tracker.list()[0]!.runId)?.inputs[0]?.status, 'not_sent');
    } else {
      const { runId } = await result;
      assert.deepEqual(submitted, ['c']);
      assert.equal(tracker.get(runId)?.accountId, 'c');
      assert.equal(tracker.get(runId)?.threadId, 'replacement');
      assert.equal(tracker.get(runId)?.evidence?.agyAttemptTimings?.length, 2);
      assert.equal(tracker.deliveryState(runId)?.inputs[0]?.status, 'accepted');
    }
    assert.deepEqual(leased, variant === 'pin' ? ['a'] : ['a', 'c']);
    assert.deepEqual(released, leased);
  }
});

function spendingLimitDispatch(t: TestContext) {
  const { tools, delegate, tracker, dir, cwd } = fixture(t, 'standard', true);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-qb', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--allow-empty', '-qm', 'base');
  const agy = projectLimitFixture(dir);
  tools.adapterRegistry.unregister('agy');
  tools.adapterRegistry.register(agy.adapter);
  const dispatch = (args = {}) => delegate({ agent: 'agy', category: 'deep', cwd, worktree: true, model: neon, effort: 'high', ...args });
  return { ...agy, tracker, dispatch, dir, tools };
}

test('AGY native project refusal retries the same worktree once and binds only the replacement thread', async t => {
  const { calls, releases, tracker, dispatch, dir } = spendingLimitDispatch(t);
  const { runId } = await dispatch();
  assert.deepEqual(calls.map(c => c.accountId), ['a', 'd']);
  assert.equal(calls[0]!.cwd, calls[1]!.cwd);
  assert.equal(calls[0]!.prompt, calls[1]!.prompt);
  assert.deepEqual(releases, ['a-1', 'd-2']);
  tracker.flushToDisk();
  const result = tracker.get(runId)!;
  assert.equal(result.accountId, 'd');
  assert.equal(result.threadId, 'd-2');
  assert.equal(result.evidence?.threadId, 'd-2');
  assert.equal(result.evidence?.agyAttemptTimings?.length, 2);
  assert.ok(result.evidence?.agyAttemptTimings?.every(timing => timing.readyToFirstActivityMs !== undefined));
  assert.equal(result.routeDecision?.excluded[0]?.reason, 'account-exhausted');
  assert.equal(result.routeDecision?.chosen.effort, 'high');
  assert.equal(result.response, 'completed by d');
  assert.doesNotMatch(JSON.stringify(result), /alpha-project|beta-project|a-1|Your project has reached/);
  assert.equal(readStoredRunSnapshot(join(dir, 'runs.json'), runId)?.threadId, 'd-2');
  assert.equal(tracker.deliveryState(runId)?.inputs[0]?.status, 'accepted');
});

test('AGY retries initialize the same bridge with fresh credentials only before any tool or question', async t => {
  for (const variant of ['retry', 'lookup', 'ask_coordinator', 'pin', 'no-alternative']) {
    const { tools, calls, state, accounts, dispatch, tracker } = spendingLimitDispatch(t);
    if (variant === 'no-alternative') accounts.splice(3);
    const bridge = await startLocalAgentCapabilityBridge({
      policy: { ...createDefaultHostCapabilitiesConfig(), enabled: true, allowedTools: ['lookup'] },
      readOnlyRun: false, enableAskCoordinator: true,
      listTools: () => [{ name: 'lookup', description: 'fixture', inputSchema: { type: 'object', properties: {} } }],
      callTool: () => ({ content: [], isError: false }),
    });
    t.after(() => bridge.dispose());
    const open = tools['openTurnBridge'].bind(tools);
    tools['openTurnBridge'] = async (...args) => ({ ...await open(...args), bridge });
    const init = t.mock.method(bridge, 'toAcpMcpServer');
    const rotate = t.mock.method(bridge, 'rotateForRetry');
    const tokens: string[] = [];
    const respond = state.prompt;
    state.prompt = async turn => {
      const server = init.mock.calls.at(-1)?.result;
      assert.ok(server && 'env' in server);
      const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
      assert.equal(env.DSH_OCTOPUS_MCP_URL, bridge.url);
      const token = env.DSH_OCTOPUS_MCP_TOKEN!;
      tokens.push(token);
      const post = (key: string, method: string) => fetch(bridge.url, {
        method: 'POST', headers: { Authorization: 'Bearer ' + key },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name: variant, arguments: { question: 'fixture' } } }),
      });
      if (tokens.length > 1) assert.equal((await post(tokens[0]!, 'tools/call')).status, 401);
      assert.equal((await post(token, variant === 'lookup' || variant === 'ask_coordinator' ? 'tools/call' : 'ping')).status, 200);
      return respond(turn);
    };
    if (variant === 'retry') {
      await dispatch();
      assert.deepEqual(calls.map(c => c.accountId), ['a', 'd']);
      assert.equal(rotate.mock.callCount(), 1);
      assert.equal(new Set(tokens).size, 2);
    } else {
      await assert.rejects(dispatch(variant === 'pin' ? { account_id: 'a' } : {}), new RegExp(spendingLimit));
      assert.deepEqual(calls.map(c => c.accountId), ['a']);
      assert.equal(rotate.mock.callCount(), 0);
      if (variant === 'pin' || variant === 'no-alternative')
        assert.equal(tracker.deliveryState(tracker.list()[0]!.runId)?.inputs[0]?.status, 'not_sent');
      else assert.equal(bridge.hasToolRequest(), true);
    }
  }
});

test('AGY native project refusal honors a pin, missing project and the single replacement limit', async t => {
  for (const variant of ['pin', 'strict', 'missing', 'twice', 'changed-files', 'text']) {
    const { calls, state, accounts, tracker, dispatch } = spendingLimitDispatch(t);
    if (variant === 'strict') state.strict = true;
    if (variant === 'missing') accounts[0]!.gcpProjectId = undefined;
    state.prompt = async turn => {
      if (variant === 'changed-files') writeFileSync(join(turn.cwd, 'changed'), 'changed');
      if (variant === 'text') turn.say('work started');
      turn.reject();
      turn.say(notice);
      return { stopReason: 'end_turn' };
    };
    await assert.rejects(dispatch(variant === 'pin' ? { account_id: 'a' } : {}), new RegExp(spendingLimit));
    assert.deepEqual(calls.map(c => c.accountId), variant === 'twice' ? ['a', 'd'] : ['a'], variant);
    if (variant === 'twice') {
      const run = tracker.list()[0]!;
      assert.equal(run.threadId, undefined);
      assert.equal(run.evidence?.agyAttemptTimings?.length, 2);
      assert.equal(tracker.deliveryState(run.runId)?.inputs[0]?.status, 'not_sent');
    }
  }
});
