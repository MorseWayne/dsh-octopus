/// <reference lib="es2024.promise" />
import { AccountModelUnsupportedError, type AgyTimingPhase } from '../../../../core/agent-adapter.ts'
import { LocalTurnFailure, hasPostDenialAnswer, permissionWasDenied } from '../../../../core/local-turn-receipt.ts'
import { classifyModelFamily } from '../../../../core/agy-account-routing.ts'
import type { LocalAgentImageAttachment } from '../../../../core/local-agent-runs.ts'
import { agyPromptInput } from '../../../acp/protocol.ts'
import { cancelled, codexStoreInUse, canFinishConfinedTurn, policyKey, processPolicyKey, resumePolicyKey, SessionPolicyChangedError, type DecidePermissionOptions, type SessionPolicy, type FilePolicy } from './permission-manager.ts'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { addAbortListener, EventEmitter } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { AcpClient, AcpProcessExitError, AcpRpcError, AcpTimeoutError } from '../../../acp/client.ts'
import { transcriptCandidates } from '../acp/transcript-usage.ts'
import { diagnosticAuxiliaryPurpose, logDiagnostic, PromptDiagnostics } from '../../../acp/prompt-diagnostics.ts'
import type { CoordinatorBridgePlan, McpToolView } from '../../../../core/agy-mcp-step.ts'
import { resolveModelAccountRoute } from '../../../../core/agy-account-routing.ts'
import {
  AccountVerificationError,
  accountVerificationErrorCode,
  classifyAccountVerificationError,
  formatAccountVerificationReason,
  isAccountVerificationError,
} from '../../../../core/agy-account-verification.ts'
import { enforcesGeoFence, isGeoUnsupportedError } from '../../../../core/agy-geo.ts'
import { redactCredentials, sanitizeDiagnosticText } from '../../../../core/agy-sanitize.ts'
import {
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpUsage,
  type InitializeResult,
  type PromptContentBlock,
  type SessionLoadResult,
  type SessionNewResult,
  type SessionPromptResult,
  type SessionResumeResult,
  type SessionUpdatePayload,
  type RequestPermissionParams,
  type RequestPermissionResult,
} from '../../../acp/protocol.ts'
import {
  PROVIDER_ID,
  type AcpCapabilitiesSnapshot,
  type AccountEgressSnapshot,
  type AccountFailureOptions,
  type AccountHealthSnapshot,
  type AccountModelCatalogSnapshot,
  type AccountLease,
  type AccountLoginSessionSnapshot,
  type AccountProvider,
  type AccountQuotaSample,
  type AcpModelOption,
  type EnvironmentSnapshot,
  type McpBridgeSnapshot,
  type McpToolCatalogSnapshot,
  type PluginConfig,
  type SessionSummary,
  type StatusSnapshot,
  type UsageTotals,
} from '../../../../core/agy-types.ts'

import {
  CATALOG_MENU_TTL_MS,
  CATALOG_TTL_MS,
  UnsupportedModelError,
  canFallbackFromResumeToLoad,
  canReplaceUnrestorableSession,
  emptyUsageTotals,
  findCurrentOption,
  formatCatalogProbeError,
  isNoHealthyAccounts,
  restoredSessionResult,
  withModelSelector,
  type AccountModelCatalog,
  type AuxiliaryPromptParams,
  type CallModelCapabilities,
  type CatalogProbeSource,
  type CatalogRefreshSource,
  type DelegatedPermissions,
  type DelegatedTurnOptions,
  type ManagedAcpSession,
  type MenuObservation,
  type SessionPoolDeps,
  type TurnPermissions,
} from './session-pool-helpers.ts'
import { runAgyDelegatedPrompt } from './delegated-runner.ts'
import { reportAgyAuxiliaryPrompt } from './auxiliary-runner.ts'

export {
  UnsupportedModelError,
  formatCatalogProbeError,
  type AuxiliaryPromptParams,
  type CallModelCapabilities,
  type DelegatedPermissions,
  type DelegatedTurnOptions,
  type ManagedAcpSession,
  type SessionPoolDeps,
} from './session-pool-helpers.ts'
import { MultiAccountPool, NO_ENABLED_ACCOUNTS, classifyAccountError, isAuthFailureError, isQuotaOrRateLimitError, isTosViolationError } from './account-pool.ts'
import { readAgyEnv } from '../../../shared/agy-env.ts'
import { accountCredentialLayout, inspectAccountAuthStatus } from './account-store.ts'
import { assertIndependentAccountHome } from './account-installation-id.ts'
import { UsageStore } from './usage-store.ts'
import {
  AccountQuotaError,
  mapQuotaGroupsToFamilies,
  quotaCommandArgs,
  readAccountQuota,
  readCliVersion,
  readDirectAccountQuota,
  requireFileCredentialMode,
} from './account-quota.ts'
import { normalizeFilePolicy } from './host-permissions.ts'
import type { AgentConfinement } from '../../../sandbox/types.ts'
import { createAgentConfinement } from '../../../sandbox/confinement.ts'
import { maskCodexAccounts, createPrivateProcessTemp, delegatedStateRoots, hasPrivateTmpMount, withDelegatedShellBin } from './session-cleanup.ts'
import { syncAgyHostConfig } from './host-config.ts'
import { matchesBindingAccount, type SessionIndex } from './session-index.ts'
import { confirmsDefault, coordinatorCommand, coordinatorModeDrift, prepareCoordinator } from './coordinator.ts'
import { defaultEffort, sortedEfforts } from '../../../../core/agy-effort.ts'
import { computeSystemPromptBlockHashes } from './prompt-hashes.ts'
import { mapUsage } from '../acp/usage.ts'
import { mergeModelCatalog, modelCatalog, selectOption, values, type ModelCatalog } from './model-catalog.ts'

// Types and helper classes are re-exported from ./session-pool-helpers.ts above.

const AGY_DISABLED_MESSAGE = 'Octopus 内置 AGY 未启用'

type CatalogFailure = NonNullable<AccountModelCatalogSnapshot['failure']>
type CatalogEntry = AccountModelCatalog & Pick<AccountModelCatalogSnapshot, 'checkedAt' | 'failure'>

class EmptyCatalogError extends Error {
  readonly reason: 'empty' | 'unselectable'
  constructor(hasModels: boolean) {
    super('agy returned an empty ACP model catalog')
    this.reason = hasModels ? 'unselectable' : 'empty'
  }
}

interface CatalogProbe {
  source: CatalogProbeSource | 'account-diagnostic'
  stage: CatalogFailure['stage']
  reason?: CatalogFailure['reason']
  checkAccount?: () => void
}

function catalogFailureReason(probe: CatalogProbe, error: unknown): CatalogFailure['reason'] {
  if (probe.reason) return probe.reason
  if (error instanceof EmptyCatalogError) return error.reason
  if (error instanceof AcpTimeoutError || (error instanceof Error && error.name === 'TimeoutError')) return 'timeout'
  if (isTosViolationError(error) || isAccountVerificationError(error) || isGeoUnsupportedError(error)) return 'blocked'
  return probe.stage === 'auth' || isAuthFailureError(error) ? 'auth' : 'unavailable'
}

function hasIsolatedOAuthEnv(env: NodeJS.ProcessEnv): boolean {
  const home = env.HOME
  if (!home || resolve(home) !== home || (env.USERPROFILE && env.USERPROFILE !== home)) return false
  if (!env.SSH_CONNECTION?.trim() || env.AGY_ACP_FORCE_FILE_STORAGE !== '1' ||
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') return false
  if (env.GEMINI_HOME && env.GEMINI_HOME !== join(home, '.gemini')) return false
  return !env.GEMINI_CLI_HOME && !env.ANTIGRAVITY_GEMINI_DIR && !env.ANTIGRAVITY_APP_DATA_DIR &&
    !env.GOOGLE_APPLICATION_CREDENTIALS && !env.GEMINI_API_KEY && !env.GOOGLE_API_KEY
}

// Never inject DSH's host system prompt via `_meta.antigravity.systemPrompt.append`:
// upstream returns HTTP 429 RESOURCE_EXHAUSTED for third-party harness identity.
// Host instructions are delivered via `<host_system_instructions>` prompt blocks instead.
function acpSessionMeta(mcpServers: readonly AcpMcpServerSpec[]) {
  return mcpServers.some(server => server.name === 'dsh-tools')
    ? { antigravity: { eagerMcpServers: ['dsh-tools'] } }
    : undefined
}

/**
 * Manages persistent `agy acp` processes (one per DSH session and policy) and maps DSH session keys
 * to long-lived ACP sessions, eliminating per-turn CLI cold starts while supporting
 * multi-account isolation and failover.
 */
export class AcpSessionPool extends EventEmitter {
  private readonly clients = new Map<string, AcpClient>()
  private readonly coordinators = new WeakSet<AcpClient>()
  private readonly policies = new Map<string, string>()
  private readonly auxiliaryTargets = new Map<string, Set<AbortController>>()
  private readonly opening = new Map<string, AbortController>()
  private readonly active = new Map<string, { controller: AbortController; launchPolicy: SessionPolicy; retire: boolean; permissions: TurnPermissions; done: Promise<void>; settle(): void }>()
  private readonly lifetime = new AbortController()
  private disposed = false
  private traceSession = readAgyEnv('TRACE_SESSION')
  private readonly quotaSamples = new Map<string, AccountQuotaSample>()
  private readonly quotaReads = new Map<string, { done: Promise<void>; controller: AbortController; waiters: number }>()
  private configQueue: Promise<void> = Promise.resolve()
  private catalogGeneration = 0
  private leaseRevision = 0
  private readonly generations = new Map<string,{version:number; revision:number; controller:AbortController}>()
  private generation(id:string) {
    let current = this.generations.get(id)
    if (!current) { current = {version:0, revision:0, controller:new AbortController()}; this.generations.set(id,current) }
    return current
  }
  private catalogProbe?: Promise<AcpModelOption[]> | undefined
  private catalogRetry?: ReturnType<typeof setTimeout> | undefined
  private catalogRetryCount = 0
  private catalogSignature = ''
  private catalogScope = ''
  private catalogController = new AbortController()
  private catalogBackoffUntil = 0
  private readonly sessions = new Map<string, ManagedAcpSession>()
  private readonly sessionEnvs = new Map<string, NodeJS.ProcessEnv | undefined>()

  /** Effective process environment bound to this session's account (if isolated). */
  accountEnvFor(session: ManagedAcpSession): NodeJS.ProcessEnv | undefined {
    // Undefined is a legitimate environment only for a still-bound explicit host.
    if (!this.owns(session)) throw new Error('ACP session no longer belongs to this account')
    this.assertAccountEnabled(session.accountId)
    return this.sessionEnvs.get(session.dshSessionKey)
  }

  /** Where agy writes this session's per-call transcript, under the account's own HOME. */
  transcriptPaths(session: ManagedAcpSession): string[] {
    return transcriptCandidates(session.acpSessionId, this.accountEnvFor(session))
  }
  private readonly sessionUnsubs = new Map<string, () => void>()
  private readonly accountProvider: AccountProvider
  private readonly geoRejections = new Map<string, AccountEgressSnapshot>()
  private signedOutAccounts = new Set<string>()
  private readonly menuObservations = new Map<string, MenuObservation>()
  private readonly accountCatalogs = new Map<string, CatalogEntry>()
  // Freshness of a successful targeted handshake, not proof of model or effort support.
  private readonly targetProbeExpiry = new Map<string, number>()
  private readonly targetProbes = new Map<string, { done: Promise<void>; controller: AbortController; waiters: number }>()
  private readonly warmAuxiliary = new Map<string, {
    cwd: string
    client: AcpClient
    initResult: InitializeResult
    busy: boolean
    lastActiveAt: number
  }>()
  private lastError: string | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private readonly usageStore: UsageStore
  private usageTotals: UsageTotals = emptyUsageTotals()

  private readonly deps: SessionPoolDeps
  constructor(deps: SessionPoolDeps) {
    super()
    this.deps = deps
    this.accountProvider = deps.accountProvider ?? new MultiAccountPool({ accounts: [], modelRouting: deps.getConfig().modelAccountRouting })
    this.usageStore = deps.usageStore ?? new UsageStore({ persist: false })
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleSessions()
    }, 60_000)
    this.sweepTimer.unref?.()
  }

  private accountSource(id: string) {
    const profile = this.accountProvider.getProfile ? this.accountProvider.getProfile(id) :
      this.accountProvider.getHealthSnapshots().find(a => a.id === id)
    return profile && (profile.source ?? 'host')
  }

  private accountLabel(accountId: string): string {
    return this.accountProvider.getHealthSnapshots?.().find(a => a.id === accountId)?.label ?? accountId
  }

  private catalogEntry(accountId: string): CatalogEntry {
    let account = this.accountCatalogs.get(accountId)
    if (!account) {
      account = { catalog: { models: [], routes: new Map() }, windows: new Map() }
      this.accountCatalogs.set(accountId, account)
    }
    return account
  }

  private recordUnsupportedModel(accountId: string, model: string): void {
    if (!model.trim() || this.disposed || !this.accountStates().some(a => a.enabled && a.id === accountId)) return
    const account = this.catalogEntry(accountId)
    account.unsupportedModels ??= new Set()
    account.unsupportedModels.add(model)
  }

  private isAccountModelKnownUnsupported(accountId: string, model: string): boolean {
    if (!model.trim()) return false
    const entry = this.accountCatalogs.get(accountId)
    if (!entry) return false
    if (entry.unsupportedModels?.has(model)) return true
    return Boolean(entry.complete && !entry.catalog.routes.has(model))
  }

  getAccountCatalogSnapshot(accountId: string) {
    const entry = this.accountCatalogs.get(accountId)
    // A failed first diagnostic provides no routing evidence.
    if (!entry || (entry.failure && entry.checkedAt === undefined && !entry.unsupportedModels && entry.image === undefined)) return undefined
    const models = entry.catalog.models.map(m => m.value)
    const modelEfforts: Record<string, string[]> = Object.create(null)
    // A variant proves its listed effort, but cannot rule out other choices on the base selector.
    const advertisedEfforts: Record<string, string[]> = Object.create(null)
    for (const { value: model, efforts } of entry.catalog.models) {
      const route = entry.catalog.routes.get(model)
      const observed = entry.observedEfforts?.get(model)
      if (route?.effort) modelEfforts[model] = [route.effort]
      else if (observed) modelEfforts[model] = [...observed].sort()
      else if (efforts.length) advertisedEfforts[model] = [...efforts]
    }
    return { models, complete: Boolean(entry.complete), unsupportedModels: [...(entry.unsupportedModels ?? [])], modelEfforts,
      ...(Object.keys(advertisedEfforts).length > 0 && { advertisedEfforts }),
      ...(entry.image !== undefined && { image: entry.image }) }
  }

  private accountEffortSupport(accountId: string, model: string, effort: string): boolean | undefined {
    const account = this.accountCatalogs.get(accountId)
    const route = account?.catalog.routes.get(model)
    if (route?.effort) return route.effort === effort
    const choices = account?.observedEfforts?.get(model)
    if (choices) return choices.has(effort)
    // Fixed variants for a non-current base prove positive choices only.
    return account?.catalog.models.find(m => m.value === model)?.efforts.includes(effort) || undefined
  }

  private excludeUnsupportedAccounts(model: string | undefined, exclude?: ReadonlySet<string>, effort?: string): ReadonlySet<string> | undefined {
    if (!model?.trim() || this.isStrictModelRoute(model)) return exclude
    const merged = new Set(exclude)
    const unknownModels: string[] = []
    const unknownEfforts: string[] = []
    let hasModel = false
    let hasEffort = false
    for (const { id, enabled } of this.accountStates()) {
      if (!enabled || exclude?.has(id)) continue
      const support = effort ? this.accountEffortSupport(id, model, effort) : undefined
      if (this.isAccountModelKnownUnsupported(id, model) || support === false) {
        merged.add(id)
        continue
      }
      if (!this.accountCatalogs.get(id)?.catalog.routes.has(model)) unknownModels.push(id)
      else if (this.accountEligible(id, model)) {
        hasModel = true
        if (support) hasEffort = true
        else if (effort) unknownEfforts.push(id)
      }
    }
    // Some peers reveal effort choices only once a model is selected. Prefer a
    // matching selector to a completely unknown account even in that case.
    if (hasModel) for (const id of unknownModels) merged.add(id)
    if (hasEffort) for (const id of unknownEfforts) merged.add(id)
    return merged.size === (exclude?.size ?? 0) ? exclude : merged
  }

  private async acquireAccountLease(
    sessionKey: string,
    model: string | undefined,
    excludeAccountIds?: ReadonlySet<string>,
    effort?: string,
  ): Promise<AccountLease> {
    if (model !== undefined) this.assertModelAccountAvailable(model)
    else if (this.enabledAccountCount() === 0) throw new Error(NO_ENABLED_ACCOUNTS)
    const effectiveExclude = this.excludeUnsupportedAccounts(model, excludeAccountIds, effort)
    const started = this.leaseRevision
    let lease: AccountLease
    try {
      lease = await this.accountProvider.acquire(sessionKey, model, effectiveExclude)
    } catch (err) {
      // Entitlements can change. Relax only the catalog hint, never scheduler health,
      // a strict binding, or accounts already tried by this request.
      if (effectiveExclude === excludeAccountIds || !isNoHealthyAccounts(err) || this.isStrictModelRoute(model ?? '')) throw err
      lease = await this.accountProvider.acquire(sessionKey, model, excludeAccountIds)
    }
    try {
      this.assertAccountEnabled(lease.accountId)
      if (excludeAccountIds?.has(lease.accountId)) throw new Error(`ACP scheduler returned already-tried account ${lease.accountId}`)
      if (this.generation(lease.accountId).revision > started) throw new Error('Account credentials changed during lease acquisition; retry')
      return lease
    } catch (err) { lease.release(); throw err }
  }

  onGeoPolicyChanged(): void {
    if (enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return
    this.geoRejections.clear()
    this.accountProvider.clearGeoBlock?.()
    if (/^\[(?:安全拦截|地域(?:风控|限制)熔断)\]/.test(this.lastError ?? '')) this.lastError = null
    this.emitStatus()
  }

  recordGeoRejection(accountId: string, env?: NodeJS.ProcessEnv, publishError = true): AccountEgressSnapshot | null {
    if (!enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return null
    this.assertAccountEnabled(accountId)
    const resolvedEnv = env ?? this.accountProvider.getAccountEnv?.(accountId)
    const hasProxy = Boolean(
      resolvedEnv &&
        (['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'] as const).some(
          key => typeof resolvedEnv[key] === 'string' && resolvedEnv[key]!.trim().length > 0,
        ),
    )
    const now = Date.now()
    const snap: AccountEgressSnapshot = {
      status: 'unsupported',
      country: null,
      ipMasked: null,
      proxyMode: hasProxy ? 'proxy' : 'direct',
      checkedAt: now,
      expiresAt: now + 60_000,
      probeSource: 'runtime-400',
      reason: 'Google API 拒绝了当前出口地域（400）',
    }
    this.geoRejections.set(accountId, snap)
    const timer = setTimeout(() => {
      if (this.geoRejections.get(accountId) === snap) {
        this.geoRejections.delete(accountId)
        if (!this.disposed) this.emitStatus()
      }
    }, 60_000)
    timer.unref?.()
    this.accountProvider.markGeoBlocked?.(accountId, snap.expiresAt, snap.reason)
    if (publishError) {
      this.lastError = `[地域风控熔断] 账号“${this.accountLabel(accountId)}”触发上游 Google 地域限制（400），已在本地熔断 60 秒；请检查该账号的代理或网络出口地区。`
    }
    this.emitStatus()
    return snap
  }

  notifyStatusChange(): void {
    this.reconcileMenuAccounts()
    this.emitStatus()
  }

  reportAccountSuccess(accountId: string, model: string): void {
    this.accountProvider.reportSuccess?.(accountId, model)
    if (this.lastError !== null) {
      this.lastError = null
    }
    this.emitStatus()
  }

  reportAccountFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void {
    this.recordAccountFailureUsage(accountId, model, error, options)
    if (classifyAccountError(error) === 'geo') {
      // Main-chat and auxiliary calls already recorded the rejection. Delegated
      // calls arrive here directly and must publish the same account status.
      if (!enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return
      if ((this.geoRejections.get(accountId)?.expiresAt ?? 0) <= Date.now()) this.recordGeoRejection(accountId)
    }
    this.accountProvider.reportFailure?.(accountId, model, error, options)
    this.emitStatus()
  }

  // Broken session history is a failed turn, but must not affect the account scheduler.
  // Skip account-level probes with an empty model ID so background auth/quota retries never pollute `other`.
  recordAccountFailureUsage(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void {
    if (this.disposed || !model.trim() || (error instanceof Error && (error.name === 'AbortError' ||
      ('code' in error && error.code === 'ABORT_ERR')))) return
    this.usageStore.recordFailure({ accountId, accountLabel: this.accountLabel(accountId), model,
      rateLimited: options?.code === 'QUOTA_EXHAUSTED' || isQuotaOrRateLimitError(error) })
  }

  clearAccountCooldown(accountId?: string): void {
    if (accountId) this.geoRejections.delete(accountId)
    else this.geoRejections.clear()
    if (!this.geoRejections.size && this.lastError?.startsWith('[地域风控熔断]')) this.lastError = null
    this.accountProvider.clearCooldown?.(accountId)
    this.emitStatus()
  }

  // Reading credentials can involve disk I/O. Sample once per public read or selection,
  // then use the cheap roster for menu merges, change events and per-model eligibility.
  private readAccountHealth(): AccountHealthSnapshot[] {
    const accounts = this.accountProvider.getHealthSnapshots()
    this.signedOutAccounts = new Set(accounts.filter(a => a.authStatus === 'not_logged_in').map(a => a.id))
    return accounts
  }

  private excludeSignedOut(exclude?: ReadonlySet<string>): ReadonlySet<string> | undefined {
    this.readAccountHealth()
    return this.signedOutAccounts.size ? new Set([...this.signedOutAccounts, ...(exclude ?? [])]) : exclude
  }

  getAccountHealthSnapshots(): AccountHealthSnapshot[] {
    const now = Date.now()
    return this.readAccountHealth().map(account => {
      const cachedGeo = this.geoRejections.get(account.id)
      if (cachedGeo && cachedGeo.expiresAt <= now) this.geoRejections.delete(account.id)
      const egress = account.enabled && cachedGeo && cachedGeo.expiresAt > now ? cachedGeo : undefined
      const entry = this.accountCatalogs.get(account.id)
      const modelCatalog: AccountModelCatalogSnapshot | undefined = entry && (entry.checkedAt !== undefined || entry.failure)
        ? {
            models: entry.catalog.models.filter(m => !m.variantOf && !entry.unsupportedModels?.has(m.value))
              .map(({ value, name, efforts }) => ({ value, name, efforts: [...efforts] })),
            complete: Boolean(entry.complete),
            ...(entry.checkedAt !== undefined && { checkedAt: entry.checkedAt }),
            ...(entry.failure && { failure: { ...entry.failure } }),
          }
        : undefined
      return {
        ...account,
        ...(modelCatalog && { modelCatalog }),
        ...(egress ? { egress } : {}),
        quota: this.quotaSamples.get(account.id),
        quotaRefreshUnavailable: !this.deps.getConfig().enabled ? AGY_DISABLED_MESSAGE : account.quotaRefreshUnavailable,
      }
    })
  }

  /** Observation only: never acquire a scheduler-selected fallback or change local cooldowns. */
  async refreshAccountQuota(id: string, opts?: { maxAgeMs?: number; signal?: AbortSignal }): Promise<void> {
    if (this.disposed || !this.deps.getConfig().enabled) throw new AccountQuotaError(AGY_DISABLED_MESSAGE, 409)
    const account = this.getAccountHealthSnapshots().find(a => a.id === id)
    if (!account) throw new AccountQuotaError('未找到该账号', 404)
    if (account.quotaRefreshUnavailable || !account.enabled || !this.accountProvider.acquireQuotaLease) {
      throw new AccountQuotaError(account.quotaRefreshUnavailable || '此账号不支持配额查询', 409)
    }
    if (typeof opts?.maxAgeMs === 'number' && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0) {
      const existing = this.quotaSamples.get(id)
      const now = Date.now()
      if (existing && now - existing.sampledAt < opts.maxAgeMs) {
        const hasExpiredBucket = existing.groups.some(
          g =>
            (g.fiveHour?.resetAt != null && g.fiveHour.resetAt <= now) ||
            (g.sevenDay?.resetAt != null && g.sevenDay.resetAt <= now),
        )
        if (!hasExpiredBucket) return
      }
    }
    let entry = this.quotaReads.get(id)
    if (!entry) {
      const controller = new AbortController()
      const done = this.probeAccountQuota(id, controller.signal).finally(() => {
        if (this.quotaReads.get(id)?.done === done) this.quotaReads.delete(id)
      })
      entry = { done, controller, waiters: 0 }
      this.quotaReads.set(id, entry)
    }
    entry.waiters++
    const signal = opts?.signal
    const aborted = signal ? Promise.withResolvers<never>() : undefined
    const listener = signal && aborted ? addAbortListener(signal, () => aborted.reject(signal.reason)) : undefined
    try {
      await (aborted ? Promise.race([entry.done, aborted.promise]) : entry.done)
    } finally {
      listener?.[Symbol.dispose]()
      if (--entry.waiters === 0 && this.quotaReads.get(id) === entry) {
        this.quotaReads.delete(id)
        entry.controller.abort(signal?.reason)
      }
    }
  }

  private async probeAccountQuota(id: string, callerSignal?: AbortSignal): Promise<void> {
    const bin = this.deps.resolveBin()
    if (!bin) throw new AccountQuotaError('未找到 agy CLI', 503)
    const cwd = this.deps.getConfig().workspaceRoot || process.cwd()
    const signal = AbortSignal.any([this.lifetime.signal, this.generation(id).controller.signal, ...(callerSignal ? [callerSignal] : [])])
    const lease = await this.accountProvider.acquireQuotaLease!(id, signal)
    try {
      signal.throwIfAborted()
      if (lease.accountId !== id) throw new AccountQuotaError('账号环境不匹配，未查询配额', 409)
      const policy: FilePolicy = { sessionId: '__quota__', mode: 'read-only', workspaceRoot: cwd }
      let version: string | null = null
      if (lease.requiresFileCredentialMode) {
        const versionArgv = await this.prepareArgv([bin, '--version'], policy, signal)
        version = await requireFileCredentialMode(versionArgv, lease.env, cwd, signal)
      }
      const profile = this.accountProvider.getProfile?.(id)
      let groups = lease.directQuotaHome
        ? await readDirectAccountQuota(lease.env, signal, { accountHome: lease.directQuotaHome, profile })
        : null
      let source: 'direct' | 'cli' = 'direct'
      if (!groups?.length) {
        signal.throwIfAborted()
        source = 'cli'
        if (!version) {
          const versionArgv = await this.prepareArgv([bin, '--version'], policy, signal)
          version = (await readCliVersion(versionArgv, lease.env, cwd, signal)).version
        }
        const argv = await this.prepareArgv([bin, ...quotaCommandArgs(version)], policy, signal)
        groups = await readAccountQuota(argv, lease.env, cwd, signal, lease.directQuotaHome, profile)
      }
      signal.throwIfAborted()
      const sample: AccountQuotaSample = { groups, sampledAt: Date.now(), source }
      this.quotaSamples.set(id, sample)
      this.accountProvider.markAuthVerified?.(id)
      if (this.deps.getConfig().quotaAwareScheduling) {
        this.applySampleToScheduler(id, sample)
      }
      this.emitStatus()
    } catch (err) {
      if (!signal.aborted) {
        if (err instanceof AccountQuotaError && err.verificationKind) {
          this.reportAccountFailure(id, '', err, { code: accountVerificationErrorCode(err.verificationKind) })
        } else if (isAccountVerificationError(err)) {
          const kind = classifyAccountVerificationError(err)!
          this.reportAccountFailure(id, '', err, { code: accountVerificationErrorCode(kind) })
        }
      }
      throw err
    } finally { lease.release() }
  }

  private applySampleToScheduler(accountId: string, sample: AccountQuotaSample): void {
    if (!this.accountProvider.updateQuota) return
    const mapped = mapQuotaGroupsToFamilies(sample.groups)
    this.accountProvider.clearQuotaSamples?.(accountId)
    for (const [family, buckets] of Object.entries(mapped)) {
      if (buckets) {
        this.accountProvider.updateQuota(accountId, family as Parameters<NonNullable<AccountProvider['updateQuota']>>[1], buckets)
      }
    }
  }

  syncQuotaSchedulingMode(): void {
    if (this.deps.getConfig().quotaAwareScheduling) {
      for (const [id, sample] of this.quotaSamples) {
        this.applySampleToScheduler(id, sample)
      }
    } else {
      this.accountProvider.clearQuotaSamples?.()
    }
  }

  private callAccountFor(model: string): string | undefined {
    const route = resolveModelAccountRoute(this.accountProvider.getModelRouting?.(), model)?.rule
    if (route?.fallback === 'strict') return route.accountId
    // The host adapter interface provides no conversation ID here. A preferred
    // account with automatic fallback is not a reliable account identity.
    const enabled = this.accountStates().filter(a => a.enabled)
    return enabled.length === 1 ? enabled[0]?.id : undefined
  }

  async resolveCallModelCapabilities(model: string, signal?: AbortSignal): Promise<{ capabilities?: CallModelCapabilities | undefined } | undefined> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('ACP session pool disposed')
    this.assertModelAccountAvailable(model)
    const accountId = this.callAccountFor(model)
    if (!accountId) return undefined
    const read = (): CallModelCapabilities | undefined => {
      const account = this.accountCatalogs.get(accountId)
      const modelOption = account?.catalog.models.find(m => m.value === model)
      if (!account || !modelOption || account.unsupportedModels?.has(model)) return undefined
      return {
        model: modelOption, image: account.image === true,
        contextWindow: account.windows.get(model) ?? this.defaultContextWindowFor(model),
      }
    }
    const observed = read()
    const strict = this.isStrictModelRoute(model)
    if (strict || observed?.model.efforts.length) {
      this.readAccountHealth()
      if (this.signedOutAccounts.has(accountId)) throw new Error(`账号“${accountId}”未登录`)
      if (observed?.model.efforts.length) return { capabilities: this.accountEligible(accountId, model) ? observed : undefined }
    }
    if (!strict) {
      // Cold single-account preparation may share the existing constrained menu probe.
      await this.refreshModels(undefined, signal, 'request')
    } else {
      // Strict routing must never refresh capabilities under a different account.
      await this.refreshTargetCatalog(accountId, model, signal)
    }
    signal?.throwIfAborted()
    this.assertModelAccountAvailable(model)
    if (this.signedOutAccounts.has(accountId)) throw new Error(`账号“${accountId}”未登录`)
    if (this.callAccountFor(model) !== accountId) throw new Error('ACP account routing changed during call preparation; retry the turn')
    return { capabilities: this.accountEligible(accountId, model) ? read() : undefined }
  }

  private async refreshTargetCatalog(accountId: string, model: string, signal?: AbortSignal): Promise<void> {
    // Establish the roster before acquiring a lease can synchronously announce an account change.
    this.reconcileMenuAccounts()
    const key = JSON.stringify([accountId, model])
    if ((this.targetProbeExpiry.get(key) ?? 0) > Date.now()) return
    let probe = this.targetProbes.get(key)
    if (!probe) {
      const generation = this.catalogGeneration
      const controller = new AbortController()
      const runSignal = AbortSignal.any([this.lifetime.signal, this.catalogController.signal, controller.signal])
      // Install the in-flight entry before lease acquisition can notify synchronous listeners.
      const done = Promise.resolve().then(async () => {
        await this.probeCatalog(undefined, generation, { accountId, model }, 'request', runSignal)
        runSignal.throwIfAborted()
        // The account catalog remains the sole source of capabilities, including a missing model.
        // Bound keys even when callers supply many distinct, unlisted model IDs.
        this.targetProbeExpiry.delete(key)
        if (this.targetProbeExpiry.size >= 256) this.targetProbeExpiry.delete(this.targetProbeExpiry.keys().next().value!)
        this.targetProbeExpiry.set(key, Date.now() + CATALOG_TTL_MS)
      }).finally(() => { if (this.targetProbes.get(key)?.done === done) this.targetProbes.delete(key) })
      probe = { done, controller, waiters: 0 }
      this.targetProbes.set(key, probe)
    }
    probe.waiters++
    const aborted = signal ? Promise.withResolvers<never>() : undefined
    const listener = signal && aborted ? addAbortListener(signal, () => aborted.reject(signal.reason)) : undefined
    try {
      await (aborted ? Promise.race([probe.done, aborted.promise]) : probe.done)
    } finally {
      listener?.[Symbol.dispose]()
      if (--probe.waiters === 0 && this.targetProbes.get(key) === probe) {
        this.targetProbes.delete(key)
        probe.controller.abort(signal?.reason)
      }
    }
  }

  supportsImageInput(): boolean {
    const entries = this.visibleMenuObservations()
    return entries.length > 0 && entries.every(([, entry]) => entry.initResult?.agentCapabilities?.promptCapabilities?.image === true)
  }

  defaultContextWindowFor(model: string): number | undefined {
    return model.startsWith('claude') ? 200_000 : model.startsWith('gemini') ? 1_048_576 : undefined
  }

  contextWindowFor(model: string): number | undefined {
    const accountId = this.callAccountFor(model)
    return (accountId ? this.accountCatalogs.get(accountId)?.windows.get(model) : undefined) ?? this.defaultContextWindowFor(model)
  }

  recordContextUsage(sess: ManagedAcpSession, model: string, used: number, size: number): void {
    if (!this.owns(sess) || !Number.isSafeInteger(used) || used < 0) return
    sess.contextUsed = used
    if (Number.isSafeInteger(size) && size > 0) {
      sess.contextSize = size
      this.accountCatalogs.get(sess.accountId)?.windows.set(model, size)
    }
    sess.lastActiveAt = Date.now()
    this.emitStatus()
  }

  recordTurnUsage(usage: AcpUsage | undefined, meta?: { accountId?: string | undefined; model?: string | undefined; countRequest?: boolean }): void {
    if (this.disposed || (!usage && !meta?.countRequest)) return
    if (usage) {
      const sample = mapUsage(usage)
      this.usageTotals = {
        inputTokens: this.usageTotals.inputTokens + sample.inputTokens,
        outputTokens: this.usageTotals.outputTokens + sample.outputTokens,
        cachedReadTokens: this.usageTotals.cachedReadTokens + (sample.cacheReadTokens ?? 0),
        cachedWriteTokens: this.usageTotals.cachedWriteTokens + (sample.cacheWriteTokens ?? 0),
        reasoningTokens: this.usageTotals.reasoningTokens + (sample.reasoningTokens ?? 0),
      }
    }
    if (meta?.accountId) {
      this.usageStore.recordTurn({ accountId: meta.accountId, accountLabel: this.accountLabel(meta.accountId),
        model: meta.model, countRequest: meta.countRequest === true, usage: usage && { ...usage, reasoningTokens: usage.thoughtTokens ?? 0 } })
    }
    this.emitStatus()
  }

  resetUsageStats(): void {
    this.usageStore.reset()
    this.usageTotals = emptyUsageTotals()
    this.emitStatus()
  }

  private runConfigOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.configQueue.catch(() => {}).then(async () => {
      if (this.disposed) throw new Error('ACP session pool disposed')
      return await op()
    })
    this.configQueue = next.then(() => {}, () => {})
    return next
  }

  async updateConfig(patch: import('../../../../core/agy-types.ts').PersistedConfigPatch): Promise<void> {
    await this.runConfigOp(async () => {
      await this.deps.onConfigPatch?.(patch)
      this.syncQuotaSchedulingMode()
      this.emitStatus()
    })
  }

  async resetConfig(): Promise<void> {
    await this.runConfigOp(async () => {
      await this.deps.onConfigReset?.()
      this.syncQuotaSchedulingMode()
      this.emitStatus()
    })
  }

  getStatus(): StatusSnapshot {
    const preferredAccountId = this.accountProvider.getPreferredAccountId?.() ?? null
    const accounts = this.getAccountHealthSnapshots()
    const menu = this.visibleMenuObservations()
    const common = (read: (entry: MenuObservation) => string | null | undefined): string | null => {
      if (!menu.length) return null
      const first = read(menu[0]![1])
      return first && menu.every(([, entry]) => read(entry) === first) ? first : null
    }
    const inits = menu.flatMap(([, entry]) => entry.initResult ? [entry.initResult] : [])
    const cfg = this.deps.getConfig()
    const sessions: SessionSummary[] = Array.from(this.sessions.values(), (s) => ({
      dshSessionKey: s.dshSessionKey,
      acpSessionId: s.acpSessionId,
      accountId: s.accountId,
      cwd: s.cwd,
      currentModel: s.currentModel,
      currentEffort: s.currentEffort,
      currentMode: s.currentMode,
      ...(s.title ? { title: s.title } : {}),
      ...(s.resumed ? { resumed: true } : {}),
      ...(s.resumedVia ? { resumedVia: s.resumedVia } : {}),
      ...(s.mcpTransport ? { mcpTransport: s.mcpTransport } : {}),
      contextUsed: s.contextUsed,
      contextSize: s.contextSize,
      lastActiveAt: s.lastActiveAt,
    }))
    const liveLabels = new Map(accounts.map(a => [a.id, a.label]))
    const connected = Array.from(this.clients.values()).some((c) => c.isRunning)
    const mcpBridge = this.deps.getMcpBridgeSnapshot?.()
    const mcpToolCatalog = this.deps.getMcpToolCatalog?.()
    const capabilities: AcpCapabilitiesSnapshot | undefined = inits.length && inits.length === menu.length
      ? {
          resumeSession: inits.every(supportsSessionResume),
          loadSession: inits.every(supportsSessionLoad),
          mcpHttp: inits.every(supportsMcpHttp),
          image: inits.every(init => init.agentCapabilities?.promptCapabilities?.image === true),
          audio: inits.every(init => init.agentCapabilities?.promptCapabilities?.audio === true),
          embeddedContext: inits.every(init => init.agentCapabilities?.promptCapabilities?.embeddedContext === true),
          systemPromptAppend: inits.every(init => Boolean(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append)),
        }
      : undefined
    return {
      providerId: PROVIDER_ID,
      serverPlatform: process.platform,
      enabled: cfg.enabled,
      connected,
      agentName: common(entry => entry.initResult?.agentInfo?.name),
      agentVersion: common(entry => entry.initResult?.agentInfo?.version),
      tierName: common(entry => entry.tier),
      ...(capabilities ? { capabilities } : {}),
      activeSessions: sessions.length,
      ...(this.deps.sessionIndex ? { persistedSessions: this.deps.sessionIndex.size } : {}),
      sessions,
      mcpBridgeActive: this.deps.isMcpBridgeActive?.() ?? false,
      ...(mcpBridge ? { mcpBridge } : {}),
      ...(mcpToolCatalog ? { mcpToolCatalog } : {}),
      usageTotals: { ...this.usageTotals },
      accountUsage: this.usageStore.getSnapshot({ liveLabels }),
      accounts,
      preferredAccountId,
      models: this.publicModels(menu).filter(m => !m.variantOf),
      ...(this.deps.getEnvironmentSnapshot ? { environment: this.deps.getEnvironmentSnapshot() } : {}),
      ...(this.deps.getActiveLoginSnapshot ? { activeLogin: this.deps.getActiveLoginSnapshot() } : {}),
      config: {
        agyBin: cfg.agyBin,
        workspaceRoot: cfg.workspaceRoot,
        defaultModel: cfg.defaultModel,
        defaultEffort: cfg.defaultEffort,
        mcpBridge: cfg.mcpBridge,
        mcpExposeOverlappingTools: cfg.mcpExposeOverlappingTools,
        ...(cfg.mcpToolPolicy ? { mcpToolPolicy: cfg.mcpToolPolicy } : {}),
        ...(cfg.modelAccountRouting ? { modelAccountRouting: cfg.modelAccountRouting } : {}),
        quotaAwareScheduling: cfg.quotaAwareScheduling,
        sessionIdleTtlMs: cfg.sessionIdleTtlMs,
        requestTimeoutMs: cfg.requestTimeoutMs,
        geoFenceMode: cfg.geoFenceMode,
      },
      hasPersistedConfig: this.deps.hasPersistedConfig?.() ?? false,
      lastError: this.lastError,
      updatedAt: Date.now(),
    }
  }

  policy(key: string): SessionPolicy {
    const p = this.deps.readPolicy(key)
    if (p.sessionId !== key) throw new Error('DSH permission owner mismatch')
    return p
  }

  owns(session: ManagedAcpSession): boolean {
    return this.sessions.get(session.dshSessionKey) === session
  }

  /** Do not trim history on a cold bind, a model switch, or a session without the reverse bridge. */
  hasReadHistoryBinding(key: string, model: string): boolean {
    const session = this.sessions.get(key)
    if (!session?.hasMcpServers || session.routingModel !== model || this.opening.has(key)) return false
    try {
      if (this.policies.get(key) !== processPolicyKey(this.policy(key))) return false
    } catch { return false }
    const route = session.modelRoutes.get(model)
    return session.currentModel === (route?.value ?? model) &&
      !(route?.effort && route.effort !== session.currentEffort)
  }

  policyChanged(key: string): void {
    let current: SessionPolicy | undefined
    try {
      current = this.policy(key)
    } catch { /* Unknown authority requires closing the existing sandbox. */ }
    const persisted = this.deps.sessionIndex?.get(key)
    if (!current || (persisted && persisted.policyFingerprint !== resumePolicyKey(current) && persisted.policyFingerprint !== processPolicyKey(current))) {
      this.deps.sessionIndex?.delete(key)
    }
    const turn = this.active.get(key)
    if (turn && current) {
      if (this.policies.get(key) === processPolicyKey(current)) return
      if (!this.sessions.get(key)?.hasMcpServers && canFinishConfinedTurn(turn.launchPolicy, current)) {
        turn.retire = true
        return
      }
    } else if (current && this.policies.get(key) === processPolicyKey(current)) {
      return
    }
    this.invalidate(key, new SessionPolicyChangedError())
  }

  recordAppliedSystemHash(
    session: ManagedAcpSession,
    hash: string,
    text?: string | null,
    sectionHashes?: Readonly<Record<string, string>> | null,
  ): void {
    if (!this.owns(session)) return
    session.appliedSystemHash = hash
    let blockHashes: string[] | undefined
    if (text !== undefined) {
      session.appliedSystemText = text
      if (text) {
        blockHashes = computeSystemPromptBlockHashes(text)
        session.appliedSystemBlockHashes = blockHashes
      } else {
        session.appliedSystemBlockHashes = null
      }
    }
    let normalizedSectionHashes: Record<string, string> | null | undefined
    if (sectionHashes !== undefined) {
      normalizedSectionHashes = sectionHashes ? { ...sectionHashes } : null
      session.appliedSystemSectionHashes = normalizedSectionHashes
    }
    this.deps.sessionIndex?.updateMeta(session.dshSessionKey, {
      appliedSystemHash: hash,
      ...(blockHashes !== undefined ? { appliedSystemBlockHashes: blockHashes } : {}),
      ...(normalizedSectionHashes !== undefined ? { appliedSystemSectionHashes: normalizedSectionHashes } : {}),
    })
  }

  private applySessionMetadataUpdate(key: string, session: ManagedAcpSession, update: SessionUpdatePayload): boolean {
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      session.configOptions = update.configOptions
      const nextModel = findCurrentOption(update.configOptions, 'model')
      const modelChanged = Boolean(nextModel && nextModel !== session.currentModel)
      if (nextModel && modelChanged) {
        session.currentModel = nextModel
        session.contextUsed = null
        session.contextSize = 0
      }
      const nextEffort = findCurrentOption(update.configOptions, 'thought_level')
      // Partial updates may omit thought_level. The selection remains evidence only for the same model.
      if (nextEffort !== undefined || modelChanged) {
        session.currentEffort = nextEffort ?? ''
      }
      const nextMode = findCurrentOption(update.configOptions, 'mode')
      if (nextMode) {
        session.currentMode = nextMode
      }
      session.lastActiveAt = Date.now()
      this.captureCatalogFromSession({ configOptions: update.configOptions }, { accountId: session.accountId, session })
      return true
    }

    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
      const cleanTitle = sanitizeDiagnosticText(update.title, 120)
      const nextTitle = cleanTitle || undefined
      if (nextTitle !== session.title) {
        session.title = nextTitle
        this.deps.sessionIndex?.updateMeta(key, { title: nextTitle ?? '', touch: false })
        return true
      }
      return false
    }

    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && Number.isSafeInteger(update.used) && update.used >= 0) {
      session.contextUsed = update.used
      const size = typeof update.size === 'number' && Number.isSafeInteger(update.size) && update.size > 0 ? update.size : 0
      if (size > 0) {
        session.contextSize = size
        if (session.currentModel) {
          this.accountCatalogs.get(session.accountId)?.windows.set(session.currentModel, size)
        }
      }
      session.lastActiveAt = Date.now()
      return true
    }

    return false
  }

  private bindPersistentSessionUpdates(key: string, client: AcpClient, session: ManagedAcpSession): void {
    this.sessionUnsubs.get(key)?.()
    const unsub = client.onSessionUpdate(session.acpSessionId, (update) => {
      if (this.sessions.get(key) !== session) return
      // During an active prompt, usage_update is already handled via recordContextUsage with targetModel.
      if (update.sessionUpdate === 'usage_update' && this.active.has(key)) return
      if (this.applySessionMetadataUpdate(key, session, update)) {
        this.emitStatus()
      }
    })
    this.sessionUnsubs.set(key, unsub)
  }

  activeSignal(key: string): AbortSignal | undefined {
    const signal = this.active.get(key)?.controller.signal
    if (!signal || signal.aborted || this.policies.get(key) !== processPolicyKey(this.policy(key))) return undefined
    return signal
  }

  /** Pause the active ACP prompt inactivity timer while a delegated DSH tool call or approval runs. */
  pauseTurnTimer(key: string): () => void {
    const client = this.clients.get(key)
    const session = this.sessions.get(key)
    if (!client || !session || !this.active.has(key)) return () => {}
    return client.pauseSessionTimer(session.acpSessionId)
  }

  beginPrompt(session: ManagedAcpSession, signal?: AbortSignal, selection?: { targetModel: string; targetEffort?: string | undefined }) {
    const key = session.dshSessionKey
    const launchPolicy = this.policy(key)
    this.assertAccountEnabled(session.accountId)
    if (launchPolicy.coordinator && session.currentMode !== 'default') throw new Error('AGY coordinator requires confirmed default mode')
    if (this.sessions.get(key) !== session || this.active.has(key) || this.opening.has(key) || this.policies.get(key) !== processPolicyKey(launchPolicy)) {
      throw new Error('ACP session policy changed or session is busy; retry the turn')
    }
    if (selection) {
      const { targetModel, targetEffort } = selection
      const route = session.modelRoutes.get(targetModel)
      const effort = targetEffort ?? route?.effort
      if (session.currentModel !== (route?.value ?? targetModel) || (effort && effort !== session.currentEffort)) {
        throw new Error(`AGY selection changed before prompt: ${targetModel}${effort ? ` / ${effort}` : ''}`)
      }
      this.assertSelectionEligible(session.accountId, targetModel, session.currentModel)
    }
    signal?.throwIfAborted()
    const ac = new AbortController()
    const cancel = () => ac.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const { promise: done, resolve: settle } = Promise.withResolvers<void>()
    const permissions: TurnPermissions = { requests: 0, pending: new Set(), granted: new Set() }
    const turn = { controller: ac, launchPolicy, retire: false, permissions, done, settle }
    this.active.set(key, turn)
    return { cancel, permissions, finish: () => {
      signal?.removeEventListener('abort', cancel)
      cancel()
      settle()
      if (this.active.get(key) === turn) {
        this.active.delete(key)
        if (turn.retire) this.invalidate(key)
      }
    } }
  }

  async canIsolateCodexAccounts(_signal?: AbortSignal): Promise<boolean> {
    return true
  }

  private prepareArgv(argv: string[], policy: FilePolicy, signal?: AbortSignal) {
    return this.deps.prepareArgv(argv, normalizeFilePolicy(policy), signal)
  }

  getAccountHomes(): string[] {
    const homes: string[] = []
    for (const state of this.accountStates()) {
      const dir = this.accountProvider.getProfile?.(state.id)?.homeDir?.trim()
      if (dir) homes.push(dir)
    }
    return [...new Set(homes)]
  }

  private fallbackConfinement?: AgentConfinement
  private get confinement(): AgentConfinement {
    return this.deps.confinement ?? (this.fallbackConfinement ??= createAgentConfinement({
      stateDir: this.deps.stateDir,
      agyStorageDir: this.deps.agyStorageDir,
      accountHomes: () => this.getAccountHomes(),
      hostSandbox: {
        confine: async (command, policy, signal) => ({
          argv: await this.prepareArgv([...command], policy, signal),
          enforcement: 'full',
        }),
      },
    }))
  }

  private async newClient(
    account: string | { pendingEnterpriseBin: string }, // a pending login has no scheduler identity
    policy: FilePolicy & { coordinator?: boolean },
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission?: (r: RequestPermissionParams) => Promise<RequestPermissionResult>,
    onExit?: (code: number | null, signal: NodeJS.Signals | null, client: AcpClient) => void,
    probe?: CatalogProbe,
    delegation?: {
      validate(): void
      bin: string
      additionalReadRoots?: readonly string[] | undefined
      hostFullAccess?: boolean | undefined
    },
  ): Promise<{ client: AcpClient; initResult: InitializeResult; closed: Promise<void>; isolated?: { cwd: string; env: NodeJS.ProcessEnv } }> {
    if (typeof account === 'string') this.assertAccountEnabled(account)
    const bin = delegation?.bin ?? (typeof account === 'string' ? this.deps.resolveBin() : account.pendingEnterpriseBin)
    if (!bin) throw new Error('agy binary not found — install Antigravity CLI first')
    const coordinator = !delegation && policy.coordinator === true ? coordinatorCommand(bin) : undefined
    if (coordinator) policy = { sessionId: policy.sessionId, workspaceRoot: policy.workspaceRoot, mode: 'read-only' }
    const inheritHost = this.deps.inheritHostConfig?.() ?? true
    const home = typeof account === 'string' ? this.accountProvider.getProfile?.(account)?.homeDir : undefined
    const accountHomeDir = home ?? env?.HOME
    if (accountHomeDir && probe?.source !== 'account-diagnostic') {
      try { syncAgyHostConfig(accountHomeDir, inheritHost) } catch { /* best-effort host config inheritance */ }
    }
    // The host owns the writable roots. Never implicitly grant the credential or executable directory.
    // Global CLI flags precede the acp subcommand. Strict asks even for native reads and preserves deny rules.
    const command = delegation
      ? [bin, '--settings', JSON.stringify({ toolPermission: 'strict', ...(policy.mode === 'read-only' ? { agentMode: 'plan' } : {}) }),
        'acp', ...(inheritHost ? [] : ['--include-default-customizations=false'])]
      : coordinator?.command ?? [bin, 'acp']
    // Host profiles share HOME. Only keep the AGY store visible through credential masks.
    const activeAccountHome = env?.HOME ?? (typeof account === 'string' ? join(homedir(), '.gemini') : undefined)
    let argv: string[]
    if (delegation && policy.mode !== 'danger-full-access') {
      const engineWritableRoots = home && env?.HOME === resolve(home)
        ? delegatedStateRoots(env.HOME, policy.workspaceRoot, env) : undefined
      const launch = await this.confinement.prepare(command, {
        sessionId: policy.sessionId,
        mode: policy.mode,
        workspaceRoot: policy.workspaceRoot,
        stateDir: this.deps.stateDir,
        agyStorageDir: this.deps.agyStorageDir,
        activeAccountHome: home ?? activeAccountHome,
        accountHomes: this.getAccountHomes(),
        executablePath: bin,
        engineWritableRoots,
        additionalReadRoots: delegation.additionalReadRoots,
        ...(delegation.hostFullAccess ? { hostFullAccess: true } : {}),
        gitWritePolicy: 'safe-commit',
      }, signal)
      if (launch.enforcement !== 'full') throw new Error(`Cannot enforce ${policy.mode} confinement; refusing unconfined startup`)
      argv = launch.backend === 'bwrap' && engineWritableRoots && env?.HOME
        ? withDelegatedShellBin(launch.argv, env.HOME, engineWritableRoots, env)
        : launch.argv
    } else {
      argv = await this.prepareArgv(coordinator ? [...command] : command, policy, signal)
      if (!coordinator) {
        argv = maskCodexAccounts(argv, command, {
          stateDir: this.deps.stateDir, agyStorageDir: this.deps.agyStorageDir, workspaceRoot: policy.workspaceRoot, mode: policy.mode,
          activeAccountHome, executablePath: bin, additionalReadRoots: delegation?.additionalReadRoots,
          ...(process.platform === 'linux' && hasPrivateTmpMount(argv, '/tmp') && { privateTmpRoot: '/tmp' }),
        }, !!delegation)
      }
    }
    delegation?.validate()
    signal.throwIfAborted()
    probe?.checkAccount?.()
    if (!argv[0] || this.disposed) throw new Error('ACP launch unavailable')
    if (typeof account === 'string') this.assertAccountEnabled(account)
    const profile = typeof account === 'string' ? this.accountProvider.getProfile?.(account) : undefined
    // Coordinator checks the same identity while resolving its mounts. For
    // ordinary ACP, check just the leased HOME after asynchronous sandbox setup.
    if (!coordinator && profile?.source === 'managed' && profile.homeDir &&
        (env?.HOME !== resolve(profile.homeDir) || inspectAccountAuthStatus(profile) !== 'logged_in')) {
      if (probe) probe.stage = 'auth'
      throw new Error('无法确认托管账号登录身份，请重新登录或接管当前凭据')
    }
    const isolated = coordinator
      ? prepareCoordinator(coordinator, argv, policy.workspaceRoot, profile, env, {
          stateDir: this.deps.stateDir,
          agyStorageDir: this.deps.agyStorageDir,
          accountHomes: this.getAccountHomes(),
        })
      : undefined
    if (isolated) argv = isolated.argv
    let [exe, ...args] = argv
    if (!coordinator && process.platform === 'linux' && this.traceSession === policy.sessionId) {
      this.traceSession = undefined
      const trace = join(mkdtempSync(join(tmpdir(), 'dsh-octopus-agy-signal-')), 'signals.log')
      // Keep the sandbox runner as the direct child. Trace one launch, including its descendants.
      args = ['-DDD', '-f', '-qq', '-tt', '-Y', '--seccomp-bpf', '-e', 'trace=kill,pidfd_send_signal',
        '-e', 'signal=SIGTERM', '-o', trace, '--', ...argv]
      exe = '/usr/bin/strace'
      this.deps.log?.(`embedded AGY signal trace for "${policy.sessionId}": ${trace}`)
    }
    const method = typeof account !== 'string' ? 'oauth-business' : this.accountProvider.getProfile
      ? profile?.authMethod : this.accountProvider.getHealthSnapshots?.().find(a => a.id === account)?.authMethod
    const business = method === 'oauth-business'
    const temp = isolated ?? createPrivateProcessTemp(env, { argv })
    const childEnv: NodeJS.ProcessEnv = { ...temp.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    const closed = Promise.withResolvers<void>()
    const client = new AcpClient({ bin: exe!, args, env: childEnv, cwd: isolated?.cwd ?? policy.workspaceRoot, label: 'agy acp', privateAuthDiagnostics: business || !!delegation || !!coordinator,
      onClose: () => { try { temp.cleanup() } finally { closed.resolve() } },
      defaultTimeoutMs: this.deps.getConfig().requestTimeoutMs, onPermission, onExit, onLog: delegation || coordinator ? undefined : this.deps.log })
    const stop = () => client.dispose(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      try { client.start() } catch (err) { closed.resolve(); temp.cleanup(); throw err }
      this.deps.log?.(`ACP started for "${policy.sessionId}" (pid=${client.pid}, executable=${argv[0]})${probe ? ` source=${probe.source}` : ''}`)
      const initResult = await client.initialize()
      probe?.checkAccount?.()
      if (business) {
        if (probe) probe.stage = 'auth'
        // Older peers may omit the list. Only a well-formed declaration can
        // rule out explicit business auth. Never retry a failed authenticate.
        const methods = initResult.authMethods
        const requireAuth = !Array.isArray(methods) || methods.some(m =>
          typeof m?.id !== 'string' || !m.id || m.id !== m.id.trim() || m.id === 'oauth-business')
        if (requireAuth) {
          await client.authenticate('oauth-business')
        } else {
          // The coordinator bind-mounts the selected credential read-only into
          // a private HOME. Check its source, which is visible outside bwrap.
          const credentialHome = isolated ? profile?.homeDir : childEnv.HOME
          if (!credentialHome || !hasIsolatedOAuthEnv(childEnv)) throw new Error('企业登录核验必须使用隔离 HOME')
          if (typeof account === 'string' && (profile?.source !== 'managed' || profile.id !== account ||
              profile.homeDir !== credentialHome || profile.authMethod !== 'oauth-business')) {
            throw new Error('企业登录账号与隔离 HOME 不匹配')
          }
          assertIndependentAccountHome(credentialHome)
          if (!accountCredentialLayout(credentialHome, profile ?? 'oauth-business')) {
            throw new Error('无法确认隔离企业登录身份')
          }
        }
      }
      signal.throwIfAborted()
      return { client, initResult, closed: closed.promise, ...(isolated && { isolated }) }
    } catch (err) {
      client.dispose()
      if (delegation || coordinator) await closed.promise
      signal.throwIfAborted()
      if (coordinator) throw new Error('AGY coordinator unavailable: isolated ACP startup failed', { cause: err })
      if (business) {
        if (probe) probe.reason = catalogFailureReason(probe, err)
        throw new Error('企业 ACP 身份核验未通过，请检查 CLI 版本、登录状态和网络')
      }
      throw err
    } finally { signal.removeEventListener('abort', stop) }
  }

  async getOrCreateSession(
    key: string,
    cwd: string,
    model = '',
    exclude?: ReadonlySet<string>,
    systemPrompt?: { append: string; hash: string },
    options?: {
      forceNew?: boolean
      checkReplacementModel?: boolean
      effort?: string | undefined
      listMcpTools?: McpToolView | undefined
      bridgePlan?: CoordinatorBridgePlan
      compactionId?: string | null
    },
  ): Promise<{ client: AcpClient; session: ManagedAcpSession; created: boolean }> {
    if (this.disposed || this.opening.has(key)) throw new Error('ACP session unavailable or opening')
    this.assertModelAccountAvailable(model)
    const previous = this.active.get(key)
    if (previous?.controller.signal.aborted) await previous.done
    else if (previous) throw new Error('ACP session already has an active turn')
    const policy = this.policy(key)
    if (cwd !== policy.workspaceRoot) throw new Error('DSH workspace changed during startup')
    const fingerprint = processPolicyKey(policy)
    const resumeFingerprint = resumePolicyKey(policy)
    const effort = options?.effort
    exclude = this.excludeSignedOut(exclude)
    const effectiveExclude = this.excludeUnsupportedAccounts(model, exclude, effort)
    const existing = this.sessions.get(key)
    const current = this.clients.get(key)
    const compactionId = options?.compactionId
    const existingCompactionChanged = Boolean(
      compactionId && existing && existing.appliedCompactionId !== compactionId,
    )
    // Only a fresh turn reaches this point. An active recording must finish
    // with its original bridge. Reuse the connection if only lazy names changed.
    const bridgePlan = policy.coordinator ? options?.bridgePlan : undefined
    const refreshTools = bridgePlan && existing && existing.declarationSignature !== bridgePlan.signature
    const forceNew = Boolean(options?.forceNew || existingCompactionChanged)
    if (forceNew) {
      if (existingCompactionChanged) {
        this.deps.log?.(`recreating ACP session "${key}" after DSH compaction (${compactionId})`)
      }
      this.deps.sessionIndex?.delete(key)
    }
    const existingRoute = existing?.modelRoutes.get(model)
    const existingThought = selectOption(existing?.configOptions, 'thought_level')
    const liveEffort = existingThought?.currentValue ?? existing?.currentEffort
    const refreshLive = options?.checkReplacementModel && existing && model && (
      (model !== existing.currentModel && !existingRoute) ||
      (effort && (this.accountEffortSupport(existing.accountId, model, effort) === false ||
        ((existingRoute?.value ?? model) === existing.currentModel &&
          liveEffort !== effort && !values(existingThought).some(option => option.value === effort))))
    )
    if (
      !forceNew && !refreshTools && !refreshLive &&
      // A model hint must not mask an unhealthy live account. Let the scheduler decide.
      (!options?.checkReplacementModel || effectiveExclude === exclude) &&
      existing &&
      current?.isRunning &&
      this.accountStates().some(a => a.enabled && a.id === existing.accountId) &&
      !effectiveExclude?.has(existing.accountId) &&
      !this.accountProvider.shouldSwitchSessionAccount?.(existing.accountId, model, effectiveExclude) &&
      this.policies.get(key) === fingerprint
    ) {
      this.accountEnvFor(existing)
      if (!this.owns(existing)) throw new Error('Account session was evicted; retry')
      if (processPolicyKey(this.policy(key)) !== fingerprint) throw new SessionPolicyChangedError()
      if (!options?.checkReplacementModel) existing.routingModel = model || existing.currentModel
      existing.lastActiveAt = Date.now()
      this.deps.sessionIndex?.updateMeta(key, { touch: true })
      return { client: current, session: existing, created: false }
    }
    // Only an idle, still-authorized live binding is eligible for a model handoff.
    const preserve = options?.checkReplacementModel && model && !forceNew && !refreshTools && existing && current?.isRunning &&
      this.policies.get(key) === fingerprint && this.accountStates().some(a => a.id === existing.accountId && a.enabled)
    if (!preserve && (existing || current)) this.invalidate(key)
    const opening = new AbortController()
    this.opening.set(key, opening)
    const stopOpening = () => client?.dispose(opening.signal.reason)
    opening.signal.addEventListener('abort', stopOpening, { once: true })
    let lease: AccountLease | undefined
    let unlinkGeneration: (() => void) | undefined
    let client: AcpClient | undefined
    try {
      lease = await this.acquireAccountLease(key, model, exclude, effort)
      const genSignal = this.generation(lease.accountId).controller.signal
      const invalidate = () => opening.abort(genSignal.reason)
      genSignal.addEventListener('abort', invalidate, {once:true}); unlinkGeneration = () => genSignal.removeEventListener('abort',invalidate)
      opening.signal.throwIfAborted()

      // Keep a scheduler-confirmed live session unless its selector itself needs a fresh handshake.
      if (preserve && lease.accountId === existing.accountId && !refreshLive) {
        if (!this.owns(existing)) throw new Error('Account session was evicted; retry')
        if (processPolicyKey(this.policy(key)) !== fingerprint) throw new SessionPolicyChangedError()
        return { client: current, session: existing, created: false }
      }

      const makePermissionBridge = () => async (req: RequestPermissionParams): Promise<RequestPermissionResult> => {
        const turn = this.active.get(key)
        if (!turn || this.clients.get(key) !== client || req.sessionId !== this.sessions.get(key)?.acpSessionId) return cancelled()
        const { signal } = turn.controller
        const { launchPolicy } = turn
        const live = this.policy(key)
        if (signal.aborted || (fingerprint !== processPolicyKey(live) && !(turn.retire && canFinishConfinedTurn(launchPolicy, live)))) return cancelled()
        const permissions = turn.permissions
        const id = req.toolCall.toolCallId
        permissions.requests++
        permissions.pending.add(id)
        try {
          const hasReverseMcpBridge = Boolean(this.sessions.get(key)?.hasMcpServers)
          const result = await this.deps.onPermission?.(req, key, signal, launchPolicy, { hasReverseMcpBridge }) ?? cancelled()
          if (signal.aborted) return cancelled()
          const { outcome } = result
          if (outcome.outcome === 'selected' && req.options.some(o =>
            o.optionId === outcome.optionId && (o.kind === 'allow_once' || o.kind === 'allow_always'))) {
            permissions.granted.add(id)
          }
          return result
        } finally {
          permissions.pending.delete(id)
        }
      }

      const makeExitHandler = () => (code: number | null, signal: NodeJS.Signals | null, exitedClient: AcpClient): void => {
        if (this.clients.get(key) !== exitedClient) return
        const activeTurn = this.active.get(key)
        const permissions = activeTurn?.permissions
        const phase = permissions?.pending.size ? 'permission-pending' : permissions?.granted.size ? 'after-grant' : activeTurn ? 'prompt' : 'idle'
        this.deps.log?.(`agy acp session "${key}" exited unexpectedly (pid=${exitedClient.pid}, phase=${phase}, code=${code}, signal=${signal})`)
        if (phase !== 'idle') {
          this.deps.sessionIndex?.delete(key)
        }
        // Snapshot before aborting the approval. Its promise may resolve during cleanup.
        if (activeTurn && !activeTurn.controller.signal.aborted && permissions?.requests === 1 && !permissions.granted.size) {
          permissions.interruptedBeforeGrant = permissions.pending.values().next().value
        }
        this.sessionUnsubs.get(key)?.()
        this.sessionUnsubs.delete(key)
        this.clients.delete(key)
        this.sessions.delete(key)
        this.sessionEnvs.delete(key)
        this.policies.delete(key)
        if (activeTurn) {
          activeTurn.controller.abort()
          activeTurn.settle()
          this.active.delete(key)
        }
        this.deps.onSessionClosed?.(key)
        this.emitStatus()
      }

      const leaseEnv = lease.env
      const launched = await this.newClient(lease.accountId, policy, leaseEnv, opening.signal, makePermissionBridge(), makeExitHandler())
      client = launched.client
      const acpCwd = launched.isolated?.cwd ?? cwd
      if (policy.coordinator) {
        const peer = client
        this.coordinators.add(peer)
        // Subscribe before session/new. Updates can arrive in the same packet as the RPC reply.
        peer.onAnyUpdate(({ update }) => {
          if (!coordinatorModeDrift(update)) return
          const error = new Error('AGY coordinator lost confirmed default mode')
          if (this.clients.get(key) === peer) this.invalidate(key, error)
          else opening.abort(error)
        })
      }
      const supportsSystemPromptAppend = Boolean(launched.initResult.agentCapabilities?._meta?.antigravity?.systemPrompt?.append)
      opening.signal.throwIfAborted()
      let sessionResult: SessionNewResult | undefined
      let selected: Awaited<ReturnType<AcpSessionPool['selectAdvertisedModel']>> | undefined
      if (preserve) {
        // No prompt, permission or MCP authority until the replacement has proven its model.
        // With no bridge this is the real session. A bridge must be reissued, not shared.
        sessionResult = await client.sessionNew({ cwd: acpCwd, mcpServers: [] })
        try {
          if (policy.coordinator && !confirmsDefault(sessionResult.configOptions, sessionResult.modes))
            throw new Error('AGY coordinator requires confirmed default mode')
          selected = await this.selectAdvertisedModel(client, sessionResult, lease.accountId, model, undefined, effort)
          opening.signal.throwIfAborted()
          if (processPolicyKey(this.policy(key)) !== fingerprint) throw new SessionPolicyChangedError()
        } catch (err) {
          if (!opening.signal.aborted) await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
          throw err
        }
        this.releaseLiveSession(key)
      }
      const mcpServers = await this.deps.getMcpServers?.(key, {
        preferHttp: supportsMcpHttp(launched.initResult),
        ...(bridgePlan && { bridgePlan }),
        listMcpTools: () => this.opening.get(key) === opening && !opening.signal.aborted
          ? options?.listMcpTools?.() ?? [] : [],
      }) ?? []
      if (policy.coordinator && mcpServers.length && (mcpServers.length !== 1 || mcpServers[0]?.name !== 'dsh-tools'))
        throw new Error('AGY coordinator requires the bound dsh-tools bridge')
      opening.signal.throwIfAborted()
      if (sessionResult && mcpServers.length) {
        await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
        opening.signal.throwIfAborted()
        sessionResult = undefined
        selected = undefined
      }

      this.assertAccountEnabled(lease.accountId)
      const persisted = !forceNew ? this.deps.sessionIndex?.get(key) : undefined
      const accountSource = this.accountSource(lease.accountId) ?? 'host'
      const persistedCompactionMatches =
        compactionId === undefined ||
        compactionId === null ||
        persisted?.appliedCompactionId === compactionId
      if (persisted && !persistedCompactionMatches) {
        this.deps.log?.(`starting a fresh ACP session for "${key}" after DSH compaction (${compactionId})`)
      }
      const persistedMatches = Boolean(
        persisted &&
        persistedCompactionMatches &&
        matchesBindingAccount(persisted, lease.accountId, accountSource) &&
        persisted.cwd === cwd &&
        (persisted.policyFingerprint === resumeFingerprint ||
          persisted.policyFingerprint === fingerprint ||
          persisted.policyFingerprint === policyKey(policy)),
      )

      let resumedFromDisk = false
      let resumedVia: 'resume' | 'load' | undefined
      // Ignore replayed conversation content. Only the latest three kinds of metadata affect a restored session.
      const bufferedLoadUpdates = new Map<string, SessionUpdatePayload>()
      const rememberMetadata = (u: SessionUpdatePayload): void => {
        if (!['session_info_update', 'config_option_update', 'usage_update'].includes(u.sessionUpdate)) return
        bufferedLoadUpdates.delete(u.sessionUpdate)
        bufferedLoadUpdates.set(u.sessionUpdate, u)
      }

      const meta = acpSessionMeta(mcpServers)
      const mcpParams = { mcpServers, ...(meta && { _meta: meta }) }
      // A restored conversation can override --agent. Coordinator definitions and homes are per process.
      if (!policy.coordinator && !preserve && persistedMatches && persisted) {
        const resumePayload = {
          sessionId: persisted.acpSessionId,
          cwd,
          ...mcpParams,
        }

        const canLoad = supportsSessionLoad(launched.initResult)

        // Prefer lightweight `session/resume` (no full history replay storm); fall back to `session/load`.
        if (supportsSessionResume(launched.initResult)) {
          const unsubResume = client.onSessionUpdate(persisted.acpSessionId, rememberMetadata)
          try {
            const resumeRes: SessionResumeResult = await client.sessionResume(resumePayload)
            sessionResult = restoredSessionResult(resumeRes, persisted.acpSessionId)
            resumedFromDisk = true
            resumedVia = 'resume'
          } catch (resumeErr) {
            opening.signal.throwIfAborted()
            const allowFallbackToLoad = canLoad && canFallbackFromResumeToLoad(resumeErr)
            if (!canReplaceUnrestorableSession(resumeErr) && !allowFallbackToLoad) throw resumeErr
            bufferedLoadUpdates.clear()
            this.deps.log?.(
              `ACP session/resume unavailable for "${key}"; ${canLoad ? 'trying session/load' : 'starting a new session'}`,
            )
          } finally {
            unsubResume()
          }
        }

        if (!sessionResult && canLoad) {
          const unsubReplay = client.onSessionUpdate(persisted.acpSessionId, rememberMetadata)
          try {
            const loadRes: SessionLoadResult = await client.sessionLoad(resumePayload)
            sessionResult = restoredSessionResult(loadRes, persisted.acpSessionId)
            resumedFromDisk = true
            resumedVia = 'load'
          } catch (loadErr) {
            opening.signal.throwIfAborted()
            // Operational failures leave the index intact. Replace the binding only
            // after the peer definitively cannot restore it and a new session succeeds.
            if (!canReplaceUnrestorableSession(loadErr)) throw loadErr
            bufferedLoadUpdates.clear()
            this.deps.log?.(`ACP session/load unavailable for "${key}"; starting a new session`)
          } finally {
            unsubReplay()
          }
        }
      }

      if (!sessionResult) {
        sessionResult = await client.sessionNew({
          cwd: acpCwd,
          ...mcpParams,
        })
      }

      opening.signal.throwIfAborted()
      if (policy.coordinator && !confirmsDefault(sessionResult.configOptions, sessionResult.modes))
        throw new Error('AGY coordinator requires confirmed default mode')
      if (!selected && !resumedFromDisk && options?.checkReplacementModel && model && (preserve || persisted || effort)) {
        // A cold native binding (or the second, bridged handshake) is not replaced on rejection.
        try {
          selected = await this.selectAdvertisedModel(client, sessionResult, lease.accountId, model, undefined, effort)
          opening.signal.throwIfAborted()
        } catch (err) {
          if (!opening.signal.aborted) await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
          throw err
        }
      }
      if (processPolicyKey(this.policy(key)) !== fingerprint) throw new Error('DSH session policy changed during startup')
      const selectedOptions = selected?.configOptions
      const { routes: modelRoutes, models } = this.captureCatalogFromSession(sessionResult, {
        accountId: lease.accountId, initResult: launched.initResult, image: launched.initResult.agentCapabilities?.promptCapabilities?.image === true,
        deferPublish: Boolean(selectedOptions?.length),
      })
      const configOptions = selected?.configOptions ?? sessionResult.configOptions ?? []
      const appliedSystemHash = resumedFromDisk ? (persisted?.appliedSystemHash ?? null) : null
      const appliedSystemBlockHashes = resumedFromDisk ? (persisted?.appliedSystemBlockHashes ?? null) : null
      const appliedSystemSectionHashes = resumedFromDisk ? (persisted?.appliedSystemSectionHashes ?? null) : null
      const appliedCompactionId = resumedFromDisk
        ? (persisted?.appliedCompactionId ?? compactionId ?? null)
        : (compactionId ?? null)
      const mcpTransport: ManagedAcpSession['mcpTransport'] =
        mcpServers.length === 0
          ? 'none'
          : mcpServers.some((s) => s.type === 'http')
            ? 'http'
            : 'stdio'
      const session: ManagedAcpSession = {
        ...(bridgePlan && { declarationSignature: bridgePlan.signature }),
        models,
        modelRoutes,
        dshSessionKey: key,
        acpSessionId: sessionResult.sessionId,
        accountId: lease.accountId,
        cwd,
        routingModel: model,
        currentModel: selected?.currentModel ?? findCurrentOption(configOptions, 'model') ?? '',
        currentEffort: findCurrentOption(configOptions, 'thought_level') ?? '',
        currentMode: findCurrentOption(configOptions, 'mode') ?? sessionResult.modes?.currentModeId ?? '',
        ...(resumedFromDisk && persisted?.title ? { title: persisted.title } : {}),
        ...(resumedFromDisk ? { resumed: true } : {}),
        ...(resumedVia ? { resumedVia } : {}),
        mcpTransport,
        ...(launched.initResult.agentCapabilities?.promptCapabilities
          ? { promptCapabilities: launched.initResult.agentCapabilities.promptCapabilities }
          : {}),
        configOptions,
        hasMcpServers: mcpServers.length > 0,
        supportsSystemPromptAppend,
        appliedSystemHash,
        appliedSystemBlockHashes,
        appliedSystemSectionHashes,
        appliedCompactionId,
        contextUsed: null,
        contextSize: 0,
        lastActiveAt: Date.now(),
      }
      if (selectedOptions?.length) {
        // session/new describes the peer's initial model. Selection replies describe only
        // changed options, not replacement inventories: preserve the discovered routes.
        this.captureCatalogFromSession({ configOptions: selectedOptions }, { accountId: lease.accountId, session, deferPublish: true })
        this.publishMenu()
      }
      for (const replayUpdate of bufferedLoadUpdates.values()) {
        this.applySessionMetadataUpdate(key, session, replayUpdate)
      }
      this.clients.set(key, client)
      this.sessions.set(key, session)
      this.sessionEnvs.set(key, launched.isolated?.env ?? lease.env)
      this.policies.set(key, fingerprint)
      this.bindPersistentSessionUpdates(key, client, session)
      if (policy.coordinator) this.deps.sessionIndex?.delete(key)
      else this.deps.sessionIndex?.upsert({
        dshSessionKey: key,
        acpSessionId: session.acpSessionId,
        accountId: session.accountId,
        accountSource,
        cwd: session.cwd,
        policyFingerprint: resumeFingerprint,
        appliedSystemHash: session.appliedSystemHash,
        appliedSystemBlockHashes: session.appliedSystemBlockHashes,
        appliedSystemSectionHashes: session.appliedSystemSectionHashes,
        appliedCompactionId: session.appliedCompactionId,
        ...(session.title ? { title: session.title } : {}),
      })
      this.emitStatus()
      return { client, session, created: !resumedFromDisk }
    } catch (err) {
      client?.dispose()
      if (!preserve || !this.owns(existing)) this.deps.onSessionClosed?.(key)
      if (lease && !opening.signal.aborted && isAccountVerificationError(err)) {
        const kind = classifyAccountVerificationError(err)!
        const wrapped = err instanceof AccountVerificationError ? err : new AccountVerificationError(lease.accountId, kind)
        this.reportAccountFailure(lease.accountId, model, wrapped, { code: wrapped.code })
        throw wrapped
      }
      throw err
    } finally { unlinkGeneration?.(); opening.signal.removeEventListener('abort', stopOpening); this.opening.delete(key); lease?.release() }
  }

  private async setSelection(client: AcpClient, params: Parameters<AcpClient['sessionSetConfigOption']>[0], session?: ManagedAcpSession) {
    if (!this.coordinators.has(client)) return client.sessionSetConfigOption(params)
    try {
      const result = await client.sessionSetConfigOption(params)
      if (!confirmsDefault(result?.configOptions)) throw new Error('AGY coordinator lost confirmed default mode during option selection')
      return result
    } catch (error) {
      // A timed-out config change could still have taken effect in the peer.
      if (session && this.owns(session)) this.invalidate(session.dshSessionKey, error instanceof Error ? error : undefined)
      throw error
    }
  }

  private assertSelectionEligible(accountId: string, requested: string, selected: string) {
    // Only the peer's selector can establish that an ID is an alias. Do not strip
    // suffixes: the same spelling can be an independent model on another account.
    if (this.signedOutAccounts.has(accountId) || !this.accountEligible(accountId, requested) ||
        (selected !== requested && !this.accountEligible(accountId, selected))) {
      throw new UnsupportedModelError(accountId, requested, `AGY account ${accountId} is not eligible for ${requested}`)
    }
  }

  /** Select the requested identity on the actual peer; a stale echo is not evidence of missing entitlement. */
  private async selectAdvertisedModel(client: AcpClient, setup: SessionNewResult, accountId: string, model: string,
    configOptions = setup.configOptions ?? [], effort?: string, requireEcho = false) {
    const route = modelCatalog(setup).routes.get(model)
    const target = route?.value ?? model
    let currentModel = findCurrentOption(configOptions, 'model') ?? ''
    if (target && target !== currentModel) {
      const selector = selectOption(configOptions, 'model')
      if (!route && !values(selector).some(o => o.value === target)) {
        this.recordUnsupportedModel(accountId, model)
        throw new UnsupportedModelError(accountId, model)
      }
      const result = await this.setSelection(client, { sessionId: setup.sessionId, configId: selector?.id ?? 'model', value: target })
      if (requireEcho && findCurrentOption(result.configOptions ?? [], 'model') !== target) throw new Error('Unconfirmed delegated model')
      currentModel = findCurrentOption(result.configOptions ?? [], 'model') ?? ''
      if (currentModel !== target) {
        throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select model ${model}`)
      }
      // Never carry over a thought selector belonging to the previous model.
      configOptions = withModelSelector(result.configOptions ?? [], selector, currentModel)
    }
    const fixedEffort = route?.effort
    if (effort && fixedEffort && effort !== fixedEffort) {
      throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not advertise reasoning effort ${effort} for ${model}`)
    }
    const targetEffort = fixedEffort ?? effort
    if (targetEffort) {
      const thought = selectOption(configOptions, 'thought_level')
      if (thought?.currentValue !== targetEffort) {
        if (!thought || !values(thought).some(v => v.value === targetEffort)) {
          throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select reasoning effort ${targetEffort} for ${model}`)
        }
        const res = await this.setSelection(client, { sessionId: setup.sessionId, configId: thought.id, value: targetEffort })
        if (requireEcho && findCurrentOption(res.configOptions ?? [], 'model') !== currentModel) throw new Error('Unconfirmed delegated model after effort selection')
        if (!res.configOptions || findCurrentOption(res.configOptions, 'thought_level') !== targetEffort ||
            (findCurrentOption(res.configOptions, 'model') ?? currentModel) !== currentModel) {
          throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select reasoning effort ${targetEffort} for ${model}`)
        }
        configOptions = withModelSelector(res.configOptions, selectOption(configOptions, 'model'), currentModel)
      }
    }
    this.assertSelectionEligible(accountId, model, currentModel)
    if (route && this.isAccountModelKnownUnsupported(accountId, model)) {
      // A fresh positive invalidates the hint, including an older complete inventory. Do not publish this helper's menu.
      this.captureCatalogFromSession(setup, { accountId, fromProbe: 'target' })
    }
    return { currentModel, configOptions, route }
  }

  /** One named lease for the entire turn, including native resume or load. */
  async runDelegatedPrompt(accountId: string, model: string, prompt: string, authority: () => SessionPolicy,
    parentPolicy: () => SessionPolicy, ownerSignal: AbortSignal, options: DelegatedTurnOptions = {}) {
    const parent = parentPolicy()
    const resolvedHostFullAccess = options.hostFullAccess !== false &&
      parent.mode === 'danger-full-access' && parent.preset === 'danger-full-access' && parent.approval === 'never'
    return runAgyDelegatedPrompt({
      accountProvider: this.accountProvider,
      stateDir: this.deps.stateDir,
      agyStorageDir: this.deps.agyStorageDir,
      accountHomes: () => this.getAccountHomes(),
      lifetimeSignal: this.lifetime.signal,
      getConfig: () => this.deps.getConfig(),
      resolveBin: () => this.deps.resolveBin(),
      prepareArgv: (argv, policy, signal) => this.prepareArgv(argv, policy, signal),
      ...(this.deps.log ? { log: this.deps.log } : {}),
      getAccountGenerationSignal: id => this.generation(id).controller.signal,
      getQuotaSample: id => this.quotaSamples.get(id),
      newClient: (id, policy, env, signal, onPermission, delegated) =>
        this.newClient(id, policy, env, signal, onPermission, undefined, undefined, delegated),
      selectAdvertisedModel: (client, setup, id, m, configOptions, effort, strict) =>
        this.selectAdvertisedModel(client, setup, id, m, configOptions, effort, strict),
      recordTurnUsage: (usage, meta) => this.recordTurnUsage(usage, meta),
      reportAccountSuccess: (id, m) => this.reportAccountSuccess(id, m),
      reportAccountFailure: (id, m, err, opts) => this.reportAccountFailure(id, m, err, opts),
      recordAccountFailureUsage: (id, m, err, opts) => this.recordAccountFailureUsage(id, m, err, opts),
    }, accountId, model, prompt, authority, ownerSignal, {
      ...options,
      hostFullAccess: resolvedHostFullAccess,
    })
  }

  /**
   * Stateless, read-only, tool-free auxiliary prompt execution (e.g. `session-title`, `compaction`).
   * Never enters `this.sessions`, refuses all permissions, enforces `mode=default`, and cleans up immediately.
   */
  async runAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult> {
    const key = params.sessionKey
    if (!key) return this.reportAuxiliaryPrompt(params)
    const controller = new AbortController()
    const targets = this.auxiliaryTargets.get(key) ?? new Set<AbortController>()
    this.auxiliaryTargets.set(key, targets)
    targets.add(controller)
    try {
      return await this.reportAuxiliaryPrompt({ ...params, signal: params.signal
        ? AbortSignal.any([params.signal, controller.signal]) : controller.signal })
    } finally {
      targets.delete(controller)
      if (!targets.size && this.auxiliaryTargets.get(key) === targets) this.auxiliaryTargets.delete(key)
    }
  }

  private disposeWarmAuxiliary(accountId?: string, reason?: Error): void {
    const ids = accountId !== undefined ? [accountId] : [...this.warmAuxiliary.keys()]
    for (const id of ids) {
      const entry = this.warmAuxiliary.get(id)
      if (!entry) continue
      this.warmAuxiliary.delete(id)
      entry.client.dispose(reason)
    }
  }

  private async acquireWarmAuxiliaryClient(
    accountId: string,
    policy: FilePolicy,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission: (req: RequestPermissionParams) => Promise<RequestPermissionResult>,
  ): Promise<{ client: AcpClient; initResult: InitializeResult; release(healthy: boolean): void }> {
    const existing = this.warmAuxiliary.get(accountId)
    if (existing && !existing.busy) {
      if (existing.cwd === policy.workspaceRoot && existing.client.isRunning) {
        existing.busy = true
        existing.lastActiveAt = Date.now()
        return {
          client: existing.client,
          initResult: existing.initResult,
          release: (healthy) => {
            if (this.warmAuxiliary.get(accountId) !== existing) {
              existing.client.dispose()
              return
            }
            if (!healthy || this.disposed || !existing.client.isRunning) {
              this.warmAuxiliary.delete(accountId)
              existing.client.dispose()
              return
            }
            existing.busy = false
            existing.lastActiveAt = Date.now()
          },
        }
      }
      this.warmAuxiliary.delete(accountId)
      existing.client.dispose()
    }

    const launched = await this.newClient(accountId, policy, env, signal, onPermission)
    return {
      client: launched.client,
      initResult: launched.initResult,
      release: (healthy) => {
        if (!healthy || this.disposed || !launched.client.isRunning || this.warmAuxiliary.has(accountId)) {
          launched.client.dispose()
          return
        }
        this.warmAuxiliary.set(accountId, {
          cwd: policy.workspaceRoot,
          client: launched.client,
          initResult: launched.initResult,
          busy: false,
          lastActiveAt: Date.now(),
        })
      },
    }
  }

  private async reportAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult> {
    const self = this
    return reportAgyAuxiliaryPrompt({
      get disposed() { return self.disposed },
      lifetimeSignal: this.lifetime.signal,
      getConfig: () => this.deps.getConfig(),
      ...(this.deps.log ? { log: this.deps.log } : {}),
      policy: k => this.policy(k),
      assertModelAccountAvailable: m => this.assertModelAccountAvailable(m),
      isStrictModelRoute: m => this.isStrictModelRoute(m),
      enabledAccountCount: () => this.enabledAccountCount(),
      acquireAccountLease: (k, m, exclude, effort) => this.acquireAccountLease(k, m, this.excludeSignedOut(exclude), effort),
      getAccountGenerationSignal: id => this.generation(id).controller.signal,
      newClient: (id, policy, env, signal, onPermission) =>
        this.newClient(id, policy, env, signal, onPermission),
      acquireWarmClient: (id, policy, env, signal, onPermission) =>
        this.acquireWarmAuxiliaryClient(id, policy, env, signal, onPermission),
      selectAdvertisedModel: (client, setup, id, m, configOptions, effort) =>
        this.selectAdvertisedModel(client, setup, id, m, configOptions, effort),
      recordTurnUsage: (usage, meta) => this.recordTurnUsage(usage, meta),
      reportAccountSuccess: (id, m) => this.reportAccountSuccess(id, m),
      reportAccountFailure: (id, m, err, opts) => this.reportAccountFailure(id, m, err, opts),
      recordAccountFailureUsage: (id, m, err, opts) => this.recordAccountFailureUsage(id, m, err, opts),
      recordGeoRejection: (id, env, publish) => this.recordGeoRejection(id, env, publish),
      finishHelperSession: (client, init, id) => this.finishHelperSession(client, init, id),
    }, params)
  }

  async syncSessionOptions(
    client: AcpClient,
    session: ManagedAcpSession,
    desired: { model?: string | undefined; effort?: string | undefined; configuredEffort?: string; mode?: string; verifySelection?: boolean },
  ): Promise<void> {
    if (this.coordinators.has(client) && (session.currentMode !== 'default' || (desired.mode !== undefined && desired.mode !== 'default')))
      throw new Error('AGY coordinator requires confirmed default mode')
    const route = desired.model ? session.modelRoutes.get(desired.model) : undefined
    const model = route?.value ?? desired.model
    if (desired.model && model) this.assertSelectionEligible(session.accountId, desired.model, model)
    if (desired.verifySelection && model && model !== session.currentModel && !route &&
        !values(selectOption(session.configOptions, 'model')).some(e => e.value === model)) {
      this.recordUnsupportedModel(session.accountId, desired.model!)
      throw new UnsupportedModelError(session.accountId, desired.model!)
    }
    if (desired.verifySelection && desired.effort && route?.effort && route.effort !== desired.effort) {
      throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
        `ACP account ${session.accountId} did not advertise reasoning effort ${desired.effort} for ${desired.model}`)
    }
    if (model && model !== session.currentModel) {
      const modelOption = selectOption(session.configOptions, 'model')
      const res = await this.setSelection(client, {
        sessionId: session.acpSessionId,
        configId: modelOption?.id ?? 'model', value: model,
      }, session)
      session.configOptions = res.configOptions ?? []
      session.currentModel = findCurrentOption(session.configOptions, 'model') ?? ''
      session.currentEffort = findCurrentOption(session.configOptions, 'thought_level') ?? ''
      if (session.currentModel !== model) {
        const requested = desired.model ?? model
        if (!route && !values(selectOption(session.configOptions, 'model')).some(e => e.value === model)) {
          this.recordUnsupportedModel(session.accountId, requested)
        }
        throw new UnsupportedModelError(session.accountId, requested, `agy did not select model ${model}`)
      }
      session.contextUsed = null
      session.contextSize = 0
      if (this.owns(session)) this.captureCatalogFromSession({ configOptions: session.configOptions }, { accountId: session.accountId, session })
    }
    const fixedEffort = route?.effort
    const effort = fixedEffort ?? desired.effort
      ?? defaultEffort(session.models.find(m => m.value === model), desired.configuredEffort ?? '')
    if (effort && effort !== session.currentEffort) {
      const option = selectOption(session.configOptions, 'thought_level')
      if (option && values(option).some(o => o.value === effort)) {
        const res = await this.setSelection(client, { sessionId: session.acpSessionId, configId: option.id, value: effort }, session)
        if (res.configOptions) session.configOptions = res.configOptions
        session.currentEffort = findCurrentOption(res.configOptions ?? [], 'thought_level') ?? ''
        const retained = findCurrentOption(res.configOptions ?? [], 'model')
        if (retained && retained !== session.currentModel) {
          session.currentModel = retained
          throw new UnsupportedModelError(session.accountId, desired.model ?? model ?? retained,
            `agy did not retain model ${desired.model} while selecting reasoning effort ${effort}`)
        }
      }
      if (session.currentEffort !== effort) {
        throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
          `agy did not select reasoning effort ${effort} for ${desired.model}`)
      }
    }

    if (desired.mode && desired.mode !== session.currentMode) {
      const res = await client.sessionSetConfigOption({
        sessionId: session.acpSessionId,
        configId: 'mode',
        value: desired.mode,
      })
      if (res.configOptions) {
        session.configOptions = res.configOptions
        session.currentMode = findCurrentOption(res.configOptions, 'mode') ?? desired.mode
        const retained = findCurrentOption(res.configOptions, 'model')
        if (desired.verifySelection && model && retained && retained !== model) {
          session.currentModel = retained
          throw new UnsupportedModelError(session.accountId, desired.model ?? model, `agy did not retain model ${desired.model}`)
        }
        if (route || (desired.verifySelection && effort)) {
          session.currentEffort = findCurrentOption(res.configOptions, 'thought_level') ?? ''
          if (effort && session.currentEffort !== effort) {
            throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
              `agy did not retain reasoning effort ${effort} for ${desired.model}`)
          }
        }
      } else {
        session.currentMode = desired.mode
      }
    }
  }

  invalidateCatalog(): void {
    this.accountCatalogs.clear()
    // Existing menu entries are a last-known-good fallback until re-probed.
    for (const entry of this.menuObservations.values()) entry.expiresAt = entry.menuRefreshAt = 0
    this.restartCatalogProbe()
    this.reconcileMenuAccounts()
  }

  private menuAccountIds(): string[] {
    return this.accountStates().filter(a => a.enabled && !this.signedOutAccounts.has(a.id)).map(a => a.id)
  }

  private accountEligible(id: string, model?: string): boolean {
    return this.accountProvider.isAccountEligible?.(id, model) ?? this.accountStates().some(a => a.enabled && a.id === id)
  }

  private visibleMenuObservations(): Array<[string, MenuObservation]> {
    return this.menuAccountIds().flatMap(id => {
      const entry = this.menuObservations.get(id)
      return entry && this.accountEligible(id) ? [[id, entry]] : []
    })
  }

  private publicModels(entries = this.visibleMenuObservations()): AcpModelOption[] {
    const result = new Map<string, AcpModelOption>()
    const routing = this.accountProvider.getModelRouting?.()
    for (const [accountId, { catalog }] of entries) {
      const unsupported = this.accountCatalogs.get(accountId)?.unsupportedModels
      for (const model of catalog.models) {
        if (!this.accountEligible(accountId, model.value) || unsupported?.has(model.value)) continue
        if (model.variantOf && (!this.accountEligible(accountId, model.variantOf) || unsupported?.has(model.variantOf))) continue
        const rule = resolveModelAccountRoute(routing, model.value)?.rule
        if (rule?.fallback === 'strict' && rule.accountId !== accountId) continue
        const existing = result.get(model.value)
        if (!existing || (existing.variantOf && !model.variantOf)) {
          result.set(model.value, { ...model, efforts: [...model.efforts] })
        } else if (Boolean(model.variantOf) === Boolean(existing.variantOf)) {
          existing.efforts = sortedEfforts([...existing.efforts, ...model.efforts])
          if (existing.nativeEffort !== model.nativeEffort) delete existing.nativeEffort
        }
      }
    }
    return [...result.values()]
  }

  private publishMenu(recovered = false): void {
    const menu = this.visibleMenuObservations()
    const signature = JSON.stringify([this.publicModels(menu), this.supportsImageInput()])
    if (!this.catalogSignature && !menu.length && !recovered) {
      this.catalogSignature = signature
      return
    }
    if (signature === this.catalogSignature && !recovered) return
    this.catalogSignature = signature
    this.emit('models-updated')
    this.emitStatus()
  }

  /** An empty inventory is a valid, stable menu, not a transient discovery failure. */
  private reconcileMenuAccounts(): boolean {
    if (this.disposed) return false
    const enabled = this.accountStates().filter(a => a.enabled).map(a => a.id)
    const scope = JSON.stringify(enabled)
    if (scope !== this.catalogScope) {
      this.catalogScope = scope
      this.restartCatalogProbe()
      this.lastError = null
      const keep = new Set(enabled)
      for (const id of this.menuObservations.keys()) if (!keep.has(id)) this.menuObservations.delete(id)
      for (const id of this.accountCatalogs.keys()) if (!keep.has(id)) this.accountCatalogs.delete(id)
    }
    if (!this.catalogProbe) this.publishMenu()
    return enabled.length > 0
  }

  private restartCatalogProbe(): void {
    this.catalogGeneration++
    this.catalogController.abort(new Error('ACP catalog scope changed; retry discovery'))
    this.catalogController = new AbortController()
    this.targetProbes.clear()
    this.targetProbeExpiry.clear()
    this.catalogBackoffUntil = 0
    clearTimeout(this.catalogRetry)
    this.catalogRetry = undefined
    this.catalogRetryCount = 0
    this.catalogProbe = undefined
  }

  readModelMenu(): Promise<AcpModelOption[]> {
    return this.refreshModels(undefined, undefined, 'menu')
  }

  private runCatalogProbe(cwd: string | undefined, source: CatalogProbeSource): Promise<AcpModelOption[]> {
    if (!this.catalogProbe) {
      const gen = this.catalogGeneration
      const signal = AbortSignal.any([this.lifetime.signal, this.catalogController.signal])
      const probe = this.probeMenuCatalog(cwd, gen, signal, source).then(({ errors, succeeded }) => {
        signal.throwIfAborted()
        const tosError = errors.find(isTosViolationError)
        const recovered = this.lastError !== null && !errors.length
        if (!errors.length) {
          this.lastError = null
          this.catalogBackoffUntil = 0
          clearTimeout(this.catalogRetry)
          this.catalogRetry = undefined
          this.catalogRetryCount = 0
        } else {
          this.lastError = source === 'manual' && !tosError && !isAccountVerificationError(errors[0])
            ? '模型目录刷新失败，请查看账号检测结果'
            : formatCatalogProbeError(tosError ?? errors[0])
          // TOS terminates this round and cancels even an earlier transient retry.
          if (tosError) {
            clearTimeout(this.catalogRetry)
            this.catalogRetry = undefined
          }
          const retryable = !tosError && errors.some(err => !isGeoUnsupportedError(err) && !isAccountVerificationError(err))
          const delay = retryable ? [5_000, 30_000, 60_000][this.catalogRetryCount] : undefined
          if (delay !== undefined && !this.catalogRetry) {
            this.catalogRetryCount++
            this.catalogRetry = setTimeout(() => {
              this.catalogRetry = undefined
              this.catalogBackoffUntil = 0
              void this.refreshModels(cwd, undefined, 'retry').catch(() => {})
            }, delay)
            this.catalogRetry.unref?.()
          }
          this.catalogBackoffUntil = Date.now() + (delay ?? 30_000)
        }
        this.publishMenu(recovered)
        if (errors.length) this.emitStatus()
        if (tosError || (!succeeded && errors.length)) throw tosError ?? errors[0]
        return this.publicModels()
      }).finally(() => {
        if (this.catalogProbe === probe) this.catalogProbe = undefined
      })
      this.catalogProbe = probe
    }
    return this.catalogProbe
  }

  async refreshModels(cwd?: string, signal?: AbortSignal, source: CatalogRefreshSource = 'runtime'): Promise<AcpModelOption[]> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('ACP session pool disposed')
    this.readAccountHealth()
    if (!this.reconcileMenuAccounts()) return []
    const ids = this.menuAccountIds()
    if (!ids.length) return []
    const now = Date.now()
    const eligible = ids.filter(id => this.accountEligible(id))
    const cached = this.publicModels()
    if (source === 'menu' && eligible.length) {
      // A fresh partial menu can be empty after strict routing or family cooldown filters.
      if (eligible.every(id => (this.menuObservations.get(id)?.menuRefreshAt ?? 0) > now)) return cached
      if (cached.length) {
        if (!this.catalogProbe && now >= this.catalogBackoffUntil) {
          void this.runCatalogProbe(cwd, source).catch(() => { /* 探测已记录错误和重试状态。 */ })
        }
        return cached
      }
    }
    if (!this.catalogProbe && ((cached.length > 0 && now < this.catalogBackoffUntil) ||
      (eligible.length > 0 && eligible.every(id => (this.menuObservations.get(id)?.expiresAt ?? 0) > now)))) return cached
    const probe = this.runCatalogProbe(cwd, source)
    // Cancel only this caller's wait: the constrained probe is shared by unrelated callers.
    const aborted = signal ? Promise.withResolvers<never>() : undefined
    const listener = signal && aborted ? addAbortListener(signal, () => aborted.reject(signal.reason)) : undefined
    try {
      await (aborted ? Promise.race([probe, aborted.promise]) : probe)
      this.reconcileMenuAccounts()
      return this.publicModels()
    } catch (err) {
      signal?.throwIfAborted()
      if (!this.disposed) {
        const hasAccounts = this.reconcileMenuAccounts()
        const fallback = this.publicModels()
        if (!hasAccounts || fallback.length > 0) return fallback
      }
      throw err
    } finally {
      listener?.[Symbol.dispose]()
    }
  }

  async forceRefreshModels(cwd?: string): Promise<AcpModelOption[]> {
    if (this.disposed) throw new Error('ACP session pool disposed')
    this.readAccountHealth()
    if (!this.reconcileMenuAccounts() || !this.menuAccountIds().length) return []
    this.restartCatalogProbe()
    await this.runCatalogProbe(cwd, 'manual')
    this.reconcileMenuAccounts()
    return this.publicModels()
  }

  async deleteDelegatedSession(accountId: string, id: string, caller: AbortSignal) {
    const reserved = () => [...this.sessions.values()].some(s => s.acpSessionId === id) ||
      this.deps.sessionIndex?.hasNativeSession(id)
    if (!id || reserved() || !this.accountProvider.acquireQuotaLease || this.disposed) return 'skipped'
    const signal = AbortSignal.any([caller, this.lifetime.signal, this.generation(accountId).controller.signal, AbortSignal.timeout(4000)])
    signal.throwIfAborted()
    const lease = await this.acquireVerificationLease(accountId)
    try {
      signal.throwIfAborted()
      if (lease.accountId !== accountId || reserved()) return 'skipped'
      const policy: FilePolicy = { sessionId: '__cleanup__', mode: 'read-only',
        workspaceRoot: this.deps.getConfig().workspaceRoot || process.cwd() }
      const { client, initResult } = await this.newClient(accountId, policy, lease.env, signal)
      const stop = () => client.dispose(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
      try {
        const capability = initResult.agentCapabilities?.sessionCapabilities?.delete
        if (capability !== true && !(capability && typeof capability === 'object' && !Array.isArray(capability))) return 'unsupported'
        signal.throwIfAborted()
        this.assertAccountEnabled(accountId)
        if (!client.isRunning || reserved()) return 'skipped'
        await client.request('session/delete', { sessionId: id }, 1000)
        return 'deleted'
      } catch (error) {
        if (error instanceof AcpRpcError) {
          if (error.code === -32601) return 'unsupported'
          if (/session.*(?:missing|not found|does not exist)|unknown session/i.test(error.message)) return 'already_missing'
        }
        throw error
      } finally { signal.removeEventListener('abort', stop); client.dispose() }
    } finally { lease.release() }
  }

  // Only the child which just created this disposable session may retire it. If the peer
  // has no native delete operation, close it and leave shared profile files untouched.
  private async finishHelperSession(client?: AcpClient, init?: InitializeResult, id?: string): Promise<void> {
    if (!id || !client?.isRunning || [...this.sessions.values()].some(s => s.acpSessionId === id) ||
        this.deps.sessionIndex?.hasNativeSession(id)) return
    const capability = init?.agentCapabilities?.sessionCapabilities?.delete
    const method = capability === true || (capability && typeof capability === 'object' && !Array.isArray(capability))
      ? 'session/delete' : 'session/close'
    await client.request(method, { sessionId: id }, 1_000).catch(() => {})
  }

  /** Run the same confined, prompt-free native handshake for menu and staged-login probes.
   * The staged form is deliberately not associated with a scheduler account or a live catalog. */
  private async readNativeCatalog(account: string | { pendingEnterpriseBin: string }, root: string, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal, probe: CatalogProbe) {
    signal.throwIfAborted()
    const policy: FilePolicy = { sessionId: '__catalog__', workspaceRoot: root, mode: 'read-only' }
    probe.stage = 'startup'
    const { client, initResult } = await this.newClient(account, policy, env, signal, undefined, undefined, probe)
    let sessionId: string | undefined
    const stop = () => client.dispose(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      probe.checkAccount?.()
      probe.stage = 'session'
      const res = await client.sessionNew({ cwd: root, mcpServers: [] })
      sessionId = res.sessionId
      signal.throwIfAborted()
      if (!sessionId?.trim()) {
        probe.reason = 'empty'
        throw new Error('Empty ACP session ID')
      }
      return { res, initResult }
    } finally {
      try { if (!signal.aborted) await this.finishHelperSession(client, initResult, sessionId) }
      finally { signal.removeEventListener('abort', stop); client.dispose() }
    }
  }

  /** Verify only pending credentials. No retries, fallback leases, cached models or publication. */
  async verifyPendingEnterprise(bin: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    if (!env.HOME || !env.SSH_CONNECTION || env.AGY_ACP_FORCE_FILE_STORAGE !== '1') throw new Error('企业登录核验必须使用隔离 HOME')
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(30_000)])
    deadline.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const listener = addAbortListener(deadline, () => aborted.reject(deadline.reason))
    const probe = async () => {
      const result = await this.readNativeCatalog({ pendingEnterpriseBin: bin }, cwd, env, deadline, { source: 'enterprise-login', stage: 'startup' })
      deadline.throwIfAborted()
      if (!modelCatalog(result.res).models.length) throw new Error('Empty ACP catalog')
      return result
    }
    try { return await Promise.race([probe(), aborted.promise]) }
    catch {
      // Do not surface raw enterprise RPC, authentication, path or proxy diagnostics.
      throw new Error('企业 ACP 核验未通过：未能确认企业身份和可用模型，账号未保存')
    } finally { listener[Symbol.dispose]() }
  }

  publishVerifiedEnterprise(accountId: string, { res, initResult }: { res: SessionNewResult; initResult: InitializeResult }): void {
    if (!this.accountStates().some(a => a.enabled && a.id === accountId)) return
    this.evictSessionsForAccount(accountId)
    this.captureCatalogFromSession(res, { accountId, fromProbe: 'menu', initResult,
      image: initResult.agentCapabilities?.promptCapabilities?.image === true })
    this.accountProvider.markAuthVerified?.(accountId)
  }

  private async probeMenuCatalog(cwd: string | undefined, expectedGen: number, signal: AbortSignal, source: CatalogProbeSource) {
    const ids = this.menuAccountIds()
    const eligible = ids.filter(id => this.accountEligible(id))
    const now = Date.now()
    // 后台刷新仍按请求预检的时效补齐账号，保证并发预检可以安全地等待同一个探测。
    const due = eligible.filter(id => source === 'manual' || (this.menuObservations.get(id)?.expiresAt ?? 0) <= now)
    const errors: unknown[] = []
    let succeeded = eligible.some(id => !due.includes(id) && this.menuObservations.has(id))
    // Reuse the scheduler's diagnostic when all accounts are blocked; never launch a blocked peer.
    for (const accountId of eligible.length ? due : ids.slice(0, 1)) {
      signal.throwIfAborted()
      try {
        await this.probeCatalog(cwd, expectedGen, { accountId, menu: true }, source, signal)
        succeeded = true
      } catch (err) {
        signal.throwIfAborted()
        const previous = this.menuObservations.get(accountId)
        if (previous) previous.expiresAt = previous.menuRefreshAt = 0
        errors.push(err)
        if (isTosViolationError(err)) break
      }
    }
    return { errors, succeeded }
  }

  /** A diagnostic observes only the named profile. It cannot authenticate a blocked
   * account back into rotation or retire any of its live sessions. */
  async refreshAccountModels(accountId: string): Promise<void> {
    this.assertAccountEnabled(accountId)
    this.readAccountHealth()
    try {
      await this.probeCatalog(undefined, undefined, { accountId }, 'account-diagnostic')
    } catch {
      throw new Error('账号模型目录检测失败')
    } finally {
      if (!this.disposed) this.emitStatus()
    }
  }

  private async probeCatalog(
    cwd: string | undefined,
    expectedGen: number | undefined,
    target: { accountId: string; model?: string | undefined; menu?: boolean },
    source: CatalogProbe['source'],
    baseSignal = this.lifetime.signal,
  ): Promise<AcpModelOption[]> {
    const { accountId } = target
    const diagnostic = source === 'account-diagnostic'
    const named = diagnostic || source === 'account-verification'
    const generation = this.generation(accountId)
    const signal = AbortSignal.any([baseSignal, generation.controller.signal, ...(named ? [AbortSignal.timeout(30_000)] : [])])
    const probe: CatalogProbe = { source, stage: 'account' }
    const manual = diagnostic || source === 'manual'
    const profile = named || manual ? this.accountProvider.getProfile?.(accountId) : undefined
    const current = () => isDeepStrictEqual(profile, this.accountProvider.getProfile?.(accountId))
    if (named || manual) {
      probe.checkAccount = () => {
        if (!current()) throw new Error('Account profile changed')
        this.assertAccountEnabled(accountId)
        if (manual && (!this.deps.getConfig().enabled || this.signedOutAccounts.has(accountId) || !this.accountEligible(accountId))) {
          probe.stage = 'account'
          probe.reason = 'blocked'
          throw new Error('Account unavailable')
        }
      }
    }
    let lease: AccountLease | undefined
    try {
      signal.throwIfAborted()
      // Global discovery uses scheduler eligibility and its existing blocked-account diagnostics.
      if (named) probe.checkAccount?.()
      lease = named ? await this.acquireVerificationLease(accountId, signal)
        : await this.acquireAccountLease('__catalog__', target.model, new Set(this.accountStates().filter(a => a.id !== accountId).map(a => a.id)))
      signal.throwIfAborted()
      probe.checkAccount?.()
      if (lease.accountId !== accountId) throw new Error('ACP catalog account changed during preparation; retry the turn')
      const root = cwd || this.deps.getConfig().workspaceRoot || process.cwd()
      const { res, initResult } = await this.readNativeCatalog(accountId, root, lease.env, signal, probe)
      signal.throwIfAborted()
      probe.checkAccount?.()
      if (expectedGen !== undefined && expectedGen !== this.catalogGeneration) throw new Error('ACP catalog scope changed; retry discovery')
      this.assertAccountEnabled(accountId)
      if (named && profile?.source === 'managed' && inspectAccountAuthStatus(profile) !== 'logged_in') {
        probe.stage = 'auth'
        throw new Error('Account identity changed')
      }
      probe.stage = 'catalog'
      const live = this.captureCatalogFromSession(res, {
        accountId, fromProbe: target.menu || named ? 'menu' : 'target', deferPublish: target.menu,
        initResult, image: initResult.agentCapabilities?.promptCapabilities?.image === true,
      })
      if (!diagnostic) this.accountProvider.markAuthVerified?.(accountId)
      return live.models
    } catch (err) {
      baseSignal.throwIfAborted()
      generation.controller.signal.throwIfAborted()
      if ((named || manual) && current()) {
        const reason = catalogFailureReason(probe, signal.aborted ? signal.reason : err)
        this.catalogEntry(accountId).failure = { stage: probe.stage, reason, at: Date.now() }
      }
      if (named || lease?.accountId !== accountId) throw err
      if (isTosViolationError(err) || isAccountVerificationError(err) || isAuthFailureError(err)) this.reportAccountFailure(accountId, '', err)
      if (isGeoUnsupportedError(err)) this.recordGeoRejection(accountId, lease.env, false)
      throw err
    } finally {
      lease?.release()
    }
  }

  workspaceChanged(key: string): void {
    const reason = new SessionPolicyChangedError()
    for (const controller of this.auxiliaryTargets.get(key) ?? []) controller.abort(reason)
    this.invalidate(key, reason)
  }

  invalidate(key: string, reason?: Error): void {
    if (reason instanceof SessionPolicyChangedError) {
      this.deps.sessionIndex?.delete(key)
    }
    if (!this.opening.has(key) && !this.sessions.has(key) && !this.clients.has(key)) return
    this.opening.get(key)?.abort(reason)
    this.releaseLiveSession(key, reason)
  }

  private releaseLiveSession(key: string, reason?: Error): void {
    this.active.get(key)?.controller.abort()
    this.active.get(key)?.settle()
    this.active.delete(key)
    this.sessionUnsubs.get(key)?.()
    this.sessionUnsubs.delete(key)
    this.sessions.delete(key)
    this.sessionEnvs.delete(key)
    this.policies.delete(key)
    const client = this.clients.get(key)
    this.clients.delete(key)
    client?.dispose(reason)
    this.deps.onSessionClosed?.(key)
    this.emitStatus()
  }

  isStrictModelRoute(model: string): boolean {
    return this.accountProvider.isStrictModelRoute?.(model) ??
      resolveModelAccountRoute(this.accountProvider.getModelRouting?.(), model)?.rule.fallback === 'strict'
  }

  enabledAccountCount(): number {
    return this.accountStates().filter(a => a.enabled).length
  }

  private accountStates(): ReadonlyArray<Pick<AccountHealthSnapshot, 'id' | 'enabled'>> {
    return this.accountProvider.getAccountStates?.() ?? this.accountProvider.getHealthSnapshots?.() ?? []
  }

  private assertAccountEnabled(id: string): void {
    const account = this.accountStates().find(a => a.id === id)
    if (!account?.enabled) throw new Error(`账号“${id}”${account ? '已停用' : '不存在'}`)
  }

  /** Validate inventory before any discovery or I/O, including cached session reuse. */
  assertModelAccountAvailable(model: string): void {
    const states = this.accountStates()
    const rule = resolveModelAccountRoute(this.accountProvider.getModelRouting?.(), model)?.rule
    if (rule?.fallback === 'strict') {
      const account = states.find(a => a.id === rule.accountId)
      if (!account?.enabled) throw new Error(`模型“${model}”已严格锁定到账号“${rule.accountId}”：${account ? '账号已停用' : '账号不存在'}`)
    }
    if (!states.some(a => a.enabled)) throw new Error(NO_ENABLED_ACCOUNTS)
  }

  /** Let the next turn's scheduler and selection preflight decide whether to replace a live binding. */
  switchActiveAccount(accountId: string | null): void {
    if (accountId !== null) this.assertAccountEnabled(accountId)
    this.accountProvider.setPreferredAccount?.(accountId)
    this.emitStatus()
  }

  /** Retire live sessions pinned to an account without interrupting active turns (e.g. after re-login). */
  retireSessionsForAccount(accountId: string): void {
    this.disposeWarmAuxiliary(accountId)
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.accountId !== accountId) continue
      this.deps.sessionIndex?.delete(key)
      const turn = this.active.get(key)
      if (turn) turn.retire = true
      else this.invalidate(key)
    }
  }

  private async acquireVerificationLease(id: string, signal?: AbortSignal): Promise<AccountLease> {
    // This API leases precisely one named isolated environment (not a scheduler fallback).
    if (!this.accountProvider.acquireQuotaLease) throw new Error('Named account lease unavailable')
    return this.accountProvider.acquireQuotaLease(id, signal)
  }

  async verifyAccountAuthAndRefreshCatalog(accountId:string): Promise<'verified' | 'local_only'> {
    this.assertAccountEnabled(accountId)
    this.evictSessionsForAccount(accountId)
    const generation = this.generation(accountId)
    let status: 'verified' | 'local_only' = 'local_only'
    try {
      const models = await this.probeCatalog(undefined, undefined, { accountId }, 'account-verification')
      if (models.length) status = 'verified'
    } catch { /* Local credentials remain intact even when an older CLI rejects authenticate. */ }
    if (this.disposed || generation !== this.generation(accountId) || !this.accountStates().some(a => a.enabled && a.id === accountId)) return 'local_only'
    if (status === 'verified' && this.lastError !== null) {
      this.lastError = null
    }
    this.deps.onAccountVerification?.(accountId,status); this.emitStatus(); return status
  }

  /** Evict live sessions currently pinned to an account (e.g. after removal, disable, or proxy change). */
  evictSessionsForAccount(accountId: string, reason?: Error): number {
    if (this.geoRejections.delete(accountId)) this.accountProvider.clearGeoBlock?.(accountId)
    this.disposeWarmAuxiliary(accountId, reason)
    const old = this.generation(accountId)
    this.generations.set(accountId,{version:old.version+1, revision:++this.leaseRevision, controller:new AbortController()})
    old.controller.abort(reason ?? new Error('Account credentials changed'))
    this.deps.sessionIndex?.deleteAccount(accountId, this.accountSource(accountId))
    this.accountCatalogs.delete(accountId)
    this.menuObservations.delete(accountId)
    this.restartCatalogProbe()
    this.quotaSamples.delete(accountId)
    const pendingQuota = this.quotaReads.get(accountId)
    if (pendingQuota) {
      this.quotaReads.delete(accountId)
      pendingQuota.controller.abort()
    }
    this.accountProvider.clearQuotaSamples?.(accountId)
    this.publishMenu()
    let closed = 0
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.accountId === accountId) {
        this.invalidate(key, reason)
        closed++
      }
    }
    return closed
  }

  evictSession(key: string, reason?: Error): void {
    this.deps.sessionIndex?.delete(key)
    this.invalidate(key, reason)
  }

  async closeSession(key: string): Promise<void> {
    this.deps.sessionIndex?.delete(key)
    this.invalidate(key)
  }

  async resetAllSessions(): Promise<number> {
    this.disposeWarmAuxiliary()
    this.deps.sessionIndex?.clear()
    const keys = new Set([...this.sessions.keys(), ...this.opening.keys(), ...this.clients.keys()])
    for (const key of keys) this.invalidate(key)
    this.emitStatus()
    return keys.size
  }

  async sweepIdleSessions(): Promise<void> {
    const ttl = this.deps.getConfig().sessionIdleTtlMs
    const now = Date.now()
    for (const [accountId, aux] of this.warmAuxiliary) {
      if (!aux.busy && now - aux.lastActiveAt > ttl) {
        this.warmAuxiliary.delete(accountId)
        aux.client.dispose()
      }
    }
    for (const [key, sess] of this.sessions) {
      // Preserve SessionIndex entry across idle sweeps so next turn restores via `session/load`.
      if (!this.active.has(key) && now - sess.lastActiveAt > ttl) {
        this.invalidate(key)
      }
    }
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.disposed = true
    clearTimeout(this.catalogRetry)
    this.lifetime.abort()
    this.geoRejections.clear()
    const keys = new Set([...this.sessions.keys(), ...this.opening.keys(), ...this.clients.keys()])
    if (keys.size) {
      const busy = [...keys].filter(key => this.active.has(key) || this.opening.has(key)).length
      this.deps.log?.(`Octopus unloading/reloading: terminating ${keys.size} ACP session(s) (${busy} with an in-flight turn)`)
    }
    const reason = new Error('DSH Octopus 已重载或卸载，当前 AGY 会话已终止，请重新发起请求。')
    this.disposeWarmAuxiliary(undefined, reason)
    for (const key of keys) this.invalidate(key, reason)
    this.accountProvider.dispose?.()
    this.removeAllListeners()
    this.usageStore.dispose()
  }

  private captureCatalogFromSession(
    res: Pick<SessionNewResult, 'configOptions' | 'models' | '_meta'>,
    { accountId, session, fromProbe, image, initResult, deferPublish }: {
      accountId: string; session?: ManagedAcpSession; fromProbe?: 'menu' | 'target'; image?: boolean; initResult?: InitializeResult | undefined
      deferPublish?: boolean | undefined
    },
  ): ModelCatalog {
    const snapshot = modelCatalog(res)
    if (fromProbe && !snapshot.models.length) throw new EmptyCatalogError(Boolean(res.models?.availableModels?.length))
    if (this.disposed || !this.accountStates().some(a => a.enabled && a.id === accountId)) return snapshot
    const account = this.catalogEntry(accountId)
    if (image !== undefined) account.image = image
    if (!snapshot.models.length) return account.catalog
    account.checkedAt = Date.now()
    delete account.failure
    if (session) {
      const local = mergeModelCatalog({ models: session.models, routes: session.modelRoutes }, snapshot)
      session.models = local.models
      session.modelRoutes = local.routes
    }
    const catalog = mergeModelCatalog(account.catalog, snapshot)
    account.catalog = catalog
    if (snapshot.complete) {
      account.complete = true
      account.unsupportedModels?.clear()
      for (const id of account.observedEfforts?.keys() ?? []) {
        if (!catalog.routes.has(id)) account.observedEfforts?.delete(id)
      }
    } else {
      for (const model of snapshot.models) account.unsupportedModels?.delete(model.value)
    }
    if (snapshot.currentModel && snapshot.hasThoughtLevels) {
      const observed = snapshot.models.find(model => model.value === snapshot.currentModel)
      if (observed) (account.observedEfforts ??= new Map()).set(observed.value, new Set(observed.efforts))
    }

    // The public observation has its own merge history. A targeted preparation may
    // return fewer options, and may not establish a previously unprobed account's menu.
    const previous = this.menuObservations.get(accountId)
    if (fromProbe === 'target' ||
      (fromProbe !== 'menu' && !previous && this.enabledAccountCount() !== 1)) return catalog
    const observedAt = Date.now()
    this.menuObservations.set(accountId, {
      catalog: previous ? mergeModelCatalog(previous.catalog, snapshot) : snapshot,
      expiresAt: snapshot.complete ? observedAt + CATALOG_TTL_MS : previous?.expiresAt ?? 0,
      menuRefreshAt: snapshot.complete || fromProbe === 'menu' ? observedAt + CATALOG_MENU_TTL_MS : previous?.menuRefreshAt ?? 0,
      initResult: initResult ?? previous?.initResult,
      tier: res._meta?.antigravity?.tier?.name ?? previous?.tier ?? null,
    })
    if (!deferPublish) this.publishMenu()
    return catalog
  }

  private emitStatus(): void {
    if (this.listenerCount('statusDirty') > 0) this.emit('statusDirty')
    if (this.listenerCount('status') === 0) return
    this.emit('status', this.getStatus())
  }
}
