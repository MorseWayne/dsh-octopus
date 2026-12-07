import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { safeSlice } from "../../core/local-agent-runs.js";
import { envWithBinaryDir } from "./local-agent-discovery.js";
const MAX_STDERR_CHARS = 16 * 1024;
const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
const MAX_LINE_REMAINDER_CHARS = 256 * 1024;
const MAX_AGY_STEP_TEXT_CHARS = 256 * 1024;
const MAX_AGY_THINKING_CHARS = 24_000;
const MAX_TOOL_TEXT_CHARS = 12_000;
const KILL_GRACE_MS = 3_000;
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
function terminateChild(child) {
    // On Unix detached process groups, grandchildren can remain alive even after the
    // direct child exits (holding stdout open), so always signal the group.
    const canKillGroup = process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0;
    if (!canKillGroup && (child.exitCode !== null || child.signalCode !== null))
        return;
    sendSignalToChild(child, 'SIGTERM');
    const timer = setTimeout(() => {
        if (canKillGroup || (child.exitCode === null && child.signalCode === null)) {
            sendSignalToChild(child, 'SIGKILL');
        }
    }, KILL_GRACE_MS);
    timer.unref();
}
function firstLine(value, maxChars = 140) {
    const line = value.replace(/\r\n/g, '\n').split('\n').map(s => s.trim()).find(Boolean) ?? '';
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
export function buildAgyPrintArgs(request) {
    return [
        ...(request.resumeThreadId ? ['--resume', request.resumeThreadId] : []),
        '--output-format', 'stream-json',
        '--model', request.cliModel,
        ...(request.cliEffort ? ['--effort', request.cliEffort] : []),
        ...(request.allowWrite
            ? ['--mode', 'accept-edits', '--dangerously-skip-permissions']
            : ['--mode', 'plan', '--sandbox']),
        `--print=${request.prompt}`,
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
                    ...(lines.length > 0 ? { output: lines.join('\n') } : {}),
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
                    ...(query ? { summary: firstLine(query, 120), input: query } : {}),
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
                    text: fullText,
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
                detail: event.message,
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
                detail: message,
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
        if (stepType === 'user_input')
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
                const nextStep = prevStep.length >= MAX_AGY_STEP_TEXT_CHARS
                    ? prevStep
                    : safeSlice(prevStep + textDelta, MAX_AGY_STEP_TEXT_CHARS);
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
            const next = textDelta ? prev + textDelta : prev;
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
            const output = formatStructuredPayload(toolInfo?.output ?? step.output ?? (textDelta || undefined));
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
    if (eventName === 'result' && typeof parsed.result === 'object' && parsed.result !== null) {
        const result = parsed.result;
        const status = typeof result.status === 'string' ? result.status : '';
        const convId = typeof result.conversation_id === 'string' ? result.conversation_id : undefined;
        const usage = typeof result.usage === 'object' && result.usage !== null
            ? result.usage
            : undefined;
        if (typeof result.error === 'string' && result.error.trim()) {
            return {
                kind: 'error',
                summary: firstLine(result.error),
                ...(convId ? { threadId: convId } : {}),
                transcript: {
                    id: `agy-error-${now}`,
                    kind: 'status',
                    at: now,
                    title: 'AGY error',
                    detail: result.error,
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
export function parseCodexExecJsonl(stdout) {
    let threadId;
    let lastMessage;
    let usage;
    let errorMessage;
    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{'))
            continue;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
            threadId = event.thread_id;
        }
        else if (event.type === 'item.completed' && typeof event.item === 'object' && event.item !== null) {
            const item = event.item;
            if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
                lastMessage = item.text;
            }
        }
        else if (event.type === 'turn.completed' && typeof event.usage === 'object' && event.usage !== null) {
            usage = event.usage;
        }
        else if (event.type === 'error' && typeof event.message === 'string') {
            errorMessage = event.message;
        }
        else if (event.type === 'turn.failed') {
            const err = event.error;
            errorMessage = typeof err?.message === 'string' ? err.message : 'Codex turn failed';
        }
    }
    return {
        ...(lastMessage !== undefined ? { response: lastMessage } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    };
}
export function parseAgyJsonOutput(stdout) {
    const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let streamedResponse = '';
    let streamedThreadId;
    let streamedUsage;
    for (const candidate of lines) {
        if (!candidate.startsWith('{'))
            continue;
        let parsed;
        try {
            parsed = JSON.parse(candidate);
        }
        catch {
            continue;
        }
        if (parsed.event === 'init' && typeof parsed.conversation_id === 'string') {
            streamedThreadId = parsed.conversation_id;
        }
        else if (parsed.event === 'step_update' && typeof parsed.step_update === 'object' && parsed.step_update !== null) {
            const step = parsed.step_update;
            if (typeof step.conversation_id === 'string')
                streamedThreadId = step.conversation_id;
            if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
                streamedResponse += step.text_delta;
            }
            if (typeof step.usage === 'object' && step.usage !== null) {
                streamedUsage = step.usage;
            }
        }
        else if (parsed.event === 'result' && typeof parsed.result === 'object' && parsed.result !== null) {
            const res = parsed.result;
            const status = typeof res.status === 'string' ? res.status : '';
            const response = typeof res.response === 'string'
                ? res.response.trimEnd()
                : streamedResponse ? streamedResponse.trimEnd() : undefined;
            const threadId = typeof res.conversation_id === 'string' ? res.conversation_id : streamedThreadId;
            const usage = typeof res.usage === 'object' && res.usage !== null
                ? res.usage
                : streamedUsage;
            const error = typeof res.error === 'string' && res.error.trim()
                ? res.error.trim()
                : status && status !== 'SUCCESS' ? `AGY exited with status ${status}` : undefined;
            return {
                ...(response !== undefined ? { response } : {}),
                ...(threadId !== undefined ? { threadId } : {}),
                ...(usage !== undefined ? { usage } : {}),
                ...(error !== undefined ? { error } : {}),
            };
        }
    }
    for (let i = lines.length - 1; i >= 0; i--) {
        const candidate = lines[i];
        if (!candidate.startsWith('{'))
            continue;
        try {
            const parsed = JSON.parse(candidate);
            if (typeof parsed.status === 'string' || typeof parsed.response === 'string') {
                const status = typeof parsed.status === 'string' ? parsed.status : '';
                const response = typeof parsed.response === 'string' ? parsed.response.trimEnd() : undefined;
                const threadId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : undefined;
                const usage = typeof parsed.usage === 'object' && parsed.usage !== null ? parsed.usage : undefined;
                const error = typeof parsed.error === 'string' && parsed.error.trim()
                    ? parsed.error.trim()
                    : status && status !== 'SUCCESS' ? `AGY exited with status ${status}` : undefined;
                return {
                    ...(response !== undefined ? { response } : {}),
                    ...(threadId !== undefined ? { threadId } : {}),
                    ...(usage !== undefined ? { usage } : {}),
                    ...(error !== undefined ? { error } : {}),
                };
            }
        }
        catch { /* try previous line */ }
    }
    if (streamedResponse.trim()) {
        return {
            response: streamedResponse.trimEnd(),
            ...(streamedThreadId ? { threadId: streamedThreadId } : {}),
            ...(streamedUsage ? { usage: streamedUsage } : {}),
        };
    }
    return {};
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
            env: envWithBinaryDir(request.command),
            stdio: [isCodex ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
            windowsHide: true,
        });
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let stdout = '';
        let stderr = '';
        let stdoutTruncated = false;
        let lineRemainder = '';
        let settled = false;
        let timedOut = false;
        let streamedFinalResponse;
        let streamedThreadId;
        let streamedUsage;
        const turnPrefix = (request.turnIndex ?? 1) > 1 ? `t${request.turnIndex}-` : '';
        const agyState = createAgyStreamParserState();
        const emitLine = (line) => {
            if (settled)
                return;
            const evt = isCodex ? parseCodexStreamLine(line) : parseAgyStreamLine(line, agyState);
            if (!evt)
                return;
            if (evt.threadId)
                streamedThreadId = evt.threadId;
            if (evt.usage)
                streamedUsage = evt.usage;
            const normalizedEvt = turnPrefix && evt.transcript
                ? { ...evt, transcript: { ...evt.transcript, id: `${turnPrefix}${evt.transcript.id}` } }
                : evt;
            if (normalizedEvt.transcript?.kind === 'message' && normalizedEvt.transcript.text.trim()) {
                streamedFinalResponse = normalizedEvt.transcript.text;
            }
            if (!request.onEvent)
                return;
            try {
                request.onEvent(normalizedEvt);
            }
            catch { /* observer errors must not break execution */ }
        };
        const cleanup = () => {
            clearTimeout(timer);
            request.signal.removeEventListener('abort', onAbort);
        };
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            terminateChild(child);
            rejectRun(err);
        };
        const onAbort = () => fail(new Error(`Local agent ${request.agent} execution cancelled`));
        request.signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
            timedOut = true;
            fail(new Error(`Local agent ${request.agent} execution timed out after ${Math.round(request.timeoutMs / 1000)}s`));
        }, request.timeoutMs);
        child.on('error', err => fail(new Error(`Failed to launch ${request.agent} CLI: ${err.message}`)));
        child.stdout?.on('data', (chunk) => {
            if (settled)
                return;
            const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
            const next = appendBounded(stdout, text, MAX_STDOUT_CHARS);
            stdout = next.value;
            if (next.truncated)
                stdoutTruncated = true;
            const combined = lineRemainder + text;
            const parts = combined.split(/\r?\n/);
            const tail = parts.pop() ?? '';
            lineRemainder = tail.length > MAX_LINE_REMAINDER_CHARS
                ? safeSliceTail(tail, MAX_LINE_REMAINDER_CHARS)
                : tail;
            for (const line of parts)
                emitLine(line);
        });
        child.stderr?.on('data', (chunk) => {
            if (settled)
                return;
            const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
            stderr = appendBounded(stderr, text, MAX_STDERR_CHARS).value;
        });
        if (isCodex && child.stdin) {
            child.stdin.on('error', () => { });
            child.stdin.end(request.prompt);
        }
        child.on('close', (code, sig) => {
            if (settled)
                return;
            const trailingStdout = stdoutDecoder.end();
            const trailingStderr = stderrDecoder.end();
            if (trailingStdout) {
                const next = appendBounded(stdout, trailingStdout, MAX_STDOUT_CHARS);
                stdout = next.value;
                if (next.truncated)
                    stdoutTruncated = true;
                lineRemainder = appendBounded(lineRemainder, trailingStdout, MAX_LINE_REMAINDER_CHARS).value;
            }
            if (trailingStderr) {
                stderr = appendBounded(stderr, trailingStderr, MAX_STDERR_CHARS).value;
            }
            if (lineRemainder.trim())
                emitLine(lineRemainder);
            settled = true;
            cleanup();
            const durationMs = Date.now() - startedAt;
            const parsed = isCodex ? parseCodexExecJsonl(stdout) : parseAgyJsonOutput(stdout);
            const resolvedThreadId = parsed.threadId ?? streamedThreadId ?? request.resumeThreadId;
            const resolvedUsage = parsed.usage ?? streamedUsage;
            if (parsed.error) {
                rejectRun(new Error(`Local agent ${request.agent} failed: ${parsed.error}`));
                return;
            }
            if (code !== 0) {
                const detail = stderr.trim().split(/\r?\n/).slice(-6).join(' | ');
                rejectRun(new Error(`Local agent ${request.agent} exited with ${sig ? `signal ${sig}` : `code ${code}`}${detail ? `: ${safeSlice(detail, 400)}` : ''}`));
                return;
            }
            const resolvedResponse = parsed.response ?? streamedFinalResponse;
            if (resolvedResponse === undefined) {
                const fallback = stdout.trim();
                if (!stdoutTruncated && fallback && !fallback.startsWith('{')) {
                    resolveRun({
                        response: fallback,
                        durationMs,
                        ...(resolvedThreadId !== undefined ? { threadId: resolvedThreadId } : {}),
                        ...(resolvedUsage !== undefined ? { usage: resolvedUsage } : {}),
                    });
                    return;
                }
                rejectRun(new Error(`Local agent ${request.agent} completed without a text response${timedOut ? ' (timed out)' : ''}`));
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
//# sourceMappingURL=local-agent-executor.js.map