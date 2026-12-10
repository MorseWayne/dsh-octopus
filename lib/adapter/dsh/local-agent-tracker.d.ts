import type { Context } from '@deepseek-ai/cordis';
import { type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection, type LocalAgentDiffResponse, type LocalAgentFileDiffResponse, type LocalAgentQueuedPrompt, type LocalAgentRunEventKind, type LocalAgentRunPhase, type LocalAgentRunReviewInfo, type LocalAgentRunSnapshot, type LocalAgentTranscriptItem, type LocalAgentWorktreeInfo, type WorktreeCleanupResult, type WorktreeStorageSnapshot } from '../../core/local-agent-runs.ts';
import { type LocalAgentId, type TaskConstraints, type DelegatedApprovalPolicy } from '../../core/local-agents.ts';
import { type LocalAgentTurnResult } from './local-agent-turn-history.ts';
import type { WorktreeMergeOptions, WorktreeMergeResult } from './local-agent-worktree.ts';
export type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
export interface StartTrackedRunInput {
    sessionId?: string;
    callId?: string;
    background: boolean;
    category: string;
    description: string;
    prompt?: string;
    readOnly: boolean;
    cwd?: string;
    worktree?: LocalAgentWorktreeInfo;
    handoffFromRunId?: string;
    agent?: LocalAgentId;
    agentLabel?: string;
    accountId?: string;
    routeSummary?: string;
    model?: string;
    effort?: string | null;
    cliModel?: string;
    cliEffort?: string;
}
export interface LocalAgentTrackerChange {
    type: 'upsert' | 'delete';
    runId: string;
    sessionId?: string;
}
export interface LocalAgentResumeOptions {
    approvalPolicy?: DelegatedApprovalPolicy;
    accountId?: string;
    constraints?: TaskConstraints;
    model?: string;
    effort?: string;
    fast?: boolean;
}
export interface LocalAgentQueueRequest {
    action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
    itemId?: string;
    prompt?: string;
    model?: string;
    effort?: string;
}
export interface LocalAgentHandoffRequest {
    accountId?: string;
    targetAgent: LocalAgentId;
    model?: string;
    effort?: string;
    prompt?: string;
    shareWorktree?: boolean;
    approvalPolicy?: DelegatedApprovalPolicy;
}
export interface LocalAgentRouteActions {
    delete?: (runId: string, options?: {
        discardWorktree?: boolean;
        onlySettled?: boolean;
    }) => Promise<{
        ok: true;
        runId: string;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    start?: (req: LocalAgentStartRequest) => Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    preview?: (req: LocalAgentPreviewRequest) => Promise<{
        ok: true;
        selection: LocalAgentPreviewSelection;
    } | {
        ok: false;
        refused: true;
        error: string;
    }>;
    resume?: (runId: string, prompt: string, options?: LocalAgentResumeOptions) => Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    queue?: (runId: string, req: LocalAgentQueueRequest) => Promise<{
        ok: true;
        runId: string;
        queued?: number;
        steered?: boolean;
        turn?: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    handoff?: (runId: string, req: LocalAgentHandoffRequest) => Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    fileDiff?: (runId: string, path: string, options: {
        force: boolean;
    }) => Promise<{
        ok: true;
        diff: LocalAgentFileDiffResponse;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    diff?: (runId: string, options?: {
        mode?: 'summary' | 'full';
    }) => Promise<{
        ok: true;
        diff: LocalAgentDiffResponse;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    merge?: (runId: string, options?: WorktreeMergeOptions) => Promise<{
        ok: true;
        result: WorktreeMergeResult;
        run?: LocalAgentRunSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
        conflict?: boolean;
    }>;
    discard?: (runId: string) => Promise<{
        ok: true;
        run?: LocalAgentRunSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    worktrees?: () => Promise<{
        ok: true;
        snapshot: WorktreeStorageSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    reconcileWorktrees?: (options?: {
        runId?: string;
        autoClean?: boolean;
    }) => Promise<{
        ok: true;
        reconciled: number;
        cleaned: string[];
        snapshot: WorktreeStorageSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    cleanupWorktrees?: (options: {
        mode: 'safe';
    } | {
        mode: 'selected';
        ids: string[];
    }) => Promise<WorktreeCleanupResult & {
        status?: number;
    }>;
}
export interface LocalAgentTrackerOptions {
    storagePath?: string;
    onRunSettled?: (snapshot: LocalAgentRunSnapshot) => void;
    onRunEvicted?: (snapshot: LocalAgentRunSnapshot) => void;
}
export declare class LocalAgentRunTracker {
    private readonly records;
    private readonly listeners;
    private readonly pendingNotifyTimers;
    private readonly storagePath;
    private readonly onRunSettled;
    private readonly onRunEvicted;
    private persistTimer;
    private indexWarning;
    constructor(options?: LocalAgentTrackerOptions);
    subscribe(listener: (change: LocalAgentTrackerChange) => void): () => void;
    private emitChange;
    private dispatchChange;
    private schedulePersist;
    flushToDisk(): void;
    private loadFromDisk;
    start(input: StartTrackedRunInput): string;
    prepareResume(runId: string, prompt: string): {
        turn: number;
        snapshot: LocalAgentRunSnapshot;
    } | undefined;
    setCancel(runId: string, cancel: ((reason?: string) => void) | undefined): void;
    updateMeta(runId: string, patch: Partial<Pick<LocalAgentRunSnapshot, 'evidence' | 'accountId' | 'routeSummary' | 'background' | 'jobId' | 'agent' | 'agentLabel' | 'model' | 'effort' | 'cliModel' | 'cliEffort' | 'selectionMode' | 'cwd' | 'readOnly' | 'threadId' | 'usage' | 'continuationMode' | 'fastApplied'>> & {
        review?: LocalAgentRunReviewInfo;
        worktree?: LocalAgentWorktreeInfo;
    }): void;
    updateWorktree(runId: string, worktree: LocalAgentWorktreeInfo): LocalAgentRunSnapshot | undefined;
    setPhase(runId: string, phase: LocalAgentRunPhase, phaseDetail?: string, recordEvent?: boolean): void;
    upsertTranscript(runId: string, item: LocalAgentTranscriptItem): void;
    appendEvent(runId: string, kind: LocalAgentRunEventKind, summary: string, detail?: string): void;
    finish(runId: string, outcome: {
        phase: 'completed' | 'failed' | 'killed';
        phaseDetail?: string;
        durationMs?: number;
        threadId?: string;
        usage?: Record<string, unknown>;
        response?: string;
        error?: string;
    }, expectedTurn?: number): LocalAgentTurnResult | undefined;
    turnResult(runId: string, turn: number): LocalAgentTurnResult | undefined;
    enqueuePrompt(runId: string, item: {
        prompt: string;
        model?: string;
        effort?: string;
    }): LocalAgentQueuedPrompt | undefined;
    removeQueuedPrompt(runId: string, itemId: string): boolean;
    clearQueuedPrompts(runId: string): void;
    shiftQueuedPrompt(runId: string): LocalAgentQueuedPrompt | undefined;
    setQueuePaused(runId: string, paused: boolean): void;
    private withIndexWarning;
    cancel(runId: string, reason?: string, expectedTurn?: number): 'requested' | 'already-finished' | 'not-found' | 'turn-mismatch';
    get(runId: string, includeDetail?: boolean): LocalAgentRunSnapshot | undefined;
    delete(runId: string): boolean;
    list(sessionId?: string): LocalAgentRunSnapshot[];
    private prune;
}
export declare function localAgentRunsRoute(tracker: LocalAgentRunTracker): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentStreamRoute(tracker: LocalAgentRunTracker): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentCancelRoute(tracker: LocalAgentRunTracker): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentResumeRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentQueueRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentHandoffRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentDiffRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentMergeRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentDeleteRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    auth: "required";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentDiscardRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentWorktreesRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    auth: "required";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentWorktreesReconcileRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    auth: "required";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentWorktreesCleanupRoute(actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    auth: "required";
    fetch(request: Request): Promise<Response>;
};
export declare function workbenchRoute(kind: 'start' | 'preview', actions: LocalAgentRouteActions): {
    path: string;
    methods: readonly ["POST"];
    requestBody: "buffered";
    auth: "required";
    fetch(request: Request): Promise<Response>;
};
export declare function installLocalAgentRunRoutes(ctx: Context, tracker: LocalAgentRunTracker, actions?: LocalAgentRouteActions): void;
