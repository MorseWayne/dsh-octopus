/**
 * Pure, browser-safe transcript step grouping for long local agent runs.
 * Collapses settled runs of 2+ consecutive thinking/tool items into one
 * expandable summary row while keeping live trailing steps expanded.
 */
import type { LocalAgentTranscriptItem } from './local-agent-runs.ts';

export type TranscriptStepItem = Extract<LocalAgentTranscriptItem, { kind: 'thinking' | 'tool' }>;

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

export type GroupedTranscriptEntry =
  | { kind: 'item'; item: LocalAgentTranscriptItem }
  | TranscriptStepGroup;

function isStepItem(item: LocalAgentTranscriptItem): item is TranscriptStepItem {
  return item.kind === 'thinking' || item.kind === 'tool';
}

export function groupTranscriptEntries(
  transcript: readonly LocalAgentTranscriptItem[],
  runIsLive: boolean,
): GroupedTranscriptEntry[] {
  const output: GroupedTranscriptEntry[] = [];
  let buffer: TranscriptStepItem[] = [];

  const flush = (followedBySettlingItem: boolean) => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      output.push({ kind: 'item', item: buffer[0]! });
      buffer = [];
      return;
    }
    let thinkingCount = 0;
    let toolCount = 0;
    let failedToolCount = 0;
    let hasRunning = false;
    for (const item of buffer) {
      if (item.kind === 'thinking') {
        thinkingCount += 1;
        if (item.streaming) hasRunning = true;
      } else {
        toolCount += 1;
        if (item.status === 'failed') failedToolCount += 1;
        if (item.status === 'running') hasRunning = true;
      }
    }
    const isActiveTrailing = runIsLive && !followedBySettlingItem;
    const defaultCollapsed = !isActiveTrailing && !hasRunning;
    output.push({
      kind: 'step-group',
      id: `grp-${buffer[0]!.id}`,
      items: buffer,
      thinkingCount,
      toolCount,
      failedToolCount,
      hasRunning,
      defaultCollapsed,
    });
    buffer = [];
  };

  for (const item of transcript) {
    if (isStepItem(item)) {
      buffer.push(item);
    } else {
      flush(item.kind === 'message' || item.kind === 'user');
      output.push({ kind: 'item', item });
    }
  }
  flush(false);
  return output;
}
