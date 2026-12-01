import type { RoutingConfig } from '../core/routing-policy.ts';
export declare function describeSelection(config: RoutingConfig): {
    readonly mode: "selectionFixed" | "selectionDefault" | "selectionNone" | "selectionReviewed" | "selectionAutomatic" | "selectionSmart" | "selectionSmartReviewed";
    readonly bindings: "fixedCount" | "fixedDormant" | "fixedInactive";
    readonly count: number;
};
