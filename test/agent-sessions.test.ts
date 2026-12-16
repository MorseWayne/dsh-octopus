import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isSessionSafelyDeletable, nativeTitle, sessionSummary, SESSION_PATH } from '../src/core/agent-sessions.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { createCodexAdapter, editCodexSession } from '../src/adapter/agents/codex-adapter.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentRunStore } from '../src/adapter/dsh/local-agent-run-store.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { localAgentStreamRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { runDetailPath } from './run-store-fixture.ts';
import { manageSession, sessionsRoute } from '../src/adapter/dsh/agent-sessions.ts';

const task = { background: true, category: 'scout', readOnly: true, description: '测试标题',
  sessionId: 'owner', cwd: '/repo', agent: 'codex', prompt: 'private prompt' };
const registry = new AgentAdapterRegistry();
const config = createDefaultLocalAgentsConfig();
// Never contact the developer's interactive CLI for synthetic thread IDs.
config.agents.codex.command = '/missing/octopus-fixture';
const signal = new AbortController().signal;

function storage(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'oct-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'runs.json');
}

function turnDir(path: string, id: string) {
  return join(path + '.turns', createHash('sha256').update(id).digest('hex'));
}

function checkBytes(tracker: LocalAgentRunTracker, path: string, id: string) {
  const row = tracker.sessions().find(row => row.runId === id)!;
  const runBytes = statSync(runDetailPath(path, id)).size;
  const dir = turnDir(path, id);
  const turnsBytes = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
  assert.equal(row.runBytes, runBytes);
  assert.equal(row.turnsBytes, turnsBytes);
  assert.equal(row.storageBytes, runBytes + turnsBytes);
  return row;
}

test('session metadata handles zero, invalid and mixed token counters and remains usable as a map callback', () => {
  const tracker = new LocalAgentRunTracker();
  const run = { ...tracker.get(tracker.start(task))!, startedAt: 100, finishedAt: 350,
    usage: { inputTokens: 20, input_tokens: 20, output_tokens: 7, cachedReadTokens: 4, cached_write_tokens: 1, thoughtTokens: 3 } };
  const [row] = [run].map(sessionSummary);
  assert.equal(row!.createdAt, 100);
  assert.equal(row!.durationMs, 250);
  assert.equal(row!.totalTokens, 35);
  assert.equal(row!.storageBytes, undefined);
  const explicit = sessionSummary({ ...run, durationMs: 0, usage: { ...run.usage, totalTokens: 0 } }, { runBytes: 11, turnsBytes: 9 });
  assert.equal(explicit.durationMs, 0);
  assert.equal(explicit.totalTokens, 0);
  assert.equal(explicit.storageBytes, 20);
  assert.equal(sessionSummary({ ...run, usage: { total_tokens: 12, inputTokens: 5 } }).totalTokens, 12);
  const invalid = sessionSummary({ ...run, startedAt: -1, durationMs: NaN, usage: { inputTokens: '4', outputTokens: -1, totalTokens: Infinity } });
  assert.equal(invalid.createdAt, undefined);
  assert.equal(invalid.durationMs, undefined);
  assert.equal(invalid.totalTokens, undefined);
  assert.equal(sessionSummary({ ...run, finishedAt: 99 }).durationMs, undefined);
  const safe = { live: false, pending: false, activeWorktree: false };
  assert.equal(isSessionSafelyDeletable(safe), true);
  for (const key of Object.keys(safe)) assert.equal(isSessionSafelyDeletable({ ...safe, [key]: true }), false);
});

test('normalize titles without overriding a configurable empty prefix', () => {
  assert.equal(nativeTitle('  修复\n  登录 '), '🐙 修复 登录');
  assert.equal(nativeTitle('🐙 修复 登录'), '🐙 修复 登录');
  assert.equal(nativeTitle('x', parseLocalAgentsConfig({ ...config, codexTitlePrefix: '' }).codexTitlePrefix), 'x');
  assert.throws(() => parseLocalAgentsConfig({ ...config, codexTitlePrefix: 'a\nb' }));
});

test('older bound sessions retain history across restart, local edits, reloading and explicit deletion', async t => {
  const storagePath = storage(t);
  let tracker = new LocalAgentRunTracker({ storagePath });
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed', threadId: 't0', response: 'private answer' });
  for (let i = 1; i <= 43; i++) {
    const id = tracker.start({ ...task, agent: 'agy' });
    tracker.finish(id, { phase: 'completed', threadId: 't' + i });
  }
  assert.equal(tracker.list().length, 40);
  assert.equal(tracker.get(runId), undefined);
  assert.equal(statSync(storagePath).mode & 0o777, 0o600);
  tracker = new LocalAgentRunTracker({ storagePath });
  assert.equal(tracker.sessions().length, 44);
  assert.doesNotMatch(JSON.stringify(tracker.sessions()), /private/);
  const target = { runId, turn: 1 };
  await manageSession({ ...target, action: 'rename', title: 'new', native: false }, tracker, registry, config, signal);
  await manageSession({ ...target, action: 'archive' }, tracker, registry, config, signal);
  assert.equal(tracker.get(runId), undefined);
  tracker = new LocalAgentRunTracker({ storagePath });
  const row = tracker.sessions().find(r => r.runId === runId)!;
  assert.equal(row.title, 'new');
  assert.equal(row.archived, true);
  await manageSession({ ...target, action: 'open' }, tracker, registry, config, signal);
  assert.equal(tracker.get(runId)?.sessionId, 'owner');
  assert.equal(tracker.get(runId)?.description, task.description);
  assert.equal(tracker.get(runId)?.threadId, 't0');
  assert.equal(tracker.turnResult(runId, 1)?.response, 'private answer');
  assert.equal(tracker.prepareResume(runId, 'no'), undefined);
  await manageSession({ ...target, action: 'restore' }, tracker, registry, config, signal);
  assert.equal(tracker.prepareResume(runId, 'yes')?.turn, 2);
  await assert.rejects(manageSession({ ...target, action: 'archive', turn: 2 }, tracker, registry, config, signal));
  tracker.finish(runId, { phase: 'completed', response: 'continued' }, 2);
  await assert.rejects(manageSession({ ...target, action: 'forget' }, tracker, registry, config, signal));
  await manageSession({ ...target, action: 'forget', turn: 2 }, tracker, registry, config, signal);
  const cold = tracker.sessions().find(r => !tracker.get(r.runId))!;
  const detail = runDetailPath(storagePath, cold.runId);
  assert.ok(existsSync(turnDir(storagePath, cold.runId)));
  await manageSession({ action: 'forget', runId: cold.runId, turn: 1 }, tracker, registry, config, signal);
  assert.ok(!existsSync(detail));
  assert.ok(!existsSync(turnDir(storagePath, cold.runId)));
  tracker = new LocalAgentRunTracker({ storagePath });
  assert.equal(tracker.sessions().length, 42);
  assert.ok(!tracker.sessions().some(r => [runId, cold.runId].includes(r.runId)));
});

test('session route refuses arbitrary native ids, cross-origin actions, missing threads and stale turns', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ ...task, accountId: 'managed' });
  tracker.finish(runId, { phase: 'completed', threadId: 'bound' });
  const commands: string[] = [];
  const adapters = new AgentAdapterRegistry([{ ...createCodexAdapter(), async manageSession(req) {
    assert.equal(req.threadId, 'bound');
    assert.equal(req.accountId, 'managed');
    commands.push(req.action);
    if (req.action === 'sync') return { name: '🐙 已修改' };
    if (req.action === 'rename') throw new Error('private failure');
    return {};
  } }]);
  const local = createDefaultLocalAgentsConfig();
  local.agents.codex.command = process.execPath;
  const route = sessionsRoute((input, signal) => input.action === 'list' ? Promise.resolve({ sessions: tracker.sessions() }) :
    manageSession(input, tracker, adapters, local, signal));
  const origin = 'https://octopus.test';
  const post = (body: unknown, source = origin) => route.fetch(new Request(origin + '/' + SESSION_PATH, {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const action = { runId, turn: 1, action: 'sync' };
  assert.equal((await post(action, 'https://other.test')).status, 403);
  assert.equal((await post({ ...action, threadId: 'private' })).status, 400);
  assert.equal((await post({ ...action, turn: 3 })).status, 409);
  assert.equal((await post({ ...action, runId: 'lar-000000000000' })).status, 409);
  assert.equal(commands.length, 0);
  assert.equal((await post(action)).status, 200);
  assert.equal(tracker.get(runId)?.sessionTitle, '已修改');
  const failure = await post({ ...action, action: 'rename', title: 'other', native: true });
  assert.equal(failure.status, 409);
  assert.doesNotMatch(await failure.text(), /private/);
  assert.equal(tracker.get(runId)?.sessionTitle, '已修改');
  await post({ ...action, action: 'nativeArchive' });
  assert.equal(tracker.get(runId)?.sessionArchived, true);
  await post({ ...action, action: 'nativeRestore' });
  assert.equal(tracker.get(runId)?.sessionArchived, false);
  assert.deepEqual(commands, ['sync', 'rename', 'archive', 'restore']);
});

test('Codex sync fills only empty names and never starts a turn or scans unrelated threads', async () => {
  const calls: string[] = [];
  let thread = { id: 'bound', name: '' };
  const rpc = { async call(method: string, params: Record<string, unknown>) {
    calls.push(method);
    assert.equal(params.threadId, 'bound');
    if (method === 'thread/name/set') thread.name = String(params.name);
    return { thread };
  } } as Parameters<typeof editCodexSession>[0];
  const req = { command: '', signal, threadId: 'bound', action: 'sync' as const, name: '🐙 task' };
  await editCodexSession(rpc, req);
  assert.equal(thread.name, req.name);
  thread.name = 'manual';
  assert.deepEqual(await editCodexSession(rpc, req), { name: 'manual' });
  thread = { id: 'different', name: '' };
  await assert.rejects(editCodexSession(rpc, { ...req, action: 'archive' }));
  assert.deepEqual(calls, ['thread/read', 'thread/name/set', 'thread/read', 'thread/read']);
});

test('mixed hot and cold batches publish once, backfill old manifests, and reclaim exact bytes', async t => {
  const storagePath = storage(t);
  let tracker = new LocalAgentRunTracker({ storagePath });
  const cold = tracker.start({ ...task, agent: 'opencode' });
  tracker.finish(cold, { phase: 'completed', response: '🐙'.repeat(100), threadId: 'bound' });
  const first = checkBytes(tracker, storagePath, cold);
  tracker.prepareResume(cold, '再次');
  tracker.finish(cold, { phase: 'completed', response: '回答', durationMs: 123, usage: { totalTokens: 999 } });
  assert.ok(checkBytes(tracker, storagePath, cold).turnsBytes! > first.turnsBytes!);
  for (let i = 0; i < 39; i++) {
    const id = tracker.start(task);
    tracker.finish(id, { phase: 'completed' });
  }
  const hot = tracker.start({ ...task, agent: 'opencode' });
  tracker.finish(hot, { phase: 'completed', response: 'hello' });
  assert.equal(tracker.get(cold), undefined);
  const cached = checkBytes(tracker, storagePath, cold);
  assert.equal(cached.createdAt, first.createdAt);
  assert.equal(cached.durationMs, 123);
  assert.equal(cached.totalTokens, 999);
  const manifest = JSON.parse(readFileSync(storagePath, 'utf8'));
  const entry = manifest.runs.find((item: { runId: string }) => item.runId === cold);
  assert.deepEqual(entry.savedSession, JSON.parse(JSON.stringify(cached)));
  for (const key of ['createdAt', 'durationMs', 'totalTokens', 'storageBytes', 'turnsBytes', 'runBytes']) delete entry.savedSession[key];
  writeFileSync(storagePath, JSON.stringify(manifest));
  tracker = new LocalAgentRunTracker({ storagePath });
  assert.equal(tracker.get(cold), undefined);
  assert.deepEqual(checkBytes(tracker, storagePath, cold), cached);
  checkBytes(tracker, storagePath, hot);
  const rows = tracker.sessions();
  for (const suffix of ['.runs', '.turns']) renameSync(storagePath + suffix, storagePath + suffix + '.hidden');
  assert.deepEqual(tracker.sessions(), rows);
  for (const suffix of ['.runs', '.turns']) renameSync(storagePath + suffix + '.hidden', storagePath + suffix);

  const targets = [{ runId: cold, turn: 2 }, { runId: hot, turn: 1 }, { runId: cold, turn: 1 }];
  const commits = t.mock.method(LocalAgentRunStore.prototype, 'commit');
  let notifications = 0;
  tracker.subscribe(() => notifications++);
  for (const action of ['batchArchive', 'batchRestore'] as const) {
    const before = commits.mock.callCount();
    const result = await tracker.batchEditSessions(action, targets);
    assert.deepEqual(result, { batch: { action, requested: 2, succeeded: 2, skipped: [], freedBytes: 0 }, forgottenOpenCodeRunIds: [] });
    assert.equal(commits.mock.callCount(), before + 1);
    assert.equal(notifications, before + 1);
    assert.equal(tracker.get(cold), undefined);
    const restarted = new LocalAgentRunTracker({ storagePath });
    for (const id of [cold, hot]) {
      const row = checkBytes(tracker, storagePath, id);
      assert.equal(row.archived, action === 'batchArchive');
      assert.deepEqual(JSON.parse(JSON.stringify(checkBytes(restarted, storagePath, id))), JSON.parse(JSON.stringify(row)));
    }
    await tracker.batchEditSessions(action, targets);
    assert.equal(commits.mock.callCount(), before + 1);
    assert.equal(notifications, before + 1);
  }

  const details = [cold, hot].map(id => runDetailPath(storagePath, id));
  const freedBytes = [cold, hot].reduce((sum, id) => sum + checkBytes(tracker, storagePath, id).storageBytes!, 0);
  const forgotten: string[] = [];
  const adapter = createCodexAdapter();
  const adapters = new AgentAdapterRegistry([{ ...adapter, manifest: { ...adapter.manifest, id: 'opencode' },
    nativeLogin: { async load() {}, project: base => base, forget: id => forgotten.push(id) } }]);
  const result = await manageSession({ action: 'batchForget', targets, nativeCleanup: 'none' }, tracker, adapters, config, signal);
  assert.deepEqual(result.batch, { action: 'batchForget', requested: 2, succeeded: 2, skipped: [], freedBytes,
    nativeCleanup: { archived: 0, deleted: 0, failed: 0, unsupported: 0, skipped: 1 } });
  assert.deepEqual(forgotten, [cold, hot]);
  assert.equal(commits.mock.callCount(), 3);
  assert.equal(notifications, 3);
  for (const path of [...details, turnDir(storagePath, cold), turnDir(storagePath, hot)]) assert.ok(!existsSync(path));
  assert.equal(readdirSync(storagePath + '.runs').length, 39);
  assert.equal(readdirSync(storagePath + '.turns').length, 39);
  assert.equal(result.sessions.length, 39);
  assert.equal(new LocalAgentRunTracker({ storagePath }).sessions().length, 39);
});

test('batch actions protect live, pending, locked, pinned and stale sessions, preserving the first target', async () => {
  const tracker = new LocalAgentRunTracker();
  const done = (input = task) => {
    const id = tracker.start(input);
    tracker.finish(id, { phase: 'completed' });
    return id;
  };
  const live = tracker.start(task);
  const pending = done();
  tracker.enqueuePrompt(pending, { prompt: 'waiting' });
  const tree = { repoRoot: '/repo', path: '/tree', branch: 'topic', baseBranch: 'main', baseCommit: 'abc', status: 'active' as const };
  const active = done();
  tracker.updateWorktree(active, tree);
  const publishing = done();
  tracker.updateWorktree(publishing, { ...tree, mergeCommit: 'pending' });
  const pinned = done();
  const release = tracker.pinImages(pinned, []);
  const stale = done();
  const busy = done();
  const ok = done();
  const lock = Promise.withResolvers<void>();
  const edit = tracker.editSession(busy, 1, async () => { await lock.promise; return { result: true }; });
  const ids = ['missing', busy, stale, live, pending, publishing, active, pinned, ok];
  const targets = [...ids.map(runId => ({ runId, turn: runId === stale ? 2 : 1 })), { runId: stale, turn: 1 }];
  const common = ['missing', 'busy', 'stale', 'live', 'pending', 'pending'];
  for (const action of ['batchArchive', 'batchRestore', 'batchForget'] as const) {
    const { batch } = await tracker.batchEditSessions(action, targets);
    const reasons = action === 'batchForget' ? [...common, 'active_worktree', 'busy'] : common;
    assert.deepEqual(batch, { action, requested: ids.length, succeeded: ids.length - reasons.length,
      skipped: reasons.map((reason, i) => ({ runId: ids[i], reason })), freedBytes: 0 });
    assert.equal(tracker.get(active)?.sessionArchived, action === 'batchArchive');
    assert.equal(tracker.get(stale)?.sessionArchived, undefined);
  }
  assert.equal(tracker.get(ok), undefined);
  for (const id of ids.slice(1, -1)) assert.ok(tracker.get(id));
  release();
  lock.resolve();
  assert.equal(await edit, true);
});

test('failed batch publication leaves files, cache and memory unchanged and sends no notifications', async t => {
  const storagePath = storage(t);
  const tracker = new LocalAgentRunTracker({ storagePath });
  const targets = [1, 2].map(() => {
    const runId = tracker.start(task);
    tracker.finish(runId, { phase: 'completed', response: 'answer' });
    return { runId, turn: 1 };
  });
  const original = tracker.sessions();
  const files = readdirSync(storagePath + '.runs').sort();
  let notifications = 0;
  tracker.subscribe(() => notifications++);
  renameSync(storagePath, storagePath + '.original');
  mkdirSync(storagePath);
  for (const action of ['batchArchive', 'batchForget'] as const) {
    await assert.rejects(tracker.batchEditSessions(action, targets));
    assert.deepEqual(tracker.sessions(), original);
    assert.deepEqual(readdirSync(storagePath + '.runs').sort(), files);
    assert.equal(readdirSync(storagePath + '.turns').length, 2);
    assert.equal(notifications, 0);
  }
  rmSync(storagePath, { recursive: true });
  renameSync(storagePath + '.original', storagePath);
  assert.equal((await tracker.batchEditSessions('batchForget', targets)).batch.succeeded, 2);
  assert.deepEqual(readdirSync(storagePath + '.runs'), []);
  assert.deepEqual(readdirSync(storagePath + '.turns'), []);
});

test('session HTTP dispatch validates strict batches up to 500 targets and 65536 bytes', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed' });
  const tools = new LocalAgentTools({ logger: { warn() {} } } as never,
    { config: createDefaultRoutingConfig, root: () => true }, { tracker });
  const route = sessionsRoute(tools.routeActions().sessions!);
  const origin = 'https://octopus.test';
  const post = (body: unknown, length?: number) => route.fetch(new Request(origin + '/' + SESSION_PATH, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body).padEnd(length ?? 0),
  }));
  const target = { runId, turn: 1 };
  const targets = Array.from({ length: 500 }, (_, i) => i ? { runId: 'lar-' + i.toString(16).padStart(12, '0'), turn: 1 } : target);
  const batch = { action: 'batchArchive', targets };
  for (const invalid of [
    { ...batch, targets: [] }, { ...batch, targets: [...targets, target] }, { ...batch, runId },
    { ...batch, targets: [{ ...target, turn: 0 }] }, { ...batch, targets: [{ ...target, runId: '../../run' }] },
    { ...batch, targets: [{ ...target, threadId: 'private' }] }, { action: 'batchRename', targets },
  ]) assert.equal((await post(invalid)).status, 400);
  assert.equal((await post(batch, 65537)).status, 400);
  assert.equal((await post({ action: 'list' }, 1025)).status, 400);
  assert.equal(tracker.get(runId)?.sessionArchived, undefined);
  const response = await post(batch, 65536);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.batch.requested, 500);
  assert.equal(body.batch.succeeded, 1);
  assert.equal(body.batch.skipped.length, 499);
  assert.equal(body.sessions[0].archived, true);
  for (const action of ['batchRestore', 'batchForget']) {
    const result = await post({ action, targets });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).batch.succeeded, 1);
  }
  assert.deepEqual(tracker.sessions(), []);
});

test('one batch notification refreshes a scoped delta list and the second run detail stream', async t => {
  const tracker = new LocalAgentRunTracker();
  const targets = ['other', 'owner'].map(sessionId => {
    const runId = tracker.start({ ...task, sessionId });
    tracker.finish(runId, { phase: 'completed' });
    return { runId, turn: 1 };
  });
  const stream = localAgentStreamRoute(tracker);
  const read = async (query: string) => {
    const response = await stream.fetch(new Request('http://fixture/api/octopus/runs/stream?delta=1&' + query));
    const reader = response.body!.getReader();
    t.after(() => reader.cancel());
    await reader.read();
    return async () => new TextDecoder().decode((await reader.read()).value);
  };
  const list = await read('sessionId=owner');
  const detail = await read('runId=' + targets[1]!.runId);
  await tracker.batchEditSessions('batchForget', targets);
  assert.match(await list(), /event: snapshot\ndata: {"runs":\[\]}/);
  assert.match(await detail(), /event: not_found/);
});

test('a batch supersedes streaming persistence without losing an unrelated dirty run', async t => {
  const storagePath = storage(t);
  const tracker = new LocalAgentRunTracker({ storagePath });
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed', response: 'old' });
  const other = tracker.start(task);
  const original = LocalAgentRunStore.prototype.commitAsync;
  const flushed = Promise.withResolvers<void>();
  t.mock.method(LocalAgentRunStore.prototype, 'commitAsync', async function (this: LocalAgentRunStore,
    ...args: Parameters<typeof original>) {
    const pending = original.apply(this, args);
    try {
      const result = await tracker.batchEditSessions('batchForget', [{ runId, turn: 1 }]);
      assert.equal(result.batch.succeeded, 1);
      const outcome = await pending;
      assert.ok(outcome.superseded);
      flushed.resolve();
      return outcome;
    } catch (error) { flushed.reject(error); throw error; }
  });
  tracker.updateMeta(runId, { usage: { totalTokens: 17 } });
  tracker.appendEvent(other, 'message', 'unrelated event');
  await t.waitFor(() => assert.ok(!tracker.get(runId)), { timeout: 3000 });
  await flushed.promise;
  tracker.flushToDisk();
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.get(runId), undefined);
  assert.ok(!existsSync(turnDir(storagePath, runId)));
  assert.equal(fresh.get(other)?.events.at(-1)?.summary, 'unrelated event');
  assert.equal(readdirSync(storagePath + '.runs').length, 1);
});

test('a batch after a failed legacy migration persists the other legacy runs in the same manifest', async t => {
  const storagePath = storage(t);
  const memory = new LocalAgentRunTracker();
  const ids = [1, 2].map(() => {
    const id = memory.start(task);
    memory.finish(id, { phase: 'completed' });
    return id;
  });
  writeFileSync(storagePath, JSON.stringify({ version: 1, runs: memory.list() }));
  writeFileSync(storagePath + '.runs', 'blocked');
  const tracker = new LocalAgentRunTracker({ storagePath });
  rmSync(storagePath + '.runs');
  const { batch } = await tracker.batchEditSessions('batchForget', [{ runId: ids[0]!, turn: 1 }]);
  assert.equal(batch.succeeded, 1);
  assert.equal(batch.freedBytes, 0);
  assert.deepEqual(new LocalAgentRunTracker({ storagePath }).sessions().map(row => row.runId), [ids[1]]);
});

test('route skips an occupied checkout and acquires shared repository keys once per batch', { timeout: 5000 }, async t => {
  const tracker = new LocalAgentRunTracker();
  const repoRoot = mkdtempSync(join(tmpdir(), 'oct-session-lock-'));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const targets = ['one', 'two', 'unrelated'].map(branch => {
    const runId = tracker.start({ ...task, ...(branch !== 'unrelated' && { worktree: {
      path: join(repoRoot, branch), repoRoot, branch, baseBranch: 'main', baseCommit: 'abc', status: 'active' as const,
    } }) });
    tracker.finish(runId, { phase: 'completed', threadId: branch });
    return { runId, turn: 1 };
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const adapterRegistry = new AgentAdapterRegistry([{ ...createCodexAdapter(), async manageSession() {
    entered.resolve();
    await release.promise;
    return {};
  } }]);
  const routing = createDefaultRoutingConfig();
  routing.localAgents = createDefaultLocalAgentsConfig();
  routing.localAgents.agents.codex.command = process.execPath;
  const tools = new LocalAgentTools({ logger: { warn() {} } } as never, { config: () => routing, root: () => true },
    { tracker, adapterRegistry });
  const sessions = tools.routeActions().sessions!;
  const sync = sessions({ action: 'sync', ...targets[0]! }, signal);
  try {
    await Promise.race([entered.promise, sync]);
    const { batch } = await sessions({ action: 'batchArchive', targets }, signal);
    assert.deepEqual(batch?.skipped, targets.slice(0, 2).map(({ runId }) => ({ runId, reason: 'busy' })));
    assert.equal(batch?.succeeded, 1);
  } finally { release.resolve(); await sync; }
  const { batch } = await sessions({ action: 'batchArchive', targets: targets.slice(0, 2) }, signal);
  assert.equal(batch?.succeeded, 2);
});

test('only forget actions accept boolean force, with safe defaults and bounded cancellation', async t => {
  const tracker = new LocalAgentRunTracker();
  const tools = new LocalAgentTools({ logger: { warn() {} } } as never,
    { config: createDefaultRoutingConfig, root: () => true }, { tracker });
  const route = sessionsRoute(tools.routeActions().sessions!);
  const origin = 'https://octopus.test';
  const post = (body: unknown) => route.fetch(new Request(origin + '/' + SESSION_PATH, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const runId = tracker.start(task);
  const target = { runId, turn: 1 };
  const targets = [target];
  const batch = { action: 'batchForget', targets };
  tracker.enqueuePrompt(runId, { prompt: 'queued' });
  let cancelled = 0;
  tracker.setCancel(runId, () => { cancelled++; });
  for (const action of ['batchArchive', 'batchRestore'])
    assert.equal((await post({ action, targets, force: true })).status, 400);
  for (const force of [0, 'true', null]) {
    assert.equal((await post({ ...batch, force })).status, 400);
    assert.equal((await post({ action: 'forget', ...target, force })).status, 400);
  }
  for (const request of [batch, { ...batch, force: false }])
    assert.deepEqual((await (await post(request)).json()).batch.skipped, [{ runId, reason: 'live' }]);
  assert.equal((await post({ ...target, action: 'forget', turn: 2, force: true })).status, 409);
  const release = tracker.pinImages(runId, []);
  assert.deepEqual((await (await post({ ...batch, force: true })).json()).batch.skipped, [{ runId, reason: 'busy' }]);
  release();
  assert.equal(cancelled, 0);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = post({ ...batch, force: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(tracker.get(runId)?.queuedPrompts, undefined);
  t.mock.timers.tick(10_000);
  assert.deepEqual((await (await pending).json()).batch, {
    action: 'batchForget', requested: 1, succeeded: 0, skipped: [{ runId, reason: 'live' }],
    freedBytes: 0, freedWorktrees: 0,
  });
  assert.ok(tracker.get(runId));
  tracker.finish(runId, { phase: 'killed' });
  assert.deepEqual(await (await post({ action: 'forget', ...target, force: true })).json(), { sessions: [] });
});

test('force holds session locks through cleanup, isolates failures and only forgets committed OpenCode logins', async () => {
  const tracker = new LocalAgentRunTracker();
  const targets = [1, 2].map(() => {
    const runId = tracker.start({ ...task, agent: 'opencode' });
    tracker.finish(runId, { phase: 'completed' });
    return { runId, turn: 1 };
  });
  const forgotten: string[] = [];
  const adapter = createCodexAdapter();
  const adapters = new AgentAdapterRegistry([{ ...adapter, manifest: { ...adapter.manifest, id: 'opencode' },
    nativeLogin: { async load() {}, project: base => base, forget: id => forgotten.push(id) } }]);
  const result = await manageSession({ action: 'batchForget', targets, force: true }, tracker, adapters, config, signal, undefined, {
    async cancelAndWait() { throw new Error('unexpected cancellation'); },
    async removeWorktree(run) {
      assert.ok(tracker.get(run.runId));
      assert.equal(tracker.prepareResume(run.runId, 'race'), undefined);
      assert.equal((await tracker.batchEditSessions('batchForget', targets)).batch.succeeded, 0);
      if (run.runId === targets[0]!.runId) throw new Error('filesystem failure');
      return { removed: false };
    },
  });
  assert.deepEqual(result.batch?.skipped, [{ runId: targets[0]!.runId, reason: 'worktree_failed' }]);
  assert.equal(result.batch?.succeeded, 1);
  assert.deepEqual(forgotten, [targets[1]!.runId]);
  assert.equal(result.sessions[0]?.runId, targets[0]!.runId);
});

test('force rechecks image pins before publishing the whole batch', async () => {
  const tracker = new LocalAgentRunTracker();
  const targets = [1, 2].map(() => {
    const runId = tracker.start(task);
    tracker.finish(runId, { phase: 'completed' });
    return { runId, turn: 1 };
  });
  let release: (() => void) | undefined;
  const { batch } = await tracker.batchEditSessions('batchForget', targets, undefined, {
    async cancelAndWait() { return false; },
    async removeWorktree(run) {
      if (run.runId === targets[1]!.runId) release = tracker.pinImages(targets[0]!.runId, []);
      return { removed: false };
    },
  });
  assert.deepEqual(batch.skipped, [{ runId: targets[0]!.runId, reason: 'busy' }]);
  assert.equal(batch.succeeded, 1);
  assert.ok(tracker.get(targets[0]!.runId));
  release?.();
});
