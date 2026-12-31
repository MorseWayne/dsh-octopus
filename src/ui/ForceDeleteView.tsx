import * as React from 'react';
import type { SessionSummary } from '../core/agent-sessions.ts';
import type { SessionRow } from './agent-sessions-model.ts';
import type { Translate } from './settings-copy.ts';
import { WorkbenchIcon } from './WorkbenchControls.tsx';
import { sessionRequest } from './local-agent-runs-client.ts';
import {
  chunkForceTargets,
  entryHasUncertainFacts,
  forceReasonLabel,
  forceReceiptSummary,
  normalizeForcePreview,
  rowSnapshotKey,
  type ForceDeleteConfirmTarget,
  type ForceDeleteItem,
  type ForceDeleteMode,
  type ForceDeleteTarget,
  type ForceExecutionEntry,
} from './agent-sessions-force-contract.ts';

type PreviewState = {
  mode: ForceDeleteMode;
  eligible: ForceDeleteItem[];
  skipped: ForceDeleteItem[];
  baseline: Map<string, string>;
};

type ResultState = {
  mode: ForceDeleteMode;
  entries: ForceExecutionEntry[];
  preflightSkipped: ForceDeleteItem[];
  unselected: ForceDeleteItem[];
  error?: string;
};

type Props = {
  items: readonly SessionRow[];
  liveRows: readonly SessionSummary[];
  t: Translate;
  onBack: () => void;
  onClose: () => void;
  onSessions: (sessions: SessionSummary[]) => void;
  onDone: (sessions: SessionSummary[], deletedIds: ReadonlySet<string>, summaryText: string) => void;
  onRefreshOnly: () => void;
  onBusyChange: (submitting: boolean) => void;
  onStageChange: (stage: 'preview' | 'result') => void;
  onOpenWorktrees: (runId: string) => void;
};

function factBadge(
  t: Translate,
  value: boolean | undefined,
  deletedKey: 'sessionForceFactRecordDeleted' | 'sessionForceFactWorktreeDeleted' | 'sessionForceFactBranchDeleted',
  notDeletedKey: 'sessionForceFactRecordKept' | 'sessionForceFactWorktreeKept' | 'sessionForceFactBranchKept',
  unknownKey: 'sessionForceFactRecordUnknown' | 'sessionForceFactWorktreeUnknown' | 'sessionForceFactBranchUnknown',
  neutralWhenFalse: boolean,
) {
  if (value === true) return { state: 'deleted' as const, label: t(deletedKey) };
  if (value === false) return { state: neutralWhenFalse ? ('kept' as const) : ('failed' as const), label: t(notDeletedKey) };
  return { state: 'unknown' as const, label: t(unknownKey) };
}

export function ForceDeleteView({
  items, liveRows, t, onBack, onClose, onSessions, onDone, onRefreshOnly, onBusyChange, onStageChange, onOpenWorktrees,
}: Props) {
  // Immutable original selection: never substitute a newer turn during preview,
  // mode switching, or retry.
  const fixedTargets = React.useMemo<ForceDeleteTarget[]>(
    () => items.map(item => ({ runId: item.runId, turn: item.turns })),
    [items],
  );
  const itemTitleMap = React.useMemo(() => new Map(items.map(item => [item.runId, item.title])), [items]);
  const liveRowMap = React.useMemo(() => new Map(liveRows.map(row => [row.runId, row])), [liveRows]);
  const itemRowMap = React.useMemo(() => {
    const map = new Map<string, SessionSummary>(items.map(item => [item.runId, item]));
    for (const row of liveRows) {
      if (map.has(row.runId)) map.set(row.runId, row);
    }
    return map;
  }, [items, liveRows]);

  const [mode, setMode] = React.useState<ForceDeleteMode>('keep');
  const [preview, setPreview] = React.useState<PreviewState | undefined>(undefined);
  // Track user-unchecked runIds instead of resetting checked set on every preview,
  // so mode switches and retries never re-check items the user explicitly unchecked.
  const [excludedIds, setExcludedIds] = React.useState<Set<string>>(() => new Set());
  const [previewing, setPreviewing] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const [result, setResult] = React.useState<ResultState | undefined>(undefined);

  const previewSeqRef = React.useRef(0);
  const previewAbortRef = React.useRef<AbortController | null>(null);
  const submittingRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const liveRowsRef = React.useRef(liveRows);
  liveRowsRef.current = liveRows;

  const runPreview = React.useCallback(async (nextMode: ForceDeleteMode) => {
    if (submittingRef.current) return;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const seq = ++previewSeqRef.current;

    setMode(nextMode);
    setPreview(undefined);
    setError('');
    setPreviewing(true);

    try {
      const chunks = chunkForceTargets('previewForceDelete', nextMode, fixedTargets);
      const collected: ForceDeleteItem[] = [];
      let latestSessions: SessionSummary[] | undefined;
      for (const chunk of chunks) {
        const response = await sessionRequest({
          action: 'previewForceDelete',
          mode: nextMode,
          targets: chunk,
        }, controller.signal);
        if (controller.signal.aborted || !mountedRef.current || previewSeqRef.current !== seq) return;
        latestSessions = response.sessions;
        onSessions(response.sessions);
        if (Array.isArray(response.forceItems)) collected.push(...response.forceItems);
      }
      if (controller.signal.aborted || !mountedRef.current || previewSeqRef.current !== seq) return;
      const { eligible, skipped } = normalizeForcePreview(nextMode, fixedTargets, collected);
      const latestMap = new Map((latestSessions ?? liveRowsRef.current).map(r => [r.runId, r]));
      const baseline = new Map(fixedTargets.map(req => [req.runId, rowSnapshotKey(latestMap.get(req.runId))]));
      setPreview({ mode: nextMode, eligible, skipped, baseline });
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || previewSeqRef.current !== seq) return;
      const code = err instanceof Error ? err.message : '';
      setPreview(undefined);
      setError(forceReasonLabel(t, code || 'unavailable'));
    } finally {
      if (mountedRef.current && previewSeqRef.current === seq) {
        if (previewAbortRef.current === controller) previewAbortRef.current = null;
        setPreviewing(false);
      }
    }
  }, [fixedTargets, onSessions, t]);

  const runPreviewRef = React.useRef(runPreview);
  runPreviewRef.current = runPreview;
  const onBusyChangeRef = React.useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  React.useEffect(() => {
    mountedRef.current = true;
    void runPreviewRef.current('keep');
    return () => {
      mountedRef.current = false;
      previewAbortRef.current?.abort();
      onBusyChangeRef.current(false);
    };
  }, [fixedTargets]);

  const rowsChanged = React.useMemo(() => {
    if (!preview) return false;
    for (const [runId, snapshot] of preview.baseline.entries()) {
      if (rowSnapshotKey(liveRowMap.get(runId)) !== snapshot) return true;
    }
    return false;
  }, [preview, liveRowMap]);

  const activePreview = preview && preview.mode === mode ? preview : undefined;
  const selectedEligible = activePreview
    ? activePreview.eligible.filter(item => !excludedIds.has(item.runId))
    : [];
  const canConfirm = Boolean(activePreview) && !previewing && !submitting && !rowsChanged && selectedEligible.length > 0;

  const switchMode = (nextMode: ForceDeleteMode) => {
    if (submittingRef.current || submitting || nextMode === mode) return;
    void runPreview(nextMode);
  };

  const toggleItem = (runId: string, checked: boolean) => {
    if (submittingRef.current || submitting || rowsChanged) return;
    setExcludedIds(prev => {
      const next = new Set(prev);
      if (checked) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  const handleConfirm = async () => {
    if (submittingRef.current || previewing || !activePreview || rowsChanged) return;
    const chosen = activePreview.eligible.filter(item => !excludedIds.has(item.runId) && Boolean(item.token) && !item.reason);
    if (!chosen.length) return;
    const unselected = activePreview.eligible.filter(item => excludedIds.has(item.runId));
    const preflightSkipped = activePreview.skipped;
    const confirmMode = activePreview.mode;

    submittingRef.current = true;
    setSubmitting(true);
    onBusyChange(true);
    setError('');

    const chosenById = new Map(chosen.map(item => [item.runId, item]));
    const payloadTargets: ForceDeleteConfirmTarget[] = chosen.map(item => ({
      runId: item.runId,
      turn: item.turn,
      token: item.token!,
    }));
    const chunks = chunkForceTargets('confirmForceDelete', confirmMode, payloadTargets);
    const entries: ForceExecutionEntry[] = [];
    let latestSessions: SessionSummary[] | undefined;
    let requestError = '';

    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        try {
          const response = await sessionRequest({
            action: 'confirmForceDelete',
            mode: confirmMode,
            targets: chunk,
          });
          latestSessions = response.sessions;
          onSessions(response.sessions);
          const returned = new Map(
            (Array.isArray(response.forceItems) ? response.forceItems : []).map(item => [item.runId, item]),
          );
          for (const req of chunk) {
            const match = returned.get(req.runId);
            if (match && match.runId === req.runId && match.turn === req.turn) {
              entries.push({ kind: 'executed', item: match });
            } else {
              const { token: _token, ...orig } = chosenById.get(req.runId)!;
              entries.push({ kind: 'unknown', item: orig });
            }
          }
        } catch (err) {
          const code = err instanceof Error ? err.message : '';
          requestError = forceReasonLabel(t, code || 'unavailable');
          // Items in this failed in-flight chunk have UNKNOWN outcome (never claim kept).
          for (const req of chunk) {
            const { token: _token, ...orig } = chosenById.get(req.runId)!;
            entries.push({ kind: 'unknown', item: orig, error: requestError });
          }
          // Subsequent chunks were never sent.
          for (let j = i + 1; j < chunks.length; j++) {
            for (const req of chunks[j]!) {
              const { token: _token, ...orig } = chosenById.get(req.runId)!;
              entries.push({ kind: 'unsent', item: orig });
            }
          }
          break;
        }
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
        onBusyChange(false);
      }
    }

    if (!mountedRef.current) return;

    const deletedIds = new Set(
      entries
        .filter((entry): entry is Extract<ForceExecutionEntry, { kind: 'executed' }> => entry.kind === 'executed' && entry.item.recordDeleted === true)
        .map(entry => entry.item.runId),
    );
    const summaryText = forceReceiptSummary(t, confirmMode, entries, preflightSkipped);
    const notice = requestError ? `${summaryText} · ${requestError}` : summaryText;
    if (latestSessions) {
      onDone(latestSessions, deletedIds, notice);
    } else {
      onDone([...liveRowsRef.current], deletedIds, notice);
      onRefreshOnly();
    }
    setResult({
      mode: confirmMode,
      entries,
      preflightSkipped,
      unselected,
      ...(requestError ? { error: requestError } : {}),
    });
    onStageChange('result');
  };

  if (result) {
    const anyUncertain = result.entries.some(entry => entryHasUncertainFacts(result.mode, entry));
    return <>
      <div className="oct-sm-estimate" role="status" aria-live="polite">
        <strong>{forceReceiptSummary(t, result.mode, result.entries, result.preflightSkipped)}</strong>
      </div>
      {result.error && <div className="oct-force-stale" role="alert"><span>{result.error}</span></div>}
      {anyUncertain && <div className="oct-force-warning" role="alert">
        <WorkbenchIcon name="warning"/>
        <span>{t('sessionForceUncertainHint')}</span>
      </div>}
      <div className="oct-cleanup-preview oct-force-results">
        {result.entries.map(entry => {
          const item = entry.item;
          const metaRow = itemRowMap.get(item.runId);
          const itemTitle = itemTitleMap.get(item.runId) ?? metaRow?.title ?? item.runId;
          const branch = item.branch ?? metaRow?.branch;

          if (entry.kind === 'unknown') {
            return <div key={'unk-' + item.runId} className="oct-force-result-row" data-outcome="unknown">
              <div>
                <strong>{itemTitle}</strong>
                {branch && <code>{branch}</code>}
                <div className="oct-force-facts">
                  <span data-state="unknown">{t('sessionForceFactRecordUnknown')}</span>
                  {result.mode === 'discard' && <span data-state="unknown">{t('sessionForceFactWorktreeUnknown')}</span>}
                  {result.mode === 'discard' && <span data-state="unknown">{t('sessionForceFactBranchUnknown')}</span>}
                </div>
              </div>
              <span className="oct-force-reason">{entry.error ? `${entry.error} · ${t('sessionForceUnknownRequest')}` : t('sessionForceUnknownRequest')}</span>
            </div>;
          }

          if (entry.kind === 'unsent') {
            return <div key={'unsent-' + item.runId} className="oct-force-result-row" data-outcome="unsent">
              <div>
                <strong>{itemTitle}</strong>
                {branch && <code>{branch}</code>}
                <div className="oct-force-facts">
                  <span data-state="unsent">{t('sessionForceUnsent')}</span>
                </div>
              </div>
            </div>;
          }

          const showTreeFacts = result.mode === 'discard' || item.reason === 'partial' ||
            item.worktreeDeleted !== undefined || item.branchDeleted !== undefined;
          const recordFact = factBadge(t, item.recordDeleted, 'sessionForceFactRecordDeleted', 'sessionForceFactRecordKept', 'sessionForceFactRecordUnknown', false);
          const worktreeFact = factBadge(t, item.worktreeDeleted, 'sessionForceFactWorktreeDeleted', 'sessionForceFactWorktreeKept', 'sessionForceFactWorktreeUnknown', result.mode === 'keep');
          const branchFact = factBadge(t, item.branchDeleted, 'sessionForceFactBranchDeleted', 'sessionForceFactBranchKept', 'sessionForceFactBranchUnknown', result.mode === 'keep');
          const rowUncertain = entryHasUncertainFacts(result.mode, entry);

          return <div key={item.runId} className="oct-force-result-row" data-deleted={item.recordDeleted === true}>
            <div>
              <strong>{itemTitle}</strong>
              {branch && <code>{branch}</code>}
              <div className="oct-force-facts">
                <span data-state={recordFact.state}>{recordFact.label}</span>
                {showTreeFacts && <span data-state={worktreeFact.state}>{worktreeFact.label}</span>}
                {showTreeFacts && <span data-state={branchFact.state}>{branchFact.label}</span>}
              </div>
            </div>
            {(item.reason || rowUncertain) && <span className="oct-force-reason">
              {item.reason ? forceReasonLabel(t, item.reason, metaRow) : t('sessionForceUncertainHint')}
            </span>}
          </div>;
        })}
        {result.preflightSkipped.map(item => {
          const metaRow = itemRowMap.get(item.runId);
          const itemTitle = itemTitleMap.get(item.runId) ?? metaRow?.title ?? item.runId;
          return <div key={'skip-' + item.runId} className="oct-force-result-row" data-skipped="true">
            <div>
              <strong>{itemTitle}</strong>
              {(item.branch ?? metaRow?.branch) && <code>{item.branch ?? metaRow?.branch}</code>}
              <div className="oct-force-facts"><span>{t('sessionForcePreflightSkipped')}</span></div>
            </div>
            <span>{forceReasonLabel(t, item.reason, metaRow)}</span>
          </div>;
        })}
        {result.unselected.map(item => {
          const metaRow = itemRowMap.get(item.runId);
          const itemTitle = itemTitleMap.get(item.runId) ?? metaRow?.title ?? item.runId;
          return <div key={'kept-' + item.runId} className="oct-force-result-row" data-skipped="true">
            <div>
              <strong>{itemTitle}</strong>
              {(item.branch ?? metaRow?.branch) && <code>{item.branch ?? metaRow?.branch}</code>}
              <div className="oct-force-facts"><span>{t('sessionForceUnselectedKept')}</span></div>
            </div>
          </div>;
        })}
      </div>
      <div className="oct-modal-actions">
        <button type="button" onClick={onClose}>{t('octopusClose')}</button>
      </div>
    </>;
  }

  return <>
    <fieldset className="oct-force-modes" role="radiogroup" aria-label={t('sessionForceModeLabel')} disabled={submitting}>
      <label className="oct-force-option" data-selected={mode === 'keep'} data-tone="keep">
        <input type="radio" name="oct-force-mode" aria-label={t('sessionForceKeepTitle')}
          checked={mode === 'keep'} disabled={submitting}
          onChange={() => switchMode('keep')}/>
        <span>
          <strong>{t('sessionForceKeepTitle')}</strong>
          <small>{t('sessionForceKeepHint')}</small>
        </span>
      </label>
      <label className="oct-force-option" data-selected={mode === 'discard'} data-tone="discard">
        <input type="radio" name="oct-force-mode" aria-label={t('sessionForceDiscardTitle')}
          checked={mode === 'discard'} disabled={submitting}
          onChange={() => switchMode('discard')}/>
        <span>
          <strong>{t('sessionForceDiscardTitle')}</strong>
          <small>{t('sessionForceDiscardHint')}</small>
        </span>
      </label>
    </fieldset>
    {mode === 'discard' && <div className="oct-force-warning" role="alert">
      <WorkbenchIcon name="warning"/>
      <span>{t('sessionForceDiscardWarning')}</span>
    </div>}
    {rowsChanged && <div className="oct-force-stale" role="alert">
      <span>{t('sessionForceStaleBanner')}</span>
    </div>}
    {error && <div className="oct-force-stale" role="alert">
      <span>{error}</span>
      <button type="button" disabled={previewing || submitting} onClick={() => void runPreview(mode)}>{t('sessionForceRecheck')}</button>
    </div>}
    {previewing && <p className="oct-force-loading" role="status">{t('sessionForceChecking')}</p>}
    {activePreview && <>
      <div className="oct-sm-estimate" aria-live="polite">
        <strong>{activePreview.eligible.length > 0
          ? t('sessionForceReadyCount', { selected: selectedEligible.length, total: activePreview.eligible.length })
          : t('sessionForceNoneEligible')}</strong>
        {activePreview.skipped.length > 0 && <span>{t('sessionForceSkippedHeading', { count: activePreview.skipped.length })}</span>}
      </div>
      {activePreview.eligible.length > 0 && <div className="oct-cleanup-preview oct-force-list">
        {activePreview.eligible.map(item => {
          const metaRow = itemRowMap.get(item.runId);
          const itemTitle = itemTitleMap.get(item.runId) ?? metaRow?.title ?? item.runId;
          const hasTreeTarget = Boolean(item.path || item.branch);
          const checked = !excludedIds.has(item.runId);
          return <div key={item.runId} className="oct-force-row" data-checked={checked}>
            <label className="oct-force-check">
              <input type="checkbox" aria-label={t('sessionForceSelectItem', { name: itemTitle })}
                checked={checked} disabled={submitting || rowsChanged}
                onChange={e => toggleItem(item.runId, e.currentTarget.checked)}/>
            </label>
            <div>
              <strong>{itemTitle}</strong>
              <small className="oct-force-scope" data-tone={mode === 'discard' && hasTreeTarget ? 'danger' : 'keep'}>
                {t(mode === 'discard'
                  ? (hasTreeTarget ? 'sessionForceDiscardItemTag' : 'sessionForceRecordOnlyNoTree')
                  : (hasTreeTarget ? 'sessionForceRecordOnlyTag' : 'sessionForceRecordOnlyNoTree'))}
              </small>
              {(item.branch || item.path || typeof item.changedFiles === 'number' || typeof item.unmergedCommits === 'number') &&
                <div className="oct-force-meta">
                  {item.branch && <span>{t('sessionForceBranch')}: <code>{item.branch}</code></span>}
                  {item.path && <span>{t('sessionForcePath')}: <code>{item.path}</code></span>}
                  {typeof item.changedFiles === 'number' && <span className="oct-force-stat" data-risk={item.changedFiles > 0}>
                    {t('sessionForceChangedFiles', { count: item.changedFiles })}</span>}
                  {typeof item.unmergedCommits === 'number' && <span className="oct-force-stat" data-risk={item.unmergedCommits > 0}>
                    {t('sessionForceUnmergedCommits', { count: item.unmergedCommits })}</span>}
                </div>}
            </div>
          </div>;
        })}
      </div>}
      {activePreview.skipped.length > 0 && <div className="oct-force-skips">
        <h3>{t('sessionForceSkippedHeading', { count: activePreview.skipped.length })}</h3>
        <div className="oct-cleanup-preview">
          {activePreview.skipped.map(item => {
            const metaRow = itemRowMap.get(item.runId);
            const itemTitle = itemTitleMap.get(item.runId) ?? metaRow?.title ?? item.runId;
            const isResidual = item.reason === 'unsupported' && Boolean(metaRow?.worktreeStatus && metaRow.worktreeStatus !== 'active');
            return <div key={item.runId}>
              <div>
                <strong>{itemTitle}</strong>
                {(item.branch ?? metaRow?.branch) && <code>{item.branch ?? metaRow?.branch}</code>}
              </div>
              <span>{forceReasonLabel(t, item.reason, metaRow)}</span>
              {isResidual && <button type="button" disabled={submitting}
                onClick={() => onOpenWorktrees(item.runId)}>{t('sessionViewTrees')}</button>}
            </div>;
          })}
        </div>
      </div>}
    </>}
    <p className="oct-sm-owner-note">{t('sessionOwnerSafeHint')}</p>
    <div className="oct-modal-actions">
      <button type="button" disabled={submitting} onClick={onBack}>{t('sessionForceBack')}</button>
      <button type="button" disabled={submitting} onClick={onClose}>{t('localAgentsWorktreeCancel')}</button>
      <button type="button" className={mode === 'discard' ? 'oct-danger' : 'oct-force-confirm-keep'}
        disabled={!canConfirm}
        onClick={() => { void handleConfirm(); }}>
        {submitting ? t('sessionForceExecuting')
          : t(mode === 'discard' ? 'sessionForceConfirmDiscard' : 'sessionForceConfirmKeep')}
      </button>
    </div>
  </>;
}
