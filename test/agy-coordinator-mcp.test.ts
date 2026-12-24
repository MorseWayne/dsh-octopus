import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeHarness, OfflineAdapter } from './helpers.ts'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { shellArgs, shellFixture, shells } from './coordinator-shell.ts'
import { createShellReceiptRecovery, detectContinuation } from '../src/adapter/engines/agy/provider/continuation.ts'
import { compileDirectLazyPolicy, resolveDirectToolExposure } from '../src/core/lazy-tool-policy.ts'
import { isUnshareableHostTool } from '../src/core/host-tool-policy.ts'
import { coordinatorEntry } from '../src/adapter/dsh/coordinator-preset.ts'
import { resolveConfig } from '../src/core/agy-config.ts'
import {
  buildActiveReplacementGuidance, buildLazyToolCatalogGuidance, resolveEffectiveMcpToolPolicy, resolveToolExposure,
} from '../src/core/agy-mcp-tool-policy.ts'
import { MIRROR_TOOL_NAME, PROVIDER_ID, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from '../src/core/agy-types.ts'
import { createAgyAcpEngine } from '../src/adapter/engines/agy/engine.ts'
import { prepareMcpDeclarations, ReverseMcpBridge, type BridgeToolResult } from '../src/adapter/engines/agy/mcp/server.ts'
import { planCoordinatorBridge } from '../src/adapter/engines/agy/mcp/display.ts'
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts'
import { AcpAdapter } from '../src/adapter/engines/agy/provider/adapter.ts'
import { buildMidTurnPromptBlock, buildPromptBlocks, ptcToolArguments } from '../src/adapter/engines/agy/provider/prompt-builder.ts'
import { AcpRunStore, decodeMirrorCallId } from '../src/adapter/engines/agy/provider/run-store.ts'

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
const coordinatorEdits = ['write', 'edit', 'apply_patch']
const coordinatorLazy = [...shells, ...coordinatorEdits]
const blocked = [MIRROR_TOOL_NAME, 'agy_acp_tool', WRAPPER_TOOL_NAME, 'run_command',
  'subagent', 'subagent_fork', 'job_list', 'job_output', 'job_kill', 'terminal_run', 'octopus_show_tools']
const standard = resolveEffectiveMcpToolPolicy({
  replace: { subagents: 'native', shell_jobs: 'replace' },
  overrides: { local_agent_delegate: 'off', local_agent_worktree: 'lazy', unknown_plugin: 'eager', run_code: 'eager' },
})
const coordinator = sessionMcpPolicy(standard, true)
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const all = [...coordinatorEager, ...coordinatorLazy, ...blocked, READ_HISTORY_TOOL_NAME].map(schema)

function call(bridge: ReverseMcpBridge, name: string, args = {}) {
  return bridge['dispatchRpc']('tools/call', { name, arguments: args }, AbortSignal.timeout(5000)) as Promise<BridgeToolResult>
}

function text(result: BridgeToolResult) {
  const [block] = result.content
  assert.ok(block?.type === 'text')
  return block.text
}

test('internal mirrors cannot be shared or exposed through overrides and unconfigured bridges', () => {
  const names = ['octopus_agy_tool', 'agy_acp_tool']
  assert.deepEqual(prepareMcpDeclarations(names.map(schema), null).budgeted.tools, [])
  for (const name of names) {
    assert.ok(isUnshareableHostTool(name))
    assert.equal(coordinatorEntry(name), name === 'octopus_agy_tool')
    for (const mode of ['eager', 'lazy'] as const) {
      assert.equal(resolveDirectToolExposure(name, compileDirectLazyPolicy({ [mode]: [name] })), 'off')
      assert.equal(resolveToolExposure(name, resolveEffectiveMcpToolPolicy({ overrides: { [name]: mode } })).mode, 'off')
    }
  }
})

test('coordinator exposure overrides standard routing only for its own step', () => {
  for (const name of coordinatorEager) assert.equal(resolveToolExposure(name, coordinator).mode, 'eager')
  for (const name of coordinatorLazy) assert.equal(resolveToolExposure(name, coordinator).mode, 'lazy')
  for (const name of blocked) assert.equal(resolveToolExposure(name, coordinator).mode, 'off')
  assert.deepEqual(buildActiveReplacementGuidance(coordinator), [])
  const catalog = buildLazyToolCatalogGuidance(all, undefined, coordinator)!
  assert.match(catalog, /mcp_dsh-tools_dsh_discover_tools.*mcp_dsh-tools_dsh_call_tool/)
  assert.match(catalog, /any bridged tool .*direct or on-demand.*before guessing parameters/)
  assert.match(catalog, /bash, pwsh, write, edit, apply_patch, agy_read_history/)
  assert.deepEqual(catalog.split('\n').slice(1), [[...coordinatorLazy, READ_HISTORY_TOOL_NAME].join(', ')])
  assert.doesNotMatch(catalog, /job_|run_code|call_mcp_tool|unknown_plugin|octopus_agy_tool|agy_acp_tool|\bread\b/)
  assert.equal(sessionMcpPolicy(standard, false), standard)
  assert.equal(sessionMcpPolicy(standard), standard)
  assert.equal(resolveToolExposure('local_agent_delegate', standard).mode, 'off')
  assert.equal(resolveToolExposure('read', standard).mode, 'off')
  assert.equal(resolveToolExposure('bash', standard).mode, 'eager')
  assert.match(buildActiveReplacementGuidance(standard).join(' '), /run_command/)
})

test('tools/list marks only eager tools and both gateways for direct loading in either mode', async () => {
  const inputSchema = { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] }
  const tools = [{ name: 'read', inputSchema, description: 'Read a file. '.repeat(300) }, schema('web_search')]
  const normal = resolveEffectiveMcpToolPolicy({ overrides: { read: 'eager', web_search: 'lazy' } })
  for (const toolPolicy of [normal, coordinator]) {
    for (const maxEstimatedSchemaBytes of [20_000, 3_000]) {
      const bridge = new ReverseMcpBridge({ toolPolicy, maxEstimatedSchemaBytes, listTools: () => tools,
        callTool: async () => assert.fail() })
      const { budgeted } = prepareMcpDeclarations(tools, toolPolicy, maxEstimatedSchemaBytes)
      assert.equal(budgeted.compacted, maxEstimatedSchemaBytes === 3_000)
      assert.deepEqual(budgeted.tools.map(tool => tool.name), ['read', 'dsh_discover_tools', 'dsh_call_tool'])
      assert.deepEqual(budgeted.tools[0]!.inputSchema, inputSchema)
      assert.deepEqual(await bridge['dispatchRpc']('tools/list', {}, AbortSignal.timeout(5000)), {
        tools: budgeted.tools.map(tool => ({ ...tool, _meta: { 'antigravity/alwaysLoad': true } })),
      })
    }
  }
})

test('AGY advertises only real executor IDs and leaves the DSH empty auto-routing value intact', async () => {
  const name = 'local_agent_delegate'
  const ids = ['codex', 'agy', 'opencode', 'custom-acp']
  const agent = { type: 'string', enum: [...ids, ''], description: 'Omit for auto routing.' }
  const properties = { prompt: { type: 'string' }, agent }
  const parameters = { type: 'object', properties, required: ['prompt'], additionalProperties: false }
  const expected = { ...parameters, properties: { ...properties, agent: { ...agent, enum: ids } } }
  const direct = resolveEffectiveMcpToolPolicy({ overrides: { [name]: 'eager' } })
  for (const toolPolicy of [coordinator, direct]) {
    const tools = [{ name, inputSchema: parameters }, schema('web_search')]
    const bridge = new ReverseMcpBridge({ toolPolicy, listTools: () => tools, callTool: async () => assert.fail() })
    const listed = await bridge['dispatchRpc']('tools/list', {}, AbortSignal.timeout(5000)) as { tools: { name: string, inputSchema: unknown }[] }
    assert.deepEqual(listed.tools.find(t => t.name === name)?.inputSchema, expected)
    const discovery = JSON.parse(text(await call(bridge, 'dsh_discover_tools', { names: [name] })))
    assert.deepEqual(discovery.tools[0].inputSchema, expected)
    assert.deepEqual(parameters.properties.agent.enum, [...ids, ''])
  }
  const noIds = { ...parameters, properties: { ...properties, agent: { ...agent, enum: [''] } } }
  const { budgeted } = prepareMcpDeclarations([{ name, parameters: noIds }], coordinator)
  assert.deepEqual(budgeted.tools[0]!.inputSchema, { ...parameters, properties: { prompt: properties.prompt } })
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
  assert.match(discovery, /mcp_dsh-tools_dsh_call_tool.*mcp_dsh-tools_local_agent_delegate/)
  assert.doesNotMatch(discovery, /call_mcp_tool/)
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

test('coordinator discovery lists and searches live direct and on-demand schemas with distinct routes', async () => {
  const tools = [
    { name: 'local_agent_delegate', description: 'Delegate', parameters: { required: ['prompt'] } },
    { name: 'read', description: 'Open a file', inputSchema: { required: ['file_path'] } },
    { name: 'web_search', description: 'Search the web', inputSchema: { required: ['queries'] } },
    schema('unknown_plugin'),
  ]
  const bridge = new ReverseMcpBridge({ toolPolicy: coordinator, listTools: () => tools,
    callTool: async () => assert.fail('discovery must not invoke host tools') })
  const gateway = prepareMcpDeclarations(tools, coordinator).budgeted.tools.find(t => t.name === 'dsh_discover_tools')!
  assert.match(gateway.description, /full JSON inputSchema.*any bridged dsh-tools.*direct.*on-demand via dsh_call_tool/)
  const discover = async (args = {}) => JSON.parse(text(await call(bridge, 'dsh_discover_tools', args)))
  const listing = await discover()
  assert.equal(listing.totalEager, 2)
  assert.equal(listing.totalOnDemand, 2)
  assert.equal(listing.matched, 4)
  for (const tool of tools) {
    const entry = listing.tools.find((t: { name: string }) => t.name === tool.name)
    const lazy = tool.name === 'web_search' || tool.name === 'unknown_plugin'
    assert.equal(entry.mode, lazy ? 'on-demand' : 'eager')
    assert.equal(entry.invokeVia, `mcp_dsh-tools_${lazy ? 'dsh_call_tool' : tool.name}`)
    assert.equal(entry.description, tool.description)
    assert.deepEqual(entry.inputSchema, 'inputSchema' in tool ? tool.inputSchema : tool.parameters)
    const query = tool.name === 'local_agent_delegate' ? 'LOCAL_AGENT' : tool.name
    assert.deepEqual((await discover({ query })).tools, [entry])
    assert.deepEqual((await discover({ names: [tool.name] })).tools, [entry])
  }
  assert.deepEqual((await discover({ query: 'terminal_run' })).tools, [])
})

test('broad coordinator discovery summarizes both modes and caps explicit schema requests', async () => {
  const bridge = new ReverseMcpBridge({ toolPolicy: coordinator, listTools: () => all,
    callTool: async () => assert.fail() })
  const list = async (args = {}) => JSON.parse(text(await call(bridge, 'dsh_discover_tools', args)))
  const summary = await list()
  assert.equal(summary.matched, coordinatorEager.length + coordinatorLazy.length + 1)
  assert.match(summary.hint, /names: .*mcp_dsh-tools_dsh_discover_tools/)
  for (const entry of summary.tools) {
    const eager = coordinatorEager.includes(entry.name)
    assert.equal(entry.mode, eager ? 'eager' : 'on-demand')
    assert.equal(entry.invokeVia, `mcp_dsh-tools_${eager ? entry.name : 'dsh_call_tool'}`)
    assert.equal(entry.summary, entry.name)
    assert.ok(!('inputSchema' in entry))
  }
  const full = await list({ includeSchemas: true })
  assert.equal(full.truncated, true)
  assert.equal(full.tools.length, 10)
  assert.equal(full.matched, summary.matched)
  for (const entry of full.tools) assert.deepEqual(entry.inputSchema, schema(entry.name).parameters)
  const localOnly = await list({ query: 'local_agent', includeSchemas: true })
  assert.equal(localOnly.matched, local.length)
  for (const entry of localOnly.tools) assert.equal(entry.mode, 'eager')
})

test('standard discovery still searches only on-demand tools and resolves exact names in both modes', async () => {
  const bridge = new ReverseMcpBridge({ toolPolicy: { overrides: { lookup: 'lazy', direct: 'eager' } },
    listTools: () => ['lookup', 'direct'].map(schema), callTool: async () => assert.fail() })
  const discover = async (args = {}) => JSON.parse(text(await call(bridge, 'dsh_discover_tools', args)))
  const listing = await discover()
  assert.equal(listing.totalOnDemand, 1)
  assert.equal(listing.invokeVia, 'mcp_dsh-tools_dsh_call_tool')
  assert.equal(listing.tools[0].name, 'lookup')
  assert.ok(!('totalEager' in listing || 'mode' in listing.tools[0] || 'invokeVia' in listing.tools[0]))
  assert.deepEqual((await discover({ query: 'direct' })).tools, [])
  const named = await discover({ names: ['direct', 'lookup'] })
  assert.equal(named.tools[0].invokeVia, 'mcp_dsh-tools_direct')
  assert.equal(named.tools[1].invokeVia, listing.invokeVia)
})

test('coordinator argument errors use the current direct or gateway schema once per call', async () => {
  const tools = [
    { name: 'read', inputSchema: { required: ['file_path'], properties: { file_path: { type: 'string' }, offset: { type: 'integer' } } } },
    { name: 'web_search', parameters: { required: ['queries'], properties: { queries: { type: 'array' } } } },
  ]
  let lists = 0
  const bridge = new ReverseMcpBridge({ toolPolicy: coordinator, listTools: () => { lists++; return tools },
    callTool: async name => ({ isError: true, content: [{ type: 'text',
      text: `invalid arguments: missing required property "${name === 'read' ? 'file_path' : 'queries'}"` }] }) })
  const direct = await call(bridge, 'read')
  assert.equal(direct.isError, true)
  assert.match(text(direct), /missing required property "file_path"\nRequired: file_path\. Fields: file_path: string, offset: integer\./)
  assert.ok(text(direct).endsWith('dsh_discover_tools(names=["read"])'))
  const lazy = await call(bridge, 'dsh_call_tool', { name: 'web_search' })
  assert.equal(lazy.isError, true)
  assert.match(text(lazy), /missing required property "queries"\nRequired: queries\. Fields: queries: array\./)
  assert.ok(text(lazy).endsWith('dsh_discover_tools(names=["web_search"])'))
  assert.equal(lists, 2)
})

test('schema hints are bounded, skip existing guidance, and leave unrelated or standard results intact', async () => {
  const parameters = { required: ['source'], properties: Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`param_${i}`, { type: 'boolean' }])) }
  const error = 'Error: invalid arguments: missing required property "source"'
  const invoke = async (message: string, isError = true, toolPolicy = coordinator) => {
    const bridge = new ReverseMcpBridge({ toolPolicy, listTools: () => [{ name: 'bash', parameters }],
      callTool: async () => ({ isError, content: [{ type: 'text', text: message }] }) })
    return text(await call(bridge, 'bash'))
  }
  const augmented = await invoke(error)
  assert.match(augmented, /Required: source.*param_0: boolean.*… dsh_discover_tools/)
  assert.ok(augmented.length <= error.length + 400)
  for (const message of ['permission denied', error + ' Allowed fields: source', error + ' see dsh_discover_tools']) {
    assert.equal(await invoke(message), message)
  }
  assert.equal(await invoke(error, false), error)
  assert.equal(await invoke(error, true, standard), error)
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
      assert.match(calls[0]!.id, /^octopus:agy:[a-f0-9]{8}-[a-f0-9]{3}:\d+$/)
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
function fixture({ root = true, enabled = true, connected = true, live = true, revokeAtSync = false, unified = false } = {}) {
  const cfg = resolveConfig({ mcpBridge: enabled })
  const session = { hasMcpServers: connected, currentMode: 'auto', currentModel: 'fixture',
    configOptions: [{ id: 'mode', options: [{ value: 'auto' }] }] }
  const trace = { opens: 0, mode: '', prompt: '', tools: [] as string[], mirror: false, ptc: false, invalidated: false }
  const adapter = new AcpAdapter({
    getMcpPolicy: () => sessionMcpPolicy(resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools), root),
    prepareMcpDeclarations,
    ...(unified && { planCoordinator: (_key, tools) => planCoordinatorBridge(tools,
      { plugin_query: 'direct', local_agent_worktree: 'deferred' }) }),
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

test('native and code-mode traces emit only the current mirror and resume canonical receipts', async t => {
  const { adapter } = fixture()
  for (const isCodeMode of [false, true]) {
    const rec = new AcpRunStore().create('fixture')
    t.after(() => rec.releaseRecording())
    rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'native', name: 'read_file', status: 'completed' })
    rec.finish('end_turn')
    const chunks = await Array.fromAsync(adapter['driveRecording'](rec, 0, {
      canMirrorNativeTools: true, canDelegateMcpTools: false, isCodeMode, listMcpTools: () => [],
    }))
    const calls = chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'tool-call' ? [c.block] : [])
    assert.equal(calls.length, 1)
    const call = calls[0]!
    assert.equal(call.name, isCodeMode ? 'run_code' : 'octopus_agy_tool')
    assert.equal(call.id, `octopus:agy:${rec.id}:0`)
    if (isCodeMode) assert.match(JSON.parse(call.arguments).code, /^await tools\["octopus_agy_tool"\]\(/)
    const resume = (toolCallId: string) => detectContinuation([{ role: 'tool', toolCallId, content: [] }], rec)
    for (const prefix of ['octopus:agy:', 'agyacp:']) {
      const id = prefix + rec.id + ':0'
      assert.equal(resume(id)?.toolResults[0]?.callId, id)
      assert.equal(resume(prefix + rec.id + ':1'), null)
      assert.equal(resume(prefix + 'other:0'), null)
      for (const invalid of ['', '00', '-0', '+0', ' 0', '0.0', '1e2', '9007199254740992', '0:0']) {
        assert.equal(decodeMirrorCallId(prefix + rec.id + ':' + invalid), null)
      }
    }
  }
})

test('direct and wrapped mirror history preserves tool details without exposing mirror bindings', () => {
  for (const name of ['octopus_agy_tool', 'agy_acp_tool', 'agy_tool']) {
    const payload = JSON.stringify({ tool: 'read_file', title: 'Read sample.txt', run: 'private-run', step: 0 })
    for (const wrapped of [true, false]) {
      const args = wrapped ? JSON.stringify({ code: `await tools["${name}"](${payload})` }) : payload
      const blocks = buildPromptBlocks([
        { role: 'assistant', content: [{ type: 'tool-call', id: ToolCallId('call'), name: wrapped ? 'run_code' : name, arguments: args }] },
        { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
      ], true)
      assert.match(JSON.stringify(blocks), /tool_call: read_file.*Read sample.txt/)
      assert.doesNotMatch(JSON.stringify(blocks), /octopus_agy_tool|agy_acp_tool|agy_tool|run_code|private-run/)
    }
  }
})

test('same-turn shell result survives an adapter replacement during a DSH effort change without replay', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false })
  t.after(() => h.close())
  const { ctx } = h
  const peer = new OfflineAdapter()
  ctx.llm.registerAdapter([PROVIDER_ID], peer)
  const recovery = createShellReceiptRecovery()
  let calls = 0
  const command = 'npm run check'
  const output = 'first line\n' + 'a'.repeat(49_000) + '\n894 passed, 0 failed, 1 skipped' +
    '\n(Omitted 100 bytes. Full formatted result stored at: /tmp/dsh-spill-test/output.log)'
  const old = new AcpRunStore()
  const next = fixture()
  next.adapter['deps'].recoverShellReceipt = recovery.claim
  ctx.on('agent/pre-step', async (step, proceed) => {
    recovery.observe(step)
    return proceed()
  }, { global: true })
  for (const name of ['local_agent_delegate', 'local_agent_result', 'bash']) {
    ctx.tools.register(defineTool({ name, description: name,
      parameters: { command: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      execute: async (_, exec) => {
        calls++
        assert.equal(name, 'bash')
        for (const reasoningEffort of ['low', 'high'])
          exec.agent!.model.select({ provider: PROVIDER_ID, model: 'strong', reasoningEffort } as never)
        return output
      },
    }))
  }
  const owner = await h.lead('recovery', undefined, PROVIDER_ID)
  old.beginHostTurn(owner.id, 1)
  const rec = old.create(owner.id)
  const result = rec.enqueueMcpCall('bash', { command }).catch(() => {})
  t.after(() => { rec.releaseRecording(); return result })
  let requests = 0
  let repeated: Promise<BridgeToolResult> | undefined
  peer.stream = async function* (options) {
    if (++requests === 1) {
      yield* next.adapter['driveRecording'](rec, 0, { canMirrorNativeTools: true, canDelegateMcpTools: true,
        isCodeMode: false, listMcpTools: () => all }, options.signal)
      return
    }
    assert.equal(requests, 2)
    // Effort changes alone leave the original receipt deliverable.
    assert.ok(detectContinuation(options.messages, rec, true))
    const replacement = next.adapter['deps'].runs
    assert.equal(replacement.getContinuationForOwner(owner.id), undefined)
    Object.assign(next.adapter, { startRecording(_launch: unknown, prompt: unknown) {
      next.trace.prompt = JSON.stringify(prompt)
      const resumed = replacement.create(owner.id)
      queueMicrotask(() => {
        repeated = resumed.enqueueMcpCall('bash', { command })
        resumed.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Verified.' } })
        resumed.finish('end_turn')
      })
      return { rec: resumed, turn: { permissions: { requests: 0 } } }
    } })
    yield* next.adapter.stream(options)
    assert.equal(await recovery.claim(options), undefined)
  }
  await h.drive(owner, 'Check the current project')
  assert.equal(requests, 2)
  assert.equal(calls, 1)
  assert.equal(next.trace.opens, 1)
  assert.match(next.trace.prompt, /already completed.*894 passed, 0 failed, 1 skipped/)
  assert.doesNotMatch(next.trace.prompt, /dsh-spill-test/)
  assert.match(text(await repeated!), /already completed/)
  assert.ok(next.trace.prompt.length < 12_000)
})

const shellReceiptIds = ['octopus:agy:1234abcd-abc:31', 'agyacp:1234abcd-abc:31'].map(id => ToolCallId(id))
for (const callId of shellReceiptIds) test(`cold continuation preserves a completed shell summary without host spill links (${callId})`, () => {
  const blocks = buildPromptBlocks([
    { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{"command":"npm run check"}' }] },
    { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'x'.repeat(49_000) +
      '\n894 passed, 0 failed, 1 skipped\n[output truncated; full output: /tmp/dsh-subprocess-check/output.log]\n' +
      'notice\n'.repeat(100) + '(Omitted 123 bytes. Full formatted result stored at: /tmp/dsh-spill-check/output.txt)' }] },
    { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
  ], true)
  const body = JSON.stringify(blocks)
  assert.match(body, /npm run check.*already executed.*894 passed, 0 failed, 1 skipped.*Continue\./)
  assert.doesNotMatch(body, /dsh-spill-check|dsh-subprocess-check/)
  assert.ok(body.length < 5000)
})

for (const callId of shellReceiptIds) test(`shell recovery rejects stale, interrupted, misattributed and altered receipts (${callId})`, async () => {
  const args = JSON.stringify({ command: 'npm run check' })
  const model = 'fixture'
  const assistant = { role: 'assistant', id: 'reply', source: { kind: 'model', provider: PROVIDER_ID, model },
    content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: args }] }
  const receipt = { role: 'tool', id: 'result', toolCallId: callId, source: { kind: 'tool', callId },
    content: [{ type: 'text', text: 'done' }], isError: false }
  const step = (type: string, data = {}) => ({ type, data: { turn: 44, step: 7, ...data } })
  const chain = [step('step/start'), step('assistant/message', { message: assistant }),
    step('tool/call', { callId, name: 'bash', arguments: args }), step('tool/result', { message: receipt }),
    step('step/end'), step('step/start', { step: 8 })]
  async function check(events = chain, message = receipt, aborted = false) {
    const gate = createShellReceiptRecovery()
    const session = { id: 'main', firstLiveSeq: 0, seq: events.length, readEvents: async () => events }
    const control = new AbortController()
    gate.observe({ signal: control.signal, agent: { session }, turn: 44, step: 8 } as never)
    if (aborted) control.abort()
    return gate.claim({ provider: PROVIDER_ID, model, sessionId: 'main', signal: control.signal,
      messages: [assistant, message] } as never)
  }
  assert.equal((await check())?.output, 'done')
  assert.equal(await check(chain, receipt, true), undefined)
  assert.equal(await check(chain, { ...receipt, isError: true }), undefined)
  assert.equal(await check(chain.map(e => e.type === 'tool/result' ?
    step('tool/result', { message: receipt, meta: { exitCode: 1 } }) : e)), undefined)
  assert.equal(await check(chain, { ...receipt, content: [{ type: 'text', text: 'altered' }] }), undefined)
  assert.equal(await check([...chain.slice(0, -1), step('step/start', { turn: 45, step: 1 })]), undefined)
  for (const event of [step('turn/end'), step('workspace-root/change'), step('permission/preset'),
    step('model/selection', { provider: 'other', model }), step('tool/call'), step('tool/result')]) {
    assert.equal(await check([...chain.slice(0, 3), event, ...chain.slice(3)]), undefined, event.type)
  }
  const stale = fixture()
  const chunks = await Array.fromAsync(stale.adapter.stream({ provider: PROVIDER_ID, sessionId: 'main', model, tools: all,
    messages: [assistant, receipt] } as never))
  assert.match(JSON.stringify(chunks), /ACP_STALE_RECEIPT/)
  assert.equal(stale.trace.opens, 0)
})

test('coordinator uses default and direct DSH tools, worker retains native auto and standard guidance', async () => {
  const root = fixture()
  await assert.rejects(root.run(), root.stop)
  assert.equal(root.trace.mode, 'default')
  assert.equal(root.trace.mirror, true)
  assert.deepEqual(root.trace.tools, [...coordinatorEager, ...coordinatorLazy, READ_HISTORY_TOOL_NAME])
  assert.match(root.trace.prompt, /Octopus coordinator · AGY bridge.*directly as mcp_dsh-tools_<tool>.*call_mcp_tool on dsh-tools only if the host proxies these tools.*nextOffset/)
  assert.doesNotMatch(root.trace.prompt, /Only the user can merge or discard|Do independent work first|Never modify code or bypass delegation via shell|Shell commands are disabled in plan mode/)
  assert.doesNotMatch(root.trace.prompt, /ToolName=|run_command|run_code|unknown_plugin|octopus_agy_tool|agy_acp_tool|read_file/)
  assert.match(root.trace.prompt, /AGY native file tools, commands, direct edits, other MCP servers or native subagents/)
  assert.match(root.trace.prompt, /call mcp_dsh-tools_read with the exact path supplied by the user or confirmed by evidence/)
  assert.match(root.trace.prompt, /For targeted workspace path or content lookup, call mcp_dsh-tools_glob or mcp_dsh-tools_grep/)
  assert.match(root.trace.prompt, /outside the workspace.*mcp_dsh-tools_local_agent_delegate.*read_paths.*Never guess or batch-probe filenames/)
  assert.match(root.trace.prompt, /permission is denied.*stop that action, report the blocker once, and answer what existing evidence supports. Never retry through another route or ask for repeated approval/)
  assert.match(root.trace.prompt, /When host bash or pwsh is authorized by the host rules above, discover it via mcp_dsh-tools_dsh_discover_tools and invoke it via mcp_dsh-tools_dsh_call_tool\./)
  const withQuestion = fixture()
  await assert.rejects(withQuestion.run([...local, 'ask_user_question'].map(schema)), withQuestion.stop)
  assert.match(withQuestion.trace.prompt, /Prefer DSH ask_user_question via mcp_dsh-tools_dsh_discover_tools and mcp_dsh-tools_dsh_call_tool over native ask_question/)
  for (const names of [[], ['bash'], ['pwsh']]) {
    const step = fixture()
    await assert.rejects(step.run([...local, ...names].map(schema)), step.stop)
    assert.equal(step.trace.prompt.includes('dsh_discover_tools'), names.length > 0)
    assert.equal(step.trace.prompt.includes('mcp_dsh-tools_read'), false)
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
  assert.doesNotMatch(worker.trace.prompt, /Octopus coordinator|agy_acp_tool|octopus_agy_tool/)
  const unbridged = fixture({ root: false, enabled: false, connected: false })
  await assert.rejects(unbridged.run([]), unbridged.stop)
  assert.equal(unbridged.trace.mode, 'auto')
})

test('PTC preserves declared bindings and internal Mirror without forwarding programming instructions', async () => {
  const { run, trace, stop } = fixture()
  const sdk = ['Use run_code', 'interface ToolArgsMap {', '  bash: { command: string };', '  pwsh: { command: string };',
    '  local_agent_delegate: {', '    category: string;', '  };', '  "local_agent_result": { turn: number };',
    '  octopus_agy_tool: {};', '  agy_acp_tool: {};', '}', 'interface ToolOutputMap {', '  unknown_plugin: {};', '}'].join('\n')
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
  assert.doesNotMatch(trace.prompt, /run_code|unknown_plugin|octopus_agy_tool|agy_acp_tool|local_agent_worktree|local_agent_wait/)
  assert.equal(head.content[2]!.text, sdk)
  const legacy = { ...head, content: head.content.map(b => ({ ...b, text: b.text.replace('  octopus_agy_tool: {};\n', '') })) }
  await assert.rejects(run([schema(WRAPPER_TOOL_NAME)], [legacy]), stop)
  assert.ok(trace.ptc && !trace.mirror)
  assert.doesNotMatch(trace.prompt, /agy_acp_tool|octopus_agy_tool/)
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


test('coordinator prompt, preflight and publication use the same custom display policy', async () => {
  const { run, stop, trace } = fixture({ unified: true })
  await assert.rejects(run([...all, schema('plugin_query'), schema('plugin_other')]), stop)
  assert.ok(trace.tools.includes('plugin_query') && trace.tools.includes('local_agent_worktree'))
  assert.match(trace.prompt, /local_agent_worktree/)
  assert.match(trace.prompt, /plugin_other/)
  assert.doesNotMatch(trace.prompt, /plugin_query/)
})

test('ptcToolArguments parses DSH 0.4.x per-tool run_code sections with nested types and falls back to legacy ToolArgsMap', () => {
  const modern = [
    'Available `run_code` tool `read`:',
    'Read a file.',
    '```ts',
    'tools.read: (args: { path: string; note?: "paren ) inside"; /* comment ) */ transform?: (x: number) => string; nested: { items: Array<Record<string, (a: string) => number>> } }) => Promise<{ text: string }>',
    '```',
    '',
    'Available `run_code` tool `mcp.docs.search`:',
    'Search docs.',
    '```ts',
    'tools["mcp.docs.search"]: (args?: {\n  query: string;\n  limit?: number;\n}) => Promise<string[]>',
    '```',
  ].join('\n')
  const parsed = ptcToolArguments(modern)
  assert.deepEqual([...parsed.keys()], ['read', 'mcp.docs.search'])
  assert.match(parsed.get('read')!, /^\s+read: \{ path: string;.*transform\?: \(x: number\) => string;.*\}$/s)
  assert.match(parsed.get('mcp.docs.search')!, /^\s+"mcp\.docs\.search": \{\n\s+query: string;\n\s+limit\?: number;\n\s+\}$/)

  const legacy = [
    'interface ToolArgsMap {',
    '  read: { path: string }',
    '  "mcp.docs.search"?: { query: string }',
    '}',
  ].join('\n')
  const legacyParsed = ptcToolArguments(legacy)
  assert.deepEqual([...legacyParsed.keys()], ['read', 'mcp.docs.search'])
  assert.equal(legacyParsed.get('read'), '  read: { path: string }')
})
