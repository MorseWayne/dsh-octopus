import * as React from 'react';
import { pendingPublication, type LocalAgentRunSnapshot as Run } from '../../../core/local-agent-runs.ts';
import { deliveryOpen } from '../../../core/delivery.ts';
import { SessionWorktrees } from '../../LocalAgentWorktreeDock.tsx';
import { useLocalAgentRuns } from '../../local-agent-runs-client.ts';
import { pendingFor, pendingMerges, subscribePending } from '../../pending-merge.ts';
import { hasPendingWorktree } from '../../worktree-state.ts';
import type { Translate } from '../../settings-copy.ts';
import { canDismissFailedRun, type Collaboration, type Surface } from '../../store/collaboration.ts';
import { TaskDetail, TaskOverview, TaskSummary, openTask } from './TaskOverview.tsx';
import { COLLABORATION_CSS } from './collaboration-styles.ts';

type Props = { store: Collaboration; t: Translate };
const isReviewableWork = (run: Run) =>
  hasPendingWorktree(run) || deliveryOpen(run) || !!(run.worktree && pendingPublication(run.worktree));

function useTasks(store: Collaboration) {
  const view = React.useSyncExternalStore(store.subscribe, store.get, store.get);
  const { runs: all, loading, error, refresh } = useLocalAgentRuns(store.sessionId);
  const prompt = React.useSyncExternalStore(store.prompt.subscribe, store.prompt.getSnapshot, store.prompt.getSnapshot);
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  const { runs, recap, latest } = React.useMemo(
    () => store.tasks(all, prompt?.lastPromptAt),
    [all, store, prompt?.lastPromptAt, view]);
  const selected = runs.find(run => run.runId === view.selected);
  const dismissibleFailed = React.useMemo(() => runs.filter(canDismissFailedRun), [runs]);
  const dismissFailed = React.useCallback((items: readonly Run[]) => store.dismissFailed(items), [store]);
  const reviewable = all.some(run => !run.sessionArchived && isReviewableWork(run));
  const fallbackReviewable = all.some(run => !run.sessionArchived && (pendingFor(run)
    || (!canDismissFailedRun(run) && isReviewableWork(run))));
  const choose = (run: Run) => {
    if (store.current() && !store.show(run.runId)) openTask(run);
  };
  return {
    view, all, runs, selected, choose, dismissibleFailed, dismissFailed,
    recap, latest, loading, reviewable, fallbackReviewable, disabled: !!error, refresh,
  };
}

function MoveIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
    <rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M10 3v10"/>
  </svg>;
}

function DismissFailedButton({ runs, disabled, dismissFailed, t }: {
  runs: readonly Run[]; disabled: boolean; dismissFailed: (runs: readonly Run[]) => void; t: Translate;
}) {
  if (disabled || runs.length <= 1) return null;
  return <button
    type="button"
    className="oct-clear-failed"
    data-oct-dismiss-failed-all=""
    title={t('taskDismissFailedAllTitle', { count: runs.length })}
    onClick={() => dismissFailed(runs)}
  >
    {t('taskDismissFailedAll', { count: runs.length })}
  </button>;
}

export type SessionStatusHook = (select: (snapshot: ReadonlyMap<string, {
  pendingInteraction?: { kind: string; sessionId: string };
}>) => boolean) => boolean;

export function CollaborationDock({ store, t, useSessionStatus }: Props & { useSessionStatus?: SessionStatusHook | undefined }) {
  const occupied = useSessionStatus?.(snapshot => {
    const pending = snapshot.get(store.sessionId)?.pendingInteraction;
    return pending?.sessionId === store.sessionId && (pending.kind === 'question' || pending.kind === 'plan-review');
  });
  const {
    view, all, runs, selected, choose, dismissibleFailed, dismissFailed,
    disabled, refresh, loading, reviewable, fallbackReviewable, recap, latest,
  } = useTasks(store);
  const { expanded, visible } = view;
  const [unavailable, setUnavailable] = React.useState(false);
  const review = view.review && reviewable;
  const wasRecap = React.useRef(false);
  React.useLayoutEffect(() => {
    if (loading || disabled) return;
    // Collapse once when the last outstanding item clears. Reopening is user-controlled.
    if (recap && !wasRecap.current && expanded) store.collapse();
    wasRecap.current = recap;
  }, [loading, disabled, expanded, store, recap]);
  React.useLayoutEffect(() => store.attach('dock', {}), [store]);
  React.useEffect(() => {
    if (loading || disabled) return;
    if (!runs.length) store.reset();
    else if (view.selected && !selected) store.close();
    else if (view.review && !reviewable) store.review();
  }, [loading, disabled, store, runs, view, selected, reviewable]);
  if (occupied || !store.current()) return null;
  if (!runs.length) return fallbackReviewable ? <SessionWorktrees sessionId={store.sessionId} t={t}/> : null;
  if (visible && !view.selected) return null;
  return <div className="oct-ds-root oct-collab oct-dock" data-oct-dock="" data-recap={recap || undefined}>
    <style>{COLLABORATION_CSS}</style>
    <div className="oct-bar">
      <button className="oct-toggle" type="button" aria-expanded={expanded} onClick={store.toggle}>
        <TaskSummary runs={runs} t={t} expanded={expanded} recap={recap}/>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-label={t(expanded ? 'taskCollapse' : 'taskExpand')}>
          <path fill="none" stroke="currentColor" strokeWidth="1.5" d="M3 10l5-5 5 5"/>
        </svg>
      </button>
      {disabled && <button type="button" role="status" onClick={refresh}>{t('taskOffline')}</button>}
      {expanded && !review && <DismissFailedButton runs={dismissibleFailed} disabled={disabled} dismissFailed={dismissFailed} t={t}/>}
      {expanded && reviewable && <button type="button" className="oct-review" aria-pressed={review} onClick={store.review}>
        {t(review ? 'taskBack' : 'taskReviewEntry')}
      </button>}
      {expanded && !review && <button type="button" className="oct-move" onClick={() => setUnavailable(!store.show())} aria-label={t('taskSide')}>
        <MoveIcon/><span>{t('taskSide')}</span>
      </button>}
      {recap && !disabled && <button type="button" className="oct-dismiss" aria-label={t('taskDismiss')}
        title={t('taskDismiss')} onClick={() => store.dismiss(latest)}>×</button>}
    </div>
    {expanded && unavailable && !visible && <span role="status">{t('taskSideUnavailable')}</span>}
    {expanded && (review ? <div className="oct-review-tray">
      <SessionWorktrees sidebar sessionId={store.sessionId} t={t} onView={id => {
        const run = all.find(item => item.runId === id && !item.sessionArchived);
        if (run) openTask(run, true);
      }}/>
    </div> : <TaskOverview {...{ runs, choose, dismissFailed, disabled, refresh, t }} selected={visible ? view.selected : undefined}/>)}
  </div>;
}

export function CollaborationSide({ store, surface, closeTab, t }: Props & { surface: Surface; closeTab?: () => void }) {
  const { view, runs, selected, choose, dismissibleFailed, dismissFailed, disabled, refresh, reviewable } = useTasks(store);
  const ref = React.useRef<HTMLDivElement>(null);
  const token = React.useMemo(() => ({}), [store, surface]);
  const requested = view.target === surface && runs.length > 0 && store.current();
  React.useLayoutEffect(() => store.attach(surface, token), [store, surface, token]);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!requested || !el) return;
    const measure = () => store.measure(surface, token, el.offsetWidth > 0 && el.offsetHeight > 0);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [requested, store, surface, token]);
  React.useLayoutEffect(() => {
    if (requested && view.visible && surface === 'panel') ref.current?.scrollIntoView({ block: 'nearest' });
  }, [requested, view.visible, surface, view.selected]);
  const close = () => { store.close(); closeTab?.(); };
  if (!requested) return surface === 'tab' && store.current()
    ? <p>{runs.length ? <button type="button" onClick={() => store.show()}>{t('taskBar')}</button> : t('taskEmpty')}</p> : null;
  return <div ref={ref} className="oct-ds-root oct-collab oct-side" data-oct-side={surface}>
    <style>{COLLABORATION_CSS}</style>
    {view.visible && <>
      {disabled && <button type="button" onClick={refresh}>{t('taskOffline')}</button>}
      {selected ? <TaskDetail key={selected.runId + ':' + selected.turns} run={selected} {...{ t, close, disabled, refresh }}/>
        : !view.selected && <>
          <div className="oct-line">
            <button type="button" onClick={close}><MoveIcon/>{t('taskBottom')}</button>
            <DismissFailedButton runs={dismissibleFailed} disabled={disabled} dismissFailed={dismissFailed} t={t}/>
            {reviewable && <button type="button" onClick={() => { close(); store.review(); }}>{t('taskReviewEntry')}</button>}
          </div>
          <TaskOverview {...{ runs, choose, dismissFailed, disabled, refresh, t }} selected={undefined}/>
        </>}
    </>}
  </div>;
}
