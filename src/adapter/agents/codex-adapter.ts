import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import { CODEX_CLIENT_INFO } from '../shared/product.ts';
import { CODEX_PROBE_TIMEOUT_MS } from '../../core/local-agent-accounts.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import type { NativeSessionRequest, NativeSessionResult } from './types.ts';
import { codexCliLaunch, connectCodex, type CodexConnection, runCodexRpcTask, type CodexRpcExecutionRequest } from '../dsh/local-agent-codex-rpc.ts';
import { parseCodexModelList, parseCodexRateLimits, type LocalAgentModelEntry, type LocalAgentQuotaInfo } from '../../core/local-agents.ts';
import type { LocalAgentContinuationMode } from '../dsh/local-agent-executor.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { cliProbe, envForLocalAgent, resolveLocalAgentCommand, type ProbeOutput } from './cli.ts';

const CODEX_OPTIONAL_GRACE_MS = 900;

type CodexAuthKind = 'local-login' | 'custom-provider' | 'signed-out' | 'unknown';

function readServiceTierFromConfigResult(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const cfg = (result as { config?: unknown }).config;
  if (!cfg || typeof cfg !== 'object') return undefined;
  const tier = (cfg as { service_tier?: unknown }).service_tier;
  return typeof tier === 'string' && tier.trim() ? tier.trim() : undefined;
}

async function probeCodexAppServer(command: string, signal?: AbortSignal, launch?: ReturnType<typeof codexCliLaunch>): Promise<ProbeOutput> {
  signal?.throwIfAborted();
  const codexHome = launch?.env.CODEX_HOME;
  const safeCwd = codexHome && existsSync(codexHome) ? codexHome : tmpdir();
  return new Promise<ProbeOutput>((resolveProbe, rejectProbe) => {
    const child = spawn(command, launch?.args ?? ['app-server'], {
      cwd: safeCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: envForLocalAgent('codex', command, launch?.env),
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let settled = false;
    let buffer = '';
    let modelsResult: LocalAgentModelEntry[] | undefined;
    let authKind: CodexAuthKind = 'unknown';
    let accountError: string | undefined;
    let quotaResult: LocalAgentQuotaInfo | undefined;
    let defaultServiceTier: string | undefined;
    let accountDone = false;
    let quotaDone = false;
    let configDone = false;
    let initialized = false;
    let optionalTimedOut = false;
    let optionalTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch { /* process group already exited */ }
    };
    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(optionalTimer);
      signal?.removeEventListener('abort', onAbort);
      try { child.stdin.end(); } catch { /* ignore */ }
      if (!child.killed) {
        killGroup('SIGTERM');
        const escalate = setTimeout(() => {
          killGroup('SIGKILL');
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref?.();
        }, 1000);
        escalate.unref?.();
        child.once('close', () => clearTimeout(escalate));
      }
    };
    const finish = (value: ProbeOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveProbe(value);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectProbe(error);
    };

    const onAbort = () => fail(new Error('Codex probe cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const deadline = setTimeout(() => {
      if (modelsResult !== undefined) finish(buildResult('timeout'));
      else fail(new Error('codex app-server model probe timed out'));
    }, CODEX_PROBE_TIMEOUT_MS);

    const buildResult = (reason: 'complete' | 'timeout' | 'closed'): ProbeOutput => {
      const models = modelsResult ?? [];
      const result = {
        models,
        ...(quotaResult && { quota: quotaResult }),
        ...(defaultServiceTier && { defaultServiceTier }),
      };
      if (authKind === 'local-login') return { ...result, signedIn: true };
      if (authKind === 'custom-provider') return result;
      if (authKind === 'signed-out') return { ...result, signedIn: false, error: 'Codex CLI is not signed in' };
      const error = accountError ?? (reason === 'timeout'
        ? 'Codex account status timed out before identity could be confirmed'
        : 'Codex app-server exited before account identity could be confirmed');
      return { ...result, available: false, error };
    };

    const maybeFinish = () => {
      if (settled || modelsResult === undefined) return;
      // Only optional quota and config data use the short grace period.
      // Identity and model discovery share one absolute deadline.
      if (accountDone && (optionalTimedOut || (quotaDone && configDone))) finish(buildResult('complete'));
    };

    child.on('error', err => fail(err));
    child.stdin.on('error', () => { /* handled via close */ });
    child.stderr.resume();
    child.on('close', () => {
      if (settled) return;
      if (modelsResult !== undefined) finish(buildResult('closed'));
      else fail(new Error('Codex app-server exited before listing models'));
    });

    child.stdout.on('data', chunk => {
      buffer += String(chunk);
      let idx = buffer.indexOf('\n');
      while (!settled && idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf('\n');
        if (!line) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (msg.id === 1) {
          if (initialized) continue;
          initialized = true;
          if (msg.error) {
            fail(new Error('Codex app-server initialization failed'));
            return;
          }
          try {
            child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
            child.stdin.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
            child.stdin.write(`${JSON.stringify({ id: 3, method: 'account/read', params: { refreshToken: false } })}\n`);
            child.stdin.write(`${JSON.stringify({ id: 4, method: 'account/rateLimits/read', params: {} })}\n`);
            child.stdin.write(`${JSON.stringify({ id: 5, method: 'config/read', params: {} })}\n`);
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        } else if (msg.id === 2) {
          if (modelsResult !== undefined) continue;
          if (msg.error) {
            fail(new Error('Codex model/list failed'));
            return;
          }
          modelsResult = parseCodexModelList(msg.result);
          // Stop waiting for optional data after this grace period, but keep any that arrives before identity.
          if (!quotaDone || !configDone) {
            optionalTimer = setTimeout(() => {
              optionalTimedOut = true;
              maybeFinish();
            }, CODEX_OPTIONAL_GRACE_MS);
          }
          maybeFinish();
        } else if (msg.id === 3) {
          if (accountDone) continue;
          accountDone = true;
          if (msg.error) {
            // Probe summaries also reach the Workbench and agent tools. Never
            // reflect the credential service's raw error or device-code data.
            authKind = 'unknown';
            accountError = 'Codex account identity could not be confirmed';
          } else if (typeof msg.result === 'object' && msg.result !== null) {
            const res = msg.result as { account?: unknown; requiresOpenaiAuth?: unknown };
            const account = res.account && typeof res.account === 'object' && !Array.isArray(res.account)
              ? res.account as { type?: unknown; email?: unknown } : undefined;
            if ((typeof account?.type === 'string' && account.type.trim()) ||
                (typeof account?.email === 'string' && account.email.trim())) {
              authKind = 'local-login';
            } else if (res.account == null && res.requiresOpenaiAuth === false) {
              authKind = 'custom-provider';
            } else if (res.account === null && res.requiresOpenaiAuth === true) {
              authKind = 'signed-out';
            } else {
              authKind = 'unknown';
              accountError = 'Codex account status did not confirm identity';
            }
          } else {
            authKind = 'unknown';
            accountError = 'Codex account status returned an invalid response';
          }
          maybeFinish();
        } else if (msg.id === 4) {
          if (quotaDone) continue;
          quotaDone = true;
          if (!msg.error && msg.result !== undefined) {
            quotaResult = parseCodexRateLimits(msg.result);
          }
          maybeFinish();
        } else if (msg.id === 5) {
          if (configDone) continue;
          configDone = true;
          if (!msg.error && msg.result !== undefined) {
            defaultServiceTier = readServiceTierFromConfigResult(msg.result);
          }
          maybeFinish();
        }
      }
    });

    try {
      child.stdin.write(`${JSON.stringify({
        id: 1,
        method: 'initialize',
        params: { clientInfo: CODEX_CLIENT_INFO },
      })}\n`);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function executeCodexTurn(
  request: LocalAgentExecutionRequest,
  managed?: CodexRpcExecutionRequest['managed'],
  confinement?: AgentConfinement,
): Promise<LocalAgentExecutionResult> {
  if (request.accountId !== managed?.accountId) throw new Error('Codex account unavailable');
  const bridge = request.capabilityBridge;
  const codexFallbackPrompt = request.fallbackHistoryPrompt
    ?? (request.fallbackHistoryContext
      ? `${request.fallbackHistoryContext}\n\n[Follow-up Request]\n${request.prompt}`
      : undefined);
  try {
    const outcome = await runCodexRpcTask({
      ...(managed && { managed, accountId: managed.accountId }),
      ...(confinement && { confinement }),
      ...(request.runId && { runId: request.runId }),
      ...(request.additionalReadRoots?.length && { additionalReadRoots: request.additionalReadRoots }),
      ...(request.hostFullAccess && { hostFullAccess: true }),
      ...(request.codexAutoReview && { codexAutoReview: true }),
      ...(request.nativeStorage && { nativeStorage: request.nativeStorage }),
      ...(request.inheritHostConfig !== undefined && { inheritHostConfig: request.inheritHostConfig }),
      ...(request.stateDir && { stateDir: request.stateDir }),
      ...(request.autoArchive && { autoArchive: true }),
      ...(request.hasQueuedPrompts && { hasQueuedPrompts: request.hasQueuedPrompts }),
      command: request.command,
      cliModel: request.cliModel,
      ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
      prompt: request.prompt,
      ...(request.sessionTitle && { sessionTitle: request.sessionTitle }),
      ...(request.images?.length ? { images: request.images } : {}),
      ...(request.systemInstructions ? { developerInstructions: request.systemInstructions } : {}),
      ...(request.policyUpdateNotice ? { policyUpdateNotice: request.policyUpdateNotice } : {}),
      ...(codexFallbackPrompt ? { fallbackHistoryPrompt: codexFallbackPrompt } : {}),
      ...(!request.fallbackHistoryPrompt && request.resolveFallbackHistory && {
        resolveFallbackHistory: async () => `${await request.resolveFallbackHistory!()}\n\n[Follow-up Request]\n${request.prompt}`,
      }),
      cwd: request.cwd,
      allowWrite: request.allowWrite,
      ...(request.coordinatorAnalysis && { coordinatorAnalysis: true }),
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
      ...(request.requireOriginalThread && { requireOriginalThread: true }),
      ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
      ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
      ...(request.modelSupportsFastTier !== undefined ? { modelSupportsFastTier: request.modelSupportsFastTier } : {}),
      ...(bridge ? { bridgeServerName: bridge.serverName, bridgeServerConfig: bridge.toCodexServerConfig() } : {}),
      ...(request.requiresMcpBridge ? { requireBridgeConnected: true } : {}),
      ...(request.onPromptSending ? { onPromptSending: request.onPromptSending } : {}),
      ...(request.onLiveControl ? { onHandleReady: handle => request.onLiveControl?.(handle) } : {}),
      ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    });
    const continuationMode: LocalAgentContinuationMode = outcome.continuationMode === 'resumed'
      ? 'resumed_thread'
      : outcome.continuationMode === 'restarted_with_history'
        ? 'restarted_with_history'
        : 'new_thread';
    return {
      response: outcome.response,
      durationMs: outcome.durationMs,
      threadId: outcome.threadId,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      continuationMode,
      fastApplied: outcome.fastApplied,
      ...(outcome.policyDenials && { policyDenials: outcome.policyDenials }),
      ...(request.systemInstructions ? { systemDelivery: 'developer_instructions' } : {}),
    };
  } finally {
    request.onLiveControl?.(undefined);
  }
}

export async function editCodexSession(rpc: CodexConnection, request: NativeSessionRequest): Promise<NativeSessionResult> {
  const { action, threadId, signal } = request;
  try {
    return await applyCodexEdit(rpc, request);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const unsupported = ('code' in error && error.code === -32601) ||
      /method[ -](?:not[ -]found|not supported)|unknown method|unsupported method/i.test(error.message);
    if (action === 'delete' || action === 'archive') {
      if (unsupported) return { status: 'unsupported' };
      if (/no rollout found|not found|does not exist|unknown thread|already deleted/i.test(error.message))
        return { status: 'already_missing' };
      if (action === 'archive' && /\b(?:already|is) archived\b/i.test(error.message)) return { status: 'archived' };
      if (/\b(?:active|busy|in use)\b/i.test(error.message)) return { status: 'busy' };
    }
    if ((action !== 'rename' && action !== 'sync') || !/\barchived\b/i.test(error.message)) throw error;
    signal.throwIfAborted();
    await rpc.call('thread/unarchive', { threadId });
    try { return await applyCodexEdit(rpc, request); }
    finally { await rpc.call('thread/archive', { threadId }); }
  }
}

async function applyCodexEdit(rpc: CodexConnection, request: NativeSessionRequest): Promise<NativeSessionResult> {
  const { threadId, action, name, signal } = request;
  signal.throwIfAborted();
  if (action === 'delete') {
    await rpc.call('thread/delete', { threadId });
    return { status: 'deleted' };
  }
  if (action === 'restore') {
    await rpc.call('thread/unarchive', { threadId });
    return {};
  }
  const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false }) as {
    thread?: { id: string; name?: string; status?: { type?: string } };
  };
  if (thread?.id !== threadId) throw new Error('Thread unavailable');
  if (thread.status?.type === 'active') throw new Error('Thread active');
  signal.throwIfAborted();
  if (action === 'archive') await rpc.call('thread/archive', { threadId });
  else if (action === 'sync' && thread.name?.trim()) return { name: thread.name };
  else if (name) await rpc.call('thread/name/set', { threadId, name });
  else throw new Error('Missing title');
  return {};
}

async function manageSession(request: NativeSessionRequest) {
  if (request.accountId !== undefined) throw new Error('Managed account required');
  request.signal.throwIfAborted();
  const rpc = connectCodex({ ...request, cwd: homedir(), maintenance: true,
    timeoutMs: 12_000 }, () => {});
  try { return await Promise.race([rpc.failure, rpc.initialize().then(() => editCodexSession(rpc, request))]); }
  finally { await rpc.close(); }
}

export function createCodexAdapter(
  stateDir?: string,
  checkIsolated?: () => void,
  inheritHostConfig?: () => boolean,
  confinement?: AgentConfinement,
): AgentAdapter {
  const buildManifest = () => ({
    ...BUILTIN_AGENT_MANIFESTS.codex,
    supportsAdditionalReadRoots: process.platform === 'linux' && confinement?.canConfine() === true,
  });
  return {
    get manifest() {
      return buildManifest();
    },
    requiresExecutable: true,
    async manageSession(request) {
      if (request.nativeStorage === 'isolated') checkIsolated?.();
      const inherit = request.inheritHostConfig ?? inheritHostConfig?.() ?? true;
      return manageSession({ ...request, inheritHostConfig: inherit, ...(stateDir && { stateDir }) });
    },
    async executeTurn(request) {
      if (request.nativeStorage === 'isolated') checkIsolated?.();
      const inherit = request.inheritHostConfig ?? inheritHostConfig?.() ?? true;
      return executeCodexTurn({ ...request, inheritHostConfig: inherit, ...(stateDir && { stateDir }) }, undefined, confinement);
    },
    async probe(entry, options) {
      options?.signal?.throwIfAborted();
      const manifest = buildManifest();
      let launch: ReturnType<typeof codexCliLaunch> | undefined;
      if (entry.enabled && options?.nativeStorage === 'isolated') {
        try {
          checkIsolated?.();
          const inherit = options.inheritHostConfig ?? inheritHostConfig?.() ?? true;
          launch = codexCliLaunch(stateDir ?? options.stateDir, undefined, inherit);
        } catch (err) {
          // An unsafe CLI directory must not suppress independently managed accounts.
          const { command } = resolveLocalAgentCommand(manifest.id, entry.command);
          const detail = err instanceof Error && err.message.trim() ? err.message.trim().slice(0, 200) : 'Isolated Codex home unavailable';
          return { manifest, id: manifest.id, label: manifest.label, enabled: entry.enabled, available: false,
            ...(command && { command }), models: [], probedAt: Date.now(), error: detail };
        }
      }
      return {
        ...await cliProbe(manifest.id, manifest.label, (command, signal) => probeCodexAppServer(command, signal, launch), launch?.env)(entry, options),
        manifest,
      };
    },
  };
}
