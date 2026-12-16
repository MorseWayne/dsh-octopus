import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDefaultRoutingConfig, resolveRoutingConfig } from '../src/core/routing-policy.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig,
  localDiscoveryKey, parseLocalAgentsConfig, sessionStorageFor, type NativeStorage } from '../src/core/local-agents.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, NativeSessionRequest } from '../src/adapter/agents/types.ts';
import { sameRunBinding } from '../src/adapter/dsh/local-agent-inputs.ts';
import { manageSession, sessionsRoute } from '../src/adapter/dsh/agent-sessions.ts';
import { editCodexSession } from '../src/adapter/agents/codex-adapter.ts';
import { RpcError } from '../src/adapter/dsh/local-agent-codex-rpc.ts';

const signal = new AbortController().signal;
const task = { agent: 'codex', description: 'test', category: 'scout', readOnly: true, background: true };
const target = (runId: string) => ({ runId, turn: 1 });

test('routing preserves omissions, validates storage and cleanup strictly, and invalidates both discovery modes', () => {
  const raw = createDefaultLocalAgentsConfig();
  const normalized = resolveRoutingConfig({ ...createDefaultRoutingConfig(), localAgents: raw }).localAgents!;
  for (const key of ['codexSessionStorage', 'opencodeSessionStorage', 'codexAutoArchive', 'nativeCleanupOnForget']) {
    assert.ok(!Object.hasOwn(normalized, key));
    for (const bad of [null, 1, {}, 'unsafe']) assert.throws(() => parseLocalAgentsConfig({ ...raw, [key]: bad }));
  }
  for (const key of ['codexSessionStorage', 'opencodeSessionStorage']) {
    assert.equal(localDiscoveryKey({ ...raw, [key]: 'isolated' }), localDiscoveryKey(raw));
    assert.notEqual(localDiscoveryKey({ ...raw, [key]: 'shared' }), localDiscoveryKey(raw));
  }
  const config = parseLocalAgentsConfig({ ...raw, codexSessionStorage: 'isolated', opencodeSessionStorage: 'isolated',
    nativeCleanupOnForget: 'none', codexAutoArchive: false });
  assert.equal(config.nativeCleanupOnForget, 'none');
  assert.equal(config.codexAutoArchive, false);
  assert.equal(sessionStorageFor(config, 'codex'), 'isolated');
  assert.equal(sessionStorageFor(config, 'codex', 'cx-123'), 'shared');
});

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'oct-native-'));
  const cwd = join(base, 'repo'), stateDir = join(base, 'state');
  mkdirSync(cwd);
  const local = createDefaultLocalAgentsConfig();
  local.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled: false };
  local.agents.opencode = { enabled: true, command: process.execPath };
  local.agents.codex.command = process.execPath;
  const routing = { ...createDefaultRoutingConfig(), localAgents: local };
  const calls: LocalAgentExecutionRequest[] = [];
  const edits: NativeSessionRequest[] = [];
  const probes: Array<NativeStorage | undefined> = [];
  const adapters = (['codex', 'opencode', 'agy'] as const).map((id): AgentAdapter => ({
    manifest: BUILTIN_AGENT_MANIFESTS[id],
    async probe(entry, options) {
      probes.push(options?.nativeStorage);
      const model = id === 'opencode' ? 'opencode/big-pickle' : 'model';
      return { id, label: id, enabled: entry.enabled, command: process.execPath, available: true, probedAt: Date.now(),
        models: [{ id: model, label: model, efforts: [] }],
        ...(id === 'opencode' && { version: '2.5.1', declared: { loadSession: true, resume: true, fork: false, image: false, httpMcp: true } }) };
    },
    async executeTurn(req) {
      calls.push(req);
      return { durationMs: 1, response: 'ok', threadId: req.resumeThreadId ?? 'native',
        continuationMode: req.resumeThreadId ? 'resumed_thread' : 'new_thread' };
    },
    async manageSession(req) {
      edits.push(req);
      return {};
    },
  }));
  const registry = new AgentAdapterRegistry(adapters);
  const owner = { id: 'owner', session: { id: 'owner', header: { cwd } } };
  const ctx = {
    agents: { get: () => owner, list: () => [owner] },
    get: (key: string) => key === 'sandboxPolicy' ? { resolve: () => ({ sessionId: owner.id, workspaceRoot: cwd, mode: 'read-only' }) } : undefined,
    logger: { warn() {} },
  };
  const tools = new LocalAgentTools(ctx as never, { config: () => routing, root: () => true }, { adapterRegistry: registry, stateDir });
  tools.stopMaintenanceTimers();
  const tracker = tools.tracker;
  const storagePath = join(stateDir, 'local-agent-runs.json');
  t.after(() => { tracker.flushToDisk(); rmSync(base, { force: true, recursive: true }); });
  function settled(threadId: string, agent = 'codex', nativeStorage: NativeStorage = 'shared') {
    const id = tracker.start({ ...task, agent, cwd, nativeStorage });
    tracker.finish(id, { phase: 'completed', threadId });
    return id;
  }
  return { cwd, stateDir, local, registry, tools, tracker, calls, edits, probes, storagePath, settled };
}

for (const agent of ['codex', 'opencode'] as const) for (const original of ['shared', 'isolated'] as const) {
  test(agent + ' dispatch and resume pin ' + original + ' across a global toggle', async t => {
    const { local, tools, tracker, calls, probes, cwd } = fixture(t);
    const key = agent === 'codex' ? 'codexSessionStorage' : 'opencodeSessionStorage';
    local[key] = original;
    const start = await tools.startRunFromUi({ cwd, agent, category: 'scout', prompt: 'inspect' });
    assert.ok(start.ok, JSON.stringify(start));
    const { runId } = start;
    await t.waitFor(() => assert.ok(tracker.turnResult(runId, 1)));
    const snapshot = tracker.get(runId)!;
    assert.equal(snapshot.phase, 'completed', JSON.stringify(snapshot));
    assert.equal(snapshot.nativeStorage, original);
    const next = original === 'shared' ? 'isolated' : 'shared';
    local[key] = next;
    assert.equal(sameRunBinding(snapshot, { ...snapshot, nativeStorage: next }), false);
    assert.throws(() => tracker.updateMeta(runId, { nativeStorage: next } as never));
    const resume = await tools.resumeRunFromUi(runId, 'continue');
    assert.ok(resume.ok, JSON.stringify(resume));
    await t.waitFor(() => assert.ok(tracker.turnResult(runId, 2)));
    assert.equal(probes.at(-1), original);
    assert.deepEqual(calls.map(c => c.nativeStorage), [original, original]);
    assert.equal(calls[1]?.resumeThreadId, 'native');
    if (agent === 'codex') assert.deepEqual(calls.map(c => c.autoArchive), [original === 'shared', original === 'shared']);
    assert.equal(tracker.sessions()[0]?.archived, false);
  });
}

test('cold references protect a native thread, round-trip storage and route edits through the original home', async t => {
  const { tracker, storagePath, registry, local, edits, settled } = fixture(t);
  const cold = settled('shared-reference', 'codex', 'isolated');
  for (let i = 0; i < 41; i++) settled('other-' + i);
  assert.equal(tracker.get(cold), undefined);
  assert.equal(edits.length, 0);
  const hot = settled('shared-reference', 'codex', 'isolated');
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.equal(restored.sessions().find(s => s.runId === cold)?.nativeStorage, 'isolated');
  const result = await manageSession({ action: 'forget', ...target(hot) }, restored, registry, local, signal);
  assert.equal(result.nativeCleanup?.skipped, 1);
  assert.equal(edits.length, 0);
  for (const action of ['sync', 'nativeArchive', 'nativeRestore'] as const)
    await manageSession({ action, ...target(cold) }, restored, registry, local, signal);
  await manageSession({ action: 'rename', ...target(cold), title: 'title', native: true }, restored, registry, local, signal);
  const forgotten = await manageSession({ action: 'forget', ...target(cold) }, restored, registry, local, signal);
  assert.equal(forgotten.nativeCleanup?.archived, 1);
  assert.deepEqual(edits.map(e => e.action), ['sync', 'archive', 'restore', 'rename', 'archive']);
  assert.ok(edits.every(e => e.nativeStorage === 'isolated' && e.threadId === 'shared-reference'));
});

test('forget, batch and Workbench cleanup follow committed deletions, distinguish stores and tolerate failures', async t => {
  const { tracker, tools, local, registry, edits, settled, storagePath } = fixture(t);
  const sessions = tools.routeActions().sessions!;
  const retained = settled('bound', 'codex', 'isolated');
  const removed = settled('bound');
  await sessions({ action: 'archive', ...target(removed) }, signal);
  assert.equal(edits.length, 0);
  const result = await sessions({ action: 'forget', ...target(removed) }, signal);
  assert.equal(result.nativeCleanup?.archived, 1);
  assert.equal(edits[0]?.nativeStorage, 'shared');
  local.nativeCleanupOnForget = 'none';
  await sessions({ action: 'forget', ...target(retained) }, signal);
  assert.equal(edits.length, 1);
  let active = 0, peak = 0;
  const ids = Array.from({ length: 10 }, (_, i) => settled('batch-' + i));
  const live = tracker.start(task);
  const observed: boolean[] = [];
  registry.get('codex').manageSession = async req => {
    edits.push(req);
    observed.push(!new LocalAgentRunTracker({ storagePath }).get(ids[0]!));
    active++;
    peak = Math.max(active, peak);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (req.threadId === 'batch-1') throw new Error('native failure');
    if (req.threadId === 'batch-2') return { status: 'unsupported' };
    if (req.threadId === 'batch-3') return { status: 'already_missing' };
    return {};
  };
  const batch = await sessions({ action: 'batchForget', targets: [...ids.map(target), target(live)], nativeCleanup: 'delete' }, signal);
  assert.equal(batch.batch?.succeeded, 10);
  assert.equal(batch.batch?.skipped[0]?.reason, 'live');
  assert.deepEqual(batch.batch?.nativeCleanup, { archived: 0, deleted: 8, skipped: 0, unsupported: 1, failed: 1 });
  assert.ok(observed.every(Boolean));
  assert.equal(peak, 4);
  assert.equal(edits.length, 11);
  assert.ok(edits.slice(1).every(e => e.action === 'delete'));
  local.nativeCleanupOnForget = 'archive';
  const workbench = settled('workbench', 'opencode', 'isolated');
  assert.ok((await tools.routeActions().delete!(workbench)).ok);
  assert.equal(edits.at(-1)?.action, 'delete');
  assert.equal(edits.at(-1)?.nativeStorage, 'isolated');
  assert.equal(tracker.get(workbench), undefined);
  await sessions({ action: 'forget', ...target(settled('agy-native', 'agy')) }, signal);
  assert.equal(edits.at(-1)?.action, 'delete');
  assert.equal(edits.at(-1)?.threadId, 'agy-native');
});

test('strict API admits cleanup choices only for deletion and never admits native identity', async t => {
  const { tools, settled, edits } = fixture(t);
  const route = sessionsRoute(tools.routeActions().sessions!);
  const origin = 'https://host.test';
  const post = (body: object) => route.fetch(new Request(origin + route.path, { method: 'POST', body: JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json' } }));
  const item = target(settled('one'));
  for (const extra of [{ nativeCleanup: 'unsafe' }, { nativeStorage: 'isolated' }, { threadId: 'arbitrary' }])
    assert.equal((await post({ action: 'forget', ...item, ...extra })).status, 400);
  assert.equal((await post({ action: 'archive', ...item, nativeCleanup: 'none' })).status, 400);
  assert.equal((await post({ action: 'forget', ...item, nativeCleanup: 'none' })).status, 200);
  assert.equal(edits.length, 0);
  const response = await post({ action: 'batchForget', targets: [target(settled('two'))], nativeCleanup: 'delete' });
  assert.equal((await response.json()).batch.nativeCleanup.deleted, 1);
});

test('Codex native errors distinguish unsupported, absent and busy, and archived rename restores native state', async () => {
  const req = { threadId: 'one', command: '', name: 'new', signal, action: 'delete' as const };
  for (const [message, code, status] of [['unavailable', -32601, 'unsupported'], ['thread not found', -1, 'already_missing'],
    ['thread busy', -1, 'busy']] as const) {
    const rpc = { async call() { throw new RpcError(message, code); } };
    assert.equal((await editCodexSession(rpc as never, req)).status, status);
  }
  const calls: string[] = [];
  const rpc = { async call(method: string) {
    calls.push(method);
    if (calls.length === 1) throw new RpcError('thread is archived');
    return { thread: { id: 'one' } };
  } };
  await editCodexSession(rpc as never, { ...req, action: 'rename' });
  assert.deepEqual(calls, ['thread/read', 'thread/unarchive', 'thread/read', 'thread/name/set', 'thread/archive']);
});

test('handoff captures new target storage while preserving the source binding', async t => {
  const { tools, tracker, calls, local, cwd } = fixture(t);
  local.opencodeSessionStorage = 'shared';
  const source = await tools.startRunFromUi({ agent: 'opencode', cwd, category: 'scout', prompt: 'read' });
  assert.ok(source.ok);
  await t.waitFor(() => assert.ok(tracker.turnResult(source.runId, 1)));
  local.codexSessionStorage = 'isolated';
  const result = await tools.handoffRunFromUi(source.runId, { targetAgent: 'codex', model: 'model' });
  assert.ok(result.ok, JSON.stringify(result));
  await t.waitFor(() => assert.ok(tracker.turnResult(result.runId, 1)));
  assert.equal(tracker.get(source.runId)?.nativeStorage, 'shared');
  assert.equal(tracker.get(result.runId)?.nativeStorage, 'isolated');
  assert.equal(calls.at(-1)?.nativeStorage, 'isolated');
});

test('native operation timeouts and missing executables do not revert deletion', async t => {
  const { tracker, tools, registry, settled, local } = fixture(t);
  const sessions = tools.routeActions().sessions!;
  const runId = settled('timeout');
  let started: AbortSignal | undefined;
  registry.get('codex').manageSession = req => {
    started = req.signal;
    return new Promise(() => {});
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = sessions({ ...target(runId), action: 'forget' }, signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tracker.get(runId), undefined);
  t.mock.timers.tick(5000);
  assert.ok(started?.aborted);
  assert.equal((await pending).nativeCleanup?.failed, 1);
  local.agents.codex.command = '/missing/octopus-test';
  const missing = await sessions({ ...target(settled('no-cli')), action: 'forget' }, signal);
  assert.equal(missing.nativeCleanup?.failed, 1);
  assert.equal(missing.sessions.length, 0);
});

test('AGY only deletes an unreserved delegated session on the original named lease with advertised support', async t => {
  const { AcpSessionPool } = await import('../src/adapter/engines/agy/runtime/session-pool.ts');
  let indexed = true, supported = false, releases = 0;
  const requests: unknown[] = [];
  const pool = new AcpSessionPool({
    getConfig: () => ({}),
    sessionIndex: { hasNativeSession: () => indexed },
    accountProvider: {
      getAccountStates: () => [{ id: 'a', enabled: true }],
      acquireQuotaLease: async (accountId: string) => ({ accountId, release: () => releases++ }),
    },
  } as never);
  t.after(() => pool.dispose());
  Object.assign(pool, {
    assertEgressAllowed: async () => {},
    newClient: async () => ({
      client: { isRunning: true, request: (...args: unknown[]) => requests.push(args), dispose() {} },
      initResult: { agentCapabilities: { sessionCapabilities: { delete: supported } } },
    }),
  });
  const remove = () => pool.deleteDelegatedSession('a', 'thread', signal);
  assert.equal(await remove(), 'skipped');
  indexed = false;
  assert.equal(await remove(), 'unsupported');
  supported = true;
  assert.equal(await remove(), 'deleted');
  assert.deepEqual(requests, [['session/delete', { sessionId: 'thread' }, 1000]]);
  assert.equal(releases, 2);
});

test('OpenCode login catalog and leases are invalidated on mode changes; bound projections remain separate', async () => {
  const { createNativeLogin, loginPreviewCurrent } = await import('../src/adapter/engines/opencode/native-login.ts');
  const { createManagedService } = await import('../src/adapter/engines/opencode/managed-service.ts');
  const command = () => process.execPath;
  let mode: NativeStorage = 'shared';
  const login = createNativeLogin(command, () => false, undefined, createManagedService(command), () => mode);
  const base = { id: 'opencode', enabled: true, label: 'OpenCode', command: command(), version: '2.6.3',
    available: true, probedAt: Date.now(), models: [] };
  const read = login.providerReader(async (_signal, _observe, publish) => {
    publish?.(new Map([['openai/' + mode, 'openai']]));
    return { sources: [] } as never;
  });
  try {
    await read(signal);
    const original = login.project(base).models[0]!;
    assert.equal(original.id, 'openai/shared');
    const current = loginPreviewCurrent(original);
    assert.ok(current());
    mode = 'isolated';
    login.checkSettings();
    assert.equal(current(), false);
    assert.equal(login.project(base).models.length, 0);
    await read(signal);
    assert.equal(login.project(base).models[0]?.id, 'openai/isolated');
    assert.equal(login.project(base, undefined, 'shared').models.length, 0);
  } finally { login.dispose(); }
});

test('legacy unmarked cold sessions resolve to shared even with isolation enabled', async t => {
  const { tracker, storagePath, settled, local, registry, edits } = fixture(t);
  const { readFileSync, writeFileSync } = await import('node:fs');
  const id = settled('legacy');
  for (let i = 0; i < 41; i++) settled('new-' + i);
  const index = JSON.parse(readFileSync(storagePath, 'utf8'));
  const row = index.runs.find((r: { runId: string }) => r.runId === id);
  const path = join(storagePath + '.runs', row.file);
  const detail = JSON.parse(readFileSync(path, 'utf8'));
  delete row.savedSession.nativeStorage;
  delete detail.snapshot.nativeStorage;
  writeFileSync(path, JSON.stringify(detail));
  writeFileSync(storagePath, JSON.stringify(index));
  const restored = new LocalAgentRunTracker({ storagePath });
  local.codexSessionStorage = 'isolated';
  await manageSession({ ...target(id), action: 'sync' }, restored, registry, local, signal);
  assert.equal(edits[0]?.nativeStorage, 'shared');
  assert.ok(restored.openSession(id));
  await manageSession({ ...target(id), action: 'forget', nativeCleanup: 'delete' }, restored, registry, local, signal);
  assert.equal(edits[1]?.nativeStorage, 'shared');
});

test('failed local commit and rejected workbench delete perform no native cleanup', async t => {
  const { tracker, tools, settled, edits } = fixture(t);
  const { LocalAgentRunStore } = await import('../src/adapter/dsh/local-agent-run-store.ts');
  const id = settled('kept');
  const actions = tools.routeActions();
  const commit = t.mock.method(LocalAgentRunStore.prototype, 'commit', () => { throw new Error('disk full'); });
  await assert.rejects(actions.sessions!({ action: 'forget', ...target(id) }, signal), /disk full/);
  await assert.rejects(actions.delete!(id), /disk full/);
  commit.mock.restore();
  assert.equal(edits.length, 0);
  assert.ok(tracker.get(id));
});
