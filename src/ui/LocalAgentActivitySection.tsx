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
  openLocalAgentRunInSidebar,
  useLocalAgentRuns,
} from './local-agent-runs-client.ts';
import { useLocalAgentUnread } from './local-agent-unread.ts';
import { SessionSmartMergePanel, WorktreeActions, worktreeActionStyles } from './LocalAgentWorktreeDock.tsx';
import {
  useSessionSmartMergeController,
} from './SessionSmartMergeControls.tsx';
import {
  getSessionSmartMergeVersion,
  hasReviewOnlyWorktree,
  hasVisibleSessionSmartMergeState,
  isRunPendingMerge,
  subscribeSessionSmartMerge,
} from './worktree-agent-merge.ts';
import type { Translate } from './settings-copy.ts';
import { phaseLabel, receiptLabel, runDotState } from './octopus-labels.ts';

const FOLD_LIMIT = 5;

const PANEL_STYLES = `
.dtr-la-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dtr-la-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  width: 100%;
  min-height: 28px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dtr-la-wt-subrow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 6px 6px 30px;
}
.dtr-la-wt-subrow .wt-actions button {
  padding: 1px 8px;
  font-size: 11.5px;
  line-height: 18px;
  border-radius: 5px;
}
.dtr-la-wt-subrow .wt-feedback { font-size: 11.5px; }
.dtr-la-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
}
.dtr-la-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 28px;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dtr-la-row-main:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: -1px;
}
.dtr-la-wt-tag {
  flex: none;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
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
.dtr-la-row[data-unread="1"] .dtr-la-label {
  font-weight: 600;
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
.dtr-la-open {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  margin: -2px -4px -2px 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  cursor: pointer;
  flex: none;
}
.dtr-la-row:hover .dtr-la-open,
.dtr-la-open:hover {
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-la-progress {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary, #888);
  font: var(--dsw-font-xxs-12, 12px/18px inherit);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-la-fold {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
  text-align: left;
}
.dtr-la-fold:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
  color: var(--dsw-alias-label-primary, inherit);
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

function buildRowTooltip(run: LocalAgentRunSnapshot, duration: string, t: Translate): string {
  const agent = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : '');
  const model = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '';
  const tokens = summarizeRunTokens(run.usage);
  const parts = [
    run.description,
    phaseLabel(run.phase, t, run.receipt),
    [agent, model, run.category].filter(Boolean).join(' · '),
    [
      run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'),
      run.background ? t('localAgentsBackgroundTag') : '',
      tokens ?? '',
      duration,
    ].filter(Boolean).join(' · '),
    run.phaseDetail ?? '',
  ].filter(Boolean);
  return parts.join('\n');
}

function ChevronRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M6 4L10 8L6 12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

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

export function LocalAgentActivitySection({ t, sessionId, dismissOverlay }: LocalAgentActivitySectionProps) {
  const { runs: rawRuns, cancelRun } = useLocalAgentRuns(sessionId);
  const runs = React.useMemo(
    () => (sessionId ? rawRuns.filter(r => r.sessionId === sessionId) : rawRuns),
    [rawRuns, sessionId],
  );
  const { unreadIds, markRead } = useLocalAgentUnread();
  const [unfolded, setUnfolded] = React.useState(false);
  const [stoppingIds, setStoppingIds] = React.useState<Record<string, number>>({});
  const [now, setNow] = React.useState(() => Date.now());

  const hasLive = runs.some(r => isLocalAgentRunLive(r.phase));
  React.useEffect(() => {
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);

  // Clear stopping flag only once the run is no longer live.
  React.useEffect(() => {
    setStoppingIds(prev => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, number> = {};
      for (const id of keys) {
        const match = runs.find(r => r.runId === id);
        if (match && (match.turns ?? 1) === prev[id] && isLocalAgentRunLive(match.phase)) {
          next[id] = match.turns ?? 1;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [runs]);

  React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    getSessionSmartMergeVersion,
    getSessionSmartMergeVersion,
  );
  const controller = useSidebarMerge(sessionId, runs, t, dismissOverlay);
  const hasSmartMergeState = hasVisibleSessionSmartMergeState(sessionId);
  if (runs.length === 0) {
    if (!sessionId || !hasSmartMergeState) return null;
    return (
      <div className="dtr-la-list" data-local-agents-section="">
        <style>{PANEL_STYLES}{worktreeActionStyles}</style>
        <SessionSmartMergePanel t={t} controller={controller} variant="sidebar"/>
      </div>
    );
  }

  const panelIds = new Set(controller.pendingRuns.map(run => run.runId));
  if (controller.showWorkflow) for (const row of controller.workflow?.rows ?? []) panelIds.add(row.runId);
  if (controller.historyOpen) for (const entry of controller.history) panelIds.add(entry.runId);
  const activity = runs.filter(run => !panelIds.has(run.runId));
  const foldable = activity.length > FOLD_LIMIT + 1;
  const shown = foldable && !unfolded ? activity.slice(0, FOLD_LIMIT) : activity;

  const openRun = (run: LocalAgentRunSnapshot) => {
    markRead(run.runId, run.finishedAt ?? run.updatedAt);
    if (openLocalAgentRunInSidebar(run.runId)) {
      dismissOverlay?.();
    }
  };

  const stopRun = (runId: string, turn: number) => {
    setStoppingIds(prev => ({ ...prev, [runId]: turn }));
    void cancelRun(runId, turn).then(ok => {
      if (!ok) {
        setStoppingIds(prev => {
          if (prev[runId] !== turn) return prev;
          const next = { ...prev };
          delete next[runId];
          return next;
        });
      }
    });
  };

  return (
    <div className="dtr-la-list" data-local-agents-section="">
      <style>{PANEL_STYLES}{worktreeActionStyles}</style>
      {/* The Host replaces the title's trailing slot with a drag handle on hover. */}
      {sessionId && <SessionSmartMergePanel t={t} controller={controller} variant="sidebar"/>}
      {shown.map(run => {
        const live = isLocalAgentRunLive(run.phase);
        const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
        const duration = formatRunDuration(elapsedMs);
        const tooltip = buildRowTooltip(run, duration, t);
        const stopping = stoppingIds[run.runId] === (run.turns ?? 1);
        const unread = unreadIds.has(run.runId);
        const pendingWorktree = isRunPendingMerge(run);
        const reviewOnlyWorktree = hasReviewOnlyWorktree(run);

        return (
          <div key={run.runId}>
            <div className="dtr-la-row" data-unread={unread ? '1' : '0'}>
              <button
                type="button"
                className="dtr-la-row-main"
                title={tooltip}
                aria-label={`${run.description} (${duration})`}
                onClick={() => openRun(run)}
              >
                <span className="dtr-la-dot-slot">
                  <span className="dtr-la-dot" data-state={runDotState(run.phase, run.receipt)} />
                </span>
                <span className="dtr-la-label">{run.description}</span>
                {unread && (
                  <span className="dtr-la-unread-tag">{t('localAgentsUnreadBadge')}</span>
                )}
                {(live ? run.worktree?.status === 'active' : pendingWorktree || reviewOnlyWorktree) && run.worktree && (
                  <span className="dtr-la-wt-tag" title={reviewOnlyWorktree ? t('wtReviewOnlyLabel') : run.worktree.branch}>wt</span>
                )}
                <span className="dtr-la-dur">{duration}</span>
                <span className="dtr-la-open" aria-hidden>
                  <ChevronRightIcon />
                </span>
              </button>
              {live && run.canCancel && (
                <button
                  type="button"
                  className="dtr-la-stop"
                  title={t('localAgentsStop')}
                  aria-label={t('localAgentsStop')}
                  disabled={stopping}
                  onClick={() => stopRun(run.runId, run.turns ?? 1)}
                >
                  <StopIcon />
                </button>
              )}
            </div>
            {pendingWorktree && <div className="dtr-la-wt-subrow">
              <WorktreeActions run={run} t={t} mergeLabel="wtMergeShort" onView={() => openRun(run)} />
            </div>}
            {reviewOnlyWorktree && <div className="dtr-la-wt-subrow">
              <WorktreeActions run={run} t={t} discard onView={() => openRun(run)} />
            </div>}
          </div>
        );
      })}
      {foldable && (
        <button
          type="button"
          className="dtr-la-fold"
          onClick={() => setUnfolded(v => !v)}
        >
          {unfolded
            ? t('localAgentsFoldLess')
            : t('localAgentsFoldMore', { count: activity.length - FOLD_LIMIT })}
        </button>
      )}
    </div>
  );
}

function formatProgressText(
  runs: readonly LocalAgentRunSnapshot[],
  unreadIds: ReadonlySet<string>,
  t: Translate,
  includePending: boolean,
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
  if (includePending) {
    const pending = runs.filter(run => isRunPendingMerge(run)).length;
    if (pending) parts.push(t('wtPendingCount', { count: pending }));
  }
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
  const text = formatProgressText(runs, unreadIds, t, true);
  if (!text) return null;
  return (
    <>
      <style>{PANEL_STYLES}</style>
      <span className="dtr-la-progress">{text}</span>
    </>
  );
}

export interface LocalAgentSessionPanelActionsProps {
  t: Translate;
  sessionId?: string;
  dismissOverlay?: () => void;
}

export function LocalAgentSessionPanelActions({ t, sessionId, dismissOverlay }: LocalAgentSessionPanelActionsProps) {
  const { runs } = useLocalAgentRuns(sessionId);
  const controller = useSidebarMerge(sessionId, runs, t, dismissOverlay);
  return <SessionSmartMergePanel controller={controller} t={t} variant="sidebar"/>;
}

function useSidebarMerge(sessionId: string | undefined, rawRuns: readonly LocalAgentRunSnapshot[], t: Translate, dismissOverlay?: () => void) {
  const scopedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
  const { markRead } = useLocalAgentUnread();
  const onInspectRun = React.useCallback((runId: string) => {
    const match = rawRuns.find(r => r.runId === runId && (!scopedSessionId || r.sessionId === scopedSessionId));
    if (match) markRead(match.runId, match.finishedAt ?? match.updatedAt);
    if (openLocalAgentRunInSidebar(runId, 'diff')) {
      dismissOverlay?.();
    }
  }, [dismissOverlay, markRead, rawRuns, scopedSessionId]);
  const canInspect = canOpenLocalAgentRunInSidebar();
  return useSessionSmartMergeController(
    scopedSessionId,
    rawRuns,
    t,
    { variant: 'sidebar', ...(canInspect ? { onInspectRun } : {}) },
  );

}

export function LocalAgentRunsCard({ t }: { t: Translate }) {
  const { runs, loading, refresh, cancelRun } = useLocalAgentRuns(undefined);
  const { unreadIds, soundEnabled, setSoundEnabled, markRead } = useLocalAgentUnread();
  const [now, setNow] = React.useState(() => Date.now());
  const hasLive = runs.some(r => isLocalAgentRunLive(r.phase));
  const canOpen = canOpenLocalAgentRunInSidebar();

  React.useEffect(() => {
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);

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
            const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
            const duration = formatRunDuration(elapsedMs);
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
                    {run.description}
                  </div>
                  {sub && <div className="dtr-la-settings-sub">{sub}</div>}
                </div>
                {unreadIds.has(run.runId) && (
                  <span className="dtr-la-unread-tag">{t('localAgentsUnreadBadge')}</span>
                )}
                <span className="dtr-la-dur">{duration}</span>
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
