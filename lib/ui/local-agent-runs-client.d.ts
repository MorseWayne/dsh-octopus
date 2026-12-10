import { type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection, type WorktreeStorageSnapshot, type WorktreeCleanupResult, type LocalAgentDiffResponse, type LocalAgentFileDiffResponse, type LocalAgentRunSnapshot, type LocalAgentWorktreeMergeStrategy } from '../core/local-agent-runs.ts';
import type { LocalAgentId } from '../core/local-agents.ts';
export declare const LOCAL_AGENT_RUN_TAB_ID = "dsh-team-router:local-agent-run";
export declare const LOCAL_AGENT_RUN_TAB_KIND = "local-agent-run";
export declare const LOCAL_AGENT_RUN_ADDRESS_PREFIX = "dsh-resource://local-agent/run/";
export declare function localAgentRunAddress(runId: string): string;
export declare function parseLocalAgentRunAddress(value: string): string | undefined;
type OpenRunHandler = (runId: string) => void;
export declare function registerLocalAgentSidebarOpener(opener: OpenRunHandler | undefined): () => void;
export declare function canOpenLocalAgentRunInSidebar(): boolean;
export declare function openLocalAgentRunInSidebar(runId: string): boolean;
export declare function localAgentRunsUrl(baseHref: string, origin: string, query?: string | {
    sessionId?: string;
    runId?: string;
}): URL | undefined;
export declare function localAgentCancelUrl(baseHref: string, origin: string): URL | undefined;
export declare function fetchLocalAgentRuns(sessionId?: string, signal?: AbortSignal): Promise<{
    runs: LocalAgentRunSnapshot[];
    error?: string;
}>;
export declare function fetchLocalAgentRunDetail(runId: string, signal?: AbortSignal): Promise<{
    run?: LocalAgentRunSnapshot;
    notFound?: boolean;
    error?: string;
}>;
export declare function cancelLocalAgentRun(runId: string, turn: number): Promise<boolean>;
export declare function deleteLocalAgentRun(runId: string, options?: {
    discardWorktree?: boolean;
    onlySettled?: boolean;
}): Promise<{
    ok: true;
    runId: string;
} | {
    ok: false;
    error: string;
}>;
export declare function resumeLocalAgentRun(runId: string, prompt: string, options?: {
    model?: string;
    effort?: string;
}): Promise<{
    ok: true;
    turn: number;
} | {
    ok: false;
    error: string;
}>;
export declare function queueLocalAgentAction(runId: string, req: {
    action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
    itemId?: string;
    prompt?: string;
    model?: string;
    effort?: string;
}): Promise<{
    ok: true;
    queued?: number;
    steered?: boolean;
    turn?: number;
} | {
    ok: false;
    error: string;
}>;
export declare function handoffLocalAgentRun(runId: string, req: {
    targetAgent: LocalAgentId;
    model?: string;
    effort?: string;
    prompt?: string;
    shareWorktree?: boolean;
    approvalPolicy?: import('../core/agent-adapter.ts').DelegatedApprovalPolicy;
}): Promise<{
    ok: true;
    runId: string;
    turn: number;
} | {
    ok: false;
    error: string;
}>;
export declare function fetchLocalAgentDiff(runId: string, options?: {
    mode?: 'summary' | 'full';
    signal?: AbortSignal;
} | AbortSignal): Promise<{
    ok: false;
    error: string;
} | {
    ok: true;
    diff: LocalAgentDiffResponse;
}>;
export declare function fetchLocalAgentFileDiff(runId: string, path: string, options?: {
    force?: boolean;
    signal?: AbortSignal;
}): Promise<{
    ok: false;
    error: string;
} | {
    ok: true;
    diff: LocalAgentFileDiffResponse;
}>;
export declare function mergeLocalAgentWorktree(runId: string, options?: {
    strategy?: LocalAgentWorktreeMergeStrategy;
    commitMessage?: string;
}): Promise<{
    ok: true;
    message: string;
    run?: LocalAgentRunSnapshot;
} | {
    ok: false;
    conflict?: boolean;
    error: string;
}>;
export declare function discardLocalAgentWorktree(runId: string): Promise<{
    ok: true;
    run?: LocalAgentRunSnapshot;
} | {
    ok: false;
    error: string;
}>;
type WorktreeError = {
    ok: false;
    error: string;
};
type StorageResult = {
    ok: true;
    snapshot: WorktreeStorageSnapshot;
} | WorktreeError;
type ReconcileResult = {
    ok: true;
    reconciled: number;
    cleaned: string[];
    snapshot: WorktreeStorageSnapshot;
} | WorktreeError;
export declare function fetchWorktreeStorage(): Promise<StorageResult>;
export declare function reconcileWorktrees(options?: {
    runId?: string;
    autoClean?: boolean;
}): Promise<ReconcileResult>;
export declare function cleanupWorktrees(options: {
    mode: 'safe';
} | {
    mode: 'selected';
    ids: string[];
}): Promise<WorktreeCleanupResult>;
export interface LocalAgentRunsState {
    runs: readonly LocalAgentRunSnapshot[];
    loading: boolean;
    error?: string;
}
export declare function observeLocalAgentRunsList(sessionId?: string): {
    getSnapshot: () => LocalAgentRunsState;
    subscribe: (listener: () => void) => () => void;
};
export declare function useLocalAgentRuns(sessionId?: string): {
    runs: readonly LocalAgentRunSnapshot[];
    loading: boolean;
    error?: string;
    refresh: () => void;
    cancelRun: (runId: string, turn: number) => Promise<boolean>;
    deleteRun: (runId: string, options?: {
        discardWorktree?: boolean;
        onlySettled?: boolean;
    }) => Promise<{
        ok: true;
        runId: string;
    } | {
        ok: false;
        error: string;
    }>;
};
export interface LocalAgentRunDetailState {
    run?: LocalAgentRunSnapshot;
    loading: boolean;
    notFound: boolean;
    error?: string;
}
export declare function useLocalAgentRunDetail(runId?: string): LocalAgentRunDetailState & {
    refresh: () => void;
    cancel: () => Promise<boolean>;
    resume: (prompt: string, options?: {
        model?: string;
        effort?: string;
    }) => Promise<{
        ok: true;
        turn: number;
    } | {
        ok: false;
        error: string;
    }>;
    queueAction: (req: {
        action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
        itemId?: string;
        prompt?: string;
        model?: string;
        effort?: string;
    }) => Promise<{
        ok: true;
        queued?: number;
        steered?: boolean;
        turn?: number;
    } | {
        ok: false;
        error: string;
    }>;
    handoff: (req: {
        targetAgent: LocalAgentId;
        model?: string;
        effort?: string;
        prompt?: string;
        shareWorktree?: boolean;
        approvalPolicy?: import('../core/agent-adapter.ts').DelegatedApprovalPolicy;
    }) => Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        error: string;
    }>;
};
export declare const startWorkbenchRun: (req: LocalAgentStartRequest) => Promise<{
    runId: string;
}>;
export declare const previewWorkbenchRoute: (req: LocalAgentPreviewRequest) => Promise<{
    selection: LocalAgentPreviewSelection;
}>;
export {};
