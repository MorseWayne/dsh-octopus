import type { Context } from '@deepseek-ai/cordis';
import type { AgentOptions } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-tool-subagent/model-selection-settings';
import { promptString } from '../../core/prompt-metadata.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';

export interface AuthorizedRoute { provider: string; model: string }

/** The host validates enabled settings and throws INVALID_MODEL_SELECTION_SETTINGS.
 * Only absence or disabled selection restricts an explicit request to the parent. */
export function liveAuthorization(ctx: Context): readonly AuthorizedRoute[] | null {
  return ctx.get('subagentModelSelection')?.allowedRoutes() ?? null;
}

/** Selection in the settings page is NOT a replacement for Session authorization. */
export function assertAuthorizedRoute(routes: readonly AuthorizedRoute[] | null, parent: AgentOptions, selected: AuthorizedRoute): void {
  const allowed = routes === null
    ? selected.provider === parent.provider && selected.model === parent.model
    : routes.some(route => route.provider === selected.provider && route.model === selected.model);
  if (!allowed) throw new PreparationRefused(`Model route (${promptString(selected.provider)}, ${promptString(selected.model)}) is not authorized for this Session. Review the current host model-selection settings.`);
}
