import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAgyAcpEngine, type AgyAcpEngine } from '../src/adapter/engines/agy/engine.ts'
import { buildAccountEnv, MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts'
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts'
import { registerAcpRoutes, type ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts'
import { resolveConfig } from '../src/core/agy-config.ts'
import { NativeHarness } from './helpers.ts'

const business = { auth_method: 'gcp', id_token_email: 'work@example.test', project_id: 'project-one',
  token: { refresh_token: 'offline-only' } }
const tokenFile = (home: string) => join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')
const methods = ['oauth-personal', 'gemini-api-key', 'agent-platform'].map(id => ({ id, name: id }))
const signal = new AbortController().signal

// Offline ACP peer. Record the wire sequence, including every authentication attempt.
function peer(root: string) {
  const bin = join(root, 'offline.mjs')
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('agy 1.6.1'); process.exit(0) }
const { authMethods, fail, swap } = JSON.parse(readFileSync(import.meta.dirname + '/config'))
const model = process.env.HOME.endsWith('/personal') || fail === 'flash-only' ? 'gemini-flash' : 'gemini-pro'
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }))
const select = (id, value) => ({ id, name: id, type: 'select', currentValue: value, options: [{ value, name: value }] })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(import.meta.dirname + '/calls', (params?.methodId ?? method) + '\\n')
  if (method === fail || (method === 'session/new' && params.mcpServers?.length)) {
    send({ id, error: { code: -32602, message: 'Unsupported /private/path token=secret' } })
    continue
  }
  if (method === swap?.method) writeFileSync(swap.file, JSON.stringify(swap.replacement))
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, authMethods, agentCapabilities: {} } })
  else if (method === 'session/new') send({ id, result: {
    sessionId: fail === 'id' ? '' : 'offline-session',
    configOptions: ['models', 'unselectable'].includes(fail) ? [] : [select('model', model), select('mode', 'default')],
    ...(['full', 'unselectable'].includes(fail) && { models: { currentModelId: model,
      availableModels: [model, model + '-high'].map(modelId => ({ modelId, name: modelId })) } }),
  } })
  else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'offline answer' } } } })
    send({ id, result: { stopReason: 'end_turn' } })
  } else send({ id, result: {} })
}
`, { mode: 0o700 })
  const configure = (authMethods: unknown, fail?: string, swap?: { method: string; file: string }) => {
    writeFileSync(join(root, 'config'), JSON.stringify({ authMethods, fail,
      swap: swap && { ...swap, replacement: { ...business, id_token_email: 'other@example.test' } } }))
    writeFileSync(join(root, 'calls'), '')
  }
  configure(methods)
  return { bin, configure, calls: () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean) }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agy-auth-'))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
  const mock = peer(root)
  const profile = { id: 'work', source: 'managed', authMethod: 'oauth-business', homeDir: home,
    email: business.id_token_email, gcpProjectId: business.project_id, env: { SSH_CONNECTION: 'offline' } } as const
  const policy = () => ({ sessionId: 'main', workspaceRoot: cwd, mode: 'read-only', approval: 'never', preset: 'custom' } as const)
  const provider = new MultiAccountPool({ accounts: [profile] })
  const pool = new AcpSessionPool({
    accountProvider: provider,
    getConfig: () => resolveConfig({ enabled: true, geoFenceMode: 'off', workspaceRoot: cwd }),
    inheritHostConfig: () => false, resolveBin: () => mock.bin, readPolicy: policy, prepareArgv: async argv => argv,
    confinement: { canConfine: () => true, prepare: async argv => ({ argv: [...argv], cwd, enforcement: 'full', backend: 'landlock' }) },
  })
  t.after(() => { pool.dispose(); rmSync(root, { recursive: true, force: true }) })
  const verify = (env = buildAccountEnv(profile)!) => pool.verifyPendingEnterprise(mock.bin, cwd, env, signal)
  return { ...mock, home, cwd, pool, policy, verify, profile, provider }
}

test('explicit, missing and malformed method declarations retain mandatory business authentication', async t => {
  const { home, configure, calls, verify } = fixture(t)
  writeFileSync(tokenFile(home), JSON.stringify(business), { mode: 0o600 })
  for (const declaration of [[...methods, { id: 'oauth-business' }], undefined, null, [{}], ['oauth-business']]) {
    configure(declaration)
    await verify()
    assert.deepEqual(calls(), ['initialize', 'oauth-business', 'session/new', 'session/close'])
    configure(declaration, 'authenticate')
    await assert.rejects(verify(), /企业 ACP 核验未通过/)
    assert.deepEqual(calls(), ['initialize', 'oauth-business'])
  }
})

test('native restore requires safe selected business credentials in the isolated HOME', async t => {
  const { home, configure, calls, verify, profile } = fixture(t)
  const file = tokenFile(home)
  const blocked = async (env?: NodeJS.ProcessEnv) => {
    configure(methods)
    await assert.rejects(verify(env), /企业 ACP 核验未通过/)
    assert.deepEqual(calls(), ['initialize'])
  }
  await blocked()
  writeFileSync(file, JSON.stringify({ ...business, auth_method: 'consumer' }), { mode: 0o600 })
  await blocked()
  rmSync(file)
  const other = join(home, 'other')
  writeFileSync(other, JSON.stringify(business), { mode: 0o600 })
  symlinkSync(other, file)
  await blocked()
  rmSync(file)
  writeFileSync(file, JSON.stringify(business), { mode: 0o600 })
  await blocked({ ...buildAccountEnv(profile), GEMINI_HOME: join(home, 'another-store') })
  await blocked({ ...buildAccountEnv(profile), GOOGLE_APPLICATION_CREDENTIALS: other })
  configure([])
  await verify()
  assert.deepEqual(calls(), ['initialize', 'session/new', 'session/close'])
  for (const failure of ['session/new', 'id', 'models']) {
    configure(methods, failure)
    await assert.rejects(verify(), /企业 ACP 核验未通过/)
    assert.deepEqual(calls().slice(0, 2), ['initialize', 'session/new'])
  }
})

test('managed main and delegated sessions recheck identity after initialize and never select personal or ADC', async t => {
  const { home, cwd, pool, configure, calls, policy } = fixture(t)
  const main = () => pool.getOrCreateSession('main', cwd, 'gemini-pro')
  const delegated = () => pool.runDelegatedPrompt('work', 'gemini-pro', 'offline', policy, policy, signal)
  for (const launch of [main, delegated]) {
    writeFileSync(tokenFile(home), JSON.stringify(business), { mode: 0o600 })
    configure(methods, undefined, { method: 'initialize', file: tokenFile(home) })
    await assert.rejects(launch(), /企业 ACP 身份核验未通过/)
    assert.deepEqual(calls(), ['initialize'])
  }
  writeFileSync(tokenFile(home), JSON.stringify(business), { mode: 0o600 })
  configure(methods)
  assert.equal((await main()).session.accountId, 'work')
  assert.deepEqual(calls(), ['initialize', 'session/new'])
  configure(methods)
  assert.equal((await delegated()).text, 'offline answer')
  assert.deepEqual(calls().slice(0, 3), ['initialize', 'session/new', 'session/prompt'])
})

async function post(route: ExactRouteSpec, body: object) {
  const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { 'content-type': 'application/json' } })
  let status = 0, data = ''
  const res = { writeHead(code: number) { status = code }, end(chunk: string) { data = chunk } }
  const done = route.handler(req as IncomingMessage, res as unknown as ServerResponse, { principal: { kind: 'owner' } })
  req.emit('data', Buffer.from(JSON.stringify(body)))
  req.emit('end')
  await done
  return { status, json: JSON.parse(data) }
}

test('manual refresh returns a stable safe error, retains pending credentials and publishes only verified models', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false })
  t.after(() => h.close())
  const { bin, configure, calls } = peer(h.directory)
  const routes = new Map<string, ExactRouteSpec>()
  h.ctx.provide('webServer', { register(spec: ExactRouteSpec) { routes.set(spec.path, spec) } })
  h.ctx.provide('sandbox', { confine: async (argv: string[]) => ({ argv, enforcement: 'full' }) })
  let engine!: AgyAcpEngine
  h.fibers.push(await h.ctx.plugin(ctx => {
    engine = createAgyAcpEngine(ctx, { agyBin: bin, geoFenceMode: 'off', credentialSlotDir: join(h.directory, 'slots') },
      join(h.directory, 'state'), { inheritHostConfig: () => false })
  }))
  assert.ok(engine.active)
  const { accountStore, pool } = engine
  const prepare = await post(routes.get('/plugins/agy-acp/accounts/manual-login/prepare')!, {})
  assert.equal(prepare.status, 200, prepare.json.error)
  const { accountId } = prepare.json
  const refresh = () => post(routes.get('/plugins/agy-acp/accounts/refresh-auth')!, { accountId })
  const file = tokenFile(accountStore.resolvePendingAccountHome('manual-' + accountId))
  assert.equal((await refresh()).status, 409)
  writeFileSync(file, JSON.stringify(business), { mode: 0o600 })
  for (const failure of ['session/new', 'models']) {
    configure(methods, failure)
    assert.deepEqual(await refresh(), { status: 502, json: {
      error: '企业登录核验失败，账号未保存。请检查隔离终端登录状态、agy 版本和网络后重试' } })
    assert.equal(accountStore.hasManualPendingLogin(accountId), true)
    assert.equal(pool.getAccountCatalogSnapshot(accountId), undefined)
  }
  configure(methods, undefined, { method: 'session/new', file })
  const changed = await refresh()
  assert.equal(changed.status, 409)
  assert.match(changed.json.error, /凭据在核验期间已更改/)
  assert.equal(pool.getAccountCatalogSnapshot(accountId), undefined)
  writeFileSync(file, JSON.stringify(business), { mode: 0o600 })
  configure(methods)
  assert.equal((await refresh()).status, 200)
  assert.deepEqual(calls(), ['initialize', 'session/new', 'session/close'])
  assert.equal(accountStore.hasManualPendingLogin(accountId), false)
  assert.equal(accountStore.listManaged()[0]?.authVerification, 'verified')
  assert.deepEqual(pool.getAccountCatalogSnapshot(accountId)?.models, ['gemini-pro'])
  assert.deepEqual(pool.getStatus().models.map(m => m.value), ['gemini-pro'])
})

function catalogFixture(t: TestContext) {
  const f = fixture(t)
  writeFileSync(tokenFile(f.home), JSON.stringify(business), { mode: 0o600 })
  const personal = { id: 'personal', homeDir: join(f.cwd, 'personal'), authMethod: 'oauth-personal',
    env: { SSH_CONNECTION: 'offline' } } as const
  mkdirSync(personal.homeDir)
  const routes = new Map<string, ExactRouteSpec>()
  t.after(registerAcpRoutes({ register(spec) { routes.set(spec.path, spec) } }, f.pool))
  const route = routes.get('/plugins/agy-acp/models/refresh')!
  const refresh = (body: object = { accountId: 'work' }) => post(route, body)
  const catalog = () => f.pool.getStatus().accounts.find(a => a.id === 'work')?.modelCatalog
  const menu = () => f.pool.getStatus().models.map(m => m.value)
  return { ...f, personal, refresh, catalog, menu }
}

test('global discovery and enterprise verification keep the union across preference changes', async t => {
  const { provider, personal, profile, pool, verify, configure, calls, refresh, menu, catalog } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.setPreferredAccount('personal')
  const union = ['gemini-flash', 'gemini-pro']
  assert.equal(catalog(), undefined)
  configure(methods, 'full')
  assert.equal((await refresh({})).status, 200)
  assert.deepEqual(menu(), union)
  assert.equal(calls().filter(m => m === 'session/new').length, 2)
  assert.equal(catalog()?.complete, true)
  assert.deepEqual(catalog()?.models, [{ name: 'gemini-pro', value: 'gemini-pro', efforts: ['high'] }])
  assert.ok(pool.getAccountCatalogSnapshot('work')?.models.includes('gemini-pro-high'))

  configure(methods, 'full')
  const result = await refresh()
  assert.equal(result.status, 200)
  assert.equal(result.json.ok, true)
  assert.deepEqual(result.json.status.accounts[1].modelCatalog, catalog())
  assert.deepEqual(calls(), ['initialize', 'session/new', 'session/close'])
  assert.equal(provider.getPreferredAccountId(), 'personal')
  const updated = t.mock.fn()
  pool.on('models-updated', updated)
  const health = t.mock.method(provider, 'getHealthSnapshots')
  configure(methods, 'full')
  for (const id of ['work', null, 'personal']) {
    pool.switchActiveAccount(id)
    assert.deepEqual(menu(), union)
    assert.deepEqual((await pool.readModelMenu()).filter(m => !m.variantOf).map(m => m.value), union)
    pool.supportsImageInput()
    assert.equal((await pool.refreshModels()).length, 4)
  }
  assert.equal(health.mock.callCount(), 9) // one credential read per status/menu/refresh, none per model
  assert.equal(updated.mock.callCount(), 0)
  assert.deepEqual(calls(), [])
  pool.publishVerifiedEnterprise('work', await verify())
  assert.deepEqual(menu(), union)
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog('work'), 'verified')
  assert.deepEqual(menu(), union)
})

test('menu merges selectors and effort evidence by ID without promoting variants or mixing native defaults', async t => {
  const { pool, provider, profile, personal } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.setPreferredAccount('personal')
  const select = (id: string, currentValue: string, ...ids: string[]) => ({
    id, name: id, type: 'select' as const, currentValue, options: ids.map(value => ({ value, name: value })),
  })
  const publish = (id: string, native: string, variants: string[], extra: string[] = []) => {
    pool.publishVerifiedEnterprise(id, {
      initResult: { protocolVersion: 1 },
      res: {
        sessionId: id,
        configOptions: [select('model', 'base', 'base', 'other', ...extra), select('thought_level', native, native, 'medium')],
        models: { currentModelId: 'base', availableModels: variants.map(modelId => ({ modelId, name: modelId })) },
      },
    })
  }
  publish('personal', 'low', ['base-high', 'other-max'])
  publish('work', 'max', ['other-low'], ['base-high'])
  assert.deepEqual(pool.getStatus().models, [
    { value: 'base', name: 'base', efforts: ['low', 'medium', 'high', 'max'] },
    { value: 'other', name: 'other', efforts: ['low', 'max'] },
    { value: 'base-high', name: 'base-high', efforts: [] },
  ])
  const snapshot = pool.getAccountCatalogSnapshot('personal')!
  assert.deepEqual({ ...snapshot.modelEfforts }, { base: ['high', 'low', 'medium'], 'base-high': ['high'], 'other-max': ['max'] })
  assert.deepEqual({ ...snapshot.advertisedEfforts }, { other: ['max'] })
  snapshot.advertisedEfforts!.other!.push('low')
  assert.deepEqual(pool.getAccountCatalogSnapshot('personal')?.advertisedEfforts?.other, ['max'])
  provider.setModelRouting({ models: { base: { accountId: 'work', fallback: 'strict' } } })
  assert.deepEqual(pool.getStatus().models.find(m => m.value === 'base'), { value: 'base', name: 'base', efforts: ['medium', 'max'], nativeEffort: 'max' })
  // A real base-high selector is independent, but a compatibility alias cannot bypass the base pin.
  assert.ok(pool.getStatus().models.some(m => m.value === 'base-high'))
  publish('work', 'max', ['other-low'])
  assert.ok(!(await pool.readModelMenu()).some(m => m.value === 'base-high'))
  provider.reportFailure('work', 'base', new Error('429 RESOURCE_EXHAUSTED'))
  assert.deepEqual(pool.getStatus().models.map(m => m.value), ['other'])
})

test('partial menu stays warm across preference changes and a known model outranks an unknown preferred account', async t => {
  const { pool, provider, profile, personal, calls, configure, cwd, refresh, menu } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  assert.equal((await refresh()).status, 200)
  assert.equal(pool.getAccountCatalogSnapshot('work')?.complete, false)
  pool.switchActiveAccount('personal')
  const { session } = await pool.getOrCreateSession('main', cwd, 'gemini-pro', undefined, undefined, { checkReplacementModel: true })
  assert.equal(session.accountId, 'work')
  assert.deepEqual(menu(), ['gemini-pro'])
  await pool.forceRefreshModels()
  configure(methods)
  pool.switchActiveAccount('work')
  assert.deepEqual((await pool.readModelMenu()).map(m => m.value), ['gemini-flash', 'gemini-pro'])
  assert.deepEqual(calls(), [])
  await pool.refreshModels(undefined, undefined, 'request')
  assert.equal(calls().filter(m => m === 'session/new').length, 2)
})

test('switching to a preferred account without the requested model preserves the live binding', async t => {
  const { pool, provider, profile, personal, configure, calls, cwd } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  configure(methods, 'full')
  await pool.forceRefreshModels()
  const turn = () => pool.getOrCreateSession('main', cwd, 'gemini-pro', undefined, undefined, { checkReplacementModel: true })
  const { session } = await turn()
  assert.equal(session.accountId, 'work')
  configure(methods, 'full')
  pool.switchActiveAccount('personal')
  assert.ok(pool.owns(session))
  assert.equal((await turn()).session, session)
  assert.deepEqual(calls(), [])
})

test('signed-out or blocked accounts cannot contribute cached models, trigger discovery or outrank an unknown peer', async t => {
  const { pool, provider, profile, personal, calls, configure, cwd, menu } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.setPreferredAccount('work')
  const health = provider.getHealthSnapshots.bind(provider)
  let signedOut = false
  t.mock.method(provider, 'getHealthSnapshots', () => health().map(a => ({
    ...a, authStatus: a.id === 'work' && signedOut ? 'not_logged_in' : 'unknown',
  })))
  await pool.forceRefreshModels()
  assert.deepEqual(menu(), ['gemini-flash', 'gemini-pro'])
  signedOut = true
  assert.deepEqual(menu(), ['gemini-flash'])
  configure(methods)
  await pool.forceRefreshModels()
  assert.equal(calls().filter(m => m === 'session/new').length, 1)
  const { session } = await pool.getOrCreateSession('main', cwd, 'gemini-pro')
  assert.equal(session.accountId, 'personal')
  provider.setModelRouting({ models: { 'gemini-pro': { accountId: 'work', fallback: 'strict' } } })
  configure(methods)
  await assert.rejects(pool.resolveCallModelCapabilities('gemini-pro'), /未登录/)
  await assert.rejects(pool.getOrCreateSession('main', cwd, 'gemini-pro'), /严格锁定/)
  assert.deepEqual(calls(), [])
  provider.setModelRouting(undefined)
  signedOut = false
  provider.reportFailure('work', '', new Error('TOS_VIOLATION'))
  assert.deepEqual(menu(), ['gemini-flash'])
  provider.syncProfiles([personal, { ...profile, enabled: false }])
  assert.deepEqual(menu(), ['gemini-flash'])
})

test('strict target preparation in auto mode does not establish a menu, named discovery does', async t => {
  const { provider, personal, profile, pool, configure, menu, catalog, refresh } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.setModelRouting({ models: { 'gemini-pro': { accountId: 'work', fallback: 'strict' } } })
  configure(methods, 'full')
  const call = await pool.resolveCallModelCapabilities('gemini-pro')
  assert.deepEqual(call?.capabilities?.model.efforts, ['high'])
  assert.deepEqual(catalog()?.models.map(m => m.value), ['gemini-pro'])
  assert.deepEqual(menu(), [])
  assert.equal((await refresh()).status, 200)
  assert.deepEqual(menu(), ['gemini-pro'])
})

test('preference changes neither restart discovery nor let a target probe replace the shared menu', async t => {
  const { pool, provider, personal, profile, configure, calls, menu } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.on('change', () => pool.notifyStatusChange())
  configure(methods, 'full')
  const discovery = pool.refreshModels()
  pool.switchActiveAccount('personal')
  await Promise.all([discovery, pool.refreshModels()])
  assert.equal(calls().filter(m => m === 'session/new').length, 2)
  assert.deepEqual(menu(), ['gemini-flash', 'gemini-pro'])
  provider.setModelRouting({ models: { 'gemini-flash': { accountId: 'work', fallback: 'strict' } } })
  configure(methods, 'flash-only')
  const prepared = await pool.resolveCallModelCapabilities('gemini-flash')
  assert.equal(prepared?.capabilities?.model.value, 'gemini-flash')
  assert.deepEqual(menu(), ['gemini-pro'])
  pool.switchActiveAccount('work')
  await pool.resolveCallModelCapabilities('gemini-flash')
  assert.equal(calls().filter(m => m === 'session/new').length, 1)
  provider.setModelRouting(undefined)
  assert.deepEqual(menu(), ['gemini-flash', 'gemini-pro'])
})

test('live selection rejection hides an unsupported base from the account snapshot', async t => {
  const { pool, cwd, configure, catalog, refresh, menu } = catalogFixture(t)
  configure(methods, 'flash-only')
  const { client, session } = await pool.getOrCreateSession('main', cwd, 'gemini-flash')
  configure(methods)
  assert.equal((await refresh()).status, 200)
  assert.equal(catalog()?.models.length, 2)
  await assert.rejects(pool.syncSessionOptions(client, session, { model: 'gemini-pro', verifySelection: true }))
  assert.deepEqual(catalog()?.models.map(m => m.value), ['gemini-flash'])
  assert.deepEqual(menu(), ['gemini-flash'])
})

test('global manual failure and changed credentials cannot publish a successful catalog', async t => {
  const { pool, home, configure, refresh, catalog, menu } = catalogFixture(t)
  configure(methods, 'session/new')
  const failed = await refresh({})
  assert.equal(failed.status, 502)
  assert.doesNotMatch(JSON.stringify(failed.json), /private\/path|secret/)
  assert.equal(catalog()?.failure?.stage, 'session')
  configure(methods, undefined, { method: 'session/new', file: tokenFile(home) })
  assert.equal((await refresh()).status, 502)
  assert.equal(catalog()?.failure?.reason, 'auth')
  assert.equal(pool.getAccountCatalogSnapshot('work'), undefined)
  assert.deepEqual(menu(), [])
})

test('named failures keep dated results and live session, never exposing peer diagnostics or claiming success', async t => {
  const { pool, cwd, configure, calls, refresh, catalog, menu, provider } = catalogFixture(t)
  const { session } = await pool.getOrCreateSession('main', cwd, 'gemini-pro')
  const prior = catalog()!
  assert.ok(prior.checkedAt)
  assert.equal(prior.complete, false)
  provider.reportFailure('work', 'gemini-pro', new Error('429 RESOURCE_EXHAUSTED'))
  const health = provider.getHealthSnapshots()
  assert.ok(health[0]?.families['gemini-pro']?.cooldownUntil)
  for (const [failure, stage, reason] of [
    ['initialize', 'startup', 'unavailable'], ['authenticate', 'auth', 'auth'],
    ['session/new', 'session', 'unavailable'], ['id', 'session', 'empty'],
    ['models', 'catalog', 'empty'], ['unselectable', 'catalog', 'unselectable'],
  ] as const) {
    configure(failure === 'authenticate' ? undefined : methods, failure)
    const result = await refresh()
    assert.equal(result.status, 502)
    assert.doesNotMatch(JSON.stringify(result.json), /private\/path|secret|offline-only/)
    const observed = result.json.status.accounts[0].modelCatalog
    assert.ok(observed.failure.at >= prior.checkedAt)
    assert.deepEqual(observed, { ...prior, failure: { stage, reason, at: observed.failure.at } })
    assert.equal(pool.owns(session), true)
  }
  configure(methods)
  assert.equal((await refresh()).status, 200)
  assert.deepEqual(calls(), ['initialize', 'session/new']) // the peer reused the live ID, so no close/delete
  assert.equal(pool.owns(session), true)
  assert.deepEqual(provider.getHealthSnapshots(), health)
  assert.equal(catalog()?.failure, undefined)
  assert.deepEqual(menu(), []) // family cooldown still applies
  assert.deepEqual(await pool.readModelMenu(), [])
  assert.deepEqual(calls(), ['initialize', 'session/new']) // the filtered partial menu is still fresh

  configure(methods, 'unselectable')
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog('work'), 'local_only')
  assert.equal(catalog()?.failure?.reason, 'unselectable')
  assert.equal(catalog()?.checkedAt, undefined)
  configure(methods)
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog('work'), 'verified')
  assert.equal(catalog()?.failure, undefined)
})

test('invalid or blocked account never falls back to an eligible preferred peer', async t => {
  const { provider, personal, profile, refresh, calls, catalog } = catalogFixture(t)
  provider.syncProfiles([personal, profile])
  provider.setPreferredAccount('personal')
  for (const accountId of [null, '', '  ', 1]) assert.equal((await refresh({ accountId })).status, 400)
  assert.equal((await refresh({ accountId: 'missing' })).status, 404)
  provider.reportFailure('work', '', new Error('TOS_VIOLATION'))
  const before = provider.getHealthSnapshots()
  assert.equal((await refresh()).status, 409)
  assert.equal(catalog()?.failure?.stage, 'account')
  assert.equal(catalog()?.failure?.reason, 'blocked')
  assert.deepEqual(provider.getHealthSnapshots(), before)
  provider.syncProfiles([personal, { ...profile, enabled: false }])
  assert.equal((await refresh()).status, 409)
  assert.deepEqual(calls(), [])
})

test('profile replacement or eviction during lease acquisition discards both results and failures', async t => {
  const { provider, profile, pool, refresh, calls, catalog } = catalogFixture(t)
  const acquire = provider.acquireQuotaLease.bind(provider)
  let replace = () => provider.syncProfiles([{ ...profile, email: 'new@example.test' }])
  t.mock.method(provider, 'acquireQuotaLease', async (id: string) => {
    const lease = await acquire(id)
    replace()
    return lease
  })
  assert.equal((await refresh()).status, 502)
  assert.equal(catalog(), undefined)
  provider.syncProfiles([profile])
  replace = () => { pool.evictSessionsForAccount('work') }
  assert.equal((await refresh()).status, 502)
  assert.equal(catalog(), undefined)
  replace = () => { provider.markGeoBlocked('work', Date.now() + 60_000) }
  assert.equal((await refresh()).status, 409)
  assert.equal(catalog()?.failure?.reason, 'blocked')
  assert.deepEqual(calls(), [])
})
