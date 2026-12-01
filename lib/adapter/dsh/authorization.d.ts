import type { Context } from '@deepseek-ai/cordis';
import type { AgentOptions } from '@deepseek-ai/dsh-agent';
export interface AuthorizedRoute {
    provider: string;
    model: string;
}
/** The host validates enabled settings and throws INVALID_MODEL_SELECTION_SETTINGS.
 * Only absence or disabled selection restricts an explicit request to the parent. */
export declare function liveAuthorization(ctx: Context): readonly AuthorizedRoute[] | null;
/** Selection in the settings page is NOT a replacement for Session authorization. */
export declare function assertAuthorizedRoute(routes: readonly AuthorizedRoute[] | null, parent: AgentOptions, selected: AuthorizedRoute): void;
