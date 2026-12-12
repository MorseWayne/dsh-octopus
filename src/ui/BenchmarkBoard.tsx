import * as React from 'react';
import {
  BENCHMARK_PATH,
  basisCopy,
  suites,
  suiteNames,
  type BenchmarkSnapshot,
  type Measurement,
  type SelectionBasis,
  type SourceSnapshot,
  type Suite,
} from '../core/combination-benchmarks.ts';
import type { LocalAgentStatus, ScenarioPreview } from '../core/local-agents.ts';
import { SCENARIO_GROUPS, type EffortProfile, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import {
  benchmarkSourceReducer,
  buildBenchmarkBoardModel,
  createInitialBenchmarkState,
  formatAgentLabel,
  formatCachedAt,
  formatCi,
  formatCost,
  formatCoverageCopy,
  formatEndpointName,
  formatMissingEffortSummary,
  formatRecordDate,
  resolveCellState,
  safeExternalUrl,
  type BenchmarkSourceState,
  type BoardLocale,
  type BoardRow,
  type CellState,
  type SuiteStatusInfo,
} from './benchmark-board-model.ts';
import { BENCHMARK_BOARD_CSS } from './benchmark-board-styles.ts';
import { en, zh as zhCopy } from './settings-copy.ts';
import { OctopusSelect } from './OctopusSelect.tsx';

export type { BenchmarkSourceState };

export function useBenchmarks(): BenchmarkSourceState {
  const [state, dispatch] = React.useReducer(benchmarkSourceReducer, undefined, createInitialBenchmarkState);
  const active = React.useRef<AbortController | undefined>(undefined);
  const load = React.useCallback(async (source?: Suite) => {
    if (active.current) return;
    const scope = source ?? 'cache';
    const controller = new AbortController();
    active.current = controller;
    dispatch({ type: 'start', scope });
    try {
      const url = new URL(BENCHMARK_PATH, document.baseURI);
      if (url.origin !== location.origin) throw new Error('Invalid host URL');
      if (source) url.searchParams.set('source', source);
      const init: RequestInit = {
        method: source ? 'POST' : 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        headers: source ? { 'x-octopus-refresh': '1' } : {},
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(130000)]),
      };
      let response = await fetch(url, init);
      if (response.status === 404 && url.pathname !== '/' + BENCHMARK_PATH) {
        url.pathname = '/' + BENCHMARK_PATH;
        response = await fetch(url, init);
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const next = await response.json() as BenchmarkSnapshot;
      if (!suites.every(s => Array.isArray(next[s]?.rows))) throw new Error('Invalid benchmark snapshot');
      if (!controller.signal.aborted) dispatch({ type: 'success', scope, snapshot: next });
    } catch (e) {
      if (!controller.signal.aborted) {
        dispatch({ type: 'failure', scope, message: e instanceof Error ? e.message : 'Offline' });
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        dispatch({ type: 'finish' });
      }
    }
  }, []);
  React.useEffect(() => {
    void load();
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [load]);
  return {
    snapshot: state.snapshot,
    busy: state.busy,
    error: state.error,
    cacheError: state.cacheError,
    sourceErrors: state.sourceErrors,
    load,
  };
}

type BoardProps = {
  locale: BoardLocale;
  source: BenchmarkSourceState;
  local: readonly LocalAgentStatus[];
  recommendations: Record<string, ScenarioPreview>;
  disabled: boolean;
  effortProfile?: EffortProfile | undefined;
  scenarioRoutes?: Record<string, ScenarioRouteRule> | undefined;
  initialGroup?: string | undefined;
  initialLocalOnly?: boolean | undefined;
  collapsible?: boolean | undefined;
  initialExpanded?: boolean | undefined;
};

type ChipTone = 'muted' | 'brand' | 'success' | 'warn' | 'error';

function chipClass(tone: ChipTone, extra?: string): string {
  const toneCls = tone === 'muted' ? '' : ` dtr-bb-chip-${tone}`;
  return `dtr-bb-chip${toneCls}${extra ? ` ${extra}` : ''}`;
}

function basisTag(basis: SelectionBasis, zh: boolean): { label: string; tone: ChipTone } {
  switch (basis) {
    case 'benchmark': return { label: zh ? '可比成绩胜出' : 'Benchmark lead', tone: 'success' };
    case 'configured': return { label: zh ? '已配置偏好' : 'Configured', tone: 'brand' };
    case 'dsh': return { label: zh ? 'DSH 场景预设' : 'DSH preset', tone: 'muted' };
    case 'uncovered': return { label: zh ? '评测未覆盖' : 'Uncovered', tone: 'muted' };
    case 'no-data': return { label: zh ? '尚无对应数据' : 'No suite data', tone: 'warn' };
    case 'insufficient': return { label: zh ? '可比组合不足' : 'Insufficient data', tone: 'warn' };
    case 'close': return { label: zh ? '分差过近' : 'Within margin', tone: 'warn' };
    case 'preset': return { label: zh ? '场景预设顺序' : 'Scenario preset', tone: 'muted' };
  }
}

function suiteStateText(kind: SuiteStatusInfo['kind'], zh: boolean): string {
  switch (kind) {
    case 'loading': return zh ? '载入中…' : 'Loading…';
    case 'refreshing': return zh ? '刷新中（暂示旧缓存）' : 'Refreshing (showing cache)';
    case 'loaded': return zh ? '已载入' : 'Loaded';
    case 'stale-error': return zh ? '刷新失败，保留旧缓存' : 'Refresh failed; keeping cached data';
    case 'error': return zh ? '加载失败' : 'Load failed';
    case 'empty': return zh ? '未载入' : 'Not loaded';
  }
}

function rowRoleTag(row: BoardRow, zh: boolean): { label: string; tone: ChipTone } {
  if (row.role === 'primary') return { label: zh ? '主推荐' : 'Primary', tone: 'brand' };
  if (row.role === 'fallback') return { label: zh ? '备选' : 'Fallback', tone: 'muted' };
  if (row.role === 'peer') return { label: zh ? '同模型参考' : 'Same-model ref', tone: 'muted' };
  if (row.role === 'published') return { label: zh ? '公开记录' : 'Published', tone: 'muted' };
  const hasExact = suites.some(s => row.cells[s].kind === 'exact');
  if (hasExact) return { label: zh ? '本机同档' : 'Local exact', tone: 'success' };
  const hasConflict = suites.some(s => row.cells[s].kind === 'conflict');
  if (hasConflict) return { label: zh ? '同日冲突' : 'Conflict', tone: 'warn' };
  return { label: zh ? '本机就绪' : 'Local ready', tone: 'muted' };
}

function safeDomId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

function renderDateLink(row: Measurement, cache: SourceSnapshot, locale: BoardLocale) {
  const label = formatRecordDate(row, cache, locale);
  const href = safeExternalUrl(row.url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : <span>{label}</span>;
}

function renderProvenanceLine(row: Measurement, cache: SourceSnapshot, locale: BoardLocale) {
  return (
    <span className="dtr-bb-metric-meta">
      {renderDateLink(row, cache, locale)} · {formatCost(row.cost, row.suite, locale)}
      {row.agentVersion ? ` · v${row.agentVersion}` : ''}
    </span>
  );
}

function renderCandidateMetric(
  candidate: NonNullable<ScenarioPreview['primary']>,
  relevant: Suite | undefined,
  snapshot: BenchmarkSnapshot,
  suiteStatuses: Record<Suite, SuiteStatusInfo>,
  locale: BoardLocale,
) {
  const zh = locale === 'zh';
  if (candidate.endpoint.channel === 'dsh') {
    return <div className="dtr-bb-pick-score">{zh ? 'CLI 成绩仅适用于被测代理，不代表 DSH 通道' : 'CLI scores apply only to tested harnesses, not DSH'}</div>;
  }
  if (!relevant) {
    return <div className="dtr-bb-pick-score">{zh ? '当前场景与工作类型无对应评测' : 'No matching suite for this scenario'}</div>;
  }
  const suiteStatus = suiteStatuses[relevant];
  const cell = resolveCellState(
    snapshot[relevant].rows,
    candidate.endpoint.agent,
    candidate.endpoint.model,
    candidate.effort ?? '',
    suiteStatus,
  );
  if (cell.kind === 'exact') {
    return (
      <div className="dtr-bb-pick-score">
        <strong>{cell.row.score.toFixed(1)}%</strong>
        <span>
          {suiteNames[relevant]} · n={cell.row.samples} · {formatCi(cell.row.ci, locale)} · {formatCost(cell.row.cost, relevant, locale)}
          {cell.stale ? (zh ? ' · 旧缓存' : ' · cached') : ''}
        </span>
      </div>
    );
  }
  if (cell.kind === 'conflict') {
    return <div className="dtr-bb-pick-score">{zh ? `${suiteNames[relevant]}：同日多条冲突记录，未参与排序` : `${suiteNames[relevant]}: conflicting same-date records, excluded`}</div>;
  }
  if (cell.kind === 'loading') {
    return <div className="dtr-bb-pick-score">{zh ? `${suiteNames[relevant]}：载入中…` : `${suiteNames[relevant]}: loading…`}</div>;
  }
  if (cell.kind === 'error') {
    return <div className="dtr-bb-pick-score">{zh ? `${suiteNames[relevant]}：加载失败` : `${suiteNames[relevant]}: load failed`}</div>;
  }
  if (cell.kind === 'not-loaded') {
    return <div className="dtr-bb-pick-score">{zh ? `${suiteNames[relevant]}：尚未载入` : `${suiteNames[relevant]}: no data loaded`}</div>;
  }
  const summary = formatMissingEffortSummary(cell.targetEffort, cell.nearestOther, locale);
  const sep = zh ? '；' : '; ';
  return (
    <div className="dtr-bb-pick-score">
      {suiteNames[relevant]}{zh ? '：' : ': '}{summary.missing}
      {summary.alternate ? `${sep}${summary.alternate}${zh ? '（他档，未借用）' : ' (other effort, not borrowed)'}` : ''}
      {cell.stale ? (zh ? ' · 基于旧缓存' : ' · cached') : ''}
    </div>
  );
}

export function BenchmarkBoard(props: BoardProps) {
  const [expanded, setExpanded] = React.useState(props.initialExpanded ?? false);
  const id = React.useId();
  if (!props.collapsible) return <BenchmarkContents {...props}/>;
  const copy = props.locale === 'zh' ? zhCopy : en;
  return <section className="dtr-section dtr-benchmark-fold">
    <div className="dtr-benchmark-fold-head">
      <div className="dtr-benchmark-fold-copy">
        <h3>{copy.benchmarkFoldTitle}</h3>
        <p className="dtr-muted">{copy.benchmarkFoldDesc}</p>
      </div>
      <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(open => !open)}>
        {expanded ? copy.benchmarkToggleCollapse : copy.benchmarkToggleExpand}
      </button>
    </div>
    <div id={id} hidden={!expanded}>{expanded && <BenchmarkContents {...props}/>}</div>
  </section>;
}

function BenchmarkContents({
  locale,
  source,
  local,
  recommendations,
  disabled,
  effortProfile,
  scenarioRoutes,
  initialGroup = 'engineering',
  initialLocalOnly = true,
  collapsible = false,
}: BoardProps) {
  const zh = locale === 'zh';
  const idPrefix = React.useId();
  const [group, setGroup] = React.useState(initialGroup);
  const [localOnly, setLocalOnly] = React.useState(initialLocalOnly);
  const [showExtraEfforts, setShowExtraEfforts] = React.useState(false);
  const [showPeerAgents, setShowPeerAgents] = React.useState(false);
  const [expandedCells, setExpandedCells] = React.useState<ReadonlySet<string>>(() => new Set());

  const recommendation = group === 'all' ? undefined : recommendations[group];
  const groupDef = SCENARIO_GROUPS.find(g => g.id === group);
  const model = React.useMemo(() => buildBenchmarkBoardModel({
    group,
    localOnly,
    source,
    local,
    recommendation,
    effortProfile,
    scenarioRoutes,
  }), [group, localOnly, source, local, recommendation, effortProfile, scenarioRoutes]);

  const toggleCell = (key: string) => {
    setExpandedCells(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderCell = (section: string, row: BoardRow, suite: Suite, index: number) => {
    const cell: CellState = row.cells[suite];
    const cache = source.snapshot[suite];
    const isSecondary = model.relevantSuite ? model.relevantSuite !== suite : index > 0;
    const cellIdKey = `${section}:${row.key}:${suite}`;

    if (cell.kind === 'exact') {
      const r = cell.row;
      return (
        <div className="dtr-bb-metric" data-secondary={isSecondary ? 'true' : undefined}>
          <div className="dtr-bb-score-row">
            <span className="dtr-bb-score-val">{r.score.toFixed(1)}%</span>
            <meter
              aria-label={`${suiteNames[r.suite]} ${r.agent} ${r.model} ${r.effort}`}
              min={0}
              max={100}
              value={r.score}
            />
          </div>
          <span className="dtr-bb-metric-meta">
            n={r.samples} · {formatCi(r.ci, locale)}
            {cell.stale ? (zh ? ' · 旧缓存' : ' · cached') : ''}
          </span>
          {renderProvenanceLine(r, cache, locale)}
        </div>
      );
    }

    if (cell.kind === 'conflict') {
      const expanded = expandedCells.has(cellIdKey);
      const panelId = safeDomId(`${idPrefix}-cf-${section}-${suite}-${row.agent}-${row.model}-${row.effort || 'default'}`);
      return (
        <div className="dtr-bb-empty-cell" data-kind="conflict">
          <span>
            {zh
              ? `同日 ${cell.rows.length} 条记录冲突（未参与排序）`
              : `${cell.rows.length} same-date records conflict (excluded)`}
          </span>
          <button
            type="button"
            className="dtr-bb-inline-toggle"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onClick={() => toggleCell(cellIdKey)}
          >
            <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
            {zh ? `查看记录 (${cell.rows.length})` : `Inspect (${cell.rows.length})`}
          </button>
          {expanded && (
            <div id={panelId} className="dtr-bb-alt-list">
              {cell.rows.map(r => (
                <div key={`${r.url}-${r.score}-${r.samples}-${r.agentVersion ?? ''}`} className="dtr-bb-alt-item">
                  <div className="dtr-bb-alt-head">
                    <strong>{r.score.toFixed(1)}%</strong>
                    <span className="dtr-bb-metric-meta">n={r.samples} · {formatCi(r.ci, locale)}</span>
                  </div>
                  {renderProvenanceLine(r, cache, locale)}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }

    if (cell.kind === 'loading') {
      return <div className="dtr-bb-empty-cell" data-kind="loading">{zh ? '载入中…' : 'Loading…'}</div>;
    }

    if (cell.kind === 'error') {
      return (
        <div className="dtr-bb-empty-cell" data-kind="error">
          <span>{zh ? '加载失败' : 'Load failed'}</span>
          <span className="dtr-bb-metric-meta">{zh ? '请使用上方按钮重试' : 'Retry from the source bar above'}</span>
        </div>
      );
    }

    if (cell.kind === 'not-loaded') {
      return <div className="dtr-bb-empty-cell" data-kind="not-loaded">{zh ? '尚未载入' : 'No data loaded'}</div>;
    }

    const summary = formatMissingEffortSummary(cell.targetEffort, cell.nearestOther, locale);
    const sep = zh ? '；' : '; ';
    const expanded = expandedCells.has(cellIdKey);
    const panelId = safeDomId(`${idPrefix}-alt-${section}-${suite}-${row.agent}-${row.model}-${row.effort || 'default'}`);
    return (
      <div className="dtr-bb-empty-cell" data-kind="missing">
        <span className={summary.alternate ? 'dtr-bb-missing-alt' : 'dtr-bb-missing-lead'}>
          {summary.missing}
          {summary.alternate ? `${sep}${summary.alternate}` : ''}
        </span>
        {summary.alternate && (
          <span className="dtr-bb-metric-meta">
            {zh ? '同代理其他档位，不作为本档成绩' : 'Same-agent other effort; not scored for this tier'}
          </span>
        )}
        {cell.stale && (
          <span className="dtr-bb-metric-meta">{zh ? '基于旧缓存' : 'Based on cached data'}</span>
        )}
        {cell.otherEfforts.length > 0 && (
          <>
            <button
              type="button"
              className="dtr-bb-inline-toggle"
              aria-expanded={expanded}
              aria-controls={expanded ? panelId : undefined}
              onClick={() => toggleCell(cellIdKey)}
            >
              <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
              {zh ? `其他档位 (${cell.otherEfforts.length})` : `Other efforts (${cell.otherEfforts.length})`}
            </button>
            {expanded && (
              <div id={panelId} className="dtr-bb-alt-list">
                {cell.otherEfforts.map(alt => (
                  <div key={alt.effort} className="dtr-bb-alt-item">
                    <div className="dtr-bb-alt-head">
                      <span className="dtr-bb-effort">{alt.effort}</span>
                      <strong>{alt.row.score.toFixed(1)}%</strong>
                      {localOnly && alt.readyOnAccount === false && (
                        <span className={chipClass('muted')}>
                          {zh ? '非当前账号档位' : 'Outside account'}
                        </span>
                      )}
                    </div>
                    <span className="dtr-bb-metric-meta">
                      n={alt.row.samples} · {formatCi(alt.row.ci, locale)}
                    </span>
                    {renderProvenanceLine(alt.row, cache, locale)}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const renderTable = (section: string, rows: readonly BoardRow[], caption: string) => (
    <div className="dtr-bb-table-wrap">
      <table className="dtr-bb-table">
        <caption className="dtr-sr-only">{caption}</caption>
        <colgroup>
          <col className="dtr-bb-col-combo" />
          <col className="dtr-bb-col-suite" />
          <col className="dtr-bb-col-suite" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{zh ? '组合与强度' : 'Combination & effort'}</th>
            {model.columns.map(suite => (
              <th key={suite} scope="col" data-active={model.relevantSuite === suite ? 'true' : undefined}>
                <span className="dtr-bb-th-inner">
                  <span>{suiteNames[suite]}</span>
                  {model.relevantSuite === suite && (
                    <span className={chipClass('brand')}>{zh ? '主对比' : 'Active'}</span>
                  )}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => {
            const badge = rowRoleTag(row, zh);
            const effortLabel = row.effort || (zh ? '默认' : 'default');
            return (
              <tr key={row.key} data-role={row.role}>
                <th scope="row">
                  <div className="dtr-bb-combo">
                    <div className="dtr-bb-combo-head">
                      <span className="dtr-bb-combo-model">{row.model}</span>
                      <span className="dtr-bb-effort">{effortLabel}</span>
                    </div>
                    <div className="dtr-bb-combo-sub">
                      <span>{formatAgentLabel(row.agent, local)}</span>
                      <span className={chipClass(badge.tone)}>{badge.label}</span>
                    </div>
                  </div>
                </th>
                {model.columns.map((suite, idx) => (
                  <td key={suite}>
                    <div className="dtr-bb-cell-label" aria-hidden="true">
                      <span>{suiteNames[suite]}</span>
                      {model.relevantSuite === suite && (
                        <span className={chipClass('brand')}>{zh ? '主对比' : 'Active'}</span>
                      )}
                    </div>
                    {renderCell(section, row, suite, idx)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const primaryChoice = recommendation?.primary;
  const fallbackChoice = recommendation?.fallback;
  const coverage = primaryChoice?.benchmarkCoverage;
  const extraPanelId = `${idPrefix}-extra-efforts`;
  const peerPanelId = `${idPrefix}-peer-agents`;

  return (
    <section className="dtr-section dtr-benchmark-board" data-scope={localOnly ? 'local' : 'public'}>
      <style>{BENCHMARK_BOARD_CSS}</style>
      {!collapsible && <div className="dtr-bb-head">
        <h3>{zh ? '代理与模型跑分' : 'Agent and model benchmarks'}</h3>
        <p className="dtr-bb-caveat">{zh
          ? '公开评测成绩与成本，不代表本机成功率或订阅账单。'
          : 'Public benchmark scores and costs, not your local success rate or subscription bill.'}</p>
      </div>}

      <div className="dtr-bb-sources" aria-label={zh ? '评测数据源状态' : 'Benchmark sources'}>
        {suites.map(suite => {
          const info = model.suiteStatuses[suite];
          const isRetry = info.kind === 'error' || info.kind === 'stale-error';
          const isThisBusy = source.busy === suite;
          const recordLabel = zh
            ? `${info.rowCount} 条记录`
            : `${info.rowCount} ${info.rowCount === 1 ? 'record' : 'records'}`;
          const metaParts = [suiteStateText(info.kind, zh)];
          if (info.hasCache) metaParts.push(recordLabel);
          if (info.fetchedAt) metaParts.push(formatCachedAt(info.fetchedAt, locale));
          else if (info.kind === 'empty') metaParts.push(zh ? '尚未刷新' : 'Not refreshed yet');
          if (info.skipped > 0) {
            metaParts.push(
              zh
                ? `跳过无法归属的记录 ${info.skipped}`
                : `Unattributable records skipped: ${info.skipped}`,
            );
          }
          const actionVerb = isRetry ? (zh ? '重试' : 'Retry') : (zh ? '刷新' : 'Refresh');
          return (
            <div
              key={suite}
              className="dtr-bb-source"
              data-suite={suite}
              data-state={info.kind}
              data-active={info.activeForScenario ? 'true' : undefined}
            >
              <div className="dtr-bb-source-main">
                <div className="dtr-bb-source-title">
                  <span className="dtr-bb-dot" data-state={info.kind} aria-hidden="true" />
                  <strong>{info.name}</strong>
                  {info.activeForScenario && (
                    <span className={chipClass('brand')}>{zh ? '当前对比' : 'Active'}</span>
                  )}
                </div>
                <small className="dtr-bb-source-meta" role="status">
                  {metaParts.join(' · ')}
                </small>
                {info.errorMessage && (
                  <small className="dtr-bb-source-err">{info.errorMessage}</small>
                )}
              </div>
              <button
                type="button"
                className="dtr-bb-refresh"
                aria-label={`${actionVerb} ${info.name}`}
                aria-busy={isThisBusy || undefined}
                data-retry={isRetry ? 'true' : undefined}
                disabled={disabled || Boolean(source.busy)}
                onClick={() => void source.load(suite)}
              >
                {isThisBusy ? (zh ? '刷新中…' : 'Refreshing…') : actionVerb}
              </button>
            </div>
          );
        })}
      </div>

      {model.hostCacheError && (
        <div className="dtr-bb-host-alert" role="status">
          <span>
            {zh ? '无法连接主机读取缓存' : 'Host unavailable while loading cache'} · {model.hostCacheError}
          </span>
          <button
            type="button"
            className="dtr-bb-refresh"
            data-retry="true"
            aria-label={zh ? '重试读取缓存' : 'Retry loading cache'}
            disabled={disabled || Boolean(source.busy)}
            onClick={() => void source.load()}
          >
            {source.busy === 'cache' ? (zh ? '读取中…' : 'Loading…') : (zh ? '重试读取缓存' : 'Retry cache')}
          </button>
        </div>
      )}

      <div className="dtr-bb-toolbar">
        <div className="dtr-bb-scenario">
          <span className="dtr-bb-scenario-label">{zh ? '场景' : 'Scenario'}</span>
          <OctopusSelect
            aria-label={zh ? '筛选场景' : 'Filter scenario'}
            value={group}
            onChange={setGroup}
            options={[
              ...SCENARIO_GROUPS.map(g => ({ value: g.id, label: g[locale] })),
              { value: 'all', label: zh ? '全部场景' : 'All scenarios' },
            ]}
          />
        </div>
        <div
          className="dtr-bb-scope-toggle"
          role="group"
          aria-label={zh ? '数据范围视图' : 'Benchmark view scope'}
        >
          <button
            type="button"
            className="dtr-bb-scope-btn"
            aria-pressed={localOnly}
            onClick={() => setLocalOnly(true)}
          >
            <span>{zh ? '仅本机可用' : 'Local ready'}</span>
            <span className="dtr-bb-scope-count">{model.localCount}</span>
          </button>
          <button
            type="button"
            className="dtr-bb-scope-btn"
            aria-pressed={!localOnly}
            onClick={() => setLocalOnly(false)}
          >
            <span>{zh ? '全部公开参考' : 'Public reference'}</span>
            <span className="dtr-bb-scope-count">{model.publicCount}</span>
          </button>
        </div>
      </div>

      {group !== 'all' ? (
        <div className="dtr-bb-hero" aria-label={zh ? '开放选择预览' : 'Open-choice preview'}>
          <div className="dtr-bb-hero-head">
            <div className="dtr-bb-hero-title">
              <span>{zh ? '开放选择预览' : 'Open-choice preview'}</span>
              {groupDef && <strong>{groupDef[locale]}</strong>}
              <span className="dtr-bb-effort">{model.workload}</span>
            </div>
            {coverage ? (
              <span
                className={chipClass(
                  coverage.matched >= 2 ? 'success' : 'warn',
                  'dtr-bb-coverage',
                )}
              >
                {formatCoverageCopy(coverage, locale)}
              </span>
            ) : !recommendation?.blocked && primaryChoice?.basis === 'uncovered' ? (
              <span className={chipClass('muted')}>
                {zh ? '当前场景无对应评测' : 'No covering suite'}
              </span>
            ) : null}
          </div>

          {recommendation?.blocked ? (
            <div className="dtr-bb-blocked" role="status">
              <strong>{zh ? '预检停止' : 'Preflight stopped'}</strong>
              <span>{recommendation.blocked}</span>
            </div>
          ) : primaryChoice ? (
            <div className="dtr-bb-picks">
              {(['primary', 'fallback'] as const).map(slot => {
                const choice = slot === 'primary' ? primaryChoice : fallbackChoice;
                const isPrimary = slot === 'primary';
                const slotLabel = isPrimary ? (zh ? '首选' : 'Primary') : (zh ? '备选' : 'Fallback');
                if (!choice) {
                  return (
                    <div key={slot} className="dtr-bb-pick">
                      <div className="dtr-bb-pick-top">
                        <span className={chipClass('muted')}>{slotLabel}</span>
                      </div>
                      <div className="dtr-bb-pick-score">
                        {zh ? '当前无可用备选组合' : 'No fallback combination ready'}
                      </div>
                    </div>
                  );
                }
                const endpoint = formatEndpointName(choice.endpoint, local);
                const effortLabel = choice.effort ?? (zh ? '默认' : 'default');
                const tag = basisTag(choice.basis, zh);
                return (
                  <div
                    key={slot}
                    className={`dtr-bb-pick${isPrimary ? ' dtr-bb-pick-primary' : ''}`}
                    data-slot={slot}
                  >
                    <div className="dtr-bb-pick-top">
                      <span className={chipClass(isPrimary ? 'brand' : 'muted')}>{slotLabel}</span>
                      <span className={chipClass(tag.tone)}>{tag.label}</span>
                    </div>
                    <div className="dtr-bb-pick-name">
                      <span className="dtr-bb-pick-channel">{endpoint.channel} /</span>
                      <span className="dtr-bb-pick-model">{`${endpoint.model} (${effortLabel})`}</span>
                    </div>
                    {renderCandidateMetric(choice, model.relevantSuite, source.snapshot, model.suiteStatuses, locale)}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="dtr-bb-all-banner">
              {zh ? '当前没有就绪的推荐组合。' : 'No ready recommendation for this scenario.'}
            </div>
          )}

          <div className="dtr-bb-hero-foot">
            {primaryChoice && !recommendation?.blocked && (
               <p className="dtr-bb-basis-line">{basisCopy[primaryChoice.basis][locale]}</p>
            )}
            {primaryChoice && !recommendation?.blocked && primaryChoice.comparison && (
              <div className="dtr-bb-comparison">
                <span className="dtr-bb-comparison-label">
                  {zh
                     ? (primaryChoice.basis === 'close' ? '实测前两名分差不足，仍按预设选择' : '实测前两名（不一定是首选和备选）')
                     : (primaryChoice.basis === 'close' ? 'Top measured scores are too close; using the preset' : 'Top two measured scores (not necessarily the primary and fallback)')}
                </span>
                <span className="dtr-bb-comparison-value">{primaryChoice.comparison}</span>
              </div>
            )}
            {!model.relevantSuite && primaryChoice && !recommendation?.blocked && primaryChoice.basis !== 'uncovered' && (
              <small className="dtr-bb-assumptions">
                {zh ? '当前类别与工作类型没有对应评测。' : 'No suite covers this category and workload.'}
              </small>
            )}
            <small className="dtr-bb-assumptions">
              {zh
                ? '假设常规文本任务、默认难度、当前强度配置，无额外工具需求。仅预览已知授权，派单时复核。'
                : 'Routine text task, default difficulty, current effort profile, no additional tools. Known grants only; rechecked at dispatch.'}
            </small>
          </div>
        </div>
      ) : (
        <p className="dtr-bb-all-banner">
          {zh
            ? '当前查看全部场景。请选择具体场景以查看后端生成的主/备开放选择预览与覆盖状态。'
            : 'Showing all scenarios. Select a specific scenario to view its primary/fallback preview and coverage.'}
        </p>
      )}

      <div className="dtr-bb-view-bar" data-scope={localOnly ? 'local' : 'public'}>
        <span className="dtr-bb-view-title">
          {localOnly
            ? (zh ? '仅本机可用视图' : 'Local-ready view')
            : (zh ? '全部公开参考视图' : 'Public reference view')}
          <span className={chipClass(localOnly ? 'brand' : 'muted')}>{model.primaryRows.length}</span>
        </span>
        <span className="dtr-bb-view-note">
          {localOnly
             ? (zh
               ? '按当前强度比较。其他强度与代理见下方。'
               : 'Comparing the current effort. Other efforts and agents are listed below.')
            : (zh
              ? '包含本机未安装、未登录或超出当前账号强度的代理与档位，仅作横向参考。'
              : 'Includes agents, models, or efforts not ready on this machine—reference only.')}
        </span>
      </div>

      {model.primaryRows.length > 0 ? (
        renderTable(
          'main',
          model.primaryRows,
          localOnly
            ? (zh ? '本机可用组合跑分表' : 'Local-ready combination benchmarks')
            : (zh ? '全部公开参考跑分表' : 'Public reference combination benchmarks'),
        )
      ) : (
        <div className="dtr-bb-empty-state">
          {localOnly
            ? (zh
              ? '当前筛选下没有本机就绪组合。可切换“全部公开参考”浏览已载入的公开评测记录。'
              : 'No ready local combinations match this filter. Switch to Public reference to inspect loaded public records.')
            : (zh
              ? '当前筛选下无可显示的公开记录。'
              : 'No combinations match this filter.')}
        </div>
      )}

      {model.extraEffortRows.length > 0 && (
        <div className="dtr-bb-drawer" data-drawer="extra-efforts">
          <button
            type="button"
            className="dtr-bb-drawer-btn"
            aria-expanded={showExtraEfforts}
            aria-controls={showExtraEfforts ? extraPanelId : undefined}
            onClick={() => setShowExtraEfforts(open => !open)}
          >
            <span className="dtr-bb-drawer-title">
              <span aria-hidden="true">{showExtraEfforts ? '▾' : '▸'}</span>
              <span>
                {localOnly
                  ? (zh ? '本机其他可用强度' : 'Other ready effort levels')
                  : (zh ? '其他强度档位' : 'Other effort levels')}
              </span>
              <span className="dtr-bb-drawer-note">
                {zh ? '非当前场景默认档位，不替代主表成绩' : 'Non-active tiers; do not replace primary row scores'}
              </span>
            </span>
            <span className={chipClass('muted')}>{model.extraEffortRows.length}</span>
          </button>
          {showExtraEfforts && (
            <div id={extraPanelId} className="dtr-bb-drawer-body">
              {renderTable(
                'extra',
                model.extraEffortRows,
                zh ? '其他强度档位跑分表' : 'Additional effort level benchmarks',
              )}
            </div>
          )}
        </div>
      )}

      {localOnly && model.peerAgentRows.length > 0 && (
        <div className="dtr-bb-drawer" data-drawer="peer-agents">
          <button
            type="button"
            className="dtr-bb-drawer-btn"
            aria-expanded={showPeerAgents}
            aria-controls={showPeerAgents ? peerPanelId : undefined}
            onClick={() => setShowPeerAgents(open => !open)}
          >
            <span className="dtr-bb-drawer-title">
              <span aria-hidden="true">{showPeerAgents ? '▾' : '▸'}</span>
              <span>{zh ? '同模型其他代理参考' : 'Same-model other-agent references'}</span>
              <span className="dtr-bb-drawer-note">
                {zh
                  ? '不同代理工具链的成绩仅供横向参考，不参与自动排序'
                  : 'Scores from other harnesses are reference only and excluded from auto-ranking'}
              </span>
            </span>
            <span className={chipClass('muted')}>{model.peerAgentRows.length}</span>
          </button>
          {showPeerAgents && (
            <div id={peerPanelId} className="dtr-bb-drawer-body">
              {renderTable(
                'peer',
                model.peerAgentRows,
                zh ? '同模型其他代理参考跑分表' : 'Same-model other-agent reference benchmarks',
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
