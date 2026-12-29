import * as React from 'react';
import { tokenSplit, type AnalyticsDashboardSnapshot, type AnalyticsUsage } from '../../../core/analytics.ts';
import type { Translate } from '../../settings-copy.ts';
import { formatCostUsd, formatTokenCount } from './analytics-client.ts';

function tokenValue(value: number, reported = true) {
  if (!reported) return '—';
  const exact = value.toLocaleString('en-US');
  return <span title={exact} aria-label={exact}>{formatTokenCount(value)}</span>;
}

function UsageCells({ usage, t }: { usage: AnalyticsUsage; t: Translate }) {
  const { tokens, runs, tokenReportedRuns, pricedRuns, estimatedCostUsd } = usage;
  const { input, output, unclassified } = tokenSplit(tokens);
  const split = tokens.reported && (input + output > 0 || tokens.total === 0);
  const count = (n: number) => tokenValue(n, split);
  return <>
    <td>{runs}</td>
    <td>{count(input)}</td>
    <td className="oct-an-subcount">{count(tokens.cachedRead)}</td>
    <td>{count(output)}</td>
    <td className="oct-an-subcount">{count(tokens.reasoning)}</td>
    <td>{tokenValue(tokens.total, tokens.reported)}
      {unclassified > 0 && <small>{t('anUnsplit')} {tokenValue(unclassified)}</small>}
      {tokenReportedRuns < runs && <small>{t('anReported', { count: tokenReportedRuns, runs })}</small>}
    </td>
    <td><strong>{formatCostUsd(estimatedCostUsd)}</strong>
      {pricedRuns < runs && <small>{t('anPriced', { count: pricedRuns, runs })}</small>}
    </td>
  </>;
}

export function ModelUsage({ snapshot, t, onModel }: {
  snapshot: AnalyticsDashboardSnapshot;
  t: Translate;
  onModel: (model: string) => void;
}) {
  const [mode, setMode] = React.useState<'day' | 'model'>('model');
  const daily = mode === 'day';
  const [expanded, setExpanded] = React.useState('');
  const { overview, model } = snapshot;
  const modelRow = (row: AnalyticsUsage & { key: string }) => (
    <tr key={row.key} data-usage-model={row.key}>
      <th scope="row">
        <button type="button" aria-pressed={model === row.key} onClick={() => onModel(model === row.key ? '' : row.key)}>
          {row.key}
        </button>
      </th>
      <UsageCells usage={row} t={t} />
    </tr>
  );
  return (
    <article className="oct-an-card" data-analytics-usage="true">
      <div className="oct-an-card-head">
        <div className="oct-an-card-title-group">
          <h3 className="oct-an-card-title">{t('anUsageTitle')} <span className="oct-an-cost">{formatCostUsd(overview.estimatedCostUsd)}</span></h3>
          <p className="oct-an-card-sub">{t('anCostHint', { count: overview.pricedRuns, runs: overview.runs })}</p>
        </div>
        <div className="oct-ds-segmented" role="group" aria-label={t('anUsageTitle')}>
          {(['model', 'day'] as const).map(item => (
            <button key={item} type="button" className="oct-ds-seg-item" data-usage-mode={item}
              data-active={mode === item} aria-pressed={mode === item} onClick={() => setMode(item)}>
              {t(item === 'day' ? 'anByDay' : 'anByModel')}
            </button>
          ))}
        </div>
      </div>
      <div className="oct-an-usage-scroll">
        <table className="oct-an-usage" aria-label={t('anUsageTitle')}>
          <thead><tr>
            <th scope="col">{t(daily ? 'anDate' : 'anFilterModel')}</th>
            <th scope="col">{t('anMetricRuns')}</th>
            <th scope="col">{t('anInputTotal')}</th>
            <th scope="col">{t('anOfCache')}</th>
            <th scope="col">{t('anOutputTotal')}</th>
            <th scope="col">{t('anOfReasoning')}</th>
            <th scope="col">{t('anTotalTokens')}</th>
            <th scope="col">{t('anCost')}</th>
          </tr></thead>
          <tbody>
            {daily ? snapshot.daily.map(day => (
              <React.Fragment key={day.date}>
                <tr data-usage-date={day.date}>
                  <th scope="row">
                    <button type="button" aria-expanded={day.date === expanded}
                      onClick={() => setExpanded(day.date === expanded ? '' : day.date)}>
                      <span aria-hidden="true">{day.date === expanded ? '▾' : '▸'}</span> {day.date}
                    </button>
                  </th>
                  <UsageCells usage={day} t={t} />
                </tr>
                {day.date === expanded && day.models.map(modelRow)}
              </React.Fragment>
            )) : snapshot.models.map(modelRow)}
          </tbody>
          <tfoot><tr><th scope="row">{t('anTotal')}</th><UsageCells usage={overview} t={t} /></tr></tfoot>
        </table>
      </div>
      <p className="oct-an-card-sub">{t('anUsageHint', { zone: snapshot.timeZone })} {t(daily ? 'anExpandDay' : 'anClickModel')}</p>
    </article>
  );
}
