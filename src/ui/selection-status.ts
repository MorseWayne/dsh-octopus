import { resolveActiveRegistry } from '../core/active-registry.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';

// Count only enabled categories. A stored override on a disabled category is not an active rule.
export function describeSelection(config: RoutingConfig) {
  const { entries } = resolveActiveRegistry(config);
  const count = entries.filter(e => e.bindingSource === 'category' || e.effectiveTarget.mode === 'explicit').length;
  const automatic = config.smart !== undefined || config.reviewed?.useAutomaticPool === true;
  const mode = config.smart ? (config.smart.reviewer ? 'selectionSmartReviewed' : 'selectionSmart')
    : automatic ? 'selectionAutomatic' : config.reviewed ? 'selectionReviewed'
      : !entries.length ? 'selectionNone' : count ? 'selectionFixed' : 'selectionDefault';
  const bindings = !count ? 'fixedInactive' : automatic ? 'fixedDormant' : 'fixedCount';
  return {mode, bindings, count} as const;
}
