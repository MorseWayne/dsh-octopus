import { atlasForRoute } from "../core/capability-atlas.js";
import { MODEL_EVIDENCE } from "../core/model-evidence.js";
import { MAX_CANDIDATE_POOL_SIZE } from "../core/routing-policy.js";
import { grantStatus } from "./preview-evidence.js";
import { isModelSelected, pairKey, rowsForModel, selectedModelPairs, } from "./pool-selection.js";
export function createRouteEvidenceLookup(atlasLookup = atlasForRoute, legacyCards = MODEL_EVIDENCE) {
    const legacyByPair = new Map();
    for (const card of legacyCards) {
        if (card.retired)
            continue;
        const key = pairKey(card.provider, card.model);
        const prev = legacyByPair.get(key) ?? [];
        if (!prev.includes(card.effort))
            legacyByPair.set(key, [...prev, card.effort]);
    }
    return (provider, model) => {
        const atlas = atlasLookup(provider, model);
        const legacy = legacyByPair.get(pairKey(provider, model)) ?? [];
        if (!atlas && legacy.length === 0)
            return { recorded: false, efforts: [] };
        if (atlas?.stage === 'historical') {
            return { recorded: true, efforts: legacy };
        }
        const measuredEfforts = (atlas?.measurements ?? []).map(m => m.effort);
        const efforts = [...new Set([...(atlas?.efforts ?? []), ...measuredEfforts, ...legacy])];
        return {
            recorded: true,
            efforts,
            ...(atlas?.effortStatus === 'unverified' ? { acceptAnyLiveEffort: true } : {}),
        };
    };
}
export const defaultRouteEvidence = createRouteEvidenceLookup();
function lookupEvidence(source, provider, model) {
    if (source === undefined)
        return defaultRouteEvidence(provider, model);
    if (typeof source === 'function')
        return source(provider, model);
    const efforts = source.get(pairKey(provider, model));
    return {
        recorded: (efforts?.length ?? 0) > 0,
        efforts: efforts ?? [],
    };
}
export function findDuplicateProviderNames(catalog) {
    const seen = new Set();
    const duplicates = new Set();
    for (const provider of catalog.values()) {
        if (seen.has(provider.name))
            duplicates.add(provider.name);
        else
            seen.add(provider.name);
    }
    return duplicates;
}
function formatFailedProvider(provider, duplicates) {
    return duplicates.has(provider.name) ? `${provider.name} (${provider.id})` : provider.name;
}
export function describePoolCatalog(catalog, ready, busy, normalizedQuery, matchedGroupsCount) {
    if (busy) {
        return {
            state: 'loading',
            showSearch: false,
            showUnlisted: false,
            retryable: false,
            failedProviders: [],
            emptyResult: 'none',
            matchedFailedProviders: [],
        };
    }
    if (!ready) {
        return {
            state: 'failed',
            showSearch: false,
            showUnlisted: false,
            retryable: true,
            failedProviders: [],
            emptyResult: 'none',
            matchedFailedProviders: [],
        };
    }
    const duplicateNames = findDuplicateProviderNames(catalog);
    const failed = [...catalog.values()].filter(provider => provider.failed);
    const failedProviders = failed.map(provider => formatFailedProvider(provider, duplicateNames));
    const hasListedModels = [...catalog.values()].some(provider => provider.models.size > 0);
    if (!hasListedModels) {
        if (failed.length > 0) {
            return {
                state: 'allFailed',
                showSearch: false,
                showUnlisted: true,
                retryable: true,
                failedProviders,
                emptyResult: 'none',
                matchedFailedProviders: [],
            };
        }
        return {
            state: 'empty',
            showSearch: false,
            showUnlisted: true,
            retryable: false,
            failedProviders: [],
            emptyResult: 'noCatalog',
            matchedFailedProviders: [],
        };
    }
    const state = failed.length > 0 ? 'partial' : 'ready';
    if (matchedGroupsCount > 0) {
        return {
            state,
            showSearch: true,
            showUnlisted: true,
            retryable: failed.length > 0,
            failedProviders,
            emptyResult: 'none',
            matchedFailedProviders: [],
        };
    }
    const matchedFailed = normalizedQuery
        ? failed.filter(provider => provider.searchText.includes(normalizedQuery)
            || provider.name.toLowerCase().includes(normalizedQuery)
            || provider.id.toLowerCase().includes(normalizedQuery))
        : [];
    if (matchedFailed.length > 0) {
        return {
            state,
            showSearch: true,
            showUnlisted: true,
            retryable: true,
            failedProviders,
            emptyResult: 'failedProvider',
            matchedFailedProviders: matchedFailed.map(provider => formatFailedProvider(provider, duplicateNames)),
        };
    }
    return {
        state,
        showSearch: true,
        showUnlisted: true,
        retryable: failed.length > 0,
        failedProviders,
        emptyResult: 'noModels',
        matchedFailedProviders: [],
    };
}
export function partitionUnlistedSelections(pool, catalog) {
    const pairs = new Map();
    for (const row of pool) {
        const key = pairKey(row.provider, row.model);
        if (!pairs.has(key))
            pairs.set(key, row);
    }
    const unverified = [];
    const missing = [];
    for (const row of pairs.values()) {
        const provider = catalog.get(row.provider);
        if (provider?.models.has(row.model))
            continue;
        if (provider?.failed)
            unverified.push(row);
        else
            missing.push(row);
    }
    return { unverified, missing };
}
export function buildChipViewModels(pool, catalog, ready, busy, grants, evidence) {
    const pairs = selectedModelPairs(pool);
    const duplicateProviderNames = findDuplicateProviderNames(catalog);
    const prelim = pairs.map(({ provider, model }) => {
        const indexedProvider = catalog.get(provider);
        const catalogModel = indexedProvider?.models.get(model)?.model;
        const providerLabel = indexedProvider?.name ?? provider;
        const showProviderId = indexedProvider !== undefined && duplicateProviderNames.has(indexedProvider.name);
        const modelLabel = catalogModel?.name ?? model;
        return { provider, model, indexedProvider, catalogModel, providerLabel, showProviderId, modelLabel };
    });
    const displayCounts = new Map();
    for (const item of prelim) {
        const displayKey = JSON.stringify([item.providerLabel, item.showProviderId ? item.provider : '', item.modelLabel]);
        displayCounts.set(displayKey, (displayCounts.get(displayKey) ?? 0) + 1);
    }
    return prelim.map(({ provider, model, indexedProvider, catalogModel, providerLabel, showProviderId, modelLabel }) => {
        const key = pairKey(provider, model);
        const displayKey = JSON.stringify([providerLabel, showProviderId ? provider : '', modelLabel]);
        const hasDuplicateDisplay = (displayCounts.get(displayKey) ?? 0) > 1;
        const showModelId = modelLabel !== model && (Boolean(indexedProvider?.duplicateNames.has(modelLabel)) || hasDuplicateDisplay);
        let catalogStatus;
        if (busy || !ready) {
            catalogStatus = 'catalogUnverified';
        }
        else if (indexedProvider?.models.has(model)) {
            catalogStatus = 'listed';
        }
        else if (indexedProvider?.failed) {
            catalogStatus = 'providerUnverified';
        }
        else {
            catalogStatus = 'unavailable';
        }
        const rows = rowsForModel(pool, provider, model);
        const explicitIds = [...new Set(rows.flatMap(r => r.effort === undefined ? [] : [r.effort]))];
        const hasWildcard = rows.some(r => r.effort === undefined);
        const listedEfforts = catalogModel?.reasoning?.efforts.map(e => e.id) ?? [];
        const effortMode = explicitIds.length > 0 ? 'legacy' : 'all';
        const legacyEfforts = explicitIds.map(id => ({
            id,
            verified: catalogStatus === 'listed' ? listedEfforts.includes(id) : true,
        }));
        const routeEvidence = lookupEvidence(evidence, provider, model);
        const evidenceEfforts = routeEvidence.efforts;
        const recorded = routeEvidence.recorded;
        const hasEffortEvidenceMatch = !recorded || catalogStatus !== 'listed'
            ? true
            : (routeEvidence.acceptAnyLiveEffort && listedEfforts.some(e => hasWildcard || explicitIds.includes(e)))
                || evidenceEfforts.some(e => listedEfforts.includes(e) && (hasWildcard || explicitIds.includes(e)));
        const providerDisplay = showProviderId ? `${providerLabel} (${provider})` : providerLabel;
        const modelDisplay = showModelId ? `${modelLabel} (${model})` : modelLabel;
        return {
            key,
            provider,
            model,
            providerLabel,
            showProviderId,
            modelLabel,
            showModelId,
            routeLabel: `${providerDisplay} / ${modelDisplay}`,
            catalogStatus,
            grantStatus: grantStatus({ provider, model }, grants),
            recorded,
            evidenceEfforts,
            effortMode,
            legacyEfforts,
            hasEffortEvidenceMatch,
            canConvertToAll: explicitIds.length > 0,
        };
    });
}
export function buildPickerGroups(groups, pool, catalog, grants, evidence) {
    const duplicateProviderNames = findDuplicateProviderNames(catalog);
    return groups.map(({ provider, models }) => {
        const showProviderId = provider.name !== provider.id || duplicateProviderNames.has(provider.name);
        const providerDisplay = showProviderId ? `${provider.name} (${provider.id})` : provider.name;
        return {
            providerId: provider.id,
            providerLabel: provider.name,
            showProviderId,
            failed: provider.failed,
            options: models.map(model => {
                const key = pairKey(provider.id, model.id);
                const rows = rowsForModel(pool, provider.id, model.id);
                const legacyEfforts = [...new Set(rows.flatMap(r => r.effort === undefined ? [] : [r.effort]))];
                const showModelId = model.name !== model.id || provider.duplicateNames.has(model.name);
                const modelDisplay = showModelId ? `${model.name} (${model.id})` : model.name;
                return {
                    key,
                    provider: provider.id,
                    providerLabel: provider.name,
                    showProviderId,
                    model: model.id,
                    modelLabel: model.name,
                    showModelId,
                    routeLabel: `${providerDisplay} / ${modelDisplay}`,
                    selected: isModelSelected(pool, provider.id, model.id),
                    legacyEfforts,
                    recorded: lookupEvidence(evidence, provider.id, model.id).recorded,
                    grantStatus: grantStatus({ provider: provider.id, model: model.id }, grants),
                    disabled: provider.failed,
                };
            }),
        };
    });
}
export function flattenPickerOptions(groups) {
    return groups.flatMap(group => group.options);
}
export function moveActiveIndex(options, current, key, pageStep = 6) {
    const enabled = [];
    for (let i = 0; i < options.length; i++) {
        if (!options[i]?.disabled)
            enabled.push(i);
    }
    if (enabled.length === 0)
        return -1;
    const first = enabled[0];
    const last = enabled[enabled.length - 1];
    if (key === 'Home')
        return first;
    if (key === 'End')
        return last;
    const pos = enabled.indexOf(current);
    if (pos < 0) {
        return key === 'ArrowUp' || key === 'PageUp' ? last : first;
    }
    if (key === 'ArrowDown')
        return enabled[Math.min(pos + 1, enabled.length - 1)];
    if (key === 'ArrowUp')
        return enabled[Math.max(pos - 1, 0)];
    if (key === 'PageDown')
        return enabled[Math.min(pos + pageStep, enabled.length - 1)];
    return enabled[Math.max(pos - pageStep, 0)];
}
export function checkPoolEditLimit(current, next, edited, max = MAX_CANDIDATE_POOL_SIZE) {
    if (next === undefined || next.length <= max)
        return undefined;
    if (edited) {
        const prevRows = rowsForModel(current, edited.provider, edited.model);
        const nextRows = rowsForModel(next, edited.provider, edited.model);
        const expandedFromAll = prevRows.some(row => row.effort === undefined)
            && nextRows.every(row => row.effort !== undefined)
            && nextRows.length > prevRows.length;
        if (expandedFromAll) {
            return {
                kind: 'expandLimit',
                max,
                needed: next.length,
                remove: next.length - max,
                efforts: nextRows.length,
            };
        }
    }
    return { kind: 'limit', max };
}
export function resolveFocusAfterChipRemove(chips, removedKey) {
    const index = chips.findIndex(chip => chip.key === removedKey);
    if (chips.length <= 1 || index < 0)
        return { kind: 'trigger' };
    const nextChip = chips[index + 1] ?? chips[index - 1];
    return nextChip ? { kind: 'chip', key: nextChip.key } : { kind: 'trigger' };
}
export function resolveFocusAfterConvertToAll(key) {
    return { kind: 'chip', key };
}
export function computePickerPlacement(anchor, viewport) {
    const gap = 4;
    const margin = 8;
    const below = viewport.offsetTop + viewport.height - anchor.bottom - gap - margin;
    const above = anchor.top - viewport.offsetTop - gap - margin;
    const up = below < Math.min(360, viewport.height * 0.55) && below < above;
    const maxWidth = Math.max(0, Math.floor(viewport.width - 2 * margin));
    const width = Math.min(maxWidth, Math.max(Math.ceil(anchor.width), 280));
    const preferredLeft = viewport.rtl ? anchor.right - width : anchor.left;
    const minLeft = viewport.offsetLeft + margin;
    const maxLeft = viewport.offsetLeft + Math.max(margin, viewport.width - margin - width);
    const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));
    if (up) {
        const minBottomEdge = viewport.layoutHeight - (viewport.offsetTop + viewport.height - margin);
        const edge = Math.max(minBottomEdge, viewport.layoutHeight - anchor.top + gap);
        const menuBottomY = viewport.layoutHeight - edge;
        const availableHeight = Math.min(448, Math.max(0, Math.floor(menuBottomY - (viewport.offsetTop + margin))));
        return { up: true, availableHeight, width, left, edge };
    }
    const edge = Math.max(viewport.offsetTop + margin, anchor.bottom + gap);
    const availableHeight = Math.min(448, Math.max(0, Math.floor(viewport.offsetTop + viewport.height - edge - margin)));
    return { up: false, availableHeight, width, left, edge };
}
//# sourceMappingURL=pool-panel-feedback.js.map