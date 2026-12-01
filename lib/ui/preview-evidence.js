import { MODEL_EVIDENCE } from "../core/model-evidence.js";
import { rankCandidates, tupleKey } from "../core/reviewed-routing.js";
import { isAllowedModelArray } from "./model-grants.js";
export function catalogStatus(c, catalog, ready) {
    if (c.retired)
        return 'personalUnavailable';
    const group = catalog.get(c.provider);
    if (!ready || group?.failed)
        return 'notVerified';
    const model = group?.models.get(c.model)?.model;
    if (!model)
        return 'notListed';
    return model.reasoning?.efforts.some(e => e.id === c.effort) ? 'listed' : 'effortUnknown';
}
export function grantStatus(c, g) {
    if (g.status !== 'ready' || !isAllowedModelArray(g.value?.allowedModels))
        return 'grantUnknown';
    return g.value?.enabled && g.value.allowedModels.some(r => r.model === c.model && r.provider === c.provider) ? 'profileListed' : 'profileMissing';
}
export const samples = {
    fix: { category: 'quick', workload: 'repository-code', depth: 'routine', focus: 'debugging' }, complex: { category: 'deep', workload: 'repository-code', depth: 'complex', focus: 'cross-module' },
    terminal: { category: 'verification-automation', workload: 'terminal', depth: 'routine', focus: 'verification' }, prose: { category: 'writing', workload: 'prose', depth: 'routine', focus: 'explanation' },
};
// Example of a future automatic pool; never a session authorization check. No transports.
export function previewSample(sample, priority, catalog, ready, grants, policy) {
    const { category, ...attrs } = samples[sample];
    const scenario = { ...attrs, image: false, minContextTokens: 0 };
    const caps = new Map();
    const rows = MODEL_EVIDENCE.map(card => {
        const status = catalogStatus(card, catalog, ready), grant = grantStatus(card, grants);
        if (status === 'listed' && grant === 'profileListed')
            caps.set(tupleKey(card), { image: false, contextTokens: null, efforts: [card.effort] });
        return { card, status, grant };
    });
    const options = { mode: 'required', reviewer: { provider: 'offline', model: 'offline', allowScenarioData: true }, ...policy, priority };
    const ranked = rankCandidates(MODEL_EVIDENCE, caps, options, category, scenario);
    const keys = new Set(ranked.map(r => tupleKey(r.card)));
    return { top: ranked[0]?.card, rows: rows.map(r => ({ ...r, reason: r.status !== 'listed' ? r.status : r.grant !== 'profileListed' ? r.grant : keys.has(tupleKey(r.card)) ? 'shortlisted' : rankCandidates([r.card], caps, options, category, scenario).length ? 'outsidePeers' : 'taskUnsuitable' })) };
}
//# sourceMappingURL=preview-evidence.js.map