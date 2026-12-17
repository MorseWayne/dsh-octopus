import * as React from 'react';
import {
  safeSlice,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
} from '../../../core/local-agent-runs.ts';
import { fetchLocalAgentTurnResult } from '../../local-agent-runs-client.ts';

export const LEGACY_TRUNCATED_SUFFIX = '\n… (truncated)';
export const HUGE_OUTPUT_THRESHOLD = 200_000;
export const HUGE_OUTPUT_INITIAL_CHARS = 64_000;

export type TurnFullOutputEntry =
  | { status: 'loading' }
  | { status: 'loaded'; text: string; totalChars: number; archived: boolean }
  | { status: 'expired' }
  | { status: 'error'; error: string };

export function isClippedMessageText(text: string): boolean {
  return text.endsWith(LEGACY_TRUNCATED_SUFFIX);
}

export function isMessageItemTruncated(
  item: Extract<LocalAgentTranscriptItem, { kind: 'message' }>,
): boolean {
  return item.truncated === true || isClippedMessageText(item.text);
}

export function isFallbackResponseTruncated(
  run: Pick<LocalAgentRunSnapshot, 'responseTruncated'>,
  text?: string,
): boolean {
  return Boolean(text) && (run.responseTruncated === true || isClippedMessageText(text!));
}

function parsePositiveTurn(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Determine the turn number for each `message` item in a transcript, supporting
 * both structured `item.turn` and legacy runs via `user-turn-<n>`,
 * `final-response-t<n>`, `t<n>-message-...`, and single-turn fallback.
 *
 * When a multi-turn run (`totalTurns > 1`) has evicted earlier `user-turn-<n>`
 * markers from the head of the transcript, ambiguous legacy messages without
 * an explicit turn or reliable anchor are omitted (left unhydrated) rather than
 * misassigned to the latest turn.
 */
export function inferTranscriptMessageTurns(
  transcript: readonly LocalAgentTranscriptItem[],
  totalTurns: number,
): Map<string, number> {
  const result = new Map<string, number>();
  const safeTotalTurns = Number.isSafeInteger(totalTurns) && totalTurns >= 1 ? totalTurns : 1;
  let currentTurn: number | undefined;

  for (const item of transcript) {
    if (item.kind === 'user') {
      if (typeof item.turn === 'number' && Number.isSafeInteger(item.turn) && item.turn >= 1) {
        currentTurn = item.turn;
      } else {
        const match = /^user-turn-(\d+)$/.exec(item.id);
        const parsed = parsePositiveTurn(match?.[1]);
        if (parsed !== undefined) currentTurn = parsed;
      }
      continue;
    }
    if (item.kind !== 'message') continue;

    let turn: number | undefined;
    if (typeof item.turn === 'number' && Number.isSafeInteger(item.turn) && item.turn >= 1) {
      turn = item.turn;
      currentTurn = turn;
    } else {
      const finalMatch = /^final-response-t(\d+)$/.exec(item.id);
      const parsedFinal = parsePositiveTurn(finalMatch?.[1]);
      if (parsedFinal !== undefined) {
        turn = parsedFinal;
      } else {
        const prefixedMatch = /^t(\d+)-message(?:-|$)/.exec(item.id);
        const parsedPrefixed = parsePositiveTurn(prefixedMatch?.[1]);
        if (parsedPrefixed !== undefined) {
          turn = parsedPrefixed;
        } else if (item.id === 'final-response') {
          turn = currentTurn ?? 1;
        } else if (currentTurn !== undefined) {
          turn = currentTurn;
        } else if (safeTotalTurns <= 1) {
          turn = 1;
        }
      }
    }
    if (turn !== undefined) {
      result.set(item.id, turn);
    }
  }
  return result;
}

/**
 * Identify which message items in settled turns should be hydrated from
 * authoritative turn-history.
 *
 * Only the final (`last`) `kind === 'message'` item of each turn can map to
 * that turn's authoritative response, and it is hydrated only if that final
 * message itself is truncated. Earlier truncated messages (e.g. long pre-tool
 * narration followed by a shorter final answer) are never overwritten.
 */
export function findHydratableMessageTurns(
  transcript: readonly LocalAgentTranscriptItem[],
  run: Pick<LocalAgentRunSnapshot, 'turns' | 'responseTruncated'>,
  live: boolean,
  hasMessageInTranscript: boolean,
  fallbackResponse?: string,
): {
  messageTurnById: Map<string, number>;
  fallbackTurn?: number;
  turnsToFetch: number[];
} {
  const latestTurn = Number.isSafeInteger(run.turns) && (run.turns ?? 0) >= 1 ? run.turns! : 1;
  const allTurns = inferTranscriptMessageTurns(transcript, latestTurn);
  const finalMessageByTurn = new Map<number, Extract<LocalAgentTranscriptItem, { kind: 'message' }>>();

  for (const item of transcript) {
    if (item.kind !== 'message') continue;
    const turn = allTurns.get(item.id);
    if (turn === undefined) continue;
    finalMessageByTurn.set(turn, item);
  }

  const messageTurnById = new Map<string, number>();
  const turnSet = new Set<number>();
  for (const [turn, finalItem] of finalMessageByTurn) {
    if (!isMessageItemTruncated(finalItem)) continue;
    const isSettled = !(finalItem.streaming && live) && !(live && turn === latestTurn);
    if (!isSettled) continue;
    messageTurnById.set(finalItem.id, turn);
    turnSet.add(turn);
  }

  let fallbackTurn: number | undefined;
  if (!hasMessageInTranscript && !live && isFallbackResponseTruncated(run, fallbackResponse)) {
    fallbackTurn = latestTurn;
    turnSet.add(latestTurn);
  }

  return {
    messageTurnById,
    ...(fallbackTurn !== undefined ? { fallbackTurn } : {}),
    turnsToFetch: [...turnSet].sort((a, b) => a - b),
  };
}

export function previewHugeOutput(text: string): {
  isHuge: boolean;
  displayText: string;
  shownChars: number;
  totalChars: number;
} {
  if (text.length <= HUGE_OUTPUT_THRESHOLD) {
    return {
      isHuge: false,
      displayText: text,
      shownChars: text.length,
      totalChars: text.length,
    };
  }
  const sliced = safeSlice(text, HUGE_OUTPUT_INITIAL_CHARS);
  return {
    isHuge: true,
    displayText: sliced,
    shownChars: sliced.length,
    totalChars: text.length,
  };
}

export const MAX_TURN_OUTPUT_CACHE_ENTRIES = 64;
const cache = new Map<string, TurnFullOutputEntry>();
const pinnedCounts = new Map<string, number>();
const inFlight = new Map<string, Promise<TurnFullOutputEntry | undefined>>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* ignore subscriber errors */ }
  }
}

function pinCacheKey(key: string): void {
  pinnedCounts.set(key, (pinnedCounts.get(key) ?? 0) + 1);
}

function unpinCacheKey(key: string): void {
  const count = pinnedCounts.get(key) ?? 0;
  if (count <= 1) pinnedCounts.delete(key);
  else pinnedCounts.set(key, count - 1);
}

function evictOneUnpinned(): boolean {
  for (const candidate of cache.keys()) {
    if (!pinnedCounts.has(candidate)) {
      cache.delete(candidate);
      return true;
    }
  }
  return false;
}

function setCacheEntry(key: string, entry: TurnFullOutputEntry): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_TURN_OUTPUT_CACHE_ENTRIES) {
    if (evictOneUnpinned()) continue;
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  notifyListeners();
}

export function turnOutputCacheKey(runId: string, turn: number): string {
  return `${runId}:${turn}`;
}

export function getCachedTurnFullOutput(runId: string, turn: number): TurnFullOutputEntry | undefined {
  return cache.get(turnOutputCacheKey(runId, turn));
}

export function clearTurnFullOutputCache(): void {
  cache.clear();
  inFlight.clear();
  notifyListeners();
}

function resolveTurnResultEntry(
  res: Awaited<ReturnType<typeof fetchLocalAgentTurnResult>>,
): TurnFullOutputEntry | undefined {
  if (!res.notFound && !res.result && !res.error) {
    // Aborted request
    return undefined;
  }
  if (res.notFound || (res.result && typeof res.result.response !== 'string')) {
    return { status: 'expired' };
  }
  if (res.result && typeof res.result.response === 'string') {
    return {
      status: 'loaded',
      text: res.result.response,
      totalChars: res.result.totalChars ?? res.result.response.length,
      archived: Boolean(res.result.archived),
    };
  }
  return { status: 'error', error: res.error ?? 'fetch_failed' };
}

export function ensureTurnFullOutput(
  runId: string,
  turn: number,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<TurnFullOutputEntry | undefined> {
  const key = turnOutputCacheKey(runId, turn);
  const signal = options?.signal;
  if (signal?.aborted) return Promise.resolve(undefined);
  if (!options?.force) {
    const cached = cache.get(key);
    if (cached && cached.status !== 'loading') return Promise.resolve(cached);
    const pending = inFlight.get(key);
    if (pending && !signal) return pending;
  }
  const task = fetchLocalAgentTurnResult(runId, turn, signal)
    .then(res => {
      if (signal?.aborted) return undefined;
      const entry = resolveTurnResultEntry(res);
      if (!entry) return undefined;
      setCacheEntry(key, entry);
      return entry;
    })
    .catch(err => {
      if (signal?.aborted) return undefined;
      const entry: TurnFullOutputEntry = {
        status: 'error',
        error: err instanceof Error ? err.message : 'fetch_failed',
      };
      setCacheEntry(key, entry);
      return entry;
    })
    .finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
  if (!signal) inFlight.set(key, task);
  return task;
}

export function useTurnFullOutputs(
  runId: string,
  turns: readonly number[],
): {
  entries: ReadonlyMap<number, TurnFullOutputEntry>;
  retry: (turn: number) => void;
} {
  const [local, setLocal] = React.useState<{
    runId: string;
    entries: ReadonlyMap<number, TurnFullOutputEntry>;
  }>(() => ({ runId, entries: new Map() }));
  const [retryToken, setRetryToken] = React.useState<{ runId: string; turn: number; seq: number } | null>(null);

  const localRef = React.useRef(local);
  localRef.current = local;
  const activeRunIdRef = React.useRef(runId);
  activeRunIdRef.current = runId;
  const controllersRef = React.useRef<Map<string, AbortController>>(new Map());
  const pinnedRef = React.useRef<Set<string>>(new Set());
  const lastRetrySeqRef = React.useRef(0);

  // Abort all active fetches and release pins on unmount.
  React.useEffect(() => () => {
    for (const ctrl of controllersRef.current.values()) ctrl.abort();
    controllersRef.current.clear();
    for (const key of pinnedRef.current) unpinCacheKey(key);
    pinnedRef.current.clear();
  }, []);

  const turnsKey = turns.join(',');
  React.useEffect(() => {
    const neededKeys = new Set<string>();
    if (runId) {
      for (const turn of turns) neededKeys.add(turnOutputCacheKey(runId, turn));
    }

    // Update pins for the currently mounted run's turns.
    for (const key of [...pinnedRef.current]) {
      if (!neededKeys.has(key)) {
        unpinCacheKey(key);
        pinnedRef.current.delete(key);
      }
    }
    for (const key of neededKeys) {
      if (!pinnedRef.current.has(key)) {
        pinCacheKey(key);
        pinnedRef.current.add(key);
      }
    }

    // Abort any stale in-flight requests from a previous runId or removed turn.
    for (const [key, ctrl] of [...controllersRef.current.entries()]) {
      if (!neededKeys.has(key)) {
        ctrl.abort();
        controllersRef.current.delete(key);
      }
    }

    if (!runId || !turns.length) return;

    const isFreshRetry = retryToken !== null
      && retryToken.runId === runId
      && retryToken.seq !== lastRetrySeqRef.current;
    const retryTurn = isFreshRetry ? retryToken.turn : undefined;
    if (isFreshRetry) lastRetrySeqRef.current = retryToken.seq;

    const applyEntry = (targetRunId: string, targetTurn: number, entry: TurnFullOutputEntry) => {
      if (activeRunIdRef.current !== targetRunId) return;
      setLocal(prev => {
        const next = prev.runId === targetRunId
          ? new Map(prev.entries)
          : new Map<number, TurnFullOutputEntry>();
        next.set(targetTurn, entry);
        return { runId: targetRunId, entries: next };
      });
    };

    for (const turn of turns) {
      const key = turnOutputCacheKey(runId, turn);
      const forceRetry = retryTurn === turn;
      if (!forceRetry) {
        const existingLocal = localRef.current.runId === runId ? localRef.current.entries.get(turn) : undefined;
        if (existingLocal && existingLocal.status !== 'loading') continue;
        const cached = cache.get(key);
        if (cached && cached.status !== 'loading') {
          applyEntry(runId, turn, cached);
          continue;
        }
        if (controllersRef.current.has(key)) continue;
      } else {
        const existingCtrl = controllersRef.current.get(key);
        if (existingCtrl) {
          existingCtrl.abort();
          controllersRef.current.delete(key);
        }
        applyEntry(runId, turn, { status: 'loading' });
      }

      const controller = new AbortController();
      controllersRef.current.set(key, controller);
      void ensureTurnFullOutput(runId, turn, { force: forceRetry, signal: controller.signal })
        .then(entry => {
          if (controllersRef.current.get(key) === controller) {
            controllersRef.current.delete(key);
          }
          if (!entry || controller.signal.aborted || activeRunIdRef.current !== runId) return;
          applyEntry(runId, turn, entry);
        });
    }
  }, [runId, turnsKey, retryToken]);

  const entries = new Map<number, TurnFullOutputEntry>();
  const localEntries = local.runId === runId ? local.entries : undefined;
  for (const turn of turns) {
    const localEntry = localEntries?.get(turn);
    const cachedEntry = cache.get(turnOutputCacheKey(runId, turn));
    const resolved = localEntry && localEntry.status !== 'loading'
      ? localEntry
      : cachedEntry && cachedEntry.status !== 'loading'
        ? cachedEntry
        : localEntry ?? { status: 'loading' as const };
    entries.set(turn, resolved);
  }

  const retry = React.useCallback((turn: number) => {
    if (!runId) return;
    setRetryToken(prev => ({ runId, turn, seq: (prev?.seq ?? 0) + 1 }));
  }, [runId]);

  return { entries, retry };
}
