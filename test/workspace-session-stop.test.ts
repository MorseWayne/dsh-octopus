import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { SessionId } from '@deepseek-ai/dsh-session';
import Storage from '@deepseek-ai/dsh-storage';
import * as json from '@deepseek-ai/dsh-storage-json';
import * as domain from '@deepseek-ai/dsh-storage-domain';
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace';
import { TeamRouter } from '../src/index.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { WorkspaceSessionWork } from '../src/adapter/dsh/workspace-session-work.ts';
import { NativeHarness } from './helpers.ts';

async function mountWorkspace(h: NativeHarness, config = {}) {
  const { ctx } = h;
  h.fibers.push(await ctx.plugin(Storage));
  h.fibers.push(await ctx.plugin(json, { root: join(h.directory, 'storage') }));
  h.fibers.push(await ctx.plugin(domain, { backend: 'json' }));
  h.fibers.push(await ctx.plugin(WorkspaceRegistry, config));
}

async function setup(t: TestContext, beforeProbe?: () => Promise<void>) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.writePolicy = 'read-only';
  cfg.localAgents.agents.agy.enabled = false;
  cfg.localAgents.agents.opencode = { enabled: false };
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  const discovery = new LocalAgentDiscovery({
    probeFn: async id => {
      await beforeProbe?.();
      return { id, label: id, enabled: id === 'codex', available: id === 'codex', command: '/usr/bin/codex',
        models: [{ id: 'gpt-5.4', label: 'gpt-5.4', efforts: ['medium'] }], probedAt: Date.now() };
    },
  });
  const router = new TeamRouter(ctx, { routing: createVolatile(cfg), stateDir: join(h.directory, 'state') } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async req => {
      const gate = Promise.withResolvers<string>();
      const key = req.prompt.match(/GATE:(\S+)/)![1]!;
      gates.set(key, gate);
      const cancel = () => gate.reject(req.signal.reason);
      req.signal.addEventListener('abort', cancel, { once: true });
      try { return { response: await gate.promise, durationMs: 12, threadId: key }; }
      finally { req.signal.removeEventListener('abort', cancel); }
    },
  });
  await router.start();
  t.after(() => router.stop());
  const owner = await h.lead('owner');
  await mountWorkspace(h);
  const local = router.localAgents;
  const request = (key: string) => ({
    category: 'code-review', agent: 'codex', description: 'background review', prompt: 'GATE:' + key, worktree: false,
  });
  async function dispatch(agent = owner) {
    h.adapter.callToolOnNextRequest(agent.id, 'local_agent_delegate', { ...request(agent.id), run_in_background: true });
    await h.drive(agent, 'please review');
    await t.waitFor(() => assert.ok(gates.has(agent.id)));
    return local.tracker.list(agent.id)[0]!.runId;
  }
  const activity = () => ctx.waterfall('workspace/session-activity', { sessionId: owner.id }, () => Promise.resolve([]));
  return { h, owner, ctx, local, router, cfg, discovery, registry: ctx.workspaceRegistry, gates, dispatch, activity, request };
}

test('an idle lead with a background task prevents ordinary archive and preserves other activity', { timeout: 10000 }, async t => {
  const { owner, ctx, local, registry, gates, dispatch, activity } = await setup(t);
  const id = await dispatch();
  assert.equal(owner.status, 'idle');
  const off = ctx.on('workspace/session-activity', async (_, next) => [{ kind: 'turn' }, ...await next()]);
  const entries = await activity();
  off();
  assert.ok(entries.some(item => item.kind === 'turn'));
  assert.deepEqual(entries.find(item => item.kind === 'octopus')?.items, [{ id }]);
  await assert.rejects(registry.archiveSession(owner.id));
  assert.ok(!registry.archivedSessionIds.includes(owner.id));
  gates.get(owner.id)!.resolve('review complete');
  await t.waitFor(() => assert.equal(local.tracker.get(id, false)?.phase, 'completed'));
  await t.waitFor(async () => assert.deepEqual(await activity(), []));
  await registry.archiveSession(owner.id);
  assert.ok(registry.archivedSessionIds.includes(owner.id));
});

test('stop-and-archive kills only its own turn, pauses the queue and does not wake the idle lead', { timeout: 10000 }, async t => {
  const { h, owner, ctx, local, registry, gates, dispatch, request } = await setup(t);
  const other = await h.lead('other');
  const id = await dispatch();
  const otherId = await dispatch(other);
  local.tracker.enqueuePrompt(id, { prompt: 'GATE:queued' });
  const requests = h.requests(owner).length;
  await registry.archiveSession(owner.id, { stopActivity: true });
  await ctx.parallel('workspace/session-stop', { sessionIds: [owner.id, owner.id, SessionId('missing')] });
  gates.get(owner.id)!.resolve('late answer');
  await t.waitFor(() => assert.equal(local.tracker.get(id, false)?.phase, 'killed'));
  assert.equal(local.tracker.get(id, false)?.queuePaused, true);
  assert.equal(local.tracker.get(otherId, false)?.phase, 'running');
  assert.equal(ctx.agents.get(owner.id), owner);
  assert.equal((await local.queueActionFromUi(id, { action: 'enqueue', prompt: 'refused' })).ok, false);
  const next = { ...request('new'), sessionId: owner.id };
  assert.equal((await local.startRunFromUi(next)).ok, false);
  await registry.unarchiveSession(owner.id);
  assert.equal((await local.startRunFromUi(next)).ok, true);
  await t.waitFor(() => assert.ok(gates.has('new')));
  gates.get('new')!.resolve('ok');
  gates.get(other.id)!.resolve('ok');
  await t.waitFor(() => assert.equal(local.tracker.get(otherId, false)?.phase, 'completed'));
  assert.equal(gates.has('queued'), false);
  assert.equal(h.requests(owner).length, requests);
});

test('a batch stop during discovery invalidates old preparation even after admission reopens', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { ctx, owner, local, request, activity } = await setup(t, () => { started.resolve(); return resume.promise; });
  const pending = local.startRunFromUi({ ...request('prepare'), sessionId: owner.id });
  await started.promise;
  const entries = await activity();
  await ctx.parallel('workspace/session-stop', { sessionIds: [SessionId('other'), owner.id] });
  resume.resolve();
  assert.equal((await pending).ok, false);
  assert.ok(entries.some(item => item.kind === 'octopus'));
  assert.equal(local.tracker.list(owner.id).length, 0);
});

test('deletion respects external ownership, stops local work, and permits a retry by the holder', { timeout: 10000 }, async t => {
  const { h, owner, ctx, local, registry, dispatch, gates } = await setup(t);
  const id = await dispatch();
  await assert.rejects(registry.deleteSession(owner.id), { name: 'SessionAlreadyOwnedError' });
  assert.equal(ctx.agents.get(owner.id), owner);
  gates.get(owner.id)!.resolve('late answer');
  await t.waitFor(() => assert.equal(local.tracker.get(id, false)?.phase, 'killed'));
  ctx.on('workspace/session-stop', async ({ sessionIds }) => {
    if (sessionIds.includes(owner.id)) await h.handles[0]!.dispose();
  });
  assert.deepEqual(await registry.deleteSession(owner.id), [owner.id]);
  assert.equal(local.tracker.get(id, false)?.canResume, false);
  assert.equal((await local.resumeRunFromUi(id, 'retry')).ok, false);
});

test('owned roots drain once across overlapping stops, including a writer acquired late', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const sessions = new WorkspaceSessionWork(h.ctx, h.signals.signal);
  sessions.install(() => {}, () => {});
  const id = SessionId('late-root');
  const handle = await h.ctx.agents.create({ sessionId: id, meta: { cwd: h.directory } });
  const gate = Promise.withResolvers<typeof handle>();
  let disposals = 0;
  const owned = { agent: handle.agent, async dispose() { disposals++; await handle.dispose(); } };
  const ctx = h.ctx;
  const create = t.mock.method(ctx.agents, 'create', () => gate.promise);
  const creating = sessions.createRoot(id, h.directory, h.signals.signal);
  await t.waitFor(() => assert.equal(create.mock.callCount(), 1));
  const stop = () => ctx.parallel('workspace/session-stop', { sessionIds: [id] });
  const first = stop(), second = stop();
  gate.resolve(owned);
  await assert.rejects(creating, /stopped/);
  await Promise.all([first, second, sessions.dispose()]);
  assert.equal(disposals, 1);
  assert.equal(ctx.agents.get(id), undefined);
});

test('partial deletion invalidates only confirmed members and cannot revive old write scopes', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const sessions = new WorkspaceSessionWork(h.ctx, h.signals.signal);
  const deleted: string[] = [];
  sessions.install(() => {}, id => deleted.push(id));
  const a = SessionId('a'), b = SessionId('b');
  using first = sessions.begin(a);
  using second = sessions.begin(b);
  using maintenance = sessions.begin(undefined);
  const check = sessions.writeGuard(b);
  await h.ctx.parallel('workspace/session-stop', { sessionIds: [a, b] });
  await h.ctx.parallel('workspace/session-deleted', { sessionIds: [a] });
  assert.deepEqual(deleted, [a]);
  assert.ok(first.signal.aborted && second.signal.aborted);
  assert.equal(maintenance.signal.aborted, false);
  assert.throws(check, /target_write_denied/);
  assert.throws(() => sessions.begin(a), /stopped/);
  using next = sessions.begin(b);
  assert.equal(next.signal.aborted, false);
  sessions.writeGuard(b)();
});

for (const action of ['resume', 'handoff', 'steer'] as const) {
  test('session stop invalidates pending ' + action + ' even if discovery ignores cancellation', { timeout: 10000 }, async t => {
    const { ctx, owner, local, dispatch, gates, h } = await setup(t);
    const id = await dispatch();
    if (action !== 'steer') {
      gates.get(owner.id)!.resolve('committed result');
      await t.waitFor(() => assert.equal(local.tracker.get(id, false)?.phase, 'completed'));
      await h.idle(owner);
    }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const probe = local.discovery.probeAll.bind(local.discovery);
    t.mock.method(local.discovery, 'probeAll', async (...args: Parameters<typeof probe>) => {
      const statuses = await probe(...args);
      entered.resolve();
      await release.promise;
      return statuses;
    });
    const pending = action === 'resume' ? local.resumeRunFromUi(id, 'GATE:replacement')
      : action === 'handoff' ? local.handoffRunFromUi(id, { targetAgent: 'codex', prompt: 'GATE:replacement' })
        : local.queueActionFromUi(id, { action: 'steer', prompt: 'GATE:replacement' });
    await entered.promise;
    await ctx.parallel('workspace/session-stop', { sessionIds: [owner.id] });
    release.resolve();
    assert.equal((await pending).ok, false);
    await t.waitFor(() => assert.equal(local.tracker.get(id, false)?.phase, action === 'steer' ? 'killed' : 'completed'));
    const [run, ...more] = local.tracker.list(owner.id);
    assert.equal(more.length, 0);
    assert.equal(run?.turns, 1);
    assert.equal(run?.queuedPrompts?.length ?? 0, 0);
    assert.equal(gates.has('replacement'), false);
    if (action !== 'steer') assert.equal(local.tracker.turnResult(id, 1)?.response, 'committed result');
  });
}

test('a deletion timeout keeps a slow owned writer tracked until it closes, then retry succeeds', { timeout: 10000 }, async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const sessions = new WorkspaceSessionWork(ctx, h.signals.signal);
  sessions.install(() => {}, () => {});
  const id = SessionId('slow-release');
  const writer = await ctx.agents.create({ sessionId: id, meta: { cwd: h.directory } });
  const release = Promise.withResolvers<void>();
  const dispose = t.mock.fn(async () => { await release.promise; await writer.dispose(); });
  const create = t.mock.method(ctx.agents, 'create', async () => ({ agent: writer.agent, dispose }));
  await sessions.createRoot(id, h.directory, h.signals.signal);
  create.mock.restore();
  await mountWorkspace(h, { deleteReleaseTimeoutMs: 50 });
  try {
    await assert.rejects(ctx.workspaceRegistry.deleteSession(id), { name: 'WorkspaceSessionReleaseTimeoutError' });
    assert.throws(() => sessions.begin(id), /stopped/);
  } finally { release.resolve(); }
  await sessions.dispose();
  assert.deepEqual(await ctx.workspaceRegistry.deleteSession(id), [id]);
  assert.equal(dispose.mock.callCount(), 1);
});

test('an old owner stays stopped while deletion waits for a different holder', { timeout: 10000 }, async t => {
  const { h, owner, ctx, registry, local, request, gates } = await setup(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  ctx.on('workspace/session-stop', async () => {
    entered.resolve();
    await release.promise;
    await h.handles[0]!.dispose();
  });
  const deleting = registry.deleteSession(owner.id);
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal((await local.startRunFromUi({ ...request('late'), sessionId: owner.id })).ok, false);
    assert.equal(gates.size, 0);
  } finally {
    release.resolve();
    await deleting;
  }
});

test('confirmed deletion survives disk reload and allows a new instance with the same ID', async t => {
  const { h, owner, ctx, registry, local, request, gates, dispatch } = await setup(t);
  const id = await dispatch();
  gates.get(owner.id)!.resolve('original');
  await t.waitFor(() => assert.equal(local.tracker.get(id)?.phase, 'completed'));
  await h.idle(owner);
  local.sessionContext.writeBrief(owner.id, 'old.md', 'private', { source: 'manual' });
  ctx.on('workspace/session-stop', () => h.handles[0]!.dispose());
  await registry.deleteSession(owner.id);
  local.tracker.flushToDisk();
  const { LocalAgentRunTracker } = await import('../src/adapter/dsh/local-agent-tracker.ts');
  const cold = new LocalAgentRunTracker({ storagePath: join(h.directory, 'state', 'local-agent-runs.json') });
  try { assert.equal(cold.get(id)?.canResume, false); } finally { await cold.dispose(); }
  const replacement = await ctx.agents.create({ sessionId: owner.id, meta: { cwd: h.directory } });
  h.handles.push(replacement);
  assert.notEqual(replacement.agent.session.header.createdAt, owner.session.header.createdAt);
  assert.equal(local.tracker.getForSession(owner.id, id), undefined);
  assert.equal(local.sessionContext.readBrief(owner.id, 'old.md'), undefined);
  assert.equal((await local.resumeRunFromUi(id, 'GATE:old')).ok, false);
  const cwd = join(h.directory, 'project');
  await (await import('node:fs/promises')).mkdir(cwd);
  const result = await local.startRunFromUi({ ...request('fresh'), sessionId: owner.id, cwd });
  assert.equal(result.ok, true, JSON.stringify(result));
  await t.waitFor(() => assert.ok(gates.has('fresh')));
  gates.get('fresh')!.resolve('new');
});

test('changing the DSH store cannot reconnect a prior thread or its private materials', async t => {
  const { h, owner, local, router, cfg, discovery, gates, dispatch } = await setup(t);
  const id = await dispatch();
  gates.get(owner.id)!.resolve('original');
  await t.waitFor(() => assert.equal(local.tracker.get(id)?.phase, 'completed'));
  await h.idle(owner);
  local.sessionContext.writeBrief(owner.id, 'old.md', 'private', { source: 'manual' });
  await router.stop();
  const fresh = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => fresh.close());
  fresh.handles.push(await fresh.ctx.agents.create({ sessionId: owner.id, meta: { cwd: h.directory } }));
  await mountWorkspace(fresh);
  let calls = 0;
  const second = new TeamRouter(fresh.ctx, { routing: createVolatile(cfg), stateDir: join(h.directory, 'state') } as never, {
    localAgentDiscovery: discovery,
    localAgentRunner: async () => { calls++; return { response: 'unexpected', durationMs: 1 }; },
  });
  await second.start();
  t.after(() => second.stop());
  const tools = second.localAgents;
  assert.equal((await tools.resumeRunFromUi(id, 'follow up')).ok, false);
  assert.equal(tools.tracker.get(id)?.canResume, false);
  assert.equal(tools.tracker.getForSession(owner.id, id), undefined);
  assert.equal(tools.tracker.turnResultForSession(owner.id, id), undefined);
  assert.equal(tools.sessionContext.readBrief(owner.id, 'old.md'), undefined);
  assert.equal(calls, 0);
});

test('legacy evidence remains readable to the workbench but cannot authorize a thread or cold write', async t => {
  const { h, owner, ctx, local, dispatch, gates, router } = await setup(t);
  const runId = await dispatch();
  gates.get(owner.id)!.resolve('history only');
  await t.waitFor(() => assert.equal(local.tracker.get(runId)?.phase, 'completed'));
  await h.idle(owner);
  await router.stop();
  const { readFile, writeFile } = await import('node:fs/promises');
  const path = join(h.directory, 'state', 'local-agent-runs.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  const detail = join(path + '.runs', manifest.runs.find(row => row.runId === runId).file);
  const record = JSON.parse(await readFile(detail, 'utf8'));
  assert.equal(record.binding.header.id, owner.id);
  assert.equal('binding' in record.snapshot, false);
  delete record.binding;
  await writeFile(detail, JSON.stringify(record));
  const { LocalAgentRunTracker } = await import('../src/adapter/dsh/local-agent-tracker.ts');
  const restored = new LocalAgentRunTracker({ storagePath: path });
  const lifecycle = new WorkspaceSessionWork(ctx, h.signals.signal);
  restored.bindSessions(lifecycle);
  try {
    assert.equal(restored.get(runId)?.resumeBlocked, 'legacy_unverified');
    assert.equal(restored.get(runId)?.canResume, false);
    assert.equal(restored.turnResult(runId, 1)?.response, 'history only');
    assert.equal(restored.prepareResume(runId, 'retry'), undefined);
    assert.throws(() => restored.checkWriteOwner(runId, lifecycle.bindings.capture(owner.id)), /target_write_denied/);
  } finally { await restored.dispose(); }
});
