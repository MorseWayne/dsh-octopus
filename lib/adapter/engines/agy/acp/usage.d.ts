import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import type { AcpUsage } from './protocol.ts';
/**
 * agy reports `inputTokens` as the UNCACHED prompt only (a cached call arrives as e.g. 2,316 input +
 * 35,595 cache read), which is exactly DSH's `inputTokens` bucket, so nothing is subtracted.
 * The total is kept only when DSH's token meter would accept it; otherwise it is derived.
 */
export declare function mapUsage(raw: AcpUsage): TokenUsage;
/**
 * Terminal fallback used only when agy's per-call transcript is unavailable.
 * If a completed prompt has no ACP usage, retain the occupancy-only context sample.
 *
 * DSH derives context occupancy from the prompt side of the latest usage sample, but the ACP
 * `session/prompt` usage is cumulative over every internal model call of the run, so its prompt side
 * can exceed the context window. Scale it down to the live `usage_update.used` occupancy while keeping
 * the run's cache-hit ratio, instead of dropping the cache buckets.
 */
export declare function mapContextUsage(raw: AcpUsage | undefined, contextUsed: number | undefined): TokenUsage | undefined;
