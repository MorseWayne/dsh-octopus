import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { formatRunDuration, safeSlice, truncateRunText } from "../../core/local-agent-runs.js";
const INLINE_BYTES = 4096;
const RESULT_PAGE_CHARS = 12 * 1024;
export const DEFAULT_FOREGROUND_DETACH_MS = 90_000;
export const DEFAULT_MODEL_WAIT_STALL_MS = 3 * 60_000;
export const DEFAULT_TOOL_QUIET_STALL_MS = 5 * 60_000;
/** The continuation offset is a JS string offset, never the middle of a surrogate pair. */
export function resultPage(result, offset) {
    const field = result.response === undefined ? 'error' : 'response';
    const body = result[field];
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > (body?.length ?? 0)) {
        throw new PreparationRefused('Invalid local result offset');
    }
    if (body === undefined)
        return { ...result };
    if (offset > 0 && /[\uD800-\uDBFF]/.test(body[offset - 1]) && /[\uDC00-\uDFFF]/.test(body[offset] ?? '')) {
        throw new PreparationRefused('Invalid local result offset: use nextOffset from the previous page');
    }
    const text = safeSlice(body.slice(offset), RESULT_PAGE_CHARS);
    const next = offset + text.length;
    return { ...result, [field]: text, ...(next < body.length ? { nextOffset: next } : {}) };
}
/** Owns CLI turns, not native DSH jobs. Admission and opening a tracker turn are synchronous. */
export class LocalAgentTurnDriver {
    active = new Map();
    closed = false;
    tracker;
    live;
    policy;
    warn;
    constructor(tracker, live, policy, warn) {
        this.tracker = tracker;
        this.live = live;
        this.policy = policy;
        this.warn = warn;
    }
    checkAdmission(owner, runId) {
        if (this.closed || (owner && !this.live(owner)))
            throw new PreparationRefused('Local agent owner is no longer available');
        if (runId && this.active.has(runId))
            throw new PreparationRefused('Local agent run is currently active');
        const limit = this.policy.maxConcurrentPerSession ?? 10;
        if ([...this.active.values()].filter(t => t.owner?.id === owner?.id).length >= limit) {
            throw new PreparationRefused(`Local agent limit reached for this session (${limit}); finish or cancel an active turn first`);
        }
    }
    launch(owner, runId, turn, notify, work, foreground) {
        const abort = new AbortController();
        const onForegroundAbort = () => abort.abort(foreground?.reason ?? new Error('Foreground caller cancelled'));
        if (foreground) {
            if (foreground.aborted) {
                onForegroundAbort();
            }
            else {
                foreground.addEventListener('abort', onForegroundAbort, { once: true });
            }
        }
        const detachForeground = () => {
            if (foreground)
                foreground.removeEventListener('abort', onForegroundAbort);
        };
        const entry = {
            owner,
            runId,
            turn,
            notify,
            abort,
            done: Promise.resolve(),
            released: false,
            settled: false,
            lastActivityAt: Date.now(),
            stallReported: false,
            detachForeground,
        };
        this.active.set(runId, entry);
        this.tracker.setCancel(runId, reason => abort.abort(new Error(reason ?? 'Stopped')));
        if (notify)
            this.armStallTimer(entry);
        // Defer work until the handle and the teardown promise are both installed.
        const done = Promise.resolve().then(async () => {
            let payload;
            try {
                abort.signal.throwIfAborted();
                payload = await work(abort.signal);
                abort.signal.throwIfAborted();
            }
            catch (err) {
                entry.settled = true;
                this.clearStallTimer(entry);
                const cause = abort.signal.aborted ? abort.signal.reason : err;
                const message = cause instanceof Error ? cause.message : String(cause);
                const saved = this.tracker.finish(runId, {
                    phase: abort.signal.aborted ? 'killed' : 'failed', error: message, phaseDetail: truncateRunText(message, 140),
                }, turn);
                if (entry.notify && saved)
                    this.deliver(entry, saved);
                throw err;
            }
            entry.settled = true;
            this.clearStallTimer(entry);
            const saved = this.tracker.finish(runId, {
                phase: 'completed', phaseDetail: `Turn ${turn} completed in ${formatRunDuration(payload.durationMs)}`,
                durationMs: payload.durationMs, response: payload.response,
                ...(payload.threadId ? { threadId: payload.threadId } : {}), ...(payload.usage ? { usage: payload.usage } : {}),
            }, turn);
            if (entry.notify && saved)
                this.deliver(entry, saved);
            if (saved?.persistenceWarning)
                payload.persistenceWarning = saved.persistenceWarning;
            return payload;
        }).finally(() => {
            entry.settled = true;
            entry.detachForeground?.();
            entry.detachForeground = undefined;
            this.clearStallTimer(entry);
            if (this.active.get(runId) === entry)
                this.active.delete(runId);
        });
        entry.done = done;
        // Foreground callers receive the rejection; detached callers receive the terminal record/notice.
        void done.catch(() => { });
        return done;
    }
    /** Promotes an in-flight foreground turn to background without aborting it. Returns false if already settled. */
    detach(runId) {
        const entry = this.active.get(runId);
        if (!entry || entry.settled || entry.released || this.closed)
            return false;
        entry.detachForeground?.();
        entry.detachForeground = undefined;
        entry.notify = true;
        this.tracker.updateMeta(runId, { background: true });
        this.tracker.upsertTranscript(runId, {
            id: `detached-t${entry.turn}`,
            kind: 'status',
            at: Date.now(),
            title: 'Moved to background; results will arrive automatically on completion',
            tone: 'info',
        });
        this.armStallTimer(entry);
        return true;
    }
    /** Waits for a foreground turn up to `foregroundDetachMs`, auto-detaching to background if still running. */
    waitOrDetach(runId, done, makeDetachedReceipt) {
        const detachMs = this.policy.foregroundDetachMs ?? DEFAULT_FOREGROUND_DETACH_MS;
        if (detachMs <= 0)
            return done;
        return new Promise((resolve, reject) => {
            let resolved = false;
            const timer = setTimeout(() => {
                if (resolved)
                    return;
                if (this.detach(runId)) {
                    resolved = true;
                    resolve(makeDetachedReceipt());
                }
            }, detachMs);
            timer.unref?.();
            done.then(val => {
                clearTimeout(timer);
                if (!resolved) {
                    resolved = true;
                    resolve(val);
                }
            }, err => {
                clearTimeout(timer);
                if (!resolved) {
                    resolved = true;
                    reject(err);
                }
            });
        });
    }
    /** Records live activity from a running CLI turn, resetting the stall watchdog. */
    noteActivity(runId, activity) {
        const entry = this.active.get(runId);
        if (!entry || entry.settled)
            return;
        entry.lastActivityAt = Date.now();
        if (activity?.kind === 'tool') {
            if (activity.toolStatus === 'running') {
                entry.activeTool = activity.summary ? truncateRunText(activity.summary, 140) : 'tool';
            }
            else if (activity.toolStatus === 'completed' || activity.toolStatus === 'failed') {
                entry.activeTool = undefined;
            }
        }
        else if (activity?.kind === 'phase') {
            entry.activeTool = undefined;
        }
        if (entry.stallReported) {
            entry.stallReported = false;
            this.tracker.upsertTranscript(runId, {
                id: `stall-t${entry.turn}`,
                kind: 'status',
                at: entry.lastActivityAt,
                title: 'Activity resumed',
                tone: 'info',
            });
        }
        if (entry.notify)
            this.armStallTimer(entry);
    }
    stallLimitMs(entry) {
        return entry.activeTool
            ? (this.policy.toolQuietStallMs ?? DEFAULT_TOOL_QUIET_STALL_MS)
            : (this.policy.modelWaitStallMs ?? DEFAULT_MODEL_WAIT_STALL_MS);
    }
    clearStallTimer(entry) {
        if (entry.stallTimer !== undefined) {
            clearTimeout(entry.stallTimer);
            entry.stallTimer = undefined;
        }
    }
    armStallTimer(entry) {
        this.clearStallTimer(entry);
        if (this.closed || entry.settled || entry.released || !entry.notify || entry.stallReported)
            return;
        const limit = this.stallLimitMs(entry);
        if (limit <= 0)
            return;
        const elapsed = Date.now() - entry.lastActivityAt;
        const delay = Math.max(0, limit - elapsed);
        const timer = setTimeout(() => {
            entry.stallTimer = undefined;
            this.onStallTimeout(entry);
        }, delay);
        timer.unref?.();
        entry.stallTimer = timer;
    }
    onStallTimeout(entry) {
        if (this.closed || entry.settled || entry.released || !entry.notify || entry.stallReported)
            return;
        if (this.active.get(entry.runId) !== entry)
            return;
        const limit = this.stallLimitMs(entry);
        if (limit <= 0)
            return;
        const elapsed = Date.now() - entry.lastActivityAt;
        if (elapsed < limit) {
            this.armStallTimer(entry);
            return;
        }
        entry.stallReported = true;
        const kind = entry.activeTool ? 'tool-quiet' : 'waiting';
        const silentSeconds = Math.max(1, Math.round(elapsed / 1000));
        const durationText = formatRunDuration(elapsed);
        const title = entry.activeTool
            ? `No output from ${entry.activeTool} for ${durationText} (still running)`
            : `No new output for ${durationText} (still running)`;
        const detail = 'Nothing was stopped; waiting for progress or explicit cancellation.';
        this.tracker.appendEvent(entry.runId, 'phase', title, detail);
        this.tracker.upsertTranscript(entry.runId, {
            id: `stall-t${entry.turn}`,
            kind: 'status',
            at: Date.now(),
            title,
            detail,
            tone: 'warning',
        });
        this.deliverStall(entry, kind, silentSeconds, durationText);
    }
    deliverStall(entry, kind, silentSeconds, durationText) {
        if (this.closed || entry.released || !entry.owner || !this.live(entry.owner))
            return;
        const { runId, turn, activeTool } = entry;
        const summary = `Local agent ${runId}, turn ${turn}: stalled (${kind}, ${durationText} quiet)`;
        const detail = activeTool
            ? `Local agent ${runId} (turn ${turn}) has shown no output from ${activeTool} for ${durationText}. It is still running; nothing was stopped. Use local_agent_result to inspect or local_agent_cancel to stop it.`
            : `Local agent ${runId} (turn ${turn}) has made no new progress for ${durationText}. It is still running; nothing was stopped. Use local_agent_result to inspect or local_agent_cancel to stop it.`;
        const message = createUserMessage({
            content: [{
                    type: 'text',
                    text: JSON.stringify({
                        type: 'stall',
                        runId,
                        turn,
                        status: 'running',
                        kind,
                        silentSeconds,
                        ...(activeTool ? { tool: activeTool } : {}),
                        message: detail,
                    }),
                }],
            source: { kind: 'team-router-local-result', form: 'notice', summary, runId, turn },
        });
        try {
            if (entry.owner.status === 'idle' && this.policy.wakeOnResult !== false)
                entry.owner.followup(message);
            else
                entry.owner.inject(message);
        }
        catch {
            this.warn(`${summary}; could not enqueue stall notice.`);
        }
    }
    deliver(entry, result) {
        if (this.closed || entry.released || !entry.owner || !this.live(entry.owner))
            return;
        const { runId, turn, status, persistenceWarning } = result;
        const body = result.response ?? result.error ?? '';
        const inline = Buffer.byteLength(body, 'utf8') <= INLINE_BYTES;
        const summary = `Local agent ${runId}, turn ${turn}: ${status}`;
        const message = createUserMessage({
            content: [{ type: 'text', text: JSON.stringify({ type: 'result', runId, turn, status,
                        ...(inline ? { body } : { preview: truncateRunText(body, 400), readWith: { tool: 'local_agent_result', run_id: runId, turn } }),
                        ...(persistenceWarning ? { persistenceWarning } : {}),
                    }) }],
            source: { kind: 'team-router-local-result', form: 'notice', summary, runId, turn },
        });
        try {
            if (entry.owner.status === 'idle' && this.policy.wakeOnResult !== false)
                entry.owner.followup(message);
            else
                entry.owner.inject(message);
        }
        catch {
            this.warn(`${summary}; could not enqueue notice. The saved turn can still be read.`);
        }
    }
    release(owner) {
        for (const entry of this.active.values())
            if (entry.owner === owner) {
                entry.released = true;
                this.clearStallTimer(entry);
                entry.abort.abort(new Error('Local agent owner disposed'));
            }
    }
    async dispose() {
        this.closed = true;
        const pending = [...this.active.values()];
        for (const entry of pending) {
            this.clearStallTimer(entry);
            entry.abort.abort(new Error('Team Router unloaded'));
        }
        await Promise.allSettled(pending.map(entry => entry.done));
    }
}
//# sourceMappingURL=local-agent-turn-driver.js.map