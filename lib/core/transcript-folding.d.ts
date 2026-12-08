/**
 * Pure, browser-safe transcript step grouping for long local agent runs.
 * Collapses settled runs of 2+ consecutive thinking/tool items into one
 * expandable summary row while keeping live trailing steps expanded.
 */
import type { LocalAgentTranscriptItem } from './local-agent-runs.ts';
export type TranscriptStepItem = Extract<LocalAgentTranscriptItem, {
    kind: 'thinking' | 'tool';
}>;
export interface TranscriptStepGroup {
    kind: 'step-group';
    id: string;
    items: TranscriptStepItem[];
    thinkingCount: number;
    toolCount: number;
    failedToolCount: number;
    hasRunning: boolean;
    defaultCollapsed: boolean;
}
export type GroupedTranscriptEntry = {
    kind: 'item';
    item: LocalAgentTranscriptItem;
} | TranscriptStepGroup;
export declare function groupTranscriptEntries(transcript: readonly LocalAgentTranscriptItem[], runIsLive: boolean): GroupedTranscriptEntry[];
