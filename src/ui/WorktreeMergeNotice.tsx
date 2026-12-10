import * as React from 'react';
import type { WorktreeConflictSummary, WorktreeMergePreflight } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';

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
