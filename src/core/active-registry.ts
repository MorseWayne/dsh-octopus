import { BUILTIN_LIST } from './categories.ts';
import type { BuiltinGroupId } from './categories.ts';
import { resolveRoutingConfig } from './routing-policy.ts';
import type { RoutingConfig } from './routing-policy.ts';
import { compareCategoryIds, fingerprintNormalized } from './routing-fingerprint.ts';
import { scenarioRule } from './scenario-routing.ts';
import { sha256 } from './sha256.ts';

export interface ActiveCategory {
  readonly id: string;
  readonly origin: 'builtin' | 'custom';
  readonly group: BuiltinGroupId | 'custom';
  readonly nameEn: string;
  readonly nameZh: string;
  readonly purposeEn: string;
  readonly purposeZh: string;
  readonly shortPurposeEn: string;
  readonly avoidEn?: string;
  readonly deliverableCheckEn?: string;
  readonly proactive: boolean;
}
export interface ActiveRegistry {
  readonly config: RoutingConfig;
  readonly configDigest: string;
  readonly entries: readonly ActiveCategory[];
  readonly byId: ReadonlyMap<string, ActiveCategory>;
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

/** Freezing a Map does not freeze its entries. Never expose the mutable backing Map. */
function indexById(entries: readonly ActiveCategory[]): ReadonlyMap<string, ActiveCategory> {
  const map = new Map(entries.map(entry => [entry.id, entry] as const));
  const view: ReadonlyMap<string, ActiveCategory> = Object.freeze({
    size: map.size,
    get: map.get.bind(map), has: map.has.bind(map), entries: map.entries.bind(map),
    keys: map.keys.bind(map), values: map.values.bind(map), [Symbol.iterator]: map[Symbol.iterator].bind(map),
    forEach(callback: (value: ActiveCategory, key: string, map: ReadonlyMap<string, ActiveCategory>) => void, thisArg?: unknown) {
      map.forEach((value, key) => Reflect.apply(callback, thisArg, [value, key, view]));
    },
  });
  return view;
}

const frozenRegistryCache = new WeakMap<object, ActiveRegistry>();

export function resolveActiveRegistry(input: unknown): ActiveRegistry {
  if (input !== null && typeof input === 'object' && Object.isFrozen(input)) {
    const cached = frozenRegistryCache.get(input);
    if (cached) return cached;
  }
  const config = freeze(resolveRoutingConfig(input));
  const entries: ActiveCategory[] = [];
  for (const { id, group, en, zh, proactive, defaultEnabled } of BUILTIN_LIST) {
    const entry = config.builtins[id];
    if (!(entry?.enabled ?? defaultEnabled)) continue;
    entries.push(Object.freeze({
      id, origin: 'builtin', group, nameEn: en.name, nameZh: zh.name, purposeEn: en.purpose, purposeZh: zh.purpose,
      shortPurposeEn: en.shortPurpose, avoidEn: en.avoid, deliverableCheckEn: en.deliverableCheck, proactive,
    }));
  }
  for (const entry of [...config.custom].sort(compareCategoryIds)) {
    if (!entry.enabled) continue;
    const points = [...entry.purpose];
    entries.push(Object.freeze({
      id: entry.id, origin: 'custom', group: 'custom', nameEn: entry.name, nameZh: entry.name,
      purposeEn: entry.purpose, purposeZh: entry.purpose,
      shortPurposeEn: points.length > 40 ? `${points.slice(0, 39).join('')}…` : entry.purpose,
      ...(entry.avoid === undefined ? {} : { avoidEn: entry.avoid }), proactive: entry.proactive,
    }));
  }
  const registry = Object.freeze({ config, configDigest: sha256(fingerprintNormalized(config)), entries: Object.freeze(entries), byId: indexById(entries) });
  if (input !== null && typeof input === 'object' && Object.isFrozen(input)) {
    frozenRegistryCache.set(input, registry);
  }
  return registry;
}

export const DEFAULT_FALLBACK_CATEGORY_ID = 'unspecified';

export function resolveDefaultCategoryId(registry: ActiveRegistry): string {
  const routes = registry.config.scenarioRoutes;
  const usable = (id: string) => registry.byId.has(id) && !scenarioRule(routes, id)?.needsLocalTarget;
  if (usable(DEFAULT_FALLBACK_CATEGORY_ID)) return DEFAULT_FALLBACK_CATEGORY_ID;
  return registry.entries.find(e => !scenarioRule(routes, e.id)?.needsLocalTarget)?.id
    ?? (registry.byId.has(DEFAULT_FALLBACK_CATEGORY_ID) ? DEFAULT_FALLBACK_CATEGORY_ID : registry.entries[0]?.id ?? '');
}

export function resolveActiveCategory(registry: ActiveRegistry, id: unknown): ActiveCategory | undefined {
  return typeof id === 'string' ? registry.byId.get(id) : undefined;
}
