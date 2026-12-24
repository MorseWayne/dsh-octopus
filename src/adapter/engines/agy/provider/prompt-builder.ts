import { createHash } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { copyBoundedText } from '../../../acp/payload-bounds.ts'
import type { PromptContentBlock } from '../../../acp/protocol.ts'
import { systemPromptBlockHash, systemPromptBlocks } from '../runtime/prompt-hashes.ts'
import { SUBAGENT_REPLACEMENT_GUIDANCE } from '../../../../core/agy-mcp-tool-policy.ts'
import { sanitizeHostSpill } from '../../../../core/agy-mcp-result.ts'
import { redactCredentials } from '../../../../core/agy-sanitize.ts'
import { decodeMirrorCallId } from './run-store.ts'
import { MIRROR_TOOL_NAMES, PROVIDER_ID, WRAPPER_TOOL_NAME } from '../../../../core/agy-types.ts'

/** Structural message contract supporting both older DSH and newer `role: 'tool'` messages. */
export interface PromptMessage {
  readonly role: string
  readonly source?: {
    readonly kind?: string; readonly provider?: string; readonly form?: string; readonly compactionId?: string
    readonly reset?: boolean; readonly complete?: boolean
    readonly sections?: readonly {
      readonly name: string
      readonly state?: 'active' | 'retired'
      readonly order?: number
      readonly contentIndex?: number
      readonly noticeIndex?: readonly number[]
    }[]
  }
  readonly toolCallId?: unknown
  readonly isError?: boolean
  readonly content: readonly HostBlock[]
}

interface HostFileBlock { type: 'file'; attachment: { attachmentId: string; name: string; bytes: number } }
type HostImageBlock = Extract<ContentBlock, { type: 'image' }>
// Older saved conversations can contain tool receipts inside user messages.
type HostBlock = ContentBlock | HostFileBlock | { type: 'tool-result'; content: readonly HostBlock[]; toolCallId?: unknown; isError?: boolean }
type FileRef = HostFileBlock['attachment']
export type ReadPromptFile = (ref: FileRef, signal?: AbortSignal) => AsyncIterable<Uint8Array>
type ImageRef = HostImageBlock['attachment']
export type ReadPromptImage = (ref: ImageRef, signal?: AbortSignal) => Promise<{ data: Uint8Array; ref: ImageRef }>

export interface PreparedSystemSectionSnapshot {
  readonly name: string
  readonly order: number
  readonly text: string
}

export interface PreparedSystemPrompt {
  append: string
  hash: string
  /** Active structured DSH sections folded by section name (present when `source.sections` was supplied). */
  sections?: readonly PreparedSystemSectionSnapshot[]
  /** Stable per-section hashes (plus `__unattributed__` / `__agy_addendum__`) for structured delta sync. */
  sectionHashes?: Readonly<Record<string, string>>
  /** Latest DSH withdrawal or retirement notices keyed by section name. */
  withdrawals?: Readonly<Record<string, string>>
  /** Latest custom DSH replacement notices keyed by section name. */
  replacements?: Readonly<Record<string, string>>
  /** Plain/unattributed host instructions outside structured `source.sections`. */
  unattributed?: string
  /** Trailing AGY bridge/replacement/catalog addendum appended after DSH system prompt. */
  addendum?: string
}

const DEFAULT_DIGEST_BUDGET_CHARS = 24_000
const MAX_CHECKPOINT_DIGEST_CHARS = 12_000
const MAX_RECENT_DIGEST_TEXT_CHARS = 8_000
const MAX_OLDER_DIGEST_TEXT_CHARS = 3_500
const MAX_DIGEST_TOOL_RESULT_CHARS = 1_000
const MAX_DIGEST_TOOL_ARGS_CHARS = 400
const HISTORY_MIRROR_TOOL_NAMES = new Set<string>([...MIRROR_TOOL_NAMES, 'agy_tool'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function isCompactCheckpointMessage(msg: PromptMessage | undefined): boolean {
  return Boolean(msg && msg.role === 'user' && msg.source?.kind === 'compact-checkpoint')
}

/** Return the newest durable DSH compaction checkpoint identity present in the surface, if any. */
export function latestCompactionId(messages: readonly PromptMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || !isCompactCheckpointMessage(msg)) continue
    const id = msg.source?.compactionId?.trim()
    if (id && id.length <= 256 && !CONTROL_CHAR_RE.test(id)) return id
    const body = extractBlocksPlainText(msg.content).trim()
    if (body) return `checkpoint:${createHash('sha256').update(body).digest('hex').slice(0, 32)}`
  }
  return null
}

export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024
export const MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_PDF_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENTS_BYTES = 50 * 1024 * 1024

export interface PromptBuildCapabilities {
  image?: boolean
  audio?: boolean
  embeddedContext?: boolean
}

export interface PrepareSystemPromptOptions {
  /** Tools admitted by this coordinator step after DSH scoping. */
  coordinatorTools?: ReadonlySet<string>
  /** Legacy flag: when true and `replacementGuidance` is omitted, injects DSH subagent routing guidance. */
  hasBridgedSubagentTools?: boolean
  /** Dynamic replacement guidance lines generated from active `'replace'` groups in `mcpToolPolicy`. */
  replacementGuidance?: readonly string[]
  /** Compact catalog of on-demand DSH tools exposed via `dsh_discover_tools` / `dsh_call_tool`. */
  lazyToolCatalog?: string | null
}

const SYSTEM_BRIDGE_GUIDANCE = [
  '[Host Bridge Guidance]',
  'Follow the host system instructions, user rules, and language/style preferences above.',
  'Use only tools available in this environment. Do not invent tool names or mention internal mirror tools.',
].join('\n')

const SUBAGENT_BRIDGE_GUIDANCE = SUBAGENT_REPLACEMENT_GUIDANCE

const PTC_IDENTIFIER_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/u
const PTC_TOOL_HEADING_RE = /^Available `run_code` tool `((?:\\`|[^`\n])+)`:$/gmu

function scanBalancedType(source: string, start: number): { text: string; end: number } | null {
  let paren = 0
  let brace = 0
  let bracket = 0
  let angle = 0
  let quote: string | null = null
  for (let i = start; i < source.length; i++) {
    const ch = source[i]!
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2)
      if (nl === -1) break
      i = nl
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) return null
      i = end + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '=' && next === '>') {
      i++
      continue
    }
    if (ch === '(') paren++
    else if (ch === ')') {
      if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
        return { text: source.slice(start, i).trim(), end: i }
      }
      if (paren > 0) paren--
    } else if (ch === '{') brace++
    else if (ch === '}') { if (brace > 0) brace-- }
    else if (ch === '[') bracket++
    else if (ch === ']') { if (bracket > 0) bracket-- }
    else if (ch === '<') angle++
    else if (ch === '>') { if (angle > 0) angle-- }
  }
  return null
}

function formatPtcMember(name: string, paramsType: string): string {
  const key = PTC_IDENTIFIER_RE.test(name) ? name : JSON.stringify(name)
  const lines = paramsType.split('\n')
  if (lines.length <= 1) return `  ${key}: ${paramsType}`
  return `  ${key}: ${lines[0]}\n${lines.slice(1).map(line => `  ${line}`).join('\n')}`
}

function parsePtcSectionToolArgs(text: string): Map<string, string> {
  const matches = [...text.matchAll(PTC_TOOL_HEADING_RE)]
  const types = new Map<string, string>()
  for (let idx = 0; idx < matches.length; idx++) {
    const current = matches[idx]!
    const name = current[1]!.replaceAll('\\`', '`')
    const sectionStart = current.index! + current[0].length
    const sectionEnd = idx + 1 < matches.length ? matches[idx + 1]!.index! : text.length
    const segment = text.slice(sectionStart, sectionEnd)
    const binding = PTC_IDENTIFIER_RE.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`
    const fenceMarker = '```ts\n' + binding + ':'
    const fenceIndex = segment.indexOf(fenceMarker)
    if (fenceIndex === -1) continue
    const bodyStart = fenceIndex + '```ts\n'.length
    const fenceEnd = segment.indexOf('\n```', bodyStart)
    const block = fenceEnd === -1 ? segment.slice(bodyStart) : segment.slice(bodyStart, fenceEnd)
    const afterBinding = block.slice(binding.length + 1)
    const argsPrefix = /^\s*\(\s*args\??:\s*/u.exec(afterBinding)
    if (!argsPrefix) continue
    const scanned = scanBalancedType(afterBinding, argsPrefix[0].length)
    if (!scanned || !scanned.text) continue
    if (!/^\s*=>\s*Promise</u.test(afterBinding.slice(scanned.end + 1))) continue
    types.set(name, formatPtcMember(name, scanned.text))
  }
  return types
}

// Match per-tool `tools:sdk` sections emitted by DSH 0.4.x PTC renderer,
// falling back to legacy top-level `interface ToolArgsMap` blocks.
export function ptcToolArguments(text: string): Map<string, string> {
  const modern = parsePtcSectionToolArgs(text)
  if (modern.size > 0) return modern
  const body = /^interface ToolArgsMap \{\n([\s\S]*?)^\}$/mu.exec(text)?.[1] ?? ''
  const types = new Map<string, string>()
  for (const member of body.split(/\n(?=  [\w$"/])/u)) {
    const match = /^  (?:([a-zA-Z_]\w*)|"([a-zA-Z0-9_.:-]+)")\??: /u.exec(member)
    if (match) types.set(match[1] ?? match[2]!, member.trimEnd())
  }
  return types
}

// PTC still executes the adapter's generated calls. AGY needs just the admitted argument
// types, without the host's programming instructions, examples or other SDK bindings.
export function coordinatorPromptMessages(messages: readonly PromptMessage[], tools: ReadonlySet<string>): PromptMessage[] {
  return messages.map(msg => {
    if (msg.role !== 'system' || msg.source?.kind !== 'system-prompt') return msg
    const content = [...msg.content]
    for (const section of msg.source.sections ?? []) {
      if (section.name !== 'tools:ptc-only' && section.name !== 'tools:sdk') continue
      for (const index of section.noticeIndex ?? []) content[index] = { type: 'text', text: '' }
      const index = section.contentIndex
      if (index === undefined) continue
      const block = content[index]
      let text = ''
      if (section.name === 'tools:sdk' && block?.type === 'text') {
        const members = [...ptcToolArguments(block.text)].filter(([name]) => tools.has(name)).map(([, type]) => type)
        if (members.length) text = 'interface ToolArgsMap {\n' + members.join('\n') + '\n}'
      }
      content[index] = { type: 'text', text }
    }
    return { ...msg, content }
  })
}

function coordinatorGuidance(names: ReadonlySet<string>): string {
  const shells = ['bash', 'pwsh'].filter(name => names.has(name))
  const searchTools = ['glob', 'grep'].filter(name => names.has(name))
  return [
    '[Octopus coordinator · AGY bridge]',
    'Call declared DSH tools directly as mcp_dsh-tools_<tool>. Use call_mcp_tool on dsh-tools only if the host proxies these tools. Never use AGY native file tools, commands, direct edits, other MCP servers or native subagents.',
    names.has('read') && 'For one project file inside the workspace, call mcp_dsh-tools_read with the exact path supplied by the user or confirmed by evidence. For files outside the workspace, hidden paths, or broad inspection, delegate via mcp_dsh-tools_local_agent_delegate (with read_paths when reading outside the workspace). Never guess or batch-probe filenames.',
    searchTools.length > 0 && `For targeted workspace path or content lookup, call ${searchTools.map(name => `mcp_dsh-tools_${name}`).join(' or ')}. Delegate broad multi-module exploration to mcp_dsh-tools_local_agent_delegate.`,
    shells.length > 0 && `When host ${shells.join(' or ')} is authorized by the host rules above, discover it via mcp_dsh-tools_dsh_discover_tools and invoke it via mcp_dsh-tools_dsh_call_tool.`,
    names.has('ask_user_question') && 'Prefer DSH ask_user_question via mcp_dsh-tools_dsh_discover_tools and mcp_dsh-tools_dsh_call_tool over native ask_question for essential user decisions. Do not ask for routine tool approvals.',
    names.has('local_agent_result') && 'For long bounded MCP responses, follow the returned pagination fields, passing nextOffset as offset where supported. Never infer missing text or repeat a mutation to fetch output.',
    'If permission is denied or a required tool is unavailable, stop that action, report the blocker once, and answer what existing evidence supports. Never retry through another route or ask for repeated approval.',
  ].filter(Boolean).join('\n')
}

const SECTION_REPLACEMENT_HEADER_RE = /^The following replaces the earlier instructions from ([^\n.]+)\./
const SECTION_WITHDRAWAL_HEADER_RE = /^The earlier instructions from ([^\n.]+?) no longer apply\./
const DSH_SUPERSESSION_HEADER_RE = /^From this point onward, (?:none of the earlier|the following)/
const UNATTRIBUTED_SECTION_KEY = '__unattributed__'
const AGY_ADDENDUM_SECTION_KEY = '__agy_addendum__'

interface FoldedSystemPrompt {
  readonly text: string
  readonly structured: boolean
  readonly sections: PreparedSystemSectionSnapshot[]
  readonly withdrawals: Record<string, string>
  readonly replacements: Record<string, string>
  readonly unattributed: string
}

function compareSectionOrder(a: PreparedSystemSectionSnapshot, b: PreparedSystemSectionSnapshot): number {
  return (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}

function foldSystemPrompt(
  system: string | undefined,
  messages?: readonly PromptMessage[],
): FoldedSystemPrompt {
  const unattributed: string[] = []
  const replacementIndexBySection = new Map<string, number>()
  const sections = new Map<string, PreparedSystemSectionSnapshot>()
  const withdrawals = new Map<string, string>()
  const replacements = new Map<string, string>()
  let sawStructured = false

  const base = typeof system === 'string' ? system.trim() : ''
  if (base) unattributed.push(base)

  if (messages) {
    for (const msg of messages) {
      if (!msg || msg.role !== 'system') continue

      if (msg.source?.kind === 'system-prompt' && Array.isArray(msg.source.sections)) {
        const secList = msg.source.sections
        if (!msg.source.reset && secList.length === 0) continue
        sawStructured = true

        if (msg.source.reset === true) {
          const nextNames = new Set(secList.map(s => s.name))
          for (const prevName of sections.keys()) {
            if (!nextNames.has(prevName) && !withdrawals.has(prevName)) {
              withdrawals.set(prevName, `The earlier instructions from ${prevName} no longer apply.`)
            }
          }
          sections.clear()
          replacements.clear()
          unattributed.length = 0
          replacementIndexBySection.clear()
        }

        const indexedBlocks = new Set<number>()
        for (const sec of secList) {
          if (typeof sec.contentIndex === 'number') indexedBlocks.add(sec.contentIndex)
          for (const idx of sec.noticeIndex ?? []) indexedBlocks.add(idx)
        }

        for (let i = 0; i < msg.content.length; i++) {
          if (indexedBlocks.has(i)) continue
          const block = msg.content[i]
          if (block?.type !== 'text') continue
          const trimmed = block.text.trim()
          if (!trimmed || DSH_SUPERSESSION_HEADER_RE.test(trimmed)) continue
          if (!unattributed.includes(trimmed)) unattributed.push(trimmed)
        }

        for (const sec of secList) {
          const noticeText = (sec.noticeIndex ?? [])
            .map((idx: number) => {
              const block = msg.content[idx]
              return block?.type === 'text' ? block.text.trim() : ''
            })
            .filter(Boolean)
            .join('\n')

          if (sec.state === 'retired') {
            sections.delete(sec.name)
            replacements.delete(sec.name)
            withdrawals.set(sec.name, noticeText || `The earlier instructions from ${sec.name} no longer apply.`)
            continue
          }

          const contentBlock = typeof sec.contentIndex === 'number' ? msg.content[sec.contentIndex] : undefined
          const contentText = contentBlock?.type === 'text' ? contentBlock.text.trim() : ''
          const order = typeof sec.order === 'number' && Number.isFinite(sec.order)
            ? sec.order
            : (sections.get(sec.name)?.order ?? 0)

          if (!contentText) {
            sections.delete(sec.name)
            replacements.delete(sec.name)
            withdrawals.set(sec.name, noticeText || `The earlier instructions from ${sec.name} no longer apply.`)
            continue
          }

          sections.set(sec.name, { name: sec.name, order, text: contentText })
          withdrawals.delete(sec.name)
          if (noticeText) {
            replacements.set(sec.name, noticeText)
          } else {
            replacements.delete(sec.name)
          }
        }
        continue
      }

      // Plain/legacy system message without structured `source.sections`: deterministic fallback.
      const text = extractBlocksPlainText(msg.content).trim()
      if (!text) continue
      const match = SECTION_REPLACEMENT_HEADER_RE.exec(text) ?? SECTION_WITHDRAWAL_HEADER_RE.exec(text)
      if (match) {
        const sectionKey = match[1]!.trim()
        const prevIdx = replacementIndexBySection.get(sectionKey)
        if (prevIdx !== undefined) {
          // Keep only the latest replacement/withdrawal for the same section so updates do not stack.
          unattributed[prevIdx] = text
          continue
        }
        replacementIndexBySection.set(sectionKey, unattributed.length)
        unattributed.push(text)
        continue
      }
      if (!unattributed.includes(text)) {
        unattributed.push(text)
      }
    }
  }

  const orderedSections = [...sections.values()].sort(compareSectionOrder)
  const unattributedText = unattributed.join('\n\n')
  const parts: string[] = []
  if (unattributedText) parts.push(unattributedText)
  for (const sec of orderedSections) parts.push(sec.text)

  return {
    text: parts.join('\n\n'),
    structured: sawStructured,
    sections: orderedSections,
    withdrawals: Object.fromEntries(withdrawals),
    replacements: Object.fromEntries(replacements),
    unattributed: unattributedText,
  }
}

export function extractSystemPrompt(
  system: string | undefined,
  messages?: readonly PromptMessage[],
): string {
  return foldSystemPrompt(system, messages).text
}

export function prepareSystemPrompt(
  system?: string,
  messages?: readonly PromptMessage[],
  opts?: PrepareSystemPromptOptions,
): PreparedSystemPrompt | null {
  const folded = foldSystemPrompt(system, messages)
  const merged = folded.text
  if (!merged && !opts?.coordinatorTools && !folded.structured) return null
  const extraLines: string[] = []
  if (opts?.coordinatorTools) {
    extraLines.push(coordinatorGuidance(opts.coordinatorTools))
  } else if (opts?.replacementGuidance !== undefined) {
    for (const line of opts.replacementGuidance) {
      const trimmed = line.trim()
      if (trimmed) extraLines.push(trimmed)
    }
  } else if (opts?.hasBridgedSubagentTools) {
    extraLines.push(SUBAGENT_BRIDGE_GUIDANCE)
  }
  if (opts?.lazyToolCatalog?.trim()) {
    extraLines.push(opts.lazyToolCatalog.trim())
  }
  if (!opts?.coordinatorTools) extraLines.unshift(SYSTEM_BRIDGE_GUIDANCE)
  const guidance = extraLines.join('\n')
  const append = merged ? `${merged}\n\n${guidance}` : guidance
  const hash = createHash('sha256').update(append).digest('hex')
  if (!folded.structured) {
    return { append, hash }
  }
  const sectionHashes: Record<string, string> = {}
  for (const sec of folded.sections) {
    sectionHashes[sec.name] = systemPromptBlockHash(sec.text)
  }
  if (folded.unattributed) {
    sectionHashes[UNATTRIBUTED_SECTION_KEY] = systemPromptBlockHash(folded.unattributed)
  }
  if (guidance) {
    sectionHashes[AGY_ADDENDUM_SECTION_KEY] = systemPromptBlockHash(guidance)
  }
  return {
    append,
    hash,
    sections: folded.sections,
    sectionHashes,
    withdrawals: folded.withdrawals,
    replacements: folded.replacements,
    ...(folded.unattributed ? { unattributed: folded.unattributed } : {}),
    ...(guidance ? { addendum: guidance } : {}),
  }
}

export function buildSystemPromptBlock(append: string, updated: boolean): PromptContentBlock {
  const tag = updated ? 'host_system_instructions_updated' : 'host_system_instructions'
  return { type: 'text', text: `<${tag}>\n${append}\n</${tag}>\n` }
}

export { computeSystemPromptBlockHashes } from '../runtime/prompt-hashes.ts'

export interface StructuredSystemPromptUpdateContext {
  readonly previousSectionHashes?: Readonly<Record<string, string>> | null | undefined
  readonly next?: PreparedSystemPrompt | null | undefined
}

/**
 * Send only the changed/withdrawn sections or paragraph blocks when a mid-session host system
 * prompt update is small, avoiding re-sending ~20 KiB of unchanged instructions on every minor
 * section change (including across process restarts when only fingerprints were persisted).
 */
export function buildSystemPromptUpdateBlock(
  previousAppend: string | null | undefined,
  nextAppend: string,
  previousBlockHashes?: readonly string[] | null,
  structured?: StructuredSystemPromptUpdateContext,
): PromptContentBlock {
  const prevSectionHashes = structured?.previousSectionHashes
  const nextStructured = structured?.next
  if (prevSectionHashes && Object.keys(prevSectionHashes).length > 0 && nextStructured?.sections !== undefined) {
    const nextByName = new Map(nextStructured.sections.map(sec => [sec.name, sec]))
    const nextHashes = nextStructured.sectionHashes ?? {}
    const withdrawals: string[] = []
    const updates: string[] = []

    for (const prevName of Object.keys(prevSectionHashes)) {
      if (prevName === UNATTRIBUTED_SECTION_KEY || prevName === AGY_ADDENDUM_SECTION_KEY) continue
      if (!nextByName.has(prevName)) {
        const notice = nextStructured.withdrawals?.[prevName]
          ?? `The earlier instructions from ${prevName} no longer apply.`
        withdrawals.push(notice)
      }
    }

    for (const sec of nextStructured.sections) {
      const prevHash = prevSectionHashes[sec.name]
      const nextHash = nextHashes[sec.name] ?? systemPromptBlockHash(sec.text)
      if (prevHash === undefined) {
        updates.push(sec.text)
      } else if (prevHash !== nextHash) {
        const notice = nextStructured.replacements?.[sec.name]
          || `The following replaces the earlier instructions from ${sec.name}.`
        updates.push(`${notice}\n${sec.text}`)
      }
    }

    if (prevSectionHashes[UNATTRIBUTED_SECTION_KEY] !== nextHashes[UNATTRIBUTED_SECTION_KEY]) {
      if (nextStructured.unattributed) {
        updates.push(nextStructured.unattributed)
      } else if (prevSectionHashes[UNATTRIBUTED_SECTION_KEY] !== undefined) {
        withdrawals.push('The earlier unattributed host instructions no longer apply.')
      }
    }

    if (prevSectionHashes[AGY_ADDENDUM_SECTION_KEY] !== nextHashes[AGY_ADDENDUM_SECTION_KEY]) {
      if (nextStructured.addendum) {
        updates.push(nextStructured.addendum)
      } else if (prevSectionHashes[AGY_ADDENDUM_SECTION_KEY] !== undefined) {
        withdrawals.push('The earlier host bridge instructions no longer apply.')
      }
    }

    const deltaItems = [...withdrawals, ...updates]
    if (deltaItems.length > 0) {
      const header = withdrawals.length > 0
        ? 'Only the host instruction updates and withdrawals below supersede their earlier versions; all other prior host instructions remain in effect.'
        : 'Only the updated host instruction blocks below supersede their earlier versions; all other prior host instructions remain in effect.'
      const deltaBody = `${header}\n\n${deltaItems.join('\n\n')}`
      if (withdrawals.length > 0 || deltaBody.length < Math.floor(nextAppend.length * 0.45)) {
        return buildSystemPromptBlock(deltaBody, true)
      }
      return buildSystemPromptBlock(nextAppend, true)
    }
  }

  const nextBlocks = systemPromptBlocks(nextAppend)
  let changed: string[]
  if (previousAppend) {
    const prevBlocks = new Set(systemPromptBlocks(previousAppend))
    changed = nextBlocks.filter(block => !prevBlocks.has(block))
  } else if (previousBlockHashes && previousBlockHashes.length > 0) {
    const prevHashes = new Set(previousBlockHashes)
    changed = nextBlocks.filter(block => !prevHashes.has(systemPromptBlockHash(block)))
  } else {
    return buildSystemPromptBlock(nextAppend, true)
  }
  if (changed.length === 0) {
    return buildSystemPromptBlock(
      `From this point onward, the following host system instructions replace all earlier host system instructions.\n\n${nextAppend}`,
      true,
    )
  }
  const deltaBody =
    'Only the updated host instruction blocks below supersede their earlier versions; all other prior host instructions remain in effect.\n\n'
    + changed.join('\n\n')
  if (deltaBody.length < Math.floor(nextAppend.length * 0.45)) {
    return buildSystemPromptBlock(deltaBody, true)
  }
  return buildSystemPromptBlock(nextAppend, true)
}

export function buildMidTurnPromptBlock(messages: readonly { source: string; text: string }[]): { type: 'text'; text: string } {
  const entries = messages.map(({ source, text }) => ({ source, text }))
  return { type: 'text', text: `DSH messages received during this turn (separate from any tool result):\n${JSON.stringify(entries)}` }
}

export function prepareAuxiliarySystemPrompt(
  purpose: string,
  system?: string,
  messages?: readonly PromptMessage[],
): { append: string; fallbackBlock: PromptContentBlock } {
  const base = extractSystemPrompt(system, messages)
  const guard = [
    `[Auxiliary Task: ${purpose}]`,
    'This is a text-only auxiliary request. Do NOT call any tools, read or write files, or run commands.',
    'Reply directly with the requested text output only.',
  ].join('\n')
  const append = base ? `${base}\n\n${guard}` : guard
  return {
    append,
    fallbackBlock: buildSystemPromptBlock(append, false),
  }
}

/**
 * Extract trailing user messages since the last assistant or tool turn and convert them
 * into native ACP PromptContentBlock[].
 * Because ACP sessions are persistent, earlier turns live inside `agy acp`.
 */
interface PromptPlan { prefix: PromptContentBlock[]; parts: Array<string | HostImageBlock | HostFileBlock> }

function isRelay(msg: PromptMessage): boolean {
  return msg.source?.form === 'relay' || msg.source?.kind === 'agent-message'
}

/** DSH retains assistant provenance even when it removes another provider's private replay state.
 * An assistant reply from us is the durable boundary: agy already knows that part of the chat.
 * Never infer a provider from a model name, tools, or user text in legacy/unattributed messages. */
function foreignHistoryGap(messages: readonly PromptMessage[], end: number): PromptMessage[] {
  let start = end
  let hasForeignReply = false
  while (start > 0) {
    const msg = messages[start - 1]!
    if (msg.role === 'assistant') {
      if (msg.source?.kind !== 'model' || !msg.source.provider || msg.source.provider === PROVIDER_ID) break
      hasForeignReply = true
    }
    start--
  }
  if (!hasForeignReply) return []
  const gap = messages.slice(start, end).filter(m => m.role === 'assistant' || m.role === 'tool' ||
    (m.role === 'user' && (!m.source?.kind || m.source.kind === 'user' || m.source.kind === 'user-question-reply' ||
      isRelay(m) || isLegacyToolResultOnlyMessage(m))))
  // Tool receipts before the first foreign user/assistant belong to the preceding native step,
  // even when a runtime snapshot appeared between that step and its receipt.
  return gap.slice(gap.findIndex(m => m.role === 'assistant' || (m.role === 'user' && !isLegacyToolResultOnlyMessage(m))))
}

function planPrompt(messages: readonly PromptMessage[], isFirstTurn: boolean, digestBudgetChars: number): PromptPlan {
  // System messages are forwarded via <host_system_instructions>, never treated as prior conversation turns.
  const conversationMessages = messages.filter((m): m is PromptMessage => Boolean(m) && m.role !== 'system')
  const tailStart = conversationMessages.findLastIndex(m => m.role === 'assistant' || m.role === 'tool' ||
    (m.role === 'user' && isLegacyToolResultOnlyMessage(m))) + 1
  const trailingUsers = conversationMessages.slice(tailStart).filter(m => m.role === 'user')

  const blocks: PromptContentBlock[] = []

  // On first bind with pre-existing DSH history, prepend a budget-aware transcript digest.
  if (isFirstTurn && tailStart > 0) {
    const earlier = conversationMessages.slice(0, tailStart)
    const digest = buildConversationDigest(earlier, digestBudgetChars)
    if (digest) {
      blocks.push({
        type: 'text',
        text: `<prior_conversation_digest>\n${digest}\n</prior_conversation_digest>\n`,
      })
    }
  } else if (!isFirstTurn) {
    const gap = buildConversationDigest(foreignHistoryGap(conversationMessages, tailStart), digestBudgetChars)
    if (gap) blocks.push({ type: 'text', text: 'Conversation history from another DSH provider, not a new request. '
      + `Tool calls and results below describe past actions; do not replay them.\n<foreign_provider_history>\n${gap}\n</foreign_provider_history>` })
  }

  const parts: PromptPlan['parts'] = []
  for (const msg of trailingUsers) {
    for (const part of msg.content) {
      if (part.type === 'text' && part.text.trim()) parts.push(part.text)
      else if (part.type === 'image') parts.push(part)
      else if (part.type === 'file') parts.push(part)
    }
  }
  return { prefix: blocks, parts }
}

function fileNotice(block: HostFileBlock, reason = 'no readable handle supplied'): string {
  // DSH normally projects uploaded files to authoritative text handles upstream.
  // A raw reference has no execution-world path; never interpret a name as one.
  const ref = block.attachment
  return `[file attachment ${JSON.stringify(String(ref?.name ?? 'file').slice(-256).split(/[\\/]/).pop() || 'file')}, ${Number.isSafeInteger(ref?.bytes) ? ref.bytes : 'unknown'} bytes: ${reason}]`
}

function assemble(plan: PromptPlan, resolved?: ReadonlyMap<number, PromptContentBlock>): PromptContentBlock[] {
  const blocks = [...plan.prefix]
  let pending: string[] = []
  const flush = () => { if (pending.length) blocks.push({ type: 'text', text: pending.join('\n\n') }); pending = [] }
  for (const [i, part] of plan.parts.entries()) {
    if (typeof part === 'string') { pending.push(part); continue }
    const block = resolved?.get(i)
    if (block && block.type !== 'text') { flush(); blocks.push(block) }
    else pending.push(block?.text ?? (part.type === 'file' ? fileNotice(part) : '[image attachment omitted: image input unavailable]'))
  }
  flush()
  return blocks.length ? blocks : [{ type: 'text', text: 'Continue.' }]
}

export function buildPromptBlocks(messages: readonly PromptMessage[], isFirstTurn: boolean,
  digestBudgetChars = DEFAULT_DIGEST_BUDGET_CHARS, _capabilities?: PromptBuildCapabilities): PromptContentBlock[] {
  return assemble(planPrompt(messages, isFirstTurn, digestBudgetChars))
}

const AUDIO_MIMES: Record<string, string> = { wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4' }
const TEXT_EXTENSIONS = new Set('txt text md markdown log json jsonl ndjson csv tsv xml html css js jsx ts tsx yaml yml toml ini py sh go rs java c h cpp patch diff'.split(' '))

function audioMatches(data: Buffer, ext: string): boolean {
  const tag = (offset: number, text: string) => data.toString('latin1', offset, offset + text.length) === text
  switch (ext) {
    case 'wav': return tag(0, 'RIFF') && tag(8, 'WAVE')
    case 'mp3': return tag(0, 'ID3') || (data[0] === 255 && ((data[1] ?? 0) & 0xe0) === 0xe0)
    case 'flac': return tag(0, 'fLaC')
    case 'ogg': case 'opus': return tag(0, 'OggS') && (data.subarray(0, 256).includes('OpusHead') || data.subarray(0, 256).includes('vorbis'))
    case 'm4a': return tag(4, 'ftyp') && tag(8, 'M4A ')
    default: return false
  }
}

async function fileBlock(part: HostFileBlock, caps: PromptBuildCapabilities | undefined, read: ReadPromptFile | undefined,
  reserve: (n: number, max: number) => boolean, signal?: AbortSignal): Promise<PromptContentBlock> {
  const omitted = (why?: string): PromptContentBlock => ({ type: 'text', text: fileNotice(part, why) })
  if (!read) return omitted()
  const ref = part.attachment
  if (!ref || typeof ref.name !== 'string' || ref.name.length > 256 || /[\\/\x00-\x1f]/.test(ref.name) ||
      !/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId)) return omitted('invalid file reference')
  const ext = /\.([a-z0-9]+)$/i.exec(ref.name)?.[1]?.toLowerCase() ?? ''
  const mime = Object.hasOwn(AUDIO_MIMES, ext) ? AUDIO_MIMES[ext] : undefined
  const pdf = ext === 'pdf'
  if (!mime && !pdf && !TEXT_EXTENSIONS.has(ext)) return omitted('unsupported file type')
  if (mime ? caps?.audio !== true : caps?.embeddedContext !== true) return omitted('peer lacks required attachment capability')
  if (!reserve(ref.bytes, mime ? MAX_AUDIO_ATTACHMENT_BYTES : pdf ? MAX_PDF_ATTACHMENT_BYTES : MAX_TEXT_ATTACHMENT_BYTES)) return omitted('exceeds attachment limit')
  try {
    // A service may verify the digest only when its iterator reaches EOF. Do
    // not expose partial bytes, invoke caller paths, or collect unbounded chunks.
    const data = Buffer.allocUnsafe(ref.bytes)
    let offset = 0, chunks = 0
    for await (const chunk of read({ attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes }, signal)) {
      signal?.throwIfAborted()
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > ref.bytes - offset || ++chunks > 65_536) return omitted('invalid attachment stream')
      data.set(chunk, offset); offset += chunk.byteLength
    }
    signal?.throwIfAborted()
    if (offset !== data.length || `sha256:${createHash('sha256').update(data).digest('hex')}` !== ref.attachmentId) return omitted('file integrity mismatch')
    if (mime) return audioMatches(data, ext) ? { type: 'audio', mimeType: mime, data: data.toString('base64') } : omitted('audio format mismatch')
    // Identifier for already embedded bytes; not a link, path or fetch request.
    const uri = `urn:dsh:attachment:${ref.attachmentId}`
    if (pdf) return data.toString('latin1', 0, 5) === '%PDF-' ?
      { type: 'resource', resource: { uri, mimeType: 'application/pdf', blob: data.toString('base64') } } : omitted('PDF format mismatch')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (text.includes('\0')) return omitted('invalid UTF-8 text file')
    return { type: 'resource', resource: { uri, mimeType: ext === 'md' || ext === 'markdown' ? 'text/markdown' : ext === 'json' ? 'application/json' : 'text/plain', text } }
  } catch { signal?.throwIfAborted(); return omitted('verified file contents unavailable') }
}

/** Resolve only current, admitted attachment occurrences via DSH's attachment service.
 * Size checks precede both reads and base64 expansion. Capabilities must be explicit. */
export async function buildPromptBlocksWithAttachments(messages: readonly PromptMessage[], isFirstTurn: boolean,
  digestBudgetChars = DEFAULT_DIGEST_BUDGET_CHARS, capabilities?: PromptBuildCapabilities,
  readImage?: ReadPromptImage, signal?: AbortSignal, readFileStream?: ReadPromptFile): Promise<PromptContentBlock[]> {
  const plan = planPrompt(messages, isFirstTurn, digestBudgetChars)
  const resolved = new Map<number, PromptContentBlock>()
  let used = 0, reads = 0
  const reserve = (n: number, max: number): boolean => {
    if (!Number.isSafeInteger(n) || n < 0 || n > max || n > MAX_TOTAL_ATTACHMENTS_BYTES - used || reads >= 64) return false
    used += n; reads++ // failed reads are charged too
    return true
  }
  for (const [i, part] of plan.parts.entries()) {
    if (typeof part === 'string') continue
    signal?.throwIfAborted()
    if (part.type === 'file') {
      resolved.set(i, await fileBlock(part, capabilities, readFileStream, reserve, signal))
      continue
    }
    const ref = part.attachment
    let reason: string
    if (part.offloaded) reason = 'offloaded by DSH'
    else if (capabilities?.image !== true) reason = 'peer does not support image input'
    else if (!readImage) reason = 'attachment service unavailable'
    else if (!ref || !/^sha256:[0-9a-f]{64}$/.test(ref.attachmentId) ||
        !['image/png', 'image/webp', 'image/jpeg', 'image/gif'].includes(ref.mediaType)) reason = 'invalid image reference'
    else if (!ref.bytes || !reserve(ref.bytes, MAX_IMAGE_ATTACHMENT_BYTES)) reason = 'exceeds attachment limit'
    else {
      try {
        const stored = await readImage(ref, signal)
        signal?.throwIfAborted()
        if (stored.ref.attachmentId === ref.attachmentId && stored.ref.mediaType === ref.mediaType &&
            stored.data instanceof Uint8Array && stored.data.byteLength === ref.bytes) {
          resolved.set(i, { type: 'image', data: Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).toString('base64'), mimeType: ref.mediaType })
          continue
        }
      } catch { signal?.throwIfAborted() }
      reason = 'verified attachment unavailable'
    }
    resolved.set(i, { type: 'text', text: `[image attachment omitted: ${reason}]` })
  }
  return assemble(plan, resolved)
}

/**
 * Format all messages into one-shot ACP PromptContentBlock[] for stateless auxiliary calls
 * such as `session-title` or `compaction`.
 */
export function buildAuxiliaryPromptBlocks(
  messages: readonly PromptMessage[],
  opts?: { purpose?: string | undefined },
): PromptContentBlock[] {
  const isAutoReview = opts?.purpose === 'auto-review'
  const perMessageLimit = isAutoReview ? 64_000 : 12_000
  const totalBudget = isAutoReview ? 160_000 : 48_000
  const blocks: PromptContentBlock[] = []
  let usedChars = 0
  for (const msg of messages) {
    if (!msg || msg.role === 'system') continue
    const remaining = totalBudget - usedChars
    if (remaining <= 0) break
    const formatted = formatMessageForDigest(msg, Math.min(perMessageLimit, remaining))
    if (formatted) {
      blocks.push({ type: 'text', text: formatted })
      usedChars += formatted.length
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: 'Continue.' })
  }
  return blocks
}

function isLegacyToolResultOnlyMessage(msg: PromptMessage): boolean {
  let hasToolResult = false
  for (const part of msg.content) {
    if (part.type === 'tool-result') {
      hasToolResult = true
    } else if (part.type === 'text' && part.text.trim() !== '') {
      return false
    } else if (part.type === 'image' || part.type === 'file') {
      return false
    }
  }
  return hasToolResult
}

function formatCheckpointForDigest(msg: PromptMessage, maxChars: number): string {
  const body = extractBlocksPlainText(msg.content).trim()
  if (!body) return ''
  const prefix = '[user]: '
  const cap = Math.max(0, maxChars - prefix.length)
  if (cap <= 0) return clipText(prefix + body, maxChars)
  return `${prefix}${clipHeadTail(body, cap)}`
}

function buildConversationDigest(earlier: readonly PromptMessage[], budgetChars: number): string {
  let latestCheckpointIdx = -1
  for (let i = earlier.length - 1; i >= 0; i--) {
    if (isCompactCheckpointMessage(earlier[i])) {
      latestCheckpointIdx = i
      break
    }
  }

  let checkpointLine = ''
  if (latestCheckpointIdx >= 0) {
    const checkpointCap = Math.min(budgetChars, MAX_CHECKPOINT_DIGEST_CHARS, Math.max(256, Math.floor(budgetChars * 0.55)))
    checkpointLine = formatCheckpointForDigest(earlier[latestCheckpointIdx]!, checkpointCap)
    if (checkpointLine.length > budgetChars) {
      checkpointLine = clipHeadTail(checkpointLine, budgetChars)
    }
  }

  const tailBudget = checkpointLine
    ? Math.max(0, budgetChars - checkpointLine.length - 1)
    : budgetChars
  const selectedReversed: string[] = []
  let usedChars = 0
  let recentConversationMessages = 0
  const stopIdx = latestCheckpointIdx >= 0 ? latestCheckpointIdx + 1 : 0

  for (let i = earlier.length - 1; i >= stopIdx; i--) {
    const msg = earlier[i]
    if (!msg || msg.role === 'system') continue
    if (msg.source?.kind === 'runtime-context') continue
    if (isCompactCheckpointMessage(msg)) continue

    const isRecentTextTurn = (msg.role === 'assistant' || msg.role === 'user') && recentConversationMessages < 2
    const maxTextChars = isRecentTextTurn ? MAX_RECENT_DIGEST_TEXT_CHARS : MAX_OLDER_DIGEST_TEXT_CHARS
    // If the previous turn ended at a tool receipt, retain the command's
    // final summary on cold bind. The total digest budget still applies.
    const lastReceipt = i === earlier.length - 1 && msg.role === 'tool'
    const line = formatMessageForDigest(msg, maxTextChars, lastReceipt)
    if (!line) continue
    if (msg.role === 'assistant' || msg.role === 'user') {
      recentConversationMessages++
    }

    const cost = line.length + (selectedReversed.length > 0 ? 1 : 0)
    if (usedChars + cost > tailBudget) {
      if (selectedReversed.length === 0 && !checkpointLine && tailBudget > 16) {
        selectedReversed.push(clipHeadTail(line, tailBudget))
      } else if (selectedReversed.length === 0 && checkpointLine && tailBudget > 128) {
        selectedReversed.push(clipHeadTail(line, tailBudget))
      }
      break
    }
    selectedReversed.push(line)
    usedChars += cost
  }

  const tail = selectedReversed.reverse()
  if (checkpointLine) {
    return tail.length > 0 ? `${checkpointLine}\n${tail.join('\n')}` : checkpointLine
  }
  return tail.join('\n')
}

function formatMessageForDigest(msg: PromptMessage, maxTextChars = MAX_OLDER_DIGEST_TEXT_CHARS, lastReceipt = false): string {
  if (msg.role === 'tool') {
    const body = extractBlocksPlainText(msg.content).trim()
    if (!body) return ''
    if (lastReceipt && !msg.isError && typeof msg.toolCallId === 'string' && decodeMirrorCallId(msg.toolCallId)) {
      return '[tool_result, already executed in DSH, do not repeat] ' + clipHeadTail(redactCredentials(sanitizeHostSpill(body)), 4000)
    }
    return `[${msg.isError ? 'tool_error' : 'tool_result'}]: ${clipHeadTail(body, MAX_DIGEST_TOOL_RESULT_CHARS)}`
  }

  const pieces: string[] = []
  for (const part of msg.content) {
    if (part.type === 'text') {
      const t = part.text.trim()
      if (t) pieces.push(clipHeadTail(t, maxTextChars))
    } else if (part.type === 'image') {
      pieces.push('[image attachment]')
    } else if (part.type === 'file') {
      pieces.push(fileNotice(part))
    } else if (part.type === 'tool-call') {
      pieces.push(formatToolCallForDigest(part.name, part.arguments))
    } else if (part.type === 'tool-result') {
      const body = extractBlocksPlainText(part.content).trim()
      if (body) pieces.push(`[${part.isError ? 'tool_error' : 'tool_result'}]: ${clipHeadTail(body, MAX_DIGEST_TOOL_RESULT_CHARS)}`)
    }
  }

  if (pieces.length === 0) return ''
  const speaker = msg.role === 'user' && isRelay(msg) ? 'agent relay' : msg.role
  return `[${speaker}]: ${pieces.join('\n')}`
}

function formatToolCallForDigest(name: string, rawArgs: string): string {
  const unwrapped = unwrapMirrorCall(name, rawArgs)
  if (unwrapped) {
    const detail = unwrapped.summary ? ` ${clipText(unwrapped.summary, MAX_DIGEST_TOOL_ARGS_CHARS)}` : ''
    return `[tool_call: ${unwrapped.tool}]${detail}`
  }
  const argPreview = rawArgs.trim() ? ` ${clipText(rawArgs.trim(), MAX_DIGEST_TOOL_ARGS_CHARS)}` : ''
  return `[tool_call: ${name}]${argPreview}`
}

function unwrapMirrorCall(name: string, rawArgs: string): { tool: string; summary?: string } | null {
  let payload: Record<string, unknown> | null = null
  if (HISTORY_MIRROR_TOOL_NAMES.has(name)) {
    payload = safeParseRecord(rawArgs)
  } else if (name === WRAPPER_TOOL_NAME) {
    const outer = safeParseRecord(rawArgs)
    const code = typeof outer?.code === 'string' ? outer.code : ''
    for (const mirrorName of HISTORY_MIRROR_TOOL_NAMES) {
      const prefix = `await tools[${JSON.stringify(mirrorName)}](`
      if (code.startsWith(prefix) && code.endsWith(')')) {
        payload = safeParseRecord(code.slice(prefix.length, -1))
        break
      }
    }
  }
  if (!payload) return null
  const realTool = typeof payload.tool === 'string' && payload.tool.trim() ? payload.tool.trim() : 'tool'
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined
  if (title) return { tool: realTool, summary: title }
  if (payload.input !== undefined) {
    try {
      return { tool: realTool, summary: JSON.stringify(payload.input) }
    } catch {
      return { tool: realTool }
    }
  }
  return { tool: realTool }
}

function safeParseRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractBlocksPlainText(content: readonly HostBlock[]): string {
  const parts: string[] = []
  for (const b of content) {
    if (b.type === 'text' && b.text) parts.push(b.text)
    else if (b.type === 'image') parts.push('[image attachment]')
    else if (b.type === 'file') parts.push(fileNotice(b))
  }
  return parts.join('\n')
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return copyBoundedText(text)
  if (maxChars <= 3) return '.'.repeat(Math.max(0, maxChars))
  return copyBoundedText(text.slice(0, maxChars - 3).replace(/[\uD800-\uDBFF]$/u, '') + '...')
}

/** Keeps both head (60%) and tail (40%) so summaries and action checklists at the end survive truncation. */
export function clipHeadTail(text: string, maxChars: number, headRatio = 0.6): string {
  if (text.length <= maxChars) return copyBoundedText(text)
  if (maxChars <= 64) return clipText(text, maxChars)
  const omitted = text.length - maxChars
  const marker = `\n...（省略约 ${omitted} 字符）...\n`
  const available = maxChars - marker.length
  if (available <= 16) return clipText(text, maxChars)
  const headLen = Math.max(8, Math.floor(available * headRatio))
  const tailLen = Math.max(8, available - headLen)
  return copyBoundedText(`${text.slice(0, headLen).replace(/[\uD800-\uDBFF]$/u, '')}${marker}${text.slice(-tailLen).replace(/^[\uDC00-\uDFFF]/u, '')}`)
}
