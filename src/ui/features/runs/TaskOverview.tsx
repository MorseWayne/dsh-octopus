import * as React from 'react';
import { formatRunDuration, isLocalAgentRunLive, type LocalAgentRunSnapshot as Run } from '../../../core/local-agent-runs.ts';
import { AgentIcon, agentName } from '../../design/AgentIcon.tsx';
import { canOpenLocalAgentRunInSidebar, cancelLocalAgentRun, openLocalAgentRunInSidebar, useLocalAgentRunDetail } from '../../local-agent-runs-client.ts';
import { sharedLocalAgentUnread, useLocalAgentUnread } from '../../local-agent-unread.ts';
import { executionLabel, taskState } from '../../octopus-labels.ts';
import { hasWorkbench, openWorkbench } from '../../octopus-navigation.ts';
import type { Translate } from '../../settings-copy.ts';
import { canDismissFailedRun } from '../../store/collaboration.ts';
import { TaskEvidence } from './TaskEvidence.tsx';
import { preview, sameTask } from './task-evidence.ts';
import { useVisibleTime } from './visible-time.ts';

function agent(run: Run, t: Translate) {
  return agentName(run.agent, run.agentLabel) || t('taskUnnamed');
}
function mode(run: Run, t: Translate) {
  const actual = run.appliedPolicy?.writeBoundary ?? run.evidence?.writeBoundary;
  return executionLabel(actual ?? (run.readOnly ? 'read-only' : run.worktree?.status === 'active' ? 'worktree' : undefined), t);
}
const title = (run: Run) => run.sessionTitle || run.description || run.runId;

export function openTask(run: Run, diff = false) {
  if (!openLocalAgentRunInSidebar(run.runId, diff ? 'diff' : undefined)) {
    if (!hasWorkbench()) return;
    openWorkbench('tasks', run.runId, run.sessionId);
  }
  sharedLocalAgentUnread.markRead(run.runId, run.finishedAt ?? run.updatedAt);
}

function Duration({ run }: { run: Run }) {
  const live = isLocalAgentRunLive(run.phase);
  const now = useVisibleTime(live);
  const ms = run.durationMs ?? (run.finishedAt ?? (live ? now : run.updatedAt)) - run.startedAt;
  return <time>{Number.isFinite(ms) ? formatRunDuration(ms) : '—'}</time>;
}
function Status({ run, t }: { run: Run; t: Translate }) {
  const state = taskState(run, t);
  return <span className="oct-state" data-tone={state.tone}>{state.label}</span>;
}

export function TaskSummary({ runs, t, expanded, recap }: {
  runs: readonly Run[]; t: Translate; expanded: boolean; recap: boolean;
}) {
  let allDone = recap;
  const counts = new Map<string, number>();
  const agents = new Map<string, { run: Run; count: number }>();
  for (const run of runs) {
    // A task without a selected executor is not another instance of a known agent.
    const key = run.agent ?? 'pending:' + run.runId;
    const group = agents.get(key);
    if (group) group.count++;
    else agents.set(key, { run, count: 1 });
    const { label, status } = taskState(run, t);
    if (status !== 'done') allDone = false;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const priority = [t('taskQuestion'), t('localAgentsPhaseFailed'), t('taskPublishing'), t('taskPaused'), t('octopusRunning')];
  const rank = (label: string) => priority.includes(label) ? priority.indexOf(label) : priority.length;
  const summary = [...counts].sort(([a], [b]) => rank(a) - rank(b)).map(([label, count]) => count + ' ' + label).join(' · ');
  return <>
    <span className="oct-stack">
      {[...agents.values()].slice(0, 3).map(({ run, count }) =>
        <span className="oct-stack-item" key={run.agent ?? run.runId}>
          <AgentIcon id={run.agent} label={agent(run, t)}/>
          {count > 1 && <small>×{count}</small>}
        </span>)}
      {agents.size > 3 && <small>+{agents.size - 3}</small>}
    </span>
    <strong>{t('taskBar')}</strong>
    {allDone ? <span className="oct-recap">{t('taskRecap', { count: runs.length })}</span> : <>
      <span className="oct-count">{t('taskCount', { count: runs.length })}</span>
      {!expanded && <span className="oct-summary" title={summary}>{summary}</span>}
    </>}
  </>;
}

type Actions = { t: Translate; disabled: boolean; refresh: () => void };
function Stop({ run, t, disabled, refresh }: Actions & { run: Run }) {
  const [stage, set] = React.useState<'ready' | 'confirm' | 'sending' | 'failed'>('ready');
  React.useEffect(() => {
    if (stage !== 'confirm') return;
    const timeout = setTimeout(() => set('ready'), 5000);
    return () => clearTimeout(timeout);
  }, [stage]);
  const busy = stage === 'sending' || run.cancelRequested;
  const label = t(busy ? 'localAgentsStopping' : stage === 'confirm' ? 'taskConfirm' : 'localAgentsStop');
  return <>
    <button type="button" className="oct-stop" data-stage={stage} aria-label={label + ' · ' + title(run)}
      disabled={disabled || busy} onBlur={() => { if (stage === 'confirm') set('ready'); }}
      onClick={async () => {
        if (stage !== 'confirm') { set('confirm'); return; }
        set('sending');
        if (!await cancelLocalAgentRun(run.runId, run.turns ?? 1)) set('failed');
        refresh();
      }}>{label}</button>
    {stage === 'failed' && <span role="alert">{t('taskStopError')}</span>}
  </>;
}

function DismissIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>
  </svg>;
}

export function TaskOverview({ runs, t, selected, choose, dismissFailed, ...actions }: Actions & {
  runs: readonly Run[]; selected: string | undefined; choose: (run: Run) => void;
  dismissFailed?: ((runs: readonly Run[]) => void) | undefined;
}) {
  const [limit, setLimit] = React.useState(8);
  const { unreadIds } = useLocalAgentUnread();
  const titles = new Map<string, number>();
  for (const run of runs) titles.set(title(run), (titles.get(title(run)) ?? 0) + 1);
  return <div className="oct-list" data-oct-list="">
    {runs.slice(0, limit).map(run => {
      const name = title(run);
      const turn = t('taskTurn', { turn: run.turns ?? 1 });
      const label = titles.get(name)! > 1 ? [name, turn, run.runId.slice(-6)].join(' · ') : name;
      const unread = unreadIds.has(run.runId);
      return <div className="oct-task" data-selected={run.runId === selected} key={run.runId + ':' + run.turns}>
        <button type="button" className="oct-choose" data-oct-task={run.runId} aria-pressed={run.runId === selected}
          title={[agent(run, t), label, turn, run.model, mode(run, t)].filter(Boolean).join(' · ')} onClick={() => choose(run)}>
          <AgentIcon id={run.agent} size="tile"/><strong>{agent(run, t)}</strong>
          <span className="oct-subject">{unread && <i aria-label={t('localAgentsUnreadBadge')}/>}
            {label}<small>{mode(run, t)}</small></span>
          <Status run={run} t={t}/><Duration run={run}/>
        </button>
        {isLocalAgentRunLive(run.phase) && run.canCancel && <Stop run={run} t={t} {...actions}/>}
        {dismissFailed && !actions.disabled && canDismissFailedRun(run) && <button
          type="button"
          className="oct-remove"
          data-oct-dismiss-failed={run.runId}
          aria-label={t('taskDismissFailed') + ' · ' + label}
          title={t('taskDismissFailed')}
          onClick={() => dismissFailed([run])}
        >
          <DismissIcon/>
        </button>}
      </div>;
    })}
    {runs.length > limit && <button type="button" onClick={() => setLimit(limit + 8)}>{t('taskMore')}</button>}
  </div>;
}

export function TaskDetail({ run, t, close, ...actions }: Actions & { run: Run; close: () => void }) {
  const eligible = !!run.turns && !actions.disabled && !run.resumeBlocked && run.worktree?.status !== 'handed_off' &&
    !run.worktree?.handedOffToRunId && !run.worktree?.directoryRemovedAt;
  const detail = useLocalAgentRunDetail(eligible ? run.runId : undefined);
  const verified = eligible && !detail.error && !detail.notFound && detail.run && sameTask(run, detail.run) ? detail.run : undefined;
  const tree = verified?.worktree?.status === 'active' ? verified.worktree : undefined;
  return <div className="oct-detail" role="region" aria-label={t('taskDetails')} data-oct-detail={run.runId}>
    <div className="oct-line"><AgentIcon id={run.agent} size="tile"/><strong>{agent(run, t)}</strong><Status run={run} t={t}/>
      <button type="button" aria-label={t('taskClose')} onClick={close}>×</button></div>
    <h3>{title(run)}</h3>
    <div className="oct-caption">{t('taskTurn', { turn: run.turns ?? 1 })} · <Duration run={run}/></div>
    {verified?.pendingQuestion && <p className="oct-question">{preview(verified.pendingQuestion.question, 1000)}</p>}
    <dl>
      {mode(run, t) && <><dt>{t('taskMode')}</dt><dd>{mode(run, t)}</dd></>}
      {run.model && <><dt>{t('model')}</dt><dd>{run.model}</dd></>}
      {tree?.branch && <><dt>{t('taskBranch')}</dt><dd><code>{tree.branch}</code></dd></>}
      {tree?.baseBranch && <><dt>{t('taskBase')}</dt><dd>{tree.baseBranch}</dd></>}
    </dl>
    {verified ? <TaskEvidence run={verified} t={t}/> : eligible && (detail.loading
      ? <p role="status">{t('taskLoading')}</p>
      : <div className="oct-line" role="status">{t('taskUnavailable')}
        <button type="button" onClick={() => { actions.refresh(); detail.refresh(); }}>{t('sessionRefresh')}</button></div>)}
    <div className="oct-links">
      {tree?.directoryIdentity && tree.reconcileState !== 'missing' && canOpenLocalAgentRunInSidebar() &&
        <button type="button" onClick={() => openTask(run, true)}>{t('wtViewDiff')}</button>}
      {isLocalAgentRunLive(run.phase) && run.canCancel && <Stop run={run} t={t} {...actions}/>}
      {(canOpenLocalAgentRunInSidebar() || hasWorkbench()) &&
        <button type="button" onClick={() => openTask(run)}>{t('taskOpen')} ↗</button>}
    </div>
  </div>;
}
