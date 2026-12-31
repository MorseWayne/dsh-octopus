import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import { matchingOwners, type HostSearch } from './session-search.ts';
import * as React from 'react';
import { isSessionSafelyDeletable, sessionSummary, type SessionBatchSkipReason, type SessionBatchResult, type SessionSummary, type NativePending, type NativeCleanupSummary } from '../core/agent-sessions.ts';
import type { LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import type { LocalAgentsConfig, NativeCleanup } from '../core/local-agents.ts';
import { sessionRequest, type createWorktreeStorageView } from './local-agent-runs-client.ts';
import { openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { ManualMergeButton } from './ManualMerge.tsx';
import { NativeCleanupSelect } from './NativeCleanupSelect.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import { WorkbenchIcon, WorkbenchModal } from './WorkbenchControls.tsx';
import { phaseLabel } from './octopus-labels.ts';
import { formatCompactRelativeTime, type WorkbenchSessions } from './workbench-grouping.ts';
import type { Translate } from './settings-copy.ts';
import { ForceDeleteView } from './ForceDeleteView.tsx';
import { isForceDeleteCandidate, isRegularBatchAction, type RegularSessionAction } from './agent-sessions-force-contract.ts';
import {
  filterSessions, formatBytes, formatCompactTokens, formatSessionDuration, groupSessions, selectPreset, sessionOverview, sessionRows,
  type GroupBy, type Preset, type SessionFilter, type SessionRow, type SortBy, type SortDir,
} from './agent-sessions-model.ts';

type Props = {
  search?: HostSearch | undefined;
  t: Translate; runs: readonly LocalAgentRunSnapshot[]; refresh: () => void;
  localAgentsConfig?: LocalAgentsConfig | undefined;
  sessionsById?: WorkbenchSessions | undefined;
  storageView?: Pick<ReturnType<typeof createWorktreeStorageView>, 'cached' | 'sizes'> | undefined;
};
type Dialog = { kind: 'actions' | 'rename' | 'nativeArchive'; row: SessionRow }
  | { kind: 'forget' | 'batchForget'; items: SessionRow[]; label?: string };
type Act = (input: RegularSessionAction) => void;
const groups = { owner: 'sessionOwnerMode', project: 'sessionProjectMode', flat: 'sessionFlat' } as const;
const sorts = { updatedAt: 'sessionUpdated', createdAt: 'sessionCreated', storageBytes: 'sessionSize', turns: 'sessionTurnCount' } as const;
const filters = { all: 'octopusAll', live: 'octopusRunning', completed: 'localAgentsPhaseCompleted',
  failed: 'sessionInactive', worktree: 'sessionWorktree', cleanable: 'sessionCleanable', attention: 'sessionAttention' } as const;
const presets = { cleanable: 'sessionAllSafe', withWorktree: 'sessionAllTrees',
  older7d: 'sessionWeek', older30d: 'sessionMonth', failed: 'sessionInactive', orphanOwners: 'sessionPastOnly' } as const;
const target = (row: SessionRow) => ({ runId: row.runId, turn: row.turns });
const forgetDialog = (row: SessionRow): Dialog => ({ kind: 'forget', items: [row], label: row.title });

const cleanupLabels = {
  archived: 'sessionNativeArchived', deleted: 'sessionNativeDeleted', skipped: 'sessionNativeSkipped',
  unsupported: 'sessionNativeUnsupported', failed: 'sessionNativeCleanupFailed',
} as const;
const cleanupCounts = Object.keys(cleanupLabels) as (keyof NativeCleanupSummary)[];

function nativeReceipt(t: Translate, summary?: NativeCleanupSummary) {
  return summary ? cleanupCounts.filter(key => summary[key] > 0)
    .map(key => t(cleanupLabels[key], { count: summary[key] })) : [];
}

const skipLabels = {
  pending: 'sessionPendingReason', active_worktree: 'sessionReviewTree', busy: 'sessionOccupied', stale: 'sessionFailed',
  missing: 'sessionMissing', unreadable: 'sessionUnreadable', worktree_failed: 'sessionTreeFailed',
  live: 'sessionStopFailed', recovery: 'sessionRecovery',
} as const satisfies Record<SessionBatchSkipReason, string>;

function failureLabel(t: Translate, code: string) {
  if (code === 'native_unavailable') return t('sessionNativeFailed');
  return Object.hasOwn(skipLabels, code) ? t(skipLabels[code as SessionBatchSkipReason]) : t('sessionFailed');
}

function Skipped({ items, t }: { items: SessionBatchResult['skipped']; t: Translate }) {
  return items.length ? <details className="oct-session-skips">
    <summary>{t('sessionSkipped', { count: items.length })}</summary>
    {items.map(item => <p key={item.runId}><code>{item.runId}</code> · {failureLabel(t, item.reason)}</p>)}
  </details> : null;
}

function receipt(t: Translate, batch: SessionBatchResult) {
  const parts = [t(batch.action === 'batchForget' ? 'sessionDeletedCount' :
    batch.action === 'batchArchive' ? 'sessionArchivedCount' : 'sessionRestoredCount', { count: batch.succeeded })];
  if (batch.freedWorktrees) parts.push(t('sessionFreedTrees', { count: batch.freedWorktrees }));
  if (batch.action === 'batchForget') parts.push(t('sessionFreed', { size: formatBytes(batch.freedBytes) }));
  if (batch.skipped.length) parts.push(t('sessionSkipped', { count: batch.skipped.length }));
  const failures = batch.skipped.filter(item => item.reason === 'worktree_failed').length;
  if (failures) parts.push(t('sessionTreeFailures', { count: failures }));
  return [...parts, ...nativeReceipt(t, batch.nativeCleanup)].join(' · ');
}

function useSessions({ runs, refresh, t, storageView }: Props, initialDialog?: Dialog) {
  const [rows, setRows] = React.useState(() => runs.map(sessionSummary));
  const [storage, setStorage] = React.useState<{ items: { runId?: string; sizeBytes: number }[] } | undefined>(() => storageView?.cached());
  const [revision, reload] = React.useState(0);
  const [dialog, setDialog] = React.useState<Dialog | undefined>(initialDialog);
  const [pendingNative, setPendingNative] = React.useState<NativePending[]>([]);
  const [skipped, setSkipped] = React.useState<SessionBatchResult['skipped']>([]);
  const [message, notify] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef<AbortController | null>(null);
  const dialogLocked = React.useRef(false);
  const setDialogLocked = React.useCallback((locked: boolean) => {
    dialogLocked.current = locked;
  }, []);
  const applyForceSessions = React.useCallback((sessions: SessionSummary[]) => {
    setRows(sessions);
  }, []);
  const finishForceDelete = React.useCallback((sessions: SessionSummary[], deletedIds: ReadonlySet<string>, summaryText: string) => {
    setRows(sessions);
    const selected = workbenchNavigation.snapshot().selectedRunId;
    if (selected && deletedIds.has(selected)) selectWorkbenchRun();
    notify(summaryText);
    setSkipped([]);
    reload(n => n + 1);
    refresh();
  }, [refresh]);
  React.useEffect(() => {
    if (!storageView) return;
    let active = true;
    void storageView.sizes().then(result => {
      if (active) setStorage(result);
    });
    return () => { active = false; };
  }, [storageView, revision]);

  const act = React.useCallback(async (input: RegularSessionAction) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    if (input.action !== 'list') { notify(''); setSkipped([]); }
    let batch: SessionBatchResult | undefined;
    try {
      // The route accepts at most 500 targets for regular batch actions. Keep the
      // original turn on every chunk and apply each receipt immediately, even if a
      // later request fails. Force-delete actions are narrowed out and chunked separately.
      const batchInput = isRegularBatchAction(input) ? input : undefined;
      const length = batchInput ? batchInput.targets.length : 1;
      for (let offset = 0; offset < length; offset += 500) {
        const request: RegularSessionAction = batchInput
          ? { ...batchInput, targets: batchInput.targets.slice(offset, offset + 500) }
          : input;
        const result = await sessionRequest(request, controller.signal);
        if (controller.signal.aborted) return;
        setRows(result.sessions);
        if (request.action === 'list' || 'id' in request || result.pendingNative) setPendingNative(result.pendingNative ?? []);
        if ('id' in request) {
          notify(nativeReceipt(t, result.nativeCleanup).join(' · ') || t('sessionSaved'));
          return;
        }
        if (request.action === 'list') {
          // Close a stale normal confirmation instead of applying it to a new turn.
          // Force-delete mode stays open so it can mark its preflight stale or show results.
          if (!dialogLocked.current) {
            setDialog(previous => {
              if (!previous) return previous;
              const latest = new Map(result.sessions.map(item => [item.runId, item]));
              const items = 'items' in previous ? previous.items : [previous.row];
              return items.every(item => {
                const next = latest.get(item.runId);
                return next && next.threadId === item.threadId && next.agent === item.agent && next.accountId === item.accountId &&
                  (next.nativeStorage ?? 'shared') === (item.nativeStorage ?? 'shared') && next.turns === item.turns && next.archived === item.archived &&
                  next.live === item.live && next.pending === item.pending && next.activeWorktree === item.activeWorktree &&
                  next.recovery === item.recovery && next.outstanding === item.outstanding && next.ownerState === item.ownerState && next.worktreeStatus === item.worktreeStatus && next.branch === item.branch;
              }) ? previous : undefined;
            });
          }
          return;
        }
        if (request.action === 'open') { openWorkbench('tasks', request.runId); return; }
        const selected = workbenchNavigation.snapshot().selectedRunId;
        if (isRegularBatchAction(request)) {
          const part = result.batch;
          if (!part) throw new Error('session_unavailable');
          batch ??= { action: part.action, requested: 0, succeeded: 0, skipped: [], freedBytes: 0 };
          batch.requested += part.requested;
          batch.succeeded += part.succeeded;
          batch.freedBytes += part.freedBytes;
          batch.freedWorktrees = (batch.freedWorktrees ?? 0) + (part.freedWorktrees ?? 0);
          batch.skipped.push(...part.skipped);
          // The backend can expose the same receipt at both levels. Count each chunk once.
          const cleanup = part.nativeCleanup ?? result.nativeCleanup;
          if (cleanup) {
            batch.nativeCleanup ??= { archived: 0, deleted: 0, skipped: 0, unsupported: 0, failed: 0 };
            for (const key of cleanupCounts) batch.nativeCleanup[key] += cleanup[key] ?? 0;
          }
          if (part.action !== 'batchRestore' && request.targets.some(item => item.runId === selected) &&
              !part.skipped.some(item => item.runId === selected)) selectWorkbenchRun();
        } else {
          if (selected === request.runId && ['forget', 'archive', 'nativeArchive'].includes(request.action)) selectWorkbenchRun();
          if (request.action === 'forget') {
            const local = t(result.freedWorktree ? 'sessionDeletedTree' : 'sessionDeleted');
            notify([local, ...nativeReceipt(t, result.nativeCleanup)].join(' · '));
          } else if (request.action === 'stop') notify(t('sessionStopped'));
          else notify(t(result.native === 'imported' ? 'sessionImported' : result.native === 'named' ? 'sessionSynced' : 'sessionSaved'));
        }
      }
      if (batch) notify(receipt(t, batch));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (!controller.signal.aborted) notify((batch ? receipt(t, batch) + ' · ' : '') +
        failureLabel(t, code));
    } finally {
      if (batch) setSkipped(batch.skipped);
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
        if (input.action === 'forget' || input.action === 'batchForget') reload(n => n + 1);
        if (input.action !== 'list') { dialogLocked.current = false; setDialog(undefined); refresh(); }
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
  return { rows, storage, skipped, pendingNative, dialog, setDialog, message, notify, busy, act,
    applyForceSessions, finishForceDelete, setDialogLocked,
    refreshList: () => { refresh(); void act({ action: 'list' }); },
    reload: () => { notify(''); reload(n => n + 1); refresh(); void act({ action: 'list' }); } };
}

function SessionDialog({
  dialog, show, close, act, t, busy, defaultCleanup, allowForceDelete = false,
  liveRows = [], onForceSessions, onForceDone, onForceLock, onForceRefreshOnly,
}: {
  defaultCleanup: NativeCleanup;
  dialog: Dialog; show: (dialog: Dialog) => void; close: () => void; act: Act; t: Translate; busy: boolean;
  allowForceDelete?: boolean;
  liveRows?: readonly SessionSummary[];
  onForceSessions?: (sessions: SessionSummary[]) => void;
  onForceDone?: (sessions: SessionSummary[], deletedIds: ReadonlySet<string>, summaryText: string) => void;
  onForceLock?: (locked: boolean) => void;
  onForceRefreshOnly?: () => void;
}) {
  const row = 'row' in dialog ? dialog.row : undefined;
  const codex = row?.agent === 'codex' && !!row.threadId;
  const [title, setTitle] = React.useState(row?.title ?? '');
  const [native, setNative] = React.useState(codex);
  const [nativeCleanup, setNativeCleanup] = React.useState<NativeCleanup>('none');
  const [copied, setCopied] = React.useState('');
  const [forceStage, setForceStage] = React.useState<'normal' | 'preview' | 'result'>('normal');
  const [forceSubmitting, setForceSubmitting] = React.useState(false);

  const onForceLockRef = React.useRef(onForceLock);
  onForceLockRef.current = onForceLock;
  React.useEffect(() => () => { onForceLockRef.current?.(false); }, []);

  const items = 'items' in dialog ? dialog.items : [];
  const stats = sessionOverview(items);
  const itemsToDelete = items.filter(isSessionSafelyDeletable);
  const deletableStats = sessionOverview(itemsToDelete);
  const protectedItems = items.filter(item => !isSessionSafelyDeletable(item));
  const forceCandidates = items.filter(isForceDeleteCandidate);
  const canOfferForceDelete = allowForceDelete && 'items' in dialog && forceCandidates.length > 0;
  const linked = itemsToDelete.some(item => item.threadId && (item.agent === 'codex' || item.agent === 'agy'));
  const deletion = { force: false, nativeCleanup: linked ? nativeCleanup : 'none' } as const;
  const label = 'items' in dialog ? dialog.label : dialog.row.title;

  const safeClose = React.useCallback(() => {
    if (busy || forceSubmitting) return;
    onForceLock?.(false);
    close();
  }, [busy, close, forceSubmitting, onForceLock]);

  const handleForceSessions = React.useCallback((sessions: SessionSummary[]) => {
    onForceSessions?.(sessions);
  }, [onForceSessions]);

  const handleForceDone = React.useCallback((sessions: SessionSummary[], deletedIds: ReadonlySet<string>, summaryText: string) => {
    onForceDone?.(sessions, deletedIds, summaryText);
  }, [onForceDone]);

  const handleForceRefreshOnly = React.useCallback(() => {
    onForceRefreshOnly?.();
  }, [onForceRefreshOnly]);

  const handleOpenWorktrees = React.useCallback((runId: string) => {
    safeClose();
    openWorkbench('worktrees', runId);
  }, [safeClose]);

  const enterForceMode = () => {
    if (busy || forceSubmitting || !canOfferForceDelete) return;
    onForceLock?.(true);
    setForceStage('preview');
  };

  const leaveForceMode = React.useCallback(() => {
    if (busy || forceSubmitting) return;
    onForceLock?.(false);
    setForceStage('normal');
  }, [busy, forceSubmitting, onForceLock]);

  const heading = forceStage === 'preview'
    ? t(dialog.kind === 'forget' ? 'sessionForceHeadingOne' : 'sessionForceHeading')
    : forceStage === 'result'
    ? t('sessionForceResultHeading')
    : t(dialog.kind === 'actions' ? 'sessionMore' : dialog.kind === 'rename' ? 'sessionRename'
      : dialog.kind === 'nativeArchive' ? 'sessionNativeArchive' : dialog.kind === 'forget' ? 'sessionConfirmOne' : 'sessionConfirm');
  const copy = async (id: string) => {
    try { await navigator.clipboard.writeText(id); setCopied(t('sessionCopied')); }
    catch { setCopied(t('sessionCopyFailed')); }
  };

  return <WorkbenchModal title={heading} close={safeClose}>
    <div className="oct-modal-head"><h2>{heading}</h2>
      <button type="button" className="oct-icon-button" aria-label={t('octopusClose')} disabled={busy || forceSubmitting} onClick={safeClose}>×</button>
    </div>
    {label && dialog.kind !== 'rename' && forceStage === 'normal' && <strong className="oct-sm-subject">{label}</strong>}
    {row && dialog.kind === 'actions' && <div className="oct-sm-actions">
      <div><code>{row.runId}</code><button type="button" onClick={() => void copy(row.runId)}>{t('sessionCopyRun')}</button></div>
      {row.threadId && <div><code aria-label={t('sessionIdLabel')}>{row.threadId}</code>
        <button type="button" onClick={() => void copy(row.threadId!)}>{t('sessionCopy')}</button></div>}
      {copied && <span role="status">{copied}</span>}
      {codex && !row.accountId && row.nativeStorage !== 'isolated' && /^[a-f0-9-]{36}$/i.test(row.threadId!) &&
        <a href={'codex://threads/' + encodeURIComponent(row.threadId!)}>{t('sessionCodex')} ↗</a>}
      {row.live || row.pending ? <p>{t('sessionPending')}</p> : <fieldset disabled={busy}>
        <button type="button" onClick={() => show({ kind: 'rename', row })}>{t('sessionRename')}</button>
        {codex && <button type="button" onClick={() => act({ ...target(row), action: 'sync' })}>{t('sessionSync')}</button>}
        <button type="button" onClick={() => act({ ...target(row), action: row.archived ? 'restore' : 'archive' })}>
          {t(row.archived ? 'sessionRestore' : 'sessionLocalArchive')}</button>
        {codex && <button type="button" onClick={() => row.archived ? act({ ...target(row), action: 'nativeRestore' })
          : show({ kind: 'nativeArchive', row })}>{t(row.archived ? 'sessionNativeRestore' : 'sessionNativeArchive')}</button>}
      </fieldset>}
      <button type="button" className="oct-sm-danger" disabled={busy}
        onClick={() => show(forgetDialog(row))}>{t('sessionForget')}</button>
    </div>}
    {row && dialog.kind === 'rename' && <form onSubmit={event => {
      event.preventDefault();
      if (title.trim()) act({ ...target(row), action: 'rename', title, native });
    }}>
      <label className="oct-search"><input value={title} maxLength={200} aria-label={heading}
        onChange={event => setTitle(event.currentTarget.value)} /></label>
      {codex && <label className="oct-discard-option"><input type="checkbox" aria-label={t('sessionNativeName')} checked={native}
        onChange={event => setNative(event.currentTarget.checked)}/>{t('sessionNativeName')}</label>}
      <div className="oct-modal-actions"><button type="button" onClick={safeClose}>{t('localAgentsWorktreeCancel')}</button>
        <button disabled={busy || !title.trim()} type="submit">{heading}</button></div>
    </form>}
    {'items' in dialog && forceStage === 'normal' && <>
      {itemsToDelete.length > 0 ? <>
        <div className="oct-sm-estimate" aria-live="polite">
          <strong>{t('sessionEstimate', { count: itemsToDelete.length })}</strong>
          <span>{t('sessionDeleteSize', { size: formatBytes(stats.reclaimableBytes) })}</span>
          {protectedItems.length > 0 && <span>{t('sessionProtected', { count: protectedItems.length })}</span>}
        </div>
        <p>{t('sessionForgetHint')}</p>
      </> : <div className="oct-sm-estimate oct-sm-blocked" aria-live="polite">
        <strong>{t('sessionNoSafeDelete')}</strong>
        {protectedItems.length > 0 && <span>{t('sessionProtected', { count: protectedItems.length })}</span>}
        <p>{t(canOfferForceDelete ? 'sessionNoSafeForceHint' : 'sessionNoSafeOnlyBlockedHint')}</p>
      </div>}
      <div className="oct-cleanup-preview">
        {items.map(item => <div key={item.runId}>
          <div><strong>{item.title}</strong>
            {item.branch && <code>{item.branch}</code>}
            {item.threadId && <small>{[item.agent, item.accountId, item.nativeStorage].filter(Boolean).join(' · ')}</small>}
          </div>
          <span data-delete={isSessionSafelyDeletable(item)}>{t(item.live ? 'sessionRunningReason' : item.recovery ? 'sessionRecovery' :
            item.outstanding ? 'sessionOutstanding' : item.pending ? 'sessionPendingReason' : item.activeWorktree ? 'sessionReviewTree' : 'sessionLocalOnly')}</span>
          {item.live && <button type="button" disabled={busy}
            onClick={() => act({ ...target(item), action: 'stop' })}>{t('sessionStopOnly')}</button>}
          {!item.live && (item.outstanding || item.pending || item.recovery || item.activeWorktree) &&
            <button type="button" disabled={busy} onClick={() => act({ ...target(item), action: 'open' })}>{t('wtOpenRun')}</button>}
        </div>)}
      </div>
      {deletableStats.worktrees > 0 && <p className="oct-keep">{t('sessionKeepTrees')} <button type="button" disabled={busy}
        onClick={() => { safeClose(); openWorkbench('worktrees', items.length === 1 ? items[0]?.runId : undefined); }}>
        {t('sessionViewTrees')}</button></p>}
      {itemsToDelete.length === 0 && stats.worktrees > 0 && <p className="oct-keep"><button type="button" disabled={busy}
        onClick={() => { safeClose(); openWorkbench('worktrees', items.length === 1 ? items[0]?.runId : undefined); }}>
        {t('sessionViewTrees')}</button></p>}
      {linked && <>
        <NativeCleanupSelect t={t} value={nativeCleanup} onChange={setNativeCleanup} disabled={busy}/>
        {nativeCleanup === 'none' && defaultCleanup !== 'none' &&
          <button type="button" disabled={busy} className="oct-cleanup-preference" onClick={() => setNativeCleanup(defaultCleanup)}>
            {t('sessionUsePreference')} · {t(defaultCleanup === 'archive' ? 'sessionCleanupArchive' : 'sessionCleanupDelete')}
          </button>}
      </>}
      <p className="oct-sm-owner-note">{t('sessionOwnerSafeHint')}</p>
    </>}
    {'items' in dialog && forceStage !== 'normal' && <ForceDeleteView
      items={items} liveRows={liveRows} t={t}
      onBack={leaveForceMode} onClose={safeClose}
      onSessions={handleForceSessions} onDone={handleForceDone}
      onRefreshOnly={handleForceRefreshOnly}
      onBusyChange={setForceSubmitting} onStageChange={setForceStage}
      onOpenWorktrees={handleOpenWorktrees}/>}
    {dialog.kind === 'nativeArchive' && <p>{t('sessionNativeHint')}</p>}
    {dialog.kind !== 'actions' && dialog.kind !== 'rename' && forceStage === 'normal' && <div className="oct-modal-actions">
      <button type="button" disabled={busy} onClick={safeClose}>{t('localAgentsWorktreeCancel')}</button>
      {canOfferForceDelete && <button type="button" className="oct-force-trigger" disabled={busy}
        onClick={enterForceMode}>{t('sessionForceEntry')}</button>}
      {(dialog.kind === 'nativeArchive' || itemsToDelete.length > 0) && <button type="button" className="oct-danger" disabled={busy}
        onClick={() => {
          if (dialog.kind === 'nativeArchive') act({ action: 'nativeArchive', ...target(dialog.row) });
          else if (dialog.kind === 'forget') act({ action: 'forget', ...target(itemsToDelete[0]!), ...deletion });
          else act({ action: 'batchForget', targets: itemsToDelete.map(target), ...deletion });
        }}>{t(dialog.kind === 'nativeArchive' ? 'sessionNativeArchive' : 'octopusDeleteAction')}</button>}
    </div>}
  </WorkbenchModal>;
}

// Both surfaces submit the same immutable run/turn selection through the
// sessions route. Never substitute a newer turn during confirmation.
export function WorkbenchDeleteDialog({ targets, group, close, ...props }: Props & {
  targets: readonly LocalAgentRunSnapshot[]; group: boolean; close(): void;
}) {
  const { t } = props;
  const [initial] = React.useState<Dialog>(() => {
    const items = sessionRows(targets.map(sessionSummary), props.sessionsById, props.storageView?.cached()?.items, t);
    return { kind: group ? 'batchForget' : 'forget', items };
  });
  const { rows, dialog, busy, act, message, skipped, applyForceSessions, finishForceDelete, setDialogLocked, refreshList } = useSessions(props, initial);
  if (!dialog) return <WorkbenchModal title={t('sessionResult')} close={close}>
    <p role="status">{message || t('sessionFailed')}</p>
    <Skipped items={skipped} t={t}/>
    <div className="oct-modal-actions"><button type="button" onClick={close}>{t('octopusClose')}</button></div>
  </WorkbenchModal>;
  return <SessionDialog dialog={dialog} t={t} busy={busy} close={() => { if (!busy) close(); }}
    show={() => {}} defaultCleanup={props.localAgentsConfig?.nativeCleanupOnForget ?? 'archive'}
    allowForceDelete={!group} liveRows={rows} onForceSessions={applyForceSessions}
    onForceDone={finishForceDelete} onForceLock={setDialogLocked} onForceRefreshOnly={refreshList}
    act={input => {
      if (input.action === 'open') { close(); openWorkbench('tasks', input.runId); return; }
      void act(input.action === 'batchForget' ? { ...input, onlySettled: true } : input);
    }}/>;
}

function SessionItem({ row, run, mode, t, busy, checked, toggle, act, show, refresh, now }: {
  row: SessionRow; run: LocalAgentRunSnapshot | undefined; mode: GroupBy; t: Translate; busy: boolean;
  checked: boolean; toggle: (checked: boolean) => void; act: Act; show: (dialog: Dialog) => void; refresh: () => void; now: number;
}) {
  const locale = t('language');
  const state = row.live ? 'ongoing' : row.phase === 'completed' ? 'done' : row.phase === 'failed' ? 'error' : 'stopped';
  const phase = phaseLabel(row.phase, t);
  const detail = [row.agent && agentName(row.agent), row.model,
    row.turns === 1 ? t('sessionOneTurn') : t('sessionTurns', { count: row.turns }),
    row.durationMs !== undefined && formatSessionDuration(row.durationMs, locale),
    row.totalTokens !== undefined && t('sessionTokens', { count: formatCompactTokens(row.totalTokens) }),
    mode !== 'project' && row.project && row.projectName, mode !== 'owner' && row.ownerTitle].filter(Boolean).join(' · ');
  const showMerge = !row.archived && !row.live && !row.pending && (row.activeWorktree || run?.worktree?.status === 'merged') &&
    row.owner && run?.turns === row.turns && run.sessionId === row.owner &&
    run.worktree?.branch === row.branch && run.worktree?.repoRoot === row.project;
  return <article className="oct-sm-row" data-selected={checked} data-run-id={row.runId}>
    <label className="oct-sm-check"><input type="checkbox" aria-label={t('sessionSelectRow', { name: row.title })}
      checked={checked} disabled={busy} onChange={e => toggle(e.currentTarget.checked)}/></label>
    <span className="oct-run-dot" data-state={state} title={phase} role="img" aria-label={phase}/>
    <div className="oct-sm-main">
      <div className="oct-sm-title">
        <button type="button" className="oct-session-open" title={t('sessionOpen') + ' · ' + row.title}
          onClick={() => act({ action: 'open', ...target(row) })} disabled={busy}>{row.title}</button>
        {(state === 'error' || state === 'stopped') && <span className="oct-sm-tag" data-tone={state}>{phase}</span>}
        {row.activeWorktree && <span className="oct-sm-tag" data-tone="worktree">
          <WorkbenchIcon name="branch"/>{t('sessionWorktree')}</span>}
        {row.nativeStorage === 'isolated' && <span className="oct-sm-tag" data-tone="isolated">{t('sessionIsolated')}</span>}
        {row.ownerState && <span className="oct-sm-tag">{t(row.ownerState === 'owner_deleted' ? 'sessionOwnerDeleted'
          : row.ownerState === 'owner_archived' ? 'sessionOwnerArchived' : 'sessionOwnerUnavailable')}</span>}
        {row.archived && <span className="oct-sm-tag">{t('sessionArchive')}</span>}
        {showMerge && <ManualMergeButton t={t} className="oct-session-merge" run={run} disabled={busy} onChange={refresh}/>}
      </div>
      <div className="oct-sm-detail">
        <AgentIcon id={row.agent}/>
        <span title={[detail, row.accountId, row.project].filter(Boolean).join(' · ')}>{detail}</span>
        {row.branch && <button className="oct-session-ref" type="button" title={t('sessionViewTrees')}
          disabled={busy} onClick={() => openWorkbench('worktrees', row.runId)}><code>{row.branch}</code></button>}
      </div>
    </div>
    <div className="oct-sm-size" data-large={row.recordBytes >= 10 * 1024 ** 2} title={t('sessionSize')}>
      {formatBytes(row.storageBytes)}
      {row.worktreeBytes !== undefined && <small title={t('sessionWorktreeSize', { size: formatBytes(row.worktreeBytes) })}>{t('sessionTreeHint')}</small>}
    </div>
    <time title={new Date(row.updatedAt).toLocaleString(locale)}>{formatCompactRelativeTime(row.updatedAt, now, locale)}</time>
    <button className="oct-icon-button oct-sm-row-delete" type="button" disabled={busy} aria-haspopup="dialog"
      aria-label={t('sessionDeleteRow', { name: row.title })} title={t('sessionForget')}
      onClick={() => show(forgetDialog(row))}><WorkbenchIcon name="trash"/></button>
    <button className="oct-icon-button oct-sm-more" type="button" disabled={busy} aria-haspopup="dialog"
      aria-label={t('sessionActions', { name: row.title })} title={t('sessionMore')} onClick={() => show({ kind: 'actions', row })}>⋯</button>
  </article>;
}

export function AgentSessions(props: Props) {
  const { t, runs, refresh, sessionsById, localAgentsConfig } = props;
  const isolatedCodex = (localAgentsConfig?.codexSessionStorage ?? 'isolated') === 'isolated';
  const { rows, storage, act, busy, dialog, setDialog, message, notify, reload, skipped, pendingNative,
    applyForceSessions, finishForceDelete, setDialogLocked, refreshList } = useSessions(props);
  const [query, setQuery] = React.useState('');
  const [includeHost, setIncludeHost] = React.useState(false);
  const [matches, setMatches] = React.useState<{ text: string; search: HostSearch; ids?: Set<string>; complete?: boolean }>();
  const zh = t('language') === 'zh';
  const search = props.search;
  const text = includeHost && search ? query.trim() : '';
  const result = text && matches && matches.search === search && matches.text === text ? matches : undefined;
  React.useEffect(() => {
    setMatches(undefined);
    if (!text || !search || text.length > 500) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void matchingOwners(search, text, controller.signal).then(page => {
        if (!controller.signal.aborted) setMatches({ text, search, ...page });
      }, () => {
        if (!controller.signal.aborted) setMatches({ text, search });
      });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [text, search]);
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
  const [activeRows, archivedRows] = React.useMemo(() => {
    const eligible = new Set(runs.filter(run => !run.resumeBlocked && run.sessionId &&
      sessionsById && Object.hasOwn(sessionsById, run.sessionId) && result?.ids?.has(run.sessionId)).map(run => run.runId));
    const select = (saved: boolean) => {
      const local = filterSessions(all, saved, status, agent, query);
      if (!eligible.size) return local;
      const existing = new Set(local.map(row => row.runId));
      return local.concat(filterSessions(all, saved, status, agent, '').filter(row =>
        eligible.has(row.runId) && !existing.has(row.runId)));
    };
    return [select(false), select(true)] as const;
  }, [all, status, agent, query, result, runs, sessionsById]);
  const visible = archived ? archivedRows : activeRows;
  const sections = React.useMemo(() => groupSessions(visible, mode, sortBy, sortDir), [visible, mode, sortBy, sortDir]);
  const recent = React.useMemo(() => new Set([...sections].sort((a, b) => b.latest - a.latest).slice(0, 3).map(g => g.key)), [sections]);
  const isOpen = (group: typeof sections[number]) => expanded.get(group.key) ?? (filtered || group.live || recent.has(group.key));
  const allOpen = sections.every(isOpen);
  const current = new Map(runs.map(run => [run.runId, run]));
  const selected = visible.filter(row => selection.get(row.runId) === row.turns);
  const selectedStats = sessionOverview(selected);
  const archivable = selected.filter(row => !row.live && !row.pending);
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
    <div className="oct-sm-modes" role="group" aria-label={t('sessionStorageModes')}>
      <span><strong>Codex</strong> {t(isolatedCodex ? 'sessionIsolated' : 'sessionShared')}
        {!isolatedCodex && localAgentsConfig?.codexAutoArchive !== false && ' · ' + t('sessionAutoArchiveShort')}</span>
      <button type="button" disabled={busy} onClick={() => openWorkbench('agents')}>
        {t('sessionConfigure')}<WorkbenchIcon name="chevron"/>
      </button>
    </div>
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
      {search && <label><input type="checkbox" checked={includeHost}
        onChange={event => setIncludeHost(event.currentTarget.checked)} />
        {zh ? '同时搜索 DSH 主会话' : 'Include DSH conversation matches'}</label>}
      {text && !result?.complete && <span role="status">{text.length > 500
        ? (zh ? 'DSH 搜索限 500 字符' : 'DSH search is limited to 500 characters')
        : !result ? (zh ? '正在搜索 DSH…' : 'Searching DSH…')
        : result.ids ? (zh ? 'DSH 索引覆盖不完整' : 'Partial DSH results')
        : (zh ? 'DSH 搜索不可用，仅显示本地结果' : 'DSH search unavailable. Showing local results.')}</span>}
      <OctopusSelect aria-label={t('sessionAll')} value={agent} onChange={setAgent}
        variant="inline" size="sm" searchable={false} options={[
          { value: '', label: t('sessionAll') },
          ...[...new Set(['codex', 'agy', ...rows.flatMap(row => row.agent ? [row.agent] : [])])]
            .map(id => ({ value: id, label: agentName(id) })),
        ]}/>
      <div className="oct-filters" role="group" aria-label={t('sessionGroupBy')}>
        {(Object.keys(groups) as GroupBy[]).map(key => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => setMode(key)}>{t(groups[key])}</button>)}
      </div>
    </div>
    <div className="oct-sm-toolbar">
      <label className="oct-sm-check oct-sm-all">
        <input type="checkbox" aria-label={t('sessionSelectAll')} disabled={busy || !visible.length}
          ref={el => { if (el) el.indeterminate = selected.length > 0 && selected.length < visible.length; }}
          checked={visible.length > 0 && selected.length === visible.length}
          onChange={e => toggle(visible, e.currentTarget.checked)}/>
        {t('sessionSelectAll')}
      </label>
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
    <Skipped items={skipped} t={t}/>
    {pendingNative.length > 0 && <details className="oct-session-skips">
      <summary>{t('sessionNativePending', { count: pendingNative.length })}</summary>
      <div className="oct-cleanup-preview">{pendingNative.map(op =>
        <div key={op.id}><strong>{op.agent} · {op.accountId || op.runId}</strong>
          <span>{t(op.action === 'archive' ? 'sessionRetryArchive' : 'sessionRetryDelete')}</span>
          {!op.canRetry && <span>{t('sessionRetryBlocked')}</span>}
          <button type="button" disabled={busy || !op.canRetry} onClick={() => {
            if (window.confirm(t(op.action === 'archive' ? 'sessionRetryArchive' : 'sessionRetryDelete')))
              act({ action: 'retryNative', id: op.id });
          }}>{t('sessionRetry')}</button>
          <button type="button" disabled={busy} onClick={() => act({ action: 'dismissNative', id: op.id })}>
            {t('sessionDismiss')}</button>
        </div>)}</div>
    </details>}
    {selected.length > 0 && <div className="oct-sm-bulk">
      <strong>{t('sessionSelected', { count: selected.length })}</strong>
      <span>{t('sessionReclaim', { size: formatBytes(selectedStats.reclaimableBytes) })}
        {selectedStats.worktrees > 0 && ' · ' + t('sessionTreeCount', { count: selectedStats.worktrees })}
        {selectedStats.live > 0 && ' · ' + t('sessionLiveCount', { count: selectedStats.live })}</span>
      <button className="oct-sm-button" type="button" disabled={busy || !archivable.length}
        onClick={() => act({ action: archived ? 'batchRestore' : 'batchArchive', targets: archivable.map(target) })}>
        {t(archived ? 'sessionBatchRestore' : 'sessionBatchArchive')}</button>
      <button type="button" className="oct-sm-button oct-sm-danger" disabled={busy}
        onClick={() => setDialog({ kind: 'batchForget', items: selected })}>
        <WorkbenchIcon name="trash"/>{t('sessionBatchForget')}</button>
      <button type="button" className="oct-icon-button" title={t('sessionDeselect')} aria-label={t('sessionDeselect')}
        onClick={() => setSelection(new Map())}>×</button>
    </div>}

    {!sections.length && !busy && <p className="oct-empty">{t('sessionEmpty')}</p>}
    {sections.map(group => {
      const choices = group.items;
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
          {group.items.length > 0 && <button className="oct-sm-group-delete oct-sm-danger" type="button"
            disabled={busy} aria-haspopup="dialog" title={t(mode === 'owner' ? 'sessionOwnerDeleteTitle' : 'sessionGroupDeleteTitle')}
            onClick={() => setDialog({ kind: 'batchForget', items: group.items, label: group.title })}>
            <WorkbenchIcon name="trash"/>{t(mode === 'owner' ? 'sessionDeleteAll' : 'sessionDeleteGroup')} · {group.items.length}</button>}
        </header>}
        {open && group.items.map(row => <SessionItem key={row.runId} row={row} t={t} now={now} mode={mode}
          run={current.get(row.runId)} busy={busy} checked={selection.get(row.runId) === row.turns}
          toggle={checked => toggle([row], checked)} act={act} show={setDialog} refresh={refresh}/>)}
      </section>;
    })}
    {dialog && <SessionDialog
      key={dialog.kind + ':' + ('items' in dialog ? dialog.items.map(i => i.runId).join(',') : dialog.row.runId)}
      dialog={dialog} show={setDialog} close={() => { if (!busy) { setDialogLocked(false); setDialog(undefined); } }}
      defaultCleanup={localAgentsConfig?.nativeCleanupOnForget ?? 'archive'}
      allowForceDelete liveRows={rows} onForceSessions={applyForceSessions}
      onForceDone={finishForceDelete} onForceLock={setDialogLocked} onForceRefreshOnly={refreshList}
      act={act} t={t} busy={busy}/>}
  </section>;
}
