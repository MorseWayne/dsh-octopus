/** Client can veto known-bad/incomplete profiles; a passing result is not host attestation. */
const knownAgentBridge = (id) => /acp|antigravity/i.test(id);
// Keep these role checks separate: qualifying as a reviewer never qualifies a bridge as a root.
export function possibleParent(id) { return id !== 'openai-codex' && !knownAgentBridge(id); }
export function possibleReviewer(id) { return id !== 'openai-codex' && !knownAgentBridge(id); }
export function canRequestActivation(catalog, ready) {
    if (!ready || !catalog?.default?.provider || !possibleParent(catalog.default.provider) || !catalog.default.model || catalog.failures.length)
        return false;
    const parent = catalog.groups.find(g => g.id === catalog.default.provider);
    if (!parent?.models.some(m => m.id === catalog.default.model))
        return false;
    const ids = [catalog.default.provider, ...(catalog.routableProviders ?? []), ...catalog.groups.map(g => g.id)];
    return !ids.some(knownAgentBridge);
}
//# sourceMappingURL=activation-request.js.map