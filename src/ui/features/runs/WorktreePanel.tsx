import * as React from "react";
import { formatDiffAnnotationsPrompt, parseUnifiedDiff, type DiffAnnotation, type ParsedDiffFile, type ParsedDiffLine } from "../../../core/diff-annotations.ts";
import { buildDiffFileTree, buildDiffFileViewModel, diffstatSegments, partitionDiffFiles, type DiffTreeNode } from "../../../core/diff-view-model.ts";
import { pendingPublication, type LocalAgentDiffResponse, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from "../../../core/local-agent-runs.ts";
import { discardLocalAgentWorktree, fetchLocalAgentDiff, fetchLocalAgentFileDiff, openLocalAgentRunInSidebar } from "../../local-agent-runs-client.ts";
import { openWorkbench } from "../../octopus-navigation.ts";
import { readStoredBoolean, readStoredDiffMode, STORAGE_DIFF_HIDE_GENERATED, STORAGE_DIFF_WRAP, writeStoredBoolean, writeStoredDiffMode } from "../../workbench-layout.ts";
import { ManualMergeButton } from "../../ManualMerge.tsx";
import { pendingFor, pendingMerges, subscribePending } from "../../pending-merge.ts";
import type { Translate } from "../../settings-copy.ts";
import { FileDiffLoadNotice, statusInitial, WorktreeDiffReviewer, type WorktreeFileDiffState } from "../../WorktreeDiffReviewer.tsx";
import { WorktreeHistory } from "../../WorktreeMergeNotice.tsx";
import { getActiveWorktreeAction, isOpenCodeEditWorktree, manualMergeBlockCopy, manualMergeBlockReason, releaseWorktreeAction, sameReviewTree, subscribeWorktreeAction, tryAcquireWorktreeAction } from "../../worktree-state.ts";
import { ChevronSvg, ExpandDiffIcon } from "./TranscriptRows.tsx";

export interface SharedWorktreeReview {
  run: LocalAgentRunSnapshot | undefined;
  merged: () => void;
  diffData: LocalAgentDiffResponse | null;
  parsedFiles: ParsedDiffFile[];
  fileDiffStates: Record<string, WorktreeFileDiffState>;
  loadFileDiff: (path: string, options?: { force?: boolean }) => Promise<void>;
  loadingDiff: boolean;
  loadDiff: () => Promise<void>;
  confirmAction: 'discard' | null;
  setConfirmAction: (action: 'discard' | null) => void;
  busyAction: 'merge' | 'discard' | 'notes' | null;
  feedback: { tone: 'info' | 'success' | 'warning' | 'error'; text: string } | null;
  annotations: DiffAnnotation[];
  saveAnnotation: (line: ParsedDiffLine, note: string, existingId: string | null) => void;
  deleteAnnotation: (id: string) => void;
  clearAnnotations: () => void;
  handleSendAnnotations: () => Promise<void>;
  handleDiscard: () => Promise<void>;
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

export function useWorktreeReview({
  runId,
  run,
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
  run: LocalAgentRunSnapshot | undefined;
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
  const [confirmAction, setConfirmAction] = React.useState<'discard' | null>(null);
  const [localBusyAction, setLocalBusyAction] = React.useState<'merge' | 'discard' | 'notes' | null>(null);
  const sharedBusy = React.useSyncExternalStore(
    subscribeWorktreeAction,
    () => getActiveWorktreeAction(runId),
    () => getActiveWorktreeAction(runId),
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
  }, [runId, run?.turns, worktree?.path, worktree?.directoryIdentity, worktree?.branch, worktree?.baseCommit, worktree?.baselineCommit, wtStatus]);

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

  const handleDiscard = React.useCallback(async () => {
    if (!worktree || live || worktree.status !== 'active' || pendingPublication(worktree)) return;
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
  }, [live, onCloseViews, onMutated, runId, t, worktree]);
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
    run: run?.runId === runId && (!diffData || (diffData.runId === runId && sameReviewTree(worktree, diffData.worktree))) ? run : undefined,
    merged: () => { onCloseViews(); onMutated(); },
    diffData,
    parsedFiles,
    fileDiffStates,
    loadFileDiff,
    loadingDiff,
    loadDiff,
    confirmAction,
    setConfirmAction,
    busyAction,
    feedback,
    annotations,
    saveAnnotation,
    deleteAnnotation,
    clearAnnotations,
    handleSendAnnotations,
    handleDiscard,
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

export function worktreeStatusLabel(worktree: LocalAgentWorktreeInfo, t: Translate): string {
  if (isOpenCodeEditWorktree(worktree)) {
    return worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : t('wtReviewOnlyLabel');
  }
  if (worktree.agentMerge?.revertedBy) return t('mmReverted');
  const outcome = worktree.agentMerge?.outcome;
  if (outcome === 'ai_covered') return t('mmCovered');
  if (worktree.acknowledgedWithoutProof || outcome === 'acknowledged') return t('mmAcknowledged');
  return worktree.status === 'merged'
    ? t('localAgentsWorktreeMerged')
    : worktree.status === 'discarded'
      ? t('localAgentsWorktreeDiscarded')
      : worktree.status === 'handed_off'
        ? t('localAgentsWorktreeHandedOff')
        : t('localAgentsWorktreeActive');
}

export function worktreeSetupChips(worktree: LocalAgentWorktreeInfo, t: Translate): string[] {
  const setupChips: string[] = [];
  if (worktree.omittedDirtyFiles) setupChips.push(t('localAgentsWorktreeOmitted', { count: worktree.omittedDirtyFiles }));
  if (worktree.syncedDirtyFiles) setupChips.push(t('localAgentsWorktreeSynced', { count: worktree.syncedDirtyFiles }));
  if (worktree.setup?.linked.length) setupChips.push(`linked: ${worktree.setup.linked.join(', ')}`);
  if (worktree.setup?.copied.length) setupChips.push(`copied: ${worktree.setup.copied.join(', ')}`);
  if (worktree.setup?.setupRan) setupChips.push('setup');
  return setupChips;
}

export function WorktreeMergeBlockedPill({ run, t }: { run: LocalAgentRunSnapshot | undefined; t: Translate }) {
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  if (!run || isOpenCodeEditWorktree(run.worktree) || pendingFor(run)) return null;
  const reason = manualMergeBlockReason(run);
  if (!reason) return null;
  const info = manualMergeBlockCopy(reason, run, t);
  return (
    <span className="dtr-sv-pill" data-merge-blocked={reason} data-tone={info.tone} title={info.title}>
      {info.label}
    </span>
  );
}

/** Compact overview drawer rendered inside the workbench right sidebar; clicking expand or any file launches Full-Page Diff. */
export function WorktreeInspectorOverview({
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
        <WorktreeHistory run={review.run} worktree={worktree} t={t} />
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
            <ManualMergeButton run={review.run} t={t} className="dtr-sv-btn dtr-sv-btn-primary" onChange={review.merged}
              disabled={review.busyAction !== null || review.diffData?.hasChanges === false}/>
            <WorktreeMergeBlockedPill run={review.run} t={t} />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-danger"
              disabled={review.busyAction !== null || pendingPublication(worktree)}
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
          <div className="dtr-sv-wt-msg" role={review.feedback.tone === 'error' ? 'alert' : 'status'} data-tone={review.feedback.tone}>{review.feedback.text}</div>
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
export function WorktreePanel({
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
            ) : !live ? (
              <>
                <ManualMergeButton run={review.run} t={t} className="dtr-sv-btn dtr-sv-btn-primary" onChange={review.merged}
                  disabled={review.busyAction !== null || diffData?.hasChanges === false}/>
                <WorktreeMergeBlockedPill run={review.run} t={t} />
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-danger"
                  disabled={review.busyAction !== null || pendingPublication(worktree)}
                  onClick={() => review.setConfirmAction('discard')}
                >
                  {t('localAgentsWorktreeDiscard')}
                </button>
              </>
            ) : null}
          </div>
        )}
      </div>

      <WorktreeHistory run={review.run} worktree={worktree} t={t} />

      {review.feedback && (
        <div className="dtr-sv-wt-row">
          <div className="dtr-sv-wt-msg" role={review.feedback.tone === 'error' ? 'alert' : 'status'} data-tone={review.feedback.tone} style={{ flex: '1 1 auto' }}>
            {review.feedback.text}
          </div>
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
