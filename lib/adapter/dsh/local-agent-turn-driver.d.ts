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
/** The continuation offset is a JS string offset, never the middle of a surrogate pair. */
export declare function resultPage(result: LocalAgentTurnResult, offset: number): {
    nextOffset?: number;
    runId: string;
    turn: number;
    status: "completed" | "failed" | "killed";
    response?: string;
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
    checkAdmission(owner: Agent, runId?: string): void;
    launch(owner: Agent, runId: string, turn: number, notify: boolean, work: (signal: AbortSignal) => Promise<CompletedLocalTurn>, foreground?: AbortSignal): Promise<CompletedLocalTurn>;
    private deliver;
    release(owner: Agent): void;
    dispose(): Promise<void>;
}
