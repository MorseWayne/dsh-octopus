import { consumeSharedStream, type StreamTopic } from './shared-stream.ts';
import { readSse, reduceRunList, type SseCallbacks } from './run-stream.ts';
import { watchStreamMode } from './stream-budget.ts';
import { DELIVERY_PATH } from '../core/delivery.ts';
import { applyLocalAgentDetailPatch, type DetailCursor } from './features/runs/detail-patch.ts';
import { SESSION_PATH, type SessionAction, type SessionResult } from '../core/agent-sessions.ts';
import * as React from 'react';
import {
  LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_IMAGE_PATH,
  type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection, type LocalAgentImageAttachment,
  LOCAL_AGENT_CANCEL_PATH,
  LOCAL_AGENT_DELETE_PATH,
  LOCAL_AGENT_DIFF_PATH,
  LOCAL_AGENT_DISCARD_PATH,
  LOCAL_AGENT_HANDOFF_PATH,
  LOCAL_AGENT_QUEUE_PATH,
  LOCAL_AGENT_RESUME_PATH,
  LOCAL_AGENT_RUNS_PATH,
  LOCAL_AGENT_STREAM_PATH,
  LOCAL_AGENT_WORKTREES_PATH,
  LOCAL_AGENT_WORKTREES_RECONCILE_PATH,
  LOCAL_AGENT_WORKTREES_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH,
  type WorktreeStorageSnapshot,
  type WorktreeCleanupRequest, type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  visibleInSession, isLocalAgentRunLive,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type LocalAgentRunSnapshot, type LocalAgentDetailPatch, type DiscardPin,
  type LocalAgentTurnResultResponse,
} from '../core/local-agent-runs.ts';
import type { LocalAgentId } from '../core/local-agents.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import { MANUAL_MERGE_PATH, type ManualMember, type ManualMergeRequest } from '../core/manual-merge.ts';

export const LOCAL_AGENT_RUN_TAB_ID = 'dsh-octopus:local-agent-run';
export function localAgentImageUrl(runId: string, imageId: string, baseHref = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/', origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'): string | undefined {
  try {
    const url = new URL(LOCAL_AGENT_IMAGE_PATH, baseHref);
    if (url.origin !== origin) return;
    url.searchParams.set('runId', runId);
    url.searchParams.set('imageId', imageId);
    return url.href;
  } catch { return undefined; }
}
export const LOCAL_AGENT_RUN_TAB_KIND = 'local-agent-run';
export const LOCAL_AGENT_RUN_ADDRESS_PREFIX = 'dsh-resource://local-agent/run/';

export function localAgentRunAddress(runId: string, view?: 'diff' | 'handoff'): string {
  return `${LOCAL_AGENT_RUN_ADDRESS_PREFIX}${encodeURIComponent(runId)}${view ? '?view=' + view : ''}`;
}

export function parseLocalAgentRunAddress(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== 'local-agent') return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 2 || parts[0] !== 'run') return undefined;
  try {
    const runId = decodeURIComponent(parts[1]!).trim();
    return runId || undefined;
  } catch {
    return undefined;
  }
}

type OpenRunHandler = (runId: string, view?: 'diff' | 'handoff') => void;
let sidebarOpener: OpenRunHandler | undefined;

export function registerLocalAgentSidebarOpener(opener: OpenRunHandler | undefined): () => void {
  sidebarOpener = opener;
  return () => {
    if (sidebarOpener === opener) sidebarOpener = undefined;
  };
}

export function canOpenLocalAgentRunInSidebar(): boolean {
  return sidebarOpener !== undefined;
}

export function openLocalAgentRunInSidebar(runId: string, view?: 'diff' | 'handoff'): boolean {
  if (!sidebarOpener || !runId) return false;
  try {
    sidebarOpener(runId, view);
    return true;
  } catch {
    return false;
  }
}

export function localAgentRunsUrl(
  baseHref: string,
  origin: string,
  query?: string | { sessionId?: string; runId?: string },
): URL | undefined {
  try {
    const url = new URL(LOCAL_AGENT_RUNS_PATH, baseHref);
    if (typeof query === 'string') {
      if (query) url.searchParams.set('sessionId', query);
    } else if (query?.runId) {
      url.searchParams.set('runId', query.runId);
    } else if (query?.sessionId) {
      url.searchParams.set('sessionId', query.sessionId);
    }
    return url.origin === origin ? url : undefined;
  } catch {
    return undefined;
  }
}

export function localAgentCancelUrl(baseHref: string, origin: string): URL | undefined {
  try {
    const url = new URL(LOCAL_AGENT_CANCEL_PATH, baseHref);
    return url.origin === origin ? url : undefined;
  } catch {
    return undefined;
  }
}

async function fetchRoute(
  pathname: string,
  init: RequestInit,
  query?: Record<string, string>,
): Promise<Response | undefined> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return undefined;
  const url = new URL(pathname, typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href);
  if (url.origin !== window.location.origin) return undefined;
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  return fetch(url.href, init);
}

export async function sessionRequest(action: SessionAction, signal?: AbortSignal): Promise<SessionResult> {
  const res = await fetchRoute(SESSION_PATH, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', ...(signal && { signal }),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(action),
  });
  const body = await res?.json() as (SessionResult & { error?: string }) | undefined;
  if (!res?.ok || !body || !Array.isArray(body.sessions)) throw new Error(body?.error ?? 'unavailable');
  return body;
}

export async function fetchLocalAgentRuns(
  sessionId?: string,
  signal?: AbortSignal,
  omitEvents = false,
): Promise<{ runs: LocalAgentRunSnapshot[]; error?: string }> {
  try {
    const res = await fetchRoute(
      LOCAL_AGENT_RUNS_PATH,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      { ...(omitEvents && { omitEvents: '1' }), ...(sessionId && { sessionId }) },
    );
    if (!res) return { runs: [], error: 'unavailable' };
    if (!res.ok) return { runs: [], error: `HTTP ${res.status}` };
    const body = await res.json() as { runs?: unknown };
    const runs = Array.isArray(body?.runs) ? body.runs as LocalAgentRunSnapshot[] : [];
    return { runs };
  } catch (err) {
    if (signal?.aborted) return { runs: [] };
    return { runs: [], error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

export async function fetchLocalAgentRunDetail(
  runId: string,
  signal?: AbortSignal,
): Promise<{ run?: LocalAgentRunSnapshot; notFound?: boolean; error?: string }> {
  try {
    const res = await fetchRoute(
      LOCAL_AGENT_RUNS_PATH,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      { runId },
    );
    if (!res) return { error: 'unavailable' };
    if (res.status === 404 || res.status === 401 || res.status === 403) return { notFound: true };
    if (!res.ok) return { error: 'HTTP ' + res.status };
    const body = await res.json() as { run?: unknown };
    if (body && typeof body.run === 'object' && body.run !== null && (body.run as LocalAgentRunSnapshot).runId === runId) {
      return { run: body.run as LocalAgentRunSnapshot };
    }
    return { notFound: true };
  } catch (err) {
    if (signal?.aborted) return {};
    return { error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

export async function fetchLocalAgentTurnResult(
  runId: string,
  turn: number,
  signal?: AbortSignal,
): Promise<{ result?: LocalAgentTurnResultResponse; notFound?: boolean; error?: string }> {
  try {
    const res = await fetchRoute(
      LOCAL_AGENT_RUNS_PATH,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      { runId, turn: String(turn), include: 'result' },
    );
    if (!res) return { error: 'unavailable' };
    if (res.status === 404) return { notFound: true };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.json() as Partial<LocalAgentTurnResultResponse> | null;
    if (body && typeof body === 'object' && typeof body.runId === 'string' && typeof body.turn === 'number') {
      return { result: body as LocalAgentTurnResultResponse };
    }
    return { notFound: true };
  } catch (err) {
    if (signal?.aborted) return {};
    return { error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

export async function cancelLocalAgentRun(runId: string, turn: number): Promise<boolean> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_CANCEL_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ runId, turn }),
      cache: 'no-store',
    });
    if (!res?.ok) return false;
    const result = await res.json() as { ok?: boolean };
    return result?.ok === true;
  } catch {
    return false;
  }
}

export async function deleteLocalAgentRun(runId: string, options?: { discardWorktree?: boolean; pin?: DiscardPin; onlySettled?: boolean }): Promise<{ ok: true; runId: string } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_DELETE_PATH, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ runId, ...options }),
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; runId?: string };
    if (!res.ok || body.ok !== true) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    return { ok: true, runId: body.runId ?? runId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
  }
}

interface ResumeOptions {
  expectedTurn?: number;
  accountId?: string;
  model?: string;
  effort?: string;
  images?: LocalAgentImageAttachment[];
}

export async function resumeLocalAgentRun(
  runId: string,
  prompt: string,
  options?: ResumeOptions,
): Promise<{ ok: true; turn: number } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_RESUME_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        runId,
        prompt,
        ...(options?.expectedTurn && { expectedTurn: options.expectedTurn }),
        ...(options?.accountId ? { accountId: options.accountId } : {}),
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.effort ? { effort: options.effort } : {}),
        ...(options?.images?.length ? { images: options.images } : {}),
      }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as { ok?: boolean; turn?: number; error?: string };
    if (!res.ok || body.ok !== true) {
      return { ok: false, error: body.error ?? (res.ok ? 'invalid_response' : `HTTP ${res.status}`) };
    }
    return { ok: true, turn: typeof body.turn === 'number' ? body.turn : 2 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
  }
}

export async function queueLocalAgentAction(
  runId: string,
  req: {
    action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
    expectedTurn?: number;
    itemId?: string;
    prompt?: string;
    images?: LocalAgentImageAttachment[];
    model?: string;
    effort?: string;
  },
): Promise<{ ok: true; queued?: number; steered?: boolean; turn?: number } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_QUEUE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ runId, ...req }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as {
      ok?: boolean;
      queued?: number;
      steered?: boolean;
      turn?: number;
      error?: string;
    };
    if (!res.ok || body.ok !== true) {
      return { ok: false, error: body.error ?? (res.ok ? 'invalid_response' : `HTTP ${res.status}`) };
    }
    return {
      ok: true,
      ...(typeof body.queued === 'number' ? { queued: body.queued } : {}),
      ...(body.steered ? { steered: true } : {}),
      ...(typeof body.turn === 'number' ? { turn: body.turn } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
  }
}

interface HandoffOptions {
  expectedTurn?: number;
  targetAgent: LocalAgentId;
  accountId?: string;
  model?: string;
  effort?: string;
  prompt?: string;
  shareWorktree?: boolean;
  approvalPolicy?: import('../core/agent-adapter.ts').DelegatedApprovalPolicy;
}

export async function handoffLocalAgentRun(
  runId: string,
  req: HandoffOptions,
): Promise<{ ok: true; runId: string; turn: number } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_HANDOFF_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ runId, ...req }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as {
      ok?: boolean;
      runId?: string;
      turn?: number;
      error?: string;
    };
    if (!res.ok || body.ok === false || !body.runId) {
      return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return { ok: true, runId: body.runId, turn: typeof body.turn === 'number' ? body.turn : 1 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
  }
}

async function fetchDiff<T>(
  query: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: true; diff: T } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(
      LOCAL_AGENT_DIFF_PATH,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      query,
    );
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json() as T & { error?: string; diff?: unknown };
    if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    if (typeof body?.diff !== 'string') return { ok: false, error: 'Invalid diff response' };
    return { ok: true, diff: body };
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: 'aborted' };
    return { ok: false, error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

export function fetchLocalAgentDiff(runId: string, options?: { mode?: 'summary' | 'full'; signal?: AbortSignal } | AbortSignal) {
  const opts = options && 'aborted' in options ? { signal: options } : options;
  return fetchDiff<LocalAgentDiffResponse>({ runId, ...(opts?.mode ? { mode: opts.mode } : {}) }, opts?.signal);
}

export function fetchLocalAgentFileDiff(runId: string, path: string, options?: { force?: boolean; signal?: AbortSignal }) {
  return fetchDiff<LocalAgentFileDiffResponse>({ runId, file: path, ...(options?.force ? { force: '1' } : {}) }, options?.signal);
}

export async function requestDelivery(input: import('../core/delivery.ts').DeliveryRequest): Promise<import('../core/delivery.ts').DeliveryResponse> {
  try {
    const response = await fetchRoute(DELIVERY_PATH, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    const data = await response?.json();
    if (response?.ok && data?.ok === true) return data;
    return { ok: false, error: String(data?.error ?? 'unavailable') };
  } catch { return { ok: false, error: 'connection' }; }
}

export async function requestManualMerge(input: ManualMergeRequest, signal?: AbortSignal) {
  const response = await fetchRoute(MANUAL_MERGE_PATH, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input), ...(signal && { signal }),
  });
  if (!response) throw new Error('unavailable');
  const data: unknown = await response.json();
  if ((response.status >= 500 || response.status === 408) &&
      (!data || typeof data !== 'object' || !('batchId' in data || 'plannedCommit' in data))) throw new Error('unavailable');
  if (!response.ok && (!data || typeof data !== 'object' || !('ok' in data) || data.ok !== false))
    throw new Error('invalid_response');
  return data;
}

export function refreshMergeRuns(members: ManualMember[]) {
  for (const m of members) detailChannels.get(m.runId)?.refresh();
  void allRuns.refresh();
}

// The preview intentionally omits runId: a pre-upgrade server must never
// interpret the first click as an instruction to delete the checkout.
async function discardRequest(payload: { previewRunId: string; turn: number } | ({ runId: string } & DiscardPin)) {
  try {
    const res = await fetchRoute(LOCAL_AGENT_DISCARD_PATH, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res?.json().catch(() => null);
    if (!res?.ok || body?.ok !== true) return { ok: false as const, error: String(body?.error ?? 'discard_failed') };
    return { ok: true as const, pin: body.pin as DiscardPin | undefined };
  } catch { return { ok: false as const, error: 'discard_failed' }; }
}

export function discardLocalAgentWorktree(runId: string, pin: DiscardPin) {
  return discardRequest({ runId, ...pin });
}

export function useDiscardConfirmation(run?: LocalAgentRunSnapshot) {
  const [value, setValue] = React.useState<{ key: string; pin?: DiscardPin; error?: string }>();
  const key = JSON.stringify([run?.runId, run?.turns, run?.worktree?.directoryIdentity, run?.worktree?.status, run?.phase]);
  const current = value?.key === key ? value : undefined;
  const cancel = () => setValue(undefined);
  const prepare = async () => {
    if (!run?.turns) return;
    const pending = { key };
    setValue(pending);
    const response = await discardRequest({ previewRunId: run.runId, turn: run.turns });
    const pin = response.ok && response.pin;
    setValue(old => old !== pending ? old : pin && pin.turn === run.turns && /^[0-9a-f]{64}$/.test(pin.token)
      ? { key, pin } : { key, error: response.ok ? 'selection_stale' : response.error });
  };
  return { prepare, cancel, pin: current?.pin, error: current?.error, preparing: !!current && !current.pin && !current.error };
}

type WorktreeError = { ok: false; error: string };
type StorageResult = { ok: true; snapshot: WorktreeStorageSnapshot } | WorktreeError;
type ReconcileResult = { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot } | WorktreeError;

async function worktreeRequest<T>(path: string, payload?: object): Promise<{ ok: true; data: T } | WorktreeError> {
  try {
    const response = await fetchRoute(path, {
      method: payload ? 'POST' : 'GET',
      headers: { accept: 'application/json', ...(payload ? { 'content-type': 'application/json' } : {}) },
      credentials: 'same-origin',
      cache: 'no-store',
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (!response) return { ok: false, error: 'unavailable' };
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.ok === false) {
      return { ok: false, error: typeof data?.error === 'string' ? data.error : `HTTP ${response.status}` };
    }
    if (!Array.isArray((payload ? data?.snapshot : data)?.items) || (payload && data?.ok !== true)) {
      return { ok: false, error: 'invalid_worktree_response' };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'request_failed' };
  }
}

export async function fetchWorktreeStorage(treesOnly = false): Promise<StorageResult> {
  const result = await worktreeRequest<WorktreeStorageSnapshot>(LOCAL_AGENT_WORKTREES_PATH + (treesOnly ? '?scope=trees' : ''));
  return result.ok ? { ok: true, snapshot: result.data } : result;
}

export async function reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }): Promise<ReconcileResult> {
  const result = await worktreeRequest<Extract<ReconcileResult, { ok: true }>>(LOCAL_AGENT_WORKTREES_RECONCILE_PATH, options ?? {});
  if (!result.ok) return result;
  return Array.isArray(result.data.cleaned) && typeof result.data.reconciled === 'number'
    ? result.data : { ok: false, error: 'invalid_worktree_response' };
}

export async function cleanupWorktrees(options: WorktreeCleanupRequest): Promise<WorktreeCleanupResult> {
  const result = await worktreeRequest<Extract<WorktreeCleanupResult, { ok: true }>>(LOCAL_AGENT_WORKTREES_CLEANUP_PATH, options);
  if (!result.ok) return result;
  return Array.isArray(result.data.cleaned) && Array.isArray(result.data.skipped) && typeof result.data.freedBytes === 'number'
    ? result.data : { ok: false, error: 'invalid_worktree_response' };
}

export async function reviewWorktreeCleanup(language: 'en' | 'zh'): Promise<{ ok: true; snapshot: WorktreeStorageSnapshot; verdicts: SmartCleanupVerdict[] } | WorktreeError> {
  const result = await worktreeRequest<{ ok: true; snapshot: WorktreeStorageSnapshot; verdicts: SmartCleanupVerdict[] }>(LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH, { language });
  if (!result.ok) return result;
  return result.data.ok === true && Array.isArray(result.data.verdicts) && Array.isArray(result.data.snapshot?.items)
    ? result.data : { ok: false, error: 'invalid_worktree_response' };
}

// One view per mounted workbench. A tab switch can reuse the display and
// join a pending request, but a completed result never authorizes cleanup.
export function createWorktreeStorageView() {
  let snapshot: WorktreeStorageSnapshot | undefined;
  let pending: Promise<StorageResult> | undefined;
  function track<T extends StorageResult>(request: Promise<T>): Promise<T> {
    const next = request.then(result => {
      if (pending === next && result.ok) snapshot = result.snapshot;
      return result;
    }).finally(() => {
      if (pending === next) pending = undefined;
    });
    pending = next;
    return next;
  }
  return {
    cached: () => snapshot,
    load: (treesOnly = false) => pending ?? track(fetchWorktreeStorage(treesOnly)),
    sizes: async () => {
      const result = await worktreeRequest<{ items: { runId: string; sizeBytes: number }[] }>(LOCAL_AGENT_WORKTREES_PATH + '?scope=sizes');
      return result.ok ? result.data : undefined;
    },
    reconcile: () => track(reconcileWorktrees({ autoClean: false })),
    review: (language: 'en' | 'zh') => track(reviewWorktreeCleanup(language)),
    cleanup: (options: Parameters<typeof cleanupWorktrees>[0]) => track(cleanupWorktrees(options)),
  };
}

// ---------------------------------------------------------------------------
// SSE reader helper (fetch ReadableStream with clean abort + 404 detection)
// ---------------------------------------------------------------------------

function consumeLocalAgentSse(
  query: { runId?: string; delta: '1' | '2' },
  signal: AbortSignal,
  callbacks: SseCallbacks,
) {
  const topic: StreamTopic = query.runId ? { kind: 'detail', runId: query.runId } : { kind: 'list' };
  return consumeSharedStream(topic, signal, callbacks) ?? readSse(() => fetchRoute(
    LOCAL_AGENT_STREAM_PATH,
    { method: 'GET', credentials: 'same-origin', headers: { accept: 'text/event-stream' }, cache: 'no-store', signal },
    query.runId ? query : { ...query, omitEvents: '1' },
  ), signal, callbacks);
}

// ---------------------------------------------------------------------------
// Shared reference-counted list store (SSE primary + polling fallback)
// ---------------------------------------------------------------------------

export interface LocalAgentRunsState {
  runs: readonly LocalAgentRunSnapshot[];
  loading: boolean;
  error?: string;
}

const EMPTY_RUNS: readonly LocalAgentRunSnapshot[] = [];

class RunsListChannel {
  private readonly listeners = new Set<() => void>();
  private state: LocalAgentRunsState = { runs: EMPTY_RUNS, loading: true };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private fetchController: AbortController | undefined;
  private unwatch: (() => void) | undefined;
  private active = false;
  private generation = 0;
  private sseSeq = 0;
  private consecutiveFailures = 0;

  getSnapshot = (): LocalAgentRunsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    // Different views may subscribe with the same callback.
    const notify = () => listener();
    this.listeners.add(notify);
    if (!this.active) {
      this.active = true;
      this.unwatch = watchStreamMode('list', mode => {
        this.disconnect();
        this.consecutiveFailures = 0;
        if (mode === 'stream') void this.connectLoop(this.generation);
        else this.scheduleBackgroundRefresh(this.generation);
      });
    }
    return () => {
      if (!this.listeners.delete(notify) || this.listeners.size) return;
      this.active = false;
      this.disconnect();
      this.unwatch?.();
      this.unwatch = undefined;
    };
  };

  // Keep unread/completion notifications working without holding a background socket.
  private scheduleBackgroundRefresh(gen: number): void {
    this.retryTimer = setTimeout(async () => {
      await this.refresh();
      if (this.active && this.generation === gen) this.scheduleBackgroundRefresh(gen);
    }, 30_000);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  refresh = async (): Promise<void> => {
    if (!this.active) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    (timeout as { unref?: () => void }).unref?.();
    try { await this.fetchOnce(controller.signal); }
    finally { clearTimeout(timeout); }
  };

  private emit(next: LocalAgentRunsState): void {
    this.state = next;
    sharedLocalAgentUnread.observeRuns(next.runs);
    for (const listener of this.listeners) {
      try { listener(); } catch { /* ignore subscriber errors */ }
    }
  }

  private disconnect(): void {
    this.generation++;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = undefined;
    }
    if (this.fetchController) {
      this.fetchController.abort();
      this.fetchController = undefined;
    }
  }

  private async fetchOnce(signal?: AbortSignal): Promise<void> {
    if (!this.active) return;
    const gen = this.generation;
    const seqAtStart = this.sseSeq;
    this.fetchController?.abort();
    const local = new AbortController();
    this.fetchController = local;
    const onAbort = signal ? () => local.abort() : undefined;
    if (signal) {
      if (signal.aborted) local.abort();
      else signal.addEventListener('abort', onAbort!, { once: true });
    }
    let res: Awaited<ReturnType<typeof fetchLocalAgentRuns>>;
    try {
      res = await fetchLocalAgentRuns(undefined, local.signal, true);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (this.fetchController === local) this.fetchController = undefined;
    if (!this.active || gen !== this.generation || local.signal.aborted) return;
    // Drop stale HTTP snapshot if a newer SSE update arrived while this fetch was in flight.
    if (this.sseSeq !== seqAtStart) return;
    if (res.error) {
      this.emit({
        runs: this.state.runs,
        loading: false,
        error: res.error,
      });
      return;
    }
    this.emit({ runs: res.runs, loading: false });
  }

  private async connectLoop(gen: number): Promise<void> {
    if (!this.active || gen !== this.generation) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.controller) this.controller.abort();
    const ctrl = new AbortController();
    this.controller = ctrl;

    const outcome = await consumeLocalAgentSse(
      { delta: '1' },
      ctrl.signal,
      {
        onEvent: (event, data) => {
          if (!this.active || gen !== this.generation) return;
          const runs = reduceRunList(this.state.runs, event, data);
          if (!runs) return;
          this.consecutiveFailures = 0;
          this.sseSeq++;
          this.emit({ runs, loading: false });
        },
      },
    );

    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;

    // Stream closed or errored: fall back to a snapshot fetch, then reconnect with bounded backoff.
    this.consecutiveFailures = outcome === 'error' ? this.consecutiveFailures + 1 : 0;
    await this.fetchOnce(ctrl.signal);
    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
    const delayMs = outcome === 'poll' ? 10_000 : outcome === 'error'
      ? Math.min(8_000, 1_000 * Math.pow(1.6, Math.min(this.consecutiveFailures, 5)))
      : 1_500;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connectLoop(gen);
    }, delayMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}

// The server's session lists are subsets of the same ordered snapshot.
// Cache each projection so useSyncExternalStore can compare it by identity.
const allRuns = new RunsListChannel();

// One lazy index per immutable list, shared by cards, activities and the dock.
// The weak key allows old snapshots to be collected after the last reader leaves.
const indexes = new WeakMap<readonly LocalAgentRunSnapshot[], {
  byId: Map<string, LocalAgentRunSnapshot>;
  sessions: Map<string, LocalAgentRunSnapshot[]>;
}>();

function indexRuns(runs: readonly LocalAgentRunSnapshot[]) {
  let index = indexes.get(runs);
  if (index) return index;
  index = { byId: new Map(), sessions: new Map() };
  for (const run of runs) {
    index.byId.set(run.runId, run);
    const id = run.sessionId;
    if (!id || !visibleInSession(run, id)) continue;
    const bucket = index.sessions.get(id);
    if (bucket) bucket.push(run);
    else index.sessions.set(id, [run]);
  }
  indexes.set(runs, index);
  return index;
}

/** An explicit ID never falls back to a similar call. Scope checks also apply
 * to the selected row, since the workbench retains historical records. */
export function useRunSummary(runId?: string, sessionId?: string,
  fallback?: (runs: readonly LocalAgentRunSnapshot[]) => LocalAgentRunSnapshot | undefined) {
  const read = () => {
    const index = indexRuns(allRuns.getSnapshot().runs);
    if (runId) {
      const run = index.byId.get(runId);
      return sessionId && !visibleInSession(run, sessionId) ? undefined : run;
    }
    if (sessionId) return fallback?.(index.sessions.get(sessionId) ?? EMPTY_RUNS);
  };
  return React.useSyncExternalStore(allRuns.subscribe, read, read);
}

export function observeLocalAgentRunsList(sessionId?: string): {
  getSnapshot: () => LocalAgentRunsState;
  refresh: () => Promise<void>;
  subscribe: (listener: () => void) => () => void;
} {
  if (!sessionId) return allRuns;
  let source: LocalAgentRunsState | undefined;
  let view: LocalAgentRunsState;
  return {
    getSnapshot() {
      const next = allRuns.getSnapshot();
      if (source !== next) {
        const runs = indexRuns(next.runs).sessions.get(sessionId) ?? EMPTY_RUNS;
        if (!source || next.loading !== source.loading || next.error !== source.error ||
            runs.length !== view.runs.length || runs.some((run, i) => run !== view.runs[i])) {
          view = { ...next, runs };
        }
        source = next;
      }
      return view;
    },
    subscribe: allRuns.subscribe,
    refresh: allRuns.refresh,
  };
}

export function useLocalAgentRuns(sessionId?: string): {
  runs: readonly LocalAgentRunSnapshot[];
  loading: boolean;
  error?: string;
  refresh: () => void;
  cancelRun: (runId: string, turn: number) => Promise<boolean>;
  deleteRun: (runId: string, options?: { discardWorktree?: boolean; pin?: DiscardPin; onlySettled?: boolean }) => Promise<{ ok: true; runId: string } | { ok: false; error: string }>;
} {
  const channel = React.useMemo(() => observeLocalAgentRunsList(sessionId), [sessionId]);
  const snapshot = React.useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);

  const cancelRun = React.useCallback(async (runId: string, turn: number) => {
    const ok = await cancelLocalAgentRun(runId, turn);
    if (ok) channel.refresh();
    return ok;
  }, [channel]);
  const deleteRun = React.useCallback(async (runId: string, options?: { discardWorktree?: boolean; pin?: DiscardPin; onlySettled?: boolean }) => {
    const result = await deleteLocalAgentRun(runId, options);
    if (result.ok) channel.refresh();
    return result;
  }, [channel]);

  return {
    runs: snapshot.runs,
    loading: snapshot.loading,
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    refresh: channel.refresh,
    cancelRun,
    deleteRun,
  };
}

// ---------------------------------------------------------------------------
// Single-run full detail hook (SSE real-time stream + immediate 404 stop)
// ---------------------------------------------------------------------------

export interface LocalAgentRunDetailState {
  run?: LocalAgentRunSnapshot;
  loading: boolean;
  notFound: boolean;
  error?: string;
}

const EMPTY_DETAIL_STATE: LocalAgentRunDetailState = { loading: false, notFound: true };

// Only mounted detail views need transcripts. Titles use the shared run list.
class RunDetailChannel {
  private unwatch: (() => void) | undefined;
  private readonly runId: string;
  private readonly listeners = new Set<() => void>();
  private state: LocalAgentRunDetailState = { loading: true, notFound: false };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private evictTimer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private fetchController: AbortController | undefined;
  private active = false;
  private generation = 0;
  private sseSeq = 0;
  private consecutiveFailures = 0;

  constructor(runId: string) {
    this.runId = runId;
  }

  getSnapshot = (): LocalAgentRunDetailState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    if (this.evictTimer) {
      clearTimeout(this.evictTimer);
      this.evictTimer = undefined;
    }
    this.listeners.add(listener);
    if (!this.active) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  applyOptimistic = (updated: LocalAgentRunSnapshot): void => {
    if (updated.runId !== this.runId) return;
    this.sseSeq++;
    this.emit({ run: updated, loading: false, notFound: false });
  };

  refresh = (): void => {
    if (!this.active) return;
    const gen = this.generation;
    if (this.state.notFound) {
      this.start();
      this.emit(this.state);
      return;
    }
    const seqAtStart = this.sseSeq;
    this.fetchController?.abort();
    const ctrl = new AbortController();
    this.fetchController = ctrl;
    void fetchLocalAgentRunDetail(this.runId, ctrl.signal).then(res => {
      if (this.fetchController === ctrl) this.fetchController = undefined;
      if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
      if (res.notFound) {
        this.missing();
        return;
      }
      if (this.sseSeq !== seqAtStart) return;
      if (res.run) {
        const prev = this.state.run;
        if (!prev || (res.run.turns ?? 0) >= (prev.turns ?? 0) && res.run.updatedAt >= prev.updatedAt) {
          this.emit({ run: res.run, loading: false, notFound: false });
        }
      }
    });
  };

  private emit(next: LocalAgentRunDetailState): void {
    this.state = next;
    for (const listener of this.listeners) {
      try { listener(); } catch { /* ignore subscriber errors */ }
    }
  }

  private stopStreams(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = undefined;
    }
  }

  private start(): void {
    this.active = true;
    if (this.state.notFound) this.state = { loading: true, notFound: false };
    this.unwatch = watchStreamMode('detail', mode => {
      this.disconnect();
      this.consecutiveFailures = 0;
      if (mode !== 'hidden') void this.connect(this.generation, mode === 'poll');
    });
  }

  private disconnect(): void {
    this.generation++;
    this.stopStreams();
    this.fetchController?.abort();
    this.fetchController = undefined;
  }

  private release(): void {
    this.disconnect();
    this.unwatch?.();
    this.unwatch = undefined;
  }

  private missing(): void {
    // A deleted view can remain mounted. Hand its stream to the next view now.
    this.release();
    this.emit(EMPTY_DETAIL_STATE);
  }

  private stop(): void {
    this.active = false;
    this.release();
    // Keep the channel available for reuse, but revalidate access on a new mount.
    this.state = { loading: true, notFound: false };
    if (!this.evictTimer) {
      this.evictTimer = setTimeout(() => {
        this.evictTimer = undefined;
        if (!this.active && this.listeners.size === 0 && detailChannels.get(this.runId) === this) {
          detailChannels.delete(this.runId);
        }
      }, 15_000);
      (this.evictTimer as { unref?: () => void }).unref?.();
    }
  }

  private async connect(gen: number, poll: boolean): Promise<void> {
    if (!this.active || gen !== this.generation) return;
    this.stopStreams();
    const ctrl = new AbortController();
    this.controller = ctrl;

    // HTTP refreshes and optimistic actions can move the displayed run ahead
    // of this connection. Always patch the server's own baseline.
    let cursor: DetailCursor | undefined;
    const outcome = poll ? 'poll' : await consumeLocalAgentSse({ runId: this.runId, delta: '2' }, ctrl.signal, {
      onNotFound: () => {
        if (!this.active || gen !== this.generation) return;
        this.missing();
      },
      onEvent: (event, data) => {
        if (!this.active || gen !== this.generation) return;
        if (event === 'not_found') {
          this.missing();
          return;
        }
        if (ctrl.signal.aborted) return;
        if (event === 'resume') {
          // A late subscriber starts at the worker's current sequence.
          cursor = data as DetailCursor;
          if (cursor.run.runId !== this.runId || !Number.isSafeInteger(cursor.seq)) throw new Error('invalid_detail_cursor');
        } else if (event === 'snapshot' || event === 'update') {
          const initial = data as Partial<DetailCursor>;
          if (initial?.run?.runId !== this.runId || (initial.seq !== undefined && initial.seq !== 0))
            throw new Error('invalid_detail_snapshot');
          cursor = { run: initial.run, seq: 0 };
        } else if (event === 'patch') {
          cursor = cursor && applyLocalAgentDetailPatch(cursor, data as LocalAgentDetailPatch);
          // consumeLocalAgentSse cancels the reader and the existing fallback
          // does one HTTP read followed by a backoff reconnect.
          if (!cursor) throw new Error('detail_cursor_mismatch');
        } else return;
        if (cursor.seq > 0) this.consecutiveFailures = 0;
        this.sseSeq++;
        const current = this.state.run;
        if (current && ((current.turns ?? 1) > (cursor.run.turns ?? 1) ||
            (current.turns === cursor.run.turns && current.updatedAt > cursor.run.updatedAt))) return;
        this.emit({ run: cursor.run, loading: false, notFound: false });
      },
    });

    if (!this.active || gen !== this.generation || outcome === 'not_found' || ctrl.signal.aborted) return;

    const seqAtStart = this.sseSeq;
    const res = await fetchLocalAgentRunDetail(this.runId, ctrl.signal);
    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
    if (res.notFound) {
      this.missing();
      return;
    }
    if (res.run && this.sseSeq === seqAtStart) {
      this.emit({ run: res.run, loading: false, notFound: false });
    } else if (res.error) {
      this.emit({
        ...(this.state.run ? { run: this.state.run } : {}),
        loading: false,
        notFound: false,
        error: res.error,
      });
    }

    this.consecutiveFailures = outcome === 'error' ? this.consecutiveFailures + 1 : 0;
    const pollDelay = res.run && !isLocalAgentRunLive(res.run.phase) ? 30_000 : 5_000;
    const delayMs = outcome === 'poll' ? pollDelay : Math.min(6_000, 900 * Math.pow(1.5, Math.min(this.consecutiveFailures, 5)));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect(gen, poll);
    }, delayMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}

const detailChannels = new Map<string, RunDetailChannel>();

function getDetailChannel(runId: string): RunDetailChannel {
  let channel = detailChannels.get(runId);
  if (!channel) {
    channel = new RunDetailChannel(runId);
    detailChannels.set(runId, channel);
  }
  return channel;
}


export function useLocalAgentRunDetail(runId?: string): LocalAgentRunDetailState & {
  refresh: (run?: LocalAgentRunSnapshot) => void;
  cancel: () => Promise<boolean>;
  resume: (prompt: string, options?: ResumeOptions) => Promise<{ ok: true; turn: number } | { ok: false; error: string }>;
  queueAction: (req: {
    action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
    expectedTurn?: number;
    itemId?: string;
    prompt?: string;
    images?: LocalAgentImageAttachment[];
    model?: string;
    effort?: string;
  }) => Promise<{ ok: true; queued?: number; steered?: boolean; turn?: number } | { ok: false; error: string }>;
  handoff: (req: HandoffOptions) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; error: string }>;
} {
  const channel = React.useMemo(() => (runId ? getDetailChannel(runId) : undefined), [runId]);
  const [state, setState] = React.useState<LocalAgentRunDetailState>(
    () => (channel ? channel.getSnapshot() : EMPTY_DETAIL_STATE),
  );
  React.useEffect(() => {
    if (!channel) {
      setState(EMPTY_DETAIL_STATE);
      return;
    }
    setState(channel.getSnapshot());
    return channel.subscribe(() => setState(channel.getSnapshot()));
  }, [channel]);

  const refresh = React.useCallback((updated?: LocalAgentRunSnapshot) => {
    if (!channel) return;
    if (updated && updated.runId === runId) channel.applyOptimistic(updated);
    channel.refresh();
  }, [channel, runId]);

  const cancel = React.useCallback(async () => {
    if (!runId || state.run?.runId !== runId) return false;
    const ok = await cancelLocalAgentRun(runId, state.run.turns ?? 1);
    if (ok) channel?.refresh();
    return ok;
  }, [channel, runId, state.run]);

  const resume = React.useCallback(async (prompt: string, options?: ResumeOptions) => {
    if (!runId) return { ok: false as const, error: 'missing_run_id' };
    const result = await resumeLocalAgentRun(runId, prompt, options);
    if (result.ok) channel?.refresh();
    return result;
  }, [channel, runId]);

  const queueAction = React.useCallback(async (req: {
    action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
    expectedTurn?: number;
    itemId?: string;
    prompt?: string;
    images?: LocalAgentImageAttachment[];
    model?: string;
    effort?: string;
  }) => {
    if (!runId) return { ok: false as const, error: 'missing_run_id' };
    const result = await queueLocalAgentAction(runId, req);
    if (result.ok) channel?.refresh();
    return result;
  }, [channel, runId]);

  const handoff = React.useCallback(async (req: HandoffOptions) => {
    if (!runId) return { ok: false as const, error: 'missing_run_id' };
    const result = await handoffLocalAgentRun(runId, req);
    if (result.ok) channel?.refresh();
    return result;
  }, [channel, runId]);

  return {
    ...state,
    refresh,
    cancel,
    resume,
    queueAction,
    handoff,
  };
}

export class WorkbenchOwnerRequired extends Error {
  readonly sessionIds: string[];
  constructor(ids: string[]) { super('Select the owning session'); this.sessionIds = ids; }
}

async function postWorkbench<T>(path: string, payload: LocalAgentPreviewRequest | LocalAgentStartRequest): Promise<T> {
  const response = await fetchRoute(path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(payload) });
  if (!response) throw new Error('Workbench unavailable');
  const body = await response.json();
  if ((path === LOCAL_AGENT_START_PATH || path === LOCAL_AGENT_PREVIEW_PATH) &&
      response.status === 409 && Array.isArray(body.sessionIds))
    throw new WorkbenchOwnerRequired(body.sessionIds);
  if (!response.ok || !body.ok) throw new Error(body.error ?? response.statusText);
  return body;
}
export const startWorkbenchRun = (req: LocalAgentStartRequest) => postWorkbench<{ runId: string }>(LOCAL_AGENT_START_PATH, req);
export const previewWorkbenchRoute = (req: LocalAgentPreviewRequest) => postWorkbench<{ selection: LocalAgentPreviewSelection }>(LOCAL_AGENT_PREVIEW_PATH, req);
