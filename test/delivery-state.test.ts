import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryNotice, deliveryProjection } from '../src/adapter/dsh/delivery-context.ts';
import { acquirePreview, releasePreview, type Preview } from '../src/ui/store/delivery-preview.ts';
import { assessLocalDelivery } from '../src/core/local-turn-receipt.ts';
import { makeRun, makeWorktree } from './fixtures/opencode-ui.ts';

test('shared conflict evidence survives failed refresh, ignores late replies and clears only on matching success or target switch', async t => {
  const store = acquirePreview('session/checkout/fix');
  const other = acquirePreview('session/checkout/fix');
  assert.equal(store, other);
  const off = other.subscribe(() => {});
  const versions = new Map([['a','t1'],['b','t1']]);
  const targetRef = 'refs/heads/main';
  const conflict: Preview = { refs:[targetRef], ref:targetRef,
    plan:{ok:false,error:'conflict',paths:['config.js'],affectedRuns:['a','b']} };
  const pass: Preview = { refs:[targetRef], ref:targetRef, plan:{ok:true,action:'preflight',paths:['config.js'],
    autoCleanup:false, plan:{ members:[],targetRef,targetCommit:'b'.repeat(40),strategy:'squash' }} };
  let calls = 0;
  for (const s of [store,other]) s.read('first',versions,async () => { calls++; return conflict; },0);
  await t.waitFor(()=>assert.equal(store.get().key, 'first'));
  assert.equal(calls,1);
  releasePreview('session/checkout/fix',store);
  assert.equal(store.get().conflict?.ref,targetRef);
  const slow = Promise.withResolvers<Preview>();
  const started = Promise.withResolvers<void>();
  store.read('late', versions, () => { started.resolve(); return slow.promise; },0);
  await started.promise;
  store.cancel(); // A writer started while the previous recheck was in flight.
  slow.resolve(pass);
  await new Promise(r=>setImmediate(r));
  assert.equal(store.get().conflict?.failed.error,'conflict');
  const older = Promise.withResolvers<Preview>();
  const pending = Promise.withResolvers<void>();
  store.read('retry',versions,() => { pending.resolve(); return older.promise; },0);
  await pending.promise;
  store.read('offline',versions,async()=>{ throw new Error('disconnected'); },0);
  await t.waitFor(()=>assert.equal(store.get().key,'offline'));
  older.resolve(pass);
  await new Promise(r=>setImmediate(r));
  assert.equal(store.get().conflict?.failed.error,'conflict');
  store.read('partial',new Map([['a','t2']]),async()=>pass,0);
  await t.waitFor(()=>assert.equal(store.get().key,'partial'));
  assert.equal(store.get().conflict?.failed.error,'conflict');
  store.read('complete',versions,async()=>pass,0);
  await t.waitFor(()=>assert.equal(store.get().key,'complete'));
  assert.equal(store.get().conflict,undefined);
  store.read('again',versions,async()=>conflict,0);
  await t.waitFor(()=>assert.ok(store.get().conflict));
  store.select('refs/heads/release');
  assert.equal(store.get().conflict,undefined);
  assert.equal(store.get().preview,undefined);
  off();
  releasePreview('session/checkout/fix',other);
});

test('delivery state is acknowledged only by a completed assistant response and replay ignores inherited events', () => {
  const run = makeRun({ deliveryGroup:'Login', turns:2, worktree:makeWorktree(), phase:'failed' });
  const message = deliveryNotice([run],{})!;
  assert.ok(message);
  const initial = deliveryProjection.init({} as never, 0 as never);
  const fold = (s: typeof initial, type: string, data: unknown) => deliveryProjection.apply(s, {type,data,seq:1} as never);
  const claimed = fold(initial,'user/message',message);
  assert.ok(deliveryNotice([run],claimed.seen));
  for (const dropped of [fold(claimed,'step/end',{}),fold(claimed,'assistant/message',{interrupted:true})])
    assert.ok(deliveryNotice([run],dropped.seen));
  const confirmed = fold(claimed,'assistant/message',{});
  const replay = deliveryProjection.stateSchema.parse(JSON.parse(JSON.stringify(confirmed)));
  assert.equal(deliveryNotice([run],replay.seen),undefined);
  assert.ok(deliveryNotice([{...run,turns:3}],replay.seen));
  assert.deepEqual(fold({...initial, inherited:2},'user/message',message).proposed,{});
});

test('test counts must be structured, nonnegative and consistent with the worker outcome', () => {
  function report(tests?: object) {
    return assessLocalDelivery('verify',1,true,'```task-report\n' + JSON.stringify({
      runId:'verify',turn:1,outcome:'completed',summary:'all 10 tests passed',gaps:[],changedFiles:[],evidence:['node --test'],tests,
    }) + '\n```',[]).receipt;
  }
  assert.equal(report().reportedTests,undefined);
  assert.equal(report({passed:-1,failed:0,skipped:0}).delivery,'invalid_report');
  assert.equal(report({passed:9,failed:1,skipped:0}).delivery,'invalid_report');
  assert.deepEqual(report({passed:4,failed:0,skipped:1}).reportedTests,{passed:4,failed:0,skipped:1});
});

test('deliveryProjection v2 re-anchors open groups once after compaction replacement without re-emitting merged history or pruning noise', () => {
  assert.equal(deliveryProjection.stateVersion, 2);
  const openRun = makeRun({ runId: 'open-1', deliveryGroup: 'Auth', turns: 2, worktree: makeWorktree(), phase: 'completed' });
  const oid = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const tree = 'c'.repeat(40);
  const mergedRun = makeRun({
    runId: 'merged-1', sessionId: 's1', deliveryGroup: 'Done', turns: 1, phase: 'completed',
    worktree: makeWorktree({
      status: 'merged',
      mergeCommit: oid,
      agentMerge: {
        status: 'merged', turn: 1, stage: 'complete', verified: true, outcome: 'newly_merged',
        batchId: 'b1', commit: oid, plannedCommit: oid,
        checkoutSync: { head, commit: oid, targetRef: 'refs/heads/main' },
        manual: {
          runId: 'merged-1', sessionId: 's1', turn: 1, repoId: 'repo-1', targetRef: 'refs/heads/main',
          strategy: 'squash', memberCount: 1,
          delivery: { group: 'Done', tree, fileCount: 1, checks: [] },
        },
      },
    }),
  });
  const rows = [openRun, mergedRun];
  const initial = deliveryProjection.init({} as never, 0 as never);
  assert.equal(initial.compactions, 0);
  const firstNotice = deliveryNotice(rows, initial.seen, initial.compactions)!;
  assert.ok(firstNotice);
  assert.match((firstNotice.content[0] as { text: string }).text, /Auth/);
  assert.match((firstNotice.content[0] as { text: string }).text, /Done/);

  const fold = (s: typeof initial, event: Record<string, unknown>) => deliveryProjection.apply(s, event as never);
  const afterClaim = fold(initial, { type: 'user/message', data: firstNotice, seq: 1 });
  const afterConfirm = fold(afterClaim, { type: 'assistant/message', data: {}, seq: 2 });
  assert.equal(deliveryNotice(rows, afterConfirm.seen, afterConfirm.compactions), undefined);

  // Single-node tool-result pruner replacement must NOT increment compactions.
  const afterPrune = fold(afterConfirm, {
    type: 'tool/result', data: { callId: 'c1', result: { isError: false, value: 'trimmed' } }, seq: 3,
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
  });
  assert.equal(afterPrune.compactions, 0);
  assert.equal(deliveryNotice(rows, afterPrune.seen, afterPrune.compactions), undefined);

  // Compaction checkpoint replacement increments compactions and clears proposed.
  const afterCompact = fold(afterPrune, {
    type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'summary' }] }, seq: 4,
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
  });
  assert.equal(afterCompact.compactions, 1);
  assert.deepEqual(afterCompact.proposed, {});
  const reanchored = deliveryNotice(rows, afterCompact.seen, afterCompact.compactions)!;
  assert.ok(reanchored);
  const reanchoredText = (reanchored.content[0] as { text: string }).text;
  assert.match(reanchoredText, /Auth/, 'open unmerged group re-anchors after compaction');
  assert.doesNotMatch(reanchoredText, /Done/, 'already-merged history is not re-emitted after compaction');

  // Once acknowledged at compaction=1, it is not repeated again.
  const acked = fold(fold(afterCompact, { type: 'user/message', data: reanchored, seq: 5 }), { type: 'assistant/message', data: {}, seq: 6 });
  assert.equal(deliveryNotice(rows, acked.seen, acked.compactions), undefined);
});

test('delivery deltas follow acknowledged turns and re-anchor on roster changes and compaction', () => {
  const rows = Array.from({ length: 3 }, (_, i) => makeRun({
    runId: 'member-' + i, deliveryGroup: 'API', turns: 2, worktree: makeWorktree(), phase: 'failed',
  }));
  const seen: Record<string, string> = {};
  function next(runs = rows, compactions = 0, accept = true) {
    const msg = deliveryNotice(runs, seen, compactions)!;
    assert.ok(msg && msg.source.kind === 'octopus-delivery');
    if (accept) Object.assign(seen, msg.source.versions);
    return JSON.parse((msg.content[0] as { text: string }).text.split('\n')[1]!)[0];
  }
  assert.equal(next().members.length, 3);
  assert.equal(deliveryNotice(rows.toReversed(), seen), undefined);
  rows[1]!.turns = 3;
  const delta = next(rows, 0, false);
  assert.deepEqual(delta.changedMembers, [{ runId: 'member-1', turn: 3, state: 'interrupted' }]);
  assert.equal(delta.members, undefined);
  assert.deepEqual(next(), delta);
  assert.equal(deliveryNotice(rows, seen), undefined);
  rows[1]!.phase = 'running';
  assert.equal(next().changedMembers[0].state, 'live');
  assert.equal(next(rows.slice(1)).members.length, 2);
  assert.equal(next().members.length, 3);
  assert.equal(next(rows, 1).members.length, 3);
  assert.equal(deliveryNotice(rows, seen, 1), undefined);
});

test('delivery never acknowledges unsent members beyond the page limit', () => {
  const rows = Array.from({ length: 23 }, (_, i) => makeRun({
    runId: 'member-' + i, deliveryGroup: 'API', turns: 2, worktree: makeWorktree(), phase: 'failed',
  }));
  const seen: Record<string, string> = {};
  const ids: string[] = [];
  for (const count of [20, 3]) {
    const msg = deliveryNotice(rows, seen)!;
    assert.ok(msg && msg.source.kind === 'octopus-delivery');
    Object.assign(seen, msg.source.versions);
    const update = JSON.parse((msg.content[0] as { text: string }).text.split('\n')[1]!)[0];
    const entries = update.members ?? update.changedMembers;
    assert.equal(entries.length, count);
    for (const entry of entries) ids.push(entry.runId);
  }
  assert.deepEqual(ids.sort(), rows.map(r => r.runId).sort());
  assert.equal(deliveryNotice(rows, seen), undefined);
});
