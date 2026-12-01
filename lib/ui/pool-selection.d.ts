import type { RoutingDraft } from './routing-editor.ts';
export type Pool = NonNullable<RoutingDraft['candidatePool']>;
export type PoolRow = Pool[number];
export type SelectionMode = 'unset' | 'empty' | 'selected';
export declare const pairKey: (provider: string, model: string) => string;
export declare function selectionMode(selection: Pool | undefined): SelectionMode;
/**
 * Return only the user's explicit selections.
 * Built-in defaults are never materialized as user choices, and an explicit [] never falls back.
 */
export declare function explicitPool(selection: Pool | undefined): Pool;
export declare function rowsForModel(pool: Pool, provider: string, model: string): Pool;
export declare function isModelSelected(pool: Pool, provider: string, model: string): boolean;
/**
 * Add a model with no explicit effort so it automatically uses all live-supported efforts.
 * If the model is already selected (including legacy pinned efforts), preserve it untouched.
 */
export declare function selectModel(pool: Pool, provider: string, model: string): Pool;
/**
 * Remove all rows for one (provider, model) pair while leaving all other models untouched.
 * Removing the last selected model returns an explicit empty array [], never undefined.
 */
export declare function removeModel(pool: Pool, provider: string, model: string): Pool;
export declare function toggleModel(pool: Pool, provider: string, model: string): Pool;
/** Add multiple (provider, model) pairs while keeping existing entries intact. */
export declare function selectModels(pool: Pool, items: readonly {
    provider: string;
    model: string;
}[]): Pool;
/** Remove all rows belonging to a given provider. */
export declare function removeProviderModels(pool: Pool, provider: string): Pool;
/**
 * Intentionally convert a selected model's legacy pinned efforts into a single wildcard entry
 * ({ provider, model } without effort), keeping its position and never altering other models.
 */
export declare function convertModelToAllEfforts(pool: Pool, provider: string, model: string): Pool;
export declare function selectedModelPairs(pool: Pool): readonly {
    readonly provider: string;
    readonly model: string;
}[];
export declare function setModelEfforts(pool: Pool, provider: string, model: string, efforts: 'all' | readonly string[]): Pool;
