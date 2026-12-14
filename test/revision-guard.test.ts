import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createRevisionGuard } from '../src/ui/revision-guard.ts';

test('settings verify only on reconnect, coalesce events and ignore superseded replies', async () => {
  const reads: PromiseWithResolvers<number>[] = [];
  let retry!: () => void;
  const guard = createRevisionGuard(() => {
    const read = Promise.withResolvers<number>();
    reads.push(read);
    return read.promise;
  }, listener => { retry = listener; return []; });
  const release = guard.subscribe(() => {});
  retry();
  assert.equal(reads.length, 0);
  guard.reconnect();
  guard.reconnect();
  reads[0]!.resolve(4);
  await tick();
  assert.equal(guard.getSnapshot().revisionPending, true);
  retry();
  reads[1]!.resolve(6);
  await tick();
  assert.equal(guard.getSnapshot().revisionPending, true);
  reads[2]!.resolve(7);
  await tick();
  assert.deepEqual(guard.getSnapshot(), {revisionPending: false, confirmedRevision: 7});
  release();
});

test('an unmounted editor stays locked until the next connection confirms a revision', async () => {
  let revision: number | undefined;
  let calls = 0;
  const guard = createRevisionGuard(async () => { calls++; return revision; }, () => []);
  guard.reconnect();
  assert.equal(calls, 0);
  const release = guard.subscribe(() => {});
  await tick();
  assert.ok(guard.getSnapshot().revisionPending);
  release();
  revision = 9;
  const stop = guard.subscribe(() => {});
  await tick();
  assert.equal(guard.getSnapshot().confirmedRevision,9);
  stop();
});
