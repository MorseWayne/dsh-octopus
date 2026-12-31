import { mergeUsage, normalizeUsage } from '../../../acp/usage.ts'
import { addAbortListener } from 'node:events'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { classifyModelFamily } from '../../../../core/agy-account-routing.ts'
import { AgyProjectLimitError } from '../../../../core/agent-adapter.ts'
import { redactCredentials, sanitizeDiagnosticText } from '../../../../core/agy-sanitize.ts'
import type { AccountFailureOptions, AccountProvider, AccountQuotaSample, PluginConfig } from '../../../../core/agy-types.ts'
import { hasPostDenialAnswer, LocalTurnFailure, permissionWasDenied, type LocalPendingQuestion } from '../../../../core/local-turn-receipt.ts'
import { AcpClient, AcpRpcError } from '../../../acp/client.ts'
import { decideDelegatedPermission, type DelegatedDecision } from '../../../acp/delegated-policy.ts'
import {
  acpPromptInput,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpConfigOption,
  type AcpUsage,
  type InitializeResult,
  type RequestPermissionParams,
  type RequestPermissionResult,
  type SessionNewResult,
  type SessionUpdatePayload,
} from '../../../acp/protocol.ts'
import { createTurnOutcomeWatcher, isProjectLimitNotice } from '../acp/turn-outcome.ts'
import { classifyAccountError } from './account-pool.ts'
import { mapQuotaGroupsToFamilies, requireFileCredentialMode } from './account-quota.ts'
import { selectOption, values } from './model-catalog.ts'
import { cancelled, type FilePolicy, type SessionPolicy } from './permission-manager.ts'
import {
  estimatedAgyBudget,
  canFallbackFromResumeToLoad,
  canReplaceUnrestorableSession,
  findCurrentOption,
  restoredSessionResult,
  UnsupportedModelError,
  type DelegatedTurnOptions,
} from './session-pool-helpers.ts'

export interface DelegatedRunnerHost {
  readonly accountProvider: AccountProvider
  readonly stateDir?: string | undefined
  readonly agyStorageDir?: string | undefined
  readonly accountHomes?: () => readonly string[]
  readonly lifetimeSignal: AbortSignal
  getConfig(): PluginConfig
  resolveBin(): string | null
  prepareArgv(argv: string[], policy: FilePolicy, signal?: AbortSignal): Promise<string[]>
  log?(msg: string): void
  getAccountGenerationSignal(accountId: string): AbortSignal
  getQuotaSample(accountId: string): AccountQuotaSample | undefined
  newClient(
    accountId: string,
    policy: FilePolicy,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission: (req: RequestPermissionParams) => Promise<RequestPermissionResult>,
    delegated?: {
      bin: string
      validate(): FilePolicy
      additionalReadRoots?: readonly string[] | undefined
      hostFullAccess?: boolean | undefined
    },
  ): Promise<{ client: AcpClient; initResult: InitializeResult; closed: Promise<void>; compactOverride?: boolean }>
  selectAdvertisedModel(
    client: AcpClient,
    setup: SessionNewResult,
    accountId: string,
    model: string,
    configOptions: AcpConfigOption[],
    effort?: string,
    strict?: boolean,
  ): Promise<{ currentModel: string; configOptions: AcpConfigOption[]; route?: { effort?: string | undefined } | undefined }>
  recordTurnUsage(usage: AcpUsage | undefined, meta?: { accountId?: string | undefined; model?: string | undefined; countRequest?: boolean }): void
  reportAccountSuccess(accountId: string, model: string): void
  reportAccountFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void
  recordAccountFailureUsage?(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void
}

/** One named lease for the entire delegated turn, including native resume or load. */
export async function runAgyDelegatedPrompt(
  host: DelegatedRunnerHost,
  accountId: string,
  model: string,
  prompt: string,
  authority: () => SessionPolicy,
  ownerSignal: AbortSignal,
  options: DelegatedTurnOptions = {},
) {
  if (!host.accountProvider.isAccountEligible?.(accountId, model)) throw new Error('Delegated account unavailable')
  const timeoutMs = options.timeoutMs ?? host.getConfig().requestTimeoutMs
  const local = new AbortController()
  const signal = AbortSignal.any([
    ownerSignal,
    local.signal,
    host.lifetimeSignal,
    host.getAccountGenerationSignal(accountId),
    AbortSignal.timeout(timeoutMs),
  ])
  // Profile refresh may keep the same account/lease object while replacing its
  // project. Capture a scalar before the slot wait and compare at attribution.
  const project = host.accountProvider.getProfile?.(accountId)?.gcpProjectId
  const checkProject = () => {
    if (host.accountProvider.getProfile?.(accountId)?.gcpProjectId !== project)
      throw new Error('AGY account project changed during delegation')
  }
  const validate = (outcome?: 'native_project_limit') => {
    signal.throwIfAborted()
    checkProject()
    options.validate?.(outcome)
    const policy = authority()
    if (!host.getConfig().enabled || policy.mode === 'danger-full-access' || policy.approval !== 'never' ||
        (policy.mode === 'workspace-write' && policy.additionalWritableRoots?.length)) throw new Error('Confined delegation unavailable')
    // A concurrent request may already have cooled this project. This path only
    // consumes a terminal rejection. Launch, permissions and success always check eligibility.
    if (outcome === 'native_project_limit') return policy
    const sample = host.getQuotaSample(accountId)
    const buckets = sample && mapQuotaGroupsToFamilies(sample.groups)[classifyModelFamily(model)]
    const exhausted = [buckets?.fiveHour, buckets?.sevenDay].some(b =>
      b && b.remainingFraction === 0 && (b.resetAt === undefined || b.resetAt > Date.now()))
    if (exhausted || !host.accountProvider.isAccountEligible?.(accountId, model)) throw new Error('Confined delegation unavailable')
    return policy
  }
  const policy = validate()
  const readOnly = policy.mode === 'read-only'
  const executable = host.resolveBin()
  if (!executable || !isAbsolute(executable) || !host.accountProvider.acquireQuotaLease)
    throw new Error('Named account or absolute agy executable unavailable')
  const bin = realpathSync.native(executable)
  // This existing named credential lease also verifies isolated HOME/store ownership on both sides of the slot wait.
  const lease = host.accountProvider.leaseAccount
    ? await host.accountProvider.leaseAccount(accountId, model, signal)
    : await host.accountProvider.acquireQuotaLease(accountId, signal)
  let text = ''
  let denialOffset = 0
  let policyDenials = 0
  let pendingQuestion: LocalPendingQuestion | undefined
  const recentDenials: string[] = []
  let stage = 'account verification'
  let sessionId: string | undefined
  let client: AcpClient | undefined
  let closed: Promise<void> | undefined
  let completedOk = false
  let executionPossible = false
  let projectFailure: LocalTurnFailure | undefined
  let deferredNotice: SessionUpdatePayload | undefined
  const flushNotice = () => {
    if (deferredNotice) options.onUpdate?.(deferredNotice)
    deferredNotice = undefined
  }
  const stop = addAbortListener(signal, () => client?.dispose())
  try {
    validate()
    if (lease.accountId !== accountId) throw new Error('Account lease mismatch')
    if (lease.requiresFileCredentialMode) {
      const versionArgv = await host.prepareArgv([bin, '--version'], { ...validate(), mode: 'read-only' }, signal)
      await requireFileCredentialMode(versionArgv, lease.env, validate().workspaceRoot, signal)
    }

    stage = 'restricted process startup'
    const safeReadOnlyModes = new Set(['default', 'plan'])
    const evaluatePermission = (req: RequestPermissionParams): DelegatedDecision => {
      try {
        const current = validate()
        if (!sessionId || req.sessionId !== sessionId) return { result: cancelled() }
        if (stage === 'prompt execution') {
          options.onPhase?.('activity')
          options.observeToolRequest?.(req.toolCall)
        }
        if (current.mode !== 'read-only' && current.mode !== 'workspace-write') {
          return { result: cancelled() }
        }
        return decideDelegatedPermission(req, {
          mode: current.mode,
          approvalPolicy: options.approvalPolicy,
          workspaceRoot: current.workspaceRoot,
          additionalReadRoots: options.additionalReadRoots,
          bridgeServerName: options.bridgeServerName,
          bridgeTools: options.bridgeTools,
          stateDir: host.stateDir,
          agyStorageDir: host.agyStorageDir,
          accountHomes: host.accountHomes?.(),
          ...(options.hostFullAccess ? { hostFullAccess: true } : {}),
        })
      } catch {
        local.abort()
        return { result: cancelled() }
      }
    }
    const observePermission = async (req: RequestPermissionParams) => {
      executionPossible = true
      const evaluated = evaluatePermission(req)
      const decision = evaluated.result
      if (stage === 'prompt execution' && req.sessionId === sessionId && !signal.aborted && evaluated.interaction) {
        pendingQuestion = {
          question: evaluated.interaction.question,
          ...(evaluated.interaction.options?.length ? { options: [...evaluated.interaction.options] } : {}),
          source: 'acp_interaction',
          askedAt: Date.now(),
        }
        return decision
      }
      if (stage === 'prompt execution' && req.sessionId === sessionId && !signal.aborted &&
          permissionWasDenied(decision.outcome, req.options ?? [])) {
        policyDenials++
        denialOffset = text.length
        const detail = evaluated.denied ?? { tool: req.toolCall?.name ?? req.toolCall?.kind ?? 'tool', reason: 'permission policy' }
        const formatted = `#${policyDenials} (${detail.tool}): ${detail.reason}`
        recentDenials.push(formatted)
        if (recentDenials.length > 4) recentDenials.shift()
        options.onPolicyDenial?.({ sequence: policyDenials, tool: detail.tool, reason: detail.reason })
      }
      return decision
    }
    const launched = await host.newClient(accountId, validate(), lease.env, signal, observePermission, {
      bin,
      validate,
      additionalReadRoots: options.additionalReadRoots,
      ...(options.hostFullAccess ? { hostFullAccess: true } : {}),
    })
    client = launched.client
    closed = launched.closed
    if (options.images?.length && launched.initResult.agentCapabilities?.promptCapabilities?.image !== true)
      throw new Error('AGY account does not advertise image support')
    stage = 'session creation'
    const params = { cwd: validate().workspaceRoot, mcpServers: options.mcpServers?.(launched.initResult.agentCapabilities?.mcpCapabilities?.http === true) ?? [] }
    let setup: SessionNewResult | undefined
    let resumedVia: 'resume' | 'load' | undefined
    let restartPrompt: string | undefined
    if (options.resumeThreadId) {
      const restore = { ...params, sessionId: options.resumeThreadId }
      const canLoad = supportsSessionLoad(launched.initResult)
      try {
        if (supportsSessionResume(launched.initResult)) {
          try {
            setup = restoredSessionResult(await client.sessionResume(restore), restore.sessionId)
            resumedVia = 'resume'
          } catch (err) {
            signal.throwIfAborted()
            if (!canLoad || !(canReplaceUnrestorableSession(err) || canFallbackFromResumeToLoad(err))) throw err
          }
        }
        if (!setup) {
          if (!canLoad) throw new Error('Account peer cannot restore this session')
          setup = restoredSessionResult(await client.sessionLoad(restore), restore.sessionId)
          resumedVia = 'load'
        }
      } catch (err) {
        if (options.requireOriginalThread || !options.fallbackPrompt || !canReplaceUnrestorableSession(err)) throw err
        validate()
        restartPrompt = await options.resolveFallbackPrompt?.() ?? options.fallbackPrompt
        signal.throwIfAborted()
        validate()
        setup = await client.sessionNew(params)
      }
    } else setup = await client.sessionNew(params)
    if (typeof setup.sessionId !== 'string' || !/^[\w-]{1,160}$/.test(setup.sessionId)) throw new Error('Invalid ACP session identity')
    sessionId = setup.sessionId
    options.onPhase?.('ready')
    options.onSessionReady?.(sessionId, launched.initResult.agentInfo?.version)
    // Confirm a safe read-only mode ('default' or 'plan') before any prompt. If the peer started
    // in an auto-approving mode (e.g. 'auto' / 'accept-edits'), explicitly switch back to 'default'
    // (or 'plan') via ACP set_config_option and verify the returned configOptions confirm it.
    let activeConfigOptions = setup.configOptions ?? []
    if (readOnly) {
      const modeOpt = selectOption(activeConfigOptions, 'mode')
      let startupMode = modeOpt?.currentValue ?? setup.modes?.currentModeId ?? ''
      if (!safeReadOnlyModes.has(startupMode)) {
        const advertisedValues = new Set([
          ...values(modeOpt).map(o => o.value),
          ...(setup.modes?.availableModes?.map(m => m.id) ?? []),
        ])
        const targetMode = advertisedValues.has('default') ? 'default' : advertisedValues.has('plan') ? 'plan' : undefined
        if (targetMode) {
          const modeRes = await client.sessionSetConfigOption({
            sessionId,
            configId: modeOpt?.id ?? 'mode',
            value: targetMode,
          })
          if (modeRes.configOptions) activeConfigOptions = modeRes.configOptions
          startupMode = modeRes.configOptions ? (findCurrentOption(modeRes.configOptions, 'mode') ?? '') : ''
        }
      }
      if (!safeReadOnlyModes.has(startupMode)) {
        throw new Error(`ACP did not confirm a safe read-only startup mode (${startupMode || 'unknown'})`)
      }
    }
    stage = 'account-specific model selection'
    const selected = await host.selectAdvertisedModel(client, setup, accountId, model, activeConfigOptions, options.effort, true)
    const actualModel = selected.currentModel
    const actualEffort = selected.route?.effort ?? options.effort
    if (!selected.route || (readOnly && (!safeReadOnlyModes.has(findCurrentOption(selected.configOptions, 'mode') ?? '') ||
        findCurrentOption(selected.configOptions, 'model') !== actualModel ||
        (actualEffort && findCurrentOption(selected.configOptions, 'thought_level') !== actualEffort)))) {
      throw new Error('ACP did not confirm the delegated selection')
    }
    const actualCwd = (outcome?: 'native_project_limit') => {
      const current = validate(outcome).workspaceRoot
      if (process.platform === 'linux' && readOnly && realpathSync.native(`/proc/${client!.pid}/cwd`) !== current)
        throw new Error('ACP process directory changed')
      return current
    }
    actualCwd()
    let watcher = createTurnOutcomeWatcher(sessionId, lease.env)
    client.onSessionUpdate(sessionId, update => {
      watcher.observe(update)
      if (readOnly && update.sessionUpdate === 'config_option_update') {
        const opts = Array.isArray(update.configOptions) ? update.configOptions : []
        if (findCurrentOption(opts, 'model') !== actualModel || !safeReadOnlyModes.has(findCurrentOption(opts, 'mode') ?? '') ||
            (actualEffort && findCurrentOption(opts, 'thought_level') !== actualEffort)) local.abort()
      } else if (update.sessionUpdate === 'current_mode_update') {
        const nextMode = typeof update.currentModeId === 'string' ? update.currentModeId : ''
        if (readOnly && !safeReadOnlyModes.has(nextMode)) local.abort()
      } else if (update.sessionUpdate === 'agent_message_chunk' && update.content && typeof update.content === 'object' &&
          'type' in update.content && update.content.type === 'text' && 'text' in update.content && typeof update.content.text === 'string') {
        if (text.length + update.content.text.length > 1024 * 1024) local.abort()
        else text += update.content.text
      }
      if (!signal.aborted) {
        if (stage === 'prompt execution' && (update.sessionUpdate === 'agent_message_chunk' ||
            update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'tool_call' ||
            update.sessionUpdate === 'tool_call_update')) options.onPhase?.('activity')
        // Publishing this one warning would prematurely accept and bind the rejected
        // thread in the tracker. Flush it as ordinary text unless SQLite confirms it.
        if (!executionPossible && !deferredNotice && !projectFailure && update.sessionUpdate === 'agent_message_chunk' &&
            isProjectLimitNotice(text)) {
          deferredNotice = update
          return
        }
        if (!['session_info_update', 'available_commands_update', 'config_option_update', 'current_mode_update'].includes(update.sessionUpdate)) {
          executionPossible = true
          flushNotice()
        }
        const budget = update.sessionUpdate === 'usage_update'
          ? estimatedAgyBudget(actualModel, update.size, launched.compactOverride) : undefined
        if (budget && options.onUsage && update.sessionUpdate === 'usage_update' && typeof update.used === 'number') {
          options.onUsage({ contextTokens: update.used, contextWindow: 1_048_576, estimatedBudget: budget })
        } else options.onUpdate?.(update)
      }
    })
    stage = 'prompt execution'
    const promptStartedAt = Date.now()
    options.onPhase?.('execution')
    const result = await client.sessionPrompt({ sessionId, prompt: acpPromptInput(restartPrompt ?? prompt, options.images) }, timeoutMs)
    const failure = watcher.check(result)
    const cwd = actualCwd(failure?.nativeProjectLimit ? 'native_project_limit' : undefined)
    const rejectedBeforeExecution = failure?.nativeProjectLimit === 'initial' && !executionPossible &&
      !options.resumeThreadId && !options.requireOriginalThread && !pendingQuestion && !policyDenials &&
      ['end_turn', 'stop', 'refusal'].includes(result.stopReason) &&
      (result.usage === undefined || (result.usage !== null && typeof result.usage === 'object' &&
        !Array.isArray(result.usage) && Object.values(result.usage).every(value => value === 0)))
    if (!rejectedBeforeExecution) flushNotice()
    host.recordTurnUsage(result.usage, { accountId: lease.accountId, model: actualModel, countRequest: !failure })
    let usage = normalizeUsage(result.usage)
    if (usage && !rejectedBeforeExecution) options.onUsage?.(usage)
    if ((result.stopReason === 'cancelled' || result.stopReason === 'aborted') && !pendingQuestion)
      throw new LocalTurnFailure('peer_cancel', 'Embedded AGY prompt cancelled', policyDenials)
    if (failure) {
      const message = failure.kind === 'quota' ? `QUOTA_EXHAUSTED: ${failure.message}` : `${failure.code}: ${failure.message}`
      const error = rejectedBeforeExecution ? new AgyProjectLimitError(accountId, model, message)
        : new LocalTurnFailure('upstream', message, policyDenials)
      if (failure.nativeProjectLimit) projectFailure = error
      throw Object.assign(error, { resetAt: failure.resetAt })
    }
    if (!['end_turn', 'stop'].includes(result.stopReason) && !pendingQuestion)
      throw new LocalTurnFailure('upstream', 'Incomplete delegated turn', policyDenials)
    let answer = text.slice(denialOffset)
    if (!answer.trim() && pendingQuestion) {
      answer =
        `Awaiting coordinator reply: ${pendingQuestion.question}` +
        (pendingQuestion.options?.length ? `\nOptions: ${pendingQuestion.options.join(' | ')}` : '')
    }
    if (policyDenials && !hasPostDenialAnswer(answer) && !signal.aborted) {
      // AGY formats `reject_once` as a user refusal, which often makes the worker exit silently even
      // after completing its edits. Give it one bounded turn to summarize completed work and gaps.
      const recoveryTimeoutMs = Math.min(timeoutMs - (Date.now() - promptStartedAt), 45_000)
      if (recoveryTimeoutMs >= 5_000) {
        const summary = recentDenials.join('; ')
        const recoveryPrompt =
          `[System notice] The earlier tool denial (${summary || 'plugin policy'}) was enforced by automated Octopus policy, not by the user. ` +
          'Do not retry the denied tool call or attempt to circumvent the policy. ' +
          'Using only what you have already completed and inspected, provide your concise final response now (including the required task-report block if requested), stating completed changes, verification performed, and the blocked step as a gap.'
        denialOffset = text.length
        watcher = createTurnOutcomeWatcher(sessionId, lease.env)
        try {
          validate()
          options.onPhase?.('recovery')
          const recoveryResult = await client.sessionPrompt({ sessionId, prompt: acpPromptInput(recoveryPrompt) }, recoveryTimeoutMs)
          actualCwd()
          const recoveryFailure = watcher.check(recoveryResult)
          host.recordTurnUsage(recoveryResult.usage, { accountId: lease.accountId, model: actualModel, countRequest: !recoveryFailure })
          usage = mergeUsage(usage, normalizeUsage(recoveryResult.usage))
          if (usage) options.onUsage?.(usage)
          if (recoveryResult.stopReason === 'cancelled' || recoveryResult.stopReason === 'aborted') {
            throw new LocalTurnFailure('peer_cancel', 'Embedded AGY prompt cancelled', policyDenials)
          }
          if (!recoveryFailure && ['end_turn', 'stop'].includes(recoveryResult.stopReason)) {
            const recovered = text.slice(denialOffset)
            if (hasPostDenialAnswer(recovered)) {
              answer = recovered
            }
          }
        } catch (recoveryErr) {
          if (signal.aborted || (recoveryErr instanceof LocalTurnFailure && recoveryErr.source === 'peer_cancel')) {
            throw recoveryErr
          }
          // Fall through to report the original host_policy failure.
        }
      }
    }
    if (policyDenials && !hasPostDenialAnswer(answer)) {
      const denialDetail = recentDenials.length
        ? `Octopus denied ${policyDenials} AGY tool request(s); ${policyDenials > recentDenials.length ? 'latest four: ' : ''}${recentDenials.join('; ')}. This was plugin policy, not a user refusal. No subsequent answer. Side effects unknown.`
        : 'Octopus denied an AGY tool request. No subsequent answer. Side effects unknown.'
      throw new LocalTurnFailure('host_policy', denialDetail, policyDenials)
    }
    if (!answer.trim()) throw new LocalTurnFailure('worker', 'AGY completed without a text response')
    host.reportAccountSuccess(lease.accountId, model)
    validate()
    completedOk = true
    return {
      accountId: lease.accountId,
      model: actualModel,
      cwd,
      text: redactCredentials(answer),
      ...(policyDenials ? { policyDenials } : {}),
      ...(pendingQuestion ? { pendingQuestion } : {}),
      acpSessionId: sessionId,
      ...(restartPrompt ? { restartedWithHistory: true } : {}),
      ...(resumedVia ? { resumedVia } : {}),
      ...(usage ? { usage } : {}),
    }
  } catch (err) {
    if (!signal.aborted && lease.accountId === accountId) {
      checkProject()
      if (classifyAccountError(err) !== 'other') {
        const resetAt = err instanceof LocalTurnFailure && 'resetAt' in err && typeof err.resetAt === 'number' ? err.resetAt : undefined
        host.reportAccountFailure(accountId, model, err, { resetAt,
          ...(projectFailure && err === projectFailure && { code: 'PROJECT_SPENDING_LIMIT' }) })
      } else if (err instanceof LocalTurnFailure && err.source === 'upstream') {
        host.recordAccountFailureUsage?.(accountId, model, err)
      }
    }
    if (signal.aborted) throw new DOMException('Confined delegation stopped', 'AbortError')
    const detail = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 240)
    const message = `Confined ACP delegation failed during ${stage}${detail ? `: ${detail}` : ''}`
    host.log?.(message)
    if (err instanceof UnsupportedModelError) throw new UnsupportedModelError(err.accountId, err.model, message, stage)
    if (err instanceof LocalTurnFailure) throw err
    if (err instanceof AcpRpcError) throw new LocalTurnFailure('upstream', message, policyDenials)
    throw new Error(message)
  } finally {
    try { options.onPhase?.('teardown') } catch { /* Always release the client and lease. */ }
    stop[Symbol.dispose]()
    client?.dispose()
    try { await closed } finally { await lease.release() }
    if (!completedOk && signal.aborted) throw new DOMException('Confined delegation stopped', 'AbortError')
    if (projectFailure instanceof AgyProjectLimitError && executionPossible)
      throw new LocalTurnFailure('upstream', projectFailure.message, policyDenials)
  }
}
