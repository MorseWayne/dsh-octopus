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
const normalized = (n: number | null | undefined) => finite(n) ? Math.min(1, n / 100) : 0;

/** Only published same-track estimates enter hard caps. Benchmark prices/timings are never account data. */
export function rankCandidates(cards: readonly ModelEvidence[], capabilities: ReadonlyMap<string, LiveCapability>,
  policy: RankingPolicy, category: string, scenario: Scenario): Candidate[] {
  const software = scenario.workload === 'repository-code' || scenario.workload === 'terminal';
  const weighted = cards.flatMap(card => {
    const cap = capabilities.get(tupleKey(card));
    const taskScore = scenario.workload === 'repository-code' ? card.benchmark?.codingPct : scenario.workload === 'terminal' ? card.benchmark?.terminalPct : null;
    if (policy.minTaskBenchmarkPct !== undefined && (!finite(taskScore) || taskScore < policy.minTaskBenchmarkPct)) return [];
    if (card.retired || !cap || !cap.efforts.includes(card.effort) || (scenario.image && (!cap.image || card.imageInput === false))
      || (scenario.minContextTokens > 0 && (cap.contextTokens === null || cap.contextTokens < scenario.minContextTokens
        || (card.contextTokens !== null && card.contextTokens < scenario.minContextTokens)))
      || (policy.maxEstimatedUsd !== undefined && (!finite(card.costUsdPerTask) || card.costUsdPerTask > policy.maxEstimatedUsd))
      || (policy.maxEstimatedSeconds !== undefined && (!finite(card.durationSeconds) || card.durationSeconds > policy.maxEstimatedSeconds))) return [];
    // Constant weights are versioned heuristics, not success probabilities; a coding benchmark says nothing about prose or art.
    const bench = card.benchmark;
    const prior = card.strengths.includes(category);
    const workPrior = scenario.workload === 'visual' ? card.strengths.some(s=>s==='artistry' || s==='visual-engineering')
      : scenario.workload === 'prose' ? card.strengths.includes('writing') : false;
    // Explicit cold-start competence floors for these two unrelated suites. Never let a poor singleton qualify by default.
    const floor = scenario.workload==='repository-code' ? (scenario.depth==='complex'?44:40) : (scenario.depth==='complex'?60:57);
    if (software ? !finite(taskScore) || taskScore<floor : !prior && !workPrior) return [];
    const fit = (software ? taskScore! : 50) + (prior ? 4 : 0) + (workPrior ? 4 : 0)
      + (scenario.depth === 'complex' && software ? normalized(bench?.index) * 4 : 0);
    return [{ card, fit }];
  });
  // Two points of task-fit is the published equivalence band. Do not exchange material quality for price.
  const floor = Math.max(...weighted.map(x=>x.fit)) - (policy.priority === 'quality' ? 0 : 2);
  const scopedWork = scenario.depth==='routine' && software && ['quick','debugging','verification-automation','scout'].includes(category);
  const qualifiedSpecialists = weighted.filter(x=>x.card.strengths.includes(category));
  const peers = scopedWork && qualifiedSpecialists.length && policy.priority!=='quality' ? qualifiedSpecialists : weighted.filter(x=>x.fit >= floor);
  const localCost = peers.some(x=>finite(x.card.costUsdPerTask));
  const localTime = peers.some(x=>finite(x.card.durationSeconds));
  const metric = (a:number|null,b:number|null) => a===b ? 0 : a===null ? 1 : b===null ? -1 : a-b;
  return peers.map(x=>({...x, priority:policy.priority,
    cost: localCost ? x.card.costUsdPerTask : software ? x.card.benchmark?.usdPerTask ?? null : null,
    seconds: localTime ? x.card.durationSeconds : software && finite(x.card.benchmark?.minutesPerTask) ? x.card.benchmark!.minutesPerTask! * 60 : null,
  })).sort((a,b) => (policy.priority==='speed' ? metric(a.seconds,b.seconds) || metric(a.cost,b.cost)
    : metric(a.cost,b.cost) || metric(a.seconds,b.seconds)) || b.fit-a.fit || (tupleKey(a.card)<tupleKey(b.card)?-1:1))
    .map((x,i)=>({...x, token:`c${i+1}`}));
}

export function reviewerPayload(ranked: readonly Candidate[], category: string, scenario: Scenario, priority: ReviewedPolicy['priority']) {
  // Caller passes only built-in category IDs or 'custom', never custom labels/purpose, the task, code, identifiers, or paths.
  const safe = scenarioSchema.parse({workload:scenario.workload, depth:scenario.depth, image:scenario.image, focus:scenario.focus, minContextTokens:scenario.minContextTokens});
  return JSON.stringify({ category:isBuiltinId(category) ? category : 'custom', workload:safe.workload, depth:safe.depth, focus:safe.focus, image:safe.image,
    minContextTokens:safe.minContextTokens, priority, nomination: ranked[0]?.token,
    candidates: ranked.map(({card, token}) => ({ id: token, evidence: card.evidence, summary: card.summary.slice(0, 280),
      capabilities: card.strengths, effort: card.effort, estimatedTaskUsd: card.costUsdPerTask, estimatedTaskSeconds: card.durationSeconds,
      externalBenchmarkNotAccountData: card.benchmark === undefined ? null : { index: card.benchmark.index, coding: card.benchmark.codingPct,
        terminal: card.benchmark.terminalPct, minutes: card.benchmark.minutesPerTask, usd: card.benchmark.usdPerTask } })) });
}
const verdictSchema = z.discriminatedUnion('decision', [z.strictObject({ decision: z.literal('approve') }),
  z.strictObject({ decision: z.literal('switch'), id: z.string().regex(/^c[1-9][0-9]?$/), reason: z.enum(['task-fit', 'speed', 'cost', 'quality']) }),
  z.strictObject({ decision: z.literal('abstain') })]);
export function applyVerdict(text: string, candidates: readonly Candidate[], category: string, scenario: Scenario) {
  if (!candidates.length) throw new Error('No qualified candidates; no delegation was started');
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('Invalid reviewer JSON; no delegation was started'); }
  const result = verdictSchema.safeParse(raw);
  if (!result.success) throw new Error('Invalid reviewer response; no delegation was started');
  const verdict = result.data;
  if (verdict.decision === 'abstain') throw new Error('Reviewer abstained; no delegation was started');
  const candidate = verdict.decision === 'approve' ? candidates[0] : candidates.find(x => x.token === verdict.id);
  if (!candidate || (verdict.decision === 'switch' && candidate === candidates[0])) throw new Error('Reviewer did not select a valid alternative; no delegation was started');
  if (verdict.decision === 'switch') {
    const a = candidates[0]!.card, b = candidate.card;
    const cheaper = (x: number | null | undefined, y: number | null | undefined) => finite(x) && finite(y) && x < y;
    const software = scenario.workload === 'repository-code' || scenario.workload === 'terminal';
    const suite = scenario.workload === 'repository-code' ? 'codingPct' : 'terminalPct';
    const focus = focusPrior[scenario.focus];
    const supported = verdict.reason === 'task-fit' ? (!!focus && b.strengths.includes(focus) && !a.strengths.includes(focus))
      : verdict.reason === 'quality' ? software && cheaper(a.benchmark?.[suite], b.benchmark?.[suite])
      : verdict.reason === 'cost' ? cheaper(b.costUsdPerTask, a.costUsdPerTask)
        || (software && a.costUsdPerTask === null && b.costUsdPerTask === null && cheaper(b.benchmark?.usdPerTask, a.benchmark?.usdPerTask))
      : cheaper(b.durationSeconds, a.durationSeconds)
        || (software && a.durationSeconds === null && b.durationSeconds === null && cheaper(b.benchmark?.minutesPerTask, a.benchmark?.minutesPerTask));
    const nominee = candidates[0]!;
    const adverse = (x:number|null,y:number|null)=>y!==null && (x===null || x>y);
    const dominates = nominee.cost!==null && candidate.cost!==null && nominee.seconds!==null && candidate.seconds!==null
      && nominee.cost<=candidate.cost && nominee.seconds<=candidate.seconds && (nominee.cost<candidate.cost || nominee.seconds<candidate.seconds);
    const violatesPriority = candidate.priority==='speed' ? adverse(candidate.seconds,nominee.seconds) : adverse(candidate.cost,nominee.cost);
    if (!supported || violatesPriority || dominates) throw new Error('Reviewer switch has no matching comparative evidence within task quality and priority policy; no delegation was started');
  }
  return { candidate, verdict };
}
