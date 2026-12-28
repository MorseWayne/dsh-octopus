import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AcpAdapter } from '../src/adapter/engines/agy/provider/adapter.ts'
import { AcpRunStore } from '../src/adapter/engines/agy/provider/run-store.ts'
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts'
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts'
import { resolveConfig } from '../src/core/agy-config.ts'
import { resolveEffectiveMcpToolPolicy } from '../src/core/agy-mcp-tool-policy.ts'
import { PROVIDER_ID } from '../src/core/agy-types.ts'

const peer = fileURLToPath(new URL('./fixtures/octopus-agy-peer.mjs', import.meta.url))

function fixture(t: TestContext, { ignoreEffort = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-union-'))
  const log = join(root, 'prompts')
  writeFileSync(log, '')
  const accounts = new MultiAccountPool({ accounts: ['acct-b', 'acct-a'].map(id => {
    const homeDir = join(root, id)
    const store = join(homeDir, '.gemini', 'antigravity-cli')
    mkdirSync(store, { recursive: true, mode: 0o700 })
    writeFileSync(join(store, 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline' } }), { mode: 0o600 })
    return { id, homeDir, env: {
      SSH_CONNECTION: 'offline', OCTOPUS_MOCK_PROMPT_LOG: log,
      OCTOPUS_MOCK_EFFORTS: id === 'acct-b' ? 'high,low' : 'high,medium',
      OCTOPUS_MOCK_IGNORE_EFFORT: ignoreEffort ? '1' : '0',
    } }
  }) })
  accounts.setPreferredAccount('acct-a')
  const cfg = resolveConfig({ enabled: true, workspaceRoot: root, geoFenceMode: 'off', mcpBridge: false })
  const getConfig = () => cfg
  const pool = new AcpSessionPool({
    accountProvider: accounts, getConfig, resolveBin: () => peer, inheritHostConfig: () => false,
    readPolicy: sessionId => ({ sessionId, workspaceRoot: root, mode: 'read-only', approval: 'never', preset: 'custom' }),
    prepareArgv: async argv => argv,
  })
  const runs = new AcpRunStore()
  t.after(() => { runs.closeOwnerTurn('main'); pool.dispose(); rmSync(root, { recursive: true, force: true }) })
  const adapter = new AcpAdapter({
    pool, getConfig, runs, getMcpPolicy: () => resolveEffectiveMcpToolPolicy(),
    prepareMcpDeclarations: () => assert.fail('unexpected coordinator call'),
  })
  const menu = async () => (await adapter.listModels(PROVIDER_ID)).map(m => m.id)
  const efforts = async (model: string) => {
    const resolved = await adapter.resolveModel(PROVIDER_ID, model)
    const prepared = await adapter.prepareCall(PROVIDER_ID, model)
    return {
      resolved: resolved.reasoning?.efforts.map(e => e.id),
      prepared: prepared.model.reasoning?.efforts.map(e => e.id),
    }
  }
  const chat = async (model: string, effort: string) => {
    const call = await adapter.prepareCall(PROVIDER_ID, model)
    const chunks = await Array.fromAsync(call.stream({
      provider: PROVIDER_ID, model, reasoningEffort: ReasoningEffortId(effort), sessionId: SessionId('main'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Report selection' }] }],
    }))
    assert.ok(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop'), JSON.stringify(chunks))
  }
  return { accounts, pool, menu, efforts, chat, adapter, prompts: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

test('AGY main menu and call preparation expose the union despite a preferred account', async t => {
  const { menu, efforts, prompts } = fixture(t)
  const models = (await menu()).filter(id => id === 'gemini-pro' || id === 'gpt-exclusive').sort()
  assert.deepEqual({ models, ...await efforts('gemini-pro') }, {
    models: ['gemini-pro', 'gpt-exclusive'],
    resolved: ['low', 'medium', 'high'], prepared: ['low', 'medium', 'high'],
  })
  assert.deepEqual(prompts(), [])
})

test('AGY main turns prefer a capable account and switch for an exclusive effort or model', async t => {
  const { menu, chat, prompts } = fixture(t)
  await menu()
  await chat('gemini-pro', 'high')
  await chat('gemini-pro', 'low')
  await chat('gpt-exclusive', 'high')
  assert.deepEqual(prompts(), ['acct-a/gemini-pro/high', 'acct-b/gemini-pro/low', 'acct-b/gpt-exclusive/high'])
})

test('AGY cooldown drops only the affected contribution and recovers without changing preference', async t => {
  const { accounts, menu, efforts, chat, prompts } = fixture(t)
  await menu()
  accounts.reportFailure('acct-a', 'gemini-pro', new Error('429 RESOURCE_EXHAUSTED'))
  assert.deepEqual((await efforts('gemini-pro')).prepared, ['low', 'high'])
  await chat('gemini-pro', 'high')
  accounts.clearCooldown('acct-a')
  assert.deepEqual((await efforts('gemini-pro')).prepared, ['low', 'medium', 'high'])
  await chat('gemini-pro', 'high')
  assert.deepEqual(prompts(), ['acct-b/gemini-pro/high', 'acct-a/gemini-pro/high'])
})

test('AGY rechecks a strict binding changed after selection and before submission', async t => {
  const { accounts, pool, chat, prompts } = fixture(t)
  const sync = pool.syncSessionOptions.bind(pool)
  t.mock.method(pool, 'syncSessionOptions', async (...args: Parameters<typeof sync>) => {
    await sync(...args)
    accounts.setModelRouting({ models: { 'gemini-pro': { accountId: 'acct-b', fallback: 'strict' } } })
  })
  await assert.rejects(chat('gemini-pro', 'high'), /not eligible/)
  assert.deepEqual(prompts(), [])
})

test('AGY main rejects an unavailable effort or model before sending a prompt', async t => {
  const { chat, prompts } = fixture(t)
  await assert.rejects(chat('gemini-pro', 'max'), /max/)
  await assert.rejects(chat('gpt-missing', 'high'), /gpt-missing/)
  assert.deepEqual(prompts(), [])
})

test('AGY main never sends a prompt when the peer silently ignores explicit low effort', async t => {
  const { accounts, efforts, chat, prompts } = fixture(t, { ignoreEffort: true })
  accounts.setPreferredAccount('acct-b')
  assert.ok((await efforts('gemini-pro')).prepared?.includes(ReasoningEffortId('low')))
  try {
    await assert.rejects(chat('gemini-pro', 'low'), /low|effort|档位/i)
  } finally {
    assert.deepEqual(prompts(), [])
  }
})

test('AGY rejects a missing effort echo on a reused conversation too', async t => {
  const { accounts, chat, prompts } = fixture(t, { ignoreEffort: true })
  accounts.setModelRouting({ models: { 'gemini-pro': { accountId: 'acct-b', fallback: 'strict' } } })
  await chat('gemini-pro', 'high')
  await assert.rejects(chat('gemini-pro', 'low'), /low|effort/i)
  assert.deepEqual(prompts(), ['acct-b/gemini-pro/high'])
})

test('AGY strict binding limits advertised efforts and forbids fallback to a capable account', async t => {
  const { accounts, menu, efforts, chat, prompts } = fixture(t)
  accounts.setPreferredAccount('acct-b')
  const strict = { accountId: 'acct-a', fallback: 'strict' } as const
  accounts.setModelRouting({ models: { 'gemini-pro': strict, 'gpt-exclusive': strict } })
  assert.ok(!(await menu()).includes('gpt-exclusive'))
  assert.deepEqual(await efforts('gemini-pro'), { resolved: ['medium', 'high'], prepared: ['medium', 'high'] })
  await chat('gemini-pro', 'high')
  await assert.rejects(chat('gemini-pro', 'low'), /严格|low/)
  await assert.rejects(chat('gpt-exclusive', 'high'), /gpt-exclusive/)
  assert.deepEqual(prompts(), ['acct-a/gemini-pro/high'])
})

test('AGY compaction forwards the host effort without choosing another model or inferring an effort', async t => {
  const { adapter, pool } = fixture(t)
  const received: { model?: string; effort?: string; purpose?: string }[] = []
  t.mock.method(pool, 'runAuxiliaryPrompt', async input => {
    received.push(input)
    return { stopReason: 'end_turn' }
  })
  for (const effort of [ReasoningEffortId('high'), undefined]) {
    await Array.fromAsync(adapter.stream({
      provider: PROVIDER_ID, model: 'gemini-pro', purpose: 'compaction',
      ...(effort && { reasoningEffort: effort }), sessionId: SessionId('main'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize' }] }],
    }))
  }
  assert.deepEqual(received.map(({purpose,model,effort}) => [purpose,model,effort]), [
    ['compaction','gemini-pro','high'], ['compaction','gemini-pro',undefined],
  ])
})

test('installed DSH compaction only inherits supported effort from an identical route', {
  skip: !process.env.DSH_TEST_CLI_PACKAGE && 'Set DSH_TEST_CLI_PACKAGE to the installed CLI package.json',
}, async () => {
  // The summarizer is shipped as source, not a runtime subpath. Compile the
  // installed implementation for this contract test without linking it in production.
  const { createRequire } = await import('node:module')
  const { build } = await import('esbuild')
  const host = createRequire(process.env.DSH_TEST_CLI_PACKAGE!)
  const entry = host.resolve('@deepseek-ai/dsh-compaction-basic/src/summarizer.ts')
  const compiled = await build({ entryPoints: [entry], format: 'cjs', platform: 'node',
    packages: 'external', bundle: true, write: false })
  const mod = { exports: {} as any }
  new Function('module', 'require', compiled.outputFiles[0]!.text)(mod, createRequire(entry))
  const observed: unknown[] = []
  const target = { provider: PROVIDER_ID, model: 'gemini-pro' }
  const ctx = { llm: {
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }] } }),
    async *stream(options: { purpose: string; reasoningEffort?: string }) {
      assert.equal(options.purpose, 'compaction')
      observed.push(options.reasoningEffort)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'summary' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'summary' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  } }
  for (const override of [{}, { provider: 'other' }, { model: 'other' }, { reasoningEffort: 'unsupported' }]) {
    const config = { ...target, reasoningEffort: 'high', ...override }
    const session = { id: 'test', requestHeader: () => ({ config }), toolHistory: () => [] }
    await mod.exports.summarizeWithLlm(ctx, { summarizationProvider: '', summarizationModel: '', maxTokens: 1024,
      minSummaryTokens: 128 }, { messages: [], inputTokens: 0 }, { session }, target)
  }
  assert.deepEqual(observed, ['high', undefined, undefined, undefined])
})
