import {
  suites,
  suiteNames,
  workloadSuite,
  type BenchmarkCoverage,
  type BenchmarkSnapshot,
  type Measurement,
  type SourceSnapshot,
  type Suite,
} from '../core/combination-benchmarks.ts';
import {
  availableModelEfforts,
  previewWorkload,
  sortEfforts,
  type LocalAgentStatus,
  type ScenarioPreview,
} from '../core/local-agents.ts';
import {
  resolveScenarioEffort,
  scenarioRule,
  SCENARIO_GROUPS,
  type EffortProfile,
  type RouteEndpoint,
  type ScenarioRouteRule,
} from '../core/scenario-routing.ts';

export type BoardLocale = 'en' | 'zh';
export type SuiteLoadKind = 'loading' | 'refreshing' | 'loaded' | 'stale-error' | 'error' | 'empty';
export type RowRole = 'primary' | 'fallback' | 'local' | 'peer' | 'published';

export interface BenchmarkSourceState {
  snapshot: BenchmarkSnapshot;
  busy?: Suite | 'cache' | undefined;
  error: string;
  cacheError?: string | undefined;
  sourceErrors?: Partial<Record<Suite, string>> | undefined;
  load: (source?: Suite) => Promise<void>;
}

export interface BenchmarkReducerState {
  snapshot: BenchmarkSnapshot;
  busy?: Suite | 'cache' | undefined;
  error: string;
  cacheError?: string | undefined;
  sourceErrors: Partial<Record<Suite, string>>;
}

export type BenchmarkReducerAction =
  | { type: 'start'; scope: Suite | 'cache' }
  | { type: 'success'; scope: Suite | 'cache'; snapshot: BenchmarkSnapshot }
  | { type: 'failure'; scope: Suite | 'cache'; message: string }
  | { type: 'finish' };

export function createInitialBenchmarkState(): BenchmarkReducerState {
  return {
    snapshot: { terminal: { rows: [] }, frontier: { rows: [] } },
    error: '',
    sourceErrors: {},
  };
}

/** Preserves previously cached rows and metadata when an error response omits them. */
export function mergeBenchmarkSnapshot(
  prev: BenchmarkSnapshot,
  next: BenchmarkSnapshot,
): BenchmarkSnapshot {
  const mergeOne = (suite: Suite): SourceSnapshot => {
    const before = prev[suite];
    const incoming = next[suite];
    const hadCache = Boolean(before.fetchedAt || before.rows.length > 0);
    const incomingHasCache = Boolean(incoming.fetchedAt || incoming.rows.length > 0);
    if (incoming.error && hadCache && !incomingHasCache) {
      return { ...before, error: incoming.error };
    }
    return incoming;
  };
  return {
    terminal: mergeOne('terminal'),
    frontier: mergeOne('frontier'),
  };
}

export function benchmarkSourceReducer(
  state: BenchmarkReducerState,
  action: BenchmarkReducerAction,
): BenchmarkReducerState {
  switch (action.type) {
    case 'start': {
      if (action.scope === 'cache') {
        return { ...state, busy: 'cache', error: '', cacheError: undefined };
      }
      const nextSourceErrors = { ...state.sourceErrors };
      delete nextSourceErrors[action.scope];
      return {
        ...state,
        busy: action.scope,
        error: state.cacheError ?? Object.values(nextSourceErrors)[0] ?? '',
        sourceErrors: nextSourceErrors,
      };
    }
    case 'success': {
      const snapshot = mergeBenchmarkSnapshot(state.snapshot, action.snapshot);
      const nextSourceErrors = action.scope === 'cache' ? {} : { ...state.sourceErrors };
      if (action.scope !== 'cache') delete nextSourceErrors[action.scope];
      // GET and POST both return a full host snapshot. A response proves host connectivity.
      return {
        ...state,
        snapshot,
        cacheError: undefined,
        sourceErrors: nextSourceErrors,
        error: Object.values(nextSourceErrors)[0] ?? '',
      };
    }
    case 'failure': {
      if (action.scope === 'cache') {
        return { ...state, cacheError: action.message, error: action.message };
      }
      return {
        ...state,
        error: action.message,
        sourceErrors: { ...state.sourceErrors, [action.scope]: action.message },
      };
    }
    case 'finish':
      return { ...state, busy: undefined };
  }
}

export interface SuiteStatusInfo {
  suite: Suite;
  name: string;
  kind: SuiteLoadKind;
  hasCache: boolean;
  hasError: boolean;
  errorMessage?: string | undefined;
  rowCount: number;
  skipped: number;
  fetchedAt?: string | undefined;
  activeForScenario: boolean;
}

export function getHostCacheError(source: Pick<BenchmarkSourceState, 'error' | 'cacheError' | 'sourceErrors'>): string | undefined {
  if (source.cacheError) return source.cacheError;
  const hasScoped = Boolean(source.sourceErrors && Object.values(source.sourceErrors).some(Boolean));
  return !hasScoped && source.error ? source.error : undefined;
}

export function getSuiteStatus(
  source: Pick<BenchmarkSourceState, 'snapshot' | 'busy' | 'error' | 'cacheError' | 'sourceErrors'>,
  suite: Suite,
  relevantSuite: Suite | undefined,
): SuiteStatusInfo {
  const cache = source.snapshot[suite];
  const hasCache = Boolean(cache.fetchedAt || cache.rows.length > 0);
  const hostError = getHostCacheError(source);
  const scopedError = source.sourceErrors?.[suite] || cache.error || (!hasCache ? hostError : undefined);
  const hasError = Boolean(scopedError);
  let kind: SuiteLoadKind;
  if (source.busy === suite) kind = hasCache ? 'refreshing' : 'loading';
  else if (source.busy === 'cache' && !hasCache) kind = 'loading';
  else if (hasError && hasCache) kind = 'stale-error';
  else if (hasError) kind = 'error';
  else if (hasCache) kind = 'loaded';
  else kind = 'empty';
  return {
    suite,
    name: suiteNames[suite],
    kind,
    hasCache,
    hasError,
    ...(scopedError ? { errorMessage: scopedError } : {}),
    rowCount: cache.rows.length,
    skipped: cache.skipped ?? 0,
    ...(cache.fetchedAt ? { fetchedAt: cache.fetchedAt } : {}),
    activeForScenario: relevantSuite === suite,
  };
}

export interface AlternateEffortMeasurement {
  effort: string;
  row: Measurement;
  readyOnAccount?: boolean | undefined;
}

export type CellState =
  | { kind: 'exact'; row: Measurement; stale: boolean }
  | { kind: 'conflict'; rows: readonly Measurement[]; stale: boolean }
  | {
      kind: 'missing';
      targetEffort: string;
      stale: boolean;
      nearestOther?: AlternateEffortMeasurement | undefined;
      otherEfforts: readonly AlternateEffortMeasurement[];
    }
  | { kind: 'loading' }
  | { kind: 'error'; message?: string | undefined }
  | { kind: 'not-loaded' };

const EFFORT_SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

function compareEffortProximity(targetEffort: string, a: AlternateEffortMeasurement, b: AlternateEffortMeasurement): number {
  const ti = (EFFORT_SCALE as readonly string[]).indexOf(targetEffort.toLowerCase());
  const ai = (EFFORT_SCALE as readonly string[]).indexOf(a.effort.toLowerCase());
  const bi = (EFFORT_SCALE as readonly string[]).indexOf(b.effort.toLowerCase());
  if (ti >= 0 && ai >= 0 && bi >= 0) {
    const distDiff = Math.abs(ai - ti) - Math.abs(bi - ti);
    if (distDiff !== 0) return distDiff;
    if (ai !== bi) return bi - ai;
  } else if ((ai >= 0) !== (bi >= 0)) {
    return ai >= 0 ? -1 : 1;
  }
  return b.row.score - a.row.score || a.effort.localeCompare(b.effort, 'en');
}

function resolveLatestSubmission(matches: readonly Measurement[]): { row?: Measurement; conflict?: Measurement[] } {
  if (!matches.length) return {};
  const sorted = [...matches].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.score - a.score);
  const latestDate = sorted[0]!.date ?? '';
  const tied = sorted.filter(r => (r.date ?? '') === latestDate);
  if (tied.length > 1) return { conflict: tied };
  return { row: sorted[0]! };
}

/** Resolves a single (agent, model, effort, suite) cell without ever borrowing another agent or effort. */
export function resolveCellState(
  suiteRows: readonly Measurement[],
  agent: string,
  model: string,
  targetEffort: string,
  suiteStatus: Pick<SuiteStatusInfo, 'kind' | 'hasCache' | 'errorMessage'>,
  readyEfforts?: readonly string[] | undefined,
): CellState {
  if (!suiteStatus.hasCache) {
    if (suiteStatus.kind === 'loading' || suiteStatus.kind === 'refreshing') return { kind: 'loading' };
    if (suiteStatus.kind === 'error') return { kind: 'error', message: suiteStatus.errorMessage };
    return { kind: 'not-loaded' };
  }
  const stale = suiteStatus.kind === 'stale-error';
  const sameHarnessModel = suiteRows.filter(r => r.agent === agent && r.model === model);
  if (targetEffort) {
    const exactMatches = sameHarnessModel.filter(r => r.effort === targetEffort);
    const resolved = resolveLatestSubmission(exactMatches);
    if (resolved.row) return { kind: 'exact', row: resolved.row, stale };
    if (resolved.conflict) return { kind: 'conflict', rows: resolved.conflict, stale };
  }

  const byEffort = new Map<string, Measurement[]>();
  for (const row of sameHarnessModel) {
    if (row.effort === targetEffort) continue;
    const list = byEffort.get(row.effort) ?? [];
    list.push(row);
    byEffort.set(row.effort, list);
  }
  const otherEfforts: AlternateEffortMeasurement[] = [];
  for (const [effort, rows] of byEffort) {
    const resolved = resolveLatestSubmission(rows);
    // Do not advertise an arbitrary score if even the alternate tier is ambiguous.
    const chosen = resolved.row;
    if (!chosen) continue;
    otherEfforts.push({
      effort,
      row: chosen,
      ...(readyEfforts !== undefined ? { readyOnAccount: readyEfforts.includes(effort) } : {}),
    });
  }
  otherEfforts.sort((a, b) => compareEffortProximity(targetEffort, a, b));
  return {
    kind: 'missing',
    targetEffort,
    stale,
    ...(otherEfforts[0] ? { nearestOther: otherEfforts[0] } : {}),
    otherEfforts,
  };
}

export interface ReadyCombination {
  agent: string;
  model: string;
  efforts: readonly string[];
  defaultEffort?: string | undefined;
}

export interface BoardRow {
  key: string;
  agent: string;
  model: string;
  effort: string;
  role: RowRole;
  isLocalReady: boolean;
  cells: Record<Suite, CellState>;
}

export interface BenchmarkBoardModel {
  group: string;
  workload: string;
  relevantSuite: Suite | undefined;
  columns: readonly [Suite, Suite];
  suiteStatuses: Record<Suite, SuiteStatusInfo>;
  hostCacheError: string | undefined;
  localCount: number;
  publicCount: number;
  primaryRows: readonly BoardRow[];
  extraEffortRows: readonly BoardRow[];
  peerAgentRows: readonly BoardRow[];
}

function isLocalMatch(endpoint: RouteEndpoint | undefined, agent: string, model: string): boolean {
  return endpoint?.channel === 'local' && endpoint.agent === agent && endpoint.model === model;
}

function pickTargetEffort(
  entry: ReadyCombination,
  group: string,
  recommendation: ScenarioPreview | undefined,
  effortProfile: EffortProfile | undefined,
  scenarioRoutes: Record<string, ScenarioRouteRule> | undefined,
): string {
  if (isLocalMatch(recommendation?.primary?.endpoint, entry.agent, entry.model)) {
    return recommendation?.primary?.effort ?? '';
  }
  if (isLocalMatch(recommendation?.fallback?.endpoint, entry.agent, entry.model)) {
    return recommendation?.fallback?.effort ?? '';
  }
  if (!entry.efforts.length) return '';
  const groupDef = SCENARIO_GROUPS.find(g => g.id === group);
  if (groupDef) {
    const category = groupDef.categories[0]!;
    const lock = scenarioRule(scenarioRoutes, category)?.effort;
    const resolved = resolveScenarioEffort(entry.efforts, category, 'routine', undefined, effortProfile, lock);
    if (resolved) return resolved;
  }
  if (entry.defaultEffort && entry.efforts.includes(entry.defaultEffort)) return entry.defaultEffort;
  if (entry.efforts.includes('high')) return 'high';
  return entry.efforts[0] ?? '';
}

function cellScore(cell: CellState): number | undefined {
  return cell.kind === 'exact' ? cell.row.score : undefined;
}

function hasOtherEffortHint(cells: Record<Suite, CellState>): boolean {
  return suites.some(s => cells[s].kind === 'missing' && cells[s].otherEfforts.length > 0);
}

function rowRoleRank(role: RowRole): number {
  if (role === 'primary') return 0;
  if (role === 'fallback') return 1;
  if (role === 'local') return 2;
  return 3;
}

function sortBoardRows(
  rows: BoardRow[],
  columns: readonly [Suite, Suite],
  groupModels: readonly string[],
  localOnly: boolean,
): BoardRow[] {
  const [firstSuite, secondSuite] = columns;
  const presetIndex = (model: string) => {
    const idx = groupModels.indexOf(model);
    return idx === -1 ? 999 : idx;
  };
  return [...rows].sort((a, b) => {
    const ra = rowRoleRank(a.role);
    const rb = rowRoleRank(b.role);
    // Always keep recommended primary and fallback pinned at the top.
    if (ra < 2 || rb < 2) {
      if (ra !== rb) return ra - rb;
    }
    if (localOnly && ra !== rb) return ra - rb;
    const aLocal = a.isLocalReady ? 0 : 1;
    const bLocal = b.isLocalReady ? 0 : 1;
    const aFirst = cellScore(a.cells[firstSuite]);
    const bFirst = cellScore(b.cells[firstSuite]);
    const aSecond = cellScore(a.cells[secondSuite]);
    const bSecond = cellScore(b.cells[secondSuite]);
    const aMeasured = aFirst !== undefined || aSecond !== undefined;
    const bMeasured = bFirst !== undefined || bSecond !== undefined;
    // Rank local measured rows ahead of published references, and published references ahead of unmeasured local rows.
    const band = (isLocal: number, first: number | undefined, second: number | undefined, measured: boolean) => {
      if (isLocal === 0 && first !== undefined) return 0;
      if (isLocal === 0 && second !== undefined) return 1;
      if (isLocal === 1 && first !== undefined) return 2;
      if (isLocal === 1 && second !== undefined) return 3;
      if (!measured && isLocal === 0) return 4;
      return 5;
    };
    const bandDiff = band(aLocal, aFirst, aSecond, aMeasured) - band(bLocal, bFirst, bSecond, bMeasured);
    if (bandDiff !== 0) return bandDiff;
    if (aFirst !== undefined && bFirst !== undefined && aFirst !== bFirst) return bFirst - aFirst;
    if (aSecond !== undefined && bSecond !== undefined && aSecond !== bSecond) return bSecond - aSecond;
    const hintDiff = Number(hasOtherEffortHint(b.cells)) - Number(hasOtherEffortHint(a.cells));
    if (hintDiff !== 0) return hintDiff;
    const presetDiff = presetIndex(a.model) - presetIndex(b.model);
    if (presetDiff !== 0) return presetDiff;
    return a.model.localeCompare(b.model, 'en')
      || a.agent.localeCompare(b.agent, 'en')
      || a.effort.localeCompare(b.effort, 'en');
  });
}

function sortEffortRows(rows: BoardRow[], columns: readonly [Suite, Suite]): BoardRow[] {
  const [firstSuite, secondSuite] = columns;
  return [...rows].sort((a, b) => {
    const aFirst = cellScore(a.cells[firstSuite]) ?? -1;
    const bFirst = cellScore(b.cells[firstSuite]) ?? -1;
    if (aFirst !== bFirst) return bFirst - aFirst;
    const aSecond = cellScore(a.cells[secondSuite]) ?? -1;
    const bSecond = cellScore(b.cells[secondSuite]) ?? -1;
    if (aSecond !== bSecond) return bSecond - aSecond;
    return a.model.localeCompare(b.model, 'en')
      || a.agent.localeCompare(b.agent, 'en')
      || a.effort.localeCompare(b.effort, 'en');
  });
}

function buildRow(
  snapshot: BenchmarkSnapshot,
  suiteStatuses: Record<Suite, SuiteStatusInfo>,
  agent: string,
  model: string,
  effort: string,
  role: RowRole,
  isLocalReady: boolean,
  readyEfforts?: readonly string[] | undefined,
): BoardRow {
  return {
    key: JSON.stringify([agent, model, effort]),
    agent,
    model,
    effort,
    role,
    isLocalReady,
    cells: {
      terminal: resolveCellState(snapshot.terminal.rows, agent, model, effort, suiteStatuses.terminal, readyEfforts),
      frontier: resolveCellState(snapshot.frontier.rows, agent, model, effort, suiteStatuses.frontier, readyEfforts),
    },
  };
}

export function buildBenchmarkBoardModel(input: {
  group: string;
  localOnly: boolean;
  source: Pick<BenchmarkSourceState, 'snapshot' | 'busy' | 'error' | 'cacheError' | 'sourceErrors'>;
  local: readonly LocalAgentStatus[];
  recommendation?: ScenarioPreview | undefined;
  effortProfile?: EffortProfile | undefined;
  scenarioRoutes?: Record<string, ScenarioRouteRule> | undefined;
}): BenchmarkBoardModel {
  const { group, localOnly, source, local, recommendation, effortProfile, scenarioRoutes } = input;
  const { snapshot } = source;
  const workload = group === 'all' ? '' : previewWorkload(group);
  const relevantSuite = group === 'all' ? undefined : workloadSuite(group, workload);
  const columns: readonly [Suite, Suite] = relevantSuite === 'frontier' ? ['frontier', 'terminal'] : ['terminal', 'frontier'];
  const suiteStatuses: Record<Suite, SuiteStatusInfo> = {
    terminal: getSuiteStatus(source, 'terminal', relevantSuite),
    frontier: getSuiteStatus(source, 'frontier', relevantSuite),
  };
  const hostCacheError = getHostCacheError(source);
  const groupModels = SCENARIO_GROUPS.find(g => g.id === group)?.models ?? [];
  const inGroup = (model: string) =>
    group === 'all'
    || groupModels.includes(model)
    || recommendation?.primary?.endpoint.model === model
    || recommendation?.fallback?.endpoint.model === model;

  const readyAll: ReadyCombination[] = [];
  const readyByPair = new Map<string, ReadyCombination>();
  for (const status of local) {
    for (const model of status.models) {
      const efforts = availableModelEfforts(status, model);
      if (!efforts) continue;
      const entry: ReadyCombination = {
        agent: status.id,
        model: model.id,
        efforts: sortEfforts(efforts),
        defaultEffort: model.defaultEffort,
      };
      readyAll.push(entry);
      readyByPair.set(JSON.stringify([entry.agent, entry.model]), entry);
    }
  }
  const readyInGroup = readyAll.filter(entry => inGroup(entry.model));
  const localModels = new Set(readyAll.map(entry => entry.model));

  const allRows = suites.flatMap(s => snapshot[s].rows);
  const publishedByPair = new Map<string, { agent: string; model: string; efforts: Set<string> }>();
  for (const row of allRows) {
    if (!inGroup(row.model)) continue;
    const pairKey = JSON.stringify([row.agent, row.model]);
    const bucket = publishedByPair.get(pairKey) ?? { agent: row.agent, model: row.model, efforts: new Set<string>() };
    bucket.efforts.add(row.effort);
    publishedByPair.set(pairKey, bucket);
  }

  const localPrimary: BoardRow[] = [];
  const localExtraEfforts: BoardRow[] = [];
  const targetEffortByPair = new Map<string, string>();
  const primaryRoleFor = (agent: string, model: string): RowRole =>
    isLocalMatch(recommendation?.primary?.endpoint, agent, model)
      ? 'primary'
      : isLocalMatch(recommendation?.fallback?.endpoint, agent, model)
        ? 'fallback'
        : 'local';

  for (const entry of readyInGroup) {
    const pairKey = JSON.stringify([entry.agent, entry.model]);
    const targetEffort = pickTargetEffort(entry, group, recommendation, effortProfile, scenarioRoutes);
    targetEffortByPair.set(pairKey, targetEffort);
    const role = primaryRoleFor(entry.agent, entry.model);
    localPrimary.push(buildRow(snapshot, suiteStatuses, entry.agent, entry.model, targetEffort, role, true, entry.efforts));

    const publishedEfforts = publishedByPair.get(pairKey)?.efforts;
    if (publishedEfforts) {
      for (const effort of entry.efforts) {
        if (effort === targetEffort || !publishedEfforts.has(effort)) continue;
        localExtraEfforts.push(buildRow(snapshot, suiteStatuses, entry.agent, entry.model, effort, 'local', true, entry.efforts));
      }
    }
  }

  const peerAgentRows: BoardRow[] = [];
  const publicPrimary: BoardRow[] = [];
  const publicExtraEfforts: BoardRow[] = [];

  for (const [pairKey, bucket] of publishedByPair) {
    const readyEntry = readyByPair.get(pairKey);
    const efforts = sortEfforts(bucket.efforts);
    const isSameModelPeer = !readyEntry && localModels.has(bucket.model);
    const role: RowRole = isSameModelPeer ? 'peer' : 'published';
    const target = targetEffortByPair.get(pairKey);
    const candidateRows = efforts.map(effort => {
      const available = !!readyEntry?.efforts.includes(effort) && effort !== 'unspecified';
      const displayedRole = !available ? role : effort === target ? primaryRoleFor(bucket.agent, bucket.model) : 'local';
      return buildRow(snapshot, suiteStatuses, bucket.agent, bucket.model, effort, displayedRole, available, readyEntry?.efforts);
    });
    const orderedCandidates = sortEffortRows(candidateRows, columns);
    const representative = orderedCandidates.find(r => r.effort === target) ?? orderedCandidates[0];
    if (representative) {
      publicPrimary.push(representative);
      publicExtraEfforts.push(...orderedCandidates.filter(r => r !== representative));
    }

    if (isSameModelPeer) {
      const peersForModel = readyAll.filter(m => m.model === bucket.model);
      for (const row of orderedCandidates) {
        const matchesReadyEffort = peersForModel.some(m => !m.efforts.length || m.efforts.includes(row.effort));
        if (matchesReadyEffort) peerAgentRows.push(row);
      }
    }
  }

  const sortedLocalPrimary = sortBoardRows(localPrimary, columns, groupModels, true);
  const sortedPublicPrimary = sortBoardRows(publicPrimary, columns, groupModels, false);

  return {
    group,
    workload,
    relevantSuite,
    columns,
    suiteStatuses,
    hostCacheError,
    localCount: sortedLocalPrimary.length,
    publicCount: sortedPublicPrimary.length,
    primaryRows: localOnly ? sortedLocalPrimary : sortedPublicPrimary,
    extraEffortRows: sortEffortRows(localOnly ? localExtraEfforts : publicExtraEfforts, columns),
    peerAgentRows: sortEffortRows(peerAgentRows, columns),
  };
}

export function formatAgentLabel(agent: string, local: readonly LocalAgentStatus[]): string {
  if (agent === 'agy') return 'AGY';
  if (agent === 'codex') return 'Codex';
  const found = local.find(s => s.id === agent);
  return found?.label || agent;
}

export function formatEndpointName(
  endpoint: RouteEndpoint,
  local: readonly LocalAgentStatus[],
): { channel: string; model: string } {
  return {
    channel: endpoint.channel === 'local' ? formatAgentLabel(endpoint.agent, local) : `DSH · ${endpoint.provider}`,
    model: endpoint.model,
  };
}

export function formatCoverageCopy(coverage: BenchmarkCoverage, locale: BoardLocale): string {
  const suiteLabel = suiteNames[coverage.suite];
  return locale === 'zh'
    ? `${suiteLabel}：${coverage.eligible} 个就绪组合，${coverage.matched} 个有同档成绩`
    : `${suiteLabel}: ${coverage.eligible} ready combinations, ${coverage.matched} with exact-effort scores`;
}

export function formatCi(ci: number | undefined, locale: BoardLocale): string {
  if (ci == null) return locale === 'zh' ? '误差未公布' : 'CI unavailable';
  return `95% CI ±${ci} pp`;
}

export function formatCost(cost: number | undefined, suite: Suite, locale: BoardLocale): string {
  if (cost == null) return locale === 'zh' ? '成本未知' : 'cost unknown';
  const unit = suite === 'terminal'
    ? (locale === 'zh' ? '总计' : 'total')
    : (locale === 'zh' ? '每题' : 'per task');
  return `$${cost} ${unit}`;
}

export function formatRecordDate(row: Measurement, cache: SourceSnapshot, locale: BoardLocale): string {
  if (row.date) return row.date;
  const retrieved = cache.fetchedAt?.slice(0, 10) ?? '—';
  return locale === 'zh' ? `获取于 ${retrieved}` : `retrieved ${retrieved}`;
}

export function formatCachedAt(fetchedAt: string, locale: BoardLocale): string {
  const parsed = new Date(fetchedAt);
  const text = Number.isNaN(parsed.getTime()) ? fetchedAt : parsed.toLocaleString(locale);
  return locale === 'zh' ? `缓存于 ${text}` : `Cached ${text}`;
}

export function formatMissingEffortSummary(
  targetEffort: string,
  nearestOther: AlternateEffortMeasurement | undefined,
  locale: BoardLocale,
): { missing: string; alternate?: string } {
  const missing = targetEffort
    ? (locale === 'zh' ? `${targetEffort} 无记录` : `No ${targetEffort} record`)
    : (locale === 'zh' ? '未测' : 'Untested');
  if (!nearestOther) return { missing };
  return {
    missing,
    alternate: `${nearestOther.effort} ${nearestOther.row.score.toFixed(1)}%`,
  };
}

export function safeExternalUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}
