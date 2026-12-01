import type { RoutingConfig } from '../core/routing-policy.ts';
export declare function describeSelection(config: RoutingConfig): {
    readonly mode: "selectionSmart" | "selectionSmartReviewed";
    readonly bindings: "fixedCount" | "fixedInactive";
    readonly count: number;
} | {
    readonly mode: "selectionFixed" | "selectionDefault" | "selectionNone" | "selectionReviewed" | "selectionAutomatic";
    readonly bindings: "fixedCount" | "fixedDormant" | "fixedInactive";
    readonly count: number;
};
