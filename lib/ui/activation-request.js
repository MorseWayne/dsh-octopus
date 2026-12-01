/** Client can veto known-bad/incomplete profiles; a passing result is not host attestation. */
const knownAgentBridge = (id) => /acp|antigravity/i.test(id);
// Keep these role checks separate: qualifying as a reviewer never qualifies a bridge as a root.
export function possibleParent(id) { return id !== 'openai-codex' && !knownAgentBridge(id); }
export function possibleReviewer(id) { return id !== 'openai-codex' && !knownAgentBridge(id); }
export function sameReviewerRoute(a, b) {
    return a?.provider === b?.provider && a?.model === b?.model;
}
/** Best-effort reviewer consent checks the exact selected route, not the other
 * providers, default parent, or sessions in this profile. Host attestation is
 * still authoritative for whether this reviewer can be used. */
export function isSmartReviewerInCatalog(catalog, ready, reviewer) {
    if (!ready || !catalog || !possibleReviewer(reviewer.provider) || catalog.failures.some(f => f.id === reviewer.provider))
        return false;
    return catalog.groups.some(g => g.id === reviewer.provider && g.models.some(m => m.id === reviewer.model));
}
export function checkActivationCatalog(catalog, ready, busy = false) {
    if (!ready || !catalog)
        return { kind: busy ? 'loading' : 'unavailable' };
    // Report only provider IDs, not raw catalog errors, which can contain adapter details.
    if (catalog.failures.length)
        return { kind: 'providerFailures', providers: [...new Set(catalog.failures.map(f => f.id))] };
    const parent = catalog.default;
    if (!parent?.provider || !parent.model)
        return { kind: 'defaultMissing' };
    if (!possibleParent(parent.provider))
        return { kind: 'defaultUnsupported', provider: parent.provider };
    const group = catalog.groups.find(g => g.id === parent.provider);
    if (!group?.models.some(m => m.id === parent.model))
        return { kind: 'defaultNotListed', provider: parent.provider, model: parent.model };
    const ids = [parent.provider, ...(catalog.routableProviders ?? []), ...catalog.groups.map(g => g.id)];
    const providers = [...new Set(ids.filter(knownAgentBridge))];
    return providers.length ? { kind: 'bridgePresent', providers } : { kind: 'ready' };
}
export function canRequestActivation(catalog, ready) {
    return checkActivationCatalog(catalog, ready).kind === 'ready';
}
//# sourceMappingURL=activation-request.js.map