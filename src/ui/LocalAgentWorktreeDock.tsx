import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import * as React from 'react';
import { pendingPublication, type LocalAgentRunSnapshot as Run, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import { canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, useDiscardConfirmation, openLocalAgentRunInSidebar, observeLocalAgentRunsList, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { DeliveryHistory } from './DeliveryHistory.tsx';
import { DockTaskTimes } from './DockTimes.tsx';
import { deliveryBatches, deliveryOpen, deliveryStatus } from '../core/delivery.ts';
import { DeliveryCards, GroupPicker, RecoveryActions } from './DeliveryCard.tsx';
import { deliveryStyles } from './delivery-styles.ts';
import { ManualMergeButton } from './ManualMerge.tsx';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
import { WorktreeHistory, worktreeHistoryStyles } from './WorktreeMergeNotice.tsx';
import { getActiveWorktreeAction, hasPendingWorktree, manualMergeBlockCopy,
  manualMergeBlockReason, releaseWorktreeAction, subscribeWorktreeAction, tryAcquireWorktreeAction } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

export { hasPendingWorktree };
type PendingRun = Run & { worktree: LocalAgentWorktreeInfo };

export const worktreeActionStyles = `
${deliveryStyles}
.wt-dock-shell,
.wt-sidebar-root,
.wt-actions,
.wt-card-status,
.wt-feedback {
  --wt-bg: var(--dsw-alias-bg-base, Canvas);
  --wt-surface: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.05));
  --wt-surface-raised: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  --wt-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  --wt-border: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  --wt-border-strong: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  --wt-text: var(--dsw-alias-label-primary, CanvasText);
  --wt-muted: var(--dsw-alias-label-secondary, GrayText);
  --wt-accent: var(--dsw-alias-brand-primary, #3b82f6);
  --wt-primary-bg: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #3b82f6));
  --wt-primary-hover: var(--dsw-alias-button-primary-hover, var(--wt-primary-bg));
  --wt-primary-fg: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-on-color, #ffffff));
  --wt-success: var(--dsw-alias-state-success-primary, #2e9b60);
  --wt-warn: var(--dsw-alias-state-warn-label, #c68616);
  --wt-danger: var(--dsw-alias-state-error-primary, #d94848);
  --wt-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  --wt-ease: cubic-bezier(0.22, 1, 0.36, 1);
  font-variant-numeric: tabular-nums;
}
.wt-dock-shell {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  font-size: 13px;
  line-height: 1.45;
  color: var(--wt-text);
}
.wt-dock-shell *,
.wt-sidebar-root * {
  box-sizing: border-box;
}
.wt-dock-panel {
  background: var(--wt-surface);
  border: 1px solid var(--wt-border);
  border-radius: 10px;
  overflow: hidden;
}
.wt-dock-status {
  margin-inline-start: auto;
  color: var(--wt-muted);
  font-weight: 500;
  white-space: nowrap;
}
.wt-tray {
  max-height: min(42dvh, 360px);
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--wt-border-strong) transparent;
  border-top: 1px solid var(--wt-border);
}
.wt-sidebar-root {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--wt-text);
}
.wt-sidebar-root .wt-task-panel > summary {
  padding: 4px 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  font: var(--dsw-font-xs-13, 13px/20px system-ui, sans-serif);
}
.wt-tray > .wt-history-panel:not(:first-child) {
  border-top: 1px solid var(--wt-border);
}
.wt-task-panel {
  min-width: 0;
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.wt-task-panel > summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
  user-select: none;
  font-weight: 550;
  color: var(--wt-text);
  transition: background-color 150ms var(--wt-ease);
}
.wt-task-panel > summary::-webkit-details-marker { display: none; }
.wt-task-panel > summary:hover {
  background: var(--wt-hover);
}
.wt-task-panel > summary:focus-visible {
  outline: 1.5px solid var(--wt-accent);
  outline-offset: -2px;
}
.wt-history-panel > summary {
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 500;
  color: var(--wt-muted);
}
.wt-panel-lead {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.wt-panel-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-count-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--wt-surface-raised);
  border: 1px solid var(--wt-border);
  color: var(--wt-muted);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.wt-panel-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  color: var(--wt-muted);
  transition: transform 160ms var(--wt-ease), color 150ms var(--wt-ease);
}
.wt-task-panel[open] > summary > .wt-panel-chev {
  transform: rotate(90deg);
  color: var(--wt-text);
}
.wt-task-panel > ul {
  max-height: min(42dvh, 360px);
  margin: 0;
  padding: 0;
  list-style: none;
  overflow: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--wt-border-strong) transparent;
}
.wt-tray .wt-task-panel > ul {
  max-height: none;
  overflow: visible;
}
.wt-tray time {
  display: inline-block;
  max-width: 100%;
  overflow-wrap: normal;
  color: var(--wt-muted);
  font-size: 12px;
}
.wt-tray .dl-card time,
.wt-tray time + time {
  margin-inline-start: 8px;
  max-width: calc(100% - 8px);
}
.wt-tray .wt-item-identity:has(.wt-times) {
  flex-wrap: wrap;
  row-gap: 2px;
}
.wt-tray .wt-item-identity > .wt-times {
  flex-basis: 100%;
  max-width: 100%;
}
.wt-task {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 8px 12px;
  min-width: 0;
}
.wt-task-panel li.wt-task {
  border-top: 1px solid var(--wt-border);
}
.wt-task-history {
  align-items: flex-start;
  flex-direction: column;
  gap: 4px;
}
.wt-item-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 200px;
  min-width: 0;
}
.wt-branch-icon,
.wt-history-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  color: var(--wt-accent);
}
.wt-branch-icon[data-phase="killed"] {
  color: var(--wt-warn);
}
.wt-branch-icon[data-phase="failed"] {
  color: var(--wt-danger);
}
.wt-history-icon {
  color: var(--wt-muted);
}
.wt-item-identity {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.wt-title,
.wt-title-btn {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--wt-text);
}
.wt-title-btn {
  appearance: none;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  font-family: inherit;
  text-align: start;
  cursor: pointer;
  border-radius: 4px;
  transition: color 150ms var(--wt-ease);
}
.wt-title-btn:hover {
  color: var(--wt-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.wt-title-btn:focus-visible {
  outline: 1.5px solid var(--wt-accent);
  outline-offset: 2px;
}
.wt-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 0 1 auto;
  max-width: 100%;
}
.wt-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--wt-border);
  background: var(--wt-surface-raised);
  color: var(--wt-muted);
  font-size: 11.5px;
  line-height: 17px;
  white-space: nowrap;
}
.wt-chip-agent {
  flex: none;
  font-weight: 500;
}
.wt-chip-branch {
  min-width: 0;
  max-width: 220px;
  overflow: hidden;
  font-family: var(--wt-mono);
}
.wt-branch-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-branch-base {
  flex: none;
  opacity: 0.72;
  white-space: nowrap;
}
.wt-actions,
.wt-card-status {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.wt-actions {
  flex: 0 0 auto;
  flex-wrap: wrap;
  max-width: 100%;
  font-size: 12px;
}
.wt-actions button,
.wt-feedback button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  max-width: 100%;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--wt-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 150ms var(--wt-ease), border-color 150ms var(--wt-ease), color 150ms var(--wt-ease), opacity 150ms var(--wt-ease);
}
.wt-actions button svg {
  flex: none;
}
.wt-actions .wt-view {
  background: var(--wt-surface-raised);
  border-color: var(--wt-border-strong);
  color: var(--wt-text);
}
.wt-actions .wt-view:enabled:hover {
  background: var(--wt-hover);
}
.wt-actions .wt-merge {
  background: var(--wt-primary-bg);
  border-color: var(--wt-primary-bg);
  color: var(--wt-primary-fg);
  font-weight: 550;
}
.wt-actions .wt-merge:enabled:hover {
  background: var(--wt-primary-hover);
  border-color: var(--wt-primary-hover);
  filter: brightness(0.95);
}
.wt-actions .wt-discard {
  color: var(--wt-muted);
}
.wt-actions .wt-discard:enabled:hover {
  color: var(--wt-danger);
  background: color-mix(in srgb, var(--wt-danger) 11%, transparent);
  border-color: color-mix(in srgb, var(--wt-danger) 24%, transparent);
}
.wt-actions .wt-destructive {
  background: color-mix(in srgb, var(--wt-danger) 14%, transparent);
  border-color: color-mix(in srgb, var(--wt-danger) 42%, transparent);
  color: var(--wt-danger);
  font-weight: 550;
}
.wt-actions .wt-destructive:enabled:hover {
  background: color-mix(in srgb, var(--wt-danger) 20%, transparent);
  border-color: color-mix(in srgb, var(--wt-danger) 55%, transparent);
}
.wt-actions .wt-cancel {
  border-color: var(--wt-border);
  color: var(--wt-muted);
}
.wt-actions .wt-cancel:enabled:hover {
  background: var(--wt-hover);
  color: var(--wt-text);
}
.wt-actions button:focus-visible {
  outline: 1.5px solid var(--wt-accent);
  outline-offset: 1px;
}
.wt-actions button:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.wt-confirm-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
}
.wt-confirm-prompt {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
  color: var(--wt-danger);
}
.wt-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 17px;
  color: var(--wt-accent);
  background: color-mix(in srgb, var(--wt-accent) 11%, transparent);
  border: 1px solid color-mix(in srgb, var(--wt-accent) 24%, transparent);
  white-space: nowrap;
}
.wt-pill-blocked {
  font-weight: 500;
  cursor: help;
}
.wt-pill-blocked[data-tone="warn"] {
  color: var(--wt-warn);
  background: color-mix(in srgb, var(--wt-warn) 12%, transparent);
  border-color: color-mix(in srgb, var(--wt-warn) 30%, transparent);
}
.wt-pill-blocked[data-tone="muted"] {
  color: var(--wt-muted);
  background: var(--wt-surface-raised);
  border-color: var(--wt-border);
}
.wt-feedback-agent {
  flex: 1 0 100%;
}
.wt-feedback {
  box-sizing: border-box;
  flex: 1 0 100%;
  min-width: 0;
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--wt-border);
  background: var(--wt-surface-raised);
  color: var(--wt-muted);
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 1.45;
}
.wt-feedback[role="alert"] {
  background: color-mix(in srgb, var(--wt-danger) 11%, transparent);
  border-color: color-mix(in srgb, var(--wt-danger) 30%, transparent);
  color: var(--wt-danger);
}
.wt-card-status {
  flex-wrap: wrap;
  padding: 8px 12px;
  gap: 8px;
}
.wt-task .wt-history {
  flex: 1 0 100%;
}
.wt-sidebar-root .wt-task {
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  padding: 6px;
}
.wt-sidebar-root .wt-item-main {
  flex: 0 1 auto;
}
.wt-sidebar-root .wt-item-identity {
  flex-wrap: wrap;
}
.wt-sidebar-root .wt-chip-branch {
  max-width: 100%;
}
.wt-sidebar-root .wt-confirm-group {
  flex-wrap: wrap;
}
.wt-sidebar-root .wt-confirm-prompt {
  max-width: 100%;
}
@media (pointer: coarse), (max-width: 530px) {
  .wt-item-identity { flex-wrap: wrap; }
  .wt-confirm-group { flex-wrap: wrap; }
  .wt-actions button,
  .wt-task-panel > summary,
  .wt-title-btn {
    min-height: 44px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .wt-task-panel > summary,
  .wt-panel-chev,
  .wt-title-btn,
  .wt-actions button,
  .wt-feedback button {
    transition: none;
  }
}
${worktreeHistoryStyles}
`;

function GitBranchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.75" r="1.5" />
      <circle cx="4.5" cy="12.25" r="1.5" />
      <circle cx="11.5" cy="5.25" r="1.5" />
      <path d="M4.5 5.25v5.5M11.5 6.75c0 2.1-1.65 2.75-7 2.75" />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.75 8a5.25 5.25 0 1 0 1.3-3.45L2.75 5.8" />
      <path d="M2.75 3v2.8h2.8M8 5.25V8l2 1.25" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.75 10.25 8 6 12.25" />
    </svg>
  );
}

function DiffIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2.5h5.25L12.5 5.75V13.5H4z" />
      <path d="M9 2.5V6h3.5M6.25 8.25h3.5M8 6.5v3.5M6.25 11.5h3.5" />
    </svg>
  );
}

function MergeIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.75" r="1.5" />
      <circle cx="4.5" cy="12.25" r="1.5" />
      <circle cx="11.5" cy="8" r="1.5" />
      <path d="M4.5 5.25v5.5M4.5 5.25c0 2.1 1.65 2.75 5.5 2.75" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5h10M6 4.5V3.25h4V4.5M4.5 4.5l.65 8.25h5.7l.65-8.25" />
    </svg>
  );
}

export function WorktreeActions({ run, t, discard = false, disabled = false, onView }: {
  run: PendingRun; t: Translate; discard?: boolean; disabled?: boolean; onView?: () => void;
}) {
  const read = () => getActiveWorktreeAction(run.runId);
  const busy = React.useSyncExternalStore(subscribeWorktreeAction, read, read);
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const { prepare, pin: confirm, cancel, preparing, error: pinError } = useDiscardConfirmation(run);
  const [error, setError] = React.useState('');
  const pending = pendingFor(run);
  const blockReason = !pending ? manualMergeBlockReason(run) : undefined;
  const blockInfo = blockReason ? manualMergeBlockCopy(blockReason, run, t) : undefined;
  const interrupted = !!run.returnedFromRunId || run.phase === 'failed' || run.phase === 'killed';
  const locked = disabled || preparing || !!busy || pendingPublication(run.worktree) || !!run.queuedPrompts?.length;
  const discardPrompt = t('wtDiscardPrompt', { branch: run.worktree.branch });
  const remove = async () => {
    if (!confirm || locked || !tryAcquireWorktreeAction(run.runId, 'discard')) return;
    try {
      const res = await discardLocalAgentWorktree(run.runId, confirm);
      cancel();
      if (!res.ok) setError(res.error);
      else {
        void observeLocalAgentRunsList().refresh();
      }
    } finally { releaseWorktreeAction(run.runId); }
  };
  return <>
    <div className="wt-actions" aria-busy={!!busy}>
      {confirm ? <div className="wt-confirm-group">
        <span className="wt-confirm-prompt" title={discardPrompt}>{discardPrompt}</span>
        <button type="button" className="wt-destructive" disabled={locked} onClick={() => void remove()}>
          <span>{t('localAgentsWorktreeConfirmDiscard')}</span>
        </button>
        <button type="button" className="wt-cancel" onClick={() => cancel()}>
          <span>{t('localAgentsWorktreeCancel')}</span>
        </button>
      </div> : <>
        <button type="button" className="wt-view"
          disabled={!onView && !canOpenLocalAgentRunInSidebar()} onClick={onView ?? (() => openLocalAgentRunInSidebar(run.runId, 'diff'))}>
          <DiffIcon /><span>{t('wtViewDiff')}</span>
        </button>
        <ManualMergeButton run={run} t={t} className="wt-merge" disabled={locked} icon={<MergeIcon />}/>
        {interrupted && !pending && <RecoveryActions run={run} t={t} disabled={locked}/>}
        {blockInfo && !interrupted && (
          <span
            className="wt-pill wt-pill-blocked"
            data-merge-blocked={blockReason}
            data-tone={blockInfo.tone}
            title={blockInfo.title}
          >
            {blockInfo.label}
          </span>
        )}
        {discard && !interrupted && <button type="button" className="wt-discard" disabled={locked || !!pending}
          onClick={() => void prepare()}>
          <TrashIcon /><span>{t(busy === 'discard' ? 'octopusDeleting' : 'wtDiscard')}</span>
        </button>}
      </>}
    </div>
    <WorktreeHistory worktree={run.worktree} t={t}/>
    {(error || pinError) && <div className="wt-feedback" role="alert">{t('wtDiscardBlocked')}</div>}
  </>;
}

function PendingWorktreeRow({ run, t, disabled, onView, dock }: {
  run: PendingRun; t: Translate; disabled: boolean; onView?: (() => void) | undefined; dock: boolean;
}) {
  const titleText = run.description.trim() || run.runId;
  const canView = !!onView || canOpenLocalAgentRunInSidebar();
  const openDiff = onView ?? (() => openLocalAgentRunInSidebar(run.runId, 'diff'));
  const branch = run.worktree.branch || run.runId;
  const baseBranch = run.worktree.baseBranch && run.worktree.baseBranch !== branch ? run.worktree.baseBranch : '';
  const branchTitle = baseBranch ? `${branch} → ${baseBranch}` : branch;
  return <>
    <div className="wt-item-main">
      <span className="wt-branch-icon" data-phase={run.phase} aria-hidden="true"><GitBranchIcon /></span>
      <div className="wt-item-identity">
        {canView ? (
          <button type="button" className="wt-title-btn" title={titleText} onClick={openDiff}>{titleText}</button>
        ) : (
          <strong className="wt-title" title={titleText}>{titleText}</strong>
        )}
        {(!!run.returnedFromRunId || run.phase === 'failed' || run.phase === 'killed') && <span className="wt-meta">
          {t(run.phase === 'failed' ? 'dlFailed' : 'dlPaused')} · {run.evidence?.changedFiles?.length && !run.evidence.changedFilesTruncated
            ? t('dlSaved', { count: run.evidence.changedFiles.length }) : t('dlKept')}
        </span>}
        {(run.agent || run.agentLabel || branch) && (
          <span className="wt-meta">
            {(run.agent || run.agentLabel) && <span className="wt-chip wt-chip-agent">
              <AgentIcon id={run.agent}/>{agentName(run.agent, run.agentLabel)}
            </span>}
            {branch && (
              <span className="wt-chip wt-chip-branch" title={branchTitle}>
                <span className="wt-branch-name">{branch}</span>
                {baseBranch && <span className="wt-branch-base">→ {baseBranch}</span>}
              </span>
            )}
          </span>
        )}
        {dock && <DockTaskTimes run={run} t={t}/>}
      </div>
    </div>
    <WorktreeActions run={run} t={t} discard disabled={disabled} {...(onView && { onView })}/>
  </>;
}

export function SessionWorktrees({ sessionId, t, sidebar, onView, historyOnly = false }: {
  historyOnly?: boolean;
  sessionId: string; t: Translate; sidebar?: boolean; onView?: ((runId: string) => void) | undefined;
}) {
  const { runs, error } = useLocalAgentRuns(sessionId);
  const scoped = runs.filter(r => r.sessionId === sessionId && !r.sessionArchived);
  const pending = scoped.filter(r => !r.deliveryGroup && (!r.verification || r.worktree?.reconcileState !== 'empty')).filter(hasPendingWorktree);
  const groupable = pending.filter(r => !r.verification && !pendingFor(r) && !pendingPublication(r.worktree) && !!r.turns);
  const grouped = scoped.filter(deliveryOpen);
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const deliveries = deliveryBatches(scoped).filter(batch => !batch.members.some(pendingFor));
  const delivered = new Set(deliveries.flatMap(b => b.members.map(r => r.runId)));
  const history = scoped.filter(r => !delivered.has(r.runId) && !deliveryOpen(r) && r.worktree && !pending.includes(r as PendingRun) &&
    (r.worktree.agentMerge || r.worktree.status === 'merged'));
  // A publication or a manual merge awaiting confirmation can still need
  // attention in the history rows, even after the worktree says "merged".
  const unresolved = history.filter(r => pendingFor(r) || (r.worktree && pendingPublication(r.worktree)));
  if (historyOnly && !history.length && !deliveries.length) return null;
  if (!grouped.length && !pending.length && !unresolved.length &&
      !(sidebar && (history.length || deliveries.length))) return null;
  const pendingCount = pending.length + unresolved.length + grouped.filter(run => {
    const status = deliveryStatus(run);
    return status === 'review' || status === 'blocked' || status === 'interrupted' || pendingFor(run);
  }).length;
  const singleDockRow = !sidebar && pending.length === 1;
  const content = <>
    {!historyOnly && <>
    {grouped.length > 0 && <DeliveryCards runs={scoped} t={t} dock={!sidebar} disabled={!!error} onView={onView}/>}
    {groupable.length > 1 && <GroupPicker key={JSON.stringify(groupable.map(r => [r.runId, r.turns]))}
      runs={groupable} t={t} disabled={!!error}/>}
    {singleDockRow ? (
      <div
        className="wt-task wt-task-single"
        key={pending[0]!.runId + '/' + pending[0]!.turns}
        data-run-id={pending[0]!.runId}
      >
        <PendingWorktreeRow
          dock
          run={pending[0]!}
          t={t}
          disabled={!!error}
          onView={onView ? () => onView(pending[0]!.runId) : undefined}
        />
      </div>
    ) : pending.length > 0 ? (
      <details className="wt-task-panel" open={sidebar || undefined}>
        <summary>
          <span className="wt-panel-lead">
            <span className="wt-branch-icon" aria-hidden="true"><GitBranchIcon /></span>
            <span className="wt-panel-title">{t('wtWorktrees')}</span>
            <span className="wt-count-pill">{pending.length}</span>
          </span>
          <span className="wt-panel-chev" aria-hidden="true"><ChevronIcon /></span>
        </summary>
        <ul>{pending.map(run => <li className="wt-task" key={run.runId + '/' + run.turns} data-run-id={run.runId}>
          <PendingWorktreeRow
            dock={!sidebar}
            run={run}
            t={t}
            disabled={!!error}
            onView={onView ? () => onView(run.runId) : undefined}
          />
        </li>)}</ul>
      </details>
    ) : null}
    </>}
    {deliveries.map(batch => <DeliveryHistory key={batch.batchId} batch={batch} t={t} sidebar={!!sidebar}/>)}
    {history.length > 0 && <details className="wt-task-panel wt-history-panel">
      <summary>
        <span className="wt-panel-lead">
          <span className="wt-history-icon" aria-hidden="true"><HistoryIcon /></span>
          <span className="wt-panel-title">{t('mmHistory')}</span>
          <span className="wt-count-pill">{history.length}</span>
        </span>
        <span className="wt-panel-chev" aria-hidden="true"><ChevronIcon /></span>
      </summary>
      <ul>{history.map(r => <li key={r.runId} className="wt-task wt-task-history">
        <strong className="wt-title" title={r.description || r.runId}>{r.description || r.runId}</strong>
        {!sidebar && <DockTaskTimes run={r} t={t} history/>}
        <WorktreeHistory worktree={r.worktree} t={t}/>
      </li>)}</ul>
    </details>}
  </>;
  return <div className={sidebar ? 'wt-sidebar-root' : 'wt-dock-shell'}>
    <style>{worktreeActionStyles}</style>
    {sidebar ? content : <details className="wt-task-panel wt-dock-panel">
      <summary>
        <span className="wt-panel-title">{t('wtDockTitle')}</span>
        {pendingCount > 0 && <span className="wt-dock-status">{t('wtDockPending', { count: pendingCount })}</span>}
        <span className="wt-panel-chev" aria-hidden="true"><ChevronIcon /></span>
      </summary>
      <div className="wt-tray">{content}</div>
    </details>}
  </div>;
}

export function LocalAgentWorktreeDock({ sessionId, t }: { sessionId: string; t: Translate }) {
  return sessionId?.trim() ? <SessionWorktrees key={sessionId} sessionId={sessionId.trim()} t={t}/> : null;
}
