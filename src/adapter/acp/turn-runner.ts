import { createAcpTranscript } from './transcript.ts';
import { AcpClient, AcpRpcError } from './client.ts';
import {
  acpPromptInput,
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpUsage,
  type SessionUpdatePayload,
} from './protocol.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { decideDelegatedPermission } from './delegated-policy.ts';
import type { AcpDelegatedTurnInput, AcpDelegatedTurnResult, AcpDialect } from './dialect.ts';
import { meetsMinimumVersion } from './version.ts';

function normalizeUsage(usage: AcpUsage | undefined): Record<string, number> | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const key of [
    'inputTokens',
    'cachedReadTokens',
    'cachedWriteTokens',
    'outputTokens',
    'thoughtTokens',
    'totalTokens',
  ] as const) {
    const val = usage[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
      out[key] = val;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Shared ACP delegated turn runner built on top of Layer 1 (`AgentConfinement`),
 * `AcpClient`, `decideDelegatedPermission`, and `createAcpTranscript`.
 */
const MAX_ANSWER_CHARS = 1024 * 1024;

// Redact high-confidence credential literals and control sequences from final ACP answers
// without corrupting normal code snippets (e.g. `code=0`, `state=ready`, `secret=blocked`).
function redactAnswerCredentials(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/https:\/\/(?:accounts\.google\.com\/|antigravity\.google\/oauth-callback\b)[^\s<>"']*/gi, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+:[^/\s@]+)@/gi, '$1***@')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/\bya29\.[0-9A-Za-z._-]+/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED]');
}

function isFallbackableSessionError(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return false;
  if (error.code === -32601 || error.code === -32602) return true;
  return /\b(?:not found|unsupported|unknown|missing|invalid|method|unimplemented)\b/i.test(error.message);
}

function appendBounded(current: string, chunk: string): string {
  if (!chunk || current.length >= MAX_ANSWER_CHARS) return current;
  const remaining = MAX_ANSWER_CHARS - current.length;
  return chunk.length <= remaining ? current + chunk : current + chunk.slice(0, remaining);
}

function mergeUsage(
  first: Record<string, number> | undefined,
  second: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!first) return second;
  if (!second) return first;
  const merged: Record<string, number> = { ...first };
  for (const [k, v] of Object.entries(second)) {
    merged[k] = (merged[k] ?? 0) + v;
  }
  return merged;
}

export async function runAcpDelegatedTurn(
  dialect: AcpDialect,
  confinement: AgentConfinement,
  input: AcpDelegatedTurnInput,
): Promise<AcpDelegatedTurnResult> {
  const startedAt = Date.now();
  input.signal.throwIfAborted();

  const launch = await dialect.buildLaunch(input);
  let client: AcpClient | undefined;
  let denialCount = 0;
  let lastDenial: { tool: string; reason: string } | undefined;
  let unsub: (() => void) | undefined;

  const onAbort = () => {
    client?.dispose();
  };
  input.signal.addEventListener('abort', onAbort, { once: true });

  try {
    const confined = await confinement.prepare(launch.command, launch.confinement, input.signal);
    input.signal.throwIfAborted();

    const [bin, ...args] = confined.argv;
    if (!bin) throw new Error(`${dialect.id} confined command is empty`);

    client = new AcpClient({
      bin,
      args,
      cwd: confined.cwd,
      env: launch.env,
      label: dialect.id,
      defaultTimeoutMs: input.timeoutMs,
      clientInfo: dialect.clientInfo ?? { name: 'octopus', version: '3' },
      onPermission: req => {
        const decision = decideDelegatedPermission(req, {
          mode: input.mode,
          approvalPolicy: input.approvalMode ?? 'auto',
          workspaceRoot: launch.confinement.workspaceRoot,
          additionalReadRoots: input.additionalReadRoots,
          bridgeServerName: input.bridgeServerName,
          bridgeTools: input.bridgeTools,
          stateDir: launch.confinement.stateDir,
        });
        if (decision.denied) {
          denialCount += 1;
          lastDenial = decision.denied;
          input.onPolicyDenial?.({
            sequence: denialCount,
            tool: decision.denied.tool,
            reason: decision.denied.reason,
          });
        }
        return decision.result;
      },
    });
    client.start();

    const init = await client.initialize();
    input.signal.throwIfAborted();

    if (init.protocolVersion !== 1) {
      throw new Error(`${dialect.id} ACP protocol version ${String(init.protocolVersion)} unsupported`);
    }
    const cliVersion = init.agentInfo?.version;
    if (dialect.minimumVersion && !meetsMinimumVersion(cliVersion, dialect.minimumVersion)) {
      throw new Error(
        `${dialect.id} CLI version ${cliVersion ?? 'unknown'} is below minimum ${dialect.minimumVersion}`,
      );
    }
    dialect.verifyHandshake?.(init, input);

    const httpMcp = supportsMcpHttp(init);
    const mcpServers = input.mcpServers ? input.mcpServers(httpMcp) : [];

    let threadId = input.resumeThreadId;
    let resumedVia: 'load' | 'resume' | undefined;
    let sessionResult;

    if (threadId) {
      const canLoad = supportsSessionLoad(init);
      const canResume = supportsSessionResume(init);
      if (canLoad) {
        try {
          resumedVia = 'load';
          sessionResult = await client.sessionLoad({ sessionId: threadId, cwd: confined.cwd, mcpServers });
        } catch (loadErr) {
          if (canResume && !input.signal.aborted && isFallbackableSessionError(loadErr)) {
            resumedVia = 'resume';
            sessionResult = await client.sessionResume({ sessionId: threadId, cwd: confined.cwd, mcpServers });
          } else {
            throw loadErr;
          }
        }
      } else if (canResume) {
        resumedVia = 'resume';
        sessionResult = await client.sessionResume({ sessionId: threadId, cwd: confined.cwd, mcpServers });
      } else {
        throw new Error(`${dialect.id} does not support session load or resume`);
      }
      if (sessionResult.sessionId) threadId = sessionResult.sessionId;
    } else {
      sessionResult = await client.sessionNew({ cwd: confined.cwd, mcpServers });
      threadId = sessionResult.sessionId;
    }

    if (!threadId) throw new Error(`${dialect.id} did not return a sessionId`);
    input.signal.throwIfAborted();

    await dialect.configureSession?.(client, threadId, sessionResult, input);
    input.signal.throwIfAborted();

    input.onSessionReady?.(threadId, cliVersion);

    const transcript = createAcpTranscript({
      turnIndex: input.turnIndex ?? 1,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });

    let answer = '';
    let activeMessageId: string | undefined;
    let promptActive = false;

    const handleUpdate = (update: SessionUpdatePayload) => {
      if (!promptActive) return;
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const content = (update as { content?: { type?: string; text?: string } }).content;
        if (content?.type === 'text' && typeof content.text === 'string') {
          const rawMsgId = (update as Record<string, unknown>).messageId;
          const msgId = typeof rawMsgId === 'string' ? rawMsgId : undefined;
          if (msgId && activeMessageId !== msgId) {
            answer = '';
            activeMessageId = msgId;
          }
          answer = appendBounded(answer, content.text);
          transcript.update(update as Record<string, unknown>);
        }
      } else if (kind === 'agent_thought_chunk' || kind === 'tool_call' || kind === 'tool_call_update') {
        if (kind === 'tool_call') {
          // Discard pre-tool narration when a new tool call starts; ignore late tool_call_update frames
          // so async completion updates cannot wipe out a final answer already streaming.
          answer = '';
          activeMessageId = undefined;
        }
        transcript.update(update as Record<string, unknown>);
      }
    };

    unsub = client.onSessionUpdate(threadId, handleUpdate);

    const activeClient = client;
    const activeThread = threadId;
    input.onLiveControl?.({
      async interrupt() {
        try {
          activeClient.sessionCancel(activeThread);
        } catch { /* ignore */ }
      },
    });

    promptActive = true;
    const promptBlocks = acpPromptInput(input.prompt, input.images);
    let promptResult = await client.sessionPrompt(
      { sessionId: threadId, prompt: promptBlocks },
      input.timeoutMs,
    );
    promptActive = false;
    transcript.finishText();

    let usage = normalizeUsage(promptResult.usage);

    // Some ACP peers (e.g. OpenCode 2.5.1) end the current prompt with `stopReason: 'cancelled'`
    // after a host `reject_once` decision. Run one bounded recovery prompt so the agent can report
    // completed work and the policy denial instead of aborting the entire turn.
    if (
      (promptResult.stopReason === 'cancelled' || !answer.trim()) &&
      denialCount > 0 &&
      lastDenial &&
      !input.signal.aborted
    ) {
      const remainingMs = Math.max(5_000, input.timeoutMs - (Date.now() - startedAt));
      answer = '';
      activeMessageId = undefined;
      promptActive = true;
      promptResult = await client.sessionPrompt(
        {
          sessionId: threadId,
          prompt: [
            {
              type: 'text',
              text: `[System notice] The earlier tool denial (${lastDenial.tool}: ${lastDenial.reason}) ended that step. Do not retry the blocked action. Summarize your completed work and report the policy denial concisely.`,
            },
          ],
        },
        remainingMs,
      );
      promptActive = false;
      transcript.finishText();
      usage = mergeUsage(usage, normalizeUsage(promptResult.usage));
    }

    if (promptResult.stopReason === 'cancelled') {
      throw new Error(`${dialect.id} turn cancelled`);
    }
    const trimmed = redactAnswerCredentials(answer.trim());
    if (!trimmed) {
      throw new Error(`${dialect.id} completed without a final text answer (stopReason=${promptResult.stopReason})`);
    }

    return {
      response: trimmed,
      threadId,
      ...(cliVersion ? { cliVersion } : {}),
      ...(resumedVia ? { resumedVia } : {}),
      ...(usage ? { usage } : {}),
      policyDenials: denialCount,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (dialect.mapError) throw dialect.mapError(error, input.signal);
    input.signal.throwIfAborted();
    throw error;
  } finally {
    input.signal.removeEventListener('abort', onAbort);
    input.onLiveControl?.(undefined);
    unsub?.();
    client?.dispose();
    await launch.cleanup?.().catch(() => {});
  }
}
