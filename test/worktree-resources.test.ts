import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './fixtures/agent-merge.ts';
import { sessionsRoute } from '../src/adapter/dsh/agent-sessions.ts';
import { runDetailPath } from './run-store-fixture.ts';
import { isSessionSafelyDeletable } from '../src/core/agent-sessions.ts';

type Setup = ReturnType<typeof fixture>;
const signal = new AbortController().signal;
const name = 'lar-abcdef123456';

async function settled(f: Setup) {
  const { id, wt } = await f.start(name);
  unlinkSync(join(wt.path, 'fixture.txt'));
  f.finish(id);
  f.tools.tracker.updateWorktree(id, { ...wt, status: 'merged', mergedSourceCommit: f.base });
  f.tools.tracker.flushToDisk();
  return { id, wt };
}

function reloadCold(f: Setup, id: string) {
  const path = join(f.stateDir, 'local-agent-runs.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.runs.find((r: { runId: string }) => r.runId === id).savedSession =
    f.tools.tracker.sessions().find(r => r.runId === id);
  writeFileSync(path, JSON.stringify(manifest));
  const host = f.build();
  host.stopMaintenanceTimers();
  assert.equal(host.tracker.get(id), undefined);
  return host;
}

function post(host: Setup['tools'], body: object) {
  const route = sessionsRoute(host.routeActions().sessions!);
  const origin = 'http://localhost';
  return route.fetch(new Request(origin + route.path, { method: 'POST', headers: {
    'content-type': 'application/json', origin,
  }, body: JSON.stringify(body) }));
}

test('a cold retained checkout stays owned and can be released independently of its branch', async t => {
  const f = fixture(t);
  const { id, wt } = await settled(f);
  const host = reloadCold(f, id);
  const item = (await host.inspectWorktrees()).items[0]!;
  assert.equal(item.runId, id);
  assert.equal(item.cold, true);
  assert.ok(item.releaseToken, JSON.stringify(item));
  const cleanup = host.routeActions().cleanupWorktrees!;
  const wrong = await cleanup({ mode: 'release', selections: [{ id: item.id, token: item.cleanupToken! }] });
  assert.ok(wrong.ok && wrong.skipped.length);
  assert.ok(existsSync(wt.path));
  const result = await cleanup({ mode: 'release', selections: [{ id: item.id, token: item.releaseToken }] });
  assert.ok(result.ok && result.cleaned.length === 1, JSON.stringify(result));
  assert.equal(existsSync(wt.path), false);
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
  assert.equal(host.tracker.get(id), undefined);
  assert.ok(host.tracker.sessionWorktree(id)?.directoryRemovedAt);
  const branch = result.snapshot.branches!.find(row => row.branch === wt.branch)!;
  assert.equal(branch.state, 'merged');
  assert.ok(branch.token);
  const deleted = await cleanup({ mode: 'branch', id: branch.id, token: branch.token });
  assert.ok(deleted.ok && deleted.deletedBranch === wt.branch, JSON.stringify(deleted));
  assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
  assert.equal(f.build().tracker.sessions().length, 1);
});

for (const mutation of ['new commit', 'revoked grant', 'new checkout', 'target moved'] as const)
  test('a stale branch selection preserves the ref after ' + mutation, async t => {
    const f = fixture(t);
    const { wt } = await settled(f);
    f.git(f.repo, 'worktree', 'remove', wt.path);
    const row = (await f.tools.inspectWorktrees()).branches![0]!;
    assert.ok(row.token, JSON.stringify(row));
    if (mutation === 'new checkout') f.git(f.repo, 'switch', wt.branch);
    if (mutation === 'revoked grant') f.mock.writable = false;
    if (mutation === 'new commit' || mutation === 'target moved') {
      f.git(f.repo, 'commit', '--allow-empty', '-qm', 'later');
      if (mutation === 'new commit') f.git(f.repo, 'branch', '-f', wt.branch, 'HEAD');
    }
    const head = f.git(f.repo, 'rev-parse', wt.branch);
    const result = await f.tools.routeActions().cleanupWorktrees!({ mode: 'branch', id: row.id, token: row.token });
    assert.ok(result.ok && result.skipped.length && !result.deletedBranch, JSON.stringify(result));
    assert.equal(f.git(f.repo, 'rev-parse', wt.branch), head);
  });

test('branch-only rows survive reconciliation and legacy adoption requires a full ref and a proven target', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start(name);
  f.finish(id);
  f.git(f.repo, 'worktree', 'remove', '--force', wt.path);
  const legacy = 'team-router/lar-111111111111';
  f.git(f.repo, 'branch', legacy);
  const get = async () => (await f.tools.inspectWorktrees()).branches!;
  assert.equal((await get()).length, 2);
  assert.equal(f.tools.tracker.sessionWorktree(id)?.status, 'active');
  await f.tools.reconcileWorktrees();
  assert.equal(f.tools.tracker.sessionWorktree(id)?.status, 'discarded');
  const branch = (await get()).find(r => r.branch === legacy)!;
  assert.ok(branch.needsClaim && branch.token);
  const cleanup = f.tools.routeActions().cleanupWorktrees!;
  const selection = { mode: 'branch' as const, id: branch.id, token: branch.token };
  for (const confirmRef of ['', legacy, 'refs/heads/main']) {
    const bad = await cleanup({ ...selection, confirmRef });
    assert.ok(bad.ok && bad.skipped.length);
  }
  assert.equal(f.git(f.repo, 'rev-parse', legacy), f.base);
  const ok = await cleanup({ ...selection, confirmRef: 'refs/heads/' + legacy });
  assert.ok(ok.ok && ok.deletedBranch === legacy, JSON.stringify(ok));
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
});

test('unreadable cold history is never an orphan deletion grant', async t => {
  const f = fixture(t);
  const { id } = await settled(f);
  const host = reloadCold(f, id);
  unlinkSync(runDetailPath(join(f.stateDir, 'local-agent-runs.json'), id));
  const view = await host.inspectWorktrees();
  assert.equal(view.incomplete, true);
  assert.equal(view.items[0]?.safeToAutoClean, false);
  assert.equal(view.items[0]?.cleanupToken, undefined);
  assert.equal((await post(host, { action: 'forget', runId: id, turn: 1 })).status, 409);
  assert.equal(host.tracker.sessions().length, 1);
});

test('ordinary session removal keeps a cold occupied branch and refuses old implicit force requests', async t => {
  const f = fixture(t);
  const { id, wt } = await settled(f);
  f.git(f.repo, 'worktree', 'remove', wt.path);
  f.git(f.repo, 'switch', wt.branch);
  const host = reloadCold(f, id);
  const request = { action: 'forget', runId: id, turn: 1 };
  assert.ok(isSessionSafelyDeletable(host.tracker.sessions()[0]!));
  assert.equal((await post(host, { ...request, force: true })).status, 409);
  assert.equal((await post(host, request)).status, 200);
  const after = f.build();
  assert.equal(after.tracker.sessions().length, 0);
  assert.equal((await after.inspectWorktrees()).branches![0]?.state, 'checked_out');
  assert.equal(f.git(f.repo, 'branch', '--show-current'), wt.branch);
});

test('removing a record never turns a kept directory into a TTL candidate after restart', async t => {
  const f = fixture(t);
  const { id, wt } = await settled(f);
  assert.equal((await post(f.tools, { action: 'forget', runId: id, turn: 1 })).status, 200);
  const after = f.build();
  const view = await after.inspectWorktrees();
  assert.equal(view.items[0]?.protectedReason, 'retained_by_user');
  assert.equal(view.items[0]?.cleanupToken, undefined);
  assert.equal(view.safeCleanCount, 0);
  await after.runScheduledWorktreeMaintenance(Date.now() + 365 * 86400000);
  assert.ok(existsSync(wt.path));
});

test('explicit stop never forgets a live task', async t => {
  const f = fixture(t);
  const { id } = await f.start(name);
  const tracker = f.tools.tracker;
  tracker.setCancel(id, () => tracker.finish(id, { phase: 'killed' }));
  assert.equal((await post(f.tools, { action: 'stop', runId: id, turn: 2 })).status, 409);
  assert.equal((await post(f.tools, { action: 'stop', runId: id, turn: 1 })).status, 200);
  assert.equal(tracker.get(id)?.phase, 'killed');
  assert.equal(tracker.sessions().length, 1);
  assert.equal((await f.tools.routeActions().sessions!({ action: 'list' }, signal)).sessions.length, 1);
});

test('a failed native deletion can be retried separately, with original binding, no automatic replay', async t => {
  const f = fixture(t);
  const { id } = await f.start(name);
  f.tools.tracker.finish(id, { phase: 'completed', threadId: 'fixture-thread' });
  f.tools.stopMaintenanceTimers();
  f.tools.tracker.updateWorktree(id, { ...f.tools.tracker.sessionWorktree(id)!, status: 'merged' });
  f.local.agents.codex.command = process.execPath;
  let calls = 0;
  const install = (host: Setup['tools']) => {
    const adapter = host['adapterRegistry'].get('codex');
    t.mock.method(adapter, 'manageSession', async (request: { threadId: string; action: string }) => {
      assert.equal(request.threadId, 'fixture-thread');
      assert.equal(request.action, 'delete');
      return { status: ++calls === 1 ? 'failed' : 'deleted' };
    });
  };
  install(f.tools);
  const body = await (await post(f.tools, { action: 'forget', runId: id, turn: 1, nativeCleanup: 'delete' })).json();
  assert.equal(body.nativeCleanup.failed, 1);
  assert.equal(body.sessions.length, 0);
  const receipt = body.pendingNative[0];
  assert.equal(receipt.runId, id);
  assert.equal(receipt.threadId, undefined);
  assert.equal(receipt.canRetry, true);
  const after = f.build();
  install(after);
  const state = await (await post(after, { action: 'list' })).json();
  assert.equal(calls, 1);
  assert.equal(state.pendingNative[0].id, receipt.id);
  const request = { action: 'retryNative', id: receipt.id };
  assert.equal((await post(after, { ...request, threadId: 'other' })).status, 400);
  f.owner.session.header.createdAt++;
  assert.equal((await post(after, request)).status, 409);
  assert.equal(calls, 1);
  f.owner.session.header.createdAt--;
  const retried = await (await post(after, request)).json();
  assert.equal(retried.nativeCleanup?.deleted, 1, JSON.stringify(retried));
  assert.deepEqual(retried.pendingNative, []);
  assert.equal(calls, 2);
  assert.equal((await post(after, request)).status, 409);
  assert.deepEqual(f.build().tracker.pendingNative(), []);
});

test('a branch containing an unpublished workspace baseline cannot be claimed or removed', async t => {
  const f = fixture(t);
  const { wt } = await settled(f);
  writeFileSync(join(wt.path, 'local.txt'), 'user baseline');
  f.git(wt.path, 'add', '.');
  f.git(wt.path, 'commit', '-qm', 'baseline');
  const baseline = f.git(wt.path, 'rev-parse', 'HEAD');
  const legacy = 'team-router/lar-222222222222';
  f.git(f.repo, 'branch', legacy, baseline);
  f.git(f.repo, 'worktree', 'remove', wt.path);
  const list = (await f.tools.inspectWorktrees()).branches!;
  assert.equal(list.find(r => r.branch === legacy)?.state, 'unmerged');
  assert.equal(list.find(r => r.branch === wt.branch)?.state, 'changed');
  assert.ok(list.every(r => !r.token));
});

test('release of a verified manual merge keeps the local branch and merge proof', async t => {
  const f = fixture(t);
  const { id, wt, member } = await f.start(name);
  f.finish(id);
  const published = await f.publish([member]);
  assert.ok(published.ok, JSON.stringify(published));
  const view = await f.tools.inspectWorktrees();
  const row = view.items[0]!;
  assert.ok(row.releaseToken, JSON.stringify(row));
  const result = await f.tools.routeActions().cleanupWorktrees!({
    mode: 'release', selections: [{ id: row.id, token: row.releaseToken }],
  });
  assert.ok(result.ok && result.cleaned.length === 1, JSON.stringify(result));
  assert.ok(!existsSync(wt.path));
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
  assert.equal(f.build().tracker.sessionWorktree(id)?.mergeCommit, published.commit);
});

test('moving the target since release preview requires a new snapshot', async t => {
  const f = fixture(t);
  const { wt } = await settled(f);
  const row = (await f.tools.inspectWorktrees()).items[0]!;
  assert.ok(row.releaseToken);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'change destination');
  const result = await f.tools.routeActions().cleanupWorktrees!({
    mode: 'release', selections: [{ id: row.id, token: row.releaseToken }],
  });
  assert.ok(result.ok && result.skipped[0]?.reason === 'selection_stale');
  assert.ok(existsSync(wt.path));
});

test('session size queries and analytics do not mint cleanup credentials or enumerate residual branches', async t => {
  const f = fixture(t);
  const { id } = await f.start(name);
  f.finish(id);
  const sizes = await f.tools.routeActions().worktreeSizes!();
  assert.ok(sizes.items.some(item => item.runId === id && item.sizeBytes > 0));
  assert.deepEqual(Object.keys(sizes.items[0]!).sort(), ['runId', 'sizeBytes']);
  const [summary, trees, full] = await Promise.all([
    f.tools.inspectWorktrees('summary'), f.tools.inspectWorktrees('trees'), f.tools.inspectWorktrees(),
  ]);
  assert.equal(summary.branches, undefined);
  assert.equal(summary.items[0]?.cleanupToken, undefined);
  assert.equal(summary.items[0]?.releaseToken, undefined);
  assert.equal(summary.totalBytes, trees.totalBytes);
  assert.equal(trees.branches, undefined);
  assert.ok(trees.items[0]?.cleanupToken);
  assert.ok(Array.isArray(full.branches));
});
