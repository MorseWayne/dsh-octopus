import { isLocalAgentRunLive, type LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';

function formats(locale: string) {
  const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
  const day = { ...clock, month: '2-digit', day: '2-digit' } as const;
  return {
    today: new Intl.DateTimeFormat(locale, clock),
    thisYear: new Intl.DateTimeFormat(locale, day),
    full: new Intl.DateTimeFormat(locale, { ...day, year: 'numeric' }),
  };
}

const local = { zh: formats('zh-CN'), en: formats('en-US') };

function valid(at: number | undefined): at is number {
  return at !== undefined && Number.isSafeInteger(at) && at > 0 && Number.isFinite(new Date(at).getTime());
}

function timestamp(t: Translate, label: 'wtStartedAt' | 'wtEndedAt' | 'wtUpdatedAt' | 'wtMergedAt', at?: number) {
  if (!valid(at)) return null;
  const date = new Date(at);
  const now = new Date();
  const format = local[t('language') === 'zh' ? 'zh' : 'en'];
  const compact = date.getFullYear() !== now.getFullYear() ? format.full
    : date.getMonth() === now.getMonth() && date.getDate() === now.getDate() ? format.today : format.thisYear;
  return <time dateTime={date.toISOString()} title={format.full.format(date)}>
    {t(label, { time: compact.format(date) })}
  </time>;
}

export function DockSummaryTime({ runs, merged, t }: { runs: Run[]; merged?: boolean; t: Translate }) {
  // Each member is stamped separately on publication. The batch sort key can fall back to updatedAt.
  const times = runs.map(r => merged ? r.worktree?.mergedAt : r.updatedAt).filter(valid);
  return times.length ? timestamp(t, merged ? 'wtMergedAt' : 'wtUpdatedAt', Math.max(...times)) : null;
}

export function DockTaskTimes({ run, history, t }: { run: Run; history?: boolean; t: Translate }) {
  const tree = run.worktree;
  const outcome = tree?.agentMerge?.outcome;
  const start = timestamp(t, 'wtStartedAt', run.startedAt);
  const end = !isLocalAgentRunLive(run.phase) && timestamp(t, 'wtEndedAt', run.finishedAt);
  const merge = history && tree?.status === 'merged' && !tree.acknowledgedWithoutProof &&
    outcome !== 'acknowledged' && outcome !== 'ai_covered' && timestamp(t, 'wtMergedAt', tree.mergedAt);
  return start || end || merge ? <span className="wt-times">{start}{end}{merge}</span> : null;
}
