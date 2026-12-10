import type { DelegatedApprovalPolicy, LocalAgentRunEvidence, RouteDecisionExplanation } from './agent-adapter.ts';
import type { LocalAgentId, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
export type { LocalAgentRunEvidence } from './agent-adapter.ts';
/** Owner-only read/stream/control routes for live and recent local agent runs. */
export declare const LOCAL_AGENT_RUNS_PATH = "api/team-router/local-agents/runs";
export declare const LOCAL_AGENT_STREAM_PATH = "api/team-router/local-agents/runs/stream";
export declare const LOCAL_AGENT_CANCEL_PATH = "api/team-router/local-agents/runs/cancel";
export declare const LOCAL_AGENT_DELETE_PATH = "api/team-router/local-agents/runs/delete";
export declare const LOCAL_AGENT_RESUME_PATH = "api/team-router/local-agents/runs/resume";
export declare const LOCAL_AGENT_DIFF_PATH = "api/team-router/local-agents/runs/diff";
export declare const LOCAL_AGENT_MERGE_PATH = "api/team-router/local-agents/runs/merge";
export declare const LOCAL_AGENT_DISCARD_PATH = "api/team-router/local-agents/runs/discard";
export declare const LOCAL_AGENT_QUEUE_PATH = "api/team-router/local-agents/runs/queue";
export declare const LOCAL_AGENT_HANDOFF_PATH = "api/team-router/local-agents/runs/handoff";
export declare const LOCAL_AGENT_START_PATH: string;
export declare const LOCAL_AGENT_PREVIEW_PATH = "api/team-router/local-agents/preview";
export declare const LOCAL_AGENT_WORKTREES_PATH = "api/team-router/local-agents/worktrees";
export declare const LOCAL_AGENT_WORKTREES_CLEANUP_PATH = "api/team-router/local-agents/worktrees/cleanup";
export declare const LOCAL_AGENT_WORKTREES_RECONCILE_PATH = "api/team-router/local-agents/worktrees/reconcile";
export declare const OCTOPUS_RUNS_PATH = "api/octopus/runs";
export declare const OCTOPUS_PREVIEW_PATH = "api/octopus/routing/preview";
export declare const OCTOPUS_WORKTREES_PATH = "api/octopus/worktrees";
export declare function octopusRunPath(legacy: string): string;
export interface LocalAgentPreviewRequest {
    category?: string;
    agent?: string;
    accountId?: string;
    model?: string;
    effort?: string;
    worktree?: boolean;
    writeMode?: LocalAgentWritePolicy;
    approvalPolicy?: DelegatedApprovalPolicy;
    workload?: string;
    requiresWorktree?: boolean;
    difficulty?: 'light' | 'standard' | 'heavy';
    depth?: 'routine' | 'complex';
    focus?: string;
    requiresStrictReadOnly?: boolean;
    requiresResume?: boolean;
    requiresImage?: boolean;
    requiresMcpBridge?: boolean;
    refresh?: boolean;
}
export interface LocalAgentStartRequest extends LocalAgentPreviewRequest {
    prompt: string;
    description?: string;
    cwd?: string;
    sessionId?: string;
}
export interface LocalAgentPreviewSelection {
    agent: string;
    agentLabel: string;
    accountId?: string;
    model: string;
    effort?: string;
    cliModel: string;
    cliEffort?: string;
    selectionMode: LocalAgentSelectionMode;
    writeBoundary: LocalAgentWritePolicy;
    approvalPolicy: DelegatedApprovalPolicy;
    explanation: RouteDecisionExplanation;
}
export type LocalAgentRunPhase = 'selecting' | 'reviewing' | 'running' | 'completed' | 'failed' | 'killed';
export type LocalAgentRunEventKind = 'meta' | 'phase' | 'thinking' | 'tool' | 'message' | 'error';
export interface LocalAgentRunEvent {
    seq: number;
    at: number;
    kind: LocalAgentRunEventKind;
    summary: string;
    detail?: string;
}
export type LocalAgentWorktreeMergeStrategy = 'merge' | 'squash';
export type WorktreeReconcileState = 'pending_changes' | 'empty' | 'merged_external' | 'diverged' | 'missing';
export type WorktreeStorageClassification = 'live' | 'pending_changes' | 'empty' | 'merged_external' | 'diverged' | 'orphan_clean' | 'orphan_dirty' | 'missing';
export interface WorktreeStorageItem {
    id: string;
    dirName: string;
    path: string;
    branch?: string;
    baseBranch?: string;
    repoRoot?: string;
    repoName?: string;
    runId?: string;
    runDescription?: string;
    runPhase?: LocalAgentRunPhase;
    sessionId?: string;
    worktreeStatus?: LocalAgentWorktreeInfo['status'];
    classification: WorktreeStorageClassification;
    safeToAutoClean: boolean;
    hasChanges: boolean;
    changedFilesCount?: number;
    additions?: number;
    deletions?: number;
    sizeBytes: number;
    updatedAt: number;
    detail?: string;
}
export interface WorktreeStorageSnapshot {
    baseDir: string;
    totalCount: number;
    totalBytes: number;
    safeCleanCount: number;
    safeCleanBytes: number;
    pendingCount: number;
    orphanCount: number;
    liveCount: number;
    autoCleanDays: number;
    items: WorktreeStorageItem[];
    scannedAt: number;
}
export type WorktreeCleanupResult = {
    ok: true;
    cleaned: string[];
    skipped: Array<{
        id: string;
        reason: string;
    }>;
    freedBytes: number;
    snapshot: WorktreeStorageSnapshot;
} | {
    ok: false;
    error: string;
};
export interface LocalAgentWorktreeSetupSummary {
    copied: string[];
    linked: string[];
    setupRan?: boolean;
    warnings?: string[];
}
export interface LocalAgentWorktreeInfo {
    directoryIdentity?: string;
    path: string;
    branch: string;
    baseBranch: string;
    baseCommit: string;
    baselineCommit?: string;
    syncedDirtyFiles?: number;
    repoRoot: string;
    status: 'active' | 'merged' | 'discarded' | 'handed_off';
    mergedAt?: number;
    mergedVia?: 'ui' | 'external' | 'agent' | undefined;
    discardedAt?: number;
    handedOffToRunId?: string;
    mergeCommit?: string;
    mergeStrategy?: LocalAgentWorktreeMergeStrategy;
    reconciledAt?: number | undefined;
    reconcileState?: WorktreeReconcileState | undefined;
    reconcileDetail?: string | undefined;
    setup?: LocalAgentWorktreeSetupSummary;
}
export interface LocalAgentQueuedPrompt {
    id: string;
    prompt: string;
    createdAt: number;
    model?: string;
    effort?: string;
}
export interface LocalAgentDiffFile {
    oldPath?: string;
    binary?: boolean;
    generated?: boolean;
    sizeBytes?: number;
    path: string;
    status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
    additions: number;
    deletions: number;
}
export interface LocalAgentFileDiffResponse extends Omit<LocalAgentDiffFile, 'generated'> {
    runId: string;
    diff: string;
    binary: boolean;
    truncated: boolean;
    tooLarge?: boolean;
    missing?: boolean;
}
export interface LocalAgentDiffResponse {
    mode?: 'summary' | 'full';
    runId: string;
    worktree: LocalAgentWorktreeInfo;
    files: LocalAgentDiffFile[];
    diff: string;
    truncated: boolean;
    hasChanges: boolean;
}
export type LocalAgentTranscriptItem = {
    id: string;
    kind: 'user';
    at: number;
    text: string;
    turn?: number;
} | {
    id: string;
    kind: 'status';
    at: number;
    title: string;
    detail?: string;
    tone?: 'neutral' | 'info' | 'success' | 'warning' | 'error';
} | {
    id: string;
    kind: 'thinking';
    startedAt: number;
    updatedAt: number;
    title?: string;
    text: string;
    streaming?: boolean;
    durationMs?: number;
} | {
    id: string;
    kind: 'tool';
    startedAt: number;
    updatedAt: number;
    toolName: string;
    title: string;
    summary?: string;
    command?: string;
    input?: string;
    output?: string;
    exitCode?: number;
    durationMs?: number;
    status: 'running' | 'completed' | 'failed';
} | {
    id: string;
    kind: 'message';
    startedAt: number;
    updatedAt: number;
    text: string;
    streaming?: boolean;
    durationMs?: number;
};
export interface LocalAgentRunReviewInfo {
    status: string;
    reviewer?: string;
    decision?: unknown;
    candidates?: number;
    reason?: string;
}
export interface LocalAgentRunSnapshot {
    evidence?: LocalAgentRunEvidence;
    runId: string;
    callId?: string;
    jobId?: string;
    sessionId?: string;
    background: boolean;
    category: string;
    description: string;
    prompt?: string;
    agent?: LocalAgentId;
    agentLabel?: string;
    accountId?: string;
    routeSummary?: string;
    model?: string;
    effort?: string | null;
    cliModel?: string;
    cliEffort?: string;
    selectionMode?: string;
    readOnly: boolean;
    cwd?: string;
    worktree?: LocalAgentWorktreeInfo;
    phase: LocalAgentRunPhase;
    phaseDetail?: string;
    review?: LocalAgentRunReviewInfo;
    startedAt: number;
    updatedAt: number;
    finishedAt?: number;
    durationMs?: number;
    turns?: number;
    threadId?: string;
    usage?: Record<string, unknown>;
    error?: string;
    responsePreview?: string;
    response?: string;
    events: LocalAgentRunEvent[];
    transcript?: LocalAgentTranscriptItem[];
    queuedPrompts?: LocalAgentQueuedPrompt[];
    queuePaused?: boolean;
    handoffFromRunId?: string;
    continuationMode?: 'new_thread' | 'resumed_thread' | 'restarted_with_history';
    fastApplied?: boolean;
    canCancel: boolean;
    canResume?: boolean;
}
export declare function isLocalAgentRunLive(phase: LocalAgentRunPhase): boolean;
export declare function canResumeLocalAgentRun(snapshot: Pick<LocalAgentRunSnapshot, 'phase' | 'threadId' | 'agent' | 'worktree'>): boolean;
/** Slice a string without splitting a UTF-16 surrogate pair at the boundary. */
export declare function safeSlice(value: string, maxChars: number): string;
export declare function truncateRunText(value: string, maxChars: number): string;
export declare function summarizeRunTokens(usage?: Record<string, unknown>): string | undefined;
export declare function formatRunDuration(ms: number): string;
