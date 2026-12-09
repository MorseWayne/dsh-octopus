import { isLocalAgentRunLive, type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';

export interface WorkbenchSessionInfo { title?: string; displayTitle?: string; cwd?: string; running?: boolean; updatedAt?: number }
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
  return !needle || [run.description, run.agentLabel, run.model, run.category, run.worktree?.branch, sessionTitle]
    .some(value => value?.toLocaleLowerCase().includes(needle));
}

export function groupWorkbenchRuns(runs: readonly LocalAgentRunSnapshot[], sessionsById?: WorkbenchSessions, options: WorkbenchGroupingOptions = {}): WorkbenchSessionGroup[] {
  const buckets = new Map<string, LocalAgentRunSnapshot[]>();
  for (const run of runs) {
    const key = run.sessionId || '__direct__';
    const bucket = buckets.get(key) ?? [];
    bucket.push(run);
    buckets.set(key, bucket);
  }
  const zh = options.locale?.toLowerCase().startsWith('zh');
  const groups: WorkbenchSessionGroup[] = [];
  for (const [key, items] of buckets) {
    const cwd = items.find(run => run.cwd)?.cwd;
    const base = cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const shortId = key.replace(/^session-/, '').slice(0, 6);
    const title = key === '__direct__' ? (zh ? '工作台直派' : 'Direct workbench')
      : sessionsById?.[key]?.displayTitle?.trim() || sessionsById?.[key]?.title?.trim()
        || (base ? `${base} · ${shortId}` : `${zh ? '会话' : 'Session'} ${shortId}`);
    const matched = items.filter(run => matchesWorkbenchSearch(run, title, options.query ?? ''));
    if (!matched.length) continue;
    matched.sort((a, b) => {
      const aLive = isLocalAgentRunLive(a.phase), bLive = isLocalAgentRunLive(b.phase);
      if (aLive !== bLive) return aLive ? -1 : 1;
      return aLive ? b.startedAt - a.startedAt : (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt);
    });
    groups.push({ key, title, runs: matched, totalCount: matched.length,
      liveCount: matched.filter(run => isLocalAgentRunLive(run.phase)).length,
      pendingMergeCount: matched.filter(run => !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active').length,
      settledDeletableIds: matched.filter(run => !isLocalAgentRunLive(run.phase) && run.worktree?.status !== 'active').map(run => run.runId),
      hasUnread: matched.some(run => options.unreadIds?.has(run.runId)),
      latestActivityAt: Math.max(...matched.map(run => run.finishedAt ?? run.updatedAt ?? run.startedAt)),
      ...(cwd ? { cwd } : {}),
    });
  }
  return groups.sort((a, b) => Number(b.liveCount > 0) - Number(a.liveCount > 0) || b.latestActivityAt - a.latestActivityAt);
}

export function formatCompactRelativeTime(timestamp: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  const zh = locale.toLowerCase().startsWith('zh');
  if (seconds < 60) return zh ? '刚刚' : 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}${zh ? '分钟' : 'm'}`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}${zh ? '小时' : 'h'}`;
  return `${Math.floor(seconds / 86400)}${zh ? '天' : 'd'}`;
}
