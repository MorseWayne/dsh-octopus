import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import type { NativeSessionRequest } from './types.ts';
import { connectCodex, type CodexConnection, runCodexRpcTask, type CodexRpcExecutionRequest } from '../dsh/local-agent-codex-rpc.ts';
import { parseCodexModelList, parseCodexRateLimits, type LocalAgentModelEntry, type LocalAgentQuotaInfo } from '../../core/local-agents.ts';
import type { LocalAgentContinuationMode } from '../dsh/local-agent-executor.ts';
import { cliProbe, envForLocalAgent, type ProbeOutput } from './cli.ts';

const CODEX_PROBE_TIMEOUT_MS = 12_000;
const CODEX_ACCOUNT_TIMEOUT_MS = 5_000;
const CODEX_OPTIONAL_GRACE_MS = 900;

type CodexAuthKind = 'local-login' | 'custom-provider' | 'signed-out' | 'unknown';

function readServiceTierFromConfigResult(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const cfg = (result as { config?: unknown }).config;
  if (!cfg || typeof cfg !== 'object') return undefined;
  const tier = (cfg as { service_tier?: unknown }).service_tier;
  return typeof tier === 'string' && tier.trim() ? tier.trim() : undefined;
}

async function probeCodexAppServer(command: string, signal?: AbortSignal): Promise<ProbeOutput> {
  signal?.throwIfAborted();
  return new Promise<ProbeOutput>((resolveProbe, rejectProbe) => {
    const child = spawn(command, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: envForLocalAgent('codex', command),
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
    let accountTimedOut = false;
    let optionalTimedOut = false;
    let accountTimer: ReturnType<typeof setTimeout> | undefined;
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
      clearTimeout(accountTimer);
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
      if (accountTimedOut) return finish(buildResult('timeout'));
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
          if (accountTimer || accountDone || accountTimedOut) continue;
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
            // A cold account/read can outlast the optional metadata window even with an instant model list.
            accountTimer = setTimeout(() => {
              accountTimedOut = true;
              maybeFinish();
            }, CODEX_ACCOUNT_TIMEOUT_MS);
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
          if (accountDone || accountTimedOut) continue;
          accountDone = true;
          clearTimeout(accountTimer);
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
        params: { clientInfo: { name: 'dsh_octopus', title: 'DSH Octopus', version: '2.4.0' } },
      })}\n`);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function executeCodexTurn(request: LocalAgentExecutionRequest, managed?: CodexRpcExecutionRequest['managed']): Promise<LocalAgentExecutionResult> {
  if (request.accountId !== managed?.accountId) throw new Error('Codex account unavailable');
  const bridge = request.capabilityBridge;
  const codexFallbackPrompt = request.fallbackHistoryPrompt
    ?? (request.fallbackHistoryContext
      ? `${request.fallbackHistoryContext}\n\n[Follow-up Request]\n${request.prompt}`
      : undefined);
  try {
    const outcome = await runCodexRpcTask({
      ...(managed && { managed, accountId: managed.accountId }),
      command: request.command,
      cliModel: request.cliModel,
      ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
      prompt: request.prompt,
      ...(request.sessionTitle && { sessionTitle: request.sessionTitle }),
      ...(request.images?.length ? { images: request.images } : {}),
      ...(request.systemInstructions ? { developerInstructions: request.systemInstructions } : {}),
      ...(request.policyUpdateNotice ? { policyUpdateNotice: request.policyUpdateNotice } : {}),
      ...(codexFallbackPrompt ? { fallbackHistoryPrompt: codexFallbackPrompt } : {}),
      cwd: request.cwd,
      allowWrite: request.allowWrite,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
      ...(request.requireOriginalThread && { requireOriginalThread: true }),
      ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
      ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
      ...(request.modelSupportsFastTier !== undefined ? { modelSupportsFastTier: request.modelSupportsFastTier } : {}),
      ...(bridge ? { bridgeServerName: bridge.serverName, bridgeServerConfig: bridge.toCodexServerConfig() } : {}),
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
      ...(request.systemInstructions ? { systemDelivery: 'developer_instructions' } : {}),
    };
  } finally {
    request.onLiveControl?.(undefined);
  }
}

export async function editCodexSession(rpc: CodexConnection, request: NativeSessionRequest) {
  const { threadId, action, name, signal } = request;
  signal.throwIfAborted();
  if (action === 'restore') {
    await rpc.call('thread/unarchive', { threadId });
    return {};
  }
  const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false }) as {
    thread?: { id: string; name?: string; status?: { type?: string } };
  };
  if (thread?.id !== threadId || thread.status?.type === 'active') throw new Error('Thread unavailable');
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
  const rpc = connectCodex({ command: request.command, signal: request.signal, cwd: homedir(), timeoutMs: 12_000 }, () => {});
  try { return await Promise.race([rpc.failure, rpc.initialize().then(() => editCodexSession(rpc, request))]); }
  finally { await rpc.close(); }
}

export function createCodexAdapter(): AgentAdapter {
  const manifest = BUILTIN_AGENT_MANIFESTS.codex;
  return { manifest, manageSession, requiresExecutable: true, probe: cliProbe(manifest.id, manifest.label, probeCodexAppServer), executeTurn: executeCodexTurn };
}
