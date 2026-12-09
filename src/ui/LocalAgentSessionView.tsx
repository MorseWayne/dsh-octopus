import { BUILTINS, isBuiltinId } from '../core/categories.ts';
import { executionLabel, phaseLabel } from './octopus-labels.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import type { DelegatedApprovalPolicy } from '../core/agent-adapter.ts';
import * as React from 'react';
import {
  buildConflictResolutionPrompt,
  formatDiffAnnotationsPrompt,
  parseUnifiedDiff,
  type DiffAnnotation,
  type ParsedDiffLine,
} from '../core/diff-annotations.ts';
import {
  formatRunDuration,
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
  mergeLocalAgentWorktree,
  openLocalAgentRunInSidebar,
  parseLocalAgentRunAddress,
  useLocalAgentRunDetail,
} from './local-agent-runs-client.ts';
import { fetchLocalAgentStatuses } from './local-agent-status.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import { SimpleMarkdown } from './SimpleMarkdown.tsx';
import type { Translate } from './settings-copy.ts';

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
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 45%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-sv-btn:disabled { opacity: 0.5; cursor: default; }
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
  padding: 2px 4px;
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
  font-weight: 450;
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
  background: var(--dsw-alias-brand-primary, #58a6ff);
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
  background: var(--dsw-alias-brand-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 25%, transparent);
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
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 5%, transparent);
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
  color: var(--dsw-alias-brand-primary, #58a6ff);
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
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 22%, transparent);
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
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.08));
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
  background: var(--dsw-alias-bg-surface, rgba(24,24,28,.96));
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
  padding: 1px 6px;
  border-radius: 4px;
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
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-diff-code {
  margin: 0;
  padding: 4px 0;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.45;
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
  outline: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 35%, transparent);
}
.dtr-sv-diff-gutter {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 50px;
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
  opacity: 0.25;
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-diff-line[data-annotatable="1"]:hover .dtr-sv-diff-plus {
  opacity: 1;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 16%, transparent);
}
.dtr-sv-diff-text {
  flex: 1 1 auto;
  min-width: 0;
}
.dtr-sv-diff-line[data-kind="add"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 14%, transparent);
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.dtr-sv-diff-line[data-kind="del"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 14%, transparent);
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-sv-diff-line[data-kind="hunk"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 12%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-sv-diff-line[data-kind="meta"] {
  color: var(--dsw-alias-label-tertiary, #888);
  font-weight: 600;
}
.dtr-sv-note-box {
  margin: 4px 10px 6px 54px;
  padding: 7px 9px;
  border-radius: 6px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 42%, transparent);
  background: var(--dsw-alias-bg-surface, rgba(24,24,28,.9));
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
  border-left: 2.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  border-radius: 0 6px 6px 0;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 9%, transparent);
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
  gap: 6px;
  padding: 7px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-surface, transparent);
}
.dtr-sv-merge-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dtr-sv-merge-input {
  flex: 1 1 180px;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
}
.dtr-sv-select {
  padding: 2px 6px;
  border-radius: 5px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 11.5px;
  max-width: 190px;
}
.dtr-sv-queue-strip {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 10px;
  border-radius: 7px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.26));
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.07));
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
  border-radius: 5px;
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
  gap: 6px;
  font-size: 11.5px;
}
.dtr-sv-handoff-bar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 6%, transparent);
  font-size: 12px;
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
  padding: 9px 11px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.26));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 5%, transparent);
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
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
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
  max-height: 120px;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
  resize: vertical;
}
.dtr-sv-textarea:focus {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: -1px;
}
`;

function dotStateForRun(phase?: LocalAgentRunSnapshot['phase']): 'ongoing' | 'done' | 'error' | 'warning' {
  if (!phase || isLocalAgentRunLive(phase)) return 'ongoing';
  if (phase === 'completed') return 'done';
  if (phase === 'killed') return 'warning';
  return 'error';
}

function SendArrow() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg>;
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
  const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;
  const preview = !open && hasBody ? item.text.split('\n')[0]?.slice(0, 90) : undefined;

  return (
    <div className="dtr-sv-row">
      <button
        type="button"
        className="dtr-sv-row-btn"
        aria-expanded={hasBody ? open : undefined}
        onClick={() => { if (hasBody) setOpen(prev => !prev); }}
        style={{ cursor: hasBody ? 'pointer' : 'default' }}
      >
        {hasBody ? <ChevronSvg open={open} /> : <span className="dtr-sv-dot" data-state={item.streaming ? 'ongoing' : 'done'} />}
        <span className="dtr-sv-row-title">{title}</span>
        {preview && <>
          <span className="dtr-sv-row-sep" aria-hidden />
          <span className="dtr-sv-row-summary">{preview}</span>
        </>}
        {duration && <span className="dtr-sv-row-meta">{duration}</span>}
      </button>
      {open && hasBody && (
        <div className="dtr-sv-think-body">{item.text}</div>
      )}
    </div>
  );
}

function ToolItemRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'tool' }>; t: Translate }) {
  const expandable = Boolean(item.command || item.input || item.output);
  const [open, setOpen] = React.useState(item.status === 'failed');

  const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
  const duration = item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined;

  return (
    <div className="dtr-sv-row">
      <button
        type="button"
        className="dtr-sv-row-btn"
        aria-expanded={expandable ? open : undefined}
        onClick={() => { if (expandable) setOpen(prev => !prev); }}
        style={{ cursor: expandable ? 'pointer' : 'default' }}
      >
        {expandable ? <ChevronSvg open={open} /> : <span style={{ width: 14, flex: 'none' }} />}
        <span className="dtr-sv-dot" data-state={dotState} />
        <span className="dtr-sv-row-title">{item.title}</span>
        {item.summary && <>
          <span className="dtr-sv-row-sep" aria-hidden />
          <span className="dtr-sv-row-summary">{item.summary}</span>
        </>}
        {item.exitCode !== undefined && (
          <span className="dtr-sv-exit" data-err={item.exitCode !== 0 ? '1' : '0'}>
            exit {item.exitCode}
          </span>
        )}
        {duration && <span className="dtr-sv-row-meta">{duration}</span>}
      </button>
      {open && expandable && (
        <div className="dtr-sv-iocard">
          {(item.command || item.input) && (
            <div className="dtr-sv-iosec">
              <span className="dtr-sv-iolabel">{item.command ? t('localAgentsToolCommand') : t('localAgentsToolInput')}</span>
              <span className="dtr-sv-iotext">{item.command ?? item.input}</span>
            </div>
          )}
          {item.output && (
            <div className="dtr-sv-iosec">
              <span className="dtr-sv-iolabel">{t('localAgentsToolOutput')}</span>
              <span className="dtr-sv-iotext">{item.output}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StepGroupRow({ group, t }: { group: TranscriptStepGroup; t: Translate }) {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null);
  const open = userExpanded !== null ? userExpanded : !group.defaultCollapsed;

  const detailParts: string[] = [];
  if (group.thinkingCount > 0) detailParts.push(t('localAgentsStepGroupThinking', { count: group.thinkingCount }));
  if (group.toolCount > 0) detailParts.push(t('localAgentsStepGroupTools', { count: group.toolCount }));
  if (group.failedToolCount > 0) detailParts.push(t('localAgentsStepGroupFailed', { count: group.failedToolCount }));
  const dotState = group.hasRunning ? 'ongoing' : group.failedToolCount > 0 ? 'warning' : 'done';

  return (
    <div className="dtr-sv-stepgroup">
      <button
        type="button"
        className="dtr-sv-row-btn"
        aria-expanded={open}
        onClick={() => setUserExpanded(!open)}
      >
        <ChevronSvg open={open} />
        <span className="dtr-sv-dot" data-state={dotState} />
        <span className="dtr-sv-row-title">
          {t('localAgentsStepGroupSummary', { count: group.items.length, details: detailParts.join(' · ') })}
        </span>
      </button>
      {open && (
        <div className="dtr-sv-stepgroup-body">
          {group.items.map(step => (
            step.kind === 'thinking'
              ? <ThinkingRow key={step.id} item={step} t={t} />
              : <ToolItemRow key={step.id} item={step} t={t} />
          ))}
        </div>
      )}
    </div>
  );
}

function PromptBubble({ prompt, t }: { prompt: string; t: Translate }) {
  const isLong = prompt.length > 320 || prompt.split('\n').length > 5;
  const [expanded, setExpanded] = React.useState(!isLong);
  const shown = expanded ? prompt : `${prompt.slice(0, 320).trimEnd()}…`;
  return (
    <div className="dtr-sv-user-row">
      <div className="dtr-sv-user-bubble">
        <div>{shown}</div>
        {isLong && (
          <button type="button" className="dtr-sv-user-toggle" onClick={() => setExpanded(v => !v)}>
            {expanded ? t('localAgentsCollapsePrompt') : t('localAgentsExpandPrompt')}
          </button>
        )}
      </div>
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
  const label = run?.description
    || (run?.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  return (
    <span className="dtr-sv-tabtitle">
      <span className="dtr-sv-dot" data-state={dotStateForRun(run?.phase)} />
      <span className="dtr-sv-tabtitle-text">{label}</span>
    </span>
  );
}

function WorktreePanel({
  runId,
  worktree,
  live,
  canResume,
  t,
  onMutated,
  onSendFollowUp,
  diffOpen,
  onDiffOpenChange,
  selectedFile,
  onSelectedFileChange,
  onDiffLoaded,
}: {
  runId: string;
  worktree: LocalAgentWorktreeInfo;
  live: boolean;
  canResume: boolean;
  t: Translate;
  onMutated: () => void;
  onSendFollowUp: (prompt: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  diffOpen: boolean;
  onDiffOpenChange: (open: boolean) => void;
  selectedFile: string | null;
  onSelectedFileChange: (file: string | null) => void;
  onDiffLoaded: (diff: LocalAgentDiffResponse | null) => void;
}) {
  const [diffData, setDiffData] = React.useState<LocalAgentDiffResponse | null>(null);
  const [fileQuery, setFileQuery] = React.useState('');
  const [flatFiles, setFlatFiles] = React.useState(false);
  const [loadingDiff, setLoadingDiff] = React.useState(false);
  const [confirmAction, setConfirmAction] = React.useState<'merge' | 'discard' | null>(null);
  const [mergeStrategy, setMergeStrategy] = React.useState<LocalAgentWorktreeMergeStrategy>('merge');
  const [commitMessage, setCommitMessage] = React.useState('');
  const [busyAction, setBusyAction] = React.useState<'merge' | 'discard' | 'resolve' | 'notes' | null>(null);
  const [feedback, setFeedback] = React.useState<{ tone: 'info' | 'success' | 'error'; text: string; conflict?: boolean } | null>(null);
  const [annotations, setAnnotations] = React.useState<DiffAnnotation[]>([]);
  const [editingLine, setEditingLine] = React.useState<ParsedDiffLine | null>(null);
  const [editingNoteId, setEditingNoteId] = React.useState<string | null>(null);
  const [noteDraft, setNoteDraft] = React.useState('');

  const loadDiff = React.useCallback(async () => {
    if (worktree.status !== 'active') return;
    setLoadingDiff(true);
    const res = await fetchLocalAgentDiff(runId);
    setLoadingDiff(false);
    if (res.ok) {
      setDiffData(res.diff);
      onDiffLoaded(res.diff);
    } else if (res.error !== 'aborted') {
      setFeedback({ tone: 'error', text: res.error });
    }
  }, [runId, worktree.status, onDiffLoaded]);

  React.useEffect(() => {
    if (worktree.status === 'active') {
      void loadDiff();
    }
  }, [live, worktree.status, loadDiff]);

  const parsedFiles = React.useMemo(
    () => (diffData?.diff ? parseUnifiedDiff(diffData.diff) : []),
    [diffData?.diff],
  );
  const visibleFiles = React.useMemo(
    () => (selectedFile ? parsedFiles.filter(f => f.path === selectedFile) : parsedFiles),
    [parsedFiles, selectedFile],
  );

  const totalAdd = diffData ? diffData.files.reduce((sum, f) => sum + f.additions, 0) : 0;
  const totalDel = diffData ? diffData.files.reduce((sum, f) => sum + f.deletions, 0) : 0;

  const statusLabel = worktree.status === 'merged'
    ? t('localAgentsWorktreeMerged')
    : worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : worktree.status === 'handed_off'
        ? t('localAgentsWorktreeHandedOff')
        : t('localAgentsWorktreeActive');

  const handleMerge = async () => {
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
      onDiffOpenChange(false);
      onDiffLoaded(null);
      setAnnotations([]);
      onMutated();
    } else {
      setFeedback({ tone: 'error', text: res.error, ...(res.conflict ? { conflict: true } : {}) });
    }
  };

  const handleDiscard = async () => {
    setBusyAction('discard');
    setFeedback(null);
    const res = await discardLocalAgentWorktree(runId);
    setBusyAction(null);
    setConfirmAction(null);
    if (res.ok) {
      setFeedback({ tone: 'info', text: `${t('localAgentsWorktreeDiscarded')}: ${worktree.branch}` });
      onDiffOpenChange(false);
      onDiffLoaded(null);
      setAnnotations([]);
      onMutated();
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  };

  const handleResolveConflict = async () => {
    if (!canResume || busyAction) return;
    setBusyAction('resolve');
    const prompt = buildConflictResolutionPrompt(worktree.branch, worktree.baseBranch, feedback?.text);
    const res = await onSendFollowUp(prompt);
    setBusyAction(null);
    if (res.ok) {
      setFeedback({ tone: 'info', text: t('localAgentsWorktreeResolvingConflict') });
      onDiffOpenChange(false);
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  };

  const openEditorForLine = (line: ParsedDiffLine, existing?: DiffAnnotation) => {
    if (!line.annotatable) return;
    setEditingLine(line);
    setEditingNoteId(existing?.id ?? null);
    setNoteDraft(existing?.note ?? '');
  };

  const saveCurrentNote = () => {
    const trimmed = noteDraft.trim();
    if (!editingLine || !trimmed) return;
    const lineNum = editingLine.kind === 'del' ? editingLine.oldLine : (editingLine.newLine ?? editingLine.oldLine);
    const side: 'new' | 'old' = editingLine.kind === 'del' ? 'old' : 'new';
    const nextItem: DiffAnnotation = {
      id: editingNoteId ?? `${editingLine.id}-${Date.now()}`,
      file: editingLine.file,
      ...(lineNum !== undefined ? { line: lineNum } : {}),
      side,
      code: editingLine.text.replace(/^[+\- ]/, ''),
      note: trimmed,
    };
    setAnnotations(prev => (
      editingNoteId
        ? prev.map(item => (item.id === editingNoteId ? nextItem : item))
        : [...prev, nextItem]
    ));
    setEditingLine(null);
    setEditingNoteId(null);
    setNoteDraft('');
  };

  const handleSendAnnotations = async () => {
    if (!canResume || annotations.length === 0 || busyAction) return;
    const prompt = formatDiffAnnotationsPrompt(annotations, worktree.branch);
    if (!prompt) return;
    setBusyAction('notes');
    const res = await onSendFollowUp(prompt);
    setBusyAction(null);
    if (res.ok) {
      setAnnotations([]);
      setEditingLine(null);
      setEditingNoteId(null);
      setNoteDraft('');
      onDiffOpenChange(false);
    } else {
      setFeedback({ tone: 'error', text: res.error });
    }
  };

  const setupChips: string[] = [];
  if (worktree.syncedDirtyFiles) setupChips.push(t('localAgentsWorktreeSynced', { count: worktree.syncedDirtyFiles }));
  if (worktree.setup?.linked.length) setupChips.push(`linked: ${worktree.setup.linked.join(', ')}`);
  if (worktree.setup?.copied.length) setupChips.push(`copied: ${worktree.setup.copied.join(', ')}`);
  if (worktree.setup?.setupRan) setupChips.push('setup');

  return (
    <div className="dtr-sv-wt-bar">
      <div className="dtr-sv-wt-row">
        <span className="dtr-sv-pill">{statusLabel}</span>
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
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={loadingDiff}
              onClick={() => {
                if (!diffOpen) void loadDiff();
                onDiffOpenChange(!diffOpen);
              }}
            >
              {loadingDiff
                ? t('localAgentsWorktreeLoadingDiff')
                : diffOpen
                  ? t('localAgentsWorktreeHideDiff')
                  : t('localAgentsWorktreeShowDiff')}
            </button>
            {!live && confirmAction === 'discard' ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={busyAction !== null}
                  onClick={() => { void handleDiscard(); }}
                >
                  {t('localAgentsWorktreeConfirmDiscard')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction(null)}
                >
                  {t('localAgentsWorktreeCancel')}
                </button>
              </>
            ) : !live && confirmAction !== 'merge' ? (
              <>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={busyAction !== null || (diffData !== null && !diffData.hasChanges)}
                  onClick={() => setConfirmAction('merge')}
                >
                  {t('localAgentsWorktreeMerge')}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmAction('discard')}
                >
                  {t('localAgentsWorktreeDiscard')}
                </button>
              </>
            ) : null}
          </div>
        )}
      </div>

      {!live && worktree.status === 'active' && confirmAction === 'merge' && (
        <div className="dtr-sv-merge-panel">
          <div className="dtr-sv-merge-row">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={mergeStrategy === 'merge'}
                onChange={() => setMergeStrategy('merge')}
              />
              {t('localAgentsWorktreeMergeStrategyMerge')}
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
              <input
                type="radio"
                name={`dtr-merge-${runId}`}
                checked={mergeStrategy === 'squash'}
                onChange={() => setMergeStrategy('squash')}
              />
              {t('localAgentsWorktreeMergeStrategySquash')}
            </label>
          </div>
          <div className="dtr-sv-merge-row">
            <input
              type="text"
              className="dtr-sv-merge-input"
              value={commitMessage}
              disabled={busyAction !== null}
              placeholder={t('localAgentsWorktreeCommitPlaceholder')}
              onChange={e => setCommitMessage(e.currentTarget.value)}
            />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={busyAction !== null}
              onClick={() => { void handleMerge(); }}
            >
              {t('localAgentsWorktreeConfirmMerge')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={busyAction !== null}
              onClick={() => setConfirmAction(null)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div className="dtr-sv-wt-row">
          <div className="dtr-sv-wt-msg" data-tone={feedback.tone} style={{ flex: '1 1 auto' }}>
            {feedback.text}
          </div>
          {feedback.conflict && canResume && !live && worktree.status === 'active' && (
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={busyAction !== null}
              onClick={() => { void handleResolveConflict(); }}
            >
              {busyAction === 'resolve'
                ? t('localAgentsWorktreeResolvingConflict')
                : t('localAgentsWorktreeResolveConflict')}
            </button>
          )}
        </div>
      )}

      {diffOpen && diffData && (
        <div className="dtr-sv-diff-panel">
          {diffData.hasChanges && (
            <div className="dtr-sv-diff-toolbar">
              <span style={{ color: 'var(--dsw-alias-label-tertiary, #888)' }}>
                {t('localAgentsDiffAnnotateHint')}
              </span>
              {annotations.length > 0 && (
                <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={!canResume || live || busyAction !== null}
                    onClick={() => { void handleSendAnnotations(); }}
                  >
                    {busyAction === 'notes'
                      ? t('localAgentsDiffSendingNotes')
                      : annotations.length === 1
                        ? t('localAgentsDiffSendNotesSingle')
                        : t('localAgentsDiffSendNotes', { count: annotations.length })}
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={busyAction !== null}
                    onClick={() => {
                      setAnnotations([]);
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

          {diffData.files.length > 0 && (() => {
            const files = diffData.files.filter(file => file.path.toLocaleLowerCase().includes(fileQuery.trim().toLocaleLowerCase()));
            const groups = new Map<string, typeof files>();
            for (const file of files) {
              const slash = file.path.lastIndexOf('/');
              const folder = slash < 0 ? (t('language') === 'zh' ? '根目录' : 'Root') : file.path.slice(0, slash);
              groups.set(folder, [...(groups.get(folder) ?? []), file]);
            }
            const fileButton = (file: typeof files[number], compactName = false) => {
              const noteCount = annotations.filter(a => a.file === file.path).length;
              const slash = file.path.lastIndexOf('/');
              const filename = slash >= 0 ? file.path.slice(slash + 1) : file.path;
              const directory = !compactName && slash >= 0 ? file.path.slice(0, slash) : '';
              return <button key={file.path} type="button" className="dtr-sv-diff-file-chip" title={file.path}
                data-active={selectedFile === file.path ? '1' : '0'}
                onClick={() => onSelectedFileChange(selectedFile === file.path ? null : file.path)}>
                <span className="dtr-sv-file-status" data-status={file.status}>{file.status[0]?.toUpperCase()}</span>
                <span className="dtr-sv-file-name"><strong>{filename}</strong>{directory && <span className="dtr-sv-file-dir"> {directory}</span>}</span>
                <span className="dtr-sv-file-counts">{file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}{file.deletions > 0 && <span className="dtr-sv-del">-{file.deletions}</span>}</span>
                {noteCount > 0 && <span className="dtr-sv-pill">{noteCount}</span>}
              </button>;
            };
            return <div className="dtr-sv-file-browser">
              <input type="search" value={fileQuery} onChange={e => setFileQuery(e.currentTarget.value)} placeholder={t('octopusSearchFiles')} aria-label={t('octopusSearchFiles')} />
              <div className="dtr-sv-file-controls">
                <button type="button" className="dtr-sv-btn" onClick={() => onSelectedFileChange(null)}>{t('localAgentsDiffAllFiles')} ({diffData.files.length})</button>
                {diffData.files.length > 6 && <button type="button" className="dtr-sv-btn" aria-pressed={flatFiles} onClick={() => setFlatFiles(value => !value)}>{t(flatFiles ? 'octopusGroupedFiles' : 'octopusFlatFiles')}</button>}
              </div>
              <div className="dtr-sv-diff-files">
                {diffData.files.length <= 6 || flatFiles ? files.map(file => fileButton(file, false)) : [...groups].map(([folder, items]) =>
                  <details key={folder} open={fileQuery ? true : undefined}><summary>{folder} <span>({items.length})</span></summary>{items.map(file => fileButton(file, true))}</details>)}
                {!files.length && <span>{t('octopusNoFiles')}</span>}
              </div>
            </div>;
          })()}

          {visibleFiles.length > 0 ? (
            <div className="dtr-sv-diff-code">
              {visibleFiles.map(file => (
                <React.Fragment key={file.path}>
                  {file.lines.map(line => {
                    const lineNum = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
                    const lineSide: 'new' | 'old' = line.kind === 'del' ? 'old' : 'new';
                    const attachedNotes = line.annotatable
                      ? annotations.filter(a => a.file === line.file && a.line === lineNum && a.side === lineSide)
                      : [];
                    const isEditing = editingLine?.id === line.id;
                    return (
                      <React.Fragment key={line.id}>
                        <div
                          className="dtr-sv-diff-line"
                          data-kind={line.kind}
                          data-annotatable={line.annotatable ? '1' : '0'}
                          title={line.annotatable ? t('localAgentsDiffAddNote') : undefined}
                          onClick={() => {
                            if (line.annotatable) openEditorForLine(line);
                          }}
                        >
                          <span className="dtr-sv-diff-gutter">
                            <span className="dtr-sv-diff-plus">{line.annotatable ? '+' : ''}</span>
                            <span>{lineNum ?? ''}</span>
                          </span>
                          <span className="dtr-sv-diff-text">{line.text || ' '}</span>
                        </div>

                        {attachedNotes.map(note => (
                          <div key={note.id} className="dtr-sv-note-card">
                            <div className="dtr-sv-note-text">{note.note}</div>
                            <div className="dtr-sv-note-actions">
                              <button
                                type="button"
                                className="dtr-sv-btn"
                                onClick={() => openEditorForLine(line, note)}
                              >
                                {t('localAgentsDiffEditNote')}
                              </button>
                              <button
                                type="button"
                                className="dtr-sv-btn dtr-sv-btn-danger"
                                onClick={() => setAnnotations(prev => prev.filter(a => a.id !== note.id))}
                              >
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
                              <button
                                type="button"
                                className="dtr-sv-btn dtr-sv-btn-primary"
                                disabled={!noteDraft.trim()}
                                onClick={saveCurrentNote}
                              >
                                {t('localAgentsDiffSaveNote')}
                              </button>
                              <button
                                type="button"
                                className="dtr-sv-btn"
                                onClick={() => {
                                  setEditingLine(null);
                                  setEditingNoteId(null);
                                  setNoteDraft('');
                                }}
                              >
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
  return <LocalAgentSessionInner key={runId} runId={runId} t={t} />;
}

export function LocalAgentSessionInner({ runId, t, workbench = false, onRequestDelete, parentSessionTitle }: { runId: string; t: Translate; workbench?: boolean; onRequestDelete?: (run: LocalAgentRunSnapshot) => void; parentSessionTitle?: string | undefined }) {
  const { run, loading, notFound, error, refresh, cancel, resume, queueAction, handoff } = useLocalAgentRunDetail(runId);
  const [now, setNow] = React.useState(() => Date.now());
  const [stopping, setStopping] = React.useState(false);
  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [steering, setSteering] = React.useState(false);
  const [resumeError, setResumeError] = React.useState<string | null>(null);
  const [agentStatuses, setAgentStatuses] = React.useState<LocalAgentStatus[]>([]);
  const [selectedModel, setSelectedModel] = React.useState('');
  const [selectedEffort, setSelectedEffort] = React.useState('');
  const [handoffOpen, setHandoffOpen] = React.useState(false);
  const [handoffTarget, setHandoffTarget] = React.useState<LocalAgentId>('codex');
  const [handoffModel, setHandoffModel] = React.useState('');
  const [handoffEffort, setHandoffEffort] = React.useState('');
  const [handoffApproval, setHandoffApproval] = React.useState<DelegatedApprovalPolicy>('auto');
  const [handoffShareWorktree, setHandoffShareWorktree] = React.useState(true);
  const [handoffNote, setHandoffNote] = React.useState('');
  const [handoffBusy, setHandoffBusy] = React.useState(false);
  const [handoffError, setHandoffError] = React.useState<string | null>(null);
  const [diffOpen, setDiffOpen] = React.useState(workbench);
  const [selectedDiffFile, setSelectedDiffFile] = React.useState<string | null>(null);
  const [worktreeDiff, setWorktreeDiff] = React.useState<LocalAgentDiffResponse | null>(null);
  const [inspectorChoice, setInspectorChoice] = React.useState<boolean | null>(null);
  const inspectorOpen = inspectorChoice ?? (run?.worktree?.status === 'active');
  React.useEffect(() => { setInspectorChoice(null); }, [runId]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);

  const live = run ? isLocalAgentRunLive(run.phase) : false;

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
    if (!run?.agent) return;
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
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [transcriptCount, lastUpdatedAt, run?.response]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = distance < 64;
  };

  const overrideOptions = () => ({
    ...(selectedModel ? { model: selectedModel } : {}),
    ...(selectedEffort ? { effort: selectedEffort } : {}),
  });

  const handleSendFollowUp = async () => {
    const text = draft.trim();
    if (!text || sending || steering) return;
    if (live) {
      setSending(true);
      setResumeError(null);
      const res = await queueAction({ action: 'enqueue', prompt: text, ...overrideOptions() });
      setSending(false);
      if (res.ok) {
        setDraft('');
      } else {
        setResumeError(res.error);
      }
      return;
    }
    if (!run?.canResume) return;
    setSending(true);
    setResumeError(null);
    pinnedRef.current = true;
    const res = await resume(text, overrideOptions());
    setSending(false);
    if (res.ok) {
      setDraft('');
    } else {
      setResumeError(res.error);
    }
  };

  const handleSteerNow = async (overridePrompt?: string, itemId?: string, itemModel?: string, itemEffort?: string) => {
    const text = (overridePrompt ?? draft).trim();
    if (!text || sending || steering) return;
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
      if (overridePrompt === undefined) setDraft('');
    } else {
      setResumeError(res.error);
    }
  };

  const handleConfirmHandoff = async () => {
    if (!run || live || handoffBusy) return;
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
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{t('localAgentsSessionLoading')}</div>
      </div>
    );
  }

  if (notFound || !run) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{error ? `${t('localAgentsSessionNotFound')} (${error})` : t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }

  const agentName = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  const modelSpec = run.model ? `${run.model}${run.effort ? ` · ${run.effort}` : ''}` : undefined;
  const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
  const tokens = summarizeRunTokens(run.usage);
  const reviewVerdict = run.review?.status === 'reviewed'
    ? (typeof (run.review.decision as { decision?: unknown } | undefined)?.decision === 'string'
      ? String((run.review.decision as { decision: string }).decision)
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

  const inspector = run.worktree ? (
        <WorktreePanel
          runId={run.runId}
          worktree={run.worktree}
          live={live}
          canResume={Boolean(run.canResume)}
          t={t}
          onMutated={refresh}
          diffOpen={diffOpen}
          onDiffOpenChange={setDiffOpen}
          selectedFile={selectedDiffFile}
          onSelectedFileChange={setSelectedDiffFile}
          onDiffLoaded={setWorktreeDiff}
          onSendFollowUp={async (promptText) => {
            pinnedRef.current = true;
            setResumeError(null);
            const res = await resume(promptText);
            if (!res.ok) {
              setResumeError(res.error);
              return { ok: false, error: res.error };
            }
            return { ok: true };
          }}
        />
      ) : workbench ? <p>{run.readOnly ? t('octopusReadOnly') : t('octopusDirectWrite')}</p> : null;
  const session = (
    <div className="dtr-sv">
      <style>{SESSION_VIEW_STYLES}</style>

      <div className="dtr-sv-header">
        <div className="dtr-sv-top">
          <span className="dtr-sv-dot" data-state={dotStateForRun(run.phase)} />
          <span className="dtr-sv-title" title={run.description}>{run.description}</span>
          <div className="dtr-sv-actions">
            {!live && readyHandoffAgents.length > 0 && (
              <button
                type="button"
                className="dtr-sv-btn"
                onClick={() => {
                  setHandoffOpen(v => !v);
                  setHandoffError(null);
                }}
              >
                {t('localAgentsHandoffBtn')}
              </button>
            )}
            {live && run.canCancel && (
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
            {workbench && <button type="button" className="dtr-sv-btn oct-inspector-toggle" aria-expanded={inspectorOpen} onClick={() => setInspectorChoice(!inspectorOpen)}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></svg>
              {t('octopusInspector')}{run.worktree?.status === 'active' && <span className="oct-inspector-indicator">{worktreeDiff?.files.length || '•'}</span>}
            </button>}
            <button type="button" className="dtr-sv-btn" onClick={refresh}>
              {t('localAgentsRefresh')}
            </button>
            {workbench && onRequestDelete && <button type="button" className="dtr-sv-btn oct-header-delete" aria-label={t('octopusDelete')} title={t('octopusDelete')} onClick={() => onRequestDelete(run)}><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></svg></button>}
          </div>
        </div>
        {workbench ? <div className="dtr-sv-meta oct-session-meta">
          <span>{[phaseLabel(run.phase, t), agentName, run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '', run.worktree ? t('localAgentsWorktreeTag') : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'), formatRunDuration(elapsedMs), tokens].filter(Boolean).join(' · ')}</span>
          <details className="oct-routing-details"><summary>{t('octopusRoutingDetails')}</summary><div className="oct-routing-tray">
            {parentSessionTitle && <p>{t('octopusParentSession')}: {parentSessionTitle}</p>}
            {run.accountId && <p>{t('octopusAccount')}: {run.accountId}</p>}
            {run.evidence?.approvalPolicy && <p>{t('octopusApproval')}: {executionLabel(run.evidence.approvalPolicy, t)}</p>}
            {reviewVerdict && <p>✓ {reviewVerdict}{run.review?.reviewer ? ` (${run.review.reviewer})` : ''}</p>}
            {run.routeSummary && <p>{executionLabel(run.routeSummary, t)}</p>}
            {(worktreeDiff || run.evidence?.changedFiles) && <p>{t('octopusFileCount', { count: worktreeDiff?.files.length ?? run.evidence?.changedFiles?.length ?? 0 })}</p>}
          </div></details>
        </div> : <div className="dtr-sv-meta">
          <span>{phaseLabel(run.phase, t)} · {agentName}</span>
          {modelSpec && <span className="dtr-sv-pill">{modelSpec}</span>}
          <span className="dtr-sv-pill">{isBuiltinId(run.category) ? BUILTINS[run.category][t('language') === 'zh' ? 'zh' : 'en'].name : run.category}</span>
          <span className="dtr-sv-pill">
            {run.worktree ? t('localAgentsWorktreeTag') : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag')}
          </span>
          {run.background && <span className="dtr-sv-pill">{t('localAgentsBackgroundTag')}</span>}
          <span>{formatRunDuration(elapsedMs)}</span>
          {tokens && <span>{tokens}</span>}
          {run.accountId && <span className="dtr-sv-pill">{run.accountId}</span>}
          {run.evidence?.approvalPolicy && <span>{executionLabel(run.evidence.approvalPolicy, t)}</span>}
          {hasWorkbench() && !workbench && <button type="button" className="dtr-sv-btn" onClick={() => openWorkbench('tasks', runId)}>{t('octopusJump')}</button>}
          {!workbench && run.routeSummary && <span>{executionLabel(run.routeSummary, t)}</span>}
          {run.review?.status === 'reviewed' && (
            <span>✓ {reviewVerdict}{run.review.reviewer ? ` (${run.review.reviewer})` : ''}</span>
          )}
        </div>}
      </div>

      {handoffOpen && !live && (
        <div className="dtr-sv-handoff-bar">
          <div className="dtr-sv-wt-row" style={{ fontWeight: 500 }}>
            <span>{t('localAgentsHandoffTitle')}</span>
          </div>
          <div className="dtr-sv-merge-row">
            <select
              className="dtr-sv-select"
              aria-label={t('localAgentsHandoffTarget')}
              value={handoffTarget}
              onChange={e => {
                setHandoffTarget(e.currentTarget.value as LocalAgentId);
                setHandoffModel('');
                setHandoffEffort('');
              }}
            >
              {agentStatuses.map(({ id, label }) => (
                <option key={id} value={id}>{formatLocalAgentLabel(id, label)}</option>
              ))}
            </select>

            <select
              className="dtr-sv-select"
              aria-label={t('localAgentsModelLabel')}
              value={handoffModel}
              onChange={e => {
                setHandoffModel(e.currentTarget.value);
                setHandoffEffort('');
              }}
            >
              <option value="">{t('localAgentsHandoffModelAuto')}</option>
              {handoffModels.map(m => (
                <option key={m.id} value={m.id}>{m.label === m.id ? m.id : `${m.label} (${m.id})`}</option>
              ))}
            </select>

            {handoffModel && handoffEfforts.length > 0 && (
              <select
                className="dtr-sv-select"
                aria-label={t('localAgentsEffortLabel')}
                value={handoffEffort}
                onChange={e => setHandoffEffort(e.currentTarget.value)}
              >
                <option value="">{t('localAgentsSwitchEffortKeep')}</option>
                {handoffEfforts.map(level => <option key={level} value={level}>{level}</option>)}
              </select>
            )}
          </div>

          {run.worktree?.status === 'active' && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={handoffShareWorktree}
                onChange={e => setHandoffShareWorktree(e.currentTarget.checked)}
              />
              {t('localAgentsHandoffShareWorktree')}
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
              disabled={handoffBusy}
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
          {handoffTarget === 'agy' && <label>{t('octopusApproval')} <select value={handoffApproval} onChange={e => setHandoffApproval(e.target.value as DelegatedApprovalPolicy)}>
            {(['auto','review','file-only'] as const).map(p => <option key={p}>{p}</option>)}</select></label>}
          {handoffError && <div className="dtr-sv-wt-msg" data-tone="error">{handoffError}</div>}
        </div>
      )}

      {!workbench && inspector}

      <div ref={scrollRef} className="dtr-sv-scroll" onScroll={handleScroll}>
        {run.prompt && !hasUserItemInTranscript && <PromptBubble prompt={run.prompt} t={t} />}

        <div className="dtr-sv-stream">
          {groupedEntries.map(entry => {
            if (entry.kind === 'step-group') {
              return <StepGroupRow key={entry.id} group={entry} t={t} />;
            }
            const item = entry.item;
            if (item.kind === 'user') {
              return <PromptBubble key={item.id} prompt={item.text} t={t} />;
            }
            if (item.kind === 'status') {
              return (
                <div key={item.id} className="dtr-sv-status" data-tone={item.tone ?? 'neutral'}>
                  <span>▸ {item.title}</span>
                  {item.detail && <span className="dtr-sv-status-detail">{item.detail}</span>}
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
              <div key={item.id} className="dtr-sv-msg">
                <SimpleMarkdown text={item.text} />
                {item.streaming && live && <span className="dtr-sv-cursor" aria-hidden />}
              </div>
            );
          })}

          {!hasMessageInTranscript && (run.response ?? run.responsePreview) && (
            <div className="dtr-sv-msg">
              <SimpleMarkdown text={run.response ?? run.responsePreview ?? ''} />
            </div>
          )}

          {!workbench && !live && run.worktree?.status === 'active' && worktreeDiff?.hasChanges && (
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
                    <strong>[{file.status[0]?.toUpperCase()}]</strong> {file.path}{' '}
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
                  {(item.model || item.effort) && (
                    <span className="dtr-sv-pill">
                      {[item.model, item.effort].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={steering}
                    onClick={() => { void handleSteerNow(item.prompt, item.id, item.model, item.effort); }}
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

          {resumeError && <div className="dtr-sv-wt-msg" data-tone="error">{resumeError}</div>}

          <div className="dtr-sv-composer-row">
            <textarea
              className="dtr-sv-textarea"
              rows={2}
              value={draft}
              disabled={sending || steering}
              placeholder={live ? t('localAgentsQueuePlaceholder') : t('localAgentsResumePlaceholder')}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (live) {
                    void handleSteerNow();
                  } else {
                    void handleSendFollowUp();
                  }
                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendFollowUp();
                }
              }}
            />
          {currentAgentModels.length > 0 && (
            <div className="dtr-sv-composer-controls">
              <select
                className="dtr-sv-select"
                aria-label={t('localAgentsModelLabel')}
                value={selectedModel}
                onChange={e => {
                  setSelectedModel(e.currentTarget.value);
                  setSelectedEffort('');
                }}
              >
                <option value="">{t('localAgentsSwitchModelKeep')}{run.model ? ` (${run.model})` : ''}</option>
                {currentAgentModels.map(m => (
                  <option key={m.id} value={m.id}>{m.label === m.id ? m.id : `${m.label} (${m.id})`}</option>
                ))}
              </select>
              {currentEfforts.length > 0 && (
                <select
                  className="dtr-sv-select"
                  aria-label={t('localAgentsEffortLabel')}
                  value={selectedEffort}
                  onChange={e => setSelectedEffort(e.currentTarget.value)}
                >
                  <option value="">{t('localAgentsSwitchEffortKeep')}{run.effort ? ` (${run.effort})` : ''}</option>
                  {currentEfforts.map(level => <option key={level} value={level}>{level}</option>)}
                </select>
              )}
            </div>
          )}

            <div className="dtr-sv-composer-actions">{workbench && <span className="oct-enter-hint">Enter</span>}
            {live ? (
              <div className="dtr-sv-send-actions">
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={sending || steering || !draft.trim()}
                  onClick={() => { void handleSendFollowUp(); }}
                >
                  {sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}{workbench && <SendArrow/>}
                </button>
                <button
                  type="button"
                  className="dtr-sv-btn"
                  disabled={sending || steering || !draft.trim()}
                  onClick={() => { void handleSteerNow(); }}
                >
                  {steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="dtr-sv-btn dtr-sv-btn-primary"
                disabled={sending || !draft.trim()}
                onClick={() => { void handleSendFollowUp(); }}
              >
                {sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}{workbench && <SendArrow/>}
              </button>
            )}</div>
          </div>
        </div></div>
      ) : (
        <div className="dtr-sv-footer">
          <span>
            {live
              ? t('localAgentsFooterRunning', { agent: agentName })
              : run.phase === 'completed'
                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                : run.phase === 'killed'
                  ? t('localAgentsFooterKilled')
                  : t('localAgentsFooterFailed')}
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
  return workbench ? <div className="oct-session" data-inspector-open={inspectorOpen}>
    <section className="oct-control">{session}</section>
    <aside className="oct-inspector" hidden={!inspectorOpen}><div className="oct-inspector-head"><h3>{t('octopusChanges')}</h3><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={() => setInspectorChoice(false)}>×</button></div>{inspector}</aside>
  </div> : session;
}
