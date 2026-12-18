import { z } from 'zod';

// The user, not a model call, enables this policy and authorizes this separate data destination.
export interface ReviewedPolicy {
  mode: 'required';
  reviewer: { provider: string; model: string; allowScenarioData: true };
  /** Settings-only overlay. Never rewrite legacy category bindings or grant a route. */
  useAutomaticPool?: true;
  priority: 'balanced' | 'quality' | 'cost' | 'speed';
  maxEstimatedUsd?: number;
  maxEstimatedSeconds?: number;
  minTaskBenchmarkPct?: number;
}
export type RankingPolicy = Pick<ReviewedPolicy, 'priority' | 'maxEstimatedUsd' | 'maxEstimatedSeconds' | 'minTaskBenchmarkPct'>;
export const workloads = ['general', 'repository-code', 'terminal', 'visual', 'prose'] as const;
export const focuses = ['none', 'interaction', 'creative-direction', 'explanation', 'debugging', 'cross-module', 'verification', 'data-contract', 'discovery'] as const;
export const scenarioSchema = z.strictObject({
  focus: z.enum(focuses).default('none'),
  workload: z.enum(workloads),
  depth: z.enum(['routine', 'complex']),
  image: z.boolean().default(false),
  minContextTokens: z.number().int().min(0).max(10_000_000).default(0),
});
export type Scenario = z.infer<typeof scenarioSchema>;
