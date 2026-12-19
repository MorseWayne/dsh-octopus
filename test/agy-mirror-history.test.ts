import assert from 'node:assert/strict'
import test from 'node:test'
import { PROVIDER_ID } from '../src/core/agy-types.ts'
import { presentMirrorCall } from '../src/adapter/engines/agy/provider/mirror-tool.ts'
import { pruneAgyReadHistory, readAgyReadHistory } from '../src/adapter/engines/agy/provider/read-history-prune.ts'
import { deriveAgyMirrorRowModel } from '../src/ui/store/agy/mirror-tool-model.ts'

const run = '1234abcd-abc'
const current = 'octopus_agy_tool', legacy = 'agy_acp_tool'

test('both mirror views use the underlying tool and preserve literal paths and outputs', () => {
  for (const name of [current, legacy]) {
    assert.equal(presentMirrorCall({ run, step: 0, tool: name }).title, 'Octopus embedded AGY')
    const row = deriveAgyMirrorRowModel({
      kind: 'tool-result', callId: 'fixture', call: { name, argsRaw: JSON.stringify({ tool: name, title: name }) },
      meta: { tool: 'read_file', input: { AbsolutePath: '/src/agy_acp_tool.ts' }, output: 'agyacp: original' },
    }, { locale: 'en' })
    assert.equal(row.title, 'Read')
    assert.equal(row.summary, '/src/agy_acp_tool.ts')
    assert.equal(row.read?.lines[0]?.text, 'agyacp: original')
  }
})

test('mixed AGY history prunes and recovers only matching mirror declarations and receipts', async () => {
  type Entry = { seq: number; type: string; data: Record<string, unknown>; surfaceOp?: string; sourceEventSeqs?: number[] }
  const events: Entry[] = []
  const large = 'recorded text '.repeat(200)
  function read(name: string, prefix: string, step: number, payloadStep = step) {
    const callId = prefix + run + ':' + step
    const args = JSON.stringify({ run, step: payloadStep, tool: 'read_file' })
    const message = { role: 'assistant', source: { kind: 'model', provider: PROVIDER_ID },
      content: [{ type: 'tool-call', id: callId, name, arguments: args }] }
    const invocation = { turn: 1, step, name, callId, arguments: args }
    const result = { turn: 1, step, meta: { tool: 'read_file', isError: false },
      message: { id: 'msg-' + step, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
        content: [{ type: 'text', text: large + step }] } }
    const seq = events.length
    events.push({ seq, type: 'assistant/message', data: { turn: 1, step, message }, surfaceOp: 'append' },
      { seq: seq + 1, type: 'tool/call', data: invocation },
      { seq: seq + 2, type: 'tool/result', data: result, surfaceOp: 'append', sourceEventSeqs: [seq + 1] })
    return seq + 2
  }
  const wrongName = read(current, 'agyacp:', 0)
  const wrongStep = read(legacy, 'agyacp:', 1, 99)
  const old = read(legacy, 'agyacp:', 2)
  const fresh = read(current, 'octopus:agy:', 3)
  for (let i = 4; i < 24; i++) read(current, 'octopus:agy:', i)
  const session = {
    get seq() { return events.length },
    inheritedEventCount: 0, currentBatchPublication: undefined, surface: { nodes: [], contentGeneration: 0 },
    readEvents: async (start: number, end: number) => events.slice(start, end),
    deriveEventMessage: (event: Entry) => event.data.message,
    append: (inputs: [string, Entry['data'], object?][]) => inputs.map(([type, data, options]) => {
      const entry = { seq: events.length, type, data, ...options }
      events.push(entry)
      return entry
    }),
  }
  assert.equal(await pruneAgyReadHistory(session, { estimateMessage: () => 700 }), 2)
  const cold = { ...session }
  assert.equal(await readAgyReadHistory(cold, old), large + 2)
  assert.equal(await readAgyReadHistory(cold, fresh), large + 3)
  assert.equal(await readAgyReadHistory(cold, wrongName), undefined)
  assert.equal(await readAgyReadHistory(cold, wrongStep), undefined)
})
