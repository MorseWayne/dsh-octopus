import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import { BUILTINS, isBuiltinId } from "../core/categories.js";
import { executionLabel, phaseLabel } from "./octopus-labels.js";
import { hasWorkbench, openWorkbench } from "./octopus-navigation.js";
import * as React from 'react';
import { buildConflictResolutionPrompt, formatDiffAnnotationsPrompt, parseUnifiedDiff, } from "../core/diff-annotations.js";
import { buildDiffFileTree, buildDiffFileViewModel, diffstatSegments, partitionDiffFiles, } from "../core/diff-view-model.js";
import { formatRunDuration, isLocalAgentRunLive, summarizeRunTokens, } from "../core/local-agent-runs.js";
import { formatLocalAgentLabel, } from "../core/local-agents.js";
import { groupTranscriptEntries, } from "../core/transcript-folding.js";
import { discardLocalAgentWorktree, fetchLocalAgentDiff, fetchLocalAgentFileDiff, mergeLocalAgentWorktree, openLocalAgentRunInSidebar, parseLocalAgentRunAddress, useLocalAgentRunDetail, } from "./local-agent-runs-client.js";
import { fetchLocalAgentStatuses } from "./local-agent-status.js";
import { sharedLocalAgentUnread } from "./local-agent-unread.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { SimpleMarkdown } from "./SimpleMarkdown.js";
import { readStoredBoolean, readStoredDiffMode, STORAGE_DIFF_HIDE_GENERATED, STORAGE_DIFF_WRAP, writeStoredBoolean, writeStoredDiffMode, } from "./workbench-layout.js";
import { FileDiffLoadNotice, statusInitial, WorktreeDiffReviewer } from "./WorktreeDiffReviewer.js";
const SESSION_VIEW_STYLES = `
.dtr-sv {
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
}
.dtr-sv-user-bubble {
  max-width: min(88%, 680px);
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--dsw-alias-bg-user-bubble, var(--dsw-alias-bg-subtle, rgba(128,128,128,.14)));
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
.dtr-sv-row-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 26px;
  padding: 2px 5px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 22px;
  text-align: left;
  cursor: pointer;
}
.dtr-sv-row-btn:hover {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08));
}
.dtr-sv-row-title {
  color: var(--dsw-alias-label-secondary, inherit);
  flex: none;
  font-weight: 460;
}
.dtr-sv-row-sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, currentColor);
  margin: 0 2px;
}
.dtr-sv-row-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-sv-row-meta {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
}
.dtr-sv-exit {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.14));
}
.dtr-sv-exit[data-err="1"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 14%, transparent);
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
.dtr-sv-cursor {
  display: inline-block;
  width: 6px;
  height: 14px;
  margin-left: 3px;
  vertical-align: -2px;
  border-radius: 1px;
  background: var(--dsw-alias-state-business-primary, #58a6ff);
  animation: dtr-sv-blink 1s ease-in-out infinite;
}
@keyframes dtr-sv-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.2; }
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
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  gap: 8px;
}
.dtr-sv-composer-row .dtr-sv-textarea { grid-column: 1 / -1; width: 100%; box-sizing: border-box; }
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
`;
function dotStateForRun(phase) {
    if (!phase || isLocalAgentRunLive(phase))
        return 'ongoing';
    if (phase === 'completed')
        return 'done';
    if (phase === 'killed')
        return 'warning';
    return 'error';
}
function SendArrow() {
    return _jsx("svg", { viewBox: "0 0 16 16", width: "14", height: "14", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: _jsx("path", { d: "M8 13V3M4 7l4-4 4 4" }) });
}
function ExpandDiffIcon() {
    return _jsx("svg", { viewBox: "0 0 16 16", width: "14", height: "14", fill: "none", stroke: "currentColor", strokeWidth: "1.45", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: _jsx("path", { d: "M9.5 2.5h4v4M13.5 2.5 8.8 7.2M6.5 13.5h-4v-4M2.5 13.5l4.7-4.7" }) });
}
function ChevronSvg({ open }) {
    return (_jsx("span", { className: "dtr-sv-chev", "data-open": open ? '1' : '0', "aria-hidden": true, children: _jsx("svg", { width: "11", height: "11", viewBox: "0 0 12 12", fill: "none", children: _jsx("path", { d: "M4.5 2.5L8 6L4.5 9.5", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" }) }) }));
}
function ThinkingRow({ item, t }) {
    const hasBody = item.text.trim().length > 0;
    const [open, setOpen] = React.useState(Boolean(item.streaming && hasBody));
    React.useEffect(() => {
        if (!item.streaming)
            return;
        if (hasBody)
            setOpen(true);
    }, [item.streaming, hasBody]);
    const title = item.title
        ?? (item.streaming ? t('localAgentsThinkingLive') : t('localAgentsThinkingDone'));
    const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;
    const preview = !open && hasBody ? item.text.split('\n')[0]?.slice(0, 90) : undefined;
    return (_jsxs("div", { className: "dtr-sv-row", children: [_jsxs("button", { type: "button", className: "dtr-sv-row-btn", "aria-expanded": hasBody ? open : undefined, onClick: () => { if (hasBody)
                    setOpen(prev => !prev); }, style: { cursor: hasBody ? 'pointer' : 'default' }, children: [hasBody ? _jsx(ChevronSvg, { open: open }) : _jsx("span", { className: "dtr-sv-dot", "data-state": item.streaming ? 'ongoing' : 'done' }), _jsx("span", { className: "dtr-sv-row-title", children: title }), preview && _jsxs(_Fragment, { children: [_jsx("span", { className: "dtr-sv-row-sep", "aria-hidden": true }), _jsx("span", { className: "dtr-sv-row-summary", children: preview })] }), duration && _jsx("span", { className: "dtr-sv-row-meta", children: duration })] }), open && hasBody && (_jsx("div", { className: "dtr-sv-think-body", children: item.text }))] }));
}
function ToolItemRow({ item, t }) {
    const expandable = Boolean(item.command || item.input || item.output);
    const [open, setOpen] = React.useState(item.status === 'failed');
    const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
    const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;
    return (_jsxs("div", { className: "dtr-sv-row", children: [_jsxs("button", { type: "button", className: "dtr-sv-row-btn", "aria-expanded": expandable ? open : undefined, onClick: () => { if (expandable)
                    setOpen(prev => !prev); }, style: { cursor: expandable ? 'pointer' : 'default' }, children: [expandable ? _jsx(ChevronSvg, { open: open }) : _jsx("span", { style: { width: 14, flex: 'none' } }), _jsx("span", { className: "dtr-sv-dot", "data-state": dotState }), _jsx("span", { className: "dtr-sv-row-title", children: item.title }), item.summary && _jsxs(_Fragment, { children: [_jsx("span", { className: "dtr-sv-row-sep", "aria-hidden": true }), _jsx("span", { className: "dtr-sv-row-summary", children: item.summary })] }), item.exitCode !== undefined && (_jsxs("span", { className: "dtr-sv-exit", "data-err": item.exitCode !== 0 ? '1' : '0', children: ["exit ", item.exitCode] })), duration && _jsx("span", { className: "dtr-sv-row-meta", children: duration })] }), open && expandable && (_jsxs("div", { className: "dtr-sv-iocard", children: [(item.command || item.input) && (_jsxs("div", { className: "dtr-sv-iosec", children: [_jsx("span", { className: "dtr-sv-iolabel", children: item.command ? t('localAgentsToolCommand') : t('localAgentsToolInput') }), _jsx("span", { className: "dtr-sv-iotext", children: item.command ?? item.input })] })), item.output && (_jsxs("div", { className: "dtr-sv-iosec", children: [_jsx("span", { className: "dtr-sv-iolabel", children: t('localAgentsToolOutput') }), _jsx("span", { className: "dtr-sv-iotext", children: item.output })] }))] }))] }));
}
function StepGroupRow({ group, t }) {
    const [userExpanded, setUserExpanded] = React.useState(null);
    const open = userExpanded !== null ? userExpanded : !group.defaultCollapsed;
    const detailParts = [];
    if (group.thinkingCount > 0)
        detailParts.push(t('localAgentsStepGroupThinking', { count: group.thinkingCount }));
    if (group.toolCount > 0)
        detailParts.push(t('localAgentsStepGroupTools', { count: group.toolCount }));
    if (group.failedToolCount > 0)
        detailParts.push(t('localAgentsStepGroupFailed', { count: group.failedToolCount }));
    const dotState = group.hasRunning ? 'ongoing' : group.failedToolCount > 0 ? 'warning' : 'done';
    return (_jsxs("div", { className: "dtr-sv-stepgroup", children: [_jsxs("button", { type: "button", className: "dtr-sv-row-btn", "aria-expanded": open, onClick: () => setUserExpanded(!open), children: [_jsx(ChevronSvg, { open: open }), _jsx("span", { className: "dtr-sv-dot", "data-state": dotState }), _jsx("span", { className: "dtr-sv-row-title", children: t('localAgentsStepGroupSummary', { count: group.items.length, details: detailParts.join(' · ') }) })] }), open && (_jsx("div", { className: "dtr-sv-stepgroup-body", children: group.items.map(step => (step.kind === 'thinking'
                    ? _jsx(ThinkingRow, { item: step, t: t }, step.id)
                    : _jsx(ToolItemRow, { item: step, t: t }, step.id))) }))] }));
}
function PromptBubble({ prompt, t }) {
    const isLong = prompt.length > 320 || prompt.split('\n').length > 5;
    const [expanded, setExpanded] = React.useState(!isLong);
    const shown = expanded ? prompt : `${prompt.slice(0, 320).trimEnd()}…`;
    return (_jsx("div", { className: "dtr-sv-user-row", children: _jsxs("div", { className: "dtr-sv-user-bubble", children: [_jsx("div", { children: shown }), isLong && (_jsx("button", { type: "button", className: "dtr-sv-user-toggle", onClick: () => setExpanded(v => !v), children: expanded ? t('localAgentsCollapsePrompt') : t('localAgentsExpandPrompt') }))] }) }));
}
export function LocalAgentSessionTabTitle({ t, useTabInfo }) {
    const { tab } = useTabInfo();
    const runId = parseLocalAgentRunAddress(tab.contentId);
    const { run } = useLocalAgentRunDetail(runId);
    const label = run?.description
        || (run?.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
    return (_jsxs("span", { className: "dtr-sv-tabtitle", children: [_jsx("span", { className: "dtr-sv-dot", "data-state": dotStateForRun(run?.phase) }), _jsx("span", { className: "dtr-sv-tabtitle-text", children: label })] }));
}
function useWorktreeReview({ runId, worktree, live, canResume, t, onMutated, onSendFollowUp, onCloseViews, }) {
    const [diffData, setDiffData] = React.useState(null);
    const [loadingDiff, setLoadingDiff] = React.useState(false);
    const [confirmAction, setConfirmAction] = React.useState(null);
    const [mergeStrategy, setMergeStrategy] = React.useState('merge');
    const [commitMessage, setCommitMessage] = React.useState('');
    const [busyAction, setBusyAction] = React.useState(null);
    const [feedback, setFeedback] = React.useState(null);
    const [annotations, setAnnotations] = React.useState([]);
    const [viewedFiles, setViewedFiles] = React.useState(() => new Set());
    const [diffMode, setDiffModeState] = React.useState(() => readStoredDiffMode('split'));
    const [wrapLines, setWrapLinesState] = React.useState(() => readStoredBoolean(STORAGE_DIFF_WRAP, false));
    const [ignoreWhitespace, setIgnoreWhitespace] = React.useState(false);
    const [hideGenerated, setHideGeneratedState] = React.useState(() => readStoredBoolean(STORAGE_DIFF_HIDE_GENERATED, true));
    const setDiffMode = React.useCallback((mode) => {
        setDiffModeState(mode);
        writeStoredDiffMode(mode);
    }, []);
    const setWrapLines = React.useCallback((wrap) => {
        setWrapLinesState(wrap);
        writeStoredBoolean(STORAGE_DIFF_WRAP, wrap);
    }, []);
    const setHideGenerated = React.useCallback((hide) => {
        setHideGeneratedState(hide);
        writeStoredBoolean(STORAGE_DIFF_HIDE_GENERATED, hide);
    }, []);
    const toggleViewed = React.useCallback((filePath) => {
        setViewedFiles(prev => {
            const next = new Set(prev);
            if (next.has(filePath))
                next.delete(filePath);
            else
                next.add(filePath);
            return next;
        });
    }, []);
    const wtStatus = worktree?.status;
    const generation = React.useRef(0);
    const controller = React.useRef(null);
    const states = React.useRef(Object.create(null));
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
        if (wtStatus !== 'active')
            return;
        const res = await fetchLocalAgentDiff(runId, { mode: 'summary', signal: abort.signal });
        if (current !== generation.current)
            return;
        setLoadingDiff(false);
        if (res.ok) {
            setDiffData(res.diff);
        }
        else if (res.error !== 'aborted') {
            setFeedback({ tone: 'error', text: res.error });
        }
    }, [runId, wtStatus]);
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
    const loadFileDiff = React.useCallback(async (path, options = {}) => {
        const prior = states.current[path];
        const signal = controller.current?.signal;
        if (!signal || signal.aborted || prior?.status === 'loading' || (prior?.status === 'loaded' && !options.force))
            return;
        const current = generation.current;
        const update = (state) => {
            states.current = Object.assign(Object.create(null), states.current, { [path]: state });
            setFileDiffStates(states.current);
        };
        const forced = options.force === true;
        update({ status: 'loading', forced });
        const res = await fetchLocalAgentFileDiff(runId, path, { force: forced, signal });
        if (current !== generation.current)
            return;
        if (!res.ok || res.diff.missing) {
            update({ status: 'error', forced, error: res.ok ? (t('language') === 'zh' ? '文件已无改动或不存在。' : 'File changed or no longer exists.') : res.error });
            return;
        }
        const { binary, truncated, tooLarge, sizeBytes, diff } = res.diff;
        const parsed = parseUnifiedDiff(diff, path)[0];
        update({ status: 'loaded', binary, truncated, forced, ...(tooLarge ? { tooLarge } : {}),
            ...(parsed ? { parsed } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}) });
    }, [runId, t]);
    const parsedFiles = React.useMemo(() => (diffData?.diff ? parseUnifiedDiff(diffData.diff) : []), [diffData?.diff]);
    const saveAnnotation = React.useCallback((line, note, existingId) => {
        const trimmed = note.trim();
        if (!line.annotatable || !trimmed)
            return;
        const lineNum = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
        const side = line.kind === 'del' ? 'old' : 'new';
        const nextItem = {
            id: existingId ?? `${line.id}-${Date.now()}`,
            file: line.file,
            ...(lineNum !== undefined ? { line: lineNum } : {}),
            side,
            code: line.text.replace(/^[+\- ]/, ''),
            note: trimmed,
        };
        setAnnotations(prev => (existingId
            ? prev.map(item => (item.id === existingId ? nextItem : item))
            : [...prev, nextItem]));
    }, []);
    const deleteAnnotation = React.useCallback((id) => {
        setAnnotations(prev => prev.filter(item => item.id !== id));
    }, []);
    const clearAnnotations = React.useCallback(() => {
        setAnnotations([]);
    }, []);
    const handleMerge = React.useCallback(async () => {
        if (!worktree)
            return;
        setBusyAction('merge');
        setFeedback(null);
        const res = await mergeLocalAgentWorktree(runId, {
            strategy: mergeStrategy,
            ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
        });
        setBusyAction(null);
        setConfirmAction(null);
        if (res.ok) {
            setFeedback({ tone: 'success', text: res.message });
            setDiffData(null);
            setAnnotations([]);
            setViewedFiles(new Set());
            onCloseViews();
            onMutated();
        }
        else {
            setFeedback({ tone: 'error', text: res.error, ...(res.conflict ? { conflict: true } : {}) });
        }
    }, [commitMessage, mergeStrategy, onCloseViews, onMutated, runId, worktree]);
    const handleDiscard = React.useCallback(async () => {
        if (!worktree)
            return;
        setBusyAction('discard');
        setFeedback(null);
        const res = await discardLocalAgentWorktree(runId);
        setBusyAction(null);
        setConfirmAction(null);
        if (res.ok) {
            setFeedback({ tone: 'info', text: `${t('localAgentsWorktreeDiscarded')}: ${worktree.branch}` });
            setDiffData(null);
            setAnnotations([]);
            setViewedFiles(new Set());
            onCloseViews();
            onMutated();
        }
        else {
            setFeedback({ tone: 'error', text: res.error });
        }
    }, [onCloseViews, onMutated, runId, t, worktree]);
    const handleResolveConflict = React.useCallback(async () => {
        if (!worktree || !canResume || busyAction)
            return;
        setBusyAction('resolve');
        const prompt = buildConflictResolutionPrompt(worktree.branch, worktree.baseBranch, feedback?.text);
        const res = await onSendFollowUp(prompt);
        setBusyAction(null);
        if (res.ok) {
            setFeedback({ tone: 'info', text: t('localAgentsWorktreeResolvingConflict') });
            onCloseViews();
        }
        else {
            setFeedback({ tone: 'error', text: res.error });
        }
    }, [busyAction, canResume, feedback?.text, onCloseViews, onSendFollowUp, t, worktree]);
    const handleSendAnnotations = React.useCallback(async () => {
        if (!worktree || !canResume || annotations.length === 0 || busyAction)
            return;
        const prompt = formatDiffAnnotationsPrompt(annotations, worktree.branch);
        if (!prompt)
            return;
        setBusyAction('notes');
        const res = await onSendFollowUp(prompt);
        setBusyAction(null);
        if (res.ok) {
            setAnnotations([]);
            onCloseViews();
        }
        else {
            setFeedback({ tone: 'error', text: res.error });
        }
    }, [annotations, busyAction, canResume, onCloseViews, onSendFollowUp, worktree]);
    return {
        diffData,
        parsedFiles,
        fileDiffStates,
        loadFileDiff,
        loadingDiff,
        loadDiff,
        confirmAction,
        setConfirmAction,
        mergeStrategy,
        setMergeStrategy,
        commitMessage,
        setCommitMessage,
        busyAction,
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
function worktreeStatusLabel(worktree, t) {
    return worktree.status === 'merged'
        ? t('localAgentsWorktreeMerged')
        : worktree.status === 'discarded'
            ? t('localAgentsWorktreeDiscarded')
            : worktree.status === 'handed_off'
                ? t('localAgentsWorktreeHandedOff')
                : t('localAgentsWorktreeActive');
}
function worktreeSetupChips(worktree, t) {
    const setupChips = [];
    if (worktree.syncedDirtyFiles)
        setupChips.push(t('localAgentsWorktreeSynced', { count: worktree.syncedDirtyFiles }));
    if (worktree.setup?.linked.length)
        setupChips.push(`linked: ${worktree.setup.linked.join(', ')}`);
    if (worktree.setup?.copied.length)
        setupChips.push(`copied: ${worktree.setup.copied.join(', ')}`);
    if (worktree.setup?.setupRan)
        setupChips.push('setup');
    return setupChips;
}
/** Compact overview drawer rendered inside the workbench right sidebar; clicking expand or any file launches Full-Page Diff. */
function WorktreeInspectorOverview({ runId, worktree, live, canResume, t, review, onOpenFullDiff, }) {
    const [fileQuery, setFileQuery] = React.useState('');
    const [flatFiles, setFlatFiles] = React.useState(false);
    const [collapsedDirs, setCollapsedDirs] = React.useState({});
    const allFiles = review.diffData?.files ?? [];
    const partitioned = React.useMemo(() => partitionDiffFiles(allFiles, review.hideGenerated), [allFiles, review.hideGenerated]);
    const totalAdd = partitioned.visible.reduce((sum, f) => sum + f.additions, 0);
    const totalDel = partitioned.visible.reduce((sum, f) => sum + f.deletions, 0);
    const pips = diffstatSegments(totalAdd, totalDel);
    const filtered = React.useMemo(() => {
        const q = fileQuery.trim().toLocaleLowerCase();
        if (!q)
            return partitioned.visible;
        return partitioned.visible.filter(f => f.path.toLocaleLowerCase().includes(q));
    }, [partitioned.visible, fileQuery]);
    const treeNodes = React.useMemo(() => buildDiffFileTree(filtered), [filtered]);
    const setupChips = worktreeSetupChips(worktree, t);
    const viewedCount = partitioned.visible.filter(f => review.viewedFiles.has(f.path)).length;
    const isZh = t('language') === 'zh';
    const renderFileRow = (file, compactName, depth = 0) => {
        const noteCount = review.annotations.filter(a => a.file === file.path).length;
        const viewed = review.viewedFiles.has(file.path);
        const slash = file.path.lastIndexOf('/');
        const filename = slash >= 0 ? file.path.slice(slash + 1) : file.path;
        const directory = !compactName && slash >= 0 ? file.path.slice(0, slash) : '';
        return (_jsxs("button", { type: "button", className: "oct-ins-file-row", "data-viewed": viewed, style: depth > 0 ? { paddingLeft: 7 + depth * 12 } : undefined, title: file.path, onClick: () => onOpenFullDiff(file.path), children: [_jsx("span", { className: "oct-ins-status", "data-status": file.status, children: statusInitial(file.status) }), _jsxs("span", { className: "dtr-sv-file-name", children: [_jsx("strong", { children: filename }), directory && _jsxs("span", { className: "dtr-sv-file-dir", children: [" ", directory] })] }), noteCount > 0 && _jsx("span", { className: "dtr-sv-pill", children: noteCount }), _jsxs("span", { className: "dtr-sv-file-counts", children: [file.additions > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", file.additions] }), file.deletions > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", file.deletions] })] }), viewed && (_jsx("svg", { viewBox: "0 0 16 16", width: "12", height: "12", fill: "none", stroke: "var(--oct-success, #3fb950)", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: _jsx("path", { d: "M3.2 8.4 6.4 11.4 12.8 4.6" }) }))] }, file.path));
    };
    const renderTree = (nodes, depth) => nodes.map(node => {
        if (node.kind === 'file')
            return renderFileRow(node.file, true, depth);
        const isOpen = fileQuery.trim() ? true : !collapsedDirs[node.path];
        return (_jsxs(React.Fragment, { children: [_jsxs("button", { type: "button", className: "oct-ins-dir-summary", style: { paddingLeft: 6 + depth * 12, border: 0, background: 'transparent', width: '100%', textAlign: 'start', font: 'inherit' }, "aria-expanded": isOpen, title: node.path, onClick: () => setCollapsedDirs(prev => ({ ...prev, [node.path]: isOpen })), children: [_jsx(ChevronSvg, { open: isOpen }), _jsx("span", { className: "dtr-sv-file-name", children: node.name }), _jsx("span", { className: "dtr-sv-file-dir", children: node.fileCount })] }), isOpen && renderTree(node.children, depth + 1)] }, `ins-dir:${node.path}`));
    });
    return (_jsxs("div", { className: "oct-ins-overview", children: [_jsxs("div", { className: "oct-ins-card", children: [_jsxs("div", { className: "oct-ins-branch-row", children: [_jsx("span", { className: "dtr-sv-pill", children: worktreeStatusLabel(worktree, t) }), _jsx("span", { className: "oct-ins-branch", title: worktree.path, children: worktree.branch })] }), setupChips.length > 0 && (_jsx("span", { className: "dtr-sv-wt-msg", title: worktree.setup?.warnings?.join('\n') || setupChips.join(' · '), children: setupChips.join(' · ') })), worktree.status === 'active' && (_jsxs("div", { className: "oct-ins-stat-row", children: [_jsxs("span", { children: [review.loadingDiff && !review.diffData
                                        ? t('localAgentsWorktreeLoadingDiff')
                                        : review.diffData?.hasChanges
                                            ? t('localAgentsWorktreeFilesCount', { count: partitioned.visible.length })
                                            : t('localAgentsWorktreeNoChanges'), viewedCount > 0 && ` · ${viewedCount}/${partitioned.visible.length}`] }), (totalAdd > 0 || totalDel > 0) && (_jsxs("span", { className: "dtr-sv-wt-stats", children: [totalAdd > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", totalAdd] }), totalDel > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", totalDel] }), _jsx("span", { className: "oct-ins-pips", "aria-hidden": "true", children: pips.map((kind, i) => _jsx("span", { className: "oct-ins-pip", "data-kind": kind }, i)) })] }))] })), worktree.status === 'active' && (_jsxs("button", { type: "button", className: "oct-ins-expand-btn", disabled: review.loadingDiff && !review.diffData, onClick: () => {
                            onOpenFullDiff(null);
                        }, children: [_jsx(ExpandDiffIcon, {}), _jsx("span", { children: t('octopusExpandDiff') })] })), worktree.status === 'handed_off' && worktree.handedOffToRunId && (_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", onClick: () => openWorkbench('tasks', worktree.handedOffToRunId), children: t('localAgentsWorktreeOpenHandoff') })), !live && worktree.status === 'active' && review.confirmAction === null && (_jsxs("div", { className: "oct-ins-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null || (review.diffData !== null && !review.diffData.hasChanges), onClick: () => review.setConfirmAction('merge'), children: t('localAgentsWorktreeMerge') }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction('discard'), children: t('localAgentsWorktreeDiscard') })] }))] }), !live && worktree.status === 'active' && review.confirmAction === 'discard' && (_jsxs("div", { className: "dtr-sv-merge-panel", children: [_jsxs("span", { className: "dtr-sv-wt-msg", "data-tone": "error", children: [t('localAgentsWorktreeDiscard'), ": ", _jsx("code", { children: worktree.branch })] }), _jsxs("div", { className: "oct-ins-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", disabled: review.busyAction !== null, onClick: () => { void review.handleDiscard(); }, children: t('localAgentsWorktreeConfirmDiscard') }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction(null), children: t('localAgentsWorktreeCancel') })] })] })), !live && worktree.status === 'active' && review.confirmAction === 'merge' && (_jsxs("div", { className: "dtr-sv-merge-panel", children: [_jsxs("div", { className: "dtr-sv-merge-row", children: [_jsxs("label", { style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12 }, children: [_jsx("input", { type: "radio", name: `dtr-merge-${runId}`, checked: review.mergeStrategy === 'merge', onChange: () => review.setMergeStrategy('merge') }), t('localAgentsWorktreeMergeStrategyMerge')] }), _jsxs("label", { style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontSize: 12 }, children: [_jsx("input", { type: "radio", name: `dtr-merge-${runId}`, checked: review.mergeStrategy === 'squash', onChange: () => review.setMergeStrategy('squash') }), t('localAgentsWorktreeMergeStrategySquash')] })] }), _jsx("input", { type: "text", className: "dtr-sv-merge-input", value: review.commitMessage, disabled: review.busyAction !== null, placeholder: t('localAgentsWorktreeCommitPlaceholder'), onChange: e => review.setCommitMessage(e.currentTarget.value) }), _jsxs("div", { className: "oct-ins-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: review.busyAction !== null, onClick: () => { void review.handleMerge(); }, children: t('localAgentsWorktreeConfirmMerge') }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction(null), children: t('localAgentsWorktreeCancel') })] })] })), review.annotations.length > 0 && (_jsxs("div", { className: "oct-ins-notes-bar", children: [_jsx("span", { children: isZh
                            ? `已暂存 ${review.annotations.length} 条行内批注`
                            : `${review.annotations.length} draft review ${review.annotations.length === 1 ? 'note' : 'notes'}` }), _jsxs("div", { className: "oct-ins-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: !canResume || live || review.busyAction !== null, onClick: () => { void review.handleSendAnnotations(); }, children: review.busyAction === 'notes'
                                    ? t('localAgentsDiffSendingNotes')
                                    : review.annotations.length === 1
                                        ? t('localAgentsDiffSendNotesSingle')
                                        : t('localAgentsDiffSendNotes', { count: review.annotations.length }) }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: review.clearAnnotations, children: t('localAgentsDiffClearNotes') })] })] })), review.feedback && (_jsxs("div", { className: "dtr-sv-merge-panel", children: [_jsx("div", { className: "dtr-sv-wt-msg", "data-tone": review.feedback.tone, children: review.feedback.text }), review.feedback.conflict && canResume && !live && worktree.status === 'active' && (_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: review.busyAction !== null, onClick: () => { void review.handleResolveConflict(); }, children: review.busyAction === 'resolve'
                            ? t('localAgentsWorktreeResolvingConflict')
                            : t('localAgentsWorktreeResolveConflict') }))] })), worktree.status === 'active' && allFiles.length > 0 && (_jsxs("div", { className: "oct-ins-files", children: [_jsxs("label", { className: "oct-search", children: [_jsx("input", { type: "text", value: fileQuery, onChange: e => setFileQuery(e.currentTarget.value), placeholder: t('octopusSearchFiles'), "aria-label": t('octopusSearchFiles') }), fileQuery && (_jsx("button", { type: "button", "aria-label": t('octopusClearSearch'), onClick: () => setFileQuery(''), children: "\u00D7" }))] }), partitioned.generatedCount > 0 && (_jsx("button", { type: "button", className: "oct-ins-gen-btn", "aria-pressed": review.hideGenerated, onClick: () => review.setHideGenerated(!review.hideGenerated), children: _jsx("span", { children: review.hideGenerated
                                ? t('octopusShowGenerated', { count: partitioned.hiddenGeneratedCount })
                                : t('octopusHideGenerated', { count: partitioned.generatedCount }) }) })), filtered.length > 6 && (_jsx("button", { type: "button", className: "oct-ins-gen-btn", "aria-pressed": flatFiles, onClick: () => setFlatFiles(v => !v), children: _jsx("span", { children: t(flatFiles ? 'octopusGroupedFiles' : 'octopusFlatFiles') }) })), _jsx("div", { className: "oct-ins-file-list", children: filtered.length === 0 ? (_jsx("p", { className: "oct-inspector-empty", children: partitioned.hiddenGeneratedCount > 0 && !fileQuery
                                ? t('octopusShowGenerated', { count: partitioned.hiddenGeneratedCount })
                                : t('octopusNoFiles') })) : flatFiles || filtered.length <= 5 ? (filtered.map(file => renderFileRow(file, false))) : (renderTree(treeNodes, 0)) })] }))] }));
}
/** Inline compact worktree panel for standalone narrow right-sidebar tabs outside OctopusWorkbench. */
function WorktreePanel({ runId, worktree, live, canResume, t, review, diffOpen, onDiffOpenChange, selectedFile, onSelectedFileChange, }) {
    const [editingLine, setEditingLine] = React.useState(null);
    const [editingNoteId, setEditingNoteId] = React.useState(null);
    const [noteDraft, setNoteDraft] = React.useState('');
    const { diffData, parsedFiles, fileDiffStates, loadFileDiff, loadingDiff, annotations } = review;
    const summary = diffData?.mode === 'summary';
    React.useEffect(() => {
        if (summary && diffOpen && selectedFile)
            void loadFileDiff(selectedFile);
    }, [summary, diffData, diffOpen, selectedFile, loadFileDiff]);
    const visibleMetas = React.useMemo(() => {
        const all = diffData?.files ?? [];
        return selectedFile ? all.filter(f => f.path === selectedFile) : all;
    }, [diffData?.files, selectedFile]);
    const parsedMap = React.useMemo(() => new Map(parsedFiles.map(f => [f.path, f])), [parsedFiles]);
    const viewModels = React.useMemo(() => visibleMetas.map(meta => buildDiffFileViewModel(meta, fileDiffStates[meta.path]?.parsed ?? parsedMap.get(meta.path))), [visibleMetas, fileDiffStates, parsedMap]);
    const totalAdd = diffData ? diffData.files.reduce((sum, f) => sum + f.additions, 0) : 0;
    const totalDel = diffData ? diffData.files.reduce((sum, f) => sum + f.deletions, 0) : 0;
    const setupChips = worktreeSetupChips(worktree, t);
    const openEditorForLine = (line, existing) => {
        if (!line.annotatable)
            return;
        setEditingLine(line);
        setEditingNoteId(existing?.id ?? null);
        setNoteDraft(existing?.note ?? '');
    };
    const saveCurrentNote = () => {
        if (!editingLine || !noteDraft.trim())
            return;
        review.saveAnnotation(editingLine, noteDraft, editingNoteId);
        setEditingLine(null);
        setEditingNoteId(null);
        setNoteDraft('');
    };
    return (_jsxs("div", { className: "dtr-sv-wt-bar", children: [_jsxs("div", { className: "dtr-sv-wt-row", children: [_jsx("span", { className: "dtr-sv-pill", children: worktreeStatusLabel(worktree, t) }), _jsx("span", { className: "dtr-sv-wt-branch", title: worktree.path, children: worktree.branch }), setupChips.length > 0 && (_jsx("span", { className: "dtr-sv-pill", title: worktree.setup?.warnings?.join('\n') || setupChips.join(' · '), children: setupChips.join(' · ') })), worktree.status === 'active' && diffData && (_jsxs("span", { className: "dtr-sv-wt-stats", children: [_jsx("span", { children: diffData.hasChanges ? t('localAgentsWorktreeFilesCount', { count: diffData.files.length }) : t('localAgentsWorktreeNoChanges') }), totalAdd > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", totalAdd] }), totalDel > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", totalDel] })] })), worktree.status === 'handed_off' && worktree.handedOffToRunId && (_jsx("div", { className: "dtr-sv-wt-actions", children: _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", onClick: () => openLocalAgentRunInSidebar(worktree.handedOffToRunId), children: t('localAgentsWorktreeOpenHandoff') }) })), worktree.status === 'active' && (_jsxs("div", { className: "dtr-sv-wt-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn", disabled: loadingDiff, onClick: () => {
                                    onDiffOpenChange(!diffOpen);
                                }, children: loadingDiff
                                    ? t('localAgentsWorktreeLoadingDiff')
                                    : diffOpen
                                        ? t('localAgentsWorktreeHideDiff')
                                        : t('localAgentsWorktreeShowDiff') }), !live && review.confirmAction === 'discard' ? (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", disabled: review.busyAction !== null, onClick: () => { void review.handleDiscard(); }, children: t('localAgentsWorktreeConfirmDiscard') }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction(null), children: t('localAgentsWorktreeCancel') })] })) : !live && review.confirmAction !== 'merge' ? (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: review.busyAction !== null || (diffData !== null && !diffData.hasChanges), onClick: () => review.setConfirmAction('merge'), children: t('localAgentsWorktreeMerge') }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction('discard'), children: t('localAgentsWorktreeDiscard') })] })) : null] }))] }), !live && worktree.status === 'active' && review.confirmAction === 'merge' && (_jsxs("div", { className: "dtr-sv-merge-panel", children: [_jsxs("div", { className: "dtr-sv-merge-row", children: [_jsxs("label", { style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }, children: [_jsx("input", { type: "radio", name: `dtr-merge-${runId}`, checked: review.mergeStrategy === 'merge', onChange: () => review.setMergeStrategy('merge') }), t('localAgentsWorktreeMergeStrategyMerge')] }), _jsxs("label", { style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }, children: [_jsx("input", { type: "radio", name: `dtr-merge-${runId}`, checked: review.mergeStrategy === 'squash', onChange: () => review.setMergeStrategy('squash') }), t('localAgentsWorktreeMergeStrategySquash')] })] }), _jsxs("div", { className: "dtr-sv-merge-row", children: [_jsx("input", { type: "text", className: "dtr-sv-merge-input", value: review.commitMessage, disabled: review.busyAction !== null, placeholder: t('localAgentsWorktreeCommitPlaceholder'), onChange: e => review.setCommitMessage(e.currentTarget.value) }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: review.busyAction !== null, onClick: () => { void review.handleMerge(); }, children: t('localAgentsWorktreeConfirmMerge') }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: () => review.setConfirmAction(null), children: t('localAgentsWorktreeCancel') })] })] })), review.feedback && (_jsxs("div", { className: "dtr-sv-wt-row", children: [_jsx("div", { className: "dtr-sv-wt-msg", "data-tone": review.feedback.tone, style: { flex: '1 1 auto' }, children: review.feedback.text }), review.feedback.conflict && canResume && !live && worktree.status === 'active' && (_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: review.busyAction !== null, onClick: () => { void review.handleResolveConflict(); }, children: review.busyAction === 'resolve'
                            ? t('localAgentsWorktreeResolvingConflict')
                            : t('localAgentsWorktreeResolveConflict') }))] })), diffOpen && diffData && (_jsxs("div", { className: "dtr-sv-diff-panel", children: [diffData.hasChanges && (_jsxs("div", { className: "dtr-sv-diff-toolbar", children: [_jsx("span", { style: { color: 'var(--dsw-alias-label-tertiary, #888)' }, children: t('localAgentsDiffAnnotateHint') }), annotations.length > 0 && (_jsxs("div", { className: "dtr-sv-wt-actions", style: { marginLeft: 0 }, children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: !canResume || live || review.busyAction !== null, onClick: () => { void review.handleSendAnnotations(); }, children: review.busyAction === 'notes'
                                            ? t('localAgentsDiffSendingNotes')
                                            : annotations.length === 1
                                                ? t('localAgentsDiffSendNotesSingle')
                                                : t('localAgentsDiffSendNotes', { count: annotations.length }) }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: review.busyAction !== null, onClick: () => {
                                            review.clearAnnotations();
                                            setEditingLine(null);
                                            setEditingNoteId(null);
                                            setNoteDraft('');
                                        }, children: t('localAgentsDiffClearNotes') })] }))] })), diffData.files.length > 0 && (_jsxs("div", { className: "dtr-sv-diff-files", children: [_jsxs("button", { type: "button", className: "dtr-sv-diff-file-chip", "data-active": selectedFile === null ? '1' : '0', onClick: () => onSelectedFileChange(null), children: [t('localAgentsDiffAllFiles'), " (", diffData.files.length, ")"] }), diffData.files.map(file => (_jsxs("button", { type: "button", className: "dtr-sv-diff-file-chip", "data-active": selectedFile === file.path ? '1' : '0', onClick: () => onSelectedFileChange(selectedFile === file.path ? null : file.path), children: [_jsxs("span", { children: ["[", statusInitial(file.status), "]"] }), _jsx("span", { children: file.path }), file.additions > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", file.additions] }), file.deletions > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", file.deletions] })] }, file.path)))] })), viewModels.length > 0 ? (_jsx("div", { className: "dtr-sv-diff-code", children: viewModels.map(vm => (_jsxs(React.Fragment, { children: [_jsx("div", { className: "dtr-sv-diff-file-head", children: vm.path }), summary && _jsx(FileDiffLoadNotice, { compact: true, file: vm.meta, state: fileDiffStates[vm.path], isZh: t('language') === 'zh', onRequest: force => { void loadFileDiff(vm.path, { force: !!force }); } }), vm.unifiedRows.map(row => {
                                    if (row.kind === 'hunk') {
                                        return (_jsx("div", { className: "dtr-sv-diff-line", "data-kind": "hunk", children: _jsxs("span", { className: "dtr-sv-diff-text", children: [row.rangeText, " ", row.contextText] }) }, row.id));
                                    }
                                    if (row.kind === 'notice') {
                                        return (_jsx("div", { className: "dtr-sv-wt-msg", style: { padding: '2px 10px' }, children: row.text }, row.id));
                                    }
                                    const { line } = row;
                                    const attachedNotes = line.raw.annotatable
                                        ? annotations.filter(a => a.file === line.raw.file && a.line === line.anchorLine && a.side === line.side)
                                        : [];
                                    const isEditing = editingLine?.id === line.raw.id;
                                    return (_jsxs(React.Fragment, { children: [_jsxs("div", { className: "dtr-sv-diff-line", "data-kind": line.kind, "data-annotatable": line.raw.annotatable ? '1' : '0', title: line.raw.annotatable ? t('localAgentsDiffAddNote') : undefined, onClick: () => { if (line.raw.annotatable)
                                                    openEditorForLine(line.raw); }, children: [_jsxs("span", { className: "dtr-sv-diff-gutter", children: [_jsx("span", { className: "dtr-sv-diff-plus", children: line.raw.annotatable ? '+' : '' }), _jsx("span", { children: line.oldLine ?? '' }), _jsx("span", { children: line.newLine ?? '' })] }), _jsx("span", { className: "dtr-sv-diff-text", children: line.content || ' ' })] }), attachedNotes.map(note => (_jsxs("div", { className: "dtr-sv-note-card", children: [_jsx("div", { className: "dtr-sv-note-text", children: note.note }), _jsxs("div", { className: "dtr-sv-note-actions", children: [_jsx("button", { type: "button", className: "dtr-sv-btn", onClick: () => openEditorForLine(line.raw, note), children: t('localAgentsDiffEditNote') }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", onClick: () => review.deleteAnnotation(note.id), children: t('localAgentsDiffDeleteNote') })] })] }, note.id))), isEditing && (_jsxs("div", { className: "dtr-sv-note-box", children: [_jsx("textarea", { className: "dtr-sv-textarea", rows: 2, autoFocus: true, value: noteDraft, placeholder: t('localAgentsDiffNotePlaceholder'), onChange: e => setNoteDraft(e.target.value), onKeyDown: e => {
                                                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                                                e.preventDefault();
                                                                saveCurrentNote();
                                                            }
                                                            else if (e.key === 'Escape') {
                                                                e.preventDefault();
                                                                setEditingLine(null);
                                                                setEditingNoteId(null);
                                                                setNoteDraft('');
                                                            }
                                                        } }), _jsxs("div", { className: "dtr-sv-wt-actions", style: { marginLeft: 0 }, children: [_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: !noteDraft.trim(), onClick: saveCurrentNote, children: t('localAgentsDiffSaveNote') }), _jsx("button", { type: "button", className: "dtr-sv-btn", onClick: () => { setEditingLine(null); setEditingNoteId(null); setNoteDraft(''); }, children: t('localAgentsWorktreeCancel') })] })] }))] }, row.id));
                                })] }, vm.path))) })) : (_jsx("div", { className: "dtr-sv-wt-msg", style: { padding: '8px 10px' }, children: t('localAgentsWorktreeNoChanges') }))] }))] }));
}
export function LocalAgentSessionView({ t, useTabInfo }) {
    const { tab } = useTabInfo();
    const runId = parseLocalAgentRunAddress(tab.contentId);
    if (!runId) {
        return (_jsxs("div", { className: "dtr-sv", children: [_jsx("style", { children: SESSION_VIEW_STYLES }), _jsx("div", { className: "dtr-sv-empty", children: t('localAgentsSessionNotFound') })] }));
    }
    // Key by runId so tab reuse never leaks scroll pin, stopping, composer, or diff state across runs.
    return _jsx(LocalAgentSessionInner, { runId: runId, t: t }, runId);
}
export function LocalAgentSessionInner({ runId, t, workbench = false, onRequestDelete, parentSessionTitle, fullDiffOpen = false, fullDiffFocusFile = null, onOpenFullDiff, onCloseFullDiff, onFullDiffFocusHandled, }) {
    const { run, loading, notFound, error, refresh, cancel, resume, queueAction, handoff } = useLocalAgentRunDetail(runId);
    const [now, setNow] = React.useState(() => Date.now());
    const [stopping, setStopping] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [sending, setSending] = React.useState(false);
    const [steering, setSteering] = React.useState(false);
    const [resumeError, setResumeError] = React.useState(null);
    const [agentStatuses, setAgentStatuses] = React.useState([]);
    const [selectedModel, setSelectedModel] = React.useState('');
    const [selectedEffort, setSelectedEffort] = React.useState('');
    const [handoffOpen, setHandoffOpen] = React.useState(false);
    const [handoffTarget, setHandoffTarget] = React.useState('codex');
    const [handoffModel, setHandoffModel] = React.useState('');
    const [handoffEffort, setHandoffEffort] = React.useState('');
    const [handoffApproval, setHandoffApproval] = React.useState('auto');
    const [handoffShareWorktree, setHandoffShareWorktree] = React.useState(true);
    const [handoffNote, setHandoffNote] = React.useState('');
    const [handoffBusy, setHandoffBusy] = React.useState(false);
    const [handoffError, setHandoffError] = React.useState(null);
    const [diffOpen, setDiffOpen] = React.useState(false);
    const [selectedDiffFile, setSelectedDiffFile] = React.useState(null);
    const [inspectorChoice, setInspectorChoice] = React.useState(null);
    const inspectorOpen = inspectorChoice ?? (run?.worktree?.status === 'active');
    React.useEffect(() => { setInspectorChoice(null); }, [runId]);
    const scrollRef = React.useRef(null);
    const pinnedRef = React.useRef(true);
    const live = run ? isLocalAgentRunLive(run.phase) : false;
    const sendReviewFollowUp = React.useCallback(async (promptText) => {
        pinnedRef.current = true;
        setResumeError(null);
        const res = await resume(promptText);
        if (!res.ok) {
            setResumeError(res.error);
            return { ok: false, error: res.error };
        }
        return { ok: true };
    }, [resume]);
    const closeReviewViews = React.useCallback(() => {
        setDiffOpen(false);
        onCloseFullDiff?.();
    }, [onCloseFullDiff]);
    const review = useWorktreeReview({
        runId,
        worktree: run?.worktree,
        live,
        canResume: Boolean(run?.canResume),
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
        const controller = new AbortController();
        void fetchLocalAgentStatuses({ refresh: false, signal: controller.signal }).then(res => {
            if (!controller.signal.aborted && res.ok) {
                setAgentStatuses(res.agents);
            }
        });
        return () => controller.abort();
    }, []);
    React.useEffect(() => {
        if (!run?.agent)
            return;
        const other = agentStatuses.find(s => s.id !== run.agent && s.enabled && s.available)?.id ?? run.agent;
        setHandoffTarget(other);
        setHandoffModel('');
        setHandoffEffort('');
    }, [run?.agent, agentStatuses]);
    React.useEffect(() => {
        if (!live) {
            setStopping(false);
            setSteering(false);
            return;
        }
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [live]);
    const transcriptCount = run?.transcript?.length ?? 0;
    const lastUpdatedAt = run?.updatedAt ?? 0;
    React.useEffect(() => {
        const el = scrollRef.current;
        if (!el || !pinnedRef.current)
            return;
        el.scrollTop = el.scrollHeight;
    }, [transcriptCount, lastUpdatedAt, run?.response]);
    const handleScroll = () => {
        const el = scrollRef.current;
        if (!el)
            return;
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        pinnedRef.current = distance < 64;
    };
    const overrideOptions = () => ({
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { effort: selectedEffort } : {}),
    });
    const handleSendFollowUp = async () => {
        const text = draft.trim();
        if (!text || sending || steering)
            return;
        if (live) {
            setSending(true);
            setResumeError(null);
            const res = await queueAction({ action: 'enqueue', prompt: text, ...overrideOptions() });
            setSending(false);
            if (res.ok) {
                setDraft('');
            }
            else {
                setResumeError(res.error);
            }
            return;
        }
        if (!run?.canResume)
            return;
        setSending(true);
        setResumeError(null);
        pinnedRef.current = true;
        const res = await resume(text, overrideOptions());
        setSending(false);
        if (res.ok) {
            setDraft('');
        }
        else {
            setResumeError(res.error);
        }
    };
    const handleSteerNow = async (overridePrompt, itemId, itemModel, itemEffort) => {
        const text = (overridePrompt ?? draft).trim();
        if (!text || sending || steering)
            return;
        setSteering(true);
        setResumeError(null);
        pinnedRef.current = true;
        const opts = overridePrompt !== undefined
            ? { ...(itemModel ? { model: itemModel } : {}), ...(itemEffort ? { effort: itemEffort } : {}) }
            : overrideOptions();
        const res = await queueAction({
            action: 'steer',
            prompt: text,
            ...(itemId ? { itemId } : {}),
            ...opts,
        });
        setSteering(false);
        if (res.ok) {
            if (overridePrompt === undefined)
                setDraft('');
        }
        else {
            setResumeError(res.error);
        }
    };
    const handleConfirmHandoff = async () => {
        if (!run || live || handoffBusy)
            return;
        setHandoffBusy(true);
        setHandoffError(null);
        const res = await handoff({
            targetAgent: handoffTarget,
            ...(handoffModel ? { model: handoffModel } : {}),
            ...(handoffEffort ? { effort: handoffEffort } : {}),
            ...(handoffNote.trim() ? { prompt: handoffNote.trim() } : {}),
            ...(handoffTarget === 'agy' ? { approvalPolicy: handoffApproval } : {}),
            shareWorktree: Boolean(run.worktree?.status === 'active' && handoffShareWorktree),
        });
        setHandoffBusy(false);
        if (res.ok) {
            setHandoffOpen(false);
            setHandoffNote('');
            if (workbench)
                openWorkbench('tasks', res.runId);
            else
                openLocalAgentRunInSidebar(res.runId);
        }
        else {
            setHandoffError(res.error);
        }
    };
    const transcript = run?.transcript ?? [];
    const groupedEntries = React.useMemo(() => groupTranscriptEntries(transcript, live), [transcript, live]);
    if (loading && !run) {
        return (_jsxs("div", { className: "dtr-sv", children: [_jsx("style", { children: SESSION_VIEW_STYLES }), _jsx("div", { className: "dtr-sv-empty", children: t('localAgentsSessionLoading') })] }));
    }
    if (notFound || !run) {
        return (_jsxs("div", { className: "dtr-sv", children: [_jsx("style", { children: SESSION_VIEW_STYLES }), _jsx("div", { className: "dtr-sv-empty", children: error ? `${t('localAgentsSessionNotFound')} (${error})` : t('localAgentsSessionNotFound') })] }));
    }
    const agentName = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
    const modelSpec = run.model ? `${run.model}${run.effort ? ` · ${run.effort}` : ''}` : undefined;
    const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
    const tokens = summarizeRunTokens(run.usage);
    const reviewVerdict = run.review?.status === 'reviewed'
        ? (typeof run.review.decision?.decision === 'string'
            ? String(run.review.decision.decision)
            : 'approve')
        : undefined;
    const hasUserItemInTranscript = transcript.some(item => item.kind === 'user');
    const hasMessageInTranscript = transcript.some(item => item.kind === 'message');
    const currentAgentStatus = run.agent ? agentStatuses.find(s => s.id === run.agent) : undefined;
    const currentAgentModels = currentAgentStatus?.models ?? [];
    const activeModelId = selectedModel || run.model || '';
    const activeModelEntry = currentAgentModels.find(m => m.id === activeModelId);
    const currentEfforts = activeModelEntry?.efforts ?? [];
    const readyHandoffAgents = agentStatuses.filter(s => s.enabled && s.available && s.models.length > 0);
    const handoffTargetStatus = agentStatuses.find(s => s.id === handoffTarget);
    const handoffModels = handoffTargetStatus?.models ?? [];
    const handoffModelEntry = handoffModels.find(m => m.id === handoffModel);
    const handoffEfforts = handoffModelEntry?.efforts ?? [];
    const queuedPrompts = run.queuedPrompts ?? [];
    const showComposer = Boolean(run.canResume || live);
    const worktreeDiff = review.diffData;
    const inspector = run.worktree ? (workbench ? (_jsx(WorktreeInspectorOverview, { runId: run.runId, worktree: run.worktree, live: live, canResume: Boolean(run.canResume), t: t, review: review, onOpenFullDiff: (file) => onOpenFullDiff?.(file ?? null) })) : (_jsx(WorktreePanel, { runId: run.runId, worktree: run.worktree, live: live, canResume: Boolean(run.canResume), t: t, review: review, diffOpen: diffOpen, onDiffOpenChange: setDiffOpen, selectedFile: selectedDiffFile, onSelectedFileChange: setSelectedDiffFile }))) : workbench ? (_jsx("p", { className: "oct-inspector-empty", children: run.readOnly ? t('octopusReadOnly') : t('octopusDirectWrite') })) : null;
    const session = (_jsxs("div", { className: "dtr-sv", children: [_jsx("style", { children: SESSION_VIEW_STYLES }), _jsxs("div", { className: "dtr-sv-header", children: [_jsxs("div", { className: "dtr-sv-top", children: [_jsx("span", { className: "dtr-sv-dot", "data-state": dotStateForRun(run.phase) }), _jsx("span", { className: "dtr-sv-title", title: run.description, children: run.description }), _jsxs("div", { className: "dtr-sv-actions", children: [!live && readyHandoffAgents.length > 0 && (_jsx("button", { type: "button", className: "dtr-sv-btn", onClick: () => {
                                            setHandoffOpen(v => !v);
                                            setHandoffError(null);
                                        }, children: t('localAgentsHandoffBtn') })), live && run.canCancel && (_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", disabled: stopping, onClick: () => {
                                            setStopping(true);
                                            void cancel().then(ok => {
                                                if (!ok)
                                                    setStopping(false);
                                            });
                                        }, children: stopping ? t('localAgentsStopping') : t('localAgentsStop') })), workbench && _jsxs("button", { type: "button", className: "dtr-sv-btn oct-inspector-toggle", "aria-expanded": inspectorOpen, onClick: () => setInspectorChoice(!inspectorOpen), children: [_jsxs("svg", { viewBox: "0 0 16 16", width: "14", height: "14", fill: "none", stroke: "currentColor", strokeWidth: "1.4", "aria-hidden": "true", children: [_jsx("circle", { cx: "4", cy: "3", r: "1.5" }), _jsx("circle", { cx: "12", cy: "4", r: "1.5" }), _jsx("circle", { cx: "4", cy: "13", r: "1.5" }), _jsx("path", { d: "M4 4.5v7M12 5.5c0 4-8 2-8 6" })] }), t('octopusInspector'), run.worktree?.status === 'active' && _jsx("span", { className: "oct-inspector-indicator", children: worktreeDiff?.files.length || '•' })] }), _jsx("button", { type: "button", className: "dtr-sv-btn", onClick: refresh, children: t('localAgentsRefresh') }), workbench && onRequestDelete && _jsx("button", { type: "button", className: "dtr-sv-btn oct-header-delete", "aria-label": t('octopusDelete'), title: t('octopusDelete'), onClick: () => onRequestDelete(run), children: _jsx("svg", { viewBox: "0 0 16 16", width: "15", height: "15", fill: "none", stroke: "currentColor", strokeWidth: "1.35", strokeLinecap: "round", "aria-hidden": "true", children: _jsx("path", { d: "M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5" }) }) })] })] }), workbench ? _jsxs("div", { className: "dtr-sv-meta oct-session-meta", children: [_jsx("span", { children: [phaseLabel(run.phase, t), agentName, run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '', run.worktree ? t('localAgentsWorktreeTag') : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'), formatRunDuration(elapsedMs), tokens].filter(Boolean).join(' · ') }), _jsxs("details", { className: "oct-routing-details", children: [_jsx("summary", { children: t('octopusRoutingDetails') }), _jsxs("div", { className: "oct-routing-tray", children: [parentSessionTitle && _jsxs("p", { children: [t('octopusParentSession'), ": ", parentSessionTitle] }), run.accountId && _jsxs("p", { children: [t('octopusAccount'), ": ", run.accountId] }), run.evidence?.approvalPolicy && _jsxs("p", { children: [t('octopusApproval'), ": ", executionLabel(run.evidence.approvalPolicy, t)] }), reviewVerdict && _jsxs("p", { children: ["\u2713 ", reviewVerdict, run.review?.reviewer ? ` (${run.review.reviewer})` : ''] }), run.routeSummary && _jsx("p", { children: executionLabel(run.routeSummary, t) }), (worktreeDiff || run.evidence?.changedFiles) && _jsx("p", { children: t('octopusFileCount', { count: worktreeDiff?.files.length ?? run.evidence?.changedFiles?.length ?? 0 }) })] })] })] }) : _jsxs("div", { className: "dtr-sv-meta", children: [_jsxs("span", { children: [phaseLabel(run.phase, t), " \u00B7 ", agentName] }), modelSpec && _jsx("span", { className: "dtr-sv-pill", children: modelSpec }), _jsx("span", { className: "dtr-sv-pill", children: isBuiltinId(run.category) ? BUILTINS[run.category][t('language') === 'zh' ? 'zh' : 'en'].name : run.category }), _jsx("span", { className: "dtr-sv-pill", children: run.worktree ? t('localAgentsWorktreeTag') : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag') }), run.background && _jsx("span", { className: "dtr-sv-pill", children: t('localAgentsBackgroundTag') }), _jsx("span", { children: formatRunDuration(elapsedMs) }), tokens && _jsx("span", { children: tokens }), run.accountId && _jsx("span", { className: "dtr-sv-pill", children: run.accountId }), run.evidence?.approvalPolicy && _jsx("span", { children: executionLabel(run.evidence.approvalPolicy, t) }), hasWorkbench() && !workbench && _jsx("button", { type: "button", className: "dtr-sv-btn", onClick: () => openWorkbench('tasks', runId), children: t('octopusJump') }), !workbench && run.routeSummary && _jsx("span", { children: executionLabel(run.routeSummary, t) }), run.review?.status === 'reviewed' && (_jsxs("span", { children: ["\u2713 ", reviewVerdict, run.review.reviewer ? ` (${run.review.reviewer})` : ''] }))] })] }), handoffOpen && !live && (_jsxs("div", { className: "dtr-sv-handoff-bar", children: [_jsx("div", { className: "dtr-sv-wt-row", style: { fontWeight: 550 }, children: _jsx("span", { children: t('localAgentsHandoffTitle') }) }), _jsxs("div", { className: "dtr-sv-merge-row", children: [_jsx(OctopusSelect, { className: "dtr-sv-select", variant: "inline", size: "sm", searchable: false, "aria-label": t('localAgentsHandoffTarget'), value: handoffTarget, onChange: next => {
                                    setHandoffTarget(next);
                                    setHandoffModel('');
                                    setHandoffEffort('');
                                }, options: agentStatuses.map(({ id, label }) => ({
                                    value: id,
                                    label: formatLocalAgentLabel(id, label),
                                })) }), _jsx(OctopusSelect, { className: "dtr-sv-select", variant: "inline", size: "sm", minMenuWidth: 240, searchPlaceholder: t('searchModels'), emptyText: t('noModels'), "aria-label": t('localAgentsModelLabel'), value: handoffModel, onChange: next => {
                                    setHandoffModel(next);
                                    setHandoffEffort('');
                                }, options: [
                                    { value: '', label: t('localAgentsHandoffModelAuto') },
                                    ...handoffModels.map(m => ({
                                        value: m.id,
                                        label: m.label,
                                        detail: m.label === m.id ? undefined : m.id,
                                    })),
                                ] }), handoffModel && handoffEfforts.length > 0 && (_jsx(OctopusSelect, { className: "dtr-sv-select", variant: "inline", size: "sm", searchable: false, "aria-label": t('localAgentsEffortLabel'), value: handoffEffort, onChange: setHandoffEffort, options: [
                                    { value: '', label: t('localAgentsSwitchEffortKeep') },
                                    ...handoffEfforts.map(level => ({ value: level, label: level })),
                                ] }))] }), run.worktree?.status === 'active' && (_jsxs("label", { style: { display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }, children: [_jsx("input", { type: "checkbox", checked: handoffShareWorktree, onChange: e => setHandoffShareWorktree(e.currentTarget.checked) }), t('localAgentsHandoffShareWorktree')] })), _jsxs("div", { className: "dtr-sv-merge-row", children: [_jsx("input", { type: "text", className: "dtr-sv-merge-input", value: handoffNote, disabled: handoffBusy, placeholder: t('localAgentsHandoffNotePlaceholder'), onChange: e => setHandoffNote(e.currentTarget.value) }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: handoffBusy, onClick: () => { void handleConfirmHandoff(); }, children: handoffBusy ? t('localAgentsHandoffBusy') : t('localAgentsHandoffConfirm') }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: handoffBusy, onClick: () => setHandoffOpen(false), children: t('localAgentsWorktreeCancel') })] }), handoffTarget === 'agy' && (_jsxs("label", { className: "dtr-sv-handoff-approval", children: [_jsx("span", { children: t('octopusApproval') }), _jsx(OctopusSelect, { variant: "inline", size: "sm", searchable: false, "aria-label": t('octopusApproval'), value: handoffApproval, onChange: next => setHandoffApproval(next), options: ['auto', 'review', 'file-only'].map(p => ({
                                    value: p,
                                    label: executionLabel(p, t),
                                    detail: p,
                                })) })] })), handoffError && _jsx("div", { className: "dtr-sv-wt-msg", "data-tone": "error", children: handoffError })] })), !workbench && inspector, _jsxs("div", { ref: scrollRef, className: "dtr-sv-scroll", onScroll: handleScroll, children: [run.prompt && !hasUserItemInTranscript && _jsx(PromptBubble, { prompt: run.prompt, t: t }), _jsxs("div", { className: "dtr-sv-stream", children: [groupedEntries.map(entry => {
                                if (entry.kind === 'step-group') {
                                    return _jsx(StepGroupRow, { group: entry, t: t }, entry.id);
                                }
                                const item = entry.item;
                                if (item.kind === 'user') {
                                    return _jsx(PromptBubble, { prompt: item.text, t: t }, item.id);
                                }
                                if (item.kind === 'status') {
                                    return (_jsxs("div", { className: "dtr-sv-status", "data-tone": item.tone ?? 'neutral', children: [_jsxs("span", { children: ["\u25B8 ", item.title] }), item.detail && _jsx("span", { className: "dtr-sv-status-detail", children: item.detail })] }, item.id));
                                }
                                if (item.kind === 'thinking') {
                                    return _jsx(ThinkingRow, { item: item, t: t }, item.id);
                                }
                                if (item.kind === 'tool') {
                                    return _jsx(ToolItemRow, { item: item, t: t }, item.id);
                                }
                                return (_jsxs("div", { className: "dtr-sv-msg", children: [_jsx(SimpleMarkdown, { text: item.text }), item.streaming && live && _jsx("span", { className: "dtr-sv-cursor", "aria-hidden": true })] }, item.id));
                            }), !hasMessageInTranscript && (run.response ?? run.responsePreview) && (_jsx("div", { className: "dtr-sv-msg", children: _jsx(SimpleMarkdown, { text: run.response ?? run.responsePreview ?? '' }) })), !workbench && !live && run.worktree?.status === 'active' && worktreeDiff?.hasChanges && (_jsxs("div", { className: "dtr-sv-changes-card", children: [_jsxs("div", { className: "dtr-sv-changes-head", children: [_jsxs("span", { className: "dtr-sv-wt-stats", children: [_jsx("strong", { children: worktreeDiff.files.length === 1
                                                            ? t('localAgentsChangesSummarySingle')
                                                            : t('localAgentsChangesSummaryTitle', { count: worktreeDiff.files.length }) }), (() => {
                                                        const add = worktreeDiff.files.reduce((s, f) => s + f.additions, 0);
                                                        const del = worktreeDiff.files.reduce((s, f) => s + f.deletions, 0);
                                                        return (_jsxs(_Fragment, { children: [add > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", add] }), del > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", del] })] }));
                                                    })()] }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", onClick: () => {
                                                    setSelectedDiffFile(null);
                                                    setDiffOpen(true);
                                                }, children: t('localAgentsChangesSummaryOpen') })] }), _jsx("div", { className: "dtr-sv-diff-files", style: { padding: 0, borderBottom: 0 }, children: worktreeDiff.files.slice(0, 8).map(file => (_jsxs("button", { type: "button", className: "dtr-sv-diff-file-chip", onClick: () => {
                                                setSelectedDiffFile(file.path);
                                                setDiffOpen(true);
                                            }, children: [_jsxs("strong", { children: ["[", statusInitial(file.status), "]"] }), " ", file.path, ' ', file.additions > 0 && _jsxs("span", { className: "dtr-sv-add", children: ["+", file.additions] }), file.deletions > 0 && _jsxs("span", { className: "dtr-sv-del", children: ["-", file.deletions] })] }, file.path))) })] })), live && (_jsxs("div", { className: "dtr-sv-status", "data-tone": "info", children: [_jsx("span", { className: "dtr-sv-dot", "data-state": "ongoing" }), _jsx("span", { children: run.phaseDetail ?? t('localAgentsPhaseRunning') })] }))] })] }), showComposer ? (_jsx("div", { className: "dtr-sv-composer-shell", children: _jsxs("div", { className: "dtr-sv-composer", children: [queuedPrompts.length > 0 && (_jsxs("div", { className: "dtr-sv-queue-strip", children: [_jsxs("div", { className: "dtr-sv-queue-head", children: [_jsx("span", { children: run.queuePaused
                                                ? t('localAgentsQueuePaused')
                                                : t('localAgentsQueueTitle', { count: queuedPrompts.length }) }), _jsxs("div", { className: "dtr-sv-wt-actions", style: { marginLeft: 0 }, children: [run.queuePaused && (_jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", onClick: () => { void queueAction({ action: 'resume-queue' }); }, children: t('localAgentsQueueResume') })), _jsx("button", { type: "button", className: "dtr-sv-btn", onClick: () => { void queueAction({ action: 'clear' }); }, children: t('localAgentsQueueClear') })] })] }), queuedPrompts.map(item => (_jsxs("div", { className: "dtr-sv-queue-item", children: [_jsx("span", { className: "dtr-sv-queue-text", title: item.prompt, children: item.prompt }), (item.model || item.effort) && (_jsx("span", { className: "dtr-sv-pill", children: [item.model, item.effort].filter(Boolean).join(' · ') })), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: steering, onClick: () => { void handleSteerNow(item.prompt, item.id, item.model, item.effort); }, children: t('localAgentsQueueSteer') }), _jsx("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-danger", "aria-label": t('localAgentsDiffDeleteNote'), onClick: () => { void queueAction({ action: 'remove', itemId: item.id }); }, children: "\u00D7" })] }, item.id)))] })), resumeError && _jsx("div", { className: "dtr-sv-wt-msg", "data-tone": "error", children: resumeError }), _jsxs("div", { className: "dtr-sv-composer-row", children: [_jsx("textarea", { className: "dtr-sv-textarea", rows: 2, value: draft, disabled: sending || steering, placeholder: live ? t('localAgentsQueuePlaceholder') : t('localAgentsResumePlaceholder'), onChange: e => setDraft(e.target.value), onKeyDown: e => {
                                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                                            e.preventDefault();
                                            if (live) {
                                                void handleSteerNow();
                                            }
                                            else {
                                                void handleSendFollowUp();
                                            }
                                        }
                                        else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                            e.preventDefault();
                                            void handleSendFollowUp();
                                        }
                                    } }), currentAgentModels.length > 0 && (_jsxs("div", { className: "dtr-sv-composer-controls", children: [_jsx(OctopusSelect, { variant: "compact", size: "sm", minMenuWidth: 250, searchPlaceholder: t('searchModels'), emptyText: t('noModels'), "aria-label": t('localAgentsModelLabel'), value: selectedModel, onChange: next => {
                                                setSelectedModel(next);
                                                setSelectedEffort('');
                                            }, options: [
                                                {
                                                    value: '',
                                                    label: run.model ? (currentAgentModels.find(m => m.id === run.model)?.label ?? run.model) : t('localAgentsSwitchModelKeep'),
                                                    detail: run.model ? `${t('localAgentsSwitchModelKeep')} · ${run.model}` : undefined,
                                                },
                                                ...currentAgentModels.map(m => ({
                                                    value: m.id,
                                                    label: m.label,
                                                    detail: m.label === m.id ? undefined : m.id,
                                                })),
                                            ] }), currentEfforts.length > 0 && (_jsx(OctopusSelect, { variant: "compact", size: "sm", minMenuWidth: 148, searchable: false, "aria-label": t('localAgentsEffortLabel'), value: selectedEffort, onChange: setSelectedEffort, options: [
                                                {
                                                    value: '',
                                                    label: run.effort ? run.effort : t('localAgentsSwitchEffortKeep'),
                                                    detail: run.effort ? t('localAgentsSwitchEffortKeep') : undefined,
                                                },
                                                ...currentEfforts.map(level => ({ value: level, label: level })),
                                            ] }))] })), _jsxs("div", { className: "dtr-sv-composer-actions", children: [workbench && _jsx("span", { className: "oct-enter-hint", children: "Enter" }), live ? (_jsxs("div", { className: "dtr-sv-send-actions", children: [_jsxs("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: sending || steering || !draft.trim(), onClick: () => { void handleSendFollowUp(); }, children: [sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd'), workbench && _jsx(SendArrow, {})] }), _jsx("button", { type: "button", className: "dtr-sv-btn", disabled: sending || steering || !draft.trim(), onClick: () => { void handleSteerNow(); }, children: steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer') })] })) : (_jsxs("button", { type: "button", className: "dtr-sv-btn dtr-sv-btn-primary", disabled: sending || !draft.trim(), onClick: () => { void handleSendFollowUp(); }, children: [sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend'), workbench && _jsx(SendArrow, {})] }))] })] })] }) })) : (_jsxs("div", { className: "dtr-sv-footer", children: [_jsx("span", { children: live
                            ? t('localAgentsFooterRunning', { agent: agentName })
                            : run.phase === 'completed'
                                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                                : run.phase === 'killed'
                                    ? t('localAgentsFooterKilled')
                                    : t('localAgentsFooterFailed') }), run.threadId && (_jsx("span", { className: "dtr-sv-status-detail", title: run.threadId, children: run.threadId.length > 18 ? `${run.threadId.slice(0, 18)}…` : run.threadId }))] }))] }));
    if (!workbench)
        return session;
    const showingFullDiff = Boolean(fullDiffOpen && run.worktree);
    return (_jsxs(_Fragment, { children: [_jsxs("div", { className: "oct-session", "data-inspector-open": inspectorOpen, hidden: showingFullDiff, children: [_jsx("section", { className: "oct-control", children: session }), _jsxs("aside", { className: "oct-inspector", hidden: !inspectorOpen, children: [_jsxs("div", { className: "oct-inspector-head", children: [_jsx("h3", { children: t('octopusChanges') }), _jsx("button", { type: "button", className: "oct-icon-button", "aria-label": t('octopusClose'), onClick: () => setInspectorChoice(false), children: "\u00D7" })] }), inspector] })] }), showingFullDiff && run.worktree && (_jsx(WorktreeDiffReviewer, { runId: run.runId, worktree: run.worktree, diffData: review.diffData, parsedFiles: review.parsedFiles, fileDiffStates: review.fileDiffStates, loadFileDiff: review.loadFileDiff, loadingDiff: review.loadingDiff, live: live, canResume: Boolean(run.canResume), t: t, focusFile: fullDiffFocusFile, onFocusFileHandled: onFullDiffFocusHandled, onClose: () => onCloseFullDiff?.(), onRefresh: () => { void review.loadDiff(); }, diffMode: review.diffMode, onDiffModeChange: review.setDiffMode, wrapLines: review.wrapLines, onWrapLinesChange: review.setWrapLines, ignoreWhitespace: review.ignoreWhitespace, onIgnoreWhitespaceChange: review.setIgnoreWhitespace, hideGenerated: review.hideGenerated, onHideGeneratedChange: review.setHideGenerated, viewedFiles: review.viewedFiles, onToggleViewed: review.toggleViewed, annotations: review.annotations, onSaveAnnotation: review.saveAnnotation, onDeleteAnnotation: review.deleteAnnotation, onClearAnnotations: review.clearAnnotations, onSendAnnotations: review.handleSendAnnotations, confirmAction: review.confirmAction, onConfirmActionChange: review.setConfirmAction, mergeStrategy: review.mergeStrategy, onMergeStrategyChange: review.setMergeStrategy, commitMessage: review.commitMessage, onCommitMessageChange: review.setCommitMessage, busyAction: review.busyAction, feedback: review.feedback, onMerge: review.handleMerge, onDiscard: review.handleDiscard, onResolveConflict: review.handleResolveConflict }))] }));
}
//# sourceMappingURL=LocalAgentSessionView.js.map