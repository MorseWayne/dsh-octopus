import { type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
export interface WorkbenchSessionInfo {
    title?: string;
    displayTitle?: string;
    cwd?: string;
    running?: boolean;
    updatedAt?: number;
}
export type WorkbenchSessions = Readonly<Record<string, WorkbenchSessionInfo>>;
export interface WorkbenchSessionGroup {
    key: string;
    title: string;
    runs: LocalAgentRunSnapshot[];
    totalCount: number;
    liveCount: number;
    pendingMergeCount: number;
    settledDeletableIds: string[];
    hasUnread: boolean;
    latestActivityAt: number;
    cwd?: string;
}
export interface WorkbenchGroupingOptions {
    locale?: string;
    query?: string;
    unreadIds?: ReadonlySet<string>;
}
export declare function matchesWorkbenchSearch(run: LocalAgentRunSnapshot, sessionTitle: string, query: string): boolean;
export declare function groupWorkbenchRuns(runs: readonly LocalAgentRunSnapshot[], sessionsById?: WorkbenchSessions, options?: WorkbenchGroupingOptions): WorkbenchSessionGroup[];
export declare function formatCompactRelativeTime(timestamp: number, now: number, locale: string): string;
