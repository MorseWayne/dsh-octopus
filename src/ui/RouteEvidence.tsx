import * as React from 'react';
import { basisCopy } from '../core/combination-benchmarks.ts';
import { BUILTINS, isBuiltinId } from '../core/categories.ts';
import type { LocalAgentRunSnapshot, RouteDecision } from '../core/local-agent-runs.ts';
import { formatLocalAgentLabel } from '../core/local-agents.ts';
import { executionLabel } from './octopus-labels.ts';
import { dispatchStats } from './dispatch-stats.ts';
import type { Translate } from './settings-copy.ts';

type CopyKey = Parameters<Translate>[0];
type Exclusion = RouteDecision['excluded'][number];

const sources = {
  coordinator: 'coordinatorMode', standard: 'dispatchStandard', workbench: 'dispatchWorkbench',
  handoff: 'dispatchHandoff', maintenance: 'dispatchMaintenance',
} as const;
export const methods = {
  'scenario-primary': 'dispatchPrimary', 'scenario-fallback': 'dispatchFallback', 'requested-once': 'dispatchPinned',
  'exception-category': 'dispatchCategoryRule', 'exception-agent': 'dispatchAgentRule',
  'auto-ranked': 'dispatchRanked', 'fallback-default': 'dispatchDefault',
} as const;
const pins = { agent: 'octopusExecutor', model: 'localAgentsModelLabel', accountId: 'octopusAccount',
  effort: 'routeEffort', fast: 'localAgentsFastMode' } as const;
const reasons = {
  disabled: 'dispatchDisabled', unavailable: 'dispatchUnavailable', 'missing-capability': 'dispatchMissing',
  'account-mismatch': 'dispatchMismatch', 'account-exhausted': 'dispatchExhausted', 'quota-avoided': 'dispatchQuota',
  'model-mismatch': 'dispatchModelMismatch', 'account-unsupported': 'dispatchUnsupported', unknown: 'dispatchUnknown',
} as const;
const requirements = {
  requiresShell: 'dispatchShell', requiresDirectoryListing: 'dispatchList', requiresWorkspaceSearch: 'dispatchSearch',
  requiresImage: 'dispatchImages', requiresImageAttachment: 'dispatchAttachment', requiresAdditionalReadRoots: 'dispatchExtraRead',
  requiresResume: 'octopusResumeCapability', requiresStrictReadOnly: 'octopusStrictCapability', requiresWorktree: 'localAgentsWorktreeTag',
  requireFreeOpenCode: 'dispatchFree', requireAutomaticNativeOpenCode: 'dispatchNative',
} as const;
const difficulty = { light: 'effortLight', standard: 'effortStandard', heavy: 'effortHeavy' } as const;

function target(row: Pick<Exclusion, 'agent' | 'model' | 'accountRef'>, t: Translate) {
  return [formatLocalAgentLabel(row.agent), row.model, row.accountRef && t('octopusAccount') + ' #' + row.accountRef]
    .filter(Boolean).join(' · ');
}

export const routeEvidenceStyles = `
.oct-decision { margin: 8px 0 0; padding: 8px 0 0; border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 16%, transparent)); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.oct-decision > div { display: grid; grid-template-columns: minmax(0, min(32%, 7.5em)) minmax(0, 1fr); gap: 8px; padding-block: 2px; }
.oct-decision dt { color: var(--dsw-alias-label-secondary, inherit); }
.oct-decision dd { margin: 0; color: var(--dsw-alias-label-primary, CanvasText); }
.oct-decision strong { font-weight: 600; }
.oct-decision dd > div + div { margin-top: 3px; }
.oct-decision dd > small { font-size: inherit; color: var(--dsw-alias-label-secondary, inherit); }
.oct-card-decision { padding: 7px 14px; font-size: 12px; line-height: 1.5; border-bottom: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 16%, transparent)); }
.oct-card-decision summary { cursor: pointer; color: var(--dsw-alias-label-secondary, inherit); }
.oct-card-decision summary:hover { color: var(--dsw-alias-label-primary, CanvasText); }
.oct-card-decision summary:focus-visible, .oct-routing-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, currentColor); outline-offset: 2px; }
`;

export function RouteEvidence({ decision, t, compact = false }: {
  decision: RouteDecision | undefined; t: Translate; compact?: boolean;
}) {
  if (decision?.version !== 1) return <div className={compact ? 'oct-card-decision' : 'oct-decision'}>
    {t('dispatchInitial')} · {t('dispatchUnknown')}
  </div>;
  const { chosen, scenario, selectionMode, source, category, constraints, excluded, excludedOmitted } = decision;
  const row = (key: CopyKey, value: React.ReactNode) => <div><dt>{t(key)}</dt><dd>{value}</dd></div>;
  const method = t(methods[selectionMode]);
  const join = t('language') === 'zh' ? '、' : ', ';
  const content = <dl className="oct-decision" aria-label={t('dispatchInitial')}>
    {row('dispatchSource', t(sources[source]))}
    {row('dispatchMethod', <>{method}{decision.requested.length > 0 && ' · ' + decision.requested.map(key => t(pins[key])).join(join)}</>)}
    {decision.basis && row('dispatchBasis', basisCopy[decision.basis][t('language') === 'zh' ? 'zh' : 'en'])}
    {row('dispatchSelected', <>
      <div><strong>{target(chosen, t)}{chosen.effort && ' · ' + chosen.effort}</strong></div>
      {chosen.unavailableEffort && <small>{t('dispatchUnavailableEffort', { effort: chosen.unavailableEffort })}</small>}
    </>)}
    {row('dispatchRule', <>
      {scenario.primary && <div>{t('routePrimary')} · {target(scenario.primary, t)}</div>}
      {scenario.fallback && <div>{t('routeFallback')} · {target(scenario.fallback, t)}</div>}
      {!scenario.primary && !scenario.fallback && <div>{t(scenario.needsLocalTarget ? 'dispatchPaused' : 'dispatchNoTargets')}</div>}
      {scenario.effort && <div>{t('routeEffort')} · {scenario.effort === 'auto' ? t('routeAuto') : scenario.effort}</div>}
      <small title={decision.configDigest}>{t('dispatchConfig')} {decision.configDigest.slice(0, 10)}</small>
    </>)}
    {row('dispatchTask', <>{isBuiltinId(category) ? BUILTINS[category][t('language') === 'zh' ? 'zh' : 'en'].name : category}{decision.difficulty && ' · ' + t(difficulty[decision.difficulty])}</>)}
    {row('dispatchBoundary', executionLabel(decision.writeBoundary, t))}
    {row('dispatchRequired', constraints.length
      ? constraints.map(key => key === 'requiresMcpBridge' ? 'MCP' : t(requirements[key])).join(join) : t('routeNone'))}
    {(excluded.length > 0 || excludedOmitted > 0) && row('dispatchExcluded', <>
      {excluded.map((item, index) => <div key={index}>{target(item, t)} · {t(reasons[item.reason])}
        {item.reason === 'missing-capability' && item.missingOperations?.length
          ? ' · ' + item.missingOperations.map(op => t(requirements[op])).join(join) : null}</div>)}
      {excludedOmitted > 0 && <small>{t('dispatchOmitted', { count: excludedOmitted })}</small>}
    </>)}
  </dl>;
  return compact ? <details className="oct-card-decision">
    <summary>{t('dispatchInitial')} · {t(sources[source])} · {method}</summary>
    {content}
  </details> : content;
}

export function DispatchStats({ runs, t, loading, error }: {
  runs: readonly LocalAgentRunSnapshot[]; t: Translate; loading: boolean; error?: string | undefined;
}) {
  const stats = React.useMemo(() => dispatchStats(runs), [runs]);
  const { total, withPrimary, fallbackReasons, missingOperations } = stats;
  const pending = error ? t('dispatchError') : loading ? t('hostToolsLoading') : undefined;
  const observed = (count: number, incomplete = stats.incompleteRuns) =>
    !incomplete ? count : count ? '≥' + count : t('dispatchUnknown');
  const line = (label: string, value: React.ReactNode) => <div className="oct-stat-line"><span>{label}</span><b>{value}</b></div>;
  const ways = (row: typeof total) => <div className="oct-stat-ways">
    <span>{t('dispatchAuto')} {row.automatic}</span><span>{t('dispatchNamed')} {row.requested}</span><span>{t('dispatchUnknown')} {row.unknown}</span>
  </div>;
  return <details className="oct-dispatch-stats">
    <summary>{t('dispatchStats')}{!pending && (total.fresh > 0 || stats.handoffs > 0) && <span>{t('dispatchNew')} {total.fresh} · {t('dispatchResumes')} {stats.resumes}</span>}</summary>
    {pending ? <p role="status">{pending}</p> : <>
      <p>{t('dispatchScope')}</p>
      {stats.handoffs > 0 && line(t('dispatchHandoffs'), stats.handoffs)}
      {total.fresh === 0 ? <p>{t('dispatchEmpty')}</p> : <>
        {ways(total)}
        {stats.agents.map(([agent, row]) => <div className="oct-stat-agent" key={agent}>
          {line(agent ? formatLocalAgentLabel(agent) : t('dispatchUnknown'),
            <>{t('dispatchNew')} {row.fresh} · {t('dispatchFinished')} {row.completed}</>)}
          {ways(row)}
        </div>)}
        <div className="oct-stat-group">
          {line(t('dispatchFinished'), total.completed + ' / ' + total.fresh)}
          <div className="oct-stat-ways">
            <span>{t('octopusRunning')} {stats.running}</span>
            <span>{t('localAgentsPhaseFailed')} {stats.failed}</span>
            <span>{t('octopusStopped')} {stats.stopped}</span>
          </div>
          <p>{t('dispatchLatest')}</p>
        </div>
        <div className="oct-stat-group">
          {stats.incompleteRuns > 0 && <p>{t('dispatchIncomplete', { count: stats.incompleteRuns })}</p>}
          {withPrimary ? <>
            {line(t('dispatchChain'), withPrimary)}
            {line(t('dispatchHit'), stats.primaryHits + ' / ' + withPrimary)}
            {line(t('dispatchFallbacks'), stats.fallbacks + ' / ' + withPrimary)}
            {stats.fallbacks > 0 && <div className="oct-stat-breakdown">
              <strong>{t('dispatchReasons')}</strong>
              {[...fallbackReasons].map(([key, count]) => <React.Fragment key={key}>{line(t(reasons[key]), observed(count, stats.incompleteFallbacks))}</React.Fragment>)}
            </div>}
          </> : <p>{t('dispatchNoChain')}</p>}
          {total.automatic > 0 && line(t('dispatchGaps'), observed(stats.missing) + ' / ' + total.automatic)}
          {missingOperations.size > 0 && <div className="oct-stat-breakdown">
            {[...missingOperations].map(([key, count]) => <React.Fragment key={key}>{line(t(requirements[key]), observed(count))}</React.Fragment>)}
          </div>}
          {(stats.fallbacks > 0 || stats.missing > 0) && <p>{t('dispatchCounting')}</p>}
        </div>
      </>}
    </>}
  </details>;
}
