import * as React from 'react';
import { safeChecks, type MergeProgress, type LocalAgentWorktreeInfo, type WorktreeConflictSummary, type WorktreeMergePreflight } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
import { readWorktreeAgentMerge, agentMergeReason, formatWorktreeAgentMergeSummary, needsMergeSpotCheck } from './worktree-agent-merge.ts';

export const worktreeAgentMergeStyles = `
.wt-agent-merge-notice {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 6px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: color-mix(in srgb, currentColor 5%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.wt-agent-merge-notice[data-tone="info"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b8fe2) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b8fe2) 8%, transparent);
}
.wt-agent-merge-notice[data-tone="success"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #3fb950) 8%, transparent);
}
.wt-agent-merge-notice[data-tone="warning"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 44%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-label, #c48f36) 10%, transparent);
}
.wt-agent-merge-notice[data-tone="neutral"] {
  border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.26));
  background: color-mix(in srgb, var(--dsw-alias-label-secondary, GrayText) 6%, transparent);
}
.wt-agent-merge-notice[data-outcome="acknowledged"] {
  border-style: dashed;
}
.wt-agent-merge-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.wt-agent-merge-badge {
  font-weight: 560;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.wt-agent-merge-notice[data-tone="info"] .wt-agent-merge-badge {
  color: var(--dsw-alias-state-business-primary, #4b8fe2);
}
.wt-agent-merge-notice[data-tone="success"] .wt-agent-merge-badge {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}
.wt-agent-merge-notice[data-tone="warning"] .wt-agent-merge-badge {
  color: var(--dsw-alias-state-warn-label, #c48f36);
}
.wt-agent-merge-notice[data-tone="neutral"] .wt-agent-merge-badge {
  color: var(--dsw-alias-label-primary, CanvasText);
}
.wt-agent-merge-actor {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, GrayText);
}
.wt-agent-merge-commit {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
}
.wt-agent-merge-reason {
  color: var(--dsw-alias-label-secondary, GrayText);
}
`;

export function ConflictFiles({ conflicts, t }: { conflicts: WorktreeConflictSummary; t: Translate }) {
  return <div>
    <strong>{conflicts.onlyGenerated ? t('wtOnlyGenerated') : t('wtSourceConflicts', { count: conflicts.source.length })}</strong>
    {conflicts.source.length > 0 && <ul>{conflicts.source.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
    {conflicts.generated.length > 0 && <details><summary>{t('wtGeneratedCount', { count: conflicts.generated.length })}</summary>
      <ul>{conflicts.generated.map(path => <li key={path}><code>{path}</code></li>)}</ul></details>}
  </div>;
}

export function WorktreeMergeNotice({ preview, t }: { preview: WorktreeMergePreflight | null; t: Translate }) {
  if (!preview) return null;
  let text = preview.message ? agentMergeReason(preview.message, t) : '';
  if (preview.status === 'clean') {
    text = t(preview.mode === 'three-way' ? 'wtThreeWay' : preview.mode === 'working-tree-apply' ? 'wtApply' : 'wtReady');
  } else if (preview.status === 'already_merged') text = t('wtAlreadyMerged');
  else if (preview.status === 'no_changes') text = t('localAgentsWorktreeNoChanges');
  return <div role="status">
    {preview.targetBranch && <div>{t('wtMergeTarget', { branch: preview.targetBranch })}</div>}
    {preview.conflicts ? <ConflictFiles conflicts={preview.conflicts} t={t}/> : text}
  </div>;
}

export function MergeElapsed({ start, end, t }: { start: number; end: number | undefined; t: Translate }) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    if (end !== undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start, end]);
  const seconds = Math.max(0, Math.floor(((end ?? now) - start) / 1000));
  return <time aria-live="off" dateTime={`PT${seconds}S`} style={{ fontVariantNumeric: 'tabular-nums' }}>{t('mergeTime', { seconds })}</time>;
}

export function MergeTimeline({ steps, rounds, t }: { steps: MergeProgress[] | undefined; rounds: number | undefined; t: Translate }) {
  const last = steps?.at(-1);
  if (!steps || !last) return null;
  const label = (event: MergeProgress) => event.step === 'repair' && event.round
    ? t('mergeRepairRound', { round: event.round })
    : event.step === 'passed' && needsMergeSpotCheck(steps) ? t('mergeReviewApproved') : t(`merge${event.step}`);
  return <details style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
    <summary>{label(last)} · {t('mergeRounds')} {rounds ?? 0}{needsMergeSpotCheck(steps) && <> · {t('mergeSpotCheck')}</>}</summary>
    <ol>{steps.map((event, index) => <li key={index}>
      <time>{new Date(event.at).toLocaleTimeString()}</time> · <strong>{label(event)}</strong> {agentMergeReason(event.reason, t)}
      {event.files?.length ? <ul>{event.files.map(file =>
        <li key={file.path}><code>{file.path}</code> · {t(`sync${file.result}`)}</li>)}</ul> : null}
      {event.modelText && <div>{event.modelText}</div>}
      {event.checks?.length === 0 && <div>{t('gitChecksOnly')}</div>}
      {Array.isArray(event.checks) && safeChecks(event.checks).map(check => <div key={check.script}>
        <code>npm run {check.script}</code> · {t(`check${check.status}`)} · {check.durationMs} ms
        {check.status !== 'passed' && <> · {t(`check${check.reason}`)}</>}
        {check.baselineDurationMs !== undefined && <> · {t('checkBaseline')} {check.baselineDurationMs} ms</>}
        {(check.failureCount || check.locations?.length) ? <div>
          {t('mergeUntrusted')}{check.failureCount ? <> · {t('mergeFailures', { count: check.failureCount })}</> : null}
          {check.locations?.map(loc => <div key={loc.path + ':' + loc.line}>
            <bdi><code>{loc.path}:{loc.line}</code></bdi>{loc.changedBy && <> · {t('mergeFileEdit', { run: loc.changedBy })}</>}
          </div>)}
        </div> : null}
      </div>)}
      {event.detail && <pre style={{ whiteSpace: 'pre-wrap' }}>{agentMergeReason(event.detail, t)}</pre>}
    </li>)}</ol>
  </details>;
}

export function WorktreeAgentMergeNotice({
  worktree,
  t,
  className,
}: {
  worktree: LocalAgentWorktreeInfo | undefined;
  t: Translate;
  className?: string;
}) {
  const summary = formatWorktreeAgentMergeSummary(worktree, t);
  if (!summary) return null;
  const info = readWorktreeAgentMerge(worktree);
  const attempt = info?.attempt;
  const start = attempt?.finishedAt ? attempt.startedAt : attempt?.phaseAt ?? info?.stageAt;
  return (
    <div
      className={className ? `wt-agent-merge-notice ${className}` : 'wt-agent-merge-notice'}
      data-agent-merge-status={summary.status}
      data-outcome={summary.outcome}
      data-tone={summary.tone}
      data-worktree-kept={summary.retainedWorktree ? 'true' : 'false'}
      role="status"
      aria-live="polite"
    >
      <div className="wt-agent-merge-head">
        <span className="wt-agent-merge-badge">{summary.badge}</span>
        {start && (summary.status === 'processing' || attempt?.finishedAt) ?
          <MergeElapsed start={start} end={attempt?.finishedAt} t={t}/> : null}
        {summary.actor && <span className="wt-agent-merge-actor">{summary.actor}</span>}
        {summary.targetBranch && (
          <code className="wt-agent-merge-commit" title={summary.targetBranch}>→ {summary.targetBranch}</code>
        )}
        {summary.commit && (
          <code className="wt-agent-merge-commit" title={summary.commit}>
            {summary.commit.slice(0, 12)}
          </code>
        )}
      </div>
      <MergeTimeline steps={info?.progress} rounds={worktree?.agentMerge?.repairRounds} t={t}/>
      {summary.detail && <div className="wt-agent-merge-reason">{summary.detail}</div>}
    </div>
  );
}
