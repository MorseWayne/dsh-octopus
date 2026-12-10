import { isDeepStrictEqual } from 'node:util';
import { resolveActiveRegistry, usesCandidatePool } from "../../core/active-registry.js";
import { candidateSelected } from "../../core/routing-policy.js";
import { readRoutingConfig } from "./config.js";
import { alpha4Coverage } from "./reviewed-coverage.js";
function targets(config) {
    return resolveActiveRegistry(config).entries.map(({ id, bindingSource, effectiveTarget }) => [id, bindingSource, effectiveTarget]);
}
/** Only widen/change reviewed routing after a new host check. A profile that drifted to
 * ACP must still be able to disable review, remove only the automatic pool, or edit unrelated settings. */
export function needsReviewedReadiness(before, after) {
    if (!after.reviewed)
        return false;
    if (!before?.reviewed)
        return true;
    const { useAutomaticPool: oldPool, ...oldReview } = before.reviewed;
    const { useAutomaticPool: newPool, ...newReview } = after.reviewed;
    const policy = after.reviewed;
    const widensCandidates = before.candidatePool !== undefined && (after.candidatePool === undefined
        || after.candidatePool.some(row => !candidateSelected(before.candidatePool, row)))
        && resolveActiveRegistry(after).entries.some(cat => usesCandidatePool(cat, policy));
    return widensCandidates || (newPool === true && oldPool !== true) || !isDeepStrictEqual(oldReview, newReview)
        || !isDeepStrictEqual(targets(before), targets(after));
}
export class ReviewedReadinessBlocked extends Error {
    code;
    constructor(code, reason, options) {
        super(reason, options);
        this.code = code;
    }
}
function unavailable(code, reason) {
    throw new ReviewedReadinessBlocked(code, `Reviewed routing cannot be enabled: ${reason}. Keep rule-based routing or use a separate native API profile.`);
}
function verifyNative(code, check) {
    try {
        check();
    }
    catch (error) {
        throw new ReviewedReadinessBlocked(code, error instanceof Error ? error.message : 'Reviewed native coverage could not be verified.', { cause: error });
    }
}
/** A synchronous *transport* precondition, not model availability, a grant, or a promise
 * about future sessions. Never calls adapter methods or reads credentials/session contents. */
export function assertReviewedReadiness(ctx, policy) {
    const providers = ctx.llm.listProviders(); // Complete live registrations, including zero-model routes hidden in the GUI.
    const ids = new Set(providers.map(({ id }) => id));
    const defaults = ctx.get('agentDefaultModel');
    const parent = defaults?.currentSelection?.();
    if (!parent?.provider || !parent.model || !ids.has(parent.provider))
        unavailable('default-unverified', 'the deployment default is unknown or unregistered');
    if (!ids.has(policy.reviewer.provider))
        unavailable('reviewer-unregistered', 'the selected reviewer provider is not registered');
    const parentProvider = parent.provider;
    const coverage = alpha4Coverage(ctx);
    verifyNative('adapter-unverified', () => {
        coverage.assertParentTransport(parentProvider);
        coverage.assertReviewer(policy.reviewer.provider);
        for (const id of ids) {
            // The researched Codex subscription route may supply children, not proof of an API
            // parent/reviewer. All parent/reviewer roles are checked separately, even for this id.
            if (id !== 'openai-codex' && id !== parentProvider)
                coverage.assertParentTransport(id);
        }
    });
    for (const agent of ctx.agents.list()) {
        if (agent.session.header.origin === 'subagent')
            continue;
        if (agent.status !== 'idle')
            unavailable('roots-not-idle', 'a root session is not idle; wait for it before enabling');
        const selection = agent.model.current();
        if (!selection?.provider || !selection.model || !ids.has(selection.provider))
            unavailable('root-route-unverified', 'a live root has no verifiable selected route');
        verifyNative('root-runtime-unverified', () => coverage.assertCaller(agent, selection.provider));
    }
}
/** alpha.4 Settings CAS -> ConfigEditor.edit -> owning Fiber.resolveConfig, before the YAML
 * write. Do not throw on initial mount: the Settings entry is itself the recovery path. */
export function installReviewedReadiness(ctx) {
    ctx.on('internal/config', (fiber, next) => {
        const candidate = next();
        if (fiber === ctx.fiber)
            readRoutingConfig(candidate);
        return candidate;
    }, { prepend: true });
}
//# sourceMappingURL=reviewed-readiness.js.map