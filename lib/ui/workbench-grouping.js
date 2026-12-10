import { isLocalAgentRunLive } from "../core/local-agent-runs.js";
export function matchesWorkbenchSearch(run, sessionTitle, query) {
    const needle = query.trim().toLocaleLowerCase();
    return !needle || [run.description, run.agentLabel, run.model, run.category, run.worktree?.branch, sessionTitle]
        .some(value => value?.toLocaleLowerCase().includes(needle));
}
export function groupWorkbenchRuns(runs, sessionsById, options = {}) {
    const buckets = new Map();
    for (const run of runs) {
        const key = run.sessionId || '__direct__';
        const bucket = buckets.get(key) ?? [];
        bucket.push(run);
        buckets.set(key, bucket);
    }
    const zh = options.locale?.toLowerCase().startsWith('zh');
    const groups = [];
    for (const [key, items] of buckets) {
        const cwd = items.find(run => run.cwd)?.cwd;
        const base = cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        const shortId = key.replace(/^session-/, '').slice(0, 6);
        const title = key === '__direct__' ? (zh ? '工作台直派' : 'Direct workbench')
            : sessionsById?.[key]?.displayTitle?.trim() || sessionsById?.[key]?.title?.trim()
                || (base ? `${base} · ${shortId}` : `${zh ? '会话' : 'Session'} ${shortId}`);
        const matched = items.filter(run => matchesWorkbenchSearch(run, title, options.query ?? ''));
        if (!matched.length)
            continue;
        matched.sort((a, b) => {
            const aLive = isLocalAgentRunLive(a.phase), bLive = isLocalAgentRunLive(b.phase);
            if (aLive !== bLive)
                return aLive ? -1 : 1;
            const diff = aLive
                ? b.startedAt - a.startedAt
                : (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
            return diff || a.runId.localeCompare(b.runId);
        });
        const liveRuns = matched.filter(run => isLocalAgentRunLive(run.phase));
        const liveCount = liveRuns.length;
        const sortAnchor = liveCount > 0
            ? Math.max(...liveRuns.map(run => run.startedAt))
            : Math.max(...matched.map(run => run.finishedAt ?? run.startedAt));
        groups.push({
            group: {
                key, title, runs: matched, totalCount: matched.length,
                liveCount,
                pendingMergeCount: matched.filter(run => !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active').length,
                settledDeletableIds: matched.filter(run => !isLocalAgentRunLive(run.phase) && run.worktree?.status !== 'active').map(run => run.runId),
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
export function formatCompactRelativeTime(timestamp, now, locale) {
    const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
    const zh = locale.toLowerCase().startsWith('zh');
    if (seconds < 60)
        return zh ? '刚刚' : 'now';
    if (seconds < 3600)
        return `${Math.floor(seconds / 60)}${zh ? '分钟' : 'm'}`;
    if (seconds < 86400)
        return `${Math.floor(seconds / 3600)}${zh ? '小时' : 'h'}`;
    return `${Math.floor(seconds / 86400)}${zh ? '天' : 'd'}`;
}
//# sourceMappingURL=workbench-grouping.js.map