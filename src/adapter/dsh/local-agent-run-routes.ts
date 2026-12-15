import { z } from 'zod';
import { sessionsRoute, type ManageSessions } from './agent-sessions.ts';
import { focuses, workloads } from '../../core/reviewed-routing.ts';
import type { Context } from '@deepseek-ai/cordis';
import {
  LOCAL_AGENT_CANCEL_PATH,
  LOCAL_AGENT_DELETE_PATH,
  LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_IMAGE_PATH,
  type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection,
  LOCAL_AGENT_DIFF_PATH,
  LOCAL_AGENT_DISCARD_PATH,
  LOCAL_AGENT_HANDOFF_PATH,
  LOCAL_AGENT_SMART_MERGE_PATH, type SmartMergeItem, type SmartMergeDecision, LOCAL_AGENT_MERGE_PATH, LOCAL_AGENT_PREFLIGHT_PATH, LOCAL_AGENT_PREPARE_CONFLICT_PATH,
  type WorktreeMergePreflight, type WorktreeConflictPreparation, type WorktreeConflictSummary,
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
  type LocalAgentRunSnapshot,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  type WorktreeStorageSnapshot,
} from '../../core/local-agent-runs.ts';
import { isDelegatedApprovalPolicy, isLocalAgentId, type LocalAgentId, type TaskConstraints, type DelegatedApprovalPolicy } from '../../core/local-agents.ts';
import type { WorktreeMergeOptions, WorktreeMergeResult } from './local-agent-worktree.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';

type RunRouteTracker = Pick<LocalAgentRunTracker, 'get' | 'list' | 'subscribe' | 'cancel' | 'readImage' | 'flushToDisk'>;

const SSE_HEARTBEAT_MS = 20_000;
const noStore = { 'cache-control': 'no-store' };

export interface LocalAgentResumeOptions {
  images?: LocalAgentImageAttachment[];
  readPaths?: string[];
  requireTaskReport?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
  accountId?: string;
  constraints?: TaskConstraints;
  model?: string;
  effort?: string;
  fast?: boolean;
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
  sessions?: ManageSessions;
  allowFollowUp?: (runId: string, request: Request, path: string) => boolean;
  delete?: (runId: string, options?: { discardWorktree?: boolean; onlySettled?: boolean }) => Promise<{ ok: true; runId: string } | { ok: false; status: number; error: string }>;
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
  preflight?: (runId: string, options?: WorktreeMergeOptions) => Promise<{ ok: true; preflight: WorktreeMergePreflight } | { ok: false; status: number; error: string }>;
  prepareConflict?: (runId: string) => Promise<(WorktreeConflictPreparation & { run: LocalAgentRunSnapshot }) | { ok: false; status: number; error: string }>;
  smartMergeDecision?: (request: SmartMergeDecision) => Promise<{ ok: true; item: SmartMergeItem } | { ok: false; error: string }>;
  smartMerge?: (sessionId: string) => Promise<{ ok: true; items: SmartMergeItem[] }>;
  merge?: (runId: string, options?: WorktreeMergeOptions) => Promise<{ ok: true; result: WorktreeMergeResult; run?: LocalAgentRunSnapshot } | { ok: false; status: number; error: string; conflict?: boolean; conflicts?: WorktreeConflictSummary; alreadyMerged?: boolean; code?: string; run?: LocalAgentRunSnapshot }>;
  discard?: (runId: string) => Promise<{ ok: true; run?: LocalAgentRunSnapshot } | { ok: false; status: number; error: string }>;
  worktrees?: () => Promise<{ ok: true; snapshot: WorktreeStorageSnapshot } | { ok: false; status: number; error: string }>;
  reconcileWorktrees?: (options?: { runId?: string; autoClean?: boolean }) => Promise<
    | { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot }
    | { ok: false; status: number; error: string }
  >;
  cleanupWorktrees?: (options: { mode: 'safe' } | { mode: 'selected'; ids: string[] }) => Promise<WorktreeCleanupResult & { status?: number }>;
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
      if (runId) {
        const run = tracker.get(runId, true);
        if (!run) {
          return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
        }
        return Response.json({ run }, { headers: noStore });
      }
      const sessionId = params.get('sessionId')?.trim() || undefined;
      return Response.json({ runs: tracker.list(sessionId) }, { headers: noStore });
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

      if (runId && !tracker.get(runId, false)) {
        return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
      }

      const deltaMode = params.get('delta') === '1';
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let onAbort: (() => void) | undefined;
      let closed = false;

      const cleanup = () => {
        if (closed) return;
        closed = true;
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
          const send = (event: string, data: unknown, essential = false) => {
            if (closed) return;
            // Drop non-essential intermediate streaming frames when client backpressure builds up.
            if (!essential && controller.desiredSize !== null && controller.desiredSize <= 0) return;
            try {
              const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            } catch {
              cleanup();
            }
          };

          onAbort = () => {
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
          };

          request.signal.addEventListener('abort', onAbort, { once: true });

          // Initial full snapshot immediately on connect.
          if (runId) {
            const run = tracker.get(runId, true);
            if (!run) {
              send('not_found', { runId }, true);
              onAbort();
              return;
            }
            send('snapshot', { run }, true);
          } else {
            send('snapshot', { runs: tracker.list(sessionId) }, true);
          }

          unsubscribe = tracker.subscribe((change) => {
            if (closed) return;
            if (runId) {
              if (change.runId !== runId) return;
              if (change.type === 'delete') {
                send('not_found', { runId }, true);
                return;
              }
              const run = tracker.get(runId, true);
              if (run) send('update', { run });
              return;
            }
            if (sessionId && change.sessionId !== sessionId) return;
            if (deltaMode) {
              if (change.type === 'delete') {
                send('delete', { runId: change.runId }, true);
              } else {
                const run = tracker.get(change.runId, false);
                if (run) send('upsert', { run });
              }
              return;
            }
            send('snapshot', { runs: tracker.list(sessionId) }, change.type === 'delete');
          });

          heartbeat = setInterval(() => {
            if (closed) return;
            if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
            try {
              controller.enqueue(encoder.encode(': ping\n\n'));
            } catch {
              cleanup();
            }
          }, SSE_HEARTBEAT_MS);
          heartbeat.unref();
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
const resumeFields = new Set([...turnText, ...policyFields, 'images', ...Object.keys(workspaceRequirementSchema.shape)]);
const queueFields = new Set([...turnText, 'action', 'itemId', 'images', 'expectedTurn']);
const handoffFields = new Set([...turnText, ...policyFields, 'targetAgent', 'shareWorktree']);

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
        const options: LocalAgentResumeOptions = {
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
        const result = await actions.handoff(runId, {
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

function localAgentMergeReviewRoute(action: 'preflight' | 'prepareConflict', actions: LocalAgentRouteActions) {
  const read = action === 'preflight';
  const method = read ? 'GET' : 'POST';
  return {
    path: '/' + (read ? LOCAL_AGENT_PREFLIGHT_PATH : LOCAL_AGENT_PREPARE_CONFLICT_PATH),
    methods: [method] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request) {
      const query = new URL(request.url).searchParams;
      const body = read ? null : await request.json().catch(() => null);
      const id = read ? query.get('runId') : body?.runId;
      if (request.signal.aborted || request.method !== method || typeof id !== 'string' || !id.trim())
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        const result = read ? await actions.preflight?.(id.trim(), { strategy: query.get('strategy') === 'squash' ? 'squash' : 'merge' })
          : await actions.prepareConflict?.(id.trim());
        if (!result) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function localAgentSmartMergeDecisionRoute(actions: LocalAgentRouteActions) {
  const id = z.string().min(1).max(256).refine(s => s === s.trim());
  const schema = z.strictObject({ sessionId: id, runId: id, batchId: id, decisionToken: id,
    turn: z.number().int().positive(), action: z.enum(['resolve', 'acknowledge', 'skip', 'revert', 'restore_backups']) });
  return {
    path: '/' + LOCAL_AGENT_SMART_MERGE_PATH + '/decision',
    methods: ['POST'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request) {
      const body = schema.safeParse(await request.json().catch(() => null));
      if (request.method !== 'POST' || request.signal.aborted || !body.success || !actions.smartMergeDecision)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        const result = await actions.smartMergeDecision(body.data);
        return Response.json(result, { status: result.ok ? 200 : 409, headers: noStore });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, error }, { status: error === 'decision_stale' ? 409 : 503, headers: noStore });
      }
    },
  };
}

export function localAgentSmartMergeRoute(actions: LocalAgentRouteActions) {
  return {
    path: '/' + LOCAL_AGENT_SMART_MERGE_PATH,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request) {
      const body = await request.json().catch(() => null);
      if (request.method !== 'POST' || request.signal.aborted || typeof body?.sessionId !== 'string' ||
          !body.sessionId.trim() || body.sessionId !== body.sessionId.trim() || Object.keys(body).length !== 1 || !actions.smartMerge)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        return Response.json(await actions.smartMerge(body.sessionId), { headers: noStore });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 503, headers: noStore });
      }
    },
  };
}

export function localAgentMergeRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_MERGE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.merge) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown; strategy?: unknown; commitMessage?: unknown };
        const runId = textInput(body?.runId);
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        const strategy = body?.strategy === 'squash' ? 'squash' : body?.strategy === 'merge' ? 'merge' : undefined;
        const commitMessage = typeof body?.commitMessage === 'string' ? body.commitMessage : undefined;
        const options: WorktreeMergeOptions | undefined = (strategy || commitMessage !== undefined)
          ? { ...(strategy ? { strategy } : {}), ...(commitMessage !== undefined ? { commitMessage } : {}) }
          : undefined;
        const result = await actions.merge(runId, options);
        if (!result.ok) {
          return Response.json(
            result,
            { status: result.status, headers: noStore },
          );
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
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
      const body = await request.json().catch(() => null) as { runId?: unknown; discardWorktree?: unknown; onlySettled?: unknown } | null;
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body))
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      const runId = textInput(body?.runId);
      if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
      if (body.discardWorktree !== undefined && typeof body.discardWorktree !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_discard_worktree' }, { status: 400, headers: noStore });
      if (body.onlySettled !== undefined && typeof body.onlySettled !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_only_settled' }, { status: 400, headers: noStore });
      if (!actions.delete) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      try {
        const result = await actions.delete(runId, { ...(typeof body.discardWorktree === 'boolean' ? { discardWorktree: body.discardWorktree } : {}), ...(typeof body.onlySettled === 'boolean' ? { onlySettled: body.onlySettled } : {}) });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

function localAgentDiscardRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DISCARD_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.discard) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown };
        const runId = textInput(body?.runId);
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        const result = await actions.discard(runId);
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
        const result = await actions.worktrees();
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
      const body = await request.json().catch(() => null) as { mode?: unknown; ids?: unknown } | null;
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) {
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      if (!actions.cleanupWorktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      let options: { mode: 'safe' } | { mode: 'selected'; ids: string[] };
      if (body.mode === 'safe') {
        if (body.ids !== undefined) {
          return Response.json({ ok: false, error: 'ids_not_allowed_for_safe_mode' }, { status: 400, headers: noStore });
        }
        options = { mode: 'safe' };
      } else if (body.mode === 'selected') {
        if (!Array.isArray(body.ids) || body.ids.length > MAX_SELECTED_WORKTREE_CLEANUP_IDS) {
          return Response.json({ ok: false, error: 'invalid_ids' }, { status: 400, headers: noStore });
        }
        const ids: string[] = [];
        for (const entry of body.ids) {
          if (typeof entry !== 'string' || !entry.trim()) {
            return Response.json({ ok: false, error: 'invalid_ids' }, { status: 400, headers: noStore });
          }
          ids.push(entry.trim());
        }
        options = { mode: 'selected', ids };
      } else {
        return Response.json({ ok: false, error: 'invalid_mode' }, { status: 400, headers: noStore });
      }
      try {
        const result = await actions.cleanupWorktrees(options);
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
  category: optionalText, agent: optionalText, accountId: optionalText, model: optionalText, effort: optionalText,
  requireFreeOpenCode: z.boolean().optional(),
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
  sessionId: optionalText, sourceRunId: optionalText, cwd: optionalText, images: z.unknown().optional() });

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
      ...(actions.sessions ? [sessionsRoute(actions.sessions)] : []),
      ...(actions.start ? [workbenchRoute('start', actions)] : []),
      ...(actions.preview ? [workbenchRoute('preview', actions)] : []),
      ...(actions.resume ? [localAgentResumeRoute(actions)] : []),
      ...(actions.queue ? [localAgentQueueRoute(actions)] : []),
      ...(actions.handoff ? [localAgentHandoffRoute(actions)] : []),
      ...(actions.diff || actions.fileDiff ? [localAgentDiffRoute(actions)] : []),
      ...(actions.preflight ? [localAgentMergeReviewRoute('preflight', actions)] : []),
      ...(actions.prepareConflict ? [localAgentMergeReviewRoute('prepareConflict', actions)] : []),
      ...(actions.smartMergeDecision ? [localAgentSmartMergeDecisionRoute(actions)] : []),
      ...(actions.smartMerge ? [localAgentSmartMergeRoute(actions)] : []),
      ...(actions.merge ? [localAgentMergeRoute(actions)] : []),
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
