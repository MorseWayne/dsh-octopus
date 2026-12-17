import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  COORDINATOR_RESULT_PAGE_BYTES,
  DIRECT_RESULT_PAGE_BYTES,
  LIVE_PROGRESS_RECENT_EVENTS,
  LIVE_PROGRESS_SUMMARY_CHARS,
  NOTICE_PREVIEW_HEAD_CHARS,
  NOTICE_PREVIEW_TAIL_CHARS,
} from '../../core/local-agent-delivery.ts';
import { safeSlice, truncateRunText, type LocalAgentRunEvidence, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
import { reviewStatus } from './root-review-pages.ts';

export const coordinatorWorktreeActions = ['pending', 'inspect', 'diff', 'file_diff', 'status'] as const;

export type LocalResultView = 'full' | 'summary' | 'content' | 'tail';

export interface ResultPageOptions {
  budgetBytes?: number;
  view?: LocalResultView;
  limit?: number;
}

const VALID_VIEWS = new Set<LocalResultView>(['full', 'summary', 'content', 'tail']);
const MAX_COMPACT_CHANGED_FILES = 64;
const MAX_COMPACT_ROUTE_SUMMARY_CHARS = 256;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function isSurrogateSplit(text: string, index: number): boolean {
  return index > 0 && index < text.length
    && /[\uD800-\uDBFF]/.test(text[index - 1]!)
    && /[\uDC00-\uDFFF]/.test(text[index]!);
}

function alignEndBack(text: string, offset: number, len: number): number {
  let end = offset + len;
  if (end > offset && isSurrogateSplit(text, end)) end--;
  return end;
}

function alignStartForward(text: string, start: number): number {
  if (start > 0 && isSurrogateSplit(text, start)) return start + 1;
  return start;
}

/** Surrogate-pair safe head+tail preview for oversized notices and summary views. */
export function buildHeadTailPreview(
  text: string,
  headChars = NOTICE_PREVIEW_HEAD_CHARS,
  tailChars = NOTICE_PREVIEW_TAIL_CHARS,
): string {
  if (text.length <= headChars + tailChars + 64) return text;
  const head = safeSlice(text, headChars);
  const rawTailStart = Math.max(head.length, text.length - tailChars);
  const tailStart = alignStartForward(text, rawTailStart);
  const tail = text.slice(tailStart);
  const omitted = Math.max(0, tailStart - head.length);
  return `${head}\n… (${omitted} chars omitted) …\n${tail}`;
}

/** Bounded, privacy-safe live progress snapshot for an in-flight local agent turn. */
export function localTurnProgress(run: LocalAgentRunSnapshot) {
  const now = Date.now();
  const brief = (text: string) => truncateRunText(text, LIVE_PROGRESS_SUMMARY_CHARS);
  const nonEmpty = run.events.filter(item => item.summary.trim());
  const recentEvents = nonEmpty.slice(-LIVE_PROGRESS_RECENT_EVENTS).map(item => ({
    at: item.at,
    kind: item.kind,
    summary: brief(item.summary),
  }));
  const lastEvent = recentEvents.at(-1);
  const silentSeconds = Math.max(0, Math.round((now - run.updatedAt) / 1000));
  return {
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    silentSeconds,
    ...(run.phaseDetail && { phaseDetail: brief(run.phaseDetail) }),
    ...(lastEvent && { lastEvent }),
    ...(recentEvents.length > 0 && { recentEvents }),
  };
}

/** Caps large changed-file arrays inside evidence so metadata never starves response bodies. */
export function compactEvidence(
  evidence: LocalAgentRunEvidence | undefined,
  maxFiles = MAX_COMPACT_CHANGED_FILES,
): { evidence?: LocalAgentRunEvidence; evidenceChangedFilesTotal?: number } {
  if (!evidence) return {};
  if (!evidence.changedFiles || evidence.changedFiles.length <= maxFiles) {
    return { evidence };
  }
  return {
    evidence: {
      ...evidence,
      changedFiles: evidence.changedFiles.slice(0, maxFiles),
    },
    evidenceChangedFilesTotal: evidence.changedFiles.length,
  };
}

/**
 * Formats a turn result page within an exact escaped JSON UTF-8 byte budget.
 * - Never splits UTF-16 surrogate pairs.
 * - Never silently drops `receipt`, `taskReport`, sanitized `agentMerge`, or `persistenceWarning`.
 * - Supports `full`, `summary`, `content`, and `tail` views plus `limit` and pagination metadata.
 */
export function formatResultPage(
  result: LocalAgentTurnResult,
  offset = 0,
  options: ResultPageOptions = {},
): Record<string, unknown> {
  const budgetBytes = options.budgetBytes ?? COORDINATOR_RESULT_PAGE_BYTES;
  const view: LocalResultView = options.view ?? 'full';
  if (!VALID_VIEWS.has(view)) {
    throw new PreparationRefused(`Invalid local result view: ${String(view)}`);
  }
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new PreparationRefused('Invalid local result limit');
  }

  const field = result.response === undefined ? 'error' : 'response';
  const body = result[field];
  const bodyLen = body?.length ?? 0;

  if (view === 'full' || view === 'content') {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > bodyLen) {
      throw new PreparationRefused('Invalid local result offset');
    }
    if (body !== undefined && offset > 0 && isSurrogateSplit(body, offset)) {
      throw new PreparationRefused('Invalid local result offset: use nextOffset from the previous page');
    }
  } else if (offset !== 0 && (!Number.isSafeInteger(offset) || offset < 0)) {
    throw new PreparationRefused('Invalid local result offset');
  }

  const { agentMerge, response: _response, error: _error, routeSummary, evidence, ...coreMeta } = result;
  const safeMerge = agentMerge ? reviewStatus(agentMerge) : undefined;
  const buildMeta = (compact: boolean): Record<string, unknown> => {
    const ev = compact ? compactEvidence(evidence) : { ...(evidence ? { evidence } : {}) };
    const route = routeSummary === undefined
      ? undefined
      : compact && routeSummary.length > MAX_COMPACT_ROUTE_SUMMARY_CHARS
        ? truncateRunText(routeSummary, MAX_COMPACT_ROUTE_SUMMARY_CHARS)
        : routeSummary;
    return {
      ...coreMeta,
      ...(route !== undefined ? { routeSummary: route } : {}),
      ...ev,
      ...(safeMerge ? { agentMerge: safeMerge } : {}),
    };
  };

  if (body === undefined) {
    const fullMeta = buildMeta(false);
    const meta = jsonBytes(fullMeta) <= budgetBytes ? fullMeta : buildMeta(true);
    const emptyPage = {
      ...meta,
      ...(view !== 'full' ? { view } : {}),
      totalChars: 0,
      totalBytes: 0,
      offset: 0,
      returnedChars: 0,
      remainingChars: 0,
      hasMore: false,
    };
    if (jsonBytes(emptyPage) > budgetBytes) {
      throw new PreparationRefused('Result metadata exceeds the inline budget.');
    }
    return emptyPage;
  }

  const totalChars = body.length;
  const totalBytes = Buffer.byteLength(body, 'utf8');

  if (view === 'summary') {
    const rawPreview = buildHeadTailPreview(body);
    const fullMeta = buildMeta(false);
    const compactMeta = buildMeta(true);
    const makeSummary = (meta: Record<string, unknown>, preview: string) => ({
      ...meta,
      view: 'summary' as const,
      totalChars,
      totalBytes,
      preview,
      hasMore: preview.length < totalChars,
    });
    const fullCandidate = makeSummary(fullMeta, rawPreview);
    if (jsonBytes(fullCandidate) <= budgetBytes) return fullCandidate;
    const compactCandidate = makeSummary(compactMeta, rawPreview);
    if (jsonBytes(compactCandidate) <= budgetBytes) return compactCandidate;
    // Shrink preview cleanly while keeping essential metadata intact.
    if (jsonBytes(makeSummary(compactMeta, '')) > budgetBytes) {
      throw new PreparationRefused('Result metadata exceeds the inline budget.');
    }
    let lo = 0;
    let hi = rawPreview.length;
    let best = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const sliced = safeSlice(rawPreview, mid);
      if (jsonBytes(makeSummary(compactMeta, sliced)) <= budgetBytes) {
        best = sliced;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return makeSummary(compactMeta, best);
  }

  if (view === 'tail') {
    const base: Record<string, unknown> = {
      runId: result.runId,
      turn: result.turn,
      status: result.status,
      view: 'tail',
      ...(result.receipt ? { receipt: result.receipt } : {}),
      ...(result.persistenceWarning ? { persistenceWarning: result.persistenceWarning } : {}),
      totalChars,
      totalBytes,
    };
    const makeTail = (start: number) => ({
      ...base,
      offset: start,
      returnedChars: totalChars - start,
      remainingChars: 0,
      hasMore: false,
      ...(start > 0 ? { truncatedHeadChars: start } : {}),
      [field]: body.slice(start),
    });
    const maxLen = limit !== undefined ? Math.min(limit, totalChars) : totalChars;
    const fullStart = alignStartForward(body, totalChars - maxLen);
    const fullCandidate = makeTail(fullStart);
    if (jsonBytes(fullCandidate) <= budgetBytes) return fullCandidate;
    if (jsonBytes(makeTail(totalChars)) > budgetBytes) {
      throw new PreparationRefused('Result metadata exceeds the inline budget.');
    }
    let lo = 0;
    let hi = maxLen - 1;
    let bestStart = totalChars;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const start = alignStartForward(body, totalChars - mid);
      if (jsonBytes(makeTail(start)) <= budgetBytes) {
        bestStart = start;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return makeTail(bestStart);
  }

  // `view === 'full'` or `view === 'content'`
  let base: Record<string, unknown>;
  if (view === 'content' || offset > 0) {
    base = {
      runId: result.runId,
      turn: result.turn,
      status: result.status,
      ...(view === 'content' ? { view: 'content' } : {}),
      ...(result.persistenceWarning ? { persistenceWarning: result.persistenceWarning } : {}),
      totalChars,
      totalBytes,
      offset,
    };
  } else {
    const fullMeta = { ...buildMeta(false), totalChars, totalBytes, offset: 0 };
    const fullOverhead = jsonBytes({
      ...fullMeta,
      returnedChars: 0,
      remainingChars: totalChars,
      hasMore: totalChars > 0,
      ...(totalChars > 0 ? { nextOffset: totalChars } : {}),
      [field]: '',
    });
    // Compact only bloated non-essential fields (routeSummary / huge changedFiles)
    // when they would consume >40% of the page budget, preserving taskReport / receipt / agentMerge.
    base = totalChars > 0 && fullOverhead > Math.floor(budgetBytes * 0.4)
      ? { ...buildMeta(true), totalChars, totalBytes, offset: 0 }
      : fullMeta;
  }

  const makePage = (end: number) => {
    const slice = body.slice(offset, end);
    const hasMore = end < totalChars;
    return {
      ...base,
      returnedChars: slice.length,
      remainingChars: totalChars - end,
      hasMore,
      ...(hasMore ? { nextOffset: end } : {}),
      [field]: slice,
    };
  };

  const remaining = totalChars - offset;
  const maxLen = limit !== undefined ? Math.min(limit, remaining) : remaining;
  const maxEnd = alignEndBack(body, offset, maxLen);
  const fullCandidate = makePage(maxEnd);
  if (jsonBytes(fullCandidate) <= budgetBytes) return fullCandidate;

  if (maxLen === 0) {
    throw new PreparationRefused('Result metadata exceeds the inline budget.');
  }

  const minUnit = isSurrogateSplit(body, offset + 1) ? 2 : 1;
  if (minUnit > maxLen) {
    // Edge case: `limit: 1` right on a surrogate pair; advance past the single code point.
    const pairCandidate = makePage(offset + minUnit);
    if (jsonBytes(pairCandidate) <= budgetBytes) return pairCandidate;
    throw new PreparationRefused('Result metadata exceeds the inline budget.');
  }

  const minPage = makePage(offset + minUnit);
  if (jsonBytes(minPage) > budgetBytes) {
    throw new PreparationRefused('Result metadata exceeds the inline budget.');
  }

  let lo = minUnit;
  let hi = maxLen - 1;
  let bestEnd = offset + minUnit;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const end = alignEndBack(body, offset, mid);
    if (end <= bestEnd) {
      lo = mid + 1;
      continue;
    }
    if (jsonBytes(makePage(end)) <= budgetBytes) {
      bestEnd = end;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return makePage(bestEnd);
}

/** Coordinator / AGY reverse-MCP bounded result page (28 KiB default budget). */
export function coordinatorResultPage(
  result: LocalAgentTurnResult,
  offset = 0,
  options: ResultPageOptions = {},
): Record<string, unknown> {
  return formatResultPage(result, offset, { budgetBytes: COORDINATOR_RESULT_PAGE_BYTES, ...options });
}

/** Direct (non-AGY, non-coordinator) DSH result page (64 KiB default budget). */
export function resultPage(
  result: LocalAgentTurnResult,
  offset = 0,
  options: ResultPageOptions = {},
): Record<string, unknown> {
  return formatResultPage(result, offset, { budgetBytes: DIRECT_RESULT_PAGE_BYTES, ...options });
}

export function pageItems(
  items: unknown[],
  offset: number,
  budgetBytes = COORDINATOR_RESULT_PAGE_BYTES,
) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) {
    throw new PreparationRefused('Invalid item offset');
  }
  const page: unknown[] = [];
  const makeEnvelope = (slice: unknown[]) => {
    const next = offset + slice.length;
    const hasMore = next < items.length;
    return {
      items: slice,
      totalItems: items.length,
      remainingItems: items.length - next,
      hasMore,
      ...(hasMore ? { nextOffset: next } : {}),
    };
  };
  for (const item of items.slice(offset)) {
    if (jsonBytes(makeEnvelope([...page, item])) > budgetBytes) break;
    page.push(item);
  }
  if (!page.length && offset < items.length) {
    throw new PreparationRefused('Review metadata too large; inspect this task in the workbench.');
  }
  return makeEnvelope(page);
}
