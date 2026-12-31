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
  prepareSystemPrompt,
  type PromptMessage,
} from '../src/adapter/engines/agy/provider/prompt-builder.ts'
import { SessionIndex } from '../src/adapter/engines/agy/runtime/session-index.ts'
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
  const dataFiber = ctx.use(PersistedSessionDataService)
  await dataFiber
  const projFiber = ctx.use(SessionProjectionRegistry)
  await projFiber
  const promptFiber = ctx.use(SystemPrompt)
  await promptFiber
  const toolsFiber = ctx.use(ToolsService)
  await toolsFiber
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

test('Step 3: AGY structured source.sections folding preserves multi-section updates and propagates withdrawals across turns and restarts', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const baseLong = 'Core host policy paragraph.\n\n'.repeat(25).trim()
  const msg0: PromptMessage = {
    role: 'system',
    content: [
      { type: 'text', text: baseLong },
      { type: 'text', text: 'Section A v1' },
      { type: 'text', text: 'Section B v1' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'harness:core', state: 'active', order: 0, contentIndex: 0 },
        { name: 'tool:alpha', state: 'active', order: 100, contentIndex: 1 },
        { name: 'tool:beta', state: 'active', order: 200, contentIndex: 2 },
      ],
    },
  }
  // Turn 2 updates BOTH tool:alpha and tool:beta in one structured system/message.
  const msg1: PromptMessage = {
    role: 'system',
    content: [
      { type: 'text', text: 'The following replaces the earlier instructions from tool:alpha.' },
      { type: 'text', text: 'Section A v2' },
      { type: 'text', text: 'The following replaces the earlier instructions from tool:beta.' },
      { type: 'text', text: 'Section B v2' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'tool:alpha', state: 'active', order: 100, contentIndex: 1, noticeIndex: [0] },
        { name: 'tool:beta', state: 'active', order: 200, contentIndex: 3, noticeIndex: [2] },
      ],
    },
  }
  // Turn 3 updates ONLY tool:alpha; tool:beta v2 MUST remain intact (multi-section overwrite regression).
  const msg2: PromptMessage = {
    role: 'system',
    content: [
      { type: 'text', text: 'The following replaces the earlier instructions from tool:alpha.' },
      { type: 'text', text: 'Section A v3' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'tool:alpha', state: 'active', order: 100, contentIndex: 1, noticeIndex: [0] },
      ],
    },
  }
  // Turn 4 withdraws tool:beta with empty text '' and retires tool:alpha with a custom retirement notice.
  const msg3: PromptMessage = {
    role: 'system',
    content: [
      { type: 'text', text: 'The earlier instructions from tool:beta no longer apply.' },
      { type: 'text', text: '' },
      { type: 'text', text: 'The alpha tool is no longer available. Its guidance no longer applies.' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'tool:beta', state: 'active', order: 200, contentIndex: 1, noticeIndex: [0] },
        { name: 'tool:alpha', state: 'retired', noticeIndex: [2] },
      ],
    },
  }
  // Turn 5 adds tool:gamma; already-withdrawn tool:alpha / tool:beta must NOT be re-emitted.
  const msg4: PromptMessage = {
    role: 'system',
    content: [{ type: 'text', text: 'Section G v1' }],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tool:gamma', state: 'active', order: 300, contentIndex: 0 }],
    },
  }

  const p1 = prepareSystemPrompt(undefined, [msg0, msg1])!
  const p2 = prepareSystemPrompt(undefined, [msg0, msg1, msg2])!
  assert.ok(p2.append.includes('Section A v3'))
  assert.ok(p2.append.includes('Section B v2'), 'updating only A must not overwrite B from earlier multi-section message')
  assert.ok(!p2.append.includes('Section A v1') && !p2.append.includes('Section A v2'))
  assert.ok(!p2.append.includes('Section B v1'))

  // Delta from Turn 2 -> Turn 3 contains ONLY tool:alpha v3 (not unchanged harness:core or tool:beta).
  const delta23 = buildSystemPromptUpdateBlock(p1.append, p2.append, computeSystemPromptBlockHashes(p1.append), {
    previousSectionHashes: p1.sectionHashes,
    next: p2,
  })
  assert.equal(delta23.type, 'text')
  assert.match(delta23.text, /replaces the earlier instructions from tool:alpha\.\nSection A v3/)
  assert.doesNotMatch(delta23.text, /Section B v2|Core host policy paragraph/)

  // Delta from Turn 3 -> Turn 4 propagates BOTH empty-text withdrawal and retirement notices,
  // even after restart when previousAppend is null and only persisted sectionHashes exist.
  const p3 = prepareSystemPrompt(undefined, [msg0, msg1, msg2, msg3])!
  assert.notEqual(p3.hash, p2.hash)
  assert.doesNotMatch(p3.append, /Section A v3|Section B v2/)
  const delta34 = buildSystemPromptUpdateBlock(null, p3.append, null, {
    previousSectionHashes: p2.sectionHashes,
    next: p3,
  })
  assert.equal(delta34.type, 'text')
  assert.match(delta34.text, /updates and withdrawals below supersede/)
  assert.match(delta34.text, /The earlier instructions from tool:beta no longer apply\./)
  assert.match(delta34.text, /The alpha tool is no longer available\. Its guidance no longer applies\./)
  assert.doesNotMatch(delta34.text, /Core host policy paragraph/)

  // Unchanged subsequent turn produces identical hash (no duplicate re-sending).
  const p3Repeat = prepareSystemPrompt(undefined, [msg0, msg1, msg2, msg3])!
  assert.equal(p3Repeat.hash, p3.hash)

  // Turn 5 adds tool:gamma without re-emitting already-delivered withdrawals.
  const p4 = prepareSystemPrompt(undefined, [msg0, msg1, msg2, msg3, msg4])!
  const delta45 = buildSystemPromptUpdateBlock(p3.append, p4.append, computeSystemPromptBlockHashes(p3.append), {
    previousSectionHashes: p3.sectionHashes,
    next: p4,
  })
  assert.equal(delta45.type, 'text')
  assert.match(delta45.text, /Section G v1/)
  assert.doesNotMatch(delta45.text, /tool:beta|alpha tool is no longer available/)

  // SessionIndex persists and sanitizes appliedSystemSectionHashes across reload.
  const dir = await mkdtemp(join(tmpdir(), 'agy-section-index-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const indexPath = join(dir, 'sessions.json')
  const index1 = new SessionIndex({ filePath: indexPath })
  index1.upsert({
    dshSessionKey: 's1',
    acpSessionId: 'acp-1',
    accountId: 'acc-1',
    cwd: dir,
    policyFingerprint: 'fp-1',
    appliedSystemHash: p2.hash,
    appliedSystemSectionHashes: { ...p2.sectionHashes },
    updatedAt: Date.now(),
  })
  const index2 = new SessionIndex({ filePath: indexPath })
  const reloaded = index2.get('s1')
  assert.deepEqual(reloaded?.appliedSystemSectionHashes, p2.sectionHashes)

  // Low #5: SessionIndex retains >64 and up to 256 appliedSystemSectionHashes so __agy_addendum__ is not truncated.
  const manySections: Record<string, string> = {}
  for (let i = 0; i < 120; i++) {
    manySections[`tool:section_${i}`] = `${i.toString(16).padStart(16, '0')}`
  }
  manySections['__agy_addendum__'] = 'abcdef0123456789'
  index1.upsert({
    dshSessionKey: 's-many',
    acpSessionId: 'acp-many',
    accountId: 'acc-1',
    cwd: dir,
    policyFingerprint: 'fp-many',
    appliedSystemHash: p2.hash,
    appliedSystemSectionHashes: manySections,
    updatedAt: Date.now(),
  })
  const reloadedMany = new SessionIndex({ filePath: indexPath }).get('s-many')
  assert.equal(Object.keys(reloadedMany?.appliedSystemSectionHashes ?? {}).length, 121)
  assert.equal(reloadedMany?.appliedSystemSectionHashes?.['__agy_addendum__'], 'abcdef0123456789')

  // Low #6: incremental section update omitting `order` preserves original order,
  // and custom replacement notice via `noticeIndex` is preserved in buildSystemPromptUpdateBlock.
  const customNoticeMsg: PromptMessage = {
    role: 'system',
    content: [
      { type: 'text', text: 'Custom replacement notice for tool:beta:' },
      { type: 'text', text: 'Section B v3' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'tool:beta', state: 'active', contentIndex: 1, noticeIndex: [0] },
      ],
    },
  }
  const pCustom = prepareSystemPrompt(undefined, [msg0, msg1, customNoticeMsg])!
  const betaSnap = pCustom.sections?.find(s => s.name === 'tool:beta')
  assert.equal(betaSnap?.order, 200, 'omitted order on incremental update must preserve prior order')
  assert.ok(
    pCustom.append.indexOf('Section A v2') < pCustom.append.indexOf('Section B v3'),
    'tool:beta must remain sorted after tool:alpha (order 100 < 200)',
  )
  const deltaCustom = buildSystemPromptUpdateBlock(p1.append, pCustom.append, computeSystemPromptBlockHashes(p1.append), {
    previousSectionHashes: p1.sectionHashes,
    next: pCustom,
  })
  assert.equal(deltaCustom.type, 'text')
  assert.match(deltaCustom.text, /Custom replacement notice for tool:beta:\nSection B v3/)
  assert.doesNotMatch(deltaCustom.text, /The following replaces the earlier instructions from tool:beta\./)
})
