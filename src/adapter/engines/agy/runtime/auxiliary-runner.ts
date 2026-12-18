import { createHash, randomUUID } from 'node:crypto'
import {
  AccountVerificationError,
  classifyAccountVerificationError,
  isAccountVerificationError,
} from '../../../../core/agy-account-verification.ts'
import { sortedEfforts } from '../../../../core/agy-effort.ts'
import { isGeoUnsupportedError } from '../../../../core/agy-geo.ts'
import type { AccountFailureOptions, AccountLease, PluginConfig } from '../../../../core/agy-types.ts'
import { AcpClient, AcpTimeoutError } from '../../../acp/client.ts'
import { diagnosticAuxiliaryPurpose, logDiagnostic, PromptDiagnostics } from '../../../acp/prompt-diagnostics.ts'
import type {
  AcpConfigOption,
  AcpUsage,
  InitializeResult,
  RequestPermissionParams,
  RequestPermissionResult,
  SessionNewResult,
  SessionPromptResult,
} from '../../../acp/protocol.ts'
import { createTurnOutcomeWatcher, evaluateInlineWarningFallback } from '../acp/turn-outcome.ts'
import { isQuotaOrRateLimitError, isTosViolationError } from './account-pool.ts'
import { EgressBlockedError } from './egress-guard.ts'
import { selectOption, values } from './model-catalog.ts'
import { cancelled, SessionPolicyChangedError, type FilePolicy, type SessionPolicy } from './permission-manager.ts'
import { findCurrentOption, UnsupportedModelError, type AuxiliaryPromptParams } from './session-pool-helpers.ts'

export interface AuxiliaryRunnerHost {
  readonly disposed: boolean
  readonly lifetimeSignal: AbortSignal
  getConfig(): PluginConfig
  log?(msg: string): void
  policy(key: string): SessionPolicy
  assertModelAccountAvailable(model: string): void
  isStrictModelRoute(model: string): boolean
  enabledAccountCount(): number
  acquireAccountLease(sessionKey: string, model: string, exclude?: ReadonlySet<string>, effort?: string): Promise<AccountLease>
  getAccountGenerationSignal(accountId: string): AbortSignal
  assertEgressAllowed(accountId: string, env: NodeJS.ProcessEnv | undefined, signal?: AbortSignal): Promise<void>
  newClient(
    accountId: string,
    policy: FilePolicy,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission: (req: RequestPermissionParams) => Promise<RequestPermissionResult>,
  ): Promise<{ client: AcpClient; initResult: InitializeResult; closed: Promise<void> }>
  acquireWarmClient?(
    accountId: string,
    policy: FilePolicy,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission: (req: RequestPermissionParams) => Promise<RequestPermissionResult>,
  ): Promise<{ client: AcpClient; initResult: InitializeResult; release(healthy: boolean): void }>
  selectAdvertisedModel(
    client: AcpClient,
    setup: SessionNewResult,
    accountId: string,
    model: string,
    configOptions: AcpConfigOption[],
    effort?: string,
  ): Promise<{ currentModel: string; configOptions: AcpConfigOption[]; route?: { effort?: string | undefined } | undefined }>
  recordTurnUsage(usage: AcpUsage | undefined, meta?: { accountId?: string | undefined; model?: string | undefined; countRequest?: boolean }): void
  reportAccountSuccess(accountId: string, model: string): void
  reportAccountFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void
  recordAccountFailureUsage(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void
  recordGeoRejection(accountId: string, env?: NodeJS.ProcessEnv, publishError?: boolean): unknown
  finishHelperSession(client?: AcpClient, init?: InitializeResult, id?: string): Promise<void>
}

export async function reportAgyAuxiliaryPrompt(
  host: AuxiliaryRunnerHost,
  params: AuxiliaryPromptParams,
): Promise<SessionPromptResult> {
  if (!host.log) return executeAgyAuxiliaryPrompt(host, params)
  const purpose = diagnosticAuxiliaryPurpose(params.purpose)
  const startedAt = performance.now()
  const report = (outcome: string, stopReason?: string) => {
    logDiagnostic(host.log, `ACP auxiliary ${JSON.stringify({ purpose, outcome,
      elapsedMs: Math.round(performance.now() - startedAt), ...(stopReason ? { stopReason } : {}) })}`)
  }
  try {
    const result = await executeAgyAuxiliaryPrompt(host, params)
    const outcome = result.stopReason === 'cancelled' || result.stopReason === 'aborted' ? 'peer-cancelled'
      : result.stopReason === 'end_turn' || result.stopReason === 'stop' ? 'completed' : 'unexpected-stop'
    report(outcome, result.stopReason)
    return result
  } catch (err) {
    const outcome = params.signal?.aborted ? (params.signal.reason?.name === 'TimeoutError' ? 'caller-timeout' : 'caller-cancelled')
      : host.lifetimeSignal.aborted ? 'pool-disposed'
        : err instanceof AcpTimeoutError ? 'acp-timeout' : 'failed'
    report(outcome)
    throw err
  }
}

export async function executeAgyAuxiliaryPrompt(
  host: AuxiliaryRunnerHost,
  params: AuxiliaryPromptParams,
): Promise<SessionPromptResult> {
  if (host.disposed) throw new Error('ACP session pool disposed')
  const cfg = host.getConfig()
  const baseSignal = params.signal ? AbortSignal.any([host.lifetimeSignal, params.signal]) : host.lifetimeSignal
  baseSignal.throwIfAborted()

  const cwd = params.sessionKey ? host.policy(params.sessionKey).workspaceRoot : cfg.workspaceRoot || process.cwd()

  const requestedModel = params.model || cfg.defaultModel || ''
  host.assertModelAccountAvailable(requestedModel)
  const maxAccounts = host.isStrictModelRoute(requestedModel) ? 1 : host.enabledAccountCount()
  const triedAccounts = new Set<string>()

  const denyAllPermissions = async (req: RequestPermissionParams): Promise<RequestPermissionResult> => {
    const reject = req.options.find(o => o.kind === 'reject_once')
    return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : cancelled()
  }

  for (let attempt = 0; attempt < maxAccounts; attempt++) {
    const lease = await host.acquireAccountLease(
      '__auxiliary__',
      requestedModel,
      triedAccounts.size > 0 ? triedAccounts : undefined,
      params.effort,
    )
    let client: AcpClient | undefined
    let warmRelease: ((healthy: boolean) => void) | undefined
    let clientHealthy = false
    const genSignal = host.getAccountGenerationSignal(lease.accountId)
    const runSignal = AbortSignal.any([baseSignal, genSignal])
    const stopStale = () => client?.dispose(genSignal.reason)
    genSignal.addEventListener('abort', stopStale, { once: true })
    let acpSessionId: string | undefined
    let helperInit: InitializeResult | undefined
    let usageModel = requestedModel
    let unsub: (() => void) | undefined
    const onAbort = (): void => {
      if (runSignal.reason instanceof SessionPolicyChangedError) { client?.dispose(runSignal.reason); return }
      if (acpSessionId && client?.isRunning) client.sessionCancel(acpSessionId)
    }

    try {
      runSignal.throwIfAborted()
      await host.assertEgressAllowed(lease.accountId, lease.env, runSignal)
      runSignal.throwIfAborted()
      if (params.sessionKey && host.policy(params.sessionKey).workspaceRoot !== cwd) throw new SessionPolicyChangedError()
      const filePolicy: FilePolicy = { sessionId: '__auxiliary__', mode: 'read-only', workspaceRoot: cwd }
      if (params.purpose === 'auto-review' && host.acquireWarmClient) {
        const warm = await host.acquireWarmClient(lease.accountId, filePolicy, lease.env, runSignal, denyAllPermissions)
        client = warm.client
        helperInit = warm.initResult
        warmRelease = warm.release
      } else {
        const launched = await host.newClient(
          lease.accountId,
          filePolicy,
          lease.env,
          runSignal,
          denyAllPermissions,
        )
        client = launched.client
        helperInit = launched.initResult
      }
      runSignal.throwIfAborted()

      const res = await client.sessionNew({
        cwd,
        mcpServers: [],
      })
      acpSessionId = res.sessionId
      runSignal.throwIfAborted()

      let configOptions = res.configOptions ?? []
      const modeOpt = selectOption(configOptions, 'mode')
      let currentMode = modeOpt?.currentValue ?? res.modes?.currentModeId ?? ''
      if (currentMode !== 'default') {
        const canSetDefault =
          values(modeOpt).some(o => o.value === 'default') ||
          Boolean(res.modes?.availableModes?.some(m => m.id === 'default'))
        if (canSetDefault) {
          const modeRes = await client.sessionSetConfigOption({
            sessionId: acpSessionId,
            configId: modeOpt?.id ?? 'mode',
            value: 'default',
          })
          if (modeRes.configOptions) configOptions = modeRes.configOptions
          currentMode = modeRes.configOptions ? (findCurrentOption(modeRes.configOptions, 'mode') ?? '') : 'default'
        }
        if (currentMode !== 'default' && currentMode !== 'plan' && currentMode !== '') {
          throw new Error(`Antigravity auxiliary call refused unsafe permission mode "${currentMode}"`)
        }
      }

      const selection = await host.selectAdvertisedModel(client, res, lease.accountId, requestedModel, configOptions, params.effort)
      configOptions = selection.configOptions
      const { currentModel, route } = selection
      const thoughtOpt = selectOption(configOptions, 'thought_level')
      if (!params.effort && params.preferLowestEffort && !route?.effort && thoughtOpt) {
        const targetEffort = sortedEfforts(values(thoughtOpt).map(o => o.value))[0]
        if (targetEffort && thoughtOpt.currentValue !== targetEffort) {
          const eRes = await client.sessionSetConfigOption({
            sessionId: acpSessionId,
            configId: thoughtOpt.id,
            value: targetEffort,
          })
          if (eRes.configOptions) configOptions = eRes.configOptions
          const retained = findCurrentOption(eRes.configOptions ?? [], 'model')
          if (requestedModel && retained && retained !== currentModel) {
            throw new UnsupportedModelError(lease.accountId, requestedModel, `ACP account ${lease.accountId} did not retain model ${requestedModel}`)
          }
          if (eRes.configOptions && findCurrentOption(configOptions, 'thought_level') !== targetEffort) {
            throw new UnsupportedModelError(lease.accountId, requestedModel, `ACP account ${lease.accountId} did not select reasoning effort ${targetEffort} for ${requestedModel}`)
          }
        }
      }

      // Auxiliary attempts have no mirror recording in the pool. Retain only a digest and
      // status per tool until this physical prompt returns (never aggregate across failover).
      const diagnostics = host.log ? new PromptDiagnostics(randomUUID().slice(0, 12)) : undefined
      let inlineText = ''
      let hasThoughtOrTool = false
      const states = diagnostics ? new Map<string, 'in_progress' | 'completed' | 'failed'>() : undefined
      unsub = client.onSessionUpdate(acpSessionId, update => {
        if (update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          hasThoughtOrTool = true
        } else if (update.sessionUpdate === 'agent_message_chunk' && update.content && typeof update.content === 'object' &&
            'type' in update.content && update.content.type === 'text' && 'text' in update.content && typeof update.content.text === 'string' &&
            inlineText.length < 2048) {
          inlineText += update.content.text
        }
        if (diagnostics && states && !diagnostics.responded) {
          diagnostics.observe(update)
          if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            const id = typeof update.toolCallId === 'string' && update.toolCallId
              ? createHash('sha256').update(update.toolCallId).digest('hex') : `missing:${states.size}`
            const previous = states.get(id)
            if (previous === undefined && states.size >= 256) diagnostics.droppedToolFrames++
            else {
              const next = update.status === 'completed' || update.status === 'failed' ? update.status : previous ?? 'in_progress'
              diagnostics.tool(previous, next)
              states.set(id, next)
            }
          }
        }
        params.onUpdate?.(update)
      })
      runSignal.addEventListener('abort', onAbort, { once: true })
      runSignal.throwIfAborted()

      const promptBlocks = [params.systemFallbackBlock, ...params.prompt]
      const timeoutMs = params.timeoutMs ?? Math.min(cfg.requestTimeoutMs, 90_000)
      usageModel = requestedModel || currentModel
      const meta = { accountId: lease.accountId, model: usageModel }
      const watcher = createTurnOutcomeWatcher(acpSessionId, lease.env)
      const result = await client.sessionPrompt({ sessionId: acpSessionId, prompt: promptBlocks }, timeoutMs, diagnostics)
      const completed = result.stopReason !== 'cancelled' && result.stopReason !== 'aborted'
      const aborted = runSignal.aborted || !completed
      if (diagnostics && (!aborted || diagnostics.completed || diagnostics.failed || diagnostics.unfinished || diagnostics.droppedToolFrames)) {
        diagnostics.summary(host.log, { sessionKey: params.sessionKey ?? '__auxiliary__', ...meta,
          mode: 'read-only', preset: 'read-only', approval: 'never' }, result.stopReason, aborted)
      }
      runSignal.throwIfAborted()
      const hidden = completed && (
        watcher.check(result) ??
        evaluateInlineWarningFallback(result.stopReason, inlineText, hasThoughtOrTool, result.usage)
      )
      if (hidden) {
        host.recordTurnUsage(result.usage, { ...meta, countRequest: false })
        throw Object.assign(new Error(`${hidden.kind === 'quota' ? 'QUOTA_EXHAUSTED' : hidden.code}: ${hidden.message}`), { resetAt: hidden.resetAt })
      }
      // A limit/unknown response still consumed a request, but is not a successful completion.
      if (result.stopReason === 'end_turn' || result.stopReason === 'stop') {
        host.reportAccountSuccess(lease.accountId, requestedModel)
        clientHealthy = true
      }
      host.recordTurnUsage(result.usage, { ...meta, countRequest: completed })
      return result
    } catch (err) {
      if (runSignal.aborted) throw err
      if (isTosViolationError(err)) {
        host.reportAccountFailure(lease.accountId, usageModel, err)
        throw err
      }
      if (isAccountVerificationError(err)) {
        const kind = classifyAccountVerificationError(err)!
        const wrapped = err instanceof AccountVerificationError ? err : new AccountVerificationError(lease.accountId, kind)
        host.reportAccountFailure(lease.accountId, usageModel, wrapped, { code: wrapped.code })
        triedAccounts.add(lease.accountId)
        if (triedAccounts.size < maxAccounts && !host.isStrictModelRoute(usageModel) && !runSignal.aborted) {
          continue
        }
        throw wrapped
      }
      if (err instanceof UnsupportedModelError) {
        triedAccounts.add(lease.accountId)
        if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
          continue
        }
        throw err
      }
      if (err instanceof EgressBlockedError) {
        triedAccounts.add(lease.accountId)
        if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
          continue
        }
        throw err
      }
      if (isGeoUnsupportedError(err)) {
        if (!host.recordGeoRejection(lease.accountId, lease.env)) {
          host.recordAccountFailureUsage(lease.accountId, usageModel, err)
          throw err
        }
        triedAccounts.add(lease.accountId)
        host.reportAccountFailure(lease.accountId, usageModel, err)
        if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
          continue
        }
        throw err
      }
      const resetAt = err instanceof Error && 'resetAt' in err && typeof err.resetAt === 'number' ? err.resetAt : undefined
      host.reportAccountFailure(lease.accountId, usageModel, err, { resetAt })
      if (isQuotaOrRateLimitError(err)) {
        triedAccounts.add(lease.accountId)
        if (triedAccounts.size < maxAccounts && !host.isStrictModelRoute(usageModel) && !runSignal.aborted) {
          continue
        }
      }
      throw err
    } finally {
      genSignal.removeEventListener('abort', stopStale)
      runSignal.removeEventListener('abort', onAbort)
      unsub?.()
      if (!runSignal.aborted) await host.finishHelperSession(client, helperInit, acpSessionId)
      if (warmRelease) warmRelease(clientHealthy && !runSignal.aborted)
      else client?.dispose()
      lease.release()
    }
  }
  throw new Error('Auxiliary prompt exhausted all candidate accounts')
}
