import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { AccountEgressSnapshot } from '../src/core/agy-types.ts';
import { EgressBlockedError, EgressGuard, type EgressGuardOptions } from '../src/adapter/engines/agy/runtime/egress-guard.ts';

type Probe = Omit<AccountEgressSnapshot, 'checkedAt' | 'expiresAt'>;
const supported: Probe = { status: 'supported', country: 'US', ipMasked: null, proxyMode: 'direct', probeSource: 'fixture' };
const unsupported: Probe = { ...supported, status: 'unsupported', country: 'CN' };
const request = { accountId: 'a', env: {}, mode: 'block' } as const;

function fixture(initial = supported, ttls: Pick<EgressGuardOptions, 'supportedTtlMs' | 'supportedStaleTtlMs'> = {}) {
  let now = 0;
  const refresh = Promise.withResolvers<Probe>();
  const calls: NodeJS.ProcessEnv[] = [];
  const guard = new EgressGuard({ ...ttls, now: () => now, probeFn: async (_id, env) => {
    calls.push(env!);
    return calls.length === 1 ? initial : refresh.promise;
  } });
  return { guard, refresh, calls, advanceTo: (ms: number) => { now = ms; } };
}

test('soft expiry serves a copy immediately, shares one refresh, and blocks after an unsupported result', async () => {
  const { guard, calls, advanceTo, refresh } = fixture();
  const initial = await guard.assertAllowed(request);
  assert.deepEqual(initial, { ...supported, checkedAt: 0, expiresAt: 300_000 });
  advanceTo(299_999);
  assert.deepEqual(await guard.assertAllowed(request), initial);
  assert.equal(calls.length, 1);
  advanceTo(300_000);
  const [block, warn] = await Promise.all([guard.assertAllowed(request), guard.assertAllowed({ ...request, mode: 'warn' })]);
  assert.deepEqual(block, initial);
  assert.deepEqual(warn, initial);
  assert.notEqual(block, warn);
  assert.deepEqual(guard.getSnapshot('a', {}), initial);
  assert.equal(calls.length, 2);
  const strict = guard.assertAllowed({ ...request, mode: 'strict' });
  refresh.resolve(unsupported);
  await assert.rejects(strict, EgressBlockedError);
  await assert.rejects(guard.assertAllowed(request), EgressBlockedError);
  assert.equal(calls.length, 2);
});

async function runCases<T extends string>(cases: readonly T[], fn: (item: T) => Promise<void>) {
  const failures: Error[] = [];
  for (const item of cases) {
    try {
      await fn(item);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      failures.push(new Error(`${JSON.stringify(item)}: ${detail}`, { cause }));
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} cases failed`);
}

test('waits for a new probe for strict, explicit check, force, hard expiry, and proxy change', async () => {
  await runCases(['strict', 'explicit check', 'force', 'hard expiry', 'proxy change'] as const, async (scenario) => {
    const { guard, calls, advanceTo, refresh } = fixture();
    await guard.assertAllowed(request);
    advanceTo(scenario === 'hard expiry' ? 1_800_000 : 300_000);
    const env = scenario === 'proxy change' ? { HTTPS_PROXY: 'http://other.invalid' } : {};
    const check = scenario === 'explicit check' ? guard.check('a', env)
      : scenario === 'force' ? guard.check('a', env, { force: true, allowStaleSupported: true })
      : guard.assertAllowed({ ...request, env, mode: scenario === 'strict' ? 'strict' : 'block' });
    let finished = false;
    void check.then(() => { finished = true; }, () => { finished = true; });
    await setImmediate();
    assert.deepEqual(calls, [{}, env]);
    assert.equal(finished, false);
    refresh.resolve(unsupported);
    if (scenario === 'explicit check' || scenario === 'force') assert.equal((await check)?.status, 'unsupported');
    else await assert.rejects(check, EgressBlockedError);
  });
});

test('unsupported, unknown, and error cannot use stale allowance', async () => {
  await runCases(['unsupported', 'unknown', 'error'] as const, async (status) => {
    const { guard, calls, advanceTo, refresh } = fixture({ ...supported, status });
    await guard.check('a', {});
    advanceTo(60_000);
    const check = guard.assertAllowed(request);
    refresh.resolve(supported);
    assert.equal((await check)?.status, 'supported');
    assert.equal(calls.length, 2);
  });
});

test('a configured shorter hard TTL keeps the entry fresh through its soft TTL', async () => {
  const { guard, calls, advanceTo, refresh } = fixture(supported, { supportedTtlMs: 10, supportedStaleTtlMs: 5 });
  const initial = await guard.assertAllowed(request);
  advanceTo(9);
  assert.deepEqual(await guard.assertAllowed(request), initial);
  advanceTo(10);
  const next = guard.assertAllowed(request);
  refresh.resolve(unsupported);
  await assert.rejects(next, EgressBlockedError);
  assert.equal(calls.length, 2);
});

test('a cancelled waiter and a failed background refresh allow a subsequent retry', async () => {
  const { guard, calls, advanceTo, refresh } = fixture();
  await guard.assertAllowed(request);
  advanceTo(300_000);
  await guard.assertAllowed(request);
  const ac = new AbortController();
  const waiter = guard.check('a', {}, { signal: ac.signal });
  ac.abort();
  await assert.rejects(waiter, { name: 'AbortError' });
  assert.equal(calls.length, 2);
  refresh.reject(new Error('probe unavailable'));
  await setImmediate();
  await assert.rejects(guard.check('a', {}), /probe unavailable/);
  assert.equal(calls.length, 3);
});

test('a pending background refresh preserves a newer runtime region rejection', async () => {
  const { guard, advanceTo, refresh } = fixture();
  await guard.assertAllowed(request);
  advanceTo(300_000);
  await guard.assertAllowed(request);
  const waiter = guard.assertAllowed({ ...request, mode: 'strict' });
  guard.recordGeoRejection('a', {});
  refresh.resolve(supported);
  await assert.rejects(waiter, EgressBlockedError);
  await assert.rejects(guard.assertAllowed(request), EgressBlockedError);
});
