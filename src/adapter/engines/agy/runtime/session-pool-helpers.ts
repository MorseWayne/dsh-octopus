import type { AgentConfinement } from '../../../sandbox/types.ts'
import { AccountModelUnsupportedError, type AgyTimingPhase, type DelegatedApprovalPolicy } from '../../../../core/agent-adapter.ts'
import { classifyAccountVerificationError, formatAccountVerificationReason, isAccountVerificationError } from '../../../../core/agy-account-verification.ts'
import { isGeoUnsupportedError } from '../../../../core/agy-geo.ts'
import { sanitizeDiagnosticText } from '../../../../core/agy-sanitize.ts'
import type {
  AccountLoginSessionSnapshot,
  AccountProvider,
  AcpModelOption,
  EnvironmentSnapshot,
  McpBridgeSnapshot,
  McpToolCatalogSnapshot,
  PersistedConfigPatch,
  PluginConfig,
  UsageTotals,
} from '../../../../core/agy-types.ts'
import type { CoordinatorBridgePlan, McpToolView } from '../../../../core/agy-mcp-step.ts'
import type { LocalAgentImageAttachment } from '../../../../core/local-agent-runs.ts'
import { AcpProcessExitError, AcpRpcError, AcpTimeoutError } from '../../../acp/client.ts'
import type {
  AcpConfigOption,
  AcpMcpServerSpec,
  InitializeResult,
  PromptContentBlock,
  RequestPermissionParams,
  RequestPermissionResult,
  SessionLoadResult,
  SessionNewResult,
  SessionResumeResult,
  SessionUpdatePayload,
} from '../../../acp/protocol.ts'
import { isTosViolationError } from './account-pool.ts'
import { selectOption, type ModelCatalog } from './model-catalog.ts'
import type { DecidePermissionOptions, FilePolicy, SessionPolicy } from './permission-manager.ts'
import type { SessionIndex } from './session-index.ts'
import type { UsageStore } from './usage-store.ts'

// Estimate for the UI only. ACP reports the model window, not the CLI's
// compaction threshold. Unknown launch environments must keep the raw value.
export function estimatedAgyBudget(model: string, size: unknown, override: boolean | undefined) {
  if (override === false && size === 1_048_576 && /^gemini-4-neon(?:-(?:low|medium|high|xhigh))?$/.test(model))
    return 512_000
}

export interface DelegatedPermissions {
  approvalPolicy?: DelegatedApprovalPolicy
  bridgeServerName?: string
  bridgeTools?: readonly string[] | undefined
  additionalReadRoots?: readonly string[] | undefined
  hostFullAccess?: boolean | undefined
}

export interface DelegatedTurnOptions extends DelegatedPermissions {
  onUsage?: (usage: Record<string, number>) => void
  onPhase?: (phase: AgyTimingPhase) => void
  images?: LocalAgentImageAttachment[]
  onSessionReady?: (sessionId: string, cliVersion?: string) => void
  observeToolRequest?: (call: RequestPermissionParams['toolCall']) => void
  onPolicyDenial?: (detail: { sequence: number; tool: string; reason: string }) => void
  timeoutMs?: number
  validate?(outcome?: 'native_project_limit'): void
  effort?: string
  resumeThreadId?: string
  requireOriginalThread?: boolean
  fallbackPrompt?: string
  resolveFallbackPrompt?: () => Promise<string>
  mcpServers?: (http: boolean) => AcpMcpServerSpec[]
  onUpdate?: (update: SessionUpdatePayload) => void
}

export class UnsupportedModelError extends AccountModelUnsupportedError {
  readonly stage?: string
  constructor(
    accountId: string,
    model: string,
    message = `ACP account ${accountId} did not advertise model ${model}`,
    stage?: string,
  ) {
    super(accountId, model, message, stage === 'account-specific model selection')
    if (stage) this.stage = stage
    this.name = 'UnsupportedModelError'
  }
}

export interface ManagedAcpSession {
  models: AcpModelOption[]
  modelRoutes: ModelCatalog['routes']
  dshSessionKey: string
  acpSessionId: string
  accountId: string
  cwd: string
  currentModel: string
  /** Requested model ID used by account routing; upstream may expose a different canonical ID. */
  routingModel?: string
  currentEffort: string
  currentMode: string
  title?: string | undefined
  resumed?: boolean
  resumedVia?: 'resume' | 'load'
  mcpTransport?: 'http' | 'stdio' | 'none'
  promptCapabilities?: {
    image?: boolean
    audio?: boolean
    embeddedContext?: boolean
  }
  configOptions: AcpConfigOption[]
  hasMcpServers?: boolean
  declarationSignature?: string
  supportsSystemPromptAppend?: boolean
  appliedSystemHash?: string | null | undefined
  appliedSystemText?: string | null | undefined
  appliedSystemBlockHashes?: string[] | null | undefined
  appliedSystemSectionHashes?: Record<string, string> | null | undefined
  appliedCompactionId?: string | null | undefined
  contextUsed: number | null
  contextSize: number
  compactOverride?: boolean
  lastActiveAt: number
}

export interface AuxiliaryPromptParams {
  purpose?: string | undefined
  sessionKey?: string | undefined
  model?: string | undefined
  effort?: string | undefined
  /** When true and `effort` is not specified, pick the model's lowest available `thought_level`. */
  preferLowestEffort?: boolean
  verifySelection?: boolean
  systemPromptAppend: string
  systemFallbackBlock: PromptContentBlock
  prompt: PromptContentBlock[]
  signal?: AbortSignal | undefined
  timeoutMs?: number
  onUpdate?: (update: SessionUpdatePayload) => void
}

export interface CallModelCapabilities {
  model: AcpModelOption
  image: boolean
  contextWindow?: number | undefined
}

export interface SessionPoolDeps {
  confinement?: AgentConfinement | undefined
  stateDir?: string | undefined
  agyStorageDir?: string | undefined
  inheritHostConfig?: (() => boolean) | undefined
  getConfig: () => PluginConfig
  resolveBin: () => string | null
  readPolicy: (key: string) => SessionPolicy
  prepareArgv: (argv: string[], policy: FilePolicy, signal?: AbortSignal) => Promise<string[]>
  onPermission?: ((req: RequestPermissionParams, key: string, signal: AbortSignal, launchPolicy: SessionPolicy, opts?: DecidePermissionOptions) => Promise<RequestPermissionResult>) | undefined
  isMcpBridgeActive?: () => boolean
  getMcpBridgeSnapshot?: () => McpBridgeSnapshot
  getMcpToolCatalog?: () => McpToolCatalogSnapshot | undefined
  getEnvironmentSnapshot?: () => EnvironmentSnapshot
  onAccountVerification?: (accountId: string, result: 'verified' | 'local_only') => void
  getActiveLoginSnapshot?: () => AccountLoginSessionSnapshot | null
  onConfigPatch?: (patch: PersistedConfigPatch) => void | Promise<void>
  onConfigReset?: () => void | Promise<void>
  hasPersistedConfig?: () => boolean
  onSessionClosed?: (key: string) => void
  accountProvider?: AccountProvider
  sessionIndex?: SessionIndex
  usageStore?: UsageStore
  getMcpServers?: (sessionKey: string, opts?: { preferHttp?: boolean; bridgePlan?: CoordinatorBridgePlan; listMcpTools?: McpToolView | undefined }) => Promise<AcpMcpServerSpec[]>
  log?: ((msg: string) => void) | undefined
}

export interface AccountModelCatalog {
  catalog: ModelCatalog
  complete?: boolean
  unsupportedModels?: Set<string>
  /** Selected base models whose live thought selector gave authoritative choices. */
  observedEfforts?: Map<string, ReadonlySet<string>>
  image?: boolean
  windows: Map<string, number>
}

export type CatalogRefreshSource = 'menu' | 'request' | 'runtime' | 'retry'
export type CatalogProbeSource = CatalogRefreshSource | 'manual' | 'account-verification' | 'enterprise-login'

export const CATALOG_TTL_MS = 5 * 60_000
// 菜单只展示模型；较短的请求预检时效不受这个展示窗口影响。
export const CATALOG_MENU_TTL_MS = 30 * 60_000

export interface MenuObservation {
  catalog: ModelCatalog
  expiresAt: number
  menuRefreshAt: number
  initResult?: InitializeResult | undefined
  tier: string | null
}

export interface TurnPermissions {
  requests: number
  pending: Set<string>
  granted: Set<string>
  interruptedBeforeGrant?: string | undefined
}

export function emptyUsageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0 }
}

export function isNoHealthyAccounts(err: unknown): boolean {
  return err instanceof Error && /^No healthy accounts available\b/i.test(err.message)
}

export function canReplaceUnrestorableSession(err: unknown): boolean {
  if (!(err instanceof AcpRpcError) || isTosViolationError(err) || isAccountVerificationError(err) || isGeoUnsupportedError(err)) return false
  // JSON-RPC method not found, or the peer explicitly says the native session is absent.
  // In particular, process exits, timeouts, internal errors and EROFS are not evidence of loss.
  return err.code === -32601 ||
    (err.code === -32002 && /^ACP RPC error \(-32002\): (?:session not found|unknown session)(?:\s*[:.]|$)/i.test(err.message))
}

export function canFallbackFromResumeToLoad(err: unknown): boolean {
  if (!(err instanceof AcpRpcError) || isTosViolationError(err) || isAccountVerificationError(err) || isGeoUnsupportedError(err)) return false
  // agy `session/resume` checks only its local summary store and returns -32603 directing callers
  // to retry via `session/load`, which checks trajectory storage and distinguishes missing (-32002)
  // from operational failures (such as EROFS).
  return err.code === -32603 &&
    /^ACP RPC error \(-32603\): Failed to read session [^\r\n]+;\s*retry,\s*or load it with session\/load\b/i.test(err.message)
}

export function restoredSessionResult(result: SessionLoadResult | SessionResumeResult, sessionId: string): SessionNewResult {
  if (result.sessionId !== undefined && result.sessionId !== sessionId) {
    throw new Error('ACP recovery returned a different session ID; the original binding was preserved')
  }
  return { ...result, sessionId }
}

export function findCurrentOption(options: AcpConfigOption[], id: string): string | undefined {
  return selectOption(options, id)?.currentValue
}

export function withModelSelector(options: AcpConfigOption[], previous: AcpConfigOption | undefined, selected: string): AcpConfigOption[] {
  if (!previous) return options
  const next = selectOption(options, 'model')
  if (!next) return [...options, { ...previous, currentValue: selected }]
  if (!next.options && next.id === previous.id) {
    return options.map(option => option === next ? { ...next, options: previous.options } : option)
  }
  return options
}

export function formatCatalogProbeError(err: unknown): string {
  if (isTosViolationError(err)) {
    return '[风控熔断] 账号触发上游服务条款/账号风控限制（TOS_VIOLATION），已本地隔离并暂停自动重试与切号；请核查账号状态后再手动解除隔离。'
  }
  const verificationKind = classifyAccountVerificationError(err)
  if (verificationKind) {
    return `[需验证账号] ${formatAccountVerificationReason(verificationKind)}；已暂停该账号自动轮换，不影响其他正常账号。`
  }
  if (isGeoUnsupportedError(err)) {
    return `Google 拒绝了本次模型目录请求：${sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 220)}`
  }
  if (err instanceof AcpTimeoutError) {
    return err.stderrTail
      ? `ACP 模型目录探测超时，请检查 agy CLI 登录状态或网络连接（${err.stderrTail}）`
      : 'ACP 模型目录探测超时，请检查 agy CLI 登录状态或网络连接。'
  }
  if (err instanceof AcpProcessExitError) {
    if (err.causeError && /ENOENT/i.test(err.causeError)) {
      return '未找到 agy 可执行文件，请检查 PATH 或插件配置中的 agyBin 路径。'
    }
    if (err.causeError) {
      return `ACP 模型目录探测启动失败：${sanitizeDiagnosticText(err.causeError, 160)}`
    }
    const base = `ACP 模型目录探测进程异常退出（code=${String(err.code)}, signal=${String(err.signal)}）`
    return err.stderrTail ? `${base}：${err.stderrTail}` : base
  }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  if (/binary not found|ENOENT/i.test(msg)) {
    return '未找到 agy 可执行文件，请检查 PATH 或插件配置中的 agyBin 路径。'
  }
  if (/refusing unconfined startup/i.test(msg)) {
    return '宿主只读沙箱不可用（未满足完整受限约束），已拒绝无沙箱探测模型目录。'
  }
  if (/empty ACP model catalog/i.test(msg)) {
    return 'agy 返回了空的 ACP 模型目录，请检查当前账号登录状态。'
  }
  const safe = sanitizeDiagnosticText(msg, 200)
  return safe ? `ACP 模型目录探测失败：${safe}` : 'ACP 模型目录探测失败；请检查 agy 登录状态和只读探测环境。'
}
