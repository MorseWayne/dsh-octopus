import * as React from 'react';
import { refreshMergeRuns } from './local-agent-runs-client.ts';
import { openManualMerge } from './ManualMerge.tsx';
import { pendingMerges, subscribePending } from './pending-merge.ts';
import { mergeError, sendManual } from './manual-merge-client.ts';
import { hasCheckoutBackups, pendingPublication, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import { historySummary } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

export const worktreeHistoryStyles = `
.wt-history {
  --wth-surface: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.05));
  --wth-surface-raised: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08));
  --wth-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  --wth-border: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  --wth-border-strong: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  --wth-text: var(--dsw-alias-label-primary, CanvasText);
  --wth-muted: var(--dsw-alias-label-secondary, GrayText);
  --wth-accent: var(--dsw-alias-brand-primary, #3b82f6);
  --wth-success: var(--dsw-alias-state-success-primary, #2e9b60);
  --wth-warn: var(--dsw-alias-state-warn-label, #c68616);
  --wth-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  --wth-ease: cubic-bezier(0.22, 1, 0.36, 1);
  min-width: 0;
  max-width: 100%;
  font-size: 12.5px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
  color: var(--wth-text);
  overflow-wrap: anywhere;
}
.wt-history > summary {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  margin: 0 -6px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  transition: background-color 150ms var(--wth-ease);
}
.wt-history > summary::-webkit-details-marker { display: none; }
.wt-history > summary:hover { background: var(--wth-hover); }
.wt-history > summary:focus-visible {
  outline: 1.5px solid var(--wth-accent);
  outline-offset: 1px;
}
.wt-history-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--wth-muted);
  transition: transform 160ms var(--wth-ease), color 150ms var(--wth-ease);
}
.wt-history[open] > summary > .wt-history-chev {
  transform: rotate(90deg);
  color: var(--wth-text);
}
.wt-history-badge {
  display: inline-flex;
  align-items: center;
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 550;
  line-height: 18px;
  border: 1px solid var(--wth-border);
  background: var(--wth-surface-raised);
  color: var(--wth-muted);
}
.wt-history-badge[data-tone="ok"] {
  background: color-mix(in srgb, var(--wth-success) 13%, transparent);
  border-color: color-mix(in srgb, var(--wth-success) 30%, transparent);
  color: var(--wth-success);
}
.wt-history-badge[data-tone="warn"] {
  background: color-mix(in srgb, var(--wth-warn) 14%, transparent);
  border-color: color-mix(in srgb, var(--wth-warn) 34%, transparent);
  color: var(--wth-warn);
}
.wt-history-detail {
  min-width: 0;
  color: var(--wth-muted);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-history-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--wth-surface);
  border: 1px solid var(--wth-border);
}
.wt-history[data-pending="true"] > .wt-history-body {
  background: color-mix(in srgb, var(--wth-warn) 8%, var(--wth-surface));
  border-color: color-mix(in srgb, var(--wth-warn) 32%, transparent);
}
.wt-history[data-pending="true"] {
  color: var(--wth-warn);
}
.wt-history-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.wt-history code {
  font-family: var(--wth-mono);
  font-size: 11.5px;
  line-height: 1.4;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--wth-text);
}
.wt-history-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--wth-surface-raised);
  border: 1px solid var(--wth-border);
}
.wt-history-oid {
  color: var(--wth-muted);
}
.wt-history-note {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--wth-muted);
}
.wt-history[data-pending="true"] .wt-history-note {
  color: var(--wth-warn);
}
.wt-history-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.wt-history button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  max-width: 100%;
  padding: 3px 10px;
  border-radius: 6px;
  border: 1px solid var(--wth-border-strong);
  background: var(--wth-surface-raised);
  color: var(--wth-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
  transition: background-color 150ms var(--wth-ease), border-color 150ms var(--wth-ease), opacity 150ms var(--wth-ease);
}
.wt-history button:enabled:hover {
  background: var(--wth-hover);
}
.wt-history button:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.wt-history button:focus-visible {
  outline: 1.5px solid var(--wth-accent);
  outline-offset: 1px;
}
.wt-history-sub > summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--wth-muted);
  cursor: pointer;
}
.wt-history-sub > summary::-webkit-details-marker { display: none; }
.wt-history-sub[open] > summary > .wt-history-chev { transform: rotate(90deg); }
.wt-history ul {
  max-height: 22dvh;
  overflow: auto;
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.wt-history li {
  font-size: 12px;
  color: var(--wth-muted);
}
@media (pointer: coarse), (max-width: 530px) {
  .wt-history > summary,
  .wt-history button {
    min-height: 44px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .wt-history > summary,
  .wt-history-chev,
  .wt-history button {
    transition: none;
  }
}
`;

function HistoryChevron() {
  return (
    <span className="wt-history-chev" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 3.75 10.25 8 6 12.25" />
      </svg>
    </span>
  );
}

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
  const badgeTone = pending ? 'warn' : w.status === 'merged' && !r?.revertedBy ? 'ok' : 'neutral';
  return <details className={className ? `wt-history ${className}` : 'wt-history'} data-pending={pending} open={pending || !!submission || undefined}>
    <summary>
      <HistoryChevron />
      <span className="wt-history-badge" data-tone={badgeTone}>{summary.badge}</span>
      {summary.detail && <span className="wt-history-detail" title={summary.detail}>{summary.detail}</span>}
    </summary>
    <div className="wt-history-body">
      <div className="wt-history-meta">
        <code className="wt-history-chip">{w.branch}{r?.targetBranch && ' → ' + r.targetBranch}</code>
        {oid && <code className="wt-history-chip wt-history-oid" title={oid}>{oid}</code>}
      </div>
      {submission && <div className="wt-history-actions">
        <button type="button" className="dtr-sv-btn" aria-haspopup="dialog"
          onClick={() => openManualMerge([], t, submission.targetRef, undefined, submission)}>{t('mmVerify')}</button>
      </div>}
      {pending && <p className="wt-history-note">{r?.recoveryError && mergeError(r.recoveryError, t)} {t('mmRecover')}</p>}
      {pending && !Array.isArray(sync?.files) && <p className="wt-history-note">{t('mmCommitOnly')}</p>}
      {r?.cleanup === 'partial' && <p className="wt-history-note">{mergeError(r.cleanupReason ?? 'cleanup_unconfirmed', t)}</p>}
      {r?.cleanup === 'retained' && r.cleanupReason && <p className="wt-history-note">{mergeError(r.cleanupReason, t)}</p>}
      {r?.backupsRestored && <p className="wt-history-note">{t('mmRestored')}</p>}
      {hasCheckoutBackups(w) && !pending && <div className="wt-history-backups">
        <ul>{r?.checkoutSync?.files.filter(f => f.result === 'merged').map(f => <li key={f.path}><code>{f.path}</code></li>)}</ul>
        {run?.sessionId && !run.sessionArchived && r?.turn === run.turns && r?.commit && w.mergeCommit === r.commit &&
          r.status === 'merged' && r.stage === 'complete' && r.outcome === 'newly_merged' && !r.revertedBy && !r.revertSync
          ? <RestoreBackup key={run.runId + r.commit} run={run} commit={r.commit} targetRef={'refs/heads/' + (r.targetBranch ?? 'main')} t={t}/>
          : <p className="wt-history-note">{t('mmBackupHint')}</p>}
      </div>}
      {pending && sync && Array.isArray(sync.files) && <details className="wt-history-sub">
        <summary><HistoryChevron /><span>{t('mmSyncFiles', { count: sync.files.length })}</span></summary>
        <code className="wt-history-chip">{sync.head} → {sync.commit}</code>
        <ul>{sync.files.map(file => <li key={file.path}><code>{file.path}</code></li>)}</ul>
      </details>}
      {prior && !prior.manual && <div className="wt-history-note">{t('mmPrevious')} · {[prior.outcome, prior.reason, prior.reviewer].filter(Boolean).join(' · ')}</div>}
      {!!paths.length && <ul>{paths.map((path, i) => <li key={i}><code>{path}</code></li>)}</ul>}
      {prior?.progress?.length ? <ul>{prior.progress.map((event, i) => <li key={i}>
        {[event.reason, event.detail].filter(Boolean).join(' · ')}
        {event.checks?.map(check => <div key={check.script}>{check.script} · {check.status}</div>)}
      </li>)}</ul> : null}
    </div>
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
    {confirm && <p className="wt-history-note">{t('mmRestoreConfirm')}</p>}
    <div className="wt-history-actions">
      <button type="button" className="dtr-sv-btn" disabled={busy}
        onClick={() => confirm ? void restore() : setConfirm(true)}>{t('mmRestore')}</button>
      {confirm && <button type="button" className="dtr-sv-btn" disabled={busy}
        onClick={() => setConfirm(false)}>{t('localAgentsWorktreeCancel')}</button>}
    </div>
    {message && <p className="wt-history-note" role="status">{message}</p>}
  </>;
}
