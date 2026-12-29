import * as React from 'react';
import {
  ANALYTICS_RANGES,
  MAX_CUSTOM_DAYS,
  analyticsDateSpan,
  tokenSplit,
  type AnalyticsBreakdownRow,
  type AnalyticsDashboardSnapshot,
  type AnalyticsPeriod,
} from '../../../core/analytics.ts';
import { ensureUnifiedDesignStyles } from '../../design/styles.ts';
import { openWorkbench, type OctopusTab } from '../../octopus-navigation.ts';
import { OctopusSelect, type OctopusSelectOption } from '../../OctopusSelect.tsx';
import type { Translate } from '../../settings-copy.ts';
import { formatCompactRelativeTime } from '../../workbench-grouping.ts';
import { WorkbenchIcon } from '../../WorkbenchControls.tsx';
import {
  analyticsClock,
  fetchAnalyticsSnapshot,
  formatBytes,
  formatCategoryName,
  formatCompactNumber,
  formatDurationCompact,
  formatPercent,
  formatSignedDelta,
  formatTokenCount,
  formatWindowBounds,
  type AnalyticsLocale,
  type FormattedDelta,
} from './analytics-client.ts';
import { ModelUsage } from './ModelUsage.tsx';
import { ensureAnalyticsStyles } from './analytics-styles.ts';
import {
  ActivityTrendChart,
  MiniRing,
  MiniSparkline,
  StackedBar,
  type StackedSegment,
  type TrendMetric,
} from './AnalyticsCharts.tsx';

export interface AnalyticsDashboardProps {
  t: Translate;
  onOpenTab?: (tab: OctopusTab) => void;
}

const RANGE_LABELS = {
  today: 'anToday',
  '1d': 'anRange1d',
  '7d': 'anRange7d',
  '30d': 'anRange30d',
  '90d': 'anRange90d',
  all: 'anRangeAll',
} as const;

const AGY_WINDOW_LABELS = {
  today: 'anAgyWindowToday',
  last7Days: 'anAgyWindow7d',
  allTime: 'anAgyWindowAll',
} as const;

function deltaTone(delta: FormattedDelta | null, positiveIsGood = true): 'good' | 'bad' | 'accent' | undefined {
  if (!delta || delta.tone === 'flat') return undefined;
  if (!positiveIsGood) return 'accent';
  return delta.tone === 'up' ? 'good' : 'bad';
}

function successTone(rate: number | null): 'ok' | 'warn' | 'danger' | undefined {
  if (rate === null) return undefined;
  if (rate >= 0.85) return 'ok';
  if (rate >= 0.65) return 'warn';
  return 'danger';
}

function ringColor(rate: number | null): string {
  const tone = successTone(rate);
  if (tone === 'danger') return 'var(--oct-an-c-danger)';
  if (tone === 'warn') return 'var(--oct-an-c-warn)';
  return 'var(--oct-an-c-success)';
}

function DeltaPill({ delta, positiveIsGood = true, title }: {
  delta: FormattedDelta | null;
  positiveIsGood?: boolean;
  title?: string;
}) {
  if (!delta) return null;
  return (
    <span className="oct-an-delta" data-tone={deltaTone(delta, positiveIsGood)} title={title}>
      {delta.text}
    </span>
  );
}

function DashboardSkeleton() {
  return (
    <div className="oct-an-body" aria-busy="true" aria-live="polite">
      <div className="oct-an-kpi-grid">
        {[0, 1, 2, 3, 4].map(i => (
          <div key={i} className="oct-an-card oct-an-kpi">
            <div className="oct-an-skel" style={{ width: '48%', height: 13 }} />
            <div className="oct-an-skel" style={{ width: '64%', height: 28, marginBlock: '4px' }} />
            <div className="oct-an-skel" style={{ width: '82%', height: 12 }} />
          </div>
        ))}
      </div>
      <div className="oct-an-card">
        <div className="oct-an-skel" style={{ width: '32%', height: 16 }} />
        <div className="oct-an-skel" style={{ width: '100%', height: 200 }} />
      </div>
      <div className="oct-an-two-col">
        <div className="oct-an-card">
          <div className="oct-an-skel" style={{ width: '40%', height: 16 }} />
          <div className="oct-an-skel" style={{ width: '100%', height: 130 }} />
        </div>
        <div className="oct-an-card">
          <div className="oct-an-skel" style={{ width: '40%', height: 16 }} />
          <div className="oct-an-skel" style={{ width: '100%', height: 130 }} />
        </div>
      </div>
    </div>
  );
}

export function AnalyticsDashboard({ t, onOpenTab = openWorkbench }: AnalyticsDashboardProps): React.ReactElement {
  const locale: AnalyticsLocale = t('language') === 'zh' ? 'zh' : 'en';
  const [period, setPeriod] = React.useState<AnalyticsPeriod>({ range: '7d' });
  const { range } = period;
  const [dates, setDates] = React.useState<{ from: string; to?: string } | null>(null);
  const [model, setModel] = React.useState('');
  const [agent, setAgent] = React.useState('');
  const [project, setProject] = React.useState('');
  const [trendMetric, setTrendMetric] = React.useState<TrendMetric>('runs');
  const [breakdownMode, setBreakdownMode] = React.useState<'agent' | 'model'>('agent');
  const [snapshot, setSnapshot] = React.useState<AnalyticsDashboardSnapshot | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const activeControllerRef = React.useRef<AbortController | null>(null);
  const requestSeqRef = React.useRef(0);

  React.useLayoutEffect(() => {
    ensureUnifiedDesignStyles();
    ensureAnalyticsStyles();
  }, []);

  React.useEffect(() => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const seq = ++requestSeqRef.current;
    setError(null);
    setRefreshing(true);

    fetchAnalyticsSnapshot(
      { ...period, ...(model && { model }), ...(agent ? { agent } : {}), ...(project ? { project } : {}) },
      controller.signal,
    )
      .then(data => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setSnapshot(data);
        setLoading(false);
        setRefreshing(false);
      })
      .catch(err => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      controller.abort();
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
    };
  }, [period, model, agent, project, refreshNonce]);

  const clock = React.useMemo(() => analyticsClock(snapshot?.timeZone), [snapshot?.timeZone]);
  const activeRange = period.range === 'custom' && period.from === period.to ? 'single' : range;
  const dateMode = dates && (dates.to === undefined ? 'single' : 'custom');
  const span = dates ? analyticsDateSpan(dates.from, dates.to ?? dates.from) : 0;
  const validDates = span > 0 && span <= MAX_CUSTOM_DAYS;
  function filterOptions(rows: Array<{ key: string; label: string }> = [], current: string, all: string) {
    const options: OctopusSelectOption[] = [
      { value: '', label: all },
      ...rows.map(({ key, label }) => ({ value: key, label, ...(key !== label && { detail: key }) })),
    ];
    if (current && !rows.some(item => item.key === current)) options.push({ value: current, label: current });
    return options;
  }
  const agentOptions = filterOptions(snapshot?.filters.agents, agent, t('anAllAgents'));
  const modelOptions = filterOptions(snapshot?.filters.models, model, t('anAllModels'));
  const projectOptions = filterOptions(snapshot?.filters.projects, project, t('anAllProjects'));

  const activeAgentLabel = agent
    ? snapshot?.filters.agents.find(item => item.key === agent)?.label ?? agent
    : '';
  const activeProjectLabel = project
    ? snapshot?.filters.projects.find(item => item.key === project)?.label ?? project
    : '';

  const overview = snapshot?.overview;
  const split = overview && tokenSplit(overview.tokens);
  const delta = snapshot?.delta ?? null;
  const workspace = snapshot?.workspace;
  const agyUsage = snapshot?.agyUsage;

  const tokenSegments = React.useMemo<StackedSegment[]>(() => {
    if (!overview) return [];
    return [
      {
        key: 'input',
        label: t('anTokenInput'),
        value: overview.tokens.input,
        color: 'var(--oct-an-c-primary)',
        formatted: formatTokenCount(overview.tokens.input),
      },
      {
        key: 'cachedRead',
        label: t('anTokenCacheRead'),
        value: overview.tokens.cachedRead,
        color: 'var(--oct-an-c-cache)',
        formatted: formatTokenCount(overview.tokens.cachedRead),
      },
      {
        key: 'cachedWrite',
        label: t('anTokenCacheWrite'),
        value: overview.tokens.cachedWrite,
        color: 'var(--oct-an-c-warn)',
        formatted: formatTokenCount(overview.tokens.cachedWrite),
      },
      {
        key: 'output',
        label: t('anTokenOutput'),
        value: overview.tokens.output,
        color: 'var(--oct-an-c-output)',
        formatted: formatTokenCount(overview.tokens.output),
      },
      {
        key: 'reasoning',
        label: t('anTokenReasoning'),
        value: overview.tokens.reasoning,
        color: 'var(--oct-an-c-muted)',
        formatted: formatTokenCount(overview.tokens.reasoning),
      },
    ];
  }, [overview, t]);

  const worktreeSegments = React.useMemo<StackedSegment[]>(() => {
    if (!overview) return [];
    const wt = overview.worktrees;
    return [
      { key: 'merged', label: t('anWtMerged'), value: wt.merged, color: 'var(--oct-an-c-success)' },
      { key: 'active', label: t('anWtPending'), value: wt.active, color: 'var(--oct-an-c-warn)' },
      { key: 'handed_off', label: t('anWtHandedOff'), value: wt.handed_off, color: 'var(--oct-an-c-primary)' },
      { key: 'cleaned_empty', label: t('anWtCleanedEmpty'), value: wt.cleaned_empty, color: 'var(--oct-an-c-muted)' },
      { key: 'discarded', label: t('anWtDiscarded'), value: wt.discarded, color: 'color-mix(in srgb, var(--oct-text-muted) 68%, var(--oct-an-c-output))' },
      { key: 'failed', label: t('anWtFailed'), value: wt.failed, color: 'var(--oct-an-c-danger)' },
    ];
  }, [overview, t]);

  const trendLabels = React.useMemo(() => ({
    completed: t('anStatusCompleted'),
    live: t('anStatusLive'),
    killed: t('anStatusKilled'),
    failed: t('anStatusFailed'),
    inputTokens: t('anTokenInput'),
    cacheRead: t('anTokenCacheRead'),
    cacheWrite: t('anTokenCacheWrite'),
    output: t('anOutputTotal'),
    unknown: t('anUnsplit'),
    cost: t('anCost'),
    wallClock: t('anWallClock'),
    parallelSaved: t('anParallelSaved'),
    hoverHint: t('anTrendHoverHint'),
    runs: t('anMetricRuns'),
    turns: t('anTurnsShort'),
    tokens: t('anMetricTokens'),
    cacheHit: t('anCacheHitShort'),
    duration: t('anMetricDuration'),
    saved: t('anSavedShort'),
    chartAria: t('anTrendTitle'),
  }), [t]);

  const breakdownRows: readonly AnalyticsBreakdownRow[] = snapshot
    ? (breakdownMode === 'agent' ? snapshot.agents : snapshot.models).slice(0, 8)
    : [];
  const breakdownMaxRuns = breakdownRows.reduce((max, row) => Math.max(max, row.runs), 1);

  const categoryRows = (snapshot?.categories ?? []).slice(0, 8);
  const categoryMaxRuns = categoryRows.reduce((max, row) => Math.max(max, row.runs), 1);

  const projectRows = (snapshot?.projects ?? []).slice(0, 6);
  const projectMaxRuns = projectRows.reduce((max, row) => Math.max(max, row.runs), 1);

  const totalStorageBytes = (workspace?.worktreeBytes ?? 0) + (workspace?.sessionBytes ?? 0);
  const pendingMerges = (workspace?.worktreesAvailable ? workspace.pendingCount : overview?.worktrees.active) ?? 0;

  const hasFilters = Boolean(agent || model || project);
  const resetFilters = () => {
    if (hasFilters) {
      setAgent('');
      setModel('');
      setProject('');
    } else if (range !== 'all') {
      setPeriod({ range: 'all' });
      setDates(null);
    }
  };

  return (
    <section
      className="oct-ds-root oct-an"
      data-analytics-dashboard="true"
      data-refreshing={refreshing && !loading ? 'true' : undefined}
      aria-label={t('anTitle')}
    >
      {/* Top Control Bar */}
      <header className="oct-an-header">
        <div className="oct-an-heading">
          <div className="oct-an-title-row">
            <h2 className="oct-an-title">{t('anTitle')}</h2>
            {overview && overview.liveRuns > 0 && (
              <span className="oct-an-live-pill">
                <span className="oct-an-live-dot" aria-hidden="true" />
                {t('anLiveRuns', { count: overview.liveRuns })}
              </span>
            )}
          </div>
          <p className="oct-an-subtitle">
            {snapshot ? (
              <>
                <span>{formatWindowBounds(snapshot.start, snapshot.end, snapshot.bucket, locale, clock)}</span>
                <span aria-hidden="true">·</span>
                <span>{t('anTrackedRuns', { count: formatCompactNumber(snapshot.overview.runs) })}</span>
              </>
            ) : (
              <span>{t('anSubtitleLoading')}</span>
            )}
          </p>
        </div>

        <div className="oct-an-controls">
          <div className="oct-ds-segmented" role="tablist" aria-label={t('anRangeLabel')}>
            {ANALYTICS_RANGES.map(item => (
              <button
                key={item}
                type="button"
                role="tab"
                className="oct-ds-seg-item"
                aria-selected={!dates && range === item}
                data-range={item}
                onClick={() => { setPeriod({ range: item }); setDates(null); }}
              >
                {t(RANGE_LABELS[item])}
              </button>
            ))}
            {(['single', 'custom'] as const).map(mode => (
              <button key={mode} type="button" role="tab" className="oct-ds-seg-item" data-range={mode}
                aria-selected={(dateMode ?? activeRange) === mode} aria-expanded={dateMode === mode}
                onClick={() => {
                  const last = clock(snapshot ? snapshot.end - 1 : Date.now()).date;
                  setDates(dateMode === mode ? null : mode === 'single' ? { from: last }
                    : { from: clock(snapshot?.start ?? Date.now()).date, to: last });
                }}>
                {t(mode === 'single' ? 'anSingleDay' : 'anCustom')}
              </button>
            ))}
          </div>

          <div className="oct-an-filter-select">
            <OctopusSelect
              size="sm"
              aria-label={t('anFilterAgent')}
              searchable={false}
              value={agent}
              onChange={setAgent}
              options={agentOptions}
            />
          </div>

          <div className="oct-an-filter-select">
            <OctopusSelect size="sm" aria-label={t('anFilterModel')} value={model}
              onChange={setModel} options={modelOptions} minMenuWidth={220} />
          </div>

          <div className="oct-an-filter-select">
            <OctopusSelect
              size="sm"
              aria-label={t('anFilterProject')}
              value={project}
              onChange={setProject}
              options={projectOptions}
              minMenuWidth={220}
            />
          </div>

          <button
            type="button"
            className="oct-an-refresh-btn"
            aria-label={t('anRefresh')}
            title={t('anRefresh')}
            disabled={refreshing}
            onClick={() => setRefreshNonce(n => n + 1)}
          >
            <span className={refreshing ? 'oct-an-spin' : undefined} style={{ display: 'inline-flex' }}>
              <WorkbenchIcon name="refresh" />
            </span>
          </button>
        </div>
      </header>

      {dates && (
        <div className="oct-an-dates" role="group" aria-label={t(dateMode === 'single' ? 'anSingleDay' : 'anCustom')}>
          <label>{t(dateMode === 'single' ? 'anDate' : 'anFrom')} <input type="date" value={dates.from}
            onChange={event => setDates({ ...dates, from: event.target.value })} /></label>
          {dates.to !== undefined && (
            <label>{t('anTo')} <input type="date" value={dates.to}
              onChange={event => setDates({ ...dates, to: event.target.value })} /></label>
          )}
          <button type="button" className="oct-ds-btn" data-size="sm" data-tone="primary" disabled={!validDates}
            onClick={() => {
              setPeriod({ range: 'custom', from: dates.from, to: dates.to ?? dates.from });
              setDates(null);
            }}>{t('anApplyDates')}</button>
          <span>{validDates ? snapshot?.timeZone : t('anInvalidDates', { max: MAX_CUSTOM_DAYS })}</span>
        </div>
      )}

      {/* Active Filter Chips */}
      {hasFilters && (
        <div className="oct-an-active-filters" role="region" aria-label={t('anActiveFilters')}>
          <span>{t('anFilteredBy')}</span>
          {agent && (
            <button
              type="button"
              className="oct-an-filter-chip"
              data-filter-chip="agent"
              onClick={() => setAgent('')}
            >
              <span>{t('anFilterAgent')}: {activeAgentLabel}</span>
              <span aria-hidden="true">×</span>
            </button>
          )}
          {model && (
            <button type="button" className="oct-an-filter-chip" data-filter-chip="model" onClick={() => setModel('')}>
              <span>{t('anFilterModel')}: {model}</span>
              <span aria-hidden="true">×</span>
            </button>
          )}
          {project && (
            <button
              type="button"
              className="oct-an-filter-chip"
              data-filter-chip="project"
              onClick={() => setProject('')}
            >
              <span>{t('anFilterProject')}: {activeProjectLabel}</span>
              <span aria-hidden="true">×</span>
            </button>
          )}
          <button type="button" className="oct-an-clear-link" onClick={resetFilters}>
            {t('anResetFilters')}
          </button>
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="oct-ds-notice" data-tone="danger" role="alert">
          <span>{t('anErrorBanner', { message: error })}</span>
          <button
            type="button"
            className="oct-ds-btn"
            data-size="sm"
            onClick={() => setRefreshNonce(n => n + 1)}
          >
            {t('anRetry')}
          </button>
        </div>
      )}

      {/* Initial Loading Skeleton */}
      {loading && !snapshot ? (
        <DashboardSkeleton />
      ) : snapshot && overview ? (
        overview.runs === 0 ? (
          <div className="oct-an-empty" data-analytics-empty="true">
            <h3>{hasFilters || range !== 'all' ? t('anEmptyFilteredTitle') : t('anEmptyFreshTitle')}</h3>
            <p>{hasFilters || range !== 'all' ? t('anEmptyFilteredDesc') : t('anEmptyFreshDesc')}</p>
            {(hasFilters || range !== 'all') && (
              <button
                type="button"
                className="oct-ds-btn"
                data-tone="primary"
                onClick={resetFilters}
              >
                {hasFilters ? t('anResetFilters') : t('anViewAllTime')}
              </button>
            )}
          </div>
        ) : (
          <div className="oct-an-body">
            {/* 5-Card Hero KPI Strip */}
            <div className="oct-an-kpi-grid" data-analytics-kpis="true">
              {/* 1. Runs & Turns */}
              <article className="oct-an-card oct-an-kpi">
                <div className="oct-an-kpi-head">
                  <span className="oct-an-kpi-label">{t('anKpiRuns')}</span>
                  <DeltaPill
                    delta={formatSignedDelta(delta?.runs, 'count', locale)}
                    title={t('anDeltaPrevWindow')}
                  />
                </div>
                <div className="oct-an-kpi-main">
                  <div className="oct-an-kpi-value-wrap">
                    <span className="oct-an-kpi-value">{formatCompactNumber(overview.runs)}</span>
                    <span className="oct-an-card-sub">
                      {t('anKpiTurns', { count: formatCompactNumber(overview.turns) })}
                    </span>
                  </div>
                  <MiniSparkline
                    values={snapshot.series.map(point => point.runs)}
                    ariaLabel={t('anKpiRuns')}
                  />
                </div>
                <div className="oct-an-kpi-foot">
                  <div className="oct-an-kpi-meta">
                    <span>{t('anSplitReadOnly', { count: overview.readOnlyRuns })}</span>
                    <span>{t('anSplitWorktree', { count: overview.worktreeRuns })}</span>
                  </div>
                </div>
              </article>

              {/* 2. Success & Merge Rate */}
              <article className="oct-an-card oct-an-kpi">
                <div className="oct-an-kpi-head">
                  <span className="oct-an-kpi-label">{t('anKpiSuccess')}</span>
                  <DeltaPill
                    delta={formatSignedDelta(delta?.successRate, 'pts', locale)}
                    title={t('anDeltaPrevWindow')}
                  />
                </div>
                <div className="oct-an-kpi-main">
                  <div className="oct-an-kpi-value-wrap">
                    <span className="oct-an-kpi-value">{formatPercent(overview.successRate)}</span>
                    <span className="oct-an-card-sub">
                      {t('anKpiMergeRate', { rate: formatPercent(overview.mergeRate) })}
                    </span>
                  </div>
                  <MiniRing
                    fraction={overview.successRate}
                    color={ringColor(overview.successRate)}
                    ariaLabel={t('anKpiSuccess')}
                  />
                </div>
                <div className="oct-an-kpi-foot">
                  <div className="oct-an-kpi-meta">
                    <span>{t('anOutcomeSummary', {
                      completed: overview.completed,
                      failed: overview.failed,
                      killed: overview.killed,
                    })}</span>
                  </div>
                </div>
              </article>

              {/* 3. Tokens & Cache Efficiency */}
              <article className="oct-an-card oct-an-kpi">
                <div className="oct-an-kpi-head">
                  <span className="oct-an-kpi-label">{t('anKpiTokens')}</span>
                  <DeltaPill
                    delta={formatSignedDelta(delta?.tokens, 'tokens', locale)}
                    positiveIsGood={false}
                    title={t('anDeltaPrevWindow')}
                  />
                </div>
                <div className="oct-an-kpi-main">
                  <div className="oct-an-kpi-value-wrap" style={{ width: '100%' }}>
                    <span className="oct-an-kpi-value">{formatTokenCount(overview.tokens.total)}</span>
                    {overview.cacheHitRate !== null && (
                      <span className="oct-an-kpi-highlight">
                        {t('anCacheHitBadge', { rate: formatPercent(overview.cacheHitRate) })}
                      </span>
                    )}
                  </div>
                </div>
                <div className="oct-an-kpi-foot">
                  <StackedBar segments={tokenSegments} height={6} ariaLabel={t('anKpiTokens')} />
                  <div className="oct-an-kpi-meta">
                    {overview.tokenReportedRuns < overview.runs ? (
                      <span>{t('anTokenCoveragePartial', { reported: overview.tokenReportedRuns, total: overview.runs })}</span>
                    ) : split?.unclassified ? (
                      <span>{t('anUnsplit')} {formatTokenCount(split.unclassified)}</span>
                    ) : split && (
                      <span>
                        {t('anTokenInOut', {
                          input: formatTokenCount(split.input),
                          output: formatTokenCount(split.output),
                        })}
                      </span>
                    )}
                  </div>
                </div>
              </article>

              {/* 4. Duration & Parallel Savings */}
              <article className="oct-an-card oct-an-kpi">
                <div className="oct-an-kpi-head">
                  <span className="oct-an-kpi-label">{t('anKpiDuration')}</span>
                  <DeltaPill
                    delta={formatSignedDelta(delta?.totalDurationMs, 'duration', locale)}
                    positiveIsGood={false}
                    title={t('anDeltaPrevWindow')}
                  />
                </div>
                <div className="oct-an-kpi-main">
                  <div className="oct-an-kpi-value-wrap" style={{ width: '100%' }}>
                    <span className="oct-an-kpi-value">
                      {formatDurationCompact(overview.totalDurationMs, locale)}
                    </span>
                    {overview.parallelSavedMs > 0 ? (
                      <span className="oct-an-kpi-highlight" data-tone="accent">
                        {t('anParallelSavedBadge', { time: formatDurationCompact(overview.parallelSavedMs, locale) })}
                      </span>
                    ) : (
                      <span className="oct-an-card-sub">
                        {t('anWallClockLabel', { time: formatDurationCompact(overview.wallClockMs, locale) })}
                      </span>
                    )}
                  </div>
                </div>
                <div className="oct-an-kpi-foot">
                  <div className="oct-an-kpi-meta">
                    <span>P50 <strong>{formatDurationCompact(overview.medianDurationMs, locale)}</strong></span>
                    <span>{t('anAvgShort')} <strong>{formatDurationCompact(overview.avgDurationMs, locale)}</strong></span>
                  </div>
                </div>
              </article>

              {/* 5. Workspace Health */}
              <article className="oct-an-card oct-an-kpi">
                <div className="oct-an-kpi-head">
                  <span className="oct-an-kpi-label">{t('anKpiWorkspace')}</span>
                  {pendingMerges > 0 && (
                    <span className="oct-an-pill" data-tone="warn">
                      {t('anPendingBadge', { count: pendingMerges })}
                    </span>
                  )}
                </div>
                <div className="oct-an-kpi-main">
                  <div className="oct-an-kpi-value-wrap">
                    <span className="oct-an-kpi-value">
                      {workspace?.worktreesAvailable ? formatBytes(totalStorageBytes) : '—'}
                    </span>
                    <span className="oct-an-card-sub">
                      {workspace?.worktreesAvailable
                        ? t('anWorkspaceCounts', {
                          worktrees: workspace.worktreeCount,
                          sessions: workspace.sessionCount,
                        })
                        : t('anPendingBadge', { count: pendingMerges })}
                    </span>
                  </div>
                </div>
                <div className="oct-an-kpi-foot">
                  <div className="oct-an-kpi-actions">
                    <button
                      type="button"
                      className="oct-an-link-btn"
                      onClick={() => onOpenTab('worktrees')}
                    >
                      {t('wtWorktrees')} →
                    </button>
                    <button
                      type="button"
                      className="oct-an-link-btn"
                      onClick={() => onOpenTab('sessions')}
                    >
                      {t('sessionTab')} →
                    </button>
                  </div>
                </div>
              </article>
            </div>

            <ModelUsage snapshot={snapshot} t={t} onModel={setModel} />

            {/* Main Activity Trend Card */}
            <article className="oct-an-card" data-analytics-trend="true">
              <div className="oct-an-card-head">
                <div className="oct-an-card-title-group">
                  <h3 className="oct-an-card-title">{t('anTrendTitle')}</h3>
                  <p className="oct-an-card-sub">
                    {t(snapshot.bucket === 'hour' ? 'anBucketHourly' : snapshot.bucket === 'week' ? 'anBucketWeekly' : 'anBucketDaily')}
                  </p>
                </div>
                <div className="oct-ds-segmented" role="tablist" aria-label={t('anTrendMetricLabel')}>
                  {(['runs', 'tokens', 'cost', 'duration'] as const).map(item => (
                    <button
                      key={item}
                      type="button"
                      role="tab"
                      className="oct-ds-seg-item"
                      aria-selected={trendMetric === item}
                      data-trend-metric={item}
                      onClick={() => setTrendMetric(item)}
                    >
                      {t(item === 'runs' ? 'anMetricRuns' : item === 'tokens' ? 'anMetricTokens' : item === 'cost' ? 'anMetricCost' : 'anMetricDuration')}
                    </button>
                  ))}
                </div>
              </div>

              {trendMetric === 'cost' && !overview.pricedRuns ? (
                <div className="oct-an-empty oct-an-empty-inline">{t('anNoCost')}</div>
              ) : (
                <ActivityTrendChart
                  clock={clock}
                  series={snapshot.series}
                  bucket={snapshot.bucket}
                  metric={trendMetric}
                  locale={locale}
                  labels={trendLabels}
                />
              )}
            </article>

            {/* Two-Column Independent Stacks (Agents + Projects | Categories + AGY Health) */}
            <div className="oct-an-two-col">
              <div className="oct-an-col">
                {/* Left Top: Agents & Models */}
                <article className="oct-an-card" data-analytics-breakdown="agents-models">
                <div className="oct-an-card-head">
                  <div className="oct-an-card-title-group">
                    <h3 className="oct-an-card-title">{t('anAgentsModelsTitle')}</h3>
                    <p className="oct-an-card-sub">
                      {breakdownMode === 'agent' ? t('anClickAgentHint') : t('anModelsSubtitle')}
                    </p>
                  </div>
                  <div className="oct-ds-segmented" role="tablist" aria-label={t('anAgentsModelsTitle')}>
                    <button
                      type="button"
                      role="tab"
                      className="oct-ds-seg-item"
                      aria-selected={breakdownMode === 'agent'}
                      data-breakdown-mode="agent"
                      onClick={() => setBreakdownMode('agent')}
                    >
                      {t('anByAgent')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="oct-ds-seg-item"
                      aria-selected={breakdownMode === 'model'}
                      data-breakdown-mode="model"
                      onClick={() => setBreakdownMode('model')}
                    >
                      {t('anByModel')}
                    </button>
                  </div>
                </div>

                {breakdownRows.length === 0 ? (
                  <div className="oct-an-empty oct-an-empty-inline">{t('anNoBreakdown')}</div>
                ) : (
                  <div className="oct-an-list">
                    {breakdownRows.map(row => {
                      const share = overview.runs > 0 ? row.runs / overview.runs : 0;
                      const barPct = (row.runs / breakdownMaxRuns) * 100;
                      const isAgentFilter = breakdownMode === 'agent';
                      const isSelected = (isAgentFilter ? agent : model) === row.key;
                      const content = (
                        <>
                          <div className="oct-an-row-top">
                            <div className="oct-an-row-name-wrap">
                              <span className="oct-an-row-name" title={row.label}>{row.label}</span>
                              {row.label !== row.key && (
                                <span className="oct-an-row-code" title={row.key}>{row.key}</span>
                              )}
                            </div>
                            <span className="oct-an-row-count">
                              <strong>{formatCompactNumber(row.runs)}</strong>
                              <span>{formatPercent(share, 0)}</span>
                            </span>
                          </div>
                          <div className="oct-an-bar-track">
                            <div className="oct-an-bar-fill" style={{ width: `${Math.max(3, barPct).toFixed(1)}%` }} />
                          </div>
                          <div className="oct-an-row-stats">
                            <span className="oct-an-pill" data-tone={successTone(row.successRate)}>
                              {t('anSuccessShort')} {formatPercent(row.successRate, 0)}
                            </span>
                            <span>P50 {formatDurationCompact(row.medianDurationMs, locale)}</span>
                            <span>{formatTokenCount(row.tokens.total)} tok</span>
                            {row.cacheHitRate !== null && (
                              <span>{t('anCacheHitShort')} {formatPercent(row.cacheHitRate, 0)}</span>
                            )}
                          </div>
                        </>
                      );

                      return (
                        <button
                          key={row.key}
                          type="button"
                          className="oct-an-row-item"
                          data-clickable="true"
                          data-active={isSelected ? 'true' : undefined}
                          data-agent-row={isAgentFilter ? row.key : undefined}
                          data-model-row={isAgentFilter ? undefined : row.key}
                          aria-pressed={isSelected}
                          onClick={() => (isAgentFilter ? setAgent : setModel)(isSelected ? '' : row.key)}
                        >
                          {content}
                        </button>
                      );
                    })}
                  </div>
                )}
              </article>

              {/* Left Bottom: Projects & Worktree Delivery */}
              <article className="oct-an-card" data-analytics-insights="projects-worktrees">
                <div className="oct-an-card-head">
                  <div className="oct-an-card-title-group">
                    <h3 className="oct-an-card-title">{t('anProjectsDeliveryTitle')}</h3>
                    <p className="oct-an-card-sub">{t('anClickProjectHint')}</p>
                  </div>
                  {pendingMerges > 0 && (
                    <button
                      type="button"
                      className="oct-an-link-btn"
                      onClick={() => onOpenTab('worktrees')}
                    >
                      {t('anReviewPending', { count: pendingMerges })} →
                    </button>
                  )}
                </div>

                {/* Worktree Lifecycle Funnel */}
                <div className="oct-an-funnel">
                  <div className="oct-an-funnel-head">
                    <strong>{t('anWtFunnelTitle')}</strong>
                    <span className="oct-an-card-sub">
                      {overview.worktreeRuns > 0
                        ? t('anWtFunnelSummary', {
                          total: overview.worktreeRuns,
                          rate: formatPercent(overview.mergeRate),
                        })
                        : t('anWtFunnelEmpty')}
                    </span>
                  </div>
                  {overview.worktreeRuns > 0 && (
                    <StackedBar
                      segments={worktreeSegments}
                      height={9}
                      showLegend
                      ariaLabel={t('anWtFunnelTitle')}
                    />
                  )}
                </div>

                {/* Project Leaderboard */}
                {projectRows.length === 0 ? (
                  <div className="oct-an-empty oct-an-empty-inline">{t('anNoBreakdown')}</div>
                ) : (
                  <div className="oct-an-list">
                    {projectRows.map(row => {
                      const barPct = (row.runs / projectMaxRuns) * 100;
                      const isSelected = project === row.key;
                      return (
                        <button
                          key={row.key}
                          type="button"
                          className="oct-an-row-item"
                          data-clickable="true"
                          data-active={isSelected ? 'true' : undefined}
                          data-project-row={row.key}
                          aria-pressed={isSelected}
                          onClick={() => setProject(prev => (prev === row.key ? '' : row.key))}
                        >
                          <div className="oct-an-row-top">
                            <div className="oct-an-row-name-wrap">
                              <span className="oct-an-row-name" title={row.key}>{row.label}</span>
                            </div>
                            <span className="oct-an-row-count">
                              <strong>{formatCompactNumber(row.runs)}</strong>
                              <span>{t('anRunsUnit')}</span>
                            </span>
                          </div>
                          <div className="oct-an-bar-track">
                            <div
                              className="oct-an-bar-fill"
                              style={{
                                width: `${Math.max(3, barPct).toFixed(1)}%`,
                                background: 'var(--oct-an-c-cache)',
                              }}
                            />
                          </div>
                          <div className="oct-an-row-stats">
                            <span>{formatTokenCount(row.tokens.total)} tok</span>
                            {row.worktreeRuns > 0 && (
                              <span className="oct-an-pill" data-tone="ok">
                                {t('anProjectMerged', { merged: row.worktrees.merged, total: row.worktreeRuns })}
                              </span>
                            )}
                            <span>P50 {formatDurationCompact(row.medianDurationMs, locale)}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </article>
              </div>

              <div className="oct-an-col">
                {/* Right Top: Routing Categories */}
                <article className="oct-an-card" data-analytics-breakdown="categories">
                  <div className="oct-an-card-head">
                    <div className="oct-an-card-title-group">
                      <h3 className="oct-an-card-title">{t('anCategoriesTitle')}</h3>
                      <p className="oct-an-card-sub">{t('anCategoriesSubtitle')}</p>
                    </div>
                  </div>

                  {categoryRows.length === 0 ? (
                    <div className="oct-an-empty oct-an-empty-inline">{t('anNoBreakdown')}</div>
                  ) : (
                    <div className="oct-an-list">
                      {categoryRows.map(row => {
                        const share = overview.runs > 0 ? row.runs / overview.runs : 0;
                        const barPct = (row.runs / categoryMaxRuns) * 100;
                        const displayName = formatCategoryName(row.key, locale);
                        return (
                          <div key={row.key} className="oct-an-row-item">
                            <div className="oct-an-row-top">
                              <div className="oct-an-row-name-wrap">
                                <span className="oct-an-row-name" title={displayName}>{displayName}</span>
                                {displayName !== row.key && (
                                  <span className="oct-an-row-code" title={row.key}>{row.key}</span>
                                )}
                              </div>
                              <span className="oct-an-row-count">
                                <strong>{formatCompactNumber(row.runs)}</strong>
                                <span>{formatPercent(share, 0)}</span>
                              </span>
                            </div>
                            <div className="oct-an-bar-track">
                              <div
                                className="oct-an-bar-fill"
                                style={{
                                  width: `${Math.max(3, barPct).toFixed(1)}%`,
                                  background: 'var(--oct-an-c-output)',
                                }}
                              />
                            </div>
                            <div className="oct-an-row-stats">
                              <span className="oct-an-pill" data-tone={successTone(row.successRate)}>
                                {t('anSuccessShort')} {formatPercent(row.successRate, 0)}
                              </span>
                              <span>P50 {formatDurationCompact(row.medianDurationMs, locale)}</span>
                              <span>{formatTokenCount(row.tokens.total)} tok</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </article>

                {/* Right Bottom: AGY Account & Rate-Limit Health */}
                <article className="oct-an-card" data-analytics-insights="agy-health">
                <div className="oct-an-card-head">
                  <div className="oct-an-card-title-group">
                    <h3 className="oct-an-card-title">{t('anAgyTitle')}</h3>
                    <p className="oct-an-card-sub">{t('anAgySubtitle')}</p>
                  </div>
                  {agyUsage?.available && (
                    <span className="oct-an-pill" data-tone="accent">
                      {t(AGY_WINDOW_LABELS[agyUsage.window])}
                    </span>
                  )}
                </div>

                {agyUsage?.available ? (
                  <>
                    <div className="oct-an-agy-strip">
                      <div className="oct-an-mini-stat">
                        <span>{t('anAgyRequests')}</span>
                        <strong>{formatCompactNumber(agyUsage.totals.requests)}</strong>
                      </div>
                      <div
                        className="oct-an-mini-stat"
                        data-tone={agyUsage.totals.rateLimited > 0 ? 'warn' : undefined}
                      >
                        <span>{t('anAgyRateLimited')}</span>
                        <strong>{formatCompactNumber(agyUsage.totals.rateLimited)}</strong>
                      </div>
                      <div
                        className="oct-an-mini-stat"
                        data-tone={agyUsage.totals.failed > 0 ? 'danger' : undefined}
                      >
                        <span>{t('anAgyFailed')}</span>
                        <strong>{formatCompactNumber(agyUsage.totals.failed)}</strong>
                      </div>
                      <div className="oct-an-mini-stat">
                        <span>{t('anMetricTokens')}</span>
                        <strong>{formatTokenCount(agyUsage.totals.totalTokens)}</strong>
                      </div>
                    </div>

                    {agyUsage.accounts.length === 0 ? (
                      <div className="oct-an-empty oct-an-empty-inline">{t('anAgyNoWindowUsage')}</div>
                    ) : (
                      <div className="oct-an-list">
                        {(() => {
                          const maxTokens = Math.max(
                            ...agyUsage.accounts.map(acc => acc.totalTokens || acc.requests),
                            1,
                          );
                          return agyUsage.accounts.map(acc => {
                            const basis = acc.totalTokens > 0 ? acc.totalTokens : acc.requests;
                            const barPct = (basis / maxTokens) * 100;
                            return (
                              <div key={acc.accountId} className="oct-an-row-item">
                                <div className="oct-an-row-top">
                                  <div className="oct-an-row-name-wrap">
                                    <span className="oct-an-row-name" title={acc.accountLabel}>
                                      {acc.accountLabel}
                                    </span>
                                    {acc.historical && (
                                      <span className="oct-an-pill">{t('anAgyHistorical')}</span>
                                    )}
                                  </div>
                                  <span className="oct-an-row-count">
                                    <strong>{formatTokenCount(acc.totalTokens)}</strong>
                                    <span>tok</span>
                                  </span>
                                </div>
                                <div className="oct-an-bar-track">
                                  <div
                                    className="oct-an-bar-fill"
                                    style={{
                                      width: `${Math.max(3, barPct).toFixed(1)}%`,
                                      background: acc.rateLimited > 0 ? 'var(--oct-an-c-warn)' : 'var(--oct-an-c-primary)',
                                    }}
                                  />
                                </div>
                                <div className="oct-an-row-stats">
                                  <span>{t('anAgyReqCount', { count: formatCompactNumber(acc.requests) })}</span>
                                  {acc.cacheHitRate !== null && (
                                    <span>{t('anCacheHitShort')} {formatPercent(acc.cacheHitRate, 0)}</span>
                                  )}
                                  {acc.rateLimited > 0 && (
                                    <span className="oct-an-pill" data-tone="warn">
                                      429 × {acc.rateLimited}
                                    </span>
                                  )}
                                  {acc.failed > 0 && (
                                    <span className="oct-an-pill" data-tone="danger">
                                      {t('anStatusFailed')} × {acc.failed}
                                    </span>
                                  )}
                                  {acc.lastUsedAt !== null && (
                                    <span>
                                      {t('anLastUsed', {
                                        time: formatCompactRelativeTime(acc.lastUsedAt, snapshot.generatedAt, locale),
                                      })}
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          });
                        })()}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="oct-an-empty oct-an-empty-inline">
                    <p>{t('anAgyInactiveDesc')}</p>
                  </div>
                )}
              </article>
              </div>
            </div>
          </div>
        )
      ) : null}
    </section>
  );
}
