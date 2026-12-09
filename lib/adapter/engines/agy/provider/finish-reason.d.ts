import type { FinishReason } from '@deepseek-ai/dsh-llm';
export type ToolIssue = 'failed' | 'unknown';
/** A prompt response is terminal, but is not necessarily a completed answer. Never echo a peer-defined reason. */
export declare function acpFinishReason(stopReason: unknown, toolIssue?: ToolIssue): FinishReason;
