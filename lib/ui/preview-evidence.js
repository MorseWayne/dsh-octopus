import { rankSmartCandidates, smartCardsForRoute } from "../core/smart-evidence.js";
import { MODEL_EVIDENCE } from "../core/model-evidence.js";
import { rankCandidates, tupleKey } from "../core/reviewed-routing.js";
import { candidateSelected } from "../core/routing-policy.js";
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
export function previewSample(sample, priority, catalog, ready, grants, policy, candidatePool, smart = false) {
    const { category, ...attrs } = samples[sample];
    const scenario = { ...attrs, image: false, minContextTokens: 0 };
    const caps = new Map();
    const pairs = new Map((candidatePool ?? []).map(c => [JSON.stringify([c.provider, c.model]), c]));
    const cards = smart ? [...pairs.values()].flatMap(({ provider, model }) => smartCardsForRoute(provider, model, catalog.get(provider)?.models.get(model)?.model.reasoning?.efforts.map(e => e.id) ?? [])) : MODEL_EVIDENCE;
    const rank = smart ? rankSmartCandidates : rankCandidates;
    const rows = cards.map(card => {
        const status = catalogStatus(card, catalog, ready), grant = grantStatus(card, grants);
        const selected = candidateSelected(candidatePool, card);
        if (selected && status === 'listed' && grant === 'profileListed')
            caps.set(tupleKey(card), { image: false, contextTokens: null, efforts: [card.effort] });
        return { card, status, grant, selected };
    });
    const options = { ...policy, priority };
    const ranked = rank(cards, caps, options, category, scenario);
    const keys = new Set(ranked.map(r => tupleKey(r.card)));
    return { top: ranked[0]?.card, rows: rows.map(({ card, status, grant, selected }) => {
            const reason = !selected ? 'notSelectedCandidate' : status !== 'listed' ? status : grant !== 'profileListed' ? grant
                : keys.has(tupleKey(card)) ? 'shortlisted' : rank([card], caps, options, category, scenario).length ? 'outsidePeers' : 'taskUnsuitable';
            return { card, status, grant, reason };
        }) };
}
//# sourceMappingURL=preview-evidence.js.map