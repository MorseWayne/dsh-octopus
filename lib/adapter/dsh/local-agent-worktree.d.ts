import { type LocalAgentDiffResponse, type LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';
export declare function createLocalAgentWorktree(cwd: string, runId: string, worktreeBaseDir?: string): Promise<LocalAgentWorktreeInfo>;
export declare function getLocalAgentWorktreeDiff(runId: string, info: LocalAgentWorktreeInfo): Promise<LocalAgentDiffResponse>;
export interface WorktreeMergeResult {
    ok: boolean;
    conflict?: boolean;
    filesChanged: number;
    commit?: string;
    message: string;
}
export declare function mergeLocalAgentWorktree(runId: string, info: LocalAgentWorktreeInfo): Promise<WorktreeMergeResult>;
export declare function discardLocalAgentWorktree(info: LocalAgentWorktreeInfo): Promise<void>;
