import type { WorktreeStorageClassification, WorktreeStorageItem } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';

export const classificationLabels = {
  live: 'wtLive', pending_changes: 'wtChanges', diverged: 'wtDiverged', merged_external: 'wtMergedExternal',
  empty: 'wtEmpty', orphan_clean: 'wtOrphanClean', orphan_dirty: 'wtOrphanDirty', missing: 'wtMissing',
} as const satisfies Record<WorktreeStorageClassification, Parameters<Translate>[0]>;

export const storageFilters = {
  all: 'octopusAll', safe: 'wtSafe', pending: 'wtChanges', orphans: 'wtOrphans', live: 'wtLive',
} as const;

export function matchesStorageFilter(item: WorktreeStorageItem, filter: keyof typeof storageFilters) {
  switch (filter) {
    case 'all': return true;
    case 'safe': return item.safeToAutoClean;
    case 'pending': return item.classification === 'pending_changes' || item.classification === 'diverged';
    case 'orphans': return item.classification === 'orphan_clean' || item.classification === 'orphan_dirty';
    case 'live': return item.classification === 'live';
  }
}

export function needsDeleteConfirmation(item: WorktreeStorageItem) {
  return !item.safeToAutoClean || matchesStorageFilter(item, 'pending') || item.classification === 'orphan_dirty';
}

export function formatStorageBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let unit = 0;
  let value = bytes;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(1))} ${units[unit]}`;
}

export interface WorktreeStorageSessionGroup {
  key: string;
  title: string;
  kind: 'session' | 'direct' | 'orphan';
  items: WorktreeStorageItem[];
  totalBytes: number;
  hasLive: boolean;
  hasPending: boolean;
}

export function groupWorktreeStorageItems(
  items: readonly WorktreeStorageItem[],
  sessionsById?: WorkbenchSessions,
  locale = 'en',
): WorktreeStorageSessionGroup[] {
  const zh = locale.toLowerCase().startsWith('zh');
  const buckets = new Map<string, WorktreeStorageItem[]>();
  for (const item of items) {
    const key = item.sessionId ? item.sessionId : item.runId ? '__direct__' : '__orphan__';
    const bucket = buckets.get(key) ?? [];
    bucket.push(item);
    buckets.set(key, bucket);
  }
  const groups: Array<{ group: WorktreeStorageSessionGroup; latestAt: number }> = [];
  for (const [key, list] of buckets) {
    const kind: WorktreeStorageSessionGroup['kind'] = key === '__orphan__'
      ? 'orphan'
      : key === '__direct__'
        ? 'direct'
        : 'session';
    let title: string;
    if (kind === 'orphan') {
      title = zh ? '孤儿目录 / 未关联会话' : 'Orphans & unlinked';
    } else if (kind === 'direct') {
      title = zh ? '工作台直派' : 'Direct workbench';
    } else {
      const repoName = list.find(entry => entry.repoName)?.repoName;
      const shortId = key.replace(/^session-/, '').slice(0, 6);
      title = sessionsById?.[key]?.displayTitle?.trim()
        || sessionsById?.[key]?.title?.trim()
        || (repoName ? `${repoName} · ${shortId}` : `${zh ? '会话' : 'Session'} ${shortId}`);
    }
    const totalBytes = list.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    const hasLive = list.some(entry => entry.classification === 'live');
    const hasPending = list.some(entry => entry.classification === 'pending_changes' || entry.classification === 'diverged');
    const latestAt = Math.max(...list.map(entry => entry.updatedAt));
    groups.push({
      group: { key, title, kind, items: list, totalBytes, hasLive, hasPending },
      latestAt,
    });
  }
  return groups
    .sort((a, b) => {
      const aOrphan = a.group.kind === 'orphan' ? 1 : 0;
      const bOrphan = b.group.kind === 'orphan' ? 1 : 0;
      if (aOrphan !== bOrphan) return aOrphan - bOrphan;
      if (a.group.hasLive !== b.group.hasLive) return a.group.hasLive ? -1 : 1;
      if (a.group.hasPending !== b.group.hasPending) return a.group.hasPending ? -1 : 1;
      return b.latestAt - a.latestAt || a.group.key.localeCompare(b.group.key);
    })
    .map(entry => entry.group);
}
