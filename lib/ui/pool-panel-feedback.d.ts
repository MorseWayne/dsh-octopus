import { type AtlasModel } from '../core/capability-atlas.ts';
import { type ModelEvidence } from '../core/model-evidence.ts';
import type { CatalogModel } from '../core/recommendations.ts';
import type { CatalogIndex, IndexedProvider } from './catalog-index.ts';
import { grantStatus, type GrantSnapshot } from './preview-evidence.ts';
import { type Pool, type PoolRow } from './pool-selection.ts';
export interface RouteEvidenceInfo {
    readonly recorded: boolean;
    readonly efforts: readonly string[];
    readonly acceptAnyLiveEffort?: boolean | undefined;
}
export type RecordedRouteLookup = (provider: string, model: string) => RouteEvidenceInfo;
export type RouteEvidenceSource = ReadonlyMap<string, readonly string[]> | RecordedRouteLookup;
export declare function createRouteEvidenceLookup(atlasLookup?: (provider: string, model: string) => (Pick<AtlasModel, 'efforts'> & Partial<Pick<AtlasModel, 'stage' | 'effortStatus' | 'measurements'>>) | undefined, legacyCards?: readonly ModelEvidence[]): RecordedRouteLookup;
export declare const defaultRouteEvidence: RecordedRouteLookup;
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
export declare function findDuplicateProviderNames(catalog: CatalogIndex): ReadonlySet<string>;
export declare function describePoolCatalog(catalog: CatalogIndex, ready: boolean, busy: boolean, normalizedQuery: string, matchedGroupsCount: number): PoolCatalogFeedback;
export interface UnlistedSelections {
    readonly unverified: readonly PoolRow[];
    readonly missing: readonly PoolRow[];
}
export declare function partitionUnlistedSelections(pool: Pool, catalog: CatalogIndex): UnlistedSelections;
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
export declare function buildChipViewModels(pool: Pool, catalog: CatalogIndex, ready: boolean, busy: boolean, grants: GrantSnapshot, evidence?: RouteEvidenceSource): readonly SelectedModelChip[];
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
export declare function buildPickerGroups(groups: readonly {
    readonly provider: IndexedProvider;
    readonly models: readonly CatalogModel[];
}[], pool: Pool, catalog: CatalogIndex, grants: GrantSnapshot, evidence?: RouteEvidenceSource): readonly PickerOptionGroup[];
export declare function flattenPickerOptions(groups: readonly PickerOptionGroup[]): readonly PickerOptionItem[];
export type PickerNavKey = 'ArrowDown' | 'ArrowUp' | 'PageDown' | 'PageUp' | 'Home' | 'End';
export declare function moveActiveIndex(options: readonly {
    readonly disabled: boolean;
}[], current: number, key: PickerNavKey, pageStep?: number): number;
export type PoolLimitFeedback = {
    readonly kind: 'limit';
    readonly max: number;
} | {
    readonly kind: 'expandLimit';
    readonly max: number;
    readonly needed: number;
    readonly remove: number;
    readonly efforts: number;
};
export declare function checkPoolEditLimit(current: Pool, next: Pool | undefined, edited?: {
    readonly provider: string;
    readonly model: string;
} | undefined, max?: number): PoolLimitFeedback | undefined;
export type ChipFocusTarget = {
    readonly kind: 'chip';
    readonly key: string;
} | {
    readonly kind: 'trigger';
};
export declare function resolveFocusAfterChipRemove(chips: readonly {
    readonly key: string;
}[], removedKey: string): ChipFocusTarget;
export declare function resolveFocusAfterConvertToAll(key: string): ChipFocusTarget;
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
export declare function computePickerPlacement(anchor: PickerAnchorRect, viewport: PickerViewportMetrics): PickerPlacement;
