import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
import type { RoutingConfig } from '../../core/routing-policy.ts';
import { readRoutingConfig } from './config.ts';
import type { Config } from './config.ts';
import { rc5Coverage } from './reviewed-coverage.ts';

function targets(config: RoutingConfig) {
  return resolveActiveRegistry(config).entries.map(({ id, bindingSource, effectiveTarget }) => [id, bindingSource, effectiveTarget]);
}

/** Only widen/change reviewed routing after a new host check. A profile that drifted to
 * ACP must still be able to disable review, remove only the automatic pool, or edit unrelated settings. */
export function needsReviewedReadiness(before: RoutingConfig | undefined, after: RoutingConfig): boolean {
  if (!after.reviewed) return false;
  if (!before?.reviewed) return true;
  const { useAutomaticPool: oldPool, ...oldReview } = before.reviewed;
  const { useAutomaticPool: newPool, ...newReview } = after.reviewed;
  return (newPool === true && oldPool !== true) || !isDeepStrictEqual(oldReview, newReview)
    || !isDeepStrictEqual(targets(before), targets(after));
}

function unavailable(reason: string): never {
  throw new Error(`Reviewed routing cannot be enabled: ${reason}. Keep rule-based routing or use a separate native API profile.`);
}

/** A synchronous *transport* precondition, not model availability, a grant, or a promise
 * about future sessions. Never calls adapter methods or reads credentials/session contents. */
export function assertReviewedReadiness(ctx: Context, policy: NonNullable<RoutingConfig['reviewed']>): void {
  const providers = ctx.llm.listProviders(); // Complete live registrations, including zero-model routes hidden in the GUI.
  const ids = new Set(providers.map(({ id }) => id));
  const defaults = ctx.get('agentDefaultModel') as { currentSelection?(): { provider?: string; model?: string } } | undefined;
  const parent = defaults?.currentSelection?.();
  if (!parent?.provider || !parent.model || !ids.has(parent.provider)) unavailable('the deployment default is unknown or unregistered');
  if (!ids.has(policy.reviewer.provider)) unavailable('the selected reviewer provider is not registered');

  const coverage = rc5Coverage(ctx);
  coverage.assertParentTransport(parent.provider);
  coverage.assertReviewer(policy.reviewer.provider);
  for (const id of ids) {
    // The researched Codex subscription route may supply children, not proof of an API
    // parent/reviewer. All parent/reviewer roles are checked separately, even for this id.
    if (id !== 'openai-codex' && id !== parent.provider) coverage.assertParentTransport(id);
  }
  for (const agent of ctx.agents.list()) {
    if (agent.session.header.origin === 'subagent') continue;
    if (agent.status !== 'idle') unavailable('a root session is not idle; wait for it before enabling');
    const selection = agent.model.current();
    if (!selection?.provider || !selection.model || !ids.has(selection.provider)) unavailable('a live root has no verifiable selected route');
    coverage.assertCaller(agent, selection.provider);
  }
}

/** rc.5 Settings CAS -> ConfigEditor.edit -> owning Fiber.resolveConfig, before the YAML
 * write. Do not throw on initial mount: the Settings entry is itself the recovery path. */
export function installReviewedReadiness(ctx: Context): void {
  ctx.on('internal/config', (fiber, next) => {
    const candidate = next();
    if (fiber === ctx.fiber) {
      const after = readRoutingConfig(candidate as Config);
      if (after.reviewed) {
        const previous = fiber.effectiveConfig as Config | undefined;
        if (needsReviewedReadiness(previous && readRoutingConfig(previous), after)) assertReviewedReadiness(ctx, after.reviewed);
      }
    }
    return candidate;
  }, { prepend: true });
}
