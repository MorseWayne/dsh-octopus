// Offline evidence, not a grant, live inventory, account quote or global model ranking.
// For scope, benchmark definitions and refresh procedure see docs/model-evidence.zh-CN.md.
export const MODEL_EVIDENCE_VERSION = '2026-12-02.1';
const aa = 'https://artificialanalysis.ai/models/';
const aaCmp = aa + 'comparisons/';

const cmpCodex = aaCmp + 'gpt-6-2-sol-vs-gpt-6-2-astra';
const cmpTerra = aaCmp + 'gpt-6-1-terra-vs-gpt-6-2-sol';
const cmpLuna = aaCmp + 'gpt-6-2-sol-vs-gpt-6-luna';
const cmpSol61 = aaCmp + 'gpt-6-1-sol-vs-gpt-6-astra';
const cmpNeonHydro = aaCmp + 'gemini-4-neon-vs-gemini-4-hydrogen';
const cmpNeonCarbon = aaCmp + 'gemini-4-neon-vs-gemini-4-carbon';
const cmpArgonCarbon = aaCmp + 'gemini-4-argon-vs-gemini-4-carbon';
const cmpFableOpus = aaCmp + 'claude-fable-5-2-vs-claude-opus-5-5';
const cmpOpusSonnet = aaCmp + 'claude-opus-5-5-vs-claude-sonnet-5-5';
const cmpSonnetHaiku = aaCmp + 'claude-sonnet-5-5-vs-claude-haiku-5-5';
const cmpGrok47 = aaCmp + 'grok-4-7-vs-gpt-6-2-astra';
const cmpGlmKimi = aaCmp + 'glm-5-3-vs-kimi-k3-1-pro';
const cmpGlmMinimax = aaCmp + 'minimax-m3-vs-glm-5-3';
const cmpQwenDs = aaCmp + 'deepseek-v4-1-flash-1017-vs-qwen4-max';
const cmpDsProGlmFlash = aaCmp + 'deepseek-v4-pro-vs-glm-5-3-flash';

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

function ref(
  source: string,
  inputUsdPerMillion: number,
  outputUsdPerMillion: number,
  index: number | null,
  terminalPct: number | null,
  codingPct: number | null,
  minutesPerTask: number | null,
  usdPerTask: number | null,
): BenchmarkReference {
  return Object.freeze({ source, inputUsdPerMillion, outputUsdPerMillion, index, terminalPct, codingPct, minutesPerTask, usdPerTask });
}

function pub(
  model: string,
  effort: string,
  strengths: readonly string[],
  summary: string,
  benchmark: BenchmarkReference,
): PublicModelBenchmark {
  return Object.freeze({ model, effort, strengths: Object.freeze([...strengths]), summary, benchmark });
}

function card(
  provider: string,
  model: string,
  effort: string,
  strengths: readonly string[],
  summary: string,
  benchmark: BenchmarkReference,
): ModelEvidence {
  return Object.freeze({
    provider, model, effort, strengths: Object.freeze([...strengths]), summary, benchmark,
    evidence: 'local-policy', imageInput: null, contextTokens: null, costUsdPerTask: null, durationSeconds: null,
  });
}

/**
 * Public Artificial Analysis Intelligence Index v5.0.2 measurements by exact (model, effort).
 * Every score is directly verified from AA comparison/model pages on 2026-12-02.
 * Missing suites or unmeasured efforts stay null/absent; never copied across efforts or suites.
 */
export const MODEL_BENCHMARKS: readonly PublicModelBenchmark[] = Object.freeze([
  // --- OpenAI GPT-6.2 Astra (all 5 efforts verified) ---
  pub('gpt-6.2-astra', 'max', ['deep', 'ultrabrain'],
    'Maximum reasoning budget on Astra 6.2; strong terminal/reasoning scores with longer AA task time than xhigh.',
    ref(cmpCodex, 8, 40, 62, 64.6, 45.4, 17.2, 4.00)),
  pub('gpt-6.2-astra', 'xhigh', ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    'Top verified Astra 6.2 coding and terminal scores; consider when cross-module dependencies justify deeper reasoning.',
    ref(cmpCodex, 8, 40, 62, 66.2, 49.0, 9.5, 2.52)),
  pub('gpt-6.2-astra', 'high', ['backend-data', 'code-review', 'deep'],
    'Strong repository/terminal benchmarks; consider for multi-file correctness, data contracts and reviews. Not a measured local pass rate.',
    ref(cmpCodex, 8, 40, 60, 62.1, 47.1, 7.4, 2.07)),
  pub('gpt-6.2-astra', 'medium', ['backend-data', 'code-review', 'debugging'],
    'Balanced Astra 6.2 effort with high FrontierCode score and faster AA task turnaround than high/xhigh.',
    ref(cmpCodex, 8, 40, 57, 59.1, 46.6, 5.5, 1.62)),
  pub('gpt-6.2-astra', 'low', ['debugging', 'quick', 'scout'],
    'Fast low-effort Astra 6.2 tier; substantially lower coding score than medium/high.',
    ref(cmpCodex, 8, 40, 46, 51.0, 32.7, 2.3, 0.66)),

  // --- OpenAI GPT-6.2 Sol (all 5 efforts verified) ---
  pub('gpt-6.2-sol', 'max', ['backend-data', 'code-review', 'debugging', 'deep'],
    'Highest-effort Sol 6.2 tier with strong coding and terminal scores at lower API rate than Astra.',
    ref(cmpCodex, 2, 10, 57, 60.1, 44.4, 10.3, 1.01)),
  pub('gpt-6.2-sol', 'xhigh', ['backend-data', 'code-review', 'debugging', 'verification-automation'],
    'Extended reasoning Sol 6.2 tier for harder fixes and reviews at moderate AA reference cost.',
    ref(cmpCodex, 2, 10, 56, 55.1, 42.8, 6.2, 0.65)),
  pub('gpt-6.2-sol', 'high', ['debugging', 'verification-automation', 'quick', 'unspecified', 'scout'],
    'Consider for bounded code investigation, fixes and tests. Lower public API cost and inference time than Astra high.',
    ref(cmpCodex, 2, 10, 55, 58.1, 40.2, 5.4, 0.56)),
  pub('gpt-6.2-sol', 'medium', ['debugging', 'verification-automation', 'quick', 'scout'],
    'Fast everyday Sol 6.2 setting with solid FrontierCode score and short AA reference time.',
    ref(cmpCodex, 2, 10, 52, 53.5, 41.4, 3.6, 0.41)),
  pub('gpt-6.2-sol', 'low', ['quick', 'scout', 'writing'],
    'Lowest-latency Sol 6.2 tier for lightweight checks and summaries; reduced terminal/coding benchmark score.',
    ref(cmpCodex, 2, 10, 41, 37.9, 31.4, 1.6, 0.18)),

  // --- OpenAI GPT-6.1 Terra (all 6 efforts verified) ---
  pub('gpt-6.1-terra', 'max', ['visual-engineering', 'writing', 'debugging', 'frontend-engineering'],
    'Highest-effort Terra 6.1 tier; combines visual/prose focus with stronger repository and terminal scores.',
    ref(cmpTerra, 1, 5, 51, 56.6, 42.1, 15.3, 0.96)),
  pub('gpt-6.1-terra', 'xhigh', ['visual-engineering', 'writing', 'frontend-engineering'],
    'Deeper Terra 6.1 reasoning for visual analysis, UI work and structured writing.',
    ref(cmpTerra, 1, 5, 45, 46.5, 36.9, 6.7, 0.40)),
  pub('gpt-6.1-terra', 'high', ['visual-engineering', 'writing'],
    'Consider for screen interpretation, visual reasoning or clear prose. Provider image support does not prove child image delivery.',
    ref(cmpTerra, 1, 5, 43, 42.9, 37.5, 4.5, 0.26)),
  pub('gpt-6.1-terra', 'medium', ['visual-engineering', 'writing', 'quick'],
    'Fast Terra 6.1 setting for routine prose and visual interpretation.',
    ref(cmpTerra, 1, 5, 38, 31.8, 34.5, 2.9, 0.17)),
  pub('gpt-6.1-terra', 'low', ['writing', 'quick', 'scout'],
    'Low-latency Terra 6.1 tier for drafting and lightweight visual checks.',
    ref(cmpTerra, 1, 5, 29, 15.2, 24.5, 1.3, 0.0713)),
  pub('gpt-6.1-terra', 'none', ['writing', 'quick'],
    'Non-reasoning Terra 6.1 mode for direct drafting and simple transforms without thinking overhead.',
    ref(cmpTerra, 1, 5, 30, 26.3, 33.4, 2.6, 0.23)),

  // --- OpenAI GPT-6 Luna (all 6 efforts verified) ---
  pub('gpt-6-luna', 'max', ['quick', 'scout', 'verification-automation', 'writing'],
    'Highest-effort Luna tier; very low API cost for bounded classification, extraction and lightweight coding.',
    ref(cmpLuna, 0.1, 0.5, 28, 12.6, 25.2, 8.9, 0.15)),
  pub('gpt-6-luna', 'xhigh', ['quick', 'scout', 'writing'],
    'Extended-effort Luna tier for structured extraction and simple routines at low API cost.',
    ref(cmpLuna, 0.1, 0.5, 23, 8.1, 18.4, 5.9, 0.10)),
  pub('gpt-6-luna', 'high', ['quick', 'scout', 'writing'],
    'High-effort Luna tier suited to high-volume extraction, summarization and simple helper tasks.',
    ref(cmpLuna, 0.1, 0.5, 21, 5.1, 18.6, 4.5, 0.0729)),
  pub('gpt-6-luna', 'medium', ['quick', 'scout', 'writing'],
    'Default-level Luna tier for fast high-volume tasks; not suited for complex multi-file engineering.',
    ref(cmpLuna, 0.1, 0.5, 18, 2.5, 12.8, 2.7, 0.0422)),
  pub('gpt-6-luna', 'low', ['quick', 'scout'],
    'Ultra-fast Luna tier (0.5 min AA benchmark time) for classification and trivial lookup.',
    ref(cmpLuna, 0.1, 0.5, 10, 0.0, 2.2, 0.5, 0.0051)),
  pub('gpt-6-luna', 'none', ['quick', 'scout'],
    'Non-reasoning Luna mode for fast deterministic formatting and extraction.',
    ref(cmpLuna, 0.1, 0.5, 9, 1.5, 1.6, 1.7, 0.0714)),

  // --- Google Gemini 4 Neon (all 4 efforts verified) ---
  pub('gemini-4-neon', 'xhigh', ['deep', 'visual-engineering', 'frontend-engineering', 'backend-data', 'code-review'],
    'Extra-high Neon reasoning for complex architecture, frontend/visual engineering and terminal workflows.',
    ref(cmpNeonHydro, 3, 15, 62, 65.2, 44.4, 22.8, 6.44)),
  pub('gemini-4-neon', 'high', ['visual-engineering', 'frontend-engineering', 'deep', 'debugging', 'backend-data', 'code-review'],
    'Strong coding, terminal and multimodal profile; local preference for visual and interactive work.',
    ref(cmpNeonHydro, 3, 15, 60, 63.6, 43.3, 15.2, 3.74)),
  pub('gemini-4-neon', 'medium', ['frontend-engineering', 'debugging', 'writing', 'visual-engineering'],
    'Default-tier Neon balance between speed and software/multimodal quality.',
    ref(cmpNeonHydro, 3, 15, 55, 55.1, 36.9, 8.4, 1.90)),
  pub('gemini-4-neon', 'low', ['quick', 'scout', 'writing'],
    'Fast low-effort Neon setting for quick edits and broad exploration; lower benchmark coding score.',
    ref(cmpNeonHydro, 3, 15, 44, 32.8, 26.9, 3.7, 0.88)),

  // --- Google Gemini 4 Carbon (all 3 efforts verified on 2026-12-02) ---
  pub('gemini-4-carbon', 'high', ['artistry', 'ultrabrain', 'deep', 'backend-data', 'code-review'],
    'Top-tier terminal and scientific reasoning profile; high AA reference time and token usage.',
    ref(cmpNeonCarbon, 4, 20, 60, 66.2, 40.6, 34.3, 7.76)),
  pub('gemini-4-carbon', 'medium', ['artistry', 'deep', 'ultrabrain', 'code-review'],
    'Mid-effort Carbon tier maintaining high terminal performance with slightly shorter AA task time.',
    ref(cmpNeonCarbon, 4, 20, 58, 61.6, 39.5, 26.5, 6.59)),
  pub('gemini-4-carbon', 'low', ['artistry', 'deep', 'writing'],
    'Low-effort Carbon tier retaining strong terminal score but lower FrontierCode score than medium/high.',
    ref(cmpNeonCarbon, 4, 20, 54, 62.1, 29.6, 29.2, 7.19)),

  // --- Google Gemini 4 Hydrogen (all 4 efforts verified) ---
  pub('gemini-4-hydrogen', 'xhigh', ['debugging', 'verification-automation', 'writing', 'quick', 'scout'],
    'Extra-high Hydrogen tier for routine-to-moderate engineering with wider subscription access.',
    ref(cmpNeonHydro, 1.5, 7.5, 54, 55.1, 39.0, 15.7, 3.16)),
  pub('gemini-4-hydrogen', 'high', ['writing', 'quick', 'verification-automation', 'scout'],
    'Consider for docs, bounded searches, quick fixes and well-defined tests. Google positions Hydrogen for routine execution.',
    ref(cmpNeonHydro, 1.5, 7.5, 51, 56.1, 36.3, 8.9, 1.87)),
  pub('gemini-4-hydrogen', 'medium', ['quick', 'scout', 'writing'],
    'Fast everyday Hydrogen tier for lightweight edits, documentation and repository lookups.',
    ref(cmpNeonHydro, 1.5, 7.5, 41, 28.3, 31.5, 4.0, 0.80)),
  pub('gemini-4-hydrogen', 'low', ['quick', 'scout'],
    'Fastest Hydrogen tier (1.5 min AA benchmark time) for simple lookups; not for deep coding.',
    ref(cmpNeonHydro, 1.5, 7.5, 27, 6.6, 9.3, 1.5, 0.37)),

  // --- Google Gemini 4 Argon (Index/cost/time verified; coding/terminal null in AA comparison) ---
  pub('gemini-4-argon', 'high', ['deep', 'backend-data', 'code-review'],
    'Enterprise-only on Antigravity; GA on Copilot. AA publishes overall index without Terminal-Bench 4.1 / FrontierCode-AA 2.0 breakdown.',
    ref(cmpArgonCarbon, 4, 20, 51, null, null, 24.6, 7.06)),
  pub('gemini-4-argon', 'medium', ['deep', 'debugging'],
    'Mid-effort Argon tier; AA publishes overall index only without software suite breakdown.',
    ref(cmpArgonCarbon, 4, 20, 48, null, null, 22.3, 8.63)),

  // --- Google Gemini 3.8 Flash (high index verified) ---
  pub('gemini-3.8-flash', 'high', ['scout', 'quick', 'verification-automation', 'writing'],
    'General-purpose Flash; Enterprise-only on Antigravity and GA on Copilot. AA high-effort summary index verified.',
    ref(aa + 'gemini-3-8-flash', 0.75, 3.75, 31, null, null, 16.6, 3.02)),

  // --- Anthropic Claude Fable 5.2 (all 5 efforts verified) ---
  pub('claude-fable-5-2', 'max', ['ultrabrain', 'deep', 'artistry', 'backend-data', 'code-review'],
    'Highest AA Intelligence Index (65) and strong coding/terminal scores; reserve max for hardest long-horizon work.',
    ref(cmpFableOpus, 8, 40, 65, 61.6, 48.8, 41.7, 26.54)),
  pub('claude-fable-5-2', 'xhigh', ['ultrabrain', 'deep', 'backend-data', 'code-review'],
    'Near-ceiling Fable 5.2 reasoning and software engineering at substantially lower time/cost than max.',
    ref(cmpFableOpus, 8, 40, 62, 61.6, 47.6, 24.9, 14.83)),
  pub('claude-fable-5-2', 'high', ['ultrabrain', 'deep', 'backend-data', 'code-review', 'artistry'],
    'Anthropic default effort for Fable 5.2; leads FrontierCode-AA 2.0 (49.1%) with strong terminal execution.',
    ref(cmpFableOpus, 8, 40, 62, 60.1, 49.1, 15.2, 9.08)),
  pub('claude-fable-5-2', 'medium', ['deep', 'backend-data', 'code-review', 'debugging'],
    'Faster Fable 5.2 effort retaining solid coding and terminal performance at less than half the time of high.',
    ref(cmpFableOpus, 8, 40, 56, 54.5, 41.3, 6.7, 3.80)),
  pub('claude-fable-5-2', 'low', ['debugging', 'code-review', 'writing'],
    'Low-effort Fable 5.2 tier for quick turnaround while retaining broad reasoning capability.',
    ref(cmpFableOpus, 8, 40, 54, 54.5, 38.4, 5.6, 3.10)),

  // --- Anthropic Claude Opus 5.5 (all 5 efforts verified) ---
  pub('claude-opus-5-5', 'max', ['deep', 'ultrabrain', 'backend-data', 'code-review', 'artistry'],
    'Maximum Opus 5.5 effort for complex multi-file coding and deep architectural reasoning.',
    ref(cmpFableOpus, 4, 20, 59, 59.1, 46.9, 25.1, 10.04)),
  pub('claude-opus-5-5', 'xhigh', ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    'High-capability Opus 5.5 tier balancing strong repository/terminal benchmarks with shorter time than max.',
    ref(cmpFableOpus, 4, 20, 58, 59.6, 44.2, 16.1, 6.05)),
  pub('claude-opus-5-5', 'high', ['backend-data', 'code-review', 'deep', 'debugging', 'artistry', 'writing'],
    'Practical Opus 5.5 tier for agentic coding, reviews and visual/creative tasks.',
    ref(cmpFableOpus, 4, 20, 52, 56.1, 35.9, 9.7, 3.46)),
  pub('claude-opus-5-5', 'medium', ['backend-data', 'code-review', 'debugging', 'writing'],
    'Anthropic default Opus 5.5 effort for daily complex work with moderate latency.',
    ref(cmpFableOpus, 4, 20, 48, 53.0, 33.1, 7.1, 2.45)),
  pub('claude-opus-5-5', 'low', ['writing', 'quick', 'scout'],
    'Fastest Opus 5.5 tier; lower coding/terminal benchmark scores than medium/high.',
    ref(cmpFableOpus, 4, 20, 35, 31.3, 15.8, 3.1, 0.98)),

  // --- Anthropic Claude Sonnet 5.5 (all 5 efforts verified) ---
  pub('claude-sonnet-5-5', 'max', ['frontend-engineering', 'backend-data', 'code-review', 'deep', 'debugging'],
    'Top-tier terminal score (65.2%) on Sonnet 5.5 max; long AA task time compared with lower efforts.',
    ref(cmpOpusSonnet, 2, 10, 55, 65.2, 41.9, 31.4, 10.02)),
  pub('claude-sonnet-5-5', 'xhigh', ['frontend-engineering', 'backend-data', 'debugging', 'code-review'],
    'Strong terminal and agentic coding balance on Sonnet 5.5 at lower API cost than Opus.',
    ref(cmpOpusSonnet, 2, 10, 50, 56.6, 35.6, 14.1, 4.09)),
  pub('claude-sonnet-5-5', 'high', ['frontend-engineering', 'debugging', 'writing', 'verification-automation', 'visual-engineering'],
    'Anthropic default Sonnet 5.5 effort for everyday engineering, frontend work and writing.',
    ref(cmpOpusSonnet, 2, 10, 41, 43.9, 25.5, 7.3, 1.64)),
  pub('claude-sonnet-5-5', 'medium', ['writing', 'quick', 'scout', 'frontend-engineering'],
    'Fast Sonnet 5.5 setting for well-specified tasks and prose; reduced deep coding score.',
    ref(cmpOpusSonnet, 2, 10, 31, 30.3, 11.0, 3.7, 0.78)),
  pub('claude-sonnet-5-5', 'low', ['quick', 'scout', 'writing'],
    'Lowest-latency Sonnet 5.5 tier for chat and straightforward edits.',
    ref(cmpOpusSonnet, 2, 10, 26, 20.2, 7.1, 2.6, 0.51)),

  // --- Anthropic Claude Haiku 5.5 (all 5 efforts verified) ---
  pub('claude-haiku-5-5', 'max', ['quick', 'scout', 'verification-automation', 'debugging'],
    'High-efficiency Haiku 5.5 max effort; strong coding value per dollar for bounded subagent tasks.',
    ref(cmpSonnetHaiku, 0.1, 0.5, 37, 33.3, 34.9, 15.0, 0.41)),
  pub('claude-haiku-5-5', 'xhigh', ['quick', 'scout', 'verification-automation'],
    'Fast low-cost Haiku 5.5 tier for bounded investigations and routine test runs.',
    ref(cmpSonnetHaiku, 0.1, 0.5, 35, 28.8, 29.9, 10.0, 0.25)),
  pub('claude-haiku-5-5', 'high', ['quick', 'scout', 'verification-automation', 'writing'],
    'Low-cost Haiku 5.5 high tier for classification, scouting and simple fixes.',
    ref(cmpSonnetHaiku, 0.1, 0.5, 30, 22.7, 23.2, 6.8, 0.16)),
  pub('claude-haiku-5-5', 'medium', ['quick', 'scout', 'writing'],
    'Default Haiku 5.5 effort for high-throughput routing, extraction and fast lookups.',
    ref(cmpSonnetHaiku, 0.1, 0.5, 25, 15.2, 16.1, 4.2, 0.0918)),
  pub('claude-haiku-5-5', 'low', ['quick', 'scout'],
    'Fastest Haiku 5.5 tier for ultra-cheap classification and retrieval.',
    ref(cmpSonnetHaiku, 0.1, 0.5, 19, 12.6, 8.0, 2.3, 0.0438)),

  // --- xAI Grok 4.7 (3 efforts verified) ---
  pub('grok-4.7', 'xhigh', ['debugging', 'code-review', 'writing', 'visual-engineering'],
    'Top Grok 4.7 effort available via Copilot and xAI subscriptions; 500K multimodal context.',
    ref(cmpGrok47, 2, 6, 35, 24.2, 28.9, 22.2, 7.77)),
  pub('grok-4.7', 'high', ['debugging', 'writing', 'visual-engineering'],
    'Standard high-effort Grok 4.7 tier with comparable index to xhigh at lower AA task time.',
    ref(cmpGrok47, 2, 6, 35, 24.7, 27.5, 18.6, 6.18)),
  pub('grok-4.7', 'low', ['quick', 'scout', 'writing'],
    'Faster low-effort Grok 4.7 tier for routine questions and lightweight edits.',
    ref(cmpGrok47, 2, 6, 31, 16.2, 21.8, 9.4, 2.92)),

  // --- Domestic Coding Plans (AA v5.0.2 verified) ---
  pub('kimi-k3.1-pro', 'default', ['deep', 'backend-data', 'debugging', 'verification-automation', 'visual-engineering'],
    'Leading Terminal-Bench 4.1 score (68.2%) among open-weight / Coding Plan models; 1M multimodal context.',
    ref(cmpGlmKimi, 2, 10, 47, 68.2, 25.5, 35.0, 3.68)),
  pub('qwen4-max', 'default', ['deep', 'backend-data', 'debugging', 'visual-engineering', 'writing'],
    'Alibaba Bailian flagship with strong overall index (43) and terminal execution (47.5%); multimodal 984K context.',
    ref(cmpQwenDs, 1.5, 4.5, 43, 47.5, 26.5, 20.2, 3.27)),
  pub('glm-5.3', 'max', ['backend-data', 'debugging', 'code-review', 'deep'],
    'Zhipu Coding Plan flagship reasoning model (text-only, 1M context) with solid Terminal-Bench 4.1 (40.9%).',
    ref(cmpGlmKimi, 1.4, 4.4, 32, 40.9, 21.6, 24.3, 5.01)),
  pub('glm-5.3', 'low', ['quick', 'scout', 'debugging'],
    'Faster low-effort GLM-5.3 mode (text-only) cutting AA reference time in half compared with max.',
    ref(cmpGlmKimi, 1.4, 4.4, 23, 34.8, 12.7, 11.8, 1.57)),
  pub('glm-5.3-flash', 'max', ['quick', 'scout', 'visual-engineering', 'frontend-engineering'],
    'Multimodal Zhipu Coding Plan model (text + image, 1M context) at very low API unit price.',
    ref(cmpDsProGlmFlash, 0.15, 0.5, 28, 32.8, 17.2, 41.0, 0.58)),
  pub('deepseek-v4.1-flash', 'max', ['debugging', 'quick', 'scout', 'verification-automation', 'visual-engineering'],
    'Fast multimodal DeepSeek V4.1 Flash (1M context) with competitive FrontierCode (28.2%) and low AA task cost.',
    ref(cmpQwenDs, 0.3, 1.2, 32, 32.3, 28.2, 13.9, 0.60)),
  pub('deepseek-v4.1-flash', 'high', ['quick', 'scout', 'writing'],
    'High-effort DeepSeek V4.1 Flash balancing speed and cost for routine coding and search.',
    ref(cmpQwenDs, 0.3, 1.2, 29, 29.8, 16.8, 10.6, 0.46)),
  pub('deepseek-v4.1-flash', 'none', ['quick', 'scout', 'writing'],
    'Non-reasoning DeepSeek V4.1 Flash mode for fast prose and simple transformations.',
    ref(cmpQwenDs, 0.3, 1.2, 19, 9.1, 6.1, 6.9, 0.43)),
  pub('deepseek-v4-pro', 'max', ['backend-data', 'code-review', 'writing'],
    'Text-only DeepSeek V4 Pro 0813 max-effort reasoning reference (1M context).',
    ref(cmpDsProGlmFlash, 1.32, 3.96, 23, 14.1, 17.1, 20.9, 1.77)),
  pub('deepseek-v4-pro', 'high', ['backend-data', 'writing', 'quick'],
    'Default high-effort DeepSeek V4 Pro 0813 tier (text-only).',
    ref(cmpDsProGlmFlash, 1.32, 3.96, 21, 6.1, 16.7, 15.0, 0.85)),
  pub('deepseek-v4-pro', 'none', ['writing', 'quick'],
    'Non-reasoning DeepSeek V4 Pro 0813 mode (text-only).',
    ref(cmpDsProGlmFlash, 1.32, 3.96, 13, 1.5, 10.3, 16.2, 0.98)),
  pub('MiniMax-M3', 'default', ['quick', 'scout', 'visual-engineering', 'writing'],
    'MiniMax Coding Plan 1M multimodal model; modest FrontierCode (23.0%) with low Terminal-Bench score.',
    ref(cmpGlmMinimax, 0.3, 1.2, 19, 2.0, 23.0, 15.9, 1.29)),
]);

const publicBenchmarkIndex = new Map<string, PublicModelBenchmark>(
  MODEL_BENCHMARKS.map(entry => [JSON.stringify([entry.model, entry.effort]), entry]),
);

export function benchmarkForModel(
  model: string,
  effort: string,
  benchmarks: readonly PublicModelBenchmark[] = MODEL_BENCHMARKS,
): PublicModelBenchmark | undefined {
  if (benchmarks === MODEL_BENCHMARKS) return publicBenchmarkIndex.get(JSON.stringify([model, effort]));
  return benchmarks.find(entry => entry.model === model && entry.effort === effort);
}

const acp = 'antigravity-acp';
const subscription = 'openai-codex';
const claudeSub = 'claude-code';

/**
 * Route-specific subscription evidence cards (including bridge context ceilings and personal-plan
 * availability flags). Smart mode checks exact route overrides here first, then falls back to
 * verified model-level public benchmarks in MODEL_BENCHMARKS while preserving route caps.
 */
export const MODEL_EVIDENCE: readonly ModelEvidence[] = Object.freeze([
  card(subscription, 'gpt-6.2-astra', 'high', ['backend-data', 'code-review'],
    'Strong repository/terminal benchmarks; consider for multi-file correctness, data contracts and reviews. Not a measured local pass rate.',
    ref(cmpCodex, 8, 40, 60, 62.1, 47.1, 7.4, 2.07)),
  card(subscription, 'gpt-6.2-astra', 'xhigh', ['deep', 'ultrabrain'],
    'Consider when cross-module dependencies or difficult reasoning justify more inference time than Astra high.',
    ref(cmpCodex, 8, 40, 62, 66.2, 49.0, 9.5, 2.52)),
  card(subscription, 'gpt-6.2-sol', 'high', ['debugging', 'verification-automation', 'quick', 'unspecified', 'scout'],
    'Consider for bounded code investigation, fixes and tests. Lower public API cost and inference time than Astra high. Not a measured local delivery cost.',
    ref(cmpCodex, 2, 10, 55, 58.1, 40.2, 5.4, 0.56)),
  // Official Antigravity limit is "up to 512K"; bound even a generic 1M discovery fallback.
  // This ceiling does not certify that the account actually has this much usable context.
  Object.freeze({ ...card(acp, 'gemini-4-neon', 'high', ['visual-engineering', 'frontend-engineering'],
    'Local preference for visual and interactive work. Public coding evaluations do not establish screenshot fidelity or bridge image delivery.',
    ref(cmpNeonHydro, 3, 15, 60, 63.6, 43.3, 15.2, 3.74)), contextTokens: 512_000 }),
  card(acp, 'gemini-4-hydrogen', 'high', ['writing', 'quick', 'verification-automation', 'scout'],
    'Consider for docs, bounded searches, quick fixes and well-defined tests. Google positions Hydrogen for routine execution. Writing quality is not measured by terminal scores.',
    ref(cmpNeonHydro, 1.5, 7.5, 51, 56.1, 36.3, 8.9, 1.87)),
  card(acp, 'gemini-4-carbon', 'high', ['artistry', 'ultrabrain', 'deep'],
    'Strong terminal/scientific reasoning and distinct creative directions; high public inference cost and time.',
    ref(cmpNeonCarbon, 4, 20, 60, 66.2, 40.6, 34.3, 7.76)),
  Object.freeze({ ...card(acp, 'gemini-3.8-flash', 'low', ['scout'],
    'Historical personal-plan route. Flash was removed from personal Antigravity plans on 2026-11-30; Enterprise still lists it. AA benchmarks high, not low.',
    ref(aa + 'gemini-3-8-flash', 0.75, 3.75, null, null, null, null, null)), retired: true as const }),
  // The exact high column confirmed for Sol 6.1 uses the earlier AA v5.0.1 suite; do not mix suites or use Max figures.
  card(subscription, 'gpt-6.1-sol', 'high', ['backend-data', 'code-review'],
    'OpenAI positions Sol 6.1 for complex coding and professional work. No matching AA v5.0.2 high-effort scores verified here; do not infer them from Sol 6.2.',
    ref(cmpSol61, 2, 10, null, null, null, null, null)),
  card(subscription, 'gpt-6.1-terra', 'high', ['visual-engineering', 'writing'],
    'Consider for screen interpretation, visual reasoning or clear prose. Provider positioning, not a measured local pass rate; provider image support does not prove delivery to the child.',
    ref(cmpTerra, 1, 5, 43, 42.9, 37.5, 4.5, 0.26)),
  Object.freeze({ ...card(acp, 'gemini-4-argon', 'high', ['deep'],
    'Enterprise-only on Antigravity since 2026-11-30. Research reference for complex coding and reasoning, not a personal subscription candidate or an API-wide retirement.',
    ref(cmpArgonCarbon, 4, 20, 51, null, null, 24.6, 7.06)), retired: true as const }),
  // Primary Claude subscription routes (Claude Pro/Max / Claude Code & Antigravity paid plans)
  card(claudeSub, 'claude-fable-5-2', 'high', ['ultrabrain', 'deep', 'backend-data', 'code-review', 'artistry'],
    'Anthropic default effort for Fable 5.2; leads FrontierCode-AA 2.0 with high AA reference cost and latency.',
    ref(cmpFableOpus, 8, 40, 62, 60.1, 49.1, 15.2, 9.08)),
  card(claudeSub, 'claude-opus-5-5', 'xhigh', ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    'Strong long-running agentic coding and multi-file reasoning on Claude subscriptions.',
    ref(cmpFableOpus, 4, 20, 58, 59.6, 44.2, 16.1, 6.05)),
  card(claudeSub, 'claude-sonnet-5-5', 'high', ['frontend-engineering', 'debugging', 'writing', 'verification-automation'],
    'Balanced everyday Claude coding and writing tier; higher coding/terminal scores require xhigh or max.',
    ref(cmpOpusSonnet, 2, 10, 41, 43.9, 25.5, 7.3, 1.64)),
  card(acp, 'claude-opus-5-5', 'xhigh', ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    'Partner Claude Opus 5.5 route available on paid Google AI Pro, Ultra and Enterprise Antigravity plans.',
    ref(cmpFableOpus, 4, 20, 58, 59.6, 44.2, 16.1, 6.05)),
  card(acp, 'claude-sonnet-5-5', 'high', ['frontend-engineering', 'debugging', 'writing', 'verification-automation'],
    'Partner Claude Sonnet 5.5 route available on paid Google AI Pro, Ultra and Enterprise Antigravity plans.',
    ref(cmpOpusSonnet, 2, 10, 41, 43.9, 25.5, 7.3, 1.64)),
]);
