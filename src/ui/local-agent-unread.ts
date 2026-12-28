import * as React from 'react';
import { visibleInSession, isLocalAgentRunLive, type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';

const SEEN_STORAGE_KEY = 'dtr:local-agent-seen:v1';
const SOUND_STORAGE_KEY = 'dtr:local-agent-sound:v1';
const MAX_SEEN_ENTRIES = 120;

export interface LocalAgentUnreadState {
  unreadIds: ReadonlySet<string>;
  soundEnabled: boolean;
}

export class LocalAgentUnreadTracker {
  private readonly seenLive = new Set<string>();
  private readonly unread = new Map<string, string | undefined>();
  private readonly acknowledged = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private activeRunId: string | null = null;
  private soundEnabled = false;
  private snapshot: LocalAgentUnreadState = { unreadIds: new Set(), soundEnabled: false };
  private readonly playChimeFn: () => void;

  constructor(options?: { playChime?: () => void; storage?: Pick<Storage, 'getItem' | 'setItem'> | null }) {
    this.playChimeFn = options?.playChime ?? playSubtleChime;
    const store = options?.storage === undefined ? safeLocalStorage() : options.storage;
    if (store) {
      try {
        this.soundEnabled = store.getItem(SOUND_STORAGE_KEY) === '1';
      } catch { /* ignore */ }
      try {
        const raw = store.getItem(SEEN_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object') {
            for (const [id, ts] of Object.entries(parsed)) {
              if (typeof ts === 'number' && Number.isFinite(ts)) {
                this.acknowledged.set(id, ts);
              }
            }
          }
        }
      } catch { /* ignore */ }
    }
    this.rebuildSnapshot();
  }

  private rebuildSnapshot(): void {
    this.snapshot = {
      unreadIds: new Set(this.unread.keys()),
      soundEnabled: this.soundEnabled,
    };
  }

  private emit(): void {
    this.rebuildSnapshot();
    for (const listener of this.listeners) {
      try { listener(); } catch { /* ignore */ }
    }
  }

  private persistSeen(): void {
    const store = safeLocalStorage();
    if (!store) return;
    try {
      const entries = [...this.acknowledged.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_SEEN_ENTRIES);
      store.setItem(SEEN_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch { /* ignore */ }
  }

  getSnapshot = (): LocalAgentUnreadState => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  setSoundEnabled(enabled: boolean): void {
    if (this.soundEnabled === enabled) return;
    this.soundEnabled = enabled;
    const store = safeLocalStorage();
    if (store) {
      try { store.setItem(SOUND_STORAGE_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
    }
    this.emit();
  }

  setActiveRun(runId: string | null): void {
    this.activeRunId = runId;
    if (runId) {
      this.markRead(runId);
    }
  }

  markRead(runId: string, finishedAt = Date.now()): void {
    const hadUnread = this.unread.delete(runId);
    const prevAck = this.acknowledged.get(runId) ?? 0;
    if (finishedAt > prevAck) {
      this.acknowledged.set(runId, finishedAt);
      this.persistSeen();
    }
    if (hadUnread) this.emit();
  }

  observeRuns(runs: readonly LocalAgentRunSnapshot[], sessionId?: string): void {
    let changed = false;
    let shouldChime = false;
    const presentIds = new Set<string>();

    for (const run of runs) {
      if (sessionId && run.sessionId !== sessionId) continue;
      if (run.sessionId && !visibleInSession(run, run.sessionId)) {
        this.seenLive.delete(run.runId);
        continue;
      }
      presentIds.add(run.runId);
      if (isLocalAgentRunLive(run.phase)) {
        this.seenLive.add(run.runId);
        if (this.unread.delete(run.runId)) changed = true;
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
          } else if (doneAt > ackAt) {
            if (!this.unread.has(run.runId)) {
              this.unread.set(run.runId, run.sessionId);
              changed = true;
              shouldChime = true;
            }
          }
        }
      }
    }

    // Prune unread IDs for runs no longer in the list.
    for (const [id, owner] of this.unread) {
      if ((!sessionId || sessionId === owner) && !presentIds.has(id)) {
        this.unread.delete(id);
        changed = true;
      }
    }

    if (changed) this.emit();
    if (shouldChime && this.soundEnabled) {
      try { this.playChimeFn(); } catch { /* ignore audio errors */ }
    }
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function playSubtleChime(): void {
  if (typeof window === 'undefined') return;
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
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
    void ctx.close().catch(() => {});
  };
}

export const sharedLocalAgentUnread = new LocalAgentUnreadTracker();

export function useLocalAgentUnread(): LocalAgentUnreadState & {
  markRead: (runId: string, finishedAt?: number) => void;
  setSoundEnabled: (enabled: boolean) => void;
} {
  const snap = React.useSyncExternalStore(
    sharedLocalAgentUnread.subscribe,
    sharedLocalAgentUnread.getSnapshot,
    sharedLocalAgentUnread.getSnapshot,
  );
  const markRead = React.useCallback((runId: string, finishedAt?: number) => {
    sharedLocalAgentUnread.markRead(runId, finishedAt);
  }, []);
  const setSoundEnabled = React.useCallback((enabled: boolean) => {
    sharedLocalAgentUnread.setSoundEnabled(enabled);
  }, []);
  return { ...snap, markRead, setSoundEnabled };
}
