import { mergeUsage, normalizeUsage } from './usage.ts';
import { createAcpTranscript } from './transcript.ts';
import { AcpClient, AcpRpcError } from './client.ts';
import {
  acpPromptInput,
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type SessionUpdatePayload,
} from './protocol.ts';
import type { LocalPendingQuestion } from '../../core/local-turn-receipt.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { decideDelegatedPermission } from './delegated-policy.ts';
import type { AcpDelegatedTurnInput, AcpDelegatedTurnResult, AcpDialect } from './dialect.ts';
import { meetsMinimumVersion } from './version.ts';

/**
 * Shared ACP delegated turn runner built on top of Layer 1 (`AgentConfinement`),
 * `AcpClient`, `decideDelegatedPermission`, and `createAcpTranscript`.
 */
export const MAX_ANSWER_CHARS = 1024 * 1024;
const ANSWER_TRUNCATION_MARKER = `\n\n[Output truncated at ${MAX_ANSWER_CHARS.toLocaleString('en-US')} characters]`;

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isRfc3986SchemeChar(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

/**
 * Linear-time O(N) URL userinfo redactor anchored on `://`.
 * Walks backward over RFC 3986 scheme chars (`[A-Za-z0-9+.-]`, verifying leading `[A-Za-z]`)
 * so Markdown punctuation like `_https://user:pass@host_` is redacted cleanly with zero ReDoS.
 */
function redactUrlCredentials(text: string): string {
  let sep = text.indexOf('://');
  if (sep === -1) return text;
  let out = '';
  let copiedUntil = 0;
  while (sep !== -1) {
    let schemeStart = sep;
    while (schemeStart > copiedUntil && isRfc3986SchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart--;
    }
    while (schemeStart < sep && !isAsciiAlpha(text.charCodeAt(schemeStart))) {
      schemeStart++;
    }
    const authorityStart = sep + 3;
    let scanEnd = authorityStart;
    let atIndex = -1;
    if (schemeStart < sep) {
      while (scanEnd < text.length) {
        const ch = text[scanEnd]!;
        if (ch === '/' || ch === '?' || ch === '#' || /\s/.test(ch)) break;
        if (ch === '@') atIndex = scanEnd;
        scanEnd++;
      }
    }
    if (atIndex > authorityStart) {
      out += text.slice(copiedUntil, authorityStart) + '[REDACTED]';
      copiedUntil = atIndex;
      sep = text.indexOf('://', atIndex + 1);
    } else {
      sep = text.indexOf('://', Math.max(authorityStart, scanEnd - 1));
    }
  }
  if (copiedUntil === 0) return text;
  return out + text.slice(copiedUntil);
}

// Redact high-confidence credential literals and control sequences from final ACP answers
// without corrupting normal code snippets (e.g. `code=0`, `state=ready`, `secret=blocked`).
function redactAnswerCredentials(raw: string): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/https:\/\/(?:accounts\.google\.com\/|antigravity\.google\/oauth-callback\b)[^\s<>"']*/gi, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]');
  return redactUrlCredentials(stripped)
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

function appendBounded(current: string, chunk: string): { text: string; truncated: boolean } {
  if (!chunk) return { text: current, truncated: false };
  if (current.length >= MAX_ANSWER_CHARS) return { text: current, truncated: true };
  const remaining = MAX_ANSWER_CHARS - current.length;
  if (chunk.length <= remaining) return { text: current + chunk, truncated: false };
  return { text: current + chunk.slice(0, remaining), truncated: true };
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
  let pendingQuestion: LocalPendingQuestion | undefined;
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
      ...(dialect.clientInfo ? { clientInfo: dialect.clientInfo } : {}),
      onPermission: req => {
        const decision = decideDelegatedPermission(req, {
          mode: input.mode,
          approvalPolicy: input.approvalMode ?? 'auto',
          workspaceRoot: launch.confinement.workspaceRoot,
          additionalReadRoots: input.additionalReadRoots,
          bridgeServerName: input.bridgeServerName,
          bridgeTools: input.bridgeTools,
          stateDir: launch.confinement.stateDir,
          agyStorageDir: launch.confinement.agyStorageDir,
          accountHomes: launch.confinement.accountHomes,
          hostHome: launch.confinement.hostHome,
          ...(input.hostFullAccess ? { hostFullAccess: true } : {}),
        });
        if (decision.interaction) {
          pendingQuestion = {
            question: decision.interaction.question,
            ...(decision.interaction.options?.length ? { options: [...decision.interaction.options] } : {}),
            source: 'acp_interaction',
            askedAt: Date.now(),
          };
          return decision.result;
        }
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
    let pendingMessageSeparator = false;
    let answerTruncated = false;
    let promptActive = false;

    const emitTruncationWarning = () => {
      if (answerTruncated) return;
      answerTruncated = true;
      const summary = `${dialect.id} answer exceeded ${MAX_ANSWER_CHARS.toLocaleString('en-US')} characters and was truncated`;
      const detail = 'Remaining answer text was dropped to stay within the ACP response limit.';
      input.onEvent?.({
        kind: 'phase',
        summary,
        detail,
        transcript: {
          id: `acp-truncated-t${input.turnIndex ?? 1}`,
          kind: 'status',
          at: Date.now(),
          title: summary,
          detail,
          tone: 'warning',
        },
      });
    };

    const appendAnswer = (chunk: string) => {
      if (!chunk) return;
      const toAppend = pendingMessageSeparator ? `\n\n${chunk}` : chunk;
      pendingMessageSeparator = false;
      const next = appendBounded(answer, toAppend);
      answer = next.text;
      if (next.truncated) {
        emitTruncationWarning();
      }
    };

    const handleUpdate = (update: SessionUpdatePayload) => {
      if (!promptActive) return;
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const content = (update as { content?: { type?: string; text?: string } }).content;
        if (content?.type === 'text' && typeof content.text === 'string') {
          if (content.text.length === 0) return;
          const rawMsgId = (update as Record<string, unknown>).messageId;
          const msgId = typeof rawMsgId === 'string' ? rawMsgId : undefined;
          if (msgId && activeMessageId !== msgId) {
            if (answer.length > 0) pendingMessageSeparator = true;
            activeMessageId = msgId;
          }
          appendAnswer(content.text);
          transcript.update(update as Record<string, unknown>);
        }
      } else if (kind === 'usage_update' || kind === 'agent_thought_chunk' || kind === 'tool_call' || kind === 'tool_call_update') {
        if (kind === 'tool_call') {
          // Discard pre-tool narration when a new tool call starts; ignore late tool_call_update frames
          // so async completion updates cannot wipe out a final answer already streaming.
          answer = '';
          activeMessageId = undefined;
          pendingMessageSeparator = false;
          answerTruncated = false;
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

    const promptBlocks = acpPromptInput(input.prompt, input.images);
    input.signal.throwIfAborted();
    input.onPromptSending?.();
    promptActive = true;
    let promptResult = await client.sessionPrompt(
      { sessionId: threadId, prompt: promptBlocks },
      input.timeoutMs,
    );
    promptActive = false;
    transcript.finishText();

    let usage = normalizeUsage(promptResult.usage);
    const publishUsage = () => {
      if (usage) input.onEvent?.({ kind: 'meta', summary: 'ACP token usage', usageOnly: true, usage });
    };
    publishUsage();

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
      pendingMessageSeparator = false;
      answerTruncated = false;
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
      publishUsage();
    }

    if (promptResult.stopReason === 'cancelled' && !pendingQuestion) {
      throw new Error(`${dialect.id} turn cancelled`);
    }
    let trimmed = redactAnswerCredentials(answer.trim());
    if (!trimmed && pendingQuestion) {
      trimmed = redactAnswerCredentials(
        `Awaiting coordinator reply: ${pendingQuestion.question}` +
        (pendingQuestion.options?.length ? `\nOptions: ${pendingQuestion.options.join(' | ')}` : ''),
      );
    }
    if (trimmed.length > MAX_ANSWER_CHARS) {
      emitTruncationWarning();
    }
    if (answerTruncated) {
      const bodyLimit = MAX_ANSWER_CHARS - ANSWER_TRUNCATION_MARKER.length;
      let body = trimmed.length > bodyLimit ? trimmed.slice(0, bodyLimit) : trimmed;
      if (body.length > 0 && /[\uD800-\uDBFF]/.test(body[body.length - 1]!)) {
        body = body.slice(0, -1);
      }
      trimmed = body + ANSWER_TRUNCATION_MARKER;
    }
    if (!trimmed) {
      throw new Error(`${dialect.id} completed without a final text answer (stopReason=${promptResult.stopReason})`);
    }

    return {
      response: trimmed,
      threadId,
      ...(cliVersion ? { cliVersion } : {}),
      ...(resumedVia ? { resumedVia } : {}),
      ...(usage ? { usage } : {}),
      ...(pendingQuestion ? { pendingQuestion } : {}),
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
