import { ConflictFiles, WorktreeAgentMergeNotice, worktreeAgentMergeStyles } from './WorktreeMergeNotice.tsx';
import type { WorktreeConflictSummary } from '../core/local-agent-runs.ts';
import * as React from 'react';
import {
  canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, mergeLocalAgentWorktree,
  observeLocalAgentRunsList, openLocalAgentRunInSidebar, reconcileWorktrees,
} from './local-agent-runs-client.ts';
import {
  hasPendingWorktree, OpenCodeSmartMergeEntry, SessionSmartMergeButton, SessionSmartMergeHistory, SessionSmartMergeHistoryButton, SessionSmartMergeWorkflow, sessionSmartMergeStyles,
  useSessionSmartMergeController, type PendingWorktreeRun, type SessionSmartMergeController,
} from './SessionSmartMergeControls.tsx';
import type { Translate } from './settings-copy.ts';
import {
  agentMergeReason, dockIssueId, getSessionSmartMergeUiState, updateDockDisclosure, needsOpenCodeSmartMerge,
  getActiveSmartMergeDecision, getActiveWorktreeAction, hasReviewOnlyWorktree, isOpenCodeEditWorktree, isSessionSmartMergeBusy, readWorktreeAgentMerge, releaseWorktreeAction,
  subscribeSessionSmartMerge, subscribeWorktreeAction, tryAcquireWorktreeAction, type SharedWorktreeAction,
  type SmartMergeWorkflowView,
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
.wt-actions, .wt-card-status {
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
.wt-actions button, .wt-feedback button {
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
.wt-actions button:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #4b8fe2);
  outline-offset: 1px;
}
.wt-feedback-agent {
  flex: 1 0 100%;
}
.wt-pill { border-radius: 6px; padding: 1px 7px; font-size: 12px; }
.wt-actions button:enabled:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
}
.wt-actions button:disabled { opacity: .55; cursor: default; }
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
.wt-card-status { flex-wrap: wrap; padding: 7px 12px; }
.wt-confirm-prompt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wt-actions:has(.wt-confirm-prompt) { flex: 1 1 16em; }
.wt-actions:has([data-smart-merge-open]) { flex-wrap: wrap; }
.smw-row .wt-actions { flex-wrap: wrap; }
.smw-dock-bar { display: flex; align-items: center; gap: 6px; min-height: 36px; flex-wrap: wrap; padding: 4px 8px; box-sizing: border-box; min-width: 0; }
.smw-dock-disclosure { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; height: 30px; padding: 0 4px; border: 0; border-radius: 5px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.smw-dock-disclosure:hover { color: var(--dsw-alias-brand-primary, LinkText); }
.smw-dock-summary { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.smw-dock-progress { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, GrayText); }
.smw-dock-details { border-top: .5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24)); }
.smw-dock-details .smw-pending-row { flex-direction: row; align-items: center; flex-wrap: wrap; }
.smw-dock-details .smw-pending-row > .smw-title { flex: 1 1 8em; }
.smw-dock-details .smw-pending-row > .wt-actions { margin-left: auto; flex-wrap: wrap; justify-content: flex-end; }
.smw-dock-details .smw-pending-row .wt-actions button { border-color: transparent; background: transparent; }
.smw-dock-details .smw-pending-row .wt-actions button:hover, .smw-dock-details .smw-pending-row .wt-actions button:focus-visible { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent)); }
.smw-dock-details .smw-pending-row:hover .wt-actions button:enabled, .smw-dock-details .smw-pending-row:focus-within .wt-actions button:enabled { color: var(--dsw-alias-label-primary, CanvasText); }
.smw-dock-details .smw-pending-row:hover .wt-actions .wt-merge:enabled, .smw-dock-details .smw-pending-row:focus-within .wt-actions .wt-merge:enabled { color: var(--dsw-alias-brand-primary, LinkText); }
${worktreeAgentMergeStyles}
${sessionSmartMergeStyles}
.smw-card[data-variant="dock"] { box-shadow: none; backdrop-filter: none; }
`;

type Action = SharedWorktreeAction;

export function dockWorkflowIssues(workflow: SmartMergeWorkflowView | undefined): string[] {
  if (!workflow || workflow.kind === 'error' || workflow.kind === 'complete_notice') return [];
  return workflow.rows.filter(row => !row.sharedFailure && row.disposition === 'exception' && !row.active
    && (row.stage === 'awaiting_decision' || (row.outcome === 'conflict' && !row.stage)))
    .map(row => {
      if (row.attempt) return dockIssueId(['attempt', row.attempt.id]);
      // The existing fingerprint contains the receipt token; digest it without exposing it in state or markup.
      let token = '';
      try { token = (JSON.parse(row.sourceFingerprint) as unknown[])[17] as string || ''; } catch { /* no receipt */ }
      return dockIssueId(['workflow', row.batchId ?? workflow.batchKey, row.runId, row.turn, row.outcome, token || [row.reason, row.paths]]);
    });
}

export function dockSummary(expanded: boolean, feedback: { text: string; error: boolean } | undefined, workflow: SmartMergeWorkflowView | undefined, pendingText: string): { text: string; error: boolean } {
  if (!expanded && feedback?.error) return { text: feedback.text, error: true };
  if (workflow) return { text: workflow.summary.text, error: workflow.kind === 'error' };
  return { text: pendingText, error: false };
}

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

export function WorktreeActions({ run, t, mergeLabel = 'wtMerge', discard = false, disabled = false, reviewOnlyLabel = true, onView, onAlreadyMerged, onConflict, onFeedback, onActionStart, announceFeedback = true }: {
  run: PendingRun; t: Translate; mergeLabel?: 'wtMerge' | 'wtQuickMerge' | 'wtMergeShort'; discard?: boolean; disabled?: boolean;
  reviewOnlyLabel?: boolean;
  onView?: () => void;
  onAlreadyMerged?: () => void;
  onConflict?: (identity: string) => void;
  onFeedback?: (feedback: { text: string; error: boolean }) => void;
  onActionStart?: () => void;
  announceFeedback?: boolean;
}) {
  const busy = React.useSyncExternalStore(
    subscribeWorktreeAction,
    () => getActiveWorktreeAction(run.runId),
    () => getActiveWorktreeAction(run.runId),
  );
  const sessionSmartMerging = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => isSessionSmartMergeBusy(run.sessionId) || getActiveSmartMergeDecision(run.runId) !== undefined,
    () => isSessionSmartMergeBusy(run.sessionId) || getActiveSmartMergeDecision(run.runId) !== undefined,
  );
  const [confirm, setConfirm] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ text: string; error?: boolean; conflict?: boolean; conflicts?: WorktreeConflictSummary }>();
  const reviewOnly = isOpenCodeEditWorktree(run.worktree);
  const native = needsOpenCodeSmartMerge(run.worktree);
  const agentMerge = readWorktreeAgentMerge(run.worktree);
  const processingAgentMerge = agentMerge?.status === 'processing';
  const locked = disabled || !!busy || processingAgentMerge || sessionSmartMerging;
  const view = onView ?? (() => openLocalAgentRunInSidebar(run.runId, reviewOnly || native ? 'diff' : undefined));
  const showViewDiff = !reviewOnly || run.phase === 'completed';
  const showDiscard = discard || reviewOnly || native;
  const refreshLists = () => {
    if (run.sessionId) observeLocalAgentRunsList(run.sessionId).refresh();
    observeLocalAgentRunsList().refresh();
  };
  const act = async (action: Action) => {
    if (locked || ((reviewOnly || native) && action !== 'discard')) return;
    onActionStart?.();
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
      const text = conflict ? `${t('wtConflict')} · ${result.error}` : agentMergeReason(result.error, t);
      setFeedback({ text, error: true, conflict, ...(conflicts ? { conflicts } : {}) });
      onFeedback?.({ text, error: true });
      if (conflict) onConflict?.(dockIssueId(['manual', run.runId, run.turns, result.error, conflicts]));
    } else {
      const text = t(action === 'merge' ? 'localAgentsWorktreeMerged' : action === 'discard' ? 'localAgentsWorktreeDiscarded' : 'wtReconciled');
      setFeedback({ text });
      onFeedback?.({ text, error: false });
    }
  };
  const prompt = t('wtDiscardPrompt', { branch: run.worktree.branch });
  return <>
    <div className="wt-actions" aria-busy={!!busy || processingAgentMerge || sessionSmartMerging}>
      {reviewOnly && reviewOnlyLabel && <span className="wt-pill" data-review-only="true">{t('wtReviewOnlyLabel')}</span>}
      {confirm ? <>
        <span className="wt-confirm-prompt" title={prompt}>{prompt}</span>
        <button type="button" className="wt-destructive" disabled={locked} onClick={() => void act('discard')}>{t('localAgentsWorktreeConfirmDiscard')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>
      </> : <>
        {showViewDiff && <button type="button" className="wt-view" disabled={!onView && !canOpenLocalAgentRunInSidebar()} onClick={view}>{t('wtViewDiff')}</button>}
        {native ? <OpenCodeSmartMergeEntry runId={run.runId} sessionId={run.sessionId} t={t} className="wt-merge"/>
          : !reviewOnly && <button type="button" className="wt-merge" disabled={locked} onClick={() => void act('merge')}>{t(busy === 'merge' ? 'wtMerging' : mergeLabel)}</button>}
        {showDiscard && <button type="button" disabled={locked} onClick={() => setConfirm(true)}>{t(busy === 'discard' ? 'octopusDeleting' : 'wtDiscard')}</button>}
      </>}
    </div>
    {!reviewOnly && <WorktreeAgentMergeNotice worktree={run.worktree} t={t} className="wt-feedback-agent"/>}
    {feedback && <div className="wt-feedback" role={announceFeedback ? feedback.error ? 'alert' : 'status' : undefined}>{feedback.conflicts ? <ConflictFiles conflicts={feedback.conflicts} t={t}/> : feedback.text} {feedback.conflict && !reviewOnly && <button type="button" disabled={!canOpenLocalAgentRunInSidebar()} onClick={view}>{t('wtInspect')}</button>}</div>}
  </>;
}

export function LocalAgentWorktreeDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  const scopedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  return scopedSessionId ? <SessionDock key={scopedSessionId} sessionId={scopedSessionId} t={t}/> : null;
}

export function ReviewOnlyWorktrees({ runs, t, variant, onView }: {
  runs: readonly PendingRun[];
  t: Translate;
  variant: 'dock' | 'sidebar';
  onView: (runId: string) => void;
}) {
  return <section className="smw-card" data-variant={variant} data-review-only="true" aria-label={t('wtReviewOnlyLabel')}>
    <div className="smw-head">
      <div className="smw-head-main">
        <span className="smw-heading">{t('wtReviewOnlyLabel')}</span>
        <span className="wt-pill">{t('wtReviewOnlyCount', { count: runs.length })}</span>
      </div>
    </div>
    <div className="smw-dock-details">
      <ul className="smw-list">
        {runs.map(run => <li key={run.runId} className="smw-row smw-pending-row" data-run-id={run.runId}>
          <span className="smw-title" title={run.description.trim() || run.runId}>{run.description.trim() || run.runId}</span>
          <WorktreeActions run={run} t={t} discard reviewOnlyLabel={false} onView={() => onView(run.runId)}/>
        </li>)}
      </ul>
    </div>
  </section>;
}

function SessionDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  const store = React.useMemo(() => observeLocalAgentRunsList(sessionId), [sessionId]);
  const { runs } = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const controller = useSessionSmartMergeController(sessionId, runs, t, { variant: 'dock' });
  const reviewOnlyRuns = React.useMemo(
    () => runs.filter((run): run is PendingRun => run.sessionId === sessionId && hasReviewOnlyWorktree(run)),
    [runs, sessionId],
  );
  const showSmartMerge = controller.showButton || controller.showWorkflow || controller.historyOpen;
  if (!showSmartMerge && reviewOnlyRuns.length === 0) return null;
  return <div className="wt-dock-shell">
    <style>{worktreeActionStyles}</style>
    {showSmartMerge && <SessionSmartMergePanel controller={controller} t={t} variant="dock"/>}
    {reviewOnlyRuns.length > 0 && <ReviewOnlyWorktrees runs={reviewOnlyRuns} t={t} variant="dock"
      onView={runId => openLocalAgentRunInSidebar(runId, 'diff')}/>}
  </div>;
}

export function SessionSmartMergePanel({ controller: smartMerge, t, variant }: {
  controller: SessionSmartMergeController; t: Translate; variant: 'dock' | 'sidebar';
}) {
  const pending = smartMerge.pendingRuns;
  const sessionId = smartMerge.scopedSessionId;
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ text: string; error: boolean; source: 'manual' | 'reconcile'; runId?: string }>();
  const detailsId = React.useId();
  const dock = variant === 'dock';
  const ui = React.useSyncExternalStore(subscribeSessionSmartMerge, () => getSessionSmartMergeUiState(sessionId), () => getSessionSmartMergeUiState(sessionId));
  const expanded = dock && ui?.dockDisclosure.expanded === true;
  const workflow = smartMerge.showWorkflow ? smartMerge.workflow : undefined;
  const issueKeys = dockWorkflowIssues(workflow);
  const issueKey = issueKeys.join('\0');
  React.useEffect(() => {
    if (dock && issueKey) updateDockDisclosure(sessionId, { type: 'issues', ids: issueKey.split('\0') });
  }, [issueKey, dock, sessionId]);
  React.useEffect(() => {
    if (dock && feedback?.source === 'manual' && feedback.runId && !pending.some(run => run.runId === feedback.runId)) setFeedback(undefined);
  }, [dock, feedback, pending]);
  if (!smartMerge.showButton && !smartMerge.showWorkflow && !smartMerge.history.length && !smartMerge.historyOpen) return null;
  const workflowIds = new Set(smartMerge.showWorkflow ? smartMerge.workflow?.rows.map(row => row.runId) : []);
  const unhandled = pending.filter(run => !workflowIds.has(run.runId));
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
    if (!dock || errors.length || skipped) setFeedback({ text: [errors.join(' · ') || (skipped < pending.length ? t('wtReconciled') : ''), skipped ? t('wtSkipped', { count: skipped }) : ''].filter(Boolean).join(' · '), error: errors.length > 0 || (dock && skipped > 0), source: 'reconcile' });
    setBusy(false);
  };
  const { text: summary, error: summaryError } = dockSummary(expanded, feedback, workflow, t('wtPendingCount', { count: pending.length }));
  const disclosureLabel = t(expanded ? 'wtDockCollapse' : 'wtDockExpand', { summary });
  const feedbackInRow = dock && feedback?.source === 'manual' && !smartMerge.historyOpen && unhandled.some(run => run.runId === feedback.runId);
  return <section className="smw-card" data-variant={variant} aria-label={t('wtSmartMergeCardLabel')}>
    {dock && <div className="smw-dock-bar">
      <button type="button" className="smw-dock-disclosure" aria-expanded={expanded} aria-controls={detailsId} aria-label={disclosureLabel} title={disclosureLabel} onClick={() => updateDockDisclosure(sessionId, { type: 'toggle' })}>
        <svg className="smw-chevron" width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
        <span className="smw-dock-summary" role={!expanded && smartMerge.isPrimarySurface ? summaryError ? 'alert' : 'status' : undefined} data-smart-merge-state={workflow?.summary.kind}>{summary}</span>
        {workflow && workflow.totalCount > 0 && <span className="smw-dock-progress">{t('wtSmartMergeProgressCount', { total: workflow.totalCount, disposed: workflow.disposedCount })}</span>}
      </button>
      <SessionSmartMergeButton controller={{ ...smartMerge, trigger: async () => { setFeedback(undefined); await smartMerge.trigger(); } }} t={t} disabled={busy}/>
    </div>}
    <div id={dock ? detailsId : undefined} className={dock ? 'smw-dock-details' : undefined} hidden={dock && !expanded}>
    <div className="smw-head dtr-la-header-actions">
      {!dock && <SessionSmartMergeButton controller={smartMerge} t={t} disabled={busy}/>}
      {pending.length > 0 && <button type="button" className="smw-history-trigger" disabled={busy || smartMerge.busy}
        onClick={() => void reconcileSession()}>{t(busy ? 'localAgentsRefreshing' : 'wtReconcile')}</button>}
      <SessionSmartMergeHistoryButton controller={smartMerge} t={t}/>
    </div>
    {feedback && !feedbackInRow && <div className="wt-feedback" role={!dock || (expanded && smartMerge.isPrimarySurface) ? feedback.error ? 'alert' : 'status' : undefined}>{feedback.text}</div>}
    {!smartMerge.historyOpen && <SessionSmartMergeWorkflow controller={dock ? { ...smartMerge, isPrimarySurface: expanded && smartMerge.isPrimarySurface } : smartMerge} t={t} variant={variant} inlineDetails={dock}/>}
    {!smartMerge.historyOpen && unhandled.length > 0 && <ul className="smw-list">
      {unhandled.map(run => <li key={run.runId} className="smw-row smw-pending-row" data-run-id={run.runId}>
        <span className="smw-title" title={run.description.trim() || run.runId}>{run.description.trim() || run.runId}</span>
        <WorktreeActions run={run} t={t} mergeLabel={variant === 'sidebar' ? 'wtMergeShort' : 'wtMerge'} discard disabled={busy} onView={() => smartMerge.inspectRun(run.runId)}
          onAlreadyMerged={() => { if (!dock) setFeedback({ text: t('wtAlreadyMerged'), error: false, source: 'manual', runId: run.runId }); }}
          {...(dock ? { onConflict: (id: string) => updateDockDisclosure(sessionId, { type: 'issues', ids: [id] }), onActionStart: () => setFeedback(undefined), onFeedback: (result: { text: string; error: boolean }) => setFeedback(result.error ? { ...result, source: 'manual', runId: run.runId } : undefined), announceFeedback: expanded && smartMerge.isPrimarySurface } : {})}/>
      </li>)}
    </ul>}
    <SessionSmartMergeHistory controller={smartMerge} t={t} variant={variant}/>
    </div>
  </section>;
}
