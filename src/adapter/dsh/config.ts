import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { DEFAULT_LOCAL_EXECUTION } from '../../core/local-agents.ts';
import { resolveRoutingSettings } from '../../core/routing-policy.ts';
import type { RoutingConfig } from '../../core/routing-policy.ts';

const text = () => Schema.string().pattern(/\S/);
// Keep the public declaration independent of Schemastery's nested cosmokit Dict.
const agyAcp: Schema<Record<string, any>> = Schema.dict(Schema.any());
// Keep routing volatile and without a schema default: absence selects the new-install
// preset; any present V3 object uses its own per-category compatibility defaults.
export const Config = Schema.object({
  routing: Schema.any().volatile(), stateDir: text(), agyAcp,
  localAgentExecution: Schema.object({
    maxConcurrentTotal: Schema.natural().default(0),
    maxConcurrentPerSession: Schema.natural().min(1).default(DEFAULT_LOCAL_EXECUTION.maxConcurrentPerSession),
    wakeOnResult: Schema.boolean().default(DEFAULT_LOCAL_EXECUTION.wakeOnResult),
  }),
});
export type Config = ReturnType<typeof Config>;

const settingsCache = new WeakMap<object, ReturnType<typeof resolveRoutingSettings>>();
let defaultSettingsCache: ReturnType<typeof resolveRoutingSettings> | undefined;

export function readRoutingSettings(config: Config) {
  const raw: unknown = config.routing.get();
  if (raw === undefined) {
    defaultSettingsCache ??= resolveRoutingSettings(undefined);
    return structuredClone(defaultSettingsCache);
  }
  if (raw !== null && typeof raw === 'object') {
    let cached = settingsCache.get(raw);
    if (!cached) {
      cached = resolveRoutingSettings(raw);
      settingsCache.set(raw, cached);
    }
    return structuredClone(cached);
  }
  return resolveRoutingSettings(raw);
}

export function readRoutingConfig(config: Config): RoutingConfig {
  return readRoutingSettings(config).config;
}

// T8: replace this Cordis-internal hook when the Host offers public pre-save validation.
export function installConfigValidation(ctx: Context): void {
  ctx.on('internal/config', (fiber, next) => {
    const candidate: unknown = next();
    if (fiber === ctx.fiber) readRoutingConfig(candidate as Config);
    return candidate;
  }, { prepend: true });
}
