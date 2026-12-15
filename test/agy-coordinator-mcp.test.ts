import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveConfig } from '../src/core/agy-config.ts'
import {
  buildActiveReplacementGuidance, buildLazyToolCatalogGuidance, resolveEffectiveMcpToolPolicy, resolveToolExposure,
} from '../src/core/agy-mcp-tool-policy.ts'
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from '../src/core/agy-types.ts'
import { createAgyAcpEngine } from '../src/adapter/engines/agy/engine.ts'
import { prepareMcpDeclarations, ReverseMcpBridge, type BridgeToolResult } from '../src/adapter/engines/agy/mcp/server.ts'
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts'
import { AcpAdapter } from '../src/adapter/engines/agy/provider/adapter.ts'
import { AcpRunStore } from '../src/adapter/engines/agy/provider/run-store.ts'

const local = ['local_agent_delegate', 'local_agent_result', 'local_agent_cancel', 'local_agent_worktree', 'local_agent_status']
const blocked = [MIRROR_TOOL_NAME, WRAPPER_TOOL_NAME, 'bash', 'run_command', 'write', 'subagent', 'unknown_plugin']
const standard = resolveEffectiveMcpToolPolicy({
  replace: { subagents: 'native', shell_jobs: 'replace' },
  overrides: { local_agent_delegate: 'off', local_agent_worktree: 'lazy', unknown_plugin: 'eager', run_code: 'eager' },
})
const coordinator = sessionMcpPolicy(standard, true)
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const all = [...local, ...blocked, READ_HISTORY_TOOL_NAME].map(schema)

function call(bridge: ReverseMcpBridge, name: string, args = {}) {
  return bridge['dispatchRpc']('tools/call', { name, arguments: args }, AbortSignal.timeout(5000)) as Promise<BridgeToolResult>
}

function text(result: BridgeToolResult) {
  const [block] = result.content
  assert.ok(block?.type === 'text')
  return block.text
}

test('coordinator exposure overrides standard routing only for its own step', () => {
  for (const name of local) assert.equal(resolveToolExposure(name, coordinator).mode, 'eager')
  for (const name of blocked) assert.equal(resolveToolExposure(name, coordinator).mode, 'off')
  assert.deepEqual(buildActiveReplacementGuidance(coordinator), [])
  const catalog = buildLazyToolCatalogGuidance(all, undefined, coordinator)!
  assert.match(catalog, /call_mcp_tool.*dsh-tools.*dsh_discover_tools.*dsh_call_tool/)
  assert.match(catalog, /agy_read_history/)
  assert.doesNotMatch(catalog, /bash|run_code|mcp_dsh-tools_|unknown_plugin|agy_acp_tool/)
  assert.equal(sessionMcpPolicy(standard, false), standard)
  assert.equal(sessionMcpPolicy(standard), standard)
  assert.equal(resolveToolExposure('local_agent_delegate', standard).mode, 'off')
  assert.equal(resolveToolExposure('bash', standard).mode, 'eager')
  assert.match(buildActiveReplacementGuidance(standard).join(' '), /run_command/)
})

test('list, discovery, calls and gateway enforce the live DSH step, including revocation', async () => {
  let available = all
  const called: string[] = []
  const bridge = new ReverseMcpBridge({
    listTools: () => available, toolPolicy: coordinator,
    callTool: async name => { called.push(name); return { content: [{ type: 'text', text: name }] } },
  })
  const listed = await bridge['dispatchRpc']('tools/list', {}, AbortSignal.timeout(5000)) as { tools: { name: string }[] }
  assert.deepEqual(listed.tools.map(t => t.name), [...local, 'dsh_discover_tools', 'dsh_call_tool'])
  const discovery = text(await call(bridge, 'dsh_discover_tools', { names: ['bash', 'local_agent_delegate', READ_HISTORY_TOOL_NAME] }))
  assert.deepEqual(JSON.parse(discovery).tools.map((t: { name: string }) => t.name), ['local_agent_delegate', READ_HISTORY_TOOL_NAME])
  assert.match(discovery, /call_mcp_tool.*dsh-tools/)
  assert.doesNotMatch(discovery, /mcp_dsh-tools_/)
  for (const name of blocked) {
    assert.equal((await call(bridge, name)).isError, true)
    assert.equal((await call(bridge, 'dsh_call_tool', { name })).isError, true)
  }
  await call(bridge, local[0]!)
  await call(bridge, 'dsh_call_tool', { name: READ_HISTORY_TOOL_NAME })
  available = available.filter(t => t.name !== local[0])
  assert.equal((await call(bridge, local[0]!)).isError, true)
  assert.equal((await call(bridge, 'dsh_call_tool', { name: local[0] })).isError, true)
  assert.deepEqual(called, [local[0], READ_HISTORY_TOOL_NAME])
})

test('result and worktree pages retain UTF-8 and continuation fields without native spill-file guidance', async () => {
  const page = JSON.stringify({ body: '界'.repeat(2100), nextOffset: 2100 })
  let output = page
  const bridge = new ReverseMcpBridge({ listTools: () => all, toolPolicy: coordinator,
    callTool: async () => ({ content: [{ type: 'text', text: output }] }) })
  for (const name of ['local_agent_result', 'local_agent_worktree']) {
    output = page
    assert.equal(text(await call(bridge, name)), page)
    output = '😀'.repeat(2500) + ' nextOffset=5000'
    const preview = text(await call(bridge, 'dsh_call_tool', { name }))
    assert.ok(Buffer.byteLength(preview) <= 6500)
    assert.match(preview, /pagination.*\n.*nextOffset=5000/u)
    assert.doesNotMatch(preview, /Read this file|\.txt|\uFFFD/)
  }
  output = '[More recorded output: nextOffset=4096]\n' + '界'.repeat(4096)
  assert.equal(text(await call(bridge, 'dsh_call_tool', { name: READ_HISTORY_TOOL_NAME })), output)
})

// Stop exactly at the adapter's ACP launch boundary. No process, account or model is used.
function fixture({ root = true, enabled = true, connected = true, live = true, revokeAtSync = false } = {}) {
  const cfg = resolveConfig({ mcpBridge: enabled })
  const session = { hasMcpServers: connected, currentMode: 'auto', currentModel: 'fixture',
    configOptions: [{ id: 'mode', options: [{ value: 'auto' }] }] }
  const trace = { opens: 0, mode: '', prompt: '', tools: [] as string[], mirror: false, ptc: false, invalidated: false }
  const adapter = new AcpAdapter({
    getMcpPolicy: () => sessionMcpPolicy(resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools), root),
    prepareMcpDeclarations,
    getConfig: () => cfg, runs: new AcpRunStore(), hasMcpBridge: () => live,
    pool: {
      policy: () => ({ coordinator: root, preset: 'auto', mode: 'danger-full-access', workspaceRoot: process.cwd() }),
      enabledAccountCount: () => 1, assertModelAccountAvailable() {}, notifyStatusChange() {},
      owns: () => true, invalidate() { trace.invalidated = true },
      getOrCreateSession() { trace.opens++; return { client: {}, session, created: true } },
      syncSessionOptions(_client: unknown, _session: unknown, { mode }: { mode: string }) {
        trace.mode = session.currentMode = mode
        if (revokeAtSync) live = false
      },
    } as never,
  })
  const stop = new Error('intercepted before session/prompt')
  Object.assign(adapter, {
    startRecording(_launch: unknown, prompt: unknown, mode: { listMcpTools(): { name: string }[]; canMirrorNativeTools: boolean; isCodeMode: boolean }) {
      trace.prompt = JSON.stringify(prompt)
      trace.tools = mode.listMcpTools().map(t => t.name)
      trace.mirror = mode.canMirrorNativeTools
      trace.ptc = mode.isCodeMode
      throw stop
    },
  })
  const run = async (tools = all, head: unknown[] = []) => {
    const messages = [...head, { role: 'user', content: [{ type: 'text', text: 'request' }] }]
    for await (const chunk of adapter.stream({ sessionId: 'fixture', model: 'fixture', tools, messages } as never)) {
      assert.fail('Unexpected output before launch: ' + chunk.type)
    }
  }
  return { trace, run, stop }
}

test('coordinator always uses default and the injected proxy, worker retains native auto and standard guidance', async () => {
  const root = fixture()
  await assert.rejects(root.run(), root.stop)
  assert.equal(root.trace.mode, 'default')
  assert.equal(root.trace.mirror, true)
  assert.deepEqual(root.trace.tools, [...local, READ_HISTORY_TOOL_NAME])
  assert.match(root.trace.prompt, /Octopus coordinator.*call_mcp_tool.*dsh-tools.*local_agent_delegate.*nextOffset.*local_agent_worktree/)
  assert.doesNotMatch(root.trace.prompt, /mcp_dsh-tools_|run_command|run_code|unknown_plugin|agy_acp_tool/)
  const worker = fixture({ root: false })
  await assert.rejects(worker.run(all, [{ role: 'system', content: [{ type: 'text', text: 'Host' }] }]), worker.stop)
  assert.equal(worker.trace.mode, 'auto')
  assert.match(worker.trace.prompt, /mcp_dsh-tools_bash/)
  assert.doesNotMatch(worker.trace.prompt, /Octopus coordinator/)
  const unbridged = fixture({ root: false, enabled: false, connected: false })
  await assert.rejects(unbridged.run([]), unbridged.stop)
  assert.equal(unbridged.trace.mode, 'auto')
})

test('PTC preserves declared bindings and internal Mirror without forwarding programming instructions', async () => {
  const { run, trace, stop } = fixture()
  const sdk = ['Use run_code', 'interface ToolArgsMap {', '  bash: { command: string };',
    '  local_agent_delegate: {', '    category: string;', '  };', '  "local_agent_result": { turn: number };',
    '  agy_acp_tool: {};', '}', 'interface ToolOutputMap {', '  unknown_plugin: {};', '}'].join('\n')
  const head = {
    role: 'system', content: ['Host rule', 'Use run_code only', sdk].map(text => ({ type: 'text', text })),
    source: { kind: 'system-prompt', sections: [
      { name: 'tools:ptc-only', state: 'active', contentIndex: 1 },
      { name: 'tools:sdk', state: 'active', contentIndex: 2 },
    ] },
  }
  await assert.rejects(run([schema(WRAPPER_TOOL_NAME)], [head]), stop)
  assert.deepEqual(trace.tools, local.slice(0, 2))
  assert.ok(trace.ptc && trace.mirror)
  assert.match(trace.prompt, /Host rule.*category: string.*turn: number/)
  assert.doesNotMatch(trace.prompt, /run_code|bash|unknown_plugin|agy_acp_tool|local_agent_worktree/)
  assert.equal(head.content[2]!.text, sdk)
  await assert.rejects(run([schema(WRAPPER_TOOL_NAME)], [{ ...head, source: undefined }]), /local_agent_delegate/)
})

test('missing bridge, required tools and oversized schemas fail before prompting', async () => {
  for (const options of [{ enabled: false }, { connected: false }, { live: false }]) {
    const { run, trace } = fixture(options)
    await assert.rejects(run(), /dsh-tools MCP/)
    if (options.enabled === false) assert.equal(trace.opens, 0)
    assert.equal(trace.mode, '')
  }
  const { run, trace } = fixture()
  for (const name of local.slice(0, 2)) {
    await assert.rejects(run(all.filter(t => t.name !== name)), new RegExp(name))
  }
  const huge = { ...schema(local[0]!), parameters: { type: 'object', properties: { id: { const: 'a'.repeat(22000) } } } }
  await assert.rejects(run([huge, schema(local[1]!)]), /MCP.*预算.*20000/)
  assert.equal(trace.opens, 0)
  const stale = fixture({ revokeAtSync: true })
  await assert.rejects(stale.run(), /dsh-tools MCP/)
  assert.ok(stale.trace.invalidated)
  assert.equal(stale.trace.prompt, '')
})

test('engine passes the live structured agent to the injected selector and invalidates the changed owner', async t => {
  const root = { session: { id: 'root' } }, worker = { session: { id: 'worker' } }
  const services = new Map<string, unknown>([
    ['tools', { getAll: () => all, get: () => undefined }],
    ['agents', { get: (key: string) => key === 'root' ? root : worker }],
    ['workingDirectory', { host: () => undefined }],
    ['sandboxPolicy', { resolve: ({ session }: typeof root) => ({
      sessionId: session.id, mode: 'workspace-write', workspaceRoot: process.cwd(),
    }) }],
    ['approval', { overrideOf: () => 'ask' }],
    ['permissionPresets', { current: () => 'workspace-write' }],
  ])
  let event!: (session: { id: string }, event: { type: string }) => void
  const ctx = {
    get: (key: string) => services.get(key), logger: { info() {} },
    inject([service]: string[], setup: (sub: unknown) => () => void) {
      if (service === 'tools') t.after(setup(this))
    },
    effect: (setup: () => () => void) => t.after(setup()),
    on(name: string, handle: typeof event) { if (name === 'session/event') event = handle },
  }
  let active = true
  const engine = createAgyAcpEngine(ctx as never, { enabled: false }, process.cwd() + '/test/unused-agy-fixture', {
    isCoordinator: agent => active && agent === root,
  })
  assert.ok(engine.active)
  assert.equal(engine.pool.policy('root').coordinator, true)
  assert.ok(!engine.pool.policy('worker').coordinator)
  // Capture the actual session bridge without binding a port.
  const bridges: ReverseMcpBridge[] = []
  t.mock.method(ReverseMcpBridge.prototype, 'start', async function (this: ReverseMcpBridge) {
    bridges.push(this)
    return 'mock'
  })
  const deps = engine.pool['deps']
  for (const key of ['root', 'worker']) await deps.getMcpServers!(key, { listMcpTools: () => all })
  const list = async (index: number) => {
    const result = await bridges[index]!['dispatchRpc']('tools/list', {}, AbortSignal.timeout(5000)) as { tools: { name: string }[] }
    return result.tools.map(t => t.name)
  }
  assert.deepEqual(await list(0), [...local, 'dsh_discover_tools', 'dsh_call_tool'])
  assert.ok((await list(1)).includes('bash'))
  const changes: string[] = []
  engine.pool.policyChanged = key => { changes.push(key) }
  active = false
  event(root.session, { type: 'agent-preset/selected' })
  assert.deepEqual(changes, ['root'])
  assert.ok(!engine.pool.policy('root').coordinator)
  assert.deepEqual(await list(0), [])
  assert.ok((await list(1)).includes('bash'))
})
