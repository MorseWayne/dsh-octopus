import * as React from 'react';
import {
  formatRunDuration,
  isLocalAgentRunLive,
  summarizeRunTokens,
  type LocalAgentRunSnapshot,
} from '../core/local-agent-runs.ts';
import { formatLocalAgentLabel } from '../core/local-agents.ts';
import {
  canOpenLocalAgentRunInSidebar,
  cancelLocalAgentRun,
  observeLocalAgentRunsList,
  openLocalAgentRunInSidebar,
  useLocalAgentRuns,
} from './local-agent-runs-client.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import { sharedLocalAgentUnread, useLocalAgentUnread } from './local-agent-unread.ts';
import { SessionSmartMergePanel, ReviewOnlyWorktrees, worktreeActionStyles } from './LocalAgentWorktreeDock.tsx';
import {
  useSessionSmartMergeController,
} from './SessionSmartMergeControls.tsx';
import {
  getSessionSmartMergeVersion,
  hasReviewOnlyWorktree,
  isRunPendingMerge,
  subscribeSessionSmartMerge,
} from './worktree-agent-merge.ts';
import type { Translate } from './settings-copy.ts';
import { phaseLabel, receiptLabel, runDotState } from './octopus-labels.ts';

const PANEL_STYLES = `
.dtr-la-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dtr-la-unread-tag {
  flex: none;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #58a6ff);
  color: #fff;
}
.dtr-la-dot-slot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 20px;
  flex: none;
}
.dtr-la-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-label-tertiary, #888);
}
.dtr-la-dot[data-state="ongoing"] {
  background: var(--dsw-alias-brand-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 24%, transparent);
  animation: dtr-la-pulse 1.6s ease-in-out infinite;
}
.dtr-la-dot[data-state="done"] {
  background: var(--dsw-alias-state-success-primary, #3fb950);
}
.dtr-la-dot[data-state="error"] {
  background: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-la-dot[data-state="warning"] {
  background: var(--dsw-alias-state-warn-label, #d29922);
}
@keyframes dtr-la-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.dtr-la-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
}
.dtr-la-dur {
  flex: none;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dtr-la-stop {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin: -1px 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  cursor: pointer;
  flex: none;
}
.dtr-la-stop:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-la-stop:disabled { opacity: 0.4; cursor: default; }
.dtr-la-progress {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary, #888);
  font: var(--dsw-font-xxs-12, 12px/18px inherit);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-la-settings-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dtr-la-settings-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08));
}
.dtr-la-settings-sub {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #888);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

function StopIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden>
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  );
}

export interface LocalAgentActivitySectionProps {
  t: Translate;
  sessionId?: string;
  dismissOverlay?: () => void;
}

// DSH owns timing, folding, hover details and stop confirmation. A continuation
// gets its own item identity so a confirmation cannot carry across turns.
function activityItem(run: LocalAgentRunSnapshot, unread: boolean, t: Translate) {
  const { runId, turns: turn = 1 } = run;
  const live = isLocalAgentRunLive(run.phase);
  const status = live ? 'running' : run.phase === 'killed' ? 'canceled' : run.phase === 'failed' ? 'failed' : 'done';
  const agent = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : '');
  const model = run.model ? run.model + (run.effort ? ' (' + run.effort + ')' : '') : '';
  const text = run.sessionTitle || run.description || runId;
  return {
    id: runId + ':' + turn,
    text: unread ? t('localAgentsUnreadBadge') + ' · ' + text : text,
    status,
    time: live ? run.startedAt : run.finishedAt ?? run.updatedAt,
    details: {
      statusText: phaseLabel(run.phase, t, run.receipt),
      description: [
        [agent, model, run.category].filter(Boolean).join(' · '),
        [run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'),
          run.background && t('localAgentsBackgroundTag'), summarizeRunTokens(run.usage)].filter(Boolean).join(' · '),
        run.worktree?.status === 'active' ? run.worktree.branch : '',
        run.phaseDetail ?? '',
      ].filter(Boolean),
      usage: { durationMs: run.durationMs },
    },
    action: { kind: 'goto', onClick() {
      if (!openLocalAgentRunInSidebar(runId)) {
        if (!hasWorkbench()) return;
        openWorkbench('tasks', runId, run.sessionId);
      }
      sharedLocalAgentUnread.markRead(runId, run.finishedAt ?? run.updatedAt);
    } },
    ...(live && run.canCancel ? { onStop: () => cancelLocalAgentRun(runId, turn) } : {}),
  } as const;
}

export function observeLocalAgentActivity(sessionId: string, t: Translate) {
  const list = observeLocalAgentRunsList(sessionId);
  let runs: readonly LocalAgentRunSnapshot[] | undefined;
  let unread: ReadonlySet<string> | undefined;
  let items: ReturnType<typeof activityItem>[] = [];
  return {
    getSnapshot() {
      const next = list.getSnapshot().runs;
      const { unreadIds } = sharedLocalAgentUnread.getSnapshot();
      if (runs !== next || unread !== unreadIds) {
        runs = next;
        unread = unreadIds;
        items = next.filter(run => run.sessionId === sessionId)
          .map(run => activityItem(run, unreadIds.has(run.runId), t));
      }
      return items;
    },
    subscribe(listener: () => void) {
      const stopList = list.subscribe(listener);
      const stopUnread = sharedLocalAgentUnread.subscribe(listener);
      return () => { stopList(); stopUnread(); };
    },
  };
}

export function LocalAgentActivitySection({ t, sessionId, dismissOverlay }: LocalAgentActivitySectionProps) {
  const { runs } = useLocalAgentRuns(sessionId);
  const controller = useSidebarMerge(sessionId, runs, t, dismissOverlay);
  if (!sessionId) return null;
  const reviewOnly = runs.filter(run => run.sessionId === sessionId).filter(hasReviewOnlyWorktree);
  const showMerge = controller.showButton || controller.showWorkflow || controller.historyOpen || controller.history.length > 0;
  if (!showMerge && !reviewOnly.length) return null;
  return <div data-local-agents-section="">
    <style>{worktreeActionStyles}</style>
    {showMerge && <SessionSmartMergePanel t={t} controller={controller} variant="sidebar"/>}
    {reviewOnly.length > 0 && <ReviewOnlyWorktrees runs={reviewOnly} t={t} variant="sidebar" onView={controller.inspectRun}/>}
  </div>;
}

function formatProgressText(
  runs: readonly LocalAgentRunSnapshot[],
  unreadIds: ReadonlySet<string>,
  t: Translate,
): string {
  if (runs.length === 0) return '';
  let active = 0;
  let completed = 0;
  let failed = 0;
  let stopped = 0;
  let unread = 0;
  const deliveryCounts = new Map<string, number>();
  for (const run of runs) {
    if (unreadIds.has(run.runId)) unread++;
    if (isLocalAgentRunLive(run.phase)) active++;
    else if (run.phase === 'killed') stopped++;
    else if (run.receipt) {
      const label = receiptLabel(run.receipt, t) ?? phaseLabel(run.phase, t);
      deliveryCounts.set(label, (deliveryCounts.get(label) ?? 0) + 1);
    }
    else if (run.phase === 'completed') completed++;
    else failed++;
  }
  const parts: string[] = [];
  const pending = runs.filter(run => isRunPendingMerge(run)).length;
  if (pending) parts.push(t('wtPendingCount', { count: pending }));
  if (unread > 0) parts.push(t('localAgentsProgressUnread', { count: unread }));
  if (completed > 0) parts.push(t('localAgentsProgressCompleted', { count: completed }));
  for (const [label, count] of deliveryCounts) parts.push(`${label}: ${count}`);
  if (active > 0) parts.push(t('localAgentsProgressActive', { count: active }));
  if (failed > 0) parts.push(t('localAgentsProgressFailed', { count: failed }));
  if (stopped > 0) parts.push(t('localAgentsProgressStopped', { count: stopped }));
  return parts.join('\u2002·\u2002');
}

export function LocalAgentActivityBadge({ t, sessionId }: { t: Translate; sessionId?: string }) {
  const { runs: rawRuns } = useLocalAgentRuns(sessionId);
  React.useSyncExternalStore(subscribeSessionSmartMerge, getSessionSmartMergeVersion, getSessionSmartMergeVersion);
  const runs = sessionId ? rawRuns.filter(r => r.sessionId === sessionId) : rawRuns;
  const { unreadIds } = useLocalAgentUnread();
  const text = formatProgressText(runs, unreadIds, t);
  if (!text) return null;
  return (
    <>
      <style>{PANEL_STYLES}</style>
      <span className="dtr-la-progress">{text}</span>
    </>
  );
}

function useSidebarMerge(sessionId: string | undefined, rawRuns: readonly LocalAgentRunSnapshot[], t: Translate, dismissOverlay?: () => void) {
  const scopedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
  const onInspectRun = React.useCallback((runId: string) => {
    const match = rawRuns.find(r => r.runId === runId && (!scopedSessionId || r.sessionId === scopedSessionId));
    if (match && openLocalAgentRunInSidebar(runId, 'diff')) {
      sharedLocalAgentUnread.markRead(match.runId, match.finishedAt ?? match.updatedAt);
      dismissOverlay?.();
    }
  }, [dismissOverlay, rawRuns, scopedSessionId]);
  const canInspect = canOpenLocalAgentRunInSidebar();
  return useSessionSmartMergeController(
    scopedSessionId,
    rawRuns,
    t,
    { variant: 'sidebar', ...(canInspect ? { onInspectRun } : {}) },
  );
}

const LiveRunElapsed = React.memo(function LiveRunElapsed({
  startedAt,
  finishedAt,
  durationMs,
  live,
}: {
  startedAt: number;
  finishedAt?: number | undefined;
  durationMs?: number | undefined;
  live: boolean;
}) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return <>{formatRunDuration(durationMs ?? Math.max(0, (finishedAt ?? now) - startedAt))}</>;
});

export function LocalAgentRunsCard({ t }: { t: Translate }) {
  const { runs: recent, loading, refresh, cancelRun } = useLocalAgentRuns(undefined);
  const runs = recent.filter(run => !run.sessionArchived);
  const { unreadIds, soundEnabled, setSoundEnabled, markRead } = useLocalAgentUnread();
  const canOpen = canOpenLocalAgentRunInSidebar();

  return (
    <div className="dtr-la-card">
      <style>{PANEL_STYLES}</style>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <div>
          <strong style={{ fontSize: 13 }}>{t('localAgentsRunsTitle')}</strong>
          <p className="dtr-muted" style={{ margin: '2px 0 0', fontSize: 12 }}>{t('localAgentsRunsHint')}</p>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="dtr-btn"
            title={t('localAgentsSoundTitle')}
            onClick={() => setSoundEnabled(!soundEnabled)}
          >
            {soundEnabled ? t('localAgentsSoundOn') : t('localAgentsSoundOff')}
          </button>
          <button type="button" className="dtr-btn" onClick={refresh} disabled={loading}>
            {t('localAgentsRefresh')}
          </button>
        </div>
      </div>
      {runs.length === 0 ? (
        <p className="dtr-muted" style={{ margin: '10px 0 0', fontSize: 12 }}>{t('localAgentsRunsEmpty')}</p>
      ) : (
        <div className="dtr-la-list" style={{ marginTop: 8 }}>
          {runs.slice(0, 10).map(run => {
            const live = isLocalAgentRunLive(run.phase);
            const agent = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : '');
            const model = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '';
            const tokens = summarizeRunTokens(run.usage);
            const sub = [agent, model, run.category, tokens].filter(Boolean).join(' · ');

            return (
              <div
                key={run.runId}
                className="dtr-la-settings-row"
                style={{ cursor: canOpen ? 'pointer' : 'default' }}
                onClick={() => {
                  markRead(run.runId, run.finishedAt ?? run.updatedAt);
                  if (canOpen) openLocalAgentRunInSidebar(run.runId);
                }}
              >
                <span className="dtr-la-dot-slot">
                  <span className="dtr-la-dot" data-state={runDotState(run.phase, run.receipt)} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="dtr-la-label" style={unreadIds.has(run.runId) ? { fontWeight: 600 } : undefined}>
                    {run.sessionTitle || run.description}
                  </div>
                  {sub && <div className="dtr-la-settings-sub">{sub}</div>}
                </div>
                {unreadIds.has(run.runId) && (
                  <span className="dtr-la-unread-tag">{t('localAgentsUnreadBadge')}</span>
                )}
                <span className="dtr-la-dur">
                  <LiveRunElapsed startedAt={run.startedAt} finishedAt={run.finishedAt} durationMs={run.durationMs} live={live} />
                </span>
                {live && run.canCancel && (
                  <button
                    type="button"
                    className="dtr-la-stop"
                    title={t('localAgentsStop')}
                    onClick={e => {
                      e.stopPropagation();
                      void cancelRun(run.runId, run.turns ?? 1);
                    }}
                  >
                    <StopIcon />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
