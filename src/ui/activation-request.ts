import type {ModelCatalog} from '../core/recommendations.ts';

export interface ProfileCatalog extends ModelCatalog {
  default?: {provider:string;model:string};
  routableProviders?: readonly string[];
}
/** Client can veto known-bad/incomplete profiles; a passing result is not host attestation. */
const knownAgentBridge = (id: string) => /acp|antigravity/i.test(id);
// Keep these role checks separate: qualifying as a reviewer never qualifies a bridge as a root.
export function possibleParent(id: string) { return id !== 'openai-codex' && !knownAgentBridge(id); }
export function possibleReviewer(id: string) { return id !== 'openai-codex' && !knownAgentBridge(id); }

export type ReviewerRoute = { provider: string; model: string };

export function sameReviewerRoute(a: ReviewerRoute | undefined, b: ReviewerRoute | undefined): boolean {
  return a?.provider === b?.provider && a?.model === b?.model;
}

/** Best-effort reviewer consent checks the exact selected route, not the other
 * providers, default parent, or sessions in this profile. Host attestation is
 * still authoritative for whether this reviewer can be used. */
export function isSmartReviewerInCatalog(catalog: ModelCatalog | undefined, ready: boolean, reviewer: ReviewerRoute): boolean {
  if (!ready || !catalog || !possibleReviewer(reviewer.provider) || catalog.failures.some(f => f.id === reviewer.provider)) return false;
  return catalog.groups.some(g => g.id === reviewer.provider && g.models.some(m => m.id === reviewer.model));
}

export type ActivationCatalogCheck =
  | { kind: 'ready' }
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'providerFailures'; providers: string[] }
  | { kind: 'defaultMissing' }
  | { kind: 'defaultUnsupported'; provider: string }
  | { kind: 'defaultNotListed'; provider: string; model: string }
  | { kind: 'bridgePresent'; providers: string[] };

export function checkActivationCatalog(catalog: ProfileCatalog | undefined, ready: boolean, busy = false): ActivationCatalogCheck {
  if (!ready || !catalog) return { kind: busy ? 'loading' : 'unavailable' };
  // Report only provider IDs, not raw catalog errors, which can contain adapter details.
  if (catalog.failures.length) return { kind: 'providerFailures', providers: [...new Set(catalog.failures.map(f => f.id))] };
  const parent = catalog.default;
  if (!parent?.provider || !parent.model) return { kind: 'defaultMissing' };
  if (!possibleParent(parent.provider)) return { kind: 'defaultUnsupported', provider: parent.provider };
  const group = catalog.groups.find(g => g.id === parent.provider);
  if (!group?.models.some(m => m.id === parent.model)) return { kind: 'defaultNotListed', provider: parent.provider, model: parent.model };
  const ids = [parent.provider, ...(catalog.routableProviders ?? []), ...catalog.groups.map(g => g.id)];
  const providers = [...new Set(ids.filter(knownAgentBridge))];
  return providers.length ? { kind: 'bridgePresent', providers } : { kind: 'ready' };
}

export function canRequestActivation(catalog: ProfileCatalog | undefined, ready: boolean): boolean {
  return checkActivationCatalog(catalog, ready).kind === 'ready';
}
