import type { AcpUsage } from './protocol.ts';

export function normalizeUsage(usage: AcpUsage | undefined): Record<string, number> | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const key of [
    'inputTokens',
    'cachedReadTokens',
    'cachedWriteTokens',
    'outputTokens',
    'thoughtTokens',
    'totalTokens',
  ] as const) {
    const val = usage[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
      out[key] = val;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function mergeUsage(
  first: Record<string, number> | undefined,
  second: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!first) return second;
  if (!second) return first;
  const merged: Record<string, number> = { ...first };
  for (const [k, v] of Object.entries(second)) {
    merged[k] = (merged[k] ?? 0) + v;
  }
  // A total from just one prompt cannot describe the whole recovery turn.
  if (first.totalTokens === undefined || second.totalTokens === undefined) delete merged.totalTokens;
  return merged;
}
