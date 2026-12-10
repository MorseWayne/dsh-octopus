import Schema from '@deepseek-ai/schemastery';
import { createDefaultRoutingConfig, parseRoutingConfig } from "../../core/routing-policy.js";
const text = () => Schema.string().pattern(/\S/);
// Keep routing volatile and without a schema default: absence selects the new-install
// preset; any present V3 object uses its own per-category compatibility defaults.
export const Config = Schema.object({
    routing: Schema.any().volatile(), stateDir: text(), agyAcp: Schema.dict(Schema.any()),
    localAgentExecution: Schema.object({
        maxConcurrentPerSession: Schema.natural().min(1).default(10),
        wakeOnResult: Schema.boolean().default(true),
    }),
});
export function readRoutingConfig(config) {
    const raw = config.routing.get();
    const parsed = raw === undefined ? createDefaultRoutingConfig() : parseRoutingConfig(raw);
    const { reviewed, smart, preference, candidatePool, ...current } = parsed;
    const usedAutomaticPool = !!smart || reviewed?.useAutomaticPool === true ||
        (reviewed !== undefined && current.defaultTarget.mode === 'inherit');
    return usedAutomaticPool ? { ...current, smart: { mode: 'best-effort' } } : current;
}
// T8: replace this Cordis-internal hook when the Host offers public pre-save validation.
export function installConfigValidation(ctx) {
    ctx.on('internal/config', (fiber, next) => {
        const candidate = next();
        if (fiber === ctx.fiber)
            readRoutingConfig(candidate);
        return candidate;
    }, { prepend: true });
}
//# sourceMappingURL=config.js.map