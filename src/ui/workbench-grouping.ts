import { compareLocalAgentRuns, visibleInSession, canClearSettledRun, isLocalAgentRunLive, type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import { isRunPendingMerge } from './worktree-state.ts';

export interface WorkbenchSessionInfo { retainedBy?: { mainView?: number }; title?: string; displayTitle?: string; cwd?: string; running?: boolean; updatedAt?: number }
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
export interface WorkbenchGroupingOptions { locale?: string; query?: string; unreadIds?: ReadonlySet<string> }

export function matchesWorkbenchSearch(run: LocalAgentRunSnapshot, sessionTitle: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const pathNeedle = needle.replaceAll('\\', '/');
  return [run.sessionTitle, run.description, run.threadId, run.agentLabel, run.model, run.category, run.worktree?.branch, sessionTitle]
    .some(value => value?.toLocaleLowerCase().includes(needle))
    || Boolean(run.evidence?.changedFiles?.some(path => path.toLocaleLowerCase().replaceAll('\\', '/').includes(pathNeedle)));
}

export function workbenchGroupKey(run: LocalAgentRunSnapshot): string {
  if (!run.sessionId) return '__direct__';
  // An old run must not inherit a replacement session's display title or bulk actions.
  return visibleInSession(run, run.sessionId) ? run.sessionId : '\0history:' + run.runId;
}

export function groupWorkbenchRuns(runs: readonly LocalAgentRunSnapshot[], sessionsById?: WorkbenchSessions, options: WorkbenchGroupingOptions = {}): WorkbenchSessionGroup[] {
  const buckets = new Map<string, LocalAgentRunSnapshot[]>();
  for (const run of runs) {
    const key = workbenchGroupKey(run);
    const bucket = buckets.get(key) ?? [];
    bucket.push(run);
    buckets.set(key, bucket);
  }
  const zh = options.locale?.toLowerCase().startsWith('zh');
  const groups: Array<{ group: WorkbenchSessionGroup; sortAnchor: number }> = [];
  for (const [key, items] of buckets) {
    const cwd = items.find(run => run.cwd)?.cwd;
    const base = cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const shortId = key.replace(/^session-/, '').slice(0, 6);
    const history = key.startsWith('\0history:');
    const title = history ? (zh ? '历史任务' : 'Historical task') + ' · ' + (items[0]?.sessionTitle || base || items[0]?.runId)
      : key === '__direct__' ? (zh ? '工作台直派' : 'Direct workbench')
      : sessionsById?.[key]?.displayTitle?.trim() || sessionsById?.[key]?.title?.trim()
        || (base ? `${base} · ${shortId}` : `${zh ? '会话' : 'Session'} ${shortId}`);
    const matched = items.filter(run => matchesWorkbenchSearch(run, title, options.query ?? ''));
    if (!matched.length) continue;
    matched.sort(compareLocalAgentRuns);
    const liveRuns = matched.filter(run => isLocalAgentRunLive(run.phase));
    const liveCount = liveRuns.length;
    const sortAnchor = liveCount > 0
      ? Math.max(...liveRuns.map(run => run.startedAt))
      : Math.max(...matched.map(run => run.finishedAt ?? run.startedAt));
    groups.push({
      group: {
        key, title, runs: matched, totalCount: matched.length,
        liveCount,
        pendingMergeCount: matched.filter(run => isRunPendingMerge(run)).length,
        settledDeletableIds: history ? [] : matched.filter(canClearSettledRun).map(run => run.runId),
        hasUnread: matched.some(run => options.unreadIds?.has(run.runId)),
        latestActivityAt: Math.max(...matched.map(run => run.finishedAt ?? run.updatedAt ?? run.startedAt)),
        ...(cwd ? { cwd } : {}),
      },
      sortAnchor,
    });
  }
  return groups
    .sort((a, b) => Number(b.group.liveCount > 0) - Number(a.group.liveCount > 0) || b.sortAnchor - a.sortAnchor || a.group.key.localeCompare(b.group.key))
    .map(entry => entry.group);
}

export function formatCompactRelativeTime(timestamp: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const zh = locale.toLowerCase().startsWith('zh');
  if (seconds < 60) return zh ? '刚刚' : 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}${zh ? '分钟' : 'm'}`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}${zh ? '小时' : 'h'}`;
  return `${Math.floor(seconds / 86400)}${zh ? '天' : 'd'}`;
}
