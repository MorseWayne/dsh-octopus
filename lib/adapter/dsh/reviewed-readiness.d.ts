import type { Context } from '@deepseek-ai/cordis';
import type { ActivationPreflightBlock } from '../../core/activation-preflight.ts';
import { type RoutingConfig } from '../../core/routing-policy.ts';
/** Only widen/change reviewed routing after a new host check. A profile that drifted to
 * ACP must still be able to disable review, remove only the automatic pool, or edit unrelated settings. */
export declare function needsReviewedReadiness(before: RoutingConfig | undefined, after: RoutingConfig): boolean;
export declare class ReviewedReadinessBlocked extends Error {
    readonly code: ActivationPreflightBlock;
    constructor(code: ActivationPreflightBlock, reason: string, options?: ErrorOptions);
}
/** A synchronous *transport* precondition, not model availability, a grant, or a promise
 * about future sessions. Never calls adapter methods or reads credentials/session contents. */
export declare function assertReviewedReadiness(ctx: Context, policy: {
    reviewer: {
        provider: string;
    };
}): void;
/** alpha.4 Settings CAS -> ConfigEditor.edit -> owning Fiber.resolveConfig, before the YAML
 * write. Do not throw on initial mount: the Settings entry is itself the recovery path. */
export declare function installReviewedReadiness(ctx: Context): void;
