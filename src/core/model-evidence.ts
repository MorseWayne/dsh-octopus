// Offline evidence, not a grant, live inventory, account quote or global model ranking.
// For scope, benchmark definitions and refresh procedure see docs/model-evidence.zh-CN.md.
export const MODEL_EVIDENCE_VERSION = '2026-12-01.3';
const aa = 'https://artificialanalysis.ai/models/';
const codex = aa + 'comparisons/gpt-6-2-sol-vs-gpt-6-2-astra';
const gemini = aa + 'comparisons/gemini-4-neon-vs-gemini-4-hydrogen';

export interface BenchmarkReference {
  readonly source: string;
  /** Public API workload at the matching reasoning effort; never an account quote. */
  readonly index: number | null;
  readonly terminalPct: number | null; // Terminal-Bench 4.1
  readonly codingPct: number | null; // FrontierCode-AA 2.0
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
function ref(source: string, inputUsdPerMillion: number, outputUsdPerMillion: number, index: number | null,
  terminalPct: number | null, codingPct: number | null, minutesPerTask: number | null, usdPerTask: number | null): BenchmarkReference {
  return Object.freeze({ source, inputUsdPerMillion, outputUsdPerMillion, index, terminalPct, codingPct, minutesPerTask, usdPerTask });
}
function card(provider: string, model: string, effort: string, strengths: string[], summary: string, benchmark: BenchmarkReference): ModelEvidence {
  return Object.freeze({ provider, model, effort, strengths: Object.freeze(strengths), summary, benchmark,
    evidence: 'local-policy', imageInput: null, contextTokens: null, costUsdPerTask: null, durationSeconds: null });
}
const acp = 'antigravity-acp';
const subscription = 'openai-codex';
export const MODEL_EVIDENCE: readonly ModelEvidence[] = Object.freeze([
  card(subscription, 'gpt-6.2-astra', 'high', ['backend-data', 'code-review'],
    'Strong repository/terminal benchmarks; consider for multi-file correctness, data contracts and reviews. Not a measured local pass rate.',
    ref(codex, 8, 40, 60, 62.1, 47.1, 7.3, 2.07)),
  card(subscription, 'gpt-6.2-astra', 'xhigh', ['deep', 'ultrabrain'],
    'Consider when cross-module dependencies or difficult reasoning justify more inference time than Astra high.',
    ref(codex, 8, 40, 62, 66.2, 49, 9.1, 2.52)),
  card(subscription, 'gpt-6.2-sol', 'high', ['debugging', 'verification-automation', 'quick', 'unspecified', 'scout'],
    'Consider for bounded code investigation, fixes and tests. Lower public API cost and inference time than Astra high. Not a measured local delivery cost.',
    ref(codex, 2, 10, 55, 58.1, 40.2, 5.5, 0.56)),
  // Official Antigravity limit is “up to 512K”; bound even a generic 1M discovery fallback.
  // This ceiling does not certify that the account actually has this much usable context.
  Object.freeze({ ...card(acp, 'gemini-4-neon', 'high', ['visual-engineering', 'frontend-engineering'],
    'Local preference for visual and interactive work. Public coding evaluations do not establish screenshot fidelity or bridge image delivery.',
    ref(gemini, 3, 15, 60, 63.6, 43.3, 15.2, 3.74)), contextTokens: 512_000 }),
  card(acp, 'gemini-4-hydrogen', 'high', ['writing', 'quick', 'verification-automation', 'scout'],
    'Consider for docs, bounded searches, quick fixes and well-defined tests. Google positions Hydrogen for routine execution. Writing quality is not measured by terminal scores.',
    ref(gemini, 1.5, 7.5, 51, 56.1, 36.3, 8.3, 1.87)),
  card(acp, 'gemini-4-carbon', 'high', ['artistry'],
    'Local preference for distinct creative directions; no local creativity evaluation. Public index suggests substantial inference cost and time.',
    ref(aa + 'gemini-4-carbon', 4, 20, 60, null, null, 33.9, 7.76)),
  Object.freeze({ ...card(acp, 'gemini-3.8-flash', 'low', ['scout'],
    'Historical personal-plan route. Flash was removed from personal Antigravity plans on 2026-11-30; Enterprise still lists it. AA defaults to high, not low.',
    ref(aa + 'gemini-3-8-flash', 0.75, 3.75, null, null, null, null, null)), retired: true as const }),
  // The exact high column confirmed for Sol 6.1 uses the earlier AA suite; do not mix suites or use the release page's Max figures.
  card(subscription, 'gpt-6.1-sol', 'high', ['backend-data', 'code-review'],
    'OpenAI positions Sol 6.1 for complex coding and professional work. No matching-suite high-effort software scores verified here; do not infer them from Sol 6.2 or Max.',
    ref(aa + 'comparisons/gpt-6-1-sol-vs-gpt-6-astra', 2, 10, null, null, null, null, null)),
  card(subscription, 'gpt-6.1-terra', 'high', ['visual-engineering', 'writing'],
    'Consider for screen interpretation, visual reasoning or clear prose. Provider positioning, not a measured local pass rate; provider image support does not prove delivery to the child.',
    ref(aa + 'comparisons/gemini-4-hydrogen-vs-gpt-6-1-terra', 1, 5, 43, 42.9, 37.5, 4.3, 0.26)),
  Object.freeze({ ...card(acp, 'gemini-4-argon', 'high', ['deep'],
    'Enterprise-only on Antigravity since 2026-11-30. Research reference for complex coding and reasoning, not a personal subscription candidate or an API-wide retirement.',
    ref(aa + 'comparisons/gemini-4-argon-vs-gemini-4-neon', 4, 20, 51, null, null, 24.9, 7.06)), retired: true as const }),
]);
