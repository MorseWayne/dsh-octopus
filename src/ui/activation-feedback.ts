import type { ActivationPreflightCode } from '../core/activation-preflight.ts';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import type { ActivationCatalogCheck } from './activation-request.ts';
import type { RoutingEditorError, RoutingFormSnapshot } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

export function activationCatalogFeedback(check: ActivationCatalogCheck, t: Translate): string | undefined {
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

export type ActivationFormBlock = 'activationFormSaving' | 'activationFormLoading' | 'activationFormUnavailable'
  | 'activationFormReadOnly' | 'activationFormStale' | 'activationFormPreviewOpen' | 'activationFormStaged';

export function activationFormBlock(host: Pick<RoutingFormSnapshot, 'status' | 'writable'>, state: {
  saving: boolean; stale: boolean; previewOpen: boolean; staged: boolean;
}): ActivationFormBlock | undefined {
  if (state.saving) return 'activationFormSaving';
  if (host.status === 'loading') return 'activationFormLoading';
  if (host.status === 'unavailable') return 'activationFormUnavailable';
  if (!host.writable) return 'activationFormReadOnly';
  if (state.stale) return 'activationFormStale';
  if (state.previewOpen) return 'activationFormPreviewOpen';
  if (state.staged) return 'activationFormStaged';
  return undefined;
}

export function activationKeepsReviewer(policy: ReviewedPolicy | undefined, selected: { provider: string; model: string } | undefined): boolean {
  return policy?.useAutomaticPool === true && policy.reviewer.allowScenarioData === true
    && selected !== undefined && selected.provider === policy.reviewer.provider && selected.model === policy.reviewer.model;
}

export function activationPreviewBlock(formBlock: ActivationFormBlock | undefined, hasReviewers: boolean, selected: boolean, consent: boolean, unchangedReviewer = false) {
  if (formBlock) return formBlock;
  if (!hasReviewers) return 'activationNoReviewers';
  if (!selected) return 'chooseReview';
  if (unchangedReviewer) return 'activationUnchangedReviewer';
  if (!consent) return 'activationNeedsConsent';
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
} as const satisfies Record<ActivationPreflightCode, Parameters<Translate>[0]>;

export function activationPreflightFeedback(code: ActivationPreflightCode, t: Translate): string {
  return t(preflightKeys[code]);
}

/** A boolean ConfigForm refusal does not expose the Host reason. Only classify a
 * stale baseline when both revisions were actually observed; never infer a busy root. */
export function activationSaveFeedback(error: RoutingEditorError['kind'] | undefined, draftRevision: number | undefined, hostRevision: number | undefined, scope: 'legacy-reviewed' | 'mode' = 'legacy-reviewed') {
  if (error === 'transport') return 'activationSaveUnconfirmed';
  if (error !== 'refused') return undefined;
  const stale = draftRevision !== undefined && hostRevision !== undefined && draftRevision !== hostRevision;
  if (scope === 'mode') return stale ? 'modeSaveStale' : 'modeSaveUnknown';
  return stale ? 'activationSaveStale' : 'activationSaveUnknown';
}
