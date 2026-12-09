import { spawnOwnedProcess } from "./process-tree.js";
import { logDiagnostic, normalizeStopReason, PROMPT_ACTIVITY_UPDATES } from "./prompt-diagnostics.js";
import { createInterface } from 'node:readline';
import { sanitizeDiagnosticText } from "../../../../core/agy-sanitize.js";
export class AcpRpcError extends Error {
    code;
    data;
    constructor(code, message, data) {
        super(`ACP RPC error (${code}): ${message}`);
        this.name = 'AcpRpcError';
        this.code = code;
        this.data = data;
    }
}
export class AcpTimeoutError extends Error {
    method;
    timeoutMs;
    stderrTail;
    constructor(method, timeoutMs, stderrTail = '') {
        const suffix = stderrTail ? ` [stderr: ${stderrTail}]` : '';
        super(`ACP request "${method}" timed out after ${timeoutMs}ms${suffix}`);
        this.name = 'AcpTimeoutError';
        this.method = method;
        this.timeoutMs = timeoutMs;
        this.stderrTail = stderrTail;
    }
}
export class AcpProcessExitError extends Error {
    code;
    signal;
    stderrTail;
    causeError;
    constructor(code, signal, stderrTail = '', causeError) {
        const safeCause = causeError ? sanitizeDiagnosticText(causeError, 200) : undefined;
        const base = safeCause
            ? `agy acp process error (${safeCause})`
            : `agy acp exited (code=${String(code)}, signal=${String(signal)})`;
        const suffix = stderrTail ? ` [stderr: ${stderrTail}]` : '';
        super(`${base}${suffix}`);
        this.name = 'AcpProcessExitError';
        this.code = code;
        this.signal = signal;
        this.stderrTail = stderrTail;
        if (safeCause)
            this.causeError = safeCause;
    }
}
const MAX_STDERR_CHUNKS = 50;
const MAX_STDERR_BYTES = 64 * 1024;
const EXIT_CLOSE_FALLBACK_MS = 250;
const CANCEL_GRACE_MS = 2_000;
// Missing terminal tool notifications must not disable liveness indefinitely.
const TOOL_GRACE_MS = 30 * 60_000;
/**
 * Bidirectional JSON-RPC 2.0 client over stdio for `agy acp`.
 * Supports concurrent pending requests, server-initiated permission callbacks,
 * per-session `session/update` streaming subscriptions, and sanitized exit/timeout diagnostics.
 */
export class AcpClient {
    child = null;
    stopChild;
    rl = null;
    spawnedPid;
    get pid() { return this.spawnedPid; }
    // One persistent process per DSH session. Retain only the most recent response's counters,
    // never its recording, and never attribute frames across a new prompt on the same session.
    lastResponse;
    warnedUnmatched = false;
    nextId = 1;
    pending = new Map();
    sessionListeners = new Map();
    globalListeners = new Set();
    hideRawDiagnostics = false;
    stderrRing = [];
    stderrBytes = 0;
    stderrTotalChars = 0;
    stderrBaseOffset = 0;
    closed = false;
    disposedByCaller = false;
    exitSettled = false;
    exitFallbackTimer = null;
    lastExitError = null;
    opts;
    constructor(opts) {
        this.opts = opts;
    }
    get isRunning() {
        return this.child !== null && !this.closed && !this.disposedByCaller && this.child.exitCode === null;
    }
    get recentStderr() {
        return this.stderrRing.join('');
    }
    /** Monotonic character offset into this client's stderr stream for per-turn slicing. */
    stderrOffset() {
        return this.stderrTotalChars;
    }
    /** Returns retained stderr written since `offset` (clamped if older chunks rolled off the ring). */
    readStderrSince(offset) {
        if (!Number.isFinite(offset) || offset <= this.stderrBaseOffset) {
            return this.recentStderr;
        }
        if (offset >= this.stderrTotalChars) {
            return '';
        }
        const rel = Math.floor(offset) - this.stderrBaseOffset;
        return rel <= 0 ? this.recentStderr : this.recentStderr.slice(rel);
    }
    start() {
        if (this.child !== null)
            return;
        this.closed = false;
        this.disposedByCaller = false;
        this.exitSettled = false;
        this.lastExitError = null;
        this.lastResponse = undefined;
        this.warnedUnmatched = false;
        this.stderrRing = [];
        this.stderrBytes = 0;
        this.stderrTotalChars = 0;
        this.stderrBaseOffset = 0;
        const args = this.opts.args ?? ['acp'];
        const { child, stop } = spawnOwnedProcess(this.opts.bin, args, this.opts.cwd || process.cwd(), this.opts.env ?? process.env);
        this.stopChild = stop;
        this.spawnedPid = child.pid;
        this.child = child;
        // Prevent unhandled EPIPE crashes if the child exits while writing notifications/responses.
        child.stdin.on('error', () => {
            // handled per-request or by process exit settlement
        });
        child.stderr.on('data', (chunk) => {
            if (this.opts.privateAuthDiagnostics || this.hideRawDiagnostics)
                return;
            if (this.child !== child)
                return;
            const text = chunk.toString('utf8');
            const bytes = Buffer.byteLength(text, 'utf8');
            this.stderrRing.push(text);
            this.stderrBytes += bytes;
            this.stderrTotalChars += text.length;
            while (this.stderrRing.length > 1 &&
                (this.stderrRing.length > MAX_STDERR_CHUNKS || this.stderrBytes > MAX_STDERR_BYTES)) {
                const dropped = this.stderrRing.shift();
                this.stderrBytes -= Buffer.byteLength(dropped, 'utf8');
                this.stderrBaseOffset += dropped.length;
            }
            if (this.stderrBytes > MAX_STDERR_BYTES && this.stderrRing.length === 1) {
                const only = this.stderrRing[0];
                const sliceStart = Math.max(0, only.length - MAX_STDERR_BYTES);
                const clipped = only.slice(sliceStart);
                this.stderrRing[0] = clipped;
                this.stderrBytes = Buffer.byteLength(clipped, 'utf8');
                this.stderrBaseOffset += sliceStart;
            }
        });
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.rl = rl;
        rl.on('line', (line) => { if (this.child === child)
            this.handleLine(line); });
        child.on('error', (err) => {
            if (this.child !== child)
                return;
            this.opts.onLog?.(`agy acp spawn error: ${sanitizeDiagnosticText(err.message, 200)}`);
            this.settleProcessTermination(null, null, err);
        });
        child.on('exit', (code, signal) => {
            if (this.child !== child || this.disposedByCaller)
                return;
            this.closed = true;
            if (!this.exitSettled && !this.exitFallbackTimer) {
                this.exitFallbackTimer = setTimeout(() => {
                    this.exitFallbackTimer = null;
                    child.stdin.destroy();
                    child.stdout.destroy();
                    child.stderr.destroy();
                    this.settleProcessTermination(code, signal);
                }, EXIT_CLOSE_FALLBACK_MS);
                this.exitFallbackTimer.unref?.();
            }
        });
        // Wait for `close` so stdout/stderr pipes are completely drained before building diagnostics.
        child.once('close', (code, signal) => {
            try {
                if (this.child === child)
                    this.settleProcessTermination(code, signal);
            }
            finally {
                this.opts.onClose?.();
            }
        });
    }
    onSessionUpdate(sessionId, listener) {
        let set = this.sessionListeners.get(sessionId);
        if (!set) {
            set = new Set();
            this.sessionListeners.set(sessionId, set);
        }
        set.add(listener);
        return () => {
            set.delete(listener);
            if (set.size === 0)
                this.sessionListeners.delete(sessionId);
        };
    }
    onAnyUpdate(listener) {
        this.globalListeners.add(listener);
        return () => {
            this.globalListeners.delete(listener);
        };
    }
    async request(method, params, timeoutMs, options) {
        if (!this.isRunning || !this.child) {
            if (!this.disposedByCaller) {
                if (this.lastExitError)
                    throw this.lastExitError;
                if (this.closed) {
                    throw new AcpProcessExitError(null, null, sanitizeDiagnosticText(this.recentStderr), `AcpClient is not running (cannot call ${method})`);
                }
            }
            throw new Error(`AcpClient is not running (cannot call ${method})`);
        }
        const id = this.nextId++;
        const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        const limit = timeoutMs ?? this.opts.defaultTimeoutMs ?? 120_000;
        const stderrStartOffset = this.stderrOffset();
        return new Promise((resolve, reject) => {
            const entry = {
                id,
                method,
                sessionId: options?.sessionId,
                diagnostics: options?.diagnostics,
                timeoutMs: limit,
                inactivityMode: Boolean(options?.inactivity),
                pausedCount: 0,
                activeTools: new Set(),
                cancelling: false,
                stderrStartOffset,
                resolve: resolve,
                reject,
            };
            this.armPendingTimer(entry);
            this.pending.set(id, entry);
            this.child.stdin.write(payload, (err) => {
                if (err) {
                    if (entry.timer)
                        clearTimeout(entry.timer);
                    if (!this.pending.delete(id))
                        return;
                    if (!this.disposedByCaller) {
                        reject(new AcpProcessExitError(null, null, sanitizeDiagnosticText(this.readStderrSince(entry.stderrStartOffset)), err.message));
                    }
                    else {
                        reject(err);
                    }
                }
            });
        });
    }
    armPendingTimer(entry) {
        if (entry.cancelling)
            return; // fixed cancel deadline, never extended by notifications
        const mode = entry.activeTools.size ? 'tool' : 'idle';
        if (entry.timer && mode === 'tool' && entry.timerMode === 'tool' && entry.pausedCount === 0)
            return;
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        if (entry.timeoutMs <= 0 || entry.pausedCount > 0)
            return;
        entry.timerMode = mode;
        const limit = mode === 'tool' ? Math.max(entry.timeoutMs, TOOL_GRACE_MS) : entry.timeoutMs;
        entry.timer = setTimeout(() => {
            this.pending.delete(entry.id);
            entry.reject(new AcpTimeoutError(entry.method, limit, sanitizeDiagnosticText(this.readStderrSince(entry.stderrStartOffset))));
        }, limit);
        entry.timer.unref?.();
    }
    /** Pause the inactivity watchdog on an active prompt (e.g. while a delegated DSH tool/approval runs). */
    pauseSessionTimer(sessionId) {
        const owners = [...this.pending.values()].filter(entry => entry.method === 'session/prompt' && entry.sessionId === sessionId && !entry.cancelling);
        const owner = owners.length === 1 ? owners[0] : undefined;
        if (!owner)
            return () => { };
        owner.pausedCount++;
        this.armPendingTimer(owner);
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            owner.pausedCount = Math.max(0, owner.pausedCount - 1);
            if (this.pending.get(owner.id) === owner)
                this.armPendingTimer(owner);
        };
    }
    touchSessionTimers(sessionId, update) {
        if (!PROMPT_ACTIVITY_UPDATES.has(update.sessionUpdate))
            return;
        for (const entry of this.pending.values()) {
            if (!entry.inactivityMode || entry.sessionId !== sessionId || entry.cancelling)
                continue;
            if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
                typeof update.toolCallId === 'string' && update.toolCallId) {
                if (update.status === 'pending' || update.status === 'in_progress' ||
                    (update.status == null && update.sessionUpdate === 'tool_call'))
                    entry.activeTools.add(update.toolCallId);
                else if (update.status === 'completed' || update.status === 'failed')
                    entry.activeTools.delete(update.toolCallId);
            }
            this.armPendingTimer(entry);
        }
    }
    notify(method, params) {
        if (!this.isRunning || !this.child)
            return;
        const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
        try {
            this.child.stdin.write(payload);
        }
        catch {
            // ignore write error on closing pipe
        }
    }
    // ---- High-level ACP methods ---------------------------------------------
    initialize(params) {
        return this.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
            },
            clientInfo: this.opts.clientInfo ?? { name: 'dsh-agy-acp', version: '0.6.0' },
            ...params,
        }, 15_000);
    }
    async authenticate(params) {
        const input = typeof params === 'string' ? { methodId: params } : params;
        const business = input.methodId === 'oauth-business';
        if (business)
            this.hideRawDiagnostics = true;
        try {
            return await this.request('authenticate', input, 30_000);
        }
        catch (err) {
            if (business)
                throw new Error('企业 ACP 身份核验未通过，请检查 CLI 版本、登录状态和网络');
            throw err;
        }
    }
    sessionNew(params) {
        return this.request('session/new', params, 30_000);
    }
    sessionLoad(params) {
        return this.request('session/load', params, 30_000);
    }
    sessionResume(params) {
        return this.request('session/resume', params, 30_000);
    }
    sessionSetConfigOption(params) {
        return this.request('session/set_config_option', params, 15_000);
    }
    sessionPrompt(params, timeoutMs, diagnostics) {
        if (this.lastResponse?.sessionId === params.sessionId)
            this.lastResponse = undefined;
        this.warnedUnmatched = false;
        return this.request('session/prompt', params, timeoutMs, {
            sessionId: params.sessionId,
            inactivity: true, diagnostics,
        }).then(res => ({ stopReason: normalizeStopReason(res?.stopReason), ...(res?.usage ? { usage: res.usage } : {}) }));
    }
    sessionCancel(sessionId) {
        const prompts = [...this.pending.values()].filter(entry => entry.method === 'session/prompt' && entry.sessionId === sessionId);
        if (prompts.length && prompts.every(entry => entry.cancelling))
            return;
        this.notify('session/cancel', { sessionId });
        for (const entry of prompts) {
            if (entry.cancelling)
                continue;
            entry.cancelling = true;
            if (entry.timer)
                clearTimeout(entry.timer);
            entry.timer = setTimeout(() => {
                // Without a prompt response we cannot safely reuse this process for another turn.
                this.dispose(new Error('ACP prompt cancellation not acknowledged; process terminated'));
            }, CANCEL_GRACE_MS);
            entry.timer.unref?.();
        }
    }
    sessionClose(sessionId) {
        return this.request('session/close', { sessionId }, 10_000);
    }
    dispose(reason = new Error('AcpClient disposed')) {
        this.disposedByCaller = true;
        this.closed = true;
        this.exitSettled = true;
        if (this.exitFallbackTimer) {
            clearTimeout(this.exitFallbackTimer);
            this.exitFallbackTimer = null;
        }
        this.failAllPending(reason);
        this.rl?.close();
        this.rl = null;
        this.stopChild?.();
        this.stopChild = undefined;
        if (this.child) {
            // A non-delegated detached grandchild may retain inherited stdio. Do not leave
            // those pipes (or a caller's onClose cleanup) waiting indefinitely.
            this.child.stdin.destroy();
            this.child.stdout.destroy();
            this.child.stderr.destroy();
            this.child = null;
        }
        this.sessionListeners.clear();
        this.globalListeners.clear();
    }
    // ---- Internal JSON-RPC dispatch -----------------------------------------
    settleProcessTermination(code, signal, causeErr) {
        if (this.exitSettled || this.disposedByCaller)
            return;
        this.exitSettled = true;
        this.closed = true;
        if (this.exitFallbackTimer) {
            clearTimeout(this.exitFallbackTimer);
            this.exitFallbackTimer = null;
        }
        this.child = null;
        this.rl?.close();
        this.rl = null;
        const exitErr = new AcpProcessExitError(code, signal, sanitizeDiagnosticText(this.recentStderr), causeErr?.message);
        this.lastExitError = exitErr;
        for (const [id, entry] of this.pending) {
            if (entry.timer)
                clearTimeout(entry.timer);
            const turnStderr = sanitizeDiagnosticText(this.readStderrSince(entry.stderrStartOffset));
            entry.reject(new AcpProcessExitError(code, signal, turnStderr, causeErr?.message));
            this.pending.delete(id);
        }
        this.opts.onExit?.(code, signal, this);
    }
    handleLine(line) {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        }
        catch {
            if (this.opts.privateAuthDiagnostics || this.hideRawDiagnostics)
                return;
            this.opts.onLog?.(`non-JSON stdout from agy acp: ${sanitizeDiagnosticText(trimmed, 200)}`);
            return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg))
            return;
        // 1. Server -> Client RPC request (has both `id` and `method`)
        if (msg.id !== undefined && typeof msg.method === 'string') {
            void this.handleServerRequest(msg.id, msg.method, msg.params);
            return;
        }
        // 2. Response to our pending request
        if (msg.id !== undefined && this.pending.has(msg.id)) {
            const id = msg.id;
            const entry = this.pending.get(id);
            this.pending.delete(id);
            if (entry.timer)
                clearTimeout(entry.timer);
            if (entry.diagnostics && entry.sessionId) {
                entry.diagnostics.responded = true; // synchronous wire boundary, before Promise reactions
                this.lastResponse = { sessionId: entry.sessionId, diagnostics: entry.diagnostics, warned: false };
            }
            const resp = msg;
            if (resp.error) {
                entry.reject(new AcpRpcError(resp.error.code, resp.error.message, resp.error.data));
            }
            else {
                entry.resolve(resp.result);
            }
            return;
        }
        // 3. Notification (e.g. session/update)
        if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
            const notif = msg.params;
            if (typeof notif.sessionId === 'string' && notif.sessionId && notif.update && typeof notif.update === 'object' &&
                typeof notif.update.sessionUpdate === 'string') {
                this.touchSessionTimers(notif.sessionId, notif.update);
                const set = this.sessionListeners.get(notif.sessionId);
                const last = this.lastResponse;
                if (last?.sessionId === notif.sessionId) {
                    last.diagnostics.late(notif.update);
                    // Idle metadata is legitimate. Warn once for actual model/tool activity even if a
                    // persistent metadata listener is the only subscriber left. Never change dispatch.
                    if (!last.warned && PROMPT_ACTIVITY_UPDATES.has(notif.update.sessionUpdate)) {
                        last.warned = true;
                        logDiagnostic(this.opts.onLog, `ACP post-response update runId=${last.diagnostics.runId} lateUpdates=${last.diagnostics.lateUpdates} lateTextChars=${last.diagnostics.lateTextChars}`);
                    }
                }
                else if (!set && !this.globalListeners.size && !this.warnedUnmatched && PROMPT_ACTIVITY_UPDATES.has(notif.update.sessionUpdate)) {
                    this.warnedUnmatched = true;
                    logDiagnostic(this.opts.onLog, 'ACP model/tool update without a matching session listener');
                }
                if (set) {
                    for (const fn of set) {
                        try {
                            fn(notif.update);
                        }
                        catch {
                            // isolate listener errors
                        }
                    }
                }
                for (const fn of this.globalListeners) {
                    try {
                        fn(notif);
                    }
                    catch {
                        // isolate listener errors
                    }
                }
            }
        }
    }
    async handleServerRequest(id, method, params) {
        try {
            if (method === 'session/request_permission') {
                const req = params;
                const owners = [...this.pending.values()].filter(entry => entry.method === 'session/prompt' && entry.sessionId === req?.sessionId);
                const owner = owners.length === 1 ? owners[0] : undefined;
                const child = this.child;
                if (owner?.diagnostics)
                    owner.diagnostics.permissionRequests++;
                let result = { outcome: { outcome: 'cancelled' } };
                if (owner && !owner.cancelling && this.opts.onPermission) {
                    owner.pausedCount++;
                    this.armPendingTimer(owner);
                    try {
                        const choice = await this.opts.onPermission(req);
                        if (this.pending.get(owner.id) === owner && !owner.cancelling)
                            result = choice;
                    }
                    catch (err) {
                        if (this.child === child && this.pending.get(owner.id) === owner && !owner.cancelling)
                            throw err;
                    }
                    finally {
                        owner.pausedCount--;
                        if (this.pending.get(owner.id) === owner)
                            this.armPendingTimer(owner);
                    }
                }
                owner?.diagnostics?.permission(req, result);
                if (this.child === child)
                    this.writeResponse(id, result);
                return;
            }
            this.writeResponse(id, {});
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.writeError(id, -32603, message);
        }
    }
    writeResponse(id, result) {
        if (!this.isRunning || !this.child)
            return;
        try {
            this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
        }
        catch {
            // ignore write error on closing pipe
        }
    }
    writeError(id, code, message) {
        if (!this.isRunning || !this.child)
            return;
        try {
            this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
        }
        catch {
            // ignore write error on closing pipe
        }
    }
    failAllPending(err) {
        for (const [id, entry] of this.pending) {
            if (entry.timer)
                clearTimeout(entry.timer);
            entry.reject(err);
            this.pending.delete(id);
        }
    }
}
//# sourceMappingURL=client.js.map