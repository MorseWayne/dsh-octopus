import { atlasForRoute, type AtlasModel } from '../core/capability-atlas.ts';
import { MODEL_EVIDENCE, type ModelEvidence } from '../core/model-evidence.ts';
import { MAX_CANDIDATE_POOL_SIZE } from '../core/routing-policy.ts';
import type { CatalogModel } from '../core/recommendations.ts';
import type { CatalogIndex, IndexedProvider } from './catalog-index.ts';
import { grantStatus, type GrantSnapshot } from './preview-evidence.ts';
import {
  isModelSelected, pairKey, rowsForModel, selectedModelPairs,
  type Pool, type PoolRow,
} from './pool-selection.ts';

export interface RouteEvidenceInfo {
  readonly recorded: boolean;
  readonly efforts: readonly string[];
  readonly acceptAnyLiveEffort?: boolean | undefined;
}

export type RecordedRouteLookup = (provider: string, model: string) => RouteEvidenceInfo;
export type RouteEvidenceSource = ReadonlyMap<string, readonly string[]> | RecordedRouteLookup;

export function createRouteEvidenceLookup(
  atlasLookup: (provider: string, model: string) => (Pick<AtlasModel, 'efforts'> & Partial<Pick<AtlasModel, 'stage' | 'effortStatus' | 'measurements'>>) | undefined = atlasForRoute,
  legacyCards: readonly ModelEvidence[] = MODEL_EVIDENCE,
): RecordedRouteLookup {
  const legacyByPair = new Map<string, readonly string[]>();
  for (const card of legacyCards) {
    if (card.retired) continue;
    const key = pairKey(card.provider, card.model);
    const prev = legacyByPair.get(key) ?? [];
    if (!prev.includes(card.effort)) legacyByPair.set(key, [...prev, card.effort]);
  }
  return (provider, model) => {
    const atlas = atlasLookup(provider, model);
    const legacy = legacyByPair.get(pairKey(provider, model)) ?? [];
    if (!atlas && legacy.length === 0) return { recorded: false, efforts: [] };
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

export const defaultRouteEvidence: RecordedRouteLookup = createRouteEvidenceLookup();

function lookupEvidence(
  source: RouteEvidenceSource | undefined,
  provider: string,
  model: string,
): RouteEvidenceInfo {
  if (source === undefined) return defaultRouteEvidence(provider, model);
  if (typeof source === 'function') return source(provider, model);
  const efforts = source.get(pairKey(provider, model));
  return {
    recorded: (efforts?.length ?? 0) > 0,
    efforts: efforts ?? [],
  };
}

export type PoolCatalogState = 'loading' | 'failed' | 'allFailed' | 'empty' | 'partial' | 'ready';
export type PoolEmptyResult = 'none' | 'noCatalog' | 'noModels' | 'failedProvider';

export interface PoolCatalogFeedback {
  readonly state: PoolCatalogState;
  readonly showSearch: boolean;
  readonly showUnlisted: boolean;
  readonly retryable: boolean;
  readonly failedProviders: readonly string[];
  readonly emptyResult: PoolEmptyResult;
  readonly matchedFailedProviders: readonly string[];
}

export function findDuplicateProviderNames(catalog: CatalogIndex): ReadonlySet<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const provider of catalog.values()) {
    if (seen.has(provider.name)) duplicates.add(provider.name);
    else seen.add(provider.name);
  }
  return duplicates;
}

function formatFailedProvider(provider: IndexedProvider, duplicates: ReadonlySet<string>): string {
  return duplicates.has(provider.name) ? `${provider.name} (${provider.id})` : provider.name;
}

export function describePoolCatalog(
  catalog: CatalogIndex,
  ready: boolean,
  busy: boolean,
  normalizedQuery: string,
  matchedGroupsCount: number,
): PoolCatalogFeedback {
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
  const state: PoolCatalogState = failed.length > 0 ? 'partial' : 'ready';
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
    ? failed.filter(provider =>
      provider.searchText.includes(normalizedQuery)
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

export interface UnlistedSelections {
  readonly unverified: readonly PoolRow[];
  readonly missing: readonly PoolRow[];
}

export function partitionUnlistedSelections(pool: Pool, catalog: CatalogIndex): UnlistedSelections {
  const pairs = new Map<string, PoolRow>();
  for (const row of pool) {
    const key = pairKey(row.provider, row.model);
    if (!pairs.has(key)) pairs.set(key, row);
  }
  const unverified: PoolRow[] = [];
  const missing: PoolRow[] = [];
  for (const row of pairs.values()) {
    const provider = catalog.get(row.provider);
    if (provider?.models.has(row.model)) continue;
    if (provider?.failed) unverified.push(row);
    else missing.push(row);
  }
  return { unverified, missing };
}

export type ChipCatalogStatus = 'listed' | 'catalogUnverified' | 'providerUnverified' | 'unavailable';
export type ChipGrantStatus = ReturnType<typeof grantStatus>;
export type ChipEffortMode = 'all' | 'legacy';

export interface LegacyEffortInfo {
  readonly id: string;
  readonly verified: boolean;
}

export interface SelectedModelChip {
  readonly key: string;
  readonly provider: string;
  readonly model: string;
  readonly providerLabel: string;
  readonly showProviderId: boolean;
  readonly modelLabel: string;
  readonly showModelId: boolean;
  readonly routeLabel: string;
  readonly catalogStatus: ChipCatalogStatus;
  readonly grantStatus: ChipGrantStatus;
  readonly recorded: boolean;
  readonly evidenceEfforts: readonly string[];
  readonly effortMode: ChipEffortMode;
  readonly legacyEfforts: readonly LegacyEffortInfo[];
  readonly hasEffortEvidenceMatch: boolean;
  readonly canConvertToAll: boolean;
}

export function buildChipViewModels(
  pool: Pool,
  catalog: CatalogIndex,
  ready: boolean,
  busy: boolean,
  grants: GrantSnapshot,
  evidence?: RouteEvidenceSource,
): readonly SelectedModelChip[] {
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

  const displayCounts = new Map<string, number>();
  for (const item of prelim) {
    const displayKey = JSON.stringify([item.providerLabel, item.showProviderId ? item.provider : '', item.modelLabel]);
    displayCounts.set(displayKey, (displayCounts.get(displayKey) ?? 0) + 1);
  }

  return prelim.map(({ provider, model, indexedProvider, catalogModel, providerLabel, showProviderId, modelLabel }) => {
    const key = pairKey(provider, model);
    const displayKey = JSON.stringify([providerLabel, showProviderId ? provider : '', modelLabel]);
    const hasDuplicateDisplay = (displayCounts.get(displayKey) ?? 0) > 1;
    const showModelId = modelLabel !== model && (Boolean(indexedProvider?.duplicateNames.has(modelLabel)) || hasDuplicateDisplay);

    let catalogStatus: ChipCatalogStatus;
    if (busy || !ready) {
      catalogStatus = 'catalogUnverified';
    } else if (indexedProvider?.failed) {
      catalogStatus = 'providerUnverified';
    } else if (indexedProvider?.models.has(model)) {
      catalogStatus = 'listed';
    } else {
      catalogStatus = 'unavailable';
    }

    const rows = rowsForModel(pool, provider, model);
    const explicitIds = [...new Set(rows.flatMap(r => r.effort === undefined ? [] : [r.effort]))];
    const hasWildcard = rows.some(r => r.effort === undefined);
    const listedEfforts = catalogModel?.reasoning?.efforts.map(e => e.id) ?? [];
    const effortMode: ChipEffortMode = explicitIds.length > 0 ? 'legacy' : 'all';
    const legacyEfforts: LegacyEffortInfo[] = explicitIds.map(id => ({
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

export interface PickerOptionItem {
  readonly key: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly showProviderId: boolean;
  readonly model: string;
  readonly modelLabel: string;
  readonly showModelId: boolean;
  readonly routeLabel: string;
  readonly selected: boolean;
  readonly legacyEfforts: readonly string[];
  readonly recorded: boolean;
  readonly grantStatus: ChipGrantStatus;
  readonly disabled: boolean;
}

export interface PickerOptionGroup {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly showProviderId: boolean;
  readonly failed: boolean;
  readonly options: readonly PickerOptionItem[];
}

export function buildPickerGroups(
  groups: readonly { readonly provider: IndexedProvider; readonly models: readonly CatalogModel[] }[],
  pool: Pool,
  catalog: CatalogIndex,
  grants: GrantSnapshot,
  evidence?: RouteEvidenceSource,
): readonly PickerOptionGroup[] {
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

export function flattenPickerOptions(groups: readonly PickerOptionGroup[]): readonly PickerOptionItem[] {
  return groups.flatMap(group => group.options);
}

export type PickerNavKey = 'ArrowDown' | 'ArrowUp' | 'PageDown' | 'PageUp' | 'Home' | 'End';

export function moveActiveIndex(
  options: readonly { readonly disabled: boolean }[],
  current: number,
  key: PickerNavKey,
  pageStep = 6,
): number {
  const enabled: number[] = [];
  for (let i = 0; i < options.length; i++) {
    if (!options[i]?.disabled) enabled.push(i);
  }
  if (enabled.length === 0) return -1;
  const first = enabled[0]!;
  const last = enabled[enabled.length - 1]!;
  if (key === 'Home') return first;
  if (key === 'End') return last;

  const pos = enabled.indexOf(current);
  if (pos < 0) {
    return key === 'ArrowUp' || key === 'PageUp' ? last : first;
  }
  if (key === 'ArrowDown') return enabled[Math.min(pos + 1, enabled.length - 1)]!;
  if (key === 'ArrowUp') return enabled[Math.max(pos - 1, 0)]!;
  if (key === 'PageDown') return enabled[Math.min(pos + pageStep, enabled.length - 1)]!;
  return enabled[Math.max(pos - pageStep, 0)]!;
}

export type PoolLimitFeedback =
  | { readonly kind: 'limit'; readonly max: number }
  | {
      readonly kind: 'expandLimit';
      readonly max: number;
      readonly needed: number;
      readonly remove: number;
      readonly efforts: number;
    };

export function checkPoolEditLimit(
  current: Pool,
  next: Pool | undefined,
  edited?: { readonly provider: string; readonly model: string } | undefined,
  max = MAX_CANDIDATE_POOL_SIZE,
): PoolLimitFeedback | undefined {
  if (next === undefined || next.length <= max) return undefined;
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

export type ChipFocusTarget =
  | { readonly kind: 'chip'; readonly key: string }
  | { readonly kind: 'trigger' };

export function resolveFocusAfterChipRemove(
  chips: readonly { readonly key: string }[],
  removedKey: string,
): ChipFocusTarget {
  const index = chips.findIndex(chip => chip.key === removedKey);
  if (chips.length <= 1 || index < 0) return { kind: 'trigger' };
  const nextChip = chips[index + 1] ?? chips[index - 1];
  return nextChip ? { kind: 'chip', key: nextChip.key } : { kind: 'trigger' };
}

export function resolveFocusAfterConvertToAll(key: string): ChipFocusTarget {
  return { kind: 'chip', key };
}

export interface PickerAnchorRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
}

export interface PickerViewportMetrics {
  readonly width: number;
  readonly height: number;
  readonly layoutHeight: number;
  readonly offsetLeft: number;
  readonly offsetTop: number;
  readonly rtl?: boolean | undefined;
}

export interface PickerPlacement {
  readonly up: boolean;
  readonly availableHeight: number;
  readonly width: number;
  readonly left: number;
  readonly edge: number;
}

export function computePickerPlacement(
  anchor: PickerAnchorRect,
  viewport: PickerViewportMetrics,
): PickerPlacement {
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
