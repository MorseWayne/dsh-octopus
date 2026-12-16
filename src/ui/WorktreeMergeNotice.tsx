import * as React from 'react';
import { refreshMergeRuns } from './local-agent-runs-client.ts';
import { openManualMerge } from './ManualMerge.tsx';
import { pendingMerges, subscribePending } from './pending-merge.ts';
import { mergeError, sendManual } from './manual-merge-client.ts';
import { hasCheckoutBackups, pendingPublication, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import { historySummary } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

export const worktreeHistoryStyles = `
.wt-history { min-width: 0; max-width: 100%; padding: 5px 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.wt-history summary { cursor: pointer; padding-block: 4px; }
.wt-history button { min-height: 44px; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.wt-history code { white-space: pre-wrap; overflow-wrap: anywhere; }
.wt-history[data-pending=true] { color: var(--dsw-alias-state-warn-label, inherit); }
.wt-history ul { max-height: 22dvh; overflow: auto; margin: 4px 0; padding-inline-start: 18px; }
`;

// The only legacy write is explicit restoration of a verified working-file backup.
export function WorktreeHistory({ run, worktree: w, t, className = '' }: {
  run?: LocalAgentRunSnapshot | undefined; worktree?: LocalAgentWorktreeInfo | undefined; t: Translate; className?: string;
}) {
  const submissions = React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const summary = historySummary(w, t);
  if (!w || !summary) return null;
  const r = w.agentMerge;
  const proof = r?.manual;
  const submission = w.status === 'merged' && proof && submissions.find(p => p.repoId === proof.repoId &&
    p.targetRef === proof.targetRef && p.members.some(m => m.runId === proof.runId && m.turn === proof.turn &&
      m.sessionId === proof.sessionId && m.snapshot === r.snapshot && m.directoryIdentity === w.directoryIdentity));
  const prior = r?.previousReview ?? r;
  const paths = prior?.paths ?? [];
  const oid = r?.revertedBy || r?.plannedRevert || r?.commit || r?.plannedCommit || w.mergeCommit;
  const pending = pendingPublication(w);
  const sync = r?.plannedRevert || r?.revertSync ? r.revertSync : r?.checkoutSync;
  return <details className={'wt-history ' + className} data-pending={pending} open={pending || !!submission || undefined}>
    <summary>{[summary.badge, summary.detail].filter(Boolean).join(' · ')}</summary>
    <code>{w.branch}{r?.targetBranch && ' → ' + r.targetBranch}</code>
    {oid && <div><code>{oid}</code></div>}
    {submission && <button type="button" className="dtr-sv-btn" aria-haspopup="dialog"
      onClick={() => openManualMerge([], t, submission.targetRef, undefined, submission)}>{t('mmVerify')}</button>}
    {pending && <p>{r?.recoveryError && mergeError(r.recoveryError, t)} {t('mmRecover')}</p>}
    {pending && !Array.isArray(sync?.files) && <p>{t('mmCommitOnly')}</p>}
    {r?.cleanup === 'partial' && <p>{mergeError(r.cleanupReason ?? 'cleanup_unconfirmed', t)}</p>}
    {r?.backupsRestored && <p>{t('mmRestored')}</p>}
    {hasCheckoutBackups(w) && !pending && <div>
      <ul>{r?.checkoutSync?.files.filter(f => f.result === 'merged').map(f => <li key={f.path}><code>{f.path}</code></li>)}</ul>
      {run?.sessionId && !run.sessionArchived && r?.turn === run.turns && r?.commit && w.mergeCommit === r.commit &&
        r.status === 'merged' && r.stage === 'complete' && r.outcome === 'newly_merged' && !r.revertedBy && !r.revertSync
        ? <RestoreBackup key={run.runId + r.commit} run={run} commit={r.commit} targetRef={'refs/heads/' + (r.targetBranch ?? 'main')} t={t}/>
        : t('mmBackupHint')}
    </div>}
    {pending && sync && Array.isArray(sync.files) && <details>
      <summary>{t('mmSyncFiles', { count: sync.files.length })}</summary>
      <code>{sync.head} → {sync.commit}</code>
      <ul>{sync.files.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul>
    </details>}
    {prior && !prior.manual && <div>{t('mmPrevious')} · {[prior.outcome, prior.reason, prior.reviewer].filter(Boolean).join(' · ')}</div>}
    {!!paths.length && <ul>{paths.map((path, i) => <li key={i}><code>{path}</code></li>)}</ul>}
    {prior?.progress?.length ? <ul>{prior.progress.map((event, i) => <li key={i}>
      {[event.reason, event.detail].filter(Boolean).join(' · ')}
      {event.checks?.map(check => <div key={check.script}>{check.script} · {check.status}</div>)}
    </li>)}</ul> : null}
  </details>;
}

function RestoreBackup({ run, commit, targetRef, t }: {
  run: LocalAgentRunSnapshot; commit: string; targetRef: string; t: Translate;
}) {
  const [confirm, setConfirm] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const active = React.useRef(false);
  async function restore() {
    if (!confirm || active.current || !run.sessionId || !run.turns) return;
    active.current = true;
    setBusy(true);
    const member = { sessionId: run.sessionId, runId: run.runId, turn: run.turns };
    const result = await sendManual({ action: 'restore_backups', member, commit, targetRef });
    setMessage(result.ok ? t('mmRestored') : mergeError(result.error, t));
    setConfirm(false);
    setBusy(false);
    active.current = false;
    refreshMergeRuns([member]);
  }
  return <>
    {confirm && <p>{t('mmRestoreConfirm')}</p>}
    <button type="button" className="dtr-sv-btn" disabled={busy}
      onClick={() => confirm ? void restore() : setConfirm(true)}>{t('mmRestore')}</button>
    {confirm && <button type="button" className="dtr-sv-btn" disabled={busy}
      onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>}
    {message && <p role="status">{message}</p>}
  </>;
}
