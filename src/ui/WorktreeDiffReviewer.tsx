import { ConflictFiles, WorktreeAgentMergeNotice, WorktreeMergeNotice, worktreeAgentMergeStyles } from './WorktreeMergeNotice.tsx';
import type { WorktreeConflictSummary, WorktreeMergePreflight } from '../core/local-agent-runs.ts';
import { isOpenCodeEditWorktree, needsOpenCodeSmartMerge, readWorktreeAgentMerge } from './worktree-agent-merge.ts';
import { OpenCodeSmartMergeEntry } from './SessionSmartMergeControls.tsx';
import * as React from 'react';
import type { DiffAnnotation, ParsedDiffFile, ParsedDiffLine } from '../core/diff-annotations.ts';
import { tokenizeSyntaxLine, type DiffLanguage } from '../core/diff-syntax.ts';
import {
  buildDiffFileTree,
  filterDiffFiles,
  buildDiffFileViewModel,
  diffstatSegments,
  mergeSyntaxAndInlineSpans,
  partitionDiffFiles,
  isGeneratedDiffPath,
  type DiffFileViewModel,
  type DiffRenderLine,
  type DiffTreeNode,
} from '../core/diff-view-model.ts';
import type {
  LocalAgentDiffFile,
  LocalAgentDiffResponse,
  LocalAgentWorktreeInfo,
  LocalAgentWorktreeMergeStrategy,
} from '../core/local-agent-runs.ts';
import { createDiffLoadScheduler, INITIAL_PREFETCH_FILE_COUNT, MAX_AUTO_LOAD_UNTRACKED_BYTES, shouldDeferFileDiffAutoLoad } from '../core/diff-load-scheduler.ts';
import type { Translate } from './settings-copy.ts';
import {
  clampDiffTreeWidth,
  DIFF_TREE_DEFAULT_WIDTH,
  DIFF_TREE_MAX_WIDTH,
  DIFF_TREE_MIN_WIDTH,
  readStoredNumber,
  shouldCloseFullDiffOnKeydown,
  STORAGE_DIFF_TREE_WIDTH,
  writeStoredNumber,
} from './workbench-layout.ts';

export interface WorktreeFileDiffState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  parsed?: ParsedDiffFile;
  binary?: boolean;
  truncated?: boolean;
  tooLarge?: boolean;
  sizeBytes?: number;
  error?: string;
  forced?: boolean;
}

export function FileDiffLoadNotice({ file, state, isZh, onRequest, compact = false }: {
  file: LocalAgentDiffFile;
  state: WorktreeFileDiffState | undefined;
  isZh: boolean;
  onRequest: (force?: boolean) => void;
  compact?: boolean;
}) {
  let message: string | undefined;
  let action: string | undefined;
  let force = false;
  if (state?.status === 'loading') {
    message = isZh ? '正在加载该文件 Diff…' : 'Loading file diff…';
  } else if (state?.status === 'error') {
    message = state.error;
    action = isZh ? '重试' : 'Retry';
    force = !!state.forced;
  } else if (file.binary || state?.binary) {
    message = isZh ? '二进制文件变更，无法以文本预览。' : 'Binary file changed — text preview unavailable.';
  } else if (state?.truncated || state?.tooLarge) {
    message = isZh ? '该文件 Diff 超出单文件预览上限。' : 'This diff exceeds the per-file preview limit.';
    if (!state.forced) action = isZh ? '强制加载更大范围' : 'Load larger preview';
    force = true;
  } else if (!state || state.status === 'idle') {
    if (shouldDeferFileDiffAutoLoad(file)) {
      const change = file.sizeBytes && file.sizeBytes > MAX_AUTO_LOAD_UNTRACKED_BYTES
        ? `${Math.ceil(file.sizeBytes / 1024)} KiB` : `+${file.additions} / -${file.deletions}`;
      message = isZh ? `该文件改动较大（${change}），默认未展开以保持流畅。` : `Large change (${change}). Load when ready.`;
    }
    action = isZh ? '加载此文件 Diff' : 'Load file diff';
  } else {
    return null;
  }
  return <div className={compact ? 'dtr-sv-wt-msg' : 'oct-dv-file-notice'} aria-busy={state?.status === 'loading'} role={state?.status === 'error' ? 'alert' : undefined}>
    {message}{' '}
    {action && <button type="button" className={compact ? 'dtr-sv-btn' : 'oct-dv-btn oct-dv-btn-outline'} onClick={() => onRequest(force)}>{action}</button>}
  </div>;
}

export interface WorktreeDiffReviewerProps {
  runId: string;
  sessionId?: string | undefined;
  worktree: LocalAgentWorktreeInfo;
  diffData: LocalAgentDiffResponse | null;
  parsedFiles?: readonly ParsedDiffFile[];
  fileDiffStates?: Record<string, WorktreeFileDiffState>;
  loadFileDiff?: (path: string, options?: { force?: boolean }) => Promise<void>;
  loadingDiff: boolean;
  live: boolean;
  canResume: boolean;
  t: Translate;
  focusFile: string | null;
  onFocusFileHandled?: (() => void) | undefined;
  onClose: () => void;
  onRefresh: () => void;
  diffMode: 'split' | 'unified';
  onDiffModeChange: (mode: 'split' | 'unified') => void;
  wrapLines: boolean;
  onWrapLinesChange: (wrap: boolean) => void;
  ignoreWhitespace: boolean;
  onIgnoreWhitespaceChange: (ignore: boolean) => void;
  hideGenerated: boolean;
  onHideGeneratedChange: (hide: boolean) => void;
  viewedFiles: ReadonlySet<string>;
  onToggleViewed: (filePath: string) => void;
  annotations: readonly DiffAnnotation[];
  onSaveAnnotation: (line: ParsedDiffLine, note: string, existingId: string | null) => void;
  onDeleteAnnotation: (id: string) => void;
  onClearAnnotations: () => void;
  onSendAnnotations: () => Promise<void>;
  preflight?: WorktreeMergePreflight | null;
  confirmAction: 'merge' | 'discard' | null;
  onConfirmActionChange: (action: 'merge' | 'discard' | null) => void;
  mergeStrategy: LocalAgentWorktreeMergeStrategy;
  onMergeStrategyChange: (strategy: LocalAgentWorktreeMergeStrategy) => void;
  commitMessage: string;
  onCommitMessageChange: (message: string) => void;
  busyAction: 'merge' | 'discard' | 'resolve' | 'notes' | null;
  feedback: { tone: 'info' | 'success' | 'warning' | 'error'; text: string; conflict?: boolean; conflicts?: WorktreeConflictSummary } | null;
  onMerge: () => Promise<void>;
  onDiscard: () => Promise<void>;
  onResolveConflict: () => Promise<void>;
}

const STYLE_ID = 'oct-diff-reviewer-styles';

export const diffReviewerStyles = `
.oct-dv {
  --dv-canvas: var(--dsw-alias-bg-base, Canvas);
  --dv-chrome: var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 2.8%, Canvas));
  --dv-elevated: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, Canvas));
  --dv-well: color-mix(in srgb, currentColor 1.8%, var(--dv-canvas));
  --dv-line: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 9%, transparent));
  --dv-line-strong: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent));
  --dv-ink: var(--dsw-alias-label-primary, CanvasText);
  --dv-muted: var(--dsw-alias-label-secondary, GrayText);
  --dv-faint: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 48%, transparent));
  --dv-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent));
  --dv-accent: var(--dsw-alias-state-business-primary, #4b8fe2);
  --dv-add-fg: var(--dsw-alias-state-success-primary, #2da44e);
  --dv-del-fg: var(--dsw-alias-state-error-primary, #cf222e);
  --dv-add-bg: color-mix(in srgb, var(--dv-add-fg) 11%, transparent);
  --dv-add-gutter: color-mix(in srgb, var(--dv-add-fg) 16%, transparent);
  --dv-add-word: color-mix(in srgb, var(--dv-add-fg) 29%, transparent);
  --dv-del-bg: color-mix(in srgb, var(--dv-del-fg) 11%, transparent);
  --dv-del-gutter: color-mix(in srgb, var(--dv-del-fg) 16%, transparent);
  --dv-del-word: color-mix(in srgb, var(--dv-del-fg) 29%, transparent);
  --dv-hunk-bg: color-mix(in srgb, var(--dv-accent) 7.5%, var(--dv-chrome));
  --dv-hunk-fg: color-mix(in srgb, var(--dv-accent) 82%, var(--dv-muted));
  --dv-hatch: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 5px,
    color-mix(in srgb, currentColor 3%, transparent) 5px,
    color-mix(in srgb, currentColor 3%, transparent) 6px
  );

  /* Calm, adaptive syntax palette safe on both light and dark surfaces */
  --dv-tok-keyword: color-mix(in srgb, #7c5cff 76%, var(--dv-ink));
  --dv-tok-type: color-mix(in srgb, #0e9aa7 78%, var(--dv-ink));
  --dv-tok-string: color-mix(in srgb, #2e9e66 78%, var(--dv-ink));
  --dv-tok-number: color-mix(in srgb, #d4822a 82%, var(--dv-ink));
  --dv-tok-comment: var(--dv-faint);
  --dv-tok-fn: color-mix(in srgb, #3b82f6 78%, var(--dv-ink));
  --dv-tok-property: color-mix(in srgb, #2c8cc9 68%, var(--dv-ink));
  --dv-tok-tag: color-mix(in srgb, #d6546a 76%, var(--dv-ink));
  --dv-tok-attr: color-mix(in srgb, #c28530 78%, var(--dv-ink));
  --dv-tok-variable: color-mix(in srgb, #d4763c 76%, var(--dv-ink));
  --dv-tok-operator: color-mix(in srgb, var(--dv-muted) 88%, var(--dv-ink));
  --dv-tok-punctuation: color-mix(in srgb, var(--dv-muted) 76%, transparent);
  --dv-tok-heading: color-mix(in srgb, #4b8fe2 84%, var(--dv-ink));

  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--dv-canvas);
  color: var(--dv-ink);
  font-size: 12.5px;
  line-height: 1.45;
  overflow: hidden;
  container-type: inline-size;
}
.oct-dv * { box-sizing: border-box; }

@media (prefers-color-scheme: dark) {
  .oct-dv {
    --dv-add-fg: var(--dsw-alias-state-success-primary, #3fb950);
    --dv-del-fg: var(--dsw-alias-state-error-primary, #f85149);
    --dv-add-bg: color-mix(in srgb, #2ea043 13%, transparent);
    --dv-add-gutter: color-mix(in srgb, #2ea043 20%, transparent);
    --dv-add-word: color-mix(in srgb, #3fb950 32%, transparent);
    --dv-del-bg: color-mix(in srgb, #f85149 12%, transparent);
    --dv-del-gutter: color-mix(in srgb, #f85149 19%, transparent);
    --dv-del-word: color-mix(in srgb, #f85149 30%, transparent);
    --dv-tok-keyword: #c4a7ff;
    --dv-tok-type: #79d4d5;
    --dv-tok-string: #8ad8a4;
    --dv-tok-number: #f0b27a;
    --dv-tok-fn: #82b8ff;
    --dv-tok-property: #96ccf8;
    --dv-tok-tag: #f28b9a;
    --dv-tok-attr: #e5c07b;
    --dv-tok-variable: #f0a875;
    --dv-tok-heading: #82b8ff;
  }
}

/* Top IDE Toolbar */
.oct-dv-bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-height: 46px;
  padding: 6px 14px;
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-chrome);
}
.oct-dv-bar-left,
.oct-dv-bar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.oct-dv-sep {
  width: 1px;
  height: 16px;
  background: var(--dv-line-strong);
  margin: 0 2px;
  flex: none;
}
.oct-dv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.oct-dv-btn:hover:not(:disabled) {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.oct-dv-btn-outline {
  border-color: var(--dv-line-strong);
  background: color-mix(in srgb, var(--dv-canvas) 65%, transparent);
  color: var(--dv-ink);
}
.oct-dv-btn-icon {
  width: 28px;
  padding: 0;
}
.oct-dv-btn[aria-pressed="true"] {
  background: var(--dv-elevated);
  border-color: var(--dv-line-strong);
  color: var(--dv-ink);
}
.oct-dv-btn-back {
  color: var(--dv-ink);
  padding: 0 8px 0 6px;
  font-weight: 550;
}
.oct-dv-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dv-ink));
  color: var(--dsw-alias-label-primary-foreground, var(--dv-canvas));
  border-color: transparent;
  font-weight: 560;
}
.oct-dv-btn-primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dv-ink)));
  color: var(--dsw-alias-label-primary-foreground, var(--dv-canvas));
}
.oct-dv-btn-accent {
  background: color-mix(in srgb, var(--dv-accent) 16%, transparent);
  border-color: color-mix(in srgb, var(--dv-accent) 38%, transparent);
  color: var(--dv-accent);
  font-weight: 560;
}
.oct-dv-btn-accent:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dv-accent) 24%, transparent);
  color: var(--dv-accent);
}
.oct-dv-btn-danger {
  color: var(--dv-del-fg);
  border-color: color-mix(in srgb, var(--dv-del-fg) 30%, transparent);
}
.oct-dv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dv-del-fg) 12%, transparent);
  color: var(--dv-del-fg);
}
.oct-dv-branch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 240px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--dv-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oct-dv-branch svg { flex: none; color: var(--dv-muted); }
.oct-dv-summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--dv-muted);
  font-variant-numeric: tabular-nums;
}
.oct-dv-add { color: var(--dv-add-fg); font-weight: 550; }
.oct-dv-del { color: var(--dv-del-fg); font-weight: 550; }
.oct-dv-progress {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 4.5%, transparent);
  font-size: 11.5px;
  color: var(--dv-muted);
  font-variant-numeric: tabular-nums;
}
.oct-dv-progress-track {
  width: 40px;
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  overflow: hidden;
}
.oct-dv-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dv-add-fg);
  transition: width 160ms ease;
}
.oct-dv-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  gap: 1px;
}
.oct-dv-seg button {
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}
.oct-dv-seg button:hover:not([aria-pressed="true"]) {
  color: var(--dv-ink);
}
.oct-dv-seg button[aria-pressed="true"] {
  background: var(--dv-elevated);
  color: var(--dv-ink);
  font-weight: 560;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* Sub-banners (merge/discard confirmation & status feedback) */
.oct-dv-subbar {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-elevated);
  font-size: 12px;
}
.oct-dv-subbar[data-tone="error"] {
  background: color-mix(in srgb, var(--dv-del-fg) 9%, var(--dv-chrome));
  color: var(--dv-del-fg);
}
.oct-dv-subbar[data-tone="success"] {
  background: color-mix(in srgb, var(--dv-add-fg) 9%, var(--dv-chrome));
  color: var(--dv-add-fg);
}
.oct-dv-subbar[data-tone="warning"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 10%, var(--dv-chrome));
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.oct-dv-subbar input[type="text"] {
  flex: 1 1 260px;
  min-width: 160px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--dv-line-strong);
  background: var(--dv-canvas);
  color: var(--dv-ink);
  font: inherit;
  font-size: 12px;
}
.oct-dv-radio {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  color: var(--dv-ink);
}

/* Main 2-pane layout */
.oct-dv-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  overflow: hidden;
}
.oct-dv-tree-pane {
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  border-right: 1px solid var(--dv-line);
  background: var(--dv-chrome);
}
.oct-dv-tree-resizer {
  position: absolute;
  top: 0;
  right: -2px;
  bottom: 0;
  width: 5px;
  cursor: col-resize;
  z-index: 6;
}
.oct-dv-tree-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  transition: background-color 120ms ease;
}
.oct-dv-tree-resizer:hover::after,
.oct-dv-tree-resizer[data-dragging="true"]::after {
  background: var(--dv-line-strong);
}
.oct-dv-tree-head {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-bottom: 1px solid var(--dv-line);
}
.oct-dv-tree-search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  color: var(--dv-faint);
}
.oct-dv-tree-search:focus-within {
  border-color: var(--dv-line-strong);
  color: var(--dv-muted);
}
.oct-dv-tree-search input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dv-ink);
  font: inherit;
  font-size: 12px;
  padding: 0;
}
.oct-dv-tree-search button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  font-size: 14px;
  line-height: 1;
}
.oct-dv-gen-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  text-align: start;
}
.oct-dv-gen-toggle:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-gen-toggle[aria-pressed="true"] {
  background: color-mix(in srgb, currentColor 5%, transparent);
  color: var(--dv-ink);
}
.oct-dv-tree-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 18%, transparent) transparent;
}
.oct-dv-tree-row {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  height: 27px;
  padding-right: 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 12px;
  text-align: start;
  cursor: pointer;
  white-space: nowrap;
}
.oct-dv-tree-row:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-tree-row[data-active="true"] {
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: var(--dv-ink);
  font-weight: 540;
}
.oct-dv-tree-row[data-viewed="true"] .oct-dv-tree-label {
  opacity: 0.56;
}
.oct-dv-tree-dir {
  color: var(--dv-muted);
  font-weight: 500;
}
.oct-dv-tree-chev {
  display: inline-flex;
  width: 12px;
  height: 12px;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dv-faint);
  transition: transform 120ms ease;
}
.oct-dv-tree-chev[data-open="true"] {
  transform: rotate(90deg);
}
.oct-dv-tree-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.oct-dv-tree-counts {
  display: inline-flex;
  gap: 3px;
  flex: none;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.oct-dv-tree-note-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dv-accent) 20%, transparent);
  color: var(--dv-accent);
  font-size: 10px;
  font-weight: 600;
  flex: none;
}
.oct-dv-status-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  font-weight: 700;
  flex: none;
}
.oct-dv-status-badge[data-status="added"],
.oct-dv-status-badge[data-status="untracked"] {
  color: var(--dv-add-fg);
  background: color-mix(in srgb, var(--dv-add-fg) 13%, transparent);
}
.oct-dv-status-badge[data-status="modified"] {
  color: var(--dv-accent);
  background: color-mix(in srgb, var(--dv-accent) 13%, transparent);
}
.oct-dv-status-badge[data-status="renamed"] {
  color: var(--dsw-alias-state-warn-label, #c7922e);
  background: color-mix(in srgb, #c7922e 14%, transparent);
}
.oct-dv-status-badge[data-status="deleted"] {
  color: var(--dv-del-fg);
  background: color-mix(in srgb, var(--dv-del-fg) 13%, transparent);
}
.oct-dv-viewed-dot {
  display: inline-flex;
  color: var(--dv-add-fg);
  flex: none;
}

/* Right Diff Code Stream */
.oct-dv-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 14px 18px 40px;
  background: var(--dv-well);
  display: flex;
  flex-direction: column;
  gap: 14px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, currentColor 20%, transparent) transparent;
}
.oct-dv-empty-card {
  margin: auto;
  max-width: 420px;
  padding: 28px 24px;
  text-align: center;
  border-radius: 12px;
  border: 1px solid var(--dv-line);
  background: var(--dv-canvas);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--dv-muted);
}
.oct-dv-file {
  border: 1px solid var(--dv-line);
  border-radius: 10px;
  background: var(--dv-canvas);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
  scroll-margin-top: 12px;
}
.oct-dv-file[data-active="true"] {
  border-color: var(--dv-line-strong);
}
.oct-dv-file-head {
  position: sticky;
  top: -14px;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--dv-line);
  border-radius: 10px 10px 0 0;
  background: color-mix(in srgb, var(--dv-chrome) 95%, transparent);
  backdrop-filter: blur(10px);
}
.oct-dv-file[data-collapsed="true"] .oct-dv-file-head {
  border-bottom: 0;
  border-radius: 10px;
}
.oct-dv-file-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dv-muted);
  cursor: pointer;
  flex: none;
}
.oct-dv-file-toggle:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-file-path {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}
.oct-dv-file-dir {
  color: var(--dv-faint);
  overflow: hidden;
  text-overflow: ellipsis;
}
.oct-dv-file-base {
  color: var(--dv-ink);
  font-weight: 600;
  flex: none;
}
.oct-dv-file-rename {
  margin-left: 8px;
  font-size: 11px;
  color: var(--dv-faint);
}
.oct-dv-stat-bar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 2px;
}
.oct-dv-stat-pip {
  width: 6px;
  height: 6px;
  border-radius: 1.5px;
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.oct-dv-stat-pip[data-kind="add"] { background: var(--dv-add-fg); }
.oct-dv-stat-pip[data-kind="del"] { background: var(--dv-del-fg); }
.oct-dv-file-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.oct-dv-viewed-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dv-line);
  background: transparent;
  color: var(--dv-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.oct-dv-viewed-btn:hover {
  background: var(--dv-hover);
  color: var(--dv-ink);
}
.oct-dv-viewed-btn[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--dv-add-fg) 42%, transparent);
  background: color-mix(in srgb, var(--dv-add-fg) 12%, transparent);
  color: var(--dv-add-fg);
  font-weight: 550;
}
.oct-dv-file-body {
  overflow: hidden;
  border-radius: 0 0 10px 10px;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 20px;
  tab-size: 2;
}
.oct-dv-file-notice {
  padding: 18px 16px;
  text-align: center;
  font-family: var(--ds-font-family-sans, inherit);
  font-size: 12px;
  color: var(--dv-muted);
}

/* Hunk row */
.oct-dv-hunk {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 26px;
  padding: 3px 14px;
  background: var(--dv-hunk-bg);
  border-top: 1px solid var(--dv-line);
  border-bottom: 1px solid var(--dv-line);
  color: var(--dv-hunk-fg);
  font-size: 11.5px;
  user-select: none;
  scroll-margin-top: 48px;
}
.oct-dv-file-body > .oct-dv-hunk:first-child {
  border-top: 0;
}
.oct-dv-hunk[data-active-hunk="true"] {
  box-shadow: inset 3px 0 0 var(--dv-accent);
  background: color-mix(in srgb, var(--dv-accent) 14%, var(--dv-chrome));
}
.oct-dv-hunk-range {
  font-weight: 560;
  white-space: nowrap;
}
.oct-dv-hunk-ctx {
  color: var(--dv-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.85;
}
.oct-dv-eof-notice {
  padding: 2px 14px;
  font-size: 11px;
  color: var(--dv-faint);
  background: var(--dv-chrome);
}

/* Shared line cells & dual gutters */
.oct-dv-gutter-btn {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  flex: none;
  padding: 0 8px 0 4px;
  border: 0;
  background: transparent;
  color: var(--dv-faint);
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  user-select: none;
  cursor: pointer;
}
.oct-dv-gutter-btn:hover {
  color: var(--dv-ink);
}
.oct-dv-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  background: var(--dv-accent);
  color: #fff;
  font-family: var(--ds-font-family-sans, inherit);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  opacity: 0;
  transform: scale(0.86);
  transition: opacity 90ms ease, transform 90ms ease;
}
.oct-dv-cell:hover .oct-dv-plus,
.oct-dv-u-row:hover .oct-dv-plus,
.oct-dv-gutter-btn:focus-visible .oct-dv-plus {
  opacity: 1;
  transform: scale(1);
}
.oct-dv-ln {
  min-width: 34px;
  text-align: right;
  display: inline-block;
}
.oct-dv-code {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0 12px 0 6px;
  white-space: pre;
  overflow-x: auto;
  scrollbar-width: none;
}
.oct-dv-code::-webkit-scrollbar { display: none; }
.oct-dv[data-wrap="true"] .oct-dv-code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overflow-x: visible;
}
.oct-dv-sigil {
  flex: none;
  width: 14px;
  text-align: center;
  user-select: none;
  opacity: 0.72;
}

/* Split layout */
.oct-dv-split-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.oct-dv-cell {
  display: flex;
  align-items: stretch;
  min-width: 0;
  min-height: 20px;
}
.oct-dv-cell-left {
  border-right: 1px solid var(--dv-line);
}
.oct-dv-cell-empty {
  background: var(--dv-hatch);
}
.oct-dv-cell[data-kind="del"] { background: var(--dv-del-bg); }
.oct-dv-cell[data-kind="del"] .oct-dv-gutter-btn { background: var(--dv-del-gutter); }
.oct-dv-cell[data-kind="del"] .oct-dv-sigil { color: var(--dv-del-fg); }
.oct-dv-cell[data-kind="add"] { background: var(--dv-add-bg); }
.oct-dv-cell[data-kind="add"] .oct-dv-gutter-btn { background: var(--dv-add-gutter); }
.oct-dv-cell[data-kind="add"] .oct-dv-sigil { color: var(--dv-add-fg); }
.oct-dv-cell[data-ws="true"],
.oct-dv-u-row[data-ws="true"] {
  background: transparent;
  opacity: 0.78;
}
.oct-dv-cell[data-ws="true"] .oct-dv-gutter-btn,
.oct-dv-u-row[data-ws="true"] .oct-dv-gutter-btn {
  background: transparent;
}

/* Unified layout */
.oct-dv-u-row {
  display: flex;
  align-items: stretch;
  min-width: 0;
  min-height: 20px;
}
.oct-dv-u-row[data-kind="del"] { background: var(--dv-del-bg); }
.oct-dv-u-row[data-kind="del"] .oct-dv-gutter-btn { background: var(--dv-del-gutter); }
.oct-dv-u-row[data-kind="del"] .oct-dv-sigil { color: var(--dv-del-fg); }
.oct-dv-u-row[data-kind="add"] { background: var(--dv-add-bg); }
.oct-dv-u-row[data-kind="add"] .oct-dv-gutter-btn { background: var(--dv-add-gutter); }
.oct-dv-u-row[data-kind="add"] .oct-dv-sigil { color: var(--dv-add-fg); }

/* Inline word-level highlight spans */
.oct-dv-chg-del {
  background: var(--dv-del-word);
  border-radius: 2.5px;
}
.oct-dv-chg-add {
  background: var(--dv-add-word);
  border-radius: 2.5px;
}

/* Syntax tokens */
.oct-dv-t-keyword { color: var(--dv-tok-keyword); }
.oct-dv-t-type { color: var(--dv-tok-type); }
.oct-dv-t-string { color: var(--dv-tok-string); }
.oct-dv-t-number { color: var(--dv-tok-number); }
.oct-dv-t-comment { color: var(--dv-tok-comment); font-style: italic; }
.oct-dv-t-fn { color: var(--dv-tok-fn); }
.oct-dv-t-property { color: var(--dv-tok-property); }
.oct-dv-t-tag { color: var(--dv-tok-tag); }
.oct-dv-t-attr { color: var(--dv-tok-attr); }
.oct-dv-t-variable { color: var(--dv-tok-variable); }
.oct-dv-t-operator { color: var(--dv-tok-operator); }
.oct-dv-t-punctuation { color: var(--dv-tok-punctuation); }
.oct-dv-t-heading { color: var(--dv-tok-heading); font-weight: 600; }

/* Inline review threads */
.oct-dv-thread-slot {
  padding: 6px 14px 8px;
  border-top: 1px solid var(--dv-line);
  border-bottom: 1px solid var(--dv-line);
  background: var(--dv-chrome);
  font-family: var(--ds-font-family-sans, inherit);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oct-dv-note-card {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dv-accent) 28%, var(--dv-line));
  border-left: 3px solid var(--dv-accent);
  background: var(--dv-canvas);
}
.oct-dv-note-body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.oct-dv-note-meta {
  font-size: 11px;
  color: var(--dv-muted);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.oct-dv-note-text {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dv-ink);
  white-space: pre-wrap;
  word-break: break-word;
}
.oct-dv-note-actions {
  display: inline-flex;
  gap: 4px;
  flex: none;
}
.oct-dv-note-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--dv-line-strong);
  background: var(--dv-canvas);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
}
.oct-dv-note-editor textarea {
  width: 100%;
  min-height: 60px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dv-line);
  background: var(--dv-chrome);
  color: var(--dv-ink);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  resize: vertical;
  outline: none;
}
.oct-dv-note-editor textarea:focus {
  border-color: var(--dv-line-strong);
}
.oct-dv-note-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.oct-dv-note-hint {
  font-size: 11px;
  color: var(--dv-faint);
}

@container (max-width: 760px) {
  .oct-dv-split-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .oct-dv-cell-left {
    border-right: 0;
    border-bottom: 1px dashed var(--dv-line);
  }
  .oct-dv-cell-empty {
    display: none;
  }
}
${worktreeAgentMergeStyles}
`;

function ensureDiffReviewerStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = diffReviewerStyles;
  document.head.appendChild(el);
}

function DvIcon({ name }: { name: 'back' | 'sidebar' | 'branch' | 'chevron' | 'folder' | 'copy' | 'check' | 'up' | 'down' | 'search' | 'wrap' | 'refresh' | 'collapse' | 'expand' }) {
  const body = {
    back: <path d="M9.5 3.5 5 8l4.5 4.5M5.5 8H13" />,
    sidebar: <><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" /><path d="M6 2.8v10.4" /></>,
    branch: <><circle cx="4.5" cy="3.5" r="1.4" /><circle cx="11.5" cy="4.5" r="1.4" /><circle cx="4.5" cy="12.5" r="1.4" /><path d="M4.5 4.9v6.2M11.5 5.9c0 3.6-7 1.8-7 5.2" /></>,
    chevron: <path d="m6 4 4 4-4 4" />,
    folder: <path d="M2.2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.4h4.9a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2z" />,
    copy: <><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4" /><path d="M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1a1.2 1.2 0 0 0 1.2 1.2h1.3" /></>,
    check: <path d="M3.2 8.4 6.4 11.4 12.8 4.6" />,
    up: <path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7" />,
    down: <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />,
    search: <><circle cx="7" cy="7" r="4.3" /><path d="m10.3 10.3 3 3" /></>,
    wrap: <><path d="M2.5 4.5h11M2.5 8h8a2 2 0 1 1 0 4h-2" /><path d="m9.8 10.4-1.6 1.6 1.6 1.6M2.5 12h3" /></>,
    refresh: <><path d="M12.8 8a4.8 4.8 0 1 1-1.2-3.2" /><path d="M12.8 2.8v2.6h-2.6" /></>,
    collapse: <path d="M4.5 6 8 3l3.5 3M4.5 10 8 13l3.5-3" />,
    expand: <path d="M4.5 5.5 8 8.5l3.5-3M4.5 10.5 8 7.5l3.5 3" />,
  }[name];
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {body}
    </svg>
  );
}

const HighlightedLine = React.memo(function HighlightedLine({
  content,
  language,
  lineKind,
  inlineSpans,
  whitespaceOnly,
}: {
  content: string;
  language: DiffLanguage;
  lineKind: 'add' | 'del' | 'ctx';
  inlineSpans: DiffRenderLine['inlineSpans'];
  whitespaceOnly: boolean | undefined;
}) {
  if (!content) return <> </>;
  const tokens = tokenizeSyntaxLine(content, language);
  const segments = whitespaceOnly
    ? tokens.map((tok) => ({ text: tok.text, syntax: tok.kind, changed: false }))
    : mergeSyntaxAndInlineSpans(tokens, inlineSpans);
  const changeClass = lineKind === 'del' ? 'oct-dv-chg-del' : lineKind === 'add' ? 'oct-dv-chg-add' : '';
  return (
    <>
      {segments.map((seg, idx) => {
        const syntaxClass = seg.syntax === 'plain' ? '' : `oct-dv-t-${seg.syntax}`;
        const cls = seg.changed && changeClass
          ? syntaxClass ? `${syntaxClass} ${changeClass}` : changeClass
          : syntaxClass;
        return cls ? <span key={idx} className={cls}>{seg.text}</span> : <React.Fragment key={idx}>{seg.text}</React.Fragment>;
      })}
    </>
  );
});

export function statusInitial(status: string): string {
  switch (status) {
    case 'added': return 'A';
    case 'deleted': return 'D';
    case 'renamed': return 'R';
    case 'untracked': return 'U';
    default: return 'M';
  }
}

const DiffNoteEditor = React.memo(function DiffNoteEditor({
  meta,
  initialValue,
  placeholder,
  hint,
  cancelLabel,
  saveLabel,
  onCancel,
  onSave,
}: {
  meta: string;
  initialValue: string;
  placeholder: string;
  hint: string;
  cancelLabel: string;
  saveLabel: string;
  onCancel: () => void;
  onSave: (trimmedText: string) => void;
}) {
  const [draft, setDraft] = React.useState(initialValue);
  React.useEffect(() => { setDraft(initialValue); }, [initialValue]);
  const submit = () => {
    const trimmed = draft.trim();
    if (trimmed) onSave(trimmed);
  };
  return (
    <div className="oct-dv-note-editor">
      <span className="oct-dv-note-meta">{meta}</span>
      <textarea
        autoFocus
        rows={2}
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="oct-dv-note-editor-foot">
        <span className="oct-dv-note-hint">{hint}</span>
        <div className="oct-dv-note-actions">
          <button type="button" className="oct-dv-btn" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button type="button" className="oct-dv-btn oct-dv-btn-primary" disabled={!draft.trim()} onClick={submit}>
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
});

export function WorktreeDiffReviewer(props: WorktreeDiffReviewerProps): React.ReactElement {
  const {
    runId,
    worktree,
    diffData,
    parsedFiles,
    fileDiffStates,
    loadFileDiff,
    loadingDiff,
    live,
    canResume,
    t,
    focusFile,
    onFocusFileHandled,
    onClose,
    onRefresh,
    diffMode,
    onDiffModeChange,
    wrapLines,
    onWrapLinesChange,
    ignoreWhitespace,
    onIgnoreWhitespaceChange,
    hideGenerated,
    onHideGeneratedChange,
    viewedFiles,
    onToggleViewed,
    annotations,
    onSaveAnnotation,
    onDeleteAnnotation,
    onClearAnnotations,
    onSendAnnotations,
    confirmAction,
    preflight,
    onConfirmActionChange,
    mergeStrategy,
    onMergeStrategyChange,
    commitMessage,
    onCommitMessageChange,
    busyAction,
    feedback,
    onMerge,
    onDiscard,
    onResolveConflict,
  } = props;
  const reviewOnly = isOpenCodeEditWorktree(worktree);
  const native = needsOpenCodeSmartMerge(worktree);
  const agentMerge = readWorktreeAgentMerge(worktree);
  const processingAgentMerge = agentMerge?.status === 'processing';

  const isZh = t('language') === 'zh';
  const copy = React.useMemo(() => ({
    back: isZh ? '返回对话' : 'Back to Session',
    backTitle: isZh ? '返回会话 (Esc)' : 'Back to session (Esc)',
    toggleTree: isZh ? '切换文件树' : 'Toggle file tree',
    split: isZh ? '分栏' : 'Split',
    unified: isZh ? '统一' : 'Unified',
    wrap: isZh ? '换行' : 'Wrap',
    ignoreWs: isZh ? '忽略空白' : 'Whitespace',
    ignoreWsTitle: isZh ? '淡化仅空白改动的行' : 'De-emphasize whitespace-only line changes',
    prevHunk: isZh ? '上一处变更 (Alt+↑)' : 'Previous hunk (Alt+↑)',
    nextHunk: isZh ? '下一处变更 (Alt+↓)' : 'Next hunk (Alt+↓)',
    collapseAll: isZh ? '全部折叠' : 'Collapse all',
    expandAll: isZh ? '全部展开' : 'Expand all',
    viewed: isZh ? '已审阅' : 'Viewed',
    viewedProgress: (done: number, total: number) => (isZh ? `${done}/${total} 已审阅` : `${done}/${total} viewed`),
    copyPath: isZh ? '复制路径' : 'Copy path',
    copied: isZh ? '已复制' : 'Copied',
    truncated: isZh ? 'Diff 已截断' : 'Diff truncated',
    hideGenOn: (count: number) => (isZh ? `已隐藏 ${count} 个生成文件 · 显示` : `${count} generated hidden · Show`),
    hideGenOff: (count: number) => (isZh ? `隐藏生成文件 (${count})` : `Hide generated (${count})`),
    onlyGenTitle: (count: number) => (isZh ? `本次变更均为生成文件（共 ${count} 个），当前已自动折叠隐藏。` : `All ${count} changed files match generated/lockfile patterns.`),
    showAllGen: (count: number) => (isZh ? `显示全部 ${count} 个生成文件` : `Show all ${count} generated files`),
    binaryFallback: isZh ? '二进制文件变更，无法以文本预览。' : 'Binary file changed — text preview unavailable.',
    emptyHunk: (truncated: boolean) => (truncated
      ? (isZh ? '因 Diff 总量上限截断，该文件内容未完整展开。' : 'Diff content omitted because the response was truncated.')
      : (isZh ? '无文本内容改动（可能为空文件或纯重命名）。' : 'No textual hunks to display (empty file or metadata-only change).')),
    sendNotes: (count: number) => (isZh
      ? `打包发送 ${count} 条批注给 Agent 修改`
      : count === 1 ? 'Send 1 note to agent' : `Send ${count} notes to agent`),
    noteHint: isZh ? 'Enter 保存 · Shift+Enter 换行 · Esc 取消' : 'Enter to save · Shift+Enter newline · Esc cancel',
    lineRef: (side: 'old' | 'new', line?: number) => (line === undefined
      ? (isZh ? '变更行' : 'diff line')
      : side === 'old'
        ? (isZh ? `旧行 ${line}` : `old line ${line}`)
        : (isZh ? `第 ${line} 行` : `line ${line}`)),
    diffAriaLabel: isZh ? '全屏代码变更审阅' : 'Full-page worktree diff reviewer',
    viewModeLabel: isZh ? 'Diff 展示模式' : 'Diff layout mode',
    resizeTree: isZh ? '调整文件树宽度' : 'Resize file tree',
  }), [isZh]);

  const [treeOpen, setTreeOpen] = React.useState(true);
  const [treeWidth, setTreeWidth] = React.useState(() =>
    readStoredNumber(STORAGE_DIFF_TREE_WIDTH, DIFF_TREE_MIN_WIDTH, DIFF_TREE_MAX_WIDTH, DIFF_TREE_DEFAULT_WIDTH),
  );
  const [draggingTree, setDraggingTree] = React.useState(false);
  const [hideViewed, setHideViewed] = React.useState(false);
  const [fileQuery, setFileQuery] = React.useState('');
  const [collapsedDirs, setCollapsedDirs] = React.useState<Record<string, boolean>>({});
  const [collapsedFiles, setCollapsedFiles] = React.useState<Record<string, boolean>>({});
  const [activeFile, setActiveFile] = React.useState<string | null>(focusFile);
  const [copiedPath, setCopiedPath] = React.useState<string | null>(null);
  const [activeHunkGlobal, setActiveHunkGlobal] = React.useState(-1);
  const [editingLine, setEditingLine] = React.useState<ParsedDiffLine | null>(null);
  const [editingNoteId, setEditingNoteId] = React.useState<string | null>(null);
  const [editingInitialNote, setEditingInitialNote] = React.useState('');

  const mainRef = React.useRef<HTMLDivElement>(null);
  const treePaneRef = React.useRef<HTMLElement>(null);
  const fileRefs = React.useRef(new Map<string, HTMLElement>());
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    ensureDiffReviewerStyles();
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const allFiles = diffData?.files ?? [];
  const partitioned = React.useMemo(
    () => partitionDiffFiles(allFiles, hideGenerated),
    [allFiles, hideGenerated],
  );
  const filteredFiles = React.useMemo(
    () => filterDiffFiles(partitioned.visible, fileQuery, hideViewed ? viewedFiles : undefined),
    [partitioned.visible, fileQuery, hideViewed, viewedFiles],
  );

  const treeNodes = React.useMemo(() => buildDiffFileTree(filteredFiles), [filteredFiles]);

  const parsedByPath = React.useMemo(() => {
    const map = new Map<string, ParsedDiffFile>();
    for (const file of parsedFiles ?? []) map.set(file.path, file);
    return map;
  }, [parsedFiles]);

  const modelCache = React.useMemo(() => new WeakMap<DiffFileViewModel['meta'], {
    parsed: ParsedDiffFile | undefined; model: DiffFileViewModel;
  }>(), [ignoreWhitespace]);
  const fileModels = React.useMemo(() => filteredFiles.map(meta => {
    const parsed = fileDiffStates?.[meta.path]?.parsed ?? parsedByPath.get(meta.path);
    const cached = modelCache.get(meta);
    if (cached && cached.parsed === parsed) return cached.model;
    const model = buildDiffFileViewModel(meta, parsed, { ignoreWhitespace });
    modelCache.set(meta, { parsed, model });
    return model;
  }), [filteredFiles, fileDiffStates, parsedByPath, ignoreWhitespace, modelCache]);

  const scheduler = React.useRef<ReturnType<typeof createDiffLoadScheduler> | null>(null);
  const visible = React.useRef(new Set<string>());
  const forceLoads = React.useRef(new Set<string>());
  const latest = React.useRef({ loadFileDiff, fileDiffStates });
  latest.current = { loadFileDiff, fileDiffStates };
  const onDemand = diffData?.mode === 'summary' && !!loadFileDiff;
  React.useEffect(() => {
    if (!onDemand) return;
    const queue = createDiffLoadScheduler({
      loadFile: async path => {
        const force = forceLoads.current.delete(path);
        if (fileRefs.current.has(path)) await latest.current.loadFileDiff?.(path, { force });
      },
      isFileVisible: path => visible.current.has(path),
      isFileExpanded: path => fileRefs.current.get(path)?.dataset.collapsed === 'false',
    });
    scheduler.current = queue;
    return () => {
      queue.dispose();
      scheduler.current = null;
      forceLoads.current.clear();
      visible.current.clear();
    };
  }, [onDemand, diffData]);

  const prefetched = React.useRef<LocalAgentDiffResponse | null>(null);
  React.useEffect(() => {
    const queue = scheduler.current;
    if (!queue || !diffData) return;
    const eligible = filteredFiles.filter(file => collapsedFiles[file.path] !== true && !viewedFiles.has(file.path)
      && !file.binary && !shouldDeferFileDiffAutoLoad(file));
    const auto = (path: string) => {
      const state = latest.current.fileDiffStates?.[path];
      if (!state || state.status === 'idle') queue.request(path, { viewportOnly: true });
    };
    if (prefetched.current !== diffData) {
      prefetched.current = diffData;
      for (const file of eligible.filter(f => !(f.generated ?? isGeneratedDiffPath(f.path))).slice(0, INITIAL_PREFETCH_FILE_COUNT)) {
        visible.current.add(file.path);
        auto(file.path);
      }
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) {
        const path = (entry.target as HTMLElement).dataset.path!;
        if (entry.isIntersecting) {
          visible.current.add(path);
          auto(path);
        } else {
          visible.current.delete(path);
          queue.cancelViewportOnly(path);
        }
      }
    }, { root: mainRef.current, rootMargin: '600px 0px' });
    for (const file of eligible) {
      const node = fileRefs.current.get(file.path);
      if (node) observer?.observe(node);
    }
    return () => {
      observer?.disconnect();
      visible.current.clear();
      queue.prune();
    };
  }, [diffData, filteredFiles, collapsedFiles, viewedFiles, onDemand]);

  const requestFile = React.useCallback((path: string, force = false) => {
    if (force) forceLoads.current.add(path);
    scheduler.current?.request(path, { priority: true });
  }, []);

  const hunkOffsets = React.useMemo(() => {
    const offsets = new Map<string, number>();
    let total = 0;
    for (const vm of fileModels) {
      offsets.set(vm.path, total);
      const isCollapsed = collapsedFiles[vm.path] === true;
      if (!isCollapsed) total += vm.hunkCount;
    }
    return { offsets, total };
  }, [fileModels, collapsedFiles]);

  const notesByFileCount = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of annotations) {
      counts.set(note.file, (counts.get(note.file) ?? 0) + 1);
    }
    return counts;
  }, [annotations]);

  const notesByAnchor = React.useMemo(() => {
    const map = new Map<string, DiffAnnotation[]>();
    for (const note of annotations) {
      const key = `${note.file}\0${note.side}\0${note.line ?? ''}`;
      const list = map.get(key);
      if (list) list.push(note);
      else map.set(key, [note]);
    }
    return map;
  }, [annotations]);

  const totalAdd = React.useMemo(() => partitioned.visible.reduce((s, f) => s + f.additions, 0), [partitioned.visible]);
  const totalDel = React.useMemo(() => partitioned.visible.reduce((s, f) => s + f.deletions, 0), [partitioned.visible]);
  const viewedVisibleCount = React.useMemo(
    () => partitioned.visible.filter((f) => viewedFiles.has(f.path)).length,
    [partitioned.visible, viewedFiles],
  );
  const allCollapsed = fileModels.length > 0 && fileModels.every((vm) => collapsedFiles[vm.path] === true);

  const jumpToFile = React.useCallback((filePath: string) => {
    requestFile(filePath);
    setActiveFile(filePath);
    setCollapsedFiles((prev) => (prev[filePath] ? { ...prev, [filePath]: false } : prev));
    requestAnimationFrame(() => {
      const el = fileRefs.current.get(filePath);
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  }, [requestFile]);

  React.useEffect(() => {
    if (!focusFile || !diffData) return;
    if (hideGenerated && !partitioned.visible.some((f) => f.path === focusFile) && allFiles.some((f) => f.path === focusFile)) {
      onFocusFileHandled?.();
      return;
    }
    jumpToFile(focusFile);
    onFocusFileHandled?.();
  }, [focusFile, diffData, allFiles, hideGenerated, partitioned.visible, jumpToFile, onFocusFileHandled]);

  const jumpHunk = React.useCallback((delta: 1 | -1) => {
    const total = hunkOffsets.total;
    if (total <= 0) return;
    setActiveHunkGlobal((prev) => {
      const next = prev < 0 ? (delta === 1 ? 0 : total - 1) : (prev + delta + total) % total;
      requestAnimationFrame(() => {
        const el = mainRef.current?.querySelector<HTMLElement>(`[data-hunk-global="${next}"]`);
        el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      });
      return next;
    });
  }, [hunkOffsets.total]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowDown') {
        event.preventDefault();
        jumpHunk(1);
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowUp') {
        event.preventDefault();
        jumpHunk(-1);
        return;
      }
      if (shouldCloseFullDiffOnKeydown(event, { fullDiffOpen: true, editingNote: editingLine !== null })) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editingLine, jumpHunk, onClose]);

  const dragCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  const startResizeTree = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = treeWidth;
    let latest = startWidth;
    setDraggingTree(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampDiffTreeWidth(startWidth + (moveEvent.clientX - startX));
      if (treePaneRef.current) {
        treePaneRef.current.style.width = `${latest}px`;
      } else {
        setTreeWidth(latest);
      }
    };
    const cleanup = (persist: boolean) => {
      dragCleanupRef.current = null;
      setDraggingTree(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (persist) {
        setTreeWidth(latest);
        writeStoredNumber(STORAGE_DIFF_TREE_WIDTH, latest);
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    const onUp = () => cleanup(true);
    dragCleanupRef.current = () => cleanup(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleCopyPath = (path: string) => {
    void navigator.clipboard?.writeText(path).catch(() => {});
    setCopiedPath(path);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedPath((prev) => (prev === path ? null : prev));
    }, 1400);
  };

  const openNoteEditor = (line: ParsedDiffLine, existing?: DiffAnnotation) => {
    if (reviewOnly || !line.annotatable) return;
    setEditingLine(line);
    setEditingNoteId(existing?.id ?? null);
    setEditingInitialNote(existing?.note ?? '');
  };

  const cancelNoteEditor = () => {
    setEditingLine(null);
    setEditingNoteId(null);
    setEditingInitialNote('');
  };

  const commitNote = (trimmed: string) => {
    if (!editingLine || !trimmed) return;
    onSaveAnnotation(editingLine, trimmed, editingNoteId);
    cancelNoteEditor();
  };

  const renderThreadSlot = (targets: readonly DiffRenderLine[]) => {
    const items: Array<{ note: DiffAnnotation; raw: ParsedDiffLine }> = [];
    let editorTarget: DiffRenderLine | null = null;
    for (const target of targets) {
      if (editingLine && editingLine.id === target.raw.id) {
        editorTarget = target;
      }
      if (!target.raw.annotatable) continue;
      const key = `${target.raw.file}\0${target.side}\0${target.anchorLine ?? ''}`;
      const found = notesByAnchor.get(key);
      if (found) {
        for (const note of found) {
          if (!items.some((entry) => entry.note.id === note.id)) {
            items.push({ note, raw: target.raw });
          }
        }
      }
    }
    if (items.length === 0 && !editorTarget) return null;
    return (
      <div className="oct-dv-thread-slot">
        {items.map(({ note, raw }) => (
          <div key={note.id} className="oct-dv-note-card">
            <div className="oct-dv-note-body">
              <span className="oct-dv-note-meta">{copy.lineRef(note.side, note.line)}</span>
              <span className="oct-dv-note-text">{note.note}</span>
            </div>
            <div className="oct-dv-note-actions">
              <button type="button" className="oct-dv-btn" onClick={() => openNoteEditor(raw, note)}>
                {t('localAgentsDiffEditNote')}
              </button>
              <button type="button" className="oct-dv-btn oct-dv-btn-danger" onClick={() => onDeleteAnnotation(note.id)}>
                {t('localAgentsDiffDeleteNote')}
              </button>
            </div>
          </div>
        ))}
        {editorTarget && (
          <DiffNoteEditor
            key={`${editorTarget.raw.id}:${editingNoteId ?? 'new'}`}
            meta={`${editorTarget.raw.file} · ${copy.lineRef(editorTarget.side, editorTarget.anchorLine)}`}
            initialValue={editingInitialNote}
            placeholder={t('localAgentsDiffNotePlaceholder')}
            hint={copy.noteHint}
            cancelLabel={t('localAgentsWorktreeCancel')}
            saveLabel={t('localAgentsDiffSaveNote')}
            onCancel={cancelNoteEditor}
            onSave={commitNote}
          />
        )}
      </div>
    );
  };

  const renderTreeNodes = (nodes: readonly DiffTreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const padLeft = 8 + depth * 13;
      if (node.kind === 'dir') {
        const isOpen = fileQuery.trim() ? true : collapsedDirs[node.path] !== true;
        return (
          <React.Fragment key={`dir:${node.path}`}>
            <button
              type="button"
              className="oct-dv-tree-row oct-dv-tree-dir"
              style={{ paddingLeft: padLeft }}
              aria-expanded={isOpen}
              title={node.path}
              onClick={() => setCollapsedDirs((prev) => ({ ...prev, [node.path]: isOpen }))}
            >
              <span className="oct-dv-tree-chev" data-open={isOpen}><DvIcon name="chevron" /></span>
              <DvIcon name="folder" />
              <span className="oct-dv-tree-label">{node.name}</span>
              <span className="oct-dv-tree-counts">{node.fileCount}</span>
            </button>
            {isOpen && renderTreeNodes(node.children, depth + 1)}
          </React.Fragment>
        );
      }
      const { file } = node;
      const isViewed = viewedFiles.has(file.path);
      const isActive = activeFile === file.path;
      const noteCount = notesByFileCount.get(file.path) ?? 0;
      return (
        <button
          key={`file:${file.path}`}
          type="button"
          className="oct-dv-tree-row"
          style={{ paddingLeft: padLeft + 14 }}
          data-active={isActive}
          data-viewed={isViewed}
          title={file.path}
          onClick={() => jumpToFile(file.path)}
        >
          <span className="oct-dv-status-badge" data-status={file.status}>{statusInitial(file.status)}</span>
          <span className="oct-dv-tree-label">{node.name}</span>
          {noteCount > 0 && <span className="oct-dv-tree-note-badge">{noteCount}</span>}
          <span className="oct-dv-tree-counts">
            {file.additions > 0 && <span className="oct-dv-add">+{file.additions}</span>}
            {file.deletions > 0 && <span className="oct-dv-del">-{file.deletions}</span>}
          </span>
          {isViewed && <span className="oct-dv-viewed-dot" aria-label={copy.viewed}><DvIcon name="check" /></span>}
        </button>
      );
    });

  const progressPct = partitioned.visible.length > 0
    ? Math.round((viewedVisibleCount / partitioned.visible.length) * 100)
    : 0;

  return (
    <section
      className="oct-dv"
      role="region"
      aria-label={copy.diffAriaLabel}
      data-mode={diffMode}
      data-wrap={wrapLines ? 'true' : 'false'}
    >
      <header className="oct-dv-bar">
        <div className="oct-dv-bar-left">
          <button type="button" className="oct-dv-btn oct-dv-btn-back" title={copy.backTitle} onClick={onClose}>
            <DvIcon name="back" />
            <span>{copy.back}</span>
          </button>
          <span className="oct-dv-sep" aria-hidden="true" />
          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-icon"
            aria-label={copy.toggleTree}
            title={copy.toggleTree}
            aria-pressed={treeOpen}
            onClick={() => setTreeOpen((v) => !v)}
          >
            <DvIcon name="sidebar" />
          </button>
          <span className="oct-dv-branch" title={worktree.path}>
            <DvIcon name="branch" />
            <span>{worktree.branch}</span>
          </span>
          {reviewOnly && <span className="dtr-sv-pill" data-review-only="true">{t('wtReviewOnlyLabel')}</span>}
          {diffData && (
            <span className="oct-dv-summary">
              <span>{partitioned.hiddenGeneratedCount
                ? (isZh ? `${partitioned.visible.length} 个源码文件` : `${partitioned.visible.length} source files`)
                : diffData.hasChanges ? t('localAgentsWorktreeFilesCount', { count: allFiles.length }) : t('localAgentsWorktreeNoChanges')}</span>
              {totalAdd > 0 && <span className="oct-dv-add">+{totalAdd}</span>}
              {totalDel > 0 && <span className="oct-dv-del">-{totalDel}</span>}
              {partitioned.hiddenGeneratedCount > 0 && <small>{isZh ? `已隐藏 ${partitioned.hiddenGeneratedCount} 个生成文件` : `${partitioned.hiddenGeneratedCount} generated hidden`}</small>}
            </span>
          )}
          {partitioned.visible.length > 0 && (
            <span className="oct-dv-progress">
              <span>{copy.viewedProgress(viewedVisibleCount, partitioned.visible.length)}</span>
              <span className="oct-dv-progress-track" aria-hidden="true">
                <span className="oct-dv-progress-fill" style={{ width: `${progressPct}%` }} />
              </span>
            </span>
          )}
          {diffData?.mode !== 'summary' && diffData?.truncated && <span className="dtr-sv-pill">{copy.truncated}</span>}
        </div>

        <div className="oct-dv-bar-right">
          {!reviewOnly && annotations.length > 0 && (
            <>
              <button
                type="button"
                className="oct-dv-btn oct-dv-btn-accent"
                disabled={!canResume || live || busyAction !== null}
                onClick={() => { void onSendAnnotations(); }}
              >
                {busyAction === 'notes' ? t('localAgentsDiffSendingNotes') : copy.sendNotes(annotations.length)}
              </button>
              <button
                type="button"
                className="oct-dv-btn"
                disabled={busyAction !== null}
                onClick={() => {
                  onClearAnnotations();
                  cancelNoteEditor();
                }}
              >
                {t('localAgentsDiffClearNotes')}
              </button>
              <span className="oct-dv-sep" aria-hidden="true" />
            </>
          )}

          <div className="oct-dv-seg" role="group" aria-label={copy.viewModeLabel}>
            <button type="button" aria-pressed={diffMode === 'split'} onClick={() => onDiffModeChange('split')}>
              {copy.split}
            </button>
            <button type="button" aria-pressed={diffMode === 'unified'} onClick={() => onDiffModeChange('unified')}>
              {copy.unified}
            </button>
          </div>

          <button
            type="button"
            className="oct-dv-btn"
            aria-pressed={wrapLines}
            title={copy.wrap}
            onClick={() => onWrapLinesChange(!wrapLines)}
          >
            <DvIcon name="wrap" />
            <span>{copy.wrap}</span>
          </button>

          <button
            type="button"
            className="oct-dv-btn"
            aria-pressed={ignoreWhitespace}
            title={copy.ignoreWsTitle}
            onClick={() => onIgnoreWhitespaceChange(!ignoreWhitespace)}
          >
            <span>{copy.ignoreWs}</span>
          </button>

          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-icon"
            title={allCollapsed ? copy.expandAll : copy.collapseAll}
            aria-label={allCollapsed ? copy.expandAll : copy.collapseAll}
            disabled={fileModels.length === 0}
            onClick={() => {
              if (allCollapsed) {
                setCollapsedFiles({});
              } else {
                const next: Record<string, boolean> = {};
                for (const vm of fileModels) next[vm.path] = true;
                setCollapsedFiles(next);
              }
            }}
          >
            <DvIcon name={allCollapsed ? 'expand' : 'collapse'} />
          </button>

          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-icon"
            title={copy.prevHunk}
            aria-label={copy.prevHunk}
            disabled={hunkOffsets.total <= 0}
            onClick={() => jumpHunk(-1)}
          >
            <DvIcon name="up" />
          </button>
          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-icon"
            title={copy.nextHunk}
            aria-label={copy.nextHunk}
            disabled={hunkOffsets.total <= 0}
            onClick={() => jumpHunk(1)}
          >
            <DvIcon name="down" />
          </button>
          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-icon"
            title={t('localAgentsRefresh')}
            aria-label={t('localAgentsRefresh')}
            disabled={loadingDiff}
            onClick={onRefresh}
          >
            <DvIcon name="refresh" />
          </button>

          {!live && worktree.status === 'active' && (
            <>
              <span className="oct-dv-sep" aria-hidden="true" />
              {native ? <OpenCodeSmartMergeEntry runId={runId} sessionId={props.sessionId} t={t} className="oct-dv-btn oct-dv-btn-primary"/>
                : !reviewOnly && (
                <button
                  type="button"
                  className="oct-dv-btn oct-dv-btn-primary"
                  disabled={busyAction !== null || processingAgentMerge || (diffData !== null && !diffData.hasChanges)}
                  onClick={() => onConfirmActionChange(confirmAction === 'merge' ? null : 'merge')}
                >
                  {t('localAgentsWorktreeMerge')}
                </button>
              )}
              <button
                type="button"
                className="oct-dv-btn oct-dv-btn-danger"
                disabled={busyAction !== null || processingAgentMerge}
                onClick={() => onConfirmActionChange(confirmAction === 'discard' ? null : 'discard')}
              >
                {t('localAgentsWorktreeDiscard')}
              </button>
            </>
          )}
        </div>
      </header>

      <WorktreeAgentMergeNotice worktree={worktree} t={t} className="oct-dv-subbar" />

      {!live && !reviewOnly && !native && worktree.status === 'active' && confirmAction === 'merge' && (
        <div className="oct-dv-subbar">
          <WorktreeMergeNotice preview={preflight ?? null} t={t}/>
          <label className="oct-dv-radio">
            <input
              type="radio"
              name={`dv-merge-${runId}`}
              checked={mergeStrategy === 'merge'}
              onChange={() => onMergeStrategyChange('merge')}
            />
            {t('localAgentsWorktreeMergeStrategyMerge')}
          </label>
          <label className="oct-dv-radio">
            <input
              type="radio"
              name={`dv-merge-${runId}`}
              checked={mergeStrategy === 'squash'}
              onChange={() => onMergeStrategyChange('squash')}
            />
            {t('localAgentsWorktreeMergeStrategySquash')}
          </label>
          <input
            type="text"
            value={commitMessage}
            disabled={busyAction !== null}
            placeholder={t('localAgentsWorktreeCommitPlaceholder')}
            onChange={(e) => onCommitMessageChange(e.currentTarget.value)}
          />
          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-primary"
            disabled={busyAction !== null}
            onClick={() => { void onMerge(); }}
          >
            {t('localAgentsWorktreeConfirmMerge')}
          </button>
          <button type="button" className="oct-dv-btn" disabled={busyAction !== null} onClick={() => onConfirmActionChange(null)}>
            {t('localAgentsWorktreeCancel')}
          </button>
        </div>
      )}

      {!live && worktree.status === 'active' && confirmAction === 'discard' && (
        <div className="oct-dv-subbar" data-tone="error">
          <span style={{ flex: '1 1 auto' }}>
            {t('localAgentsWorktreeDiscard')}: <code>{worktree.branch}</code>
          </span>
          <button
            type="button"
            className="oct-dv-btn oct-dv-btn-danger"
            disabled={busyAction !== null}
            onClick={() => { void onDiscard(); }}
          >
            {t('localAgentsWorktreeConfirmDiscard')}
          </button>
          <button type="button" className="oct-dv-btn" disabled={busyAction !== null} onClick={() => onConfirmActionChange(null)}>
            {t('localAgentsWorktreeCancel')}
          </button>
        </div>
      )}

      {feedback && (
        <div className="oct-dv-subbar" role={feedback.tone === 'error' ? 'alert' : 'status'} data-tone={feedback.tone}>
          <div style={{ flex: '1 1 auto' }}>{feedback.conflicts ? <ConflictFiles conflicts={feedback.conflicts} t={t}/> : feedback.text}</div>
          {feedback.conflict && !reviewOnly && !native && canResume && !live && worktree.status === 'active' && (
            <button
              type="button"
              className="oct-dv-btn oct-dv-btn-primary"
              disabled={busyAction !== null}
              onClick={() => { void onResolveConflict(); }}
            >
              {busyAction === 'resolve' ? t('localAgentsWorktreeResolvingConflict') : t('localAgentsWorktreeResolveConflict')}
            </button>
          )}
        </div>
      )}

      <div className="oct-dv-body">
        {treeOpen && (
          <aside ref={treePaneRef} className="oct-dv-tree-pane" style={{ width: treeWidth }}>
            <div className="oct-dv-tree-head">
              <label className="oct-dv-tree-search">
                <DvIcon name="search" />
                <input
                  type="text"
                  value={fileQuery}
                  placeholder={t('octopusSearchFiles')}
                  aria-label={t('octopusSearchFiles')}
                  onChange={(e) => setFileQuery(e.currentTarget.value)}
                />
                {fileQuery && (
                  <button type="button" aria-label={t('octopusClearSearch')} onClick={() => setFileQuery('')}>×</button>
                )}
              </label>
              <button type="button" className="oct-dv-gen-toggle" aria-pressed={hideViewed} onClick={() => setHideViewed(value => !value)}>
                {isZh ? '隐藏已审阅' : 'Hide viewed'}
              </button>
              {partitioned.generatedCount > 0 && (
                <button
                  type="button"
                  className="oct-dv-gen-toggle"
                  aria-pressed={hideGenerated}
                  onClick={() => onHideGeneratedChange(!hideGenerated)}
                >
                  <span>
                    {hideGenerated
                      ? copy.hideGenOn(partitioned.hiddenGeneratedCount)
                      : copy.hideGenOff(partitioned.generatedCount)}
                  </span>
                </button>
              )}
            </div>
            <div className="oct-dv-tree-scroll" role="tree" aria-label={t('octopusChanges')}>
              {treeNodes.length > 0 ? renderTreeNodes(treeNodes, 0) : (
                <div className="oct-dv-file-notice">
                  {partitioned.visible.length === 0 && partitioned.hiddenGeneratedCount > 0 && !fileQuery
                    ? copy.hideGenOn(partitioned.hiddenGeneratedCount)
                    : t('octopusNoFiles')}
                </div>
              )}
            </div>
            <div
              className="oct-dv-tree-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={copy.resizeTree}
              aria-valuenow={treeWidth}
              aria-valuemin={DIFF_TREE_MIN_WIDTH}
              aria-valuemax={DIFF_TREE_MAX_WIDTH}
              data-dragging={draggingTree}
              onPointerDown={startResizeTree}
              onDoubleClick={() => {
                setTreeWidth(DIFF_TREE_DEFAULT_WIDTH);
                writeStoredNumber(STORAGE_DIFF_TREE_WIDTH, DIFF_TREE_DEFAULT_WIDTH);
              }}
            />
          </aside>
        )}

        <div ref={mainRef} className="oct-dv-main">
          {loadingDiff && !diffData ? (
            <div className="oct-dv-empty-card">{t('localAgentsWorktreeLoadingDiff')}</div>
          ) : !diffData || !diffData.hasChanges ? (
            <div className="oct-dv-empty-card">{t('localAgentsWorktreeNoChanges')}</div>
          ) : partitioned.visible.length === 0 && partitioned.hiddenGeneratedCount > 0 && !fileQuery ? (
            <div className="oct-dv-empty-card">
              <span>{copy.onlyGenTitle(partitioned.hiddenGeneratedCount)}</span>
              <button type="button" className="oct-dv-btn oct-dv-btn-outline" onClick={() => onHideGeneratedChange(false)}>
                {copy.showAllGen(partitioned.hiddenGeneratedCount)}
              </button>
            </div>
          ) : fileModels.length === 0 ? (
            <div className="oct-dv-empty-card">{t('octopusNoFiles')}</div>
          ) : (
            fileModels.map((vm) => {
              const isCollapsed = collapsedFiles[vm.path] === true;
              const state = fileDiffStates?.[vm.path];
              const isViewed = viewedFiles.has(vm.path);
              const noteCount = notesByFileCount.get(vm.path) ?? 0;
              const pips = diffstatSegments(vm.meta.additions, vm.meta.deletions);
              const baseHunkOffset = hunkOffsets.offsets.get(vm.path) ?? 0;
              return (
                <article
                  key={vm.path}
                  ref={(node) => {
                    if (node) fileRefs.current.set(vm.path, node);
                    else fileRefs.current.delete(vm.path);
                  }}
                  className="oct-dv-file"
                  data-path={vm.path}
                  data-collapsed={isCollapsed}
                  data-active={activeFile === vm.path}
                >
                  <header className="oct-dv-file-head">
                    <button
                      type="button"
                      className="oct-dv-file-toggle"
                      aria-expanded={!isCollapsed}
                      aria-label={vm.path}
                      onClick={() => setCollapsedFiles((prev) => ({ ...prev, [vm.path]: !isCollapsed }))}
                    >
                      <span className="oct-dv-tree-chev" data-open={!isCollapsed}><DvIcon name="chevron" /></span>
                    </button>
                    <span className="oct-dv-status-badge" data-status={vm.meta.status}>{statusInitial(vm.meta.status)}</span>
                    <div className="oct-dv-file-path" title={vm.path}>
                      {vm.directory && <span className="oct-dv-file-dir">{vm.directory}/</span>}
                      <span className="oct-dv-file-base">{vm.filename}</span>
                      {vm.renamedFrom && <span className="oct-dv-file-rename">← {vm.renamedFrom}</span>}
                    </div>
                    <button
                      type="button"
                      className="oct-dv-file-toggle"
                      title={copiedPath === vm.path ? copy.copied : copy.copyPath}
                      aria-label={copy.copyPath}
                      onClick={() => handleCopyPath(vm.path)}
                    >
                      <DvIcon name={copiedPath === vm.path ? 'check' : 'copy'} />
                    </button>
                    <div className="oct-dv-file-right">
                      {noteCount > 0 && <span className="oct-dv-tree-note-badge">{noteCount}</span>}
                      <span className="oct-dv-summary" style={{ fontSize: 11.5 }}>
                        {vm.meta.additions > 0 && <span className="oct-dv-add">+{vm.meta.additions}</span>}
                        {vm.meta.deletions > 0 && <span className="oct-dv-del">-{vm.meta.deletions}</span>}
                        <span className="oct-dv-stat-bar" aria-hidden="true">
                          {pips.map((kind, i) => <span key={i} className="oct-dv-stat-pip" data-kind={kind} />)}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="oct-dv-viewed-btn"
                        aria-pressed={isViewed}
                        onClick={() => {
                          onToggleViewed(vm.path);
                          if (!isViewed) {
                            setCollapsedFiles((prev) => ({ ...prev, [vm.path]: true }));
                          } else {
                            setCollapsedFiles((prev) => ({ ...prev, [vm.path]: false }));
                          }
                        }}
                      >
                        <DvIcon name="check" />
                        <span>{copy.viewed}</span>
                      </button>
                    </div>
                  </header>

                  {!isCollapsed && (
                    <div className="oct-dv-file-body">
                      {onDemand && <FileDiffLoadNotice file={vm.meta} state={state} isZh={isZh} onRequest={force => requestFile(vm.path, force)} />}
                      {onDemand && (state?.status !== 'loaded' || vm.isBinary || state.binary) ? null : vm.isBinary ? (
                        <div className="oct-dv-file-notice">{vm.binaryText ?? copy.binaryFallback}</div>
                      ) : !vm.hasHunks && (state?.tooLarge || state?.truncated) ? null : !vm.hasHunks ? (
                        <div className="oct-dv-file-notice">{copy.emptyHunk(diffData.truncated)}</div>
                      ) : diffMode === 'split' ? (
                        vm.splitRows.map((row) => {
                          if (row.kind === 'hunk') {
                            const globalIdx = baseHunkOffset + row.hunkIndex;
                            return (
                              <div
                                key={row.id}
                                className="oct-dv-hunk"
                                data-hunk-global={globalIdx}
                                data-active-hunk={activeHunkGlobal === globalIdx ? 'true' : undefined}
                              >
                                <span className="oct-dv-hunk-range">{row.rangeText}</span>
                                {row.contextText && <span className="oct-dv-hunk-ctx">{row.contextText}</span>}
                              </div>
                            );
                          }
                          if (row.kind === 'notice') {
                            return <div key={row.id} className="oct-dv-eof-notice">{row.text}</div>;
                          }
                          const leftLine = row.left;
                          const rightLine = row.right;
                          const threadTargets: DiffRenderLine[] = [];
                          if (leftLine) threadTargets.push(leftLine);
                          if (rightLine && rightLine !== leftLine) threadTargets.push(rightLine);
                          return (
                            <React.Fragment key={row.id}>
                              <div className="oct-dv-split-row">
                                {leftLine ? (
                                  <div
                                    className="oct-dv-cell oct-dv-cell-left"
                                    data-kind={leftLine.kind}
                                    data-ws={leftLine.whitespaceOnly ? 'true' : undefined}
                                  >
                                    <button
                                      type="button"
                                      className="oct-dv-gutter-btn"
                                      disabled={reviewOnly}
                                      title={reviewOnly ? undefined : t('localAgentsDiffAddNote')}
                                      aria-label={reviewOnly ? String(leftLine.oldLine ?? '') : `${t('localAgentsDiffAddNote')} (${leftLine.oldLine ?? ''})`}
                                      onClick={() => openNoteEditor(leftLine.raw)}
                                    >
                                      {!reviewOnly && <span className="oct-dv-plus" aria-hidden="true">+</span>}
                                      <span className="oct-dv-ln">{leftLine.oldLine ?? ''}</span>
                                    </button>
                                    <span className="oct-dv-sigil" aria-hidden="true">
                                      {leftLine.kind === 'del' && !leftLine.whitespaceOnly ? '−' : ' '}
                                    </span>
                                    <span className="oct-dv-code">
                                      <HighlightedLine
                                        content={leftLine.content}
                                        language={vm.language}
                                        lineKind={leftLine.kind}
                                        inlineSpans={leftLine.inlineSpans}
                                        whitespaceOnly={leftLine.whitespaceOnly}
                                      />
                                    </span>
                                  </div>
                                ) : (
                                  <div className="oct-dv-cell oct-dv-cell-left oct-dv-cell-empty" aria-hidden="true" />
                                )}

                                {rightLine ? (
                                  <div
                                    className="oct-dv-cell oct-dv-cell-right"
                                    data-kind={rightLine.kind}
                                    data-ws={rightLine.whitespaceOnly ? 'true' : undefined}
                                  >
                                    <button
                                      type="button"
                                      className="oct-dv-gutter-btn"
                                      disabled={reviewOnly}
                                      title={reviewOnly ? undefined : t('localAgentsDiffAddNote')}
                                      aria-label={reviewOnly ? String(rightLine.newLine ?? '') : `${t('localAgentsDiffAddNote')} (${rightLine.newLine ?? ''})`}
                                      onClick={() => openNoteEditor(rightLine.raw)}
                                    >
                                      {!reviewOnly && <span className="oct-dv-plus" aria-hidden="true">+</span>}
                                      <span className="oct-dv-ln">{rightLine.newLine ?? ''}</span>
                                    </button>
                                    <span className="oct-dv-sigil" aria-hidden="true">
                                      {rightLine.kind === 'add' && !rightLine.whitespaceOnly ? '+' : ' '}
                                    </span>
                                    <span className="oct-dv-code">
                                      <HighlightedLine
                                        content={rightLine.content}
                                        language={vm.language}
                                        lineKind={rightLine.kind}
                                        inlineSpans={rightLine.inlineSpans}
                                        whitespaceOnly={rightLine.whitespaceOnly}
                                      />
                                    </span>
                                  </div>
                                ) : (
                                  <div className="oct-dv-cell oct-dv-cell-right oct-dv-cell-empty" aria-hidden="true" />
                                )}
                              </div>
                              {renderThreadSlot(threadTargets)}
                            </React.Fragment>
                          );
                        })
                      ) : (
                        vm.unifiedRows.map((row) => {
                          if (row.kind === 'hunk') {
                            const globalIdx = baseHunkOffset + row.hunkIndex;
                            return (
                              <div
                                key={row.id}
                                className="oct-dv-hunk"
                                data-hunk-global={globalIdx}
                                data-active-hunk={activeHunkGlobal === globalIdx ? 'true' : undefined}
                              >
                                <span className="oct-dv-hunk-range">{row.rangeText}</span>
                                {row.contextText && <span className="oct-dv-hunk-ctx">{row.contextText}</span>}
                              </div>
                            );
                          }
                          if (row.kind === 'notice') {
                            return <div key={row.id} className="oct-dv-eof-notice">{row.text}</div>;
                          }
                          const { line } = row;
                          return (
                            <React.Fragment key={row.id}>
                              <div
                                className="oct-dv-u-row"
                                data-kind={line.kind}
                                data-ws={line.whitespaceOnly ? 'true' : undefined}
                              >
                                <button
                                  type="button"
                                  className="oct-dv-gutter-btn"
                                  disabled={reviewOnly}
                                  title={reviewOnly ? undefined : t('localAgentsDiffAddNote')}
                                  aria-label={reviewOnly ? String(line.anchorLine ?? '') : `${t('localAgentsDiffAddNote')} (${line.anchorLine ?? ''})`}
                                  onClick={() => openNoteEditor(line.raw)}
                                >
                                  {!reviewOnly && <span className="oct-dv-plus" aria-hidden="true">+</span>}
                                  <span className="oct-dv-ln">{line.oldLine ?? ''}</span>
                                  <span className="oct-dv-ln">{line.newLine ?? ''}</span>
                                </button>
                                <span className="oct-dv-sigil" aria-hidden="true">
                                  {line.kind === 'add' && !line.whitespaceOnly
                                    ? '+'
                                    : line.kind === 'del' && !line.whitespaceOnly
                                      ? '−'
                                      : ' '}
                                </span>
                                <span className="oct-dv-code">
                                  <HighlightedLine
                                    content={line.content}
                                    language={vm.language}
                                    lineKind={line.kind}
                                    inlineSpans={line.inlineSpans}
                                    whitespaceOnly={line.whitespaceOnly}
                                  />
                                </span>
                              </div>
                              {renderThreadSlot([line])}
                            </React.Fragment>
                          );
                        })
                      )}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
