import path from 'node:path'
import { isSensitivePathSegment } from '../../../sandbox/paths.ts'
export { codexAccountRoots, codexStoreInUse, isSensitivePathSegment } from '../../../sandbox/paths.ts'
import {
  hasSensitiveTargetInRoots,
  isCanonicalCodexAccountPath,
  isCodexAccountPath,
  isSafeReadTarget,
  isWithinRoots,
} from '../../../sandbox/path-policy.ts'
export {
  MAX_EXPLICIT_READ_PATHS,
  hasSensitiveTargetInRoots,
  isCodexAccountPath,
  isProtectedExternalReadPath,
  isSafeReadTarget,
  isWithinAdditionalReadRoots,
  isWithinRoots,
  resolveAdditionalReadRoot,
  sanitizeAdditionalReadRoots,
  validateExplicitReadPaths,
} from '../../../sandbox/path-policy.ts'
import {
  MAX_COMMAND_FULL_BYTES,
  MULTI_PATH_KEYS,
  SINGLE_PATH_KEYS,
  asRecord,
  assessCommandRisk,
  extractExecuteCommand,
  extractSecurityWarning,
  formatApprovalReason,
  isInteractionQuestion,
} from './command-risk.ts'
export {
  DANGEROUS_ENV_KEYS,
  assessCommandRisk,
  extractExecuteCommand,
  extractSecurityWarning,
  formatApprovalReason,
  isInteractionQuestion,
  type ExtractedExecuteCommand,
  type HighRiskCommandMatch,
} from './command-risk.ts'
import { terminalFrame } from '../../../../core/agy-terminal-action.ts'
import { isCoordinatorTool } from '../../../../core/coordinator.ts'
import { DSH_CALL_TOOL_NAME, DSH_DISCOVER_TOOLS_NAME } from '../../../../core/agy-mcp-tool-policy.ts'
import { READ_HISTORY_TOOL_NAME } from '../../../../core/agy-types.ts'
import { coordinatorReadDenials, type CoordinatorReadDenial } from '../acp/prompt-diagnostics.ts'
import { resolveManagedProfilePath } from '../acp/turn-outcome.ts'
import type { AcpToolCallUpdate, RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts'

const DIRECT_DSH_MCP_NAME_RE = /^mcp_dsh-tools_[A-Za-z0-9_.:-]+$/
const DIRECT_DSH_MCP_TITLE_RE = /^(?:Run\s+)?mcp_dsh-tools_(?<tool>[A-Za-z0-9_.:-]+)\??$/
const PROXIED_MCP_TITLE_RE = /^MCP Tool (?<tool>[A-Za-z0-9_.:-]+)\??$/
const NON_MCP_TOOL_KINDS = new Set(['execute', 'edit', 'delete', 'move'])

/** Strictly identifies ACP tool frames targeting this plugin's own `dsh-tools` reverse MCP server. */
export function isDshReverseMcpToolCall(
  tc: Pick<AcpToolCallUpdate, 'name' | 'title' | 'kind' | 'rawInput' | 'args'>,
): boolean {
  if (tc.kind && NON_MCP_TOOL_KINDS.has(tc.kind)) return false
  const rawInput = asRecord(tc.rawInput) ?? asRecord(tc.args)
  if (typeof rawInput?.CommandLine === 'string') return false
  const name = tc.name?.trim() ?? ''
  if (name && DIRECT_DSH_MCP_NAME_RE.test(name)) return true
  if (name === 'call_mcp_tool') {
    return rawInput?.ServerName === 'dsh-tools'
  }
  const title = tc.title?.trim() ?? ''
  const proxiedTool = PROXIED_MCP_TITLE_RE.exec(title)?.groups?.tool
  if (proxiedTool) {
    return rawInput?.ServerName === 'dsh-tools' && rawInput?.ToolName === proxiedTool
  }
  return DIRECT_DSH_MCP_TITLE_RE.test(title)
}

/** Extract a tool name only from an identified reverse-MCP wrapper, never from arbitrary prose. */
export function dshReverseMcpToolName(tc: Parameters<typeof isDshReverseMcpToolCall>[0]): string | undefined {
  if (!isDshReverseMcpToolCall(tc)) return undefined
  const name = tc.name?.trim()
  if (name && DIRECT_DSH_MCP_NAME_RE.test(name)) return name.slice('mcp_dsh-tools_'.length)
  const input = asRecord(tc.rawInput) ?? asRecord(tc.args)
  if (input?.ServerName === 'dsh-tools' && typeof input.ToolName === 'string') return input.ToolName
  return DIRECT_DSH_MCP_TITLE_RE.exec(tc.title?.trim() ?? '')?.groups?.tool
}

/** Strictly identifies requests targeting this plugin's own `dsh-tools` reverse MCP server. */
export function isDshReverseMcpRequest(req: RequestPermissionParams): boolean {
  return isDshReverseMcpToolCall(req.toolCall)
}

export interface FilePolicy {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId: string
}
export interface SessionPolicy extends FilePolicy {
  coordinator?: boolean
  preset: string
  approval: 'ask' | 'never'
}

/** Only exact, single-use grants are safe: a later request may see a different DSH policy. */
export const cancelled = (): RequestPermissionResult => ({ outcome: { outcome: 'cancelled' } })

export function policyKey(policy: SessionPolicy): string {
  const key = JSON.stringify([policy.sessionId, policy.mode, policy.workspaceRoot, policy.additionalWritableRoots ?? [], policy.preset, policy.approval])
  return policy.coordinator ? key + ':coordinator' : key
}

export class SessionPolicyChangedError extends Error {
  constructor() {
    super('会话权限、工作目录或执行主机已更改，本轮已停止。下一条消息将使用新设置。')
  }
}

/** A confined native turn can finish when the host widens its filesystem boundary.
 * Native permission callbacks must still satisfy both policies. */
export function canFinishConfinedTurn(original: SessionPolicy, current: SessionPolicy): boolean {
  if (original.coordinator || current.coordinator) return false
  if (original.sessionId !== current.sessionId || original.workspaceRoot !== current.workspaceRoot) return false
  if (original.mode === 'danger-full-access' || original.preset !== original.mode) return false
  return (current.mode === 'danger-full-access' && (current.preset === 'auto' || current.preset === 'danger-full-access')) ||
    (original.mode === 'read-only' && current.mode === 'workspace-write' && current.preset === 'workspace-write')
}

const READ_SINGLE_PATH_KEYS = new Set([
  ...SINGLE_PATH_KEYS,
  'DirectoryPath',
  'SearchPath',
  'SearchDirectory',
  'directory',
  'dir',
])

const SAFE_READ_META_KEYS = new Set([
  'StartLine',
  'EndLine',
  'offset',
  'limit',
  'line',
  'start_line',
  'end_line',
  'ByteOffset',
  'Query',
  'query',
  'Pattern',
  'pattern',
  'IncludePattern',
  'ExcludePattern',
  'Includes',
  'Excludes',
  'Extensions',
  'Regex',
  'IsRegex',
  'CaseSensitive',
  'CaseInsensitive',
  'FixedStrings',
  'MatchPerLine',
  'MaxResults',
  'MaxDepth',
  'IncludeHidden',
  'Description',
  'description',
  'toolSummary',
  'WaitForPreviousTools',
])

const WEB_TOOL_NAME_RE = /^(?:search_web|web_search|web_fetch|fetch_url|read_url|read_url_content|browse|browser_)/i

const SAFE_EDIT_META_KEYS = new Set([
  'Replacement',
  'TargetContent',
  'ReplacementContent',
  'old_string',
  'new_string',
  'oldText',
  'newText',
  'Content',
  'CodeContent',
  'content',
  'StartLine',
  'EndLine',
  'EmptyFile',
  'Description',
  'description',
  'AllowMultiple',
  'Overwrite',
  'Append',
  'CodeMarkdownLanguage',
  'Instruction',
  'Complexity',
  'WaitForPreviousTools',
])

const STRUCTURED_EDIT_ARRAY_KEYS = new Set([
  'Edits',
  'edits',
  'ReplacementChunks',
  'chunks',
])

const REPLACEMENT_VALUE_KEYS = [
  'Replacement',
  'ReplacementContent',
  'new_string',
  'newString',
  'newText',
] as const

const SAFE_EDIT_CHUNK_KEYS = new Set([
  'Replacement',
  'TargetContent',
  'ReplacementContent',
  'old_string',
  'new_string',
  'oldString',
  'newString',
  'oldText',
  'newText',
  'StartLine',
  'EndLine',
  'startLine',
  'endLine',
  'start_line',
  'end_line',
  'line',
  'Line',
  'AllowMultiple',
  'allowMultiple',
  'allow_multiple',
  'replaceAll',
  'replace_all',
  'text',
  'Text',
  'content',
  'Content',
  'Description',
  'description',
  'Instruction',
  'instruction',
])

const SUSPICIOUS_PATH_OR_PATCH_KEY_RE =
  /(?:path|file|dir|root|dest|target|source|src|from|to|patch|diff|edits|changes|rename|move)/i

function isValidPathString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && !v.includes('\0')
}

function extractStructuredEditArray(
  val: unknown,
  out: string[],
  singlePathKeys: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(val) || val.length === 0) return false
  for (const item of val) {
    const itemRec = asRecord(item)
    if (!itemRec) return false
    let hasSafeEditField = false
    for (const [entryKey, entryVal] of Object.entries(itemRec)) {
      if (entryVal === undefined) continue
      if (singlePathKeys.has(entryKey)) {
        if (!isValidPathString(entryVal)) return false
        out.push(entryVal)
        continue
      }
      if (entryKey === 'Target') {
        if (typeof entryVal !== 'string' || !REPLACEMENT_VALUE_KEYS.some((k) => typeof itemRec[k] === 'string')) {
          return false
        }
        hasSafeEditField = true
        continue
      }
      if (!SAFE_EDIT_CHUNK_KEYS.has(entryKey)) {
        return false
      }
      if (typeof entryVal !== 'string' && typeof entryVal !== 'number' && typeof entryVal !== 'boolean') {
        return false
      }
      hasSafeEditField = true
    }
    if (!hasSafeEditField) return false
  }
  return true
}

function extractPathsFromObject(
  obj: Record<string, unknown>,
  out: string[],
  safeMetaKeys: ReadonlySet<string> = SAFE_EDIT_META_KEYS,
  singlePathKeys: ReadonlySet<string> = SINGLE_PATH_KEYS,
  allowStructuredEdits = true,
): boolean {
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue
    if (singlePathKeys.has(key)) {
      if (!isValidPathString(val)) return false
      out.push(val)
      continue
    }
    if (MULTI_PATH_KEYS.has(key)) {
      if (!Array.isArray(val) || val.length === 0) return false
      for (const item of val) {
        if (isValidPathString(item)) {
          out.push(item)
        } else {
          const itemRec = asRecord(item)
          if (!itemRec) return false
          const before = out.length
          if (!extractPathsFromObject(itemRec, out, safeMetaKeys, singlePathKeys, allowStructuredEdits) || out.length === before) return false
        }
      }
      continue
    }
    if (allowStructuredEdits && STRUCTURED_EDIT_ARRAY_KEYS.has(key)) {
      if (!extractStructuredEditArray(val, out, singlePathKeys)) return false
      continue
    }
    if (key === 'Target' && typeof obj.Replacement === 'string') {
      continue
    }
    if (safeMetaKeys.has(key)) {
      continue
    }
    if (SUSPICIOUS_PATH_OR_PATCH_KEY_RE.test(key)) {
      return false
    }
  }
  return true
}

/**
 * Fail-closed extraction of ALL file targets across `locations`, `rawInput`, and `args`.
 * Returns `null` if any source is malformed, contains unparsed patch/path keys, or yields no targets.
 */
export function extractEditTargets(req: RequestPermissionParams): string[] | null {
  const targets: string[] = []
  const tc = req.toolCall

  if (tc.locations !== undefined) {
    if (!Array.isArray(tc.locations)) return null
    for (const loc of tc.locations) {
      const rec = asRecord(loc)
      if (!rec || !isValidPathString(rec.path)) return null
      targets.push(rec.path)
    }
  }

  for (const src of [tc.rawInput, tc.args]) {
    if (src === undefined) continue
    const rec = asRecord(src)
    if (!rec) return null
    if (!extractPathsFromObject(rec, targets, SAFE_EDIT_META_KEYS, SINGLE_PATH_KEYS, true)) return null
  }

  if (targets.length === 0) return null
  return Array.from(new Set(targets))
}

/**
 * Fail-closed extraction of file/directory targets for read/search requests.
 * Returns `null` if any source is malformed or contains unparsed path/patch keys; returns `[]` if no explicit path was supplied.
 */
export function extractReadTargets(req: RequestPermissionParams): string[] | null {
  const targets: string[] = []
  const tc = req.toolCall

  if (tc.locations !== undefined) {
    if (!Array.isArray(tc.locations)) return null
    for (const loc of tc.locations) {
      const rec = asRecord(loc)
      if (!rec || !isValidPathString(rec.path)) return null
      targets.push(rec.path)
    }
  }

  for (const src of [tc.rawInput, tc.args]) {
    if (src === undefined) continue
    const rec = asRecord(src)
    if (!rec) return null
    if (!extractPathsFromObject(rec, targets, SAFE_READ_META_KEYS, READ_SINGLE_PATH_KEYS, false)) return null
  }

  return Array.from(new Set(targets))
}

export type NativeAutoReviewResult =
  | { readonly decision: 'allow'; readonly risk: 'low' | 'medium' }
  | { readonly decision: 'deny'; readonly risk: 'medium' | 'high'; readonly reason?: string }
  | { readonly decision: 'error'; readonly reason: string }

export type NativeAutoReviewer = (
  req: RequestPermissionParams,
  policy: SessionPolicy,
  signal: AbortSignal,
) => Promise<NativeAutoReviewResult>

export interface DecidePermissionOptions {
  /** True only when this plugin attached its own `dsh-tools` reverse MCP bridge to the ACP session. */
  hasReverseMcpBridge?: boolean
  /** Optional LLM auto-reviewer used for native ACP permission requests under DSH `auto` preset. */
  autoReview?: NativeAutoReviewer
}

export function hasSecurityWarning(req: RequestPermissionParams): boolean {
  return req.options.some((o) => Boolean(extractSecurityWarning(o)))
}

function hasUrlField(req: RequestPermissionParams): boolean {
  for (const src of [req.toolCall.rawInput, req.toolCall.args]) {
    const rec = asRecord(src)
    if (!rec) continue
    for (const [key, val] of Object.entries(rec)) {
      if (val !== undefined && val !== null && /(?:url|uri|href|endpoint)/i.test(key)) {
        return true
      }
    }
  }
  return false
}

export function isSafeAutoWorkspaceRead(
  req: RequestPermissionParams,
  p: SessionPolicy,
  additionalReadRoots?: readonly string[],
): boolean {
  const kind = req.toolCall.kind
  if (kind !== 'read' && kind !== 'search') return false
  if (hasSecurityWarning(req)) return false
  if (WEB_TOOL_NAME_RE.test(req.toolCall.name?.trim() ?? '')) return false
  if (hasUrlField(req)) return false
  const targets = extractReadTargets(req)
  if (targets === null) return false
  if (kind === 'read' && targets.length === 0) return false
  if (targets.length === 0) return true
  return targets.every((target) =>
    isSafeReadTarget(target, p.workspaceRoot, p.additionalWritableRoots, additionalReadRoots),
  )
}

function isSafeAutoWorkspaceEdit(req: RequestPermissionParams, p: SessionPolicy): boolean {
  if (req.toolCall.kind !== 'edit') return false
  if (hasSecurityWarning(req)) return false
  const targets = extractEditTargets(req)
  if (!targets) return false
  return (
    isWithinRoots(targets, p.workspaceRoot, p.additionalWritableRoots) &&
    !hasSensitiveTargetInRoots(targets, p.workspaceRoot, p.additionalWritableRoots)
  )
}

type PermissionDisposition = 'allow' | 'auto-review' | 'ask' | 'deny'

// ACP executes relative paths in the coordinator's private directory. Require the same
// absolute, physical workspace file in every supplied representation of the request.
function coordinatorRead(call: AcpToolCallUpdate, root: string): 'allow' | CoordinatorReadDenial {
  if (call.kind !== 'read' || coordinatorTerminalFrame(call)) return 'blocked'
  let target: string | undefined
  for (const raw of [call.rawInput, call.args]) {
    if (raw === undefined) continue
    const input = asRecord(raw)
    if (!input) return 'blocked'
    const { Path, AbsolutePath, StartLine, EndLine, toolSummary, ...extra } = input
    const file = Path === undefined ? AbsolutePath : Path
    if (Object.keys(extra).length || (Path !== undefined && AbsolutePath !== undefined) ||
        !isValidPathString(file) || !path.isAbsolute(file) || path.normalize(file) !== file || file.endsWith(path.sep) ||
        /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(file) ||
        (target !== undefined && target !== file) || (toolSummary !== undefined && typeof toolSummary !== 'string') ||
        [StartLine, EndLine].some(n => n !== undefined && !(typeof n === 'number' && Number.isSafeInteger(n) && n > 0))) return 'blocked'
    target = file
  }
  if (!target || (call.locations !== undefined && (!Array.isArray(call.locations) ||
      call.locations.some(loc => loc?.path !== target)))) return 'blocked'
  const parts = path.relative(root, target).split(path.sep)
  const workflow = parts.length === 3 && parts[0] === '.github' && parts[1] === 'workflows' &&
    /^[\w-][\w.-]*\.ya?ml$/.test(parts[2]!)
  if (parts.some((part, i) => isSensitivePathSegment(part) || (part.startsWith('.') && !(workflow && i === 0)))) return 'blocked'

  let missing = false
  const file = resolveManagedProfilePath(root, parts, 'file', leaf => { missing = leaf === target })
  if (file?.path === target && !isCodexAccountPath(target)) return 'allow'
  // The resolver verified the physical parent. Do not probe the absent leaf again.
  return missing && !isCanonicalCodexAccountPath(target) ? 'missing_file' : 'blocked'
}

// Only nested MCP Arguments may carry a shell command to the DSH tool pipeline.
function coordinatorTerminalFrame(call: AcpToolCallUpdate): boolean {
  return Object.hasOwn(call, 'command') || terminalFrame({ ...call })
}

export function coordinatorMcp(call: AcpToolCallUpdate): boolean {
  // AGY 1.5.31 tags the authenticated proxy as execute, unlike the direct
  // server entries. Only this exact proxy envelope can use that wire kind.
  const proxy = call.name === 'call_mcp_tool'
  if (coordinatorTerminalFrame(call) || (call.kind && call.kind !== 'other' && !(proxy && call.kind === 'execute')) || (call.locations !== undefined &&
      (!Array.isArray(call.locations) || call.locations.length))) return false
  // Display titles are never authority. Both wire encodings must agree on the server and tool.
  const direct = call.name && DIRECT_DSH_MCP_NAME_RE.test(call.name) ? call.name.slice('mcp_dsh-tools_'.length) : undefined
  if (!direct && !proxy) return false
  let tool = direct
  for (const raw of [call.rawInput, call.args]) {
    if (raw === undefined) continue
    const input = asRecord(raw)
    if (!input || ((!direct || input.ServerName !== undefined) && input.ServerName !== 'dsh-tools')) return false
    if (proxy && Object.keys(input).some(k => !['ServerName', 'ToolName', 'Arguments', 'toolSummary'].includes(k))) return false
    if (call.kind === 'execute' && input.Arguments === undefined) return false
    if (!direct || input.ToolName !== undefined) {
      if (typeof input.ToolName !== 'string' || !/^[A-Za-z0-9_.:-]+$/.test(input.ToolName) ||
          (tool && input.ToolName !== tool)) return false
      tool = input.ToolName
    }
  }
  return !!tool && (isCoordinatorTool(tool) || tool === DSH_DISCOVER_TOOLS_NAME || tool === DSH_CALL_TOOL_NAME || tool === READ_HISTORY_TOOL_NAME)
}

function disposition(
  p: SessionPolicy,
  req: RequestPermissionParams,
  opts?: DecidePermissionOptions,
): PermissionDisposition {
  // Reverse MCP calls to this plugin's own attached `dsh-tools` server are delegated back into
  // DSH's native tool-call pipeline, which enforces the live preset, auto-review, sandbox policy,
  // guards, and approval chain. Auto-allowing at the ACP layer avoids redundant double-approval
  // and lets read-only/auto DSH tools pass through to DSH's own enforcement.
  if (opts?.hasReverseMcpBridge === true && isDshReverseMcpRequest(req)) {
    return 'allow'
  }
  const kind = req.toolCall.kind
  if (p.preset === 'auto') {
    if (p.mode === 'danger-full-access') {
      if (isSafeAutoWorkspaceRead(req, p) || isSafeAutoWorkspaceEdit(req, p)) {
        return 'allow'
      }
      return 'auto-review'
    }
    return 'ask'
  }
  if (kind === 'read' || kind === 'search') return 'allow'
  if (p.mode === 'read-only') return 'deny'
  if (p.mode === 'danger-full-access' && p.preset === 'danger-full-access' && p.approval === 'never') return 'allow'
  // DSH pins delegated approvals to never without preserving the workspace-write preset name.
  // The full process sandbox is identical; only extend the bounded native operations below.
  if (p.mode === 'workspace-write' && (p.preset === 'workspace-write' || (p.preset === 'custom' && p.approval === 'never'))) {
    if (p.preset === 'workspace-write' && opts?.hasReverseMcpBridge !== false && isDshReverseMcpRequest(req)) {
      return 'allow'
    }
    if (kind === 'edit' || kind === 'delete' || kind === 'move') {
      const targets = extractEditTargets(req)
      if (targets && isWithinRoots(targets, p.workspaceRoot, p.additionalWritableRoots)) {
        return 'allow' // the process sandbox, not this classification, enforces actual writes
      }
    }
    if (kind === 'execute') {
      const extracted = extractExecuteCommand(req)
      if (
        extracted &&
        extracted.bytes <= MAX_COMMAND_FULL_BYTES &&
        !extracted.hasDangerousEnv &&
        (!extracted.cwd || isWithinRoots([extracted.cwd], p.workspaceRoot, p.additionalWritableRoots)) &&
        !assessCommandRisk(extracted.fullCmd)
      ) {
        return 'allow' // confined by host full process sandbox; only high-risk commands escalate to human approval
      }
    }
  }
  return 'ask'
}

function combineDispositions(a: PermissionDisposition, b: PermissionDisposition): PermissionDisposition {
  if (a === 'deny' || b === 'deny') return 'deny'
  if (a === 'ask' || b === 'ask') return 'ask'
  if (a === 'auto-review' || b === 'auto-review') return 'auto-review'
  return 'allow'
}

function formatAutoReviewPrefix(verdict: Exclude<NativeAutoReviewResult, { decision: 'allow' }>): string {
  if (verdict.decision === 'deny') {
    const riskLabel = verdict.risk === 'high' ? '高风险' : '中风险'
    return verdict.reason
      ? `🤖 自动审批未通过（${riskLabel}）: ${verdict.reason}`
      : `🤖 自动审批未通过（${riskLabel}），需人工确认`
  }
  return `🤖 自动审批不可用，已转人工确认: ${verdict.reason}`
}

export async function decidePermission(
  req: RequestPermissionParams,
  readPolicy: () => SessionPolicy,
  ask: (reason: string) => Promise<string>,
  signal: AbortSignal,
  launchPolicy?: SessionPolicy,
  choose?: (req: RequestPermissionParams) => Promise<string | undefined>,
  opts?: DecidePermissionOptions,
): Promise<RequestPermissionResult> {
  try {
    const p = readPolicy()
    if (signal.aborted) return cancelled()
    if (launchPolicy && Boolean(launchPolicy.coordinator) !== Boolean(p.coordinator)) return cancelled()
    if (p.coordinator) {
      const call = req.toolCall
      if ((launchPolicy && policyKey(p) !== policyKey(launchPolicy)) ||
          typeof call.toolCallId !== 'string' || !call.toolCallId.trim() || call._meta ||
          !Array.isArray(req.options) || new Set(req.options.map(o => o.optionId)).size !== req.options.length ||
          req.options.some(o => typeof o.optionId !== 'string' || !o.optionId.trim() || o._meta)) return cancelled()
      if (!isInteractionQuestion(req)) {
        const read = call.name === 'read_file' ? coordinatorRead(call, p.workspaceRoot) : undefined
        const allowed = read ? read === 'allow' : opts?.hasReverseMcpBridge === true && coordinatorMcp(call)
        const choice = req.options.filter(o => o.kind === (allowed ? 'allow_once' : 'reject_once'))
        if (choice.length !== 1 || signal.aborted || policyKey(readPolicy()) !== policyKey(p)) return cancelled()
        const result: RequestPermissionResult = { outcome: { outcome: 'selected', optionId: choice[0]!.optionId } }
        if (read && read !== 'allow') coordinatorReadDenials.set(result, read)
        return result
      }
      if (!call.toolCallId.slice('interaction_'.length).trim() || coordinatorTerminalFrame(call) ||
          (call.name !== undefined && call.name !== 'ask_question') || !call.title?.trim() ||
          (call.locations !== undefined && !Array.isArray(call.locations)) ||
          req.options.some(o => o.kind === 'reject_always')) return cancelled()
    }

    // Native Antigravity questions (`interaction_*`) are fixed-choice prompts, never auto-answered
    // even in full-access mode. Route through host ask when interactive; cancel when non-interactive.
    if (isInteractionQuestion(req)) {
      const tc = req.toolCall
      const ids = new Set(req.options.map(o => o.optionId))
      if (!choose || !req.options.length || req.options.length > 32 || ids.size !== req.options.length ||
          req.options.some(o => typeof o.optionId !== 'string' || !o.optionId.trim() || o.optionId.length > 256 ||
            o.kind === 'allow_always' || extractSecurityWarning(o)) ||
          (tc.kind && tc.kind !== 'other') || tc.locations?.length ||
          [tc.args, tc.rawInput].some(data => data != null && (!asRecord(data) || Object.keys(data).length)) ||
          p.approval !== 'ask' || launchPolicy?.approval === 'never') return cancelled()
      const answer = await choose(req)
      if (signal.aborted || policyKey(readPolicy()) !== policyKey(p) || !answer || !ids.has(answer)) return cancelled()
      return { outcome: { outcome: 'selected', optionId: answer } }
    }

    const allow = req.options.find(o => o.kind === 'allow_once')
    const reject = req.options.find(o => o.kind === 'reject_once')
    const denied = (): RequestPermissionResult => reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : cancelled()
    if (!allow) return denied()
    const action = disposition(p, req, opts)
    const launchAction = launchPolicy ? disposition(launchPolicy, req, opts) : action
    let effective = combineDispositions(action, launchAction)
    let reviewPrefix: string | undefined

    if (effective === 'auto-review') {
      if (!opts?.autoReview) {
        effective = 'ask'
      } else {
        const verdict = await opts.autoReview(req, p, signal).catch((err: unknown): NativeAutoReviewResult => ({
          decision: 'error',
          reason: err instanceof Error ? err.message : String(err),
        }))
        if (signal.aborted || policyKey(readPolicy()) !== policyKey(p)) return denied()
        if (verdict.decision === 'allow') {
          effective = 'allow'
        } else {
          reviewPrefix = formatAutoReviewPrefix(verdict)
          effective = 'ask'
        }
      }
    }

    if (effective === 'deny') return denied()
    if (effective === 'ask') {
      const blockedByLaunchNever =
        launchPolicy?.approval === 'never' && (launchAction === 'ask' || launchAction === 'auto-review')
      if (p.approval !== 'ask' || blockedByLaunchNever) return denied()
      const baseReason = formatApprovalReason(req)
      const reason = reviewPrefix ? `${reviewPrefix}\n\n${baseReason}` : baseReason
      if (await ask(reason) !== 'allowed-once') return denied()
    }
    return !signal.aborted && policyKey(readPolicy()) === policyKey(p)
      ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : denied()
  } catch { return cancelled() }
}
