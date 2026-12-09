import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { safeSlice } from "../../core/local-agent-runs.js";
import { runAgyAcpTurn } from "./local-agent-acp.js";
import { runCodexRpcTask } from "./local-agent-codex-rpc.js";
import { envForLocalAgent } from "./local-agent-discovery.js";
const MAX_STDERR_CHARS = 16 * 1024;
// Protocol limits (UTF-16 code units), independent of transcript clipping.
const MAX_PROTOCOL_LINE_CHARS = 16 * 1024 * 1024;
const MAX_RESULT_CHARS = 8 * 1024 * 1024;
const MAX_MESSAGE_PREVIEW_CHARS = 16 * 1024;
const MAX_AGY_THINKING_CHARS = 24_000;
const MAX_TOOL_TEXT_CHARS = 12_000;
const KILL_GRACE_MS = 3_000;
const KILL_CLOSE_MS = 2_000;
function safeSliceTail(value, maxChars) {
    if (maxChars <= 0)
        return '';
    if (value.length <= maxChars)
        return value;
    let start = value.length - maxChars;
    const code = value.charCodeAt(start);
    // Low surrogate (0xDC00–0xDFFF) at the start would become an orphan.
    if (code >= 0xdc00 && code <= 0xdfff)
        start += 1;
    return value.slice(start);
}
function appendBounded(current, chunk, limit) {
    const combined = current + chunk;
    if (combined.length > limit) {
        return { value: safeSliceTail(combined, limit), truncated: true };
    }
    return { value: combined, truncated: false };
}
function sendSignalToChild(child, signal) {
    if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        try {
            process.kill(-child.pid, signal);
            return;
        }
        catch { /* fall back to direct child kill */ }
    }
    try {
        child.kill(signal);
    }
    catch { /* ignore */ }
}
function firstLine(value, maxChars = 140) {
    const line = safeSlice(value.trimStart(), maxChars + 1).split('\n', 1)[0].trimEnd();
    return line.length > maxChars ? `${safeSlice(line, maxChars - 1)}…` : line;
}
function clipText(value, maxChars = MAX_TOOL_TEXT_CHARS) {
    const normalized = value.replace(/\r\n/g, '\n');
    if (normalized.length <= maxChars)
        return normalized;
    return `${safeSlice(normalized, maxChars)}\n… (truncated ${normalized.length - maxChars} chars)`;
}
function formatStructuredPayload(value, maxChars = MAX_TOOL_TEXT_CHARS) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed ? clipText(trimmed, maxChars) : undefined;
    }
    try {
        const serialized = JSON.stringify(value, null, 2);
        return serialized ? clipText(serialized, maxChars) : undefined;
    }
    catch {
        return clipText(String(value), maxChars);
    }
}
function summarizeToolParameters(toolName, params) {
    if (!params || typeof params !== 'object' || Array.isArray(params))
        return undefined;
    const record = params;
    const preferredKeys = [
        'Path', 'path', 'file_path', 'AbsolutePath', 'TargetFile', 'DirectoryPath',
        'CommandLine', 'command', 'Query', 'query', 'Pattern', 'pattern', 'Url', 'url', 'SearchPath',
    ];
    for (const key of preferredKeys) {
        const val = record[key];
        if (typeof val === 'string' && val.trim()) {
            return firstLine(val, 120);
        }
    }
    for (const val of Object.values(record)) {
        if (typeof val === 'string' && val.trim()) {
            return firstLine(val, 100);
        }
    }
    return toolName ? undefined : undefined;
}
export function buildCodexExecArgs(request) {
    if (request.resumeThreadId) {
        return [
            'exec',
            'resume',
            '--model', request.cliModel,
            ...(request.cliEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(request.cliEffort)}`] : []),
            '-c', `sandbox_mode=${JSON.stringify(request.allowWrite ? 'workspace-write' : 'read-only')}`,
            '--skip-git-repo-check',
            '--json',
            request.resumeThreadId,
            '-',
        ];
    }
    return [
        'exec',
        '--model', request.cliModel,
        ...(request.cliEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(request.cliEffort)}`] : []),
        '--sandbox', request.allowWrite ? 'workspace-write' : 'read-only',
        '--skip-git-repo-check',
        '--json',
        '-C', request.cwd,
        '-',
    ];
}
const AGY_READ_ONLY_DENY_RULES = [
    'write_file(*)',
    'unsandboxed(*)',
    'mcp(*)',
    'execute_url(*)',
    'download_url(*)',
    'command(rm)',
    'command(mv)',
    'command(cp)',
    'command(touch)',
    'command(mkdir)',
    'command(rmdir)',
    'command(chmod)',
    'command(chown)',
    'command(ln)',
    'command(tee)',
    'command(truncate)',
    'command(dd)',
    'command(install)',
    'command(git add)',
    'command(git commit)',
    'command(git push)',
    'command(git checkout)',
    'command(git switch)',
    'command(git reset)',
    'command(git revert)',
    'command(git clean)',
    'command(git merge)',
    'command(git rebase)',
    'command(git cherry-pick)',
    'command(git stash)',
    'command(git apply)',
    'command(git am)',
    'command(git pull)',
    'command(npm install)',
    'command(npm ci)',
    'command(pnpm install)',
    'command(pnpm add)',
    'command(yarn add)',
    'command(yarn install)',
];
export function buildAgyReadOnlySettings() {
    return {
        agentMode: '',
        toolPermission: 'proceed-in-sandbox',
        enableTerminalSandbox: true,
        allowNonWorkspaceAccess: false,
        disableSlashCommands: true,
        permissions: {
            deny: [...AGY_READ_ONLY_DENY_RULES],
        },
    };
}
export function buildAgyStreamInput(prompt) {
    return `${JSON.stringify({
        event: 'user',
        message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    })}\n`;
}
export function buildAgyPrintArgs(request) {
    return [
        ...(request.resumeThreadId ? ['--resume', request.resumeThreadId] : []),
        '--print=',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--model', request.cliModel,
        ...(request.cliEffort ? ['--effort', request.cliEffort] : []),
        ...(request.allowWrite
            ? ['--mode', 'accept-edits', '--dangerously-skip-permissions', '--disable-slash-commands']
            : ['--sandbox', '--disable-slash-commands', '--settings', JSON.stringify(buildAgyReadOnlySettings())]),
    ];
}
export function parseCodexStreamLine(rawLine) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{'))
        return undefined;
    let event;
    try {
        event = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    return codexStreamEvent(event);
}
function codexStreamEvent(event) {
    const now = Date.now();
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'thread.started' && typeof event.thread_id === 'string') {
        return {
            kind: 'phase',
            summary: 'Codex session initialized',
            threadId: event.thread_id,
            transcript: {
                id: 'codex-init',
                kind: 'status',
                at: now,
                title: 'Codex session initialized',
                detail: `thread: ${event.thread_id}`,
                tone: 'info',
            },
        };
    }
    if (type === 'turn.started') {
        return { kind: 'phase', summary: 'Codex turn started' };
    }
    if ((type === 'item.started' || type === 'item.updated' || type === 'item.completed') && typeof event.item === 'object' && event.item !== null) {
        const item = event.item;
        const itemType = typeof item.type === 'string' ? item.type : '';
        const itemId = typeof item.id === 'string' && item.id ? `codex-${item.id}` : `codex-${itemType}-${now}`;
        const isCompleted = type === 'item.completed';
        const verb = isCompleted ? 'Done' : 'Running';
        if (itemType === 'reasoning') {
            const fullText = typeof item.text === 'string' ? item.text.trim() : '';
            const preview = fullText ? firstLine(fullText) : '';
            if (!fullText && type === 'item.started') {
                return {
                    kind: 'thinking',
                    summary: 'Thinking…',
                    transcript: {
                        id: itemId,
                        kind: 'thinking',
                        startedAt: now,
                        updatedAt: now,
                        text: '',
                        streaming: true,
                    },
                };
            }
            if (!fullText)
                return undefined;
            return {
                kind: 'thinking',
                summary: `Thinking: ${preview}`,
                detail: clipText(fullText, 600),
                transcript: {
                    id: itemId,
                    kind: 'thinking',
                    startedAt: now,
                    updatedAt: now,
                    text: clipText(fullText, 24_000),
                    streaming: !isCompleted,
                },
            };
        }
        if (itemType === 'command_execution') {
            const fullCmd = typeof item.command === 'string' ? item.command.trim() : 'command';
            const cmdPreview = firstLine(fullCmd, 110);
            const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
            const suffix = isCompleted && exitCode !== undefined ? ` (exit ${exitCode})` : '';
            const rawOutput = typeof item.aggregated_output === 'string' && item.aggregated_output.trim()
                ? clipText(item.aggregated_output.trim())
                : undefined;
            const status = !isCompleted
                ? 'running'
                : exitCode !== undefined && exitCode !== 0
                    ? 'failed'
                    : 'completed';
            return {
                kind: 'tool',
                summary: `${verb} command: ${cmdPreview}${suffix}`,
                ...(rawOutput ? { detail: rawOutput.slice(0, 400) } : {}),
                transcript: {
                    id: itemId,
                    kind: 'tool',
                    startedAt: now,
                    updatedAt: now,
                    toolName: 'bash',
                    title: 'Shell command',
                    summary: cmdPreview,
                    command: clipText(fullCmd, 2000),
                    ...(rawOutput ? { output: rawOutput } : {}),
                    ...(exitCode !== undefined ? { exitCode } : {}),
                    status,
                },
            };
        }
        if (itemType === 'file_change') {
            const changes = Array.isArray(item.changes) ? item.changes : [];
            const lines = [];
            const paths = [];
            for (const change of changes) {
                if (!change || typeof change !== 'object')
                    continue;
                const c = change;
                if (typeof c.path === 'string' && c.path) {
                    paths.push(c.path);
                    lines.push(`${typeof c.kind === 'string' ? `[${c.kind}] ` : ''}${c.path}`);
                }
            }
            const summary = paths.length > 0 ? paths.slice(0, 4).join(', ') : 'Workspace file changes';
            return {
                kind: 'tool',
                summary: paths.length > 0 ? `File change: ${summary}` : 'File change',
                transcript: {
                    id: itemId,
                    kind: 'tool',
                    startedAt: now,
                    updatedAt: now,
                    toolName: 'file_change',
                    title: 'File changes',
                    summary,
                    ...(lines.length > 0 ? { output: clipText(lines.join('\n')) } : {}),
                    status: isCompleted ? 'completed' : 'running',
                },
            };
        }
        if (itemType === 'mcp_tool_call') {
            const tool = typeof item.tool === 'string' ? item.tool : (typeof item.name === 'string' ? item.name : 'mcp');
            const server = typeof item.server === 'string' ? item.server : '';
            const display = server ? `${server}/${tool}` : tool;
            const input = formatStructuredPayload(item.arguments);
            const output = formatStructuredPayload(item.result ?? item.error);
            const argSummary = summarizeToolParameters(display, item.arguments);
            const failed = Boolean(item.error) || item.status === 'failed';
            return {
                kind: 'tool',
                summary: `${verb} tool: ${display}`,
                transcript: {
                    id: itemId,
                    kind: 'tool',
                    startedAt: now,
                    updatedAt: now,
                    toolName: display,
                    title: display,
                    ...(argSummary ? { summary: argSummary } : {}),
                    ...(input ? { input } : {}),
                    ...(output ? { output } : {}),
                    status: !isCompleted ? 'running' : failed ? 'failed' : 'completed',
                },
            };
        }
        if (itemType === 'web_search') {
            const query = typeof item.query === 'string' ? item.query.trim() : '';
            return {
                kind: 'tool',
                summary: query ? `Web search: ${firstLine(query, 100)}` : 'Web search',
                transcript: {
                    id: itemId,
                    kind: 'tool',
                    startedAt: now,
                    updatedAt: now,
                    toolName: 'web_search',
                    title: 'Web search',
                    ...(query ? { summary: firstLine(query, 120), input: clipText(query) } : {}),
                    status: isCompleted ? 'completed' : 'running',
                },
            };
        }
        if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
            const fullText = item.text.trimEnd();
            const preview = firstLine(fullText, 140);
            return {
                kind: 'message',
                summary: isCompleted ? `Message: ${preview}` : `Streaming: ${preview}`,
                detail: fullText.slice(0, 450),
                transcript: {
                    id: itemId,
                    kind: 'message',
                    startedAt: now,
                    updatedAt: now,
                    text: clipText(fullText, MAX_MESSAGE_PREVIEW_CHARS),
                    streaming: !isCompleted,
                },
            };
        }
    }
    if (type === 'turn.completed') {
        const usage = typeof event.usage === 'object' && event.usage !== null
            ? event.usage
            : undefined;
        return { kind: 'phase', summary: 'Codex turn completed', ...(usage ? { usage } : {}) };
    }
    if (type === 'error' && typeof event.message === 'string') {
        return {
            kind: 'error',
            summary: firstLine(event.message),
            transcript: {
                id: `codex-error-${now}`,
                kind: 'status',
                at: now,
                title: 'Codex error',
                detail: clipText(event.message),
                tone: 'error',
            },
        };
    }
    if (type === 'turn.failed') {
        const err = event.error;
        const message = typeof err?.message === 'string' ? err.message : 'Codex turn failed';
        return {
            kind: 'error',
            summary: firstLine(message),
            transcript: {
                id: `codex-failed-${now}`,
                kind: 'status',
                at: now,
                title: 'Codex turn failed',
                detail: clipText(message),
                tone: 'error',
            },
        };
    }
    return undefined;
}
export function createAgyStreamParserState() {
    return {
        buffersByStep: new Map(),
        thinkingByStep: new Map(),
        lastMessageEmitAt: 0,
    };
}
export function parseAgyStreamLine(rawLine, state) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{'))
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    return agyStreamEvent(parsed, state);
}
function agyStreamEvent(parsed, state) {
    const now = Date.now();
    const eventName = typeof parsed.event === 'string' ? parsed.event : '';
    if (eventName === 'init') {
        const convId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : undefined;
        return {
            kind: 'phase',
            summary: 'AGY session initialized',
            ...(convId ? { threadId: convId } : {}),
            transcript: {
                id: 'agy-init',
                kind: 'status',
                at: now,
                title: 'AGY session initialized',
                ...(convId ? { detail: `conversation: ${convId}` } : {}),
                tone: 'info',
            },
        };
    }
    if (eventName === 'step_update' && typeof parsed.step_update === 'object' && parsed.step_update !== null) {
        const step = parsed.step_update;
        const stepIndex = typeof step.step_index === 'number' ? step.step_index : 0;
        const stepType = typeof step.step_type === 'string' ? step.step_type : '';
        const stepState = typeof step.state === 'string' ? step.state : '';
        const textDelta = typeof step.text_delta === 'string' ? step.text_delta : '';
        const thinkingDelta = typeof step.thinking_delta === 'string'
            ? step.thinking_delta
            : typeof step.thought === 'string'
                ? step.thought
                : typeof step.thinking === 'string'
                    ? step.thinking
                    : '';
        const durationMs = typeof step.duration_seconds === 'number' && Number.isFinite(step.duration_seconds)
            ? Math.round(step.duration_seconds * 1000)
            : undefined;
        const usage = typeof step.usage === 'object' && step.usage !== null
            ? step.usage
            : undefined;
        if (stepType === 'user_input' || stepType === 'system_message')
            return undefined;
        if (thinkingDelta) {
            const prev = state.thinkingByStep.get(stepIndex) ?? '';
            const next = prev.length >= MAX_AGY_THINKING_CHARS
                ? prev
                : safeSlice(prev + thinkingDelta, MAX_AGY_THINKING_CHARS);
            state.thinkingByStep.set(stepIndex, next);
            const preview = firstLine(next, 120);
            return {
                kind: 'thinking',
                summary: preview ? `Thinking: ${preview}` : 'Thinking…',
                ...(usage ? { usage } : {}),
                transcript: {
                    id: `agy-think-${stepIndex}`,
                    kind: 'thinking',
                    startedAt: now,
                    updatedAt: now,
                    text: clipText(next, MAX_AGY_THINKING_CHARS),
                    streaming: stepState !== 'DONE',
                    ...(durationMs !== undefined ? { durationMs } : {}),
                },
            };
        }
        if (stepType === 'agent_response') {
            if (textDelta) {
                const prevStep = state.buffersByStep.get(stepIndex) ?? '';
                const nextStep = prevStep.length >= MAX_MESSAGE_PREVIEW_CHARS
                    ? prevStep
                    : safeSlice(prevStep + textDelta, MAX_MESSAGE_PREVIEW_CHARS);
                state.buffersByStep.set(stepIndex, nextStep);
            }
            const stepText = state.buffersByStep.get(stepIndex) ?? '';
            if (!stepText.trim()) {
                // AGY emits an `agent_response` DONE step with `thinking_tokens` when it plans tool calls without prose.
                const thinkingTokens = typeof usage?.thinking_tokens === 'number' ? usage.thinking_tokens : 0;
                if (stepState === 'DONE' && (thinkingTokens > 0 || (durationMs ?? 0) >= 500)) {
                    const summary = thinkingTokens > 0
                        ? `Planned next step (${thinkingTokens} thinking tokens)`
                        : 'Planned next step';
                    return {
                        kind: 'thinking',
                        summary,
                        ...(usage ? { usage } : {}),
                        transcript: {
                            id: `agy-plan-${stepIndex}`,
                            kind: 'thinking',
                            startedAt: now,
                            updatedAt: now,
                            title: summary,
                            text: '',
                            streaming: false,
                            ...(durationMs !== undefined ? { durationMs } : {}),
                        },
                    };
                }
                return usage ? { kind: 'phase', summary: 'Thinking…', usage } : undefined;
            }
            const shouldEmit = stepState === 'DONE' || now - state.lastMessageEmitAt >= 300;
            if (!shouldEmit)
                return undefined;
            state.lastMessageEmitAt = now;
            const preview = firstLine(stepText, 140) || 'Drafting response…';
            return {
                kind: 'message',
                summary: stepState === 'DONE' ? `Message: ${preview}` : `Streaming: ${preview}`,
                detail: stepText.trim().slice(0, 450),
                ...(usage ? { usage } : {}),
                transcript: {
                    id: `agy-msg-${stepIndex}`,
                    kind: 'message',
                    startedAt: now,
                    updatedAt: now,
                    text: stepText.trimEnd(),
                    streaming: stepState !== 'DONE',
                    ...(durationMs !== undefined ? { durationMs } : {}),
                },
            };
        }
        if (stepType.includes('think') || stepType.includes('reason') || stepType.includes('thought')) {
            const prev = state.thinkingByStep.get(stepIndex) ?? '';
            const next = textDelta ? safeSlice(prev + textDelta, MAX_AGY_THINKING_CHARS) : prev;
            if (textDelta)
                state.thinkingByStep.set(stepIndex, next);
            const preview = next ? firstLine(next, 120) : '';
            return {
                kind: 'thinking',
                summary: preview ? `Thinking: ${preview}` : `Thinking (${stepState || 'ACTIVE'})`,
                ...(usage ? { usage } : {}),
                transcript: {
                    id: `agy-think-${stepIndex}`,
                    kind: 'thinking',
                    startedAt: now,
                    updatedAt: now,
                    text: clipText(next, 24_000),
                    streaming: stepState !== 'DONE',
                    ...(durationMs !== undefined ? { durationMs } : {}),
                },
            };
        }
        if (stepType) {
            const toolInfo = typeof step.tool_info === 'object' && step.tool_info !== null
                ? step.tool_info
                : undefined;
            const toolName = typeof toolInfo?.name === 'string'
                ? toolInfo.name
                : typeof step.tool_name === 'string'
                    ? step.tool_name
                    : typeof step.name === 'string'
                        ? step.name
                        : stepType;
            const params = toolInfo?.parameters ?? step.parameters ?? step.arguments;
            const paramSummary = summarizeToolParameters(toolName, params);
            const input = formatStructuredPayload(params);
            const errorPayload = toolInfo?.error ?? step.error;
            const output = formatStructuredPayload(toolInfo?.output ?? step.output ?? errorPayload ?? (textDelta || undefined));
            const upperState = stepState.toUpperCase();
            const status = upperState === 'ERROR' || upperState === 'FAILED'
                ? 'failed'
                : upperState === 'DONE' || upperState === 'COMPLETED'
                    ? 'completed'
                    : 'running';
            const stateLabel = stepState ? ` (${stepState.toLowerCase()})` : '';
            const summary = paramSummary ? `${toolName}: ${paramSummary}` : `Step ${toolName}${stateLabel}`;
            return {
                kind: 'tool',
                summary,
                ...(output ? { detail: output.slice(0, 400) } : {}),
                ...(usage ? { usage } : {}),
                transcript: {
                    id: `agy-step-${stepIndex}`,
                    kind: 'tool',
                    startedAt: now,
                    updatedAt: now,
                    toolName,
                    title: toolName,
                    ...(paramSummary ? { summary: paramSummary } : {}),
                    ...(input ? { input } : {}),
                    ...(output ? { output } : {}),
                    ...(durationMs !== undefined ? { durationMs } : {}),
                    status,
                },
            };
        }
    }
    if (eventName === 'error') {
        const errText = extractErrorText(parsed.error) ?? extractErrorText(parsed.message) ?? 'AGY reported an error';
        return {
            kind: 'error',
            summary: firstLine(errText),
            transcript: {
                id: `agy-error-${now}`,
                kind: 'status',
                at: now,
                title: 'AGY error',
                detail: clipText(errText),
                tone: 'error',
            },
        };
    }
    if (eventName === 'result' && typeof parsed.result === 'object' && parsed.result !== null) {
        const result = parsed.result;
        const status = typeof result.status === 'string' ? result.status : '';
        const convId = typeof result.conversation_id === 'string' ? result.conversation_id : undefined;
        const usage = typeof result.usage === 'object' && result.usage !== null
            ? result.usage
            : undefined;
        const resultError = extractErrorText(result.error);
        if (resultError) {
            return {
                kind: 'error',
                summary: firstLine(resultError),
                ...(convId ? { threadId: convId } : {}),
                transcript: {
                    id: `agy-error-${now}`,
                    kind: 'status',
                    at: now,
                    title: 'AGY error',
                    detail: clipText(resultError),
                    tone: 'error',
                },
            };
        }
        return {
            kind: 'phase',
            summary: status && status !== 'SUCCESS' ? `AGY finished (${status})` : 'AGY turn completed',
            ...(convId ? { threadId: convId } : {}),
            ...(usage ? { usage } : {}),
        };
    }
    return undefined;
}
const MAX_ERROR_EXTRACT_DEPTH = 16;
const MAX_ERROR_EXTRACT_VISITS = 64;
const BLANK_LINE = /\r?\n[ \t]*\r?\n/;
const AGY_GOOGLE_RPC_ERROR = /^\u26a0 (?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::(?: |$|\r?\n)|$)/;
const AGY_EXECUTOR_OR_REQUEST_ERROR = /^\u26a0 (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):(?: |$|\r?\n)|request failed with empty body \(code [45]\d{2}\)$)/;
const AGY_NETWORK_ISSUE_NOTICE = '\u26a0 There was a network issue connecting to the server, please try again.';
function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function extractErrorText(root) {
    const stack = [{ value: root, depth: 0 }];
    const visited = new Set();
    while (stack.length > 0) {
        const { value, depth } = stack.pop();
        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed)
                return trimmed;
            continue;
        }
        if (depth >= MAX_ERROR_EXTRACT_DEPTH || visited.size >= MAX_ERROR_EXTRACT_VISITS)
            continue;
        const rec = object(value);
        if (!rec || visited.has(rec))
            continue;
        visited.add(rec);
        // Reverse priority so message is inspected before error, then detail.
        if (rec.detail !== undefined)
            stack.push({ value: rec.detail, depth: depth + 1 });
        if (rec.error !== undefined)
            stack.push({ value: rec.error, depth: depth + 1 });
        if (rec.message !== undefined)
            stack.push({ value: rec.message, depth: depth + 1 });
    }
    return undefined;
}
function isAgyProviderFailureNotice(text) {
    const notice = text.trim();
    if (!notice.startsWith('\u26a0 ') || BLANK_LINE.test(notice))
        return false;
    return notice === AGY_NETWORK_ISSUE_NOTICE
        || AGY_GOOGLE_RPC_ERROR.test(notice)
        || AGY_EXECUTOR_OR_REQUEST_ERROR.test(notice);
}
function checkResultSize(length) {
    if (length > MAX_RESULT_CHARS)
        throw new Error(`Local agent response exceeds ${MAX_RESULT_CHARS} UTF-16 code units; no partial result returned`);
}
/** Only protocol answer fields can populate the result; UI/log events are lossy. */
class FinalOutput {
    data = {};
    deltas = '';
    deltasStepIndex;
    deltasSettled = false;
    streamError;
    lastStepWasTool = false;
    lastStepFailedTool;
    deniedActions = [];
    consume(agent, record) {
        if (agent === 'codex') {
            const item = object(record.item);
            if (record.type === 'thread.started' && typeof record.thread_id === 'string')
                this.data.threadId = record.thread_id;
            const usage = object(record.usage);
            if (record.type === 'turn.completed' && usage)
                this.data.usage = usage;
            if (record.type === 'error')
                this.data.error = typeof record.message === 'string' && record.message.trim() ? record.message : 'Codex reported an error';
            if (record.type === 'turn.failed') {
                const msg = object(record.error)?.message;
                this.data.error = typeof msg === 'string' && msg.trim() ? msg : 'Codex turn failed';
            }
            if (item?.type === 'agent_message' && (record.type === 'item.started' || record.type === 'item.updated' || record.type === 'item.completed')) {
                // A prior draft must not stand in for a newer, unfinished assistant item.
                delete this.data.response;
                if (record.type === 'item.completed')
                    this.setResponse(item.text);
            }
            return;
        }
        if (record.event === 'init')
            this.agyMeta(record);
        if (record.event === 'error') {
            this.streamError = extractErrorText(record.error) ?? extractErrorText(record.message) ?? 'AGY reported an error';
        }
        const step = object(record.step_update);
        if (record.event === 'step_update' && step) {
            this.agyMeta(step);
            const stepType = typeof step.step_type === 'string' ? step.step_type : '';
            const stepState = typeof step.state === 'string' ? step.state.toUpperCase() : '';
            if (stepType === 'agent_response') {
                const stepIndex = typeof step.step_index === 'number' ? step.step_index : undefined;
                if (stepIndex !== undefined && this.deltasStepIndex !== undefined && stepIndex !== this.deltasStepIndex) {
                    this.deltas = '';
                }
                if (stepIndex !== undefined)
                    this.deltasStepIndex = stepIndex;
                if (typeof step.text_delta === 'string') {
                    checkResultSize(this.deltas.length + step.text_delta.length);
                    this.deltas += step.text_delta;
                    if (step.text_delta.trim()) {
                        this.lastStepWasTool = false;
                        this.lastStepFailedTool = undefined;
                    }
                }
                this.deltasSettled = stepState === 'DONE';
            }
            else if (stepType
                && stepType !== 'user_input'
                && stepType !== 'system_message'
                && !stepType.includes('think')
                && !stepType.includes('reason')
                && !stepType.includes('thought')) {
                this.lastStepWasTool = true;
                if (stepState === 'ERROR' || stepState === 'FAILED') {
                    const toolInfo = object(step.tool_info);
                    const name = typeof toolInfo?.name === 'string'
                        ? toolInfo.name
                        : typeof step.tool_name === 'string'
                            ? step.tool_name
                            : typeof step.name === 'string'
                                ? step.name
                                : stepType;
                    const detail = extractErrorText(toolInfo?.error)
                        ?? extractErrorText(step.error)
                        ?? extractErrorText(toolInfo?.output)
                        ?? extractErrorText(step.output);
                    this.lastStepFailedTool = { name, ...(detail ? { detail } : {}) };
                }
                else if (stepState === 'DONE' || stepState === 'COMPLETED') {
                    this.lastStepFailedTool = undefined;
                }
            }
        }
        // Older AGY emits a standalone result object instead of the stream wrapper.
        const legacyResult = record.event === undefined && record.type === undefined && typeof record.status === 'string';
        const result = record.event === 'result' ? object(record.result) : legacyResult ? record : undefined;
        if (result) {
            this.agyMeta(result);
            const resultError = extractErrorText(result.error);
            if (resultError)
                this.data.error = resultError;
            else if (typeof result.status === 'string' && result.status && result.status !== 'SUCCESS') {
                const detail = extractErrorText(result.message) ?? this.streamError;
                this.data.error = detail ? `AGY exited with status ${result.status}: ${detail}` : `AGY exited with status ${result.status}`;
            }
            this.deltasSettled = true;
            if (Array.isArray(result.denied_actions)) {
                const labels = [];
                for (const item of result.denied_actions) {
                    const rec = object(item);
                    if (!rec)
                        continue;
                    const action = typeof rec.action === 'string' && rec.action.trim() ? rec.action.trim() : '';
                    const display = typeof rec.display_name === 'string' && rec.display_name.trim() ? rec.display_name.trim() : '';
                    const label = action && display && action !== display ? `${action} (${display})` : (action || display);
                    if (label)
                        labels.push(label);
                }
                if (labels.length > 0)
                    this.deniedActions = labels;
            }
            this.setResponse(result.response);
        }
    }
    setResponse(value) {
        if (typeof value !== 'string')
            return;
        checkResultSize(value.length);
        if (value.trim())
            this.data.response = value;
    }
    agyMeta(record) {
        if (typeof record.conversation_id === 'string')
            this.data.threadId = record.conversation_id;
        const usage = object(record.usage);
        if (usage)
            this.data.usage = usage;
    }
    get() {
        if (this.data.error)
            return { ...this.data };
        const response = this.data.response !== undefined
            ? this.data.response
            : (this.deltasSettled && this.deltas.trim() ? this.deltas : undefined);
        if (this.lastStepFailedTool) {
            const { name, detail } = this.lastStepFailedTool;
            const reason = `AGY ended immediately after tool "${name}" failed without a final response${detail ? `: ${firstLine(detail, 240)}` : ''}`;
            return {
                ...(this.data.threadId !== undefined ? { threadId: this.data.threadId } : {}),
                ...(this.data.usage !== undefined ? { usage: this.data.usage } : {}),
                error: reason,
            };
        }
        if (this.deniedActions.length > 0 && (response === undefined || this.lastStepWasTool)) {
            return {
                ...(this.data.threadId !== undefined ? { threadId: this.data.threadId } : {}),
                ...(this.data.usage !== undefined ? { usage: this.data.usage } : {}),
                error: `AGY headless run was blocked by permission policy (denied actions: ${this.deniedActions.join(', ')})`,
            };
        }
        if (response !== undefined && isAgyProviderFailureNotice(response)) {
            return {
                ...(this.data.threadId !== undefined ? { threadId: this.data.threadId } : {}),
                ...(this.data.usage !== undefined ? { usage: this.data.usage } : {}),
                error: response.trim().replace(/^\u26a0\s*/, ''),
            };
        }
        if (response === undefined && this.streamError) {
            return { ...this.data, error: this.streamError };
        }
        return response !== undefined ? { ...this.data, response } : { ...this.data };
    }
}
function decodeProtocolLine(raw) {
    if (raw.length > MAX_PROTOCOL_LINE_CHARS)
        throw new Error(`Local agent protocol line exceeds ${MAX_PROTOCOL_LINE_CHARS} UTF-16 code units`);
    if (!raw.trimStart().startsWith('{'))
        return undefined; // Ignore banners, never use them as a reply.
    try {
        return object(JSON.parse(raw));
    }
    catch {
        throw new Error('Malformed local agent JSON record; no partial result returned');
    }
}
function parseJsonOutput(agent, stdout) {
    const capture = new FinalOutput();
    try {
        for (const line of stdout.split('\n')) {
            const record = decodeProtocolLine(line);
            if (record)
                capture.consume(agent, record);
        }
    }
    catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
    }
    return capture.get();
}
export function parseCodexExecJsonl(stdout) { return parseJsonOutput('codex', stdout); }
export function parseAgyJsonOutput(stdout) {
    const parsed = parseJsonOutput('agy', stdout);
    // Keep the old helper's display normalization; the executor returns the exact body.
    if (parsed.response !== undefined)
        parsed.response = parsed.response.trimEnd();
    return parsed;
}
export async function runLocalAgentTask(request) {
    const startedAt = Date.now();
    const isCodex = request.agent === 'codex';
    const args = isCodex ? buildCodexExecArgs(request) : buildAgyPrintArgs(request);
    return new Promise((resolveRun, rejectRun) => {
        if (request.signal.aborted) {
            rejectRun(new Error(`Local agent ${request.agent} execution cancelled before start`));
            return;
        }
        const child = spawn(request.command, args, {
            cwd: request.cwd,
            env: envForLocalAgent(request.agent, request.command),
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
            windowsHide: true,
        });
        // Invalid/truncated UTF-8 must not silently turn into replacement characters
        // inside an otherwise parseable final answer. Stderr is diagnostic only.
        const stdoutDecoder = new TextDecoder('utf-8', { fatal: true });
        const stderrDecoder = new StringDecoder('utf8');
        let stderr = '';
        let chunks = [];
        let lineLength = 0;
        let settled = false;
        let closed = false;
        let stopping;
        let killTimer;
        let closeTimer;
        const capture = new FinalOutput();
        const turnPrefix = (request.turnIndex ?? 1) > 1 ? `t${request.turnIndex}-` : '';
        const agyState = createAgyStreamParserState();
        const emitLine = (line) => {
            const record = decodeProtocolLine(line);
            if (!record)
                return;
            capture.consume(request.agent, record);
            if (!request.onEvent)
                return;
            const evt = isCodex ? codexStreamEvent(record) : agyStreamEvent(record, agyState);
            if (!evt)
                return;
            const normalizedEvt = turnPrefix && evt.transcript
                ? { ...evt, transcript: { ...evt.transcript, id: `${turnPrefix}${evt.transcript.id}` } }
                : evt;
            try {
                request.onEvent(normalizedEvt);
            }
            catch { /* observer errors must not break execution */ }
        };
        const cleanup = () => {
            clearTimeout(timer);
            clearTimeout(killTimer);
            clearTimeout(closeTimer);
            request.signal.removeEventListener('abort', onAbort);
        };
        const stop = (err) => {
            if (settled || stopping)
                return;
            stopping = err;
            clearTimeout(timer);
            if (closed)
                return; // The close handler reports errors in the trailing frame.
            sendSignalToChild(child, 'SIGTERM');
            killTimer = setTimeout(() => {
                sendSignalToChild(child, 'SIGKILL');
                closeTimer = setTimeout(() => {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    child.stdin?.destroy();
                    child.unref();
                    rejectRun(new Error(`${err.message}; could not confirm CLI close after forced termination`));
                }, KILL_CLOSE_MS);
            }, KILL_GRACE_MS);
        };
        const onAbort = () => stop(new Error(`Local agent ${request.agent} execution cancelled`));
        request.signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
            stop(new Error(`Local agent ${request.agent} execution timed out after ${Math.round(request.timeoutMs / 1000)}s`));
        }, request.timeoutMs);
        // Keep whole frames, not a rolling tail (which can silently drop a JSON prefix).
        // Join once per record rather than flattening the partial line on every pipe read.
        const consume = (text, eof = false) => {
            try {
                let start = 0;
                while (start < text.length && !stopping) {
                    const nl = text.indexOf('\n', start);
                    const end = nl < 0 ? text.length : nl;
                    lineLength += end - start;
                    if (lineLength > MAX_PROTOCOL_LINE_CHARS)
                        throw new Error(`Local agent protocol line exceeds ${MAX_PROTOCOL_LINE_CHARS} UTF-16 code units`);
                    if (end > start)
                        chunks.push(text.slice(start, end));
                    if (nl < 0)
                        break;
                    emitLine(chunks.join(''));
                    chunks = [];
                    lineLength = 0;
                    start = nl + 1;
                }
                if (eof && lineLength && !stopping)
                    emitLine(chunks.join(''));
            }
            catch (err) {
                stop(err instanceof Error ? err : new Error(String(err)));
            }
        };
        child.on('error', err => stop(new Error(`Failed to launch ${request.agent} CLI: ${err.message}`)));
        child.stdout?.on('error', err => stop(new Error(`Failed reading CLI stdout: ${err.message}`)));
        child.stderr?.on('error', err => stop(new Error(`Failed reading CLI stderr: ${err.message}`)));
        const readStdout = (chunk) => {
            if (settled || stopping)
                return;
            try {
                const text = typeof chunk === 'string' ? chunk : stdoutDecoder.decode(chunk, { stream: chunk !== undefined });
                consume(text, chunk === undefined);
            }
            catch {
                stop(new Error('Invalid UTF-8 on CLI stdout; no partial result returned'));
            }
        };
        child.stdout?.on('data', (chunk) => {
            readStdout(chunk);
        });
        child.stderr?.on('data', (chunk) => {
            if (settled || stopping)
                return;
            const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
            stderr = appendBounded(stderr, text, MAX_STDERR_CHARS).value;
        });
        if (child.stdin) {
            child.stdin.on('error', () => { });
            child.stdin.end(isCodex ? request.prompt : buildAgyStreamInput(request.prompt));
        }
        child.on('close', (code, sig) => {
            if (settled)
                return;
            closed = true;
            readStdout();
            const trailingStderr = stderrDecoder.end();
            if (trailingStderr) {
                stderr = appendBounded(stderr, trailingStderr, MAX_STDERR_CHARS).value;
            }
            settled = true;
            cleanup();
            if (stopping) {
                // A POSIX grandchild can ignore TERM and close its own stdio, so close
                // alone need not mean that every member of our private group exited.
                if (process.platform !== 'win32' && child.pid) {
                    try {
                        process.kill(-child.pid, 'SIGKILL');
                    }
                    catch { /* group already gone */ }
                }
                rejectRun(stopping);
                return;
            }
            const durationMs = Date.now() - startedAt;
            const parsed = capture.get();
            const resolvedThreadId = parsed.threadId ?? request.resumeThreadId;
            const resolvedUsage = parsed.usage;
            if (parsed.error) {
                rejectRun(new Error(`Local agent ${request.agent} failed: ${parsed.error}`));
                return;
            }
            if (code !== 0) {
                const detail = stderr.trim().split(/\r?\n/).slice(-6).join(' | ');
                rejectRun(new Error(`Local agent ${request.agent} exited with ${sig ? `signal ${sig}` : `code ${code}`}${detail ? `: ${safeSlice(detail, 400)}` : ''}`));
                return;
            }
            const resolvedResponse = parsed.response;
            if (resolvedResponse === undefined) {
                rejectRun(new Error(`Local agent ${request.agent} completed without a text response`));
                return;
            }
            resolveRun({
                response: resolvedResponse,
                durationMs,
                ...(resolvedThreadId !== undefined ? { threadId: resolvedThreadId } : {}),
                ...(resolvedUsage !== undefined ? { usage: resolvedUsage } : {}),
            });
        });
    });
}
/**
 * Structured protocol executor driving Codex via `codex app-server` and Antigravity via `agy acp`,
 * supporting per-run DSH loopback MCP capability bridging, Codex Fast Mode (`priority`/`default`),
 * fine-grained read-only/worktree sandboxing, live steering, and transparent resume continuation.
 */
export async function runStructuredLocalAgentTask(request) {
    if (request.agent === 'codex') {
        const bridge = request.capabilityBridge;
        const codexFallbackPrompt = request.fallbackHistoryPrompt
            ?? (request.fallbackHistoryContext
                ? `${request.fallbackHistoryContext}\n\n[Follow-up Request]\n${request.prompt}`
                : undefined);
        try {
            const outcome = await runCodexRpcTask({
                command: request.command,
                cliModel: request.cliModel,
                ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
                prompt: request.prompt,
                ...(request.systemInstructions ? { developerInstructions: request.systemInstructions } : {}),
                ...(request.policyUpdateNotice ? { policyUpdateNotice: request.policyUpdateNotice } : {}),
                ...(codexFallbackPrompt ? { fallbackHistoryPrompt: codexFallbackPrompt } : {}),
                cwd: request.cwd,
                allowWrite: request.allowWrite,
                timeoutMs: request.timeoutMs,
                signal: request.signal,
                ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
                ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
                ...(request.fastMode !== undefined ? { fastMode: request.fastMode } : {}),
                ...(request.modelSupportsFastTier !== undefined ? { modelSupportsFastTier: request.modelSupportsFastTier } : {}),
                ...(bridge ? { bridgeServerName: bridge.serverName, bridgeServerConfig: bridge.toCodexServerConfig() } : {}),
                ...(request.onLiveControl ? { onHandleReady: handle => request.onLiveControl?.(handle) } : {}),
                ...(request.onEvent ? { onEvent: request.onEvent } : {}),
            });
            const continuationMode = outcome.continuationMode === 'resumed'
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
        }
        finally {
            request.onLiveControl?.(undefined);
        }
    }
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
//# sourceMappingURL=local-agent-executor.js.map