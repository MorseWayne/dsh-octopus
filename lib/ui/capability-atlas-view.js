import { BUILTIN_IDS, BUILTINS, isBuiltinId } from "../core/categories.js";
import { ATLAS_FAMILIES, SUBSCRIPTION_PLANS, } from "../core/capability-atlas.js";
export const DEFAULT_ATLAS_FILTERS = Object.freeze({
    family: 'all',
    subscription: 'all',
    task: 'all',
    imageOnly: false,
});
/**
 * Strictly checks one exact (provider, model) route against the live catalog.
 * Never borrows a matching model ID from a different provider.
 */
export function resolveRouteStatus(route, catalog, ready) {
    if (!ready) {
        return {
            provider: route.provider,
            model: route.model,
            status: 'unverified',
            reason: 'catalogNotReady',
            advertisedEfforts: [],
        };
    }
    const provider = catalog.get(route.provider);
    if (!provider) {
        return {
            provider: route.provider,
            model: route.model,
            status: 'notConnected',
            reason: 'providerNotListed',
            advertisedEfforts: [],
        };
    }
    if (provider.failed) {
        return {
            provider: route.provider,
            model: route.model,
            status: 'unverified',
            reason: 'providerFailed',
            providerName: provider.name,
            advertisedEfforts: [],
        };
    }
    const indexed = provider.models.get(route.model);
    if (!indexed) {
        return {
            provider: route.provider,
            model: route.model,
            status: 'notConnected',
            reason: 'modelNotListed',
            providerName: provider.name,
            advertisedEfforts: [],
        };
    }
    const advertisedEfforts = indexed.model.reasoning?.efforts.map(e => e.id) ?? [];
    return {
        provider: route.provider,
        model: route.model,
        status: 'connected',
        reason: 'listed',
        providerName: provider.name,
        liveName: indexed.model.name,
        advertisedEfforts,
    };
}
/**
 * Evaluates a model's host connection status from its explicit routes plus any custom
 * connected provider in the live catalog that lists the exact canonical model ID or
 * documented exact alias (never substring/prefix matching).
 * Never infers retirement from absence, and never overrides live availability with stage.
 */
export function resolveModelConnection(model, catalog, ready) {
    const seen = new Set();
    const connectedRoutes = [];
    const unverifiedRoutes = [];
    const notConnectedRoutes = [];
    for (const route of model.routes) {
        const key = JSON.stringify([route.provider, route.model]);
        if (seen.has(key))
            continue;
        seen.add(key);
        const evaluation = resolveRouteStatus(route, catalog, ready);
        if (evaluation.status === 'connected')
            connectedRoutes.push(evaluation);
        else if (evaluation.status === 'unverified')
            unverifiedRoutes.push(evaluation);
        else
            notConnectedRoutes.push(evaluation);
    }
    const noMappedRoutes = seen.size === 0;
    if (ready && !noMappedRoutes && model.id) {
        const exactIds = [model.id, ...(model.aliases ?? [])];
        for (const provider of catalog.values()) {
            if (provider.failed)
                continue;
            for (const candidateId of exactIds) {
                const key = JSON.stringify([provider.id, candidateId]);
                if (seen.has(key))
                    continue;
                const indexed = provider.models.get(candidateId);
                if (!indexed)
                    continue;
                seen.add(key);
                connectedRoutes.push({
                    provider: provider.id,
                    model: candidateId,
                    status: 'connected',
                    reason: 'listed',
                    providerName: provider.name,
                    liveName: indexed.model.name,
                    advertisedEfforts: indexed.model.reasoning?.efforts.map(e => e.id) ?? [],
                    discovered: true,
                });
            }
        }
    }
    const status = !ready
        ? 'unverified'
        : connectedRoutes.length > 0
            ? 'connected'
            : unverifiedRoutes.length > 0
                ? 'unverified'
                : 'notConnected';
    return {
        status,
        routes: [...connectedRoutes, ...unverifiedRoutes, ...notConnectedRoutes],
        connectedRoutes,
        unverifiedRoutes,
        notConnectedRoutes,
        noMappedRoutes,
    };
}
export function failedMappedProviders(models, catalog, ready) {
    if (!ready)
        return [];
    const mappedIds = new Set();
    for (const model of models) {
        for (const route of model.routes)
            mappedIds.add(route.provider);
    }
    const names = [];
    for (const provider of catalog.values()) {
        if (provider.failed && mappedIds.has(provider.id)) {
            names.push(provider.name || provider.id);
        }
    }
    return names;
}
export function summarizeConnectionCounts(models, catalog, ready) {
    let connected = 0;
    let unverified = 0;
    let notConnected = 0;
    for (const model of models) {
        const status = resolveModelConnection(model, catalog, ready).status;
        if (status === 'connected')
            connected++;
        else if (status === 'unverified')
            unverified++;
        else
            notConnected++;
    }
    return { connected, unverified, notConnected };
}
export function filterAtlasModels(models, filters) {
    const subscription = filters.subscription ?? 'all';
    return models.filter(model => {
        if (filters.family !== 'all' && model.family !== filters.family)
            return false;
        if (subscription !== 'all' && !model.subscriptions?.includes(subscription))
            return false;
        if (filters.task !== 'all' && !model.tasks.includes(filters.task))
            return false;
        // Strictly require documented image === true; never treat null (unknown) or false as image-capable.
        if (filters.imageOnly && model.image !== true)
            return false;
        return true;
    });
}
export function isFilterActive(filters) {
    return filters.family !== 'all'
        || (filters.subscription !== undefined && filters.subscription !== 'all')
        || filters.task !== 'all'
        || filters.imageOnly;
}
export function availableAtlasFamilies(models) {
    const present = new Set();
    for (const model of models)
        present.add(model.family);
    const ordered = [];
    for (const family of ATLAS_FAMILIES) {
        if (present.has(family)) {
            ordered.push(family);
            present.delete(family);
        }
    }
    for (const extra of present)
        ordered.push(extra);
    return ordered;
}
export function availableAtlasSubscriptions(models) {
    const present = new Set();
    for (const model of models) {
        for (const sub of model.subscriptions ?? [])
            present.add(sub);
    }
    return SUBSCRIPTION_PLANS.filter(plan => present.has(plan));
}
export function countSubscriptionsForContext(models, filters, plans) {
    const base = filterAtlasModels(models, {
        family: filters.family,
        subscription: 'all',
        task: filters.task,
        imageOnly: filters.imageOnly,
    });
    const counts = new Map();
    for (const plan of plans)
        counts.set(plan, 0);
    for (const model of base) {
        for (const plan of model.subscriptions ?? []) {
            const current = counts.get(plan);
            if (current !== undefined)
                counts.set(plan, current + 1);
        }
    }
    return counts;
}
export function availableAtlasTasks(models) {
    const present = new Set();
    for (const model of models) {
        for (const task of model.tasks)
            present.add(task);
    }
    const ordered = [];
    for (const id of BUILTIN_IDS) {
        if (present.has(id)) {
            ordered.push(id);
            present.delete(id);
        }
    }
    for (const extra of present)
        ordered.push(extra);
    return ordered;
}
export function countTasksForContext(models, filters, tasks) {
    const base = filterAtlasModels(models, {
        family: filters.family,
        subscription: filters.subscription ?? 'all',
        task: 'all',
        imageOnly: filters.imageOnly,
    });
    const counts = new Map();
    for (const task of tasks)
        counts.set(task, 0);
    for (const model of base) {
        const seen = new Set();
        for (const task of model.tasks) {
            if (seen.has(task))
                continue;
            seen.add(task);
            const current = counts.get(task);
            if (current !== undefined)
                counts.set(task, current + 1);
        }
    }
    return counts;
}
export function availableAtlasSuites(models) {
    const suites = [];
    const seen = new Set();
    for (const model of models) {
        for (const measurement of model.measurements) {
            if (measurement.suite.length > 0
                && Number.isFinite(measurement.score)
                && measurement.score >= 0
                && !seen.has(measurement.suite)) {
                seen.add(measurement.suite);
                suites.push(measurement.suite);
            }
        }
    }
    return suites;
}
/**
 * Builds a single-suite horizontal comparison.
 * - Only measurements belonging to the exact requested suite are plotted.
 * - Multiple efforts on one model remain distinct rows (never averaged).
 * - Models lacking a valid measurement in this suite are placed in `unmeasured`
 *   and are never zero-filled or converted into bars.
 */
export function buildSuiteComparison(models, suite) {
    const rawRows = [];
    const unmeasured = [];
    for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
        const model = models[modelIndex];
        let matchedCount = 0;
        for (let effortIndex = 0; effortIndex < model.measurements.length; effortIndex++) {
            const m = model.measurements[effortIndex];
            if (m.suite !== suite)
                continue;
            if (!Number.isFinite(m.score) || m.score < 0)
                continue;
            matchedCount++;
            rawRows.push({
                model,
                modelIndex,
                effortIndex,
                effort: m.effort,
                score: m.score,
                source: m.source,
            });
        }
        if (matchedCount === 0)
            unmeasured.push(model);
    }
    const maxScore = rawRows.reduce((max, row) => Math.max(max, row.score), 0);
    const scaleMax = maxScore <= 100 ? 100 : maxScore;
    rawRows.sort((a, b) => (b.score - a.score
        || a.modelIndex - b.modelIndex
        || a.effortIndex - b.effortIndex));
    const measured = rawRows.map(row => ({
        model: row.model,
        effort: row.effort,
        score: row.score,
        barPct: scaleMax > 0 ? Math.min(100, Math.max(0, (row.score / scaleMax) * 100)) : 0,
        source: row.source,
    }));
    return { suite, scaleMax, measured, unmeasured };
}
export function groupModelMeasurements(model) {
    const groups = new Map();
    for (const m of model.measurements) {
        if (!m.suite || !Number.isFinite(m.score) || m.score < 0)
            continue;
        let list = groups.get(m.suite);
        if (!list) {
            list = [];
            groups.set(m.suite, list);
        }
        list.push({ effort: m.effort, score: m.score, source: m.source });
    }
    return [...groups.entries()].map(([suite, entries]) => ({ suite, entries }));
}
/**
 * Separates verified product reasoning efforts from efforts that merely have
 * public benchmark measurements.
 * - Never promotes benchmarked efforts into product support.
 * - Never substitutes live host-route advertised efforts into product specs.
 * - Preserves empty `efforts` without `effortStatus: 'unverified'` as verified
 *   "no named levels" (e.g. Gemini 2.5 thinking-budget models).
 */
export function resolveEffortProfile(model) {
    const benchmarkedEfforts = [];
    const seenBench = new Set();
    for (const m of model.measurements) {
        if (!m.suite || !Number.isFinite(m.score) || m.score < 0)
            continue;
        const effort = m.effort.trim();
        if (!effort || seenBench.has(effort))
            continue;
        seenBench.add(effort);
        benchmarkedEfforts.push(effort);
    }
    if (model.effortStatus === 'unverified') {
        return {
            productKind: 'unverified',
            productEfforts: [],
            benchmarkedEfforts,
        };
    }
    const productEfforts = [];
    const seenProduct = new Set();
    for (const raw of model.efforts) {
        const effort = raw.trim();
        if (!effort || seenProduct.has(effort))
            continue;
        seenProduct.add(effort);
        productEfforts.push(effort);
    }
    if (productEfforts.length === 0) {
        return {
            productKind: 'noneNamed',
            productEfforts: [],
            benchmarkedEfforts,
        };
    }
    return {
        productKind: 'verified',
        productEfforts,
        benchmarkedEfforts,
    };
}
export function formatContextWindow(tokens) {
    if (tokens === null || !Number.isFinite(tokens) || tokens <= 0)
        return null;
    const exact = Math.round(tokens).toLocaleString('en-US');
    let compact;
    if (tokens >= 1_000_000) {
        const m = tokens / 1_000_000;
        const rounded = tokens === 1_048_576 ? '1M'
            : Number.isInteger(m) ? `${m}M`
                : `${Number(m.toFixed(2))}M`;
        compact = rounded;
    }
    else if (tokens >= 1_000) {
        const k = tokens / 1_000;
        compact = Number.isInteger(k) ? `${k}K` : `${Number(k.toFixed(1))}K`;
    }
    else {
        compact = exact;
    }
    return { compact, exact };
}
export function formatScore(score) {
    return Number.isInteger(score) ? String(score) : String(Number(score.toFixed(2)));
}
export function safeExternalUrl(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
            return null;
        return { href: parsed.href, host: parsed.host };
    }
    catch {
        return null;
    }
}
export function formatTaskLabel(taskId, locale) {
    return isBuiltinId(taskId) ? BUILTINS[taskId][locale].name : taskId;
}
export function selectActiveModel(models, selectedId) {
    if (models.length === 0)
        return undefined;
    if (selectedId !== undefined) {
        const matched = models.find(model => model.id === selectedId);
        if (matched)
            return matched;
    }
    return models[0];
}
//# sourceMappingURL=capability-atlas-view.js.map