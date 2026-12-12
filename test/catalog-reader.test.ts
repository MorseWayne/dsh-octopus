import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatalogReader } from '../src/ui/catalog-reader.ts';
import type { ProfileCatalog } from '../src/ui/activation-request.ts';

test('a catalog failure can be retried manually, while an unmounted reader ignores its late reply', async () => {
  const first = Promise.withResolvers<{ok: true; value: ProfileCatalog}>();
  const second = Promise.withResolvers<{ok: true; value: ProfileCatalog}>();
  const third = Promise.withResolvers<{ok: true; value: ProfileCatalog}>();
  const queries = [first, second, third];
  let requests = 0;
  const reader = createCatalogReader(() => queries[requests++]!.promise, async () => 3, () => []);
  const dispose = reader.subscribe(() => {});
  first.reject(new Error('offline failure'));
  await Promise.resolve();
  assert.equal(reader.getSnapshot().error, 'offline failure');
  reader.retry();
  const catalog = {groups:[], failures:[]};
  second.resolve({ok:true, value:catalog});
  await Promise.resolve();
  assert.equal(reader.getSnapshot().catalog, catalog);
  assert.equal(reader.getSnapshot().error, undefined);
  reader.retry();
  dispose();
  third.resolve({ok:true,value:catalog});
  await Promise.resolve();
  assert.equal(reader.getSnapshot().catalog, undefined);
  assert.equal(requests,3);
});

test('a reconnect during collapse stays unverified across remounts until the new connection confirms its revision', async () => {
  let reads = 0;
  let revision: number | undefined;
  const reader = createCatalogReader(async () => {
    reads++;
    return { ok: true, value: { groups: [], failures: [] } };
  }, async () => revision, () => []);
  reader.reconnect();
  assert.equal(reads, 0);
  const release = reader.subscribe(() => {});
  await Promise.resolve();
  assert.equal(reader.getSnapshot().revisionPending, true);
  release();
  revision = 9;
  const remount = reader.subscribe(() => {});
  assert.equal(reader.getSnapshot().revisionPending, true);
  await Promise.resolve();
  assert.equal(reader.getSnapshot().revisionPending, false);
  assert.equal(reader.getSnapshot().confirmedRevision, 9);
  remount();
});
