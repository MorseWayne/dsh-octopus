import * as React from 'react';
import { sessionSummary, type SessionAction, type SessionSummary } from '../core/agent-sessions.ts';
import type { LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import { formatLocalAgentLabel } from '../core/local-agents.ts';
import { sessionRequest } from './local-agent-runs-client.ts';
import { openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { ManualMergeButton } from './ManualMerge.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import { phaseLabel } from './octopus-labels.ts';
import { formatCompactRelativeTime } from './workbench-grouping.ts';
import type { Translate } from './settings-copy.ts';

function SessionActions({ row, t, act, busy, notify }: {
  row: SessionSummary; t: Translate; act: (action: SessionAction) => void; busy: boolean; notify: (text: string) => void;
}) {
  const [title, setTitle] = React.useState(row.title);
  const codex = row.agent === 'codex' && !!row.threadId;
  const [native, setNative] = React.useState(codex);
  const [confirm, setConfirm] = React.useState<'forget' | 'nativeArchive'>();
  const target = { runId: row.runId, turn: row.turns };
  return <div className="oct-session-tools">
    <div className="oct-session-line">
      <code>{row.runId}</code>
      {row.threadId && <>
        <code aria-label={t('sessionIdLabel')}>{row.threadId}</code>
        <button type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(row.threadId!); notify(t('sessionCopied')); }
          catch { notify(t('sessionCopyFailed')); }
        }}>{t('sessionCopy')}</button>
        {codex && !row.accountId && /^[a-f0-9-]{36}$/i.test(row.threadId) &&
          <a href={'codex://threads/' + encodeURIComponent(row.threadId)}>{t('sessionCodex')} ↗</a>}
      </>}
    </div>
    {row.live || row.pending ? <small>{t('sessionPending')}</small> :
      <fieldset disabled={busy}>
        <form className="oct-session-line" onSubmit={e => {
          e.preventDefault();
          if (title.trim()) act({ ...target, action: 'rename', title, native });
        }}>
          <label className="oct-search"><input value={title} maxLength={200} aria-label={t('sessionRename')}
            onChange={e => setTitle(e.currentTarget.value)} /></label>
          {codex && <label><input type="checkbox" checked={native} onChange={e => setNative(e.currentTarget.checked)}/> {t('sessionNativeName')}</label>}
          <button disabled={!title.trim()} type="submit">{t('sessionRename')}</button>
        </form>
        <div className="oct-session-line">
          {codex && <button type="button" onClick={() => act({ ...target, action: 'sync' })}>{t('sessionSync')}</button>}
          <button type="button" onClick={() => act({ ...target, action: row.archived ? 'restore' : 'archive' })}>
            {t(row.archived ? 'sessionRestore' : 'sessionLocalArchive')}</button>
          {codex && <button type="button" onClick={() => row.archived ? act({ ...target, action: 'nativeRestore' }) : setConfirm('nativeArchive')}>
            {t(row.archived ? 'sessionNativeRestore' : 'sessionNativeArchive')}</button>}
          {!row.activeWorktree && <button className="oct-session-danger" type="button" onClick={() => setConfirm('forget')}>{t('sessionForget')}</button>}
        </div>
        {confirm && <div role="alert" className="oct-session-line">
          <span>{t(confirm === 'forget' ? 'sessionForgetHint' : 'sessionNativeHint')}</span>
          <button type="button" onClick={() => setConfirm(undefined)}>{t('localAgentsWorktreeCancel')}</button>
          <button type="button" className="oct-session-danger" onClick={() => act({ ...target, action: confirm })}>
            {t(confirm === 'forget' ? 'sessionForget' : 'sessionNativeArchive')}</button>
        </div>}
      </fieldset>}
  </div>;
}

export function AgentSessions({ t, runs, refresh }: {
  t: Translate; runs: readonly LocalAgentRunSnapshot[]; refresh: () => void;
}) {
  const [rows, setRows] = React.useState(() => runs.map(sessionSummary));
  const [query, setQuery] = React.useState('');
  const [agent, setAgent] = React.useState('');
  const [archived, setArchived] = React.useState(false);
  const [expanded, setExpanded] = React.useState('');
  const [message, notify] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef<AbortController | null>(null);
  const act = React.useCallback(async (input: SessionAction) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    notify('');
    try {
      const result = await sessionRequest(input, controller.signal);
      if (controller.signal.aborted) return;
      setRows(result.sessions);
      if (input.action === 'list') return;
      refresh();
      if (input.action === 'open') {
        openWorkbench('tasks', input.runId);
        return;
      }
      if (workbenchNavigation.snapshot().selectedRunId === input.runId &&
          ['forget', 'archive', 'nativeArchive'].includes(input.action)) selectWorkbenchRun();
      setExpanded('');
      notify(t(result.native === 'imported' ? 'sessionImported' : result.native === 'named' ? 'sessionSynced' : 'sessionSaved'));
    } catch (error) {
      if (!controller.signal.aborted) notify(t(error instanceof Error && error.message === 'native_unavailable' ? 'sessionNativeFailed' : 'sessionFailed'));
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }, [refresh, t]);
  React.useEffect(() => {
    void act({ action: 'list' });
    return () => { pending.current?.abort(); pending.current = null; };
  }, [act]);
  // The runs stream also contains frequent token updates. Only reload when
  // membership, turn or phase changes, never for each incoming token.
  const version = runs.map(r => [r.runId, r.turns, r.phase, r.threadId, r.sessionTitle, r.sessionArchived, r.queuedPrompts?.length, r.worktree?.status, r.worktree?.branch, r.worktree?.directoryIdentity].join('/')).join('|');
  const seen = React.useRef(version);
  React.useEffect(() => {
    if (version !== seen.current && !busy) { seen.current = version; void act({ action: 'list' }); }
  }, [version, busy, act]);
  const current = new Map(runs.map(r => [r.runId, r]));
  const groups = new Map<string, SessionSummary[]>();
  const needle = query.trim().toLocaleLowerCase();
  for (const row of [...rows].sort((a, b) => Number(b.live) - Number(a.live) || b.updatedAt - a.updatedAt)) {
    if (row.archived !== archived || (agent && agent !== row.agent)) continue;
    if (needle && ![row.title, row.agent, row.accountId, row.threadId, row.owner, row.project, row.branch, row.model, row.runId]
      .some(field => field?.toLocaleLowerCase().includes(needle))) continue;
    const project = row.project || t('sessionProject');
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project)!.push(row);
  }
  const now = Date.now();
  return <section className="oct-sessions" aria-label={t('sessionTab')}>
    <div className="oct-session-line">
      <div className="oct-filters">{[false, true].map(saved =>
        <button type="button" key={String(saved)} aria-pressed={archived === saved} onClick={() => { setArchived(saved); setExpanded(''); }}>
          {t(saved ? 'sessionArchive' : 'sessionActive')} <span>{rows.filter(row => row.archived === saved).length}</span>
        </button>)}</div>
      <label className="oct-search"><input type="search" aria-label={t('sessionSearch')} placeholder={t('sessionSearch')}
        value={query} onChange={e => setQuery(e.currentTarget.value)}/></label>
      <OctopusSelect aria-label={t('sessionAll')} value={agent} onChange={setAgent}
        variant="compact" size="sm" searchable={false} options={[
          { value: '', label: t('sessionAll') },
          ...[...new Set(['codex', 'agy', 'opencode', ...rows.flatMap(row => row.agent ? [row.agent] : [])])]
            .map(id => ({ value: id, label: formatLocalAgentLabel(id) })),
        ]}/>
      <button type="button" disabled={busy} onClick={() => act({ action: 'list' })}>{t('sessionRefresh')}</button>
    </div>
    <div role="status">{busy ? t('sessionBusy') : message}</div>
    {!groups.size && !busy && <p className="oct-empty">{t('sessionEmpty')}</p>}
    {[...groups].map(([project, items]) => <section key={project}>
      <h3 title={project}>{project.split(/[\\/]/).filter(Boolean).at(-1) || project} <small>· {items.length}</small></h3>
      {items[0]?.project && <small className="oct-session-path">{project}</small>}
      {items.map(row => <article key={row.runId}>
        <div className="oct-session-line">
          <button className="oct-session-open" type="button" disabled={busy} title={t('sessionOpen')}
            onClick={() => act({ action: 'open', runId: row.runId, turn: row.turns })}>
            <strong>{row.title}</strong>
            <small>{[row.agent && formatLocalAgentLabel(row.agent), row.model, row.accountId, row.branch,
              t('sessionTurns', { count: row.turns }), phaseLabel(row.phase, t)].filter(Boolean).join(' · ')}</small>
          </button>
          <small title={new Date(row.updatedAt).toLocaleString()}>{formatCompactRelativeTime(row.updatedAt, now, t('language'))}</small>
          {!row.archived && !row.live && !row.pending && (row.activeWorktree || current.get(row.runId)?.worktree?.status === 'merged') && row.owner &&
            current.get(row.runId)?.turns === row.turns && current.get(row.runId)?.sessionId === row.owner &&
            current.get(row.runId)?.worktree?.branch === row.branch && current.get(row.runId)?.worktree?.repoRoot === row.project &&
            <ManualMergeButton t={t} className="oct-session-merge" run={current.get(row.runId)} disabled={busy} onChange={refresh}/>}
          <button type="button" aria-expanded={expanded === row.runId} onClick={() => { setExpanded(expanded === row.runId ? '' : row.runId); notify(''); }}>
            {t('sessionMore')} {expanded === row.runId ? '▴' : '▾'}</button>
        </div>
        {expanded === row.runId && <SessionActions key={row.turns + '/' + row.title} row={row} act={act} t={t} busy={busy} notify={notify}/>}
      </article>)}
    </section>)}
  </section>;
}
