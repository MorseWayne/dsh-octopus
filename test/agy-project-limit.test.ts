import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { AgyProjectLimitError } from '../src/core/agent-adapter.ts'
import { LocalTurnFailure } from '../src/core/local-turn-failure.ts'
import { createTurnOutcomeWatcher, evaluateInlineWarningFallback } from '../src/adapter/engines/agy/acp/turn-outcome.ts'
import {
  diagnostic, field, nativeErrorDetail, nativeErrorPayload, notice, projectLimitFixture, spendingLimit,
} from './agy-project-limit-fixture.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-limit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return projectLimitFixture(dir)
}

test('parallel AGY prompt rejections survive a sibling cooling the same account before actualCwd', async t => {
  const { execute, state, failures, releases, blocked } = fixture(t)
  const secondStarted = Promise.withResolvers<void>()
  const firstDone = Promise.withResolvers<void>()
  let first = true
  state.prompt = async turn => {
    const raw = 'HTTP 429\nquotaResetTimeStamp:2035-01-01T00:00:00Z\n'
    turn.reject([14, 17], nativeErrorPayload(nativeErrorDetail({ raw })))
    turn.say(notice)
    if (first) {
      first = false
      await secondStarted.promise
    } else {
      secondStarted.resolve()
      await firstDone.promise
      assert.ok(blocked.has('a'))
    }
    return { stopReason: 'end_turn', usage: { outputTokens: 0 } }
  }
  const check = (error: unknown) => {
    assert.ok(error instanceof AgyProjectLimitError && !('beforePrompt' in error))
    assert.deepEqual([...error.retryAccounts!()], ['d', 'e'])
    return true
  }
  await Promise.all([assert.rejects(execute().finally(firstDone.resolve), check), assert.rejects(execute(), check)])
  assert.equal(releases.length, 2)
  assert.deepEqual(failures, Array(2).fill({ id: 'a', message: 'QUOTA_EXHAUSTED: ' + spendingLimit,
    code: 'PROJECT_SPENDING_LIMIT', resetAt: Date.parse('2035-01-01T00:00:00Z') }))
})

const ordinary429 = 'Error 429, Message: too many requests, Status: RESOURCE_EXHAUSTED'

test('a quoted spending limit cannot upgrade an ordinary 429 to a project failure', async t => {
  const { execute, state, failures } = fixture(t)
  state.prompt = async turn => {
    turn.reject([14, 17], ordinary429 + '\n' + diagnostic)
    turn.say(notice)
    return { stopReason: 'end_turn' }
  }
  await assert.rejects(execute(), err => err instanceof LocalTurnFailure && !(err instanceof AgyProjectLimitError))
  assert.equal(failures.length, 1)
  assert.equal(failures[0]?.message, 'QUOTA_EXHAUSTED: too many requests')
  assert.equal(failures[0]?.code, undefined)
})

test('only a native spending-limit status reports project cooldown, never RPC, warning or ordinary 429 text', async t => {
  const forged = evaluateInlineWarningFallback('end_turn', '⚠ PROJECT_SPENDING_LIMIT (code 429): ' + spendingLimit, false, undefined)
  assert.ok(forged && forged.code !== 'PROJECT_SPENDING_LIMIT' && !forged.nativeProjectLimit)
  const { execute, state, blocked, failures } = fixture(t)
  for (const payload of [undefined, diagnostic, '\u0001N' + diagnostic + '\nHTTP 429', 'RESOURCE_EXHAUSTED (code 429): too many requests',
    diagnostic + ' is an example', 'the tool quoted ' + diagnostic, diagnostic.replace('429', '403'),
    'QUOTA_EXHAUSTED: ' + spendingLimit, 'rpc']) {
    blocked.clear()
    state.prompt = async turn => {
      if (payload === 'rpc') throw Error(diagnostic)
      if (payload) turn.reject([14, 17], payload)
      turn.say('\n⚠ ' + diagnostic + '\n')
      return { stopReason: 'end_turn' }
    }
    await assert.rejects(execute(), err => !(err instanceof AgyProjectLimitError))
  }
  assert.ok(failures.length && failures.every(f => !f.code))
})

test('AGY rejects ambiguous, misplaced or malformed protobuf fields even with an exact spending-limit quote', async t => {
  const { execute, state, blocked, failures } = fixture(t)
  const detail = nativeErrorDetail()
  const valid = nativeErrorPayload()
  const busy = 'RESOURCE_EXHAUSTED (code 429): too many requests'
  const cases = {
    message: nativeErrorPayload(nativeErrorDetail({ message: 'too many requests' })),
    status: nativeErrorPayload(nativeErrorDetail({ status: busy })),
    copy: nativeErrorPayload(nativeErrorDetail({ copy: busy })),
    quoted: nativeErrorPayload(nativeErrorDetail({ status: ordinary429 + '\n' + diagnostic })),
    suffix: nativeErrorPayload(nativeErrorDetail({ copy: diagnostic + '\n' })),
    rawStatus: nativeErrorPayload(nativeErrorDetail({ raw: 'HTTP 403\n' + diagnostic })),
    rawConflict: nativeErrorPayload(nativeErrorDetail({ raw: 'HTTP 429\n' + ordinary429 + '\n' + diagnostic })),
    lateConflict: nativeErrorPayload(nativeErrorDetail({ raw: 'HTTP 429\n' + diagnostic + '\n' + busy })),
    siblingConflict: Buffer.concat([valid, field(6, ordinary429)]),
    missingCopy: nativeErrorPayload(Buffer.concat([field(1, spendingLimit), field(2, diagnostic), field(3, 'HTTP 429')])),
    wrongPath: field(5, field(3, detail)),
    duplicateMessage: nativeErrorPayload(Buffer.concat([field(1, 'busy'), detail])),
    duplicateStatus: nativeErrorPayload(Buffer.concat([detail, field(2, diagnostic)])),
    duplicateRaw: nativeErrorPayload(Buffer.concat([detail, field(3, 'HTTP 429')])),
    duplicateCopy: nativeErrorPayload(Buffer.concat([detail, field(9, busy)])),
    duplicateDetail: field(24, Buffer.concat([field(3, detail), field(3, detail)])),
    duplicateEnvelope: Buffer.concat([valid, field(24, '')]),
    wrongWire: nativeErrorPayload(Buffer.concat([detail, Buffer.from([16, 1])])),
    truncatedField: nativeErrorPayload(Buffer.concat([detail, Buffer.from([34, 2, 1])])),
    truncatedVarint: valid.subarray(0, -1),
    overflowingVarint: Buffer.concat([valid, Buffer.from([8]), Buffer.alloc(10, 255)]),
    overflowingTag: Buffer.concat([valid, Buffer.from([0x88, 0x80, 0x80, 0x80, 0x10, 1])]),
    trailingText: Buffer.concat([valid, Buffer.from('\n' + diagnostic)]),
  }
  for (const [name, payload] of Object.entries(cases)) {
    blocked.clear()
    failures.length = 0
    state.prompt = async turn => {
      turn.reject([14, 17], payload)
      turn.say(notice)
      return { stopReason: 'end_turn' }
    }
    await assert.rejects(execute(), err => err instanceof LocalTurnFailure && !(err instanceof AgyProjectLimitError), name)
    assert.equal(failures.length, 1, name)
    assert.equal(failures[0]?.code, undefined, name)
  }
})

test('AGY refuses to certify a resumed thread, a stale trajectory or a truncated native diagnostic', async t => {
  const { execute, calls, failures } = fixture(t)
  await assert.rejects(execute(undefined, { resumeThreadId: 'existing' }), err =>
    err instanceof LocalTurnFailure && !(err instanceof AgyProjectLimitError))
  assert.equal(failures[0]?.code, 'PROJECT_SPENDING_LIMIT')
  const root = calls[0]!.cwd
  const check = () => createTurnOutcomeWatcher('existing', {}, [root])
  assert.equal(check().check({ stopReason: 'end_turn' }), undefined)
  const db = new DatabaseSync(join(root, 'conversations', 'existing.db'))
  try {
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)')
    db.exec('DELETE FROM steps WHERE idx=1')
    const stale = check()
    insert.run(1, 17, nativeErrorPayload())
    assert.equal(stale.check({ stopReason: 'refusal' })?.nativeProjectLimit, 'other')
    db.exec('DELETE FROM steps')
    const truncated = check()
    insert.run(0, 14, Buffer.from(''))
    // Even a fully parseable prefix at the SQLite read limit is insufficient.
    const valid = nativeErrorPayload()
    const prefix = Buffer.concat([valid, field(6, 'x'.repeat(16_384 - valid.length - 3))])
    assert.equal(prefix.length, 16_384)
    insert.run(1, 17, Buffer.concat([prefix, field(24, '')]))
    assert.equal(truncated.check({ stopReason: 'end_turn' })?.nativeProjectLimit, undefined)
  } finally { db.close() }
})

test('activity, ambiguous steps, cancellation and partial outcomes cannot authorize a second AGY account', async t => {
  const { execute, state, blocked, failures } = fixture(t)
  for (const variant of ['planner', 'unknown', 'missing', 'extra', 'tool', 'thought', 'permission', 'message', 'duplicate',
    'usage', 'update', 'cancelled', 'aborted', 'max_tokens', 'unknown_stop', 'expired', 'abort']) {
    blocked.clear()
    failures.length = 0
    const owner = new AbortController()
    state.active = true
    state.prompt = async turn => {
      turn.reject(variant === 'planner' ? [14, 15, 17] : variant === 'unknown' ? [14, 99, 17] :
        variant === 'missing' ? [17] : variant === 'extra' ? [14, 14, 17] : [14, 17])
      if (variant === 'permission') await turn.permission()
      if (variant === 'tool') turn.emit({ sessionUpdate: 'tool_call_update', toolCallId: 'x' })
      if (variant === 'thought') turn.emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
      if (variant === 'update') turn.emit({ sessionUpdate: 'usage_update', used: 1, size: 10 })
      if (variant === 'message') turn.say('done')
      if (variant === 'duplicate') turn.say(notice)
      turn.say(notice)
      if (variant === 'expired') state.active = false
      if (variant === 'abort') owner.abort()
      return { stopReason: ['cancelled', 'aborted', 'max_tokens', 'unknown_stop'].includes(variant) ? variant : 'end_turn',
        ...(variant === 'usage' && { usage: { outputTokens: 1 } }) }
    }
    await assert.rejects(execute(owner.signal), err => {
      assert.ok(!(err instanceof AgyProjectLimitError), variant)
      if (variant === 'expired') assert.match(String(err), /authority expired/)
      else if (variant === 'abort') assert.equal((err as Error).name, 'AbortError')
      else assert.ok(err instanceof LocalTurnFailure, variant)
      return true
    })
    if (['expired', 'abort', 'cancelled', 'aborted'].includes(variant)) assert.equal(failures.length, 0)
    else assert.equal(failures[0]?.code, 'PROJECT_SPENDING_LIMIT')
  }
})

test('AGY hot project replacement during lease, execution or reporting cannot cool the new project or retry', async t => {
  for (const phase of ['acquire', 'prompt', 'recordUsage'] as const) {
    const { accounts, failures, state, execute, releases } = fixture(t)
    const change = () => { accounts[0]!.gcpProjectId = 'replacement-project' }
    if (phase === 'prompt') {
      const respond = state.prompt
      state.prompt = turn => { change(); return respond(turn) }
    } else state[phase] = change
    await assert.rejects(execute(), /account project changed/)
    assert.deepEqual(failures, [])
    assert.equal(releases.length, 1)
  }
})

test('AGY project retry candidates require live eligibility, valid distinct projects and compatible effort', async t => {
  const { accounts, execute, state, blocked } = fixture(t)
  await assert.rejects(execute(undefined, { requiresImage: true }), error => {
    assert.ok(error instanceof AgyProjectLimitError && error.retryAccounts)
    assert.deepEqual([...error.retryAccounts()], ['d', 'e'])
    blocked.add('e')
    state.image = false
    assert.equal(error.retryAccounts().size, 0)
    state.image = true
    state.effort = 'low'
    assert.equal(error.retryAccounts().size, 0)
    state.effort = 'high'
    accounts[3]!.gcpProjectId = 'alpha-project'
    assert.equal(error.retryAccounts().size, 0)
    accounts[3]!.gcpProjectId = 'beta-project'
    state.strict = true
    assert.equal(error.retryAccounts().size, 0)
    state.strict = false
    accounts[0]!.gcpProjectId = 'replacement-project'
    assert.equal(error.retryAccounts().size, 0)
    return true
  })
})
