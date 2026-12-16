import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures/agent-merge.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';

test('conflicts reject every member, preserving both source refs and index bytes, target and object store', async t => {
  const f = fixture(t);
  const a = await f.start('first', 'a, b'), b = await f.start('second', 'a, b');
  writeFileSync(join(b.wt.path, 'a, b'), 'incompatible\n');
  writeFileSync(join(a.wt.path, 'first'), 'new');
  f.finish(a.id); f.finish(b.id);
  const members = [a.member, b.member];
  const state = () => ({
    refs: f.git(f.repo, 'show-ref'),
    objects: readdirSync(join(f.repo, '.git/objects'), { recursive: true }).sort(),
    indices: [f.repo, a.wt.path, b.wt.path].map(p => readFileSync(f.git(p, 'rev-parse', '--path-format=absolute', '--git-path', 'index'))),
  });
  const before = state();
  const conflict = await f.preflight(members);
  assert.equal(conflict.error, 'conflict');
  assert.deepEqual(conflict.paths, ['a, b']);
  assert.deepEqual(state(), before);
  assert.ok(!existsSync(join(f.repo, 'first')));
  assert.equal(readFileSync(join(b.wt.path, 'a, b'), 'utf8'), 'incompatible\n');
  writeFileSync(join(b.wt.path, 'a, b'), 'fixture text\n');
  writeFileSync(join(f.repo, 'a, b'), 'private');
  const dirty = await f.preflight(members);
  assert.equal(dirty.error, 'checkout_conflict');
  assert.deepEqual(dirty.paths, ['a, b']);
  assert.deepEqual(state(), before);
});

test('stale turn, duplicate, archived, queued, untrusted and unauthorized selections cannot publish', async t => {
  const f = fixture(t);
  const { id, member, wt } = await f.start();
  assert.equal((await f.preflight([member])).error, 'run_busy');
  f.finish(id);
  const tracker = f.tools.tracker;
  for (const selection of [[member, member], [{ ...member, sessionId: 'foreign' }], [{ ...member, turn: 2 }]])
    assert.equal((await f.preflight(selection)).ok, false);
  tracker.enqueuePrompt(id, { prompt: 'later' });
  assert.equal((await f.preflight([member])).error, 'run_busy');
  tracker.removeQueuedPrompt(id, tracker.get(id)!.queuedPrompts![0]!.id);
  await tracker.editSession(id, 1, async () => ({ archived: true, result: true }));
  assert.equal((await f.preflight([member])).ok, false);
  await tracker.editSession(id, 1, async () => ({ archived: false, result: true }));
  f.mock.authorized = false;
  assert.equal((await f.preflight([member])).status, 403);
  f.mock.authorized = true;
  const ready = await f.preflight([member]);
  assert.ok(ready.ok, JSON.stringify(ready));
  const commit = () => f.request({ action: 'commit', ...ready.plan });
  f.mock.writable = false;
  assert.equal((await commit()).status, 403);
  f.mock.writable = true;
  writeFileSync(join(wt.path, 'fixture.txt'), 'new');
  assert.equal((await commit()).error, 'snapshot_changed');
  f.git(wt.path, 'add', 'fixture.txt');
  writeFileSync(join(wt.path, 'fixture.txt'), 'partial');
  assert.equal((await f.preflight([member])).error, 'partial_staging');
  const denied = await f.start('denied');
  tracker.finish(denied.id, { phase: 'completed', response: 'done', policyDenials: 1 });
  assert.equal((await f.preflight([denied.member])).error, 'run_ineligible');
  const second = tracker.start({ sessionId: 'other', category: 'deep', description: 'second', readOnly: false,
    background: true, worktree: wt });
  f.finish(second);
  assert.equal((await f.preflight([member])).error, 'checkout_has_another_owner');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('historical review without a journal can be selected without losing history, actual publication evidence stays protected', async t => {
  const f = fixture(t);
  const { id, wt, member } = await f.start();
  f.finish(id);
  const tracker = f.tools.tracker;
  for (const extra of [{ plannedCommit: f.base }, { plannedRevert: f.base }, { revertedBy: f.base }, { backupsRestored: true },
    { status: 'merged' as const }, { outcome: 'ai_covered' as const }]) {
    tracker.updateWorktree(id, { ...wt, agentMerge: { status: 'needs_attention', turn: 1, ...extra } });
    assert.equal((await f.preflight([member])).ok, false);
  }
  tracker.updateWorktree(id, { ...wt, agentMerge: { status: 'processing', stage: 'checking', turn: 1, rootReview: true,
    batchId: 'old', reason: 'waiting_for_root' } });
  const host = f.build();
  assert.equal(host.tracker.get(id)?.worktree?.agentMerge?.status, 'needs_attention');
  const result = await f.publish([member], 'main', host);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(host.tracker.turnResult(id, 1)?.agentMerge?.previousReview?.batchId, 'old');
  assert.equal((await f.preflight([member], 'main', host)).ok, false);
});

test('linked roots group by Git common while independent repositories must publish separately', async t => {
  const f = fixture(t), other = fixture(t);
  const a = await f.start('first', 'first');
  const linked = join(f.stateDir, 'linked-source');
  f.git(f.repo, 'worktree', 'add', '-b', 'source', linked);
  f.mock.additionalWritableRoots.push(linked, other.repo);
  const members = [a.member];
  for (const [root, name] of [[linked, 'linked'], [other.repo, 'unrelated']] as const) {
    const wt = await createLocalAgentWorktree(root, name, join(f.stateDir, 'worktrees'));
    writeFileSync(join(wt.path, name), name);
    const runId = f.tools.tracker.start({ sessionId: 'owner', agent: 'codex', category: 'deep',
      readOnly: false, background: true, description: name, worktree: wt });
    members.push({ runId, sessionId: 'owner', turn: 1 });
  }
  for (const { runId } of members) f.finish(runId);
  const { targets } = await f.request({ action: 'targets', members });
  assert.equal(targets[0].repoId, targets[1].repoId);
  assert.notEqual(targets[0].repoId, targets[2].repoId);
  assert.equal((await f.preflight(members)).error, 'different_repositories');
  assert.ok((await f.publish(members.slice(0, 2))).ok);
  assert.equal(f.git(f.repo, 'rev-list', '--count', f.base + '..main'), '1');
  assert.equal(f.git(f.repo, 'show', 'main:linked'), 'linked');
  assert.equal(other.git(other.repo, 'rev-parse', 'main'), other.base);
});
