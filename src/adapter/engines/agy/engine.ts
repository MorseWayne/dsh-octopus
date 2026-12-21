import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { maskProxyUrlForDisplay, validateProxyUrl } from '../../../core/agy-account-validation.ts'
import { resolveConfig } from '../../../core/agy-config.ts'
import {
  DEFAULT_MAX_EAGER_SCHEMA_BYTES,
  DSH_CALL_TOOL_NAME,
  DSH_DISCOVER_TOOLS_NAME,
  estimateToolSchemaBytes,
  firstLineSummary,
  META_GATEWAY_ESTIMATED_BYTES,
  resolveEffectiveMcpToolPolicy,
  resolveToolExposure,
} from '../../../core/agy-mcp-tool-policy.ts'
import {
  isAgyInternalTool,
  isMirrorToolName,
  MIRROR_TOOL_NAME,
  MIRROR_TOOL_NAMES,
  READ_HISTORY_TOOL_NAME,
  PROVIDER_ID,
  WRAPPER_TOOL_NAME,
  type EnvironmentCheckReport,
  type EnvironmentSnapshot,
  type McpBridgeSnapshot,
  type McpToolCatalogEntry,
  type McpToolCatalogSnapshot,
  type ReviewProviderOption,
} from '../../../core/agy-types.ts'
import { scopedToolView } from '../../../core/agy-mcp-step.ts'
import { prepareMcpDeclarations, ReverseMcpBridge } from './mcp/server.ts'
import type { BridgeDisplay } from '../../../core/lazy-tool-policy.ts'
import type { ToolExposureConfig } from '../../../core/routing-policy.ts'
import { bridgeSummary, declarationSignature, planCoordinatorBridge } from './mcp/display.ts'
import { sessionMcpPolicy } from './mcp/session-policy.ts'
import { AcpAdapter, resolveAutoReviewRedirectOptions } from './provider/adapter.ts'
import { createShellReceiptRecovery } from './provider/continuation.ts'
import { defineAgyAcpMirrorTool } from './provider/mirror-tool.ts'
import { createReadHistoryGate } from './provider/read-history-gate.ts'
import { defineReadHistoryTool } from './provider/read-history-tool.ts'
import type { ReadPromptFile, ReadPromptImage } from './provider/prompt-builder.ts'
import { AcpRunStore } from './provider/run-store.ts'
import { oauthRevision } from './runtime/account-credentials.ts'
import { AccountLoginError, AccountLoginManager } from './runtime/account-login.ts'
import { buildAccountEnv, MultiAccountPool } from './runtime/account-pool.ts'
import {
  AccountStore,
  AccountStoreError,
  detectAccountIdentityFromHome,
  inspectAccountAuthStatus,
  MANAGED_ACCOUNT_SSH_SENTINEL,
} from './runtime/account-store.ts'
import { resolveAgyBin } from './runtime/bin.ts'
import { ConfigStore } from './runtime/config-store.ts'
import { CredentialSlotLeaseManager } from './runtime/credential-lease.ts'
import { formatAgyStatusReport, runAgyDoctor } from './runtime/doctor.ts'
import { AgyInstaller } from './runtime/env-setup.ts'
import { hostPermissions, type PermissionHost, type QuestionService, type SessionAgent } from './runtime/host-permissions.ts'
import { createNativeAutoReviewer } from './runtime/native-auto-review.ts'
import { SessionIndex } from './runtime/session-index.ts'
import { AcpSessionPool } from './runtime/session-pool.ts'
import type { AgentConfinement } from '../../sandbox/types.ts'
import { registerDelegation } from './runtime/delegation.ts'
import { UsageStore } from './runtime/usage-store.ts'
import { createAgyVersionChecker } from './runtime/version.ts'
import { ENTERPRISE_WEB_LOGIN_DISABLED, registerAcpRoutes, type WebServerLike } from './transport/sse.ts'

export type { AgyAcpDelegation, ReadOnlyRequest, ReadOnlyReceipt } from './runtime/delegation.ts'

export interface AgyOwnershipConflict {
  detected: true
  owner: string
  reason: string
}

function existingOwner(ctx: Context): AgyOwnershipConflict | undefined {
  const conflict = (reason: string): AgyOwnershipConflict => ({ detected: true, owner: 'existing AGY ACP registration', reason })
  if (ctx.get('llm')?.listProviders?.().some(p => p.id === PROVIDER_ID)) return conflict(PROVIDER_ID)
  if (ctx.get('agyAcpDelegation')) return conflict('agyAcpDelegation')
  // The unscoped command layer contains registrations visible before the first Agent is created.
  const commands = ctx.get('commands') as { find?(scope: undefined, name: string): unknown } | undefined
  if (commands?.find?.(undefined, 'agy-acp')) return conflict('/agy-acp')
  const tools = ctx.get('tools')
  for (const name of [...MIRROR_TOOL_NAMES, READ_HISTORY_TOOL_NAME]) {
    if (tools?.get?.(name)) return conflict(name)
  }
}

interface AgyEngineOptions {
  coordinatorPreferences?: (agent: SessionAgent) => NonNullable<ToolExposureConfig['overrides']>
  onPublished?: (agent: SessionAgent, display: BridgeDisplay) => void
  confinement?: AgentConfinement
  prepareDefaultStorageDir?: (targetStorageDir: string) => void
  isCoordinator?: (agent: SessionAgent) => boolean
  inheritHostConfig?: () => boolean
}

export function createAgyAcpEngine(
  ctx: Context,
  entryConfig: Record<string, unknown> = {},
  stateDir?: string,
  options?: AgyEngineOptions,
) {
  const conflict = existingOwner(ctx)
  if (conflict) {
    ctx.logger.warn(`[dsh-octopus/agy] detected active standalone AGY ACP owner (${conflict.reason}); embedded engine is passive`)
    return { active: false as const, getCoInstallConflict: () => conflict }
  }
  const hasExplicitStorageDir = typeof entryConfig.storageDir === 'string' && entryConfig.storageDir.trim().length > 0
  const storageDir = hasExplicitStorageDir
    ? resolve(entryConfig.storageDir as string) : stateDir === undefined ? undefined : resolve(stateDir, 'agy-acp')
  if (storageDir && /[\u0000-\u001f\u007f-\u009f]/.test(storageDir)) throw new Error('Invalid AGY storage directory')
  if (!hasExplicitStorageDir && storageDir) {
    options?.prepareDefaultStorageDir?.(storageDir)
  }
  return { active: true as const, getCoInstallConflict: () => undefined, ...startEngine(ctx, entryConfig, storageDir, stateDir, options) }
}

export type AgyAcpEngine = ReturnType<typeof createAgyAcpEngine>

interface HostToolSchema {
  name: string
  description?: string | undefined
  parameters?: Record<string, unknown>
}

interface DshToolsServiceLike {
  register(t: unknown): (() => void) | void
  get(name: string, agent: SessionAgent): HostToolSchema | undefined
  getAll(agent?: SessionAgent): readonly HostToolSchema[]
}

interface DshLlmServiceLike {
  registerAdapter(providers: string[], a: unknown): unknown
  listProviders?(): LlmProviderInfo[]
  listModels?(provider: string): Promise<LlmModelInfo[]>
  stream?(options: GenerateOptions<string>): AsyncIterable<StreamChunk>
}

// The manual-login verifier runs in an empty cwd; pin the executable selected by the host.
function enterpriseLoginBin(bin: string | null): string {
  try { if (bin && isAbsolute(bin) && statSync(bin).isFile()) return realpathSync(bin) } catch { /* fail closed */ }
  throw new AccountLoginError('企业登录需要可信的 agy CLI 绝对路径，请检查宿主配置', 409)
}

function pendingLoginEnv(pendingId: string, homeDir: string, proxyUrl?: string): NodeJS.ProcessEnv {
  return buildAccountEnv({ id: `pending-${pendingId}`, homeDir, proxyUrl,
    env: { SSH_CONNECTION: MANAGED_ACCOUNT_SSH_SENTINEL, BROWSER: 'none',
      ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl } : {}) },
  })!
}

function startEngine(ctx: Context, entryConfig: Record<string, unknown>, storageDir?: string, stateDir?: string,
  { isCoordinator, inheritHostConfig, confinement, coordinatorPreferences, onPublished }: AgyEngineOptions = {}) {
  const storeOptions = (file: string) => ({ log, ...(storageDir ? { filePath: join(storageDir, file) } : {}) })
  const baseCfg = resolveConfig(entryConfig)
  const log = (msg: string): void => {
    ctx.logger.info(`[dsh-octopus/agy] ${msg}`)
  }
  const configStore = new ConfigStore(storeOptions('config.json'))
  const loaded = configStore.load()
  let cfg = resolveConfig({ ...baseCfg, ...loaded.patch })

  const llm = ctx.get('llm') as DshLlmServiceLike | undefined
  const nativeAutoReviewer =
    typeof llm?.stream === 'function'
      ? createNativeAutoReviewer({
          stream: (options) => llm.stream!(options),
          getFallbackRoute: () => ({
            provider: PROVIDER_ID,
            model: cfg.autoReviewModel.trim() || cfg.defaultModel.trim(),
          }),
          log,
        })
      : undefined

  let questions: QuestionService | undefined
  ctx.inject(['userQuestions'], sub => {
    questions = sub.get('userQuestions') as QuestionService | undefined
    return () => { questions = undefined }
  })
  function service<K extends keyof PermissionHost>(key: K): NonNullable<PermissionHost[K]> {
    const value = ctx.get(key)
    if (!value) throw new Error(`AGY requires host service ${key} for this operation`)
    return value as NonNullable<PermissionHost[K]>
  }
  const permissions = hostPermissions(
    {
      get agents() { return service('agents') },
      get workingDirectory() { return service('workingDirectory') },
      get sandboxPolicy() { return service('sandboxPolicy') },
      get permissionPresets() { return service('permissionPresets') },
      get approval() { return service('approval') },
      get sandbox() { return service('sandbox') },
    },
    () => questions,
    nativeAutoReviewer,
    isCoordinator,
  )
  let toolRevision = 0
  let bridgeTools: DshToolsServiceLike | undefined
  const bridges = new Map<string, ReverseMcpBridge>()
  const publications = new Map<string, { owner: SessionAgent; signature: string; display: BridgeDisplay }>()
  let archivedBridgeCalls = 0
  let archivedBridgeFailures = 0
  let lastBridgeToolName: string | null = null
  let lastBridgeCallAt: number | null = null
  let lastBridgeError: string | null = null

  function releaseBridge(key: string) {
    const bridge = bridges.get(key)
    bridges.delete(key)
    publications.delete(key)
    if (bridge) {
      const stats = bridge.getStats()
      archivedBridgeCalls += stats.totalCalls
      archivedBridgeFailures += stats.failedCalls
      if (stats.lastCallAt && (!lastBridgeCallAt || stats.lastCallAt >= lastBridgeCallAt)) {
        lastBridgeCallAt = stats.lastCallAt
        lastBridgeToolName = stats.lastToolName
        lastBridgeError = stats.lastError
      }
      void bridge.dispose().catch(err => log(String(err)))
    }
  }

  function collectMcpBridgeSnapshot(): McpBridgeSnapshot {
    let inFlightCalls = 0
    let totalCalls = archivedBridgeCalls
    let failedCalls = archivedBridgeFailures
    let latestTool = lastBridgeToolName
    let latestAt = lastBridgeCallAt
    let latestErr = lastBridgeError
    let sawHttp = false
    let sawStdio = false
    for (const b of bridges.values()) {
      const st = b.getStats()
      inFlightCalls += st.inFlightCalls
      totalCalls += st.totalCalls
      failedCalls += st.failedCalls
      if (st.transport === 'http') sawHttp = true
      else sawStdio = true
      if (st.lastCallAt && (!latestAt || st.lastCallAt >= latestAt)) {
        latestAt = st.lastCallAt
        latestTool = st.lastToolName
        latestErr = st.lastError
      }
    }
    const transport: McpBridgeSnapshot['transport'] =
      sawHttp && sawStdio ? 'mixed' : sawHttp ? 'http' : sawStdio ? 'stdio' : undefined
    return {
      enabled: cfg.mcpBridge,
      activeBridges: bridges.size,
      inFlightCalls,
      totalCalls,
      failedCalls,
      ...(transport ? { transport } : {}),
      lastToolName: latestTool,
      lastCallAt: latestAt,
      lastError: latestErr,
    }
  }

  let cachedMcpToolCatalog: McpToolCatalogSnapshot | null = null
  let effectivePolicy = resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools)
  const getMcpPolicy = (key: string) => sessionMcpPolicy(effectivePolicy, permissions.readPolicy(key).coordinator)

  function invalidateMcpToolCatalog(): void {
    cachedMcpToolCatalog = null
  }

  function collectMcpToolCatalog(): McpToolCatalogSnapshot {
    if (
      cachedMcpToolCatalog &&
      (cachedMcpToolCatalog.source === 'live' || bridges.size === 0)
    ) {
      return cachedMcpToolCatalog
    }

    const rawSchemas: Array<{ name: string; description?: string | undefined; parameters?: Record<string, unknown> }> = []
    if (bridgeTools?.getAll) {
      try {
        rawSchemas.push(...bridgeTools.getAll())
      } catch {
        // The settings catalog is global. Never cache a coordinator's restricted step as the default.
        for (const key of bridges.keys()) {
          try {
            if (getMcpPolicy(key).coordinatorTool) continue
            rawSchemas.push(...bridgeTools.getAll(permissions.agent(key)))
            break
          } catch {
            // try next session
          }
        }
      }
    }

    const entries: McpToolCatalogEntry[] = []
    let eagerCount = 0
    let lazyCount = 0
    let offCount = 0
    let estimatedEagerBytes = 0

    for (const t of rawSchemas) {
      if (
        !t?.name ||
        isMirrorToolName(t.name) ||
        t.name === WRAPPER_TOOL_NAME ||
        t.name === DSH_DISCOVER_TOOLS_NAME ||
        t.name === DSH_CALL_TOOL_NAME
      ) {
        continue
      }
      const { mode, group, replacedNative, overridden } = resolveToolExposure(t.name, effectivePolicy)
      const bytes = estimateToolSchemaBytes({ name: t.name, description: t.description, inputSchema: t.parameters })
      if (mode === 'eager') {
        eagerCount++
        estimatedEagerBytes += bytes
      } else if (mode === 'lazy') {
        lazyCount++
      } else {
        offCount++
      }
      entries.push({
        name: t.name,
        groupId: group.id,
        kind: group.kind,
        description: firstLineSummary(t.description, 100),
        estimatedBytes: bytes,
        effectiveMode: mode,
        replacedNative,
        overridden,
      })
    }

    if (lazyCount > 0) {
      estimatedEagerBytes += META_GATEWAY_ESTIMATED_BYTES
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const snapshot: McpToolCatalogSnapshot = {
      tools: entries,
      eagerCount,
      lazyCount,
      offCount,
      estimatedEagerBytes,
      budgetBytes: DEFAULT_MAX_EAGER_SCHEMA_BYTES,
      willCompact: estimatedEagerBytes > DEFAULT_MAX_EAGER_SCHEMA_BYTES,
      source: entries.length > 0 ? 'live' : 'empty',
    }
    cachedMcpToolCatalog = snapshot
    return snapshot
  }

  const slotManager = cfg.credentialSlotDir
    ? new CredentialSlotLeaseManager({ slotDir: cfg.credentialSlotDir })
    : undefined
  const accountStore = new AccountStore(storeOptions('accounts.json'))
  const hostAccountIds = new Set(baseCfg.accounts.map(a => a.id))
  accountStore.load(hostAccountIds)
  const initialProfiles = accountStore.buildEffectiveProfiles(baseCfg.accounts)
  let enabledAccountIds = initialProfiles.filter(p => p.enabled !== false).map(p => p.id)
  let lastEnvCheck: EnvironmentCheckReport | null = null
  const multiAccountPool = new MultiAccountPool({
    accounts: initialProfiles,
    preferredAccountId: accountStore.getPreferredAccountId(),
    modelRouting: cfg.modelAccountRouting,
    slotManager,
    inspectAuthStatus: inspectAccountAuthStatus,
    onAuthObserved: (id, state) => {
      if (accountStore.setAuthVerification(id, state === 'verified' ? 'verified' : 'unverified')) {
        syncManagedAccounts()
      }
    },
    log,
  })
  const syncManagedAccounts = ({ prewarmIfFirst = false } = {}): void => {
    const profiles = accountStore.buildEffectiveProfiles(baseCfg.accounts)
    const previous = enabledAccountIds
    enabledAccountIds = profiles.filter(p => p.enabled !== false).map(p => p.id)
    multiAccountPool.syncProfiles(profiles)
    multiAccountPool.setPreferredAccount(accountStore.getPreferredAccountId())
    if (previous.length && !enabledAccountIds.length) {
      pool.invalidateCatalog()
      pool.notifyStatusChange()
    } else if (prewarmIfFirst && cfg.enabled && enabledAccountIds.some(id => !previous.includes(id))) {
      void pool.refreshModels().catch(() => {})
    }
  }

  const versions = createAgyVersionChecker({
    resolveBin: () => resolveAgyBin(cfg.agyBin),
    workspaceRoot: () => cfg.workspaceRoot,
    prepareArgv: permissions.prepareArgv,
  })

  const installer = new AgyInstaller({
    resolveBin: () => resolveAgyBin(cfg.agyBin),
    onInstalled: async () => {
      versions.invalidate()
      pool.invalidateCatalog()
      pool.notifyStatusChange()
      void pool.refreshModels().catch(() => {})
    },
    log,
  })

  const loginManager = new AccountLoginManager({
    onLoginSuccess: async (accountId) => {
      pool.clearAccountCooldown(accountId)
      if (multiAccountPool.getProfile(accountId)?.authMethod !== 'oauth-business') {
        pool.evictSessionsForAccount(accountId)
        void pool.refreshModels().catch(() => {})
      }
      pool.notifyStatusChange()
    },
    log,
  })

  const collectEnvironmentSnapshot = (): EnvironmentSnapshot => {
    const binPath = resolveAgyBin(cfg.agyBin)
    const task = installer.getSnapshot()
    return {
      platform: process.platform,
      agyFound: Boolean(binPath),
      agyBinPath: binPath,
      agyVersion: lastEnvCheck?.cliVersion ?? null,
      ...(lastEnvCheck ? { supportsFileCredentials: lastEnvCheck.supportsFileCredentials } : {}),
      manualInstallCommand: installer.manualInstallCommand,
      ...(task.state !== 'idle' || task.logs.length > 0 ? { installTask: task } : {}),
      ...(lastEnvCheck ? { lastCheck: lastEnvCheck } : {}),
    }
  }

  const listReviewProviders = (): ReviewProviderOption[] => {
    const raw = llm?.listProviders?.() ?? []
    const seen = new Set<string>()
    const out: ReviewProviderOption[] = []
    for (const p of raw) {
      if (!p || typeof p.id !== 'string' || !p.id.trim() || seen.has(p.id)) continue
      seen.add(p.id)
      out.push({ id: p.id, name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id })
    }
    return out
  }

  const runs = new AcpRunStore()
  const shellRecovery = createShellReceiptRecovery()
  const sessionIndex = new SessionIndex(storeOptions('sessions.json'))
  sessionIndex.load()
  const usageStore = new UsageStore(storeOptions('usage.json'))
  usageStore.load()
  const pool: AcpSessionPool = new AcpSessionPool({
    stateDir, agyStorageDir: storageDir, usageStore, inheritHostConfig, confinement,
    getConfig: () => cfg,
    resolveBin: () => resolveAgyBin(cfg.agyBin),
    accountProvider: multiAccountPool,
    sessionIndex,
    ...permissions,
    onPermission(req, key, signal, policy, opts) {
      const active = policy.coordinator && opts?.hasReverseMcpBridge && cfg.mcpBridge && bridges.get(key)?.isRunning
        ? runs.getActiveForOwner(key) : undefined
      if (active?.delegatesMcp && pool.activeSignal(key)) {
        const coordinatorTools = new Set(active.listMcpTools?.().map(tool => tool.name))
        return permissions.onPermission(req, key, signal, policy, { ...opts, coordinatorTools })
      }
      return permissions.onPermission(req, key, signal, policy, opts)
    },
    isMcpBridgeActive: () => bridges.size > 0,
    getMcpBridgeSnapshot: collectMcpBridgeSnapshot,
    getMcpToolCatalog: collectMcpToolCatalog,
    getEnvironmentSnapshot: collectEnvironmentSnapshot,
    getActiveLoginSnapshot: () => loginManager.getPublicSnapshot(),
    onAccountVerification: (id, status) => {
      if (accountStore.setAuthVerification(id, status)) syncManagedAccounts()
    },
    listReviewProviders,
    hasPersistedConfig: () => configStore.hasPersistedOverrides,
    onConfigPatch: patch => {
      const persisted = configStore.savePatch(patch)
      const prevBin = cfg.agyBin
      const prevRoot = cfg.workspaceRoot
      const prevGeo = cfg.geoFenceMode
      cfg = resolveConfig({ ...baseCfg, ...persisted })
      if (prevGeo !== cfg.geoFenceMode) pool.onGeoPolicyChanged()
      effectivePolicy = resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools)
      invalidateMcpToolCatalog()
      multiAccountPool.setModelRouting(cfg.modelAccountRouting)
      if (!cfg.mcpBridge) for (const key of bridges.keys()) releaseBridge(key)
      if (
        cfg.agyBin !== prevBin ||
        cfg.workspaceRoot !== prevRoot ||
        (cfg.geoFenceMode !== prevGeo && (cfg.geoFenceMode === 'off' || cfg.geoFenceMode === 'warn') && pool.getStatus().models.length === 0)
      ) {
        pool.invalidateCatalog()
        void pool.refreshModels().catch(() => {})
      }
    },
    onConfigReset: () => {
      configStore.reset()
      const prevBin = cfg.agyBin
      const prevRoot = cfg.workspaceRoot
      const prevGeo = cfg.geoFenceMode
      cfg = { ...baseCfg }
      if (prevGeo !== cfg.geoFenceMode) pool.onGeoPolicyChanged()
      effectivePolicy = resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools)
      invalidateMcpToolCatalog()
      multiAccountPool.setModelRouting(cfg.modelAccountRouting)
      if (!cfg.mcpBridge) for (const key of bridges.keys()) releaseBridge(key)
      if (
        cfg.agyBin !== prevBin ||
        cfg.workspaceRoot !== prevRoot ||
        (cfg.geoFenceMode !== prevGeo && pool.getStatus().models.length === 0)
      ) {
        pool.invalidateCatalog()
        void pool.refreshModels().catch(() => {})
      }
    },
    onSessionClosed: releaseBridge,
    async getMcpServers(key, opts) {
      const tools = bridgeTools
      if (!cfg.mcpBridge || !tools?.getAll) return []
      const owner = permissions.agent(key)
      const coordinator = getMcpPolicy(key).coordinatorTool
      const authority = (): AbortSignal => {
        const signal = pool.activeSignal(key)
        if (!signal || !cfg.mcpBridge || bridges.get(key) !== bridge || bridgeTools !== tools) throw new Error('Inactive ACP tool bridge')
        return signal
      }
      const sessionTools = () => {
        if (!cfg.mcpBridge || bridges.get(key) !== bridge || bridgeTools !== tools || permissions.agent(key) !== owner) return []
        if (getMcpPolicy(key).coordinatorTool !== coordinator) return []
        const active = runs.getActiveForOwner(key)
        if (active) return pool.activeSignal(key) ? active.listMcpTools?.() ?? [] : []
        return opts?.listMcpTools?.() ?? []
      }
      // Keep the rendering choice fixed for this connection. Authority and tool
      // identities still come from the live, active DSH step on every call.
      const pinned = coordinator ? opts?.bridgePlan?.policy : undefined
      const bridge = new ReverseMcpBridge({
        toolPolicy: () => pinned ?? getMcpPolicy(key),
        onPublished: declarations => {
          if (!pinned || bridges.get(key) !== bridge || permissions.agent(key) !== owner ||
              !declarations.eager.some(t => t.name === 'local_agent_delegate')) return
          const signature = declarationSignature(declarations)
          const display = { ...bridgeSummary(declarations, pinned), time: Date.now() }
          const previous = publications.get(key)
          publications.set(key, { owner, signature, display })
          if (previous?.signature !== signature) onPublished?.(owner, display)
        },
        listTools: () => sessionTools().map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })),
        callTool: async (name, args, signal) => {
          const turn = authority()
          const activeRec = runs.getActiveForOwner(key)
          if (!activeRec) {
            throw new Error('No active ACP turn for delegated MCP call')
          }
          if (!activeRec.delegatesMcp) {
            return {
              content: [{ type: 'text', text: `Error: Tool "${name}" is not available in this DSH step` }],
              isError: true,
            }
          }
          const schema = sessionTools().find(tool => tool.name === name)
          if (!schema) throw new Error('Tool not available in this DSH step')
          // agy may add its display-only summary even for strict tools which do not declare it.
          if (Object.hasOwn(args, 'toolSummary') && !Object.hasOwn(schema.parameters?.properties ?? {}, 'toolSummary')) {
            const { toolSummary: _, ...actualArgs } = args
            args = actualArgs
          }
          const combinedSignal = AbortSignal.any([signal, turn])
          const resumeTimer = pool.pauseTurnTimer(key)
          try {
            return await activeRec.enqueueMcpCall(name, args, combinedSignal)
          } finally {
            resumeTimer()
          }
        },
        callTimeoutMs: () => Math.min(Math.max(cfg.requestTimeoutMs, 120_000), 600_000),
        onActivity: () => pool.notifyStatusChange(),
        log,
      })
      bridges.set(key, bridge)
      await bridge.start()
      if (!cfg.mcpBridge || bridges.get(key) !== bridge) { await bridge.dispose(); return [] }
      const spec = bridge.getPreferredMcpServerSpec(Boolean(opts?.preferHttp))
      return spec ? [spec] : []
    },
    log,
  })

  const delegation = cfg.enabled ? registerDelegation(ctx, pool) : undefined

  const requireLoginProfile = (id: string) => {
    const profile = multiAccountPool.getProfile(id)
    if (!profile) throw new AccountLoginError('未找到该账号', 404)
    if (profile.enabled === false) throw new AccountLoginError('账号已停用', 409)
    return profile
  }

  const verifyManualEnterpriseLogin = async (id: string) => {
    const pendingId = `manual-${id}`, proxyUrl = multiAccountPool.getProfile(id)?.proxyUrl
    const bin = enterpriseLoginBin(resolveAgyBin(cfg.agyBin))
    const { account, catalog } = await accountStore.verifyAndCommitPendingEnterprise({
      pendingId, targetAccountId: id, reservedHostIds: hostAccountIds, proxyUrl,
    }, AbortSignal.timeout(30_000), async (home, signal) => {
      const work = accountStore.createLoginWorkspace()
      try { return await pool.verifyPendingEnterprise(bin, work.cwd, pendingLoginEnv(pendingId, home, proxyUrl), signal) }
      finally { work.cleanup() }
    }).catch(err => {
      if (err instanceof AccountStoreError) throw err
      throw new AccountLoginError('企业登录核验失败，账号未保存。请检查隔离终端登录状态、agy 版本和网络后重试', 502)
    })
    syncManagedAccounts()
    pool.publishVerifiedEnterprise(account.id, catalog)
  }

  const boundaryEvents = new Set(['sandbox/mode', 'approval/policy', 'permission/preset'])
  ctx.on('session/event' as never, ((session: { id: string }, event: { type: string; data?: { turn?: number } }) => {
    if (event.type === 'agent-preset/selected') {
      invalidateMcpToolCatalog()
      pool.policyChanged(session.id)
      runs.closeOwnerTurn(session.id)
    } else if (event.type === 'workspace-root/change') {
      pool.workspaceChanged(session.id)
      runs.closeOwnerTurn(session.id)
    } else if (boundaryEvents.has(event.type)) pool.policyChanged(session.id)
    else if (event.type === 'turn/start' && typeof event.data?.turn === 'number') runs.beginHostTurn(session.id, event.data.turn)
    else if (event.type === 'turn/end' && typeof event.data?.turn === 'number') runs.endHostTurn(session.id, event.data.turn)
  }) as never, { global: true })
  ctx.on('session/disposed' as never, ((session: { id: string }) => {
    runs.closeOwnerTurn(session.id)
    pool.evictSession(session.id)
  }) as never, { global: true })
  multiAccountPool.on('change', () => {
    pool.notifyStatusChange()
  })
  installer.on('change', () => {
    pool.notifyStatusChange()
  })
  loginManager.on('change', () => {
    pool.notifyStatusChange()
  })

  let readFileStream: ReadPromptFile | undefined
  let readImage: ReadPromptImage | undefined
  ctx.inject(['attachments'], sub => {
    const svc = sub.get('attachments') as { readImage?: ReadPromptImage | undefined; readFileStream?: ReadPromptFile | undefined } | undefined
    readImage = svc?.readImage?.bind(svc)
    readFileStream = svc?.readFileStream?.bind(svc)
    return () => { readImage = undefined; readFileStream = undefined }
  })
  const adapter = new AcpAdapter({
    getMcpPolicy,
    planCoordinator: (key, tools) => planCoordinatorBridge(tools, coordinatorPreferences?.(permissions.agent(key))),
    onCatalogAccepted(key, signature, names, text) {
      // A lazy-only change uses the normal system prompt update. Never infer
      // delivery of the direct schemas from a successful prompt.
      const current = publications.get(key)
      if (!current || current.signature !== signature ||
        JSON.stringify(current.display.deferred) === JSON.stringify(names)) return
      current.display = { ...current.display, deferred: names, catalogBytes: Buffer.byteLength(text), time: Date.now() }
      try { onPublished?.(current.owner, current.display) } catch { /* Observational only. */ }
    },
    recoverShellReceipt: shellRecovery.claim,
    prepareMcpDeclarations,
    hasMcpBridge: key => Boolean(cfg.mcpBridge && bridges.get(key)?.isRunning),
    scopeMcpTools(key, declared, codeMode) {
      const tools = bridgeTools
      const owner = permissions.agent(key)
      const revision = toolRevision
      // Do not let a replacement with the same name inherit this step's approval.
      const captured = !codeMode && tools && getMcpPolicy(key).coordinatorTool
        ? new Map(declared.map(({ name }) => [name, tools.get(name, owner)])) : undefined
      return scopedToolView(declared, codeMode, name => {
        if (!tools || bridgeTools !== tools || permissions.agent(key) !== owner) return false
        // The PTC root exposes only run_code. Its SDK snapshot expires when registrations change.
        if (codeMode && revision !== toolRevision) return false
        const live = tools.get(name, owner)
        return !!live && (!captured || captured.get(name) === live)
      })
    },
    get readImage() { return readImage },
    get readFileStream() { return readFileStream },
    getConfig: () => cfg,
    pool,
    runs,
    log,
  })

  // Plugin status SSE and the host model menu are separate subscriptions.
  // Publish only changed/recovered catalogs, after the cache is ready for re-entry.
  const notifyHostModels = (): void => {
    ctx.emit('llm/models-updated', PROVIDER_ID)
  }
  pool.on('models-updated', notifyHostModels)

  // 1. Register LLM provider route & optional cross-provider auto-review redirect
  if (cfg.enabled) {
    if (llm) {
      llm.registerAdapter([PROVIDER_ID], adapter)
      log(`registered provider route: ${PROVIDER_ID}`)
      if (typeof llm.stream === 'function') {
        ctx.on(
          'llm/stream' as never,
          ((options: GenerateOptions<string>, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> => {
            const redirected = resolveAutoReviewRedirectOptions(options, cfg)
            if (redirected) {
              return llm.stream!(redirected)
            }
            const isAgyTarget =
              options.provider === PROVIDER_ID ||
              (typeof options.model === 'string' && options.model.startsWith(`${PROVIDER_ID}/`))
            if (
              !isAgyTarget &&
              Array.isArray(options.tools) &&
              options.tools.some((t) => isAgyInternalTool(t.name))
            ) {
              return llm.stream!({
                ...options,
                tools: options.tools.filter((t) => !isAgyInternalTool(t.name)),
              })
            }
            return next()
          }) as never,
          { global: true },
        )
      }
      // A menu may already hold a catalog from before this plugin was reloaded.
      // Prime the actual read-only ACP catalog (no prompt, MCP or fabricated model IDs).
      if (enabledAccountIds.length) void pool.refreshModels().catch(() => { /* pool owns status and retry */ })
      else notifyHostModels()
    }
  }

  // 2. Register synthetic mirror tool, pre-execute bypass, and optional session-scoped reverse MCP bridge
  ctx.inject(['tools'], (sub) => {
    const tools = sub.get('tools') as DshToolsServiceLike | undefined
    if (!tools) return
    const mirror = defineAgyAcpMirrorTool(runs)
    const reader = defineReadHistoryTool()
    const disposeTool = cfg.enabled ? tools.register(mirror) : undefined
    const disposeReader = cfg.enabled ? tools.register(reader) : undefined
    const historyGate = createReadHistoryGate({
      mirror, reader,
      bridge(agent, model) {
        const key = agent.session.id
        const bridge = bridges.get(key)
        return cfg.enabled && cfg.mcpBridge && bridgeTools === tools && bridge?.offersReadHistory &&
          pool.hasReadHistoryBinding(key, model) && permissions.agent(key) === agent ? bridge : undefined
      },
      toolsStillVisible: agent => tools.get(MIRROR_TOOL_NAME, agent) === mirror && tools.get(READ_HISTORY_TOOL_NAME, agent) === reader,
      warn: () => log('Skipped read history excerpts: session history or retrieval capability could not be verified.'),
    })
    const stopAssembly = sub.on('system-prompt/assemble' as never,
      ((_presentation: unknown, context: Parameters<typeof historyGate.observe>[0], next: () => Promise<unknown>) => {
        historyGate.observe(context)
        return next()
      }) as never, { global: true })
    const stopPrune = sub.on('agent/pre-step' as never,
      (async (step: Parameters<typeof historyGate.before>[0] & Parameters<typeof shellRecovery.observe>[0], next: () => Promise<unknown>) => {
        if (step.modelSelection?.provider === PROVIDER_ID) shellRecovery.observe(step)
        await historyGate.before(step)
        return next()
      }) as never, { global: true, prepend: true })
    const unlisten = sub.on(
      'tools/pre-execute' as never,
      (async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
        if (cfg.enabled && exec.name === MIRROR_TOOL_NAME && exec.definition === mirror) return { kind: 'allow' }
        return next()
      }) as never,
      { prepend: true, global: true },
    )

    bridgeTools = tools
    invalidateMcpToolCatalog()
    const unlistenChange = sub.on(
      'tools/change' as never,
      (() => {
        toolRevision++
        invalidateMcpToolCatalog()
        pool.notifyStatusChange()
      }) as never,
      { global: true },
    )
    pool.notifyStatusChange()
    return () => {
      bridgeTools = undefined
      invalidateMcpToolCatalog()
      for (const key of bridges.keys()) releaseBridge(key)
      if (typeof unlistenChange === 'function') unlistenChange()
      if (typeof stopAssembly === 'function') stopAssembly()
      if (typeof stopPrune === 'function') stopPrune()
      if (typeof unlisten === 'function') unlisten()
      if (typeof disposeReader === 'function') disposeReader()
      if (typeof disposeTool === 'function') disposeTool()
    }
  })

  // 3. Register /agy-acp status & doctor command
  ctx.inject(['commands'], sub => {
    const commands = sub.get('commands') as { register(def: unknown): unknown } | undefined
    commands?.register({
      name: 'agy-acp',
      description: '查看 Octopus 内置 AGY 状态概览，或输入 `/agy-acp doctor` 执行环境与出口自检',
      input: { hint: '[status | doctor]' },
      async handler(invocation?: { rawInput?: string; signal?: AbortSignal | undefined }) {
        const arg = (invocation?.rawInput ?? '').trim().toLowerCase()
        if (!arg || arg === 'status') {
          return {
            kind: 'success' as const,
            text: formatAgyStatusReport(pool.getStatus()),
          }
        }
        if (arg === 'doctor') {
          const outcome = await runAgyDoctor(
            {
              pool,
              resolveBin: () => resolveAgyBin(cfg.agyBin),
              prepareArgv: permissions.prepareArgv,
              configFilePath: configStore.filePath,
              sessionsFilePath: sessionIndex.filePath,
            },
            invocation?.signal,
          )
          lastEnvCheck = outcome.report
          pool.notifyStatusChange()
          return {
            kind: 'success' as const,
            text: outcome.text,
          }
        }
        return {
          kind: 'error' as const,
          text: `未知子命令 "${arg.slice(0, 32)}"。用法：/agy-acp [status | doctor]`,
        }
      },
    })

  })

  // 4. Register HTTP + SSE endpoints for browser client with DSH owner admission
  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.get('webServer') as WebServerLike | undefined
    if (!webServer?.register) return
    return registerAcpRoutes(webServer, pool, {
      listReviewModels: async (provider: string) => {
        const providers = listReviewProviders()
        if (!providers.some(p => p.id === provider)) return null
        if (provider === PROVIDER_ID) {
          return pool.getStatus().models.map(m => ({ id: m.value, name: m.name }))
        }
        if (typeof llm?.listModels !== 'function') return []
        const list = await llm.listModels(provider)
        return list.map(m => ({ id: m.id, name: m.name || m.id }))
      },
      runEnvCheck: async () => {
        const outcome = await runAgyDoctor({
          pool,
          resolveBin: () => resolveAgyBin(cfg.agyBin),
          prepareArgv: permissions.prepareArgv,
          configFilePath: configStore.filePath,
          sessionsFilePath: sessionIndex.filePath,
        })
        lastEnvCheck = outcome.report
        pool.notifyStatusChange()
        return outcome.report
      },
      checkVersions: versions.check,
      startAgyInstall: (input) => installer.start(input),
      addAccount: async (body) => {
        const created = accountStore.addAccount(body, hostAccountIds)
        syncManagedAccounts({ prewarmIfFirst: true })
        return created
      },
      selectAccount: accountId => {
        const validIds = new Set([...hostAccountIds, ...accountStore.listManaged().map(a => a.id)])
        accountStore.setPreferredAccount(accountId, validIds)
        pool.switchActiveAccount(accountId)
        if (cfg.enabled) void pool.refreshModels().catch(() => {})
      },
      updateAccount: async (body) => {
        const targetId = typeof body.accountId === 'string' ? body.accountId.trim().toLowerCase() : ''
        if (hostAccountIds.has(targetId)) throw new AccountStoreError('请在宿主配置中修改此账号', 409)
        const updated = accountStore.updateAccount(body)
        if (body.enabled === false && loginManager.getActiveSnapshot()?.accountId === targetId) loginManager.cancelLogin()
        if (targetId && (body.enabled === false || Object.hasOwn(body, 'proxyUrl'))) {
          pool.evictSessionsForAccount(
            targetId,
            new Error('该账号配置已变更或被停用，当前会话已关闭，下一轮将自动重新调度。'),
          )
        }
        syncManagedAccounts({ prewarmIfFirst: true })
        return updated
      },
      removeAccount: async (accountId, opts) => {
        const cleanId = accountId.trim().toLowerCase()
        if (hostAccountIds.has(cleanId)) throw new AccountStoreError('请在宿主配置中移除此账号', 409)
        // Reject unknown IDs before touching a live login, session index, or catalog.
        accountStore.removeAccount(cleanId, opts)
        if (loginManager.getActiveSnapshot()?.accountId === cleanId) loginManager.cancelLogin()
        syncManagedAccounts()
        pool.evictSessionsForAccount(cleanId, new Error('该账号已被移除，当前会话已关闭。'))
      },
      getPrivateLogin: id => loginManager.getPrivateSnapshot(id),
      getActiveLogin: () => loginManager.getActivePersonalSnapshot(),
      prepareManualLogin: input => {
        if (input.authMethod === 'oauth-personal') throw new AccountLoginError('终端登录仅用于企业账号')
        if (input.accountId) requireLoginProfile(input.accountId)
        const result = accountStore.prepareManualEnterpriseLogin({...input, reservedHostIds:hostAccountIds, bin:resolveAgyBin(cfg.agyBin) ?? 'agy'})
        syncManagedAccounts(); return result
      },
      refreshAuth: async (id, source) => {
        const profile = requireLoginProfile(id)
        if (profile.source !== 'managed') {
          await pool.verifyAccountAuthAndRefreshCatalog(id)
          pool.notifyStatusChange()
          return
        }
        if (source !== 'current' && accountStore.hasManualPendingLogin(id)) {
          await verifyManualEnterpriseLogin(id)
          pool.notifyStatusChange()
          return
        }
        const rec = accountStore.syncManagedAccountAuthFromDisk(id, false)
        syncManagedAccounts()
        if (rec.authStatus === 'logged_in') await pool.verifyAccountAuthAndRefreshCatalog(id)
        else pool.evictSessionsForAccount(id)
        pool.notifyStatusChange()
      },
      startAccountLogin: async ({ accountId, proxyUrl, label }) => {
        // Older clients may omit the method or request personal OAuth for a business target.
        const profile = accountId ? requireLoginProfile(accountId) : undefined
        if (profile?.authMethod === 'oauth-business') throw new AccountLoginError(ENTERPRISE_WEB_LOGIN_DISABLED, 409)
        if (profile?.source === 'host' && !profile.homeDir) {
          throw new AccountLoginError('此宿主账号未配置独立 HOME，请通过宿主终端管理登录', 409)
        }
        const bin = resolveAgyBin(cfg.agyBin)
        if (!bin) {
          throw new AccountLoginError('未检测到 agy 可执行文件，请先在上方点击「一键安装 agy」', 409)
        }
        const cwd = cfg.workspaceRoot || process.cwd()

        if (!profile || profile.source === 'managed') {
          const proxyChecked = validateProxyUrl(proxyUrl ?? profile?.proxyUrl)
          if (!proxyChecked.ok) {
            throw new AccountLoginError(proxyChecked.error, 400)
          }
          const cleanProxy = proxyChecked.value || undefined
          const pendingId = randomUUID().slice(0, 12)
          const assertTargetUnchanged = accountId ? accountStore.guardManagedLogin(accountId) : undefined
          const pendingHome = accountStore.preparePendingAccountHome(pendingId)
          const pendingLogin = new AbortController()
          const env = pendingLoginEnv(pendingId, pendingHome, cleanProxy)
          return await loginManager.startLogin({
            accountId: accountId ?? `pending-${pendingId}`,
            accountLabel: label ?? profile?.label ?? '新 Google 账号',
            isNewAccount: !accountId,
            authMethod: 'oauth-personal',
            proxyDisplay: maskProxyUrlForDisplay(cleanProxy),
            bin, env, cwd,
            onBeforeSuccess: async ({ outputLog }) => {
              const revision = oauthRevision(pendingHome)
              const identity = await detectAccountIdentityFromHome(pendingHome, { env, outputText: outputLog })
              pendingLogin.signal.throwIfAborted()
              assertTargetUnchanged?.()
              if (revision !== oauthRevision(pendingHome)) throw new AccountStoreError('登录凭据已更改，请重试', 409)
              const created = accountStore.commitPendingAccount({ pendingId, targetAccountId: accountId,
                authMethod: 'oauth-personal', label, ...identity, proxyUrl: cleanProxy, reservedHostIds: hostAccountIds })
              syncManagedAccounts()
              if (!accountId) pool.switchActiveAccount(created.id)
              return { accountId: created.id, accountLabel: created.label }
            },
            onCleanup: () => {
              pendingLogin.abort()
              accountStore.cleanupPendingAccountHome(pendingId)
            },
          })
        }

        const env = multiAccountPool.getAccountEnv(profile.id)
        return await loginManager.startLogin({
          accountId: profile.id,
          accountLabel: profile.label ?? profile.id,
          proxyDisplay: maskProxyUrlForDisplay(profile.proxyUrl),
          bin,
          env,
          cwd,
        })
      },
      submitAccountLoginCode: async (loginId, code, stepVersion) => await loginManager.submitCode(loginId, code, stepVersion),
      cancelAccountLogin: (loginId) => loginManager.cancelLogin(loginId),
    })
  })

  // 5. Cleanup on plugin unload
  ctx.effect(() => () => {
    loginManager.dispose()
    installer.dispose()
    try {
      pool.dispose()
    } finally {
      slotManager?.dispose()
      for (const key of bridges.keys()) releaseBridge(key)
    }
  })
  return { pool, accounts: multiAccountPool, usageStore, accountStore, delegation,
    publication(owner: SessionAgent) {
      const published = publications.get(owner.session.id)
      return published?.owner === owner ? published : undefined
    },
    getConfig: () => cfg, resolveBin: () => resolveAgyBin(cfg.agyBin),
    // File-credential preflight still needs the host sandbox even with injected confinement.
    canConfine: () => Boolean(delegation && ctx.get('sandbox') && ctx.get('sandboxPolicy') &&
      ctx.get('workingDirectory') && (confinement?.canConfine() ?? true)),
  }
}
