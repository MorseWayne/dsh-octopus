import * as React from 'react';
import type { DeliveryBatch } from '../core/delivery.ts';
import { DockSummaryTime, DockTaskTimes } from './DockTimes.tsx';
import type { VerificationCleanup } from '../core/manual-merge.ts';
import { canOpenLocalAgentRunInSidebar, openLocalAgentRunInSidebar, requestDelivery } from './local-agent-runs-client.ts';
import { mergeError } from './manual-merge-client.ts';
import type { Translate } from './settings-copy.ts';

export function reportedTests(t: Translate, tests?: VerificationCleanup['tests']) {
  if (!tests) return t('dlReported');
  const { passed, failed, skipped } = tests;
  if (![passed, failed, skipped].every(n => Number.isSafeInteger(n) && n >= 0) || !passed || failed) return t('dlReported');
  return t('dlTestCounts', { passed, total: passed + failed + skipped, skipped });
}

export function CleanupSummary({ checks, removed, total, t, compact = false }: {
  compact?: boolean;
  checks: VerificationCleanup[]; removed: number; total: number; t: Translate;
}) {
  const retained = checks.filter(c => c.status !== 'removed');
  return <div className="dl-cleanup">
    {compact && <span className="dl-key">{t('dlCleanedLabel')}</span>}
    <span>{t(compact ? 'dlSourceShort' : 'dlSourceCleanup', { removed, total })}</span>
    {!!checks.length && <span>{t(compact ? 'dlVerificationShort' : 'dlVerificationCleanup', {
      removed: checks.length - retained.length, total: checks.length,
    })}</span>}
    {retained.map(c => <div key={c.runId}>
      {t(c.status === 'partial' ? 'mmPartialCleanup' : 'dlRetainedCheck')} · {c.reason === 'checkout_has_local_files' ? t('dlKeptLocal')
        : c.reason === 'source_changed' ? t('dlSourceChanged')
        : c.reason === 'verification_unconfirmed' ? t('dlVerificationUnknown')
        : !c.reason || c.reason === 'cleanup_disabled' ? t('dlRetainedPolicy') : mergeError(c.reason, t)}
    </div>)}
  </div>;
}

export function DeliveryHistory({ batch, t, sidebar = false }: { batch: DeliveryBatch; t: Translate; sidebar?: boolean }) {
  const { delivery, members, commit, targetRef, batchId, sessionId, removed } = batch;
  const [diff, setDiff] = React.useState<string>();
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const latest = delivery.checks[0];
  const canView = canOpenLocalAgentRunInSidebar();
  async function toggleDiff() {
    if (diff !== undefined) { setDiff(undefined); return; }
    setLoading(true);
    setError('');
    const res = await requestDelivery({ action: 'diff', sessionId, batchId,
      members: members.map(r => ({ runId: r.runId, turn: r.turns! })) });
    setLoading(false);
    if (res.ok && typeof res.diff === 'string') setDiff(res.diff);
    else setError(res.ok ? t('wtDiffOmitted') : mergeError(res.error, t));
  }
  const stats = <>
    {t('dlBatchDone', { count: members.length, files: delivery.fileCount })}
    {delivery.additions !== undefined && delivery.deletions !== undefined &&
      <span dir="ltr"> · <span className="dl-added">+{delivery.additions}</span> <span className="dl-deleted">−{delivery.deletions}</span></span>}
  </>;
  const branch = targetRef.slice(11);
  const report = latest?.reported ? reportedTests(t, latest.tests) : t(latest ? 'dlIncomplete' : 'dlNoReport');
  const history = members.map(r => <div key={r.runId}><button type="button" className="dl-text" disabled={!canView}
    onClick={() => openLocalAgentRunInSidebar(r.runId)}>
    <span title={r.description || r.runId}>{r.description || r.runId}</span>
    <span>{!sidebar && ' · '}{t('dlTurn', { turn: r.turns! })} · {t(r.worktree?.directoryRemovedAt ? 'wtCleaned' : 'mmRetained')}</span>
  </button>{!sidebar && <DockTaskTimes run={r} t={t}/>}</div>);
  return <details className={sidebar ? 'dl-panel-delivery' : 'dl-card dl-delivered'} data-batch-id={batchId}>
    {sidebar ? <summary data-session-panel-row="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.2" fill="none">
            <circle cx="8" cy="8" r="5.5"/><path d="m5.4 8 1.7 1.7 3.5-3.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </span>
        <span data-row-part="lines">
          <span data-row-part="content" title={delivery.group}>{delivery.group}</span>
          <span data-row-part="detail">{stats}</span>
        </span>
      </span>
      <span data-row-part="trailing">{t('dlDelivered')}</span>
      <span aria-hidden="true" className="dl-fold"/>
    </summary> : <summary>
      <div><strong>{delivery.group}</strong><small>{stats}<DockSummaryTime runs={members} t={t} merged/></small></div>
      <div className="dl-dest" title={commit}>{branch} · {commit.slice(0, 10)}</div>
      <strong className="dl-complete">✓ {t('dlDelivered')}</strong>
    </summary>}
    <div className="dl-content">
      <div className="dl-body">
        {sidebar && <div className="dl-field">
          <span className="dl-key">{t('dlCommitLabel')}</span>
          <code title={branch}>{branch}</code><code title={commit}>{commit.slice(0, 10)}</code>
        </div>}
        {sidebar ? <div className="dl-field"><span className="dl-key">{t('dlVerifyLabel')}</span>
          <span>{latest?.reported && !latest.tests ? t('dlWorkerDone') : report}</span>
        </div> : <div>{report}</div>}
        <CleanupSummary checks={delivery.checks} removed={removed} total={members.length} t={t} compact={sidebar}/>
        <div className="dl-actions">
          <button type="button" aria-expanded={diff !== undefined} disabled={loading}
            onClick={() => void toggleDiff()}>{t(loading ? 'dlWorking' : sidebar ? 'dlPanelChanges' : 'dlChanges')}</button>
          {latest && <button type="button" disabled={!canView} onClick={() => openLocalAgentRunInSidebar(latest.runId)}>{t(sidebar ? 'dlPanelReport' : 'dlChecks')}</button>}
          {sidebar && <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(open => !open)}>
            {t('dlPanelHistory')}<span className="dl-fold" aria-hidden="true"/>
          </button>}
        </div>
        {delivery.checks.filter(c => c.status === 'retained').map(c =>
          <button key={c.runId} type="button" className="dl-text" disabled={!canView}
            onClick={() => openLocalAgentRunInSidebar(c.runId, 'diff')}>{t('dlInspectRetained')} · {c.runId}</button>)}
        {error && <span role="alert">{error}</span>}
        {diff !== undefined && <pre tabIndex={0} aria-label={t('dlHistoricalDiff')}>{diff}</pre>}
        {sidebar ? historyOpen && <div className="dl-panel-history">{history}</div>
          : <details><summary>{t('dlHistory')}</summary>{history}</details>}
      </div>
    </div>
  </details>;
}
