import type { RoutingDraft } from './routing-editor.ts';

export type Pool = NonNullable<RoutingDraft['candidatePool']>;
export type PoolRow = Pool[number];
export type SelectionMode = 'unset' | 'empty' | 'selected';

export const pairKey = (provider: string, model: string) => JSON.stringify([provider, model]);

export function selectionMode(selection: Pool | undefined): SelectionMode {
  if (selection === undefined) return 'unset';
  return selection.length === 0 ? 'empty' : 'selected';
}

/**
 * Return only the user's explicit selections.
 * Built-in defaults are never materialized as user choices, and an explicit [] never falls back.
 */
export function explicitPool(selection: Pool | undefined): Pool {
  return selection ?? [];
}

export function rowsForModel(pool: Pool, provider: string, model: string): Pool {
  return pool.filter(row => row.provider === provider && row.model === model);
}

export function isModelSelected(pool: Pool, provider: string, model: string): boolean {
  return pool.some(row => row.provider === provider && row.model === model);
}

/**
 * Add a model with no explicit effort so it automatically uses all live-supported efforts.
 * If the model is already selected (including legacy pinned efforts), preserve it untouched.
 */
export function selectModel(pool: Pool, provider: string, model: string): Pool {
  if (isModelSelected(pool, provider, model)) return pool;
  return [...pool, { provider, model }];
}

/**
 * Remove all rows for one (provider, model) pair while leaving all other models untouched.
 * Removing the last selected model returns an explicit empty array [], never undefined.
 */
export function removeModel(pool: Pool, provider: string, model: string): Pool {
  return pool.filter(row => row.provider !== provider || row.model !== model);
}

export function toggleModel(pool: Pool, provider: string, model: string): Pool {
  return isModelSelected(pool, provider, model)
    ? removeModel(pool, provider, model)
    : selectModel(pool, provider, model);
}

/** Add multiple (provider, model) pairs while keeping existing entries intact. */
export function selectModels(pool: Pool, items: readonly { provider: string; model: string }[]): Pool {
  let next = pool;
  for (const item of items) next = selectModel(next, item.provider, item.model);
  return next;
}

/** Remove all rows belonging to a given provider. */
export function removeProviderModels(pool: Pool, provider: string): Pool {
  return pool.filter(row => row.provider !== provider);
}

/**
 * Intentionally convert a selected model's legacy pinned efforts into a single wildcard entry
 * ({ provider, model } without effort), keeping its position and never altering other models.
 */
export function convertModelToAllEfforts(pool: Pool, provider: string, model: string): Pool {
  const existing = rowsForModel(pool, provider, model);
  if (existing.length === 0) return pool;
  if (existing.length === 1 && existing[0]?.effort === undefined) return pool;
  const next: PoolRow[] = [];
  let inserted = false;
  for (const row of pool) {
    if (row.provider === provider && row.model === model) {
      if (!inserted) {
        next.push({ provider, model });
        inserted = true;
      }
      continue;
    }
    next.push(row);
  }
  return next;
}

export function selectedModelPairs(pool: Pool): readonly { readonly provider: string; readonly model: string }[] {
  const seen = new Set<string>();
  const result: { provider: string; model: string }[] = [];
  for (const row of pool) {
    const key = pairKey(row.provider, row.model);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ provider: row.provider, model: row.model });
  }
  return result;
}

export function setModelEfforts(pool: Pool, provider: string, model: string, efforts: 'all' | readonly string[]): Pool {
  return [...pool.filter(r => r.provider !== provider || r.model !== model), ...(efforts === 'all'
    ? [{ provider, model }] : [...new Set(efforts)].map(effort => ({ provider, model, effort })))];
}
