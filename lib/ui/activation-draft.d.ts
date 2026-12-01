import type { RoutingDraft } from './routing-editor.ts';
import { type ReviewerRoute } from './activation-request.ts';
export type SelectableRoutingMode = 'fixed' | 'smart';
export declare function routingEditorMode(draft: Pick<RoutingDraft, 'reviewed' | 'smart'>): SelectableRoutingMode | 'legacy-reviewed';
/** Changing modes is draft-only. Legacy review requires its own acknowledged
 * downgrade; its reviewer consent never carries over to best-effort review.
 * Smart mode requires a reviewer before saving, though the draft may temporarily
 * leave it unset right after toggling on so the user can pick one inline. */
export declare function stageRoutingMode(draft: RoutingDraft, mode: SelectableRoutingMode, confirmedLegacy?: boolean, initialReviewer?: ReviewerRoute): RoutingDraft | undefined;
/** Update or clear the draft's smart-routing reviewer. Explicitly setting a reviewer records consent in the draft;
 * saving requires a selected reviewer whenever smart routing is enabled. */
export declare function stageSmartReviewer(draft: RoutingDraft, reviewer: ReviewerRoute | undefined, confirmed?: boolean): RoutingDraft | undefined;
/** List only active category locks the automatic overlay would make dormant; do not mutate bindings. */
export declare function boundRows(draft: RoutingDraft): {
    id: string;
    name: string;
    target: import("../core/routing-policy.ts").Target;
}[];
export declare const reviewPlanId: (draft: RoutingDraft, choice: string) => string;
/** A local draft only. Caller must pass live readiness again and save using the host revision. */
export declare function stageAutomatic(draft: RoutingDraft, reviewer: {
    provider: string;
    model: string;
} | undefined, plan: string | undefined, confirmed: boolean): RoutingDraft | undefined;
