import { endpointRank, resolveScenarioEffort } from './scenario-routing.ts';
import { z } from 'zod';
import type { ModelEvidence } from './model-evidence.ts';
import { isBuiltinId } from './categories.ts';

// The user, not a model call, enables this policy and authorizes this separate data destination.
export interface ReviewedPolicy {
  mode:'required'; reviewer:{provider:string;model:string;allowScenarioData:true};
  /** Settings-only overlay. Never rewrite legacy category bindings or grant a route. */
  useAutomaticPool?: true;
  priority:'balanced'|'quality'|'cost'|'speed'; maxEstimatedUsd?:number; maxEstimatedSeconds?:number; minTaskBenchmarkPct?:number;
}
export type RankingPolicy = Pick<ReviewedPolicy, 'priority' | 'maxEstimatedUsd' | 'maxEstimatedSeconds' | 'minTaskBenchmarkPct'>;
export const workloads = ['general', 'repository-code', 'terminal', 'visual', 'prose'] as const;
export const focuses = ['none','interaction','creative-direction','explanation','debugging','cross-module','verification','data-contract','discovery'] as const;
const focusPrior: Record<typeof focuses[number], string> = {none:'',interaction:'visual-engineering','creative-direction':'artistry',explanation:'writing',debugging:'debugging','cross-module':'deep',verification:'verification-automation','data-contract':'backend-data',discovery:'scout'};
export const scenarioSchema = z.strictObject({
  focus:z.enum(focuses).default('none'),
  workload: z.enum(workloads), depth: z.enum(['routine', 'complex']),
  image: z.boolean().default(false), minContextTokens: z.number().int().min(0).max(10_000_000).default(0),
});
export type Scenario = z.infer<typeof scenarioSchema>;
// Exact opaque ids, never a prefix, wildcard, alternate spelling or caller-authored consent.
const exactId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./:_-]{0,127}$/);
export const requestedTargetSchema = z.strictObject({ provider: exactId, model: exactId, reasoningEffort: exactId.max(48) });
export interface Candidate { card: ModelEvidence; fit: number; token: string; priority: ReviewedPolicy['priority']; cost: number|null; seconds: number|null }
export interface LiveCapability { image: boolean; contextTokens: number | null; efforts: readonly string[] }
export function tupleKey(card: Pick<ModelEvidence, 'provider' | 'model' | 'effort'>): string {
  return JSON.stringify([card.provider, card.model, card.effort]);
}
const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
/** Legacy evidence previews use the same model order and difficulty mapping as dispatch. */
export function rankCandidates(cards: readonly ModelEvidence[], capabilities: ReadonlyMap<string, LiveCapability>,
  policy: RankingPolicy, category: string, scenario: Scenario): Candidate[] {
  const pairs = new Map<string, ModelEvidence[]>();
  for (const card of cards) {
    const cap = capabilities.get(tupleKey(card));
    if (!cap || card.retired || !cap.efforts.includes(card.effort)
      || (scenario.image && (!cap.image || card.imageInput === false))
      || scenario.minContextTokens > Math.min(cap.contextTokens ?? 0,card.contextTokens ?? Infinity)) continue;
    const key = JSON.stringify([card.provider,card.model]);
    const pair = pairs.get(key) ?? [];
    pair.push(card);
    pairs.set(key,pair);
  }
  const results = [...pairs.values()].flatMap(pair => {
    const effort = resolveScenarioEffort(pair.map(c => c.effort),category,scenario.depth);
    const card = pair.find(c => c.effort === effort);
    return card ? [card] : [];
  });
  const order = (card: ModelEvidence) => endpointRank(category,{channel:'dsh',provider:card.provider,model:card.model});
  return results.sort((a,b) => order(a)-order(b) || tupleKey(a).localeCompare(tupleKey(b))).map((card,i) =>
    ({card,priority:policy.priority,fit:0,token:'c'+(i+1),cost:null,seconds:null}));
}
