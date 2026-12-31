import { lstatSync, realpathSync, type Stats } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isAgyProviderFailureNotice } from '../../../../core/agy-provider-notice.ts'
import { isGeoUnsupportedError } from '../../../../core/agy-geo.ts'
import {
  accountVerificationErrorCode,
  classifyAccountVerificationError,
  formatAccountVerificationReason,
} from '../../../../core/agy-account-verification.ts'
import { sanitizeDiagnosticText } from '../../../../core/agy-sanitize.ts'
import type { AcpRpcError } from '../../../acp/client.ts'
import type { AcpUsage, SessionPromptResult, SessionUpdatePayload } from '../../../acp/protocol.ts'
import { antigravityAppDataDirs } from './transcript-usage.ts'

// CORTEX_STEP_TYPE_ERROR_MESSAGE in Antigravity's native trajectory SQLite log.
const ERROR_STEP_TYPE = 17
const USER_INPUT_STEP_TYPE = 14
const PROJECT_LIMIT_MESSAGE = 'Your project has reached its spending limit. Contact your administrator to increase the limit.'
const PROJECT_LIMIT_STATUS = 'RESOURCE_EXHAUSTED (code 429): ' + PROJECT_LIMIT_MESSAGE
const EXECUTOR_PREFIX = /^(?:⚠ )?(?:agent executor error: )?(?:generating and executing: )?/

/** Only defer this single diagnostic for native verification. Text never authorizes a retry. */
export function isProjectLimitNotice(text: string): boolean {
  if (text.length > 1024) return false
  const notice = text.trim().replace(EXECUTOR_PREFIX, '')
  return notice === PROJECT_LIMIT_MESSAGE || notice === PROJECT_LIMIT_STATUS || notice === 'QUOTA_EXHAUSTED: ' + PROJECT_LIMIT_MESSAGE
}

// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model replied at least once within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15
const MAX_ERROR_PAYLOAD_BYTES = 16_384
const NATIVE_SESSION_ID_RE = /^[\w-]+$/

const API_ERROR_RE =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s
// Canonical gRPC status codes matched first so a preceding protobuf length varint byte
// (e.g. 0x4e === 'N' before a 78-byte "RESOURCE_EXHAUSTED (code 429): ..." string) is never captured.
const GRPC_STATUS_NAMES = [
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
].join('|')
const STATUS_ERROR_RE = new RegExp(`(${GRPC_STATUS_NAMES}) \\(code (\\d{3})\\): ([^\\u0000-\\u001f\\u007f]+)`, 'u')
const FALLBACK_STATUS_ERROR_RE = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): ([^\u0000-\u001f\u007f]+)/u
// Aligned with Orca's antigravity-executor-error patterns for HTTP/HTML upstream errors that lack gRPC status lines.
const REQUEST_FAILED_RE =
  /\brequest failed (?:\(code ([45]\d{2})\)|with status ([45]\d{2})): ([^\u0000-\u001f\u007f]+)|\brequest failed with empty body \(code ([45]\d{2})\)/i
const HTTP_STATUS_NAMES: Readonly<Record<string, string>> = {
  '400': 'INVALID_ARGUMENT',
  '401': 'UNAUTHENTICATED',
  '403': 'PERMISSION_DENIED',
  '404': 'NOT_FOUND',
  '408': 'DEADLINE_EXCEEDED',
  '429': 'RESOURCE_EXHAUSTED',
  '500': 'INTERNAL',
  '502': 'UNAVAILABLE',
  '503': 'UNAVAILABLE',
  '504': 'DEADLINE_EXCEEDED',
}
const INLINE_WARNING_RE =
  /^⚠\s+((?:[A-Z_]+ \(code \d{3}\):|Error \d{3}, Message:|(?:agent executor error:\s*)?(?:generating and executing:\s*)?request failed (?:with (?:status [45]\d{2}:|empty body \(code [45]\d{2}\))|\(code [45]\d{2}\):))[\s\S]*)$/
const QUOTA_EXHAUSTED_RE = /\breason:QUOTA_EXHAUSTED\b/i
const INVALID_THINKING_SIGNATURE_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/
const HARD_TOS_VIOLATION_RE = /\b(?:tos[_ -]?violation|account_restricted|abuse_detected)\b/i
const VALIDATION_REQUIRED_RE = /\bvalidation_required\b/i
const RESET_TIMESTAMP_RE = /\bquotaResetTimeStamp:([^\s\]]+)/
const RESET_DELAY_RE = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=$|[\s\]])/
const RETRY_DELAY_RE = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=$|[\s\]])/
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g

const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
}

export type TurnOutcomeFailureKind =
  | 'quota'
  | 'thinking_signature_corrupt'
  | 'geo'
  | 'tos'
  | 'account_verification'
  | 'provider_error'

export interface TurnOutcomeFailure {
  readonly kind: TurnOutcomeFailureKind
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly sessionBroken: boolean
  readonly resetAt?: number | undefined
  readonly transientNotFound?: boolean
  /** Set only by the native watcher, never by the inline fallback classifier. */
  readonly nativeProjectLimit?: 'initial' | 'other'
}

interface ObservedLastStep {
  readonly type: number
  readonly payload: Uint8Array | null
  readonly reachedModel: boolean
  readonly initialRejection?: boolean
  readonly completePayload?: boolean
}

export interface ManagedPathResult {
  readonly path: string
  readonly info: Stats
}

/**
 * Verifies every segment below canonical `rootDir` exists with expected type and is NOT a symlink.
 * Prevents following a symlink into another session's SQLite DB or an arbitrary host file.
 */
export function resolveManagedProfilePath(
  rootDir: string,
  segments: readonly string[],
  kind: 'file' | 'directory',
  onMissingFile?: (file: string) => void,
): ManagedPathResult | undefined {
  let root: string
  try {
    root = realpathSync(rootDir)
    if (root !== path.resolve(rootDir)) return undefined
  } catch {
    return undefined
  }
  let current = root
  let info: Stats | undefined
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return undefined
    }
    const parent = current
    current = path.join(parent, seg)
    const expectFile = kind === 'file' && i === segments.length - 1
    try {
      info = lstatSync(current)
    } catch (error) {
      // Only the final lstat can establish a missing leaf. A vanished or redirected
      // parent must not turn a failed walk into evidence about the requested file.
      if (expectFile && onMissingFile && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        try {
          if (realpathSync(parent) === parent) onMissingFile(current)
        } catch { /* indeterminate */ }
      }
      return undefined
    }
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
      return undefined
    }
  }
  if (!info) return undefined
  try {
    return realpathSync(current) === current ? { path: current, info } : undefined
  } catch {
    return undefined
  }
}

/** Parses Go `time.Duration` strings such as `1h2m3.5s` or `450ms` into milliseconds. */
export function parseGoDurationMs(raw: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+$/.test(raw)) return undefined
  let total = 0
  let matched = false
  for (const [, amountStr, unit] of raw.matchAll(GO_DURATION_PART_RE)) {
    const amount = Number(amountStr)
    const mult = unit ? GO_DURATION_UNIT_MS[unit] : undefined
    if (!Number.isFinite(amount) || mult === undefined) return undefined
    total += amount * mult
    matched = true
  }
  return matched && total > 0 && Number.isFinite(total) ? Math.round(total) : undefined
}

export function extractResetAtMs(text: string, nowMs = Date.now()): number | undefined {
  const ts = RESET_TIMESTAMP_RE.exec(text)?.[1]
  if (ts) {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const delay = RESET_DELAY_RE.exec(text)?.[1] ?? RETRY_DELAY_RE.exec(text)?.[1]
  if (!delay) return undefined
  const delayMs = parseGoDurationMs(delay)
  return delayMs !== undefined ? nowMs + delayMs : undefined
}

export function isInvalidThinkingSignatureError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return INVALID_THINKING_SIGNATURE_RE.test(text) || /\bINVALID_THINKING_SIGNATURE\b/.test(text)
}

/** The agy prompt RPC can wrap Google's 400 in -32603/Internal error. Only accept a
 * standalone provider diagnostic, never assistant prose, tool output or arbitrary nested JSON. */
export function isCorruptedThoughtSignatureRpc(error: AcpRpcError): boolean {
  if (error.code !== -32603 && error.code !== 400) return false
  if (error.message.length > MAX_ERROR_PAYLOAD_BYTES) return false
  const message = error.message.slice(`ACP RPC error (${error.code}): `.length).trim()
  const matches = (value: unknown) => typeof value === 'string' && value.length <= MAX_ERROR_PAYLOAD_BYTES &&
    /^(?:INVALID_ARGUMENT\s*\(code 400\):\s*|Error 400, Message:\s*)Corrupted thought signature\.?\s*(?:, Status: INVALID_ARGUMENT)?$/i.test(value.trim())
  if (matches(message)) return true
  if (message !== 'Internal error') return false
  const data = error.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return matches(data)
  const detail = data as { details?: unknown; message?: unknown }
  return matches(detail.details) || matches(detail.message)
}

function matchStatusError(text: string): readonly [string, string, string, string] | null {
  const m = STATUS_ERROR_RE.exec(text) ?? FALLBACK_STATUS_ERROR_RE.exec(text)
  return m ? ([m[0], m[2]!, m[3]!, m[1]!] as const) : null
}

function matchRequestFailedError(text: string): readonly [string, string, string, string] | null {
  const m = REQUEST_FAILED_RE.exec(text)
  if (!m) return null
  const httpStatus = m[1] ?? m[2] ?? m[4]
  if (!httpStatus) return null
  const statusName = HTTP_STATUS_NAMES[httpStatus] ?? `HTTP_${httpStatus}`
  const detail = (m[3] ?? '').trim()
  const message = detail ? `HTTP ${httpStatus}: ${detail}` : `HTTP ${httpStatus}: empty response body`
  return [m[0], httpStatus, message, statusName] as const
}

/**
 * Evaluates a completed `session/prompt` result together with the latest SQLite trajectory step
 * (if any) added during that prompt.
 */
export function evaluateTurnOutcome(
  stopReason: string,
  step: ObservedLastStep | undefined,
  nowMs = Date.now(),
): TurnOutcomeFailure | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder('utf-8', { fatal: false }).decode(step.payload ?? new Uint8Array())
      : undefined
  if (errorText === undefined && stopReason !== 'refusal') return undefined

  const text = errorText ?? ''
  const apiError = API_ERROR_RE.exec(text) ?? matchStatusError(text) ?? matchRequestFailedError(text)
  // The provider path forwards diagnostic codes to the account pool. A peer
  // status string must never mint the internal project cooldown signal.
  const status = apiError?.[3] === 'PROJECT_SPENDING_LIMIT' ? undefined : apiError?.[3]
  const resetAt = extractResetAtMs(text, nowMs)

  const verificationKind = classifyAccountVerificationError(text)
  const isTos = HARD_TOS_VIOLATION_RE.test(text) || (VALIDATION_REQUIRED_RE.test(text) && !verificationKind)
  if (isTos) {
    return {
      kind: 'tos',
      code: 'TOS_VIOLATION',
      message: sanitizeDiagnosticText(apiError?.[2] ?? text, 240) || 'TOS_VIOLATION',
      retryable: false,
      sessionBroken: true,
    }
  }

  if (verificationKind) {
    return {
      kind: 'account_verification',
      code: accountVerificationErrorCode(verificationKind),
      message: formatAccountVerificationReason(verificationKind),
      retryable: true,
      sessionBroken: true,
    }
  }

  if (isGeoUnsupportedError(text)) {
    return {
      kind: 'geo',
      code: 'FAILED_PRECONDITION',
      message: sanitizeDiagnosticText(apiError?.[2] ?? text, 240) || 'User location is not supported for the API use',
      retryable: true,
      sessionBroken: false,
    }
  }

  if (isInvalidThinkingSignatureError(text)) {
    return {
      kind: 'thinking_signature_corrupt',
      code: 'INVALID_THINKING_SIGNATURE',
      message:
        'Antigravity 历史会话中的 thinking 签名已失效（INVALID_THINKING_SIGNATURE），已自动重置原生会话，下条消息将携带摘要重建新会话。',
      retryable: true,
      sessionBroken: true,
    }
  }

  if (QUOTA_EXHAUSTED_RE.test(text)) {
    return {
      kind: 'quota',
      code: status ?? 'QUOTA_EXHAUSTED',
      message:
        sanitizeDiagnosticText(apiError?.[2] ?? '', 200) ||
        'Antigravity 配额已耗尽（QUOTA_EXHAUSTED），请稍后重试或切换账号。',
      retryable: true,
      sessionBroken: false,
      ...(resetAt !== undefined ? { resetAt } : {}),
    }
  }

  if (!apiError) {
    return {
      kind: 'provider_error',
      code: stopReason === 'refusal' ? 'REFUSAL' : 'PROVIDER_ERROR',
      message: stopReason === 'refusal' ? '上游拒绝了本轮请求；没有配额耗尽的证据，不切换账号重试。' : 'Antigravity 因上游错误中止了本轮回复。',
      retryable: false,
      sessionBroken: false,
    }
  }

  const httpStatus = apiError[1]!
  const rawMessage = sanitizeDiagnosticText(apiError[2] ?? '', 220) || 'Antigravity upstream API error'
  const statusName = status ?? 'PROVIDER_ERROR'
  const rateLimited = httpStatus === '429' || statusName === 'RESOURCE_EXHAUSTED'
  const transientNotFound = httpStatus === '404' && step?.reachedModel === true

  return {
    kind: rateLimited ? 'quota' : 'provider_error',
    code: statusName,
    message: httpStatus !== '404' ? rawMessage : transientNotFound
      ? `上游在模型响应后返回 404；会话可继续：${rawMessage}`
      : `上游未找到所选模型或账号无权访问（404）：${rawMessage}`,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    sessionBroken: false,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(transientNotFound ? { transientNotFound: true } : {}),
  }
}

/**
 * Fallback classifier for turns where `agy` cannot persist `ERROR_MESSAGE` steps into its SQLite
 * trajectory DB (e.g. under `bwrap --ro-bind / /`) and instead emits a single inline
 * `⚠ <STATUS> (code NNN): ...` warning chunk with zero model tokens and `stopReason: "end_turn"`.
 */
export function evaluateInlineStatusFallback(
  stopReason: string,
  inlineText: string | undefined,
  hasThoughtOrTool: boolean,
  usage: AcpUsage | undefined,
  nowMs = Date.now(),
): TurnOutcomeFailure | undefined {
  if (hasThoughtOrTool) return undefined
  if ((usage?.outputTokens ?? 0) > 0 || (usage?.thoughtTokens ?? 0) > 0) return undefined
  if (!inlineText) return undefined
  const trimmed = inlineText.trim()
  if (!trimmed || trimmed.length > 1024) return undefined
  const match = INLINE_WARNING_RE.exec(trimmed)
  if (!match?.[1]) return undefined
  return evaluateTurnOutcome(
    stopReason,
    {
      type: ERROR_STEP_TYPE,
      payload: Buffer.from(match[1], 'utf8'),
      reachedModel: false,
    },
    nowMs,
  )
}

function readDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T | undefined {
  let db: DatabaseSync | undefined
  try {
    for (const suffix of ['-shm', '-wal', '-journal']) {
      const side = lstatSync(dbPath + suffix, { throwIfNoEntry: false })
      if (side && (!side.isFile() || side.nlink !== 1)) return undefined
    }
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 100')
    const hasSteps =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== undefined
    if (!hasSteps) return undefined
    db.exec('BEGIN')
    return fn(db)
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close errors
    }
  }
}

function readLastStepIndex(db: DatabaseSync): number {
  const row = db.prepare('SELECT max(idx) AS idx FROM steps').get() as { idx?: unknown } | undefined
  if (row?.idx === null && !db.prepare('SELECT 1 FROM steps LIMIT 1').get()) return -1
  if (typeof row?.idx !== 'number' || !Number.isSafeInteger(row.idx) || row.idx < 0) throw new Error('Invalid trajectory index')
  return row.idx
}

function readLastStepAfter(db: DatabaseSync, startIndex: number): ObservedLastStep | undefined {
  const row = db
    .prepare(
      'SELECT idx, step_type AS type, length(step_payload) AS size, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1',
    )
    .get(MAX_ERROR_PAYLOAD_BYTES, startIndex)
  if (typeof row?.type !== 'number') return undefined
  const reachedModel =
    db
      .prepare('SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1')
      .get(startIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined
  // Require the entire new trajectory in the same SQLite snapshot. Unknown steps,
  // holes, duplicates and a pre-existing session all disqualify automatic replay.
  let initialRejection = false
  if (startIndex === -1 && row.idx === 1 && row.type === ERROR_STEP_TYPE) {
    const rows = db.prepare('SELECT idx, step_type FROM steps ORDER BY idx LIMIT 3').all()
    initialRejection = rows.length === 2 && rows[0]?.idx === 0 && rows[0].step_type === USER_INPUT_STEP_TYPE &&
      rows[1]?.idx === 1 && rows[1].step_type === ERROR_STEP_TYPE
  }
  return {
    type: row.type,
    payload: row.payload instanceof Uint8Array ? row.payload : null,
    reachedModel,
    initialRejection,
    completePayload: row.payload instanceof Uint8Array && row.payload.byteLength === row.size,
  }
}

// A diagnostic in the raw response or a sibling can veto the structured
// diagnosis. It can never supply a missing field or authorize replay.
const API_DIAGNOSTICS = new RegExp(API_ERROR_RE, 'g')
const STATUS_DIAGNOSTICS = new RegExp(STATUS_ERROR_RE, 'gu')
function conflictingDiagnostic(text: string): boolean {
  for (const match of text.matchAll(API_DIAGNOSTICS)) {
    if (match[1] !== '429' || match[2] !== PROJECT_LIMIT_MESSAGE || match[3] !== 'RESOURCE_EXHAUSTED') return true
  }
  for (const match of text.matchAll(STATUS_DIAGNOSTICS)) {
    if (match[0] !== PROJECT_LIMIT_STATUS) return true
  }
  return false
}

// Read only singular length-delimited fields from one bounded native protobuf
// message. Validate through the last byte, including siblings after a match.
function nativeFields(bytes: Buffer, ...wanted: number[]): Map<number, Buffer> | undefined {
  let offset = 0
  function varint() {
    let value = 0
    for (let i = 0; i < 10; i++) {
      const byte = bytes[offset++]
      if (byte === undefined || (i === 9 && byte > 1) || (i > 0 && byte === 0)) return -1
      value += (byte & 127) * 2 ** (i * 7)
      if (byte < 128) return value
    }
    return -1
  }

  const fields = new Map<number, Buffer>()
  while (offset < bytes.length) {
    const tag = varint()
    if (tag < 8 || tag > 0xffff_ffff) return undefined
    const id = tag >>> 3
    const wire = tag & 7
    const keep = wanted.includes(id)
    if (keep && (wire !== 2 || fields.has(id))) return undefined
    if (wire === 0) {
      if (varint() < 0) return undefined
      continue
    }
    const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1
    if (size < 0 || size > bytes.length - offset) return undefined
    if (keep) fields.set(id, bytes.subarray(offset, offset + size))
    else if (wire === 2 && conflictingDiagnostic(bytes.toString('utf8', offset, offset + size))) return undefined
    offset += size
  }
  return fields
}

function nativeProjectLimit(payload: Uint8Array): boolean {
  const envelope = nativeFields(Buffer.from(payload), 24)?.get(24)
  const detail = envelope && nativeFields(envelope, 3)?.get(3)
  const fields = detail && nativeFields(detail, 1, 2, 3, 9)
  if (fields?.get(1)?.toString() !== PROJECT_LIMIT_MESSAGE ||
      fields.get(2)?.toString() !== PROJECT_LIMIT_STATUS ||
      fields.get(9)?.toString() !== PROJECT_LIMIT_STATUS) return false

  const raw = fields.get(3)?.toString()
  return !!raw && /^HTTP(?:\/\d+(?:\.\d+)?)? 429\b/.test(raw) && !conflictingDiagnostic(raw)
}

// Match the complete provider sentence, including only known advice and reset suffixes.
// An assistant can discuss quota or quote the same sentence in an ordinary text chunk.
const WARNING_FRAME = /^\n⚠ ([^\r\n]+)\n$/
const QUOTA_SENTENCE = [
  /^(?:Individual|Third-party|Weekly) quota reached$/,
  /^(?:5-hour|Weekly) (?:third-party )?(?:(?:usage|quota) )?limit reached$/,
  /^(?:Third-party (?:usage|quota)|Usage|Quota) limit reached$/,
  /^You have exhausted your (?:quota|capacity) on this model$/,
  /^Your organization's prepaid balance is insufficient$/,
  /^Your AI credits balance is too low to continue$/,
]
const QUOTA_ADVICE = new Set([
  'Please upgrade your subscription to increase your limits',
  'Switch to Gemini models or wait for your limit to reset',
  'Contact your administrator to add funds',
  'Try again in a few minutes',
])

function quotaResetDelay(raw: string): number | undefined {
  const compact = raw.replace(/(\d+) (days?|hours?|minutes?|seconds?)(?:, |$)/g, (_, amount, unit) => amount + unit[0])
  const parts = /^(?:(\d+)d)?(.*)$/.exec(compact)
  if (!parts) return undefined
  const rest = parts[2] ? parseGoDurationMs(parts[2]) : 0
  if (rest === undefined) return undefined
  const ms = Number(parts[1] ?? 0) * 86_400_000 + rest
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

function framedQuota(message: string, nowMs: number): TurnOutcomeFailure | undefined {
  if (!message.endsWith('.')) return undefined
  const [lead, ...tail] = message.slice(0, -1).split('. ')
  if (!lead || !QUOTA_SENTENCE.some(pattern => pattern.test(lead))) return undefined
  if (tail[0] && QUOTA_ADVICE.has(tail[0])) tail.shift()
  let resetAt: number | undefined
  if (tail.length) {
    if (tail.length !== 1 || !tail[0]?.startsWith('Resets in ')) return undefined
    const delay = quotaResetDelay(tail[0].slice('Resets in '.length))
    if (!delay) return undefined
    resetAt = nowMs + delay
  }
  return { kind: 'quota', code: 'QUOTA_EXHAUSTED', message, retryable: false, sessionBroken: false, resetAt }
}

/** Only call with an isolated ACP chunk. Aggregated text cannot prove a frame boundary. */
export function evaluateInlineWarningFallback(
  stopReason: string,
  inlineText: string | undefined,
  hasThoughtOrTool: boolean,
  usage: AcpUsage | undefined,
  nowMs = Date.now(),
): TurnOutcomeFailure | undefined {
  if (!inlineText || inlineText.length > 1024 || hasThoughtOrTool || !['end_turn', 'stop'].includes(stopReason)) return undefined
  if ((usage?.outputTokens ?? 0) > 0 || (usage?.thoughtTokens ?? 0) > 0) return undefined
  const message = WARNING_FRAME.exec(inlineText)?.[1]
  if (!message && /[\r\n]/.test(inlineText)) return undefined
  if (message) {
    const quota = framedQuota(message, nowMs)
    if (quota) return quota
  }
  const status = evaluateInlineStatusFallback(stopReason, inlineText, false, usage, nowMs)
  if (status || !isAgyProviderFailureNotice(inlineText)) return status
  if (message && (API_ERROR_RE.test(message) || STATUS_ERROR_RE.test(message) || FALLBACK_STATUS_ERROR_RE.test(message) || REQUEST_FAILED_RE.test(message))) {
    return evaluateTurnOutcome(stopReason, {
      type: ERROR_STEP_TYPE, payload: Buffer.from(message), reachedModel: false,
    }, nowMs)
  }
  return {
    kind: 'provider_error', code: 'PROVIDER_ERROR', message: 'AGY returned a provider failure notice.',
    retryable: false, sessionBroken: false,
  }
}

export interface TurnOutcomeWatcher {
  observe(update: SessionUpdatePayload): void
  check(result: SessionPromptResult, allowInline?: boolean): TurnOutcomeFailure | undefined
}

/** Retain only a terminal, single-chunk warning. A fresh keyed error step can
 * follow a planner response, but a quotation inside that response cannot qualify. */
function watchPrompt(readStep: () => ObservedLastStep | undefined): TurnOutcomeWatcher {
  const seen = new Set<string>()
  let unkeyed = false
  let tool = false
  let candidate: string | undefined
  return {
    observe(update) {
      const kind = update.sessionUpdate
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        tool = true
        candidate = undefined
        return
      }
      if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk') return
      candidate = undefined
      const id = 'messageId' in update ? update.messageId : undefined
      const first = !unkeyed && !seen.size && !tool
      if (typeof id === 'string' && id.length <= 256 && id.trim() && seen.size < 1024) {
        if (seen.has(id) || unkeyed) return
        seen.add(id)
      } else {
        unkeyed = true
        if (!first || id !== undefined) return
      }
      const c = update.content
      if (kind !== 'agent_message_chunk' || !c || typeof c !== 'object' || !('type' in c) || c.type !== 'text' ||
          !('text' in c) || typeof c.text !== 'string' || c.text.length > 1024) return
      // Older peers also emit a single unframed RPC diagnostic without a message ID.
      if (WARNING_FRAME.test(c.text) || (id === undefined && !/[\r\n]/.test(c.text))) candidate = c.text
    },
    check(result, allowInline = true) {
      const step = readStep()
      const failure = evaluateTurnOutcome(result.stopReason, step)
      if (failure?.kind === 'quota' && step?.completePayload && step.payload && nativeProjectLimit(step.payload)) {
        return { ...failure, message: PROJECT_LIMIT_MESSAGE, nativeProjectLimit: step.initialRejection ? 'initial' : 'other' }
      }
      if (failure || step?.reachedModel || !allowInline || !candidate) return failure
      // For a fresh, independently framed step, usage from earlier keyed replies
      // cannot be attributed to this chunk. A standalone response still needs zero output.
      const earlierReply = seen.size > 1
      return evaluateInlineWarningFallback(result.stopReason, candidate, tool && !earlierReply,
        earlierReply ? undefined : result.usage)
    },
  }
}

/**
 * Watches a session's native Antigravity SQLite log across one `session/prompt` turn so upstream
 * API errors disguised as chat text + `end_turn` (or `stopReason: "refusal"`) are surfaced cleanly.
 */
export function createTurnOutcomeWatcher(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
  candidateAppDataDirs?: readonly string[],
): TurnOutcomeWatcher {
  if (!NATIVE_SESSION_ID_RE.test(sessionId)) return watchPrompt(() => undefined)

  const effective = env ?? process.env
  const cliDirs = antigravityAppDataDirs(effective)
  const dirs = candidateAppDataDirs ?? (effective.ANTIGRAVITY_APP_DATA_DIR?.trim() ? cliDirs.slice(0, 1)
    : [...cliDirs, path.join(path.dirname(cliDirs[0]!), 'antigravity-acp')])
  const segments = ['conversations', `${sessionId}.db`]

  let matchedRoot: string | undefined
  let beforeIdentity: { dev: number; ino: number } | undefined
  let startIndex = -1

  for (const dir of dirs) {
    const convDir = resolveManagedProfilePath(dir, ['conversations'], 'directory')
    if (!convDir) continue
    const dbEntry = resolveManagedProfilePath(dir, segments, 'file')
    if (dbEntry) {
      const idx = readDb(dbEntry.path, readLastStepIndex)
      if (idx === undefined) continue
      matchedRoot = dir
      beforeIdentity = { dev: dbEntry.info.dev, ino: dbEntry.info.ino }
      startIndex = idx
      break
    }
    // File does not exist yet (brand new session): verify no foreign symlink occupies the path.
    try {
      lstatSync(path.join(convDir.path, `${sessionId}.db`))
      continue
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') matchedRoot ??= dir
    }
  }

  return watchPrompt(() => {
    if (!matchedRoot) return undefined
    const afterEntry = resolveManagedProfilePath(matchedRoot, segments, 'file')
    const sameFile =
      afterEntry !== undefined &&
      (beforeIdentity === undefined ||
        (afterEntry.info.dev === beforeIdentity.dev && afterEntry.info.ino === beforeIdentity.ino))
    return sameFile ? readDb(afterEntry.path, (db) => readLastStepAfter(db, startIndex)) : undefined
  })
}
