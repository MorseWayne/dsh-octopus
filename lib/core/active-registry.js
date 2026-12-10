import { scenarioRule } from "./scenario-routing.js";
import { BUILTIN_LIST } from "./categories.js";
import { parseRoutingConfig } from "./routing-policy.js";
import { compareCategoryIds, fingerprintNormalized } from "./routing-fingerprint.js";
import { sha256 } from "./sha256.js";
function freeze(value) {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        for (const nested of Object.values(value))
            freeze(nested);
        Object.freeze(value);
    }
    return value;
}
/** Freezing a Map does not freeze its entries. Never expose the mutable backing Map. */
function indexById(entries) {
    const map = new Map(entries.map(entry => [entry.id, entry]));
    const view = Object.freeze({
        size: map.size,
        get: map.get.bind(map), has: map.has.bind(map), entries: map.entries.bind(map),
        keys: map.keys.bind(map), values: map.values.bind(map), [Symbol.iterator]: map[Symbol.iterator].bind(map),
        forEach(callback, thisArg) {
            map.forEach((value, key) => Reflect.apply(callback, thisArg, [value, key, view]));
        },
    });
    return view;
}
export function resolveActiveRegistry(input) {
    const config = freeze(parseRoutingConfig(input));
    const entries = [];
    const routing = (binding) => (binding === undefined || binding.mode === 'default'
        ? { bindingSource: 'default', effectiveTarget: config.defaultTarget }
        : { bindingSource: 'category', effectiveTarget: binding });
    for (const { id, group, en, zh, proactive, defaultEnabled } of BUILTIN_LIST) {
        const entry = config.builtins[id];
        if (!(entry?.enabled ?? defaultEnabled))
            continue;
        entries.push(Object.freeze({
            id, origin: 'builtin', group, nameEn: en.name, nameZh: zh.name, purposeEn: en.purpose, purposeZh: zh.purpose,
            shortPurposeEn: en.shortPurpose, avoidEn: en.avoid, deliverableCheckEn: en.deliverableCheck, proactive,
            ...routing(entry?.binding),
        }));
    }
    for (const entry of [...config.custom].sort(compareCategoryIds)) {
        if (!entry.enabled)
            continue;
        const points = [...entry.purpose];
        entries.push(Object.freeze({
            id: entry.id, origin: 'custom', group: 'custom', nameEn: entry.name, nameZh: entry.name,
            purposeEn: entry.purpose, purposeZh: entry.purpose,
            shortPurposeEn: points.length > 40 ? `${points.slice(0, 39).join('')}…` : entry.purpose,
            ...(entry.avoid === undefined ? {} : { avoidEn: entry.avoid }), proactive: entry.proactive,
            ...routing(entry.binding),
        }));
    }
    return Object.freeze({ config, configDigest: sha256(fingerprintNormalized(config)), entries: Object.freeze(entries), byId: indexById(entries) });
}
/** A legacy category-level inherit pins the parent tuple; default-level inherit leaves choice open. */
export function usesCandidatePool(category, reviewed) {
    return reviewed.useAutomaticPool === true || (category.bindingSource === 'default' && category.effectiveTarget.mode === 'inherit');
}
/**
 * Mode A coexistence:
 * - When smart routing is enabled, categories that follow default (no per-category lock) are
 *   routed by the smart pool + required reviewer, while categories with an explicit per-category
 *   fixed preference honor their fixed binding directly.
 * - Legacy required review keeps its previous pool rules.
 */
export function usesSmartPool(category, config) {
    if (config.smart)
        return category.bindingSource === 'default';
    if (config.reviewed)
        return usesCandidatePool(category, config.reviewed);
    return false;
}
/** A legacy smart pool leaves the default route open; explicit category bindings still apply. */
export function legacyScenarioTarget(category, config) {
    if (category.bindingSource === 'default' && (config.smart || config.reviewed?.useAutomaticPool))
        return undefined;
    return category.effectiveTarget;
}
export function requiredGrantPairs(registry) {
    const pairs = new Map();
    const add = ({ provider, model }) => pairs.set(JSON.stringify([provider, model]), { provider, model });
    for (const category of registry.entries) {
        const rule = scenarioRule(registry.config.scenarioRoutes, category.id);
        if (rule?.primary || rule?.fallback) {
            for (const endpoint of [rule.primary, rule.fallback])
                if (endpoint?.channel === 'dsh')
                    add(endpoint);
        }
        else {
            const target = legacyScenarioTarget(category, registry.config);
            if (target?.mode === 'explicit')
                add(target);
        }
    }
    return [...pairs.values()];
}
export function resolveActiveCategory(registry, id) {
    return typeof id === 'string' ? registry.byId.get(id) : undefined;
}
//# sourceMappingURL=active-registry.js.map