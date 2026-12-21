import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveAgyBin } from '../src/adapter/engines/agy/runtime/bin.ts'
import { hostPermissions, type PermissionHost } from '../src/adapter/engines/agy/runtime/host-permissions.ts'
import type { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts'
import { agyVersionReport, createAgyVersionChecker } from '../src/adapter/engines/agy/runtime/version.ts'
import { registerAcpRoutes, type ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts'

test('AGY compares numeric releases, prerelease identifiers and build metadata', () => {
  const ordered = [
    '1.9.99', '1.10.0-1', '1.10.0-alpha', '1.10.0-alpha.2', '1.10.0-alpha.10',
    '1.10.0-rc.1', '1.10.0', '1.10.1', '2.0.0',
  ]
  for (let i = 1; i < ordered.length; i++) {
    assert.equal(agyVersionReport(ordered[i - 1], ordered[i]).state, 'update')
    assert.equal(agyVersionReport(ordered[i], ordered[i - 1]).state, 'ahead')
  }
  assert.equal(agyVersionReport('1.2.3+build-1', 'v1.2.3+build-2').state, 'current')
  assert.equal(agyVersionReport('1.2.3-01dev', '1.2.3').state, 'update')
  for (const invalid of ['1.2', '01.2.3', '1.2.3-001', '1.2.3+build..1', '1.2.3_bad', '1.2.9007199254740992']) {
    const report = agyVersionReport(invalid, '1.2.3')
    assert.equal(report.current, null)
    assert.equal(report.state, 'unknown')
  }
})

const linux = { skip: process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch) }

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(process.cwd(), '.agy-version-'))
  const previousTmp = process.env.TMPDIR
  process.env.TMPDIR = cwd
  t.after(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    rmSync(cwd, { recursive: true, force: true })
  })
  function install(name: string, version: string) {
    const path = join(cwd, name)
    writeFileSync(path, `#!/bin/sh
[ "$#" = 2 ] && [ "$1" = confined ] && [ "$2" = --version ] || exit 1
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = 1 ] && [ -z "$HOME$HTTPS_PROXY" ] || exit 2
echo "agy v${version} private-output"
`, { mode: 0o700 })
    return path
  }
  const config = { bin: install('fake-cli', '1.9.0'), enforcement: 'full', musl: false }
  t.mock.method(process.report, 'getReport', () => ({ header: config.musl ? {} : { glibcVersionRuntime: '2.36' } }))
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.10.0' }))
  const confine = t.mock.fn(async ([bin, ...args]: readonly string[]) => ({
    argv: [bin!, 'confined', ...args], enforcement: config.enforcement,
  }))
  const deps = {
    resolveBin: () => resolveAgyBin(config.bin),
    workspaceRoot: () => cwd,
    prepareArgv: hostPermissions({ sandbox: { confine } } as PermissionHost).prepareArgv,
  }
  return { cwd, install, config, fetch, confine, deps, ...createAgyVersionChecker(deps) }
}

test('AGY version check uses read-only host argv and an anonymous fixed manifest request', linux, async t => {
  const { check, config, confine, cwd, fetch } = fixture(t)
  assert.equal(fetch.mock.callCount(), 0)
  const result = await check()
  assert.deepEqual(result, { current: '1.9.0', latest: '1.10.0', checkedAt: result.checkedAt, state: 'update' })
  assert.ok(result.checkedAt > 0)
  const args = confine.mock.calls[0]!.arguments as unknown[]
  assert.deepEqual(args[0], [config.bin, '--version'])
  assert.deepEqual(args[1], { sessionId: '__doctor__', mode: 'read-only', workspaceRoot: cwd })
  assert.ok(args[2] instanceof AbortSignal)
  const [url, init] = fetch.mock.calls[0]!.arguments
  const arch = process.arch === 'x64' ? 'amd64' : 'arm64'
  const root = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
  assert.equal(url, `${root}/linux_${arch}.json`)
  assert.deepEqual(init, { method: 'GET', redirect: 'manual', signal: init?.signal })
  assert.ok(init?.signal instanceof AbortSignal)
  config.musl = true
  config.enforcement = 'partial'
  assert.deepEqual(await check(true).then(({ checkedAt, ...rest }) => rest), {
    current: null, latest: '1.10.0', state: 'unknown',
  })
  assert.equal(fetch.mock.calls[1]!.arguments[0], `${root}/linux_${arch}_musl.json`)
})

test('AGY retains the installed version on redirects, invalid or oversized manifests and network errors', linux, async t => {
  const { check, fetch } = fixture(t)
  const responses = [
    Response.json({ version: '1.9.0' }, { status: 302, headers: { location: 'https://example.invalid' } }),
    Response.json({ version: '1.9.0' }, { status: 500 }),
    new Response('{'),
    Response.json([{ version: '1.9.0' }]),
    Response.json({ version: 123 }),
    Response.json({ version: '1.2.3 private-output' }),
    Response.json({ version: '1.2.3-rc..1' }),
    Response.json({ version: '1.2.3-01' }),
    Response.json({ version: '1.2.3', extra: ' '.repeat(32 * 1024) }),
  ]
  for (const response of responses) {
    fetch.mock.mockImplementationOnce(async () => response)
    const report = await check(true)
    assert.deepEqual(report, { current: '1.9.0', latest: null, checkedAt: report.checkedAt, state: 'unknown' })
  }
  fetch.mock.mockImplementationOnce(async () => { throw new Error('private detail') })
  const report = await check(true)
  assert.equal(report.current, '1.9.0')
  assert.equal(report.latest, null)
  assert.equal(report.state, 'unknown')
  assert.equal(fetch.mock.callCount(), responses.length + 1)
})

test('AGY coalesces requests per engine, respects force and retries failures sooner', linux, async t => {
  const { check, deps, fetch, confine } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const first = check()
  assert.equal(check(), first)
  assert.equal(check(true), first)
  const result = await first
  now += 60_000
  assert.equal(await check(), result)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(confine.mock.callCount(), 1)
  const independent = createAgyVersionChecker(deps)
  await independent.check()
  assert.equal(fetch.mock.callCount(), 2)
  fetch.mock.mockImplementationOnce(async () => new Response('', { status: 503 }))
  const failure = await check(true)
  assert.equal(failure.state, 'unknown')
  assert.equal(await check(), failure)
  now += 60_000
  assert.equal((await check()).state, 'update')
  assert.equal(fetch.mock.callCount(), 4)
  now += 60 * 60_000
  await check()
  assert.equal(fetch.mock.callCount(), 5)
})

test('AGY detects missing, moved and replaced executables and isolates invalidated in-flight checks', linux, async t => {
  const { check, config, install, invalidate, fetch, cwd } = fixture(t)
  config.bin = join(cwd, 'new-cli')
  const missing = await check()
  assert.equal(missing.current, null)
  assert.equal(missing.latest, '1.10.0')
  assert.equal(missing.state, 'unknown')
  install('new-cli', '1.10.0')
  assert.equal((await check()).state, 'current')
  renameSync(install('replacement', '1.11.0'), config.bin)
  assert.equal((await check()).state, 'ahead')
  config.bin = install('other-cli', '1.10.0-rc.1')
  assert.equal((await check()).state, 'update')
  const pending = Promise.withResolvers<Response>()
  fetch.mock.mockImplementationOnce(() => pending.promise)
  const old = check(true)
  invalidate()
  const fresh = await check()
  pending.resolve(Response.json({ version: '1.0.0' }))
  assert.equal((await old).state, 'ahead')
  assert.equal(await check(), fresh)
  assert.equal(fetch.mock.callCount(), 6)
})

test('AGY timeout keeps the successful side even if the host ignores cancellation', linux, async t => {
  const { deps, fetch } = fixture(t)
  const deadline = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const checker = createAgyVersionChecker({ ...deps, prepareArgv: () => new Promise(() => {}) })
  const pending = checker.check()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetch.mock.callCount(), 1)
  assert.ok(timer.mock.calls[0]!.arguments[0] <= 5_000)
  deadline.abort()
  const report = await pending
  assert.equal(report.current, null)
  assert.equal(report.latest, '1.10.0')
  assert.equal(report.state, 'unknown')
})

test('owner-only AGY versions POST validates JSON, forwards force and returns no global status', linux, async t => {
  const { check, fetch } = fixture(t)
  const routes = new Map<string, ExactRouteSpec>()
  const dispose = registerAcpRoutes({
    register(route) { routes.set(route.path, route) },
  }, {} as AcpSessionPool, { checkVersions: check })
  t.after(dispose)
  const route = routes.get('/plugins/agy-acp/env/versions')!
  assert.equal(route.auth, 'required')
  async function request(body: unknown, kind = 'owner', method = 'POST', type = 'application/json') {
    const req = Object.assign(new EventEmitter(), { method, headers: { 'content-type': type } }) as IncomingMessage
    let code = 0
    let json: unknown
    const res = {
      writeHead(status: number) { code = status },
      end(chunk: string) { json = JSON.parse(chunk) },
    } as unknown as ServerResponse
    const done = route.handler(req, res, { principal: { kind } })
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
    await done
    return { code, json }
  }
  assert.equal((await request({}, 'guest')).code, 403)
  assert.equal((await request({}, 'owner', 'GET')).code, 405)
  assert.equal((await request({}, 'owner', 'POST', 'text/plain')).code, 415)
  assert.equal((await request({ force: 'true' })).code, 400)
  assert.equal(fetch.mock.callCount(), 0)
  const result = await request({})
  assert.deepEqual(result, { code: 200, json: { ok: true, versions: await check() } })
  assert.deepEqual(await request({ force: false }), result)
  assert.equal(fetch.mock.callCount(), 1)
  fetch.mock.mockImplementationOnce(async () => { throw new Error('private detail') })
  assert.equal((await request({ force: true })).code, 200)
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal((await check()).state, 'unknown')
})
