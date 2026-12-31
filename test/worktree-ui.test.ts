import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, DEFAULT_WORKTREE_AUTO_CLEAN_DAYS } from '../src/core/local-agents.ts';
import type { WorktreeStorageItem, WorktreeStorageSnapshot } from '../src/core/local-agent-runs.ts';
import { cleanupWorktrees, createWorktreeStorageView, fetchWorktreeStorage, reconcileWorktrees, reviewWorktreeCleanup } from '../src/ui/local-agent-runs-client.ts';
import { routingConfigToDraft, routingDraftIssue, routingDraftToConfig } from '../src/ui/routing-editor.ts';
import {
  formatStorageBytes, groupWorktreeStorageItems, matchesStorageFilter, needsDeleteConfirmation,
} from '../src/ui/worktree-storage.ts';

const snapshot: WorktreeStorageSnapshot = {
  baseDir: '/worktrees', totalCount: 0, totalBytes: 0, safeCleanCount: 0, safeCleanBytes: 0,
  pendingCount: 0, orphanCount: 0, liveCount: 0, autoCleanDays: 7, items: [], scannedAt: 1,
};

test('worktree clients use prefixed same-origin endpoints and preserve backend outcomes', async t => {
  const root = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
  const original = root.window;
  t.after(() => { if (original === undefined) delete root.window; else root.window = original; });
  root.window = { location: new URL('https://example.test/dsh/') };
  const requests: [string, string | undefined, unknown][] = [];
  let response = Response.json(snapshot);
  const fetch = t.mock.method(root, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    requests.push([url, init.method, init.body && JSON.parse(String(init.body))]);
    return response.clone();
  });
  const base = 'https://example.test/dsh/api/octopus/worktrees';
  assert.deepEqual(await fetchWorktreeStorage(), { ok: true, snapshot });
  const reconciliation = { ok: true, reconciled: 2, cleaned: ['old'], snapshot };
  response = Response.json(reconciliation);
  assert.deepEqual(await reconcileWorktrees(), reconciliation);
  assert.deepEqual(await reconcileWorktrees({ runId: 'run1', autoClean: true }), reconciliation);
  const review = { ok: true, snapshot, verdicts: [] };
  response = Response.json(review);
  assert.deepEqual(await reviewWorktreeCleanup('en'), review);
  const cleaned = { ok: true, cleaned: ['one'], freedBytes: 123, skipped: [{ id: 'two', reason: 'live' }], snapshot };
  response = Response.json(cleaned);
  assert.deepEqual(await cleanupWorktrees({ mode: 'safe' }), cleaned);
  assert.deepEqual(await cleanupWorktrees({ mode: 'selected', selections: [{ id: 'one', token: 'a'.repeat(64) }, { id: 'two', token: 'b'.repeat(64) }] }), cleaned);
  assert.deepEqual(requests, [
    [base, 'GET', undefined], [base + '/reconcile', 'POST', {}],
    [base + '/reconcile', 'POST', { runId: 'run1', autoClean: true }], [base + '/smart-cleanup', 'POST', { language: 'en' }], [base + '/cleanup', 'POST', { mode: 'safe' }],
    [base + '/cleanup', 'POST', { mode: 'selected', selections: [{ id: 'one', token: 'a'.repeat(64) }, { id: 'two', token: 'b'.repeat(64) }] }],
  ]);

  for (const request of [fetchWorktreeStorage, reconcileWorktrees, () => cleanupWorktrees({ mode: 'safe' })]) {
    for (const status of [200, 409]) {
      const error = { ok: false, error: 'busy' };
      response = Response.json(error, { status });
      assert.deepEqual(await request(), error);
    }
    response = Response.json({});
    assert.equal((await request()).ok, false);
  }
  fetch.mock.mockImplementationOnce(() => new Response('Not found', { status: 404 }));
  const calls = fetch.mock.callCount();
  assert.deepEqual(await fetchWorktreeStorage(), { ok: false, error: 'HTTP 404' });
  assert.equal(fetch.mock.callCount(), calls + 1);
  fetch.mock.mockImplementationOnce(() => { throw new Error('offline'); });
  assert.deepEqual(await fetchWorktreeStorage(), { ok: false, error: 'offline' });
});

test('auto-clean retention survives editing, including legacy defaults and disabled cleanup', () => {
  const config = createDefaultRoutingConfig();
  config.localAgents = createDefaultLocalAgentsConfig();
  delete config.localAgents.worktreeAutoCleanDays;
  const draft = routingConfigToDraft(config);
  assert.equal(draft.localAgents?.worktreeAutoCleanDays, DEFAULT_WORKTREE_AUTO_CLEAN_DAYS);
  for (const days of [0, 1, 7, 365]) {
    draft.localAgents!.worktreeAutoCleanDays = days;
    assert.equal(routingDraftToConfig(draft).localAgents?.worktreeAutoCleanDays, days);
  }
  for (const days of [-1, 366, 0.5, NaN]) {
    draft.localAgents!.worktreeAutoCleanDays = days;
    assert.equal(routingDraftIssue(draft)?.reason, 'worktreeDays');
    assert.throws(() => routingDraftToConfig(draft));
  }
});

test('storage filters and deletion confirmation follow classification and safety', () => {
  const item: WorktreeStorageItem = {
    id: 'one', path: '/worktrees/one', dirName: 'one', classification: 'empty',
    sizeBytes: 0, updatedAt: 1, hasChanges: false, safeToAutoClean: true,
  };
  assert.equal(needsDeleteConfirmation(item), false);
  assert.equal(matchesStorageFilter(item, 'safe'), true);
  for (const classification of ['pending_changes', 'diverged', 'orphan_dirty'] as const) {
    const changed = { ...item, classification, safeToAutoClean: false };
    assert.equal(matchesStorageFilter(changed, 'safe'), false);
    assert.equal(matchesStorageFilter(changed, 'orphans'), classification === 'orphan_dirty');
    assert.equal(matchesStorageFilter(changed, 'pending'), classification !== 'orphan_dirty');
    assert.equal(needsDeleteConfirmation(changed), true);
  }
  assert.equal(matchesStorageFilter({ ...item, classification: 'live' }, 'live'), true);
  assert.deepEqual([0, 1536, 2 ** 20, 3 * 2 ** 30].map(formatStorageBytes), ['0 B', '1.5 KB', '1 MB', '3 GB']);

  const grouped = groupWorktreeStorageItems([
    { ...item, id: 'orph', dirName: 'orph', classification: 'orphan_dirty', safeToAutoClean: false, sizeBytes: 500, updatedAt: 900 },
    { ...item, id: 's1-a', dirName: 's1-a', sessionId: 'sess-a', runId: 'r1', classification: 'pending_changes', safeToAutoClean: false, sizeBytes: 100, updatedAt: 200 },
    { ...item, id: 's2-a', dirName: 's2-a', sessionId: 'sess-b', runId: 'r2', repoName: 'demo-repo', classification: 'empty', sizeBytes: 200, updatedAt: 300 },
    { ...item, id: 'direct', dirName: 'direct', runId: 'r3', classification: 'live', safeToAutoClean: false, sizeBytes: 300, updatedAt: 100 },
  ], { 'sess-a': { displayTitle: '主会话 A' } }, 'zh');
  assert.deepEqual(grouped.map(g => [g.key, g.title, g.kind]), [
    ['__direct__', '工作台直派', 'direct'],
    ['sess-a', '主会话 A', 'session'],
    ['sess-b', 'demo-repo · sess-b', 'session'],
    ['__orphan__', '孤儿目录 / 未关联会话', 'orphan'],
  ]);
});

test('workbench reuses an in-flight scan and the latest display, but refreshes after tab switches', async t => {
  const root = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
  const original = root.window;
  t.after(() => { if (original === undefined) delete root.window; else root.window = original; });
  root.window = { location: new URL('https://example.test/dsh/') };
  const requests: string[] = [];
  const fetch = t.mock.method(root, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(init.method ?? '');
    if (init.method === 'POST') {
      assert.ok(url.endsWith('/worktrees/reconcile'));
      assert.deepEqual(JSON.parse(String(init.body)), { autoClean: false });
    }
    return Response.json(init.method === 'POST'
      ? { ok: true, reconciled: 1, cleaned: [], snapshot: { ...snapshot, scannedAt: 2 } } : snapshot);
  });
  const view = createWorktreeStorageView();
  assert.equal(view.cached(), undefined);
  const first = view.load();
  assert.equal(view.load(), first);
  await first;
  assert.deepEqual(view.cached(), snapshot);
  assert.equal(createWorktreeStorageView().cached(), undefined);
  const refresh = view.reconcile();
  const reopened = view.load();
  assert.equal(view.cached()?.scannedAt, 1);
  await Promise.all([refresh, reopened]);
  assert.equal(view.cached()?.scannedAt, 2);
  assert.deepEqual(requests, ['GET', 'POST']);
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: 'offline' }, { status: 500 }));
  assert.deepEqual(await view.load(), { ok: false, error: 'offline' });
  assert.equal(view.cached()?.scannedAt, 2);
  await view.load();
  assert.equal(view.cached()?.scannedAt, 1);
  assert.equal(fetch.mock.callCount(), 4);
});

test('offline UI runner rejects an explicitly empty scenario set before probing the browser', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  for (const value of ['', ' , , ']) {
    await assert.rejects(promisify(execFile)(process.execPath, ['scripts/test-ui-settings.mjs'], {
      env: { ...process.env, PATH: '', DTR_TEST_SCENARIOS: value },
    }), /DTR_TEST_SCENARIOS must select at least one scenario/);
  }
});
