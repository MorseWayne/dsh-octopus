import { z } from 'zod';
import type { ModelEvidence } from './model-evidence.ts';
export interface ReviewedPolicy {
    mode: 'required';
    reviewer: {
        provider: string;
        model: string;
        allowScenarioData: true;
    };
    /** Settings-only overlay. Never rewrite legacy category bindings or grant a route. */
    useAutomaticPool?: true;
    priority: 'balanced' | 'quality' | 'cost' | 'speed';
    maxEstimatedUsd?: number;
    maxEstimatedSeconds?: number;
    minTaskBenchmarkPct?: number;
}
export type RankingPolicy = Pick<ReviewedPolicy, 'priority' | 'maxEstimatedUsd' | 'maxEstimatedSeconds' | 'minTaskBenchmarkPct'>;
export declare const workloads: readonly ["general", "repository-code", "terminal", "visual", "prose"];
export declare const focuses: readonly ["none", "interaction", "creative-direction", "explanation", "debugging", "cross-module", "verification", "data-contract", "discovery"];
export declare const scenarioSchema: z.ZodObject<{
    focus: z.ZodDefault<z.ZodEnum<{
        none: "none";
        verification: "verification";
        explanation: "explanation";
        debugging: "debugging";
        interaction: "interaction";
        "creative-direction": "creative-direction";
        "cross-module": "cross-module";
        "data-contract": "data-contract";
        discovery: "discovery";
    }>>;
    workload: z.ZodEnum<{
        general: "general";
        "repository-code": "repository-code";
        terminal: "terminal";
        visual: "visual";
        prose: "prose";
    }>;
    depth: z.ZodEnum<{
        routine: "routine";
        complex: "complex";
    }>;
    image: z.ZodDefault<z.ZodBoolean>;
    minContextTokens: z.ZodDefault<z.ZodNumber>;
}, z.core.$strict>;
export type Scenario = z.infer<typeof scenarioSchema>;
export declare const requestedTargetSchema: z.ZodObject<{
    provider: z.ZodString;
    model: z.ZodString;
    reasoningEffort: z.ZodString;
}, z.core.$strict>;
export interface Candidate {
    card: ModelEvidence;
    fit: number;
    token: string;
    priority: ReviewedPolicy['priority'];
    cost: number | null;
    seconds: number | null;
}
export interface LiveCapability {
    image: boolean;
    contextTokens: number | null;
    efforts: readonly string[];
}
export declare function tupleKey(card: Pick<ModelEvidence, 'provider' | 'model' | 'effort'>): string;
/** Only published same-track estimates enter hard caps. Benchmark prices/timings are never account data. */
export declare function rankCandidates(cards: readonly ModelEvidence[], capabilities: ReadonlyMap<string, LiveCapability>, policy: RankingPolicy, category: string, scenario: Scenario): Candidate[];
export declare function reviewerPayload(ranked: readonly Candidate[], category: string, scenario: Scenario, priority: ReviewedPolicy['priority']): string;
export declare function applyVerdict(text: string, candidates: readonly Candidate[], category: string, scenario: Scenario): {
    candidate: Candidate;
    verdict: {
        decision: "approve";
    } | {
        decision: "switch";
        id: string;
        reason: "quality" | "cost" | "speed" | "task-fit";
    };
};
