import * as React from 'react';
import {
  isLocalAgentRunLive, pendingPublication, type LocalAgentDiffResponse, type LocalAgentRunSnapshot as Run,
} from '../../../core/local-agent-runs.ts';
import { fetchLocalAgentDiff } from '../../local-agent-runs-client.ts';
import type { Translate } from '../../settings-copy.ts';
import { sameReviewTree } from '../../worktree-state.ts';
import { currentCommands, preview } from './task-evidence.ts';

type Props = { run: Run; t: Translate };
function clock(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function Changes({ run, t }: Props) {
  const [version, reload] = React.useReducer(v => v + 1, 0);
  const [value, setValue] = React.useState<{ diff: LocalAgentDiffResponse; at: number } | null>();
  const tree = run.worktree;
  const id = run.runId;
  React.useEffect(() => {
    const controller = new AbortController();
    setValue(undefined);
    void fetchLocalAgentDiff(id, { mode: 'summary', signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const diff = result.ok && result.diff;
      setValue(diff && diff.runId === id && diff.mode === 'summary' && Array.isArray(diff.files) &&
        diff.files.slice(0, 8).every(file => typeof file?.path === 'string' && Number.isSafeInteger(file.additions) && Number.isSafeInteger(file.deletions)) &&
        typeof diff.hasChanges === 'boolean'
        ? { diff, at: Date.now() } : null);
    });
    return () => controller.abort();
  }, [id, version]);
  const diff = value && sameReviewTree(tree, value.diff.worktree) && !value.diff.worktree.handedOffToRunId &&
    !value.diff.worktree.directoryRemovedAt ? value.diff : null;
  return <section className="oct-evidence" data-oct-changes="">
    <div className="oct-line"><strong>{t('taskChanges')}</strong>
      <button type="button" onClick={reload} disabled={value === undefined}>{t('sessionRefresh')} ↻</button></div>
    {diff && value ? <>
      {diff.files.length > 0 ? <ul>{diff.files.slice(0, 8).map(file => <li key={file.path}>
        <code>{preview(file.path, 180)}</code>
        {file.binary ? <small>{t('taskBinary')}</small> : <span className="oct-stat">
          <b>+{file.additions}</b> <em>−{file.deletions}</em>
        </span>}
      </li>)}</ul> : <p>{t(diff.hasChanges || diff.truncated ? 'taskNoSummary' : 'taskClean')}</p>}
      <small>{!diff.truncated && diff.files.length > 0 && t('octopusFileCount', { count: diff.files.length }) + ' · '}
        {t('taskSnapshot', { time: clock(value.at) })}
        {(diff.truncated || diff.files.length > 8) && ' · ' + t('taskTruncated')}</small>
    </> : <p role="status">{t(value === undefined ? 'taskLoading' : 'taskNoSummary')}</p>}
  </section>;
}

function Commands({ run, t, commands }: Props & { commands: ReturnType<typeof currentCommands> }) {
  if (!commands.length) return null;
  return <section className="oct-evidence" data-oct-commands="">
    <strong>{t('taskCommands')}</strong>
    {commands.map(item => {
      const output = preview(item.output, 420);
      const status = item.status === 'running' && !isLocalAgentRunLive(run.phase) ? t('octopusUnknown')
        : item.status === 'running' ? t('octopusRunning')
        : item.status === 'failed' ? t('localAgentsPhaseFailed') : t('localAgentsPhaseCompleted');
      return <div className="oct-command" key={item.id}>
        <small>{status}{Number.isInteger(item.exitCode) && ' · ' + t('taskExit', { code: item.exitCode! })}</small>
        <pre><code>{preview(item.command, 200)}</code>{output && '\n' + output}</pre>
      </div>;
    })}
  </section>;
}

function Report({ run, t }: Props) {
  const report = run.taskReport?.runId === run.runId && run.taskReport.turn === run.turns ? run.taskReport : undefined;
  const tests = run.receipt?.reportedTests ?? report?.tests;
  const summary = preview(report?.summary || (!run.pendingQuestion && (run.responsePreview || run.response || run.error)));
  if (!summary && !tests && !report) return null;
  return <section className="oct-evidence" data-oct-report="">
    <strong>{t(report ? 'taskConclusion' : tests ? 'taskTestClaim' : 'taskExcerpt')}</strong>
    {summary && <p>{summary}</p>}
    {tests && <p>{report && t('taskTestClaim') + ' · '}{t('taskTestCounts', tests)}</p>}
    {report && (['evidence', 'gaps'] as const).map(field => report[field]?.length ? <div key={field}>
      <small>{t(field === 'evidence' ? 'taskSources' : 'taskGaps')}</small>
      {report[field].slice(0, 4).map((line, i) => <p key={i}>{preview(line, 180)}</p>)}
      {report[field].length > 4 && <small>{t('taskTruncated')}</small>}
    </div> : null)}
  </section>;
}

export function TaskEvidence({ run, t }: Props) {
  const commands = currentCommands(run);
  const tree = run.worktree;
  const live = isLocalAgentRunLive(run.phase);
  const changes = tree?.status === 'active' && tree.directoryIdentity && !tree.handedOffToRunId &&
    !tree.directoryRemovedAt && !pendingPublication(tree);
  return <>
    {changes && tree.reconcileState === 'missing' && <p role="status">{t('taskNoSummary')}</p>}
    {changes && tree.reconcileState !== 'missing' && <Changes key={JSON.stringify([tree.directoryIdentity, tree.path, tree.baseCommit, tree.baselineCommit, live])}
      run={run} t={t}/>}
    <Commands run={run} commands={commands} t={t}/>
    <Report run={run} t={t}/>
    {!changes && !run.pendingQuestion && !run.taskReport && !run.responsePreview &&
      !run.response && !run.error && !run.receipt?.reportedTests && !commands.length &&
      <p className="oct-caption">{t('taskAwaitingEvidence')}</p>}
  </>;
}
