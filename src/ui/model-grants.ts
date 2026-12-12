import { requiredGrantPairs, resolveActiveRegistry } from '../core/active-registry.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';

// DSH Web's Host entry id (not the similarly named UI section).
export const MODEL_AUTHORIZATION_ENTRY = 'subagent-model-selection-settings';
export type Route = { provider: string; model: string };
export interface ModelAuthorizationSnapshot {
  status: 'loading' | 'unavailable' | 'ready';
  writable?: boolean | undefined;
  revision?: number | undefined;
  value?: { enabled: boolean; allowedModels: Route[] } | undefined;
}
export interface ModelAuthorizationReader {
  getSnapshot(): ModelAuthorizationSnapshot;
  subscribe(listener: () => void): () => void;
}
const key = (route: Route) => JSON.stringify([route.provider, route.model]);

/** Only active, explicit native routes participate; disabled categories and unused defaults never require grants. */
export function requiredModelRoutes(config: RoutingConfig | unknown): Route[] {
  return requiredGrantPairs(resolveActiveRegistry(config));
}

export type GrantDiagnosticKind = 'loading' | 'unserved' | 'invalid' | 'disabled' | 'missing';

export function isAllowedModelArray(value: unknown): value is Route[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const row of value) {
    if (typeof row?.provider !== 'string' || !row.provider.length || typeof row?.model !== 'string' || !row.model.length) return false;
    const id = key(row);
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** Disabled, invalid and unresolved Host lists cannot supply recommendations. */
export function activeModelGrants({ status, value }: ModelAuthorizationSnapshot): Route[] {
  return status === 'ready' && value?.enabled === true && isAllowedModelArray(value.allowedModels)
    ? value.allowedModels : [];
}

export type ModelGrantStatus =
  | { kind: 'none'; required: []; missing: []; readOnly: false }
  | { kind: 'authorized'; required: Route[]; missing: []; readOnly: false }
  | { kind: GrantDiagnosticKind; required: Route[]; missing: Route[]; readOnly: boolean };

/** Read-only inspection of DSH subagent model authorization against active DSH routes. */
export function inspectModelGrants(required: readonly Route[], snapshot: ModelAuthorizationSnapshot): ModelGrantStatus {
  if (!required.length) return { kind: 'none', required: [], missing: [], readOnly: false };
  const routes = [...required];
  if (snapshot.status === 'loading') return { kind: 'loading', required: routes, missing: routes, readOnly: false };
  if (snapshot.status !== 'ready') return { kind: 'unserved', required: routes, missing: routes, readOnly: false };
  const readOnly = snapshot.writable === false;
  const { value } = snapshot;
  if (value?.enabled === false) return { kind: 'disabled', required: routes, missing: routes, readOnly };
  const active = activeModelGrants(snapshot);
  if (!active.length) {
    return { kind: 'invalid', required: routes, missing: routes, readOnly };
  }
  const existing = new Set(active.map(key));
  const missing = routes.filter(route => !existing.has(key(route)));
  if (missing.length) return { kind: 'missing', required: routes, missing, readOnly };
  return { kind: 'authorized', required: routes, missing: [], readOnly: false };
}
