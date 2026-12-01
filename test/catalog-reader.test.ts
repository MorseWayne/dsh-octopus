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
