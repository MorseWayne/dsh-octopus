import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_MAX_EAGER_SCHEMA_BYTES,
  resolveEffectiveMcpToolPolicy,
  resolveToolExposure,
} from '../src/core/agy-mcp-tool-policy.ts'
import {
  buildSystemPromptUpdateBlock,
  computeSystemPromptBlockHashes,
  extractSystemPrompt,
} from '../src/adapter/engines/agy/provider/prompt-builder.ts'
import {
  DSH_CALL_TOOL_NAME,
  DSH_DISCOVER_TOOLS_NAME,
} from '../src/core/lazy-tool-policy.ts'
import { LazyToolRegistry } from '../src/adapter/dsh/lazy-tool-registry.ts'

function fakeAgent(provider: string): Agent {
  return {
    id: `agent-${provider}`,
    model: { current: () => ({ provider, model: 'test-model' }) },
  } as unknown as Agent
}

function makeDummyTool(name: string, description: string, fn?: (args: Record<string, unknown>) => unknown) {
  return defineTool({
    name,
    description,
    parameters: {
      value: { type: 'string', description: 'Sample input' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, val) => [{ type: 'text', text: JSON.stringify(val) }],
    },
    isConcurrencySafe: () => true,
    execute: async (args) => (fn ? fn(args as Record<string, unknown>) : { ok: true, tool: name, value: (args as { value?: string }).value ?? null }),
  })
}

test('Phase 1: AGY MCP policy defaults mnemon_runtime_memory, timeline_*, and auxiliary subagent/job tools to lazy', () => {
  assert.equal(DEFAULT_MAX_EAGER_SCHEMA_BYTES, 20_000)
  const policy = resolveEffectiveMcpToolPolicy()
  assert.equal(resolveToolExposure('smart_subagent', policy).mode, 'off')
  assert.equal(resolveToolExposure('local_agent_delegate', policy).mode, 'eager')
  assert.equal(resolveToolExposure('local_agent_result', policy).mode, 'eager')
  assert.equal(resolveToolExposure('send_message', policy).mode, 'off')
  assert.equal(resolveToolExposure('bash', policy).mode, 'eager')
  assert.equal(resolveToolExposure('skill', policy).mode, 'eager')

  // Confirmed lazy by default
  assert.equal(resolveToolExposure('mnemon_runtime_memory', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('mnemon_document_search', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('timeline_tree', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('timeline_tasks', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('local_agent_status', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('local_agent_cancel', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('subagent_fork', policy).mode, 'off')
  assert.equal(resolveToolExposure('job_output', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('present', policy).mode, 'lazy')
  assert.equal(resolveToolExposure('read_image', policy).mode, 'lazy')
})

test('Phase 1: extractSystemPrompt deduplicates stacked section replacements and buildSystemPromptUpdateBlock sends delta only', () => {
  const base = 'Core system instructions paragraph 1.\n\n'.repeat(40).trim()
  const merged = extractSystemPrompt(base, [
    { role: 'system', content: [{ type: 'text', text: 'The following replaces the earlier instructions from octopus:local-agents.\n[old-list]' }] },
    { role: 'system', content: [{ type: 'text', text: 'The following replaces the earlier instructions from octopus:local-agents.\n[new-list]' }] },
  ])
  assert.ok(!merged.includes('[old-list]'), 'older replacement for the same section should be deduplicated')
  assert.ok(merged.includes('[new-list]'), 'latest replacement should be kept')

  const prev = `${base}\n\n[section-A: v1]`
  const next = `${base}\n\n[section-A: v2]`
  const block = buildSystemPromptUpdateBlock(prev, next)
  assert.equal(block.type, 'text')
  assert.ok(block.text.includes('<host_system_instructions_updated>'))
  assert.ok(block.text.includes('[section-A: v2]'))
  assert.ok(!block.text.includes('Core system instructions paragraph 1.'), 'unchanged base instructions should not be resent')
  assert.ok(block.text.length < next.length * 0.45)
  const hashes = computeSystemPromptBlockHashes(prev)
  assert.equal(hashes.length, 2)
  assert.deepEqual(buildSystemPromptUpdateBlock(null, next, hashes), block)
  assert.deepEqual(computeSystemPromptBlockHashes(' abc\n\nabc '), ['ba7816bf8f01cfea'])
  assert.equal(computeSystemPromptBlockHashes(Array.from({length: 70}, (_, i) => String(i)).join('\n\n')).length, 64)
})

test('Phase 2: LazyToolRegistry folds low-frequency tools for direct models, dispatches through pipeline, and passes through for AGY', async () => {
  const ctx = new Context()
  const dataFiber = await ctx.plugin(PersistedSessionDataService)
  const projFiber = await ctx.plugin(SessionProjectionRegistry)
  const promptFiber = await ctx.plugin(SystemPrompt)
  const toolsFiber = await ctx.plugin(ToolsService)
  try {
    const registry = new LazyToolRegistry(ctx)
    ctx.tools.setRoot(registry)

    let preExecuteSeen: string[] = []
    ctx.on('tools/pre-execute', (exec, next) => {
      preExecuteSeen.push(exec.name)
      if (exec.name === 'blocked_lazy') {
        return Promise.resolve({ kind: 'deny' as const, reason: 'denied by policy' })
      }
      return next()
    })

    ctx.tools.register(makeDummyTool('read', 'Read a file'))
    ctx.tools.register(makeDummyTool('local_agent_delegate', 'Delegate task'))
    ctx.tools.register(makeDummyTool('timeline_tree', 'Manage timeline tree'))
    ctx.tools.register(makeDummyTool('mnemon_runtime_memory', 'Update runtime memory'))
    ctx.tools.register(makeDummyTool('blocked_lazy', 'Denied lazy tool'))

    const gptAgent = fakeAgent('aisub2api')
    const agyAgent = fakeAgent('antigravity-acp')

    // 1. Direct model sees only eager core + 2 meta gateway tools
    const gptTools = ctx.tools.getAll(gptAgent).map(t => t.name)
    assert.deepEqual(gptTools, ['read', 'local_agent_delegate', DSH_DISCOVER_TOOLS_NAME, DSH_CALL_TOOL_NAME])
    assert.equal(ctx.tools.get('timeline_tree', gptAgent), undefined)
    const catalog = registry.renderLazyCatalog(gptAgent)
    assert.ok(catalog.includes('timeline_tree'))
    assert.ok(catalog.includes('mnemon_runtime_memory'))

    // 2. AGY main provider sees full underlying tools (no double-wrapping) and empty catalog
    const agyTools = ctx.tools.getAll(agyAgent).map(t => t.name)
    assert.deepEqual(agyTools, ['read', 'local_agent_delegate', 'timeline_tree', 'mnemon_runtime_memory', 'blocked_lazy'])
    assert.equal(registry.renderLazyCatalog(agyAgent), '')

    // 3. Unscoped lookup sees full underlying tools
    assert.equal(ctx.tools.getAll().length, 5)

    // 4. dsh_discover_tools returns exact schema for folded tools
    const discoverRes = await ctx.tools.execute({
      agent: gptAgent,
      signal: AbortSignal.timeout(5_000),
      calls: [{
        type: 'tool-call',
        id: ToolCallId('c-disc'),
        name: DSH_DISCOVER_TOOLS_NAME,
        arguments: JSON.stringify({ names: ['timeline_tree', 'read', 'missing_tool'] }),
      }],
    })
    assert.equal(discoverRes.results[0]!.result.isError, false)
    const discPayload = JSON.parse((discoverRes.results[0]!.result.content[0] as { text: string }).text)
    assert.equal(discPayload.tools.length, 1)
    assert.equal(discPayload.tools[0].name, 'timeline_tree')
    assert.deepEqual(discPayload.alreadyDirect, ['read'])
    assert.deepEqual(discPayload.notFound, ['missing_tool'])

    // 5. dsh_call_tool dispatches folded tool via ToolExecutionPipeline (runs pre-execute hooks)
    preExecuteSeen = []
    const callRes = await ctx.tools.execute({
      agent: gptAgent,
      signal: AbortSignal.timeout(5_000),
      calls: [{
        type: 'tool-call',
        id: ToolCallId('c-call'),
        name: DSH_CALL_TOOL_NAME,
        arguments: JSON.stringify({ name: 'timeline_tree', arguments: { value: 'hello' } }),
      }],
    })
    assert.equal(callRes.results[0]!.result.isError, false)
    assert.deepEqual(preExecuteSeen, [DSH_CALL_TOOL_NAME, 'timeline_tree'])
    const callText = (callRes.results[0]!.result.content[0] as { text: string }).text
    assert.deepEqual(JSON.parse(callText), { ok: true, tool: 'timeline_tree', value: 'hello' })

    // 6. Denied inner tool propagates isError through dsh_call_tool
    const denyRes = await ctx.tools.execute({
      agent: gptAgent,
      signal: AbortSignal.timeout(5_000),
      calls: [{
        type: 'tool-call',
        id: ToolCallId('c-deny'),
        name: DSH_CALL_TOOL_NAME,
        arguments: JSON.stringify({ name: 'blocked_lazy', arguments: {} }),
      }],
    })
    assert.equal(denyRes.results[0]!.result.isError, true)
    assert.match((denyRes.results[0]!.result.content[0] as { text: string }).text, /denied by policy/)
  } finally {
    await toolsFiber.dispose()
    await promptFiber.dispose()
    await projFiber.dispose()
    await dataFiber.dispose()
  }
})
