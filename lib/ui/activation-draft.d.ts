import type { RoutingDraft } from './routing-editor.ts';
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
