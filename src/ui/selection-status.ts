import { resolveActiveRegistry } from '../core/active-registry.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';

// Count only enabled categories. A stored override on a disabled category is not an active rule.
export function describeSelection(config: RoutingConfig) {
  const { entries } = resolveActiveRegistry(config);
  const categoryCount = entries.filter(e => e.bindingSource === 'category').length;
  const fixedCount = entries.filter(e => e.bindingSource === 'category' || e.effectiveTarget.mode === 'explicit').length;
  const legacyAutomatic = config.reviewed?.useAutomaticPool === true;
  if (config.smart) {
    return {
      mode: config.smart.reviewer ? 'selectionSmartReviewed' : 'selectionSmart',
      bindings: categoryCount ? 'fixedCount' : 'fixedInactive',
      count: categoryCount,
    } as const;
  }
  const mode = legacyAutomatic ? 'selectionAutomatic' : config.reviewed ? 'selectionReviewed'
    : !entries.length ? 'selectionNone' : fixedCount ? 'selectionFixed' : 'selectionDefault';
  const bindings = !fixedCount ? 'fixedInactive' : legacyAutomatic ? 'fixedDormant' : 'fixedCount';
  return { mode, bindings, count: fixedCount } as const;
}
