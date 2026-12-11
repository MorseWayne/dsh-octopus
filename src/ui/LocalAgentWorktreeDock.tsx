import { ConflictFiles, WorktreeAgentMergeNotice, worktreeAgentMergeStyles } from './WorktreeMergeNotice.tsx';
import type { WorktreeConflictSummary } from '../core/local-agent-runs.ts';
import * as React from 'react';
import {
  canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, mergeLocalAgentWorktree,
  observeLocalAgentRunsList, openLocalAgentRunInSidebar, reconcileWorktrees,
} from './local-agent-runs-client.ts';
import {
  hasPendingWorktree, SessionSmartMergeButton, SessionSmartMergeFeedback, sessionSmartMergeStyles,
  useSessionSmartMergeController, type PendingWorktreeRun,
} from './SessionSmartMergeControls.tsx';
import type { Translate } from './settings-copy.ts';
import {
  getActiveWorktreeAction, isSessionSmartMergeBusy, readWorktreeAgentMerge, releaseWorktreeAction,
  subscribeSessionSmartMerge, subscribeWorktreeAction, tryAcquireWorktreeAction, type SharedWorktreeAction,
} from './worktree-agent-merge.ts';

export { hasPendingWorktree };
type PendingRun = PendingWorktreeRun;

export const worktreeActionStyles = `
.wt-dock-shell {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 6px));
  margin: 6px auto 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.wt-dock {
  position: relative;
  isolation: isolate;
  container-type: inline-size;
  box-sizing: border-box;
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 6px));
  margin: 0 auto;
  border: .5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, Canvas));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));
  box-shadow: var(--dsw-elevation-panel, 0 2px 8px rgba(0,0,0,.18));
  overflow: hidden;
}
.wt-actions, .wt-card-status, .wt-dock-row, .wt-dock-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.wt-actions {
  flex: none;
  flex-wrap: nowrap;
  max-width: 100%;
  font-size: 12px;
}
.wt-actions button, .wt-feedback button, .wt-dock button {
  flex-shrink: 0;
  white-space: nowrap;
  font: inherit;
  line-height: 18px;
  padding: 2px 8px;
  border-radius: 6px;
  border: .5px solid transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: transparent;
  cursor: pointer;
}
.wt-actions .wt-view { border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.28)); }
.wt-actions .wt-merge, .wt-pill {
  color: var(--dsw-alias-brand-primary, LinkText);
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.wt-actions button:focus-visible, .wt-dock button:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #4b8fe2);
  outline-offset: 1px;
}
.wt-feedback-agent {
  flex: 1 0 100%;
}
.wt-pill { border-radius: 6px; padding: 1px 7px; font-size: 12px; }
.wt-actions button:enabled:hover, .wt-dock button:enabled:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
}
.wt-actions button:disabled, .wt-dock button:disabled { opacity: .55; cursor: default; }
.wt-actions .wt-destructive, .wt-feedback[role=alert] { color: var(--dsw-alias-state-error-primary, #bb514a); }
.wt-feedback {
  box-sizing: border-box;
  flex: 1 0 100%;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 5px;
  background: color-mix(in srgb, currentColor 6%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 18px;
}
.wt-dock-head {
  box-sizing: border-box;
  min-height: 36px;
  padding: 4px 8px 4px 12px;
  gap: 8px;
  flex-wrap: nowrap;
}
.wt-dock .wt-toggle { display: inline-flex; align-items: center; gap: 5px; color: inherit; padding-inline: 0 4px; font-weight: 500; }
.wt-chevron { transition: transform 150ms ease-out; }
.wt-toggle[aria-expanded=true] .wt-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .wt-chevron { transition: none; } }
.wt-dock-summary, .wt-dock-title, .wt-branch, .wt-confirm-prompt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-dock-summary, .wt-row-info { flex: 1 1 auto; min-width: 0; }
.wt-dock-summary, .wt-branch { color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; }
.wt-dock-row, .wt-card-status { flex-wrap: wrap; padding: 7px 12px; }
.wt-row-info { display: flex; flex-direction: column; flex-basis: 7em; }
.wt-dock-title { font-weight: 500; }
.wt-dock-list { max-height: min(34vh, 260px); overflow-y: auto; }
.wt-dock-list .wt-dock-row { border-top: .5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18)); }
.wt-dock-list .wt-dock-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.06)); }
.wt-dock-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  margin-left: auto;
  max-width: 100%;
  flex-wrap: nowrap;
}
.wt-dock-smart-feedback {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 12px 6px;
  font-size: 12px;
  line-height: 18px;
  border-top: .5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.16));
}
.wt-dock-smart-feedback:first-child {
  border-top: 0;
  padding-top: 6px;
}
.wt-dock-smart-feedback details {
  min-width: 0;
  max-width: 100%;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}
.wt-dock-smart-feedback summary {
  cursor: pointer;
}
.wt-dock > .wt-feedback { margin: 4px 8px 6px; }
.wt-actions:has(.wt-confirm-prompt) { flex: 1 1 16em; }
@container (max-width: 440px) {
  .wt-dock-head { flex-wrap: wrap; }
  .wt-dock-head-actions { flex-wrap: wrap; }
  .wt-dock-row .wt-actions { flex-wrap: wrap; }
}
${worktreeAgentMergeStyles}
${sessionSmartMergeStyles}
.wt-dock button.dtr-la-smart-merge-btn,
.wt-actions button.dtr-la-smart-merge-btn {
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
}
`;

type Action = SharedWorktreeAction;

async function performAction(runId: string, action: Action, t: Translate): Promise<
  | { ok: true; alreadyMerged?: boolean }
  | { ok: false; error: string; conflict?: boolean; conflicts?: WorktreeConflictSummary; alreadyMerged?: boolean }
> {
  if (!tryAcquireWorktreeAction(runId, action)) {
    return {
      ok: false as const,
      error: t('wtBusy'),
    };
  }
  try {
    if (action === 'merge') return await mergeLocalAgentWorktree(runId);
    if (action === 'discard') return await discardLocalAgentWorktree(runId);
    return await reconcileWorktrees({ runId, autoClean: false });
  } finally {
    releaseWorktreeAction(runId);
  }
}

export function WorktreeActions({ run, t, mergeLabel = 'wtMerge', discard = false, reconcile = false, beforeReconcile, disabled = false, onView, onAlreadyMerged }: {
  run: PendingRun; t: Translate; mergeLabel?: 'wtMerge' | 'wtQuickMerge' | 'wtMergeShort'; discard?: boolean; reconcile?: boolean; beforeReconcile?: React.ReactNode; disabled?: boolean;
  onView?: () => void;
  onAlreadyMerged?: () => void;
}) {
  const busy = React.useSyncExternalStore(
    subscribeWorktreeAction,
    () => getActiveWorktreeAction(run.runId),
    () => getActiveWorktreeAction(run.runId),
  );
  const sessionSmartMerging = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => isSessionSmartMergeBusy(run.sessionId),
    () => isSessionSmartMergeBusy(run.sessionId),
  );
  const [confirm, setConfirm] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ text: string; error?: boolean; conflict?: boolean; conflicts?: WorktreeConflictSummary }>();
  const agentMerge = readWorktreeAgentMerge(run.worktree);
  const processingAgentMerge = agentMerge?.status === 'processing';
  const locked = disabled || !!busy || processingAgentMerge || sessionSmartMerging;
  const view = onView ?? (() => openLocalAgentRunInSidebar(run.runId));
  const refreshLists = () => {
    if (run.sessionId) observeLocalAgentRunsList(run.sessionId).refresh();
    observeLocalAgentRunsList().refresh();
  };
  const act = async (action: Action) => {
    if (locked) return;
    setFeedback(undefined);
    setConfirm(false);
    const result = await performAction(run.runId, action, t);
    if (!result.ok) {
      if (result.alreadyMerged) {
        setFeedback({ text: t('wtAlreadyMerged') });
        onAlreadyMerged?.();
        refreshLists();
        return;
      }
      const { conflicts } = result;
      const conflict = result.conflict === true;
      setFeedback({ text: conflict ? `${t('wtConflict')} · ${result.error}` : result.error, error: true, conflict, ...(conflicts ? { conflicts } : {}) });
    } else {
      setFeedback({ text: t(action === 'merge' ? 'localAgentsWorktreeMerged' : action === 'discard' ? 'localAgentsWorktreeDiscarded' : 'wtReconciled') });
    }
  };
  const prompt = t('wtDiscardPrompt', { branch: run.worktree.branch });
  return <>
    <div className="wt-actions" aria-busy={!!busy || processingAgentMerge || sessionSmartMerging}>
      {confirm ? <>
        <span className="wt-confirm-prompt" title={prompt}>{prompt}</span>
        <button type="button" className="wt-destructive" disabled={locked} onClick={() => void act('discard')}>{t('localAgentsWorktreeConfirmDiscard')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>
      </> : <>
        <button type="button" className="wt-view" disabled={!canOpenLocalAgentRunInSidebar()} onClick={view}>{t('wtViewDiff')}</button>
        <button type="button" className="wt-merge" disabled={locked} onClick={() => void act('merge')}>{t(busy === 'merge' ? 'wtMerging' : mergeLabel)}</button>
        {discard && <button type="button" disabled={locked} onClick={() => setConfirm(true)}>{t(busy === 'discard' ? 'octopusDeleting' : 'wtDiscard')}</button>}
        {reconcile && <span className="wt-dock-head-actions">{beforeReconcile}<button type="button" disabled={locked} onClick={() => void act('reconcile')}>{t(busy === 'reconcile' ? 'localAgentsRefreshing' : 'wtReconcile')}</button></span>}
      </>}
    </div>
    <WorktreeAgentMergeNotice worktree={run.worktree} t={t} className="wt-feedback-agent"/>
    {feedback && <div className="wt-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.conflicts ? <ConflictFiles conflicts={feedback.conflicts} t={t}/> : feedback.text} {feedback.conflict && <button type="button" disabled={!canOpenLocalAgentRunInSidebar()} onClick={view}>{t('wtInspect')}</button>}</div>}
  </>;
}

export function LocalAgentWorktreeDock({ sessionId, t, defaultExpanded = false }: { sessionId: string; t: Translate; defaultExpanded?: boolean }) {
  const scopedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  return scopedSessionId ? <SessionDock key={scopedSessionId} sessionId={scopedSessionId} t={t} defaultExpanded={defaultExpanded}/> : null;
}

function SessionDock({ sessionId, t, defaultExpanded }: { sessionId: string; t: Translate; defaultExpanded: boolean }) {
  const store = React.useMemo(() => observeLocalAgentRunsList(sessionId), [sessionId]);
  const { runs: rawRuns } = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const runs = React.useMemo(
    () => rawRuns.filter(run => run.sessionId === sessionId),
    [rawRuns, sessionId],
  );
  const pending = React.useMemo(
    () => runs.filter((run): run is PendingRun => hasPendingWorktree(run)),
    [runs],
  );
  const smartMerge = useSessionSmartMergeController(sessionId, runs, t);
  const [expanded, setExpanded] = React.useState(defaultExpanded);
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ text: string; error: boolean }>();
  if (!pending.length) {
    if (smartMerge.submitting || smartMerge.summary) {
      return <section className="wt-dock-shell" aria-label={t('wtWorktrees')}>
        <style>{worktreeActionStyles}</style>
        <div className="wt-dock">
          {smartMerge.showButton && <div className="wt-dock-head">
            <div className="wt-dock-head-actions">
              <SessionSmartMergeButton controller={smartMerge} t={t} disabled={busy}/>
            </div>
          </div>}
          {smartMerge.summary && <div className="wt-dock-smart-feedback">
            <SessionSmartMergeFeedback summary={smartMerge.summary} t={t}/>
          </div>}
          {feedback && <div className="wt-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.text}</div>}
        </div>
      </section>;
    }
    return feedback ? <div role="status">{feedback.text}</div> : null;
  }
  const multiple = pending.length > 1;
  const reconcileSession = async () => {
    if (busy || smartMerge.busy || isSessionSmartMergeBusy(sessionId)) return;
    setBusy(true);
    setFeedback(undefined);
    const errors: string[] = [];
    let skipped = 0;
    for (const run of pending) {
      if (readWorktreeAgentMerge(run.worktree)?.status === 'processing' || getActiveWorktreeAction(run.runId) || isSessionSmartMergeBusy(run.sessionId)) {
        skipped++;
        continue;
      }
      const result = await performAction(run.runId, 'reconcile', t);
      if (!result.ok) errors.push(`${run.description || run.runId}: ${result.error}`);
    }
    setFeedback({ text: [errors.join(' · ') || (skipped < pending.length ? t('wtReconciled') : ''), skipped ? t('wtSkipped', { count: skipped }) : ''].filter(Boolean).join(' · '), error: errors.length > 0 });
    setBusy(false);
  };
  const latest = pending.reduce((newest, run) =>
    (run.finishedAt ?? run.updatedAt) > (newest.finishedAt ?? newest.updatedAt) ? run : newest
  );
  const summary = latest.description.trim() || latest.worktree.branch;
  const smartMergeButton = smartMerge.showButton
    ? <SessionSmartMergeButton controller={smartMerge} t={t} disabled={busy}/>
    : null;
  const rows = (!multiple || expanded) && pending.map(run => <div key={run.runId} className="wt-dock-row">
    <div className="wt-row-info" title={[run.description, run.worktree.branch].filter(Boolean).join(' · ')}>
      <span className="wt-dock-title">{run.description.trim() || run.runId}</span>
      <span className="wt-branch">{run.worktree.branch}</span>
    </div>
    <WorktreeActions
      run={run}
      t={t}
      onAlreadyMerged={() => setFeedback({ text: t('wtAlreadyMerged'), error: false })}
      discard
      reconcile={!multiple}
      beforeReconcile={!multiple ? smartMergeButton : undefined}
      disabled={busy}
    />
  </div>);
  return <section className="wt-dock-shell" aria-label={t('wtWorktrees')}>
    <style>{worktreeActionStyles}</style>
    <div className="wt-dock">
      {multiple ? <><div className="wt-dock-head">
        <button type="button" className="wt-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
            <circle cx="4" cy="3" r="1.6"/><circle cx="4" cy="13" r="1.6"/><circle cx="12" cy="5" r="1.6"/>
            <path d="M4 4.6v6.8M12 6.6c0 3-3 3.4-8 3.4"/>
          </svg>
          {t('wtPendingCount', { count: pending.length })}
          <svg className="wt-chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden>
            <path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4"/>
          </svg>
        </button>
        <span className="wt-dock-summary" title={summary}>{summary}</span>
        <div className="wt-dock-head-actions">
          {smartMergeButton}
          <button type="button" disabled={busy || smartMerge.busy} onClick={() => void reconcileSession()}>{t(busy ? 'localAgentsRefreshing' : 'wtReconcile')}</button>
        </div>
      </div>{expanded && <div className="wt-dock-list">{rows}</div>}</> : rows}
      {smartMerge.summary && <div className="wt-dock-smart-feedback">
        <SessionSmartMergeFeedback summary={smartMerge.summary} t={t}/>
      </div>}
      {feedback && <div className="wt-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.text}</div>}
    </div>
  </section>;
}
