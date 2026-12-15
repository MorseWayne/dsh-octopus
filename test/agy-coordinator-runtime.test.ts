import assert from 'node:assert/strict'
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AccountProfileConfig } from '../src/core/agy-types.ts'
import { resolveConfig } from '../src/core/agy-config.ts'
import { AcpClient, type AcpClientOptions } from '../src/adapter/engines/agy/acp/client.ts'
import type { RequestPermissionParams } from '../src/adapter/engines/agy/acp/protocol.ts'
import { AcpRunRecording } from '../src/adapter/engines/agy/provider/run-store.ts'
import { hostPermissions } from '../src/adapter/engines/agy/runtime/host-permissions.ts'
import { canFinishConfinedTurn, policyKey, type FilePolicy } from '../src/adapter/engines/agy/runtime/permission-manager.ts'
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts'
import { SessionIndex } from '../src/adapter/engines/agy/runtime/session-index.ts'
import { confirmsDefault, coordinatorModeDrift } from '../src/adapter/engines/agy/runtime/coordinator.ts'

const options = [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }]
const signal = new AbortController().signal

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const owner = { session: { id: 'main' } }
  const file: FilePolicy = { sessionId: 'main', workspaceRoot: cwd, mode: 'danger-full-access', additionalWritableRoots: [root] }
  const state = { coordinator: true, approvals: 0, reviews: 0, questions: 0, approval: 'ask', preset: 'auto' }
  const host = hostPermissions({
    agents: { get: () => owner }, workingDirectory: { host: () => undefined },
    sandboxPolicy: { resolve: () => file }, permissionPresets: { current: () => state.preset },
    approval: { config: {}, overrideOf: () => state.approval, request: async () => { state.approvals++; return 'allowed-once' } },
  }, () => ({ ask: async ({ questions }) => {
    state.questions++
    const q = questions[0]!
    return { answers: [{ id: q.id, selected: [q.options[0]!.label] }] }
  } }), async () => { state.reviews++; return { decision: 'allow', risk: 'low' } }, agent => agent === owner && state.coordinator)
  return { root, cwd, host, state, file }
}

test('coordinator is opt-in, keeps host roots and invalidates both live and widened policy boundaries', async t => {
  const { host, state, file, cwd } = fixture(t)
  const primary = host.readPolicy('main')
  assert.deepEqual(primary, { ...file, approval: 'ask', preset: 'auto', coordinator: true })
  state.coordinator = false
  const standard = host.readPolicy('main')
  assert.ok(!Object.hasOwn(standard, 'coordinator'))
  assert.equal(policyKey(standard), JSON.stringify(['main', file.mode, cwd, file.additionalWritableRoots, 'auto', 'ask']))
  assert.equal(policyKey({ ...standard, coordinator: false }), policyKey(standard))
  assert.equal(policyKey(primary), policyKey(standard) + ':coordinator')
  const narrow = { ...standard, mode: 'read-only' as const, preset: 'read-only' }
  assert.ok(canFinishConfinedTurn(narrow, standard))
  assert.ok(!canFinishConfinedTurn(narrow, primary))
  assert.ok(!canFinishConfinedTurn({ ...narrow, coordinator: true }, standard))
  const request: RequestPermissionParams = { sessionId: 'native', options,
    toolCall: { sessionUpdate: 'tool_call', name: 'run_command', kind: 'execute', toolCallId: 'action' } }
  assert.equal((await host.onPermission(request, 'main', signal, primary)).outcome.outcome, 'cancelled')
  assert.equal(state.reviews, 0)
  assert.deepEqual((await host.onPermission(request, 'main', signal, standard)).outcome, { outcome: 'selected', optionId: 'yes' })
  assert.equal(state.reviews, 1)
})

test('coordinator checks every file and bridge argument, denies other requests before approval and only routes real questions', async t => {
  const { root, host, state, cwd } = fixture(t)
  const file = join(cwd, 'hello.ts')
  const outside = join(root, 'outside')
  for (const target of [file, outside, join(cwd, '.env')]) writeFileSync(target, 'fixture')
  symlinkSync(file, join(cwd, 'link'))
  linkSync(outside, join(cwd, 'other'))
  const decide = async (call: Partial<RequestPermissionParams['toolCall']>, bridge = true, choices = options) => {
    const { outcome } = await host.onPermission({ sessionId: 'native', options: choices,
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'tool', ...call } },
    'main', signal, host.readPolicy('main'), { hasReverseMcpBridge: bridge })
    return outcome.outcome === 'selected' ? outcome.optionId : 'cancelled'
  }
  const read = { name: 'read_file', kind: 'read', rawInput: { Path: file, StartLine: 1 }, locations: [{ path: file }] }
  assert.equal(await decide(read), 'yes')
  for (const Path of [cwd, outside, 'hello.ts', join(cwd, '.env'), join(cwd, 'other'), join(cwd, 'link'), join(cwd, 'missing')])
    assert.equal(await decide({ name: 'read_file', kind: 'read', rawInput: { Path } }), 'no', Path)
  const wrapped = { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'dsh-tools', ToolName: 'local_agent_delegate' } }
  const direct = { name: 'mcp_dsh-tools_local_agent_delegate', kind: 'other' }
  const proxy = { ...wrapped, kind: 'execute', rawInput: { ...wrapped.rawInput, Arguments: { prompt: 'test' } } }
  for (const call of [direct, wrapped, proxy]) {
    assert.equal(await decide(call), 'yes')
    assert.equal(await decide(call, false), 'no')
  }
  for (const name of ['bash', 'pwsh']) {
    const command = 'git status'
    for (const [ToolName, Arguments] of [
      [name, { command }],
      ['dsh_discover_tools', { names: [name] }],
      ['dsh_call_tool', { name, arguments: { command } }],
    ] as const) {
      const rawInput = { ServerName: 'dsh-tools', ToolName, Arguments }
      const frame = { ...proxy, rawInput }
      assert.equal(await decide(frame), 'yes')
      assert.equal(await decide(frame, false), 'no')
      assert.equal(await decide({ ...frame, rawInput: { ...rawInput, ServerName: 'other' } }), 'no')
      assert.equal(await decide({ ...frame, rawInput: { ...rawInput, command } }), 'no')
      assert.equal(await decide({ ...frame, args: { command } }), 'no')
      const directCommand = { ...frame, command }
      assert.equal(await decide(directCommand), 'no')
    }
    assert.equal(await decide({ name: 'mcp_dsh-tools_' + name, kind: 'other', rawInput: { command } }), 'no')
  }
  for (const preset of ['auto', 'danger-full-access', 'workspace-write']) {
    state.preset = preset
    for (const call of [
      { ...read, locations: [{ path: outside }] }, { ...read, args: { Path: outside } }, { ...read, command: 'git status' },
      { ...read, rawInput: { Path: file, Query: '*' } }, { ...read, rawInput: { Path: file, TargetFile: file } },
      { ...read, name: 'search_web' }, { ...read, kind: 'execute' }, { name: 'run_command', kind: 'execute' },
      { name: 'write_file', kind: 'edit' }, { name: 'manage_task', kind: 'other' }, { name: 'update_steps', kind: 'other' },
      { name: 'grep_search', kind: 'search' }, { name: 'unknown', title: direct.name }, { title: direct.name },
      { ...wrapped, args: { ServerName: 'other', ToolName: 'dispatch' } }, { ...direct, rawInput: { ServerName: 'evil' } },
      { ...wrapped, rawInput: { ServerName: 'dsh-tools' } }, { ...wrapped, kind: 'edit' },
      { ...proxy, rawInput: { ...proxy.rawInput, ToolName: 'run_command' } },
      { ...proxy, rawInput: { ...proxy.rawInput, CommandLine: 'not allowed' } },
    ]) assert.equal(await decide(call), 'no', call.name)
  }
  assert.equal(await decide(read, true, [options[0]!, options[0]!]), 'cancelled')
  const question = { name: 'ask_question', toolCallId: 'interaction_1', kind: 'other', title: 'Proceed?' }
  assert.equal(await decide(question), 'yes')
  assert.equal(await decide({ ...question, toolCallId: 'interaction_' }), 'cancelled')
  assert.equal(await decide({ ...question, name: 'manage_task' }), 'cancelled')
  assert.equal(await decide({ ...question, args: { Path: file } }), 'cancelled')
  state.approval = 'never'
  assert.equal(await decide(question), 'cancelled')
  assert.deepEqual([state.questions, state.approvals, state.reviews], [1, 0, 0])
})

function readRequest(Path: string, overrides: Partial<RequestPermissionParams['toolCall']> = {}): RequestPermissionParams {
  return { sessionId: 'native', options, toolCall: { sessionUpdate: 'tool_call', toolCallId: 'read-secret-id',
    name: 'read_file', kind: 'read', rawInput: { Path }, ...overrides } }
}

function promptWarning(rec: AcpRunRecording) {
  const logs: string[] = []
  rec.diagnostics.summary(msg => logs.push(msg), { sessionKey: 'main', accountId: 'default',
    model: 'gemini-pro', mode: 'read-only', preset: 'auto', approval: 'ask' }, 'end_turn', false)
  assert.equal(logs.length, 1)
  assert.match(logs[0]!, /^ACP prompt warning /)
  assert.doesNotMatch(logs[0]!, /secret|offline-fixture|octopus-test-|[\\/]/)
  return JSON.parse(logs[0]!.slice('ACP prompt warning '.length))
}

test('coordinator reads a physical file in one walk and only exempts direct root workflow YAML', async t => {
  const { cwd, host, state } = fixture(t)
  const workflows = join(cwd, '.github', 'workflows')
  const src = join(cwd, 'src')
  mkdirSync(workflows, { recursive: true })
  mkdirSync(src)
  const file = join(src, 'hello.ts')
  writeFileSync(file, 'ok')
  const stat = t.mock.method(fs, 'lstatSync')
  syncBuiltinESMExports()
  t.after(() => { stat.mock.restore(); syncBuiltinESMExports() })
  const policy = host.readPolicy('main')
  const check = (req: RequestPermissionParams) => host.onPermission(req, 'main', signal, policy, { hasReverseMcpBridge: false })
  const allow = { outcome: { outcome: 'selected', optionId: 'yes' } }
  assert.deepEqual(await check(readRequest(file, { args: { AbsolutePath: file }, locations: [{ path: file }] })), allow)
  assert.deepEqual(stat.mock.calls.map(c => c.arguments[0]), [src, file])
  for (const name of ['host-canary.yml', 'build.test.yaml']) {
    const path = join(workflows, name)
    writeFileSync(path, 'name: CI')
    assert.deepEqual(await check(readRequest(path)), allow)
  }
  assert.deepEqual([state.approvals, state.reviews, state.questions], [0, 0, 0])
})

test('coordinator keeps unsafe, ambiguous and unreadable paths indistinguishable from other policy blocks', async t => {
  const { cwd, root, host, state } = fixture(t)
  const workflows = join(cwd, '.github', 'workflows')
  const outside = join(root, 'outside')
  const paths = ['.github/config.yml', '.github/workflows/.hidden.yml', '.github/workflows/ci.yaml.bak',
    '.github/workflows/sub/ci.yml', 'sub/.github/workflows/ci.yml', '.config/ci.yml', 'id_rsa', '.env']
  for (const path of paths) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), 'secret')
  }
  writeFileSync(outside, 'secret')
  linkSync(outside, join(workflows, 'hard.yml'))
  symlinkSync(outside, join(workflows, 'link.yml'))
  symlinkSync(join(cwd, 'absent'), join(cwd, 'dangling'))
  symlinkSync(workflows, join(cwd, 'alias'))
  const missing = join(cwd, 'secret.txt')
  const unreadable = join(cwd, 'unreadable')
  const disappearing = join(cwd, 'disappearing')
  mkdirSync(disappearing)
  const stat = fs.lstatSync
  const mock = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
    if (args[0] === unreadable) throw Object.assign(new Error('secret'), { code: 'EACCES' })
    if (args[0] === join(disappearing, 'file')) rmSync(disappearing, { recursive: true })
    return stat(...args)
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const requests = [
    ...[...paths, 'alias/absent.yml', 'dangling', 'nonexistent/child.ts', 'id_ed25519', '.ssh/key',
      '.github/workflows/hard.yml', '.github/workflows/link.yml'].map(p => readRequest(join(cwd, p))),
    ...[outside, outside + '-missing', unreadable, join(disappearing, 'file'), 'secret.txt', missing + '/', missing + '\n',
      cwd + '/sub/../secret.txt', cwd + '//secret.txt'].map(p => readRequest(p)),
    readRequest(missing, { args: { Path: outside } }), readRequest(missing, { locations: [{ path: outside }] }),
    readRequest(missing, { rawInput: { Path: missing, StartLine: 0 } }), readRequest(missing, { rawInput: null }),
    readRequest(missing, { rawInput: { Path: missing, AbsolutePath: missing } }),
    readRequest(missing, { rawInput: { Path: missing, CommandLine: 'secret' } }),
  ]
  const rec = new AcpRunRecording()
  for (const req of requests) {
    const result = await host.onPermission(req, 'main', signal, host.readPolicy('main'))
    assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'no' } })
    rec.diagnostics.permission(req, result)
  }
  assert.deepEqual(promptWarning(rec).coordinatorReadDenials, { source: 'octopus_auto_policy', blocked: requests.length })
  const req = readRequest(missing)
  rec.diagnostics.permission(req, await host.onPermission(req, 'main', signal, host.readPolicy('main')))
  const mixed = rec.finishReason('end_turn')
  assert.equal(mixed.kind, 'error')
  assert.equal(mixed.failure?.code, 'ACP_TOOL_INCOMPLETE')
  assert.doesNotMatch(mixed.failure.message, /不存在/)
  rec.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
  assert.equal(rec.finishReason('end_turn').kind, 'stop')
  assert.deepEqual([state.approvals, state.reviews, state.questions], [0, 0, 0])
})

test('even a workspace inside the protected account store reveals no file existence', async t => {
  const { cwd, file, host } = fixture(t)
  file.workspaceRoot = join(cwd, '.dsh', 'storages', 'octopus', 'codex-accounts', 'account')
  mkdirSync(file.workspaceRoot, { recursive: true })
  writeFileSync(join(file.workspaceRoot, 'secret.json'), 'secret')
  const rec = new AcpRunRecording()
  for (const name of ['secret.json', 'absent.json']) {
    const req = readRequest(join(file.workspaceRoot, name))
    rec.diagnostics.permission(req, await host.onPermission(req, 'main', signal, host.readPolicy('main')))
  }
  assert.deepEqual(promptWarning(rec).coordinatorReadDenials, { source: 'octopus_auto_policy', blocked: 2 })
})

test('standard native reads retain the host policy and carry no coordinator diagnosis', async t => {
  const { cwd, host, state } = fixture(t)
  state.coordinator = false
  const req = readRequest(join(cwd, 'missing.txt'))
  const policy = host.readPolicy('main')
  assert.deepEqual((await host.onPermission(req, 'main', signal, policy)).outcome, { outcome: 'selected', optionId: 'yes' })
  const rec = new AcpRunRecording()
  const denied = { ...req, options: [options[1]!] }
  rec.diagnostics.permission(denied, await host.onPermission(denied, 'main', signal, policy))
  assert.equal(promptWarning(rec).coordinatorReadDenials, undefined)
})

test('default requires affirmative, consistent evidence on startup and updates', () => {
  const mode = { id: 'mode', type: 'select', name: 'Mode', currentValue: 'default' }
  assert.equal(confirmsDefault(), false)
  assert.equal(confirmsDefault([], { currentModeId: 'default', availableModes: [] }), true)
  assert.equal(confirmsDefault([mode], { currentModeId: 'auto', availableModes: [] }), false)
  assert.equal(confirmsDefault([mode, { ...mode, currentValue: 'plan' }]), false)
  assert.equal(coordinatorModeDrift({ sessionUpdate: 'config_option_update', configOptions: [] }), true)
  assert.equal(coordinatorModeDrift({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }), true)
  assert.equal(coordinatorModeDrift({ sessionUpdate: 'config_option_update', configOptions: [mode] }), false)
})

// Replace only process execution. The pool, permission callback, JSON-RPC client, index,
// cleanup and update listeners are real. No model, network, user files or namespaces needed.
const peer = `
const fs = require('node:fs')
const send = value => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
const update = update => send({ method: 'session/update', params: { sessionId: 'native', update } })
const configOptions = [
  { id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] },
  { id: 'mode', name: 'Mode', type: 'select', currentValue: process.argv[1] },
]
let pending
require('node:readline').createInterface({input: fs.createReadStream(null, { fd: 0 })}).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (method === 'session/new' && params.cwd === process.cwd())
    return send({ id, result: { sessionId: 'native', configOptions } })
  if (method === 'session/set_config_option') return send({ id, result: { configOptions: [{...configOptions[0], currentValue: params.value}] } })
  if (method === 'session/prompt') {
    const text = params.prompt[0].text
    if (text === 'drift') return update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
    if (text.startsWith('read:')) {
      pending = id
      const params = ${JSON.stringify(readRequest(''))}
      params.toolCall.rawInput = { Path: text.slice(5), toolSummary: 'offline-fixture' }
      return send({ id: 998, method: 'session/request_permission', params })
    }
    if (text === 'bridge') {
      pending = id
      return send({ id: 999, method: 'session/request_permission', params: { sessionId: 'native', options: ${JSON.stringify(options)},
        toolCall: { sessionUpdate: 'tool_call', toolCallId: 't', name: 'mcp_dsh-tools_local_agent_delegate', kind: 'other' } } })
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  if (id === 998 && JSON.stringify(result) === '{"outcome":{"outcome":"selected","optionId":"no"}}')
    return send({ id: pending, result: { stopReason: 'end_turn' } })
  if (id === 999 && result.outcome.optionId === 'yes') return send({ id: pending, result: { stopReason: 'end_turn' } })
  send({ id: pending || id, error: { code: -32000, message: 'Unexpected ACP call' } })
})
`

function poolFixture(t: TestContext) {
  const f = fixture(t)
  const { root, cwd, host } = f
  const home = join(root, 'account')
  const store = join(home, '.gemini', 'antigravity-cli')
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const token = join(store, 'antigravity-oauth-token')
  writeFileSync(token, JSON.stringify({ token: { refresh_token: 'offline-fixture' } }), { mode: 0o600 })
  const env = { HOME: home, ANTIGRAVITY_APP_DATA_DIR: cwd, GEMINI_HOME: cwd, XDG_CONFIG_HOME: cwd, PATH: '/usr/bin:/bin' }
  const profile: AccountProfileConfig = { id: 'account', homeDir: home, source: 'managed' }
  const lease = async () => ({ accountId: 'account', env, release() {} })
  const launch = { mode: 'default', sandbox: true, server: 'dsh-tools', collide: false, redirect: false }
  const calls: Array<{ argv: string[]; policy: FilePolicy }> = []
  const processes: AcpClientOptions[] = []
  const closes: Promise<void>[] = []
  // User namespaces can map root to nobody. Simulate trusted ownership only for the
  // runner metadata in this fake launch, which never executes bwrap.
  const stat = fs.lstatSync
  const mockStat = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
    const info = stat(...args)
    if (info && ['/', '/usr', '/usr/bin', '/usr/bin/bwrap'].includes(String(args[0]))) Object.assign(info, { uid: 0 })
    return info
  })
  syncBuiltinESMExports()
  t.after(() => { mockStat.mock.restore(); syncBuiltinESMExports() })
  const start = AcpClient.prototype.start
  t.mock.method(AcpClient.prototype, 'start', function (this: AcpClient) {
    const opts = (this as unknown as { opts: AcpClientOptions }).opts
    processes.push({ ...opts })
    const close = opts.onClose
    closes.push(new Promise<void>(resolve => { opts.onClose = () => { close?.(); resolve() } }))
    opts.bin = process.execPath
    opts.args = ['-e', peer, launch.mode]
    start.call(this)
  })
  const index = new SessionIndex({ filePath: join(root, 'sessions.json') })
  const pool = new AcpSessionPool({
    ...host, getConfig: () => resolveConfig({ geoFenceMode: 'off', requestTimeoutMs: 3000 }), resolveBin: () => process.execPath,
    accountProvider: {
      acquire: lease, acquireQuotaLease: lease, getHealthSnapshots: () => [], isAccountEligible: () => true,
      getAccountStates: () => [{ id: 'account', enabled: true }], getProfile: () => ({ ...profile }),
    },
    prepareArgv: async (argv, policy) => {
      calls.push({ argv, policy })
      if (!launch.sandbox || !argv.includes('--agent')) return argv
      if (launch.collide) {
        for (const dir of [join(cwd, '.agents', 'agents'), join(home, '.gemini', 'config', 'agents')]) {
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, argv[5] + '.md'), 'untrusted')
        }
      }
      return ['/usr/bin/bwrap', '--ro-bind', '/', '/', ...(launch.redirect ? ['--setenv', 'HOME', cwd] : []), '--', ...argv]
    },
    sessionIndex: index, getMcpServers: async () => [{ name: launch.server, type: 'http', url: 'http://offline.invalid' }],
  })
  t.after(async () => {
    pool.dispose()
    await Promise.all(closes)
    for (const p of processes) assert.ok(!existsSync(p.env!.TMPDIR!))
  })
  return { ...f, pool, launch, profile, index, processes, home, calls, token, open: () => pool.getOrCreateSession('main', cwd, 'a') }
}

test('no fallback when the sandbox cannot protect the coordinator definition', async t => {
  const { launch, processes, open } = poolFixture(t)
  launch.sandbox = false
  await assert.rejects(open(), /coordinator unavailable/)
  assert.equal(processes.length, 0)
})

const sandbox = { skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') }
test('missing coordinator reads stay rejected on ACP with a redacted warning and incomplete turn', sandbox, async t => {
  const { cwd, open, pool, state } = poolFixture(t)
  const { client, session } = await open()
  mkdirSync(join(cwd, 'src'))
  for (const file of ['secret.md', 'src/secret.ts']) {
    const rec = new AcpRunRecording()
    const turn = pool.beginPrompt(session)
    const result = await client.sessionPrompt({ sessionId: 'native',
      prompt: [{ type: 'text', text: 'read:' + join(cwd, file) }] }, 3000, rec.diagnostics)
    turn.finish()
    assert.equal(result.stopReason, 'end_turn')
    const warning = promptWarning(rec)
    assert.deepEqual(warning.coordinatorReadDenials, { source: 'octopus_auto_policy', missing_file: 1 })
    assert.deepEqual([warning.permissionRequests, warning.denied, warning.allowed, warning.reverseMcpCalls], [1, 1, 0, 0])
    const reason = rec.finishReason(result.stopReason)
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure?.code, 'ACP_TOOL_INCOMPLETE')
    assert.match(reason.failure!.message, /不存在.*Octopus 自动策略.*不要自动重做/)
    assert.doesNotMatch(JSON.stringify(reason), /secret|offline-fixture|octopus-test-/)
  }
  assert.deepEqual([state.approvals, state.reviews, state.questions], [0, 0, 0])
})

test('workspace and account overrides cannot replace the definition, unsafe auth and launcher paths fail closed', sandbox, async t => {
  const { launch, open, cwd, home, token, processes, calls } = poolFixture(t)
  launch.redirect = true
  await assert.rejects(open(), /private environment/)
  launch.redirect = false
  linkSync(token, join(home, 'linked'))
  await assert.rejects(open(), /isolated file credential/)
  rmSync(join(home, 'linked'))
  assert.equal(processes.length, 0)
  launch.collide = true
  await open()
  const file = calls.at(-1)!.argv[5] + '.md'
  const proc = processes[0]!
  for (const dir of [join(cwd, '.agents', 'agents'), join(home, '.gemini', 'config', 'agents')])
    assert.equal(readFileSync(join(dir, file), 'utf8'), 'untrusted')
  assert.match(readFileSync(join(proc.cwd!, '.agents', 'agents', file), 'utf8'), /excludeDefaultComponents: true/)
  assert.ok(!existsSync(join(proc.env!.HOME!, '.gemini', 'config', 'agents', file)))
})

for (const coordinator of [false, true]) {
  test(`${coordinator ? 'coordinator' : 'ACP'} rejects a different selected personal identity before launch`,
    coordinator ? sandbox : {}, async t => {
      const { state, profile, token, processes, open } = poolFixture(t)
      state.coordinator = coordinator
      profile.authMethod = 'oauth-personal'
      profile.email = 'first@example.test'
      writeFileSync(token, JSON.stringify({ email: profile.email, refresh_token: 'offline-old' }))
      const selected = token + '-unified'
      writeFileSync(selected, JSON.stringify({ unified: true, email: 'second@example.test', refresh_token: 'offline-new' }), { mode: 0o600 })
      writeFileSync(selected + '-session', '', { mode: 0o600 })
      await assert.rejects(open(), coordinator ? /isolated file credential/ : /托管账号登录身份/)
      assert.equal(processes.length, 0)
      profile.email = 'SECOND@example.test'
      await open()
      assert.equal(processes.length, 1)
      if (coordinator) {
        assert.ok(processes[0]!.args!.includes(selected))
        assert.ok(!processes[0]!.args!.includes(token))
      }
    })
}

for (const layout of ['legacy', 'unified', 'unified without marker']) {
  test(`coordinator mounts ACP ${layout} read-only under the private CLI store`, sandbox, async t => {
    const { open, home, token, processes } = poolFixture(t)
    const source = join(home, '.gemini', 'antigravity-acp')
    mkdirSync(source, { mode: 0o700 })
    const unified = layout !== 'legacy'
    const marked = layout === 'unified'
    const name = unified ? 'antigravity-oauth-token-unified' : 'antigravity-oauth-token'
    const session = 'antigravity-oauth-token-unified-session'
    writeFileSync(join(source, name), JSON.stringify({ refresh_token: 'offline-new', ...(unified && { unified: true }) }), { mode: 0o600 })
    if (marked) writeFileSync(join(source, session), '', { mode: 0o600 })
    else rmSync(token)
    await open()
    const { args, env } = processes[0]!
    assert.equal(env!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.equal(env!.AGY_ACP_FORCE_FILE_STORAGE, '1')
    assert.ok(!args!.includes(token))
    const destination = join(env!.HOME!, '.gemini', 'antigravity-cli')
    for (const leaf of unified ? [name, session] : [name]) {
      const src = join(leaf === session && !marked ? destination : source, leaf)
      const i = args!.indexOf(src)
      assert.deepEqual(args!.slice(i - 1, i + 2), ['--ro-bind', src, join(destination, leaf)])
    }
    assert.equal(existsSync(join(source, session)), marked)
    assert.equal(args!.includes(join(destination, session)), unified)
    if (unified && !marked) assert.equal(readFileSync(join(destination, session)).length, 0)
    assert.ok(!existsSync(join(destination, name)))
    assert.ok(!existsSync(join(env!.HOME!, '.gemini', 'antigravity-acp')))
  })
}

test('only the main coordinator uses a private agent, strict CLI and a read-only policy across live and cold binds', sandbox, async t => {
  const { cwd, state, pool, host, file, index, home, calls, processes, token, open } = poolFixture(t)
  state.coordinator = false
  const standard = await open()
  assert.deepEqual(calls[0]!.argv, [process.execPath, 'acp'])
  assert.ok(index.get('main'))
  state.coordinator = true
  assert.equal(pool.hasReadHistoryBinding('main', 'a'), false)
  const { client, session } = await open()
  assert.equal(standard.client.isRunning, false)
  assert.ok(!index.get('main'))
  const { argv, policy } = calls[1]!
  assert.deepEqual(policy, { sessionId: 'main', workspaceRoot: cwd, mode: 'read-only' })
  assert.equal(file.mode, 'danger-full-access')
  const name = argv[5]!
  assert.match(name, /^octopus-coordinator-[0-9a-f-]{36}$/)
  assert.deepEqual(argv, [process.execPath, '--settings', '{"toolPermission":"strict"}', 'acp', '--agent', name, '--include-default-customizations=false'])
  const proc = processes[1]!
  assert.notEqual(proc.cwd, cwd)
  assert.notEqual(proc.env!.HOME, home)
  assert.equal(proc.env!.ANTIGRAVITY_APP_DATA_DIR, undefined)
  assert.equal(proc.env!.GEMINI_HOME, join(proc.env!.HOME!, '.gemini'))
  assert.equal(proc.args![proc.args!.indexOf(token) - 1], '--ro-bind')
  assert.deepEqual(readdirSync(cwd), [])
  assert.deepEqual(readdirSync(home), ['.gemini'])
  const definition = readFileSync(join(proc.cwd!, '.agents', 'agents', name + '.md'), 'utf8')
  for (const line of ['name: ' + name, 'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true',
    'tools: [read_file, ask_question, update_steps]']) assert.ok(definition.split('\n').includes(line))
  assert.doesNotMatch(definition, /call_mcp_tool|manage_task/)
  assert.equal((await open()).client, client)
  await assert.rejects(pool.syncSessionOptions(client, session, { mode: 'auto' }), /default/)
  const turn = pool.beginPrompt(session)
  assert.equal((await client.sessionPrompt({ sessionId: 'native', prompt: [{ type: 'text', text: 'bridge' }] })).stopReason, 'end_turn')
  turn.finish()
  pool.invalidate('main')
  index.upsert({ dshSessionKey: 'main', accountId: 'account', accountSource: 'managed', cwd, acpSessionId: 'old',
    policyFingerprint: policyKey(host.readPolicy('main')) })
  const next = await open()
  assert.ok(next.created)
  assert.notEqual(calls[2]!.argv[5], name)
  state.coordinator = false
  assert.notEqual((await open()).client, next.client)
  assert.deepEqual(calls[3]!.argv, [process.execPath, 'acp'])
})

test('coordinator refuses other servers, unconfirmed startup, missing mode echoes and in-flight drift', sandbox, async t => {
  const { launch, pool, open } = poolFixture(t)
  launch.server = 'unrelated'
  await assert.rejects(open(), /dsh-tools/)
  launch.server = 'dsh-tools'
  launch.mode = 'auto'
  await assert.rejects(open(), /default/)
  launch.mode = 'default'
  const first = await open()
  await assert.rejects(pool.syncSessionOptions(first.client, first.session, { mode: 'default', model: 'b' }), /default/)
  assert.ok(!pool.owns(first.session))
  const { client, session } = await open()
  const turn = pool.beginPrompt(session)
  await assert.rejects(client.sessionPrompt({ sessionId: 'native', prompt: [{ type: 'text', text: 'drift' }] }), /default/)
  assert.ok(!pool.owns(session))
  assert.equal(pool.activeSignal('main'), undefined)
  turn.finish()
})

test('auxiliary and delegated prompts keep their original invocation even under a coordinator parent', async t => {
  const { cwd, pool, host, calls } = poolFixture(t)
  await pool.runAuxiliaryPrompt({ sessionKey: 'main', model: 'a', systemPromptAppend: '', systemFallbackBlock: { type: 'text', text: 'aux' }, prompt: [] })
  assert.deepEqual(calls[0]!.argv, [process.execPath, 'acp'])
  const child = () => ({ sessionId: 'child', mode: 'read-only' as const, preset: 'read-only', approval: 'never' as const, workspaceRoot: cwd })
  const result = await pool.runDelegatedPrompt('account', 'a', 'worker', child, () => host.readPolicy('main'), signal)
  assert.equal(result.text, 'done')
  assert.deepEqual(calls[1]!.argv.slice(1), ['--settings', '{"toolPermission":"strict","agentMode":"plan"}', 'acp', '--include-default-customizations=false'])
})
