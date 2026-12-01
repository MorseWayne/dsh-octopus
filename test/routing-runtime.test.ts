import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveAuthorization, assertAuthorizedRoute } from '../src/adapter/dsh/authorization.ts';
import { resolveActiveRegistry, requiredGrantPairs } from '../src/core/active-registry.ts';
import { NativeHarness, customCategory, explicitTarget, safeRouting } from './helpers.ts';

const pair = (model: string) => ({ provider: 'p', model });

test('unrecorded authorization only allows the exact parent pair; explicit policy does not automatically grant parent', () => {
  assert.doesNotThrow(() => assertAuthorizedRoute(null, pair('a'), pair('a')));
  assert.throws(() => assertAuthorizedRoute(null, pair('a'), pair('b')), /not authorized/);
  assert.doesNotThrow(() => assertAuthorizedRoute([pair('b')], pair('a'), pair('b')));
  assert.throws(() => assertAuthorizedRoute([pair('b')], pair('a'), pair('a')), /not authorized/);
  assert.throws(() => assertAuthorizedRoute([], pair('a'), pair('a')), /not authorized/);
});

test('live host settings are detached, validated on read, and immediately reflect replacement', async t => {
  const h = await NativeHarness.create(); t.after(() => h.close());
  assert.equal(liveAuthorization(h.ctx), null);
  h.setRoutes([pair('a')]);
  const first = liveAuthorization(h.ctx);
  h.setRoutes([pair('b')]);
  assert.deepEqual(first,[pair('a')]);
  assert.deepEqual(liveAuthorization(h.ctx),[pair('b')]);
  for (const invalid of [[], [{ model:'a' }], [pair('a'),pair('a')]]) {
    h.setRoutes(invalid as never);
    assert.throws(() => liveAuthorization(h.ctx), {code:'INVALID_MODEL_SELECTION_SETTINGS'});
  }
});

test('live team status and the core registry agree; categorization is not model authorization', async t => {
  const initial = safeRouting();
  const harness = await NativeHarness.create({ routing: initial }); t.after(() => harness.close());
  const lead = await harness.lead();
  const after = safeRouting(); after.builtins.quick = { enabled: false, binding: explicitTarget('fast') };
  after.custom.push(customCategory('custom-runtime', { binding: explicitTarget('review', 'high') }));
  harness.updatePolicy({ routing: after });
  const registry = resolveActiveRegistry(after);
  const status = await harness.status(lead);
  assert.deepEqual(status.categories.map(category => [category.id, category.source, category.target]),
    registry.entries.map(category => [category.id, category.bindingSource, category.effectiveTarget]));
  assert.deepEqual(requiredGrantPairs(registry), [{ provider: 'offline', model: 'review' }]);
  await assert.rejects(harness.delegate(lead, 'quick'), /Active category IDs/);
  await assert.rejects(harness.delegate(lead, 'custom-runtime'), /not authorized/);
  assert.deepEqual((await harness.status(lead)).executions, []);
});
