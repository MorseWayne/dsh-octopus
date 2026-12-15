import * as React from 'react';
import { OctopusSelect } from './OctopusSelect.tsx';
import { MergeElapsed, MergeTimeline } from './WorktreeMergeNotice.tsx';
import { availableForSmartMerge, canRetrySmartMerge, type SmartMergeSelection, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import {
  canOpenLocalAgentRunInSidebar,
  observeLocalAgentRunsList,
  useLocalAgentRuns,
  openLocalAgentRunInSidebar,
  requestSessionSmartMerge,
  requestSmartMergeDecision,
} from './local-agent-runs-client.ts';
import type { Translate } from './settings-copy.ts';
import {
  agentMergeReason,
  buildSessionSmartMergeHistory,
  buildSessionSmartMergeWorkflow,
  clearLocalSessionSmartMerge,
  completeSessionSmartMerge,
  dismissSmartMergeBatch,
  endSmartMergeDecision,
  getActiveWorktreeAction,
  getSessionSmartMergeState,
  getSessionSmartMergeUiState,
  hasPendingWorktree,
  invalidateSmartMergeDecisionToken,
  isPrimarySmartMergeSurface,
  isRunPendingMerge,
  needsOpenCodeSmartMerge,
  isSessionSmartMergeBusy,
  markSmartMergeDecisionUnsupported,
  readLatestSmartMergeBatch,
  readWorktreeAgentMerge,
  recordSmartMergeDecisionResult,
  registerSmartMergeSurface,
  sanitizeSmartMergeErrorText,
  setSessionSmartMergeState,
  setSmartMergeBatchExpanded,
  setSmartMergeDecisionNotice,
  setSmartMergeHistoryOpen,
  smartMergeBatchSignature,
  smartMergeReceiptFingerprint,
  subscribeSessionSmartMerge,
  subscribeWorktreeAction,
  toggleSmartMergeRowPaths,
  tryBeginSessionSmartMerge,
  tryBeginSmartMergeDecision,
  type SessionSmartMergeSummary,
  type SmartMergeDecisionAction,
  type SmartMergeHistoryEntry,
  type SmartMergeSurfaceVariant,
  type SmartMergeWorkflowRow,
  type SmartMergeWorkflowView,
} from './worktree-agent-merge.ts';

export { hasPendingWorktree };
export type PendingWorktreeRun = LocalAgentRunSnapshot & { worktree: LocalAgentWorktreeInfo };

export function resolveFocusIndexAfterRemoval(
  prevIds: readonly string[],
  nextIds: readonly string[],
  focusedRunId: string | undefined,
): number {
  if (!focusedRunId || nextIds.length === 0 || nextIds.includes(focusedRunId)) return -1;
  const prevIndex = prevIds.indexOf(focusedRunId);
  if (prevIndex < 0) return -1;
  return Math.min(prevIndex, nextIds.length - 1);
}

export const sessionSmartMergeStyles = `
.smw-targets, .smw-target, .smw-retry {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  gap: 4px 8px;
  overflow-wrap: anywhere;
}
.smw-targets { flex: 0 1 auto; }
.smw-retry { flex: 1 0 100%; flex-wrap: nowrap; cursor: pointer; }
.smw-target bdi { min-width: 0; }
.smw-branch-menu .oct-sel-option-label {
  white-space: normal;
  overflow-wrap: anywhere;
}
.smw-target .oct-sel-trigger:focus-visible, .smw-retry input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, LinkText);
  outline-offset: 1px;
}
.smw-review-dialog {
  box-sizing: border-box;
  inline-size: min(32rem, calc(100vw - 2rem));
  max-block-size: 80dvh;
  overflow: auto;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l2, GrayText);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font: 13px/1.55 var(--dsw-font-family, sans-serif);
  white-space: normal;
  overflow-wrap: anywhere;
}
.smw-review-dialog::backdrop { background: rgb(0 0 0 / 35%); }
.smw-review-dialog > header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.smw-review-dialog > ul { max-height: 22dvh; overflow: auto; padding-inline-start: 20px; }
.smw-head.dtr-la-header-actions {
  justify-content: flex-start;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;

}
.dtr-la-smart-merge-btn,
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
.wt-actions button.dtr-la-smart-merge-btn:enabled:hover {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 18%, transparent);
}
.smw-history-trigger {
  flex: none;
  white-space: nowrap;
  padding: 1px 7px;
  min-height: 22px;
  border-radius: 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .24));
  background: transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.smw-history-trigger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, .1));
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dtr-la-smart-merge-btn:focus-visible,
.wt-actions button.dtr-la-smart-merge-btn:focus-visible,
.smw-history-trigger:focus-visible,
.smw-section:focus-visible,
.smw-card button:focus-visible,
.smw-row:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: 1px;
}
.dtr-la-smart-merge-btn:disabled,
.wt-actions button.dtr-la-smart-merge-btn:disabled,
.smw-card button:disabled {
  opacity: 0.55;
  cursor: default;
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
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, Canvas) 94%, var(--dsw-alias-label-primary, CanvasText) 2%);
}
.smw-toast {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-width: 0;
  padding: 7px 10px 7px 12px;
}
.smw-card[data-variant="sidebar"] .smw-toast {
  padding: 6px 8px 6px 10px;
}
.smw-toast-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  min-width: 0;
  flex: 1 1 12em;
  overflow-wrap: anywhere;
}
.smw-toast-text {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, CanvasText);
  font-variant-numeric: tabular-nums;
}
.smw-toast[data-tone="error"] .smw-toast-text {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.smw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
  min-width: 0;
  padding: 7px 10px 7px 11px;
}
.smw-card[data-variant="sidebar"] .smw-head {
  padding: 6px 8px 6px 9px;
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
.smw-counter[data-smart-merge-state] { white-space: normal; overflow-wrap: anywhere; }
.smw-progress-track {
  height: 2px;
  width: 100%;
  background: color-mix(in srgb, var(--dsw-alias-border-l2, rgba(128, 128, 128, .22)) 70%, transparent);
  overflow: hidden;
}
.smw-progress-fill {
  height: 100%;
  background: var(--dsw-alias-brand-primary, #4b8fe2);
  transition: width 180ms ease-out;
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
.smw-link-btn {
  color: var(--dsw-alias-brand-primary, LinkText);
  font-weight: 500;
}
.smw-link-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8fe2) 10%, transparent);
  color: var(--dsw-alias-brand-primary, LinkText);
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
.smw-chip {
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  border-radius: 4px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, currentColor 8%, transparent);
  white-space: nowrap;
}
.smw-chip[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.smw-chip[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-chip[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.smw-chip[data-kind="acknowledged"] {
  background: transparent;
  border: 0.5px dashed var(--dsw-alias-border-l2, rgba(128, 128, 128, .4));
}
.smw-chip[data-kind="ai_covered"] {
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .32));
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
  flex-wrap: wrap;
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
  white-space: normal;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, currentColor 9%, transparent);
}
.smw-badge[data-tone="info"] {
  color: var(--dsw-alias-brand-primary, #4b8fe2);
}
.smw-badge[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.smw-badge[data-history-category="git_already_integrated"] {
  background: transparent;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 42%, transparent);
}
.smw-badge[data-history-category="ai_covered"] {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, GrayText) 12%, transparent);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .32));
}
.smw-badge[data-history-category="user_acknowledged"] {
  color: var(--dsw-alias-label-secondary, GrayText);
  background: transparent;
  border: 0.5px dashed var(--dsw-alias-border-l2, rgba(128, 128, 128, .44));
}
.smw-badge[data-history-category="deferred"] {
  color: var(--dsw-alias-label-secondary, GrayText);
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, GrayText) 8%, transparent);
}
.smw-badge[data-tone="warning"] {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.smw-badge[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.smw-meta,
.smw-reason,
.smw-next-step {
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
.smw-reason {
  color: var(--dsw-alias-label-primary, CanvasText);
  opacity: 0.88;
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
  white-space: pre-wrap;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 15px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.smw-row-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 2px 0 0 13px;
  min-width: 0;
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
  border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, .42));
  background: color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 6%, transparent);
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
.smw-empty {
  margin: 0;
  padding: 10px 11px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, GrayText);
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, .18));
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
  .smw-meta,
  .smw-reason,
  .smw-next-step,
  .smw-paths,
  .smw-row-actions,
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
  .smw-paths-toggle,
  .smw-history-trigger {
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
  .smw-chevron,
  .smw-progress-fill {
    transition: none;
  }
}
`;

function retryKey(run: LocalAgentRunSnapshot) {
  return JSON.stringify([run.sessionId, run.runId, run.turns, run.worktree?.agentMerge?.batchId]);
}

export interface SessionSmartMergeController {
  retained: PendingWorktreeRun[];
  ordinaryRuns: PendingWorktreeRun[];
  retryOnly: boolean;
  toggleRetry(run: PendingWorktreeRun): void;
  targetGroups: { repo: string; label: string; branch: string; options?: string[] }[];
  targetStatus: 'loading' | 'error' | 'ready';
  selectTarget(repo: string, branch: string): void;
  refreshTargets(): void;
  ready: boolean;
  restarting: boolean;
  scopedSessionId?: string;
  pendingRuns: readonly PendingWorktreeRun[];
  pendingCount: number;
  submitting: boolean;
  serverProcessing: boolean;
  busy: boolean;
  manualBusy: boolean;
  isPrimarySurface: boolean;
  showButton: boolean;
  showWorkflow: boolean;
  history: readonly SmartMergeHistoryEntry[];
  historyOpen: boolean;
  historyId: string;
  historyToggleRef: React.RefObject<HTMLButtonElement | null>;
  summary?: SessionSmartMergeSummary;
  workflow?: SmartMergeWorkflowView;
  trigger: () => Promise<void>;
  submitDecision: (row: SmartMergeWorkflowRow, action: SmartMergeDecisionAction) => Promise<void>;
  toggleExpanded: () => void;
  dismiss: () => void;
  closeHistory: (restoreFocus?: boolean) => void;
  toggleHistory: () => void;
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
  options?: { variant?: SmartMergeSurfaceVariant; onInspectRun?: (runId: string) => void },
): SessionSmartMergeController {
  const variant: SmartMergeSurfaceVariant = options?.variant ?? 'dock';
  const surfaceId = React.useId();
  const historyToggleRef = React.useRef<HTMLButtonElement | null>(null);
  const scopedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;

  React.useEffect(() => () => {
    setSmartMergeHistoryOpen(scopedSessionId, variant, false);
  }, [scopedSessionId, variant]);

  React.useEffect(
    () => registerSmartMergeSurface(scopedSessionId, surfaceId, variant),
    [scopedSessionId, surfaceId, variant],
  );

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
  const isPrimarySurface = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => isPrimarySmartMergeSurface(scopedSessionId, surfaceId, variant),
    () => isPrimarySmartMergeSurface(scopedSessionId, surfaceId, variant),
  );

  const historyOpen = uiState?.historyOpenByVariant[variant] === true;
  const retained = runs.filter((run): run is PendingWorktreeRun =>
    run.worktree?.agentMerge?.stage === 'complete' && canRetrySmartMerge(run));
  const [checked, setChecked] = React.useState<string[]>([]);
  const ordinaryRuns = runs.filter((run): run is PendingWorktreeRun =>
    availableForSmartMerge(run) && run.worktree?.agentMerge?.stage !== 'complete' && isRunPendingMerge(run, uiState));
  const retries = retained.filter(run => checked.includes(retryKey(run)));
  const retryOnly = retries.length > 0;
  const pendingRuns = retryOnly ? retries : ordinaryRuns;
  const store = React.useMemo(() => observeLocalAgentRunsList(scopedSessionId), [scopedSessionId]);
  const targets = React.useSyncExternalStore(store.subscribe, store.getTargets, store.getTargets);
  const scope = JSON.stringify(pendingRuns.map(run => [scopedSessionId, run.runId, run.turns, run.worktree.repoRoot, run.worktree.agentMerge?.batchId]));
  const [selection, setSelection] = React.useState<{ scope: string; names: Map<string, string> }>();
  const choices = selection?.scope === scope ? selection.names : new Map<string, string>();
  const pendingCount = pendingRuns.length;
  React.useEffect(() => {
    if (scopedSessionId && pendingCount) void store.refreshTargets();
  }, [store, scope, scopedSessionId, pendingCount]);
  const groups = new Map<string, { repo: string; label: string; branch: string; options?: string[] }>();
  const selections: SmartMergeSelection[] = [];
  let targetError = false;
  for (const run of pendingRuns) {
    const { repoRoot: repo, agentMerge: prior } = run.worktree;
    const target = targets?.find(row => row.repoRoot === repo);
    if (!target) { targetError = true; continue; }
    const pinned = prior?.targetBranch ?? 'main';
    const keep = prior?.targetSource === 'explicit';
    if (keep && !target.branches.includes(pinned)) targetError = true;
    const retry = canRetrySmartMerge(run) && (!prior?.rootReview || prior.status === 'needs_attention' ||
      prior.stage === 'complete' || (!keep && target.preferred !== pinned));
    const fixed = keep ? pinned : target.preferred;
    const chosen = choices.get(repo);
    const branch = fixed ?? (chosen && target.branches.includes(chosen) ? chosen : '');
    const key = JSON.stringify([repo, fixed]);
    const project = repo.split(/[\\/]/).at(-1);
    const label = [project, run.worktree.branch].filter(Boolean).join(' · ');
    if (!groups.has(key)) groups.set(key, { repo, label, branch, ...(!fixed && { options: target.branches }) });
    if (target.branches.includes(branch)) selections.push({ runId: run.runId, turn: run.turns ?? 1, targetBranch: branch,
      targetSource: keep || !fixed ? 'explicit' : 'default',
      ...(prior?.batchId && { batchId: prior.batchId }), ...(retry && { retry: true }) });
  }
  const ready = pendingCount > 0 && selections.length === pendingCount;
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
  const history = React.useMemo(
    () => buildSessionSmartMergeHistory({
      sessionId: scopedSessionId,
      runs,
      t,
      canInspectRun,
    }),
    [scopedSessionId, runs, t, canInspectRun],
  );

  const submitting = smartMerge?.phase === 'submitting';
  const serverProcessing = pendingRuns.some(r => readWorktreeAgentMerge(r.worktree)?.status === 'processing');
  const decisionInFlight = uiState ? Object.keys(uiState.activeDecisions).length > 0 : false;
  const canWakeRoot = pendingRuns.some(r => r.worktree?.agentMerge?.rootReview && !r.worktree.agentMerge.checkoutSync);
  const publishing = pendingRuns.some(({ worktree: { agentMerge: prior } }) => prior &&
    (prior.checkoutSync || prior.plannedCommit || prior.stage === 'syncing_checkout' ||
      (prior.stage === 'checking' && ['integration_queued', 'checking_candidate'].includes(prior.reason ?? ''))));
  const busy = submitting || decisionInFlight || publishing || (!canWakeRoot && (serverProcessing || Boolean(workflow?.hasActiveItems)));
  const showButton = Boolean(scopedSessionId && (pendingCount > 0 || retained.length > 0 || submitting));
  const suppressedSecondaryToast = workflow?.kind === 'complete_notice' && !isPrimarySurface;
  const showWorkflow = Boolean(workflow && !workflow.dismissed && !suppressedSecondaryToast);
  const summary = showWorkflow && workflow && !submitting && workflow.summary.kind !== 'processing'
    ? workflow.summary
    : undefined;
  const historyId = `smw-history-${variant}-${domIdPart(scopedSessionId ?? 'none')}`;

  const trigger = React.useCallback(async () => {
    if (!scopedSessionId || busy || !ready || isSessionSmartMergeBusy(scopedSessionId)) return;
    if (pendingRuns.some(r => getActiveWorktreeAction(r.runId))) return;
    const previousStreamed = readLatestSmartMergeBatch(runs, scopedSessionId, uiState);
    const previousBatchId = previousStreamed?.batchId ?? smartMerge?.batchId;
    const previousBatchSignature = previousStreamed ? smartMergeBatchSignature(previousStreamed) : undefined;
    const seedItems = pendingRuns.map((run, index) => ({
      targetBranch: selections[index]!.targetBranch,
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
    setSmartMergeHistoryOpen(scopedSessionId, variant, false);
    const targetSessionId = scopedSessionId;
    try {
      const res = await requestSessionSmartMerge(targetSessionId, selections);
      if (!res.ok && !res.alreadyProcessing) {
        if (res.error === 'target_required' || res.error === 'target_changed') setSelection(undefined);
        void store.refreshTargets();
      }
      await observeLocalAgentRunsList(targetSessionId).refresh();
      const latestRuns = observeLocalAgentRunsList(targetSessionId).getSnapshot().runs;
      if (res.ok) {
        const resBatchId = res.batchId ?? res.items.find(item => item.batchId)?.batchId;
        const sawLiveReceipt = Boolean(
          resBatchId && latestRuns.some(r => r.sessionId === targetSessionId && readWorktreeAgentMerge(r.worktree)?.batchId === resBatchId),
        );
        completeSessionSmartMerge(targetSessionId, {
          items: res.items,
          runs: latestRuns,
          ...(resBatchId ? { batchId: resBatchId } : {}),
          ...(previousBatchId ? { previousBatchId } : {}),
          ...(previousBatchSignature ? { previousBatchSignature } : {}),
          ...(sawLiveReceipt ? { sawLiveReceipt: true } : {}),
          seedItems,
        });
      } else if (res.alreadyProcessing) {
        if (!res.duplicate) clearLocalSessionSmartMerge(targetSessionId);
      } else {
        setSessionSmartMergeState(targetSessionId, {
          phase: 'error',
          error: sanitizeSmartMergeErrorText(agentMergeReason(res.error, t)),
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
  }, [busy, ready, selections, store, pendingRuns, runs, scopedSessionId, smartMerge?.batchId, uiState, variant, t]);

  const submitDecision = React.useCallback(async (row: SmartMergeWorkflowRow, action: SmartMergeDecisionAction) => {
    const targetSessionId = scopedSessionId;
    const batchId = row.batchId;
    const token = row.decisionToken;
    if (!targetSessionId || !batchId || !token || !row.decisionKind || !row.allowedActions.includes(action)) return;
    if (getActiveWorktreeAction(row.runId)) return;
    const listObserver = observeLocalAgentRunsList(targetSessionId);
    const beforeRuns = listObserver.getSnapshot().runs;
    const beforeRun = beforeRuns.find(r => r.runId === row.runId && r.sessionId === targetSessionId);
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
      if (res.ok) {
        recordSmartMergeDecisionResult(
          targetSessionId,
          {
            item: { ...res.item, batchId: res.item.batchId ?? batchId },
            replacedToken: token,
            beforeFingerprint,
          },
          beforeRuns,
        );
        await listObserver.refresh();
        return;
      }
      await listObserver.refresh();
      const afterRun = listObserver.getSnapshot().runs.find(r => r.runId === row.runId && r.sessionId === targetSessionId);
      const afterFingerprint = afterRun
        ? smartMergeReceiptFingerprint(readWorktreeAgentMerge(afterRun.worktree), afterRun.worktree)
        : beforeFingerprint;

      if (res.alreadyProcessing) {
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

  const closeHistory = React.useCallback((restoreFocus = false) => {
    setSmartMergeHistoryOpen(scopedSessionId, variant, false);
    if (restoreFocus && typeof queueMicrotask === 'function') {
      queueMicrotask(() => historyToggleRef.current?.focus());
    }
  }, [scopedSessionId, variant]);

  const toggleHistory = React.useCallback(() => {
    const currentlyOpen = getSessionSmartMergeUiState(scopedSessionId)?.historyOpenByVariant[variant] === true;
    setSmartMergeHistoryOpen(scopedSessionId, variant, !currentlyOpen);
  }, [scopedSessionId, variant]);

  const togglePaths = React.useCallback((row: SmartMergeWorkflowRow) => {
    if (!scopedSessionId || !workflow) return;
    toggleSmartMergeRowPaths(scopedSessionId, `${workflow.batchKey}:${row.runId}:${row.turn}`, row.pathsExpanded);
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
    retained, ordinaryRuns, retryOnly, ready, restarting: selections.some(item => item.retry),
    toggleRetry(run) {
      const key = retryKey(run);
      setChecked(previous => previous.includes(key) ? previous.filter(item => item !== key) : [...previous, key]);
    },
    targetGroups: [...groups.values()],
    targetStatus: targets === undefined ? 'loading' : targetError ? 'error' : 'ready',
    selectTarget(repo, branch) { setSelection({ scope, names: new Map(choices).set(repo, branch) }); },
    refreshTargets: store.refreshTargets,
    pendingRuns,
    pendingCount,
    submitting,
    serverProcessing,
    busy,
    manualBusy,
    isPrimarySurface,
    showButton,
    showWorkflow,
    history,
    historyOpen,
    historyId,
    historyToggleRef,
    ...(summary ? { summary } : {}),
    ...(workflow ? { workflow } : {}),
    trigger,
    submitDecision,
    toggleExpanded,
    dismiss,
    closeHistory,
    toggleHistory,
    togglePaths,
    inspectRun,
    isRowManualBusy,
  };
}

type EntryProps = { runId: string; sessionId?: string | undefined; t: Translate; className: string };

export function OpenCodeSmartMergeEntry(props: EntryProps) {
  return <SessionSmartMergeEntry {...props} native/>;
}

/** Opening the session scope is read-only. Only the batch button queues reviews. */
export function SessionSmartMergeEntry({ runId, sessionId, t, className, native = false, disabled }: EntryProps & {
  native?: boolean; disabled?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const owner = sessionId?.trim();
  if (!owner) return <span role="status">{t('wtSmartMergeNextOwner')}</span>;
  return <>
    <button type="button" className={className} aria-haspopup="dialog" disabled={disabled}
      title={native ? t('wtNativeSmartRequired') : t('wtSmartMergeHeading')}
      data-smart-merge-open={runId} onClick={event => { event?.stopPropagation(); setOpen(true); }}>
      {t('wtNativeSmartOpen')}
    </button>
    {open && <SessionSmartMergeDialog native={native} key={owner} sessionId={owner} runId={runId} t={t} close={() => setOpen(false)}/>}
  </>;
}

function SessionSmartMergeDialog({ runId, sessionId, t, close, native }: {
  native: boolean;
  runId: string; sessionId: string; t: Translate; close: () => void;
}) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const {runs, loading, error, refresh} = useLocalAgentRuns(sessionId);
  const controller = useSessionSmartMergeController(sessionId, runs, t, {
    variant: 'sidebar',
    ...(canOpenLocalAgentRunInSidebar() && { onInspectRun: id => {
      if (openLocalAgentRunInSidebar(id, 'diff')) close();
    }}),
  });
  const pending = [...controller.ordinaryRuns, ...controller.retained].some(r =>
    r.runId === runId && (!native || needsOpenCodeSmartMerge(r.worktree)));
  React.useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="smw-review-dialog" aria-label={t('wtSmartMergeHeading')}
    onClose={close} onKeyDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
    <style>{sessionSmartMergeStyles}</style>
    <header><strong>{t('wtSmartMergeHeading')}</strong>
      <button type="button" className="smw-history-trigger" onClick={close}>{t('octopusClose')}</button>
    </header>
    {native && <p>{t('wtNativeSmartRequired')}</p>}
    {loading ? <p role="status">{t('localAgentsSessionLoading')}</p>
      : !error && !pending && controller.history.some(entry => entry.runId === runId) ? null
      : error || !pending ? <div role="status">
        {error ? t('localAgentsSessionNotFound') : t('wtNativeSmartMissing')}{' '}
        <button type="button" className="smw-history-trigger" onClick={() => void refresh()}>{t('localAgentsActionRefresh')}</button>
      </div> : <>
        {!controller.retryOnly && controller.pendingCount > 0 && <p>{t('wtNativeSmartScope', { count: controller.pendingCount })}</p>}
        <ul>{controller.pendingRuns.map(r => <li key={r.runId} aria-current={r.runId === runId}>
          {r.description || r.runId} · <code>{r.worktree.branch}</code>
        </li>)}</ul>
        <div className="smw-head dtr-la-header-actions"><SessionSmartMergeButton controller={controller} t={t}/></div>
      </>}
    <SessionSmartMergeHistoryButton controller={controller} t={t}/>
    {controller.historyOpen ? <SessionSmartMergeHistory controller={controller} t={t} variant="sidebar"/>
      : <SessionSmartMergeWorkflow controller={controller} t={t} variant="sidebar"/>}
  </dialog>;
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
  const blocked = controller.busy || controller.manualBusy || disabled;
  const isDisabled = blocked || !controller.ready;
  return (
    <>
    {controller.retained.map(run => <label className="smw-retry" key={run.runId}>
      <input type="checkbox" checked={controller.pendingRuns.includes(run)} disabled={blocked}
        onChange={() => controller.toggleRetry(run)}/>
      <span>{t('wtRetryReview', { task: run.description || run.runId })} <bdi>({run.worktree.branch})</bdi></span>
    </label>)}
    {controller.retryOnly && <span role="status">{t('wtRetryScope')}</span>}
    {controller.pendingCount > 0 && <div className="smw-targets">
      {controller.targetGroups.map(({ repo, label, branch, options }, index) => <div className="smw-target" key={index}>
        {controller.targetGroups.length > 1 && <bdi>{label}</bdi>}
        {options?.length ? <>
          <span>{t('wtChooseTarget')}</span>
          <OctopusSelect variant="inline" size="sm" menuClassName="smw-branch-menu"
            aria-label={t('wtChooseTarget') + ' · ' + label} aria-required
            disabled={blocked} value={branch} placeholder={t('wtChooseBranch')}
            searchPlaceholder={t('wtSearchBranch')} emptyText={t('wtNoBranchMatch')}
            options={options.map(name => ({ value: name, label: name }))}
            onChange={name => controller.selectTarget(repo, name)}/>
        </> : options ? <span role="status">{t('wtNoBranches')}</span> : null}
        {branch && <bdi dir="ltr">{t('wtMergeTarget', { branch })}</bdi>}
      </div>)}
      {controller.restarting && <span>{t('wtFreshReview')}</span>}
      {controller.targetStatus === 'loading' && <span role="status">{t('wtReadingTarget')}</span>}
      {controller.targetStatus === 'error' && <span role="alert">{t('wtTargetError')}</span>}
      {(controller.targetStatus === 'error' || controller.targetGroups.some(g => g.options)) &&
        <button type="button" className="smw-history-trigger" disabled={blocked} onClick={controller.refreshTargets}>
          {t('localAgentsActionRefresh')}
        </button>}
    </div>}
    {controller.pendingCount > 0 && <button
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
      {controller.busy ? t('wtSmartMergeBusy') : t(controller.retryOnly ? 'wtRetrySelected' : 'wtSmartMerge', { count: controller.pendingCount })}
    </button>}
    </>
  );
}

export function SessionSmartMergeHistoryButton({
  controller,
  t,
}: {
  controller: SessionSmartMergeController;
  t: Translate;
}) {
  if (controller.history.length === 0) return null;
  return (
    <button
      ref={controller.historyToggleRef}
      type="button"
      className="smw-history-trigger"
      data-smart-merge-history-toggle=""
      aria-expanded={controller.historyOpen}
      aria-controls={controller.historyId}
      onClick={event => {
        event?.stopPropagation?.();
        controller.toggleHistory();
      }}
    >
      {t('wtSmartMergeHistoryButton', { count: controller.history.length })}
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

function liveRegionProps(isPrimary: boolean, assertive: boolean): Record<string, string> {
  if (!isPrimary) return {};
  return {
    role: assertive ? 'alert' : 'status',
    'aria-live': assertive ? 'assertive' : 'polite',
    'aria-atomic': 'true',
  };
}

function actionLabel(action: SmartMergeDecisionAction, submitting: boolean, t: Translate): string {
  if (submitting) return t('wtSmartMergeSendingAction');
  if (action === 'resolve') return t('wtSmartMergeResolveAction');
  if (action === 'acknowledge') return t('wtSmartMergeAckAction');
  return t('wtSmartMergeSkipAction');
}

function actionEmphasis(action: SmartMergeDecisionAction): 'primary' | 'caution' | 'quiet' {
  if (action === 'resolve') return 'primary';
  if (action === 'acknowledge') return 'caution';
  return 'quiet';
}

export function SessionSmartMergeWorkflow({
  controller,
  t,
  variant = 'dock',
  inlineDetails = false,
}: {
  controller: SessionSmartMergeController;
  t: Translate;
  variant?: SmartMergeSurfaceVariant;
  inlineDetails?: boolean;
}) {
  const workflow = controller.workflow;
  const cardRef = React.useRef<HTMLElement | null>(null);
  const prevRowIdsRef = React.useRef<string[]>([]);
  const focusedRunIdRef = React.useRef<string | undefined>(undefined);
  const rowIdsKey = workflow ? workflow.rows.map(row => row.runId).join('\0') : '';

  React.useEffect(() => {
    const prevIds = prevRowIdsRef.current;
    const nextIds = rowIdsKey ? rowIdsKey.split('\0') : [];
    prevRowIdsRef.current = nextIds;
    const lostRunId = focusedRunIdRef.current;
    if (!lostRunId || nextIds.includes(lostRunId)) return;
    focusedRunIdRef.current = undefined;
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    const card = cardRef.current;
    if (active && active !== document.body && card?.contains(active)) return;
    const nextIndex = resolveFocusIndexAfterRemoval(prevIds, nextIds, lostRunId);
    if (nextIndex >= 0 && card) {
      const targetId = nextIds[nextIndex];
      const rows = card.querySelectorAll<HTMLLIElement>('li[data-run-id]');
      const rowEl = Array.from(rows).find(el => el.dataset.runId === targetId);
      const focusable = rowEl?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? rowEl;
      focusable?.focus();
    } else if (card) {
      const fallback = card.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? card;
      fallback.focus();
    }
  }, [rowIdsKey, workflow?.kind]);

  if (!controller.showWorkflow || !workflow) return null;

  const spotChecks = workflow.spotCheckCount;
  const isPrimary = controller.isPrimarySurface;
  const summary = workflow.summary;
  const ownerAttr = isPrimary ? 'primary' : 'secondary';

  if (workflow.kind === 'complete_notice' && workflow.completionNotice) {
    const notice = workflow.completionNotice;
    const showBreakdown = notice.aiCoveredCount > 0 || notice.acknowledgedCount > 0;
    return (
      <section
        ref={cardRef}
        tabIndex={-1}
        className="smw-section"
        data-smart-merge-workflow=""
        data-smart-merge-toast=""
        data-variant={variant}
        data-phase="complete_notice"
        data-tone={summary.tone}
        data-live-owner={ownerAttr}
        aria-label={t('wtSmartMergeCardLabel')}
      >
        <div className="smw-toast" data-tone={summary.tone}>
          <div className="smw-toast-main" {...liveRegionProps(isPrimary, false)}>
            <span className="smw-dot" data-tone={summary.tone} aria-hidden />
            <span className="smw-toast-text" data-smart-merge-state={summary.kind}>{controller.history.some(entry => entry.batchId === workflow.batchId && entry.progress) ? t('mergeBatch', { merged: notice.gitVerifiedCount, covered: notice.aiCoveredCount, exceptions: workflow.exceptionCount }) : summary.text}</span>
            {spotChecks > 0 && <span>{t('mergeBatchSpotChecks', { count: spotChecks })}</span>}
            {notice.singleCommit && notice.newlyMergedCount === 1 && notice.completedCount === 1 && (
              <code className="smw-code" title={notice.singleCommit}>{notice.singleCommit.slice(0, 8)}</code>
            )}
            {showBreakdown && notice.gitVerifiedCount > 0 && (
              <span className="smw-chip" data-tone="success" data-kind="git_verified">
                {t('wtSmartMergeChipGitVerified', { count: notice.gitVerifiedCount })}
              </span>
            )}
            {showBreakdown && notice.aiCoveredCount > 0 && (
              <span className="smw-chip" data-kind="ai_covered">
                {t('wtSmartMergeChipAiCovered', { count: notice.aiCoveredCount })}
              </span>
            )}
            {showBreakdown && notice.acknowledgedCount > 0 && (
              <span className="smw-chip" data-kind="acknowledged">
                {t('wtSmartMergeChipAcknowledged', { count: notice.acknowledgedCount })}
              </span>
            )}
          </div>
          <div className="smw-head-controls">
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
          </div>
        </div>
      </section>
    );
  }

  if (workflow.kind === 'error') {
    return (
      <section
        ref={cardRef}
        tabIndex={-1}
        className="smw-section"
        data-smart-merge-workflow=""
        data-variant={variant}
        data-phase="error"
        data-tone="error"
        data-live-owner={ownerAttr}
        aria-label={t('wtSmartMergeCardLabel')}
      >
        <div className="smw-toast" data-tone="error">
          <div className="smw-toast-main" {...liveRegionProps(isPrimary, true)}>
            <span className="smw-dot" data-tone="error" aria-hidden />
            <span className="smw-toast-text" data-smart-merge-state="error">{summary.text}</span>
          </div>
          <div className="smw-head-controls">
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
          </div>
        </div>
      </section>
    );
  }

  const listId = `smw-list-${variant}-${domIdPart(workflow.batchKey)}`;
  const progressPct = workflow.totalCount > 0
    ? Math.max(0, Math.min(100, Math.round((workflow.disposedCount / workflow.totalCount) * 100)))
    : 0;
  const showProgressCounter = workflow.totalCount > 0 && (workflow.kind === 'active' || workflow.disposedCount > 0);

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      className="smw-section"
      data-smart-merge-workflow=""
      data-variant={variant}
      data-phase={workflow.phase}
      data-live-owner={ownerAttr}
      aria-label={t('wtSmartMergeCardLabel')}
    >
      <div className="smw-head">
        <div className="smw-head-main" {...liveRegionProps(isPrimary, false)}>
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
          {showProgressCounter && (
            <span
              className="smw-counter"
              data-disposed={workflow.disposedCount}
              data-total={workflow.totalCount}
              data-verified={workflow.gitVerifiedCount}
              data-ai-covered={workflow.aiCoveredCount}
              data-acknowledged={workflow.acknowledgedCount}
              data-skipped={workflow.skippedCount}
            >
              {t('wtSmartMergeProgressCount', { total: workflow.totalCount, disposed: workflow.disposedCount })}
            </span>
          )}
          {spotChecks > 0 && <span>{t('mergeBatchSpotChecks', { count: spotChecks })}</span>}
          {workflow.exceptionCount > 0 && (
            <span className="smw-chip" data-tone={summary.tone} data-smart-merge-state={summary.kind}>
              {workflow.rows.some(row => row.progress) ? t('mergeBatch', { merged: workflow.gitVerifiedCount, covered: workflow.aiCoveredCount, exceptions: workflow.rows.filter(row => !row.sharedFailure && row.disposition === 'exception' && row.progress?.at(-1)?.step !== 'waiting').length }) : t('wtSmartMergeAwaitingCount', { count: workflow.exceptionCount })}
            </span>
          )}
          {workflow.kind === 'active' && workflow.exceptionCount === 0 && (
            <span className="smw-counter" data-smart-merge-state={summary.kind}>{summary.text}</span>
          )}
        </div>
        <div className="smw-head-controls">
          {workflow.canToggleDetails && !inlineDetails && (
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
                : t('wtSmartMergeExpandDetails', { count: workflow.rows.length })}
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
      </div>

      {workflow.kind === 'active' && workflow.totalCount > 0 && (
        <div
          className="smw-progress-track"
          role="progressbar"
          aria-valuenow={workflow.disposedCount}
          aria-valuemin={0}
          aria-valuemax={workflow.totalCount}
          aria-label={t('wtSmartMergeProgressCount', { total: workflow.totalCount, disposed: workflow.disposedCount })}
        >
          <div className="smw-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>
      )}

      {(inlineDetails || workflow.detailsExpanded) && workflow.rows.length > 0 && (
        <ul id={listId} className="smw-list">
          {workflow.rows.map(row => {
            const start = row.attempt?.finishedAt ? row.attempt.startedAt : row.attempt?.phaseAt ?? row.stageAt;
            const rowBusy = row.submittingAction !== undefined || controller.isRowManualBusy(row.runId);
            const pathsId = `smw-paths-${variant}-${domIdPart(row.runId)}-${row.turn}`;
            const showRowTargetBranch = Boolean(row.targetBranch && row.targetBranch !== workflow.targetBranch);
            const hasDecision = row.decisionKind !== undefined && row.allowedActions.length > 0;
            const showActions = !row.active && (hasDecision || row.canInspect);
            const orderedActions = row.decisionKind === 'diverged'
              ? { inspectFirst: true, actions: row.allowedActions }
              : { inspectFirst: false, actions: row.allowedActions };

            const renderInspectBtn = () => (
              <button
                key="inspect"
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
            );

            return (
              <li
                key={row.runId}
                tabIndex={-1}
                className="smw-row"
                data-run-id={row.runId}
                data-disposition={row.disposition}
                data-tone={row.tone}
                data-stage={row.stage ?? (row.queued ? 'queued' : row.active ? 'processing' : 'complete')}
                data-outcome={row.outcome}
                data-target-branch={row.targetBranch}
                onFocusCapture={() => { focusedRunIdRef.current = row.runId; }}
              >
                <div className="smw-row-head">
                  <span
                    className="smw-row-dot"
                    data-tone={row.tone}
                    data-active={row.active ? 'true' : 'false'}
                    aria-hidden
                  />
                  <span className="smw-title" title={row.title}>{row.title}</span>
                  {(row.outcomeLabel || row.stageLabel) && (
                    <span className="smw-badges">
                      {!row.sharedFailure && start && (row.active || row.attempt?.finishedAt) ?
                        <MergeElapsed start={start} end={row.attempt?.finishedAt} t={t}/> : null}
                      {row.outcomeLabel && (
                        <span className="smw-badge" data-outcome={row.outcome} data-tone={row.tone}>
                          {row.outcomeLabel}
                        </span>
                      )}
                      {row.stageLabel && (row.active || !row.outcomeLabel) && (
                        <span className="smw-badge" data-stage-badge="" data-tone={row.active ? 'info' : 'warning'}>
                          {row.stageLabel}
                        </span>
                      )}
                    </span>
                  )}
                </div>

                {(showRowTargetBranch || row.extraChanges) && (
                  <div className="smw-meta">
                    {showRowTargetBranch && row.targetBranch && (
                      <code className="smw-code" title={row.targetBranch}>→ {row.targetBranch}</code>
                    )}
                    {row.extraChanges && <span>{t('wtAgentMergeExtraChangesKept')}</span>}
                  </div>
                )}

                {!row.sharedFailure && <MergeTimeline steps={row.progress} rounds={row.repairRounds} t={t}/>}
                {row.reasonText && <div className="smw-reason">{row.reasonText}</div>}
                {row.nextStepText && <div className="smw-next-step">{row.nextStepText}</div>}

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
                          <li key={path}><bdi><code>{path}</code></bdi></li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {showActions && (
                  <div
                    className="smw-row-actions"
                    {...(hasDecision ? {
                      'data-smart-merge-decision': row.decisionKind,
                      role: 'group',
                      'aria-label': `${row.title} — ${row.outcomeLabel ?? t('wtSmartMergeHeading')}`,
                    } : {})}
                  >
                    {orderedActions.inspectFirst && renderInspectBtn()}
                    {orderedActions.actions.map(action => (
                      <button
                        key={action}
                        type="button"
                        className="smw-action-btn"
                        data-emphasis={actionEmphasis(action)}
                        data-smart-merge-decision-action={action}
                        data-run-id={row.runId}
                        aria-busy={row.submittingAction === action}
                        disabled={rowBusy}
                        onClick={event => {
                          event?.stopPropagation?.();
                          if (rowBusy) return;
                          void controller.submitDecision(row, action);
                        }}
                      >
                        {actionLabel(action, row.submittingAction === action, t)}
                      </button>
                    ))}
                    {!orderedActions.inspectFirst && renderInspectBtn()}
                  </div>
                )}

                {row.notice && (
                  <div
                    className="smw-row-notice"
                    data-notice-kind={row.notice.kind}
                    data-tone={row.notice.tone}
                    {...liveRegionProps(isPrimary, row.notice.tone === 'error')}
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

export function SessionSmartMergeHistory({
  controller,
  t,
  variant = 'dock',
}: {
  controller: SessionSmartMergeController;
  t: Translate;
  variant?: SmartMergeSurfaceVariant;
}) {
  const [revertMessage, setRevertMessage] = React.useState('');
  async function historyAction(entry: SmartMergeHistoryEntry, action: 'revert' | 'restore_backups') {
    if (!controller.scopedSessionId || !entry.batchId || !entry.revertToken) return;
    const result = await requestSmartMergeDecision({ sessionId: controller.scopedSessionId, runId: entry.runId,
      batchId: entry.batchId, turn: entry.turn, decisionToken: entry.revertToken, action });
    setRevertMessage(result.ok ? '' : agentMergeReason(result.error, t));
    await observeLocalAgentRunsList(controller.scopedSessionId).refresh();
  }
  const closeBtnRef = React.useRef<HTMLButtonElement | null>(null);
  React.useEffect(() => {
    if (controller.historyOpen) {
      closeBtnRef.current?.focus();
    }
  }, [controller.historyOpen]);

  if (!controller.historyOpen) return null;
  const headingId = `${controller.historyId}-title`;

  return (
    <section
      id={controller.historyId}
      className="smw-section"
      data-smart-merge-history=""
      data-variant={variant}
      role="region"
      aria-labelledby={headingId}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          controller.closeHistory(true);
        }
      }}
    >
      <div className="smw-head">
        <div className="smw-head-main">
          <span id={headingId} className="smw-heading">{t('wtSmartMergeHistoryTitle')}</span>
          <span className="smw-counter">{controller.history.length}</span>
        </div>
        <div className="smw-head-controls">
          <button
            ref={closeBtnRef}
            type="button"
            className="smw-icon-btn"
            data-smart-merge-history-close=""
            aria-label={t('wtSmartMergeHistoryClose')}
            title={t('wtSmartMergeHistoryClose')}
            onClick={event => {
              event?.stopPropagation?.();
              controller.closeHistory(true);
            }}
          >
            <DismissIcon />
          </button>
        </div>
      </div>

      {revertMessage && <p role="status">{revertMessage}</p>}
      {controller.history.length === 0 ? (
        <p className="smw-empty">{t('wtSmartMergeHistoryEmpty')}</p>
      ) : (
        <ul className="smw-list">
          {controller.history.map(entry => (
            <li
              key={entry.runId}
              className="smw-row"
              data-run-id={entry.runId}
              data-history-category={entry.category}
              data-outcome={entry.outcome}
              data-verified={entry.verified ? 'true' : 'false'}
              data-actor-kind={entry.actorKind}
              data-tone={entry.tone}
            >
              <div className="smw-row-head">
                <span className="smw-row-dot" data-tone={entry.tone} aria-hidden />
                <span className="smw-title" title={entry.title}>{entry.title}</span>
                <span className="smw-badge" data-history-category={entry.category} data-tone={entry.tone}>
                  {entry.outcomeLabel}
                </span>
              </div>
              <div className="smw-meta">
                <span data-history-actor="">{entry.actorLabel}</span>
                {entry.targetBranch && (
                  <code className="smw-code" title={entry.targetBranch}>→ {entry.targetBranch}</code>
                )}
                {entry.commit && (
                  <code className="smw-code" data-history-commit="" title={entry.commit}>
                    {entry.commit.slice(0, 12)}
                  </code>
                )}
                {entry.inspectedCommit && <span>{t('wtSmartMergeInspectedCommit')} <code title={entry.inspectedCommit}>{entry.inspectedCommit.slice(0, 12)}</code></span>}
                {entry.outcome !== 'discarded' && (
                  <span>
                    {entry.cleanupState === 'removed' ? t('wtSmartMergeCleanedMeta') : t('wtSmartMergeKeptMeta')}
                    {entry.cleanupReason && <> · {entry.cleanupReason}</>}
                  </span>
                )}
              </div>
              {entry.batchSummary && <strong>{t('mergeBatch', entry.batchSummary)}{entry.batchSummary.spotChecks && <> · {t('mergeBatchSpotChecks', { count: entry.batchSummary.spotChecks })}</>}</strong>}
              {entry.reasonText && <div className="smw-reason" data-history-reason="">{entry.reasonText}</div>}
              {entry.attempt?.finishedAt && entry.progress && <MergeElapsed start={entry.attempt.startedAt} end={entry.attempt.finishedAt} t={t}/>}
              <MergeTimeline steps={entry.progress} rounds={entry.repairRounds} t={t}/>
              {entry.revertToken && entry.canRestoreBackups && <button type="button" onClick={() => void historyAction(entry, 'restore_backups')}>{t('restoreBackups')}</button>}
              {entry.revertToken && <button type="button" onClick={() => void historyAction(entry, 'revert')}>{t('mergeRevert')}</button>}
              {entry.evidenceText && <div className="smw-next-step">{entry.evidenceText}</div>}
              {entry.citations?.length ? <details><summary>{t('wtSmartMergeEvidenceLines', { count: entry.citations.length })}</summary>
                <ul>{entry.citations.map((e, i) => <li key={i}><code>{e.path}:{e.line}</code></li>)}</ul>
              </details> : null}
              {entry.canInspect && (
                <div className="smw-row-actions">
                  <button
                    type="button"
                    className="smw-action-btn"
                    data-emphasis="quiet"
                    data-smart-merge-history-inspect={entry.runId}
                    onClick={event => {
                      event?.stopPropagation?.();
                      openLocalAgentRunInSidebar(entry.runId);
                    }}
                  >
                    {t('wtOpenRun')}
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
