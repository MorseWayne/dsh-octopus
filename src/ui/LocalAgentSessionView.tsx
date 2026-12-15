import { isOpenCodeCode, isPaidZenModel, openCodeMessage } from '../core/opencode.ts';
import { ConflictFiles, WorktreeAgentMergeNotice, WorktreeMergeNotice, worktreeAgentMergeStyles } from './WorktreeMergeNotice.tsx';
import { OpenCodeSmartMergeEntry, SessionSmartMergeEntry } from './SessionSmartMergeControls.tsx';
import type { WorktreeConflictSummary, WorktreeMergePreflight } from '../core/local-agent-runs.ts';
import {
  agentMergeReason,
  getActiveWorktreeAction,
  isOpenCodeEditWorktree,
  needsOpenCodeSmartMerge,
  isSessionSmartMergeBusy,
  readWorktreeAgentMerge,
  releaseWorktreeAction,
  subscribeSessionSmartMerge,
  subscribeWorktreeAction,
  tryAcquireWorktreeAction,
} from './worktree-agent-merge.ts';
import { BUILTINS, isBuiltinId } from '../core/categories.ts';
import { executionLabel, phaseLabel, runDotState } from './octopus-labels.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import type { DelegatedApprovalPolicy } from '../core/agent-adapter.ts';
import * as React from 'react';
import {
  buildConflictResolutionPrompt,
  formatDiffAnnotationsPrompt,
  parseUnifiedDiff,
  type DiffAnnotation,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from '../core/diff-annotations.ts';
import {
  buildDiffFileTree,
  buildDiffFileViewModel,
  diffstatSegments,
  partitionDiffFiles,
  type DiffTreeNode,
} from '../core/diff-view-model.ts';
import {
  formatRunDuration,
  type LocalAgentImageAttachment,
  isLocalAgentRunLive,
  summarizeRunTokens,
  type LocalAgentDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentWorktreeInfo,
  type LocalAgentWorktreeMergeStrategy,
} from '../core/local-agent-runs.ts';
import {
  formatLocalAgentLabel,
  type LocalAgentId,
  type LocalAgentStatus,
} from '../core/local-agents.ts';
import {
  groupTranscriptEntries,
  type TranscriptStepGroup,
} from '../core/transcript-folding.ts';
import {
  discardLocalAgentWorktree,
  fetchLocalAgentDiff,
  fetchLocalAgentFileDiff,
  mergeLocalAgentWorktree,
  prepareLocalAgentWorktreeConflict,
  preflightLocalAgentWorktreeMerge,
  openLocalAgentRunInSidebar,
  parseLocalAgentRunAddress,
  useLocalAgentRunDetail,
} from './local-agent-runs-client.ts';
import { availableModelEfforts, openCodeAnonymous } from '../core/local-agents.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { openCodeAccess, openCodeModelDetail, suggestedHandoffTarget, useZenGrantExpiry } from './route-models.ts';
import { fetchLocalAgentStatuses } from './local-agent-status.ts';
import { useMergedLocalStatuses, useNativeContinuation } from './opencode-login-client.ts';
import { useRunDraft } from './run-drafts.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { ImageStrip, useImageAttachments } from './image-attachments.tsx';
import { MarkdownText, UserMessageBubble, DisclosureRow, TerminalBlock, StateDot, writeClipboard } from './dsh-primitives.tsx';
import type { Translate } from './settings-copy.ts';
import {
  readStoredBoolean,
  readStoredDiffMode,
  STORAGE_DIFF_HIDE_GENERATED,
  STORAGE_DIFF_WRAP,
  writeStoredBoolean,
  writeStoredDiffMode,
} from './workbench-layout.ts';
import { FileDiffLoadNotice, statusInitial, WorktreeDiffReviewer, type WorktreeFileDiffState } from './WorktreeDiffReviewer.tsx';

const SESSION_VIEW_STYLES = `
.dtr-sv {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: var(--dsh-content-font-size-body, 14px);
}
.dtr-sv-header {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-surface, transparent);
}
.dtr-sv-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dtr-sv-title {
  flex: 1;
  min-width: 0;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.oct-session .dtr-sv-top:has([data-smart-merge-open]),
.oct-session .dtr-sv-actions:has([data-smart-merge-open]) { flex-wrap: wrap; max-width: 100%; }
.oct-session .dtr-sv-top:has([data-smart-merge-open]) .dtr-sv-title { flex-basis: 8em; }
.dtr-sv .oct-routing-details { position: relative; }
.dtr-sv .oct-routing-details summary { cursor: pointer; white-space: nowrap; }
.dtr-sv .oct-routing-tray { position: absolute; z-index: 5; right: 0; top: 100%; min-width: 220px; max-width: min(340px, 80vw); padding: 12px; border: 1px solid var(--dsw-alias-border-l2, #888); border-radius: 8px; background: var(--dsw-alias-bg-surface, Canvas); box-shadow: 0 6px 20px rgba(0,0,0,.15); }
.dtr-sv .oct-routing-tray p { margin: 4px 0; }
.dtr-sv-scroll-wrap { position: relative; display: flex; flex: 1 1 auto; min-height: 0; }
.dtr-sv-scroll-wrap .dtr-sv-scroll-bottom { position: absolute; bottom: 12px; right: 24px; z-index: 2; border-radius: 50%; }
.dtr-sv-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: var(--dsw-radius-sm, 6px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.dtr-sv-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-sv-btn-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 40%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-sv-btn:disabled { opacity: 0.48; cursor: default; }
.dtr-sv-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
}
.dtr-sv-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
}
.dtr-sv-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dtr-sv-user-row {
  display: flex;
  justify-content: flex-end;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  margin: 0 auto;
}
.dtr-sv-copy { border: 0; background: transparent; color: var(--dsw-alias-label-tertiary, #888); cursor: pointer; padding: 4px; }
@media (hover: hover) { .dtr-sv-copy { opacity: 0; }
.dtr-sv-msg:hover .dtr-sv-copy, .dtr-sv-msg:focus-within .dtr-sv-copy, .dtr-sv-user-row:hover .dtr-sv-copy, .dtr-sv-user-row:focus-within .dtr-sv-copy { opacity: 1; }
}
.dtr-sv-copy:hover, .dtr-sv-copy:focus-visible { color: var(--dsw-alias-label-primary, inherit); }
.dtr-sv-images { display:flex; flex-wrap:wrap; gap:8px; margin:6px 0; }
.dtr-sv-image { position:relative; display:inline-flex; }
.dtr-sv-image img { display:block; width:64px; height:64px; object-fit:cover; border-radius:8px; }
.dtr-sv-image-preview { padding:0; border:0; background:transparent; cursor:pointer; }
.dtr-sv-image-remove { position:absolute; right:-5px; top:-5px; border:0; border-radius:50%; cursor:pointer; }
.dtr-sv-user-bubble {
  max-width: min(88%, 680px);
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.dtr-sv-user-toggle {
  display: inline-block;
  margin-top: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 11.5px;
  cursor: pointer;
}
.dtr-sv-user-toggle:hover { color: var(--dsw-alias-label-primary, inherit); }
.dtr-sv-stream {
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  margin: 0 auto;
}
.dtr-sv-status {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary, #888);
  padding: 1px 2px;
}
.dtr-sv-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-status[data-tone="warning"] { color: var(--dsw-alias-state-warn-label, #d29922); }
.dtr-sv-status[data-tone="success"] { color: var(--dsw-alias-label-secondary, inherit); }
.dtr-sv-status-detail {
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 11px;
  opacity: 0.78;
  word-break: break-all;
}
.dtr-sv-row {
  display: flex;
  flex-direction: column;
}
.dtr-sv-think-body {
  margin: 4px 0 6px 20px;
  padding: 6px 12px;
  border-left: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.dtr-sv-iocard {
  margin: 4px 0 6px 20px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.07));
  overflow: hidden;
}
.dtr-sv-iosec {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 12px;
  padding: 9px 13px;
  max-height: 220px;
  overflow-y: auto;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.dtr-sv-iosec + .dtr-sv-iosec {
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.2));
}
.dtr-sv-iolabel {
  color: var(--dsw-alias-label-caption, #888);
  user-select: none;
}
.dtr-sv-iotext {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-msg {
  padding: 4px 2px;
}
.dtr-sv-footer {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 16px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-surface, transparent);
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  display: inline-block;
  background: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-dot[data-state="ongoing"] {
  background: var(--dsw-alias-state-business-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 24%, transparent);
  animation: dtr-sv-pulse 1.6s ease-in-out infinite;
}
.dtr-sv-dot[data-state="done"] { background: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-dot[data-state="error"] { background: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-dot[data-state="warning"] { background: var(--dsw-alias-state-warn-label, #d29922); }
@keyframes dtr-sv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.dtr-sv-tabtitle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.dtr-sv-tabtitle-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-empty {
  padding: 28px 18px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  transition: transform 120ms ease;
}
.dtr-sv-chev[data-open="1"] { transform: rotate(90deg); }
.dtr-sv-wt-bar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent));
  font-size: 12px;
}
.dtr-sv-wt-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dtr-sv-wt-branch {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-sv-wt-stats {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-variant-numeric: tabular-nums;
}
.dtr-sv-add { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-del { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-wt-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dtr-sv-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary, #3b82f6));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  font-weight: 540;
}
.dtr-sv-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #2563eb));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  opacity: 0.92;
}
.dtr-sv-wt-msg {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-wt-msg[data-tone="error"] { color: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-sv-wt-msg[data-tone="warning"] { color: var(--dsw-alias-state-warn-label, #c48f36); }
.dtr-sv-wt-msg[data-tone="success"] { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-sv-diff-panel {
  max-height: 420px;
  overflow: auto;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.06));
}
.dtr-sv-diff-toolbar {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-size: 11.5px;
}
.dtr-sv-diff-files {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
}
.dtr-sv-diff-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  border: 0.5px solid transparent;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.dtr-sv-diff-file-chip:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));
}
.dtr-sv-diff-file-chip[data-active="1"] {
  border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.3));
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14));
}
.dtr-sv-diff-file-head {
  padding: 5px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08));
  font-weight: 600;
  font-size: 11px;
}
.dtr-sv-diff-code {
  margin: 0;
  padding: 0;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.48;
}
.dtr-sv-diff-line {
  display: flex;
  align-items: stretch;
  padding: 0 10px 0 4px;
  white-space: pre;
}
.dtr-sv-diff-line[data-annotatable="1"] {
  cursor: pointer;
}
.dtr-sv-diff-line[data-annotatable="1"]:hover {
  background-image: linear-gradient(color-mix(in srgb, currentColor 4%, transparent), color-mix(in srgb, currentColor 4%, transparent));
}
.dtr-sv-diff-gutter {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 56px;
  padding-right: 8px;
  color: var(--dsw-alias-label-caption, #888);
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.dtr-sv-diff-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  font-size: 11px;
  font-weight: 700;
  opacity: 0;
  color: var(--dsw-alias-state-business-primary, #58a6ff);
}
.dtr-sv-diff-line[data-annotatable="1"]:hover .dtr-sv-diff-plus {
  opacity: 1;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 16%, transparent);
}
.dtr-sv-diff-text {
  flex: 1 1 auto;
  min-width: 0;
}
.dtr-sv-diff-line[data-kind="add"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 12%, transparent);
}
.dtr-sv-diff-line[data-kind="del"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-sv-diff-line[data-kind="hunk"] {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 9%, transparent);
  color: var(--dsw-alias-state-business-primary, #58a6ff);
  padding-block: 2px;
}
.dtr-sv-note-box {
  margin: 4px 10px 6px 54px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3));
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-family: inherit;
  font-size: 12px;
  white-space: normal;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dtr-sv-note-card {
  margin: 3px 10px 5px 54px;
  padding: 6px 9px;
  border-left: 2.5px solid var(--dsw-alias-state-business-primary, #58a6ff);
  border-radius: 0 6px 6px 0;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #58a6ff) 8%, transparent);
  font-family: inherit;
  font-size: 12px;
  white-space: normal;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.dtr-sv-note-text {
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-primary, inherit);
  line-height: 1.45;
}
.dtr-sv-note-actions {
  display: inline-flex;
  gap: 6px;
  flex: none;
}
.dtr-sv-merge-panel {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-base, transparent);
}
.dtr-sv-merge-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}
.dtr-sv-merge-input {
  flex: 1 1 160px;
  min-width: 0;
  padding: 5px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  outline: none;
}
.dtr-sv-merge-input:focus {
  border-color: var(--dsw-alias-border-l3, rgba(128,128,128,.4));
}
.dtr-sv-select {
  max-width: 210px;
}
.dtr-sv-queue-strip {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.06));
  font-size: 12px;
}
.dtr-sv-queue-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, inherit);
  font-weight: 500;
}
.dtr-sv-queue-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 7px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base, rgba(128,128,128,.06));
}
.dtr-sv-queue-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-sv-composer-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
}
.dtr-sv-handoff-bar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16));
  background: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent));
  font-size: 12px;
}
.dtr-sv-handoff-approval {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-sv-stepgroup {
  border-left: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  padding-left: 6px;
}
.dtr-sv-stepgroup-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 0 4px 10px;
}
.dtr-sv-changes-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.04));
  font-size: 12px;
}
.dtr-sv-changes-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dtr-sv-composer {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  background: var(--dsw-alias-bg-surface, transparent);
}
.dtr-sv-composer-row {
  display: grid;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 760px);
  margin: 0 auto;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  border-radius: 16px;
  background: var(--dsw-alias-bg-surface, transparent);
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
}
.dtr-sv-composer-row .dtr-sv-textarea { grid-column: 1 / -1; width: 100%; box-sizing: border-box; }
.dtr-sv-composer-row:focus-within { border-color: var(--dsw-alias-border-l3, currentColor); }
.dtr-sv-composer-row .dtr-sv-textarea { border: 0; background: transparent; resize: none; }
.dtr-sv-composer-row .dtr-sv-composer-controls { grid-column: 1; min-width: 0; }
.dtr-sv-composer-row .dtr-sv-composer-actions { grid-column: 2; }
.dtr-sv-textarea {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 36px;
  max-height: 140px;
  padding: 7px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 1.48;
  resize: vertical;
  outline: none;
}
.dtr-sv-textarea:focus,
.dtr-sv-textarea:focus-visible {
  border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 32%, transparent));
  outline: none;
}
${worktreeAgentMergeStyles}
`;

function SendArrow() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg>;
}

function ExpandDiffIcon() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 8.8 7.2M6.5 13.5h-4v-4M2.5 13.5l4.7-4.7"/></svg>;
}

function ChevronSvg({ open }: { open: boolean }) {
  return (
    <span className="dtr-sv-chev" data-open={open ? '1' : '0'} aria-hidden>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
        <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function ThinkingRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'thinking' }>; t: Translate }) {
  const hasBody = item.text.trim().length > 0;
  const [open, setOpen] = React.useState(Boolean(item.streaming && hasBody));

  React.useEffect(() => {
    if (!item.streaming) return;
    if (hasBody) setOpen(true);
  }, [item.streaming, hasBody]);

  const title = item.title
    ?? (item.streaming ? t('localAgentsThinkingLive') : t('localAgentsThinkingDone'));
  return <DisclosureRow className="dtr-sv-row" icon={<StateDot state={item.streaming ? 'ongoing' : 'done'} />} title={title} open={open} expandable={hasBody} onToggle={() => setOpen(!open)} running={Boolean(item.streaming)} previewChevron expandOnRowClick collapsedContent={[item.text.split('\n')[0]?.slice(0, 90), item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined].filter(Boolean).join(' · ')}>
    <div className="dtr-sv-think-body">{item.text}</div>
  </DisclosureRow>;
}

function ToolItemRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'tool' }>; t: Translate }) {
  const expandable = Boolean(item.command || item.input || item.output);
  const [open, setOpen] = React.useState(item.status === 'failed');
  const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
  const labels = React.useMemo(() => {
    const zh = t('language') === 'zh';
    return { commandLine: (n: number) => zh ? `命令行 ${n}` : `Command line ${n}`, signal: (s: string) => s, exitCode: (n: number) => `exit ${n}`, noExitCode: zh ? '无退出码' : 'No exit code', running: zh ? '运行中' : 'Running', failed: zh ? '失败' : 'Failed', done: zh ? '完成' : 'Done', copy: t('localAgentsCopyMessage'), copied: t('localAgentsCopiedMessage'), noOutput: zh ? '无输出' : 'No output', collapseAria: zh ? '收起' : 'Collapse', collapse: zh ? '收起' : 'Collapse', expandAria: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines`, expand: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines` };
  }, [t]);
  return <DisclosureRow className="dtr-sv-row" icon={<StateDot state={dotState} />} title={item.title} open={open} expandable={expandable} onToggle={() => setOpen(!open)} running={item.status === 'running'} previewChevron expandOnRowClick collapsedContent={[item.summary, item.exitCode !== undefined ? `exit ${item.exitCode}` : undefined, item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined].filter(Boolean).join(' · ')}>
    {item.command ? <TerminalBlock command={item.command} output={item.output} exitCode={item.exitCode} running={item.status === 'running'} runStateDot={false} labels={labels} /> : <div className="dtr-sv-iocard">{item.input && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolInput')}</span><span className="dtr-sv-iotext">{item.input}</span></div>}{item.output && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolOutput')}</span><span className="dtr-sv-iotext">{item.output}</span></div>}{item.exitCode !== undefined && <span>exit {item.exitCode}</span>}{item.durationMs !== undefined && <span>{formatRunDuration(item.durationMs)}</span>}</div>}
  </DisclosureRow>;
}

function StepGroupRow({ group, t }: { group: TranscriptStepGroup; t: Translate }) {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null);
  const open = userExpanded !== null ? userExpanded : !group.defaultCollapsed;
  const detailParts: string[] = [];
  if (group.thinkingCount > 0) detailParts.push(t('localAgentsStepGroupThinking', { count: group.thinkingCount }));
  if (group.toolCount > 0) detailParts.push(t('localAgentsStepGroupTools', { count: group.toolCount }));
  if (group.failedToolCount > 0) detailParts.push(t('localAgentsStepGroupFailed', { count: group.failedToolCount }));
  const dotState = group.hasRunning ? 'ongoing' : group.failedToolCount > 0 ? 'warning' : 'done';
  return <DisclosureRow className="dtr-sv-stepgroup" icon={<StateDot state={dotState} />} title={t('localAgentsStepGroupSummary', { count: group.items.length, details: detailParts.join(' · ') })} open={open} expandable onToggle={() => setUserExpanded(!open)} running={group.hasRunning} previewChevron expandOnRowClick>
    <div className="dtr-sv-stepgroup-body">{group.items.map(step => step.kind === 'thinking' ? <ThinkingRow key={step.id} item={step} t={t} /> : <ToolItemRow key={step.id} item={step} t={t} />)}</div>
  </DisclosureRow>;
}

function MessageCopy({ text, t }: { text: string; t: Translate }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => { if (copied) { const timer = setTimeout(() => setCopied(false), 1000); return () => clearTimeout(timer); } }, [copied]);
  const label = t(copied ? 'localAgentsCopiedMessage' : 'localAgentsCopyMessage');
  return <button type="button" className="dtr-sv-copy" aria-label={label} title={label} onClick={() => { void writeClipboard(text).then(setCopied); }}>{copied ? '✓' : '⧉'}</button>;
}

function AssistantMessage({ text, streaming, t }: { text: string; streaming: boolean; t: Translate }) {
  const labels = React.useMemo(() => ({ code: { copyLabel: t('localAgentsCopyMessage'), copiedLabel: t('localAgentsCopiedMessage') }, footnotes: t('localAgentsFootnotes') }), [t]);
  return <div className="dtr-sv-msg"><MarkdownText text={text} streaming={streaming} labels={labels} /><MessageCopy text={text} t={t} /></div>;
}

function PromptBubble({ prompt, images = [], t, runId }: { prompt: string; images?: LocalAgentImageAttachment[] | undefined; t: Translate; runId?: string }) {
  const isLong = prompt.length > 320 || prompt.split('\n').length > 5;
  const [expanded, setExpanded] = React.useState(!isLong);
  const shown = expanded ? prompt : `${prompt.slice(0, 320).trimEnd()}…`;
  return (
    <div className="dtr-sv-user-row">
      <UserMessageBubble className="dtr-sv-user-bubble">
        {images.length > 0 && <ImageStrip images={images} t={t} {...(runId ? { runId } : {})} />}
        <div>{shown}</div>
        {isLong && (
          <button type="button" className="dtr-sv-user-toggle" onClick={() => setExpanded(v => !v)}>
            {expanded ? t('localAgentsCollapsePrompt') : t('localAgentsExpandPrompt')}
          </button>
        )}
        {prompt.trim() && <MessageCopy text={prompt} t={t} />}
      </UserMessageBubble>
    </div>
  );
}

export interface LocalAgentSidebarTabProps {
  t: Translate;
  useTabInfo: () => { tab: { contentId: string } };
}

export function LocalAgentSessionTabTitle({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  const { run } = useLocalAgentRunDetail(runId);
  const label = run?.sessionTitle || run?.description
    || (run?.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  return (
    <span className="dtr-sv-tabtitle">
      <span className="dtr-sv-dot" data-state={runDotState(run?.phase, run?.receipt)} />
      <span className="dtr-sv-tabtitle-text">{label}</span>
    </span>
  );
}

interface SharedWorktreeReview {
  sessionId: string | undefined;
  diffData: LocalAgentDiffResponse | null;
  parsedFiles: ParsedDiffFile[];
  fileDiffStates: Record<string, WorktreeFileDiffState>;
  loadFileDiff: (path: string, options?: { force?: boolean }) => Promise<void>;
  loadingDiff: boolean;
  loadDiff: () => Promise<void>;
  preflight: WorktreeMergePreflight | null;
  confirmAction: 'merge' | 'discard' | null;
  setConfirmAction: (action: 'merge' | 'discard' | null) => void;
  mergeStrategy: LocalAgentWorktreeMergeStrategy;
  setMergeStrategy: (strategy: LocalAgentWorktreeMergeStrategy) => void;
  commitMessage: string;
  setCommitMessage: (msg: string) => void;
  busyAction: 'merge' | 'discard' | 'resolve' | 'notes' | null;
  sessionSmartMerging: boolean;
  feedback: { tone: 'info' | 'success' | 'warning' | 'error'; text: string; conflict?: boolean; conflicts?: WorktreeConflictSummary } | null;
  annotations: DiffAnnotation[];
  saveAnnotation: (line: ParsedDiffLine, note: string, existingId: string | null) => void;
  deleteAnnotation: (id: string) => void;
  clearAnnotations: () => void;
  handleSendAnnotations: () => Promise<void>;
  handleMerge: () => Promise<void>;
  handleDiscard: () => Promise<void>;
  handleResolveConflict: () => Promise<void>;
  viewedFiles: ReadonlySet<string>;
  toggleViewed: (filePath: string) => void;
  diffMode: 'split' | 'unified';
  setDiffMode: (mode: 'split' | 'unified') => void;
  wrapLines: boolean;
  setWrapLines: (wrap: boolean) => void;
  ignoreWhitespace: boolean;
  setIgnoreWhitespace: (ignore: boolean) => void;
  hideGenerated: boolean;
  setHideGenerated: (hide: boolean) => void;
}

function useWorktreeReview({
  runId,
  sessionId,
  worktree,
  live,
  canViewDiff,
  canResume,
  t,
  onMutated,
  onSendFollowUp,
  onCloseViews,
}: {
  runId: string;
  sessionId?: string;
  worktree: LocalAgentWorktreeInfo | undefined;
  live: boolean;
  canViewDiff: boolean;
  canResume: boolean;
  t: Translate;
  onMutated: (run?: LocalAgentRunSnapshot) => void;
  onSendFollowUp: (prompt: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  onCloseViews: () => void;
}): SharedWorktreeReview {
  const [diffData, setDiffData] = React.useState<LocalAgentDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = React.useState(false);
  const reviewOnly = isOpenCodeEditWorktree(worktree);
  const manualMerge = !reviewOnly && !needsOpenCodeSmartMerge(worktree);
  const [confirmAction, setConfirmAction] = React.useState<'merge' | 'discard' | null>(null);
  const [mergeStrategy, setMergeStrategy] = React.useState<LocalAgentWorktreeMergeStrategy>('merge');
  const [preflight, setPreflight] = React.useState<WorktreeMergePreflight | null>(null);
  React.useEffect(() => {
    let current = true;
    setPreflight(null);
    if (confirmAction === 'merge' && !live && worktree?.status === 'active' && manualMerge) {
      void preflightLocalAgentWorktreeMerge(runId, mergeStrategy).then(result => {
        if (current) setPreflight(result.ok ? result.preflight : { status: 'error', message: result.error, filesChanged: 0, mainDirty: false });
      });
    }
    return () => { current = false; };
  }, [confirmAction, live, mergeStrategy, manualMerge, runId, worktree?.baselineCommit, worktree?.status]);
  const [commitMessage, setCommitMessage] = React.useState('');
  const [localBusyAction, setLocalBusyAction] = React.useState<'merge' | 'discard' | 'resolve' | 'notes' | null>(null);
  const sharedBusy = React.useSyncExternalStore(
    subscribeWorktreeAction,
    () => getActiveWorktreeAction(runId),
    () => getActiveWorktreeAction(runId),
  );
  const sessionSmartMerging = React.useSyncExternalStore(
    subscribeSessionSmartMerge,
    () => isSessionSmartMergeBusy(sessionId),
    () => isSessionSmartMergeBusy(sessionId),
  );
  const busyAction: SharedWorktreeReview['busyAction'] = localBusyAction
    ?? (sharedBusy === 'merge' || sharedBusy === 'discard' ? sharedBusy : null);
  const [feedback, setFeedback] = React.useState<SharedWorktreeReview['feedback']>(null);
  const [annotations, setAnnotations] = React.useState<DiffAnnotation[]>([]);
  const [viewedFiles, setViewedFiles] = React.useState<Set<string>>(() => new Set());
  const [diffMode, setDiffModeState] = React.useState<'split' | 'unified'>(() => readStoredDiffMode('split'));
  const [wrapLines, setWrapLinesState] = React.useState(() => readStoredBoolean(STORAGE_DIFF_WRAP, false));
  const [ignoreWhitespace, setIgnoreWhitespace] = React.useState(false);
  const [hideGenerated, setHideGeneratedState] = React.useState(() => readStoredBoolean(STORAGE_DIFF_HIDE_GENERATED, true));

  const setDiffMode = React.useCallback((mode: 'split' | 'unified') => {
    setDiffModeState(mode);
    writeStoredDiffMode(mode);
  }, []);

  const setWrapLines = React.useCallback((wrap: boolean) => {
    setWrapLinesState(wrap);
    writeStoredBoolean(STORAGE_DIFF_WRAP, wrap);
  }, []);

  const setHideGenerated = React.useCallback((hide: boolean) => {
    setHideGeneratedState(hide);
    writeStoredBoolean(STORAGE_DIFF_HIDE_GENERATED, hide);
  }, []);

  const toggleViewed = React.useCallback((filePath: string) => {
    setViewedFiles(prev => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  }, []);

  // Incomplete single-file proposals can be discarded, but have no verified diff.
  const wtStatus = canViewDiff ? worktree?.status : undefined;
  const generation = React.useRef(0);
  const controller = React.useRef<AbortController | null>(null);
  const states = React.useRef<Record<string, WorktreeFileDiffState>>(Object.create(null));
  const [fileDiffStates, setFileDiffStates] = React.useState(states.current);

  const loadDiff = React.useCallback(async () => {
    const current = ++generation.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    states.current = Object.create(null);
    setFileDiffStates(states.current);
    setDiffData(null);
    setLoadingDiff(wtStatus === 'active');
    if (wtStatus !== 'active') return;
    const res = await fetchLocalAgentDiff(runId, { mode: 'summary', signal: abort.signal });
    if (current !== generation.current) return;
    setLoadingDiff(false);
    if (res.ok) {
      setDiffData(res.diff);
    } else if (res.error !== 'aborted') {
      setFeedback({ tone: 'error', text: res.error });
    }
  }, [runId, worktree?.baselineCommit, wtStatus]);

  React.useEffect(() => {
    void loadDiff();
    return () => {
      generation.current++;
      controller.current?.abort();
    };
  }, [live, loadDiff]);

  React.useEffect(() => {
    setAnnotations([]);
    setViewedFiles(new Set());
  }, [runId]);

  const loadFileDiff = React.useCallback(async (path: string, options: { force?: boolean } = {}) => {
    const prior = states.current[path];
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || prior?.status === 'loading' || (prior?.status === 'loaded' && !options.force)) return;
    const current = generation.current;
    const update = (state: WorktreeFileDiffState) => {
      states.current = Object.assign(Object.create(null), states.current, { [path]: state });
      setFileDiffStates(states.current);
    };
    const forced = options.force === true;
    update({ status: 'loading', forced });
    const res = await fetchLocalAgentFileDiff(runId, path, { force: forced, signal });
    if (current !== generation.current) return;
    if (!res.ok || res.diff.missing) {
      update({ status: 'error', forced, error: res.ok ? (t('language') === 'zh' ? '文件已无改动或不存在。' : 'File changed or no longer exists.') : res.error });
      return;
    }
    const { binary, truncated, tooLarge, sizeBytes, diff } = res.diff;
    const parsed = parseUnifiedDiff(diff, path)[0];
    update({ status: 'loaded', binary, truncated, forced, ...(tooLarge ? { tooLarge } : {}),
      ...(parsed ? { parsed } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}) });
  }, [runId, t]);

  const parsedFiles = React.useMemo(
    () => (diffData?.diff ? parseUnifiedDiff(diffData.diff) : []),
    [diffData?.diff],
  );

  const saveAnnotation = React.useCallback((line: ParsedDiffLine, note: string, existingId: string | null) => {
    const trimmed = note.trim();
    if (!line.annotatable || !trimmed) return;
    const lineNum = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
    const side: 'new' | 'old' = line.kind === 'del' ? 'old' : 'new';
    const nextItem: DiffAnnotation = {
      id: existingId ?? `${line.id}-${Date.now()}`,
      file: line.file,
      ...(lineNum !== undefined ? { line: lineNum } : {}),
      side,
      code: line.text.replace(/^[+\- ]/, ''),
      note: trimmed,
    };
    setAnnotations(prev => (
      existingId
        ? prev.map(item => (item.id === existingId ? nextItem : item))
        : [...prev, nextItem]
    ));
  }, []);

  const deleteAnnotation = React.useCallback((id: string) => {
    setAnnotations(prev => prev.filter(item => item.id !== id));
  }, []);

  const clearAnnotations = React.useCallback(() => {
    setAnnotations([]);
  }, []);

  const handleMerge = React.useCallback(async () => {
    if (!worktree || !manualMerge || live || worktree.status !== 'active' || readWorktreeAgentMerge(worktree)?.status === 'processing' || isSessionSmartMergeBusy(sessionId)) return;
    if (!tryAcquireWorktreeAction(runId, 'merge')) {
      setFeedback({ tone: 'info', text: t('wtBusy') });
      return;
    }
    setLocalBusyAction('merge');
    setFeedback(null);
    try {
      const res = await mergeLocalAgentWorktree(runId, {
        strategy: mergeStrategy,
        ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
      });
      setConfirmAction(null);
      if (res.ok || res.alreadyMerged) {
        setFeedback({ tone: 'success', text: res.ok ? res.message : t('wtAlreadyMerged') });
        setDiffData(null);
        setAnnotations([]);
        setViewedFiles(new Set());
        onCloseViews();
        onMutated(res.run);
      } else {
        setFeedback({ tone: 'error', text: agentMergeReason(res.error, t), ...(res.conflicts ? { conflicts: res.conflicts } : {}), ...(res.conflict ? { conflict: true } : {}) });
      }
    } finally {
      setLocalBusyAction(null);
      releaseWorktreeAction(runId);
    }
  }, [commitMessage, live, mergeStrategy, onCloseViews, onMutated, manualMerge, runId, sessionId, t, worktree]);

  const handleDiscard = React.useCallback(async () => {
    if (!worktree || live || worktree.status !== 'active' || readWorktreeAgentMerge(worktree)?.status === 'processing' || isSessionSmartMergeBusy(sessionId)) return;
    if (!tryAcquireWorktreeAction(runId, 'discard')) {
      setFeedback({ tone: 'info', text: t('wtBusy') });
      return;
    }
    setLocalBusyAction('discard');
    setFeedback(null);
    try {
      const res = await discardLocalAgentWorktree(runId);
      setConfirmAction(null);
      if (res.ok) {
        setFeedback({ tone: 'info', text: `${t('localAgentsWorktreeDiscarded')}: ${worktree.branch}` });
        setDiffData(null);
        setAnnotations([]);
        setViewedFiles(new Set());
        onCloseViews();
        onMutated();
      } else {
        setFeedback({ tone: 'error', text: res.error });
      }
    } finally {
      setLocalBusyAction(null);
      releaseWorktreeAction(runId);
    }
  }, [live, onCloseViews, onMutated, runId, sessionId, t, worktree]);

  const handleResolveConflict = React.useCallback(async () => {
    if (!worktree || !manualMerge || !canResume || busyAction) return;
    setLocalBusyAction('resolve');
    const prepared = await prepareLocalAgentWorktreeConflict(runId);
    if (!prepared.ok) {
      setLocalBusyAction(null);
      setFeedback({ tone: 'error', text: prepared.error, conflict: true });
      return;
    }
    onMutated(prepared.run);
    if (prepared.alreadyClean) {
      setLocalBusyAction(null);
      setFeedback({ tone: 'success', text: t('wtReadyAgain') });
      return;
    }
    const prompt = buildConflictResolutionPrompt(worktree.branch, worktree.baseBranch, {
      hostPrepared: true, conflicts: prepared.conflicts, conflictMessages: prepared.conflictMessages,
    });
    const res = await onSendFollowUp(prompt);
    setLocalBusyAction(null);
    if (res.ok) {
      setFeedback({ tone: 'info', text: t('localAgentsWorktreeResolvingConflict') });
      onCloseViews();
    } else {
      setFeedback({ tone: 'error', text: res.error, conflict: true });
    }
  }, [busyAction, canResume, onMutated, onCloseViews, onSendFollowUp, manualMerge, runId, t, worktree]);

  const handleSendAnnotations = React.useCallback(async () => {
    if (!worktree || reviewOnly || !canResume || annotations.length === 0 || busyAction) return;
    const prompt = formatDiffAnnotationsPrompt(annotations, worktree.branch);
    if (!prompt) return;
    setLocalBusyAction('notes');
    const res = await onSendFollowUp(prompt);
    setLocalBusyAction(null);
    if (res.ok) {
      setAnnotations([]);
      onCloseViews();
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  }, [annotations, busyAction, canResume, onCloseViews, onSendFollowUp, reviewOnly, worktree]);

  return {
    sessionId,
    diffData,
    parsedFiles,
    fileDiffStates,
    loadFileDiff,
    loadingDiff,
    loadDiff,
    confirmAction: !manualMerge && confirmAction === 'merge' ? null : confirmAction,
    preflight,
    setConfirmAction,
    mergeStrategy,
    setMergeStrategy,
    commitMessage,
    setCommitMessage,
    busyAction,
    sessionSmartMerging,
    feedback,
    annotations,
    saveAnnotation,
    deleteAnnotation,
    clearAnnotations,
    handleSendAnnotations,
    handleMerge,
    handleDiscard,
    handleResolveConflict,
    viewedFiles,
    toggleViewed,
    diffMode,
    setDiffMode,
    wrapLines,
    setWrapLines,
    ignoreWhitespace,
    setIgnoreWhitespace,
    hideGenerated,
    setHideGenerated,
  };
}

function worktreeStatusLabel(worktree: LocalAgentWorktreeInfo, t: Translate): string {
  if (isOpenCodeEditWorktree(worktree)) {
    return worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : t('wtReviewOnlyLabel');
  }
  const outcome = readWorktreeAgentMerge(worktree)?.outcome;
  if (outcome === 'ai_covered') return t('wtSmartMergeOutcomeAiCovered');
  if (worktree.acknowledgedWithoutProof || outcome === 'acknowledged') return t('wtSmartMergeOutcomeAcknowledged');
  return worktree.status === 'merged'
    ? t('localAgentsWorktreeMerged')
    : worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : worktree.status === 'handed_off'
        ? t('localAgentsWorktreeHandedOff')
        : t('localAgentsWorktreeActive');
}

function worktreeSetupChips(worktree: LocalAgentWorktreeInfo, t: Translate): string[] {
  const setupChips: string[] = [];
  if (worktree.omittedDirtyFiles) setupChips.push(t('localAgentsWorktreeOmitted', { count: worktree.omittedDirtyFiles }));
  if (worktree.syncedDirtyFiles) setupChips.push(t('localAgentsWorktreeSynced', { count: worktree.syncedDirtyFiles }));
  if (worktree.setup?.linked.length) setupChips.push(`linked: ${worktree.setup.linked.join(', ')}`);
  if (worktree.setup?.copied.length) setupChips.push(`copied: ${worktree.setup.copied.join(', ')}`);
  if (worktree.setup?.setupRan) setupChips.push('setup');
  return setupChips;
}

/** Compact overview drawer rendered inside the workbench right sidebar; clicking expand or any file launches Full-Page Diff. */
function WorktreeInspectorOverview({
  runId,
  worktree,
  live,
  canResume,
  canViewDiff = true,
  t,
  review,
  onOpenFullDiff,
}: {
  runId: string;
  worktree: LocalAgentWorktreeInfo;
  live: boolean;
  canResume: boolean;
  canViewDiff?: boolean;
  t: Translate;
  review: SharedWorktreeReview;
  onOpenFullDiff: (file?: string | null) => void;
}) {
  const reviewOnly = isOpenCodeEditWorktree(worktree);
  const native = needsOpenCodeSmartMerge(worktree);
  const showDiffAction = canViewDiff && worktree.status === 'active';
  const [fileQuery, setFileQuery] = React.useState('');
  const [flatFiles, setFlatFiles] = React.useState(false);
  const [collapsedDirs, setCollapsedDirs] = React.useState<Record<string, boolean>>({});
  const allFiles = review.diffData?.files ?? [];
  const partitioned = React.useMemo(
    () => partitionDiffFiles(allFiles, review.hideGenerated),
    [allFiles, review.hideGenerated],
  );
  const totalAdd = partitioned.visible.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = partitioned.visible.reduce((sum, f) => sum + f.deletions, 0);
  const pips = diffstatSegments(totalAdd, totalDel);
  const filtered = React.useMemo(() => {
    const q = fileQuery.trim().toLocaleLowerCase();
    if (!q) return partitioned.visible;
    return partitioned.visible.filter(f => f.path.toLocaleLowerCase().includes(q));
  }, [partitioned.visible, fileQuery]);
  const treeNodes = React.useMemo(() => buildDiffFileTree(filtered), [filtered]);
  const setupChips = worktreeSetupChips(worktree, t);
  const agentMerge = readWorktreeAgentMerge(worktree);
  const processingAgentMerge = agentMerge?.status === 'processing';
  const viewedCount = partitioned.visible.filter(f => review.viewedFiles.has(f.path)).length;
  const isZh = t('language') === 'zh';

  const renderFileRow = (file: typeof allFiles[number], compactName: boolean, depth = 0) => {
    const noteCount = review.annotations.filter(a => a.file === file.path).length;
    const viewed = review.viewedFiles.has(file.path);
    const slash = file.path.lastIndexOf('/');
    const filename = slash >= 0 ? file.path.slice(slash + 1) : file.path;
    const directory = !compactName && slash >= 0 ? file.path.slice(0, slash) : '';
    return (
      <button
        key={file.path}
        type="button"
        className="oct-ins-file-row"
        data-viewed={viewed}
        style={depth > 0 ? { paddingLeft: 7 + depth * 12 } : undefined}
        title={file.path}
        onClick={() => onOpenFullDiff(file.path)}
      >
        <span className="oct-ins-status" data-status={file.status}>{statusInitial(file.status)}</span>
        <span className="dtr-sv-file-name">
          <strong>{filename}</strong>
          {directory && <span className="dtr-sv-file-dir"> {directory}</span>}
        </span>
        {noteCount > 0 && <span className="dtr-sv-pill">{noteCount}</span>}
        <span className="dtr-sv-file-counts">
          {file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}
          {file.deletions > 0 && <span className="dtr-sv-del">-{file.deletions}</span>}
        </span>
        {viewed && (
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="var(--oct-success, #3fb950)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.2 8.4 6.4 11.4 12.8 4.6" />
          </svg>
        )}
      </button>
    );
  };

  const renderTree = (nodes: readonly DiffTreeNode[], depth: number): React.ReactNode =>
    nodes.map(node => {
      if (node.kind === 'file') return renderFileRow(node.file, true, depth);
      const isOpen = fileQuery.trim() ? true : !collapsedDirs[node.path];
      return (
        <React.Fragment key={`ins-dir:${node.path}`}>
          <button
            type="button"
            className="oct-ins-dir-summary"
            style={{ paddingLeft: 6 + depth * 12, border: 0, background: 'transparent', width: '100%', textAlign: 'start', font: 'inherit' }}
            aria-expanded={isOpen}
            title={node.path}
            onClick={() => setCollapsedDirs(prev => ({ ...prev, [node.path]: isOpen }))}
          >
            <ChevronSvg open={isOpen} />
            <span className="dtr-sv-file-name">{node.name}</span>
            <span className="dtr-sv-file-dir">{node.fileCount}</span>
          </button>
          {isOpen && renderTree(node.children, depth + 1)}
        </React.Fragment>
      );
    });

  return (
    <div className="oct-ins-overview">
      <div className="oct-ins-card">
        <div className="oct-ins-branch-row">
          <span className="dtr-sv-pill">{worktreeStatusLabel(worktree, t)}</span>
          <span className="oct-ins-branch" title={worktree.path}>{worktree.branch}</span>
        </div>
        {setupChips.length > 0 && (
          <span className="dtr-sv-wt-msg" title={worktree.setup?.warnings?.join('\n') || setupChips.join(' · ')}>
            {setupChips.join(' · ')}
          </span>
        )}
        <WorktreeAgentMergeNotice worktree={worktree} t={t} />
        {worktree.status === 'active' && (
          <div className="oct-ins-stat-row">
            <span>
              {review.loadingDiff && !review.diffData
                ? t('localAgentsWorktreeLoadingDiff')
                : review.diffData?.hasChanges
                  ? t('localAgentsWorktreeFilesCount', { count: partitioned.visible.length })
                  : t('localAgentsWorktreeNoChanges')}
              {viewedCount > 0 && ` · ${viewedCount}/${partitioned.visible.length}`}
            </span>
            {(totalAdd > 0 || totalDel > 0) && (
              <span className="dtr-sv-wt-stats">
                {totalAdd > 0 && <span className="dtr-sv-add">+{totalAdd}</span>}
                {totalDel > 0 && <span className="dtr-sv-del">-{totalDel}</span>}
                <span className="oct-ins-pips" aria-hidden="true">
                  {pips.map((kind, i) => <span key={i} className="oct-ins-pip" data-kind={kind} />)}
                </span>
              </span>
            )}
          </div>
        )}
        {showDiffAction && (
          <button
            type="button"
            className="oct-ins-expand-btn"
            disabled={review.loadingDiff && !review.diffData}
            onClick={() => {
              onOpenFullDiff(null);
            }}
          >
            <ExpandDiffIcon />
            <span>{t('octopusExpandDiff')}</span>
          </button>
        )}
        {worktree.status === 'handed_off' && worktree.handedOffToRunId && (
          <button
            type="button"
            className="dtr-sv-btn dtr-sv-btn-primary"
            onClick={() => openWorkbench('tasks', worktree.handedOffToRunId!)}
          >
            {t('localAgentsWorktreeOpenHandoff')}
          </button>
        )}
        {!live && worktree.status === 'active' && review.confirmAction === null && (
          <div className="oct-ins-actions">
            {native ? <OpenCodeSmartMergeEntry runId={runId} sessionId={review.sessionId} t={t} className="dtr-sv-btn"/>
              : !reviewOnly && (
              <button
                type="button"
                className="dtr-sv-btn"
                disabled={review.busyAction !== null || processingAgentMerge || review.sessionSmartMerging || (review.diffData !== null && !review.diffData.hasChanges)}
                onClick={() => review.setConfirmAction('merge')}
              >
                {t('localAgentsWorktreeMerge')}
              </button>
            )}
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-danger"
              disabled={review.busyAction !== null || processingAgentMerge || review.sessionSmartMerging}
              onClick={() => review.setConfirmAction('discard')}
            >
              {t('localAgentsWorktreeDiscard')}
            </button>
          </div>
        )}
      </div>

      {!live && worktree.status === 'active' && review.confirmAction === 'discard' && (
        <div className="dtr-sv-merge-panel">
          <span className="dtr-sv-wt-msg" data-tone="error">
            {t('localAgentsWorktreeDiscard')}: <code>{worktree.branch}</code>
          </span>
          <div className="oct-ins-actions">
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-danger"
              disabled={review.busyAction !== null}
              onClick={() => { void review.handleDiscard(); }}
            >
              {t('localAgentsWorktreeConfirmDiscard')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={review.busyAction !== null}
              onClick={() => review.setConfirmAction(null)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
        </div>
      )}

      {!live && !reviewOnly && !native && worktree.status === 'active' && review.confirmAction === 'merge' && (
        <div className="dtr-sv-merge-panel">
          <WorktreeMergeNotice preview={review.preflight} t={t}/>
          <div className="dtr-sv-merge-row">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12 }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={review.mergeStrategy === 'merge'}
                onChange={() => review.setMergeStrategy('merge')}
              />
              {t('localAgentsWorktreeMergeStrategyMerge')}
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12 }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={review.mergeStrategy === 'squash'}
                onChange={() => review.setMergeStrategy('squash')}
              />
              {t('localAgentsWorktreeMergeStrategySquash')}
            </label>
          </div>
          <input
            type="text"
            className="dtr-sv-merge-input"
            value={review.commitMessage}
            disabled={review.busyAction !== null}
            placeholder={t('localAgentsWorktreeCommitPlaceholder')}
            onChange={e => review.setCommitMessage(e.currentTarget.value)}
          />
          <div className="oct-ins-actions">
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={review.busyAction !== null}
              onClick={() => { void review.handleMerge(); }}
            >
              {t('localAgentsWorktreeConfirmMerge')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={review.busyAction !== null}
              onClick={() => review.setConfirmAction(null)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
        </div>
      )}

      {!reviewOnly && review.annotations.length > 0 && (
        <div className="oct-ins-notes-bar">
          <span>
            {isZh
              ? `已暂存 ${review.annotations.length} 条行内批注`
              : `${review.annotations.length} draft review ${review.annotations.length === 1 ? 'note' : 'notes'}`}
          </span>
          <div className="oct-ins-actions">
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={!canResume || live || review.busyAction !== null}
              onClick={() => { void review.handleSendAnnotations(); }}
            >
              {review.busyAction === 'notes'
                ? t('localAgentsDiffSendingNotes')
                : review.annotations.length === 1
                  ? t('localAgentsDiffSendNotesSingle')
                  : t('localAgentsDiffSendNotes', { count: review.annotations.length })}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={review.busyAction !== null}
              onClick={review.clearAnnotations}
            >
              {t('localAgentsDiffClearNotes')}
            </button>
          </div>
        </div>
      )}

      {review.feedback && (
        <div className="dtr-sv-merge-panel">
          <div className="dtr-sv-wt-msg" role={review.feedback.tone === 'error' ? 'alert' : 'status'} data-tone={review.feedback.tone}>{review.feedback.conflicts ? <ConflictFiles conflicts={review.feedback.conflicts} t={t}/> : review.feedback.text}</div>
          {review.feedback.conflict && !reviewOnly && !native && canResume && !live && worktree.status === 'active' && (
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={review.busyAction !== null}
              onClick={() => { void review.handleResolveConflict(); }}
            >
              {review.busyAction === 'resolve'
                ? t('localAgentsWorktreeResolvingConflict')
                : t('localAgentsWorktreeResolveConflict')}
            </button>
          )}
        </div>
      )}

      {worktree.status === 'active' && allFiles.length > 0 && (
        <div className="oct-ins-files">
          <label className="oct-search">
            <input
              type="text"
              value={fileQuery}
              onChange={e => setFileQuery(e.currentTarget.value)}
              placeholder={t('octopusSearchFiles')}
              aria-label={t('octopusSearchFiles')}
            />
            {fileQuery && (
              <button type="button" aria-label={t('octopusClearSearch')} onClick={() => setFileQuery('')}>×</button>
            )}
          </label>
          {partitioned.generatedCount > 0 && (
            <button
              type="button"
              className="oct-ins-gen-btn"
              aria-pressed={review.hideGenerated}
              onClick={() => review.setHideGenerated(!review.hideGenerated)}
            >
              <span>
                {review.hideGenerated
                  ? t('octopusShowGenerated', { count: partitioned.hiddenGeneratedCount })
                  : t('octopusHideGenerated', { count: partitioned.generatedCount })}
              </span>
            </button>
          )}
          {filtered.length > 6 && (
            <button
              type="button"
              className="oct-ins-gen-btn"
              aria-pressed={flatFiles}
              onClick={() => setFlatFiles(v => !v)}
            >
              <span>{t(flatFiles ? 'octopusGroupedFiles' : 'octopusFlatFiles')}</span>
            </button>
          )}
          <div className="oct-ins-file-list">
            {filtered.length === 0 ? (
              <p className="oct-inspector-empty">
                {partitioned.hiddenGeneratedCount > 0 && !fileQuery
                  ? t('octopusShowGenerated', { count: partitioned.hiddenGeneratedCount })
                  : t('octopusNoFiles')}
              </p>
            ) : flatFiles || filtered.length <= 5 ? (
              filtered.map(file => renderFileRow(file, false))
            ) : (
              renderTree(treeNodes, 0)
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Inline compact worktree panel for standalone narrow right-sidebar tabs outside OctopusWorkbench. */
function WorktreePanel({
  runId,
  worktree,
  live,
  canResume,
  canViewDiff = true,
  t,
  review,
  diffOpen,
  onDiffOpenChange,
  selectedFile,
  onSelectedFileChange,
}: {
  runId: string;
  worktree: LocalAgentWorktreeInfo;
  live: boolean;
  canResume: boolean;
  canViewDiff?: boolean;
  t: Translate;
  review: SharedWorktreeReview;
  diffOpen: boolean;
  onDiffOpenChange: (open: boolean) => void;
  selectedFile: string | null;
  onSelectedFileChange: (file: string | null) => void;
}) {
  const reviewOnly = isOpenCodeEditWorktree(worktree);
  const native = needsOpenCodeSmartMerge(worktree);
  const showDiffAction = canViewDiff && worktree.status === 'active';
  const [editingLine, setEditingLine] = React.useState<ParsedDiffLine | null>(null);
  const [editingNoteId, setEditingNoteId] = React.useState<string | null>(null);
  const [noteDraft, setNoteDraft] = React.useState('');

  const { diffData, parsedFiles, fileDiffStates, loadFileDiff, loadingDiff, annotations } = review;
  const summary = diffData?.mode === 'summary';
  React.useEffect(() => {
    if (summary && diffOpen && selectedFile) void loadFileDiff(selectedFile);
  }, [summary, diffData, diffOpen, selectedFile, loadFileDiff]);
  const visibleMetas = React.useMemo(() => {
    const all = diffData?.files ?? [];
    return selectedFile ? all.filter(f => f.path === selectedFile) : all;
  }, [diffData?.files, selectedFile]);
  const parsedMap = React.useMemo(() => new Map(parsedFiles.map(f => [f.path, f])), [parsedFiles]);
  const viewModels = React.useMemo(
    () => visibleMetas.map(meta => buildDiffFileViewModel(meta, fileDiffStates[meta.path]?.parsed ?? parsedMap.get(meta.path))),
    [visibleMetas, fileDiffStates, parsedMap],
  );

  const totalAdd = diffData ? diffData.files.reduce((sum, f) => sum + f.additions, 0) : 0;
  const totalDel = diffData ? diffData.files.reduce((sum, f) => sum + f.deletions, 0) : 0;
  const setupChips = worktreeSetupChips(worktree, t);
  const agentMerge = readWorktreeAgentMerge(worktree);
  const processingAgentMerge = agentMerge?.status === 'processing';

  const openEditorForLine = (line: ParsedDiffLine, existing?: DiffAnnotation) => {
    if (reviewOnly || !line.annotatable) return;
    setEditingLine(line);
    setEditingNoteId(existing?.id ?? null);
    setNoteDraft(existing?.note ?? '');
  };

  const saveCurrentNote = () => {
    if (!editingLine || !noteDraft.trim()) return;
    review.saveAnnotation(editingLine, noteDraft, editingNoteId);
    setEditingLine(null);
    setEditingNoteId(null);
    setNoteDraft('');
  };

  return (
    <div className="dtr-sv-wt-bar">
      <div className="dtr-sv-wt-row">
        <span className="dtr-sv-pill">{worktreeStatusLabel(worktree, t)}</span>
        <span className="dtr-sv-wt-branch" title={worktree.path}>{worktree.branch}</span>
        {setupChips.length > 0 && (
          <span className="dtr-sv-pill" title={worktree.setup?.warnings?.join('\n') || setupChips.join(' · ')}>
            {setupChips.join(' · ')}
          </span>
        )}
        {worktree.status === 'active' && diffData && (
          <span className="dtr-sv-wt-stats">
            <span>{diffData.hasChanges ? t('localAgentsWorktreeFilesCount', { count: diffData.files.length }) : t('localAgentsWorktreeNoChanges')}</span>
            {totalAdd > 0 && <span className="dtr-sv-add">+{totalAdd}</span>}
            {totalDel > 0 && <span className="dtr-sv-del">-{totalDel}</span>}
          </span>
        )}
        {worktree.status === 'handed_off' && worktree.handedOffToRunId && (
          <div className="dtr-sv-wt-actions">
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              onClick={() => openLocalAgentRunInSidebar(worktree.handedOffToRunId!)}
            >
              {t('localAgentsWorktreeOpenHandoff')}
            </button>
          </div>
        )}
        {worktree.status === 'active' && (
          <div className="dtr-sv-wt-actions">
            {showDiffAction && (
              <button
                type="button"
                className="dtr-sv-btn"
                disabled={loadingDiff}
                onClick={() => {
                  onDiffOpenChange(!diffOpen);
                }}
              >
                {loadingDiff
                  ? t('localAgentsWorktreeLoadingDiff')
                  : diffOpen
                    ? t('localAgentsWorktreeHideDiff')
                    : t('localAgentsWorktreeShowDiff')}
              </button>
            )}
            {!live && review.confirmAction === 'discard' ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={review.busyAction !== null}
                  onClick={() => { void review.handleDiscard(); }}
                >
                  {t('localAgentsWorktreeConfirmDiscard')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn"
                  disabled={review.busyAction !== null}
                  onClick={() => review.setConfirmAction(null)}
                >
                  {t('localAgentsWorktreeCancel')}
                </button>
              </>
            ) : !live && (reviewOnly || review.confirmAction !== 'merge') ? (
              <>
                {native ? <OpenCodeSmartMergeEntry runId={runId} sessionId={review.sessionId} t={t} className="dtr-sv-btn dtr-sv-btn-primary"/>
                  : !reviewOnly && (
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={review.busyAction !== null || processingAgentMerge || review.sessionSmartMerging || (diffData !== null && !diffData.hasChanges)}
                    onClick={() => review.setConfirmAction('merge')}
                  >
                    {t('localAgentsWorktreeMerge')}
                  </button>
                )}
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={review.busyAction !== null || processingAgentMerge || review.sessionSmartMerging}
                  onClick={() => review.setConfirmAction('discard')}
                >
                  {t('localAgentsWorktreeDiscard')}
                </button>
              </>
            ) : null}
          </div>
        )}
      </div>

      <WorktreeAgentMergeNotice worktree={worktree} t={t} />

      {!live && !reviewOnly && !native && worktree.status === 'active' && review.confirmAction === 'merge' && (
        <div className="dtr-sv-merge-panel">
          <WorktreeMergeNotice preview={review.preflight} t={t}/>
          <div className="dtr-sv-merge-row">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={review.mergeStrategy === 'merge'}
                onChange={() => review.setMergeStrategy('merge')}
              />
              {t('localAgentsWorktreeMergeStrategyMerge')}
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={review.mergeStrategy === 'squash'}
                onChange={() => review.setMergeStrategy('squash')}
              />
              {t('localAgentsWorktreeMergeStrategySquash')}
            </label>
          </div>
          <div className="dtr-sv-merge-row">
            <input
              type="text"
              className="dtr-sv-merge-input"
              value={review.commitMessage}
              disabled={review.busyAction !== null}
              placeholder={t('localAgentsWorktreeCommitPlaceholder')}
              onChange={e => review.setCommitMessage(e.currentTarget.value)}
            />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={review.busyAction !== null}
              onClick={() => { void review.handleMerge(); }}
            >
              {t('localAgentsWorktreeConfirmMerge')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={review.busyAction !== null}
              onClick={() => review.setConfirmAction(null)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
        </div>
      )}

      {review.feedback && (
        <div className="dtr-sv-wt-row">
          <div className="dtr-sv-wt-msg" role={review.feedback.tone === 'error' ? 'alert' : 'status'} data-tone={review.feedback.tone} style={{ flex: '1 1 auto' }}>
            {review.feedback.conflicts ? <ConflictFiles conflicts={review.feedback.conflicts} t={t}/> : review.feedback.text}
          </div>
          {review.feedback.conflict && !reviewOnly && !native && canResume && !live && worktree.status === 'active' && (
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={review.busyAction !== null}
              onClick={() => { void review.handleResolveConflict(); }}
            >
              {review.busyAction === 'resolve'
                ? t('localAgentsWorktreeResolvingConflict')
                : t('localAgentsWorktreeResolveConflict')}
            </button>
          )}
        </div>
      )}

      {canViewDiff && diffOpen && diffData && (
        <div className="dtr-sv-diff-panel">
          {!reviewOnly && diffData.hasChanges && (
            <div className="dtr-sv-diff-toolbar">
              <span style={{ color: 'var(--dsw-alias-label-tertiary, #888)' }}>
                {t('localAgentsDiffAnnotateHint')}
              </span>
              {annotations.length > 0 && (
                <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={!canResume || live || review.busyAction !== null}
                    onClick={() => { void review.handleSendAnnotations(); }}
                  >
                    {review.busyAction === 'notes'
                      ? t('localAgentsDiffSendingNotes')
                      : annotations.length === 1
                        ? t('localAgentsDiffSendNotesSingle')
                        : t('localAgentsDiffSendNotes', { count: annotations.length })}
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={review.busyAction !== null}
                    onClick={() => {
                      review.clearAnnotations();
                      setEditingLine(null);
                      setEditingNoteId(null);
                      setNoteDraft('');
                    }}
                  >
                    {t('localAgentsDiffClearNotes')}
                  </button>
                </div>
              )}
            </div>
          )}

          {diffData.files.length > 0 && (
            <div className="dtr-sv-diff-files">
              <button
                type="button"
                className="dtr-sv-diff-file-chip"
                data-active={selectedFile === null ? '1' : '0'}
                onClick={() => onSelectedFileChange(null)}
              >
                {t('localAgentsDiffAllFiles')} ({diffData.files.length})
              </button>
              {diffData.files.map(file => (
                <button
                  key={file.path}
                  type="button"
                  className="dtr-sv-diff-file-chip"
                  data-active={selectedFile === file.path ? '1' : '0'}
                  onClick={() => onSelectedFileChange(selectedFile === file.path ? null : file.path)}
                >
                  <span>[{statusInitial(file.status)}]</span>
                  <span>{file.path}</span>
                  {file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}
                  {file.deletions > 0 && <span className="dtr-sv-del">-{file.deletions}</span>}
                </button>
              ))}
            </div>
          )}

          {viewModels.length > 0 ? (
            <div className="dtr-sv-diff-code">
              {viewModels.map(vm => (
                <React.Fragment key={vm.path}>
                  <div className="dtr-sv-diff-file-head">{vm.path}</div>
                  {summary && <FileDiffLoadNotice compact file={vm.meta} state={fileDiffStates[vm.path]} isZh={t('language') === 'zh'}
                    onRequest={force => { void loadFileDiff(vm.path, { force: !!force }); }} />}
                  {vm.unifiedRows.map(row => {
                    if (row.kind === 'hunk') {
                      return (
                        <div key={row.id} className="dtr-sv-diff-line" data-kind="hunk">
                          <span className="dtr-sv-diff-text">{row.rangeText} {row.contextText}</span>
                        </div>
                      );
                    }
                    if (row.kind === 'notice') {
                      return (
                        <div key={row.id} className="dtr-sv-wt-msg" style={{ padding: '2px 10px' }}>{row.text}</div>
                      );
                    }
                    const { line } = row;
                    const attachedNotes = line.raw.annotatable
                      ? annotations.filter(a => a.file === line.raw.file && a.line === line.anchorLine && a.side === line.side)
                      : [];
                    const isEditing = editingLine?.id === line.raw.id;
                    return (
                      <React.Fragment key={row.id}>
                        <div
                          className="dtr-sv-diff-line"
                          data-kind={line.kind}
                          data-annotatable={!reviewOnly && line.raw.annotatable ? '1' : '0'}
                          title={!reviewOnly && line.raw.annotatable ? t('localAgentsDiffAddNote') : undefined}
                          onClick={() => { if (!reviewOnly && line.raw.annotatable) openEditorForLine(line.raw); }}
                        >
                          <span className="dtr-sv-diff-gutter">
                            <span className="dtr-sv-diff-plus">{!reviewOnly && line.raw.annotatable ? '+' : ''}</span>
                            <span>{line.oldLine ?? ''}</span>
                            <span>{line.newLine ?? ''}</span>
                          </span>
                          <span className="dtr-sv-diff-text">{line.content || ' '}</span>
                        </div>
                        {attachedNotes.map(note => (
                          <div key={note.id} className="dtr-sv-note-card">
                            <div className="dtr-sv-note-text">{note.note}</div>
                            <div className="dtr-sv-note-actions">
                              <button type="button" className="dtr-sv-btn" onClick={() => openEditorForLine(line.raw, note)}>
                                {t('localAgentsDiffEditNote')}
                              </button>
                              <button type="button" className="dtr-sv-btn dtr-sv-btn-danger" onClick={() => review.deleteAnnotation(note.id)}>
                                {t('localAgentsDiffDeleteNote')}
                              </button>
                            </div>
                          </div>
                        ))}
                        {isEditing && (
                          <div className="dtr-sv-note-box">
                            <textarea
                              className="dtr-sv-textarea"
                              rows={2}
                              autoFocus
                              value={noteDraft}
                              placeholder={t('localAgentsDiffNotePlaceholder')}
                              onChange={e => setNoteDraft(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  saveCurrentNote();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setEditingLine(null);
                                  setEditingNoteId(null);
                                  setNoteDraft('');
                                }
                              }}
                            />
                            <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                              <button type="button" className="dtr-sv-btn dtr-sv-btn-primary" disabled={!noteDraft.trim()} onClick={saveCurrentNote}>
                                {t('localAgentsDiffSaveNote')}
                              </button>
                              <button type="button" className="dtr-sv-btn" onClick={() => { setEditingLine(null); setEditingNoteId(null); setNoteDraft(''); }}>
                                {t('localAgentsWorktreeCancel')}
                              </button>
                            </div>
                          </div>
                        )}
                      </React.Fragment>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          ) : (
            <div className="dtr-sv-wt-msg" style={{ padding: '8px 10px' }}>{t('localAgentsWorktreeNoChanges')}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function LocalAgentSessionView({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  if (!runId) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }
  // Key by runId so tab reuse never leaks scroll pin, stopping, composer, or diff state across runs.
  const initialDiffOpen = new URL(tab.contentId).searchParams.get('view') === 'diff';
  return <LocalAgentSessionInner key={tab.contentId} runId={runId} initialDiffOpen={initialDiffOpen} t={t} />;
}

export interface LocalAgentSessionInnerProps {
  runId: string;
  initialDiffOpen?: boolean;
  t: Translate;
  workbench?: boolean;
  onRequestDelete?: (run: LocalAgentRunSnapshot) => void;
  parentSessionTitle?: string | undefined;
  fullDiffOpen?: boolean;
  fullDiffFocusFile?: string | null;
  onOpenFullDiff?: (file?: string | null) => void;
  onCloseFullDiff?: () => void;
  onFullDiffFocusHandled?: () => void;
}

function ensureSessionViewStyles(): boolean {
  if (typeof document === 'undefined' || !document.head) return false;
  if (!document.getElementById('dtr-session-view-styles')) {
    const el = document.createElement('style');
    el.id = 'dtr-session-view-styles';
    el.textContent = SESSION_VIEW_STYLES;
    document.head.appendChild(el);
  }
  return true;
}

const SessionTranscriptList = React.memo(function SessionTranscriptList({
  groupedEntries,
  runId,
  live,
  hasMessageInTranscript,
  fallbackResponse,
  t,
}: {
  groupedEntries: ReturnType<typeof groupTranscriptEntries>;
  runId: string;
  live: boolean;
  hasMessageInTranscript: boolean;
  fallbackResponse?: string | undefined;
  t: Translate;
}) {
  return (
    <>
      {groupedEntries.map(entry => {
        if (entry.kind === 'step-group') {
          return <StepGroupRow key={entry.id} group={entry} t={t} />;
        }
        const item = entry.item;
        if (item.kind === 'user') {
          return <PromptBubble key={item.id} prompt={item.text} images={item.images} runId={runId} t={t} />;
        }
        if (item.kind === 'status') {
          return (
            <div key={item.id} className="dtr-sv-status" data-tone={item.tone ?? 'neutral'}>
              <span>▸ {item.title}</span>
              {item.detail && <span className="dtr-sv-status-detail">
                {isOpenCodeCode(item.code) ? openCodeMessage(item.code, t('language') === 'zh') : item.detail}
              </span>}
            </div>
          );
        }
        if (item.kind === 'thinking') {
          return <ThinkingRow key={item.id} item={item} t={t} />;
        }
        if (item.kind === 'tool') {
          return <ToolItemRow key={item.id} item={item} t={t} />;
        }
        return (
          <AssistantMessage key={item.id} text={item.text} streaming={Boolean(item.streaming && live)} t={t} />
        );
      })}

      {!hasMessageInTranscript && fallbackResponse && (
        <AssistantMessage text={fallbackResponse} streaming={false} t={t} />
      )}
    </>
  );
});

const LiveDuration = React.memo(function LiveDuration({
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
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const elapsedMs = durationMs ?? Math.max(0, (finishedAt ?? now) - startedAt);
  return <>{formatRunDuration(elapsedMs)}</>;
});

let cachedSessionStatuses: { agents: LocalAgentStatus[]; at: number } | undefined;
const SESSION_STATUS_CACHE_MS = 30_000;

export function LocalAgentSessionInner({
  runId,
  initialDiffOpen = false,
  t,
  workbench = false,
  onRequestDelete,
  parentSessionTitle,
  fullDiffOpen = false,
  fullDiffFocusFile = null,
  onOpenFullDiff,
  onCloseFullDiff,
  onFullDiffFocusHandled,
}: LocalAgentSessionInnerProps) {
  const stylesMounted = ensureSessionViewStyles();
  const { run, loading, notFound, error, refresh, cancel, resume, queueAction, handoff } = useLocalAgentRunDetail(runId);
  const [stopping, setStopping] = React.useState(false);
  const { draft, setDraft, sendDraft, pending, error: draftError } = useRunDraft(runId);
  const [steeringQueued, setSteeringQueued] = React.useState(false);
  const sending = pending === 'send';
  const openCode = run?.agent === 'opencode';
  const steering = pending === 'steer' || steeringQueued;
  const draftInputRef = React.useRef<HTMLTextAreaElement | null>(null);
  React.useLayoutEffect(() => {
    const node = draftInputRef.current;
    if (!node) return;
    node.style.height = 'auto';
    if (draft) node.style.height = `${node.scrollHeight}px`;
  }, [draft]);
  const { images, imageError, readingImages, addImages, onPaste, onDrop, clear: clearImages, remove: removeImage } = useImageAttachments(openCode || sending || steering);
  const [showScrollBottom, setShowScrollBottom] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [resumeError, setResumeError] = React.useState<string | null>(null);
  const [rawAgentStatuses, setRawAgentStatuses] = React.useState<LocalAgentStatus[]>(() =>
    cachedSessionStatuses && Date.now() - cachedSessionStatuses.at < SESSION_STATUS_CACHE_MS
      ? cachedSessionStatuses.agents
      : [],
  );
  const savedOpenCodeEnabled = rawAgentStatuses.find(s => s.id === 'opencode')?.enabled;
  const { agents: mergedStatuses, loginState, sameOrigin } = useMergedLocalStatuses(rawAgentStatuses, savedOpenCodeEnabled);
  const agentStatuses = mergedStatuses ?? rawAgentStatuses;
  const [selectedModel, setSelectedModel] = React.useState('');
  const [paidResume, setPaidResume] = React.useState<{ runId: string; accountId: string; model: string; turn: number }>();
  const [selectedEffort, setSelectedEffort] = React.useState('');
  const [handoffOpen, setHandoffOpen] = React.useState(false);
  const [handoffTarget, setHandoffTarget] = React.useState<LocalAgentId>('');
  const [handoffModel, setHandoffModel] = React.useState('');
  const [handoffAccount, setHandoffAccount] = React.useState('');
  const [handoffEffort, setHandoffEffort] = React.useState('');
  const [handoffApproval, setHandoffApproval] = React.useState<DelegatedApprovalPolicy | ''>('');
  const [handoffShareWorktree, setHandoffShareWorktree] = React.useState(false);
  const [handoffNote, setHandoffNote] = React.useState('');
  const [handoffBusy, setHandoffBusy] = React.useState(false);
  const [handoffError, setHandoffError] = React.useState<string | null>(null);
  const [diffOpen, setDiffOpen] = React.useState(initialDiffOpen);
  const [selectedDiffFile, setSelectedDiffFile] = React.useState<string | null>(null);
  const [inspectorChoice, setInspectorChoice] = React.useState<boolean | null>(null);
  const inspectorOpen = inspectorChoice ?? (run?.worktree?.status === 'active');
  React.useEffect(() => { setInspectorChoice(null); }, [runId]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);

  const live = run ? isLocalAgentRunLive(run.phase) : false;
  const reviewOnlyWorktree = isOpenCodeEditWorktree(run?.worktree);
  const directOpenCode = openCode && !run?.evidence?.openCodeGrant?.nativeLogin && !run?.worktree &&
    (run?.evidence?.writeBoundary === 'workspace-write' || (!run?.evidence?.writeBoundary && run?.readOnly === false));
  const nativeOpenCodeRun = openCode && run?.evidence?.openCodeGrant?.nativeLogin === true;
  const nativeAllowed = sameOrigin && !!run?.model && !!loginState.status?.models.includes(run.model);
  const canSteer = !openCode || (nativeOpenCodeRun && nativeAllowed && run?.phase === 'running' &&
    run.evidence?.openCodeGrant?.liveSteer === true);
  const nativeBound = useNativeContinuation(nativeOpenCodeRun && nativeAllowed && run?.canResume && !live
    ? loginState.status : undefined, runId, run?.turns);
  const effectiveCanResume = Boolean(run?.canResume) && !reviewOnlyWorktree && !directOpenCode &&
    (!nativeOpenCodeRun || (nativeBound && run?.phase === 'completed' && !!run.threadId && run.threadId === run.evidence?.threadId));
  const canViewWorktreeDiff = !reviewOnlyWorktree || run?.phase === 'completed';

  const sendReviewFollowUp = React.useCallback(async (promptText: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (isOpenCodeEditWorktree(run?.worktree)) return { ok: false, error: t('wtReviewOnlyLabel') };
    pinnedRef.current = true;
    setResumeError(null);
    const res = await resume(promptText);
    if (!res.ok) {
      setResumeError(res.error);
      return { ok: false, error: res.error };
    }
    return { ok: true };
  }, [resume, run?.worktree, t]);

  const closeReviewViews = React.useCallback(() => {
    setDiffOpen(false);
    onCloseFullDiff?.();
  }, [onCloseFullDiff]);

  const review = useWorktreeReview({
    runId,
    ...(run?.sessionId ? { sessionId: run.sessionId } : {}),
    worktree: run?.worktree,
    live,
    canViewDiff: canViewWorktreeDiff,
    canResume: effectiveCanResume,
    t,
    onMutated: refresh,
    onSendFollowUp: sendReviewFollowUp,
    onCloseViews: closeReviewViews,
  });

  React.useEffect(() => {
    sharedLocalAgentUnread.setActiveRun(runId);
    return () => {
      sharedLocalAgentUnread.setActiveRun(null);
    };
  }, [runId]);

  React.useEffect(() => {
    if (run && !live) {
      sharedLocalAgentUnread.markRead(run.runId, run.finishedAt ?? run.updatedAt);
    }
  }, [run, live]);

  React.useEffect(() => {
    if (cachedSessionStatuses && Date.now() - cachedSessionStatuses.at < SESSION_STATUS_CACHE_MS) {
      setRawAgentStatuses(cachedSessionStatuses.agents);
      return;
    }
    const controller = new AbortController();
    void fetchLocalAgentStatuses({ refresh: false, signal: controller.signal }).then(res => {
      if (!controller.signal.aborted && res.ok) {
        cachedSessionStatuses = { agents: res.agents, at: Date.now() };
        setRawAgentStatuses(res.agents);
      }
    });
    return () => controller.abort();
  }, []);

  React.useEffect(() => {
    if (!run?.agent) return;
    setHandoffTarget(suggestedHandoffTarget(rawAgentStatuses, run.agent));
    setHandoffApproval('');
    setHandoffShareWorktree(false);
    setHandoffModel('');
    setHandoffAccount('');
    setHandoffEffort('');
  }, [run?.agent, run?.runId, run?.turns, rawAgentStatuses]);

  React.useEffect(() => {
    if (!live) {
      setStopping(false);
      setSteeringQueued(false);
    }
  }, [live]);

  const transcriptCount = run?.transcript?.length ?? 0;
  const lastUpdatedAt = run?.updatedAt ?? 0;

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [transcriptCount, lastUpdatedAt, run?.response]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = distance < 64;
    setShowScrollBottom(distance >= 64);
  };

  const overrideOptions = () => ({
    ...(selectedModel ? { model: selectedModel } : {}),
    ...(selectedEffort ? { effort: selectedEffort } : {}),
  });

  const handleSendFollowUp = async () => {
    if (directOpenCode || (nativeOpenCodeRun && !nativeAllowed) || isOpenCodeEditWorktree(run?.worktree)) return;
    const text = draft.trim();
    if ((!text && !images.length) || sending || steering || readingImages) return;
    if (!live && !effectiveCanResume) return;
    setResumeError(null);
    if (!live) pinnedRef.current = true;
    // Only the explicit paid option names the original account. The default
    // "keep" option and queued prompts must not synthesize a billing request.
    const paid = openCode && paidResume && paidResume.runId === run?.runId && paidResume.turn === (run.turns ?? 1) &&
      paidResume.accountId === run.accountId && paidResume.model === selectedModel &&
      currentAgentModels.some(m => m.id === selectedModel && isPaidZenModel(m));
    const options = { ...(!nativeOpenCodeRun && overrideOptions()), ...(images.length ? { images } : {}),
      ...(paid && !live && { accountId: paidResume.accountId }) };
    if (paidResume) { setPaidResume(undefined); setSelectedModel(''); }
    const res = await sendDraft('send', () => live
      ? queueAction({ action: 'enqueue', prompt: text, ...options })
      : resume(text, options));
    if (res?.ok) clearImages();
  };

  const handleSteerNow = async (overridePrompt?: string, itemId?: string, itemModel?: string, itemEffort?: string, itemImages?: LocalAgentImageAttachment[]) => {
    if (!canSteer || isOpenCodeEditWorktree(run?.worktree)) return;
    const text = (overridePrompt ?? draft).trim();
    const activeImages = overridePrompt !== undefined ? itemImages ?? [] : images;
    if ((!text && !activeImages.length) || sending || steering || readingImages) return;
    if (overridePrompt !== undefined) setSteeringQueued(true);
    setResumeError(null);
    pinnedRef.current = true;
    const opts = overridePrompt !== undefined
      ? { ...(itemModel ? { model: itemModel } : {}), ...(itemEffort ? { effort: itemEffort } : {}) }
      : overrideOptions();
    const steer = () => queueAction({
      action: 'steer',
      ...(openCode && { expectedTurn: run?.turns ?? 1 }),
      prompt: text,
      ...(activeImages.length && !itemId ? { images: activeImages } : {}),
      ...(itemId ? { itemId } : {}),
      ...(!openCode && opts),
    });
    if (overridePrompt === undefined) {
      const res = await sendDraft('steer', steer);
      if (res?.ok) clearImages();
    } else {
      const res = await steer();
      setSteeringQueued(false);
      if (!res.ok) setResumeError(res.error);
    }
  };

  const currentAgentStatus = run?.agent ? agentStatuses.find(s => s.id === run.agent) : undefined;
  // Handoff does not export a native session to another task.
  const handoffTargetStatus = agentStatuses.find(s => s.id === handoffTarget);
  const handoffOpenCode = handoffTargetStatus?.id === 'opencode' ? handoffTargetStatus : undefined;
  useZenGrantExpiry(openCode ? currentAgentStatus : handoffOpen ? handoffOpenCode : undefined);
  const handoffKeys = handoffOpenCode && handoffModel ? namedOptions(handoffOpenCode, t('language') === 'zh', handoffModel) : [];
  const requiresKey = !!handoffOpenCode?.models.some(m => m.id === handoffModel && !nativeLoginModel(m) && !openCodeAnonymous(m));
  const invalidKey = handoffOpenCode && !handoffModel ? true : handoffAccount ? !handoffKeys.some(k => k.value === handoffAccount) : requiresKey;
  const canTransferWorktree = run?.worktree?.status === 'active' && !reviewOnlyWorktree &&
    (handoffOpenCode ? handoffOpenCode.models.some(m => m.id === handoffModel && m.openCode?.workspaceTool)
      : handoffTargetStatus?.manifest?.supportsWorktreeConfinement === true);
  const handleConfirmHandoff = async () => {
    if (!run || live || handoffBusy || !handoffTarget || invalidKey || isOpenCodeEditWorktree(run.worktree)) return;
    setHandoffBusy(true);
    setHandoffError(null);
    const res = await handoff({
      targetAgent: handoffTarget,
      ...(handoffAccount && {accountId: handoffAccount}),
      ...(handoffModel ? { model: handoffModel } : {}),
      ...(handoffEffort ? { effort: handoffEffort } : {}),
      ...(handoffNote.trim() ? { prompt: handoffNote.trim() } : {}),
      ...(handoffTarget === 'agy' && handoffApproval ? { approvalPolicy: handoffApproval } : {}),
      shareWorktree: canTransferWorktree && handoffShareWorktree,
    });
    setHandoffBusy(false);
    if (res.ok) {
      setHandoffOpen(false);
      setHandoffNote('');
      if (workbench) openWorkbench('tasks', res.runId);
      else openLocalAgentRunInSidebar(res.runId);
    } else {
      setHandoffError(res.error);
    }
  };

  const transcript = run?.transcript ?? [];
  const groupedEntries = React.useMemo(
    () => groupTranscriptEntries(transcript, live),
    [transcript, live],
  );

  if (loading && !run) {
    return (
      <div className="dtr-sv">
        {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}
        <div className="dtr-sv-empty">{t('localAgentsSessionLoading')}</div>
      </div>
    );
  }

  if (notFound || !run) {
    return (
      <div className="dtr-sv">
        {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}
        <div className="dtr-sv-empty">{error ? `${t('localAgentsSessionNotFound')} (${error})` : t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }

  const agentName = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  const modelSpec = run.model ? `${run.model}${run.effort ? ` · ${run.effort}` : ''}` : undefined;
  const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? run.updatedAt) - run.startedAt);
  const tokens = summarizeRunTokens(run.usage);
  const reviewVerdict = run.review?.status === 'reviewed'
    ? (typeof (run.review.decision as { decision?: unknown } | undefined)?.decision === 'string'
      ? String((run.review.decision as { decision: string }).decision)
      : 'approve')
    : undefined;
  const hasUserItemInTranscript = transcript.some(item => item.kind === 'user');
  const hasMessageInTranscript = transcript.some(item => item.kind === 'message');
  const currentAgentModels = nativeOpenCodeRun ? [] : currentAgentStatus?.models.filter(m => !openCode ||
    (!nativeLoginModel(m) && (!isPaidZenModel(m) || (!live && m.id === run.model && m.id === run.cliModel)) &&
      availableModelEfforts(currentAgentStatus, m, run.accountId))) ?? [];
  const activeModelId = selectedModel || run.model || '';
  const activeModelEntry = currentAgentModels.find(m => m.id === activeModelId);
  const currentEfforts = activeModelEntry?.efforts ?? [];

  const readyHandoffAgents = agentStatuses.filter(s => s.enabled && s.available && s.models.length > 0);
  const handoffModels = handoffTargetStatus?.models.filter(m => !handoffOpenCode || (nativeLoginModel(m) && openCodeAccess(handoffOpenCode, m))) ?? [];
  const handoffModelEntry = handoffModels.find(m => m.id === handoffModel);
  const handoffEfforts = handoffModelEntry?.efforts ?? [];
  const queuedPrompts = run.queuedPrompts ?? [];
  const showComposer = !directOpenCode && !reviewOnlyWorktree && (effectiveCanResume || (live && (!nativeOpenCodeRun || nativeAllowed)));
  const worktreeDiff = review.diffData;

  const inspector = run.worktree ? (
    workbench ? (
      <WorktreeInspectorOverview
        runId={run.runId}
        worktree={run.worktree}
        live={live}
        canResume={effectiveCanResume}
        canViewDiff={canViewWorktreeDiff}
        t={t}
        review={review}
        onOpenFullDiff={(file) => onOpenFullDiff?.(file ?? null)}
      />
    ) : (
      <WorktreePanel
        runId={run.runId}
        worktree={run.worktree}
        live={live}
        canResume={effectiveCanResume}
        canViewDiff={canViewWorktreeDiff}
        t={t}
        review={review}
        diffOpen={diffOpen}
        onDiffOpenChange={setDiffOpen}
        selectedFile={selectedDiffFile}
        onSelectedFileChange={setSelectedDiffFile}
      />
    )
  ) : workbench ? (
    <p className="oct-inspector-empty">{run.readOnly ? t('octopusReadOnly') : t('octopusDirectWrite')}</p>
  ) : null;

  const session = (
    <div className="dtr-sv">
      {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}

      <div className="dtr-sv-header">
        <div className="dtr-sv-top">
          <StateDot state={runDotState(run.phase, run.receipt)} />
          <span className="dtr-sv-title" title={run.description}>{run.sessionTitle || run.description}</span>
          <div className="dtr-sv-actions">
            {!live && !reviewOnlyWorktree && readyHandoffAgents.length > 0 && (
              <button
                type="button"
                className="dtr-sv-btn"
                onClick={() => {
                  setHandoffApproval('');
                  setHandoffShareWorktree(false);
                  setHandoffOpen(v => !v);
                  setHandoffError(null);
                }}
              >
                {t('localAgentsHandoffBtn')}
              </button>
            )}
            {live && run.canCancel && (!showComposer || Boolean(draft.trim() || images.length)) && (
              <button
                type="button"
                className="dtr-sv-btn dtr-sv-btn-danger"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  void cancel().then(ok => {
                    if (!ok) setStopping(false);
                  });
                }}
              >
                {stopping ? t('localAgentsStopping') : t('localAgentsStop')}
              </button>
            )}
            {workbench && !live && run.sessionId && run.worktree && !reviewOnlyWorktree && !needsOpenCodeSmartMerge(run.worktree) &&
              (run.worktree.status === 'active' || run.worktree.agentMerge) &&
              <SessionSmartMergeEntry runId={runId} sessionId={run.sessionId} t={t} className="dtr-sv-btn"
                disabled={review.busyAction !== null || review.confirmAction !== null}/>}
            {workbench && <button type="button" className="dtr-sv-btn oct-inspector-toggle" aria-expanded={inspectorOpen} onClick={() => setInspectorChoice(!inspectorOpen)}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></svg>
              {t('octopusInspector')}{run.worktree?.status === 'active' && <span className="oct-inspector-indicator">{worktreeDiff?.files.length || '•'}</span>}
            </button>}
            <details className="oct-routing-details"><summary>{t('octopusRoutingDetails')}</summary><div className="oct-routing-tray oct-session-meta">
              <p>{[phaseLabel(run.phase, t, run.receipt), agentName, modelSpec, isBuiltinId(run.category) ? BUILTINS[run.category][t('language') === 'zh' ? 'zh' : 'en'].name : run.category, run.worktree ? (reviewOnlyWorktree ? t('wtReviewOnlyLabel') : t('localAgentsWorktreeTag')) : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag')].filter(Boolean).join(' · ')} · <LiveDuration startedAt={run.startedAt} finishedAt={run.finishedAt} durationMs={run.durationMs} live={live} />{tokens ? ` · ${tokens}` : ''}</p>
              {parentSessionTitle && <p>{t('octopusParentSession')}: {parentSessionTitle}</p>}
              {run.accountId && <p>{t(openCode ? 'routeLegacyBinding' : 'octopusAccount')}: {displayAccount(run.accountId, currentAgentStatus?.accounts, t('octopusAccount'))}</p>}
              {run.evidence?.approvalPolicy && <p>{t('octopusApproval')}: {executionLabel(run.evidence.approvalPolicy, t)}</p>}
              {run.routeSummary && <p>{executionLabel(run.routeSummary, t)}</p>}
              {run.background && <p>{t('localAgentsBackgroundTag')}</p>}
              {reviewVerdict && <p>✓ {reviewVerdict}{run.review?.reviewer ? ` (${run.review.reviewer})` : ''}</p>}
              {(worktreeDiff || run.evidence?.changedFiles) && <p>{t('octopusFileCount', { count: worktreeDiff?.files.length ?? run.evidence?.changedFiles?.length ?? 0 })}</p>}
              {hasWorkbench() && !workbench && <button type="button" className="dtr-sv-btn" onClick={() => openWorkbench('tasks', runId, run.sessionId)}>{t('octopusJump')}</button>}
            </div></details>
            <button type="button" className="dtr-sv-btn" onClick={() => refresh()}>
              {t('localAgentsRefresh')}
            </button>
            {workbench && onRequestDelete && <button type="button" className="dtr-sv-btn oct-header-delete" aria-label={t('octopusDelete')} title={t('octopusDelete')} onClick={() => onRequestDelete(run)}><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></svg></button>}
          </div>
        </div>
        {workbench && !inspectorOpen && run.worktree && (
          <WorktreeAgentMergeNotice worktree={run.worktree} t={t} />
        )}
        {workbench && !inspectorOpen && review.feedback?.tone === 'success' && (
          <div role="status" className="dtr-sv-wt-msg">{review.feedback.text}</div>
        )}

      </div>

      {handoffOpen && !live && !reviewOnlyWorktree && (
        <div className="dtr-sv-handoff-bar">
          <div className="dtr-sv-wt-row" style={{ fontWeight: 550 }}>
            <span>{t('localAgentsHandoffTitle')}</span>
          </div>
          <div className="dtr-sv-merge-row">
            <OctopusSelect
              className="dtr-sv-select"
              variant="inline"
              size="sm"
              searchable={false}
              aria-label={t('localAgentsHandoffTarget')}
              placeholder={t('localAgentsHandoffTarget')}
              value={handoffTarget}
              disabled={handoffBusy}
              onChange={next => {
                setHandoffTarget(next as LocalAgentId);
                setHandoffShareWorktree(false);
                setHandoffApproval('');
                setHandoffModel('');
                setHandoffAccount('');
                setHandoffEffort('');
              }}
              options={agentStatuses.map(({ id, label, enabled }) => ({
                disabled: !enabled,
                value: id,
                label: formatLocalAgentLabel(id, label),
              }))}
            />

            <OctopusSelect
              className="dtr-sv-select"
              variant="inline"
              size="sm"
              minMenuWidth={240}
              searchable={handoffOpenCode ? true : 'auto'}
              allGroupsLabel={handoffOpenCode && t('routeAllProviders')}
              searchPlaceholder={t('searchModels')}
              emptyText={t('noModels')}
              aria-label={t('localAgentsModelLabel')}
              value={handoffModel}
              onChange={next => {
                setHandoffModel(next);
                setHandoffEffort('');
              }}
              options={[
                { value: '', label: t('localAgentsHandoffModelAuto') },
                ...handoffModels.map(m => ({
                  value: m.id,
                  label: handoffOpenCode ? m.id : m.label,
                  group: handoffOpenCode && m.id.split('/')[0],
                  detail: handoffOpenCode ? openCodeModelDetail(m,t) : m.label === m.id ? undefined : m.id,
                })),
              ]}
            />

            {(handoffKeys.length > 0 || invalidKey) && <OctopusSelect
              variant="inline" size="sm" aria-label={t('routeLegacyBinding')} aria-invalid={invalidKey}
              value={handoffAccount} onChange={setHandoffAccount} disabled={handoffBusy}
              missingLabel={t('routeStaleBinding')}
              options={[
                {value:'', disabled:requiresKey, label:requiresKey ? t(handoffKeys.length ? 'routeNeedsAccount' : 'routeNoAccount') : t('routeKeylessDefault')},
                ...handoffKeys,
              ]}/>}
            {handoffModel && handoffEfforts.length > 0 && (
              <OctopusSelect
                className="dtr-sv-select"
                variant="inline"
                size="sm"
                searchable={false}
                aria-label={t('localAgentsEffortLabel')}
                value={handoffEffort}
                onChange={setHandoffEffort}
                options={[
                  { value: '', label: t('localAgentsSwitchEffortKeep') },
                  ...handoffEfforts.map(level => ({ value: level, label: level })),
                ]}
              />
            )}
          </div>

          {canTransferWorktree && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                disabled={handoffBusy}
                checked={handoffShareWorktree}
                onChange={e => setHandoffShareWorktree(e.currentTarget.checked)}
              />
              {t('localAgentsHandoffShareWorktree')}
            </label>
          )}

          {handoffTarget === 'agy' && (
            <label className="dtr-sv-handoff-approval">
              <span>{t('octopusApproval')}</span>
              <OctopusSelect variant="inline" size="sm" searchable={false} disabled={handoffBusy}
                aria-label={t('octopusApproval')} value={handoffApproval}
                onChange={next => setHandoffApproval(next as DelegatedApprovalPolicy | '')}
                options={[{ value: '', label: t('octopusDefault') },
                  ...(['auto', 'review', 'file-only'] as const).map(p => ({ value: p, label: executionLabel(p, t), detail: p }))]}
              />
            </label>
          )}
          <div className="dtr-sv-merge-row">
            <input
              type="text"
              className="dtr-sv-merge-input"
              value={handoffNote}
              disabled={handoffBusy}
              placeholder={t('localAgentsHandoffNotePlaceholder')}
              onChange={e => setHandoffNote(e.currentTarget.value)}
            />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={handoffBusy || !handoffTarget || invalidKey}
              onClick={() => { void handleConfirmHandoff(); }}
            >
              {handoffBusy ? t('localAgentsHandoffBusy') : t('localAgentsHandoffConfirm')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={handoffBusy}
              onClick={() => setHandoffOpen(false)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
          {handoffError && <div role="alert" className="dtr-sv-wt-msg" data-tone="error">{handoffError}</div>}
        </div>
      )}

      {!workbench && inspector}

      <div className="dtr-sv-scroll-wrap"><div ref={scrollRef} className="dtr-sv-scroll" onScroll={handleScroll}>
        {run.prompt && !hasUserItemInTranscript && <PromptBubble prompt={run.prompt} t={t} />}

        <div className="dtr-sv-stream">
          <SessionTranscriptList
            groupedEntries={groupedEntries}
            runId={runId}
            live={live}
            hasMessageInTranscript={hasMessageInTranscript}
            fallbackResponse={run.response ?? run.responsePreview}
            t={t}
          />

          {!workbench && !live && run.worktree?.status === 'active' && canViewWorktreeDiff && worktreeDiff?.hasChanges && (
            <div className="dtr-sv-changes-card">
              <div className="dtr-sv-changes-head">
                <span className="dtr-sv-wt-stats">
                  <strong>
                    {worktreeDiff.files.length === 1
                      ? t('localAgentsChangesSummarySingle')
                      : t('localAgentsChangesSummaryTitle', { count: worktreeDiff.files.length })}
                  </strong>
                  {(() => {
                    const add = worktreeDiff.files.reduce((s, f) => s + f.additions, 0);
                    const del = worktreeDiff.files.reduce((s, f) => s + f.deletions, 0);
                    return (
                      <>
                        {add > 0 && <span className="dtr-sv-add">+{add}</span>}
                        {del > 0 && <span className="dtr-sv-del">-{del}</span>}
                      </>
                    );
                  })()}
                </span>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  onClick={() => {
                    setSelectedDiffFile(null);
                    setDiffOpen(true);
                  }}
                >
                  {t('localAgentsChangesSummaryOpen')}
                </button>
              </div>
              <div className="dtr-sv-diff-files" style={{ padding: 0, borderBottom: 0 }}>
                {worktreeDiff.files.slice(0, 8).map(file => (
                  <button
                    key={file.path}
                    type="button"
                    className="dtr-sv-diff-file-chip"
                    onClick={() => {
                      setSelectedDiffFile(file.path);
                      setDiffOpen(true);
                    }}
                  >
                    <strong>[{statusInitial(file.status)}]</strong> {file.path}{' '}
                    {file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}
                    {file.deletions > 0 && <span className="dtr-sv-del">-{file.deletions}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}

          {live && (
            <div className="dtr-sv-status" data-tone="info">
              <span className="dtr-sv-dot" data-state="ongoing" />
              <span>{run.phaseDetail ?? t('localAgentsPhaseRunning')}</span>
            </div>
          )}
        </div>
      </div>

      {showScrollBottom && <button type="button" className="dtr-sv-btn dtr-sv-scroll-bottom" aria-label={t('localAgentsScrollBottom')} onClick={() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; pinnedRef.current = true; setShowScrollBottom(false); }}>↓</button>}
      </div>

      {showComposer ? (
        <div className="dtr-sv-composer-shell"><div className="dtr-sv-composer">
          {queuedPrompts.length > 0 && (
            <div className="dtr-sv-queue-strip">
              <div className="dtr-sv-queue-head">
                <span>
                  {run.queuePaused
                    ? t('localAgentsQueuePaused')
                    : t('localAgentsQueueTitle', { count: queuedPrompts.length })}
                </span>
                <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                  {run.queuePaused && (
                    <button
                      type="button"
                      className="dtr-sv-btn dtr-sv-btn-primary"
                      onClick={() => { void queueAction({ action: 'resume-queue' }); }}
                    >
                      {t('localAgentsQueueResume')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    onClick={() => { void queueAction({ action: 'clear' }); }}
                  >
                    {t('localAgentsQueueClear')}
                  </button>
                </div>
              </div>
              {queuedPrompts.map(item => (
                <div key={item.id} className="dtr-sv-queue-item">
                  <span className="dtr-sv-queue-text" title={item.prompt}>{item.prompt}</span>
                  {item.images?.length ? <span className="dtr-sv-pill">{t('localAgentsImageCount', { count: item.images.length })} {item.images.map(image => image.name).filter(Boolean).join(', ')}</span> : null}
                  {(item.model || item.effort) && (
                    <span className="dtr-sv-pill">
                      {[item.model, item.effort].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={openCode || steering}
                    onClick={() => { void handleSteerNow(item.prompt, item.id, item.model, item.effort, item.images); }}
                  >
                    {t('localAgentsQueueSteer')}
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-danger"
                    aria-label={t('localAgentsDiffDeleteNote')}
                    onClick={() => { void queueAction({ action: 'remove', itemId: item.id }); }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {(resumeError || draftError) && <div role="alert" className="dtr-sv-wt-msg" data-tone="error">{resumeError || draftError}</div>}

          <div className="dtr-sv-composer-row">
            {(images.length > 0 || imageError) && <div style={{ gridColumn: '1 / -1' }}>{images.length > 0 && <ImageStrip images={images} t={t} onRemove={removeImage} />}{imageError && <div role="alert">{t('localAgentsImageInvalid')}</div>}</div>}
            <textarea
              className="dtr-sv-textarea"
              rows={2}
              ref={draftInputRef}
              value={draft}
              disabled={sending || steering}
              placeholder={live ? t('localAgentsQueuePlaceholder') : t('localAgentsResumePlaceholder')}
              onChange={e => setDraft(e.currentTarget.value)}
              onPaste={onPaste}
              onDragOver={e => { if (!sending && !steering) e.preventDefault(); }}
              onDrop={onDrop}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (live) {
                    if (canSteer) void handleSteerNow();
                  } else {
                    void handleSendFollowUp();
                  }
                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendFollowUp();
                }
              }}
            />
              <div className="dtr-sv-composer-controls">
                <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={e => { void addImages(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
                <button type="button" className="dtr-sv-btn" aria-label={t('localAgentsImageAdd')} title={t('localAgentsImageAdd')} disabled={openCode || readingImages || sending || steering} onClick={() => fileInputRef.current?.click()}>＋</button>
                {currentAgentModels.length > 0 && <>
                <OctopusSelect
                  variant="compact"
                  size="sm"
                  minMenuWidth={250}
                  searchable={openCode ? true : 'auto'}
                  allGroupsLabel={openCode ? t('routeAllProviders') : undefined}
                  searchPlaceholder={t('searchModels')}
                  emptyText={t('noModels')}
                  aria-label={t('localAgentsModelLabel')}
                  value={selectedModel}
                  onChange={next => {
                    setSelectedModel(next);
                    setPaidResume(openCode && run.accountId && currentAgentModels.some(m => m.id === next && isPaidZenModel(m))
                      ? { runId: run.runId, accountId: run.accountId, model: next, turn: run.turns ?? 1 } : undefined);
                    setSelectedEffort('');
                  }}
                  options={[
                    {
                      value: '',
                      label: run.model ? (currentAgentModels.find(m => m.id === run.model)?.label ?? run.model) : t('localAgentsSwitchModelKeep'),
                      detail: run.model ? `${t('localAgentsSwitchModelKeep')} · ${run.model}` : undefined,
                    },
                    ...currentAgentModels.map(m => ({
                      value: m.id,
                      label: openCode ? m.id : m.label,
                      group: openCode ? m.id.split('/')[0] : undefined,
                      detail: openCode ? [openCodeModelDetail(m,t,!!run.accountId), isPaidZenModel(m) && run.accountId &&
                        displayAccount(run.accountId, currentAgentStatus?.accounts, t('octopusAccount'))].filter(Boolean).join(' · ')
                        : m.label === m.id ? undefined : m.id,
                    })),
                  ]}
                />
                {currentEfforts.length > 0 && (
                  <OctopusSelect
                    variant="compact"
                    size="sm"
                    minMenuWidth={148}
                    searchable={false}
                    aria-label={t('localAgentsEffortLabel')}
                    value={selectedEffort}
                    onChange={setSelectedEffort}
                    options={[
                      {
                        value: '',
                        label: run.effort ? run.effort : t('localAgentsSwitchEffortKeep'),
                        detail: run.effort ? t('localAgentsSwitchEffortKeep') : undefined,
                      },
                      ...currentEfforts.map(level => ({ value: level, label: level })),
                    ]}
                  />
                )}
                </>}
              </div>

            <div className="dtr-sv-composer-actions">
              {workbench && <span className="oct-enter-hint">Enter</span>}
              {live && !draft.trim() && images.length === 0 ? <button type="button" className="dtr-sv-btn dtr-sv-btn-danger" disabled={stopping || !run.canCancel} onClick={() => { setStopping(true); void cancel().then(ok => { if (!ok) setStopping(false); }); }}>{t('localAgentsStop')}</button> : live ? (
                <div className="dtr-sv-send-actions">
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={sending || steering || readingImages || (!draft.trim() && !images.length)}
                    onClick={() => { void handleSendFollowUp(); }}
                  >
                    {sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}{workbench && <SendArrow/>}
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    title={openCode ? (t('language') === 'zh'
                      ? '在本轮下一次模型调用前补充文字。若本轮已结束，不会自动重发。'
                      : 'Send text before the next model call in this turn. No automatic retry if the turn ends.') : undefined}
                    disabled={!canSteer || sending || steering || readingImages || (!draft.trim() && !images.length)}
                    onClick={() => { void handleSteerNow(); }}
                  >
                    {steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={sending || readingImages || (!draft.trim() && !images.length)}
                  onClick={() => { void handleSendFollowUp(); }}
                >
                  {sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}{workbench && <SendArrow/>}
                </button>
              )}
            </div>
          </div>
        </div></div>
      ) : (
        <div className="dtr-sv-footer">
          <span>
            {live
              ? t('localAgentsFooterRunning', { agent: agentName })
              : run.receipt ? `${phaseLabel(run.phase, t, run.receipt)} · ${formatRunDuration(elapsedMs)}`
              : run.phase === 'completed'
                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                : run.phase === 'killed'
                  ? t('localAgentsFooterKilled')
                  : t('localAgentsFooterFailed')}
            {directOpenCode && ' · ' + t('ocDirectEnd')}
            {nativeOpenCodeRun && !reviewOnlyWorktree && !live && !effectiveCanResume && ' · ' + t('ocNativeNoResume')}
          </span>
          {run.threadId && (
            <span className="dtr-sv-status-detail" title={run.threadId}>
              {run.threadId.length > 18 ? `${run.threadId.slice(0, 18)}…` : run.threadId}
            </span>
          )}
        </div>
      )}
    </div>
  );

  if (!workbench) return session;

  const showingFullDiff = Boolean(fullDiffOpen && run.worktree && canViewWorktreeDiff);

  return (
    <>
      <div className="oct-session" data-inspector-open={inspectorOpen} hidden={showingFullDiff}>
        <section className="oct-control">{session}</section>
        <aside className="oct-inspector" hidden={!inspectorOpen}>
          <div className="oct-inspector-head">
            <h3>{t('octopusChanges')}</h3>
            <button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={() => setInspectorChoice(false)}>×</button>
          </div>
          {inspector}
        </aside>
      </div>
      {showingFullDiff && run.worktree && (
        <WorktreeDiffReviewer
          runId={run.runId}
          sessionId={run.sessionId}
          worktree={run.worktree}
          diffData={review.diffData}
          parsedFiles={review.parsedFiles}
          fileDiffStates={review.fileDiffStates}
          loadFileDiff={review.loadFileDiff}
          loadingDiff={review.loadingDiff}
          live={live}
          canResume={effectiveCanResume}
          t={t}
          focusFile={fullDiffFocusFile}
          onFocusFileHandled={onFullDiffFocusHandled}
          onClose={() => onCloseFullDiff?.()}
          onRefresh={() => { void review.loadDiff(); }}
          diffMode={review.diffMode}
          onDiffModeChange={review.setDiffMode}
          wrapLines={review.wrapLines}
          onWrapLinesChange={review.setWrapLines}
          ignoreWhitespace={review.ignoreWhitespace}
          onIgnoreWhitespaceChange={review.setIgnoreWhitespace}
          hideGenerated={review.hideGenerated}
          onHideGeneratedChange={review.setHideGenerated}
          viewedFiles={review.viewedFiles}
          onToggleViewed={review.toggleViewed}
          annotations={review.annotations}
          onSaveAnnotation={review.saveAnnotation}
          onDeleteAnnotation={review.deleteAnnotation}
          onClearAnnotations={review.clearAnnotations}
          onSendAnnotations={review.handleSendAnnotations}
          preflight={review.preflight}
          confirmAction={review.confirmAction}
          onConfirmActionChange={review.setConfirmAction}
          mergeStrategy={review.mergeStrategy}
          onMergeStrategyChange={review.setMergeStrategy}
          commitMessage={review.commitMessage}
          onCommitMessageChange={review.setCommitMessage}
          busyAction={review.busyAction}
          feedback={review.feedback}
          onMerge={review.handleMerge}
          onDiscard={review.handleDiscard}
          onResolveConflict={review.handleResolveConflict}
        />
      )}
    </>
  );
}
