import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures/agent-merge.ts';
import { deliveryNotice } from '../src/adapter/dsh/delivery-context.ts';
import { deliveryBatches, deliveryOpen, deliveryStatus } from '../src/core/delivery.ts';
import { deliveryRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { verificationBase } from '../src/adapter/dsh/manual-merge.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';

test('discard binds the bytes and turn, even if the same run has settled again', async t => {
  const f = fixture(t);
  const a = await f.start();
  const tracker = f.tools.tracker;
  const discard = f.tools.routeActions().discard!;
  tracker.finish(a.id, { phase: 'failed', error: 'timeout' });
  assert.equal(deliveryStatus(tracker.get(a.id)!), 'interrupted');
  const before = await discard(a.id, 1);
  assert.ok(before.ok && before.pin);
  writeFileSync(join(a.wt.path, 'private'), 'ignored but valuable');
  assert.equal((await discard(a.id, 1, before.pin.token)).ok, false);
  const preview = await discard(a.id, 1);
  assert.ok(preview.ok && preview.pin);
  assert.equal(tracker.prepareResume(a.id, 'continue')?.turn, 2);
  assert.equal((await discard(a.id, 1, preview.pin.token)).ok, false);
  f.finish(a.id);
  assert.equal((await discard(a.id, 1, preview.pin.token)).ok, false);
  const current = await discard(a.id, 2);
  assert.ok(current.ok && current.pin);
  const reader = tracker.start({ category: 'deep', background: true, readOnly: true,
    description: 'audit', inspectsRunId: a.id, cwd: a.wt.path, sessionId: f.owner.id });
  assert.equal((await discard(a.id, 2, current.pin.token)).ok, false);
  assert.equal(readFileSync(join(a.wt.path, 'private'), 'utf8'), 'ignored but valuable');
  f.finish(reader);
  assert.ok((await discard(a.id, 2, current.pin.token)).ok);
  assert.ok(!existsSync(a.wt.path));
});

test('old tasks can be grouped persistently and coordinated only from the owning session using current turns', async t => {
  const f = fixture(t);
  const a = await f.start('one', 'x'), b = await f.start('two', 'y');
  f.finish(a.id);
  f.tools.tracker.finish(b.id, { phase: 'failed', error: 'interrupted' });
  const route = deliveryRoute(f.tools.routeActions().delivery!);
  const req = { sessionId: f.owner.id, members: [a,b].map(({ id }) => ({ runId: id, turn: 1 })) };
  const post = (payload: object, origin = 'http://localhost') => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  }));
  const group = { ...req, action: 'group', title: 'Login' };
  assert.equal((await post(group, 'https://wrong.test')).status, 403);
  assert.equal((await post({ ...group, sessionId: 'other' })).status, 409);
  assert.equal((await post(group)).status, 200);
  const restored = new LocalAgentRunTracker({ storagePath: join(f.stateDir, 'local-agent-runs.json') });
  assert.deepEqual(restored.list(f.owner.id).filter(deliveryOpen).map(r => r.deliveryGroup), ['Login', 'Login']);
  const request = { ...req, action: 'coordinate' };
  assert.equal((await post(request)).status, 200);
  assert.equal(f.notices.length, 1);
  assert.match(JSON.stringify(f.notices[0]), /resume_run_id/);
  f.tools.tracker.prepareResume(b.id, 'continue');
  f.finish(b.id);
  assert.equal((await post(request)).status, 409);
  assert.equal(f.notices.length, 1);
  assert.equal(f.tools.tracker.get(b.id)?.deliveryGroup, 'Login');
});

test('preflight identifies conflicting members, then builds the exact combined checkout without updating main', async t => {
  const f = fixture(t);
  const a = await f.start('one', 'auth.ts'), b = await f.start('two', 'auth.ts'), c = await f.start('three', 'test.ts');
  writeFileSync(join(a.wt.path, 'auth.ts'), 'one\n');
  writeFileSync(join(b.wt.path, 'auth.ts'), 'two\n');
  for (const { id } of [a,b,c]) f.finish(id);
  const targetRef = 'refs/heads/main';
  const members = [c,a,b].map(r => r.member);
  const preflight = () => f.request({ action: 'preflight', members, targetRef, strategy: 'squash', includeDiff: true });
  const conflict = await preflight();
  assert.equal(conflict.error, 'conflict');
  assert.deepEqual(conflict.paths, ['auth.ts']);
  assert.deepEqual(conflict.affectedRuns, [a.id,b.id]);
  writeFileSync(join(b.wt.path, 'auth.ts'), 'one\n');
  const ready = await preflight();
  assert.ok(ready.ok, JSON.stringify(ready));
  assert.match(ready.diff, /\+one/);
  assert.match(ready.diff, /test.ts/);
  const host = f.tools.manualHost(join(f.stateDir, 'worktrees'));
  const base = await verificationBase(host, members, targetRef, ready.candidateTree, f.base);
  const check = await createLocalAgentWorktree(f.repo, 'check', {
    verificationBase: base, worktreeBaseDir: join(f.stateDir, 'worktrees'), requireNewDirectory: true,
  });
  assert.equal(f.git(check.path, 'rev-parse', 'HEAD^{tree}'), ready.candidateTree);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.equal(readFileSync(join(check.path, 'auth.ts'), 'utf8'), 'one\n');
  writeFileSync(join(c.wt.path, 'test.ts'), 'changed');
  await assert.rejects(verificationBase(host, members, targetRef, ready.candidateTree, f.base), /snapshot_changed/);
  assert.equal((await f.request({ action: 'commit', ...ready.plan })).error, 'snapshot_changed');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});

test('a grouped publication cannot silently omit a failed task or a newly dispatched member', async t => {
  const f = fixture(t);
  const a = await f.start('first', 'a.ts'), b = await f.start('second', 'b.ts');
  const group = 'Checkout';
  const assign = (runId: string) => f.tools.tracker.updateMeta(runId, { deliveryGroup: group });
  assign(a.id);
  assign(b.id);
  f.finish(a.id);
  f.tools.tracker.finish(b.id, { phase: 'failed', error: 'interrupted' });
  const preview = (members: unknown[]) => f.request({ action: 'preflight', members, strategy: 'squash',
    targetRef: 'refs/heads/main', deliveryGroup: group });
  assert.equal((await preview([a.member])).error, 'selection_stale');
  f.tools.tracker.prepareResume(b.id, 'continue');
  f.finish(b.id);
  const members = [a.member, { ...b.member, turn: 2 }];
  const ready = await preview(members);
  assert.ok(ready.ok, JSON.stringify(ready));
  const c = await f.start('third', 'c.ts');
  assign(c.id);
  assert.equal((await f.request({ action: 'commit', ...ready.plan })).error, 'selection_stale');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  f.finish(c.id);
  const next = await preview([...members, c.member]);
  const published = await f.request({ action: 'commit', ...next.plan });
  assert.ok(published.ok, JSON.stringify(published));
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD^'), f.base);
  assert.equal(f.tools.tracker.list().filter(deliveryOpen).length, 0);
});

for (const mode of ['clean','retain','ignored','edited','committed','incomplete','stale','recovery'] as const) {
  test('published delivery verifies isolated checkout cleanup: ' + mode, async t => {
    const f = fixture(t);
    const a = await f.start('a','a.txt'), b = await f.start('b','b.txt');
    const tracker = f.tools.tracker, title = 'Login';
    for (const r of [a,b]) {
      tracker.updateMeta(r.id, { deliveryGroup: title });
      f.finish(r.id);
    }
    const members = [a,b].map(r => r.member);
    const targetRef = 'refs/heads/main';
    writeFileSync(join(f.stateDir, 'manual-merge.json'), '{"autoCleanup":true}', { mode: 0o600 });
    const ready = await f.request({action:'preflight', members, targetRef, strategy:'squash', deliveryGroup:title, commitMessage:'Publish tested candidate'});
    const worktreeBaseDir = join(f.stateDir,'worktrees');
    const base = await verificationBase(f.tools.manualHost(worktreeBaseDir),members,targetRef,ready.candidateTree,f.base);
    const w = await createLocalAgentWorktree(f.repo, 'verify', {worktreeBaseDir, verificationBase:base});
    const id = tracker.start({ sessionId:f.owner.id, background:true, agent:'codex', category:'deep', description:'Test',
      worktree:w, requireTaskReport:true, readOnly:false, evidence:{changedFiles:[],writeBoundary:'worktree'},
      verification: {group:title, sources:members.map(m=>m.runId), sourceTurns:[1,mode === 'stale' ? 2 : 1],
        tree:ready.candidateTree, head:f.base, targetRef, repoId:base.repoId, candidateCommit:base.commit} });
    tracker.finish(id,{phase:'completed', response:mode === 'incomplete' ? 'No result' :
      '```task-report\n'+JSON.stringify({runId:id,turn:1,outcome:'completed',summary:'ok',tests:{passed:4,failed:0,skipped:0},changedFiles:[],evidence:['node --test'],gaps:[]})+'\n```'});
    f.tools.stopMaintenanceTimers();
    if (mode === 'ignored') writeFileSync(join(w.path,'private'),'important');
    if (mode === 'edited') writeFileSync(join(w.path,'a.txt'),'changed');
    if (mode === 'retain') writeFileSync(join(w.path,'late.txt'),'important');
    if (mode === 'committed') f.git(w.path,'commit','--allow-empty','-qm','extra');
    if (mode === 'recovery') {
      // Simulate a legacy journal whose final receipt was interrupted after publication.
      const update = tracker.updateWorktrees.bind(tracker);
      t.mock.method(tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
        if (changes[0]?.worktree.status === 'merged') throw new Error('receipt_persistence_failed');
        update(changes);
      });
      const pending = await f.request({...ready.plan, action:'commit'});
      assert.equal(pending.error, 'publication_unconfirmed');
      update(members.map(({runId}) => {
        const worktree = tracker.get(runId)!.worktree!;
        const receipt = worktree.agentMerge!, manual = receipt.manual!;
        return { runId, worktree: { ...worktree, agentMerge: { ...receipt, manual: { ...manual,
          delivery: { ...manual.delivery!, autoCleanup: true } } } } };
      }));
      const restarted = f.build();
      await restarted['recoverCheckouts']();
      const batches = deliveryBatches(restarted.tracker.list(f.owner.id));
      assert.equal(batches[0]?.commit, pending.plannedCommit);
      assert.equal(batches[0]?.removed, 0);
      assert.equal(batches[0]?.delivery.checks[0]?.status, 'retained');
      assert.ok([a.wt, b.wt, w].every(tree => existsSync(tree.path)));
      return;
    }
    const result = await f.request({...ready.plan, action:'commit'});
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(f.git(f.repo,'rev-parse','HEAD^{tree}'),ready.candidateTree);
    assert.notEqual(f.git(f.repo,'rev-parse','HEAD'),base.commit);
    assert.ok([a.wt, b.wt, w].every(tree => existsSync(tree.path)));
    assert.deepEqual(result.items, members.map(member => ({ ...member, status: 'retained' })));
    assert.equal(result.checks?.[0]?.status, mode === 'stale' ? undefined : 'retained');
    const batch = deliveryBatches(tracker.list(f.owner.id))[0]!;
    assert.equal(batch.removed, 0);
    assert.equal('autoCleanup' in batch.delivery, false);
    const cleanup = await f.request({action:'cleanup',batchId:result.batchId,commit:result.commit,members});
    assert.equal(existsSync(w.path),mode !== 'clean',JSON.stringify(cleanup));
    assert.equal(cleanup.checks?.[0]?.status, mode === 'stale' ? undefined : mode === 'clean' ? 'removed' : 'retained');
    assert.equal(tracker.turnResult(id,1)?.status,'completed');
    const restored = new LocalAgentRunTracker({storagePath:join(f.stateDir,'local-agent-runs.json')});
    assert.equal(restored.get(a.id)?.worktree?.agentMerge?.manual?.delivery?.fileCount,2);
    if (mode === 'clean') {
      assert.equal(restored.get(id)?.canResume,false);
      const rows = restored.list(f.owner.id);
      assert.deepEqual(restored.listWorkingSet(f.owner.id), []);
      const batches = deliveryBatches(rows);
      assert.equal(batches.length,1);
      assert.equal(batches[0]?.removed,2);
      assert.equal(batches[0]?.delivery.checks[0]?.tests?.passed,4);
      const update = deliveryNotice(rows,{})!;
      assert.match(JSON.stringify(update.content),/agent_reported_complete/);
      assert.match(JSON.stringify(update.content),/checksRemoved/);
      assert.doesNotMatch(JSON.stringify(update.content),/not_merged|node --test/);
      assert.equal(deliveryNotice(rows,(update.source as any).versions),undefined);
      assert.equal(deliveryBatches(rows.filter(r=>r.runId!==b.id)).length,0);
      assert.equal(restored.turnResult(id,1)?.taskReport?.summary,'ok');
      const diff = await f.tools.routeActions().delivery!({ action:'diff', batchId:result.batchId, sessionId:f.owner.id,
        members:members.map(({runId,turn})=>({runId,turn})) },new AbortController().signal);
      assert.ok(diff.ok,JSON.stringify(diff));
      assert.match(diff.diff!,/a.txt/);
    }
  });
}

test('delivery rejects cross-repoRoot member mixing and wakes a non-idle owner after coordinate inject', async t => {
  const f = fixture(t);
  const other = fixture(t);
  const a = await f.start('a', 'a.txt');
  f.finish(a.id);
  const foreignWt = await createLocalAgentWorktree(other.repo, 'b', { worktreeBaseDir: join(f.stateDir, 'worktrees') });
  const bId = f.tools.tracker.start({
    sessionId: f.owner.id, readOnly: false, agent: 'codex', category: 'deep',
    prompt: 'foreign repo edit', description: 'foreign edit', background: true, worktree: foreignWt,
  });
  f.finish(bId);
  const delivery = f.tools.routeActions().delivery!;
  const mixed = await delivery({
    action: 'group', title: 'Mixed', sessionId: f.owner.id,
    members: [{ runId: a.id, turn: 1 }, { runId: bId, turn: 1 }],
  }, new AbortController().signal);
  assert.equal(mixed.ok, false);
  if (!mixed.ok) assert.equal(mixed.error, 'selection_stale');

  // Same-repo coordinate on a non-idle owner injects and wakes the owner.
  f.owner.status = 'running';
  const coord = await delivery({
    action: 'coordinate', sessionId: f.owner.id,
    members: [{ runId: a.id, turn: 1 }],
  }, new AbortController().signal);
  assert.equal(coord.ok, true);
  assert.equal(f.notices.length, 1);
  assert.equal(f.wakes(), 1);
});
