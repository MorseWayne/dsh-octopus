import * as React from 'react';
import { isSessionSafelyDeletable, sessionSummary, type SessionAction, type SessionBatchResult, type SessionSummary } from '../core/agent-sessions.ts';
import type { LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import { formatLocalAgentLabel } from '../core/local-agents.ts';
import { sessionRequest, type createWorktreeStorageView } from './local-agent-runs-client.ts';
import { openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { ManualMergeButton } from './ManualMerge.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import { WorkbenchIcon, WorkbenchModal } from './WorkbenchControls.tsx';
import { phaseLabel } from './octopus-labels.ts';
import { formatCompactRelativeTime, type WorkbenchSessions } from './workbench-grouping.ts';
import type { Translate } from './settings-copy.ts';
import {
  filterSessions, formatBytes, formatCompactTokens, formatSessionDuration, groupSessions, selectPreset, sessionOverview, sessionRows,
  type GroupBy, type Preset, type SessionFilter, type SessionRow, type SortBy, type SortDir,
} from './agent-sessions-model.ts';

type Props = {
  t: Translate; runs: readonly LocalAgentRunSnapshot[]; refresh: () => void;
  sessionsById?: WorkbenchSessions | undefined;
  storageView?: Pick<ReturnType<typeof createWorktreeStorageView>, 'cached' | 'load'> | undefined;
};
type Dialog = { kind: 'actions' | 'rename' | 'nativeArchive'; row: SessionRow }
  | { kind: 'forget' | 'batchForget'; items: SessionRow[]; label?: string };
type Act = (input: SessionAction) => void;
const groups = { owner: 'sessionOwnerMode', project: 'sessionProjectMode', flat: 'sessionFlat' } as const;
const sorts = { updatedAt: 'sessionUpdated', createdAt: 'sessionCreated', storageBytes: 'sessionSize', turns: 'sessionTurnCount' } as const;
const filters = { all: 'octopusAll', live: 'octopusRunning', completed: 'localAgentsPhaseCompleted',
  failed: 'sessionInactive', worktree: 'sessionWorktree', cleanable: 'sessionCleanable' } as const;
const presets = { older7d: 'sessionWeek', older30d: 'sessionMonth', failed: 'sessionInactive', orphanOwners: 'sessionPastOnly' } as const;
const target = (row: SessionRow) => ({ runId: row.runId, turn: row.turns });
const selectable = (row: SessionRow) => !row.live && !row.pending;

function receipt(t: Translate, batch: SessionBatchResult) {
  const key = batch.action === 'batchForget' ? 'sessionDeletedCount' :
    batch.action === 'batchArchive' ? 'sessionArchivedCount' : 'sessionRestoredCount';
  return t(key, { count: batch.succeeded, size: formatBytes(batch.freedBytes) }) +
    (batch.skipped.length ? ' · ' + t('sessionSkipped', { count: batch.skipped.length }) : '');
}

function useSessions({ runs, refresh, t, storageView }: Props) {
  const [rows, setRows] = React.useState(() => runs.map(sessionSummary));
  const [storage, setStorage] = React.useState(() => storageView?.cached());
  const [revision, reload] = React.useState(0);
  const [dialog, setDialog] = React.useState<Dialog>();
  const [message, notify] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    if (!storageView) return;
    let active = true;
    void storageView.load().then(result => {
      if (active) setStorage(result.ok ? result.snapshot : undefined);
    });
    return () => { active = false; };
  }, [storageView, revision]);

  const act = React.useCallback(async (input: SessionAction) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    if (input.action !== 'list') notify('');
    let batch: SessionBatchResult | undefined;
    try {
      // The route accepts at most 500 targets. Keep the original turn on every
      // chunk and apply each receipt immediately, even if a later request fails.
      const length = 'targets' in input ? input.targets.length : 1;
      for (let offset = 0; offset < length; offset += 500) {
        const request = 'targets' in input ? { ...input, targets: input.targets.slice(offset, offset + 500) } : input;
        const result = await sessionRequest(request, controller.signal);
        if (controller.signal.aborted) return;
        setRows(result.sessions);
        if (request.action === 'list') {
          // Close a stale confirmation instead of applying it to a new turn.
          setDialog(previous => {
            if (!previous) return previous;
            const latest = new Map(result.sessions.map(item => [item.runId, item]));
            const items = 'items' in previous ? previous.items : [previous.row];
            return items.every(item => {
              const next = latest.get(item.runId);
              return next && next.turns === item.turns && next.archived === item.archived &&
                next.live === item.live && next.pending === item.pending && next.activeWorktree === item.activeWorktree;
            }) ? previous : undefined;
          });
          return;
        }
        if (request.action === 'open') { openWorkbench('tasks', request.runId); return; }
        const selected = workbenchNavigation.snapshot().selectedRunId;
        if ('targets' in request) {
          const part = result.batch;
          if (!part) throw new Error('session_unavailable');
          batch ??= { action: part.action, requested: 0, succeeded: 0, skipped: [], freedBytes: 0 };
          batch.requested += part.requested;
          batch.succeeded += part.succeeded;
          batch.freedBytes += part.freedBytes;
          batch.skipped.push(...part.skipped);
          if (part.action !== 'batchRestore' && request.targets.some(item => item.runId === selected) &&
              !part.skipped.some(item => item.runId === selected)) selectWorkbenchRun();
        } else {
          if (selected === request.runId && ['forget', 'archive', 'nativeArchive'].includes(request.action)) selectWorkbenchRun();
          notify(t(result.native === 'imported' ? 'sessionImported' : result.native === 'named' ? 'sessionSynced' : 'sessionSaved'));
        }
      }
      if (batch) notify(receipt(t, batch));
    } catch (error) {
      if (!controller.signal.aborted) notify((batch ? receipt(t, batch) + ' · ' : '') +
        t(error instanceof Error && error.message === 'native_unavailable' ? 'sessionNativeFailed' : 'sessionFailed'));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
        if (input.action !== 'list') { setDialog(undefined); refresh(); }
      }
    }
  }, [refresh, t]);
  React.useEffect(() => {
    void act({ action: 'list' });
    return () => { pending.current?.abort(); pending.current = null; };
  }, []);
  // Token events should not trigger extra list requests.
  const version = runs.map(r => [r.runId, r.turns, r.phase, r.threadId, r.sessionTitle, r.sessionArchived,
    r.queuedPrompts?.length, r.worktree?.status, r.worktree?.branch, r.worktree?.directoryIdentity, r.worktree?.agentMerge?.stage].join('/')).join('|');
  const seen = React.useRef(version);
  React.useEffect(() => {
    if (version !== seen.current && !busy) {
      seen.current = version;
      void act({ action: 'list' });
    }
  }, [version, busy, act]);
  return { rows, storage, dialog, setDialog, message, notify, busy, act,
    reload: () => { notify(''); reload(n => n + 1); refresh(); void act({ action: 'list' }); } };
}

function SessionDialog({ dialog, show, close, act, t, busy }: {
  dialog: Dialog; show: (dialog: Dialog) => void; close: () => void; act: Act; t: Translate; busy: boolean;
}) {
  const row = 'row' in dialog ? dialog.row : undefined;
  const codex = row?.agent === 'codex' && !!row.threadId;
  const [title, setTitle] = React.useState(row?.title ?? '');
  const [native, setNative] = React.useState(codex);
  const [copied, setCopied] = React.useState('');
  const heading = t(dialog.kind === 'actions' ? 'sessionMore' : dialog.kind === 'rename' ? 'sessionRename'
    : dialog.kind === 'nativeArchive' ? 'sessionNativeArchive' : 'sessionConfirm');
  const copy = async (id: string) => {
    try { await navigator.clipboard.writeText(id); setCopied(t('sessionCopied')); }
    catch { setCopied(t('sessionCopyFailed')); }
  };
  const safe = 'items' in dialog ? dialog.items.filter(isSessionSafelyDeletable) : [];
  const label = 'items' in dialog ? dialog.label : dialog.row.title;
  return <WorkbenchModal title={heading} close={close}>
    <div className="oct-modal-head"><h2>{heading}</h2>
      <button type="button" className="oct-icon-button" aria-label={t('octopusClose')} disabled={busy} onClick={close}>×</button>
    </div>
    {label && dialog.kind !== 'rename' && <strong className="oct-sm-subject">{label}</strong>}
    {row && dialog.kind === 'actions' && <div className="oct-sm-actions">
      <div><code>{row.runId}</code><button type="button" onClick={() => void copy(row.runId)}>{t('sessionCopyRun')}</button></div>
      {row.threadId && <div><code aria-label={t('sessionIdLabel')}>{row.threadId}</code>
        <button type="button" onClick={() => void copy(row.threadId!)}>{t('sessionCopy')}</button></div>}
      {copied && <span role="status">{copied}</span>}
      {codex && !row.accountId && /^[a-f0-9-]{36}$/i.test(row.threadId!) &&
        <a href={'codex://threads/' + encodeURIComponent(row.threadId!)}>{t('sessionCodex')} ↗</a>}
      {!selectable(row) ? <p>{t('sessionPending')}</p> : <fieldset disabled={busy}>
        <button type="button" onClick={() => show({ kind: 'rename', row })}>{t('sessionRename')}</button>
        {codex && <button type="button" onClick={() => act({ ...target(row), action: 'sync' })}>{t('sessionSync')}</button>}
        <button type="button" onClick={() => act({ ...target(row), action: row.archived ? 'restore' : 'archive' })}>
          {t(row.archived ? 'sessionRestore' : 'sessionLocalArchive')}</button>
        {codex && <button type="button" onClick={() => row.archived ? act({ ...target(row), action: 'nativeRestore' })
          : show({ kind: 'nativeArchive', row })}>{t(row.archived ? 'sessionNativeRestore' : 'sessionNativeArchive')}</button>}
        <button type="button" className="oct-sm-danger" disabled={!isSessionSafelyDeletable(row)}
          onClick={() => show({ kind: 'forget', items: [row], label: row.title })}>{t('sessionForget')}</button>
        {row.activeWorktree && <small>{t('sessionNoDelete')}</small>}
      </fieldset>}
    </div>}
    {row && dialog.kind === 'rename' && <form onSubmit={event => {
      event.preventDefault();
      if (title.trim()) act({ ...target(row), action: 'rename', title, native });
    }}>
      <label className="oct-search"><input value={title} maxLength={200} aria-label={heading}
        onChange={event => setTitle(event.currentTarget.value)} /></label>
      {codex && <label className="oct-discard-option"><input type="checkbox" aria-label={t('sessionNativeName')} checked={native}
        onChange={event => setNative(event.currentTarget.checked)}/>{t('sessionNativeName')}</label>}
      <div className="oct-modal-actions"><button type="button" onClick={close}>{t('localAgentsWorktreeCancel')}</button>
        <button disabled={busy || !title.trim()} type="submit">{heading}</button></div>
    </form>}
    {'items' in dialog && <>
      <div className="oct-sm-estimate">
        <strong>{t('sessionEstimate', { count: safe.length })}</strong>
        <span>{t('sessionDeleteSize', { size: formatBytes(sessionOverview(safe).recordBytes) })}</span>
        {safe.length < dialog.items.length && <span>{t('sessionProtected', { count: dialog.items.length - safe.length })}</span>}
      </div>
      <p>{t('sessionForgetHint')}</p>
    </>}
    {dialog.kind === 'nativeArchive' && <p>{t('sessionNativeHint')}</p>}
    {dialog.kind !== 'actions' && dialog.kind !== 'rename' && <div className="oct-modal-actions">
      <button type="button" disabled={busy} onClick={close}>{t('localAgentsWorktreeCancel')}</button>
      <button type="button" className="oct-danger" disabled={busy || ('items' in dialog && !safe.length)}
        onClick={() => {
          if (dialog.kind === 'nativeArchive') act({ action: 'nativeArchive', ...target(dialog.row) });
          else if (dialog.kind === 'forget') act({ action: 'forget', ...target(safe[0]!) });
          else act({ action: 'batchForget', targets: safe.map(target) });
        }}>{t(dialog.kind === 'nativeArchive' ? 'sessionNativeArchive' : 'octopusDeleteAction')}</button>
    </div>}
  </WorkbenchModal>;
}

function SessionItem({ row, run, mode, t, busy, checked, toggle, act, more, refresh, now }: {
  row: SessionRow; run: LocalAgentRunSnapshot | undefined; mode: GroupBy; t: Translate; busy: boolean;
  checked: boolean; toggle: (checked: boolean) => void; act: Act; more: () => void; refresh: () => void; now: number;
}) {
  const locale = t('language');
  const state = row.live ? 'ongoing' : row.phase === 'completed' ? 'done' : row.phase === 'failed' ? 'error' : 'stopped';
  const phase = phaseLabel(row.phase, t);
  const detail = [row.agent && formatLocalAgentLabel(row.agent), row.model,
    row.turns === 1 ? t('sessionOneTurn') : t('sessionTurns', { count: row.turns }),
    row.durationMs !== undefined && formatSessionDuration(row.durationMs, locale),
    row.totalTokens !== undefined && t('sessionTokens', { count: formatCompactTokens(row.totalTokens) }),
    mode !== 'project' && row.project && row.projectName, mode !== 'owner' && row.ownerTitle].filter(Boolean).join(' · ');
  const hint = !selectable(row) ? t('sessionPending') : row.activeWorktree ? t('sessionNoDelete') : undefined;
  const showMerge = !row.archived && selectable(row) && (row.activeWorktree || run?.worktree?.status === 'merged') &&
    row.owner && run?.turns === row.turns && run.sessionId === row.owner &&
    run.worktree?.branch === row.branch && run.worktree?.repoRoot === row.project;
  return <article className="oct-sm-row" data-selected={checked} data-run-id={row.runId}>
    <label title={hint} className="oct-sm-check"><input type="checkbox" aria-label={t('sessionSelectRow', { name: row.title })}
      title={hint} checked={checked} disabled={busy || !selectable(row)} onChange={e => toggle(e.currentTarget.checked)}/></label>
    <span className="oct-run-dot" data-state={state} title={phase} role="img" aria-label={phase}/>
    <div className="oct-sm-main">
      <div className="oct-sm-title">
        <button type="button" className="oct-session-open" title={t('sessionOpen') + ' · ' + row.title}
          onClick={() => act({ action: 'open', ...target(row) })} disabled={busy}>{row.title}</button>
        {(state === 'error' || state === 'stopped') && <span className="oct-sm-tag" data-tone={state}>{phase}</span>}
        {row.activeWorktree && <span className="oct-sm-tag" data-tone="worktree" title={t('sessionNoDelete')}>
          <WorkbenchIcon name="branch"/>{t('sessionWorktree')}</span>}
        {row.archived && <span className="oct-sm-tag">{t('sessionArchive')}</span>}
        {showMerge && <ManualMergeButton t={t} className="oct-session-merge" run={run} disabled={busy} onChange={refresh}/>}
      </div>
      <div className="oct-sm-detail">
        <span title={[detail, row.accountId, row.project].filter(Boolean).join(' · ')}>{detail}</span>
        {row.branch && <code title={row.branch}>{row.branch}</code>}
      </div>
    </div>
    <div className="oct-sm-size" data-large={row.recordBytes >= 10 * 1024 ** 2} title={t('sessionSize')}>
      {formatBytes(row.storageBytes)}
      {row.worktreeBytes !== undefined && <small title={t('sessionWorktreeSize', { size: formatBytes(row.worktreeBytes) })}>{t('sessionTreeHint')}</small>}
    </div>
    <time title={new Date(row.updatedAt).toLocaleString(locale)}>{formatCompactRelativeTime(row.updatedAt, now, locale)}</time>
    <button className="oct-icon-button oct-sm-more" type="button" disabled={busy} aria-haspopup="dialog"
      aria-label={t('sessionActions', { name: row.title })} title={t('sessionMore')} onClick={more}>⋯</button>
  </article>;
}

export function AgentSessions(props: Props) {
  const { t, runs, refresh, sessionsById } = props;
  const { rows, storage, act, busy, dialog, setDialog, message, notify, reload } = useSessions(props);
  const [query, setQuery] = React.useState('');
  const [agent, setAgent] = React.useState('');
  const [archived, setArchived] = React.useState(false);
  const [status, setStatus] = React.useState<SessionFilter>('all');
  const [mode, setMode] = React.useState<GroupBy>('owner');
  const [sortBy, setSortBy] = React.useState<SortBy>('updatedAt');
  const [sortDir, setSortDir] = React.useState<SortDir>('desc');
  const [expanded, setExpanded] = React.useState(new Map<string, boolean>());
  const [selection, setSelection] = React.useState(new Map<string, number>());
  const all = React.useMemo(() => sessionRows(rows, sessionsById, storage?.items, t), [rows, sessionsById, storage, t]);
  const overview = React.useMemo(() => sessionOverview(all), [all]);
  const filtered = !!(query.trim() || agent || status !== 'all');
  const [activeRows, archivedRows] = React.useMemo(() => [
    filterSessions(all, false, status, agent, query), filterSessions(all, true, status, agent, query),
  ] as const, [all, status, agent, query]);
  const visible = archived ? archivedRows : activeRows;
  const sections = React.useMemo(() => groupSessions(visible, mode, sortBy, sortDir), [visible, mode, sortBy, sortDir]);
  const recent = React.useMemo(() => new Set([...sections].sort((a, b) => b.latest - a.latest).slice(0, 3).map(g => g.key)), [sections]);
  const isOpen = (group: typeof sections[number]) => expanded.get(group.key) ?? (filtered || group.live || recent.has(group.key));
  const allOpen = sections.every(isOpen);
  const current = new Map(runs.map(run => [run.runId, run]));
  const selected = visible.filter(row => selectable(row) && selection.get(row.runId) === row.turns);
  const selectedStats = sessionOverview(selected);
  const protectedCount = selected.length - selectedStats.cleanable;
  const now = Date.now();

  React.useEffect(() => {
    setExpanded(new Map());
  }, [query, status, agent, archived, mode]);
  React.useEffect(() => {
    // Never silently transfer consent to another turn or a hidden session.
    if (selected.length !== selection.size) setSelection(new Map(selected.map(row => [row.runId, row.turns])));
  }, [visible, selection]);
  const toggle = (items: SessionRow[], checked: boolean) => {
    setSelection(prev => {
      const next = new Map(prev);
      for (const row of items) {
        if (!selectable(row)) continue;
        if (checked) next.set(row.runId, row.turns);
        else next.delete(row.runId);
      }
      return next;
    });
  };
  const quickSelect = (preset: Preset) => {
    const matches = selectPreset(visible, preset, Date.now());
    setSelection(new Map(matches.map(row => [row.runId, row.turns])));
    notify(matches.length ? '' : t('sessionNoPreset'));
  };
  const expandLabel = t(allOpen ? 'sessionCollapse' : 'sessionExpand');
  const directionLabel = t(sortDir === 'desc' ? 'sessionAscending' : 'sessionDescending');
  const cards = [
    { icon: 'layers', label: t('sessionTotal'), value: overview.total,
      detail: t('sessionBreakdown', { live: overview.live, done: overview.completed, failed: overview.failed }),
      click: () => { setStatus('all'); setQuery(''); setAgent(''); } },
    { icon: 'storage', label: t('sessionDisk'), value: formatBytes(overview.totalBytes),
      detail: storage ? t('sessionSplit', { records: formatBytes(overview.recordBytes), trees: formatBytes(overview.worktreeBytes) })
        : t('sessionRecords', { size: formatBytes(overview.recordBytes) }),
      click: () => openWorkbench('worktrees'), hint: t('sessionViewTrees') },
    { icon: 'clean', label: t('sessionCleanable'), value: overview.cleanable,
      detail: t('sessionReclaim', { size: formatBytes(overview.reclaimableBytes) }), click: () => setStatus('cleanable') },
    { icon: 'session', label: t('sessionOwners'), value: overview.mainSessions,
      detail: t('sessionOwnerStats', { count: overview.historical, trees: overview.activeWorktrees }),
      click: () => { setMode('owner'); setExpanded(new Map()); } },
  ] as const;
  return <section className="oct-sessions" aria-label={t('sessionTab')} aria-busy={busy}>
    <header className="oct-sm-head">
      <h2>{t('sessionHeading')}</h2>
      <button className="oct-sm-button" type="button" disabled={busy} onClick={reload}><WorkbenchIcon name="refresh"/>{t('sessionRefresh')}</button>
    </header>
    <div className="oct-sm-metrics">{cards.map(card =>
      <button key={card.icon} type="button" data-metric={card.icon} onClick={card.click} title={'hint' in card ? card.hint : undefined}>
        <span>{card.label}<WorkbenchIcon name={card.icon}/></span>
        <strong>{card.value}</strong>
        <small>{card.detail}</small>
      </button>)}</div>

    <div className="oct-sm-toolbar">
      <div className="oct-filters">{[false, true].map(saved => {
        const total = saved ? overview.archived : overview.total - overview.archived;
        const count = saved ? archivedRows.length : activeRows.length;
        return <button type="button" key={String(saved)} aria-pressed={archived === saved} onClick={() => setArchived(saved)}>
          {t(saved ? 'sessionArchive' : 'sessionActive')} <span>{filtered ? count + '/' : ''}{total}</span>
        </button>;
      })}</div>
      <label className="oct-search"><WorkbenchIcon name="search"/><input type="search" aria-label={t('sessionSearch')}
        placeholder={t('sessionSearch')} value={query} onChange={e => setQuery(e.currentTarget.value)}/>
        {query && <button type="button" aria-label={t('octopusClearSearch')} onClick={() => setQuery('')}>×</button>}</label>
      <OctopusSelect aria-label={t('sessionAll')} value={agent} onChange={setAgent}
        variant="inline" size="sm" searchable={false} options={[
          { value: '', label: t('sessionAll') },
          ...[...new Set(['codex', 'agy', 'opencode', ...rows.flatMap(row => row.agent ? [row.agent] : [])])]
            .map(id => ({ value: id, label: formatLocalAgentLabel(id) })),
        ]}/>
      <div className="oct-filters" role="group" aria-label={t('sessionGroupBy')}>
        {(Object.keys(groups) as GroupBy[]).map(key => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => setMode(key)}>{t(groups[key])}</button>)}
      </div>
    </div>
    <div className="oct-sm-toolbar">
      <div className="oct-sm-pills" role="group" aria-label={t('sessionStatus')}>
        {(Object.keys(filters) as SessionFilter[]).map(key => <button key={key} type="button"
          aria-pressed={status === key} onClick={() => setStatus(key)}>{t(filters[key])}</button>)}
      </div>
      <div className="oct-sm-tools">
        <OctopusSelect aria-label={t('sessionSort')} variant="compact" size="sm" searchable={false}
          options={Object.entries(sorts).map(([value, key]) => ({ value, label: t(key) }))}
          value={sortBy} onChange={value => setSortBy(value as SortBy)}/>
        <button className="oct-icon-button" type="button" title={directionLabel} aria-label={directionLabel}
          onClick={() => setSortDir(sortDir === 'desc' ? 'asc' : 'desc')}>{sortDir === 'desc' ? '↓' : '↑'}</button>
        <OctopusSelect aria-label={t('sessionSelect')} variant="inline" size="sm" align="end" searchable={false}
          disabled={busy || !visible.length} minMenuWidth={220} value="" placeholder={t('sessionSelect')}
          options={Object.entries(presets).map(([value, key]) => ({ value, label: t(key) }))}
          onChange={value => quickSelect(value as Preset)}/>
        {mode !== 'flat' && <button className="oct-icon-button" type="button" title={expandLabel} aria-label={expandLabel}
          disabled={!sections.length} onClick={() => setExpanded(new Map(sections.map(group => [group.key, !allOpen])))}>
          <WorkbenchIcon name={allOpen ? 'collapse' : 'expand'}/></button>}
      </div>
    </div>

    <div role="status" className="oct-sm-notice">{busy ? t('sessionBusy') : message}</div>
    {selected.length > 0 && <div className="oct-sm-bulk">
      <strong>{t('sessionSelected', { count: selected.length })}</strong>
      <span>{selectedStats.cleanable ? t('sessionEligible', { count: selectedStats.cleanable, size: formatBytes(selectedStats.reclaimableBytes) })
        : t('sessionNoDelete')}{!!protectedCount && ' · ' + t('sessionProtected', { count: protectedCount })}</span>
      <button className="oct-sm-button" type="button" disabled={busy}
        onClick={() => act({ action: archived ? 'batchRestore' : 'batchArchive', targets: selected.map(target) })}>
        {t(archived ? 'sessionBatchRestore' : 'sessionBatchArchive')}</button>
      <button type="button" className="oct-sm-button oct-sm-danger" disabled={busy || !selectedStats.cleanable}
        title={!selectedStats.cleanable ? t('sessionNoDelete') : undefined}
        onClick={() => setDialog({ kind: 'batchForget', items: selected })}>
        <WorkbenchIcon name="trash"/>{t('sessionBatchForget')}</button>
      <button type="button" className="oct-icon-button" title={t('sessionDeselect')} aria-label={t('sessionDeselect')}
        onClick={() => setSelection(new Map())}>×</button>
    </div>}

    {!sections.length && !busy && <p className="oct-empty">{t('sessionEmpty')}</p>}
    {sections.map(group => {
      const choices = group.items.filter(selectable);
      const count = choices.filter(row => selection.get(row.runId) === row.turns).length;
      const open = mode === 'flat' || isOpen(group);
      return <section key={group.key} className="oct-sm-group">
        {mode !== 'flat' && <header>
          <label className="oct-sm-check"><input type="checkbox" aria-label={t('sessionSelectGroup', { name: group.title })}
            ref={el => { if (el) el.indeterminate = count > 0 && count < choices.length; }}
            checked={count > 0 && count === choices.length} disabled={busy || !choices.length}
            onChange={e => toggle(choices, e.currentTarget.checked)}/></label>
          <button type="button" className="oct-sm-group-toggle" aria-expanded={open}
            onClick={() => setExpanded(prev => new Map(prev).set(group.key, !open))}>
            <span className="oct-chevron" data-expanded={open}><WorkbenchIcon name="chevron"/></span>
            <strong title={group.title}>{group.title}</strong>
            {(group.historical || group.direct) && <span className="oct-sm-tag">{t(group.direct ? 'sessionDirectTag' : 'sessionPastTag')}</span>}
            <span className="oct-sm-count">{group.items.length}</span>
            {group.project && <span className="oct-sm-path" title={group.project}>{group.project}</span>}
          </button>
          <span>{formatBytes(group.recordBytes)}</span>
          <time title={new Date(group.latest).toLocaleString(t('language'))}>{formatCompactRelativeTime(group.latest, now, t('language'))}</time>
          {!!group.cleanable && <button className="oct-sm-clean" type="button" disabled={busy}
            onClick={() => setDialog({ kind: 'batchForget', items: group.items, label: group.title })}>
            {t('sessionCleanGroup')} · {group.cleanable}</button>}
        </header>}
        {open && group.items.map(row => <SessionItem key={row.runId} row={row} t={t} now={now} mode={mode}
          run={current.get(row.runId)} busy={busy} checked={selection.get(row.runId) === row.turns && selectable(row)}
          toggle={checked => toggle([row], checked)} act={act} more={() => setDialog({ kind: 'actions', row })} refresh={refresh}/>)}
      </section>;
    })}
    {dialog && <SessionDialog key={dialog.kind} dialog={dialog} show={setDialog} close={() => { if (!busy) setDialog(undefined); }}
      act={act} t={t} busy={busy}/>}
  </section>;
}
