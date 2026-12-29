import { isDeepStrictEqual } from 'node:util';
import type { NativeCleanupSummary } from '../../core/agent-sessions.ts';
import { z } from 'zod';
import { DELIVERY_PATH, type DeliveryRequest, type DeliveryResponse } from '../../core/delivery.ts';
import { ANALYTICS_RANGES, LOCAL_AGENT_ANALYTICS_PATH, MAX_CUSTOM_DAYS, analyticsDateSpan,
  type AnalyticsDashboardSnapshot, type AnalyticsQuery } from '../../core/analytics.ts';
import { accountReply, accountRoute, sameOrigin } from './account-route.ts';
import { sessionsRoute, type ManageSessions } from './agent-sessions.ts';
import { focuses, workloads } from '../../core/reviewed-routing.ts';
import type { Context } from '@deepseek-ai/cordis';
import {
  visibleInSession, LOCAL_AGENT_CANCEL_PATH,
  LOCAL_AGENT_DELETE_PATH,
  LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_IMAGE_PATH,
  type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection,
  LOCAL_AGENT_DIFF_PATH,
  LOCAL_AGENT_DISCARD_PATH,
  LOCAL_AGENT_HANDOFF_PATH,
  isLocalMergeBranch,
  LOCAL_AGENT_QUEUE_PATH,
  LOCAL_AGENT_RESUME_PATH,
  LOCAL_AGENT_RUNS_PATH,
  LOCAL_AGENT_STREAM_PATH,
  LOCAL_AGENT_WORKTREES_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_PATH,
  LOCAL_AGENT_WORKTREES_RECONCILE_PATH,
  validateLocalAgentImages,
  type LocalAgentImageAttachment,
  type DiscardPin,
  type LocalAgentDetailPatch,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type WorktreeCleanupRequest, type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  type WorktreeStorageSnapshot,
} from '../../core/local-agent-runs.ts';
import { isDelegatedApprovalPolicy, isLocalAgentId, type LocalAgentId, type TaskConstraints, type DelegatedApprovalPolicy } from '../../core/local-agents.ts';
import { MANUAL_MERGE_PATH, MAX_MANUAL_MEMBERS, type ManualMergeRequest, type ManualMergeResult } from '../../core/manual-merge.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';
import type { ContextRunRef } from '../../core/delegation-context.ts';
import type { LocalAgentRunTracker, LocalAgentTrackerChange } from './local-agent-tracker.ts';

type RunRouteTracker = Pick<LocalAgentRunTracker, 'get' | 'list' | 'subscribe' | 'cancel' | 'readImage' | 'flushToDisk'>
  & Partial<Pick<LocalAgentRunTracker, 'turnTelemetry' | 'turnOutput'>>;

const SSE_HEARTBEAT_MS = 20_000;
const noStore = { 'cache-control': 'no-store' };
const sseEncoder = new TextEncoder();
const SSE_PING_FRAME = sseEncoder.encode(': ping\n\n');

function encodeSseFrame(event: string, data: unknown): Uint8Array {
  return sseEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

interface DetailDeltaCursor {
  run: LocalAgentRunSnapshot;
  seq: number;
  compact: boolean;
}

function initDetailDeltaCursor(run: LocalAgentRunSnapshot, compact: boolean): DetailDeltaCursor {
  return { run, seq: 0, compact };
}

// The tracker only evicts at the head. A missing anchor or reorder resets
// this bounded collection, without requiring the client to refetch the run.
function prefixDrop<T>(before: T[], after: T[], key: (item: T) => string | number) {
  if (!before.length) return 0;
  const drop = after.length ? before.findIndex(item => key(item) === key(after[0]!)) : -1;
  if (drop < 0 || before.length - drop > after.length) return before.length;
  for (let i = drop; i < before.length; i++) {
    if (key(before[i]!) !== key(after[i - drop]!)) return before.length;
  }
  return drop;
}

function buildDetailPatchAndAdvance(run: LocalAgentRunSnapshot, cursor: DetailDeltaCursor) {
  const { transcript = [], events, ...base } = run;
  const { transcript: old = [], events: prior, ...previous } = cursor.run;
  const drop = prefixDrop(old, transcript, item => item.id);
  const removed = prefixDrop(prior, events, event => event.seq);
  const upserts: LocalAgentTranscriptItem[] = [];
  const textDeltas: NonNullable<LocalAgentDetailPatch['textDeltas']> = [];
  for (const [index, item] of transcript.entries()) {
    const before = old[index + drop];
    if (isDeepStrictEqual(before, item)) continue;
    if (cursor.compact && (item.kind === 'message' || item.kind === 'thinking') &&
        before?.kind === item.kind && item.streaming && before.streaming &&
        item.text.startsWith(before.text)) {
      const { text, updatedAt, ...meta } = item;
      const { text: prefix, updatedAt: _time, ...oldMeta } = before;
      if (isDeepStrictEqual(meta, oldMeta)) {
        textDeltas.push({ id: item.id, offset: prefix.length, text: text.slice(prefix.length), updatedAt });
        continue;
      }
    }
    upserts.push(item);
  }
  const changed = events.filter((event, i) => !isDeepStrictEqual(prior[i + removed], event));
  cursor.run = run;
  if (!cursor.compact) {
    // v1 clients replace base wholesale and can only append events.
    return {
      base,
      ...(drop ? { transcriptReplace: transcript } : upserts.length ? { transcriptUpserts: upserts } : {}),
      ...(removed || changed.length > events.length - prior.length ? { eventsReplace: events }
        : changed.length ? { eventsAppend: changed } : {}),
    };
  }
  const unset = Object.keys(previous).filter(key => !Object.hasOwn(base, key));
  for (const key of Object.keys(base) as (keyof typeof base)[]) {
    if (isDeepStrictEqual(previous[key], base[key])) delete base[key];
  }
  return {
    seq: ++cursor.seq, base,
    ...(unset.length && { unset }),
    ...(drop && { transcriptDrop: drop }),
    ...(upserts.length && { transcriptUpserts: upserts }),
    ...(textDeltas.length && { textDeltas }),
    ...(removed && { eventsDrop: removed }),
    ...(changed.length && { eventsUpserts: changed }),
  } satisfies LocalAgentDetailPatch;
}

interface SseClient {
  runId?: string | undefined;
  sessionId?: string | undefined;
  deltaMode: boolean;
  omitEvents: boolean;
  detailCursor?: DetailDeltaCursor | undefined;
  defer: (change: LocalAgentTrackerChange) => boolean;
  sendBytes: (frame: Uint8Array) => void;
}

class TrackerSseHub {
  private readonly tracker: RunRouteTracker;
  private readonly clients = new Set<SseClient>();
  private unsubscribe: (() => void) | undefined;

  constructor(tracker: RunRouteTracker) {
    this.tracker = tracker;
  }

  add(client: SseClient): () => void {
    this.clients.add(client);
    if (!this.unsubscribe) {
      this.unsubscribe = this.tracker.subscribe(change => this.broadcast(change));
    }
    return () => {
      this.clients.delete(client);
      if (this.clients.size === 0 && this.unsubscribe) {
        this.unsubscribe();
        this.unsubscribe = undefined;
      }
    };
  }

  catchUp(client: SseClient, change: LocalAgentTrackerChange) {
    if (this.clients.has(client)) this.broadcast(change, false, client);
  }

  private broadcast(change: LocalAgentTrackerChange, detailsOnly = false, only?: SseClient): void {
    if (this.clients.size === 0) return;
    // A batch refreshes each affected list once, including delta subscribers.
    // Detail streams still need a separate update for their own run.
    if (!only && change.batch) for (const item of change.batch) this.broadcast(item, true);

    // Lazily serialize each frame kind at most once per tracker notification so N tabs share one stringify.
    let detailSnapshot: LocalAgentRunSnapshot | undefined | null = null;
    let detailFullFrame: Uint8Array | undefined;
    let detailNotFoundFrame: Uint8Array | undefined;
    const listDeltas = new Map<boolean, Uint8Array>();
    let deletion: Uint8Array | undefined;
    const listSnapshotFrames = new Map<string, Uint8Array>();

    const getDetailSnapshot = () => {
      if (detailSnapshot === null) detailSnapshot = this.tracker.get(change.runId, true);
      return detailSnapshot;
    };

    for (const client of only ? [only] : this.clients) {
      if (client.runId) {
        if (change.batch || client.runId !== change.runId || (!only && client.defer(change))) continue;
        if (change.type === 'delete' || (client.sessionId && !visibleInSession(getDetailSnapshot(), client.sessionId))) {
          detailNotFoundFrame ??= encodeSseFrame('not_found', { runId: change.runId });
          client.sendBytes(detailNotFoundFrame);
          continue;
        }
        const run = getDetailSnapshot();
        if (!run) continue;
        if (client.deltaMode && client.detailCursor) {
          const patch = buildDetailPatchAndAdvance(run, client.detailCursor);
          client.sendBytes(encodeSseFrame('patch', patch));
        } else {
          detailFullFrame ??= encodeSseFrame('update', { run });
          client.sendBytes(detailFullFrame);
        }
        continue;
      }

      if (detailsOnly) continue;
      if (client.sessionId && client.sessionId !== change.sessionId &&
          !change.batch?.some(item => item.sessionId === client.sessionId)) continue;
      if (!only && client.defer(change)) continue;
      if (client.deltaMode && !change.batch) {
        if (client.sessionId && change.type !== 'delete' && !visibleInSession(this.tracker.get(change.runId, false, true), client.sessionId)) {
          client.sendBytes(encodeSseFrame('delete', { runId: change.runId }));
          continue;
        }
        if (change.type === 'delete') {
          deletion ??= encodeSseFrame('delete', { runId: change.runId });
          client.sendBytes(deletion);
        } else {
          let listDeltaFrame = listDeltas.get(client.omitEvents);
          if (!listDeltaFrame) {
            const run = this.tracker.get(change.runId, false, client.omitEvents);
            if (!run) continue;
            listDeltaFrame = encodeSseFrame('upsert', { run });
            listDeltas.set(client.omitEvents, listDeltaFrame);
          }
          client.sendBytes(listDeltaFrame);
        }
        continue;
      }

      const key = Number(client.omitEvents) + (client.sessionId ?? '');
      let frame = listSnapshotFrames.get(key);
      if (!frame) {
        frame = encodeSseFrame('snapshot', { runs: this.tracker.list(client.sessionId, client.omitEvents) });
        listSnapshotFrames.set(key, frame);
      }
      client.sendBytes(frame);
    }
  }
}

const trackerHubs = new WeakMap<RunRouteTracker, TrackerSseHub>();
function getTrackerSseHub(tracker: RunRouteTracker): TrackerSseHub {
  let hub = trackerHubs.get(tracker);
  if (!hub) {
    hub = new TrackerSseHub(tracker);
    trackerHubs.set(tracker, hub);
  }
  return hub;
}

export interface LocalAgentResumeOptions {
  expectedTurn?: number;
  images?: LocalAgentImageAttachment[];
  readPaths?: string[];
  requireTaskReport?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
  accountId?: string;
  constraints?: TaskConstraints;
  model?: string;
  effort?: string;
  fast?: boolean;
  context?: string;
  focusFiles?: string[];
  briefs?: string[];
  contextFromRuns?: ContextRunRef[];
}

export interface LocalAgentQueueRequest {
  action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
  expectedTurn?: number;
  itemId?: string;
  prompt?: string;
  images?: LocalAgentImageAttachment[];
  model?: string;
  effort?: string;
}

export interface LocalAgentHandoffRequest {
  expectedTurn?: number;
  requireTaskReport?: boolean;
  accountId?: string;
  targetAgent: LocalAgentId;
  model?: string;
  effort?: string;
  prompt?: string;
  shareWorktree?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
}

export interface LocalAgentRouteActions {
  analytics?: (query: AnalyticsQuery) => Promise<AnalyticsDashboardSnapshot>;
  delivery?: (input: DeliveryRequest, signal: AbortSignal) => Promise<DeliveryResponse>;
  sessions?: ManageSessions;
  allowFollowUp?: (runId: string, request: Request, path: string) => boolean;
  delete?: (runId: string, options?: { localOnly?: boolean; discardWorktree?: boolean; pin?: DiscardPin; onlySettled?: boolean }) => Promise<{ ok: true; runId: string; nativeCleanup?: NativeCleanupSummary } | { ok: false; status: number; error: string }>;
  start?: (req: LocalAgentStartRequest, request?: Request) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  preview?: (req: LocalAgentPreviewRequest, request?: Request) => Promise<
    | { ok: true; selection: LocalAgentPreviewSelection }
    | { ok: false; status?: number; refused: true; error: string; sessionIds?: string[] }
  >;
  resume?: (runId: string, prompt: string, options?: LocalAgentResumeOptions) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  queue?: (runId: string, req: LocalAgentQueueRequest) => Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }>;
  handoff?: (runId: string, req: LocalAgentHandoffRequest, request?: Request) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  fileDiff?: (runId: string, path: string, options: { force: boolean }) => Promise<{ ok: true; diff: LocalAgentFileDiffResponse } | { ok: false; status: number; error: string }>;
  diff?: (runId: string, options?: { mode?: 'summary' | 'full' }) => Promise<{ ok: true; diff: LocalAgentDiffResponse } | { ok: false; status: number; error: string }>;
  manualMerge?: (input: ManualMergeRequest, signal?: AbortSignal) => Promise<ManualMergeResult>;
  discard?: (runId: string, turn?: number, token?: string, signal?: AbortSignal) => Promise<{ ok: true; pin?: DiscardPin; run?: LocalAgentRunSnapshot } | { ok: false; status: number; error: string }>;
  worktreeSizes?: () => Promise<{ items: { runId: string; sizeBytes: number }[]; scannedAt: number }>;
  worktrees?: (scope?: 'trees') => Promise<{ ok: true; snapshot: WorktreeStorageSnapshot } | { ok: false; status: number; error: string }>;
  reconcileWorktrees?: (options?: { runId?: string; autoClean?: boolean }) => Promise<
    | { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot }
    | { ok: false; status: number; error: string }
  >;
  cleanupWorktrees?: (options: WorktreeCleanupRequest, signal?: AbortSignal) => Promise<WorktreeCleanupResult & { status?: number }>;
  smartCleanup?: (signal: AbortSignal, language: 'en' | 'zh') => Promise<{ ok: true; snapshot: WorktreeStorageSnapshot; verdicts: SmartCleanupVerdict[] }>;
}

export function localAgentRunsRoute(tracker: RunRouteTracker) {
  return {
    path: `/${LOCAL_AGENT_RUNS_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      const params = new URL(request.url).searchParams;
      const runId = params.get('runId')?.trim();
      const scope = params.get('sessionId')?.trim();
      if (scope && runId && !visibleInSession(tracker.get(runId, false), scope))
        return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
      const includeResult = params.get('include') === 'result';
      if (params.has('turn') || includeResult) {
        const rawTurn = params.get('turn');
        const turn = rawTurn === null || rawTurn.trim() === '' ? NaN : Number(rawTurn);
        if (!runId || !Number.isSafeInteger(turn) || turn < 1) {
          return Response.json({ error: 'invalid_turn' }, { status: 400, headers: noStore });
        }
        if (includeResult) {
          const output = tracker.turnOutput?.(runId, turn);
          if (!output) {
            return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
          }
          const { result, archived, telemetry } = output;
          if (result.response === undefined && result.error === undefined && Boolean(result.persistenceWarning)) {
            return Response.json(
              { error: 'not_found', persistenceWarning: result.persistenceWarning },
              { status: 404, headers: noStore },
            );
          }
          const totalChars = typeof result.response === 'string' ? result.response.length : 0;
          const totalBytes = typeof result.response === 'string' ? Buffer.byteLength(result.response, 'utf8') : 0;
          return Response.json({
            runId: result.runId,
            turn: result.turn,
            status: result.status,
            ...(result.response !== undefined ? { response: result.response } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
            totalChars,
            totalBytes,
            ...(telemetry ? { telemetry } : {}),
            archived,
          }, { headers: noStore });
        }
        const telemetry = tracker.turnTelemetry?.(runId, turn);
        return telemetry ? Response.json({ runId, turn, telemetry }, { headers: noStore })
          : Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
      }
      if (runId) {
        const run = tracker.get(runId, true);
        if (!run) {
          return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
        }
        return Response.json({ run }, { headers: noStore });
      }
      const sessionId = params.get('sessionId')?.trim() || undefined;
      return Response.json({ runs: tracker.list(sessionId, params.get('omitEvents') === '1') }, { headers: noStore });
    },
  };
}

export function localAgentStreamRoute(tracker: RunRouteTracker) {
  return {
    path: `/${LOCAL_AGENT_STREAM_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      const params = new URL(request.url).searchParams;
      const runId = params.get('runId')?.trim() || undefined;
      const sessionId = params.get('sessionId')?.trim() || undefined;

      if (runId && !(sessionId ? visibleInSession(tracker.get(runId, false), sessionId) : tracker.get(runId, false))) {
        return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
      }

      const omitEvents = params.get('omitEvents') === '1';
      const compact = params.get('delta') === '2';
      const deltaMode = compact || params.get('delta') === '1';
      let client: SseClient;
      // Store only invalidations while blocked. No frame or cursor advances
      // until pull(), even if the very last notification was terminal.
      const pending = new Map<string, LocalAgentTrackerChange>();
      let resetList = false;
      const hub = getTrackerSseHub(tracker);
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let onAbort: (() => void) | undefined;
      let closed = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        pending.clear();
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = undefined;
        }
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        if (onAbort) {
          request.signal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const defer = (change: LocalAgentTrackerChange) => {
            if (closed) return true;
            if ((controller.desiredSize ?? 0) > 0 && !pending.size && !resetList) return false;
            if (!runId && (!deltaMode || change.batch || pending.size >= 32)) {
              pending.clear();
              resetList = true;
            } else if (!resetList) pending.set(change.runId, change);
            return true;
          };
          const sendBytes = (frame: Uint8Array) => {
            if (closed) return;
            try { controller.enqueue(frame); }
            catch { cleanup(); }
          };

          onAbort = () => {
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
          };

          request.signal.addEventListener('abort', onAbort, { once: true });

          let detailCursor: DetailDeltaCursor | undefined;
          // Initial full snapshot immediately on connect.
          if (runId) {
            const run = tracker.get(runId, true);
            if (!run) {
              sendBytes(encodeSseFrame('not_found', { runId }));
              onAbort();
              return;
            }
            if (deltaMode) detailCursor = initDetailDeltaCursor(run, compact);
            sendBytes(encodeSseFrame('snapshot', { run, ...(compact && { seq: 0 }) }));
          } else {
            sendBytes(encodeSseFrame('snapshot', { runs: tracker.list(sessionId, omitEvents) }));
          }

          client = { runId, sessionId, omitEvents, deltaMode, detailCursor, defer, sendBytes };
          unsubscribe = hub.add(client);

          heartbeat = setInterval(() => {
            if (closed) return;
            if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
            try {
              controller.enqueue(SSE_PING_FRAME);
            } catch {
              cleanup();
            }
          }, SSE_HEARTBEAT_MS);
          heartbeat.unref();
        },
        pull(controller) {
          if (closed || (controller.desiredSize ?? 0) <= 0) return;
          if (resetList) {
            resetList = false;
            client.sendBytes(encodeSseFrame('snapshot', { runs: tracker.list(sessionId, omitEvents) }));
            return;
          }
          const change = pending.values().next().value;
          if (change) {
            pending.delete(change.runId);
            hub.catchUp(client, change);
          }
        },
        cancel() {
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          'x-accel-buffering': 'no',
        },
      });
    },
  };
}

function textInput(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function localAgentCancelRoute(tracker: RunRouteTracker) {
  return {
    path: `/${LOCAL_AGENT_CANCEL_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown; reason?: unknown; turn?: unknown };
        const runId = textInput(body?.runId);
        if (!runId) {
          return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        }
        const turn = body.turn;
        if (turn !== undefined && (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1)) {
          return Response.json({ ok: false, error: 'invalid_turn' }, { status: 400, headers: noStore });
        }
        const reason = textInput(body.reason)?.slice(0, 120) ?? 'Stopped by user';
        const outcome = tracker.cancel(runId, reason, turn);
        return Response.json(
          { ok: outcome === 'requested' || outcome === 'already-finished', status: outcome },
          { status: outcome === 'turn-mismatch' ? 409 : outcome === 'not-found' ? 404 : 200, headers: noStore },
        );
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

const MAX_IMAGE_REQUEST_BYTES = 72 * 1024 * 1024;
async function readImageRequest(request: Request, limit = MAX_IMAGE_REQUEST_BYTES): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > limit) throw new Error('request_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid_json');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('request_too_large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>; }
  catch { throw new Error('invalid_json'); }
}
function imageRequestError(error: unknown): Response {
  const raw = error instanceof Error ? error.message : '';
  const message = /^(request_too_large|invalid_image_count|invalid_image|invalid_image_type|invalid_image_data|image_too_large|invalid_json)$/.test(raw) ? raw : 'invalid_json';
  return Response.json({ ok: false, error: message }, { status: message === 'request_too_large' ? 413 : 400, headers: noStore });
}

const workspaceRequirementSchema = z.object({
  requiresShell: z.boolean().optional(),
  requiresDirectoryListing: z.boolean().optional(),
  requiresWorkspaceSearch: z.boolean().optional(),
  requiresWorktree: z.boolean().optional(),
  requiresStrictReadOnly: z.boolean().optional(),
  requiresResume: z.boolean().optional(),
  requiresImage: z.boolean().optional(),
  requiresMcpBridge: z.boolean().optional(),
});

// Only accept fields the destination can carry. In particular, Workbench
// uploads inline images and never grants server-side paths from HTTP input.
const turnText = ['runId', 'model', 'effort', 'prompt'];
const policyAliases = {
  accountId: 'account_id', approvalPolicy: 'approval_policy', requireTaskReport: 'require_task_report',
} as const;
const policyFields = [...Object.keys(policyAliases), ...Object.values(policyAliases)];
const resumeFields = new Set([...turnText, 'expectedTurn', ...policyFields, 'images', ...Object.keys(workspaceRequirementSchema.shape)]);
const queueFields = new Set([...turnText, 'action', 'itemId', 'images', 'expectedTurn']);
const handoffFields = new Set([...turnText, 'expectedTurn', ...policyFields, 'targetAgent', 'shareWorktree']);

function invalidTurn(error: string) {
  return Response.json({ ok: false, error }, { status: 400, headers: noStore });
}

function turnPolicy(body: Record<string, unknown>, handoff = false) {
  const value = (key: keyof typeof policyAliases) => {
    const current = body[key], alias = body[policyAliases[key]];
    return current === undefined ? alias : current;
  };
  const conflict = (key: keyof typeof policyAliases) =>
    body[key] !== undefined && body[policyAliases[key]] !== undefined && body[key] !== body[policyAliases[key]];
  const approvalPolicy = value('approvalPolicy');
  const accountId = value('accountId');
  const requireTaskReport = value('requireTaskReport');
  const badReport = conflict('requireTaskReport') || (requireTaskReport !== undefined && typeof requireTaskReport !== 'boolean');
  // Handoff validates the report before approval. Resume validates it after the account.
  if (handoff && badReport) return invalidTurn('invalid_report_requirement');
  if (conflict('approvalPolicy') || (approvalPolicy !== undefined &&
      (!isDelegatedApprovalPolicy(approvalPolicy) || (handoff && body.targetAgent !== 'agy'))))
    return invalidTurn('invalid_approval_policy');
  if (conflict('accountId')) return invalidTurn('conflicting_account_ids');
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) return invalidTurn('invalid_account_id');
  if (badReport) return invalidTurn('invalid_report_requirement');
  return {
    ...(typeof requireTaskReport === 'boolean' && { requireTaskReport }),
    ...(approvalPolicy && { approvalPolicy }),
    ...(accountId && { accountId: accountId.trim() }),
  };
}

// Only normalize fields shared by all three endpoints. Binding, approval and
// image checks stay with the route so their error precedence is preserved.
function turnFields(body: Record<string, unknown>) {
  const model = textInput(body.model);
  const effort = textInput(body.effort);
  const prompt = textInput(body.prompt);
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function localAgentResumeRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_RESUME_PATH}`,
    auth: 'required' as const,
    methods: ['POST'] as const,
    requestBody: 'streaming' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.resume) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await readImageRequest(request);
        const runId = textInput(body?.runId);
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        if (actions.allowFollowUp && !actions.allowFollowUp(runId, request, LOCAL_AGENT_RESUME_PATH))
          return Response.json({ ok: false, error: 'forbidden' }, { status: 403, headers: noStore });
        const { prompt, ...modelOptions } = turnFields(body);
        const images = body.images === undefined ? [] : validateLocalAgentImages(body.images);
        if (!prompt && !images.length) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        const policy = turnPolicy(body);
        if (policy instanceof Response) return policy;
        if (Object.hasOwn(body, 'constraints')) return Response.json({ ok: false, error: 'Pass workspace requirements as top-level fields.' }, { status: 400, headers: noStore });
        if (Object.keys(body).some(key => !resumeFields.has(key)))
          return Response.json({ ok: false, error: 'immutable_run_binding' }, { status: 400, headers: noStore });
        const requirements = workspaceRequirementSchema.safeParse(body);
        if (!requirements.success) return Response.json({ ok: false, error: 'invalid_workspace_requirements' }, { status: 400, headers: noStore });
        const hasRequirements = Object.keys(requirements.data).length > 0;
        if (body.expectedTurn !== undefined && !z.number().int().positive().safeParse(body.expectedTurn).success)
          return invalidTurn('invalid_turn');
        const options: LocalAgentResumeOptions = {
          ...(typeof body.expectedTurn === 'number' && { expectedTurn: body.expectedTurn }),
          ...policy,
          // JSON can omit optional flags but cannot contain an explicit undefined.
          ...(hasRequirements ? { constraints: requirements.data as TaskConstraints } : {}),
          ...modelOptions,
          ...(images.length ? { images } : {}),
        };
        const result = await actions.resume(runId, prompt ?? '', Object.keys(options).length ? options : undefined)
          .catch(() => ({ ok: false as const, status: 500, error: 'internal_error' }));
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch (error) {
        return imageRequestError(error);
      }
    },
  };
}

export function localAgentQueueRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_QUEUE_PATH}`,
    auth: 'required' as const,
    methods: ['POST'] as const,
    requestBody: 'streaming' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.queue) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await readImageRequest(request);
        const runId = textInput(body?.runId);
        const action = body?.action;
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        if (actions.allowFollowUp && !actions.allowFollowUp(runId, request, LOCAL_AGENT_QUEUE_PATH))
          return Response.json({ ok: false, error: 'forbidden' }, { status: 403, headers: noStore });
        if (Object.keys(body).some(key => !queueFields.has(key)))
          return Response.json({ ok: false, error: 'immutable_run_binding' }, { status: 400, headers: noStore });
        if (action !== 'enqueue' && action !== 'remove' && action !== 'clear' && action !== 'resume-queue' && action !== 'steer') {
          return Response.json({ ok: false, error: 'invalid_action' }, { status: 400, headers: noStore });
        }
        const expectedTurn = body.expectedTurn;
        if (expectedTurn !== undefined && (action !== 'steer' || typeof expectedTurn !== 'number' ||
            !Number.isSafeInteger(expectedTurn) || expectedTurn < 1)) return invalidTurn('invalid_steer_turn');
        const { prompt, ...modelOptions } = turnFields(body);
        const images = body.images === undefined ? [] : validateLocalAgentImages(body.images);
        if ((action === 'enqueue' || action === 'steer') && !prompt && !images.length && !(action === 'steer' && body.itemId)) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        const itemId = textInput(body.itemId);
        if (action !== 'enqueue' && action !== 'steer' &&
            (body.images !== undefined || prompt || modelOptions.model || modelOptions.effort))
          return invalidTurn('unsupported_queue_input');
        if (body.itemId !== undefined && ((!itemId) || (action !== 'remove' && action !== 'steer')))
          return invalidTurn('invalid_item_id');
        const result = await actions.queue(runId, {
          action,
          ...(expectedTurn !== undefined && { expectedTurn }),
          ...(itemId ? { itemId } : {}),
          ...(prompt ? { prompt } : {}),
          ...(images.length ? { images } : {}),
          ...modelOptions,
        }).catch(() => ({ ok: false as const, status: 500, error: 'internal_error' }));
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch (error) {
        return imageRequestError(error);
      }
    },
  };
}

export function localAgentImageRoute(tracker: RunRouteTracker) {
  return { path: `/${LOCAL_AGENT_IMAGE_PATH}`, methods: ['GET'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      try {
        const image = tracker.readImage(url.searchParams.get('runId') ?? '', url.searchParams.get('imageId') ?? '');
        if (!image) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(image.data), { headers: { 'Content-Type': image.mimeType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' } });
      } catch { return new Response(null, { status: 400 }); }
    },
  };
}

export function localAgentHandoffRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_HANDOFF_PATH}`, auth: 'required' as const,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.handoff) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as Record<string, unknown>;
        const runId = textInput(body?.runId);
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        if (!isLocalAgentId(body?.targetAgent)) {
          return Response.json({ ok: false, error: 'invalid_target_agent' }, { status: 400, headers: noStore });
        }
        if (Object.keys(body).some(key => !handoffFields.has(key)))
          return Response.json({ ok: false, error: 'unsupported_handoff_constraints' }, { status: 400, headers: noStore });
        if (body.shareWorktree !== undefined && typeof body.shareWorktree !== 'boolean')
          return Response.json({ ok: false, error: 'invalid_share_worktree' }, { status: 400, headers: noStore });
        const shareWorktree = body.shareWorktree === true;
        const policy = turnPolicy(body, true);
        if (policy instanceof Response) return policy;
        if (body.expectedTurn !== undefined && !z.number().int().positive().safeParse(body.expectedTurn).success)
          return invalidTurn('invalid_turn');
        const result = await actions.handoff(runId, {
          ...(typeof body.expectedTurn === 'number' && { expectedTurn: body.expectedTurn }),
          targetAgent: body.targetAgent,
          ...policy,
          ...turnFields(body),
          shareWorktree,
        }, request);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

export function localAgentDiffRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DIFF_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      const query = new URL(request.url).searchParams;
      const runId = query.get('runId')?.trim() ?? '';
      if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
      const file = query.get('file');
      const result = file !== null
        ? await actions.fileDiff?.(runId, file, { force: ['1', 'true'].includes(query.get('force') ?? '') })
        : await actions.diff?.(runId, { mode: query.get('mode') === 'summary' ? 'summary' : 'full' });
      if (!result) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      if (!result.ok) {
        return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
      }
      return Response.json(result.diff, { headers: noStore });
    },
  };
}

export function deliveryRoute(handle: NonNullable<LocalAgentRouteActions['delivery']>) {
  const id = z.string().min(1).max(256);
  const refs = {
    sessionId: id,
    members: z.array(z.strictObject({ runId: id, turn: z.number().int().positive() })).min(1).max(MAX_MANUAL_MEMBERS),
  };
  const targetRef = z.string().max(4096).refine(s => s.startsWith('refs/heads/') && isLocalMergeBranch(s.slice(11)));
  const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  return accountRoute('/' + DELIVERY_PATH, z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('diff'), ...refs, batchId: z.string().uuid() }),
    z.strictObject({ action: z.literal('group'), ...refs, title: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f\x7f]+$/) }),
    z.strictObject({ action: z.literal('coordinate'), ...refs, targetRef: targetRef.optional() }),
    z.strictObject({ action: z.literal('verify'), ...refs, targetRef, head: oid, tree: oid }),
  ]), async (input, request) => {
    const result = await handle(input, request.signal);
    return Response.json(result, { status: result.ok ? 200 : 409, headers: noStore });
  }, { limit: 48 * 1024, allow: () => true });
}

export function manualMergeRoute(actions: LocalAgentRouteActions) {
  const id = z.string().min(1).max(256).refine(v => v.trim() === v);
  const member = z.strictObject({ runId: id, sessionId: id, turn: z.number().int().positive() });
  const members = z.array(member).min(1).max(MAX_MANUAL_MEMBERS);
  const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  const plan = {
    deliveryGroup: z.string().min(1).max(100).optional(),
    strategy: z.literal('squash'),
    targetRef: z.string().max(4096).refine(v => v.startsWith('refs/heads/') && isLocalMergeBranch(v.slice(11))),
    commitMessage: z.string().max(500).refine(v => !!v.trim() && !v.includes('\0')).optional(),
  };
  const schema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('settings'), autoCleanup: z.boolean().optional() }),
    z.strictObject({ action: z.literal('targets'), members }),
    z.strictObject({ action: z.literal('preflight'), members, includeDiff: z.boolean().optional(), ...plan }),
    z.strictObject({ action: z.literal('commit'), ...plan, targetCommit: oid,
      members: z.array(member.extend({ snapshot: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(MAX_MANUAL_MEMBERS) }),
    z.strictObject({ action: z.literal('restore_backups'), member, commit: oid, targetRef: plan.targetRef }),
    z.strictObject({ action: z.literal('cleanup'), members, batchId: z.string().uuid(), commit: oid }),
  ]);
  return {
    path: '/' + MANUAL_MERGE_PATH,
    methods: ['POST'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request) {
      const url = new URL(request.url);
      if (!sameOrigin(request, url) || url.href !== url.origin + '/' + MANUAL_MERGE_PATH)
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403, headers: noStore });
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? ''))
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      const body = schema.safeParse(await request.json().catch(() => null));
      if (request.method !== 'POST' || request.signal.aborted || !body.success || !actions.manualMerge)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      const result = await actions.manualMerge(body.data, request.signal);
      const status = result.ok ? 200 : ['target_write_denied', 'native_unauthorized'].includes(result.error) ? 403 : 409;
      return Response.json(result, { status, headers: noStore });
    },
  };
}

export function localAgentDeleteRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DELETE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const body = await request.json().catch(() => null) as { runId?: unknown; discardWorktree?: unknown; pin?: unknown; onlySettled?: unknown } | null;
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body))
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      const runId = textInput(body?.runId);
      if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
      if (body.discardWorktree !== undefined && typeof body.discardWorktree !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_discard_worktree' }, { status: 400, headers: noStore });
      if (body.onlySettled !== undefined && typeof body.onlySettled !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_only_settled' }, { status: 400, headers: noStore });
      if (body.discardWorktree || body.pin !== undefined) return Response.json({ ok: false, error: 'confirmation_required' }, { status: 409, headers: noStore });
      if (!actions.delete) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      try {
        const result = await actions.delete(runId, { localOnly: true, onlySettled: body.onlySettled === true });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

const discardSchema = z.strictObject({ turn: z.number().int().positive(), token: z.string().regex(/^[0-9a-f]{64}$/) });

function localAgentDiscardRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DISCARD_PATH}`, auth: 'required' as const,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.discard) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json();
        if (!sameOrigin(request, new URL(request.url))) return Response.json({ ok: false, error: 'forbidden' }, { status: 403, headers: noStore });
        const parsed = z.union([
          discardSchema.pick({ turn: true }).extend({ previewRunId: z.string().min(1) }),
          discardSchema.extend({ runId: z.string().min(1) }),
        ]).safeParse(body);
        if (!parsed.success) return Response.json({ ok: false, error: 'selection_stale' }, { status: 409, headers: noStore });
        const result = 'previewRunId' in parsed.data
          ? await actions.discard(parsed.data.previewRunId, parsed.data.turn)
          : await actions.discard(parsed.data.runId, parsed.data.turn, parsed.data.token, request.signal);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

const MAX_SELECTED_WORKTREE_CLEANUP_IDS = 500;

const analyticsFilters = {
  model: z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  agent: z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  project: z.string().trim().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
};
const analyticsQuery = z.union([
  z.strictObject({ ...analyticsFilters, range: z.enum(ANALYTICS_RANGES).default('7d') }),
  z.strictObject({ ...analyticsFilters, range: z.literal('custom'), from: z.iso.date(), to: z.iso.date() })
    .refine(({ from, to }) => from <= to && analyticsDateSpan(from, to) <= MAX_CUSTOM_DAYS),
]);

export function localAgentAnalyticsRoute(handle: NonNullable<LocalAgentRouteActions['analytics']>) {
  const path = '/' + LOCAL_AGENT_ANALYTICS_PATH;
  return {
    path, methods: ['GET'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      // Same-origin browser GETs over plain HTTP LAN omit both Origin and Sec-Fetch-Site;
      // auth: 'required' authenticates the owner, while present Fetch Metadata / Origin headers are enforced.
      const site = request.headers.get('sec-fetch-site');
      const badSite = site !== null && site !== 'same-origin';
      const badOrigin = request.headers.has('origin') && !sameOrigin(request, url);
      if (request.method !== 'GET' || url.pathname !== path || badSite || badOrigin)
        return accountReply({ error: 'forbidden' }, 403);
      const params = Object.fromEntries(url.searchParams);
      const parsed = analyticsQuery.safeParse(params);
      if (request.signal.aborted || url.searchParams.size !== Object.keys(params).length || !parsed.success)
        return accountReply({ error: 'invalid_request' }, 400);
      const { agent, model, project, ...period } = parsed.data;
      try {
        return accountReply(await handle({ ...period, ...(agent && { agent }), ...(model && { model }), ...(project && { project }) }));
      } catch {
        return accountReply({ error: 'analytics_unavailable' }, 500);
      }
    },
  };
}

function localAgentWorktreesRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET' || !actions.worktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const scope = new URL(request.url).searchParams.get('scope');
        if (scope === 'sizes' && actions.worktreeSizes) return Response.json(await actions.worktreeSizes(), { headers: noStore });
        const result = await actions.worktrees(scope === 'trees' ? 'trees' : undefined);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result.snapshot, { headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

function localAgentWorktreesReconcileRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_RECONCILE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.reconcileWorktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      let rawText: string;
      try {
        rawText = await request.text();
      } catch {
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      let body: Record<string, unknown> = {};
      if (rawText.trim()) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
        }
      }
      let runId: string | undefined;
      if (body.runId !== undefined) {
        if (typeof body.runId !== 'string' || !body.runId.trim()) {
          return Response.json({ ok: false, error: 'invalid_run_id' }, { status: 400, headers: noStore });
        }
        runId = body.runId.trim();
      }
      if (body.autoClean !== undefined && typeof body.autoClean !== 'boolean') {
        return Response.json({ ok: false, error: 'invalid_auto_clean' }, { status: 400, headers: noStore });
      }
      try {
        const result = await actions.reconcileWorktrees({
          ...(runId ? { runId } : {}),
          ...(typeof body.autoClean === 'boolean' ? { autoClean: body.autoClean } : {}),
        });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

function localAgentSmartCleanupRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const body: unknown = await request.json().catch(() => null);
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => key !== 'language') || !('language' in body) || (body.language !== 'en' && body.language !== 'zh'))
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      if (!actions.smartCleanup) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      try { return Response.json(await actions.smartCleanup(request.signal, body.language), { headers: noStore }); }
      catch (error) { return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500, headers: noStore }); }
    },
  };
}

function localAgentWorktreesCleanupRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_CLEANUP_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const body = z.discriminatedUnion('mode', [
        z.strictObject({ mode: z.literal('safe') }),
        z.strictObject({ mode: z.literal('branch'), id: z.string().regex(/^[0-9a-f]{64}$/),
          token: z.string().regex(/^[0-9a-f]{64}$/), confirmRef: z.string().max(256).optional() }),
        z.strictObject({ mode: z.enum(['selected', 'release']), selections: z.array(z.strictObject({
          id: z.string().min(1).max(256), token: z.string().regex(/^[0-9a-f]{64}$/),
        })).min(1).max(MAX_SELECTED_WORKTREE_CLEANUP_IDS) }),
      ]).safeParse(await request.json().catch(() => null));
      if (request.signal.aborted || request.method !== 'POST' || !body.success)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      if (!actions.cleanupWorktrees)
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      const options = body.data;
      if (options.mode === 'safe') return Response.json({ ok: false, error: 'confirmation_required' },
        { status: 409, headers: noStore });
      try {
        const result = await actions.cleanupWorktrees(options, request.signal);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status ?? 400, headers: noStore });
        }
        const { status: _status, ...payload } = result;
        return Response.json(payload, { headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

const optionalText = z.string().trim().min(1).optional();
const routeSchema = z.strictObject({
  ...workspaceRequirementSchema.shape,
  cwd: optionalText,
  category: optionalText, agent: optionalText, accountId: optionalText, model: optionalText, effort: optionalText,
  approvalPolicy: z.enum(['auto', 'review', 'file-only']).optional(),
  writeMode: z.enum(['read-only', 'workspace-write', 'worktree']).optional(), worktree: z.boolean().optional(),
  difficulty: z.enum(['light', 'standard', 'heavy']).optional(),
  workload: z.enum(workloads).optional(), focus: z.enum(focuses).optional(), depth: z.enum(['routine', 'complex']).optional(),
  refresh: z.boolean().optional(),
});
const previewSchema = routeSchema.extend({
  sessionId: optionalText,
  requiresImageAttachment: z.boolean().optional(), requiresAdditionalReadRoots: z.boolean().optional(),
});
const startSchema = routeSchema.extend({ requireTaskReport: z.boolean().optional(), prompt: z.string().trim().max(200000), description: optionalText,
  sessionId: optionalText, sourceRunId: optionalText, images: z.unknown().optional() });

export function workbenchRoute(kind: 'start' | 'preview', actions: LocalAgentRouteActions) {
  return {
    path: '/' + (kind === 'start' ? LOCAL_AGENT_START_PATH : LOCAL_AGENT_PREVIEW_PATH),
    methods: ['POST'] as const, requestBody: 'streaming' as const, auth: 'required' as const,
    async fetch(request: Request) {
      let input: unknown;
      try { input = await readImageRequest(request, kind === 'start' ? MAX_IMAGE_REQUEST_BYTES : 256 * 1024); }
      catch (error) { return imageRequestError(error instanceof SyntaxError ? new Error('invalid_json') : error); }
      if (kind === 'start' && input && typeof input === 'object' && !Array.isArray(input)) {
        const body = input as Record<string, unknown>;
        if (Object.values(policyAliases).some(key => Object.hasOwn(body, key))) {
          const policy = turnPolicy(body);
          if (policy instanceof Response) return policy;
          for (const key of Object.values(policyAliases)) delete body[key];
          Object.assign(body, policy);
        }
      }
      const valid = (kind === 'start' ? startSchema : previewSchema).safeParse(input);
      if (request.signal.aborted || request.method !== 'POST' || !valid.success)
        return Response.json({ ok: false, error: valid.error?.issues[0]?.message ?? 'Invalid request' }, { status: 400, headers: noStore });
      const data = valid.data as LocalAgentStartRequest;
      try {
        if (kind === 'start') {
          const images = data.images === undefined ? [] : validateLocalAgentImages(data.images);
          if (images.length) data.images = images;
          else delete data.images;
          if (!data.prompt && !images.length) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        }
      } catch (error) { return imageRequestError(error); }
      try {
        const result = kind === 'start' ? await actions.start!(data, request)
          : await actions.preview!(valid.data as LocalAgentPreviewRequest, request);
        return Response.json(result, { status: 'status' in result ? result.status : 200, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function installLocalAgentRunRoutes(
  ctx: Context,
  tracker: RunRouteTracker,
  actions: LocalAgentRouteActions = {},
): void {
  ctx.inject(['connection'], (child) => {
    const registry = localAgentFetchRegistry(child);
    if (!registry) return;
    const routes = [
      localAgentRunsRoute(tracker), localAgentStreamRoute(tracker), localAgentCancelRoute(tracker), localAgentImageRoute(tracker),
      ...(actions.analytics ? [localAgentAnalyticsRoute(actions.analytics)] : []),
      ...(actions.sessions ? [sessionsRoute(actions.sessions)] : []),
      ...(actions.start ? [workbenchRoute('start', actions)] : []),
      ...(actions.preview ? [workbenchRoute('preview', actions)] : []),
      ...(actions.resume ? [localAgentResumeRoute(actions)] : []),
      ...(actions.queue ? [localAgentQueueRoute(actions)] : []),
      ...(actions.handoff ? [localAgentHandoffRoute(actions)] : []),
      ...(actions.diff || actions.fileDiff ? [localAgentDiffRoute(actions)] : []),
      ...(actions.manualMerge ? [manualMergeRoute(actions)] : []),
      ...(actions.delivery ? [deliveryRoute(actions.delivery)] : []),
      ...(actions.discard ? [localAgentDiscardRoute(actions)] : []),
      ...(actions.delete ? [localAgentDeleteRoute(actions)] : []),
      ...(actions.worktrees ? [localAgentWorktreesRoute(actions)] : []),
      ...(actions.smartCleanup ? [localAgentSmartCleanupRoute(actions)] : []),
      ...(actions.reconcileWorktrees ? [localAgentWorktreesReconcileRoute(actions)] : []),
      ...(actions.cleanupWorktrees ? [localAgentWorktreesCleanupRoute(actions)] : []),
    ];
    const disposers = routes.map(route => registry.register(route));
    child.effect(() => () => {
      tracker.flushToDisk();
      for (const dispose of disposers) {
        if (typeof dispose === 'function') void dispose();
      }
    }, 'octopus.localAgentRunRoutes');
  });
}
