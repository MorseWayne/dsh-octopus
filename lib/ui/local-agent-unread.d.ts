import { type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
export interface LocalAgentUnreadState {
    unreadIds: ReadonlySet<string>;
    soundEnabled: boolean;
}
export declare class LocalAgentUnreadTracker {
    private readonly seenLive;
    private readonly unread;
    private readonly acknowledged;
    private readonly listeners;
    private activeRunId;
    private soundEnabled;
    private snapshot;
    private readonly playChimeFn;
    constructor(options?: {
        playChime?: () => void;
        storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
    });
    private rebuildSnapshot;
    private emit;
    private persistSeen;
    getSnapshot: () => LocalAgentUnreadState;
    subscribe: (listener: () => void) => (() => void);
    setSoundEnabled(enabled: boolean): void;
    setActiveRun(runId: string | null): void;
    markRead(runId: string, finishedAt?: number): void;
    observeRuns(runs: readonly LocalAgentRunSnapshot[]): void;
}
export declare const sharedLocalAgentUnread: LocalAgentUnreadTracker;
export declare function useLocalAgentUnread(): LocalAgentUnreadState & {
    markRead: (runId: string, finishedAt?: number) => void;
    setSoundEnabled: (enabled: boolean) => void;
};
