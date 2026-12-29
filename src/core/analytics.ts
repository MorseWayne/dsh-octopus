import { localDateKey } from './agy-account-usage.ts';
import { estimateRunCostUsd } from './analytics-cost.ts';
import type { AccountUsageSnapshot, AccountUsageWindowKey, UsageCounter } from './agy-types.ts';
import type { SessionSummary } from './agent-sessions.ts';
import { isEmptyCleanedWorktree, isLocalAgentRunLive, runTokenCount,
  type LocalAgentRunPhase, type LocalAgentRunSnapshot } from './local-agent-runs.ts';
import { tokenCount, turnTelemetry, type LocalAgentTokens } from './local-agent-telemetry.ts';

export const LOCAL_AGENT_ANALYTICS_PATH = 'api/octopus/analytics';
export const ANALYTICS_RANGES = ['today', '1d', '7d', '30d', '90d', 'all'] as const;
export type AnalyticsRange = typeof ANALYTICS_RANGES[number];
export type AnalyticsPeriod = { range: AnalyticsRange } | { range: 'custom'; from: string; to: string };
export type AnalyticsQuery = AnalyticsPeriod & {
  model?: string;
  agent?: string;
  project?: string;
};

export interface AnalyticsTokenBuckets {
  input: number;
  cachedRead: number;
  cachedWrite: number;
  output: number;
  reasoning: number;
  total: number;
  reported: boolean;
}

export function tokenSplit(tokens: AnalyticsTokenBuckets) {
  const input = tokens.input + tokens.cachedRead + tokens.cachedWrite;
  const output = tokens.output + tokens.reasoning;
  return { input, output, unclassified: Math.max(0, tokens.total - input - output) };
}

export type AnalyticsWorktreeOutcome = 'none' | 'active' | 'merged' | 'discarded' | 'handed_off' | 'cleaned_empty' | 'failed';
export interface AnalyticsRunRecord {
  runId: string;
  startedAt: number;
  finishedAt?: number;
  updatedAt: number;
  durationMs: number;
  turns: number;
  phase: LocalAgentRunPhase;
  agent: string;
  agentLabel?: string;
  model?: string;
  category?: string;
  accountId?: string;
  project?: string;
  projectName?: string;
  readOnly: boolean;
  worktreeOutcome: AnalyticsWorktreeOutcome;
  tokens: AnalyticsTokenBuckets;
}

export interface AnalyticsUsage {
  runs: number;
  tokens: AnalyticsTokenBuckets;
  tokenReportedRuns: number;
  estimatedCostUsd: number | null;
  pricedRuns: number;
}

export interface AnalyticsDailyUsage extends AnalyticsUsage {
  date: string;
  models: Array<AnalyticsUsage & { key: string }>;
}

export interface AnalyticsOverview extends AnalyticsUsage {
  liveRuns: number;
  turns: number;
  readOnlyRuns: number;
  worktreeRuns: number;
  completed: number;
  failed: number;
  killed: number;
  successRate: number | null;
  worktrees: Record<Exclude<AnalyticsWorktreeOutcome, 'none'>, number>;
  mergeRate: number | null;
  cacheHitRate: number | null;
  totalDurationMs: number;
  medianDurationMs: number | null;
  avgDurationMs: number | null;
  wallClockMs: number;
  parallelSavedMs: number;
}

/** Absolute changes from the previous window. Rates are differences of fractions. */
export interface AnalyticsDelta {
  runs: number;
  turns: number;
  tokens: number;
  totalDurationMs: number;
  parallelSavedMs: number;
  successRate: number | null;
  mergeRate: number | null;
  cacheHitRate: number | null;
}

export interface AnalyticsSeriesPoint extends AnalyticsOverview {
  start: number;
  end: number;
}

export interface AnalyticsBreakdownRow extends AnalyticsOverview {
  key: string;
  label: string;
}

export interface AnalyticsAgyAccountRow extends UsageCounter {
  accountId: string;
  accountLabel: string;
  historical: boolean;
  lastUsedAt: number | null;
  cacheHitRate: number | null;
}

export interface AnalyticsAgySummary {
  available: boolean;
  window: AccountUsageWindowKey;
  updatedAt: number;
  totals: UsageCounter;
  accounts: AnalyticsAgyAccountRow[];
}

export interface AnalyticsWorkspaceHealth {
  scannedAt?: number;
  worktreesAvailable: boolean;
  worktreeCount: number;
  worktreeBytes: number;
  pendingCount: number;
  orphanCount: number;
  safeCleanBytes: number;
  sessionCount: number;
  sessionBytes: number;
}

export interface AnalyticsFilterOptions {
  models: Array<{ key: string; label: string }>;
  agents: Array<{ key: string; label: string }>;
  projects: Array<{ key: string; label: string }>;
}

export type AnalyticsDashboardSnapshot = AnalyticsQuery & {
  timeZone: string;
  daily: AnalyticsDailyUsage[];
  generatedAt: number;
  start: number;
  end: number;
  bucket: 'hour' | 'day' | 'week';
  overview: AnalyticsOverview;
  delta: AnalyticsDelta | null;
  series: AnalyticsSeriesPoint[];
  agents: AnalyticsBreakdownRow[];
  models: AnalyticsBreakdownRow[];
  categories: AnalyticsBreakdownRow[];
  projects: AnalyticsBreakdownRow[];
  filters: AnalyticsFilterOptions;
  agyUsage?: AnalyticsAgySummary;
  workspace?: AnalyticsWorkspaceHealth;
};

export interface BuildAnalyticsInput {
  query: AnalyticsQuery;
  records: readonly AnalyticsRunRecord[];
  now: number;
  accountUsage?: AccountUsageSnapshot;
  workspace?: AnalyticsWorkspaceHealth;
}

function buckets(sample: LocalAgentTokens = {}): AnalyticsTokenBuckets {
  const values = [sample.input, sample.cachedRead, sample.cachedWrite, sample.output, sample.reasoning].map(tokenCount);
  const [input = 0, cachedRead = 0, cachedWrite = 0, output = 0, reasoning = 0] = values;
  const total = tokenCount(sample.total);
  return { input, cachedRead, cachedWrite, output, reasoning,
    total: total ?? input + cachedRead + cachedWrite + output + reasoning,
    reported: total !== undefined || values.some(value => value !== undefined) };
}

function projectFields(path?: string) {
  const project = typeof path === 'string' && path.trim();
  return project ? { project, projectName: project.split(/[\\/]/).filter(Boolean).at(-1) || project } : {};
}

function nonnegative(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function analyticsRecordFromRun(run: LocalAgentRunSnapshot): AnalyticsRunRecord {
  const { runId, phase, worktree, agentLabel, model, category, accountId, readOnly, finishedAt } = run;
  const startedAt = nonnegative(run.startedAt) ? run.startedAt : run.updatedAt;
  const updatedAt = nonnegative(run.updatedAt) ? run.updatedAt : startedAt;
  const end = nonnegative(finishedAt) ? finishedAt : updatedAt;
  const sample = run.telemetry?.cumulative ?? (run.usage && turnTelemetry(run.agent, run.turns ?? 1, run.usage));
  const tokens = buckets(sample);
  if (!run.telemetry && sample?.total === undefined) {
    const legacy = tokenCount(runTokenCount(run.usage));
    if (legacy !== undefined) { tokens.total = legacy; tokens.reported = true; }
  }
  return {
    runId, phase, startedAt, updatedAt, ...(nonnegative(finishedAt) && { finishedAt }),
    durationMs: end < startedAt ? 0 : nonnegative(run.durationMs) ? run.durationMs : end - startedAt,
    turns: run.turns ?? 1, agent: (typeof run.agent === 'string' && run.agent.trim()) || 'unknown', ...(agentLabel && { agentLabel }),
    ...(model && { model }), ...(category && { category }), ...(accountId && { accountId }),
    ...projectFields(worktree?.repoRoot || run.cwd), readOnly,
    worktreeOutcome: !worktree ? 'none' : isEmptyCleanedWorktree(worktree) ? 'cleaned_empty' :
      worktree.status === 'active' && phase === 'failed' ? 'failed' : worktree.status,
    tokens,
  };
}

export function analyticsRecordFromSummary(summary: SessionSummary): AnalyticsRunRecord {
  const { runId, updatedAt, phase, model, accountId, totalTokens } = summary;
  const startedAt = nonnegative(summary.createdAt) ? summary.createdAt : Math.max(0, updatedAt - (summary.durationMs ?? 0));
  return {
    runId, phase, startedAt, updatedAt, ...(!isLocalAgentRunLive(phase) && { finishedAt: updatedAt }),
    durationMs: updatedAt < startedAt ? 0 : Math.max(0, summary.durationMs ?? updatedAt - startedAt), turns: summary.turns ?? 1,
    agent: summary.agent?.trim() || 'unknown', ...(model && { model }), ...(accountId && { accountId }),
    ...projectFields(summary.project), readOnly: false,
    worktreeOutcome: summary.worktreeStatus ?? (summary.activeWorktree ? 'active' : 'none'),
    tokens: buckets(totalTokens === undefined ? {} : { total: totalTokens }),
  };
}

export function computeParallelTimeStats(intervals: ReadonlyArray<{ start: number; end: number }>) {
  let totalDurationMs = 0, wallClockMs = 0, through = -Infinity;
  const sorted = intervals.filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a.start - b.start);
  for (const { start, end } of sorted) {
    totalDurationMs += end - start;
    wallClockMs += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  return { totalDurationMs, wallClockMs, parallelSavedMs: Math.max(0, totalDurationMs - wallClockMs) };
}

export function computeMedian(values: readonly number[]): number | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function ratio(count: number, total: number) {
  return total > 0 ? count / total : null;
}

function usage(records: readonly AnalyticsRunRecord[]): AnalyticsUsage {
  const tokens = buckets();
  let tokenReportedRuns = 0, pricedRuns = 0, cost = 0;
  for (const run of records) {
    if (!run.tokens.reported) continue;
    tokenReportedRuns++;
    tokens.reported = true;
    for (const key of ['input', 'cachedRead', 'cachedWrite', 'output', 'reasoning', 'total'] as const)
      tokens[key] += run.tokens[key];
    const estimate = estimateRunCostUsd(keyOf(run, 'model'), run.tokens);
    if (estimate !== null) {
      cost += estimate;
      pricedRuns++;
    }
  }
  return { runs: records.length, tokens, tokenReportedRuns, estimatedCostUsd: pricedRuns ? cost : null, pricedRuns };
}

// Sparse by active date and model even when the trend rolls up to weeks.
function dailyUsage(selected: AnalyticsRunRecord[]): AnalyticsDailyUsage[] {
  return groups(selected, 'date').map(({ key: date, runs }) => ({
    date, ...usage(runs),
    models: groups(runs, 'model').map(group => ({ key: group.key, ...usage(group.runs) }))
      .sort((a, b) => b.tokens.total - a.tokens.total),
  })).reverse();
}

function overview(records: readonly AnalyticsRunRecord[], now: number): AnalyticsOverview {
  const totals = usage(records);
  const { tokens } = totals;
  const worktrees = { active: 0, merged: 0, discarded: 0, handed_off: 0, cleaned_empty: 0, failed: 0 };
  let liveRuns = 0, turns = 0, readOnlyRuns = 0, worktreeRuns = 0;
  let completed = 0, failed = 0, killed = 0;
  const intervals = records.map(run => {
    turns += run.turns;
    if (run.readOnly) readOnlyRuns++;
    if (run.phase === 'completed') completed++;
    else if (run.phase === 'failed') failed++;
    else if (run.phase === 'killed') killed++;
    else liveRuns++;
    if (run.worktreeOutcome !== 'none') {
      worktreeRuns++;
      worktrees[run.worktreeOutcome]++;
    }
    // A resumed run retains its original start but can report only the latest execution duration.
    if (isLocalAgentRunLive(run.phase)) return { start: run.startedAt, end: now };
    const end = run.finishedAt ?? run.updatedAt;
    const duration = end >= run.startedAt && nonnegative(run.durationMs) ? run.durationMs : 0;
    return { start: end - duration, end };
  });
  const time = computeParallelTimeStats(intervals);
  return {
    ...totals, turns, liveRuns, readOnlyRuns, worktreeRuns, completed, failed, killed,
    successRate: ratio(completed, records.length - liveRuns), worktrees, mergeRate: ratio(worktrees.merged, worktreeRuns),
    cacheHitRate: ratio(tokens.cachedRead, tokens.input + tokens.cachedRead + tokens.cachedWrite),
    ...time, medianDurationMs: computeMedian(intervals.map(({ start, end }) => end - start)),
    avgDurationMs: ratio(time.totalDurationMs, records.length),
  };
}

function delta(current: AnalyticsOverview, previous: AnalyticsOverview): AnalyticsDelta {
  const change = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
  return {
    runs: current.runs - previous.runs, turns: current.turns - previous.turns,
    tokens: current.tokens.total - previous.tokens.total,
    totalDurationMs: current.totalDurationMs - previous.totalDurationMs,
    parallelSavedMs: current.parallelSavedMs - previous.parallelSavedMs,
    successRate: change(current.successRate, previous.successRate), mergeRate: change(current.mergeRate, previous.mergeRate),
    cacheHitRate: change(current.cacheHitRate, previous.cacheHitRate),
  };
}

type Dimension = 'agent' | 'model' | 'category' | 'project';
function keyOf(run: AnalyticsRunRecord, dimension: Dimension) {
  return run[dimension]?.trim() || 'unknown';
}

function groups(records: readonly AnalyticsRunRecord[], dimension: Dimension | 'date') {
  const grouped = new Map<string, { key: string; label: string; runs: AnalyticsRunRecord[] }>();
  for (const run of records) {
    const key = dimension === 'date' ? localDateKey(run.startedAt) : keyOf(run, dimension);
    const label = dimension === 'agent' ? run.agentLabel : dimension === 'project' ? run.projectName : key;
    const group = grouped.get(key) ?? { key, label: label?.trim() || key, runs: [] };
    group.runs.push(run);
    grouped.set(key, group);
  }
  return [...grouped.values()];
}

function agySummary(usage: AccountUsageSnapshot, range: AnalyticsPeriod['range']): AnalyticsAgySummary {
  const window = range === 'today' || range === '1d' ? 'today' : range === '7d' ? 'last7Days' : 'allTime';
  const { totals, accounts } = usage[window];
  return {
    available: true, window, updatedAt: usage.updatedAt, totals: { ...totals },
    accounts: accounts.map(({ accountId, accountLabel, historical, totals, lastUsedAt }) => ({
      accountId, accountLabel: accountLabel?.trim() || accountId, historical: !!historical, lastUsedAt, ...totals,
      cacheHitRate: ratio(totals.cachedReadTokens, totals.inputTokens + totals.cachedReadTokens + totals.cachedWriteTokens),
    })).sort((a, b) => b.totalTokens - a.totalTokens),
  };
}

// Local midnight boundaries must follow the calendar across DST transitions.
function midnight(time: number, offset = 0) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date.getTime();
}

const HOUR = 3600000;
// Count calendar dates independently of the host's 23/25-hour DST days.
export const MAX_CUSTOM_DAYS = 3660;
export function analyticsDateSpan(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / (24 * HOUR) + 1;
}

function analyticsWindow(period: AnalyticsPeriod, now: number, records: readonly AnalyticsRunRecord[]) {
  if (period.range === '1d') return { start: now - 24 * HOUR, end: now, previousStart: now - 48 * HOUR };
  if (period.range === 'all') {
    const first = records.reduce((at, run) => Math.min(at, run.startedAt), now);
    return { start: midnight(first), end: midnight(now, 1), previousStart: null };
  }
  const days = period.range === 'custom' ? analyticsDateSpan(period.from, period.to)
    : period.range === 'today' ? 1 : parseInt(period.range, 10);
  const end = midnight(period.range === 'custom' ? Date.parse(period.to + 'T00:00:00') : now, 1);
  const start = midnight(end, -days);
  return { start, end, previousStart: midnight(start, -days) };
}

export function buildAnalyticsSnapshot(input: BuildAnalyticsInput): AnalyticsDashboardSnapshot {
  const { query, now, records, accountUsage, workspace } = input;
  const { range, agent, model, project } = query;
  const eligible = records.filter(r => nonnegative(r.startedAt) && r.startedAt <= now);
  const { start, end, previousStart } = analyticsWindow(query, now, eligible);
  const bucket = range === '1d' ? 'hour' : start < midnight(end, -120) ? 'week' : 'day';
  const matches = (r: AnalyticsRunRecord) => (!agent || keyOf(r, 'agent') === agent) &&
    (!model || keyOf(r, 'model') === model) && (!project || keyOf(r, 'project') === project);
  const window = eligible.filter(r => r.startedAt >= start && (range === '1d' || r.startedAt < end));
  const selected = window.filter(matches).sort((a, b) => a.startedAt - b.startedAt);
  const current = overview(selected, now);
  const series: AnalyticsSeriesPoint[] = [];
  let index = 0;
  for (let at = start; at < end;) {
    const next = Math.min(end, bucket === 'hour' ? at + HOUR : midnight(at, bucket === 'week' ? 7 : 1));
    const first = index;
    while (index < selected.length && (selected[index]!.startedAt < next || next === end)) index++;
    series.push({ start: at, end: next, ...overview(selected.slice(first, index), now) });
    at = next;
  }
  const breakdown = (dimension: Dimension) => groups(selected, dimension)
    .map(({ key, label, runs }) => ({ key, label, ...overview(runs, now) }))
    .sort((a, b) => b.runs - a.runs || b.tokens.total - a.tokens.total || a.key.localeCompare(b.key));
  const options = (dimension: Dimension) => groups(window, dimension).map(({ key, label }) => ({ key, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    ...query, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, daily: dailyUsage(selected),
    generatedAt: now, start, end, bucket, overview: current, series,
    delta: previousStart === null ? null : delta(current, overview(eligible.filter(r =>
      r.startedAt >= previousStart && r.startedAt < start && matches(r)), now)),
    agents: breakdown('agent'), models: breakdown('model'), categories: breakdown('category'), projects: breakdown('project'),
    filters: { agents: options('agent'), models: options('model'), projects: options('project') },
    ...(accountUsage && { agyUsage: agySummary(accountUsage, range) }), ...(workspace && { workspace }),
  };
}
