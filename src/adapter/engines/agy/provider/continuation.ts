import { isDeepStrictEqual } from 'node:util'
import type { Session, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { PROVIDER_ID } from '../../../../core/agy-types.ts'
import { decodeMirrorCallId, encodeMirrorCallId, type AcpRunRecording, type MidTurnMessage } from './run-store.ts'
import { projectToolReceipt, type HostToolReceipt } from './tool-receipt.ts'

// Older DSH represented tool results as blocks in a user message. The current host uses
// a separate tool-role message with a top-level call ID and stable message identities.
interface ContinuationBlock {
  readonly type: string
  readonly toolCallId?: unknown
  readonly text?: string
  readonly content?: unknown
  readonly isError?: unknown
}

export interface ContinuationMessage {
  readonly role: string
  readonly id?: string
  readonly source?: { readonly kind?: string; readonly form?: string }
  readonly toolCallId?: unknown
  readonly isError?: unknown
  readonly content: readonly ContinuationBlock[]
}

const STEP_SNAPSHOTS = new Set(['time-context', 'runtime-context', 'ptc-mode'])

function isStepSnapshot(message: ContinuationMessage): boolean {
  return message.source?.form === 'snapshot' || STEP_SNAPSHOTS.has(message.source?.kind ?? '')
}

export function continuationSource(message: ContinuationMessage | undefined): string {
  const kind = message?.source?.kind
  return kind && /^[a-z0-9_-]{1,80}$/i.test(kind) ? kind : 'unknown'
}

/** A delayed ACP receipt alone cannot start another prompt after its recording was retired. */
export function endsWithAcpReceipt(messages: readonly ContinuationMessage[]): boolean {
  const last = messages.findLast(message => message.role !== 'developer' && message.role !== 'system' && !isStepSnapshot(message))
  if (!last) return false
  const isAcpId = (id: unknown) => typeof id === 'string' && decodeMirrorCallId(id) !== null
  if (last.role === 'tool') return isAcpId(last.toolCallId)
  return last.role === 'user' && last.content.length > 0 &&
    last.content.every(block => block.type === 'tool-result' && isAcpId(block.toolCallId))
}

export interface RecoveredShellResult {
  turn: number
  callId: string
  name: 'bash' | 'pwsh'
  command: string
  output: string
}

/** A replacement adapter can lose its in-memory recording while DSH is still
 * running a shell command. Only the immediately following live step can claim
 * a single completed command. Never trust an ACP-shaped ID from history alone. */
export function createShellReceiptRecovery() {
  const steps = new WeakMap<AbortSignal, { session: Session; turn: number; step: number }>()
  const claimed = new WeakSet<AbortSignal>()
  return {
    observe({ agent, signal, turn, step }: { agent: { session: Session }; signal: AbortSignal; turn: number; step: number }) {
      if (step > 1 && signal && !signal.aborted) steps.set(signal, { session: agent.session, turn, step })
    },
    async claim(options: GenerateOptions<string>): Promise<RecoveredShellResult | undefined> {
      const { signal, messages } = options
      if (!signal || signal.aborted || claimed.has(signal) || options.provider !== PROVIDER_ID || options.purpose) return
      const pending = steps.get(signal)
      if (!pending || pending.session.id !== options.sessionId) return
      const { session, turn, step } = pending
      const last = messages.findLast(m => m.role !== 'system' && m.role !== 'developer' && !isStepSnapshot(m))
      if (last?.role !== 'tool' || last.isError || !last.id || typeof last.toolCallId !== 'string') return
      const parsed = decodeMirrorCallId(last.toolCallId)
      if (!parsed || !/^[a-f0-9]{8}-[a-f0-9]{3}$/.test(parsed.runId) ||
          last.toolCallId !== encodeMirrorCallId(parsed.runId, parsed.itemIndex)) return
      const end = session.seq
      const start = Math.max(session.firstLiveSeq, end - 64)
      if (!Number.isSafeInteger(start) || start >= end) return
      const events = await session.readEvents(start as SessionLogOffset)
      if (session.seq !== end || signal.aborted || steps.get(signal) !== pending || claimed.has(signal)) return
      const from = events.findLastIndex(e => e.type === 'step/start' && e.data.turn === turn && e.data.step === step - 1)
      if (from < 0) return
      const span = events.slice(from + 1)
      // Effort-only changes are harmless. A new turn, a policy change, a
      // second tool, an interrupted step or any other boundary breaks proof.
      const chain = span.filter(e => !['request/header', 'request/context', 'session/title', 'system/message',
        'developer/message', 'user/message', 'session/title-llm-request'].includes(e.type) &&
        !(e.type === 'model/selection' && e.data.provider === PROVIDER_ID && e.data.model === options.model))
      const [assistant, call, result, done, next] = chain
      if (chain.length !== 5 || assistant?.type !== 'assistant/message' || call?.type !== 'tool/call' ||
          result?.type !== 'tool/result' || done?.type !== 'step/end' || next?.type !== 'step/start' ||
          next.data.turn !== turn || next.data.step !== step ||
          [assistant, call, result, done].some(e => e.data.turn !== turn || e.data.step !== step - 1)) return
      const reply = assistant.data.message
      const calls = reply.content.filter(b => b.type === 'tool-call')
      const { name, callId, arguments: args } = call.data
      const receipt = result.data.message
      const previous = messages.findLast(m => m.role === 'assistant')
      const meta = result.data.meta
      if (meta && typeof meta === 'object' && !Array.isArray(meta) &&
          (meta.stopped === true || meta.signal !== undefined || (meta.exitCode !== undefined && meta.exitCode !== 0))) return
      if (assistant.data.interrupted || reply.source.kind !== 'model' || reply.source.provider !== PROVIDER_ID ||
          reply.source.model !== options.model || calls.length !== 1 || calls[0]?.id !== callId ||
          calls[0].name !== name || calls[0].arguments !== args || (name !== 'bash' && name !== 'pwsh') ||
          receipt.toolCallId !== callId || receipt.source.kind !== 'tool' || receipt.source.callId !== callId ||
          result.data.error || !isDeepStrictEqual(receipt, last) || !previous || previous.id !== reply.id ||
          !isDeepStrictEqual(previous.content.filter(b => b.type === 'tool-call'), calls)) return
      if (last.content.length !== 1 || last.content[0]?.type !== 'text') return
      let command: unknown
      try { command = JSON.parse(args)?.command } catch { return }
      if (typeof command !== 'string' || !command.trim()) return
      claimed.add(signal)
      return { turn, callId, name, command, output: last.content[0].text }
    },
  }
}

interface ToolReceipt {
  readonly itemIndex: number
  readonly result: HostToolReceipt
}

interface Continuation {
  readonly toolResults: ToolReceipt[]
  readonly midTurnMessages: MidTurnMessage[]
}

/** Both routing and result delivery use this one scan, bound to the outstanding host step. */
export function detectContinuation(
  messages: readonly ContinuationMessage[],
  rec: AcpRunRecording | undefined,
  hasHostTurn = false,
): Continuation | null {
  if (!rec || rec.isReleased || rec.isCancelled) return null

  const toolResults: ToolReceipt[] = []
  const seenToolResults = new Set<number>()
  let firstResult = messages.length
  const collectResult = (id: unknown, content: unknown, isError: unknown, index: number): boolean => {
    const parsed = typeof id === 'string' ? decodeMirrorCallId(id) : null
    if (!parsed || parsed.runId !== rec.id || !rec.expectsToolResult(parsed.itemIndex)) return false
    firstResult = index
    if (!seenToolResults.has(parsed.itemIndex)) {
      seenToolResults.add(parsed.itemIndex)
      toolResults.push({ itemIndex: parsed.itemIndex, result: projectToolReceipt(content, isError) })
    }
    return true
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'developer' || message.role === 'system') continue
    if (message.role === 'tool') {
      if (!collectResult(message.toolCallId, message.content, message.isError, i)) break
    } else if (message.role === 'user') {
      for (let j = message.content.length - 1; j >= 0; j--) {
        const block = message.content[j]!
        if (block.type === 'tool-result') collectResult(block.toolCallId, block.content, block.isError, i)
      }
    } else {
      break
    }
  }
  if (toolResults.length === 0) return null

  const midTurnMessages: MidTurnMessage[] = []
  const batch = Math.max(...seenToolResults)
  for (let i = firstResult; i < messages.length; i++) {
    const message = messages[i]!
    if (message.role !== 'user' || isStepSnapshot(message)) continue
    const text = message.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n')
    if (!text.trim()) continue
    // Without host events, a settled prompt plus a trailing conversational message cannot
    // prove it is the same turn. A bare outstanding receipt can still drain buffered output.
    if (rec.isSettled && !hasHostTurn) return null
    midTurnMessages.push({
      key: message.id ? `id:${message.id}` : `step:${batch}:${midTurnMessages.length}`,
      source: continuationSource(message),
      text,
    })
  }
  return { toolResults: toolResults.reverse(), midTurnMessages }
}
