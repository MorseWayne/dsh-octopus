import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import { reportedTests } from './DeliveryHistory.tsx';
import { DockSummaryTime, DockTaskTimes } from './DockTimes.tsx';
import { acquirePreview, releasePreview, type Preview } from './store/delivery-preview.ts';
import * as React from 'react';
import { deliveryMember, deliveryOpen, deliveryStatus, matchesVerification, verificationReported } from '../core/delivery.ts';
import { isLocalAgentRunLive, type LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import { MAX_MANUAL_MEMBERS } from '../core/manual-merge.ts';
import { canOpenLocalAgentRunInSidebar, openLocalAgentRunInSidebar, refreshMergeRuns, requestDelivery, resumeLocalAgentRun } from './local-agent-runs-client.ts';
import { mergeError, sendManual } from './manual-merge-client.ts';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
import { manualMember, revision, tryAcquireWorktreeAction, releaseWorktreeAction } from './worktree-state.ts';
import { openManualMerge } from './ManualMerge.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { Translate } from './settings-copy.ts';

type Props = { runs: Run[]; t: Translate; disabled: boolean; onView?: ((id: string) => void) | undefined };
const statusText = {
  live: 'dlLive', interrupted: 'dlFailed', review: 'dlReady', blocked: 'dlBlocked', empty: 'dlEmpty', busy: 'dlBusy',
} as const;

function references(runs: Run[]) {
  return { sessionId: runs[0]!.sessionId!, members: runs.map(r => ({ runId: r.runId, turn: r.turns! })) };
}

function actionError(code: string, t: Translate) {
  if (code === 'owner_unavailable') return t('dlOwner');
  return code === 'selection_stale' || code === 'snapshot_changed' ? mergeError(code, t) : t('dlActionError') + ' ' + code;
}

export function RecoveryActions({ run, t, disabled }: { run: Run; t: Translate; disabled: boolean }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const locked = busy || disabled || !!run.verification || !!run.queuedPrompts?.length || !!pendingFor(run);
  async function resume() {
    if (locked || !run.turns || !tryAcquireWorktreeAction(run.runId, 'resume')) return;
    setBusy(true);
    setError('');
    try {
      const result = await resumeLocalAgentRun(run.runId, t('dlResumeText'), { expectedTurn: run.turns });
      if (!result.ok) setError(actionError(result.error, t));
      refreshMergeRuns([deliveryMember(run)]);
    } finally {
      releaseWorktreeAction(run.runId);
      setBusy(false);
    }
  }
  return <>
    {run.canResume && <button type="button" disabled={locked} onClick={() => void resume()}>{t(busy ? 'dlWorking' : 'dlResume')}</button>}
    {run.worktree?.status === 'active' && canOpenLocalAgentRunInSidebar() && <button type="button" disabled={locked}
      onClick={() => openLocalAgentRunInSidebar(run.runId, 'handoff')}>{t('dlHandoff')}</button>}
    {error && <span role="alert">{error}</span>}
  </>;
}

export function GroupPicker({ runs, t, disabled }: Props) {
  const [ids, setIds] = React.useState<string[]>([]);
  const [name, setName] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const repoOf = (r: Run) => r.worktree?.repoRoot ?? r.cwd;
  const selected = runs.filter(r => ids.includes(r.runId));
  const selectedRepo = selected.length ? repoOf(selected[0]!) : undefined;
  const mixedRepos = new Set(selected.map(repoOf)).size > 1;
  const repos = new Set(runs.map(repoOf));
  const canSelectAll = selectedRepo !== undefined || repos.size <= 1;
  const blocked = disabled || busy || mixedRepos || selected.length < 2 || selected.length > MAX_MANUAL_MEMBERS;
  async function group() {
    if (blocked || !name.trim()) return;
    setBusy(true);
    const result = await requestDelivery({ ...references(selected), action: 'group', title: name.trim() });
    setBusy(false);
    if (!result.ok) setError(actionError(result.error, t));
    refreshMergeRuns(selected.map(deliveryMember));
  }
  return <details className="dl-group"><summary>{t('dlGroup')}</summary>
    <div className="dl-pick">
      <div>{t('dlSelect')} <button type="button" disabled={disabled || busy || !canSelectAll} onClick={() => setIds(
        runs.filter(r => selectedRepo === undefined || repoOf(r) === selectedRepo).map(r => r.runId),
      )}>{t('dlAll')}</button></div>
      {runs.map(r => {
        const checked = ids.includes(r.runId);
        const otherRepo = !checked && selectedRepo !== undefined && repoOf(r) !== selectedRepo;
        return <label key={r.runId}>
          <input type="checkbox" checked={checked} disabled={busy || otherRepo} onChange={e => setIds(e.target.checked
            ? (selectedRepo !== undefined && repoOf(r) !== selectedRepo ? ids : [...ids, r.runId])
            : ids.filter(id => id !== r.runId))}/>{r.description || r.runId}
        </label>;
      })}
      <div className="dl-actions"><input type="text" value={name} placeholder={t('dlName')} aria-label={t('dlName')} maxLength={100}
        onChange={e => setName(e.target.value)}/>
        <button type="button" disabled={blocked || !name.trim()} onClick={() => void group()}>{t('dlGroupApply')}</button>
        <button type="button" disabled={blocked || selected.some(r => !manualMember(r) || pendingFor(r))}
          onClick={() => openManualMerge(selected, t)}>{t('dlBatch')}</button>
      </div>
      {error && <span role="alert">{error}</span>}
    </div>
  </details>;
}

function Marker({ state }: { state: string }) {
  const line = state === 'review' || state === 'empty' ? 'M4 10l4 4 8-8'
    : state === 'interrupted' ? 'M7 6v8m6-8v8' : state === 'live' ? 'M10 5v5l4 2' : 'M10 5v6m0 3v.2';
  return <svg data-state={state} className="dl-mark" viewBox="0 0 20 20" aria-hidden="true">
    <circle cx="10" cy="10" r="9" fill="currentColor" fillOpacity=".1"/>
    <path d={line} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

async function loadPreview(rows: Run[], target: string): Promise<Preview> {
  const members = rows.map(deliveryMember);
  const targets = await sendManual({ action: 'targets', members });
  if (!targets.ok || targets.action !== 'targets') return { refs: [], ref: '', plan: targets };
  const first = targets.targets[0]!;
  const refs = first.refs.filter(ref => targets.targets.every(row => row.refs.includes(ref)));
  const ref = target ? (refs.includes(target) ? target : '') : first.preferred && refs.includes(first.preferred)
    ? first.preferred : refs.length === 1 ? refs[0]! : '';
  if (!ref) return { refs, ref };
  const plan = await sendManual({ action: 'preflight', members, targetRef: ref, strategy: 'squash' });
  return { refs, ref, plan };
}

function usePreflight(scope: string, rows: Run[], all: Run[], enabled: boolean, live: boolean) {
  const store = React.useMemo(() => acquirePreview(scope), [scope]);
  const state = React.useSyncExternalStore(store.subscribe, store.get, store.get);
  React.useEffect(() => () => { queueMicrotask(() => releasePreview(scope, store)); }, [scope, store]);
  const versions = new Map(rows.map(r => [r.runId, revision(r)]));
  const key = JSON.stringify([state.generation, live, [...versions]]);
  const history = state.conflict;
  const ids = history?.failed.affectedRuns ?? [];
  const relevant = ids.length ? all.filter(r => ids.includes(r.runId)) : all;
  const changing = relevant.some(r => deliveryStatus(r) === 'live');
  const changed = !!history && relevant.some(r => versions.get(r.runId) !== history.versions.get(r.runId));
  React.useEffect(() => {
    // A new writer invalidates even an already-running recheck. Its reply
    // must never clear the last conflict while that writer is active.
    if (!rows.length || (live && history)) {
      store.cancel();
      return;
    }
    if (enabled) store.read(key, versions, () => loadPreview(rows, state.target));
  }, [key, store, enabled, history]);
  // While any member writes, the displayed evidence cannot authorize a new action.
  const pre = enabled && !live && state.key === key ? state.preview : undefined;
  const previous = history && relevant.length ? history : undefined;
  return { pre, previous, changing, changed, reload: store.refresh, target: state.target, setTarget: store.select };
}

function DeliveryCard({ runs, checks, t, disabled, onView, single, dock }: Props & { checks: Run[]; single: boolean; dock: boolean }) {
  const [expanded, expand] = React.useState(single);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [sent, setSent] = React.useState('');
  const [confirmation, setConfirmation] = React.useState('');
  const name = runs[0]!.deliveryGroup!;
  const version = JSON.stringify(runs.map(r => [r.runId, r.turns, r.phase]));
  const ready = runs.filter(r => deliveryStatus(r) === 'review' && manualMember(r));
  const done = ready.length + runs.filter(r => deliveryStatus(r) === 'empty').length;
  const locked = disabled || busy || runs.some(r => pendingFor(r) || deliveryStatus(r) === 'busy');
  const live = runs.some(r => deliveryStatus(r) === 'live');
  const scope = JSON.stringify([runs[0]!.sessionId, name, runs[0]!.worktree?.repoRoot ?? runs[0]!.cwd]);
  const { pre, previous, changing, changed, reload, target, setTarget } =
    usePreflight(scope, ready, runs, expanded && !disabled, live);
  const plan = pre?.plan;
  const failure = plan && !plan.ok ? plan : undefined;
  const evidence = previous?.failed ?? failure;
  const conflict = !!previous || failure?.error === 'conflict' || failure?.error === 'diverged';
  const preview = plan?.ok && plan.action === 'preflight' ? plan : undefined;
  const candidate = preview && JSON.stringify([version, preview.plan.targetRef, preview.plan.targetCommit, preview.candidateTree]);
  const ask = !!candidate && confirmation === candidate;
  const actionable = !live && !locked && runs.every(r => r.worktree?.status === 'active');
  const incomplete = done !== runs.length;
  const affectedCount = ready.filter(r => evidence?.affectedRuns?.includes(r.runId)).length;
  const reviewable = !incomplete && !conflict && !!preview && actionable;
  const check = checks.filter(r => r.verification?.group === name && r.verification.sources.some(id => runs.some(m => m.runId === id)))
    .sort((a,b) => b.startedAt - a.startedAt)[0];
  const verifying = check && isLocalAgentRunLive(check.phase);
  const matches = check && preview?.candidateTree && matchesVerification(check, ready.map(deliveryMember), name,
    preview.plan.targetRef, preview.plan.targetCommit, preview.candidateTree);
  const checked = check && verificationReported(check);
  const resolution = conflict && incomplete ? 'dlTogether' : conflict ? 'dlCoordinate' : 'dlContinue';
  const needsHelp = incomplete || conflict;
  const coordsKey = JSON.stringify([version, target]);
  async function request(verify: boolean) {
    if (locked || !actionable || verifying || (verify && !preview?.candidateTree)) return;
    setNotice('');
    setConfirmation('');
    setBusy(true);
    const input = verify && preview?.candidateTree
      ? { ...references(ready), action: 'verify' as const, targetRef: preview.plan.targetRef,
          head: preview.plan.targetCommit, tree: preview.candidateTree }
      : { ...references(runs), action: 'coordinate' as const, targetRef: pre?.ref || previous?.ref || undefined };
    const result = await requestDelivery(input);
    setBusy(false);
    if (!result.ok) setNotice(actionError(result.error, t));
    else if (!verify) setSent(coordsKey);
    refreshMergeRuns(runs.map(deliveryMember));
  }
  return <details className="dl-card" open={expanded} onToggle={e => expand(e.currentTarget.open)}>
    <summary>
      <div><strong>{name}</strong><small>
        {t('dlTasks', { count: runs.length, ready: Math.max(0, done - affectedCount) })}
        {dock && <DockSummaryTime runs={runs} t={t}/>}
      </small></div>
      <div className="dl-dest" title={runs[0]?.worktree?.repoRoot}>{runs[0]?.worktree?.repoRoot.split('/').pop()}{(pre?.ref || previous?.ref || target) && ' → ' + (pre?.ref || previous?.ref || target).slice(11)}</div>
    </summary>
    <div className="dl-content">
      <div className="dl-rows">
        {runs.map(run => {
          const state = deliveryStatus(run);
          const affected = evidence?.affectedRuns?.includes(run.runId);
          const count = run.evidence?.changedFiles?.length;
          return <div key={run.runId} className="dl-row" data-run-id={run.runId}>
            <Marker state={affected ? 'conflict' : state}/>
            <div className="dl-info">
              <strong>{run.description || run.runId}</strong>
              <small><AgentIcon id={run.agent}/> {[agentName(run.agent, run.agentLabel), t(affected && state === 'live' ? 'dlRelatedLive' : affected && changed && state === 'review' ? 'dlRechecking' : affected && state === 'review' ? 'dlConflict' : run.phase === 'killed' ? 'dlPaused' : statusText[state]),
                state === 'interrupted' && run.worktree && (count && !run.evidence?.changedFilesTruncated ? t('dlSaved', { count }) : t('dlKept'))]
                  .filter(Boolean).join(' · ')}
                {dock && <DockTaskTimes run={run} t={t}/>}
              </small>
            </div>
            <div className="dl-actions">
              {run.worktree && (onView || canOpenLocalAgentRunInSidebar()) &&
                <button type="button" className="dl-text" onClick={() => onView ? onView(run.runId) : openLocalAgentRunInSidebar(run.runId, 'diff')}>{t('wtViewDiff')}</button>}
              {(state === 'interrupted' || state === 'blocked') && <RecoveryActions run={run} t={t} disabled={locked || !!verifying}/>}
              {pendingFor(run) && <button type="button" onClick={() => openManualMerge([run], t)}>{t('mmVerify')}</button>}
            </div>
          </div>;
        })}
      </div>
      {pre && (pre.refs.length > 1 || (!pre.ref && pre.refs.length === 1)) && <div className="dl-branch">
        {t('wtChooseTarget')}<OctopusSelect aria-label={t('wtChooseTarget')} value={pre.ref}
          options={pre.refs.map(value => ({ value, label: value.slice(11) }))}
          onChange={value => { setTarget(value); setConfirmation(''); }}/>
      </div>}
    </div>
    {evidence && <div className="dl-alert" role="status">
      {conflict ? t(changing ? 'dlRelatedLive' : changed ? 'dlRechecking' : 'dlConflict') : mergeError(evidence.error, t)}
      {evidence.paths?.slice(0, 3).map(path => <code key={path}>{path}</code>)}
      {previous && (live || changed || failure !== evidence) && <small>{t('dlPrevious')}</small>}
      {failure && failure !== evidence && <small>{mergeError(failure.error, t)}</small>}
      {!live && <button type="button" className="dl-text" onClick={reload}>{t('dlRecheck')}</button>}
    </div>}
    {check && (verifying || preview) && <div className="dl-actions dl-report">
      {matches && checked ? reportedTests(t, check?.receipt?.reportedTests) :
        t(verifying ? 'dlVerifying' : !matches ? 'dlChanged' : 'dlIncomplete')}
      <button type="button" className="dl-text" onClick={() => openLocalAgentRunInSidebar(check.runId)}>{t('dlChecks')}</button>
    </div>}
    {reviewable && !check && <div className="dl-report">{t('dlCheckOnly')}</div>}
    {notice && <div role="alert">{notice}</div>}
    {sent === coordsKey && !live && <div className="dl-report" role="status">{t('dlSent')}
      <button type="button" className="dl-text" onClick={() => setSent('')}>{t('dlRetry')}</button></div>}
    {ask && reviewable && <div className="dl-report">{t('dlVerifyConfirm')}</div>}
    <footer>
      <small>{!live && ready.length && !plan && (!pre || pre.ref) ? t('mmChecking') :
        preview && !incomplete ? t('dlFiles', { count: preview.paths.length }) : t('dlPending')}</small>
      <div className="dl-actions">
        {needsHelp && actionable && !(changed && !pre) && sent !== coordsKey && <button type="button" className="dl-main"
          disabled={!!verifying} onClick={() => void request(false)}>{t(resolution)}</button>}
        {reviewable && preview.candidateTree && !verifying && <button type="button" onClick={() => ask ? void request(true) : setConfirmation(candidate ?? '')}>
          {t('dlVerify')}</button>}
        {ask && reviewable && <button type="button" onClick={() => setConfirmation('')}>{t('localAgentsWorktreeCancel')}</button>}
        {reviewable && !ask && <button type="button" className="dl-main" disabled={!!verifying}
          onClick={() => openManualMerge(ready, t, pre!.ref, reload, undefined, {
            name, ref: pre!.ref, tree: preview.candidateTree, head: preview.plan.targetCommit,
            reported: !!matches && !!checked,
          })}>{t('dlReview')}</button>}
        {busy && <span role="status">{t('dlWorking')}</span>}
      </div>
    </footer>
  </details>;
}

export function DeliveryCards({ runs, ...props }: Props & { dock: boolean }) {
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const groups = new Map<string, Run[]>();
  for (const run of runs.filter(deliveryOpen)) {
    const key = JSON.stringify([run.deliveryGroup, run.worktree?.repoRoot ?? run.cwd]);
    const members = groups.get(key) ?? [];
    members.push(run);
    groups.set(key, members);
  }
  const checks = runs.filter(r => r.verification);
  return <>{Array.from(groups, ([key, rows]) =>
    <DeliveryCard key={key} {...props} runs={rows.sort((a,b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId))}
      checks={checks} single={groups.size === 1}/>)}</>;
}
