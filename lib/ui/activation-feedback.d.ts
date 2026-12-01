import type { ActivationPreflightCode } from '../core/activation-preflight.ts';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import type { ActivationCatalogCheck } from './activation-request.ts';
import type { RoutingEditorError, RoutingFormSnapshot } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
export declare function activationCatalogFeedback(check: ActivationCatalogCheck, t: Translate): string | undefined;
export type ActivationFormBlock = 'activationFormSaving' | 'activationFormLoading' | 'activationFormUnavailable' | 'activationFormReadOnly' | 'activationFormStale' | 'activationFormPreviewOpen' | 'activationFormStaged';
export declare function activationFormBlock(host: Pick<RoutingFormSnapshot, 'status' | 'writable'>, state: {
    saving: boolean;
    stale: boolean;
    previewOpen: boolean;
    staged: boolean;
}): ActivationFormBlock | undefined;
export declare function activationKeepsReviewer(policy: ReviewedPolicy | undefined, selected: {
    provider: string;
    model: string;
} | undefined): boolean;
export declare function activationPreviewBlock(formBlock: ActivationFormBlock | undefined, hasReviewers: boolean, selected: boolean, consent: boolean, unchangedReviewer?: boolean): ActivationFormBlock | "activationNoReviewers" | "chooseReview" | "activationUnchangedReviewer" | "activationNeedsConsent" | undefined;
export declare function activationPreflightFeedback(code: ActivationPreflightCode, t: Translate): string;
/** A boolean ConfigForm refusal does not expose the Host reason. Only classify a
 * stale baseline when both revisions were actually observed; never infer a busy root. */
export declare function activationSaveFeedback(error: RoutingEditorError['kind'] | undefined, draftRevision: number | undefined, hostRevision: number | undefined, scope?: 'legacy-reviewed' | 'mode'): "activationSaveUnconfirmed" | "modeSaveStale" | "modeSaveUnknown" | "activationSaveStale" | "activationSaveUnknown" | undefined;
