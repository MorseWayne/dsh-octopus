import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildAccountEnv, MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts'
import { BUSINESS_QUOTA_UNAVAILABLE, readAccountQuota, readDirectAccountQuota } from '../src/adapter/engines/agy/runtime/account-quota.ts'
import {
  AccountStore, detectAccountIdentityFromHome, inspectAccountAuthStatus, readAccountAuthFromHome,
} from '../src/adapter/engines/agy/runtime/account-store.ts'

const legacy = 'antigravity-oauth-token'
const unified = legacy + '-unified'
const marker = unified + '-session'
const personal = { email: 'user@example.test', token: { refresh_token: 'offline-personal' } }
const business = { unified: true, auth_method: 'gcp', user_tier: 'enterprise', id_token_email: 'work@example.test',
  token: { refresh_token: 'offline-business' } }
const signal = new AbortController().signal
const cli = (home: string) => join(home, '.gemini', 'antigravity-cli')
const acp = (home: string) => join(home, '.gemini', 'antigravity-acp')
const put = (dir: string, name: string, value: unknown) =>
  writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agy-offline-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'isolated')
  mkdirSync(cli(home), { recursive: true, mode: 0o700 })
  mkdirSync(acp(home), { mode: 0o700 })
  const store = new AccountStore({ filePath: join(root, 'accounts.json') })
  return { home, store }
}

test('legacy flat and nested, unified alone and empty legacy are detected locally without writing', async t => {
  const { home } = fixture(t)
  const profile = { id: 'isolated', homeDir: home }
  put(cli(home), legacy, { refresh_token: 'offline' })
  assert.equal(inspectAccountAuthStatus(profile), 'logged_in')
  put(cli(home), legacy, personal)
  assert.deepEqual(await detectAccountIdentityFromHome(home), { email: personal.email })
  rmSync(join(cli(home), legacy))
  put(acp(home), unified, { ...personal, unified: true, email: 'new@example.test' })
  assert.equal(inspectAccountAuthStatus(profile), 'logged_in')
  put(cli(home), legacy, '')
  assert.deepEqual(await detectAccountIdentityFromHome(home), { email: 'new@example.test' })
  assert.deepEqual(readdirSync(acp(home)), [unified])
  assert.equal(statSync(join(cli(home), legacy)).size, 0)
})

test('session selects one store before method checks, even with stale personal credentials', async t => {
  const { home } = fixture(t)
  put(cli(home), legacy, personal)
  put(acp(home), unified, business)
  assert.equal(readAccountAuthFromHome(home).email, personal.email)
  assert.equal(readAccountAuthFromHome(home, 'oauth-business').authStatus, 'not_logged_in')
  put(acp(home), marker, '')
  assert.equal(readAccountAuthFromHome(home).email, business.id_token_email)
  assert.equal(readAccountAuthFromHome(home, 'oauth-personal').authStatus, 'not_logged_in')
  assert.deepEqual(await detectAccountIdentityFromHome(home, { outputText: personal.email }), {})
  for (const invalid of ['{', '', {}, { auth_method: 'gcp', ...personal }, { ...personal, auth_method: 'unknown' }]) {
    put(acp(home), unified, invalid)
    assert.equal(readAccountAuthFromHome(home).authStatus, 'not_logged_in')
  }
  rmSync(join(acp(home), unified))
  assert.equal(readAccountAuthFromHome(home).authStatus, 'not_logged_in')
})

test('managed identity follows the selected session without falling back to a matching legacy file', t => {
  const { home } = fixture(t)
  const profile = { id: 'account', source: 'managed', homeDir: home, email: personal.email, authMethod: 'oauth-personal' } as const
  put(cli(home), legacy, { refresh_token: 'offline' })
  assert.equal(inspectAccountAuthStatus(profile), 'logged_in')
  put(cli(home), legacy, personal)
  put(cli(home), unified, { unified: true, token: { ...personal.token, email: 'other@example.test' } })
  assert.equal(inspectAccountAuthStatus(profile), 'logged_in')
  put(cli(home), marker, '')
  assert.equal(inspectAccountAuthStatus(profile), 'not_logged_in')
  assert.equal(inspectAccountAuthStatus({ ...profile, email: 'OTHER@example.test' }), 'logged_in')
  const claims = Buffer.from(JSON.stringify({ email: 'other@example.test' })).toString('base64url')
  put(cli(home), unified, { token: { ...personal.token, id_token: 'offline.' + claims + '.fixture' } })
  assert.equal(inspectAccountAuthStatus(profile), 'not_logged_in')
  assert.equal(inspectAccountAuthStatus({ id: 'system', source: 'host' }), 'unknown')

  const enterprise = { ...profile, email: business.id_token_email, authMethod: 'oauth-business', gcpProjectId: 'project-one' } as const
  put(cli(home), unified, { ...business, project_id: 'project-two' })
  assert.equal(inspectAccountAuthStatus(enterprise), 'not_logged_in')
  assert.equal(inspectAccountAuthStatus({ ...enterprise, gcpProjectId: 'project-two' }), 'logged_in')
  put(cli(home), unified, business)
  assert.equal(inspectAccountAuthStatus(enterprise), 'logged_in')
})

test('explicit takeover can rebind a managed account to the selected personal identity', t => {
  const { store } = fixture(t)
  const pending = store.preparePendingAccountHome('first')
  put(cli(pending), legacy, personal)
  const account = store.commitPendingAccount({ pendingId: 'first', authMethod: 'oauth-personal' })
  const before = store.toAccountProfile(account)
  const dir = cli(before.homeDir!)
  put(dir, unified, { token: personal.token, unified: true, id_token_email: 'other@example.test' })
  put(dir, marker, '')
  assert.equal(inspectAccountAuthStatus(before), 'not_logged_in')
  const after = store.syncManagedAccountAuthFromDisk(account.id, false)
  assert.equal(after.email, 'other@example.test')
  assert.equal(inspectAccountAuthStatus(store.toAccountProfile(after)), 'logged_in')
  assert.equal(inspectAccountAuthStatus(before), 'not_logged_in')
})

test('unsafe token and marker links block status and isolated leases', async t => {
  const { home } = fixture(t)
  const profile = { id: 'isolated', homeDir: home, env: { SSH_CONNECTION: 'fixture' } }
  put(cli(home), legacy, personal)
  put(acp(home), unified, personal)
  const pool = new MultiAccountPool({ accounts: [profile] })
  for (const name of [marker, unified]) {
    const file = join(acp(home), name)
    rmSync(file, { force: true })
    for (const link of [symlinkSync, linkSync]) {
      link(join(cli(home), legacy), file)
      assert.equal(inspectAccountAuthStatus(profile), 'not_logged_in')
      await assert.rejects(pool.acquireQuotaLease(profile.id), /未隔离/)
      rmSync(file)
    }
  }
})

test('manual business takeover binds verification to the session, rolls back publication and retries', async t => {
  const { store } = fixture(t)
  const { accountId, manualCommand } = store.prepareManualEnterpriseLogin({ gcpProjectId: 'project-demo' })
  for (const key of ['AGY_ACP_FORCE_FILE_STORAGE=1', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1', 'SSH_CONNECTION='])
    assert.ok(manualCommand.includes(key))
  const target = store.resolveManagedAccountHome(accountId)
  const pendingId = 'manual-' + accountId
  const pending = store.resolvePendingAccountHome(pendingId)
  const installation = join(cli(target), 'installation_id')
  const original = readFileSync(installation)
  put(cli(target), legacy, personal)
  put(cli(target), 'settings.json', { theme: 'dark' })
  put(acp(target), 'keep', 'untouched')
  put(acp(target), unified, personal)
  put(acp(target), marker, 'old-session')
  put(cli(pending), unified, business)
  const verify = (action?: () => void) => store.verifyAndCommitPendingEnterprise(
    { pendingId, targetAccountId: accountId }, signal, async home => {
      assert.equal(home, pending)
      assert.ok(existsSync(join(cli(home), marker)))
      assert.equal(readAccountAuthFromHome(home).gcpProjectId, 'project-demo')
      assert.equal(readAccountAuthFromHome(target).email, personal.email)
      action?.()
      return ['offline-model']
    })
  await assert.rejects(verify(() => { throw new Error('empty catalog') }), /empty catalog/)
  await assert.rejects(verify(() => put(cli(pending), marker, 'opaque')), /核验期间已更改/)
  await assert.rejects(verify(() => put(cli(target), legacy, { ...personal, name: 'refreshed' })), /目标账号/)
  await assert.rejects(verify(() => put(acp(target), marker, 'external-session')), /目标账号/)
  const failure = t.mock.method(store as unknown as { persist(): void }, 'persist', () => { throw new Error('publication failed') })
  await assert.rejects(verify(), /publication failed/)
  failure.mock.restore()
  assert.equal(readFileSync(join(acp(target), marker), 'utf8'), 'external-session')
  assert.equal(readAccountAuthFromHome(target).email, personal.email)
  assert.ok(!existsSync(join(cli(target), unified)))
  assert.ok(store.hasManualPendingLogin(accountId))
  const { account, catalog } = await verify()
  assert.deepEqual(catalog, ['offline-model'])
  assert.equal(account.authVerification, 'verified')
  assert.equal(account.userTier, business.user_tier)
  assert.equal(readAccountAuthFromHome(target, 'oauth-business').email, business.id_token_email)
  assert.equal(readFileSync(join(cli(target), marker), 'utf8'), 'opaque')
  assert.equal(statSync(join(cli(target), marker)).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(acp(target)), ['keep'])
  assert.ok(!existsSync(join(cli(target), legacy)))
  assert.equal(JSON.parse(readFileSync(join(cli(target), 'settings.json'), 'utf8')).theme, 'dark')
  assert.deepEqual(readFileSync(installation), original)
  assert.ok(!store.hasManualPendingLogin(accountId))
  assert.doesNotMatch(readFileSync(store.filePath, 'utf8'), /offline-|opaque|refresh_token/)
})

test('reusing a removed account ID isolates the retained HOME and rolls back a failed publication', t => {
  const { store } = fixture(t)
  const old = store.preparePendingAccountHome('old')
  put(cli(old), legacy, personal)
  put(cli(old), 'settings.json', { theme: 'old' })
  put(acp(old), 'history', 'retained')
  const { id } = store.commitPendingAccount({ pendingId: 'old', authMethod: 'oauth-personal' })
  const home = store.resolveManagedAccountHome(id)
  const installation = readFileSync(join(cli(home), 'installation_id'))
  store.removeAccount(id, { purgeData: false })

  // A different email with the same local part produces the same account ID.
  const pending = store.preparePendingAccountHome('new')
  const email = 'user@another.test'
  put(cli(pending), unified, { ...personal, unified: true, email })
  put(cli(pending), 'installation_id', 'pending-installation')
  put(cli(pending), 'settings.json', { theme: 'new' })
  const commit = () => store.commitPendingAccount({ pendingId: 'new', authMethod: 'oauth-personal' })
  const failure = t.mock.method(store as unknown as { persist(): void }, 'persist', () => { throw new Error('publication failed') })
  assert.throws(commit, /publication failed/)
  failure.mock.restore()
  assert.deepEqual(store.listManaged(), [])
  assert.equal(readAccountAuthFromHome(home).email, personal.email)
  assert.equal(readFileSync(join(acp(home), 'history'), 'utf8'), 'retained')
  assert.deepEqual(readFileSync(join(cli(home), 'installation_id')), installation)
  assert.equal(readFileSync(join(cli(pending), 'installation_id'), 'utf8'), 'pending-installation')
  assert.equal(readAccountAuthFromHome(pending).email, email)
  assert.ok(!existsSync(join(cli(pending), marker)))

  assert.equal(commit().id, id)
  assert.equal(readAccountAuthFromHome(home).email, email)
  assert.deepEqual(readFileSync(join(cli(home), 'installation_id')), installation)
  assert.ok(existsSync(join(cli(home), marker)))
  assert.ok(!existsSync(join(acp(home), 'history')))
  assert.deepEqual(JSON.parse(readFileSync(join(cli(home), 'settings.json'), 'utf8')), { theme: 'new' })
  const backups = readdirSync(store.accountsRootDir).filter(name => name.startsWith('.backup-'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(acp(join(store.accountsRootDir, backups[0]!)), 'history'), 'utf8'), 'retained')
})

test('fresh commit, re-login and explicit recovery preserve native names and remove stale sessions', t => {
  const { store } = fixture(t)
  const first = store.preparePendingAccountHome('first')
  put(cli(first), legacy, '')
  put(cli(first), unified, personal)
  const account = store.commitPendingAccount({ pendingId: 'first', authMethod: 'oauth-personal' })
  const home = store.resolveManagedAccountHome(account.id)
  assert.equal(statSync(join(cli(home), marker)).size, 0)
  assert.ok(!existsSync(join(cli(home), legacy)))
  const unchanged = store.guardManagedLogin(account.id)
  put(cli(home), unified, { ...personal, name: 'changed while logging in' })
  assert.throws(unchanged, /目标账号/)
  for (const name of [unified, legacy]) {
    const pending = store.preparePendingAccountHome('again')
    put(acp(pending), name, { ...personal, email: 'again@example.test' })
    store.commitPendingAccount({ pendingId: 'again', targetAccountId: account.id, authMethod: 'oauth-personal' })
    assert.equal(readAccountAuthFromHome(home).email, 'again@example.test')
    assert.ok(existsSync(join(acp(home), name)))
    assert.equal(existsSync(join(acp(home), marker)), name === unified)
    assert.ok(!existsSync(join(cli(home), marker)))
    assert.ok(!existsSync(join(cli(home), unified)))
  }
  rmSync(join(acp(home), legacy))
  put(cli(home), unified, { ...business, project_id: 'project-demo', user_tier: undefined })
  assert.equal(store.syncManagedAccountAuthFromDisk(account.id, false).gcpProjectId, 'project-demo')
  assert.equal(statSync(join(cli(home), marker)).size, 0)
})

test('direct quota requires a single private personal file and a matching isolated environment', async t => {
  const { home } = fixture(t)
  const env = buildAccountEnv({ id: 'isolated', homeDir: home, env: { SSH_CONNECTION: 'fixture' } })!
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
  assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, '1')
  let calls = 0
  const profile = { id: 'isolated', homeDir: home, source: 'managed' as const, email: personal.email }
  const probe = () => readDirectAccountQuota(env, signal, { accountHome: home, profile, fetcher: async req => {
    calls++
    assert.equal(req.headers?.Authorization, 'Bearer offline-access')
    return { statusCode: 200, headers: {}, body: JSON.stringify({
      buckets: [{ bucketId: 'gemini-test', window: '5h', remainingFraction: 0.4 }],
    }) }
  } })
  const valid = { access_token: 'offline-access', expiry: new Date(Date.now() + 120_000).toISOString() }
  put(cli(home), unified, { token: valid, email: 'other@example.test' })
  await assert.rejects(probe(), /身份不匹配/)
  await assert.rejects(readAccountQuota([], env, home, signal, home, profile), /身份不匹配/)
  assert.equal(calls, 0)
  put(cli(home), unified, { token: valid, email: personal.email.toUpperCase() })
  assert.equal((await probe())?.[0]?.fiveHour?.remainingFraction, 0.4)
  put(cli(home), marker, '')
  assert.equal((await probe())?.length, 1)
  const before = calls
  chmodSync(join(cli(home), unified), 0o644)
  assert.equal(await probe(), null)
  chmodSync(join(cli(home), unified), 0o600)
  for (const name of [legacy, 'acp_token.json']) {
    put(acp(home), name, personal)
    assert.equal(await probe(), null)
    await assert.rejects(readAccountQuota([], env, home, signal, home), /独立的个人登录凭据/)
    rmSync(join(acp(home), name))
  }
  put(cli(home), unified, business)
  await assert.rejects(probe(), { message: BUSINESS_QUOTA_UNAVAILABLE })
  await assert.rejects(readAccountQuota([], env, home, signal, home), { message: BUSINESS_QUOTA_UNAVAILABLE })
  assert.equal(calls, before)
})
