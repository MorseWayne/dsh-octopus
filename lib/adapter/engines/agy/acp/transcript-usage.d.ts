import type { TokenUsage } from '@deepseek-ai/dsh-llm';
/**
 * Exact usage of ONE internal agy model call.
 *
 * `agy acp` only streams `usage_update { used, size }` and returns a per-prompt cumulative usage in the
 * `session/prompt` response; neither can be split across the DSH steps a mirrored run produces. agy does
 * write every model call (`PLANNER_RESPONSE`) with its own counters to
 * `<appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`, where `input_tokens` is the
 * UNCACHED part of the prompt and `cache_read_tokens` the cached part.
 */
export interface CallUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens?: number | undefined;
}
export interface CallUsageSource {
    /** True once the transcript file has been found. */
    readonly available: boolean;
    /** Unseen completed model calls appended since the previous poll. */
    poll(): CallUsage[];
}
/** agy's app data directories for an account environment, most specific first. */
export declare function antigravityAppDataDirs(env?: NodeJS.ProcessEnv): string[];
export declare function transcriptCandidates(conversationId: string, env?: NodeJS.ProcessEnv): string[];
/** Counters of one transcript record: flat on the record (agy >= 1.5.12) or nested in a usage object. */
export declare function extractCallUsage(rec: Record<string, unknown>): CallUsage | null;
/**
 * Merge model calls that fall into one DSH step: the prompt side takes the LATEST call so DSH's
 * context-pressure reading stays the real occupancy; generation sums across calls.
 */
export declare function mergeCallUsage(cur: CallUsage | null, next: CallUsage): CallUsage;
/** DSH sample with both cache buckets and an exact total, so the per-turn usage disclosure accepts it. */
export declare function callUsageToTokenUsage(u: CallUsage): TokenUsage;
/**
 * Incremental tailer over agy's transcript. It starts at the size each candidate had when the turn
 * began, so older turns are never replayed, and splits on raw newline bytes so UTF-8 is never torn.
 */
export declare class TranscriptUsageTailer implements CallUsageSource {
    private file;
    private offset;
    private remainder;
    private readonly baseline;
    private readonly seen;
    private readonly candidates;
    constructor(candidates: readonly string[]);
    get available(): boolean;
    poll(): CallUsage[];
    private read;
    private parse;
}
