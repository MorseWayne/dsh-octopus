import { sortedEfforts } from "../../../../core/agy-effort.js";
export function selectOption(options, key) {
    return options?.find(o => o.type === 'select' && (o.id === key || o.category === key));
}
export function values(option) {
    return option?.options?.flatMap(entry => 'value' in entry ? [entry] : entry.options) ?? [];
}
export function modelCatalog(setup) {
    const model = selectOption(setup.configOptions, 'model');
    const entries = values(model);
    const thought = selectOption(setup.configOptions, 'thought_level');
    const currentEfforts = sortedEfforts(values(thought).map(o => o.value));
    const routes = new Map();
    const catalog = new Map();
    const names = new Set();
    function add(id, label, route, efforts = []) {
        if (!id.trim() || routes.has(id))
            return;
        const name = label.trim() || id;
        catalog.set(id, { value: id, name: names.has(name) ? `${name} (${id})` : name, efforts: [...efforts],
            ...(route.kind === 'config' && route.effort ? { variantOf: route.value } : {}),
        });
        names.add(name);
        routes.set(id, route);
    }
    for (const { value, name } of entries) {
        add(value, name, { kind: 'config', value }, value === model?.currentValue ? currentEfforts : []);
    }
    for (const { modelId, name } of setup.models?.availableModels ?? []) {
        if (routes.has(modelId))
            continue;
        // Only interpret a suffix when the agent also advertised the exact base selector.
        const match = /^(.*)-(low|medium|high|xhigh|max)$/.exec(modelId);
        const base = match && catalog.get(match[1]);
        if (match && base && entries.some(e => e.value === base.value)) {
            const effort = match[2];
            if (!base.efforts.includes(effort))
                base.efforts.push(effort);
            add(modelId, name, { kind: 'config', value: base.value, effort }, [effort]);
        }
        else {
            add(modelId, name, { kind: 'legacy', value: modelId });
        }
    }
    for (const m of catalog.values()) {
        m.efforts = sortedEfforts(m.efforts);
        if (m.value === model?.currentValue && thought && m.efforts.includes(thought.currentValue))
            m.nativeEffort = thought.currentValue;
    }
    return {
        models: [...catalog.values()],
        routes,
        complete: Boolean(setup.models?.availableModels?.length),
        currentModel: model?.currentValue,
        hasThoughtLevels: currentEfforts.length > 0,
    };
}
/** Only a full snapshot can remove models or replace known routes. */
export function mergeModelCatalog(previous, next) {
    const nextModels = new Map(next.models.map(m => [m.value, m]));
    const oldModels = new Map(previous.models.map(m => [m.value, m]));
    const newModels = next.complete ? [] : next.models.filter(m => !oldModels.has(m.value));
    const routes = next.complete ? next.routes : new Map([...previous.routes, ...newModels.map(m => [m.value, next.routes.get(m.value)])]);
    const models = (next.complete ? next.models : previous.models).map(model => {
        if (next.complete) {
            const old = oldModels.get(model.value);
            if (model.value !== next.currentModel && !model.variantOf && routes.get(model.value)?.kind === 'config' &&
                previous.routes.get(model.value)?.kind === 'config' && old?.efforts.length && !old.variantOf) {
                const efforts = model.efforts.length ? model.efforts : old.efforts;
                if (old.nativeEffort && efforts.includes(old.nativeEffort)) {
                    return { ...model, efforts, nativeEffort: old.nativeEffort };
                }
                return { ...model, efforts };
            }
            return model;
        }
        const observed = nextModels.get(model.value);
        if (!observed)
            return model;
        const route = routes.get(model.value);
        if (model.value !== next.currentModel || !next.hasThoughtLevels || route?.kind !== 'config' || route.effort) {
            return { ...model, name: observed.name };
        }
        // New thought levels describe the selected base only. Keep any independently advertised fixed levels.
        const fixedEfforts = [...routes.values()].flatMap(r => r.kind === 'config' && r.value === model.value && r.effort ? [r.effort] : []);
        return { ...observed, efforts: sortedEfforts([...observed.efforts, ...fixedEfforts]) };
    });
    return { models: [...models, ...newModels], routes };
}
//# sourceMappingURL=model-catalog.js.map