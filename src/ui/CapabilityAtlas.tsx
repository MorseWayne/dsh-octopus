import * as React from 'react';
import { ATLAS_MODELS, type AtlasFamily, type AtlasModel, type SubscriptionPlanId } from '../core/capability-atlas.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { Translate } from './settings-copy.ts';
import { formatAtlasCopy, type AtlasCopyKey, type AtlasLocale } from './capability-atlas-copy.ts';
import { atlasStyles } from './capability-atlas-styles.tsx';
import {
  availableAtlasFamilies,
  availableAtlasSubscriptions,
  availableAtlasSuites,
  availableAtlasTasks,
  buildSuiteComparison,
  countSubscriptionsForContext,
  countTasksForContext,
  DEFAULT_ATLAS_FILTERS,
  failedMappedProviders,
  filterAtlasModels,
  formatContextWindow,
  formatScore,
  formatTaskLabel,
  groupModelMeasurements,
  isFilterActive,
  resolveEffortProfile,
  resolveModelConnection,
  safeExternalUrl,
  selectActiveModel,
  summarizeConnectionCounts,
  type AtlasConnectionStatus,
  type AtlasEffortProfile,
  type AtlasFamilyFilter,
  type AtlasFilterState,
  type AtlasModelConnection,
  type AtlasRouteEvaluation,
  type AtlasSubscriptionFilter,
} from './capability-atlas-view.ts';

export interface CapabilityAtlasProps {
  t: Translate;
  catalog: CatalogIndex;
  ready: boolean;
}

const ALL_FAMILIES = availableAtlasFamilies(ATLAS_MODELS);
const ALL_SUBSCRIPTIONS = availableAtlasSubscriptions(ATLAS_MODELS);
const ALL_TASKS = availableAtlasTasks(ATLAS_MODELS);
const ALL_SUITES = availableAtlasSuites(ATLAS_MODELS);

type CopyFn = (key: AtlasCopyKey, params?: Readonly<Record<string, string | number>>) => string;

function stageCopyKey(stage: AtlasModel['stage']): AtlasCopyKey {
  switch (stage) {
    case 'stable': return 'stageStable';
    case 'preview': return 'stagePreview';
    case 'documented': return 'stageDocumented';
    case 'historical': return 'stageHistorical';
  }
}

function statusCopyKey(status: AtlasConnectionStatus): AtlasCopyKey {
  switch (status) {
    case 'connected': return 'statusConnected';
    case 'notConnected': return 'statusNotConnected';
    case 'unverified': return 'statusUnverified';
  }
}

function subscriptionCopyKey(plan: SubscriptionPlanId): AtlasCopyKey {
  switch (plan) {
    case 'openai-codex': return 'subOpenaiCodex';
    case 'google-antigravity': return 'subGoogleAntigravity';
    case 'claude-subscription': return 'subClaudeSubscription';
    case 'github-copilot': return 'subGithubCopilot';
    case 'cn-coding-plan': return 'subCnCodingPlan';
  }
}

function routeDetailText(route: AtlasRouteEvaluation, copy: CopyFn): string {
  switch (route.reason) {
    case 'listed':
      if (route.discovered) {
        return route.advertisedEfforts.length > 0
          ? copy('routeDiscoveredEfforts', { efforts: route.advertisedEfforts.join(', ') })
          : copy('routeDiscoveredNoEfforts');
      }
      return route.advertisedEfforts.length > 0
        ? copy('routeListedEfforts', { efforts: route.advertisedEfforts.join(', ') })
        : copy('routeListedNoEfforts');
    case 'catalogNotReady':
      return copy('routeCatalogNotReady');
    case 'providerFailed':
      return copy('routeProviderFailed');
    case 'providerNotListed':
      return copy('routeProviderNotListed');
    case 'modelNotListed':
      return copy('routeModelNotListed');
  }
}

function formatProviderLabel(route: AtlasRouteEvaluation): string {
  return route.providerName && route.providerName !== route.provider
    ? `${route.providerName} (${route.provider})`
    : route.provider;
}

function formatProductEffortShort(profile: AtlasEffortProfile, copy: CopyFn): string {
  if (profile.productKind === 'unverified') return copy('specUnverified');
  if (profile.productKind === 'noneNamed') return copy('effortsNoNamedShort');
  if (profile.productEfforts.length <= 2) return profile.productEfforts.join(', ');
  return copy('effortsCount', { count: profile.productEfforts.length });
}

function formatProductEffortTitle(profile: AtlasEffortProfile, copy: CopyFn): string {
  if (profile.productKind === 'verified') {
    return copy('ledgerProductEfforts', { value: profile.productEfforts.join(', ') });
  }
  const detail = profile.productKind === 'unverified'
    ? copy('effortsUnverifiedDetail')
    : copy('effortsNoNamedDetail');
  return `${copy('specProductEfforts')}: ${detail}`;
}

function ModelDossier({
  model,
  connection,
  locale,
  copy,
}: {
  model: AtlasModel;
  connection: AtlasModelConnection;
  locale: AtlasLocale;
  copy: CopyFn;
}) {
  const idBase = React.useId();
  const specHeadingId = `${idBase}-specs`;
  const tasksHeadingId = `${idBase}-tasks`;
  const measurementsHeadingId = `${idBase}-measurements`;
  const routesHeadingId = `${idBase}-routes`;
  const notesHeadingId = `${idBase}-notes`;

  const ctx = formatContextWindow(model.context);
  const sourceLink = safeExternalUrl(model.source);
  const effortSourceLink = model.effortSource ? safeExternalUrl(model.effortSource) : null;
  const suiteGroups = groupModelMeasurements(model);
  const effortProfile = resolveEffortProfile(model);
  const noteText = model.notes?.[locale] || model.notes?.en || model.notes?.zh;
  const subscriptions = model.subscriptions ?? [];

  const connectedProviders = connection.connectedRoutes.map(formatProviderLabel).join(', ');
  const unverifiedProviders = connection.unverifiedRoutes.map(formatProviderLabel).join(', ');

  const statusHint = connection.status === 'connected'
    ? connection.unverifiedRoutes.length > 0
      ? copy('statusConnectedPartialUnverified', { connected: connectedProviders, unverified: unverifiedProviders })
      : copy('statusConnectedVia', { providers: connectedProviders })
    : connection.status === 'unverified'
      ? copy('statusUnverifiedHint')
      : connection.noMappedRoutes
        ? copy('statusNoMappedRoutes')
        : copy('statusNotConnectedHint');

  return <aside className="dtr-atlas-dossier" aria-label={copy('dossierTitle')}>
    <div className="dtr-atlas-dossier-head">
      <div className="dtr-atlas-dossier-title">
        <h4>{model.label}</h4>
        <span className="dtr-atlas-family" data-family={model.family}>{model.family}</span>
        <span className="dtr-atlas-stage" data-stage={model.stage}>{copy(stageCopyKey(model.stage))}</span>
      </div>
      <span className="dtr-atlas-model-id">{model.id}</span>
    </div>

    <div className="dtr-atlas-status-box" data-status={connection.status}>
      <div className="dtr-atlas-status-line">
        <span className="dtr-atlas-dot" data-status={connection.status} aria-hidden="true" />
        <span>{copy(statusCopyKey(connection.status))}</span>
      </div>
      <p className="dtr-atlas-status-hint">{statusHint}</p>
    </div>

    {noteText && <section className="dtr-atlas-block" aria-labelledby={notesHeadingId}>
      <h5 id={notesHeadingId}>{copy('specNotes')}</h5>
      <p className="dtr-atlas-notes">{noteText}</p>
    </section>}

    <section className="dtr-atlas-block" aria-labelledby={specHeadingId}>
      <h5 id={specHeadingId}>{copy('specSection')}</h5>
      <dl className="dtr-atlas-spec-grid">
        <div className="dtr-atlas-spec-item">
          <dt>{copy('specContext')}</dt>
          <dd>
            {ctx
              ? copy('contextCompactWithExact', { compact: ctx.compact, exact: ctx.exact })
              : <span className="dtr-atlas-cell-muted">{copy('specUnverified')}</span>}
          </dd>
        </div>

        <div className="dtr-atlas-spec-item">
          <dt>{copy('specInput')}</dt>
          <dd>
            {model.image === true
              ? copy('imageSupportedDetail')
              : model.image === false
                ? copy('imageTextOnlyDetail')
                : <span className="dtr-atlas-cell-muted">{copy('imageUnverifiedDetail')}</span>}
          </dd>
        </div>

        {subscriptions.length > 0 && <div className="dtr-atlas-spec-item dtr-atlas-spec-wide">
          <dt>{copy('specSubscriptions')}</dt>
          <dd>
            <div className="dtr-atlas-tags">
              {subscriptions.map(plan => (
                <span key={plan} className="dtr-atlas-tag">{copy(subscriptionCopyKey(plan))}</span>
              ))}
            </div>
          </dd>
        </div>}

        <div className="dtr-atlas-spec-item dtr-atlas-spec-wide">
          <dt>{copy('specProductEfforts')}</dt>
          <dd>
            <div className="dtr-atlas-effort-wrap">
              {effortProfile.productKind === 'verified'
                ? <span className="dtr-atlas-tags">
                  {effortProfile.productEfforts.map(effort => (
                    <span key={effort} className="dtr-atlas-effort-pill dtr-atlas-effort-product">{effort}</span>
                  ))}
                </span>
                : <span className="dtr-atlas-cell-muted">
                  {effortProfile.productKind === 'unverified'
                    ? copy('effortsUnverifiedDetail')
                    : copy('effortsNoNamedDetail')}
                </span>}
              {effortSourceLink && <span className="dtr-atlas-spec-sub">
                <a href={effortSourceLink.href} target="_blank" rel="noopener noreferrer">
                  {copy('effortSourceLink', { host: effortSourceLink.host })}
                </a>
              </span>}
            </div>
          </dd>
        </div>

        <div className="dtr-atlas-spec-item dtr-atlas-spec-wide">
          <dt>{copy('specBenchmarkedEfforts')}</dt>
          <dd>
            {effortProfile.benchmarkedEfforts.length > 0
              ? <div className="dtr-atlas-effort-wrap">
                <span className="dtr-atlas-tags">
                  {effortProfile.benchmarkedEfforts.map(effort => (
                    <span key={effort} className="dtr-atlas-effort-pill dtr-atlas-effort-bench">{effort}</span>
                  ))}
                </span>
                <span className="dtr-atlas-spec-sub">{copy('benchmarkedEffortsHint')}</span>
              </div>
              : <span className="dtr-atlas-cell-muted">{copy('benchmarkedEffortsNone')}</span>}
          </dd>
        </div>

        <div className="dtr-atlas-spec-item">
          <dt>{copy('specStage')}</dt>
          <dd>{copy(stageCopyKey(model.stage))}</dd>
        </div>

        <div className="dtr-atlas-spec-item">
          <dt>{copy('specUpdated')}</dt>
          <dd>{model.updated || <span className="dtr-atlas-cell-muted">{copy('specUnverified')}</span>}</dd>
        </div>

        <div className="dtr-atlas-spec-item dtr-atlas-spec-wide">
          <dt>{copy('specSource')}</dt>
          <dd>
            {sourceLink
              ? <a href={sourceLink.href} target="_blank" rel="noopener noreferrer">
                {copy('openSource', { host: sourceLink.host })}
              </a>
              : (model.source.trim() || <span className="dtr-atlas-cell-muted">{copy('specUnverified')}</span>)}
          </dd>
        </div>
      </dl>
    </section>

    <section className="dtr-atlas-block" aria-labelledby={tasksHeadingId}>
      <h5 id={tasksHeadingId}>{copy('specTasks')}</h5>
      {model.tasks.length > 0
        ? <div className="dtr-atlas-tags">
          {model.tasks.map(task => <span key={task} className="dtr-atlas-tag">{formatTaskLabel(task, locale)}</span>)}
        </div>
        : <p className="dtr-atlas-cell-muted">{copy('noTasksForModel')}</p>}
    </section>

    <section className="dtr-atlas-block" aria-labelledby={measurementsHeadingId}>
      <h5 id={measurementsHeadingId}>{copy('specMeasurements')}</h5>
      {suiteGroups.length > 0
        ? <div className="dtr-atlas-suite-list">
          {suiteGroups.map(group => <div key={group.suite} className="dtr-atlas-suite-card">
            <div className="dtr-atlas-suite-card-head">
              <span>{group.suite}</span>
            </div>
            <ul className="dtr-atlas-suite-entries">
              {group.entries.map((entry, idx) => {
                const entryLink = entry.source ? safeExternalUrl(entry.source) : null;
                return <li key={`${entry.effort}-${idx}`}>
                  <span className="dtr-atlas-effort-pill">{entry.effort}</span>
                  <span>
                    <strong>{formatScore(entry.score)}</strong>
                    {entryLink && <>
                      {' '}
                      <a href={entryLink.href} target="_blank" rel="noopener noreferrer">
                        {copy('measurementSource')}
                      </a>
                    </>}
                  </span>
                </li>;
              })}
            </ul>
          </div>)}
        </div>
        : <p className="dtr-atlas-cell-muted">{copy('noMeasurementsForModel')}</p>}
    </section>

    <section className="dtr-atlas-block" aria-labelledby={routesHeadingId}>
      <h5 id={routesHeadingId}>{copy('specRoutes')}</h5>
      {connection.routes.length > 0
        ? <ul className="dtr-atlas-route-list">
          {connection.routes.map(route => <li key={`${route.provider}\0${route.model}`} className="dtr-atlas-route-item">
            <div className="dtr-atlas-route-top">
              <span className="dtr-atlas-route-pair">
                <span className="dtr-atlas-dot" data-status={route.status} aria-hidden="true" />
                <span>{route.provider} / {route.model}</span>
              </span>
              <span className="dtr-atlas-cell-muted">{copy(statusCopyKey(route.status))}</span>
            </div>
            <span className="dtr-atlas-route-detail">{routeDetailText(route, copy)}</span>
          </li>)}
        </ul>
        : <p className="dtr-atlas-cell-muted">{copy('statusNoMappedRoutes')}</p>}
    </section>
  </aside>;
}

/**
 * Static bundled capability atlas.
 * Pure read-only visualization: browsing never alters candidate lists, routing
 * rules, or authorizations, and never issues model or network requests.
 */
export function CapabilityAtlas({ t, catalog, ready }: CapabilityAtlasProps) {
  const headingId = React.useId();
  const locale: AtlasLocale = t('language') === 'zh' ? 'zh' : 'en';
  const copy = React.useCallback<CopyFn>(
    (key, params) => formatAtlasCopy(locale, key, params),
    [locale],
  );

  const [filters, setFilters] = React.useState<AtlasFilterState>(DEFAULT_ATLAS_FILTERS);
  const [search, setSearch] = React.useState('');
  const [selectedSuite, setSelectedSuite] = React.useState<string>(() => ALL_SUITES[0] ?? '');
  const [selectedId, setSelectedId] = React.useState<string | undefined>(() => ATLAS_MODELS[0]?.id);
  const [compareOpen, setCompareOpen] = React.useState(true);

  const connections = React.useMemo(() => {
    const map = new Map<string, AtlasModelConnection>();
    for (const model of ATLAS_MODELS) {
      map.set(model.id, resolveModelConnection(model, catalog, ready));
    }
    return map;
  }, [catalog, ready]);

  const query = search.trim().toLowerCase();
  const searchedBase = React.useMemo(
    () => query
      ? ATLAS_MODELS.filter(m =>
        m.label.toLowerCase().includes(query)
        || m.id.toLowerCase().includes(query)
        || m.family.toLowerCase().includes(query)
        || (m.aliases?.some(alias => alias.toLowerCase().includes(query)) ?? false))
      : ATLAS_MODELS,
    [query],
  );

  const familyBase = React.useMemo(
    () => filterAtlasModels(searchedBase, {
      family: 'all',
      subscription: filters.subscription ?? 'all',
      task: filters.task,
      imageOnly: filters.imageOnly,
    }),
    [searchedBase, filters.subscription, filters.task, filters.imageOnly],
  );

  const familyCounts = React.useMemo(() => {
    const counts = new Map<AtlasFamily, number>();
    for (const family of ALL_FAMILIES) counts.set(family, 0);
    for (const model of familyBase) {
      counts.set(model.family, (counts.get(model.family) ?? 0) + 1);
    }
    return counts;
  }, [familyBase]);

  const subscriptionCounts = React.useMemo(
    () => countSubscriptionsForContext(searchedBase, filters, ALL_SUBSCRIPTIONS),
    [searchedBase, filters],
  );

  const taskCounts = React.useMemo(
    () => countTasksForContext(searchedBase, filters, ALL_TASKS),
    [searchedBase, filters],
  );

  const filtered = React.useMemo(
    () => filterAtlasModels(searchedBase, filters),
    [searchedBase, filters],
  );

  const statusCounts = React.useMemo(
    () => summarizeConnectionCounts(filtered, catalog, ready),
    [filtered, catalog, ready],
  );

  const failedProviders = React.useMemo(
    () => failedMappedProviders(ATLAS_MODELS, catalog, ready),
    [catalog, ready],
  );

  const activeModel = selectActiveModel(filtered, selectedId);
  const activeSuite = selectedSuite && ALL_SUITES.includes(selectedSuite)
    ? selectedSuite
    : (ALL_SUITES[0] ?? '');

  const suiteComparison = React.useMemo(
    () => (activeSuite ? buildSuiteComparison(filtered, activeSuite) : undefined),
    [filtered, activeSuite],
  );

  const activeConnection = activeModel
    ? (connections.get(activeModel.id) ?? resolveModelConnection(activeModel, catalog, ready))
    : undefined;

  const hasActiveFilter = isFilterActive(filters) || query.length > 0;

  const setFamily = (family: AtlasFamilyFilter) => {
    setFilters(prev => (prev.family === family ? prev : { ...prev, family }));
  };

  const setSubscription = (subscription: AtlasSubscriptionFilter) => {
    setFilters(prev => ((prev.subscription ?? 'all') === subscription ? prev : { ...prev, subscription }));
  };

  const setTask = (task: 'all' | string) => {
    setFilters(prev => ({ ...prev, task }));
  };

  const toggleImageOnly = (checked: boolean) => {
    setFilters(prev => (prev.imageOnly === checked ? prev : { ...prev, imageOnly: checked }));
  };

  const resetFilters = () => {
    setFilters(DEFAULT_ATLAS_FILTERS);
    setSearch('');
  };

  return <section className="dtr-section dtr-atlas" aria-labelledby={headingId}>
    {atlasStyles}

    <header className="dtr-atlas-toolbar">
      <div className="dtr-atlas-toolbar-top">
        <div className="dtr-atlas-title-group">
          <h3 id={headingId}>{copy('title')}</h3>
          <span className="dtr-atlas-readonly-tag">{copy('staticBadge')}</span>
        </div>
        <div className="dtr-atlas-summary-strip" aria-live="polite">
          <span>{copy('showingCount', { shown: filtered.length, total: ATLAS_MODELS.length })}</span>
          <span className="dtr-atlas-summary-item">
            <span className="dtr-atlas-dot" data-status="connected" aria-hidden="true" />
            {copy('summaryConnected', { count: statusCounts.connected })}
          </span>
          {statusCounts.unverified > 0 && <span className="dtr-atlas-summary-item">
            <span className="dtr-atlas-dot" data-status="unverified" aria-hidden="true" />
            {copy('summaryUnverified', { count: statusCounts.unverified })}
          </span>}
          <span className="dtr-atlas-summary-item">
            <span className="dtr-atlas-dot" data-status="notConnected" aria-hidden="true" />
            {copy('summaryNotConnected', { count: statusCounts.notConnected })}
          </span>
        </div>
      </div>

      <p className="dtr-atlas-notice">{copy('staticNotice')}</p>

      {!ready && <p className="dtr-atlas-banner" role="status">{copy('catalogUnverifiedBanner')}</p>}
      {ready && failedProviders.length > 0 && <p className="dtr-atlas-banner" role="status">
        {copy('catalogPartialBanner', { providers: failedProviders.join(', ') })}
      </p>}

      <div className="dtr-atlas-filters" role="region" aria-label={copy('filtersLabel')}>
        <div className="dtr-atlas-filter-group dtr-atlas-family-seg" role="group" aria-label={copy('familyLabel')}>
          <button
            type="button"
            className="dtr-atlas-chip"
            aria-pressed={filters.family === 'all'}
            onClick={() => setFamily('all')}
          >
            {copy('familyAll', { count: familyBase.length })}
          </button>
          {ALL_FAMILIES.map(family => {
            const count = familyCounts.get(family) ?? 0;
            return <button
              key={family}
              type="button"
              className="dtr-atlas-chip"
              aria-pressed={filters.family === family}
              data-empty={count === 0 || undefined}
              onClick={() => setFamily(family)}
            >
              {copy('familyItem', { family, count })}
            </button>;
          })}
        </div>

        <div className="dtr-atlas-filter-controls">
          {ALL_SUBSCRIPTIONS.length > 0 && (
            <select
              aria-label={copy('subscriptionLabel')}
              className="dtr-atlas-select"
              value={filters.subscription ?? 'all'}
              onChange={event => setSubscription(event.currentTarget.value as AtlasSubscriptionFilter)}
            >
              <option value="all">{copy('subscriptionAll')}</option>
              {ALL_SUBSCRIPTIONS.map(plan => {
                const count = subscriptionCounts.get(plan) ?? 0;
                return (
                  <option key={plan} value={plan}>
                    {copy(subscriptionCopyKey(plan))} ({count})
                  </option>
                );
              })}
            </select>
          )}

          {ALL_TASKS.length > 0 && (
            <select
              aria-label={copy('taskLabel')}
              className="dtr-atlas-select"
              value={filters.task}
              onChange={event => setTask(event.currentTarget.value)}
            >
              <option value="all">{copy('taskAll')}</option>
              {ALL_TASKS.map(taskId => {
                const count = taskCounts.get(taskId) ?? 0;
                return (
                  <option key={taskId} value={taskId}>
                    {formatTaskLabel(taskId, locale)} ({count})
                  </option>
                );
              })}
            </select>
          )}

          <input
            type="search"
            className="dtr-atlas-search"
            aria-label={copy('searchPlaceholder')}
            placeholder={copy('searchPlaceholder')}
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
          />

          <label className="dtr-atlas-image-toggle" data-active={filters.imageOnly || undefined}>
            <input
              type="checkbox"
              checked={filters.imageOnly}
              onChange={event => toggleImageOnly(event.currentTarget.checked)}
            />
            <span>{copy('imageOnlyToggle')}</span>
          </label>

          {hasActiveFilter && <button type="button" className="dtr-atlas-reset" onClick={resetFilters}>
            {copy('resetFilters')}
          </button>}
        </div>
      </div>
    </header>

    {filtered.length === 0 ? <div className="dtr-atlas-empty" role="status">
      <strong>{copy('emptyFilteredTitle')}</strong>
      <p>{copy('emptyFilteredHint')}</p>
      {hasActiveFilter && <button type="button" className="dtr-atlas-reset" onClick={resetFilters}>
        {copy('resetFilters')}
      </button>}
    </div> : <>
      <section className="dtr-atlas-compare" aria-label={copy('comparisonTitle')}>
        <div className="dtr-atlas-compare-head">
          <div className="dtr-atlas-compare-title-row">
            <h4>{copy('comparisonTitle')}</h4>
            {suiteComparison && suiteComparison.measured.length > 0 && <span className="dtr-atlas-scale">
              {copy('suiteScale', { max: formatScore(suiteComparison.scaleMax) })}
            </span>}
          </div>
          <div className="dtr-atlas-compare-actions">
            {ALL_SUITES.length > 0 && <div className="dtr-atlas-suite-tabs" role="group" aria-label={copy('suiteSelectorLabel')}>
              {ALL_SUITES.map(suite => <button
                key={suite}
                type="button"
                className="dtr-atlas-chip"
                aria-pressed={activeSuite === suite}
                onClick={() => { setSelectedSuite(suite); setCompareOpen(true); }}
              >
                {suite}
              </button>)}
            </div>}
            <button type="button" className="dtr-atlas-reset" aria-expanded={compareOpen} onClick={() => setCompareOpen(v => !v)}>
              {copy(compareOpen ? 'compareToggleHide' : 'compareToggleShow')}
            </button>
          </div>
        </div>

        {compareOpen && <>
          <p className="dtr-atlas-rule">{copy('suiteRule')}</p>

          {!suiteComparison ? <p className="dtr-atlas-cell-muted">{copy('noSuitesAvailable')}</p> : <>
            {suiteComparison.measured.length > 0 ? <ul className="dtr-atlas-bars">
              {suiteComparison.measured.map(row => {
                const connection = connections.get(row.model.id) ?? resolveModelConnection(row.model, catalog, ready);
                const selected = activeModel?.id === row.model.id;
                const statusLabel = copy(statusCopyKey(connection.status));
                return <li key={`${row.model.id}\0${row.effort}`}>
                  <button
                    type="button"
                    className="dtr-atlas-bar-btn"
                    aria-pressed={selected}
                    onClick={() => setSelectedId(row.model.id)}
                  >
                    <span className="dtr-atlas-bar-meta">
                      <span className="dtr-atlas-bar-name">{row.model.label}</span>
                      <span className="dtr-atlas-family" data-family={row.model.family}>{row.model.family}</span>
                      <span className="dtr-atlas-effort-pill" title={copy('effortTag', { effort: row.effort })}>
                        {row.effort}
                      </span>
                    </span>
                    <span className="dtr-atlas-track" aria-hidden="true">
                      <span
                        className="dtr-atlas-fill"
                        data-family={row.model.family}
                        style={{ inlineSize: `${row.barPct}%` }}
                      />
                    </span>
                    <span className="dtr-atlas-score">{formatScore(row.score)}</span>
                    <span className="dtr-atlas-bar-status" title={statusLabel}>
                      <span className="dtr-atlas-dot" data-status={connection.status} role="img" aria-label={statusLabel} />
                    </span>
                  </button>
                </li>;
              })}
            </ul> : <p className="dtr-atlas-cell-muted" role="status">
              {copy('suiteEmptyForFilter', { suite: suiteComparison.suite })}
            </p>}

            {suiteComparison.unmeasured.length > 0 && <details className="dtr-atlas-unmeasured">
              <summary className="dtr-atlas-unmeasured-title">
                {copy('unmeasuredHeading', { suite: suiteComparison.suite, count: suiteComparison.unmeasured.length })}
              </summary>
              <div className="dtr-atlas-unmeasured-list">
                {suiteComparison.unmeasured.map(model => {
                  const connection = connections.get(model.id) ?? resolveModelConnection(model, catalog, ready);
                  const selected = activeModel?.id === model.id;
                  return <button
                    key={model.id}
                    type="button"
                    className="dtr-atlas-unmeasured-chip"
                    aria-pressed={selected}
                    title={copy('unmeasuredDash')}
                    onClick={() => setSelectedId(model.id)}
                  >
                    <span className="dtr-atlas-dot" data-status={connection.status} aria-hidden="true" />
                    <span>{model.label}</span>
                  </button>;
                })}
              </div>
            </details>}
          </>}
        </>}
      </section>

      <div className="dtr-atlas-workbench">
        <div className="dtr-atlas-ledger" role="region" aria-label={copy('ledgerTitle')}>
          <div className="dtr-atlas-ledger-bar">
            <h4>{copy('ledgerTitle')}</h4>
            <span className="dtr-atlas-chip-count">{copy('ledgerCount', { count: filtered.length })}</span>
          </div>

          <div className="dtr-atlas-ledger-body">
            <div className="dtr-atlas-ledger-head" aria-hidden="true">
              <span>{copy('colModel')}</span>
              <span>{copy('colStage')}</span>
              <span>{copy('colContext')}</span>
              <span>{copy('colInput')}</span>
              <span>{copy('colReasoning')}</span>
              <span>{copy('colHost')}</span>
            </div>

            <div className="dtr-atlas-ledger-rows">
              {filtered.map(model => {
                const connection = connections.get(model.id) ?? resolveModelConnection(model, catalog, ready);
                const selected = activeModel?.id === model.id;
                const ctx = formatContextWindow(model.context);
                const statusLabel = copy(statusCopyKey(connection.status));
                const inputLabel = model.image === true
                  ? copy('imageSupportedShort')
                  : model.image === false
                    ? copy('imageTextOnlyShort')
                    : copy('specUnverified');
                const effortProfile = resolveEffortProfile(model);
                const productEffortLine = copy('ledgerProductEfforts', {
                  value: formatProductEffortShort(effortProfile, copy),
                });
                const benchEffortLine = copy('ledgerBenchEfforts', {
                  value: effortProfile.benchmarkedEfforts.length > 0
                    ? effortProfile.benchmarkedEfforts.join(', ')
                    : copy('ledgerBenchNone'),
                });
                const benchEffortTitle = effortProfile.benchmarkedEfforts.length > 0
                  ? benchEffortLine
                  : `${copy('specBenchmarkedEfforts')}: ${copy('benchmarkedEffortsNone')}`;
                const reasoningTitle = `${formatProductEffortTitle(effortProfile, copy)} · ${benchEffortTitle}`;

                return <button
                  key={model.id}
                  type="button"
                  className="dtr-atlas-row"
                  aria-pressed={selected}
                  title={copy('rowSelectHint', { label: model.label })}
                  onClick={() => setSelectedId(model.id)}
                >
                  <span className="dtr-atlas-cell-model">
                    <span className="dtr-atlas-model-title">
                      <span>{model.label}</span>
                      <span className="dtr-atlas-family" data-family={model.family}>{model.family}</span>
                    </span>
                  </span>

                  <span className="dtr-atlas-row-mobile-specs">
                    <span className="dtr-atlas-cell">
                      <span className="dtr-atlas-stage" data-stage={model.stage}>{copy(stageCopyKey(model.stage))}</span>
                    </span>
                    <span
                      className={`dtr-atlas-cell${ctx ? '' : ' dtr-atlas-cell-muted'}`}
                      title={ctx ? copy('contextTokens', { exact: ctx.exact }) : copy('specUnverified')}
                    >
                      <span className="dtr-atlas-mobile-k">{copy('mobileContextPrefix')}</span>
                      {ctx ? ctx.compact : copy('specUnverified')}
                    </span>
                    <span
                      className={`dtr-atlas-cell${model.image === null ? ' dtr-atlas-cell-muted' : ''}`}
                      title={model.image === null ? copy('imageUnverifiedDetail') : undefined}
                    >
                      <span className="dtr-atlas-mobile-k">{copy('mobileInputPrefix')}</span>
                      {inputLabel}
                    </span>
                    <span className="dtr-atlas-cell dtr-atlas-cell-reasoning" title={reasoningTitle}>
                      <span className={effortProfile.productKind === 'verified' ? undefined : 'dtr-atlas-cell-muted'}>
                        {productEffortLine}
                      </span>
                      <span className="dtr-atlas-reasoning-sub">{benchEffortLine}</span>
                    </span>
                  </span>

                  <span className="dtr-atlas-cell-host">
                    <span className="dtr-atlas-dot" data-status={connection.status} aria-hidden="true" />
                    <span>{statusLabel}</span>
                  </span>
                </button>;
              })}
            </div>
          </div>
        </div>

        {activeModel && activeConnection ? <ModelDossier
          model={activeModel}
          connection={activeConnection}
          locale={locale}
          copy={copy}
        /> : <aside className="dtr-atlas-dossier">
          <p className="dtr-atlas-cell-muted">{copy('dossierSelectPrompt')}</p>
        </aside>}
      </div>
    </>}
  </section>;
}
