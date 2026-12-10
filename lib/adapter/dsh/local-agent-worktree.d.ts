import { type LocalAgentDiffResponse, type LocalAgentFileDiffResponse, type LocalAgentWorktreeInfo, type LocalAgentWorktreeMergeStrategy } from '../../core/local-agent-runs.ts';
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
