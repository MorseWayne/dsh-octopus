import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeTitle, SESSION_PATH } from '../src/core/agent-sessions.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { createCodexAdapter, editCodexSession } from '../src/adapter/agents/codex-adapter.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { manageSession, sessionsRoute } from '../src/adapter/dsh/agent-sessions.ts';

const task = { background: true, category: 'scout', readOnly: true, description: '测试标题',
  sessionId: 'owner', cwd: '/repo', agent: 'codex', prompt: 'private prompt' };
const registry = new AgentAdapterRegistry();
const config = createDefaultLocalAgentsConfig();
const signal = new AbortController().signal;

test('normalize titles without overriding a configurable empty prefix', () => {
  assert.equal(nativeTitle('  修复\n  登录 '), '🐙 修复 登录');
  assert.equal(nativeTitle('🐙 修复 登录'), '🐙 修复 登录');
  assert.equal(nativeTitle('x', parseLocalAgentsConfig({ ...config, codexTitlePrefix: '' }).codexTitlePrefix), 'x');
  assert.throws(() => parseLocalAgentsConfig({ ...config, codexTitlePrefix: 'a\nb' }));
});

test('older bound sessions retain history across restart, local edits, reloading and explicit deletion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'runs.json');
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
  await manageSession({ action: 'forget', runId: cold.runId, turn: 1 }, tracker, registry, config, signal);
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
