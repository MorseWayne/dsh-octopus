import { spawn } from 'node:child_process';
import { safeSlice } from "../../core/local-agent-runs.js";
import { envForLocalAgent } from "../agents/cli.js";
function fields(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function string(value) {
    return typeof value === 'string' ? value : '';
}
export function extractCodexDefaultServiceTier(configReadResult) {
    return string(fields(fields(configReadResult).config).service_tier).trim() || undefined;
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function replyToServer(method) {
    switch (method) {
        case 'item/fileChange/requestApproval':
        case 'item/commandExecution/requestApproval': return { result: { decision: 'decline' } };
        case 'mcpServer/elicitation/request': return { result: { action: 'cancel' } };
        case 'item/tool/requestUserInput': return { result: { answers: {} } };
        default: return { error: { code: -32601, message: 'Unsupported server request' } };
    }
}
class RpcError extends Error {
}
// A session owns one subprocess. Transport failures wake both the handshake and an idle active turn.
function connect(req, notify) {
    const child = spawn(req.command, ['app-server'], {
        cwd: req.cwd, env: envForLocalAgent('codex', req.command), stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', windowsHide: true,
    });
    const pending = new Map();
    const failure = deferred();
    const closed = deferred();
    let stopped;
    let nextId = 0;
    let stderr = '';
    function stop(error) {
        if (stopped)
            return;
        stopped = error;
        failure.reject(error);
        for (const call of pending.values())
            call.reject(error);
        pending.clear();
    }
    function send(frame) {
        if (stopped)
            throw stopped;
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    }
    function frame(line) {
        const msg = fields(JSON.parse(line));
        if (typeof msg.method === 'string') {
            if ('id' in msg)
                send({ id: msg.id, ...replyToServer(msg.method) });
            else
                notify(msg.method, fields(msg.params));
        }
        else if (typeof msg.id === 'number') {
            const call = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error)
                call?.reject(new RpcError(string(fields(msg.error).message) || 'Codex RPC error'));
            else
                call?.resolve(fields(msg.result));
        }
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let parts = [];
    let length = 0;
    child.stdout.on('data', (bytes) => {
        if (stopped)
            return;
        try {
            const lines = decoder.decode(bytes, { stream: true }).split('\n');
            for (const [i, part] of lines.entries()) {
                length += part.length;
                if (length > 16 * 1024 * 1024)
                    throw new Error('Codex RPC frame too large');
                parts.push(part);
                if (i === lines.length - 1)
                    break;
                const line = parts.join('');
                parts = [];
                length = 0;
                if (line.trim())
                    frame(line);
            }
        }
        catch (err) {
            stop(new Error(`Invalid Codex RPC frame: ${err}`));
        }
    });
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-4096); });
    child.on('error', stop);
    for (const stream of [child.stdin, child.stdout, child.stderr])
        stream.on('error', stop);
    child.once('close', (code, signal) => {
        closed.resolve();
        stop(new Error(`Codex app-server exited (${signal ?? code}) ${stderr.trim()}`.trim()));
    });
    const abort = () => stop(new Error('Codex execution cancelled'));
    req.signal.addEventListener('abort', abort, { once: true });
    if (req.signal.aborted)
        abort();
    const timer = setTimeout(() => stop(new Error(`Codex execution timed out after ${req.timeoutMs}ms`)), req.timeoutMs);
    function kill(signal) {
        if (!child.pid)
            return;
        try {
            if (process.platform === 'win32')
                child.kill(signal);
            else
                process.kill(-child.pid, signal);
        }
        catch { /* group already exited */ }
    }
    return {
        failure: failure.promise, send,
        async call(method, params) {
            const id = ++nextId;
            send({ method, params, id });
            const call = deferred();
            pending.set(id, call);
            return call.promise;
        },
        async close() {
            clearTimeout(timer);
            req.signal.removeEventListener('abort', abort);
            stop(new Error('Codex turn settled'));
            child.stdin.end();
            kill('SIGTERM');
            const grace = setTimeout(() => {
                kill('SIGKILL');
                child.stdin.destroy();
                child.stdout.destroy();
                child.stderr.destroy();
            }, 1000);
            try {
                await closed.promise;
            }
            finally {
                clearTimeout(grace);
                // The leader may have exited while descendants still own the process group.
                if (process.platform !== 'win32')
                    kill('SIGKILL');
            }
        },
    };
}
function display(value) {
    if (value == null)
        return '';
    return safeSlice(typeof value === 'string' ? value : JSON.stringify(value), 12000);
}
function createTranscript(emit) {
    const messages = new Map();
    const items = new Map();
    let messageLength = 0;
    function update(method, p) {
        const item = fields(p.item);
        const id = string(item.id ?? p.itemId);
        if (!id)
            return;
        const delta = string(p.delta);
        const type = item.type ?? {
            'item/agentMessage/delta': 'agentMessage',
            'item/reasoning/textDelta': 'reasoning',
            'item/reasoning/summaryTextDelta': 'reasoning',
            'item/commandExecution/outputDelta': 'commandExecution',
        }[method];
        const done = method === 'item/completed';
        const old = items.get(id);
        const now = Date.now();
        const base = { id: `codex-${id}`, startedAt: old && 'startedAt' in old ? old.startedAt : now, updatedAt: now };
        let next;
        if (type === 'agentMessage' || type === 'reasoning') {
            const kind = type === 'agentMessage' ? 'message' : 'thinking';
            const previous = kind === 'message' ? messages.get(id) ?? '' : old?.kind === 'thinking' ? old.text : '';
            const parts = [item.summary, item.content].flatMap(value => Array.isArray(value) ? value.filter(v => typeof v === 'string') : []);
            const text = string(item.text) || parts.join('\n') || previous + delta;
            if (kind === 'message') {
                messageLength += text.length - previous.length;
                if (messageLength > 8 * 1024 * 1024)
                    throw new Error('Codex response too large');
                messages.set(id, text);
            }
            next = { ...base, kind, text: safeSlice(text, kind === 'message' ? 16384 : 24000), streaming: !done };
        }
        else {
            const prior = old?.kind === 'tool' ? old : undefined;
            let title;
            let input;
            let output;
            switch (type) {
                case 'commandExecution':
                    title = 'Shell command';
                    output = item.aggregatedOutput ?? ((prior?.output ?? '') + delta);
                    break;
                case 'fileChange':
                    title = 'File changes';
                    input = item.changes;
                    break;
                case 'mcpToolCall':
                    title = [item.server, item.tool].filter(Boolean).join('/') || 'MCP tool';
                    input = item.arguments;
                    output = item.error ?? item.result;
                    break;
                case 'webSearch':
                    title = 'Web search';
                    input = item.query ?? item.action;
                    break;
                default: return;
            }
            const failed = item.status === 'failed' || item.status === 'declined' || !!item.error ||
                (typeof item.exitCode === 'number' && item.exitCode !== 0);
            next = { ...prior, ...base, kind: 'tool', toolName: type === 'mcpToolCall' ? title : string(type), title,
                status: done ? failed ? 'failed' : 'completed' : 'running',
                ...(typeof item.command === 'string' ? { command: display(item.command) } : {}),
                ...(input != null ? { input: display(input) } : {}),
                ...(output != null ? { output: display(output) } : {}),
                ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
                ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
            };
        }
        items.set(id, next);
        emit(next);
    }
    return { update, response: () => [...messages.values()].filter(Boolean).join('\n\n') };
}
function requiredId(value, kind) {
    const id = string(fields(value).id);
    if (!id)
        throw new Error(`Codex did not return a ${kind} id`);
    return id;
}
export async function runCodexRpcTask(req) {
    if (req.signal.aborted)
        throw new Error('Codex execution cancelled before start');
    const startedAt = Date.now();
    const prefix = (req.turnIndex ?? 1) > 1 ? `t${req.turnIndex}-` : '';
    let threadId = '';
    let turnId = '';
    let active = false;
    let startingTurn = false;
    const early = [];
    let usage;
    const completed = deferred();
    const fastApplied = req.fastMode === true && req.modelSupportsFastTier !== false;
    let continuationMode = 'started';
    function event(value) {
        try {
            req.onEvent?.(value);
        }
        catch { /* observer only */ }
    }
    function emit(item) {
        event({ kind: item.kind === 'status' || item.kind === 'user' ? 'phase' : item.kind,
            summary: 'title' in item && item.title ? item.title : item.kind,
            ...(threadId ? { threadId } : {}), transcript: { ...item, id: prefix + item.id } });
    }
    function status(id, title, tone = 'info') {
        emit({ kind: 'status', id, at: Date.now(), title, tone });
    }
    const transcript = createTranscript(emit);
    function notify(method, p) {
        if (!threadId || (p.threadId && p.threadId !== threadId))
            return;
        // A single stdout chunk can contain the turn/start response and all its events.
        if (startingTurn) {
            early.push([method, p]);
            return;
        }
        if (!active || (p.turnId && p.turnId !== turnId))
            return;
        if (method === 'turn/completed') {
            const turn = fields(p.turn);
            if (turn.id && turn.id !== turnId)
                return;
            active = false;
            if (turn.status === 'completed')
                completed.resolve();
            else
                completed.reject(new Error(string(fields(turn.error).message) || `Codex turn ${turn.status ?? 'failed'}`));
        }
        else if (method === 'thread/tokenUsage/updated') {
            const tokenUsage = fields(p.tokenUsage);
            const counts = fields(tokenUsage.last ?? tokenUsage.total);
            usage = {};
            for (const [key, source] of Object.entries({
                input_tokens: 'inputTokens', cached_input_tokens: 'cachedInputTokens', output_tokens: 'outputTokens',
            })) {
                const count = counts[source];
                if (typeof count === 'number')
                    usage[key] = count;
            }
            event({ kind: 'phase', summary: 'Codex token usage updated', threadId, usage });
        }
        else if (method.startsWith('item/'))
            transcript.update(method, p);
    }
    const rpc = connect(req, notify);
    const input = (text) => [{ type: 'text', text, text_elements: [] }];
    async function execute() {
        await rpc.call('initialize', { clientInfo: { name: 'dsh-octopus', version: '1.0.0' }, capabilities: {} });
        rpc.send({ method: 'initialized', params: {} });
        const settings = await rpc.call('config/read', {});
        const configObj = fields(settings.config);
        const inherited = fields(configObj.mcp_servers);
        const configuredNetworkAccess = fields(configObj.sandbox_workspace_write).network_access === true;
        let bridge = req.bridgeServerName;
        let config;
        const baseBridge = bridge ?? 'dsh';
        if (req.bridgeServerConfig) {
            if (!/^[\w-]+$/.test(baseBridge))
                throw new Error('Invalid Codex bridge server name');
            bridge = baseBridge;
            let suffix = 2;
            while (Object.hasOwn(inherited, bridge))
                bridge = `${baseBridge}_${suffix++}`;
            config = Object.fromEntries(Object.entries(req.bridgeServerConfig).map(([k, v]) => [`mcp_servers.${bridge}.${k}`, v]));
        }
        const rewriteBridgeLabel = (text) => text && bridge && bridge !== baseBridge
            ? text.replaceAll(`DSH capabilities on ${baseBridge}:`, `DSH capabilities on ${bridge}:`)
            : text;
        const priority = fastApplied ? { serviceTier: 'priority' } : {};
        const effectiveDevInstructions = rewriteBridgeLabel(req.developerInstructions);
        const threadParams = { cwd: req.cwd, model: req.cliModel, approvalPolicy: 'never',
            sandbox: req.allowWrite ? 'workspace-write' : 'read-only', ...(config ? { config } : {}), ...priority };
        const start = () => rpc.call('thread/start', { ...threadParams,
            ...(effectiveDevInstructions ? { developerInstructions: effectiveDevInstructions } : {}) });
        let prompt = req.prompt;
        let opened;
        if (req.resumeThreadId) {
            const resume = () => rpc.call('thread/resume', { ...threadParams, threadId: req.resumeThreadId });
            let unarchived = false;
            for (;;) {
                try {
                    opened = await resume();
                    break;
                }
                catch (err) {
                    if (!(err instanceof RpcError))
                        throw err;
                    if (!unarchived && /\barchived\b/i.test(err.message)) {
                        await rpc.call('thread/unarchive', { threadId: req.resumeThreadId });
                        unarchived = true;
                        continue;
                    }
                    if (!req.fallbackHistoryPrompt || !/no rollout found|(?:thread|session|rollout)\b.*(?:not found|does not exist)|unknown thread/i.test(err.message))
                        throw err;
                    opened = await start();
                    continuationMode = 'restarted_with_history';
                    prompt = req.fallbackHistoryPrompt;
                    break;
                }
            }
            if (continuationMode !== 'restarted_with_history')
                continuationMode = 'resumed';
            const notice = rewriteBridgeLabel(req.policyUpdateNotice ?? req.developerInstructionsOnResume);
            if (notice)
                prompt = `[Execution Policy Update]\n${notice}\n\n${prompt}`;
        }
        else
            opened = await start();
        threadId = requiredId(opened.thread, 'thread');
        event({ kind: 'meta', summary: 'Codex thread ready', threadId });
        status('codex-init', 'Codex session initialized');
        if (req.fastMode)
            status('codex-fast', fastApplied ? 'Codex Fast mode enabled (priority)' :
                'Codex Fast mode skipped: selected model does not advertise priority tier', fastApplied ? 'info' : 'warning');
        if (bridge) {
            const list = await rpc.call('mcpServerStatus/list', {});
            const server = Array.isArray(list.data) ? list.data.map(fields).find(s => s.name === bridge) : undefined;
            const state = string(server?.runtimeStatus) || (server?.toolsError ? 'failed' : server && Object.keys(fields(server.tools)).length ? 'connected' : 'unconfirmed');
            const title = `Codex MCP bridge ${bridge}: ${state}`;
            status('codex-bridge', title, state === 'connected' ? 'info' : 'warning');
            if (state === 'failed' && req.requireBridgeConnected)
                throw new Error(title);
        }
        startingTurn = true;
        const result = await rpc.call('turn/start', { threadId, input: input(prompt), model: req.cliModel,
            ...(req.cliEffort ? { effort: req.cliEffort } : {}), approvalPolicy: 'never',
            sandboxPolicy: req.allowWrite
                ? { type: 'workspaceWrite', writableRoots: [req.cwd], ...(configuredNetworkAccess ? { networkAccess: true } : {}) }
                : { type: 'readOnly' },
            ...priority, ...(req.fastMode === false ? { serviceTierForTurn: 'default' } : {}),
        });
        turnId = requiredId(result.turn, 'turn');
        startingTurn = false;
        active = true;
        for (const [method, params] of early)
            notify(method, params);
        early.length = 0;
        if (active) {
            req.onHandleReady?.({
                async steer(text) {
                    if (!active)
                        return false;
                    try {
                        await rpc.call('turn/steer', { threadId, expectedTurnId: turnId, input: input(text) });
                        return true;
                    }
                    catch {
                        return false;
                    }
                },
                async interrupt() {
                    if (active)
                        await rpc.call('turn/interrupt', { threadId, turnId });
                },
            });
            event({ kind: 'phase', summary: 'Codex turn started', threadId });
        }
        await completed.promise;
        const response = transcript.response();
        if (!response)
            throw new Error('Codex completed without a text response');
        return { response, threadId, fastApplied, continuationMode, durationMs: Date.now() - startedAt, ...(usage ? { usage } : {}) };
    }
    try {
        return await Promise.race([execute(), rpc.failure]);
    }
    finally {
        active = false;
        await rpc.close();
    }
}
//# sourceMappingURL=local-agent-codex-rpc.js.map