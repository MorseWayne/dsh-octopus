import type { AgyAcpEngine } from '../engines/agy/engine.ts';
import type { DelegatedTurnOptions } from '../engines/agy/runtime/session-pool.ts';
import { mapQuotaGroupsToFamilies } from '../engines/agy/runtime/account-quota.ts';
import { classifyModelFamily, isAgyAccountAuthenticated, resolveModelAccountRoute } from '../../core/agy-account-routing.ts';
import type { AccountHealthSnapshot } from '../../core/agy-types.ts';
import type { AgentAccountStatus, AgentQuotaHealth } from '../../core/agent-adapter.ts';
import type { LocalAgentQuotaWindow } from '../../core/local-agents.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import type { AgentAdapter } from './types.ts';
import { normalizeDelegatedApproval } from '../acp/delegated-policy.ts';
import { agyTranscript, isAgyTerminalCall } from '../dsh/agy-transcript.ts';

function accountStatus(account: AccountHealthSnapshot, now: number): AgentAccountStatus {
  const samples = mapQuotaGroupsToFamilies(account.quota?.groups ?? []);
  const windows: LocalAgentQuotaWindow[] = [];
  const modelGroupQuotas: Record<string, AgentQuotaHealth> = {};
  for (const family of ['gemini-pro', 'gemini-flash', 'claude', 'gpt', 'other'] as const) {
    const state = account.families[family];
    const values: number[] = [];
    for (const key of ['fiveHour', 'sevenDay'] as const) {
      const bucket = samples[family]?.[key] ?? state?.[key];
      if (!bucket || (bucket.resetAt !== undefined && bucket.resetAt <= now)) continue;
      const remaining = bucket.remainingFraction * 100;
      values.push(remaining);
      windows.push({ group: family, label: key === 'fiveHour' ? '5h' : '7d', usedPercent: 100 - remaining,
        remainingPercent: remaining, ...(bucket.resetAt ? { resetsAt: bucket.resetAt } : {}) });
    }
    const remaining = Math.min(...values);
    modelGroupQuotas[family] = (state?.cooldownUntil ?? 0) > now || remaining === 0 ? 'exhausted'
      : remaining <= 20 ? 'warning' : values.length ? 'ok' : 'unknown';
  }
  modelGroupQuotas.gemini = modelGroupQuotas['gemini-pro']!;
  const reported = Object.values(modelGroupQuotas).filter(q => q !== 'unknown');
  const quotaState = reported.length === 0 ? 'unknown' : reported.every(q => q === 'exhausted') ? 'exhausted'
    : reported.some(q => q !== 'ok') ? 'warning' : 'ok';
  return { accountId: account.id, label: account.label, preferred: account.isPreferred === true,
    signedIn: account.enabled && isAgyAccountAuthenticated(account) && !account.tosBlocked && !account.verificationRequired,
    modelGroupQuotas, quotaState, ...(quotaState !== 'unknown' ? { quota: { windows, status: quotaState, probedAt: account.quota?.sampledAt ?? now } } : {}) };
}

export function createEmbeddedAgyAdapter(engine: AgyAcpEngine): AgentAdapter {
  const manifest = BUILTIN_AGENT_MANIFESTS.agy;
  return {
    requiresExecutable: true,
    get requiresParent() { return engine.active && engine.accounts.getAccountStates().length > 0; },
    get manifest() {
      const confined = engine.active && engine.canConfine?.() === true;
      return { ...manifest, executionBoundary: 'confined' as const, supportsStrictReadOnly: confined, supportsWorktreeConfinement: confined,
        workspaceOperations: confined ? manifest.workspaceOperations : { readOnly: [], writable: [] } };
    },
    hasConfiguration: () => engine.active && engine.accounts.getAccountStates().length > 0,
    async probe(entry, options) {
      const status = { id: manifest.id, label: manifest.label, enabled: entry.enabled, probedAt: Date.now() };
      if (!engine.active) return { ...status, available: false, models: [], coInstallConflict: engine.getCoInstallConflict(), error: 'AGY co-install conflict: ' + engine.getCoInstallConflict().reason };
      const command = engine.resolveBin();
      if (!engine.accounts.getAccountStates().length) {
        return { ...status, available: false, signedIn: false, models: [], accounts: [], error: 'No AGY account is configured',
          ...(command ? { command } : { unavailableReason: 'missing-executable' as const }) };
      }
      if (!engine.getConfig().enabled) return { ...status, available: false, models: [], error: 'Embedded AGY is disabled' };
      const canProbe = (a: AccountHealthSnapshot) => a.enabled && a.authStatus !== 'not_logged_in' &&
        !a.tosBlocked && !a.verificationRequired && !(a.egress?.status === 'unsupported' && a.egress.expiresAt > Date.now()) &&
        engine.accounts.isAccountEligible?.(a.id) !== false;
      if (entry.enabled && command) {
        const candidates = engine.pool.getAccountHealthSnapshots().filter(canProbe);
        options?.signal?.throwIfAborted();
        await Promise.allSettled(candidates.map(account => engine.pool.refreshAccountQuota(account.id, {
          maxAgeMs: 60_000, ...(options?.signal ? { signal: options.signal } : {}),
        })));
        options?.signal?.throwIfAborted();
        // Join any startup probe before caching a partially populated multi-account catalog.
        // The pool serves its warm catalog without launching another process.
        if (candidates.length) {
          await engine.pool.refreshModels(undefined, options?.signal).catch(() => {});
        }
      }
      options?.signal?.throwIfAborted();
      const routing = engine.accounts.getModelRouting?.();
      const observedImageByModel = new Map<string, boolean>();
      const accounts = engine.pool.getAccountHealthSnapshots().map(a => {
        const catalog = engine.pool.getAccountCatalogSnapshot(a.id);
        const { modelEfforts, advertisedEfforts } = catalog ?? {};
        const unsupported = new Set(catalog?.unsupportedModels);
        const rawModels = engine.pool.getStatus().models;
        const preferredModels: string[] = [];
        for (const id of new Set([...rawModels.map(m => m.value), ...(catalog?.models ?? [])])) {
          const rule = resolveModelAccountRoute(routing, id)?.rule;
          if (rule?.fallback === 'strict' && rule.accountId !== a.id) unsupported.add(id);
          else if (rule && rule.accountId === a.id) preferredModels.push(id);
        }
        const health = accountStatus(a, Date.now());
        if (!canProbe(a)) health.signedIn = false;
        const allowedModels = catalog ? catalog.models.filter(id => !unsupported.has(id)) : undefined;
        const modelCapabilities = catalog?.image !== undefined && allowedModels?.length
          ? Object.fromEntries(allowedModels.map(id => [id, { imageInput: catalog.image! }]))
          : undefined;
        if (health.signedIn && catalog?.image !== undefined && allowedModels) {
          for (const id of allowedModels) {
            if (catalog.image) observedImageByModel.set(id, true);
            else if (!observedImageByModel.has(id)) observedImageByModel.set(id, false);
          }
        }
        return { ...health,
          ...(preferredModels.length ? { preferredModels } : {}),
          ...(catalog?.image !== undefined && { supportsImageAttachments: catalog.image }),
          ...(allowedModels ? { models: allowedModels, modelsComplete: catalog!.complete } : {}),
          ...(modelCapabilities ? { modelCapabilities } : {}),
          ...(unsupported.size ? { unsupportedModels: [...unsupported] } : {}),
          ...(modelEfforts && Object.keys(modelEfforts).length ? { modelEfforts } : {}),
          ...(advertisedEfforts && Object.keys(advertisedEfforts).length ? { advertisedEfforts } : {}) };
      });
      const models = engine.pool.getStatus().models.map(m => {
        const imageInput = observedImageByModel.get(m.value);
        return {
          id: m.value, label: m.name, efforts: m.efforts, quotaGroup: classifyModelFamily(m.value),
          ...(m.nativeEffort ? { defaultEffort: m.nativeEffort } : {}),
          ...(imageInput !== undefined ? { imageInput } : {}),
        };
      });
      const signedIn = accounts.some(a => a.signedIn);
      return { ...status, manifest: this.manifest, models, accounts, signedIn, available: Boolean(command && signedIn && models.length),
        ...(command ? { command } : { unavailableReason: 'missing-executable' as const }) };
    },
    async manageSession(request) {
      if (request.action !== 'delete') return { status: 'unsupported' };
      const { accountId, threadId, signal } = request;
      if (!engine.active || !accountId || !engine.getConfig().enabled ||
          !engine.pool.getAccountHealthSnapshots().some(a => a.id === accountId && accountStatus(a, Date.now()).signedIn))
        return { status: 'skipped' };
      return { status: await engine.pool.deleteDelegatedSession(accountId, threadId, signal) };
    },
    async executeTurn(request) {
      request.signal.throwIfAborted();
      if (!engine.active) throw new Error('Embedded AGY is unavailable');
      if (!engine.accounts.getAccountStates().length) throw new Error('No AGY account is configured');
      if (!engine.getConfig().enabled) throw new Error('Embedded AGY is unavailable');
      const profiles = engine.pool.getAccountHealthSnapshots();
      const id = request.accountId ?? (profiles.length === 1 ? profiles[0]?.id : undefined);
      const checkInitial = () => {
        const profile = engine.pool.getAccountHealthSnapshots().find(a => a.id === id);
        const account = profile && accountStatus(profile, Date.now());
        if (!id || !account?.signedIn || account.modelGroupQuotas?.[classifyModelFamily(request.cliModel)] === 'exhausted' ||
          !engine.accounts.isAccountEligible(id, request.cliModel)) throw new Error('Selected AGY account unavailable for this model');
      };
      const checkLive = () => {
        if (!id || !engine.accounts.isAccountEligible(id, request.cliModel)) {
          throw new Error('Selected AGY account unavailable for this model');
        }
      };
      checkInitial();
      if (!id) throw new Error('Missing delegated account');
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]);
      const events = agyTranscript(request);
      const approval = normalizeDelegatedApproval(request.approvalPolicy ?? (request.agyPermissionReview ? 'review' : 'auto'));
      const opts: DelegatedTurnOptions = {
        ...(request.onAgyPhase ? { onPhase: request.onAgyPhase } : {}),
        ...(request.images?.length ? { images: request.images } : {}),
        onSessionReady: (threadId, version) => request.onEvent?.({ kind: 'meta', summary: 'AGY session ready', threadId,
          ...(typeof version === 'string' ? { agyCliVersion: version } : {}) }),
        observeToolRequest: call => {
          if (isAgyTerminalCall({ ...call })) request.onEvent?.({ kind: 'meta', summary: 'AGY requested terminal permission', agyTerminalRequested: true });
        },
        onPolicyDenial: ({ sequence, tool, reason }) => {
          events.noteDenial(sequence, tool, reason);
        },
        timeoutMs: request.timeoutMs,
        validate() {
          checkLive();
          const live = request.agyLiveTerminalPolicy?.();
          if (live && (!live.active || (request.allowWrite && !live.allowWrite))) throw new Error('AGY delegation authority expired');
        },
        approvalPolicy: approval,
        ...(request.additionalReadRoots?.length ? { additionalReadRoots: request.additionalReadRoots } : {}),
        hostFullAccess: request.hostFullAccess === true,
        ...(request.capabilityBridge ? { bridgeServerName: request.capabilityBridge.serverName, bridgeTools: request.capabilityBridge.toolNames } : {}),
        ...(request.cliEffort ? { effort: request.cliEffort } : {}),
        ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
        ...(request.requireOriginalThread !== undefined ? { requireOriginalThread: request.requireOriginalThread } : {}),
        ...(request.resolveFallbackHistory && { resolveFallbackPrompt: async () =>
          [request.systemInstructions, await request.resolveFallbackHistory!(), request.prompt].filter(Boolean).join('\n\n') }),
        ...(request.fallbackHistoryContext ? {
          fallbackPrompt: [request.systemInstructions, request.fallbackHistoryContext, request.prompt].filter(Boolean).join('\n\n'),
        } : {}),
        ...(request.capabilityBridge ? { mcpServers: http => [request.capabilityBridge!.toAcpMcpServer({ preferHttp: http })] } : {}),
        onUsage: usage => request.onEvent?.({ kind: 'meta', summary: 'AGY token usage', usageOnly: true, usage }),
        onUpdate: update => events.update({ ...update }),
      };
      const prompt = [request.systemInstructions, request.prompt].filter(Boolean).join('\n\n');
      const start = Date.now();
      const parent = request.parentAgent;
      const delegation = engine.delegation;
      if (!parent || !delegation) throw new Error('AGY requires an identified delegation parent');
      if (!engine.canConfine() || (request.requiresStrictReadOnly && request.allowWrite))
        throw new Error('AGY requires a live confined child session');
      const childRequest = { parent, accountId: id, model: request.cliModel, cwd: request.cwd, prompt, signal };
      const receipt = request.allowWrite
        ? await delegation.runWorktree({ ...childRequest, inWorktree: request.inWorktree === true }, opts)
        : await delegation.runReadOnly(childRequest, opts);
      events.finishText();
      return { response: receipt.text, ...(receipt.policyDenials ? { policyDenials: receipt.policyDenials } : {}),
        ...(receipt.pendingQuestion ? { pendingQuestion: receipt.pendingQuestion } : {}),
        durationMs: Date.now() - start, threadId: receipt.acpSessionId,
        ...(!receipt.restartedWithHistory && receipt.resumedVia ? { resumedVia: receipt.resumedVia } : {}),
        continuationMode: receipt.restartedWithHistory ? 'restarted_with_history' : request.resumeThreadId ? 'resumed_thread' : 'new_thread',
        ...(receipt.usage ? { usage: { ...receipt.usage } } : {}) };
    },
  };
}
