import { WorktreeHistory, worktreeHistoryStyles } from './WorktreeMergeNotice.tsx';
import { ManualMergeButton } from './ManualMerge.tsx';
import { pendingPublication } from '../core/local-agent-runs.ts';
import { isOpenCodeEditWorktree, sameReviewTree } from './worktree-state.ts';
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
  LocalAgentRunSnapshot,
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

import { diffReviewerStyles, ensureDiffReviewerStyles } from "./features/review/diff-reviewer-styles.ts";
import { DiffNoteEditor, DvIcon, FileDiffLoadNotice, HighlightedLine, statusInitial, type WorktreeFileDiffState } from "./features/review/DiffPrimitives.tsx";
export { diffReviewerStyles, FileDiffLoadNotice, statusInitial, type WorktreeFileDiffState };

export interface WorktreeDiffReviewerProps {
  runId: string;
  run?: LocalAgentRunSnapshot;
  onMerged: () => void;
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
  confirmAction: 'discard' | null;
  onConfirmActionChange: (action: 'discard' | null) => void;
  busyAction: 'merge' | 'discard' | 'notes' | null;
  feedback: { tone: 'info' | 'success' | 'warning' | 'error'; text: string } | null;
  onDiscard: () => Promise<void>;
}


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
    onConfirmActionChange,
    busyAction,
    feedback,
    onDiscard,
  } = props;
  const reviewOnly = isOpenCodeEditWorktree(worktree);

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
              <ManualMergeButton run={props.run?.runId === runId && sameReviewTree(props.run.worktree, worktree) &&
                  (!diffData || (diffData.runId === runId && sameReviewTree(diffData.worktree, worktree))) ? props.run : undefined}
                t={t} className="oct-dv-btn oct-dv-btn-primary" onChange={props.onMerged}
                disabled={busyAction !== null || confirmAction !== null || diffData?.hasChanges === false}/>
              <button
                type="button"
                className="oct-dv-btn oct-dv-btn-danger"
                disabled={busyAction !== null || pendingPublication(worktree)}
                onClick={() => onConfirmActionChange(confirmAction === 'discard' ? null : 'discard')}
              >
                {t('localAgentsWorktreeDiscard')}
              </button>
            </>
          )}
        </div>
      </header>

      <WorktreeHistory worktree={worktree} t={t} className="oct-dv-subbar" />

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
          <div style={{ flex: '1 1 auto' }}>{feedback.text}</div>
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
