import * as React from 'react';
import { ResidualBranches } from './ResidualBranches.tsx';
import { PendingMergeChecks } from './ManualMerge.tsx';
import { WorktreeMergeSelection } from './WorktreeMergeSelection.tsx';
import { currentStorageOwner, type LocalAgentRunSnapshot, type ResidualBranch, type SmartCleanupVerdict, type WorktreeStorageItem } from '../core/local-agent-runs.ts';
import { sessionRequest, type createWorktreeStorageView } from './local-agent-runs-client.ts';
import { openWorkbench } from './octopus-navigation.ts';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import {
  classificationLabels, formatStorageBytes, groupWorktreeStorageItems,
  matchesStorageFilter, storageFilters,
} from './worktree-storage.ts';

function reasonText(t: Translate, reason: string) {
  switch (reason) {
    case 'selection_stale': case 'target_changed': case 'run_changed': return t('mmStale');
    case 'repository_busy': case 'run_busy': return t('sessionOccupied');
    case 'history_unavailable': return t('sessionUnreadable');
    case 'target_write_denied': return t('wtDenied');
    case 'cleanup_branch_pending': return t('wtBranchPending');
    case 'cleanup_receipt_pending': return t('sessionRecovery');
    case 'branch_checked_out_elsewhere': return t('branchOccupied');
    case 'branch_preserved': return t('branchProtected');
    default: return reason;
  }
}

export function WorktreeStoragePanel({ t, sessionsById, view, runs = [], disconnected, refreshRuns, focusRunId }: {
  focusRunId?: string | undefined;
  runs?: readonly LocalAgentRunSnapshot[]; disconnected?: boolean; refreshRuns?: () => void;
  t: Translate; sessionsById?: WorkbenchSessions | undefined; view: ReturnType<typeof createWorktreeStorageView>;
}) {
  const [snapshot, setSnapshot] = React.useState(view.cached);
  const [filter, setFilter] = React.useState<keyof typeof storageFilters>('all');
  const [mode, setMode] = React.useState<'browse' | 'merge' | 'delete' | 'branches'>('browse');
  const [selected, setSelected] = React.useState<string[]>([]);
  const [confirm, setConfirm] = React.useState<false | 'selected' | 'release'>(false);
  const [focus, setFocus] = React.useState(focusRunId);
  const [attention, setAttention] = React.useState(false);
  const [busy, setBusy] = React.useState<'loading' | 'reconcile' | 'safe' | 'selected' | 'smart' | undefined>('loading');
  const [reviewed, setReviewed] = React.useState<Array<SmartCleanupVerdict & { item: WorktreeStorageItem }>>([]);
  const [reviewSelected, setReviewSelected] = React.useState<string[]>([]);
  const [notice, setNotice] = React.useState('');
  const [skipped, setSkipped] = React.useState<{ id: string; reason: string }[]>([]);
  const [error, setError] = React.useState('');

  const stale = !!busy || !!error || disconnected;
  const latest = React.useRef({ runs, disconnected, snapshot, selected, reviewSelected, mode, busy });
  latest.current = { runs, disconnected, snapshot, selected, reviewSelected, mode, busy };
  const matches = (item: WorktreeStorageItem) => (!focus || item.runId === focus) &&
    (!attention || !!item.protectedReason || !item.safeToAutoClean) && matchesStorageFilter(item, filter);
  const allowed = (item: WorktreeStorageItem) => matches(item) && !!item.cleanupToken &&
    !item.protectedReason && !latest.current.disconnected &&
    (item.cold && !latest.current.runs.some(run => run.runId === item.runId)
      ? !latest.current.runs.some(run => run.worktree?.path === item.path || run.cwd === item.path ||
        run.inspectsRunId === item.runId || (item.runId && run.verification?.sources.includes(item.runId)))
      : currentStorageOwner(item, latest.current.runs));
  const deletable = (item: WorktreeStorageItem) => allowed(item) &&
    latest.current.snapshot?.items.some(row => row.id === item.id && row.cleanupToken === item.cleanupToken) === true;
  const eligible = snapshot?.items.filter(deletable) ?? [];
  const releasable = eligible.filter(item => item.releaseToken);
  const confirmations = reviewed.filter(row => row.verdict === 'confirm' && deletable(row.item));
  const checked = selected.filter(token => eligible.some(item => item.cleanupToken === token));
  const confirmed = reviewSelected.filter(token => confirmations.some(row => row.item.cleanupToken === token));
  React.useEffect(() => {
    if (checked.length !== selected.length) { setSelected(checked); setConfirm(false); }
    if (confirmed.length !== reviewSelected.length) setReviewSelected(confirmed);
    if (!busy && reviewed.some(row => row.verdict === 'confirm' && !deletable(row.item)))
      setReviewed(rows => rows.filter(row => row.verdict !== 'confirm' || deletable(row.item)));
  }, [snapshot, runs, disconnected, selected, reviewSelected, reviewed, busy]);

  function selection(tokens: string[], items: WorktreeStorageItem[]) {
    const entries = items.filter(item => tokens.includes(item.cleanupToken!));
    if (!tokens.length || entries.length !== tokens.length || entries.some(item => !deletable(item))) return;
    return entries.map(item => ({ id: item.id, token: item.cleanupToken! }));
  }

  React.useEffect(() => {
    let active = true;
    setBusy('loading');
    void view.load(!focusRunId).then(result => {
      if (!active) return;
      if (result.ok) {
        setSnapshot(result.snapshot);
        if (focusRunId && !result.snapshot.items.some(i => i.runId === focusRunId) &&
            !result.snapshot.branches?.some(i => i.runId === focusRunId)) setFocus(undefined);
        if (focusRunId && !result.snapshot.items.some(i => i.runId === focusRunId) &&
            result.snapshot.branches?.some(i => i.runId === focusRunId)) setMode('branches');
      }
      else setError(result.error);
      setBusy(undefined);
    });
    return () => { active = false; };
  }, [view]);

  const act = async (mode: 'reconcile' | 'release' | 'selected', fromReview = false) => {
    const tokens = fromReview ? reviewSelected : selected;
    const selections = selection(tokens, fromReview ? confirmations.map(row => row.item) : eligible);
    if (latest.current.busy || (mode !== 'reconcile' && (!selections || latest.current.mode !== 'delete' ||
        (fromReview ? latest.current.reviewSelected : latest.current.selected) !== tokens))) return;
    const release = releasable.filter(item => selected.includes(item.cleanupToken!))
      .map(item => ({ id: item.id, token: item.releaseToken! }));
    if (mode === 'release' && release.length !== selected.length) return;
    setBusy(fromReview ? 'smart' : mode === 'release' ? 'safe' : mode);
    setConfirm(false); setError(''); setNotice(''); setSkipped([]); setReviewed([]); setReviewSelected([]);
    if (mode === 'reconcile') {
      const result = await view.reconcile();
      if (result.ok) {
        setSnapshot(result.snapshot);
        setSelected([]);
        setNotice(t('wtReconcileResult', { count: result.reconciled, cleaned: result.cleaned.length }));
      } else setError(result.error);
    } else {
      const targets = mode === 'release' ? release : selections!;
      let count = 0, bytes = 0;
      const failures: { id: string; reason: string }[] = [];
      for (let i = 0; i < targets.length; i += 500) {
        const chunk = targets.slice(i, i + 500);
        const result = await view.cleanup({ mode, selections: chunk });
        if (!result.ok) { failures.push(...chunk.map(item => ({ id: item.id, reason: result.error }))); continue; }
        setSnapshot(result.snapshot);
        count += result.cleaned.length; bytes += result.freedBytes; failures.push(...result.skipped);
      }
      setSelected([]);
      setNotice(t(mode === 'release' ? 'wtReleased' : 'wtCleanupResult', { count, size: formatStorageBytes(bytes) }));
      setSkipped(failures);
    }
    refreshRuns?.();
    setBusy(undefined);
  };
  const removeBranch = async (item: ResidualBranch, confirmRef: string) => {
    if (!item.token || latest.current.busy || latest.current.disconnected || latest.current.mode !== 'branches' ||
        !latest.current.snapshot?.branches?.includes(item)) return;
    setBusy('selected'); setError(''); setNotice(''); setSkipped([]);
    const result = await view.cleanup({ mode: 'branch', id: item.id, token: item.token,
      ...(item.needsClaim && { confirmRef }) });
    if (result.ok) {
      setSnapshot(result.snapshot);
      setNotice(t(result.deletedBranch ? 'branchRemoved' : 'branchPreserved', { branch: item.branch }));
      setSkipped(result.skipped.map(row => ({ ...row, id: item.branch })));
    } else setError(result.error);
    setBusy(undefined);
  };
  const smartCleanup = async () => {
    setBusy('smart'); setConfirm(false); setSelected([]); setError(''); setNotice(''); setSkipped([]); setReviewed([]); setReviewSelected([]);
    const review = await view.review(t('language') === 'zh' ? 'zh' : 'en');
    if (!review.ok) { setError(review.error); setBusy(undefined); return; }
    const items = new Map(review.snapshot.items.filter(allowed).map(item => [item.id, item]));
    const rows = review.verdicts.flatMap(verdict => {
      const item = items.get(verdict.id);
      return item ? [{ ...verdict, item }] : [];
    });
    // A model recommendation never constitutes user consent.
    setReviewed(rows.map(row => row.verdict === 'delete' ? { ...row, verdict: 'confirm' } : row));
    setSnapshot(review.snapshot);
    setBusy(undefined);
  };
  const openRun = async (item: WorktreeStorageItem) => {
    if (!item.runId) return;
    if (item.cold) {
      if (!item.runTurn) { setError(t('sessionUnreadable')); return; }
      try { await sessionRequest({ action: 'open', runId: item.runId, turn: item.runTurn }); }
      catch { setError(t('sessionUnreadable')); return; }
      refreshRuns?.();
    }
    openWorkbench('tasks', item.runId);
  };
  const locale = t('language');
  const dateTime = React.useMemo(() => new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }), [locale]);
  const groups = React.useMemo(() => {
    const rows = snapshot?.items.filter(matches) ?? [];
    return groupWorktreeStorageItems(rows, sessionsById, locale);
  }, [snapshot, filter, sessionsById, locale, attention, focus]);
  const deleteSelected = () => {
    if (latest.current.selected !== selected || !selection(selected, eligible)) return;
    setConfirm('selected');
  };
  return <section className="oct-storage" aria-busy={!!busy}>
    <header className="oct-storage-head">
      <h2>{t('wtWorktrees')}</h2>
      <div className="oct-storage-actions">
        <button type="button" disabled={!!busy} onClick={() => void act('reconcile')}>{t(busy === 'reconcile' ? 'localAgentsRefreshing' : 'wtRefresh')}</button>
      </div>
    </header>
    <PendingMergeChecks runs={runs} t={t} onChange={refreshRuns}/>
    <div className="oct-storage-actions oct-storage-mode" role="group" aria-label={t('mmMode')}>
      {(['browse', 'branches', 'merge', 'delete'] as const).map(value => <button key={value} type="button" disabled={!!busy} aria-pressed={mode === value}
        onClick={() => {
          if (mode === value) return;
          if (value === 'branches' && !snapshot?.branches) {
            setBusy('loading');
            void view.load().then(result => {
              if (result.ok) setSnapshot(result.snapshot); else setError(result.error);
              setBusy(undefined);
            });
          }
          setMode(value); setSelected([]); setConfirm(false); setReviewSelected([]); setReviewed([]); setNotice(''); setSkipped([]);
        }}>{t(value === 'browse' ? 'mmBrowse' : value === 'merge' ? 'mmBatch' : value === 'branches' ? 'branchTab' : 'mmDelete')}</button>)}
    </div>
    {focus && <div className="oct-storage-actions"><code>{focus}</code>
      <button type="button" onClick={() => { setFocus(undefined); setConfirm(false); setSelected([]); }}>{t('wtShowAll')}</button></div>}
    {snapshot?.incomplete && <p role="alert">{t('sessionUnreadable')}</p>}
    {snapshot?.unavailableRepos?.map(repo => <p role="alert" key={repo}>{t('branchUnknown')} · {repo}</p>)}
    {mode === 'delete' && <div className="oct-storage-actions oct-storage-deletion">
      <button type="button" className="oct-storage-delete" disabled={stale || !checked.length} onClick={deleteSelected}>{t('wtDeleteSelected', { count: checked.length })}</button>
      <button type="button" disabled={stale || !releasable.length ||
        (!!checked.length && releasable.filter(i => checked.includes(i.cleanupToken!)).length !== checked.length)}
        onClick={() => {
          if (!checked.length) setSelected(releasable.map(item => item.cleanupToken!));
          setConfirm('release');
        }}>{t(checked.length ? 'wtReleaseSelected' : 'wtCleanSafe')}</button>
      <button type="button" disabled={stale || !snapshot} onClick={() => void smartCleanup()}>{t(busy === 'smart' ? 'wtSmartCleaning' : 'wtSmartClean')}</button>
    </div>}
    {snapshot && mode !== 'merge' && mode !== 'branches' && <dl className="oct-storage-stats">
      {([
        ['wtTotal', snapshot.totalCount, formatStorageBytes(snapshot.totalBytes)],
        ['wtSafe', snapshot.safeCleanCount, formatStorageBytes(snapshot.safeCleanBytes)],
        ['wtChanges', snapshot.pendingCount], ['wtOrphans', snapshot.orphanCount], ['wtLive', snapshot.liveCount],
      ] as const).map(([label, count, size]) => <div key={label}><dt>{t(label)}</dt><dd>{count} {size && <small>{size}</small>}</dd></div>)}
    </dl>}
    {confirm && checked.length > 0 && checked.length === selected.length && <div className="oct-storage-confirm" role="group" aria-label={t('octopusDeleteAction')}>
      <p>{t(confirm === 'release' ? 'wtReleaseConfirm' : 'wtDeleteConfirm', { count: checked.length })}</p>
      <ul className="oct-cleanup-preview">{eligible.filter(i => checked.includes(i.cleanupToken!)).map(i =>
        <li key={i.id}><code>{i.branch ?? i.dirName} {i.headOid?.slice(0, 10)}</code> · {i.repoName} · {formatStorageBytes(i.sizeBytes)}</li>)}</ul>
      <div className="oct-storage-actions"><button type="button" onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>
        <button type="button" className="oct-danger" disabled={stale} onClick={() => void act(confirm)}>{t(confirm === 'release' ? 'wtReleaseSelected' : 'octopusDeleteAction')}</button></div>
    </div>}
    {error && <p role="alert">{snapshot && t('wtStale')} {error}</p>}
    {notice && <div className="oct-storage-notice" role="status">{notice}
      {skipped.length > 0 && <details><summary>{t('wtSkipped', { count: skipped.length })}</summary>
        <ul>{skipped.map(item => <li key={item.id}><code>{item.id}</code> · {reasonText(t, item.reason)}</li>)}</ul></details>}
    </div>}
    {busy === 'loading' && <p role="status">{t(snapshot ? 'wtUpdating' : 'localAgentsRefreshing')}</p>}
    {busy === 'smart' && <p role="status">{t('wtSmartCleaning')}</p>}
    {reviewed.length > 0 && <section className="oct-storage-review">
      {(['confirm', 'keep'] as const).map(verdict => {
        const entries = verdict === 'confirm' ? confirmations : reviewed.filter(row => row.verdict === verdict);
        return entries.length > 0 && <div key={verdict}>
          <h3>{t(verdict === 'confirm' ? 'wtSmartConfirm' : 'wtSmartKeep')}</h3>
          <ul>{entries.map(row => <li key={row.id}>
            {verdict === 'confirm' && <input type="checkbox" aria-label={row.item.runDescription || row.item.dirName} disabled={stale}
              checked={confirmed.includes(row.item.cleanupToken!)} onChange={event => {
                const checked = event.currentTarget.checked;
                setReviewSelected(ids => checked ? [...ids, row.item.cleanupToken!] : ids.filter(token => token !== row.item.cleanupToken));
              }} />}
            <span><strong>{row.item.runDescription || row.item.dirName}</strong> · {row.reason}</span>
          </li>)}</ul>
        </div>;
      })}
      {confirmations.length > 0 && <div className="oct-storage-actions"><button type="button" className="oct-storage-delete"
        disabled={stale || !confirmed.length} onClick={() => void act('selected', true)}>{t('wtSmartDeleteSelected', { count: confirmed.length })}</button></div>}
    </section>}
    {snapshot && mode === 'branches' && <ResidualBranches t={t} disabled={!!stale} remove={removeBranch}
      items={(snapshot.branches ?? []).filter(item => !focus || item.runId === focus)}/>}
    {snapshot && mode !== 'branches' && <>
      <div className="oct-filters oct-storage-filters">{(Object.keys(storageFilters) as (keyof typeof storageFilters)[]).map(key =>
        <button key={key} type="button" aria-pressed={filter === key} disabled={!!busy && busy !== 'loading'} onClick={() => {
          setFilter(key); setSelected([]); setReviewSelected([]); setConfirm(false);
        }}>{t(storageFilters[key])}</button>)}
        <button type="button" aria-pressed={attention} onClick={() => {
          setAttention(!attention); setConfirm(false); setSelected([]); setReviewSelected([]);
        }}>{t('sessionAttention')}</button></div>
      {mode === 'merge' ? disconnected ? <p role="alert">{t('mmConnection')}</p> : !stale &&
        <WorktreeMergeSelection key={filter} t={t} runs={runs} items={groups.flatMap(g => g.items)} sessions={sessionsById}
          onChange={() => {
            setMode('browse');
            setBusy('loading');
            void view.load().then(result => {
              if (result.ok) setSnapshot(result.snapshot); else setError(result.error);
              setBusy(undefined);
            });
          }}/> : <>
      {groups.length === 0 && <p>{t('wtEmptyList')}</p>}
      <div className="oct-storage-groups">{groups.map(group => {
        const selectableIds = group.items.filter(deletable).map(item => item.cleanupToken!);
        const allGroupSelected = selectableIds.length > 0 && selectableIds.every(id => selected.includes(id));
        const toggleGroup = (checked: boolean) => {
          setConfirm(false);
          setSelected(prev => {
            const set = new Set(prev);
            for (const id of selectableIds) {
              if (checked) set.add(id);
              else set.delete(id);
            }
            return [...set];
          });
        };
        return <section key={group.key} className="oct-storage-group" data-kind={group.kind}>
          <header className="oct-storage-group-head">
            <label className="oct-storage-group-label">
              {mode === 'delete' && <input
                type="checkbox"
                checked={allGroupSelected}
                disabled={stale || selectableIds.length === 0}
                aria-label={group.title}
                onChange={event => toggleGroup(event.currentTarget.checked)}
              />}
              <strong title={group.title}>{group.title}</strong>
            </label>
            <span className="oct-storage-group-meta">{group.items.length} · {formatStorageBytes(group.totalBytes)}</span>
          </header>
          <ul className="oct-storage-rows">{group.items.map(item => {
            const title = item.runDescription || item.dirName;
            const detail = [item.protectedReason === 'retained_by_user' ? t('wtRetained') : item.protectedReason,
              item.cold ? t('wtHistory') : '', item.repoName, item.branch, item.headOid?.slice(0, 10), item.runDescription && item.dirName, item.detail].filter(Boolean).join(' · ');
            return <li key={item.id}>
              {mode === 'delete' ? <input type="checkbox" checked={checked.includes(item.cleanupToken!)} disabled={stale || !deletable(item)}
                aria-label={item.runDescription || item.dirName} onChange={event => {
                  const checked = event.currentTarget.checked;
                  setConfirm(false);
                  setSelected(ids => checked ? [...ids, item.cleanupToken!] : ids.filter(token => token !== item.cleanupToken));
                }}/> : <span aria-hidden="true"/>}
              <div className="oct-storage-info">
                <div className="oct-storage-title"><strong title={title}>{title}</strong>
                  <span className="oct-storage-badge" data-cls={item.classification}>{t(classificationLabels[item.classification])}</span>
                </div>
                <div className="oct-storage-detail" title={detail}>{detail}</div>
              </div>
              <div className="oct-storage-meta">{formatStorageBytes(item.sizeBytes)}
                <time dateTime={new Date(item.updatedAt).toISOString()}>{dateTime.format(item.updatedAt)}</time>
              </div>
              {item.runId && <button type="button" onClick={() => void openRun(item)}>{t('wtOpenRun')}</button>}
            </li>;
          })}</ul>
        </section>;
      })}</div>
      </>}
    </>}
  </section>;
}
