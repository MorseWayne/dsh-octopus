import * as React from 'react';
import { pendingPublication, type LocalAgentRunSnapshot as Run, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import { canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, openLocalAgentRunInSidebar, observeLocalAgentRunsList, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { ManualMergeButton } from './ManualMerge.tsx';
import { WorktreeHistory, worktreeHistoryStyles } from './WorktreeMergeNotice.tsx';
import { getActiveWorktreeAction, hasPendingWorktree, hasReviewOnlyWorktree, isOpenCodeEditWorktree, releaseWorktreeAction,
  subscribeWorktreeAction, tryAcquireWorktreeAction } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

export { hasPendingWorktree };
type PendingRun = Run & { worktree: LocalAgentWorktreeInfo };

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
  flex-wrap: wrap;
  max-width: 100%;
  font-size: 13px;
}
.wt-actions button, .wt-feedback button {
  min-height: 32px;
  max-width: 100%;
  overflow-wrap: anywhere;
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
.wt-pill { border-radius: 6px; padding: 1px 7px; font-size: 13px; }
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
  font-size: 13px;
  line-height: 18px;
}
.wt-card-status { flex-wrap: wrap; padding: 7px 12px; }
.wt-confirm-prompt { overflow-wrap: anywhere; }
.wt-task-panel { min-width: 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.wt-task-panel > summary { cursor: pointer; padding: 8px; font-weight: 550; }
.wt-task-panel > ul { max-height: min(42dvh, 380px); margin: 0; padding: 0; list-style: none; overflow: auto; }
.wt-task-panel li.wt-task { display: flex; gap: 5px 10px; padding: 8px; flex-wrap: wrap; align-items: center;
  border-top: 1px solid var(--dsw-alias-border-l1, #8883); }
.wt-task > strong { flex: 1 1 12em; min-width: 0; font-weight: 500; }
.wt-task .wt-history { flex: 1 0 100%; }
@media (pointer: coarse), (max-width: 530px) { .wt-actions button, .wt-task-panel > summary { min-height: 44px; } }
${worktreeHistoryStyles}
`;

export function WorktreeActions({ run, t, discard = false, disabled = false, reviewOnlyLabel = true, onView }: {
  run: PendingRun; t: Translate; discard?: boolean; disabled?: boolean; reviewOnlyLabel?: boolean; onView?: () => void;
}) {
  const read = () => getActiveWorktreeAction(run.runId);
  const busy = React.useSyncExternalStore(subscribeWorktreeAction, read, read);
  const [confirm, setConfirm] = React.useState(false);
  const [error, setError] = React.useState('');
  const reviewOnly = isOpenCodeEditWorktree(run.worktree);
  const locked = disabled || !!busy || pendingPublication(run.worktree) || !!run.queuedPrompts?.length;
  const remove = async () => {
    if (locked || !tryAcquireWorktreeAction(run.runId, 'discard')) return;
    try {
      const res = await discardLocalAgentWorktree(run.runId);
      setConfirm(false);
      if (!res.ok) setError(res.error);
      else {
        if (run.sessionId) void observeLocalAgentRunsList(run.sessionId).refresh();
        void observeLocalAgentRunsList().refresh();
      }
    } finally { releaseWorktreeAction(run.runId); }
  };
  return <>
    <div className="wt-actions" aria-busy={!!busy}>
      {reviewOnly && reviewOnlyLabel && <span className="wt-pill" data-review-only="true">{t('wtReviewOnlyLabel')}</span>}
      {confirm ? <>
        <span className="wt-confirm-prompt">{t('wtDiscardPrompt', { branch: run.worktree.branch })}</span>
        <button type="button" className="wt-destructive" disabled={locked} onClick={() => void remove()}>{t('localAgentsWorktreeConfirmDiscard')}</button>
        <button type="button" onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>
      </> : <>
        {(!reviewOnly || run.phase === 'completed') && <button type="button" className="wt-view"
          disabled={!onView && !canOpenLocalAgentRunInSidebar()} onClick={onView ?? (() => openLocalAgentRunInSidebar(run.runId, 'diff'))}>{t('wtViewDiff')}</button>}
        <ManualMergeButton run={run} t={t} className="wt-merge" disabled={locked}/>
        {(discard || reviewOnly || run.worktree.openCodeNative) && <button type="button" disabled={locked}
          onClick={() => setConfirm(true)}>{t(busy === 'discard' ? 'octopusDeleting' : 'wtDiscard')}</button>}
      </>}
    </div>
    <WorktreeHistory worktree={run.worktree} t={t}/>
    {error && <div className="wt-feedback" role="alert">{error}</div>}
  </>;
}

export function SessionWorktrees({ sessionId, t, sidebar, onView }: {
  sessionId: string; t: Translate; sidebar?: boolean; onView?: ((runId: string) => void) | undefined;
}) {
  const { runs, error } = useLocalAgentRuns(sessionId);
  const scoped = runs.filter(r => r.sessionId === sessionId && !r.sessionArchived);
  const pending = scoped.filter((r): r is PendingRun => hasPendingWorktree(r) || hasReviewOnlyWorktree(r));
  const history = scoped.filter(r => r.worktree && !pending.includes(r as PendingRun) &&
    (r.worktree.agentMerge || r.worktree.status === 'merged'));
  if (!pending.length && !history.length) return null;
  return <div className={sidebar ? undefined : 'wt-dock-shell'}>
    <style>{worktreeActionStyles}</style>
    {pending.length > 0 && <details className="wt-task-panel" open={sidebar || undefined}>
      <summary>{t('wtWorktrees')} · {pending.length}</summary>
      <ul>{pending.map(run => <li className="wt-task" key={run.runId + '/' + run.turns} data-run-id={run.runId}
        data-review-only={isOpenCodeEditWorktree(run.worktree) || undefined}>
        <strong>{run.description.trim() || run.runId}</strong>
        <WorktreeActions run={run} t={t} discard disabled={!!error} {...(onView && { onView: () => onView(run.runId) })}/>
      </li>)}</ul>
    </details>}
    {history.length > 0 && <details className="wt-task-panel"><summary>{t('mmHistory')} · {history.length}</summary>
      <ul>{history.map(r => <li key={r.runId} className="wt-task"><strong>{r.description}</strong><WorktreeHistory worktree={r.worktree} t={t}/></li>)}</ul>
    </details>}
  </div>;
}

export function LocalAgentWorktreeDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  return sessionId?.trim() ? <SessionWorktrees key={sessionId} sessionId={sessionId.trim()} t={t}/> : null;
}
