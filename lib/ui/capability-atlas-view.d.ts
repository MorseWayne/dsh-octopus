import { type AtlasFamily, type AtlasModel, type SubscriptionPlanId } from '../core/capability-atlas.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { AtlasLocale } from './capability-atlas-copy.ts';
export type AtlasFamilyFilter = 'all' | AtlasFamily;
export type AtlasSubscriptionFilter = 'all' | SubscriptionPlanId;
export interface AtlasFilterState {
    readonly family: AtlasFamilyFilter;
    readonly subscription?: AtlasSubscriptionFilter;
    readonly task: 'all' | string;
    readonly imageOnly: boolean;
}
export declare const DEFAULT_ATLAS_FILTERS: AtlasFilterState;
export type AtlasConnectionStatus = 'connected' | 'notConnected' | 'unverified';
export type AtlasRouteReason = 'listed' | 'catalogNotReady' | 'providerFailed' | 'providerNotListed' | 'modelNotListed';
export interface AtlasRouteEvaluation {
    readonly provider: string;
    readonly model: string;
    readonly status: AtlasConnectionStatus;
    readonly reason: AtlasRouteReason;
    readonly providerName?: string | undefined;
    readonly liveName?: string | undefined;
    readonly advertisedEfforts: readonly string[];
    /** True when discovered on a custom connected provider via exact canonical ID / alias match. */
    readonly discovered?: boolean | undefined;
}
export interface AtlasModelConnection {
    readonly status: AtlasConnectionStatus;
    readonly routes: readonly AtlasRouteEvaluation[];
    readonly connectedRoutes: readonly AtlasRouteEvaluation[];
    readonly unverifiedRoutes: readonly AtlasRouteEvaluation[];
    readonly notConnectedRoutes: readonly AtlasRouteEvaluation[];
    readonly noMappedRoutes: boolean;
}
export interface AtlasStatusCounts {
    readonly connected: number;
    readonly unverified: number;
    readonly notConnected: number;
}
export interface AtlasSuiteBarRow {
    readonly model: AtlasModel;
    readonly effort: string;
    readonly score: number;
    readonly barPct: number;
    readonly source?: string | undefined;
}
export interface AtlasSuiteComparison {
    readonly suite: string;
    readonly scaleMax: number;
    readonly measured: readonly AtlasSuiteBarRow[];
    readonly unmeasured: readonly AtlasModel[];
}
export interface AtlasModelSuiteGroup {
    readonly suite: string;
    readonly entries: readonly {
        readonly effort: string;
        readonly score: number;
        readonly source?: string | undefined;
    }[];
}
export type AtlasProductEffortKind = 'verified' | 'noneNamed' | 'unverified';
export interface AtlasEffortProfile {
    /** Verified product reasoning effort classification from static specs only (never host routes or benchmarks). */
    readonly productKind: AtlasProductEffortKind;
    /** Verified product named effort levels; always empty when productKind !== 'verified'. */
    readonly productEfforts: readonly string[];
    /** Distinct effort labels present in valid public benchmark measurements. */
    readonly benchmarkedEfforts: readonly string[];
}
export type AtlasEffortSubject = Pick<AtlasModel, 'efforts' | 'measurements' | 'effortStatus'>;
export interface FormattedContextWindow {
    readonly compact: string;
    readonly exact: string;
}
export interface SafeExternalLink {
    readonly href: string;
    readonly host: string;
}
/**
 * Strictly checks one exact (provider, model) route against the live catalog.
 * Never borrows a matching model ID from a different provider.
 */
export declare function resolveRouteStatus(route: {
    readonly provider: string;
    readonly model: string;
}, catalog: CatalogIndex, ready: boolean): AtlasRouteEvaluation;
/**
 * Evaluates a model's host connection status from its explicit routes plus any custom
 * connected provider in the live catalog that lists the exact canonical model ID or
 * documented exact alias (never substring/prefix matching).
 * Never infers retirement from absence, and never overrides live availability with stage.
 */
export declare function resolveModelConnection(model: Pick<AtlasModel, 'routes'> & Partial<Pick<AtlasModel, 'id' | 'aliases'>>, catalog: CatalogIndex, ready: boolean): AtlasModelConnection;
export declare function failedMappedProviders(models: readonly AtlasModel[], catalog: CatalogIndex, ready: boolean): readonly string[];
export declare function summarizeConnectionCounts(models: readonly AtlasModel[], catalog: CatalogIndex, ready: boolean): AtlasStatusCounts;
export declare function filterAtlasModels(models: readonly AtlasModel[], filters: AtlasFilterState): readonly AtlasModel[];
export declare function isFilterActive(filters: AtlasFilterState): boolean;
export declare function availableAtlasFamilies(models: readonly AtlasModel[]): readonly AtlasFamily[];
export declare function availableAtlasSubscriptions(models: readonly AtlasModel[]): readonly SubscriptionPlanId[];
export declare function countSubscriptionsForContext(models: readonly AtlasModel[], filters: Pick<AtlasFilterState, 'family' | 'task' | 'imageOnly'>, plans: readonly SubscriptionPlanId[]): ReadonlyMap<SubscriptionPlanId, number>;
export declare function availableAtlasTasks(models: readonly AtlasModel[]): readonly string[];
export declare function countTasksForContext(models: readonly AtlasModel[], filters: Pick<AtlasFilterState, 'family' | 'imageOnly'> & Partial<Pick<AtlasFilterState, 'subscription'>>, tasks: readonly string[]): ReadonlyMap<string, number>;
export declare function availableAtlasSuites(models: readonly AtlasModel[]): readonly string[];
/**
 * Builds a single-suite horizontal comparison.
 * - Only measurements belonging to the exact requested suite are plotted.
 * - Multiple efforts on one model remain distinct rows (never averaged).
 * - Models lacking a valid measurement in this suite are placed in `unmeasured`
 *   and are never zero-filled or converted into bars.
 */
export declare function buildSuiteComparison(models: readonly AtlasModel[], suite: string): AtlasSuiteComparison;
export declare function groupModelMeasurements(model: Pick<AtlasModel, 'measurements'>): readonly AtlasModelSuiteGroup[];
/**
 * Separates verified product reasoning efforts from efforts that merely have
 * public benchmark measurements.
 * - Never promotes benchmarked efforts into product support.
 * - Never substitutes live host-route advertised efforts into product specs.
 * - Preserves empty `efforts` without `effortStatus: 'unverified'` as verified
 *   "no named levels" (e.g. Gemini 2.5 thinking-budget models).
 */
export declare function resolveEffortProfile(model: AtlasEffortSubject): AtlasEffortProfile;
export declare function formatContextWindow(tokens: number | null): FormattedContextWindow | null;
export declare function formatScore(score: number): string;
export declare function safeExternalUrl(raw: string): SafeExternalLink | null;
export declare function formatTaskLabel(taskId: string, locale: AtlasLocale): string;
export declare function selectActiveModel(models: readonly AtlasModel[], selectedId: string | undefined): AtlasModel | undefined;
