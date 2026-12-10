import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { ATLAS_MODELS } from "../core/capability-atlas.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { formatAtlasCopy } from "./capability-atlas-copy.js";
import { atlasStyles } from "./capability-atlas-styles.js";
import { availableAtlasFamilies, availableAtlasSubscriptions, availableAtlasSuites, availableAtlasTasks, buildSuiteComparison, countSubscriptionsForContext, countTasksForContext, DEFAULT_ATLAS_FILTERS, failedMappedProviders, filterAtlasModels, formatContextWindow, formatScore, formatTaskLabel, groupModelMeasurements, isFilterActive, resolveEffortProfile, resolveModelConnection, safeExternalUrl, selectActiveModel, summarizeConnectionCounts, } from "./capability-atlas-view.js";
const ALL_FAMILIES = availableAtlasFamilies(ATLAS_MODELS);
const ALL_SUBSCRIPTIONS = availableAtlasSubscriptions(ATLAS_MODELS);
const ALL_TASKS = availableAtlasTasks(ATLAS_MODELS);
const ALL_SUITES = availableAtlasSuites(ATLAS_MODELS);
function stageCopyKey(stage) {
    switch (stage) {
        case 'stable': return 'stageStable';
        case 'preview': return 'stagePreview';
        case 'documented': return 'stageDocumented';
        case 'historical': return 'stageHistorical';
    }
}
function statusCopyKey(status) {
    switch (status) {
        case 'connected': return 'statusConnected';
        case 'notConnected': return 'statusNotConnected';
        case 'unverified': return 'statusUnverified';
    }
}
function subscriptionCopyKey(plan) {
    switch (plan) {
        case 'openai-codex': return 'subOpenaiCodex';
        case 'google-antigravity': return 'subGoogleAntigravity';
        case 'claude-subscription': return 'subClaudeSubscription';
        case 'github-copilot': return 'subGithubCopilot';
        case 'cn-coding-plan': return 'subCnCodingPlan';
    }
}
function routeDetailText(route, copy) {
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
function formatProviderLabel(route) {
    return route.providerName && route.providerName !== route.provider
        ? `${route.providerName} (${route.provider})`
        : route.provider;
}
function formatProductEffortShort(profile, copy) {
    if (profile.productKind === 'unverified')
        return copy('specUnverified');
    if (profile.productKind === 'noneNamed')
        return copy('effortsNoNamedShort');
    if (profile.productEfforts.length <= 2)
        return profile.productEfforts.join(', ');
    return copy('effortsCount', { count: profile.productEfforts.length });
}
function formatProductEffortTitle(profile, copy) {
    if (profile.productKind === 'verified') {
        return copy('ledgerProductEfforts', { value: profile.productEfforts.join(', ') });
    }
    const detail = profile.productKind === 'unverified'
        ? copy('effortsUnverifiedDetail')
        : copy('effortsNoNamedDetail');
    return `${copy('specProductEfforts')}: ${detail}`;
}
function ModelDossier({ model, connection, locale, copy, }) {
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
    return _jsxs("aside", { className: "dtr-atlas-dossier", "aria-label": copy('dossierTitle'), children: [_jsxs("div", { className: "dtr-atlas-dossier-head", children: [_jsxs("div", { className: "dtr-atlas-dossier-title", children: [_jsx("h4", { children: model.label }), _jsx("span", { className: "dtr-atlas-family", "data-family": model.family, children: model.family }), _jsx("span", { className: "dtr-atlas-stage", "data-stage": model.stage, children: copy(stageCopyKey(model.stage)) })] }), _jsx("span", { className: "dtr-atlas-model-id", children: model.id })] }), _jsxs("div", { className: "dtr-atlas-status-box", "data-status": connection.status, children: [_jsxs("div", { className: "dtr-atlas-status-line", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": connection.status, "aria-hidden": "true" }), _jsx("span", { children: copy(statusCopyKey(connection.status)) })] }), _jsx("p", { className: "dtr-atlas-status-hint", children: statusHint })] }), noteText && _jsxs("section", { className: "dtr-atlas-block", "aria-labelledby": notesHeadingId, children: [_jsx("h5", { id: notesHeadingId, children: copy('specNotes') }), _jsx("p", { className: "dtr-atlas-notes", children: noteText })] }), _jsxs("section", { className: "dtr-atlas-block", "aria-labelledby": specHeadingId, children: [_jsx("h5", { id: specHeadingId, children: copy('specSection') }), _jsxs("dl", { className: "dtr-atlas-spec-grid", children: [_jsxs("div", { className: "dtr-atlas-spec-item", children: [_jsx("dt", { children: copy('specContext') }), _jsx("dd", { children: ctx
                                            ? copy('contextCompactWithExact', { compact: ctx.compact, exact: ctx.exact })
                                            : _jsx("span", { className: "dtr-atlas-cell-muted", children: copy('specUnverified') }) })] }), _jsxs("div", { className: "dtr-atlas-spec-item", children: [_jsx("dt", { children: copy('specInput') }), _jsx("dd", { children: model.image === true
                                            ? copy('imageSupportedDetail')
                                            : model.image === false
                                                ? copy('imageTextOnlyDetail')
                                                : _jsx("span", { className: "dtr-atlas-cell-muted", children: copy('imageUnverifiedDetail') }) })] }), subscriptions.length > 0 && _jsxs("div", { className: "dtr-atlas-spec-item dtr-atlas-spec-wide", children: [_jsx("dt", { children: copy('specSubscriptions') }), _jsx("dd", { children: _jsx("div", { className: "dtr-atlas-tags", children: subscriptions.map(plan => (_jsx("span", { className: "dtr-atlas-tag", children: copy(subscriptionCopyKey(plan)) }, plan))) }) })] }), _jsxs("div", { className: "dtr-atlas-spec-item dtr-atlas-spec-wide", children: [_jsx("dt", { children: copy('specProductEfforts') }), _jsx("dd", { children: _jsxs("div", { className: "dtr-atlas-effort-wrap", children: [effortProfile.productKind === 'verified'
                                                    ? _jsx("span", { className: "dtr-atlas-tags", children: effortProfile.productEfforts.map(effort => (_jsx("span", { className: "dtr-atlas-effort-pill dtr-atlas-effort-product", children: effort }, effort))) })
                                                    : _jsx("span", { className: "dtr-atlas-cell-muted", children: effortProfile.productKind === 'unverified'
                                                            ? copy('effortsUnverifiedDetail')
                                                            : copy('effortsNoNamedDetail') }), effortSourceLink && _jsx("span", { className: "dtr-atlas-spec-sub", children: _jsx("a", { href: effortSourceLink.href, target: "_blank", rel: "noopener noreferrer", children: copy('effortSourceLink', { host: effortSourceLink.host }) }) })] }) })] }), _jsxs("div", { className: "dtr-atlas-spec-item dtr-atlas-spec-wide", children: [_jsx("dt", { children: copy('specBenchmarkedEfforts') }), _jsx("dd", { children: effortProfile.benchmarkedEfforts.length > 0
                                            ? _jsxs("div", { className: "dtr-atlas-effort-wrap", children: [_jsx("span", { className: "dtr-atlas-tags", children: effortProfile.benchmarkedEfforts.map(effort => (_jsx("span", { className: "dtr-atlas-effort-pill dtr-atlas-effort-bench", children: effort }, effort))) }), _jsx("span", { className: "dtr-atlas-spec-sub", children: copy('benchmarkedEffortsHint') })] })
                                            : _jsx("span", { className: "dtr-atlas-cell-muted", children: copy('benchmarkedEffortsNone') }) })] }), _jsxs("div", { className: "dtr-atlas-spec-item", children: [_jsx("dt", { children: copy('specStage') }), _jsx("dd", { children: copy(stageCopyKey(model.stage)) })] }), _jsxs("div", { className: "dtr-atlas-spec-item", children: [_jsx("dt", { children: copy('specUpdated') }), _jsx("dd", { children: model.updated || _jsx("span", { className: "dtr-atlas-cell-muted", children: copy('specUnverified') }) })] }), _jsxs("div", { className: "dtr-atlas-spec-item dtr-atlas-spec-wide", children: [_jsx("dt", { children: copy('specSource') }), _jsx("dd", { children: sourceLink
                                            ? _jsx("a", { href: sourceLink.href, target: "_blank", rel: "noopener noreferrer", children: copy('openSource', { host: sourceLink.host }) })
                                            : (model.source.trim() || _jsx("span", { className: "dtr-atlas-cell-muted", children: copy('specUnverified') })) })] })] })] }), _jsxs("section", { className: "dtr-atlas-block", "aria-labelledby": tasksHeadingId, children: [_jsx("h5", { id: tasksHeadingId, children: copy('specTasks') }), model.tasks.length > 0
                        ? _jsx("div", { className: "dtr-atlas-tags", children: model.tasks.map(task => _jsx("span", { className: "dtr-atlas-tag", children: formatTaskLabel(task, locale) }, task)) })
                        : _jsx("p", { className: "dtr-atlas-cell-muted", children: copy('noTasksForModel') })] }), _jsxs("section", { className: "dtr-atlas-block", "aria-labelledby": measurementsHeadingId, children: [_jsx("h5", { id: measurementsHeadingId, children: copy('specMeasurements') }), suiteGroups.length > 0
                        ? _jsx("div", { className: "dtr-atlas-suite-list", children: suiteGroups.map(group => _jsxs("div", { className: "dtr-atlas-suite-card", children: [_jsx("div", { className: "dtr-atlas-suite-card-head", children: _jsx("span", { children: group.suite }) }), _jsx("ul", { className: "dtr-atlas-suite-entries", children: group.entries.map((entry, idx) => {
                                            const entryLink = entry.source ? safeExternalUrl(entry.source) : null;
                                            return _jsxs("li", { children: [_jsx("span", { className: "dtr-atlas-effort-pill", children: entry.effort }), _jsxs("span", { children: [_jsx("strong", { children: formatScore(entry.score) }), entryLink && _jsxs(_Fragment, { children: [' ', _jsx("a", { href: entryLink.href, target: "_blank", rel: "noopener noreferrer", children: copy('measurementSource') })] })] })] }, `${entry.effort}-${idx}`);
                                        }) })] }, group.suite)) })
                        : _jsx("p", { className: "dtr-atlas-cell-muted", children: copy('noMeasurementsForModel') })] }), _jsxs("section", { className: "dtr-atlas-block", "aria-labelledby": routesHeadingId, children: [_jsx("h5", { id: routesHeadingId, children: copy('specRoutes') }), connection.routes.length > 0
                        ? _jsx("ul", { className: "dtr-atlas-route-list", children: connection.routes.map(route => _jsxs("li", { className: "dtr-atlas-route-item", children: [_jsxs("div", { className: "dtr-atlas-route-top", children: [_jsxs("span", { className: "dtr-atlas-route-pair", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": route.status, "aria-hidden": "true" }), _jsxs("span", { children: [route.provider, " / ", route.model] })] }), _jsx("span", { className: "dtr-atlas-cell-muted", children: copy(statusCopyKey(route.status)) })] }), _jsx("span", { className: "dtr-atlas-route-detail", children: routeDetailText(route, copy) })] }, `${route.provider}\0${route.model}`)) })
                        : _jsx("p", { className: "dtr-atlas-cell-muted", children: copy('statusNoMappedRoutes') })] })] });
}
/**
 * Static bundled capability atlas.
 * Pure read-only visualization: browsing never alters candidate lists, routing
 * rules, or authorizations, and never issues model or network requests.
 */
export function CapabilityAtlas({ t, catalog, ready }) {
    const headingId = React.useId();
    const locale = t('language') === 'zh' ? 'zh' : 'en';
    const copy = React.useCallback((key, params) => formatAtlasCopy(locale, key, params), [locale]);
    const [filters, setFilters] = React.useState(DEFAULT_ATLAS_FILTERS);
    const [search, setSearch] = React.useState('');
    const [selectedSuite, setSelectedSuite] = React.useState(() => ALL_SUITES[0] ?? '');
    const [selectedId, setSelectedId] = React.useState(() => ATLAS_MODELS[0]?.id);
    const [compareOpen, setCompareOpen] = React.useState(true);
    const connections = React.useMemo(() => {
        const map = new Map();
        for (const model of ATLAS_MODELS) {
            map.set(model.id, resolveModelConnection(model, catalog, ready));
        }
        return map;
    }, [catalog, ready]);
    const query = search.trim().toLowerCase();
    const searchedBase = React.useMemo(() => query
        ? ATLAS_MODELS.filter(m => m.label.toLowerCase().includes(query)
            || m.id.toLowerCase().includes(query)
            || m.family.toLowerCase().includes(query)
            || (m.aliases?.some(alias => alias.toLowerCase().includes(query)) ?? false))
        : ATLAS_MODELS, [query]);
    const familyBase = React.useMemo(() => filterAtlasModels(searchedBase, {
        family: 'all',
        subscription: filters.subscription ?? 'all',
        task: filters.task,
        imageOnly: filters.imageOnly,
    }), [searchedBase, filters.subscription, filters.task, filters.imageOnly]);
    const familyCounts = React.useMemo(() => {
        const counts = new Map();
        for (const family of ALL_FAMILIES)
            counts.set(family, 0);
        for (const model of familyBase) {
            counts.set(model.family, (counts.get(model.family) ?? 0) + 1);
        }
        return counts;
    }, [familyBase]);
    const subscriptionCounts = React.useMemo(() => countSubscriptionsForContext(searchedBase, filters, ALL_SUBSCRIPTIONS), [searchedBase, filters]);
    const taskCounts = React.useMemo(() => countTasksForContext(searchedBase, filters, ALL_TASKS), [searchedBase, filters]);
    const filtered = React.useMemo(() => filterAtlasModels(searchedBase, filters), [searchedBase, filters]);
    const statusCounts = React.useMemo(() => summarizeConnectionCounts(filtered, catalog, ready), [filtered, catalog, ready]);
    const failedProviders = React.useMemo(() => failedMappedProviders(ATLAS_MODELS, catalog, ready), [catalog, ready]);
    const activeModel = selectActiveModel(filtered, selectedId);
    const activeSuite = selectedSuite && ALL_SUITES.includes(selectedSuite)
        ? selectedSuite
        : (ALL_SUITES[0] ?? '');
    const suiteComparison = React.useMemo(() => (activeSuite ? buildSuiteComparison(filtered, activeSuite) : undefined), [filtered, activeSuite]);
    const activeConnection = activeModel
        ? (connections.get(activeModel.id) ?? resolveModelConnection(activeModel, catalog, ready))
        : undefined;
    const hasActiveFilter = isFilterActive(filters) || query.length > 0;
    const setFamily = (family) => {
        setFilters(prev => (prev.family === family ? prev : { ...prev, family }));
    };
    const setSubscription = (subscription) => {
        setFilters(prev => ((prev.subscription ?? 'all') === subscription ? prev : { ...prev, subscription }));
    };
    const setTask = (task) => {
        setFilters(prev => ({ ...prev, task }));
    };
    const toggleImageOnly = (checked) => {
        setFilters(prev => (prev.imageOnly === checked ? prev : { ...prev, imageOnly: checked }));
    };
    const resetFilters = () => {
        setFilters(DEFAULT_ATLAS_FILTERS);
        setSearch('');
    };
    return _jsxs("section", { className: "dtr-section dtr-atlas", "aria-labelledby": headingId, children: [atlasStyles, _jsxs("header", { className: "dtr-atlas-toolbar", children: [_jsxs("div", { className: "dtr-atlas-toolbar-top", children: [_jsxs("div", { className: "dtr-atlas-title-group", children: [_jsx("h3", { id: headingId, children: copy('title') }), _jsx("span", { className: "dtr-atlas-readonly-tag", children: copy('staticBadge') })] }), _jsxs("div", { className: "dtr-atlas-summary-strip", "aria-live": "polite", children: [_jsx("span", { children: copy('showingCount', { shown: filtered.length, total: ATLAS_MODELS.length }) }), _jsxs("span", { className: "dtr-atlas-summary-item", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": "connected", "aria-hidden": "true" }), copy('summaryConnected', { count: statusCounts.connected })] }), statusCounts.unverified > 0 && _jsxs("span", { className: "dtr-atlas-summary-item", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": "unverified", "aria-hidden": "true" }), copy('summaryUnverified', { count: statusCounts.unverified })] }), _jsxs("span", { className: "dtr-atlas-summary-item", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": "notConnected", "aria-hidden": "true" }), copy('summaryNotConnected', { count: statusCounts.notConnected })] })] })] }), _jsx("p", { className: "dtr-atlas-notice", children: copy('staticNotice') }), !ready && _jsx("p", { className: "dtr-atlas-banner", role: "status", children: copy('catalogUnverifiedBanner') }), ready && failedProviders.length > 0 && _jsx("p", { className: "dtr-atlas-banner", role: "status", children: copy('catalogPartialBanner', { providers: failedProviders.join(', ') }) }), _jsxs("div", { className: "dtr-atlas-filters", role: "region", "aria-label": copy('filtersLabel'), children: [_jsxs("div", { className: "dtr-atlas-filter-group dtr-atlas-family-seg", role: "group", "aria-label": copy('familyLabel'), children: [_jsx("button", { type: "button", className: "dtr-atlas-chip", "aria-pressed": filters.family === 'all', onClick: () => setFamily('all'), children: copy('familyAll', { count: familyBase.length }) }), ALL_FAMILIES.map(family => {
                                        const count = familyCounts.get(family) ?? 0;
                                        return _jsx("button", { type: "button", className: "dtr-atlas-chip", "aria-pressed": filters.family === family, "data-empty": count === 0 || undefined, onClick: () => setFamily(family), children: copy('familyItem', { family, count }) }, family);
                                    })] }), _jsxs("div", { className: "dtr-atlas-filter-controls", children: [ALL_SUBSCRIPTIONS.length > 0 && (_jsx(OctopusSelect, { "aria-label": copy('subscriptionLabel'), className: "dtr-atlas-select", variant: "inline", size: "sm", minMenuWidth: 185, value: filters.subscription ?? 'all', onChange: next => setSubscription(next), options: [
                                            { value: 'all', label: copy('subscriptionAll') },
                                            ...ALL_SUBSCRIPTIONS.map(plan => ({
                                                value: plan,
                                                label: `${copy(subscriptionCopyKey(plan))} (${subscriptionCounts.get(plan) ?? 0})`,
                                            })),
                                        ] })), ALL_TASKS.length > 0 && (_jsx(OctopusSelect, { "aria-label": copy('taskLabel'), className: "dtr-atlas-select", variant: "inline", size: "sm", minMenuWidth: 195, value: filters.task, onChange: setTask, options: [
                                            { value: 'all', label: copy('taskAll') },
                                            ...ALL_TASKS.map(taskId => ({
                                                value: taskId,
                                                label: `${formatTaskLabel(taskId, locale)} (${taskCounts.get(taskId) ?? 0})`,
                                            })),
                                        ] })), _jsx("input", { type: "search", className: "dtr-atlas-search", "aria-label": copy('searchPlaceholder'), placeholder: copy('searchPlaceholder'), value: search, onChange: event => setSearch(event.currentTarget.value) }), _jsxs("label", { className: "dtr-atlas-image-toggle", "data-active": filters.imageOnly || undefined, children: [_jsx("input", { type: "checkbox", checked: filters.imageOnly, onChange: event => toggleImageOnly(event.currentTarget.checked) }), _jsx("span", { children: copy('imageOnlyToggle') })] }), hasActiveFilter && _jsx("button", { type: "button", className: "dtr-atlas-reset", onClick: resetFilters, children: copy('resetFilters') })] })] })] }), filtered.length === 0 ? _jsxs("div", { className: "dtr-atlas-empty", role: "status", children: [_jsx("strong", { children: copy('emptyFilteredTitle') }), _jsx("p", { children: copy('emptyFilteredHint') }), hasActiveFilter && _jsx("button", { type: "button", className: "dtr-atlas-reset", onClick: resetFilters, children: copy('resetFilters') })] }) : _jsxs(_Fragment, { children: [_jsxs("section", { className: "dtr-atlas-compare", "aria-label": copy('comparisonTitle'), children: [_jsxs("div", { className: "dtr-atlas-compare-head", children: [_jsxs("div", { className: "dtr-atlas-compare-title-row", children: [_jsx("h4", { children: copy('comparisonTitle') }), suiteComparison && suiteComparison.measured.length > 0 && _jsx("span", { className: "dtr-atlas-scale", children: copy('suiteScale', { max: formatScore(suiteComparison.scaleMax) }) })] }), _jsxs("div", { className: "dtr-atlas-compare-actions", children: [ALL_SUITES.length > 0 && _jsx("div", { className: "dtr-atlas-suite-tabs", role: "group", "aria-label": copy('suiteSelectorLabel'), children: ALL_SUITES.map(suite => _jsx("button", { type: "button", className: "dtr-atlas-chip", "aria-pressed": activeSuite === suite, onClick: () => { setSelectedSuite(suite); setCompareOpen(true); }, children: suite }, suite)) }), _jsx("button", { type: "button", className: "dtr-atlas-reset", "aria-expanded": compareOpen, onClick: () => setCompareOpen(v => !v), children: copy(compareOpen ? 'compareToggleHide' : 'compareToggleShow') })] })] }), compareOpen && _jsxs(_Fragment, { children: [_jsx("p", { className: "dtr-atlas-rule", children: copy('suiteRule') }), !suiteComparison ? _jsx("p", { className: "dtr-atlas-cell-muted", children: copy('noSuitesAvailable') }) : _jsxs(_Fragment, { children: [suiteComparison.measured.length > 0 ? _jsx("ul", { className: "dtr-atlas-bars", children: suiteComparison.measured.map(row => {
                                                    const connection = connections.get(row.model.id) ?? resolveModelConnection(row.model, catalog, ready);
                                                    const selected = activeModel?.id === row.model.id;
                                                    const statusLabel = copy(statusCopyKey(connection.status));
                                                    return _jsx("li", { children: _jsxs("button", { type: "button", className: "dtr-atlas-bar-btn", "aria-pressed": selected, onClick: () => setSelectedId(row.model.id), children: [_jsxs("span", { className: "dtr-atlas-bar-meta", children: [_jsx("span", { className: "dtr-atlas-bar-name", children: row.model.label }), _jsx("span", { className: "dtr-atlas-family", "data-family": row.model.family, children: row.model.family }), _jsx("span", { className: "dtr-atlas-effort-pill", title: copy('effortTag', { effort: row.effort }), children: row.effort })] }), _jsx("span", { className: "dtr-atlas-track", "aria-hidden": "true", children: _jsx("span", { className: "dtr-atlas-fill", "data-family": row.model.family, style: { inlineSize: `${row.barPct}%` } }) }), _jsx("span", { className: "dtr-atlas-score", children: formatScore(row.score) }), _jsx("span", { className: "dtr-atlas-bar-status", title: statusLabel, children: _jsx("span", { className: "dtr-atlas-dot", "data-status": connection.status, role: "img", "aria-label": statusLabel }) })] }) }, `${row.model.id}\0${row.effort}`);
                                                }) }) : _jsx("p", { className: "dtr-atlas-cell-muted", role: "status", children: copy('suiteEmptyForFilter', { suite: suiteComparison.suite }) }), suiteComparison.unmeasured.length > 0 && _jsxs("details", { className: "dtr-atlas-unmeasured", children: [_jsx("summary", { className: "dtr-atlas-unmeasured-title", children: copy('unmeasuredHeading', { suite: suiteComparison.suite, count: suiteComparison.unmeasured.length }) }), _jsx("div", { className: "dtr-atlas-unmeasured-list", children: suiteComparison.unmeasured.map(model => {
                                                            const connection = connections.get(model.id) ?? resolveModelConnection(model, catalog, ready);
                                                            const selected = activeModel?.id === model.id;
                                                            return _jsxs("button", { type: "button", className: "dtr-atlas-unmeasured-chip", "aria-pressed": selected, title: copy('unmeasuredDash'), onClick: () => setSelectedId(model.id), children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": connection.status, "aria-hidden": "true" }), _jsx("span", { children: model.label })] }, model.id);
                                                        }) })] })] })] })] }), _jsxs("div", { className: "dtr-atlas-workbench", children: [_jsxs("div", { className: "dtr-atlas-ledger", role: "region", "aria-label": copy('ledgerTitle'), children: [_jsxs("div", { className: "dtr-atlas-ledger-bar", children: [_jsx("h4", { children: copy('ledgerTitle') }), _jsx("span", { className: "dtr-atlas-chip-count", children: copy('ledgerCount', { count: filtered.length }) })] }), _jsxs("div", { className: "dtr-atlas-ledger-body", children: [_jsxs("div", { className: "dtr-atlas-ledger-head", "aria-hidden": "true", children: [_jsx("span", { children: copy('colModel') }), _jsx("span", { children: copy('colStage') }), _jsx("span", { children: copy('colContext') }), _jsx("span", { children: copy('colInput') }), _jsx("span", { children: copy('colReasoning') }), _jsx("span", { children: copy('colHost') })] }), _jsx("div", { className: "dtr-atlas-ledger-rows", children: filtered.map(model => {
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
                                                    return _jsxs("button", { type: "button", className: "dtr-atlas-row", "aria-pressed": selected, title: copy('rowSelectHint', { label: model.label }), onClick: () => setSelectedId(model.id), children: [_jsx("span", { className: "dtr-atlas-cell-model", children: _jsxs("span", { className: "dtr-atlas-model-title", children: [_jsx("span", { children: model.label }), _jsx("span", { className: "dtr-atlas-family", "data-family": model.family, children: model.family })] }) }), _jsxs("span", { className: "dtr-atlas-row-mobile-specs", children: [_jsx("span", { className: "dtr-atlas-cell", children: _jsx("span", { className: "dtr-atlas-stage", "data-stage": model.stage, children: copy(stageCopyKey(model.stage)) }) }), _jsxs("span", { className: `dtr-atlas-cell${ctx ? '' : ' dtr-atlas-cell-muted'}`, title: ctx ? copy('contextTokens', { exact: ctx.exact }) : copy('specUnverified'), children: [_jsx("span", { className: "dtr-atlas-mobile-k", children: copy('mobileContextPrefix') }), ctx ? ctx.compact : copy('specUnverified')] }), _jsxs("span", { className: `dtr-atlas-cell${model.image === null ? ' dtr-atlas-cell-muted' : ''}`, title: model.image === null ? copy('imageUnverifiedDetail') : undefined, children: [_jsx("span", { className: "dtr-atlas-mobile-k", children: copy('mobileInputPrefix') }), inputLabel] }), _jsxs("span", { className: "dtr-atlas-cell dtr-atlas-cell-reasoning", title: reasoningTitle, children: [_jsx("span", { className: effortProfile.productKind === 'verified' ? undefined : 'dtr-atlas-cell-muted', children: productEffortLine }), _jsx("span", { className: "dtr-atlas-reasoning-sub", children: benchEffortLine })] })] }), _jsxs("span", { className: "dtr-atlas-cell-host", children: [_jsx("span", { className: "dtr-atlas-dot", "data-status": connection.status, "aria-hidden": "true" }), _jsx("span", { children: statusLabel })] })] }, model.id);
                                                }) })] })] }), activeModel && activeConnection ? _jsx(ModelDossier, { model: activeModel, connection: activeConnection, locale: locale, copy: copy }) : _jsx("aside", { className: "dtr-atlas-dossier", children: _jsx("p", { className: "dtr-atlas-cell-muted", children: copy('dossierSelectPrompt') }) })] })] })] });
}
//# sourceMappingURL=CapabilityAtlas.js.map