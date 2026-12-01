export function activationCatalogFeedback(check, t) {
    switch (check.kind) {
        case 'ready': return undefined;
        case 'loading': return t('activationCatalogLoading');
        case 'unavailable': return t('activationCatalogUnavailable');
        case 'providerFailures': return t('activationProviderFailures', { providers: check.providers.join(', ') });
        case 'defaultMissing': return t('activationDefaultMissing');
        case 'defaultUnsupported': return t('activationDefaultUnsupported', { provider: check.provider });
        case 'defaultNotListed': return t('activationDefaultNotListed', { provider: check.provider, model: check.model });
        case 'bridgePresent': return t('activationBridgePresent', { providers: check.providers.join(', ') });
    }
}
export function activationFormBlock(host, state) {
    if (state.saving)
        return 'activationFormSaving';
    if (host.status === 'loading')
        return 'activationFormLoading';
    if (host.status === 'unavailable')
        return 'activationFormUnavailable';
    if (!host.writable)
        return 'activationFormReadOnly';
    if (state.stale)
        return 'activationFormStale';
    if (state.previewOpen)
        return 'activationFormPreviewOpen';
    if (state.staged)
        return 'activationFormStaged';
    return undefined;
}
export function activationKeepsReviewer(policy, selected) {
    return policy?.useAutomaticPool === true && policy.reviewer.allowScenarioData === true
        && selected !== undefined && selected.provider === policy.reviewer.provider && selected.model === policy.reviewer.model;
}
export function activationPreviewBlock(formBlock, hasReviewers, selected, consent, unchangedReviewer = false) {
    if (formBlock)
        return formBlock;
    if (!hasReviewers)
        return 'activationNoReviewers';
    if (!selected)
        return 'chooseReview';
    if (unchangedReviewer)
        return 'activationUnchangedReviewer';
    if (!consent)
        return 'activationNeedsConsent';
    return undefined;
}
const preflightKeys = {
    'ready': 'activationPreflightReady',
    'unavailable': 'activationPreflightUnavailable',
    'default-unverified': 'activationPreflightDefault',
    'reviewer-unregistered': 'activationPreflightReviewer',
    'adapter-unverified': 'activationPreflightAdapter',
    'roots-not-idle': 'activationPreflightBusy',
    'root-route-unverified': 'activationPreflightRootRoute',
    'root-runtime-unverified': 'activationPreflightRootRuntime',
};
export function activationPreflightFeedback(code, t) {
    return t(preflightKeys[code]);
}
/** A boolean ConfigForm refusal does not expose the Host reason. Only classify a
 * stale baseline when both revisions were actually observed; never infer a busy root. */
export function activationSaveFeedback(error, draftRevision, hostRevision, scope = 'legacy-reviewed') {
    if (error === 'transport')
        return 'activationSaveUnconfirmed';
    if (error !== 'refused')
        return undefined;
    const stale = draftRevision !== undefined && hostRevision !== undefined && draftRevision !== hostRevision;
    if (scope === 'mode')
        return stale ? 'modeSaveStale' : 'modeSaveUnknown';
    return stale ? 'activationSaveStale' : 'activationSaveUnknown';
}
//# sourceMappingURL=activation-feedback.js.map