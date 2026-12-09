import type { UsageCounter } from './agy-types.ts';
export declare const USAGE_RETENTION_DAYS = 30;
export declare function emptyUsageCounter(): UsageCounter;
export declare function addUsageCounters(a: UsageCounter, b: Partial<UsageCounter>): UsageCounter;
export declare function localDateKey(ms: number): string;
export declare function usageSharePct(part: number, total: number): number;
