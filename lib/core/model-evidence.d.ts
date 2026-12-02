export declare const MODEL_EVIDENCE_VERSION = "2026-12-02.1";
export interface BenchmarkReference {
    readonly source: string;
    /** Public API workload at the matching reasoning effort; never an account quote. */
    readonly index: number | null;
    readonly terminalPct: number | null;
    readonly codingPct: number | null;
    readonly minutesPerTask: number | null;
    readonly usdPerTask: number | null;
    readonly inputUsdPerMillion: number;
    readonly outputUsdPerMillion: number;
}
export interface ModelEvidence {
    readonly provider: string;
    readonly model: string;
    readonly effort: string;
    /** Local routing guidance, *not* a measured pass rate. */
    readonly strengths: readonly string[];
    readonly evidence: 'local-policy' | 'benchmark' | 'measured';
    readonly summary: string;
    /** Delivery observations for this route, not AA's inference estimate. */
    readonly costUsdPerTask: number | null;
    readonly durationSeconds: number | null;
    /** Bridge-level support; upstream multimodality/context alone is insufficient. */
    readonly imageInput: boolean | null;
    readonly contextTokens: number | null;
    /** Unavailable in the researched personal subscription scope. Diagnostic/history only, not an API-wide retirement. */
    readonly retired?: true;
    readonly benchmark?: BenchmarkReference;
}
/**
 * Verified model-level public benchmark entry (Artificial Analysis v5.0.2).
 * Shared across subscription channels for the exact (model, effort) pair;
 * channel-specific limits (e.g. bridge context caps or plan restrictions) live in MODEL_EVIDENCE.
 */
export interface PublicModelBenchmark {
    readonly model: string;
    readonly effort: string;
    readonly strengths: readonly string[];
    readonly summary: string;
    readonly benchmark: BenchmarkReference;
}
/**
 * Public Artificial Analysis Intelligence Index v5.0.2 measurements by exact (model, effort).
 * Every score is directly verified from AA comparison/model pages on 2026-12-02.
 * Missing suites or unmeasured efforts stay null/absent; never copied across efforts or suites.
 */
export declare const MODEL_BENCHMARKS: readonly PublicModelBenchmark[];
export declare function benchmarkForModel(model: string, effort: string, benchmarks?: readonly PublicModelBenchmark[]): PublicModelBenchmark | undefined;
/**
 * Route-specific subscription evidence cards (including bridge context ceilings and personal-plan
 * availability flags). Smart mode checks exact route overrides here first, then falls back to
 * verified model-level public benchmarks in MODEL_BENCHMARKS while preserving route caps.
 */
export declare const MODEL_EVIDENCE: readonly ModelEvidence[];
