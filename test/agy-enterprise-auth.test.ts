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
import type { ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts'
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
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }))
const select = (id, value) => ({ id, name: id, type: 'select', currentValue: value, options: [{ value, name: value }] })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(import.meta.dirname + '/calls', (params?.methodId ?? method) + '\\n')
  if (method === fail) {
    send({ id, error: { code: -32602, message: 'Unsupported /private/path token=secret' } })
    continue
  }
  if (method === swap?.method) writeFileSync(swap.file, JSON.stringify(swap.replacement))
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, authMethods, agentCapabilities: {} } })
  else if (method === 'session/new') send({ id, result: {
    sessionId: fail === 'id' ? '' : 'offline-session',
    configOptions: fail === 'models' ? [] : [select('model', 'gemini-pro'), select('mode', 'default')],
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
  const pool = new AcpSessionPool({
    accountProvider: new MultiAccountPool({ accounts: [profile] }),
    getConfig: () => resolveConfig({ enabled: true, geoFenceMode: 'off', workspaceRoot: cwd }),
    inheritHostConfig: () => false, resolveBin: () => mock.bin, readPolicy: policy, prepareArgv: async argv => argv,
    confinement: { canConfine: () => true, prepare: async argv => ({ argv: [...argv], cwd, enforcement: 'full', backend: 'landlock' }) },
  })
  t.after(() => { pool.dispose(); rmSync(root, { recursive: true, force: true }) })
  const verify = (env = buildAccountEnv(profile)!) => pool.verifyPendingEnterprise(mock.bin, cwd, env, signal)
  return { ...mock, home, cwd, pool, policy, verify, profile }
}

test('explicit, missing and malformed method declarations retain mandatory business authentication', async t => {
  const { home, configure, calls, verify } = fixture(t)
  writeFileSync(tokenFile(home), JSON.stringify(business))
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
  writeFileSync(file, JSON.stringify({ ...business, auth_method: 'consumer' }))
  await blocked()
  rmSync(file)
  const other = join(home, 'other')
  writeFileSync(other, JSON.stringify(business))
  symlinkSync(other, file)
  await blocked()
  rmSync(file)
  writeFileSync(file, JSON.stringify(business))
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
    writeFileSync(tokenFile(home), JSON.stringify(business))
    configure(methods, undefined, { method: 'initialize', file: tokenFile(home) })
    await assert.rejects(launch(), /企业 ACP 身份核验未通过/)
    assert.deepEqual(calls(), ['initialize'])
  }
  writeFileSync(tokenFile(home), JSON.stringify(business))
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
  writeFileSync(file, JSON.stringify(business))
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
  writeFileSync(file, JSON.stringify(business))
  configure(methods)
  assert.equal((await refresh()).status, 200)
  assert.deepEqual(calls(), ['initialize', 'session/new', 'session/close'])
  assert.equal(accountStore.hasManualPendingLogin(accountId), false)
  assert.equal(accountStore.listManaged()[0]?.authVerification, 'verified')
  assert.deepEqual(pool.getAccountCatalogSnapshot(accountId)?.models, ['gemini-pro'])
})
