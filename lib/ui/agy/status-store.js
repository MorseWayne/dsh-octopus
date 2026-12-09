import { initialSnapshot, reduceSnapshot } from "./snapshot-state.js";
export function isValidSnapshot(v) {
    if (!v || typeof v !== 'object')
        return false;
    const s = v;
    return Number.isFinite(s.updatedAt) && Array.isArray(s.accounts) && Array.isArray(s.sessions)
        && s.sessions.every(row => row && typeof row.dshSessionKey === 'string' && row.dshSessionKey.trim().length > 0);
}
async function defaultFetchStatus() {
    if (typeof fetch !== 'function')
        return null;
    const res = await fetch('/plugins/agy-acp/status');
    if (!res.ok)
        return null;
    const data = await res.json();
    return isValidSnapshot(data) ? data : null;
}
function defaultCreateEventSource(url) {
    const Ctor = globalThis.EventSource;
    if (typeof Ctor !== 'function')
        return null;
    return new Ctor(url);
}
/**
 * Shared singleton SSE + Snapshot store with ref-counted grace-period teardown.
 * Multiple UI mounts (header badge, modal, settings section, plugin row) share ONE EventSource.
 */
export function createStatusStore(deps = {}) {
    const fetchStatus = deps.fetchStatus ?? defaultFetchStatus;
    const createEventSource = deps.createEventSource ?? defaultCreateEventSource;
    const closeGraceMs = deps.closeGraceMs ?? 1_500;
    const setTimer = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimeoutFn ?? ((id) => clearTimeout(id));
    let state = initialSnapshot;
    const listeners = new Set();
    let es = null;
    let onStatusHandler = null;
    let onErrorHandler = null;
    let closeTimer = null;
    let generation = 0;
    let inFlightFetch = false;
    let disposed = false;
    const emit = () => {
        for (const listener of [...listeners]) {
            try {
                listener();
            }
            catch {
                // isolate subscriber errors
            }
        }
    };
    const commit = (next) => {
        if (next.status === state.status && next.stream === state.stream && next.failed === state.failed) {
            return;
        }
        state = next;
        emit();
    };
    const dispatch = (event) => {
        if (disposed)
            return;
        commit(reduceSnapshot(state, event));
    };
    const closeConnection = (resetLiveToConnecting) => {
        generation++;
        if (es) {
            if (onStatusHandler)
                es.removeEventListener('status', onStatusHandler);
            if (onErrorHandler)
                es.removeEventListener('error', onErrorHandler);
            try {
                es.close();
            }
            catch {
                // ignore close errors
            }
            es = null;
            onStatusHandler = null;
            onErrorHandler = null;
        }
        if (resetLiveToConnecting && !disposed && state.stream === 'live') {
            // Never show a stale snapshot as live after closing SSE during idle grace teardown.
            commit({ ...state, stream: 'connecting' });
        }
    };
    const ensureConnected = () => {
        if (disposed)
            return;
        if (closeTimer !== null) {
            clearTimer(closeTimer);
            closeTimer = null;
        }
        if (!es) {
            const gen = ++generation;
            const created = createEventSource('/plugins/agy-acp/events');
            if (created) {
                es = created;
                onStatusHandler = (ev) => {
                    if (disposed || gen !== generation)
                        return;
                    try {
                        const parsed = JSON.parse(ev.data);
                        if (isValidSnapshot(parsed)) {
                            dispatch({ type: 'sse', value: parsed });
                        }
                    }
                    catch {
                        // ignore malformed frame
                    }
                };
                onErrorHandler = () => {
                    if (disposed || gen !== generation)
                        return;
                    dispatch({ type: 'disconnect' });
                };
                created.addEventListener('status', onStatusHandler);
                created.addEventListener('error', onErrorHandler);
            }
        }
        if (!state.status && !inFlightFetch) {
            const gen = generation;
            inFlightFetch = true;
            void fetchStatus()
                .then((snap) => {
                inFlightFetch = false;
                if (disposed || gen !== generation)
                    return;
                dispatch(snap ? { type: 'initial', value: snap } : { type: 'readFailed' });
            })
                .catch(() => {
                inFlightFetch = false;
                if (disposed || gen !== generation)
                    return;
                dispatch({ type: 'readFailed' });
            });
        }
    };
    return {
        getSnapshot() {
            return state;
        },
        subscribe(listener) {
            listeners.add(listener);
            ensureConnected();
            let active = true;
            return () => {
                if (!active)
                    return;
                active = false;
                listeners.delete(listener);
                if (listeners.size === 0 && closeTimer === null && !disposed) {
                    closeTimer = setTimer(() => {
                        closeTimer = null;
                        if (listeners.size === 0) {
                            closeConnection(true);
                        }
                    }, closeGraceMs);
                }
            };
        },
        applyStatus(next) {
            if (isValidSnapshot(next)) {
                dispatch({ type: 'action', value: next });
            }
        },
        dispose() {
            disposed = true;
            if (closeTimer !== null) {
                clearTimer(closeTimer);
                closeTimer = null;
            }
            closeConnection(false);
            listeners.clear();
        },
    };
}
let sharedStore = null;
export function getSharedStatusStore() {
    if (!sharedStore) {
        sharedStore = createStatusStore();
    }
    return sharedStore;
}
//# sourceMappingURL=status-store.js.map