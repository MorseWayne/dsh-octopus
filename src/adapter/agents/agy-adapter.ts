import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runAgyAcpTurn } from '../dsh/local-agent-acp.ts';
import { parseAgyModelsOutput, parseAgyUsageOutput, type LocalAgentModelEntry, type LocalAgentQuotaInfo } from '../../core/local-agents.ts';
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
  const bridge = request.capabilityBridge;
  const agyFallbackPrefix = request.fallbackHistoryContext ?? request.fallbackHistoryPrompt;
  const outcome = await runAgyAcpTurn({
    command: request.command,
    cliModel: request.cliModel,
    ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
    prompt: request.prompt,
    ...(request.systemInstructions ? { systemInstructions: request.systemInstructions } : {}),
    ...(agyFallbackPrefix ? { fallbackHistoryPrompt: agyFallbackPrefix } : {}),
    cwd: request.cwd,
    allowWrite: request.allowWrite,
    agyPermissionReview: request.agyPermissionReview === true,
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
    durationMs: outcome.durationMs,
    ...(outcome.threadId ? { threadId: outcome.threadId } : {}),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
    continuationMode: outcome.continuationMode,
    ...(outcome.systemDelivery ? { systemDelivery: outcome.systemDelivery } : {}),
  };
}

export function createLegacyAgyAdapter(): AgentAdapter {
  const manifest = BUILTIN_AGENT_MANIFESTS.agy;
  return { manifest, probe: cliProbe(manifest.id, manifest.label, probeAgyModels), executeTurn };
}
