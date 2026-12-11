import * as React from 'react';
import {
  isLocalAgentRunLive,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
} from '../core/local-agent-runs.ts';
import {
  observeLocalAgentRunsList,
  requestSessionSmartMerge,
} from './local-agent-runs-client.ts';
import type { Translate } from './settings-copy.ts';
import {
  clearSessionSmartMergeState,
  formatSessionSmartMergeSummary,
  getActiveWorktreeAction,
  getSessionSmartMergeState,
  latestSmartMerge,
  readWorktreeAgentMerge,
  setSessionSmartMergeState,
  subscribeSessionSmartMerge,
  subscribeWorktreeAction,
  tryBeginSessionSmartMerge,
  type SessionSmartMergeSummary,
} from './worktree-agent-merge.ts';

export type PendingWorktreeRun = LocalAgentRunSnapshot & { worktree: LocalAgentWorktreeInfo };

export function hasPendingWorktree(run: LocalAgentRunSnapshot): run is PendingWorktreeRun {
  return !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active';
}

export const sessionSmartMergeStyles = `
.dtr-la-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
  margin-block: 2px 4px;
}
.dtr-la-smart-merge-btn,
.wt-dock button.dtr-la-smart-merge-btn,
.wt-actions button.dtr-la-smart-merge-btn {
  flex: none;
  white-space: nowrap;
  padding: 1px 8px;
  border-radius: 5px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 10%, transparent);
  color: var(--dsw-alias-brand-primary, LinkText);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
}
.dtr-la-smart-merge-btn:hover:not(:disabled),
.wt-dock button.dtr-la-smart-merge-btn:enabled:hover,
.wt-actions button.dtr-la-smart-merge-btn:enabled:hover {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 18%, transparent);
}
.dtr-la-smart-merge-btn:focus-visible,
.wt-dock button.dtr-la-smart-merge-btn:focus-visible,
.wt-actions button.dtr-la-smart-merge-btn:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: 1px;
}
.dtr-la-smart-merge-btn:disabled,
.wt-dock button.dtr-la-smart-merge-btn:disabled,
.wt-actions button.dtr-la-smart-merge-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.dtr-la-smart-status {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11.5px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
}
.dtr-la-smart-status[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dtr-la-smart-status[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.dtr-la-smart-status[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-la-smart-status[data-tone="info"] {
  color: var(--dsw-alias-brand-primary, #4b8fe2);
}
`;

export interface SessionSmartMergeController {
  scopedSessionId?: string;
  pendingCount: number;
  submitting: boolean;
  serverProcessing: boolean;
  busy: boolean;
  manualBusy: boolean;
  showButton: boolean;
  summary?: SessionSmartMergeSummary;
  trigger: () => Promise<void>;
}

export function useSessionSmartMergeController(
  sessionId: string | undefined,
  rawRuns: readonly LocalAgentRunSnapshot[],
  t: Translate,
): SessionSmartMergeController {
  const scopedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
  const runs = React.useMemo(
    () => (scopedSessionId ? rawRuns.filter(r => r.sessionId === scopedSessionId) : []),
    [rawRuns, scopedSessionId],
  );
  const smartMerge = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => getSessionSmartMergeState(scopedSessionId),
    () => getSessionSmartMergeState(scopedSessionId),
  );

  const pendingRuns = React.useMemo(() => runs.filter(hasPendingWorktree), [runs]);
  const pendingCount = pendingRuns.length;
  const hasManualAction = () => pendingRuns.some(r => getActiveWorktreeAction(r.runId) !== undefined);
  const manualBusy = React.useSyncExternalStore(subscribeWorktreeAction, hasManualAction, hasManualAction);
  const submitting = smartMerge?.phase === 'submitting';
  const serverProcessing = pendingRuns.some(r => readWorktreeAgentMerge(r.worktree)?.status === 'processing');
  const busy = submitting || serverProcessing;
  const showButton = Boolean(scopedSessionId && (pendingCount > 0 || submitting));
  const streamed = scopedSessionId ? latestSmartMerge(runs, scopedSessionId) : undefined;
  const lastResult = !smartMerge || (streamed && streamed.updatedAt > smartMerge.updatedAt) ? streamed : smartMerge;
  const summary = busy ? undefined : formatSessionSmartMergeSummary(lastResult, t);

  const trigger = React.useCallback(async () => {
    if (!scopedSessionId || busy || !pendingCount || pendingRuns.some(r => getActiveWorktreeAction(r.runId))) return;
    if (!tryBeginSessionSmartMerge(scopedSessionId)) return;
    const targetSessionId = scopedSessionId;
    try {
      const res = await requestSessionSmartMerge(targetSessionId);
      // Both entry points stay locked until the current session's snapshot
      // has caught up (or its bounded refresh fails).
      await observeLocalAgentRunsList(targetSessionId).refresh();
      if (res.ok) {
        setSessionSmartMergeState(targetSessionId, { phase: 'result', items: res.items });
      } else if (res.alreadyProcessing) {
        // The stream reports live work. Don't latch a stale busy message if
        // the run settles between this response and the next snapshot.
        clearSessionSmartMergeState(targetSessionId);
      } else {
        setSessionSmartMergeState(targetSessionId, { phase: 'error', error: res.error });
      }
    } catch (err) {
      setSessionSmartMergeState(targetSessionId, {
        phase: 'error',
        error: err instanceof Error ? err.message : 'smart_merge_failed',
      });
    } finally {
      void observeLocalAgentRunsList().refresh();
    }
  }, [busy, pendingCount, pendingRuns, scopedSessionId]);

  return {
    ...(scopedSessionId ? { scopedSessionId } : {}),
    pendingCount,
    submitting,
    serverProcessing,
    busy,
    manualBusy,
    showButton,
    ...(summary ? { summary } : {}),
    trigger,
  };
}

export function SessionSmartMergeButton({
  controller,
  t,
  disabled = false,
}: {
  controller: SessionSmartMergeController;
  t: Translate;
  disabled?: boolean;
}) {
  if (!controller.showButton) return null;
  const isDisabled = controller.busy || controller.manualBusy || disabled;
  return (
    <button
      type="button"
      className="dtr-la-smart-merge-btn"
      data-smart-merge-action="session"
      data-state={controller.busy ? 'busy' : 'ready'}
      aria-busy={controller.busy}
      disabled={isDisabled}
      title={
        controller.manualBusy || disabled
          ? t('wtBusy')
          : controller.busy
            ? t('wtSmartMergeBusy')
            : t('wtSmartMergeTitle', { count: controller.pendingCount })
      }
      onClick={event => {
        event?.stopPropagation?.();
        if (isDisabled) return;
        void controller.trigger();
      }}
    >
      {controller.busy ? t('wtSmartMergeBusy') : t('wtSmartMerge', { count: controller.pendingCount })}
    </button>
  );
}

export function SessionSmartMergeFeedback({
  summary,
  t,
}: {
  summary?: SessionSmartMergeSummary | undefined;
  t: Translate;
}) {
  if (!summary) return null;
  return (
    <>
      <div
        className="dtr-la-smart-status"
        data-smart-merge-state={summary.kind}
        data-tone={summary.tone}
        role={summary.tone === 'error' ? 'alert' : 'status'}
      >
        {summary.text}
      </div>
      {summary.detail && (
        <details>
          <summary>{t('wtSmartMergeDetails')}</summary>
          {summary.detail}
        </details>
      )}
    </>
  );
}
