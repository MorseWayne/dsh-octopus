import type { Agent } from '@deepseek-ai/dsh-agent';
import { TeamTaskId, type TeamTaskView } from '@deepseek-ai/dsh-agent-team';
import type { Context } from '@deepseek-ai/cordis';
import type { ExecutionStore } from '../../core/execution-store.ts';
/** Only reads the host board. No mutation, no inferred task ownership/completion. */
export declare class TeamTasks {
    private readonly ctx;
    private readonly store;
    constructor(ctx: Context, store: ExecutionStore);
    check(lead: Agent, id: string, expectedRevision?: number): TeamTaskView;
    status(caller: Agent, teamId: string, query: {
        taskId?: string;
        executionId?: string;
    }): {
        teamId: string;
        task: {
            taskId: TeamTaskId;
            revision: number;
            status: import("@deepseek-ai/dsh-agent-team").TeamTaskStatus;
            currentOwner: {
                id: import("@deepseek-ai/dsh-session").SessionId;
                name: string | null;
            } | null;
            ready: boolean;
            blockedBy: {
                ids: string[];
                total: number;
            };
            advisoryWriteConflicts: {
                ids: string[];
                total: number;
            };
        } | null;
        attempt: {
            stopReason: string | null;
            requestedChildId?: string;
            executionId: string;
            taskRevision: number | null;
            category: string;
            state: "unknown" | "running" | "completed" | "failed" | "cancelled" | "cancelling" | "preparing";
            executor: {
                id: string;
                name: string | null;
            } | null;
        } | null;
        nextAction: string;
    };
}
export declare function boundTaskBrief(task: TeamTaskView): string;
