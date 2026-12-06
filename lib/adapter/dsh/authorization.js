import { promptString } from "../../core/prompt-metadata.js";
import { PreparationRefused } from "../../core/dispatch-receipt.js";
/** The host validates enabled settings and throws INVALID_MODEL_SELECTION_SETTINGS.
 * Only absence or disabled selection restricts an explicit request to the parent. */
export function liveAuthorization(ctx) {
    return ctx.get('subagentModelSelection')?.allowedRoutes() ?? null;
}
/** Selection in the settings page is NOT a replacement for Session authorization. */
export function assertAuthorizedRoute(routes, parent, selected) {
    const allowed = routes === null
        ? selected.provider === parent.provider && selected.model === parent.model
        : routes.some(route => route.provider === selected.provider && route.model === selected.model);
    if (!allowed)
        throw new PreparationRefused(`Model route (${promptString(selected.provider)}, ${promptString(selected.model)}) is not authorized for this Session. Review the current host model-selection settings.`);
}
//# sourceMappingURL=authorization.js.map