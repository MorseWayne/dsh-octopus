import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('authenticated manual merge refuses implicit selection, paths, unsupported strategies and missing pins', async t => {
  const f = fixture(t);
  for (const key of ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge', 'worktreeSyncUncommitted'] as const) {
    assert.equal(parseLocalAgentsConfig({})[key], key === 'worktreeSyncUncommitted' ? false : undefined);
    assert.equal(parseLocalAgentsConfig({ [key]: true })[key], key === 'worktreeSyncUncommitted' ? true : undefined);
    assert.throws(() => parseLocalAgentsConfig({ [key]: 'true' }), TypeError);
  }
  assert.equal(f.route.path, '/api/octopus/worktrees/manual-merge');
  assert.equal(f.route.auth, 'required');
  const forbidden = await f.route.fetch(new Request('http://localhost' + f.route.path, {
    method: 'POST', headers: { origin: 'http://another', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'settings', autoCleanup: true }),
  }));
  assert.equal(forbidden.status, 403);
  const { member } = await f.start();
  const input = { action: 'preflight', members: [member], strategy: 'squash', targetRef: 'refs/heads/main' };
  for (const extra of [{ action: 'commit' }, { members: [] }, { strategy: 'merge' }, { path: f.repo },
    { targetRef: 'HEAD' }, { targetRef: 'refs/remotes/origin/main' }, { targetRef: 'refs/heads/octopus/test' },
    { members: [{ ...member, path: f.repo }] }, { members: [{ ...member, sessionId: '' }] }])
    assert.equal((await f.request({ ...input, ...extra })).status, 400);
  for (const rejected of [{ action: 'settings' }, { action: 'settings', autoCleanup: true }, { ...input, autoCleanup: true }])
    assert.equal((await f.request(rejected)).status, 400);
  assert.equal(existsSync(join(f.stateDir, 'manual-merge.json')), false);
});

test('legacy switches have no effects, cross-session members squash once with no live root and unchanged source indices', async t => {
  const f = fixture(t);
  f.local.worktreeAutoAgentMerge = f.local.worktreeCleanupAfterMerge = true;
  const a = await f.start('first', 'one'), b = await f.start('second', 'two', 'other');
  f.git(a.wt.path, 'add', 'one');
  const members = [a.member, b.member];
  for (const { id } of [a, b]) f.finish(id);
  const indices = () => [a, b].map(({ wt }) => readFileSync(f.git(wt.path, 'rev-parse', '--path-format=absolute', '--git-path', 'index')));
  const originals = indices();
  f.mock.ownerOpen = false;
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge, undefined);
  const preview = await f.request({ action: 'preflight', members, strategy: 'squash', targetRef: 'refs/heads/main', commitMessage: 'Ship both' });
  assert.equal('autoCleanup' in preview, false);
  assert.deepEqual(preview.paths, ['one', 'two']);
  const commit = { action: 'commit', ...preview.plan };
  assert.equal((await f.request({ ...commit, members: commit.members.slice(1) })).error, 'snapshot_changed');
  const results = await Promise.all([f.request(commit), f.request(commit)]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
  const result = results.find(r => r.ok);
  assert.equal((await f.request(commit)).ok, false);
  assert.equal(f.git(f.repo, 'log', '-1', '--format=%s'), 'Ship both');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD^'), f.base);
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.deepEqual(indices(), originals);
  const restored = f.build();
  for (const { id, wt } of [a, b]) {
    assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
    assert.equal(restored.tracker.get(id)?.worktree?.mergeCommit, result.commit);
    assert.equal(restored.tracker.turnResult(id, 1)?.agentMerge?.batchId, result.batchId);
  }
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.notices, []);
});

test('cleanup skips ignored files but rechecks the batch, working tree and index per member on retry', async t => {
  const f = fixture(t);
  const a = await f.start('first', 'one'), b = await f.start('second', 'two');
  f.finish(a.id); f.finish(b.id);
  const members = [a.member, b.member];
  const { commit, batchId } = await f.publish(members);
  assert.ok(commit);
  const clean = (extra = {}) => f.request({ action: 'cleanup', members, commit, batchId, ...extra });
  assert.deepEqual((await clean({ commit: f.base })).items.map(i => i.status), ['retained', 'retained']);
  writeFileSync(join(b.wt.path, 'private'), 'ignored');
  writeFileSync(join(b.wt.path, 'after'), 'untracked');
  const result = await clean();
  assert.deepEqual(result.items.map(i => i.status), ['removed', 'retained'], JSON.stringify(result));
  assert.equal(result.items[1].reason, 'source_changed');
  assert.ok(!existsSync(a.wt.path));
  assert.throws(() => f.git(f.repo, 'rev-parse', 'refs/heads/' + a.wt.branch));
  unlinkSync(join(b.wt.path, 'after'));
  writeFileSync(join(b.wt.path, '.gitignore'), 'private\nmore\n');
  assert.equal((await clean()).items[1].reason, 'source_changed');
  f.git(b.wt.path, 'restore', '.gitignore');
  writeFileSync(join(b.wt.path, 'two'), 'new');
  assert.equal((await clean()).items[1].reason, 'source_changed');
  writeFileSync(join(b.wt.path, 'two'), 'fixture text\n');
  f.git(b.wt.path, 'add', 'two');
  assert.equal((await clean()).items[1].reason, 'source_changed');
  f.git(b.wt.path, 'restore', '--staged', 'two');
  const restarted = f.build();
  assert.equal(restarted.tracker.turnResult(b.id, 1)?.agentMerge?.cleanupReason, 'source_changed');
  const retried = await f.request({ action: 'cleanup', members, commit, batchId }, restarted);
  assert.deepEqual(retried.items.map(i => i.status), ['removed', 'removed'], JSON.stringify(retried));
  assert.ok(!existsSync(b.wt.path));
  assert.equal(restarted.tracker.turnResult(b.id, 1)?.agentMerge?.commit, commit);
  assert.equal(restarted.tracker.turnResult(b.id, 1)?.agentMerge?.cleanupReason, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), commit);
});

test('legacy cleanup preference cannot alter preflight or trigger cleanup after restart', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.gitignore'), 'private\nlib/\n');
  f.git(f.repo, 'commit', '-qam', 'ignore build output');
  const a = await f.start('first', 'one'), b = await f.start('second', 'two');
  writeFileSync(join(b.wt.path, 'private'), 'ignored');
  mkdirSync(join(b.wt.path, 'lib'));
  writeFileSync(join(b.wt.path, 'lib/index.js'), 'generated');
  f.finish(a.id); f.finish(b.id);
  const preview = await f.preflight([a.member]);
  const legacy = join(f.stateDir, 'manual-merge.json');
  writeFileSync(legacy, '{"autoCleanup":true}', { mode: 0o600 });
  const host = f.build();
  const update = host.tracker.updateWorktrees.bind(host.tracker);
  t.mock.method(host.tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
    update(changes);
    if (changes[0]?.runId === a.id && changes[0].worktree.agentMerge?.verified)
      writeFileSync(join(a.wt.path, 'after'), 'keep');
  });
  const first = await f.request({ action: 'commit', ...preview.plan }, host);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.items, [{ ...a.member, status: 'retained' }]);
  assert.equal(host.tracker.get(a.id)?.worktree?.agentMerge?.cleanupReason, undefined);
  const clean = (batchId: string) => f.request({ action: 'cleanup', members: [a.member], commit: first.commit, batchId }, host);
  assert.equal((await clean(first.batchId)).items[0].reason, 'source_changed');
  assert.equal(host.tracker.get(a.id)?.worktree?.agentMerge?.cleanupReason, 'source_changed');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), first.commit);
  assert.equal(readFileSync(join(a.wt.path, 'after'), 'utf8'), 'keep');
  const other = await f.publish([b.member], 'main', host);
  assert.deepEqual(other.items, [{ ...b.member, status: 'retained' }]);
  assert.equal(readFileSync(legacy, 'utf8'), '{"autoCleanup":true}');
  assert.equal(readFileSync(join(b.wt.path, 'lib/index.js'), 'utf8'), 'generated');
  const explicit = await f.request({ action: 'cleanup', members: [b.member], commit: other.commit, batchId: other.batchId }, host);
  assert.equal(explicit.items[0].status, 'removed', JSON.stringify(explicit));
  assert.ok(!existsSync(b.wt.path));
  assert.equal(f.git(f.repo, 'ls-tree', 'HEAD', 'private', 'lib'), '');
  unlinkSync(join(a.wt.path, 'after'));
  assert.equal((await clean(other.batchId)).items[0].reason, 'invalid_receipt');
  assert.equal(host.tracker.get(a.id)?.worktree?.agentMerge?.cleanupReason, 'source_changed');
  assert.equal((await clean(first.batchId)).items[0].reason, 'target_changed');
  assert.ok(existsSync(a.wt.path));
});

test('a reverted target, changed worker head or lost permission always retains the checkout', async t => {
  const f = fixture(t);
  const { id, wt, member } = await f.start();
  f.finish(id);
  const { commit, batchId } = await f.publish([member]);
  const clean = () => f.request({ action: 'cleanup', members: [member], commit, batchId });
  f.mock.writable = false;
  await f.request({ action: 'cleanup', members: [member], commit: f.base, batchId });
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.cleanupReason, undefined);
  f.warnings.length = 0;
  assert.equal((await clean()).items[0].reason, 'target_write_denied');
  assert.ok(f.warnings.some(w => w.includes(id) && w.includes('target_write_denied')));
  const restored = f.build().tracker;
  assert.equal(restored.get(id)?.worktree?.agentMerge?.cleanupReason, 'target_write_denied');
  assert.equal(restored.turnResult(id, 1)?.agentMerge?.cleanupReason, 'target_write_denied');
  f.mock.writable = true;
  f.git(wt.path, 'commit', '--allow-empty', '-qm', 'new head');
  assert.equal((await clean()).items[0].reason, 'source_changed');
  f.git(f.repo, 'revert', '--no-edit', commit);
  assert.equal((await clean()).items[0].reason, 'target_changed');
  assert.ok(existsSync(wt.path));
});

test('a synchronized user baseline absent from the published branch stays available', async t => {
  const f = fixture(t);
  f.local.worktreeSyncUncommitted = true;
  writeFileSync(join(f.repo, 'personal'), 'unfinished');
  const { id, member, wt } = await f.start();
  f.finish(id);
  unlinkSync(join(f.repo, 'personal'));
  const result = await f.publish([member]);
  const cleaned = await f.request({ action: 'cleanup', members: [member], batchId: result.batchId, commit: result.commit });
  assert.equal(cleaned.items[0].reason, 'unpublished_baseline');
  assert.equal(readFileSync(join(wt.path, 'personal'), 'utf8'), 'unfinished');
});
