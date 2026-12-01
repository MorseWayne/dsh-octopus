export declare const MODEL_EVIDENCE_VERSION = "2026-12-01.2";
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
export declare const MODEL_EVIDENCE: readonly ModelEvidence[];
