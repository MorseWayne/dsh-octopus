import { MAX_MANUAL_MEMBERS } from '../core/manual-merge.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import * as React from 'react';
import type { LocalAgentRunSnapshot as Run, WorktreeStorageItem } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import { manualMember, revision } from './worktree-state.ts';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
import { openManualMerge } from './ManualMerge.tsx';
import { mergeError, sendManual, type ManualFlow, type Target } from './manual-merge-client.ts';

type Row = { run: Run; target: Target };
type Excluded = { run: Run; reason: string };
type Props = { runs: readonly Run[]; items: WorktreeStorageItem[]; t: Translate; onChange: () => void; sessions?: WorkbenchSessions | undefined };

export function WorktreeMergeSelection(props: Props) {
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const byId = new Map(props.runs.map(run => [run.runId, run]));
  const runs = props.items.flatMap(item => {
    const run = item.runId && byId.get(item.runId);
    if (!run || pendingFor(run) || !manualMember(run) || !item.hasChanges ||
        !['pending_changes', 'diverged'].includes(item.classification) || item.worktreeStatus !== 'active' ||
        item.runTurn !== run.turns || item.sessionId !== run.sessionId || item.runPhase !== run.phase ||
        item.directoryIdentity !== run.worktree?.directoryIdentity || item.branch !== run.worktree?.branch ||
        item.repoRoot !== run.worktree?.repoRoot || item.path !== run.worktree?.path) return [];
    return [run];
  });
  // Remount only when the eligible turn set changes, not on unrelated activity.
  return <RepositorySelection key={JSON.stringify(runs.map(revision))} {...props} runs={runs}/>;
}

function RepositorySelection({ runs, t, sessions, onChange }: Props) {
  const [options, setOptions] = React.useState<{ rows: Row[]; errors: Excluded[] }>();
  const [repoId, setRepo] = React.useState('');
  const [target, setTarget] = React.useState('');
  const [selected, setSelected] = React.useState<string[]>([]);
  const flow = React.useRef<ManualFlow | undefined>(undefined);
  const [initial] = React.useState(runs);
  React.useEffect(() => {
    const controller = new AbortController();
    const rows: Row[] = [], errors: Excluded[] = [];
    // One unauthorized or stale task must not suppress other groups.
    let next = 0;
    async function worker() {
      while (!controller.signal.aborted && next < initial.length) {
        const run = initial[next++]!;
        const res = await sendManual({ action: 'targets', members: [manualMember(run)!] }, controller.signal);
        if (res.ok && res.action === 'targets' && res.targets[0]?.refs.length)
          rows.push({ run, target: res.targets[0] });
        else errors.push({ run, reason: !res.ok ? res.error : 'invalid_target' });
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, initial.length) }, worker)).then(() => {
      if (controller.signal.aborted) return;
      rows.sort((a, b) => initial.indexOf(a.run) - initial.indexOf(b.run));
      const first = rows[0]?.target;
      if (first && rows.every(row => row.target.repoId === first.repoId)) {
        setRepo(first.repoId);
        setTarget(first.preferred ?? (first.refs.length === 1 ? first.refs[0]! : ''));
      }
      setOptions({ rows, errors });
    });
    return () => { controller.abort(); flow.current?.invalidate(); };
  }, [initial]);
  if (!options) return <p role="status">{t('wtReadingTarget')}</p>;
  const repos = new Map(options.rows.map(row => [row.target.repoId, row.run.worktree!.repoRoot]));
  const group = options.rows.filter(row => row.target.repoId === repoId);
  const refs = group[0]?.target.refs.filter(ref => group.every(row => row.target.refs.includes(ref))) ?? [];
  const chosen = group.filter(row => selected.includes(row.run.runId));
  const reset = () => { flow.current?.invalidate(); setSelected([]); };
  const excluded = options.errors.length > 0 && <details>
    <summary>{t('wtSkipped', { count: options.errors.length })}</summary>
    <ul>{options.errors.map(({ run, reason }) => <li key={run.runId}>{run.description || run.runId} · {mergeError(reason, t)}</li>)}</ul>
  </details>;
  if (!repos.size) return <><p role="status">{t('mmNone')}</p>{excluded}</>;
  return <section className="oct-merge-select" aria-label={t('mmBatch')}>
    <div className="oct-merge-scope">
      <div>{t('mmRepository')}<OctopusSelect aria-label={t('mmRepository')} value={repoId}
        placeholder={t('mmChooseRepo')} options={[...repos].map(([value, label]) => ({ value, label }))}
        onChange={repo => {
          reset();
          const first = options.rows.find(row => row.target.repoId === repo)?.target;
          setRepo(repo);
          setTarget(first?.preferred ?? (first?.refs.length === 1 ? first.refs[0]! : ''));
        }}/></div>
      <div>{t('wtChooseTarget')}<OctopusSelect menuClassName="oct-merge-branches" className="oct-merge-branch" value={target} disabled={!repoId} aria-label={t('wtChooseTarget')}
        placeholder={t('wtChooseBranch')} options={refs.map(value => ({ value, label: value.slice(11) }))}
        onChange={value => { reset(); setTarget(value); }}/></div>
    </div>
    {repoId && <small>{repos.get(repoId)} {target && ' → ' + target}</small>}
    <div className="oct-storage-actions">
      <strong role="status">{t('mmSelected', { count: chosen.length })}</strong>
      <button type="button" disabled={!target || group.length > MAX_MANUAL_MEMBERS || !group.length || chosen.length === group.length}
        onClick={() => { reset(); setSelected(group.map(row => row.run.runId)); }}>{t('mmSelectAll')}</button>
      <button type="button" disabled={!chosen.length} onClick={reset}>{t('mmClear')}</button>
      <button type="button" aria-haspopup="dialog" className="oct-storage-clean" disabled={!chosen.length || !target}
        onClick={() => { flow.current = openManualMerge(chosen.map(row => row.run), t, target, onChange); }}>{t('mmCheck')}</button>
    </div>
    {group.length > MAX_MANUAL_MEMBERS && <p>{t('mmLimit')}</p>}
    {chosen.length > 0 && <p>{t('mmScope', { count: chosen.length })}</p>}
    {group.map(({ run }) => {
      const checked = selected.includes(run.runId);
      return <label key={run.runId} className="oct-merge-task" data-selected={checked}>
        <input type="checkbox" checked={checked} disabled={!target || (!checked && chosen.length >= MAX_MANUAL_MEMBERS)}
          onChange={event => {
            const add = event.currentTarget.checked;
            flow.current?.invalidate();
            setSelected(ids => add ? (ids.length < MAX_MANUAL_MEMBERS && !ids.includes(run.runId) ? [...ids, run.runId] : ids)
              : ids.filter(id => id !== run.runId));
          }}/>
        <span><strong>{run.description || run.runId}</strong><small>
          {sessions?.[run.sessionId!]?.displayTitle || sessions?.[run.sessionId!]?.title || run.sessionId} · {run.worktree?.branch}
        </small></span>
      </label>;
    })}
    {excluded}
  </section>;
}
