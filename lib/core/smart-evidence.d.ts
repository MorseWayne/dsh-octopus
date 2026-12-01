import { type ModelEvidence } from './model-evidence.ts';
import { type Candidate, type LiveCapability, type RankingPolicy, type Scenario } from './reviewed-routing.ts';
/** Product documentation is portable only across explicitly mapped routes. Measurements are not. */
export declare function smartCardsForRoute(provider: string, model: string, efforts: readonly string[], base?: readonly ModelEvidence[]): ModelEvidence[];
/** Strict mode is unchanged. Best effort first uses the established measured ranking. If no
 * measured software nominee exists, permit only a documented task match with no contradictory
 * measurement. Never turn an absent score into a number or bypass a price/time/score ceiling. */
export declare function rankSmartCandidates(cards: readonly ModelEvidence[], caps: ReadonlyMap<string, LiveCapability>, policy: RankingPolicy, category: string, scenario: Scenario): Candidate[];
