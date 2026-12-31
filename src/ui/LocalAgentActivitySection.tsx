import { useVisibleTime } from './features/runs/visible-time.ts';
import * as React from 'react';
import {
  formatRunDuration,
  isLocalAgentRunInWorkingSet,
  isLocalAgentRunLive,
  summarizeRunTokens,
  type LocalAgentRunSnapshot,
} from '../core/local-agent-runs.ts';
import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import {
  canOpenLocalAgentRunInSidebar,
  cancelLocalAgentRun,
  observeLocalAgentRunsList,
  openLocalAgentRunInSidebar,
  useLocalAgentRuns,
} from './local-agent-runs-client.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import { sharedLocalAgentUnread, useLocalAgentUnread } from './local-agent-unread.ts';
import { SessionWorktrees } from './LocalAgentWorktreeDock.tsx';
import type { Translate } from './settings-copy.ts';
import { taskState } from './octopus-labels.ts';
import { observeSessionWorkingSet, type Collaboration, type RunsListSource } from './store/collaboration.ts';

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
  historyOnly?: boolean;
}

// DSH owns timing, folding, hover details and stop confirmation. A continuation
// gets its own item identity so a confirmation cannot carry across turns.
function activityItem(run: LocalAgentRunSnapshot, unread: boolean, t: Translate) {
  const { runId, turns: turn = 1 } = run;
  const live = isLocalAgentRunLive(run.phase);
  const { status, label } = taskState(run, t);
  const agent = agentName(run.agent, run.agentLabel);
  const model = run.model ? run.model + (run.effort ? ' (' + run.effort + ')' : '') : '';
  const text = run.sessionTitle || run.description || runId;
  return {
    id: runId + ':' + turn,
    text: unread ? t('localAgentsUnreadBadge') + ' · ' + text : text,
    status,
    time: live ? run.startedAt : run.finishedAt ?? run.updatedAt,
    details: {
      statusText: label,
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

export interface ObserveLocalAgentActivityOptions {
  store?: Collaboration | (() => Collaboration | undefined);
  subscribeBinding?: (listener: () => void) => () => void;
  list?: RunsListSource;
}

export function observeLocalAgentActivity(
  sessionId: string,
  t: Translate,
  options?: ObserveLocalAgentActivityOptions,
) {
  const source = observeSessionWorkingSet(
    sessionId,
    options?.list ?? observeLocalAgentRunsList(sessionId),
    options?.store,
    options?.subscribeBinding,
  );
  let runs: readonly LocalAgentRunSnapshot[] | undefined;
  let unread: ReadonlySet<string> | undefined;
  let items: ReturnType<typeof activityItem>[] = [];
  return {
    getSnapshot() {
      const next = source.getSnapshot();
      const { unreadIds } = sharedLocalAgentUnread.getSnapshot();
      if (runs !== next || unread !== unreadIds) {
        runs = next;
        unread = unreadIds;
        items = next.map(run => activityItem(run, unreadIds.has(run.runId), t));
      }
      return items;
    },
    subscribe(listener: () => void) {
      const stopSource = source.subscribe(listener);
      const stopUnread = sharedLocalAgentUnread.subscribe(listener);
      return () => { stopSource(); stopUnread(); };
    },
  };
}

export function LocalAgentActivitySection({ t, sessionId, dismissOverlay, historyOnly = false }: LocalAgentActivitySectionProps) {
  if (!sessionId) return null;
  return <SessionWorktrees historyOnly={historyOnly} key={sessionId} sessionId={sessionId} t={t} sidebar
    onView={canOpenLocalAgentRunInSidebar() ? id => {
      const run = observeLocalAgentRunsList(sessionId).getSnapshot().runs.find(r => r.runId === id && r.sessionId === sessionId);
      if (run && openLocalAgentRunInSidebar(id, 'diff')) {
        sharedLocalAgentUnread.markRead(run.runId, run.finishedAt ?? run.updatedAt);
        dismissOverlay?.();
      }
    } : undefined}/>;
}

function formatProgressText(
  runs: readonly LocalAgentRunSnapshot[],
  unreadIds: ReadonlySet<string>,
  t: Translate,
): string {
  if (runs.length === 0) return '';
  const counts = new Map<string, number>();
  let unread = 0;
  for (const run of runs) {
    if (unreadIds.has(run.runId)) unread++;
    const { label } = taskState(run, t);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts].map(([label, count]) => label + ' ' + count);
  if (unread) parts.push(t('localAgentsProgressUnread', { count: unread }));
  return parts.join('\u2002·\u2002');
}

export function LocalAgentActivityBadge({ t, sessionId }: { t: Translate; sessionId?: string }) {
  const { runs: rawRuns } = useLocalAgentRuns(sessionId);
  const runs = sessionId ? rawRuns.filter(isLocalAgentRunInWorkingSet) : [];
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
  const now = useVisibleTime(live);
  return <>{formatRunDuration(durationMs ?? Math.max(0, (finishedAt ?? now) - startedAt))}</>;
});

export function LocalAgentRunsCard({ t }: { t: Translate }) {
  const { runs: recent, loading, refresh, cancelRun } = useLocalAgentRuns(undefined);
  const [includeHistory, setIncludeHistory] = React.useState(false);
  const all = recent.filter(run => !run.sessionArchived);
  const runs = includeHistory ? all : all.filter(isLocalAgentRunInWorkingSet);
  const { unreadIds, soundEnabled, setSoundEnabled, markRead } = useLocalAgentUnread();
  const canOpen = canOpenLocalAgentRunInSidebar();

  return (
    <div className="dtr-la-card">
      <style>{PANEL_STYLES}</style>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
        <div>
          <strong style={{ fontSize: 13 }}>{t('localAgentsRunsTitle')}</strong>
          <p className="dtr-muted" style={{ margin: '2px 0 0', fontSize: 12 }}>{t('localAgentsRunsHint')}</p>
          {(includeHistory || runs.length < all.length) && <label style={{ fontSize: 12 }}>
            <input type="checkbox" checked={includeHistory} onChange={event => setIncludeHistory(event.currentTarget.checked)}/>
            {t('localAgentsIncludeHistory')}
          </label>}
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
            const agent = agentName(run.agent, run.agentLabel);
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
                <AgentIcon id={run.agent}/>
                <span className="dtr-la-dot-slot">
                  <span className="dtr-la-dot" data-state={taskState(run, t).tone} title={taskState(run, t).label} />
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
