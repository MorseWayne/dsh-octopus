import { type ModelEvidence, type PublicModelBenchmark } from './model-evidence.ts';
import { type Candidate, type LiveCapability, type RankingPolicy, type Scenario } from './reviewed-routing.ts';
/**
 * Resolves smart-routing cards for a live (provider, model) route across its advertised efforts.
 * Exact route-specific cards in `base` win first (preserving channel context caps and overrides).
 * Otherwise, documented product specs and verified public model-level benchmarks for the exact
 * (canonicalModel, effort) pair are shared across subscription channels—never copying scores
 * across different efforts, never fabricating local delivery cost/time, and never bypassing
 * session authorization or live capability checks.
 */
export declare function smartCardsForRoute(provider: string, model: string, efforts: readonly string[], base?: readonly ModelEvidence[], benchmarks?: readonly PublicModelBenchmark[]): ModelEvidence[];
/** Strict mode is unchanged. Best effort first uses the established measured ranking. If no
 * measured software nominee exists, permit only a documented task match with no contradictory
 * measurement. Never turn an absent score into a number or bypass a price/time/score ceiling. */
export declare function rankSmartCandidates(cards: readonly ModelEvidence[], caps: ReadonlyMap<string, LiveCapability>, policy: RankingPolicy, category: string, scenario: Scenario): Candidate[];
