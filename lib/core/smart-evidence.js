import { isCandidateEffort } from "./routing-policy.js";
import { atlasForRoute } from "./capability-atlas.js";
import { MODEL_EVIDENCE } from "./model-evidence.js";
import { rankCandidates, tupleKey } from "./reviewed-routing.js";
/** Product documentation is portable only across explicitly mapped routes. Measurements are not. */
export function smartCardsForRoute(provider, model, efforts, base = MODEL_EVIDENCE) {
    const spec = atlasForRoute(provider, model), local = base.filter(c => c.provider === provider && c.model === model);
    if (efforts.length > 128 || spec?.stage === 'historical')
        return [];
    return [...new Set(efforts.filter(isCandidateEffort))].flatMap(effort => {
        const exact = local.find(c => c.effort === effort && !c.retired);
        if (exact)
            return [exact];
        if (!spec)
            return [];
        const bridgeCap = local.reduce((limit, c) => c.contextTokens === null ? limit : Math.min(limit ?? Infinity, c.contextTokens), null);
        return [{ provider, model, effort, strengths: spec.tasks, evidence: 'local-policy', summary: spec.notes?.en ?? 'Documented product capabilities; this route and effort have no matching benchmark.',
                imageInput: null, contextTokens: bridgeCap ?? spec.context, costUsdPerTask: null, durationSeconds: null }];
    });
}
/** Strict mode is unchanged. Best effort first uses the established measured ranking. If no
 * measured software nominee exists, permit only a documented task match with no contradictory
 * measurement. Never turn an absent score into a number or bypass a price/time/score ceiling. */
export function rankSmartCandidates(cards, caps, policy, category, scenario) {
    const measured = rankCandidates(cards, caps, policy, category, scenario);
    const effortOrder = (e) => { const n = ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(e); return n < 0 ? 9 : (scenario.depth === 'complex' ? 4 - n : n); };
    function effortTies(candidates) {
        // Only break genuinely equivalent alternatives within a model, not explicit measurements/rankings.
        return candidates.map(c => ({ ...c })).sort((a, b) => a.card.model === b.card.model && a.card.provider === b.card.provider && a.fit === b.fit && a.cost === b.cost && a.seconds === b.seconds
            ? effortOrder(a.card.effort) - effortOrder(b.card.effort) : 0).map((c, i) => ({ ...c, token: `c${i + 1}` }));
    }
    if (measured.length)
        return effortTies(measured);
    if (!['repository-code', 'terminal'].includes(scenario.workload) || policy.minTaskBenchmarkPct !== undefined)
        return [];
    return effortTies(cards.filter(c => {
        const cap = caps.get(tupleKey(c));
        const spec = atlasForRoute(c.provider, c.model);
        const score = scenario.workload === 'terminal' ? c.benchmark?.terminalPct : c.benchmark?.codingPct;
        return spec && spec.stage !== 'historical' && !c.retired && score == null && c.strengths.includes(category) && cap?.efforts.includes(c.effort)
            && (!scenario.image || cap.image && c.imageInput !== false) && (scenario.minContextTokens === 0 || cap.contextTokens !== null && cap.contextTokens >= scenario.minContextTokens && (c.contextTokens === null || c.contextTokens >= scenario.minContextTokens))
            && (policy.maxEstimatedUsd === undefined || c.costUsdPerTask !== null && c.costUsdPerTask <= policy.maxEstimatedUsd)
            && (policy.maxEstimatedSeconds === undefined || c.durationSeconds !== null && c.durationSeconds <= policy.maxEstimatedSeconds);
    }).sort((a, b) => tupleKey(a).localeCompare(tupleKey(b), 'en')).map(card => ({ card, priority: policy.priority, token: '', fit: 0, cost: card.costUsdPerTask, seconds: card.durationSeconds })));
}
//# sourceMappingURL=smart-evidence.js.map