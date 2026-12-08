import * as React from 'react';
import { isLocalAgentRunLive } from "../core/local-agent-runs.js";
const SEEN_STORAGE_KEY = 'dtr:local-agent-seen:v1';
const SOUND_STORAGE_KEY = 'dtr:local-agent-sound:v1';
const MAX_SEEN_ENTRIES = 120;
export class LocalAgentUnreadTracker {
    seenLive = new Set();
    unread = new Set();
    acknowledged = new Map();
    listeners = new Set();
    activeRunId = null;
    soundEnabled = false;
    snapshot = { unreadIds: new Set(), soundEnabled: false };
    playChimeFn;
    constructor(options) {
        this.playChimeFn = options?.playChime ?? playSubtleChime;
        const store = options?.storage === undefined ? safeLocalStorage() : options.storage;
        if (store) {
            try {
                this.soundEnabled = store.getItem(SOUND_STORAGE_KEY) === '1';
            }
            catch { /* ignore */ }
            try {
                const raw = store.getItem(SEEN_STORAGE_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') {
                        for (const [id, ts] of Object.entries(parsed)) {
                            if (typeof ts === 'number' && Number.isFinite(ts)) {
                                this.acknowledged.set(id, ts);
                            }
                        }
                    }
                }
            }
            catch { /* ignore */ }
        }
        this.rebuildSnapshot();
    }
    rebuildSnapshot() {
        this.snapshot = {
            unreadIds: new Set(this.unread),
            soundEnabled: this.soundEnabled,
        };
    }
    emit() {
        this.rebuildSnapshot();
        for (const listener of this.listeners) {
            try {
                listener();
            }
            catch { /* ignore */ }
        }
    }
    persistSeen() {
        const store = safeLocalStorage();
        if (!store)
            return;
        try {
            const entries = [...this.acknowledged.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, MAX_SEEN_ENTRIES);
            store.setItem(SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
        }
        catch { /* ignore */ }
    }
    getSnapshot = () => this.snapshot;
    subscribe = (listener) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };
    setSoundEnabled(enabled) {
        if (this.soundEnabled === enabled)
            return;
        this.soundEnabled = enabled;
        const store = safeLocalStorage();
        if (store) {
            try {
                store.setItem(SOUND_STORAGE_KEY, enabled ? '1' : '0');
            }
            catch { /* ignore */ }
        }
        this.emit();
    }
    setActiveRun(runId) {
        this.activeRunId = runId;
        if (runId) {
            this.markRead(runId);
        }
    }
    markRead(runId, finishedAt = Date.now()) {
        const hadUnread = this.unread.delete(runId);
        const prevAck = this.acknowledged.get(runId) ?? 0;
        if (finishedAt > prevAck) {
            this.acknowledged.set(runId, finishedAt);
            this.persistSeen();
        }
        if (hadUnread)
            this.emit();
    }
    observeRuns(runs) {
        let changed = false;
        let shouldChime = false;
        const presentIds = new Set();
        for (const run of runs) {
            presentIds.add(run.runId);
            if (isLocalAgentRunLive(run.phase)) {
                this.seenLive.add(run.runId);
                if (this.unread.delete(run.runId))
                    changed = true;
                continue;
            }
            if (this.seenLive.has(run.runId)) {
                this.seenLive.delete(run.runId);
                if (run.phase === 'completed') {
                    const doneAt = run.finishedAt ?? run.updatedAt;
                    const ackAt = this.acknowledged.get(run.runId) ?? 0;
                    if (this.activeRunId === run.runId) {
                        if (doneAt > ackAt) {
                            this.acknowledged.set(run.runId, doneAt);
                            this.persistSeen();
                        }
                    }
                    else if (doneAt > ackAt) {
                        if (!this.unread.has(run.runId)) {
                            this.unread.add(run.runId);
                            changed = true;
                            shouldChime = true;
                        }
                    }
                }
            }
        }
        // Prune unread IDs for runs no longer in the list.
        for (const id of [...this.unread]) {
            if (!presentIds.has(id)) {
                this.unread.delete(id);
                changed = true;
            }
        }
        if (changed)
            this.emit();
        if (shouldChime && this.soundEnabled) {
            try {
                this.playChimeFn();
            }
            catch { /* ignore audio errors */ }
        }
    }
}
function safeLocalStorage() {
    try {
        return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
    }
    catch {
        return null;
    }
}
function playSubtleChime() {
    if (typeof window === 'undefined')
        return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx)
        return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
    gain.connect(ctx.destination);
    const osc1 = ctx.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(660, now);
    osc1.frequency.setValueAtTime(880, now + 0.11);
    osc1.connect(gain);
    osc1.start(now);
    osc1.stop(now + 0.34);
    osc1.onended = () => {
        void ctx.close().catch(() => { });
    };
}
export const sharedLocalAgentUnread = new LocalAgentUnreadTracker();
export function useLocalAgentUnread() {
    const snap = React.useSyncExternalStore(sharedLocalAgentUnread.subscribe, sharedLocalAgentUnread.getSnapshot, sharedLocalAgentUnread.getSnapshot);
    const markRead = React.useCallback((runId, finishedAt) => {
        sharedLocalAgentUnread.markRead(runId, finishedAt);
    }, []);
    const setSoundEnabled = React.useCallback((enabled) => {
        sharedLocalAgentUnread.setSoundEnabled(enabled);
    }, []);
    return { ...snap, markRead, setSoundEnabled };
}
//# sourceMappingURL=local-agent-unread.js.map