import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { shellArgs, shellFixture, shells } from './coordinator-shell.ts'
import { detectContinuation } from '../src/adapter/engines/agy/provider/continuation.ts'
import { resolveConfig } from '../src/core/agy-config.ts'
import {
  buildActiveReplacementGuidance, buildLazyToolCatalogGuidance, resolveEffectiveMcpToolPolicy, resolveToolExposure,
} from '../src/core/agy-mcp-tool-policy.ts'
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from '../src/core/agy-types.ts'
import { createAgyAcpEngine } from '../src/adapter/engines/agy/engine.ts'
import { prepareMcpDeclarations, ReverseMcpBridge, type BridgeToolResult } from '../src/adapter/engines/agy/mcp/server.ts'
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts'
import { AcpAdapter } from '../src/adapter/engines/agy/provider/adapter.ts'
import { buildMidTurnPromptBlock } from '../src/adapter/engines/agy/provider/prompt-builder.ts'
import { AcpRunStore } from '../src/adapter/engines/agy/provider/run-store.ts'

import {
  AGY_MCP_READ_HISTORY_INLINE_BYTES,
  AGY_MCP_READ_INLINE_BYTES,
  AGY_RESULT_PAGE_BYTES,
  AGY_WORKTREE_PAGE_BYTES,
  COORDINATOR_RESULT_PAGE_BYTES,
  DIRECT_RESULT_PAGE_BYTES,
  LOCAL_AGENT_MCP_INLINE_BYTES,
} from '../src/core/local-agent-delivery.ts'

const local = ['local_agent_delegate', 'local_agent_result', 'local_agent_cancel', 'local_agent_worktree', 'local_agent_status', 'local_agent_brief']
const coordinatorEager = [...local, 'read', 'glob', 'grep']
const blocked = [MIRROR_TOOL_NAME, WRAPPER_TOOL_NAME, 'run_command', 'write', 'edit', 'apply_patch',
  'subagent', 'subagent_fork', 'workflow', 'job_list', 'job_output', 'job_kill', 'unknown_plugin']
const standard = resolveEffectiveMcpToolPolicy({
  replace: { subagents: 'native', shell_jobs: 'replace' },
  overrides: { local_agent_delegate: 'off', local_agent_worktree: 'lazy', unknown_plugin: 'eager', run_code: 'eager' },
})
const coordinator = sessionMcpPolicy(standard, true)
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const all = [...coordinatorEager, ...shells, ...blocked, READ_HISTORY_TOOL_NAME].map(schema)

function call(bridge: ReverseMcpBridge, name: string, args = {}) {
  return bridge['dispatchRpc']('tools/call', { name, arguments: args }, AbortSignal.timeout(5000)) as Promise<BridgeToolResult>
}

function text(result: BridgeToolResult) {
  const [block] = result.content
  assert.ok(block?.type === 'text')
  return block.text
}

test('coordinator exposure overrides standard routing only for its own step', () => {
  for (const name of coordinatorEager) assert.equal(resolveToolExposure(name, coordinator).mode, 'eager')
  for (const name of shells) assert.equal(resolveToolExposure(name, coordinator).mode, 'lazy')
  for (const name of blocked) assert.equal(resolveToolExposure(name, coordinator).mode, 'off')
  assert.deepEqual(buildActiveReplacementGuidance(coordinator), [])
  const catalog = buildLazyToolCatalogGuidance(all, undefined, coordinator)!
  assert.match(catalog, /call_mcp_tool.*dsh-tools.*dsh_discover_tools.*dsh_call_tool/)
  assert.match(catalog, /bash, pwsh, agy_read_history/)
  assert.doesNotMatch(catalog, /job_|run_code|mcp_dsh-tools_|unknown_plugin|agy_acp_tool|\bread\b/)
  assert.equal(sessionMcpPolicy(standard, false), standard)
  assert.equal(sessionMcpPolicy(standard), standard)
  assert.equal(resolveToolExposure('local_agent_delegate', standard).mode, 'off')
  assert.equal(resolveToolExposure('read', standard).mode, 'off')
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
  assert.deepEqual(listed.tools.map(t => t.name), [...coordinatorEager, 'dsh_discover_tools', 'dsh_call_tool'])
  const discovery = text(await call(bridge, 'dsh_discover_tools', { names: [...shells, 'local_agent_delegate', READ_HISTORY_TOOL_NAME] }))
  assert.deepEqual(JSON.parse(discovery).tools.map((t: { name: string }) => t.name), [...shells, 'local_agent_delegate', READ_HISTORY_TOOL_NAME])
  assert.match(discovery, /call_mcp_tool.*dsh-tools/)
  assert.doesNotMatch(discovery, /mcp_dsh-tools_/)
  for (const name of blocked) {
    assert.equal((await call(bridge, name)).isError, true)
    assert.equal((await call(bridge, 'dsh_call_tool', { name })).isError, true)
  }
  await call(bridge, local[0]!)
  await call(bridge, 'dsh_call_tool', { name: READ_HISTORY_TOOL_NAME })
  for (const name of shells) {
    assert.equal(text(await call(bridge, 'dsh_call_tool', { name, arguments: shellArgs })), name)
  }
  available = available.filter(t => t.name !== local[0] && !shells.includes(t.name))
  const revoked = JSON.parse(text(await call(bridge, 'dsh_discover_tools', { names: shells })))
  assert.deepEqual(revoked.notFound, shells)
  for (const name of shells) {
    assert.equal((await call(bridge, name)).isError, true)
    assert.equal((await call(bridge, 'dsh_call_tool', { name })).isError, true)
  }
  assert.equal((await call(bridge, local[0]!)).isError, true)
  assert.equal((await call(bridge, 'dsh_call_tool', { name: local[0] })).isError, true)
  assert.deepEqual(called, [local[0], READ_HISTORY_TOOL_NAME, ...shells])
})

test('AGY gateway calls become DSH tool steps and return plan mode denials to the caller', async t => {
  const { ctx, owner, signal, executed, state } = await shellFixture(t)
  const toolStep = ToolStep.capture(ctx.tools, owner)
  const { adapter } = fixture()
  const mode = { canMirrorNativeTools: true, canDelegateMcpTools: true, isCodeMode: false,
    listMcpTools: () => toolStep.declarations }
  const rec = new AcpRunStore().create(owner.id)
  t.after(() => rec.releaseRecording())
  const bridge = new ReverseMcpBridge({
    toolPolicy: coordinator,
    listTools: () => toolStep.declarations.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })),
    callTool: (name, args, abort) => rec.enqueueMcpCall(name, args, abort),
  })
  const discovery = JSON.parse(text(await call(bridge, 'dsh_discover_tools', { names: shells })))
  assert.deepEqual(discovery.tools.map((tool: { name: string }) => tool.name), shells)
  for (const tool of discovery.tools) assert.equal(tool.inputSchema.properties.command.type, 'string')
  for (const plan of [{ active: false }, { active: false, pending: true }, { active: true }, { active: true, pending: false }]) {
    state.plan = plan
    for (const name of shells) {
      const pending = call(bridge, 'dsh_call_tool', { name, arguments: shellArgs })
      const calls = []
      for await (const chunk of adapter['driveRecording'](rec, rec.cursor, mode, signal)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') calls.push(chunk.block)
      }
      assert.deepEqual(calls.map(c => c.name), [name])
      const batch = await ctx.tools.execute({ agent: owner, signal, toolStep, calls })
      const result = batch.results[0]!.result
      const receipt = detectContinuation([{ role: 'tool', toolCallId: calls[0]!.id,
        content: result.content, isError: result.isError }], rec)
      assert.ok(receipt)
      adapter['deliverToolResults'](rec, receipt)
      const response = await pending
      if (plan.active || plan.pending) {
        assert.ok(response.isError)
        assert.match(text(response), /shell commands are unavailable in plan mode/)
      } else assert.equal(text(response), 'git status')
    }
  }
  assert.deepEqual(executed, shells)
})

test('mid-turn messages follow the preview and stay out of native spills and private RPC fields', async t => {
  const spilloverDir = await mkdtemp(join(tmpdir(), 'agy-control-'))
  t.after(() => rm(spilloverDir, { recursive: true, force: true }))
  const output = '界'.repeat(4000)
  const messages = [{ key: 'id:1', source: 'user', text: 'Follow up ' + '😀'.repeat(1800) }]
  for (const toolPolicy of [coordinator, standard]) {
    const { adapter } = fixture({ root: toolPolicy === coordinator })
    const rec = new AcpRunStore().create('owner')
    rec.collectMidTurnMessages(messages)
    const bridge = new ReverseMcpBridge({
      listTools: () => all, toolPolicy, spilloverDir,
      callTool(name, args, signal) {
        const index = rec.items.length
        const pending = rec.enqueueMcpCall(name, args, signal)
        adapter['resolveMcpReceipt'](rec, index, { content: [{ type: 'text', text: output }], isError: true })
        assert.deepEqual(rec.undeliveredMidTurnMessages(), [])
        return pending
      },
    })
    t.after(() => rec.releaseRecording())
    t.after(() => bridge.dispose())
    const result = await call(bridge, 'bash')
    const preview = text(result)
    assert.ok(Buffer.byteLength(preview) <= 6500)
    assert.deepEqual(result, { content: [{ type: 'text', text: preview }, buildMidTurnPromptBlock(messages)], isError: true })
    const spills = await readdir(spilloverDir)
    if (toolPolicy === coordinator) {
      assert.match(preview, /pagination/)
      assert.deepEqual(spills, [])
    } else {
      assert.equal(spills.length, 1)
      assert.equal(await readFile(join(spilloverDir, spills[0]!), 'utf8'), output)
    }
  }
})

test('result and worktree pages retain UTF-8 and continuation fields without native spill-file guidance', async () => {
  assert.equal(AGY_RESULT_PAGE_BYTES, 8_192)
  assert.equal(AGY_WORKTREE_PAGE_BYTES, 8_192)
  assert.equal(COORDINATOR_RESULT_PAGE_BYTES, 28_000)
  assert.equal(DIRECT_RESULT_PAGE_BYTES, 64_000)
  assert.equal(LOCAL_AGENT_MCP_INLINE_BYTES, 9_600)
  assert.equal(AGY_MCP_READ_INLINE_BYTES, 9_000)
  assert.equal(AGY_MCP_READ_HISTORY_INLINE_BYTES, 9_000)

  const page = JSON.stringify({ body: '界'.repeat(2700), nextOffset: 2700 })
  assert.ok(Buffer.byteLength(page) <= LOCAL_AGENT_MCP_INLINE_BYTES)
  let output = page
  const bridge = new ReverseMcpBridge({ listTools: () => all, toolPolicy: coordinator,
    callTool: async () => ({ content: [{ type: 'text', text: output }] }) })
  for (const name of ['local_agent_result', 'local_agent_worktree', 'local_agent_brief']) {
    output = page
    assert.equal(text(await call(bridge, name)), page)
    output = '😀'.repeat(3000) + ' nextOffset=6000'
    const preview = text(await call(bridge, 'dsh_call_tool', { name }))
    assert.ok(Buffer.byteLength(preview) <= LOCAL_AGENT_MCP_INLINE_BYTES)
    assert.match(preview, /pagination.*\n.*nextOffset=6000/u)
    assert.doesNotMatch(preview, /Read this file|\.txt|\uFFFD/)
  }
  output = '[More recorded output: nextOffset=2800]\n' + '界'.repeat(2800)
  assert.ok(Buffer.byteLength(output) <= AGY_MCP_READ_HISTORY_INLINE_BYTES)
  assert.equal(text(await call(bridge, 'dsh_call_tool', { name: READ_HISTORY_TOOL_NAME })), output)
  output = 'a'.repeat(12_000)
  const trimmedHistory = text(await call(bridge, 'dsh_call_tool', { name: READ_HISTORY_TOOL_NAME }))
  assert.ok(Buffer.byteLength(trimmedHistory) <= AGY_MCP_READ_HISTORY_INLINE_BYTES)
  assert.match(trimmedHistory, /pagination/)
  for (const name of ['read', 'glob', 'grep']) {
    output = 'a'.repeat(8_500)
    assert.equal(text(await call(bridge, name)), output)
    output = 'a'.repeat(12_000)
    const trimmedRead = text(await call(bridge, name))
    assert.ok(Buffer.byteLength(trimmedRead) <= AGY_MCP_READ_INLINE_BYTES)
    assert.match(trimmedRead, /pagination/)
  }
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
  return { trace, run, stop, adapter }
}

test('coordinator always uses default and the injected proxy, worker retains native auto and standard guidance', async () => {
  const root = fixture()
  await assert.rejects(root.run(), root.stop)
  assert.equal(root.trace.mode, 'default')
  assert.equal(root.trace.mirror, true)
  assert.deepEqual(root.trace.tools, [...coordinatorEager, ...shells, READ_HISTORY_TOOL_NAME])
  assert.match(root.trace.prompt, /Octopus coordinator · AGY bridge.*call_mcp_tool.*dsh-tools.*nextOffset/)
  assert.doesNotMatch(root.trace.prompt, /Only the user can merge or discard|Do independent work first|Never modify code or bypass delegation via shell|Shell commands are disabled in plan mode/)
  assert.doesNotMatch(root.trace.prompt, /mcp_dsh-tools_|run_command|run_code|unknown_plugin|agy_acp_tool|read_file/)
  assert.match(root.trace.prompt, /AGY native file tools, commands, direct edits, other MCP servers or native subagents/)
  assert.match(root.trace.prompt, /call ToolName=\\"read\\" via dsh-tools with the exact path supplied by the user or confirmed by evidence/)
  assert.match(root.trace.prompt, /For targeted workspace path or content lookup, call ToolName=\\"glob\\" or ToolName=\\"grep\\" via dsh-tools/)
  assert.match(root.trace.prompt, /outside the workspace.*local_agent_delegate.*read_paths.*Never guess or batch-probe filenames/)
  assert.match(root.trace.prompt, /permission is denied.*stop that action, report the blocker once, and answer what existing evidence supports. Never retry through another route or ask for repeated approval/)
  assert.match(root.trace.prompt, /When host bash or pwsh is authorized by the host rules above, discover it via dsh_discover_tools and invoke it via dsh_call_tool on dsh-tools\./)
  const withQuestion = fixture()
  await assert.rejects(withQuestion.run([...local, 'ask_user_question'].map(schema)), withQuestion.stop)
  assert.match(withQuestion.trace.prompt, /Prefer DSH ask_user_question via dsh-tools \(dsh_discover_tools \/ dsh_call_tool\) over native ask_question/)
  for (const names of [[], ['bash'], ['pwsh']]) {
    const step = fixture()
    await assert.rejects(step.run([...local, ...names].map(schema)), step.stop)
    assert.equal(step.trace.prompt.includes('dsh_discover_tools'), names.length > 0)
    assert.equal(step.trace.prompt.includes('ToolName=\\"read\\"'), false)
    assert.equal(step.trace.prompt.includes('ask_user_question'), false)
    for (const name of shells) assert.equal(step.trace.prompt.includes(name), names.includes(name))
  }
  // Combined DSH system prompt + AGY bridge addendum must never emit coordinator rules more than once.
  const { COORDINATOR_IDENTITY_TEXT, COORDINATOR_ASYNC_GUIDANCE, WORKTREE_REVIEW_GUIDANCE } = await import('../src/core/coordinator.ts')
  const { prepareSystemPrompt } = await import('../src/adapter/engines/agy/provider/prompt-builder.ts')
  const dshPrompt = [
    COORDINATOR_IDENTITY_TEXT,
    'Plan, delegate, and verify. Delegate implementation and broad research to local agents; only spot-check individual project files. Never edit files directly, run bulk searches, or start native subagents. Use host bash or pwsh only in the main workspace for light checks, Git operations (status, commit, push, tag), builds, and releases. Never modify code or bypass delegation via shell. Shell commands are disabled in plan mode.',
    [
      'Use local_agent_delegate for research, code, review and extensive checks. Parallelize independent tasks.',
      WORKTREE_REVIEW_GUIDANCE,
      COORDINATOR_ASYNC_GUIDANCE,
    ].join('\n'),
  ].join('\n\n')
  const combined = prepareSystemPrompt(dshPrompt, [], {
    coordinatorTools: new Set([...coordinatorEager, ...shells, 'ask_user_question']),
  })!.append
  const count = (needle: string) => combined.split(needle).length - 1
  assert.equal(count(COORDINATOR_IDENTITY_TEXT), 1)
  assert.equal(count('Never modify code or bypass delegation via shell.'), 1)
  assert.equal(count('Shell commands are disabled in plan mode.'), 1)
  assert.equal(count(WORKTREE_REVIEW_GUIDANCE), 1)
  assert.equal(count(COORDINATOR_ASYNC_GUIDANCE), 1)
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
  const sdk = ['Use run_code', 'interface ToolArgsMap {', '  bash: { command: string };', '  pwsh: { command: string };',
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
  assert.deepEqual(trace.tools, [...shells, ...local.slice(0, 2)])
  assert.ok(trace.ptc && trace.mirror)
  assert.match(trace.prompt, /Host rule.*bash: .*command: string.*pwsh: .*command: string.*category: string.*turn: number/)
  assert.doesNotMatch(trace.prompt, /run_code|unknown_plugin|agy_acp_tool|local_agent_worktree|local_agent_wait/)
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
  assert.deepEqual(await list(0), [...coordinatorEager, 'dsh_discover_tools', 'dsh_call_tool'])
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
