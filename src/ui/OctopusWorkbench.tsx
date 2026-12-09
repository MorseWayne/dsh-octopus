import * as React from 'react';
import { resolveActiveRegistry } from '../core/active-registry.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';
import { effectiveLocalAgentsConfig, localDiscoveryKey, type LocalAgentStatus } from '../core/local-agents.ts';
import {
  isLocalAgentRunLive,
  type LocalAgentPreviewSelection,
  type LocalAgentPreviewRequest,
  type LocalAgentRunSnapshot,
  formatRunDuration,
} from '../core/local-agent-runs.ts';
import { localStatusView } from './local-agent-status.ts';
import { previewWorkbenchRoute, startWorkbenchRun, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { backToChat, openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { AgyAcpSettingsSection } from './agy/index.ts';
import { LocalAgentSessionInner } from './LocalAgentSessionView.tsx';
import type { Translate } from './settings-copy.ts';
import { executionLabel, phaseLabel } from './octopus-labels.ts';
import type { OctopusTab } from './octopus-navigation.ts';
import { workbenchStyles } from './octopus-styles.ts';
import { formatCompactRelativeTime, groupWorkbenchRuns, type WorkbenchSessionGroup, type WorkbenchSessions } from './workbench-grouping.ts';
import { useLocalAgentUnread } from './local-agent-unread.ts';

const tabOrder = ['tasks', 'basics', 'agents', 'routing'] as const;
const launchLabels = {
  tasks: 'octopusLaunchTasks',
  basics: 'octopusLaunchBasics',
  agents: 'octopusLaunchAgents',
  routing: 'octopusLaunchRouting',
} as const;
const filterLabels = { all: 'octopusAll', live: 'octopusLive', changes: 'octopusPending' } as const;
const tabs = { tasks: 'octopusTasks', basics: 'octopusBasics', agents: 'octopusAgents', routing: 'octopusRouting' } as const;
type Props = { t: Translate; config: RoutingConfig; editor: React.ReactNode };
function useAdapters(config: RoutingConfig) {
  const store = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(config.localAgents)));
  const state = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  React.useEffect(() => {
    void store.load(false);
  }, [store]);
  return state;
}

export function OctopusIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M4.5 10V8a5.5 5.5 0 0111 0v2c0 2 2 3 3 1M5 9.5c0 3-2 4.5-3.5 3M7 12c0 4-2 5-3.5 4M10 12.5v4M13 12c0 4 2 5 3.5 4" />
      <path d="M8 8h.1M12 8h.1" strokeWidth="2" />
    </svg>
  );
}
export function ActiveRunsBadge() {
  const count = useLocalAgentRuns().runs.filter((r) => isLocalAgentRunLive(r.phase)).length;
  return count > 0 ? (
    <span
      style={{
        fontVariantNumeric: 'tabular-nums',
        fontSize: 12,
        padding: '1px 6px',
        borderRadius: 8,
        background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))',
      }}
    >
      {count}
    </span>
  ) : null;
}

export function WorkbenchLauncher({ t, config, editor }: Props) {
  const adapters = useAdapters(config);
  const runs = useLocalAgentRuns();
  const [inline, setInline] = React.useState(false);
  const ready = adapters.agents?.filter((a) => a.enabled && a.available);
  return (
    <section className="oct-launch">
      <style>{workbenchStyles}</style>
      <h2>{t('title')}</h2>
      <p>
        {config.reviewed ? t('legacyMode') : config.smart ? t('octopusSmart') : t('octopusFixed')} ·{' '}
        {t(effectiveLocalAgentsConfig(config.localAgents).priority === 'local-first' ? 'localAgentsPriorityLocal' : 'localAgentsPriorityDsh')}
      </p>
      <p>
        {adapters.error ??
          (ready
            ? t('octopusReady', {
                adapters: ready.length,
                accounts: ready.flatMap((a) => a.accounts ?? []).filter((a) => a.signedIn).length,
              })
            : t('localAgentsRefreshing'))}
        {' · '}
        {runs.error ?? t('octopusActive', { count: runs.runs.filter((r) => isLocalAgentRunLive(r.phase)).length })}
      </p>
      <nav>
        {tabOrder.map((tab, index) => (
          <button key={tab} className={index === 0 ? 'oct-primary' : undefined} onClick={() => openWorkbench(tab)}>
            {t(launchLabels[tab])}
          </button>
        ))}
      </nav>
      <details onToggle={(e) => setInline(e.currentTarget.open)}>
        <summary>{t('octopusInline')}</summary>
        {inline && editor}
      </details>
    </section>
  );
}

function TaskForm({
  simulator,
  config,
  agents,
  t,
  onStarted,
}: {
  simulator?: boolean;
  config: RoutingConfig;
  agents: readonly LocalAgentStatus[];
  t: Translate;
  onStarted?: () => void;
}) {
  const categories = React.useMemo(() => resolveActiveRegistry(config), [config]);
  const [agent, setAgent] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selection, setSelection] = React.useState<LocalAgentPreviewSelection>();
  const accounts = [
    ...new Set(
      agents.filter((a) => !agent || a.id === agent).flatMap((a) => a.accounts?.map((ac) => ac.accountId) ?? []),
    ),
  ];
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const args: LocalAgentPreviewRequest = {};
    for (const key of ['agent', 'accountId', 'model', 'effort', 'category', 'workload'] as const)
      if (value(key)) args[key] = value(key);
    const depth = value('depth');
    if (depth === 'complex' || depth === 'routine') args.depth = depth;
    const writeMode = value('writeMode');
    if (writeMode === 'workspace-write' || writeMode === 'read-only' || writeMode === 'worktree')
      args.writeMode = writeMode;
    const approval = value('approvalPolicy');
    if (approval === 'auto' || approval === 'review' || approval === 'file-only') args.approvalPolicy = approval;
    if (fields.has('strict')) args.requiresStrictReadOnly = true;
    if (fields.has('resume')) args.requiresResume = true;
    setBusy(true);
    setError('');
    setSelection(undefined);
    try {
      if (simulator) setSelection((await previewWorkbenchRoute(args)).selection);
      else {
        const result = await startWorkbenchRun({
          ...args,
          prompt: value('prompt'),
          ...(value('cwd') ? { cwd: value('cwd') } : {}),
        });
        form.reset();
        setAgent('');
        openWorkbench('tasks', result.runId);
        onStarted?.();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const pins = (
    <>
      <label>
        {t('octopusExecutor')}
        <select name="agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">{t('octopusAuto')}</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('octopusAccount')}
        <select name="accountId" key={agent}>
          <option value="">{t('octopusAuto')}</option>
          {accounts.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
    </>
  );
  return (
    <form
      className="oct-form"
      onSubmit={submit}
      onChange={() => {
        setSelection(undefined);
        setError('');
      }}
    >
      <fieldset disabled={busy}>
        {!simulator && (
          <label>
            {t('octopusGoal')}
            <textarea name="prompt" required rows={3} placeholder={t('octopusPrompt')} />
          </label>
        )}
        <label>
          {t('localAgentsFactCategory')}
          <select name="category" defaultValue={categories.byId.has('deep') ? 'deep' : categories.entries[0]?.id}>
            {categories.entries.map((c) => (
              <option key={c.id} value={c.id}>
                {t('language') === 'zh' ? c.nameZh : c.nameEn}
              </option>
            ))}
          </select>
        </label>
        {simulator ? (
          <>
            {pins}
            <label>
              {t('octopusDepth')}
              <select name="depth">
                <option value="routine">{t('octopusRoutine')}</option>
                <option value="complex">{t('octopusComplex')}</option>
              </select>
            </label>
            <label>
              {t('octopusWorkload')}
              <select name="workload">
                {(['repository-code', 'general', 'terminal', 'visual', 'prose'] as const).map((w, i) => (
                  <option key={w} value={w}>{t((['octopusWorkCode', 'octopusWorkGeneral', 'octopusWorkTerminal', 'octopusWorkVisual', 'octopusWorkProse'] as const)[i]!)}</option>
                ))}
              </select>
            </label>
            <label>
              <input type="checkbox" name="strict" />
              {t('octopusStrict')}
            </label>
            <label>
              <input type="checkbox" name="resume" />
              {t('octopusResume')}
            </label>
          </>
        ) : (
          <details>
            <summary>{t('octopusAdvanced')}</summary>
            {pins}
            <label>
              {t('localAgentsFactModel')}
              <input name="model" placeholder={t('octopusAuto')} />
            </label>
            <label>
              {t('octopusEffort')}
              <input name="effort" placeholder={t('octopusAuto')} />
            </label>
            <label>
              {t('localAgentsFactMode')}
              <select name="writeMode">
                <option value="">{t('octopusDefaultWrite')}</option>
                {['worktree', 'read-only', 'workspace-write'].map((w) => (
                  <option key={w} value={w}>{executionLabel(w, t)}</option>
                ))}
              </select>
            </label>
            <label>
              {t('octopusApproval')}
              <select name="approvalPolicy">
                <option value="">{t('octopusDefault')}</option>
                {['auto', 'review', 'file-only'].map((p) => (
                  <option key={p} value={p}>{executionLabel(p, t)}</option>
                ))}
              </select>
            </label>
            <label>
              {t('octopusCwd')}
              <input name="cwd" placeholder="cwd" />
            </label>
          </details>
        )}
        <button className="oct-primary" disabled={busy || !categories.entries.length}>
          {busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart')}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {selection && (
        <section aria-live="polite">
          <strong>
            {[selection.agentLabel, selection.accountId, selection.model, selection.effort]
              .filter(Boolean)
              .join(' · ')}
          </strong>
          <p>{executionLabel(selection.explanation.summary, t)}</p>
          <p>
            {executionLabel(selection.writeBoundary, t)} · {executionLabel(selection.approvalPolicy, t)}
          </p>
          {selection.explanation.excluded.length > 0 && (
            <ul>
              {selection.explanation.excluded.map((e, i) => (
                <li key={i}>{[e.agent, e.accountId, e.reason, e.detail].filter(Boolean).join(' · ')}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </form>
  );
}

function WorkbenchIcon({ name }: { name: 'search' | 'branch' | 'trash' | 'chevron' | 'session' }) {
  const paths = {
    search: <><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.2 3.2"/></>,
    branch: <><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></>,
    trash: <><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></>,
    chevron: <path d="m6 4 4 4-4 4"/>,
    session: <path d="M3 3.5h10v7H8l-3 2v-2H3z"/>,
  };
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function WorkbenchModal({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(close);
  closeRef.current = close;
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const modal = ref.current;
    modal?.querySelector<HTMLElement>('button, input, textarea, select')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); }
      if (event.key !== 'Tab' || !modal) return;
      const focusable = Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]'));
      if (!focusable.length) { event.preventDefault(); modal.focus(); return; }
      const first = focusable[0]!, last = focusable[focusable.length - 1]!;
      if (!modal.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
  }, []);
  return <div className="oct-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} className="oct-modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      {children}
    </div>
  </div>;
}

type DeleteTarget = { kind: 'run'; run: LocalAgentRunSnapshot } | { kind: 'group'; group: WorkbenchSessionGroup };

export function OctopusWorkbench({ t, config, renderEditor, sessionsById }: Omit<Props, 'editor'> & { renderEditor: (view: OctopusTab, simulator: React.ReactNode) => React.ReactNode; sessionsById?: WorkbenchSessions | undefined }) {
  const { activeTab, selectedRunId } = React.useSyncExternalStore(workbenchNavigation.subscribe, workbenchNavigation.snapshot, workbenchNavigation.snapshot);
  const list = useLocalAgentRuns();
  const unread = useLocalAgentUnread();
  const adapters = useAdapters(config);
  const [filter, setFilter] = React.useState<'all' | 'live' | 'changes'>('all');
  const [query, setQuery] = React.useState('');
  const [newTaskOpen, setNewTaskOpen] = React.useState(false);
  const [target, setTarget] = React.useState<DeleteTarget | null>(null);
  const [discardBranch, setDiscardBranch] = React.useState('');
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState('');
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  const [now, setNow] = React.useState(() => Date.now());
  const [agentsVisited, setAgentsVisited] = React.useState(activeTab === 'agents');
  React.useEffect(() => { if (activeTab === 'agents') setAgentsVisited(true); }, [activeTab]);
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  const closeNew = React.useCallback(() => setNewTaskOpen(false), []);
  const closeDelete = React.useCallback(() => { if (!deleting) { setTarget(null); setDeleteError(''); } }, [deleting]);
  const requestDelete = (next: DeleteTarget) => { setDiscardBranch(''); setDeleteError(''); setTarget(next); };
  const counts = { all: list.runs.length, live: list.runs.filter(r => isLocalAgentRunLive(r.phase)).length, changes: list.runs.filter(r => r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase)).length };
  const filteredRuns = list.runs.filter(r => filter === 'all' || (filter === 'live' ? isLocalAgentRunLive(r.phase) : r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase)));
  const options = { locale: t('language'), unreadIds: unread.unreadIds };
  const allGroups = groupWorkbenchRuns(list.runs, sessionsById, options);
  const groups = groupWorkbenchRuns(filteredRuns, sessionsById, { ...options, query });
  const recentGroups = new Set([...allGroups].sort((a, b) => b.latestActivityAt - a.latestActivityAt).slice(0, 3).map(group => group.key));
  const selected = selectedRunId && (list.loading || list.runs.some(run => run.runId === selectedRunId)) ? selectedRunId : list.runs[0]?.runId;
  const selectedGroup = allGroups.find(group => group.runs.some(run => run.runId === selected));
  const targetRun = target?.kind === 'run' ? list.runs.find(run => run.runId === target.run.runId) ?? target.run : undefined;
  const confirmDelete = async () => {
    if (!target || deleting) return;
    setDeleting(true); setDeleteError('');
    const ids = target.kind === 'run' ? [target.run.runId] : target.group.settledDeletableIds;
    const deleted = new Set<string>();
    const failures: string[] = [];
    for (const id of ids) {
      const result = await list.deleteRun(id, target.kind === 'run' ? { discardWorktree: Boolean(discardBranch && targetRun?.worktree?.status === 'active' && targetRun.worktree.branch === discardBranch) } : { onlySettled: true });
      if (result.ok) deleted.add(id); else failures.push(result.error);
    }
    if (selected && deleted.has(selected)) selectWorkbenchRun(list.runs.find(run => !deleted.has(run.runId))?.runId);
    setDeleting(false);
    if (failures.length) {
      setDeleteError(failures.join(' · '));
      if (target.kind === 'group') setTarget({ kind: 'group', group: { ...target.group, settledDeletableIds: ids.filter(id => !deleted.has(id)) } });
    } else setTarget(null);
  };
  return <main className="oct-workbench">
    <style>{workbenchStyles}</style>
    <header className="oct-bar">
      <h1><OctopusIcon /> {t('octopusWorkbenchTitle')}</h1>
      <nav className="oct-tabs" aria-label={t('octopusNavLabel')}>
        {tabOrder.map(tab => <button key={tab} aria-current={activeTab === tab ? 'page' : undefined} onClick={() => openWorkbench(tab)}>{t(tabs[tab])}</button>)}
      </nav>
      <button className="oct-back" onClick={backToChat}>{t('octopusBack')}</button>
    </header>
    {activeTab === 'tasks' ? <div className="oct-tasks">
      <aside className="oct-rail">
        <div className="oct-rail-toolbar">
          <label className="oct-search"><WorkbenchIcon name="search"/><input aria-label={t('octopusSearchRuns')} placeholder={t('octopusSearchRuns')} value={query} onChange={event => setQuery(event.currentTarget.value)}/>{query && <button type="button" aria-label={t('octopusClearSearch')} onClick={() => setQuery('')}>×</button>}</label>
          <button className="oct-new" type="button" aria-expanded={newTaskOpen} onClick={() => setNewTaskOpen(true)}>+ {t('octopusNew')}</button>
        </div>
        <div className="oct-filters">{(['all', 'live', 'changes'] as const).map(key => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{t(filterLabels[key])} <span>{counts[key]}</span></button>)}</div>
        {list.error && <p role="alert">{list.error}</p>}{adapters.error && <p role="alert">{adapters.error}</p>}
        {!groups.length && query && <p className="oct-no-matches">{t('octopusNoMatches')}</p>}
        {groups.map(group => {
          const fullGroup = allGroups.find(item => item.key === group.key) ?? group;
          const expanded = query.trim() ? true : !(collapsed[group.key] ?? !(group.runs.some(run => run.runId === selected) || group.liveCount > 0 || recentGroups.has(group.key)));
          const status = group.liveCount ? 'live' : group.pendingMergeCount ? 'pending' : group.hasUnread ? 'unread' : '';
          return <section className="oct-group" key={group.key}>
            <div className="oct-group-header">
              <button type="button" className="oct-group-toggle" aria-expanded={expanded} onClick={() => setCollapsed(prev => ({ ...prev, [group.key]: expanded }))}>
                <span className="oct-chevron" data-expanded={expanded}><WorkbenchIcon name="chevron"/></span><WorkbenchIcon name="session"/><span className="oct-group-title" title={group.title}>{group.title}</span><span className="oct-group-count">{group.totalCount}</span>{!expanded && status && <span className="oct-group-status" data-status={status}/>}</button>
              {fullGroup.settledDeletableIds.length > 0 && <button type="button" className="oct-group-clear oct-icon-button oct-icon-danger" aria-label={t('octopusClearSettled')} title={t('octopusClearSettled')} onClick={() => requestDelete({ kind: 'group', group: fullGroup })}><WorkbenchIcon name="trash"/></button>}
            </div>
            {expanded && <div className="oct-group-runs">{group.runs.map(run => {
              const tooltip = [run.description, [run.agentLabel, run.model, run.effort].filter(Boolean).join(' · '), executionLabel(run.evidence?.writeBoundary ?? (run.worktree ? 'worktree' : run.readOnly ? 'read-only' : 'workspace-write'), t), formatRunDuration(run.durationMs ?? ((run.finishedAt ?? now) - run.startedAt)), run.worktree?.branch].filter(Boolean).join('\n');
              return <div key={run.runId} className="oct-run" data-selected={run.runId === selected}>
                <button type="button" className="oct-run-main" aria-pressed={run.runId === selected} title={tooltip} onClick={() => openWorkbench('tasks', run.runId)}>
                  <span className="oct-run-dot" data-phase={run.phase} data-unread={unread.unreadIds.has(run.runId)} aria-label={phaseLabel(run.phase, t)}/><span className="oct-run-title">{run.description}</span>
                  <span className="oct-run-rest">{run.worktree?.status === 'active' && <span className="oct-branch-icon"><WorkbenchIcon name="branch"/></span>}<time>{formatCompactRelativeTime(run.finishedAt ?? run.updatedAt ?? run.startedAt, now, t('language'))}</time></span>
                </button>
                <button type="button" className="oct-run-delete oct-icon-button oct-icon-danger" aria-label={t('octopusDelete')} title={t('octopusDelete')} onClick={event => { event.stopPropagation(); requestDelete({ kind: 'run', run }); }}><WorkbenchIcon name="trash"/></button>
              </div>;
            })}</div>}
          </section>;
        })}
      </aside>
      {selected ? <LocalAgentSessionInner workbench key={selected} runId={selected} t={t} parentSessionTitle={selectedGroup?.title} onRequestDelete={run => requestDelete({ kind: 'run', run })}/> : <p className="oct-empty">{t('octopusEmpty')}</p>}
    </div> : null}
    <div className="oct-page" hidden={activeTab === 'tasks'}><div className="oct-page-inner">{renderEditor(activeTab, <TaskForm simulator config={config} agents={adapters.agents ?? []} t={t} />)}{agentsVisited && <div className="oct-agy-section" hidden={activeTab !== 'agents'}><AgyAcpSettingsSection /></div>}</div></div>
    {newTaskOpen && <WorkbenchModal title={t('octopusNew')} close={closeNew}><div className="oct-modal-head"><h2>{t('octopusNew')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={closeNew}>×</button></div><TaskForm config={config} agents={adapters.agents ?? []} t={t} onStarted={closeNew}/></WorkbenchModal>}
    {target && <WorkbenchModal title={t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')} close={closeDelete}>
      <div className="oct-modal-head"><h2>{t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} disabled={deleting} onClick={closeDelete}>×</button></div>
      {target.kind === 'run' && targetRun ? <><p>{t('octopusDeleteDescription')}</p><p className="oct-delete-title"><strong>{targetRun.description}</strong><br/><span>{[targetRun.agentLabel, targetRun.model, targetRun.effort].filter(Boolean).join(' · ')}</span></p>{isLocalAgentRunLive(targetRun.phase) && <p className="oct-delete-warning">{t('octopusDeleteLive')}</p>}{targetRun.worktree?.status === 'active' && <><code className="oct-branch-pill"><WorkbenchIcon name="branch"/>{targetRun.worktree.branch}</code><label className="oct-discard-option"><input type="checkbox" checked={discardBranch === targetRun.worktree.branch} disabled={deleting} onChange={event => setDiscardBranch(event.currentTarget.checked ? targetRun.worktree!.branch : '')}/>{t('octopusDiscardWithDelete')}</label></>}</> : target.kind === 'group' && <p>{t('octopusClearDescription', { title: target.group.title, count: target.group.settledDeletableIds.length })}</p>}
      {deleteError && <p role="alert">{deleteError}</p>}<div className="oct-modal-actions"><button type="button" disabled={deleting} onClick={closeDelete}>{t('localAgentsWorktreeCancel')}</button><button type="button" className="oct-danger" disabled={deleting} onClick={event => { event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus(); void confirmDelete(); }}>{deleting ? t('octopusDeleting') : t('octopusDeleteAction')}</button></div>
    </WorkbenchModal>}
  </main>;
}
