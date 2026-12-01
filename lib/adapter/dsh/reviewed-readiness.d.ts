import type { Context } from '@deepseek-ai/cordis';
import type { RoutingConfig } from '../../core/routing-policy.ts';
/** Only widen/change reviewed routing after a new host check. A profile that drifted to
 * ACP must still be able to disable review, remove only the automatic pool, or edit unrelated settings. */
export declare function needsReviewedReadiness(before: RoutingConfig | undefined, after: RoutingConfig): boolean;
/** A synchronous *transport* precondition, not model availability, a grant, or a promise
 * about future sessions. Never calls adapter methods or reads credentials/session contents. */
export declare function assertReviewedReadiness(ctx: Context, policy: NonNullable<RoutingConfig['reviewed']>): void;
/** rc.5 Settings CAS -> ConfigEditor.edit -> owning Fiber.resolveConfig, before the YAML
 * write. Do not throw on initial mount: the Settings entry is itself the recovery path. */
export declare function installReviewedReadiness(ctx: Context): void;
