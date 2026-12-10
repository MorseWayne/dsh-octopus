import { isCandidateEffort } from "./routing-policy.js";
import { atlasForRoute } from "./capability-atlas.js";
import { benchmarkForModel, MODEL_BENCHMARKS, MODEL_EVIDENCE, } from "./model-evidence.js";
import { rankCandidates } from "./reviewed-routing.js";
/**
 * Resolves smart-routing cards for a live (provider, model) route across its advertised efforts.
 * Exact route-specific cards in `base` win first (preserving channel context caps and overrides).
 * Otherwise, documented product specs and verified public model-level benchmarks for the exact
 * (canonicalModel, effort) pair are shared across subscription channels—never copying scores
 * across different efforts, never fabricating local delivery cost/time, and never bypassing
 * session authorization or live capability checks.
 */
export function smartCardsForRoute(provider, model, efforts, base = MODEL_EVIDENCE, benchmarks = MODEL_BENCHMARKS) {
    const spec = atlasForRoute(provider, model);
    const local = base.filter(c => c.provider === provider && c.model === model);
    if (efforts.length > 128 || spec?.stage === 'historical')
        return [];
    const bridgeCap = local.reduce((limit, c) => (c.contextTokens === null ? limit : Math.min(limit ?? Infinity, c.contextTokens)), null);
    return [...new Set(efforts.filter(isCandidateEffort))].flatMap(effort => {
        const exact = local.find(c => c.effort === effort && !c.retired);
        if (exact)
            return [exact];
        if (!spec)
            return [];
        const pub = benchmarkForModel(spec.id, effort, benchmarks);
        if (pub) {
            return [{
                    provider,
                    model,
                    effort,
                    strengths: [...new Set([...spec.tasks, ...pub.strengths])],
                    evidence: 'benchmark',
                    summary: pub.summary,
                    imageInput: null,
                    contextTokens: bridgeCap ?? spec.context,
                    costUsdPerTask: null,
                    durationSeconds: null,
                    benchmark: pub.benchmark,
                }];
        }
        return [{
                provider,
                model,
                effort,
                strengths: spec.tasks,
                evidence: 'local-policy',
                summary: spec.notes?.en ?? 'Documented product capabilities; this route and effort have no matching benchmark.',
                imageInput: null,
                contextTokens: bridgeCap ?? spec.context,
                costUsdPerTask: null,
                durationSeconds: null,
            }];
    });
}
const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Strict mode is unchanged. Best effort first uses the established measured ranking. If no
 * measured software nominee exists, permit only a documented task match with no contradictory
 * measurement. Never turn an absent score into a number or bypass a price/time/score ceiling. */
export const rankSmartCandidates = rankCandidates;
//# sourceMappingURL=smart-evidence.js.map