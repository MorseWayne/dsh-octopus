import { isCandidateEffort } from './routing-policy.ts';
import { atlasForRoute } from './capability-atlas.ts';
import {
  benchmarkForModel,
  MODEL_BENCHMARKS,
  MODEL_EVIDENCE,
  type ModelEvidence,
  type PublicModelBenchmark,
} from './model-evidence.ts';
import { rankCandidates, tupleKey, type Candidate, type LiveCapability, type RankingPolicy, type Scenario } from './reviewed-routing.ts';

/**
 * Resolves smart-routing cards for a live (provider, model) route across its advertised efforts.
 * Exact route-specific cards in `base` win first (preserving channel context caps and overrides).
 * Otherwise, documented product specs and verified public model-level benchmarks for the exact
 * (canonicalModel, effort) pair are shared across subscription channels—never copying scores
 * across different efforts, never fabricating local delivery cost/time, and never bypassing
 * session authorization or live capability checks.
 */
export function smartCardsForRoute(
  provider: string,
  model: string,
  efforts: readonly string[],
  base: readonly ModelEvidence[] = MODEL_EVIDENCE,
  benchmarks: readonly PublicModelBenchmark[] = MODEL_BENCHMARKS,
): ModelEvidence[] {
  const spec = atlasForRoute(provider, model);
  const local = base.filter(c => c.provider === provider && c.model === model);
  if (efforts.length > 128 || spec?.stage === 'historical') return [];
  const bridgeCap = local.reduce<number | null>(
    (limit, c) => (c.contextTokens === null ? limit : Math.min(limit ?? Infinity, c.contextTokens)),
    null,
  );
  return [...new Set(efforts.filter(isCandidateEffort))].flatMap(effort => {
    const exact = local.find(c => c.effort === effort && !c.retired);
    if (exact) return [exact];
    if (!spec) return [];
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

const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Strict mode is unchanged. Best effort first uses the established measured ranking. If no
 * measured software nominee exists, permit only a documented task match with no contradictory
 * measurement. Never turn an absent score into a number or bypass a price/time/score ceiling. */
export function rankSmartCandidates(
  cards: readonly ModelEvidence[],
  caps: ReadonlyMap<string, LiveCapability>,
  policy: RankingPolicy,
  category: string,
  scenario: Scenario,
): Candidate[] {
  const measured = rankCandidates(cards, caps, policy, category, scenario);
  const effortOrder = (e: string) => {
    const n = (EFFORT_RANK as readonly string[]).indexOf(e);
    return n < 0 ? 99 : (scenario.depth === 'complex' ? (EFFORT_RANK.length - 1) - n : n);
  };
  function effortTies(candidates: Candidate[]) {
    // Only break genuinely equivalent alternatives within a model, not explicit measurements/rankings.
    return candidates
      .map(c => ({ ...c }))
      .sort((a, b) => (
        a.card.model === b.card.model
        && a.card.provider === b.card.provider
        && a.fit === b.fit
        && a.cost === b.cost
        && a.seconds === b.seconds
          ? effortOrder(a.card.effort) - effortOrder(b.card.effort)
          : 0
      ))
      .map((c, i) => ({ ...c, token: `c${i + 1}` }));
  }
  if (measured.length) return effortTies(measured);
  if (!['repository-code', 'terminal'].includes(scenario.workload) || policy.minTaskBenchmarkPct !== undefined) return [];
  return effortTies(
    cards
      .filter(c => {
        const cap = caps.get(tupleKey(c));
        const spec = atlasForRoute(c.provider, c.model);
        const score = scenario.workload === 'terminal' ? c.benchmark?.terminalPct : c.benchmark?.codingPct;
        return spec
          && spec.stage !== 'historical'
          && !c.retired
          && score == null
          && c.strengths.includes(category)
          && cap?.efforts.includes(c.effort)
          && (!scenario.image || (cap.image && c.imageInput !== false))
          && (scenario.minContextTokens === 0 || (
            cap.contextTokens !== null
            && cap.contextTokens >= scenario.minContextTokens
            && (c.contextTokens === null || c.contextTokens >= scenario.minContextTokens)
          ))
          && (policy.maxEstimatedUsd === undefined || (c.costUsdPerTask !== null && c.costUsdPerTask <= policy.maxEstimatedUsd))
          && (policy.maxEstimatedSeconds === undefined || (c.durationSeconds !== null && c.durationSeconds <= policy.maxEstimatedSeconds));
      })
      .sort((a, b) => tupleKey(a).localeCompare(tupleKey(b), 'en'))
      .map(card => ({
        card,
        priority: policy.priority,
        token: '',
        fit: 0,
        cost: card.costUsdPerTask,
        seconds: card.durationSeconds,
      })),
  );
}
