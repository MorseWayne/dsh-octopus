import * as React from 'react';
import type { BranchState, ResidualBranch } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';

const labels = {
  merged: 'branchMerged', unclaimed: 'branchUnclaimed', unmerged: 'branchUnmerged', changed: 'branchChanged',
  checked_out: 'branchOccupied', locked: 'branchLocked', protected: 'branchProtected', unknown: 'branchUnknown',
  shared: 'branchShared', registration_missing: 'branchMissing',
} as const satisfies Record<BranchState, string>;

export function ResidualBranches({ items, disabled, t, remove }: {
  items: ResidualBranch[]; disabled: boolean; t: Translate;
  remove(item: ResidualBranch, confirmation: string): void;
}) {
  const [selected, setSelected] = React.useState<ResidualBranch>();
  const [claim, setClaim] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [copy, setCopy] = React.useState('');
  const projects = new Map<string, ResidualBranch[]>();
  for (const item of items) {
    if (![item.repoRoot, item.branch, item.head, item.target, item.runId].some(value =>
      value?.toLowerCase().includes(query.trim().toLowerCase()))) continue;
    const group = projects.get(item.repoRoot) ?? [];
    group.push(item);
    projects.set(item.repoRoot, group);
  }
  return <div className="oct-branch-list">
    <p>{t('branchScope')}</p>
    <input type="search" value={query} placeholder={t('branchFind')} aria-label={t('branchFind')}
      onChange={e => { setQuery(e.currentTarget.value); setSelected(undefined); }}/>
    {!projects.size && <p>{t('branchEmpty')}</p>}
    {Array.from(projects, ([project, members]) => <section key={project}>
      <h3>{project} · {members.length}</h3>
      {members.sort((a, b) => a.head.localeCompare(b.head) || a.branch.localeCompare(b.branch)).map(item => {
        const ref = 'refs/heads/' + item.branch;
        return <article key={item.id}>
          <div>
            <strong>{item.branch}</strong>
            <div><code title={item.head}>{item.head.slice(0, 10)}</code>
              {item.target && <> → {item.target} <code title={item.targetHead}>{item.targetHead?.slice(0, 10)}</code></>}
              {item.runId && <> · {item.runId}</>}</div>
            {item.comparison && <div>{t('branchChanges', { count: item.comparison.files })} · +{item.comparison.added} / −{item.comparison.removed}</div>}
            <div>{t(labels[item.state])}{item.checkout && <> · <code>{item.checkout}</code></>}</div>
          </div>
          <div className="oct-storage-actions">
            <button type="button" onClick={async () => {
              try { await navigator.clipboard.writeText(ref); setCopy(item.id); }
              catch { setCopy('failed'); }
            }}>{t(copy === item.id ? 'branchCopied' : 'branchCopy')}</button>
            {item.token && <button type="button" disabled={disabled} onClick={() => {
              setSelected(item); setClaim('');
            }}>{t(item.needsClaim ? 'branchClaim' : 'branchInspect')}</button>}
          </div>
          {selected === item && <div className="oct-storage-confirm">
            <p>{t('branchConfirm', { branch: item.branch, target: item.target! })}</p>
            {item.needsClaim && <label>{t('branchType', { ref })}
              <input value={claim} autoComplete="off" onChange={e => setClaim(e.currentTarget.value)}/>
            </label>}
            <div className="oct-storage-actions">
              <button type="button" onClick={() => setSelected(undefined)}>{t('localAgentsWorktreeCancel')}</button>
              <button type="button" className="oct-danger" disabled={disabled || !!item.needsClaim && claim !== ref}
                onClick={() => { setSelected(undefined); remove(item, claim); }}>{t('branchRemove')}</button>
            </div>
          </div>}
        </article>;
      })}
    </section>)}
    {copy === 'failed' && <p role="alert">{t('sessionCopyFailed')}</p>}
  </div>;
}
