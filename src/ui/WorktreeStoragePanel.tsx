import * as React from 'react';
import type { SmartCleanupVerdict, WorktreeStorageItem, WorktreeStorageSnapshot } from '../core/local-agent-runs.ts';
import { cleanupWorktrees, fetchWorktreeStorage, reconcileWorktrees, reviewWorktreeCleanup } from './local-agent-runs-client.ts';
import { openWorkbench } from './octopus-navigation.ts';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import {
  classificationLabels, formatStorageBytes, groupWorktreeStorageItems,
  matchesStorageFilter, needsDeleteConfirmation, storageFilters,
} from './worktree-storage.ts';

export function WorktreeStoragePanel({ t, sessionsById }: { t: Translate; sessionsById?: WorkbenchSessions | undefined }) {
  const [snapshot, setSnapshot] = React.useState<WorktreeStorageSnapshot>();
  const [filter, setFilter] = React.useState<keyof typeof storageFilters>('all');
  const [selected, setSelected] = React.useState<string[]>([]);
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState<'loading' | 'reconcile' | 'safe' | 'selected' | 'smart'>();
  const [reviewed, setReviewed] = React.useState<Array<SmartCleanupVerdict & { item: WorktreeStorageItem }>>([]);
  const [reviewSelected, setReviewSelected] = React.useState<string[]>([]);
  const [notice, setNotice] = React.useState('');
  const [skipped, setSkipped] = React.useState<{ id: string; reason: string }[]>([]);
  const [error, setError] = React.useState('');

  React.useEffect(() => {
    let active = true;
    setBusy('loading');
    void fetchWorktreeStorage().then(result => {
      if (!active) return;
      if (result.ok) setSnapshot(result.snapshot);
      else setError(result.error);
      setBusy(undefined);
    });
    return () => { active = false; };
  }, []);

  const act = async (mode: 'reconcile' | 'safe' | 'selected') => {
    setBusy(mode);
    setConfirm(false);
    setError('');
    setNotice('');
    setSkipped([]);
    if (mode === 'reconcile') {
      const result = await reconcileWorktrees({ autoClean: false });
      if (result.ok) {
        setSnapshot(result.snapshot);
        setSelected([]);
        setNotice(t('wtReconcileResult', { count: result.reconciled, cleaned: result.cleaned.length }));
        const reloaded = await fetchWorktreeStorage();
        if (reloaded.ok) setSnapshot(reloaded.snapshot);
        else setError(reloaded.error);
      } else setError(result.error);
    } else {
      const result = await cleanupWorktrees(mode === 'safe' ? { mode } : { mode, ids: selected });
      if (result.ok) {
        setSnapshot(result.snapshot);
        setSelected([]);
        setNotice(t('wtCleanupResult', { count: result.cleaned.length, size: formatStorageBytes(result.freedBytes) }));
        setSkipped(result.skipped);
        const refreshed = await reconcileWorktrees({ autoClean: false });
        if (refreshed.ok) setSnapshot(refreshed.snapshot);
        else setError(refreshed.error);
      } else setError(result.error);
    }
    setBusy(undefined);
  };
  const smartCleanup = async () => {
    setBusy('smart'); setError(''); setNotice(''); setSkipped([]); setReviewed([]); setReviewSelected([]);
    const review = await reviewWorktreeCleanup(t('language') === 'zh' ? 'zh' : 'en');
    if (!review.ok) { setError(review.error); setBusy(undefined); return; }
    const items = new Map(review.snapshot.items.filter(item => item.classification !== 'live').map(item => [item.id, item]));
    const rows = review.verdicts.flatMap(verdict => {
      const item = items.get(verdict.id);
      return item ? [{ ...verdict, item }] : [];
    });
    const ids = rows.filter(row => row.verdict === 'delete').map(row => row.id);
    let latest = review.snapshot, cleaned = 0, freed = 0;
    const failures: { id: string; reason: string }[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      const result = await cleanupWorktrees({ mode: 'selected', ids: batch });
      if (!result.ok) { failures.push(...batch.map(id => ({ id, reason: result.error }))); continue; }
      latest = result.snapshot; cleaned += result.cleaned.length; freed += result.freedBytes; failures.push(...result.skipped);
    }
    const failed = new Map(failures.map(item => [item.id, item.reason]));
    setReviewed(rows.flatMap(row => row.verdict !== 'delete' ? [row] : failed.has(row.id)
      ? [{ ...row, verdict: 'confirm' as const, reason: `${row.reason} · ${failed.get(row.id)}` }] : []));
    setSnapshot(latest); setSkipped(failures);
    setNotice(t('wtCleanupResult', { count: cleaned, size: formatStorageBytes(freed) }));
    if (ids.length) {
      const refreshed = await reconcileWorktrees({ autoClean: false });
      if (refreshed.ok) setSnapshot(refreshed.snapshot); else setError(refreshed.error);
    }
    setBusy(undefined);
  };
  const deleteReviewed = async () => {
    setBusy('smart'); setError(''); setSkipped([]);
    const result = await cleanupWorktrees({ mode: 'selected', ids: reviewSelected });
    if (result.ok) {
      setSnapshot(result.snapshot); setSkipped(result.skipped);
      setReviewed(rows => rows.filter(row => !result.cleaned.includes(row.id)));
      setReviewSelected([]);
      setNotice(t('wtCleanupResult', { count: result.cleaned.length, size: formatStorageBytes(result.freedBytes) }));
      const refreshed = await reconcileWorktrees({ autoClean: false });
      if (refreshed.ok) setSnapshot(refreshed.snapshot); else setError(refreshed.error);
    } else setError(result.error);
    setBusy(undefined);
  };
  const rows = snapshot?.items.filter(item => matchesStorageFilter(item, filter)) ?? [];
  const groups = React.useMemo(
    () => groupWorktreeStorageItems(rows, sessionsById, t('language')),
    [rows, sessionsById, t],
  );
  const deleteSelected = () => {
    if (snapshot?.items.some(item => selected.includes(item.id) && needsDeleteConfirmation(item))) setConfirm(true);
    else void act('selected');
  };
  return <section className="oct-storage" aria-busy={!!busy}>
    <header className="oct-storage-head">
      <h2>{t('wtWorktrees')}</h2>
      <div className="oct-storage-actions">
        <button type="button" className="oct-storage-clean" disabled={!!busy || !snapshot} onClick={() => void smartCleanup()}>{t(busy === 'smart' ? 'wtSmartCleaning' : 'wtSmartClean')}</button>
        <button type="button" disabled={!!busy} onClick={() => void act('reconcile')}>{t(busy === 'reconcile' ? 'localAgentsRefreshing' : 'wtRefresh')}</button>
        <button type="button" className="oct-storage-clean" disabled={!!busy || !snapshot?.safeCleanCount} onClick={() => void act('safe')}>{t('wtCleanSafe')}</button>
        <button type="button" className="oct-storage-delete" disabled={!!busy || !selected.length} onClick={deleteSelected}>{t('wtDeleteSelected', { count: selected.length })}</button>
      </div>
    </header>
    {snapshot && <dl className="oct-storage-stats">
      {([
        ['wtTotal', snapshot.totalCount, formatStorageBytes(snapshot.totalBytes)],
        ['wtSafe', snapshot.safeCleanCount, formatStorageBytes(snapshot.safeCleanBytes)],
        ['wtChanges', snapshot.pendingCount], ['wtOrphans', snapshot.orphanCount], ['wtLive', snapshot.liveCount],
      ] as const).map(([label, count, size]) => <div key={label}><dt>{t(label)}</dt><dd>{count} {size && <small>{size}</small>}</dd></div>)}
    </dl>}
    {confirm && <div className="oct-storage-confirm" role="group" aria-label={t('octopusDeleteAction')}>
      <p>{t('wtDeleteConfirm', { count: selected.length })}</p>
      <div className="oct-storage-actions"><button type="button" onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>
        <button type="button" className="oct-danger" onClick={() => void act('selected')}>{t('octopusDeleteAction')}</button></div>
    </div>}
    {error && <p role="alert">{error}</p>}
    {notice && <div className="oct-storage-notice" role="status">{notice}
      {skipped.length > 0 && <details><summary>{t('wtSkipped', { count: skipped.length })}</summary>
        <ul>{skipped.map(item => <li key={item.id}><code>{item.id}</code> · {item.reason}</li>)}</ul></details>}
    </div>}
    {busy === 'loading' && <p role="status">{t('localAgentsRefreshing')}</p>}
    {busy === 'smart' && <p role="status">{t('wtSmartCleaning')}</p>}
    {reviewed.length > 0 && <section className="oct-storage-review">
      {(['confirm', 'keep'] as const).map(verdict => {
        const entries = reviewed.filter(row => row.verdict === verdict);
        return entries.length > 0 && <div key={verdict}>
          <h3>{t(verdict === 'confirm' ? 'wtSmartConfirm' : 'wtSmartKeep')}</h3>
          <ul>{entries.map(row => <li key={row.id}>
            {verdict === 'confirm' && <input type="checkbox" aria-label={row.item.runDescription || row.item.dirName} disabled={!!busy}
              checked={reviewSelected.includes(row.id)} onChange={event => {
                const checked = event.currentTarget.checked;
                setReviewSelected(ids => checked ? [...ids, row.id] : ids.filter(id => id !== row.id));
              }} />}
            <span><strong>{row.item.runDescription || row.item.dirName}</strong> · {row.reason}</span>
          </li>)}</ul>
        </div>;
      })}
      {reviewed.some(row => row.verdict === 'confirm') && <div className="oct-storage-actions"><button type="button" className="oct-storage-delete"
        disabled={!!busy || !reviewSelected.length} onClick={() => void deleteReviewed()}>{t('wtSmartDeleteSelected', { count: reviewSelected.length })}</button></div>}
    </section>}
    {snapshot && <>
      <div className="oct-filters oct-storage-filters">{(Object.keys(storageFilters) as (keyof typeof storageFilters)[]).map(key =>
        <button key={key} type="button" aria-pressed={filter === key} disabled={!!busy} onClick={() => {
          setFilter(key); setSelected([]); setConfirm(false);
        }}>{t(storageFilters[key])}</button>)}</div>
      {rows.length === 0 && <p>{t('wtEmptyList')}</p>}
      <div className="oct-storage-groups">{groups.map(group => {
        const selectableIds = group.items.filter(item => item.classification !== 'live').map(item => item.id);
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
              <input
                type="checkbox"
                checked={allGroupSelected}
                disabled={!!busy || selectableIds.length === 0}
                aria-label={group.title}
                onChange={event => toggleGroup(event.currentTarget.checked)}
              />
              <strong title={group.title}>{group.title}</strong>
            </label>
            <span className="oct-storage-group-meta">{group.items.length} · {formatStorageBytes(group.totalBytes)}</span>
          </header>
          <ul className="oct-storage-rows">{group.items.map(item => {
            const title = item.runDescription || item.dirName;
            const detail = [item.repoName, item.branch, item.runDescription && item.dirName, item.detail].filter(Boolean).join(' · ');
            return <li key={item.id}>
              <input type="checkbox" checked={selected.includes(item.id)} disabled={!!busy || item.classification === 'live'}
                aria-label={item.runDescription || item.dirName} onChange={event => {
                  const checked = event.currentTarget.checked;
                  setConfirm(false);
                  setSelected(ids => checked ? [...ids, item.id] : ids.filter(id => id !== item.id));
                }}/>
              <div className="oct-storage-info">
                <div className="oct-storage-title"><strong title={title}>{title}</strong>
                  <span className="oct-storage-badge" data-cls={item.classification}>{t(classificationLabels[item.classification])}</span>
                </div>
                <div className="oct-storage-detail" title={detail}>{detail}</div>
              </div>
              <div className="oct-storage-meta">{formatStorageBytes(item.sizeBytes)}
                <time dateTime={new Date(item.updatedAt).toISOString()}>{new Date(item.updatedAt).toLocaleString(t('language'))}</time>
              </div>
              {item.runId && <button type="button" onClick={() => openWorkbench('tasks', item.runId)}>{t('wtOpenRun')}</button>}
            </li>;
          })}</ul>
        </section>;
      })}</div>
    </>}
  </section>;
}
