import { ConflictFiles, WorktreeAgentMergeNotice, worktreeAgentMergeStyles } from './WorktreeMergeNotice.tsx';
import type { WorktreeConflictSummary } from '../core/local-agent-runs.ts';
import * as React from 'react';
import {
  canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, mergeLocalAgentWorktree,
  observeLocalAgentRunsList, openLocalAgentRunInSidebar, reconcileWorktrees,
} from './local-agent-runs-client.ts';
import {
  hasPendingWorktree, SessionSmartMergeButton, SessionSmartMergeHistory, SessionSmartMergeHistoryButton, SessionSmartMergeWorkflow, sessionSmartMergeStyles,
  useSessionSmartMergeController, type PendingWorktreeRun, type SessionSmartMergeController,
} from './SessionSmartMergeControls.tsx';
import type { Translate } from './settings-copy.ts';
import {
  getActiveSmartMergeDecision, getActiveWorktreeAction, isSessionSmartMergeBusy, readWorktreeAgentMerge, releaseWorktreeAction,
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
.smw-row .wt-actions { flex-wrap: wrap; }
${worktreeAgentMergeStyles}
${sessionSmartMergeStyles}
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

export function WorktreeActions({ run, t, mergeLabel = 'wtMerge', discard = false, disabled = false, onView, onAlreadyMerged }: {
  run: PendingRun; t: Translate; mergeLabel?: 'wtMerge' | 'wtQuickMerge' | 'wtMergeShort'; discard?: boolean; disabled?: boolean;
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
    () => isSessionSmartMergeBusy(run.sessionId) || getActiveSmartMergeDecision(run.runId) !== undefined,
    () => isSessionSmartMergeBusy(run.sessionId) || getActiveSmartMergeDecision(run.runId) !== undefined,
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
      </>}
    </div>
    <WorktreeAgentMergeNotice worktree={run.worktree} t={t} className="wt-feedback-agent"/>
    {feedback && <div className="wt-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.conflicts ? <ConflictFiles conflicts={feedback.conflicts} t={t}/> : feedback.text} {feedback.conflict && <button type="button" disabled={!canOpenLocalAgentRunInSidebar()} onClick={view}>{t('wtInspect')}</button>}</div>}
  </>;
}

export function LocalAgentWorktreeDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  const scopedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  return scopedSessionId ? <SessionDock key={scopedSessionId} sessionId={scopedSessionId} t={t}/> : null;
}

function SessionDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  const store = React.useMemo(() => observeLocalAgentRunsList(sessionId), [sessionId]);
  const { runs } = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const controller = useSessionSmartMergeController(sessionId, runs, t, { variant: 'dock' });
  if (!controller.showButton && !controller.showWorkflow && !controller.historyOpen) return null;
  return <div className="wt-dock-shell">
    <style>{worktreeActionStyles}</style>
    <SessionSmartMergePanel controller={controller} t={t} variant="dock"/>
  </div>;
}

export function SessionSmartMergePanel({ controller: smartMerge, t, variant }: {
  controller: SessionSmartMergeController; t: Translate; variant: 'dock' | 'sidebar';
}) {
  const pending = smartMerge.pendingRuns;
  const sessionId = smartMerge.scopedSessionId;
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ text: string; error: boolean }>();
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
    setFeedback({ text: [errors.join(' · ') || (skipped < pending.length ? t('wtReconciled') : ''), skipped ? t('wtSkipped', { count: skipped }) : ''].filter(Boolean).join(' · '), error: errors.length > 0 });
    setBusy(false);
  };
  return <section className="smw-card" data-variant={variant} aria-label={t('wtSmartMergeCardLabel')}>
    <div className="smw-head dtr-la-header-actions">
      <SessionSmartMergeButton controller={smartMerge} t={t} disabled={busy}/>
      {pending.length > 0 && <button type="button" className="smw-history-trigger" disabled={busy || smartMerge.busy}
        onClick={() => void reconcileSession()}>{t(busy ? 'localAgentsRefreshing' : 'wtReconcile')}</button>}
      <SessionSmartMergeHistoryButton controller={smartMerge} t={t}/>
    </div>
    {feedback && <div className="wt-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.text}</div>}
    {!smartMerge.historyOpen && <SessionSmartMergeWorkflow controller={smartMerge} t={t} variant={variant}/>}
    {!smartMerge.historyOpen && unhandled.length > 0 && <ul className="smw-list">
      {unhandled.map(run => <li key={run.runId} className="smw-row" data-run-id={run.runId}>
        <span className="smw-title" title={run.worktree.branch}>{run.description.trim() || run.runId}</span>
        <WorktreeActions run={run} t={t} mergeLabel={variant === 'sidebar' ? 'wtMergeShort' : 'wtMerge'} discard disabled={busy} onView={() => smartMerge.inspectRun(run.runId)}
          onAlreadyMerged={() => setFeedback({ text: t('wtAlreadyMerged'), error: false })}/>
      </li>)}
    </ul>}
    <SessionSmartMergeHistory controller={smartMerge} t={t} variant={variant}/>
  </section>;
}
