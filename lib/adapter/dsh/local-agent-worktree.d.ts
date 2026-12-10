import { type LocalAgentDiffResponse, type LocalAgentFileDiffResponse, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo, type LocalAgentWorktreeMergeStrategy, type WorktreeCleanupResult, type WorktreeReconcileState, type WorktreeStorageItem, type WorktreeStorageSnapshot } from '../../core/local-agent-runs.ts';
export interface WorktreeReconcileOutcome {
    state: WorktreeReconcileState;
    hasChanges: boolean;
    branchMerged?: boolean;
    branchExists?: boolean;
    hasUnmergedCommits?: boolean;
    changedFilesCount?: number;
    additions?: number;
    deletions?: number;
    detail?: string;
}
export interface WorktreeStorageScanOptions {
    baseDir: string;
    runs: readonly LocalAgentRunSnapshot[];
    autoCleanDays: number;
}
export interface WorktreeCleanupEntryInput {
    path: string;
    branch?: string | undefined;
    repoRoot?: string | undefined;
    linkedPaths?: readonly string[] | undefined;
}
export interface WorktreeCleanupOptions {
    baseDir: string;
    runs: readonly LocalAgentRunSnapshot[] | (() => readonly LocalAgentRunSnapshot[]);
    autoCleanDays: number;
    mode: 'safe' | 'selected';
    ids?: readonly string[];
    onItemCleaned?: (item: WorktreeStorageItem) => void;
}
export interface WorktreeCreateOptions {
    worktreeBaseDir?: string;
    sharedDirs?: readonly string[];
    setupCommand?: string;
}
export interface WorktreeMergeOptions {
    strategy?: LocalAgentWorktreeMergeStrategy;
    commitMessage?: string;
}
export declare function parseWorktreeIncludeFile(repoRoot: string): string[];
export declare function createLocalAgentWorktree(cwd: string, runId: string, baseOrOptions?: string | WorktreeCreateOptions): Promise<LocalAgentWorktreeInfo>;
export declare function verifyManagedWorktree(info: LocalAgentWorktreeInfo): Promise<void>;
export declare class InvalidDiffPath extends Error {
}
export declare function getLocalAgentWorktreeDiff(runId: string, info: LocalAgentWorktreeInfo, options?: {
    mode?: 'summary' | 'full';
}): Promise<LocalAgentDiffResponse>;
export declare function getLocalAgentWorktreeFileDiff(runId: string, info: LocalAgentWorktreeInfo, filePath: string, options?: {
    force?: boolean;
}): Promise<LocalAgentFileDiffResponse>;
export interface WorktreeMergeResult {
    ok: boolean;
    conflict?: boolean;
    filesChanged: number;
    commit?: string;
    strategy?: LocalAgentWorktreeMergeStrategy;
    message: string;
}
export declare function mergeLocalAgentWorktree(runId: string, info: LocalAgentWorktreeInfo, options?: WorktreeMergeOptions): Promise<WorktreeMergeResult>;
export declare function discardLocalAgentWorktree(info: LocalAgentWorktreeInfo): Promise<void>;
export declare function reconcileLocalAgentWorktree(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome>;
/** Computes total regular-file bytes inside a directory without ever traversing or counting symlinks. */
export declare function computeDirectorySizeBytes(dirPath: string): number;
export declare function scanWorktreeStorage(options: WorktreeStorageScanOptions): Promise<WorktreeStorageSnapshot>;
export declare function cleanupWorktreeEntry(entry: WorktreeCleanupEntryInput, baseDir: string): Promise<void>;
export declare function cleanupWorktrees(options: WorktreeCleanupOptions): Promise<WorktreeCleanupResult>;
