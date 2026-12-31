import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as router from '../src/index.ts'
import { AgyProjectLimitError } from '../src/core/agent-adapter.ts'
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts'
import { MODEL_FAMILY_ORDER } from '../src/core/agy-account-routing.ts'
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts'
import { NativeHarness } from './helpers.ts'

const profiles = [
  { id: 'a', gcpProjectId: 'shared-project' },
  { id: 'b', gcpProjectId: 'shared-project' },
  { id: 'c', gcpProjectId: 'other-project' },
]
const model = 'gemini-4-neon'
const limit = new Error('QUOTA_EXHAUSTED: Your project has reached its spending limit. Contact your administrator to increase the limit.')
const code = 'PROJECT_SPENDING_LIMIT'
const hour = 3_600_000

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const accounts = new MultiAccountPool({ accounts: profiles, preferredAccountId: 'a' })
  t.after(() => accounts.dispose())
  return accounts
}

test('AGY project limits cover all families, discovery and leases, including concurrent success', async t => {
  const pool = fixture(t)
  const pending = await pool.acquire('session', model)
  const until = Date.now() + hour
  pool.reportFailure('a', model, limit, { code })
  pool.reportSuccess('a', model)
  pending.release()
  pool.markAuthVerified('b')
  t.mock.timers.tick(10_000)
  pool.reportFailure('b', 'claude', limit, { code })
  for (const account of pool.getHealthSnapshots()) {
    const eligible = account.id === 'c'
    assert.equal(pool.isAccountEligible(account.id), eligible)
    for (const family of MODEL_FAMILY_ORDER) {
      assert.equal(pool.isAccountEligible(account.id, family), eligible)
      assert.equal(account.families[family]?.cooldownUntil, eligible ? undefined : until)
    }
  }
  assert.equal(pool.shouldSwitchSessionAccount('a', model), true)
  await assert.rejects(pool.leaseAccount('b', 'claude', new AbortController().signal), /unavailable/)
  const next = await pool.acquire('session', model)
  assert.equal(next.accountId, 'c')
  next.release()
  pool.setModelRouting({ models: { [model]: { accountId: 'a', fallback: 'strict' } } })
  await assert.rejects(pool.acquire('session', model), /项目已达到消费上限/)
  t.mock.timers.tick(hour - 10_000)
  assert.equal(pool.isAccountEligible('a', model), true)
  assert.deepEqual(pool.getHealthSnapshots()[1]!.families, {})
})

test('AGY project cooldown follows live project membership across profile reloads', t => {
  const pool = fixture(t)
  pool.reportFailure('a', model, limit, { code })
  pool.syncProfiles([{ id: 'a', gcpProjectId: 'other-project' }])
  assert.equal(pool.isAccountEligible('a', model), true)
  pool.syncProfiles([{ id: 'new', gcpProjectId: 'shared-project' }, { id: 'a' }])
  assert.equal(pool.isAccountEligible('new', 'gpt'), false)
  assert.equal(pool.getHealthSnapshots()[0]!.families.other?.cooldownUntil, Date.now() + hour)
  assert.equal(pool.isAccountEligible('a', model), true)
})

test('AGY rechecks a pending credential slot against a peer’s new project cooldown', async t => {
  const released: string[] = []
  const pool = new MultiAccountPool({
    accounts: profiles, preferredAccountId: 'a',
    slotManager: {
      async acquire(accountId) {
        return { accountId, leaseId: accountId, switched: false, async release() { released.push(accountId) } }
      },
    },
  })
  t.after(() => pool.dispose())
  const pending = pool.acquire('session', model)
  pool.reportFailure('b', 'claude', limit, { code })
  const lease = await pending
  assert.deepEqual(released, ['a'])
  assert.equal(lease.accountId, 'c')
  lease.release()
})

test('AGY named leases distinguish an isolated project block from other changes during the wait', async t => {
  for (const variant of ['project', 'ordinary', 'mixed', 'geo', 'disabled', 'reassigned', 'removed', 'strict', 'abort', 'release']) {
    const profile = profiles[0]!
    const controller = new AbortController()
    const slot = Promise.withResolvers<void>()
    let releases = 0
    const pool = new MultiAccountPool({
      accounts: [profile],
      slotManager: {
        async acquire(accountId) {
          await slot.promise
          return { accountId, leaseId: 'test', switched: false, async release() {
            releases++
            if (variant === 'release') pool.clearCooldown()
          } }
        },
      },
    })
    t.after(() => pool.dispose())
    const pending = pool.leaseAccount('a', model, controller.signal)
    if (variant === 'ordinary' || variant === 'mixed') pool.reportFailure('a', model, '429')
    if (variant === 'geo') pool.markGeoBlocked('a', Date.now() + hour)
    if (variant === 'disabled') pool.syncProfiles([{ ...profile, enabled: false }])
    if (variant === 'reassigned') pool.syncProfiles([{ ...profile, gcpProjectId: 'other-project' }])
    if (variant === 'removed') { pool.syncProfiles([]); pool.syncProfiles([profile]) }
    if (variant === 'strict') pool.setModelRouting({ models: { [model]: { accountId: 'a', fallback: 'strict' } } })
    if (variant === 'abort') controller.abort()
    if (variant !== 'ordinary') pool.reportFailure('a', model, limit, { code })
    slot.resolve()
    await assert.rejects(pending, err => {
      assert.equal(err instanceof AgyProjectLimitError, variant === 'project', variant)
      if (err instanceof AgyProjectLimitError) assert.equal(err.phase, 'lease')
      if (variant === 'abort') assert.equal((err as Error).name, 'AbortError')
      return true
    })
    assert.equal(releases, 1, variant)
  }
})

test('AGY upstream reset supersedes estimates, resists stale reports and respects the 24h ceiling', t => {
  const pool = fixture(t)
  for (const resetAt of [Date.now(), NaN, Infinity]) {
    pool.reportFailure('a', model, limit, { code, resetAt })
    assert.equal(pool.getHealthSnapshots()[1]!.families.claude?.cooldownUntil, Date.now() + hour)
    pool.clearCooldown()
  }
  pool.reportFailure('a', model, limit, { code })
  for (const delta of [50_000, 90_000, 30_000]) {
    pool.reportFailure('b', model, limit, { code, resetAt: Date.now() + delta })
  }
  pool.reportFailure('a', model, limit, { code })
  t.mock.timers.tick(89_999)
  assert.equal(pool.isAccountEligible('a', model), false)
  t.mock.timers.tick(1)
  assert.equal(pool.isAccountEligible('a', model), true)
  pool.reportFailure('a', model, limit, { code, resetAt: Date.now() + 48 * hour })
  assert.equal(pool.getHealthSnapshots()[1]!.families.other?.cooldownUntil, Date.now() + 24 * hour)
})

test('AGY explicit clear releases the shared project only, preserving independent family and quota blocks', t => {
  const pool = fixture(t)
  const resetAt = Date.now() + 2 * hour
  pool.reportFailure('a', 'claude', '429', { resetAt })
  pool.updateQuota('a', 'gpt', { fiveHour: { remainingFraction: 0, resetAt } })
  pool.reportFailure('a', model, limit, { code })
  pool.reportFailure('c', model, limit, { code })
  assert.equal(pool.getHealthSnapshots()[0]!.families.claude?.cooldownUntil, resetAt)
  pool.clearCooldown('missing')
  assert.equal(pool.isAccountEligible('a', model), false)
  pool.clearCooldown('b')
  assert.equal(pool.isAccountEligible('a', model), true)
  assert.equal(pool.isAccountEligible('b', model), true)
  assert.equal(pool.isAccountEligible('a', 'claude'), false)
  assert.equal(pool.isAccountEligible('a', 'gpt'), false)
  assert.equal(pool.isAccountEligible('c', model), false)
  pool.clearCooldown()
  assert.equal(pool.isAccountEligible('c', model), true)
  assert.equal(pool.isAccountEligible('a', 'gpt'), false)
})

test('AGY requires a trusted code, quota classification and known project before sharing failures', t => {
  const pool = fixture(t)
  pool.reportFailure('a', model, limit)
  pool.reportFailure('a', model, '429', { code: 'QUOTA_EXHAUSTED' })
  assert.equal(pool.getHealthSnapshots()[0]!.families['gemini-pro']?.cooldownUntil, Date.now() + 60_000)
  assert.equal(pool.isAccountEligible('a', 'claude'), true)
  assert.equal(pool.isAccountEligible('b', model), true)
  pool.clearCooldown()
  pool.reportFailure('a', model, 'network error', { code })
  assert.equal(pool.isAccountEligible('a', model), true)
  pool.reportFailure('a', model, 'TOS_VIOLATION 429', { code })
  assert.equal(pool.getHealthSnapshots()[0]!.tosBlocked, true)
  assert.equal(pool.isAccountEligible('b', model), true)
  for (const gcpProjectId of [undefined, '', 'invalid project']) {
    pool.clearCooldown()
    pool.syncProfiles([{ id: 'a', gcpProjectId }, { id: 'b', gcpProjectId }])
    pool.reportFailure('a', model, limit, { code })
    assert.equal(pool.getHealthSnapshots()[0]!.families['gemini-pro']?.cooldownUntil, Date.now() + 30_000)
    assert.equal(pool.isAccountEligible('a', 'claude'), true)
    assert.equal(pool.isAccountEligible('b', model), true)
  }
})

test('AGY session failure forwarding invalidates router discovery on block, expiry and manual clear', async t => {
  const routing = createDefaultRoutingConfig()
  const h = await NativeHarness.create({ routing }, { mountRouter: false })
  t.after(() => h.close())
  const agyBin = fileURLToPath(new URL('./fixtures/octopus-agy-peer.mjs', import.meta.url))
  let runtime!: router.TeamRouter
  h.routerFiber = await h.ctx.plugin({
    ...router,
    async apply(ctx: Context, cfg: router.Config) {
      runtime = new router.TeamRouter(ctx, cfg)
      await runtime.start()
    },
  }, { routing, stateDir: join(h.directory, 'state'), agyAcp: { accounts: [], agyBin, geoFenceMode: 'off' } })
  const engine = runtime.agyEngine
  assert.equal(engine.active, true)
  engine.accounts.syncProfiles(profiles)
  const invalidated: string[] = []
  t.mock.method(runtime.localAgents.discovery, 'invalidateAgent', (id: string) => invalidated.push(id))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const resetAt = Date.now() + 60_000
  engine.pool.reportAccountFailure('a', model, limit, { code, resetAt })
  assert.equal(engine.pool.getAccountHealthSnapshots()[1]!.families.other?.cooldownUntil, resetAt)
  engine.pool.reportAccountFailure('b', model, limit, { code, resetAt })
  assert.deepEqual(invalidated, ['agy'])
  t.mock.timers.tick(60_000)
  assert.deepEqual(invalidated, ['agy', 'agy'])
  engine.pool.reportAccountFailure('b', model, limit, { code })
  engine.pool.clearAccountCooldown('a')
  assert.equal(engine.accounts.isAccountEligible('b', model), true)
  assert.deepEqual(invalidated, ['agy', 'agy', 'agy', 'agy'])
  t.mock.timers.reset()
})
