import type { WorktreeStorageItem } from '../core/local-agent-runs.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';
export declare const classificationLabels: {
    readonly live: "wtLive";
    readonly pending_changes: "wtChanges";
    readonly diverged: "wtDiverged";
    readonly merged_external: "wtMergedExternal";
    readonly empty: "wtEmpty";
    readonly orphan_clean: "wtOrphanClean";
    readonly orphan_dirty: "wtOrphanDirty";
    readonly missing: "wtMissing";
};
export declare const storageFilters: {
    readonly all: "octopusAll";
    readonly safe: "wtSafe";
    readonly pending: "wtChanges";
    readonly orphans: "wtOrphans";
    readonly live: "wtLive";
};
export declare function matchesStorageFilter(item: WorktreeStorageItem, filter: keyof typeof storageFilters): boolean;
export declare function needsDeleteConfirmation(item: WorktreeStorageItem): boolean;
export declare function formatStorageBytes(bytes: number): string;
export interface WorktreeStorageSessionGroup {
    key: string;
    title: string;
    kind: 'session' | 'direct' | 'orphan';
    items: WorktreeStorageItem[];
    totalBytes: number;
    hasLive: boolean;
    hasPending: boolean;
}
export declare function groupWorktreeStorageItems(items: readonly WorktreeStorageItem[], sessionsById?: WorkbenchSessions, locale?: string): WorktreeStorageSessionGroup[];
