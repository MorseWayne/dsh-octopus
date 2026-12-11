import * as React from 'react';
import {
  isLocalAgentRunLive,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
} from '../core/local-agent-runs.ts';
import {
  canOpenLocalAgentRunInSidebar,
  observeLocalAgentRunsList,
  openLocalAgentRunInSidebar,
  requestSessionSmartMerge,
  requestSmartMergeDecision,
} from './local-agent-runs-client.ts';
import type { Translate } from './settings-copy.ts';
import {
  agentMergeReason,
  buildSessionSmartMergeWorkflow,
  clearSessionSmartMergeState,
  dismissSmartMergeBatch,
  endSmartMergeDecision,
  getActiveWorktreeAction,
  getSessionSmartMergeState,
  getSessionSmartMergeUiState,
  invalidateSmartMergeDecisionToken,
  isSessionSmartMergeBusy,
  latestSmartMerge,
  markSmartMergeDecisionUnsupported,
  readWorktreeAgentMerge,
  recordSmartMergeDecisionResult,
  sanitizeSmartMergeErrorText,
  setSessionSmartMergeState,
  setSmartMergeBatchExpanded,
  setSmartMergeDecisionNotice,
  smartMergeBatchSignature,
  smartMergeReceiptFingerprint,
  subscribeSessionSmartMerge,
  subscribeWorktreeAction,
  toggleSmartMergeRowPaths,
  tryBeginSessionSmartMerge,
  tryBeginSmartMergeDecision,
  type SessionSmartMergeSummary,
  type SmartMergeDecisionAction,
  type SmartMergeWorkflowRow,
  type SmartMergeWorkflowView,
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
  margin-block: 2px 6px;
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
.wt-actions button.dtr-la-smart-merge-btn:focus-visible,
.smw-card button:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: 1px;
}
.dtr-la-smart-merge-btn:disabled,
.wt-dock button.dtr-la-smart-merge-btn:disabled,
.wt-actions button.dtr-la-smart-merge-btn:disabled,
.smw-card button:disabled {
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

.smw-card {
  position: relative;
  isolation: isolate;
  container-type: inline-size;
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, .22));
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, Canvas));
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 12px;
  line-height: 18px;
  overflow: hidden;
}
.smw-card[data-variant="dock"] {
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 6px));
  margin: 6px auto 0;
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));
  box-shadow: var(--dsw-elevation-panel, 0 2px 8px rgba(0, 0, 0, .14));
}
.smw-card[data-variant="dock"]:first-child {
  margin-top: 0;
}
.smw-card[data-variant="sidebar"] {
  flex: 1 0 100%;
  width: 100%;
  border-radius: var(--dsw-radius-sm, 8px);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, Canvas) 92%, var(--dsw-alias-label-primary, CanvasText) 2%);
}
.smw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  min-width: 0;
  padding: 7px 10px 4px 11px;
}
.smw-card[data-variant="sidebar"] .smw-head {
  padding: 6px 8px 4px 9px;
}
.smw-head-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  min-width: 0;
  flex: 1 1 auto;
}
.smw-heading {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--dsw-alias-label-primary, CanvasText);
  white-space: nowrap;
}
.smw-branch-chip,
.smw-code {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, GrayText) 11%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
}
.smw-branch-chip {
  max-width: 16em;
}
.smw-counter {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  white-space: nowrap;
}
.smw-head-controls {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  margin-left: auto;
}
.smw-icon-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-height: 24px;
  padding: 1px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
}
.smw-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .1));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.smw-chevron {
  flex: none;
  transition: transform 140ms ease-out;
}
button[aria-expanded="true"] > .smw-chevron {
  transform: rotate(180deg);
}
.smw-dot,
.smw-row-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-label-tertiary, #888);
}
.smw-dot[data-tone="info"],
.smw-row-dot[data-tone="info"] {
  background: var(--dsw-alias-brand-primary, #4b8fe2);
}
.smw-dot[data-tone="success"],
.smw-row-dot[data-tone="success"] {
  background: var(--dsw-alias-state-success-primary, #3fb950);
}
.smw-dot[data-tone="warning"],
.smw-row-dot[data-tone="warning"] {
  background: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-dot[data-tone="error"],
.smw-row-dot[data-tone="error"] {
  background: var(--dsw-alias-state-error-primary, #e5534b);
}
.smw-dot[data-active="true"],
.smw-row-dot[data-active="true"] {
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 24%, transparent);
  animation: smw-pulse 1.6s ease-in-out infinite;
}
@keyframes smw-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.38; }
}
.smw-summary-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  min-width: 0;
  padding: 0 10px 7px 11px;
}
.smw-card[data-variant="sidebar"] .smw-summary-bar {
  padding: 0 8px 6px 9px;
}
.smw-chip {
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  padding: 1px 5px;
  border-radius: 4px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, currentColor 7%, transparent);
  white-space: nowrap;
}
.smw-chip[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.smw-chip[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-legacy-details {
  min-width: 0;
  max-width: 100%;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}
.smw-legacy-details summary {
  cursor: pointer;
}
.smw-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: min(38vh, 300px);
  overflow-y: auto;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .18));
}
.smw-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 7px 11px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .14));
}
.smw-card[data-variant="sidebar"] .smw-row {
  padding: 6px 9px;
}
.smw-row:first-child {
  border-top: 0;
}
.smw-row-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.smw-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.smw-badges {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  flex: none;
  max-width: 100%;
}
.smw-badge {
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, currentColor 9%, transparent);
}
.smw-badge[data-tone="info"] {
  color: var(--dsw-alias-brand-primary, #4b8fe2);
}
.smw-badge[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.smw-badge[data-outcome="already_integrated"] {
  background: transparent;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 42%, transparent);
}
.smw-badge[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-badge[data-outcome="acknowledged"] {
  background: transparent;
  border: 0.5px dashed color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 54%, transparent);
}
.smw-badge[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.smw-meta,
.smw-reason {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  padding-left: 13px;
  min-width: 0;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}
.smw-paths {
  padding-left: 13px;
  min-width: 0;
}
.smw-paths-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 22px;
  padding: 1px 4px;
  margin-left: -4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}
.smw-paths-toggle:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .08));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.smw-paths-list {
  list-style: none;
  margin: 4px 0 0;
  padding: 5px 7px;
  max-height: 136px;
  overflow-y: auto;
  border-radius: 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .2));
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, GrayText) 5%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.smw-paths-list code {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 15px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.smw-decision {
  margin: 2px 0 0 13px;
  padding: 7px 8px;
  border-radius: 6px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 6%, transparent);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.smw-decision-note {
  margin: 0;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}
.smw-decision-actions,
.smw-row-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.smw-row-links {
  padding-left: 13px;
}
.smw-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 26px;
  max-width: 100%;
  padding: 2px 9px;
  border-radius: 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .3));
  background: transparent;
  color: var(--dsw-alias-label-primary, CanvasText);
  font: inherit;
  font-size: 11.5px;
  line-height: 17px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.smw-action-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .12));
}
.smw-action-btn[data-emphasis="primary"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 48%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 13%, transparent);
  color: var(--dsw-alias-brand-primary, LinkText);
}
.smw-action-btn[data-emphasis="primary"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 22%, transparent);
}
.smw-action-btn[data-emphasis="caution"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 46%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 11%, transparent);
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-action-btn[data-emphasis="caution"]:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 20%, transparent);
}
.smw-action-btn[data-emphasis="quiet"] {
  border-color: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.smw-row-notice {
  margin-left: 13px;
  padding: 4px 7px;
  border-radius: 5px;
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
  background: color-mix(in srgb, currentColor 7%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
}
.smw-row-notice[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-row-notice[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
@container (max-width: 380px) {
  .smw-row-head {
    flex-wrap: wrap;
    row-gap: 3px;
  }
  .smw-title {
    flex-basis: calc(100% - 14px);
  }
  .smw-badges {
    padding-left: 13px;
  }
  .smw-decision {
    margin-left: 0;
  }
  .smw-meta,
  .smw-reason,
  .smw-paths,
  .smw-row-links,
  .smw-row-notice {
    padding-left: 0;
    margin-left: 0;
  }
  .smw-action-btn {
    white-space: normal;
    text-align: center;
  }
}
@media (pointer: coarse) {
  .smw-icon-btn,
  .smw-paths-toggle {
    min-height: 36px;
    padding: 4px 9px;
  }
  .smw-action-btn {
    min-height: 36px;
    padding: 6px 11px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .smw-dot[data-active="true"],
  .smw-row-dot[data-active="true"] {
    animation: none;
  }
  .smw-chevron {
    transition: none;
  }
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
  showWorkflow: boolean;
  summary?: SessionSmartMergeSummary;
  workflow?: SmartMergeWorkflowView;
  trigger: () => Promise<void>;
  submitDecision: (row: SmartMergeWorkflowRow, action: SmartMergeDecisionAction) => Promise<void>;
  toggleExpanded: () => void;
  dismiss: () => void;
  togglePaths: (row: SmartMergeWorkflowRow) => void;
  inspectRun: (runId: string) => void;
  isRowManualBusy: (runId: string) => boolean;
}

function domIdPart(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48);
  return cleaned || 'x';
}

export function useSessionSmartMergeController(
  sessionId: string | undefined,
  rawRuns: readonly LocalAgentRunSnapshot[],
  t: Translate,
  options?: { onInspectRun?: (runId: string) => void },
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
  const uiState = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => getSessionSmartMergeUiState(scopedSessionId),
    () => getSessionSmartMergeUiState(scopedSessionId),
  );

  const pendingRuns = React.useMemo(() => runs.filter(hasPendingWorktree), [runs]);
  const pendingCount = pendingRuns.length;
  const manualBusyKey = () => pendingRuns.map(r => `${r.runId}:${getActiveWorktreeAction(r.runId) ?? ''}`).join(',');
  React.useSyncExternalStore(subscribeWorktreeAction, manualBusyKey, manualBusyKey);
  const manualBusy = pendingRuns.some(r => getActiveWorktreeAction(r.runId) !== undefined);

  const canInspectRun = Boolean(options?.onInspectRun) || canOpenLocalAgentRunInSidebar();
  const workflow = React.useMemo(
    () => buildSessionSmartMergeWorkflow({
      sessionId: scopedSessionId,
      runs,
      localState: smartMerge,
      uiState,
      t,
      canInspectRun,
    }),
    [scopedSessionId, runs, smartMerge, uiState, t, canInspectRun],
  );

  const submitting = smartMerge?.phase === 'submitting';
  const serverProcessing = pendingRuns.some(r => readWorktreeAgentMerge(r.worktree)?.status === 'processing');
  const decisionInFlight = uiState ? Object.keys(uiState.activeDecisions).length > 0 : false;
  const busy = submitting || serverProcessing || decisionInFlight || Boolean(workflow?.hasActiveItems);
  const showButton = Boolean(scopedSessionId && (pendingCount > 0 || submitting));
  const showWorkflow = Boolean(workflow && !workflow.dismissed);
  const summary = showWorkflow && workflow && !submitting && workflow.summary.kind !== 'processing'
    ? workflow.summary
    : undefined;

  const trigger = React.useCallback(async () => {
    if (!scopedSessionId || busy || !pendingCount || isSessionSmartMergeBusy(scopedSessionId)) return;
    if (pendingRuns.some(r => getActiveWorktreeAction(r.runId))) return;
    const previousStreamed = latestSmartMerge(runs, scopedSessionId);
    const previousBatchId = previousStreamed?.batchId ?? smartMerge?.batchId;
    const previousBatchSignature = previousStreamed ? smartMergeBatchSignature(previousStreamed) : undefined;
    const seedItems = pendingRuns.map(run => ({
      runId: run.runId,
      turn: run.turns ?? 1,
      title: run.description.trim() || run.runId,
    }));
    if (!tryBeginSessionSmartMerge(scopedSessionId, {
      ...(previousBatchId ? { previousBatchId } : {}),
      ...(previousBatchSignature ? { previousBatchSignature } : {}),
      seedItems,
    })) {
      return;
    }
    const targetSessionId = scopedSessionId;
    try {
      const res = await requestSessionSmartMerge(targetSessionId);
      // Both entry points stay locked until the current session's snapshot
      // has caught up (or its bounded refresh fails).
      await observeLocalAgentRunsList(targetSessionId).refresh();
      if (res.ok) {
        const resBatchId = res.batchId ?? res.items.find(item => item.batchId)?.batchId;
        const latestRuns = observeLocalAgentRunsList(targetSessionId).getSnapshot().runs;
        const sawLiveReceipt = Boolean(
          resBatchId && latestRuns.some(r => r.sessionId === targetSessionId && readWorktreeAgentMerge(r.worktree)?.batchId === resBatchId),
        );
        setSessionSmartMergeState(targetSessionId, {
          phase: 'result',
          items: res.items,
          ...(resBatchId ? { batchId: resBatchId } : {}),
          ...(previousBatchId ? { previousBatchId } : {}),
          ...(previousBatchSignature ? { previousBatchSignature } : {}),
          ...(sawLiveReceipt ? { sawLiveReceipt: true } : {}),
          openedByTrigger: true,
          seedItems,
        });
      } else if (res.alreadyProcessing) {
        // The stream reports live work. Don't latch a stale busy message if
        // the run settles between this response and the next snapshot.
        if (!res.duplicate) clearSessionSmartMergeState(targetSessionId);
      } else {
        setSessionSmartMergeState(targetSessionId, {
          phase: 'error',
          error: sanitizeSmartMergeErrorText(res.error),
          ...(previousBatchId ? { previousBatchId } : {}),
          ...(previousBatchSignature ? { previousBatchSignature } : {}),
        });
      }
    } catch (err) {
      setSessionSmartMergeState(targetSessionId, {
        phase: 'error',
        error: sanitizeSmartMergeErrorText(err instanceof Error ? err.message : 'smart_merge_failed'),
        ...(previousBatchId ? { previousBatchId } : {}),
        ...(previousBatchSignature ? { previousBatchSignature } : {}),
      });
    } finally {
      void observeLocalAgentRunsList().refresh();
    }
  }, [busy, pendingCount, pendingRuns, runs, scopedSessionId, smartMerge?.batchId]);

  const submitDecision = React.useCallback(async (row: SmartMergeWorkflowRow, action: SmartMergeDecisionAction) => {
    const targetSessionId = scopedSessionId;
    const batchId = row.batchId;
    const token = row.decisionToken;
    if (!targetSessionId || !batchId || !token || !row.decisionKind || !row.allowedActions.includes(action)) return;
    if (getActiveWorktreeAction(row.runId)) return;
    const listObserver = observeLocalAgentRunsList(targetSessionId);
    const beforeRun = listObserver.getSnapshot().runs.find(r => r.runId === row.runId && r.sessionId === targetSessionId);
    const beforeFingerprint = beforeRun
      ? smartMergeReceiptFingerprint(readWorktreeAgentMerge(beforeRun.worktree), beforeRun.worktree)
      : row.sourceFingerprint;

    if (!tryBeginSmartMergeDecision(targetSessionId, row.runId, action, token)) return;
    let releaseLock = true;
    try {
      const res = await requestSmartMergeDecision({
        sessionId: targetSessionId,
        runId: row.runId,
        turn: row.turn,
        batchId,
        decisionToken: token,
        action,
      });
      if (!res.ok && res.duplicate) {
        releaseLock = false;
        return;
      }
      await listObserver.refresh();
      const afterRun = listObserver.getSnapshot().runs.find(r => r.runId === row.runId && r.sessionId === targetSessionId);
      const afterFingerprint = afterRun
        ? smartMergeReceiptFingerprint(readWorktreeAgentMerge(afterRun.worktree), afterRun.worktree)
        : beforeFingerprint;

      if (res.ok) {
        recordSmartMergeDecisionResult(targetSessionId, {
          item: { ...res.item, batchId: res.item.batchId ?? batchId },
          replacedToken: token,
          beforeFingerprint,
        });
      } else if (res.alreadyProcessing) {
        invalidateSmartMergeDecisionToken(targetSessionId, row.runId, token);
      } else if (res.stale) {
        invalidateSmartMergeDecisionToken(targetSessionId, row.runId, token);
        setSmartMergeDecisionNotice(targetSessionId, row.runId, {
          tone: 'warning',
          kind: 'stale',
          text: t('wtSmartMergeDecisionStale'),
          sourceFingerprint: afterFingerprint,
        });
      } else if (res.unsupported) {
        const endpointUnsupported = res.status === 404 || res.status === 405 || res.status === 501;
        markSmartMergeDecisionUnsupported(targetSessionId, row.runId, token, endpointUnsupported ? '*' : action);
        setSmartMergeDecisionNotice(targetSessionId, row.runId, {
          tone: 'warning',
          kind: 'unsupported',
          text: t('wtSmartMergeDecisionUnsupported'),
          sourceFingerprint: afterFingerprint,
        });
      } else {
        const safeErr = sanitizeSmartMergeErrorText(res.error, token);
        const reason = sanitizeSmartMergeErrorText(agentMergeReason(safeErr, t), token);
        setSmartMergeDecisionNotice(targetSessionId, row.runId, {
          tone: 'error',
          kind: 'error',
          text: t('wtSmartMergeDecisionFailed', { reason }),
          sourceFingerprint: afterFingerprint,
        });
      }
    } catch (err) {
      const safeErr = sanitizeSmartMergeErrorText(err instanceof Error ? err.message : 'smart_merge_failed', token);
      const reason = sanitizeSmartMergeErrorText(agentMergeReason(safeErr, t), token);
      setSmartMergeDecisionNotice(targetSessionId, row.runId, {
        tone: 'error',
        kind: 'error',
        text: t('wtSmartMergeDecisionFailed', { reason }),
        sourceFingerprint: beforeFingerprint,
      });
    } finally {
      if (releaseLock) endSmartMergeDecision(targetSessionId, row.runId);
      void observeLocalAgentRunsList().refresh();
    }
  }, [scopedSessionId, t]);

  const toggleExpanded = React.useCallback(() => {
    if (!scopedSessionId || !workflow?.canToggleDetails) return;
    setSmartMergeBatchExpanded(scopedSessionId, workflow.batchKey, !workflow.detailsExpanded);
  }, [scopedSessionId, workflow]);

  const dismiss = React.useCallback(() => {
    if (!scopedSessionId || !workflow?.canDismiss) return;
    dismissSmartMergeBatch(scopedSessionId, workflow.batchKey);
  }, [scopedSessionId, workflow]);

  const togglePaths = React.useCallback((row: SmartMergeWorkflowRow) => {
    if (!scopedSessionId || !workflow) return;
    toggleSmartMergeRowPaths(scopedSessionId, `${workflow.batchKey}:${row.runId}:${row.turn}`);
  }, [scopedSessionId, workflow]);

  const inspectRun = React.useCallback((runId: string) => {
    if (!runId) return;
    if (options?.onInspectRun) {
      options.onInspectRun(runId);
      return;
    }
    openLocalAgentRunInSidebar(runId, 'diff');
  }, [options?.onInspectRun]);

  const isRowManualBusy = React.useCallback((runId: string) => getActiveWorktreeAction(runId) !== undefined, []);

  return {
    ...(scopedSessionId ? { scopedSessionId } : {}),
    pendingCount,
    submitting,
    serverProcessing,
    busy,
    manualBusy,
    showButton,
    showWorkflow,
    ...(summary ? { summary } : {}),
    ...(workflow ? { workflow } : {}),
    trigger,
    submitDecision,
    toggleExpanded,
    dismiss,
    togglePaths,
    inspectRun,
    isRowManualBusy,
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

function ChevronIcon({ size = 11 }: { size?: number }) {
  return (
    <svg className="smw-chevron" width={size} height={size} viewBox="0 0 12 12" aria-hidden>
      <path d="m3 4.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DismissIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden>
      <path d="m3 3 6 6M9 3 3 9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function SessionSmartMergeWorkflow({
  controller,
  t,
  variant = 'dock',
}: {
  controller: SessionSmartMergeController;
  t: Translate;
  variant?: 'dock' | 'sidebar';
}) {
  const workflow = controller.workflow;
  if (!controller.showWorkflow || !workflow) return null;

  const summary = workflow.summary;
  const listId = `smw-list-${variant}-${domIdPart(workflow.batchKey)}`;
  const showSplitMergedChips = workflow.newlyMergedCount > 0 && workflow.alreadyIntegratedCount > 0;
  const showActiveBreakdown = workflow.phase === 'processing' && workflow.totalCount > 0;
  const verifiedCommits = workflow.rows.filter(r => r.outcome === 'newly_merged' && r.verified && r.commit);

  return (
    <section
      className="smw-card"
      data-smart-merge-workflow=""
      data-variant={variant}
      data-phase={workflow.phase}
      aria-label={t('wtSmartMergeCardLabel')}
    >
      <div className="smw-head">
        <div className="smw-head-main">
          <span
            className="smw-dot"
            data-tone={summary.tone}
            data-active={workflow.hasActiveItems ? 'true' : 'false'}
            aria-hidden
          />
          <span className="smw-heading">{t('wtSmartMergeHeading')}</span>
          {workflow.targetBranch && (
            <code className="smw-branch-chip" title={workflow.targetBranch}>
              {t('wtSmartMergeTarget', { branch: workflow.targetBranch })}
            </code>
          )}
          {workflow.totalCount > 0 && (
            <span className="smw-counter" data-settled={workflow.settledCount} data-total={workflow.totalCount}>
              {t('wtSmartMergeSettledCount', { settled: workflow.settledCount, total: workflow.totalCount })}
            </span>
          )}
        </div>
        {(workflow.canToggleDetails || workflow.canDismiss) && (
          <div className="smw-head-controls">
            {workflow.canToggleDetails && (
              <button
                type="button"
                className="smw-icon-btn"
                data-smart-merge-toggle="details"
                aria-expanded={workflow.detailsExpanded}
                aria-controls={listId}
                onClick={event => {
                  event?.stopPropagation?.();
                  controller.toggleExpanded();
                }}
              >
                {workflow.detailsExpanded
                  ? t('wtSmartMergeCollapseDetails')
                  : t('wtSmartMergeExpandDetails', { count: workflow.totalCount })}
                <ChevronIcon />
              </button>
            )}
            {workflow.canDismiss && (
              <button
                type="button"
                className="smw-icon-btn"
                data-smart-merge-dismiss=""
                aria-label={t('wtSmartMergeDismiss')}
                title={t('wtSmartMergeDismiss')}
                onClick={event => {
                  event?.stopPropagation?.();
                  controller.dismiss();
                }}
              >
                <DismissIcon />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="smw-summary-bar">
        <div
          className="dtr-la-smart-status"
          data-smart-merge-state={summary.kind}
          data-tone={summary.tone}
          role={summary.tone === 'error' ? 'alert' : 'status'}
          aria-live={summary.tone === 'error' ? 'assertive' : 'polite'}
          aria-atomic="true"
        >
          <span>{summary.text}</span>
          {!workflow.hasActiveItems && workflow.targetBranch && workflow.newlyMergedCount > 0 && <> · <code>{workflow.targetBranch}</code>
            {verifiedCommits.length === 1 && <> · <code>{verifiedCommits[0]?.commit?.slice(0, 8)}</code></>}
          </>}
        </div>
        {showSplitMergedChips && (
          <>
            <span className="smw-chip" data-tone="success">
              {t('wtSmartMergeSummaryNewlyMerged', { count: workflow.newlyMergedCount })}
            </span>
            <span className="smw-chip" data-tone="success">
              {t('wtSmartMergeSummaryAlreadyIntegrated', { count: workflow.alreadyIntegratedCount })}
            </span>
          </>
        )}
        {!showSplitMergedChips && showActiveBreakdown && workflow.newlyMergedCount > 0 && (
          <span className="smw-chip" data-tone="success">
            {t('wtSmartMergeSummaryNewlyMerged', { count: workflow.newlyMergedCount })}
          </span>
        )}
        {!showSplitMergedChips && showActiveBreakdown && workflow.alreadyIntegratedCount > 0 && (
          <span className="smw-chip" data-tone="success">
            {t('wtSmartMergeSummaryAlreadyIntegrated', { count: workflow.alreadyIntegratedCount })}
          </span>
        )}
        {workflow.awaitingDecisionCount > 0 && (
          <span className="smw-chip" data-tone="warning">
            {t('wtSmartMergeAwaitingCount', { count: workflow.awaitingDecisionCount })}
          </span>
        )}
        {showActiveBreakdown && workflow.acknowledgedCount > 0 && (
          <span className="smw-chip" data-tone="warning">
            {t('wtSmartMergeSummaryAck', { count: workflow.acknowledgedCount })}
          </span>
        )}
        {showActiveBreakdown && workflow.skippedCount > 0 && (
          <span className="smw-chip">
            {t('wtSmartMergeSummarySkipped', { count: workflow.skippedCount })}
          </span>
        )}
        {!workflow.hasStructuredItems && summary.detail && workflow.phase !== 'error' && (
          <details className="smw-legacy-details">
            <summary>{t('wtSmartMergeDetails')}</summary>
            {summary.detail}
          </details>
        )}
      </div>

      {workflow.detailsExpanded && workflow.rows.length > 0 && (
        <ul id={listId} className="smw-list">
          {workflow.rows.map(row => {
            const rowBusy = row.submittingAction !== undefined || controller.isRowManualBusy(row.runId);
            const pathsId = `smw-paths-${variant}-${domIdPart(row.runId)}-${row.turn}`;
            const showRowTargetBranch = Boolean(row.targetBranch && row.targetBranch !== workflow.targetBranch);
            const statusMeta = row.outcome === 'acknowledged'
              ? t('wtSmartMergeAckMeta')
              : row.outcome === 'skipped' && !row.reasonText
                ? t('wtSmartMergeSkippedMeta')
                : row.verified && row.cleaned === true
                  ? t('wtSmartMergeCleanedMeta')
                  : row.verified && row.keptWorktree
                    ? t('wtSmartMergeKeptMeta')
                    : undefined;
            const hasMeta = showRowTargetBranch || Boolean(row.commit) || Boolean(statusMeta) || row.extraChanges;
            const hasDecision = row.decisionKind !== undefined && row.allowedActions.length > 0;
            const showFallbackInspect = !hasDecision
              && !row.active
              && row.canInspect
              && (row.outcome === 'conflict' || row.outcome === 'diverged' || row.outcome === 'blocked');

            return (
              <li
                key={row.runId}
                className="smw-row"
                data-run-id={row.runId}
                data-tone={row.tone}
                data-stage={row.stage ?? (row.queued ? 'queued' : row.active ? 'processing' : 'complete')}
                data-outcome={row.outcome}
                data-verified={row.verified ? 'true' : 'false'}
                data-target-branch={row.targetBranch}
              >
                <div className="smw-row-head">
                  <span
                    className="smw-row-dot"
                    data-tone={row.tone}
                    data-active={row.active ? 'true' : 'false'}
                    aria-hidden
                  />
                  <span className="smw-title" title={row.title}>{row.title}</span>
                  {(row.stageLabel || row.outcomeLabel) && (
                    <span className="smw-badges">
                      {row.outcomeLabel && (
                        <span className="smw-badge" data-outcome={row.outcome} data-tone={row.tone}>
                          {row.outcomeLabel}
                        </span>
                      )}
                      {row.stageLabel && (
                        <span className="smw-badge" data-stage-badge="" data-tone={row.active ? 'info' : 'warning'}>
                          {row.stageLabel}
                        </span>
                      )}
                    </span>
                  )}
                </div>

                {hasMeta && (
                  <div className="smw-meta">
                    {showRowTargetBranch && row.targetBranch && (
                      <code className="smw-code" title={row.targetBranch}>→ {row.targetBranch}</code>
                    )}
                    {row.commit && (
                      <code className="smw-code" title={row.commit}>{row.commit.slice(0, 12)}</code>
                    )}
                    {statusMeta && <span>{statusMeta}</span>}
                    {row.extraChanges && <span>{t('wtAgentMergeExtraChangesKept')}</span>}
                  </div>
                )}

                {row.reasonText && <div className="smw-reason">{row.reasonText}</div>}

                {row.paths.length > 0 && (
                  <div className="smw-paths">
                    <button
                      type="button"
                      className="smw-paths-toggle"
                      data-smart-merge-paths-toggle={row.runId}
                      aria-expanded={row.pathsExpanded}
                      aria-controls={pathsId}
                      onClick={event => {
                        event?.stopPropagation?.();
                        controller.togglePaths(row);
                      }}
                    >
                      <ChevronIcon size={10} />
                      {t(
                        row.outcome === 'conflict' ? 'wtSmartMergeConflictFiles' : 'wtSmartMergeRelatedFiles',
                        { count: row.paths.length },
                      )}
                    </button>
                    {row.pathsExpanded && (
                      <ul id={pathsId} className="smw-paths-list">
                        {row.paths.map(path => (
                          <li key={path}><code>{path}</code></li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {hasDecision && row.decisionKind === 'conflict' && (
                  <div
                    className="smw-decision"
                    data-smart-merge-decision="conflict"
                    role="group"
                    aria-label={`${row.title} — ${row.outcomeLabel ?? t('wtSmartMergeOutcomeConflict')}`}
                  >
                    <p className="smw-decision-note">
                      {row.targetBranch
                        ? t('wtSmartMergeConflictConsentBranch', { branch: row.targetBranch })
                        : t('wtSmartMergeConflictConsent')}
                    </p>
                    <div className="smw-decision-actions">
                      {row.allowedActions.includes('resolve') && (
                        <button
                          type="button"
                          className="smw-action-btn"
                          data-emphasis="primary"
                          data-smart-merge-decision-action="resolve"
                          data-run-id={row.runId}
                          aria-busy={row.submittingAction === 'resolve'}
                          disabled={rowBusy}
                          onClick={event => {
                            event?.stopPropagation?.();
                            if (rowBusy) return;
                            void controller.submitDecision(row, 'resolve');
                          }}
                        >
                          {row.submittingAction === 'resolve'
                            ? t('wtSmartMergeSendingAction')
                            : t('wtSmartMergeResolveAction')}
                        </button>
                      )}
                      {row.allowedActions.includes('skip') && (
                        <button
                          type="button"
                          className="smw-action-btn"
                          data-emphasis="quiet"
                          data-smart-merge-decision-action="skip"
                          data-run-id={row.runId}
                          aria-busy={row.submittingAction === 'skip'}
                          disabled={rowBusy}
                          onClick={event => {
                            event?.stopPropagation?.();
                            if (rowBusy) return;
                            void controller.submitDecision(row, 'skip');
                          }}
                        >
                          {row.submittingAction === 'skip'
                            ? t('wtSmartMergeSendingAction')
                            : t('wtSmartMergeSkipAction')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="smw-action-btn"
                        data-smart-merge-decision-action="inspect"
                        data-run-id={row.runId}
                        disabled={!row.canInspect}
                        onClick={event => {
                          event?.stopPropagation?.();
                          if (!row.canInspect) return;
                          controller.inspectRun(row.runId);
                        }}
                      >
                        {t('wtSmartMergeInspectDiff')}
                      </button>
                    </div>
                  </div>
                )}

                {hasDecision && row.decisionKind === 'diverged' && (
                  <div
                    className="smw-decision"
                    data-smart-merge-decision="diverged"
                    role="group"
                    aria-label={`${row.title} — ${row.outcomeLabel ?? t('wtSmartMergeOutcomeDiverged')}`}
                  >
                    <p className="smw-decision-note">
                      {row.targetBranch
                        ? t('wtSmartMergeDivergedNoticeBranch', { branch: row.targetBranch })
                        : t('wtSmartMergeDivergedNotice')}
                    </p>
                    <div className="smw-decision-actions">
                      <button
                        type="button"
                        className="smw-action-btn"
                        data-smart-merge-decision-action="inspect"
                        data-run-id={row.runId}
                        disabled={!row.canInspect}
                        onClick={event => {
                          event?.stopPropagation?.();
                          if (!row.canInspect) return;
                          controller.inspectRun(row.runId);
                        }}
                      >
                        {t('wtSmartMergeInspectDiff')}
                      </button>
                      {row.allowedActions.includes('acknowledge') && (
                        <button
                          type="button"
                          className="smw-action-btn"
                          data-emphasis="caution"
                          data-smart-merge-decision-action="acknowledge"
                          data-run-id={row.runId}
                          aria-busy={row.submittingAction === 'acknowledge'}
                          disabled={rowBusy}
                          onClick={event => {
                            event?.stopPropagation?.();
                            if (rowBusy) return;
                            void controller.submitDecision(row, 'acknowledge');
                          }}
                        >
                          {row.submittingAction === 'acknowledge'
                            ? t('wtSmartMergeSendingAction')
                            : t('wtSmartMergeAckAction')}
                        </button>
                      )}
                      {row.allowedActions.includes('skip') && (
                        <button
                          type="button"
                          className="smw-action-btn"
                          data-emphasis="quiet"
                          data-smart-merge-decision-action="skip"
                          data-run-id={row.runId}
                          aria-busy={row.submittingAction === 'skip'}
                          disabled={rowBusy}
                          onClick={event => {
                            event?.stopPropagation?.();
                            if (rowBusy) return;
                            void controller.submitDecision(row, 'skip');
                          }}
                        >
                          {row.submittingAction === 'skip'
                            ? t('wtSmartMergeSendingAction')
                            : t('wtSmartMergeKeepPendingAction')}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {showFallbackInspect && (
                  <div className="smw-row-links">
                    <button
                      type="button"
                      className="smw-action-btn"
                      data-smart-merge-decision-action="inspect"
                      data-run-id={row.runId}
                      onClick={event => {
                        event?.stopPropagation?.();
                        controller.inspectRun(row.runId);
                      }}
                    >
                      {t('wtSmartMergeInspectDiff')}
                    </button>
                  </div>
                )}

                {row.notice && (
                  <div
                    className="smw-row-notice"
                    data-notice-kind={row.notice.kind}
                    data-tone={row.notice.tone}
                    role={row.notice.tone === 'error' ? 'alert' : 'status'}
                    aria-live={row.notice.tone === 'error' ? 'assertive' : 'polite'}
                  >
                    {row.notice.text}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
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
