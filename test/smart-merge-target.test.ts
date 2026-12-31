import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { advanceTarget } from '../src/adapter/dsh/checkout-sync.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('squash merge uses the target repository Git identity for Author and Committer', async t => {
  const f = fixture(t);
  const globalConfig = join(f.stateDir, '..', 'gitconfig');
  writeFileSync(globalConfig, '[user]\n\tname = quzhihao\n\temail = quzhihao@legoutech.com\n');
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  });
  f.git(f.repo, 'config', '--local', '--unset-all', 'user.name');
  f.git(f.repo, 'config', '--local', '--unset-all', 'user.email');
  const { id, member } = await f.start();
  f.finish(id);

  const result = await f.publish([member]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(
    f.git(f.repo, 'show', '-s', '--format=%an|%ae|%cn|%ce', result.commit),
    'quzhihao|quzhihao@legoutech.com|quzhihao|quzhihao@legoutech.com',
  );
});

test('squash merge refuses to publish when the target has no Git identity', async t => {
  const f = fixture(t);
  const globalConfig = join(f.stateDir, '..', 'empty-gitconfig');
  writeFileSync(globalConfig, '');
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
  });
  f.git(f.repo, 'config', '--local', '--unset-all', 'user.name');
  f.git(f.repo, 'config', '--local', '--unset-all', 'user.email');
  const { id, member } = await f.start();
  f.finish(id);

  const result = await f.preflight([member]);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error, 'git_identity_missing');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('local targets are explicit even with an origin default, and an unchecked branch never touches HEAD', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'master');
  f.git(f.repo, 'branch', 'topic/next');
  f.git(f.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  f.git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');
  const { id, member, wt } = await f.start();
  f.finish(id);
  const { targets } = await f.request({ action: 'targets', members: [member] });
  assert.deepEqual(targets[0].refs, ['refs/heads/main', 'refs/heads/master', 'refs/heads/topic/next']);
  assert.equal(targets[0].preferred, 'refs/heads/master');
  assert.equal((await f.preflight([member], 'alias')).ok, false);
  const index = readFileSync(join(f.repo, '.git/index'));
  const result = await f.publish([member], 'topic/next');
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(f.git(f.repo, 'rev-parse', 'topic/next'), result.commit);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.deepEqual(readFileSync(join(f.repo, '.git/index')), index);
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
  const cleaned = await f.request({ action: 'cleanup', members: [member], batchId: result.batchId, commit: result.commit });
  assert.equal(cleaned.items[0].status, 'removed', JSON.stringify(cleaned));
  assert.equal(existsSync(wt.path), false);
});

test('a linked target needs its own permission and preserves unrelated local files', async t => {
  const f = fixture(t);
  const dest = join(f.stateDir, 'target');
  f.git(f.repo, 'worktree', 'add', '-b', 'release', dest);
  const { id, member } = await f.start();
  f.finish(id);
  assert.equal((await f.preflight([member], 'release')).status, 403);
  f.mock.additionalWritableRoots.push(dest);
  writeFileSync(join(dest, 'local'), 'private');
  f.git(dest, 'add', 'local');
  const result = await f.publish([member], 'release');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.git(dest, 'show', ':local'), 'private');
  assert.equal(f.git(dest, 'show', 'HEAD:fixture.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});

for (const change of ['move', 'delete', 'redirect', 'switch']) test('stale local target fails closed after ' + change, async t => {
  const f = fixture(t);
  const { id, member, wt } = await f.start();
  f.finish(id);
  f.git(f.repo, 'branch', 'release');
  const ready = await f.preflight([member], 'release');
  assert.ok(ready.ok);
  if (change === 'delete') f.git(f.repo, 'branch', '-D', 'release');
  if (change === 'move') {
    const moved = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'advanced');
    f.git(f.repo, 'update-ref', 'refs/heads/release', moved);
  }
  if (change === 'redirect') f.git(f.repo, 'symbolic-ref', 'refs/heads/release', 'refs/heads/main');
  if (change === 'switch') f.git(f.repo, 'switch', 'release');
  const refs = f.git(f.repo, 'show-ref');
  assert.equal((await f.request({ action: 'commit', ...ready.plan })).ok, false);
  assert.equal(f.git(f.repo, 'show-ref'), refs);
  assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
});

test('the last compare-and-swap never recreates a deleted local target', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'release');
  const candidate = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'new');
  await assert.rejects(advanceTarget(f.repo, 'release', f.base, candidate, publishing => {
    if (publishing) f.git(f.repo, 'branch', '-D', 'release');
  }), /target_changed/);
  assert.throws(() => f.git(f.repo, 'show-ref', '--verify', 'refs/heads/release'));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

for (const change of ['source', 'target', 'permission', 'index']) test('rechecks after persisting the journal: ' + change, async t => {
  const f = fixture(t);
  const { id, member, wt } = await f.start();
  f.finish(id);
  const ready = await f.preflight([member]);
  let changed = false;
  const tracker = f.tools.tracker;
  const update = tracker.updateWorktrees.bind(tracker);
  t.mock.method(tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
    update(changes);
    if (!changed && changes[0]!.worktree.agentMerge?.plannedCommit) {
      changed = true;
      if (change === 'source') writeFileSync(join(wt.path, 'fixture.txt'), 'new source');
      if (change === 'target') f.git(f.repo, 'commit', '--allow-empty', '-qm', 'moved');
      if (change === 'permission') f.mock.writable = false;
      if (change === 'index') {
        writeFileSync(join(f.repo, 'fixture.txt'), 'user');
        f.git(f.repo, 'add', 'fixture.txt');
      }
    }
  });
  const result = await f.request({ action: 'commit', ...ready.plan });
  assert.ok(changed);
  assert.equal(result.ok, false);
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.equal(tracker.get(id)?.worktree?.agentMerge?.plannedCommit, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', change === 'target' ? 'HEAD^' : 'HEAD'), f.base);
  assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
  if (change === 'index') assert.equal(f.git(f.repo, 'show', ':fixture.txt'), 'user');
});

for (const mode of ['legacy', 'published', 'unpublished', 'changed', 'corrupt']) test('restart only finishes a witnessed sync: ' + mode, async t => {
  const f = fixture(t);
  const { id, wt, member } = await f.start();
  f.finish(id);
  const { commit } = await f.publish([member]);
  const prior = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  const sync = prior.checkoutSync!;
  assert.ok(sync);
  delete prior.commit;
  if (mode === 'legacy') {
    delete prior.manual;
    delete prior.targetBranch;
    delete sync.targetBranch;
  }
  if (mode === 'corrupt') sync.files[0]!.path = 'unrelated';
  f.git(f.repo, 'read-tree', f.base);
  unlinkSync(join(f.repo, 'fixture.txt'));
  if (mode === 'unpublished') f.git(f.repo, 'update-ref', 'refs/heads/main', f.base, commit);
  if (mode === 'changed') writeFileSync(join(f.repo, 'fixture.txt'), 'user');
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { ...prior, status: 'processing',
    stage: 'syncing_checkout', plannedCommit: commit, checkoutSync: sync } });
  const host = f.build();
  f.mock.ownerOpen = false;
  await host['recoverCheckouts']();
  const updated = host.tracker.get(id)!.worktree!;
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), mode === 'unpublished' ? f.base : commit);
  assert.ok(existsSync(wt.path));
  if (mode === 'published' || mode === 'legacy') {
    assert.equal(updated.status, 'merged');
    assert.equal(updated.mergeCommit, commit);
    assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'fixture text\n');
  } else {
    assert.equal(updated.status, 'active');
    assert.equal(updated.agentMerge?.plannedCommit, commit);
    assert.equal((await host.routeActions().discard!(id)).ok, false);
    assert.equal((await f.preflight([member], 'main', host)).ok, false);
    assert.equal(existsSync(join(f.repo, 'unrelated')), false);
    if (mode === 'changed') assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'user');
  }
});

test('a post-CAS interruption leaves both journals, one restart syncs the group without a new commit or cleanup', async t => {
  const f = fixture(t);
  const a = await f.start('one', 'one'), b = await f.start('two', 'two', 'other');
  f.finish(a.id); f.finish(b.id);
  writeFileSync(join(f.stateDir, 'manual-merge.json'), '{"autoCleanup":true}', { mode: 0o600 });
  const tracker = f.tools.tracker;
  const update = tracker.updateWorktrees.bind(tracker);
  t.mock.method(tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
    if (changes[0]?.worktree.status === 'merged') throw new Error('receipt_persistence_failed');
    update(changes);
  });
  const result = await f.publish([a.member, b.member]);
  assert.equal(result.error, 'publication_unconfirmed');
  const commit = f.git(f.repo, 'rev-parse', 'HEAD');
  assert.equal(commit, result.plannedCommit);
  const host = f.build();
  for (const { id } of [a, b]) assert.equal(host.tracker.get(id)?.worktree?.agentMerge?.plannedCommit, commit);
  f.git(f.repo, 'read-tree', f.base);
  unlinkSync(join(f.repo, 'two'));
  await host['recoverCheckouts']();
  for (const { id, wt } of [a, b]) {
    assert.equal(host.tracker.get(id)?.worktree?.mergeCommit, commit);
    assert.ok(existsSync(wt.path));
  }
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), commit);
});
