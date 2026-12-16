import { OctopusSelect } from './OctopusSelect.tsx';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import { observeLocalAgentRunsList } from './local-agent-runs-client.ts';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
import { cleanupPreference, ManualFlow, mergeError } from './manual-merge-client.ts';
import { getActiveWorktreeAction, manualMember, releaseWorktreeAction, revision, subscribeWorktreeAction, tryAcquireWorktreeAction } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

const manualStyles = `
.oct-merge {
  --line: var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 17%, transparent));
  --ink: var(--dsw-alias-label-primary, CanvasText);
  --accent: var(--dsw-alias-brand-primary, #3367c2);
  width: min(520px, calc(100vw - 24px)); max-width: none; min-width: 0;
  max-height: min(760px, calc(100dvh - 32px)); padding: 0; margin: auto;
  color: var(--ink); background: var(--dsw-alias-bg-base, Canvas); border: 1px solid var(--line);
  border-radius: 14px; box-shadow: 0 18px 60px #0003; overflow: auto;
  font: 14px/1.5 var(--dsw-font-family, system-ui),sans-serif; overflow-wrap: anywhere; scrollbar-color: var(--line) transparent;
  font-variant-numeric: tabular-nums;
}
.oct-merge, .oct-merge * { box-sizing: border-box; min-width: 0; }
.oct-merge::backdrop { background: rgb(0 0 0 / 35%); }
.oct-merge h2 { margin: 0; font-size: 18px; line-height: 1.35; font-weight: 620; letter-spacing: -.015em; }
.oct-merge h2:focus { outline: none; }
.oct-merge p { margin: 0; }
.oct-merge main { padding: 20px; display: grid; gap: 14px; }
.oct-merge ul { padding: 0; margin: 0; list-style: none; max-height: 24dvh; overflow: auto; }
.oct-merge li { padding-block: 7px; border-block-start: 1px solid var(--line); }
.oct-merge small, .oct-merge code { font-size: 13px; display: block; color: var(--dsw-alias-label-secondary, inherit); white-space: pre-wrap; }
.oct-merge main > label > input:not([type=checkbox]), .oct-merge button:not(.oct-sel-trigger) {
  color: inherit; font: inherit; border: 1px solid var(--line); border-radius: 8px; background: transparent;
  padding: 8px 12px; min-height: 40px; max-width: 100%; white-space: normal; overflow-wrap: anywhere;
}
.oct-merge main > label, .oct-merge-field { display: grid; gap: 5px; font-weight: 550; }
.oct-merge main > label > input:not([type=checkbox]) { width: 100%; font-weight: 400; caret-color: var(--accent); }
.oct-merge .oct-merge-opt { display: flex; align-items: center; gap: 8px; min-height: 44px; cursor: pointer; }
.oct-merge input[type=checkbox] { accent-color: var(--accent); flex: none; width: 17px; height: 17px; margin: 0; }
.oct-merge summary, .oct-merge button { cursor: pointer; }
.oct-merge summary { padding-block: 7px; }
.oct-merge button:enabled:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent)); }
.oct-merge button:enabled:active { transform: translateY(1px); }
.oct-merge button.primary { background: var(--dsw-alias-button-primary-fill, var(--accent)); border-color: transparent; color: var(--dsw-alias-label-primary-foreground, white); font-weight: 550; }
.oct-merge button.primary:enabled:hover { background: color-mix(in srgb, var(--accent) 90%, black); }
.oct-merge :disabled { opacity: .55; cursor: default; }
.oct-merge :is(input, button, summary):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.oct-merge footer { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px;
  padding: 12px 20px; background: inherit; border-top: 1px solid var(--line); }
.oct-merge [role=alert] { color: var(--dsw-alias-state-error-primary, #b74138); }
@media (max-width: 530px), (pointer: coarse) {
  .oct-merge main { padding: 16px; gap: 12px; }
  .oct-merge footer { padding: 12px 16px; }
  .oct-merge button:not(.oct-sel-trigger), .oct-merge button.oct-sel-trigger, .oct-merge main > label > input:not([type=checkbox]), .oct-merge summary { min-height: 44px; }
}
@media (prefers-reduced-motion: no-preference) {
  .oct-merge[open] { animation: oct-merge-enter 160ms ease-out; }
  @keyframes oct-merge-enter { from { opacity: .85; } }
}
`;

export function ManualCleanupSetting({ t, disabled, compact }: { t: Translate; disabled?: boolean; compact?: boolean }) {
  const id = React.useId();
  const state = React.useSyncExternalStore(cleanupPreference.subscribe, cleanupPreference.get, cleanupPreference.get);
  React.useEffect(() => {
    const refresh = () => void cleanupPreference.update();
    refresh();
    if (typeof window === 'undefined') return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const locked = disabled || !!state.pending || state.value === undefined;
  const change = () => void cleanupPreference.update(!state.value);
  return <>
    {compact ? <label className="oct-merge-opt">
      <input type="checkbox" checked={state.value === true} disabled={locked} onChange={change}/>{t('mmAuto')}
    </label> : <div className="dtr-toggle-row">
      <div className="dtr-toggle-copy"><strong id={id}>{t('mmAuto')}</strong><span className="dtr-muted" id={id + '-desc'}>{t('mmSetting')}</span></div>
      <button type="button" className="dtr-switch dtr-switch-sm" role="switch" aria-checked={state.value === true}
        aria-labelledby={id} aria-describedby={id + '-desc'} disabled={locked} onClick={change}/>
    </div>}
    {state.pending && <small role="status">{t(state.pending === 'write' ? 'mmSaving' : 'localAgentsRefreshing')}</small>}
    {state.error && <div role="alert">{t('mmSettingsError')} <button type="button" onClick={() => void cleanupPreference.update()}>{t('mmReload')}</button></div>}
  </>;
}

export function MergeDialog({ flow, t, close }: { flow: ManualFlow; t: Translate; close: () => void }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const title = React.useRef<HTMLHeadingElement>(null);
  const s = React.useSyncExternalStore(flow.subscribe, flow.get, flow.get);
  const { phase, failure, result, remaining, ready } = s;
  const setting = React.useSyncExternalStore(cleanupPreference.subscribe, cleanupPreference.get, cleanupPreference.get);
  const busy = phase === 'committing' || phase === 'cleaning' || phase === 'refreshing' || (phase === 'ask' && setting.pending === 'write');
  const unknown = phase === 'unknown' || phase === 'refreshing';
  const stale = failure?.error === 'selection_stale';
  const branch = s.targetRef.slice('refs/heads/'.length);
  React.useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const list = observeLocalAgentRunsList();
    const update = () => {
      const { runs, loading, error } = list.getSnapshot();
      if (error) flow.disconnect();
      else if (!loading) flow.observe(runs);
    };
    const stop = list.subscribe(update);
    void flow.load();
    const offline = () => flow.disconnect();
    window.addEventListener('offline', offline);
    return () => { window.removeEventListener('offline', offline); stop(); element?.close(); };
  }, [flow]);
  React.useEffect(() => {
    title.current?.focus();
    dialog.current?.scrollTo(0, 0);
  }, [phase === 'ask', phase === 'retained', phase === 'cleaned', unknown]);
  return <dialog className="oct-merge" ref={dialog} aria-labelledby="oct-merge-title"
    onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <style>{manualStyles}</style>
    <main>
      <h2 ref={title} tabIndex={-1} id="oct-merge-title">{result ? t('mmResult', { branch }) : t(unknown ? 'mmVerify' : 'mmTitle')}</h2>
      {result ? <code>{result.commit}</code> : <>
        <p>{t('mmScope', { count: flow.members.length })}</p>
        <ul>{flow.members.map((member, i) => {
          const r = flow.runs.find(row => row.runId === member.runId && row.turns === member.turn && row.sessionId === member.sessionId);
          return <li key={member.runId}><strong>{r?.description || member.runId}</strong>
            <code>{s.pending?.members[i]?.branch ?? r?.worktree?.branch}</code>
            <small>{r?.worktree?.repoRoot ?? member.sessionId} · {t('mmTurn', { turn: member.turn })}</small></li>;
        })}</ul>
        {s.pending && <code>{s.targetRef} · {s.pending.targetCommit}
          {s.pending.batchId && <>{'\n'}{s.pending.batchId}{'\n'}{s.pending.plannedCommit}</>}</code>}
      </>}
      {!result && !unknown && phase !== 'targets' && !!s.refs.length && <>
        <div className="oct-merge-field">{t('wtChooseTarget')}
          <OctopusSelect menuClassName="oct-merge-branches" className="oct-merge-branch" value={s.targetRef} disabled={busy || stale} aria-label={t('wtChooseTarget')} placeholder={t('wtChooseBranch')}
            options={s.refs.map(value => ({ value, label: value.slice(11) }))} onChange={value => void flow.edit(value, s.message)}/>
        </div>
        <label>{t('mmMessage')}<input maxLength={500} value={s.message} disabled={busy || stale}
          onChange={e => void flow.edit(s.targetRef, e.currentTarget.value, true)}/></label>
      </>}
      <div role="status" aria-live="polite">
        {phase === 'targets' && t('wtReadingTarget')}
        {phase === 'choose' && t(s.refs.length ? 'wtChooseBranch' : 'wtNoBranches')}
        {phase === 'checking' && t('mmChecking')}
        {phase === 'committing' && t('wtMerging')}
        {phase === 'refreshing' && t('localAgentsRefreshing')}
        {phase === 'cleaning' && t('mmCleaning')}
        {phase === 'cleaned' && t('mmCleaned')}
        {phase === 'ask' && <strong>{t('mmCleanAsk')}</strong>}
        {ready && <>
          <code>{ready.plan.targetRef} · {ready.plan.targetCommit.slice(0, 12)}</code>
          <details><summary>{t('mmReady', { count: ready.paths.length })}</summary>
            <ul>{ready.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </details>
          {ready.autoCleanup && <small>{t('mmAuto')}</small>}
        </>}
      </div>
      {phase === 'ask' && <ManualCleanupSetting t={t} compact/>}
      {phase === 'retained' && <div role="alert">
        <p>{t(failure ? 'mmCleanUnknown' : 'mmFailedClean')}</p>
        <ul>{[...(s.partial ?? []), ...(remaining ?? [])].map(item => <li key={item.runId}>{flow.runs.find(r => r.runId === item.runId)?.description || item.runId}
          <small>{t(item.status === 'partial' ? 'mmPartialCleanup' : 'mmRetained')}</small>
          {item.reason && <small>{mergeError(item.reason, t)}</small>}</li>)}</ul>
      </div>}
      {phase === 'unknown' && <p role="alert">{t(s.canRecheck ? 'mmRetryHint' : 'mmUnknown')}</p>}
      {(phase === 'error' || unknown) && failure && <div role="alert">{mergeError(failure.error, t)}
        {!!failure.paths?.length && <ul>{failure.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
      </div>}
    </main>
    <footer>
      <button type="button" disabled={busy} onClick={close}>{t(phase === 'ask' ? 'mmKeep' : result || unknown ? 'mmDone' : 'localAgentsWorktreeCancel')}</button>
      {phase === 'unknown' && <button type="button" className="primary" onClick={() => void flow.refresh()}>{t('mmReload')}</button>}
      {phase === 'unknown' && s.canRecheck && <button type="button" onClick={() => void flow.recheck()}>{t('mmRecheck')}</button>}
      {phase === 'error' && !stale && <button type="button" onClick={() => void flow.load()}>{t('mmRecheck')}</button>}
      {!unknown && !result && phase !== 'error' && <button className="primary" type="button" disabled={!ready}
        onClick={() => void flow.commit(ready)}>{branch && branch.length <= 36 ? t('mmConfirm', { branch }) : t('wtMerge')}</button>}
      {(phase === 'ask' || (phase === 'retained' && !!remaining?.length)) && <button className="primary" type="button" disabled={busy} onClick={() => void flow.clean()}>
        {phase === 'ask' ? t('mmClean') : t('mmRetryClean', { count: remaining?.length ?? 0 })}</button>}
    </footer>
  </dialog>;
}

// The origin row can disappear as soon as SSE reports publication. The dialog
// owns its lifetime and focus until the user has seen the cleanup result.
let active: { flow: ManualFlow; close(): void } | undefined;
export function closeManualMerge() { active?.close(); }
export function openManualMerge(runs: Run[], t: Translate, targetRef = '', onChange?: () => void,
    pending = runs.map(pendingFor).find(Boolean)) {
  if (active || (pending ? !pendingMerges().includes(pending) : !runs.length || runs.some(r => !manualMember(r)))) return;
  const flow = new ManualFlow(runs, targetRef, pending);
  if (flow.members.some(m => getActiveWorktreeAction(m.runId))) return;
  const trigger = document.activeElement;
  const fallback = trigger?.closest('.oct-storage, .wt-task-panel, .oct-session, .oct-dv, .oct-sessions, .dtr-tv')
    ?.querySelector<HTMLElement>('summary, button:not(:disabled, [data-manual-merge])');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const close = () => {
    if (active?.flow !== flow) return;
    active = undefined;
    flow.dispose();
    root.unmount();
    host.remove();
    flow.members.forEach(r => releaseWorktreeAction(r.runId));
    if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    else fallback?.focus();
    if (flow.get().result || flow.get().phase === 'unknown') onChange?.();
  };
  active = { flow, close };
  flow.members.forEach(r => tryAcquireWorktreeAction(r.runId, 'merge'));
  root.render(<MergeDialog flow={flow} t={t} close={close}/>);
  return flow;
}

export function ManualMergeButton({ run, t, className, disabled, onChange }: {
  run: Run | undefined; t: Translate; className: string; disabled?: boolean; onChange?: () => void;
}) {
  const current = React.useRef<ManualFlow | undefined>(undefined);
  const version = run && revision(run);
  React.useEffect(() => () => current.current?.invalidate(), [version]);
  const read = () => !!run && !!getActiveWorktreeAction(run.runId);
  const busy = React.useSyncExternalStore(subscribeWorktreeAction, read, read);
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const pending = pendingFor(run);
  if (!run || (!pending && !manualMember(run))) return null;
  return <button type="button" className={className} data-manual-merge={run.runId} disabled={busy || (!!disabled && !pending)}
    aria-haspopup="dialog" onClick={() => { current.current = openManualMerge([run], t, '', onChange); }}>{t(pending ? 'mmVerify' : 'wtMerge')}</button>;
}

export function PendingMergeChecks({ runs, t, onChange }: {
  runs: readonly Run[]; t: Translate; onChange?: (() => void) | undefined;
}) {
  const pending = React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  if (!pending.length) return null;
  return <div className="oct-storage-actions">{pending.map(p =>
    <button type="button" key={p.members[0]!.runId + p.members[0]!.snapshot} aria-haspopup="dialog"
      onClick={() => openManualMerge(runs.filter(r => pendingFor(r) === p), t, p.targetRef, onChange, p)}>
      {t('mmVerify')} · {p.targetRef.slice(11)} · {p.members[0]!.runId} ({p.members.length})
    </button>)}</div>;
}
