import type { RoutingDraft } from './routing-editor.ts';
import { type ReviewerRoute } from './activation-request.ts';
export type SelectableRoutingMode = 'fixed' | 'smart';
export declare function routingEditorMode(draft: Pick<RoutingDraft, 'reviewed' | 'smart'>): SelectableRoutingMode | 'legacy-reviewed';
/** Changing modes is draft-only. Legacy review requires its own acknowledged
 * downgrade; its reviewer consent never carries over to best-effort review. */
export declare function stageRoutingMode(draft: RoutingDraft, mode: SelectableRoutingMode, confirmedLegacy?: boolean): RoutingDraft | undefined;
/** Selecting a route is not consent; only explicit confirmation saves it in
 * the draft. Removal is independent and leaves automatic selection enabled. */
export declare function stageSmartReviewer(draft: RoutingDraft, reviewer: ReviewerRoute | undefined, confirmed: boolean): RoutingDraft | undefined;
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
