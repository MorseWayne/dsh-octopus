import type { AgyAcpEngine } from '../engines/agy/engine.ts';
import type { DelegatedTurnOptions } from '../engines/agy/runtime/session-pool.ts';
import { mapQuotaGroupsToFamilies } from '../engines/agy/runtime/account-quota.ts';
import { classifyModelFamily, resolveModelAccountRoute } from '../../core/agy-account-routing.ts';
import type { AccountHealthSnapshot } from '../../core/agy-types.ts';
import type { AgentAccountStatus, AgentQuotaHealth } from '../../core/agent-adapter.ts';
import type { LocalAgentQuotaWindow } from '../../core/local-agents.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agyTranscript, isAgyTerminalCall, runAgyAcpTurn } from '../dsh/local-agent-acp.ts';
import { parseAgyModelsOutput, parseAgyUsageOutput, type LocalAgentModelEntry, type LocalAgentQuotaInfo } from '../../core/local-agents.ts';
import { staticTerminalReply } from '../dsh/agy-terminal-permission.ts';
import { cliProbe, envForLocalAgent } from './cli.ts';

const execFileAsync = promisify(execFile);
const AGY_PROBE_TIMEOUT_MS = 25_000;
const AGY_USAGE_TIMEOUT_MS = 10_000;

async function probeAgyUsage(command: string, signal?: AbortSignal): Promise<LocalAgentQuotaInfo | undefined> {
  try {
    const { stdout } = await execFileAsync(command, ['-p', '/usage'], {
      timeout: AGY_USAGE_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      env: envForLocalAgent('agy', command),
      ...(signal ? { signal } : {}),
    });
    return parseAgyUsageOutput(stdout);
  } catch {
    return undefined;
  }
}

async function probeAgyModels(command: string, signal?: AbortSignal): Promise<{ models: LocalAgentModelEntry[]; signedIn?: boolean; quota?: LocalAgentQuotaInfo; error?: string }> {
  const usagePromise = probeAgyUsage(command, signal);
  try {
    const { stdout, stderr } = await execFileAsync(command, ['models'], {
      timeout: AGY_PROBE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: envForLocalAgent('agy', command),
      ...(signal ? { signal } : {}),
    });
    const combined = `${stdout}\n${stderr}`;
    if (/not authenticated|authentication required|sign in|please login/i.test(combined) && !stdout.includes('\t')) {
      return { models: [], signedIn: false, error: 'AGY CLI is not signed in' };
    }
    const models = parseAgyModelsOutput(stdout);
    if (models.length === 0) {
      return { models: [], error: stderr.trim() || 'AGY CLI returned no available models' };
    }
    const quota = await usagePromise;
    return { models, signedIn: true, ...(quota ? { quota } : {}) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const signedOut = /not authenticated|authentication required|sign in/i.test(detail);
    return {
      models: [],
      ...(signedOut ? { signedIn: false } : {}),
      error: signedOut ? 'AGY CLI is not signed in' : detail.slice(0, 240),
    };
  }
}

async function executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> {
  if (request.inWorktree || request.approvalPolicy === 'file-only') throw new Error('This turn requires a confined AGY account');
  const bridge = request.capabilityBridge;
  const agyFallbackPrefix = request.fallbackHistoryContext ?? request.fallbackHistoryPrompt;
  const outcome = await runAgyAcpTurn({
    command: request.command,
    cliModel: request.cliModel,
    ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
    prompt: request.prompt,
    ...(request.images?.length ? { images: request.images } : {}),
    ...(request.systemInstructions ? { systemInstructions: request.systemInstructions } : {}),
    ...(agyFallbackPrefix ? { fallbackHistoryPrompt: agyFallbackPrefix } : {}),
    cwd: request.cwd,
    allowWrite: request.allowWrite,
    ...(request.additionalReadRoots?.length ? { additionalReadRoots: request.additionalReadRoots } : {}),
    agyPermissionReview: request.approvalPolicy ? request.approvalPolicy === 'review' : request.agyPermissionReview === true,
    ...(request.agyLiveTerminalPolicy ? { agyLiveTerminalPolicy: request.agyLiveTerminalPolicy } : {}),
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
    ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
    ...(bridge
      ? {
        bridgeServerName: bridge.serverName,
        resolveMcpServers: ({ mcpHttp }) => [bridge.toAcpMcpServer({ preferHttp: mcpHttp })],
      }
      : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
  });
  return {
    response: outcome.response,
    ...(outcome.policyDenials ? { policyDenials: outcome.policyDenials } : {}),
    durationMs: outcome.durationMs,
    ...(outcome.threadId ? { threadId: outcome.threadId } : {}),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
    continuationMode: outcome.continuationMode,
    ...(outcome.systemDelivery ? { systemDelivery: outcome.systemDelivery } : {}),
  };
}

export function createLegacyAgyAdapter(): AgentAdapter {
  // The POSIX ACP gate admits literal find/ls queries. It cannot promise arbitrary commands or recursive content search.
  const listing = process.platform === 'win32' ? [] : ['requiresDirectoryListing'] as const;
  const manifest = { ...BUILTIN_AGENT_MANIFESTS.agy, workspaceOperations: { readOnly: listing, writable: listing },
    supportsStrictReadOnly: false, supportsWorktreeConfinement: false, multiAccount: false };
  return { manifest, requiresExecutable: true, probe: cliProbe(manifest.id, manifest.label, probeAgyModels), executeTurn };
}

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
    signedIn: account.enabled && (account.authStatus === 'logged_in' || (account.authStatus === 'unknown' && !!account.quota)) && !account.tosBlocked && !account.verificationRequired,
    modelGroupQuotas, quotaState, ...(quotaState !== 'unknown' ? { quota: { windows, status: quotaState, probedAt: account.quota?.sampledAt ?? now } } : {}) };
}

export function createEmbeddedAgyAdapter(engine: AgyAcpEngine): AgentAdapter {
  const manifest = BUILTIN_AGENT_MANIFESTS.agy;
  const cli = createLegacyAgyAdapter();
  return {
    requiresExecutable: true,
    get requiresParent() { return engine.active && engine.accounts.getAccountStates().length > 0; },
    get manifest() {
      if (!engine.active || !engine.accounts.getAccountStates().length) return cli.manifest;
      const confined = engine.canConfine();
      return { ...manifest, supportsStrictReadOnly: confined, supportsWorktreeConfinement: confined,
        workspaceOperations: confined ? manifest.workspaceOperations : { readOnly: [], writable: [] } };
    },
    hasConfiguration: () => !engine.active || engine.accounts.getAccountStates().length > 0,
    async probe(entry, options) {
      const status = { id: manifest.id, label: manifest.label, enabled: entry.enabled, probedAt: Date.now() };
      if (!engine.active) return { ...status, available: false, models: [], coInstallConflict: engine.getCoInstallConflict(), error: 'AGY co-install conflict: ' + engine.getCoInstallConflict().reason };
      if (!engine.getConfig().enabled) return { ...status, available: false, models: [], error: 'AGY ACP disabled' };
      if (!engine.accounts.getAccountStates().length) return cli.probe(entry, options);
      const command = engine.resolveBin();
      if (entry.enabled && command) {
        const candidates = engine.pool.getAccountHealthSnapshots().filter(a => a.enabled && a.authStatus !== 'not_logged_in');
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
      const models = engine.pool.getStatus().models.map(m => ({
        id: m.value, label: m.name, efforts: m.efforts, quotaGroup: classifyModelFamily(m.value),
        ...(m.nativeEffort ? { defaultEffort: m.nativeEffort } : {}),
      }));
      const routing = engine.accounts.getModelRouting?.();
      const accounts = engine.pool.getAccountHealthSnapshots().map(a => {
        const catalog = engine.pool.getAccountCatalogSnapshot(a.id);
        const unsupported = new Set(catalog?.unsupportedModels);
        for (const id of new Set([...models.map(m => m.id), ...(catalog?.models ?? [])])) {
          const rule = resolveModelAccountRoute(routing, id)?.rule;
          if (rule?.fallback === 'strict' && rule.accountId !== a.id) unsupported.add(id);
        }
        return { ...accountStatus(a, Date.now()),
          ...(catalog ? { models: catalog.models.filter(id => !unsupported.has(id)), modelsComplete: catalog.complete } : {}),
          ...(unsupported.size ? { unsupportedModels: [...unsupported] } : {}),
          ...(catalog && Object.keys(catalog.modelEfforts).length ? { modelEfforts: catalog.modelEfforts } : {}) };
      });
      const signedIn = accounts.some(a => a.signedIn);
      return { ...status, models, accounts, signedIn, available: Boolean(command && signedIn && models.length),
        ...(command ? { command } : { unavailableReason: 'missing-executable' as const }) };
    },
    async executeTurn(request) {
      request.signal.throwIfAborted();
      if (!engine.active || !engine.getConfig().enabled) throw new Error('Embedded AGY ACP unavailable');
      const profiles = engine.pool.getAccountHealthSnapshots();
      if (!profiles.length && !request.accountId && !request.requiresStrictReadOnly) return cli.executeTurn(request);
      const id = request.accountId ?? (profiles.length === 1 ? profiles[0]?.id : undefined);
      const check = () => {
        const profile = engine.pool.getAccountHealthSnapshots().find(a => a.id === id);
        const account = profile && accountStatus(profile, Date.now());
        if (!id || !account?.signedIn || account.modelGroupQuotas?.[classifyModelFamily(request.cliModel)] === 'exhausted' ||
          !engine.accounts.isAccountEligible(id, request.cliModel)) throw new Error('Selected AGY account unavailable for this model');
      };
      check();
      if (!id) throw new Error('Missing delegated account');
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]);
      const events = agyTranscript(request);
      const approval = request.approvalPolicy ?? (request.agyPermissionReview ? 'review' : 'auto');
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
          check();
          const live = request.agyLiveTerminalPolicy?.();
          if (live && (!live.active || (request.allowWrite && !live.allowWrite))) throw new Error('AGY delegation authority expired');
        },
        approvalPolicy: approval,
        ...(request.additionalReadRoots?.length ? { additionalReadRoots: request.additionalReadRoots } : {}),
        ...(request.capabilityBridge ? { bridgeServerName: request.capabilityBridge.serverName, bridgeTools: request.capabilityBridge.toolNames } : {}),
        commandReviewer: (frame, cwd) =>
          !staticTerminalReply({ ...frame }, { cwd, allowWrite: true, active: true, reviewEnabled: true }).denied,
        ...(request.cliEffort ? { effort: request.cliEffort } : {}),
        ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
        ...(request.capabilityBridge ? { mcpServers: http => [request.capabilityBridge!.toAcpMcpServer({ preferHttp: http })] } : {}),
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
      return { response: receipt.text, ...(receipt.policyDenials ? { policyDenials: receipt.policyDenials } : {}), durationMs: Date.now() - start, threadId: receipt.acpSessionId,
        ...(receipt.resumedVia ? { resumedVia: receipt.resumedVia } : {}),
        continuationMode: request.resumeThreadId ? 'resumed_thread' : 'new_thread',
        ...(receipt.usage ? { usage: { ...receipt.usage } } : {}) };
    },
  };
}
