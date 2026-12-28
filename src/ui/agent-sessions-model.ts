import { isSessionSafelyDeletable, type SessionSummary } from '../core/agent-sessions.ts';
import type { WorktreeStorageItem } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';

export type GroupBy = 'owner' | 'project' | 'flat';
export type SortBy = 'updatedAt' | 'createdAt' | 'storageBytes' | 'turns';
export type SortDir = 'desc' | 'asc';
export type SessionFilter = 'all' | 'live' | 'completed' | 'failed' | 'worktree' | 'cleanable' | 'attention';
export type Preset = 'older7d' | 'older30d' | 'failed' | 'orphanOwners' | 'cleanable' | 'withWorktree';

function valid(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function formatBytes(bytes?: number): string {
  if (!valid(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return Number(bytes.toFixed(unit === 0 ? 0 : bytes < 10 ? 2 : 1)) + ' ' + units[unit];
}

export function formatCompactTokens(tokens?: number): string {
  if (!valid(tokens)) return '—';
  if (tokens < 1000) return String(tokens);
  return tokens < 999950 ? Number((tokens / 1000).toFixed(1)) + 'k' : Number((tokens / 1e6).toFixed(1)) + 'M';
}

export function formatSessionDuration(ms?: number, locale = 'en'): string {
  if (!valid(ms)) return '—';
  const zh = locale.toLowerCase().startsWith('zh');
  const hours = Math.floor(ms / 3600000), minutes = Math.floor(ms / 60000) % 60, seconds = Math.floor(ms / 1000) % 60;
  const m = minutes + (zh ? '分' : 'm'), s = seconds + (zh ? '秒' : 's');
  if (hours) return hours + (zh ? '小时' : 'h') + (minutes ? ' ' + m : '');
  return minutes ? m + (seconds ? ' ' + s : '') : s;
}

function basename(path?: string) {
  return path?.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

export function resolveOwner(row: Pick<SessionSummary, 'owner' | 'project'>, sessions: WorkbenchSessions | undefined, t: Translate) {
  const ownerKey = row.owner || '__direct__';
  if (!row.owner) return { ownerKey, ownerTitle: t('sessionDirect'), isOrphanOwner: false };
  const info = sessions && Object.hasOwn(sessions, row.owner) ? sessions[row.owner] : undefined;
  const shortId = row.owner.replace(/^session-/, '').slice(0, 6);
  const ownerTitle = info?.displayTitle?.trim() || info?.title?.trim() ||
    (info ? basename(row.project || info.cwd) || t('sessionMain') : t('sessionPast')) + ' · ' + shortId;
  return { ownerKey, ownerTitle, isOrphanOwner: !info };
}

export function sessionRows(rows: readonly SessionSummary[], sessions: WorkbenchSessions | undefined,
  items: readonly Pick<WorktreeStorageItem, 'runId' | 'sizeBytes'>[] | undefined, t: Translate) {
  const sizes = new Map<string, number>();
  for (const item of items ?? []) {
    if (item.runId && valid(item.sizeBytes)) sizes.set(item.runId, (sizes.get(item.runId) ?? 0) + item.sizeBytes);
  }
  return rows.map(row => ({
    ...row, ...resolveOwner(row, sessions, t), projectName: basename(row.project) || t('sessionProject'),
    recordBytes: row.storageBytes ?? (row.runBytes ?? 0) + (row.turnsBytes ?? 0),
    worktreeBytes: sizes.get(row.runId),
  }));
}

export type SessionRow = ReturnType<typeof sessionRows>[number];

function hasWorktree(row: SessionRow) {
  return row.activeWorktree || row.worktreeStatus === 'merged' || row.worktreeStatus === 'handed_off' ||
    row.worktreeBytes !== undefined || !!row.branch;
}

export function sessionOverview(rows: readonly SessionRow[]) {
  const owners = new Set<string>(), historical = new Set<string>();
  let live = 0, completed = 0, archived = 0, pending = 0, worktrees = 0, activeWorktrees = 0;
  let recordBytes = 0, worktreeBytes = 0, cleanable = 0, reclaimableBytes = 0;
  for (const row of rows) {
    if (row.live) live++;
    else if (row.phase === 'completed') completed++;
    if (row.owner) owners.add(row.owner);
    if (row.isOrphanOwner) historical.add(row.ownerKey);
    if (row.archived) archived++;
    if (row.pending) pending++;
    if (hasWorktree(row)) worktrees++;
    if (row.activeWorktree) activeWorktrees++;
    recordBytes += row.recordBytes;
    worktreeBytes += row.worktreeBytes ?? 0;
    if (isSessionSafelyDeletable(row)) { cleanable++; reclaimableBytes += row.recordBytes; }
  }
  return { total: rows.length, live, completed, failed: rows.length - live - completed, archived,
    mainSessions: owners.size, historical: historical.size, pending, worktrees, activeWorktrees, recordBytes, worktreeBytes,
    totalBytes: recordBytes + worktreeBytes, cleanable, reclaimableBytes };
}

function failed(row: SessionRow) {
  return !row.live && ['failed', 'error', 'stopped', 'killed', 'cancelled', 'canceled'].includes(row.phase);
}

export function filterSessions(rows: readonly SessionRow[], archived: boolean, status: SessionFilter, agent: string, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  return rows.filter(row => {
    if (row.archived !== archived || (agent && row.agent !== agent)) return false;
    if (needle && ![row.ownerTitle, row.title, row.project, row.branch, row.agent, row.accountId, row.model, row.runId, row.threadId, row.owner]
      .some(value => value?.toLocaleLowerCase().includes(needle))) return false;
    switch (status) {
      case 'all': return true;
      case 'live': return row.live;
      case 'completed': return row.phase === 'completed';
      case 'failed': return failed(row);
      case 'worktree': return row.activeWorktree;
      case 'attention': return !isSessionSafelyDeletable(row) || row.isOrphanOwner || !!row.ownerState;
      case 'cleanable': return isSessionSafelyDeletable(row);
    }
  });
}

export function selectPreset(visible: readonly SessionRow[], preset: Preset, now: number) {
  return visible.filter(row => {
    if (preset === 'cleanable') return isSessionSafelyDeletable(row);
    if (preset === 'withWorktree') return hasWorktree(row);
    if (preset === 'failed') return failed(row);
    if (preset === 'orphanOwners') return row.isOrphanOwner;
    return now - row.updatedAt > (preset === 'older7d' ? 7 : 30) * 86400000;
  });
}

export function groupSessions(rows: readonly SessionRow[], mode: GroupBy = 'owner',
  sortBy: SortBy = 'updatedAt', sortDir: SortDir = 'desc') {
  const pinLive = sortBy === 'updatedAt' && sortDir === 'desc';
  const order = sortDir === 'desc' ? -1 : 1;
  const field = (row: SessionRow) => sortBy === 'storageBytes' ? row.recordBytes : row[sortBy];
  const buckets = new Map<string, SessionRow[]>();
  for (const row of rows) {
    const key = mode === 'owner' ? row.ownerKey : mode === 'project' ? row.project ?? '' : '';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }
  return Array.from(buckets, ([key, items]) => {
    items.sort((a, b) => {
      if (pinLive && a.live !== b.live) return a.live ? -1 : 1;
      const left = field(a), right = field(b);
      // Older manifests may lack a creation time. Unknown dates always sort last.
      return Number(left === undefined) - Number(right === undefined) ||
        order * ((left ?? 0) - (right ?? 0)) || a.runId.localeCompare(b.runId);
    });
    const first = items[0]!;
    return {
      key, items, title: mode === 'owner' ? first.ownerTitle : first.projectName,
      project: first.project, historical: mode === 'owner' && first.isOrphanOwner,
      direct: mode === 'owner' && !first.owner, live: items.some(row => row.live),
      latest: items.reduce((max, row) => Math.max(max, row.updatedAt), 0),
      recordBytes: items.reduce((sum, row) => sum + row.recordBytes, 0),
      cleanable: items.filter(isSessionSafelyDeletable).length,
    };
  }).sort((a, b) => {
    if (pinLive && a.live !== b.live) return a.live ? -1 : 1;
    return order * (sortBy === 'storageBytes' ? a.recordBytes - b.recordBytes : a.latest - b.latest) || a.key.localeCompare(b.key);
  });
}
