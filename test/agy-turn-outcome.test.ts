import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { SessionUpdatePayload } from '../src/adapter/acp/protocol.ts'
import { createTurnOutcomeWatcher, evaluateInlineWarningFallback } from '../src/adapter/engines/agy/acp/turn-outcome.ts'

const credits = '\n⚠ Your AI credits balance is too low to continue.\n'
const limit = '\n⚠ 5-hour third-party usage limit reached.\n'
const chunk = (text: string, messageId?: string, sessionUpdate = 'agent_message_chunk') =>
  ({ sessionUpdate, messageId, content: { type: 'text', text } })

function check(updates: SessionUpdatePayload[], stopReason = 'end_turn', usage = {}) {
  const watcher = createTurnOutcomeWatcher('fixture', {}, [])
  for (const update of updates) watcher.observe(update)
  return watcher.check({ stopReason, usage })
}

test('a complete AGY quota frame is a failed turn, including on a fresh message step', () => {
  for (const text of [credits, limit, '\n⚠ Weekly third-party usage limit reached.\n',
    "\n⚠ Your organization's prepaid balance is insufficient. Contact your administrator to add funds.\n",
    '\n⚠ You have exhausted your quota on this model.\n']) {
    for (const id of [undefined, 'step-3']) {
      const result = check([chunk(text, id)])
      assert.equal(result?.kind, 'quota')
      assert.equal(result.code, 'QUOTA_EXHAUSTED')
      assert.equal(result.retryable, false)
      assert.equal(result.resetAt, undefined)
    }
  }
  for (const [duration, ms] of [['4d22h52m39s', (118 * 3600 + 52 * 60 + 39) * 1000], ['4 hours, 5 minutes', 14_700_000]] as const) {
    const text = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ' + duration + '.\n'
    const failure = check([chunk('Thinking', 'a', 'agent_thought_chunk'), chunk('Checking', 'a'), chunk(text, 'b')],
      'stop', { outputTokens: 1, thoughtTokens: 1 })
    assert.equal(failure?.kind, 'quota')
    assert.ok(failure.resetAt)
    assert.equal(evaluateInlineWarningFallback('end_turn', text, false, undefined, 123)?.resetAt, 123 + ms)
  }
})

test('quoted, partial, reused, nonterminal and model-generated AGY warnings stay text', () => {
  const hit = chunk(credits, 'b')
  for (const updates of [
    [chunk(credits.trim())], [chunk(limit.trim(), 'a')], [chunk(credits.slice(1))],
    [chunk('Here is the message' + limit)], [chunk(credits + 'Try another account.')],
    [chunk(credits.replace('.\n', '. This is an example.\n'))], [chunk(limit.replace('reached.', 'reached 80%.'))],
    [chunk(credits.slice(0, 12)), chunk(credits.slice(12))], [chunk(credits, 'b', 'agent_thought_chunk')],
    [chunk('quoted', 'b'), hit], [chunk('quoted', 'b', 'agent_thought_chunk'), hit],
    [chunk('quoted', 'b'), chunk('other', 'c'), hit], [hit, chunk('\n', 'b')], [hit, hit],
    [chunk('quoted'), chunk(credits)], [chunk('quoted'), hit], [hit, chunk('after', 'c')],
    [{ sessionUpdate: 'tool_call', toolCallId: 'tool' }, chunk(credits)],
    [chunk(credits, ' ')],
  ]) assert.equal(check(updates), undefined, JSON.stringify(updates))
  for (const usage of [{ outputTokens: 1 }, { thoughtTokens: 1 }]) assert.equal(check([hit], 'end_turn', usage), undefined)
  for (const reason of ['cancelled', 'aborted', 'max_tokens', 'unknown']) assert.equal(check([hit], reason), undefined)
  assert.equal(check([hit], 'refusal')?.code, 'REFUSAL')
  assert.equal(check([chunk('⚠ RESOURCE_EXHAUSTED (code 429): busy')])?.kind, 'quota')
})

test('new trajectory evidence takes precedence over inline quota notices', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-outcome-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'conversations'))
  const db = new DatabaseSync(join(dir, 'conversations', 'fixture.db'))
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)')
    const insert = db.prepare('INSERT INTO steps(step_type, step_payload) VALUES(?, ?)')
    for (const [type, expected] of [[15, undefined], [17, 'tos']] as const) {
      const watcher = createTurnOutcomeWatcher('fixture', {}, [dir])
      watcher.observe(chunk(credits, 'step-1'))
      insert.run(type, Buffer.from('TOS_VIOLATION'))
      assert.equal(watcher.check({ stopReason: 'end_turn' })?.kind, expected)
    }
    assert.equal(check([chunk(credits)])?.kind, 'quota')
  } finally {
    db.close()
  }
})

test('provider error frames stay distinct from quota and from model quotes', () => {
  const notice = '\n⚠ There was a network issue connecting to the server, please try again.\n'
  assert.equal(check([chunk(notice, 'err')])?.kind, 'provider_error')
  assert.equal(check([chunk('Example', 'err', 'agent_thought_chunk'), chunk(notice, 'err')]), undefined)
  assert.equal(check([chunk('\n⚠ agent executor error: Error 429, Message: busy, Status: RESOURCE_EXHAUSTED\n', 'err')])?.kind, 'quota')
  assert.equal(check([chunk('\n⚠ agent executor error: disk quota exceeded\n', 'err')])?.kind, 'provider_error')
})
