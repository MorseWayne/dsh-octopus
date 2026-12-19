export const USAGE_RANGES = ['session', '7', '30'] as const;
export const USAGE_ENGINES = ['all', 'native', 'agy'] as const;
export type UsageEngine = typeof USAGE_ENGINES[number];
export const USAGE_SOURCES = ['main', 'all', 'codex', 'agy', 'other'] as const;
export type UsageSource = typeof USAGE_SOURCES[number];
export type WorkerSource = Exclude<UsageSource, 'main' | 'all'>;
export interface UsageQuery {
  engine?: UsageEngine;
  range: typeof USAGE_RANGES[number];
  source: UsageSource;
  name?: string;
  offset?: number;
}
export interface UsageCount {
  name: string;
  calls: number;
  turns: number;
  success: number;
  failed: number;
  last: number;
}
export interface UsageRecord {
  time: number;
  engine?: Exclude<UsageEngine, 'all'>;
  source: Exclude<UsageSource, 'all'>;
  outcome: 'success' | 'failed' | 'unknown';
  sessionId: string;
}
export interface UsageReport {
  sessions: number;
  partial: boolean;
  turns: number;
  since: number | null;
  workerSince: number | null;
  tools: UsageCount[];
  // Only requested tool details are returned. Buckets cover consecutive 24-hour periods, newest first.
  details?: { name: string; records: UsageRecord[]; daily: number[]; next?: number };
}
