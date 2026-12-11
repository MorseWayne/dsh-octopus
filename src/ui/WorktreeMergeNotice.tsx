import * as React from 'react';
import type { LocalAgentWorktreeInfo, WorktreeConflictSummary, WorktreeMergePreflight } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
import { formatWorktreeAgentMergeSummary } from './worktree-agent-merge.ts';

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
  let text = preview.message;
  if (preview.status === 'clean') {
    text = t(preview.mode === 'three-way' ? 'wtThreeWay' : preview.mode === 'working-tree-apply' ? 'wtApply' : 'wtReady');
  } else if (preview.status === 'already_merged') text = t('wtAlreadyMerged');
  else if (preview.status === 'no_changes') text = t('localAgentsWorktreeNoChanges');
  return <div role="status">{preview.conflicts ? <ConflictFiles conflicts={preview.conflicts} t={t}/> : text}</div>;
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
  return (
    <div
      className={className ? `wt-agent-merge-notice ${className}` : 'wt-agent-merge-notice'}
      data-agent-merge-status={summary.status}
      data-tone={summary.tone}
      data-worktree-kept={summary.retainedWorktree ? 'true' : 'false'}
      role="status"
      aria-live="polite"
    >
      <div className="wt-agent-merge-head">
        <span className="wt-agent-merge-badge">{summary.badge}</span>
        {summary.commit && (
          <code className="wt-agent-merge-commit" title={summary.commit}>
            {summary.commit.slice(0, 12)}
          </code>
        )}
      </div>
      {summary.detail && <div className="wt-agent-merge-reason">{summary.detail}</div>}
    </div>
  );
}
