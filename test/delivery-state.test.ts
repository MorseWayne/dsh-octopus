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
