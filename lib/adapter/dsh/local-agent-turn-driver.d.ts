import type { Agent } from '@deepseek-ai/dsh-agent';
import type { LocalAgentRunTracker, LocalAgentTurnResult } from './local-agent-tracker.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        'team-router-local-result': {
            kind: 'team-router-local-result';
            form: 'notice';
            summary: string;
            runId: string;
            turn: number;
        };
    }
}
export interface LocalExecutionPolicy {
    maxConcurrentPerSession?: number;
    wakeOnResult?: boolean;
    /** Max ms an explicit foreground call (`run_in_background: false`) waits before auto-detaching to background (default 90_000; 0 disables). */
    foregroundDetachMs?: number;
    /** Max ms of silence while waiting on the model before emitting a non-destructive stall notice (default 180_000; 0 disables). */
    modelWaitStallMs?: number;
    /** Max ms of silence while a tool is running before emitting a non-destructive stall notice (default 300_000; 0 disables). */
    toolQuietStallMs?: number;
}
export interface LocalTurnActivity {
    kind?: string;
    summary?: string;
    toolStatus?: 'running' | 'completed' | 'failed';
}
export interface CompletedLocalTurn extends Record<string, unknown> {
    status: 'completed';
    runId: string;
    turn: number;
    response: string;
    durationMs: number;
    threadId?: string;
    usage?: Record<string, unknown>;
}
export declare const DEFAULT_FOREGROUND_DETACH_MS = 90000;
export declare const DEFAULT_MODEL_WAIT_STALL_MS: number;
export declare const DEFAULT_TOOL_QUIET_STALL_MS: number;
/** The continuation offset is a JS string offset, never the middle of a surrogate pair. */
export declare function resultPage(result: LocalAgentTurnResult, offset: number): {
    nextOffset?: number;
    evidence?: import("../../core/agent-adapter.ts").LocalAgentRunEvidence;
    runId: string;
    turn: number;
    status: "completed" | "failed" | "killed";
    response?: string;
    routeSummary?: string;
    accountId?: string;
    error?: string;
    persistenceWarning?: string;
};
/** Owns CLI turns, not native DSH jobs. Admission and opening a tracker turn are synchronous. */
export declare class LocalAgentTurnDriver {
    private readonly active;
    private closed;
    private readonly tracker;
    private readonly live;
    private readonly policy;
    private readonly warn;
    constructor(tracker: LocalAgentRunTracker, live: (owner: Agent) => boolean, policy: LocalExecutionPolicy, warn: (text: string) => void);
    checkAdmission(owner: Agent | undefined, runId?: string): void;
    launch(owner: Agent | undefined, runId: string, turn: number, notify: boolean, work: (signal: AbortSignal) => Promise<CompletedLocalTurn>, foreground?: AbortSignal): Promise<CompletedLocalTurn>;
    /** Promotes an in-flight foreground turn to background without aborting it. Returns false if already settled. */
    detach(runId: string): boolean;
    /** Waits for a foreground turn up to `foregroundDetachMs`, auto-detaching to background if still running. */
    waitOrDetach<R>(runId: string, done: Promise<CompletedLocalTurn>, makeDetachedReceipt: () => R): Promise<CompletedLocalTurn | R>;
    /** Records live activity from a running CLI turn, resetting the stall watchdog. */
    noteActivity(runId: string, activity?: LocalTurnActivity): void;
    private stallLimitMs;
    private clearStallTimer;
    private armStallTimer;
    private onStallTimeout;
    private deliverStall;
    private deliver;
    release(owner: Agent): void;
    dispose(): Promise<void>;
}
