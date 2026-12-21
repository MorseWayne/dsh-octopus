import type { McpToolPolicyConfig, ToolExposureMode, ToolGroupId } from './agy-mcp-tool-policy.ts'

export const PROVIDER_ID = 'antigravity-acp'
export const AGY_DISPLAY_NAME = 'DSH Octopus · Antigravity (AGY)'
export const MIRROR_TOOL_NAME = 'octopus_agy_tool'
export const LEGACY_MIRROR_TOOL_NAME = 'agy_acp_tool'
// Use both names for history and isolation. Only MIRROR_TOOL_NAME is executable.
export const MIRROR_TOOL_NAMES = Object.freeze([MIRROR_TOOL_NAME, LEGACY_MIRROR_TOOL_NAME] as const)
export function isMirrorToolName(name: unknown): name is typeof MIRROR_TOOL_NAMES[number] {
  return name === MIRROR_TOOL_NAME || name === LEGACY_MIRROR_TOOL_NAME
}

export const READ_HISTORY_TOOL_NAME = 'agy_read_history'
export function isAgyInternalTool(name: string): boolean {
  return isMirrorToolName(name) || name === READ_HISTORY_TOOL_NAME
}

export const WRAPPER_TOOL_NAME = 'run_code'
export const LOW_QUOTA_THRESHOLD = 0.15

export type ModelFamily = 'gemini-pro' | 'gemini-flash' | 'claude' | 'gpt' | 'other'

export type AccountRouteFallback = 'auto' | 'strict'
export interface AccountRouteRule {
  accountId: string
  fallback?: AccountRouteFallback
}
export interface ModelAccountRoutingConfig {
  families?: Partial<Record<ModelFamily, AccountRouteRule>>
  models?: Record<string, AccountRouteRule>
}

import type { AccountVerificationKind } from './agy-account-verification.ts'

export type AccountSource = 'host' | 'managed'

export type AccountAuthStatus = 'logged_in' | 'not_logged_in' | 'unknown'

export type AccountAuthMethod = 'oauth-personal' | 'oauth-business'
export type AccountVerificationStatus = 'verified' | 'local_only' | 'unverified'
export type GcpLocationOption = 'global' | 'us' | 'eu'

export interface AccountAuthMetadata {
  authMethod?: AccountAuthMethod | undefined
  gcpProjectId?: string | undefined
  gcpLocation?: string | undefined
  userTier?: string | undefined
  tierDisplayName?: string | undefined
  authVerification?: AccountVerificationStatus | undefined
}

export interface ManagedAccountRecord extends AccountAuthMetadata {
  /** Unfinished, default-parameter manual onboarding; cleared on credential takeover. */
  pendingManualAdd?: true | undefined
  authStatus?: AccountAuthStatus | undefined
  email?: string | undefined
  id: string
  label: string
  enabled: boolean
  /** Optional explicit proxy URL (e.g. http://127.0.0.1:7890 or socks5://...). */
  proxyUrl?: string | undefined
  createdAt: number
  updatedAt: number
}

export interface AccountProfileConfig extends AccountAuthMetadata {
  email?: string | undefined
  id: string
  label?: string | undefined
  enabled?: boolean
  /** Isolated HOME / USERPROFILE sandbox directory for this account. */
  homeDir?: string
  /** Optional extra environment variables for this account. */
  env?: Record<string, string> | undefined
  /** Origin of the explicitly configured or console-managed account. */
  source?: AccountSource
  /** Optional explicit proxy URL configured on a managed account. */
  proxyUrl?: string | undefined
}

export interface QuotaBucketState {
  /** Remaining quota fraction in [0, 1]. */
  remainingFraction: number
  /** Unix ms timestamp when this bucket resets, if known. */
  resetAt?: number | undefined
}

export interface FamilyQuotaState {
  fiveHour?: QuotaBucketState | undefined
  sevenDay?: QuotaBucketState | undefined
  cooldownUntil?: number | undefined
  consecutiveFailures: number
}

/** Upstream CLI groups need not match the local scheduler's model families. */
export interface AccountQuotaGroup {
  name: string
  fiveHour?: QuotaBucketState | undefined
  sevenDay?: QuotaBucketState | undefined
}

export interface AccountQuotaSample {
  sampledAt: number
  groups: AccountQuotaGroup[]
  source?: 'direct' | 'cli'
}

export type GeoFenceMode = 'block' | 'strict' | 'warn' | 'off'

export type EgressCheckStatus = 'supported' | 'unsupported' | 'unknown' | 'error'

export interface AccountEgressSnapshot {
  status: EgressCheckStatus
  /** ISO 3166-1 alpha-2 uppercase country/region code, e.g. "US", "JP", "HK"; null when unknown. */
  country: string | null
  /** Masked egress IP (e.g. "203.0.113.*" / "2001:db8::*") to avoid exposing full public IP. */
  ipMasked: string | null
  /** Proxy configuration at the time of the upstream rejection. */
  proxyMode: 'proxy' | 'direct'
  /** The current runtime only reports upstream region rejections (runtime-400). */
  probeSource: string | null
  checkedAt: number
  expiresAt: number
  /** Sanitized concise Chinese explanation (populated when restricted or degraded). */
  reason?: string
}

/** Base selectors observed on this account. Discovery does not guarantee an inference will succeed. */
export interface AccountModelCatalogSnapshot {
  models: AcpModelOption[]
  complete: boolean
  /** Last successful observation, in epoch milliseconds. */
  checkedAt?: number
  failure?: {
    stage: 'startup' | 'auth' | 'session' | 'catalog' | 'account'
    reason: 'timeout' | 'auth' | 'blocked' | 'empty' | 'unselectable' | 'unavailable'
    at: number
  }
}

export interface AccountHealthSnapshot extends AccountAuthMetadata {
  modelCatalog?: AccountModelCatalogSnapshot
  /** Email supplied by the account profile, when available. */
  email?: string | undefined
  isPreferred?: boolean
  isEffectiveActive?: boolean
  egress?: AccountEgressSnapshot
  quota?: AccountQuotaSample | undefined
  quotaRefreshUnavailable?: string | undefined
  tosBlocked?: boolean
  tosBlockedAt?: number | undefined
  tosBlockedReason?: string | undefined
  verificationRequired?: boolean
  verificationKind?: AccountVerificationKind | undefined
  verificationBlockedAt?: number | undefined
  verificationReason?: string | undefined
  id: string
  label: string
  enabled: boolean
  hasSandboxHome: boolean
  source?: AccountSource
  authStatus?: AccountAuthStatus | undefined
  /** Redacted proxy summary (`scheme://host:port`) without credentials. */
  proxyDisplay?: string | undefined
  /** Whether a proxy URL is explicitly configured on this managed account. */
  hasProxy?: boolean
  /** Whether this account can be edited/deleted via the console UI. */
  editable?: boolean
  /** Whether this account supports in-panel interactive Google login (`agy acp --login`). */
  canInteractiveLogin?: boolean
  activeLeases: number
  families: Partial<Record<ModelFamily, FamilyQuotaState>>
  lastError: string | null
  lastUsedAt: number | null
}

export interface EnvironmentCheckItem {
  id: 'binary' | 'sandbox' | 'egress' | 'catalog' | 'persistence'
  level: 'pass' | 'warn' | 'fail'
  title: string
  detail: string
}

export interface EnvironmentCheckReport {
  ok: boolean
  checkedAt: number
  cliVersion: string | null
  supportsFileCredentials: boolean
  items: EnvironmentCheckItem[]
}

export interface AgyInstallTaskSnapshot {
  state: 'idle' | 'running' | 'succeeded' | 'failed'
  action: 'install' | 'update'
  startedAt?: number
  finishedAt?: number
  message: string
  logs: string[]
  manualCommand: string
}

export interface EnvironmentSnapshot {
  platform: string
  agyFound: boolean
  agyBinPath: string | null
  agyVersion: string | null
  supportsFileCredentials?: boolean
  manualInstallCommand: string
  installTask?: AgyInstallTaskSnapshot
  lastCheck?: EnvironmentCheckReport
}

export type LoginTerminalKey = 'up' | 'down' | 'enter'

export interface AccountLoginSessionSnapshot {
  loginId: string
  accountId: string
  accountLabel: string
  /** True when logging in directly to create & register a new isolated account (no pre-filled form required). */
  isNewAccount?: boolean | undefined
  /** Redacted proxy URL used for this login session, when specified. */
  proxyDisplay?: string | undefined
  authMethod?: AccountAuthMethod | undefined
  /** Private capability response only; never include this view in status/events. */
  terminal?: { rows: string[]; keys: LoginTerminalKey[] }
  state: 'starting' | 'awaiting_terminal' | 'awaiting_code' | 'exchanging' | 'awaiting_subscription' | 'awaiting_project' | 'awaiting_self_assign' | 'verifying' | 'succeeded' | 'failed' | 'cancelled'
  stepVersion?: number | undefined
  subscriptions?: Array<{ id: string; label: string; projectId?: string; location?: string; detail?: string }>
  canEnterProjectManually?: boolean
  selfAssignPrompt?: string
  manualCommand?: string | undefined
  gcpProjectId?: string | undefined
  gcpLocation?: string | undefined
  authUrl?: string | undefined
  message: string
  startedAt: number
  expiresAt: number
}

export interface PersistedConfigPatch {
  modelAccountRouting?: ModelAccountRoutingConfig | undefined
  mcpBridge?: boolean | undefined
  mcpExposeOverlappingTools?: boolean | undefined
  mcpToolPolicy?: McpToolPolicyConfig
  quotaAwareScheduling?: boolean
  defaultModel?: string
  defaultEffort?: string
  autoReviewProvider?: string
  autoReviewModel?: string
  autoReviewEffort?: string
  agyBin?: string
  workspaceRoot?: string
  sessionIdleTtlMs?: number
  requestTimeoutMs?: number
  geoFenceMode?: GeoFenceMode | undefined
}

export interface PluginConfig {
  modelAccountRouting?: ModelAccountRoutingConfig | undefined
  enabled: boolean
  agyBin: string
  workspaceRoot: string
  defaultModel: string
  defaultEffort: string
  /** Optional LLM provider ID for DSH Auto review (empty or `antigravity-acp` uses ACP). */
  autoReviewProvider: string
  /** Optional model ID for DSH Auto review (empty follows the active conversation model). */
  autoReviewModel: string
  /** Optional reasoning effort for DSH Auto review (empty auto-selects lowest effort on ACP). */
  autoReviewEffort: string
  sessionIdleTtlMs: number
  requestTimeoutMs: number
  /** Attach session-scoped reverse MCP bridge via ACP session/new. */
  mcpBridge: boolean
  /** Legacy switch: expose DSH base tools that overlap with Antigravity native tools over reverse MCP (default: false). */
  mcpExposeOverlappingTools?: boolean | undefined
  /** Fine-grained reverse MCP tool routing policy (supplement groups, native replacements, per-tool overrides). */
  mcpToolPolicy?: McpToolPolicyConfig
  /** Opt-in: feed sampled account quotas into MultiAccountPool scheduler weights (default: false). */
  quotaAwareScheduling: boolean
  /** Cooldown policy after an upstream location rejection (default: 'block'). */
  geoFenceMode: GeoFenceMode
  /** Optional multi-account pool profiles (Phase 3). */
  accounts: AccountProfileConfig[]
  /** Optional shared directory for cross-process credential slot leases. */
  credentialSlotDir: string
}

export interface ReviewProviderOption {
  id: string
  name: string
}

export interface AcpModelOption {
  value: string
  name: string
  efforts: string[]
  nativeEffort?: string
  /** Fixed-effort compatibility route; only its base belongs in a model picker. */
  variantOf?: string
}

export interface SessionSummary {
  accountId: string
  dshSessionKey: string
  acpSessionId: string
  cwd: string
  currentModel: string
  currentEffort: string
  currentMode: string
  title?: string | undefined
  resumed?: boolean
  resumedVia?: 'resume' | 'load'
  mcpTransport?: 'http' | 'stdio' | 'none'
  contextUsed: number | null
  contextSize: number
  lastActiveAt: number
}

export interface McpToolCatalogEntry {
  name: string
  groupId: ToolGroupId
  kind: 'supplement' | 'replace'
  description: string
  estimatedBytes: number
  effectiveMode: ToolExposureMode
  replacedNative: boolean
  overridden: boolean
}

export interface McpToolCatalogSnapshot {
  tools: McpToolCatalogEntry[]
  eagerCount: number
  lazyCount: number
  offCount: number
  estimatedEagerBytes: number
  budgetBytes: number
  willCompact: boolean
  source: 'live' | 'empty'
}

export interface McpBridgeSnapshot {
  enabled: boolean
  activeBridges: number
  inFlightCalls: number
  totalCalls: number
  failedCalls: number
  transport?: 'http' | 'stdio' | 'mixed'
  lastToolName: string | null
  lastCallAt: number | null
  lastError: string | null
}

export interface AcpCapabilitiesSnapshot {
  resumeSession?: boolean
  loadSession?: boolean
  mcpHttp?: boolean
  image?: boolean
  audio?: boolean
  embeddedContext?: boolean
  systemPromptAppend?: boolean
}

export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
}

export interface UsageCounter extends UsageTotals {
  requests: number
  rateLimited: number
  failed: number
  /** Uncached input + cache reads + cache writes + output (not reasoning). */
  totalTokens: number
}

export interface AccountUsageEntry {
  /** Legacy aggregate with no provable live owner; never join to a current account by ID. */
  historical?: boolean
  accountId: string
  accountLabel?: string
  totals: UsageCounter
  families: Partial<Record<ModelFamily, UsageCounter>>
  lastUsedAt: number | null
}

export type AccountUsageWindowKey = 'today' | 'last7Days' | 'allTime'

export interface AccountUsageWindowSnapshot {
  totals: UsageCounter
  accounts: AccountUsageEntry[]
}

export interface AccountUsageSnapshot extends Record<AccountUsageWindowKey, AccountUsageWindowSnapshot> {
  retentionDays: number
  updatedAt: number
}

export interface StatusSnapshot {
  providerId: string
  /** Node platform of the DSH host, not the browser's platform. */
  serverPlatform?: string | undefined
  enabled: boolean
  connected: boolean
  agentName: string | null
  agentVersion: string | null
  tierName: string | null
  capabilities?: AcpCapabilitiesSnapshot | undefined
  activeSessions: number
  persistedSessions?: number | undefined
  sessions: SessionSummary[]
  mcpBridgeActive: boolean
  mcpBridge?: McpBridgeSnapshot | undefined
  mcpToolCatalog?: McpToolCatalogSnapshot | undefined
  usageTotals: UsageTotals
  accountUsage?: AccountUsageSnapshot | undefined
  accounts: AccountHealthSnapshot[]
  preferredAccountId?: string | null | undefined
  models: AcpModelOption[]
  reviewProviders?: ReviewProviderOption[]
  environment?: EnvironmentSnapshot | undefined
  activeLogin?: AccountLoginSessionSnapshot | null | undefined
  config: {
    modelAccountRouting?: ModelAccountRoutingConfig | undefined
    agyBin: string
    workspaceRoot: string
    defaultModel: string
    defaultEffort: string
    autoReviewProvider?: string
    autoReviewModel?: string
    autoReviewEffort?: string
    mcpBridge: boolean
    mcpExposeOverlappingTools?: boolean | undefined
    mcpToolPolicy?: McpToolPolicyConfig
    quotaAwareScheduling?: boolean
    sessionIdleTtlMs: number
    requestTimeoutMs: number
    geoFenceMode?: GeoFenceMode | undefined
  }
  hasPersistedConfig?: boolean
  lastError: string | null
  updatedAt: number
}

/** A lease belongs to one explicitly configured or managed account. */
export interface AccountLease {
  accountId: string
  env?: NodeJS.ProcessEnv | undefined
  release: () => void
}

export interface AccountFailureOptions {
  /** Upstream-provided cooldown reset timestamp (Unix ms) if available. */
  resetAt?: number | undefined
  code?: string
}

export interface AccountProvider {
  getProfile?(accountId: string): AccountProfileConfig | undefined
  setModelRouting?(routing: ModelAccountRoutingConfig | undefined): void
  getModelRouting?(): ModelAccountRoutingConfig | undefined
  shouldSwitchSessionAccount?(currentAccountId: string, model: string, excludeAccountIds?: ReadonlySet<string>): boolean
  isStrictModelRoute?(model: string): boolean
  setPreferredAccount?(accountId: string | null): void
  getPreferredAccountId?(): string | null
  /** `undefined` is a model-independent menu discovery. Actual requests (including an empty CLI default) use a string. */
  acquire(sessionKey: string, model: string | undefined, excludeAccountIds?: ReadonlySet<string>): Promise<AccountLease>
  /** Read acquire's eligibility gate without a lease; omitted model checks only account-wide blocks. */
  isAccountEligible?(accountId: string, model?: string): boolean
  reportSuccess?(accountId: string, model: string): void
  reportFailure?(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void
  /** Record that an account completed a verified upstream operation without altering cooldowns. */
  markAuthVerified?(accountId: string): void
  updateQuota?(
    accountId: string,
    family: ModelFamily,
    buckets: { fiveHour?: QuotaBucketState | undefined; sevenDay?: QuotaBucketState | undefined },
  ): void
  clearQuotaSamples?(accountId?: string): void
  /** Acquire only this profile's environment, without invoking model selection or changing stickiness. */
  acquireQuotaLease?(accountId: string, signal?: AbortSignal): Promise<AccountLease & { requiresFileCredentialMode?: boolean; directQuotaHome?: string }>
  leaseAccount?(accountId: string, model: string, signal: AbortSignal): Promise<AccountLease & { requiresFileCredentialMode?: boolean }>
  /** Read effective proxy configuration without mutating lease counters or stickiness. */
  getAccountEnv?(accountId: string): NodeJS.ProcessEnv | undefined
  markGeoBlocked?(accountId: string, untilMs: number, reason?: string): void
  clearGeoBlock?(accountId?: string): void
  /** Cheap routing roster; optional for providers whose health snapshots are already inexpensive. */
  getAccountStates?(): ReadonlyArray<Pick<AccountHealthSnapshot, 'id' | 'enabled'>>
  getHealthSnapshots(): AccountHealthSnapshot[]
  clearCooldown?(accountId?: string): void
  dispose?(): void
}
