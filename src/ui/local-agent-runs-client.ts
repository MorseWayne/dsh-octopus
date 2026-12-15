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
  isSmartMergeBranch, type SmartMergeTarget, type SmartMergeSelection,
  LOCAL_AGENT_SMART_MERGE_PATH, LOCAL_AGENT_MERGE_PATH, LOCAL_AGENT_PREFLIGHT_PATH, LOCAL_AGENT_PREPARE_CONFLICT_PATH,
  type WorktreeMergePreflight, type WorktreeConflictPreparation, type WorktreeConflictSummary,
  LOCAL_AGENT_QUEUE_PATH,
  LOCAL_AGENT_RESUME_PATH,
  LOCAL_AGENT_RUNS_PATH,
  LOCAL_AGENT_STREAM_PATH,
  LOCAL_AGENT_WORKTREES_PATH,
  LOCAL_AGENT_WORKTREES_RECONCILE_PATH,
  LOCAL_AGENT_WORKTREES_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH,
  type WorktreeStorageSnapshot,
  type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  isLocalAgentRunLive,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeMergeStrategy,
} from '../core/local-agent-runs.ts';
import type { LocalAgentId } from '../core/local-agents.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import {
  isSmartMergeDecisionAction,
  observeSessionSmartMergeRuns,
  parseSessionSmartMergeItem,
  type SessionSmartMergeItem,
  type SmartMergeDecisionAction,
} from './worktree-agent-merge.ts';

export { LOCAL_AGENT_SMART_MERGE_PATH };
export const LOCAL_AGENT_SMART_MERGE_DECISION_PATH = `${LOCAL_AGENT_SMART_MERGE_PATH}/decision`;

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

export function localAgentRunAddress(runId: string, view?: 'diff'): string {
  return `${LOCAL_AGENT_RUN_ADDRESS_PREFIX}${encodeURIComponent(runId)}${view === 'diff' ? '?view=diff' : ''}`;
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

type OpenRunHandler = (runId: string, view?: 'diff') => void;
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

export function openLocalAgentRunInSidebar(runId: string, view?: 'diff'): boolean {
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
      sessionId ? { sessionId } : undefined,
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
    if (res.status === 404) return { notFound: true };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.json() as { run?: unknown };
    if (body && typeof body.run === 'object' && body.run !== null) {
      return { run: body.run as LocalAgentRunSnapshot };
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
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export async function deleteLocalAgentRun(runId: string, options?: { discardWorktree?: boolean; onlySettled?: boolean }): Promise<{ ok: true; runId: string } | { ok: false; error: string }> {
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

interface MergeRequestError {
  ok: false;
  error: string;
  status?: number;
  alreadyMerged?: boolean;
  code?: string;
  conflict?: boolean;
  conflicts?: WorktreeConflictSummary;
  run?: LocalAgentRunSnapshot;
}

export async function preflightLocalAgentWorktreeMerge(runId: string, strategy?: LocalAgentWorktreeMergeStrategy):
Promise<{ ok: true; preflight: WorktreeMergePreflight } | MergeRequestError> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_PREFLIGHT_PATH, { method: 'GET', credentials: 'same-origin', cache: 'no-store' },
      { runId, ...(strategy ? { strategy } : {}) });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json();
    if (!res.ok || !body.preflight) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    return { ok: true, preflight: body.preflight };
  } catch (err) { return { ok: false, error: err instanceof Error ? err.message : 'request_failed' }; }
}

export async function prepareLocalAgentWorktreeConflict(runId: string):
Promise<(WorktreeConflictPreparation & { run: LocalAgentRunSnapshot }) | MergeRequestError> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_PREPARE_CONFLICT_PATH, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId }) });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json();
    if (!res.ok || !body.ok || !body.run) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    return body;
  } catch (err) { return { ok: false, error: err instanceof Error ? err.message : 'request_failed' }; }
}

export async function mergeLocalAgentWorktree(
  runId: string,
  options?: { strategy?: LocalAgentWorktreeMergeStrategy; commitMessage?: string },
): Promise<{ ok: true; message: string; run?: LocalAgentRunSnapshot } | MergeRequestError> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_MERGE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        runId,
        ...(options?.strategy ? { strategy: options.strategy } : {}),
        ...(options?.commitMessage?.trim() ? { commitMessage: options.commitMessage.trim() } : {}),
      }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as {
      ok?: boolean;
      error?: string;
      conflict?: boolean;
      conflicts?: WorktreeConflictSummary;
      code?: string;
      alreadyMerged?: boolean;
      result?: { message?: string };
      run?: LocalAgentRunSnapshot;
    };
    if (!res.ok || body.ok === false) {
      return {
        ok: false,
        status: res.status,
        ...(body.alreadyMerged || (res.status === 409 && (body.code === 'already_merged' || /^worktree is already merged[.!]?$/i.test(body.error?.trim() ?? ''))) ? { alreadyMerged: true } : {}),
        ...(body.code ? { code: body.code } : {}),
        ...(body.conflicts ? { conflicts: body.conflicts } : {}),
        ...(body.run ? { run: body.run } : {}),
        ...(body.conflict ? { conflict: true } : {}),
        error: body.error ?? `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      message: body.result?.message ?? 'Merged worktree changes.',
      ...(body.run ? { run: body.run } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'merge_failed' };
  }
}

export interface SessionSmartMergeSuccess {
  ok: true;
  items: SessionSmartMergeItem[];
  batchId?: string;
  message?: string;
}

export interface SessionSmartMergeError {
  ok: false;
  error: string;
  status?: number;
  code?: string;
  alreadyProcessing?: boolean;
  duplicate?: boolean;
  reason?: string;
}

export type SessionSmartMergeResult = SessionSmartMergeSuccess | SessionSmartMergeError;

export interface SmartMergeDecisionRequest {
  sessionId: string;
  runId: string;
  turn: number;
  batchId: string;
  decisionToken: string;
  action: SmartMergeDecisionAction;
}

export interface SmartMergeDecisionSuccess {
  ok: true;
  item: SessionSmartMergeItem;
}

export interface SmartMergeDecisionError {
  ok: false;
  error: string;
  status?: number;
  code?: string;
  stale?: boolean;
  unsupported?: boolean;
  alreadyProcessing?: boolean;
  duplicate?: boolean;
}

export type SmartMergeDecisionResult = SmartMergeDecisionSuccess | SmartMergeDecisionError;

const inFlightSmartMerges = new Set<string>();
const inFlightSmartMergeDecisions = new Set<string>();
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export async function requestSessionSmartMerge(sessionId: string, selections?: SmartMergeSelection[]): Promise<SessionSmartMergeResult> {
  const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmedSessionId) return { ok: false, error: 'missing_session_id' };
  if (inFlightSmartMerges.has(trimmedSessionId)) {
    return {
      ok: false,
      code: 'already_processing',
      alreadyProcessing: true,
      duplicate: true,
      error: 'already_processing',
    };
  }
  inFlightSmartMerges.add(trimmedSessionId);
  try {
    const res = await fetchRoute(LOCAL_AGENT_SMART_MERGE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sessionId: trimmedSessionId, selections }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    const code = typeof body.code === 'string' && body.code.trim() ? body.code.trim() : undefined;
    const errorText = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : undefined;
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
    const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : undefined;
    const batchId = typeof body.batchId === 'string' && body.batchId.trim() && !CONTROL_CHAR_RE.test(body.batchId)
      ? body.batchId
      : undefined;
    const alreadyProcessing = body.alreadyProcessing === true
      || code === 'already_processing'
      || code === 'in_progress'
      || (res.status === 409 && body.status === 'processing');

    if (!res.ok || body.ok !== true || !Array.isArray(body.items)) {
      return {
        ok: false,
        status: res.status,
        ...(code ? { code } : {}),
        ...(alreadyProcessing ? { alreadyProcessing: true } : {}),
        ...(reason ? { reason } : {}),
        error: errorText ?? reason ?? (res.ok ? 'invalid_smart_merge_result' : `HTTP ${res.status}`),
      };
    }

    const items: SessionSmartMergeItem[] = [];
    for (const rawItem of body.items) {
      const parsed = parseSessionSmartMergeItem(rawItem);
      if (!parsed) {
        return {
          ok: false,
          status: res.status,
          error: 'invalid_smart_merge_result',
        };
      }
      items.push(parsed);
    }

    return {
      ok: true,
      items,
      ...(batchId ? { batchId } : {}),
      ...(message ? { message } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'smart_merge_failed' };
  } finally {
    inFlightSmartMerges.delete(trimmedSessionId);
  }
}

export async function requestSmartMergeDecision(req: SmartMergeDecisionRequest): Promise<SmartMergeDecisionResult> {
  const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
  const runId = typeof req?.runId === 'string' ? req.runId.trim() : '';
  const turn = typeof req?.turn === 'number' && Number.isSafeInteger(req.turn) && req.turn >= 1 ? req.turn : undefined;
  const batchId = typeof req?.batchId === 'string' && req.batchId.trim() && !CONTROL_CHAR_RE.test(req.batchId) ? req.batchId : '';
  const decisionToken = typeof req?.decisionToken === 'string' && req.decisionToken.trim() && !CONTROL_CHAR_RE.test(req.decisionToken)
    ? req.decisionToken
    : '';
  const action = isSmartMergeDecisionAction(req?.action) ? req.action : undefined;
  if (!sessionId || !runId || turn === undefined || !batchId || !decisionToken || !action) {
    return { ok: false, error: 'invalid_decision_request' };
  }

  const key = `${sessionId}\0${runId}`;
  if (inFlightSmartMergeDecisions.has(key)) {
    return {
      ok: false,
      code: 'already_processing',
      alreadyProcessing: true,
      duplicate: true,
      error: 'already_processing',
    };
  }
  inFlightSmartMergeDecisions.add(key);
  try {
    const res = await fetchRoute(LOCAL_AGENT_SMART_MERGE_DECISION_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sessionId, runId, turn, batchId, decisionToken, action }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;
    const code = typeof body.code === 'string' && body.code.trim() ? body.code.trim() : undefined;
    const errorText = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : undefined;
    const alreadyProcessing = body.alreadyProcessing === true
      || code === 'already_processing'
      || code === 'in_progress'
      || (res.status === 409 && body.status === 'processing');
    const stale = !alreadyProcessing && (
      res.status === 409
      || code === 'stale_decision'
      || code === 'stale'
      || code === 'invalid_decision_token'
      || code === 'turn_changed'
      || code === 'batch_changed'
      || errorText === 'stale_decision'
      || errorText === 'decision_stale'
    );
    const unsupported = res.status === 404
      || res.status === 405
      || res.status === 501
      || code === 'unsupported_action'
      || code === 'unsupported'
      || errorText === 'unsupported_action';

    if (!res.ok || body.ok !== true) {
      return {
        ok: false,
        status: res.status,
        ...(code ? { code } : {}),
        ...(stale ? { stale: true } : {}),
        ...(unsupported ? { unsupported: true } : {}),
        ...(alreadyProcessing ? { alreadyProcessing: true } : {}),
        error: errorText ?? (res.ok ? 'invalid_smart_merge_result' : `HTTP ${res.status}`),
      };
    }

    const item = parseSessionSmartMergeItem(body.item);
    // A scoped local worker can resolve in a new turn of the SAME run. No
    // other action may advance a turn, and a resolution must match its batch.
    const matchesTurn = item && (item.turn === turn || (action === 'resolve' && item.turn === turn + 1 && item.batchId === batchId));
    if (!item || item.runId !== runId || !matchesTurn || (item.batchId !== undefined && item.batchId !== batchId)) {
      return {
        ok: false,
        status: res.status,
        error: 'invalid_smart_merge_result',
      };
    }
    return { ok: true, item };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'smart_merge_failed' };
  } finally {
    inFlightSmartMergeDecisions.delete(key);
  }
}

export async function discardLocalAgentWorktree(
  runId: string,
): Promise<{ ok: true; run?: LocalAgentRunSnapshot } | { ok: false; error: string }> {
  try {
    const res = await fetchRoute(LOCAL_AGENT_DISCARD_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ runId }),
      cache: 'no-store',
    });
    if (!res) return { ok: false, error: 'unavailable' };
    const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; run?: LocalAgentRunSnapshot };
    if (!res.ok || body.ok === false) {
      return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return { ok: true, ...(body.run ? { run: body.run } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'discard_failed' };
  }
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

export async function fetchWorktreeStorage(): Promise<StorageResult> {
  const result = await worktreeRequest<WorktreeStorageSnapshot>(LOCAL_AGENT_WORKTREES_PATH);
  return result.ok ? { ok: true, snapshot: result.data } : result;
}

export async function reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }): Promise<ReconcileResult> {
  const result = await worktreeRequest<Extract<ReconcileResult, { ok: true }>>(LOCAL_AGENT_WORKTREES_RECONCILE_PATH, options ?? {});
  if (!result.ok) return result;
  return Array.isArray(result.data.cleaned) && typeof result.data.reconciled === 'number'
    ? result.data : { ok: false, error: 'invalid_worktree_response' };
}

export async function cleanupWorktrees(options: { mode: 'safe' } | { mode: 'selected'; ids: string[] }): Promise<WorktreeCleanupResult> {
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
    load: () => pending ?? track(fetchWorktreeStorage()),
    reconcile: () => track(reconcileWorktrees({ autoClean: false })),
    review: (language: 'en' | 'zh') => track(reviewWorktreeCleanup(language)),
    cleanup: (options: Parameters<typeof cleanupWorktrees>[0]) => track(cleanupWorktrees(options)),
  };
}

// ---------------------------------------------------------------------------
// SSE reader helper (fetch ReadableStream with clean abort + 404 detection)
// ---------------------------------------------------------------------------

interface SseCallbacks {
  onEvent: (event: string, data: unknown) => void;
  onNotFound?: () => void;
  onError?: (err: string) => void;
}

async function consumeLocalAgentSse(
  query: { sessionId?: string; runId?: string; delta?: '1' } | undefined,
  signal: AbortSignal,
  callbacks: SseCallbacks,
): Promise<'not_found' | 'ended' | 'error'> {
  try {
    const res = await fetchRoute(
      LOCAL_AGENT_STREAM_PATH,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'text/event-stream' },
        cache: 'no-store',
        signal,
      },
      query,
    );
    if (!res) return 'error';
    if (res.status === 404) {
      callbacks.onNotFound?.();
      return 'not_found';
    }
    if (!res.ok || !res.body) {
      callbacks.onError?.(`HTTP ${res.status}`);
      return 'error';
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let currentEvent = 'message';
    let dataLines: string[] = [];

    const dispatchBlock = () => {
      if (dataLines.length === 0) {
        currentEvent = 'message';
        return;
      }
      const rawData = dataLines.join('\n');
      const evtName = currentEvent;
      currentEvent = 'message';
      dataLines = [];
      try {
        callbacks.onEvent(evtName, JSON.parse(rawData));
      } catch {
        callbacks.onEvent(evtName, rawData);
      }
    };

    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line === '') {
            dispatchBlock();
          } else if (line.startsWith(':')) {
            // heartbeat comment
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim() || 'message';
          } else if (line.startsWith('data:')) {
            const rest = line.slice(5);
            dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
          }
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    return 'ended';
  } catch (err) {
    if (signal.aborted) return 'ended';
    callbacks.onError?.(err instanceof Error ? err.message : 'stream_error');
    return 'error';
  }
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

function sortRunsLikeServer(runs: LocalAgentRunSnapshot[]): LocalAgentRunSnapshot[] {
  return [...runs].sort((a, b) => {
    const aLive = a.phase === 'selecting' || a.phase === 'running';
    const bLive = b.phase === 'selecting' || b.phase === 'running';
    if (aLive !== bLive) return aLive ? -1 : 1;
    const diff = aLive
      ? b.startedAt - a.startedAt
      : (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
    return diff || a.runId.localeCompare(b.runId);
  });
}

class RunsListChannel {
  private readonly key: string;
  private readonly sessionId: string | undefined;
  private readonly listeners = new Set<() => void>();
  private state: LocalAgentRunsState = { runs: EMPTY_RUNS, loading: true };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private evictTimer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private fetchController: AbortController | undefined;
  private visibilityListener: (() => void) | undefined;
  private active = false;
  private generation = 0;
  private sseSeq = 0;
  private consecutiveFailures = 0;

  constructor(key: string, sessionId?: string) {
    this.key = key;
    this.sessionId = sessionId;
  }

  getSnapshot = (): LocalAgentRunsState => this.state;

  private targets: SmartMergeTarget[] | null | undefined;
  private targetRequest?: AbortController;
  getTargets = () => this.targets;
  refreshTargets = async () => {
    if (!this.sessionId) return;
    this.targetRequest?.abort();
    const controller = this.targetRequest = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetchRoute(LOCAL_AGENT_SMART_MERGE_PATH, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      }, { sessionId: this.sessionId });
      const data = await response?.json() as { ok: boolean; targets: SmartMergeTarget[] };
      if (!response?.ok || data?.ok !== true || !Array.isArray(data.targets) ||
          !data.targets.every(row => typeof row?.repoRoot === 'string' && Array.isArray(row.branches) &&
            row.branches.every(isSmartMergeBranch) && (row.preferred === undefined || row.branches.includes(row.preferred))))
        throw new Error('invalid_targets');
      if (this.targetRequest === controller) this.targets = data.targets;
    } catch {
      if (this.targetRequest === controller) this.targets = null;
    } finally {
      clearTimeout(timer);
      if (this.targetRequest === controller) {
        delete this.targetRequest;
        for (const notify of this.listeners) notify();
      }
    }
  };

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
    sharedLocalAgentUnread.observeRuns(next.runs, this.sessionId);
    if (this.sessionId) {
      observeSessionSmartMergeRuns(this.sessionId, next.runs);
    }
    for (const listener of this.listeners) {
      try { listener(); } catch { /* ignore subscriber errors */ }
    }
  }

  private start(): void {
    this.active = true;
    this.generation++;
    this.consecutiveFailures = 0;
    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (!document.hidden && this.active) {
          void this.fetchOnce();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
    void this.connectLoop(this.generation);
  }

  private stop(): void {
    this.targetRequest?.abort();
    delete this.targetRequest;
    this.targets = undefined;
    this.active = false;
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
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = undefined;
    }
    if (this.key !== '__all__' && !this.evictTimer) {
      this.evictTimer = setTimeout(() => {
        this.evictTimer = undefined;
        if (!this.active && this.listeners.size === 0 && listChannels.get(this.key) === this) {
          listChannels.delete(this.key);
          this.state = { runs: EMPTY_RUNS, loading: true };
        }
      }, 30_000);
      (this.evictTimer as { unref?: () => void }).unref?.();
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
      res = await fetchLocalAgentRuns(this.sessionId, local.signal);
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

    const query: { sessionId?: string; delta: '1' } = this.sessionId
      ? { sessionId: this.sessionId, delta: '1' }
      : { delta: '1' };

    const outcome = await consumeLocalAgentSse(
      query,
      ctrl.signal,
      {
        onEvent: (event, data) => {
          if (!this.active || gen !== this.generation) return;
          if (event === 'snapshot' && data && typeof data === 'object' && Array.isArray((data as { runs?: unknown }).runs)) {
            this.consecutiveFailures = 0;
            this.sseSeq++;
            this.emit({
              runs: (data as { runs: LocalAgentRunSnapshot[] }).runs,
              loading: false,
            });
          } else if ((event === 'update' || event === 'upsert') && data && typeof data === 'object') {
            const nextRun = (data as { run?: LocalAgentRunSnapshot }).run;
            if (nextRun && typeof nextRun.runId === 'string' && (!this.sessionId || nextRun.sessionId === this.sessionId)) {
              this.consecutiveFailures = 0;
              this.sseSeq++;
              const prev = this.state.runs;
              const idx = prev.findIndex(r => r.runId === nextRun.runId);
              const nextRuns = idx >= 0
                ? prev.map((r, i) => (i === idx ? nextRun : r))
                : [nextRun, ...prev];
              this.emit({ runs: sortRunsLikeServer(nextRuns), loading: false });
            }
          } else if (event === 'delete' && data && typeof data === 'object') {
            const deletedId = (data as { runId?: unknown }).runId;
            if (typeof deletedId === 'string') {
              this.consecutiveFailures = 0;
              this.sseSeq++;
              const nextRuns = this.state.runs.filter(r => r.runId !== deletedId);
              if (nextRuns.length !== this.state.runs.length) {
                this.emit({ runs: nextRuns, loading: false });
              }
            }
          }
        },
      },
    );

    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;

    // Stream closed or errored: fall back to a snapshot fetch, then reconnect with bounded backoff.
    this.consecutiveFailures = outcome === 'error' ? this.consecutiveFailures + 1 : 0;
    await this.fetchOnce(ctrl.signal);
    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
    const delayMs = outcome === 'error'
      ? Math.min(8_000, 1_000 * Math.pow(1.6, Math.min(this.consecutiveFailures, 5)))
      : 1_500;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connectLoop(gen);
    }, delayMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}

const listChannels = new Map<string, RunsListChannel>();

function getListChannel(sessionId?: string): RunsListChannel {
  const key = sessionId ?? '__all__';
  let channel = listChannels.get(key);
  if (!channel) {
    channel = new RunsListChannel(key, sessionId);
    listChannels.set(key, channel);
  }
  return channel;
}

export function observeLocalAgentRunsList(sessionId?: string): {
  getSnapshot: () => LocalAgentRunsState;
  getTargets: RunsListChannel['getTargets'];
  refreshTargets: RunsListChannel['refreshTargets'];
  refresh: () => Promise<void>;
  subscribe: (listener: () => void) => () => void;
} {
  const channel = getListChannel(sessionId);
  return {
    getSnapshot: channel.getSnapshot,
    getTargets: channel.getTargets,
    refreshTargets: channel.refreshTargets,
    subscribe: channel.subscribe,
    refresh: channel.refresh,
  };
}

export function useLocalAgentRuns(sessionId?: string): {
  runs: readonly LocalAgentRunSnapshot[];
  loading: boolean;
  error?: string;
  refresh: () => void;
  cancelRun: (runId: string, turn: number) => Promise<boolean>;
  deleteRun: (runId: string, options?: { discardWorktree?: boolean; onlySettled?: boolean }) => Promise<{ ok: true; runId: string } | { ok: false; error: string }>;
} {
  const channel = React.useMemo(() => getListChannel(sessionId), [sessionId]);
  const snapshot = React.useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);

  const cancelRun = React.useCallback(async (runId: string, turn: number) => {
    const ok = await cancelLocalAgentRun(runId, turn);
    if (ok) channel.refresh();
    return ok;
  }, [channel]);
  const deleteRun = React.useCallback(async (runId: string, options?: { discardWorktree?: boolean; onlySettled?: boolean }) => {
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

/**
 * Shared reference-counted SSE channel per `runId` so sidebar tab titles and
 * session views share one SSE stream instead of opening duplicate connections
 * and exhausting the browser's HTTP/1.1 per-origin 6-connection limit.
 */
class RunDetailChannel {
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
    const seqAtStart = this.sseSeq;
    this.fetchController?.abort();
    const ctrl = new AbortController();
    this.fetchController = ctrl;
    void fetchLocalAgentRunDetail(this.runId, ctrl.signal).then(res => {
      if (this.fetchController === ctrl) this.fetchController = undefined;
      if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
      if (res.notFound) {
        this.stopStreams();
        this.emit({ loading: false, notFound: true });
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
    this.generation++;
    this.consecutiveFailures = 0;
    if (this.state.notFound) {
      this.state = { loading: true, notFound: false };
    }
    void this.connect(this.generation);
  }

  private stop(): void {
    this.active = false;
    this.generation++;
    this.stopStreams();
    if (this.fetchController) {
      this.fetchController.abort();
      this.fetchController = undefined;
    }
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

  private async connect(gen: number): Promise<void> {
    if (!this.active || gen !== this.generation) return;
    this.stopStreams();
    const ctrl = new AbortController();
    this.controller = ctrl;

    let sawNotFound = false;
    const outcome = await consumeLocalAgentSse({ runId: this.runId, delta: '1' }, ctrl.signal, {
      onNotFound: () => {
        sawNotFound = true;
        if (!this.active || gen !== this.generation) return;
        this.emit({ loading: false, notFound: true });
      },
      onEvent: (event, data) => {
        if (!this.active || gen !== this.generation) return;
        if (event === 'not_found') {
          sawNotFound = true;
          this.emit({ loading: false, notFound: true });
          ctrl.abort();
          return;
        }
        if ((event === 'snapshot' || event === 'update') && data && typeof data === 'object') {
          const nextRun = (data as { run?: LocalAgentRunSnapshot }).run;
          if (nextRun) {
            this.consecutiveFailures = 0;
            this.sseSeq++;
            this.emit({ run: nextRun, loading: false, notFound: false });
          }
        } else if (event === 'patch' && data && typeof data === 'object') {
          const patch = data as {
            base?: Omit<LocalAgentRunSnapshot, 'transcript' | 'events'>;
            transcriptUpserts?: LocalAgentRunSnapshot['transcript'];
            transcriptReplace?: LocalAgentRunSnapshot['transcript'];
            eventsAppend?: LocalAgentRunSnapshot['events'];
            eventsReplace?: LocalAgentRunSnapshot['events'];
          };
          const prev = this.state.run;
          if (!patch.base || !prev) return;
          let transcript = prev.transcript ?? [];
          if (Array.isArray(patch.transcriptReplace)) {
            transcript = patch.transcriptReplace;
          } else if (Array.isArray(patch.transcriptUpserts) && patch.transcriptUpserts.length > 0) {
            const byId = new Map(transcript.map((item, idx) => [item.id, idx]));
            const next = transcript.slice();
            for (const item of patch.transcriptUpserts) {
              const idx = byId.get(item.id);
              if (idx !== undefined) next[idx] = item;
              else {
                byId.set(item.id, next.length);
                next.push(item);
              }
            }
            transcript = next;
          }
          let events = prev.events ?? [];
          if (Array.isArray(patch.eventsReplace)) {
            events = patch.eventsReplace;
          } else if (Array.isArray(patch.eventsAppend) && patch.eventsAppend.length > 0) {
            events = events.concat(patch.eventsAppend);
          }
          this.consecutiveFailures = 0;
          this.sseSeq++;
          this.emit({
            run: { ...patch.base, transcript, events },
            loading: false,
            notFound: false,
          });
        }
      },
    });

    if (!this.active || gen !== this.generation || sawNotFound || outcome === 'not_found' || ctrl.signal.aborted) return;

    const seqAtStart = this.sseSeq;
    const res = await fetchLocalAgentRunDetail(this.runId, ctrl.signal);
    if (!this.active || gen !== this.generation || ctrl.signal.aborted) return;
    if (res.notFound) {
      this.emit({ loading: false, notFound: true });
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
    const delayMs = Math.min(6_000, 900 * Math.pow(1.5, Math.min(this.consecutiveFailures, 5)));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect(gen);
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

const noopSubscribe = () => () => {};
const getEmptyDetail = () => EMPTY_DETAIL_STATE;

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
